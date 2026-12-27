'use strict';
// 子工作流规则与资料-事项匹配度核查
// 数据驱动：类别画像读自 rules/review-rules.json workflowProfiles，
// 通知书答复法规读自 rules/office-action-rules.json。

const fs = require('fs');
const path = require('path');
const reviewRules = require('./review-rules');

const RULES_DIR = path.join(__dirname, '..', 'rules');
function loadJson(name) {
  try { return JSON.parse(fs.readFileSync(path.join(RULES_DIR, name), 'utf8')); }
  catch (_) { return {}; }
}
let officeActionRules = loadJson('office-action-rules.json');
function reload() { officeActionRules = loadJson('office-action-rules.json'); }
function getOfficeActionRules() { return officeActionRules; }

const WORKFLOW_CATEGORIES = ['申请文件审核', '翻译审核', '通知书答复审核', '其他'];
const FORM_MANDATORY = true;

// 资料特征指纹（确定性，供匹配度核查使用）
const DOC_SIGNALS = {
  '申请文件审核': [
    [/权利要求书|权利要求\s*\d|claims?\b/i, 3],
    [/说明书摘要|摘\s*要|abstract\b/i, 2],
    [/技术领域|背景技术|发明内容|具体实施方式|附图说明|technical field|background|summary of the invention/i, 3],
    [/说明书|specification|description of the invention/i, 2],
    [/一种.{0,20}(方法|装置|系统|设备|化合物|组合物|介质)/, 2],
  ],
  '翻译审核': [
    [/译文|翻译|原文|对照|translation|translated|target language/i, 3],
    [/[\u4e00-\u9fff]{15,}[\s\S]{0,60}[A-Za-z]{20,}|[A-Za-z]{20,}[\s\S]{0,60}[\u4e00-\u9fff]{15,}/, 3],
    [/[\u4e00-\u9fff]/, 0],
    [/信达雅|术语表|术语对照|glossary/i, 2],
    // 目标语种文档编号（含国别/地区简写，如 HP202600702US / GZHA202500730EP）
    [/[A-Za-z]{0,8}(?:HA|HP)\d{3,}[A-Z]{2,3}\b/i, 2],
  ],
  '通知书答复审核': [
    [/审查意见通知书| Office Action|office action|拒絶理由通知書|의견제출통지서|補正通知|补正通知书|驳回决定|決定的/i, 4],
    [/对比文件|引用文献|cited document|prior art document|最接近的现有技术|closest prior art/i, 3],
    [/创造性|新颖性|inventive step|non-obvious|obviousness|§\s*103|§\s*102|专利法第22条|第29条|Art\.?\s*56/i, 3],
    [/意见陈述书|答复|remarks|response to office action|意见书|補正書|补正书|权利要求修改|amendment/i, 2],
    [/审查员|examiner|审查部门|发文日|通知书编号|application no/i, 2],
  ],
  '图形翻译': [
    [/FIG\.?\s*\d|图\s*\d+\s*[-—]/i, 2],
    [/附图替换|图形翻译|说明书附图/, 3],
  ],
};

// 法域指纹
const JURISDICTION_SIGNALS = {
  CN: [[/国家知识产权局|CNIPA|中国专利|专利法|专利审查指南|实质审查|CN\d{8,}/i, 3]],
  US: [[/USPTO|United States|美国专利|35\s*U\.?S\.?C|MPEP|§\s*112|§\s*101|office action/i, 3]],
  EP: [[/EPO|European Patent|欧洲专利|EPC\b|Art\.?\s*8[34]|Guidelines for Examination/i, 3]],
  PCT: [[/\bPCT\b|WIPO|国际检索报告|ISR|WO-ISA|国际申请|IPRP/i, 3]],
  JP: [[/JPO|日本特许|特许庁|特開|拒絶理由通知書|特许法/i, 3]],
  KR: [[/KIPO|韩国特许|특허청|의견제출통지서|거절결정/i, 3]],
};

function scoreSignals(text, signals) {
  let score = 0;
  const hits = [];
  for (const [re, weight] of signals) {
    if (!weight) continue;
    const m = re.exec(text);
    if (m) { score += weight; hits.push(m[0].slice(0, 30)); }
  }
  return { score, hits };
}

