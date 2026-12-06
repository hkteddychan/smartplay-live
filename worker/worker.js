/**
 * SmartPLAY Live Mirror Worker — v2 time-windowed + ESP32 feed inline
 *
 * Cron triggers (see wrangler.toml):
 *   every 5 min  -> run only 06:00-17:59 HKT
 *   every 10 min -> run only 18:00-23:59 HKT
 *   every 15 min -> run only 00:00-05:59 HKT
 * Outside its window a trigger exits immediately (no LCSD hits).
 *
 * Same run also builds the compact ESP32 feeds (fetch_esp32.py logic ported)
 * and commits data/ + esp32/ + meta.json in ONE commit. After a data commit
 * it dispatches the Pages deploy workflow so ESP32 feeds go live in ~1-2 min.
 *
 * Secrets: env.GITHUB_PAT (wrangler secret)
 * Diff state: previous data files read from the repo via raw.githubusercontent.
 */

const BASE = 'https://data.smartplay.lcsd.gov.hk/rest/cms/api/v1/publ/contents/open-data';
const DATASETS = ['badminton', 'basketball', 'volleyball', 'tennis', 'turf-soccer-pitch', 'activity-prog'];
const SITE_DATASETS = ['badminton', 'basketball', 'volleyball', 'tennis', 'turf-soccer-pitch']; // 場地（每 */2 都跑）
const ACTIVITY_DATASETS = ['activity-prog']; // 活動（每 15 分鐘先跑）
const ESP_SPORTS = ['badminton', 'basketball', 'volleyball', 'tennis', 'turf-soccer-pitch'];
const ESP_ICONS = { badminton: '🏸', basketball: '🏀', volleyball: '🏐', tennis: '🎾', 'turf-soccer-pitch': '⚽' };
const REPO = 'hkteddychan/smartplay-live';
const BRANCH = 'main';
// 數據分家（#140 D3）：data/ 同 esp32/ 嘅 JSON feed 雙寫去 orphan `data` branch，
// 令 main 唔再每分鐘因數據 commit 而肥大。過渡期兩邊都寫；cutover（見 #140 之五）先停 main。
const DATA_BRANCH = 'data';
// 讀取端過渡期雙讀順序：data 先（新），main 後（舊，雙寫期仍最新）
const READ_REFS = [DATA_BRANCH, BRANCH];
const GITHUB_API = 'https://api.github.com';
const PAGES_WF_ID = '390903074';
const EVE_START_MIN = 18 * 60;
const WD_CN = ['一', '二', '三', '四', '五', '六', '日'];

// ---- time window gate (HKT) ----
function hkHour() {
  return new Date(Date.now() + 8 * 3600 * 1000).getUTCHours();
}
// 活動 activity-prog 每 15 分鐘先刷新一次（00/15/30/45 分對齊）
function includeActivityFlag(hkMin) {
  return hkMin % 30 === 0; // */2 cron 只有偶數分鐘 — 00/30 對齊 = 每 30 分鐘刷新活動（15 分鐘喺 */2 下撞唔到）
}
// 單一 */5 cron + HKT 分時段 gate（v3.2 fix：之前 */10 嘅 branch 永遠唔會中 → 18:00 後全部 skip → feeds 凍咗）
function windowFor(cron, hkMin) {
  const h = Math.floor(hkMin / 60), m = hkMin % 60;
  return true;  // cron */1 — 每分鐘 fire；用 commit lock 防重疊（見 mirror() 開頭）
}

async function gh(env, method, path, body) {
  const resp = await fetch(`${GITHUB_API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.GITHUB_PAT}`,
      'User-Agent': 'SmartPlay-Live-Worker',
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!resp.ok) {
    const txt = await resp.text();
    throw new Error(`GitHub ${method} ${path}: ${resp.status} ${txt.slice(0, 200)}`);
  }
  return resp.status === 204 ? null : resp.json();
}

// ================= compact feed helpers (ported from fetch_esp32.py) =================
function hkDateStr(offsetDays) {
  const d = new Date(Date.now() + 8 * 3600 * 1000 + offsetDays * 86400000);
  return d.toISOString().slice(0, 10);
}
function toMin(t) { return parseInt(t.slice(0, 2), 10) * 60 + parseInt(t.slice(3, 5), 10); }

function compactRows(records, dateSet, dateIdx) {
  const venues = [], districts = [], rows = [];
  const vmap = new Map(), dmap = new Map();
  for (const r of records) {
    const d = (r.Available_Date || '').trim();
    if (!dateSet.has(d)) continue;
    const courts = parseInt(r.Available_Courts, 10);
    if (!courts || courts <= 0) continue;
    const v = (r.Venue_Name_TC || '').trim();
    const dist = (r.District_Name_TC || '').trim();
    const st = (r.Session_Start_Time || '').slice(0, 5);
    const en = (r.Session_End_Time || '').slice(0, 5);
    if (!v || st.length !== 5) continue;
    if (!vmap.has(v)) { vmap.set(v, venues.length); venues.push(v); }
    if (!dmap.has(dist)) { dmap.set(dist, districts.length); districts.push(dist); }
    rows.push([vmap.get(v), dmap.get(dist), dateIdx[d], toMin(st), toMin(en), courts]);
  }
  return { venues, districts, rows };
}

function buildDiff(records, prevRecords) {
  // -> [[date, venue, loc, startMin, endMin, kind, oldC, newC], ...]
  const kmap = (rows) => {
    const out = new Map();
    for (const r of rows) {
      const v = (r.Venue_Name_TC || '').trim();
      const loc = (r.Facility_Location_Name_TC || '').trim();
      const d = (r.Available_Date || '').trim();
      const st = (r.Session_Start_Time || '').slice(0, 5);
      const en = (r.Session_End_Time || '').slice(0, 5);
      if (!v || st.length !== 5) continue;
      const c = parseInt(r.Available_Courts, 10) || 0;
      out.set(JSON.stringify([d, v, loc, st, en]), c);
    }
    return out;
  };
  const cur = kmap(records), prev = kmap(prevRecords);
  const changes = [];
  for (const [k, c] of cur.entries()) {
    const [d, v, loc, st, en] = JSON.parse(k);
    if (!prev.has(k)) {
      if (c > 0) changes.push([d, v, loc, toMin(st), toMin(en), 'new', 0, c]);
    } else if (prev.get(k) !== c) {
      changes.push([d, v, loc, toMin(st), toMin(en), 'chg', prev.get(k), c]);
    }
  }
  for (const [k, c] of prev.entries()) {
    if (!cur.has(k)) {
      const [d, v, loc, st, en] = JSON.parse(k);
      changes.push([d, v, loc, toMin(st), toMin(en), 'gone', c, 0]);
    }
  }
  changes.sort((a, b) => (a[0] === b[0] ? a[3] - b[3] : (a[0] < b[0] ? -1 : 1)));
  return changes;
}


