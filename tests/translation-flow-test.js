'use strict';
// 翻译审核全流程回归：案号HP/目标语种文档编号归入母案号、大写、子领域语义选择、匹配不误判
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
  const now = Date.now();
  const activeIds = new Set(users.filter(u => u.status === 'active' && !u.mustChangePassword).map(u => u.id));
  const sess = sessions.find(s => activeIds.has(s.userId) && s.expiresAt > now);
  const secret = fs.readFileSync(path.join(DATA, '.session-secret'), 'utf8').trim();
  const cookie = sess ? `swsid=${sess.token}.${crypto.createHmac('sha256', secret).update(sess.token).digest('hex')}` : '';

  const bilingual = `HP202600702US
权利要求书
1. A biodegradable sustained-release material comprising poly(lactic-co-glycolic acid), wherein the molar ratio of lactic acid to glycolic acid is about 50:50 to 75:25.
说明书
技术领域：本发明涉及药物缓释材料技术领域。
TECHNICAL FIELD: The present invention relates to drug sustained-release materials.
背景技术：现有缓释材料存在释放速率不稳定的问题。
译文：一种包含聚(乳酸-共-乙醇酸)共聚物的可生物降解缓释材料。
摘要 Abstract：本发明公开了一种可降解缓释凝胶组合物，可用于药物缓释。`;

  // 1. 解析：目标语种文档编号 HP202600702US 归入母案号 HP202600702，大写，子领域语义选择
  const p = await request('POST', '/api/parse', cookie, {
    files: [makeDataUrl(bilingual, 'hp202600702us_译文.txt')],
  }, 60000);
  const pf = p.json?.fields || {};
  const pd = p.json?.detected || {};
  check('T01', '解析成功且目标语种文档编号归入母案号', p.status === 200 && pf.caseNo === 'HP202600702',
    `caseNo=${pf.caseNo} targetDocNo=${pf.targetDocNo} region=${pd.region}`);
  check('T02', '目标语种文档编号与地区识别', pd.targetDocNo === 'HP202600702US' && pd.region === 'US',
    `targetDocNo=${pd.targetDocNo} region=${pd.region}`);
  check('T03', '案号忽略大小写统一大写', pf.caseNo === pf.caseNo.toUpperCase(), pf.caseNo);
  check('T04', '子领域语义自动选择并给出依据', !!pf.subDomain && pd.subDomainSource.includes('语义解读') && pd.semanticSubDomain === pf.subDomain,
    `subDomain=${pf.subDomain} source=${pd.subDomainSource} semantic=${pd.semanticSubDomain} glossary=${pd.glossarySubDomain}`);

  // 2. 匹配度核查：双语译文选翻译审核，不误判
  const m = await request('POST', '/api/intake/check', cookie, {
    category: '翻译审核',
    fields: { sourceLang: '中文', targetLang: '英文', subDomain: pf.subDomain },
    files: [makeDataUrl(bilingual, 'hp202600702us_译文.txt')],
  });
  check('T05', '翻译审核资料不被误判为申请文件审核', m.status === 200 && m.json?.matched === true,
    `matched=${m.json?.matched} detected=${m.json?.detectedCategory} hint=${m.json?.translationHint}`);

  // 3. 创建翻译审核任务（含确认的子领域与小写案号输入，验证大写存入）
  const created = await request('POST', '/api/cases', cookie, {
    category: '翻译审核',
    fields: { caseNo: 'hp202600702', applicant: '测试申请人', agent: 'test1', title: '可降解缓释凝胶组合物', sourceLang: '中文', targetLang: '英文', subDomain: pf.subDomain },
    files: [makeDataUrl(bilingual, 'hp202600702us_译文.txt')],
    analysisModel: 'qwen3:14b',
  });
  const caseNo = created.json?.case?.caseNo;
  const taskId = created.json?.task?.id;
  check('T06', '翻译审核任务创建成功且案号大写存入', created.status === 200 && caseNo === 'HP202600702',
    `status=${created.status} caseNo=${caseNo} subDomain=${created.json?.case?.fields?.subDomain}`);

  // 4. 等待自动校验产出（验证流程不中断）
  let finished = null;
  const deadline = Date.now() + 12 * 60 * 1000;
  while (Date.now() < deadline) {
    const t = await request('GET', `/api/tasks/${taskId}`, cookie);
    const st = t.json?.task || {};
    if (st.autoStatus === 'completed' || st.autoStatus === 'failed' || st.status === 'completed') { finished = st; break; }
    if (st.autoStatus === 'waiting_manual' || (st.reviewOutputs || []).length) { finished = st; break; }
    await new Promise(r => setTimeout(r, 5000));
  }
  check('T07', '翻译审核自动校验跑通并产出报告', !!finished && (finished.reviewOutputs || []).length > 0,
    finished ? `autoStatus=${finished.autoStatus} outputs=${(finished.reviewOutputs || []).length} domain=${finished.autoReview?.domain || ''}` : '未完成');

  const pass = results.filter(r => r.pass).length;
  console.log(`\nSUMMARY ${pass}/${results.length} passed`);
  fs.writeFileSync(path.join(__dirname, 'results', 'translation-flow-test.json'), JSON.stringify(results, null, 2), 'utf8');
  process.exit(pass === results.length ? 0 : 1);
})();
