// 人机验证打码：
// - 2captcha：2Captcha 新版 createTask / getTaskResult API
//   · GeeTest v3（含 t=7 图标点选）：GeeTestTaskProxyless
//   · reCAPTCHA v2 Enterprise（t=4/5）：RecaptchaV2EnterpriseTaskProxyless
// - selfhosted：自建求解服务（POST {CAPTCHA_API_BASE}/solve，header X-Auth-Token）
//   请求体 {gt, challenge, pageUrl, userAgent}，返回 {success, challenge, validate, seccode}；
//   另有 POST {CAPTCHA_API_BASE}/xiaomi/checkin-token {k, locale, timeoutMs}，
//   由自建服务经中国大陆出口走完小米验证页并直接换回签到 token
//   （Cloudflare Worker 出口在境外时小米会返回 t=4 reCAPTCHA，极验求解器无法直接处理）。
// 流程：提交任务 -> 轮询结果 -> 等待 2~3 秒模拟人工操作间隔。

import { AppError, sleep } from './util.js';
import { solveXiaomiCheckinTokenViaSolver } from './solver.js';

// 自建打码服务的 provider 别名
const SELF_HOSTED_PROVIDERS = new Set(['selfhosted', 'self-hosted', 'solver', 'local', 'custom']);

export function isSelfHostedProvider(provider) {
  return SELF_HOSTED_PROVIDERS.has(String(provider || '').trim().toLowerCase());
}

const DEFAULTS = {
  apiBase: 'https://api.2captcha.com',
  timeoutMs: 130000,
  pollIntervalMs: 3000,
  delayMinMs: 2000,
  delayMaxMs: 3000,
  requestTimeoutMs: 30000,
};

const API_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function normalizeApiBase(raw) {
  const base = String(raw || DEFAULTS.apiBase).trim().replace(/\/+$/, '');
  try {
    const url = new URL(base);
    // 新版 createTask / getTaskResult 的规范域名是 api.2captcha.com。
    // 旧配置里若填了 https://2captcha.com，在 Cloudflare Workers 里可能被边缘返回 403 error code: 1003。
    if (/(^|\.)2captcha\.com$/i.test(url.hostname) && url.hostname !== 'api.2captcha.com') {
      return 'https://api.2captcha.com';
    }
  } catch { /* 保留原值，让 fetch 阶段给出明确错误 */ }
  return base;
}

function jsonHeaders() {
  return {
    'content-type': 'application/json',
    accept: 'application/json',
    'user-agent': API_USER_AGENT,
  };
}

