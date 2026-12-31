// 任务执行编排：手动运行与 Cron 共用同一条路径。
// 单账号流程：确保社区 Cookie 有效（失效则用 passToken 换新的）-> 拉每日任务状态
// -> 只跑「已启用且未完成」的任务 -> 回读成长值 -> 写回账号 lastRun + 执行日志。

import { appendLog, getAccounts, putAccounts } from './store.js';
import { adoptCookies, exchangeCommunityCookies, fetchDailyTasks, fetchProfile } from './xiaomi.js';
import { enabledTasks } from './tasks.js';
import { CRON_RUN_SOFT_LIMIT_MS } from './schedule.js';
import { beijingParts, CREDENTIAL_RENEW_MS, isoNow, randomId, sleep } from './util.js';

/** 本次 Worker 调用的 subrequest 额度用完：不是任务本身失败，剩下的留给下次。 */
export function isBudgetError(err) {
  return Boolean(err && (err.code === 'SUBREQUEST_LIMIT' || err.code === 'E_SUBREQUEST'));
}

const DEFERRED_MESSAGE = '本次调用额度用完，留到下次自动重试';

async function ensureCookies(ctx, account) {
  const hasCookies = account.cookies && (account.cookies.miui_vip_ph || account.cookies.miui_vip_a_ph);
  if (!hasCookies) {
    adoptCookies(account, await exchangeCommunityCookies(ctx, account.userId, account.passToken, account));
    return true;
  }
  // passToken 靠滚动续期保活：实测约 24 小时失效，超过 12 小时没换过就主动换一次，失败不影响本次任务
  const refreshedAt = Date.parse(account.passTokenRefreshedAt || '') || 0;
  if (ctx.now() - refreshedAt > CREDENTIAL_RENEW_MS) {
    try {
      adoptCookies(account, await exchangeCommunityCookies(ctx, account.userId, account.passToken, account));
      return true;
    } catch (err) {
      // 不再静默吞掉：Worker 日志里留痕，便于排查凭据是否开始失效
      console.warn(`主动续期失败，沿用现有 Cookie：${String((err && err.message) || err).slice(0, 240)}`);
    }
  }
  return false;
}

/**
 * 凭据保活：passToken / 社区 Cookie 约 24 小时失效，Cron 每 5 分钟检查一次，
 * 超过 CREDENTIAL_RENEW_MS（12 小时）没续期的账号主动换一次新凭据（只换凭据，不跑任务）。
 * 停用（enabled:false）的账号也续期：暂停的是定时任务，凭据过期后重新启用还得重新扫码。
 * 返回本次尝试续期的账号结果；没有需要续期的账号时返回空数组。
 */
export async function keepaliveCredentials(ctx, accounts) {
  const now = ctx.now();
  const results = [];
  const refreshed = new Map();
  const events = [];
  for (const account of accounts) {
    if (!account.passToken || !account.userId) continue;
    const refreshedAt = Date.parse(account.passTokenRefreshedAt || '') || 0;
    if (now - refreshedAt < CREDENTIAL_RENEW_MS) continue;
    const prevRenew = account.lastRenew || null;
    try {
      adoptCookies(account, await exchangeCommunityCookies(ctx, account.userId, account.passToken, account));
      account.lastRenew = { at: isoNow(now), ok: true, error: '' };
      refreshed.set(account.id, {
        passToken: account.passToken,
        cookies: account.cookies,
        passTokenRefreshedAt: account.passTokenRefreshedAt,
        apiBase: account.apiBase,
        cUserId: account.cUserId,
        lastRenew: account.lastRenew,
      });
      results.push({ accountId: account.id, name: account.name, ok: true });
      events.push({ accountId: account.id, name: account.name, ok: true });
    } catch (err) {
      const error = String((err && err.message) || err).slice(0, 240);
      results.push({
        accountId: account.id,
        name: account.name,
        ok: false,
        error,
      });
      // 同样的失败每 5 分钟重试一次，但不重复写 KV / 日志，避免刷屏
      if (prevRenew && prevRenew.ok === false && prevRenew.error === error) continue;
      account.lastRenew = { at: isoNow(now), ok: false, error };
      refreshed.set(account.id, { lastRenew: account.lastRenew });
      events.push({ accountId: account.id, name: account.name, ok: false, error });
    }
  }
  if (refreshed.size) {
    // 借鉴 cf-workers-wbdaily 的 persistAccountToken：续期成功后重读 KV、按 id 合并写回，
    // 只覆盖凭据字段，避免整表写回把续期期间新增/修改的账号冲掉。
    const latest = await getAccounts(ctx);
    let changed = false;
    const merged = latest.map((item) => {
      const fresh = refreshed.get(item.id);
      if (!fresh) return item;
      changed = true;
      return {
        ...item,
        ...fresh,
        ...(fresh.apiBase ? { apiBase: fresh.apiBase } : {}),
        ...(fresh.cUserId ? { cUserId: fresh.cUserId } : {}),
        updatedAt: isoNow(now),
      };
    });
    if (changed) await putAccounts(ctx, merged);
  }
  if (events.length) {
    // 自动续期的结果写进 KV 日志，面板「执行记录」能看到成功/失败原因
    const okCount = events.filter((e) => e.ok).length;
    await appendLog(ctx, {
      id: randomId('renew'),
      at: isoNow(now),
      beijing: beijingParts(now).text,
      trigger: 'keepalive',
      summary: { total: events.length, success: okCount, partial: 0, failed: events.length - okCount, skipped: 0, growth: 0 },
      entries: events.map((e) => ({
        accountId: e.accountId,
        name: e.name,
        result: e.ok ? 'success' : 'failed',
        message: e.ok ? '凭据自动续期成功，有效期顺延 24 小时' : `凭据自动续期失败：${e.error}`,
        tasks: [],
      })),
    });
  }
  return results;
}

