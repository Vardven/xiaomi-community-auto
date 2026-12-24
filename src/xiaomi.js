// 小米账号扫码登录 + 小米社区（MIUI VIP）每日任务接口。
//
// 接口来源：社区任务接口为小米社区 App / H5（web.vip.miui.com）实际调用的
// api.vip.miui.com 接口（App 端 miui_vip_ph 会话），公开开源项目长期使用同一套；
// 扫码登录为 account.xiaomi.com 官方长轮询扫码（passport），多个开源项目在用。
// 2026-12-16 实测：扫码接口可正常下发二维码图片与长轮询地址；
// 社区任务接口未登录返回 401，接口仍在线。小米随时可能调整接口/风控，
// 失败原因会原样进执行日志，不要把「接口变了」误判成账号问题。

import {
  solveGeetest, solveRecaptchaEnterprise, solveXiaomiCheckinToken, captchaConfig, isSelfHostedProvider,
} from './captcha.js';
import {
  AppError, bytesToBase64, cookieHeader, parseSetCookies, parseXiaomiJson, randomString, sleep,
} from './util.js';

const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0';
const COMMUNITY_UA = 'Mozilla/5.0 (Linux; Android 17; 24129PN74C Build/CP2A.260605.016; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/152.0.7977.54 Mobile Safari/537.36 XiaoMi/MiuiBrowser/4.3 vipaccount/dev.260301';
const CAPTCHA_UA = 'Mozilla/5.0 (Linux; Android 17; 24129PN74C Build/CP2A.260605.016; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/152.0.7977.54 Mobile Safari/537.36XiaoMi/HybridView/ app/vipaccount/dev.260301';
const API_BASE = 'https://api.vip.miui.com';
const ALPHA_API_BASE = 'https://api-alpha.vip.miui.com';
// 小米验证页 m.js 内置的 reCAPTCHA Enterprise sitekey（t=4 可见 / t=5 不可见）。
const RECAPTCHA_SITE_KEYS = {
  4: '6LeBM0ocAAAAAEwYcFUjtxpVbs-0rnbSVXBBXmh4',
  5: '6LeGW00cAAAAAG92ZOn8W3YAcy3jJifCuhy5iDvg',
};

