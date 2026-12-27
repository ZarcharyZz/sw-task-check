'use strict';
// 本地技术领域翻译词库：领域识别、覆盖检查、词条迭代（管理员导入 / 案件审核 / 判例库）
const fs = require('fs');
const path = require('path');

const TB_DIR = path.join(__dirname, '..', 'rules', 'termbank');
const GLOSSARY_FILE = path.join(TB_DIR, 'tech_glossary.json');
const PENDING_FILE = path.join(TB_DIR, 'glossary_pending.json');
const CASES_FILE = path.join(__dirname, '..', 'knowledge-base', 'cases.json');

const DOMAIN_LABELS = {
  biomedical: '生物医药', chemistry: '化学/化合物', polymer: '高分子材料',
  telecom: '通信', software: '软件/计算机', semiconductor: '半导体/物理',
  mechanical: '机械/工程', legal: '法律/法域', common: '通用/专利',
  energy: '能源', environment: '环境', sep: '标准必要专利', general: '通用',
};

// 权威在线专业词库资源清单（本地词库未覆盖时建议同步）
const ONLINE_RESOURCES = {
  biomedical: ['WIPO Pearl (wipo.int/pearl) 生物医学多语种术语', 'MeSH 医学主题词表 (ncbi.nlm.nih.gov/mesh)'],
  chemistry: ['IUPAC 化学术语金书 (goldbook.iupac.org)', 'open-termbank chemistry.csv (CC BY 4.0)'],
  polymer: ['IUPAC 高分子术语 (polymer terminology)', 'open-termbank materials.csv'],
  telecom: ['3GPP 术语表 (3gpp.org)', 'ITU-T 电信术语 (itu.int)', 'open-termbank communication.csv'],
  software: ['IEEE 标准术语词典 (ieee.org)', 'open-termbank computer-science.csv'],
  semiconductor: ['IEEE 电子术语', 'SEMI 半导体术语 (semi.org)'],
  mechanical: ['ISO 机械工程术语', 'open-termbank engineering.csv'],
  legal: ['WIPO Lex 知识产权法律术语', 'UNTERM 联合国术语库', '术语在线 (termonline.cn)'],
  common: ['WIPO Pearl 专利术语', '术语在线 (termonline.cn)', 'CNIPA 专利审查指南术语'],
};

let cache = null;
function load() {
  if (cache) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(GLOSSARY_FILE, 'utf8'));
  } catch (_) {
    cache = { version: '0.0.0', entries: [], domains: [], sources: [] };
  }
  return cache;
}
function reload() { cache = null; return load(); }

function savePending(list) {
  fs.writeFileSync(PENDING_FILE, JSON.stringify({ updated: new Date().toISOString(), items: list }, null, 2), 'utf8');
}
function loadPending() {
  try { return JSON.parse(fs.readFileSync(PENDING_FILE, 'utf8')).items || []; } catch (_) { return []; }
}

function domainLabel(key) { return DOMAIN_LABELS[key] || key || '通用'; }

