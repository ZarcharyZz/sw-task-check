'use strict';

// External status notification adapter (Node built-ins only; no npm deps).
// Channels: DingTalk group robot webhook (optional HMAC-SHA256 signature) and SMTP email.
// IMPORTANT: the caller decides the payload. Only status metadata (case no / result / path)
// is sent externally — never the document body. See buildStatusLines().

const crypto = require('crypto');
const net = require('net');
const tls = require('tls');

const DEFAULT_TIMEOUT = 15000;

function b64hmac(secret, message) {
  return crypto.createHmac('sha256', secret).update(message).digest('base64');
}

function buildStatusLines(payload) {
  const lines = [];
  if (payload.caseNo) lines.push(`案号：${payload.caseNo}`);
  if (payload.title) lines.push(`事项：${payload.title}`);
  if (payload.category) lines.push(`类别：${payload.category}`);
  if (payload.status) lines.push(`状态：${payload.status}`);
  if (payload.result) lines.push(`结论：${payload.result}`);
  if (payload.submitter) lines.push(`提交人：${payload.submitter}`);
  if (payload.detail) lines.push(`说明：${String(payload.detail).slice(0, 300)}`);
  if (payload.resultPath) lines.push(`结果文件：${payload.resultPath}`);
  lines.push(`时间：${new Date().toISOString()}`);
  return lines;
}

function formatText(title, payload) {
  return [`【${title}】`, ...buildStatusLines(payload)].join('\n');
}

// ---- DingTalk custom robot webhook ----
async function sendDingtalk(webhook, secret, title, payload, log) {
  if (!webhook) throw new Error('钉钉 webhook 未配置');
  let url = webhook;
  if (secret) {
    const ts = String(Date.now());
    const sign = encodeURIComponent(b64hmac(secret, `${ts}\n${secret}`));
    url += (url.includes('?') ? '&' : '?') + `timestamp=${ts}&sign=${sign}`;
  }
  const text = formatText(title, payload);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), DEFAULT_TIMEOUT);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ msgtype: 'text', text: { content: text.slice(0, 4000) } }),
      signal: ctrl.signal,
    });
    const raw = await res.text();
    let data = {};
    try { data = JSON.parse(raw); } catch (_) { /* keep raw */ }
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${raw.slice(0, 200)}`);
    if (data.errcode !== undefined && data.errcode !== 0) {
      throw new Error(`钉钉返回 errcode=${data.errcode}: ${data.errmsg || ''}`);
    }
    return { ok: true, channel: 'dingtalk' };
  } finally {
    clearTimeout(timer);
  }
}

// ---- Minimal SMTP client (STARTTLS / implicit TLS, AUTH LOGIN or PLAIN) ----
function createSmtpSession(socket, timeout) {
  let buf = '';
  const waiters = [];
  const onData = (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\r\n')) >= 0 && waiters.length) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const w = waiters[0];
      w.lines.push(line);
      const code = parseInt(line.slice(0, 3), 10);
      const more = line[3] === '-';
      if (!more) {
        waiters.shift();
        clearTimeout(w.timer);
        w.resolve({ code, lines: w.lines });
      }
    }
  };
  socket.on('data', onData);
  socket.on('error', (err) => {
    while (waiters.length) { const w = waiters.shift(); clearTimeout(w.timer); w.reject(err); }
  });
  function read(expected, label = 'SMTP') {
    return new Promise((resolve, reject) => {
      const w = { lines: [], resolve, reject, timer: null };
      waiters.push(w);
      w.timer = setTimeout(() => {
        const i = waiters.indexOf(w);
        if (i >= 0) waiters.splice(i, 1);
        reject(new Error(`${label} 响应超时`));
      }, timeout);
    });
  }
  function command(cmd, expected, label) {
    const p = read(expected, label);
    socket.write(cmd + '\r\n');
    return p;
  }
  function detach() { socket.removeListener('data', onData); }
  return { read, command, detach, socket };
}

function assertCode(reply, expected, label) {
  if (!expected.includes(reply.code)) {
    throw new Error(`${label} 返回 ${reply.code}: ${(reply.lines[0] || '').slice(0, 160)}`);
  }
}

function wrapBase64(text) {
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  return b64.match(/.{1,76}/g).join('\r\n');
}

async function sendEmail(cfg, pass, title, payload, log) {
  const host = cfg.host;
  const port = Number(cfg.port || 465);
  const secure = cfg.secure === true || port === 465;
  const user = cfg.user || '';
  const from = cfg.from || user;
  const to = (Array.isArray(cfg.to) ? cfg.to : [cfg.to]).filter(Boolean);
  if (!host || !to.length) throw new Error('SMTP host 或收件人未配置');

  const timeout = Number(cfg.timeout || DEFAULT_TIMEOUT);
  const plainText = formatText(title, payload);
  const subject = `=?UTF-8?B?${Buffer.from(String(title)).toString('base64')}?=`;
  const headers = [
    `From: ${from}`,
    `To: ${to.join(', ')}`,
    `Subject: ${subject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    'Date: ' + new Date().toUTCString(),
    '', '',
  ].join('\r\n');
  const message = headers + wrapBase64(plainText) + '\r\n';

  let socket = secure
    ? tls.connect({ host, port, servername: host, rejectUnauthorized: cfg.rejectUnauthorized !== false })
    : net.connect({ host, port });
  await new Promise((resolve, reject) => {
    const ok = () => { cleanup(); resolve(); };
    const fail = (err) => { cleanup(); reject(err); };
    const cleanup = () => { socket.removeListener('connect', ok); socket.removeListener('secureConnect', ok); socket.removeListener('error', fail); };
    socket.setTimeout(timeout, () => fail(new Error('SMTP 连接超时')));
    socket.once(secure ? 'secureConnect' : 'connect', ok);
    socket.once('error', fail);
  });

  let session = createSmtpSession(socket, timeout);
  try {
    let reply = await session.read([220], 'SMTP greeting');
    assertCode(reply, [220], 'SMTP greeting');

    let ehlo = await session.command(`EHLO ${osHostname()}`, [250], 'EHLO');
    assertCode(ehlo, [250], 'EHLO');

    if (!secure && cfg.starttls !== false && ehlo.lines.some((l) => /STARTTLS/i.test(l))) {
      reply = await session.command('STARTTLS', [220], 'STARTTLS');
      assertCode(reply, [220], 'STARTTLS');
      session.detach();
      socket.removeAllListeners('data');
      const tlsSocket = tls.connect({ socket, servername: host, rejectUnauthorized: cfg.rejectUnauthorized !== false });
      await new Promise((resolve, reject) => {
        const ok2 = () => { cleanup2(); resolve(); };
        const fail2 = (e) => { cleanup2(); reject(e); };
        const cleanup2 = () => { tlsSocket.removeListener('secureConnect', ok2); tlsSocket.removeListener('error', fail2); };
        tlsSocket.once('secureConnect', ok2);
        tlsSocket.once('error', fail2);
      });
      socket = tlsSocket;
      session = createSmtpSession(socket, timeout);
      ehlo = await session.command(`EHLO ${osHostname()}`, [250], 'EHLO(STARTTLS)');
      assertCode(ehlo, [250], 'EHLO(STARTTLS)');
    }

    if (user) {
      const supportsLogin = ehlo.lines.some((l) => /AUTH[=\s].*LOGIN/i.test(l)) || !ehlo.lines.some((l) => /^250-AUTH/i.test(l));
      if (supportsLogin) {
        reply = await session.command('AUTH LOGIN', [334], 'AUTH LOGIN');
        assertCode(reply, [334], 'AUTH LOGIN');
        reply = await session.command(Buffer.from(user).toString('base64'), [334], 'AUTH user');
        assertCode(reply, [334], 'AUTH user');
        reply = await session.command(Buffer.from(String(pass || '')).toString('base64'), [235], 'AUTH pass');
        assertCode(reply, [235], 'AUTH pass');
      } else {
        reply = await session.command(`AUTH PLAIN ${Buffer.from(`\0${user}\0${pass || ''}`).toString('base64')}`, [235], 'AUTH PLAIN');
        assertCode(reply, [235], 'AUTH PLAIN');
      }
    }

    reply = await session.command(`MAIL FROM:<${from}>`, [250], 'MAIL FROM');
    assertCode(reply, [250], 'MAIL FROM');
    for (const rcpt of to) {
      reply = await session.command(`RCPT TO:<${rcpt}>`, [250, 251], 'RCPT TO');
      assertCode(reply, [250, 251], 'RCPT TO');
    }
    reply = await session.command('DATA', [354], 'DATA');
    assertCode(reply, [354], 'DATA');
    socket.write(message.endsWith('\r\n.\r\n') ? message : message + '.\r\n');
    reply = await session.read([250], 'DATA end');
    assertCode(reply, [250], 'DATA end');
    try { await session.command('QUIT', [221], 'QUIT'); } catch (_) { /* best effort */ }
    return { ok: true, channel: 'email' };
  } finally {
    session.detach();
    try { socket.destroy(); } catch (_) { /* ignore */ }
  }
}