async function fetchWithTimeout(ctx, url, init = {}, timeoutMs = 25000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await ctx.fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function parseCaptchaJson(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return JSON.parse(trimmed);
  const match = trimmed.match(/^[^(]*\((.*)\)\s*;?\s*$/s);
  if (match) return JSON.parse(match[1]);
  throw new Error(`验证服务返回无法解析：${trimmed.slice(0, 160)}`);
}

async function captchaJsonp(ctx, url, params, headers) {
  const query = new URLSearchParams(params);
  query.set('callback', `miVerify_${Date.now()}${Math.floor(Math.random() * 100000)}`);
  const response = await fetchWithTimeout(ctx, `${url}?${query.toString()}`, { method: 'GET', headers });
  return { status: response.status, data: parseCaptchaJson(await response.text()) };
}

// ================= 扫码登录 =================

// passport 扫码的固定参数（account.xiaomi.com 登录页同款）。
const QR_QUERY = {
  _group: 'DEFAULT',
  _qrsize: '240',
  qs: '?callback=https%3A%2F%2Faccount.xiaomi.com%2Fsts%3Fsign%3DZvAtJIzsDsFe60LdaPa76nNNP58%253D%26followup%3Dhttps%253A%252F%252Faccount.xiaomi.com%252Fpass%252Fauth%252Fsecurity%252Fhome%26sid%3Dpassport&sid=passport&_group=DEFAULT',
  bizDeviceType: '',
  callback: 'https://account.xiaomi.com/sts?sign=ZvAtJIzsDsFe60LdaPa76nNNP58=&followup=https://account.xiaomi.com/pass/auth/security/home&sid=passport',
  _hasLogo: 'false',
  theme: '',
  sid: 'passport',
  needTheme: 'false',
  showActiveX: 'false',
  serviceParam: '{"checkSafePhone":false,"checkSafeAddress":false,"lsrp_score":0.0}',
  _locale: 'zh_CN',
  _sign: '2&V1_passport&BUcblfwZ4tX84axhVUaw8t6yi2E=',
};

/**
 * 向小米申请一张扫码登录二维码。
 * 返回 { qrImageUrl（小米下发的 PNG 地址）, loginUrl（手机浏览器打开可授权）, lp（长轮询地址，只存服务端）, timeoutSec }
 */
export async function startQrLogin(ctx) {
  const params = new URLSearchParams({ ...QR_QUERY, _dc: String(ctx.now()) });
  let response;
  try {
    response = await fetchWithTimeout(ctx, `https://account.xiaomi.com/longPolling/loginUrl?${params}`, {
      headers: { 'user-agent': DESKTOP_UA, referer: 'https://account.xiaomi.com/', accept: 'application/json, text/plain, */*' },
    });
  } catch (err) {
    throw new AppError('UPSTREAM', `向小米申请二维码失败：${String((err && err.message) || err)}`, 502);
  }
  const data = parseXiaomiJson(await response.text());
  if (!data || !data.qr || !data.lp) {
    const hint = data && (data.desc || data.description || data.message);
    throw new AppError('UPSTREAM', `小米未下发二维码${hint ? `（${hint}）` : ''}，可能是当前出口 IP 被风控，稍后再试或改用手动导入`, 502);
  }
  return {
    qrImageUrl: data.qr,
    loginUrl: data.loginUrl || '',
    lp: data.lp,
    timeoutSec: Number(data.timeout) > 0 ? Number(data.timeout) : 300,
  };
}

/** 拉取二维码 PNG（服务端代理，前端不直连小米图片地址）。 */
export async function fetchQrImage(ctx, qrImageUrl) {
  const response = await fetchWithTimeout(ctx, qrImageUrl, { headers: { 'user-agent': DESKTOP_UA } });
  if (!response.ok) throw new AppError('UPSTREAM', '二维码图片拉取失败，请重新生成', 502);
  return response;
}

/**
 * 长轮询一次扫码状态。小米的 lp 接口会挂住请求直到扫码/确认/超时，
 * 这里给单次轮询 25 秒上限，超时按「等待扫码」返回，前端继续下一轮。
 * code: 0 成功（带 userId/passToken）/ 700 等待扫码 / 701 已扫码待确认 / 702 已过期
 */
export async function pollQrLogin(ctx, lp) {
  let response;
  try {
    response = await fetchWithTimeout(ctx, lp, {
      headers: { 'user-agent': DESKTOP_UA, referer: 'https://account.xiaomi.com/', accept: 'application/json, text/plain, */*' },
    }, 25000);
  } catch {
    return { state: 'waiting' };
  }
  const data = parseXiaomiJson(await response.text());
  if (!data) return { state: 'waiting' };
  if (data.code === 0 && data.passToken && data.userId) {
    return { state: 'success', userId: String(data.userId), passToken: data.passToken, ssecurity: data.ssecurity || '' };
  }
  if (data.code === 701) return { state: 'scanned' };
  if (data.code === 702) return { state: 'expired' };
  return { state: 'waiting' };
}

// ================= passToken 换社区 Cookie =================

/**
 * 用小米账号 passToken 走社区 App 端 SSO 跳转链，换取社区 Cookie
 * （含 miui_vip_ph / miui_vip_serviceToken 等任务接口必需项）。
 * 手动跟跳转并收集 Set-Cookie；跳转中若小米滚动续期了 passToken，一并带回。
 */
export async function exchangeCommunityCookies(ctx, userId, passToken, account = null) {
  const dest = encodeURIComponent('https://web.vip.miui.com/page/info/mio/mio/checkIn');
  const deviceId = `wb_${String(userId)}midaily`.slice(0, 19);
  const accountCookies = { userId: String(userId), passToken, deviceId };
  const strategies = [
    {
      name: 'alpha',
      url: `https://api-alpha.vip.miui.com/page/login?destUrl=${encodeURIComponent('https://web.vip.miui.com/page/info/mio/mio/checkIn?app_version=dev.230904')}&time=${ctx.now()}`,
      ua: DESKTOP_UA,
      cookiesFromHop: 1,
    },
    {
      name: 'app',
      url: `${API_BASE}/page/login?destUrl=${dest}&time=${ctx.now()}`,
      ua: COMMUNITY_UA,
      cookiesFromHop: 0,
    },
    {
      name: 'sid',
      url: 'https://account.xiaomi.com/pass/serviceLogin?sid=miui_vip_a&_locale=zh_CN',
      ua: COMMUNITY_UA,
      cookiesFromHop: 0,
    },
  ];
  const debug = [];
  for (const strategy of strategies) {
    const collected = {};
    let url = strategy.url;
    for (let hop = 0; hop < 8; hop += 1) {
      let response;
      try {
        response = await fetchWithTimeout(ctx, url, {
          headers: {
            'user-agent': strategy.ua,
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'accept-language': 'zh-CN,zh;q=0.9',
            referer: 'https://web.vip.miui.com/',
            ...(hop >= strategy.cookiesFromHop
              ? { cookie: cookieHeader({ ...accountCookies, ...collected }) }
              : {}),
          },
          redirect: 'manual',
        });
      } catch (err) {
        debug.push(`${strategy.name}${hop}:ERR`);
        break;
      }
      const setCookies = parseSetCookies(response.headers);
      Object.assign(collected, setCookies);
      const location = response.headers.get('location');
      try { await response.text(); } catch { /* ignore */ }
      const here = new URL(url);
      debug.push(
        `${strategy.name}${hop}:${response.status} ${here.hostname}${here.pathname}` +
        `[${Object.keys(setCookies).join(',')}]` +
        (location ? `->${new URL(location, url).hostname}${new URL(location, url).pathname}` : ''),
      );
      if (!location) break;
      url = new URL(location, url).toString();
      if (collected.miui_vip_ph && collected.miui_vip_serviceToken) break;
      if ((collected.miui_vip_ph || collected.miui_vip_a_ph) && new URL(url).hostname === 'web.vip.miui.com') break;
    }
    if (!collected.miui_vip_ph && collected.miui_vip_a_ph) collected.miui_vip_ph = collected.miui_vip_a_ph;
    if (collected.miui_vip_ph) {
      // 拿到 ph 不等于能用：用每日任务接口验一遍，不行就换下一条通道
      for (const base of [ALPHA_API_BASE, API_BASE]) {
        try {
          await fetchDailyTasks(ctx, { cookies: collected, oaid: 'midailyvalidate0', apiBase: base });
          debug.push(`${strategy.name}:validate-ok(${new URL(base).hostname})`);
          // 仅在整条链路验证通过后，才同步滚动续期后的 passToken。
          // 被踢回登录页时小米同样会 Set-Cookie 一个新 passToken，失败路径绝不能覆盖账号原凭据。
          if (collected.passToken && account) account.passToken = collected.passToken;
          collected._apiBase = base;
          return collected;
        } catch (err) {
          debug.push(`${strategy.name}:validate-fail(${new URL(base).hostname}:${String((err && err.message) || err).slice(0, 30)})`);
        }
      }
    }
  }
  throw new AppError(
    'UPSTREAM',
    `换取社区 Cookie 失败，凭据可能已失效，请重新扫码添加该账号（跳转链：${debug.join(' | ')}）`,
    502,
  );
}

// ================= 社区任务接口 =================

function communityHeaders(account) {
  const alpha = account.apiBase === ALPHA_API_BASE;
  return {
    'user-agent': COMMUNITY_UA,
    accept: 'application/json',
    origin: alpha ? 'https://web-alpha.vip.miui.com' : 'https://web.vip.miui.com',
    referer: alpha ? 'https://web-alpha.vip.miui.com/' : 'https://web.vip.miui.com/',
    'x-requested-with': 'com.xiaomi.vipaccount',
    'accept-language': 'zh-CN,zh;q=0.9',
    cookie: cookieHeader(Object.fromEntries(
      Object.entries(account.cookies || {}).filter(([k]) => k.startsWith('miui_vip') || k.startsWith('wx_vip') || k === 'cUserId'),
    )),
  };
}

function commonParams(account, pathname) {
  const params = new URLSearchParams({
    ref: 'vipAccountShortcut',
    pathname,
    version: 'dev.260301',
    miui_version: 'OS4.0.4.0.XOCCNXM',
    android_version: '17',
    oaid: account.oaid || randomString(16, '0123456789abcdefghijklmnopqrstuvwxyz'),
    device: account.device || 'dada',
    restrict_imei: '',
    miui_big_version: 'V816',
    model: account.deviceModel || 'Xiaomi 15',
    androidVersion: '17',
    miuiBigVersion: 'V816',
  });
  const ph = account.cookies && (account.cookies.miui_vip_ph || account.cookies.miui_vip_a_ph);
  if (ph) params.set('miui_vip_ph', ph);
  if (account.cookies && account.cookies.miui_vip_a_ph) params.set('miui_vip_a_ph', account.cookies.miui_vip_a_ph);
  return params;
}

async function communityJson(ctx, account, path, init = {}) {
  const response = await fetchWithTimeout(ctx, `${account.apiBase || API_BASE}${path}`, {
    ...init,
    headers: { ...communityHeaders(account), ...(init.headers || {}) },
  });
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }
  return { status: response.status, data, text };
}

function apiMessage(data, fallback) {
  if (!data) return fallback;
  return data.message || data.msg || data.desc || (data.entity && data.entity.message) || (data.data && data.data.message) || fallback;
}

function apiSuccess(data) {
  if (!data) return false;
  const status = data.status ?? data.code;
  return status === 0 || status === 200 || data.message === 'success' || data.message === '成功';
}

/** 每日任务列表：[{name, desc, done}]，接口异常时抛错（带上游 message）。 */
export async function fetchDailyTasks(ctx, account) {
  const params = commonParams(account, '/mio/checkIn');
  params.set('fromPop', '0');
  let lastErr;
  // 拉任务列表是只读 GET：Worker 出口偶发 20s 超时（The operation was aborted）时自动重试一次。
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const { status, data } = await communityJson(ctx, account, `/mtop/planet/vip/member/getCheckinPageCakeList?${params}`);
      if (status === 401 || (data && data.code === 401)) {
        const err = new AppError('UPSTREAM', '社区 Cookie 已失效', 502);
        err.cookieInvalid = true;
        throw err;
      }
      if (!apiSuccess(data)) {
        throw new AppError('UPSTREAM', `获取每日任务失败：${apiMessage(data, `HTTP ${status}`)}`, 502);
      }
      const groups = Array.isArray(data.entity) ? data.entity : (Array.isArray(data.data) ? data.data : []);
      const tasks = [];
      for (const group of groups) {
        const title = group && group.head && group.head.title;
        if (title !== '每日任务' && title !== '其他任务') continue;
        for (const item of group.data || []) {
          tasks.push({
            name: String(item.title || ''),
            desc: String(item.desc || ''),
            done: String(item.showType) === '0' || item.jumpText === '已签到' || item.jumpText === '已完成',
          });
        }
      }
      return tasks;
    } catch (err) {
      lastErr = err;
      // 业务/风控拒绝（AppError）不重试；超时、网络中断、响应解析失败才重试一次。
      if (err instanceof AppError) throw err;
      if (attempt >= 2) throw err;
      await sleep(600 + Math.floor(Math.random() * 500));
    }
  }
  throw lastErr;
}

