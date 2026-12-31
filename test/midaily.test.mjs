import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { hashPassword, verifyPassword } from '../src/auth.js';
import { handleApi } from '../src/api.js';
import { runAccounts, keepaliveCredentials, runAccount, isBudgetError } from '../src/run.js';
import { accountsDueAt } from '../src/schedule.js';
import worker from '../src/index.js';
import { describeSettings, normalizeSettings, readSettings, settingsToEnv } from '../src/settings.js';
import { appendLog, createContext, getAccounts, getLogs, putAccounts } from '../src/store.js';
import { AppError, beijingParts, CREDENTIAL_RENEW_MS, CREDENTIAL_TTL_MS, fail, parseTime } from '../src/util.js';
import {
  adoptCookies, buildVerifyPayload, exchangeCommunityCookies, fetchCheckinToken, fetchDailyTasks, fetchProfile, rsaPkcs1Encrypt,
} from '../src/xiaomi.js';
import {
  captchaConfig, solveGeetest, solveRecaptchaEnterprise, solveXiaomiCheckinToken,
} from '../src/captcha.js';

function memKv() {
  const map = new Map();
  return {
    map,
    async get(key) { return map.has(key) ? map.get(key) : null; },
    async put(key, value) { map.set(key, value); },
    async delete(key) { map.delete(key); },
  };
}

function jsonResponse(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status || 200,
    headers: { 'content-type': 'application/json', ...(init.headers || {}) },
  });
}

test('北京时间换算与时间解析', () => {
  // 2026-12-16T00:30:00Z = 北京时间 08:30
  const parts = beijingParts(Date.UTC(2026, 11, 16, 0, 30));
  assert.equal(parts.date, '2026-12-16');
  assert.equal(parts.hour, 8);
  assert.equal(parts.minute, 30);
  assert.deepEqual(parseTime('8:05'), { hour: 8, minute: 5 });
  assert.equal(parseTime('24:00'), null);
  assert.equal(parseTime('abc'), null);
});

test('调度：到点窗口、今日完成、重试上限与间隔', () => {
  const base = { id: 'a', enabled: true, hour: 8, minute: 0 };
  const at = (h, m) => Date.UTC(2026, 11, 16, h - 8, m); // 北京时间 h:m
  assert.equal(accountsDueAt([base], at(7, 59)).length, 0);
  // 时段内随机分钟：8 点时段内到随机点后 due，12:00 前仍在重试窗口，12:00 后不再 due
  const dueInWindow = [0, 15, 30, 45, 59].some((m) => accountsDueAt([base], at(8, m)).length === 1);
  assert.equal(dueInWindow, true);
  assert.equal(accountsDueAt([base], at(8, 59)).length, 1);
  assert.equal(accountsDueAt([base], at(12, 0)).length, 0);
  const done = { ...base, lastRun: { date: '2026-12-16', result: 'success' } };
  assert.equal(accountsDueAt([done], at(8, 10)).length, 0);
  const maxed = { ...base, cronAttempts: { date: '2026-12-16', count: 6, lastAtMs: 0 } };
  assert.equal(accountsDueAt([maxed], at(8, 10)).length, 0);
  const recent = { ...base, cronAttempts: { date: '2026-12-16', count: 1, lastAtMs: at(8, 5) } };
  assert.equal(accountsDueAt([recent], at(8, 10)).length, 0);
  assert.equal(accountsDueAt([recent], at(8, 59)).length, 1);
  assert.equal(accountsDueAt([{ ...base, enabled: false }], at(8, 10)).length, 0);
});

test('管理员密码哈希与校验', async () => {
  const record = await hashPassword('correct horse', 1000);
  assert.equal(await verifyPassword('correct horse', record), true);
  assert.equal(await verifyPassword('wrong', record), false);
});

test('DATA_KEY 加密存储：KV 里无明文，读回一致', async () => {
  const kv = memKv();
  const ctx = createContext({ MI_KV: kv, DATA_KEY: 'test-key' });
  await putAccounts(ctx, [{
    id: 'acc_1', name: '测试', userId: '12345', passToken: 'SECRET_TOKEN',
    cookies: { miui_vip_ph: 'PH_VALUE', cUserId: 'c123' },
  }]);
  const raw = kv.map.get('accounts');
  assert.ok(!raw.includes('SECRET_TOKEN'), 'KV 不应含明文 passToken');
  assert.ok(!raw.includes('PH_VALUE'), 'KV 不应含明文 Cookie');
  const [account] = await getAccounts(ctx);
  assert.equal(account.passToken, 'SECRET_TOKEN');
  assert.equal(account.cookies.miui_vip_ph, 'PH_VALUE');

  // 换了 DATA_KEY 解不开时标记 credError 而不是抛错拖垮列表
  const ctx2 = createContext({ MI_KV: kv, DATA_KEY: 'other-key' });
  const [broken] = await getAccounts(ctx2);
  assert.ok(broken.credError);
  assert.equal(broken.passToken, '');
});

test('签到校验 payload 格式与 RSA 加密长度', () => {
  const payload = JSON.parse(buildVerifyPayload(1700000000000));
  assert.equal(payload.type, 1);
  assert.equal(payload.endTs, 1700000000000);
  assert.ok(payload.startTs < payload.endTs);
  assert.equal(payload.uid, '');
  assert.equal(payload.scene, 'GROW_UP_CHECKIN');
  assert.deepEqual(payload.env.p33, []);
  const cipher = rsaPkcs1Encrypt(new TextEncoder().encode('aGVsbG8='));
  assert.equal(cipher.length, 256);
});

/** 模拟小米上游：任务列表、签到校验、签到、浏览、资料。 */
function mockXiaomiFetch(state) {
  return async (url, init = {}) => {
    const u = String(url);
    state.calls.push(u);
    if (u.includes('getCheckinPageCakeList')) {
      return jsonResponse({
        status: 200, message: 'success',
        data: [{
          head: { title: '每日任务' },
          data: [
            { title: '每日签到', desc: '签到奖励随机', showType: state.checkinDone ? 0 : 1 },
            { title: '浏览帖子超过10秒', desc: '每次成长值+1', showType: state.browseDone ? 0 : 1 },
            { title: '拔萝卜', desc: '金币奖励', showType: state.carrotDone ? 0 : 1 },
          ],
        }],
      });
    }
    if (u.includes('verify.sec.xiaomi.com')) {
      return jsonResponse({ code: 0, data: { result: true, token: 'verify-token' } });
    }
    if (u.includes('checkinV2')) {
      state.checkinDone = true;
      return jsonResponse({ status: 200, message: 'success', entity: { score: 5 } });
    }
    if (u.includes('addCommunityGrowUpPointByActionV2')) {
      const form = init.body;
      assert.equal(form.get('action'), 'BROWSE_POST_10S');
      state.browseDone = true;
      return jsonResponse({ status: 200, message: 'success', entity: 1 });
    }
    if (u.includes('guesslike')) {
      return jsonResponse({ status: 200, message: 'success', entity: { records: [{ id: 123 }] } });
    }
    if (u.includes('/post/v2/detail') || u.includes('/post/detail/view/cnt')) {
      return jsonResponse({ status: 200, message: 'success', entity: { id: 123 } });
    }
    if (u.includes('/api/carrot/pull')) {
      state.carrotDone = true;
      return jsonResponse({ status: 200, message: 'success', entity: { awardCoinCount: 3, header: { moneyCount: 100 } } });
    }
    if (u.includes('mineInfo')) {
      return jsonResponse({
        status: 200, message: 'success',
        entity: { userInfo: { userId: '12345', miNikeName: '测试昵称', vipInfo: { growPointInfo: { points: 999 } } } },
      });
    }
    throw new Error(`未模拟的上游请求：${u}`);
  };
}

test('单账号执行：每日签到+浏览+拔萝卜全部完成并写回', async () => {
  const kv = memKv();
  const state = { calls: [], checkinDone: false, browseDone: false };
  const ctx = createContext({ MI_KV: kv }, mockXiaomiFetch(state));
  await putAccounts(ctx, [{
    id: 'acc_1', name: '测试', userId: '12345', passToken: 'pt',
    cookies: { miui_vip_ph: 'ph', cUserId: 'c123' },
    enabled: true, hour: 8, minute: 0, tasks: { checkin: true, browsePost: true },
  }]);
  const log = await runAccounts(ctx, { trigger: 'single', accountIds: ['acc_1'], options: { browseWaitMs: 0 } });
  assert.equal(log.summary.success, 1);
  assert.equal(log.summary.growth, 6);
  const [account] = await getAccounts(ctx);
  assert.equal(account.lastRun.result, 'success');
  assert.equal(account.profile.point, 999);
  assert.equal(account.profile.nickName, '测试昵称');

  // 第二次跑：任务都已完成，应为 already_done 且不再调用签到/浏览接口
  state.calls = [];
  const log2 = await runAccounts(ctx, { trigger: 'single', accountIds: ['acc_1'], options: { browseWaitMs: 0 } });
  assert.equal(log2.entries[0].result, 'already_done');
  assert.ok(!state.calls.some((u) => u.includes('checkinV2')));
  assert.ok(!state.calls.some((u) => u.includes('addCommunityGrowUpPoint')));
});

test('并发：每日签到等求解时，浏览帖子/拔萝卜已经跑完（不再串行干等 12~15 秒）', async () => {
  const kv = memKv();
  const state = { calls: [], checkinDone: false, browseDone: false, carrotDone: false };
  const base = mockXiaomiFetch(state);
  let releaseCheckin;
  const gate = new Promise((resolve) => { releaseCheckin = resolve; });
  const ctx = createContext({ MI_KV: kv }, async (url, init = {}) => {
    if (String(url).includes('checkinV2')) await gate; // 模拟求解服务要等 30~60 秒
    return base(url, init);
  });
  await putAccounts(ctx, [{
    id: 'acc_conc', name: '并发', userId: '12345', passToken: 'pt',
    cookies: { miui_vip_ph: 'ph', cUserId: 'c123' },
    enabled: true, hour: 8, minute: 0, tasks: { checkin: true, browsePost: true },
  }]);
  const account = (await getAccounts(ctx))[0];
  const pending = runAccount(ctx, account, { browseWaitMs: 0 });
  // 签到还卡在求解上时，浏览帖子与拔萝卜应该已经跑完
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(state.browseDone, true, '签到等待期间浏览帖子应已上报');
  assert.equal(state.carrotDone, true, '签到等待期间拔萝卜应已上报');
  releaseCheckin();
  const entry = await pending;
  assert.equal(entry.result, 'success');
  assert.deepEqual(entry.tasks.map((t) => t.key), ['checkin', 'browsePost', 'carrot'], '明细仍按任务表顺序输出');
});

