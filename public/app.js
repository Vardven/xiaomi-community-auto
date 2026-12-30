/* 小米社区每日任务面板前端（零构建） */
'use strict';

const $ = (id) => document.getElementById(id);
function beijingText(iso) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '';
  const d = new Date(t + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}
let accounts = [];
let qrPolling = false;
// 验证服务方式：selfhosted（自建求解服务，签到 token 由服务端中继换取）时，
// 前端不做「本地验证」这一步，点「立即执行」直接进入执行中。
let selfHosted = false;
// 续期失败后重新扫码的目标账号：扫码同一个账号时按 userId 覆盖凭据，不会重复添加
let qrRenewTarget = null;

// 账号展示方式：cards（卡片）/ list（列表），记住用户选择
const ACC_VIEW_KEY = 'midaily:acc-view';
let accView = 'cards';
try {
  const savedView = localStorage.getItem(ACC_VIEW_KEY);
  if (savedView === 'cards' || savedView === 'list') accView = savedView;
} catch (err) { /* 隐私模式 / 存储被禁用时忽略，用默认卡片视图 */ }

function applyAccView(view) {
  accView = view === 'list' ? 'list' : 'cards';
  const list = $('accountList');
  if (list) list.classList.toggle('view-list', accView === 'list');
  const head = $('accountListHead');
  if (head) head.hidden = accView !== 'list' || accounts.length === 0;
  document.querySelectorAll('[data-acc-view]').forEach((btn) => {
    btn.setAttribute('aria-pressed', btn.dataset.accView === accView ? 'true' : 'false');
  });
  try { localStorage.setItem(ACC_VIEW_KEY, accView); } catch (err) { /* ignore */ }
}

document.querySelectorAll('[data-acc-view]').forEach((btn) => {
  btn.addEventListener('click', () => applyAccView(btn.dataset.accView));
});
applyAccView(accView);

async function api(path, options = {}) {
  const response = await fetch(path, {
    method: options.method || 'GET',
    headers: options.body ? { 'content-type': 'application/json' } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await response.json().catch(() => null);
  if (!data || !data.ok) {
    const message = (data && data.error && data.error.message) || `请求失败（HTTP ${response.status}）`;
    const err = new Error(message);
    err.status = response.status;
    throw err;
  }
  return data.data;
}

function beijingToday() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function checkinAlreadyDone(account) {
  const last = account && account.lastRun;
  if (!last || last.date !== beijingToday()) return false;
  return (last.tasks || []).some(
    (task) => task.key === 'checkin' && (task.result === 'done' || task.result === 'already_done'),
  );
}

function jsonpVerify(baseUrl, params) {
  return new Promise((resolve, reject) => {
    const callback = `miVerify_${Date.now()}_${Math.floor(Math.random() * 1e9)}`;
    const url = new URL(baseUrl);
    for (const [key, value] of Object.entries(params || {})) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    url.searchParams.set('callback', callback);
    const script = document.createElement('script');
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      try { delete window[callback]; } catch { window[callback] = undefined; }
      if (script.parentNode) script.parentNode.removeChild(script);
    };
    window[callback] = (data) => { cleanup(); resolve(data); };
    script.onerror = () => { cleanup(); reject(new Error('小米验证接口加载失败')); };
    timer = setTimeout(() => { cleanup(); reject(new Error('小米验证超时')); }, 30000);
    script.src = url.toString();
    document.body.appendChild(script);
  });
}

// 手动执行时，用面板所在浏览器（中国大陆 IP）完成 /captcha/v2/data 与 JSONP 验证；
// 打码仍由 Worker 调 CAPTCHA_PROVIDER。返回的 token 交给 Worker 的 /run 接口。
async function browserCheckinToken(account) {
  if (!account) return '';
  if (account.tasks && account.tasks.checkin === false) return '';
  if (checkinAlreadyDone(account)) return '';
  const prep = await api(`/api/accounts/${account.id}/checkin/prepare`, { method: 'POST', body: {} });
  if (prep.skip || prep.alreadyDone) return '';
  // selfhosted 模式由服务端中继直接换 token，跳过浏览器本地申请挑战
  if (prep.relay) return '';
  const req = prep.request;
  if (!req || !req.url) throw new Error('面板未返回验证请求');
  const resp = await fetch(req.url, {
    method: req.method || 'POST',
    headers: req.headers,
    body: req.body,
    credentials: 'omit',
  });
  const json = await resp.json().catch(() => null);
  if (!resp.ok || !json) throw new Error(`小米验证接口 HTTP ${resp.status}`);
  const inner = (json.data || json.entity) || {};
  if (inner.result && inner.token) return String(inner.token);
  if (!inner.url) throw new Error(json.msg || '小米未返回验证页');
  const solved = await api(`/api/accounts/${account.id}/checkin/solve`, {
    method: 'POST',
    body: { captchaUrl: inner.url, userAgent: navigator.userAgent },
  });
  // selfhosted 下服务端直接返回签到 token（走签到中继），无需浏览器再做 JSONP 提交。
  if (solved && solved.token) return String(solved.token);
  const result = await jsonpVerify(solved.verifyUrl, solved.params);
  const verified = (result && (result.data || result.entity)) || {};
  const token = (verified && verified.token) || (result && result.token) || '';
  if (!token) throw new Error((result && result.msg) || '小米验证未通过');
  return String(token);
}

async function collectBrowserCheckinTokens(list, onProgress) {
  const tokens = {};
  for (let i = 0; i < list.length; i += 1) {
    const account = list[i];
    if (onProgress) onProgress(`本地验证 ${i + 1}/${list.length}…`);
    try {
      const token = await browserCheckinToken(account);
      if (token) tokens[account.id] = token;
    } catch (err) {
      console.warn('本地验证失败，交给 Worker 处理：', err);
      toast(`${account.name || '账号'} 本地验证失败：${err.message}`);
    }
  }
  return tokens;
}

function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.hidden = true; }, 3200);
}

