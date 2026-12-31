// 面板设置：把原本需要在部署平台后台填写的变量，搬到面板里用中文配置。
// 设置整体存在 KV 的 config:settings 键；createContext 时把设置覆盖到 ctx.env 上，
// 业务代码（captchaConfig、鉴权、日志上限等）无需改动即可读到面板里的值。
// 优先级：面板设置 > 部署变量/Secret > 代码默认值。DELETE /api/settings 可整体恢复部署变量。

import { AppError } from './util.js';

export const SETTINGS_KEY = 'config:settings';

export const DEFAULTS = {
  provider: '2captcha',
  apiBase: '',
  delayMinMs: 2000,
  delayMaxMs: 3000,
  timeoutMs: 130000,
  logLimit: 30,
};

// 面板字段 -> 环境变量（一个字段可覆盖多个变量）。
// apiKey / dataKey 属于敏感值：设置里存明文（与部署 Secret 同口径，KV 由账号自己持有），
// 但接口永不下发明文，只返回是否已配置。
const ENV_MAP = {
  provider: ['CAPTCHA_PROVIDER'],
  apiKey: ['CAPTCHA_API_KEY'],
  apiBase: ['CAPTCHA_API_BASE'],
  delayMinMs: ['CAPTCHA_DELAY_MIN_MS'],
  delayMaxMs: ['CAPTCHA_DELAY_MAX_MS'],
  timeoutMs: ['CAPTCHA_TIMEOUT_MS', 'CHECKIN_SOLVER_TIMEOUT_MS'],
  logLimit: ['MAX_LOGS'],
  dataKey: ['DATA_KEY'],
};

export const SETTINGS_KEYS = Object.keys(ENV_MAP);

/** 面板设置 -> 覆盖在 env 上的键值（只覆盖设置里实际出现的字段）。 */
export function settingsToEnv(settings) {
  const out = {};
  if (!settings || typeof settings !== 'object') return out;
  for (const key of SETTINGS_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(settings, key)) continue;
    // 选「第三方打码服务」时不覆盖服务地址，避免残留的自建地址把请求带偏。
    if (key === 'apiBase' && String(settings.provider || '').trim().toLowerCase() === '2captcha') continue;
    const value = settings[key];
    for (const envKey of ENV_MAP[key]) {
      out[envKey] = typeof value === 'number' ? String(value) : (value === undefined || value === null ? '' : String(value));
    }
  }
  return out;
}

export async function readSettings(kv) {
  if (!kv || typeof kv.get !== 'function') return {};
  try {
    const raw = await kv.get(SETTINGS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export async function writeSettings(kv, settings) {
  await kv.put(SETTINGS_KEY, JSON.stringify(settings));
}

export async function deleteSettings(kv) {
  await kv.delete(SETTINGS_KEY);
}

function numberInRange(value, min, max, label, { integer = false } = {}) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < min || num > max || (integer && !Number.isInteger(num))) {
    throw new AppError('BAD_REQUEST', `${label} 必须是 ${min} ~ ${max} 之间的${integer ? '整数' : '数字'}`);
  }
  return num;
}

function shortText(value, max, label) {
  const text = String(value).trim();
  if (text.length > max) throw new AppError('BAD_REQUEST', `${label} 不能超过 ${max} 个字符`);
  return text;
}

/** 校验并归一化前端提交的设置；只返回请求里实际出现的字段（留空敏感字段 = 不修改）。 */
export function normalizeSettings(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError('BAD_REQUEST', '设置内容无效');
  }
  const out = {};
  const has = (key) => Object.prototype.hasOwnProperty.call(body, key);

  if (has('provider')) {
    const provider = String(body.provider).trim().toLowerCase();
    if (!['2captcha', 'selfhosted'].includes(provider)) {
      throw new AppError('BAD_REQUEST', '验证服务方式只能选「第三方打码服务」或「自建求解服务」');
    }
    out.provider = provider;
  }
  if (has('apiKey')) out.apiKey = shortText(body.apiKey, 256, '服务密钥');
  if (has('dataKey')) out.dataKey = shortText(body.dataKey, 256, '凭据加密密钥');
  if (has('apiBase')) {
    const base = shortText(body.apiBase, 300, '服务地址');
    if (base) {
      let url;
      try { url = new URL(base); } catch { throw new AppError('BAD_REQUEST', '服务地址需以 http:// 或 https:// 开头的完整地址'); }
      if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) {
        throw new AppError('BAD_REQUEST', '服务地址需以 http:// 或 https:// 开头的完整地址');
      }
      out.apiBase = base.replace(/\/+$/, '');
    } else {
      out.apiBase = '';
    }
  }
  if (has('delayMinMs')) out.delayMinMs = numberInRange(body.delayMinMs, 0, 60000, '最短等待', { integer: true });
  if (has('delayMaxMs')) out.delayMaxMs = numberInRange(body.delayMaxMs, 0, 60000, '最长等待', { integer: true });
  if (has('timeoutMs')) out.timeoutMs = numberInRange(body.timeoutMs, 15000, 240000, '验证超时', { integer: true });
  if (has('logLimit')) out.logLimit = numberInRange(body.logLimit, 5, 100, '日志保留条数', { integer: true });
  if (out.delayMaxMs !== undefined && out.delayMinMs !== undefined && out.delayMaxMs < out.delayMinMs) {
    throw new AppError('BAD_REQUEST', '最长等待不能小于最短等待');
  }
  return out;
}

function pickNumber(env, key, fallback) {
  const raw = env && env[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** 给面板展示用的设置快照：明文值 + 敏感值是否已配置 + 每项来源。 */
export function describeSettings(ctx, settings = ctx.panelSettings || {}) {
  const env = { ...(ctx.baseEnv || {}), ...settingsToEnv(settings) };
  const panel = settings && typeof settings === 'object' ? settings : {};
  const source = {};
  for (const key of SETTINGS_KEYS) {
    source[key] = Object.prototype.hasOwnProperty.call(panel, key)
      ? 'panel'
      : (Object.prototype.hasOwnProperty.call(ctx.baseEnv || {}, ENV_MAP[key][0]) ? 'deploy' : 'default');
  }
  const delayMinMs = pickNumber(env, 'CAPTCHA_DELAY_MIN_MS', DEFAULTS.delayMinMs);
  const delayMaxMs = Math.max(delayMinMs, pickNumber(env, 'CAPTCHA_DELAY_MAX_MS', DEFAULTS.delayMaxMs));
  return {
    values: {
      provider: String(env.CAPTCHA_PROVIDER || DEFAULTS.provider).trim().toLowerCase(),
      apiBase: String(env.CAPTCHA_API_BASE || '').trim(),
      delayMinMs,
      delayMaxMs,
      timeoutMs: pickNumber(env, 'CAPTCHA_TIMEOUT_MS', DEFAULTS.timeoutMs),
      logLimit: Math.min(100, Math.max(5, Math.round(pickNumber(env, 'MAX_LOGS', DEFAULTS.logLimit)))),
    },
    configured: {
      apiKey: Boolean(String(env.CAPTCHA_API_KEY || '').trim()),
      dataKey: Boolean(String(env.DATA_KEY || '').trim()),
    },
    source,
    panelSet: SETTINGS_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(panel, key)),
    defaults: DEFAULTS,
  };
}
