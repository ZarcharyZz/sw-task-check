'use strict';
// 端到端：创建通知书答复审核任务 → 等待自动校验完成 → 检查报告含形式必审章节 → 清理测试条目
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const BASE = 'http://127.0.0.1:8088';
function readJson(p, f) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return f; } }
function request(method, urlPath, cookie, body) {
  return new Promise((resolve) => {
    const u = new URL(urlPath, BASE);
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ method, hostname: u.hostname, port: u.port, path: u.pathname + u.search,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, (res) => {
      let text = ''; res.on('data', c => text += c);
      res.on('end', () => { let j = null; try { j = JSON.parse(text); } catch (_) {} resolve({ status: res.statusCode, json: j, text }); });
    });
    req.on('error', e => resolve({ status: 0, json: null, text: String(e.message) }));
    if (data) req.write(data);
    req.end();
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const users = readJson(path.join(DATA, 'users.json'), []);
  const sessions = readJson(path.join(DATA, 'sessions.json'), []);
  const now = Date.now();
  const activeIds = new Set(users.filter(u => u.status === 'active' && !u.mustChangePassword).map(u => u.id));
  const sess = sessions.find(s => activeIds.has(s.userId) && s.expiresAt > now);
  const secret = fs.readFileSync(path.join(DATA, '.session-secret'), 'utf8').trim();
  const cookie = `swsid=${sess.token}.${crypto.createHmac('sha256', secret).update(sess.token).digest('hex')}`;

  const oaText = `审查意见通知书\n发文日：2026年01月10日\n通知书编号：20260101001\n申请人：测试申请人\n` +
    `审查员依据 35 U.S.C. §103 驳斥权利要求1的创造性，引用对比文件1（X类，US20200000001A1）。\n` +
    `对比文件1公开了特征A与特征B，但未公开特征C。\n` +
    `答复期限：3个月。意见陈述书：权利要求1区别特征为特征C，实际解决的技术问题为提高效率，对比文件1未给出组合启示，具备非显而易见性。`;
  const file = { name: 'oa_e2e_test.txt', dataUrl: 'data:text/plain;base64,' + Buffer.from(oaText, 'utf8').toString('base64') };
  const caseNo = 'E2E-WF-' + Date.now();
  const created = await request('POST', '/api/cases', cookie, {
    category: '通知书答复审核',
    fields: { caseNo, jurisdiction: 'US', noticeType: 'Office Action' },
    files: [file],
    analysisModel: 'qwen3.5:9b',
  });
  if (created.status !== 200) {
    console.log('CREATE FAILED', created.status, created.text.slice(0, 400));
    process.exit(1);
  }
  const taskId = created.json.task.id;
  const caseId = created.json.case.id;
  console.log('CREATED', caseNo, taskId, 'jurisdiction=', created.json.task.jurisdiction);

  let task = null;
  for (let i = 0; i < 90; i++) {
    const r = await request('GET', `/api/tasks?queue=false`, cookie);
    task = (r.json?.items || []).find(t => t.id === taskId);
    if (task && ['completed', 'failed', 'cancelled'].includes(task.autoStatus)) break;
    await sleep(2000);
  }
  console.log('FINAL autoStatus=', task?.autoStatus, 'finalResult=', task?.finalResult);
  const outputs = task?.reviewOutputs || [];
  console.log('REPORTS', outputs.length);
  let reportOk = false;
  if (outputs.length) {
    const p = path.join(ROOT, 'uploads', caseId, 'results', outputs[outputs.length - 1].name);
    if (fs.existsSync(p)) {
      const py = spawnSync('python', ['-c',
        `import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); x=z.read('word/document.xml').decode('utf-8'); ` +
        `print('FORM_SECTION=', '形式问题审查（必审）' in x); print('SUBSTANTIVE=', '实质问题清单' in x); ` +
        `print('JUR_RULES=', '美国 USPTO' in x); print('OA_ELEMENTS=', '通知书编号' in x)`,
        p], { encoding: 'utf8' });
      console.log(py.stdout.trim());
      reportOk = py.stdout.includes('FORM_SECTION= True') && py.stdout.includes('SUBSTANTIVE= True');
    }
  }
  // 仅输出测试标识，清理在停止服务后由外部执行，避免与服务端内存 db 竞态
  console.log('TEST_IDS', JSON.stringify({ caseId, taskId, caseNo }));
  const ok = task?.autoStatus === 'completed' && reportOk;
  console.log(ok ? 'E2E PASS' : 'E2E FAIL');
  process.exit(ok ? 0 : 1);
})();
