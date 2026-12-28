'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawn, spawnSync } = require('child_process');
const notifier = require('./notifier');
const { createFolderWatcher } = require('./folder-watcher');

const APP_DIR = __dirname;
const ROOT_DIR = path.dirname(APP_DIR);
const DATA_DIR = path.join(ROOT_DIR, 'data');
const UPLOADS_DIR = path.join(ROOT_DIR, 'uploads');
const LOGS_DIR = path.join(ROOT_DIR, 'logs');
const SCRIPTS_DIR = path.join(ROOT_DIR, 'scripts');
const PUBLIC_DIR = path.join(APP_DIR, 'public');
const SECRET_FILE = path.join(DATA_DIR, '.session-secret');
const SECRETS_FILE = path.join(DATA_DIR, 'secrets.json');
const AUDIT_KEY_FILE = path.join(DATA_DIR, '.audit-hmac-key');
const AUDIT_CHAIN_FILE = path.join(LOGS_DIR, 'audit-chain.jsonl');
const AUDIT_ANCHOR_FILE = path.join(LOGS_DIR, 'audit-anchors.jsonl');
const AUDIT_GENESIS = '0000000000000000000000000000000000000000000000000000000000000000';

const PORT = Number(process.env.SW_PORT || 8088);
const reviewRules = require('./review-rules');
const workflowRules = require('./workflow-rules');
const modelProfiles = require('./model-profiles');
const caseLibraryCore = require('./case-library');
const taskLineage = require('./task-lineage');
const taskRecovery = require('./task-recovery');
const reviewRoster = require('./review-roster');
const reviewTasks = require('./review-tasks');
const techGlossary = require('./tech-glossary');
const languageDetect = require('./language-detect');
const releaseManager = require('./release-manager');
const knowledgeBase = require('./knowledge-base');
const updateChecker = require('./update-checker');
const PYTHON_BIN = process.env.PYTHON_BIN || 'python';

// 模型标签：仅取模型名与参数量级（例如 qwen3.5:27b-q4_K_M -> 27B，qwen3:14b -> 14B）
function modelTag(name) {
  const m = String(name || '');
  const b = m.match(/(\d+(?:\.\d+)?)\s*b\b/i);
  return b ? `${b[1].toUpperCase()}B` : (m.split(':').pop() || m || 'LOCAL');
}
const CN_ORDINAL = ['', '第一次', '第二次', '第三次', '第四次', '第五次', '第六次', '第七次', '第八次', '第九次', '第十次'];
function roundLabel(n) { return CN_ORDINAL[n] || `第${n}次`; }
function stampNow() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// 生成审核报告 Word 文件，返回 {name, size, path}
function generateReviewDocx(caseNo, round, analysisModel, payload) {
  return new Promise((resolve) => {
    const resultsDir = path.join(UPLOADS_DIR, payload.caseId, 'results');
    fs.mkdirSync(resultsDir, { recursive: true });
    // 延续命名：重复/进一步任务按任务族序号（前一次+1）命名；否则沿用审核轮次
    const label = taskLineage.seqLabel(payload.outputSeq || round);
    const name = `${safeFileName(caseNo || 'CASE')}_${modelTag(analysisModel)}_${label}审核_${stampNow()}.docx`;
    const outPath = path.join(resultsDir, name);
    const tmpDir = path.join(UPLOADS_DIR, '.parse-tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const payloadPath = path.join(tmpDir, `${uid('rep')}.json`);
    fs.writeFileSync(payloadPath, JSON.stringify(payload, null, 2), 'utf8');
    const py = spawn(PYTHON_BIN, [path.join(APP_DIR, 'make_review_docx.py'), payloadPath, outPath], {
      cwd: APP_DIR, windowsHide: true,
    });
    let stderr = '';
    py.stderr.on('data', (c) => { stderr += c.toString(); });
    py.on('close', (code) => {
      try { fs.unlinkSync(payloadPath); } catch (_) { /* ignore */ }
      if (code === 0 && fs.existsSync(outPath)) {
        resolve({ name, size: fs.statSync(outPath).size, path: outPath });
      } else {
        log('ERROR', `make_review_docx failed (code ${code}): ${stderr.slice(0, 300)}`);
        resolve(null);
      }
    });
    py.on('error', (err) => { log('ERROR', `make_review_docx error: ${err.message}`); resolve(null); });
  });
}
const HOST = process.env.SW_HOST || '0.0.0.0';
const INITIAL_PASSWORD = 'Shewai!123';
const MAX_BODY = 120 * 1024 * 1024;

for (const dir of [DATA_DIR, UPLOADS_DIR, LOGS_DIR, SCRIPTS_DIR, PUBLIC_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

const FILES = {
  users: path.join(DATA_DIR, 'users.json'),
  registrations: path.join(DATA_DIR, 'registrations.json'),
  resets: path.join(DATA_DIR, 'reset-requests.json'),
  cases: path.join(DATA_DIR, 'cases.json'),
  tasks: path.join(DATA_DIR, 'tasks.json'),
  reviews: path.join(DATA_DIR, 'reviews.json'),
  notifications: path.join(DATA_DIR, 'notifications.json'),
  audit: path.join(DATA_DIR, 'audit.json'),
  sessions: path.join(DATA_DIR, 'sessions.json'),
  settings: path.join(DATA_DIR, 'settings.json'),
  graphTranslations: path.join(DATA_DIR, 'graph-translations.json'),
  caseLibrary: path.join(DATA_DIR, 'case-library.json'),
  reviewTasks: path.join(DATA_DIR, 'review-tasks.json'),
};

const ROLES = {
  user: '普通用户',
  auditor: '审核员',
  verifier: '复核校验员',
  super_admin: '超级管理员',
};

const SEED_USERS = [
  ['程钢', 'chenggang', ['涉外市场部', '涉外代理一处'], '涉外部经理/兼涉外市场部经理'],
  ['罗丹称', 'luodancheng', ['涉外市场部', '涉外商标部'], '涉外商标部经理兼涉外市场部副经理'],
  ['李光平', 'liguangping', ['涉外市场部'], '涉外专利代理人助理'],
  ['刘璐辰', 'liuluchen', ['涉外市场部'], '涉外秘书'],
  ['李斯锐', 'lisirui', ['涉外市场部'], '二组组长'],
  ['白桦', 'baihua', ['涉外市场部', '涉外商标部'], '涉外商标代理人'],
  ['孟楠', 'mengnan', ['涉外市场部'], '涉外秘书'],
  ['赵思思', 'zhaosisi', ['涉外市场部'], '涉外秘书'],
  ['赵铄华', 'zhaoshuohua', ['涉外市场部'], '涉外秘书'],
  ['李诗语', 'lishiyu', ['涉外市场部'], '涉外秘书'],
  ['卜劲鸿', 'bujinhong', ['涉外代理一处'], '涉外专利代理人'],
  ['郭欣悦', 'guoxinyue', ['涉外代理一处'], '涉外专利代理人'],
  ['王佳莹', 'wangjiaying', ['涉外代理一处'], '涉外专利代理人助理'],
  ['梁悦', 'liangyue', ['涉外代理一处'], '涉外专利代理人'],
  ['赵家俊', 'zhaojiajun', ['涉外代理一处'], '涉外代理一处处长'],
  ['赵喜梅', 'zhaoximei', ['涉外代理一处'], '涉外专利代理人'],
  ['李佳伟', 'lijiawei', ['涉外代理一处'], '涉外专利代理人助理'],
  ['秦杰', 'qinjie', ['涉外代理二处'], '涉外部副经理/兼涉外代理部经理'],
  ['周锐', 'zhourui', ['涉外代理二处'], '涉外专利代理人'],
  ['袁立美', 'yuanlimei', ['涉外代理二处'], '涉外专利代理人'],
  ['高紫丹', 'gaozidan', ['涉外代理二处'], '涉外代理二处处长'],
  ['邹琴琴', 'zouqinqin', ['涉外代理二处'], '涉外专利代理人'],
  ['李品京', 'lipinjing', ['涉外代理二处'], '涉外专利代理人'],
  ['范悦', 'fanyue', ['涉外代理二处'], '涉外专利代理人助理'],
  ['李鹤辰', 'lihechen', ['涉外代理二处'], '涉外专利代理人助理'],
  ['李飞', 'lifei', ['涉外代理秘书处'], '涉外秘书'],
  ['周雨馨', 'zhouyuxin', ['涉外代理秘书处'], '涉外秘书'],
  ['叶倩倩', 'yeqianqian', ['涉外代理秘书处'], '涉外秘书'],
  ['王歆彤', 'wangxintong', ['涉外代理秘书处'], '涉外秘书'],
  ['何爽', 'heshuang', ['涉外商标部'], '涉外商标代理人'],
  ['齐娇娇', 'qijiaojiao', ['涉外商标部'], '涉外商标代理人'],
  ['王思', 'wangsi', ['涉外商标部'], '涉外商标代理人'],
  ['李敏琪', 'liminqi', ['涉外商标部'], '涉外商标代理人助理'],
  ['陈金青', 'chenjinqing', ['涉外商标部'], '涉外商标代理人'],
];

const SEED_TEST_USERS = [
  ['test1', '测试用户一', ['系统测试'], '普通用户测试账号', 'user', []],
  ['test2', '测试审核员', ['系统测试'], '审核员测试账号', 'auditor', ['申请文件审核', '翻译审核', '通知书答复审核', '其他']],
  ['test3', '测试复核员', ['系统测试'], '复核校验员测试账号', 'verifier', []],
  ['zhuzhengqiang', '朱正强', ['系统管理'], '超级管理员（全部操作权限）', 'super_admin', ['申请文件审核', '翻译审核', '通知书答复审核', '其他']],
];

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const text = fs.readFileSync(file, 'utf8');
    return text.trim() ? JSON.parse(text) : fallback;
  } catch (err) {
    log('ERROR', `Failed to read ${path.basename(file)}: ${err.message}`);
    return fallback;
  }
}

function saveJson(file, value) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function log(level, message) {
  const line = `[${new Date().toISOString()}] ${level} ${message}\n`;
  process.stdout.write(line);
  try {
    fs.appendFileSync(path.join(LOGS_DIR, `app-${new Date().toISOString().slice(0, 10)}.log`), line);
  } catch (_) { /* ignore log failures */ }
}

function uid(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, hash) {
  try {
    const candidate = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(hash, 'hex');
    return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
  } catch (_) {
    return false;
  }
}

function defaultSettings() {
  return {
    systemName: '涉外任务递交前校验管理系统',
    categories: ['申请文件审核', '翻译审核', '通知书答复审核', '其他'],
    localModel: 'qwen3:14b',
    parseModel: 'qwen3.5:9b',
    primaryAnalysisModel: 'qwen3:14b',
    crossCheckModel: 'qwen2.5:14b',
    arbiterModel: 'gemma4:12b',
    triageModel: 'qwen3.5:4b',
    maxInputChars: 1600,
    crossCheckMode: 'focused',
    maxOutputTokens: 900,
    onlineArbiterEnabled: false,
    ocrMaxImages: 4,
    ollamaBase: 'http://127.0.0.1:11434',
    // 局域网展示地址：仅用于前端展示，后端调用仍走 ollamaBase(127.0.0.1)
    lanAddress: '192.168.80.221',
    deepseekBase: 'https://api.deepseek.com/v1',
    deepseekModel: 'deepseek-chat',
    deepseekVisionModel: 'deepseek-chat',
    deepseekConfigured: false,
    ocrEnabled: true,
    ocrModel: 'qwen3.5:9b',
    ocrMaxPages: 20,
    autoReviewEnabled: true,
    reminderDays: [14, 7, 5, 3, 1],
    samplingRates: { '14d': 0.3, '7d': 0.2, '5d': 0.2, '3d': 0.15, '1d': 0.15 },
    rulesVersion: '0.3.0',
    ruleTier: 'auto',
    accuracyFirst: true,
    appVersion: 'V3.6',
    folderIntake: {
      enabled: false,
      root: '',
      pollMs: 120000,
      order: 'deadline',
      maxPerTick: 3,
      quietMs: 3000,
      maxFiles: 20,
    },
    notification: {
      enabled: false,
      channels: [],
      events: ['completed', 'failed', 'rejected'],
      includeResultPath: true,
      dingtalk: { enabled: true },
      email: { enabled: true, host: '', port: 465, secure: true, user: '', from: '', to: [], starttls: true, timeout: 15000 },
    },
  };
}

function initDb() {
  let users = readJson(FILES.users, null);
  let usersChanged = false;
  if (!users) {
    usersChanged = true;
    const now = new Date().toISOString();
    const seeded = SEED_USERS.map(([name, username, departments, title], index) => {
      const pw = hashPassword(INITIAL_PASSWORD);
      return {
        id: `u_${String(index + 1).padStart(3, '0')}`,
        username,
        name,
        departments,
        title,
        phone: '',
        email: '',
        role: 'user',
        qualifications: [],
        status: 'active',
        salt: pw.salt,
        passwordHash: pw.hash,
        mustChangePassword: true,
        createdAt: now,
        lastLoginAt: null,
        source: 'initial-list',
      };
    });
    const adminPw = hashPassword(INITIAL_PASSWORD);
    seeded.push({
      id: 'u_sysadmin',
      username: 'sysadmin',
      name: '系统临时管理员',
      departments: ['系统管理'],
      title: '临时超级管理员（指定正式管理员后可停用）',
      phone: '',
      email: '',
      role: 'super_admin',
      qualifications: [],
      status: 'active',
      salt: adminPw.salt,
      passwordHash: adminPw.hash,
      mustChangePassword: true,
      createdAt: now,
      lastLoginAt: null,
      source: 'bootstrap',
    });
    users = seeded;
  }

  for (const [username, name, departments, title, role, qualifications] of SEED_TEST_USERS) {
    if (users.some((u) => String(u.username || '').toLowerCase() === username)) continue;
    const pw = hashPassword(INITIAL_PASSWORD);
    users.push({
      id: uid('u'),
      username,
      name,
      departments,
      title,
      phone: '',
      email: '',
      role,
      qualifications,
      status: 'active',
      salt: pw.salt,
      passwordHash: pw.hash,
      mustChangePassword: true,
      createdAt: new Date().toISOString(),
      lastLoginAt: null,
      source: 'seed-test',
    });
    usersChanged = true;
  }
  if (usersChanged) saveJson(FILES.users, users);

  if (!fs.existsSync(AUDIT_KEY_FILE)) {
    fs.writeFileSync(AUDIT_KEY_FILE, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  }

  if (!fs.existsSync(FILES.settings)) saveJson(FILES.settings, defaultSettings());
  for (const [file, fallback] of [
    [FILES.registrations, []], [FILES.resets, []], [FILES.cases, []], [FILES.tasks, []],
    [FILES.reviews, []], [FILES.notifications, []], [FILES.audit, []], [FILES.sessions, []],
    [FILES.graphTranslations, []], [FILES.caseLibrary, []], [FILES.reviewTasks, []],
  ]) {
    if (!fs.existsSync(file)) saveJson(file, fallback);
  }
  if (!fs.existsSync(SECRET_FILE)) {
    fs.writeFileSync(SECRET_FILE, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  }
  if (!fs.existsSync(SECRETS_FILE)) saveJson(SECRETS_FILE, { deepseekApiKey: '' });
}

initDb();

const db = {
  users: readJson(FILES.users, []),
  registrations: readJson(FILES.registrations, []),
  resets: readJson(FILES.resets, []),
  cases: readJson(FILES.cases, []),
  tasks: readJson(FILES.tasks, []),
  reviews: readJson(FILES.reviews, []),
  notifications: readJson(FILES.notifications, []),
  audit: readJson(FILES.audit, []),
  sessions: readJson(FILES.sessions, []),
  settings: Object.assign(defaultSettings(), readJson(FILES.settings, {})),
  graphTranslations: readJson(FILES.graphTranslations, []),
  caseLibrary: readJson(FILES.caseLibrary, []),
  reviewTasks: readJson(FILES.reviewTasks, []),
};
const sessionSecret = fs.readFileSync(SECRET_FILE, 'utf8').trim();
const auditKey = Buffer.from(fs.readFileSync(AUDIT_KEY_FILE, 'utf8').trim(), 'hex');
const graphTranslation = require('./graph-translation').createGraphTranslationService({
  getDb: () => db,
  persist: () => persist('graphTranslations'),
  uid,
  addAudit,
  log,
  enqueue: (job) => insertModelJob(job),
  pythonBin: PYTHON_BIN,
  appDir: APP_DIR,
  uploadsDir: UPLOADS_DIR,
});

function persist(key) {
  saveJson(FILES[key], db[key]);
}

function persistAll() {
  Object.keys(FILES).forEach((key) => {
    if (key === 'settings') saveJson(FILES.settings, db.settings);
    else persist(key);
  });
}

// ---- Shared-folder intake + external notifications ----
let folderWatcher = null;

function externalNotify(event, payload) {
  try {
    const secrets = readJson(SECRETS_FILE, {});
    return notifier.notify(db.settings, secrets, event, payload, log);
  } catch (err) {
    log('WARN', `通知适配层异常: ${err.message}`);
    return { ok: false, results: [] };
  }
}

function createFolderCaseAndTask(job, files) {
  const category = db.settings.categories.includes(job.category) ? job.category : '其他';
  const now = new Date();
  const caseId = uid('case');
  const datePart = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  const caseNo = job.caseNo || `SW-${datePart}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  const caseDir = path.join(UPLOADS_DIR, caseId);
  fs.mkdirSync(caseDir, { recursive: true });
  const storedFiles = [];
  for (const f of files) {
    const name = safeFileName(f.name);
    const dest = path.join(caseDir, name);
    fs.copyFileSync(f.path, dest);
    storedFiles.push({ id: uid('f'), name, size: fs.statSync(dest).size, storedPath: dest });
  }
  const fields = {
    caseNo,
    title: job.title || `${job.category || category}｜${job.jobId}`,
    applicant: job.manifest?.applicant || '',
    agent: job.manifest?.agent || '',
    submitter: job.submitter || '',
    submitterEmail: job.submitterEmail || '',
    source: 'folder',
    folderJobId: job.jobId,
  };
  const deadlines = { customer: job.deadline || null, internal: null, official: null };
  const ownerName = `共享文件夹｜${job.submitter || '匿名'}`;
  const assignee = assignReviewer(category);
  const history = taskLineage.buildHistory(db.tasks, db.cases, db.graphTranslations);
  const lineage = taskLineage.classify({
    caseNo, category, agent: fields.agent || assignee?.name || ownerName,
    applicant: fields.applicant || '', title: fields.title || '',
    fileNames: storedFiles.map((f) => f.name),
    fileFingerprint: taskLineage.fileFingerprint(storedFiles),
  }, history);
  const caseObj = {
    id: caseId, caseNo, lineage, ownerId: 'u_sysadmin', ownerName, category, fields, deadlines,
    remark: job.remark || '',
    files: storedFiles.map(({ id, name, size }) => ({ id, name, size })),
    status: 'active', createdAt: now.toISOString(),
    timeline: [{ id: uid('e'), at: now.toISOString(), actorId: 'folder', actorName: '共享文件夹投递', action: '创建工作事项', detail: `分类：${category}；案号：${caseNo}；提交人：${job.submitter || '匿名'}` }],
  };
  db.cases.push(caseObj);

  const taskId = uid('task');
  const task = {
    id: taskId, caseId, caseNo, lineage,
    title: `${category}｜${fields.title || caseNo}`,
    category, ownerId: 'u_sysadmin', ownerName,
    assigneeId: assignee ? assignee.id : null,
    assigneeName: assignee ? assignee.name : '',
    status: assignee ? 'assigned' : 'unassigned',
    customerDeadline: deadlines.customer, internalDeadline: null, officialDeadline: null,
    sourceFiles: storedFiles,
    autoStatus: db.settings.autoReviewEnabled ? 'queued' : 'disabled',
    manualStatus: 'pending', manualPlatform: '', finalResult: '',
    source: 'folder', folderJobId: job.jobId, submitter: job.submitter || '',
    timeline: [{ id: uid('e'), at: now.toISOString(), actorId: 'folder', actorName: '共享文件夹投递', action: '创建任务', detail: '由共享文件夹投递自动生成' }],
    createdAt: now.toISOString(),
  };
  if (assignee) {
    task.timeline.push({ id: uid('e'), at: now.toISOString(), actorId: 'system', actorName: '系统', action: '分配审核员', detail: `已分配给 ${assignee.name}` });
    addNotification([assignee.id], '新任务待处理', `新任务「${task.title}」已分配给你`, taskId);
  } else {
    addNotification(db.users.filter((u) => u.role === 'super_admin').map((u) => u.id), '任务待分配', `任务「${task.title}」暂无具备资格的审核员`, taskId);
  }
  db.tasks.push(task);
  persist('cases');
  persist('tasks');
  addAudit({ id: 'folder', name: ownerName, role: 'system' }, 'folder_intake', { caseId, taskId, caseNo, category, jobId: job.jobId });
  runReminders();
  return { taskId, caseNo };
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    departments: user.departments || [],
    title: user.title || '',
    phone: user.phone || '',
    email: user.email || '',
    role: user.role,
    roleLabel: ROLES[user.role] || user.role,
    qualifications: user.qualifications || [],
    status: user.status,
    mustChangePassword: !!user.mustChangePassword,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt,
  };
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function auditMac(prefix, core) {
  return crypto.createHmac('sha256', auditKey).update(`${prefix}\n${stableStringify(core)}`).digest('hex');
}

function appendLineSync(file, line) {
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, `${line}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

let auditSeq = 0;
let auditPrevHash = AUDIT_GENESIS;
function loadAuditHead() {
  try {
    if (!fs.existsSync(AUDIT_CHAIN_FILE)) return;
    const lines = fs.readFileSync(AUDIT_CHAIN_FILE, 'utf8').split(/\r?\n/).filter(Boolean);
    if (!lines.length) return;
    const last = JSON.parse(lines[lines.length - 1]);
    if (Number.isInteger(last.seq) && typeof last.hash === 'string') {
      auditSeq = last.seq;
      auditPrevHash = last.hash;
    }
  } catch (err) {
    log('ERROR', `Load audit chain head failed: ${err.message}`);
  }
}
loadAuditHead();

function appendAuditChain(entry) {
  const core = Object.assign({ seq: ++auditSeq, at: new Date().toISOString() }, entry);
  const hash = auditMac('record', core);
  const record = Object.assign({}, core, { prev: auditPrevHash, hash });
  appendLineSync(AUDIT_CHAIN_FILE, JSON.stringify(record));
  auditPrevHash = hash;
  if (record.seq % 100 === 0) {
    const anchor = { seq: record.seq, at: record.at, hash: record.hash };
    appendLineSync(AUDIT_ANCHOR_FILE, JSON.stringify(Object.assign({}, anchor, { mac: auditMac('anchor', anchor) })));
  }
  return record;
}

function sanitizeDetail(detail) {
  if (!detail || typeof detail !== 'object') return {};
  const out = {};
  for (const [key, value] of Object.entries(detail)) {
    if (/pass|secret|token|key|cookie|authoriz|dataurl/i.test(key)) {
      out[key] = '[已脱敏]';
      continue;
    }
    if (typeof value === 'string') out[key] = value.slice(0, 500);
    else if (typeof value === 'number' || typeof value === 'boolean' || value === null) out[key] = value;
    else if (Array.isArray(value)) out[key] = value.slice(0, 20).map((v) => (typeof v === 'string' ? v.slice(0, 200) : v));
    else if (typeof value === 'object') out[key] = '[对象]';
  }
  return out;
}

function verifyAuditChain() {
  let lines = [];
  try { lines = fs.readFileSync(AUDIT_CHAIN_FILE, 'utf8').split(/\r?\n/).filter(Boolean); } catch (_) { /* empty */ }
  let prev = AUDIT_GENESIS;
  let expectedSeq = 1;
  const records = [];
  for (let i = 0; i < lines.length; i++) {
    let rec;
    try { rec = JSON.parse(lines[i]); } catch (_) {
      return { ok: false, count: i, brokenAt: i + 1, reason: '日志记录 JSON 解析失败' };
    }
    const { prev: storedPrev, hash: storedHash, ...core } = rec;
    if (storedPrev !== prev || core.seq !== expectedSeq) {
      return { ok: false, count: i, brokenAt: i + 1, reason: '序号或前序哈希不一致' };
    }
    if (auditMac('record', core) !== storedHash) {
      return { ok: false, count: i, brokenAt: i + 1, reason: '哈希校验失败，记录可能被修改' };
    }
    records.push(rec);
    prev = storedHash;
    expectedSeq += 1;
  }
  let anchorLines = [];
  try { anchorLines = fs.readFileSync(AUDIT_ANCHOR_FILE, 'utf8').split(/\r?\n/).filter(Boolean); } catch (_) { /* empty */ }
  const chainBySeq = new Map(records.map((r) => [r.seq, r]));
  for (let i = 0; i < anchorLines.length; i++) {
    let anchor;
    try { anchor = JSON.parse(anchorLines[i]); } catch (_) {
      return { ok: false, count: records.length, brokenAt: i + 1, reason: '锚点 JSON 解析失败' };
    }
    const core = { seq: anchor.seq, at: anchor.at, hash: anchor.hash };
    if (auditMac('anchor', core) !== anchor.mac) {
      return { ok: false, count: records.length, brokenAt: i + 1, reason: '锚点校验失败' };
    }
    const rec = chainBySeq.get(anchor.seq);
    if (!rec || rec.hash !== anchor.hash) {
      return { ok: false, count: records.length, brokenAt: anchor.seq, reason: '日志链与锚点不一致' };
    }
  }
  return { ok: true, count: records.length, lastSeq: expectedSeq - 1, lastHash: prev, anchors: anchorLines.length };
}

function addAudit(user, action, detail) {
  const at = new Date().toISOString();
  const safeDetail = sanitizeDetail(detail);
  db.audit.push({
    id: uid('a'),
    at,
    actorId: user ? user.id : null,
    actorName: user ? user.name : 'system',
    action,
    detail: safeDetail,
  });
  if (db.audit.length > 5000) db.audit.splice(0, db.audit.length - 5000);
  persist('audit');
  appendAuditChain({
    type: 'operation',
    actorId: user ? user.id : null,
    actorName: user ? user.name : 'system',
    role: user ? user.role : null,
    action,
    detail: safeDetail,
  });
}

function addNotification(userIds, title, message, taskId, key) {
  for (const userId of new Set(userIds.filter(Boolean))) {
    const exists = key && db.notifications.some((n) => n.userId === userId && n.key === key);
    if (exists) continue;
    db.notifications.push({
      id: uid('n'),
      userId,
      title,
      message,
      taskId: taskId || null,
      key: key || null,
      read: false,
      createdAt: new Date().toISOString(),
    });
  }
  persist('notifications');
}

function parseCookies(req) {
  const raw = req.headers.cookie || '';
  const out = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function signToken(token) {
  return crypto.createHmac('sha256', sessionSecret).update(token).digest('hex');
}

function getSessionUser(req) {
  const cookies = parseCookies(req);
  const raw = cookies.swsid || '';
  const [token, sig] = raw.split('.');
  if (!token || !sig) return null;
  const expected = signToken(token);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  const session = db.sessions.find((s) => s.token === token && s.expiresAt > Date.now());
  if (!session) return null;
  const user = db.users.find((u) => u.id === session.userId && u.status === 'active');
  return user || null;
}

function requireAuth(req, res, options = {}) {
  const user = getSessionUser(req);
  if (!user) {
    sendJson(res, 401, { error: '未登录或登录已过期', code: 'LOGIN_REQUIRED' });
    return null;
  }
  if (user.mustChangePassword && !options.allowPasswordChange) {
    sendJson(res, 403, { error: '首次登录请先修改密码', code: 'MUST_CHANGE_PASSWORD' });
    return null;
  }
  if (options.roles && !options.roles.includes(user.role)) {
    sendJson(res, 403, { error: '当前角色无权执行此操作' });
    return null;
  }
  return user;
}

function sendJson(res, status, obj, headers = {}) {
  if (res.headersSent) return;
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  }, headers));
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch (_) {
        reject(new Error('请求格式错误'));
      }
    });
    req.on('error', reject);
  });
}