test('面板 API：初始化 -> 登录 -> 扫码添加账号（模拟小米）', async () => {
  const kv = memKv();
  const upstream = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('longPolling/loginUrl')) {
      return new Response('&&&START&&&' + JSON.stringify({
        qr: 'https://account.xiaomi.com/pass/qr/login?ticket=x',
        loginUrl: 'https://account.xiaomi.com/longPolling/login?ticket=x',
        lp: 'https://lp.example/lp/s?k=x',
        timeout: 300, code: 0,
      }), { status: 200 });
    }
    if (u.includes('lp.example')) {
      return new Response('&&&START&&&' + JSON.stringify({
        code: 0, userId: 12345, passToken: 'pt-secret', ssecurity: 'ss',
      }), { status: 200 });
    }
    if (u.includes('/page/login')) {
      return new Response('', {
        status: 302,
        headers: {
          location: 'https://api-alpha.vip.miui.com/sts?sign=x',
          'set-cookie': 'miui_vip_ph=ph-value; Path=/',
        },
      });
    }
    if (u.includes('/sts')) {
      return new Response('', {
        status: 302,
        headers: {
          location: 'https://web.vip.miui.com/page/info/mio/mio/checkIn',
          'set-cookie': 'cUserId=c123; Path=/',
        },
      });
    }
    if (u.includes('guesslike')) {
      return jsonResponse({ status: 200, message: 'success', entity: { records: [{ id: 123 }] } });
    }
    if (u.includes('/post/v2/detail') || u.includes('/post/detail/view/cnt')) {
      return jsonResponse({ status: 200, message: 'success', entity: { id: 123 } });
    }
    if (u.includes('getCheckinPageCakeList')) {
      return jsonResponse({ status: 200, message: 'success', entity: [{ head: { title: '每日任务' }, data: [] }] });
    }
    if (u.includes('/api/carrot/pull')) {
      state.carrotDone = true;
      return jsonResponse({ status: 200, message: 'success', entity: { awardCoinCount: 3, header: { moneyCount: 100 } } });
    }
    if (u.includes('mineInfo')) {
      return jsonResponse({
        status: 200, message: 'success',
        entity: { userInfo: { userId: '12345', miNikeName: '扫码昵称', vipInfo: { growPointInfo: { points: 42 } } } },
      });
    }
    throw new Error(`未模拟的上游请求：${u}`);
  };
  const ctx = createContext({ MI_KV: kv, SETUP_TOKEN: 'setup-secret', PBKDF2_ITERATIONS: '1000' }, upstream);
  const call = async (method, path, body, cookie) => {
    const request = new Request(`https://panel.example${path}`, {
      method,
      headers: {
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(cookie ? { cookie } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    let response;
    try {
      response = await handleApi(ctx, request, new URL(request.url));
    } catch (err) {
      // 与 src/index.js 相同的异常出口
      response = err instanceof AppError ? fail(err.code, err.message) : fail('INTERNAL', 'x');
    }
    return { status: response.status, data: await response.json(), cookie: response.headers.get('set-cookie') };
  };

  // 未初始化时账号接口不可用
  let res = await call('GET', '/api/accounts');
  assert.equal(res.data.ok, false);

  // 部署令牌错误拒绝初始化
  res = await call('POST', '/api/setup', { password: 'password123', setupToken: 'wrong' });
  assert.equal(res.data.ok, false);

  res = await call('POST', '/api/setup', { password: 'password123', setupToken: 'setup-secret' });
  assert.equal(res.data.ok, true);
  const cookie = res.cookie.split(';')[0];

  res = await call('POST', '/api/qr/start', { time: '09:30' }, cookie);
  assert.equal(res.data.ok, true);
  const sessionId = res.data.data.sessionId;

  res = await call('POST', '/api/qr/poll', { sessionId }, cookie);
  assert.equal(res.data.ok, true);
  assert.equal(res.data.data.state, 'success');
  assert.equal(res.data.data.account.name, '扫码昵称');
  assert.equal(res.data.data.account.time, '09:30');
  assert.ok(!JSON.stringify(res.data).includes('pt-secret'), '接口不应下发 passToken');

  res = await call('GET', '/api/accounts', null, cookie);
  assert.equal(res.data.data.accounts.length, 1);
  assert.equal(res.data.data.accounts[0].profile.point, 42);

  // 改时间即时保存
  const id = res.data.data.accounts[0].id;
  res = await call('PATCH', `/api/accounts/${id}`, { time: '07:15' }, cookie);
  assert.equal(res.data.data.account.time, '07:15');
});

test('极验打码：默认延迟 2~3 秒', () => {
  const config = captchaConfig({ env: {} });
  assert.equal(config.provider, '2captcha');
  assert.equal(config.delayMinMs, 2000);
  assert.equal(config.delayMaxMs, 3000);
});

test('打码平台：默认 api.2captcha.com，旧 2captcha.com 配置自动归一', () => {
  assert.equal(captchaConfig({ env: {} }).apiBase, 'https://api.2captcha.com');
  assert.equal(captchaConfig({ env: { CAPTCHA_API_BASE: 'https://2captcha.com/' } }).apiBase, 'https://api.2captcha.com');
  assert.equal(captchaConfig({ env: { CAPTCHA_API_BASE: 'https://www.2captcha.com/' } }).apiBase, 'https://api.2captcha.com');
  assert.equal(captchaConfig({ env: { CAPTCHA_API_BASE: 'https://solver.example/' } }).apiBase, 'https://solver.example');
});

test('打码平台：api.2captcha.com 被 403/1003 拦截时回退到 2captcha.com', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u === 'https://api.2captcha.com/createTask') {
      return new Response('error code: 1003', { status: 403, headers: { 'content-type': 'text/plain' } });
    }
    if (u === 'https://2captcha.com/createTask') return jsonResponse({ errorId: 0, taskId: 'task-fb' });
    if (u === 'https://2captcha.com/getTaskResult') {
      return jsonResponse({ errorId: 0, status: 'ready', solution: { gRecaptchaResponse: 'token-fb' } });
    }
    throw new Error(`未模拟的请求：${u}`);
  };
  const ctx = createContext({
    MI_KV: memKv(),
    CAPTCHA_API_KEY: 'key-fb',
    CAPTCHA_POLL_INTERVAL_MS: '100',
    CAPTCHA_DELAY_MIN_MS: '0',
    CAPTCHA_DELAY_MAX_MS: '0',
  }, fetchImpl);
  const token = await solveRecaptchaEnterprise(ctx, {
    siteKey: 'site-fb',
    pageUrl: 'https://verify.sec.xiaomi.com/page',
    userAgent: 'UA-FB',
  });
  assert.equal(token, 'token-fb');
  assert.deepEqual(calls, [
    'https://api.2captcha.com/createTask',
    'https://2captcha.com/createTask',
    'https://2captcha.com/getTaskResult',
  ]);
});

test('极验打码：2Captcha createTask、轮询并解析 validate/seccode', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, init });
    if (u === 'https://2captcha.example/createTask') {
      const body = JSON.parse(String(init.body || '{}'));
      assert.equal(body.clientKey, 'key-1');
      assert.equal(body.task.type, 'GeeTestTaskProxyless');
      assert.equal(body.task.websiteURL, 'https://verify.sec.xiaomi.com/page?c=gt-1&l=ch-1');
      assert.equal(body.task.gt, 'gt-1');
      assert.equal(body.task.challenge, 'ch-1');
      assert.equal(body.task.userAgent, 'UA-TEST');
      return jsonResponse({ errorId: 0, taskId: 'task-1' });
    }
    if (u === 'https://2captcha.example/getTaskResult') {
      const body = JSON.parse(String(init.body || '{}'));
      assert.equal(body.clientKey, 'key-1');
      assert.equal(body.taskId, 'task-1');
      return jsonResponse({
        errorId: 0,
        status: 'ready',
        solution: { challenge: 'ch-1', validate: 'val-1', seccode: 'val-1|jordan' },
      });
    }
    throw new Error(`未模拟的请求：${u}`);
  };
  const ctx = createContext({
    MI_KV: memKv(),
    CAPTCHA_API_KEY: 'key-1',
    CAPTCHA_API_BASE: 'https://2captcha.example',
    CAPTCHA_POLL_INTERVAL_MS: '100',
    CAPTCHA_DELAY_MIN_MS: '0',
    CAPTCHA_DELAY_MAX_MS: '0',
  }, fetchImpl);
  const solution = await solveGeetest(ctx, {
    gt: 'gt-1',
    challenge: 'ch-1',
    pageUrl: 'https://verify.sec.xiaomi.com/page?c=gt-1&l=ch-1',
    userAgent: 'UA-TEST',
  });
  assert.deepEqual(solution, { challenge: 'ch-1', validate: 'val-1', seccode: 'val-1|jordan' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].init.headers.accept, 'application/json');
  assert.match(calls[0].init.headers['user-agent'], /Chrome/);
});

