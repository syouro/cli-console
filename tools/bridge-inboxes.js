'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { once } = require('node:events');
const { MAILBOX_NAME } = require('./bridge-mailboxes.js');

const INBOX_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const RESERVED_NAMES = new Set(['human', 'all', 'list', 'health', 'send']);
const DEFAULT_HTTP_PORT = 7433;
const MAX_WAIT_SEC = 60;
const MAX_HTTP_BODY = 64 * 1024;
const MAX_INBOX_ITEMS = 2000;

const inboxEvents = new EventEmitter();
inboxEvents.setMaxListeners(100);

function isValidInboxName(name) {
  return typeof name === 'string'
    && INBOX_NAME.test(name)
    && !RESERVED_NAMES.has(name.toLowerCase())
    && !MAILBOX_NAME.test(name);
}

function assertInboxName(name) {
  if (!isValidInboxName(name)) {
    throw new Error('无效的收件箱名称（限字母/数字/._-，不能为 human 或 firekeeper-*）：' + name);
  }
  return name;
}

function registryFile(stateDir) {
  return path.join(stateDir, 'inboxes.json');
}

function inboxDir(stateDir) {
  return path.join(stateDir, 'inboxes');
}

function inboxFile(stateDir, name) {
  assertInboxName(name);
  return path.join(inboxDir(stateDir), name + '.jsonl');
}

function writeAtomicSync(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + crypto.randomUUID();
  fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      lastErr = e;
      if (e && (e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES') && attempt < 5) {
        const end = Date.now() + 20;
        while (Date.now() < end) { /* short backoff for Windows file handle release */ }
        continue;
      }
      break;
    }
  }
  try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  throw lastErr;
}

function readRegistryMap(stateDir) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(registryFile(stateDir), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error('无法读取 inboxes.json：' + e.message);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('inboxes.json 格式无效');
  }
  const out = {};
  for (const [name, meta] of Object.entries(raw)) {
    if (!isValidInboxName(name)) continue;
    out[name] = meta && typeof meta === 'object' ? meta : {};
  }
  return out;
}

function readInboxes(stateDir, extraNames = []) {
  const reg = readRegistryMap(stateDir);
  const names = new Set(Object.keys(reg));
  for (const name of extraNames || []) {
    if (isValidInboxName(name)) names.add(name);
  }
  return [...names].sort().map(name => ({
    name,
    meta: reg[name] || {},
    file: inboxFile(stateDir, name),
  }));
}

function registerInbox(stateDir, name) {
  assertInboxName(name);
  const reg = readRegistryMap(stateDir);
  const now = new Date().toISOString();
  if (!reg[name]) reg[name] = { createdAt: now, updatedAt: now };
  else reg[name] = { ...reg[name], updatedAt: now };
  writeAtomicSync(registryFile(stateDir), JSON.stringify(reg, null, 2) + '\n');
  fs.mkdirSync(inboxDir(stateDir), { recursive: true, mode: 0o700 });
  return { name, ...reg[name] };
}

function unregisterInbox(stateDir, name, options = {}) {
  assertInboxName(name);
  const reg = readRegistryMap(stateDir);
  const existed = Object.prototype.hasOwnProperty.call(reg, name);
  if (existed) {
    delete reg[name];
    writeAtomicSync(registryFile(stateDir), JSON.stringify(reg, null, 2) + '\n');
  }
  if (options.purge) {
    try { fs.unlinkSync(inboxFile(stateDir, name)); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  return existed;
}

function readMessages(stateDir, name) {
  const file = inboxFile(stateDir, name);
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const items = [];
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      const obj = JSON.parse(s);
      if (obj && typeof obj === 'object' && obj.id) items.push(obj);
    } catch { /* ignore malformed line */ }
  }
  return items;
}

function writeMessages(stateDir, name, items) {
  const file = inboxFile(stateDir, name);
  const trimmed = items.length > MAX_INBOX_ITEMS ? items.slice(-MAX_INBOX_ITEMS) : items;
  const content = trimmed.map(item => JSON.stringify(item)).join('\n') + (trimmed.length ? '\n' : '');
  writeAtomicSync(file, content);
}