// 复制文本：优先 Clipboard API，非安全上下文或权限被拒时退回 execCommand
async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* 退回 execCommand */ }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-1000px';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  return ok;
}

function esc(text) {
  return String(text ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

// 卡片上的执行结果只放一行短提示，括号里的细节（跳转链、接口名等）留给「执行记录」里的完整日志
function shortMessage(text, max = 64) {
  const s = String(text || '').replace(/（[^（）]*）/g, '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function windowRange(hour) {
  const h = Number(hour) || 0;
  return `${String(h).padStart(2, '0')}:00 – ${String((h + 1) % 24).padStart(2, '0')}:00`;
}

// 24 个整点时段 chip：任意容器里渲染一组，点选后把小时写回 hidden input
function renderHourGrid(gridId, inputId) {
  const grid = $(gridId);
  const input = $(inputId);
  if (!grid || !input) return;
  grid.innerHTML = Array.from({ length: 24 }, (_, h) =>
    `<button type="button" class="hour-chip" data-hour="${h}" aria-pressed="false">${String(h).padStart(2, '0')}–${String((h + 1) % 24).padStart(2, '0')}</button>`).join('');
  grid.addEventListener('click', (event) => {
    const chip = event.target.closest('.hour-chip');
    if (!chip) return;
    input.value = chip.dataset.hour;
    syncHourGrid(gridId, inputId);
  });
  syncHourGrid(gridId, inputId);
}

function syncHourGrid(gridId, inputId) {
  const grid = $(gridId);
  const input = $(inputId);
  if (!grid || !input) return;
  grid.querySelectorAll('.hour-chip').forEach((chip) => {
    const on = Number(chip.dataset.hour) === Number(input.value);
    chip.classList.toggle('is-active', on);
    chip.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

// 账号卡片上的时段选择弹层（单例，挂在 body 下）
let windowPopTarget = null;
function closeWindowPop() {
  const pop = document.getElementById('windowPop');
  if (pop) pop.hidden = true;
  windowPopTarget = null;
}
function ensureWindowPop() {
  let pop = document.getElementById('windowPop');
  if (pop) return pop;
  pop = document.createElement('div');
  pop.id = 'windowPop';
  pop.className = 'window-pop';
  pop.hidden = true;
  pop.innerHTML = `<div class="window-pop-head">选择每天的执行时段 <span class="muted">（北京时间）</span></div>
    <div class="window-pop-grid">${Array.from({ length: 24 }, (_, h) =>
      `<button type="button" class="wp-chip" data-hour="${h}">${String(h).padStart(2, '0')}–${String((h + 1) % 24).padStart(2, '0')}</button>`).join('')}</div>
    <div class="window-pop-foot muted">每天在这个 1 小时里随机挑一个时间执行</div>`;
  document.body.appendChild(pop);
  pop.addEventListener('click', async (event) => {
    const chip = event.target.closest('.wp-chip');
    if (!chip || !windowPopTarget) return;
    const id = windowPopTarget;
    const hour = Number(chip.dataset.hour);
    closeWindowPop();
    try {
      const data = await api(`/api/accounts/${id}`, { method: 'PATCH', body: { windowHour: hour } });
      replaceAccount(data.account);
      toast(`执行时段已改为 ${windowRange(hour)} 内随机`);
    } catch (err) { toast(err.message); }
  });
  document.addEventListener('click', (event) => {
    if (pop.hidden) return;
    if (pop.contains(event.target) || event.target.closest('.window-input')) return;
    closeWindowPop();
  });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeWindowPop(); });
  window.addEventListener('resize', closeWindowPop);
  return pop;
}
function openWindowPop(btn) {
  const pop = ensureWindowPop();
  const hour = Number(btn.dataset.hour || 0);
  windowPopTarget = btn.closest('.account-card').dataset.id;
  pop.querySelectorAll('.wp-chip').forEach((chip) => chip.classList.toggle('is-active', Number(chip.dataset.hour) === hour));
  pop.hidden = false;
  pop.style.left = '0px';
  pop.style.top = '0px';
  const rect = btn.getBoundingClientRect();
  const w = pop.offsetWidth;
  const h = pop.offsetHeight;
  let left = Math.min(rect.left, window.innerWidth - w - 12);
  let top = rect.bottom + 8;
  if (top + h > window.innerHeight - 12) top = Math.max(12, rect.top - h - 8);
  pop.style.left = `${Math.max(12, left)}px`;
  pop.style.top = `${top}px`;
}

function taskMark(result) {
  if (result === 'failed') return '✗';
  if (result === 'deferred') return '⏳';
  return '✓';
}

function resultBadge(account) {
  if (account.credError) return '<span class="badge badge-bad">凭据不可用</span>';
  if (!account.enabled) return '<span class="badge">已停用</span>';
  if (account.todayDone) return '<span class="badge badge-ok">今日已完成</span>';
  const last = account.lastRun;
  if (last && last.deferred) return '<span class="badge badge-warn">待续·额度用完</span>';
  if (last && last.result === 'partial') return '<span class="badge badge-warn">今日部分完成</span>';
  if (last && last.result === 'failed') return '<span class="badge badge-bad">上次失败</span>';
  return '<span class="badge">今日待执行</span>';
}

// 凭据到期：实测换到后约 24 小时失效，系统每 12 小时自动滚动续期一次
function credentialState(account) {
  const due = Date.parse(account.credentialDueAt || '');
  if (!Number.isFinite(due)) return { key: 'unknown', needRenew: false, tail: '点「续期」可刷新并重新计时' };
  const diff = due - Date.now();
  if (diff <= 0) return { key: 'expired', needRenew: true, tail: '已过期，点「续期」或重新扫码' };
  const hours = Math.ceil(diff / 3600000);
  if (hours <= 2) return { key: 'soon', needRenew: true, tail: `剩余约 ${hours} 小时，点「续期」立即刷新` };
  if (hours <= 8) return { key: 'soon', needRenew: false, tail: `剩余约 ${hours} 小时` };
  return { key: 'ok', needRenew: false, tail: `剩余约 ${hours} 小时` };
}

function credentialLine(account) {
  const state = credentialState(account);
  const when = state.key === 'unknown'
    ? '凭据到期时间：未知'
    : `凭据有效期至 ${beijingText(account.credentialDueAt)}`;
  const title = '凭据约 24 小时有效；系统每 12 小时自动续期一次，也可点「续期」立即刷新';
  return `<div class="cred-row cred-${state.key}" title="${title}">${esc(when)} · ${esc(state.tail)}</div>`;
}

function renewLine(account) {
  const r = account.lastRenew;
  if (!r || r.ok !== false) return '';
  const when = r.at ? beijingText(r.at) : '';
  const reason = String(r.error || '').slice(0, 80);
  return `<div class="cred-row cred-soon renew-fail" title="${esc(r.error || '')}">自动续期失败${when ? `（${esc(when)}）` : ''}：${esc(reason)}</div>`;
}

function renderSummary() {
  $('navAccountCount').textContent = String(accounts.length);
  const renewCount = accounts.filter((a) => credentialState(a).needRenew).length;
  $('overviewSummary').textContent = `共 ${accounts.length} 个账号 · 今日已完成 ${accounts.filter((a) => a.todayDone).length} 个`
    + (renewCount ? ` · ${renewCount} 个凭据待续期` : '');
}

function renderAccounts() {
  renderSummary();
  $('accountCount').textContent = accounts.length ? `（${accounts.length} 个）` : '';
  $('emptyState').hidden = accounts.length > 0;
  const listHead = $('accountListHead');
  if (listHead) listHead.hidden = accView !== 'list' || accounts.length === 0;
  $('accountList').innerHTML = accounts.map((account) => {
    const profile = account.profile || {};
    const cred = credentialState(account);
    const levelBadge = profile.levelIcon
      ? `<picture class="level-badge">${profile.levelIconDark ? `<source media="(prefers-color-scheme: dark)" srcset="${esc(profile.levelIconDark)}">` : ''}<img src="${esc(profile.levelIcon)}" alt="${esc(profile.title || '成长等级')}" title="${esc(profile.title || '')}" loading="lazy"></picture>`
      : (profile.title ? ` · ${esc(profile.title)}` : '');
    const pointText = profile.point !== null && profile.point !== undefined
      ? `成长值 ${esc(profile.point)}${levelBadge}`
      : '成长值未知（点刷新读取）';
    const avatar = profile.avatar
      ? `<img class="avatar" src="${esc(profile.avatar)}" alt="">`
      : `<div class="avatar">${esc((account.name || '米').slice(0, 1))}</div>`;
    const last = account.lastRun;
    const lastFull = (last && last.message) || '';
    const lastShort = shortMessage(lastFull, 64);
    const lastHtml = last
      ? `<div class="last-run">上次执行 ${esc(beijingText(last.at))} · ${esc(lastShort)}${lastShort !== lastFull ? ' <span class="last-more">完整日志见「执行记录」</span>' : ''}
          ${(last.tasks || []).map((task) => `<span class="task-line">${taskMark(task.result)} ${esc(task.label)}：${esc(shortMessage(task.message || '', 48))}</span>`).join('')}
        </div>`
      : '<div class="last-run">还没有执行过，可点「立即执行」试一次。</div>';
    return `
    <article class="account-card" data-id="${esc(account.id)}">
      <div class="account-head">
        ${avatar}
        <div class="account-title">
          <div class="name">${esc(account.name)}</div>
          <div class="sub"><button type="button" class="uid-copy" data-uid="${esc(account.userId || '')}" title="点击复制完整小米 ID">小米 ID ${esc(account.userIdMasked)}</button> · ${pointText}</div>
          ${credentialLine(account)}
          ${renewLine(account)}
        </div>
        ${resultBadge(account)}
      </div>
      <div class="account-controls">
        <div class="control-row">
          <div class="time-field">
            <span class="field-label">每天随机执行时段（北京时间）</span>
            <button class="window-input" type="button" data-hour="${account.windowHour}">
              <span class="window-range">${windowRange(account.windowHour)}</span>
              <span class="window-hint">内随机</span>
              <span class="window-caret" aria-hidden="true">▾</span>
            </button>
          </div>
          <label class="toggle toggle-enabled" title="关闭后定时任务不会自动执行">
            <input type="checkbox" class="enabled-input" ${account.enabled ? 'checked' : ''}>
            <span class="toggle-track"><span class="toggle-thumb"></span></span>
            <span class="toggle-text">启用定时</span>
          </label>
        </div>
        <div class="control-row task-row">
          <span class="field-label">每日任务</span>
          <div class="switch-row">
            <label class="toggle"><input type="checkbox" class="task-checkin" ${account.tasks.checkin ? 'checked' : ''}><span class="toggle-track"><span class="toggle-thumb"></span></span><span class="toggle-text">每日签到</span></label>
            <label class="toggle"><input type="checkbox" class="task-wx" ${account.tasks.wxCheckin ? 'checked' : ''}><span class="toggle-track"><span class="toggle-thumb"></span></span><span class="toggle-text">小程序签到</span></label>
            <label class="toggle"><input type="checkbox" class="task-browse" ${account.tasks.browsePost ? 'checked' : ''}><span class="toggle-track"><span class="toggle-thumb"></span></span><span class="toggle-text">浏览帖子</span></label>
            <label class="toggle"><input type="checkbox" class="task-carrot" ${account.tasks.carrot ? 'checked' : ''}><span class="toggle-track"><span class="toggle-thumb"></span></span><span class="toggle-text">拔萝卜</span></label>
          </div>
        </div>
        <div class="account-actions">
          <button class="btn renew-btn${cred.needRenew ? ' need-renew' : ''}"${cred.needRenew ? ' title="凭据即将到期，建议点此续期"' : ''}>续期</button>
          <button class="btn refresh-btn">刷新状态</button>
          <button class="btn run-btn">立即执行</button>
          <button class="btn btn-danger delete-btn">删除</button>
        </div>
      </div>
      ${lastHtml}
    </article>`;
  }).join('');

  document.querySelectorAll('.account-card').forEach((card) => {
    const id = card.dataset.id;
    const save = async () => {
      try {
        const data = await api(`/api/accounts/${id}`, {
          method: 'PATCH',
          body: {
            windowHour: Number(card.querySelector('.window-input').dataset.hour),
            enabled: card.querySelector('.enabled-input').checked,
            tasks: {
              checkin: card.querySelector('.task-checkin').checked,
              wxCheckin: card.querySelector('.task-wx').checked,
              browsePost: card.querySelector('.task-browse').checked,
              carrot: card.querySelector('.task-carrot').checked,
            },
          },
        });
        replaceAccount(data.account);
        toast('已保存，定时即时生效');
      } catch (err) { toast(err.message); }
    };
    card.querySelectorAll('.toggle input').forEach((input) => input.addEventListener('change', save));
    card.querySelector('.window-input').addEventListener('click', (event) => openWindowPop(event.currentTarget));

    card.querySelector('.run-btn').addEventListener('click', async (event) => {
      const btn = event.currentTarget;
      btn.disabled = true;
      btn.textContent = '执行中…';
      try {
        const account = accounts.find((item) => item.id === id) || { id };
        let token = '';
        if (!selfHosted) {
          // 只有「面板浏览器打码」模式才需要本地验证；自建求解服务由服务端中继换 token，前端直接跳过
          btn.textContent = '本地验证中…';
          try {
            token = await browserCheckinToken(account);
          } catch (err) {
            console.warn('本地验证失败，回退 Worker：', err);
            toast(`本地验证失败，回退 Worker：${err.message}`);
          }
          btn.textContent = '执行中…';
        }
        toast('已开始执行，每日签到需等求解服务，约 30~60 秒');
        const data = await api(`/api/accounts/${id}/run`, {
          method: 'POST',
          body: token ? { checkinToken: token } : {},
        });
        replaceAccount(data.account);
        toast(data.log.entries[0] ? data.log.entries[0].message : '执行完成');
        loadLogs();
      } catch (err) { toast(err.message); }
      btn.disabled = false;
      btn.textContent = '立即执行';
    });

    card.querySelector('.renew-btn').addEventListener('click', async (event) => {
      const btn = event.currentTarget;
      btn.disabled = true;
      btn.textContent = '续期中…';
      try {
        const data = await api(`/api/accounts/${id}/renew`, { method: 'POST' });
        replaceAccount(data.account);
        toast(data.message);
      } catch (err) {
        toast(`续期失败：${err.message}`);
        // 凭据已失效时续期救不回来：直接弹出扫码框，扫同一个账号即可覆盖凭据
        openQrForRenew(accounts.find((item) => item.id === id) || { id, name: '' }, `续期失败：${err.message}`);
        loadAccounts().catch(() => {});
      }
      btn.disabled = false;
      btn.textContent = '续期';
    });

    card.querySelector('.refresh-btn').addEventListener('click', async (event) => {
      const btn = event.currentTarget;
      btn.disabled = true;
      try {
        const data = await api(`/api/accounts/${id}/refresh`, { method: 'POST' });
        replaceAccount(data.account);
        if (data.warning) toast(data.warning);
        else if (data.tasks.length) {
          toast(data.tasks.map((t) => `${t.name}${t.done ? '✓' : '（未完成）'}`).join(' · '));
        } else toast('已刷新');
      } catch (err) { toast(err.message); }
      btn.disabled = false;
    });

    card.querySelector('.delete-btn').addEventListener('click', async () => {
      const account = accounts.find((item) => item.id === id);
      if (!confirm(`删除账号「${account ? account.name : ''}」？只删本面板里的凭据，不影响小米账号本身。`)) return;
      try {
        await api(`/api/accounts/${id}`, { method: 'DELETE' });
        accounts = accounts.filter((item) => item.id !== id);
        renderAccounts();
        toast('已删除');
      } catch (err) { toast(err.message); }
    });
  });
}

function replaceAccount(updated) {
  const index = accounts.findIndex((item) => item.id === updated.id);
  if (index >= 0) accounts[index] = updated;
  else accounts.push(updated);
  renderAccounts();
}

async function loadAccounts() {
  const data = await api('/api/accounts');
  accounts = data.accounts;
  $('beijingClock').textContent = `北京时间 ${data.beijing}`;
  $('dataKeyBanner').hidden = data.dataKeyConfigured;
  const captchaBanner = $('captchaBanner');
  if (captchaBanner) captchaBanner.hidden = data.captchaConfigured;
  $('navAccountCount').textContent = String(accounts.length);
  renderAccounts();
}

// ---------- 执行记录：搜索 / 筛选 / 删除 ----------
const TRIGGER_TEXT = { cron: '定时', manual: '手动全部', single: '手动单账号', keepalive: '自动续期' };
let logsData = [];
let logQuery = '';
let logFilter = 'all';

function relativeTime(iso) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '';
  const minutes = Math.floor(Math.max(0, Date.now() - t) / 60000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

function logSearchText(log) {
  const s = log.summary || {};
  const status = [];
  if (Number(s.success) > 0) status.push('成功');
  if (Number(s.partial) > 0) status.push('部分完成');
  if (Number(s.failed) > 0) status.push('失败');
  if (Number(s.skipped) > 0) status.push('跳过');
  // 覆盖用户看得见的维度：时间、触发方式、结果状态、账号名、任务明细；编号也保留（详情里可见）
  const parts = [
    log.id, log.at, beijingText(log.at), log.beijing, log.trigger,
    TRIGGER_TEXT[log.trigger] || '', ...status,
  ];
  for (const entry of log.entries || []) {
    parts.push(entry.name, entry.message, entry.result);
    for (const task of entry.tasks || []) parts.push(task.label, task.message, task.result);
  }
  return parts.filter(Boolean).join(' ').toLowerCase();
}

function isFailedLog(log) {
  const s = log.summary || {};
  if (Number(s.failed) > 0 || Number(s.partial) > 0) return true;
  return (log.entries || []).some((entry) => entry.result === 'failed'
    || (entry.tasks || []).some((task) => task.result === 'failed'));
}

function renderLogs() {
  const list = $('logList');
  const q = logQuery.trim().toLowerCase();
  const shown = logsData.filter((log) =>
    (logFilter !== 'failed' || isFailedLog(log)) && (!q || logSearchText(log).includes(q)));
  $('logShownCount').textContent = `${shown.length} 条`;

  const total = logsData.length;
  const okRuns = logsData.filter((log) => !isFailedLog(log)).length;
  const rate = total ? Math.round(okRuns / total * 100) : 100;
  const latest = logsData[0];
  const latestAccounts = latest ? (latest.entries || []).length : 0;
  $('logsSummary').textContent = total
    ? `最近 ${total} 次执行 · 成功率 ${rate}% · 最近一次涉及 ${latestAccounts} 个账号`
    : '暂无执行记录';

  if (!shown.length) {
    list.innerHTML = `<div class="log-empty muted">${total ? '没有符合条件的执行记录' : '暂无执行记录'}</div>`;
    return;
  }
  list.innerHTML = shown.map((log) => {
    const s = log.summary || {};
    const detail = (log.entries || []).map((entry) => {
      const tasks = (entry.tasks || []).map((t) => `  ${taskMark(t.result)} ${t.label}：${t.message}`).join('\n');
      return `${entry.name}：${entry.message}${tasks ? `\n${tasks}` : ''}`;
    }).join('\n');
    const idLine = log.id ? `\n\n记录编号：${log.id}` : '';
    const failed = isFailedLog(log);
    const bits = [`成功 ${s.success || 0}/${s.total || 0}`];
    if (s.partial) bits.push(`部分 ${s.partial}`);
    if (s.failed) bits.push(`失败 ${s.failed}`);
    if (s.growth) bits.push(`成长值 +${s.growth}`);
    return `<div class="log-item" data-log-id="${esc(log.id || '')}">
      <details>
        <summary>
          <span class="log-when"><b>${esc(log.beijing || beijingText(log.at))}</b><small>${esc(relativeTime(log.at))}</small></span>
          <span class="badge ${failed ? 'badge-bad' : 'badge-ok'}">${esc(TRIGGER_TEXT[log.trigger] || log.trigger || '执行')}</span>
          <span class="log-result${failed ? ' is-failed' : ''}">${esc(bits.join(' · '))}</span>
          <span class="log-arrow" aria-hidden="true">›</span>
        </summary>
        <div class="detail">${esc(detail + idLine)}</div>
      </details>
      <button class="log-del" type="button" data-del-id="${esc(log.id || '')}" title="删除这条记录" aria-label="删除这条记录">×</button>
    </div>`;
  }).join('');
}

async function loadLogs() {
  try {
    const data = await api('/api/logs');
    logsData = Array.isArray(data.logs) ? data.logs : [];
    $('navLogCount').textContent = String(logsData.length);
    renderLogs();
  } catch (err) {
    $('navLogCount').textContent = '0';
    $('logList').innerHTML = `<div class="log-empty error">${esc(err.message)}</div>`;
  }
}

async function deleteLog(id) {
  if (!id) return;
  try {
    await api(`/api/logs/${encodeURIComponent(id)}`, { method: 'DELETE' });
    logsData = logsData.filter((log) => String(log.id) !== id);
    $('navLogCount').textContent = String(logsData.length);
    renderLogs();
    toast('已删除该条执行记录');
  } catch (err) { toast(err.message); }
}

async function clearLogs() {
  if (!logsData.length) { toast('没有可清空的记录'); return; }
  if (!confirm(`确定清空全部 ${logsData.length} 条执行记录吗？此操作不可恢复。`)) return;
  try {
    await api('/api/logs', { method: 'DELETE' });
    logsData = [];
    $('navLogCount').textContent = '0';
    renderLogs();
    toast('执行记录已清空');
  } catch (err) { toast(err.message); }
}

// ---------- 扫码 ----------
// 续期失败（passToken 已失效/被踢）时直接弹出扫码框重新登录该账号
function openQrForRenew(account, reason) {
  qrRenewTarget = account ? { id: account.id, name: account.name } : null;
  $('qrTitle').textContent = account ? `重新扫码登录：${account.name}` : '重新扫码登录';
  $('qrHint').textContent = reason || '';
  $('qrHint').hidden = !reason;
  $('qrName').value = '';
  $('qrTime').value = '0';
  $('qrStatus').textContent = '正在向小米申请二维码…';
  $('qrImage').hidden = true;
  openModal('qrModal', { renew: true });
  startQr();
}

async function startQr() {
  const btn = $('qrStartBtn');
  btn.disabled = true;
  $('qrStatus').textContent = '正在向小米申请二维码…';
  try {
    const data = await api('/api/qr/start', {
      method: 'POST',
      body: { name: $('qrName').value.trim(), time: `${String($('qrTime').value).padStart(2, '0')}:00` },
    });
    const img = $('qrImage');
    img.src = `${data.imageUrl}&t=${Date.now()}`;
    img.hidden = false;
    $('qrStatus').textContent = '请用小米手机扫码，并在手机上确认登录…';
    qrPolling = true;
    pollQr(data.sessionId);
  } catch (err) {
    $('qrStatus').textContent = err.message;
  }
  btn.disabled = false;
}

async function pollQr(sessionId) {
  while (qrPolling) {
    let data;
    try {
      data = await api('/api/qr/poll', { method: 'POST', body: { sessionId } });
    } catch (err) {
      $('qrStatus').textContent = err.message;
      qrPolling = false;
      // 长轮询可能只是前端超时/断线，服务端仍可能在稍后完成添加，稍后补刷一次账号列表
      setTimeout(() => { loadAccounts().catch(() => {}); }, 1500);
      return;
    }
    if (data.state === 'success') {
      qrPolling = false;
      const renewTarget = qrRenewTarget;
      replaceAccount(data.account);
      closeModal('qrModal');
      if (renewTarget && renewTarget.id !== data.account.id) {
        toast(`扫码的是另一个账号「${data.account.name}」，已作为新账号保存；原账号「${renewTarget.name}」仍需重新扫码`);
      } else if (data.warning) {
        toast(`已更新凭据，但社区 Cookie 换取失败：${data.warning}`);
      } else {
        toast(`${data.isNew ? '添加成功' : '已更新凭据'}：${data.account.name}`);
      }
      return;
    }
    if (data.state === 'expired') {
      qrPolling = false;
      $('qrStatus').textContent = data.message || '二维码已过期，请重新生成';
      $('qrImage').hidden = true;
      return;
    }
    $('qrStatus').textContent = data.state === 'scanned'
      ? '已扫码，请在手机上点确认登录…'
      : '请用小米手机扫码，并在手机上确认登录…';
  }
}

function openModal(id, opts = {}) {
  if (id === 'qrModal') {
    const renew = Boolean(opts && opts.renew);
    $('qrModal').querySelector('.modal-card').classList.toggle('renew-mode', renew);
    if (!renew) {
      // 普通「扫码添加」：恢复标题、清掉续期提示、时段回到 00–01
      qrRenewTarget = null;
      $('qrTitle').textContent = '扫码添加小米账号';
      $('qrHint').hidden = true;
      $('qrTime').value = '0';
      syncHourGrid('qrTimeGrid', 'qrTime');
    }
  }
  if (id === 'importModal') { $('importTime').value = '0'; syncHourGrid('importTimeGrid', 'importTime'); }
  $(id).hidden = false;
}
function closeModal(id) {
  $(id).hidden = true;
  if (id === 'qrModal') {
    qrPolling = false;
    qrRenewTarget = null;
    $('qrModal').querySelector('.modal-card').classList.remove('renew-mode');
    $('qrTitle').textContent = '扫码添加小米账号';
    $('qrHint').hidden = true;
    // 关闭扫码框时同步一次账号列表：服务端若在中途才完成添加，也能立刻看到
    loadAccounts().catch(() => {});
  }
}

// ---------- 设置页 ----------
function sourceLabel(source) {
  return source === 'panel' ? '面板设置' : source === 'deploy' ? '部署变量' : '默认值';
}

function syncProviderRow() {
  $('apiBaseRow').hidden = $('setProvider').value !== 'selfhosted';
}

async function loadSettings() {
  try {
    const data = await api('/api/settings');
    const v = data.values;
    selfHosted = v.provider === 'selfhosted';
    $('setProvider').value = v.provider;
    $('setApiBase').value = v.apiBase || '';
    $('setDelayMin').value = Math.round(v.delayMinMs / 1000);
    $('setDelayMax').value = Math.round(v.delayMaxMs / 1000);
    $('setTimeout').value = Math.round(v.timeoutMs / 1000);
    $('setLogLimit').value = v.logLimit;
    $('setApiKey').value = '';
    $('setDataKey').value = '';
    $('apiKeyHint').textContent = data.configured.apiKey ? '已设置，留空表示不修改' : '未设置，填写后保存';
    $('dataKeyHint').textContent = data.configured.dataKey ? '已设置，留空表示不修改' : '未设置，填写后保存';
    $('captchaSource').textContent = `当前服务方式来自${sourceLabel(data.source.provider)}，密钥来自${sourceLabel(data.source.apiKey)}。`;
    $('logsSource').textContent = `当前值来自${sourceLabel(data.source.logLimit)}。`;
    $('resetSettingsBtn').hidden = data.panelSet.length === 0;
    syncProviderRow();
  } catch (err) { toast(err.message); }
}

async function saveSettings(body, message) {
  await api('/api/settings', { method: 'POST', body });
  await loadSettings();
  loadAccounts().catch(() => {}); // 同步顶部提示条（密钥是否已配置）
  toast(message);
}

$('setProvider').addEventListener('change', syncProviderRow);

$('captchaForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const body = {
    provider: $('setProvider').value,
    apiBase: $('setApiBase').value.trim(),
    delayMinMs: Number($('setDelayMin').value) * 1000,
    delayMaxMs: Number($('setDelayMax').value) * 1000,
    timeoutMs: Number($('setTimeout').value) * 1000,
  };
  const apiKey = $('setApiKey').value.trim();
  if (apiKey) body.apiKey = apiKey;
  try { await saveSettings(body, '验证设置已保存，立即生效'); }
  catch (err) { toast(err.message); }
});

$('logsForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  try { await saveSettings({ logLimit: Number($('setLogLimit').value) }, '条数已保存，立即生效'); }
  catch (err) { toast(err.message); }
});

$('dataKeyForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const dataKey = $('setDataKey').value.trim();
  if (!dataKey) { toast('留空表示不修改；如需清空请用「恢复部署时的变量」'); return; }
  if (!confirm('修改凭据加密密钥会让已加密的账号凭据无法解密，需要重新扫码添加账号。确定继续？')) return;
  try { await saveSettings({ dataKey }, '密钥已保存，之后保存的凭据会加密'); }
  catch (err) { toast(err.message); }
});

$('resetSettingsBtn').addEventListener('click', async () => {
  if (!confirm('将删除面板里保存的全部设置，恢复为部署时填写的变量/默认值。账号和执行记录不受影响。确定继续？')) return;
  try {
    await api('/api/settings', { method: 'DELETE' });
    await loadSettings();
    loadAccounts().catch(() => {});
    toast('已恢复部署时的变量');
  } catch (err) { toast(err.message); }
});

// ---------- 左侧分类导航 ----------
const VIEWS = ['overview', 'logs', 'solver', 'settings'];

function switchView(view, { updateHash = true } = {}) {
  const target = VIEWS.includes(view) ? view : 'overview';
  for (const name of VIEWS) $(`view-${name}`).hidden = name !== target;
  document.querySelectorAll('.nav-item').forEach((btn) => {
    const active = btn.dataset.view === target;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-current', active ? 'page' : 'false');
  });
  $('runAllBtn').hidden = target !== 'overview';
  if (target === 'logs') loadLogs();
  if (target === 'solver' && window.SolverPanel) window.SolverPanel.load();
  if (target === 'settings') loadSettings();
  if (updateHash && location.hash !== `#${target}`) history.replaceState(null, '', `#${target}`);
}

let navReady = false;
function initNav() {
  if (!navReady) {
    navReady = true;
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.view));
    });
    window.addEventListener('hashchange', () => switchView((location.hash || '').replace(/^#/, ''), { updateHash: false }));
  }
  switchView((location.hash || '').replace(/^#/, ''), { updateHash: false });
}

// ---------- 初始化 ----------
async function init() {
  const status = await api('/api/status');
  $('beijingClock').textContent = `北京时间 ${status.beijing}`;
  if (status.authed) {
    $('authView').hidden = true;
    $('mainView').hidden = false;
    $('sidebar').hidden = false;
    $('logoutBtn').hidden = false;
    await loadAccounts();
    loadLogs();
    await loadSettings();
    initNav();
    return;
  }
  $('mainView').hidden = true;
  $('sidebar').hidden = true;
  $('runAllBtn').hidden = true;
  $('authView').hidden = false;
  if (!status.initialized) {
    $('authTitle').textContent = '首次使用：设置管理员密码';
    $('authHint').textContent = '这个密码用来保护面板（里面存着你的小米账号凭据），请设一个强密码。';
    $('setupTokenRow').hidden = !status.setupTokenRequired;
    $('authSubmit').textContent = '设置并进入面板';
  } else {
    $('authTitle').textContent = '登录面板';
    $('authHint').textContent = '';
    $('setupTokenRow').hidden = true;
    $('authSubmit').textContent = '登录';
  }
  $('authForm').dataset.mode = status.initialized ? 'login' : 'setup';
}

$('authForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('authError').textContent = '';
  const mode = event.currentTarget.dataset.mode;
  try {
    if (mode === 'setup') {
      await api('/api/setup', {
        method: 'POST',
        body: { password: $('passwordInput').value, setupToken: $('setupTokenInput').value },
      });
    } else {
      await api('/api/login', { method: 'POST', body: { password: $('passwordInput').value } });
    }
    $('passwordInput').value = '';
    await init();
  } catch (err) {
    $('authError').textContent = err.message;
  }
});

$('logoutBtn').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' }).catch(() => {});
  location.reload();
});