test('reCAPTCHA Enterprise：2Captcha 解析 gRecaptchaResponse', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push(u);
    if (u === 'https://2captcha.example/createTask') {
      const body = JSON.parse(String(init.body || '{}'));
      assert.equal(body.clientKey, 'key-2');
      assert.equal(body.task.type, 'RecaptchaV2EnterpriseTaskProxyless');
      assert.equal(body.task.websiteURL, 'https://static-verify.sec.xiaomi.com/v2/html/check.html?t=4&k=k-2&e=enc-2');
      assert.equal(body.task.websiteKey, 'site-key-2');
      assert.equal(body.task.isInvisible, true);
      assert.equal(body.task.action, 'checkin');
      return jsonResponse({ errorId: 0, taskId: 'task-r2' });
    }
    if (u === 'https://2captcha.example/getTaskResult') {
      const body = JSON.parse(String(init.body || '{}'));
      assert.equal(body.clientKey, 'key-2');
      assert.equal(body.taskId, 'task-r2');
      return jsonResponse({
        errorId: 0,
        status: 'ready',
        solution: { gRecaptchaResponse: 'recap-token-2' },
      });
    }
    throw new Error(`未模拟的请求：${u}`);
  };
  const ctx = createContext({
    MI_KV: memKv(),
    CAPTCHA_API_KEY: 'key-2',
    CAPTCHA_API_BASE: 'https://2captcha.example',
    CAPTCHA_POLL_INTERVAL_MS: '100',
    CAPTCHA_DELAY_MIN_MS: '0',
    CAPTCHA_DELAY_MAX_MS: '0',
  }, fetchImpl);
  const token = await solveRecaptchaEnterprise(ctx, {
    siteKey: 'site-key-2',
    pageUrl: 'https://static-verify.sec.xiaomi.com/v2/html/check.html?t=4&k=k-2&e=enc-2',
    userAgent: 'UA-TEST',
    invisible: true,
    action: 'checkin',
  });
  assert.equal(token, 'recap-token-2');
  assert.equal(calls.length, 2);
});

test('极验打码：selfhosted 自建服务（点选返回刷新后的 challenge）', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, init });
    if (u === 'http://solver.example:8880/solve') {
      assert.equal(init.method, 'POST');
      assert.equal(init.headers['x-auth-token'], 'solver-token');
      const body = JSON.parse(String(init.body || '{}'));
      assert.equal(body.gt, 'gt-9');
      assert.equal(body.challenge, 'ch-9');
      assert.equal(body.pageUrl, 'https://verify.sec.xiaomi.com/page?c=gt-9&l=ch-9');
      return jsonResponse({
        success: true,
        type: 'click',
        challenge: 'ch-9',
        validate: 'val-9',
        seccode: 'val-9|jordan',
      });
    }
    throw new Error(`未模拟的请求：${u}`);
  };
  const ctx = createContext({
    MI_KV: memKv(),
    CAPTCHA_PROVIDER: 'selfhosted',
    CAPTCHA_API_KEY: 'solver-token',
    CAPTCHA_API_BASE: 'http://solver.example:8880',
    CAPTCHA_DELAY_MIN_MS: '0',
    CAPTCHA_DELAY_MAX_MS: '0',
  }, fetchImpl);
  const solution = await solveGeetest(ctx, {
    gt: 'gt-9',
    challenge: 'ch-9',
    pageUrl: 'https://verify.sec.xiaomi.com/page?c=gt-9&l=ch-9',
    userAgent: 'UA-TEST',
  });
  assert.deepEqual(solution, { challenge: 'ch-9', validate: 'val-9', seccode: 'val-9|jordan' });
  assert.equal(calls.length, 1);
});

test('极验打码：selfhosted 服务报错时明确失败', async () => {
  const fetchImpl = async () => jsonResponse({ success: false, error: 'click solve failed' });
  const ctx = createContext({
    MI_KV: memKv(),
    CAPTCHA_PROVIDER: 'selfhosted',
    CAPTCHA_API_KEY: 'solver-token',
    CAPTCHA_API_BASE: 'http://solver.example:8880',
    CAPTCHA_DELAY_MIN_MS: '0',
    CAPTCHA_DELAY_MAX_MS: '0',
  }, fetchImpl);
  await assert.rejects(
    () => solveGeetest(ctx, { gt: 'gt-9', challenge: 'ch-9', pageUrl: 'https://verify.sec.xiaomi.com/page', userAgent: 'UA-TEST' }),
    /自建打码服务失败：click solve failed/,
  );
});


// ---- v1 协议假求解端（POST /v1/jobs -> GET /v1/jobs/{id}）----
function v1Solver({ token = 'relay-token', egress = '1.2.3.4:2000', fail = null, onJob = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const parsed = new URL(u);
    calls.push({ url: u, path: parsed.pathname, query: Object.fromEntries(parsed.searchParams), init });
    if (parsed.pathname === '/v1/jobs' && init.method === 'POST') {
      if (onJob) onJob(JSON.parse(String(init.body || '{}')), init);
      return jsonResponse({ ok: true, data: { job: { id: 'job_test1', type: 'xiaomi.checkin-token', state: 'queued' }, reused: false } });
    }
    if (parsed.pathname === '/v1/jobs/job_test1') {
      if (fail) return jsonResponse({ ok: true, data: { job: { id: 'job_test1', state: 'failed', error: fail } } });
      return jsonResponse({ ok: true, data: { job: { id: 'job_test1', state: 'done', result: { token, egress, elapsedMs: 1234 } } } });
    }
    throw new Error(`未模拟的请求：${u}`);
  };
  return { calls, fetchImpl };
}

test('小米签到中继：selfhosted 走 /v1 作业协议拿 token', async () => {
  const { calls, fetchImpl } = v1Solver({
    token: 'relay-token-1',
    onJob: (body, init) => {
      assert.equal(init.headers['x-auth-token'], 'solver-token');
      assert.equal(body.type, 'xiaomi.checkin-token');
      assert.equal(body.params.k, '3dc42a135a8d45118034d1ab68213073');
      assert.equal(body.params.locale, 'zh_CN');
      assert.equal(body.params.timeoutMs, 120000);
    },
  });
  const ctx = createContext({
    MI_KV: memKv(),
    CAPTCHA_PROVIDER: 'selfhosted',
    CAPTCHA_API_KEY: 'solver-token',
    CAPTCHA_API_BASE: 'http://solver.example:8880',
    SOLVER_POLL_INTERVAL_MS: '10',
  }, fetchImpl);
  const token = await solveXiaomiCheckinToken(ctx, {});
  assert.equal(token, 'relay-token-1');
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.endsWith('/v1/jobs'));
  // 第二次查询带长轮询参数，一次最多挂 25 秒，整个求解只要 2 个 subrequest
  assert.equal(calls[1].query.wait, '25');
});

test('签到 token：selfhosted 直接走自建中继，不再直连小米 data/verify', async () => {
  const { calls, fetchImpl } = v1Solver({
    token: 'relay-token-2',
    onJob: (body) => { assert.equal(body.params.timeoutMs, 75000); },
  });
  const ctx = createContext({
    MI_KV: memKv(),
    CAPTCHA_PROVIDER: 'selfhosted',
    CAPTCHA_API_KEY: 'solver-token',
    CAPTCHA_API_BASE: 'http://solver.example:8880',
    CHECKIN_SOLVER_TIMEOUT_MS: '85000',
    SOLVER_POLL_INTERVAL_MS: '10',
  }, fetchImpl);
  const token = await fetchCheckinToken(ctx);
  assert.equal(token, 'relay-token-2');
  assert.deepEqual(calls.map((c) => c.path), [
    '/v1/jobs',
    '/v1/jobs/job_test1',
  ]);
});

test('签到 token：自建中继失败时明确报错并保留出口尝试明细', async () => {
  const { fetchImpl } = v1Solver({
    fail: {
      code: 'E_EGRESS_FAIL',
      message: 'all proxies failed',
      detail: { tried: [{ egress: '1.2.3.4:2000', error: '未等到小米 verify 响应' }] },
    },
  });
  const ctx = createContext({
    MI_KV: memKv(),
    CAPTCHA_PROVIDER: 'selfhosted',
    CAPTCHA_API_KEY: 'solver-token',
    CAPTCHA_API_BASE: 'http://solver.example:8880',
    SOLVER_POLL_INTERVAL_MS: '10',
  }, fetchImpl);
  await assert.rejects(
    () => fetchCheckinToken(ctx),
    (err) => {
      assert.equal(err instanceof AppError, true);
      assert.equal(err.captcha, true);
      assert.match(err.message, /获取签到校验 token 失败/);
      assert.match(err.message, /all proxies failed/);
      assert.match(err.message, /1\.2\.3\.4:2000/);
      return true;
    },
  );
});

test('签到 token：t=7 图标点选 -> 2Captcha GeeTest -> JSONP verify 换 token', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('/captcha/v2/data')) {
      return jsonResponse({
        code: 0,
        data: {
          result: false,
          url: 'https://static-verify.sec.xiaomi.com/v2/html/check.html?t=7&k=3dc42a135a8d45118034d1ab68213073&e=enc-2&c=gt-2&l=ch-2&locale=zh_CN',
        },
      });
    }
    if (u === 'https://2captcha.example/createTask') return jsonResponse({ errorId: 0, taskId: 'task-2' });
    if (u === 'https://2captcha.example/getTaskResult') {
      return jsonResponse({
        errorId: 0,
        status: 'ready',
        solution: { challenge: 'ch-2', validate: 'val-2', seccode: 'val-2|jordan' },
      });
    }
    if (u.includes('/captcha/v2/gt/dk/verify')) {
      const params = new URL(u).searchParams;
      assert.equal(params.get('k'), '3dc42a135a8d45118034d1ab68213073');
      assert.equal(params.get('locale'), 'zh_CN');
      assert.equal(params.get('e'), 'enc-2');
      assert.equal(params.get('challenge'), 'ch-2');
      assert.equal(params.get('seccode'), 'val-2|jordan');
      assert.match(params.get('callback') || '', /^miVerify_/);
      return new Response('miVerify_123({"code":0,"data":{"result":true,"token":"final-token-2"}})', {
        headers: { 'content-type': 'application/javascript' },
      });
    }
    throw new Error(`未模拟的请求：${u}`);
  };
  const ctx = createContext({
    MI_KV: memKv(),
    CAPTCHA_API_KEY: 'key-2',
    CAPTCHA_API_BASE: 'https://2captcha.example',
    CAPTCHA_POLL_INTERVAL_MS: '100',
    CAPTCHA_DELAY_MIN_MS: '0',
    CAPTCHA_DELAY_MAX_MS: '0',
  }, fetchImpl);
  const token = await fetchCheckinToken(ctx);
  assert.equal(token, 'final-token-2');
  assert.ok(calls.some((u) => u.includes('/captcha/v2/data')));
  assert.ok(calls.some((u) => u.includes('/gt/dk/verify')));
});

