// Worker 入口：/api/* 走业务， 其余走静态面板；Cron 每 5 分钟轮询到点账号。

import { handleApi } from './api.js';
import { runAccounts, keepaliveCredentials } from './run.js';
import { accountsDueAt } from './schedule.js';
import { readSettings } from './settings.js';
import { createContext, getAccounts } from './store.js';
import { AppError, beijingParts, fail, isoNow } from './util.js';

// 每次请求/cron 先读一次面板设置（KV 一次读），让中文设置页里的值优先于部署变量生效。
async function contextFor(env) {
  return createContext(env, fetch, await readSettings(env && env.MI_KV));
}

function logEvent(level, event, fields = {}) {
  const line = JSON.stringify({ level, event, ...fields });
  if (level === 'error') console.error(line);
  else console.log(line);
}

async function serveAsset(request, env) {
  if (!env.ASSETS || typeof env.ASSETS.fetch !== 'function') {
    return fail('NOT_FOUND', '静态资源不可用（ASSETS 未绑定）');
  }
  const response = await env.ASSETS.fetch(request);
  if (response.status === 404) {
    // SPA 兜底：非文件路径回面板首页
    const url = new URL(request.url);
    if (!url.pathname.includes('.')) {
      return env.ASSETS.fetch(new Request(new URL('/', url), request));
    }
    return fail('NOT_FOUND', `资源不存在：${url.pathname}`);
  }
  return response;
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      if (url.pathname === '/relay') {
        // 延迟加载：relay.js 依赖 Workers 专有的 cloudflare:sockets，Node 测试环境不加载它
        const { handleRelay } = await import('./relay.js');
        return await handleRelay(request, env, url);
      }
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        const ctx = await contextFor(env);
        return await handleApi(ctx, request, url);
      }
      return await serveAsset(request, env);
    } catch (err) {
      if (err instanceof AppError) return fail(err.code, err.message, err.detail);
      logEvent('error', 'unhandled_exception', { message: String((err && err.message) || err) });
      return fail('INTERNAL', '服务内部错误');
    }
  },

  async scheduled(controller, env) {
    try {
      const ctx = await contextFor(env);
      const nowMs = controller && Number.isFinite(controller.scheduledTime) ? controller.scheduledTime : ctx.now();
      const accounts = await getAccounts(ctx);
      const due = accountsDueAt(accounts, nowMs);
      const parts = beijingParts(nowMs);
      logEvent('info', 'cron_tick', {
        ts: isoNow(nowMs),
        beijing: parts.text,
        totalAccounts: accounts.length,
        dueAccounts: due.length,
      });
      // 凭据保活：passToken / Cookie 约 24 小时失效，每 12 小时滚动续期一次（只换凭据，不跑任务）
      const keepalive = await keepaliveCredentials(ctx, accounts);
      if (keepalive.length) logEvent('info', 'cron_keepalive', { ts: isoNow(nowMs), results: keepalive });
      if (!due.length) return;
      const log = await runAccounts(ctx, { trigger: 'cron', accountIds: due.map((a) => a.id) });
      logEvent('info', 'cron_run_finished', {
        runId: log.id,
        beijing: parts.text,
        summary: log.summary,
      });
    } catch (err) {
      logEvent('error', 'cron_failed', { message: String((err && err.message) || err) });
    }
  },
};
