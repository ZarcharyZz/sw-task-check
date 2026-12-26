'use strict';

// 案例集核心逻辑：确定性分类 + 亮点提取 + 多维统计 + 审核并入转换。
// 纯函数模块，便于独立测试；文件/模型/持久化 I/O 由 server.js 负责。

const WORK_TYPES = ['撰写', '答复', '翻译', '其他'];
const JURISDICTIONS = ['CN', 'US', 'EP', 'PCT', 'JP', 'KR', '其他'];
const STAGES = ['申请撰写', '审查意见答复', 'PCT国际阶段', '翻译', '复审/无效', '授权及其他', '其他'];
const LANGUAGES = ['中文', '英文', '日文', '德文', '法文', '韩文'];
const ERROR_TYPES = [
  '形式表达', '清楚', '支持', '公开充分', '单一性', '新颖性', '创造性', '实用性',
  '修改超范围', '术语一致', '漏译', '增译', '数值单位', '附图标记', '权利要求引用',
  '主体信息', '期限', '签章', '主题适格性', '其他',
];

const JURISDICTION_LABELS = {
  CN: '中国 CNIPA', US: '美国 USPTO', EP: '欧洲 EPO', PCT: 'PCT/WIPO',
  JP: '日本 JPO', KR: '韩国 KIPO', '其他': '其他/未区分',
};

function uniq(arr) {
  return Array.from(new Set((arr || []).filter((x) => x !== null && x !== undefined && String(x).trim() !== '')));
}