// v2.1: compact availability digest — c>0 rows, 6 bookable days, all day, venue+loc keyed
function compactDigest(records, datesWindow, bookable) {
  const dateIdx = Object.fromEntries(datesWindow.map((d, i) => [d, i]));
  const venues = [], rows = [];
  const vmap = new Map();
  for (const r of records) {
    const d = (r.Available_Date || '').trim();
    if (!bookable.has(d)) continue;
    const courts = parseInt(r.Available_Courts, 10);
    if (!courts || courts <= 0) continue;
    const v = (r.Venue_Name_TC || '').trim();
    const loc = (r.Facility_Location_Name_TC || '').trim();
    const st = (r.Session_Start_Time || '').slice(0, 5);
    const en = (r.Session_End_Time || '').slice(0, 5);
    if (!v || st.length !== 5) continue;
    const key = v + '\u0001' + loc;
    if (!vmap.has(key)) { vmap.set(key, venues.length); venues.push([v, loc]); }
    rows.push([vmap.get(key), dateIdx[d], toMin(st), toMin(en), courts]);
  }
  return { v: venues, r: rows };
}

// diff two digests -> changes rows [date, venue, loc, startMin, endMin, kind, oldC, newC]
function diffDigest(cur, prev, dates) {
  const keyOf = (r, vv) => vv[r[0]][0] + '\u0001' + (vv[r[0]][1] || '') + '|' + r[1] + '|' + r[2] + '|' + r[3];
  const curMap = new Map(), prevMap = new Map();
  for (const r of cur.r) curMap.set(keyOf(r, cur.v), r[4]);
  for (const r of prev.r) prevMap.set(keyOf(r, prev.v), r[4]);
  const changes = [];
  const parseKey = (k, vv) => {
    const [vn, rest] = k.split('\u0001');
    const [loc, di, sm, em] = rest.split('|');
    return [vn, loc, Number(di), Number(sm), Number(em)];
  };
  for (const [k, c] of curMap.entries()) {
    const [v, loc, di, sm, em] = parseKey(k, cur.v);
    if (!prevMap.has(k)) {
      changes.push([dates[di], v, loc, sm, em, 'new', 0, c]);
    } else if (prevMap.get(k) !== c) {
      changes.push([dates[di], v, loc, sm, em, 'chg', prevMap.get(k), c]);
    }
  }
  for (const [k, c] of prevMap.entries()) {
    if (!curMap.has(k)) {
      const [v, loc, di, sm, em] = parseKey(k, prev.v);
      changes.push([dates[di], v, loc, sm, em, 'gone', c, 0]);
    }
  }
  changes.sort((a, b) => (a[0] === b[0] ? a[3] - b[3] : (a[0] < b[0] ? -1 : 1)));
  return changes;
}



// ---------- Telegram 放場通知（🎯 中途放場 → topic 68798） ----------
const TG_CHAT = '5200360037';
const TG_THREAD = '68130';   // DM thread (2026-11-07 fix: 68798 topic deleted → thread not found)

let lastTgFingerprint = '';

async function notifyReleases(env, changesPayload, genHk, notifState) {
  if (!env.TG_BOT_TOKEN) return null;
  try {
    const rels = [];
    for (const sport of Object.keys(changesPayload.sports)) {
      for (const c of changesPayload.sports[sport]) {
        const [date, v, loc, sm, em, kind, oldC, newC] = c;
        // 🕛 等候室釋出（00:00-00:30 HKT batch）唔通知 — 系統性釋出唔算中途放場
        const relHm = genHk.slice(11);
        if (relHm >= '00:00' && relHm < '00:31' && (kind === 'new' || (kind === 'chg' && oldC === 0 && newC > 0))) continue;
        // 中途放場：0 → n（new 或 chg 由 0 升）
        if (kind === 'new' || (kind === 'chg' && oldC === 0 && newC > 0)) {
          rels.push({ sport, date, v, loc, sm, em, newC });
        }
      }
    }
    if (!rels.length) return null;
    // 🛡️ de-dupe（持久化）：同一批 release fingerprint 唔重發
    const fp = rels.map(r => `${r.sport}|${r.date}|${r.v}|${r.sm}`).sort().join(';');
    const persistedFp = (notifState && notifState.fp) || '';
    if (fp === lastTgFingerprint || fp === persistedFp) {
      console.log('tg notify skipped (same fingerprint as last send)');
      return null;
    }
    lastTgFingerprint = fp;

    const ICONS = { badminton: '🏸', basketball: '🏀', volleyball: '🏐', tennis: '🎾', 'turf-soccer-pitch': '⚽' };
    const SNAME = { badminton: '羽毛球', basketball: '籃球', volleyball: '排球', tennis: '網球', 'turf-soccer-pitch': '足球場' };
    const WD = ['一', '二', '三', '四', '五', '六', '日'];
    const lines = rels.slice(0, 15).map(r => {
      const wd = WD[(new Date(r.date + 'T12:00:00+08:00').getUTCDay() + 6) % 7];
      const [Y, M, D] = r.date.split('-');
      return `${ICONS[r.sport] || '🏟'} ${r.v}${r.loc ? ' ' + r.loc : ''} ${SNAME[r.sport] || r.sport}\n${parseInt(M)}月${parseInt(D)}日 (${wd}) ${String(Math.floor(r.sm / 60)).padStart(2, '0')}:${String(r.sm % 60).padStart(2, '0')}-${String(Math.floor(r.em / 60)).padStart(2, '0')}:${String(r.em % 60).padStart(2, '0')} · ${r.newC} 場`;
    });
    const text = `🏀 SmartPLAY 放場通知 🎯\n─────────────────\n${lines.join('\n')}\n─────────────────\n共 ${rels.length} 個中途放場 · 數據更新 ${genHk.slice(11, 16)}`;
    const payload = { chat_id: TG_CHAT, message_thread_id: parseInt(TG_THREAD), text };
    let resp = await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    let body = await resp.json().catch(() => ({}));
    // 重試一次（Telegram 偶發 429/5xx）
    if (!resp.ok || body.ok === false) {
      console.log('tg notify retry after fail:', resp.status, body.description);
      await new Promise(r => setTimeout(r, 1500));
      resp = await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      body = await resp.json().catch(() => ({}));
    }
    console.log('tg notify:', resp.ok && body.ok ? 'sent' : `FAILED ${resp.status} ${body.description || ''}`, rels.length, 'releases');
    if (!(resp.ok && body.ok)) return null;
    // 📜 回傳批次（由 mirror 同一個 commit 寫入 notif-state.json + notif.json → 免競態）
    const entry = notifBatchEntry(rels, genHk);
    entry.fp = fp;
    return entry;
  } catch (e) {
    console.log('tg notify failed:', e.message);
    return null;
  }
}

