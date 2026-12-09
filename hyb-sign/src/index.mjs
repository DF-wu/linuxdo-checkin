#!/usr/bin/env node
/**
 * hyb 簽到主程式（極簡請求 + 全流量經 gluetun 出口 + 反偵測瀏覽器）
 *
 * 用法：
 *   node src/index.mjs                 正常簽到
 *   node src/index.mjs --dry           只開頁面檢查狀態，不點簽到
 *   node src/index.mjs --force         忽略「今日已完成」狀態
 *   node src/index.mjs --probe         導航一次並輸出頁面診斷（不動任何按鈕）
 *   node src/index.mjs --import-cookies cookies.txt   匯入瀏覽器匯出的 cookie
 *
 * 環境變數：
 *   CHAIN_PROXY   http://user:pass@host:port   （必填；gost → gluetun）
 *   SITE_USER / SITE_PASS                      帳密（可選，已登入則不需要）
 *   LOCAL_PROXY_PORT 預設 19032
 *   PROFILE_DIR      預設 ./data/profile
 *   CONFIG           預設 ./config/site.json
 *   EGRESS_CHECK     1/0 是否驗證出口 IP（預設 1，6 小時快取）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchStealth } from './lib/stealth.mjs';
import { startEgressProxy } from './lib/egress-proxy.mjs';
import { waitChallengeClear, inspectPage, passChallenge } from './lib/challenge.mjs';
import { parseCookieText, toPlaywrightCookies } from './lib/cookies.mjs';
import { buildAuditScript, readAudit } from './lib/audit.mjs';
import { loadConfig, isLoggedIn, doLogin, performCheckin, detectCheckinState } from './site/adapter.mjs';
import { humanPause } from './lib/human.mjs';
import { assertEgress } from './lib/egress-check.mjs';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dir, '..');
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const optVal = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };

const CONFIG_PATH = process.env.CONFIG || path.join(ROOT, 'config/site.json');
const PROFILE_DIR = process.env.PROFILE_DIR || path.join(ROOT, 'data/profile');
const STATE_PATH = process.env.STATE_PATH || path.join(ROOT, 'data/state.json');
const LOG_DIR = process.env.LOG_DIR || path.join(ROOT, 'logs');
const LOCAL_PROXY_PORT = Number(process.env.LOCAL_PROXY_PORT || 19032);

fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
fs.mkdirSync(LOG_DIR, { recursive: true });
fs.mkdirSync(PROFILE_DIR, { recursive: true });

const cfg = loadConfig(CONFIG_PATH);
// 讓瀏覽器時區跟出口國一致（可用 BROWSER_TZ 覆寫）
if (!process.env.BROWSER_TZ) process.env.BROWSER_TZ = cfg.fingerprint?.timezone || 'Asia/Tokyo';

// 允許用 BASE_URL 臨時覆寫站點（不動 config 檔）
if (process.env.BASE_URL) {
  const old = cfg.baseUrl;
  cfg.baseUrl = process.env.BASE_URL;
  for (const k of ['login', 'checkin']) {
    if (cfg[k]?.url && old) cfg[k].url = cfg[k].url.replace(old, cfg.baseUrl);
  }
}
const runId = new Date().toISOString().replace(/[:.]/g, '-');
const logFile = path.join(LOG_DIR, `run-${runId}.jsonl`);
const t0 = Date.now();
let requestCount = 0;
const requestLog = [];

function log(event, extra = {}) {
  const rec = { ts: new Date().toISOString(), event, ...extra };
  fs.appendFileSync(logFile, JSON.stringify(rec) + '\n');
  if (process.env.QUIET !== '1') {
    console.error(`[${event}]`, JSON.stringify(extra));
  }
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch { return {}; }
}
function saveState(patch) {
  const st = { ...loadState(), ...patch };
  fs.writeFileSync(STATE_PATH, JSON.stringify(st, null, 2));
  return st;
}
const todayIn = (tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
const nowHourMin = (tz) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(new Date());

/** 匯入 cookie（Netscape 格式或 Name=Value; 形式） */
function importCookies(file, host) {
  const txt = fs.readFileSync(file, 'utf8');
  return toPlaywrightCookies(parseCookieText(txt, { host }), { keepCf: process.env.KEEP_CF_COOKIES === '1' });
}

