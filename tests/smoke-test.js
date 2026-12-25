'use strict';
// Round-3 style automated smoke test. Uses an existing valid session cookie from local data (never prints it).
const fs = require('fs');
const path = require('path');
const http = require('http');

const DATA = path.join(__dirname, '..', 'data');
const OUT = path.join(__dirname, 'results');
const BASE = process.env.SW_BASE || 'http://127.0.0.1:8088';

function readJson(p, fallback) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return fallback; } }
function request(method, urlPath, cookie, body) {
  return new Promise((resolve) => {
    const u = new URL(urlPath, BASE);
    const data = body ? JSON.stringify(body) : null;
    const started = Date.now();
    const req = http.request({ method, hostname: u.hostname, port: u.port, path: u.pathname + u.search,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, (res) => {
      let text = ''; res.on('data', c => text += c);
      res.on('end', () => resolve({ status: res.statusCode, ms: Date.now() - started, body: text.slice(0, 300) }));
    });
    req.on('error', (e) => resolve({ status: 0, ms: Date.now() - started, body: String(e.message) }));
    if (data) req.write(data);
    req.end();
  });
}

(async () => {
  const users = readJson(path.join(DATA, 'users.json'), []);
  const sessions = readJson(path.join(DATA, 'sessions.json'), []);
  const now = Date.now();
  const activeIds = new Set(users.filter(u => u.status === 'active' && !u.mustChangePassword).map(u => u.id));
  const sess = sessions.find(s => activeIds.has(s.userId) && s.expiresAt > now);
  const user = sess ? users.find(u => u.id === sess.userId) : null;
  let cookie = '';
  try {
    const crypto = require('crypto');
    const secret = fs.readFileSync(path.join(DATA, '.session-secret'), 'utf8').trim();
    if (sess) cookie = `swsid=${sess.token}.${crypto.createHmac('sha256', secret).update(sess.token).digest('hex')}`;
  } catch (e) { console.log('session secret unavailable:', e.message); }
  const results = [];
  const t = async (id, name, method, p, expected, body, noCookie) => {
    const r = await request(method, p, noCookie ? '' : cookie, body);
    const pass = Array.isArray(expected) ? expected.includes(r.status) : r.status === expected;
    results.push({ id, name, method, path: p, expected, status: r.status, ms: r.ms, pass });
    console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${name} -> ${r.status} (${r.ms}ms)`);
  };

  await t('T01', '首页可打开', 'GET', '/', 200);
  await t('T02', '静态样式', 'GET', '/style.css', 200);
  await t('T03', '未登录拦截', 'GET', '/api/me', 401, null, true);
  await t('T04', '错误密码不崩溃', 'POST', '/api/login', 401, { username: 'nonexistent_user_xyz', password: 'wrong' });
  await t('T05', '已登录用户识别', 'GET', '/api/me', 200);
  await t('T06', '仪表盘', 'GET', '/api/dashboard', [200, 403]);
  await t('T07', '我的案件', 'GET', '/api/cases?mine=true', [200, 403]);
  await t('T08', '任务列表', 'GET', '/api/tasks', [200, 403]);
  await t('T09', '通知列表', 'GET', '/api/notifications', [200, 403]);
  await t('T10', '不存在路由', 'GET', '/api/no-such-route', [404, 401]);

  fs.mkdirSync(OUT, { recursive: true });
  const failed = results.filter(r => !r.pass);
  const report = { at: new Date().toISOString(), base: BASE, testedAs: user ? { id: user.id, name: user.name, role: user.role } : null,
    sessionAvailable: !!cookie, total: results.length, passed: results.length - failed.length, failed: failed.length, results };
  const file = path.join(OUT, `smoke-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, JSON.stringify(report, null, 2));
  console.log(`\n${report.passed}/${report.total} passed. Report: ${file}`);
  process.exit(failed.length ? 1 : 0);
})();
