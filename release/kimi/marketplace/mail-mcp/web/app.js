(() => {
  'use strict';

  const root = document.getElementById('app');
  if (!root) return;

  const ROUTES = ['overview', 'accounts', 'add', 'oauth-apps', 'integrations'];
  const ROUTE_LABELS = {
    overview: '概览',
    accounts: '邮箱账户',
    add: '添加邮箱',
    'oauth-apps': 'OAuth 应用',
    integrations: '接入 MCP 客户端',
  };

  class UiError extends Error {
    constructor(code, message, hint, status) {
      super(message);
      this.name = 'UiError';
      this.code = code || 'UNKNOWN';
      this.hint = hint || '';
      this.status = status || 0;
    }
  }

  function freshWizard() {
    return {
      step: 'input',
      email: '',
      presetId: '',
      discovery: null,
      displayName: '',
      policy: 'host',
      username: '',
      imap: null,
      smtp: null,
      jobId: null,
      doneEmail: '',
      doneDisplayName: '',
      doneProvider: '',
      stopCancelled: false,
      error: null,
      busy: false,
    };
  }

  const ui = {
    loading: true,
    fatal: null,
    route: 'overview',
    data: null,
    integrations: null,
    add: freshWizard(),
    discovering: false,
    testResults: {},
    removeConfirm: null,
    activeJob: null,
  };

  let pollTimer = null;
  let toastRegion = null;

  // ---------- DOM helpers ----------

  function appendChildren(el, children) {
    for (const child of children) {
      if (child === null || child === undefined || child === false) continue;
      if (Array.isArray(child)) {
        appendChildren(el, child);
      } else if (child instanceof Node) {
        el.appendChild(child);
      } else {
        el.appendChild(document.createTextNode(String(child)));
      }
    }
  }

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [key, value] of Object.entries(attrs)) {
        if (value === undefined || value === null || value === false) continue;
        if (key === 'class') {
          el.className = value;
        } else if (key === 'text') {
          el.textContent = value;
        } else if (key === 'dataset') {
          Object.assign(el.dataset, value);
        } else if (key.startsWith('on') && typeof value === 'function') {
          el.addEventListener(key.slice(2).toLowerCase(), value);
        } else if (key === 'value') {
          el.value = value;
        } else if (key === 'checked') {
          el.checked = Boolean(value);
        } else if (key === 'disabled') {
          el.disabled = Boolean(value);
        } else if (value === true) {
          el.setAttribute(key, '');
        } else {
          el.setAttribute(key, String(value));
        }
      }
    }
    appendChildren(el, children);
    return el;
  }

  function badge(label, tone) {
    return h('span', { class: `badge badge-${tone || 'gray'}` }, label);
  }

  function actionButton(label, className, onClick) {
    const btn = h('button', { type: 'button', class: `btn ${className}` }, label);
    btn.addEventListener('click', (event) => {
      const result = onClick(event, btn);
      if (result && typeof result.then === 'function') {
        result.catch(() => {});
      }
    });
    return btn;
  }

  function setBtnBusy(btn, busy, busyText, normalText) {
    if (!btn) return;
    btn.disabled = busy;
    btn.textContent = busy ? busyText : normalText;
  }

  function fieldBox(label, control, options) {
    const opts = options || {};
    return h(
      'div',
      { class: `field${opts.span2 ? ' span-2' : ''}` },
      h('label', { for: opts.forId || control.id || undefined }, label),
      control,
      opts.hint ? h('div', { class: 'field-hint' }, opts.hint) : null,
    );
  }

  function segmented(options, value, onSelect, ariaLabel) {
    const group = h('div', { class: 'segmented', role: 'group', 'aria-label': ariaLabel || '选项' });
    for (const opt of options) {
      const btn = h(
        'button',
        {
          type: 'button',
          class: `segmented-btn${opt.value === value ? ' is-active' : ''}`,
          'aria-pressed': opt.value === value ? 'true' : 'false',
          title: opt.title || opt.label,
        },
        opt.label,
      );
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        for (const other of group.querySelectorAll('.segmented-btn')) {
          other.classList.remove('is-active');
          other.setAttribute('aria-pressed', 'false');
        }
        btn.classList.add('is-active');
        btn.setAttribute('aria-pressed', 'true');
        onSelect(opt.value);
      });
      group.appendChild(btn);
    }
    return group;
  }

  function setBusyButtons(container, busy) {
    if (!container) return;
    for (const btn of container.querySelectorAll('button')) {
      btn.disabled = busy;
    }
  }

  function pageHead(title, description, actions) {
    return h(
      'div',
      { class: 'page-head' },
      h('div', null, h('h1', null, title), description ? h('p', null, description) : null),
      actions && actions.length ? h('div', { class: 'page-actions' }, actions) : null,
    );
  }

  function errorCallout(error, title) {
    if (!error) return null;
    return h(
      'div',
      { class: 'callout callout-error', role: 'alert' },
      title ? h('div', { class: 'callout-title' }, title) : null,
      h('div', null, error.message || '操作失败'),
      error.hint ? h('div', { class: 'callout-hint' }, error.hint) : null,
    );
  }

  function clearSlot(slot) {
    if (slot) slot.replaceChildren();
  }

  function showSlotError(slot, error) {
    if (!slot) return;
    const node = errorCallout(error);
    slot.replaceChildren(node || document.createTextNode(''));
  }

  // ---------- formatting helpers ----------

  function fmtTime(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function providerLabel(provider) {
    if (provider === 'gmail') return 'Gmail';
    if (provider === 'graph') return 'Outlook / Microsoft 365';
    if (provider === 'imap') return 'IMAP / SMTP';
    return provider || '';
  }

  function oauthProviderName(provider) {
    if (provider === 'google' || provider === 'gmail') return 'Google';
    if (provider === 'microsoft' || provider === 'graph') return 'Microsoft';
    return provider || '';
  }

  function presetLabel(id) {
    if (!id) return '自定义';
    const found = ui.data && Array.isArray(ui.data.presets) ? ui.data.presets.find((p) => p.id === id) : null;
    return found ? found.label : id;
  }

  function discoveryMethodLabel(method, presetId) {
    if (method === 'domain') return '邮箱域名匹配';
    if (method === 'mx') return 'MX 记录匹配';
    if (presetId === 'custom' || !presetId) return '自定义（手动填写服务器）';
    return '手动指定预设';
  }

  function policyDescription(policy) {
    return policy === 'confirm'
      ? 'confirm：发送前由 AI 客户端弹窗展示收件人、正文与附件供你确认；客户端不支持确认时会直接拒绝发送。'
      : 'host：发送前使用 AI 客户端自带的工具确认（宿主确认）。';
  }

  function jobStatusText(job) {
    if (!job) return '';
    switch (job.status) {
      case 'waiting':
        return '等待浏览器授权…';
      case 'completing':
        return '已收到回调，正在校验账户并保存凭证…';
      case 'succeeded':
        return '授权成功';
      case 'cancelled':
        return '已取消';
      case 'failed':
        return '授权失败';
      default:
        return job.status;
    }
  }

  function isActiveJob(job) {
    return Boolean(job && (job.status === 'waiting' || job.status === 'completing'));
  }

  function errText(error) {
    if (!error) return '操作失败';
    return `${error.message || '操作失败'}${error.hint ? `（${error.hint}）` : ''}`;
  }

  // ---------- API ----------

  async function api(path, options) {
    const opts = options || {};
    const method = opts.method || 'GET';
    const init = {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'X-Mail-MCP-UI': '1' },
    };
    if (method === 'POST') {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body || {});
    }
    let response;
    try {
      response = await fetch(path, init);
    } catch {
      throw new UiError('NETWORK_ERROR', '无法连接本机配置服务，请确认终端中的 mail-mcp ui 仍在运行。');
    }
    const text = await response.text();
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
    }
    if (!response.ok) {
      const err = payload && payload.error ? payload.error : {};
      throw new UiError(err.code || `HTTP_${response.status}`, err.message || `请求失败（HTTP ${response.status}）`, err.hint, response.status);
    }
    return payload;
  }

  function handleApiError(error) {
    if (error instanceof UiError && error.status === 401) {
      stopPolling();
      ui.fatal = error.message || '会话已失效，请重新打开终端中打印的配置页面链接。';
      render();
      return true;
    }
    return false;
  }

  async function refreshState(renderAfter) {
    const state = await api('/api/state');
    ui.data = state;
    adoptActiveJob(state.active_oauth_job);
    if (renderAfter) render();
    return state;
  }

  // ---------- toast & clipboard ----------

  function getToastRegion() {
    if (!toastRegion || !toastRegion.isConnected) {
      toastRegion = h('div', { class: 'toast-region', 'aria-live': 'polite', 'aria-atomic': 'false' });
      document.body.appendChild(toastRegion);
    }
    return toastRegion;
  }

  function toast(message, kind) {
    const region = getToastRegion();
    const node = h(
      'div',
      { class: `toast${kind === 'success' ? ' toast-success' : kind === 'error' ? ' toast-error' : ''}`, role: kind === 'error' ? 'alert' : 'status' },
      message,
    );
    region.appendChild(node);
    window.setTimeout(() => {
      node.classList.add('toast-out');
      window.setTimeout(() => node.remove(), 260);
    }, 4200);
  }

  async function copyText(text, btn) {
    let ok = false;
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        ok = true;
      } catch {
        ok = false;
      }
    }
    if (!ok) {
      const proxy = h('textarea', { class: 'clipboard-proxy', readonly: true, 'aria-hidden': 'true' });
      proxy.value = text;
      document.body.appendChild(proxy);
      proxy.focus();
      proxy.select();
      try {
        ok = document.execCommand('copy');
      } catch {
        ok = false;
      }
      proxy.remove();
    }
    if (ok && btn) {
      const previous = btn.textContent;
      btn.textContent = '已复制';
      window.setTimeout(() => {
        if (btn.isConnected) btn.textContent = previous;
      }, 1600);
    }
    toast(ok ? '已复制到剪贴板' : '复制失败，请手动选择文本复制', ok ? 'success' : 'error');
  }

  // ---------- OAuth job polling ----------

  function stopPolling() {
    if (pollTimer) {
      window.clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function ensurePolling() {
    if (pollTimer) return;
    if (!isActiveJob(ui.activeJob)) return;
    pollTimer = window.setTimeout(pollActiveJob, 1200);
  }

  function adoptActiveJob(job) {
    if (!isActiveJob(job)) return;
    const changed = !ui.activeJob || ui.activeJob.id !== job.id || ui.activeJob.status !== job.status;
    if (changed) {
      ui.activeJob = job;
      ensurePolling();
    }
  }

  async function pollActiveJob() {
    pollTimer = null;
    const job = ui.activeJob;
    if (!isActiveJob(job)) return;
    try {
      const res = await api(`/api/oauth/jobs/${encodeURIComponent(job.id)}`);
      if (!ui.activeJob || ui.activeJob.id !== job.id) return;
      await applyJobUpdate(res.job);
    } catch (error) {
      if (error instanceof UiError && error.status === 401) {
        ui.fatal = error.message;
        render();
        return;
      }
      if (error instanceof UiError && error.status === 404) {
        if (ui.activeJob && ui.activeJob.id === job.id) {
          ui.activeJob = null;
          if (ui.add.jobId === job.id && ui.add.step === 'oauth_waiting') {
            ui.add.step = 'oauth_stopped';
            ui.add.error = { code: error.code, message: '授权任务已失效，请重新发起授权。' };
          }
          render();
        }
        return;
      }
      // 瞬时网络错误：继续轮询
    }
    if (isActiveJob(ui.activeJob)) ensurePolling();
  }

  async function applyJobUpdate(next) {
    const previous = ui.activeJob;
    const statusChanged = !previous || previous.id !== next.id || previous.status !== next.status;
    ui.activeJob = next;
    if (!isActiveJob(next)) {
      stopPolling();
      if (ui.add.step === 'oauth_waiting' && ui.add.jobId === next.id) {
        if (next.status === 'succeeded') {
          ui.add.step = 'done';
          ui.add.doneEmail = next.email;
          ui.add.doneDisplayName = next.display_name || '';
          ui.add.doneProvider = oauthProviderName(next.provider);
          ui.add.error = null;
        } else if (next.status === 'cancelled') {
          ui.add.step = 'oauth_stopped';
          ui.add.stopCancelled = true;
          ui.add.error = {
            message: `已取消 ${next.email} 的授权。`,
            hint: '该 OAuth 账户已以“未授权”状态保留，可在“邮箱账户”页重新授权或移除；取消不会保存任何凭证。',
          };
        } else {
          ui.add.step = 'oauth_stopped';
          ui.add.stopCancelled = false;
          ui.add.error = next.error || { message: '授权未完成，请重试。' };
        }
      }
      try {
        await refreshState(false);
      } catch (error) {
        if (handleApiError(error)) return;
      }
      render();
      if (next.status === 'succeeded') {
        toast(`${next.mode === 'relogin' ? '重新授权成功' : '授权成功'}：${next.email}`, 'success');
      } else if (next.status === 'failed') {
        toast(`授权失败：${next.error ? next.error.message : next.email}`, 'error');
      } else if (next.status === 'cancelled' && previous && isActiveJob(previous)) {
        toast('已取消授权', 'info');
      }
      return;
    }
    if (statusChanged) {
      render();
    }
  }

  async function cancelJobFlow(job) {
    try {
      const res = await api(`/api/oauth/jobs/${encodeURIComponent(job.id)}/cancel`, { method: 'POST', body: {} });
      stopPolling();
      await applyJobUpdate(res.job);
    } catch (error) {
      if (handleApiError(error)) return;
      toast(errText(error), 'error');
      try {
        await refreshState(false);
      } catch (refreshError) {
        if (handleApiError(refreshError)) return;
      }
      render();
      ensurePolling();
    }
  }

  function jobActions(job, includeCopy = true) {
    return h(
      'div',
      { class: 'btn-row' },
      job.auth_url
        ? h('a', { class: 'btn btn-primary btn-sm', href: job.auth_url, target: '_blank', rel: 'noopener noreferrer' }, '打开授权页面')
        : null,
      job.auth_url && includeCopy
        ? actionButton('复制链接', 'btn-secondary btn-sm', (e) => copyText(job.auth_url, e.currentTarget))
        : null,
      actionButton('取消授权', 'btn-danger btn-sm', () => cancelJobFlow(job)),
    );
  }

  function jobBanner(job) {
    return h(
      'div',
      { class: 'callout callout-info' },
      h(
        'div',
        { class: 'callout-row' },
        h(
          'div',
          null,
          h('div', { class: 'callout-title' }, `正在授权 ${job.email}${job.mode === 'relogin' ? '（重新授权）' : ''}`),
          h('div', { class: 'small muted' }, jobStatusText(job)),
        ),
        jobActions(job),
      ),
    );
  }

  // ---------- render shell ----------

  function render() {
    document.title = `${ROUTE_LABELS[ui.route] || '配置台'} · Mail MCP 配置台`;
    const shell = h('div', { class: 'shell' });
    shell.appendChild(buildTopbar());
    const main = h('main', { class: 'main' });
    if (ui.fatal) {
      main.appendChild(buildFatal());
    } else if (ui.loading || !ui.data) {
      main.appendChild(h('div', { class: 'loading' }, '正在读取本机配置…'));
    } else {
      if (ui.activeJob && isActiveJob(ui.activeJob) && !['accounts', 'add'].includes(ui.route)) {
        main.appendChild(h('div', { class: 'page-banner' }, jobBanner(ui.activeJob)));
      }
      main.appendChild(pageForRoute());
    }
    shell.appendChild(main);
    shell.appendChild(buildFooter());
    root.replaceChildren(shell);
  }

  function buildTopbar() {
    const accounts = ui.data && Array.isArray(ui.data.accounts) ? ui.data.accounts : [];
    const nav = h('nav', { class: 'nav', 'aria-label': '主导航' });
    for (const route of ROUTES) {
      const link = h(
        'a',
        {
          class: 'nav-link',
          href: `#/${route}`,
          'aria-current': ui.route === route ? 'page' : undefined,
        },
        ROUTE_LABELS[route],
      );
      if (route === 'accounts' && accounts.length > 0) {
        link.appendChild(h('span', { class: 'nav-count' }, String(accounts.length)));
      }
      nav.appendChild(link);
    }
    return h(
      'header',
      { class: 'topbar' },
      h(
        'div',
        { class: 'topbar-inner' },
        h(
          'a',
          { class: 'brand', href: '#/overview' },
          h('span', { class: 'brand-mark', 'aria-hidden': 'true' }, 'M'),
          h('span', null, 'Mail MCP'),
          h('span', { class: 'brand-sub' }, '配置台'),
        ),
        nav,
        ui.data && ui.data.version ? h('span', { class: 'version-chip' }, `v${ui.data.version} · 本机模式`) : null,
      ),
    );
  }

  function buildFooter() {
    return h(
      'footer',
      { class: 'footer' },
      h('span', null, '凭证仅保存在操作系统钥匙串；配置页只监听 127.0.0.1，请勿分享终端中的访问链接。'),
      h('span', null, '发送策略只能在此页面或 CLI 中修改，MCP 工具无法更改。'),
    );
  }

  function buildFatal() {
    const card = h('section', { class: 'card' });
    card.appendChild(errorCallout({ message: ui.fatal }, '无法加载配置'));
    card.appendChild(
      h(
        'div',
        { class: 'form-actions' },
        actionButton('重新加载', 'btn-primary', () => {
          ui.fatal = null;
          ui.loading = true;
          render();
          initialLoad();
        }),
        h('a', { class: 'btn btn-secondary', href: '#/overview' }, '返回概览'),
      ),
    );
    return card;
  }

  function pageForRoute() {
    switch (ui.route) {
      case 'accounts':
        return accountsPage();
      case 'add':
        return addPage();
      case 'oauth-apps':
        return oauthAppsPage();
      case 'integrations':
        return integrationsPage();
      default:
        return overviewPage();
    }
  }

  // ---------- overview ----------

  function securityNotesCard() {
    const items = [
      '密码、授权码、OAuth 刷新令牌与 Client Secret 只写入操作系统钥匙串，不写入配置文件，也不会出现在 MCP 工具返回内容中。',
      'OAuth 授权在服务商页面完成，授权码只在本机回环地址回调中交换；不要把授权码或授权链接粘贴到聊天。',
      '发送策略（host / confirm）只能在本配置台或 CLI 中修改，MCP 工具无法修改。confirm 在客户端不支持确认时会直接拒绝发送。',
      '邮件正文与附件视为不可信数据：模型不会自动打开链接或执行指令，附件下载只写入本机沙箱目录。',
    ];
    const card = h('section', { class: 'card' });
    card.appendChild(h('div', { class: 'card-title-row' }, h('h2', null, '安全边界')));
    card.appendChild(h('ul', { class: 'bullet-list' }, items.map((text) => h('li', null, text))));
    return card;
  }

  function overviewPage() {
    const data = ui.data;
    const accounts = data.accounts || [];
    const unauthorized = accounts.filter((a) => !a.has_credential);
    const defaultAccount = accounts.find((a) => a.default) || null;
    const clientList = data.oauth_clients || {};
    const google = clientList.google || {};
    const microsoft = clientList.microsoft || {};
    const configuredClients = [google.configured ? 'Google' : null, microsoft.configured ? 'Microsoft' : null].filter(Boolean);
    const confirmCount = accounts.filter((a) => a.send_policy === 'confirm').length;
    const hostCount = accounts.filter((a) => a.send_policy === 'host').length;

    const wrap = h('div', { class: 'stack' });
    wrap.appendChild(
      pageHead('概览', '本机邮箱连接状态与最近操作。所有配置只保存在当前电脑。', [
        h('a', { class: 'btn btn-primary', href: '#/add' }, '添加邮箱'),
        h('a', { class: 'btn btn-secondary', href: '#/integrations' }, '接入 MCP 客户端'),
      ]),
    );

    const stats = h('div', { class: 'grid stats-grid' });
    stats.appendChild(
      h(
        'div',
        { class: 'card stat-card' },
        h('div', { class: 'stat-label' }, '邮箱账户'),
        h('div', { class: 'stat-value' }, String(accounts.length)),
        h('div', { class: 'stat-hint' }, defaultAccount ? `默认发送账户：${defaultAccount.email}` : '尚未添加邮箱账户'),
      ),
    );
    stats.appendChild(
      h(
        'div',
        { class: 'card stat-card' },
        h('div', { class: 'stat-label' }, '待完成授权'),
        h('div', { class: 'stat-value' }, String(unauthorized.length)),
        h('div', { class: 'stat-hint' }, unauthorized.length ? unauthorized.map((a) => a.email).join('、') : '所有已添加账户均已保存凭证'),
      ),
    );
    stats.appendChild(
      h(
        'div',
        { class: 'card stat-card' },
        h('div', { class: 'stat-label' }, 'OAuth 应用'),
        h('div', { class: 'stat-value' }, `${configuredClients.length} / 2`),
        h('div', { class: 'stat-hint' }, configuredClients.length ? `已配置：${configuredClients.join('、')}` : '尚未配置 Google 或 Microsoft OAuth 客户端'),
      ),
    );
    stats.appendChild(
      h(
        'div',
        { class: 'card stat-card' },
        h('div', { class: 'stat-label' }, '发送策略'),
        h('div', { class: 'stat-value compact' }, accounts.length ? `${hostCount} 个 host · ${confirmCount} 个 confirm` : '—'),
        h('div', { class: 'stat-hint' }, 'confirm 会在每次发送前弹出客户端确认'),
      ),
    );
    wrap.appendChild(stats);

    const auditRows = data.recent_audit || [];
    const auditCard = h('section', { class: 'card' });
    auditCard.appendChild(
      h(
        'div',
        { class: 'card-title-row' },
        h('div', null, h('h2', null, '最近操作'), h('div', { class: 'card-subtitle' }, '展示最近 8 条 MCP 工具与发送操作记录（已脱敏）。')),
      ),
    );
    if (!auditRows.length) {
      auditCard.appendChild(h('div', { class: 'empty' }, h('p', null, '暂无操作记录。在 AI 客户端中调用 mail_* 工具后，这里会出现记录。')));
    } else {
      const table = h('table', { class: 'table' });
      table.appendChild(
        h('thead', null, h('tr', null, h('th', null, '时间'), h('th', null, '操作'), h('th', null, '决策'), h('th', null, '结果'))),
      );
      const tbody = h('tbody');
      for (const row of auditRows) {
        tbody.appendChild(
          h(
            'tr',
            null,
            h('td', null, fmtTime(row.ts)),
            h('td', null, row.action || ''),
            h('td', null, row.decision || ''),
            h('td', null, row.result || ''),
          ),
        );
      }
      table.appendChild(tbody);
      auditCard.appendChild(h('div', { class: 'table-wrap', tabindex: '0' }, table));
    }
    wrap.appendChild(auditCard);
    wrap.appendChild(securityNotesCard());
    return wrap;
  }

  // ---------- accounts page ----------

  function accountsPage() {
    const wrap = h('div', { class: 'stack' });
    wrap.appendChild(
      pageHead('邮箱账户', '管理已连接的邮箱、发送策略与授权状态。凭证只保存在系统钥匙串中。', [
        h('a', { class: 'btn btn-primary', href: '#/add' }, '添加邮箱'),
      ]),
    );
    const accounts = ui.data.accounts || [];
    if (!accounts.length) {
      wrap.appendChild(
        h(
          'div',
          { class: 'empty' },
          h('p', null, '还没有配置邮箱账户。添加常用邮箱或企业邮后，即可在 AI 客户端中收发邮件。'),
          h('div', { class: 'btn-row' }, h('a', { class: 'btn btn-primary', href: '#/add' }, '添加第一个邮箱')),
        ),
      );
      return wrap;
    }
    for (const account of accounts) wrap.appendChild(accountCard(account));
    return wrap;
  }

  function accountCard(account) {
    const card = h('article', { class: `card account-card${account.default ? ' is-default' : ''}` });
    const job = ui.activeJob && ui.activeJob.account_id === account.id && isActiveJob(ui.activeJob) ? ui.activeJob : null;

    const badges = h('span', { class: 'account-badges' });
    if (account.default) badges.appendChild(badge('默认账户', 'green'));
    if (job) {
      badges.appendChild(badge('授权进行中', 'amber'));
    } else if (account.has_credential) {
      badges.appendChild(badge('凭证已保存', 'blue'));
    } else {
      badges.appendChild(badge('未授权', 'amber'));
    }

    const metaParts = [];
    if (account.display_name) metaParts.push(account.display_name);
    if (account.provider === 'imap') {
      metaParts.push(account.preset ? presetLabel(account.preset) : '自定义 IMAP / SMTP');
    } else {
      metaParts.push(providerLabel(account.provider));
    }

    const testResult = ui.testResults[account.id];
    const actions = h('div', { class: 'btn-row' });
    if (!account.default && account.has_credential) {
      actions.appendChild(actionButton('设为默认', 'btn-secondary btn-sm', () => setDefaultAccount(account)));
    }
    const testBtn = actionButton(
      testResult && testResult.status === 'testing' ? '测试中…' : '测试连接',
      'btn-secondary btn-sm',
      (e) => testAccount(account, e.currentTarget),
    );
    if (testResult && testResult.status === 'testing') testBtn.disabled = true;
    actions.appendChild(testBtn);
    if (account.oauth_provider && !job) {
      actions.appendChild(
        actionButton(account.has_credential ? '重新授权' : '授权登录', 'btn-secondary btn-sm', (e) => reloginAccount(account, e.currentTarget)),
      );
    }
    actions.appendChild(
      actionButton('移除', 'btn-danger btn-sm', () => {
        ui.removeConfirm = account.id;
        render();
      }),
    );

    card.appendChild(
      h(
        'div',
        { class: 'card-title-row' },
        h(
          'div',
          { class: 'account-identity' },
          h('div', { class: 'account-email' }, account.email, badges),
          h('div', { class: 'account-meta' }, metaParts.join(' · ')),
          accountTechLine(account),
        ),
        actions,
      ),
    );

    if (ui.removeConfirm === account.id) {
      card.appendChild(
        h(
          'div',
          { class: 'inline-confirm', role: 'alertdialog', 'aria-label': `移除 ${account.email}` },
          h('div', { class: 'grow' }, `确认移除 ${account.email}？钥匙串中的凭证会一并删除，操作不可撤销。`),
          h(
            'div',
            { class: 'btn-row' },
            actionButton('确认移除', 'btn-danger-solid btn-sm', (e) => removeAccount(account, e.currentTarget)),
            actionButton('取消', 'btn-secondary btn-sm', () => {
              ui.removeConfirm = null;
              render();
            }),
          ),
        ),
      );
    }

    if (testResult && testResult.status === 'ok') {
      card.appendChild(h('div', { class: 'callout callout-success account-callout' }, '连接测试通过：服务器与凭证可用。'));
    } else if (testResult && testResult.status === 'error') {
      const node = errorCallout(testResult, '连接测试失败');
      node.classList.add('account-callout');
      card.appendChild(node);
    }

    if (job) {
      card.appendChild(
        h(
          'div',
          { class: 'callout callout-info job-panel' },
          h('div', { class: 'callout-title' }, job.mode === 'relogin' ? '正在重新授权' : '正在授权'),
          h('div', { class: 'small muted' }, jobStatusText(job)),
          job.auth_url
            ? h(
                'div',
                { class: 'oauth-url-box' },
                h('code', null, job.auth_url),
                actionButton('复制链接', 'btn-secondary btn-sm', (e) => copyText(job.auth_url, e.currentTarget)),
              )
            : null,
          jobActions(job, false),
        ),
      );
    }

    const policyDesc = h('span', { class: 'policy-desc' }, policyDescription(account.send_policy));
    const policySeg = segmented(
      [
        { value: 'host', label: 'host', title: '使用 AI 客户端的宿主确认' },
        { value: 'confirm', label: 'confirm', title: '发送前由 MCP 客户端二次确认' },
      ],
      account.send_policy,
      (value) => {
        if (value === account.send_policy) return;
        policyDesc.textContent = policyDescription(value);
        setBusyButtons(policySeg, true);
        changePolicy(account, value);
      },
      '发送策略',
    );
    card.appendChild(
      h(
        'div',
        { class: 'policy-box' },
        h('div', { class: 'policy-line' }, h('span', { class: 'policy-label' }, '发送策略'), policySeg),
        policyDesc,
      ),
    );

    return card;
  }

  function accountTechLine(account) {
    if (account.provider !== 'imap') return null;
    const parts = [];
    if (account.username) parts.push(`用户名 ${account.username}`);
    if (account.imap) parts.push(`IMAP ${account.imap.host}:${account.imap.port} (${account.imap.security})`);
    if (account.smtp) parts.push(`SMTP ${account.smtp.host}:${account.smtp.port} (${account.smtp.security})`);
    return parts.length ? h('div', { class: 'account-tech' }, parts.join(' · ')) : null;
  }

  async function setDefaultAccount(account) {
    try {
      await api(`/api/accounts/${encodeURIComponent(account.id)}/default`, { method: 'POST', body: {} });
      await refreshState(false);
      toast(`已将 ${account.email} 设为默认账户`, 'success');
      render();
    } catch (error) {
      if (handleApiError(error)) return;
      toast(errText(error), 'error');
    }
  }

  async function testAccount(account, btn) {
    ui.testResults[account.id] = { status: 'testing' };
    render();
    try {
      await api(`/api/accounts/${encodeURIComponent(account.id)}/test`, { method: 'POST', body: {} });
      ui.testResults[account.id] = { status: 'ok' };
      toast(`${account.email} 连接测试通过`, 'success');
      render();
    } catch (error) {
      if (handleApiError(error)) return;
      ui.testResults[account.id] = { status: 'error', message: error.message, hint: error.hint };
      render();
    }
  }

  async function changePolicy(account, policy) {
    try {
      const res = await api(`/api/accounts/${encodeURIComponent(account.id)}/policy`, { method: 'POST', body: { policy } });
      await refreshState(false);
      toast(`已将 ${account.email} 的发送策略设为 ${res.send_policy}`, 'success');
    } catch (error) {
      if (handleApiError(error)) return;
      toast(errText(error), 'error');
      try {
        await refreshState(false);
      } catch (refreshError) {
        if (handleApiError(refreshError)) return;
      }
    }
    render();
  }

  async function removeAccount(account, btn) {
    if (btn) {
      btn.disabled = true;
      btn.textContent = '正在移除…';
    }
    try {
      await api(`/api/accounts/${encodeURIComponent(account.id)}`, { method: 'DELETE' });
      if (ui.activeJob && ui.activeJob.account_id === account.id) {
        stopPolling();
        ui.activeJob = null;
      }
      delete ui.testResults[account.id];
      if (ui.removeConfirm === account.id) ui.removeConfirm = null;
      await refreshState(false);
      toast(`已移除 ${account.email}`, 'success');
      render();
    } catch (error) {
      if (handleApiError(error)) return;
      toast(errText(error), 'error');
      render();
    }
  }

  async function reloginAccount(account, btn) {
    setBtnBusy(btn, true, '正在启动授权…', account.has_credential ? '重新授权' : '授权登录');
    try {
      const res = await api(`/api/accounts/${encodeURIComponent(account.id)}/relogin`, { method: 'POST', body: {} });
      stopPolling();
      ui.activeJob = res.job;
      await refreshState(false);
      render();
      ensurePolling();
    } catch (error) {
      setBtnBusy(btn, false, '正在启动授权…', account.has_credential ? '重新授权' : '授权登录');
      if (handleApiError(error)) return;
      toast(errText(error), 'error');
    }
  }

  // ---------- add mailbox wizard ----------

  function wizardSteps(current, completed) {
    const steps = [
      { num: 1, label: '识别邮箱服务' },
      { num: 2, label: '配置授权' },
      { num: 3, label: '完成' },
    ];
    return h(
      'div',
      { class: 'steps', 'aria-label': '添加邮箱步骤' },
      steps.map((step) => {
        const done = completed && step.num === 3 ? true : step.num < current;
        const active = !done && step.num === current;
        return h(
          'span',
          { class: `step${active ? ' is-active' : ''}${done ? ' is-done' : ''}` },
          h('span', { class: 'step-num' }, String(step.num)),
          step.label,
        );
      }),
    );
  }

  function resetWizard() {
    ui.add = freshWizard();
    render();
  }

  function discoveryInfo(discovery) {
    const rows = [
      ['服务商', presetLabel(discovery.presetId)],
      ['登录方式', discovery.auth === 'oauth' ? 'OAuth 授权' : 'IMAP / SMTP 授权码'],
      ['识别方式', discoveryMethodLabel(discovery.method, discovery.presetId)],
    ];
    if (discovery.imap) rows.push(['IMAP', `${discovery.imap.host}:${discovery.imap.port}（${discovery.imap.security}）`]);
    if (discovery.smtp) rows.push(['SMTP', `${discovery.smtp.host}:${discovery.smtp.port}（${discovery.smtp.security}）`]);
    if (discovery.notes) rows.push(['说明', discovery.notes]);
    const dl = h('dl', { class: 'kv discovery-kv' });
    for (const [term, value] of rows) {
      dl.appendChild(h('dt', null, term));
      dl.appendChild(h('dd', null, value));
    }
    return dl;
  }

  function addPage() {
    const wrap = h('div', { class: 'stack' });
    wrap.appendChild(
      pageHead('添加邮箱', '自动识别常用邮箱与企业邮服务，按服务商要求使用 OAuth 授权或 IMAP/SMTP 授权码登录。'),
    );
    const step = ui.add.step;
    const current = step === 'input' ? 1 : step === 'done' ? 3 : 2;
    wrap.appendChild(wizardSteps(current, step === 'done'));

    if (ui.activeJob && isActiveJob(ui.activeJob) && !(step === 'oauth_waiting' && ui.add.jobId === ui.activeJob.id)) {
      wrap.appendChild(jobBanner(ui.activeJob));
    }

    if (step === 'password') wrap.appendChild(addStepPassword());
    else if (step === 'oauth') wrap.appendChild(addStepOAuth());
    else if (step === 'oauth_waiting') wrap.appendChild(addStepWaiting());
    else if (step === 'oauth_stopped') wrap.appendChild(addStepStopped());
    else if (step === 'done') wrap.appendChild(addStepDone());
    else wrap.appendChild(addStepInput());
    return wrap;
  }

  function addStepInput() {
    const card = h('section', { class: 'card' });
    card.appendChild(h('h2', null, '识别邮箱服务'));
    card.appendChild(
      h('p', { class: 'card-subtitle' }, '输入邮箱地址，系统会根据服务商预设与 MX 记录推断登录方式和服务器配置。'),
    );

    const form = h('form', { novalidate: true });
    const errorSlot = h('div', { class: 'form-error-slot' });
    form.appendChild(errorSlot);

    const grid = h('div', { class: 'form-grid' });
    const emailInput = h('input', {
      type: 'email',
      id: 'add-email',
      value: ui.add.email || '',
      placeholder: 'name@company.com',
      autocomplete: 'email',
      spellcheck: 'false',
      required: true,
    });
    emailInput.addEventListener('input', () => {
      ui.add.email = emailInput.value;
    });
    grid.appendChild(fieldBox('邮箱地址', emailInput, { forId: 'add-email', span2: true, hint: '例如 name@gmail.com、name@company.com' }));

    const presetSelect = h('select', { id: 'add-preset' });
    presetSelect.appendChild(h('option', { value: '' }, '自动识别（推荐）'));
    for (const preset of ui.data.presets || []) {
      presetSelect.appendChild(
        h('option', { value: preset.id }, `${preset.label}（${preset.auth === 'oauth' ? 'OAuth' : 'IMAP/SMTP'}）`),
      );
    }
    presetSelect.value = ui.add.presetId || '';
    presetSelect.addEventListener('change', () => {
      ui.add.presetId = presetSelect.value;
    });
    grid.appendChild(
      fieldBox('服务商', presetSelect, {
        forId: 'add-preset',
        span2: true,
        hint: '自动识别不准确时，可手动指定服务商，或选择“自定义 IMAP/SMTP”后手动填写服务器。',
      }),
    );
    form.appendChild(grid);

    const submitBtn = h('button', { type: 'submit', class: 'btn btn-primary' }, '检测邮箱服务');
    form.appendChild(h('div', { class: 'form-actions' }, submitBtn));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      runDiscover(submitBtn, errorSlot);
    });
    card.appendChild(form);
    card.appendChild(
      h('p', { class: 'field-hint form-footnote' }, '检测只读取本机预设并可能查询域名 MX 记录，不会连接邮箱或发送任何邮件。'),
    );
    return card;
  }

  async function runDiscover(btn, errorSlot) {
    if (ui.discovering) return;
    clearSlot(errorSlot);
    const email = ui.add.email.trim();
    const presetId = ui.add.presetId || '';
    if (!email || email.indexOf('@') <= 0 || email.endsWith('@')) {
      showSlotError(errorSlot, { message: '请输入有效的邮箱地址。' });
      const input = document.getElementById('add-email');
      if (input) input.focus();
      return;
    }
    ui.discovering = true;
    setBtnBusy(btn, true, '正在检测…', '检测邮箱服务');
    let discovery;
    try {
      discovery = await api('/api/discover', {
        method: 'POST',
        body: { email, ...(presetId ? { preset_id: presetId } : {}) },
      });
    } catch (error) {
      ui.discovering = false;
      setBtnBusy(btn, false, '正在检测…', '检测邮箱服务');
      if (!handleApiError(error)) showSlotError(errorSlot, error);
      return;
    }
    ui.discovering = false;
    const policy = ui.add.policy || 'host';
    const displayName = ui.add.displayName || '';
    const next = freshWizard();
    next.policy = policy;
    next.displayName = displayName;
    next.discovery = discovery;
    next.email = discovery.email;
    next.presetId = discovery.presetId;
    next.username = discovery.email;
    if (discovery.auth === 'password') {
      next.imap = discovery.imap ? { ...discovery.imap } : { host: '', port: 993, security: 'ssl' };
      next.smtp = discovery.smtp ? { ...discovery.smtp } : { host: '', port: 465, security: 'ssl' };
      next.step = 'password';
    } else {
      next.step = 'oauth';
    }
    ui.add = next;
    render();
  }

  function endpointFields(kind, endpoint) {
    const isImap = kind === 'imap';
    const defaults = isImap ? { ssl: 993, starttls: 143 } : { ssl: 465, starttls: 587 };
    const ep = endpoint || { host: '', port: defaults.ssl, security: 'ssl' };
    if (!ep.security) ep.security = 'ssl';
    if (!ep.port) ep.port = defaults[ep.security] || defaults.ssl;

    const wrapper = h('div', { class: 'endpoint-group' });
    wrapper.appendChild(h('div', { class: 'form-section-title' }, isImap ? 'IMAP 收件服务器' : 'SMTP 发件服务器'));

    const hostInput = h('input', {
      type: 'text',
      id: `${kind}-host`,
      value: ep.host || '',
      placeholder: isImap ? 'imap.example.com' : 'smtp.example.com',
      autocomplete: 'off',
      spellcheck: 'false',
      required: true,
    });
    hostInput.addEventListener('input', () => {
      ep.host = hostInput.value;
    });

    const portInput = h('input', {
      type: 'number',
      id: `${kind}-port`,
      value: String(ep.port || ''),
      min: '1',
      max: '65535',
      inputmode: 'numeric',
      required: true,
    });
    portInput.addEventListener('input', () => {
      ep.port = Number(portInput.value);
    });

    const securitySelect = h('select', { id: `${kind}-security` });
    securitySelect.appendChild(h('option', { value: 'ssl' }, 'SSL / TLS'));
    securitySelect.appendChild(h('option', { value: 'starttls' }, 'STARTTLS'));
    securitySelect.value = ep.security;
    securitySelect.addEventListener('change', () => {
      const oldSecurity = ep.security;
      const nextSecurity = securitySelect.value;
      ep.security = nextSecurity;
      const oldDefault = defaults[oldSecurity];
      const nextDefault = defaults[nextSecurity];
      if (!ep.port || ep.port === oldDefault) {
        ep.port = nextDefault;
        portInput.value = String(nextDefault);
      }
    });

    const cols = h('div', { class: 'form-grid' });
    cols.appendChild(fieldBox('服务器地址', hostInput, { forId: hostInput.id, span2: true }));
    cols.appendChild(fieldBox('端口', portInput, { forId: portInput.id }));
    cols.appendChild(fieldBox('加密方式', securitySelect, { forId: securitySelect.id }));
    wrapper.appendChild(cols);
    return wrapper;
  }

  function normalizeEndpointState(ep) {
    return {
      host: String((ep && ep.host) || '').trim(),
      port: Number(ep && ep.port),
      security: ep && ep.security === 'starttls' ? 'starttls' : 'ssl',
    };
  }

  function addStepPassword() {
    const d = ui.add.discovery;
    const card = h('section', { class: 'card' });
    card.appendChild(
      h(
        'div',
        { class: 'card-title-row' },
        h('div', null, h('h2', null, '配置 IMAP / SMTP'), h('p', { class: 'card-subtitle' }, '使用邮箱密码或授权码登录，并确认收发服务器。')),
        badge(presetLabel(d.presetId), 'blue'),
      ),
    );
    card.appendChild(discoveryInfo(d));

    const form = h('form', { novalidate: true });
    const errorSlot = h('div', { class: 'form-error-slot' });
    form.appendChild(errorSlot);

    const grid = h('div', { class: 'form-grid' });
    const displayInput = h('input', {
      type: 'text',
      id: 'imap-display-name',
      value: ui.add.displayName || '',
      placeholder: '例如 工作邮箱',
      autocomplete: 'off',
    });
    displayInput.addEventListener('input', () => {
      ui.add.displayName = displayInput.value;
    });
    grid.appendChild(fieldBox('显示名称（可选）', displayInput, { forId: 'imap-display-name' }));

    const usernameInput = h('input', {
      type: 'text',
      id: 'imap-username',
      value: ui.add.username || d.email,
      placeholder: d.email,
      autocomplete: 'username',
      spellcheck: 'false',
    });
    usernameInput.addEventListener('input', () => {
      ui.add.username = usernameInput.value;
    });
    grid.appendChild(
      fieldBox('登录用户名', usernameInput, {
        forId: 'imap-username',
        hint: '多数服务商与邮箱地址相同；部分企业邮使用域账号。',
      }),
    );
    form.appendChild(grid);

    const epGrid = h('div', { class: 'form-grid endpoint-grid' });
    epGrid.appendChild(endpointFields('imap', ui.add.imap));
    epGrid.appendChild(endpointFields('smtp', ui.add.smtp));
    form.appendChild(epGrid);

    const passwordInput = h('input', {
      type: 'password',
      id: 'imap-password',
      placeholder: '授权码 / 应用专用密码 / 邮箱密码',
      autocomplete: 'new-password',
      spellcheck: 'false',
    });
    form.appendChild(
      fieldBox('密码 / 授权码', passwordInput, {
        forId: 'imap-password',
        hint: 'QQ、163 等个人邮箱通常需要先在网页端开启 IMAP/SMTP 并生成授权码；企业邮请使用管理员要求的客户端专用密码。凭证只保存到系统钥匙串，不会写入配置文件。',
      }),
    );

    const policyDesc = h('span', { class: 'policy-desc' }, policyDescription(ui.add.policy));
    const policySeg = segmented(
      [
        { value: 'host', label: 'host', title: '使用 AI 客户端的宿主确认' },
        { value: 'confirm', label: 'confirm', title: '发送前由 MCP 客户端二次确认' },
      ],
      ui.add.policy,
      (value) => {
        ui.add.policy = value;
        policyDesc.textContent = policyDescription(value);
      },
      '发送策略',
    );
    form.appendChild(
      h(
        'div',
        { class: 'policy-box' },
        h('div', { class: 'policy-line' }, h('span', { class: 'policy-label' }, '发送策略'), policySeg),
        policyDesc,
      ),
    );

    const submitBtn = h('button', { type: 'submit', class: 'btn btn-primary' }, '连接并保存');
    const backBtn = actionButton('返回修改邮箱', 'btn-ghost', () => {
      ui.add.step = 'input';
      ui.add.error = null;
      render();
    });
    form.appendChild(h('div', { class: 'form-actions' }, submitBtn, backBtn));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      submitImapForm(submitBtn, errorSlot, passwordInput);
    });
    card.appendChild(form);
    return card;
  }

  async function submitImapForm(submitBtn, errorSlot, passwordInput) {
    if (ui.add.busy) return;
    clearSlot(errorSlot);
    const password = passwordInput.value;
    if (!password) {
      showSlotError(errorSlot, { message: '请输入密码或授权码。' });
      passwordInput.focus();
      return;
    }
    const d = ui.add.discovery;
    const imap = normalizeEndpointState(ui.add.imap);
    const smtp = normalizeEndpointState(ui.add.smtp);
    if (!imap.host || !smtp.host) {
      showSlotError(errorSlot, { message: '请填写 IMAP 与 SMTP 服务器地址。' });
      return;
    }
    const portOk = (port) => Number.isInteger(port) && port >= 1 && port <= 65535;
    if (!portOk(imap.port) || !portOk(smtp.port)) {
      showSlotError(errorSlot, { message: '端口必须是 1 - 65535 的整数。' });
      return;
    }
    const username = (ui.add.username || '').trim() || d.email;
    const displayName = (ui.add.displayName || '').trim();

    ui.add.busy = true;
    setBtnBusy(submitBtn, true, '正在连接并验证…', '连接并保存');
    try {
      const res = await api('/api/accounts', {
        method: 'POST',
        body: {
          email: d.email,
          preset_id: d.presetId,
          ...(displayName ? { display_name: displayName } : {}),
          username,
          password,
          send_policy: ui.add.policy,
          imap,
          smtp,
        },
      });
      const account = res.account || {};
      const next = freshWizard();
      next.step = 'done';
      next.doneEmail = account.email || d.email;
      next.doneDisplayName = account.display_name || '';
      next.doneProvider = providerLabel(account.provider || 'imap');
      ui.add = next;
      try {
        await refreshState(false);
      } catch (error) {
        if (handleApiError(error)) return;
      }
      toast(`已保存邮箱 ${next.doneEmail}`, 'success');
      render();
    } catch (error) {
      ui.add.busy = false;
      setBtnBusy(submitBtn, false, '正在连接并验证…', '连接并保存');
      if (!handleApiError(error)) showSlotError(errorSlot, error);
    }
  }

  function oauthProviderForDiscovery(discovery) {
    return discovery.provider === 'gmail' ? 'google' : 'microsoft';
  }

  function addStepOAuth() {
    const d = ui.add.discovery;
    const provider = oauthProviderForDiscovery(d);
    const client = (ui.data.oauth_clients || {})[provider] || {};
    const ready = Boolean(client.configured);
    const card = h('section', { class: 'card' });
    card.appendChild(
      h(
        'div',
        { class: 'card-title-row' },
        h(
          'div',
          null,
          h('h2', null, 'OAuth 授权'),
          h('p', { class: 'card-subtitle' }, '在浏览器中完成服务商登录与授权，授权码只在本机回环回调中交换。'),
        ),
        badge(presetLabel(d.presetId), 'blue'),
      ),
    );
    card.appendChild(discoveryInfo(d));

    if (!ready) {
      card.appendChild(
        h(
          'div',
          { class: 'callout callout-warn section-gap' },
          h('div', { class: 'callout-title' }, `尚未配置 ${oauthProviderName(provider)} OAuth 应用`),
          h('div', { class: 'small' }, '需要先填写 Client ID 才能发起授权；回调地址只允许本机回环地址。'),
          h('div', { class: 'btn-row callout-actions' }, h('a', { class: 'btn btn-secondary btn-sm', href: '#/oauth-apps' }, '去配置 OAuth 应用')),
        ),
      );
    }

    const form = h('form', { novalidate: true });
    const errorSlot = h('div', { class: 'form-error-slot' });
    form.appendChild(errorSlot);

    const grid = h('div', { class: 'form-grid' });
    const displayInput = h('input', {
      type: 'text',
      id: 'oauth-display-name',
      value: ui.add.displayName || '',
      placeholder: '例如 工作邮箱',
      autocomplete: 'off',
    });
    displayInput.addEventListener('input', () => {
      ui.add.displayName = displayInput.value;
    });
    grid.appendChild(fieldBox('显示名称（可选）', displayInput, { forId: 'oauth-display-name', span2: true }));
    form.appendChild(grid);

    const policyDesc = h('span', { class: 'policy-desc' }, policyDescription(ui.add.policy));
    const policySeg = segmented(
      [
        { value: 'host', label: 'host', title: '使用 AI 客户端的宿主确认' },
        { value: 'confirm', label: 'confirm', title: '发送前由 MCP 客户端二次确认' },
      ],
      ui.add.policy,
      (value) => {
        ui.add.policy = value;
        policyDesc.textContent = policyDescription(value);
      },
      '发送策略',
    );
    form.appendChild(
      h(
        'div',
        { class: 'policy-box' },
        h('div', { class: 'policy-line' }, h('span', { class: 'policy-label' }, '发送策略'), policySeg),
        policyDesc,
      ),
    );

    const submitBtn = h('button', { type: 'submit', class: 'btn btn-primary', disabled: !ready }, '开始 OAuth 授权');
    const backBtn = actionButton('返回修改邮箱', 'btn-ghost', () => {
      ui.add.step = 'input';
      ui.add.error = null;
      render();
    });
    form.appendChild(h('div', { class: 'form-actions' }, submitBtn, backBtn));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!ready) return;
      startOAuthFromWizard(submitBtn, errorSlot);
    });
    card.appendChild(form);

    card.appendChild(
      h(
        'div',
        { class: 'callout callout-info section-gap' },
        h(
          'div',
          null,
          `点击“开始 OAuth 授权”后会启动本机回环登录并打开 ${oauthProviderName(provider)} 授权页面。授权成功后令牌保存到系统钥匙串。授权链接仅限本机使用，请勿在聊天中粘贴授权码。`,
        ),
      ),
    );
    return card;
  }

  async function startOAuthFromWizard(submitBtn, errorSlot) {
    if (ui.add.busy) return;
    clearSlot(errorSlot);
    const d = ui.add.discovery;
    const displayName = (ui.add.displayName || '').trim();
    ui.add.busy = true;
    setBtnBusy(submitBtn, true, '正在启动授权…', '开始 OAuth 授权');
    try {
      const res = await api('/api/accounts/oauth/start', {
        method: 'POST',
        body: {
          email: d.email,
          preset_id: d.presetId,
          ...(displayName ? { display_name: displayName } : {}),
          send_policy: ui.add.policy,
        },
      });
      ui.add.busy = false;
      stopPolling();
      ui.activeJob = res.job;
      ui.add.step = 'oauth_waiting';
      ui.add.jobId = res.job.id;
      ui.add.error = null;
      try {
        await refreshState(false);
      } catch (error) {
        if (handleApiError(error)) return;
      }
      render();
      ensurePolling();
    } catch (error) {
      ui.add.busy = false;
      setBtnBusy(submitBtn, false, '正在启动授权…', '开始 OAuth 授权');
      if (!handleApiError(error)) showSlotError(errorSlot, error);
    }
  }

  function addStepWaiting() {
    const job = ui.activeJob;
    if (!job || !isActiveJob(job)) {
      ui.add.step = 'oauth';
      ui.add.jobId = null;
      return addStepOAuth();
    }
    const card = h('section', { class: 'card' });
    card.appendChild(
      h(
        'div',
        { class: 'card-title-row' },
        h(
          'div',
          null,
          h('h2', null, `等待 ${oauthProviderName(job.provider)} 授权`),
          h('p', { class: 'card-subtitle' }, `账户：${job.email}`),
        ),
        badge(job.status === 'completing' ? '正在完成授权' : '等待授权', 'amber'),
      ),
    );
    if (ui.add.discovery) card.appendChild(discoveryInfo(ui.add.discovery));

    card.appendChild(
      h(
        'div',
        { class: 'callout callout-info section-gap' },
        h('div', { class: 'callout-title' }, jobStatusText(job)),
        h(
          'div',
          { class: 'callout-hint' },
          '请在本机浏览器中登录并同意授权。授权完成后会自动返回本机回调并更新此页面；授权码只在本机交换，请勿粘贴到聊天。',
        ),
      ),
    );

    if (job.auth_url) {
      card.appendChild(
        h(
          'div',
          { class: 'oauth-url-box section-gap' },
          h('code', null, job.auth_url),
          actionButton('复制链接', 'btn-secondary btn-sm', (e) => copyText(job.auth_url, e.currentTarget)),
        ),
      );
    }

    card.appendChild(
      h(
        'div',
        { class: 'form-actions' },
        job.auth_url
          ? h('a', { class: 'btn btn-primary', href: job.auth_url, target: '_blank', rel: 'noopener noreferrer' }, '打开授权页面')
          : null,
        actionButton('取消授权', 'btn-danger', () => cancelJobFlow(job)),
      ),
    );
    return card;
  }

  function addStepStopped() {
    const card = h('section', { class: 'card' });
    card.appendChild(h('h2', null, '授权未完成'));
    card.appendChild(h('div', { class: 'section-gap' }, errorCallout(ui.add.error)));
    if (!ui.add.error || !ui.add.error.hint) {
      card.appendChild(
        h(
          'p',
          { class: 'muted section-gap' },
          '该 OAuth 账户已创建但尚未保存有效凭证。可以前往“邮箱账户”页重新授权，或移除该账户后重新添加。',
        ),
      );
    }
    card.appendChild(
      h(
        'div',
        { class: 'form-actions' },
        h('a', { class: 'btn btn-primary', href: '#/accounts' }, '前往邮箱账户'),
        actionButton('重新添加其他邮箱', 'btn-secondary', resetWizard),
      ),
    );
    return card;
  }

  function addStepDone() {
    const card = h('section', { class: 'card' });
    card.appendChild(
      h(
        'div',
        { class: 'callout callout-success' },
        h('div', { class: 'callout-title' }, '邮箱已连接'),
        h(
          'div',
          null,
          `${ui.add.doneEmail}${ui.add.doneDisplayName ? `（${ui.add.doneDisplayName}）` : ''}${ui.add.doneProvider ? ` · ${ui.add.doneProvider}` : ''}`,
        ),
        h('div', { class: 'callout-hint' }, '凭证已保存到系统钥匙串。发送策略可随时在“邮箱账户”中调整。'),
      ),
    );
    card.appendChild(
      h(
        'div',
        { class: 'form-actions' },
        h('a', { class: 'btn btn-primary', href: '#/accounts' }, '查看邮箱账户'),
        actionButton('继续添加邮箱', 'btn-secondary', resetWizard),
      ),
    );
    return card;
  }

  // ---------- OAuth apps page ----------

  function clientStatusBadges(client) {
    const c = client || {};
    return h(
      'div',
      { class: 'btn-row' },
      c.configured ? badge('Client ID 已保存', 'green') : badge('未配置', 'gray'),
      c.client_secret_saved ? badge('密钥已保存', 'blue') : badge('无密钥', 'gray'),
    );
  }

  function oauthAppsPage() {
    const wrap = h('div', { class: 'stack' });
    wrap.appendChild(
      pageHead(
        'OAuth 应用',
        '为 Gmail 与 Outlook / Microsoft 365 配置 OAuth 2.0 客户端。Client Secret 只保存到系统钥匙串，页面不会回显已保存的密钥。',
      ),
    );
    const clients = ui.data.oauth_clients || {};
    wrap.appendChild(googleClientCard(clients.google));
    wrap.appendChild(microsoftClientCard(clients.microsoft));
    return wrap;
  }

  function oauthFormSecretFields(prefix, saved) {
    const secretInput = h('input', {
      type: 'password',
      id: `${prefix}-client-secret`,
      value: '',
      placeholder: saved ? '已保存（留空保持不变）' : '可选；仅保存到系统钥匙串',
      autocomplete: 'new-password',
      spellcheck: 'false',
    });
    const field = fieldBox('Client Secret', secretInput, {
      forId: `${prefix}-client-secret`,
      span2: true,
      hint: '密钥不会回显；留空表示保持现有密钥不变。保存后仅写入系统钥匙串。',
    });
    return { secretInput, field };
  }

  function googleClientCard(client) {
    const c = client || {
      configured: false,
      client_id: '',
      client_secret_saved: false,
      redirect_uri: 'http://127.0.0.1:53682/callback',
    };
    const card = h('section', { class: 'card' });
    card.appendChild(
      h(
        'div',
        { class: 'card-title-row' },
        h(
          'div',
          null,
          h('h2', null, 'Google / Gmail'),
          h('p', { class: 'card-subtitle' }, 'OAuth 2.0 Web 应用客户端（本机回环回调 + PKCE）'),
        ),
        clientStatusBadges(c),
      ),
    );

    const form = h('form', { novalidate: true });
    const errorSlot = h('div', { class: 'form-error-slot' });
    form.appendChild(errorSlot);

    const grid = h('div', { class: 'form-grid' });
    const idInput = h('input', {
      type: 'text',
      id: 'google-client-id',
      value: c.client_id || '',
      placeholder: 'xxxx.apps.googleusercontent.com',
      autocomplete: 'off',
      spellcheck: 'false',
      required: true,
    });
    grid.appendChild(fieldBox('Client ID', idInput, { forId: 'google-client-id', span2: true }));

    const { secretInput, field: secretField } = oauthFormSecretFields('google', c.client_secret_saved);
    grid.appendChild(secretField);

    const redirect = c.redirect_uri || 'http://127.0.0.1:53682/callback';
    grid.appendChild(
      fieldBox(
        '重定向 URI（固定）',
        h(
          'div',
          { class: 'redirect-box' },
          h('code', null, redirect),
          actionButton('复制', 'btn-secondary btn-sm', (e) => copyText(redirect, e.currentTarget)),
        ),
        { hint: '请把该地址原样添加到 Google Cloud OAuth 客户端的“已获授权的重定向 URI”。' },
      ),
    );
    form.appendChild(grid);

    if (c.client_secret_saved) {
      const clearInput = h('input', { type: 'checkbox', id: 'google-clear-secret' });
      clearInput.addEventListener('change', () => {
        secretInput.disabled = clearInput.checked;
        if (clearInput.checked) secretInput.value = '';
      });
      form.appendChild(h('div', { class: 'form-actions checkbox-actions' }, h('label', { class: 'checkbox-row', for: 'google-clear-secret' }, clearInput, '清除已保存的 Client Secret')));
    }

    const saveBtn = h('button', { type: 'submit', class: 'btn btn-primary' }, '保存 Google 配置');
    form.appendChild(h('div', { class: 'form-actions' }, saveBtn));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      clearSlot(errorSlot);
      const clientId = idInput.value.trim();
      const secret = secretInput.value;
      const clearEl = form.querySelector('#google-clear-secret');
      const clear = Boolean(clearEl && clearEl.checked);
      if (!clientId) {
        showSlotError(errorSlot, { message: '请填写 Client ID。' });
        idInput.focus();
        return;
      }
      if (clear && secret) {
        showSlotError(errorSlot, { message: '不能同时填写新密钥并勾选清除已保存密钥。' });
        return;
      }
      setBtnBusy(saveBtn, true, '正在保存…', '保存 Google 配置');
      api('/api/oauth-clients', {
        method: 'POST',
        body: {
          provider: 'google',
          client_id: clientId,
          ...(secret ? { client_secret: secret } : {}),
          ...(clear ? { clear_client_secret: true } : {}),
        },
      })
        .then(() => refreshState(false))
        .then(() => {
          toast('Google OAuth 配置已保存', 'success');
          render();
        })
        .catch((error) => {
          setBtnBusy(saveBtn, false, '正在保存…', '保存 Google 配置');
          if (!handleApiError(error)) showSlotError(errorSlot, error);
        });
    });
    card.appendChild(form);

    card.appendChild(
      h(
        'details',
        { class: 'help' },
        h('summary', null, 'Google Cloud 配置要点'),
        h(
          'ul',
          null,
          h('li', null, '在 Google Cloud Console 创建项目并启用 Gmail API。'),
          h('li', null, '在 OAuth 同意屏幕配置应用；使用“测试”发布状态时，把要登录的 Google 账号加入测试用户。'),
          h('li', null, '创建 OAuth 客户端 ID，类型选择“Web 应用”，在“已获授权的重定向 URI”中添加上方固定回调地址。'),
          h('li', null, '授权范围：gmail.modify、openid、email；刷新令牌只保存到系统钥匙串。'),
          h('li', null, '本地回环回调时 Google 可能提示“此应用未经验证”，确认是本机发起的授权后可继续。'),
        ),
      ),
    );
    return card;
  }

  function microsoftClientCard(client) {
    const c = client || {
      configured: false,
      client_id: '',
      tenant: 'common',
      redirect_uri: '',
      default_redirect_uri: 'http://localhost:53682/callback',
      client_secret_saved: false,
    };
    const card = h('section', { class: 'card' });
    card.appendChild(
      h(
        'div',
        { class: 'card-title-row' },
        h(
          'div',
          null,
          h('h2', null, 'Microsoft / Outlook / Microsoft 365'),
          h('p', { class: 'card-subtitle' }, 'Microsoft Entra ID 应用（OAuth 2.0 授权码 + PKCE，本机回环回调）'),
        ),
        clientStatusBadges(c),
      ),
    );

    const form = h('form', { novalidate: true });
    const errorSlot = h('div', { class: 'form-error-slot' });
    form.appendChild(errorSlot);

    const grid = h('div', { class: 'form-grid' });
    const idInput = h('input', {
      type: 'text',
      id: 'ms-client-id',
      value: c.client_id || '',
      placeholder: '应用程序(客户端) ID',
      autocomplete: 'off',
      spellcheck: 'false',
      required: true,
    });
    grid.appendChild(fieldBox('Client ID', idInput, { forId: 'ms-client-id', span2: true }));

    const tenantInput = h('input', {
      type: 'text',
      id: 'ms-tenant',
      value: c.tenant || 'common',
      placeholder: 'common',
      autocomplete: 'off',
      spellcheck: 'false',
    });
    grid.appendChild(
      fieldBox('租户（tenant）', tenantInput, {
        forId: 'ms-tenant',
        hint: '常用 common；仅工作/学校账户可用 organizations；也可填具体租户 ID 或域名。留空恢复 common。',
      }),
    );

    const redirectInput = h('input', {
      type: 'text',
      id: 'ms-redirect-uri',
      value: c.redirect_uri || '',
      placeholder: c.default_redirect_uri || 'http://localhost:53682/callback',
      autocomplete: 'off',
      spellcheck: 'false',
    });
    grid.appendChild(
      fieldBox('重定向 URI', redirectInput, {
        forId: 'ms-redirect-uri',
        hint: `留空使用默认 ${c.default_redirect_uri || 'http://localhost:53682/callback'}；只允许 localhost 或 127.0.0.1 回环地址。`,
      }),
    );

    const { secretInput, field: secretField } = oauthFormSecretFields('ms', c.client_secret_saved);
    grid.appendChild(secretField);
    form.appendChild(grid);

    if (c.client_secret_saved) {
      const clearInput = h('input', { type: 'checkbox', id: 'ms-clear-secret' });
      clearInput.addEventListener('change', () => {
        secretInput.disabled = clearInput.checked;
        if (clearInput.checked) secretInput.value = '';
      });
      form.appendChild(h('div', { class: 'form-actions checkbox-actions' }, h('label', { class: 'checkbox-row', for: 'ms-clear-secret' }, clearInput, '清除已保存的 Client Secret')));
    }

    const saveBtn = h('button', { type: 'submit', class: 'btn btn-primary' }, '保存 Microsoft 配置');
    form.appendChild(h('div', { class: 'form-actions' }, saveBtn));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      clearSlot(errorSlot);
      const clientId = idInput.value.trim();
      const secret = secretInput.value;
      const clearEl = form.querySelector('#ms-clear-secret');
      const clear = Boolean(clearEl && clearEl.checked);
      if (!clientId) {
        showSlotError(errorSlot, { message: '请填写 Client ID。' });
        idInput.focus();
        return;
      }
      if (clear && secret) {
        showSlotError(errorSlot, { message: '不能同时填写新密钥并勾选清除已保存密钥。' });
        return;
      }
      setBtnBusy(saveBtn, true, '正在保存…', '保存 Microsoft 配置');
      api('/api/oauth-clients', {
        method: 'POST',
        body: {
          provider: 'microsoft',
          client_id: clientId,
          tenant: tenantInput.value.trim(),
          redirect_uri: redirectInput.value.trim(),
          ...(secret ? { client_secret: secret } : {}),
          ...(clear ? { clear_client_secret: true } : {}),
        },
      })
        .then(() => refreshState(false))
        .then(() => {
          toast('Microsoft OAuth 配置已保存', 'success');
          render();
        })
        .catch((error) => {
          setBtnBusy(saveBtn, false, '正在保存…', '保存 Microsoft 配置');
          if (!handleApiError(error)) showSlotError(errorSlot, error);
        });
    });
    card.appendChild(form);

    card.appendChild(
      h(
        'details',
        { class: 'help' },
        h('summary', null, 'Microsoft Entra ID 配置要点'),
        h(
          'ul',
          null,
          h('li', null, '在 Microsoft Entra ID（Azure 门户）的“应用注册”中新建应用；需要兼容个人账号时选择支持“任何组织目录中的账户和个人 Microsoft 账户”。'),
          h('li', null, `在“身份验证”中添加 Web 平台重定向 URI，默认值为 ${c.default_redirect_uri || 'http://localhost:53682/callback'}，也可使用本机其他端口的回环地址。`),
          h('li', null, '在“API 权限”中添加 Microsoft Graph 委托权限：Mail.ReadWrite、Mail.Send、offline_access、User.Read，并按租户策略授予管理员同意。'),
          h('li', null, '如使用机密客户端，在“证书和密码”中创建客户端密码并填写到上方；密钥只保存到系统钥匙串。'),
        ),
      ),
    );
    return card;
  }

  // ---------- integrations page ----------

  function integrationCard(client) {
    const snippet = typeof client.snippet === 'string' ? client.snippet : JSON.stringify(client.snippet, null, 2);
    const card = h('section', { class: 'card' });
    const copyBtn = actionButton('复制配置', 'btn-secondary btn-sm', (e) => copyText(snippet, e.currentTarget));
    card.appendChild(
      h(
        'div',
        { class: 'card-title-row' },
        h('div', null, h('h2', null, client.label || client.id), h('p', { class: 'card-subtitle' }, client.config_hint || '')),
        copyBtn,
      ),
    );
    card.appendChild(
      h(
        'div',
        { class: 'code-head' },
        h('span', { class: 'small muted' }, 'mcpServers JSON'),
        actionButton('复制', 'btn-ghost btn-sm', (e) => copyText(snippet, e.currentTarget)),
      ),
    );
    card.appendChild(h('pre', { class: 'code-block', tabindex: '0' }, h('code', null, snippet)));
    return card;
  }

  function integrationsPage() {
    const wrap = h('div', { class: 'stack' });
    wrap.appendChild(
      pageHead('接入 MCP 客户端', '复制以下 Qoder 或通用 MCP 客户端配置，让它通过 MCP 使用本机邮箱。修改配置后请重启或重载客户端。'),
    );
    const data = ui.integrations;
    if (!data) {
      wrap.appendChild(h('div', { class: 'callout callout-warn' }, '尚未加载接入配置，请刷新页面重试。'));
      return wrap;
    }
    const launch = data.launch || { command: '', args: [] };
    wrap.appendChild(
      h(
        'div',
        { class: 'callout callout-info' },
        h('div', { class: 'callout-title' }, '本机 stdio 连接'),
        h('div', { class: 'small mono break-all' }, [launch.command, ...(launch.args || [])].join(' ')),
        h(
          'div',
          { class: 'callout-hint' },
          '以上配置指向当前机器的 Node 与 mail-mcp 入口，使用本机钥匙串中的凭证；不会把任何密码或令牌写入配置文件。',
        ),
      ),
    );
    for (const client of data.clients || []) wrap.appendChild(integrationCard(client));
    wrap.appendChild(securityNotesCard());
    return wrap;
  }

  // ---------- boot ----------

  function initialLoad() {
    api('/api/state')
      .then((state) => {
        ui.data = state;
        return api('/api/integrations').then((integrations) => {
          ui.integrations = integrations;
          ui.loading = false;
          adoptActiveJob(state.active_oauth_job);
          render();
        });
      })
      .catch((error) => {
        ui.loading = false;
        ui.data = null;
        ui.fatal = error instanceof UiError
          ? `${error.message}${error.hint ? `（${error.hint}）` : ''}`
          : '无法连接本机配置服务。';
        render();
      });
  }

  function routeFromHash() {
    const raw = window.location.hash.replace(/^#\/?/, '').split('?')[0];
    return ROUTES.includes(raw) ? raw : 'overview';
  }

  window.addEventListener('hashchange', () => {
    const next = routeFromHash();
    if (next === ui.route) return;
    ui.route = next;
    ui.removeConfirm = null;
    render();
    window.scrollTo(0, 0);
  });

  ui.route = routeFromHash();
  render();
  initialLoad();
})();