// ---------- 确定性分类 ----------
function classifyDeterministic(text, meta = {}) {
  const content = String(text || '').toLowerCase();
  const full = String(text || '');
  const cat = String(meta.category || '');
  const fields = meta.fields || {};
  const signals = [];

  // 1) 事项大类（撰写 / 答复 / 翻译）
  let workType = '';
  if (cat === '申请文件审核') workType = '撰写';
  else if (cat === '通知书答复审核') workType = '答复';
  else if (cat === '翻译审核') workType = '翻译';

  const replyKw = ['审查意见', '通知书', '答复', '意见陈述', '补正', '驳回决定', 'office action', 'final oa', 'non-final', 'response', 'observation', '拒絶理由', '의견제출', 'communication art', 'written opinion', '审查意见答复'];
  const transKw = ['翻译', '译文', '中译英', '英译中', '信达雅', 'translated', 'translation', 'target language', 'source language', '对应译文'];
  const draftKw = ['申请文件', '新申请', '撰写', '权利要求书', '说明书', '摘要', 'drafting', 'specification', 'claims', '发明名称', '递交'];
  const score = (kws) => kws.reduce((n, k) => n + (content.includes(k) ? 1 : 0), 0);
  const sReply = score(replyKw), sTrans = score(transKw), sDraft = score(draftKw);
  if (!workType) {
    const best = Math.max(sReply, sTrans, sDraft);
    if (best === 0) workType = '其他';
    else if (best === sReply) workType = '答复';
    else if (best === sTrans) workType = '翻译';
    else workType = '撰写';
  }
  signals.push(`事项=${workType}(关键词 撰写${sDraft}/答复${sReply}/翻译${sTrans}${cat ? ',分类=' + cat : ''})`);

  // 2) 国别 / 专利局
  let jurisdiction = '';
  const jRules = [
    ['CN', ['cnipa', '中国专利', '专利法第', '中华人民共和国专利法', '国知局', '中国国家知识产权局', '发明专利申请', '实用新型']],
    ['US', ['uspto', '35 u.s.c', '37 cfr', '35usc', '美国专利', 'united states patent', 'mpep', 'alice', 'ksr']],
    ['EP', ['epo', 'art.54', 'art.56', 'art.83', 'art.84', 'rule 43', 'rule 47', '欧洲专利', 'european patent', 'problem-solution']],
    ['PCT', ['wipo', 'pct rule', 'pct国际', '国际检索报告', 'isr', 'wo-isa', '国际申请', 'pct申请']],
    ['JP', ['jpo', '特许法', '拒絶理由', '特许庁', 'japan patent', '要約書', '進歩性']],
    ['KR', ['kipo', '韩国特许', '의견제출', '특허법', 'korean intellectual']],
  ];
  const jScores = jRules.map(([code, kws]) => [code, score(kws)]);
  jScores.sort((a, b) => b[1] - a[1]);
  if (jScores[0] && jScores[0][1] > 0) jurisdiction = jScores[0][0];
  const fieldJ = fields.jurisdiction || meta.jurisdiction || '';
  if (JURISDICTIONS.includes(fieldJ)) jurisdiction = fieldJ;
  if (!jurisdiction) jurisdiction = '其他';
  signals.push(`国别=${jurisdiction}`);

  // 3) 阶段
  let stage = '其他';
  if (workType === '翻译') stage = '翻译';
  else if (workType === '答复') stage = '审查意见答复';
  else if (workType === '撰写' && jurisdiction === 'PCT') stage = 'PCT国际阶段';
  else if (workType === '撰写') stage = '申请撰写';
  if (/复审|无效|reexamination|appeal|opposition|iptab/i.test(content)) stage = '复审/无效';
  else if (/授权|登记|allowance|grant|patent issued/i.test(content)) stage = '授权及其他';
  else if (/pct|国际阶段|international phase/i.test(content) && stage === '其他') stage = 'PCT国际阶段';
  signals.push(`阶段=${stage}`);

  // 4) 语种
  let languages = [];
  if (fields.sourceLang && LANGUAGES.includes(fields.sourceLang)) languages.push(fields.sourceLang);
  if (fields.targetLang && LANGUAGES.includes(fields.targetLang)) languages.push(fields.targetLang);
  const han = (full.match(/[\u4e00-\u9fff]/g) || []).length;
  const kana = (full.match(/[\u3040-\u30ff]/g) || []).length;
  const hangul = (full.match(/[\uac00-\ud7af]/g) || []).length;
  const latin = (full.match(/[A-Za-z]/g) || []).length;
  const cjkTotal = han + kana + hangul;
  if (kana > 30) languages.push('日文');
  if (hangul > 30) languages.push('韩文');
  if (han > 30) languages.push('中文');
  if (latin > 80 && latin > cjkTotal * 0.6) languages.push('英文');
  if (/\b(und|die|der|das|vorrichtung|verfahren)\b/i.test(content) && !languages.includes('德文')) languages.push('德文');
  if (/\b(le|la|les|procédé|dispositif|invention)\b/i.test(content) && !languages.includes('法文')) languages.push('法文');
  languages = uniq(languages);
  if (!languages.length) languages = ['中文'];
  signals.push(`语种=${languages.join('/')}`);

  // 5) 错误类型（从 issues 与文本关键词）
  const errorTypes = [];
  const issueText = full + ' ' + (meta.issuesText || '');
  const eMap = [
    ['形式表达', ['形式', '摘要', '附图标记一致', '编号连续', '句号', '撰写格式', 'form', 'format', 'informal']],
    ['清楚', ['不清楚', '清楚', 'indefiniteness', 'definiteness', 'clarity', '相对术语', 'about', 'substantially']],
    ['支持', ['不支持', '以说明书为依据', 'support', 'written description']],
    ['公开充分', ['公开不充分', '充分公开', 'enablement', 'sufficiency', '不可实施']],
    ['单一性', ['单一性', 'unity of invention']],
    ['新颖性', ['新颖性', 'novelty', '§102', 'art.54', '第22条第2款']],
    ['创造性', ['创造性', '显而易见', 'inventive step', 'non-obvious', '§103', 'art.56', '三步法', '第22条第3款', 'ksr']],
    ['实用性', ['实用性', 'industrial applicability', 'utility']],
    ['修改超范围', ['修改超范围', '超范围', 'added matter', 'art.123(2)', '第33条']],
    ['术语一致', ['术语不一致', '术语一致', 'terminology', '译名']],
    ['漏译', ['漏译', 'omission', 'missing translation']],
    ['增译', ['增译', 'addition in translation']],
    ['数值单位', ['数值', '单位', '范围', 'numeric', 'unit']],
    ['附图标记', ['附图标记', '附图', 'reference sign', 'drawing']],
    ['权利要求引用', ['引用', '多项从属', 'multiple dependent', 'claim reference']],
    ['主体信息', ['申请人', '代理人', '主体信息', '签章']],
    ['期限', ['期限', '答复期限', 'deadline', 'due date']],
    ['签章', ['签字', '盖章', '签章', 'signature']],
    ['主题适格性', ['主题适格', '§101', 'alice', 'eligibility']],
  ];
  for (const [label, kws] of eMap) {
    if (kws.some((k) => issueText.toLowerCase().includes(k.toLowerCase()))) errorTypes.push(label);
  }
  if (Array.isArray(meta.errorTypes)) errorTypes.push(...meta.errorTypes);
  // 由具体 issues 的 ruleId / type 补充
  for (const iss of (meta.issues || [])) {
    const tag = String(iss.type || iss.ruleId || '');
    if (tag && !errorTypes.includes(tag)) errorTypes.push(tag);
  }
  let finalErrors = uniq(errorTypes);
  if (!finalErrors.length) finalErrors = ['其他'];
  signals.push(`错误类型=${finalErrors.join('、')}`);

  // 6) 技术领域
  let domain = meta.domain || 'general';
  if (meta.detectDomain) {
    try { domain = meta.detectDomain(String(text || '')).domain || domain; } catch (_) { /* ignore */ }
  }

  return {
    workType, jurisdiction, stage, languages, errorTypes: finalErrors, domain,
    classificationBasis: signals.join('；'),
  };
}

