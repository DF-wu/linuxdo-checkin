/**
 * Cookie 匯入解析：支援三種實務格式
 *  1) Netscape cookie.txt           domain\tflag\tpath\tsecure\texpiry\tname\tvalue
 *  2) DevTools Cookies 表格（TSV）  name\tvalue\tdomain\tpath\texpires\tsize\thttpOnly\tsecure\tsameSite
 *  3) 請求標頭字串                   k=v; k2=v2
 * 產出 Playwright addCookies() 可直接吃的物件陣列。
 *
 * 注意：cf_clearance / __cf_ob 綁 IP+UA+TLS，跨出口後必然失效，
 * 預設剝除（KEEP_CF_COOKIES=1 才保留），避免帶著一張死票進站被風控標記。
 */

const DOMAIN_RE = /^\.?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

function parseExpiry(raw) {
  const s = String(raw ?? '').trim();
  if (!s || /session|連線時段|工作階段/i.test(s)) return -1;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n > 1e12 ? Math.floor(n / 1000) : n;
  }
  const m = s.match(/(\d{4})[/-](\d{1,2})[/-](\d{1,2})\s*(上午|下午)?\s*(\d{1,2}):(\d{2}):(\d{2})/);
  if (!m) return -1;
  let [, y, mo, d, ampm, hh, mm, ss] = m;
  let h = Number(hh);
  if (ampm === '下午' && h < 12) h += 12;
  if (ampm === '上午' && h === 12) h = 0;
  // 站點用 Asia/Taipei (+08:00) 顯示
  const t = Date.UTC(Number(y), Number(mo) - 1, Number(d), h - 8, Number(mm), Number(ss));
  return Math.floor(t / 1000);
}

function sameSite(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'strict') return 'Strict';
  if (s === 'none') return 'None';
  if (s === 'lax') return 'Lax';
  return 'Lax';
}

function normalizeDomain(domain, fallbackHost) {
  const d = String(domain || '').trim();
  if (d && DOMAIN_RE.test(d)) return d;
  return fallbackHost || '';
}

export function parseCookieText(text, { host = 'cdk.hybgzs.com' } = {}) {
  const out = [];
  const seen = new Set();
  const push = (c) => {
    if (!c || !c.name || c.value === undefined) return;
    if (!c.domain) return;
    const key = `${c.name}|${c.domain}|${c.path}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(c);
  };

  const lines = String(text || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.replace(/\t+$/, '');
    if (!line || /^\s*$/.test(line)) continue;
    if (line.startsWith('#') && !line.startsWith('#HttpOnly_')) continue;
    const cols = line.split('\t').map((c) => c.trim());
    if (cols.length < 3) continue;

    // ---- Netscape：domain 在第一欄
    if (cols.length >= 7 && DOMAIN_RE.test(cols[0])) {
      const [domain, flag, path, secure, expires, name, ...rest] = cols;
      push({
        name,
        value: rest.join('\t'),
        domain: normalizeDomain(domain, host),
        path: path || '/',
        secure: /true/i.test(secure),
        httpOnly: /httponly/i.test(flag),
        expires: parseExpiry(expires),
        sameSite: 'Lax',
      });
      continue;
    }

    // ---- DevTools 表格：name,value,domain,path,...
    if (DOMAIN_RE.test(cols[2] || '')) {
      const [name, value, domain, path, expires, , httpOnly, secure, ss] = cols;
      push({
        name,
        value,
        domain: normalizeDomain(domain, host),
        path: path || '/',
        secure: secure === '✓' || /true/i.test(secure || ''),
        httpOnly: httpOnly === '✓' || /true/i.test(httpOnly || ''),
        expires: parseExpiry(expires),
        sameSite: sameSite(ss),
      });
      continue;
    }
  }

  // ---- 標頭字串 fallback
  if (!out.length && /[=]/.test(text)) {
    for (const part of String(text).split(';')) {
      const i = part.indexOf('=');
      if (i <= 0) continue;
      push({
        name: part.slice(0, i).trim(),
        value: part.slice(i + 1).trim(),
        domain: host,
        path: '/',
        secure: true,
        httpOnly: false,
        expires: -1,
        sameSite: 'Lax',
      });
    }
  }
  return out;
}

export const CF_COOKIE_RE = /^(cf_clearance|__cf_ob|__cf_bm|cf_chl_|_cf_)/i;

export function toPlaywrightCookies(cookies, { keepCf = false } = {}) {
  return cookies
    .filter((c) => keepCf || !CF_COOKIE_RE.test(c.name))
    .map((c) => {
      // __Secure- / __Host- 前綴強制 Secure（否則 Chrome 以 Invalid cookie fields 拒收）
      const prefixed = c.name.startsWith('__Secure-') || c.name.startsWith('__Host-');
      const base = {
        name: c.name,
        value: c.value,
        path: c.path || '/',
        expires: Number.isFinite(c.expires) ? c.expires : -1,
        secure: prefixed ? true : !!c.secure,
        httpOnly: !!c.httpOnly,
        sameSite: c.sameSite || 'Lax',
      };
      // __Host- 前綴不得帶 Domain（否則 Chrome 以 Invalid cookie fields 拒收）
      if (c.name.startsWith('__Host-')) {
        const host = c.domain.replace(/^\./, '');
        const { path: p, ...rest } = base;
        return { ...rest, url: `https://${host}${p || '/'}` };
      }
      return { ...base, domain: c.domain };
    });
}
