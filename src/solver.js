// 求解服务（miclub-checkin-solver）的唯一客户端。
//
// 联动协议 v1（与 solver 仓库 gateway/protocol.py 对齐）：
//   GET  /v1/health                 -> {ok, data:{service,version,kernel,egress,jobs}}
//   GET  /v1/egress                 -> {ok, data:{nodes:[...]}}
//   POST /v1/egress/register        -> {ok, data:{node}}
//   POST /v1/egress/probe           -> {ok, data:{results}}
//   POST /v1/jobs                   -> {ok, data:{job, reused}}   头 Idempotency-Key
//   GET  /v1/jobs/{id}              -> {ok, data:{job}}
//   DELETE /v1/jobs/{id}            -> {ok, data:{job}}
// 所有响应都是信封：成功 {ok:true,data}，失败 {ok:false,error:{code,message,detail}}。
//
// 为什么改成作业：旧版 POST /xiaomi/checkin-token 会挂住最长 90 秒，
// Worker / Node / 反代任何一环超时就把请求掐断，重试还会让求解端重复开浏览器。
// 现在提交一次拿到 jobId，之后只轮询状态；断线重连不重复求解。

import { AppError, sleep } from './util.js';

const TERMINAL = new Set(['done', 'failed', 'cancelled']);
const DEFAULT_TIMEOUT_MS = 90000;
const MIN_JOB_BUDGET_MS = 20000;
const MAX_JOB_BUDGET_MS = 100000;

/** 求解服务返回的结构化错误，code 与 gateway/protocol.py 的 ERRORS 一一对应。 */
export class SolverError extends Error {
  constructor(code, message, detail) {
    super(message || code);
    this.name = 'SolverError';
    this.code = code || 'E_INTERNAL';
    this.detail = detail;
  }
}

export function solverConfig(ctx) {
  const env = (ctx && ctx.env) || {};
  const rawBase = String(env.CAPTCHA_API_BASE || '').trim();
  const apiBase = rawBase.replace(/\/+$/, '');
  const token = String(env.CAPTCHA_API_KEY || '').trim();
  const timeoutRaw = Number(env.CHECKIN_SOLVER_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw >= 15000 ? timeoutRaw : 80000;
  const pollRaw = Number(env.SOLVER_POLL_INTERVAL_MS);
  const pollMs = Number.isFinite(pollRaw) && pollRaw >= 500 ? pollRaw : 1500;
  return { apiBase, token, timeoutMs, pollMs };
}

function requireConfig(config) {
  if (!config.apiBase) {
    throw new SolverError('E_BAD_REQUEST', '未配置 CAPTCHA_API_BASE（求解服务地址，如 http://1.2.3.4:8880）');
  }
  if (!config.token) {
    throw new SolverError('E_AUTH', '未配置 CAPTCHA_API_KEY（求解服务的 X-Auth-Token）');
  }
}

async function fetchWithTimeout(ctx, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await ctx.fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    const msg = String((err && err.message) || err);
    if (controller.signal.aborted) throw new SolverError('E_TIMEOUT', `请求求解服务超时（${timeoutMs}ms）：${url}`);
    throw new SolverError('E_NETWORK', `连不上求解服务：${msg}`);
  } finally {
    clearTimeout(timer);
  }
}

async function envelope(ctx, config, method, path, { body, timeoutMs = 20000, headers } = {}) {
  requireConfig(config);
  const init = {
    method,
    headers: {
      accept: 'application/json',
      'x-auth-token': config.token,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(headers || {}),
    },
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  const response = await fetchWithTimeout(ctx, `${config.apiBase}${path}`, init, timeoutMs);
  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    throw new SolverError('E_PROTOCOL', `求解服务返回了非 JSON：${text.slice(0, 160)}`);
  }
  if (response.status === 404 && payload && payload.ok === undefined) {
    // 老版本求解服务没有 /v1/*，交给调用方决定是否回退
    throw new SolverError('E_LEGACY', `求解服务不支持 ${path}（版本过旧？）`);
  }
  if (!response.ok || !payload || payload.ok !== true) {
    const err = (payload && payload.error) || {};
    throw new SolverError(err.code || `E_HTTP_${response.status}`, err.message || `HTTP ${response.status}`, err.detail);
  }
  return payload.data || {};
}

// ---------- 基础接口 ----------

