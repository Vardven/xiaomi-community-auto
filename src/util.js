// 通用工具：JSON 信封、错误、北京时间、随机数、Cookie 解析。
// 所有业务模块共用这里的口径，避免各写一份时区/格式逻辑。

export class AppError extends Error {
  constructor(code, message, status = 400, detail = undefined) {
    super(message);
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

const STATUS_BY_CODE = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  TOO_MANY: 429,
  UPSTREAM: 502,
  INTERNAL: 500,
};

export function fail(code, message, detail) {
  const status = STATUS_BY_CODE[code] || 500;
  return json({ ok: false, error: { code, message, ...(detail ? { detail } : {}) } }, status);
}

export function ok(data, status = 200, headers = undefined) {
  return json({ ok: true, data }, status, headers);
}

export function json(body, status = 200, headers = undefined) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(headers || {}) },
  });
}

export function isoNow(ms = Date.now()) {
  return new Date(ms).toISOString();
}

/** UTC 毫秒 -> 北京时间零件。北京无夏令时，固定 UTC+8 即可，不依赖 Intl。 */
export function beijingParts(ms = Date.now()) {
  const d = new Date(ms + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const hour = d.getUTCHours();
  const minute = d.getUTCMinutes();
  return {
    date,
    hour,
    minute,
    minutesOfDay: hour * 60 + minute,
    text: `${date} ${pad(hour)}:${pad(minute)}`,
  };
}

export function timeText(hour, minute) {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/** 解析 "HH:MM" 或 {hour, minute}，非法返回 null。 */
export function parseTime(value) {
  if (typeof value === 'string') {
    const m = value.trim().match(/^(\d{1,2}):(\d{1,2})$/);
    if (!m) return null;
    return parseTime({ hour: Number(m[1]), minute: Number(m[2]) });
  }
  if (value && typeof value === 'object') {
    const hour = Number(value.hour);
    const minute = Number(value.minute ?? 0);
    if (Number.isInteger(hour) && Number.isInteger(minute) && hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      return { hour, minute };
    }
  }
  return null;
}

export function randomId(prefix = '') {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return prefix ? `${prefix}_${hex}` : hex;
}

export function randomString(length, alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789') {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function bytesToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

export function base64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(text) {
  const b64 = String(text).replace(/-/g, '+').replace(/_/g, '/');
  return base64ToBytes(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
}

/** 解析响应头里的 Set-Cookie 列表为 {name: value}。 */
export function parseSetCookies(headers) {
  const out = {};
  let list = [];
  if (headers && typeof headers.getSetCookie === 'function') {
    try { list = headers.getSetCookie() || []; } catch { list = []; }
  }
  if (!list.length && headers && typeof headers.get === 'function') {
    const single = headers.get('set-cookie');
    if (single) list = [single];
  }
  for (const line of list) {
    const first = String(line).split(';', 1)[0];
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (name) out[name] = value;
  }
  return out;
}

export function cookieHeader(cookies) {
  return Object.entries(cookies || {})
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

/** 去掉小米接口返回的 &&&START&&& 前缀并解析 JSON，失败返回 null。 */
export function parseXiaomiJson(text) {
  if (typeof text !== 'string') return null;
  const cleaned = text.replace(/^\s*&&&START&&&/, '').trim();
  try { return JSON.parse(cleaned); } catch { return null; }
}

export function maskMiddle(value, keep = 4) {
  const s = String(value || '');
  if (!s) return '';
  if (s.length <= keep * 2) return `${s.slice(0, 2)}***`;
  return `${s.slice(0, keep)}***${s.slice(-keep)}`;
}

// 实测（2026-12-25）：社区 Cookie 与 passToken 都在换到后约 24 小时失效。
// 每 12 小时主动滚动续期一次，留 12 小时余量；面板按 24 小时展示有效期。
export const CREDENTIAL_RENEW_MS = 12 * 3600 * 1000;
export const CREDENTIAL_TTL_MS = 24 * 3600 * 1000;