// ---------- session lifecycle tracking v2（只記 🎯 中途放場；day-7 定時放唔入記錄） ----------
const SESSION_TTL_DAYS = 365;

function minutesBetween(a, b) {
  // 'YYYY-MM-DD HH:MM' → minutes (HKT strings, same TZ so plain diff OK)
  const p = (s) => { const [d, t] = s.split(' '); const [Y, M, D] = d.split('-').map(Number); const [h, m] = t.split(':').map(Number); return Date.UTC(Y, M - 1, D, h, m); };
  try { return Math.max(0, Math.round((p(b) - p(a)) / 60000)); } catch (e) { return null; }
}

function buildSessions(changesPayload, prevSessions, genHk, datesWindow) {
  const state = new Map();
  const d7 = datesWindow ? datesWindow[6] : hkDateStr(6);
  for (const rec of (prevSessions.s || [])) {
    if (rec.d === d7) continue; // 舊 v1 state 入面嘅 day-7 記錄一次過清除
    state.set(rec.key, rec);
  }
  const toHM = (m) => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
  for (const sport of Object.keys(changesPayload.sports)) {
    for (const c of changesPayload.sports[sport]) {
      const [date, v, loc, sm, em, kind, oldC, newC] = c;
      if (date === d7) continue; // ⏰ 定時放（day-7 07:00 開波）— 唔入記錄
      // 🕛 等候室釋出（00:00-00:30 HKT 湧現嘅 batch）— 系統性釋出，唔算中途放場
      const relHm = genHk.slice(11);
      if (relHm >= '00:00' && relHm < '00:31' && (kind === 'new' || (kind === 'chg' && oldC === 0 && newC > 0))) continue;
      const st = toHM(sm), en = toHM(em);
      const key = sport + '|' + v + '|' + (loc || '') + '|' + date + '|' + st + '|' + en;
      const rec = state.get(key) || { key, sport, v, loc: loc || '', d: date, st, en,
        status: '', count: 0, reCount: 0, released: null, taken: null, alive: null, events: [] };
      if (kind === 'new' || (kind === 'chg' && oldC === 0 && newC > 0)) {
        if (rec.status === 'taken') rec.reCount += 1;
        rec.status = 'released';
        rec.count = newC;
        rec.released = genHk;
        rec.taken = null; rec.alive = null;
        rec.events.push({ t: genHk, k: rec.reCount > 0 ? 're' : 'rel', c: newC });
      } else if (kind === 'chg' && newC > 0 && oldC > newC) {
        // 部分被訂走（5→2 = 訂走 3 場但未清零）
        rec.count = newC;
        rec.events.push({ t: genHk, k: 'ptake', o: oldC, c: newC });
      } else if (kind === 'chg' && newC > 0 && oldC < newC) {
        rec.count = newC;
        rec.events.push({ t: genHk, k: 'chg', o: oldC, c: newC });
      } else if (kind === 'gone' || (kind === 'chg' && newC === 0)) {
        if (rec.status === 'released') {
          rec.status = 'taken';
          rec.count = 0;
          rec.taken = genHk;
          rec.alive = rec.released ? minutesBetween(rec.released, genHk) : null;
          rec.events.push({ t: genHk, k: 'take', o: oldC, alive: rec.alive });
        }
      }
      state.set(key, rec);
    }
  }
  const cutoff = new Date(Date.now() + 8 * 3600 * 1000 - SESSION_TTL_DAYS * 86400000).toISOString().slice(0, 10);
  const all = [];
  for (const rec of state.values()) {
    if (rec.d < cutoff) continue;
    // 只保留有「放場」開頭嘅記錄 — 純 chg/ptake（放場發生喺追蹤開始之前）係噪音
    if (!rec.events.some(e => e.k === 'rel' || e.k === 're')) continue;
    // 365 日保留：已訂滿（taken）場次事件壓縮 — 保留 rel/re/take 骨架 + alive，刪走中途 chg/ptake 噪音
    if (rec.status === 'taken') {
      const keep = rec.events.filter(e => e.k === 'rel' || e.k === 're' || e.k === 'take');
      const tail = rec.events[rec.events.length - 1];
      if (tail && !keep.includes(tail) && (tail.k === 'chg' || tail.k === 'ptake')) keep.push(tail);
      rec.events = keep;
    }
    // 場次日期已過 + 最後狀態仲係「放場中」（冇人訂）→ 壓縮成極簡記錄（保留首尾事件，中間 chg 全刪）
    if (rec.status === 'released' && rec.d < datesWindow[0] && rec.events.length > 6) {
      const firstRel = rec.events.find(e => e.k === 'rel' || e.k === 're');
      const tail = rec.events[rec.events.length - 1];
      rec.events = firstRel && firstRel !== tail ? [firstRel, tail] : [tail];
    }
    all.push(rec);
  }
  all.sort((a, b) => (b.events[b.events.length - 1]?.t || '').localeCompare(a.events[a.events.length - 1]?.t || ''));
  return { g: genHk, s: all };
}