/** 个人信息：昵称、成长值、等级称号（拿不到就返回空对象，不抛错）。 */
export async function fetchProfile(ctx, account) {
  try {
    const { data } = await communityJson(ctx, account, '/mtop/planet/vip/homepage/mineInfo');
    const userInfo = data && data.entity && data.entity.userInfo;
    if (!userInfo || String(userInfo.userId) === '-1') return {};
    const grow = (userInfo.vipInfo && userInfo.vipInfo.growPointInfo) || {};
    const level = userInfo.userGrowLevelInfo || {};
    return {
      nickName: userInfo.miNikeName || userInfo.miNickName || '',
      point: Number.isFinite(Number(grow.points)) ? Number(grow.points) : (Number(level.point) || null),
      title: level.title || '',
      avatar: userInfo.avatar || userInfo.headImg || '',
    };
  } catch {
    return {};
  }
}

// ---- 签到的人机校验 token（verify.sec.xiaomi.com）----
// 签到接口要求带一个行为校验 token：把环境数据 AES-CBC 加密、随机密钥 RSA 加密后
// 交给校验服务，正常返回 token；触发极验时返回验证页 URL，解析 gt/challenge 后
// 调打码平台（2Captcha）过验证，再提交 validate/seccode 换取 token。

const VERIFY_RSA_N = BigInt('0xaf17cd2e4b8043f0581f3933570b6e83ed1a6e661105508449c4b31b12483ac7f157372ea9a28ef3b1f6a36c0171a703ddb44784c8d3921484ab13e343f1445ee27571d6e6af7f9bdc4411eb07ff71870cc76e3af3f43256843b0400cb48f79c421b6018e965902f9c2d837a31ddf85228ba53e5497f4a74abfb1ac544d9be147691af5fa89e3ee82e9c3a084879c8cc61034721a356f9e48aba77c5b17554f907cc0f4ab610cf70a36d1a2e7a2cdb8c83cd18e1f4725ceb17ebdfb8d196fd7f6e81bf10004c1bd1674e6df9c56ad54749f0ddca5817b199835dd089c4bf67012c49de07c9ba00aee3312413ef2b725daf8652db76e937471abd6389b01a9957');
const VERIFY_RSA_E = 65537n;

