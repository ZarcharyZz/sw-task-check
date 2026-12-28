'use strict';

const state = {
  user: null,
  categories: [],
  settings: null,
  tasks: [],
  reviews: [],
  activeCategory: '申请文件审核',
  selectedFiles: [],
  sourceFiles: [],
  targetFiles: [],
  progressTimer: null,
  casesTimer: null,
  graphSourceFiles: [],
  graphTargetFiles: [],
  graphJobs: [],
  graphTimer: null,
  graphCurrent: null,
  clMeta: null,
  clFiles: [],
  reviewers: [],
  queue: null,
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const ROLES = { user: '普通用户', auditor: '审核员', verifier: '复核校验员', super_admin: '超级管理员' };

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function toast(message, isError = false) {
  const el = $('#toast');
  el.textContent = message;
  el.style.background = isError ? '#b42318' : '#172033';
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.hidden = true; }, 3600);
}

function showAlert(title, message, kind = 'info') {
  const glyph = kind === 'error' ? '!' : kind === 'success' ? '✓' : 'i';
  const body = `<div class="alert-box ${kind}"><div class="alert-icon"><span>${glyph}</span></div><p>${esc(message)}</p></div>`;
  openModal(title, body, [{ label: '确定', primary: true, onClick: closeModal }], { small: true });
}

async function api(url, options = {}) {
  const { timeoutMs, ...rest } = options;
  const opts = Object.assign({ headers: {}, credentials: 'same-origin' }, rest);
  if (opts.body && typeof opts.body !== 'string') {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  let timer = null;
  if (timeoutMs) {
    const controller = new AbortController();
    opts.signal = controller.signal;
    timer = setTimeout(() => controller.abort(), timeoutMs);
  }
  try {
    const response = await fetch(url, opts);
    let data = {};
    try { data = await response.json(); } catch (_) { data = {}; }
    if (!response.ok) {
      const err = new Error(data.error || `请求失败（${response.status}）`);
      err.code = data.code;
      err.status = response.status;
      err.data = data;
      if (data.code === 'MUST_CHANGE_PASSWORD') showForcePassword();
      throw err;
    }
    return data;
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('处理超时，请稍后重试或检查文件后重新提交');
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function openModal(title, bodyHtml, buttons = [], options = {}) {
  const root = $('#modalRoot');
  const footer = buttons.map((b, i) => `<button data-modal-action="${i}" class="${b.primary ? 'primary' : 'ghost'}">${esc(b.label)}</button>`).join('');
  root.innerHTML = `<div class="modal-backdrop"${options.closable === false ? '' : ' data-modal-backdrop="1"'}>
    <div class="modal ${options.small ? 'sm' : ''}">
      <div class="modal-head"><h3>${esc(title)}</h3>${options.closable === false ? '' : '<button class="close-btn" data-modal-close>×</button>'}</div>
      <div class="modal-body">${bodyHtml}</div>
      <div class="modal-foot">${footer}</div>
    </div>
  </div>`;
  $$('[data-modal-action]').forEach((btn) => btn.addEventListener('click', () => {
    const action = buttons[Number(btn.dataset.modalAction)];
    if (action && action.onClick) action.onClick(root.querySelector('.modal'));
  }));
  const close = root.querySelector('[data-modal-close]');
  if (close) close.addEventListener('click', closeModal);
  const backdrop = root.querySelector('[data-modal-backdrop]');
  if (backdrop) backdrop.addEventListener('click', (e) => { if (e.target === backdrop) closeModal(); });
  return root.querySelector('.modal');
}

function closeModal() {
  if (state.progressTimer) {
    clearInterval(state.progressTimer);
    state.progressTimer = null;
  }
  if (modelStatusTimer) { clearInterval(modelStatusTimer); modelStatusTimer = null; }
  $('#modalRoot').innerHTML = '';
}

function fmtDate(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return esc(value);
  return d.toLocaleString('zh-CN', { hour12: false });
}

function fmtSize(size) {
  if (!size) return '—';
  return size > 1024 * 1024 ? `${(size / 1024 / 1024).toFixed(1)}MB` : `${Math.ceil(size / 1024)}KB`;
}

function statusLabel(status) {
  const map = {
    unassigned: '待分配', assigned: '已分配', queued: '排队中', running: '处理中',
    waiting_manual: '待人工校验', waiting_auto: '待自动校验', completed: '已完成',
    cancelled: '已取消', archived: '已归档', active: '启用', disabled: '停用',
  };
  return map[status] || status;
}

function statusClass(status, daysLeft) {
  if (daysLeft != null && daysLeft < 0 && !['completed', 'cancelled', 'archived'].includes(status)) return 'overdue';
  return status;
}

async function readFiles(fileList) {
  return Promise.all(Array.from(fileList).map((file) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ name: file.name, size: file.size, dataUrl: reader.result });
    reader.onerror = reject;
    reader.readAsDataURL(file);
  })));
}

async function addFiles(fileList) {
  const incoming = await readFiles(fileList);
  const seen = new Set(state.selectedFiles.map((f) => `${f.name}|${f.size}`));
  let added = 0;
  for (const file of incoming) {
    const key = `${file.name}|${file.size}`;
    if (seen.has(key)) continue;
    seen.add(key);
    state.selectedFiles.push(file);
    added += 1;
  }
  renderSelectedFiles();
  if (added) toast(`已追加 ${added} 个文件；共 ${state.selectedFiles.length} 个`);
  else if (incoming.length) toast('文件已存在，已保留原有文件', true);
}

// 翻译审核：源/目标语种分别上传，合并到 selectedFiles 供解析与创建
function splitFilesOf(side) {
  return side === 'source' ? state.sourceFiles : state.targetFiles;
}
function syncSplitSelected() {
  // 保留源/目标各自顺序并记录归属，供解析后语种校验
  state.selectedFiles = [...state.sourceFiles.map((f) => ({ ...f, _slot: 'source' })),
    ...state.targetFiles.map((f) => ({ ...f, _slot: 'target' }))];
}
function renderSplitFileLists() {
  ['source', 'target'].forEach((side) => {
    const el = $(`#fileList-${side}`);
    if (!el) return;
    const list = splitFilesOf(side);
    el.innerHTML = list.map((f, i) => `<div class="file-item"><span>${esc(f.name)}</span><span>${fmtSize(f.size)}</span><button type="button" class="link" data-split-remove="${side}:${i}">移除</button></div>`).join('');
  });
  $$('[data-split-remove]').forEach((btn) => btn.addEventListener('click', () => {
    const [side, idx] = btn.dataset.splitRemove.split(':');
    splitFilesOf(side).splice(Number(idx), 1);
    syncSplitSelected();
    renderSplitFileLists();
  }));
  syncSplitSelected();
}
async function addSplitFiles(side, fileList) {
  const incoming = await readFiles(fileList);
  const target = splitFilesOf(side);
  const seen = new Set(target.map((f) => `${f.name}|${f.size}`));
  let added = 0;
  for (const file of incoming) {
    const key = `${file.name}|${file.size}`;
    if (seen.has(key)) continue;
    seen.add(key);
    target.push(file);
    added += 1;
  }
  renderSplitFileLists();
  const label = side === 'source' ? '源语种' : '目标语种';
  if (added) toast(`已追加 ${added} 个${label}文件；该组共 ${target.length} 个`);
  else if (incoming.length) toast('该组文件已存在，已保留原有文件', true);
}
function bindSplitUploads(side) {
  const drop = $(`#dropzone-${side}`);
  const input = $(`#files-${side}`);
  if (!drop || !input) return;
  drop.addEventListener('click', (e) => { if (e.target.tagName !== 'BUTTON') input.click(); });
  input.addEventListener('change', async (e) => { await addSplitFiles(side, e.target.files); e.target.value = ''; });
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('dragover'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('dragover'));
  drop.addEventListener('drop', async (e) => { e.preventDefault(); drop.classList.remove('dragover'); await addSplitFiles(side, e.dataTransfer.files); });
}

// 解析后语种一致性校验：源/目标选框语种与对应文件组识别语种不一致时，由用户确认处理方式
function langMismatchDialog(side, chosenLang, detectedLang, fileNames) {
  return new Promise((resolve) => {
    const label = side === 'source' ? '源语种' : '目标语种';
    const selectKey = side === 'source' ? 'sourceLang' : 'targetLang';
    const body = `<div class="notice">上传的<strong>${label}文件</strong>语种与所选语种不一致，请确认处理方式。</div>
      <div class="rt-meta" style="margin-top:10px">
        <div><strong>${label}选框：</strong>${esc(chosenLang)}</div>
        <div><strong>文件识别语种：</strong>${esc(detectedLang)}</div>
        <div class="muted">涉及文件：${esc(fileNames.join('、'))}</div>
      </div>`;
    openModal('语种不一致确认', body, [
      { label: '更换语种为「' + detectedLang + '」', primary: true, onClick: () => {
        const sel = document.querySelector(`[data-wf="${selectKey}"]`);
        if (sel) { sel.value = detectedLang; sel.dataset.original = detectedLang; }
        closeModal();
        resolve('change-lang');
      } },
      { label: '重新上传正确语种文件', onClick: () => {
        splitFilesOf(side).length = 0;
        renderSplitFileLists();
        closeModal();
        $(`#files-${side}`)?.click();
        resolve('reupload');
      } },
      { label: '保持原选择', onClick: () => { closeModal(); resolve('keep'); } },
    ], { small: true });
  });
}

async function checkSplitLanguageMismatch(detected) {
  if (state.activeCategory !== '翻译审核') return 'continue';
  const langs = Array.isArray(detected?.fileLanguages) ? detected.fileLanguages : [];
  if (!langs.length) return 'continue';
  for (const side of ['source', 'target']) {
    const files = splitFilesOf(side);
    if (!files.length) continue;
    const selectKey = side === 'source' ? 'sourceLang' : 'targetLang';
    const sel = document.querySelector(`[data-wf="${selectKey}"]`);
    const chosen = sel ? sel.value : '';
    // 按文件名匹配该组文件的识别语种，取多数明确语种
    const nameSet = new Set(files.map((f) => f.name));
    const group = langs.filter((l) => nameSet.has(l.name));
    const sum = languageDetectLike(group);
    if (sum.lang === '未知' || sum.lang === chosen) continue;
    const action = await langMismatchDialog(side, chosen, sum.lang, files.map((f) => f.name));
    if (action === 'reupload') {
      $('#parseStatus').textContent = `已清空${side === 'source' ? '源语种' : '目标语种'}文件组，请重新上传后再次点击「解析文件」。`;
      return 'abort';
    }
  }
  return 'continue';
}
function languageDetectLike(group) {
  const score = new Map();
  for (const g of group) {
    if (!g || !g.lang || g.lang === '未知') continue;
    const w = g.confidence === 'high' ? 2 : 1;
    score.set(g.lang, (score.get(g.lang) || 0) + w);
  }
  const ranked = [...score.entries()].sort((a, b) => b[1] - a[1]);
  return { lang: ranked.length ? ranked[0][0] : '未知', confidence: ranked.length ? (ranked[0][1] >= 2 ? 'high' : 'medium') : 'low' };
}

function fileLinks(caseId, files) {
  if (!files || !files.length) return '<span class="muted">无</span>';
  return files.map((f) => `<a href="/api/files/${encodeURIComponent(caseId)}/${encodeURIComponent(f.name)}" target="_blank" rel="noopener">${esc(f.name)}</a>`).join('<br>');
}

// 审核报告预览：链接文字点开在线预览，附下载按钮
function reportLink(caseId, name, label) {
  const dl = `/api/files/${encodeURIComponent(caseId)}/results/${encodeURIComponent(name)}`;
  return `<span class="report-item"><a class="report-link" href="javascript:void(0)" data-preview="${encodeURIComponent(caseId)}|${encodeURIComponent(name)}">${esc(label || name)}</a> <a class="report-dl" href="${dl}" target="_blank" rel="noopener" title="下载 Word">下载</a></span>`;
}

async function previewReport(caseId, name) {
  openModal('审核报告预览', '<div class="model-loading"><span class="ml-spinner"></span><span>正在加载报告预览…</span></div>', [
    { label: '关闭', onClick: closeModal },
    { label: '下载 Word', primary: true, onClick: () => { window.open(`/api/files/${encodeURIComponent(caseId)}/results/${encodeURIComponent(name)}`, '_blank'); } },
  ], { small: false });
  try {
    const data = await api(`/api/preview/${encodeURIComponent(caseId)}/results/${encodeURIComponent(name)}`);
    const box = $('#modalRoot .modal-body');
    if (!box) return;
    box.innerHTML = `<div class="pv-wrap">${data.html || '<div class="muted">报告内容为空</div>'}</div>`;
  } catch (err) {
    const box = $('#modalRoot .modal-body');
    if (box) box.innerHTML = `<div class="notice">预览失败：${esc(err.message)}</div>`;
  }
}

function bindPreviewLinks(root = document) {
  Array.from(root.querySelectorAll('[data-preview]')).forEach((el) => el.addEventListener('click', () => {
    const [caseId, name] = el.dataset.preview.split('|').map(decodeURIComponent);
    previewReport(caseId, name);
  }));
}

function progressBar(percent, label) {
  const v = Math.max(0, Math.min(100, Number(percent) || 0));
  return `<div class="pct-wrap"><div class="pct-track"><div class="pct-fill" style="width:${v}%"></div></div><span class="pct-text">${v}%</span>${label ? `<span class="muted">${esc(label)}</span>` : ''}</div>`;
}

function progressHtml(data) {
  const p = data.progress || {};
  const t = data.task || {};
  const eta = p.estimatedCompletionAt ? fmtDate(p.estimatedCompletionAt) : '—';
  let delivery = '';
  if (p.completed) {
    const resultFile = t.manualResult?.resultFile;
    const files = resultFile
      ? `<a href="/api/files/${encodeURIComponent(t.caseId)}/${encodeURIComponent(resultFile.name)}" target="_blank" rel="noopener">${esc(resultFile.name)}</a>`
      : '<span class="muted">无结果文件</span>';
    delivery = `<div class="notice ok"><strong>完成并交付结果</strong>
      <div>自动结论：${esc(t.autoReview?.finalResult || t.finalResult || '—')}</div>
      <div>人工结论：${esc(t.manualResult?.conclusion || '—')}</div>
      <div>结果文件：${files}</div></div>`;
  }
  return `<div class="progress-section"><h4>执行进度</h4><div id="taskProgressBox" class="progress-box">
    <div><strong>${esc(p.label || '等待处理')}</strong></div>
    ${progressBar(p.percent, '实际完成度')}
    ${p.longRunning ? `<div class="notice">任务较复杂，本地模型预计耗时约 ${p.estimatedMinutes || 30} 分钟（半小时以上）。已载入队列，系统将严格串行、全力处理当前任务，完成后自动推进后续工作。</div>` : ''}
    <div>预计完成时间（估算）：${esc(eta)}</div>
    <div class="muted">自动状态：${esc(t.autoStatus || '—')} · 任务状态：${esc(t.status || '—')}${p.queueLength != null && p.state === 'queued' ? ` · 队列 ${p.queueLength} 个` : ''}</div>
    ${delivery}
    <button id="taskRetryBtn" class="ghost" ${p.retryAvailable ? '' : 'disabled'}>重新执行</button>
  </div></div>`;
}

async function refreshTaskProgress(taskId) {
  const section = $('#progressSection');
  if (!section) {
    if (state.progressTimer) { clearInterval(state.progressTimer); state.progressTimer = null; }
    return;
  }
  try {
    const data = await api(`/api/tasks/${encodeURIComponent(taskId)}/progress`);
    section.innerHTML = progressHtml(data);
    bindRetry(taskId);
  } catch (err) {
    const box = $('#taskProgressBox');
    if (box) box.textContent = `状态获取失败：${err.message}`;
  }
}

function bindRetry(taskId) {
  const btn = $('#taskRetryBtn');
  if (!btn || btn.dataset.bound) return;
  btn.dataset.bound = '1';
  btn.addEventListener('click', async () => {
    try {
      await api(`/api/tasks/${encodeURIComponent(taskId)}/retry`, { method: 'POST', body: {} });
      toast('已重新排队执行');
      refreshTaskProgress(taskId);
      startProgressPoll(taskId);
      loadTasks();
      loadCases();
      loadDashboard();
    } catch (err) { toast(err.message, true); }
  });
}

function startProgressPoll(taskId) {
  if (state.progressTimer) clearInterval(state.progressTimer);
  refreshTaskProgress(taskId);
  state.progressTimer = setInterval(() => refreshTaskProgress(taskId), 10000);
}

function barChart(el, data) {
  const entries = Object.entries(data || {}).sort((a, b) => b[1] - a[1]);
  if (!entries.length) { el.innerHTML = '<span class="muted">暂无数据</span>'; return; }
  const total = entries.reduce((s, e) => s + e[1], 0) || 1;
  el.innerHTML = entries.map(([key, value]) => {
    const share = Math.round(value / total * 1000) / 10; // 保留一位小数，避免四舍五入误差
    return `<div class="bar-row"><span title="${esc(key)}">${esc(key)}</span><div class="bar-bg"><div class="bar-fill" style="width:${share}%"></div></div><strong>${value} · ${share}%</strong></div>`;
  }).join('');
}

async function loadDashboard() {
  try {
    const data = await api('/api/dashboard');
    const t = data.totals;
    const cards = [
      ['工作事项', t.cases], ['任务总数', t.tasks], ['进行中', t.active],
      ['待人工校验', t.waitingManual ?? 0], ['已完成', t.completed], ['逾期', t.overdue],
      ['待分配', t.unassigned], ['待复核', t.reviews],
    ];
    $('#dashboardCards').innerHTML = cards.map(([label, value], i) => `<div class="card"><div class="label">${label}</div><div class="value" style="color:${i === 5 && value > 0 ? 'var(--danger)' : 'inherit'}">${value}</div></div>`).join('');
    const overall = $('#overallProgress');
    if (overall) {
      const q = data.serialQueue || {};
      const current = q.current ? `<div><strong>当前占用：</strong>${esc(q.current.title || '后台作业')}${q.current.caseNo ? `（${esc(q.current.caseNo)}` : ''} · 开始于 ${fmtDate(q.current.startedAt)}</div>` : '<div class="muted">当前没有正在执行的本地模型作业</div>';
      overall.innerHTML = `<div class="panel"><h3>整体完成度</h3>
        <div class="progress-line"><span>任务平均进度</span>${progressBar(data.overallPercent)}</div>
        <div class="progress-line"><span>事项平均进度</span>${progressBar(data.casesPercent)}</div>
        <p class="muted">进度按实际处理阶段计算：排队 10% · 自动校验中 30%→55% · 自动完成 55% · 人工提交 80% · 复核完成 95% · 交付 100%。未完成的进度条不会显示满格。</p>
        <h4>全局串行队列</h4>
        <div class="model-summary">
          <div>${current}</div>
          <div>排队等待：<strong>${q.pending || 0}</strong> 个（自动校验 ${q.analysisPending || 0} · 解析/OCR ${q.parsePending || 0} · 图形翻译 ${q.graphPending || 0}）</div>
          <div class="muted">${esc(q.policy || '严格串行：同一时间仅处理一个事项/任务')}</div>
        </div>
      </div>`;
    }
    barChart($('#chartCategory'), data.byCategory);
    barChart($('#chartStatus'), data.byStatus);
    barChart($('#chartResult'), data.byResult);
    barChart($('#chartMonth'), data.byMonth);
    barChart($('#chartWorkload'), data.workload.reduce((acc, x) => { acc[x.name] = x.active; return acc; }, {}));
  } catch (err) { toast(err.message, true); }
}

function showApp() {
  if (!state.settings) state.settings = { systemName: '涉外任务递交前校验管理系统' };
  $('#loginView').hidden = true;
  $('#mainView').hidden = false;
  $('#userLabel').textContent = `${state.user.name}（${state.user.username}）`;
  $('#roleBadge').textContent = ROLES[state.user.role] || state.user.role;
  $('#systemName').textContent = state.settings ? state.settings.systemName : '';
  $('#appVersion').textContent = state.settings && state.settings.appVersion ? `版本 ${state.settings.appVersion}` : '';
  const isAdmin = state.user.role === 'super_admin';
  const isZhu = String(state.user.username || '').toLowerCase() === 'zhuzhengqiang';
  $('[data-view="admin"]').hidden = !isAdmin;
  $('[data-view="reviews"]').hidden = !['verifier', 'super_admin'].includes(state.user.role);
  $('[data-view="audit-logs"]').hidden = !isZhu;
  $('#emergencyStopBtn').hidden = !isZhu;
  setupWorkbench('application');
  loadDashboard();
  loadNotifications();
  loadCases();
  loadTasks();
  loadReviewers();
  if (state.user.role === 'verifier' || isAdmin) loadReviews();
}

