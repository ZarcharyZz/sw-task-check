'use strict';

// 整体历史任务清单 / 任务族识别 / 重复与进一步任务判定 / 产出命名延续（前一次+1）
// 依据：待处理文件（文件名+内容指纹）、任务事项（案号+分类+案件名称）、代理人（fields.agent / assigneeName）

const fs = require('fs');
const crypto = require('crypto');

function norm(s) {
  return String(s || '').replace(/[\s_\-—·.]/g, '').toUpperCase();
}

function normalizeCaseNo(s) {
  return norm(s).slice(0, 80);
}

function normalizeAgent(s) {
  return String(s || '').replace(/\s+/g, '').slice(0, 60);
}

// 文件指纹：优先基于内容 sha256（限制读取前 2MB 以控制开销），否则退化为 名称+大小
function fileFingerprint(files) {
  const parts = (files || []).map((f) => {
    const name = String(f.name || '').trim();
    const size = Number(f.size || 0);
    let digest = '';
    const p = f.storedPath || f.path;
    if (p && fs.existsSync(p)) {
      try {
        const buf = fs.readFileSync(p);
        digest = crypto.createHash('sha256').update(buf.subarray(0, 2 * 1024 * 1024)).digest('hex').slice(0, 16);
        digest += ':' + buf.length;
      } catch (_) { /* ignore */ }
    }
    return `${name}|${size}|${digest}`;
  }).sort();
  return crypto.createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16);
}

function fileNamesOf(files) {
  return (files || []).map((f) => String(f.name || '')).filter(Boolean).sort();
}

// 任务族键：案号 + 事项分类 + 代理人；无案号时用文件指纹兜底
function familyKeyOf(item) {
  const caseNo = normalizeCaseNo(item.caseNo);
  const category = String(item.category || '其他').trim();
  const agent = normalizeAgent(item.agent);
  const core = caseNo || `FP:${item.fileFingerprint || ''}`;
  return crypto.createHash('sha256').update(`${core}||${category}||${agent}`).digest('hex').slice(0, 20);
}

// 从审核任务 + 案件 + 图形任务构建「整体历史任务清单」，按族内创建时间升序分配 seq
function buildHistory(tasks, cases, graphJobs) {
  const caseMap = new Map((cases || []).map((c) => [c.id, c]));
  const items = [];
  for (const t of (tasks || [])) {
    const c = caseMap.get(t.caseId) || {};
    const fields = c.fields || {};
    const agent = normalizeAgent(fields.agent || t.assigneeName || t.ownerName);
    const item = {
      id: t.id,
      kind: 'review',
      caseNo: t.caseNo || fields.caseNo || '',
      category: t.category || c.category || '其他',
      agent,
      applicant: String(fields.applicant || ''),
      title: t.title || fields.title || '',
      fileNames: fileNamesOf(t.sourceFiles || c.files),
      fileFingerprint: fileFingerprint(t.sourceFiles || c.files),
      outputs: (t.reviewOutputs || []).map((o) => o.name),
      status: t.status,
      autoStatus: t.autoStatus,
      createdAt: t.createdAt || '',
      lineage: t.lineage || null,
      _task: t,
    };
    item.familyKey = (t.lineage && t.lineage.familyKey) || familyKeyOf(item);
    items.push(item);
  }
  for (const j of (graphJobs || [])) {
    const fileNames = [...fileNamesOf(j.sourceFiles), ...fileNamesOf(j.targetFiles)];
    const item = {
      id: j.id,
      kind: 'graph',
      caseNo: '',
      category: '图形翻译',
      agent: normalizeAgent(j.ownerName),
      applicant: '',
      title: j.title || '',
      fileNames,
      fileFingerprint: fileFingerprint([...(j.sourceFiles || []), ...(j.targetFiles || [])]),
      outputs: (j.finalFiles || []).map((f) => f.fileName || f.name),
      status: j.status,
      autoStatus: j.status,
      createdAt: j.createdAt || '',
      lineage: j.lineage || null,
      _task: j,
    };
    item.familyKey = (j.lineage && j.lineage.familyKey) || familyKeyOf(item);
    items.push(item);
  }
  items.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  // 为每个族分配 seq（沿用已记录的 lineage.seq，否则按时间顺序递增）
  const byFamily = new Map();
  for (const it of items) {
    if (!byFamily.has(it.familyKey)) byFamily.set(it.familyKey, []);
    byFamily.get(it.familyKey).push(it);
  }
  for (const [key, group] of byFamily) {
    group.forEach((it, idx) => {
      it.seq = (it.lineage && Number(it.lineage.seq)) || idx + 1;
      it.familySize = group.length;
      it.familyKey = key;
    });
  }
  return items;
}