export function solverHealth(ctx, { timeoutMs = 8000 } = {}) {
  return envelope(ctx, solverConfig(ctx), 'GET', '/v1/health', { timeoutMs });
}

export function solverEgress(ctx, { timeoutMs = 8000 } = {}) {
  return envelope(ctx, solverConfig(ctx), 'GET', '/v1/egress', { timeoutMs });
}

export function solverRegisterEgress(ctx, { name, endpoint, kind = 'node', ttlSec = 600 }) {
  return envelope(ctx, solverConfig(ctx), 'POST', '/v1/egress/register', {
    body: { name, endpoint, kind, ttlSec }, timeoutMs: 10000,
  });
}

export function solverProbe(ctx, name, { timeoutMs = 20000 } = {}) {
  return envelope(ctx, solverConfig(ctx), 'POST', '/v1/egress/probe', {
    body: name ? { name } : {}, timeoutMs,
  });
}

export function solverGetJob(ctx, id, { timeoutMs = 8000 } = {}) {
  return envelope(ctx, solverConfig(ctx), 'GET', `/v1/jobs/${encodeURIComponent(id)}`, { timeoutMs });
}

export function solverCancelJob(ctx, id) {
  return envelope(ctx, solverConfig(ctx), 'DELETE', `/v1/jobs/${encodeURIComponent(id)}`, { timeoutMs: 8000 });
}

export function solverListJobs(ctx, limit = 20) {
  return envelope(ctx, solverConfig(ctx), 'GET', `/v1/jobs?limit=${Math.max(1, Math.min(100, Number(limit) || 20))}`, { timeoutMs: 8000 });
}

export function solverUnregisterEgress(ctx, name) {
  return envelope(ctx, solverConfig(ctx), 'DELETE', `/v1/egress/${encodeURIComponent(name)}`, { timeoutMs: 8000 });
}

export function solverSubmitJob(ctx, type, params, { idempotencyKey = '', timeoutMs = 15000 } = {}) {
  const headers = {};
  if (idempotencyKey) headers['idempotency-key'] = String(idempotencyKey).slice(0, 128);
  return envelope(ctx, solverConfig(ctx), 'POST', '/v1/jobs', {
    body: { type, params: params || {} }, headers, timeoutMs,
  });
}

// ---------- 面板代理用（任意 /api/* 管理接口） ----------

export async function solverAdminRequest(ctx, method, path, body) {
  const config = solverConfig(ctx);
  const response = await fetchWithTimeout(ctx, `${config.apiBase}${path}`, {
    method,
    headers: {
      accept: 'application/json',
      'x-auth-token': config.token,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }, 30000);
  const text = await response.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    payload = { success: false, error: `求解服务返回了非 JSON：${text.slice(0, 160)}` };
  }
  return { status: response.status, payload };
}

// ---------- 作业：提交 + 轮询 ----------

/**
 * 提交一个作业并等到终态。
 * @returns {Promise<{job: object, result: object}>}
 * 网络抖动时只重新查询状态，绝不重复提交（jobId 已经拿到）。
 */
export async function solverWaitJob(ctx, jobId, { timeoutMs = DEFAULT_TIMEOUT_MS, pollMs, onTick } = {}) {
  const config = solverConfig(ctx);
  const interval = Math.max(300, Number(pollMs) || config.pollMs);
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  let job = null;
  while (Date.now() < deadline) {
    try {
      job = (await solverGetJob(ctx, jobId)).job;
      lastError = null;
    } catch (err) {
      // 轮询期间的瞬时网络错误不算失败，继续等到 deadline
      lastError = err;
      await sleep(interval);
      continue;
    }
    if (typeof onTick === 'function') onTick(job);
    if (TERMINAL.has(job.state)) break;
    await sleep(interval);
  }
  if (!job) throw lastError || new SolverError('E_TIMEOUT', `查询作业状态超时（${jobId}）`);
  if (!TERMINAL.has(job.state)) {
    throw new SolverError('E_TIMEOUT', `求解超时：作业 ${jobId} 仍在 ${job.state}`, { jobId, job });
  }
  if (job.state === 'done') return { job, result: job.result || {} };
  const err = job.error || { code: 'E_INTERNAL', message: '作业失败' };
  throw new SolverError(err.code, err.message, err.detail);
}

