# SmartPLAY Live — RUNBOOK

操作手冊：重啟、rollback、secret 輪換、數據爆量應對。
相關 issue：IamTeddy #309（#140 之五）。狀態表見 `docs/ARCHITECTURE.md`。

## 系統一覽

| 部分 | 位置 | 部署方式 |
| --- | --- | --- |
| Mirror Worker | `worker/worker.js` + `wrangler.toml` | `cd worker && npx wrangler deploy`（Cloudflare） |
| 網站 | `web/` | GitHub Pages，main 有 push 即自動 deploy（`.github/workflows/update-data.yml`） |
| Poller（備用／本地） | `poller/` | systemd `smartplay-poller.service`，`/opt/smartplay` |
| 數據 | `data/` + `esp32/` | Worker 每分鐘 commit 去 `main`，雙寫去 orphan `data` branch（過渡期，未 cutover） |

健康檢查：

```sh
curl -s https://smartplay-live-mirror.teddy-spot.workers.dev/health  # 預期 {"ok":true}，200
curl -s https://smartplay-live-mirror.teddy-spot.workers.dev/       # 預期 {"ok":true,...}，200
curl -s -o /dev/null -w '%{http_code}\n' https://hkteddychan.github.io/smartplay-live/
```

## 重啟

### Worker（Cloudflare）

Worker 無「重啟」掣；重新部署即重啟：

```sh
cd worker && npx wrangler deploy
```

手動觸發一次 mirror（唔等 cron）：

```sh
curl 'https://smartplay-live-mirror.teddy-spot.workers.dev/run?key=<RUN_KEY>'
# 回 202 即已接受（async 跑，睇 log／下一個 commit 確認）
```

### Poller（systemd，本地備用）

```sh
sudo systemctl restart smartplay-poller.service
sudo systemctl status smartplay-poller.service
journalctl -u smartplay-poller.service -n 100 --no-pager
```

### 網站（Pages）

唔使手動重啟。main 有 push 即觸發 rebuild；想強制 rebuild 就空 commit 一次，
或去 Actions 頁手動 dispatch `update-data.yml`（最多 retry 4 次）。

## Rollback

### Worker rollback（首選）

```sh
cd worker
npx wrangler versions list        # 搵上一個好版本嘅 version id
npx wrangler rollback <version-id>
curl -s https://smartplay-live-mirror.teddy-spot.workers.dev/health
```

無 version id 可用時：`git revert <壞 commit>` 後再 `npx wrangler deploy`。

### 網站 rollback

Pages 部署跟 main HEAD：

```sh
git revert <壞 commit> && git push origin main   # 等 Actions rebuild 完成
```

### 數據 rollback

數據係 worker 每分鐘自動 commit，唔好用 `git revert` 逐個數據 commit 還原。
正確做法係修好 worker／poller 後等下一個正常 mirror 覆寫；如 LCSD 上游錯數據，
可手動觸發 `/run` 重新拉一次。`esp32/*.json` 同 `data/*.json` 人手唔好直接改，
mirror 兩分鐘內會覆寫（見 `DEV_WORKFLOW.md`）。

## Secret 輪換

Secret 只放 Wrangler secret，repo 只寫變數名，唔好將值寫入 repo／chat：

| 變數 | 用途 |
| --- | --- |
| `GITHUB_PAT` | Worker 讀寫 repo（mirror commit、讀 avail／sessions） |
| `RUN_KEY` | `/run`、`/tg-test`、`/esp/report` 嘅 auth key |
| `TG_BOT_TOKEN` | Telegram 放場通知 |

輪換步驟（逐個做，做完即驗）：

```sh
cd worker
npx wrangler secret put GITHUB_PAT   # 貼新值（只經 secure 渠道傳送，唔貼 chat）
npx wrangler deploy                  # 新 secret 下個 deploy 生效
curl -s https://smartplay-live-mirror.teddy-spot.workers.dev/health
```

輪換後檢查：下一個 mirror commit 有冇正常出現（`git log --oneline -3` 應見
`🔄 SmartPLAY mirror`），Telegram 放場通知有冇斷。舊 secret 確認新嘅正常運作後先 revoke。

本地 poller 用 `/opt/smartplay/.env`（`TG_TOKEN`、`TG_CHAT`），改完要
`sudo systemctl restart smartplay-poller.service`。

## 數據爆量

徵狀：mirror commit 變慢／超時、repo 短時間肥大、Pages deploy 排隊。

1. 先睇邊邊爆：`data/meta.json` 嘅 `total_records`、各 `data/<sport>.json` 大小、
   `esp32/hist/` 月度檔。
2. Worker 有 150 秒 commit lock 防重疊；mirror 單次超 120 秒會被 cron 截斷，
   下一分鐘會再試，唔使人手干預住。
3. 活動 `activity-prog`（約 11 MB）只每 30 分鐘 fetch 一次；如 LCSD 回傳異常大，
   可暫時喺 `worker.js` 嘅 `includeActivityFlag` 收緊頻率，再 deploy。
4. `esp32/sessions-state.json` 有 365 日 TTL 自動清理；`notif-state.json` 只留最近 60 批。
   唔好人手刪 `esp32/hist/`（永久歷史）或 `data` branch。
5. 如 repo 肥大到影響 clone，參考 IamTeddy #309 做法：用 sparse／partial clone
   只取所需目錄（`worker tests poller docs web ops`），唔好完整 clone 成個歷史。

## 常用檢查

```sh
cd smartplay-live
python -m pytest -q                       # 預期 208 passed
git log --oneline -5                      # 最近 mirror commit 係咪每 ~2 分鐘有
curl -s https://smartplay-live-mirror.teddy-spot.workers.dev/health
```