// 四类独立审核工作台配置（侧边栏独立标签）
const WORKFLOW_VIEWS = {
  application: {
    category: '申请文件审核', title: '申请文件审核',
    guide: '先区分拟递交专利局并选定适用法规；形式问题必审（报告中逐项列出），再审查实质问题（清楚/支持/公开充分/单一性/新颖性创造性风险）。启动前先核查上传资料与事项匹配度。',
    fields: [
      { key: 'jurisdiction', label: '拟递交专利局', type: 'select', options: ['CN', 'US', 'EP', 'PCT', 'JP', 'KR'], labels: { CN: '中国 CNIPA', US: '美国 USPTO', EP: '欧洲 EPO', PCT: 'PCT/WIPO', JP: '日本 JPO', KR: '韩国 KIPO' }, required: true },
      { key: 'appType', label: '申请类型', type: 'select', options: ['发明专利', '实用新型', '外观设计', 'PCT进入国家阶段', '分案/继续申请'] },
    ],
  },
  translation: {
    category: '翻译审核', title: '翻译审核',
    guide: '按「信达雅」审核：先确保准确（信），再通顺（达）、专业得体（雅）；对照子领域专业词库，形式问题必审（漏译/增译/术语与数值一致），再审查实质问题（技术含义与保护范围不偏移）。启动前先核查资料匹配度。',
    fields: [
      { key: 'sourceLang', label: '源语种', type: 'select', options: ['中文', '英文', '日文', '德文', '法文', '韩文'] },
      { key: 'targetLang', label: '目标语种', type: 'select', options: ['英文', '中文', '日文', '德文', '法文', '韩文'] },
      { key: 'subDomain', label: '子领域', type: 'select', options: ['生物医药', '化学/化合物', '高分子材料', '通信', '软件/计算机', '半导体/物理', '机械/工程', '能源', '环境', '标准必要专利', '法律/法域', '通用'] },
    ],
  },
  response: {
    category: '通知书答复审核', title: '通知书答复审核',
    guide: '结合发文专利局法规，逐项把握通知书认定、引用对比文件、法条适用、规则理解与事实理由证据认定，并作适应该局的答复表述；形式问题必审，再审查实质答辩逻辑。启动前先核查资料匹配度。',
    fields: [
      { key: 'jurisdiction', label: '发文专利局', type: 'select', options: ['CN', 'US', 'EP', 'PCT', 'JP', 'KR'], labels: { CN: '中国 CNIPA', US: '美国 USPTO', EP: '欧洲 EPO', PCT: 'PCT/WIPO', JP: '日本 JPO', KR: '韩国 KIPO' }, required: true },
      { key: 'noticeType', label: '通知书类型', type: 'select', options: ['审查意见通知书', '补正通知书', '驳回决定', 'Office Action', 'Communication Art.94(3)', 'Written Opinion / ISR', '拒絶理由通知書', '의견제출통지서'] },
    ],
  },
  cases: {
    category: '其他', title: '其他事项',
    guide: '通用递交前校验：主体信息一致、期限、缺件、格式签章；形式问题必审，再核查内容完整与前后一致。启动前先核查资料匹配度。',
    fields: [],
  },
};

function setupWorkbench(view) {
  const cfg = WORKFLOW_VIEWS[view] || WORKFLOW_VIEWS.cases;
  const viewChanged = state.activeWorkbenchView !== view;
  state.activeCategory = cfg.category;
  state.activeWorkbenchView = view;
  $('#caseFormTitle').textContent = `新建${cfg.title}`;
  $('#caseListTitle').textContent = `我的${cfg.title}事项`;
  $('#workflowGuide').textContent = cfg.guide;
  $('#caseCategoryWrap').hidden = true;
  $('#caseCategory').value = cfg.category;
  $('#taskCategoryFilter').value = cfg.category;
  const isTranslation = cfg.category === '翻译审核';
  const fieldHtml = (f) => {
    const opts = f.options.map((o) => `<option value="${esc(o)}">${esc((f.labels && f.labels[o]) || o)}</option>`).join('');
    return `<label>${esc(f.label)}${f.required ? ' *' : ''}<select data-wf="${esc(f.key)}" ${f.required ? 'required' : ''}>${opts}</select></label>`;
  };
  const splitUploadHtml = (side, title) => `<div class="dropzone lang-dropzone" id="dropzone-${side}">
      <strong>点击或拖拽上传${title}文件</strong>
      <span class="muted">仅归入${title}文件组；可多选追加，支持 PDF / DOCX / TXT 等</span>
      <input id="files-${side}" type="file" multiple hidden>
    </div>
    <div id="fileList-${side}" class="file-list"></div>`;
  // 翻译审核：源语种选框下接源语种上传框，目标语种选框下接目标语种上传框
  if (viewChanged) {
    state.sourceFiles = [];
    state.targetFiles = [];
    state.selectedFiles = [];
  }
  if (isTranslation) {
    $('#wfFields').innerHTML = cfg.fields.map((f) => {
      let html = fieldHtml(f);
      if (f.key === 'sourceLang') html += splitUploadHtml('source', '源语种');
      if (f.key === 'targetLang') html += splitUploadHtml('target', '目标语种');
      return html;
    }).join('');
    $('#commonUploadArea').hidden = true;
    bindSplitUploads('source');
    bindSplitUploads('target');
    renderSplitFileLists();
  } else {
    $('#wfFields').innerHTML = cfg.fields.map(fieldHtml).join('');
    $('#commonUploadArea').hidden = false;
    renderSelectedFiles();
  }
  // 解析信息确认面板中的子领域下拉：仅翻译审核显示，与左侧表单联动
  const subCfg = (WORKFLOW_VIEWS.translation.fields || []).find((f) => f.key === 'subDomain');
  const parseSubWrap = $('#parseSubDomainWrap');
  const parseSub = $('#parseSubDomain');
  if (parseSubWrap && parseSub && subCfg) {
    parseSub.innerHTML = subCfg.options.map((o) => `<option value="${esc(o)}">${esc(o)}</option>`).join('');
    parseSubWrap.hidden = cfg.category !== '翻译审核';
    const wfSub = document.querySelector('[data-wf="subDomain"]');
    if (wfSub) parseSub.value = wfSub.value || '通用';
  }
}

