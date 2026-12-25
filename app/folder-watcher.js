'use strict';

// Shared-folder intake watcher.
// Layout under intake root: incoming / processing / done / rejected / results
// One submission = one subfolder in incoming with a manifest.json plus source files.
// It claims submissions atomically, de-duplicates by content hash, orders by deadline
// (or FIFO), and hands them to the existing review queue through onJob().
// Status is persisted to data/folder-jobs.json and mirrored into each job's status.json.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SUBDIRS = ['incoming', 'processing', 'done', 'rejected', 'results'];
const SUPPORTED_EXT = new Set(['.docx', '.doc', '.pdf', '.txt', '.md', '.rtf', '.png', '.jpg', '.jpeg', '.xlsx']);
const IGNORED = new Set(['manifest.json', 'status.json', 'review.json', 'Thumbs.db', '.DS_Store']);

function safeName(name) {
  return String(name || '').replace(/[^A-Za-z0-9._\-\u4e00-\u9fa5]/g, '_').slice(0, 120);
}

function isHidden(name) {
  return name.startsWith('.') || name.startsWith('~') || /\.tmp$|\.part$/i.test(name);
}

function readJsonSafe(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}

function writeJsonSafe(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function normalizeDeadline(value) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.getTime();
}

function fileSha256(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (c) => h.update(c));
    stream.on('error', reject);
    stream.on('end', () => resolve(h.digest('hex')));
  });
}

async function submissionHash(files) {
  const h = crypto.createHash('sha256');
  for (const f of [...files].sort((a, b) => a.name.localeCompare(b.name))) {
    h.update(f.name + '\0');
    const digest = await fileSha256(f.path);
    h.update(digest + '\0');
  }
  return h.digest('hex');
}

