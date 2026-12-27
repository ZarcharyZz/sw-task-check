'use strict';
// 快速形式审查 + 发版缓冲机制回归
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const BASE = process.env.SW_BASE || 'http://127.0.0.1:8088';
function readJson(p, f) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return f; } }
function request(method, urlPath, cookie, body) {
  return new Promise((resolve) => {
    const u = new URL(urlPath, BASE);
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ method, hostname: u.hostname, port: u.port, path: u.pathname + u.search,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, (res) => {
      const chunks = []; res.on('data', c => chunks.push(c));
      res.on('end', () => {
        let j = null; try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) {}
        resolve({ status: res.statusCode, json: j, text: Buffer.concat(chunks).toString('utf8').slice(0, 400) });
      });
    });
    req.on('error', e => resolve({ status: 0, json: null, text: String(e.message) }));
    if (data) req.write(data);
    req.end();
  });
}
function makeDataUrl(text, name) {
  return { name, dataUrl: 'data:text/plain;base64,' + Buffer.from(text, 'utf8').toString('base64') };
}

const results = [];
const check = (id, name, cond, detail) => {
  results.push({ id, pass: !!cond, name, detail });
  console.log(`${cond ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ' :: ' + detail : ''}`);
};

(async () => {
  const users = readJson(path.join(DATA, 'users.json'), []);
  const sessions = readJson(path.join(DATA, 'sessions.json'), []);
  const activeIds = new Set(users.filter(u => u.status === 'active' && !u.mustChangePassword).map(u => u.id));
  const sess = sessions.find(s => activeIds.has(s.userId) && s.expiresAt > Date.now());
  const secret = fs.readFileSync(path.join(DATA, '.session-secret'), 'utf8').trim();
  const cookie = sess ? `swsid=${sess.token}.${crypto.createHmac('sha256', secret).update(sess.token).digest('hex')}` : '';
  const zhu = users.find(u => u.username === 'zhuzhengqiang');
  const zhuSess = sessions.find(s => s.userId === zhu?.id && s.expiresAt > Date.now());
  const zhuCookie = zhuSess ? `swsid=${zhuSess.token}.${crypto.createHmac('sha256', secret).update(zhuSess.token).digest('hex')}` : cookie;

  // 1. 快速解析：秒级、不用模型、返回形式审查
  let text = 'HP202600702US\n权利要求书\n1. A biodegradable sustained-release material.\n技术领域：本发明涉及药物缓释材料。';
  for (let i = 0; i < 600; i++) text += `\n第${i}段：包含聚乳酸共聚物的可生物降解缓释材料及其制备方法。`;
  const t0 = Date.now();
  const p = await request('POST', '/api/parse', cookie, {
    category: '翻译审核',
    files: [makeDataUrl(text, 'hp202600702us_译文.txt'), makeDataUrl('附图说明', 'fig.png')],
  });
  const wall = Date.now() - t0;
  check('FP01', '解析秒级返回（<10秒）', wall < 10000, `wall=${wall}ms`);
  check('FP02', '解析不调用大模型', p.json?.usedModel === false, `usedModel=${p.json?.usedModel}`);
  check('FP03', '返回文件形式审查结论', p.json?.formAudit && Array.isArray(p.json.formAudit.files) && p.json.formAudit.files.length === 2,
    `files=${p.json?.formAudit?.files?.length} issues=${JSON.stringify(p.json?.formAudit?.issues)}`);
  check('FP04', '案号大写归入母案号', p.json?.fields?.caseNo === 'HP202600702', p.json?.fields?.caseNo);
  check('FP05', '识别图片需 OCR 提示', (p.json?.formAudit?.issues || []).some(x => x.includes('OCR')), (p.json?.formAudit?.issues || []).join('；'));

  // 2. 前端进行中弹框
  const app = fs.readFileSync(path.join(ROOT, 'app', 'public', 'app.js'), 'utf8');
  check('FP06', '点击解析弹出进行中提示框', app.includes("openModal('正在解析文件'") && app.includes('closable: false'));
  check('FP07', '进行中弹框带转圈动画与形式审查结论', app.includes('parse-progress-box') && app.includes('form-audit'));

  // 3. 发版缓冲
  const r0 = await request('GET', '/api/admin/releases', zhuCookie);
  check('FR01', '朱正强可查看发版清单与版本说明', r0.status === 200 && r0.json?.currentVersion === 'V3.7' && (r0.json?.history || []).length >= 3,
    `current=${r0.json?.currentVersion} history=${r0.json?.history?.length}`);
  const normal = users.find(u => u.role === 'user' && u.status === 'active' && !u.mustChangePassword);
  const normalSess = sessions.find(s => s.userId === normal?.id && s.expiresAt > Date.now());
  const normalCookie = normalSess ? `swsid=${normalSess.token}.${crypto.createHmac('sha256', secret).update(normalSess.token).digest('hex')}` : '';
  const nonZhu = await request('GET', '/api/admin/releases', normalCookie);
  check('FR02', '普通用户无权访问发版接口', nonZhu.status === 403, String(nonZhu.status));

  const st = await request('POST', '/api/admin/releases/stage', zhuCookie, {
    version: 'V3.8', title: '测试暂存版本', changes: ['调整A', '调整B'], fixes: ['修复X'], source: 'workbuddy',
  });
  check('FR03', '暂存待上线版本（不影响当前版本）', st.status === 200 && st.json?.pending?.version === 'V3.8' && st.json?.summary?.currentVersion === 'V3.7',
    `pending=${st.json?.pending?.version} current=${st.json?.summary?.currentVersion}`);

  // 触发真实近期解析活动，使缓冲闸门不放行，验证缓冲（不影响在途任务）
  await request('POST', '/api/parse', cookie, { category: '翻译审核', files: [makeDataUrl('HP202600702 说明书', 'probe.txt')] });
  const act1 = await request('POST', '/api/admin/releases/activate', zhuCookie, {});
  check('FR04', '在途/近期解析活动存在时启用缓冲而非立即上线', act1.json?.buffered === true && act1.json?.activated === false && act1.json?.preflight?.safe === false,
    `buffered=${act1.json?.buffered} blockers=${JSON.stringify(act1.json?.preflight?.blockers)}`);

  // 超管强制上线（忽略缓冲）
  const act2 = await request('POST', '/api/admin/releases/activate', zhuCookie, { force: true });
  check('FR05', '超管可手动上线并切换版本', act2.json?.activated === true && act2.json?.version === 'V3.8',
    `activated=${act2.json?.activated} version=${act2.json?.version}`);

  // 回滚版本说明到 V3.7，保持系统当前版本一致
  const rm = require('../app/release-manager');
  const db = rm.load();
  db.currentVersion = 'V3.7';
  db.history = db.history.filter(x => x.version !== 'V3.8');
  db.pending = null;
  db.pendingActivation = false;
  rm.persist(db);
  rm.syncAppVersion('V3.7');
  const rAfter = await request('GET', '/api/admin/releases', zhuCookie);
  check('FR06', '上线后版本历史含主要调整与问题解决', (rAfter.json?.history || []).every(h => Array.isArray(h.changes) && Array.isArray(h.fixes)),
    `history=${rAfter.json?.history?.length}`);

  const pass = results.filter(r => r.pass).length;
  console.log(`\nSUMMARY ${pass}/${results.length} passed`);
  fs.mkdirSync(path.join(__dirname, 'results'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, 'results', 'fast-parse-release-test.json'), JSON.stringify(results, null, 2), 'utf8');
  process.exit(pass === results.length ? 0 : 1);
})();