// ---------- 亮点提取（确定性兜底） ----------
function deterministicHighlights(text, meta = {}) {
  const out = [];
  const full = String(text || '');
  const lines = full.split(/\n+/).map((s) => s.trim()).filter((s) => s.length >= 8 && s.length <= 260);
  const kw = /(亮点|有益效果|创新点|巧妙|值得借鉴|技术效果|区别技术特征|预料不到|取得如下|优点在于|advantage|innovative|key feature)/i;
  for (const line of lines) {
    if (kw.test(line)) out.push({ type: '文本亮点', text: line.slice(0, 220) });
    if (out.length >= 4) break;
  }
  // 审核并入的亮点
  if (meta.source === 'review') {
    const ar = meta.autoReview || {};
    if (meta.finalResult === '通过') out.push({ type: '通过范例', text: `审核结论「通过」，可作为${meta.category || '该事项'}合格范例参考。` });
    if (ar.crossCheckStatus === 'consistent') out.push({ type: '复核一致', text: '本地双模型交叉检验结论一致，判定依据充分。' });
    const fc = ar.formConclusions || [];
    const pass = fc.filter((x) => x && (x.passed === true || /通过|符合|未发现/.test(String(x.conclusion || x.result || ''))));
    if (fc.length && pass.length === fc.length) out.push({ type: '形式合规', text: `形式必审 ${fc.length} 项全部通过，可作为形式规范对照。` });
    const high = (ar.mergedIssues || []).filter((i) => i.severity === '高');
    if (high.length) out.push({ type: '风险警示', text: `命中 ${high.length} 项高风险问题：${high.slice(0, 3).map((i) => i.description || i.ruleId || '').join('；').slice(0, 180)}` });
  }
  return out.slice(0, 6);
}

// ---------- 合并模型抽取结果 ----------
function mergeClassification(det, modelObj, meta = {}) {
  const m = modelObj && typeof modelObj === 'object' ? modelObj : {};
  const pick = (val, allowed, fallback) => (allowed.includes(val) ? val : fallback);
  const out = {
    workType: pick(m.workType, WORK_TYPES, det.workType),
    jurisdiction: pick(m.jurisdiction, JURISDICTIONS, det.jurisdiction),
    stage: pick(m.stage, STAGES, det.stage),
    languages: Array.isArray(m.languages) && m.languages.length
      ? uniq(m.languages.filter((x) => LANGUAGES.includes(x)))
      : det.languages,
    errorTypes: Array.isArray(m.errorTypes) && m.errorTypes.length
      ? uniq(m.errorTypes.map((x) => String(x).trim()).filter(Boolean))
      : det.errorTypes,
    domain: typeof m.domain === 'string' && m.domain.trim() ? m.domain.trim().slice(0, 60) : det.domain,
    classificationBasis: det.classificationBasis + (m.classificationBasis ? '；模型补充=' + String(m.classificationBasis).slice(0, 160) : ''),
  };
  // 模型抽取的亮点 + 确定性亮点
  const highlights = [];
  if (Array.isArray(m.highlights)) {
    for (const h of m.highlights.slice(0, 6)) {
      if (!h) continue;
      const text = typeof h === 'string' ? h : String(h.text || h.description || '');
      if (text.trim()) highlights.push({ type: String((typeof h === 'object' && h.type) || '亮点').slice(0, 24), text: text.trim().slice(0, 240) });
    }
  }
  for (const h of deterministicHighlights(meta.text || '', meta)) {
    if (!highlights.some((x) => x.text === h.text)) highlights.push(h);
  }
  return { classification: out, highlights: highlights.slice(0, 8), modelSummary: typeof m.summary === 'string' ? m.summary.slice(0, 500) : '' };
}

