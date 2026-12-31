// 定时调度判定。Cron 每 5 分钟轮询一次（wrangler.toml），每个账号有自己的
// 北京时间 HH:MM：到点后 180 分钟窗口内、今日未全部完成、且今日自动尝试
// 不超过 6 次（间隔至少 15 分钟）的账号才会被挑出来跑。
// 这样 Cloudflare cron 分钟级漂移/单次漏触发不会整天漏签，
// 失败（如人机校验）也不会被每 5 分钟连环重试打爆风控。

import { beijingParts } from './util.js';

export const RETRY_WINDOW_MINUTES = 180;
export const MAX_CRON_ATTEMPTS_PER_DAY = 6;
export const MIN_RETRY_GAP_MS = 15 * 60 * 1000;
// Cron 单次调用硬上限 15 分钟（Cloudflare 限制）：已跑满 12 分钟就不再开新账号，
// 剩下的账号留给下一个 tick（cron 每 5 分钟一次），避免跑到一半被掐断、进度没写回。
export const CRON_RUN_SOFT_LIMIT_MS = 12 * 60 * 1000;
const DONE_RESULTS = new Set(['success', 'already_done', 'skipped']);

export function accountSchedule(account, date = '') {
  const hour = Number.isInteger(account.hour) ? account.hour : 8;
  // 每天在所选小时内随机一个分钟执行：用账号+日期哈希，同一天内结果稳定，
  // Cron 每 5 分钟轮询不会因为随机漂移漏跑或重复跑。
  let hash = 0;
  const seed = `${account.id || account.userId || ''}:${date}`;
  for (let i = 0; i < seed.length; i += 1) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  const minute = date ? hash % 60 : (Number.isInteger(account.minute) ? account.minute : 0);
  return { hour, minute, minutesOfDay: hour * 60 + minute };
}

export function isDoneToday(account, date) {
  const last = account.lastRun;
  return Boolean(last && last.date === date && DONE_RESULTS.has(last.result));
}

/** 今日自动尝试次数（存在账号 cronAttempts 上，跨天自动归零）。 */
export function cronAttemptsToday(account, date) {
  const record = account.cronAttempts;
  if (!record || record.date !== date) return { count: 0, lastAtMs: 0 };
  return { count: Number(record.count) || 0, lastAtMs: Number(record.lastAtMs) || 0 };
}

export function accountsDueAt(accounts, nowMs) {
  const { date, minutesOfDay } = beijingParts(nowMs);
  return (accounts || []).filter((account) => {
    if (!account || account.enabled === false) return false;
    if (isDoneToday(account, date)) return false;
    const { minutesOfDay: scheduled } = accountSchedule(account, date);
    const diff = minutesOfDay - scheduled;
    if (diff < 0 || diff >= RETRY_WINDOW_MINUTES) return false;
    const attempts = cronAttemptsToday(account, date);
    if (attempts.count >= MAX_CRON_ATTEMPTS_PER_DAY) return false;
    if (attempts.lastAtMs && nowMs - attempts.lastAtMs < MIN_RETRY_GAP_MS) return false;
    return true;
  });
}