function buildEspFeeds(dataFiles, prevAvail, genHk, prevSessions) {
  const datesWindow = Array.from({ length: 7 }, (_, i) => hkDateStr(i));
  const dateIdx = Object.fromEntries(datesWindow.map((d, i) => [d, i]));
  const bookable = new Set(datesWindow.slice(0, 6));

  const changesPayload = { g: genHk, prev: {}, sports: {} };
  const availPayload = { g: genHk, sports: {} };
  const evePayload = { g: genHk, prev: {}, sports: {} };
  const bVenues = [], bRows = [];
  const bVset = new Map();
  const bDates = datesWindow.slice(0, 6).map(d => {
    const dt = new Date(d + 'T12:00:00+08:00');
    return d.slice(5) + ' ' + WD_CN[(dt.getUTCDay() + 6) % 7];
  });

  for (const sport of ESP_SPORTS) {
    const raw = dataFiles[`data/${sport}.json`];
    if (!raw) continue;
    const recs = JSON.parse(raw);
    const c7 = compactRows(recs, new Set(datesWindow), dateIdx);
    // 🧹 audit fix 2026-11-12：todayPayload / index 已剷（today.json + index.json 無 consumer）
    // availPayload 仍要生成 — 下一輪 mirror 讀返嚟做 diff（prevAvail）
    const digest = compactDigest(recs, datesWindow, bookable);
    let ch = [];
    const prevDigest = prevAvail && prevAvail.sports && prevAvail.sports[sport];
    if (prevDigest) {
      ch = diffDigest(digest, prevDigest, datesWindow);
      changesPayload.prev[sport] = prevAvail.g || genHk;
    }
    changesPayload.sports[sport] = ch;
    evePayload.sports[sport] = ch.filter(c => c[3] >= EVE_START_MIN && bookable.has(c[0]));
    if (evePayload.sports[sport].length && changesPayload.prev[sport]) {
      evePayload.prev[sport] = changesPayload.prev[sport];
    }
    availPayload.sports[sport] = { v: digest.v, r: digest.r };

    const si = ESP_SPORTS.indexOf(sport);
    for (const row of c7.rows) {
      const [vi, di, diDate, sm, em, courts] = row;
      if (sm < EVE_START_MIN || diDate >= 6) continue;
      const vname = c7.venues[vi];
      if (!bVset.has(vname)) { bVset.set(vname, bVenues.length); bVenues.push(`${vname}|${c7.districts[di]}`); }
      bRows.push([bVset.get(vname), si, diDate, sm, em, courts]);
    }
  }
  bRows.sort((a, b) => a[0] - b[0] || a[2] - b[2] || a[3] - b[3]);

  const browsePayload = { g: genHk, k: ESP_SPORTS.map(s => ESP_ICONS[s]), d: bDates, v: bVenues, r: bRows };
  const sessions = buildSessions(changesPayload, prevSessions, genHk, datesWindow);
  // 公開 feed：只輸出有用欄位；state 檔存全量（含 events）
  const sessionsFeed = {
    g: genHk,
    s: sessions.s.map(r => ({ sport: r.sport, v: r.v, loc: r.loc, d: r.d, st: r.st, en: r.en,
      status: r.status, count: r.count, reCount: r.reCount, released: r.released, taken: r.taken,
      alive: r.alive, events: r.events })),
  };
  const esp = {
    // 🧹 audit fix 2026-11-12：剷走 dead feeds（無任何 consumer）：
    //   today.json  — ESP32 v2.1 起唔再用，網站亦唔用
    //   index.json  — 舊 CYD manifest，現有 CYD 淨係用 browse + changes-eve
    //   notif.json  — 網站用 notif-state.json（analyze），notif.json 30 批裁剪版無人用
    // 保留：avail.json（⚠️ 唔係 dead — worker 下一輪 mirror 讀佢做 prevAvail diff baseline）
    //        changes / changes-eve（ESP32 notifier + 網站）/ browse（CYD + 網站）/ sessions(-state) / notif-state
    'esp32/avail.json': JSON.stringify(availPayload),
    'esp32/changes.json': JSON.stringify(changesPayload),
    'esp32/changes-eve.json': JSON.stringify(evePayload),
    'esp32/browse.json': JSON.stringify(browsePayload),
    'esp32/sessions.json': JSON.stringify(sessionsFeed),
    'esp32/sessions-state.json': JSON.stringify(sessions),
  };
  esp.__changes = changesPayload; // 內部用：Telegram 通知
  return esp;
}

async function dispatchPages(env, hkMin) {
  // v3.3 throttle：*/2 mirror 每次都 dispatch 會令 Pages deployment 撞車（400 in-progress）
  // 改為每 10 分鐘（0/10/20/30/40/50 分）先 dispatch — 網站數據最多延遲 10 分鐘，ESP32/Telegram 唔受影響
  if (hkMin != null && hkMin % 10 !== 0) {
    console.log(`pages deploy skipped (min ${hkMin % 60}, 10-min cadence)`);
    return false;
  }
  try {
    await gh(env, 'POST', `/repos/${REPO}/actions/workflows/${PAGES_WF_ID}/dispatches`, { ref: BRANCH });
    console.log('pages deploy dispatched');
    return true;
  } catch (e) {
    console.log('pages dispatch failed:', e.message);
    return false;
  }
}


// ================= ESP32 屏狀態上報 =================
// CYD 每 3 分鐘 POST 當前畫面快照 → 存 repo esp32/status-state.json（有變先寫，避免 GitHub abuse）
// mirror 每次跑 → 生成 esp32/status.json（最新快照）+ esp32/status-history.json（滾動 48 小時）
const ESP_STATE_PATH = 'esp32/status-state.json';
const NOTIF_STATE_PATH = 'esp32/notif-state.json';
const NOTIF_HISTORY_MAX = 60;
const HIST_DIR = 'esp32/hist';   // 📊 永久放場歷史檔（月度聚合，唔會 trim）   // 保留最近 60 個通知批次（每批可能 1-15 個放場）
const ESP_HISTORY_MAX = 240;   // 滾動記錄條數上限（3min 一條 ≈ 12 小時；內容冇變唔會記）


/**
 * 放場通知歷史 feed（專為 CYD 通知歷史頁設計）
 * notif-state.json = { g, b: [ { t: <HK "MM-DD HH:MM">, n: <count>, r: [ {s,d,v,l,sm,em,c} ] } ] }
 */
// 🧹 audit fix 2026-11-12：buildNotifFeed 已剷（notif.json 無 consumer）

/**
 * 由一次放場通知 batch 建立 state entry
 */