function unreadCount(stateDir, name) {
  let count = 0;
  for (const m of readMessages(stateDir, name)) {
    if (!m.acked) count++;
  }
  return count;
}

function inboxRows(stateDir, extraNames = []) {
  return readInboxes(stateDir, extraNames).map(({ name }) => ({
    name,
    state: 'online',
    unread: unreadCount(stateDir, name),
  }));
}

function receiveInbox(stateDir, name, message) {
  assertInboxName(name);
  const reg = readRegistryMap(stateDir);
  if (!reg[name]) registerInbox(stateDir, name);
  const items = readMessages(stateDir, name);
  if (items.some(m => m.id === message.id)) {
    return { status: 'duplicate', id: message.id, to: name };
  }
  const entry = {
    id: String(message.id),
    from: String(message.from || ''),
    to: name,
    kind: String(message.kind || 'note'),
    re: String(message.re || ''),
    body: String(message.body || ''),
    envelope: String(message.envelope || ''),
    ts: message.ts || new Date().toISOString(),
    acked: false,
  };
  items.push(entry);
  writeMessages(stateDir, name, items);
  inboxEvents.emit(`msg:${path.resolve(stateDir)}:${name}`, entry);
  return { status: 'queued', id: entry.id, to: name };
}

function pullInbox(stateDir, name, options = {}) {
  assertInboxName(name);
  const items = readMessages(stateDir, name);
  const limit = Math.max(1, Math.min(500, Number(options.limit) || 100));
  const selected = options.all ? items.slice(-limit) : items.filter(m => !m.acked).slice(0, limit);
  if (options.ack && selected.length) {
    const ackSet = new Set(selected.map(m => m.id));
    const now = new Date().toISOString();
    let changed = false;
    for (const m of items) {
      if (ackSet.has(m.id) && !m.acked) {
        m.acked = true;
        m.ackedAt = now;
        changed = true;
      }
    }
    if (changed) writeMessages(stateDir, name, items);
  }
  const unread = items.reduce((acc, m) => acc + (m.acked ? 0 : 1), 0);
  return { inbox: name, unread, messages: selected };
}

function ackInbox(stateDir, name, options = {}) {
  assertInboxName(name);
  const items = readMessages(stateDir, name);
  const all = options.all === true;
  const idSet = new Set(Array.isArray(options.ids) ? options.ids.map(String) : []);
  if (options.id) idSet.add(String(options.id));
  const now = new Date().toISOString();
  let acked = 0;
  for (const m of items) {
    if (!m.acked && (all || idSet.has(m.id))) {
      m.acked = true;
      m.ackedAt = now;
      acked++;
    }
  }
  if (acked > 0) writeMessages(stateDir, name, items);
  const unread = items.reduce((acc, m) => acc + (m.acked ? 0 : 1), 0);
  return { inbox: name, acked, unread };
}

async function waitForInbox(stateDir, name, waitSec, signal) {
  assertInboxName(name);
  const sec = Math.max(0, Math.min(MAX_WAIT_SEC, Number(waitSec) || 0));
  if (sec <= 0 || unreadCount(stateDir, name) > 0) return;
  const key = `msg:${path.resolve(stateDir)}:${name}`;
  await new Promise(resolve => {
    let settled = false;
    let timer = null;
    let poll = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (poll) clearInterval(poll);
      inboxEvents.off(key, onMsg);
      if (signal) signal.removeEventListener('abort', finish);
      resolve();
    };
    const onMsg = () => finish();
    inboxEvents.on(key, onMsg);
    if (signal) {
      if (signal.aborted) return finish();
      signal.addEventListener('abort', finish, { once: true });
    }
    // Cross-process poll fallback when another CLI process writes directly to disk.
    poll = setInterval(() => {
      try { if (unreadCount(stateDir, name) > 0) finish(); }
      catch { /* ignore transient read error */ }
    }, 500);
    poll.unref();
    timer = setTimeout(finish, Math.round(sec * 1000));
    timer.unref();
  });
}

function isLoopbackHostHeader(hostHeader) {
  if (!hostHeader) return true;
  const raw = String(hostHeader).trim().toLowerCase();
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/.test(raw);
}