test('签到 token：t=4 reCAPTCHA Enterprise -> JSONP verify 换 token', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('/captcha/v2/data')) {
      return jsonResponse({
        code: 0,
        data: {
          result: false,
          url: 'https://static-verify.sec.xiaomi.com/v2/html/check.html?t=4&k=3dc42a135a8d45118034d1ab68213073&e=enc-4&locale=zh_CN',
        },
      });
    }
    if (u === 'https://2captcha.example/createTask') {
      const body = JSON.parse(String(init.body || '{}'));
      assert.equal(body.task.type, 'RecaptchaV2EnterpriseTaskProxyless');
      assert.equal(body.task.websiteKey, '6LeBM0ocAAAAAEwYcFUjtxpVbs-0rnbSVXBBXmh4');
      assert.equal(body.task.isInvisible, false);
      return jsonResponse({ errorId: 0, taskId: 'task-4' });
    }
    if (u === 'https://2captcha.example/getTaskResult') {
      return jsonResponse({
        errorId: 0,
        status: 'ready',
        solution: { gRecaptchaResponse: 'recap-4' },
      });
    }
    if (u.includes('/captcha/v2/recaptcha/verify')) {
      const params = new URL(u).searchParams;
      assert.equal(params.get('k'), '3dc42a135a8d45118034d1ab68213073');
      assert.equal(params.get('locale'), 'zh_CN');
      assert.equal(params.get('e'), 'enc-4');
      assert.equal(params.get('g'), 'recap-4');
      assert.equal(params.get('type'), '4');
      assert.match(params.get('callback') || '', /^miVerify_/);
      return new Response('miVerify_456({"code":0,"data":{"result":true,"token":"final-token-4"}})', {
        headers: { 'content-type': 'application/javascript' },
      });
    }
    throw new Error(`未模拟的请求：${u}`);
  };
  const ctx = createContext({
    MI_KV: memKv(),
    CAPTCHA_API_KEY: 'key-4',
    CAPTCHA_API_BASE: 'https://2captcha.example',
    CAPTCHA_POLL_INTERVAL_MS: '100',
    CAPTCHA_DELAY_MIN_MS: '0',
    CAPTCHA_DELAY_MAX_MS: '0',
  }, fetchImpl);
  const token = await fetchCheckinToken(ctx);
  assert.equal(token, 'final-token-4');
  assert.ok(calls.some((u) => u.includes('/recaptcha/verify')));
});

test('每日签到：verify 请求携带账号 Cookie 与 uid，服务端信任时直接返回 token', async () => {
  let seen = null;
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/captcha/v2/data')) {
      seen = init;
      return jsonResponse({ code: 0, data: { result: true, token: 'trusted-token' } });
    }
    throw new Error(`未模拟的请求：${u}`);
  };
  const ctx = createContext({ MI_KV: memKv(), CHECKIN_VERIFY_COOKIE: '1' }, fetchImpl);
  const token = await fetchCheckinToken(ctx, {
    userId: 'u-1',
    passToken: 'pt-1',
    cUserId: 'cu-1',
    cookies: { cUserId: 'cu-1', miui_vip_ph: 'ph-1' },
  });
  assert.equal(token, 'trusted-token');
  assert.ok(String(seen.headers.cookie).includes('passToken=pt-1'));
  assert.ok(String(seen.headers.cookie).includes('cUserId=cu-1'));
  assert.ok(String(seen.headers.cookie).includes('miui_vip_ph=ph-1'));
});

test('每日任务列表：首次请求超时后自动重试一次', async () => {
  let calls = 0;
  const fetchImpl = async (url) => {
    calls += 1;
    assert.match(String(url), /getCheckinPageCakeList/);
    if (calls === 1) throw new DOMException('The operation was aborted', 'AbortError');
    return jsonResponse({
      status: 200,
      message: 'success',
      data: [{ head: { title: '每日任务' }, data: [{ title: '每日签到', desc: '签到奖励', showType: '1' }] }],
    });
  };
  const ctx = createContext({ MI_KV: memKv() }, fetchImpl);
  const tasks = await fetchDailyTasks(ctx, { userId: 'u-1', cookies: { miui_vip_ph: 'ph-1' }, oaid: 'oaid-1', device: 'dev' });
  assert.equal(calls, 2);
  assert.deepEqual(tasks, [{ name: '每日签到', desc: '签到奖励', done: false }]);
});

test('每日任务列表：业务拒绝不重试', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return jsonResponse({ code: 500, message: '系统繁忙' });
  };
  const ctx = createContext({ MI_KV: memKv() }, fetchImpl);
  await assert.rejects(
    () => fetchDailyTasks(ctx, { userId: 'u-1', cookies: { miui_vip_ph: 'ph-1' }, oaid: 'oaid-1', device: 'dev' }),
    /获取每日任务失败/,
  );
  assert.equal(calls, 1);
});

test('每日签到：启用 checkin 后自动过极验并上报 token', async () => {
  const state = { calls: [], checkinDone: false };
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    state.calls.push(u);
    if (u.includes('getCheckinPageCakeList')) {
      return jsonResponse({
        status: 200,
        message: 'success',
        data: [{
          head: { title: '每日任务' },
          data: [{ title: '每日签到', desc: '签到奖励随机', showType: state.checkinDone ? 0 : 1 }],
        }],
      });
    }
    if (u.includes('/captcha/v2/data')) {
      return jsonResponse({
        code: 0,
        data: {
          result: false,
          url: 'https://static-verify.sec.xiaomi.com/v2/html/check.html?t=7&k=3dc42a135a8d45118034d1ab68213073&e=enc-3&c=gt-3&l=ch-3&locale=zh_CN',
        },
      });
    }
    if (u === 'https://2captcha.example/createTask') return jsonResponse({ errorId: 0, taskId: 'task-3' });
    if (u === 'https://2captcha.example/getTaskResult') {
      return jsonResponse({
        errorId: 0,
        status: 'ready',
        solution: { challenge: 'ch-3', validate: 'val-3', seccode: 'val-3|jordan' },
      });
    }
    if (u.includes('/captcha/v2/gt/dk/verify')) {
      return new Response('miVerify_789({"code":0,"data":{"result":true,"token":"final-token-3"}})', {
        headers: { 'content-type': 'application/javascript' },
      });
    }
    if (u.includes('checkinV2')) {
      assert.equal(init.body.get('token'), 'final-token-3');
      state.checkinDone = true;
      return jsonResponse({ status: 200, message: 'success', entity: { score: 5 } });
    }
    if (u.includes('mineInfo')) {
      return jsonResponse({
        status: 200,
        message: 'success',
        entity: { userInfo: { userId: '12345', miNikeName: '测试', vipInfo: { growPointInfo: { points: 100 } } } },
      });
    }
    throw new Error(`未模拟的请求：${u}`);
  };
  const ctx = createContext({
    MI_KV: memKv(),
    CAPTCHA_API_KEY: 'key-3',
    CAPTCHA_API_BASE: 'https://2captcha.example',
    CAPTCHA_POLL_INTERVAL_MS: '100',
    CAPTCHA_DELAY_MIN_MS: '0',
    CAPTCHA_DELAY_MAX_MS: '0',
  }, fetchImpl);
  await putAccounts(ctx, [{
    id: 'acc_3',
    name: '测试',
    userId: '12345',
    passToken: 'pt',
    passTokenRefreshedAt: new Date().toISOString(),
    cookies: { miui_vip_ph: 'ph' },
    enabled: true,
    hour: 8,
    minute: 0,
    tasks: { checkin: true, wxCheckin: false, browsePost: false, carrot: false },
  }]);
  const log = await runAccounts(ctx, { trigger: 'single', accountIds: ['acc_3'] });
  assert.equal(log.entries[0].result, 'success');
  assert.equal(log.entries[0].growth, 5);
  assert.equal(log.entries[0].tasks[0].key, 'checkin');
  assert.equal(log.entries[0].tasks[0].result, 'done');
});