// 📊 永久歷史聚合：把批次中的放場事件去重後累積入月度檔案 esp32/hist/YYYY-MM.json
// 事件 key = s|d|v|l|sm（同場同時段同一事件，只記 first_seen + 最後出現 batch + 出現批數）
// hist 檔結構: { m: "YYYY-MM", up: "YYYY-MM-DD HH:MM", e: {key: {s,d,v,l,sm,em,fSeen,lSeen,n}}, n: 總事件數 }
function histKey(r) {
  return `${r.s}|${r.d}|${r.v}|${r.l || ''}|${r.sm}`;
}
function histMonthOf(batchT) {  // batchT "MM-DD HH:MM"（年份由 genHk 推）
  return null; // 由 caller 傳完整日期
}
async function histUpdate(env, notifState, genHk) {
  try {
    const month = genHk.slice(0, 7);              // "YYYY-MM"
    const nowKey = genHk.slice(0, 16);            // "YYYY-MM-DD HH:MM"
    const path = `${HIST_DIR}/${month}.json`;
    let hist = null;
    try {
      hist = await ghReadJson(env, path);
    } catch (e) { hist = null; }
    if (!hist || !hist.e) hist = { m: month, up: nowKey, e: {}, n: 0 };

    // 1) 聚合當前 notifState 內所有批次（滾動窗口內全部 — 重複 key 冪等）
    for (const batch of notifState.b) {
      const bts = batch.t;                        // "MM-DD HH:MM"
      const full = `${month}-${bts.slice(3)}`;    // "YYYY-MM-DD HH:MM"（batch.t 已含 "MM-" 前綴）
      for (const r of (batch.r || [])) {
        const k = histKey(r);
        const ev = hist.e[k];
        if (!ev) {
          hist.e[k] = { s: r.s, d: r.d, v: r.v, l: r.l || '', sm: r.sm, em: r.em, fS: full, lS: full, n: 1 };
          hist.n++;
        } else {
          ev.n++;
          ev.lS = full;
        }
      }
    }
    hist.up = nowKey;
    // 慳 API：每 30 分鐘先寫一次（比對上一個 up 的 HH:MM 差）
    const lastHM = (hist.up || '').slice(11, 16);
    const curHM = nowKey.slice(11, 16);
    const toMin2 = s => parseInt(s.slice(0,2),10)*60 + parseInt(s.slice(3,5),10);
    const gap = (toMin2(curHM) - toMin2(lastHM) + 1440) % 1440;
    if (lastHM && gap < 30) {
      console.log('hist skip (gap', gap, 'min < 30)');
      return;
    }
    await ghWriteJson(env, path, hist, `📊 hist ${month} ${nowKey}`);
    console.log('hist updated:', path, 'events:', hist.n);
  } catch (e) {
    console.log('hist update skipped:', e.message);
  }
}

// ================= ⏰ 搶場大戰（07:00-07:30 day-7 開賣追蹤）=================
// 每朝 06:50 起，diff 基準改用 D6（day-7）digest：開賣前場數 vs 開賣後場數 = 被搶走幾多
// 記錄每一 poll 嗰啲場由 X 場跌走（被訂）嘅時間序 = 預訂先後次序
const GRAB_STATE_PATH = 'esp32/grab-state.json';
const GRAB_DIR = 'esp32/hist-grab';

function d6Digest(records, datesWindow) {
  // 同 compactDigest 一樣但針對 D6（day-7）
  const d6 = datesWindow[6];
  const venues = [], rows = [];
  const vmap = new Map();
  for (const r of records) {
    const d = (r.Available_Date || '').trim();
    if (d !== d6) continue;
    const courts = parseInt(r.Available_Courts, 10);
    if (!courts || courts <= 0) continue;
    const v = (r.Venue_Name_TC || '').trim();
    const loc = (r.Facility_Location_Name_TC || '').trim();
    const st = (r.Session_Start_Time || '').slice(0, 5);
    const en = (r.Session_End_Time || '').slice(0, 5);
    if (!v || st.length !== 5) continue;
    const key = v + '\u0001' + loc;
    if (!vmap.has(key)) { vmap.set(key, venues.length); venues.push([v, loc]); }
    rows.push([vmap.get(key), 0, toMin(st), toMin(en), courts]);
  }
  return { v: venues, r: rows };
}

// 搶場 state: { d: "YYYY-MM-DD"（追緊嗰日）, base: {s: {v,r}}（開賣前快照）, log: [{t, n, r:[{s,v,l,sm,em,old,nw}]}] }
// 每朝 06:50-06:59 建立 base；07:00-07:35 diff 記錄；07:36 完成 → 寫入月度 hist-grab + 當日檔 esp32/grab.json
async function grabRadar(env, dataFiles, genHk, hkMin, ref) {
  try {
    const hm = parseInt(genHk.slice(11, 13), 10) * 60 + parseInt(genHk.slice(14, 16), 10);
    const today = genHk.slice(0, 10);
    const inWindow = (hm >= 410 && hm <= 460);   // 06:50-07:40（07:36 完成報告都要入 window）
    if (!inWindow) return null;
    // 讀 state
    let st = null;
    try { st = await ghReadJson(env, GRAB_STATE_PATH, ref); } catch (e) { st = null; }
    const today6 = hkDateStr(6);
    // 開賣前（06:50-06:59）：建立 base
    if (hm < 420) {
      const snap = {};
      for (const ds of SITE_DATASETS) {
        const raw = dataFiles[`data/${ds}.json`];
        if (!raw) continue;
        snap[ds] = d6Digest(JSON.parse(raw), Array.from({length:7},(_,i)=>hkDateStr(i)));
      }
      st = { d: today6, base: snap, log: [] };
      console.log('grab base built:', today6, Object.keys(snap).length, 'sports');
      return { state: st, files: { [GRAB_STATE_PATH]: JSON.stringify(st) } };
    }
    if (!st || st.d !== today6 || !st.base) return null;   // 冇 base（e.g. worker 嗰陣死咗）
    // 開賣後（07:00-07:35）：diff 當前 D6 vs base
    const entry = { t: genHk.slice(11), n: 0, r: [] };
    for (const ds of Object.keys(st.base)) {
      const raw = dataFiles[`data/${ds}.json`];
      if (!raw) continue;
      const cur = d6Digest(JSON.parse(raw), Array.from({length:7},(_,i)=>hkDateStr(i)));
      const prevD = st.base[ds];
      const curMap = new Map();
      for (const r of cur.r) curMap.set(cur.v[r[0]][0] + '\u0001' + (cur.v[r[0]][1] || '') + '|' + r[2] + '|' + r[3], r[4]);
      const prevMap = new Map();
      for (const r of prevD.r) prevMap.set(prevD.v[r[0]][0] + '\u0001' + (prevD.v[r[0]][1] || '') + '|' + r[2] + '|' + r[3], r[4]);
      for (const [k, oldC] of prevMap.entries()) {
        const newC = curMap.get(k) ?? 0;
        if (newC < oldC) {
          const [vn, rest] = k.split('\u0001');
          const [loc, sm, em] = rest.split('|');
          const toHM = m => String(Math.floor(m/60)%24).padStart(2,'0') + ':' + String(m%60).padStart(2,'0');
          entry.r.push({ s: ds, v: vn, l: loc || '', sm: toHM(parseInt(sm,10)), em: toHM(parseInt(em,10)), old: oldC, nw: newC });
          entry.n += oldC - newC;
        }
      }
    }
    if (entry.n > 0) {
      entry.r.sort((a, b) => (b.old - b.nw) - (a.old - a.nw));
      entry.r = entry.r.slice(0, 40);
      st.log.push(entry);
      console.log('grab log:', entry.n, 'courts grabbed');
    }
    const outFiles = { [GRAB_STATE_PATH]: JSON.stringify(st) };
    // 07:36 完成日 → 寫日報 + 月度 hist-grab
    if (hm >= 456) {
      const totalGrabbed = st.log.reduce((s, e) => s + e.n, 0);
      // 月度聚合：每場次 key 記 first-grab 時間（預訂先後次序）
      const month = today.slice(0, 7);
      const gpath = `${GRAB_DIR}/${month}.json`;
      let gh_ = null;
      try { gh_ = await ghReadJson(env, gpath, ref); } catch (e) { gh_ = null; }
      if (!gh_ || !gh_.e) gh_ = { m: month, up: genHk, d: {}, e: {}, n: 0 };
      for (const e of st.log) {
        for (const r of e.r) {
          const k = `${r.s}|${today6}|${r.v}|${r.l || ''}|${r.sm}`;
          if (!gh_.e[k]) {
            const lost = r.old - r.nw;
            gh_.e[k] = { s: r.s, d: today6, v: r.v, l: r.l || '', sm: r.sm, em: r.em, lost: r.old - r.nw, t0: e.t, t1: e.t, tot: lost };
            gh_.n++;
          } else {
            gh_.e[k].tot += r.old - r.nw;
            gh_.e[k].t1 = e.t;
          }
        }
      }
      gh_.d[today6] = { up: genHk, log: st.log };
      gh_.up = genHk;
      outFiles[gpath] = JSON.stringify(gh_);
      // 當日檔（網站即睇）
      outFiles['esp32/grab.json'] = JSON.stringify({ d: today6, up: genHk, total: totalGrabbed, log: st.log });
      console.log('grab day ready:', today6, totalGrabbed);
      return { state: st, files: outFiles };
    }
    return { state: st, files: outFiles };
  } catch (e) {
    console.log('grab radar skipped:', e.message);
    return null;
  }
}

