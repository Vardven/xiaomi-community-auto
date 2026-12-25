// KV 存储层：唯一直接碰 env.MI_KV 的模块。
// 键设计（免费额度友好，整表读写、键数恒定）：
//   config:auth   管理员密码哈希 + 会话密钥
//   accounts      账号数组（passToken / 社区 Cookie 在这里，见下方加密说明）
//   logs          最近 30 次执行记录
//   qr:<id>       扫码登录进行中的会话（TTL 5 分钟，含小米长轮询地址，不下发前端）
//   login:guard   面板登录失败退避计数
//
// 凭据加密：设置了 Secret `DATA_KEY` 时，passToken 与社区 Cookie 以 AES-256-GCM
// 加密后存 KV（密钥 = SHA-256(DATA_KEY)），KV 被单独导出也读不出明文。
// 没设置 DATA_KEY 则明文存（与 cf-workers-wbdaily 存 token 的口径一致），面板会提示。

import { settingsToEnv } from './settings.js';
import { AppError, base64Url, fromBase64Url } from './util.js';

const KEYS = {
  auth: 'config:auth',
  accounts: 'accounts',
  logs: 'logs',
  loginGuard: 'login:guard',
};

export const MAX_ACCOUNTS = 20;
export const MAX_LOGS = 30;
export const DEFAULT_SUBREQUEST_BUDGET = 45;

export function createContext(env, fetchImpl = fetch, panelSettings = null) {
  if (!env || !env.MI_KV) {
    throw new AppError('INTERNAL', 'KV 未绑定：请确认 wrangler.toml 里有 [[kv_namespaces]] binding = "MI_KV"', 500);
  }
  // 面板设置优先于部署变量：用原型继承原始 env，覆盖值落在自身属性上，
  // 这样 env 上的绑定/非枚举属性仍可读，业务代码读配置时自然先命中面板设置。
  const effectiveEnv = panelSettings
    ? Object.assign(Object.create(env), settingsToEnv(panelSettings))
    : env;
  const logLimitRaw = Number(effectiveEnv.MAX_LOGS);
  const logLimit = Number.isFinite(logLimitRaw) && logLimitRaw >= 5 && logLimitRaw <= 100
    ? Math.round(logLimitRaw) : MAX_LOGS;
  // Cloudflare 免费版单次 Worker 调用最多 50 个 subrequest（fetch + KV 都算）。
  // 留 6 个给收尾写回（putAccounts / appendLog / getAccounts），其余给抓取用；
  // 用完时抛 SUBREQUEST_LIMIT，由 run.js 把没跑的任务标成 deferred 留给下次 Cron。
  const budgetRaw = Number(effectiveEnv.SUBREQUEST_BUDGET);
  const subrequestLimit = Number.isFinite(budgetRaw) && budgetRaw >= 12 ? Math.round(budgetRaw) : DEFAULT_SUBREQUEST_BUDGET;
  const subrequestReserve = Math.min(8, Math.max(2, Math.round(subrequestLimit / 6)));
  const budget = { used: 0, limit: subrequestLimit, fetchLimit: subrequestLimit - subrequestReserve };
  const spend = (kind) => {
    budget.used += 1;
    if (kind === 'fetch' && budget.used > budget.fetchLimit) {
      throw new AppError('SUBREQUEST_LIMIT', `本次调用的请求额度已用完（已用 ${budget.used - 1}/${budget.fetchLimit} 个，Cloudflare 单次调用上限 50），剩余任务留到下次`, 503);
    }
  };
  const rawKv = env.MI_KV;
  const kv = {
    get: (...args) => { spend('kv'); return rawKv.get(...args); },
    put: (...args) => { spend('kv'); return rawKv.put(...args); },
    delete: (...args) => { spend('kv'); return rawKv.delete(...args); },
    list: (...args) => { spend('kv'); return rawKv.list(...args); },
  };
  return {
    env: effectiveEnv,
    baseEnv: env,
    panelSettings: panelSettings || {},
    kv,
    // 必须包一层再调用：Workers 的全局 fetch 以 ctx.fetch() 方法形式调用会 Illegal invocation
    fetch: (...args) => { spend('fetch'); return fetchImpl(...args); },
    budget,
    subrequestLeft: () => Math.max(0, budget.fetchLimit - budget.used),
    now: () => Date.now(),
    dataKey: typeof effectiveEnv.DATA_KEY === 'string' && effectiveEnv.DATA_KEY ? effectiveEnv.DATA_KEY : null,
    setupToken: typeof effectiveEnv.SETUP_TOKEN === 'string' && effectiveEnv.SETUP_TOKEN ? effectiveEnv.SETUP_TOKEN : null,
    cookieSecure: effectiveEnv.COOKIE_SECURE !== 'false',
    pbkdf2Iterations: Number(effectiveEnv.PBKDF2_ITERATIONS) > 0 ? Number(effectiveEnv.PBKDF2_ITERATIONS) : 30000,
    logLimit,
  };
}