test('浏览器本地验证：selfhosted 下 prepare 让 Worker 走中继，solve 直接返回中继 token', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const pathname = new URL(u).pathname;
    calls.push({ url: u, init });
    if (pathname === '/v1/jobs' && init.method === 'POST') {
      const body = JSON.parse(String(init.body || '{}'));
      assert.equal(body.type, 'xiaomi.checkin-token');
      assert.equal(body.params.k, '3dc42a135a8d45118034d1ab68213073');
      assert.equal(body.params.locale, 'zh_CN');
      assert.equal(init.headers['x-auth-token'], 'solver-key');
      return jsonResponse({ ok: true, data: { job: { id: 'job_local', state: 'queued' }, reused: false } });
    }
    if (pathname === '/v1/jobs/job_local') {
      return jsonResponse({ ok: true, data: { job: { id: 'job_local', state: 'done', result: { token: 'relay-token-local', egress: '127.0.0.1:1080' } } } });
    }
    throw new Error(`未模拟的请求：${u}`);
  };
  const ctx = createContext({
    MI_KV: memKv(),
    SETUP_TOKEN: 'setup-secret',
    PBKDF2_ITERATIONS: '1000',
    CAPTCHA_PROVIDER: 'selfhosted',
    CAPTCHA_API_BASE: 'https://solver.example',
    CAPTCHA_API_KEY: 'solver-key',
    CAPTCHA_DELAY_MIN_MS: '0',
    CAPTCHA_DELAY_MAX_MS: '0',
    SOLVER_POLL_INTERVAL_MS: '10',
  }, fetchImpl);
  const setupReq = new Request('https://panel.example/api/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'password123', setupToken: 'setup-secret' }),
  });
  const setupRes = await handleApi(ctx, setupReq, new URL(setupReq.url));
  assert.equal((await setupRes.json()).ok, true);
  const cookie = setupRes.headers.get('set-cookie').split(';')[0];
  await putAccounts(ctx, [{
    id: 'acc_1',
    name: '测试',
    userId: '12345',
    passToken: 'pt',
    cookies: { miui_vip_ph: 'ph', cUserId: 'cu' },
    enabled: true,
    tasks: { checkin: true },
  }]);
  const call = async (path, body) => {
    const request = new Request(`https://panel.example${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(body || {}),
    });
    try {
      const response = await handleApi(ctx, request, new URL(request.url));
      return { status: response.status, data: await response.json() };
    } catch (err) {
      return { status: err.status || 500, data: { ok: false, error: { code: err.code, message: err.message } } };
    }
  };

  const prep = await call('/api/accounts/acc_1/checkin/prepare', {});
  assert.equal(prep.data.ok, true);
  assert.equal(prep.data.data.relay, true, 'selfhosted 下 prepare 直接让前端跳过本地步骤');
  assert.equal(prep.data.data.request, undefined);
  assert.equal(calls.length, 0, 'prepare 不应向小米发请求');

  const captchaUrl = 'https://static-verify.sec.xiaomi.com/v2/html/check.html?t=7&k=3dc42a135a8d45118034d1ab68213073&e=enc-local&c=gt-local&l=ch-local&locale=zh_CN';
  const solved = await call('/api/accounts/acc_1/checkin/solve', { captchaUrl, userAgent: 'Mozilla/5.0 Test' });
  assert.equal(solved.data.ok, true);
  assert.equal(solved.data.data.token, 'relay-token-local');
  assert.equal(solved.data.data.verifyUrl, undefined, 'selfhosted 下直接返回 token，不再让浏览器做 JSONP');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://solver.example/v1/jobs');
  assert.equal(calls[1].url.split('?')[0], 'https://solver.example/v1/jobs/job_local');
  assert.equal(new URL(calls[1].url).searchParams.get('wait'), '25', '查询走长轮询');

  const bad = await call('/api/accounts/acc_1/checkin/solve', {
    captchaUrl: 'https://evil.example/check.html?t=7&c=a&l=b',
  });
  assert.equal(bad.data.ok, false);
  assert.equal(bad.data.error.code, 'BAD_REQUEST');
  assert.equal(calls.length, 2, '非法验证页 URL 不应触发中继请求');
});

test('浏览器本地验证：/run 使用传入 token，不再请求 /captcha/v2/data', async () => {
  let checkinCalls = 0;
  let captchaDataCalls = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('getCheckinPageCakeList')) {
      return jsonResponse({
        status: 200,
        message: 'success',
        data: [{
          head: { title: '每日任务' },
          data: [{ title: '每日签到', desc: '签到奖励随机', showType: 1 }],
        }],
      });
    }
    if (u.includes('/captcha/v2/data')) {
      captchaDataCalls += 1;
      throw new Error('不应由 Worker 请求 /captcha/v2/data');
    }
    if (u.includes('checkinV2')) {
      checkinCalls += 1;
      assert.equal(init.body.get('token'), 'browser-token-1');
      return jsonResponse({ status: 200, message: 'success', entity: { score: 5 } });
    }
    if (u.includes('mineInfo')) {
      return jsonResponse({
        status: 200,
        message: 'success',
        entity: { userInfo: { userId: '12345', miNikeName: '测试', vipInfo: { growPointInfo: { points: 100 } } } },
      });
    }
    throw new Error(`未模拟的请求：${u}`);
  };
  const ctx = createContext({
    MI_KV: memKv(),
    SETUP_TOKEN: 'setup-secret',
    PBKDF2_ITERATIONS: '1000',
  }, fetchImpl);
  const setupReq = new Request('https://panel.example/api/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'password123', setupToken: 'setup-secret' }),
  });
  const setupRes = await handleApi(ctx, setupReq, new URL(setupReq.url));
  assert.equal((await setupRes.json()).ok, true);
  const cookie = setupRes.headers.get('set-cookie').split(';')[0];
  await putAccounts(ctx, [{
    id: 'acc_1',
    name: '测试',
    userId: '12345',
    passToken: 'pt',
    passTokenRefreshedAt: new Date().toISOString(),
    cookies: { miui_vip_ph: 'ph', cUserId: 'cu' },
    enabled: true,
    tasks: { checkin: true, wxCheckin: false, browsePost: false, carrot: false },
  }]);
  const request = new Request('https://panel.example/api/accounts/acc_1/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ checkinToken: 'browser-token-1' }),
  });
  const response = await handleApi(ctx, request, new URL(request.url));
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.data.log.entries[0].result, 'success');
  assert.equal(body.data.log.entries[0].tasks[0].key, 'checkin');
  assert.equal(body.data.log.entries[0].tasks[0].result, 'done');
  assert.equal(checkinCalls, 1);
  assert.equal(captchaDataCalls, 0);
});

test('浏览器本地验证：/run-all 按账号传递 checkinTokens', async () => {
  let checkinCalls = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('getCheckinPageCakeList')) {
      return jsonResponse({
        status: 200,
        message: 'success',
        data: [{
          head: { title: '每日任务' },
          data: [{ title: '每日签到', desc: '签到奖励随机', showType: 1 }],
        }],
      });
    }
    if (u.includes('checkinV2')) {
      checkinCalls += 1;
      assert.equal(init.body.get('token'), 'browser-token-all');
      return jsonResponse({ status: 200, message: 'success', entity: { score: 5 } });
    }
    if (u.includes('mineInfo')) {
      return jsonResponse({
        status: 200,
        message: 'success',
        entity: { userInfo: { userId: '12345', miNikeName: '测试', vipInfo: { growPointInfo: { points: 100 } } } },
      });
    }
    throw new Error(`未模拟的请求：${u}`);
  };
  const ctx = createContext({
    MI_KV: memKv(),
    SETUP_TOKEN: 'setup-secret',
    PBKDF2_ITERATIONS: '1000',
  }, fetchImpl);
  const setupReq = new Request('https://panel.example/api/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'password123', setupToken: 'setup-secret' }),
  });
  const setupRes = await handleApi(ctx, setupReq, new URL(setupReq.url));
  assert.equal((await setupRes.json()).ok, true);
  const cookie = setupRes.headers.get('set-cookie').split(';')[0];
  await putAccounts(ctx, [{
    id: 'acc_1',
    name: '测试',
    userId: '12345',
    passToken: 'pt',
    passTokenRefreshedAt: new Date().toISOString(),
    cookies: { miui_vip_ph: 'ph', cUserId: 'cu' },
    enabled: true,
    tasks: { checkin: true, wxCheckin: false, browsePost: false, carrot: false },
  }]);
  const request = new Request('https://panel.example/api/run-all', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ checkinTokens: { acc_1: 'browser-token-all' } }),
  });
  const response = await handleApi(ctx, request, new URL(request.url));
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.data.log.entries[0].result, 'success');
  assert.equal(checkinCalls, 1);
});

// ---------- 面板中文设置页 ----------
test('面板设置：归一化、环境变量映射与非法值拒绝', () => {
  assert.deepEqual(settingsToEnv({ provider: 'selfhosted', timeoutMs: 60000, logLimit: 50, apiKey: 'k' }), {
    CAPTCHA_PROVIDER: 'selfhosted',
    CAPTCHA_API_KEY: 'k',
    CAPTCHA_TIMEOUT_MS: '60000',
    CHECKIN_SOLVER_TIMEOUT_MS: '60000',
    MAX_LOGS: '50',
  });
  assert.deepEqual(normalizeSettings({
    provider: 'SELFHOSTED', apiBase: 'http://panel.example:8880/',
    delayMinMs: 1000, delayMaxMs: 2000, timeoutMs: 60000, logLimit: 50, unknown: 'x',
  }), {
    provider: 'selfhosted', apiBase: 'http://panel.example:8880',
    delayMinMs: 1000, delayMaxMs: 2000, timeoutMs: 60000, logLimit: 50,
  });
  assert.equal(settingsToEnv({ provider: '2captcha', apiBase: 'http://old.example:8880' }).CAPTCHA_API_BASE, undefined);
  assert.throws(() => normalizeSettings({ provider: 'other' }), /验证服务方式/);
  assert.throws(() => normalizeSettings({ apiBase: 'not-a-url' }), /服务地址/);
  assert.throws(() => normalizeSettings({ logLimit: 3 }), /日志保留条数/);
  assert.throws(() => normalizeSettings({ timeoutMs: 10 }), /验证超时/);
  assert.throws(() => normalizeSettings({ delayMinMs: 5000, delayMaxMs: 1000 }), /最长等待/);
});

test('面板设置覆盖部署变量：打码配置、加密密钥、日志上限', async () => {
  const kv = memKv();
  const env = {
    MI_KV: kv, CAPTCHA_PROVIDER: '2captcha', CAPTCHA_API_KEY: 'env-key',
    CAPTCHA_API_BASE: 'https://api.2captcha.com', DATA_KEY: 'env-data-key',
    CAPTCHA_DELAY_MIN_MS: '2000', CAPTCHA_DELAY_MAX_MS: '3000', CAPTCHA_TIMEOUT_MS: '90000',
  };
  const settings = {
    provider: 'selfhosted', apiKey: 'panel-key', apiBase: 'http://panel.example:8880',
    delayMinMs: 1000, delayMaxMs: 4000, timeoutMs: 60000, logLimit: 7, dataKey: 'panel-data-key',
  };
  const ctx = createContext(env, async () => jsonResponse({}), settings);
  const cfg = captchaConfig(ctx);
  assert.equal(cfg.provider, 'selfhosted');
  assert.equal(cfg.apiKey, 'panel-key');
  assert.equal(cfg.apiBase, 'http://panel.example:8880');
  assert.equal(cfg.delayMinMs, 1000);
  assert.equal(cfg.delayMaxMs, 4000);
  assert.equal(cfg.timeoutMs, 60000);
  assert.equal(ctx.dataKey, 'panel-data-key');
  assert.equal(ctx.logLimit, 7);
  assert.equal(ctx.baseEnv.CAPTCHA_API_KEY, 'env-key', '原始部署变量应保留，便于恢复');
  for (let i = 0; i < 10; i += 1) await appendLog(ctx, { id: `l${i}` });
  assert.equal((await getLogs(ctx)).length, 7);
  const desc = describeSettings(ctx, settings);
  assert.equal(desc.values.logLimit, 7);
  assert.equal(desc.configured.apiKey, true);
  assert.equal(desc.source.provider, 'panel');
  assert.equal(desc.source.dataKey, 'panel');
  assert.ok(!JSON.stringify(desc).includes('panel-key'), '接口描述不得包含密钥明文');
});

test('面板设置 API：读取、保存、生效、校验与恢复部署变量', async () => {
  const kv = memKv();
  const env = {
    MI_KV: kv, SETUP_TOKEN: 'setup-secret', PBKDF2_ITERATIONS: '1000',
    CAPTCHA_PROVIDER: '2captcha', CAPTCHA_API_KEY: 'deploy-key',
    CAPTCHA_DELAY_MIN_MS: '2000', CAPTCHA_DELAY_MAX_MS: '3000',
  };
  const call = async (method, body, cookie, settings = null) => {
    const ctx = createContext(env, async () => jsonResponse({}), settings ?? (await readSettings(kv)));
    const request = new Request('https://panel.example/api/settings', {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let response;
    try {
      response = await handleApi(ctx, request, new URL(request.url));
    } catch (err) {
      // 线上由 Worker 入口把 AppError 转成 {ok:false,error} 信封
      return { status: err.status || 400, body: { ok: false, error: { code: err.code, message: err.message } } };
    }
    return { status: response.status, body: await response.json() };
  };
  const setupCtx = createContext(env, async () => jsonResponse({}));
  const setupReq = new Request('https://panel.example/api/setup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'password123', setupToken: 'setup-secret' }),
  });
  const setupRes = await handleApi(setupCtx, setupReq, new URL(setupReq.url));
  const cookie = setupRes.headers.get('set-cookie').split(';')[0];

  // 已初始化但未登录不可读
  const denied = await call('GET', undefined, null);
  assert.equal(denied.body.ok, false);
  assert.equal(denied.body.error.code, 'UNAUTHORIZED');

  const initial = await call('GET', undefined, cookie);
  assert.equal(initial.body.ok, true);
  assert.equal(initial.body.data.values.provider, '2captcha');
  assert.equal(initial.body.data.configured.apiKey, true);
  assert.equal(initial.body.data.source.apiKey, 'deploy');
  assert.deepEqual(initial.body.data.panelSet, []);

  const saved = await call('POST', {
    provider: 'selfhosted', apiKey: 'new-key', apiBase: 'http://panel.example:8880',
    delayMinMs: 1000, delayMaxMs: 2000, timeoutMs: 60000, logLimit: 12,
  }, cookie);
  assert.equal(saved.body.ok, true);
  assert.equal(saved.body.data.source.provider, 'panel');
  assert.ok(saved.body.data.panelSet.includes('logLimit'));
  assert.equal(saved.body.data.configured.apiKey, true);
  assert.ok(!JSON.stringify(saved.body.data).includes('new-key'));
  const stored = JSON.parse(kv.map.get('config:settings'));
  assert.equal(stored.provider, 'selfhosted');
  assert.equal(stored.logLimit, 12);

  // 新请求（模拟入口 readSettings）应读到面板设置
  const effectiveCtx = createContext(env, async () => jsonResponse({}), await readSettings(kv));
  assert.equal(captchaConfig(effectiveCtx).apiKey, 'new-key');
  assert.equal(effectiveCtx.logLimit, 12);
  const statusRes = await handleApi(effectiveCtx, new Request('https://panel.example/api/status'), new URL('https://panel.example/api/status'));
  const status = (await statusRes.json()).data;
  assert.equal(status.captchaProvider, 'selfhosted');
  assert.equal(status.settingsConfigured, true);

  const bad = await call('POST', { logLimit: 3 }, cookie);
  assert.equal(bad.body.ok, false);
  assert.equal(bad.body.error.code, 'BAD_REQUEST');

  const reset = await call('DELETE', undefined, cookie);
  assert.equal(reset.body.ok, true);
  assert.deepEqual(reset.body.data.panelSet, []);
  assert.equal(reset.body.data.values.provider, '2captcha');
  assert.equal(kv.map.has('config:settings'), false);
});

test('Worker 入口会加载面板设置再处理请求', async () => {
  const kv = memKv();
  await kv.put('config:settings', JSON.stringify({ provider: 'selfhosted', apiKey: 'from-panel', logLimit: 9 }));
  const env = { MI_KV: kv, CAPTCHA_PROVIDER: '2captcha', CAPTCHA_API_KEY: 'deploy-key' };
  const response = await worker.fetch(new Request('https://panel.example/api/status'), env);
  const body = await response.json();
  assert.equal(body.data.captchaProvider, 'selfhosted');
  assert.equal(body.data.settingsConfigured, true);
  assert.equal(body.data.dataKeyConfigured, false);
});

test('面板结构：左侧分类导航与右侧视图一一对应，DOM 引用完整', () => {
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const html = readFileSync(path.join(root, 'public/index.html'), 'utf8');
  const js = readFileSync(path.join(root, 'public/app.js'), 'utf8');
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const refs = new Set([...js.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]));
  assert.deepEqual([...refs].filter((id) => !ids.has(id)), [], 'app.js 引用的 id 必须都在 HTML 中定义');
  const views = [...html.matchAll(/id="view-([a-z]+)"/g)].map((m) => m[1]);
  const navs = [...html.matchAll(/data-view="([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(views.sort(), navs.sort(), '每个分类都要有对应的内容区');
  assert.deepEqual(views, ['logs', 'overview', 'settings', 'solver']);
  assert.match(html, /id="sidebar"[^>]*hidden/);
  assert.match(js, /function switchView\(/);
  assert.match(js, /function initNav\(/);
});

test('执行记录 API：清空、单条删除、鉴权与非法编号', async () => {
  const kv = memKv();
  const env = { MI_KV: kv, SETUP_TOKEN: 'setup-secret', PBKDF2_ITERATIONS: '1000' };
  const call = async (method, p, cookie = null) => {
    const ctx = createContext(env, async () => jsonResponse({}));
    const request = new Request(`https://panel.example${p}`, {
      method, headers: cookie ? { cookie } : {},
    });
    try {
      const response = await handleApi(ctx, request, new URL(request.url));
      return { status: response.status, body: await response.json(), headers: response.headers };
    } catch (err) {
      return {
        status: err.status || 400,
        body: { ok: false, error: { code: err.code, message: err.message } },
        headers: new Headers(),
      };
    }
  };

  // 未初始化、未登录都不能删除
  const denied = await call('DELETE', '/api/logs');
  assert.equal(denied.body.ok, false);
  assert.equal(denied.body.error.code, 'CONFLICT');
  assert.equal(kv.map.has('logs'), false);

  // 初始化取得会话
  const setupCtx = createContext(env, async () => jsonResponse({}));
  const setupReq = new Request('https://panel.example/api/setup', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'password123', setupToken: 'setup-secret' }),
  });
  const setupRes = await handleApi(setupCtx, setupReq, new URL(setupReq.url));
  const cookie = setupRes.headers.get('set-cookie').split(';')[0];
  const unauth = await call('DELETE', '/api/logs');
  assert.equal(unauth.body.ok, false);
  assert.equal(unauth.body.error.code, 'UNAUTHORIZED');

  // 造三条记录（appendLog 为倒序插入）
  const writeCtx = createContext(env, async () => jsonResponse({}));
  for (let i = 0; i < 3; i += 1) {
    await appendLog(writeCtx, {
      id: `run_${i}`, at: '2026-12-20T17:00:00.000Z', beijing: '12/21 01:00', trigger: 'cron',
      summary: { total: 1, success: i === 1 ? 0 : 1, failed: i === 1 ? 1 : 0 },
      entries: [{ name: `账号${i}`, message: i === 1 ? '签到失败' : '成功', result: i === 1 ? 'failed' : 'success', tasks: [] }],
    });
  }
  assert.deepEqual((await getLogs(writeCtx)).map((l) => l.id), ['run_2', 'run_1', 'run_0']);

  const got = await call('GET', '/api/logs', cookie);
  assert.equal(got.body.data.logs.length, 3);

  // 单条删除保留其余顺序
  const one = await call('DELETE', '/api/logs/run_1', cookie);
  assert.equal(one.body.ok, true);
  assert.equal(one.body.data.deleted, 1);
  assert.deepEqual(one.body.data.logs.map((l) => l.id), ['run_2', 'run_0']);
  assert.deepEqual((await getLogs(writeCtx)).map((l) => l.id), ['run_2', 'run_0']);

  // 不存在的编号 / 非法编号
  const missing = await call('DELETE', '/api/logs/run_404', cookie);
  assert.equal(missing.body.ok, false);
  assert.equal(missing.body.error.code, 'NOT_FOUND');
  const bad = await call('DELETE', `/api/logs/${'x'.repeat(200)}`, cookie);
  assert.equal(bad.body.error.code, 'BAD_REQUEST');

  // 清空
  const cleared = await call('DELETE', '/api/logs', cookie);
  assert.equal(cleared.body.ok, true);
  assert.equal(cleared.body.data.deleted, 2);
  assert.deepEqual(cleared.body.data.logs, []);
  assert.equal(kv.map.get('logs'), '[]');
  const after = await call('GET', '/api/logs', cookie);
  assert.deepEqual(after.body.data.logs, []);
});

