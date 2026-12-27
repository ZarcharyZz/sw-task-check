'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

function createGraphTranslationService(deps) {
  const jobs = () => deps.getDb().graphTranslations || [];

  function taskDir(id) {
    return path.join(deps.uploadsDir, 'graph-translations', id);
  }

  function canAccess(user, job) {
    return !!job && (job.ownerId === user.id || user.role === 'super_admin');
  }

  function publicJob(job) {
    if (!job) return null;
    const copy = JSON.parse(JSON.stringify(job));
    for (const key of ['sourceFiles', 'targetFiles']) {
      copy[key] = (copy[key] || []).map(({ storedPath, ...rest }) => rest);
    }
    if (copy.result && Array.isArray(copy.result.pages)) {
      copy.result.pages = copy.result.pages.map(({ imagePath, ...rest }) => rest);
    }
    if (copy.result && Array.isArray(copy.result.previews)) {
      copy.result.previews = copy.result.previews.map(({ path, ...rest }) => rest);
    }
    if (Array.isArray(copy.finalFiles)) {
      copy.finalFiles = copy.finalFiles.map(({ path, ...rest }) => rest);
    }
    return copy;
  }

  function saveFiles(taskId, side, files) {
    const dir = path.join(taskDir(taskId), 'inputs', side);
    fs.mkdirSync(dir, { recursive: true });
    const stored = [];
    for (let i = 0; i < (files || []).length; i += 1) {
      const file = files[i];
      const match = String(file.dataUrl || '').match(/^data:[^;]*;base64,(.*)$/s);
      if (!match) continue;
      const original = String(file.name || `file-${i + 1}`);
      const ext = path.extname(original).toLowerCase() || '.bin';
      const name = `${side}-${i + 1}${ext}`;
      const storedPath = path.join(dir, name);
      fs.writeFileSync(storedPath, Buffer.from(match[1], 'base64'));
      stored.push({
        id: `${side}-${i + 1}`,
        name: original,
        storedName: name,
        size: fs.statSync(storedPath).size,
        storedPath,
      });
    }
    return stored;
  }

  async function create(user, body) {
    const id = deps.uid('gt');
    const sourceFiles = saveFiles(id, 'source', body.sourceFiles);
    if (!sourceFiles.length) throw new Error('请至少上传一个 A 语种文件');
    const targetFiles = saveFiles(id, 'target', body.targetFiles);
    const now = new Date().toISOString();
    const job = {
      id,
      title: String(body.title || `${body.sourceLang || 'A'}→${body.targetLang || 'B'} 图形翻译`).slice(0, 200),
      ownerId: user.id,
      ownerName: user.name,
      status: 'queued',
      progress: 0,
      stage: '等待处理',
      sourceLang: String(body.sourceLang || 'zh').slice(0, 20),
      targetLang: String(body.targetLang || 'en').slice(0, 20),
      sourceFiles,
      targetFiles,
      sourceInstruction: {
        scope: String(body.sourceInstruction?.scope || '').slice(0, 2000),
        objects: String(body.sourceInstruction?.objects || '图中文字').slice(0, 100),
        matchMode: String(body.sourceInstruction?.matchMode || 'structure').slice(0, 30),
        notes: String(body.sourceInstruction?.notes || '').slice(0, 4000),
        glossary: String(body.sourceInstruction?.glossary || '').slice(0, 4000),
      },
      targetInstruction: {
        scope: String(body.targetInstruction?.scope || '').slice(0, 2000),
        objects: String(body.targetInstruction?.objects || '对应内容参照').slice(0, 100),
        matchMode: String(body.targetInstruction?.matchMode || 'structure').slice(0, 30),
        notes: String(body.targetInstruction?.notes || '').slice(0, 4000),
        glossary: String(body.targetInstruction?.glossary || '').slice(0, 4000),
      },
      options: {
        online: false,
        model: String(body.model || deps.getDb().settings.parseModel || 'qwen3.5:9b'),
        ollamaBase: deps.getDb().settings.ollamaBase || 'http://127.0.0.1:11434',
      },
      result: null,
      finalFiles: [],
      error: '',
      createdAt: now,
      updatedAt: now,
    };
    jobs().push(job);
    deps.persist();
    deps.addAudit(user, 'graph_translation_create', { id, sourceFiles: sourceFiles.length, targetFiles: targetFiles.length });
    deps.enqueue({
      kind: 'graph',
      taskId: id,
      title: job.title,
      caseNo: '',
      deadline: null,
      run: () => run(id),
      resolve: () => {},
      reject: () => {},
    });
    return job;
  }

  function list(user) {
    return jobs()
      .filter((job) => canAccess(user, job))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map(publicJob);
  }

  function get(id, user) {
    const job = jobs().find((item) => item.id === id);
    if (!canAccess(user, job)) return null;
    return publicJob(job);
  }

  function spawnPython(id, mode, payload) {
    return new Promise((resolve, reject) => {
      const dir = taskDir(id);
      fs.mkdirSync(dir, { recursive: true });
      const jobPath = path.join(dir, `${mode}-job.json`);
      fs.writeFileSync(jobPath, JSON.stringify(payload, null, 2), 'utf8');
      const child = spawn(deps.pythonBin, [path.join(deps.appDir, 'graph_translate.py'), mode, jobPath, dir], {
        cwd: deps.appDir,
        windowsHide: true,
      });
      let stderr = '';
      let buffer = '';
      child.stdout.on('data', (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        for (const line of lines) {
          try {
            const event = JSON.parse(line);
            const job = jobs().find((item) => item.id === id);
            if (job && Number.isFinite(event.progress)) {
              job.progress = Math.max(job.progress || 0, Math.min(100, event.progress));
              job.stage = String(event.stage || job.stage || '处理中');
              job.updatedAt = new Date().toISOString();
              deps.persist();
            }
          } catch (_) { /* non-JSON OCR log */ }
        }
      });
      child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-8000); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(stderr || `Python exited with code ${code}`));
      });
    });
  }

  async function run(id) {
    const job = jobs().find((item) => item.id === id);
    if (!job) return;
    job.status = 'running';
    job.progress = 3;
    job.stage = '初始化';
    job.error = '';
    job.updatedAt = new Date().toISOString();
    deps.persist();
    try {
      await spawnPython(id, 'analyze', {
        id: job.id,
        sourceFiles: job.sourceFiles,
        targetFiles: job.targetFiles,
        sourceLang: job.sourceLang,
        targetLang: job.targetLang,
        sourceInstruction: job.sourceInstruction,
        targetInstruction: job.targetInstruction,
        model: job.options.model,
        ollamaBase: job.options.ollamaBase,
      });
      const dir = taskDir(id);
      const analysis = JSON.parse(fs.readFileSync(path.join(dir, 'analysis.json'), 'utf8'));
      job.result = analysis;
      job.status = 'awaiting_confirmation';
      job.progress = 100;
      job.stage = '待人工确认';
      job.updatedAt = new Date().toISOString();
      deps.persist();
    } catch (err) {
      job.status = 'failed';
      job.error = err.message;
      job.stage = '处理失败';
      job.updatedAt = new Date().toISOString();
      deps.persist();
      deps.log('ERROR', `Graph translation ${id} failed: ${err.message}`);
    }
  }

  async function confirm(id, user, body) {
    const job = jobs().find((item) => item.id === id);
    if (!canAccess(user, job)) throw new Error('任务不存在或无权访问');
    if (job.status !== 'awaiting_confirmation') throw new Error('当前任务不在待确认状态');
    job.status = 'running';
    job.progress = 90;
    job.stage = '生成最终图片';
    job.updatedAt = new Date().toISOString();
    deps.persist();
    try {
      await spawnPython(id, 'render', {
        id: job.id,
        sourceFiles: job.sourceFiles,
        targetFiles: job.targetFiles,
        sourceLang: job.sourceLang,
        targetLang: job.targetLang,
        figureNo: (job.result && job.result.figureNo) || '',
        sourceInstruction: job.sourceInstruction,
        selection: {
          layout: body.layout || 'shrink',
          translations: body.translations || {},
        },
      });
      const dir = taskDir(id);
      const finalData = JSON.parse(fs.readFileSync(path.join(dir, 'final.json'), 'utf8'));
      job.finalFiles = finalData.files || [];
      job.status = 'completed';
      job.progress = 100;
      job.stage = '已完成';
      job.confirmedAt = new Date().toISOString();
      job.confirmedBy = user.id;
      job.updatedAt = new Date().toISOString();
      deps.persist();
      deps.addAudit(user, 'graph_translation_confirm', { id, files: job.finalFiles.length });
      return publicJob(job);
    } catch (err) {
      job.status = 'awaiting_confirmation';
      job.error = err.message;
      job.stage = '生成失败，可重试';
      job.updatedAt = new Date().toISOString();
      deps.persist();
      throw err;
    }
  }

  function retry(id, user) {
    const job = jobs().find((item) => item.id === id);
    if (!canAccess(user, job)) throw new Error('任务不存在或无权访问');
    if (!['failed', 'cancelled'].includes(job.status)) throw new Error('只有失败或已取消任务可以重试');
    job.status = 'queued';
    job.progress = 0;
    job.stage = '等待重试';
    job.error = '';
    job.updatedAt = new Date().toISOString();
    deps.persist();
    deps.enqueue({
      kind: 'graph', taskId: id, title: job.title, caseNo: '', deadline: null,
      run: () => run(id), resolve: () => {}, reject: () => {},
    });
    return publicJob(job);
  }

  function filePath(id, name) {
    const dir = taskDir(id);
    const candidate = path.resolve(dir, name);
    if (!candidate.startsWith(dir + path.sep)) return null;
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) return null;
    return candidate;
  }

  function recover() {
    for (const job of jobs()) {
      if (!['queued', 'running'].includes(job.status)) continue;
      job.status = 'queued';
      job.progress = 0;
      job.stage = '服务重启，等待恢复';
      deps.persist();
      deps.enqueue({
        kind: 'graph', taskId: job.id, title: job.title, caseNo: '', deadline: null,
        run: () => run(job.id), resolve: () => {}, reject: () => {},
      });
    }
  }

  return { create, list, get, confirm, retry, retryRun: run, filePath, recover, publicJob };
}

module.exports = { createGraphTranslationService };
