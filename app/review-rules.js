'use strict';
// Domain / jurisdiction aware rule selection, expression-aware prompt and model routing.
// Rules are data-driven: edit D:/sw-task-check/rules/review-rules.json without touching server.js.

const fs = require('fs');
const path = require('path');

const RULES_FILE = path.join(__dirname, '..', 'rules', 'review-rules.json');
let RULES = {};
try {
  RULES = JSON.parse(fs.readFileSync(RULES_FILE, 'utf8'));
} catch (err) {
  console.error('[review-rules] failed to load rules:', err.message);
}

function allRules() {
  const list = [...(RULES.commonRules || [])];
  for (const j of Object.values(RULES.jurisdictions || {})) list.push(...(j.rules || []));
  for (const d of Object.values(RULES.domains || {})) list.push(...(d.rules || []));
  return list;
}

function modelTier(modelName) {
  const name = String(modelName || '').toLowerCase();
  const routing = RULES.modelRouting || {};
  const tiers = routing.tiers || {};
  const keys = Object.keys(tiers).sort((a, b) => b.length - a.length);
  for (const k of keys) if (name.includes(k)) return tiers[k];
  return 2; // conservative default
}

function detectDomain(text) {
  const content = String(text || '').toLowerCase();
  const scores = {};
  for (const [key, domain] of Object.entries(RULES.domains || {})) {
    let score = 0;
    const hits = [];
    for (const kw of domain.keywords || []) {
      const k = kw.toLowerCase();
      if (content.includes(k)) { score += k.length >= 4 ? 2 : 1; hits.push(kw); }
    }
    scores[key] = { score, hits: hits.slice(0, 8), label: domain.label };
  }
  const ranked = Object.entries(scores).sort((a, b) => b[1].score - a[1].score);
  if (!ranked.length || ranked[0][1].score === 0) return { domain: 'general', label: '通用', confidence: 'low', hits: [] };
  const top = ranked[0];
  const second = ranked[1] || [null, { score: 0 }];
  return {
    domain: top[0],
    label: top[1].label,
    confidence: top[1].score >= 4 && top[1].score > second[1].score ? 'high' : 'medium',
    hits: top[1].hits,
  };
}

function detectJurisdiction(text, fields) {
  const content = `${String(text || '').slice(0, 12000)} ${JSON.stringify(fields || {})}`.toLowerCase();
  const patterns = [
    ['US', /\buspto\b|united states|美国专利|35\s*u\.?s\.?c|mpep|§\s*112|office action/i],
    ['EP', /\bepo\b|european patent|欧洲专利|epc\b|art\.?\s*84| guideline.*epc/i],
    ['CN', /\bcnipa\b|国家知识产权局|中国专利|专利法|专利审查指南|实质审查/i],
    ['PCT', /\bpct\b|wipo|pct\/|international application|国际申请/i],
    ['JP', /\bjpo\b|日本特许|japanese patent|特開|特许庁/i],
  ];
  for (const [code, re] of patterns) if (re.test(content)) return code;
  return 'CN'; // default: system is CN-oriented
}

const PRIORITY_IDS = new Set([
  'F01', 'F02', 'F03', 'F04', 'I01', 'I02', 'I03', 'E01', 'E02', 'E03', 'E04',
  'C06', 'C07', 'C08',
]);

function rulesFor(context) {
  const tier = context.tier || 3;
  const want = t => tier >= (t === 'L1' ? 1 : t === 'L2' ? 2 : 3);
  const picked = [];
  const seen = new Set();
  const push = (r, group) => {
    if (r && !seen.has(r.id) && want(r.tier)) {
      seen.add(r.id);
      picked.push({ id: r.id, group, text: r.text, priority: PRIORITY_IDS.has(r.id) ? 0 : 1 });
    }
  };
  (RULES.commonRules || []).forEach(r => push(r, '通用'));
  const j = (RULES.jurisdictions || {})[context.jurisdiction];
  if (j) (j.rules || []).forEach(r => push(r, j.label));
  const d = (RULES.domains || {})[context.domain];
  if (d) (d.rules || []).forEach(r => push(r, d.label));
  picked.sort((a, b) => a.priority - b.priority);
  // Cap keeps prompts usable while preserving all core form/clarity/consistency/expression rules.
  return picked.slice(0, 24).map(({ id, group, text }) => ({ id, group, text }));
}

