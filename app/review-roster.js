'use strict';

// 复核人队列：固定优先顺序 + 涉外代理一处/二处其他人员 + 朱正强
const PRIORITY = ['qinjie', 'chenggang', 'zhaojiajun', 'gaozidan'];
const FINAL = ['zhuzhengqiang'];
const OFFICES = ['涉外代理一处', '涉外代理二处'];

function orderedReviewers(users) {
  const active = (users || []).filter((u) => u && u.status === 'active');
  const byName = (name) => active.find((u) => String(u.username || '').toLowerCase() === String(name).toLowerCase());
  const seen = new Set();
  const out = [];
  const push = (u, group) => {
    if (!u || seen.has(u.id)) return;
    seen.add(u.id);
    out.push({
      id: u.id,
      username: u.username,
      name: u.name,
      title: u.title || '',
      departments: u.departments || [],
      role: u.role,
      group,
    });
  };
  for (const key of PRIORITY) push(byName(key), '优先复核人');
  // 代理一处 → 代理二处，按用户名单原有次序
  for (const office of OFFICES) {
    for (const u of active.filter((x) => (x.departments || []).includes(office))) {
      push(u, office);
    }
  }
  for (const key of FINAL) push(byName(key), '超级管理员');
  return out;
}

module.exports = { orderedReviewers, PRIORITY, FINAL, OFFICES };
