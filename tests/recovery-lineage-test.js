'use strict';
// 断点检测 + 整体历史任务清单 + 重复/进一步任务命名延续 回归测试
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const UPLOADS = path.join(ROOT, 'uploads');
const lineage = require('../app/task-lineage');
const recovery = require('../app/task-recovery');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name}${extra ? ' -> ' + extra : ''}`); }
}

function authHeaders() {
  const users = JSON.parse(fs.readFileSync(path.join(DATA, 'users.json'), 'utf8'));
  const sessions = JSON.parse(fs.readFileSync(path.join(DATA, 'sessions.json'), 'utf8'));
  const admin = users.find((u) => u.role === 'super_admin' && u.status === 'active' && !u.mustChangePassword);
  const sess = sessions.find((s) => s.userId === admin.id && s.expiresAt > Date.now());
  const secret = fs.readFileSync(path.join(DATA, '.session-secret'), 'utf8').trim();
  const cookie = 'swsid=' + sess.token + '.' + crypto.createHmac('sha256', secret).update(sess.token).digest('hex');
  return { Cookie: cookie };
}

function request(method, urlPath, body, headers = {}) {
  return new Promise((resolve) => {
    const u = new URL(urlPath, 'http://127.0.0.1:8088');
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      method, hostname: u.hostname, port: u.port, path: u.pathname + u.search,
      headers: Object.assign({}, headers, data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
    }, (res) => {
      let t = '';
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let json = null; try { json = JSON.parse(t); } catch (_) {}
        resolve({ status: res.statusCode, text: t, json });
      });
    });
    req.on('error', (e) => resolve({ status: 0, text: e.message, json: null }));
    if (data) req.write(data);
    req.end();
  });
}

(async () => {
  const H = authHeaders();

  // 1. 命名延续
  check('R01 第1次产出命名', lineage.outputFileName('GZHA202500730', '14B', 1, '20261227-120000') === 'GZHA202500730_14B_第一次审核_20261227-120000.docx');
  check('R02 第2次产出命名（前一次+1）', lineage.outputFileName('GZHA202500730', '14B', 2, '20261227-120000') === 'GZHA202500730_14B_第二次审核_20261227-120000.docx');

  // 2. 断点检测（纯逻辑）
  const brokenFailed = recovery.detectReviewBreakpoint({ id: 'x', status: 'failed', autoStatus: 'failed', autoError: 'boom', reviewOutputs: [] }, { uploadsDir: UPLOADS });
  check('R03 失败任务识别为断点', brokenFailed.broken && brokenFailed.action === 'restart', JSON.stringify(brokenFailed));
  const brokenNoReport = recovery.detectReviewBreakpoint({ id: 'x', status: 'completed', autoStatus: 'completed', reviewOutputs: [] }, { uploadsDir: UPLOADS });
  check('R04 完成但无产出识别为报告断点', brokenNoReport.broken && brokenNoReport.action === 'resume_report', JSON.stringify(brokenNoReport));
  const healthy = recovery.detectReviewBreakpoint({ id: 'x', status: 'waiting_manual', autoStatus: 'completed', reviewOutputs: [{ name: 'a.docx', path: path.join(DATA, 'tasks.json') }], createdAt: new Date().toISOString() }, { uploadsDir: UPLOADS });
  check('R05 正常任务不误判', !healthy.broken, JSON.stringify(healthy));
  const graphBroken = recovery.detectGraphBreakpoint({ id: 'g', status: 'failed', error: 'py fail' });
  check('R06 图形失败断点', graphBroken.broken && graphBroken.action === 'graph_restart');
  const graphWait = recovery.detectGraphBreakpoint({ id: 'g', status: 'awaiting_confirmation' });
  check('R07 图形待确认不误判', !graphWait.broken);
  const caseBroken = recovery.detectCaseClassBreakpoint({ id: 'cl', classificationStatus: 'modeling', createdAt: '2020-01-01' });
  check('R08 案例分类卡住断点', caseBroken.broken && caseBroken.action === 'case_class_restart');

  // 3. 族判定
  const hist = lineage.buildHistory(
    JSON.parse(fs.readFileSync(path.join(DATA, 'tasks.json'), 'utf8')),
    JSON.parse(fs.readFileSync(path.join(DATA, 'cases.json'), 'utf8')),
    JSON.parse(fs.readFileSync(path.join(DATA, 'graph-translations.json'), 'utf8')),
  );
  check('R09 历史清单构建成功', hist.length > 0);
  const gzha = hist.filter((x) => x.caseNo === 'GZHA202500730');
  check('R10 同案号同代理人聚合同族', gzha.length >= 3 && new Set(gzha.map((x) => x.familyKey)).size === 1,
    `n=${gzha.length} keys=${[...new Set(gzha.map((x) => x.familyKey))].length}`);
  const fp = gzha[0].fileFingerprint;
  const clsDup = lineage.classify({ caseNo: 'GZHA202500730', category: '申请文件审核', agent: '秦杰', fileFingerprint: fp, fileNames: gzha[0].fileNames }, hist);
  check('R11 重复任务判定 + 序号+1', clsDup.relation === 'duplicate' && clsDup.seq === gzha.length + 1, JSON.stringify(clsDup));
  const clsFollow = lineage.classify({ caseNo: 'GZHA202500730', category: '申请文件审核', agent: '秦杰', fileFingerprint: 'different_content_xyz', fileNames: ['GZHA202500730 修改稿 v2.doc'] }, hist);
  check('R12 进一步任务判定 + 序号+1', clsFollow.relation === 'followup' && clsFollow.seq === gzha.length + 1, JSON.stringify(clsFollow));
  const clsNew = lineage.classify({ caseNo: 'NEWCASE999', category: '翻译审核', agent: '测试', fileFingerprint: 'abc', fileNames: ['x.docx'] }, hist);
  check('R13 新任务判定', clsNew.relation === 'new' && clsNew.seq === 1);

  // 4. API
  const rHist = await request('GET', '/api/history', null, H);
  check('R14 /api/history 带 lineage 与 breakpoint', rHist.status === 200 && rHist.json.items.length > 0 && ('lineage' in rHist.json.items[0]) && ('breakpoint' in rHist.json.items[0]));
  const rLin = await request('GET', '/api/task-lineage', null, H);
  check('R15 /api/task-lineage 返回族分组', rLin.status === 200 && rLin.json.groups.length > 0 && rLin.json.total > 0);
  const rScan = await request('GET', '/api/recovery/scan', null, H);
  check('R16 /api/recovery/scan 可读', rScan.status === 200 && Array.isArray(rScan.json.broken));
  const rPost = await request('POST', '/api/recovery/scan', {}, H);
  check('R17 管理员手动触发巡检', rPost.status === 200 && Array.isArray(rPost.json.recovered));

  // 普通用户不可手动巡检
  const users = JSON.parse(fs.readFileSync(path.join(DATA, 'users.json'), 'utf8'));
  const sessions = JSON.parse(fs.readFileSync(path.join(DATA, 'sessions.json'), 'utf8'));
  const normal = users.find((u) => u.username === 'test1' && u.status === 'active' && !u.mustChangePassword);
  const secret = fs.readFileSync(path.join(DATA, '.session-secret'), 'utf8').trim();
  if (normal) {
    const sess = sessions.find((s) => s.userId === normal.id && s.expiresAt > Date.now());
    if (sess) {
      const cookie = 'swsid=' + sess.token + '.' + crypto.createHmac('sha256', secret).update(sess.token).digest('hex');
      const rDeny = await request('POST', '/api/recovery/scan', {}, { Cookie: cookie });
      check('R18 普通用户手动巡检被拒', rDeny.status === 403, `status=${rDeny.status}`);
      const rMine = await request('GET', '/api/task-lineage', null, { Cookie: cookie });
      check('R19 普通用户仅见自己的历史清单', rMine.status === 200 && rMine.json.total <= rLin.json.total);
    }
  }

  console.log(`\nRESULT ${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})();
