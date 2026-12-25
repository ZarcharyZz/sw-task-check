'use strict';
// 底层工具/模型定期检查更新模块
// - 每周检查本地可下载大模型是否有更新（Ollama 已装模型 vs 官方 registry 最新 tag）
// - 每周检查 GitHub 上获得认可的更新模型/模式（高星、近期更新）
// - 发现更新 → 生成建议（pending）→ 超级管理员决定是否优化 → approved 时自动更新
// - 每次检查/审核后生成本地醒目提醒文件 UPDATES_ALERT.md
const fs = require('fs');
const path = require('path');
const https = require('https');

const DATA_DIR = path.join(__dirname, '..', 'data');
const PROPOSALS_FILE = path.join(DATA_DIR, 'update-proposals.json');
const ALERT_FILE = path.join(__dirname, '..', 'UPDATES_ALERT.md');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

// 平台关注的专业方向（用于 GitHub 相关性判断与模型优先级）
const FOCUS = {
  domains: ['专利', '知识产权', 'legal', 'patent', 'ip', '专利撰写', '专利审核', '翻译'],
  // 6GB 显存优先：参数规模不超过 30B，量化 q4 及以下
  vramGB: 6,
  preferredModelHints: ['qwen3.5', 'qwen3', 'qwen2.5', 'gemma', 'bge-m3', 'nomic-embed'],
};

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8');
}
function emptyDb() {
  return { version: '1.0.0', lastCheck: null, items: [] };
}
function load() {
  const db = readJson(PROPOSALS_FILE, null);
  return db && Array.isArray(db.items) ? db : emptyDb();
}
function persist(db) { db.updated = new Date().toISOString(); writeJson(PROPOSALS_FILE, db); }
function uid(prefix) { return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`; }

function settings() { return readJson(SETTINGS_FILE, {}); }

// ---- HTTP 工具 ----
function httpGetJson(url, headers = {}, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : require('http');
    const req = lib.get(url, { headers: { 'User-Agent': 'sw-task-check-update-checker/1.0', ...headers } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return httpGetJson(res.headers.location, headers, timeoutMs).then(resolve, reject);
      }
      let data = '';
      res.on('data', (c) => { data += c; if (data.length > 2e6) req.destroy(); });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`HTTP ${res.statusCode}`));
        try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('Invalid JSON')); }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

// ---- 本地 Ollama 已装模型 ----
async function listLocalModels() {
  const base = (settings().ollamaBase || 'http://127.0.0.1:11434').replace(/\/$/, '');
  const data = await httpGetJson(`${base}/api/tags`, {}, 8000);
  return (data.models || []).map((m) => ({
    name: m.name, size: m.size, modified: m.modified_at,
    family: m.details?.family || '', params: m.details?.parameter_size || '',
    quant: m.details?.quantization_level || '',
  }));
}

// ---- 检查本地模型是否有新版（查询 Ollama registry 的 tag manifest） ----
// Ollama 官方 registry 不提供公开的版本号 API，改用“library 模型 tag 列表”近似判断：
// 通过 ollama.com 的模型页无法稳定解析，故采用保守策略：
// 对已装模型，尝试 GET registry manifest，若返回 404/不存在则标记 unavailable；
// 若存在，对比 modified_at 与 registry 最后更新时间（无法拿到则按 30 天阈值提示人工复核）。
async function checkLocalModelUpdates(localModels) {
  const out = [];
  for (const m of localModels) {
    const name = m.name || '';
    if (!name || name.includes('/')) continue; // 仅检查官方 library 模型
    try {
      // Ollama registry manifest endpoint：返回模型配置，含 layers 摘要
      const tag = name.split(':')[1] || 'latest';
      const model = name.split(':')[0];
      const registryUrl = `https://registry.ollama.ai/v2/library/${model}/manifests/${tag}`;
      await httpGetJson(registryUrl, {}, 10000); // 能拿到说明模型仍在官方库
      // 无精确版本号，生成“待人工确认”的低优先级建议，每 7 天最多一次
      out.push({
        name, kind: 'local_model', verdict: 'review_needed',
        detail: `${name} 在官方库可用；本地版本时间 ${m.modified || '未知'}。官方 registry 不提供精确版本号，建议人工核对是否更新到最新 tag。`,
        preferred: isPreferred(name),
      });
    } catch (e) {
      // 非官方库或网络受限，跳过
    }
  }
  return out;
}
function isPreferred(name) {
  const n = String(name).toLowerCase();
  return FOCUS.preferredModelHints.some((h) => n.includes(h.toLowerCase()));
}
function paramsWithinVram(p) {
  const m = /(\d+(?:\.\d+)?)\s*b/i.exec(p || '');
  return m ? parseFloat(m[1]) <= 32 : true;
}