$('runAllBtn').addEventListener('click', async (event) => {
  const btn = event.currentTarget;
  if (!accounts.length) { toast('还没有账号，先扫码添加'); return; }
  btn.disabled = true;
  btn.textContent = '执行中…';
  try {
    const targets = accounts.filter((account) => account.enabled !== false);
    let checkinTokens = {};
    if (!selfHosted) {
      // 自建求解服务模式跳过「本地验证」，直接交给 Worker 走中继
      checkinTokens = await collectBrowserCheckinTokens(targets, (text) => { btn.textContent = text; });
      btn.textContent = '执行中…';
    }
    toast(`已开始执行 ${targets.length} 个账号，每日签到需等求解服务，约 30~60 秒/账号`);
    const data = await api('/api/run-all', { method: 'POST', body: { checkinTokens } });
    accounts = data.accounts;
    renderAccounts();
    const s = data.log.summary;
    toast(`完成：成功 ${s.success}/${s.total}${s.growth ? `，成长值 +${s.growth}` : ''}`);
    loadLogs();
  } catch (err) { toast(err.message); }
  btn.disabled = false;
  btn.textContent = '立即全部执行';
});

$('accountList').addEventListener('click', async (event) => {
  const btn = event.target.closest('.uid-copy');
  if (!btn) return;
  event.preventDefault();
  const uid = btn.dataset.uid || '';
  if (!uid) { toast('该账号没有小米 ID'); return; }
  const copied = await copyText(uid);
  toast(copied ? `已复制小米 ID：${uid}` : `复制失败，请手动复制：${uid}`);
});

