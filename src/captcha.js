// 极验 GeeTest 打码：支持两种 provider
// - 2captcha：2Captcha HTTP API（method=geetest）
//   参考实现：lwh041009/miui-auto-task-2captcha 的 utils/captcha.py。
//   流程：in.php 提交 gt/challenge/pageurl/userAgent -> 轮询 res.php ->
//   解析 geetest_validate/geetest_seccode。
// - selfhosted：自建极验求解服务（POST {CAPTCHA_API_BASE}/solve，header X-Auth-Token）
//   请求体 {gt, challenge, pageUrl, userAgent}，返回 {success, challenge, validate, seccode}。
// 拿到结果后在验证前等待 2-3 秒，模拟人工操作间隔。

import { AppError, sleep } from './util.js';

// 自建打码服务的 provider 别名
const SELF_HOSTED_PROVIDERS = new Set(['selfhosted', 'self-hosted', 'solver', 'local', 'custom']);

const DEFAULTS = {
  apiBase: 'https://2captcha.com',
  timeoutMs: 90000,
  pollIntervalMs: 3000,
  delayMinMs: 2000,
  delayMaxMs: 3000,
  requestTimeoutMs: 30000,
};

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
    apiBase: String(env.CAPTCHA_API_BASE || DEFAULTS.apiBase).trim().replace(/\/+$/, ''),
    timeoutMs: envNumber(env, 'CAPTCHA_TIMEOUT_MS', DEFAULTS.timeoutMs),
    pollIntervalMs: Math.max(100, envNumber(env, 'CAPTCHA_POLL_INTERVAL_MS', DEFAULTS.pollIntervalMs)),
    requestTimeoutMs: Math.max(1000, envNumber(env, 'CAPTCHA_REQUEST_TIMEOUT_MS', DEFAULTS.requestTimeoutMs)),
    delayMinMs,
    delayMaxMs,
  };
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

function parse2Captcha(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return { status: 0, request: '空响应' };
  if (trimmed.startsWith('{')) {
    try {
      const data = JSON.parse(trimmed);
      return {
        status: Number(data.status) || 0,
        request: data.request !== undefined ? data.request : '',
      };
    } catch { /* 按纯文本错误继续解析 */ }
  }
  if (trimmed.startsWith('OK|')) return { status: 1, request: trimmed.slice(3) };
  if (trimmed.startsWith('ERROR_')) return { status: 0, request: trimmed };
  return { status: 0, request: trimmed };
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
  if (!solution.geetest_validate && solution.data && typeof solution.data === 'object') solution = solution.data;
  const validate = String(
    solution.geetest_validate
    || solution.validate
    || String(solution.geetest_seccode || '').split('|')[0]
    || '',
  ).trim();
  if (!validate) {
    throw new Error(`打码平台结果缺少 geetest_validate：${JSON.stringify(solution).slice(0, 200)}`);
  }
  const seccode = String(solution.geetest_seccode || '').trim() || `${validate}|jordan`;
  // 打码平台可能返回“刷新后的 challenge”（滑块类求解会刷新），提交小米 verify 时要用平台给的值。
  const returnedChallenge = String(solution.geetest_challenge || solution.challenge || '').trim();
  const challenge = returnedChallenge || originalChallenge;
  return { challenge, validate, seccode };
}

async function submit2Captcha(ctx, config, { gt, challenge, pageUrl, userAgent }) {
  const form = new URLSearchParams({
    key: config.apiKey,
    method: 'geetest',
    gt,
    challenge,
    pageurl: pageUrl,
    userAgent,
    api_server: 'api.geetest.com',
    json: '1',
  });
  const { status, text } = await fetchText(ctx, `${config.apiBase}/in.php`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  }, config.requestTimeoutMs);
  const data = parse2Captcha(text);
  if (data.status !== 1 || !data.request) {
    throw new Error(`2Captcha 提交失败：${data.request || `HTTP ${status}`}`);
  }
  return String(data.request);
}

async function poll2Captcha(ctx, config, taskId) {
  const deadline = ctx.now() + config.timeoutMs;
  let lastError = 'CAPTCHA_NOT_READY';
  while (ctx.now() < deadline) {
    await sleep(config.pollIntervalMs);
    const params = new URLSearchParams({
      key: config.apiKey,
      action: 'get',
      id: taskId,
      json: '1',
    });
    const { status, text } = await fetchText(ctx, `${config.apiBase}/res.php?${params}`, {}, config.requestTimeoutMs);
    const data = parse2Captcha(text);
    const request = data.request;
    if (data.status === 1 && request) {
      if (typeof request === 'object') return request;
      return String(request).trim();
    }
    lastError = typeof request === 'string' && request ? request : `HTTP ${status}`;
    if (lastError === 'CAPTCHA_NOT_READY' || lastError === 'CAPCHA_NOT_READY') continue;
    throw new Error(`2Captcha 识别失败：${lastError}`);
  }
  throw new Error(`2Captcha 超时（${Math.round(config.timeoutMs / 1000)} 秒）：${lastError}`);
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
      const taskId = await submit2Captcha(ctx, config, { gt, challenge, pageUrl, userAgent });
      const payload = await poll2Captcha(ctx, config, taskId);
      solution = extractSolution(payload, challenge);
    }
    // 打码结果拿到后不要立刻提交：等 2~3 秒，模拟人工拖动/点选后的反应时间。
    const waitMs = randomInt(config.delayMinMs, config.delayMaxMs);
    if (waitMs > 0) await sleep(waitMs);
    return solution;
  } catch (err) {
    if (err instanceof AppError) {
      err.captcha = true;
      err.captchaUrl = pageUrl;
      err.captchaStage = err.captchaStage || 'solve';
      throw err;
    }
    const wrapped = new AppError('UPSTREAM', `极验打码失败：${String((err && err.message) || err)}`, 502);
    wrapped.captcha = true;
    wrapped.captchaUrl = pageUrl;
    wrapped.captchaStage = 'solve';
    throw wrapped;
  }
}