function switchView(view) {
  const showView = WORKFLOW_VIEWS[view] ? 'cases' : view;
  $$('.view').forEach((el) => { el.hidden = el.id !== `view-${showView}`; });
  $$('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  const titles = { dashboard: '仪表盘', application: '申请文件审核', translation: '翻译审核', response: '通知书答复审核', cases: '其他事项', tasks: '待处理任务队列', 'review-tasks': '复核任务', reviews: '复核校验', graph: '图形翻译', history: '任务历史', 'case-library': '案例集', kb: '知识库', admin: '系统管理', 'audit-logs': '操作日志', settings: '个人设置' };
  $('#pageTitle').textContent = titles[view] || view;
  if (state.graphTimer && view !== 'graph') { clearInterval(state.graphTimer); state.graphTimer = null; }
  if (view === 'dashboard') loadDashboard();
  if (WORKFLOW_VIEWS[view]) { setupWorkbench(view); loadCases(); startCasesPoll(); }
  if (view === 'tasks') loadTasks();
  if (view === 'review-tasks') loadReviewTasks();
  if (view === 'audit-logs') loadAuditLogs();
  if (view === 'reviews') loadReviews();
  if (view === 'graph') { loadGraphJobs(); state.graphTimer = setInterval(loadGraphJobs, 5000); }
  if (view === 'history') loadHistory();
  if (view === 'case-library') loadCaseLibrary();
  if (view === 'kb') loadKb();
  if (view === 'admin') loadAdmin();
}

function caseProgressCell(c) {
  const p = c.progress || { state: 'none', label: '暂无任务', total: 0, completed: 0 };
  const cls = { completed: 'completed', retry: 'overdue', running: 'assigned', queued: 'queued', waiting_manual: 'queued', waiting: 'pending', paused: 'pending', cancelled: 'overdue', none: 'pending' }[p.state] || 'pending';
  const eta = p.estimatedCompletionAt ? `<div class="muted">预计 ${fmtDate(p.estimatedCompletionAt)}</div>` : '';
  const queue = p.state === 'queued' && p.queueLength ? `<div class="muted">队列 ${p.queueLength} 个</div>` : '';
  const retry = p.retryable ? `<button class="ghost case-retry" data-case-retry="${esc(p.retryTaskId)}">重新执行</button>` : '';
  const longRun = p.longRunning ? `<div class="muted">复杂度较高，预计约 ${p.estimatedMinutes || 30} 分钟，已进入全局串行队列自动推进</div>` : '';
  return `<td><span class="status ${cls}">${esc(p.label)}</span>${progressBar(p.percent)}${longRun}${eta}${queue}${retry}</td>`;
}

async function loadCases() {
  try {
    const data = await api('/api/cases?mine=true');
    const items = data.items.filter((c) => c.kind === 'graph' ? (state.activeWorkbenchView === 'graph') : (c.category === state.activeCategory));
    $('#caseTable').innerHTML = `<table><thead><tr><th>案号</th><th>分类</th><th>案件名称</th><th>申请人</th><th>任务数</th><th>事项进度</th><th>创建时间</th><th>结果输出</th><th>操作</th></tr></thead><tbody>${items.map((c) => {
      const isGraph = c.kind === 'graph';
      const outputs = isGraph
        ? (c.outputs || []).map((o) => `<a href="/api/graph-translations/${encodeURIComponent(c.id)}/file?name=${encodeURIComponent('final/' + o.name)}" target="_blank" rel="noopener">${esc(o.name)}</a>`).join('<br>')
        : (c.outputs || []).map((o) => reportLink(c.id, o.name, o.name)).join('<br>');
      const progressCell = isGraph
        ? `<td><span class="status ${c.progress?.percent >= 100 ? 'completed' : 'pending'}">${esc(c.progress?.label || '')}</span>${progressBar(c.progress?.percent || 0)}</td>`
        : caseProgressCell(c);
      const actions = isGraph
        ? `<button data-gt-open="${c.id}">${c.progress?.percent >= 100 ? '查看结果' : '预览/确认'}</button>`
        : `<button data-case-detail="${c.id}">详情</button>${c.latestTaskId ? `<button class="recheck-btn" data-case-recheck="${esc(c.latestTaskId)}">再次执行</button>` : ''}${c.latestTaskId ? `<button data-case-pause="${esc(c.latestTaskId)}">暂停</button><button data-case-cancel="${esc(c.latestTaskId)}" class="danger-btn">终止</button>` : ''}${(c.files || []).map((f) => `<a href="/api/files/${encodeURIComponent(c.id)}/${encodeURIComponent(f.name)}" target="_blank" rel="noopener">${esc(f.name)}</a>`).join(' ')}`;
      return `<tr>
      <td>${esc(c.caseNo)}</td><td>${esc(c.category)}</td><td>${esc(c.fields?.title || '')}</td><td>${esc(c.fields?.applicant || '')}</td>
      <td>${c.taskCount}</td>
      ${progressCell}
      <td>${fmtDate(c.createdAt)}</td>
      <td class="outputs">${outputs || '<span class="muted">待出具</span>'}</td>
      <td class="actions">${actions}</td>
    </tr>`; }).join('')}</tbody></table>` || '<p class="muted">暂无工作事项</p>';
    bindPreviewLinks($('#caseTable'));
    $$('[data-case-detail]').forEach((btn) => btn.addEventListener('click', () => showCaseDetail(btn.dataset.caseDetail)));
    $$('[data-gt-open]').forEach((btn) => btn.addEventListener('click', () => showGraphJob(btn.dataset.gtOpen)));
    $$('[data-case-recheck]').forEach((btn) => btn.addEventListener('click', () => confirmRecheck(btn.dataset.caseRecheck)));
    $$('[data-case-pause]').forEach((btn) => btn.addEventListener('click', () => pauseTask(btn.dataset.casePause)));
    $$('[data-case-cancel]').forEach((btn) => btn.addEventListener('click', () => cancelTask(btn.dataset.caseCancel)));
    $$('[data-case-retry]').forEach((btn) => btn.addEventListener('click', async () => {
      try {
        await api(`/api/tasks/${encodeURIComponent(btn.dataset.caseRetry)}/retry`, { method: 'POST', body: {} });
        toast('已重新排队执行');
        loadCases();
        loadTasks();
        loadDashboard();
      } catch (err) { toast(err.message, true); }
    }));
  } catch (err) { toast(err.message, true); }
}

async function confirmRecheck(taskId) {
  const body = `<div class="alert-box"><div class="alert-icon"><span>!</span></div><p>将把<strong>原始文件</strong>与<strong>上一次审核结果</strong>一并送入新一轮审核；系统会先自查上次审核流程是否存在程序设计不合理之处，并<strong>换用不同本地模型</strong>进行交叉检查。第 n 次审核报告将按「案号+模型+第n次审核+时间」命名并放入「结果输出」列。</p></div>`;
  openModal('再次执行确认', body, [
    { label: '取消', onClick: closeModal },
    { label: '确认再次执行', primary: true, onClick: async () => {
      try {
        const r = await api(`/api/tasks/${encodeURIComponent(taskId)}/recheck`, { method: 'POST', body: {} });
        toast(`已发起第 ${r.round} 次审核（流程自查发现 ${(r.flowAudit?.issues || []).length} 项）`);
        closeModal();
        loadCases(); loadTasks();
      } catch (err) { toast(err.message, true); }
    } },
  ], { small: true });
}

function startCasesPoll() {
  if (state.casesTimer) clearInterval(state.casesTimer);
  state.casesTimer = setInterval(() => {
    if ($('#view-cases') && !$('#view-cases').hidden) loadCases();
    else { clearInterval(state.casesTimer); state.casesTimer = null; }
  }, 10000);
}

async function showCaseDetail(caseId) {
  try {
    const data = await api(`/api/cases/${encodeURIComponent(caseId)}`);
    const c = data.case;
    const body = `<div><strong>案号：</strong>${esc(c.caseNo)}</div><div><strong>分类：</strong>${esc(c.category)}</div>
      <div><strong>申请人：</strong>${esc(c.fields?.applicant || '')}</div><div><strong>代理人：</strong>${esc(c.fields?.agent || '')}</div>
      <div><strong>客户期限：</strong>${fmtDate(c.deadlines?.customer)}</div><div><strong>内部期限：</strong>${fmtDate(c.deadlines?.internal)}</div>
      <div><strong>官方期限：</strong>${fmtDate(c.deadlines?.official)}</div><div><strong>备注：</strong>${esc(c.remark || '')}</div>
      <div><strong>文件：</strong><br>${fileLinks(c.id, c.files)}</div>
      <h4>关联任务</h4><table><thead><tr><th>任务</th><th>状态</th><th>进度</th><th>期限</th><th>结果</th></tr></thead><tbody>${data.tasks.map((t) => `<tr><td>${esc(t.title)}</td><td>${esc(statusLabel(t.status))}</td><td>${progressBar(t.progressPercent)}</td><td>${fmtDate(t.internalDeadline || t.customerDeadline)}</td><td>${esc(t.finalResult || '待出具')}</td></tr>`).join('')}</tbody></table>`;
    openModal('工作事项详情', body, [{ label: '关闭', onClick: closeModal }]);
  } catch (err) { toast(err.message, true); }
}

async function loadTasks() {
  try {
    const queueFilter = $('#taskQueueFilter').value;
    const category = $('#taskCategoryFilter').value;
    const data = await api('/api/queue');
    state.queue = data;
    state.tasks = data.items;
    const running = data.running;
    $('#queueStatus').innerHTML = `<div><strong>当前执行：</strong>${running ? `${esc(running.title || running.taskId || '后台作业')}（${esc(running.caseNo || '—')}）` : '空闲'}${data.suspended ? ' <span class="status overdue">紧急停止中 · 队列已暂停，等待朱正强指定后续任务</span>' : ''}</div>
      <div class="muted">显示全部当日提交及历史未完成任务；置顶/上升/下降/暂停仅影响后续队列，不打断正在执行的任务。${data.canEmergencyStop ? '紧急停止会中断当前执行，需二次确认。' : ''}</div>`;
    let filtered = queueFilter === 'true' ? data.items.filter((t) => !['completed', 'cancelled', 'archived'].includes(t.status)) : data.items;
    if (category) filtered = filtered.filter((t) => t.category === category);
    const canControl = !!data.canControl;
    const canEmergency = !!data.canEmergencyStop;
    const order = data.order || [];
    $('#taskTable').innerHTML = `<table><thead><tr><th>次序</th><th>任务</th><th>分类</th><th>发起人</th><th>审核员</th><th>复核人</th><th>期限</th><th>剩余</th><th>状态</th><th>进度</th><th>自动</th><th>人工</th><th>阶段产物</th><th>队列调整</th><th>操作</th></tr></thead><tbody>${filtered.map((t, idx) => {
      const dl = t.internalDeadline || t.customerDeadline || t.officialDeadline;
      const days = t.daysLeft;
      const canWork = state.user.role === 'super_admin' || (state.user.role === 'auditor' && t.assigneeId === state.user.id);
      const isOwner = t.ownerId === state.user.id || state.user.role === 'super_admin';
      const terminal = ['completed', 'cancelled', 'archived'].includes(t.status);
      const pausable = !terminal && ['queued', 'running'].includes(t.autoStatus) && !t.paused;
      const resumable = !!t.paused && !terminal;
      const cancellable = !terminal;
      const isGraph = t.kind === 'graph';
      const isRunning = running && running.taskId === t.id;
      const rank = order.indexOf(t.id);
      const rLabel = rank < 0 ? '—' : String(rank + 1);
      const stageOutputs = (t.stageOutputs || []).map((o) => `<div>${esc(o.stage || o.label || '')}：${reportLink(t.caseId, o.name, o.name)}</div>`).join('');
      const legacyOutputs = (t.reviewOutputs || []).map((o) => reportLink(t.caseId, o.name, `${o.label || `第${o.round}次`}报告`)).join('<br>');
      const outputs = isGraph
        ? (t.reviewOutputs || []).map((o) => `<a href="/api/graph-translations/${encodeURIComponent(t.id)}/file?name=${encodeURIComponent('final/' + o.name)}" target="_blank" rel="noopener">${esc(o.name)}</a>`).join('<br>')
        : (stageOutputs || legacyOutputs);
      const queueBtns = canControl && !isGraph && !terminal ? `<button data-q-act="top" data-q-id="${t.id}" title="置顶">⇈置顶</button><button data-q-act="up" data-q-id="${t.id}" title="上升">↑</button><button data-q-act="down" data-q-id="${t.id}" title="下降">↓</button>${resumable ? `<button data-q-act="resume" data-q-id="${t.id}">恢复</button>` : `<button data-q-act="pause" data-q-id="${t.id}">暂停</button>`}` : '';
      const startBtn = canEmergency && !isGraph && !terminal && (data.suspended || t.emergencyStopped || t.paused)
        ? `<button data-q-start="${t.id}" class="primary">指定启动</button>` : '';
      const actions = isGraph
        ? `<button data-gt-open="${t.id}">${t.status === 'awaiting_confirmation' ? '预览确认' : '查看'}</button>`
        : `<button data-task-detail="${t.id}">详情</button><button data-task-review="${t.id}">核查</button>${startBtn}${canWork ? `<button data-task-submit="${t.id}">提交结果</button><button data-task-skip="${t.id}">跳过</button>` : ''}${isOwner ? (pausable ? `<button data-task-pause="${t.id}">暂停</button>` : '') + (resumable ? `<button data-task-resume="${t.id}">恢复</button>` : '') + (cancellable ? `<button data-task-cancel="${t.id}" class="danger-btn">终止</button>` : '') : ''}`;
      return `<tr${isRunning ? ' class="row-running"' : ''}><td>${rLabel}${isRunning ? ' <span class="tag">执行中</span>' : ''}</td><td>${esc(t.title)}${isGraph ? ' <span class="tag">图形翻译</span>' : ''}</td><td>${esc(t.category)}</td><td>${esc(t.ownerName)}</td><td>${esc(t.assigneeName || '未分配')}</td><td>${esc(t.reviewerName || '—')}</td>
      <td>${fmtDate(dl)}</td><td>${days == null ? '—' : `${days}天`}</td>
      <td><span class="status ${statusClass(t.status, days)}">${esc(isGraph ? (GT_STATUS[t.status] || t.status) : statusLabel(t.status))}</span>${t.paused ? ' <span class="status pending">已暂停</span>' : ''}${t.emergencyStopped ? ' <span class="status overdue">紧急停止</span>' : ''}</td>
      <td>${progressBar(t.progressPercent)}</td>
      <td>${esc(isGraph ? '—' : t.autoStatus)}</td><td>${esc(isGraph ? '—' : t.manualStatus)}</td>
      <td class="outputs">${outputs || '<span class="muted">待出具</span>'}</td>
      <td class="actions">${queueBtns || '<span class="muted">—</span>'}</td>
      <td class="actions">${actions}</td></tr>`;
    }).join('')}</tbody></table>` || '<p class="muted">暂无任务</p>';
    bindPreviewLinks($('#taskTable'));
    $$('[data-task-detail]').forEach((b) => b.addEventListener('click', () => showTaskDetail(b.dataset.taskDetail)));
    $$('[data-gt-open]').forEach((b) => b.addEventListener('click', () => showGraphJob(b.dataset.gtOpen)));
    $$('[data-task-review]').forEach((b) => b.addEventListener('click', () => requestReview(b.dataset.taskReview)));
    $$('[data-task-submit]').forEach((b) => b.addEventListener('click', () => showSubmitModal(b.dataset.taskSubmit)));
    $$('[data-task-skip]').forEach((b) => b.addEventListener('click', () => showSkipModal(b.dataset.taskSkip)));
    $$('[data-task-pause]').forEach((b) => b.addEventListener('click', () => pauseTask(b.dataset.taskPause)));
    $$('[data-task-resume]').forEach((b) => b.addEventListener('click', () => resumeTask(b.dataset.taskResume)));
    $$('[data-task-cancel]').forEach((b) => b.addEventListener('click', () => cancelTask(b.dataset.taskCancel)));
    $$('[data-q-act]').forEach((b) => b.addEventListener('click', () => queueAction(b.dataset.qId, b.dataset.qAct)));
    $$('[data-q-start]').forEach((b) => b.addEventListener('click', () => queueStart(b.dataset.qStart)));
  } catch (err) { toast(err.message, true); }
}

async function queueAction(taskId, action) {
  try {
    await api('/api/queue/reorder', { method: 'POST', body: { taskId, action } });
    toast('队列已更新（不影响正在执行的任务）');
    loadTasks();
  } catch (err) { toast(err.message, true); }
}

function queueStart(taskId) {
  openModal('手工指定后续任务', '<div>确认将所选任务提到队列最前并立即启动？其余任务将按队列顺序继续执行。</div>', [
    { label: '取消', onClick: closeModal },
    { label: '确认启动', primary: true, onClick: async () => {
      try { await api('/api/queue/start', { method: 'POST', body: { taskId } }); toast('已启动指定任务'); closeModal(); loadTasks(); }
      catch (err) { toast(err.message, true); }
    } },
  ], { small: true });
}

function emergencyStop() {
  openModal('紧急停止确认', '<div class="alert-box error"><div class="alert-icon"><span>!</span></div><div><p>紧急停止将<strong>立即中断当前正在运行的任务与大模型运算</strong>，并暂停后续队列。</p><p class="muted">之后需由朱正强手工选择或启动某个后续任务，其余任务再按队列执行。此操作会写入不可篡改的审计日志。</p></div></div>', [
    { label: '取消', onClick: closeModal },
    { label: '确认紧急停止', primary: true, onClick: async () => {
      try {
        const r = await api('/api/queue/emergency-stop', { method: 'POST', body: { confirmed: true } });
        toast(r.stoppedTaskId ? '已紧急停止当前任务' : '队列已暂停，当前无运行任务');
        closeModal();
        loadTasks();
      } catch (err) { toast(err.message, true); }
    } },
  ], { small: true });
}

// ---- 复核任务：大模型初稿 → 逐条确认与说明 → 合并提交创建人 ----
const RT_CACHE_PREFIX = 'rt_cache_';
function rtCacheKey(rtId) { return `${RT_CACHE_PREFIX}${rtId}`; }
function rtLoadCache(rtId) {
  try { return JSON.parse(localStorage.getItem(rtCacheKey(rtId)) || '{}') || {}; } catch (_) { return {}; }
}
function rtSaveCache(rtId, data) {
  try { localStorage.setItem(rtCacheKey(rtId), JSON.stringify(Object.assign({}, data, { updatedAt: new Date().toISOString() }))); } catch (_) {}
}
let rtDraftTimer = null;
function rtScheduleDraft(rtId, payload) {
  rtSaveCache(rtId, payload);
  clearTimeout(rtDraftTimer);
  rtDraftTimer = setTimeout(() => {
    api(`/api/review-tasks/${encodeURIComponent(rtId)}/draft`, {
      method: 'POST',
      body: {
        confirmations: payload.confirmations || {},
        reviewConclusion: payload.reviewConclusion || '',
        reviewOpinion: payload.reviewOpinion || '',
      },
    }).catch(() => { /* 本地缓存仍在，稍后可重试 */ });
  }, 800);
}

async function loadReviewTasks() {
  try {
    const filter = $('#reviewTaskFilter').value;
    const data = await api(`/api/review-tasks?mine=${filter === 'mine' ? 'true' : 'false'}`);
    const items = data.items || [];
    $('#reviewTaskTable').innerHTML = `<table><thead><tr><th>任务 / 案号</th><th>分类</th><th>创建人</th><th>复核人</th><th>主审模型</th><th>初稿开始 / 完成</th><th>初稿结论</th><th>问题清单</th><th>确认进度</th><th>复核状态</th><th>操作</th></tr></thead><tbody>${items.map((rt) => {
      const st = rt.state === 'submitted' ? '<span class="status completed">已提交</span>' : rt.state === 'in_progress' ? '<span class="status assigned">复核中</span>' : '<span class="status queued">待复核</span>';
      return `<tr><td><strong>${esc(rt.title)}</strong><div class="muted">${esc(rt.caseNo)}</div></td><td>${esc(rt.category)}</td><td>${esc(rt.ownerName || '—')}</td><td>${esc(rt.reviewerName || '—')}</td>
        <td>${esc(rt.analysisModel || '—')}</td><td>${fmtDate(rt.startedAt)}<br>${fmtDate(rt.completedAt)}</td><td>${esc(rt.draftResult || '—')}</td>
        <td>形式 ${rt.formCount} / 实质 ${rt.substantiveCount}</td><td>${rt.confirmedCount} / ${rt.issueCount}</td><td>${st}</td>
        <td><button data-rt-open="${rt.id}" class="primary">${rt.state === 'submitted' ? '查看复核' : '进入复核'}</button></td></tr>`;
    }).join('')}</tbody></table>` || '<p class="muted">暂无复核任务</p>';
    $$('[data-rt-open]').forEach((b) => b.addEventListener('click', () => showReviewTaskDetail(b.dataset.rtOpen)));
  } catch (err) { toast(err.message, true); }
}

function rtHighlightText(text, keyword) {
  const safe = esc(text);
  const kw = String(keyword || '').replace(/\s+/g, '').slice(0, 40);
  if (!kw) return safe;
  const idx = safe.indexOf(esc(kw));
  if (idx < 0) return safe;
  return safe.slice(0, idx) + `<mark>${esc(kw)}</mark>` + safe.slice(idx + esc(kw).length);
}

function rtLocate(issue, modal) {
  const sourceBox = modal.querySelector('#rtSourceBox');
  const status = modal.querySelector('#rtLocateStatus');
  if (!sourceBox) return;
  const evidence = String(issue.evidence || '').replace(/\s+/g, '');
  const location = String(issue.location || '').trim();
  const kw = evidence.slice(0, 30) || location;
  const fileSel = modal.querySelector('#rtSourceFile');
  const segs = Array.from(sourceBox.querySelectorAll('.rt-segment'));
  let target = null;
  const tryFind = (list) => {
    for (const seg of list) {
      const plain = (seg.textContent || '').replace(/\s+/g, '');
      if (evidence.length >= 8 && plain.includes(evidence.slice(0, 24))) return seg;
      if (kw && plain.includes(kw.slice(0, 20))) return seg;
    }
    return null;
  };
  target = tryFind(segs);
  if (!target && fileSel && fileSel.options.length > 1) {
    for (const opt of Array.from(fileSel.options)) {
      if (opt.value === fileSel.value) continue;
      fileSel.value = opt.value;
      fileSel.dispatchEvent(new Event('change'));
      const list = Array.from(sourceBox.querySelectorAll('.rt-segment'));
      target = tryFind(list);
      if (target) break;
    }
  }
  sourceBox.querySelectorAll('.rt-segment').forEach((s) => s.classList.remove('rt-hit'));
  if (target) {
    target.classList.add('rt-hit');
    target.innerHTML = rtHighlightText(target.dataset.raw || target.textContent, kw);
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (status) status.textContent = `已定位：${location || issue.description.slice(0, 30)}（匹配原文片段）`;
  } else {
    if (status) status.textContent = `未能在文本层精确匹配，问题位置：${location || '全文'}；请对照原文件查看（证据：${String(issue.evidence || '').slice(0, 80)}）`;
  }
}

function rtOpenNoteModal(rtId, issue, payload, modal) {
  const cacheKey = `rt_note_cache_${rtId}_${issue.id}`;
  let initial = payload.confirmations[issue.id]?.note || '';
  try { initial = localStorage.getItem(cacheKey) || initial; } catch (_) {}
  openModal(`问题说明 · 第 ${issue.index} 条`, `<div class="muted">${esc(issue.description)}</div>
    <div class="notice">输入过程实时缓存到本机与服务端草稿，未点保存或页面出错也不会丢失。</div>
    <label>复核说明<textarea id="rtNoteInput" rows="6" placeholder="填写该问题是否成立的依据、修改建议或定位说明…">${esc(initial)}</textarea></label>
    <div id="rtNoteCacheState" class="muted">缓存中…</div>`, [
    { label: '取消（保留缓存）', onClick: () => { rtSaveCache(rtId, payload); showReviewTaskDetail(rtId); } },
    { label: '保存说明', primary: true, onClick: () => {
      const val = $('#rtNoteInput')?.value || '';
      try { localStorage.setItem(cacheKey, val); } catch (_) {}
      payload.confirmations[issue.id] = Object.assign({}, payload.confirmations[issue.id] || {}, { note: val, updatedAt: new Date().toISOString() });
      rtSaveCache(rtId, payload);
      showReviewTaskDetail(rtId);
    } },
  ], { small: true });
  const input = $('#rtNoteInput');
  const state = $('#rtNoteCacheState');
  if (input) input.addEventListener('input', () => {
    try { localStorage.setItem(cacheKey, input.value); } catch (_) {}
    const c = payload.confirmations[issue.id] || {};
    payload.confirmations[issue.id] = Object.assign({}, c, { note: input.value, updatedAt: new Date().toISOString() });
    rtSaveCache(rtId, payload);
    if (state) state.textContent = `已缓存（${new Date().toLocaleTimeString('zh-CN', { hour12: false })}）`;
  });
}

async function showReviewTaskDetail(rtId) {
  try {
    const d = await api(`/api/review-tasks/${encodeURIComponent(rtId)}`);
    const rt = d.reviewTask;
    const cache = rtLoadCache(rtId);
    const payload = {
      confirmations: Object.assign({}, rt.confirmations || {}, cache.confirmations || {}),
      reviewConclusion: cache.reviewConclusion !== undefined ? cache.reviewConclusion : (rt.reviewConclusion || ''),
      reviewOpinion: cache.reviewOpinion !== undefined ? cache.reviewOpinion : (rt.reviewOpinion || ''),
    };
    const submitted = rt.state === 'submitted';
    const req = rt.requirement || {};
    const draftOp = rt.draftOpinion || {};
    const groups = [
      { key: '形式问题', items: (rt.issues || []).filter((i) => i.type === '形式问题') },
      { key: '实质问题', items: (rt.issues || []).filter((i) => i.type === '实质问题') },
    ];
    const renderGroup = (g) => `<h4>${g.key}（${g.items.length} 项）</h4>${g.items.map((i) => {
      const c = payload.confirmations[i.id] || {};
      const notePreview = c.note ? `<div class="rt-note-preview">说明：${esc(c.note.slice(0, 80))}${c.note.length > 80 ? '…' : ''}</div>` : '';
      return `<div class="rt-issue" data-issue-id="${esc(i.id)}">
        <div class="rt-issue-head"><strong>[${i.index}] ${esc(i.description)}</strong> <span class="tag">${esc(i.severity || '—')}</span></div>
        <div class="muted">分类：${esc(i.category || '—')} · 定位：${esc(i.location || '全文')} · 来源：${esc(i.source || '—')} / ${esc(i.confirmation || '—')}</div>
        ${i.evidence ? `<div class="rt-evidence">原文证据：${esc(String(i.evidence).slice(0, 200))}</div>` : ''}
        <div class="rt-issue-controls">
          <span class="muted">该问题是否存在：</span>
          <label><input type="radio" name="cf_${esc(i.id)}" value="yes" data-rt-cf="${esc(i.id)}" ${c.confirmed === true ? 'checked' : ''} ${submitted ? 'disabled' : ''}> 存在</label>
          <label><input type="radio" name="cf_${esc(i.id)}" value="no" data-rt-cf="${esc(i.id)}" ${c.confirmed === false ? 'checked' : ''} ${submitted ? 'disabled' : ''}> 不存在</label>
          <button data-rt-locate="${esc(i.id)}">定位原文</button>
          <button data-rt-note="${esc(i.id)}">说明${c.note ? ' ✓' : ''}</button>
        </div>${notePreview}
      </div>`;
    }).join('') || '<div class="muted">无</div>'}`;
    const body = `<div class="rt-meta">
      <div><strong>案号：</strong>${esc(rt.caseNo)}　<strong>分类：</strong>${esc(rt.category)}　<strong>创建人：</strong>${esc(rt.ownerName || '—')}　<strong>复核人：</strong>${esc(rt.reviewerName || '—')}</div>
      <div><strong>初稿开始：</strong>${fmtDate(rt.startedAt)}　<strong>初稿完成：</strong>${fmtDate(rt.completedAt)}　<strong>主审模型：</strong>${esc(rt.analysisModel || '—')}　<strong>交叉模型：</strong>${esc(rt.crossCheckModel || '—')}</div>
      <div><strong>初步产出：</strong>${rt.draftReport ? reportLink(rt.caseId, rt.draftReport.name, rt.draftReport.name) : '—'}　<strong>初稿结论：</strong>${esc(rt.draftResult || '—')}</div>
      <div><strong>原文件：</strong>${fileLinks(rt.caseId, rt.sourceFiles)}</div>
      <div><strong>处理要求 / 说明：</strong>${esc(req.remark || '按所选审核流程与适用法规核查形式与实质问题')}</div>
      <div class="muted">形式必审：${esc((req.formChecklist || []).join('、'))}</div>
      <div class="muted">实质审查：${esc((req.substantiveChecklist || []).join('、'))}</div>
      <div class="muted">依据：${esc((req.workflowBasis || []).join('；'))}</div>
      <div class="muted">初稿摘要：${esc(draftOp.localSummary || '')} ${esc(draftOp.crossSummary || '')}</div>
      ${rt.reviewReport ? `<div><strong>阶段二 · 复核意见书：</strong>${reportLink(rt.caseId, rt.reviewReport.name, rt.reviewReport.name)}</div>` : ''}
    </div>
    <div class="rt-layout">
      <div class="rt-issues">${groups.map(renderGroup).join('')}</div>
      <div class="rt-source">
        <div class="rt-source-head"><strong>原文件定位预览</strong><select id="rtSourceFile"></select></div>
        <div id="rtLocateStatus" class="muted">点击问题「定位原文」可高亮并跳转到原文相应位置</div>
        <div id="rtSourceBox" class="rt-source-box"><span class="muted">正在加载原文件文本…</span></div>
      </div>
    </div>
    <div class="rt-submit-area">
      <h4>复核结论与总说明</h4>
      <div class="form-row">
        <label>复核结论<select id="rtConclusion" ${submitted ? 'disabled' : ''}>
          ${['同意初稿', '需修改后递交', '部分问题不成立', '退回重新审核'].map((v) => `<option value="${v}"${payload.reviewConclusion === v ? ' selected' : ''}>${v}</option>`).join('')}
        </select></label>
        <label>复核总说明（自动缓存）<textarea id="rtOpinion" rows="3" ${submitted ? 'disabled' : ''}>${esc(payload.reviewOpinion || '')}</textarea></label>
      </div>
      <div class="muted">提交后，初稿审核意见与复核意见将一并发送给任务创建人，并在创建人页面分阶段展示产物。</div>
    </div>`;
    const buttons = submitted
      ? [{ label: '关闭', primary: true, onClick: closeModal }]
      : [{ label: '暂存草稿', onClick: () => { rtSaveCache(rtId, payload); rtScheduleDraft(rtId, payload); toast('草稿已保存'); } },
         { label: '提交复核', primary: true, onClick: () => rtSubmit(rtId, payload) }];
    const modal = openModal(submitted ? '复核任务（已提交）' : '复核任务 · 问题清单确认', body, buttons, { small: false });
    bindPreviewLinks(modal);
    const issuesById = new Map((rt.issues || []).map((i) => [i.id, i]));
    $$('[data-rt-cf]', modal).forEach((el) => el.addEventListener('change', () => {
      const id = el.dataset.rtCf;
      payload.confirmations[id] = Object.assign({}, payload.confirmations[id] || {}, { confirmed: el.value === 'yes', updatedAt: new Date().toISOString() });
      rtScheduleDraft(rtId, payload);
    }));
    $$('[data-rt-locate]', modal).forEach((b) => b.addEventListener('click', () => rtLocate(issuesById.get(b.dataset.rtLocate), modal)));
    $$('[data-rt-note]', modal).forEach((b) => b.addEventListener('click', () => {
      const issue = issuesById.get(b.dataset.rtNote);
      payload.reviewConclusion = modal.querySelector('#rtConclusion')?.value || '';
      payload.reviewOpinion = modal.querySelector('#rtOpinion')?.value || '';
      rtOpenNoteModal(rtId, issue, payload, modal);
    }));
    const opinion = modal.querySelector('#rtOpinion');
    if (opinion) opinion.addEventListener('input', () => { payload.reviewOpinion = opinion.value; rtScheduleDraft(rtId, payload); });
    const conclusion = modal.querySelector('#rtConclusion');
    if (conclusion) conclusion.addEventListener('change', () => { payload.reviewConclusion = conclusion.value; rtScheduleDraft(rtId, payload); });
    // 载入原文件文本供定位高亮
    try {
      const src = await api(`/api/tasks/${encodeURIComponent(rt.taskId)}/source-text`);
      const sel = modal.querySelector('#rtSourceFile');
      (src.files || []).forEach((f, idx) => {
        const opt = document.createElement('option');
        opt.value = f.id;
        opt.textContent = f.name;
        sel.appendChild(opt);
      });
      const renderSource = () => {
        const f = (src.files || []).find((x) => x.id === sel.value) || (src.files || [])[0];
        const box = modal.querySelector('#rtSourceBox');
        if (!f) { box.innerHTML = '<span class="muted">无原文件文本</span>'; return; }
        box.innerHTML = (f.segments || []).map((s) => `<div class="rt-segment" data-index="${s.index}" data-raw="${esc(s.text)}">${esc(s.text)}</div>`).join('') || '<span class="muted">该文件无可提取文本（可能为扫描图片），请对照原文件人工定位</span>';
      };
      sel.addEventListener('change', renderSource);
      renderSource();
    } catch (err) {
      modal.querySelector('#rtSourceBox').innerHTML = `<span class="muted">原文件文本加载失败：${esc(err.message)}</span>`;
    }
  } catch (err) { toast(err.message, true); }
}

async function rtSubmit(rtId, payload) {
  payload.reviewConclusion = $('#rtConclusion')?.value || '';
  payload.reviewOpinion = $('#rtOpinion')?.value || '';
  const unconfirmed = Object.values(payload.confirmations || {}).filter((c) => c.confirmed === true || c.confirmed === false).length;
  try {
    await api(`/api/review-tasks/${encodeURIComponent(rtId)}/submit`, {
      method: 'POST',
      body: { confirmations: payload.confirmations, reviewConclusion: payload.reviewConclusion, reviewOpinion: payload.reviewOpinion },
    });
    rtSaveCache(rtId, payload);
    toast('复核已提交，初稿意见与复核意见已发送给创建人');
    closeModal();
    loadReviewTasks();
    loadTasks();
  } catch (err) {
    if (/未确认/.test(err.message)) {
      openModal('仍有未确认问题', `<div>${esc(err.message)}</div><div class="muted">可继续逐条确认，或选择强制提交（未确认项按“未表态”计入复核意见）。</div>`, [
        { label: '返回继续确认', onClick: () => showReviewTaskDetail(rtId) },
        { label: '强制提交', primary: true, onClick: async () => {
          try {
            await api(`/api/review-tasks/${encodeURIComponent(rtId)}/submit`, {
              method: 'POST',
              body: { confirmations: payload.confirmations, reviewConclusion: payload.reviewConclusion, reviewOpinion: payload.reviewOpinion, force: true },
            });
            rtSaveCache(rtId, payload);
            toast('复核已提交');
            closeModal();
            loadReviewTasks();
            loadTasks();
          } catch (e) { toast(e.message, true); }
        } },
      ], { small: true });
    } else toast(err.message, true);
  }
}

// ---- 朱正强：全链路不可篡改日志汇总与分类 ----
async function loadAuditLogs() {
  try {
    const category = $('#auditCategoryFilter').value;
    const q = $('#auditQuery').value.trim();
    const data = await api(`/api/admin/audit-summary?category=${encodeURIComponent(category)}&q=${encodeURIComponent(q)}&limit=200`);
    const bc = data.byCategory || {};
    $('#auditSummaryCards').innerHTML = Object.entries(bc).map(([k, v]) => `<div class="card"><div class="card-label">${esc(k)}</div><div class="card-value">${v}</div></div>`).join('');
    const sel = $('#auditCategoryFilter');
    if (sel.options.length <= 1) {
      Object.keys(bc).forEach((k) => { const o = document.createElement('option'); o.value = k; o.textContent = k; sel.appendChild(o); });
    }
    const chain = data.chain || {};
    $('#auditChainStatus').innerHTML = `<strong>哈希链校验：</strong>${chain.ok
      ? `<span class="status completed">完整不可篡改</span> 共 ${chain.count} 条记录，${chain.anchors || 0} 个锚点，末序号 ${chain.lastSeq}`
      : `<span class="status overdue">异常：${esc(chain.reason || '校验失败')}</span>`}　<span class="muted">记录范围含网络访问、登录、任务建立、队列操作、任务执行、大模型运算、复核提交</span>`;
    $('#auditLogTable').innerHTML = `<table><thead><tr><th>序号</th><th>时间</th><th>分类</th><th>类型</th><th>动作</th><th>操作人</th><th>路径 / 模型</th><th>详情</th><th>哈希（尾部）</th></tr></thead><tbody>${(data.items || []).map((r) => {
      const detail = r.detail ? Object.entries(r.detail).filter(([k]) => !/hash|mac|prev/i.test(k)).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v).slice(0, 80) : String(v).slice(0, 80)}`).join(' · ') : '';
      return `<tr><td>${r.seq || '—'}</td><td>${fmtDate(r.at)}</td><td>${esc(r.category || '')}</td><td>${esc(r.type || '')}</td><td>${esc(r.action || '')}</td><td>${esc(r.actorName || '匿名')}</td><td>${esc(r.path || r.detail?.model || '—')}</td><td class="muted">${esc(detail.slice(0, 220))}</td><td><code>${esc(String(r.hash || '').slice(-12))}</code></td></tr>`;
    }).join('')}</tbody></table>` || '<p class="muted">暂无日志</p>';
  } catch (err) { toast(err.message, true); }
}

async function showTaskDetail(taskId) {
  try {
    const taskData = await api(`/api/tasks/${encodeURIComponent(taskId)}`);
    const task = taskData.task;
    const timelineData = await api(`/api/cases/${encodeURIComponent(task.caseId)}/timeline`);
    const auto = task.autoReview || {};
    const manual = task.manualReview || {};
    let adminControls = '';
    if (state.user.role === 'super_admin') {
      const usersData = await api('/api/admin/users');
      const auditors = usersData.items.filter((u) => u.status === 'active' && u.role === 'auditor');
      adminControls = `<h4>管理员调整</h4><div class="form-grid">
        <label>指派审核员<select id="detailAssignee"><option value="">不分配</option>${auditors.map((u) => `<option value="${u.id}"${u.id === task.assigneeId ? ' selected' : ''}>${esc(u.name)}（${esc(u.qualifications.join('/'))}）</option>`).join('')}</select></label>
        <label>状态<select id="detailStatus">${['unassigned', 'assigned', 'waiting_manual', 'waiting_auto', 'completed', 'cancelled'].map((s) => `<option value="${s}"${s === task.status ? ' selected' : ''}>${esc(statusLabel(s))}</option>`).join('')}</select></label>
        <label>内部期限<input id="detailDeadline" type="datetime-local" value="${task.internalDeadline ? esc(task.internalDeadline.slice(0, 16)) : ''}"></label>
      </div><button id="detailSave" class="ghost">保存调整</button>`;
    }
    const body = `<div><strong>任务：</strong>${esc(task.title)}</div><div><strong>状态：</strong>${esc(statusLabel(task.status))}</div>
      <div><strong>关键期限：</strong>${fmtDate(task.internalDeadline || task.customerDeadline || task.officialDeadline)}</div>
      <div><strong>源文件：</strong><br>${fileLinks(task.caseId, task.sourceFiles)}</div>
      <h4>自动交叉校验</h4><div>本地结论：${esc(auto.local?.result || '待处理')}</div><div>线上结论：${esc(auto.deepseek?.result || '未配置')}</div>
      <div>交叉状态：${esc(auto.crossCheckStatus || '待处理')}</div><div>最终建议：${esc(auto.finalResult || '待出具')}</div>
      <div>${(auto.differences || []).map((d) => `<div class="muted">· ${esc(d)}</div>`).join('')}</div>
      <h4>审核报告（Word）</h4><div>${(task.reviewOutputs || []).length
        ? (task.reviewOutputs || []).map((o) => `<div>${reportLink(task.caseId, o.name, o.name)} <span class="muted">（${esc(o.label || `第${o.round}次`)} · ${fmtSizeShort(o.size)}）</span></div>`).join('')
        : '<span class="muted">暂无审核报告</span>'}</div>
      <h4>人工校验</h4><div>平台：${esc(manual.platform || '—')}</div><div>结论：${esc(manual.conclusion || '—')}</div>
      <div>结果文件：${manual.resultFile ? `<a href="/api/files/${encodeURIComponent(task.caseId)}/${encodeURIComponent(manual.resultFile.name)}" target="_blank">${esc(manual.resultFile.name)}</a>` : '无'}</div>
      <div>复核裁决：${esc(task.reviewVerdict || '—')} ${esc(task.reviewOpinion || '')}</div>
      <div id="progressSection"><div class="progress-section"><h4>执行进度</h4><div id="taskProgressBox" class="progress-box"><span class="muted">正在获取执行状态…</span></div></div></div>
      <h4>时间轴</h4><div class="timeline">${(timelineData.events || []).map((e) => `<div class="timeline-item"><time>${fmtDate(e.at)} · ${esc(e.actorName)}</time><strong>${esc(e.action)}</strong><div class="muted">${esc(e.detail)}</div></div>`).join('') || '<span class="muted">暂无事件</span>'}</div>
      ${adminControls}`;
    const modal = openModal('任务详情', body, [{ label: '关闭', onClick: closeModal }], { small: false });
    bindPreviewLinks(modal);
    startProgressPoll(taskId);
    const save = modal.querySelector('#detailSave');
    if (save) save.addEventListener('click', async () => {
      try {
        await api(`/api/tasks/${encodeURIComponent(taskId)}`, {
          method: 'PATCH',
          body: {
            assigneeId: modal.querySelector('#detailAssignee').value || null,
            status: modal.querySelector('#detailStatus').value,
            internalDeadline: modal.querySelector('#detailDeadline').value || null,
          },
        });
        toast('任务已更新');
        closeModal();
        loadTasks();
      } catch (err) { toast(err.message, true); }
    });
  } catch (err) { toast(err.message, true); }
}

async function showSubmitModal(taskId) {
  const task = state.tasks.find((t) => t.id === taskId);
  const platforms = task?.category === '翻译审核'
    ? ['ChatGPT', 'Gemini', 'DeepSeek', '其他']
    : ['Ankar', 'DeepSeek', '其他'];
  const body = `<form id="submitForm">
    <label>校验结论<textarea id="submitConclusion" rows="5" placeholder="请粘贴 Ankar / 外部平台的审核结论"></textarea></label>
    <label>使用平台<select id="submitPlatform">${platforms.map((p) => `<option>${p}</option>`).join('')}</select></label>
    <label>结果文件（可选）<input id="submitFile" type="file"></label>
  </form>`;
  openModal('提交人工校验结果', body, [
    { label: '取消', onClick: closeModal },
    { label: '确认提交', primary: true, onClick: async (modal) => {
      try {
        const conclusion = modal.querySelector('#submitConclusion').value.trim();
        const platform = modal.querySelector('#submitPlatform').value;
        const file = modal.querySelector('#submitFile').files[0];
        const resultFile = file ? (await readFiles([file]))[0] : null;
        if (!conclusion && !resultFile) throw new Error('请填写结论或上传结果文件');
        await api(`/api/tasks/${encodeURIComponent(taskId)}/submit`, { method: 'POST', body: { conclusion, platform, resultFile } });
        toast('人工校验结果已提交');
        closeModal();
        loadTasks();
      } catch (err) { toast(err.message, true); }
    } },
  ], { small: true });
}

function showSkipModal(taskId) {
  const body = `<div style="color:var(--danger);font-weight:700">确认跳过人工校验？</div><div class="muted">跳过生效后，任务将以自动交叉校验结果为准；此操作会写入时间轴和操作日志。</div><label>跳过原因<textarea id="skipReason" rows="3"></textarea></label>`;
  openModal('跳过确认', body, [
    { label: '取消', onClick: closeModal },
    { label: '确认跳过', primary: true, onClick: async (modal) => {
      try {
        await api(`/api/tasks/${encodeURIComponent(taskId)}/skip-manual`, { method: 'POST', body: { confirmed: true, reason: modal.querySelector('#skipReason').value.trim() } });
        toast('已跳过人工校验');
        closeModal();
        loadTasks();
      } catch (err) { toast(err.message, true); }
    } },
  ], { small: true });
}

async function pauseTask(taskId) {
  try {
    await api(`/api/tasks/${encodeURIComponent(taskId)}/pause`, { method: 'POST', body: {} });
    toast('任务已暂停');
    loadTasks();
    loadCases();
    loadDashboard();
  } catch (err) { toast(err.message, true); }
}

async function resumeTask(taskId) {
  try {
    await api(`/api/tasks/${encodeURIComponent(taskId)}/resume`, { method: 'POST', body: {} });
    toast('任务已恢复');
    loadTasks();
    loadCases();
    loadDashboard();
  } catch (err) { toast(err.message, true); }
}

function cancelTask(taskId) {
  const body = `<div style="color:var(--danger);font-weight:700">确认终止该任务？</div><div class="muted">终止后任务进入「已终止」状态，自动校验将停止，且不可自动恢复（可重新发起）。此操作会写入时间轴和操作日志。</div>`;
  openModal('终止任务确认', body, [
    { label: '取消', onClick: closeModal },
    { label: '确认终止', primary: true, onClick: async () => {
      try {
        await api(`/api/tasks/${encodeURIComponent(taskId)}/cancel`, { method: 'POST', body: {} });
        toast('任务已终止');
        closeModal();
        loadTasks();
        loadCases();
        loadDashboard();
      } catch (err) { toast(err.message, true); }
    } },
  ], { small: true });
}

function requestReview(taskId) {
  const body = `<label>核查理由<textarea id="reviewReason" rows="4" placeholder="说明发起复核的原因"></textarea></label>`;
  openModal('发起任务核查', body, [
    { label: '取消', onClick: closeModal },
    { label: '提交请求', primary: true, onClick: async (modal) => {
      try {
        await api(`/api/tasks/${encodeURIComponent(taskId)}/request-review`, { method: 'POST', body: { reason: modal.querySelector('#reviewReason').value.trim() } });
        toast('复核请求已提交');
        closeModal();
      } catch (err) { toast(err.message, true); }
    } },
  ], { small: true });
}

async function loadReviews() {
  if (!['verifier', 'super_admin'].includes(state.user.role)) return;
  try {
    const data = await api('/api/reviews');
    state.reviews = data.items;
    $('#reviewTable').innerHTML = `<table><thead><tr><th>类型</th><th>任务</th><th>发起人</th><th>复核员</th><th>期限档</th><th>状态</th><th>任务进度</th><th>结论</th><th>操作</th></tr></thead><tbody>${data.items.map((r) => `<tr>
      <td>${r.type === 'monthly' ? '月度抽样' : '请求核查'}</td><td>${esc(r.reason)}</td><td>${esc(r.requestedByName)}</td><td>${esc(r.assigneeName || '待分配')}</td>
      <td>${esc(r.bucket || '—')}</td><td>${r.status === 'completed' ? '已完成' : '待裁决'}</td><td>${progressBar(r.progressPercent)}</td><td>${esc(r.verdict || '—')}</td>
      <td class="actions"><button data-review-detail="${r.id}">时间轴 / 裁决</button></td></tr>`).join('')}</tbody></table>` || '<p class="muted">暂无复核任务</p>';
    $$('[data-review-detail]').forEach((b) => b.addEventListener('click', () => showReviewDetail(b.dataset.reviewDetail)));
  } catch (err) { toast(err.message, true); }
}

async function showReviewDetail(reviewId) {
  try {
    const review = state.reviews.find((r) => r.id === reviewId);
    const timeline = await api(`/api/cases/${encodeURIComponent(review.caseId)}/timeline`);
    const canVerdict = ['verifier', 'super_admin'].includes(state.user.role) && review.status !== 'completed';
    const body = `<div><strong>核查理由：</strong>${esc(review.reason)}</div>
      <h4>完整时间轴</h4><div class="timeline">${(timeline.events || []).map((e) => `<div class="timeline-item"><time>${fmtDate(e.at)} · ${esc(e.actorName)}</time><strong>${esc(e.action)}</strong><div class="muted">${esc(e.detail)}</div></div>`).join('') || '<span class="muted">暂无事件</span>'}</div>
      <h4>全部文件</h4>${fileLinks(review.caseId, timeline.files)}
      ${review.status === 'completed' ? `<div><strong>裁决：</strong>${esc(review.verdict)}</div><div><strong>意见：</strong>${esc(review.opinion)}</div>` : ''}
      ${canVerdict ? `<label>最终裁决<select id="reviewVerdict"><option>通过</option><option>需整改</option><option>不通过</option></select></label><label>复核意见<textarea id="reviewOpinion" rows="4"></textarea></label>` : ''}`;
    const buttons = [{ label: '关闭', onClick: closeModal }];
    if (canVerdict) buttons.push({ label: '提交裁决', primary: true, onClick: async (modal) => {
      try {
        await api(`/api/reviews/${encodeURIComponent(reviewId)}/verdict`, {
          method: 'POST',
          body: { verdict: modal.querySelector('#reviewVerdict').value, opinion: modal.querySelector('#reviewOpinion').value.trim() },
        });
        toast('复核裁决已提交');
        closeModal();
        loadReviews();
      } catch (err) { toast(err.message, true); }
    } });
    openModal('复核校验详情', body, buttons);
  } catch (err) { toast(err.message, true); }
}

async function loadAdmin() {
  if (state.user.role !== 'super_admin') return;
  const tab = $('#adminTabs .active')?.dataset.tab || 'registrations';
  if (tab === 'registrations') await renderRegistrations();
  if (tab === 'resets') await renderResets();
  if (tab === 'users') await renderUsers();
  if (tab === 'glossary') await loadGlossary();
  if (tab === 'updates') await loadUpdates();
  if (tab === 'releases') await loadReleases();
  if (tab === 'settings') await loadSettings();
  if (tab === 'backup') await renderAudit();
}

// ---- 版本与发版缓冲（超管朱正强） ----
async function loadReleases() {
  try {
    const d = await api('/api/admin/releases');
    const pf = d.preflight || {};
    const bufferCls = pf.safe ? 'notice' : 'notice';
    $('#releasesBuffer').className = bufferCls;
    $('#releasesBuffer').innerHTML = `<div><strong>当前生效版本：</strong>${esc(d.currentVersion)}</div>
      <div><strong>缓冲闸门：</strong>${pf.safe ? '<span class="status completed">空闲，可上线</span>' : '<span class="status pending">检测到在途任务，自动缓冲等待</span>'}
      ${(pf.blockers || []).length ? ' · ' + pf.blockers.map((b) => esc(b)).join('；') : ''}</div>
      <div class="muted">在途任务统计：运行中 ${pf.running ? '是' : '否'} · 排队/未完成 ${pf.queued || 0} 个 · 近期解析活动 ${pf.parseRecentMs ? Math.round(pf.parseRecentMs / 1000) + ' 秒前' : '无'}</div>`;
    if (d.pending) {
      const p = d.pending;
      const items = (arr, label) => (arr || []).length ? `<div style="margin-top:6px"><strong>${label}：</strong><ul style="margin:4px 0 0 18px">${arr.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>` : '';
      $('#releasesPending').innerHTML = `<div class="panel" style="margin-top:10px;border-color:#c8d6ef;background:#f4f8ff">
        <h4 style="margin:0 0 6px">待上线版本：${esc(p.version)} ${esc(p.title || '')} <span class="tag">${esc(p.source === 'workbuddy' ? 'WorkBuddy 暂存' : '手动暂存')}</span></h4>
        <div class="muted">暂存时间：${fmtDate(p.stagedAt)} · 暂存人：${esc(p.stagedBy || '—')}${d.pendingActivation ? ' · <strong>已启用缓冲，等待在途任务清空后自动上线</strong>' : ''}</div>
        ${items(p.changes, '主要调整')}${items(p.fixes, '问题解决')}
        ${p.note ? `<div class="muted" style="margin-top:6px">备注：${esc(p.note)}</div>` : ''}
        <div class="btn-row" style="margin-top:12px">
          <button id="releasesActivateBtn" class="primary">手动上线</button>
          <button id="releasesRestartBtn" class="ghost" ${pf.safe ? '' : 'disabled'}>重启生效</button>
          <button id="releasesCancelBtn" class="ghost">取消暂存</button>
        </div>
      </div>`;
      $('#releasesActivateBtn').addEventListener('click', () => {
        openModal('确认上线', `<div>即将上线 <strong>${esc(p.version)} ${esc(p.title || '')}</strong>。</div>
          <div class="muted" style="margin-top:6px">${pf.safe ? '当前无在途任务，将立即切换版本并安全重启服务。' : '当前存在在途任务，将启用缓冲：新版本暂存，待在途任务全部完成后自动上线，不影响当前任务。'}</div>`, [
          { label: '取消', onClick: closeModal },
          { label: '确认上线', primary: true, onClick: async () => {
            try {
              const r = await api('/api/admin/releases/activate', { method: 'POST', body: {} });
              closeModal();
              toast(r.buffered ? '已启用缓冲，等待在途任务清空后自动上线' : '新版本已上线');
              if (r.activated && r.restartRequired) {
                showAlert('上线成功', '新版本已切换，点击「重启生效」加载新代码（需无在途任务）。', 'success');
              }
              loadReleases();
            } catch (err) { toast(err.message, true); }
          } },
        ], { small: true });
      });
      $('#releasesCancelBtn').addEventListener('click', async () => {
        try { await api('/api/admin/releases/cancel', { method: 'POST', body: {} }); toast('已取消暂存'); loadReleases(); }
        catch (err) { toast(err.message, true); }
      });
      $('#releasesRestartBtn').addEventListener('click', () => {
        openModal('确认重启生效', '<div>安全重启服务以加载新版本代码。在途任务由启动恢复机制接管，不会丢失。</div>', [
          { label: '取消', onClick: closeModal },
          { label: '确认重启', primary: true, onClick: async () => {
            try { const r = await api('/api/admin/releases/restart', { method: 'POST', body: {} }); toast(r.message || '正在重启'); closeModal(); }
            catch (err) { toast(err.message, true); }
          } },
        ], { small: true });
      });
    } else {
      $('#releasesPending').innerHTML = '<div class="muted" style="margin-top:10px">当前无待上线版本。WorkBuddy 系统更新或点击「登记待上线版本」可暂存新版本。</div>';
    }
    $('#releasesHistory').innerHTML = (d.history || []).map((h) => {
      const li = (arr, label) => (arr || []).length ? `<div style="margin-top:4px"><strong>${label}：</strong>${arr.map((x) => esc(x)).join('；')}</div>` : '';
      return `<div class="panel" style="margin-bottom:8px;padding:10px 12px">
        <div><strong>${esc(h.version)}</strong> ${esc(h.title || '')} <span class="tag">${esc(h.source === 'workbuddy' ? 'WorkBuddy' : '手动上线')}</span> <span class="muted">· ${fmtDate(h.activatedAt)} · ${esc(h.activatedBy || '')}</span></div>
        ${li(h.changes, '主要调整')}${li(h.fixes, '问题解决')}
      </div>`;
    }).join('') || '<p class="muted">暂无版本记录</p>';
  } catch (err) { toast(err.message, true); }
}

function stageReleaseDialog() {
  const body = `<form id="stageReleaseForm">
    <div class="muted">登记一个待上线版本，仅暂存说明，不影响正在进行、已上传、已进入队列的任务。</div>
    <label>版本号<input id="sr_version" placeholder="如 V3.8" required></label>
    <label>版本标题<input id="sr_title" placeholder="如 解析性能优化"></label>
    <label>主要调整（每行一条）<textarea id="sr_changes" rows="4" placeholder="每行填写一项主要调整"></textarea></label>
    <label>问题解决（每行一条）<textarea id="sr_fixes" rows="3" placeholder="每行填写一项已解决的问题"></textarea></label>
    <label>备注<textarea id="sr_note" rows="2"></textarea></label>
  </form>`;
  openModal('登记待上线版本', body, [
    { label: '取消', onClick: closeModal },
    { label: '暂存版本', primary: true, onClick: async (modal) => {
      const split = (id) => (modal.querySelector(`#${id}`).value || '').split('\n').map((s) => s.trim()).filter(Boolean);
      const version = modal.querySelector('#sr_version').value.trim();
      if (!version) { toast('请填写版本号', true); return; }
      try {
        await api('/api/admin/releases/stage', { method: 'POST', body: {
          version, title: modal.querySelector('#sr_title').value.trim(),
          changes: split('sr_changes'), fixes: split('sr_fixes'), note: modal.querySelector('#sr_note').value.trim(),
          source: 'manual',
        } });
        closeModal(); toast('待上线版本已暂存'); loadReleases();
      } catch (err) { toast(err.message, true); }
    } },
  ]);
}