$('addBtn').addEventListener('click', () => openModal('qrModal'));
$('importBtn').addEventListener('click', () => openModal('importModal'));
$('qrStartBtn').addEventListener('click', startQr);
$('refreshLogsBtn').addEventListener('click', loadLogs);
$('logSearch').addEventListener('input', (event) => {
  logQuery = event.target.value;
  renderLogs();
});
$('logFilter').addEventListener('click', (event) => {
  const btn = event.target.closest('.seg');
  if (!btn) return;
  logFilter = btn.dataset.filter === 'failed' ? 'failed' : 'all';
  $('logFilter').querySelectorAll('.seg').forEach((item) => item.classList.toggle('active', item === btn));
  renderLogs();
});
$('clearLogsBtn').addEventListener('click', clearLogs);
$('logList').addEventListener('click', (event) => {
  const btn = event.target.closest('.log-del');
  if (!btn) return;
  event.preventDefault();
  deleteLog(btn.dataset.delId);
});
document.querySelectorAll('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => closeModal(btn.dataset.close));
});
document.querySelectorAll('.modal').forEach((modal) => {
  modal.addEventListener('click', (event) => { if (event.target === modal) closeModal(modal.id); });
});

$('importSubmit').addEventListener('click', async () => {
  $('importError').textContent = '';
  try {
    const data = await api('/api/accounts/import', {
      method: 'POST',
      body: {
        name: $('importName').value.trim(),
        userId: $('importUserId').value.trim(),
        passToken: $('importPassToken').value.trim(),
        time: `${String($('importTime').value).padStart(2, '0')}:00`,
      },
    });
    $('importPassToken').value = '';
    replaceAccount(data.account);
    closeModal('importModal');
    toast(data.warning ? `已导入，但验证失败：${data.warning}` : `导入成功：${data.account.name}`);
  } catch (err) {
    $('importError').textContent = err.message;
  }
});

