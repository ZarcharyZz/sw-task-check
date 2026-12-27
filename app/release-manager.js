'use strict';
// 更新 / 发版缓冲机制
// - 新版本先暂存(stage)为 pending，不打断正在进行、已上传、已进入队列的任务
// - 缓冲闸门：无运行中大模型任务、无排队任务、无近期解析/上传活动时，才执行上线切换与受控重启
// - 支持 WorkBuddy 执行系统更新，或超级管理员朱正强手动上线
// - 每个版本记录「主要调整」与「问题解决」
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const RELEASES_FILE = path.join(DATA_DIR, 'releases.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const AUDIT_FILE = path.join(ROOT, 'logs', 'audit-chain.jsonl');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8');
}

function defaultDb() {
  return {
    currentVersion: 'V3.7',
    pending: null,            // { version, title, changes:[], fixes:[], source, stagedAt, stagedBy, note }
    pendingActivation: false, // 闸门放行后是否自动完成上线
    history: [],
  };
}
function load() {
  const db = readJson(RELEASES_FILE, null);
  if (db && Array.isArray(db.history)) return db;
  const seed = defaultDb();
  seed.history = [
    {
      version: 'V3.4', title: '超级管理员、复核闭环与队列调度',
      changes: [
        '新增超级管理员朱正强（zhuzhengqiang），权限全开',
        '审核三类任务创建时选择复核人，复核人侧新增「复核任务」标签，逐条确认问题并合并提交创建人',
        '待处理任务队列置顶/上升/下降/暂停；朱正强额外紧急停止与手工指定后续任务',
      ],
      fixes: ['全链路操作写入不可篡改哈希链审计日志'],
      activatedAt: '2026-12-27', activatedBy: 'WorkBuddy', source: 'workbuddy',
    },
    {
      version: 'V3.5', title: '翻译审核子领域、案号规则与双框上传',
      changes: [
        '翻译审核子领域由语义解读/专业词库自动选择并在确认框下拉可更改',
        '支持 HP+数字 我方案号与目标语种文档编号（如 HP202600702US）归入母案号；案号统一大写存入',
        '翻译审核拆分为源语种/目标语种两个上传框，解析后逐文件语种识别，不一致时弹框确认更换语种或重新上传',
      ],
      fixes: ['修复翻译审核资料因含申请文件结构被误判为不匹配而拦截的问题'],
      activatedAt: '2026-12-27', activatedBy: 'WorkBuddy', source: 'workbuddy',
    },
    {
      version: 'V3.7', title: '快速形式审查、进行中弹框与发版缓冲',
      changes: [
        '解析改为文件名/文件形式的确定性快速审查，不进入大模型串行队列、不做 OCR 与实质内容审核，秒级返回',
        '点击解析弹出不可关闭的进行中提示框，展示文件形式、语种与形式审查结论',
        '新增更新/发版缓冲机制：待上线版本暂存、闸门保护在途任务，支持 WorkBuddy 更新与朱正强手动上线',
      ],
      fixes: ['修复翻译审核解析因排队大模型与 OCR 导致 120 秒超时的问题'],
      activatedAt: new Date().toISOString(), activatedBy: 'WorkBuddy', source: 'workbuddy',
    },
  ];
  writeJson(RELEASES_FILE, seed);
  return seed;
}
function persist(db) { writeJson(RELEASES_FILE, db); }

function syncAppVersion(version) {
  try {
    const s = readJson(SETTINGS_FILE, {});
    s.appVersion = version;
    writeJson(SETTINGS_FILE, s);
  } catch (_) { /* ignore */ }
}

// 在途任务探测：由 server 注入当前队列状态
let inflightProvider = () => ({ running: false, queued: 0, parseRecentMs: 0 });
function setInflightProvider(fn) { if (typeof fn === 'function') inflightProvider = fn; }