function safeFileName(name) {
  return path.basename(String(name || 'file')).replace(/[\\/:*?"<>|]/g, '_').slice(0, 180);
}

function ensureInsideDir(base, target) {
  const rel = path.relative(base, target);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function deadlineOf(task) {
  const candidates = [task.internalDeadline, task.customerDeadline, task.officialDeadline]
    .filter(Boolean)
    .map((v) => new Date(v).getTime())
    .filter((v) => Number.isFinite(v));
  return candidates.length ? Math.min(...candidates) : null;
}

function daysLeft(task) {
  const d = deadlineOf(task);
  return d == null ? null : Math.ceil((d - Date.now()) / 86400000);
}

function isTerminal(task) {
  return ['completed', 'cancelled', 'archived'].includes(task.status);
}

// 本机可运行的审核模型白名单。27B(17.5GB) 在 6GB 显存下走 CPU 回退，长文本推理需 4~6 分钟，
// 曾因 Node fetch 默认 headersTimeout=300s 被误判 fetch failed；ollamaGenerate 改用 http.request
// 后已无 300s 限制，27B 可稳定运行，故重新纳入可选池（执行层仍做兜底校验）。
const VRAM_SAFE_MODELS = new Set(['qwen3:14b', 'qwen2.5:14b', 'gemma4:12b', 'qwen3.5:9b', 'qwen3.5:27b-q4_K_M']);

// Estimate local-model duration from file size/count and whether OCR/vision is needed.
// Used to warn users when a task will keep the (strictly serial) queue busy for a long time.
function estimateTaskMinutes(task) {
  const files = task.sourceFiles || [];
  const bytes = files.reduce((sum, f) => sum + (f.size || 0), 0);
  const mb = bytes / (1024 * 1024);
  const hasVision = files.some((f) => /\.(png|jpe?g|bmp|tiff?|webp|pdf|docx?)$/i.test(f.name || ''));
  const model = String(task.analysisModel || db.settings.primaryAnalysisModel || db.settings.localModel || '').toLowerCase();
  const heavy = model.includes('27b');
  const medium = model.includes('14b') || model.includes('12b');
  // Base inference + size-driven extraction/OCR, scaled by model size.
  let minutes = 2 + files.length * 1.5 + mb * (hasVision ? 8 : 2);
  if (db.settings.ocrEnabled && hasVision) minutes += files.length * 4;
  if (heavy) minutes *= 4;
  else if (medium) minutes *= 2;
  else if (model.includes('4b')) minutes *= 0.6;
  return Math.max(1, Math.min(480, Math.round(minutes)));
}

// Real completion percent of a task's processing pipeline (auto review + manual + review).
// The automatic stage advances continuously from 30% to 55% using elapsed time vs estimate,
// so a running task is never shown as a full bar before it is actually finished.
// 重新执行前统一清理上一次执行遗留的状态字段，避免进度/状态停留在旧值
function resetForRerun(task) {
  task.status = 'queued';
  task.autoStatus = 'queued';
  task.autoError = null;
  task.autoStartedAt = null;
  task.autoFinishedAt = null;
  task.manualStatus = 'pending';
  // 以本次排队时间为"停滞"判断基准，避免用 createdAt 导致刚重试就被判定超时
  task.lastQueuedAt = new Date().toISOString();
  for (const key of [
    'autoReview', 'reviewVerdict', 'reviewNotes', 'reviewedAt', 'reviewedBy',
    'paused', 'pausedAt', 'pausedBy', 'pausedByName', 'pauseRequested',
    'cancelRequested', 'cancelledAt', 'cancelledBy', 'cancelledByName',
  ]) {
    delete task[key];
  }
  clearCheckpointPayload(task.id);
  task.checkpoints = { stage: 'created', queuedAt: new Date().toISOString(), autoRecoverCount: task.checkpoints?.autoRecoverCount || 0 };
}

function taskProgressPercent(task) {
  if (task.status === 'completed') return 100;
  if (task.status === 'cancelled') return 0;
  if (task.paused) {
    // 暂停时保留当前阶段进度，但不继续增长
    const base = task.autoStatus === 'completed' || task.autoReview ? 55 : (task.autoStatus === 'running' ? 40 : 10);
    return base;
  }
  const estimateMinutes = estimateTaskMinutes(task);
  const estimateMs = Math.max(1, estimateMinutes) * 60 * 1000;
  const queued = db.tasks.filter((t) => t.autoStatus === 'queued' && !isTerminal(t));
  const queueAhead = Math.max(0, queued.findIndex((t) => t.id === task.id));
  let pct = 0;
  if (task.autoStatus === 'queued') {
    pct = queueAhead === 0 ? 10 : Math.min(15, 10 + queueAhead);
  } else if (task.autoStatus === 'running') {
    const started = Date.parse(task.autoStartedAt);
    const elapsed = Number.isFinite(started) ? Math.max(0, Date.now() - started) : 0;
    pct = 30 + Math.round(25 * Math.min(1, elapsed / estimateMs));
  } else if (task.autoStatus === 'completed' || task.autoReview) {
    pct = 55;
  } else if (task.autoStatus === 'failed' || task.autoError) {
    pct = 30;
  }
  if (task.manualStatus === 'in_progress') pct = Math.max(pct, 70);
  if (['submitted', 'skipped'].includes(task.manualStatus)) pct = Math.max(pct, 80);
  if (task.reviewVerdict) pct = 95;
  return Math.min(99, Math.max(0, pct));
}

function taskProgressInfo(task) {
  const FOUR_HOURS = 4 * 60 * 60 * 1000;
  const now = Date.now();
  const completed = task.status === 'completed'
    || (task.autoStatus === 'completed' && ['submitted', 'skipped'].includes(task.manualStatus));
  const durations = db.tasks
    .filter((t) => t.autoStartedAt && (t.autoFinishedAt || t.autoReview?.completedAt))
    .map((t) => Math.max(0, Date.parse(t.autoFinishedAt || t.autoReview.completedAt) - Date.parse(t.autoStartedAt)))
    .filter((ms) => Number.isFinite(ms) && ms > 0);
  const avgMs = durations.length
    ? Math.round(durations.reduce((sum, ms) => sum + ms, 0) / durations.length)
    : 5 * 60 * 1000;
  const estimateMinutes = estimateTaskMinutes(task);
  const estimateMs = Math.max(avgMs, estimateMinutes * 60 * 1000);
  const queued = db.tasks
    .filter((t) => t.autoStatus === 'queued' && !isTerminal(t))
    .sort((a, b) => (deadlineOf(a) || Infinity) - (deadlineOf(b) || Infinity));
  const idx = queued.findIndex((t) => t.id === task.id);
  const queueAhead = idx >= 0 ? idx : queued.length;
  const startedAt = task.autoStartedAt ? Date.parse(task.autoStartedAt) : null;
  const elapsed = startedAt ? now - startedAt : 0;
  // 用最近一次排队/开始时间判断停滞，而非创建时间；否则 retry 后会因旧 createdAt 立即误判为"超时"
  const queuedAt = Date.parse(task.lastQueuedAt || task.autoStartedAt || task.createdAt) || now;
  const interrupted = task.autoStatus === 'failed' || !!task.autoError
    || (task.autoStatus === 'running' && elapsed > FOUR_HOURS);
  const stale = !completed && now - queuedAt > FOUR_HOURS && ['queued', 'running', 'failed'].includes(task.autoStatus);
  let state = 'waiting';
  let label = '等待处理';
  let estimatedCompletionAt = null;
  let minutesLeft = null;
  if (completed) {
    state = 'completed';
    label = '完成并交付结果';
  } else if (interrupted || stale) {
    state = 'retry';
    label = interrupted ? '执行已中断，可重新执行' : '超过 4 小时未完成，可重新执行';
  } else if (task.autoStatus === 'running') {
    state = 'running';
    const eta = (startedAt || now) + estimateMs;
    estimatedCompletionAt = new Date(eta).toISOString();
    minutesLeft = Math.max(1, Math.round((eta - now) / 60000));
    label = `进行中，预计约 ${minutesLeft} 分钟完成`;
  } else if (task.autoStatus === 'queued') {
    state = 'queued';
    const aheadMs = queued.slice(0, Math.max(0, idx)).reduce((sum, t) => sum + Math.max(avgMs, estimateTaskMinutes(t) * 60 * 1000), 0);
    const eta = now + aheadMs + estimateMs;
    estimatedCompletionAt = new Date(eta).toISOString();
    minutesLeft = Math.max(1, Math.round((eta - now) / 60000));
    label = queueAhead < 2
      ? `很快（队列中，前面 ${queueAhead} 个任务）`
      : `队列中（${queued.length} 个任务排队中）`;
  } else if (task.autoStatus === 'disabled') {
    state = 'waiting_manual';
    label = '等待人工校验';
  } else if (task.autoStatus === 'completed' && !['submitted', 'skipped'].includes(task.manualStatus)) {
    state = 'waiting_manual';
    label = '自动校验完成，等待人工校验';
  } else if (task.autoStatus === 'completed') {
    state = 'completed';
    label = '完成并交付结果';
  } else if (task.paused) {
    state = 'paused';
    label = '已暂停';
  } else if (task.status === 'cancelled') {
    state = 'cancelled';
    label = '已终止';
  }
  return {
    state,
    label,
    estimatedCompletionAt,
    minutesLeft,
    queueAhead,
    queueLength: queued.length,
    retryAvailable: !completed && (interrupted || stale),
    completed,
    avgMs,
    percent: taskProgressPercent(task),
    estimatedMinutes: estimateMinutes,
    longRunning: estimateMinutes >= 30,
  };
}

function caseProgressInfo(caseId) {
  const tasks = db.tasks.filter((t) => t.caseId === caseId);
  if (!tasks.length) {
    return { state: 'none', label: '暂无任务', completed: 0, total: 0, retryable: 0, estimatedCompletionAt: null, queueLength: 0 };
  }
  const infos = tasks.map((t) => taskProgressInfo(t));
  const total = tasks.length;
  const completed = infos.filter((i) => i.completed).length;
  const retryInfos = infos.filter((i) => i.retryAvailable);
  const retryable = retryInfos.length;
  const running = infos.filter((i) => i.state === 'running');
  const queued = infos.filter((i) => i.state === 'queued');
  const waitingManual = infos.filter((i) => i.state === 'waiting_manual');
  const paused = infos.filter((i) => i.state === 'paused');
  const cancelled = infos.filter((i) => i.state === 'cancelled');
  const earliestEta = (arr) => {
    const times = arr.map((i) => Date.parse(i.estimatedCompletionAt)).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
    return times.length ? new Date(times[0]).toISOString() : null;
  };
  let state = 'waiting';
  let label = `等待处理（${completed}/${total}）`;
  let estimatedCompletionAt = null;
  if (completed === total) {
    state = 'completed';
    label = `完成并交付结果（${completed}/${total}）`;
  } else if (cancelled.length === total) {
    state = 'cancelled';
    label = `已终止（${completed}/${total}）`;
  } else if (retryable > 0) {
    state = 'retry';
    label = `可重新执行（${completed}/${total}）`;
  } else if (running.length) {
    state = 'running';
    label = `进行中（${completed}/${total}）`;
    estimatedCompletionAt = earliestEta(running);
  } else if (queued.length) {
    state = 'queued';
    label = `队列中（${completed}/${total}）`;
    estimatedCompletionAt = earliestEta(queued);
  } else if (paused.length) {
    state = 'paused';
    label = `已暂停（${completed}/${total}）`;
  } else if (waitingManual.length) {
    state = 'waiting_manual';
    label = `等待人工校验（${completed}/${total}）`;
  }
  const percent = total
    ? Math.round(infos.reduce((sum, info) => sum + (info.percent || 0), 0) / total)
    : 0;
  const longestMinutes = infos.reduce((m, info) => Math.max(m, info.estimatedMinutes || 0), 0);
  return {
    state,
    label,
    completed,
    total,
    percent,
    estimatedMinutes: longestMinutes,
    longRunning: longestMinutes >= 30,
    retryable,
    retryTaskId: retryInfos.length ? tasks[infos.findIndex((i) => i.retryAvailable)].id : null,
    estimatedCompletionAt,
    queueLength: queued.length ? Math.max(...queued.map((i) => i.queueLength || 0)) : 0,
  };
}

function canAccessCase(user, caseObj) {
  if (!caseObj) return false;
  if (['verifier', 'super_admin'].includes(user.role)) return true;
  if (caseObj.ownerId === user.id) return true;
  return db.tasks.some((t) => t.caseId === caseObj.id && (t.assigneeId === user.id || t.reviewerId === user.id));
}

// 图形翻译任务统一映射为“事项/任务”视图，纳入工作事项、任务队列与仪表盘。
// 普通用户仅能看到自己的图形翻译任务（与历史回顾权限一致）。
function canAccessGraphJob(user, job) {
  return !!job && (job.ownerId === user.id || user.role === 'super_admin');
}
function visibleGraphJobs(user) {
  return (db.graphTranslations || []).filter((j) => canAccessGraphJob(user, j));
}
function graphStatusLabel(job) {
  if (job.status === 'completed') return '已完成';
  if (job.status === 'awaiting_confirmation') return '待人工确认';
  if (job.status === 'failed') return '失败';
  if (job.status === 'running') return '处理中';
  return '排队中';
}
function graphTaskView(job) {
  const outputs = (job.finalFiles || []).map((f) => ({
    name: f.fileName, label: '替换图 ' + (f.layout === 'expand' ? '扩框' : '缩字号'), round: 1,
  }));
  return {
    id: job.id, kind: 'graph', title: job.title, category: '图形翻译',
    ownerId: job.ownerId, ownerName: job.ownerName, assigneeId: job.ownerId, assigneeName: job.ownerName,
    status: job.status, autoStatus: job.status, manualStatus: job.status === 'awaiting_confirmation' ? 'pending' : '',
    progressPercent: job.progress || 0, stage: job.stage || '',
    createdAt: job.createdAt, updatedAt: job.updatedAt,
    daysLeft: null, finalResult: job.status === 'completed' ? '已导出替换图' : '',
    reviewOutputs: outputs, files: [],
  };
}
function graphCaseView(job) {
  const outputs = (job.finalFiles || []).map((f) => ({
    name: f.fileName, label: '替换图 ' + (f.layout === 'expand' ? '扩框' : '缩字号'), round: 1,
  }));
  return {
    id: job.id, kind: 'graph', caseNo: 'GT-' + job.id.replace(/^gt_/, '').split('_')[0],
    category: '图形翻译', ownerId: job.ownerId, ownerName: job.ownerName,
    fields: { title: job.title, applicant: (job.sourceFiles || []).map((f) => f.name).join('、') },
    taskCount: 1, progress: { percent: job.progress || 0, label: graphStatusLabel(job) },
    latestTaskId: job.id, files: [], outputs,
    createdAt: job.createdAt, updatedAt: job.updatedAt,
  };
}

function extractTextFromFile(filePath) {
  return new Promise((resolve) => {
    const py = spawn(process.env.PYTHON_BIN || 'python', [path.join(APP_DIR, 'extract_text.py'), filePath], {
      cwd: APP_DIR,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    py.stdout.on('data', (c) => { stdout += c.toString(); });
    py.stderr.on('data', (c) => { stderr += c.toString(); });
    py.on('close', (code) => resolve({ text: stdout.trim(), ok: code === 0, stderr: stderr.trim() }));
    py.on('error', (err) => resolve({ text: '', ok: false, stderr: err.message }));
  });
}

// 快速文本层读取：仅用于解析阶段的文件名/形式审查，不做任何 OCR 或大模型推理，超时 10 秒强杀
function extractTextFast(filePath) {
  return new Promise((resolve) => {
    const py = spawn(process.env.PYTHON_BIN || 'python', [path.join(APP_DIR, 'extract_text.py'), filePath, '--fast'], {
      cwd: APP_DIR,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { try { py.kill(); } catch (_) {} }, 10000);
    py.stdout.on('data', (c) => { stdout += c.toString(); });
    py.stderr.on('data', (c) => { stderr += c.toString(); });
    py.on('close', (code) => { clearTimeout(timer); resolve({ text: stdout.trim(), ok: code === 0, stderr: stderr.trim() }); });
    py.on('error', (err) => { clearTimeout(timer); resolve({ text: '', ok: false, stderr: err.message }); });
  });
}

function runPatentChecks(text, jurisdiction, domain) {
  return new Promise((resolve) => {
    const tmpDir = path.join(UPLOADS_DIR, '.parse-tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const id = uid('chk');
    const inFile = path.join(tmpDir, `${id}.txt`);
    const outFile = path.join(tmpDir, `${id}.json`);
    fs.writeFileSync(inFile, text, 'utf8');
    const py = spawn(PYTHON_BIN, [
      path.join(APP_DIR, 'patent_checks.py'), inFile,
      '--jurisdiction', jurisdiction || 'CN',
      '--domain', domain || 'general',
      '--out', outFile,
    ], { cwd: APP_DIR, windowsHide: true });
    let stderr = '';
    py.stderr.on('data', (c) => { stderr += c.toString(); });
    py.on('close', (code) => {
      try {
        const result = JSON.parse(fs.readFileSync(outFile, 'utf8'));
        resolve(result);
      } catch (_) {
        log('ERROR', `patent_checks failed (code ${code}): ${stderr.slice(0, 300)}`);
        resolve({ issues: [], expressionInventory: {}, stats: {}, error: stderr.slice(0, 300) });
      } finally {
        try { fs.unlinkSync(inFile); } catch (_) { /* ignore */ }
        try { fs.unlinkSync(outFile); } catch (_) { /* ignore */ }
      }
    });
    py.on('error', (err) => resolve({ issues: [], expressionInventory: {}, stats: {}, error: err.message }));
  });
}

// 翻译审核 / 通知书答复审核 的确定性形式核查
function runWorkflowChecks(text, category, jurisdiction) {
  return new Promise((resolve) => {
    const tmpDir = path.join(UPLOADS_DIR, '.parse-tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const id = uid('wchk');
    const inFile = path.join(tmpDir, `${id}.txt`);
    const outFile = path.join(tmpDir, `${id}.json`);
    fs.writeFileSync(inFile, text, 'utf8');
    const py = spawn(PYTHON_BIN, [
      path.join(APP_DIR, 'workflow_checks.py'), inFile,
      category || '其他', jurisdiction || 'CN', outFile,
    ], { cwd: APP_DIR, windowsHide: true });
    let stderr = '';
    py.stderr.on('data', (c) => { stderr += c.toString(); });
    py.on('close', (code) => {
      try {
        const result = JSON.parse(fs.readFileSync(outFile, 'utf8'));
        resolve(result);
      } catch (_) {
        log('ERROR', `workflow_checks failed (code ${code}): ${stderr.slice(0, 300)}`);
        resolve({ issues: [], formConclusions: [], stats: {}, error: stderr.slice(0, 300) });
      } finally {
        try { fs.unlinkSync(inFile); } catch (_) { /* ignore */ }
        try { fs.unlinkSync(outFile); } catch (_) { /* ignore */ }
      }
    });
    py.on('error', (err) => resolve({ issues: [], formConclusions: [], stats: {}, error: err.message }));
  });
}

// ---- 案例集：网页/超链接抓取、模型结构化分类与亮点提取、Excel 导出 ----
function fetchWebPage(url) {
  return new Promise((resolve) => {
    const py = spawn(PYTHON_BIN, [path.join(APP_DIR, 'fetch_web.py'), String(url || '')], {
      cwd: APP_DIR, windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    py.stdout.on('data', (c) => { stdout += c.toString(); });
    py.stderr.on('data', (c) => { stderr += c.toString(); });
    py.on('close', () => {
      try { resolve(JSON.parse(stdout.trim())); }
      catch (_) { resolve({ title: '', text: '', finalUrl: '', error: stderr.trim().slice(0, 200) || '网页解析失败' }); }
    });
    py.on('error', (err) => resolve({ title: '', text: '', finalUrl: '', error: err.message }));
  });
}

function exportCaseLibraryXlsx(payload) {
  return new Promise((resolve) => {
    const tmpDir = path.join(UPLOADS_DIR, '.parse-tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const id = uid('clx');
    const payloadPath = path.join(tmpDir, `${id}.json`);
    const outPath = path.join(tmpDir, `${id}.xlsx`);
    fs.writeFileSync(payloadPath, JSON.stringify(payload, null, 2), 'utf8');
    const py = spawn(PYTHON_BIN, [path.join(APP_DIR, 'case_library_export.py'), payloadPath, outPath], {
      cwd: APP_DIR, windowsHide: true,
    });
    let stderr = '';
    py.stderr.on('data', (c) => { stderr += c.toString(); });
    py.on('close', (code) => {
      try { fs.unlinkSync(payloadPath); } catch (_) { /* ignore */ }
      if (code === 0 && fs.existsSync(outPath)) resolve({ path: outPath, buffer: fs.readFileSync(outPath) });
      else { log('ERROR', `case_library_export failed (${code}): ${stderr.slice(0, 300)}`); resolve(null); }
    });
    py.on('error', () => { try { fs.unlinkSync(payloadPath); } catch (_) { /* ignore */ } resolve(null); });
  });
}

// 走全局串行队列，用本地模型补充分类与亮点（失败时保留确定性结果）
function enqueueCaseClassification(entryId) {
  return enqueueParseJob(async () => {
    const entry = db.caseLibrary.find((x) => x.id === entryId);
    if (!entry) return;
    const text = String(entry.content || '').slice(0, 9000);
    if (!text.trim()) { entry.classificationStatus = 'deterministic'; persist('caseLibrary'); return; }
    entry.classificationStatus = 'modeling';
    entry.classificationStartedAt = new Date().toISOString();
    persist('caseLibrary');
    const prompt = `你是涉外专利案件案例整理专家。阅读以下案例内容，输出严格 JSON 用于案例自动分类与亮点提取。
只输出 JSON，不要 Markdown。字段：
{
  "workType": "撰写|答复|翻译|其他",
  "jurisdiction": "CN|US|EP|PCT|JP|KR|其他",
  "stage": "申请撰写|审查意见答复|PCT国际阶段|翻译|复审/无效|授权及其他|其他",
  "languages": ["中文","英文","日文","德文","法文","韩文"],
  "errorTypes": ["形式表达","清楚","支持","公开充分","单一性","新颖性","创造性","实用性","修改超范围","术语一致","漏译","增译","数值单位","附图标记","权利要求引用","主体信息","期限","签章","主题适格性","其他"],
  "domain": "领域关键词",
  "summary": "案例一句话摘要(≤160字)",
  "highlights": [{"type":"亮点|教训|技巧|范例","text":"值得借鉴的具体内容(≤200字)"}]
}
不要编造事实；无法判断的字段用「其他」或空数组；highlights 最多 4 条，仅提取确有依据的亮点。

案例标题：${entry.title || ''}
案例内容：
${text}`;
    try {
      const raw = await ollamaGenerate(db.settings.parseModel, prompt, true);
      const parsed = jsonFromText(raw);
      if (parsed && typeof parsed === 'object') {
        const det = caseLibraryCore.classifyDeterministic(entry.content, {
          category: entry.category || '', fields: entry.fields || {},
        });
        const merged = caseLibraryCore.mergeClassification(det, parsed, {
          text: entry.content,
          source: entry.source,
          autoReview: entry.reviewRef ? { mergedIssues: [], formConclusions: [] } : null,
        });
        entry.classification = merged.classification;
        entry.highlights = merged.highlights;
        if (merged.modelSummary && !entry.summary) entry.summary = merged.modelSummary;
        entry.classificationStatus = 'model';
        entry.classifiedAt = new Date().toISOString();
        persist('caseLibrary');
      } else {
        entry.classificationStatus = 'deterministic';
        persist('caseLibrary');
      }
    } catch (err) {
      log('WARN', `案例分类模型调用失败(${entryId}): ${err.message}`);
      entry.classificationStatus = 'deterministic';
      persist('caseLibrary');
    }
  });
}

// 审核完成时并入案例集（去重：taskId + round）
function ingestReviewToLibrary(task, caseObj, autoReview, finalResult, reportName) {
  try {
    const dup = db.caseLibrary.find((x) => x.source === 'review' && x.reviewRef
      && x.reviewRef.taskId === task.id && x.reviewRef.round === (autoReview?.round || task.reviewRound || 1));
    if (dup) return dup;
    const built = caseLibraryCore.buildReviewCase({ task, caseObj, autoReview, finalResult, reportName });
    const entry = Object.assign({
      id: uid('cl'), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      ownerId: task.ownerId || null, ownerName: task.ownerName || '',
      classificationStatus: 'deterministic', attachments: [], url: '', fileName: '',
      fields: caseObj?.fields || {}, category: task.category || '',
    }, built);
    db.caseLibrary.push(entry);
    persist('caseLibrary');
    return entry;
  } catch (err) {
    log('ERROR', `并入案例集失败: ${err.message}`);
    return null;
  }
}

function jsonFromText(text) {
  if (!text) return null;
  const cleaned = text.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch (_) {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try { return JSON.parse(cleaned.slice(start, end + 1)); } catch (_) { /* ignore */ }
    }
  }
  return null;
}

// 长耗时本地模型推理专用 HTTP POST：Node 内置 fetch(undici) 默认 headersTimeout=300000ms，
// stream:false 时需等全部生成才返回响应头，27B 等大模型超过 300 秒即被误判 fetch failed。
// 用 http.request 绕开该硬限制，仅受外层 40 分钟强杀与紧急中止约束。
function ollamaPostLong(baseUrl, apiPath, payload, signal) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(String(baseUrl || 'http://127.0.0.1:11434').replace(/\/$/, '') + apiPath);
    } catch (e) { return reject(e); }
    const data = JSON.stringify(payload);
    const lib = u.protocol === 'https:' ? require('https') : http;
    const req = lib.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error(`Ollama HTTP ${res.statusCode}`));
        }
        try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('Ollama 响应解析失败: ' + e.message)); }
      });
    });
    req.on('error', reject);
    req.on('socket', (socket) => { socket.setTimeout(0); });
    if (signal) {
      if (signal.aborted) { req.destroy(new Error('Aborted')); return; }
      signal.addEventListener('abort', () => req.destroy(new Error('Aborted')), { once: true });
    }
    req.write(data);
    req.end();
  });
}

async function ollamaGenerate(model, prompt, jsonMode = true, maxTokens = null) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 40 * 60 * 1000);
  const onEmergencyAbort = () => controller.abort();
  if (emergencyAbortController) emergencyAbortController.signal.addEventListener('abort', onEmergencyAbort, { once: true });
  const t0 = Date.now();
  try {
    const routing = reviewRules.RULES?.modelRouting || {};
    const cap = maxTokens || Number(db.settings.maxOutputTokens || routing.maxOutputTokens || 900);
    const ctx = Number(db.settings.numCtx || routing.numCtx || 8192);
    const name = String(model || '').toLowerCase();
    const body = {
      model,
      prompt,
      stream: false,
      keep_alive: 0,
      format: jsonMode ? 'json' : undefined,
      // Explicit context avoids silent truncation and 500 errors on 6GB VRAM GPUs.
      options: { temperature: 0, num_ctx: ctx, num_predict: cap },
    };
    // qwen3 / qwen3.5 default to thinking mode; disable it for structured extraction/review.
    if (name.includes('qwen3')) body.think = false;
    const data = await ollamaPostLong(db.settings.ollamaBase, '/api/generate', body, controller.signal);
    appendAuditChain({
      type: 'model_call', action: 'ollama_generate', actorName: 'system',
      detail: { model, jsonMode, promptChars: String(prompt || '').length, outChars: String(data.response || '').length, durationMs: Date.now() - t0, ok: true },
    });
    return data.response || '';
  } catch (err) {
    appendAuditChain({
      type: 'model_call', action: 'ollama_generate', actorName: 'system',
      detail: { model, jsonMode, promptChars: String(prompt || '').length, durationMs: Date.now() - t0, ok: false, error: String(err.message || err).slice(0, 200), emergency: !!emergencyStopMode },
    });
    throw err;
  } finally {
    clearTimeout(timeout);
    if (emergencyAbortController) emergencyAbortController.signal.removeEventListener('abort', onEmergencyAbort);
  }
}

function readDeepseekKeyFromModels() {
  try {
    const modelFile = path.join(os.homedir(), '.workbuddy', 'models.json');
    if (!fs.existsSync(modelFile)) return '';
    const models = JSON.parse(fs.readFileSync(modelFile, 'utf8'));
    const found = (Array.isArray(models) ? models : []).find((m) => m && m.apiKey && String(m.id || '').toLowerCase().includes('deepseek'));
    return found ? String(found.apiKey) : '';
  } catch (_) {
    return '';
  }
}

