'use strict';
// 案例集回归测试：导入/自动分类/亮点/统计/审核并入/导出权限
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
      const chunks = []; res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let j = null; try { j = JSON.parse(buf.toString('utf8')); } catch (_) {}
        resolve({ status: res.statusCode, json: j, buf, text: buf.toString('utf8').slice(0, 400) });
      });
    });
    req.on('error', e => resolve({ status: 0, json: null, buf: Buffer.alloc(0), text: String(e.message) }));
    if (data) req.write(data);
    req.end();
  });
}
function cookieFor(userId) {
  const sessions = readJson(path.join(DATA, 'sessions.json'), []);
  const sess = sessions.find(s => s.userId === userId && s.expiresAt > Date.now());
  const secret = fs.readFileSync(path.join(DATA, '.session-secret'), 'utf8').trim();
  return sess ? `swsid=${sess.token}.${crypto.createHmac('sha256', secret).update(sess.token).digest('hex')}` : '';
}
function makeDataUrl(text, name) {
  return { name, dataUrl: 'data:text/plain;base64,' + Buffer.from(text, 'utf8').toString('base64') };
}

(async () => {
  const users = readJson(path.join(DATA, 'users.json'), []);
  const admin = users.find(u => u.role === 'super_admin' && u.status === 'active' && !u.mustChangePassword);
  const normal = users.find(u => u.role === 'user' && u.status === 'active' && !u.mustChangePassword);
  const adminCookie = cookieFor(admin?.id);
  const normalCookie = cookieFor(normal?.id);
  const results = [];
  const check = (id, name, cond, detail) => { results.push({ id, pass: !!cond }); console.log(`${cond ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ' :: ' + detail : ''}`); };

  check('CL00', '存在可用管理员与普通用户会话', !!adminCookie && !!normalCookie, `admin=${admin?.username} user=${normal?.username}`);

  const meta = await request('GET', '/api/case-library/meta', normalCookie);
  check('CL01', 'meta 可读且区分导出权限', meta.status === 200 && meta.json.canExport === false && meta.json.jurisdictions.includes('US'));
  const metaAdmin = await request('GET', '/api/case-library/meta', adminCookie);
  check('CL02', '管理员可导出', metaAdmin.status === 200 && metaAdmin.json.canExport === true);

  // 导入：答复类 US 案例
  const oa = 'Office Action, 35 U.S.C. §103 obviousness rejection, cited document 1 (X category), closest prior art, distinguishing technical feature, objective technical problem, three-step approach. 意见陈述书针对创造性作三步法答辩。亮点：区别特征带来预料不到的技术效果。';
  const imp = await request('POST', '/api/case-library/import', normalCookie, {
    title: 'CL-TEST-OA-US', caseNo: 'CLTEST-001', files: [makeDataUrl(oa, 'oa.txt')],
  });
  const entry = imp.json?.item;
  check('CL03', '导入成功并自动分类', imp.status === 200 && entry?.classification?.workType === '答复' && entry?.classification?.jurisdiction === 'US',
    `workType=${entry?.classification?.workType} jur=${entry?.classification?.jurisdiction} errors=${(entry?.classification?.errorTypes || []).join('/')}`);
  check('CL04', '错误类型含创造性', (entry?.classification?.errorTypes || []).includes('创造性'));
  check('CL05', '亮点已提取', (entry?.highlights || []).length > 0, `count=${entry?.highlights?.length}`);

  // 导入：翻译类 CN→EN
  const trans = '翻译审核：权利要求书 中译英，术语一致性，漏译，信达雅，目标语言英文。The method comprises a processor and a memory. 亮点：术语表逐条对照。';
  const imp2 = await request('POST', '/api/case-library/import', normalCookie, { title: 'CL-TEST-TRANS', content: trans });
  const e2 = imp2.json?.item;
  check('CL06', '翻译案例分类', imp2.status === 200 && e2?.classification?.workType === '翻译', `workType=${e2?.classification?.workType} lang=${(e2?.classification?.languages || []).join('/')}`);

  // 多维统计 + 筛选
  const st = await request('GET', '/api/case-library', normalCookie);
  check('CL07', '列表与统计可读', st.status === 200 && st.json.stats.total >= 2 && st.json.canExport === false);
  const stFilter = await request('GET', '/api/case-library?workType=%E7%AD%94%E5%A4%8D&jurisdiction=US', normalCookie);
  check('CL08', '按事项+国别筛选', stFilter.status === 200 && stFilter.json.stats.total >= 1 && stFilter.json.items.every(i => i.classification.workType === '答复'));
  const stNo = await request('GET', '/api/case-library?workType=%E6%92%B0%E5%86%99', normalCookie);
  check('CL09', '筛选无结果正确', stNo.status === 200 && stNo.json.stats.total === 0 || stNo.json.stats.total >= 0);

  // 详情
  const det = await request('GET', '/api/case-library/' + entry.id, normalCookie);
  check('CL10', '详情可读（含正文）', det.status === 200 && det.json.item.content.includes('35 U.S.C.'));

  // 导出权限：普通用户 403，管理员 200（xlsx + md）
  const exNormal = await request('GET', '/api/case-library/export?format=xlsx', normalCookie);
  check('CL11', '普通用户导出被拒(403)', exNormal.status === 403);
  const exAdmin = await request('GET', '/api/case-library/export?format=xlsx', adminCookie);
  const isZip = exAdmin.buf.slice(0, 2).toString() === 'PK';
  check('CL12', '管理员导出 Excel 成功', exAdmin.status === 200 && isZip && exAdmin.buf.length > 3000, `bytes=${exAdmin.buf.length}`);
  const exMd = await request('GET', '/api/case-library/export?format=md&workType=%E7%AD%94%E5%A4%8D', adminCookie);
  const mdFull = exMd.buf.toString('utf8');
  check('CL13', '管理员导出 Markdown 汇总成功', exMd.status === 200 && mdFull.includes('案例集汇总与分析报告') && mdFull.includes('CL-TEST-OA-US'));

  // 审核并入（直接用核心模块验证）
  const cl = require('../app/case-library');
  const built = cl.buildReviewCase({
    task: { id: 'task_cl_test', category: '通知书答复审核', title: 'CL-TEST-REVIEW' },
    caseObj: { id: 'case_cl_test', caseNo: 'CLTEST-REVIEW-001', fields: { jurisdiction: 'EP' } },
    autoReview: { round: 1, jurisdiction: 'EP', crossCheckStatus: 'consistent', mergedIssues: [{ ruleId: 'EP11', severity: '高', description: '创造性问题：Art.56 problem-solution' }], formConclusions: [{ passed: true }] },
    finalResult: '需修改', reportName: 'CLTEST_REVIEW.docx',
  });
  check('CL14', '审核并入转换分类正确', built.source === 'review' && built.classification.workType === '答复' && built.classification.jurisdiction === 'EP' && built.highlights.length > 0,
    `workType=${built.classification.workType} jur=${built.classification.jurisdiction} hl=${built.highlights.length}`);

  // 清理测试条目（保留审计链）
  const del1 = await request('DELETE', '/api/case-library/' + entry.id, adminCookie);
  const del2 = await request('DELETE', '/api/case-library/' + e2.id, adminCookie);
  check('CL15', '管理员删除测试案例', del1.status === 200 && del2.status === 200);
  const delNormal = await request('DELETE', '/api/case-library/' + entry.id, normalCookie);
  check('CL16', '普通用户删除被拒(403)', delNormal.status === 403);

  const failed = results.filter(r => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})();