// ---------- 凭据加解密 ----------

async function aesKey(ctx) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ctx.dataKey));
  return crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function encryptText(ctx, plain) {
  if (!ctx.dataKey || !plain) return plain || '';
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    await aesKey(ctx),
    new TextEncoder().encode(plain),
  );
  return `enc1:${base64Url(iv)}:${base64Url(new Uint8Array(cipher))}`;
}

async function decryptText(ctx, stored) {
  if (!stored || !String(stored).startsWith('enc1:')) return stored || '';
  if (!ctx.dataKey) throw new Error('凭据已加密但未设置 DATA_KEY，无法解密');
  const [, ivB64, cipherB64] = String(stored).split(':');
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64Url(ivB64) },
    await aesKey(ctx),
    fromBase64Url(cipherB64),
  );
  return new TextDecoder().decode(plain);
}

async function encodeAccount(ctx, account) {
  const copy = { ...account };
  copy.passToken = await encryptText(ctx, account.passToken || '');
  copy.cookies = await encryptText(ctx, JSON.stringify(account.cookies || {}));
  return copy;
}

async function decodeAccount(ctx, stored) {
  const copy = { ...stored };
  try {
    copy.passToken = await decryptText(ctx, stored.passToken || '');
    const cookiesText = await decryptText(ctx, typeof stored.cookies === 'string' ? stored.cookies : JSON.stringify(stored.cookies || {}));
    copy.cookies = JSON.parse(cookiesText || '{}');
    delete copy.credError;
  } catch (err) {
    // 解密失败（DATA_KEY 改过/丢了）：账号保留展示，但标记凭据不可用，不拖垮整个列表。
    copy.passToken = '';
    copy.cookies = {};
    copy.credError = String((err && err.message) || err);
  }
  return copy;
}

// ---------- 读写 ----------

async function getJson(ctx, key, fallback) {
  const raw = await ctx.kv.get(key);
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

async function putJson(ctx, key, value, options = undefined) {
  await ctx.kv.put(key, JSON.stringify(value), options);
}

export async function getAuth(ctx) {
  return getJson(ctx, KEYS.auth, null);
}

export async function putAuth(ctx, record) {
  await putJson(ctx, KEYS.auth, record);
}

export async function getAccounts(ctx) {
  const stored = await getJson(ctx, KEYS.accounts, []);
  const list = Array.isArray(stored) ? stored : [];
  return Promise.all(list.map((item) => decodeAccount(ctx, item)));
}

export async function putAccounts(ctx, accounts) {
  const encoded = await Promise.all(accounts.map((item) => encodeAccount(ctx, item)));
  await putJson(ctx, KEYS.accounts, encoded);
}

export async function getLogs(ctx) {
  const logs = await getJson(ctx, KEYS.logs, []);
  return Array.isArray(logs) ? logs : [];
}

export async function appendLog(ctx, entry) {
  const logs = await getLogs(ctx);
  logs.unshift(entry);
  await putJson(ctx, KEYS.logs, logs.slice(0, ctx.logLimit || MAX_LOGS));
}

/** 面板删除/清空执行记录后写回；只在删除场景使用，不会增加条数。 */
export async function putLogs(ctx, logs) {
  await putJson(ctx, KEYS.logs, (Array.isArray(logs) ? logs : []).slice(0, ctx.logLimit || MAX_LOGS));
}

export async function putQrSession(ctx, id, session) {
  await putJson(ctx, `qr:${id}`, session, { expirationTtl: 360 });
}

export async function getQrSession(ctx, id) {
  return getJson(ctx, `qr:${id}`, null);
}

export async function deleteQrSession(ctx, id) {
  await ctx.kv.delete(`qr:${id}`);
}

export async function getLoginGuard(ctx) {
  return getJson(ctx, KEYS.loginGuard, { fails: 0, lockedUntil: 0 });
}

export async function putLoginGuard(ctx, guard) {
  await putJson(ctx, KEYS.loginGuard, guard, { expirationTtl: 3600 });
}