function detectJurisdiction(text, fileNames, hint) {
  if (hint && JURISDICTION_SIGNALS[hint]) return { jurisdiction: hint, confidence: 'high', source: '用户指定', hits: [] };
  const corpus = `${String(text || '').slice(0, 20000)}\n${(fileNames || []).join(' ')}`;
  const ranked = Object.entries(JURISDICTION_SIGNALS).map(([code, signals]) => ({ code, ...scoreSignals(corpus, signals) }))
    .sort((a, b) => b.score - a.score);
  if (!ranked.length || ranked[0].score === 0) return { jurisdiction: 'CN', confidence: 'low', source: '默认', hits: [] };
  const top = ranked[0];
  const second = ranked[1] || { score: 0 };
  return {
    jurisdiction: top.code,
    confidence: top.score >= 3 && top.score > second.score ? 'high' : 'medium',
    source: '文本特征',
    hits: top.hits,
  };
}

// 兼容关系：申请文件与翻译件在文本结构上天然重叠（译文仍按权利要求书/说明书排布，
// 且含目标语种文档编号 HP202600702US 等），不得仅凭申请文件特征判翻译审核为不匹配。
const COMPATIBLE = {
  '翻译审核': ['申请文件审核', '其他'],
  '申请文件审核': ['翻译审核', '其他'],
  '其他': ['申请文件审核', '翻译审核'],
};
// 独占强特征：一旦明显命中，基本可确定资料归属（通知书答复 / 图形翻译）
const EXCLUSIVE_STRONG = ['通知书答复审核', '图形翻译'];
function isExclusiveConflict(detected, category) {
  return EXCLUSIVE_STRONG.includes(detected) && detected !== category && !COMPATIBLE[category]?.includes(detected);
}

// 资料-事项匹配度核查：确定性优先，返回是否匹配、检测类型、建议事项、理由、法域
function checkIntakeMatch({ category, text, fileNames, fields }) {
  const corpus = `${String(text || '').slice(0, 30000)}\n${(fileNames || []).join(' ')}`;
  const scores = {};
  for (const [cat, signals] of Object.entries(DOC_SIGNALS)) {
    scores[cat] = scoreSignals(corpus, signals);
  }
  const ranked = Object.entries(scores).sort((a, b) => b[1].score - a[1].score);
  const detected = ranked[0][0];
  const detectedScore = ranked[0][1].score;
  const second = ranked[1] || [null, { score: 0 }];
  const declaredScore = scores[category]?.score || 0;

  const jur = detectJurisdiction(text, fileNames, fields?.jurisdiction || fields?.targetOffice);
  const reasons = [];
  let matched = true;
  let confidence = 'high';
  let suggestedCategory = null;

  // 翻译审核的显式线索：源/目标语种选择、目标语种文档编号（含国别/地区简写）
  const translationHint = category === '翻译审核' && (
    !!(fields?.sourceLang && fields?.targetLang) ||
    /[A-Za-z]{0,8}(?:HA|HP)\d{3,}[A-Z]{2,3}\b/i.test(corpus)
  );
  if (translationHint) {
    reasons.push('已识别为翻译审核资料（含源/目标语种设置或目标语种文档编号）；译文通常保留申请文件结构，属正常情形。');
  }

  // 图形翻译已独立，若上传的主要是图片且选了文字审核类，也提示
  if (detectedScore === 0) {
    confidence = 'low';
    reasons.push('未能从上传文件中提取到足以判定资料类型的文本特征，需人工确认。');
  } else {
    reasons.push(`检测到的资料类型最接近「${detected}」（得分 ${detectedScore}，命中：${(ranked[0][1].hits || []).slice(0, 4).join('、') || '特征词'}）。`);
    if (detected !== category) {
      const gap = detectedScore - declaredScore;
      const lead = detectedScore - second[1].score;
      // 独占强特征冲突（通知书答复 / 图形翻译）：明显领先则拦截
      if (isExclusiveConflict(detected, category) && detectedScore >= 4 && gap >= 3 && lead >= 1) {
        matched = false;
        confidence = 'high';
        suggestedCategory = detected;
        reasons.push(`与所选「${category}」不符：所选分类特征得分仅 ${declaredScore}。判定资料实为「${detected}」类，建议转到对应工作流。`);
      } else if (COMPATIBLE[category]?.includes(detected)) {
        // 兼容类别：允许通过，仅提示人工核对
        confidence = 'medium';
        reasons.push(`所选「${category}」与「${detected}」资料结构兼容（译文/申请文件均含权利要求书、说明书等），不拦截；请确认语种、双语对应与译文方向。`);
      } else if (detectedScore >= 4 && gap >= 3 && lead >= 1) {
        matched = false;
        confidence = 'high';
        suggestedCategory = detected === '图形翻译' ? '图形翻译' : detected;
        reasons.push(`与所选「${category}」不符：所选分类特征得分仅 ${declaredScore}。判定资料实为「${detected}」类，建议转到对应工作流。`);
      } else {
        confidence = 'medium';
        reasons.push(`与所选「${category}」存在一定偏差，但文本特征不足以确定，请人工核对文件类型与事项。`);
      }
    }
  }

  // 通知书答复审核：法域必须明确，若与所选专利局冲突则提示
  if (category === '通知书答复审核' && fields?.jurisdiction && jur.source === '文本特征' && jur.confidence === 'high' && jur.jurisdiction !== fields.jurisdiction) {
    matched = false;
    reasons.push(`通知书文本显示发文局为 ${jur.jurisdiction}，与所选「${fields.jurisdiction}」不一致，须按实际发文局法规答复。`);
  }

  return {
    matched,
    confidence,
    detectedCategory: detected,
    detectedScore,
    declaredScore,
    suggestedCategory,
    translationHint,
    jurisdiction: jur.jurisdiction,
    jurisdictionConfidence: jur.confidence,
    jurisdictionSource: jur.source,
    jurisdictionHits: jur.hits,
    reasons,
    signals: Object.fromEntries(Object.entries(scores).map(([k, v]) => [k, v.score])),
  };
}