// 判定新任务与历史的关系，并给出延续序号与命名依据
// candidate: { caseNo, category, agent, applicant, title, fileNames, fileFingerprint }
function classify(candidate, history) {
  const normCandidate = {
    caseNo: normalizeCaseNo(candidate.caseNo),
    category: String(candidate.category || '其他').trim(),
    agent: normalizeAgent(candidate.agent),
    fileNames: fileNamesOf(candidate.fileNames || candidate.sourceFiles),
    fileFingerprint: candidate.fileFingerprint || fileFingerprint(candidate.sourceFiles),
  };
  const familyKey = familyKeyOf(normCandidate);
  const family = (history || []).filter((x) => x.familyKey === familyKey)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const prev = family.length ? family[family.length - 1] : null;
  const reasons = [];
  let relation = 'new';
  let seq = 1;
  let baseTaskId = null;
  let baseOutputName = '';

  if (prev) {
    seq = (Number(prev.seq) || 0) + 1;
    baseTaskId = prev.id;
    baseOutputName = (prev.outputs || [])[0] || '';
    // 文件指纹相同 → 重复任务；不同 → 进一步任务
    const sameFiles = prev.fileFingerprint && normCandidate.fileFingerprint && prev.fileFingerprint === normCandidate.fileFingerprint;
    const sameNames = JSON.stringify(prev.fileNames) === JSON.stringify(normCandidate.fileNames);
    if (sameFiles || (sameNames && !prev.fileFingerprint)) {
      relation = 'duplicate';
      reasons.push('待处理文件内容指纹与上一同族任务一致');
    } else {
      relation = 'followup';
      reasons.push('同案号/事项/代理人，但待处理文件有变化，属进一步任务');
    }
    reasons.push(`延续任务族第 ${prev.seq} 次，序号 +1 为第 ${seq} 次`);
    if (baseOutputName) reasons.push(`延续产出命名：${baseOutputName}`);
  } else {
    reasons.push('历史任务清单中无同族任务，按新任务命名');
  }

  return {
    relation, // new | duplicate | followup
    familyKey,
    seq,
    baseTaskId,
    baseOutputName,
    reasons,
    familySize: family.length + 1,
    fileFingerprint: normCandidate.fileFingerprint,
  };
}

const CN_ORDINAL = ['', '第一次', '第二次', '第三次', '第四次', '第五次', '第六次', '第七次', '第八次', '第九次', '第十次'];
function seqLabel(n) { return CN_ORDINAL[n] || `第${n}次`; }

// 延续产出命名：案号_模型_第N次审核_时间戳.docx（N 为族内序列，前一次任务+1）
function outputBaseName(caseNo, modelTag, seq) {
  return `${String(caseNo || 'CASE').replace(/[\\/:*?"<>|]/g, '_')}_${modelTag}_${seqLabel(seq)}审核`;
}

function outputFileName(caseNo, modelTag, seq, stamp) {
  return `${outputBaseName(caseNo, modelTag, seq)}_${stamp}.docx`;
}

module.exports = {
  normalizeCaseNo, normalizeAgent, fileFingerprint, fileNamesOf, familyKeyOf,
  buildHistory, classify, seqLabel, outputBaseName, outputFileName,
};
