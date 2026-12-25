'use strict';
// 知识库统一模块：审核规则 / 判例学习 / 专业词库 三类内容
// - 人可阅读、理解、分析、分享、修改的资料库（Markdown/JSON 双形态）
// - 本地大模型可快速准确理解执行的规则（结构化字段 + 机器可读 tier/domain/jurisdiction）
// - 具备扩展性与柔性：所有用户可提交新内容，经超级管理员审核后生效；随任务执行自我迭代
//
// 数据模型（统一条目）：
// {
//   id, type: 'rule'|'case'|'term',
//   status: 'pending'|'approved'|'rejected',
//   // 通用
//   title, content, tags[], domain, jurisdiction,
//   // rule 专用
//   ruleId, tier, category,
//   // case 专用
//   caseNo, result, lesson, source,
//   // term 专用
//   zh, en, definition, synonyms,
//   // 审核元数据
//   submitterId, submitterName, submittedAt,
//   reviewerId, reviewerName, reviewedAt, reviewNote,
//   createdAt, updatedAt,
// }
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const KB_FILE = path.join(DATA_DIR, 'kb.json');
const RULES_FILE = path.join(__dirname, '..', 'rules', 'review-rules.json');
const CASES_FILE = path.join(__dirname, '..', 'knowledge-base', 'cases.json');
const GLOSSARY_FILE = path.join(__dirname, '..', 'rules', 'termbank', 'tech_glossary.json');
const FOREIGN_FILE = path.join(__dirname, '..', 'rules', 'foreign-filing-rules.json');

const TYPES = ['rule', 'case', 'term'];
const TYPE_LABELS = { rule: '审核规则', case: '判例学习', term: '专业词库' };
const STATUS_LABELS = { pending: '待审核', approved: '已通过', rejected: '已驳回' };

let cache = null;

function emptyDb() {
  return { version: '1.0.0', updated: new Date().toISOString(), items: [] };
}

function load() {
  if (cache) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(KB_FILE, 'utf8'));
    if (!Array.isArray(cache.items)) cache.items = [];
  } catch (_) {
    cache = emptyDb();
  }
  return cache;
}

function reload() { cache = null; return load(); }

function persist() {
  const db = load();
  db.updated = new Date().toISOString();
  fs.writeFileSync(KB_FILE, JSON.stringify(db, null, 2), 'utf8');
}

