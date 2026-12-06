# Play Finder — Monorepo ARCHITECTURE

> Parent: [hkteddychan/IamTeddy#140](https://github.com/hkteddychan/IamTeddy/issues/140)（Spec: `#140@v1`）
> 本單：[hkteddychan/IamTeddy#305](https://github.com/hkteddychan/IamTeddy/issues/305)（D1 Design）
> 狀態：設計文件；**本單唔做實際目錄搬遷**（搬遷見 D2，#306）。目標：2026-12-11 18:00 HKT 前完成整條 monorepo 線。
> 最後核實：2026-12-05（main `5079a74`；Pages 200、mirror `/health` 200、mirror `/` 404——見 §8）。

## 1. 目標

將 3 個 Play Finder 相關 repo 合併成 **1 個 monorepo `hkteddychan/play-finder`**，入面包齊：

- **Play Finder Web**（GitHub Pages 網站）
- **Play Finder**（Android App，Kotlin + Compose）
- 數據管道（Cloudflare Worker mirror + poller）＋ ESP32 firmware

設計決定（#140 已拍板，本文件只係落盤）：

1. **保留 `play-finder` 做 monorepo**（public、有 Pages、有 Actions、有 release 歷史）。**唔開新 repo，唔刪任何 repo**。
2. **唔硬改對外 URL**：保留 repo 名，Pages 改 deploy 路徑而唔改 URL；ESP32 OTA URL 過渡期雙寫 ≥ 7 日，唔即刻斷。
3. **數據同代碼分家**：`data/*.json`、`esp32/*.json` 搬去 orphan branch `data`；main 唔再每分鐘 commit。
4. **Vault 搬完 worker 後 archive（read-only），唔刪**；`audit/` 留喺 private repo，唔搬入 public。
5. **唔 merge 唔屬於 Play Finder 嘅嘢**：`feature/browse-page` 嘅 `driver/`（pgdrive）唔 merge。

## 2. 目標目錄結構（D2 完成後）

```text
play-finder/                 # monorepo root（public）
├── web/                        # Pages 網站：index.html、privacy/、ads.txt、assets
│                               # Pages 由 web/ deploy；URL 唔變
├── android/                    # Play Finder Gradle project（由 playfinder branch 搬入）
│   ├── app/                    # Kotlin + Compose（namespace com.playfinder.app）
│   ├── gradle/                 # wrapper
│   └── settings.gradle.kts     # rootProject.name = "PlayFinder"
├── worker/                     # Cloudflare Worker mirror（由 vault 搬入，git subtree 保留歷史）
│   ├── worker.js               # smartplay-live-mirror
│   └── wrangler.toml           # name = "smartplay-live-mirror"，cron 每分鐘
├── poller/                     # Python poller（原位）＋ tests/
├── esp32/                      # firmware .ino ＋ fetch_esp32.py（feed JSON 搬走去 data branch）
├── ops/                        # systemd units ＋ runbook
├── docs/                       # 本文件、RUNBOOK.md、specs/、proposals/
├── data/                       # （D3 前暫存）現況：data/*.json 喺 main；D3 後搬去 data branch
└── .github/workflows/          # 每個 component 一條，用 paths: filter
```

**現況對照（D2 之前，main `5079a74`）**：`index.html`、`privacy/`、`ads.txt` 喺 root（未搬 `web/`）；Android 全部喺 `playfinder` branch（未 merge 入 main）；worker 喺 `smartplay-live-vault`（private）；`poller/`、`esp32/`、`ops/`、`docs/` 已喺 main。

## 3. 組件圖

```mermaid
flowchart TB
    subgraph LCSD["康文署 SmartPLAY 開放數據"]
        API["data.smartplay.lcsd.gov.hk<br/>/rest/cms/api/v1/publ/contents/open-data"]
    end
    subgraph CF["Cloudflare"]
        W["worker/ — smartplay-live-mirror<br/>worker.js + wrangler.toml<br/>cron */1 min（免費 plan 5 triggers 已滿）"]
    end
    subgraph GH["GitHub — hkteddychan/play-finder"]
        MAIN["main branch<br/>web/ · android/ · worker/ · poller/ · esp32/ · ops/ · docs/"]
        DATA["data branch（orphan，D3 起）<br/>data/*.json · esp32/*.json"]
        REL["Release esp32-fw<br/>notifier.bin / cyd.bin"]
        ACT["Actions：Pages deploy · Android APK<br/>ESP32 Firmware · ESP32 Feed · ESP32 OTA"]
    end
    subgraph SRV["Server（systemd）"]
        P["poller/ — Python 11 modules<br/>cycle / fetch / diff / notify"]
    end
    subgraph CLIENT["用戶端"]
        WEB["web/ — GitHub Pages 網站"]
        AND["android/ — PlayFinder App<br/>com.playfinder.app"]
        ESP["esp32/ — notifier + CYD 觸屏"]
    end
    API -->|"fetch：badminton / basketball / volleyball<br/>tennis / turf-soccer-pitch / activity-prog"| W
    API -->|"fetch（同一 LCSD API）"| P
    W -->|"commit data/ + esp32/（每 ~60s，commit lock 防重疊）"| MAIN
    W -->|"D3 後：改 commit 去 data branch"| DATA
    W -.->|"dispatch Pages deploy workflow"| ACT
    P -->|"Telegram 通知（新場／釋放）"| TG["Telegram 用戶"]
    MAIN -->|"Pages deploy（update-data.yml）"| WEB
    DATA -->|"Web / APK / ESP32 改讀<br/>raw.githubusercontent.com/.../data/..."| WEB
    DATA -->|"ESP32 feed"| ESP
    MAIN -->|"arduino-cli 編譯 → Release"| REL
    REL -->|"OTA manifest esp32/firmware.json<br/>每 6 小時 check"| ESP
    WEB -->|"瀏覽場地供應"| TG
    AND -->|"讀同一 data（Room cache + WorkManager 輪詢）"| DATA
```

## 4. 各組件

### 4.1 `web/` — GitHub Pages 網站

- 來源：現況 root 嘅 `index.html`（94 KB）、`privacy/`、`ads.txt`；D2 搬入 `web/`，Pages 改由 `web/` deploy，URL 唔變。
- 數據來源：現況讀 repo 內 `data/*.json`；D3 後改讀 `data` branch（`raw.githubusercontent.com/hkteddychan/play-finder/data/...`），過渡期雙寫 ≥ 7 日。
- Deploy：`.github/workflows/update-data.yml`（Deploy Pages；main 有 push 即觸發，concurrency `pages` 收斂排隊，deploy 失敗最多 retry 4 次）。

### 4.2 `android/` — Play Finder Android App

- 來源：`playfinder` branch 嘅 Gradle project，D2 rebase 入 `android/`；`package`／`namespace` **`com.playfinder.app` 唔改**；`rootProject.name = "PlayFinder"`。
- 技術：Kotlin + Compose、Hilt、Room（`PlayFinderDatabase`）、WorkManager（`SlotPollWorker` 輪詢釋放位）、`compileSdk 35`。
- 主要畫面／模組：`HomeScreen`、`ActivitiesScreen`、`AlertsScreen`、`SettingsScreen`；`FilterEngine`、`ReleaseDetector`、`WatchlistStore`、`AlertNotifier`。
- 出品：APK 經 GitHub Release 出（allowlist 內）。**Play Store 上架唔喺今次範圍**（對外發布要 Teddy 批）。AdMob 正式 ID 唔喺今次範圍。
- 簽署：release signing 由 `keystore.properties` 驅動（**永不 commit**）；CI 用 secret `KEYSTORE_B64`／`KEYSTORE_PASS`／`KEY_ALIAS`／`KEY_PASS`。Infisical 冇 keystore → 只出 debug APK，寫 BLOCKED 等 Teddy 提供。

### 4.3 `worker/` — Cloudflare Worker mirror

- 來源：`smartplay-live-vault`（private）嘅 `worker/worker.js` + `wrangler.toml`，D2 用 `git subtree` 搬入，保留歷史。
- `wrangler.toml`：`name = "smartplay-live-mirror"`，`compatibility_date = "2024-09-01"`，`[triggers] crons = ["* * * * *"]`（每分鐘；免費 plan cron trigger 上限 5 個已滿，**唔加新 trigger**）。
- 行為：每分鐘 fire；`shouldRunNow()` 按 HKT 時段 gate；`mirror()` 用 commit lock（上次 commit ＜ 90s → skip）防重疊；場地數據每輪跑，`activity-prog`（11 MB，~29s）每 30 分鐘先 fetch；同一 run 順手起埋 ESP32 精簡 feed；commit `data/` + `esp32/` + `meta.json` 一個 commit；之後 dispatch Pages deploy workflow（`PAGES_WF_ID 390903074`），feed 約 1–2 分鐘上線。
- 路由：`GET /health` → 200；`GET /` → 404（已知問題，見 #80，D5 修好）。D3 後改 commit 去 `data` branch。
- Secret：只用 `env.GITHUB_PAT`／`RUN_KEY`／`TG_BOT_TOKEN`，**冇 hard-code secret**（已 regex 掃過）。

### 4.4 `poller/` — Python poller（Server 端）

- 位置：main 原位（`poller/` 11 個 module：`main`、`cycle`、`fetch`、`parse`、`diff`、`gate`、`notify`、`db`、`seq`、`config`、`schema.sql`）＋ `tests/`（11 個 pytest）。
- 運行：Server 上 systemd（`ops/smartplay-poller.service`、`ops/smartplay-alert@.service`）；`CYCLE_SECONDS = 60`，`STAGGER_SECONDS = 8`，`ACTIVITY_EVERY_SECONDS = 900`。
- 職責：同 worker 互補嘅第二條數據線——直接打 LCSD API、diff 場地變化、經 Telegram 通知用戶（`TG_TOKEN`／`TG_CHAT`／`TG_THREAD`）；可選 ntfy（`NTFY_URL`）同 R2（`R2_ENDPOINT`／`R2_BUCKET`／`R2_ACCESS_KEY`／`R2_SECRET_KEY`）；state 存 SQLite（`DB_PATH`，預設 `/opt/smartplay/state.db`）；WAF challenge cookie 持久化（`COOKIES_PATH`，預設 `/opt/smartplay/cookies.json`）。
- 同 worker 嘅分工：worker 係公開數據 mirror（寫 repo）；poller 係 server 端主動監察＋通知（唔寫 repo）。兩條線唔互相依賴。

### 4.5 `esp32/` — ESP32 firmware

- 兩塊板：`smartplay_live_esp32.ino`（notifier）＋ `smartplay_live_cyd.ino`（CYD 觸屏，TFT_eSPI ILI9341 240×320）。
- Feed：`fetch_esp32.py` 由完整 data 起精簡 feed（`esp32/*.json`：`avail.json`、`badminton-7d.json`…、`status.json`、`changes.json`）；worker 內有同一邏輯嘅 port。
- OTA：`.github/workflows/esp32-ota.yml`——改 `esp32/*.ino` push → arduino-cli 編譯 → `.bin` 上傳 GitHub Release（rolling tag `esp32-fw`）→ 更新 `esp32/firmware.json`（OTA manifest：`notifier_bin`／`cyd_bin` 指向 `github.com/hkteddychan/play-finder/releases/download/esp32-fw/*.bin`）。板開機／每 6 小時自動 check 更新。
- Secret：`REPORT_KEY` 經 build flag（`-DREPORT_KEY`）帶入，**唔入 source**（audit fix）。

### 4.6 `ops/` ＋ `docs/`

- `ops/`：systemd units（poller／alert）＋ runbook 指向 `docs/RUNBOOK.md`（D6 寫）。
- `docs/`：本文件（D1）、`RUNBOOK.md`（D6）、`specs/`、`proposals/`；`docs/history/` 只收 ops-backup 嘅 Play Finder worker 歷史版（純參考；n8n JSON **唔搬**）。

## 5. Data flow

| # | 流向 | 內容 | 頻率 |
|---|---|---|---|
| 1 | LCSD API → `worker/` | 6 個 dataset（5 場地＋`activity-prog`） | 每分鐘（活動每 30 分鐘） |
| 2 | LCSD API → `poller/` | 同一 API；diff 後 Telegram 通知 | 每 60s 一 cycle |
| 3 | `worker/` → repo `main` | commit `data/`＋`esp32/`＋`meta.json` | 每 ~60s（commit lock） |
| 4 | `worker/` → repo `data` branch | 同上（D3 後取代 3；過渡期雙寫） | 同上 |
| 5 | repo → `web/` | Pages deploy；Web 讀 data（D3 後讀 `data` branch） | 每次 main push |
| 6 | repo → `android/` | App 讀 data（Room cache＋WorkManager 輪詢） | App 內輪詢 |
| 7 | repo → `esp32/` | OTA manifest＋Release `.bin`；feed JSON | 開機／每 6 小時 |
| 8 | `poller/` → Telegram | 新場／釋放通知 | 有變化即推 |

數據量現況：`data/*.json` 約 50 MB 喺 git 入面（`activity-prog` 14.9 MB、`badminton` 9.1 MB…），每分鐘 commit → repo 越嚟越肥。D3 分家後 main 停止增長；**今次唔 rewrite history**（`filter-repo` 係 force push，要另批）。

## 6. URL 表（對外 URL 唔改）

| 用途 | URL | 狀態（2026-12-05 核實） |
|---|---|---|
| Web（Pages） | `https://hkteddychan.github.io/play-finder/` | 🟢 200 |
| Worker mirror `/health` | `https://smartplay-live-mirror.teddy-spot.workers.dev/health` | 🟢 200 |
| Worker mirror `/` | `https://smartplay-live-mirror.teddy-spot.workers.dev/` | 🔴 404（#80，D5 修） |
| 舊 worker | `https://smartplay-live.teddy-spot.workers.dev/` | 🔴 全 404（#80、#96） |
| LCSD 開放數據 | `https://data.smartplay.lcsd.gov.hk/rest/cms/api/v1/publ/contents/open-data` | 上游 |
| Data（D3 後） | `https://raw.githubusercontent.com/hkteddychan/play-finder/data/data/<sport>.json` | D3 起用 |
| ESP32 OTA `.bin` | `https://github.com/hkteddychan/play-finder/releases/download/esp32-fw/notifier.bin`、`cyd.bin` | Release `esp32-fw` |
| OTA manifest | repo 內 `esp32/firmware.json` | 每次 OTA build 更新 |
| Monorepo | `https://github.com/hkteddychan/play-finder` | public |
| Vault（archive 後） | `https://github.com/hkteddychan/smartplay-live-vault` | private；D7 archive |

## 7. Secret 變數名表（只寫名，唔寫 value）

Secret 只放 **Infisical／GitHub Actions secret／Wrangler secret**。Repo、issue、PR、chat 入面只准出現變數名。

| 變數名 | 用途 | 邊度用 | 存放 |
|---|---|---|---|
| `GITHUB_PAT` | Worker 寫 repo＋dispatch Pages workflow | `worker/` | Wrangler secret |
| `RUN_KEY` | Worker run 鑑權 | `worker/` | Wrangler secret |
| `TG_BOT_TOKEN` | Worker 發 Telegram | `worker/` | Wrangler secret |
| `TG_TOKEN` | Poller 發 Telegram | `poller/` | Server 環境／Infisical |
| `TG_CHAT` | 通知目標 chat | `poller/` | Server 環境／Infisical |
| `TG_THREAD` | Forum topic（opt-in；private chat 唔用） | `poller/` | Server 環境／Infisical |
| `NTFY_URL` | 可選 ntfy 通知 | `poller/` | Server 環境／Infisical |
| `R2_ENDPOINT`／`R2_BUCKET`／`R2_ACCESS_KEY`／`R2_SECRET_KEY` | 可選 R2 儲存 | `poller/` | Server 環境／Infisical |
| `DB_PATH`／`COOKIES_PATH` | Poller state／cookie 路徑（唔係 secret，列出嚟免誤會） | `poller/` | Server 環境 |
| `REPORT_KEY` | ESP32 回報鑑權 | `esp32/`（CYD build） | GitHub Actions secret，經 build flag 帶入 |
| `KEYSTORE_B64`／`KEYSTORE_PASS`／`KEY_ALIAS`／`KEY_PASS` | Android release signing | `android/` CI | GitHub Actions secret；`keystore.properties` 永不 commit |

## 8. 現況快照（2026-12-05，D1 核實）

- `play-finder`（public，main `5079a74`）：`index.html`、`privacy/`、`ads.txt`；`poller/`＋`tests/`（11 個 pytest）＋`ops/*.service`；`esp32/`（2 個 `.ino`＋feed JSON）＋ Release `esp32-fw`；`data/*.json` 約 50 MB 喺 git。
- Branch：`playfinder`（Android app 全部喺度，未 merge 入 main）、`design/2026-11-28-web-apk`（Web＋APK proposal 設計稿）、`feature/browse-page`（夾雜 `driver/` pgdrive APK，**唔屬 Play Finder**）、`feature/rebuild-v5`、`add-privacy-page`。
- Workflow 5 條（main）：Pages deploy（`update-data.yml`）、Android APK（`android-apk.yml`）、ESP32 OTA／Firmware（`esp32-ota.yml`，編譯＋OTA manifest）、ESP32 Feed 手動 backup（`esp32-feed.yml`）、Worker deploy（`worker-deploy.yml`）。每條有 `paths:` filter（手動 backup 除外），見 #308。
- `smartplay-live-vault`（private，2026-11-12 後冇改）：`worker/worker.js`＋`wrangler.toml` 係 mirror worker 唯一源碼；`site/`、`esp32/` 係主 repo 舊版複本；`audit/audit-2026-11-12.md` 安全審計。
- `smartplay-ops-backup`（private）：277 個檔，大部分係 n8n workflow JSON，同 Play Finder 無關；Play Finder 相關只有舊 data 快照、`hermes/worker*.js`（v1/v2 歷史版）、`phase2-v2/`（n8n feed API＋worker v4.0）。
- Production：Pages 200 🟢；mirror `/health` 200 🟢、mirror `/` 404 🔴；`smartplay-live.teddy-spot.workers.dev` 全 404 🔴。

## 9. Migration plan（D2–D7）

### D2 — 12-05（六）Repo 合併（#306）

- [ ] `backup tag pre-monorepo-20261205`（D2 第一件事，先備份再郁手）。
- [ ] `git subtree add` vault worker → `worker/`（保留歷史）。
- [ ] `playfinder` rebase 入 `android/`（`app/`、`gradle/`、`settings.gradle.kts`）；package `com.playfinder.app` 唔改。
- [ ] Web 搬 root → `web/`（`index.html`、`privacy/`、`ads.txt`、assets）；Pages 改 deploy 路徑，**URL 唔變**。
- [ ] `feature/browse-page` 嘅 `driver/`（pgdrive）**唔 merge**，喺 PR 寫明排除。
- [ ] 每個 component 一條 workflow，用 `paths:` filter（D4 細化）。
- 驗收：`android/app/build.gradle.kts` 含 `com.playfinder.app`；`worker/wrangler.toml` 含 `smartplay-live-mirror`；Pages 200。

### D3 — 12-06（日）Data 分家（#307）

- [ ] 開 orphan branch `data`，`data/*.json`、`esp32/*.json` 搬過去。
- [ ] Worker 改雙寫（main＋`data`）≥ 7 日；Web／APK／ESP32 改讀 `data` branch（`raw.githubusercontent.com/.../data/...`）。
- [ ] 對比 24h 一致先 cutover；rollback = 改返 `wrangler.toml` 一行。
- 驗收：`data` branch 連續 24h 有更新 commit；Web 讀新路徑正常；main 唔再每分鐘 commit。

### D4 — 12-07（一）Build／CI（#308）

- [x] 5 條 workflow 改 `paths:` filter（每 component 獨立觸發；`esp32-feed.yml` 手動 backup only，唔加）。
- [x] Android CI 出 debug APK＋signed release APK（keystore 缺失 → 只出 debug，寫 BLOCKED）。
- [x] Worker `wrangler deploy` 經 Actions（`worker-deploy.yml`；secret 名 `CLOUDFLARE_API_TOKEN`）。
- 驗收：各 workflow 只喺自己路徑有改動先跑；Release 有 `.apk`。

### D5 — 12-08（二）Test（#309 部分）

- [ ] pytest 全綠；Android unit test。
- [ ] Worker `/health`＋`/` 修好（關 #80）。
- [ ] Web Playwright 截圖。
- [ ] **Emulator smoke（API 34）同 Done C10 嘅 emulator 截圖，等 #92 Antigravity 認證後先跑**（Teddy 2026-12-04 15:56 決定；本單唔跑 emulator）。

### D6 — 12-09（三）Operation（#309 部分）

- [ ] 寫 `docs/RUNBOOK.md`（重啟、rollback、secret 輪換、data 爆量處理）。
- [ ] Hermes cron 每 30 分鐘 health check → 失敗開 issue。
- 驗收：`docs/RUNBOOK.md` 含 `rollback`。

### D7 — 12-10（四）Cutover（#309 部分）

- [ ] 停 main 雙寫（worker 只寫 `data` branch）。
- [ ] Vault **archive（read-only），唔刪**；`audit/` 留喺 private repo。
- [ ] README 更新；7 日監察開始。
- 驗收：emulator smoke 截圖＋Web 截圖貼喺 issue（emulator 等 #92 後）；vault 已 archive。

### 12-11（五）Buffer＋DONE 報告

- 母單 #140 Done criteria C1–C10 全數驗收（見 #140 body）。

## 10. 風險

| 風險 | 處理 |
|---|---|
| Pages／OTA URL 斷 | 保留 repo 名；Pages 改 deploy 路徑唔改 URL；ESP32 OTA URL 雙寫 7 日 |
| Worker 改 branch 寫錯 → 網站冇數據 | 先雙寫，對比 24h 一致先 cutover；rollback = 改返 `wrangler.toml` 一行 |
| git history 大（data 約 50 MB） | 今次唔 rewrite history（`filter-repo` 係 force push，要另批）；只係停止再加大 |
| Android signing key 缺失 | Infisical 冇 keystore → 只出 debug APK，寫 BLOCKED 等 Teddy 提供 |
| 成本 | $0（GitHub Actions free、Cloudflare free plan；cron trigger 已滿 5/5，唔加新 trigger） |

## 11. 非範圍

- Play Store 上架、AdMob 正式 ID
- `git filter-repo` 清舊 history
- 刪除任何 repo
- `git subtree`／目錄搬遷本身（D2 做，唔係本單）
- 跑 emulator；處理 Play Store
