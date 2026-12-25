'use strict';

// 独立校验工具：不依赖服务器进程，直接校验 append-only 日志链与锚点。
// 用法：node D:\sw-task-check\scripts\verify-audit.js

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.dirname(__dirname);
const KEY_FILE = path.join(ROOT, 'data', '.audit-hmac-key');
const CHAIN_FILE = path.join(ROOT, 'logs', 'audit-chain.jsonl');
const ANCHOR_FILE = path.join(ROOT, 'logs', 'audit-anchors.jsonl');
const GENESIS = '0'.repeat(64);

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function main() {
  if (!fs.existsSync(KEY_FILE)) throw new Error('缺少 HMAC 密钥文件');
  const key = Buffer.from(fs.readFileSync(KEY_FILE, 'utf8').trim(), 'hex');
  const mac = (prefix, core) => crypto.createHmac('sha256', key).update(`${prefix}\n${stableStringify(core)}`).digest('hex');
  const readLines = (file) => fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
    : [];

  const lines = readLines(CHAIN_FILE);
  let prev = GENESIS;
  let expectedSeq = 1;
  const records = [];
  for (let i = 0; i < lines.length; i++) {
    let rec;
    try { rec = JSON.parse(lines[i]); } catch (_) { return fail(i + 1, '日志记录 JSON 解析失败', i); }
    const { prev: storedPrev, hash: storedHash, ...core } = rec;
    if (storedPrev !== prev || core.seq !== expectedSeq) return fail(i + 1, '序号或前序哈希不一致', i);
    if (mac('record', core) !== storedHash) return fail(i + 1, '哈希校验失败，记录可能被修改', i);
    records.push(rec);
    prev = storedHash;
    expectedSeq += 1;
  }

  const anchors = readLines(ANCHOR_FILE);
  const bySeq = new Map(records.map((r) => [r.seq, r]));
  for (let i = 0; i < anchors.length; i++) {
    let a;
    try { a = JSON.parse(anchors[i]); } catch (_) { return fail(i + 1, '锚点 JSON 解析失败', records.length); }
    const core = { seq: a.seq, at: a.at, hash: a.hash };
    if (mac('anchor', core) !== a.mac) return fail(i + 1, '锚点校验失败', records.length);
    const rec = bySeq.get(a.seq);
    if (!rec || rec.hash !== a.hash) return fail(a.seq, '日志链与锚点不一致', records.length);
  }

  console.log(JSON.stringify({
    ok: true,
    count: records.length,
    anchors: anchors.length,
    lastSeq: expectedSeq - 1,
    lastHash: prev,
  }, null, 2));
  return 0;
}

function fail(brokenAt, reason, count) {
  console.error(JSON.stringify({ ok: false, brokenAt, reason, count }, null, 2));
  return 1;
}

process.exitCode = main();