function uid(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

// ---- 种子导入：首次启动时从现有规则/判例/词库文件导入为已通过条目 ----
function seedIfEmpty() {
  const db = load();
  if (db.items.length) return db;
  const now = new Date().toISOString();
  const items = [];

  // 1) 审核规则：review-rules.json 的 commonRules / jurisdictions / domains
  try {
    const rules = JSON.parse(fs.readFileSync(RULES_FILE, 'utf8'));
    const pushRule = (r, group, jurisdiction, domain) => {
      if (!r || !r.id) return;
      items.push({
        id: uid('rule'), type: 'rule', status: 'approved',
        title: `[${r.id}] ${String(r.text || '').slice(0, 60)}`,
        content: r.text || '',
        ruleId: r.id, tier: r.tier || 'L3', category: group,
        domain: domain || 'general', jurisdiction: jurisdiction || 'CN',
        tags: [group, r.tier || 'L3'].filter(Boolean),
        source: '内置规则库（review-rules.json）',
        submitterId: 'system', submitterName: '系统导入', submittedAt: now,
        reviewerId: 'system', reviewerName: '系统导入', reviewedAt: now,
        createdAt: now, updatedAt: now,
      });
    };
    (rules.commonRules || []).forEach((r) => pushRule(r, '通用', 'CN', 'general'));
    for (const [j, jv] of Object.entries(rules.jurisdictions || {})) {
      (jv.rules || []).forEach((r) => pushRule(r, jv.label || j, j, 'general'));
    }
    for (const [d, dv] of Object.entries(rules.domains || {})) {
      (dv.rules || []).forEach((r) => pushRule(r, dv.label || d, 'CN', d));
    }
  } catch (e) { /* ignore */ }

  // 2) 判例：knowledge-base/cases.json
  try {
    const cases = JSON.parse(fs.readFileSync(CASES_FILE, 'utf8'));
    const list = Array.isArray(cases) ? cases : (cases.cases || []);
    for (const c of list) {
      const title = c['案例名称 / 案号'] || c.title || c.caseNo || '未命名判例';
      items.push({
        id: uid('case'), type: 'case', status: 'approved',
        title: String(title).slice(0, 120),
        content: c['核心撰写问题'] || c.content || '',
        caseNo: c['案例名称 / 案号'] || c.caseNo || '',
        result: c['结果'] || c.result || '',
        lesson: c['关键教训 / 可操作启示'] || c.lesson || '',
        source: c['权威来源'] || c.source || '判例库',
        domain: c['领域'] || c.domain || 'general',
        jurisdiction: c['法域'] || c.jurisdiction || 'CN',
        tags: [c['栏目'] || '实战案例', c['核验等级'] || ''].filter(Boolean),
        submitterId: 'system', submitterName: '系统导入', submittedAt: now,
        reviewerId: 'system', reviewerName: '系统导入', reviewedAt: now,
        createdAt: now, updatedAt: now,
      });
    }
  } catch (e) { /* ignore */ }

  // 3) 专业词库：tech_glossary.json（仅导入前 N 条，避免过大）
  try {
    const g = JSON.parse(fs.readFileSync(GLOSSARY_FILE, 'utf8'));
    const entries = (g.entries || []).slice(0, 2000);
    for (const e of entries) {
      items.push({
        id: uid('term'), type: 'term', status: 'approved',
        title: `${e.zh || ''} / ${e.en || ''}`,
        content: e.definition || '',
        zh: e.zh || '', en: e.en || '',
        definition: e.definition || '', synonyms: e.synonyms || '',
        domain: e.domain || 'common', jurisdiction: 'CN',
        tags: [e.field || '术语', e.domain || 'common'].filter(Boolean),
        source: e.source || 'open-termbank',
        submitterId: 'system', submitterName: '系统导入', submittedAt: now,
        reviewerId: 'system', reviewerName: '系统导入', reviewedAt: now,
        createdAt: now, updatedAt: now,
      });
    }
  } catch (e) { /* ignore */ }

  db.items = items;
  persist();
  return db;
}

// ---- 涉外新申请撰写/翻译规则：优先级最高，形式错误优先 ----
// 独立于 seedIfEmpty，可对已有库增量导入（按 foreignRuleId 去重）
function seedForeignRules() {
  const db = load();
  let added = 0;
  try {
    const data = JSON.parse(fs.readFileSync(FOREIGN_FILE, 'utf8'));
    const exist = new Set(db.items.filter((i) => i.foreign).map((i) => i.foreignRuleId));
    const now = new Date().toISOString();
    for (const r of data.rules || []) {
      if (!r.id || exist.has(r.id)) continue;
      db.items.push({
        id: uid('rule'), type: 'rule', status: 'approved',
        title: `[${r.id}] ${String(r.title || '').slice(0, 80)}`,
        content: r.content || '',
        ruleId: r.id, tier: 'L1', category: r.category || '通用',
        domain: 'foreign-filing', jurisdiction: 'MULTI',
        priority: r.priority != null ? r.priority : 99,
        checkType: r.checkType || 'llm',
        foreign: true, foreignRuleId: r.id,
        check: r.check || {}, source: r.source || '涉外质量规则集',
        tags: ['涉外', r.category || '通用', r.checkType || 'llm'].filter(Boolean),
        submitterId: 'system', submitterName: '系统导入', submittedAt: now,
        reviewerId: 'system', reviewerName: '系统导入', reviewedAt: now,
        createdAt: now, updatedAt: now,
      });
      added++;
    }
  } catch (e) { /* ignore */ }
  if (added) persist();
  return { added, total: db.items.filter((i) => i.foreign).length };
}

// ---- 查询 ----
function list(type, status, query, limit = 200) {
  const db = seedIfEmpty();
  let items = db.items;
  if (type && TYPES.includes(type)) items = items.filter((i) => i.type === type);
  if (status) items = items.filter((i) => i.status === status);
  if (query) {
    const q = String(query).toLowerCase();
    items = items.filter((i) =>
      (i.title || '').toLowerCase().includes(q) ||
      (i.content || '').toLowerCase().includes(q) ||
      (i.zh || '').toLowerCase().includes(q) ||
      (i.en || '').toLowerCase().includes(q) ||
      (i.tags || []).some((t) => String(t).toLowerCase().includes(q)));
  }
  return items.slice(0, limit);
}

function stats() {
  const db = seedIfEmpty();
  const byType = { rule: 0, case: 0, term: 0 };
  const byStatus = { pending: 0, approved: 0, rejected: 0 };
  for (const i of db.items) {
    byType[i.type] = (byType[i.type] || 0) + 1;
    byStatus[i.status] = (byStatus[i.status] || 0) + 1;
  }
  return { version: db.version, updated: db.updated, total: db.items.length, byType, byStatus };
}

// ---- 提交（所有用户） ----
function submit(user, payload) {
  const db = seedIfEmpty();
  const type = payload.type;
  if (!TYPES.includes(type)) throw new Error('无效的内容类型');
  const now = new Date().toISOString();
  const item = {
    id: uid(type), type, status: 'pending',
    title: String(payload.title || '').slice(0, 200),
    content: String(payload.content || '').slice(0, 4000),
    domain: payload.domain || 'general',
    jurisdiction: payload.jurisdiction || 'CN',
    tags: Array.isArray(payload.tags) ? payload.tags.map((t) => String(t).slice(0, 40)).slice(0, 10) : [],
    source: String(payload.source || '用户提交').slice(0, 200),
    submitterId: user.id, submitterName: user.name, submittedAt: now,
    createdAt: now, updatedAt: now,
  };
  if (type === 'rule') {
    item.ruleId = String(payload.ruleId || '').slice(0, 20);
    item.tier = payload.tier || 'L3';
    item.category = String(payload.category || '通用').slice(0, 40);
    if (payload.priority != null) item.priority = Number(payload.priority) || 99;
    if (payload.checkType) item.checkType = payload.checkType === 'deterministic' ? 'deterministic' : 'llm';
    if (payload.check && typeof payload.check === 'object') item.check = payload.check;
  } else if (type === 'case') {
    item.caseNo = String(payload.caseNo || '').slice(0, 120);
    item.result = String(payload.result || '').slice(0, 200);
    item.lesson = String(payload.lesson || '').slice(0, 2000);
  } else if (type === 'term') {
    item.zh = String(payload.zh || '').slice(0, 100);
    item.en = String(payload.en || '').slice(0, 200);
    item.definition = String(payload.definition || '').slice(0, 400);
    item.synonyms = String(payload.synonyms || '').slice(0, 200);
    if (!item.zh && !item.en) throw new Error('词条需至少填写中文或英文');
    if (!item.title) item.title = `${item.zh || ''} / ${item.en || ''}`;
  }
  if (!item.title) throw new Error('标题不能为空');
  db.items.push(item);
  persist();
  return item;
}

// ---- 审核（超级管理员） ----
function review(user, id, decision, note) {
  const db = seedIfEmpty();
  const item = db.items.find((i) => i.id === id);
  if (!item) throw new Error('条目不存在');
  if (item.status !== 'pending') throw new Error('该条目已审核');
  if (!['approved', 'rejected'].includes(decision)) throw new Error('无效的审核决定');
  item.status = decision;
  item.reviewerId = user.id;
  item.reviewerName = user.name;
  item.reviewedAt = new Date().toISOString();
  item.reviewNote = String(note || '').slice(0, 500);
  item.updatedAt = item.reviewedAt;
  persist();
  return item;
}

// ---- 删除（超级管理员） ----
function remove(user, id) {
  const db = seedIfEmpty();
  const idx = db.items.findIndex((i) => i.id === id);
  if (idx < 0) throw new Error('条目不存在');
  const [removed] = db.items.splice(idx, 1);
  persist();
  return removed;
}

// ---- 导出：人可阅读的 Markdown 资料库 ----
function exportMarkdown(type) {
  const items = list(type, 'approved', null, 10000);
  const label = type ? TYPE_LABELS[type] : '知识库';
  const lines = [`# ${label}（已通过）`, '', `> 导出时间：${new Date().toISOString()} · 共 ${items.length} 条`, ''];
  for (const i of items) {
    lines.push(`## ${i.title || '(无标题)'}`);
    if (i.type === 'rule') {
      lines.push(`- 规则编号：${i.ruleId || '-'} · 档位：${i.tier || '-'} · 分类：${i.category || '-'}`);
      lines.push(`- 领域：${i.domain || '-'} · 法域：${i.jurisdiction || '-'}` + (i.priority != null ? ` · 优先级：P${i.priority} · 执行：${i.checkType || 'llm'}` : ''));
    } else if (i.type === 'case') {
      lines.push(`- 案号：${i.caseNo || '-'} · 结果：${i.result || '-'}`);
      lines.push(`- 领域：${i.domain || '-'} · 法域：${i.jurisdiction || '-'} · 来源：${i.source || '-'}`);
    } else if (i.type === 'term') {
      lines.push(`- 中文：${i.zh || '-'} · 英文：${i.en || '-'}`);
      lines.push(`- 领域：${i.domain || '-'} · 同义词：${i.synonyms || '-'}`);
    }
    if (i.content) lines.push('', i.content);
    if (i.type === 'case' && i.lesson) lines.push('', `**关键教训**：${i.lesson}`);
    if (i.type === 'term' && i.definition) lines.push('', `**释义**：${i.definition}`);
    if (i.tags && i.tags.length) lines.push('', `标签：${i.tags.join('、')}`);
    lines.push('');
  }
  return lines.join('\n');
}

module.exports = {
  TYPES, TYPE_LABELS, STATUS_LABELS,
  load, reload, seedIfEmpty, seedForeignRules, list, stats,
  submit, review, remove, exportMarkdown,
};
