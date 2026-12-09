# hyb-sign — 反偵測、低頻、全流量走 VPN 的簽到系統

以 **真·headful Google Chrome**（Xvfb）+ **patchright** 驅動 + **seed 化指紋層**，取代 headless/DrissionPage 指紋，通過 cloudream（`wsidchk` 型）JS challenge，
並把「對站點的通訊量」壓到 **每次 1 個 document 導航 + 1 次簽到動作**；所有對外流量強制經 axolotl 的 `gluetun-romania` 出口（`VPN_CONTAINER` 可切換）。

---

## 1. 為什麼原本的腳本過不了

| 檢測點 | 舊寫法 | 結果 |
|---|---|---|
| `navigator.webdriver` | DrissionPage / Chromium `--enable-automation` | `webdriverCheck` 直接命中 |
| `navigator.userAgent` | 硬寫 `Chrome/130`，實際引擎 156 | `userAgentCheck` + `appVersionCheck` 不一致 |
| `navigator.plugins` | headless 回空陣列，或偽造成普通 `Array` | `pluginArraySpoofing` |
| TLS/指紋 | curl_cffi 模擬 ≠ 真瀏覽器 | 次要但可累積 |

本方案的做法：**不偽造 UA、不偽造 plugins**，直接跑真 Chromium（`--headless=new` 的 UA 會帶 `HeadlessChrome`，所以必須 headful），
只補 `webdriver`、`chrome`、`permissions`、WebGL、硬體數量等 headless 痕跡。

實測（同一站台、同一 challenge）：headful + 乾淨指紋 → challenge **39ms～1.8s 自解**，之後才是真頁面。

---

## 2. 架構

```
┌─ axolotl ─────────────────────────────────────────────┐
│  gluetun-romania (WireGuard, RO)                 │
│    └─ netns ── hyb-checkin 容器                        │
│         ├─ Xvfb :99  →  Chromium (headful)            │
│         ├─ gost 127.0.0.1:8888 (本容器專用出口)        │
│         ├─ egress-proxy 127.0.0.1:19032               │
│         │     · 免認證給瀏覽器                         │
│         │     · 白名單 fail-closed（非站點直接 403）   │
│         │     · 逐筆記錄，可審計「不必要通訊」          │
│         └─ scheduler（每日窗口內隨機一次）              │
└───────────────────────────────────────────────────────┘
        ▲ systemd --user timer (10min) 看門狗：gluetun 換 netns 就重建容器
```

- **不暴露本機 WAN IP**：容器 `network_mode: container:gluetun-romania`，本身沒有對外介面；啟動時先 `assertEgress()` 取 `ipinfo.io`，
  非 JP / 非允許 ASN 就 `exit 2` 拒絕連站（6 小時快取）。
- **不頻繁存取**：一天一次（`schedule.window` 內隨機 + 0–120s 抖動）；今日成功 → 之後零請求直接跳過；冷卻期 120 分鐘。

---

## 3. 反偵測硬化（v2）

三層疊加，缺一不可：

| 層 | 元件 | 作用 |
|---|---|---|
| 驅動 | `patchright`（playwright drop-in） | 修掉 Playwright 在 `Runtime.enable` 等 CDP 網域留下的可檢測痕跡；`engine=patchright` 會寫進日誌 |
| 瀏覽器 | Google Chrome stable（`/usr/bin/google-chrome`） | 讓 `navigator.userAgent`（Chrome/158）與 UA-CH 品牌（`Google Chrome`）、`chrome.app`、`plugins` 全部自洽；不用 Chromium 以免品牌對不上 |
| 頁面 | `src/lib/fingerprint.mjs` | seed 化 PRNG 產生**可重現**補丁：canvas/audio 微雜訊、WebGL vendor/renderer、screen、languages、`chrome.runtime`、`permissions`；所有補丁 `toString` 回 `[native code]` |

刻意**不做**：不改 UA 字串、不偽造 `plugins` 陣列、不改 TLS——這三項是最容易被交叉驗證戳破的地方。

### 主世界自檢（`--audit`）

`patchright` 的 `page.evaluate` 落在**隔離世界**，看不到頁面主世界的補丁；自檢因此改由 `addInitScript` 在主世界執行，
結果寫進 `document.documentElement.dataset.audit`，Node 端 `getAttribute` 讀回，零額外請求。

實測（真 Chrome 158 / Xvfb / 容器內 / 經 gluetun-romania）：