function envNumber(env, key, fallback) {
  const raw = env && env[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function captchaConfig(ctx) {
  const env = (ctx && ctx.env) || {};
  const provider = String(env.CAPTCHA_PROVIDER || '2captcha').trim().toLowerCase() || '2captcha';
  const delayMinMs = envNumber(env, 'CAPTCHA_DELAY_MIN_MS', DEFAULTS.delayMinMs);
  const delayMaxMs = Math.max(delayMinMs, envNumber(env, 'CAPTCHA_DELAY_MAX_MS', DEFAULTS.delayMaxMs));
  return {
    provider,
    apiKey: String(env.CAPTCHA_API_KEY || '').trim(),
    apiBase: normalizeApiBase(env.CAPTCHA_API_BASE),
    timeoutMs: envNumber(env, 'CAPTCHA_TIMEOUT_MS', DEFAULTS.timeoutMs),
    pollIntervalMs: Math.max(100, envNumber(env, 'CAPTCHA_POLL_INTERVAL_MS', DEFAULTS.pollIntervalMs)),
    requestTimeoutMs: Math.max(1000, envNumber(env, 'CAPTCHA_REQUEST_TIMEOUT_MS', DEFAULTS.requestTimeoutMs)),
    delayMinMs,
    delayMaxMs,
  };
}

function randomInt(min, max) {
  const lo = Math.ceil(min);
  const hi = Math.floor(max);
  if (hi <= lo) return lo;
  const span = hi - lo + 1;
  const buf = new Uint32Array(1);
  const limit = Math.floor(0x100000000 / span) * span;
  let value;
  do {
    crypto.getRandomValues(buf);
    value = buf[0];
  } while (value >= limit);
  return lo + (value % span);
}

async function fetchText(ctx, url, init = {}, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await ctx.fetch(url, { ...init, signal: controller.signal });
    return { status: response.status, text: await response.text() };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(ctx, url, init = {}, timeoutMs = 30000) {
  const { status, text } = await fetchText(ctx, url, init, timeoutMs);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`打码平台返回非 JSON（HTTP ${status}）：${String(text).slice(0, 160)}`);
  }
  return { status, data };
}

function apiBaseCandidates(config) {
  const base = config.apiBase;
  // 主域名被 Cloudflare 边缘拦截时，回退到旧域名再试一次。
  if (base === 'https://api.2captcha.com') return [base, 'https://2captcha.com'];
  return [base];
}

async function post2Captcha(ctx, config, path, payload) {
  let lastError;
  for (const base of apiBaseCandidates(config)) {
    try {
      const { status, data } = await fetchJson(ctx, `${base}${path}`, {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify(payload),
      }, config.requestTimeoutMs);
      if (!data || data.errorId === undefined) {
        throw new Error(`打码平台返回异常 JSON（HTTP ${status}）：${JSON.stringify(data).slice(0, 160)}`);
      }
      config.apiBase = base;
      return { status, data };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function createTask(ctx, config, task) {
  const { status, data } = await post2Captcha(ctx, config, '/createTask', {
    clientKey: config.apiKey,
    task,
  });
  if (Number(data.errorId) !== 0 || !data.taskId) {
    const reason = data.errorDescription || data.errorCode || `HTTP ${status}`;
    throw new Error(`2Captcha 提交失败：${reason}`);
  }
  return String(data.taskId);
}

async function pollTask(ctx, config, taskId) {
  const deadline = ctx.now() + config.timeoutMs;
  let lastStatus = 'processing';
  while (ctx.now() < deadline) {
    await sleep(config.pollIntervalMs);
    const { status, data } = await post2Captcha(ctx, config, '/getTaskResult', {
      clientKey: config.apiKey,
      taskId,
    });
    if (Number(data.errorId) !== 0) {
      const reason = data.errorDescription || data.errorCode || `HTTP ${status}`;
      throw new Error(`2Captcha 识别失败：${reason}`);
    }
    if (data.status === 'ready' && data.solution) return data.solution;
    lastStatus = data.status || `HTTP ${status}`;
  }
  throw new Error(`2Captcha 超时（${Math.round(config.timeoutMs / 1000)} 秒）：${lastStatus}`);
}

function extractSolution(payload, originalChallenge) {
  let solution = payload;
  if (typeof solution === 'string') {
    const trimmed = solution.trim();
    if (!trimmed) throw new Error('打码平台返回空结果');
    try {
      solution = JSON.parse(trimmed);
    } catch {
      throw new Error(`打码平台返回非 JSON 结果：${trimmed.slice(0, 120)}`);
    }
  }
  if (!solution || typeof solution !== 'object') throw new Error('打码平台返回格式异常');
  if (!solution.validate && !solution.geetest_validate && !solution.seccode && !solution.geetest_seccode
    && solution.data && typeof solution.data === 'object') {
    solution = solution.data;
  }
  const validate = String(
    solution.geetest_validate
    || solution.validate
    || String(solution.geetest_seccode || solution.seccode || '').split('|')[0]
    || '',
  ).trim();
  if (!validate) {
    throw new Error(`打码结果缺少 validate：${JSON.stringify(solution).slice(0, 200)}`);
  }
  const seccode = String(
    solution.geetest_seccode
    || solution.seccode
    || `${validate}|jordan`,
  ).trim();
  // 打码平台可能返回“刷新后的 challenge”（滑块类求解会刷新），提交小米 verify 时要用平台给的值。
  const returnedChallenge = String(solution.geetest_challenge || solution.challenge || '').trim();
  return { challenge: returnedChallenge || originalChallenge, validate, seccode };
}

async function submitSelfHosted(ctx, config, { gt, challenge, pageUrl, userAgent }) {
  const headers = { 'content-type': 'application/json' };
  if (config.apiKey) headers['x-auth-token'] = config.apiKey;
  const { status, text } = await fetchText(ctx, `${config.apiBase}/solve`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ gt, challenge, pageUrl, userAgent }),
  }, config.requestTimeoutMs);
  let payload;
  try {
    payload = JSON.parse(String(text || '').trim());
  } catch {
    throw new Error(`自建打码服务返回非 JSON（HTTP ${status}）：${String(text || '').slice(0, 120)}`);
  }
  if (!payload || payload.success === false) {
    throw new Error(`自建打码服务失败：${(payload && payload.error) || `HTTP ${status}`}`);
  }
  return extractSolution(payload, challenge);
}

async function humanDelay(ctx, config) {
  // 打码结果拿到后不要立刻提交：等 2~3 秒，模拟人工拖动/点选后的反应时间。
  const waitMs = randomInt(config.delayMinMs, config.delayMaxMs);
  if (waitMs > 0) await sleep(waitMs);
}

function wrapSolveError(err, pageUrl, label) {
  if (err instanceof AppError) {
    err.captcha = true;
    err.captchaUrl = pageUrl;
    err.captchaStage = err.captchaStage || 'solve';
    return err;
  }
  const wrapped = new AppError('UPSTREAM', `${label}打码失败：${String((err && err.message) || err)}`, 502);
  wrapped.captcha = true;
  wrapped.captchaUrl = pageUrl;
  wrapped.captchaStage = 'solve';
  return wrapped;
}

export async function solveGeetest(ctx, { gt, challenge, pageUrl, userAgent }) {
  const config = captchaConfig(ctx);
  const selfHosted = SELF_HOSTED_PROVIDERS.has(config.provider);
  if (!selfHosted && config.provider !== '2captcha') {
    throw new AppError('UPSTREAM', `不支持的打码平台：${config.provider}（支持 2captcha、selfhosted）`, 502);
  }
  if (!config.apiKey) {
    throw new AppError(
      'UPSTREAM',
      selfHosted
        ? '签到触发极验人机校验，但未配置 CAPTCHA_API_KEY（自建打码服务的访问令牌）'
        : '签到触发极验人机校验，但未配置 CAPTCHA_API_KEY（2Captcha 打码密钥）',
      502,
    );
  }
  if (!gt || !challenge) {
    throw new AppError('UPSTREAM', '极验参数不完整（缺少 gt 或 challenge）', 502);
  }
  try {
    let solution;
    if (selfHosted) {
      solution = await submitSelfHosted(ctx, config, { gt, challenge, pageUrl, userAgent });
    } else {
      const taskId = await createTask(ctx, config, {
        type: 'GeeTestTaskProxyless',
        websiteURL: pageUrl,
        gt,
        challenge,
        userAgent,
      });
      const payload = await pollTask(ctx, config, taskId);
      solution = extractSolution(payload, challenge);
    }
    await humanDelay(ctx, config);
    return solution;
  } catch (err) {
    throw wrapSolveError(err, pageUrl, '极验');
  }
}

export async function solveRecaptchaEnterprise(ctx, {
  siteKey, pageUrl, userAgent, invisible = false, action = '',
}) {
  const config = captchaConfig(ctx);
  if (config.provider !== '2captcha') {
    throw new AppError(
      'UPSTREAM',
      `reCAPTCHA Enterprise 目前仅支持 2captcha（当前：${config.provider}）；selfhosted 仅支持极验 GeeTest，无法处理 reCAPTCHA`,
      502,
    );
  }
  if (!config.apiKey) {
    throw new AppError('UPSTREAM', '签到触发 reCAPTCHA 人机校验，但未配置 CAPTCHA_API_KEY（2Captcha 打码密钥）', 502);
  }
  if (!siteKey) {
    throw new AppError('UPSTREAM', 'reCAPTCHA 参数不完整（缺少 siteKey）', 502);
  }
  try {
    const task = {
      type: 'RecaptchaV2EnterpriseTaskProxyless',
      websiteURL: pageUrl,
      websiteKey: siteKey,
      isInvisible: !!invisible,
      userAgent,
    };
    if (action) task.action = action;
    const taskId = await createTask(ctx, config, task);
    const solution = await pollTask(ctx, config, taskId);
    const token = String(solution.gRecaptchaResponse || solution.token || '').trim();
    if (!token) {
      throw new Error(`打码结果缺少 gRecaptchaResponse：${JSON.stringify(solution).slice(0, 200)}`);
    }
    await humanDelay(ctx, config);
    return token;
  } catch (err) {
    throw wrapSolveError(err, pageUrl, 'reCAPTCHA');
  }
}

const XIAOMI_CHECKIN_K = '3dc42a135a8d45118034d1ab68213073';

/**
 * 通过自建求解服务完成小米签到人机校验并换回签到 token。
 * 自建服务经中国大陆代理走真实验证页（极验图标点选）后提交小米 verify；
 * 用于 Cloudflare Worker 等境外出口（境外出口直接请求小米会 100% 落到 t=4 reCAPTCHA）。
 * 返回签到 token 字符串。
 */
/**
 * 通过自建求解服务完成小米签到人机校验并换回签到 token。
 *
 * v1 走作业协议（提交 -> 轮询），见 src/solver.js：
 *   POST /v1/jobs {type:'xiaomi.checkin-token'} -> jobId -> GET /v1/jobs/{id}
 * 如果求解端还是旧版（没有 /v1/*），自动回退到旧的同步接口 POST /xiaomi/checkin-token。
 * 返回签到 token 字符串。
 */
export async function solveXiaomiCheckinToken(ctx, { k, locale, timeoutMs, idempotencyKey } = {}) {
  const config = captchaConfig(ctx);
  if (!isSelfHostedProvider(config.provider)) {
    throw new Error(`小米签到中继仅支持自建求解服务（当前：${config.provider}）`);
  }
  if (!config.apiKey) {
    throw new Error('未配置 CAPTCHA_API_KEY（自建求解服务的访问令牌）');
  }
  const totalMs = Math.max(15000, Number(timeoutMs) || envNumber(ctx.env, 'CHECKIN_SOLVER_TIMEOUT_MS', 130000));
  try {
    return await solveXiaomiCheckinTokenViaSolver(ctx, { k, locale, timeoutMs: totalMs, idempotencyKey });
  } catch (err) {
    if (err && err.solverCode === 'E_LEGACY') {
      return legacyXiaomiCheckinToken(ctx, config, { k, locale, totalMs });
    }
    throw err;
  }
}

/** 旧版求解服务的同步接口，仅在 /v1/jobs 返回 404 时使用。 */
async function legacyXiaomiCheckinToken(ctx, config, { k, locale, totalMs }) {
  // 给自建服务留 8 秒余量，保证它在客户端超时前返回失败明细。
  const serverMs = Math.max(15000, Math.min(120000, totalMs - 8000));
  const { status, data } = await fetchJson(ctx, `${config.apiBase}/xiaomi/checkin-token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-auth-token': config.apiKey },
    body: JSON.stringify({ k: k || XIAOMI_CHECKIN_K, locale: locale || 'zh_CN', timeoutMs: serverMs }),
  }, totalMs);
  const token = String((data && (data.token || (data.data && data.data.token))) || '').trim();
  if (data && data.success && token) return token;
  const tried = Array.isArray(data && data.tried)
    ? `（${data.tried.map((item) => `${item.proxy || item.egress || '?'}: ${item.error || '失败'}`).join('；')}）`
    : '';
  const reason = (data && data.error) || `HTTP ${status}`;
  throw new Error(`自建签到求解服务失败：${reason}${tried}`);
}