// ---- 工具/模型更新（超管） ----
const UPD_KIND_LABELS = { local_summary: '本地模型', local_model: '本地模型', github_repo: 'GitHub 项目' };
const UPD_STATUS_CLS = { pending: 'queued', approved: 'completed', rejected: 'overdue' };

async function loadUpdates() {
  try {
    const d = await api('/api/updates');
    $('#updatesLastCheck').textContent = d.lastCheck ? `上次检查：${fmtDate(d.lastCheck)}` : '尚未检查';
    const pending = d.items.filter((i) => i.status === 'pending').length;
    const badge = $('#updatesBadge');
    if (badge) { badge.textContent = pending || ''; badge.hidden = !pending; }
    const list = $('#updatesList');
    if (!d.items.length) {
      list.innerHTML = '<div class="muted">暂无更新建议。点击「立即检查」开始扫描。</div>';
      return;
    }
    list.innerHTML = d.items.map((i) => {
      const isPending = i.status === 'pending';
      const actions = isPending
        ? `<button class="primary" data-upd-review="${esc(i.id)}" data-decision="approved">批准</button>
           <button class="ghost" data-upd-review="${esc(i.id)}" data-decision="rejected">驳回</button>`
        : `<span class="badge ${UPD_STATUS_CLS[i.status] || ''}">${i.status === 'approved' ? '已批准' : '已驳回'}</span>${i.autoUpdateDone ? '<span class="muted"> · 已自动处理</span>' : ''}`;
      const detail = String(i.detail || '').slice(0, 260);
      const link = i.url ? `<a href="${esc(i.url)}" target="_blank" rel="noopener">查看项目 ↗</a>` : '';
      return `<div class="kb-item">
        <div class="kb-item-head">
          <strong>${esc(i.name)}</strong>
          <span class="badge ${UPD_STATUS_CLS[i.status] || ''}">${i.status === 'pending' ? '待审核' : i.status === 'approved' ? '已批准' : '已驳回'}</span>
          <span class="muted">${esc(UPD_KIND_LABELS[i.kind] || i.kind)}</span>
          ${i.preferred ? '<span class="badge completed">优先推荐</span>' : ''}
          ${i.stars ? `<span class="muted">★ ${i.stars}</span>` : ''}
        </div>
        <div class="muted">${esc(detail)}</div>
        <div class="btn-row">${link}${actions}</div>
      </div>`;
    }).join('');
  } catch (err) { toast(err.message, true); }
}

function reviewUpdate(id, decision) {
  const title = decision === 'approved' ? '批准更新建议' : '驳回更新建议';
  const hint = decision === 'approved'
    ? '批准后：本地模型类建议将自动执行 ollama pull；GitHub 项目类视为采纳调研。'
    : '请填写驳回原因（可选）。';
  openModal(title,
    `<p>${esc(hint)}</p><label>备注<textarea id="updReviewNote" rows="3" placeholder="可选"></textarea></label>`,
    [
      { label: '取消' },
      { label: decision === 'approved' ? '确认批准' : '确认驳回', primary: true, onClick: async (modal) => {
        const note = (modal.querySelector('#updReviewNote')?.value || '').trim();
        try {
          await api(`/api/updates/${encodeURIComponent(id)}/review`, { method: 'POST', body: { decision, note } });
          closeModal();
          toast(decision === 'approved' ? '已批准，自动更新将在后台执行' : '已驳回');
          await loadUpdates();
          await refreshUpdateBadge();
        } catch (err) { toast(err.message, true); }
      } },
    ], { small: true });
}

async function refreshUpdateBadge() {
  if (state.user?.role !== 'super_admin') return;
  try {
    const d = await api('/api/updates/pending-count');
    const badge = $('#updatesBadge');
    if (badge) { badge.textContent = d.count || ''; badge.hidden = !d.count; }
  } catch (_) { /* ignore */ }
}