function notifBatchEntry(rels, genHk) {
  return {
    t: genHk.slice(5, 16),          // "MM-DD HH:MM"
    n: rels.length,
    r: rels.slice(0, 8).map(r => ({
      s: r.sport, d: r.date, v: r.v, l: r.loc || '', sm: r.sm, em: r.em, c: r.newC,
    })),
  };
}


async function ghWriteJson(env, path, obj, message) {
  let fileSha = null;
  try {
    const fr = await gh(env, 'GET', `/repos/${REPO}/contents/${path}?ref=${BRANCH}`);
    fileSha = fr.sha;
  } catch (e) { /* 404 → new file */ }
  await gh(env, 'PUT', `/repos/${REPO}/contents/${path}`, {
    message: message || `update ${path}`,
    content: btoa(unescape(encodeURIComponent(JSON.stringify(obj)))),
    ...(fileSha ? { sha: fileSha } : {}),
  });
}

async function ghReadJson(env, path, ref) {
  const r = await gh(env, 'GET', `/repos/${REPO}/contents/${path}?ref=${ref || BRANCH}`);
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(r.content.replace(/\n/g, '')), c => c.charCodeAt(0))));
}

async function handleEspReport(env, request) {
  try {
    const body = await request.json();
    const now = new Date();
    const hk = new Date(now.getTime() + 8 * 3600 * 1000);
    const entry = {
      ts: now.toISOString(),
      hk: hk.toISOString().replace('T', ' ').slice(0, 19),
      id: String(body.id || 'cyd').slice(0, 16),
      fw: String(body.fw || '').slice(0, 24),
      district: String(body.district || '').slice(0, 24),
      date: String(body.date || '').slice(0, 24),   // dateLabel 或 '全部日子'
      page: Number(body.page) || 0,
      pages: Number(body.pages) || 0,
      rows: Number(body.rows) || 0,
      line: String(body.line || '').slice(0, 48),   // 第一行顯示內容（sport+date）
      rssi: Number(body.rssi) || 0,
      heap: Number(body.heap) || 0,
      up: Number(body.up) || 0,                     // uptime 秒
    };
    // history key = 畫面內容（唔含 rssi/heap/up — 呢啲係健康數據唔係畫面）
    const screenKey = [entry.id, entry.district, entry.date, entry.page, entry.line, entry.rows].join('|');
    let state = { latest: null, history: [], key: '' };
    let fileSha = null;
    try {
      const fr = await gh(env, 'GET', `/repos/${REPO}/contents/${ESP_STATE_PATH}?ref=${BRANCH}`);
      fileSha = fr.sha;
      state = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(fr.content.replace(/\n/g, '')), c => c.charCodeAt(0))));
    } catch (e) {} // 404 = 第一條報告
    if (state.key !== screenKey) {
      entry.screen = screenKey;
      state.history.push(entry);
      if (state.history.length > ESP_HISTORY_MAX) state.history = state.history.slice(-ESP_HISTORY_MAX);
      state.key = screenKey;
    }
    state.latest = entry;
    await gh(env, 'PUT', `/repos/${REPO}/contents/${ESP_STATE_PATH}`, {
      message: `📡 ESP32 report ${entry.hk}`,
      content: btoa(unescape(encodeURIComponent(JSON.stringify(state)))),
      ...(fileSha ? { sha: fileSha } : {}),
    });
    console.log('esp report saved:', entry.district, entry.date, 'p' + entry.page);
  } catch (e) {
    console.error('esp report failed:', e.message);
  }
}

// mirror 內叫：讀 state → 生成 status.json + status-history.json
function buildEspStatusFeeds(stateJson) {
  if (!stateJson || !stateJson.latest) return {};
  const latest = stateJson.latest;
  const status = { g: latest.hk, ...latest };
  const history = (stateJson.history || []).slice(-ESP_HISTORY_MAX);
  return {
    'esp32/status.json': JSON.stringify(status),
    'esp32/status-history.json': JSON.stringify({ g: latest.hk, n: history.length, h: history }),
  };
}

