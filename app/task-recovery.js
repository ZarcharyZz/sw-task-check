'use strict';

// 断点检测与自动恢复：扫描所有任务流，识别「无最终产出」的中断任务，
// 返回断点阶段与恢复动作（回到断点继续 / 重新开始）。

const fs = require('fs');
const path = require('path');

function fileExists(p) {
  try { return !!p && fs.existsSync(p) && fs.statSync(p).isFile(); } catch (_) { return false; }
}

function reviewOutputExists(output, uploadsDir) {
  if (output.path && fileExists(output.path)) return true;
  if (uploadsDir && output.caseId && output.name) {
    return fileExists(path.join(uploadsDir, output.caseId, 'results', output.name));
  }
  return false;
}

function hasFinalReviewOutput(task, uploadsDir) {
  return (task.reviewOutputs || []).some((o) => reviewOutputExists(o, uploadsDir));
}

// 审核任务断点检测
function detectReviewBreakpoint(task, opts = {}) {
  const now = Date.now();
  const uploadsDir = opts.uploadsDir;
  const stuckMs = opts.stuckMs || 90 * 60 * 1000;
  const hasOutput = hasFinalReviewOutput(task, uploadsDir);

  if (task.status === 'cancelled' || task.status === 'archived') {
    return { broken: false, reason: '任务已按用户要求终止' };
  }
  // 自动校验完成且有最终产出文件：无论后续人工环节处于 waiting_manual / submitted / completed，均正常
  if (task.autoStatus === 'completed' && hasOutput) {
    return { broken: false, reason: '自动校验完成且有最终产出' };
  }
  if (task.status === 'completed' && hasOutput) {
    return { broken: false, reason: '已完成且有最终产出' };
  }
  // 名义完成但缺少最终产出（例如报告生成失败但状态被置为 completed）
  if (task.autoStatus === 'completed' || task.status === 'completed') {
    return {
      broken: true, action: 'resume_report', stage: 'report',
      reason: '自动校验已完成但缺少最终审核报告文件，回到报告断点补生成',
    };
  }
  // 自动校验失败
  if (task.autoStatus === 'failed' || task.status === 'failed') {
    const cp = task.checkpoints || {};
    if (cp.reportPayload) {
      return { broken: true, action: 'resume_report', stage: 'report', reason: `报告阶段中断：${task.autoError || '未知错误'}，回到断点补生成` };
    }
    return { broken: true, action: 'restart', stage: 'created', reason: `自动校验中断：${task.autoError || '未知错误'}，重新开始任务` };
  }
  // 排队/运行超时（进程重启、模型卡死等）
  if (task.autoStatus === 'queued' || task.autoStatus === 'running') {
    const base = task.checkpoints?.queuedAt || task.autoStartedAt || task.lastQueuedAt || task.createdAt;
    const start = Date.parse(base) || now;
    if (now - start > stuckMs) {
      return { broken: true, action: 'restart', stage: 'created', reason: '任务长时间停留在队列/运行中，疑似进程中断，重新开始' };
    }
  }
  return { broken: false, reason: '正常执行或等待人工处理' };
}

// 图形翻译任务断点检测
function detectGraphBreakpoint(job, opts = {}) {
  const stuckMs = opts.stuckMs || 90 * 60 * 1000;
  const now = Date.now();
  if (job.status === 'completed') {
    const files = job.finalFiles || [];
    if (files.length && files.every((f) => fileExists(f.path))) {
      return { broken: false, reason: '已完成且有最终替换图' };
    }
    return { broken: true, action: 'graph_restart', stage: 'render', reason: '图形任务标记完成但缺少最终替换图文件' };
  }
  if (job.status === 'awaiting_confirmation') return { broken: false, reason: '等待人工确认译文' };
  if (job.status === 'failed') {
    return { broken: true, action: 'graph_restart', stage: 'created', reason: `图形任务中断：${job.error || '未知错误'}` };
  }
  if (job.status === 'queued' || job.status === 'running') {
    const start = Date.parse(job.updatedAt || job.createdAt) || now;
    if (now - start > stuckMs) {
      return { broken: true, action: 'graph_restart', stage: 'created', reason: '图形任务长时间无进展，疑似中断' };
    }
  }
  return { broken: false, reason: '正常执行' };
}

// 案例集模型分类断点检测
function detectCaseClassBreakpoint(entry, opts = {}) {
  const stuckMs = opts.stuckMs || 30 * 60 * 1000;
  if (entry.classificationStatus === 'modeling') {
    const start = Date.parse(entry.classificationStartedAt || entry.createdAt) || Date.now();
    if (Date.now() - start > stuckMs) {
      return { broken: true, action: 'case_class_restart', stage: 'modeling', reason: '案例分类模型调用疑似中断' };
    }
  }
  return { broken: false, reason: '正常' };
}

function scanBreakpoints({ tasks, graphTranslations, caseLibrary, uploadsDir, stuckMs }) {
  const opts = { uploadsDir, stuckMs };
  const broken = [];
  for (const t of (tasks || [])) {
    const r = detectReviewBreakpoint(t, opts);
    if (r.broken) broken.push({ kind: 'review', id: t.id, caseNo: t.caseNo, title: t.title, ...r });
  }
  for (const j of (graphTranslations || [])) {
    const r = detectGraphBreakpoint(j, opts);
    if (r.broken) broken.push({ kind: 'graph', id: j.id, title: j.title, ...r });
  }
  for (const e of (caseLibrary || [])) {
    const r = detectCaseClassBreakpoint(e, opts);
    if (r.broken) broken.push({ kind: 'case_library', id: e.id, title: e.title, ...r });
  }
  return broken;
}

module.exports = {
  fileExists, reviewOutputExists, hasFinalReviewOutput,
  detectReviewBreakpoint, detectGraphBreakpoint, detectCaseClassBreakpoint, scanBreakpoints,
};
