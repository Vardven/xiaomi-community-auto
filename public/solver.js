// 「求解服务」页：把 miclub-checkin-solver 的状态/出口/作业搬进同一个面板。
// 浏览器只请求本面板的 /api/solver/*，求解服务令牌留在服务端，不下发前端。
(function () {
  const $ = (id) => document.getElementById(id);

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

  function esc(text) {
    return String(text === undefined || text === null ? '' : text)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function fmtTime(ms) {
    if (!ms) return '—';
    const d = new Date(Number(ms));
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
  }

  function badge(ok, text) {
    return `<span class="badge ${ok ? 'badge-ok' : 'badge-bad'}">${esc(text)}</span>`;
  }

  function renderHealth(overview) {
    const box = $('svHealth');
    const banner = $('svBanner');
    if (!overview.configured) {
      banner.hidden = false;
      banner.textContent = '还没有配置求解服务：在「设置 → 验证服务」里把服务方式改成「自建求解服务」，填上地址（CAPTCHA_API_BASE）和令牌（CAPTCHA_API_KEY）。';
      box.textContent = '未配置';
      return;
    }
    if (overview.error) {
      banner.hidden = false;
      banner.textContent = `连不上求解服务：${overview.error}`;
      box.textContent = overview.apiBase;
      return;
    }
    banner.hidden = true;
    const h = overview.health || {};
    const eg = h.egress || {};
    const jobs = h.jobs || {};
    const kernel = (h.kernel && h.kernel.active) || '（未安装）';
    box.innerHTML = `
      <div class="sv-kv"><span>地址</span><b>${esc(overview.apiBase)}</b></div>
      <div class="sv-kv"><span>版本</span><b>v${esc(h.version || '?')}</b></div>
      <div class="sv-kv"><span>内核</span><b>${esc(kernel)}</b></div>
      <div class="sv-kv"><span>出口</span><b>${Number(eg.total) || 0} 个（手机 ${Number(eg.phones) || 0}）</b></div>
      <div class="sv-kv"><span>最近成功出口</span><b>${esc(eg.lastGood || '—')}</b></div>
      <div class="sv-kv"><span>作业</span><b>运行 ${Number(jobs.running) || 0} / 排队 ${Number(jobs.queued) || 0}</b></div>
      <div class="sv-kv"><span>运行时长</span><b>${Math.floor((Number(h.uptimeSec) || 0) / 60)} 分钟</b></div>`;
  }

  function renderEgress(data) {
    const list = $('svEgressList');
    const nodes = (data && data.nodes) || [];
    if (!nodes.length) {
      list.innerHTML = '<div class="card empty"><p>出口池是空的。</p><p class="muted small">用手机出口 App 开启隧道后点「登记」填 127.0.0.1:10808，或者在求解服务里添加代理节点。</p></div>';
      return;
    }
    list.innerHTML = nodes.map((node) => {
      const dead = node.dead ? badge(false, '不可用') : badge(true, '在线');
      const kind = node.kind === 'phone' ? '手机出口' : (node.kind === 'proxy' ? '代理节点' : '登记节点');
      return `<div class="card sv-egress-card" data-name="${esc(node.name)}">
        <div class="account-head">
          <div class="account-title">
            <div class="name">${esc(node.name)} ${dead}</div>
            <div class="sub">${esc(node.endpoint)} · ${esc(kind)} · 来源 ${esc(node.source)}</div>
          </div>
          <div class="account-actions">
            <button class="btn btn-ghost sv-probe-btn" data-name="${esc(node.name)}" type="button">探活</button>
            <button class="btn btn-ghost btn-danger sv-remove-btn" data-name="${esc(node.name)}" data-source="${esc(node.source || '')}" type="button">${node.source === 'register' ? '注销' : '删除'}</button>
          </div>
        </div>
      </div>`;
    }).join('');
  }

  function renderJobs(data) {
    const list = (data && data.jobs) || [];
    const box = $('svJobs');
    if (!list.length) {
      box.textContent = '暂无作业';
      return;
    }
    box.innerHTML = list.slice(0, 10).map((job) => {
      const cls = job.state === 'done' ? 'badge-ok' : (job.state === 'failed' ? 'badge-bad' : 'badge-warn');
      const err = job.error ? ` · ${esc(job.error.message || job.error.code || '')}` : '';
      return `<div class="sv-job">
        <span class="badge ${cls}">${esc(job.state)}</span>
        <span>${esc(job.type)}</span>
        <span class="muted small">${fmtTime(job.createdAt)}${err}</span>
      </div>`;
    }).join('');
  }

  async function load() {
    try {
      const overview = await api('/api/solver/overview');
      renderHealth(overview);
      if (!overview.configured || overview.error) {
        renderEgress({ nodes: [] });
        renderJobs({ jobs: [] });
        return;
      }
      const [egress, jobs] = await Promise.all([
        api('/api/solver/egress').catch(() => ({ nodes: [] })),
        api('/api/solver/jobs?limit=10').catch(() => ({ jobs: [] })),
      ]);
      renderEgress(egress);
      renderJobs(jobs);
    } catch (err) {
      $('svBanner').hidden = false;
      $('svBanner').textContent = `加载失败：${err.message}`;
    }
  }

  function showProbeResult(results) {
    const box = $('svProbeResult');
    if (!results || !results.length) { box.hidden = true; return; }
    const ok = results.filter((r) => r.ok).length;
    box.hidden = false;
    box.innerHTML = `<div class="sv-probe-head">
        <b>探活完成</b><span class="muted small">${ok}/${results.length} 可用</span>
        <button class="sv-probe-close" type="button" aria-label="关闭">×</button>
      </div>
      <ul class="sv-probe-list">${results.map((r) => `<li class="${r.ok ? 'is-ok' : 'is-bad'}">
        <span class="sv-probe-dot"></span>
        <span class="sv-probe-name">${esc(r.name)}</span>
        <span class="sv-probe-ms">${r.ok ? `${Number(r.ms) || 0}ms` : esc(r.error || '不可用')}</span>
      </li>`).join('')}</ul>`;
    box.querySelector('.sv-probe-close').addEventListener('click', () => { box.hidden = true; });
  }

  function showBanner(msg) {
    const b = $('svBanner');
    b.hidden = !msg;
    if (msg) b.textContent = msg;
  }

  function bind() {
    $('svRefreshBtn').addEventListener('click', load);

    $('svProbeAllBtn').addEventListener('click', async (event) => {
      const btn = event.target;
      btn.disabled = true;
      const oldText = btn.textContent;
      btn.textContent = '探活中…';
      try {
        const data = await api('/api/solver/egress/probe', { method: 'POST', body: {} });
        const results = data.results || [];
        showProbeResult(results);
        showBanner(results.length ? '' : '出口池里没有可探活的出口');
        await load();
      } catch (err) { showBanner(`探活失败：${err.message}`); } finally { btn.disabled = false; btn.textContent = oldText; }
    });

    $('svEgressList').addEventListener('click', async (event) => {
      const probeBtn = event.target.closest('.sv-probe-btn');
      const removeBtn = event.target.closest('.sv-remove-btn');
      if (probeBtn) {
        probeBtn.disabled = true;
        const oldText = probeBtn.textContent;
        probeBtn.textContent = '探活中…';
        try {
          const data = await api('/api/solver/egress/probe', { method: 'POST', body: { name: probeBtn.dataset.name } });
          const results = data.results || [];
          showProbeResult(results);
          showBanner(results.length ? '' : `没有探到出口「${probeBtn.dataset.name}」：它可能已被移除，刷新后再试`);
          await load();
        } catch (err) { showBanner(`探活失败：${err.message}`); } finally { probeBtn.disabled = false; probeBtn.textContent = oldText; }
      }
      if (removeBtn) {
        const isFile = removeBtn.dataset.source === 'file';
        const msg = isFile
          ? `从出口池删除 ${removeBtn.dataset.name}？（同时从自定义代理 / 代理池文件移除）`
          : `注销出口 ${removeBtn.dataset.name}？`;
        if (!confirm(msg)) return;
        try {
          await api(`/api/solver/egress/${encodeURIComponent(removeBtn.dataset.name)}`, { method: 'DELETE' });
          await load();
          if (isFile) { delete $('svCustomProxies').dataset.dirty; await loadOps(); }
        } catch (err) { alert(err.message); }
      }
    });

    $('svEgressAddBtn').addEventListener('click', async () => {
      const name = $('svEgressName').value.trim();
      const endpoint = $('svEgressEndpoint').value.trim();
      const kind = $('svEgressKind').value;
      if (!name || !endpoint) { alert('名称和地址都要填'); return; }
      try {
        await api('/api/solver/egress/register', { method: 'POST', body: { name, endpoint, kind, ttlSec: 3600 } });
        $('svEgressName').value = '';
        $('svEgressEndpoint').value = '';
        await load();
      } catch (err) { alert(err.message); }
    });

    $('svTryBtn').addEventListener('click', async (event) => {
      const btn = event.target;
      const out = $('svTryResult');
      btn.disabled = true;
      out.textContent = '求解中（最长 2 分钟）…';
      try {
        const data = await api('/api/solver/jobs', { method: 'POST', body: { timeoutMs: 130000 } });
        const token = (data.result && data.result.token) || '';
        out.textContent = token ? `成功：拿到 token（${String(token).slice(0, 8)}…），出口 ${data.result.egress || '?'}，耗时 ${data.result.elapsedMs}ms` : '作业结束但没有 token';
      } catch (err) {
        out.textContent = `失败：${err.message}`;
      } finally {
        btn.disabled = false;
        load();
      }
    });
  }


  // ---------- 求解端运维（走 /api/solver/admin/* 代理） ----------
  async function admin(method, path, body) {
    const response = await fetch(`/api/solver/admin/${path}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => null);
    if (!data) throw new Error(`请求失败（HTTP ${response.status}）`);
    if (data.success === false) throw new Error(data.error || '求解服务返回失败');
    return data;
  }

  function renderKernels(data) {
    const items = data.items || [];
    const active = data.active || '';
    $('svKernels').innerHTML = items.length
      ? items.map((k) => {
        const isActive = k.version === active;
        return `<div class="ops-row">
          <span class="ops-row-main">
            <span class="ops-dot ${isActive ? 'is-on' : ''}"></span>
            <span class="ops-ver">${esc(k.version)}</span>
            ${k.healthy === false ? '<span class="badge badge-bad">文件不全</span>' : ''}
          </span>
          ${isActive
            ? '<span class="badge badge-ok">已激活</span>'
            : `<button class="btn btn-ghost btn-sm sv-activate-btn" data-version="${esc(k.version)}" type="button">激活</button>`}
        </div>`;
      }).join('')
      : '<div class="ops-empty">还没有安装内核</div>';
  }

  function renderProxies(data) {
    const stat = (label, value) => `<div class="ops-stat"><span>${label}</span><b>${value}</b></div>`;
    $('svProxies').innerHTML = `
      <div class="ops-stats">
        ${stat('节点总数', Number(data.total) || 0)}
        ${stat('手机出口', Number(data.phones) || 0)}
        ${stat('刷新中', data.refreshing ? '是' : '否')}
      </div>
      <div class="ops-lastgood"><span>最近成功</span><code>${esc(data.lastGood || '—')}</code></div>`;
  }

  function renderSubs(data) {
    const items = data.items || [];
    $('svSubs').innerHTML = items.length
      ? items.map((sub) => `<div class="ops-row">
          <span class="ops-row-main">
            <span class="ops-dot ${sub.enabled === false ? '' : 'is-on'}"></span>
            <span class="ops-url" title="${esc(sub.url || '')}">${esc(String(sub.url || '').replace(/^https?:\/\//, '').slice(0, 26))}</span>
            <span class="ops-count">${Number(sub.count) || 0} 条</span>
          </span>
          <button class="btn btn-ghost btn-sm sv-sub-pull" data-id="${esc(sub.id)}" type="button">拉取</button>
        </div>`).join('')
      : '<div class="ops-empty">还没有订阅</div>';
  }

  async function loadOps() {
    try {
      const [kernels, proxies, subs] = await Promise.all([
        admin('GET', 'kernels').catch((e) => ({ error: e.message })),
        admin('GET', 'proxies').catch((e) => ({ error: e.message })),
        admin('GET', 'subscriptions').catch((e) => ({ error: e.message })),
      ]);
      if (kernels.error) $('svKernels').textContent = kernels.error; else renderKernels(kernels);
      if (proxies.error) $('svProxies').textContent = proxies.error; else renderProxies(proxies);
      if (subs.error) $('svSubs').textContent = subs.error; else renderSubs(subs);
      const custom = await admin('GET', 'proxies/custom').catch(() => null);
      if (custom && $('svCustomProxies') && !$('svCustomProxies').dataset.dirty) $('svCustomProxies').value = custom.text || '';
    } catch (err) {
      $('svKernels').textContent = `加载失败：${err.message}`;
    }
  }

  function bindOps() {
    $('svOpsRefreshBtn').addEventListener('click', loadOps);

    $('svKernelInstallBtn').addEventListener('click', async (event) => {
      if (!confirm('从求解服务的代码分支拉取最新内核并安装？')) return;
      event.target.disabled = true;
      try {
        const data = await admin('POST', 'kernels/install', { branch: 'main' });
        alert(`安装完成：${data.version || '已安装'}`);
        await loadOps();
      } catch (err) { alert(err.message); } finally { event.target.disabled = false; }
    });

    $('svKernels').addEventListener('click', async (event) => {
      const btn = event.target.closest('.sv-activate-btn');
      if (!btn) return;
      btn.disabled = true;
      try {
        await admin('POST', 'kernels/activate', { version: btn.dataset.version });
        await loadOps();
      } catch (err) { alert(err.message); } finally { btn.disabled = false; }
    });

    $('svProxiesRefreshBtn').addEventListener('click', async (event) => {
      event.target.disabled = true;
      try {
        await admin('POST', 'proxies/refresh', {});
        alert('已触发刷新，几秒后点「刷新」看结果');
        await loadOps();
      } catch (err) { alert(err.message); } finally { event.target.disabled = false; }
    });

    $('svCustomProxies').addEventListener('input', (event) => { event.target.dataset.dirty = '1'; });
    $('svCustomSaveBtn').addEventListener('click', async (event) => {
      event.target.disabled = true;
      try {
        const text = $('svCustomProxies').value;
        await admin('POST', 'proxies/custom', { text });
        delete $('svCustomProxies').dataset.dirty;
        alert('已保存');
        await loadOps();
        await load();
      } catch (err) { alert(err.message); } finally { event.target.disabled = false; }
    });

    $('svSubAddBtn').addEventListener('click', async () => {
      const url = $('svSubUrl').value.trim();
      if (!url) { alert('先填订阅地址'); return; }
      try {
        await admin('POST', 'subscriptions', { url });
        $('svSubUrl').value = '';
        await loadOps();
      } catch (err) { alert(err.message); }
    });

    $('svSubs').addEventListener('click', async (event) => {
      const btn = event.target.closest('.sv-sub-pull');
      if (!btn) return;
      btn.disabled = true;
      try {
        await admin('POST', `subscriptions/${encodeURIComponent(btn.dataset.id)}/refresh`, {});
        await loadOps();
      } catch (err) { alert(err.message); } finally { btn.disabled = false; }
    });
  }

  let ready = false;
  window.SolverPanel = {
    load() {
      if (!ready) { ready = true; bind(); bindOps(); }
      loadOps();
      return load();
    },
  };
})();