/** RSA PKCS#1 v1.5 公钥加密（WebCrypto 不支持该填充，用 BigInt 模幂实现）。 */
export function rsaPkcs1Encrypt(messageBytes) {
  const k = 256; // 2048 bit
  const psLength = k - messageBytes.length - 3;
  if (psLength < 8) throw new Error('RSA 明文过长');
  const em = new Uint8Array(k);
  em[0] = 0x00;
  em[1] = 0x02;
  let filled = 0;
  while (filled < psLength) {
    const chunk = crypto.getRandomValues(new Uint8Array(psLength - filled));
    for (const byte of chunk) {
      if (byte !== 0 && filled < psLength) { em[2 + filled] = byte; filled += 1; }
    }
  }
  em[2 + psLength] = 0x00;
  em.set(messageBytes, 3 + psLength);
  let m = 0n;
  for (const byte of em) m = (m << 8n) | BigInt(byte);
  // 模幂（平方乘）
  let result = 1n;
  let base = m % VERIFY_RSA_N;
  let exp = VERIFY_RSA_E;
  while (exp > 0n) {
    if (exp & 1n) result = (result * base) % VERIFY_RSA_N;
    base = (base * base) % VERIFY_RSA_N;
    exp >>= 1n;
  }
  const out = new Uint8Array(k);
  let value = result;
  for (let i = k - 1; i >= 0; i -= 1) {
    out[i] = Number(value & 0xffn);
    value >>= 8n;
  }
  return out;
}

async function aesCbcEncrypt(keyText, plainText) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(keyText), 'AES-CBC', false, ['encrypt']);
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-CBC', iv: new TextEncoder().encode('0102030405060708') },
    key,
    new TextEncoder().encode(plainText),
  );
  return bytesToBase64(new Uint8Array(cipher));
}

/**
 * 行为校验明文（JSON）：模拟在社区 App 签到页停留 1.5~3.5 秒后点击签到的环境数据。
 * 字段口径与当前 App 端一致（type=1、uid 优先用账号 cUserId、nonce.r 为随机大整数）；
 * 旧的 type=0 空环境格式已被校验服务以 invalid data 拒绝（2026-12 实测）。
 */
export function buildVerifyPayload(nowMs, uid = '') {
  const startMs = nowMs - (1500 + Math.floor(Math.random() * 2000));
  const href = 'https://web.vip.miui.com/page/info/mio/mio/checkIn?app_version=dev.260301';
  const sha1Empty = 'da39a3ee5e6b4b0d3255bfef95601890afd80709';
  const env = {
    p1: '0.1', p2: 'mobile', p3: 'Linux aarch64', p4: 'Gecko', p5: 'zh-CN',
    p6: 'Netscape', p7: 'Mozilla', p8: true, p9: CAPTCHA_UA, p10: 480,
    p11: startMs, p12: 400, p13: 889, p14: 400, p15: 889, p16: 400, p17: 889,
    p18: href, p19: '', p20: sha1Empty, p21: [], p22: 0, p23: sha1Empty, p24: [],
    p25: '7aa15835f0fb66193cee09677a16773e39acee87',
    p26: '49cef82d48f24a7d036c4ce9344570dd3a09e71c',
    p27: '', p28: '', p29: 8 + Math.floor(Math.random() * 28), p30: '', p31: '',
    p32: '0.74', p33: [], p34: href,
  };
  const action = {};
  for (let i = 1; i <= 14; i += 1) action[`a${i}`] = i === 1 ? [400, 889] : [];
  return JSON.stringify({
    type: 1,
    startTs: startMs,
    endTs: nowMs,
    env,
    action,
    force: false,
    talkBack: false,
    uid: uid || '',
    nonce: { t: Math.floor(nowMs / 1000), r: Math.floor(Math.random() * 9007199254740991) },
    version: '2.0',
    scene: 'GROW_UP_CHECKIN',
  });
}

/**
 * 生成 /captcha/v2/data 的请求（RSA 加密的 AES key + AES 加密的行为 payload）。
 * browser=true 时只返回浏览器允许手动设置的请求头，交给面板所在浏览器直接 POST，
 * 这样 /captcha/v2/data 会从面板本地 IP 发出，更容易拿到中国大陆常见的极验题型。
 */
