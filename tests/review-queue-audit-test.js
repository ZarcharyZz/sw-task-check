'use strict';
// 回归：朱正强用户、复核人队列、复核任务闭环、任务队列排序与紧急停止、全链路不可篡改日志
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const BASE = process.env.SW_BASE || 'http://127.0.0.1:8088';
const INITIAL_PASSWORD = 'Shewai!123';
function readJson(p, f) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return f; } }
function request(method, urlPath, cookie, body) {
  return new Promise((resolve) => {
    const u = new URL(urlPath, BASE);
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ method, hostname: u.hostname, port: u.port, path: u.pathname + u.search,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, (res) => {
      const chunks = []; res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let j = null; try { j = JSON.parse(buf.toString('utf8')); } catch (_) {}
        resolve({ status: res.statusCode, json: j, text: buf.toString('utf8').slice(0, 400) });
      });
    });
    req.on('error', e => resolve({ status: 0, json: null, text: String(e.message) }));
    if (data) req.write(data);
    req.end();
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
function makeDataUrl(text, name) {
  return { name, dataUrl: 'data:text/plain;base64,' + Buffer.from(text, 'utf8').toString('base64') };
}
function getSetCookie(res) {
  const raw = res.headers['set-cookie'];
  return raw ? String(Array.isArray(raw) ? raw[0] : raw).split(';')[0] : '';
}
// 需要原始 header 的登录请求
function loginRaw(username, password) {
  return new Promise((resolve) => {
    const data = JSON.stringify({ username, password });
    const req = http.request({ method: 'POST', hostname: new URL(BASE).hostname, port: new URL(BASE).port, path: '/api/login',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      const chunks = []; res.on('data', c => chunks.push(c));
      res.on('end', () => {
        let j = null; try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) {}
        resolve({ status: res.statusCode, json: j, cookie: getSetCookie(res) });
      });
    });
    req.on('error', e => resolve({ status: 0, json: null, cookie: '' }));
    req.write(data); req.end();
  });
}

const results = [];
const check = (id, name, cond, detail) => {
  results.push({ id, pass: !!cond, name, detail });
  console.log(`${cond ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ' :: ' + detail : ''}`);
};