$('passwordForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  if ($('nextPassword').value !== $('confirmPassword').value) { toast('两次输入的新密码不一致'); return; }
  try {
    await api('/api/password', {
      method: 'POST',
      body: { current: $('currentPassword').value, next: $('nextPassword').value },
    });
    $('currentPassword').value = '';
    $('nextPassword').value = '';
    $('confirmPassword').value = '';
    toast('管理员密码已修改');
  } catch (err) { toast(err.message); }
});

init().catch((err) => {
  $('authView').hidden = false;
  $('authError').textContent = err.message;
});

// 小程序签到说明：账号卡片上不再放「绑定微信」按钮（网站不能代绑），说明统一收在「小程序签到说明」里
function renderWxAccounts() {
  const box = $('wxAccounts');
  if (!accounts.length) {
    box.innerHTML = '<p class="wx-empty">还没有账号。先添加一个小米账号，再来这里检测。</p>';
    return;
  }
  box.innerHTML = accounts.map((account) => `
    <div class="wx-row" data-id="${account.id}">
      <div class="wx-row-main">
        <span class="wx-row-name">${esc(account.name || '未命名账号')}</span>
        <span class="wx-row-id">小米 ID ${esc(account.userIdMasked || '—')}</span>
      </div>
      <button class="btn btn-sm wx-check-btn" type="button">检测并签到</button>
      <p class="wx-row-result">在微信里绑定好之后，点右侧按钮检测</p>
    </div>`).join('');
}

$('wxHelpBtn').addEventListener('click', () => {
  renderWxAccounts();
  openModal('wxModal');
});

$('wxAccounts').addEventListener('click', async (event) => {
  const btn = event.target.closest('.wx-check-btn');
  if (!btn) return;
  const row = btn.closest('.wx-row');
  const result = row.querySelector('.wx-row-result');
  btn.disabled = true;
  result.className = 'wx-row-result';
  result.textContent = '检测中…';
  try {
    const data = await api(`/api/accounts/${row.dataset.id}/wxcheck`, { method: 'POST' });
    replaceAccount(data.account);
    result.className = 'wx-row-result is-ok';
    result.textContent = `绑定可用，小程序签到结果：${data.message}${data.growth ? `（成长值 +${data.growth}）` : ''}`;
    toast('微信绑定可用');
  } catch (err) {
    result.className = 'wx-row-result is-bad';
    result.textContent = err.message;
  }
  btn.disabled = false;
});

// 扫码/导入弹窗的时段选择（24 个整点时段 chip，段内随机执行）
renderHourGrid('qrTimeGrid', 'qrTime');
renderHourGrid('importTimeGrid', 'importTime');