export async function buildCheckinVerifyRequest(ctx, account = null, { withCookie = false, browser = false } = {}) {
  const key = randomString(16, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz1234567890!@#$%^&*()-=_+~`{}[]|:<>?/.');
  const uid = account ? String((account.cookies && account.cookies.cUserId) || account.cUserId || account.userId || '') : '';
  const payload = buildVerifyPayload(ctx.now(), uid);
  const body = new URLSearchParams({
    s: bytesToBase64(rsaPkcs1Encrypt(new TextEncoder().encode(bytesToBase64(new TextEncoder().encode(key))))),
    d: await aesCbcEncrypt(key, payload),
    a: 'GROW_UP_CHECKIN',
  });
  const headers = browser
    ? {
        'content-type': 'application/x-www-form-urlencoded',
        'x-requested-with': 'com.xiaomi.vipaccount',
      }
    : {
        'user-agent': CAPTCHA_UA,
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'https://web.vip.miui.com',
        referer: 'https://web.vip.miui.com/',
        'x-requested-with': 'com.xiaomi.vipaccount',
      };
  if (!browser && withCookie && account) {
    const cookie = cookieHeader({ userId: account.userId, passToken: account.passToken, ...(account.cookies || {}) });
    if (cookie) headers.cookie = cookie;
  }
  const params = new URLSearchParams({
    k: '3dc42a135a8d45118034d1ab68213073',
    locale: 'zh_CN',
    _t: String(ctx.now()),
  });
  return {
    url: `https://verify.sec.xiaomi.com/captcha/v2/data?${params}`,
    method: 'POST',
    headers,
    body: body.toString(),
  };
}

function parseCaptchaTarget(rawUrl) {
  const rawCaptchaUrl = String(rawUrl).replace(/&amp;/g, '&');
  let captchaUrl;
  try {
    captchaUrl = new URL(rawCaptchaUrl, 'https://verify.sec.xiaomi.com');
  } catch {
    const err = new AppError('UPSTREAM', `签到触发人机校验，但验证页 URL 无法解析：${rawCaptchaUrl}`, 502);
    err.captcha = true;
    err.captchaUrl = rawCaptchaUrl;
    throw err;
  }
  return {
    rawCaptchaUrl,
    t: Number(captchaUrl.searchParams.get('t') || 0),
    k: captchaUrl.searchParams.get('k') || '3dc42a135a8d45118034d1ab68213073',
    locale: captchaUrl.searchParams.get('locale') || 'zh_CN',
    e: captchaUrl.searchParams.get('e') || '',
    c: captchaUrl.searchParams.get('c') || captchaUrl.searchParams.get('gt') || '',
    l: captchaUrl.searchParams.get('l') || captchaUrl.searchParams.get('challenge') || '',
    action: captchaUrl.searchParams.get('a') || 'default',
  };
}

function verifyCookieFor(ctx, account) {
  // 默认不把账号 Cookie 发给 verify 服务：实测带 Cookie 时更容易返回 reCAPTCHA
  // Enterprise（t=4/5），而自建服务只支持极验 GeeTest。需要尝试 Cookie 信任路径时设
  // CHECKIN_VERIFY_COOKIE=1。
  if (!account || !ctx.env || ctx.env.CHECKIN_VERIFY_COOKIE !== '1') return '';
  return cookieHeader({ userId: account.userId, passToken: account.passToken, ...(account.cookies || {}) });
}

/**
 * 调打码服务解决小米验证页，返回提交验证所需的 JSONP 地址和参数。
 * 浏览器本地验证和 Worker 验证共用这一层。
 */
export async function solveCheckinCaptcha(ctx, captchaUrl, { userAgent = CAPTCHA_UA } = {}) {
  const target = parseCaptchaTarget(captchaUrl);
  const { rawCaptchaUrl, t, k, locale, e, c, l, action } = target;
  try {
    if (t === 4 || t === 5) {
      // t=4 可见 reCAPTCHA Enterprise，t=5 不可见；sitekey 来自验证页 m.js。
      const g = await solveRecaptchaEnterprise(ctx, {
        siteKey: RECAPTCHA_SITE_KEYS[t],
        pageUrl: rawCaptchaUrl,
        userAgent,
        invisible: t === 5,
        action: t === 5 ? action : '',
      });
      return {
        verifyUrl: 'https://verify.sec.xiaomi.com/captcha/v2/recaptcha/verify',
        params: { k, locale, e, g, type: String(t) },
      };
    }
    if (c && l) {
      // t=1/2/6/7/8/9/10 等 GeeTest v3 验证（滑块、点选、图标点选）。
      const solution = await solveGeetest(ctx, {
        gt: c,
        challenge: l,
        pageUrl: rawCaptchaUrl,
        userAgent,
      });
      return {
        verifyUrl: 'https://verify.sec.xiaomi.com/captcha/v2/gt/dk/verify',
        params: {
          k,
          locale,
          e,
          challenge: solution.challenge || l,
          seccode: solution.seccode,
        },
      };
    }
    const err = new AppError(
      'UPSTREAM',
      `签到触发人机校验，但验证类型不支持（t=${t || '未知'}，缺少 c/l）：${rawCaptchaUrl}`,
      502,
    );
    err.captcha = true;
    err.captchaUrl = rawCaptchaUrl;
    err.captchaStage = 'solve';
    throw err;
  } catch (err) {
    err.captcha = true;
    err.captchaUrl = rawCaptchaUrl;
    err.captchaStage = err.captchaStage || 'solve';
    throw err;
  }
}

export async function fetchCheckinToken(ctx, account = null) {
  // 自建求解服务：Worker/服务器出口若在境外，小米会按出口 IP 返回 t=4 reCAPTCHA
  // （极验点选解不出来），因此交给自建服务经中国大陆出口走完整验证页并直接换回 token。
  if (isSelfHostedProvider(captchaConfig(ctx).provider)) {
    try {
      return await solveXiaomiCheckinToken(ctx, {
        k: '3dc42a135a8d45118034d1ab68213073',
        locale: 'zh_CN',
      });
    } catch (err) {
      const wrapped = new AppError(
        'UPSTREAM',
        `获取签到校验 token 失败：${String((err && err.message) || err)}`,
        502,
      );
      wrapped.captcha = true;
      wrapped.captchaStage = 'solve';
      throw wrapped;
    }
  }
  async function requestData(acct, withCookie) {
    const request = await buildCheckinVerifyRequest(ctx, acct, { withCookie });
    const response = await fetchWithTimeout(ctx, request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
    });
    const data = parseXiaomiJson(await response.text());
    const inner = (data && (data.data || data.entity)) || {};
    return { response, data, inner };
  }

  const firstCookie = verifyCookieFor(ctx, account);
  let attempt = await requestData(account, Boolean(firstCookie));
  let usedCookie = Boolean(firstCookie);
  let usedAccount = account;
  if (attempt.inner.result && attempt.inner.token) return attempt.inner.token;
  if (!attempt.inner.url) {
    throw new AppError('UPSTREAM', `获取签到校验 token 失败：${apiMessage(attempt.data, `HTTP ${attempt.response.status}`)}`, 502);
  }

  let target = parseCaptchaTarget(attempt.inner.url);
  // 自建服务只支持极验 GeeTest。如果小米返回 reCAPTCHA Enterprise（t=4/5），
  // 先尝试不带账号 Cookie / 不带 uid 重新申请一次挑战，尽量拿回极验题型。
  if (isSelfHostedProvider(captchaConfig(ctx).provider) && (target.t === 4 || target.t === 5)) {
    const retries = [];
    if (usedCookie) retries.push({ account, withCookie: false });
    if (account) retries.push({ account: null, withCookie: false });
    for (const plan of retries) {
      try {
        const retry = await requestData(plan.account, plan.withCookie);
        if (retry.inner.result && retry.inner.token) return retry.inner.token;
        if (!retry.inner.url) continue;
        const retryTarget = parseCaptchaTarget(retry.inner.url);
        if (!(retryTarget.t === 4 || retryTarget.t === 5) && retryTarget.c && retryTarget.l) {
          attempt = retry;
          usedCookie = plan.withCookie;
          usedAccount = plan.account;
          target = retryTarget;
          break;
        }
      } catch { /* 保留第一次的验证结果 */ }
    }
  }

  const { rawCaptchaUrl } = target;
  const verifyHeaders = {
    'user-agent': CAPTCHA_UA,
    origin: 'https://web.vip.miui.com',
    referer: 'https://web.vip.miui.com/',
    'x-requested-with': 'com.xiaomi.vipaccount',
  };
  if (usedCookie && usedAccount) {
    const cookie = verifyCookieFor(ctx, usedAccount);
    if (cookie) verifyHeaders.cookie = cookie;
  }

  const solved = await solveCheckinCaptcha(ctx, rawCaptchaUrl, { userAgent: CAPTCHA_UA });
  const verifyPath = new URL(solved.verifyUrl).pathname;
  const verifyParams = solved.params;

  let verifyStatus = 0;
  let verifyData;
  try {
    // 验证页 m.js 用 JSONP（GET + callback=miVerify_xxx）提交结果。
    const result = await captchaJsonp(
      ctx,
      `https://verify.sec.xiaomi.com${verifyPath}`,
      verifyParams,
      verifyHeaders,
    );
    verifyStatus = result.status;
    verifyData = result.data;
  } catch (err) {
    const wrapped = new AppError('UPSTREAM', `提交人机校验结果失败：${String((err && err.message) || err)}`, 502);
    wrapped.captcha = true;
    wrapped.captchaUrl = rawCaptchaUrl;
    wrapped.captchaStage = 'verify';
    throw wrapped;
  }
  const verifyInner = (verifyData && (verifyData.data || verifyData.entity)) || {};
  const token = (verifyInner && verifyInner.token) || (verifyData && verifyData.token) || '';
  if (token) return token;
  const err = new AppError(
    'UPSTREAM',
    `签到人机校验未通过：${apiMessage(verifyData, `HTTP ${verifyStatus}`)}`,
    502,
  );
  err.captcha = true;
  err.captchaUrl = rawCaptchaUrl;
  err.captchaStage = 'verify';
  throw err;
}