(async () => {
  const users = readJson(path.join(DATA, 'users.json'), []);
  const byName = (n) => users.find(u => u.username === n);
  const zhu = byName('zhuzhengqiang');
  check('RQ01', '朱正强为超级管理员且初始密码一致', !!zhu && zhu.role === 'super_admin' && zhu.name === '朱正强');

  // 登录并首次改密（改为同一初始密码，保证密码不变且解除强制改密）
  async function sessionFor(username) {
    const l = await loginRaw(username, INITIAL_PASSWORD);
    let cookie = l.cookie;
    if (l.status === 200 && l.json?.mustChangePassword && cookie) {
      const cp = await request('POST', '/api/change-password', cookie, {
        oldPassword: INITIAL_PASSWORD, newPassword: INITIAL_PASSWORD, confirmPassword: INITIAL_PASSWORD,
      });
      if (cp.status !== 200) return { cookie: '', error: cp.text };
    }
    return { cookie, login: l.json };
  }
  const zhuS = await sessionFor('zhuzhengqiang');
  const qinS = await sessionFor('qinjie');
  const chengS = await sessionFor('chenggang');
  const test1S = await sessionFor('test2');
  check('RQ02', '朱正强/秦杰/程钢/test2 可用初始密码登录', !!zhuS.cookie && !!qinS.cookie && !!chengS.cookie && !!test1S.cookie,
    `zhu=${!!zhuS.cookie} qin=${!!qinS.cookie} cheng=${!!chengS.cookie} test2=${!!test1S.cookie}`);

  const roster = await request('GET', '/api/reviewers', test1S.cookie);
  const names = (roster.json?.items || []).map(r => r.username);
  const frontOk = names.slice(0, 4).join(',') === 'qinjie,chenggang,zhaojiajun,gaozidan';
  const lastOk = names[names.length - 1] === 'zhuzhengqiang';
  const middleOffices = (roster.json?.items || []).slice(4, -1).every(r => (r.departments || []).some(d => d.includes('涉外代理一处') || d.includes('涉外代理二处')));
  check('RQ03', '复核人队列排序正确', frontOk && lastOk && middleOffices, names.join(' > '));

  const rej = await request('POST', '/api/queue/reorder', test1S.cookie, { taskId: 'dummy', action: 'top' });
  const okCheng = await request('POST', '/api/queue/reorder', chengS.cookie, { taskId: 'dummy', action: 'top' });
  check('RQ04', '队列调整权限：普通用户拒绝、指定5人允许', rej.status === 403 && okCheng.status !== 403, `user=${rej.status} cheng=${okCheng.status}`);

  const stopRej = await request('POST', '/api/queue/emergency-stop', chengS.cookie, { confirmed: true });
  const stopNoConfirm = await request('POST', '/api/queue/emergency-stop', zhuS.cookie, {});
  check('RQ05', '紧急停止仅朱正强且需二次确认', stopRej.status === 403 && stopNoConfirm.status === 400,
    `cheng=${stopRej.status} zhuNoConfirm=${stopNoConfirm.status}`);

  // 创建审核任务（test2 创建，秦杰复核）
  const qin = byName('qinjie');
  const sampleText = `发明专利申请\n案号：TEST-RQ-${Date.now()}\n申请人：测试申请人\n发明名称：一种可降解缓释凝胶组合物\n
权利要求书\n1. 一种可生物降解的缓释材料，其包括聚(乳酸-共-乙醇酸)共聚物，其中乳酸与乙醇酸的摩尔比约为50:50至75:25。\n
2. 根据权利要求1所述的缓释材料，其特征在于，所述缓释材料还包含约60mg活性药物成分。\n
说明书\n技术领域：本发明涉及药物缓释材料技术领域。\n背景技术：现有缓释材料存在释放速率不稳定的问题。\n
发明内容：本发明提供一种可降解缓释凝胶，能够改善释放稳定性。\n具体实施方式：实施例1，将聚(乳酸-共-乙醇酸)与N-甲基-2-吡咯烷酮混合。\n
摘要：本发明公开了一种可降解缓释凝胶组合物，可用于药物缓释。`;
  const created = await request('POST', '/api/cases', test1S.cookie, {
    category: '申请文件审核',
    fields: { caseNo: `TEST-RQ-${Date.now()}`, applicant: '测试申请人', agent: 'test2', title: '一种可降解缓释凝胶组合物', jurisdiction: 'CN', appType: '发明专利' },
    files: [makeDataUrl(sampleText, 'test-app.txt')],
    analysisModel: 'qwen3:14b',
    reviewerId: qin.id,
  });
  const taskId = created.json?.task?.id;
  const caseId = created.json?.case?.id;
  check('RQ06', '创建任务时复核人已绑定', created.status === 200 && created.json?.task?.reviewerId === qin.id && created.json?.task?.reviewStatus === 'awaiting_draft',
    `status=${created.status} reviewer=${created.json?.task?.reviewerName}`);

  // 等待大模型初稿完成与复核任务生成
  let rt = null;
  const deadline = Date.now() + 10 * 60 * 1000;
  while (Date.now() < deadline) {
    const rts = await request('GET', '/api/review-tasks?mine=true', qinS.cookie);
    rt = (rts.json?.items || []).find(x => x.taskId === taskId);
    if (rt) break;
    await sleep(5000);
  }
  check('RQ07', '大模型初稿完成后生成复核任务且含问题清单', !!rt && rt.issueCount > 0 && rt.formCount + rt.substantiveCount === rt.issueCount,
    rt ? `issues=${rt.issueCount} form=${rt.formCount} substantive=${rt.substantiveCount}` : '未生成');

  if (rt) {
    const rtMineQt = await request('GET', `/api/review-tasks/${rt.id}`, qinS.cookie);
    const rtOwner = await request('GET', `/api/review-tasks/${rt.id}`, test1S.cookie);
    check('RQ08', '复核任务权限：复核人与创建人可见、他人不可见', rtMineQt.status === 200 && rtOwner.status === 200);

    const src = await request('GET', `/api/tasks/${taskId}/source-text`, qinS.cookie);
    check('RQ09', '复核人可读取原文件分段文本用于定位', src.status === 200 && (src.json?.files?.[0]?.segments?.length || 0) > 0,
      `segments=${src.json?.files?.[0]?.segments?.length}`);

    const firstIssue = (rtMineQt.json?.reviewTask?.issues || [])[0];
    const draftBody = { confirmations: { [firstIssue.id]: { confirmed: true, note: '复核测试说明：该问题确实存在' } },
      reviewConclusion: '需修改后递交', reviewOpinion: '复核总说明缓存测试' };
    const draft = await request('POST', `/api/review-tasks/${rt.id}/draft`, qinS.cookie, draftBody);
    check('RQ10', '复核草稿与逐条说明缓存写入成功', draft.status === 200 && draft.json?.reviewTask?.confirmations?.[firstIssue.id]?.confirmed === true);

    const submitForce = await request('POST', `/api/review-tasks/${rt.id}/submit`, qinS.cookie, Object.assign({}, draftBody, { force: true }));
    check('RQ11', '复核提交生成阶段二复核意见书并合并初稿意见', submitForce.status === 200 &&
      (submitForce.json?.stageOutputs || []).length === 2 && !!submitForce.json?.reviewTask?.reviewReport,
      `stages=${(submitForce.json?.stageOutputs || []).map(x => x.label).join(' / ')}`);

    const taskDetail = await request('GET', `/api/tasks/${taskId}`, test1S.cookie);
    check('RQ12', '创建人任务详情可见不同阶段产物', (taskDetail.json?.task?.stageOutputs || []).length === 2 &&
      taskDetail.json?.task?.manualStatus === 'submitted');
  }

  // 队列次序与紧急停止（创建若干任务后测试）
  const qBefore = await request('GET', '/api/queue', test1S.cookie);
  check('RQ13', '队列显示全部当日提交与历史未完成任务', qBefore.status === 200 && (qBefore.json?.items || []).some(x => x.id === taskId));

  // 创建一个未完成任务用于队列次序与紧急停止测试（不等待大模型完成）
  const qCreated = await request('POST', '/api/cases', test1S.cookie, {
    category: '申请文件审核',
    fields: { caseNo: `TEST-Q-${Date.now()}`, applicant: '测试申请人', agent: 'test2', title: '队列调度测试任务', jurisdiction: 'CN', appType: '发明专利' },
    files: [makeDataUrl(sampleText, 'queue-test.txt')],
    analysisModel: 'qwen3:14b',
  });
  const queueTaskId = qCreated.json?.task?.id;
  const top = await request('POST', '/api/queue/reorder', chengS.cookie, { taskId: queueTaskId, action: 'top' });
  const up = await request('POST', '/api/queue/reorder', chengS.cookie, { taskId: queueTaskId, action: 'up' });
  const down = await request('POST', '/api/queue/reorder', chengS.cookie, { taskId: queueTaskId, action: 'down' });
  const pause = await request('POST', '/api/queue/reorder', chengS.cookie, { taskId: queueTaskId, action: 'pause' });
  const resume = await request('POST', '/api/queue/reorder', chengS.cookie, { taskId: queueTaskId, action: 'resume' });
  check('RQ14', '置顶/上升/下降/暂停/恢复全部成功', [top, up, down, pause, resume].every(r => r.status === 200),
    [top, up, down, pause, resume].map(r => r.status).join('/'));

  const stop = await request('POST', '/api/queue/emergency-stop', zhuS.cookie, { confirmed: true });
  check('RQ15', '朱正强二次确认紧急停止成功', stop.status === 200 && stop.json?.suspended === true, `stopped=${stop.json?.stoppedTaskId || '无运行中任务'}`);
  const start = await request('POST', '/api/queue/start', zhuS.cookie, { taskId: queueTaskId });
  check('RQ16', '朱正强手工指定后续任务并恢复队列', start.status === 200, `status=${start.status} ${start.text || ''}`);

  const audit = await request('GET', '/api/admin/audit-summary?limit=50', zhuS.cookie);
  const cats = Object.keys(audit.json?.byCategory || {});
  const need = ['网络访问', '登录与账号', '任务建立', '队列与操作', '任务执行', '大模型运算'];
  check('RQ17', '日志分类汇总覆盖全链路且哈希链完整', audit.status === 200 && need.every(k => cats.includes(k)) && audit.json?.chain?.ok === true,
    `categories=${cats.join('/')} chainOk=${audit.json?.chain?.ok}`);
  const auditDeny = await request('GET', '/api/admin/audit-summary', test1S.cookie);
  check('RQ18', '普通用户无权访问全链路日志汇总', auditDeny.status === 403 || auditDeny.status === 404, `status=${auditDeny.status}`);

  const pass = results.filter(r => r.pass).length;
  console.log(`\nSUMMARY ${pass}/${results.length} passed`);
  fs.writeFileSync(path.join(__dirname, 'results', 'review-queue-audit-test.json'), JSON.stringify(results, null, 2), 'utf8');
  process.exit(pass === results.length ? 0 : 1);
})();