// ---------- 审核并入转换 ----------
function buildReviewCase({ task, caseObj, autoReview, finalResult, reportName }) {
  const ar = autoReview || {};
  const fields = caseObj?.fields || {};
  const localSummary = ar.local?.summary || ar.localSummary || '';
  const crossSummary = ar.crossCheck?.summary || ar.crossSummary || '';
  const formConclusion = ar.local?.formConclusion || ar.formConclusion || '';
  const text = [
    caseObj?.caseNo || '', task?.title || '', task?.category || '',
    localSummary, crossSummary, formConclusion,
    ...(ar.mergedIssues || []).map((i) => `${i.ruleId || ''} ${i.type || ''} ${i.description || ''}`),
  ].filter(Boolean).join('\n');
  const det = classifyDeterministic(text, {
    category: task?.category, fields, domain: ar.domain,
    jurisdiction: ar.jurisdiction, issues: ar.mergedIssues || [],
    issuesText: text,
  });
  const merged = mergeClassification(det, null, {
    source: 'review', category: task?.category, autoReview: ar, finalResult, text,
  });
  return {
    source: 'review',
    sourceType: 'review',
    sourceLabel: reportName || '审核完成并入',
    title: `${caseObj?.caseNo || task?.caseNo || '未编号'}｜${task?.category || '审核'}`,
    caseNo: caseObj?.caseNo || task?.caseNo || '',
    summary: String(localSummary || crossSummary || '').slice(0, 500),
    content: text.slice(0, 20000),
    classification: merged.classification,
    highlights: merged.highlights,
    reviewRef: {
      taskId: task?.id || '', caseId: caseObj?.id || '', round: ar.round || task?.reviewRound || 1,
      finalResult: finalResult || '', reportName: reportName || '',
      crossCheckStatus: ar.crossCheckStatus || '', issuesCount: (ar.mergedIssues || []).length,
    },
    classificationConfidence: '审核结构化数据直接分类',
  };
}

