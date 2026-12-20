'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const tls = require('node:tls');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const { MAILBOX_NAME } = require('./bridge-mailboxes.js');
const { isValidInboxName } = require('./bridge-inboxes.js');

const HEARTBEAT = 5000;
const LEASE = 4 * HEARTBEAT;
const RPC_TIMEOUT = 10000;
const DELIVERY_TIMEOUT = 31 * 60e3;
const MAX_FRAME = 1024 * 1024;
const KEY = /^[a-f0-9]{64}$/;
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const stateDir = process.env.AGBRIDGE_DIR || path.join(os.userInfo().homedir, '.agent-bridge');
const configFile = path.join(stateDir, 'network.json');
const groupFile = path.join(stateDir, 'relay.key');
const policyFile = path.join(stateDir, 'policy.json');
const POLICY_KEYS = ['approve', 'control', 'manage', 'logs'];
const DEFAULT_POLICY = Object.freeze({ approve: false, control: false, manage: false, logs: true });
const PROTOCOL_VERSION = 2;

// Write a complete private file, then publish it only if no other process won the race.
function createOnce(file, value) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const tmp = file + '.' + crypto.randomUUID();
  fs.writeFileSync(tmp, value, { flag: 'wx', mode: 0o600 });
  try {
    fs.linkSync(tmp, file);
  } catch (e) {
    if (e.code === 'EEXIST') return;
    if (e.code === 'EPERM' || e.code === 'EXDEV' || e.code === 'ENOTSUP') {
      try { fs.writeFileSync(file, value, { flag: 'wx', mode: 0o600 }); }
      catch (wErr) { if (wErr.code !== 'EEXIST') throw wErr; }
      return;
    }
    throw e;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

function writeAtomic(file, value) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const tmp = file + '.' + crypto.randomUUID();
  fs.writeFileSync(tmp, value, { flag: 'wx', mode: 0o600 });
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      lastErr = e;
      if (e && (e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES') && attempt < 5) {
        const end = Date.now() + 20;
        while (Date.now() < end) { /* short backoff on Windows */ }
        continue;
      }
      break;
    }
  }
  try { fs.unlinkSync(tmp); } catch { /* */ }
  throw lastErr;
}

