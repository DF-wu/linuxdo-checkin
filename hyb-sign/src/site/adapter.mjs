/**
 * 站點適配層：以 config 描述「登入 / 已簽到 / 簽到按鈕 / 成功判定」，
 * 沒有硬編碼任何站點細節，換站只改 config/site.json。
 */
import fs from 'node:fs';

const DEFAULTS = {
  name: 'site',
  baseUrl: '',
  timezone: 'Asia/Taipei',
  login: {
    url: null,
    usernameSelector: 'input[type=email],input[name*=user],input[name*=email],input[name*=mail],input[id*=user],input[class*=user]',
    passwordSelector: 'input[type=password]',
    submitSelector: 'button[type=submit],input[type=submit],button[name*=login]',
    loggedInSelector: 'a[href*=logout],a[href*=signout],a[href*=sign-out],.avatar,img[class*=avatar],[class*=user-info]',
    username: '',
    password: '',
    otpSelector: 'input[name*=otp],input[name*=code2],input[name*=totp]',
    otp: '',
  },
  checkin: {
    url: null,
    buttonText: ['签到', '簽到', '每日签到', '每日簽到', '打卡', '立即签到', '签 到', 'Check in', 'Check-in'],
    doneText: ['已签到', '已簽到', '今日已签到', '今日已簽到', '明天再来', '明天再來', '已完成签到', '已经签到'],
    buttonSelector: null,
    resultSelector: null,
    waitAfterClickMs: 2600,
    verifyText: [],
    apiHint: null,
  },
  budget: { maxRequests: 32, maxRetries: 1 },
  schedule: { minIntervalHours: 20 },
  challenge: { timeoutMs: 45000, pollMs: 900, retries: 1 },
};

function deepMerge(a, b) {
  if (Array.isArray(a) || Array.isArray(b)) return b === undefined ? a : b;
  if (typeof a !== 'object' || a === null) return b === undefined ? a : b;
  if (typeof b !== 'object' || b === null) return a;
  const out = { ...a };
  for (const k of Object.keys(b)) out[k] = deepMerge(a[k], b[k]);
  return out;
}

function resolveEnv(v) {
  if (typeof v === 'string') {
    const m = v.match(/^ENV:([A-Z0-9_]+)$/);
    if (m) return process.env[m[1]] || '';
    return v.replace(/\$\{([A-Z0-9_]+)\}/g, (_, k) => process.env[k] || '');
  }
  if (Array.isArray(v)) return v.map(resolveEnv);
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, val] of Object.entries(v)) o[k] = resolveEnv(val);
    return o;
  }
  return v;
}

export function loadConfig(path = new URL('../../config/site.json', import.meta.url).pathname) {
  const raw = JSON.parse(fs.readFileSync(path, 'utf8'));
  const cfg = deepMerge(DEFAULTS, raw);
  return resolveEnv(cfg);
}

const norm = (s) => (s || '').replace(/\s+/g, '').toLowerCase();

/** 在 DOM 中找「文字符合」且可見可點的元素 */
export async function findByText(page, texts, { selector = 'button,a,span,div,p,li', maxLen = 16 } = {}) {
  const wanted = texts.map(norm);
  const handle = await page.evaluateHandle(({ wanted, selector, maxLen }) => {
    const norm = (s) => (s || '').replace(/\s+/g, '').toLowerCase();
    const nodes = Array.from(document.querySelectorAll(selector));
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0.05;
    };
    const own = (el) => norm(Array.from(el.childNodes).filter(n => n.nodeType === 3).map(n => n.textContent).join(''));
    let best = null;
    for (const el of nodes) {
      const t = own(el) || norm(el.textContent);
      if (!t || t.length > maxLen) continue;
      if (!wanted.includes(t)) continue;
      if (!visible(el)) continue;
      // 取最內層（子節點不含相同文字）
      if (Array.from(el.children).some((c) => norm(c.textContent) === t && visible(c))) continue;
      best = el;
      break;
    }
    if (!best) {
      for (const el of nodes) {
        const t = norm(el.textContent);
        if (!t || t.length > maxLen) continue;
        if (!wanted.some((w) => t.includes(w))) continue;
        if (!visible(el)) continue;
        best = el; break;
      }
    }
    return best;
  }, { wanted, selector, maxLen });
  const el = handle.asElement();
  if (!el) { await handle.dispose(); return null; }
  return el;
}

