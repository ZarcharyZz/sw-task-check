'use strict';
// 翻译审核：源/目标分框上传 + 解析后语种识别与一致性校验
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const langDetect = require('../app/language-detect');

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
  // 1. 语种识别单元
  const samples = [
    ['中文', '一种可生物降解的缓释材料，包含聚乳酸共聚物，用于药物缓释领域。本发明公开了一种制备方法，包括以下步骤。'],
    ['英文', '1. A biodegradable sustained-release material comprising poly(lactic-co-glycolic acid), wherein the composition is administered to a patient.'],
    ['日文', '本发明は、生分解性徐放性材料に関する。ポリ乳酸を含む組成物であって、患者に投与される。'],
    ['德文', 'Vorrichtung zur Herstellung einer Zusammensetzung, dadurch gekennzeichnet, dass das Verfahren mit einem Polymer durchgeführt wird.'],
    ['法文', 'Procédé de préparation d une composition comprenant un polymère biodégradable, selon la revendication 1.'],
    ['韩文', '본 발명은 생분해성 서방성 물질에 관한 것으로, 약물 전달을 위한 조성물을 제공한다.'],
  ];
  for (const [exp, txt] of samples) {
    const r = langDetect.detectLanguage(txt);
    check('SL-' + exp, `语种识别 ${exp}`, r.lang === exp, `got=${r.lang} script=${r.script}`);
  }
  const sum = langDetect.summarizeLanguages([
    { lang: '中文', confidence: 'high' }, { lang: '中文', confidence: 'high' }, { lang: '英文', confidence: 'low' },
  ]);
  check('SL-SUM', '文件组语种多数汇总', sum.lang === '中文', sum.lang);

  // 2. 前端拆分上传结构
  const html = fs.readFileSync(path.join(ROOT, 'app', 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'app', 'public', 'app.js'), 'utf8');
  check('SL-UI1', '通用上传区已包裹以便翻译审核隐藏', html.includes('id="commonUploadArea"'));
  check('SL-UI2', '源语种/目标语种各自上传框模板存在', app.includes("splitUploadHtml('source', '源语种')") && app.includes("splitUploadHtml('target', '目标语种')"));
  check('SL-UI3', '解析后语种一致性校验已接入', app.includes('checkSplitLanguageMismatch(detected)') && app.includes('langMismatchDialog'));
  check('SL-UI4', '语种不一致提供更换语种与重新上传选项', app.includes('更换语种为') && app.includes('重新上传正确语种文件'));

  // 3. 后端解析返回逐文件语种
  const users = readJson(path.join(DATA, 'users.json'), []);
  const sessions = readJson(path.join(DATA, 'sessions.json'), []);
  const now = Date.now();
  const activeIds = new Set(users.filter(u => u.status === 'active' && !u.mustChangePassword).map(u => u.id));
  const sess = sessions.find(s => activeIds.has(s.userId) && s.expiresAt > now);
  const secret = fs.readFileSync(path.join(DATA, '.session-secret'), 'utf8').trim();
  const cookie = sess ? `swsid=${sess.token}.${crypto.createHmac('sha256', secret).update(sess.token).digest('hex')}` : '';

  const p = await request('POST', '/api/parse', cookie, {
    files: [
      makeDataUrl(samples[0][1], 'src_cn.txt'),
      makeDataUrl(samples[1][1], 'tgt_en.txt'),
    ],
  });
  const fl = p.json?.detected?.fileLanguages || [];
  check('SL-API1', '解析返回逐文件语种含索引', p.status === 200 && fl.length === 2 && fl[0].index === 0 && fl[1].index === 1,
    JSON.stringify(fl.map(x => `${x.index}:${x.name}=${x.lang}`)));
  check('SL-API2', '源文件识别中文、目标文件识别英文', fl[0]?.lang === '中文' && fl[1]?.lang === '英文',
    JSON.stringify(fl.map(x => x.lang)));

  const pass = results.filter(r => r.pass).length;
  console.log(`\nSUMMARY ${pass}/${results.length} passed`);
  fs.mkdirSync(path.join(__dirname, 'results'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, 'results', 'split-lang-test.json'), JSON.stringify(results, null, 2), 'utf8');
  process.exit(pass === results.length ? 0 : 1);
})();