async function loadGlossary() {
  try {
    const d = await api('/api/glossary');
    const byDomain = Object.entries(d.byDomain || {}).map(([k, v]) => `${k}:${v}`).join(' · ');
    $('#glossaryStats').innerHTML = `<div><strong>词库版本</strong> ${esc(d.version)} · 共 <strong>${d.entryCount}</strong> 条 · 更新 ${esc(d.updated)}</div>
      <div class="muted">${esc(byDomain)}</div>
      <div class="muted">许可：${esc(d.license)}</div>
      <div class="muted">在线补充资源（覆盖不足时建议同步）：${Object.values(d.onlineResources || {}).flat().slice(0, 6).map(esc).join('；')}</div>`;
    const pending = await api('/api/glossary/pending');
    $('#glossaryPending').innerHTML = `<div><strong>案件审核迭代候选词条</strong> ${pending.items.length} 条</div>` +
      (pending.items.slice(-8).map((p) => `<div class="muted">${esc(p.zh)} / ${esc(p.en)}（${esc(p.source)}）</div>`).join('') || '<div class="muted">暂无</div>');
  } catch (err) { toast(err.message, true); }
}

// ---- 知识库（审核规则 / 判例学习 / 专业词库） ----
const KB_TAB_LABELS = { rule: '审核规则', case: '判例学习', term: '专业词库', pending: '待审核' };
const KB_STATUS_CLS = { approved: 'completed', pending: 'queued', rejected: 'overdue' };

// ============ 案例集 ============
const CL_FILTER_IDS = ['clFrom', 'clTo', 'clWorkType', 'clJurisdiction', 'clStage', 'clLanguage', 'clErrorType', 'clSource', 'clQ'];

function clFilterParams() {
  const map = { clFrom: 'from', clTo: 'to', clWorkType: 'workType', clJurisdiction: 'jurisdiction', clStage: 'stage', clLanguage: 'language', clErrorType: 'errorType', clSource: 'source', clQ: 'q' };
  const p = new URLSearchParams();
  for (const id of CL_FILTER_IDS) {
    const v = ($(`#${id}`)?.value || '').trim();
    if (v && v !== 'all') p.set(map[id], v);
  }
  return p;
}

function clFillSelect(id, options, labels = {}) {
  const el = $(`#${id}`);
  if (!el) return;
  const cur = el.value || 'all';
  el.innerHTML = '<option value="all">全部</option>' + options.map((o) => `<option value="${esc(o)}">${esc(labels[o] || o)}</option>`).join('');
  el.value = options.includes(cur) ? cur : 'all';
}

function clBarChart(title, rows) {
  const max = Math.max(1, ...(rows || []).map((r) => r.count));
  if (!rows || !rows.length) return `<div><span class="muted">${esc(title)}：无数据</span></div>`;
  return rows.map((r) => `<div class="bar-row"><span title="${esc(r.label)}">${esc(r.label)}</span><div class="bar-bg"><div class="bar-fill" style="width:${Math.round((r.count / max) * 100)}%"></div></div><span>${r.count}</span></div>`).join('');
}

async function loadCaseLibrary() {
  try {
    const meta = await api('/api/case-library/meta');
    state.clMeta = meta;
    clFillSelect('clWorkType', meta.workTypes || []);
    clFillSelect('clJurisdiction', meta.jurisdictions || [], meta.jurisdictionLabels || {});
    clFillSelect('clStage', meta.stages || []);
    clFillSelect('clLanguage', meta.languages || []);
    clFillSelect('clErrorType', meta.errorTypes || []);
    $$('[data-admin-only]').forEach((el) => { el.hidden = !meta.canExport; });
    await renderCaseLibrary();
  } catch (err) { toast(err.message, true); }
}

async function renderCaseLibrary() {
  try {
    const data = await api(`/api/case-library?${clFilterParams().toString()}`);
    const s = data.stats || {};
    const cards = [
      ['筛选案例数', s.total || 0],
      ['外部导入', s.bySource?.import || 0],
      ['审核并入', s.bySource?.review || 0],
      ['亮点条目', s.highlightTotal || 0],
      ['案例库总量', data.totalAll || 0],
    ];
    $('#clCards').innerHTML = cards.map(([label, value]) => `<div class="card"><div class="label">${label}</div><div class="value">${value}</div></div>`).join('');
    $('#clChartA').innerHTML = clBarChart('事项', s.byWorkType) + '<hr>' + clBarChart('国别', (s.byJurisdiction || []).map((x) => ({ ...x, label: state.clMeta?.jurisdictionLabels?.[x.label] || x.label }))) + '<hr>' + clBarChart('阶段', s.byStage);
    $('#clChartB').innerHTML = clBarChart('错误类型', s.byErrorType) + '<hr>' + clBarChart('语种', s.byLanguage);
    $('#clChartC').innerHTML = clBarChart('按月', s.byMonth) + '<hr>' + clBarChart('技术领域', s.byDomain);
    const items = data.items || [];
    $('#clCount').textContent = `共 ${s.total || 0} 条（显示最近 ${items.length} 条）`;
    if (!items.length) { $('#clTable').innerHTML = '<p class="muted">暂无符合条件的案例，可点击「导入案例」或完成审核后自动并入。</p>'; return; }
    const rows = items.map((i) => {
      const c = i.classification || {};
      const tags = [c.workType, c.jurisdiction, c.stage, ...(c.languages || []), ...(c.errorTypes || []).slice(0, 3)].filter(Boolean).map((t) => `<span class="tag">${esc(t)}</span>`).join('');
      const hl = (i.highlights || []).length;
      const src = i.source === 'review' ? '审核并入' : '外部导入';
      return `<tr>
        <td>${String(i.createdAt || '').slice(0, 10)}</td>
        <td>${esc(i.caseNo || '-')}</td>
        <td><strong>${esc(i.title || '未命名')}</strong><div class="muted">${esc(String(i.contentPreview || '').slice(0, 80))}</div></td>
        <td>${tags}</td>
        <td>${esc(src)}</td>
        <td>${hl} 条</td>
        <td><button data-cl-detail="${i.id}">详情</button>${data.canExport ? ` <button data-cl-del="${i.id}" class="danger-btn">删除</button>` : ''}</td>
      </tr>`;
    }).join('');
    $('#clTable').innerHTML = `<table><thead><tr><th>日期</th><th>案号</th><th>案例 / 摘要</th><th>自动分类</th><th>来源</th><th>亮点</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table>`;
    $$('[data-cl-detail]').forEach((b) => b.addEventListener('click', () => showCaseLibraryDetail(b.dataset.clDetail)));
    $$('[data-cl-del]').forEach((b) => b.addEventListener('click', () => {
      openModal('删除案例', '<div>删除后不可恢复，确认删除该案例？</div>', [
        { label: '取消', onClick: closeModal },
        { label: '确认删除', primary: true, onClick: async () => {
          try { await api(`/api/case-library/${encodeURIComponent(b.dataset.clDel)}`, { method: 'DELETE' }); toast('已删除'); closeModal(); renderCaseLibrary(); } catch (err) { toast(err.message, true); }
        } },
      ], { small: true });
    }));
  } catch (err) { toast(err.message, true); }
}

async function showCaseLibraryDetail(id) {
  try {
    const { item } = await api(`/api/case-library/${encodeURIComponent(id)}`);
    const c = item.classification || {};
    const tags = [...(c.workType ? [c.workType] : []), ...(c.jurisdiction ? [c.jurisdiction] : []), ...(c.stage ? [c.stage] : []), ...(c.languages || []), ...(c.errorTypes || [])].map((t) => `<span class="tag">${esc(t)}</span>`).join('');
    const highlights = (item.highlights || []).map((h) => `<div class="cl-highlight"><span class="tag">${esc(h.type || '亮点')}</span> ${esc(h.text)}</div>`).join('') || '<p class="muted">暂无亮点</p>';
    const body = `<div class="cl-detail">
      <p><strong>标题：</strong>${esc(item.title)}</p>
      <p><strong>案号：</strong>${esc(item.caseNo || '-')} · <strong>来源：</strong>${item.source === 'review' ? '审核并入' : '外部导入'}（${esc(item.sourceLabel || '-')}） · <strong>录入：</strong>${esc(item.ownerName || '-')} ${fmtDate(item.createdAt)}</p>
      ${item.url ? `<p><strong>链接：</strong><a href="${esc(item.url)}" target="_blank" rel="noopener">${esc(item.url)}</a></p>` : ''}
      ${item.webError ? `<p class="muted">网页抓取提示：${esc(item.webError)}</p>` : ''}
      <p><strong>自动分类：</strong>${tags}</p>
      <p class="muted">分类依据：${esc(c.classificationBasis || item.classificationConfidence || '-')} · 状态：${esc(item.classificationStatus || '-')}</p>
      ${item.summary ? `<p><strong>摘要：</strong>${esc(item.summary)}</p>` : ''}
      ${item.reviewRef ? `<p class="muted">审核关联：${esc(item.reviewRef.reportName || '')} · 结论 ${esc(item.reviewRef.finalResult || '')} · 问题 ${item.reviewRef.issuesCount || 0} 项</p>` : ''}
      <h4>亮点提取</h4>${highlights}
      ${item.content ? `<h4>案例正文</h4><div class="cl-content">${esc(item.content).slice(0, 4000)}</div>` : ''}
    </div>`;
    openModal('案例详情', body, [{ label: '关闭', onClick: closeModal }]);
  } catch (err) { toast(err.message, true); }
}

function showCaseLibraryImportModal() {
  state.clFiles = [];
  const body = `<div class="cl-import">
    <div class="dropzone" id="clDropzone"><strong>拖拽或点击上传文件</strong><div class="muted">Word / PDF / 图片 / TXT / HTML，可多选</div><input id="clFiles" type="file" multiple hidden></div>
    <div id="clFileList" class="file-list"></div>
    <label>网页 / 超链接<input id="clUrl" placeholder="https://... （可粘贴专利公开页、新闻、案例网页等）"></label>
    <div class="form-row">
      <label>标题（可选）<input id="clTitle" placeholder="留空则按文件名/网页标题"></label>
      <label>案号（可选）<input id="clCaseNo" placeholder="如 HA2025..."></label>
    </div>
    <label>补充说明 / 案例文本（可选）<textarea id="clContent" rows="3" placeholder="可直接粘贴案例要点，或与上传文件合并分析"></textarea></label>
    <p class="muted">导入后系统自动分类（事项/国别/阶段/语种/错误类型）并提取亮点，模型增强在本地串行队列完成。</p>
  </div>`;
  const modal = openModal('导入外部案例', body, [
    { label: '取消', onClick: closeModal },
    { label: '导入并自动分类', primary: true, onClick: async () => {
      const url = $('#clUrl')?.value.trim() || '';
      if (!state.clFiles.length && !url && !($('#clContent')?.value.trim())) { toast('请上传文件、填写链接或粘贴案例文本', true); return; }
      const payload = {
        files: state.clFiles, url,
        title: $('#clTitle')?.value.trim() || '',
        caseNo: $('#clCaseNo')?.value.trim() || '',
        content: $('#clContent')?.value.trim() || '',
      };
      try {
        const r = await api('/api/case-library/import', { method: 'POST', body: payload });
        toast('导入成功，已自动分类' + (r.webError ? `（网页抓取提示：${r.webError}）` : ''));
        closeModal();
        renderCaseLibrary();
      } catch (err) { toast(err.message, true); }
    } },
  ]);
  const drop = modal.querySelector('#clDropzone');
  const input = modal.querySelector('#clFiles');
  const renderList = () => {
    modal.querySelector('#clFileList').innerHTML = state.clFiles.map((f, i) => `<div class="file-item"><span>${esc(f.name)} (${fmtSize(f.size)})</span><button class="link" data-cl-rm="${i}">移除</button></div>`).join('');
    modal.querySelectorAll('[data-cl-rm]').forEach((b) => b.addEventListener('click', () => { state.clFiles.splice(Number(b.dataset.clRm), 1); renderList(); }));
  };
  const add = async (fl) => {
    const incoming = await readFiles(fl);
    state.clFiles.push(...incoming);
    renderList();
  };
  drop.addEventListener('click', () => input.click());
  input.addEventListener('change', async () => { await add(input.files); input.value = ''; });
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('dragover'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('dragover'));
  drop.addEventListener('drop', async (e) => { e.preventDefault(); drop.classList.remove('dragover'); await add(e.dataTransfer.files); });
}

function clExportUrl(fmt) {
  const p = clFilterParams();
  p.set('format', fmt);
  return `/api/case-library/export?${p.toString()}`;
}

async function loadKb() {
  try {
    const stats = await api('/api/kb/stats');
    const byType = Object.entries(stats.byType || {}).map(([k, v]) => `${KB_TAB_LABELS[k] || k}:${v}`).join(' · ');
    $('#kbStats').innerHTML = `<div><strong>知识库</strong> 共 <strong>${stats.total}</strong> 条 · ${esc(byType)}</div>
      <div class="muted">待审核 <strong>${stats.byStatus?.pending || 0}</strong> 条 · 已通过 ${stats.byStatus?.approved || 0} 条 · 已驳回 ${stats.byStatus?.rejected || 0} 条</div>`;
    await renderKbList();
  } catch (err) { toast(err.message, true); }
}

async function renderKbList() {
  const tab = $('#kbTabs .active')?.dataset.kbTab || 'rule';
  const q = $('#kbSearch').value.trim();
  const type = tab === 'pending' ? '' : tab;
  const status = tab === 'pending' ? 'pending' : 'approved';
  const params = new URLSearchParams();
  if (type) params.set('type', type);
  params.set('status', status);
  if (q) params.set('q', q);
  const data = await api(`/api/kb?${params.toString()}`);
  const isAdmin = state.user.role === 'super_admin';
  const items = data.items || [];
  if (!items.length) {
    $('#kbList').innerHTML = '<p class="muted">暂无内容</p>';
    return;
  }
  const rows = items.map((i) => {
    const statusBadge = `<span class="status ${KB_STATUS_CLS[i.status] || 'pending'}">${esc(data.statusLabels?.[i.status] || i.status)}</span>`;
    let meta = '';
    if (i.type === 'rule') meta = `<div class="muted">编号 ${esc(i.ruleId || '-')} · 档位 ${esc(i.tier || '-')} · 分类 ${esc(i.category || '-')} · 领域 ${esc(i.domain || '-')} · 法域 ${esc(i.jurisdiction || '-')}</div>`;
    else if (i.type === 'case') meta = `<div class="muted">案号 ${esc(i.caseNo || '-')} · 结果 ${esc(i.result || '-')} · 领域 ${esc(i.domain || '-')} · 来源 ${esc(i.source || '-')}</div>`;
    else if (i.type === 'term') meta = `<div class="muted">${esc(i.zh || '')} / ${esc(i.en || '')} · 领域 ${esc(i.domain || '-')}${i.synonyms ? ' · 同义 ' + esc(i.synonyms) : ''}</div>`;
    const content = i.content ? `<div class="kb-content">${esc(i.content)}</div>` : '';
    const lesson = i.type === 'case' && i.lesson ? `<div class="kb-content"><strong>关键教训：</strong>${esc(i.lesson)}</div>` : '';
    const definition = i.type === 'term' && i.definition ? `<div class="kb-content"><strong>释义：</strong>${esc(i.definition)}</div>` : '';
    const tags = i.tags && i.tags.length ? `<div class="muted">标签：${i.tags.map(esc).join('、')}</div>` : '';
    const submitter = `<div class="muted">提交：${esc(i.submitterName || '-')} · ${fmtDate(i.submittedAt)}${i.reviewerName ? ' · 审核：' + esc(i.reviewerName) : ''}${i.reviewNote ? ' · 备注：' + esc(i.reviewNote) : ''}</div>`;
    const actions = [];
    if (isAdmin && i.status === 'pending') {
      actions.push(`<button data-kb-approve="${i.id}">通过</button><button data-kb-reject="${i.id}" class="danger-btn">驳回</button>`);
    }
    if (isAdmin) actions.push(`<button data-kb-delete="${i.id}" class="danger-btn">删除</button>`);
    return `<div class="kb-item">
      <div class="kb-item-head"><strong>${esc(i.title || '(无标题)')}</strong> ${statusBadge}</div>
      ${meta}${content}${lesson}${definition}${tags}${submitter}
      ${actions.length ? `<div class="actions">${actions.join('')}</div>` : ''}
    </div>`;
  }).join('');
  $('#kbList').innerHTML = rows;
  $$('[data-kb-approve]').forEach((b) => b.addEventListener('click', () => kbReview(b.dataset.kbApprove, 'approved')));
  $$('[data-kb-reject]').forEach((b) => b.addEventListener('click', () => kbReview(b.dataset.kbReject, 'rejected')));
  $$('[data-kb-delete]').forEach((b) => b.addEventListener('click', async () => {
    openModal('确认删除', '<div>删除后不可恢复，确定删除该条目？</div>', [
      { label: '取消', onClick: closeModal },
      { label: '确认删除', primary: true, onClick: async () => {
        try { await api(`/api/kb/${encodeURIComponent(b.dataset.kbDelete)}`, { method: 'DELETE' }); toast('已删除'); closeModal(); loadKb(); } catch (err) { toast(err.message, true); }
      } },
    ], { small: true });
  }));
}

async function kbReview(id, decision) {
  const verb = decision === 'approved' ? '通过' : '驳回';
  openModal(`确认${verb}`, `<div>确定${verb}该条目？${decision === 'rejected' ? '<br><label>驳回理由<input id="kbReviewNote" placeholder="可选"></label>' : ''}</div>`, [
    { label: '取消', onClick: closeModal },
    { label: `确认${verb}`, primary: true, onClick: async () => {
      try {
        const note = decision === 'rejected' ? ($('#kbReviewNote')?.value || '') : '';
        await api(`/api/kb/${encodeURIComponent(id)}/review`, { method: 'POST', body: { decision, note } });
        toast(`已${verb}`);
        closeModal();
        loadKb();
      } catch (err) { toast(err.message, true); }
    } },
  ], { small: true });
}

function showKbSubmitModal() {
  const type = $('#kbTabs .active')?.dataset.kbTab || 'rule';
  const isTerm = type === 'term';
  const isCase = type === 'case';
  const isRule = type === 'rule';
  const body = `
    <label>类型<select id="kbSubmitType">
      <option value="rule"${isRule ? ' selected' : ''}>审核规则</option>
      <option value="case"${isCase ? ' selected' : ''}>判例学习</option>
      <option value="term"${isTerm ? ' selected' : ''}>专业词库</option>
    </select></label>
    ${isTerm ? `<label>中文术语<input id="kbZh"></label><label>英文术语<input id="kbEn"></label><label>释义<textarea id="kbDefinition" rows="2"></textarea></label><label>同义词<input id="kbSynonyms"></label>` : `<label>标题<input id="kbTitle"></label><label>内容<textarea id="kbContent" rows="4"></textarea></label>`}
    ${isRule ? `<div class="form-row"><label>规则编号<input id="kbRuleId" placeholder="如 C01"></label><label>档位<select id="kbTier"><option>L1</option><option>L2</option><option selected>L3</option></select></label></div><label>分类<input id="kbCategory" placeholder="如 通用 / 形式表达"></label>` : ''}
    ${isCase ? `<div class="form-row"><label>案号<input id="kbCaseNo"></label><label>结果<input id="kbResult"></label></div><label>关键教训<textarea id="kbLesson" rows="3"></textarea></label>` : ''}
    <div class="form-row"><label>领域<input id="kbDomain" placeholder="如 biomedical / general"></label><label>法域<select id="kbJurisdiction"><option>CN</option><option>US</option><option>EP</option><option>PCT</option><option>JP</option></select></label></div>
    <label>标签（逗号分隔）<input id="kbTags" placeholder="如 形式表达, 权利要求"></label>
    <label>来源<input id="kbSource" placeholder="如 审查指南 / 判例 / 实务"></label>
  `;
  openModal('提交知识库新内容', body, [
    { label: '取消', onClick: closeModal },
    { label: '提交审核', primary: true, onClick: async () => {
      const t = $('#kbSubmitType').value;
      const payload = {
        type: t,
        title: $('#kbTitle')?.value || '',
        content: $('#kbContent')?.value || '',
        domain: $('#kbDomain').value || 'general',
        jurisdiction: $('#kbJurisdiction').value || 'CN',
        tags: ($('#kbTags').value || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean),
        source: $('#kbSource').value || '用户提交',
      };
      if (t === 'rule') { payload.ruleId = $('#kbRuleId')?.value || ''; payload.tier = $('#kbTier')?.value || 'L3'; payload.category = $('#kbCategory')?.value || '通用'; }
      if (t === 'case') { payload.caseNo = $('#kbCaseNo')?.value || ''; payload.result = $('#kbResult')?.value || ''; payload.lesson = $('#kbLesson')?.value || ''; }
      if (t === 'term') { payload.zh = $('#kbZh')?.value || ''; payload.en = $('#kbEn')?.value || ''; payload.definition = $('#kbDefinition')?.value || ''; payload.synonyms = $('#kbSynonyms')?.value || ''; }
      try {
        await api('/api/kb', { method: 'POST', body: payload });
        toast('已提交，等待超级管理员审核');
        closeModal();
        loadKb();
      } catch (err) { toast(err.message, true); }
    } },
  ]);
}

async function renderRegistrations() {
  const data = await api('/api/admin/registrations');
  $('#registrationList').innerHTML = `<table><thead><tr><th>姓名</th><th>用户名</th><th>部门</th><th>电话</th><th>邮箱</th><th>申请时间</th><th>操作</th></tr></thead><tbody>${data.items.map((r) => `<tr><td>${esc(r.name)}</td><td>${esc(r.username)}</td><td>${esc(r.department)}</td><td>${esc(r.phone)}</td><td>${esc(r.email)}</td><td>${fmtDate(r.createdAt)}</td><td class="actions"><button data-reg-approve="${r.id}">通过</button><button data-reg-reject="${r.id}">拒绝</button></td></tr>`).join('')}</tbody></table>` || '<p class="muted">暂无注册申请</p>';
  $$('[data-reg-approve]').forEach((b) => b.addEventListener('click', async () => {
    try { await api(`/api/admin/registrations/${b.dataset.regApprove}/approve`, { method: 'POST', body: {} }); toast('注册已通过'); renderRegistrations(); } catch (err) { toast(err.message, true); }
  }));
  $$('[data-reg-reject]').forEach((b) => b.addEventListener('click', async () => {
    try { await api(`/api/admin/registrations/${b.dataset.regReject}/reject`, { method: 'POST', body: {} }); toast('已拒绝'); renderRegistrations(); } catch (err) { toast(err.message, true); }
  }));
}