export async function isLoggedIn(page, cfg) {
  const sel = cfg.login.loggedInSelector;
  if (sel && (await page.$(sel).catch(() => null))) return true;
  const markers = ['退出', '登出', '注销', '個人中心', '个人中心', '我的主页'];
  const el = await findByText(page, markers, { selector: 'a,button,span', maxLen: 8 }).catch(() => null);
  if (el) return true;
  // 出現登入表單即視為未登入
  if (await page.$(cfg.login.passwordSelector).catch(() => null)) return false;
  return false;
}

export async function doLogin(page, cfg) {
  const pwd = await page.$(cfg.login.passwordSelector);
  if (!pwd) return { ok: false, reason: 'no-password-field' };
  const userSel = cfg.login.usernameSelector;
  const userEl = await page.$(userSel);
  if (userEl && cfg.login.username) {
    const { humanType, humanPause } = await import('../lib/human.mjs');
    await humanType(page, userEl, cfg.login.username);
    await humanPause();
    await humanType(page, pwd, cfg.login.password);
    if (cfg.login.otp && cfg.login.otpSelector) {
      const otpEl = await page.$(cfg.login.otpSelector);
      if (otpEl) { await humanPause(); await humanType(page, otpEl, cfg.login.otp); }
    }
    const btn = (await page.$(cfg.login.submitSelector)) || pwd;
    await Promise.all([
      page.waitForLoadState('domcontentloaded', { timeout: 25000 }).catch(() => {}),
      btn.click({ timeout: 8000 }).catch(() => {}),
    ]);
    await page.waitForTimeout(2200);
    return { ok: await isLoggedIn(page, cfg), reason: 'submitted' };
  }
  return { ok: false, reason: 'no-username-field' };
}

export async function detectCheckinState(page, cfg) {
  const doneEl = await findByText(page, cfg.checkin.doneText, { selector: 'button,a,span,div,em,i,b,p', maxLen: 18 }).catch(() => null);
  const btn = cfg.checkin.buttonSelector
    ? await page.$(cfg.checkin.buttonSelector).catch(() => null)
    : await findByText(page, cfg.checkin.buttonText, { selector: 'button,a,span,div', maxLen: 14 }).catch(() => null);

  // 按鈕可見且未被 disabled/灰化 → 可簽
  let clickable = false;
  if (btn) {
    clickable = await btn.evaluate((el) => {
      const disabled = el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true'
        || /disabled|gray|grey|is-done|signed/i.test(el.className || '');
      const st = getComputedStyle(el);
      const muted = st.pointerEvents === 'none' || Number(st.opacity) < 0.5;
      return !disabled && !muted;
    }).catch(() => false);
  }
  return { alreadyDone: !!doneEl && !clickable, button: btn, clickable };
}

export async function performCheckin(page, cfg, { log = () => {} } = {}) {
  const { withChallengeGate } = await import('../lib/challenge.mjs');

  const gate = await withChallengeGate(page, async () => {
    const st = await detectCheckinState(page, cfg);
    if (st.alreadyDone) return { status: 'already' };
    if (!st.button) return { status: 'no-button' };

    const { humanClick, humanPause } = await import('../lib/human.mjs');
    await humanPause(400, 1200);
    await humanClick(page, st.button);
    await page.waitForTimeout(cfg.checkin.waitAfterClickMs);
    await humanPause(300, 900);

    // 成功判定：出現 done 文案 / verifyText / 按鈕消失
    const after = await detectCheckinState(page, cfg).catch(() => ({ alreadyDone: false }));
    let text = '';
    try {
      text = (await page.evaluate(() => document.body.innerText.slice(0, 2000))).replace(/\s+/g, ' ');
    } catch {}
    const verifyHit = (cfg.checkin.verifyText || []).some((v) => text.includes(v));
    if (after.alreadyDone || verifyHit || !after.button) {
      return { status: 'ok', snippet: text.slice(0, 180) };
    }
    return { status: 'unclear', snippet: text.slice(0, 180) };
  }, { log });

  return { ...gate, status: gate.status === 'blocked' ? 'blocked' : (gate.status || 'unclear') };
}