// ---------- 多维统计 ----------
function computeStats(items = [], filter = {}) {
  const from = filter.from || '';
  const to = filter.to || '';
  const month = filter.month || '';
  const matchDate = (iso) => {
    if (!iso) return false;
    const d = String(iso).slice(0, 10);
    if (month && !d.startsWith(month)) return false;
    if (from && d < from) return false;
    if (to && d > to) return false;
    return true;
  };
  const matchVal = (v, want) => !want || want === 'all' || v === want;
  const q = String(filter.q || '').toLowerCase().trim();
  const list = items.filter((it) => {
    if (!matchDate(it.createdAt)) return false;
    if (!matchVal(it.classification?.workType, filter.workType)) return false;
    if (!matchVal(it.classification?.jurisdiction, filter.jurisdiction)) return false;
    if (!matchVal(it.classification?.stage, filter.stage)) return false;
    if (!matchVal(it.classification?.domain, filter.domain)) return false;
    if (filter.language && filter.language !== 'all' && !(it.classification?.languages || []).includes(filter.language)) return false;
    if (filter.errorType && filter.errorType !== 'all' && !(it.classification?.errorTypes || []).includes(filter.errorType)) return false;
    if (filter.source && filter.source !== 'all' && it.source !== filter.source) return false;
    if (q) {
      const hay = [it.title, it.caseNo, it.summary, it.content, it.sourceLabel, it.url,
        ...(it.highlights || []).map((h) => h.text)].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const countBy = (key, extra = []) => {
    const map = new Map();
    for (const it of list) {
      const c = it.classification || {};
      const vals = key === 'languages' || key === 'errorTypes' ? (c[key] || []) : [c[key] || '未分类'];
      for (const v of vals) if (v) map.set(v, (map.get(v) || 0) + 1);
    }
    for (const v of extra) if (!map.has(v)) map.set(v, 0);
    return Array.from(map.entries()).map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  };

  const byMonth = new Map();
  const bySource = { import: 0, review: 0 };
  let highlightTotal = 0;
  const errorSeverity = { high: 0, medium: 0, low: 0 };
  for (const it of list) {
    const m = String(it.createdAt || '').slice(0, 7);
    if (m) byMonth.set(m, (byMonth.get(m) || 0) + 1);
    if (it.source === 'review') bySource.review += 1; else bySource.import += 1;
    highlightTotal += (it.highlights || []).length;
    if (it.reviewRef?.finalResult === '通过') errorSeverity.high += 0; // placeholder, keep structure
  }
  const monthTrend = Array.from(byMonth.entries()).map(([label, count]) => ({ label, count })).sort((a, b) => a.label.localeCompare(b.label));

  return {
    total: list.length,
    byWorkType: countBy('workType', WORK_TYPES),
    byJurisdiction: countBy('jurisdiction', JURISDICTIONS),
    byStage: countBy('stage', STAGES),
    byLanguage: countBy('languages'),
    byErrorType: countBy('errorTypes'),
    byDomain: countBy('domain'),
    byMonth: monthTrend,
    bySource,
    highlightTotal,
    filtered: list,
  };
}

// ---------- 导出汇总分析文本（Markdown） ----------
function buildSummaryMarkdown(stats, filter = {}, meta = {}) {
  const period = filter.month ? `${filter.month}（本月/指定月）` : (filter.from || filter.to ? `${filter.from || '不限'} ~ ${filter.to || '不限'}` : '全部时间');
  const lines = [
    `# 案例集汇总与分析报告`,
    ``,
    `- 统计范围：${period}`,
    `- 事项：${filter.workType && filter.workType !== 'all' ? filter.workType : '全部事项'}`,
    `- 国别：${filter.jurisdiction && filter.jurisdiction !== 'all' ? JURISDICTION_LABELS[filter.jurisdiction] || filter.jurisdiction : '全部国别'}`,
    `- 生成时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
    `- 导出人：${meta.exporterName || '-'}（${meta.exporterUsername || '-'}）`,
    ``,
    `## 一、总体概览`,
    `- 案例总数：**${stats.total}** 条（外部导入 ${stats.bySource.import} 条 / 审核并入 ${stats.bySource.review} 条）`,
    `- 亮点条目：**${stats.highlightTotal}** 条`,
    ``,
  ];
  const section = (title, arr) => {
    lines.push(`## ${title}`, '');
    if (!arr.length) { lines.push('（无）', ''); return; }
    lines.push('| 维度 | 数量 |', '| --- | ---: |');
    for (const x of arr) lines.push(`| ${x.label} | ${x.count} |`);
    lines.push('');
  };
  section('二、按事项类型', stats.byWorkType);
  section('三、按国别 / 专利局', stats.byJurisdiction.map((x) => ({ ...x, label: JURISDICTION_LABELS[x.label] || x.label })));
  section('四、按阶段', stats.byStage);
  section('五、按语种', stats.byLanguage);
  section('六、按错误类型', stats.byErrorType);
  section('七、按技术领域', stats.byDomain);
  section('八、按月趋势', stats.byMonth);
  lines.push('## 九、案例明细', '');
  lines.push('| 日期 | 案号 | 标题 | 事项 | 国别 | 阶段 | 语种 | 错误类型 | 来源 |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const it of stats.filtered) {
    const c = it.classification || {};
    const cell = (s) => String(s || '-').replace(/\|/g, '｜').replace(/\n/g, ' ').slice(0, 80);
    lines.push(`| ${String(it.createdAt || '').slice(0, 10)} | ${cell(it.caseNo)} | ${cell(it.title)} | ${cell(c.workType)} | ${cell(c.jurisdiction)} | ${cell(c.stage)} | ${cell((c.languages || []).join('/'))} | ${cell((c.errorTypes || []).join('、'))} | ${it.source === 'review' ? '审核并入' : '外部导入'} |`);
  }
  lines.push('');
  lines.push('## 十、亮点摘录', '');
  let n = 0;
  for (const it of stats.filtered) {
    for (const h of (it.highlights || [])) {
      n += 1;
      if (n > 60) break;
      lines.push(`- 【${h.type || '亮点'}】${it.title || it.caseNo || ''}：${String(h.text || '').slice(0, 240)}`);
    }
  }
  return lines.join('\n');
}

module.exports = {
  WORK_TYPES, JURISDICTIONS, STAGES, LANGUAGES, ERROR_TYPES, JURISDICTION_LABELS,
  classifyDeterministic, deterministicHighlights, mergeClassification,
  buildReviewCase, computeStats, buildSummaryMarkdown,
};
