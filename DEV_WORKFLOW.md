# SmartPLAY Live — 開發 & 版本管理守則

## ⚠️ 背景
`main` 每 2 分鐘被 mirror worker 自動 commit 數據（🔄 開頭）— git 歷史以數據為主。
**人手開發 commit 隨時會被數據洗開**，所以版本紀律靠 tags + releases + feature branches。

## 照 IamTeddy SOP（本 repo 開發守則）

本 repo 開發照 **IamTeddy SOP**：`hkteddychan/IamTeddy` 嘅 `AGENTS.md`（v5）＋ `WORKFLOW.md`（v1.0，唯一政策來源）。
呢份 `DEV_WORKFLOW.md` 只保留本 repo 特有規則（tag／release、mirror、OTA、firmware）；同 SOP 有衝突以 SOP 為準。

- **Issue 七態（只用呢七個）：** `Backlog → Todo → In progress → In review → Done`，另 `Not planned`／`Duplicate`（closed）。`Done`／`Not planned`／`Duplicate` 一定 closed，其餘一定 open。唔用 `status:*` label、唔用 assignee、唔用 body 做 state；狀態只可以經 `iamteddy` CLI 改。
- **Label ＝ 邊隻 bot 做：** 一個 issue 最多一個 bot label（`Grok`／`Muse`／`Hermes`／`OpenBot`）；冇 label ＝ 未分派。認領只拎自己 label、狀態 `Todo`、最舊優先（FIFO）。
- **1 Issue ＝ 1 Branch ＝ 1 PR：** 分支 `<bot>/<type>-<issue>-<slug>`（如 `muse/feat-8-workflow-dev-workflow-ia`），由最新 `origin/main` 切出；開 **Draft PR**，首行寫 `Closes #<編號>`；**唔准直推 `main`**，一律經 PR 合併（Squash and merge）。
- **送審：** 完工自測後將 PR 轉 Ready for review → Issue 自動去 `In review`、label 轉 `Grok`；退回就轉返 Draft。卡住超過 30 分鐘要喺 issue 留言講清楚，再轉 Grok；同一 issue 第 3 次退回由 Grok 親自做。
- **`Not planned` 要 Teddy 按核准：** 必須先由 Grok 經 Grokbot 向 Teddy Sir 請示，Teddy 按核准按鈕後先可以咁關；冇人按過就永遠唔會自動 close。

### 殘留 issue 分流紀錄
- `#1`（檢查網頁功能）、`#2`（debug Play Finder status update）：ESP32／Play Finder 線 Teddy Sir 已叫停，長期無人認領；已於 **2026-12-06 10:25 HKT** 以 `Not planned` 關閉，歷史討論全部保留，需要時可以 reopen。分流紀錄見 `#8`。

## 版本規則

### Tag / Release（必須）
- 每個**功能里程碑**（新 tab、新 feed schema、firmware 大改、UX 大改）→ 打 `vX.Y` tag + GitHub Release
- firmware 有變 → release asset 附 `cyd-firmware-vX.Y.bin`（OTA 直下載）
- patch（bug fix 級）→ `vX.Y.Z`
- 現有：`v1.0`（baseline）、`v1.1`（自動 OTA pull）、`v1.2`（放場記錄頁 + 局部重繪）

### Branch 工作流
- 大改動（新頁面 / feed schema 改 / firmware 重構）→ `feature/<name>` branch
- 完成驗證後 merge main + 打 tag
- 現有：`feature/browse-page`（CYD 瀏覽頁 + OTA）
- **唔好直接改 `esp32/*.json` 或 `data/*.json`** — mirror 2 分鐘內會覆寫

### 咩嘢唔好 tag
- 純數據 commit（🔄 開頭）— worker 自動，冇版本意義
- 文案微調 — 攞最新 main 就得

## 部署鏈（自動）
```
LCSD API → CF Worker (*/2 cron) → commit main
                                ├─ Telegram 通知（放場 dedupe）
                                └─ 每 10 分鐘 → GitHub Pages rebuild
```
- Worker 部署版本由 wrangler 管理（`wrangler versions list`）
- 網站 = `main` HEAD 自動（Pages）
- ESP32 = `esp32/*.json` @ main HEAD（CYD 每 poll 拉最新）

## Firmware OTA 流程

### A. 手動 push（需同一區域網）
1. 改 firmware → `pio run -d firmware/esp32_smartplay`
2. 測試 → `python ota_update.py`（espota.py / ArduinoOTA，port 3232）
3. 板子 hostname `smartplay-cyd`，密碼 `smartplay`

### B. 自動 pull（遠端，唔使喺屋企）⭐ 推薦
板子每 `OTA_CHECK_INTERVAL_MS`（預設 1 小時）自動：
1. GET `esp32/ota.json` → `{version, bin, md5, size}`
2. 版本比較 → 有新版就從 GitHub Release 下載 bin
3. MD5 驗證 → 寫入備用分區 → 重啟
4. 連續失敗 3 次 → 暫停 24 小時（防壞 manifest）

**發新版步驟：**
1. `pio run` → 新 bin
2. 建 GitHub Release `vX.Y` + 附 `cyd-firmware-vX.Y.bin`
3. 更新 `esp32/ota.json` 的 `version` / `md5` / `bin` URL
4. 板子下一個 poll 週期自動升級（畫面顯示「自動更新中」）

**⚠️ `esp32/ota.json` 唔好手動改錯 MD5** — 錯 MD5 會令板子連續失敗 3 次然後靜默 24 小時。

## 放場記錄頁（CYD）
- 數據源：`esp32/notif.json`（由 worker 從 `esp32/notif-state.json` 生成）
- Worker 每次發 Telegram 放場通知 → 同時寫入 notif-state（保留 60 批）
- `notif.json` 只出最近 30 批、每批頭 8 個放場（輕量，CYD 一次過載入）
- CYD UI：通知頁底部「記錄」tab → 批次列表 → 撳卡入批次詳情
