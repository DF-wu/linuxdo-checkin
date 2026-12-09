# 調查與實作紀錄（2026-12）

## 1. 目標

以 Chromium / privacy browser 為基礎，重寫「黑與白公益站」每日簽到，避開 cloudream JS challenge 與嚴格 RPM 偵測；
所有對外流量必須經 axolotl 的 `gluetun-jp`（或同主機其他 gluetun container）出口，不得暴露本機 WAN IP。

## 2. 站點觀測

### 2.1 `cdk.hybgzs.com`（真站點）

從使用者瀏覽器匯出的 cookie 可見三層：

| 層 | Cookie / Header | 說明 |
|---|---|---|
| Cloudflare | `cf_clearance`、`cf-ray`、`__cf_ob`、`report-to: cf-nel` | `__cf_ob` 由 `/cdn-cgi/challenge-platform` 寫入，帶頁面事件/滾動/點擊時序 |
| Auth.js | `__Secure-authjs.session-token`、`__Host-authjs.csrf-token`、`__Secure-authjs.callback-url` | Next.js + Auth.js 會話 |
| 站點 | `hyb_bid`、`vwr_token`、`server_session_36ebccbe` | 業務/追蹤 token |

其他特徵：`access-control-allow-origin: https://ai.hybgzs.com`、`speculation-rules: "/cdn-cgi/speculation"`、Next.js `/_next/static/...`。

### 2.2 實測結果（沙箱 egress）

```
HTTP/2 403   server: cloudflare   cf-ray: a66b942eab0beff8-NRT
<title>访问已被拦截</title>
```

| 出口 | 結果 |
|---|---|
| gluetun-jp（138.199.22.152, AS60068 Datacamp, Tokyo） | 403 |
| gluetun-romania（104.26.2.109） | 403 |
| gluetun-uk（104.26.2.109） | 403 |
| gluetun-proxy（172.67.68.210） | 403 |

結論：**Cloudflare WAF 以 ASN/地區為條件直接 block**，非 managed challenge；HTML 未送達，任何瀏覽器指紋優化都無法解。
需改用住宅/當地 IP 出口（使用者本機或住宅代理）再跑；程式不需修改。

### 2.3 `hyb.io`（challenge 靶場）

同名巧合的加拿大交通網站，但使用同一套 cloudream `wsidchk` challenge：

1. 首頁回「请稍候…」+ 混淆 JS；
2. JS 自檢 `webdriverCheck`、`userAgentCheck`、`appVersionCheck`、`pluginArraySpoofing`；
3. 失敗 → GET `?failedChecks=...` 每 5 秒 reload；
4. 通過 → 隱藏 form POST `?wsidchk=&pdata=&id=&ts=&cttl=0`，發 cookie 後 302 回真頁。

實測失敗序列：headless UA（`HeadlessChrome/156`）→ UA/appVersion 失敗；偽造 plugins 成普通 Array → pluginArraySpoofing 失敗。
**headful + 真 Chrome UA + 不偽造 plugins** → challenge 27–45ms 自解。

## 3. 架構

```
scheduler (每日窗口隨機點)
   └─ index.mjs
        ├─ startEgressProxy (127.0.0.1:19032 → gost 8888 → gluetun-jp)
        ├─ assertEgress (ipinfo.io, 6h 快取)
        ├─ launchStealth (patchright + 真 Chrome headful + Xvfb + 指紋層)
        ├─ route 節流 + challenge-beat 上限
        ├─ waitChallengeClear / passChallenge (多 frame)
        ├─ isLoggedIn / doLogin
        └─ performCheckin (withChallengeGate)
```

關鍵決策：

- **不用 headless**：Chrome 128+ headless 的 `navigator.webdriver` 與 UA 無法完全遮；headful + Xvfb 最穩。
- **不偽造 UA/plugins/brands**：三者交叉驗證最多，寧可真值。
- **patchright**：修掉 CDP `Runtime.enable` 洩漏；`page.evaluate` 在隔離世界，指紋自檢須用 `addInitScript` + DOM 屬性回讀。
- **gost 內建於容器**：`--network container:gluetun-jp` 與 VPN 同 netns，`127.0.0.1:8888` 不出 host。
- **白名單 fail-closed**：只放行站點與 `ipinfo.io`；Google/Cloudflare Insights 等背景連線全部 BLOCK。

## 4. 驗證

| 項目 | 結果 |
|---|---|
| 指紋自檢 | **18/18**（webdriver、UA-CH、plugins、WebGL、canvas、audio、timezone、WebRTC、toString…） |
| 本地 mock 端到端 | 5 requests、exit 0、`checkin ok`；二次 `already` 不重複點擊 |
| hyb.io challenge | cleared 27–45ms，requests 14（全站內） |
| 403 診斷 | 4 個出口全 403（ASN WAF） |

## 5. 風險控制

- 一次 document 導航 + 一次簽到動作；不預熱、不輪詢、不重複登入
- 失敗重試上限 1、8–15s 抖動；challenge 資源上限 6（防 5 秒 reload 迴圈）
- 今日成功 → 零請求跳過；冷卻 120 分鐘；同日失敗最多 2 次
- `cf_clearance` / `__cf_ob` 預設剝除（IP/UA/TLS 綁定，跨出口必失效）

## 6. 待辦

1. 在住宅/當地 IP 出口跑 `node src/index.mjs --dry --force --with-cookies data/cookies-cdk.tsv`
2. `loggedIn=true` + `hasButton=true` 後放行排程
3. 如站點改版，更新 `config/site.json` 的 `login`/`checkin` 選擇器

### 2.4 羅馬尼亞出口實測（2026-12-09）

使用 `gluetun-romania`（85.204.124.92, Bucharest, AS9009 M247 Europe SRL）：

```
[egress-check] {"ok":true,"country":"RO","ip":"85.204.124.92","org":"AS9009 M247 Europe SRL"}
[http-error] {"status":403}
[challenge-result] {"state":"timeout","title":"访问已被拦截"}
```

同樣是 Cloudflare WAF 直接 block，**不是** challenge 未解。搭配真 Chrome 158 + 7 顆
Auth.js/站點 cookie 仍 403 → 攔截條件是 **IP 所屬 ASN（資料中心）**，與瀏覽器指紋無關。

可通行出口只剩：住宅寬頻、行動網路，或該站放行的地區 ISP。