async function main() {
  const proxyUpstream = process.env.CHAIN_PROXY;
  if (!proxyUpstream) {
    log('fatal', { msg: '缺少 CHAIN_PROXY，拒絕直連（會暴露 WAN IP）' });
    process.exit(2);
  }

  const siteHost = new URL(cfg.baseUrl).hostname;
  const st0 = loadState();

  // 冷卻期：避免手動/異常重複觸發造成站點壓力（--force 可繞過）
  if (!flag('--force') && !flag('--probe') && !flag('--audit') && st0.lastRunAt) {
    const gapMin = (Date.now() - Date.parse(st0.lastRunAt)) / 60000;
    if (gapMin < 120) {
      log('skip', { reason: 'cooldown', gapMin: Math.round(gapMin) });
      process.exit(0);
    }
  }

  // 今日已完成 → 直接結束，零請求
  if (!flag('--force') && st0.lastSuccessDate === todayIn(cfg.timezone) && !flag('--probe') && !flag('--audit')) {
    log('skip', { reason: 'already-done-today', date: st0.lastSuccessDate });
    process.exit(0);
  }

  const allowHost = (h) => {
    if (process.env.ALLOW_ANY_HOST === '1') return true;
    if (h === 'ipinfo.io' || h.endsWith('.ipinfo.io')) return true; // 僅出口自檢用
    const base = siteHost.replace(/^www\./, '');
    return h === siteHost || h === base || h.endsWith('.' + base) || h.endsWith('.' + siteHost);
  };

  const egress = await startEgressProxy({
    listenPort: LOCAL_PROXY_PORT,
    upstream: proxyUpstream,
    allowHost,
    log: (l) => log('egress', { line: l }),
  });

  // 出口自檢（6 小時快取；不經過站點，只確認 VPN 生效）
  if (process.env.EGRESS_CHECK !== '0' && !flag('--import-cookies')) {
    const cached = loadState().egress;
    const fresh = cached && Date.now() - Date.parse(cached.checkedAt) < 6 * 3600 * 1000;
    if (fresh) {
      log('egress-cached', { ip: cached.ip, country: cached.country });
    } else {
      const ec = await assertEgress({
        proxy: `http://127.0.0.1:${LOCAL_PROXY_PORT}`,
        allowCountries: (cfg.egress?.allowCountries || ['JP']),
        allowOrg: cfg.egress?.allowOrg || [],
      });
      log('egress-check', ec);
      if (!ec.ok) {
        log('fatal', { msg: '出口自檢失敗，拒絕連站（可能暴露 WAN IP）', reason: ec.reason, ip: ec.ip, country: ec.country });
        saveState({ lastRunAt: new Date().toISOString(), lastStatus: 'egress-failed' });
        await egress.close();
        process.exit(2);
      }
      saveState({ egress: { ip: ec.ip, country: ec.country, org: ec.org, checkedAt: new Date().toISOString() } });
    }
  }

  let ctx;
  let exitCode = 0;
  try {
    const launched = await launchStealth({
      userDataDir: PROFILE_DIR,
      proxy: `http://127.0.0.1:${LOCAL_PROXY_PORT}`,
      headless: process.env.HEADLESS === '1',
      fingerprint: cfg.fingerprint || {},
    });
    ctx = launched.ctx;
    log('launch', { engine: launched.engine, executable: launched.executablePath, seed: launched.fingerprint.seed });

    // 重要：launchPersistentContext 的初始 about:blank 在 addInitScript 之前建立，
    // 不會套用指紋腳本；保留它、另開新頁（關掉全部頁面在某些驅動會連帶關閉瀏覽器）。
    const page = await ctx.newPage();
    // 自檢必須在主世界跑：patchright 的 evaluate 在隔離世界，看不到頁面補丁
    if (flag('--audit')) {
      await page.addInitScript(new Function(buildAuditScript({ expectTz: process.env.BROWSER_TZ || 'Asia/Tokyo' })));
    }

    // 資源節流：圖片/媒體/字型不載（降低流量與請求數，且不影響 DOM 判定）
    // CF 反覆挑戰（每 5s reload 型）另設上限，避免把 RPM 風控踩爆
    let cfBeats = 0;
    await ctx.route('**/*', async (route) => {
      const rt = route.request().resourceType();
      const url = route.request().url();
      if (/cdn-cgi\/challenge-platform|__cf_chl|challenge-platform\//.test(url)) {
        cfBeats++;
        if (cfBeats > (cfg.budget.maxChallengeBeats ?? 6)) {
          log('cf-guard', { msg: 'challenge 資源超過上限，停止載入（保 IP、避 RPM 風控）', beats: cfBeats, url: url.slice(0, 120) });
          return route.abort().catch(() => {});
        }
      }
      if (rt === 'image' || rt === 'media' || rt === 'font' || rt === 'other') {
        return route.abort().catch(() => {});
      }
      return route.continue().catch(() => {});
    });

    page.on('requestfinished', (r) => {
      requestCount++;
      requestLog.push({ u: r.url().slice(0, 200), t: r.resourceType() });
    });

    if (flag('--import-cookies')) {
      const file = optVal('--import-cookies');
      const cookies = importCookies(file, siteHost);
      await ctx.addCookies(cookies);
      log('cookies-imported', { count: cookies.length, host: siteHost });
      saveState({ cookiesImportedAt: new Date().toISOString(), cookiesCount: cookies.length });
      await ctx.close();
      await egress.close();
      process.exit(0);
    }

    // --with-cookies：匯入後繼續跑（用於已登入態、不想把帳密交給程式）
    if (flag('--with-cookies')) {
      const file = optVal('--with-cookies');
      const cookies = importCookies(file, siteHost);
      await ctx.addCookies(cookies);
      log('cookies-loaded', { count: cookies.length, host: siteHost, kept: cookies.map((c) => c.name).join(',') });
      saveState({ cookiesImportedAt: new Date().toISOString(), cookiesCount: cookies.length });
    }

    const entry = cfg.checkin.url || cfg.baseUrl;
    log('navigate', { url: entry, budget: cfg.budget.maxRequests });

    let resp = null;
    let ch = null;
    for (let attempt = 0; ; attempt++) {
      resp = await page.goto(entry, { waitUntil: 'domcontentloaded', timeout: 60000 })
        .catch((e) => { log('nav-error', { msg: e.message.split('\n')[0] }); return null; });

      if (resp && resp.status() >= 400) log('http-error', { status: resp.status() });

      ch = await waitChallengeClear(page, { timeout: 45000 });
      const transient = !resp || ch.state === 'nav-failed' || ch.state === 'timeout' || (resp && resp.status() >= 500);
      if (!transient || attempt >= (cfg.budget.maxRetries ?? 1)) break;
      const wait = 8000 + Math.random() * 7000;
      log('retry', { attempt: attempt + 1, afterMs: Math.round(wait), reason: resp ? `http-${resp.status()}` : ch.state });
      await new Promise((r) => setTimeout(r, wait));
    }
    log('challenge-result', { state: ch.state, waitedMs: ch.waitedMs, title: ch.title, url: ch.url });

    if (ch.state === 'blocked') {
      log('fatal', { msg: '被站點封鎖或限流，停止本次執行（不再重試以免加重風控）' });
      saveState({ lastRunAt: new Date().toISOString(), lastStatus: 'blocked' });
      exitCode = 3;
    } else if (ch.state === 'timeout' || ch.state === 'nav-failed') {
      log('fatal', { msg: 'challenge 未解除或連線失敗，停止（避免反覆請求）', state: ch.state });
      saveState({ lastRunAt: new Date().toISOString(), lastStatus: 'challenge-timeout' });
      exitCode = 5;
    } else {
      if (flag('--audit')) {
        const audit = await readAudit(page);
        fs.writeFileSync(path.join(ROOT, 'artifacts', `audit-${runId}.json`), JSON.stringify(audit, null, 2));
        const rows = audit.items.map((i) => `${i.ok ? '✓' : '✗'} ${i.id} ${i.detail}`);
        console.log(`\n=== AUDIT ${audit.passed}/${audit.total} (${audit.url || ''}) ===\n` + rows.join('\n') + (audit.error ? '\n' + audit.error : ''));
        saveState({ lastAudit: { ts: audit.ts, passed: audit.passed, total: audit.total } });
        await ctx.close();
        await egress.close();
        process.exit(audit.passed === audit.total && !audit.error ? 0 : 9);
      }

      if (flag('--probe')) {
        const info = await page.evaluate(() => ({
          title: document.title,
          url: location.href,
          text: document.body ? document.body.innerText.replace(/\s+/g, ' ').slice(0, 1200) : '',
          cookie: (() => { try { return document.cookie; } catch { return ''; } })(),
          ls: Object.keys(localStorage).slice(0, 30),
        })).catch((e) => ({ err: e.message }));
        fs.writeFileSync(path.join(ROOT, 'artifacts', `probe-${runId}.html`), await page.content().catch(() => ''));
        await page.screenshot({ path: path.join(ROOT, 'artifacts', `probe-${runId}.png`) }).catch(() => {});
        log('probe', info);
      }

      // 登入狀態
      let logged = await isLoggedIn(page, cfg);
      log('login-state', { loggedIn: logged, url: page.url() });

      if (!logged && cfg.login.username && cfg.login.password) {
        const loginUrl = cfg.login.url;
        if (loginUrl && !page.url().includes(new URL(loginUrl).pathname)) {
          await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
          const c2 = await waitChallengeClear(page, { timeout: 30000 });
          log('challenge-result-login', { state: c2.state });
        }
        await humanPause(600, 1600);
        const r = await doLogin(page, cfg);
        logged = r.ok;
        const c3 = await passChallenge(page, { timeout: 30000 });
        log('challenge-result-login', { state: c3.state, waitedMs: c3.waitedMs });
        log('login-attempt', r);
        saveState({ lastLoginAt: new Date().toISOString(), lastLoginOk: logged });
      }

      if (!logged) {
        log('abort', { msg: '未登入且無可用帳密；請先 --import-cookies 匯入登入態', url: page.url() });
        saveState({ lastRunAt: new Date().toISOString(), lastStatus: 'not-logged-in' });
        exitCode = 4;
      } else if (flag('--dry')) {
        const st = await detectCheckinState(page, cfg);
        log('dry-run', { alreadyDone: st.alreadyDone, hasButton: !!st.button, clickable: st.clickable, url: page.url() });
        saveState({ lastRunAt: new Date().toISOString(), lastStatus: 'dry-run', lastDry: { alreadyDone: st.alreadyDone, hasButton: !!st.button } });
      } else {
        if (cfg.checkin.url && !page.url().startsWith(cfg.checkin.url)) {
          await page.goto(cfg.checkin.url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
          await waitChallengeClear(page, { timeout: 30000 });
        }
        await humanPause(500, 1500);
        const res = await performCheckin(page, cfg, { log });
        log('checkin-result', res);

        const today = todayIn(cfg.timezone);
        if (res.status === 'ok' || res.status === 'already') {
          saveState({
            lastRunAt: new Date().toISOString(),
            lastStatus: res.status,
            lastSuccessDate: today,
            lastSuccessAt: new Date().toISOString(),
            snippet: res.snippet || '',
          });
        } else {
          saveState({ lastRunAt: new Date().toISOString(), lastStatus: res.status, snippet: res.snippet || '' });
          exitCode = res.status === 'no-button' ? 6 : 7;
        }
      }
    }

    // 請求預算審計
    if (requestCount > cfg.budget.maxRequests) {
      log('budget-exceeded', { requestCount, budget: cfg.budget.maxRequests });
    }
    const summary = {
      ts: new Date().toISOString(),
      status: loadState().lastStatus || 'unknown',
      requests: requestCount,
      ms: Date.now() - t0,
      exitCode,
      hosts: [...new Set(requestLog.map((r) => { try { return new URL(r.u).host; } catch { return '?'; } }))],
      egress: process.env.CHAIN_PROXY ? 'chained' : 'none',
    };
    fs.writeFileSync(path.join(LOG_DIR, 'latest.json'), JSON.stringify(summary, null, 2));
    fs.writeFileSync(path.join(LOG_DIR, 'latest.md'),
      `# 執行摘要\n\n- 時間：${summary.ts}\n- 結果：${summary.status}\n- 請求數：${summary.requests}\n- 耗時：${summary.ms} ms\n- 出口：${summary.egress}\n- 主機：${summary.hosts.join(', ')}\n`);
    log('summary', {
      requests: requestCount,
      ms: Date.now() - t0,
      exitCode,
      hosts: [...new Set(requestLog.map((r) => { try { return new URL(r.u).host; } catch { return '?'; } }))],
    });
  } catch (e) {
    log('fatal', { msg: e.message, stack: (e.stack || '').split('\n').slice(0, 5) });
    exitCode = 1;
  } finally {
    if (ctx) await ctx.close().catch(() => {});
    await egress.close().catch(() => {});
  }
  process.exit(exitCode);
}

main();