async function mirror(env, hkMin) {
  console.log('mirror start');
  const t0 = Date.now();
  // 🔒 commit lock：防止 */1 cron 重疊（mirror ~40-55s，每分鐘 fire 會撞）
  // 檢查最新 commit 時間，如果 < 90s 內 → 上一個 run 仲跑緊 → skip
  // 📉 audit fix 2026-11-12（2.a repo 瘦身）：lock 由 120s 提升到 150s
  // → 實際 commit 頻率由每分鐘降到 ~2.5 分鐘一次，repo 歷史增長 -60%
  // 數據延遲代價：網站/ESP32 通知最多舊 2.5 分鐘（原本 1 分鐘）— 換取 repo 壽命延長到 ~2029
  try {
    const ref = await gh(env, 'GET', `/repos/${REPO}/git/ref/heads/${BRANCH}`);
    const commit = await gh(env, 'GET', `/repos/${REPO}/git/commits/${ref.object.sha}`);
    const lastCommitMs = new Date(commit.committer.date).getTime();
    const ageMs = Date.now() - lastCommitMs;
    if (ageMs < 150000) {
      console.log(`mirror skip (commit lock: last commit ${Math.round(ageMs/1000)}s ago < 150s)`);
      return;
    }
  } catch (e) {
    console.log('commit lock check failed (proceeding):', e.message);
  }

  // 0. head + previous data files (diff source) via raw.githubusercontent
  const ref = await gh(env, 'GET', `/repos/${REPO}/git/ref/heads/${BRANCH}`);
  const headSha = ref.object.sha;
  const headCommit = await gh(env, 'GET', `/repos/${REPO}/git/commits/${headSha}`);
  const oldTreeSha = headCommit.tree.sha;

  // v2.1 fix: prev = compact avail digest (~100KB) instead of 5×8.5MB raw data files.
  // The old approach blew the isolate (40MB text + JSON.parse) → try/catch swallowed → prev={} → diff always 0 → ESP32 zero notifications.
  let prevAvail = null;
  try {
    // Use GitHub contents API (base64) — raw.githubusercontent CDN cache can serve 404/stale for freshly pushed files
    const ar = await gh(env, 'GET', `/repos/${REPO}/contents/esp32/avail.json?ref=${headSha}`);
    const b64 = ar.content.replace(/\n/g, '');
    const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    prevAvail = JSON.parse(new TextDecoder().decode(bytes));
  } catch (e) {
    console.log('prev avail fetch failed:', e.message);
  }
  let prevSessions = { s: [] };
  try {
    const sr = await gh(env, 'GET', `/repos/${REPO}/contents/esp32/sessions-state.json?ref=${headSha}`);
    const sb = sr.content.replace(/\n/g, '');
    prevSessions = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(sb), c => c.charCodeAt(0))));
  } catch (e) {
    console.log('prev sessions-state fetch failed:', e.message);
  }

  // 1. fetch datasets (sequential, gentle on LCSD)
  //    v3.3：場地 5 個每次跑；活動 activity-prog（11MB/29s）每 15 分鐘先跑 — mirror 由 122s 減到 ~93s 支援 */2 cron
  const includeActivity = includeActivityFlag(hkMin);
  const toFetch = includeActivity ? SITE_DATASETS.concat(ACTIVITY_DATASETS) : SITE_DATASETS;
  const files = {};
  let total = 0;
  // 並行 fetch（3 個一組）— WAF 實測 3 並行安全；mirror 由 ~93s 減到 ~40-55s，遠離 invocation 時限
  for (let i = 0; i < toFetch.length; i += 3) {
    const batch = toFetch.slice(i, i + 3);
    const t1 = Date.now();
    const results = await Promise.all(batch.map(async ds => {
      const resp = await fetch(`${BASE}/${ds}/file`, {
        headers: { 'User-Agent': 'SmartPlay-Live-Worker', 'Accept-Encoding': 'gzip' },
      });
      if (!resp.ok) throw new Error(`fetch ${ds}: ${resp.status}`);
      let data = await resp.json();
      const s = JSON.stringify(data);
      const n = Array.isArray(data) ? data.length : 0;
      data = null; // isolate 重用時加速 GC
      return { ds, s, n };
    }));
    for (const r of results) {
      files[`data/${r.ds}.json`] = r.s;
      total += r.n;
    }
    console.log(`  [${batch.join('+')}]: ${(Date.now() - t1) / 1000}s`);
  }
  console.log(`activity-prog: ${includeActivity ? 'included' : 'skipped (15-min cadence)'}`);
  const genHk = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 16);
  files['data/meta.json'] = JSON.stringify({
    generated_utc: new Date().toISOString(),
    generated_hk: genHk,
    source: BASE,
    datasets: toFetch,
    total_records: total,
    activity_refreshed: includeActivity,
    mirror: 'cloudflare-worker-v3.3',
  });

  console.log(`fetched ${total} records in ${(Date.now() - t0) / 1000}s`);

  // 2. build ESP32 feeds inline
  let espFiles = {};
  try {
    espFiles = buildEspFeeds(files, prevAvail, genHk, prevSessions);
    console.log('esp feeds:', Object.entries(espFiles).map(([k, v]) => `${k.split('/')[1]}:${(v.length / 1024).toFixed(1)}KB`).join(' '));
  } catch (e) {
    console.log('esp feed build failed (data still committed):', e.message);
  }
  // 2a-bis. ⏰ 搶場大戰（06:50-07:35 先啟動，其他時間 no-op）— 回傳 files 原子寫入同一個 commit
  try {
    const gr = await grabRadar(env, files, genHk, hkMin, headSha);
    if (gr && gr.files) Object.assign(espFiles, gr.files);
  } catch (e) { console.log('grabRadar err:', e.message); }
  // 2b. ESP32 屏狀態 feeds（上報 state → status.json + status-history.json）
  try {
    const espState = await ghReadJson(env, ESP_STATE_PATH);
    const stFiles = buildEspStatusFeeds(espState);
    Object.assign(espFiles, stFiles);
  } catch (e) {
    console.log('esp status feeds skipped:', e.message);
  }
  // 2c. 📜 放場通知歷史（notif-state.json + notif.json 同一個 commit 寫入 → 免 head 競態）
  let notifPrev = { b: [] };
  try {
    notifPrev = await ghReadJson(env, NOTIF_STATE_PATH);
  } catch (e) {
    console.log('notif state read skipped:', e.message);
  }
  const notifState = {
    g: genHk,
    b: Array.isArray(notifPrev.b) ? notifPrev.b : [],
    fp: notifPrev.fp || '',
  };
  // 🎯 Telegram 放場通知（diff 基於 prev avail）→ 同時收集放場記錄批次
  if (espFiles.__changes) {
    const newBatch = await notifyReleases(env, espFiles.__changes, genHk, notifState);
    delete espFiles.__changes;
    if (newBatch) {
      const lastB = notifState.b[notifState.b.length - 1];
      if (!lastB || lastB.t !== newBatch.t) {
        const { fp, ...batch } = newBatch;   // fp 唔入 batch（只留頂層）
        notifState.b.push(batch);
        while (notifState.b.length > NOTIF_HISTORY_MAX) notifState.b.shift();
      }
      notifState.fp = newBatch.fp;
      notifState.g = genHk;
      // 📊 永久歷史：有新批先聚合（月度檔案，另用 ghWriteJson 獨立 commit — 唔阻塞主 mirror commit）
      await histUpdate(env, notifState, genHk);
    }
  }
  // 📜 通知 state（同一個 commit → CYD 一次過載入到最新）
  // 🧹 audit fix：notif.json 已剷（無 consumer；網站 analyze 用 notif-state.json）
  espFiles['esp32/notif-state.json'] = JSON.stringify(notifState);

  // 3. blobs (data + esp32 feeds in ONE commit) — 一次生成，兩個 branch 共用
  const entries = [];
  for (const [path, content] of Object.entries({ ...files, ...espFiles })) {
    const blob = await gh(env, 'POST', `/repos/${REPO}/git/blobs`, { content, encoding: 'utf-8' });
    entries.push({ path, mode: '100644', type: 'blob', sha: blob.sha });
  }

  // 4+5. tree → commit → push（帶 retry：head 被其他人推走就 re-read 再試）
  // 雙寫（#140 D3）：同一批 blobs push 去兩個 branch。main 繼續寫（cutover 前唔停），
  // data（orphan）同步寫入 — 讀取端可先切 data，對比一致先停 main。
  const msg = `🔄 SmartPLAY mirror ${new Date().toISOString()} [v2 inline-esp]`;
  const pushBranch = async (branch) => {
    const r = await gh(env, 'GET', `/repos/${REPO}/git/ref/heads/${branch}`);
    let curHead = r.object.sha;
    const hc = await gh(env, 'GET', `/repos/${REPO}/git/commits/${curHead}`);
    let curTree = hc.tree.sha;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const tree = await gh(env, 'POST', `/repos/${REPO}/git/trees`, { base_tree: curTree, tree: entries });
        if (tree.sha === curTree) {
          console.log(`no data change, skip commit (${branch})`);
          return 'no-change';
        }
        const newCommit = await gh(env, 'POST', `/repos/${REPO}/git/commits`, {
          message: msg,
          tree: tree.sha,
          parents: [curHead],
        });
        await gh(env, 'PATCH', `/repos/${REPO}/git/refs/heads/${branch}`, { sha: newCommit.sha, force: false });
        return newCommit.sha;
      } catch (e) {
        console.log(`commit push ${branch} attempt`, attempt + 1, 'failed:', e.message.slice(0, 140));
        if (attempt === 2) throw e;
        await new Promise(r => setTimeout(r, 1500));
        const ref2 = await gh(env, 'GET', `/repos/${REPO}/git/ref/heads/${branch}`);
        curHead = ref2.object.sha;
        const hc2 = await gh(env, 'GET', `/repos/${REPO}/git/commits/${curHead}`);
        curTree = hc2.tree.sha;
      }
    }
  };
  const pushed = await pushBranch(BRANCH);
  let pushedData = null;
  try {
    pushedData = await pushBranch(DATA_BRANCH);
  } catch (e) {
    // data push 失敗唔可拖垮 main commit（雙寫過渡期 main 仍係權威）
    console.log('data branch push FAILED (main already committed):', e.message.slice(0, 140));
  }
  console.log(`committed main=${pushed} data=${pushedData} (${total} records) in ${(Date.now() - t0) / 1000}s`);

  // 6. dispatch Pages deploy（PAT push 觸發 push: workflows，dispatch 保險即刻 deploy）
  // Pages deploy 由 PAT push 自動觸發（on:push）— 唔使 dispatch（避免雙 run 撞車）
  return newCommit.sha;
}