function recentParseActivityMs(windowMs = 120000) {
  try {
    const lines = fs.readFileSync(AUDIT_FILE, 'utf8').split('\n');
    const cutoff = Date.now() - windowMs;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line || line.indexOf('parse_files') < 0) continue;
      const d = JSON.parse(line);
      const t = Date.parse(d.at || d.ts || '');
      if (!Number.isNaN(t) && t >= cutoff) return Math.round(Date.now() - t);
      if (t < cutoff) break;
    }
  } catch (_) { /* ignore */ }
  return 0;
}

function preflight() {
  const st = inflightProvider() || {};
  const parseRecentMs = recentParseActivityMs();
  const blockers = [];
  if (st.running) blockers.push('正在运行的大模型任务');
  if ((st.queued || 0) > 0) blockers.push(`队列中待处理任务 ${st.queued} 个`);
  if ((st.uploaded || 0) > 0) blockers.push(`已上传尚未完成任务 ${st.uploaded} 个`);
  if (parseRecentMs > 0) blockers.push(`最近 ${Math.round(parseRecentMs / 1000)} 秒内有文件上传/解析活动`);
  return {
    safe: blockers.length === 0,
    blockers,
    running: !!st.running,
    queued: st.queued || 0,
    uploaded: st.uploaded || 0,
    parseRecentMs,
  };
}

// 暂存新版本（不影响当前运行进程与在途任务）
function stage({ version, title, changes, fixes, note, source, stagedBy }) {
  const db = load();
  const clean = (arr) => (Array.isArray(arr) ? arr.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 30) : []);
  if (!version || !String(version).trim()) throw new Error('请填写版本号');
  db.pending = {
    version: String(version).trim().slice(0, 30),
    title: String(title || '').trim().slice(0, 120),
    changes: clean(changes),
    fixes: clean(fixes),
    note: String(note || '').trim().slice(0, 500),
    source: source || 'workbuddy',
    stagedAt: new Date().toISOString(),
    stagedBy: stagedBy || 'WorkBuddy',
  };
  db.pendingActivation = false;
  persist(db);
  return db.pending;
}

function cancelStage() {
  const db = load();
  db.pending = null;
  db.pendingActivation = false;
  persist(db);
  return db;
}

// 请求上线：闸门放行则立即切换并标记需重启；不放行则登记 pendingActivation 等待缓冲
function requestActivation({ actorName, source, force } = {}) {
  const db = load();
  if (!db.pending) throw new Error('当前没有待上线版本');
  const pf = preflight();
  if (!pf.safe && !force) {
    db.pendingActivation = true;
    persist(db);
    return { activated: false, buffered: true, preflight: pf, pending: db.pending,
      message: '检测到在途任务，已启用缓冲：新版本已暂存，待在途任务全部完成后自动上线，不影响当前任务。' };
  }
  const rel = db.pending;
  db.history.push({
    version: rel.version, title: rel.title, changes: rel.changes, fixes: rel.fixes,
    note: rel.note, source: source || rel.source || 'manual',
    activatedAt: new Date().toISOString(), activatedBy: actorName || '朱正强',
  });
  db.currentVersion = rel.version;
  db.pending = null;
  db.pendingActivation = false;
  persist(db);
  syncAppVersion(db.currentVersion);
  return { activated: true, buffered: false, preflight: pf, version: db.currentVersion, release: rel,
    restartRequired: true,
    message: '新版本已上线。正在安全重启服务以加载新代码，在途任务由启动恢复机制接管。' };
}

// 队列空闲时由 server 调用：若存在待激活版本且闸门放行，则完成上线并返回结果
function tryFlushPending({ actorName } = {}) {
  const db = load();
  if (!db.pending || !db.pendingActivation) return null;
  const pf = preflight();
  if (!pf.safe) return null;
  return requestActivation({ actorName: actorName || '系统缓冲闸门', source: 'buffer' });
}

function summary() {
  const db = load();
  return {
    currentVersion: db.currentVersion,
    pending: db.pending,
    pendingActivation: db.pendingActivation,
    preflight: preflight(),
    history: db.history.slice().reverse(),
  };
}

module.exports = {
  RELEASES_FILE, load, persist, defaultDb,
  setInflightProvider, preflight, recentParseActivityMs,
  stage, cancelStage, requestActivation, tryFlushPending, summary, syncAppVersion,
};
