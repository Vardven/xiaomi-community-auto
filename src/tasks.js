// 任务注册表：一个任务 = 一条声明（key / 中文名 / 是否产成长值 / 是否默认开 / 怎么跑）。
//
// 以前这些声明散在 xiaomi.js 底部 + run.js 的 if/else 里，面板又是另一套字符串匹配；
// 现在调度、执行、面板三处都只读这张表，加任务只改一个文件。
//
// 与小米社区每日任务列表的对应关系：
//   checkin     每日签到（触发极验点选 -> 需要求解服务）         +成长值
//   wxCheckin   微信小程序签到（社区每日任务里一般没有这一项）    +成长值
//   browsePost  浏览帖子超过 10 秒                              +成长值
//   carrot      拔萝卜（奖励金币，不产成长值）                   金币

import { doCheckin, doBrowsePost, doWxCheckin, doCarrotPull } from './xiaomi.js';

export const TASK_DEFS = [
  {
    key: 'checkin',
    label: '每日签到',
    growth: true,
    defaultEnabled: true,
    // 每日任务列表里叫「每日签到」，但不能把「小程序签到」误匹配进来
    match: (name) => name.includes('签到') && !name.includes('小程序'),
    run: (ctx, account, options) => {
      const tokens = (options && options.checkinTokens) || {};
      const token = tokens[account.id] || tokens['*'] || (options && options.checkinToken) || '';
      return doCheckin(ctx, account, token);
    },
  },
  {
    key: 'wxCheckin',
    label: '小程序签到',
    growth: true,
    // 小程序签到需要账号先绑定微信，没绑的账号跑了只会报错，所以默认关、按账号单独开
    defaultEnabled: false,
    match: (name) => name.includes('小程序'),
    run: (ctx, account) => doWxCheckin(ctx, account),
  },
  {
    key: 'browsePost',
    label: '浏览帖子超过10秒',
    growth: true,
    defaultEnabled: true,
    match: (name) => name.includes('浏览帖子'),
    run: (ctx, account, options) => doBrowsePost(ctx, account, options && options.browseWaitMs),
  },
  {
    key: 'carrot',
    label: '拔萝卜',
    growth: false,
    defaultEnabled: true,
    match: (name) => name.includes('萝卜'),
    run: (ctx, account) => doCarrotPull(ctx, account),
  },
];

export const TASK_KEYS = TASK_DEFS.map((t) => t.key);

export function taskDef(key) {
  return TASK_DEFS.find((t) => t.key === key) || null;
}

/** 账号实际要跑的任务：账号自己的开关优先，缺省用 defaultEnabled。 */
export function enabledTasks(account) {
  const flags = (account && account.tasks) || {};
  return TASK_DEFS.filter((def) => {
    const flag = flags[def.key];
    return flag === undefined ? def.defaultEnabled : flag !== false;
  });
}

/** 把每日任务列表里的中文名映射回任务 key（面板展示「已完成」用）。 */
export function taskKeyOfName(name) {
  const def = TASK_DEFS.find((t) => t.match(String(name || '')));
  return def ? def.key : '';
}

/** 面板用：任务清单 + 该账号是否开启。 */
export function taskCatalog(account) {
  const flags = (account && account.tasks) || {};
  return TASK_DEFS.map((def) => ({
    key: def.key,
    label: def.label,
    growth: def.growth,
    enabled: flags[def.key] === undefined ? def.defaultEnabled : flags[def.key] !== false,
  }));
}

/** 清洗面板提交的任务开关，只保留认识的 key。 */
export function normalizeTaskFlags(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const key of TASK_KEYS) {
    if (input[key] === undefined) continue;
    out[key] = input[key] !== false && input[key] !== 0 && input[key] !== 'false';
  }
  return out;
}