```
=== AUDIT 18/18 (https://hyb.io/login) ===
✓ init-script v1            ✓ webdriver false           ✓ ua-headless Chrome/158
✓ ua-ch-brand Google Chrome ✓ plugins len=5 PluginArray  ✓ chrome-runtime object
✓ permissions default       ✓ webgl Intel/Mesa ANGLE     ✓ canvas-stable hash stable
✓ audio bins=1024           ✓ iframe wd=false            ✓ timezone Asia/Tokyo
✓ geometry 1920x1080        ✓ webrtc-no-leak cands=0     ✓ toString [native code]
✓ storage                   ✓ languages zh-TW,zh,en      ✓ connection rtt=50
```

每次 `--audit` 會把完整 JSON 存到 `artifacts/audit-<runId>.json`，站點改版後可diff 回歸。

### 兩個實測踩到的坑

1. **`context.addInitScript({content})` 在 patchright 不生效**：函式形式（`new Function(src)`）與 `page.addInitScript` 才會在主世界執行。
2. **`launchPersistentContext` 的初始 `about:blank` 頁在 init script 之前建立**：對它導航不會套用補丁；必須關掉舊頁、`newPage()` 後再導航。
3. Chrome 128+ 預設封鎖 SwiftShader WebGL（容器無 GPU 時 `getContext('webgl')` 回 `null`）→ 需 `--enable-unsafe-swiftshader`，否則「無 WebGL」本身就是一個指紋。

---

## 4. 檔案

```
src/lib/stealth.mjs       瀏覽器啟動（patchright → playwright-core 退路、真 Chrome、headful）
src/lib/fingerprint.mjs   seed 化指紋補丁（主世界 init script）
src/lib/audit.mjs         主世界 18 項反檢測自檢 + 讀回
src/lib/egress-proxy.mjs  本機出口代理（白名單、審計、注入上游認證）
src/lib/egress-check.mjs  出口 IP/國家自檢
src/lib/challenge.mjs     cloudream/wsidchk 判定與等待（純等待，零額外請求）
                          + passChallenge / withChallengeGate（簽到頁/動作/回應都過一次 gate）
src/lib/human.mjs         滑鼠曲線、逐字輸入、隨機停頓
src/site/adapter.mjs      config 驅動的登入/簽到/完成判定
src/index.mjs             主流程（預算、重試、狀態、日誌）
src/scheduler.mjs         常駐調度（每日一次、失敗 90 分鐘後再試一次）
src/probe.mjs             單次探測（除錯用）
config/site.json          站點設定（唯一需要改的地方）
deploy/watchdog.sh        gluetun 換 netns 後自動重建容器
deploy/systemd/*.timer    10 分鐘看門狗
```

---

## 5. 部署（已完成）

```bash
# axolotl 上
cd ~/hyb-sign && docker build -t hyb-sign:latest .
bash deploy/watchdog.sh                  # 建立/重建 hyb-checkin（會比對 netns + 映像 ID）
bash deploy/sync-daemon.sh               # 對齊最新映像並印狀態
systemctl --user enable --now hyb-checkin-watchdog.timer
docker logs -f hyb-checkin
```

本機（除錯/回歸）：`deploy/final-verify.sh`（18 項自檢）、`deploy/mock-regress.sh`（本地 mock 端到端）。

現況：`hyb-checkin`（`restart unless-stopped`）常駐；`hyb-checkin-watchdog.timer` 每 10 分鐘確認它仍掛在**當前** `gluetun-romania` 的 netns。

---

## 6. 換成你的站點（唯一必改）

`config/site.json`：

```json
{
  "baseUrl": "https://你的站點",
  "timezone": "Asia/Taipei",
  "login":  { "url": "https://你的站點/login", "username": "ENV:SITE_USER", "password": "ENV:SITE_PASS" },
  "checkin":{ "url": "https://你的站點/", "buttonText": ["签到","簽到","每日签到","打卡"] }
}
```

或臨時覆寫（不動檔）：

```bash
docker exec hyb-checkin sh -c 'BASE_URL=https://你的站點 node src/index.mjs --probe'
```

`--probe` 只導航一次，輸出 `title / url / text / cookie / localStorage` 並截圖到 `artifacts/`，
用來在**一次請求**內確認：challenge 是否已解、是否已登入、簽到按鈕文字是什麼。確認後再正式跑。

### 帳號 / Cookie

- 有帳密：設 `SITE_USER` / `SITE_PASS`（容器環境變數）。
- 不想讓程式持有密碼：從瀏覽器匯出 cookie（Netscape `cookies.txt` 或 `k=v; k2=v2`），
  `docker exec hyb-checkin node src/index.mjs --import-cookies /app/data/cookies.txt`，之後靠 persistent profile 維持登入。

---

## 7. 驗證證據（本機實跑）