async function renderResets() {
  const data = await api('/api/admin/reset-requests');
  $('#resetList').innerHTML = `<table><thead><tr><th>用户</th><th>用户名</th><th>原因</th><th>申请时间</th><th>操作</th></tr></thead><tbody>${data.items.map((r) => `<tr><td>${esc(r.name)}</td><td>${esc(r.username)}</td><td>${esc(r.reason || '')}</td><td>${fmtDate(r.createdAt)}</td><td><button data-reset-user="${r.id}">重置为初始密码</button></td></tr>`).join('')}</tbody></table>` || '<p class="muted">暂无重置申请</p>';
  $$('[data-reset-user]').forEach((b) => b.addEventListener('click', () => {
    openModal('确认重置密码', '<div>重置后密码将回到 <strong>Shewai!123</strong>，并要求该用户下次登录立即修改。</div>', [
      { label: '取消', onClick: closeModal },
      { label: '确认重置', primary: true, onClick: async () => {
        try { await api(`/api/admin/reset-requests/${b.dataset.resetUser}/reset`, { method: 'POST', body: {} }); toast('密码已重置'); closeModal(); renderResets(); } catch (err) { toast(err.message, true); }
      } },
    ], { small: true });
  }));
}

async function renderUsers() {
  const data = await api('/api/admin/users');
  const categories = state.categories;
  $('#userList').innerHTML = `<table><thead><tr><th>姓名</th><th>用户名</th><th>部门</th><th>角色</th><th>审核资格</th><th>状态</th><th>操作</th></tr></thead><tbody>${data.items.map((u) => `<tr data-user-row="${u.id}">
    <td>${esc(u.name)}</td><td>${esc(u.username)}</td>
    <td><input data-user-dept value="${esc((u.departments || []).join('，'))}" style="width:140px"></td>
    <td><select data-user-role>${Object.entries(ROLES).map(([k, v]) => `<option value="${k}"${u.role === k ? ' selected' : ''}>${v}</option>`).join('')}</select></td>
    <td><div class="qual-boxes">${categories.map((c) => `<label><input type="checkbox" data-user-qual value="${esc(c)}"${(u.qualifications || []).includes(c) ? ' checked' : ''}>${esc(c)}</label>`).join('')}</div></td>
    <td><select data-user-status><option value="active"${u.status === 'active' ? ' selected' : ''}>启用</option><option value="disabled"${u.status === 'disabled' ? ' selected' : ''}>停用</option></select></td>
    <td><button data-user-save="${u.id}">保存</button></td></tr>`).join('')}</tbody></table>`;
  $$('[data-user-save]').forEach((b) => b.addEventListener('click', async () => {
    const row = b.closest('tr');
    try {
      await api(`/api/admin/users/${encodeURIComponent(b.dataset.userSave)}`, {
        method: 'PATCH',
        body: {
          role: row.querySelector('[data-user-role]').value,
          status: row.querySelector('[data-user-status]').value,
          departments: row.querySelector('[data-user-dept]').value,
          qualifications: Array.from(row.querySelectorAll('[data-user-qual]:checked')).map((x) => x.value),
        },
      });
      toast('用户已更新');
    } catch (err) { toast(err.message, true); }
  }));
}

async function loadSettings() {
  const data = await api('/api/admin/settings');
  state.settings = data.settings;
  $('#setSystemName').value = state.settings.systemName || '';
  $('#setCategories').value = (state.settings.categories || []).join('\n');
  $('#setLocalModel').value = state.settings.localModel || '';
  $('#setParseModel').value = state.settings.parseModel || '';
  $('#setOllamaBase').value = state.settings.ollamaBase || '';
  $('#setDeepseekModel').value = state.settings.deepseekModel || '';
  $('#setOcrModel').value = state.settings.ocrModel || 'qwen3.5:9b';
  $('#setOcrMaxPages').value = state.settings.ocrMaxPages || 20;
  $('#setOcrEnabled').checked = state.settings.ocrEnabled !== false;
  $('#setAutoReview').checked = !!state.settings.autoReviewEnabled;
}

async function renderAudit() {
  const [data, chain] = await Promise.all([
    api('/api/admin/audit'),
    api('/api/admin/audit-chain'),
  ]);
  $('#auditList').innerHTML = `<table><thead><tr><th>时间</th><th>操作人</th><th>动作</th><th>详情</th></tr></thead><tbody>${data.items.map((a) => `<tr><td>${fmtDate(a.at)}</td><td>${esc(a.actorName)}</td><td>${esc(a.action)}</td><td>${esc(JSON.stringify(a.detail || {}))}</td></tr>`).join('')}</tbody></table>`;
  $('#auditChainList').innerHTML = `<table><thead><tr><th>序号</th><th>时间</th><th>类型</th><th>访问人</th><th>方法/路径</th><th>状态</th><th>动作/详情</th><th>哈希</th></tr></thead><tbody>${chain.items.map((a) => `<tr>
    <td>${esc(a.seq)}</td>
    <td>${fmtDate(a.at)}</td>
    <td>${esc(a.type === 'access' ? '访问' : '操作')}</td>
    <td>${esc(a.actorName || '匿名')}</td>
    <td>${esc(a.type === 'access' ? `${a.method || ''} ${a.path || ''}` : '—')}</td>
    <td>${esc(a.status == null ? '—' : a.status)}</td>
    <td>${esc(a.action)} ${esc(JSON.stringify(a.detail || {}).slice(0, 180))}</td>
    <td title="${esc(a.hash || '')}">${esc(String(a.hash || '').slice(0, 12))}…</td>
  </tr>`).join('')}</tbody></table><p class="muted">共 ${esc(chain.total)} 条，显示最近 ${chain.items.length} 条。</p>`;
}

async function loadNotifications() {
  try {
    const data = await api('/api/notifications');
    const badge = $('#notificationCount');
    badge.textContent = data.unread;
    badge.hidden = data.unread === 0;
  } catch (_) { /* ignore */ }
}

function showForcePassword() {
  const body = `<p class="muted">首次登录或密码重置后必须修改密码。</p><form id="forcePwForm">
    <label>旧密码<input id="forceOld" type="password" required></label>
    <label>新密码<input id="forceNew" type="password" required></label>
    <label>重复新密码<input id="forceConfirm" type="password" required></label>
  </form>`;
  openModal('修改初始密码', body, [
    { label: '确认修改', primary: true, onClick: async (modal) => {
      try {
        await api('/api/change-password', {
          method: 'POST',
          body: {
            oldPassword: modal.querySelector('#forceOld').value,
            newPassword: modal.querySelector('#forceNew').value,
            confirmPassword: modal.querySelector('#forceConfirm').value,
          },
        });
        state.user.mustChangePassword = false;
        closeModal();
        if (!state.settings) state.settings = { systemName: '涉外任务递交前校验管理系统' };
        await loadCategories();
        showApp();
        showAlert('修改成功', '密码修改成功，后续请使用新密码登录。', 'success');
      } catch (err) {
        if (err.code === 'OLD_PASSWORD_WRONG') showAlert('旧密码错误', '旧密码不正确，请重新输入。', 'error');
        else showAlert('修改失败', err.message, 'error');
      }
    } },
  ], { small: true, closable: false });
}

function showRegisterModal() {
  const body = `<form id="registerForm">
    <label>姓名<input id="regName" required></label>
    <label>用户名（拼音全拼）<input id="regUsername" required placeholder="如 zhangsan"></label>
    <label>部门<input id="regDepartment" required></label>
    <label>电话<input id="regPhone" required></label>
    <label>邮箱<input id="regEmail" type="email" required></label>
    <label>个人密码<input id="regPassword" type="password" required placeholder="至少8位"></label>
  </form>`;
  openModal('注册申请', body, [
    { label: '取消', onClick: closeModal },
    { label: '提交审核', primary: true, onClick: async (modal) => {
      try {
        await api('/api/register', {
          method: 'POST',
          body: {
            name: modal.querySelector('#regName').value.trim(),
            username: modal.querySelector('#regUsername').value.trim(),
            department: modal.querySelector('#regDepartment').value.trim(),
            phone: modal.querySelector('#regPhone').value.trim(),
            email: modal.querySelector('#regEmail').value.trim(),
            password: modal.querySelector('#regPassword').value,
          },
        });
        toast('注册申请已提交，等待管理员审核');
        closeModal();
      } catch (err) { toast(err.message, true); }
    } },
  ], { small: true });
}

function showResetModal() {
  const body = `<form id="resetForm">
    <label>用户名或邮箱<input id="resetIdentifier" required></label>
    <label>原因说明<textarea id="resetReason" rows="3"></textarea></label>
  </form>`;
  openModal('重置密码请求', body, [
    { label: '取消', onClick: closeModal },
    { label: '提交请求', primary: true, onClick: async (modal) => {
      try {
        await api('/api/reset-request', {
          method: 'POST',
          body: { identifier: modal.querySelector('#resetIdentifier').value.trim(), reason: modal.querySelector('#resetReason').value.trim() },
        });
        toast('重置申请已提交');
        closeModal();
      } catch (err) { toast(err.message, true); }
    } },
  ], { small: true });
}

async function loadCategories() {
  const data = await api('/api/categories');
  state.categories = data.categories;
  $('#caseCategory').innerHTML = data.categories.map((c) => `<option>${esc(c)}</option>`).join('');
  $('#taskCategoryFilter').innerHTML = '<option value="">全部类型</option>' + data.categories.map((c) => `<option>${esc(c)}</option>`).join('');
}

function setupCaseFields() {
  $$('[data-field]').forEach((input) => {
    input.dataset.original = input.value;
    input.addEventListener('blur', () => {
      const oldValue = input.dataset.original || '';
      const newValue = input.value || '';
      if (oldValue === newValue) return;
      const key = input.dataset.field;
      openModal('解析信息修改确认', `<div>字段：<strong>${esc(key)}</strong></div><div>原值：<span class="diff"><box>${esc(oldValue) || '（空）'}</box></span></div><div>新值：<span class="diff"><box>${esc(newValue) || '（空）'}</box></span></div><div class="muted">请确认是否保留本次修改。</div>`, [
        { label: '撤销', onClick: (modal) => { input.value = oldValue; closeModal(); } },
        { label: '确认修改', primary: true, onClick: (modal) => { input.dataset.original = newValue; closeModal(); } },
      ], { small: true });
    });
  });
}

function collectedFields() {
  const fields = {};
  $$('[data-field]').forEach((input) => { fields[input.dataset.field] = input.value.trim(); });
  $$('[data-wf]').forEach((input) => { fields[input.dataset.wf] = input.value.trim(); });
  return fields;
}

// 资料-事项匹配度核查：发现不符则提示并终止，引导转到正确事项流程
async function runIntakeCheck(body) {
  const result = await api('/api/intake/check', {
    method: 'POST', body: { category: body.category, files: body.files, fields: body.fields }, timeoutMs: 120000,
  });
  if (result.matched) return true;
  const catToView = { '申请文件审核': 'application', '翻译审核': 'translation', '通知书答复审核': 'response', '其他': 'cases' };
  const suggested = result.suggestedCategory;
  const suggestedView = catToView[suggested];
  const reasonsHtml = (result.reasons || []).map((r) => `<div>• ${esc(r)}</div>`).join('');
  const bodyHtml = `<div class="alert-box"><div class="alert-icon"><span>!</span></div><div>
    <p>所选事项：<strong>${esc(body.category)}</strong>，但上传资料与当前事项<strong>不匹配</strong>，已<strong>终止创建</strong>。</p>
    <div class="muted" style="display:grid;gap:4px;margin:8px 0">${reasonsHtml}</div>
    ${suggested && suggested !== body.category ? `<p>系统建议：转到<strong>「${esc(suggested)}」</strong>工作流处理。</p>` : '<p>请人工核对文件类型与真正需要做的事项后再提交。</p>'}
  </div></div>`;
  const buttons = [{ label: '返回修改', onClick: closeModal }];
  if (suggestedView && suggested !== body.category) {
    buttons.push({ label: `转到「${suggested}」流程`, primary: true, onClick: () => {
      closeModal();
      switchView(suggestedView);
      toast(`已转到「${suggested}」流程，已选文件与解析信息已保留，请核对后创建`);
    } });
  } else {
    buttons.push({ label: '知道了', primary: true, onClick: closeModal });
  }
  openModal('资料与事项不匹配 · 已终止', bodyHtml, buttons, { small: false });
  return false;
}

async function createCase() {
  const files = state.selectedFiles;
  if (!files.length) throw new Error('请先上传文件');
  const body = {
    category: state.activeCategory,
    fields: collectedFields(),
    customerDeadline: $('#customerDeadline').value || null,
    internalDeadline: $('#internalDeadline').value || null,
    officialDeadline: $('#officialDeadline').value || null,
    remark: $('#caseRemark').value.trim(),
    files,
  };
  if (!body.fields.caseNo) {
    showAlert('缺少案号', '请至少手动输入我方案号（案号/申请号），然后再创建任务。', 'error');
    document.querySelector('[data-field="caseNo"]')?.focus();
    return;
  }
  const confirmBody = `<div><strong>案号：</strong>${esc(body.fields.caseNo)}</div>
    <div><strong>分类：</strong>${esc(body.category)}</div>
    ${Object.entries(body.fields).filter(([k]) => !['caseNo', 'applicant', 'agent', 'title', 'summary'].includes(k)).map(([k, v]) => v ? `<div><strong>${esc(k)}：</strong>${esc(v)}</div>` : '').join('')}
    <div><strong>申请人：</strong>${esc(body.fields.applicant || '—')}</div>
    <div><strong>代理人：</strong>${esc(body.fields.agent || '—')}</div>
    <div><strong>案件名称：</strong>${esc(body.fields.title || '—')}</div>
    <div><strong>客户期限：</strong>${fmtDate(body.customerDeadline)}</div>
    <div><strong>内部期限：</strong>${fmtDate(body.internalDeadline)}</div>
    <div><strong>官方期限：</strong>${fmtDate(body.officialDeadline)}</div>
    <div><strong>文件：</strong>${files.map((f) => esc(f.name)).join('、')}</div>
    <div class="muted">下一步将先核查上传资料与「${esc(body.category)}」的匹配度，确认无误后再正式建立工作事项和任务。</div>`;
  openModal('最终确认', confirmBody, [
    { label: '返回修改', onClick: closeModal },
    { label: '下一步：核查资料匹配度', primary: true, onClick: () => runIntakeCheck(body).then((ok) => { if (ok) showModelChoice(body); }).catch((err) => toast(err.message, true)) },
  ]);
}

// ---- 图形适应性翻译 ----
const GT_STATUS = { queued: '排队中', running: '处理中', awaiting_confirmation: '待确认', completed: '已完成', failed: '失败', cancelled: '已取消' };

function gtFileSize(n) {
  const v = Number(n) || 0;
  return v > 1024 * 1024 ? `${(v / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(v / 1024))} KB`;
}

async function gtReadFiles(side, fileList) {
  const target = side === 'source' ? state.graphSourceFiles : state.graphTargetFiles;
  for (const file of Array.from(fileList || [])) {
    if (target.some((f) => f.name === file.name && f.size === file.size && f.lastModified === file.lastModified)) continue;
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    target.push({ name: file.name, size: file.size, lastModified: file.lastModified, dataUrl });
  }
  gtRenderFiles(side);
}

function gtRenderFiles(side) {
  const files = side === 'source' ? state.graphSourceFiles : state.graphTargetFiles;
  const el = side === 'source' ? $('#gtSourceFileList') : $('#gtTargetFileList');
  if (el) el.innerHTML = files.map((f, i) => `<div class="file-item"><span>${esc(f.name)}</span><span class="muted">${gtFileSize(f.size)}</span><button type="button" class="link" data-gt-remove="${side}:${i}">移除</button></div>`).join('') || '<p class="muted">尚未选择文件</p>';
}

function gtBindDropzone(side) {
  const drop = side === 'source' ? $('#gtSourceDrop') : $('#gtTargetDrop');
  const input = side === 'source' ? $('#gtSourceFiles') : $('#gtTargetFiles');
  if (!drop || !input) return;
  drop.addEventListener('click', () => input.click());
  input.addEventListener('change', async () => { await gtReadFiles(side, input.files); input.value = ''; });
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('dragover'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('dragover'));
  drop.addEventListener('drop', async (e) => {
    e.preventDefault(); drop.classList.remove('dragover');
    await gtReadFiles(side, e.dataTransfer.files);
  });
}

const RELATION_LABEL = { new: '新任务', duplicate: '重复任务', followup: '进一步任务' };
function lineageTag(li) {
  if (!li) return '';
  const rel = RELATION_LABEL[li.relation] || li.relation || '新任务';
  const cls = li.relation === 'duplicate' ? 'status overdue' : li.relation === 'followup' ? 'status pending' : 'tag';
  return `<span class="${cls}" title="${esc((li.reasons || []).join('；'))}">第${li.seq || 1}次 · ${esc(rel)}</span>`;
}

async function loadHistory() {
  try {
    const data = await api('/api/history');
    const items = data.items || [];
    const el = $('#historyTable');
    if (!el) return;
    el.innerHTML = `<table><thead><tr><th>任务</th><th>类型</th><th>序列/关系</th><th>状态</th><th>进度</th><th>产出文件</th><th>创建时间</th><th>操作</th></tr></thead><tbody>${items.map((it) => {
      const isGraph = it.kind === 'graph';
      const outputs = (it.outputs || []).map((o) => isGraph
        ? `<a href="/api/graph-translations/${encodeURIComponent(it.id)}/file?name=${encodeURIComponent('final/' + o.name)}" target="_blank" rel="noopener">${esc(o.name)}</a>`
        : reportLink((it.caseId || it.caseNo || it.id), o.name, o.name)).join('<br>');
      const statusTxt = isGraph ? (GT_STATUS[it.status] || it.status) : statusLabel(it.status);
      const bpTag = it.breakpoint && it.breakpoint.broken ? `<span class="status overdue" title="${esc(it.breakpoint.reason || '')}">待断点恢复</span>` : '';
      return `<tr><td>${esc(it.title)}</td><td>${isGraph ? '<span class="tag">图形翻译</span>' : '审核任务'}</td>
        <td>${lineageTag(it.lineage)}</td>
        <td><span class="status ${it.status === 'completed' ? 'completed' : 'pending'}">${esc(statusTxt)}</span> ${bpTag}</td>
        <td>${progressBar(it.progressPercent || 0)}</td>
        <td class="outputs">${outputs || '<span class="muted">无产出</span>'}</td>
        <td>${fmtDate(it.createdAt)}</td>
        <td class="actions"><button data-history-open="${esc(it.id)}" data-history-kind="${esc(it.kind)}">查看</button></td></tr>`;
    }).join('') || '<tr><td colspan="8" class="muted">暂无历史记录</td></tr>'}</tbody></table>`;
    bindPreviewLinks($('#historyTable'));
    $$('[data-history-open]').forEach((btn) => btn.addEventListener('click', () => {
      if (btn.dataset.historyKind === 'graph') showGraphJob(btn.dataset.historyOpen);
      else showTaskDetail(btn.dataset.historyOpen);
    }));
    loadLineage();
  } catch (err) { toast(err.message, true); }
}

async function loadLineage() {
  const el = $('#lineageTable');
  if (!el) return;
  try {
    const data = await api('/api/task-lineage');
    const groups = data.groups || [];
    el.innerHTML = `<table><thead><tr><th>案号 / 事项 / 代理人</th><th>任务数</th><th>族内任务序列（前一次+1）</th></tr></thead><tbody>${groups.map((g) => {
      const chain = g.items.map((x) => `<div style="margin:3px 0">${lineageTag({ seq: x.seq, relation: x.relation })} <span class="muted">${fmtDate(x.createdAt)}</span> ${(x.outputs || []).map((o) => esc(o)).join('、') || '<span class="muted">无产出</span>'}</div>`).join('');
      return `<tr><td><strong>${esc(g.caseNo || '（无案号）')}</strong><br><span class="muted">${esc(g.category || '')} · ${esc(g.agent || '—')}</span></td><td>${g.count}</td><td>${chain}</td></tr>`;
    }).join('') || '<tr><td colspan="3" class="muted">暂无任务族记录</td></tr>'}</tbody></table>`;
  } catch (err) { el.innerHTML = `<p class="muted">加载失败：${esc(err.message)}</p>`; }
}

async function loadGraphJobs() {
  try {
    const data = await api('/api/graph-translations');
    state.graphJobs = data.items || [];
    renderGraphJobs();
    if (state.graphCurrent && ['queued', 'running'].includes(state.graphCurrent.status)) {
      const fresh = state.graphJobs.find((j) => j.id === state.graphCurrent.id);
      if (fresh && fresh.status !== state.graphCurrent.status) {
        state.graphCurrent = fresh;
        showGraphJob(fresh.id);
      }
    }
  } catch (err) { toast(err.message, true); }
}

function renderGraphJobs() {
  const el = $('#gtTaskTable');
  if (!el) return;
  el.innerHTML = `<table><thead><tr><th>任务</th><th>语种</th><th>状态</th><th>进度</th><th>创建人</th><th>创建时间</th><th>操作</th></tr></thead><tbody>${state.graphJobs.map((j) => `<tr>
    <td>${esc(j.title)}</td><td>${esc(j.sourceLang)} → ${esc(j.targetLang)}</td>
    <td><span class="status ${j.status === 'completed' ? 'completed' : j.status === 'failed' ? 'rejected' : 'pending'}">${GT_STATUS[j.status] || esc(j.status)}</span></td>
    <td>${progressBar(j.progress || 0)}<div class="muted">${esc(j.stage || '')}</div></td>
    <td>${esc(j.ownerName || '')}</td><td>${fmtDate(j.createdAt)}</td>
    <td class="actions"><button data-gt-open="${j.id}">${j.status === 'awaiting_confirmation' ? '预览确认' : j.status === 'completed' ? '查看结果' : '查看'}</button></td>
  </tr>`).join('') || '<tr><td colspan="7" class="muted">暂无图形翻译任务</td></tr>'}</tbody></table>`;
}

