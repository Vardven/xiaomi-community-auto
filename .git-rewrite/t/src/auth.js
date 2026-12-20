// 面板管理员鉴权：首次设置密码 -> PBKDF2 哈希存 KV -> HMAC 签名会话 Cookie。
// 免费版单请求 CPU 上限约 10ms，PBKDF2 迭代压到 30000（同 cf-workers-wbdaily 的经验值）。

import { AppError, base64ToBytes, base64Url, bytesToBase64, fromBase64Url, randomString } from './util.js';

const SESSION_COOKIE = 'mi_session';
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;

async function pbkdf2(password, saltBytes, iterations) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations },
    key,
    256,
  );
  return new Uint8Array(bits);
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function hashPassword(password, iterations = 30000) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, iterations);
  return { algo: 'pbkdf2-sha256', iterations, salt: bytesToBase64(salt), hash: bytesToBase64(hash) };
}

export async function verifyPassword(password, record) {
  if (!record || !record.salt || !record.hash) return false;
  const hash = await pbkdf2(password, base64ToBytes(record.salt), record.iterations || 30000);
  return timingSafeEqual(hash, base64ToBytes(record.hash));
}

async function hmac(secret, text) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return base64Url(new Uint8Array(sig));
}

export async function createSessionCookie(authRecord, now = Date.now(), secure = true) {
  const exp = now + SESSION_TTL_MS;
  const payload = `${exp}.${randomString(12)}`;
  const sig = await hmac(authRecord.sessionSecret, payload);
  const value = `${base64Url(new TextEncoder().encode(payload))}.${sig}`;
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; ${secure ? 'Secure; ' : ''}SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`;
}

export function clearSessionCookie(secure = true) {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; ${secure ? 'Secure; ' : ''}SameSite=Lax; Max-Age=0`;
}

export async function isAuthed(request, authRecord, now = Date.now()) {
  if (!authRecord || !authRecord.sessionSecret) return false;
  const cookie = request.headers.get('cookie') || '';
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`));
  if (!match) return false;
  const [payloadB64, sig] = match[1].split('.');
  if (!payloadB64 || !sig) return false;
  let payload;
  try { payload = new TextDecoder().decode(fromBase64Url(payloadB64)); } catch { return false; }
  const exp = Number(payload.split('.')[0]);
  if (!Number.isFinite(exp) || exp < now) return false;
  const expected = await hmac(authRecord.sessionSecret, payload);
  return timingSafeEqual(new TextEncoder().encode(sig), new TextEncoder().encode(expected));
}

export function newAuthRecord(passwordHash) {
  return {
    password: passwordHash,
    sessionSecret: randomString(48),
    createdAt: new Date().toISOString(),
  };
}

export function assertPasswordShape(password) {
  if (typeof password !== 'string' || password.length < 8) {
    throw new AppError('BAD_REQUEST', '管理员密码至少 8 位');
  }
  if (password.length > 128) throw new AppError('BAD_REQUEST', '管理员密码太长（最多 128 位）');
}
