'use strict';
// 子工作流与资料-事项匹配度核查回归测试
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const DATA = path.join(__dirname, '..', 'data');
const BASE = process.env.SW_BASE || 'http://127.0.0.1:8088';
function readJson(p, f) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return f; } }
function request(method, urlPath, cookie, body) {
  return new Promise((resolve) => {
    const u = new URL(urlPath, BASE);
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ method, hostname: u.hostname, port: u.port, path: u.pathname + u.search,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, (res) => {
      let text = ''; res.on('data', c => text += c);
      res.on('end', () => { let j = null; try { j = JSON.parse(text); } catch (_) {} resolve({ status: res.statusCode, json: j, text: text.slice(0, 400) }); });
    });
    req.on('error', e => resolve({ status: 0, json: null, text: String(e.message) }));
    if (data) req.write(data);
    req.end();
  });
}

function makeDataUrl(text, name) {
  return { name, dataUrl: 'data:text/plain;base64,' + Buffer.from(text, 'utf8').toString('base64') };
}

(async () => {
  const users = readJson(path.join(DATA, 'users.json'), []);
  const sessions = readJson(path.join(DATA, 'sessions.json'), []);
  const now = Date.now();
  const activeIds = new Set(users.filter(u => u.status === 'active' && !u.mustChangePassword).map(u => u.id));
  const sess = sessions.find(s => activeIds.has(s.userId) && s.expiresAt > now);
  const secret = fs.readFileSync(path.join(DATA, '.session-secret'), 'utf8').trim();
  const cookie = sess ? `swsid=${sess.token}.${crypto.createHmac('sha256', secret).update(sess.token).digest('hex')}` : '';
  const results = [];
  const check = (id, name, cond, detail) => { results.push({ id, name, pass: !!cond, detail }); console.log(`${cond ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ' :: ' + detail : ''}`); };

  // 1. 匹配度核查：OA 资料选申请文件审核 → 应判定不匹配并建议通知书答复审核
  const oaText = '审查意见通知书\n发文日：2026年1月1日\n审查员认为权利要求1不具备创造性，引用对比文件1（X类），依据专利法第22条第3款。意见陈述书需针对区别特征作三步法答辩。';
  const r1 = await request('POST', '/api/intake/check', cookie, { category: '申请文件审核', files: [makeDataUrl(oaText, 'OA.txt')] });
  check('W01', 'OA资料识别为不匹配', r1.status === 200 && r1.json && r1.json.matched === false, `detected=${r1.json?.detectedCategory} suggest=${r1.json?.suggestedCategory}`);
  check('W02', '建议转到通知书答复审核', r1.json?.suggestedCategory === '通知书答复审核');

  // 2. 正常申请文件资料选申请文件审核 → 匹配
  const appText = '说明书摘要\n本发明公开了一种方法。\n权利要求书\n1. 一种方法，包括步骤A和步骤B。\n说明书\n技术领域：本发明涉及通信领域。\n背景技术：现有技术存在缺陷。\n发明内容：解决上述问题。\n具体实施方式：实施例1。';
  const r2 = await request('POST', '/api/intake/check', cookie, { category: '申请文件审核', files: [makeDataUrl(appText, 'spec.txt')] });
  check('W03', '申请文件资料匹配', r2.status === 200 && r2.json && r2.json.matched === true, `detected=${r2.json?.detectedCategory}`);

  // 3. 服务端强制拦截：不匹配时 /api/cases 应返回 409
  const r3 = await request('POST', '/api/cases', cookie, {
    category: '申请文件审核',
    fields: { caseNo: 'TEST-MISMATCH-001' },
    files: [makeDataUrl(oaText, 'OA.txt')],
  });
  check('W04', '不匹配创建被终止(409)', r3.status === 409 && r3.json?.mismatch, `status=${r3.status}`);

  // 4. 分类接口可读（普通用户）
  const r4 = await request('GET', '/api/categories', cookie);
  check('W05', '分类接口可读', r4.status === 200 && Array.isArray(r4.json?.categories));

  // 5. 报告生成（直接调用 python，验证形式必审章节）
  const { spawnSync } = require('child_process');
  const payload = {
    docTitle: 'TEST 第一次审核报告', caseNo: 'TEST', category: '通知书答复审核',
    jurisdiction: 'US', workflowBasis: '结合发文专利局法规',
    formChecklist: ['通知书编号/发文日/法条引用齐备', '答复期限与费用'],
    formConclusions: [{ item: '通知书编号/发文日/法条引用齐备', status: '已核查', detail: 'OK' }],
    jurisdictionInfo: { label: '美国 USPTO', authority: '35 U.S.C.', statutes: [{ code: '35 U.S.C. §103', topic: '显而易见性' }] },
    issues: [{ ruleId: 'X', severity: '高', source: '主审', status: '确认', description: '形式问题测试', checkType: '形式问题' }],
  };
  const tmp = path.join(DATA, '..', 'uploads', '.parse-tmp');
  fs.mkdirSync(tmp, { recursive: true });
  const pf = path.join(tmp, 'wf-test-payload.json');
  const of = path.join(tmp, 'wf-test-report.docx');
  fs.writeFileSync(pf, JSON.stringify(payload), 'utf8');
  const py = spawnSync('python', [path.join(__dirname, '..', 'app', 'make_review_docx.py'), pf, of], { encoding: 'utf8' });
  const ok = py.status === 0 && fs.existsSync(of);
  check('W06', '报告生成成功', ok, py.stderr?.slice(0, 120));
  try { fs.unlinkSync(pf); } catch (_) {}
  try { fs.unlinkSync(of); } catch (_) {}

  const failed = results.filter(r => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})();