// 依据词库中英术语在文本中的命中次数判定技术领域
function detectTechDomain(text) {
  const content = String(text || '').slice(0, 60000).toLowerCase();
  const g = load();
  const scores = {};
  const matched = {};
  for (const e of g.entries || []) {
    if (!e.zh || !e.en) continue;
    const dom = e.domain || 'common';
    if (dom === 'common') continue;
    let hit = false;
    if (e.zh.length >= 2 && content.includes(e.zh.toLowerCase())) hit = true;
    if (!hit && e.en.length >= 4) {
      const token = e.en.split(/[\/;（(]/)[0].trim().toLowerCase();
      if (token.length >= 4 && content.includes(token)) hit = true;
    }
    if (hit) {
      scores[dom] = (scores[dom] || 0) + 1;
      (matched[dom] = matched[dom] || []).push(`${e.zh} / ${e.en}`);
    }
  }
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return { domain: 'general', label: '通用', score: 0, matchedTerms: [], coverageSummary: '本地词库无明确领域命中' };
  const top = ranked[0];
  const terms = [...new Set(matched[top[0]] || [])];
  return {
    domain: top[0], label: domainLabel(top[0]), score: top[1],
    matchedTerms: terms.slice(0, 40),
    coverageSummary: `命中本地词库「${domainLabel(top[0])}」领域 ${top[1]} 条术语；次领域：${ranked.slice(1, 3).map(([k, v]) => `${domainLabel(k)}(${v})`).join('、') || '无'}`,
    domainScores: ranked.slice(0, 6).map(([k, v]) => ({ domain: k, label: domainLabel(k), hits: v })),
    suggestedResources: ONLINE_RESOURCES[top[0]] || ONLINE_RESOURCES.common,
    needsSync: top[1] < 5,
  };
}

// 面向专利/技术文件的子领域判定：标题、摘要、文件名加权，正文降权，
// 抑制 legal 法律/专利通用词在普通技术专利中的误判（法域差异另由文书特征体现）。
function detectDocumentSubDomain({ fileNames = [], title = '', summary = '', headText = '', bodyText = '' } = {}) {
  const norm = (s) => String(s || '').toLowerCase();
  const high = norm([...fileNames, title, summary, headText].join('\n'));
  const body = norm(bodyText);
  const g = load();
  const scores = {};
  const matched = {};
  const toWordRe = (en) => {
    const token = String(en || '').split(/[\/;（(]/)[0].trim().toLowerCase();
    if (token.length < 4) return null;
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try { return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`); } catch (_) { return null; }
  };
  for (const e of g.entries || []) {
    if (!e.zh || !e.en) continue;
    const dom = e.domain || 'common';
    if (dom === 'common') continue;
    const zh = norm(e.zh);
    const enRe = toWordRe(e.en);
    const inHigh = (zh.length >= 2 && high.includes(zh)) || (enRe && enRe.test(high));
    const inBody = (zh.length >= 2 && body.includes(zh)) || (enRe && enRe.test(body));
    if (!inHigh && !inBody) continue;
    // 标题/摘要/文件名命中权重 3，仅正文命中权重 1；法律/法域术语在专利文本中普遍存在，降权
    const w = dom === 'legal' ? 0.25 : 1;
    const raw = inHigh ? 3 : 1;
    scores[dom] = (scores[dom] || 0) + (raw + (inHigh && inBody ? 1 : 0)) * w;
    (matched[dom] = matched[dom] || []).push(`${e.zh} / ${e.en}`);
  }
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  // 若标题/摘要有明确技术域命中，直接以技术域为准，避免正文法律词翻盘
  const top = ranked[0];
  if (!top || top[1] <= 0) {
    return { domain: 'general', label: '通用', score: 0, matchedTerms: [], domainScores: [], coverageSummary: '标题、摘要与文件名未命中明确技术领域' };
  }
  const terms = [...new Set(matched[top[0]] || [])];
  return {
    domain: top[0], label: domainLabel(top[0]), score: Math.round(top[1] * 10) / 10,
    matchedTerms: terms.slice(0, 40),
    domainScores: ranked.slice(0, 6).map(([k, v]) => ({ domain: k, label: domainLabel(k), hits: Math.round(v * 10) / 10 })),
    coverageSummary: `标题/摘要/文件名加权命中「${domainLabel(top[0])}」${Math.round(top[1] * 10) / 10} 分；次领域：${ranked.slice(1, 3).map(([k, v]) => `${domainLabel(k)}(${Math.round(v * 10) / 10})`).join('、') || '无'}`,
  };
}

// 检查给定领域下词库覆盖情况，并收集本次文本中的专业术语用于迭代
function coverageForDomain(text, domain) {
  const r = detectTechDomain(text);
  const dom = domain && domain !== 'general' ? domain : r.domain;
  const g = load();
  const content = String(text || '').slice(0, 60000).toLowerCase();
  const matched = [];
  for (const e of g.entries || []) {
    if (dom !== 'common' && e.domain !== dom && e.domain !== 'common') continue;
    const zh = String(e.zh || '').toLowerCase();
    const en = String(e.en || '').split(/[\/;（(]/)[0].trim().toLowerCase();
    if ((zh.length >= 2 && content.includes(zh)) || (en.length >= 4 && content.includes(en))) {
      matched.push(`${e.zh} / ${e.en}`);
    }
  }
  const uniq = [...new Set(matched)];
  const total = (g.entries || []).filter((e) => dom === 'common' || e.domain === dom || e.domain === 'common').length;
  return {
    domain: dom, domainLabel: domainLabel(dom),
    coverageSummary: `${domainLabel(dom)}本地词库 ${total} 条，本次命中 ${uniq.length} 条${uniq.length < 5 ? '（覆盖偏低，建议同步专业词库资源）' : ''}`,
    matchedTerms: uniq.slice(0, 40),
    suggestedResources: ONLINE_RESOURCES[dom] || ONLINE_RESOURCES.common,
    needsSync: uniq.length < 5,
    score: uniq.length,
  };
}

// 从审核/判例文本中抽取候选中英术语对，写入待迭代池
function recordTermsFromText(text, source) {
  const g = load();
  const content = String(text || '').slice(0, 60000);
  const known = new Set((g.entries || []).map((e) => `${e.zh.toLowerCase()}|${e.en.toLowerCase()}`));
  const pending = loadPending();
  const seen = new Set(pending.map((p) => `${p.zh.toLowerCase()}|${p.en.toLowerCase()}`));
  let added = 0;
  // 中文术语 + 紧邻英文括注
  const re = /([\u4e00-\u9fff]{2,12})\s*[（(]\s*([A-Za-z][A-Za-z0-9\s\-/]{1,40})\s*[）)]/g;
  for (const m of content.matchAll(re)) {
    const zh = m[1].trim();
    const en = m[2].trim();
    if (zh.length < 2 || en.length < 2) continue;
    const k = `${zh.toLowerCase()}|${en.toLowerCase()}`;
    if (known.has(k) || seen.has(k)) continue;
    seen.add(k);
    pending.push({ zh, en, source: source || '案件审核', status: 'pending', added: new Date().toISOString() });
    added += 1;
  }
  if (added) savePending(pending.slice(-2000));
  return { added, pendingTotal: Math.min(pending.length, 2000) };
}

// 管理员导入词条：去重后并入 tech_glossary.json
function importEntries(items, source) {
  const g = load();
  const known = new Set((g.entries || []).map((e) => `${e.zh.toLowerCase()}|${e.en.toLowerCase()}`));
  let added = 0, updated = 0;
  for (const it of items || []) {
    const zh = String(it.zh || '').trim();
    const en = String(it.en || '').trim();
    if (!zh || !en) continue;
    const k = `${zh.toLowerCase()}|${en.toLowerCase()}`;
    if (known.has(k)) { updated += 1; continue; }
    known.add(k);
    g.entries.push({
      id: `T${String(g.entries.length + 1).padStart(5, '0')}`,
      domain: it.domain || 'common', field: it.field || '导入',
      zh, en, definition: String(it.definition || '').slice(0, 400),
      synonyms: String(it.synonyms || '').slice(0, 200),
      source: it.source || source || '管理员导入', status: 'active',
      added: new Date().toISOString().slice(0, 10),
    });
    added += 1;
  }
  g.domains = [...new Set(g.entries.map((e) => e.domain))];
  g.entryCount = g.entries.length;
  g.updated = new Date().toISOString().slice(0, 10);
  fs.writeFileSync(GLOSSARY_FILE, JSON.stringify(g, null, 2), 'utf8');
  reload();
  return { added, duplicate: updated, total: g.entryCount };
}

// 从判例库补充术语
function importFromCases() {
  try {
    const cases = JSON.parse(fs.readFileSync(CASES_FILE, 'utf8'));
    const items = (Array.isArray(cases) ? cases : cases.cases || []).map((c) => ({
      zh: c.title_zh || c.zh || '', en: c.title_en || c.en || '',
      domain: 'legal', field: '判例库', source: c.id || 'cases',
    }));
    return importEntries(items, '判例库');
  } catch (_) { return { added: 0, duplicate: 0, total: (load().entries || []).length }; }
}

function stats() {
  const g = load();
  const byDomain = {};
  for (const e of g.entries || []) byDomain[e.domain] = (byDomain[e.domain] || 0) + 1;
  return {
    version: g.version, updated: g.updated, entryCount: g.entryCount || (g.entries || []).length,
    license: g.license, sources: g.sources, byDomain,
    pendingCount: loadPending().length,
    onlineResources: ONLINE_RESOURCES,
  };
}

module.exports = {
  load, reload, stats, domainLabel, detectTechDomain, detectDocumentSubDomain, coverageForDomain,
  recordTermsFromText, importEntries, importFromCases, loadPending, savePending,
};