// ---- 具体任务 ----

function growthOf(data) {
  const entity = data && data.entity;
  if (typeof entity === 'number') return entity;
  if (entity && Number.isFinite(Number(entity.score))) return Number(entity.score);
  if (data && Number.isFinite(Number(data.data))) return Number(data.data);
  return null;
}

async function postTaskForm(ctx, account, path, pathname, fields, { includePh = false } = {}) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.append(name, String(value));
  const ph = account.cookies && (account.cookies.miui_vip_ph || account.cookies.miui_vip_a_ph);
  if (includePh && ph) form.append('miui_vip_ph', ph);
  if (includePh && account.cookies && account.cookies.miui_vip_a_ph) {
    form.append('miui_vip_a_ph', account.cookies.miui_vip_a_ph);
  }
  const params = commonParams(account, pathname);
  const { status, data } = await communityJson(ctx, account, `${path}?${params}`, { method: 'POST', body: form });
  if (status === 401 || (data && data.code === 401)) {
    const err = new AppError('UPSTREAM', '社区 Cookie 已失效', 502);
    err.cookieInvalid = true;
    throw err;
  }
  if (!apiSuccess(data)) {
    throw new AppError('UPSTREAM', apiMessage(data, `HTTP ${status}`), 502);
  }
  return { growth: growthOf(data), message: apiMessage(data, '成功') };
}