async function deepseekGenerate(prompt) {
  const secrets = readJson(SECRETS_FILE, {});
  let apiKey = secrets.deepseekApiKey || '';
  if (!apiKey) {
    apiKey = readDeepseekKeyFromModels();
    if (apiKey) {
      secrets.deepseekApiKey = apiKey;
      saveJson(SECRETS_FILE, secrets);
      db.settings.deepseekConfigured = true;
      persist('settings');
    }
  }
  if (!apiKey) return { available: false, text: '' };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3 * 60 * 1000);
  try {
    const response = await fetch(`${db.settings.deepseekBase}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: db.settings.deepseekModel,
        messages: [
          { role: 'system', content: '你是中国专利/商标案件审核助手。只输出严格 JSON，不要输出 Markdown。' },
          { role: 'user', content: prompt },
        ],
        temperature: 0,
      }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`DeepSeek HTTP ${response.status}`);
    const data = await response.json();
    return { available: true, text: data?.choices?.[0]?.message?.content || '' };
  } finally {
    clearTimeout(timeout);
  }
}

function regexFallback(text) {
  const pick = (re) => {
    const m = text.match(re);
    return m ? m[1].trim().slice(0, 200) : '';
  };
  return {
    caseNo: pick(/(?:案号|申请号|案件编号)\s*[：:]\s*([^\n，,；;]+)/i),
    applicant: pick(/(?:申请人|委托人)\s*[：:]\s*([^\n，,；;]+)/i),
    agent: pick(/(?:代理人|代理机构)\s*[：:]\s*([^\n，,；;]+)/i),
    title: pick(/(?:发明名称|商标名称|案件名称|标题)\s*[：:]\s*([^\n，,；;]+)/i),
    summary: text.replace(/\s+/g, ' ').slice(0, 300),
  };
}

// 本所案号规则：文件名或正文中含 "HA" 或 "HP" + 数字（前可有字母，如 GZHA202500730、HP202600702）。
// 目标语种文档编号（母案号 + 目标区域国别/地区简写，如 HP202600702US）归入母案号（我方案号），
// 同时保留目标语种文档编号与目标地区码供展示与法域识别。所有案号忽略大小写、统一大写。
const REGION_CODES = new Set([
  'US', 'EP', 'JP', 'KR', 'CN', 'WO', 'GB', 'DE', 'FR', 'CA', 'AU', 'IN', 'BR', 'RU',
  'TW', 'HK', 'MO', 'SG', 'IL', 'MX', 'NZ', 'CH', 'ES', 'IT', 'SE', 'NO', 'DK', 'FI',
  'NL', 'BE', 'AT', 'PL', 'TR', 'ZA', 'ID', 'MY', 'TH', 'VN', 'PH', 'AR', 'CL', 'CO',
  'AE', 'SA', 'UA', 'CZ', 'HU', 'RO', 'PCT', 'EA', 'AP', 'OA',
]);
// 翻译审核子领域候选（与前端「解析信息确认」下拉选框一致）
const SUBDOMAIN_OPTIONS = ['生物医药', '化学/化合物', '高分子材料', '通信', '软件/计算机', '半导体/物理', '机械/工程', '能源', '环境', '标准必要专利', '法律/法域', '通用'];
const SUBDOMAIN_ALIAS = {
  '通用/专利': '通用', '通用': '通用', '生物医药': '生物医药', '化学/化合物': '化学/化合物',
  '高分子材料': '高分子材料', '通信': '通信', '软件/计算机': '软件/计算机',
  '半导体/物理': '半导体/物理', '机械/工程': '机械/工程', '能源': '能源',
  '环境': '环境', '标准必要专利': '标准必要专利', '法律/法域': '法律/法域',
};
// 前端子领域标签 -> 规则库 / 词库领域 key
const SUBDOMAIN_TO_RULE_DOMAIN = {
  '生物医药': 'biomedical', '化学/化合物': 'chemistry', '高分子材料': 'polymer',
  '通信': 'telecom', '软件/计算机': 'software', '半导体/物理': 'semiconductor',
  '机械/工程': 'mechanical', '能源': 'energy', '环境': 'environment',
  '标准必要专利': 'sep', '法律/法域': 'legal', '通用': 'general',
};
const FIRM_CASE_RE = /([A-Za-z]{0,8}(?:HA|HP)\d{3,})([A-Za-z]{2,3})?(?![A-Za-z0-9])/gi;
function extractFirmCaseNo(fileNames, text) {
  const count = new Map();
  const targetDocs = new Map(); // 母案号 -> { docNo, region }
  const scan = (s, weight) => {
    for (const m of String(s || '').matchAll(FIRM_CASE_RE)) {
      const base = m[1].toUpperCase();
      const suffix = m[2] ? m[2].toUpperCase() : '';
      const region = REGION_CODES.has(suffix) ? suffix : '';
      const w = weight + (region ? 2 : 0); // 目标语种文档编号是明确的归属线索
      count.set(base, (count.get(base) || 0) + w);
      if (region && !targetDocs.has(base)) targetDocs.set(base, { docNo: `${base}${region}`, region });
    }
  };
  // 文件名优先（权重更高），再正文
  for (const name of fileNames) scan(name, 5);
  scan(text, 1);
  if (!count.size) return { value: '', source: '', targetDocNo: '', region: '' };
  const sorted = [...count.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);
  const top = sorted[0];
  const td = targetDocs.get(top[0]) || {};
  return { value: top[0], source: top[1] >= 5 ? '文件名' : '正文', targetDocNo: td.docNo || '', region: td.region || '' };
}

// 代理人规则：文件名或正文中出现的人名，优先与系统已登记用户名一致者。
function extractAgentFromUsers(fileNames, text) {
  // 中文姓名（2-4 字）优先；其次匹配系统登录名 username（≥3 位字母/下划线，避免误伤通用词）
  const cnNames = [...new Set(db.users.map((u) => String(u.name || '').trim()).filter((n) => /^[\u4e00-\u9fff]{2,4}$/.test(n)))];
  const userNames = [...new Set(db.users.map((u) => String(u.username || '').trim()).filter((n) => /^[A-Za-z][A-Za-z0-9_]{2,}$/.test(n)))];
  const label = (s) => String(s || '');
  const hit = { fileName: '', text: '', matchedUser: false };
  for (const n of [...cnNames, ...userNames]) {
    const isCn = /^[\u4e00-\u9fff]/.test(n);
    const inName = (f) => isCn ? label(f).includes(n) : new RegExp(`(?:^|[^A-Za-z0-9])${n}(?:$|[^A-Za-z0-9])`, 'i').test(label(f));
    const inText = (t) => isCn ? label(t).includes(n) : new RegExp(`(?:^|[^A-Za-z0-9])${n}(?:$|[^A-Za-z0-9])`, 'i').test(label(t));
    if (!hit.fileName && fileNames.some(inName)) { hit.fileName = n; hit.matchedUser = true; }
    if (!hit.text && inText(text)) { hit.text = n; hit.matchedUser = true; }
  }
  const value = hit.fileName || hit.text;
  const source = hit.fileName ? `文件名（系统用户：${hit.fileName}）` : hit.text ? `正文（系统用户：${hit.text}）` : '';
  return { value, source, matchedUser: hit.matchedUser };
}

// 解析阶段允许的文件形式
const PARSE_ALLOWED_EXTS = new Set([
  '.pdf', '.docx', '.doc', '.txt', '.md', '.csv', '.json', '.xml', '.html', '.htm',
  '.png', '.jpg', '.jpeg', '.bmp', '.tif', '.tiff', '.webp',
]);
function formOfExt(ext) {
  if (['.pdf'].includes(ext)) return 'PDF 文档';
  if (['.docx', '.doc'].includes(ext)) return 'Word 文档';
  if (['.png', '.jpg', '.jpeg', '.bmp', '.tif', '.tiff', '.webp'].includes(ext)) return '图片';
  if (['.txt', '.md', '.csv', '.json', '.xml', '.html', '.htm'].includes(ext)) return '文本/网页';
  return '其他';
}

// 快速解析：仅做文件名、文件形式与任务类别的确定性快速审查（秒级），
// 不进入全局串行模型队列、不调用大模型、不做 OCR。实质内容审核在正式任务阶段执行。
async function parseUploadedFiles(files, category) {
  const startedAt = Date.now();
  const tempDir = path.join(UPLOADS_DIR, '.parse-tmp', uid('p'));
  fs.mkdirSync(tempDir, { recursive: true });
  const prepared = [];
  let fileIndex = 0;
  for (const file of files) {
    const name = safeFileName(file.name);
    const filePath = path.join(tempDir, name);
    const dataUrl = String(file.dataUrl || '');
    const match = dataUrl.match(/^data:[^;]*;base64,(.*)$/s);
    if (!match) continue;
    const buf = Buffer.from(match[1], 'base64');
    fs.writeFileSync(filePath, buf);
    const ext = path.extname(name).toLowerCase();
    prepared.push({ index: fileIndex++, name: file.name || name, safeName: name, filePath, size: buf.length, ext });
  }
  // 并行快速读取文本层（最多前 8 个文件，仅用于案号/语种/子领域/形式初判），单个超时 10 秒
  const fastResults = await Promise.all(prepared.slice(0, 8).map(async (p) => {
    const ex = await extractTextFast(p.filePath);
    return { index: p.index, text: ex.text || '' };
  }));
  const textByIdx = new Map(fastResults.map((r) => [r.index, r.text]));
  const fileNames = prepared.map((p) => p.name);
  const fileLanguages = [];
  const fileForms = [];
  for (const p of prepared) {
    const t = textByIdx.get(p.index) || '';
    const det = languageDetect.detectLanguage(`${p.name}\n${t}`);
    fileLanguages.push({ index: p.index, name: p.name, lang: det.lang, script: det.script, confidence: det.confidence, chars: det.chars });
    fileForms.push({
      index: p.index, name: p.name, ext: p.ext || '', size: p.size,
      form: formOfExt(p.ext), extOk: PARSE_ALLOWED_EXTS.has(p.ext),
      textChars: t.length, needsOcr: formOfExt(p.ext) === '图片',
      lang: det.lang,
    });
  }
  const combined = fastResults.map((r) => r.text).filter(Boolean).join('\n\n').slice(0, 8000);
  const fields = regexFallback(combined);
  // 子领域：以标题/摘要/文件名加权识别（确定性，不做大模型推理），避免正文法律通用词压过通信/软件等技术词
  const headText = fastResults.map((r) => String(r.text || '').slice(0, 1200)).filter(Boolean).join('\n');
  const glossaryDomain = techGlossary.detectDocumentSubDomain({
    fileNames,
    title: fields.title || '',
    summary: fields.summary || '',
    headText,
    bodyText: combined,
  });
  const glossarySubDomain = SUBDOMAIN_ALIAS[glossaryDomain.label] || (SUBDOMAIN_OPTIONS.includes(glossaryDomain.label) ? glossaryDomain.label : '通用');
  const subDomain = glossarySubDomain;
  const subDomainSource = glossaryDomain.score > 0 ? `语义解读·标题/摘要/文件名加权（${glossaryDomain.coverageSummary || glossaryDomain.label}）` : '默认（通用）';
  fields.subDomain = subDomain;
  // 确定性规则：本所案号(HA/HP+数字，含目标语种文档编号归入母案号) 与 代理人(系统用户名)
  const caseHit = extractFirmCaseNo(fileNames, combined);
  const agentHit = extractAgentFromUsers(fileNames, combined);
  if (caseHit.value) fields.caseNo = caseHit.value;
  if (agentHit.value) fields.agent = agentHit.value;
  fields.caseNo = String(fields.caseNo || '').trim().toUpperCase();
  if (caseHit.targetDocNo) fields.targetDocNo = caseHit.targetDocNo;
  if (caseHit.region) fields.region = caseHit.region;
  // 文件形式审查结论
  const formIssues = [];
  for (const f of fileForms) {
    if (!f.extOk) formIssues.push(`${f.name}：不支持的文件格式${f.ext ? '（' + f.ext + '）' : ''}`);
    if (f.size === 0) formIssues.push(`${f.name}：空文件`);
    if (f.needsOcr) formIssues.push(`${f.name}：图片文件，正式审核阶段将启用 OCR 识别`);
  }
  const match = category ? workflowRules.checkIntakeMatch({ category, text: combined, fileNames }) : null;
  const formAudit = {
    durationMs: Date.now() - startedAt,
    files: fileForms,
    issues: formIssues,
    ok: formIssues.length === 0,
    match: match ? {
      matched: match.matched, confidence: match.confidence,
      detectedCategory: match.detectedCategory, suggestedCategory: match.suggestedCategory,
      reasons: match.reasons,
    } : null,
    hint: '本步骤仅做文件名与文件形式的快速审查，不进行实质内容审核；实质审核在正式任务中执行。',
  };
  const detected = {
    caseNo: caseHit.value, caseNoSource: caseHit.source,
    targetDocNo: caseHit.targetDocNo, region: caseHit.region,
    agent: agentHit.value, agentSource: agentHit.source,
    subDomain, subDomainSource, semanticSubDomain: subDomain, glossarySubDomain,
    glossaryDomain: glossaryDomain.domain, glossaryScore: glossaryDomain.score,
    fileLanguages, language: languageDetect.summarizeLanguages(fileLanguages).lang,
  };
  fs.rmSync(tempDir, { recursive: true, force: true });
  return { fields, detected, formAudit, textLength: combined.length, usedModel: false, fileCount: prepared.length };
}

// One global serial queue for every local-model job: automatic reviews and parse/OCR.
// Analysis jobs have priority and are ordered by deadline; parse/OCR jobs never run
// in parallel with a task and always sit behind already queued analysis jobs.
const modelQueue = [];
let modelRunning = false;
let modelCurrentJob = null;
// 待处理队列人工次序与紧急停止状态
let queueSuspended = false;
let emergencyAbortController = null;
let emergencyStopMode = false;
const QUEUE_CONTROLLERS = new Set(['chenggang', 'qinjie', 'zhaojiajun', 'gaozidan', 'zhuzhengqiang']);

// 发版缓冲：向 release-manager 注入当前在途任务探测
releaseManager.setInflightProvider(() => {
  const unfinished = db.tasks.filter((t) => !isTerminal(t) && ['queued', 'running'].includes(t.autoStatus)).length;
  const graphBusy = (db.graphTranslations || []).filter((g) => ['queued', 'running'].includes(g.status)).length;
  return {
    running: modelRunning || !!modelCurrentJob,
    queued: modelQueue.length + Math.max(0, unfinished - modelQueue.length) + graphBusy,
    uploaded: 0,
  };
});

// 受控安全重启：新进程独立启动并接管端口后，旧进程再退出，避免影响在途任务
let restartScheduled = false;
function scheduleSafeRestart(reason) {
  if (restartScheduled) return;
  restartScheduled = true;
  log('INFO', `发版安全重启：${reason || '新版本上线'}`);
  addAudit({ id: 'system', name: '发版系统', role: 'system' }, 'release_restart', { reason: String(reason || '').slice(0, 200) });
  try {
    // 先确保关键数据落盘
    ['tasks', 'cases', 'settings', 'caseLibrary', 'graphTranslations', 'reviewTasks'].forEach((k) => {
      try { persist(k); } catch (_) { /* ignore */ }
    });
  } catch (_) { /* ignore */ }
  const child = spawn(process.execPath, [path.join(APP_DIR, 'server.js')], {
    cwd: APP_DIR,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, SW_RESTART_REASON: String(reason || '') },
  });
  child.unref();
  setTimeout(() => {
    try { server.close(); } catch (_) { /* ignore */ }
    setTimeout(() => process.exit(0), 800);
  }, 1500);
}

function queueRankOf(taskOrId) {
  const id = typeof taskOrId === 'string' ? taskOrId : taskOrId?.id;
  const idx = (db.settings.queueOrder || []).indexOf(id);
  return idx < 0 ? Number.MAX_SAFE_INTEGER : idx;
}
function queueSortValue(job) {
  const rank = queueRankOf(job.taskId);
  if (rank < Number.MAX_SAFE_INTEGER) return rank - 1000000; // 人工置顶/排序优先于期限
  return modelJobDeadline(job);
}
function modelJobDeadline(job) {
  if (job.deadline != null) return job.deadline;
  return deadlineOf(job.task) || Number.MAX_SAFE_INTEGER;
}

function insertModelJob(job) {
  let idx = modelQueue.findIndex((x) => x.kind === 'parse' && job.kind === 'analysis');
  if (idx < 0) idx = modelQueue.length;
  if (job.kind === 'analysis') {
    while (
      idx < modelQueue.length &&
      modelQueue[idx].kind === 'analysis' &&
      queueSortValue(modelQueue[idx]) <= queueSortValue(job)
    ) idx += 1;
  }
  modelQueue.splice(idx, 0, job);
  processModelQueue();
}
// 仅重排尚未开始执行的分析作业，不打断正在运行的任务
function syncQueueOrder() {
  const analysisJobs = modelQueue.filter((j) => j.kind === 'analysis');
  const rest = modelQueue.filter((j) => j.kind !== 'analysis');
  analysisJobs.sort((a, b) => queueSortValue(a) - queueSortValue(b));
  modelQueue.length = 0;
  // 保持解析作业优先于分析作业
  modelQueue.push(...rest, ...analysisJobs);
}

function enqueueAnalysis(taskId, options = {}) {
  const task = db.tasks.find((t) => t.id === taskId);
  if (!task || isTerminal(task)) return;
  if (modelQueue.some((j) => j.kind === 'analysis' && j.taskId === taskId)) return;
  if (modelCurrentJob && modelCurrentJob.kind === 'analysis' && modelCurrentJob.taskId === taskId) return;
  task.autoStatus = 'queued';
  task.autoStartedAt = null;
  task.autoError = null;
  persist('tasks');
  insertModelJob({
    kind: 'analysis',
    taskId,
    task,
    title: task.title,
    caseNo: task.caseNo,
    deadline: deadlineOf(task),
    options,
    resolve: () => {},
    reject: () => {},
  });
}

function enqueueParseJob(runner) {
  return new Promise((resolve, reject) => {
    insertModelJob({
      kind: 'parse',
      taskId: null,
      title: '文件解析 / OCR',
      caseNo: '',
      run: runner,
      resolve,
      reject,
    });
  });
}

function processModelQueue() {
  if (modelRunning || queueSuspended) return;
  // 跳过已暂停或已取消的任务，避免继续调度
  while (modelQueue.length) {
    const head = modelQueue[0];
    if (head.kind === 'analysis') {
      const t = db.tasks.find((x) => x.id === head.taskId);
      if (t && (t.paused || t.cancelRequested || t.status === 'cancelled')) {
        modelQueue.shift();
        continue;
      }
    }
    break;
  }
  const job = modelQueue.shift();
  if (!job) return;
  modelRunning = true;
  modelCurrentJob = {
    kind: job.kind,
    taskId: job.taskId || null,
    title: job.title || '后台任务',
    caseNo: job.caseNo || '',
    startedAt: new Date().toISOString(),
  };
  appendAuditChain({
    type: 'task_exec', action: 'model_job_start', actorName: 'system',
    detail: { kind: job.kind, taskId: job.taskId || null, title: String(job.title || '').slice(0, 200), caseNo: job.caseNo || '' },
  });
  Promise.resolve()
    .then(() => (job.kind === 'analysis' ? runAutoReview(job.taskId, job.options || {}) : job.run()))
    .then(
      (value) => { job.resolve(value); },
      (err) => {
        if (job.kind === 'analysis') {
          log('ERROR', `Auto review failed for ${job.taskId}: ${err.message}${err.stack ? '\n' + err.stack.split('\n').slice(0, 6).join('\n') : ''}`);
          const task = db.tasks.find((t) => t.id === job.taskId);
          if (task && emergencyStopMode) {
            // 紧急停止：不判失败、不触发断点自动恢复，交由超级管理员手工指定后续任务
            task.autoStatus = 'paused';
            task.status = 'paused';
            task.paused = true;
            task.pauseRequested = false;
            task.emergencyStopped = true;
            task.autoError = '已由超级管理员紧急停止';
            pushTimeline(task, 'system', '紧急停止', '超级管理员中断当前执行，等待手工指定后续任务');
            persist('tasks');
            addAudit({ id: 'system', name: 'system', role: 'system' }, 'emergency_stop_applied', { taskId: task.id, reason: String(err.message || '').slice(0, 200) });
            emergencyStopMode = false;
            return;
          }
          if (task) {
            task.autoStatus = 'failed';
            task.status = 'failed';
            task.autoFinishedAt = new Date().toISOString();
            task.autoError = err.message;
            task.checkpoints = Object.assign({}, task.checkpoints || {}, { failedAt: new Date().toISOString(), stage: task.checkpoints?.stage || 'created' });
            pushTimeline(task, 'system', '自动校验失败', err.message);
            persist('tasks');
            if (folderWatcher && task.source === 'folder') folderWatcher.onTaskFailed(job.taskId, err.message);
            // 延迟触发断点巡检，自动从断点继续或重新开始（避免立即重试导致循环）
            setTimeout(() => { runBreakpointRecovery().catch(() => {}); }, 8000);
          }
        } else {
          job.reject(err);
        }
      }
    )
    .catch((err) => {
      log('ERROR', `Model job failed: ${err.message}`);
      if (job.kind === 'parse') job.reject(err);
    })
    .finally(() => {
      appendAuditChain({
        type: 'task_exec', action: 'model_job_end', actorName: 'system',
        detail: { kind: job.kind, taskId: job.taskId || null, caseNo: job.caseNo || '' },
      });
      modelCurrentJob = null;
      modelRunning = false;
      setImmediate(() => {
        processModelQueue();
        if (!modelRunning && !modelQueue.length) {
          unloadIdleModels().catch((err) => log('WARN', `空闲模型卸载失败: ${err.message}`));
          // 发版缓冲闸门：队列清空且无在途任务时自动完成暂存的待上线版本
          try {
            const flushed = releaseManager.tryFlushPending();
            if (flushed && flushed.activated) scheduleSafeRestart('发版缓冲闸门放行');
          } catch (err) { log('WARN', `发版缓冲检查失败: ${err.message}`); }
        }
      });
    });
}

async function unloadIdleModels() {
  if (modelRunning || modelQueue.length) return;
  const base = (db.settings.ollamaBase || 'http://127.0.0.1:11434').replace(/\/$/, '');
  try {
    const ps = await fetch(`${base}/api/ps`, { signal: AbortSignal.timeout(5000) });
    if (!ps.ok) return;
    const data = await ps.json();
    for (const model of data.models || []) {
      if (!model.name) continue;
      await fetch(`${base}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: model.name, prompt: '', stream: false, keep_alive: 0 }),
        signal: AbortSignal.timeout(30000),
      }).catch(() => {});
      log('INFO', `空闲模型已卸载: ${model.name}`);
    }
  } catch (_) { /* Ollama 不可用时忽略 */ }
}

// 涉外新申请撰写/翻译质量规则提示词（形式错误优先，再深度审核）
// 从知识库读取 foreign=true 的已通过规则，按 priority 排序，分「形式错误层」和「深度审核层」。
function buildForeignRulesPrompt(category) {
  let foreign;
  try {
    foreign = knowledgeBase.list('rule', 'approved', null, 10000).filter((i) => i.foreign);
  } catch (_) { return ''; }
  if (!foreign.length) return '';
  foreign.sort((a, b) => (a.priority || 99) - (b.priority || 99));
  const isTranslation = /翻译|校对/.test(category || '');
  // 形式错误层（priority<=5）：必须优先清零
  const formRules = foreign.filter((i) => (i.priority || 99) <= 5);
  const deepRules = foreign.filter((i) => (i.priority || 99) > 5 && (!isTranslation || /翻译|术语|形式/.test(i.category || '') || (i.ruleId || '').startsWith('T-')));
  const fmt = (arr, cap) => arr.slice(0, cap).map((i) => `- [${i.foreignRuleId || i.ruleId}/P${i.priority}/${i.checkType}] ${String(i.content || i.title || '').slice(0, 110)}`).join('\n');
  const parts = [];
  parts.push('\n\n===== 涉外新申请质量规则（最高优先级，必须严格执行）=====');
  parts.push('【执行顺序】第一步：形式错误清零；第二步：技术事实与公开充分；第三步：海外视角与翻译质量。形式错误未清零时，result 不得判为“通过”。');
  if (formRules.length) {
    parts.push('\n【第一步·形式错误清零清单（逐项核对，发现即列为 severity=高）】\n' + fmt(formRules, 20));
  }
  if (deepRules.length) {
    parts.push('\n【第二/三步·深度审核清单】\n' + fmt(deepRules, 16));
  }
  parts.push('\n【要求】形式错误（术语不一致、语法/单词/拼写错误、公式错误、附图标记不一致、编号不连续、句号数量、漏译笔误）必须逐项给出结论；无法判断的标注“无法判断”并说明缺失，禁止编造。');
  parts.push('===== 涉外规则结束 =====\n');
  return parts.join('\n');
}

function buildFocusedCrossPrompt(local, deterministic, jurisdiction) {
  const rd = reviewRules.RULES?.redlineDigest || {};
  const p0 = [rd.P0?.ALL, rd.P0?.[jurisdiction]].filter(Boolean).join('；');
  const anchors = String((rd.caseAnchors || {})[jurisdiction] || '').slice(0, 160);
  const detLines = (deterministic?.issues || []).slice(0, 10)
    .map(i => `- [确定性/${i.ruleId || ''}/${i.severity || ''}] ${String(i.description || '').slice(0, 140)}${i.evidence ? '｜证据:' + String(i.evidence).slice(0, 70) : ''}`)
    .join('\n') || '- 无';
  const mainLines = (local.issues || []).slice(0, 12)
    .map(i => `- [${i.ruleId || i.category || ''}/${i.severity || ''}] ${String(i.description || '').slice(0, 180)}${i.evidence ? '｜证据:' + String(i.evidence).slice(0, 70) : ''}`)
    .join('\n') || '- 无';
  let head = '你是独立复核专家。不重审全文，只逐条核验下列问题是否成立：标“成立/误报/存疑”，误报给理由，存疑给需补充的事实。\n' +
    '另基于红线与确定性事实，最多补 3 项主审遗漏的高风险问题；无法确认时不要补，禁止编造。\n';
  if (p0) head += `【P0红线】${p0.slice(0, 300)}\n`;
  if (anchors) head += `【判例锚点·禁编造】${anchors}\n`;
  head += '只输出严格 JSON：\n' +
    '{"result":"通过|需修改|不通过|无法判断","issues":[{"ruleId":"","category":"","severity":"高|中|低","description":"","evidence":"","location":"","verdict":"成立|误报|存疑"}],"summary":""}\n\n';
  return head + `【确定性命中（已核实事实）】\n${detLines}\n\n【主审问题】\n${mainLines}\n\n` +
    `【主审结论】${local.result || '无法判断'}\n【主审摘要】${String(local.summary || '').slice(0, 300)}\n`;
}

// 再次执行前的流程自查：核查前次审核流程是否存在程序设计不合理之处
function auditPreviousFlow(task, round) {
  const prev = task.autoReview || {};
  const issues = [];
  const adjustments = [];
  const rm = prev.ruleMeta || {};
  const maxChars = Number(db.settings.maxInputChars || 700);
  if (maxChars < 1200) {
    issues.push(`正文节选窗口仅 ${maxChars} 字符，长文件易被截断，可能导致“权利要求截断/缺件”类误判`);
    adjustments.push('再次执行时放宽节选窗口并显式声明“节选非全文”');
  }
  if (prev.crossCheckMode === 'focused') {
    issues.push('复核模型采用聚焦问题清单模式，未独立通读全文，可能漏检前次主审未触及的问题');
    adjustments.push('再次执行时复核模型改用不同模型并补充全文/要点独立核查');
  }
  if (rm.rulesVersion && rm.rulesVersion !== reviewRules.RULES.version) {
    issues.push(`前次规则版本 ${rm.rulesVersion} 落后于当前 ${reviewRules.RULES.version}`);
    adjustments.push(`升级至规则库 ${reviewRules.RULES.version}`);
  }
  const uncertain = (prev.pendingIssues || []).filter((i) => String(i.status || '').includes('待人工'));
  if (uncertain.length) {
    issues.push(`前次存在 ${uncertain.length} 项仅单模型命中/判误报的待人工裁决问题，需重点复核`);
  }
  const detHigh = ((prev.deterministic?.issues) || []).filter((i) => i.severity === '高');
  if (detHigh.length && prev.crossCheckStatus === 'conflict') {
    issues.push(`确定性层命中 ${detHigh.length} 项高风险但双模型结论冲突，需人工确认结论档位`);
  }
  if (!issues.length) issues.push('未发现明显程序设计缺陷，沿用确定性前置 + 双模型交叉检验流程。');
  return { round, issues, adjustments, checkedAt: new Date().toISOString() };
}

