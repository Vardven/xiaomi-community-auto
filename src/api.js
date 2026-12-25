// 面板 API：管理员鉴权、扫码添加账号、账号管理、手动执行、日志。
// 所有响应走 {ok, data} / {ok:false, error} 信封；凭据（passToken/Cookie）永不下发前端。

import {
  assertPasswordShape, clearSessionCookie, createSessionCookie, hashPassword, isAuthed,
  newAuthRecord, verifyPassword,
} from './auth.js';
import { runAccounts } from './run.js';
import {
  MAX_ACCOUNTS, deleteQrSession, getAccounts, getAuth, getLoginGuard, getLogs,
  getQrSession, putAccounts, putAuth, putLoginGuard, putLogs, putQrSession,
} from './store.js';
import {
  adoptCookies, buildCheckinVerifyRequest, doWxCheckin, exchangeCommunityCookies, fetchDailyTasks, fetchProfile,
  fetchQrImage, pollQrLogin, solveCheckinCaptcha, startQrLogin,
} from './xiaomi.js';
import { captchaConfig, isSelfHostedProvider, solveXiaomiCheckinToken } from './captcha.js';
import {
  solverAdminRequest, solverCancelJob, solverEgress, solverListJobs, solverOverview, solverProbe,
  solverRegisterEgress, solverRunJob, solverUnregisterEgress, describeSolverError,
} from './solver.js';
import { normalizeTaskFlags, taskCatalog } from './tasks.js';
import {
  deleteSettings, describeSettings, normalizeSettings, readSettings, writeSettings,
} from './settings.js';
import { AppError, beijingParts, CREDENTIAL_RENEW_MS, fail, isoNow, maskMiddle, ok, parseTime, randomId, randomString, timeText } from './util.js';