/** 每日签到。传入浏览器本地验证得到的 token 时直接使用，不再请求 verify。 */
export async function doCheckin(ctx, account, checkinToken = '') {
  const provided = String(checkinToken || '').trim();
  const token = provided || await fetchCheckinToken(ctx, account);
  return postTaskForm(ctx, account, '/mtop/planet/vip/user/checkinV2', '/mio/checkIn', { token }, { includePh: true });
}

/**
 * 浏览帖子超过 10 秒：先从推荐流取一篇真实帖子、打开详情、报浏览计数，
 * 真实停留 12~15 秒后再上报完成动作，与在 App 里看帖的节奏一致。
 * 取帖/详情失败时退化为直接等待后上报（旧口径），不因推荐流异常整项失败。
 */
export async function doBrowsePost(ctx, account, waitMs = null) {
  const ph = account.cookies && (account.cookies.miui_vip_ph || account.cookies.miui_vip_a_ph);
  try {
    const guessParams = commonParams(account, '/mio/homePage');
    guessParams.set('aid', '');
    guessParams.set('after', '0');
    guessParams.set('limit', '10');
    const guess = await communityJson(ctx, account, `/api/community/home/guesslike?${guessParams}`);
    const records = (guess.data && guess.data.entity && guess.data.entity.records) || [];
    const post = records.find((item) => item && item.id);
    if (post) {
      const detailParams = commonParams(account, '/mio/detail');
      detailParams.set('postId', String(post.id));
      detailParams.set('fromBoardId', '');
      await communityJson(ctx, account, `/api/community/post/v2/detail?${detailParams}`);
      const cntParams = commonParams(account, '/mio/detail');
      const cntForm = new FormData();
      cntForm.append('postId', String(post.id));
      if (ph) cntForm.append('miui_vip_ph', ph);
      await communityJson(ctx, account, `/api/community/post/detail/view/cnt?${cntParams}`, { method: 'POST', body: cntForm });
    }
  } catch {
    // 推荐流只是为了让浏览更真实，失败不阻断任务本身
  }
  const wait = waitMs === null ? 12000 + Math.floor(Math.random() * 3000) : waitMs;
  if (wait > 0) await sleep(wait);
  return postTaskForm(
    ctx,
    account,
    '/mtop/planet/vip/member/addCommunityGrowUpPointByActionV2',
    '/mio/detail',
    { action: 'BROWSE_POST_10S' },
    { includePh: true },
  );
}


/**
 * 微信小程序签到（额外成长值）：App 签到触发人机校验时的补充通道，
 * 本身不需要校验 token。需要账号曾在小米社区微信小程序登录过，
 * 否则 SSO 拿不到 wx_vip_ph，会如实报错。
 */
export async function doWxCheckin(ctx, account) {
  // 通道一（旧版 WxSign 口径）：用社区 Cookie 直接上报 WECHAT_CHECKIN_TASK，
  // 不需要账号在微信小程序登录过。两个接口域名都试。
  const aPh = account.cookies && (account.cookies.miui_vip_a_ph || account.cookies.miui_vip_ph);
  const errors = [];
  if (aPh) {
    for (const base of [API_BASE, ALPHA_API_BASE]) {
      try {
        const params = new URLSearchParams({ miui_vip_a_ph: aPh, miui_vip_ph: aPh });
        const response = await fetchWithTimeout(
          ctx,
          `${base}/mtop/planet/vip/member/addCommunityGrowUpPointByActionV2?${params}`,
          {
            method: 'POST',
            headers: {
              ...communityHeaders({ ...account, apiBase: base }),
              'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
            },
            body: new URLSearchParams({ action: 'WECHAT_CHECKIN_TASK' }).toString(),
          },
        );
        const data = parseXiaomiJson(await response.text());
        if (apiSuccess(data)) {
          return { growth: growthOf(data), message: apiMessage(data, '成功') };
        }
        errors.push(`${new URL(base).hostname}:${apiMessage(data, `HTTP ${response.status}`)}`);
      } catch (err) {
        errors.push(`${new URL(base).hostname}:${String((err && err.message) || err).slice(0, 40)}`);
      }
    }
  }
  // 通道二：微信小程序 SSO 换 wx_vip_ph 后走小程序签到接口
  try {
    return await doWxCheckinViaSso(ctx, account);
  } catch (err) {
    errors.push(`sso:${String((err && err.message) || err).slice(0, 60)}`);
  }
  throw new AppError('UPSTREAM', `小程序签到失败：${errors.join(' | ')}`, 502);
}