async function runAutoReview(taskId, options = {}) {
  const task = db.tasks.find((t) => t.id === taskId);
  if (!task || !db.settings.autoReviewEnabled) return;
  if (task.cancelRequested || task.status === 'cancelled') return;
  const caseObj = db.cases.find((c) => c.id === task.caseId);
  if (!caseObj) return;

  const round = Math.max(1, Number(options.round || (task.reviewRound || 0) + 1));
  const isRecheck = round > 1 || Boolean(options.recheck);
  const flowAudit = isRecheck ? (options.flowAudit || auditPreviousFlow(task, round)) : null;
  const prevReview = isRecheck ? (options.prevReview || task.autoReview || null) : null;

  task.autoStatus = 'running';
  task.status = 'assigned';
  task.autoStartedAt = new Date().toISOString();
  task.checkpoints = Object.assign({}, task.checkpoints || {}, {
    stage: 'extract', queuedAt: task.checkpoints?.queuedAt || task.autoStartedAt,
    autoRecoverCount: task.checkpoints?.autoRecoverCount || 0,
  });
  persist('tasks');
  if (folderWatcher) folderWatcher.onTaskRunning(taskId);
  const texts = [];
  for (const file of task.sourceFiles || []) {
    const extracted = await extractTextFromFile(file.storedPath);
    if (extracted.text) texts.push(extracted.text);
  }
  const combined = texts.join('\n\n').slice(0, 40000) || `案件信息：${JSON.stringify(caseObj.fields || {})}`;
  if (task.checkpoints) { task.checkpoints.stage = 'deterministic'; task.checkpoints.extractedAt = new Date().toISOString(); }
  persist('tasks');
  const detectedDomain = reviewRules.detectDomain(combined);
  // 用户在「解析信息确认」中确认/更改的子领域优先于自动识别，保证确认结果真正生效
  const confirmedSubDomain = String(caseObj.fields?.subDomain || '').trim();
  const mappedDomainKey = SUBDOMAIN_TO_RULE_DOMAIN[confirmedSubDomain];
  if (mappedDomainKey) {
    detectedDomain.domain = mappedDomainKey;
    detectedDomain.label = confirmedSubDomain;
    detectedDomain.confirmedByUser = true;
  }
  // 拟递交/发文专利局：用户在表单中明确指定的优先，否则按文本特征识别
  const validJur = { CN: 1, US: 1, EP: 1, PCT: 1, JP: 1, KR: 1 };
  const explicitJur = String(caseObj.fields?.jurisdiction || task.jurisdiction || '').toUpperCase();
  const jurisdiction = validJur[explicitJur] ? explicitJur : reviewRules.detectJurisdiction(combined, caseObj.fields);
  const route = reviewRules.chooseModels({
    category: task.category, domain: detectedDomain.domain,
    jurisdiction, settings: db.settings,
  });
  // 用户在创建任务时指定的主审模型优先；复核模型自动错开，保证交叉检验有效
  if (task.analysisModel) {
    route.analysisModel = task.analysisModel;
    const pool = ['qwen3:14b', 'qwen2.5:14b', 'gemma4:12b', 'qwen3.5:9b', 'qwen3.5:27b-q4_K_M'];
    if (route.crossCheckModel === route.analysisModel) {
      route.crossCheckModel = pool.find((m) => m !== route.analysisModel) || route.crossCheckModel;
    }
    route.tier = reviewRules.modelTier(route.analysisModel);
  }
  // 再次执行：换用不同模型进行交叉检查（主审与复核均区别于上一轮）
  if (isRecheck && prevReview?.ruleMeta) {
    const prevAnalysis = prevReview.ruleMeta.analysisModel || route.analysisModel;
    const prevCross = prevReview.ruleMeta.crossCheckModel || route.crossCheckModel;
    const candidates = ['qwen3.5:27b-q4_K_M', 'qwen3:14b', 'qwen2.5:14b', 'gemma4:12b', 'qwen3.5:9b'];
    const altPool = candidates.filter((m) => m !== prevAnalysis);
    route.analysisModel = options.analysisModel || altPool[0] || route.analysisModel;
    route.crossCheckModel = options.crossCheckModel || candidates.find((m) => m !== route.analysisModel && m !== prevCross) || route.crossCheckModel;
    route.tier = reviewRules.modelTier(route.analysisModel);
  }
  // 模型白名单兜底：仅允许本机已安装且可稳定运行的模型，未知/未安装模型降级到 qwen3:14b。
  // 27B 已在白名单内（长推理走无 300s 限制的 http.request），可正常选用。
  if (!VRAM_SAFE_MODELS.has(route.analysisModel)) {
    pushTimeline(task, 'system', '模型保护·自动降级',
      `所选 ${route.analysisModel} 不在本机可运行模型清单内；已自动降级为 qwen3:14b 以保证任务完成`);
    route.analysisModel = 'qwen3:14b';
    if (route.crossCheckModel === route.analysisModel || !VRAM_SAFE_MODELS.has(route.crossCheckModel)) {
      route.crossCheckModel = 'qwen2.5:14b';
    }
    route.tier = reviewRules.modelTier(route.analysisModel);
  } else if (!VRAM_SAFE_MODELS.has(route.crossCheckModel)) {
    route.crossCheckModel = 'qwen2.5:14b';
  }
  pushTimeline(task, 'system', isRecheck ? `第${round}次审核开始（再次执行）` : '自动校验开始',
    `${route.analysisModel} 主审 + ${route.crossCheckModel} 复核（准确优先）${isRecheck ? '；已换用不同模型并复核上次流程' : ''}`);

  let maxChars = Number(db.settings.maxInputChars || (reviewRules.RULES?.modelRouting || {}).maxInputChars || 1600);
  if (isRecheck && maxChars < 1200) maxChars = 1200;
  const isApplication = task.category === '申请文件审核';
  // Within a small local context, prioritize abstract + claims + figure list + summary of invention
  // instead of blindly truncating after the front of the file.
  const reviewWindow = (text, cap) => {
    if (text.length <= cap) return text;
    const sections = [
      ['摘要', /说\s*明\s*书\s*摘\s*要|摘\s*要/],
      ['权利要求书', /权\s*利\s*要\s*求\s*书/],
      ['附图说明', /附\s*图\s*说\s*明/],
      ['发明内容', /发\s*明\s*内\s*容|实\s*用\s*新\s*型\s*内\s*容/],
      ['技术领域', /技\s*术\s*领\s*域/],
    ];
    const found = [];
    for (const [label, re] of sections) {
      const m = re.exec(text);
      if (m) found.push({ label, start: m.index });
    }
    found.sort((a, b) => a.start - b.start);
    if (!found.length) return text.slice(0, cap);
    const parts = found.map((s, i) => ({
      label: s.label,
      chunk: text.slice(s.start, i + 1 < found.length ? found[i + 1].start : Math.min(text.length, s.start + cap)),
    }));
    // Proportional budget: claims first, but never let one section eat the whole window.
    const weight = { '权利要求书': 0.45, '摘要': 0.20, '附图说明': 0.10, '发明内容': 0.15, '技术领域': 0.10 };
    const total = parts.reduce((sum, p) => sum + (weight[p.label] || 0.1), 0);
    let budget = cap;
    const out = [];
    for (const p of parts) {
      if (budget <= 80) break;
      const alloc = Math.max(120, Math.floor(cap * (weight[p.label] || 0.1) / total));
      const take = p.chunk.slice(0, Math.min(budget, alloc));
      if (take) { out.push(take); budget -= take.length; }
    }
    return out.join('\n\n').slice(0, cap);
  };
  // 翻译与校对：先解析技术领域 → 查本地专业词库覆盖 → 未覆盖则记录并建议同步资源
  let glossaryCheck = null;
  if (task.category === '翻译审核' || task.category === '翻译校对') {
    glossaryCheck = techGlossary.detectTechDomain(combined);
    const cov = techGlossary.coverageForDomain(combined, glossaryCheck.domain);
    glossaryCheck = Object.assign({}, glossaryCheck, cov);
    const rec = techGlossary.recordTermsFromText(combined, `案件审核 ${caseObj.caseNo}`);
    glossaryCheck.iteratedTerms = rec.added;
    if (cov.needsSync) {
      pushTimeline(task, 'system', '词库覆盖偏低', `${cov.coverageSummary}；建议同步：${(cov.suggestedResources || []).join('；')}`);
    }
  }

  const isTranslation = task.category === '翻译审核' || task.category === '翻译校对';
  const isResponse = task.category === '通知书答复审核';
  const formChecklist = workflowRules.formChecklistFor(task.category);
  const substantiveChecklist = workflowRules.substantiveChecklistFor(task.category);

  // 确定性前置层（形式问题必审 + 可核实事实锚点），三类子工作流全部执行
  let deterministic = null;
  if (isApplication) {
    deterministic = await runPatentChecks(combined, jurisdiction, detectedDomain.domain);
  } else {
    const wf = await runWorkflowChecks(combined, task.category, jurisdiction);
    deterministic = {
      issues: wf.issues || [],
      formConclusions: wf.formConclusions || [],
      stats: wf.stats || {},
      expressionInventory: null,
      error: wf.error || '',
    };
  }
  const detIssuesForPrompt = (deterministic?.issues || []).slice(0, 10)
    .map((i) => `- [确定性/${i.ruleId || ''}/${i.checkType || '形式问题'}/${i.severity || ''}] ${String(i.description || '').slice(0, 110)}${i.evidence ? '｜证据:' + String(i.evidence).slice(0, 50) : ''}`)
    .join('\n') || '- 无确定性命中';
  // 结构化表达式清单（申请文件）附加到确定性摘要，避免重复长提示
  const detSummary = isApplication && deterministic?.expressionInventory
    ? detIssuesForPrompt + '\n' + (reviewRules.compactExpression
      ? reviewRules.compactExpression(deterministic.expressionInventory)
      : '')
    : detIssuesForPrompt;
  if (task.checkpoints) { task.checkpoints.stage = 'models'; task.checkpoints.deterministicAt = new Date().toISOString(); }
  persist('tasks');

  // 子领域专业词库命中术语 + 领域词库对照
  let glossaryTerms = [];
  if (glossaryCheck) {
    glossaryTerms = (glossaryCheck.matchedTerms || []).slice(0, 40);
    const domainGlossary = reviewRules.glossaryFor(glossaryCheck.domain) || {};
    for (const [zh, en] of Object.entries(domainGlossary)) {
      if (glossaryTerms.length >= 40) break;
      glossaryTerms.push(`${zh}=${en}`);
    }
  }

  // 三类子工作流差异化提示词：形式必审 + 实质审查 + 法域/信达雅/通知书答复法规
  // 叠加知识库已审核涉外规则（foreign=true），保留既有规则资产
  let prompt = workflowRules.buildWorkflowPrompt({
    category: task.category, jurisdiction, domain: detectedDomain.domain,
    domainLabel: confirmedSubDomain || detectedDomain.label, tier: route.tier,
    formChecklist, substantiveChecklist, glossaryTerms, deterministicSummary: detSummary,
    extraRules: buildForeignRulesPrompt(task.category),
  }) + (isApplication
    ? '（以下为按摘要/权利要求书/附图说明优先抽取的节选，非全文；全文形式表达、清楚完整与前后一致已由确定性层覆盖，请勿将节选截断误判为缺件或内容不完整）\n' + reviewWindow(combined, maxChars)
    : combined.slice(0, maxChars));
  // 再次执行：把原始文件（节选）+ 上一次审核结果一并交给新模型复核
  if (isRecheck && prevReview) {
    const prevIssues = (prevReview.mergedIssues || []).slice(0, 12)
      .map((i) => `- [${i.ruleId || i.source || ''}/${i.severity || ''}] ${String(i.description || '').slice(0, 140)}`).join('\n') || '- 无';
    const auditTxt = (flowAudit?.issues || []).map((x) => `- ${x}`).join('\n');
    prompt += `\n\n【再次执行说明·第${round}次审核】\n请重新核查原始文件内容，并对照上一次审核结论（${prevReview.finalResult || '未知'}）与其问题清单，重点复核上次的误报/漏报/待人工裁决项，独立给出本轮结论。\n【上一次流程自查发现】\n${auditTxt}\n【上一次审核问题清单】\n${prevIssues}\n`;
  }

  // 暂停等待：若任务被暂停，则在此轮询等待恢复或终止（最长等待，避免永久阻塞）
  const waitWhilePaused = async () => {
    const deadline = Date.now() + 30 * 60 * 1000; // 最多等待 30 分钟
    while (task.paused && !task.cancelRequested && task.status !== 'cancelled') {
      if (Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 2000));
    }
  };
  await waitWhilePaused();
  if (task.cancelRequested || task.status === 'cancelled') {
    task.autoStatus = 'cancelled';
    persist('tasks');
    return;
  }

  const localRaw = await ollamaGenerate(route.analysisModel, prompt, true);
  const local = jsonFromText(localRaw) || { result: '无法判断', issues: [], summary: '主审模型未返回结构化结论' };
  if (task.checkpoints) { task.checkpoints.stage = 'cross'; task.checkpoints.localAt = new Date().toISOString(); }
  persist('tasks');
  // Focused review verifies the issue list instead of re-reading the full document:
  // smaller prompt, fewer tokens, no repeated long-context pass on 6GB VRAM.
  // 三类子工作流统一本地双模型交叉检验：聚焦问题清单核验，避免长上下文重复与案件材料外传
  const focusedCross = String(db.settings.crossCheckMode || 'focused') !== 'full';
  const crossPrompt = focusedCross ? buildFocusedCrossPrompt(local, deterministic, jurisdiction) : prompt;
  const crossRaw = await ollamaGenerate(route.crossCheckModel, crossPrompt, true);
  const cross = jsonFromText(crossRaw) || { result: '无法判断', issues: [], summary: '复核模型未返回结构化结论' };
  if (task.checkpoints) { task.checkpoints.stage = 'report'; task.checkpoints.crossAt = new Date().toISOString(); }
  persist('tasks');

  let crossCheckStatus = 'local_only';
  let finalResult = local.result || '无法判断';
  let deepResult = null;
  const differences = [];
  const detIssues = deterministic?.issues || [];
  const detHigh = detIssues.filter((i) => i.severity === '高');

  if (cross.result === local.result) {
    crossCheckStatus = 'consistent';
    finalResult = local.result;
    if (detHigh.length && finalResult === '通过') {
      finalResult = '需修改';
      differences.push(`确定性校验命中 ${detHigh.length} 项高风险，自动降级为需修改`);
    }
  } else {
    crossCheckStatus = 'conflict';
    finalResult = '需人工复核';
    differences.push(`双模型结论不一致：主审(${route.analysisModel})=${local.result}，复核(${route.crossCheckModel})=${cross.result}`);
  }
  // Classify every issue by agreement level instead of blindly unioning both models.
  const normIssue = (i) => String(i?.description || '').replace(/[\s，。；、：:]/g, '').slice(0, 40);
  const localMap = new Map((local.issues || []).filter(i => i && i.description).map(i => [normIssue(i), i]));
  const crossMap = new Map((cross.issues || []).filter(i => i && i.description).map(i => [normIssue(i), i]));
  const consensus = [], localOnly = [], crossOnly = [], rejected = [];
  for (const [key, i] of localMap) {
    if (crossMap.has(key)) consensus.push({ ...i, verdict: crossMap.get(key).verdict || '成立' });
    else localOnly.push({ ...i, verdict: '仅主审' });
  }
  for (const [key, i] of crossMap) {
    if (localMap.has(key)) continue;
    if (i.verdict === '误报') rejected.push(i);
    else crossOnly.push({ ...i, verdict: '仅复核' });
  }
  if (focusedCross) {
    differences.push(`双模型核验：一致 ${consensus.length} 项；仅主审 ${localOnly.length} 项；仅复核 ${crossOnly.length} 项；复核判误报 ${rejected.length} 项`);
  } else {
    const localIssueText = (local.issues || []).map((i) => i.description).sort().join('|');
    const crossIssueText = (cross.issues || []).map((i) => i.description).sort().join('|');
    if (localIssueText !== crossIssueText) differences.push('双模型问题清单不一致');
  }

  // Optional online arbiter ONLY on conflict and when explicitly enabled (sensitive case data stays local by default).
  if (crossCheckStatus === 'conflict' && db.settings.onlineArbiterEnabled) {
    const deep = await deepseekGenerate(prompt);
    if (deep.available && deep.text) {
      deepResult = jsonFromText(deep.text) || { result: '无法判断', issues: [], summary: '线上裁决未返回结构化结论' };
      differences.push(`线上裁决意见：${deepResult.result}；${String(deepResult.summary || '').slice(0, 200)}`);
    }
  }

  const seenIssue = new Set();
  const mergedIssues = [];
  const pushIssue = (i, source, confirmation, status) => {
    if (!i || !String(i.description || '').trim()) return;
    const key = `${i.ruleId || ''}:${String(i.description || '').slice(0, 60)}`;
    if (seenIssue.has(key)) return;
    seenIssue.add(key);
    mergedIssues.push({ ...i, source, confirmation, status });
  };
  for (const i of detIssues) pushIssue(i, '确定性层', '确定性事实', detHigh.includes(i) ? '高风险' : '确认');
  for (const i of consensus) pushIssue(i, '双模型', '双模型一致', '确认');
  for (const i of localOnly) pushIssue(i, '主审', '仅主审', '待人工裁决');
  for (const i of crossOnly) pushIssue(i, '复核', '仅复核', '待人工裁决');
  for (const i of rejected) pushIssue(i, '复核', '复核判误报', '待人工裁决（复核认为误报）');

  task.autoReview = {
    round,
    flowAudit,
    glossaryCheck,
    local,
    crossCheck: cross,
    deepseek: deepResult,
    deterministic,
    formChecklist,
    substantiveChecklist,
    formConclusions: deterministic?.formConclusions || [],
    workflowBasis: workflowRules.profileBasis(task.category),
    jurisdictionInfo: workflowRules.getOfficeActionRules().jurisdictions?.[jurisdiction] || null,
    expressionInventory: deterministic?.expressionInventory || null,
    mergedIssues,
    consensusIssues: consensus,
    pendingIssues: [...localOnly, ...crossOnly, ...rejected],
    crossCheckMode: focusedCross ? 'focused' : 'full',
    crossCheckStatus,
    differences,
    finalResult,
    completedAt: new Date().toISOString(),
    ruleMeta: {
      rulesVersion: reviewRules.RULES.version || '0.0.0',
      domain: detectedDomain.label,
      domainEvidence: detectedDomain.hits,
      jurisdiction,
      modelTier: `L${route.tier}`,
      analysisModel: route.analysisModel,
      crossCheckModel: route.crossCheckModel,
      crossCheckMode: focusedCross ? 'focused' : 'full',
      onlineRole: route.onlineRole,
      accuracyFirst: route.accuracyFirst,
      deterministicFirst: route.deterministicFirst,
    },
  };
  task.autoFinishedAt = task.autoReview.completedAt;
  task.autoStatus = 'completed';
  task.finalResult = finalResult;
  if (task.manualStatus === 'submitted' || task.manualStatus === 'skipped') {
    task.status = 'completed';
    task.completedAt = new Date().toISOString();
  } else {
    task.status = 'waiting_manual';
  }
  pushTimeline(task, 'system', isRecheck ? `第${round}次审核完成` : '自动校验完成', `交叉检验：${crossCheckStatus}；确定性命中：${detIssues.length}；结论：${finalResult}`);

  // 生成审核报告 Word 文件（案号+模型+延续序号+时间）
  task.reviewRound = round;
  const outputSeq = Number(task.lineage?.seq) || round;
  const reportPayload = {
    caseId: caseObj.id,
    caseNo: caseObj.caseNo,
    outputSeq,
    roundLabel: taskLineage.seqLabel(outputSeq),
    docTitle: `${caseObj.caseNo} ${taskLineage.seqLabel(outputSeq)}审核报告`,
    subtitle: `${task.category} · ${detectedDomain.label} · ${jurisdiction} · 规则 v${reviewRules.RULES.version}`,
    taskTitle: task.title,
    category: task.category,
    analysisModel: `${route.analysisModel}（${modelTag(route.analysisModel)}）`,
    crossCheckModel: `${route.crossCheckModel}（${modelTag(route.crossCheckModel)}）`,
    domain: `${detectedDomain.label} / ${glossaryCheck?.domainLabel || detectedDomain.label}`,
    jurisdiction,
    rulesVersion: reviewRules.RULES.version || '0.0.0',
    createdAt: new Date().toLocaleString('zh-CN', { hour12: false }),
    finalResult,
    flowAudit,
    glossaryCheck,
    crossCheckStatus,
    differences,
    localSummary: String(local.summary || '').slice(0, 600),
    crossSummary: String(cross.summary || '').slice(0, 600),
    formConclusion: String(local.formConclusion || '').slice(0, 800),
    formChecklist,
    substantiveChecklist,
    formConclusions: deterministic?.formConclusions || [],
    workflowBasis: workflowRules.profileBasis(task.category),
    jurisdictionInfo: workflowRules.getOfficeActionRules().jurisdictions?.[jurisdiction] || null,
    issues: mergedIssues,
  };
  // 断点缓存：报告生成前落盘，若中断可从报告断点直接补生成，无需重跑模型
  writeCheckpointPayload(task.id, reportPayload);
  const reportFile = await generateReviewDocx(caseObj.caseNo, round, route.analysisModel, reportPayload);
  if (reportFile) {
    clearCheckpointPayload(task.id);
    if (task.checkpoints) { task.checkpoints.stage = 'ingested'; task.checkpoints.reportAt = new Date().toISOString(); }
    task.reviewOutputs = (task.reviewOutputs || []).filter((o) => o.round !== round);
    task.reviewOutputs.push({
      round, label: roundLabel(round), model: modelTag(route.analysisModel),
      name: reportFile.name, size: reportFile.size, createdAt: new Date().toISOString(),
      finalResult, caseId: caseObj.id,
    });
    task.reviewOutputs.sort((a, b) => a.round - b.round);
    pushTimeline(task, 'system', '生成审核报告', reportFile.name);
  }
  // 大模型初稿完成 → 生成复核人侧「复核任务」（含原文件、处理要求、起止时间、模型、初步产出与问题清单）
  if (task.reviewerId) {
    const rt = reviewTasks.buildReviewTask({
      task, caseObj, autoReview: task.autoReview, reportFile,
      startedAt: task.autoStartedAt || task.createdAt, completedAt: task.autoFinishedAt,
      crossCheckModel: route.crossCheckModel,
    });
    db.reviewTasks = (db.reviewTasks || []).filter((x) => x.taskId !== task.id);
    db.reviewTasks.push(rt);
    task.reviewTaskId = rt.id;
    task.reviewStatus = 'ready';
    pushTimeline(task, 'system', '复核初稿就绪', `已生成 ${rt.issues.length} 项问题清单，等待复核人 ${rt.reviewerName || ''} 确认`);
    persist('reviewTasks');
    addNotification([task.reviewerId], '复核任务已就绪', `任务「${task.title}」大模型初稿已完成，请在「复核任务」中确认问题清单`, task.id, `review_ready_${task.id}`);
  }
  persist('tasks');
  // 审核完成并入案例集（结构化数据直接分类，无需额外模型推理）
  ingestReviewToLibrary(task, caseObj, task.autoReview, finalResult, reportFile ? reportFile.name : '');
  const userIds = [task.ownerId, task.assigneeId, ...db.users.filter((u) => u.role === 'verifier').map((u) => u.id)];
  addNotification(userIds, '自动校验完成', `任务「${task.title}」自动校验完成：${finalResult}`, task.id);
  addAudit({ id: 'system', name: 'system', role: 'system' }, 'model_review_completed', {
    taskId: task.id, caseNo: task.caseNo, analysisModel: route.analysisModel,
    crossCheckModel: route.crossCheckModel, crossCheckStatus, finalResult,
    issues: (task.autoReview?.mergedIssues || []).length, reviewTaskId: task.reviewTaskId || null,
  });
  if (folderWatcher && task.source === 'folder') {
    folderWatcher.onTaskComplete(taskId, {
      finalResult,
      summary: `确定性命中 ${detIssues.length} 项；交叉检验 ${crossCheckStatus}`,
      issues: mergedIssues,
    });
  }
}