function glossaryFor(domain) {
  const g = RULES.glossaries || {};
  const common = g.common || {};
  const domainTerms = g[domain] || {};
  return { ...common, ...domainTerms };
}

function buildRulePrompt(context) {
  const domainLabel = (RULES.domains || {})[context.domain]?.label || '通用';
  const jurisdictionLabel = (RULES.jurisdictions || {})[context.jurisdiction]?.label || context.jurisdiction || 'CN';
  const list = rulesFor(context).map(r => `- [${r.group}/${r.id}] ${r.text}`).join('\n');
  const glossary = context.includeGlossary ? glossaryFor(context.domain) : {};
  const glossaryText = Object.keys(glossary).length
    ? '\n术语对照（必须据此核对，不得自行改写）：\n' + Object.entries(glossary).map(([k, v]) => `${k}=${v}`).join('；') + '\n'
    : '';
  return `\n\n【适用法域】${jurisdictionLabel}【技术领域】${domainLabel}【模型档位】L${context.tier || 3}\n` +
    '按以下规则逐项核对；未覆盖项按通用规则处理；输出 issue 时须写明规则编号：\n' +
    list + glossaryText +
    '\n规则来源为官方审查指南/条约及公开术语库；若文本信息不足，标注“无法判断”，禁止编造。';
}

function compactExpression(inv) {
  if (!inv) return '（未提供结构化识别清单）';
  const f = inv.figures || {};
  const m = inv.formulas || {};
  const c = inv.molecularFormulas || {};
  const s = inv.sequences || {};
  return [
    `附图：说明书附图=[${(f.sheetNumbers || []).join(',')}]；附图说明=[${(f.briefDescriptionNumbers || []).join(',')}]；正文引用=[${(f.bodyCitedNumbers || []).join(',')}]；摘要附图=[${(f.abstractFigureNumbers || []).join(',')}]；文字附图标记=${(f.numeralsInText || []).slice(0, 40).map(x => x.name + x.numeral).join(',')}`,
    `公式：编号=[${(m.numberedFormulas || []).map(x => x.number).join(',')}]；表达式数=${m.mathLineCount || 0}；定义段=${m.definitionBlocks || 0}`,
    `分子式：${(c.molecularFormulas || []).map(x => `${x.raw}[原子计数:${Object.entries(x.atoms || {}).map(([e, n]) => e + n).join('')}]`).join(', ') || '未检出'}；通式=${(c.generalFormulaMarkers || []).join(',')}；取代基=${(c.substituentVariables || []).join(',')}`,
    `序列：SEQ ID NO=[${(s.seqIds || []).join(',')}]；有单独序列表=${!!s.hasSequenceListing}`,
  ].join('\n');
}

function buildRedlineDigest(context) {
  const d = RULES.redlineDigest || {};
  const jur = context.jurisdiction || 'CN';
  const p0map = d.P0 || {};
  const p0 = [p0map.ALL, p0map[jur]].filter(Boolean).join('；');
  const anchors = String((d.caseAnchors || {})[jur] || '').slice(0, 140);
  const lines = [];
  if (p0) lines.push('【P0红线】' + p0);
  if (anchors) lines.push('【判例锚点·禁编造】' + anchors);
  return lines.join('\n') + (lines.length ? '\n' : '');
}

