/**
 * JS challenge 判定（cloudream / wsidchk 型）
 * 觀測到的機制：
 *   1) 首次 document 回一張「驗證中」頁；
 *   2) 頁內混淆 JS 做環境自檢（webdriver / UA / appVersion / plugins），
 *      失敗 → GET <challengePath>?…&failedChecks=…（會 5 秒 reload 重試）；
 *      通過 → 以隱藏 form POST <challengePath>?wsidchk=…&pdata=…&id=…&ts=…&cttl=0，
 *      伺服器發 cookie 後 302 回真實頁面。
 * 因此：只要環境乾淨，一次導航內就會自解；我們只等，不再額外請求。
 */

export const CHALLENGE_MARKERS = [
  'wsidchk',
  'failedChecks',
  'One moment, please',
  '正在验证您的请求',
  '正在驗證您的請求',
  '请稍候',
  '請稍候',
  'Verifying you are human',
  // ---- Cloudflare managed challenge（cdk.hybgzs.com 等）
  'cf-please-wait',
  '__cf_chl_opt',
  '_cf_chl_opt',
  'challenge-platform',
  'cf_chl_',
  'Checking your browser',
  'Checking if the site connection is secure',
  'Just a moment',
  'Enable JavaScript and cookies to continue',
  '请稍候…',
  '正在檢查網站連線是否安全',
];

/** 需要 DOM 查詢才能確認的 challenge 特徵（CF 的 iframe / 隱藏表單） */
export const CHALLENGE_SELECTORS = [
  '#challenge-form',
  '#cf-challenge-running',
  '#challenge-stage',
  'iframe[src*="challenge-platform"]',
  'script[src*="challenge-platform"]',
];

export const BLOCK_MARKERS = [
  'Access denied',
  '访问被拒绝',
  '存取被拒',
  '请求过于频繁',
  'Too Many Requests',
  'Your IP has been blocked',
];

/**
 * 檢查當前 DOM 是否仍停在 challenge 頁
 * @returns {Promise<{challenge:boolean, blocked:boolean, hint:string}>}
 */
export async function inspectPage(page) {
  return page.evaluate(({ chMarkers, blMarkers }) => {
    let text = '';
    try { text = document.body ? document.body.innerText.slice(0, 4000) : ''; } catch {}
    let html = '';
    try { html = document.documentElement ? document.documentElement.innerHTML.slice(0, 60000) : ''; } catch {}
    const probe = text + '\n' + html;
    let challenge = chMarkers.some((m) => probe.includes(m));
    const blocked = blMarkers.some((m) => probe.includes(m));
    // CF 隱藏表單 / iframe
    try {
      const sel = ['#challenge-form', '#cf-challenge-running', 'iframe[src*="challenge-platform"]', 'script[src*="challenge-platform"]'];
      for (const s of sel) if (document.querySelector(s)) { challenge = true; break; }
      if (window._cf_chl_opt) challenge = true;
    } catch {}
    return {
      challenge,
      blocked,
      hint: (text || '').replace(/\s+/g, ' ').slice(0, 160),
      title: document.title,
      url: location.href,
    };
  }, { chMarkers: CHALLENGE_MARKERS, blMarkers: BLOCK_MARKERS });
}

/**
 * 等待 challenge 自行解除（純等待，零額外請求）
 * @param {import('playwright-core').Page} page
 * @param {{timeout?:number, pollMs?:number, log?:Function}} opt
 */
export async function waitChallengeClear(page, { timeout = 45000, pollMs = 900, log = () => {} } = {}) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeout) {
    const st = await inspectPage(page).catch(() => null);
    if (!st) { await new Promise((r) => setTimeout(r, pollMs)); continue; }
    last = st;
    if (st.url && st.url.startsWith('chrome-error://')) return { state: 'nav-failed', ...st, waitedMs: Date.now() - started };
    if (st.blocked) return { state: 'blocked', ...st };
    if (!st.challenge) return { state: 'cleared', ...st, waitedMs: Date.now() - started };
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return { state: 'timeout', ...(last || {}), waitedMs: Date.now() - started };
}

/**
 * 多 frame 檢測：任何 frame 仍停在 challenge/blocked 即回傳
 * 用於 iframe 型 challenge（markers 只出現在子 frame）
 */
export async function inspectFrames(page) {
  const frames = page.frames();
  const results = [];
  for (const frame of frames) {
    const st = await inspectPage(frame).catch(() => null);
    if (st) results.push({ frameUrl: frame.url(), ...st });
  }
  const challenge = results.some((r) => r.challenge);
  const blocked = results.some((r) => r.blocked);
  return { challenge, blocked, frames: results };
}

/**
 * 等待 challenge 自解（純等待，零額外請求）
 * 掃描全部 frame；blocked 立即回報，cleared 立即回報，其餘輪詢至 timeout
 */
export async function passChallenge(page, { timeout = 45000, pollMs = 900, log = () => {} } = {}) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeout) {
    const st = await inspectFrames(page).catch(() => null);
    if (!st) { await new Promise((r) => setTimeout(r, pollMs)); continue; }
    last = st;
    if (st.blocked) return { state: 'blocked', ...st, waitedMs: Date.now() - started };
    if (!st.challenge) return { state: 'cleared', ...st, waitedMs: Date.now() - started };
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return { state: 'timeout', ...(last || {}), waitedMs: Date.now() - started };
}

/**
 * 簽到動作前後各過一次 challenge gate：
 *   1) action 前：若 challenge 出現，先等它自解
 *   2) action 後：若 challenge 再現（POST 被攔），再等；未清則重試 action
 * action 內不得額外請求；重試上限 retries
 */
export async function withChallengeGate(page, action, { retries = 1, timeout = 45000, pollMs = 900, log = () => {} } = {}) {
  let result = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const pre = await passChallenge(page, { timeout, pollMs, log });
    if (pre.state === 'blocked') return { status: 'blocked', challenge: pre };
    result = await action();
    const post = await passChallenge(page, { timeout, pollMs, log });
    if (post.state === 'cleared') return { ...result, challenge: post };
    if (post.state === 'blocked') return { status: 'blocked', challenge: post };
    log('challenge-retry', { attempt: attempt + 1, state: post.state, waitedMs: post.waitedMs });
  }
  return { ...result, challenge: { state: 'timeout' } };
}