// ---- 断点缓存与自动恢复（无最终产出时回到断点继续或重新开始）----
const CHECKPOINT_DIR = path.join(UPLOADS_DIR, '.checkpoints');
function checkpointPayloadPath(taskId) {
  return path.join(CHECKPOINT_DIR, `${String(taskId).replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
}
function writeCheckpointPayload(taskId, payload) {
  try {
    fs.mkdirSync(CHECKPOINT_DIR, { recursive: true });
    fs.writeFileSync(checkpointPayloadPath(taskId), JSON.stringify({
      taskId, savedAt: new Date().toISOString(), payload,
    }, null, 2), 'utf8');
  } catch (err) { log('WARN', `断点缓存写入失败 ${taskId}: ${err.message}`); }
}
function readCheckpointPayload(taskId) {
  try {
    const p = checkpointPayloadPath(taskId);
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (_) { return null; }
}
function clearCheckpointPayload(taskId) {
  try { fs.unlinkSync(checkpointPayloadPath(taskId)); } catch (_) { /* ignore */ }
}

// 从报告断点继续：复用已缓存的报告 payload 直接补生成 Word，无需重跑模型
async function resumeReportFromCheckpoint(task) {
  const cached = readCheckpointPayload(task.id);
  if (!cached || !cached.payload) return false;
  const payload = cached.payload;
  const caseObj = db.cases.find((c) => c.id === task.caseId);
  if (!caseObj) return false;
  const round = Number(task.reviewRound || payload.outputSeq || 1);
  const analysisModel = String(payload.analysisModel || task.analysisModel || 'qwen3:14b').split('（')[0];
  const reportFile = await generateReviewDocx(caseObj.caseNo, round, analysisModel, payload);
  if (!reportFile) return false;
  clearCheckpointPayload(task.id);
  task.reviewOutputs = (task.reviewOutputs || []).filter((o) => o.round !== round);
  task.reviewOutputs.push({
    round, label: roundLabel(round), model: modelTag(analysisModel),
    name: reportFile.name, size: reportFile.size, createdAt: new Date().toISOString(),
    finalResult: payload.finalResult || task.finalResult || '', caseId: caseObj.id,
  });
  task.reviewOutputs.sort((a, b) => a.round - b.round);
  task.autoStatus = 'completed';
  if (task.status === 'failed' || task.status === 'running' || task.status === 'assigned') {
    task.status = task.manualStatus === 'submitted' || task.manualStatus === 'skipped' ? 'completed' : 'waiting_manual';
  }
  task.autoError = null;
  if (task.checkpoints) { task.checkpoints.stage = 'ingested'; task.checkpoints.reportAt = new Date().toISOString(); }
  pushTimeline(task, 'system', '断点恢复·补生成报告', reportFile.name);
  persist('tasks');
  ingestReviewToLibrary(task, caseObj, task.autoReview, payload.finalResult || task.finalResult || '', reportFile.name);
  const userIds = [task.ownerId, task.assigneeId, ...db.users.filter((u) => u.role === 'verifier').map((u) => u.id)];
  addNotification(userIds, '断点恢复完成', `任务「${task.title}」已从断点补生成审核报告`, task.id);
  return true;
}

// 断点巡检：扫描所有任务流，对无最终产出的中断任务自动回到断点继续或重新开始
let recoveryRunning = false;
const MAX_AUTO_RECOVER = 3;
async function runBreakpointRecovery(manual = false) {
  // 恢复动作仅「入队」或「补生成报告」，与串行队列不冲突，故不因 modelRunning 跳过
  if (recoveryRunning) return { scanned: 0, recovered: [], skipped: 0, busy: true };
  recoveryRunning = true;
  const recovered = [];
  let skipped = 0;
  try {
    const broken = taskRecovery.scanBreakpoints({
      tasks: db.tasks, graphTranslations: db.graphTranslations,
      caseLibrary: db.caseLibrary, uploadsDir: UPLOADS_DIR,
    });
    for (const b of broken) {
      try {
        if (b.kind === 'review') {
          const task = db.tasks.find((t) => t.id === b.id);
          if (!task) continue;
          const cp = task.checkpoints || (task.checkpoints = {});
          cp.autoRecoverCount = Number(cp.autoRecoverCount || 0);
          if (cp.autoRecoverCount >= MAX_AUTO_RECOVER) {
            skipped += 1;
            // 达上限后不再静默跳过：时间线 + 通知明确告知需人工介入及可能原因
            if (!cp.notifyRecoverLimit) {
              cp.notifyRecoverLimit = true;
              pushTimeline(task, 'system', '自动恢复已达上限', `${b.reason}；已连续自动恢复 ${cp.autoRecoverCount} 次仍未成功，暂停自动重跑，请检查本地模型服务后手动点「重新执行」或改用本机稳定模型`);
              addNotification([task.ownerId, ...db.users.filter((u) => u.role === 'super_admin').map((u) => u.id)],
                '任务自动恢复已达上限', `任务「${task.title}」多次自动恢复失败（${task.autoError || '未知错误'}），已暂停自动重跑，请手动重新执行或检查本地模型服务`,
                task.id, `recover_limit_${task.id}_${cp.autoRecoverCount}`);
              persist('tasks');
            }
            continue;
          }
          if (b.action === 'resume_report' && readCheckpointPayload(task.id)) {
            const ok = await resumeReportFromCheckpoint(task);
            if (ok) {
              cp.autoRecoverCount = 0;
              recovered.push({ kind: 'review', id: task.id, action: 'resume_report', caseNo: task.caseNo });
              addAudit({ id: 'system', name: '断点恢复', role: 'system' }, 'breakpoint_recover', { taskId: task.id, action: 'resume_report' });
            }
          } else {
            cp.autoRecoverCount += 1;
            cp.queuedAt = new Date().toISOString();
            resetForRerun(task);
            task.checkpoints = cp;
            pushTimeline(task, 'system', '断点恢复·重新开始', `${b.reason}（自动恢复 ${cp.autoRecoverCount}/${MAX_AUTO_RECOVER}）`);
            persist('tasks');
            addAudit({ id: 'system', name: '断点恢复', role: 'system' }, 'breakpoint_recover', { taskId: task.id, action: 'restart', reason: b.reason });
            if (db.settings.autoReviewEnabled) enqueueAnalysis(task.id);
            recovered.push({ kind: 'review', id: task.id, action: 'restart', caseNo: task.caseNo });
          }
        } else if (b.kind === 'graph') {
          const job = db.graphTranslations.find((j) => j.id === b.id);
          if (!job) continue;
          job.status = 'queued';
          job.progress = 0;
          job.error = '';
          job.stage = '断点恢复·重新开始';
          job.updatedAt = new Date().toISOString();
          persist('graphTranslations');
          insertModelJob({
            kind: 'graph', taskId: job.id, title: job.title, caseNo: '', deadline: null,
            run: () => graphTranslation.retryRun(job.id), resolve: () => {}, reject: () => {},
          });
          addAudit({ id: 'system', name: '断点恢复', role: 'system' }, 'breakpoint_recover', { jobId: job.id, action: 'graph_restart' });
          recovered.push({ kind: 'graph', id: job.id, action: 'graph_restart' });
        } else if (b.kind === 'case_library') {
          const entry = db.caseLibrary.find((e) => e.id === b.id);
          if (!entry) continue;
          entry.classificationStatus = 'deterministic';
          entry.classificationStartedAt = null;
          persist('caseLibrary');
          recovered.push({ kind: 'case_library', id: entry.id, action: 'case_class_restart' });
        }
      } catch (err) {
        log('ERROR', `断点恢复失败 ${b.kind}/${b.id}: ${err.message}`);
        skipped += 1;
      }
    }
    if (recovered.length) log('INFO', `断点巡检恢复 ${recovered.length} 项（扫描 ${broken.length} 项异常）`);
    return { scanned: broken.length, recovered, skipped, manual };
  } finally {
    recoveryRunning = false;
  }
}

function pushTimeline(task, actorId, action, detail) {
  const actor = db.users.find((u) => u.id === actorId);
  task.timeline = task.timeline || [];
  task.timeline.push({
    id: uid('e'),
    at: new Date().toISOString(),
    actorId: actorId || null,
    actorName: actor ? actor.name : (actorId === 'system' ? '系统' : String(actorId || '未知')),
    action,
    detail: String(detail || '').slice(0, 1000),
  });
}

function assignReviewer(category) {
  const candidates = db.users.filter((u) => u.status === 'active' && u.role === 'auditor' && (u.qualifications || []).includes(category));
  if (!candidates.length) return null;
  const loads = candidates.map((u) => ({
    user: u,
    load: db.tasks.filter((t) => t.assigneeId === u.id && !isTerminal(t)).length,
  }));
  loads.sort((a, b) => a.load - b.load || a.user.username.localeCompare(b.user.username));
  return loads[0].user;
}

function runReminders() {
  const changed = [];
  for (const task of db.tasks) {
    if (isTerminal(task)) continue;
    const left = daysLeft(task);
    if (left == null || !db.settings.reminderDays.includes(left)) continue;
    const key = `${task.id}:${left}`;
    const recipients = [task.ownerId, task.assigneeId, ...db.users.filter((u) => ['verifier', 'super_admin'].includes(u.role)).map((u) => u.id)];
    const before = db.notifications.length;
    addNotification(recipients, '任务到期提醒', `任务「${task.title}」距期限还有 ${left} 天`, task.id, key);
    if (db.notifications.length > before) changed.push(task.id);
  }
  if (changed.length) log('INFO', `Reminders generated for ${changed.length} tasks`);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
};

function serveStatic(res, filePath) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
}

async function handleApi(req, res, pathname, method) {
  const body = method === 'POST' || method === 'PATCH' || method === 'PUT' ? await readBody(req) : {};
  req._auditBodyKeys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
  let parsed = null;
  try { parsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`); } catch (_) { /* ignore */ }

  if (pathname === '/api/login' && method === 'POST') {
    const username = String(body.username || '').trim().toLowerCase();
    const user = db.users.find((u) => u.username.toLowerCase() === username && u.status === 'active');
    if (!user || !verifyPassword(String(body.password || ''), user.salt, user.passwordHash)) {
      addAudit(user, 'login_failed', { username, reason: user ? '密码错误' : '用户不存在' });
      return sendJson(res, 401, { error: '用户名或密码错误', code: 'LOGIN_FAILED' });
    }
    req._auditUser = user;
    const token = crypto.randomBytes(32).toString('hex');
    db.sessions = db.sessions.filter((s) => s.expiresAt > Date.now());
    db.sessions.push({ token, userId: user.id, createdAt: Date.now(), expiresAt: Date.now() + 7 * 24 * 3600 * 1000 });
    persist('sessions');
    user.lastLoginAt = new Date().toISOString();
    persist('users');
    addAudit(user, 'login', { method: 'password' });
    const cookie = `swsid=${token}.${signToken(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 3600}`;
    return sendJson(res, 200, { user: publicUser(user), mustChangePassword: user.mustChangePassword }, { 'Set-Cookie': cookie });
  }

  if (pathname === '/api/logout' && method === 'POST') {
    const logoutUser = getSessionUser(req);
    const cookies = parseCookies(req);
    const token = (cookies.swsid || '').split('.')[0];
    db.sessions = db.sessions.filter((s) => s.token !== token);
    persist('sessions');
    addAudit(logoutUser, 'logout', {});
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'swsid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' });
  }

  if (pathname === '/api/me' && method === 'GET') {
    const user = requireAuth(req, res, { allowPasswordChange: true });
    if (!user) return;
    return sendJson(res, 200, { user: publicUser(user) });
  }

  if (pathname === '/api/change-password' && method === 'POST') {
    const user = requireAuth(req, res, { allowPasswordChange: true });
    if (!user) return;
    if (!verifyPassword(String(body.oldPassword || ''), user.salt, user.passwordHash)) {
      addAudit(user, 'change_password_failed', { reason: '旧密码不正确' });
      return sendJson(res, 400, { error: '旧密码不正确', code: 'OLD_PASSWORD_WRONG' });
    }
    const newPassword = String(body.newPassword || '');
    const confirm = String(body.confirmPassword || '');
    if (newPassword.length < 8) return sendJson(res, 400, { error: '新密码至少 8 位' });
    if (newPassword !== confirm) return sendJson(res, 400, { error: '两次输入的新密码不一致' });
    const pw = hashPassword(newPassword);
    user.salt = pw.salt;
    user.passwordHash = pw.hash;
    user.mustChangePassword = false;
    user.passwordChangedAt = new Date().toISOString();
    persist('users');
    addAudit(user, 'change_password', {});
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/register' && method === 'POST') {
    const name = String(body.name || '').trim();
    const username = String(body.username || '').trim().toLowerCase() || String(body.pinyin || '').trim().toLowerCase();
    const department = String(body.department || '').trim();
    const phone = String(body.phone || '').trim();
    const email = String(body.email || '').trim();
    const password = String(body.password || '');
    if (!name || !username || !department || !phone || !email || password.length < 8) {
      return sendJson(res, 400, { error: '请完整填写姓名、用户名、部门、电话、邮箱和密码（至少8位）' });
    }
    if (!/^[a-z][a-z0-9_]{2,29}$/.test(username)) return sendJson(res, 400, { error: '用户名须为3-30位小写拼音/字母数字，且以字母开头' });
    if (db.users.some((u) => u.username.toLowerCase() === username) || db.registrations.some((r) => r.username.toLowerCase() === username && r.status === 'pending')) {
      return sendJson(res, 400, { error: '用户名已存在或正在审核' });
    }
    const pw = hashPassword(password);
    db.registrations.push({
      id: uid('reg'),
      name, username, department, phone, email,
      salt: pw.salt, passwordHash: pw.hash,
      status: 'pending',
      createdAt: new Date().toISOString(),
      reviewedAt: null,
      reviewedBy: null,
    });
    persist('registrations');
    return sendJson(res, 200, { ok: true, message: '注册申请已提交，请等待超级管理员审核' });
  }

  if (pathname === '/api/reset-request' && method === 'POST') {
    const identifier = String(body.identifier || '').trim().toLowerCase();
    const user = db.users.find((u) => u.username.toLowerCase() === identifier || (u.email && u.email.toLowerCase() === identifier));
    if (!user) return sendJson(res, 404, { error: '未找到对应用户' });
    db.resets.push({
      id: uid('rst'),
      userId: user.id,
      username: user.username,
      name: user.name,
      reason: String(body.reason || '').slice(0, 300),
      status: 'pending',
      createdAt: new Date().toISOString(),
    });
    persist('resets');
    addNotification(db.users.filter((u) => u.role === 'super_admin').map((u) => u.id), '密码重置申请', `${user.name}（${user.username}）申请重置密码`, null);
    return sendJson(res, 200, { ok: true, message: '重置申请已提交，请联系超级管理员处理' });
  }

  if (pathname === '/api/categories' && method === 'GET') {
    const user = requireAuth(req, res, { allowPasswordChange: true });
    if (!user) return;
    return sendJson(res, 200, { categories: db.settings.categories });
  }

  // 复核人队列（固定优先顺序 + 代理一处/二处其他人员 + 朱正强）
  if (pathname === '/api/reviewers' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    return sendJson(res, 200, { items: reviewRoster.orderedReviewers(db.users) });
  }

  function canAccessReviewTask(user, rt) {
    if (!rt) return false;
    if (['super_admin', 'verifier'].includes(user.role)) return true;
    return rt.reviewerId === user.id || rt.ownerId === user.id;
  }
  function generateReviewCheckDocx(rt, task) {
    const resultsDir = path.join(UPLOADS_DIR, rt.caseId, 'results');
    fs.mkdirSync(resultsDir, { recursive: true });
    const name = `${safeFileName(rt.caseNo || 'CASE')}_复核意见_${stampNow()}.docx`;
    const outPath = path.join(resultsDir, name);
    const tmpDir = path.join(UPLOADS_DIR, '.parse-tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const payloadPath = path.join(tmpDir, `${uid('rvp')}.json`);
    fs.writeFileSync(payloadPath, JSON.stringify(reviewTasks.buildReviewPayload(rt, task)), 'utf8');
    const r = spawnSync(PYTHON_BIN, [path.join(APP_DIR, 'make_review_check_docx.py'), payloadPath, outPath], { cwd: APP_DIR, encoding: 'utf8' });
    try { fs.unlinkSync(payloadPath); } catch (_) {}
    if (r.status !== 0 || !fs.existsSync(outPath)) {
      log('ERROR', `复核意见书生成失败: ${String(r.stderr || r.stdout || '').slice(0, 400)}`);
      return null;
    }
    return { name, size: fs.statSync(outPath).size, path: outPath };
  }
  function reviewTaskView(rt) {
    const conf = rt.confirmations || {};
    const issues = rt.issues || [];
    const confirmedCount = issues.filter((i) => conf[i.id] && conf[i.id].confirmed !== undefined && conf[i.id].confirmed !== null).length;
    return Object.assign({}, rt, {
      issueCount: issues.length,
      formCount: issues.filter((i) => i.type === '形式问题').length,
      substantiveCount: issues.filter((i) => i.type === '实质问题').length,
      confirmedCount,
    });
  }

  if (pathname === '/api/review-tasks' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const mine = new URL(req.url, 'http://x').searchParams.get('mine') === 'true';
    let items = (db.reviewTasks || []).filter((rt) => canAccessReviewTask(user, rt));
    if (mine) items = items.filter((rt) => rt.reviewerId === user.id);
    items = items.map(reviewTaskView).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return sendJson(res, 200, { items });
  }

  const rtMatch = pathname.match(/^\/api\/review-tasks\/([^/]+)$/);
  if (rtMatch && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const rt = (db.reviewTasks || []).find((x) => x.id === rtMatch[1]);
    if (!canAccessReviewTask(user, rt)) return sendJson(res, 404, { error: '复核任务不存在或无权访问' });
    return sendJson(res, 200, { reviewTask: reviewTaskView(rt) });
  }

  const rtDraftMatch = pathname.match(/^\/api\/review-tasks\/([^/]+)\/draft$/);
  if (rtDraftMatch && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    const rt = (db.reviewTasks || []).find((x) => x.id === rtDraftMatch[1]);
    if (!rt || (rt.reviewerId !== user.id && user.role !== 'super_admin')) return sendJson(res, 403, { error: '该复核任务不属于你' });
    if (rt.state === 'submitted') return sendJson(res, 400, { error: '复核已提交，不可再修改缓存' });
    if (body.confirmations && typeof body.confirmations === 'object') {
      const known = new Set((rt.issues || []).map((i) => i.id));
      const merged = Object.assign({}, rt.confirmations || {});
      for (const [k, v] of Object.entries(body.confirmations)) {
        if (!known.has(k) || !v || typeof v !== 'object') continue;
        merged[k] = {
          confirmed: v.confirmed === true ? true : v.confirmed === false ? false : null,
          note: String(v.note || '').slice(0, 4000),
          updatedAt: new Date().toISOString(),
        };
      }
      rt.confirmations = merged;
    }
    if (body.reviewConclusion !== undefined) rt.reviewConclusion = String(body.reviewConclusion || '').slice(0, 1000);
    if (body.reviewOpinion !== undefined) rt.reviewOpinion = String(body.reviewOpinion || '').slice(0, 8000);
    if (rt.state === 'ready') rt.state = 'in_progress';
    rt.updatedAt = new Date().toISOString();
    persist('reviewTasks');
    addAudit(user, 'review_task_draft', { reviewTaskId: rt.id, taskId: rt.taskId, keys: Object.keys(body.confirmations || {}).length });
    return sendJson(res, 200, { reviewTask: reviewTaskView(rt) });
  }

  const rtSubmitMatch = pathname.match(/^\/api\/review-tasks\/([^/]+)\/submit$/);
  if (rtSubmitMatch && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    const rt = (db.reviewTasks || []).find((x) => x.id === rtSubmitMatch[1]);
    if (!rt || (rt.reviewerId !== user.id && user.role !== 'super_admin')) return sendJson(res, 403, { error: '该复核任务不属于你' });
    if (rt.state === 'submitted') return sendJson(res, 400, { error: '复核已提交' });
    const task = db.tasks.find((t) => t.id === rt.taskId);
    if (!task) return sendJson(res, 404, { error: '关联任务不存在' });
    if (body.confirmations && typeof body.confirmations === 'object') {
      const known = new Set((rt.issues || []).map((i) => i.id));
      const merged = Object.assign({}, rt.confirmations || {});
      for (const [k, v] of Object.entries(body.confirmations)) {
        if (!known.has(k) || !v || typeof v !== 'object') continue;
        merged[k] = {
          confirmed: v.confirmed === true ? true : v.confirmed === false ? false : null,
          note: String(v.note || '').slice(0, 4000),
          updatedAt: new Date().toISOString(),
        };
      }
      rt.confirmations = merged;
    }
    if (body.reviewConclusion !== undefined) rt.reviewConclusion = String(body.reviewConclusion || '').slice(0, 1000);
    if (body.reviewOpinion !== undefined) rt.reviewOpinion = String(body.reviewOpinion || '').slice(0, 8000);
    const conf = rt.confirmations || {};
    const confirmedYes = (rt.issues || []).filter((i) => conf[i.id]?.confirmed === true).length;
    const confirmedNo = (rt.issues || []).filter((i) => conf[i.id]?.confirmed === false).length;
    const unconfirmed = (rt.issues || []).length - confirmedYes - confirmedNo;
    if (unconfirmed > 0 && body.force !== true) {
      return sendJson(res, 400, { error: `还有 ${unconfirmed} 条问题未确认是否存在，请逐条确认后再提交（或勾选强制提交）`, unconfirmed });
    }
    rt.submittedAt = new Date().toISOString();
    rt.state = 'submitted';
    rt.updatedAt = rt.submittedAt;
    const reviewFile = generateReviewCheckDocx(rt, task);
    rt.reviewReport = reviewFile ? { name: reviewFile.name, size: reviewFile.size } : null;
    // 阶段产物：初稿报告 + 复核意见书；初稿审核意见与复核意见一起发送给任务创建人
    const stageOutputs = [];
    if (rt.draftReport) stageOutputs.push({ stage: '阶段一 · 大模型初稿审核意见', label: '大模型初稿', name: rt.draftReport.name, size: rt.draftReport.size, at: rt.completedAt, kind: 'draft' });
    if (reviewFile) stageOutputs.push({ stage: '阶段二 · 复核人复核意见', label: '复核人意见', name: reviewFile.name, size: reviewFile.size, at: rt.submittedAt, kind: 'review' });
    task.stageOutputs = stageOutputs;
    // 兼容人工校验主流程，避免任务停在 waiting_manual
    task.manualStatus = 'submitted';
    task.manualReview = {
      platform: `复核人确认（${rt.reviewerName || user.name}）`,
      conclusion: `${rt.reviewConclusion || '已复核'}；确认存在 ${confirmedYes} 项，排除 ${confirmedNo} 项，未确认 ${unconfirmed} 项`,
      resultFile: reviewFile ? { name: reviewFile.name, size: reviewFile.size, storedPath: reviewFile.path } : null,
      submittedBy: user.id,
      submittedByName: user.name,
      submittedAt: rt.submittedAt,
      reviewTaskId: rt.id,
    };
    task.reviewStatus = 'submitted';
    pushTimeline(task, user.id, '复核人提交复核意见', `确认存在 ${confirmedYes} 项 / 排除 ${confirmedNo} 项；初稿意见与复核意见已合并发送给创建人 ${rt.ownerName || ''}`);
    if (task.autoStatus === 'completed' || task.autoStatus === 'failed' || task.autoStatus === 'disabled') {
      task.status = 'completed';
      task.completedAt = rt.submittedAt;
    } else {
      task.status = 'waiting_auto';
    }
    persist('reviewTasks');
    persist('tasks');
    addNotification([rt.ownerId, rt.reviewerId].filter(Boolean), '复核完成 · 初稿与复核意见已送达',
      `任务「${task.title}」复核已提交：确认存在 ${confirmedYes} 项、排除 ${confirmedNo} 项`, task.id, `review_submitted_${rt.id}`);
    addAudit(user, 'review_task_submit', {
      reviewTaskId: rt.id, taskId: task.id, confirmedYes, confirmedNo, unconfirmed,
      reviewReport: reviewFile?.name || null,
    });
    return sendJson(res, 200, { reviewTask: reviewTaskView(rt), stageOutputs, task });
  }

  // ---- 任务历史回顾：普通用户仅能看到自己的历史与产出 ----
  if (pathname === '/api/history' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const isPrivileged = ['verifier', 'super_admin'].includes(user.role);
    const lineageIndex = taskLineage.buildHistory(db.tasks, db.cases, db.graphTranslations);
    const lineageById = new Map(lineageIndex.map((x) => [x.id, x]));
    const tasks = db.tasks.filter((t) => isPrivileged || t.ownerId === user.id || t.assigneeId === user.id)
      .map((t) => {
        const li = lineageById.get(t.id) || {};
        return {
          id: t.id, caseId: t.caseId, kind: 'review', title: t.title, caseNo: (db.cases.find((c) => c.id === t.caseId) || {}).caseNo || '',
          status: t.status, progressPercent: taskProgressPercent(t),
          outputs: (t.reviewOutputs || []).map((o) => ({ name: o.name, label: o.label || `第${o.round}次审核`, round: o.round })),
          createdAt: t.createdAt, updatedAt: t.updatedAt, finalResult: t.finalResult || '',
          agent: li.agent || '', category: t.category || '',
          lineage: t.lineage || (li.seq ? { seq: li.seq, relation: 'new', familyKey: li.familyKey } : null),
          breakpoint: taskRecovery.detectReviewBreakpoint(t, { uploadsDir: UPLOADS_DIR }),
        };
      });
    const graphJobs = visibleGraphJobs(user).map((j) => ({
      id: j.id, kind: 'graph', title: j.title, caseNo: '',
      status: j.status, progressPercent: j.progress || 0,
      outputs: (j.finalFiles || []).map((f) => ({ name: f.fileName, label: `替换图(${f.layout === 'expand' ? '扩框' : '缩字号'})`, round: 1 })),
      createdAt: j.createdAt, updatedAt: j.updatedAt, finalResult: j.status === 'completed' ? '已导出替换图' : '',
      breakpoint: taskRecovery.detectGraphBreakpoint(j),
    }));
    const items = tasks.concat(graphJobs).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return sendJson(res, 200, { items, scope: isPrivileged ? 'all' : 'mine' });
  }

  // 整体历史任务清单（按任务族分组，含延续序号/重复或进一步判定）
  if (pathname === '/api/task-lineage' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const isPrivileged = ['verifier', 'super_admin'].includes(user.role);
    const all = taskLineage.buildHistory(db.tasks, db.cases, db.graphTranslations);
    const items = isPrivileged ? all : all.filter((x) => {
      const t = db.tasks.find((y) => y.id === x.id);
      const g = db.graphTranslations.find((y) => y.id === x.id);
      return (t && (t.ownerId === user.id || t.assigneeId === user.id)) || (g && g.ownerId === user.id);
    });
    const families = new Map();
    for (const it of items) {
      if (!families.has(it.familyKey)) families.set(it.familyKey, []);
      families.get(it.familyKey).push(it);
    }
    const groups = [...families.values()].map((g) => ({
      familyKey: g[0].familyKey,
      caseNo: g[0].caseNo, category: g[0].category, agent: g[0].agent,
      count: g.length,
      items: g.sort((a, b) => (a.seq || 0) - (b.seq || 0)).map((x) => ({
        id: x.id, kind: x.kind, seq: x.seq, relation: (x.lineage && x.lineage.relation) || (x.seq > 1 ? 'followup' : 'new'),
        title: x.title, status: x.status, outputs: x.outputs, fileNames: x.fileNames,
        createdAt: x.createdAt,
      })),
    })).sort((a, b) => String(b.items[b.items.length - 1].createdAt).localeCompare(String(a.items[a.items.length - 1].createdAt)));
    return sendJson(res, 200, { groups, total: items.length });
  }

  // 断点巡检：查看或手动触发（手动触发仅管理员）
  if (pathname === '/api/recovery/scan' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    return sendJson(res, 200, {
      broken: taskRecovery.scanBreakpoints({
        tasks: db.tasks, graphTranslations: db.graphTranslations,
        caseLibrary: db.caseLibrary, uploadsDir: UPLOADS_DIR,
      }),
    });
  }
  if (pathname === '/api/recovery/scan' && method === 'POST') {
    const user = requireAuth(req, res, { roles: ['super_admin'] });
    if (!user) return;
    const result = await runBreakpointRecovery(true);
    addAudit(user, 'breakpoint_recovery_manual', { recovered: result.recovered.length, scanned: result.scanned });
    return sendJson(res, 200, result);
  }

  // ---- 案例集：外部导入 / 审核并入 / 多维统计 / 汇总导出（仅管理员+可导出）----
  if (pathname === '/api/case-library/meta' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    return sendJson(res, 200, {
      workTypes: caseLibraryCore.WORK_TYPES,
      jurisdictions: caseLibraryCore.JURISDICTIONS,
      jurisdictionLabels: caseLibraryCore.JURISDICTION_LABELS,
      stages: caseLibraryCore.STAGES,
      languages: caseLibraryCore.LANGUAGES,
      errorTypes: caseLibraryCore.ERROR_TYPES,
      canExport: user.role === 'super_admin',
    });
  }
  if (pathname === '/api/case-library' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const f = Object.fromEntries(parsed.searchParams.entries());
    const stats = caseLibraryCore.computeStats(db.caseLibrary, f);
    const limit = Math.min(Number(f.limit || 300), 1000);
    const items = stats.filtered.slice(-limit).reverse().map(({ content, ...rest }) => ({
      ...rest,
      contentPreview: String(content || '').slice(0, 260),
    }));
    return sendJson(res, 200, {
      items,
      stats: { ...stats, filtered: undefined },
      canExport: user.role === 'super_admin',
      totalAll: db.caseLibrary.length,
    });
  }
  if (pathname === '/api/case-library/import' && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    try {
      const dir = path.join(UPLOADS_DIR, 'case-library', uid('imp'));
      fs.mkdirSync(dir, { recursive: true });
      const texts = [];
      const attachments = [];
      const fileNames = [];
      const files = Array.isArray(body.files) ? body.files : [];
      for (const file of files) {
        const name = safeFileName(file.name || 'file');
        const match = String(file.dataUrl || '').match(/^data:[^;]*;base64,(.*)$/s);
        if (!match) continue;
        const storedPath = path.join(dir, name);
        fs.writeFileSync(storedPath, Buffer.from(match[1], 'base64'));
        fileNames.push(name);
        attachments.push({ name, size: fs.statSync(storedPath).size, storedPath });
        const extracted = await extractTextFromFile(storedPath);
        if (extracted.text) texts.push(extracted.text);
      }
      const url = String(body.url || '').trim();
      let webTitle = '';
      let webError = '';
      if (url) {
        const web = await fetchWebPage(url);
        webTitle = web.title || '';
        webError = web.error || '';
        if (web.text) texts.push(`${webTitle ? webTitle + '\n' : ''}${web.text}`);
      }
      const manualContent = String(body.content || '').trim();
      if (manualContent) texts.push(manualContent);
      const content = texts.join('\n\n').slice(0, 40000);
      const manualTitle = String(body.title || '').trim();
      const sourceLabel = fileNames.join('、') || url || '手动录入';
      const sourceType = files.length ? 'file' : (url ? 'link' : 'manual');
      const det = caseLibraryCore.classifyDeterministic(content, {
        category: String(body.category || ''),
        fields: body.fields || {},
      });
      const entry = {
        id: uid('cl'),
        source: 'import',
        sourceType,
        sourceLabel,
        url,
        webError,
        fileName: fileNames[0] || '',
        attachments,
        title: manualTitle || webTitle || fileNames[0]?.replace(/\.[^.]+$/, '') || (url ? url.slice(0, 120) : '未命名案例'),
        caseNo: String(body.caseNo || '').trim(),
        summary: String(body.summary || '').trim().slice(0, 500),
        content,
        classification: det,
        highlights: caseLibraryCore.deterministicHighlights(content, { source: 'import' }),
        classificationStatus: 'deterministic',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ownerId: user.id,
        ownerName: user.name,
      };
      db.caseLibrary.push(entry);
      persist('caseLibrary');
      addAudit(user, 'case_library_import', { id: entry.id, title: entry.title, sourceType, fileCount: attachments.length, url });
      if (content.trim().length > 20) enqueueCaseClassification(entry.id);
      return sendJson(res, 200, { ok: true, item: entry, webError });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }
  if (pathname === '/api/case-library/export' && method === 'GET') {
    const user = requireAuth(req, res, { roles: ['super_admin'] });
    if (!user) return;
    const f = Object.fromEntries(parsed.searchParams.entries());
    const fmt = String(f.format || 'xlsx').toLowerCase();
    const stats = caseLibraryCore.computeStats(db.caseLibrary, f);
    const meta = { generatedAt: new Date().toLocaleString('zh-CN', { hour12: false }), exporterName: user.name, exporterUsername: user.username };
    addAudit(user, 'case_library_export', { format: fmt, filters: f, total: stats.total });
    if (fmt === 'md' || fmt === 'markdown') {
      const md = caseLibraryCore.buildSummaryMarkdown(stats, f, meta);
      res.writeHead(200, {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent('案例集汇总分析_' + stampNow() + '.md')}`,
      });
      res.end(md);
      return;
    }
    const result = await exportCaseLibraryXlsx({ stats, filter: f, meta });
    if (!result) return sendJson(res, 500, { error: 'Excel 生成失败' });
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent('案例集汇总分析_' + stampNow() + '.xlsx')}`,
      'Content-Length': result.buffer.length,
      'Cache-Control': 'no-store',
    });
    res.end(result.buffer);
    return;
  }
  const caseLibMatch = pathname.match(/^\/api\/case-library\/([^/]+)$/);
  if (caseLibMatch && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const entry = db.caseLibrary.find((x) => x.id === caseLibMatch[1]);
    if (!entry) return sendJson(res, 404, { error: '案例不存在' });
    return sendJson(res, 200, { item: entry });
  }
  if (caseLibMatch && method === 'DELETE') {
    const user = requireAuth(req, res, { roles: ['super_admin'] });
    if (!user) return;
    const idx = db.caseLibrary.findIndex((x) => x.id === caseLibMatch[1]);
    if (idx < 0) return sendJson(res, 404, { error: '案例不存在' });
    const removed = db.caseLibrary.splice(idx, 1)[0];
    persist('caseLibrary');
    addAudit(user, 'case_library_delete', { id: removed.id, title: removed.title });
    return sendJson(res, 200, { ok: true });
  }

  // ---- 图形适应性翻译子系统 ----
  if (pathname === '/api/graph-translations' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    return sendJson(res, 200, { items: graphTranslation.list(user) });
  }
  if (pathname === '/api/graph-translations' && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    try {
      const job = await graphTranslation.create(user, body);
      return sendJson(res, 200, { ok: true, job: graphTranslation.publicJob(job) });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }
  const graphFileMatch = pathname.match(/^\/api\/graph-translations\/([^/]+)\/file$/);
  if (graphFileMatch && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const job = db.graphTranslations.find((item) => item.id === graphFileMatch[1]);
    if (!job || (job.ownerId !== user.id && user.role !== 'super_admin')) return sendJson(res, 404, { error: '任务不存在或无权访问' });
    const name = parsed.searchParams.get('name') || '';
    const filePath = graphTranslation.filePath(job.id, name);
    if (!filePath) return sendJson(res, 404, { error: '文件不存在' });
    return serveStatic(res, filePath);
  }
  const graphConfirmMatch = pathname.match(/^\/api\/graph-translations\/([^/]+)\/confirm$/);
  if (graphConfirmMatch && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    try {
      const job = await graphTranslation.confirm(graphConfirmMatch[1], user, body);
      return sendJson(res, 200, { ok: true, job });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }
  const graphRetryMatch = pathname.match(/^\/api\/graph-translations\/([^/]+)\/retry$/);
  if (graphRetryMatch && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    try {
      const job = graphTranslation.retry(graphRetryMatch[1], user);
      return sendJson(res, 200, { ok: true, job });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }
  const graphDetailMatch = pathname.match(/^\/api\/graph-translations\/([^/]+)$/);
  if (graphDetailMatch && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const job = graphTranslation.get(graphDetailMatch[1], user);
    if (!job) return sendJson(res, 404, { error: '任务不存在或无权访问' });
    return sendJson(res, 200, { job });
  }

  // 技术领域翻译词库：统计、覆盖检测、管理员迭代
  if (pathname === '/api/glossary' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    return sendJson(res, 200, techGlossary.stats());
  }
  if (pathname === '/api/glossary/pending' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    return sendJson(res, 200, { items: techGlossary.loadPending() });
  }
  if (pathname === '/api/glossary/coverage' && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    const text = String(body.text || '');
    const r = techGlossary.detectTechDomain(text);
    return sendJson(res, 200, Object.assign({}, r, techGlossary.coverageForDomain(text, body.domain || r.domain)));
  }
  if (pathname === '/api/glossary/import' && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    if (user.role !== 'super_admin') return sendJson(res, 403, { error: '仅超级管理员可导入词库' });
    let items = Array.isArray(body.items) ? body.items : [];
    if (!items.length && typeof body.csv === 'string') {
      const lines = body.csv.split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        const [zh, en, domain, definition] = line.split(',').map((s) => (s || '').trim());
        if (zh && en) items.push({ zh, en, domain: domain || 'common', definition: definition || '' });
      }
    }
    if (body.fromCases) {
      const r = techGlossary.importFromCases();
      addAudit(user, 'glossary_import_cases', r);
      return sendJson(res, 200, r);
    }
    const r = techGlossary.importEntries(items, body.source || '管理员导入');
    addAudit(user, 'glossary_import', { added: r.added, duplicate: r.duplicate });
    return sendJson(res, 200, r);
  }

  // ---- 知识库：审核规则 / 判例学习 / 专业词库（浏览 + 提交 + 超管审核） ----
  if (pathname === '/api/kb/stats' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    return sendJson(res, 200, knowledgeBase.stats());
  }
  if (pathname === '/api/kb' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const type = parsed.searchParams.get('type') || '';
    const status = parsed.searchParams.get('status') || '';
    const q = parsed.searchParams.get('q') || '';
    const items = knowledgeBase.list(type || null, status || null, q || null);
    return sendJson(res, 200, { items, typeLabels: knowledgeBase.TYPE_LABELS, statusLabels: knowledgeBase.STATUS_LABELS });
  }
  if (pathname === '/api/kb' && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    try {
      const item = knowledgeBase.submit(user, body);
      addAudit(user, 'kb_submit', { id: item.id, type: item.type, title: item.title });
      addNotification(db.users.filter((u) => u.role === 'super_admin').map((u) => u.id), '知识库新内容待审核', `${user.name} 提交了「${knowledgeBase.TYPE_LABELS[item.type]}」：${item.title}`, null, `kb_${item.id}`);
      return sendJson(res, 200, { ok: true, item });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }
  const kbReviewMatch = pathname.match(/^\/api\/kb\/([^/]+)\/review$/);
  if (kbReviewMatch && method === 'POST') {
    const user = requireAuth(req, res, { roles: ['super_admin'] });
    if (!user) return;
    try {
      const item = knowledgeBase.review(user, kbReviewMatch[1], body.decision, body.note);
      addAudit(user, 'kb_review', { id: item.id, type: item.type, decision: item.status });
      addNotification([item.submitterId].filter(Boolean), '知识库内容审核结果', `你提交的「${item.title}」已被${item.status === 'approved' ? '通过' : '驳回'}${item.reviewNote ? '：' + item.reviewNote : ''}`, null, `kb_review_${item.id}`);
      return sendJson(res, 200, { ok: true, item });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }
  const kbDeleteMatch = pathname.match(/^\/api\/kb\/([^/]+)$/);
  if (kbDeleteMatch && method === 'DELETE') {
    const user = requireAuth(req, res, { roles: ['super_admin'] });
    if (!user) return;
    try {
      const removed = knowledgeBase.remove(user, kbDeleteMatch[1]);
      addAudit(user, 'kb_delete', { id: removed.id, type: removed.type, title: removed.title });
      return sendJson(res, 200, { ok: true, removed });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }
  if (pathname === '/api/kb/export' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const type = parsed.searchParams.get('type') || '';
    const md = knowledgeBase.exportMarkdown(type || null);
    const label = type ? knowledgeBase.TYPE_LABELS[type] : '知识库';
    res.writeHead(200, {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(label + '_资料库.md')}`,
    });
    res.end(md);
    return;
  }

  // ---- 工具/模型定期检查更新 ----
  if (pathname === '/api/updates' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    return sendJson(res, 200, updateChecker.list(null));
  }

  if (pathname === '/api/updates/pending-count' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    return sendJson(res, 200, { count: updateChecker.pendingCount() });
  }

  if (pathname === '/api/updates/alert' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    let content = '';
    try { content = fs.readFileSync(updateChecker.ALERT_FILE, 'utf8'); } catch (_) { content = '暂无提醒文件'; }
    return sendJson(res, 200, { content, file: updateChecker.ALERT_FILE });
  }

  if (pathname === '/api/updates/check' && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    if (user.role !== 'super_admin') return sendJson(res, 403, { error: '仅超级管理员可触发检查' });
    try {
      const r = await updateChecker.runCheck();
      // 通知超管有新建议
      if (r.added > 0) {
        addNotification(db.users.filter((u) => u.role === 'super_admin').map((u) => u.id),
          '工具/模型更新提醒', `检查发现 ${r.added} 项更新建议，请在「系统管理 → 工具更新」中审核`, null, `upd_${r.checkedAt}`);
        addAudit(user, 'updates_check', { added: r.added });
      }
      return sendJson(res, 200, r);
    } catch (err) {
      return sendJson(res, 500, { error: '检查失败', message: err.message });
    }
  }

  const updReviewMatch = pathname.match(/^\/api\/updates\/([^/]+)\/review$/);
  if (updReviewMatch && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    if (user.role !== 'super_admin') return sendJson(res, 403, { error: '仅超级管理员可审核' });
    try {
      const item = updateChecker.review(user, updReviewMatch[1], body.decision, body.note);
      addAudit(user, 'updates_review', { id: item.id, decision: body.decision });
      // 批准且有自动更新动作 → 执行 ollama pull
      if (body.decision === 'approved') {
        const apply = updateChecker.applyApproved(item);
        if (apply.applied && apply.needsPull) {
          const models = item.kind === 'local_summary'
            ? (item.detail.match(/(?:qwen|gemma|bge|nomic)[\w.:-]*/g) || [])
            : [item.name];
          const unique = [...new Set(models)].slice(0, 20);
          if (unique.length) {
            // 后台异步拉取，避免阻塞请求；结果写回建议
            (async () => {
              const out = [];
              const ollamaBase = (db.settings.ollamaBase || 'http://127.0.0.1:11434').replace(/\/$/, '');
              for (const name of unique) {
                try {
                  const r = await fetch(`${ollamaBase}/api/pull`, {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name, stream: false }),
                  });
                  out.push(`${name}: ${r.ok ? 'OK' : 'HTTP ' + r.status}`);
                } catch (e) { out.push(`${name}: ${e.message}`); }
              }
              updateChecker.markAutoUpdated(item.id, out.join('；'));
              log('INFO', `模型自动更新完成: ${out.join('；')}`);
            })();
          } else {
            updateChecker.markAutoUpdated(item.id, '未解析到可拉取模型名');
          }
        } else {
          updateChecker.markAutoUpdated(item.id, apply.note || '调研类建议，已采纳');
        }
      }
      return sendJson(res, 200, item);
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  if (pathname === '/api/notifications' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const items = db.notifications.filter((n) => n.userId === user.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 100);
    return sendJson(res, 200, { items, unread: items.filter((n) => !n.read).length });
  }

  if (pathname === '/api/notifications/read' && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    db.notifications.forEach((n) => { if (n.userId === user.id) n.read = true; });
    persist('notifications');
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/intake/check' && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    const category = String(body.category || '');
    const files = Array.isArray(body.files) ? body.files.filter((f) => f && f.dataUrl).slice(0, 20) : [];
    if (!files.length) return sendJson(res, 400, { error: '请先选择或拖入文件' });
    const tmpDir = path.join(UPLOADS_DIR, '.parse-tmp', uid('intake'));
    fs.mkdirSync(tmpDir, { recursive: true });
    const prepared = [];
    const fileNames = [];
    for (const file of files) {
      const name = safeFileName(file.name);
      fileNames.push(file.name || name);
      const match = String(file.dataUrl || '').match(/^data:[^;]*;base64,(.*)$/s);
      if (!match) continue;
      const filePath = path.join(tmpDir, name);
      fs.writeFileSync(filePath, Buffer.from(match[1], 'base64'));
      prepared.push({ filePath, index: prepared.length });
    }
    // 并行快速读取文本层（最多前 8 个文件，单个 10 秒强杀，不做 OCR/大模型），避免 20MB 文件卡满 120 秒触发前端超时
    const fastResults = await Promise.all(prepared.slice(0, 8).map(async (p) => {
      const extracted = await extractTextFast(p.filePath);
      return { index: p.index, text: extracted.text || '' };
    }));
    const combined = fastResults.map((r) => r.text).filter(Boolean).join('\n\n').slice(0, 40000);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    const matchResult = workflowRules.checkIntakeMatch({
      category, text: combined, fileNames,
      fields: body.fields && typeof body.fields === 'object' ? body.fields : {},
    });
    addAudit(user, 'intake_check', { category, matched: matchResult.matched, detected: matchResult.detectedCategory, suggested: matchResult.suggestedCategory });
    return sendJson(res, 200, matchResult);
  }

  if (pathname === '/api/parse' && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    const files = Array.isArray(body.files) ? body.files.filter((f) => f && f.dataUrl).slice(0, 20) : [];
    if (!files.length) return sendJson(res, 400, { error: '请先选择或拖入文件' });
    // 快速形式审查：独立于全局串行模型队列，不调用大模型/OCR，秒级返回
    const category = String(body.category || '');
    const parsed = await parseUploadedFiles(files, category);
    addAudit(user, 'parse_files', { count: files.length, textLength: parsed.textLength, durationMs: parsed.formAudit?.durationMs, category });
    return sendJson(res, 200, parsed);
  }

  if (pathname === '/api/cases' && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    const category = String(body.category || '');
    if (!db.settings.categories.includes(category)) return sendJson(res, 400, { error: '请选择有效的审核分类' });
    const files = Array.isArray(body.files) ? body.files.filter((f) => f && f.dataUrl).slice(0, 20) : [];
    if (!files.length) return sendJson(res, 400, { error: '请上传至少一个文件' });
    const fields = body.fields && typeof body.fields === 'object' ? body.fields : {};
    const now = new Date();
    const caseId = uid('case');
    const datePart = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    // 案号忽略大小写，统一大写存入；目标语种文档编号归入我方案号（母案号）
    const caseNo = String(fields.caseNo || `SW-${datePart}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`).trim().toUpperCase();
    fields.caseNo = caseNo;
    const caseDir = path.join(UPLOADS_DIR, caseId);
    fs.mkdirSync(caseDir, { recursive: true });
    const storedFiles = [];
    const intakeTexts = [];
    const intakeNames = [];
    for (const file of files) {
      const name = safeFileName(file.name);
      const match = String(file.dataUrl || '').match(/^data:[^;]*;base64,(.*)$/s);
      if (!match) continue;
      const storedPath = path.join(caseDir, name);
      fs.writeFileSync(storedPath, Buffer.from(match[1], 'base64'));
      storedFiles.push({ id: uid('f'), name, size: fs.statSync(storedPath).size, storedPath });
      intakeNames.push(file.name || name);
      // 匹配度核查用快速文本层读取（正式审核阶段 1873 行仍会提取全文并启用 OCR）
      const extracted = await extractTextFast(storedPath);
      if (extracted.text) intakeTexts.push(extracted.text);
    }
    // 启动正式任务前：核查上传资料与当前事项匹配度；若明确不符则终止并要求转正确流程
    const matchResult = workflowRules.checkIntakeMatch({
      category, text: intakeTexts.join('\n\n').slice(0, 40000), fileNames: intakeNames, fields,
    });
    if (!matchResult.matched && !body.intakeOverride) {
      fs.rmSync(caseDir, { recursive: true, force: true });
      addAudit(user, 'intake_blocked', { category, detected: matchResult.detectedCategory, suggested: matchResult.suggestedCategory, reasons: matchResult.reasons });
      return sendJson(res, 409, {
        error: '资料与所选事项不匹配，已终止创建',
        mismatch: matchResult,
      });
    }
    // 依据法域特征或用户指定补充 jurisdiction 字段
    if (!fields.jurisdiction) fields.jurisdiction = matchResult.jurisdiction;
    if (matchResult.jurisdictionConfidence === 'high' && matchResult.jurisdictionSource === '文本特征' && !body.jurisdictionLocked) {
      fields.jurisdictionDetected = matchResult.jurisdiction;
    }
    const deadlines = {
      customer: body.customerDeadline || null,
      internal: body.internalDeadline || null,
      official: body.officialDeadline || null,
    };
    const assignee = assignReviewer(category);
    // 审核类任务：创建人在复核人队列中选择复核人（原流程的人工校验环节）
    const REVIEW_CATEGORIES = ['申请文件审核', '翻译审核', '通知书答复审核'];
    const reviewerRoster = reviewRoster.orderedReviewers(db.users);
    let reviewer = null;
    if (REVIEW_CATEGORIES.includes(category)) {
      if (body.reviewerId) {
        reviewer = reviewerRoster.find((r) => r.id === body.reviewerId) || null;
        if (!reviewer) return sendJson(res, 400, { error: '所选复核人不在复核人队列中' });
      }
    }
    // 整体历史任务清单：依据待处理文件、任务事项、代理人判定重复/进一步任务，产出命名延续前一次+1
    const history = taskLineage.buildHistory(db.tasks, db.cases, db.graphTranslations);
    const lineage = taskLineage.classify({
      caseNo, category, agent: fields.agent || assignee?.name || user.name,
      applicant: fields.applicant || '', title: fields.title || '',
      fileNames: storedFiles.map((f) => f.name),
      fileFingerprint: taskLineage.fileFingerprint(storedFiles),
    }, history);
    const caseObj = {
      id: caseId,
      caseNo,
      lineage,
      ownerId: user.id,
      ownerName: user.name,
      category,
      fields,
      jurisdiction: fields.jurisdiction || '',
      intakeMatch: matchResult,
      deadlines,
      remark: String(body.remark || '').slice(0, 2000),
      files: storedFiles.map(({ id, name, size }) => ({ id, name, size })),
      status: 'active',
      createdAt: now.toISOString(),
      timeline: [{ id: uid('e'), at: now.toISOString(), actorId: user.id, actorName: user.name, action: '创建工作事项', detail: `分类：${category}；案号：${caseNo}` }],
    };
    db.cases.push(caseObj);

    const taskId = uid('task');
    const task = {
      id: taskId,
      caseId,
      caseNo,
      lineage,
      title: `${category}｜${fields.title || caseNo}`,
      category,
      jurisdiction: fields.jurisdiction || '',
      ownerId: user.id,
      ownerName: user.name,
      assigneeId: assignee ? assignee.id : null,
      assigneeName: assignee ? assignee.name : '',
      reviewerId: reviewer ? reviewer.id : null,
      reviewerName: reviewer ? reviewer.name : '',
      reviewStatus: reviewer ? 'awaiting_draft' : null,
      reviewTask: null,
      status: assignee ? 'assigned' : 'unassigned',
      customerDeadline: deadlines.customer,
      internalDeadline: deadlines.internal,
      officialDeadline: deadlines.official,
      sourceFiles: storedFiles,
      analysisModel: body.analysisModel || db.settings.primaryAnalysisModel || db.settings.localModel || '',
      autoStatus: db.settings.autoReviewEnabled ? 'queued' : 'disabled',
      manualStatus: 'pending',
      manualPlatform: '',
      finalResult: '',
      timeline: [
        { id: uid('e'), at: now.toISOString(), actorId: user.id, actorName: user.name, action: '创建任务', detail: '用户确认解析信息后正式建立任务' },
      ],
      createdAt: now.toISOString(),
    };
    if (assignee) {
      task.timeline.push({ id: uid('e'), at: new Date().toISOString(), actorId: 'system', actorName: '系统', action: '分配审核员', detail: `已分配给 ${assignee.name}` });
      addNotification([assignee.id], '新任务待处理', `新任务「${task.title}」已分配给你`, taskId);
    } else {
      addNotification(db.users.filter((u) => u.role === 'super_admin').map((u) => u.id), '任务待分配', `任务「${task.title}」暂无具备资格的审核员`, taskId);
    }
    addNotification([user.id], '任务创建成功', `工作事项和任务「${caseNo}」已建立`, taskId);
    if (reviewer) {
      addNotification([reviewer.id], '复核任务待生成', `任务「${task.title}」已指定你为复核人，大模型初稿完成后将出现在「复核任务」标签`, taskId, `review_wait_${taskId}`);
    }
    db.tasks.push(task);
    persist('cases');
    persist('tasks');
    addAudit(user, 'create_case', { caseId, taskId, category, caseNo });
    runReminders();
    if (db.settings.autoReviewEnabled) enqueueAnalysis(taskId);
    const estMinutes = estimateTaskMinutes(task);
    const queueAhead = modelQueue.filter((j) => j.kind === 'analysis').length + (modelCurrentJob && modelCurrentJob.kind === 'analysis' ? 1 : 0);
    return sendJson(res, 200, {
      case: caseObj,
      task,
      lineage,
      estimate: { minutes: estMinutes, longRunning: estMinutes >= 30, queueAhead },
    });
  }

  if (pathname === '/api/cases' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    let items = db.cases.filter((c) => canAccessCase(user, c));
    if (new URL(req.url, 'http://x').searchParams.get('mine') === 'true') items = items.filter((c) => c.ownerId === user.id);
    items = items.map((c) => Object.assign({}, c, {
      taskCount: db.tasks.filter((t) => t.caseId === c.id).length,
      progress: caseProgressInfo(c.id),
      latestTaskId: (db.tasks.filter((t) => t.caseId === c.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] || {}).id || null,
      outputs: db.tasks.filter((t) => t.caseId === c.id)
        .flatMap((t) => t.reviewOutputs || [])
        .sort((a, b) => a.round - b.round),
    }));
    if (new URL(req.url, 'http://x').searchParams.get('mine') !== 'false') {
      items = items.concat(visibleGraphJobs(user).map(graphCaseView));
    }
    items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return sendJson(res, 200, { items });
  }

  const caseMatch = pathname.match(/^\/api\/cases\/([^/]+)$/);
  if (caseMatch && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const caseObj = db.cases.find((c) => c.id === caseMatch[1]);
    if (!canAccessCase(user, caseObj)) return sendJson(res, 404, { error: '事项不存在或无权访问' });
    return sendJson(res, 200, { case: caseObj, tasks: db.tasks.filter((t) => t.caseId === caseObj.id).map((t) => Object.assign({}, t, { progressPercent: taskProgressPercent(t) })) });
  }

  const timelineMatch = pathname.match(/^\/api\/cases\/([^/]+)\/timeline$/);
  if (timelineMatch && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const caseObj = db.cases.find((c) => c.id === timelineMatch[1]);
    if (!canAccessCase(user, caseObj)) return sendJson(res, 404, { error: '事项不存在或无权访问' });
    const relatedTasks = db.tasks.filter((t) => t.caseId === caseObj.id);
    const events = []
      .concat(caseObj.timeline || [])
      .concat(...relatedTasks.map((t) => t.timeline || []))
      .sort((a, b) => a.at.localeCompare(b.at));
    return sendJson(res, 200, { events, files: caseObj.files || [], tasks: relatedTasks });
  }

  // ---- 待处理任务队列：当日全部提交 + 历史未完成（含运行中），支持次序调整与紧急停止 ----
  function todayQueueItems(user) {
    const today = new Date().toISOString().slice(0, 10);
    const items = db.tasks.filter((t) => !isTerminal(t) || String(t.createdAt || '').slice(0, 10) === today)
      .map((t) => Object.assign({}, t, { daysLeft: daysLeft(t), progressPercent: taskProgressPercent(t) }))
      .concat(visibleGraphJobs(user).map(graphTaskView));
    const order = db.settings.queueOrder || [];
    items.sort((a, b) => {
      const ia = order.indexOf(a.id), ib = order.indexOf(b.id);
      const ra = ia < 0 ? Number.MAX_SAFE_INTEGER : ia;
      const rb = ib < 0 ? Number.MAX_SAFE_INTEGER : ib;
      if (ra !== rb) return ra - rb;
      const da = deadlineOf(a) || Infinity, dbd = deadlineOf(b) || Infinity;
      if (da !== dbd) return da - dbd;
      return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    });
    return items;
  }
  if (pathname === '/api/queue' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    return sendJson(res, 200, {
      items: todayQueueItems(user),
      running: modelCurrentJob,
      suspended: queueSuspended,
      canControl: QUEUE_CONTROLLERS.has(String(user.username || '').toLowerCase()),
      canEmergencyStop: String(user.username || '').toLowerCase() === 'zhuzhengqiang',
      order: db.settings.queueOrder || [],
    });
  }
  if (pathname === '/api/queue/reorder' && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    if (!QUEUE_CONTROLLERS.has(String(user.username || '').toLowerCase())) {
      return sendJson(res, 403, { error: '仅程钢、秦杰、赵家俊、高紫丹、朱正强可调整任务队列次序' });
    }
    const action = String(body.action || '');
    const task = db.tasks.find((t) => t.id === body.taskId);
    if (!task) return sendJson(res, 404, { error: '任务不存在' });
    const base = todayQueueItems(user).filter((t) => !t.kind).map((t) => t.id);
    let order = (db.settings.queueOrder || []).filter((id) => base.includes(id));
    for (const id of base) if (!order.includes(id)) order.push(id);
    let detail = '';
    if (['top', 'up', 'down'].includes(action)) {
      const idx = order.indexOf(task.id);
      if (idx < 0) return sendJson(res, 400, { error: '任务不在当前队列中' });
      if (action === 'top') { order.splice(idx, 1); order.unshift(task.id); detail = '置顶'; }
      else if (action === 'up' && idx > 0) { [order[idx - 1], order[idx]] = [order[idx], order[idx - 1]]; detail = '上升'; }
      else if (action === 'down' && idx < order.length - 1) { [order[idx + 1], order[idx]] = [order[idx], order[idx + 1]]; detail = '下降'; }
      else detail = `${action}（边界无变化）`;
      db.settings.queueOrder = order;
      persist('settings');
      syncQueueOrder();
    } else if (action === 'pause') {
      if (isTerminal(task)) return sendJson(res, 400, { error: '任务已结束，无法暂停' });
      if (task.paused) return sendJson(res, 400, { error: '任务已处于暂停状态' });
      task.paused = true;
      task.pausedAt = new Date().toISOString();
      task.pausedBy = user.id;
      task.pausedByName = user.name;
      if (task.autoStatus === 'running') task.pauseRequested = true;
      pushTimeline(task, user.id, '队列暂停', '不打断当前执行，暂停该任务的后续处理');
      persist('tasks');
      detail = '暂停';
    } else if (action === 'resume') {
      if (!task.paused) return sendJson(res, 400, { error: '任务未处于暂停状态' });
      task.paused = false;
      task.pauseRequested = false;
      task.pausedAt = null;
      task.pausedBy = null;
      task.pausedByName = null;
      task.emergencyStopped = false;
      if (task.autoStatus === 'queued' || task.autoStatus === 'running' || task.autoStatus === 'paused') {
        task.autoStatus = 'queued';
        task.autoStartedAt = null;
      }
      pushTimeline(task, user.id, '队列恢复', '任务重新进入后续队列');
      persist('tasks');
      if (task.autoStatus === 'queued') enqueueAnalysis(task.id);
      detail = '恢复';
    } else {
      return sendJson(res, 400, { error: '无效的队列操作' });
    }
    addAudit(user, 'queue_reorder', { taskId: task.id, action, detail });
    return sendJson(res, 200, { ok: true, action, detail, items: todayQueueItems(user), order: db.settings.queueOrder || [] });
  }
  if (pathname === '/api/queue/emergency-stop' && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    if (String(user.username || '').toLowerCase() !== 'zhuzhengqiang') {
      return sendJson(res, 403, { error: '仅朱正强可执行紧急停止' });
    }
    if (body.confirmed !== true) return sendJson(res, 400, { error: '请二次确认紧急停止' });
    const stoppedId = modelCurrentJob?.taskId || null;
    queueSuspended = true;
    emergencyAbortController = new AbortController();
    emergencyStopMode = !!modelRunning;
    if (emergencyStopMode) {
      emergencyAbortController.abort();
      const runningTask = db.tasks.find((t) => t.id === stoppedId);
      if (runningTask) {
        runningTask.paused = true;
        runningTask.pauseRequested = false;
        persist('tasks');
      }
    } else {
      emergencyStopMode = false;
    }
    addAudit(user, 'queue_emergency_stop', { stoppedTaskId: stoppedId, wasRunning: !!modelRunning });
    return sendJson(res, 200, { ok: true, suspended: true, stoppedTaskId: stoppedId });
  }
  if (pathname === '/api/queue/start' && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    if (String(user.username || '').toLowerCase() !== 'zhuzhengqiang') {
      return sendJson(res, 403, { error: '仅朱正强可手工指定后续任务执行' });
    }
    const task = db.tasks.find((t) => t.id === body.taskId);
    if (!task) return sendJson(res, 404, { error: '任务不存在' });
    if (isTerminal(task)) return sendJson(res, 400, { error: '任务已结束，无法启动' });
    queueSuspended = false;
    emergencyAbortController = null;
    emergencyStopMode = false;
    const base = todayQueueItems(user).filter((t) => !t.kind).map((t) => t.id);
    const order = [task.id, ...(db.settings.queueOrder || []).filter((id) => id !== task.id && base.includes(id))];
    for (const id of base) if (!order.includes(id)) order.push(id);
    db.settings.queueOrder = order;
    persist('settings');
    task.paused = false;
    task.pauseRequested = false;
    task.pausedAt = null;
    task.pausedBy = null;
    task.pausedByName = null;
    task.emergencyStopped = false;
    task.autoStatus = 'queued';
    task.autoStartedAt = null;
    pushTimeline(task, user.id, '指定启动', '紧急停止后由超级管理员手工指定优先执行，其余任务继续按队列推进');
    persist('tasks');
    addAudit(user, 'queue_manual_start', { taskId: task.id });
    enqueueAnalysis(task.id);
    syncQueueOrder();
    setImmediate(() => processModelQueue());
    return sendJson(res, 200, { ok: true, taskId: task.id, items: todayQueueItems(user) });
  }

  if (pathname === '/api/tasks' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const url = new URL(req.url, 'http://x');
    let items = db.tasks.filter((t) => {
      if (['verifier', 'super_admin'].includes(user.role)) return true;
      return t.ownerId === user.id || t.assigneeId === user.id;
    });
    if (url.searchParams.get('mine') === 'true') items = items.filter((t) => t.ownerId === user.id || t.assigneeId === user.id);
    if (url.searchParams.get('queue') === 'true') items = items.filter((t) => !isTerminal(t));
    items = items
      .map((t) => Object.assign({}, t, { daysLeft: daysLeft(t), progressPercent: taskProgressPercent(t) }))
      .concat(visibleGraphJobs(user).map(graphTaskView))
      .sort((a, b) => {
        const da = deadlineOf(a) || Infinity;
        const dbd = deadlineOf(b) || Infinity;
        return da - dbd;
      });
    return sendJson(res, 200, { items });
  }

  const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
  if (taskMatch && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const task = db.tasks.find((t) => t.id === taskMatch[1]);
    if (!task || !canAccessCase(user, db.cases.find((c) => c.id === task.caseId))) return sendJson(res, 404, { error: '任务不存在或无权访问' });
    return sendJson(res, 200, { task });
  }

  // 复核定位：返回原文件分段文本，供复核人按问题定位/高亮到原文位置
  const sourceTextMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/source-text$/);
  if (sourceTextMatch && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const task = db.tasks.find((t) => t.id === sourceTextMatch[1]);
    if (!task || !canAccessCase(user, db.cases.find((c) => c.id === task.caseId))) return sendJson(res, 404, { error: '任务不存在或无权访问' });
    const cacheDir = path.join(UPLOADS_DIR, '.parse-tmp');
    fs.mkdirSync(cacheDir, { recursive: true });
    const files = [];
    for (const f of (task.sourceFiles || []).slice(0, 20)) {
      const src = f.storedPath || path.join(UPLOADS_DIR, task.caseId, f.name);
      if (!fs.existsSync(src)) { files.push({ id: f.id, name: f.name, segments: [], error: '原文件不存在' }); continue; }
      const key = `${task.caseId}_${f.id}_${fs.statSync(src).size}_${Math.floor(fs.statSync(src).mtimeMs)}`;
      const cacheFile = path.join(cacheDir, `${String(key).replace(/[^A-Za-z0-9_-]/g, '_')}.txt`);
      let text = '';
      if (fs.existsSync(cacheFile)) text = fs.readFileSync(cacheFile, 'utf8');
      else {
        const extracted = await extractTextFromFile(src);
        text = extracted.text || '';
        fs.writeFileSync(cacheFile, text, 'utf8');
      }
      const lines = String(text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const segments = [];
      let buf = '';
      for (const line of lines) {
        if (buf.length + line.length > 700 && buf) { segments.push({ index: segments.length + 1, text: buf }); buf = ''; }
        buf += (buf ? '\n' : '') + line;
        if (buf.length >= 700) { segments.push({ index: segments.length + 1, text: buf }); buf = ''; }
      }
      if (buf) segments.push({ index: segments.length + 1, text: buf });
      files.push({ id: f.id, name: f.name, size: f.size, segments });
    }
    return sendJson(res, 200, { taskId: task.id, files });
  }

  if (taskMatch && method === 'PATCH') {
    const user = requireAuth(req, res, { roles: ['super_admin'] });
    if (!user) return;
    const task = db.tasks.find((t) => t.id === taskMatch[1]);
    if (!task) return sendJson(res, 404, { error: '任务不存在' });
    if (body.assigneeId !== undefined) {
      const assignee = db.users.find((u) => u.id === body.assigneeId && u.status === 'active');
      if (!assignee) return sendJson(res, 400, { error: '指定用户不存在或未启用' });
      if (assignee.role !== 'auditor') return sendJson(res, 400, { error: '只能指派给审核员' });
      task.assigneeId = assignee.id;
      task.assigneeName = assignee.name;
      task.status = task.status === 'unassigned' ? 'assigned' : task.status;
      pushTimeline(task, user.id, '管理员调整任务', `重新指派给 ${assignee.name}`);
      addNotification([assignee.id], '任务分配调整', `任务「${task.title}」已指派给你`, task.id);
    }
    for (const key of ['customerDeadline', 'internalDeadline', 'officialDeadline']) {
      if (body[key] !== undefined) task[key] = body[key] || null;
    }
    if (body.status !== undefined) {
      task.status = String(body.status).slice(0, 40);
      pushTimeline(task, user.id, '管理员调整状态', task.status);
    }
    persist('tasks');
    addAudit(user, 'adjust_task', { taskId: task.id });
    return sendJson(res, 200, { task });
  }

  const submitMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/submit$/);
  if (submitMatch && method === 'POST') {
    const user = requireAuth(req, res, { roles: ['auditor', 'verifier', 'super_admin'] });
    if (!user) return;
    const task = db.tasks.find((t) => t.id === submitMatch[1]);
    if (!task) return sendJson(res, 404, { error: '任务不存在' });
    if (task.assigneeId && task.assigneeId !== user.id && user.role !== 'super_admin') return sendJson(res, 403, { error: '该任务未分配给你' });
    const conclusion = String(body.conclusion || '').trim();
    if (!conclusion && !body.resultFile) return sendJson(res, 400, { error: '请填写校验结论或上传结果文件' });
    let resultFile = null;
    if (body.resultFile && body.resultFile.dataUrl) {
      const caseObj = db.cases.find((c) => c.id === task.caseId);
      const resultDir = path.join(UPLOADS_DIR, task.caseId, 'results');
      fs.mkdirSync(resultDir, { recursive: true });
      const name = `result_${Date.now()}_${safeFileName(body.resultFile.name || 'result.txt')}`;
      const match = String(body.resultFile.dataUrl).match(/^data:[^;]*;base64,(.*)$/s);
      if (match) {
        const storedPath = path.join(resultDir, name);
        fs.writeFileSync(storedPath, Buffer.from(match[1], 'base64'));
        resultFile = { name, size: fs.statSync(storedPath).size, storedPath };
      }
    }
    task.manualReview = {
      platform: String(body.platform || ''),
      conclusion,
      resultFile,
      submittedBy: user.id,
      submittedByName: user.name,
      submittedAt: new Date().toISOString(),
    };
    task.manualStatus = 'submitted';
    if (task.autoStatus === 'completed' || task.autoStatus === 'failed' || task.autoStatus === 'disabled') {
      task.status = 'completed';
      task.completedAt = new Date().toISOString();
    } else {
      task.status = 'waiting_auto';
    }
    pushTimeline(task, user.id, '提交人工校验结果', `平台：${task.manualReview.platform || '未指定'}；结论：${conclusion.slice(0, 200)}`);
    persist('tasks');
    addNotification([task.ownerId, ...db.users.filter((u) => u.role === 'verifier').map((u) => u.id)], '人工校验已提交', `任务「${task.title}」人工校验结果已提交`, task.id);
    addAudit(user, 'submit_manual_review', { taskId: task.id });
    return sendJson(res, 200, { task });
  }

  const skipMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/skip-manual$/);
  if (skipMatch && method === 'POST') {
    const user = requireAuth(req, res, { roles: ['auditor', 'super_admin'] });
    if (!user) return;
    if (body.confirmed !== true) return sendJson(res, 400, { error: '请先确认跳过人工校验' });
    const task = db.tasks.find((t) => t.id === skipMatch[1]);
    if (!task) return sendJson(res, 404, { error: '任务不存在' });
    task.manualStatus = 'skipped';
    task.skipReason = String(body.reason || '').slice(0, 300);
    if (task.autoStatus === 'completed' || task.autoStatus === 'failed' || task.autoStatus === 'disabled') {
      task.status = 'completed';
      task.completedAt = new Date().toISOString();
    } else {
      task.status = 'waiting_auto';
    }
    pushTimeline(task, user.id, '跳过人工校验', task.skipReason || '审核员确认跳过');
    persist('tasks');
    addAudit(user, 'skip_manual_review', { taskId: task.id, reason: task.skipReason });
    return sendJson(res, 200, { task });
  }

  const requestReviewMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/request-review$/);
  if (requestReviewMatch && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    const task = db.tasks.find((t) => t.id === requestReviewMatch[1]);
    if (!task || !canAccessCase(user, db.cases.find((c) => c.id === task.caseId))) return sendJson(res, 404, { error: '任务不存在或无权访问' });
    if (db.reviews.some((r) => r.taskId === task.id && ['pending', 'in_progress'].includes(r.status))) {
      return sendJson(res, 400, { error: '该任务已有进行中的复核申请' });
    }
    const verifier = db.users.find((u) => u.status === 'active' && u.role === 'verifier');
    const review = {
      id: uid('rev'),
      taskId: task.id,
      caseId: task.caseId,
      type: 'requested',
      period: null,
      assigneeId: verifier ? verifier.id : null,
      assigneeName: verifier ? verifier.name : '',
      requestedBy: user.id,
      requestedByName: user.name,
      reason: String(body.reason || '').slice(0, 500),
      status: 'pending',
      verdict: null,
      opinion: '',
      createdAt: new Date().toISOString(),
    };
    db.reviews.push(review);
    pushTimeline(task, user.id, '发起任务核查', review.reason || '用户/审核员发起复核请求');
    persist('reviews');
    persist('tasks');
    addNotification(verifier ? [verifier.id] : db.users.filter((u) => u.role === 'super_admin').map((u) => u.id), '复核请求', `任务「${task.title}」发起复核请求`, task.id);
    return sendJson(res, 200, { review });
  }

  if (pathname === '/api/reviews/sample' && method === 'POST') {
    const user = requireAuth(req, res, { roles: ['verifier', 'super_admin'] });
    if (!user) return;
    const now = new Date();
    const period = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const eligible = db.tasks.filter((t) => {
      if (t.status !== 'completed' || !t.completedAt || !t.completedAt.startsWith(period)) return false;
      const from = new Date(t.createdAt).getTime();
      const to = deadlineOf(t);
      if (!to) return false;
      const span = Math.round((to - from) / 86400000);
      return [14, 7, 5, 3, 1].includes(span);
    });
    const buckets = {
      '14d': eligible.filter((t) => Math.round((deadlineOf(t) - new Date(t.createdAt).getTime()) / 86400000) === 14),
      '7d': eligible.filter((t) => Math.round((deadlineOf(t) - new Date(t.createdAt).getTime()) / 86400000) === 7),
      '5d': eligible.filter((t) => Math.round((deadlineOf(t) - new Date(t.createdAt).getTime()) / 86400000) === 5),
      '3d': eligible.filter((t) => Math.round((deadlineOf(t) - new Date(t.createdAt).getTime()) / 86400000) === 3),
      '1d': eligible.filter((t) => Math.round((deadlineOf(t) - new Date(t.createdAt).getTime()) / 86400000) === 1),
    };
    const summary = {};
    for (const [bucket, tasks] of Object.entries(buckets)) {
      const rate = db.settings.samplingRates[bucket] || 0;
      const count = Math.min(tasks.length, Math.ceil(tasks.length * rate));
      summary[bucket] = { total: tasks.length, rate, sampled: count };
      const shuffled = tasks.slice().sort(() => crypto.randomInt(3) - 1);
      for (const task of shuffled.slice(0, count)) {
        if (db.reviews.some((r) => r.taskId === task.id && r.period === period)) continue;
        const review = {
          id: uid('rev'),
          taskId: task.id,
          caseId: task.caseId,
          type: 'monthly',
          period,
          bucket,
          assigneeId: user.role === 'verifier' ? user.id : null,
          assigneeName: user.role === 'verifier' ? user.name : '',
          requestedBy: user.id,
          requestedByName: user.name,
          reason: `月度抽样（期限${bucket}，比例${Math.round(rate * 100)}%）`,
          status: 'pending',
          verdict: null,
          opinion: '',
          createdAt: new Date().toISOString(),
        };
        db.reviews.push(review);
        pushTimeline(task, user.id, '月度抽样核查', review.reason);
        addNotification([task.ownerId, task.assigneeId].filter(Boolean), '任务被抽样复核', `任务「${task.title}」被抽中月度核查`, task.id);
      }
    }
    persist('reviews');
    persist('tasks');
    addAudit(user, 'monthly_sample', { period, summary });
    return sendJson(res, 200, { period, summary });
  }

  if (pathname === '/api/reviews' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    let items = db.reviews.slice();
    if (user.role === 'verifier') items = items.filter((r) => !r.assigneeId || r.assigneeId === user.id);
    if (user.role === 'user') items = items.filter((r) => db.tasks.some((t) => t.id === r.taskId && t.ownerId === user.id));
    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    items = items.map((r) => {
      const task = db.tasks.find((t) => t.id === r.taskId);
      return Object.assign({}, r, {
        progressPercent: task ? taskProgressPercent(task) : 0,
        progress: task ? taskProgressInfo(task) : null,
      });
    });
    return sendJson(res, 200, { items });
  }

  const verdictMatch = pathname.match(/^\/api\/reviews\/([^/]+)\/verdict$/);
  if (verdictMatch && method === 'POST') {
    const user = requireAuth(req, res, { roles: ['verifier', 'super_admin'] });
    if (!user) return;
    const review = db.reviews.find((r) => r.id === verdictMatch[1]);
    if (!review) return sendJson(res, 404, { error: '复核记录不存在' });
    const verdict = String(body.verdict || '');
    if (!['通过', '需整改', '不通过'].includes(verdict)) return sendJson(res, 400, { error: '请选择复核结论' });
    const opinion = String(body.opinion || '').trim();
    if (!opinion) return sendJson(res, 400, { error: '请填写复核意见' });
    review.status = 'completed';
    review.verdict = verdict;
    review.opinion = opinion;
    review.reviewedBy = user.id;
    review.reviewedByName = user.name;
    review.reviewedAt = new Date().toISOString();
    const task = db.tasks.find((t) => t.id === review.taskId);
    if (task) {
      task.reviewVerdict = verdict;
      task.reviewOpinion = opinion;
      pushTimeline(task, user.id, '复核裁决', `${verdict}；${opinion.slice(0, 200)}`);
      addNotification([task.ownerId, task.assigneeId].filter(Boolean), '复核结果已出', `任务「${task.title}」复核结论：${verdict}`, task.id);
    }
    persist('reviews');
    persist('tasks');
    addAudit(user, 'verdict', { reviewId: review.id, verdict });
    return sendJson(res, 200, { review });
  }

  if (pathname === '/api/dashboard' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const visibleTasks = db.tasks.filter((t) => {
      if (['verifier', 'super_admin'].includes(user.role)) return true;
      return t.ownerId === user.id || t.assigneeId === user.id;
    });
    const visibleCases = db.cases.filter((c) => canAccessCase(user, c));
    const graphJobs = visibleGraphJobs(user);
    const visibleTasksAll = visibleTasks.concat(graphJobs.map(graphTaskView));
    const group = (items, fn) => items.reduce((acc, item) => {
      const key = fn(item) || '未填写';
      acc[key] = (acc[key] || 0) + 1;
      return acc;
    }, {});
    return sendJson(res, 200, {
      totals: {
        cases: visibleCases.length + graphJobs.length,
        tasks: visibleTasks.length + graphJobs.length,
        completed: visibleTasks.filter((t) => t.status === 'completed').length + graphJobs.filter((j) => j.status === 'completed').length,
        active: visibleTasks.filter((t) => !isTerminal(t) && ['queued', 'running'].includes(t.autoStatus)).length + graphJobs.filter((j) => ['queued', 'running'].includes(j.status)).length,
        waitingManual: visibleTasks.filter((t) => !isTerminal(t) && t.autoStatus === 'completed' && !['submitted', 'skipped'].includes(t.manualStatus)).length + graphJobs.filter((j) => j.status === 'awaiting_confirmation').length,
        paused: visibleTasks.filter((t) => t.paused && !isTerminal(t)).length,
        cancelled: visibleTasks.filter((t) => t.status === 'cancelled').length,
        overdue: visibleTasks.filter((t) => !isTerminal(t) && daysLeft(t) != null && daysLeft(t) < 0).length,
        unassigned: visibleTasks.filter((t) => t.status === 'unassigned').length,
        reviews: db.reviews.filter((r) => ['pending', 'in_progress'].includes(r.status)).length,
      },
      overallPercent: visibleTasksAll.length
        ? Math.round(visibleTasksAll.reduce((s, t) => s + (t.kind === 'graph' ? (t.progressPercent || 0) : taskProgressPercent(t)), 0) / visibleTasksAll.length)
        : 0,
      casesPercent: (visibleCases.length + graphJobs.length)
        ? Math.round((visibleCases.reduce((s, c) => s + caseProgressInfo(c.id).percent, 0) + graphJobs.reduce((s, j) => s + (j.progress || 0), 0)) / (visibleCases.length + graphJobs.length))
        : 0,
      serialQueue: {
        busy: !!modelCurrentJob,
        current: modelCurrentJob ? Object.assign({}, modelCurrentJob) : null,
        pending: modelQueue.length,
        analysisPending: modelQueue.filter((j) => j.kind === 'analysis').length,
        parsePending: modelQueue.filter((j) => j.kind === 'parse').length,
        policy: '严格串行：同一时间仅处理一个事项/任务；解析与 OCR 排在自动校验任务之后',
      },
      byCategory: group(visibleTasksAll, (t) => t.category),
      byStatus: group(visibleTasksAll, (t) => t.status),
      byResult: group(visibleTasksAll, (t) => t.finalResult || '待出具'),
      byMonth: group(visibleTasksAll, (t) => t.createdAt.slice(0, 7)),
      byOwner: group(visibleTasks, (t) => t.ownerName),
      byAssignee: group(visibleTasks, (t) => t.assigneeName || '未分配'),
      workload: db.users.filter((u) => u.role === 'auditor' && u.status === 'active').map((u) => ({
        name: u.name,
        active: db.tasks.filter((t) => t.assigneeId === u.id && !isTerminal(t)).length,
      })).sort((a, b) => b.active - a.active),
    });
  }

  if (pathname === '/api/local-model/status' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const base = db.settings.ollamaBase || 'http://127.0.0.1:11434';
    let models = [], running = [], version = null, error = '', psError = '';
    const getJson = async (p) => {
      const r = await fetch(`${base}${p}`, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    };
    const [tagsResult, psResult, verResult] = await Promise.all([
      getJson('/api/tags').then((d) => ({ ok: true, data: d }), (e) => ({ ok: false, e })),
      getJson('/api/ps').then((d) => ({ ok: true, data: d }), (e) => ({ ok: false, e })),
      getJson('/api/version').then((d) => ({ ok: true, data: d }), (e) => ({ ok: false, e })),
    ]);
    if (verResult.ok) version = verResult.data.version || null;
    if (tagsResult.ok) {
      const psOk = psResult.ok;
      if (!psOk) psError = psResult.e.name === 'AbortError' ? '驻留模型查询超时' : `驻留模型查询失败：${psResult.e.message}`;
      const runningNames = new Set(psOk ? (psResult.data.models || []).map((m) => m.name) : []);
      models = (tagsResult.data.models || []).map((m) => ({
        name: m.name,
        sizeBytes: m.size || 0,
        params: (m.details && m.details.parameter_size) || '',
        quantization: (m.details && m.details.quantization_level) || '',
        family: (m.details && m.details.family) || '',
        modifiedAt: m.modified_at || null,
        capabilities: m.capabilities || [],
        // null = 驻留状态未知；不再误标为“未载入”
        loaded: psOk ? runningNames.has(m.name) : null,
      }));
      if (psOk) running = (psResult.data.models || []).map((m) => ({
        name: m.name,
        sizeVram: m.size_vram || 0,
        expiresAt: m.expires_at || null,
      }));
    } else {
      error = tagsResult.e.name === 'AbortError' ? '本地模型服务响应超时' : `本地模型服务不可用：${tagsResult.e.message}`;
    }
    const fallbackTask = db.tasks.find((t) => t.autoStatus === 'running') || null;
    const activeTaskId = modelCurrentJob && modelCurrentJob.kind === 'analysis' ? modelCurrentJob.taskId : null;
    const currentTaskObj = activeTaskId
      ? db.tasks.find((t) => t.id === activeTaskId)
      : (modelCurrentJob ? null : fallbackTask);
    const currentTask = currentTaskObj
      ? {
          id: currentTaskObj.id,
          title: currentTaskObj.title,
          caseNo: currentTaskObj.caseNo,
          startedAt: currentTaskObj.autoStartedAt || modelCurrentJob?.startedAt || null,
          percent: taskProgressPercent(currentTaskObj),
        }
      : null;
    const queuedCount = db.tasks.filter((t) => t.autoStatus === 'queued' && !isTerminal(t)).length;
    const runningCount = db.tasks.filter((t) => t.autoStatus === 'running' && !isTerminal(t)).length;
    const totalTasks = db.tasks.length;
    const displayBase = `http://${db.settings.lanAddress || '192.168.80.221'}:11434`;
    const startDetail = [...(currentTaskObj?.timeline || [])].reverse()
      .find((e) => /主审/.test(String(e.detail || '')))?.detail || '';
    const expectedModel = currentTaskObj?.analysisModel
      || (String(startDetail).match(/([\w.:-]+)\s+主审/) || [])[1]
      || db.settings.primaryAnalysisModel || db.settings.localModel || '';
    const expectedModelLoaded = expectedModel
      ? (models.find((m) => m.name === expectedModel)?.loaded ?? 'not-installed')
      : null;
    const residencyHint = runningCount > 0 && running.length === 0 && !psError
      ? '有任务处于“运行中”，但 Ollama 当前未显示驻留模型：任务可能仍在取文/组包阶段，或模型调用已结束等待后续步骤；请以任务时间线与下方“当前驻留”为准。'
      : '';
    return sendJson(res, 200, {
      version,
      models,
      running,
      error,
      psError,
      serviceStatus: error ? 'unavailable' : 'running',
      expectedModel,
      expectedModelLoaded,
      residencyHint,
      configured: {
        localModel: db.settings.localModel || '',
        parseModel: db.settings.parseModel || '',
        deepseekModel: db.settings.deepseekModel || '',
        ollamaBase: base,
        ollamaDisplayBase: displayBase,
      },
      queue: {
        currentJob: modelCurrentJob ? Object.assign({}, modelCurrentJob) : null,
        currentTask,
        queuedCount,
        runningCount,
        totalTasks,
        analysisPending: modelQueue.filter((j) => j.kind === 'analysis').length,
        parsePending: modelQueue.filter((j) => j.kind === 'parse').length,
        graphPending: modelQueue.filter((j) => j.kind === 'graph').length,
        pendingTotal: modelQueue.length,
        busy: !!modelCurrentJob,
        policy: '严格串行：同一时间仅处理一个事项/任务；解析、OCR 与图形翻译共用串行队列；空闲时自动卸载模型',
      },
      note: '所有本地模型请求均设置 keep_alive=0，任务结束后自动卸载；队列空闲时也会主动清理驻留模型，避免长期占用显存与内存。',
    });
  }

  // 主审模型候选项：供用户在创建任务时选择。默认 14B，可升级更高参数模型。
  if (pathname === '/api/models/options' && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const defaults = db.settings;
    const installed = new Set();
    try {
      const base = (defaults.ollamaBase || 'http://127.0.0.1:11434').replace(/\/$/, '');
      const r = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(6000) });
      if (r.ok) {
        const d = await r.json();
        (d.models || []).forEach((m) => installed.add(m.name));
      }
    } catch (_) { /* 服务不可用时仍返回候选清单，由前端标注 */ }
    const queueAhead = modelQueue.filter((j) => j.kind === 'analysis').length + (modelCurrentJob && modelCurrentJob.kind === 'analysis' ? 1 : 0);
    // 前端可传 filesBytes=总字节数、filesCount=文件数、hasVision=1，用于给出更贴近实际的预估
    const qp = parsed ? parsed.searchParams : new URLSearchParams();
    const filesBytes = Math.max(0, Number(qp.get('filesBytes')) || 0);
    const filesCount = Math.max(0, Number(qp.get('filesCount')) || 0);
    const hasVision = qp.get('hasVision') === '1';
    const category = qp.get('category') || '其他';
    const estimateFor = (name) => {
      const probe = {
        sourceFiles: [{ name: hasVision ? 'doc.pdf' : 'doc.txt', size: filesBytes }, ...Array(Math.max(0, filesCount - 1)).fill({ name: 'doc.txt', size: 0 })],
        analysisModel: name,
      };
      return estimateTaskMinutes(probe);
    };
    const cp = modelProfiles.CATEGORY_PROFILES[category] || modelProfiles.CATEGORY_PROFILES['其他'];
    const defaultModel = defaults.primaryAnalysisModel || defaults.localModel || 'qwen3:14b';
    const options = modelProfiles.optionsFor(category, installed, defaultModel, estimateFor)
      .filter((m) => VRAM_SAFE_MODELS.has(m.name));
    return sendJson(res, 200, {
      category,
      dimensions: modelProfiles.DIMENSIONS,
      keyDimensions: cp.keyDimensions,
      options,
      defaultModel,
      queueAhead,
      policy: '严格串行：同一时间仅处理一个事项/任务；所选模型仅用于主审，复核模型自动错开',
      note: cp.note,
    });
  }

  if (pathname.startsWith('/api/admin/')) {
    const user = requireAuth(req, res, { roles: ['super_admin'] });
    if (!user) return;

    if (pathname === '/api/admin/registrations' && method === 'GET') {
      return sendJson(res, 200, { items: db.registrations.filter((r) => r.status === 'pending') });
    }
    const regMatch = pathname.match(/^\/api\/admin\/registrations\/([^/]+)\/(approve|reject)$/);
    if (regMatch && method === 'POST') {
      const reg = db.registrations.find((r) => r.id === regMatch[1]);
      if (!reg) return sendJson(res, 404, { error: '注册申请不存在' });
      reg.status = regMatch[2] === 'approve' ? 'approved' : 'rejected';
      reg.reviewedAt = new Date().toISOString();
      reg.reviewedBy = user.id;
      if (reg.status === 'approved') {
        if (db.users.some((u) => u.username.toLowerCase() === reg.username)) return sendJson(res, 400, { error: '用户名已被占用' });
        db.users.push({
          id: uid('u'),
          username: reg.username,
          name: reg.name,
          departments: [reg.department],
          title: '注册用户',
          phone: reg.phone,
          email: reg.email,
          role: 'user',
          qualifications: [],
          status: 'active',
          salt: reg.salt,
          passwordHash: reg.passwordHash,
          mustChangePassword: false,
          createdAt: new Date().toISOString(),
          lastLoginAt: null,
          source: 'registration',
        });
        addNotification([regUserIdByUsername(reg.username)], '注册已通过', '你的注册申请已通过审核', null);
      }
      persist('registrations');
      persist('users');
      addAudit(user, `registration_${reg.status}`, { registrationId: reg.id });
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/admin/reset-requests' && method === 'GET') {
      return sendJson(res, 200, { items: db.resets.filter((r) => r.status === 'pending') });
    }
    const resetMatch = pathname.match(/^\/api\/admin\/reset-requests\/([^/]+)\/reset$/);
    if (resetMatch && method === 'POST') {
      const request = db.resets.find((r) => r.id === resetMatch[1]);
      if (!request) return sendJson(res, 404, { error: '重置申请不存在' });
      const target = db.users.find((u) => u.id === request.userId);
      if (!target) return sendJson(res, 404, { error: '用户不存在' });
      const pw = hashPassword(INITIAL_PASSWORD);
      target.salt = pw.salt;
      target.passwordHash = pw.hash;
      target.mustChangePassword = true;
      target.resetAt = new Date().toISOString();
      request.status = 'completed';
      request.processedBy = user.id;
      request.processedAt = new Date().toISOString();
      persist('users');
      persist('resets');
      addNotification([target.id], '密码已重置', `密码已重置为初始密码，请登录后修改：${INITIAL_PASSWORD}`, null);
      addAudit(user, 'reset_password', { userId: target.id, requestId: request.id });
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/admin/users' && method === 'GET') {
      return sendJson(res, 200, { items: db.users.map(publicUser) });
    }
    const userMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)$/);
    if (userMatch && method === 'PATCH') {
      const target = db.users.find((u) => u.id === userMatch[1]);
      if (!target) return sendJson(res, 404, { error: '用户不存在' });
      if (body.role !== undefined) {
        if (!ROLES[body.role]) return sendJson(res, 400, { error: '无效角色' });
        target.role = body.role;
      }
      if (body.status !== undefined) target.status = body.status === 'disabled' ? 'disabled' : 'active';
      if (body.qualifications !== undefined) {
        if (!Array.isArray(body.qualifications)) return sendJson(res, 400, { error: '资格列表格式错误' });
        target.qualifications = body.qualifications.filter((q) => db.settings.categories.includes(q));
      }
      if (body.departments !== undefined) target.departments = String(body.departments).split(/[,，]/).map((s) => s.trim()).filter(Boolean);
      if (body.title !== undefined) target.title = String(body.title).slice(0, 200);
      persist('users');
      addAudit(user, 'update_user', { userId: target.id, changes: Object.keys(body) });
      return sendJson(res, 200, { user: publicUser(target) });
    }

    if (pathname === '/api/admin/settings' && method === 'GET') {
      return sendJson(res, 200, { settings: db.settings });
    }
    if (pathname === '/api/admin/settings' && method === 'PUT') {
      const allowed = ['systemName', 'categories', 'localModel', 'parseModel', 'primaryAnalysisModel', 'crossCheckModel', 'arbiterModel', 'triageModel', 'maxInputChars', 'crossCheckMode', 'maxOutputTokens', 'numCtx', 'onlineArbiterEnabled', 'ocrMaxImages', 'ollamaBase', 'deepseekBase', 'deepseekModel', 'deepseekVisionModel', 'ocrEnabled', 'ocrModel', 'ocrMaxPages', 'autoReviewEnabled', 'reminderDays', 'samplingRates', 'folderIntake', 'notification'];
      for (const key of allowed) if (body[key] !== undefined) db.settings[key] = body[key];
      if (Array.isArray(db.settings.categories) && db.settings.categories.length) db.settings.categories = db.settings.categories.map((s) => String(s).trim()).filter(Boolean);
      persist('settings');
      addAudit(user, 'update_settings', { keys: Object.keys(body) });
      return sendJson(res, 200, { settings: db.settings });
    }

    if (pathname === '/api/admin/settings/deepseek-key' && method === 'POST') {
      const key = String(body.apiKey || '').trim();
      if (!key) return sendJson(res, 400, { error: 'API Key 不能为空' });
      const secrets = readJson(SECRETS_FILE, {});
      secrets.deepseekApiKey = key;
      saveJson(SECRETS_FILE, secrets);
      db.settings.deepseekConfigured = true;
      persist('settings');
      addAudit(user, 'update_deepseek_key', {});
      return sendJson(res, 200, { ok: true, message: 'DeepSeek API Key 已保存到本地服务器' });
    }

    // Shared-folder intake + external notification config
    if (pathname === '/api/admin/folder/settings' && method === 'POST') {
      if (body.folderIntake && typeof body.folderIntake === 'object') {
        const fi = body.folderIntake;
        for (const k of ['enabled', 'root', 'pollMs', 'order', 'maxPerTick', 'quietMs', 'maxFiles']) {
          if (fi[k] !== undefined) {
            if (k === 'enabled') db.settings.folderIntake.enabled = !!fi[k];
            else if (k === 'root') db.settings.folderIntake.root = String(fi[k] || '').trim();
            else db.settings.folderIntake[k] = Number(fi[k]);
          }
        }
        if (['deadline', 'fifo'].includes(fi.order)) db.settings.folderIntake.order = fi.order;
      }
      if (body.notification && typeof body.notification === 'object') {
        const n = body.notification;
        if (n.enabled !== undefined) db.settings.notification.enabled = !!n.enabled;
        if (Array.isArray(n.channels)) db.settings.notification.channels = n.channels.filter((c) => ['dingtalk', 'email'].includes(c));
        if (Array.isArray(n.events)) db.settings.notification.events = n.events.filter((e) => ['received', 'completed', 'failed', 'rejected'].includes(e));
        if (n.includeResultPath !== undefined) db.settings.notification.includeResultPath = !!n.includeResultPath;
        if (n.email && typeof n.email === 'object') Object.assign(db.settings.notification.email, n.email);
      }
      persist('settings');
      if (folderWatcher) folderWatcher.reload(db.settings);
      addAudit(user, 'update_folder_settings', { keys: Object.keys(body) });
      return sendJson(res, 200, { ok: true, folderIntake: db.settings.folderIntake, notification: db.settings.notification });
    }

    if (pathname === '/api/admin/folder/secrets' && method === 'POST') {
      const secrets = readJson(SECRETS_FILE, {});
      for (const k of ['dingtalkWebhook', 'dingtalkSecret', 'smtpPass']) {
        if (body[k] !== undefined) secrets[k] = String(body[k] || '').trim();
      }
      saveJson(SECRETS_FILE, secrets);
      addAudit(user, 'update_notification_secrets', { keys: Object.keys(body).filter((k) => ['dingtalkWebhook', 'dingtalkSecret', 'smtpPass'].includes(k)) });
      return sendJson(res, 200, { ok: true, message: '通知凭据已保存到本地服务器' });
    }

    if (pathname === '/api/admin/folder/status' && method === 'GET') {
      return sendJson(res, 200, {
        config: db.settings.folderIntake,
        notification: db.settings.notification,
        running: !!(folderWatcher && folderWatcher.root()),
        root: folderWatcher ? folderWatcher.root() : '',
        jobs: folderWatcher ? folderWatcher.jobs().slice(-50).reverse() : [],
      });
    }

    if (pathname === '/api/admin/folder/poll' && method === 'POST') {
      if (!folderWatcher) return sendJson(res, 400, { error: '共享文件夹监听未初始化' });
      try {
        const result = await folderWatcher.pollOnce();
        return sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    }

    if (pathname === '/api/admin/notification/test' && method === 'POST') {
      const result = await externalNotify('completed', {
        caseNo: 'TEST-NOTIFICATION',
        title: '共享文件夹投递｜通知测试',
        category: '系统测试',
        status: 'completed',
        result: '通过',
        detail: '这是一条通知通道连通性测试，请忽略',
        resultPath: '（测试，无结果文件）',
      });
      return sendJson(res, 200, result);
    }

    if (pathname === '/api/admin/audit' && method === 'GET') {
      return sendJson(res, 200, { items: db.audit.slice(-300).reverse() });
    }

    if (pathname === '/api/admin/audit-chain' && method === 'GET') {
      let lines = [];
      try { lines = fs.readFileSync(AUDIT_CHAIN_FILE, 'utf8').split(/\r?\n/).filter(Boolean); } catch (_) { /* empty */ }
      let items = [];
      try { items = lines.slice(-300).map((line) => JSON.parse(line)).reverse(); } catch (_) { items = []; }
      return sendJson(res, 200, { items, total: lines.length, file: 'logs/audit-chain.jsonl' });
    }

    if (pathname === '/api/admin/audit-chain/verify' && method === 'GET') {
      const result = verifyAuditChain();
      addAudit(user, 'verify_audit_chain', { ok: result.ok, count: result.count });
      return sendJson(res, 200, result);
    }

    // 更新 / 发版缓冲机制（仅超级管理员朱正强）
    if (pathname === '/api/admin/releases' && method === 'GET') {
      return sendJson(res, 200, releaseManager.summary());
    }
    if (pathname === '/api/admin/releases/stage' && method === 'POST') {
      const pending = releaseManager.stage({
        version: body.version, title: body.title, changes: body.changes, fixes: body.fixes,
        note: body.note, source: body.source || 'workbuddy', stagedBy: user.name,
      });
      addAudit(user, 'release_stage', { version: pending.version, title: pending.title, changes: pending.changes.length, fixes: pending.fixes.length });
      return sendJson(res, 200, { pending, summary: releaseManager.summary() });
    }
    if (pathname === '/api/admin/releases/cancel' && method === 'POST') {
      const db = releaseManager.cancelStage();
      addAudit(user, 'release_cancel', { previousPending: db.pending });
      return sendJson(res, 200, { ok: true, summary: releaseManager.summary() });
    }
    if (pathname === '/api/admin/releases/activate' && method === 'POST') {
      const result = releaseManager.requestActivation({ actorName: user.name, source: 'manual', force: !!body.force });
      addAudit(user, 'release_activate', {
        activated: result.activated, buffered: result.buffered, version: result.version || result.pending?.version,
        blockers: result.preflight?.blockers || [],
      });
      return sendJson(res, 200, result);
    }
    if (pathname === '/api/admin/releases/restart' && method === 'POST') {
      // 仅在闸门放行时允许安全重启以加载新代码
      const pf = releaseManager.preflight();
      if (!pf.safe) return sendJson(res, 409, { error: '存在在途任务，暂不能重启', preflight: pf });
      addAudit(user, 'release_restart_request', { currentVersion: releaseManager.load().currentVersion });
      scheduleSafeRestart('朱正强手动上线重启生效');
      return sendJson(res, 200, { ok: true, message: '正在安全重启服务以加载新版本，在途任务由启动恢复机制接管。' });
    }

    // 朱正强：全链路不可篡改日志汇总与分类显示
    if (pathname === '/api/admin/audit-summary' && method === 'GET') {
      const url = new URL(req.url, 'http://x');
      const typeFilter = url.searchParams.get('type') || '';
      const categoryFilter = url.searchParams.get('category') || '';
      const q = (url.searchParams.get('q') || '').toLowerCase();
      const limit = Math.min(500, Math.max(20, Number(url.searchParams.get('limit')) || 200));
      const categoryOf = (rec) => {
        if (rec.type === 'model_call') return '大模型运算';
        if (rec.type === 'task_exec') return '任务执行';
        if (rec.type === 'access') return '网络访问';
        const a = String(rec.action || '');
        if (/login|logout|password|register|reset/i.test(a)) return '登录与账号';
        if (/create_case|create_graph|intake/i.test(a)) return '任务建立';
        if (/review/i.test(a)) return '复核操作';
        if (/queue|pause|resume|cancel|retry|recheck|adjust|emergency/i.test(a)) return '队列与操作';
        return '其他操作';
      };
      let lines = [];
      try { lines = fs.readFileSync(AUDIT_CHAIN_FILE, 'utf8').split(/\r?\n/).filter(Boolean); } catch (_) {}
      const all = [];
      for (const line of lines.slice(-5000)) {
        try { all.push(JSON.parse(line)); } catch (_) {}
      }
      const byType = {}, byCategory = {}, byActor = {};
      for (const rec of all) {
        byType[rec.type || 'unknown'] = (byType[rec.type || 'unknown'] || 0) + 1;
        const c = categoryOf(rec);
        byCategory[c] = (byCategory[c] || 0) + 1;
        const who = rec.actorName || '匿名';
        byActor[who] = (byActor[who] || 0) + 1;
      }
      let items = all.filter((rec) => {
        if (typeFilter && rec.type !== typeFilter) return false;
        if (categoryFilter && categoryOf(rec) !== categoryFilter) return false;
        if (q) {
          const hay = `${rec.action || ''} ${rec.actorName || ''} ${rec.path || ''} ${JSON.stringify(rec.detail || {})}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      }).slice(-limit).reverse().map((rec) => Object.assign({}, rec, { category: categoryOf(rec) }));
      return sendJson(res, 200, {
        total: lines.length,
        byType, byCategory, byActor,
        chain: verifyAuditChain(),
        items,
      });
    }

    if (pathname === '/api/admin/backup/now' && method === 'POST') {
      return new Promise((resolve) => {
        const script = path.join(SCRIPTS_DIR, 'backup-core.ps1');
        const child = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { windowsHide: true });
        let out = '';
        let err = '';
        child.stdout.on('data', (c) => { out += c.toString(); });
        child.stderr.on('data', (c) => { err += c.toString(); });
        child.on('close', (code) => {
          addAudit(user, 'manual_backup', { code, output: out.trim().slice(-500) });
          if (code === 0) resolve(sendJson(res, 200, { ok: true, output: out.trim().slice(-1000) }));
          else resolve(sendJson(res, 500, { error: '备份失败', output: (err || out).trim().slice(-1000) }));
        });
      });
    }
  }

  const progressMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/progress$/);
  if (progressMatch && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const task = db.tasks.find((t) => t.id === progressMatch[1]);
    const caseObj = task ? db.cases.find((c) => c.id === task.caseId) : null;
    if (!task || !canAccessCase(user, caseObj)) return sendJson(res, 404, { error: '任务不存在或无权访问' });
    return sendJson(res, 200, {
      task: {
        id: task.id,
        caseId: task.caseId,
        status: task.status,
        autoStatus: task.autoStatus,
        manualStatus: task.manualStatus,
        finalResult: task.finalResult || '',
        manualResult: task.manualReview || null,
        autoReview: task.autoReview || null,
        completedAt: task.completedAt || null,
      },
      progress: taskProgressInfo(task),
    });
  }

  const retryMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/retry$/);
  if (retryMatch && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    const task = db.tasks.find((t) => t.id === retryMatch[1]);
    const caseObj = task ? db.cases.find((c) => c.id === task.caseId) : null;
    if (!task || !canAccessCase(user, caseObj)) return sendJson(res, 404, { error: '任务不存在或无权访问' });
    if (!db.settings.autoReviewEnabled) return sendJson(res, 400, { error: '自动校验未启用，无法重新执行' });
    const info = taskProgressInfo(task);
    if (!info.retryAvailable) return sendJson(res, 400, { error: '当前任务尚未满足重新执行条件' });
    const oldModel = task.analysisModel || '';
    if (body.analysisModel && modelProfiles.PROFILES[body.analysisModel]) {
      task.analysisModel = body.analysisModel;
    }
    resetForRerun(task);
    // 手动重新执行重置自动恢复预算，允许新一轮断点恢复
    task.checkpoints = Object.assign({}, task.checkpoints, { autoRecoverCount: 0, notifyRecoverLimit: false });
    pushTimeline(task, user.id, '重新执行自动校验',
      '手动重新排队（自动恢复预算已重置）' + (task.analysisModel !== oldModel ? `；主审模型 ${oldModel || '默认'} → ${task.analysisModel}` : ''));
    persist('tasks');
    addAudit(user, 'retry_auto_review', { taskId: task.id });
    enqueueAnalysis(task.id);
    return sendJson(res, 200, { ok: true, task });
  }

  // 再次执行：将原始文件 + 上次审核结果进行新一轮审核，先自查流程，换不同模型交叉检查
  const recheckMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/recheck$/);
  if (recheckMatch && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    const task = db.tasks.find((t) => t.id === recheckMatch[1]);
    const caseObj = task ? db.cases.find((c) => c.id === task.caseId) : null;
    if (!task || !canAccessCase(user, caseObj)) return sendJson(res, 404, { error: '任务不存在或无权访问' });
    if (!db.settings.autoReviewEnabled) return sendJson(res, 400, { error: '自动校验未启用，无法再次执行' });
    if (task.autoStatus === 'running' || task.autoStatus === 'queued') return sendJson(res, 400, { error: '当前任务正在审核或排队中，请等待完成' });
    const prevReview = task.autoReview || null;
    const round = (task.reviewRound || 1) + 1;
    const flowAudit = auditPreviousFlow(task, round);
    resetForRerun(task);
    task.reviewRound = round;
    const requestedModel = body.analysisModel && modelProfiles.PROFILES[body.analysisModel] ? body.analysisModel : null;
    if (requestedModel) task.analysisModel = requestedModel;
    pushTimeline(task, user.id, '发起再次执行', `第${round}次审核：自查上次流程并换用不同模型交叉检查${requestedModel ? `；指定主审模型 ${requestedModel}` : ''}`);
    persist('tasks');
    addAudit(user, 'recheck_review', { taskId: task.id, round, flowIssues: flowAudit.issues.length, analysisModel: requestedModel || null });
    enqueueAnalysis(task.id, { recheck: true, round, flowAudit, prevReview, analysisModel: requestedModel || undefined });
    return sendJson(res, 200, { ok: true, round, flowAudit, task });
  }

  // 暂停任务：仅对排队中/运行中的自动校验任务生效，标记暂停并阻止其被调度执行
  const pauseMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/pause$/);
  if (pauseMatch && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    const task = db.tasks.find((t) => t.id === pauseMatch[1]);
    const caseObj = task ? db.cases.find((c) => c.id === task.caseId) : null;
    if (!task || !canAccessCase(user, caseObj)) return sendJson(res, 404, { error: '任务不存在或无权访问' });
    if (isTerminal(task)) return sendJson(res, 400, { error: '任务已结束，无法暂停' });
    if (task.paused) return sendJson(res, 400, { error: '任务已处于暂停状态' });
    task.paused = true;
    task.pausedAt = new Date().toISOString();
    task.pausedBy = user.id;
    task.pausedByName = user.name;
    // 若正在运行，标记为待暂停；processModelQueue 会在当前模型调用返回后停止推进
    if (task.autoStatus === 'running') task.pauseRequested = true;
    pushTimeline(task, user.id, '暂停任务', '用户手动暂停，暂停期间不会继续自动校验');
    persist('tasks');
    addAudit(user, 'pause_task', { taskId: task.id });
    return sendJson(res, 200, { ok: true, task });
  }

  // 恢复任务：清除暂停标记，若原本排队/运行则重新入队
  const resumeMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/resume$/);
  if (resumeMatch && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    const task = db.tasks.find((t) => t.id === resumeMatch[1]);
    const caseObj = task ? db.cases.find((c) => c.id === task.caseId) : null;
    if (!task || !canAccessCase(user, caseObj)) return sendJson(res, 404, { error: '任务不存在或无权访问' });
    if (!task.paused) return sendJson(res, 400, { error: '任务未处于暂停状态' });
    task.paused = false;
    task.pauseRequested = false;
    task.pausedAt = null;
    task.pausedBy = null;
    task.pausedByName = null;
    pushTimeline(task, user.id, '恢复任务', '用户手动恢复，任务重新进入队列');
    if (task.autoStatus === 'queued' || task.autoStatus === 'running') {
      task.autoStatus = 'queued';
      task.autoStartedAt = null;
      persist('tasks');
      enqueueAnalysis(task.id);
    } else {
      persist('tasks');
    }
    addAudit(user, 'resume_task', { taskId: task.id });
    return sendJson(res, 200, { ok: true, task });
  }

  // 终止任务：立即取消排队/运行中的自动校验，任务进入 cancelled 终态
  const cancelMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/cancel$/);
  if (cancelMatch && method === 'POST') {
    const user = requireAuth(req, res);
    if (!user) return;
    const task = db.tasks.find((t) => t.id === cancelMatch[1]);
    const caseObj = task ? db.cases.find((c) => c.id === task.caseId) : null;
    if (!task || !canAccessCase(user, caseObj)) return sendJson(res, 404, { error: '任务不存在或无权访问' });
    if (isTerminal(task)) return sendJson(res, 400, { error: '任务已结束，无法终止' });
    // 从串行队列中移除该任务的待执行作业
    for (let i = modelQueue.length - 1; i >= 0; i--) {
      if (modelQueue[i].kind === 'analysis' && modelQueue[i].taskId === task.id) modelQueue.splice(i, 1);
    }
    task.cancelRequested = true;
    task.paused = false;
    task.pauseRequested = false;
    task.autoStatus = 'cancelled';
    task.autoError = null;
    task.status = 'cancelled';
    task.cancelledAt = new Date().toISOString();
    task.cancelledBy = user.id;
    task.cancelledByName = user.name;
    pushTimeline(task, user.id, '终止任务', '用户手动终止，任务已取消');
    persist('tasks');
    addAudit(user, 'cancel_task', { taskId: task.id });
    addNotification([task.ownerId, task.assigneeId].filter(Boolean), '任务已终止', `任务「${task.title}」已被 ${user.name} 终止`, task.id);
    return sendJson(res, 200, { ok: true, task });
  }

  const fileMatch = pathname.match(/^\/api\/files\/([^/]+)\/(.+)$/);
  if (fileMatch && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const caseObj = db.cases.find((c) => c.id === fileMatch[1]);
    if (!canAccessCase(user, caseObj)) return sendJson(res, 404, { error: '文件不存在或无权访问' });
    const requested = path.join(UPLOADS_DIR, fileMatch[1], decodeURIComponent(fileMatch[2]));
    const resultPath = path.join(UPLOADS_DIR, fileMatch[1], 'results', decodeURIComponent(fileMatch[2]));
    const filePath = fs.existsSync(requested) ? requested : (fs.existsSync(resultPath) ? resultPath : null);
    if (!filePath || !ensureInsideDir(path.join(UPLOADS_DIR, fileMatch[1]), filePath)) {
      return sendJson(res, 404, { error: '文件不存在' });
    }
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(filePath))}`,
    });
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  const previewMatch = pathname.match(/^\/api\/preview\/([^/]+)\/(.+)$/);
  if (previewMatch && method === 'GET') {
    const user = requireAuth(req, res);
    if (!user) return;
    const caseObj = db.cases.find((c) => c.id === previewMatch[1]);
    if (!canAccessCase(user, caseObj)) return sendJson(res, 404, { error: '文件不存在或无权访问' });
    const name = decodeURIComponent(previewMatch[2]).replace(/^results\//i, '');
    const resultPath = path.join(UPLOADS_DIR, previewMatch[1], 'results', name);
    if (!/\.docx$/i.test(name) || !fs.existsSync(resultPath) || !ensureInsideDir(path.join(UPLOADS_DIR, previewMatch[1]), resultPath)) {
      return sendJson(res, 404, { error: '报告文件不存在' });
    }
    const outHtml = path.join(UPLOADS_DIR, '.parse-tmp', `${uid('pv')}.html`);
    fs.mkdirSync(path.dirname(outHtml), { recursive: true });
    const r = spawnSync(PYTHON_BIN, [path.join(APP_DIR, 'preview_docx.py'), resultPath, outHtml], { cwd: APP_DIR, encoding: 'utf8' });
    if (r.status !== 0 || !fs.existsSync(outHtml)) {
      try { fs.unlinkSync(outHtml); } catch (_) {}
      return sendJson(res, 500, { error: '报告预览生成失败', detail: String(r.stderr || '').slice(0, 300) });
    }
    const htmlContent = fs.readFileSync(outHtml, 'utf8');
    try { fs.unlinkSync(outHtml); } catch (_) {}
    return sendJson(res, 200, { name, html: htmlContent });
  }

  sendJson(res, 404, { error: '接口不存在' });
}

function regUserIdByUsername(username) {
  const u = db.users.find((x) => x.username.toLowerCase() === String(username).toLowerCase());
  return u ? u.id : null;
}

folderWatcher = createFolderWatcher({
  settings: db.settings,
  dataDir: DATA_DIR,
  log,
  notify: externalNotify,
  onJob: async ({ job, files, linkTask }) => {
    const result = createFolderCaseAndTask(job, files);
    linkTask(result.taskId, result.caseNo);
    // Enqueue after taskId is linked so status hooks resolve correctly.
    if (db.settings.autoReviewEnabled) enqueueAnalysis(result.taskId);
    return result;
  },
});

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  let parsed;
  let pathname;
  let sessionUser = null;
  try {
    parsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    pathname = decodeURIComponent(parsed.pathname);
    sessionUser = getSessionUser(req);
  } catch (_) { /* logging still records malformed URLs */ }
  let auditWritten = false;
  const writeAccessAudit = () => {
    if (auditWritten) return;
    auditWritten = true;
    try {
      const actor = req._auditUser || sessionUser;
      const remote = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
      appendAuditChain({
        type: 'access',
        method: req.method,
        path: pathname || String(req.url || ''),
        queryKeys: parsed ? Array.from(parsed.searchParams.keys()).slice(0, 20) : [],
        status: res.statusCode,
        durationMs: Date.now() - started,
        ip: remote,
        userAgent: String(req.headers['user-agent'] || '').slice(0, 200),
        actorId: actor ? actor.id : null,
        actorName: actor ? actor.name : '匿名',
        role: actor ? actor.role : null,
        action: 'http_access',
        detail: {
          bodyKeys: req._auditBodyKeys || [],
          bodyBytes: Number(req.headers['content-length'] || 0),
        },
      });
    } catch (err) {
      log('ERROR', `Write access audit failed: ${err.message}`);
    }
  };
  res.on('finish', writeAccessAudit);
  res.on('close', writeAccessAudit);
  try {
    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, pathname, req.method);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      res.end();
      return;
    }
    if (pathname === '/') return serveStatic(res, path.join(PUBLIC_DIR, 'index.html'));
    const candidate = path.join(PUBLIC_DIR, pathname.replace(/^\/+/, ''));
    if (!ensureInsideDir(PUBLIC_DIR, candidate)) {
      res.writeHead(403);
      res.end();
      return;
    }
    return serveStatic(res, candidate);
  } catch (err) {
    log('ERROR', `${req.method} ${req.url}: ${err.stack || err.message}`);
    if (!res.headersSent) sendJson(res, 500, { error: '服务器内部错误', message: err.message });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  log('INFO', `Server listening on http://${HOST}:${PORT}`);
  try {
    const r = knowledgeBase.seedForeignRules();
    if (r.added) log('INFO', `涉外质量规则已入库 ${r.added} 条（累计 ${r.total} 条）`);
  } catch (err) { log('ERROR', `涉外规则入库失败: ${err.message}`); }
  try { updateChecker.generateAlert(); } catch (_) { /* ignore */ }
  runReminders();
  try { graphTranslation.recover(); } catch (err) { log('ERROR', `图形翻译任务恢复失败: ${err.message}`); }
  if (folderWatcher) folderWatcher.start();
  setTimeout(() => { unloadIdleModels().catch(() => {}); }, 5000);
  setTimeout(() => { runDailyBackup(); }, 15000);
});
// 定时断点巡检：每 5 分钟自动检查无最终产出的中断任务并恢复
setInterval(() => {
  runBreakpointRecovery().catch((err) => log('ERROR', `定时断点巡检失败: ${err.message}`));
}, 5 * 60 * 1000);

// 每日本地明文备份到 D:\sw-task-check-backup\YYYYMMDD（不加密，保留 30 天）。
// 服务内建调度，不依赖管理员权限的 Windows 计划任务；每小时检查当天是否已备份。
function runDailyBackup() {
  try {
    const backupRoot = 'D:\\sw-task-check-backup';
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const dest = path.join(backupRoot, stamp);
    const manifest = path.join(dest, 'BACKUP_MANIFEST.txt');
    if (fs.existsSync(manifest)) return; // 当天已备份
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(APP_DIR)) {
      if (name === 'sw-task-check-backup') continue;
      const src = path.join(APP_DIR, name);
      const dst = path.join(dest, name);
      try {
        const stat = fs.statSync(src);
        if (stat.isDirectory()) fs.cpSync(src, dst, { recursive: true, force: true });
        else fs.copyFileSync(src, dst);
      } catch (e) { /* 忽略正在写入的临时文件 */ }
    }
    fs.writeFileSync(manifest,
      `Backup created: ${new Date().toISOString()}\nSource: ${APP_DIR}\nDestination: ${dest}\nEncryption: none (local plaintext backup)\nRetention: 30 days\n`, 'utf8');
    fs.appendFileSync(path.join(backupRoot, 'backup.log'), `${new Date().toISOString()} OK ${dest}\n`, 'utf8');
    // 清理 30 天前
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    for (const name of fs.readdirSync(backupRoot)) {
      if (!/^\d{8}$/.test(name) || name === stamp) continue;
      const p = path.join(backupRoot, name);
      try { if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { recursive: true, force: true }); } catch (_) {}
    }
    log('INFO', `每日本地备份完成: ${dest}`);
  } catch (err) {
    log('ERROR', `每日本地备份失败: ${err.message}`);
  }
}
setInterval(() => { runDailyBackup(); }, 60 * 60 * 1000);

// 每周定期检查/更新（每 7 天一次；服务启动满 1 分钟后首次执行）
setTimeout(() => {
  try { runUpdateCheck(); } catch (err) { log('ERROR', `首次更新检查失败: ${err.message}`); }
}, 60 * 1000);
setInterval(() => {
  try { runUpdateCheck(); } catch (err) { log('ERROR', `每周更新检查失败: ${err.message}`); }
}, 7 * 24 * 60 * 60 * 1000);

async function runUpdateCheck() {
  const db0 = updateChecker.load();
  const last = db0.lastCheck ? new Date(db0.lastCheck).getTime() : 0;
  if (Date.now() - last < 6.5 * 24 * 60 * 60 * 1000) return; // 未满 6.5 天跳过（手动触发不受此限制）
  log('INFO', '开始每周工具/模型更新检查...');
  const r = await updateChecker.runCheck();
  if (r.added > 0) {
    addNotification(db.users.filter((u) => u.role === 'super_admin').map((u) => u.id),
      '工具/模型每周检查', `发现 ${r.added} 项更新建议，请在「系统管理 → 工具更新」审核`, null, `upd_weekly_${r.checkedAt}`);
    log('INFO', `每周检查发现 ${r.added} 项更新建议`);
  }
}

setInterval(() => {
  try { runReminders(); } catch (err) { log('ERROR', `Reminder job failed: ${err.message}`); }
}, 60 * 60 * 1000);

// Resume unfinished automatic reviews after restart.
// In-memory queue is lost on restart, so any task still queued OR running
// was interrupted mid-process and must be re-queued.
const recoverable = db.tasks
  .filter((task) => (task.autoStatus === 'queued' || task.autoStatus === 'running') && !isTerminal(task))
  .sort((a, b) => (deadlineOf(a) || Infinity) - (deadlineOf(b) || Infinity));
if (db.settings.autoReviewEnabled) {
  for (const task of recoverable) {
    task.autoStatus = 'queued';
    task.autoStartedAt = null;
    task.autoError = null;
    const now = new Date().toISOString();
    task.checkpoints = Object.assign({}, task.checkpoints || {}, { stage: 'created', queuedAt: now });
    pushTimeline(task, 'system', '自动校验恢复', '服务重启，任务按期限优先重新排队执行');
    persist('tasks');
    enqueueAnalysis(task.id);
  }
}
// 启动恢复后立即做一次断点巡检，覆盖 failed 与「完成但无最终产出」的任务
setTimeout(() => { runBreakpointRecovery().catch((err) => log('ERROR', `启动断点巡检失败: ${err.message}`)); }, 20000);