export default {
  async scheduled(controller, env, ctx) {
    const cron = controller.cron;
    const d = new Date(controller.scheduledTime + 8 * 3600 * 1000);
    const hkMin = d.getUTCHours() * 60 + d.getUTCMinutes();
    if (!windowFor(cron, hkMin)) {
      console.log(`cron ${cron} gate skip (now HKT min-of-day ${hkMin})`);
      return;
    }
    ctx.waitUntil(
      mirror(env, hkMin)
        .then(r => console.log('scheduled done:', r))
        .catch(e => console.error('scheduled failed:', e))
    );
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return new Response(JSON.stringify({ ok: true, time: new Date().toISOString() }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.pathname === '/') {
      // #309 d3：根路徑回 200（之前跌入尾部 404；/health 以外嘅健康檢查用）
      return new Response(JSON.stringify({
        ok: true,
        service: 'smartplay-live-mirror',
        version: 'v2',
        time: new Date().toISOString(),
        endpoints: ['/health', '/run', '/esp/report'],
      }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.pathname === '/tg-test') {
      // 驗證 TG secret + thread 發送 — 返回 getMe + sendMessage 結果（診斷用）
      // 🔒 audit fix 2026-11-12：加 RUN_KEY auth（之前無鎖，任何人 GET 觸發 TG message + bot username 偵察）
      const key = url.searchParams.get('key') || request.headers.get('x-run-key') || '';
      if (!env.RUN_KEY || key !== env.RUN_KEY) return new Response('unauthorized', { status: 401 });
      const me = await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/getMe`).then(r => r.json()).catch(e => ({ err: e.message }));
      const sm = await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: TG_CHAT, message_thread_id: parseInt(TG_THREAD), text: '🧪 /tg-test 連線測試 ' + new Date().toISOString() }),
      }).then(r => r.json()).catch(e => ({ err: e.message }));
      return new Response(JSON.stringify({ bot: me.ok ? me.result.username : me, send: sm.ok ? { delivered: true, mid: sm.result.message_id, thread: sm.result.message_thread_id } : sm }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (url.pathname === '/run') {
      // manual trigger — bypasses window gate (testing / catch-up); requires secret key
      const key = url.searchParams.get('key') || request.headers.get('x-run-key') || '';
      if (!env.RUN_KEY || key !== env.RUN_KEY) return new Response('unauthorized', { status: 401 });
      const d = new Date(Date.now() + 8 * 3600 * 1000);
      const hkMin = d.getUTCHours() * 60 + d.getUTCMinutes();
      ctx.waitUntil(mirror(env, hkMin).then(r => console.log('manual done:', r)).catch(e => console.error('manual failed:', e)));
      return new Response('mirror started (async)', { status: 202 });
    }
    if (url.pathname === '/esp/report' && request.method === 'POST') {
      // sync await — fetch handler waitUntil 喺呢個 account 被早斬（/run 同款問題），GitHub PUT 會死
      // 🔒 audit fix 2026-11-12：加 device key auth（ESP32 帶 ?key=，防偽造報告寫入 repo）
      const key = url.searchParams.get('key') || request.headers.get('x-device-key') || '';
      if (!env.RUN_KEY || key !== env.RUN_KEY) return new Response('unauthorized', { status: 401 });
      const ok = await handleEspReport(env, request).catch(e => ({ err: e.message }));
      return new Response(JSON.stringify({ ok: !ok || !ok.err ? true : false, ...ok }), { headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('SmartPLAY mirror v2. GET /health or GET /run.', { status: 404 });
  }
};