function safeTokenMatch(actual, expected) {
  const a = Buffer.from(String(actual || ''), 'utf8');
  const b = Buffer.from(String(expected || ''), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_HTTP_BODY) {
        req.destroy();
        return reject(new Error('请求体超过限制'));
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); }
      catch { reject(new Error('请求体必须是有效的 JSON')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload) + '\n';
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function startInboxHttpServer(options = {}) {
  const {
    stateDir,
    port = DEFAULT_HTTP_PORT,
    token = '',
    extraInboxes = [],
    onSend,
    onList,
    getStatus,
  } = options;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('HTTP 端口应在 0–65535 之间');
  }
  const server = http.createServer(async (req, res) => {
    try {
      // Reject DNS rebinding & cross-origin browser CSRF attempts.
      if (!isLoopbackHostHeader(req.headers.host)) {
        return sendJson(res, 403, { ok: false, error: '仅允许通过本机回环地址访问' });
      }
      if (req.headers.origin) {
        return sendJson(res, 403, { ok: false, error: '拒绝带 Origin 头的跨站请求' });
      }
      if (token) {
        const auth = String(req.headers.authorization || '');
        const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
        const provided = bearer || String(req.headers['x-bridge-token'] || '');
        if (!provided || !safeTokenMatch(provided, token)) {
          return sendJson(res, 401, { ok: false, error: '缺少或无效的访问令牌' });
        }
      }

      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      if (req.method === 'GET' && pathname === '/health') {
        const st = typeof getStatus === 'function' ? getStatus() : {};
        return sendJson(res, 200, {
          ok: true,
          ...st,
          inboxes: inboxRows(stateDir, extraInboxes),
        });
      }

      if (req.method === 'GET' && pathname === '/list') {
        if (typeof onList !== 'function') {
          return sendJson(res, 501, { ok: false, error: '未启用列表查询' });
        }
        const data = await onList();
        return sendJson(res, 200, { ok: true, ...data });
      }

      if (req.method === 'POST' && pathname === '/send') {
        if (typeof onSend !== 'function') {
          return sendJson(res, 501, { ok: false, error: '未启用发信接口' });
        }
        const body = await readJsonBody(req);
        const result = await onSend(body);
        return sendJson(res, 200, { ok: true, ...result });
      }

      const inboxMatch = pathname.match(/^\/inbox\/([^/]+)(\/ack)?$/);
      if (inboxMatch) {
        const name = decodeURIComponent(inboxMatch[1]);
        assertInboxName(name);
        const isAck = Boolean(inboxMatch[2]);
        if (req.method === 'GET' && !isAck) {
          const all = url.searchParams.get('all') === '1' || url.searchParams.get('all') === 'true';
          const ack = url.searchParams.get('ack') === '1' || url.searchParams.get('ack') === 'true';
          const limit = Number(url.searchParams.get('limit') || 100);
          const wait = Number(url.searchParams.get('wait') || 0);
          if (!all && wait > 0) {
            const abort = new AbortController();
            req.once('close', () => abort.abort());
            await waitForInbox(stateDir, name, wait, abort.signal);
            if (abort.signal.aborted || res.destroyed) return;
          }
          const result = pullInbox(stateDir, name, { all, ack, limit });
          return sendJson(res, 200, { ok: true, ...result });
        }
        if (req.method === 'POST' && isAck) {
          const body = await readJsonBody(req);
          const result = ackInbox(stateDir, name, {
            id: body.id,
            ids: body.ids,
            all: body.all === true,
          });
          return sendJson(res, 200, { ok: true, ...result });
        }
      }

      return sendJson(res, 404, { ok: false, error: '未找到路由' });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: String(e && e.message || e) });
    }
  });

  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  return { server, port: addr && typeof addr === 'object' ? addr.port : port };
}

module.exports = {
  INBOX_NAME,
  DEFAULT_HTTP_PORT,
  MAX_WAIT_SEC,
  isValidInboxName,
  assertInboxName,
  readInboxes,
  registerInbox,
  unregisterInbox,
  inboxRows,
  receiveInbox,
  pullInbox,
  ackInbox,
  waitForInbox,
  startInboxHttpServer,
};