function readConfig() {
  try { return JSON.parse(fs.readFileSync(configFile, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

let policyCache = { mtime: -1, raw: null };
function readPolicyFile() {
  try {
    const st = fs.statSync(policyFile);
    if (st.mtimeMs === policyCache.mtime && policyCache.raw) return policyCache.raw;
    const raw = JSON.parse(fs.readFileSync(policyFile, 'utf8'));
    policyCache = { mtime: st.mtimeMs, raw: raw && typeof raw === 'object' ? raw : {} };
    return policyCache.raw;
  } catch (e) {
    if (e.code === 'ENOENT') { policyCache = { mtime: -1, raw: null }; return null; }
    return null;
  }
}

// 本机跨机权限策略：policy.json 按 mtime 热加载；显式写入的布尔项覆盖 CLI 默认值。
function readPolicy(cliDefaults = {}) {
  const file = readPolicyFile();
  const out = {};
  for (const k of POLICY_KEYS) {
    if (file && typeof file[k] === 'boolean') out[k] = file[k];
    else if (typeof cliDefaults[k] === 'boolean') out[k] = cliDefaults[k];
    else out[k] = DEFAULT_POLICY[k];
  }
  return out;
}

function writePolicy(patch, cliDefaults = {}) {
  if (!patch || typeof patch !== 'object') throw new Error('无效的权限配置');
  const next = readPolicy(cliDefaults);
  for (const k of POLICY_KEYS) {
    if (patch[k] !== undefined) {
      if (typeof patch[k] !== 'boolean') throw new Error(`权限字段 ${k} 必须是布尔值`);
      next[k] = patch[k];
    }
  }
  writeAtomic(policyFile, JSON.stringify(next, null, 2) + '\n');
  policyCache = { mtime: -1, raw: null };
  return readPolicy(cliDefaults);
}

function machineId(key) {
  if (typeof key !== 'string' || !KEY.test(key)) throw new Error('无效的机器 KEY');
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 24);
}

function formatRoomCode(address, group) {
  return `${String(address || '').trim()}#${String(group || '').trim()}`;
}

function parseRoomCode(code) {
  const s = String(code || '').trim();
  const idx = s.lastIndexOf('#');
  if (idx <= 0) throw new Error('房间码格式应为 地址:端口#加入码');
  const address = s.slice(0, idx).trim();
  const group = s.slice(idx + 1).trim();
  if (!KEY.test(group)) throw new Error('加入码格式无效');
  let url;
  try { url = new URL('tls://' + address); } catch { throw new Error('中转地址格式为 host:port'); }
  if (!url.hostname || !url.port || +url.port < 1 || +url.port > 65535 || !/^tls:\/\/[^/?#@]+$/.test(url.href)) {
    throw new Error('中转地址格式为 host:port');
  }
  return { address, host: url.hostname.replace(/^\[|\]$/g, ''), port: +url.port, group };
}

function ensureGroupKey() {
  createOnce(groupFile, crypto.randomBytes(32).toString('hex') + '\n');
  const group = invite();
  if (!KEY.test(group)) throw new Error('中转加入码文件损坏');
  return group;
}

async function join(address, name, group, options = {}) {
  if (!options.replace && readConfig()) throw new Error('本机已加入网络，运行 agbridge up 上线');
  if (!NAME.test(name) || /^[0-9a-f]{24}$/.test(name) || !KEY.test(group)) throw new Error('机器名或加入码格式无效');
  let url;
  try { url = new URL('tls://' + address); } catch { throw new Error('中转地址格式为 host:port'); }
  if (!url.hostname || !url.port || +url.port < 1 || +url.port > 65535 || !/^tls:\/\/[^/?#@]+$/.test(url.href)) {
    throw new Error('中转地址格式为 host:port');
  }
  let existing = null;
  if (options.replace) {
    try { existing = readConfig(); } catch { existing = null; }
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = +url.port;
  // 同一中转与同一房间重新加入时沿用旧 key，避免同一台机器产生重复 machineId 节点
  const key = (existing && existing.host === host && existing.port === port
    && existing.group === group && KEY.test(existing.key))
    ? existing.key
    : crypto.randomBytes(32).toString('hex');
  const config = { host, port, group, key, name };
  await call(config, 'ping'); // Confirm address and invitation before persisting either.
  if (options.replace) {
    writeAtomic(configFile, JSON.stringify(config) + '\n');
  } else {
    createOnce(configFile, JSON.stringify(config) + '\n');
    if (readConfig().key !== key) throw new Error('本机已由另一个进程加入网络');
  }
  return machineId(key);
}

function leave() {
  try { fs.unlinkSync(configFile); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
}

function invite() { return fs.readFileSync(groupFile, 'utf8').trim(); }

// Both endpoints authenticate the group using a random 256-bit TLS pre-shared key.
// The relay has no certificate or fallback plaintext listener.
const tlsOptions = { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', ciphers: 'DHE-PSK-AES128-GCM-SHA256' };

function channel(socket, handle) {
  const waiting = new Map();
  let sequence = 0, buffer = '';
  socket.setEncoding('utf8');
  socket.setNoDelay();
  socket.setKeepAlive(true, HEARTBEAT);
  function write(frame) {
    const data = JSON.stringify(frame) + '\n';
    if (socket.destroyed || Buffer.byteLength(data) > MAX_FRAME || socket.writableLength > MAX_FRAME) {
      throw new Error('连接已关闭或数据超过限制');
    }
    socket.write(data);
  }
  function request(method, data, timeout = RPC_TIMEOUT) {
    return new Promise((resolve, reject) => {
      const hint = method === 'send' || method === 'deliver' ? '，投递状态请查收件机 agbridge log' : '';
      const id = ++sequence;
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error('请求超时' + hint));
      }, timeout);
      waiting.set(id, { resolve, reject, timer, hint });
      try { write({ id, method, data }); }
      catch (e) { clearTimeout(timer); waiting.delete(id); reject(e); }
    });
  }
  async function frame(msg) {
    if (!Number.isSafeInteger(msg.id)) throw new Error('无效的请求编号');
    if (msg.method !== undefined) {
      let response;
      try { response = { id: msg.id, value: await handle(msg.method, msg.data) }; }
      catch (e) { response = { id: msg.id, error: e.message }; }
      write(response);
    } else {
      const entry = waiting.get(msg.id);
      if (!entry) return;
      waiting.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(String(msg.error)));
      else entry.resolve(msg.value);
    }
  }
  socket.on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      if (Buffer.byteLength(buffer.slice(0, end)) > MAX_FRAME) return socket.destroy();
      try { frame(JSON.parse(buffer.slice(0, end))).catch(() => socket.destroy()); }
      catch { return socket.destroy(); }
      buffer = buffer.slice(end + 1);
    }
    if (Buffer.byteLength(buffer) > MAX_FRAME) socket.destroy();
  });
  socket.on('error', () => {}); // Pending calls are rejected on close.
  socket.once('close', () => {
    for (const { reject, timer, hint } of waiting.values()) {
      clearTimeout(timer);
      reject(new Error('连接中断' + hint));
    }
    waiting.clear();
  });
  return request;
}

async function connect(config) {
  const socket = tls.connect({ ...tlsOptions, host: config.host, port: config.port,
    pskCallback: () => ({ identity: 'agbridge-v1', psk: Buffer.from(config.group, 'hex') }),
    checkServerIdentity: () => undefined });
  const timer = setTimeout(() => socket.destroy(new Error('连接中转超时')), RPC_TIMEOUT);
  try { await once(socket, 'secureConnect'); return socket; }
  finally { clearTimeout(timer); }
}

async function call(config, method, data) {
  const socket = await connect(config);
  try {
    const request = channel(socket, () => { throw new Error('不支持的请求'); });
    return await request(method, data, data?.sync ? DELIVERY_TIMEOUT + RPC_TIMEOUT : RPC_TIMEOUT * 2);
  } finally { socket.destroy(); }
}

// 持久 TLS 连接池：服务端轮询 / 跨机查询复用同一条中转长连接，省去每次 ~860ms DHE-3072 握手与 TCP 慢启动
const POOLED_IDLE_MS = 60000;
const POOLED_PING_MS = Math.floor(LEASE * 0.6);
const IDEMPOTENT_METHODS = new Set(['ping', 'list', 'logs', 'capture']);
const rpcPool = new Map();

function poolKey(config, lane = 'default') {
  return `${config.host}:${config.port}#${config.group}#${lane}`;
}

function dropPoolEntry(key, entry) {
  if (entry.pingTimer) { clearInterval(entry.pingTimer); entry.pingTimer = null; }
  if (rpcPool.get(key) === entry) rpcPool.delete(key);
}

async function getPoolChannel(config, lane = 'default') {
  const key = poolKey(config, lane);
  let entry = rpcPool.get(key);
  if (entry && entry.request && entry.socket && !entry.socket.destroyed) {
    entry.lastUsed = Date.now();
    return { request: entry.request, reused: true, entry };
  }
  if (entry && entry.connecting) {
    await entry.connecting;
    if (entry.request && entry.socket && !entry.socket.destroyed) {
      entry.lastUsed = Date.now();
      return { request: entry.request, reused: true, entry };
    }
  }
  entry = { socket: null, request: null, connecting: null, lastUsed: Date.now(), pingTimer: null };
  rpcPool.set(key, entry);
  entry.connecting = (async () => {
    const socket = await connect(config);
    const request = channel(socket, () => { throw new Error('不支持的请求'); });
    entry.socket = socket;
    entry.request = request;
    entry.lastUsed = Date.now();
    socket.once('close', () => dropPoolEntry(key, entry));
    entry.pingTimer = setInterval(() => {
      if (socket.destroyed) return dropPoolEntry(key, entry);
      if (Date.now() - entry.lastUsed > POOLED_IDLE_MS) {
        socket.destroy();
        return;
      }
      request('ping', undefined, RPC_TIMEOUT).catch(() => socket.destroy());
    }, POOLED_PING_MS);
    entry.pingTimer.unref();
  })();
  try {
    await entry.connecting;
  } catch (e) {
    dropPoolEntry(key, entry);
    throw e;
  } finally {
    entry.connecting = null;
  }
  return { request: entry.request, reused: false, entry };
}

async function callPooled(config, method, data, lane = 'default') {
  const timeout = data?.sync ? DELIVERY_TIMEOUT + RPC_TIMEOUT : RPC_TIMEOUT * 2;
  const conn = await getPoolChannel(config, lane);
  try {
    conn.entry.lastUsed = Date.now();
    return await conn.request(method, data, timeout);
  } catch (e) {
    const msg = String(e && e.message || e);
    if (conn.reused && IDEMPOTENT_METHODS.has(method) && /连接中断|连接已关闭/.test(msg)) {
      if (conn.entry.socket && !conn.entry.socket.destroyed) conn.entry.socket.destroy();
      const fresh = await getPoolChannel(config, lane);
      fresh.entry.lastUsed = Date.now();
      return await fresh.request(method, data, timeout);
    }
    throw e;
  }
}

function closePool() {
  for (const [key, entry] of [...rpcPool.entries()]) {
    dropPoolEntry(key, entry);
    if (entry.socket && !entry.socket.destroyed) entry.socket.destroy();
  }
}

function sanitizeMenu(menu) {
  if (!menu || typeof menu !== 'object' || !Array.isArray(menu.options)) return undefined;
  const question = typeof menu.question === 'string' ? menu.question.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').slice(0, 600) : '';
  const options = [];
  for (const o of menu.options.slice(0, 24)) {
    if (!o || typeof o !== 'object' || typeof o.label !== 'string') continue;
    const item = {
      label: o.label.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').slice(0, 200),
      sel: o.sel === true,
    };
    if (typeof o.n === 'number' || (typeof o.n === 'string' && /^[0-9a-zA-Z]{1,4}$/.test(o.n))) item.n = o.n;
    if (Number.isInteger(o.i) && o.i >= 0 && o.i < 24) item.i = o.i;
    if (typeof o.desc === 'string' && o.desc) {
      item.desc = o.desc.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').slice(0, 300);
    }
    options.push(item);
  }
  if (!options.length) return undefined;
  const out = { question, options };
  if (menu.enter === true) out.enter = true;
  if (menu.nav === true) out.nav = true;
  return out;
}

function sanitizeCaps(caps) {
  if (!caps || typeof caps !== 'object') return undefined;
  const out = {};
  for (const k of POLICY_KEYS) out[k] = caps[k] === true;
  return out;
}

function makeRelay(group) {
  const nodes = new Map();
  // OpenSSL's automatic DHE group on a certificate-free PSK server can be only 1024 bits.
  const dhparam = fs.readFileSync(path.join(__dirname, 'bridge-ffdhe3072.pem'));
  const server = tls.createServer({ ...tlsOptions, dhparam, handshakeTimeout: RPC_TIMEOUT,
    pskCallback: (_socket, identity) => identity === 'agbridge-v1' ? Buffer.from(group, 'hex') : null
  }, socket => {
    let node, pending = 0;
    socket.setTimeout(LEASE, () => { if (!pending) socket.destroy(); });
    const request = channel(socket, async (method, data) => {
      if (method === 'ping') return true;
      if (method === 'register') {
        const id = machineId(data.key);
        if (typeof data.name !== 'string' || !NAME.test(data.name) || /^[0-9a-f]{24}$/.test(data.name)) throw new Error('无效的机器名');
        if (node || nodes.has(id)) throw new Error('本机 KEY 已在线，请检查重复运行的 agbridge up');
        node = { id, name: data.name, agents: [], mailboxes: [], inboxes: [], caps: undefined, version: undefined, request, seen: Date.now(), socket };
        nodes.set(id, node);
        return id;
      }
      if (method === 'heartbeat' && node) {
        if (!Array.isArray(data.agents)) throw new Error('无效的 agent 清单');
        const agents = data.agents.map(row => {
          const { id, session, agent, state, cwd } = row || {};
          if (!/^%\d+$/.test(id) || ![session, agent, state, cwd].every(field =>
            typeof field === 'string' && !/[\x00-\x1f\x7f]/.test(field))) throw new Error('无效的窗格记录');
          const out = { id, session, agent, state, cwd };
          if (Number.isSafeInteger(row.stateSince) && row.stateSince > 0) out.stateSince = row.stateSince;
          if (typeof row.prevState === 'string' && /^[a-z]{0,16}$/.test(row.prevState)) {
            if (row.prevState) out.prevState = row.prevState;
          }
          if (typeof row.mode === 'string' && row.mode.length <= 40 && !/[\x00-\x1f\x7f]/.test(row.mode)) {
            if (row.mode) out.mode = row.mode;
          }
          if (state === 'menu') {
            const m = sanitizeMenu(row.menu);
            if (m) out.menu = m;
          }
          return out;
        });
        const mailboxes = data.mailboxes ?? [];
        if (!Array.isArray(mailboxes)) throw new Error('无效的 Firekeeper 信箱清单');
        node.mailboxes = mailboxes.map(({ name, state }) => {
          if (typeof name !== 'string' || !MAILBOX_NAME.test(name) || !['online', 'offline'].includes(state)) {
            throw new Error('无效的 Firekeeper 信箱记录');
          }
          return { name, state };
        });
        const inboxes = data.inboxes ?? [];
        if (!Array.isArray(inboxes)) throw new Error('无效的通用收件箱清单');
        node.inboxes = inboxes.map(row => {
          const { name, state, unread } = row || {};
          if (!isValidInboxName(name) || !['online', 'offline'].includes(state)) {
            throw new Error('无效的通用收件箱记录');
          }
          const out = { name, state };
          if (Number.isInteger(unread) && unread >= 0 && unread <= 100000) out.unread = unread;
          return out;
        });
        node.agents = agents;
        const caps = sanitizeCaps(data.caps);
        if (caps) node.caps = caps;
        if (Number.isInteger(data.version) && data.version > 0 && data.version < 100) node.version = data.version;
        node.seen = Date.now();
        return true;
      }
      if (method === 'list') {
        return [...nodes.values()].map(({ id, name, agents, mailboxes, inboxes, caps, version }) => ({
          id, name, agents, mailboxes,
          ...(Array.isArray(inboxes) && inboxes.length ? { inboxes } : {}),
          ...(caps ? { caps } : {}),
          ...(version ? { version } : {}),
        }));
      }
      if (method === 'send' || method === 'start' || method === 'stop'
          || method === 'approve' || method === 'capture' || method === 'input'
          || method === 'logs' || method === 'cancel') {
        const source = nodes.get(machineId(data.key));
        if (!source) throw new Error('请先在发送机运行 agbridge up');
        let dest = nodes.get(data.host);
        if (!dest) {
          const matches = [...nodes.values()].filter(n => n.name === data.host);
          if (matches.length > 1) throw new Error('同名机器有多台，请用清单里的机器 ID');
          dest = matches[0];
        }
        if (!dest) throw new Error((method === 'send' ? '收件机' : '目标机') + '未上线：' + data.host);
        pending++;
        try {
          if (method === 'start' || method === 'stop') {
            return await dest.request(method, { session: data.session, agent: data.agent, cwd: data.cwd });
          }
          if (method === 'send') {
            return await dest.request('deliver', { message: data.message, sender: source.id,
              target: data.target, now: data.now === true, sync: data.sync === true },
            data.sync ? DELIVERY_TIMEOUT : RPC_TIMEOUT);
          }
          if (method === 'approve') {
            return await dest.request('approve', {
              target: data.target, choice: data.choice, nav: data.nav === true,
              enter: data.enter === true, expectedQuestion: data.expectedQuestion || '',
            });
          }
          if (method === 'capture') {
            return await dest.request('capture', { target: data.target, lines: data.lines });
          }
          if (method === 'input') {
            return await dest.request('input', { target: data.target, text: data.text, keys: data.keys });
          }
          if (method === 'logs') {
            const payload = { limit: data.limit };
            if (typeof data.since === 'string' && data.since) payload.since = data.since.slice(0, 40);
            return await dest.request('logs', payload);
          }
          if (method === 'cancel') {
            return await dest.request('cancel', { id: data.id });
          }
        } finally { pending--; }
      }
      throw new Error('不支持的网络请求');
    });
    socket.once('close', () => { if (node) nodes.delete(node.id); });
  });
  const sweep = setInterval(() => {
    for (const node of nodes.values()) if (Date.now() - node.seen >= LEASE) node.socket.destroy();
  }, HEARTBEAT);
  sweep.unref();
  server.once('close', () => clearInterval(sweep));
  return server;
}

async function relay(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口应在 1–65535 之间');
  const group = ensureGroupKey();
  const server = makeRelay(group);
  server.listen(port, process.env.AGBRIDGE_BIND || undefined);
  await once(server, 'listening');
  console.log('中转已启动，TCP 端口 ' + port + '。用 agbridge invite 查看加入码。');
  return server;
}

async function runNode(config, discover, receive, manage, handlers = {}) {
  const id = machineId(config.key);
  const signal = handlers.signal || null;
  while (!signal?.aborted) {
    let socket, closed, onAbort;
    try {
      socket = await connect(config);
      closed = new AbortController();
      socket.once('close', () => closed.abort());
      onAbort = () => socket.destroy();
      if (signal) {
        if (signal.aborted) { socket.destroy(); break; }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      const request = channel(socket, (method, data) => {
        if (method === 'deliver') return receive(data, id);
        if (method === 'start' || method === 'stop') {
          const fn = handlers.manage || manage;
          if (!fn) throw new Error('目标机未开启远程会话管理，请运行 agbridge up --allow-manage');
          return fn(method, data);
        }
        if (method === 'approve' && handlers.approve) return handlers.approve(data);
        if (method === 'capture' && handlers.capture) return handlers.capture(data);
        if (method === 'input' && handlers.input) return handlers.input(data);
        if (method === 'logs' && handlers.logs) return handlers.logs(data);
        if (method === 'cancel' && handlers.cancel) return handlers.cancel(data);
        throw new Error('不支持的请求');
      });
      await request('register', { name: config.name, key: config.key });
      if (!handlers.quiet) console.log('已连接中转：' + config.name + ' (' + id + ')');
      if (handlers.onStatus) handlers.onStatus({ online: true, id, error: '' });
      while (!socket.destroyed && !signal?.aborted) {
        await request('heartbeat', await discover());
        await sleep(HEARTBEAT, undefined, { signal: closed.signal });
      }
    } catch (e) {
      if (e.name !== 'AbortError') {
        if (!handlers.quiet) console.error(e.message);
        if (handlers.onStatus) handlers.onStatus({ online: false, id, error: e.message });
      }
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      socket?.destroy();
    }
    if (signal?.aborted) break;
    try { await sleep(2000, undefined, signal ? { signal } : undefined); }
    catch { break; }
  }
}

module.exports = {
  readConfig, machineId, join, leave, invite, ensureGroupKey,
  formatRoomCode, parseRoomCode,
  DEFAULT_POLICY, POLICY_KEYS, PROTOCOL_VERSION, readPolicy, writePolicy,
  sanitizeMenu, sanitizeCaps,
  relay, runNode, call, callPooled, closePool, makeRelay,
};