function gtImageUrl(jobId, file) {
  return `/api/graph-translations/${encodeURIComponent(jobId)}/file?name=${encodeURIComponent(file)}`;
}

function gtPreviewHtml(job) {
  const result = job.result || {};
  const fig = result.figureNo || '?';
  const pv = result.previews || {};
  const pairs = result.pairs || [];
  const textRows = pairs.map((p) => `<tr><td>${esc(p.source)}</td><td><textarea data-gt-translation="${esc(p.id)}" rows="1">${esc(p.translation || '')}</textarea></td><td class="muted">${esc(p.via || '')}</td></tr>`).join('');
  const warn = (result.warnings || []).length ? `<div class="notice">排版提示：${result.warnings.slice(0, 5).map(esc).join('；')}</div>` : '';
  return `<div class="panel" style="margin-bottom:16px">
    <div class="panel-head"><h4>图${esc(fig)}（第 ${esc(result.page || '?')} 页）· 已替换 ${esc(result.changed || 0)} 处中文标注</h4>
      <label>排版方案 <select data-gt-layout="fig"><option value="shrink">方案A：缩字号（严格保持原框，推荐）</option><option value="expand">方案B：适度扩框</option></select></label></div>
    <div class="muted">仅翻译图${esc(fig)}，图形线条与方框完整保留；译文借鉴英文版对应图用词，较长的英文自动缩小字号以放入原框。</div>
    ${warn}
    <div class="two-col">
      <div><h4>原图（中文）</h4>${pv.original ? `<img class="gt-preview" src="${gtImageUrl(job.id, 'previews/' + pv.original)}" alt="原图">` : '<p class="muted">无预览</p>'}</div>
      <div><h4>方案A · 缩字号（英文）</h4>${pv.shrink ? `<img class="gt-preview" src="${gtImageUrl(job.id, 'previews/' + pv.shrink)}" alt="缩字号预览">` : '<p class="muted">无预览</p>'}</div>
    </div>
    <details><summary>核对/修改译文（${pairs.length} 项，可与英文版逐一比对）</summary><div class="table-wrap"><table><thead><tr><th>中文原文</th><th>英文译文（可修改）</th><th>来源</th></tr></thead><tbody>${textRows}</tbody></table></div></details>
  </div>`;
}

async function showGraphJob(id) {
  try {
    const data = await api(`/api/graph-translations/${encodeURIComponent(id)}`);
    const job = data.job;
    state.graphCurrent = job;
    let body = '';
    const actions = [{ label: '关闭', onClick: closeModal }];
    if (['queued', 'running'].includes(job.status)) {
      body = `<div class="model-summary"><div>状态：<strong>${GT_STATUS[job.status] || esc(job.status)}</strong></div><div>当前阶段：${esc(job.stage || '')}</div></div>${progressBar(job.progress || 0)}<p class="muted">任务已进入全局串行队列；本地模型处理完成后会自动卸载，不长期占用内存。</p>`;
    } else if (job.status === 'awaiting_confirmation') {
      body = `<div class="notice">请对照 B 语种内容核查译文，并选择每个图的排版方案。确认后仅导出替换后的图片。</div>${gtPreviewHtml(job)}`;
      actions.unshift({ label: '确认并生成最终图片', primary: true, onClick: () => gtConfirmJob(job.id) });
    } else if (job.status === 'completed') {
      body = `<div class="model-summary"><div>已完成，共 ${(job.finalFiles || []).length} 张图片。</div></div><div class="file-list">${(job.finalFiles || []).map((f) => `<div class="file-item"><span>${esc(f.fileName)}</span><button class="ghost" data-gt-download="${esc(f.fileName)}">下载</button></div>`).join('')}</div>`;
    } else {
      body = `<div class="alert-box error"><div class="alert-icon"><span>!</span></div><p>${esc(job.error || '任务失败')}</p></div>`;
      if (job.status === 'failed') actions.unshift({ label: '重试', primary: true, onClick: () => gtRetryJob(job.id) });
    }
    openModal(job.title, body, actions, { small: false });
    $$('[data-gt-download]').forEach((btn) => btn.addEventListener('click', () => {
      const file = (job.finalFiles || []).find((f) => f.fileName === btn.dataset.gtDownload);
      if (file) window.open(gtImageUrl(job.id, 'final/' + file.fileName), '_blank');
    }));
  } catch (err) { toast(err.message, true); }
}

async function gtConfirmJob(id) {
  const layoutEl = $('[data-gt-layout]');
  const layout = layoutEl ? layoutEl.value : 'shrink';
  const translations = {};
  $$('[data-gt-translation]').forEach((el) => { translations[el.dataset.gtTranslation] = el.value; });
  openModal('正在生成', '<div class="model-loading"><span class="ml-spinner"></span><span>正在生成最终图片，请稍候…</span></div>', [], { small: true, closable: false });
  try {
    await api(`/api/graph-translations/${encodeURIComponent(id)}/confirm`, { method: 'POST', body: { layout, translations }, timeoutMs: 1800000 });
    closeModal();
    toast('最终图片已生成');
    loadGraphJobs();
    showGraphJob(id);
  } catch (err) { closeModal(); toast(err.message, true); }
}

async function gtRetryJob(id) {
  try {
    await api(`/api/graph-translations/${encodeURIComponent(id)}/retry`, { method: 'POST', body: {} });
    closeModal(); loadGraphJobs(); toast('已重新排队');
  } catch (err) { toast(err.message, true); }
}

const REVIEW_CATEGORIES = ['申请文件审核', '翻译审核', '通知书答复审核'];

async function loadReviewers() {
  try {
    const data = await api('/api/reviewers');
    state.reviewers = data.items || [];
  } catch (_) { state.reviewers = []; }
  return state.reviewers;
}

// 选择主审模型 + 复核人：默认 14B，可升级更高参数；展示各模型预估耗时与当前队列
async function showModelChoice(body) {
  if (REVIEW_CATEGORIES.includes(body.category)) await loadReviewers();
  const filesBytes = body.files.reduce((s, f) => s + (Number(f.size) || 0), 0);
  const filesCount = body.files.length;
  const hasVision = body.files.some((f) => /\.(png|jpe?g|bmp|tiff?|webp|pdf|docx?)$/i.test(f.name || ''));
  const q = new URLSearchParams({ filesBytes: String(filesBytes), filesCount: String(filesCount), hasVision: hasVision ? '1' : '0', category: state.activeCategory || body.category || '其他' });
  openModal('选择审核模型', '<div class="model-loading"><span class="ml-spinner"></span><span>正在读取可选模型与预估耗时…</span></div>', [
    { label: '返回修改', onClick: () => createCase() },
  ], { small: false });
  let data;
  try {
    data = await api(`/api/models/options?${q.toString()}`);
  } catch (err) {
    const box = $('#modalRoot .modal-body') || document.body;
    box.innerHTML = `<div class="notice">读取模型列表失败：${esc(err.message)}</div>`;
    return;
  }
  if (!$('#modalRoot .modal-body')) return;
  const opts = data.options || [];
  const def = data.defaultModel || 'qwen3:14b';
  const dims = data.dimensions || [];
  const keyDims = new Set(data.keyDimensions || []);
  let chosen = def;
  const levelDots = (lv) => '●'.repeat(Math.min(5, Math.max(1, Number(lv) || 1))) + '○'.repeat(5 - Math.min(5, Math.max(1, Number(lv) || 1)));
  const dimHeader = `<div class="mc-dim-legend">${dims.map((d) => `<span class="${keyDims.has(d.key) ? 'key' : ''}">${esc(d.label)}${keyDims.has(d.key) ? ' ★' : ''}</span>`).join('')}</div>`;
  const rows = opts.map((m) => {
    const unavailable = m.installed === false;
    const tag = m.isDefault ? '<span class="tag">默认推荐</span>' : '';
    const est = unavailable ? '<span class="status overdue">未安装</span>' : `<strong>约 ${m.estMinutes} 分钟</strong>`;
    const dimRows = dims.map((d) => {
      const cell = (m.dims && m.dims[d.key]) || { level: 3, text: '' };
      return `<div class="mc-dim-row ${keyDims.has(d.key) ? 'key' : ''}">
        <span class="mc-dim-name">${esc(d.label)}</span>
        <span class="mc-dim-dots">${levelDots(cell.level)}</span>
        <span class="mc-dim-text">${esc(cell.text || '')}</span>
      </div>`;
    }).join('');
    return `<label class="model-opt ${unavailable ? 'disabled' : ''}" data-model-row="${esc(m.name)}">
      <input type="radio" name="analysisModel" value="${esc(m.name)}" ${m.name === def && !unavailable ? 'checked' : ''} ${unavailable ? 'disabled' : ''}>
      <span class="mo-main">
        <span class="mo-name">${esc(m.label || m.name)} ${tag}</span>
        <span class="muted mo-note">${esc(m.scenario || m.note || '')}</span>
        <span class="mc-dim-table">${dimRows}</span>
      </span>
      <span class="mo-est">${est}</span>
    </label>`;
  }).join('');
  const reviewSection = REVIEW_CATEGORIES.includes(body.category) ? `
    <div class="reviewer-pick">
      <div class="muted" style="margin-bottom:6px">复核人（原流程的人工校验环节）：大模型初稿完成后，将进入所选复核人的「复核任务」标签进行逐条问题确认与说明。</div>
      <label>选择复核人<select id="reviewerSelect" required>
        <option value="">请选择复核人</option>
        ${state.reviewers.map((r, idx) => `<option value="${esc(r.id)}"${idx === 0 ? ' selected' : ''}>${esc(r.name)} · ${esc(r.title || r.group || '')}${idx < 4 ? '（优先）' : ''}</option>`).join('')}
      </select></label>
    </div>` : '';
  const html = `<div class="notice">${esc(data.note || '')}</div>
    <div class="model-choice-summary"><span>当前排队任务：<strong>${Number(data.queueAhead) || 0}</strong> 个</span><span>所选模型仅用于主审，复核模型自动错开</span></div>
    ${reviewSection}
    <div class="muted" style="margin-bottom:6px">★ 为「${esc(data.category || '')}」重点维度；等级 ● 越多能力越强（相对本机 6GB 显存、4096 上下文条件）。图形/公式识别由解析层 OCR 完成，此处表示与该管道的配合度。</div>
    ${dimHeader}
    <div class="model-opts">${rows}</div>
    <div class="muted" style="margin-top:8px">${esc(data.policy || '')}</div>`;
  const confirmCreate = async () => {
    const picked = document.querySelector('input[name="analysisModel"]:checked')?.value || def;
    if (!picked) return;
    const reviewerId = $('#reviewerSelect') ? $('#reviewerSelect').value : '';
    if (REVIEW_CATEGORIES.includes(body.category) && !reviewerId) { toast('请选择复核人', true); return; }
    try {
      const created = await api('/api/cases', { method: 'POST', body: { ...body, analysisModel: picked, reviewerId } });
      toast('工作事项和任务已创建');
      closeModal();
      state.selectedFiles = [];
      $('#caseFiles').value = '';
      $('#caseFileList').innerHTML = '';
      loadCases();
      loadTasks();
      loadDashboard();
      const openDetail = () => { if (created?.task?.id) showTaskDetail(created.task.id); };
      if (created?.estimate?.longRunning) {
        const mins = created.estimate.minutes;
        const ahead = Number(created.estimate.queueAhead) || 0;
        openModal('耗时提醒', `<div class="alert-box"><div class="alert-icon"><span>!</span></div>
          <div>
            <p>该任务复杂度较高，本地大模型预计耗时约 <strong>${esc(mins)} 分钟</strong>（半小时以上）。</p>
            <p>已载入全局串行队列${ahead ? `，前面还有 <strong>${ahead}</strong> 个自动校验任务` : '，将作为下一个任务处理'}。</p>
            <p class="muted">系统不会并行处理多个事项/任务，会全力处理当前任务，完成后自动推进后续工作，无需手动干预。你可在「本地模型」面板或任务详情中查看真实百分比进度。</p>
          </div></div>`,
          [{ label: '知道了，查看任务', primary: true, onClick: () => { closeModal(); openDetail(); } }], { small: true });
      } else openDetail();
    } catch (err) {
      if (err.status === 409 && err.data?.mismatch) {
        openModal('资料与事项不匹配 · 已终止', `<div class="alert-box"><div class="alert-icon"><span>!</span></div><div>
          <p>${esc(err.message)}</p>
          <div class="muted" style="display:grid;gap:4px;margin:8px 0">${(err.data.mismatch.reasons || []).map((r) => `<div>• ${esc(r)}</div>`).join('')}</div>
          ${err.data.mismatch.suggestedCategory ? `<p>建议转到「${esc(err.data.mismatch.suggestedCategory)}」流程。</p>` : ''}
        </div></div>`, [{ label: '知道了', primary: true, onClick: closeModal }]);
      } else toast(err.message, true);
    }
  };
  // 用新内容重开弹窗（带正确的按钮绑定）
  openModal('选择审核模型', html, [
    { label: '返回修改', onClick: () => createCase() },
    { label: '确认并创建', primary: true, onClick: confirmCreate },
  ], { small: false });
}

let modelStatusTimer = null;

function fmtSizeShort(bytes) {
  const n = Number(bytes) || 0;
  if (!n) return '—';
  return n >= 1024 * 1024 * 1024 ? `${(n / 1024 / 1024 / 1024).toFixed(2)} GB` : `${(n / 1024 / 1024).toFixed(2)} GB`;
}

function modelStatusHtml(data) {
  const cfg = data.configured || {};
  const q = data.queue || {};
  const err = data.error ? `<div class="notice">${esc(data.error)}</div>` : '';
  const psErr = data.psError ? `<div class="notice">${esc(data.psError)}；下表“状态”暂不可判断，请点“立即刷新”重试。</div>` : '';
  const residencyHint = data.residencyHint ? `<div class="notice">${esc(data.residencyHint)}</div>` : '';
  const note = data.note ? `<div class="notice">${esc(data.note)}</div>` : '';
  const serviceOk = data.serviceStatus === 'running';
  const serviceTag = serviceOk
    ? '<span class="status completed">运行中</span>'
    : '<span class="status overdue">不可用</span>';
  const job = q.currentJob;
  const current = job
    ? `<div><strong>当前占用：</strong>${esc(job.title || '后台作业')}${job.caseNo ? `（${esc(job.caseNo)}）` : ''} · ${job.kind === 'analysis' ? '自动校验任务' : '文件解析/OCR'} · 开始于 ${fmtDate(job.startedAt)}</div>`
    : '<div class="muted">当前没有正在执行的本地模型作业</div>';
  const taskProgress = q.currentTask
    ? `<div class="progress-line"><span>当前任务进度</span>${progressBar(q.currentTask.percent)}</div>`
    : '';
  const countLine = `<div class="model-counts">
      <div class="model-count"><span class="mc-num running">${q.runningCount || 0}</span><span class="mc-label">运行中任务（业务状态）</span></div>
      <div class="model-count"><span class="mc-num queued">${q.queuedCount || 0}</span><span class="mc-label">排队中任务</span></div>
      <div class="model-count"><span class="mc-num total">${q.totalTasks || 0}</span><span class="mc-label">全部任务</span></div>
    </div>
    <div>本任务预期主审模型：<strong>${esc(data.expectedModel || '—')}</strong> · 驻留状态：<strong>${data.expectedModelLoaded === true ? '已载入' : data.expectedModelLoaded === false ? '未载入' : data.expectedModelLoaded === 'not-installed' ? '未安装' : '未知'}</strong></div>`;
  const queueLine = `<div>模型作业队列：<strong>${q.pendingTotal || 0}</strong> 个等待（自动校验 ${q.analysisPending || 0} · 解析/OCR ${q.parsePending || 0} · 图形翻译 ${q.graphPending || 0}）</div>
    <div class="muted">${esc(q.policy || '严格串行：同一时间仅处理一个事项/任务')}</div>
    <div class="muted">空闲策略：所有本地模型请求 keep_alive=0，任务结束后自动卸载；无任务时不常驻内存。</div>`;
  const models = (data.models || []).map((m) => `<tr>
    <td>${esc(m.name)}${m.name === cfg.localModel ? ' <span class="tag">自动校验</span>' : ''}${m.name === cfg.parseModel ? ' <span class="tag">解析/OCR</span>' : ''}</td>
    <td>${esc(m.params || '—')}</td><td>${esc(m.quantization || '—')}</td><td>${fmtSizeShort(m.sizeBytes)}</td>
    <td>${fmtDate(m.modifiedAt)}</td>
    <td>${m.loaded === null ? '<span class="status pending" title="驻留状态查询失败">状态未知</span>' : (m.loaded ? '<span class="status completed">已载入</span>' : '<span class="status pending">未载入</span>')}</td>
  </tr>`).join('');
  const running = (data.running || []).length
    ? (data.running || []).map((r) => `<div>${esc(r.name)} · 显存占用 ${fmtSizeShort(r.sizeVram)} · 保留至 ${fmtDate(r.expiresAt)}</div>`).join('')
    : '<span class="muted">当前无模型驻留显存</span>';
  const checkedAt = `<div class="muted" style="margin-top:6px">状态确认时间：${fmtDate(new Date().toISOString())}（每次打开均重新读取实际状态）</div>`;
  return `${note}${err}${psErr}${residencyHint}
    <div class="model-summary">
      <div>服务运行状态：<strong>${serviceTag}</strong> · 本地服务版本：<strong>${esc(data.version || '未知')}</strong></div>
      <div>服务地址：${esc(cfg.ollamaDisplayBase || cfg.ollamaBase || '—')}</div>
      <div>自动校验模型：<strong>${esc(cfg.localModel || '—')}</strong></div>
      <div>解析/OCR 模型：${esc(cfg.parseModel || '—')}</div>
      ${countLine}
      ${current}${taskProgress}${queueLine}${checkedAt}
    </div>
    <div class="btn-row"><button id="modelStatusRefresh" class="ghost" type="button">立即刷新</button></div>
    <h4>已安装模型</h4>
    <div class="table-wrap"><table><thead><tr><th>名称</th><th>参数量</th><th>量化</th><th>大小</th><th>安装时间</th><th>状态</th></tr></thead><tbody>${models || '<tr><td colspan="6" class="muted">未获取到模型列表</td></tr>'}</tbody></table></div>
    <h4>当前驻留（显存）</h4><div class="model-summary">${running}</div>`;
}

async function refreshModelStatus() {
  const box = $('#modelStatusBox');
  if (!box) { if (modelStatusTimer) { clearInterval(modelStatusTimer); modelStatusTimer = null; } return; }
  // 每次刷新先显示缓冲提示，确认实际状态后再替换为真实内容
  box.innerHTML = '<div class="model-loading"><span class="ml-spinner"></span><span>正在确认模型实际运行状态…</span></div>';
  try {
    const data = await api(`/api/local-model/status?t=${Date.now()}`);
    // 若面板已被关闭则不再写入
    if (!$('#modelStatusBox')) return;
    box.innerHTML = modelStatusHtml(data);
    const refreshBtn = $('#modelStatusRefresh');
    if (refreshBtn) refreshBtn.addEventListener('click', refreshModelStatus);
  } catch (err) {
    if ($('#modelStatusBox')) box.innerHTML = `<div class="notice">状态获取失败：${esc(err.message)}</div>`;
  }
}

function showModelStatus() {
  // 每次打开都用缓冲态起手，强制向后端重新读取实时状态（不使用缓存）
  openModal('本地大模型状态', '<div id="modelStatusBox"><div class="model-loading"><span class="ml-spinner"></span><span>正在确认模型实际运行状态…</span></div></div>', [{ label: '关闭', onClick: closeModal }], { small: false });
  refreshModelStatus();
  if (modelStatusTimer) clearInterval(modelStatusTimer);
  modelStatusTimer = setInterval(refreshModelStatus, 10000);
}