function createFolderWatcher(opts) {
  const settings = opts.settings || {};
  const defaults = {
    enabled: false,
    root: '',
    pollMs: 120000,
    order: 'deadline',
    maxPerTick: 3,
    quietMs: 3000,
    maxFiles: 20,
  };
  let intake = Object.assign({}, defaults, settings.folderIntake || {});
  let root = intake.root ? path.resolve(intake.root) : '';
  const log = opts.log || (() => {});
  const notify = opts.notify || (async () => {});
  const onJob = opts.onJob || (async () => { throw new Error('onJob 未配置'); });
  const dataDir = opts.dataDir;
  const jobsFile = path.join(dataDir, 'folder-jobs.json');
  const seenFile = path.join(dataDir, 'folder-seen.json');

  let jobs = readJsonSafe(jobsFile, []);
  let seen = readJsonSafe(seenFile, {});
  let timer = null;
  let polling = false;
  let dirs = {};
  function buildDirs() { dirs = {}; for (const sub of SUBDIRS) dirs[sub] = path.join(root, sub); }
  buildDirs();

  function ensureDirs() {
    if (!root) throw new Error('共享文件夹根目录未配置 (folderIntake.root)');
    for (const sub of SUBDIRS) fs.mkdirSync(dirs[sub], { recursive: true });
  }

  function persist() {
    writeJsonSafe(jobsFile, jobs);
    writeJsonSafe(seenFile, seen);
  }

  function findJob(jobId) { return jobs.find((j) => j.jobId === jobId); }
  function findByTask(taskId) { return jobs.find((j) => j.taskId === taskId); }

  function writeStatus(job, extra) {
    if (!job) return;
    const base = dirs[job.state === 'completed' ? 'done' : job.state === 'failed' || job.state === 'rejected' ? 'rejected' : 'processing'];
    const jobDir = path.join(base, job.jobId);
    const status = {
      jobId: job.jobId,
      state: job.state,
      caseNo: job.caseNo || null,
      taskId: job.taskId || null,
      submitter: job.submitter || null,
      category: job.category || null,
      deadline: job.deadline || null,
      receivedAt: job.receivedAt,
      updatedAt: job.updatedAt,
      finalResult: job.finalResult || null,
      resultPath: job.resultPath || null,
      message: job.message || null,
      history: job.history || [],
    };
    if (extra && typeof extra === 'object') Object.assign(status, extra);
    try { writeJsonSafe(path.join(jobDir, 'status.json'), status); } catch (err) { log('WARN', `写 status.json 失败 ${job.jobId}: ${err.message}`); }
  }

  function moveJob(job, targetSub) {
    const fromCandidates = SUBDIRS.map((s) => path.join(dirs[s], job.jobId));
    const target = path.join(dirs[targetSub], job.jobId);
    for (const from of fromCandidates) {
      if (from === target || !fs.existsSync(from)) continue;
      try {
        fs.renameSync(from, target);
        return true;
      } catch (err) {
        log('WARN', `移动任务目录失败 ${from} -> ${target}: ${err.message}`);
        return false;
      }
    }
    return fs.existsSync(target);
  }

  function pushHistory(job, action, detail) {
    job.history = job.history || [];
    job.history.push({ at: new Date().toISOString(), action, detail: String(detail || '').slice(0, 300) });
    if (job.history.length > 40) job.history = job.history.slice(-40);
    job.updatedAt = new Date().toISOString();
  }

  function scheduleNotify(event, job, payloadExtra) {
    const payload = {
      caseNo: job.caseNo,
      title: job.title || `${job.category || '审核'}｜${job.jobId}`,
      category: job.category,
      submitter: job.submitter,
      status: job.state,
      result: job.finalResult || null,
      resultPath: job.resultPath || null,
      detail: job.message || null,
    };
    if (payloadExtra && typeof payloadExtra === 'object') Object.assign(payload, payloadExtra);
    Promise.resolve(notify(event, payload)).catch((err) => log('WARN', `状态通知失败: ${err.message}`));
  }

  async function rejectJob(job, reason) {
    job.state = 'rejected';
    job.message = String(reason || '任务被拒绝');
    pushHistory(job, '拒绝', job.message);
    moveJob(job, 'rejected');
    writeStatus(job);
    persist();
    scheduleNotify('rejected', job);
  }

  function readSubmission(dir) {
    const manifest = readJsonSafe(path.join(dir, 'manifest.json'), null);
    if (!manifest || typeof manifest !== 'object') return { error: '缺少或无效的 manifest.json' };
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const files = [];
    for (const e of entries) {
      if (!e.isFile() || isHidden(e.name) || IGNORED.has(e.name)) continue;
      const ext = path.extname(e.name).toLowerCase();
      if (!SUPPORTED_EXT.has(ext)) continue;
      files.push({ name: e.name, path: path.join(dir, e.name) });
    }
    if (!files.length) return { error: '提交目录中没有可审核的文件' };
    const maxFiles = Number(intake.maxFiles || 20);
    if (files.length > maxFiles) return { error: `文件数超过上限 ${maxFiles}` };
    return { manifest, files };
  }

  async function scanIncoming() {
    ensureDirs();
    const entries = fs.readdirSync(dirs.incoming, { withFileTypes: true });
    const candidates = [];
    for (const e of entries) {
      if (!e.isDirectory() || isHidden(e.name)) continue;
      const dir = path.join(dirs.incoming, e.name);
      const stat = fs.statSync(dir);
      if (Date.now() - stat.mtimeMs < Number(intake.quietMs || 0)) continue; // wait for copy to finish
      const sub = readSubmission(dir);
      if (sub.error) {
        const pending = { jobId: safeName(e.name), state: 'rejected', message: sub.error, submitter: null, category: null, receivedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), history: [] };
        jobs.push(pending);
        await rejectJob(pending, sub.error);
        continue;
      }
      candidates.push({ jobId: safeName(e.name), dir, ...sub, arrivedAt: stat.mtimeMs });
    }
    return candidates;
  }

  async function pollOnce() {
    if (polling || !intake.enabled) return { claimed: 0, dispatched: 0 };
    polling = true;
    let claimed = 0;
    let dispatched = 0;
    try {
      const candidates = await scanIncoming();
      // Order: deadline first (null -> Infinity), tie-break by arrival; FIFO ignores deadline.
      const order = String(intake.order || 'deadline').toLowerCase();
      candidates.sort((a, b) => {
        if (order === 'fifo') return a.arrivedAt - b.arrivedAt;
        const da = normalizeDeadline(a.manifest.deadline || a.manifest.customerDeadline) ?? Infinity;
        const dbd = normalizeDeadline(b.manifest.deadline || b.manifest.customerDeadline) ?? Infinity;
        return da - dbd || a.arrivedAt - b.arrivedAt;
      });
      for (const c of candidates) {
        if (findJob(c.jobId)) continue; // already tracked
        const digest = await submissionHash(c.files);
        if (seen[digest]) {
          const dup = {
            jobId: c.jobId, state: 'rejected', message: '内容重复（SHA-256 命中已处理任务）',
            submitter: c.manifest.submitter || null, category: c.manifest.category || null,
            receivedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), history: [],
          };
          jobs.push(dup);
          await rejectJob(dup, dup.message);
          continue;
        }
        // Atomic claim: rename out of incoming so the next poll cannot re-read it.
        const target = path.join(dirs.processing, c.jobId);
        if (fs.existsSync(target)) { log('WARN', `处理目录已存在同名任务，跳过: ${c.jobId}`); continue; }
        try {
          fs.renameSync(c.dir, target);
        } catch (err) {
          log('WARN', `原子占用失败 ${c.jobId}: ${err.message}`);
          continue;
        }
        seen[digest] = { jobId: c.jobId, at: new Date().toISOString() };
        const job = {
          jobId: c.jobId,
          state: 'claimed',
          sha256: digest,
          submitter: String(c.manifest.submitter || ''),
          submitterEmail: String(c.manifest.submitterEmail || ''),
          category: String(c.manifest.category || ''),
          title: String(c.manifest.title || ''),
          caseNo: String(c.manifest.caseNo || ''),
          deadline: c.manifest.deadline || c.manifest.customerDeadline || null,
          jurisdiction: String(c.manifest.jurisdiction || ''),
          remark: String(c.manifest.remark || '').slice(0, 2000),
          manifest: c.manifest,
          files: c.files.map((f) => f.name),
          receivedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          history: [],
        };
        jobs.push(job);
        pushHistory(job, '已接收', `共享文件夹投递；SHA-256=${digest.slice(0, 12)}`);
        writeStatus(job);
        persist();
        claimed += 1;
      }

      const maxPerTick = Number(intake.maxPerTick || 3);
      const pending = jobs.filter((j) => j.state === 'claimed')
        .sort((a, b) => {
          const da = normalizeDeadline(a.deadline) ?? Infinity;
          const dbd = normalizeDeadline(b.deadline) ?? Infinity;
          return da - dbd || a.receivedAt.localeCompare(b.receivedAt);
        }).slice(0, maxPerTick);

      for (const job of pending) {
        try {
          const jobDir = path.join(dirs.processing, job.jobId);
          const files = job.files.map((name) => ({ name, path: path.join(jobDir, name) }));
          // linkTask must be called before any async review starts, so status hooks
          // (onTaskRunning/onTaskComplete) can resolve the job by taskId.
          let linked = false;
          const linkTask = (taskId, caseNo) => {
            job.taskId = taskId;
            if (caseNo) job.caseNo = caseNo;
            job.state = 'queued';
            pushHistory(job, '已入队', `任务 ${job.taskId} 已进入本地审核队列`);
            writeStatus(job);
            persist();
            linked = true;
          };
          const result = await onJob({ job, jobDir, files, linkTask });
          if (!result || !result.taskId) throw new Error('onJob 未返回 taskId');
          if (!linked) linkTask(result.taskId, result.caseNo);
          scheduleNotify('received', job);
          dispatched += 1;
        } catch (err) {
          log('ERROR', `派发共享文件夹任务失败 ${job.jobId}: ${err.message}`);
          await rejectJob(job, `入队失败：${err.message}`);
        }
      }
      return { claimed, dispatched };
    } finally {
      polling = false;
    }
  }

  function start() {
    if (!intake.enabled) { log('INFO', '共享文件夹投递未启用'); return; }
    ensureDirs();
    if (timer) clearInterval(timer);
    const ms = Math.max(15000, Number(intake.pollMs || 120000));
    timer = setInterval(() => {
      pollOnce().catch((err) => log('ERROR', `共享文件夹轮询失败: ${err.message}`));
    }, ms);
    log('INFO', `共享文件夹监听已启动: ${root}，间隔 ${ms}ms，排序=${intake.order}`);
    pollOnce().catch((err) => log('ERROR', `共享文件夹首次扫描失败: ${err.message}`));
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  function reload(newSettings) {
    const fi = (newSettings && newSettings.folderIntake) || {};
    const wasEnabled = intake.enabled;
    intake = Object.assign({}, defaults, fi);
    root = intake.root ? path.resolve(intake.root) : '';
    buildDirs();
    if (intake.enabled && !wasEnabled) start();
    else if (!intake.enabled && wasEnabled) stop();
    else if (intake.enabled && timer) {
      clearInterval(timer);
      timer = setInterval(() => {
        pollOnce().catch((err) => log('ERROR', `共享文件夹轮询失败: ${err.message}`));
      }, Math.max(15000, Number(intake.pollMs || 120000)));
    }
    return { enabled: intake.enabled, root, order: intake.order };
  }

  function onTaskRunning(taskId) {
    const job = findByTask(taskId);
    if (!job) return;
    job.state = 'running';
    pushHistory(job, '审核中', '本地模型开始审核');
    writeStatus(job);
    persist();
  }

  function onTaskComplete(taskId, info) {
    const job = findByTask(taskId);
    if (!job) return;
    job.state = 'completed';
    job.finalResult = info.finalResult || null;
    job.message = info.summary || null;
    if (info.resultPath) job.resultPath = info.resultPath;
    pushHistory(job, '审核完成', `结论=${job.finalResult || '未知'}`);
    moveJob(job, 'done');
    // Persist a metadata-only review summary into results/<jobId>/review.json
    const resultDir = path.join(dirs.results, job.jobId);
    try {
      writeJsonSafe(path.join(resultDir, 'review.json'), {
        jobId: job.jobId, caseNo: job.caseNo, taskId: job.taskId,
        finalResult: job.finalResult, summary: info.summary || null,
        issues: (info.issues || []).map((i) => ({
          ruleId: i.ruleId || null, severity: i.severity || null,
          description: String(i.description || '').slice(0, 300), status: i.status || null,
        })),
        completedAt: new Date().toISOString(),
      });
      job.resultPath = path.relative(root, path.join(resultDir, 'review.json'));
    } catch (err) {
      log('WARN', `写结果摘要失败 ${job.jobId}: ${err.message}`);
    }
    writeStatus(job);
    persist();
    scheduleNotify('completed', job);
  }

  function onTaskFailed(taskId, errMsg) {
    const job = findByTask(taskId);
    if (!job) return;
    job.state = 'failed';
    job.message = String(errMsg || '审核失败').slice(0, 500);
    pushHistory(job, '审核失败', job.message);
    moveJob(job, 'rejected');
    writeStatus(job);
    persist();
    scheduleNotify('failed', job);
  }

  return {
    start, stop, reload, pollOnce, onTaskRunning, onTaskComplete, onTaskFailed,
    findByTask, jobs: () => jobs, dirs: () => dirs, root: () => root,
  };
}

module.exports = { createFolderWatcher, safeName };