export async function solverRunJob(ctx, type, params, { idempotencyKey = '', timeoutMs = DEFAULT_TIMEOUT_MS, pollMs } = {}) {
  const config = solverConfig(ctx);
  const budget = Math.max(MIN_JOB_BUDGET_MS, Math.min(MAX_JOB_BUDGET_MS, timeoutMs));
  const submitted = await solverSubmitJob(ctx, type, params, { idempotencyKey, timeoutMs: 15000 });
  const job = submitted.job;
  if (TERMINAL.has(job.state)) {
    if (job.state === 'done') return { job, result: job.result || {} };
    const err = job.error || { code: 'E_INTERNAL', message: '作业失败' };
    throw new SolverError(err.code, err.message, err.detail);
  }
  return solverWaitJob(ctx, job.id, {
    timeoutMs: Math.max(5000, budget - 5000),
    pollMs: pollMs || config.pollMs,
  });
}

// ---------- 业务入口：换小米签到 token ----------

export const XIAOMI_CHECKIN_K = '3dc42a135a8d45118034d1ab68213073';

function humanTried(detail) {
  const list = detail && Array.isArray(detail.tried) ? detail.tried : [];
  if (!list.length) return '';
  return `（${list.map((item) => `${item.egress || item.proxy || '?'}: ${item.error || '失败'}`).join('；')}）`;
}

/**
 * 经自建求解服务换签到 token。
 * 返回 token 字符串；失败抛 AppError（带 captcha=true 让上层标记成验证类失败）。
 */
export async function solveXiaomiCheckinTokenViaSolver(ctx, { k, locale, timeoutMs } = {}) {
  const config = solverConfig(ctx);
  const totalMs = Math.max(15000, Number(timeoutMs) || config.timeoutMs);
  // 给求解服务留 10 秒余量，保证它先返回失败明细而不是被我们掐断
  const jobBudgetMs = Math.max(MIN_JOB_BUDGET_MS, Math.min(MAX_JOB_BUDGET_MS, totalMs - 10000));
  try {
    const { result } = await solverRunJob(ctx, 'xiaomi.checkin-token', {
      k: k || XIAOMI_CHECKIN_K,
      locale: locale || 'zh_CN',
      timeoutMs: jobBudgetMs,
    }, { timeoutMs: totalMs });
    const token = String((result && result.token) || '').trim();
    if (!token) throw new SolverError('E_PROTOCOL', '求解服务返回成功但没有 token');
    return token;
  } catch (err) {
    const wrapped = new AppError('UPSTREAM', `获取签到校验 token 失败：${describeSolverError(err)}`, 502);
    wrapped.captcha = true;
    wrapped.captchaStage = 'solve';
    wrapped.solverCode = err instanceof SolverError ? err.code : 'E_UNKNOWN';
    throw wrapped;
  }
}

export function describeSolverError(err) {
  if (err instanceof SolverError) {
    const code = err.code || 'E_UNKNOWN';
    const hint = {
      E_NO_EGRESS: '求解端出口池为空：先在「求解服务 → 出口」里添加代理，或让手机出口 App 上线',
      E_EGRESS_FAIL: '求解端所有出口都失败：检查手机隧道是否还在、出口 IP 是否为大陆',
      E_KERNEL: '求解端没有可用内核：在「求解服务 → 内核」里安装/激活一个版本',
      E_CAPTCHA_TYPE: '小米返回的不是极验点选题型（多半是出口 IP 不在大陆）',
      E_TIMEOUT: '求解超时（一次点选通常 20~60 秒，超时多半是出口太慢）',
      E_BUSY: '求解端队列已满，稍后重试',
      E_AUTH: '求解服务令牌不对（CAPTCHA_API_KEY 与 SOLVER_TOKEN 必须一致）',
      E_NETWORK: '连不上求解服务（地址/端口/防火墙）',
    }[code];
    return `${err.message}${hint ? ` — ${hint}` : ''}${humanTried(err.detail)}`;
  }
  return String((err && err.message) || err);
}

/** 面板「求解服务」页用的聚合状态：一次调用拿全。 */
export async function solverOverview(ctx) {
  const config = solverConfig(ctx);
  if (!config.apiBase) {
    return { configured: false, apiBase: '', error: '未配置 CAPTCHA_API_BASE' };
  }
  try {
    const [health, egress] = await Promise.all([solverHealth(ctx), solverEgress(ctx)]);
    return { configured: true, apiBase: config.apiBase, health, egress };
  } catch (err) {
    return { configured: true, apiBase: config.apiBase, error: describeSolverError(err), code: err.code || 'E_UNKNOWN' };
  }
}
