// 临时调试模块：排查「小程序签到 / 检测并签到」为什么失败（用完即删）
import { getAccounts, putAccounts } from './store.js';
import { cookieHeader, parseSetCookies } from './util.js';
import { doWxCheckin } from './xiaomi.js';
import { keepaliveCredentials } from './run.js';

const WX_UA = 'Mozilla/5.0 (Linux; Android 17; 24129PN74C Build/CP2A.260605.016; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/152.0.7977.54 Mobile Safari/537.36 XWEB/1300259 MMWEBSDK/20241103 MicroMessenger/8.0.55.2780 MiniProgramEnv/android';
const COMMUNITY_UA = 'Mozilla/5.0 (Linux; Android 17; 24129PN74C Build/CP2A.260605.016; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/152.0.7977.54 Mobile Safari/537.36 XiaoMi/MiuiBrowser/4.3 vipaccount/dev.260301';

const clip = (text, n = 500) => String(text || '').slice(0, n);

async function trace(ctx, label, url, headers) {
  const steps = [];
  const collected = {};
  let current = url;
  for (let hop = 0; hop < 8; hop += 1) {
    let resp;
    try {
      resp = await ctx.fetch(current, {
        headers: { ...headers, cookie: cookieHeader({ ...headers.__cookies, ...collected }) },
        redirect: 'manual',
      });
    } catch (err) {
      steps.push(`${hop}:ERR ${String((err && err.message) || err)}`);
      break;
    }
    const sc = parseSetCookies(resp.headers);
    Object.assign(collected, sc);
    const loc = resp.headers.get('location');
    let body = '';
    try { body = await resp.text(); } catch { /* ignore */ }
    const u = new URL(current);
    steps.push(`${hop}:${resp.status} ${u.hostname}${u.pathname}[${Object.keys(sc).join(',')}]${loc ? ` -> ${loc.slice(0, 200)}` : ''}${hop === 0 ? ` body=${clip(body, 200)}` : ''}`);
    if (!loc) break;
    current = new URL(loc, current).toString();
    if (collected.wx_vip_ph && collected.wx_vip_serviceToken) break;
  }
  return { label, steps, cookieKeys: Object.keys(collected), wxPh: collected.wx_vip_ph || '', wxToken: collected.wx_vip_serviceToken || '', collected };
}

export async function debugWx(ctx, opts = {}) {
  const accounts = await getAccounts(ctx);
  const out = [];
  if (opts && opts.keepalive) {
    const orig = new Map(accounts.map((a) => [a.id, a.passTokenRefreshedAt || '']));
    const forced = accounts.map((a) => ({ ...a, passTokenRefreshedAt: '' }));
    const keep = await keepaliveCredentials(ctx, forced);
    const failed = new Set(keep.filter((r) => !r.ok).map((r) => r.accountId));
    for (const a of forced) if (failed.has(a.id)) a.passTokenRefreshedAt = orig.get(a.id) || '';
    if (failed.size) await putAccounts(ctx, forced);
    out.push({ keepalive: keep });
  }
  for (const account of accounts) {
    const rec = {
      name: account.name,
      userId: account.userId,
      apiBase: account.apiBase || '',
      cookieKeys: Object.keys(account.cookies || {}),
      wxBound: Boolean(account.wxBound),
      wxDoneDate: account.wxDoneDate || '',
      refreshedAt: account.passTokenRefreshedAt || '',
    };
    // ---- 通道一：社区 Cookie 直接上报 WECHAT_CHECKIN_TASK ----
    const aPh = account.cookies && (account.cookies.miui_vip_a_ph || account.cookies.miui_vip_ph);
    rec.channel1 = [];
    for (const base of ['https://api.vip.miui.com', 'https://api-alpha.vip.miui.com']) {
      const alpha = base.includes('alpha');
      try {
        const qs = new URLSearchParams({ miui_vip_a_ph: aPh || '', miui_vip_ph: aPh || '' });
        const resp = await ctx.fetch(`${base}/mtop/planet/vip/member/addCommunityGrowUpPointByActionV2?${qs}`, {
          method: 'POST',
          headers: {
            'user-agent': COMMUNITY_UA,
            accept: 'application/json',
            origin: alpha ? 'https://web-alpha.vip.miui.com' : 'https://web.vip.miui.com',
            referer: alpha ? 'https://web-alpha.vip.miui.com/' : 'https://web.vip.miui.com/',
            'x-requested-with': 'com.xiaomi.vipaccount',
            'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
            cookie: cookieHeader(Object.fromEntries(Object.entries(account.cookies || {}).filter(([k]) => k.startsWith('miui_vip') || k.startsWith('wx_vip') || k === 'cUserId'))),
          },
          body: 'action=WECHAT_CHECKIN_TASK',
        });
        rec.channel1.push({ base, status: resp.status, body: clip(await resp.text(), 400) });
      } catch (err) {
        rec.channel1.push({ base, error: String((err && err.message) || err) });
      }
    }
    // ---- 通道二：wx_vip SSO，几种变体都试一遍 ----
    rec.sso = [];
    const baseCookies = { userId: String(account.userId), passToken: account.passToken };
    const variants = [
      { label: 'wx_ua', url: 'https://account.xiaomi.com/pass/serviceLogin?sid=wx_vip&_locale=zh_CN', ua: WX_UA, cookies: baseCookies },
      { label: 'wx_ua+deviceId', url: 'https://account.xiaomi.com/pass/serviceLogin?sid=wx_vip&_locale=zh_CN', ua: WX_UA, cookies: { ...baseCookies, deviceId: `wb_${account.userId}midaily`.slice(0, 19) } },
      { label: 'wx_ua+json', url: 'https://account.xiaomi.com/pass/serviceLogin?sid=wx_vip&_locale=zh_CN&_json=true', ua: WX_UA, cookies: baseCookies },
      { label: 'community_ua', url: 'https://account.xiaomi.com/pass/serviceLogin?sid=wx_vip&_locale=zh_CN', ua: COMMUNITY_UA, cookies: baseCookies },
    ];
    for (const v of variants) {
      const r = await trace(ctx, v.label, v.url, {
        'user-agent': v.ua,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9',
        referer: 'https://servicewechat.com/wx240a4a764023c444/80/page-frame.html',
        __cookies: v.cookies,
      });
      rec.sso.push({ label: r.label, steps: r.steps, cookieKeys: r.cookieKeys, wxPh: Boolean(r.wxPh) });
      if (r.wxPh) {
        // 拿到 wx_vip_ph 时顺手看一眼前端状态页
        try {
          const page = await ctx.fetch(`https://api.vip.miui.com/mtop/planet/wechat/checkin/mypagedata?wx_vip_ph=${encodeURIComponent(r.wxPh)}`, {
            headers: {
              'user-agent': WX_UA,
              accept: 'application/json, text/plain, */*',
              origin: 'https://servicewechat.com',
              referer: 'https://servicewechat.com/wx240a4a764023c444/80/page-frame.html',
              cookie: cookieHeader({ ...account.cookies, ...r.collected }),
            },
          });
          rec.mypage = { status: page.status, body: clip(await page.text(), 500) };
        } catch (err) {
          rec.mypage = { error: String((err && err.message) || err) };
        }
      }
    }
    if (opts && opts.check) {
      try {
        const r = await doWxCheckin(ctx, account);
        rec.check = { ok: true, growth: r.growth, message: r.message };
      } catch (err) {
        rec.check = { ok: false, error: String((err && err.message) || err) };
      }
    }
    out.push(rec);
  }
  if (opts && opts.check) await putAccounts(ctx, accounts);
  return out;
}
