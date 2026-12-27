'use strict';

// 复核任务（大模型初稿 → 复核人逐条确认与说明 → 合并提交创建人）
const FORM_CATS = ['形式表达', '前后一致', '附图', '公式', '权利要求书', '格式', '缺件', '术语', '形式问题', '翻译形式', '通知书形式', '表达'];

function classifyIssue(issue) {
  const type = String(issue?.type || issue?.issueType || '');
  if (type.includes('形式')) return '形式问题';
  if (type.includes('实质')) return '实质问题';
  const cat = String(issue?.category || '');
  const rule = String(issue?.ruleId || '');
  if (FORM_CATS.some((c) => cat.includes(c)) || /^(T-|OA-)/.test(rule)) return '形式问题';
  return '实质问题';
}

function buildReviewTask({ task, caseObj, autoReview, reportFile, startedAt, completedAt, crossCheckModel }) {
  const review = autoReview || {};
  const merged = review.mergedIssues || [];
  const issues = merged.map((i, idx) => ({
    id: `iss_${idx + 1}_${String(i.ruleId || 'X').replace(/[^A-Za-z0-9_-]/g, '')}`,
    index: idx + 1,
    type: classifyIssue(i),
    category: String(i.category || ''),
    severity: String(i.severity || ''),
    ruleId: String(i.ruleId || ''),
    description: String(i.description || ''),
    evidence: String(i.evidence || ''),
    location: String(i.location || ''),
    source: String(i.source || ''),
    confirmation: String(i.confirmation || ''),
    status: String(i.status || ''),
  }));
  const now = completedAt || new Date().toISOString();
  return {
    id: `rt_${String(task.id).replace(/^task_/, '')}`,
    taskId: task.id,
    caseId: task.caseId,
    caseNo: task.caseNo || caseObj?.caseNo || '',
    title: task.title,
    category: task.category,
    reviewerId: task.reviewerId,
    reviewerName: task.reviewerName,
    ownerId: task.ownerId,
    ownerName: task.ownerName,
    startedAt: startedAt || task.autoStartedAt || task.createdAt || now,
    completedAt: now,
    analysisModel: String(task.analysisModel || ''),
    crossCheckModel: String(crossCheckModel || ''),
    requirement: {
      category: task.category,
      jurisdiction: task.jurisdiction || '',
      fields: caseObj?.fields || {},
      remark: caseObj?.remark || '',
      workflowBasis: review.workflowBasis || [],
      formChecklist: review.formChecklist || [],
      substantiveChecklist: review.substantiveChecklist || [],
    },
    sourceFiles: (task.sourceFiles || []).map((f) => ({ id: f.id, name: f.name, size: f.size })),
    draftReport: reportFile ? { name: reportFile.name, size: reportFile.size } : null,
    draftResult: review.finalResult || task.finalResult || '',
    draftOpinion: {
      finalResult: review.finalResult || '',
      localSummary: String(review.local?.summary || '').slice(0, 1500),
      crossSummary: String(review.crossCheck?.summary || '').slice(0, 1500),
      formConclusion: String(review.formConclusion || '').slice(0, 1500),
      crossCheckStatus: review.crossCheckStatus || '',
      differences: review.differences || [],
      ruleMeta: review.ruleMeta || null,
    },
    issues,
    confirmations: {},
    state: 'ready', // ready | in_progress | submitted
    submittedAt: null,
    reviewOpinion: '',
    reviewConclusion: '',
    reviewReport: null,
    createdAt: now,
    updatedAt: now,
  };
}

function buildReviewPayload(reviewTask, task) {
  const conf = reviewTask.confirmations || {};
  const rows = (reviewTask.issues || []).map((i) => {
    const c = conf[i.id] || {};
    return Object.assign({}, i, {
      confirmed: c.confirmed === true ? '是（问题存在）' : c.confirmed === false ? '否（问题不存在）' : '未确认',
      note: String(c.note || ''),
    });
  });
  return {
    docTitle: `${reviewTask.caseNo || 'CASE'} 复核意见书`,
    subtitle: `${reviewTask.category} · 复核人：${reviewTask.reviewerName || '—'}`,
    caseNo: reviewTask.caseNo,
    taskTitle: reviewTask.title,
    category: reviewTask.category,
    jurisdiction: reviewTask.requirement?.jurisdiction || '',
    analysisModel: reviewTask.analysisModel,
    crossCheckModel: reviewTask.crossCheckModel,
    startedAt: reviewTask.startedAt,
    completedAt: reviewTask.completedAt,
    submittedAt: reviewTask.submittedAt,
    reviewerName: reviewTask.reviewerName || '',
    ownerName: reviewTask.ownerName || '',
    draftReport: reviewTask.draftReport?.name || '',
    draftResult: reviewTask.draftResult || '',
    draftOpinion: reviewTask.draftOpinion || {},
    draftFormChecklist: reviewTask.requirement?.formChecklist || [],
    draftSubstantiveChecklist: reviewTask.requirement?.substantiveChecklist || [],
    draftWorkflowBasis: reviewTask.requirement?.workflowBasis || [],
    reviewConclusion: reviewTask.reviewConclusion || '',
    reviewOpinion: reviewTask.reviewOpinion || '',
    issues: rows,
    formIssues: rows.filter((i) => i.type === '形式问题'),
    substantiveIssues: rows.filter((i) => i.type === '实质问题'),
  };
}

module.exports = { classifyIssue, buildReviewTask, buildReviewPayload };