test('面板结构：执行记录具备搜索、筛选与删除控件', () => {
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const html = readFileSync(path.join(root, 'public/index.html'), 'utf8');
  const js = readFileSync(path.join(root, 'public/app.js'), 'utf8');
  for (const id of ['logSearch', 'logFilter', 'clearLogsBtn', 'logsSummary', 'logShownCount', 'refreshLogsBtn']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(html, /data-filter="failed"/);
  assert.match(html, /placeholder="搜索账号名 \/ 日期 \/ 结果 \/ 内容"/);
  assert.match(js, /function renderLogs\(/);
  assert.match(js, /beijingText\(log\.at\)/, '搜索应覆盖完整北京时间');
  assert.match(js, /status\.push\('失败'\)/, '搜索应覆盖结果状态');
  assert.match(js, /记录编号：/, '展开详情应显示可搜索的记录编号');
  assert.match(js, /function logSearchText\(/);
  assert.match(js, /function isFailedLog\(/);
  assert.match(js, /async function deleteLog\(/);
  assert.match(js, /async function clearLogs\(/);
  assert.match(js, /\/api\/logs\//);
});

// ---------- 账号凭据到期时间 ----------
test('账号接口下发凭据到期时间（上次续期 + 24 小时），且不泄露凭据', async () => {
  const kv = memKv();
  const env = { MI_KV: kv, SETUP_TOKEN: 'setup-secret', PBKDF2_ITERATIONS: '1000' };
  const call = async (method, p, body, cookie) => {
    const ctx = createContext(env, async () => jsonResponse({}));
    const request = new Request(`https://panel.example${p}`, {
      method,
      headers: {
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(cookie ? { cookie } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    let response;
    try { response = await handleApi(ctx, request, new URL(request.url)); }
    catch (err) { response = err instanceof AppError ? fail(err.code, err.message) : fail('INTERNAL', 'x'); }
    return { status: response.status, data: await response.json(), cookie: response.headers.get('set-cookie') };
  };
  const setup = await call('POST', '/api/setup', { password: 'password123', setupToken: 'setup-secret' });
  const cookie = setup.cookie.split(';')[0];

  const refreshed = '2026-12-20T10:00:00.000Z';
  await putAccounts(createContext(env), [
    {
      id: 'acc_a', name: 'A', userId: '1', passToken: 'pt-secret-a',
      passTokenRefreshedAt: refreshed, enabled: true, tasks: {}, profile: {},
    },
    {
      id: 'acc_b', name: 'B', userId: '2', passToken: 'pt-secret-b',
      enabled: true, tasks: {}, profile: {},
    },
  ]);

  const res = await call('GET', '/api/accounts', null, cookie);
  assert.equal(res.data.ok, true);
  const [a, b] = res.data.data.accounts;
  assert.equal(a.credentialRefreshedAt, refreshed);
  assert.equal(a.credentialDueAt, '2026-12-21T10:00:00.000Z');
  assert.equal(Date.parse(a.credentialDueAt) - Date.parse(a.credentialRefreshedAt), CREDENTIAL_TTL_MS);
  assert.equal(b.credentialRefreshedAt, '');
  assert.equal(b.credentialDueAt, '', '旧账号无续期时间应返回空值');
  assert.ok(!JSON.stringify(res.data).includes('pt-secret'), '不得下发 passToken 明文');
  assert.equal(CREDENTIAL_TTL_MS, 24 * 3600 * 1000);
  assert.equal(CREDENTIAL_RENEW_MS, 12 * 3600 * 1000);
});

test('账号接口：续期失败记录早于最近一次成功续期时不再下发（旧提示自动消失）', async () => {
  const kv = memKv();
  const env = { MI_KV: kv, SETUP_TOKEN: 'setup-secret', PBKDF2_ITERATIONS: '1000' };
  const call = async (method, p, body, cookie) => {
    const ctx = createContext(env, async () => jsonResponse({}));
    const request = new Request(`https://panel.example${p}`, {
      method,
      headers: {
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(cookie ? { cookie } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    let response;
    try { response = await handleApi(ctx, request, new URL(request.url)); }
    catch (err) { response = err instanceof AppError ? fail(err.code, err.message) : fail('INTERNAL', 'x'); }
    return { status: response.status, data: await response.json(), cookie: response.headers.get('set-cookie') };
  };
  const setup = await call('POST', '/api/setup', { password: 'password123', setupToken: 'setup-secret' });
  const cookie = setup.cookie.split(';')[0];
  const failedAt = '2026-12-25T15:00:00.000Z';
  await putAccounts(createContext(env), [
    { id: 'acc_s', name: 'S', userId: '1', passToken: 'pt-s', passTokenRefreshedAt: '2026-12-26T01:00:00.000Z', lastRenew: { at: failedAt, ok: false, error: '旧错误' }, enabled: true, tasks: {}, profile: {} },
    { id: 'acc_f', name: 'F', userId: '2', passToken: 'pt-f', passTokenRefreshedAt: '2026-12-25T09:00:00.000Z', lastRenew: { at: failedAt, ok: false, error: '新错误' }, enabled: true, tasks: {}, profile: {} },
  ]);
  const res = await call('GET', '/api/accounts', null, cookie);
  const [s, f] = res.data.data.accounts;
  assert.equal(s.lastRenew, null, '续期成功之后，旧的失败提示不再下发');
  assert.equal(f.lastRenew.ok, false, '续期仍失败的账号继续显示原因');
  assert.equal(f.lastRenew.error, '新错误');
});

test('续期失败：被踢回登录页时不得覆盖原 passToken', async () => {
  const account = { id: 'acc_a', userId: '1', passToken: 'pt-original' };
  const seenPassTokens = new Set();
  const ctx = createContext({ MI_KV: memKv() }, async (url, init) => {
    const u = new URL(url);
    if (u.pathname === '/page/login') {
      return new Response('', { status: 302, headers: { location: 'https://account.xiaomi.com/pass/serviceLogin' } });
    }
    if (u.hostname === 'account.xiaomi.com' && u.pathname === '/pass/serviceLogin') {
      const cookie = (init && init.headers && init.headers.cookie) || '';
      const m = cookie.match(/passToken=([^;]+)/);
      if (m) seenPassTokens.add(m[1]);
      return new Response('', {
        status: 302,
        headers: {
          location: 'https://account.xiaomi.com/fe/service/login',
          'set-cookie': 'passToken=pt-rotated-by-login-page; Path=/',
        },
      });
    }
    return new Response('<html>login page</html>', { status: 200 });
  });
  await assert.rejects(() => exchangeCommunityCookies(ctx, '1', 'pt-original', account), /换取社区 Cookie 失败/);
  assert.equal(account.passToken, 'pt-original', '失败路径不得写入登录页下发的 passToken');
  assert.deepEqual([...seenPassTokens], ['pt-original'], '每条策略都应基于原始 passToken 重试');
});

test('面板结构：账号卡片展示凭据到期时间并高亮待续期', () => {
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const js = readFileSync(path.join(root, 'public/app.js'), 'utf8');
  const css = readFileSync(path.join(root, 'public/styles.css'), 'utf8');
  const run = readFileSync(path.join(root, 'src/run.js'), 'utf8');
  assert.match(js, /function credentialState\(/);
  assert.match(js, /function credentialLine\(/);
  assert.match(js, /凭据有效期至/);
  assert.match(js, /凭据到期时间：未知/);
  assert.match(js, /已过期，点「续期」或重新扫码/);
  assert.match(js, /每 12 小时自动续期/);
  assert.match(js, /\$\{credentialLine\(account\)\}/);
  assert.match(js, /need-renew/);
  assert.match(js, /个凭据待续期/);
  assert.match(css, /\.cred-row/);
  assert.match(css, /\.cred-soon/);
  assert.match(css, /\.renew-btn\.need-renew/);
  assert.match(run, /CREDENTIAL_RENEW_MS/, '自动续期阈值与到期提示必须共用同一常量');
});

test('面板结构：小米 ID 可点击复制完整 userId', () => {
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const js = readFileSync(path.join(root, 'public/app.js'), 'utf8');
  const css = readFileSync(path.join(root, 'public/styles.css'), 'utf8');
  assert.match(js, /class="uid-copy" data-uid="\$\{esc\(account\.userId \|\| ''\)\}"/);
  assert.match(js, /async function copyText\(/);
  assert.match(js, /navigator\.clipboard\.writeText/);
  assert.match(js, /已复制小米 ID：/);
  assert.match(js, /event\.target\.closest\('\.uid-copy'\)/);
  assert.match(css, /\.uid-copy:hover/);
});

test('个人信息：读取成长等级图标，非 http(s) 图标地址被丢弃', async () => {
  const ctx = {
    fetch: async (url) => {
      assert.match(String(url), /mineInfo/);
      return jsonResponse({
        status: 200, message: 'success',
        entity: { userInfo: {
          userId: '12345', miNikeName: '测试昵称', avatar: 'https://cdn.example/a.png',
          vipInfo: { growPointInfo: { points: 2939 } },
          userGrowLevelInfo: {
            title: '高级成员', level: 9, point: 2939,
            levelIconLight: 'https://cdn.vip-community.miui.com/x/level9.png',
            levelIconDark: 'https://cdn.vip-community.miui.com/x/level9-dark.png',
            easyLevelIconLight: 'https://cdn.vip-community.miui.com/x/level9-s.png',
            easyLevelIconDark: 'javascript:alert(1)',
          },
        } },
      });
    },
  };
  const profile = await fetchProfile(ctx, { cookies: {}, apiBase: 'https://api.vip.miui.com' });
  assert.equal(profile.title, '高级成员');
  assert.equal(profile.level, 9);
  assert.equal(profile.point, 2939);
  assert.equal(profile.levelIcon, 'https://cdn.vip-community.miui.com/x/level9.png');
  assert.equal(profile.levelIconDark, 'https://cdn.vip-community.miui.com/x/level9-dark.png');
  assert.equal(profile.levelIconShort, 'https://cdn.vip-community.miui.com/x/level9-s.png');
  assert.equal(profile.levelIconShortDark, '', '非 http(s) 的图标地址应被丢弃');
});

test('面板结构：成长等级显示小米社区等级图标，无图标时回退文字', () => {
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const js = readFileSync(path.join(root, 'public/app.js'), 'utf8');
  const css = readFileSync(path.join(root, 'public/styles.css'), 'utf8');
  const xiaomi = readFileSync(path.join(root, 'src/xiaomi.js'), 'utf8');
  assert.match(js, /class="level-badge"/);
  assert.match(js, /prefers-color-scheme: dark/);
  assert.match(js, /profile\.levelIconDark/);
  assert.match(js, /profile\.title \? ` · \$\{esc\(profile\.title\)\}` : ''/);
  assert.match(css, /\.level-badge img \{ height: 18px; width: auto; display: block; \}/);
  assert.match(xiaomi, /levelIcon: icon\(level\.levelIconLight\)/);
  assert.ok(xiaomi.includes('/^https?:\\/\\//i.test(value)'), '图标地址必须是 http(s)');
});

test('凭据保活：超过 12 小时未续期的账号被主动续期，失败保留原 passToken', async () => {
  const kv = memKv();
  const calls = [];
  const ctx = createContext({ MI_KV: kv }, async (url) => {
    calls.push(String(url));
    throw new Error('network down');
  });
  const now = Date.now();
  const ago = (h) => new Date(now - h * 3600 * 1000).toISOString();
  await putAccounts(ctx, [
    { id: 'acc_old', name: '旧凭据', userId: '1', passToken: 'pt-old', passTokenRefreshedAt: ago(13), enabled: true, tasks: {}, cookies: { miui_vip_ph: 'ph' } },
    { id: 'acc_new', name: '新凭据', userId: '2', passToken: 'pt-new', passTokenRefreshedAt: ago(1), enabled: true, tasks: {}, cookies: { miui_vip_ph: 'ph' } },
    { id: 'acc_off', name: '无凭据', userId: '3', passToken: '', passTokenRefreshedAt: '', enabled: true, tasks: {}, cookies: { miui_vip_ph: 'ph' } },
  ]);
  const before = await getAccounts(ctx);
  const oldBefore = before.find((a) => a.id === 'acc_old').passTokenRefreshedAt;
  const results = await keepaliveCredentials(ctx, before);
  assert.equal(results.length, 1, '只续期超过 12 小时且有凭据的账号');
  assert.equal(results[0].accountId, 'acc_old');
  assert.equal(results[0].ok, false);
  assert.ok(calls.length > 0 && calls.every((u) => u.includes('miui.com') || u.includes('xiaomi.com')), '只应访问小米登录/SSO 接口');
  const accounts = await getAccounts(ctx);
  assert.equal(accounts.find((a) => a.id === 'acc_old').passToken, 'pt-old', '续期失败不得覆盖原 passToken');
  assert.equal(accounts.find((a) => a.id === 'acc_old').passTokenRefreshedAt, oldBefore, '失败不刷新续期时间');
});

test('凭据保活：续期失败写进账号 lastRenew 和 KV 日志，同样的失败不重复刷日志', async () => {
  const kv = memKv();
  const ctx = createContext({ MI_KV: kv }, async () => { throw new Error('network down'); });
  const now = Date.now();
  const ago = (h) => new Date(now - h * 3600 * 1000).toISOString();
  await putAccounts(ctx, [
    { id: 'acc_x', name: '续期失败', userId: '1', passToken: 'pt-x', passTokenRefreshedAt: ago(13), enabled: true, tasks: {}, cookies: { miui_vip_ph: 'ph' } },
  ]);
  const before = (await getAccounts(ctx))[0];
  const first = await keepaliveCredentials(ctx, await getAccounts(ctx));
  assert.equal(first.length, 1);
  assert.equal(first[0].ok, false);
  const accounts = await getAccounts(ctx);
  assert.equal(accounts[0].lastRenew.ok, false, '失败要记到账号上，面板卡片才能显示原因');
  assert.ok(accounts[0].lastRenew.error.length > 0);
  assert.equal(accounts[0].passTokenRefreshedAt, before.passTokenRefreshedAt, '失败不改续期时间');
  assert.equal(accounts[0].passToken, 'pt-x', '失败不覆盖原 passToken');
  let logs = await getLogs(ctx);
  assert.equal(logs.length, 1, '首次失败写一条日志');
  assert.equal(logs[0].trigger, 'keepalive');
  assert.equal(logs[0].summary.failed, 1);
  assert.match(logs[0].entries[0].message, /自动续期失败/);

  await keepaliveCredentials(ctx, await getAccounts(ctx));
  logs = await getLogs(ctx);
  assert.equal(logs.length, 1, '同样的失败不重复写日志');
});

test('凭据刷新成功（扫码重登/续期）后清掉旧的自动续期失败提示', () => {
  const account = {
    id: 'acc_y', passToken: 'pt-old', cookies: {},
    lastRenew: { at: new Date().toISOString(), ok: false, error: '旧错误' },
  };
  adoptCookies(account, { miui_vip_ph: 'ph', passToken: 'pt-new' });
  assert.equal(account.lastRenew, null, '新凭据到手后旧失败提示必须清掉，卡片才不会一直显示续期失败');
  assert.equal(account.passToken, 'pt-new');
  assert.equal(account.cookies.miui_vip_ph, 'ph');
});

test('面板结构：续期失败直接弹出扫码框重新登录（不重复添加账号）', () => {
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const js = readFileSync(path.join(root, 'public/app.js'), 'utf8');
  const html = readFileSync(path.join(root, 'public/index.html'), 'utf8');
  const css = readFileSync(path.join(root, 'public/styles.css'), 'utf8');
  assert.match(js, /function openQrForRenew\(account, reason\)/);
  assert.match(js, /openModal\('qrModal', \{ renew: true \}\)/);
  assert.match(js, /续期失败：\$\{err\.message\}/);
  assert.match(js, /openQrForRenew\(accounts\.find\(\(item\) => item\.id === id\)/);
  assert.match(js, /renewTarget\.id !== data\.account\.id/);
  assert.match(js, /qrRenewTarget = null/);
  assert.match(html, /id="qrTitle">扫码添加小米账号/);
  assert.match(html, /id="qrHint"/);
  assert.match(html, /class="qr-extra"/);
  assert.match(css, /\.modal-card\.renew-mode \.qr-extra \{ display: none; \}/);
  assert.match(css, /\.qr-hint \{/);
});

test('面板结构：列表视图为表格式布局（表头 + 固定列 + 单行执行摘要）', () => {
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const js = readFileSync(path.join(root, 'public/app.js'), 'utf8');
  const html = readFileSync(path.join(root, 'public/index.html'), 'utf8');
  const css = readFileSync(path.join(root, 'public/styles.css'), 'utf8');
  assert.match(html, /id="accountListHead" class="list-head"/);
  assert.match(html, /class="lh-account">账号</);
  assert.match(html, /class="lh-tasks">每日任务</);
  assert.match(js, /accountListHead/);
  assert.match(js, /head\.hidden = accView !== 'list' \|\| accounts\.length === 0/);
  assert.match(js, /listHead\.hidden = accView !== 'list' \|\| accounts\.length === 0/);
  assert.match(css, /\.view-list \.account-head,\r?\n\.view-list \.account-controls,\r?\n\.view-list \.control-row \{ display: contents; \}/);
  assert.match(css, /"avatar title badge  window tasks actions"/);
  assert.match(css, /\.view-list \.last-run \.task-line,\r?\n\.view-list \.last-run \.last-more \{ display: none; \}/);
  assert.match(css, /\.view-list \.window-hint \{ display: none; \}/);
  assert.match(css, /@media \(max-width: 1440px\)/);
});

test('subrequest 预算：抓取额度用完抛 SUBREQUEST_LIMIT，KV 收尾写入仍可用', async () => {
  const kv = memKv();
  let calls = 0;
  const ctx = createContext({ MI_KV: kv, SUBREQUEST_BUDGET: '12' }, async () => {
    calls += 1;
    return jsonResponse({});
  });
  assert.equal(ctx.budget.limit, 12);
  for (let i = 0; i < 10; i += 1) await ctx.fetch('https://upstream.example/');
  assert.equal(calls, 10);
  await assert.rejects(async () => ctx.fetch('https://upstream.example/'), (err) => err.code === 'SUBREQUEST_LIMIT');
  assert.equal(calls, 10, '额度用完后不应再真的发出请求');
  await ctx.kv.put('k', 'v');
  assert.equal(await ctx.kv.get('k'), 'v');
});

test('额度用完：runAccount 标 deferred（不是普通失败），下次 Cron 接着跑', async () => {
  const kv = memKv();
  const ctx = createContext({ MI_KV: kv, SUBREQUEST_BUDGET: '12' }, async () => {
    throw new AppError('SUBREQUEST_LIMIT', '额度用完', 503);
  });
  const account = {
    id: 'acc_budget', name: '预算', userId: '1', passToken: 'pt',
    cookies: { miui_vip_ph: 'ph' }, enabled: true, tasks: {},
  };
  const entry = await runAccount(ctx, account, {});
  assert.equal(entry.deferred, true);
  assert.equal(entry.result, 'failed');
  assert.match(entry.message, /额度用完/);
  assert.equal(isBudgetError(new AppError('SUBREQUEST_LIMIT', 'x', 503)), true);
  assert.equal(isBudgetError(new Error('普通错误')), false);
});

test('长轮询：求解端不支持 wait（立即返回 running）时退回退避轮询，不重复提交作业', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(String(url));
    calls.push({ path: parsed.pathname, wait: parsed.searchParams.get('wait'), method: init.method || 'GET' });
    if (parsed.pathname === '/v1/jobs' && init.method === 'POST') {
      return jsonResponse({ ok: true, data: { job: { id: 'job_lp', state: 'queued' }, reused: false } });
    }
    if (parsed.pathname === '/v1/jobs/job_lp') {
      const n = calls.filter((c) => c.path === '/v1/jobs/job_lp').length;
      if (n < 3) return jsonResponse({ ok: true, data: { job: { id: 'job_lp', state: 'running' } } });
      return jsonResponse({ ok: true, data: { job: { id: 'job_lp', state: 'done', result: { token: 'tok-lp', egress: '127.0.0.1:10808' } } } });
    }
    throw new Error(`未模拟的请求：${url}`);
  };
  const ctx = createContext({
    MI_KV: memKv(),
    CAPTCHA_PROVIDER: 'selfhosted',
    CAPTCHA_API_KEY: 'solver-token',
    CAPTCHA_API_BASE: 'http://solver.example:8880',
    SOLVER_POLL_INTERVAL_MS: '10',
  }, fetchImpl);
  const token = await solveXiaomiCheckinToken(ctx, {});
  assert.equal(token, 'tok-lp');
  assert.equal(calls.filter((c) => c.method === 'POST').length, 1, '作业只提交一次');
  assert.equal(calls.filter((c) => c.path === '/v1/jobs/job_lp').length, 3);
  assert.equal(calls[1].wait, '25', '轮询带长轮询参数');
});