function bindEvents() {
  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = $('#loginForm button[type="submit"]');
    submitBtn.disabled = true;
    submitBtn.textContent = '登录中…';
    try {
      const data = await api('/api/login', {
        method: 'POST',
        body: { username: $('#loginUsername').value.trim(), password: $('#loginPassword').value },
      });
      state.user = data.user;
      await loadCategories();
      if (data.mustChangePassword) showForcePassword();
      else {
        const settings = await api('/api/admin/settings').catch(() => null);
        state.settings = settings ? settings.settings : { systemName: '涉外任务递交前校验管理系统' };
        showApp();
      }
    } catch (err) {
      if (err.code === 'LOGIN_FAILED') {
        $('#loginPassword').value = '';
        $('#loginPassword').focus();
        showAlert('密码错误', '用户名或密码错误，请确认后重新输入。', 'error');
      } else toast(err.message, true);
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = '登录';
    }
  });
  $('#showRegister').addEventListener('click', showRegisterModal);
  $('#showReset').addEventListener('click', showResetModal);
  $('#logoutBtn').addEventListener('click', async () => {
    await api('/api/logout', { method: 'POST', body: {} });
    location.reload();
  });
  $$('#nav button').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));
  $('#modelStatusBtn').addEventListener('click', showModelStatus);
  gtBindDropzone('source');
  gtBindDropzone('target');
  gtRenderFiles('source');
  gtRenderFiles('target');
  $('#graphForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.graphSourceFiles.length) { toast('请先选择 A 语种文件', true); return; }
    const submit = e.target.querySelector('button[type="submit"]');
    submit.disabled = true; submit.textContent = '正在创建…';
    try {
      const payload = {
        title: $('#gtTitle').value.trim(),
        sourceLang: $('#gtSourceLang').value,
        targetLang: $('#gtTargetLang').value,
        model: $('#gtModel').value.trim() || 'qwen3.5:9b',
        sourceFiles: state.graphSourceFiles,
        targetFiles: state.graphTargetFiles,
        sourceInstruction: {
          scope: $('#gtSourceScope').value, objects: $('#gtSourceObjects').value,
          matchMode: $('#gtSourceMatch').value, notes: $('#gtSourceNotes').value,
          glossary: $('#gtSourceGlossary').value,
        },
        targetInstruction: { scope: $('#gtTargetScope').value, notes: $('#gtTargetNotes').value },
      };
      const data = await api('/api/graph-translations', { method: 'POST', body: payload, timeoutMs: 120000 });
      state.graphSourceFiles = []; state.graphTargetFiles = [];
      gtRenderFiles('source'); gtRenderFiles('target');
      $('#graphForm').reset();
      $('#gtModel').value = payload.model;
      toast('任务已创建并进入本地队列');
      loadGraphJobs();
      showGraphJob(data.job.id);
    } catch (err) { toast(err.message, true); }
    finally { submit.disabled = false; submit.textContent = '创建并进入本地队列'; }
  });
  $('#gtRefresh')?.addEventListener('click', loadGraphJobs);
  $('#historyRefresh')?.addEventListener('click', loadHistory);
  $('#recoveryScanBtn')?.addEventListener('click', async () => {
    try {
      const r = await api('/api/recovery/scan', { method: 'POST' });
      const box = $('#recoveryResult');
      if (box) {
        box.hidden = false;
        box.textContent = `巡检完成：发现异常 ${r.scanned} 项，自动恢复 ${(r.recovered || []).length} 项，跳过 ${r.skipped || 0} 项。${(r.recovered || []).map((x) => `${x.kind}/${x.action}`).join('；')}`;
      }
      toast('断点巡检完成');
      loadHistory();
    } catch (err) { toast(err.message, true); }
  });
  $('#gtTaskTable')?.addEventListener('click', (e) => {
    const open = e.target.closest('[data-gt-open]');
    if (open) showGraphJob(open.dataset.gtOpen);
    const remove = e.target.closest('[data-gt-remove]');
    if (remove) {
      const [side, index] = remove.dataset.gtRemove.split(':');
      const arr = side === 'source' ? state.graphSourceFiles : state.graphTargetFiles;
      arr.splice(Number(index), 1); gtRenderFiles(side);
    }
  });
  $('#notificationBtn').addEventListener('click', async () => {
    try {
      const data = await api('/api/notifications');
      const body = data.items.length ? data.items.map((n) => `<div><strong>${esc(n.title)}</strong><div class="muted">${esc(n.message)} · ${fmtDate(n.createdAt)}</div></div>`).join('') : '<div class="muted">暂无提醒</div>';
      openModal('任务提醒', body, [
        { label: '关闭', onClick: closeModal },
        { label: '全部标为已读', onClick: async () => { await api('/api/notifications/read', { method: 'POST', body: {} }); closeModal(); loadNotifications(); } },
      ]);
    } catch (err) { toast(err.message, true); }
  });

  const dropzone = $('#dropzone');
  dropzone.addEventListener('click', () => $('#caseFiles').click());
  $('#caseFiles').addEventListener('change', async (e) => {
    await addFiles(e.target.files);
    e.target.value = '';
  });
  dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('dragover'); });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    await addFiles(e.dataTransfer.files);
  });
  ['#customerDeadline', '#internalDeadline', '#officialDeadline'].forEach((sel) => {
    const input = $(sel);
    if (!input) return;
    input.addEventListener('change', () => { input.blur(); });
  });
  $('#parseBtn').addEventListener('click', async () => {
    if (!state.selectedFiles.length) { toast('请先选择文件', true); return; }
    $('#parseStatus').textContent = '正在进行文件形式快速审查…';
    // 弹出进行中提示框（不可关闭），替代右侧一行小字
    openModal('正在解析文件', `<div class="parse-progress-box">
      <div class="spinner"></div>
      <div><strong>正在进行文件形式快速审查…</strong></div>
      <div class="muted">仅核查文件名、文件形式与任务类别匹配，不进行实质内容审核，通常数秒完成。</div>
    </div>`, [], { small: true, closable: false });
    try {
      const data = await api('/api/parse', {
        method: 'POST',
        body: { files: state.selectedFiles, category: state.activeCategory },
        timeoutMs: 60000,
      });
      closeModal(); // 关闭进行中提示框，再进入后续确认流程
      Object.entries(data.fields || {}).forEach(([key, value]) => {
        const input = document.querySelector(`[data-field="${key}"]`);
        if (input) { input.value = value || ''; input.dataset.original = input.value; }
        const wf = document.querySelector(`[data-wf="${key}"]`);
        if (wf) { wf.value = value || wf.value; wf.dataset.original = wf.value; }
      });
      const parseSub = $('#parseSubDomain');
      if (parseSub && data.fields?.subDomain) parseSub.value = data.fields.subDomain;
      const caseInput = document.querySelector('[data-field="caseNo"]');
      const detected = data.detected || {};
      const formAudit = data.formAudit || {};
      const subField = document.querySelector('[data-wf="subDomain"]');
      const isTranslation = state.activeCategory === '翻译审核';
      // 解析后校验源/目标语种选框与对应文件组语种是否一致
      if (isTranslation && await checkSplitLanguageMismatch(detected) === 'abort') return;
      const subOpts = (WORKFLOW_VIEWS.translation.fields.find((f) => f.key === 'subDomain') || {}).options || [];
      const subLine = isTranslation && detected.subDomain
        ? `<label style="display:block;margin-top:10px">子领域（语义解读自动选择，可更改）<select id="confirmSubDomain">${subOpts.map((o) => `<option value="${esc(o)}"${o === detected.subDomain ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select></label>` +
          `<div class="muted">判定依据：${esc(detected.subDomainSource || '语义解读')}${detected.glossaryScore ? `（词库命中 ${detected.glossaryScore} 条）` : ''}</div>`
        : '';
      const dur = formAudit.durationMs != null ? `，耗时 ${(formAudit.durationMs / 1000).toFixed(1)} 秒` : '';
      const subNote = isTranslation && detected.subDomain ? `；语义子领域：${esc(detected.subDomain)}` : '';
      $('#parseStatus').textContent = `形式审查完成：${data.fileCount || 0} 个文件${dur}；不进行实质内容审核${subNote}。请核查并修改。`;
      // 文件形式审查结论：扩展名、形式、语种、问题
      const formLines = (formAudit.files || []).map((f) =>
        `<div class="form-audit-row"><span>${esc(f.name)}</span><span class="muted">${esc(f.form)}${f.ext ? ' · ' + esc(f.ext) : ''} · ${fmtSize(f.size)} · ${esc(f.lang || '未知')}${f.needsOcr ? ' · 需OCR' : ''}</span>${!f.extOk ? ' <span class="status overdue">格式不支持</span>' : ''}</div>`).join('');
      const formIssues = (formAudit.issues || []).length
        ? `<div class="notice" style="margin-top:8px">${formAudit.issues.map((x) => esc(x)).join('；')}</div>` : '';
      const matchLine = formAudit.match && !formAudit.match.matched
        ? `<div class="muted" style="margin-top:6px">形式初判：${(formAudit.match.reasons || []).map((x) => esc(x)).join(' ')}</div>` : '';
      const formBlock = `<div class="form-audit"><div class="muted" style="margin-bottom:6px">文件形式快速审查（${esc(formAudit.hint || '')}）</div>${formLines}${formIssues}${matchLine}</div>`;
      // 提取到本所案号、代理人或翻译子领域时，正式开始前弹框确认
      if (detected.caseNo || detected.agent || subLine || formIssues) {
        const lines = [formBlock];
        if (detected.caseNo) lines.push(`<div><strong>本所案号：</strong>${esc(detected.caseNo)} <span class="muted">（来自${esc(detected.caseNoSource || '文件名/正文')}）</span></div>`);
        if (detected.targetDocNo) lines.push(`<div><strong>目标语种文档编号：</strong>${esc(detected.targetDocNo)} <span class="muted">（已归入母案号 ${esc(detected.caseNo)}；目标地区 ${esc(detected.region || '')}）</span></div>`);
        if (detected.agent) lines.push(`<div><strong>代理人：</strong>${esc(detected.agent)} <span class="muted">（来自${esc(detected.agentSource || '文件名/正文')}）</span></div>`);
        if (subLine) lines.push(subLine);
        lines.push('<div class="muted">已自动填入解析信息，请核对无误后确认；如需修改可在确认框或右侧输入框中调整。</div>');
        openModal('文件形式审查与信息确认', lines.join(''), [
          { label: '返回修改', onClick: () => { caseInput?.focus(); closeModal(); } },
          { label: '确认无误', primary: true, onClick: (modal) => {
            const picked = modal.querySelector('#confirmSubDomain');
            if (picked) {
              if (subField) { subField.value = picked.value; subField.dataset.original = picked.value; }
              if (parseSub) parseSub.value = picked.value;
            }
            closeModal();
          } },
        ], { small: true });
        return;
      }
      if (!caseInput || !caseInput.value.trim()) {
        $('#parseStatus').textContent = '未解析到案号，请至少手动输入我方案号。';
        showAlert('未解析成功', '未能解析出案号，请至少手动输入我方案号（案号/申请号）后再创建任务。', 'error');
        caseInput?.focus();
        return;
      }
      toast('文件形式审查完成');
    } catch (err) {
      closeModal();
      const timedOut = err.name === 'AbortError' || /abort/i.test(err.message || '');
      const reason = timedOut ? '解析超时（60 秒）' : `解析失败：${err.message}`;
      $('#parseStatus').textContent = reason;
      showAlert('未解析成功', `${reason}。请至少手动输入我方案号（案号/申请号）后再创建任务。`, 'error');
      document.querySelector('[data-field="caseNo"]')?.focus();
    }
  });
  // 手动输入：点击后弹出信息确认框，确认后写入案件信息
  $('#manualInputBtn').addEventListener('click', () => {
    const cur = collectedFields();
    const body = `<form id="manualInputForm">
      <div class="muted">手动录入案件信息，确认后填入上方输入框。</div>
      <label>案号<input id="mi_caseNo" value="${esc(cur.caseNo || '')}" placeholder="如 GZHA202500730"></label>
      <label>申请人<input id="mi_applicant" value="${esc(cur.applicant || '')}"></label>
      <label>代理人/机构<input id="mi_agent" value="${esc(cur.agent || '')}"></label>
      <label>案件名称<input id="mi_title" value="${esc(cur.title || '')}"></label>
      <label>摘要<textarea id="mi_summary" rows="3">${esc(cur.summary || '')}</textarea></label>
    </form>`;
    openModal('案件信息输入确认', body, [
      { label: '取消', onClick: closeModal },
      { label: '确认填入', primary: true, onClick: (modal) => {
        const map = { caseNo: 'mi_caseNo', applicant: 'mi_applicant', agent: 'mi_agent', title: 'mi_title', summary: 'mi_summary' };
        Object.entries(map).forEach(([field, id]) => {
          const input = document.querySelector(`[data-field="${field}"]`);
          if (input) { input.value = modal.querySelector(`#${id}`).value.trim(); input.dataset.original = input.value; }
        });
        $('#parseStatus').textContent = '已手动输入案件信息，请核对后确认创建。';
        closeModal();
      } },
    ]);
  });
  // 复位：清除上方输入框内容
  $('#resetFieldsBtn').addEventListener('click', () => {
    $$('[data-field]').forEach((input) => { input.value = ''; input.dataset.original = ''; });
    $('#parseStatus').textContent = '已复位，尚未解析';
    toast('已清除案件信息输入框');
  });
  $('#caseForm').addEventListener('submit', (e) => { e.preventDefault(); createCase().catch((err) => toast(err.message, true)); });
  setupCaseFields();
  $('#refreshCases').addEventListener('click', loadCases);
  $('#parseSubDomain')?.addEventListener('change', (e) => {
    const wfSub = document.querySelector('[data-wf="subDomain"]');
    if (wfSub) { wfSub.value = e.target.value; wfSub.dataset.original = e.target.value; }
  });
  $('#refreshTasks').addEventListener('click', loadTasks);
  $('#taskQueueFilter').addEventListener('change', loadTasks);
  $('#taskCategoryFilter').addEventListener('change', loadTasks);
  $('#emergencyStopBtn').addEventListener('click', emergencyStop);
  $('#refreshReviewTasks').addEventListener('click', loadReviewTasks);
  $('#reviewTaskFilter').addEventListener('change', loadReviewTasks);
  $('#auditRefreshBtn').addEventListener('click', loadAuditLogs);
  $('#auditCategoryFilter').addEventListener('change', loadAuditLogs);
  $('#auditQuery').addEventListener('keydown', (e) => { if (e.key === 'Enter') loadAuditLogs(); });
  $('#auditVerifyBtn2').addEventListener('click', async () => {
    try {
      const r = await api('/api/admin/audit-chain/verify');
      showAlert('日志完整性校验', r.ok ? `哈希链完整，共 ${r.count} 条记录，${r.anchors} 个锚点，未发现篡改。` : `校验失败：${r.reason || '记录被修改'}`, r.ok ? 'success' : 'error');
      loadAuditLogs();
    } catch (err) { toast(err.message, true); }
  });

  $('#sampleBtn').addEventListener('click', async () => {
    try {
      const data = await api('/api/reviews/sample', { method: 'POST', body: {} });
      toast(`抽样完成：${JSON.stringify(data.summary)}`);
      loadReviews();
    } catch (err) { toast(err.message, true); }
  });

  $$('#adminTabs button').forEach((b) => b.addEventListener('click', () => {
    $$('#adminTabs button').forEach((x) => x.classList.toggle('active', x === b));
    $$('.admin-tab').forEach((p) => { p.hidden = p.id !== `admin-${b.dataset.tab}`; });
    loadAdmin();
  }));

  $$('#kbTabs button').forEach((b) => b.addEventListener('click', () => {
    $$('#kbTabs button').forEach((x) => x.classList.toggle('active', x === b));
    renderKbList();
  }));
  $('#kbSearchBtn').addEventListener('click', () => renderKbList());
  $('#kbSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') renderKbList(); });
  $('#kbSubmitBtn').addEventListener('click', showKbSubmitModal);
  $('#kbExportBtn').addEventListener('click', () => {
    const tab = $('#kbTabs .active')?.dataset.kbTab || 'rule';
    const type = tab === 'pending' ? '' : tab;
    window.open(`/api/kb/export${type ? '?type=' + encodeURIComponent(type) : ''}`, '_blank');
  });

  // 案例集
  $('#clImportBtn').addEventListener('click', showCaseLibraryImportModal);
  $('#clApplyFilter').addEventListener('click', renderCaseLibrary);
  $('#clThisMonth').addEventListener('click', () => {
    const now = new Date();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const first = `${now.getFullYear()}-${mm}-01`;
    const last = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    $('#clFrom').value = first;
    $('#clTo').value = `${last.getFullYear()}-${String(last.getMonth() + 1).padStart(2, '0')}-${String(last.getDate()).padStart(2, '0')}`;
    renderCaseLibrary();
  });
  $('#clResetFilter').addEventListener('click', () => {
    CL_FILTER_IDS.forEach((id) => { const el = $(`#${id}`); if (el) el.value = id === 'clSource' ? 'all' : ''; });
    clFillSelect('clWorkType', state.clMeta?.workTypes || []);
    clFillSelect('clJurisdiction', state.clMeta?.jurisdictions || [], state.clMeta?.jurisdictionLabels || {});
    clFillSelect('clStage', state.clMeta?.stages || []);
    clFillSelect('clLanguage', state.clMeta?.languages || []);
    clFillSelect('clErrorType', state.clMeta?.errorTypes || []);
    renderCaseLibrary();
  });
  $('#clQ').addEventListener('keydown', (e) => { if (e.key === 'Enter') renderCaseLibrary(); });
  $('#clExportXlsxBtn').addEventListener('click', () => window.open(clExportUrl('xlsx'), '_blank'));
  $('#clExportMdBtn').addEventListener('click', () => window.open(clExportUrl('md'), '_blank'));

  // 工具更新
  $('#releasesRefreshBtn').addEventListener('click', loadReleases);
  $('#releasesStageBtn').addEventListener('click', stageReleaseDialog);
  $('#updatesCheckBtn').addEventListener('click', async () => {
    const btn = $('#updatesCheckBtn');
    btn.disabled = true; btn.textContent = '检查中…（可能需 10-30 秒）';
    try {
      const r = await api('/api/updates/check', { method: 'POST', body: {}, timeoutMs: 120000 });
      toast(`检查完成：新增 ${r.added} 项建议${r.errors?.length ? '；部分检查失败：' + r.errors.join('；') : ''}`);
      await loadUpdates();
    } catch (err) { toast(err.message, true); }
    finally { btn.disabled = false; btn.textContent = '立即检查'; }
  });
  $('#updatesAlertBtn').addEventListener('click', async () => {
    try {
      const d = await api('/api/updates/alert');
      const box = $('#updatesAlertBox');
      box.innerHTML = `<pre style="white-space:pre-wrap;font-size:12px;max-height:400px;overflow:auto">${esc(d.content)}</pre><div class="muted">文件位置：${esc(d.file)}</div>`;
      box.hidden = false;
    } catch (err) { toast(err.message, true); }
  });
  $('#updatesList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-upd-review]');
    if (btn) reviewUpdate(btn.dataset.updReview, btn.dataset.decision);
  });

  $('#glossaryProbeBtn').addEventListener('click', async () => {
    const text = $('#glossaryProbe').value.trim();
    if (!text) { toast('请输入待检测文本', true); return; }
    try {
      const r = await api('/api/glossary/coverage', { method: 'POST', body: { text } });
      $('#glossaryProbeResult').innerHTML = `<div><strong>领域：</strong>${esc(r.domainLabel || r.label)}</div>
        <div>${esc(r.coverageSummary || '')}</div>
        <div class="muted">命中：${esc((r.matchedTerms || []).slice(0, 15).join('、') || '无')}</div>
        ${r.needsSync ? `<div class="muted">建议同步：${esc((r.suggestedResources || []).join('；'))}</div>` : ''}`;
    } catch (err) { toast(err.message, true); }
  });
  $('#glossaryImportForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const r = await api('/api/glossary/import', { method: 'POST', body: { csv: $('#glossaryCsv').value } });
      $('#glossaryCsv').value = '';
      toast(`词库导入完成：新增 ${r.added} 条，重复 ${r.duplicate} 条`);
      loadGlossary();
    } catch (err) { toast(err.message, true); }
  });
  $('#glossaryFromCases').addEventListener('click', async () => {
    try {
      const r = await api('/api/glossary/import', { method: 'POST', body: { fromCases: true } });
      toast(`判例库补充：新增 ${r.added} 条`);
      loadGlossary();
    } catch (err) { toast(err.message, true); }
  });

  $('#settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/admin/settings', {
        method: 'PUT',
        body: {
          systemName: $('#setSystemName').value,
          categories: $('#setCategories').value.split('\n').map((s) => s.trim()).filter(Boolean),
          localModel: $('#setLocalModel').value,
          parseModel: $('#setParseModel').value,
          ollamaBase: $('#setOllamaBase').value,
          deepseekModel: $('#setDeepseekModel').value,
          ocrModel: $('#setOcrModel').value,
          ocrMaxPages: Number($('#setOcrMaxPages').value) || 20,
          ocrEnabled: $('#setOcrEnabled').checked,
          autoReviewEnabled: $('#setAutoReview').checked,
        },
      });
      toast('配置已保存');
      loadCategories();
    } catch (err) { toast(err.message, true); }
  });
  $('#deepseekKeyForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/admin/settings/deepseek-key', { method: 'POST', body: { apiKey: $('#deepseekKey').value.trim() } });
      $('#deepseekKey').value = '';
      toast('DeepSeek API Key 已保存到本机');
    } catch (err) { toast(err.message, true); }
  });
  $('#backupBtn').addEventListener('click', async () => {
    $('#backupResult').textContent = '正在备份…';
    try {
      const data = await api('/api/admin/backup/now', { method: 'POST', body: {} });
      $('#backupResult').textContent = data.output || '备份完成';
      toast('备份完成');
    } catch (err) { $('#backupResult').textContent = err.message; toast(err.message, true); }
  });

  $('#auditVerifyBtn').addEventListener('click', async () => {
    const out = $('#auditVerifyResult');
    out.textContent = '校验中…';
    try {
      const r = await api('/api/admin/audit-chain/verify');
      out.textContent = r.ok
        ? `校验通过：${r.count} 条记录，${r.anchors} 个锚点，末条 #${r.lastSeq}`
        : `校验失败：第 ${r.brokenAt} 条，${r.reason}`;
    } catch (err) {
      out.textContent = `校验失败：${err.message}`;
    }
  });

  $('#changePasswordForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/change-password', {
        method: 'POST',
        body: {
          oldPassword: $('#oldPassword').value,
          newPassword: $('#newPassword').value,
          confirmPassword: $('#confirmPassword').value,
        },
      });
      $('#oldPassword').value = '';
      $('#newPassword').value = '';
      $('#confirmPassword').value = '';
      showAlert('修改成功', '密码修改成功，后续请使用新密码登录。', 'success');
    } catch (err) {
      if (err.code === 'OLD_PASSWORD_WRONG') showAlert('旧密码错误', '旧密码不正确，请重新输入。', 'error');
      else showAlert('修改失败', err.message, 'error');
    }
  });
}

function renderSelectedFiles() {
  $('#caseFileList').innerHTML = state.selectedFiles.map((f) => `<div class="file-item"><span>${esc(f.name)}</span><span>${fmtSize(f.size)}</span></div>`).join('');
}

async function init() {
  bindEvents();
  try {
    const data = await api('/api/me');
    state.user = data.user;
    const settings = await api('/api/admin/settings').catch(() => null);
    state.settings = settings ? settings.settings : null;
    await loadCategories();
    if (state.user.mustChangePassword) showForcePassword();
    else {
      showApp();
      await refreshUpdateBadge();
    }
  } catch (_) {
    $('#loginView').hidden = false;
  }
}

init();