function osHostname() {
  try { return require('os').hostname(); } catch (_) { return 'localhost'; }
}

// ---- Dispatcher ----
// settings.notification = {
//   enabled, channels:['dingtalk','email'], events:['received','completed','failed','rejected'],
//   includeResultPath, dingtalk:{enabled}, email:{enabled,host,port,secure,user,from,to,starttls,timeout}
// }
// secrets = { dingtalkWebhook, dingtalkSecret, smtpPass }
async function notify(settings, secrets, event, payload, log) {
  const cfg = settings.notification || {};
  const results = [];
  if (cfg.enabled === false) return { skipped: true, reason: '通知未启用', results };
  const events = Array.isArray(cfg.events) ? cfg.events : ['completed', 'failed', 'rejected'];
  if (!events.includes(event)) return { skipped: true, reason: `事件 ${event} 不在推送列表`, results };
  const channels = Array.isArray(cfg.channels) ? cfg.channels : [];
  const safePayload = Object.assign({}, payload);
  if (cfg.includeResultPath === false) delete safePayload.resultPath;
  const titleMap = {
    received: '任务已接收',
    completed: '审核完成',
    failed: '审核失败',
    rejected: '任务退回',
  };
  const title = titleMap[event] || '状态更新';

  for (const channel of channels) {
    try {
      if (channel === 'dingtalk' && (cfg.dingtalk || {}).enabled !== false) {
        results.push(await sendDingtalk(secrets.dingtalkWebhook, secrets.dingtalkSecret, title, safePayload, log));
      } else if (channel === 'email' && (cfg.email || {}).enabled !== false) {
        results.push(await sendEmail(cfg.email, secrets.smtpPass, title, safePayload, log));
      }
    } catch (err) {
      const msg = `外部通知失败 [${channel}]: ${err.message}`;
      if (log) log('WARN', msg);
      results.push({ ok: false, channel, error: err.message });
    }
  }
  return { ok: results.every((r) => r.ok), results };
}

module.exports = { notify, sendDingtalk, sendEmail, formatText, buildStatusLines, b64hmac };