async function doWxCheckinViaSso(ctx, account) {

  let wxPh = account.cookies && account.cookies.wx_vip_ph;
  if (!wxPh) {
    const headers = {
      'user-agent': 'Mozilla/5.0 (Linux; Android 17; 24129PN74C Build/CP2A.260605.016; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/152.0.7977.54 Mobile Safari/537.36 XWEB/1300259 MMWEBSDK/20241103 MicroMessenger/8.0.55.2780 MiniProgramEnv/android',
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'zh-CN,zh;q=0.9',
      referer: 'https://servicewechat.com/wx240a4a764023c444/80/page-frame.html',
    };
    let url = 'https://account.xiaomi.com/pass/serviceLogin?sid=wx_vip&_locale=zh_CN';
    const collected = {};
    for (let hop = 0; hop < 8; hop += 1) {
      const response = await fetchWithTimeout(ctx, url, {
        headers: {
          ...headers,
          cookie: cookieHeader({ userId: account.userId, passToken: account.passToken, ...collected }),
        },
        redirect: 'manual',
      });
      Object.assign(collected, parseSetCookies(response.headers));
      const location = response.headers.get('location');
      try { await response.text(); } catch { /* ignore */ }
      if (!location) break;
      url = new URL(location, url).toString();
      if (collected.wx_vip_ph && collected.wx_vip_serviceToken) break;
    }
    if (!collected.wx_vip_ph) {
      throw new AppError('UPSTREAM', '小程序签到未登录：请先在微信打开一次小米社区小程序登录该账号', 502);
    }
    account.cookies = { ...(account.cookies || {}), ...collected };
    if (collected.passToken) account.passToken = collected.passToken;
    wxPh = collected.wx_vip_ph;
  }
  const wxHeaders = {
    'user-agent': 'Mozilla/5.0 (Linux; Android 17; 24129PN74C Build/CP2A.260605.016; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/152.0.7977.54 Mobile Safari/537.36 XWEB/1300259 MMWEBSDK/20241103 MicroMessenger/8.0.55.2780 MiniProgramEnv/android',
    accept: 'application/json, text/plain, */*',
    origin: 'https://servicewechat.com',
    referer: 'https://servicewechat.com/wx240a4a764023c444/80/page-frame.html',
    cookie: cookieHeader(Object.fromEntries(
      Object.entries(account.cookies || {}).filter(([k]) => k.startsWith('miui_vip') || k.startsWith('wx_vip') || k === 'cUserId'),
    )),
  };
  const qs = new URLSearchParams({ wx_vip_ph: wxPh });
  // 先看小程序签到页状态，已签就不再重复上报
  try {
    const page = await fetchWithTimeout(ctx, `${API_BASE}/mtop/planet/wechat/checkin/mypagedata?${qs}`, { headers: wxHeaders });
    const pageData = parseXiaomiJson(await page.text());
    const items = (pageData && pageData.entity && pageData.entity.data) || [];
    const signItem = items.find((item) => item && item.title === '每日签到');
    const buttons = (signItem && signItem.buttons) || [];
    if (buttons.some((btn) => String(btn.showType) === '0' || btn.button === '已签到')) {
      return { growth: 0, message: '小程序今日已签到' };
    }
  } catch {
    // 状态页读不到就直接尝试签到，由签到接口结果说话
  }
  const response = await fetchWithTimeout(
    ctx,
    `${API_BASE}/mtop/planet/wechat/member/addCommunityGrowUpPointByActionV2?${qs}`,
    {
      method: 'POST',
      headers: { ...wxHeaders, 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
      body: new URLSearchParams({ action: 'WECHAT_CHECKIN_TASK' }).toString(),
    },
  );
  const data = parseXiaomiJson(await response.text());
  if (!apiSuccess(data)) {
    throw new AppError('UPSTREAM', apiMessage(data, `HTTP ${response.status}`), 502);
  }
  return { growth: growthOf(data), message: apiMessage(data, '成功') };
}

/** 拔萝卜：POST /api/carrot/pull，奖励是金币不是成长值。 */
export async function doCarrotPull(ctx, account) {
  const params = commonParams(account, '/mio/carrot');
  const form = new FormData();
  const ph = account.cookies && (account.cookies.miui_vip_a_ph || account.cookies.miui_vip_ph);
  if (ph) { form.append('miui_vip_ph', ph); form.append('miui_vip_a_ph', ph); }
  const { status, data } = await communityJson(ctx, account, `/api/carrot/pull?${params}`, { method: 'POST', body: form });
  if (!apiSuccess(data)) {
    throw new Error(`拔萝卜失败：${apiMessage(data, `HTTP ${status}`)}`);
  }
  const entity = (data && data.entity) || {};
  const coin = Number(entity.awardCoinCount) || 0;
  const money = entity.header && entity.header.moneyCount;
  if (coin > 0) return { growth: 0, message: `金币 +${coin}${money !== undefined ? `（当前金币 ${money}）` : ''}` };
  const tip = entity.message || '今日已拔';
  return { growth: 0, message: tip };
}

export const TASK_DEFS = [
  {
    key: 'checkin',
    label: '每日签到',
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
    // 每日任务列表里一般没有这一项，match 只用于列表里出现时识别已完成
    match: (name) => name.includes('小程序'),
    run: (ctx, account) => doWxCheckin(ctx, account),
  },
  {
    key: 'browsePost',
    label: '浏览帖子超过10秒',
    match: (name) => name.includes('浏览帖子'),
    run: (ctx, account, options) => doBrowsePost(ctx, account, options && options.browseWaitMs),
  },
  {
    key: 'carrot',
    label: '拔萝卜',
    match: (name) => name.includes('萝卜'),
    run: (ctx, account) => doCarrotPull(ctx, account),
  }
];

/** 把换到的社区 Cookie 落到账号上，并同步小米滚动续期后的 passToken。 */
export function adoptCookies(account, cookies) {
  account.cookies = cookies || {};
  if (cookies && cookies._apiBase) {
    account.apiBase = cookies._apiBase;
    delete account.cookies._apiBase;
  }
  if (cookies && cookies.passToken) account.passToken = cookies.passToken;
  account.passTokenRefreshedAt = new Date().toISOString();
  if (cookies && cookies.cUserId) account.cUserId = cookies.cUserId;
  return account;
}