/** 跑单个账号的已启用任务，返回明细 entry（不写 KV，写回由调用方统一做）。 */
export async function runAccount(ctx, account, options = {}) {
  const startedAt = ctx.now();
  const entry = {
    accountId: account.id,
    name: account.name,
    userId: account.userId,
    tasks: [],
    growth: 0,
    result: 'failed',
    message: '',
    durationMs: 0,
  };
  try {
    if (account.credError) throw new Error(`凭据不可用：${account.credError}`);
    if (!account.passToken) throw new Error('缺少 passToken，请重新扫码登录');
    await ensureCookies(ctx, account);

    let daily;
    try {
      daily = await fetchDailyTasks(ctx, account);
    } catch (err) {
      if (!err.cookieInvalid) throw err;
      // Cookie 失效：用 passToken 换一份新的再试一次
      adoptCookies(account, await exchangeCommunityCookies(ctx, account.userId, account.passToken, account));
      daily = await fetchDailyTasks(ctx, account);
    }

    // 任务开关统一由 tasks.js 决定（账号自己的 tasks 覆盖默认值）
    const enabledDefs = enabledTasks(account);
    if (!enabledDefs.length) {
      entry.result = 'skipped';
      entry.message = '该账号未启用任何任务';
      return finish(entry, startedAt, ctx);
    }

    const today = beijingParts(ctx.now()).date;
    const prevTasks = (account.lastRun && account.lastRun.date === today && account.lastRun.tasks) || [];
    let doneCount = 0;
    const taskByKey = new Map();
    const pending = [];
    for (const def of enabledDefs) {
      // 小程序签到不在每日任务列表里，重复上报会被上游拒绝；今天已成功过就直接算完成
      if (def.key === 'wxCheckin' && (account.wxDoneDate === today || prevTasks.some((t) => t.key === 'wxCheckin' && ['done', 'already_done'].includes(t.result)))) {
        taskByKey.set(def.key, { key: def.key, label: def.label, result: 'already_done', message: '今日已完成' });
        doneCount += 1;
        continue;
      }
      const state = daily.find((task) => def.match(task.name));
      if (state && state.done) {
        taskByKey.set(def.key, { key: def.key, label: def.label, result: 'already_done', message: '今日已完成' });
        doneCount += 1;
        continue;
      }
      pending.push(def);
    }

    const runDef = async (def) => {
      try {
        const outcome = await def.run(ctx, account, options);
        const growth = Number(outcome.growth) || 0;
        entry.growth += growth;
        taskByKey.set(def.key, {
          key: def.key,
          label: def.label,
          result: 'done',
          growth,
          message: growth ? `成长值 +${growth}` : (outcome.message || '成功'),
        });
        if (def.key === 'wxCheckin') account.wxDoneDate = today;
        doneCount += 1;
      } catch (err) {
        if (isBudgetError(err)) {
          // 额度用完：当前任务标 deferred，后面的任务不再继续烧请求
          entry.deferred = true;
          taskByKey.set(def.key, { key: def.key, label: def.label, result: 'deferred', message: DEFERRED_MESSAGE });
          return;
        }
        taskByKey.set(def.key, {
          key: def.key,
          label: def.label,
          result: 'failed',
          message: String((err && err.message) || err),
          ...(err && err.captchaUrl ? { captchaUrl: err.captchaUrl } : {}),
          ...(err && err.captchaStage ? { captchaStage: err.captchaStage } : {}),
        });
      }
    };

    // 每日签到要等求解服务（一轮 30~60 秒），先把它发出去，和浏览帖子/小程序/拔萝卜并发跑：
    // 串行时浏览帖子那 12~15 秒是纯等待，并发后这段时间被求解吃掉，单账号能快 10 秒以上。
    const slow = pending.find((def) => def.key === 'checkin');
    const slowPromise = slow ? runDef(slow) : Promise.resolve();
    for (const def of pending) {
      if (def === slow) continue;
      if (entry.deferred) {
        taskByKey.set(def.key, { key: def.key, label: def.label, result: 'deferred', message: DEFERRED_MESSAGE });
        continue;
      }
      await runDef(def);
    }
    await slowPromise;

    // 明细固定按任务表顺序输出，不受并发完成先后影响
    entry.tasks = enabledDefs.map((def) => taskByKey.get(def.key)).filter(Boolean);

    // 额度已经见底时不再回读成长值（省一个请求，也避免把 deferred 覆盖成 failed）
    if (!entry.deferred && (typeof ctx.subrequestLeft !== 'function' || ctx.subrequestLeft() >= 2)) {
      const profile = await fetchProfile(ctx, account);
      if (Object.keys(profile).length) {
        account.profile = { ...(account.profile || {}), ...profile };
        entry.point = profile.point ?? null;
        entry.nickName = profile.nickName || '';
      }
    }

    if (entry.deferred) {
      entry.result = doneCount > 0 ? 'partial' : 'failed';
      entry.message = `本次调用额度用完，已完成 ${doneCount}/${enabledDefs.length}，其余留到下次自动重试`;
    } else if (doneCount === enabledDefs.length) {
      entry.result = entry.tasks.some((task) => task.result === 'done') ? 'success' : 'already_done';
      entry.message = entry.growth ? `全部完成，成长值 +${entry.growth}` : '全部任务今日已完成';
    } else if (doneCount > 0) {
      entry.result = 'partial';
      entry.message = `完成 ${doneCount}/${enabledDefs.length}，其余见明细`;
    } else {
      entry.result = 'failed';
      entry.message = entry.tasks.map((task) => `${task.label}：${task.message}`).join('；') || '执行失败';
    }
  } catch (err) {
    entry.result = 'failed';
    if (isBudgetError(err)) {
      entry.deferred = true;
      entry.message = DEFERRED_MESSAGE;
    } else {
      entry.message = String((err && err.message) || err);
    }
  }
  return finish(entry, startedAt, ctx);
}