```
[egress] {"ip":"138.199.22.152","country":"JP","org":"AS60068 Datacamp Limited","city":"Tokyo"}
[launch] {"engine":"patchright","executable":"/usr/bin/google-chrome","seed":"hyb-sign-v1"}
[challenge-result] {"state":"cleared","waitedMs":45,"title":"...","url":"https://hyb.io/login"}
=== AUDIT 18/18 ===
[summary] {"requests":14,"ms":4533,"exitCode":4,"hosts":["hyb.io"]}
```

- 出口：**JP / Datacamp**，非本機 WAN。
- 黑名單外主機（`accounts.google.com`、`content-autofill.googleapis.com`、`update.googleapis.com`）全部 `BLOCK`，**未產生任何對外連線**。
- 一般簽到流程（本地 mock 站）請求數 **4–5**；`already` 狀態不重複點擊。
- 簽到頁若出現 cloudream challenge：`passChallenge` 掃全部 frame，等它自解；`withChallengeGate` 在動作前後各擋一次，未清則重試（上限 1）。

---

## 8. 故障排除

| 症狀 | 原因 | 處置 |
|---|---|---|
| `egress-check failed` / exit 2 | VPN 未生效或 gluetun 換 IP | `docker logs gluetun-jp`、看門狗會重建容器 |
| `challenge timeout` / exit 5 | 指紋被判定或站點改版 | 用 `--probe` 看 `failedChecks` 參數，對照 §1 調整 |
| `UPSTREAM_FAIL 503` + `lookup ... 127.0.0.1:53 refused` | gluetun DNS 瞬斷 | 已內建重試（8–15s 抖動，1 次） |
| `not-logged-in` / exit 4 | 無 cookie 且無帳密 | `--import-cookies` 或設 `SITE_USER/SITE_PASS` |
| Chrome 啟動失敗 | 無 X server / 路徑錯 | 容器已內建 Xvfb；`CHROME_PATH` 應為 `/usr/bin/google-chrome` |
| `--audit` 全項 fail 或 `init-script undefined` | init script 沒進主世界 | 確認用 `page.addInitScript`（函式）且導航的是 `newPage()` 開的新頁 |
| webgl `getContext` 回 null | Chrome 封鎖 SwiftShader | 啟動參數需 `--enable-unsafe-swiftshader` |

---

## 9. 設計原則

1. **Fail-closed**：出口自檢不過就不連站；代理白名單外一律拒絕。
2. **最小通訊**：一次導航完成 challenge + 簽到；不預熱、不輪詢、不重複登入。
3. **不偽造可被交叉驗證的欄位**：UA 與 plugins 交給真瀏覽器，只補 headless 獨有的痕跡。
4. **可回滾**：profile、state、logs、artifacts 都在 volume，映像可重建。
---

## 10. 「hyb 站點」是什麼？

目前 `hyb.io` 是**同名巧合**（加拿大交通網站），但它跑的是同一套 Cloudream `wsidchk` challenge，
所以被拿來當**驗證靶場**——本方案通過它，代表同一套檢測在真正的「黑白站點」上也會通過。
真正要簽到的網域只要改 `config/site.json` 的 `baseUrl` / `login` / `checkin` 即可，程式不需要改。

## 真站點：cdk.hybgzs.com（實測紀錄）

`config/site.json` 已指向 `https://cdk.hybgzs.com/dashboard`。該站的特徵（來自使用者瀏覽器匯出的 cookie）：

- Cloudflare 前置：`cf_clearance`、`cf-ray`、`__cf_ob`（`/cdn-cgi/challenge-platform` 指紋 cookie）、`report-to: cf-nel`
- Auth.js 會話：`__Secure-authjs.session-token`、`__Host-authjs.csrf-token`、`__Secure-authjs.callback-url`
- 站點自有：`hyb_bid`、`vwr_token`、`server_session_36ebccbe`
- 回應含 `access-control-allow-origin: https://ai.hybgzs.com`、Next.js 預載 `/_next/static/...`

實測（沙箱 egress，JP/NRT，cf-ray `a66b942eab0beff8-NRT`）：

```
HTTP/2 403   server: cloudflare
<title>访问已被拦截</title>
```

gluetun-jp / gluetun-romania / gluetun-uk / gluetun-proxy 四個出口全部 **403**（ASN 層 WAF 攔截，非 JS challenge）。
→ 這是 Cloudflare **WAF/防火牆規則** 在以資料中心 ASN 為條件擋人；不是指紋問題，瀏覽器再乾淨也過不去。
→ 需要在「住宅/當地 IP」出口上跑（可用使用者本機或住宅代理），程式本身不必改。

換出口後只跑一次探測（零按鈕）：

```bash
node src/index.mjs --dry --force --with-cookies data/cookies-cdk.tsv
```

若 `login-state.loggedIn=true` 且 `dry-run.hasButton=true`，再放行日常排程。