// 形式问题必审清单（报告与提示词统一口径）
function formChecklistFor(category) {
  const profile = reviewRules.RULES?.workflowProfiles?.[category] || reviewRules.RULES?.workflowProfiles?.['其他'] || {};
  return profile.formChecks || [];
}
function substantiveChecklistFor(category) {
  const profile = reviewRules.RULES?.workflowProfiles?.[category] || reviewRules.RULES?.workflowProfiles?.['其他'] || {};
  return profile.substantiveChecks || [];
}
function profileBasis(category) {
  const profile = reviewRules.RULES?.workflowProfiles?.[category] || reviewRules.RULES?.workflowProfiles?.['其他'] || {};
  return profile.basis || '';
}

// 三类子工作流差异化提示词（形式必审 + 实质审查 + 法域/信达雅/通知书答复适应性）
function buildWorkflowPrompt({ category, jurisdiction, domain, domainLabel: explicitDomainLabel, tier, formChecklist, substantiveChecklist, glossaryTerms, deterministicSummary, extraRules }) {
  const jurLabel = (reviewRules.RULES?.jurisdictions?.[jurisdiction]?.label) || jurisdiction || 'CN';
  const domainLabel = explicitDomainLabel || (reviewRules.RULES?.domains?.[domain]?.label) || '通用';
  const formLines = (formChecklist || []).map((x, i) => `${i + 1}) ${x}`).join('\n');
  const subLines = (substantiveChecklist || []).map((x, i) => `${i + 1}) ${x}`).join('\n');
  const glossary = (glossaryTerms || []).length
    ? '\n【子领域专业词库（必须据此核对，不得自行改写）】\n' + glossaryTerms.slice(0, 40).join('；') + '\n'
    : '';
  const det = deterministicSummary ? `\n【确定性前置校验（已核实事实，请复核是否遗漏或误报，勿重复判定）】\n${deterministicSummary}\n` : '';

  let specific = '';
  if (category === '申请文件审核') {
    const oa = officeActionRules.jurisdictions?.[jurisdiction];
    specific = `\n【拟递交专利局】${jurLabel}（适用法规：${oa?.authority || '该局现行专利法与审查指南'}）\n` +
      '请严格区分拟递交专利局，按该局审查规则执行；先清零形式问题，再评估实质问题（清楚/支持/充分公开/单一性/必要技术特征/新颖性创造性风险/修改不超范围）。\n' +
      '形式问题为必审项，即使未发现问题，也须在 summary 或 issues 中明确写出「形式审查：已逐项核查，未发现形式问题」或逐项给出结论。\n';
  } else if (category === '翻译审核') {
    specific = `\n【翻译审查准则·信达雅】\n第一要务是「信」：术语、数值、单位、编号、附图标记、法条与文献引用、否定词/范围限定词须与原文逐项一致，不得漏译、增译、错译或凭空补充。\n` +
      '第二「达」：译文通顺，符合目标专利局行文习惯与权利要求句式。第三「雅」：术语专业、前后统一、语体得体。\n' +
      '形式问题（漏译/增译/术语一致/数值单位/编号/附图标记/语法拼写/双语对应）为必审项，须逐项给出结论；再审查实质问题（技术含义与保护范围是否偏移、权利要求特征逐项对应、法律术语等效）。\n';
  } else if (category === '通知书答复审核') {
    const oa = officeActionRules.jurisdictions?.[jurisdiction];
    const statutes = (oa?.statutes || []).map(s => `${s.code}(${s.topic})`).join('、');
    specific = `\n【发文专利局】${jurLabel}｜适用法规：${oa?.authority || '该局现行法规'}\n` +
      `【该局主要法条】${statutes || '以通知书实际引用为准'}\n` +
      `【答复文件适应性要求】${oa?.responseFormat || '按该局规定格式答复'}；${oa?.adaptation || ''}\n` +
      `【期限与证据】${oa?.deadline || ''}；${oa?.evidenceRules || ''}\n` +
      '须逐项把握：通知书认定与法条适用、引用对比文件公开内容与类别(X/Y/A)、最接近现有技术与区别特征、客观技术问题与三步法/问题-解决方案、规则理解、事实/理由/证据认定、修改是否超范围，以及是否按该局要求作适应性表述。\n' +
      '形式问题（通知书要素/期限/对比文件/修改标记/格式/法域一致）为必审项，须逐项给出结论；再审查实质答辩逻辑。\n';
  } else {
    specific = '\n先核查形式问题（必审），再核查实质内容与前后一致性。\n';
  }

  const head = `\n\n你是涉外专利递交前校验专家，按【${category}】工作流审核。只依据所给文本判断，信息不足标注“无法判断”并说明缺失，禁止编造法条、文献、数据或附图。\n` +
    `【适用法域】${jurLabel}【技术领域】${domainLabel}【模型档位】L${tier || 3}\n` +
    `【工作流依据】${profileBasis(category)}\n` + specific +
    '\n【形式问题必审清单（逐项核对，发现即列为 severity=高；未发现亦须明确写出结论）】\n' + formLines +
    '\n【实质问题审查清单】\n' + subLines + glossary + det + (extraRules || '') +
    '\n输出要求：result 须在形式问题未清零时不得判为“通过”；issues 中每条须注明 checkType（形式问题|实质问题）、ruleId、severity、description、evidence、location。\n' +
    '只输出严格 JSON：\n' +
    '{"result":"通过|需修改|不通过|无法判断","issues":[{"checkType":"形式问题|实质问题","ruleId":"","category":"","severity":"高|中|低","description":"","evidence":"","location":""}],"formConclusion":"形式审查逐项结论","summary":""}\n\n文件内容：\n';
  return head;
}

module.exports = {
  WORKFLOW_CATEGORIES, FORM_MANDATORY, DOC_SIGNALS, JURISDICTION_SIGNALS,
  loadJson, reload, getOfficeActionRules, detectJurisdiction, checkIntakeMatch,
  formChecklistFor, substantiveChecklistFor, profileBasis, buildWorkflowPrompt,
};