function finish(entry, startedAt, ctx) {
  entry.durationMs = Math.max(0, ctx.now() - startedAt);
  entry.at = isoNow(ctx.now());
  entry.beijingDate = beijingParts(ctx.now()).date;
  return entry;
}

/**
 * 跑一批账号并统一写回（accounts 一次写 + 日志一次写）。
 * trigger: 'manual' | 'cron' | 'single'
 */
export async function runAccounts(ctx, { trigger = 'manual', accountIds = null, options = {} } = {}) {
  const accounts = await getAccounts(ctx);
  const targets = accounts.filter((account) => {
    if (accountIds) return accountIds.includes(account.id);
    return account.enabled !== false;
  });
  const entries = [];
  const loopStartedAt = Date.now();
  for (let i = 0; i < targets.length; i += 1) {
    const account = targets[i];
    // Cron 单次调用最多 15 分钟：快到点就不再开新账号，剩下的留给下一个 tick（每 5 分钟一次）。
    if (trigger === 'cron' && i > 0 && Date.now() - loopStartedAt > CRON_RUN_SOFT_LIMIT_MS) break;
    if (trigger === 'cron') {
      const { date } = beijingParts(ctx.now());
      const prev = account.cronAttempts && account.cronAttempts.date === date
        ? account.cronAttempts
        : { date, count: 0, lastAtMs: 0 };
      account.cronAttempts = { date, count: (Number(prev.count) || 0) + 1, lastAtMs: ctx.now() };
    }
    const entry = await runAccount(ctx, account, options);
    entries.push(entry);
    account.lastRun = {
      date: entry.beijingDate,
      at: entry.at,
      trigger,
      result: entry.result,
      message: entry.message,
      growth: entry.growth,
      ...(entry.deferred ? { deferred: true } : {}),
      tasks: entry.tasks,
    };
    account.updatedAt = isoNow(ctx.now());
    // 每个账号跑完就写回：cron 被 15 分钟上限掐断时，已跑完的账号（含 cronAttempts）不会白跑
    await putAccounts(ctx, accounts);
    // 额度用完：后面的账号这次不跑了，下次 tick 再接着来
    if (entry.deferred) break;
    // 多账号之间留一点间隔，避免同一秒扎堆打上游（签到求解本来就要排队，间隔不用太长）
    if (i < targets.length - 1 && options.accountGapMs !== 0) {
      await sleep(options.accountGapMs ?? (600 + Math.floor(Math.random() * 800)));
    }
  }
  const summary = {
    total: entries.length,
    success: entries.filter((e) => e.result === 'success' || e.result === 'already_done').length,
    partial: entries.filter((e) => e.result === 'partial').length,
    failed: entries.filter((e) => e.result === 'failed').length,
    skipped: entries.filter((e) => e.result === 'skipped').length,
    deferred: entries.filter((e) => e.deferred).length,
    growth: entries.reduce((sum, e) => sum + (e.growth || 0), 0),
  };
  const logEntry = {
    id: randomId('run'),
    at: isoNow(ctx.now()),
    beijing: beijingParts(ctx.now()).text,
    trigger,
    summary,
    entries,
  };
  if (targets.length) await appendLog(ctx, logEntry);
  return logEntry;
}