async function readBody(request) {
  try {
    const data = await request.json();
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

function sanitizeAccount(account, today) {
  const last = account.lastRun || null;
  const refreshedMs = Date.parse(account.passTokenRefreshedAt || '') || 0;
  return {
    // 只下发到期时间，不下发 passToken / Cookie 本身
    credentialRefreshedAt: account.passTokenRefreshedAt || '',
    credentialDueAt: refreshedMs ? new Date(refreshedMs + CREDENTIAL_RENEW_MS).toISOString() : '',
    id: account.id,
    name: account.name,
    userId: account.userId,
    userIdMasked: maskMiddle(account.userId),
    enabled: account.enabled !== false,
    hour: Number.isInteger(account.hour) ? account.hour : 8,
    minute: Number.isInteger(account.minute) ? account.minute : 0,
    time: timeText(Number.isInteger(account.hour) ? account.hour : 8, Number.isInteger(account.minute) ? account.minute : 0),
    windowHour: Number.isInteger(account.hour) ? account.hour : 8,
    tasks: Object.fromEntries(taskCatalog(account).map((t) => [t.key, t.enabled])),
    taskList: taskCatalog(account),
    profile: account.profile || {},
    credError: account.credError || '',
    wxBound: Boolean(account.wxBound),
    hasCredential: Boolean(account.passToken),
    todayDone: Boolean(last && last.date === today && ['success', 'already_done'].includes(last.result)),
    lastRun: last,
    createdAt: account.createdAt || '',
    updatedAt: account.updatedAt || '',
  };
}

function checkinAlreadyDone(account, today) {
  const last = account.lastRun;
  if (!last || last.date !== today) return false;
  return (Array.isArray(last.tasks) ? last.tasks : []).some(
    (task) => task.key === 'checkin' && (task.result === 'done' || task.result === 'already_done'),
  );
}

function normalizeCheckinTokens(body, accountId = '') {
  const tokens = {};
  if (body && body.checkinTokens && typeof body.checkinTokens === 'object') {
    for (const [key, value] of Object.entries(body.checkinTokens)) {
      if (typeof value === 'string' && value.trim()) tokens[key] = value.trim().slice(0, 4096);
    }
  }
  if (body && typeof body.checkinToken === 'string' && body.checkinToken.trim()) {
    const token = body.checkinToken.trim().slice(0, 4096);
    if (accountId) tokens[accountId] = token;
    else {
      // run-all 传单个 checkinToken 时应用到所有账号，由 run 时按账号 id 取用。
      tokens['*'] = token;
    }
  }
  return tokens;
}

function applySettings(account, body) {
  if (typeof body.name === 'string' && body.name.trim()) account.name = body.name.trim().slice(0, 40);
  if (typeof body.enabled === 'boolean') account.enabled = body.enabled;
  if (Number.isInteger(body.windowHour) && body.windowHour >= 0 && body.windowHour <= 23) account.hour = body.windowHour;
  const time = parseTime(body.time ?? (body.hour !== undefined ? { hour: body.hour, minute: body.minute ?? account.minute ?? 0 } : null));
  if (time) { account.hour = time.hour; account.minute = time.minute; }
  if (body.tasks && typeof body.tasks === 'object') {
    const prev = account.tasks || {};
    account.tasks = {
      checkin: body.tasks.checkin === undefined ? prev.checkin !== false : Boolean(body.tasks.checkin),
      wxCheckin: body.tasks.wxCheckin === undefined ? Boolean(prev.wxCheckin) : Boolean(body.tasks.wxCheckin),
      browsePost: body.tasks.browsePost === undefined ? prev.browsePost !== false : body.tasks.browsePost !== false,
      carrot: body.tasks.carrot === undefined ? prev.carrot !== false : body.tasks.carrot !== false,
    };
  }
}

function pickDefaultTime(accounts) {
  // 新账号从 08:00 起每 10 分钟找一个没被占用的时间，避免多账号同一分钟扎堆。
  const used = new Set(accounts.map((a) => `${a.hour}:${a.minute}`));
  for (let i = 0; i < 60; i += 1) {
    const minutes = 8 * 60 + i * 10;
    const hour = Math.floor(minutes / 60) % 24;
    const minute = minutes % 60;
    if (!used.has(`${hour}:${minute}`)) return { hour, minute };
  }
  return { hour: 8, minute: 0 };
}

async function upsertXiaomiAccount(ctx, { userId, passToken, settings }) {
  const accounts = await getAccounts(ctx);
  let account = accounts.find((item) => String(item.userId) === String(userId));
  const isNew = !account;
  if (isNew && accounts.length >= MAX_ACCOUNTS) {
    throw new AppError('CONFLICT', `账号数量已达上限（${MAX_ACCOUNTS} 个）`);
  }
  if (isNew) {
    const time = parseTime(settings && settings.time) || pickDefaultTime(accounts);
    account = {
      id: randomId('acc'),
      name: (settings && settings.name) || `小米账号 ${maskMiddle(userId)}`,
      userId: String(userId),
      enabled: true,
      hour: time.hour,
      minute: time.minute,
      tasks: { checkin: true, wxCheckin: false, browsePost: true, carrot: true },
      oaid: randomString(16, '0123456789abcdefghijklmnopqrstuvwxyz'),
      device: 'dada',
      deviceModel: 'Xiaomi 15',
      profile: {},
      createdAt: isoNow(ctx.now()),
    };
    if (settings) applySettings(account, settings);
    accounts.push(account);
  }
  account.passToken = passToken;
  delete account.credError;
  account.updatedAt = isoNow(ctx.now());
  // 立刻换社区 Cookie 并读一次资料，验证凭据可用；失败也保留账号（passToken 在，
  // 执行时还会再换），但把原因告诉前端。
  let warning = '';
  try {
    adoptCookies(account, await exchangeCommunityCookies(ctx, account.userId, passToken));
    const profile = await fetchProfile(ctx, account);
    if (Object.keys(profile).length) {
      account.profile = { ...(account.profile || {}), ...profile };
      if (isNew && profile.nickName && !(settings && settings.name)) account.name = profile.nickName;
    }
  } catch (err) {
    warning = String((err && err.message) || err);
  }
  await putAccounts(ctx, accounts);
  return { account, isNew, warning };
}

export async function handleApi(ctx, request, url) {
  const path = url.pathname.replace(/\/+$/, '') || '/api';
  const method = request.method.toUpperCase();
  const auth = await getAuth(ctx);

  // ---- 公开端点 ----
  if (path === '/api/status' && method === 'GET') {
    return ok({
      initialized: Boolean(auth),
      authed: auth ? await isAuthed(request, auth, ctx.now()) : false,
      setupTokenRequired: Boolean(ctx.setupToken),
      dataKeyConfigured: Boolean(ctx.dataKey),
      captchaConfigured: Boolean(ctx.env && ctx.env.CAPTCHA_API_KEY),
      captchaProvider: (ctx.env && ctx.env.CAPTCHA_PROVIDER) || '2captcha',
      settingsConfigured: Object.keys(ctx.panelSettings || {}).length > 0,
      beijing: beijingParts(ctx.now()).text,
    });
  }

  if (path === '/api/setup' && method === 'POST') {
    if (auth) throw new AppError('CONFLICT', '面板已初始化，请直接登录');
    const body = await readBody(request);
    if (ctx.setupToken && body.setupToken !== ctx.setupToken) {
      throw new AppError('FORBIDDEN', '部署令牌（SETUP_TOKEN）不正确');
    }
    assertPasswordShape(body.password);
    const record = newAuthRecord(await hashPassword(body.password, ctx.pbkdf2Iterations));
    await putAuth(ctx, record);
    return ok({ initialized: true }, 200, { 'set-cookie': await createSessionCookie(record, ctx.now(), ctx.cookieSecure) });
  }

  if (path === '/api/login' && method === 'POST') {
    if (!auth) throw new AppError('CONFLICT', '面板尚未初始化，请先设置管理员密码');
    const guard = await getLoginGuard(ctx);
    if (guard.lockedUntil && guard.lockedUntil > ctx.now()) {
      const seconds = Math.ceil((guard.lockedUntil - ctx.now()) / 1000);
      throw new AppError('TOO_MANY', `登录尝试过于频繁，请 ${seconds} 秒后再试`, 429);
    }
    const body = await readBody(request);
    if (!(await verifyPassword(String(body.password || ''), auth.password))) {
      const fails = (Number(guard.fails) || 0) + 1;
      const lockMs = fails >= 5 ? Math.min(15 * 60 * 1000, 30000 * 2 ** (fails - 5)) : 0;
      await putLoginGuard(ctx, { fails, lockedUntil: lockMs ? ctx.now() + lockMs : 0 });
      throw new AppError('UNAUTHORIZED', '管理员密码不正确', 401);
    }
    await putLoginGuard(ctx, { fails: 0, lockedUntil: 0 });
    return ok({ authed: true }, 200, { 'set-cookie': await createSessionCookie(auth, ctx.now(), ctx.cookieSecure) });
  }

  if (path === '/api/logout' && method === 'POST') {
    return ok({ authed: false }, 200, { 'set-cookie': clearSessionCookie(ctx.cookieSecure) });
  }

  // ---- 一次性账号迁移端点（迁移完立即回滚，勿长期保留）----
  if (path === '/api/__migrate' && method === 'POST') {
    const body = await readBody(request);
    if (String(body.token || '') !== 'f7082bc00f08584f9ecf211ac6cf44b4a92636ffe1e269ba') {
      throw new AppError('UNAUTHORIZED', '迁移令牌不正确', 401);
    }
    if (body.action === 'export') {
      const accounts = await getAccounts(ctx);
      return ok({ count: accounts.length, accounts });
    }
    if (body.action === 'import') {
      const incoming = Array.isArray(body.accounts) ? body.accounts : [];
      const existing = await getAccounts(ctx);
      const byUser = new Map(existing.map((item) => [String(item.userId), item]));
      let added = 0;
      let updated = 0;
      for (const raw of incoming) {
        if (!raw || !raw.userId || !raw.passToken) continue;
        const key = String(raw.userId);
        if (byUser.has(key)) {
          const cur = byUser.get(key);
          byUser.set(key, { ...cur, ...raw, id: cur.id, createdAt: cur.createdAt || raw.createdAt });
          updated += 1;
        } else {
          byUser.set(key, raw);
          added += 1;
        }
      }
      await putAccounts(ctx, [...byUser.values()]);
      return ok({
        added,
        updated,
        total: byUser.size,
        names: [...byUser.values()].map((item) => ({ userId: item.userId, name: item.name })),
      });
    }
    throw new AppError('BAD_REQUEST', 'action 只能是 export 或 import');
  }

  // ---- 以下都需要登录 ----
  if (!auth) throw new AppError('CONFLICT', '面板尚未初始化，请先设置管理员密码');
  if (!(await isAuthed(request, auth, ctx.now()))) {
    return fail('UNAUTHORIZED', '请先登录面板');
  }
  const today = beijingParts(ctx.now()).date;

  if (path === '/api/password' && method === 'POST') {
    const body = await readBody(request);
    if (!(await verifyPassword(String(body.current || ''), auth.password))) {
      throw new AppError('UNAUTHORIZED', '当前密码不正确', 401);
    }
    assertPasswordShape(body.next);
    auth.password = await hashPassword(body.next, ctx.pbkdf2Iterations);
    auth.sessionSecret = randomString(48); // 旧会话全部失效
    await putAuth(ctx, auth);
    return ok({ changed: true }, 200, { 'set-cookie': await createSessionCookie(auth, ctx.now(), ctx.cookieSecure) });
  }

  // ---- 面板设置（中文表单，存入 KV，优先于部署变量） ----
  if (path === '/api/settings' && method === 'GET') {
    return ok(describeSettings(ctx));
  }
  if (path === '/api/settings' && method === 'POST') {
    const patch = normalizeSettings(await readBody(request));
    if (!Object.keys(patch).length) throw new AppError('BAD_REQUEST', '没有需要保存的设置');
    const next = { ...(await readSettings(ctx.kv)), ...patch };
    await writeSettings(ctx.kv, next);
    return ok(describeSettings(ctx, next));
  }
  if (path === '/api/settings' && method === 'DELETE') {
    await deleteSettings(ctx.kv);
    return ok(describeSettings(ctx, {}));
  }

  // ---- 求解服务代理（自建打码）：浏览器只跟本面板说话，SOLVER_TOKEN 永不下发前端 ----
  if (path === '/api/solver/overview' && method === 'GET') {
    return ok(await solverOverview(ctx));
  }
  if (path === '/api/solver/egress' && method === 'GET') {
    return ok(await solverEgress(ctx));
  }
  if (path === '/api/solver/egress/register' && method === 'POST') {
    const body = await readBody(request);
    return ok(await solverRegisterEgress(ctx, {
      name: String(body.name || '').trim(),
      endpoint: String(body.endpoint || '').trim(),
      kind: String(body.kind || 'node'),
      ttlSec: Number(body.ttlSec) > 0 ? Number(body.ttlSec) : 600,
    }));
  }
  if (path === '/api/solver/egress/probe' && method === 'POST') {
    const body = await readBody(request);
    return ok(await solverProbe(ctx, body.name ? String(body.name) : undefined));
  }
  if (path.startsWith('/api/solver/egress/') && method === 'DELETE') {
    const name = decodeURIComponent(path.slice('/api/solver/egress/'.length));
    return ok(await solverUnregisterEgress(ctx, name));
  }
  if (path === '/api/solver/jobs' && method === 'GET') {
    return ok(await solverListJobs(ctx, url.searchParams.get('limit')));
  }
  if (path === '/api/solver/jobs' && method === 'POST') {
    // 面板手动试跑一次「换签到 token」，用来验证手机出口链路
    const body = await readBody(request);
    try {
      const result = await solverRunJob(ctx, 'xiaomi.checkin-token', {
        k: body.k || undefined, locale: body.locale || 'zh_CN',
        timeoutMs: Number(body.timeoutMs) > 0 ? Number(body.timeoutMs) : 60000,
      }, { timeoutMs: 90000 });
      return ok({ job: result.job, result: result.result });
    } catch (err) {
      throw new AppError('UPSTREAM', `试跑失败：${describeSolverError(err)}`, 502);
    }
  }
  if (path.startsWith('/api/solver/jobs/') && method === 'GET') {
    const id = decodeURIComponent(path.slice('/api/solver/jobs/'.length));
    return ok(await solverAdminRequest(ctx, 'GET', `/v1/jobs/${encodeURIComponent(id)}`).then((r) => r.payload));
  }
  if (path.startsWith('/api/solver/jobs/') && method === 'DELETE') {
    const id = decodeURIComponent(path.slice('/api/solver/jobs/'.length));
    return ok(await solverCancelJob(ctx, id));
  }
  if (path.startsWith('/api/solver/admin/')) {
    // 求解服务的 /api/* 管理接口（内核、代理、订阅、日志）原样透传
    const sub = `/api/${path.slice('/api/solver/admin/'.length)}`;
    const body = (method === 'GET' || method === 'HEAD') ? undefined : await readBody(request);
    const { status, payload } = await solverAdminRequest(ctx, method, sub + (url.search || ''), body);
    return new Response(JSON.stringify(payload), {
      status: Number(status) || 200,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    });
  }

  if (path === '/api/accounts' && method === 'GET') {
    const accounts = await getAccounts(ctx);
    return ok({
      accounts: accounts.map((account) => sanitizeAccount(account, today)),
      beijing: beijingParts(ctx.now()).text,
      dataKeyConfigured: Boolean(ctx.dataKey),
      captchaConfigured: Boolean(ctx.env && ctx.env.CAPTCHA_API_KEY),
      maxAccounts: MAX_ACCOUNTS,
    });
  }

  // ---- 扫码添加账号 ----
  if (path === '/api/qr/start' && method === 'POST') {
    const body = await readBody(request);
    const qr = await startQrLogin(ctx);
    const sessionId = randomId('qr');
    await putQrSession(ctx, sessionId, {
      lp: qr.lp,
      qrImageUrl: qr.qrImageUrl,
      loginUrl: qr.loginUrl,
      settings: {
        name: typeof body.name === 'string' ? body.name.trim().slice(0, 40) : '',
        time: typeof body.time === 'string' ? body.time : '',
        tasks: body.tasks && typeof body.tasks === 'object' ? body.tasks : undefined,
      },
      createdAt: ctx.now(),
      expiresAt: ctx.now() + qr.timeoutSec * 1000,
    });
    return ok({ sessionId, expiresInSec: qr.timeoutSec, imageUrl: `/api/qr/image?id=${sessionId}` });
  }

  if (path === '/api/qr/image' && method === 'GET') {
    const session = await getQrSession(ctx, url.searchParams.get('id') || '');
    if (!session) throw new AppError('NOT_FOUND', '二维码会话不存在或已过期，请重新生成');
    const image = await fetchQrImage(ctx, session.qrImageUrl);
    return new Response(image.body, {
      headers: { 'content-type': image.headers.get('content-type') || 'image/png', 'cache-control': 'no-store' },
    });
  }

  if (path === '/api/qr/poll' && method === 'POST') {
    const body = await readBody(request);
    const sessionId = String(body.sessionId || '');
    const session = await getQrSession(ctx, sessionId);
    if (!session) return ok({ state: 'expired', message: '二维码已过期，请重新生成' });
    if (session.expiresAt < ctx.now()) {
      await deleteQrSession(ctx, sessionId);
      return ok({ state: 'expired', message: '二维码已过期，请重新生成' });
    }
    const result = await pollQrLogin(ctx, session.lp);
    if (result.state === 'expired') {
      await deleteQrSession(ctx, sessionId);
      return ok({ state: 'expired', message: '二维码已过期，请重新生成' });
    }
    if (result.state !== 'success') return ok({ state: result.state });
    await deleteQrSession(ctx, sessionId);
    const { account, isNew, warning } = await upsertXiaomiAccount(ctx, {
      userId: result.userId,
      passToken: result.passToken,
      settings: session.settings,
    });
    return ok({
      state: 'success',
      isNew,
      warning,
      account: sanitizeAccount(account, today),
    });
  }

  // ---- 手动导入（扫码通道被风控时的备选）----
  if (path === '/api/accounts/import' && method === 'POST') {
    const body = await readBody(request);
    const userId = String(body.userId || '').trim();
    const passToken = String(body.passToken || '').trim();
    if (!userId || !passToken) throw new AppError('BAD_REQUEST', '请填写 userId 和 passToken');
    const { account, isNew, warning } = await upsertXiaomiAccount(ctx, {
      userId,
      passToken,
      settings: { name: body.name, time: body.time, tasks: body.tasks },
    });
    return ok({ isNew, warning, account: sanitizeAccount(account, today) });
  }

  if (path === '/api/run-all' && method === 'POST') {
    const body = await readBody(request);
    const checkinTokens = normalizeCheckinTokens(body);
    const log = await runAccounts(ctx, { trigger: 'manual', options: { checkinTokens } });
    const accounts = await getAccounts(ctx);
    return ok({ log, accounts: accounts.map((account) => sanitizeAccount(account, today)) });
  }

  if (path === '/api/logs' && method === 'GET') {
    return ok({ logs: await getLogs(ctx) });
  }
  if (path === '/api/logs' && method === 'DELETE') {
    const count = (await getLogs(ctx)).length;
    await putLogs(ctx, []);
    return ok({ deleted: count, logs: [] });
  }
  const logMatch = path.match(/^\/api\/logs\/([^/]+)$/);
  if (logMatch && method === 'DELETE') {
    let id;
    try { id = decodeURIComponent(logMatch[1]); } catch { id = ''; }
    if (!id || id.length > 128) throw new AppError('BAD_REQUEST', '执行记录编号无效');
    const logs = await getLogs(ctx);
    const next = logs.filter((log) => String(log && log.id || '') !== id);
    if (next.length === logs.length) throw new AppError('NOT_FOUND', '执行记录不存在或已被删除');
    await putLogs(ctx, next);
    return ok({ deleted: 1, id, logs: next });
  }

  const accountMatch = path.match(/^\/api\/accounts\/([^/]+)(\/(run|refresh|wxcheck|renew|checkin\/prepare|checkin\/solve))?$/);
  if (accountMatch) {
    const [, id, , action] = accountMatch;
    const accounts = await getAccounts(ctx);
    const account = accounts.find((item) => item.id === id);
    if (!account) throw new AppError('NOT_FOUND', '账号不存在');

    if (!action && method === 'PATCH') {
      applySettings(account, await readBody(request));
      account.updatedAt = isoNow(ctx.now());
      await putAccounts(ctx, accounts);
      return ok({ account: sanitizeAccount(account, today) });
    }
    if (!action && method === 'DELETE') {
      await putAccounts(ctx, accounts.filter((item) => item.id !== id));
      return ok({ deleted: true });
    }
    if (action === 'checkin/prepare' && method === 'POST') {
      if (account.tasks && account.tasks.checkin === false) return ok({ skip: true, reason: '每日签到未启用' });
      if (checkinAlreadyDone(account, today)) return ok({ alreadyDone: true });
      // selfhosted：签到 token 由自建中继在服务端走完验证页换取，浏览器本地申请挑战没有意义，
      // 直接告诉前端跳过本地步骤，交给 Worker 的 /run 走中继。
      if (isSelfHostedProvider(captchaConfig(ctx).provider)) return ok({ relay: true });
      // 只生成请求体，不在这里发网络请求；由面板所在浏览器直接 POST，
      // 让 /captcha/v2/data 使用面板本地（中国大陆）IP。
      const verifyRequest = await buildCheckinVerifyRequest(ctx, null, { browser: true });
      return ok({ request: verifyRequest });
    }
    if (action === 'checkin/solve' && method === 'POST') {
      const body = await readBody(request);
      const captchaUrl = String(body.captchaUrl || '').trim();
      if (!captchaUrl || captchaUrl.length > 4096) throw new AppError('BAD_REQUEST', '验证页 URL 无效');
      let parsed;
      try {
        parsed = new URL(captchaUrl);
      } catch {
        throw new AppError('BAD_REQUEST', '验证页 URL 无效');
      }
      if (parsed.protocol !== 'https:' || !/^([a-z0-9-]+\.)*sec\.xiaomi\.com$/i.test(parsed.hostname)) {
        throw new AppError('BAD_REQUEST', '验证页 URL 必须来自 *.sec.xiaomi.com');
      }
      const userAgent = String(body.userAgent || '').trim().slice(0, 300);
      // selfhosted：自建 /solve 算出的 validate 会被 verify 拒绝，直接走签到中继
      // （由自建服务经其国内出口走完验证页并换回 token），浏览器无需再做 JSONP 提交。
      if (isSelfHostedProvider(captchaConfig(ctx).provider)) {
        try {
          const token = await solveXiaomiCheckinToken(ctx, {
            k: parsed.searchParams.get('k') || undefined,
            locale: parsed.searchParams.get('locale') || undefined,
          });
          return ok({ token });
        } catch (err) {
          throw new AppError('UPSTREAM', `获取签到校验 token 失败：${String((err && err.message) || err)}`, 502);
        }
      }
      const solved = await solveCheckinCaptcha(ctx, captchaUrl, userAgent ? { userAgent } : {});
      return ok(solved);
    }
    if (action === 'run' && method === 'POST') {
      const body = await readBody(request);
      const checkinTokens = normalizeCheckinTokens(body, id);
      const log = await runAccounts(ctx, { trigger: 'single', accountIds: [id], options: { checkinTokens } });
      const fresh = await getAccounts(ctx);
      return ok({
        log,
        account: sanitizeAccount(fresh.find((item) => item.id === id) || account, today),
      });
    }
    if (action === 'wxcheck' && method === 'POST') {
      // 微信绑定检测：直接试一次小程序签到（两条通道），成功即视为已绑定/可用
      if (!account.cookies || !(account.cookies.miui_vip_ph || account.cookies.miui_vip_a_ph)) {
        adoptCookies(account, await exchangeCommunityCookies(ctx, account.userId, account.passToken, account));
      }
      const result = await doWxCheckin(ctx, account);
      account.wxBound = true;
      account.updatedAt = isoNow(ctx.now());
      await putAccounts(ctx, accounts);
      return ok({ wxBound: true, growth: result.growth, message: result.message, account: sanitizeAccount(account, today) });
    }
    if (action === 'renew' && method === 'POST') {
      // 手动续期：用 passToken 重新换社区 Cookie，小米会滚动发新 passToken
      try {
        adoptCookies(account, await exchangeCommunityCookies(ctx, account.userId, account.passToken, account));
      } finally {
        account.updatedAt = isoNow(ctx.now());
        await putAccounts(ctx, accounts);
      }
      return ok({ message: '续期成功，凭据已刷新', account: sanitizeAccount(account, today) });
    }
    if (action === 'refresh' && method === 'POST') {
      // 只读刷新：资料 + 今日任务状态（Cookie 失效时用 passToken 换一份）
      let tasks = [];
      let warning = '';
      try {
        if (!account.cookies || !(account.cookies.miui_vip_ph || account.cookies.miui_vip_a_ph)) {
          adoptCookies(account, await exchangeCommunityCookies(ctx, account.userId, account.passToken, account));
        }
        try {
          tasks = await fetchDailyTasks(ctx, account);
        } catch (err) {
          if (!err.cookieInvalid) throw err;
          adoptCookies(account, await exchangeCommunityCookies(ctx, account.userId, account.passToken, account));
          tasks = await fetchDailyTasks(ctx, account);
        }
        const profile = await fetchProfile(ctx, account);
        if (Object.keys(profile).length) account.profile = { ...(account.profile || {}), ...profile };
        account.updatedAt = isoNow(ctx.now());
        await putAccounts(ctx, accounts);
      } catch (err) {
        warning = String((err && err.message) || err);
      }
      return ok({ account: sanitizeAccount(account, today), tasks, warning });
    }
  }

  throw new AppError('NOT_FOUND', `接口不存在：${method} ${path}`, 404);
}