// ---- GitHub 检查：获得认可的更新模型/模式 ----
async function checkGitHub() {
  const out = [];
  const token = process.env.GITHUB_TOKEN || '';
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  // 搜索近期活跃的专利/IP NLP 高星仓库
  const queries = [
    'patent NLP',
    'legal LLM',
    'patent drafting AI',
    'intellectual property AI',
    '专利 大模型',
  ];
  for (const q of queries) {
    try {
      const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=5`;
      const data = await httpGetJson(url, headers, 15000);
      for (const r of (data.items || [])) {
        out.push({
          name: r.full_name, kind: 'github_repo', verdict: 'suggestion',
          detail: `GitHub ${r.stargazers_count} stars · 最近更新 ${r.pushed_at} · ${r.description || ''}`.slice(0, 400),
          url: r.html_url, stars: r.stargazers_count, pushed: r.pushed_at,
          preferred: relevantToPlatform(r.description || ''),
        });
      }
    } catch (e) { /* 单条查询失败不影响整体 */ }
  }
  // 去重
  const seen = new Set();
  return out.filter((x) => (seen.has(x.name) ? false : (seen.add(x.name), true)));
}
function relevantToPlatform(desc) {
  const d = String(desc || '').toLowerCase();
  return FOCUS.domains.some((k) => d.includes(String(k).toLowerCase()));
}

// ---- 建议去重：同一 name+kind 7 天内不重复生成 pending ----
function isRecent(db, name, kind, days = 7) {
  const cutoff = Date.now() - days * 864e5;
  return db.items.some((i) => i.name === name && i.kind === kind && new Date(i.createdAt).getTime() > cutoff);
}

// ---- 执行检查并生成建议 ----
async function runCheck() {
  const db = load();
  const report = { local: [], github: [], errors: [] };
  let localModels = [];
  try { localModels = await listLocalModels(); } catch (e) { report.errors.push(`本地模型列表: ${e.message}`); }
  try { report.local = await checkLocalModelUpdates(localModels); } catch (e) { report.errors.push(`本地更新检查: ${e.message}`); }
  try { report.github = await checkGitHub(); } catch (e) { report.errors.push(`GitHub 检查: ${e.message}`); }

  let added = 0;
  const now = new Date().toISOString();
  // 本地模型：合并为一条汇总建议（官方 registry 无精确版本号，逐条提示产生噪音）
  const localReview = report.local.filter((c) => c.verdict === 'review_needed');
  if (localReview.length && !isRecent(db, '__local_models__', 'local_summary')) {
    const names = localReview.map((c) => c.name);
    const preferred = localReview.filter((c) => c.preferred).map((c) => c.name);
    db.items.push({
      id: uid('upd'), status: 'pending',
      name: '__local_models__', kind: 'local_summary',
      detail: `本地已装 ${localReview.length} 个模型在官方库可用：${names.join('、')}。优先模型：${preferred.join('、') || '无'}。官方 registry 不提供精确版本号，请人工核对是否需要 ollama pull 更新到最新 tag。`,
      url: '', stars: 0, pushed: '', preferred: preferred.length > 0, verdict: 'review_needed',
      autoUpdateDone: false, createdAt: now, updatedAt: now,
    });
    added++;
  }
  // GitHub 候选项逐条生成建议：仅保留获得认可（≥100星）或平台高度相关且已有一定认可（≥50星）的项
  for (const c of report.github) {
    if (!c.name) continue;
    const worth = (c.stars || 0) >= 100 || (c.preferred && (c.stars || 0) >= 50);
    if (!worth) continue;
    if (isRecent(db, c.name, c.kind)) continue;
    db.items.push({
      id: uid('upd'), status: 'pending',
      name: c.name, kind: c.kind, detail: c.detail,
      url: c.url || '', stars: c.stars || 0, pushed: c.pushed || '',
      preferred: !!c.preferred, verdict: c.verdict || 'suggestion',
      autoUpdateDone: false, createdAt: now, updatedAt: now,
    });
    added++;
  }
  db.lastCheck = now;
  persist(db);
  generateAlert();
  return { checkedAt: now, localChecked: localModels.length, githubChecked: report.github.length, errors: report.errors, added };
}

// ---- 超管审核 ----
function review(user, id, decision, note) {
  const db = load();
  const item = db.items.find((i) => i.id === id);
  if (!item) throw new Error('建议不存在');
  if (item.status !== 'pending') throw new Error('该建议已审核');
  if (!['approved', 'rejected'].includes(decision)) throw new Error('无效决定');
  item.status = decision;
  item.reviewerId = user.id; item.reviewerName = user.name;
  item.reviewedAt = new Date().toISOString(); item.reviewNote = String(note || '').slice(0, 500);
  item.updatedAt = item.reviewedAt;
  persist(db);
  generateAlert();
  return item;
}

// ---- 自动更新：approved 且 kind=local_model 时执行 ollama pull ----
function applyApproved(item) {
  if (item.status !== 'approved' || item.autoUpdateDone) return { applied: false };
  if (item.kind === 'local_model' || item.kind === 'local_summary') {
    // ollama pull 通过 spawn 异步执行，由调用方（server）触发；此处仅标记候选
    // local_summary 时用 detail 中的模型名列表（由 server 解析）
    return { applied: true, name: item.name, needsPull: true, kind: item.kind };
  }
  // github_repo 类建议为“了解/评估”，approved 即视为采纳调研，无需自动拉取
  return { applied: false, note: '该建议为调研类，无需自动更新' };
}
function markAutoUpdated(id, result) {
  const db = load();
  const item = db.items.find((i) => i.id === id);
  if (!item) return null;
  item.autoUpdateDone = true;
  item.autoUpdateResult = String(result || '').slice(0, 500);
  item.updatedAt = new Date().toISOString();
  persist(db);
  generateAlert();
  return item;
}

// ---- 生成本地醒目提醒文件 ----
function generateAlert() {
  const db = load();
  const pending = db.items.filter((i) => i.status === 'pending');
  const approved = db.items.filter((i) => i.status === 'approved' && !i.autoUpdateDone);
  const rejected = db.items.filter((i) => i.status === 'rejected');
  const lines = [
    '# ⚠️ 工具 / 模型更新提醒',
    '',
    `> 自动检查时间：${db.lastCheck || '尚未检查'} · 生成：${new Date().toISOString()}`,
    '> 本文件由系统自动生成，请勿手动编辑。审核请在平台「系统管理 → 工具更新」中操作。',
    '',
  ];
  if (pending.length) {
    lines.push(`## 🔴 待超级管理员审核（${pending.length} 项）`, '');
    for (const i of pending.slice(0, 30)) {
      lines.push(`- **${i.name}** [${i.kind}${i.preferred ? ' · 优先推荐' : ''}] ${i.detail}`);
      if (i.url) lines.push(`  - 链接：${i.url}`);
    }
    lines.push('');
  }
  if (approved.length) {
    lines.push(`## 🟡 已批准待自动更新（${approved.length} 项）`, '');
    for (const i of approved.slice(0, 30)) lines.push(`- **${i.name}** [${i.kind}] ${i.detail}`);
    lines.push('');
  }
  if (!pending.length && !approved.length) {
    lines.push('## ✅ 当前无待处理更新', '', `最近 ${rejected.length} 项建议已驳回或处理。`, '');
  }
  lines.push('---', '', '检查范围：本地 Ollama 模型官方库可用性（需人工核对版本）；GitHub 近期活跃的专利/法律/翻译领域高星模型与工具。', '');
  fs.writeFileSync(ALERT_FILE, lines.join('\n'), 'utf8');
  return ALERT_FILE;
}

function list(status) {
  const db = load();
  let items = db.items;
  if (status) items = items.filter((i) => i.status === status);
  return {
    lastCheck: db.lastCheck,
    items: items.slice().sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')),
    alertFile: ALERT_FILE,
  };
}
function pendingCount() { return load().items.filter((i) => i.status === 'pending').length; }

module.exports = {
  FOCUS, ALERT_FILE,
  load, list, pendingCount, runCheck, review,
  applyApproved, markAutoUpdated, generateAlert,
};