function buildApplicationPrompt(context, deterministic, expressionInventory) {
  const domainLabel = (RULES.domains || {})[context.domain]?.label || '通用';
  const jurisdictionLabel = (RULES.jurisdictions || {})[context.jurisdiction]?.label || context.jurisdiction || 'CN';
  // Compact rule set + fact digest keep the prompt within a 4096-token context on 6GB VRAM GPUs.
  const list = rulesFor(context).slice(0, 9).map(r => `- [${r.id}] ${r.text.slice(0, 130)}`).join('\n');
  const redlines = buildRedlineDigest(context);
  const detIssues = (deterministic?.issues || []).slice(0, 8)
    .map(i => `- [确定性/${i.ruleId}/${i.severity}] ${i.description.slice(0, 90)}${i.evidence ? '｜' + i.evidence.slice(0, 30) : ''}`)
    .join('\n') || '- 无确定性命中';
  return `\n\n你是专利审查与申请文件校核专家。按【${jurisdictionLabel}】法域、【${domainLabel}】领域与模型档位 L${context.tier || 3} 审核以下申请文件。\n` +
    '第一要务是准确：只依据所给文本与下方结构化事实判断；信息不足时标注“无法判断”并说明缺失，禁止编造法条、文献、附图或实验数据。\n' +
    '审核重点（按优先级）：\n' +
    '1) 形式表达：章节完整、摘要字数与内容、权利要求编号/引用/禁用词、公式与分子式规范；\n' +
    '2) 清楚完整：技术问题—技术方案—有益效果相互适应，说明书充分公开可实施，权利要求类型与保护范围清楚、以说明书为依据；\n' +
    '3) 前后一致：同一对象名称/术语/数值单位/附图标记/公式变量/分子式全文一致，\'所述\' 有在先引出；\n' +
    '4) 附图、公式、分子式、序列表：结合下方结构化识别清单核对图文对应、变量定义与化学式一致性；无法读图时不要臆测图中内容。\n\n' +
    '【适用规则】\n' + list + '\n\n' +
    redlines +
    '【确定性前置校验结果（已核实的事实，无需重复判定，请复核是否遗漏或存在误报）】\n' + detIssues + '\n\n' +
    '【结构化表达识别清单（附图/公式/分子式/序列）】\n' + compactExpression(expressionInventory) + '\n\n' +
    '只输出严格 JSON，不要 Markdown：\n' +
    '{"result":"通过|需修改|不通过|无法判断","issues":[{"ruleId":"","category":"形式表达|清楚完整|前后一致|附图|公式|分子式|领域|法域","severity":"高|中|低","description":"","evidence":"","location":""}],"summary":"","expressionNotes":""}\n\n' +
    '文件内容：\n';
}

function resolveModel(settings, key, fallback) {
  const defaults = (RULES.modelRouting || {}).models || {};
  return (settings && settings[key]) || defaults[key] || fallback || 'qwen3.5:9b';
}

function chooseModels(context) {
  const settings = context.settings || {};
  const routing = RULES.modelRouting || {};
  const byCat = routing.byCategory || {};
  const route = byCat[context.category] || byCat['其他'] || {};
  const analysisModel = resolveModel(settings, route.analysis, settings.localModel);
  const extractionModel = resolveModel(settings, route.extraction, settings.parseModel);
  const crossCheckModel = resolveModel(settings, route.crosscheck, settings.crossCheckModel);
  const arbiterModel = resolveModel(settings, 'arbiter', analysisModel);
  const tier = modelTier(analysisModel);
  return {
    analysisModel,
    extractionModel,
    crossCheckModel,
    arbiterModel,
    onlineRole: route.online || 'crosscheck',
    tier,
    reason: route.reason || '',
    domain: context.domain,
    jurisdiction: context.jurisdiction,
    accuracyFirst: routing.accuracyFirst !== false,
    deterministicFirst: routing.deterministicFirst !== false,
  };
}

module.exports = {
  RULES,
  allRules,
  modelTier,
  detectDomain,
  detectJurisdiction,
  rulesFor,
  glossaryFor,
  buildRulePrompt,
  buildApplicationPrompt,
  compactExpression,
  chooseModels,
};
