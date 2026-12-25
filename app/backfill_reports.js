// 一次性补生成：为已有 autoReview 但缺少 Word 审核报告的任务补出报告并写回 tasks.json
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const APP_DIR = __dirname;
const ROOT_DIR = path.dirname(APP_DIR);
const DATA_DIR = path.join(ROOT_DIR, 'data');
const UPLOADS_DIR = path.join(ROOT_DIR, 'uploads');
const TASKS_FILE = path.join(DATA_DIR, 'tasks.json');
const CASES_FILE = path.join(DATA_DIR, 'cases.json');
const PYTHON_BIN = process.env.PYTHON_BIN || 'python';
const CN_ORDINAL = ['', '第一次', '第二次', '第三次', '第四次', '第五次', '第六次', '第七次', '第八次', '第九次', '第十次'];
const roundLabel = (n) => CN_ORDINAL[n] || `第${n}次`;
const modelTag = (name) => {
  const m = String(name || '');
  const b = m.match(/(\d+(?:\.\d+)?)\s*b\b/i);
  return b ? `${b[1].toUpperCase()}B` : (m.split(':').pop() || m || 'LOCAL');
};
const stampNow = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
const safeFileName = (name) => String(name || '').replace(/[\\/:*?"<>|]/g, '_').trim();

const tasks = JSON.parse(fs.readFileSync(TASKS_FILE, 'utf8'));
const cases = JSON.parse(fs.readFileSync(CASES_FILE, 'utf8'));
const taskList = Array.isArray(tasks) ? tasks : tasks.tasks;
const caseList = Array.isArray(cases) ? cases : cases.cases;
let fixed = 0;

for (const t of taskList) {
  const ar = t.autoReview;
  if (!ar || !ar.local) continue;
  if ((t.reviewOutputs || []).length) continue;
  const caseObj = caseList.find((c) => c.id === t.caseId) || {};
  const round = Number(ar.round || t.reviewRound || 1);
  const meta = ar.ruleMeta || {};
  const analysisModel = meta.analysisModel || t.analysisModel || 'qwen3:14b';
  const crossCheckModel = meta.crossCheckModel || '';
  const payload = {
    caseId: t.caseId,
    caseNo: caseObj.caseNo || t.caseNo || 'CASE',
    roundLabel: roundLabel(round),
    docTitle: `${caseObj.caseNo || t.caseNo || 'CASE'} ${roundLabel(round)}审核报告`,
    subtitle: `${t.category || ''} · ${meta.domain || ''} · ${meta.jurisdiction || ''} · 规则 v${meta.rulesVersion || ''}`,
    taskTitle: t.title,
    category: t.category,
    analysisModel: `${analysisModel}（${modelTag(analysisModel)}）`,
    crossCheckModel: crossCheckModel ? `${crossCheckModel}（${modelTag(crossCheckModel)}）` : '—',
    domain: meta.domain || '—',
    jurisdiction: meta.jurisdiction || '—',
    rulesVersion: meta.rulesVersion || '0.0.0',
    createdAt: ar.completedAt || new Date().toLocaleString('zh-CN', { hour12: false }),
    finalResult: ar.finalResult || t.finalResult || '—',
    flowAudit: ar.flowAudit || null,
    glossaryCheck: ar.glossaryCheck || null,
    crossCheckStatus: ar.crossCheckStatus || '—',
    differences: ar.differences || [],
    localSummary: String(ar.local?.summary || '').slice(0, 600),
    crossSummary: String(ar.crossCheck?.summary || ar.deepseek?.summary || '').slice(0, 600),
    issues: ar.mergedIssues || [],
  };
  const resultsDir = path.join(UPLOADS_DIR, t.caseId, 'results');
  fs.mkdirSync(resultsDir, { recursive: true });
  const name = `${safeFileName(payload.caseNo)}_${modelTag(analysisModel)}_${roundLabel(round)}审核_${stampNow()}.docx`;
  const outPath = path.join(resultsDir, name);
  const tmpDir = path.join(UPLOADS_DIR, '.parse-tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const payloadPath = path.join(tmpDir, `${t.id}_backfill.json`);
  fs.writeFileSync(payloadPath, JSON.stringify(payload, null, 2), 'utf8');
  const r = spawnSync(PYTHON_BIN, [path.join(APP_DIR, 'make_review_docx.py'), payloadPath, outPath], { cwd: APP_DIR, encoding: 'utf8' });
  try { fs.unlinkSync(payloadPath); } catch (_) {}
  if (r.status !== 0 || !fs.existsSync(outPath)) {
    console.error('FAIL', t.id, (r.stderr || '').slice(0, 400));
    continue;
  }
  t.reviewOutputs = (t.reviewOutputs || []).filter((o) => o.round !== round);
  t.reviewOutputs.push({
    round, label: roundLabel(round), model: modelTag(analysisModel),
    name, size: fs.statSync(outPath).size, createdAt: new Date().toISOString(),
    finalResult: payload.finalResult, caseId: t.caseId,
  });
  t.reviewOutputs.sort((a, b) => a.round - b.round);
  console.log('OK', t.id, name);
  fixed++;
}
fs.writeFileSync(TASKS_FILE, JSON.stringify(tasks, null, 2), 'utf8');
console.log('BACKFILLED', fixed);
