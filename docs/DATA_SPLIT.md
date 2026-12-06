# Play Finder 數據分家（#140 D3／#307）— 過渡期雙寫

> 目標：令 `main` 唔再每分鐘因數據 commit 而肥大。數據 feed（`data/*.json`、`esp32/*.json`）搬去
> orphan branch `data`；代碼 PR 照常喺 `main`。

## 現況（2026-12-05）

| branch | 內容 | writer |
|---|---|---|
| `main` | 代碼（web/ android/ worker/ poller/ esp32 firmware .ino）＋ 過渡期仍有 data/ + esp32/ feed | worker mirror（雙寫）＋ 代碼 PR |
| `data`（orphan） | 只放 data/ + esp32/ feed JSON | worker mirror（雙寫） |

## 讀取端（過渡期雙讀 ≥ 7 日）

| consumer | 舊 URL | 新 URL（過渡期先試） |
|---|---|---|
| Web（web/index.html） | `data/...`、`esp32/...`（相對，Pages 由 main deploy） | `https://raw.githubusercontent.com/hkteddychan/play-finder/data/...` |
| ESP32 firmware | `https://hkteddychan.github.io/play-finder/esp32/...` | `https://raw.githubusercontent.com/hkteddychan/play-finder/data/esp32/...` |

- 兩邊都先試新（data branch），404／CORS 失敗回落舊（main/github.io）。
- firmware.json、OTA bin 唔搬（喺 Releases／gh-pages），仍由 github.io 讀。
- 雙讀期用 `data/meta.json.generated_utc` 對比兩邊一致性；一致先 cutover。

## Cutover（見 #140 之五）

1. 對比 `main` 同 `data` 兩邊 feed 一致 ≥ 7 日。
2. Worker 停寫 `main`（刪 `pushBranch(BRANCH)`，只留 `DATA_BRANCH`）。
3. Web／ESP32 讀取端只留新 URL，剷 fallback。
4. `main` 的 `data/`、`esp32/` JSON 已清（唔刪 firmware .ino、非 feed 檔）。

## Rollback

改 `worker/wrangler.toml`：`wrangler secret put DATA_BRANCH ""` 或直接 revert worker commit。
讀取端雙讀會自動回落 `main`／github.io，唔使改 client。

## 鐵律

- 只經 worker／PR 寫入，唔人手 force-push `data`。
- secret 只寫變數名（`env.GITHUB_PAT`、`env.TG_BOT_TOKEN`、`env.RUN_KEY`）。
- 本單唔跑 emulator、唔做 `git filter-repo`、唔做最終停雙寫。
