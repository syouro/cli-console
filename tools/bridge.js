#!/usr/bin/env node
'use strict';
// agbridge —— 本机与已加入网络的 tmux agent CLI（claude / codex / agy）互发消息。
// 原理是「程序替你粘贴」：找到收件人窗格，等它空闲，把带信封头的正文括号粘贴进它的
// 输入框再补回车；对方看到的就是一条开头写着「谁发的、几号、要不要回」的用户消息。
// 多机：relay [端口] 开中转，invite 查看加入码，join <host:port> [机器名] 加入，up 上线。
//
//   agbridge list [--json]                 列出 agent 窗格、Firekeeper 信箱与通用收件箱
//   agbridge send <to> ask|note "正文"     to = agent 名、会话名、%N 或 机器/agent
//   agbridge send <to> reply <re-id> "正文"
//   send --json 输出单条投递回执
//   agbridge inbox add|rm|list|pull|ack    管理通用收件箱（Windows/非 tmux Agent 定时拉取）
//   agbridge up [--inbox 名称] [--http [端口]] 上线并可选开启 127.0.0.1 本机 HTTP 接口
//   agbridge start <[机器/]会话> <claude|codex|agy> <目录>
//   agbridge stop <[机器/]会话>            关闭由 agbridge start 创建的会话
//   跨机启动与关闭需在目标机运行 agbridge up --allow-manage
//   agbridge log [n] [--me|--for <name>]    最近 n 条投递记录，可按参与者筛选
// 正文也可以 --file <path> 或走 stdin（正文参数为 - ）。
// 默认对方忙就后台排队等空闲再投；--sync 前台等；--now 不等直接敲。

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('node:crypto');
const network = require('./bridge-network.js');
const { readMailboxes, mailboxRows, submitMail } = require('./bridge-mailboxes.js');
const {
  DEFAULT_HTTP_PORT, assertInboxName, readInboxes, registerInbox, unregisterInbox,
  inboxRows, receiveInbox, pullInbox, ackInbox, waitForInbox, startInboxHttpServer,
} = require('./bridge-inboxes.js');
const { execFile, spawn } = require('child_process');
const { paneState, tmuxPaste, TMUX_KEYS } = require(path.join(__dirname, '..', 'server.js'));

// 状态目录按系统账号的 home（/etc/passwd）定，不看 $HOME：多账号 claude 各自改了 HOME，
// codex 用的是 /root，编号和日志必须共用一份，否则 log 互相看不见、编号也可能撞
const HOME = process.env.AGBRIDGE_DIR || path.join(os.userInfo().homedir, '.agent-bridge');
const SEQ = path.join(HOME, 'seq.json');
const LOG = path.join(HOME, 'log.jsonl');
const CANCEL_FILE = path.join(HOME, 'cancelled.json');
const CANCEL_TTL_MS = 2 * 60 * 60e3;
const HUMAN_INBOX = 'human';
const MSG_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
const cancelledIds = new Set();
const AGENT_RE = /(^|\/|\s)(claude|codex|antigravity|agy|gemini|hearth|firekeeper|experience(?:-main)?)(\s|$|\.js|\.mjs)/i;
const START_AGENTS = new Set(['claude', 'codex', 'agy']);
const SESSION_NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,49}$/;
const MANAGED_OPTION = '@agbridge-managed';
const NO_TMUX_SERVER = /^no server running on |^error connecting to .* \(No such file or directory\)$/i;
const KINDS = new Set(['ask', 'note', 'reply']);
const MAX_LEN = 10000;         // 与 /api/tmux/send 同款上限
const WAIT_MAX_MS = 30 * 60e3; // 排队最长半小时，超时放弃并记 log
const POLL_MS = 2000;

function tmux(args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile('tmux', args, { timeout: 5000, maxBuffer: 4 << 20, ...options }, (err, out, serr) => {
      if (!err) return resolve(out);
      reject(new Error(String(serr || '').trim() || String(err.message || err), { cause: err }));
    });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 窗格里跑的是哪家 CLI：看 pane_pid 自身及其子进程的 cmdline（codex 的进程名是 node，
// 靠 pane_current_command 认不出来；exec 启动的 claude 没有子进程，得看自己）
function agentOf(pid, foregroundOnly) {
  const pids = [pid];
  try {
    const kids = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim();
    if (kids) pids.push(...kids.split(/\s+/).map(Number));
  } catch { /* 无 /proc children 接口时只看自己 */ }
  for (const p of pids) {
    let cmd, identity;
    try {
      const argv = fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').split('\0');
      cmd = argv.join(' ').trim();
      if (foregroundOnly) {
        const stat = fs.readFileSync(`/proc/${p}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (fields[2] !== fields[5] || +fields[5] <= 0) continue; // pgrp must own the tty
        identity = p + '-' + fields[19]; // pid + kernel start time survives pane/shell reuse
        const executable = path.basename(argv[0]);
        cmd = /^(node|nodejs|bun|bash|sh)$/.test(executable) ? argv[1] || '' : argv[0];
      }
    } catch { continue; }
    const m = cmd.match(AGENT_RE);
    if (m) {
      const name = m[2].toLowerCase();
      let agent = name;
      if (name === 'antigravity' || name === 'gemini') agent = 'agy';
      if (name === 'firekeeper' || name.startsWith('experience')) agent = 'hearth';
      return { agent, identity };
    }
  }
  return { agent: '' };
}

async function panes(foregroundOnly = false) {
  if (process.platform === 'win32') return [];
  const fmt = ['#{pane_id}', '#{session_name}', '#{window_index}', '#{pane_index}',
    '#{pane_current_command}', '#{pane_pid}', '#{pane_current_path}'].join('␟');
  let out;
  try { out = await tmux(['list-panes', '-a', '-F', fmt]); }
  catch (e) {
    if (e.cause?.code === 'ENOENT' || NO_TMUX_SERVER.test(e.message)) return [];
    throw e;
  }
  return out.split('\n').filter(Boolean).map((l) => {
    const [id, session, win, idx, cmd, pid, ...cwd] = l.split('␟');
    return { id, session, target: `${session}:${win}.${idx}`, cmd, cwd: cwd.join('␟'), pid: +pid,
      ...agentOf(+pid, foregroundOnly) };
  });
}

function createStateTracker() {
  const map = new Map();
  return {
    update(id, state, now = Date.now(), fallbackSince = 0) {
      let rec = map.get(id);
      if (!rec) {
        rec = { state, stateSince: fallbackSince > 0 ? fallbackSince : now, prevState: '' };
        map.set(id, rec);
      } else if (rec.state !== state) {
        rec.prevState = rec.state;
        rec.state = state;
        rec.stateSince = now;
      }
      return { stateSince: rec.stateSince, prevState: rec.prevState };
    },
    prune(aliveIds) {
      const keep = aliveIds instanceof Set ? aliveIds : new Set(aliveIds);
      for (const id of map.keys()) if (!keep.has(id)) map.delete(id);
    },
  };
}

async function captureState(id) {
  try { return paneState(await tmux(['capture-pane', '-p', '-e', '-t', id])); }
  catch { return { kind: 'gone', mode: '' }; }
}

async function stateOf(id) {
  return (await captureState(id)).kind;
}

// 窗格在信封里叫什么：agent 名唯一就用 agent 名（codex），同类有多个（两个 claude）用会话名，
// 不然 from=claude to=claude 分不清谁是谁
function nameOf(all, p) {
  if (!p.agent) return p.session;
  return all.filter((q) => q.agent === p.agent).length > 1 ? p.session : p.agent;
}

// 发送者：优先 $TMUX_PANE（agent 在 tmux 里跑 Bash 时会继承），否则 --from 指定
function whoAmI(all, opt, mailboxSender = false) {
  const byId = !mailboxSender && all.find((p) => p.id === process.env.TMUX_PANE);
  const me = byId ? nameOf(all, byId) : '';
  return { name: opt.from || me || 'human', pane: byId ? byId.id : '' };
}

// 收件人：%N / 会话名 / agent 名；agent 名命中多个（排除自己）就报错让人指定
function resolveTo(all, to, selfPane) {
  const cands = all.filter((p) => p.id !== selfPane && (
    p.id === to || p.session === to || p.target === to || p.agent === to));
  if (cands.length === 1) return cands[0];
  if (!cands.length) throw new Error(`找不到收件人「${to}」，agbridge list 看看有哪些`);
  throw new Error(`「${to}」匹配到多个窗格，请用会话名或 pane id：\n` +
    cands.map((p) => `  ${p.id}  ${p.session}  (${p.agent || p.cmd})  ${p.cwd}`).join('\n'));
}

function resolveMailbox(mailboxes, all, to) {
  const mailbox = mailboxes.find(p => p.name === to);
  if (mailbox && all.some(p => p.session === to)) {
    throw new Error(`「${to}」同时匹配 Firekeeper 信箱和 tmux 会话，请用 pane id 或给信箱改名`);
  }
  return mailbox;
}

function resolveInbox(inboxes, all, to) {
  const inbox = inboxes.find(p => p.name === to);
  if (inbox && all.some(p => p.session === to)) {
    throw new Error(`「${to}」同时匹配收件箱和 tmux 会话，请用 pane id 或给收件箱改名`);
  }
  return inbox;
}

function parseInboxOption(value) {
  if (!value) return [];
  const list = Array.isArray(value) ? value : [value];
  const out = [];
  for (const item of list) {
    for (const part of String(item).split(',')) {
      const name = part.trim();
      if (!name) continue;
      assertInboxName(name);
      if (!out.includes(name)) out.push(name);
    }
  }
  return out;
}

function nextSeq(from) {
  fs.mkdirSync(HOME, { recursive: true });
  let seq = {};
  try { seq = JSON.parse(fs.readFileSync(SEQ, 'utf8')); } catch { /* 首次 */ }
  seq[from] = (seq[from] | 0) + 1;
  fs.writeFileSync(SEQ, JSON.stringify(seq));
  return `${from}-${seq[from]}`;
}
function logLine(o) {
  fs.mkdirSync(HOME, { recursive: true });
  fs.appendFileSync(LOG, JSON.stringify({ ts: new Date().toISOString(), ...o }) + '\n');
}

function readCancelledMap() {
  try {
    const raw = JSON.parse(fs.readFileSync(CANCEL_FILE, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch { return {}; }
}

function isCancelled(id) {
  if (!id) return false;
  const key = String(id);
  if (cancelledIds.has(key)) return true;
  const map = readCancelledMap();
  const ts = map[key];
  return typeof ts === 'number' && Date.now() - ts < CANCEL_TTL_MS;
}

function markCancelled(id) {
  const key = String(id || '').trim();
  if (!MSG_ID_RE.test(key)) throw new Error('无效的消息编号');
  cancelledIds.add(key);
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const now = Date.now();
  const map = readCancelledMap();
  for (const [k, v] of Object.entries(map)) {
    if (typeof v !== 'number' || now - v >= CANCEL_TTL_MS) delete map[k];
  }
  map[key] = now;
  const tmp = CANCEL_FILE + '.' + crypto.randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(map) + '\n', { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, CANCEL_FILE);
  return key;
}

function cancelDelivery(id, meta = {}) {
  const key = markCancelled(id);
  logLine({
    id: key,
    ...(meta.from ? { from: String(meta.from) } : {}),
    ...(meta.toName ? { toName: String(meta.toName) } : {}),
    ...(meta.kind ? { kind: String(meta.kind) } : {}),
    status: 'cancelled',
  });
  return { ok: true, id: key, status: 'cancelled' };
}

function deliverHuman({ id, from, kind, re, body }) {
  logLine({ id, from, to: HUMAN_INBOX, toName: HUMAN_INBOX, kind, re: re || '', body, status: 'sent', inbox: HUMAN_INBOX });
  return { status: 'sent' };
}

function envelope(m) {
  const head = [`#${m.id}`, `from=${m.from}`, `to=${m.toName}`, `kind=${m.kind}`];
  if (m.re) head.push(`re=${m.re}`);
  return `[bridge ${head.join(' ')}]\n${m.body.trim()}\n[/bridge]`;
}

// 真正敲进去：等空闲 → 正文括号粘贴（tmuxPaste，不用 send-keys -l 逐字打）→ 停一拍 → Enter。
// 逐字打的话 codex 靠按键间隔猜粘贴，几百字的正文它嚼完之前补的 Enter 全被当成换行吞掉，
// 消息就一直挂在输入框里不发；括号粘贴有明确结束标记，紧跟的 Enter 才是一次干净的回车
async function deliver(m, opt, t0 = Date.now()) {
  if (isCancelled(m.id)) return { status: 'cancelled' };
  let st = await stateOf(m.to);
  while (!opt.now && st !== 'idle' && st !== 'gone') {
    if (isCancelled(m.id)) return { status: 'cancelled' };
    if (Date.now() - t0 > WAIT_MAX_MS) {
      logLine({ ...m, status: 'timeout', lastState: st });
      throw new Error(`等了半小时对方一直「${st}」，放弃：#${m.id}`);
    }
    await sleep(POLL_MS);
    if (isCancelled(m.id)) return { status: 'cancelled' };
    st = await stateOf(m.to);
  }
  if (isCancelled(m.id)) return { status: 'cancelled' };
  if (st === 'gone') { logLine({ ...m, status: 'gone' }); throw new Error(`窗格 ${m.to} 已不存在`); }
  if (m.remotePane) {
    const current = (await panes(true)).find(p => p.id === m.to);
    if (current?.identity !== m.remotePane) {
      logLine({ ...m, status: 'gone' });
      throw new Error('收件 agent 已退出或被替换');
    }
  }
  await tmuxPaste(m.to, envelope(m));
  await sleep(200);
  await tmux(['send-keys', '-t', m.to, 'Enter']);
  logLine({ ...m, status: 'sent', waitedMs: Date.now() - t0 });
  return { status: 'sent' };
}

const VALUE_FLAGS = new Set(['--file', '--from', '--for', '--inbox', '--token', '--wait', '--limit', '--room', '--group']);

function parseArgs(argv) {
  const opt = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (VALUE_FLAGS.has(a)) {
      const key = a.slice(2);
      const val = argv[++i];
      if (key === 'inbox') {
        if (opt.inbox === undefined) opt.inbox = val;
        else opt.inbox = Array.isArray(opt.inbox) ? [...opt.inbox, val] : [opt.inbox, val];
      } else {
        opt[key] = val;
      }
    } else if (a === '--http') {
      const next = argv[i + 1];
      if (next !== undefined && /^\d+$/.test(next)) opt.http = argv[++i];
      else opt.http = true;
    } else if (a.startsWith('--')) {
      opt[a.slice(2)] = true;
    } else {
      opt._.push(a);
    }
  }
  return opt;
}

function readBody(opt, rest) {
  if (opt.file) return fs.readFileSync(opt.file, 'utf8');
  const joined = rest.join(' ');
  if (joined === '-' || (!joined && !process.stdin.isTTY)) return fs.readFileSync(0, 'utf8');
  return joined;
}

async function agentRows(foregroundOnly = false, tracker = null) {
  const all = await panes(foregroundOnly);
  const agents = all.filter(p => p.agent);
  const now = Date.now();
  const rows = await Promise.all(agents.map(async p => {
    const st = await captureState(p.id);
    const meta = tracker ? tracker.update(p.id, st.kind, now) : {};
    const row = {
      id: p.id, session: p.session, agent: p.agent, state: st.kind, cwd: p.cwd,
      ...(meta.stateSince ? { stateSince: meta.stateSince } : {}),
      ...(meta.prevState ? { prevState: meta.prevState } : {}),
      ...(st.mode ? { mode: st.mode } : {}),
    };
    if (st.kind === 'menu') {
      const menu = network.sanitizeMenu(st);
      if (menu) row.menu = menu;
    }
    return row;
  }));
  if (tracker) tracker.prune(agents.map(p => p.id));
  return rows;
}

async function discoverMembers(foregroundOnly = false, options = {}) {
  const [agents, mailboxes] = await Promise.all([
    agentRows(foregroundOnly, options.tracker || null),
    mailboxRows(readMailboxes(HOME)),
  ]);
  const inboxes = inboxRows(HOME, options.inboxes || []);
  const caps = network.readPolicy(options.cliDefaults || {});
  return {
    agents, mailboxes,
    ...(inboxes.length ? { inboxes } : {}),
    caps, version: network.PROTOCOL_VERSION,
  };
}

function readLogTail(file, maxBytes) {
  const st = fs.statSync(file);
  if (st.size <= maxBytes) return fs.readFileSync(file, 'utf8');
  const fd = fs.openSync(file, 'r');
  try {
    const start = Math.max(0, st.size - maxBytes);
    const buf = Buffer.allocUnsafe(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    // 跳过首条可能从字节中间截断的残行
    const nl = text.indexOf('\n');
    return nl >= 0 ? text.slice(nl + 1) : '';
  } finally {
    fs.closeSync(fd);
  }
}

function readLocalLogs(limit = 150, opts = {}) {
  const max = Math.max(1, Math.min(500, Number(limit) || 150));
  const since = typeof opts?.since === 'string' ? opts.since.trim() : '';
  let raw = '';
  try {
    // 常规文件全读；超过 2MB 时按尾部窗口读取避免阻塞事件循环
    raw = readLogTail(LOG, 2 * 1024 * 1024);
  } catch { return []; }
  const lines = raw.trim().split('\n').filter(Boolean);
  const out = [];
  if (since) {
    for (let i = lines.length - 1; i >= 0 && out.length < max; i--) {
      try {
        const o = JSON.parse(lines[i]);
        if (!o || typeof o !== 'object') continue;
        if (typeof o.ts === 'string' && o.ts && o.ts < since) break;
        out.push(o);
      } catch { /* 忽略损坏行 */ }
    }
    out.reverse();
    return out;
  }
  for (let i = Math.max(0, lines.length - max); i < lines.length; i++) {
    try {
      const o = JSON.parse(lines[i]);
      if (o && typeof o === 'object') out.push(o);
    } catch { /* 忽略损坏行 */ }
  }
  return out;
}

const STATUS_RANK = { queued: 1, error: 2, cancelled: 3, timeout: 3, gone: 3, sent: 4 };
function isHumanTarget(to, toName, inbox) {
  if (inbox === HUMAN_INBOX || to === HUMAN_INBOX || toName === HUMAN_INBOX) return true;
  const s = String(toName || to || '');
  return s.endsWith('/' + HUMAN_INBOX);
}
function formatAddr(addr, machineNames) {
  const s = String(addr || '');
  const idx = s.indexOf('/');
  if (idx > 0) {
    const host = s.slice(0, idx);
    if (machineNames && machineNames[host]) return machineNames[host] + '/' + s.slice(idx + 1);
  }
  return s;
}

function mergeBridgeLogs(sources, machineNames = {}, limit = 200) {
  const byId = new Map();
  let anon = 0;
  for (const src of sources || []) {
    const mName = src.machineName || src.machineId || '';
    for (const e of src.entries || []) {
      if (!e || typeof e !== 'object') continue;
      const key = e.id ? String(e.id) : `anon-${++anon}`;
      const ts = String(e.ts || '');
      const status = String(e.status || 'sent');
      const rank = STATUS_RANK[status] || 2;
      const prev = byId.get(key);
      if (!prev) {
        byId.set(key, {
          id: e.id || key,
          ts,
          queuedTs: status === 'queued' ? ts : '',
          from: String(e.from || ''),
          fromLabel: formatAddr(e.from, machineNames),
          to: String(e.to || ''),
          toName: String(e.toName || e.to || ''),
          toLabel: formatAddr(e.toName || e.to, machineNames),
          toSession: String(e.toSession || ''),
          kind: String(e.kind || 'note'),
          re: String(e.re || ''),
          body: String(e.body || ''),
          status,
          rank,
          waitedMs: Number(e.waitedMs) || 0,
          error: String(e.error || ''),
          lastState: String(e.lastState || ''),
          isHuman: isHumanTarget(e.to, e.toName, e.inbox),
          machines: mName ? [mName] : [],
        });
      } else {
        if (mName && !prev.machines.includes(mName)) prev.machines.push(mName);
        if (isHumanTarget(e.to, e.toName, e.inbox)) prev.isHuman = true;
        if (status === 'queued' && (!prev.queuedTs || (ts && ts < prev.queuedTs))) prev.queuedTs = ts;
        if (rank > prev.rank || (rank === prev.rank && ts > prev.ts)) {
          prev.status = status;
          prev.rank = rank;
          if (ts) prev.ts = ts;
          if (Number(e.waitedMs) > 0) prev.waitedMs = Number(e.waitedMs);
          if (e.error) prev.error = String(e.error);
          if (e.lastState) prev.lastState = String(e.lastState);
        }
        // 跨机消息发件机记的是「人类名→目标机器/目标」，收件机记的是「机器ID/发件→本机名」，合并两边信息
        const curFrom = String(e.from || '');
        if (curFrom.includes('/') && !prev.from.includes('/')) {
          prev.from = curFrom;
          prev.fromLabel = formatAddr(curFrom, machineNames);
        }
        const curTo = String(e.toName || e.to || '');
        if (curTo.includes('/') && !prev.toName.includes('/')) {
          prev.toName = curTo;
          prev.toLabel = formatAddr(curTo, machineNames);
        }
        if (!prev.body && e.body) prev.body = String(e.body);
      }
    }
  }
  const list = [...byId.values()].map(({ rank, ...item }) => item);
  list.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  return list.slice(0, Math.max(1, Math.min(500, Number(limit) || 200)));
}

function createNodeHandlers(cliDefaults = {}) {
  return {
    manage: (method, data) => {
      if (!network.readPolicy(cliDefaults).manage) {
        throw new Error('目标机未开启远程会话管理，请运行 agbridge up --allow-manage 或在终端页权限设置中勾选');
      }
      return manageSession(method, data, true);
    },
    approve: async (data) => {
      const policy = network.readPolicy(cliDefaults);
      if (!policy.approve && !policy.control) {
        throw new Error('目标机未开启跨机审批权限，请在目标机终端页「房间与权限」中勾选');
      }
      const target = String(data?.target || '');
      if (!/^%\d+$/.test(target)) throw new Error('无效的目标窗格');
      const live = (await panes(true)).find(p => p.id === target && p.agent);
      if (!live) throw new Error('目标窗格不存在或当前不是运行中的 agent');
      const st = await captureState(target);
      if (st.kind !== 'menu') throw new Error('目标窗格已不在审批/提问菜单状态');
      if (data?.expectedQuestion && st.question && String(data.expectedQuestion) !== String(st.question)) {
        throw new Error('审批菜单内容已变化，请刷新后再确认');
      }
      if (st.nav) {
        const idx = Number(data?.choice);
        if (!Number.isInteger(idx) || idx < 0 || idx >= st.options.length) throw new Error('无效的菜单选项');
        const cur = st.options.find(o => o.sel)?.i ?? 0;
        const diff = idx - cur;
        const keys = [];
        for (let k = 0; k < Math.abs(diff) && keys.length < 23; k++) keys.push(diff > 0 ? 'Down' : 'Up');
        keys.push('Enter');
        for (const k of keys) await tmux(['send-keys', '-t', target, k]);
      } else {
        const choice = String(data?.choice ?? '');
        const opt = st.options.find(o => String(o.n) === choice);
        if (!opt) throw new Error('无效的菜单选项');
        await tmux(['send-keys', '-t', target, '-l', '--', String(opt.n)]);
        if (st.enter) {
          await sleep(100);
          await tmux(['send-keys', '-t', target, 'Enter']);
        }
      }
      return { ok: true };
    },
    capture: async (data) => {
      if (!network.readPolicy(cliDefaults).control) {
        throw new Error('目标机未开启跨机查看终端权限，请在目标机终端页「房间与权限」中勾选');
      }
      const target = String(data?.target || '');
      if (!/^%\d+$/.test(target)) throw new Error('无效的目标窗格');
      let lines = Number(data?.lines || 200);
      if (!Number.isFinite(lines)) lines = 200;
      lines = Math.max(50, Math.min(1000, Math.round(lines)));
      const vis = await tmux(['capture-pane', '-p', '-e', '-t', target]);
      const state = paneState(vis);
      const text = await tmux(['capture-pane', '-p', '-e', '-t', target, '-S', '-' + lines]);
      return { text, state };
    },
    input: async (data) => {
      if (!network.readPolicy(cliDefaults).control) {
        throw new Error('目标机未开启跨机终端控制权限，请在目标机终端页「房间与权限」中勾选');
      }
      const target = String(data?.target || '');
      const text = typeof data?.text === 'string' ? data.text : '';
      const keys = Array.isArray(data?.keys) ? data.keys.map(String) : [];
      if (!/^%\d+$/.test(target) || text.length > MAX_LEN || keys.length > 24 ||
          keys.some(k => !TMUX_KEYS.has(k)) || (!text && !keys.length)) {
        throw new Error('无效的按键输入请求');
      }
      if (text && text.length <= 3 && !/[\r\n]/.test(text)) {
        await tmux(['send-keys', '-t', target, '-l', '--', text]);
      } else if (text) {
        await tmuxPaste(target, text);
      }
      if (text && keys.length) await sleep(200);
      for (const k of keys) await tmux(['send-keys', '-t', target, k]);
      return { ok: true };
    },
    logs: async (data) => {
      if (!network.readPolicy(cliDefaults).logs) {
        throw new Error('目标机未共享通信记录');
      }
      const limit = Math.max(1, Math.min(300, Number(data?.limit) || 100));
      const since = typeof data?.since === 'string' ? data.since.slice(0, 40) : '';
      return { entries: readLocalLogs(limit, { since }), incremental: !!since };
    },
    cancel: async (data) => {
      const id = String(data?.id || '').trim();
      if (!MSG_ID_RE.test(id)) throw new Error('无效的消息编号');
      return cancelDelivery(id);
    },
  };
}

async function collectListData(extraInboxes = []) {
  const machines = [], members = [];
  function add(node, prefix, machineId) {
    for (const p of node.agents) members.push({ type: 'tmux', address: prefix + p.id, name: p.session,
      agent: p.agent, state: p.state, cwd: p.cwd, machineId });
    for (const p of node.mailboxes ?? []) members.push({ type: 'mailbox', address: prefix + p.name, name: p.name,
      agent: 'firekeeper', state: p.state, machineId });
    for (const p of node.inboxes ?? []) members.push({ type: 'inbox', address: prefix + p.name, name: p.name,
      agent: 'inbox', state: p.state, unread: p.unread ?? 0, machineId });
  }
  let error, haveLocal = false;
  let localOnline = true;
  try {
    const config = network.readConfig();
    const id = config ? network.machineId(config.key) : null;
    add(await discoverMembers(false, { inboxes: extraInboxes }), '', id);
    haveLocal = true;
    if (config) {
      const nodes = await network.call(config, 'list').catch(e => { throw new Error('中转不可达：' + e.message); });
      for (const node of nodes) {
        const local = node.id === id;
        const host = nodes.filter(n => n.name === node.name).length > 1 ? node.id : node.name;
        machines.push({ id: node.id, name: node.name, local });
        if (!local) add(node, host + '/', node.id);
      }
      localOnline = machines.some(n => n.local);
    }
  } catch (e) {
    if (!haveLocal) throw e;
    error = e.message;
  }
  return { machines, members, error, localOnline };
}

async function cmdList(opt) {
  let result;
  try {
    result = await collectListData();
  } catch (e) {
    if (!opt.json) throw e;
    console.log(JSON.stringify({ machines: [], members: [], error: e.message }));
    process.exitCode = 1;
    return;
  }
  const { machines, members, error, localOnline } = result;
  if (error) process.exitCode = 1;
  if (opt.json) {
    const out = { machines, members };
    if (error !== undefined) out.error = error;
    console.log(JSON.stringify(out));
    return;
  }
  for (const node of machines) console.log(`${node.name}  ${node.id}  在线${node.local ? '（本机）' : ''}`);
  if (!localOnline && !error && machines.length >= 0 && network.readConfig()) {
    console.error('本机尚未上线，运行 agbridge up');
  }
  if (error) console.error(error);
  if (!members.length) { console.log('没有找到 agent 窗格'); return; }
  const rows = members.map(p => {
    if (p.type === 'tmux') {
      return [p.address, p.name, p.agent, p.state, p.cwd, p.address === process.env.TMUX_PANE ? '← 我' : ''];
    }
    if (p.type === 'inbox') {
      const st = (p.state === 'online' ? '在线' : '离线') + (p.unread > 0 ? ` (${p.unread}未读)` : '');
      return [p.address, '', p.agent, st, '', ''];
    }
    return [p.address, '', p.agent, p.state === 'online' ? '在线' : '离线', '', ''];
  });
  const w = rows.reduce((a, r) => r.map((c, i) => Math.max(a[i] || 0, String(c).length)), []);
  for (const r of rows) console.log(r.map((c, i) => String(c).padEnd(w[i])).join('  ').trimEnd());
}

async function startSession(session, agent, directory, remote) {
  if (!START_AGENTS.has(agent)) throw new Error('只支持启动 claude、codex 或 agy');
  if (typeof directory !== 'string' || !directory || /[\x00-\x1f\x7f]/.test(directory)) {
    throw new Error('请指定有效的工作目录');
  }
  const homeRelative = directory === '~' || directory.startsWith('~/');
  if (remote && !homeRelative && !path.isAbsolute(directory)) {
    throw new Error('跨机启动请指定目标机的绝对路径或 ~/目录');
  }
  const cwd = path.resolve(homeRelative ? path.join(os.homedir(), directory.slice(1)) : directory);
  try {
    if (!fs.statSync(cwd).isDirectory()) throw new Error('not a directory');
  } catch { throw new Error('目录不存在或不可访问：' + cwd); }

  // PATH 的相对项按 agbridge 自己的目录解析，目标目录无法改变 tmux 或 agent 的查找结果。
  const binDirs = (process.env.PATH ?? '/usr/bin:/bin').split(path.delimiter).map(dir => path.resolve(dir));
  const installed = binDirs.some(dir => {
    const bin = path.join(dir, agent);
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return fs.statSync(bin).isFile();
    } catch { return false; }
  });
  if (!installed) throw new Error('目标机的 PATH 中找不到 ' + agent);

  // tmux 继承客户端 cwd。工作目录经 execFile 传入，避免被 tmux -c 当成格式串展开。
  const env = { ...process.env, PATH: binDirs.join(path.delimiter) };
  const pane = (await tmux(['new-session', '-d', '-s', session, '-P', '-F', '#{pane_id}',
    '--', '/bin/sh', '-c', 'exec ' + agent,
    ';', 'set-option', '-t', `=${session}:`, MANAGED_OPTION, '1'], { cwd, env })).trim();

  // send 在收件机即时查窗格，等到前台进程出现即可投递，无需等目录心跳。
  const deadline = Date.now() + 3000;
  do {
    const current = (await panes(true)).find(p => p.id === pane && p.session === session);
    if (!current) throw new Error(`${agent} 启动后已退出：${session}`);
    if (current.agent === agent) return { pane, ready: true };
    await sleep(100);
  } while (Date.now() < deadline);
  return { pane, ready: false };
}

async function stopSession(session) {
  // 在一条 tmux 命令中检查标记并关闭，完整会话名后加 : 指向其活动窗格。
  const managed = `#{&&:#{==:#{session_name},${session}},#{==:#{${MANAGED_OPTION}},1}}`;
  const result = await tmux(['if-shell', '-F', '-t', `=${session}:`, managed,
    `kill-session -t =${session}`, 'display-message -p missing']).catch(e => {
    if (!NO_TMUX_SERVER.test(e.message)) throw e;
    return 'missing';
  });
  if (result.trim() === 'missing') throw new Error('找不到由 agbridge 启动的会话：' + session);
  return true;
}

async function manageSession(method, { session, agent, cwd }, remote = false) {
  if (typeof session !== 'string' || !SESSION_NAME.test(session)) {
    throw new Error('会话名限 1–50 位字母、数字、下划线或连字符，首位不能是连字符');
  }
  return method === 'start' ? startSession(session, agent, cwd, remote) : stopSession(session);
}

async function cmdSession(opt) {
  const [method, target, agent, cwd] = opt._;
  const start = method === 'start';
  if (opt._.length !== (start ? 4 : 2)) {
    throw new Error(start ? '用法：agbridge start <[机器/]会话> <claude|codex|agy> <目录>' :
      '用法：agbridge stop <[机器/]会话>');
  }
  const parts = target.split('/');
  const session = parts.pop();
  const [host] = parts;
  if (parts.length > 1 || host === '' || !session) throw new Error('会话地址格式为 会话名 或 机器/会话名');
  const data = { session, agent, cwd };
  let result;
  if (host) {
    const config = network.readConfig();
    if (!config) throw new Error('请先运行 agbridge join 加入网络');
    result = await network.call(config, method, { ...data, key: config.key, host });
  } else {
    result = await manageSession(method, data);
  }
  if (start) {
    const address = host ? host + '/' + result.pane : result.pane;
    console.log(`${result.ready ? '已启动' : '会话已创建，等待 agent 启动'} ${target} (${address})`);
  } else console.log('已关闭 ' + target);
}

async function sendBridgeMessage({ to, kind = 'note', re = '', body = '', from = 'human', now = false, sync = false }) {
  if (!to || !KINDS.has(kind)) throw new Error('无效的收件人或消息类型');
  if (kind === 'reply' && !/^[\w.-]+-\d+$/.test(re)) throw new Error('reply 需要有效的被回复编号');
  const text = String(body || '').trim();
  if (!text) throw new Error('正文为空');
  if (text.length > MAX_LEN) throw new Error(`正文超过 ${MAX_LEN} 字`);
  const sender = String(from || 'human').trim() || 'human';
  if (to.includes('/')) {
    const config = network.readConfig();
    if (!config) throw new Error('本机尚未加入跨机房间');
    const [host, target, ...extra] = to.split('/');
    if (!host || !target || extra.length) throw new Error('跨机地址格式为 机器/agent');
    const id = 'net-' + crypto.randomBytes(8).readBigUInt64BE().toString();
    const message = { id, from: sender, kind, re: kind === 'reply' ? re : '', body: text };
    const { status } = await network.call(config, 'send', {
      key: config.key, host, target, message, sync: !!sync, now: !!now,
    });
    logLine({ ...message, from: sender, toName: to, status });
    return { status, id, to };
  }
  if (to === HUMAN_INBOX) {
    const id = nextSeq(sender);
    const { status } = deliverHuman({ id, from: sender, kind, re: kind === 'reply' ? re : '', body: text });
    return { status, id, to: HUMAN_INBOX };
  }
  const mailboxes = readMailboxes(HOME);
  const inboxes = readInboxes(HOME);
  const all = await panes();
  const mailbox = resolveMailbox(mailboxes, all, to);
  if (mailbox) {
    const id = 'mail-' + BigInt('0x' + crypto.randomBytes(12).toString('hex'));
    const { status } = await deliverMailbox(mailbox, { id, from: sender, kind, re: kind === 'reply' ? re : '', body: text });
    return { status, id, to };
  }
  const inbox = resolveInbox(inboxes, all, to);
  if (inbox) {
    const id = nextSeq(sender);
    const { status } = deliverInbox(inbox.name, { id, from: sender, kind, re: kind === 'reply' ? re : '', body: text });
    return { status, id, to: inbox.name };
  }
  const dst = resolveTo(all, to, '');
  const id = nextSeq(sender);
  const m = { id, from: sender, to: dst.id, toName: nameOf(all, dst), toSession: dst.session,
    kind, re: kind === 'reply' ? re : '', body: text };
  const { status } = await dispatch(m, { now: !!now, sync: !!sync });
  return { status, id, to: dst.session };
}

async function cmdSend(opt) {
  const [, to = null, kind, ...rest] = opt._;
  let id = null;
  const print = (status, human) => console.log(opt.json ? JSON.stringify({ status, id, to }) : human);
  try {
    if (!to || !KINDS.has(kind)) throw new Error('用法：agbridge send <to> ask|note "正文" | send <to> reply <re-id> "正文"');
    let re = '';
    if (kind === 'reply') {
      re = rest.shift() || '';
      if (!/^[\w.-]+-\d+$/.test(re)) throw new Error('reply 要带被回复的消息编号，如 codex-12');
    }
    const body = readBody(opt, rest).trim();
    if (!body) throw new Error('正文为空');
    if (body.length > MAX_LEN) throw new Error(`正文超过 ${MAX_LEN} 字`);
    const mailboxes = readMailboxes(HOME);
    const inboxes = readInboxes(HOME);
    const mailboxSender = mailboxes.some(p => p.name === opt.from) || inboxes.some(p => p.name === opt.from);
    const config = to.includes('/') ? network.readConfig() : null;
    const needPanes = (!config && to !== HUMAN_INBOX) || (process.env.TMUX_PANE && !mailboxSender);
    const all = needPanes ? await panes() : [];
    const me = whoAmI(all, opt, mailboxSender);
    const from = opt.from || me.pane || me.name;
    if (config) {
      const [host, target, ...extra] = to.split('/');
      if (!host || !target || extra.length) throw new Error('跨机地址格式为 机器/agent');
      id = 'net-' + crypto.randomBytes(8).readBigUInt64BE().toString();
      const message = { id, from, kind, re, body };
      const { status } = await network.call(config, 'send', { key: config.key, host, target, message,
        sync: !!opt.sync, now: !!opt.now });
      logLine({ ...message, from: me.name, toName: to, status });
      print(status, `${status === 'sent' ? '已送达' : '已排队'} #${id} → ${to}`);
      return;
    }
    if (to === HUMAN_INBOX) {
      id = nextSeq(me.name);
      const { status } = deliverHuman({ id, from: me.name, kind, re, body });
      print(status, `已送达 #${id} → human（控制台收件箱）`);
      return;
    }
    const mailbox = resolveMailbox(mailboxes, all, to);
    if (mailbox) {
      id = 'mail-' + BigInt('0x' + crypto.randomBytes(12).toString('hex'));
      const { status } = await deliverMailbox(mailbox, { id, from, kind, re, body });
      print(status, `已送达 #${id} → ${to}`);
      return;
    }
    const inbox = resolveInbox(inboxes, all, to);
    if (inbox) {
      id = nextSeq(me.name);
      const { status } = deliverInbox(inbox.name, { id, from, kind, re, body });
      print(status, `已送达 #${id} → ${inbox.name}（收件箱）`);
      return;
    }
    const dst = resolveTo(all, to, me.pane);
    id = nextSeq(me.name);
    const m = { id, from: me.name, to: dst.id, toName: nameOf(all, dst), toSession: dst.session, kind, re, body };
    const { status } = await dispatch(m, opt);
    print(status, `${status === 'sent' ? '已送达' : '已排队，空闲后自动送达'} #${id} → ${dst.session} (${dst.id})`);
  } catch (e) {
    if (!opt.json) throw e;
    console.log(JSON.stringify({ status: 'error', id, to, error: e.message }));
    process.exitCode = 1;
  }
}

async function deliverMailbox(mailbox, { id, from, kind, re, body }) {
  const mail = { id, from, to: mailbox.name, kind, body };
  if (re) mail.replyTo = re;
  const entry = { ...mail, toName: mailbox.name, re };
  let receipt;
  try { receipt = await submitMail(mailbox.socket, mail); }
  catch (e) { logLine({ ...entry, status: 'error', error: e.message }); throw e; }
  logLine({ ...entry, status: 'sent', receipt });
  return { status: 'sent' };
}

function deliverInbox(inboxName, { id, from, kind, re, body }) {
  const envText = envelope({ id, from, toName: inboxName, kind, re, body });
  const result = receiveInbox(HOME, inboxName, { id, from, kind, re: re || '', body, envelope: envText });
  logLine({ id, from, to: inboxName, toName: inboxName, kind, re: re || '', body, status: 'sent', inbox: inboxName, receipt: result.status });
  return { status: 'sent', receipt: result.status };
}

async function dispatch(m, opt) {
  const st = await stateOf(m.to);
  if (st === 'idle' || st === 'gone' || opt.now || opt.sync) {
    await deliver(m, opt);
    return { status: 'sent' };
  }
  const child = spawn(process.execPath, [__filename, '--deliver', JSON.stringify(m)],
    { detached: true, stdio: 'ignore' });
  await require('node:events').once(child, 'spawn');
  child.unref();
  logLine({ ...m, status: 'queued', lastState: st });
  return { status: 'queued' };
}

// Keep each remote envelope and its Enter together, including when several callers
// find the same pane idle simultaneously. The node owns its in-memory queue.
const remoteTails = new Map();
async function dispatchRemote(m, opt) {
  const start = Date.now();
  const previous = remoteTails.get(m.to);
  const state = previous ? Promise.resolve('queued') : stateOf(m.to);
  const background = state.then(st => !opt.sync && (Boolean(previous) || (!opt.now && st !== 'idle' && st !== 'gone')));
  const done = (async () => {
    if (await background) logLine({ ...m, status: 'queued', lastState: await state });
    if (previous) await previous;
    await deliver(m, opt, start);
  })();
  const tail = done.catch(e => {
    console.error(`#${m.id} 投递失败：${e.message}`);
  }).finally(() => { if (remoteTails.get(m.to) === tail) remoteTails.delete(m.to); });
  remoteTails.set(m.to, tail);
  if (await background) return { status: 'queued' };
  await done;
  return { status: 'sent' };
}

async function receiveRemote({ sender, target, message, now, sync }, selfId) {
  const { id, from, kind, re, body } = message;
  if (!/^[a-f0-9]{24}$/.test(sender) || !/^net-\d+$/.test(id) || typeof from !== 'string'
      || !/^[^\s/[\]\x00-\x1f\x7f]{1,128}$/u.test(from) || !KINDS.has(kind)
      || (kind === 'reply' ? !/^[\w.-]+-\d+$/.test(re) : re !== '')
      || typeof body !== 'string' || !body.trim() || body.length > MAX_LEN
      || /[\x00-\x08\x0b-\x1f\x7f]/.test(body.replace(/\r\n/g, '\n'))) {
    throw new Error('无效的跨机消息');
  }
  const messageData = { id, from: sender + '/' + from, kind, re, body: body.replace(/\r\n/g, '\n') };
  if (target === HUMAN_INBOX) return deliverHuman(messageData);
  const all = await panes(true);
  const mailbox = resolveMailbox(readMailboxes(HOME), all, target);
  if (mailbox) return deliverMailbox(mailbox, messageData);
  const inbox = resolveInbox(readInboxes(HOME), all, target);
  if (inbox) return deliverInbox(inbox.name, messageData);
  const agents = all.filter(p => p.agent);
  const dst = resolveTo(agents, target, sender === selfId ? from : '');
  return dispatchRemote({ ...messageData, to: dst.id, toSession: dst.session, toName: nameOf(agents, dst),
    remotePane: dst.identity }, { now, sync });
}

async function cmdLog(opt) {
  let lines = [];
  try { lines = fs.readFileSync(LOG, 'utf8').trim().split('\n'); } catch { /* 无记录 */ }
  let filter = opt.for || '';
  if (opt.me) {
    const all = opt.from || !process.env.TMUX_PANE ? [] : await panes();
    filter = whoAmI(all, opt).name;
  }
  const n = +opt._[1] || 20;
  const filtered = [];
  for (const l of lines) {
    try {
      const o = JSON.parse(l);
      if (filter) {
        if (o.from !== filter && o.toName !== filter && o.toSession !== filter && o.to !== filter) continue;
      }
      filtered.push(o);
    } catch { if (!filter) filtered.push(l); }
  }
  for (const o of filtered.slice(-n)) {
    if (typeof o === 'string') { console.log(o); continue; }
    const first = String(o.body || '').split('\n')[0].slice(0, 60);
    console.log(`${o.ts}  ${o.status.padEnd(6)}  #${o.id}  ${o.from}→${o.toName}  ${o.kind}${o.re ? ' re=' + o.re : ''}  ${first}`);
  }
}

async function cmdInbox(opt) {
  const [, sub = 'list', ...rest] = opt._;
  if (sub === 'add' || sub === 'open') {
    const name = rest[0];
    if (!name) throw new Error('用法：agbridge inbox add <名称>');
    const rec = registerInbox(HOME, name);
    if (opt.json) console.log(JSON.stringify({ ok: true, inbox: rec }));
    else console.log(`已登记收件箱：${name}`);
    return;
  }
  if (sub === 'rm' || sub === 'remove' || sub === 'del') {
    const name = rest[0];
    if (!name) throw new Error('用法：agbridge inbox rm <名称> [--purge]');
    const removed = unregisterInbox(HOME, name, { purge: !!opt.purge });
    if (opt.json) console.log(JSON.stringify({ ok: true, name, removed, purged: !!opt.purge }));
    else console.log(removed ? `已移除收件箱：${name}` : `收件箱不存在：${name}`);
    return;
  }
  if (sub === 'list' || sub === 'ls') {
    const rows = inboxRows(HOME);
    if (opt.json) { console.log(JSON.stringify({ inboxes: rows })); return; }
    if (!rows.length) { console.log('还没有登记收件箱，用 agbridge inbox add <名称> 创建'); return; }
    for (const r of rows) console.log(`${r.name}  在线  未读 ${r.unread}`);
    return;
  }
  if (sub === 'pull' || sub === 'read') {
    const name = rest[0];
    if (!name) throw new Error('用法：agbridge inbox pull <名称> [--ack] [--all] [--wait <秒>] [--json]');
    const waitSec = Number(opt.wait || 0);
    if (!opt.all && waitSec > 0) await waitForInbox(HOME, name, waitSec);
    const result = pullInbox(HOME, name, { all: !!opt.all, ack: !!opt.ack, limit: Number(opt.limit || 100) });
    if (opt.json) { console.log(JSON.stringify(result)); return; }
    if (!result.messages.length) return;
    console.log(result.messages.map(m => m.envelope || envelope({ ...m, toName: m.to })).join('\n\n'));
    return;
  }
  if (sub === 'ack') {
    const [name, ...ids] = rest;
    if (!name || (!opt.all && !ids.length)) throw new Error('用法：agbridge inbox ack <名称> <消息编号...|--all>');
    const result = ackInbox(HOME, name, { ids, all: !!opt.all });
    if (opt.json) console.log(JSON.stringify(result));
    else console.log(`已确认 ${result.acked} 条，剩余未读 ${result.unread} 条`);
    return;
  }
  throw new Error('用法：agbridge inbox <add|rm|list|pull|ack> ...');
}

async function main() {
  const opt = parseArgs(process.argv.slice(2));
  if (opt.deliver) { await deliver(JSON.parse(opt._[0]), {}); return; } // 后台排队子进程入口
  const cmd = opt._[0];
  if (cmd === 'relay') return network.relay(Number(opt._[1] ?? 7432));
  if (cmd === 'invite') { console.log(network.invite()); return; }
  if (cmd === 'join') {
    let address = opt._[1];
    let name = opt._[2] || os.hostname();
    let group = opt.group || '';
    if (opt.room) {
      const parsed = network.parseRoomCode(opt.room);
      address = parsed.address;
      group = parsed.group;
      if (opt._[1] && !opt._[2]) name = opt._[1];
    }
    if (!address) throw new Error('用法：agbridge join <中转地址:端口> [机器名] | agbridge join --room <地址:端口#加入码> [机器名]');
    if (!group) {
      if (process.stdin.isTTY) process.stderr.write('输入中转机 agbridge invite 给出的加入码：');
      const input = require('node:readline').createInterface({ input: process.stdin, terminal: false });
      try { for await (const line of input) { group = line.trim(); break; } } finally { input.close(); }
    }
    console.log('本机 ID：' + (await network.join(address, name, group, { replace: !!opt.replace })) + '。运行 agbridge up 上线。');
    return;
  }
  if (cmd === 'up') {
    const config = network.readConfig();
    if (!config) throw new Error('请先运行 agbridge join <中转地址:端口> [机器名]');
    const cliDefaults = {};
    if (opt['allow-manage']) cliDefaults.manage = true;
    if (opt['allow-approve']) cliDefaults.approve = true;
    if (opt['allow-control']) cliDefaults.control = true;
    const extraInboxes = parseInboxOption(opt.inbox);
    for (const name of extraInboxes) registerInbox(HOME, name);
    const tracker = createStateTracker();
    const handlers = createNodeHandlers(cliDefaults);
    const abort = new AbortController();
    const nodeStatus = { online: false, id: network.machineId(config.key), name: config.name, error: '' };
    handlers.signal = abort.signal;
    handlers.onStatus = (st) => {
      nodeStatus.online = !!st.online;
      if (st.id) nodeStatus.id = st.id;
      nodeStatus.error = st.error || '';
    };
    let httpBox = null;
    if (opt.http !== undefined) {
      const httpPort = opt.http === true ? DEFAULT_HTTP_PORT : Number(opt.http);
      const token = typeof opt.token === 'string' ? opt.token : (process.env.AGBRIDGE_HTTP_TOKEN || '');
      httpBox = await startInboxHttpServer({
        stateDir: HOME,
        port: httpPort,
        token,
        extraInboxes,
        getStatus: () => ({ ...nodeStatus }),
        onList: () => collectListData(extraInboxes),
        onSend: (payload) => sendBridgeMessage({
          to: payload?.to,
          kind: payload?.kind || 'note',
          re: payload?.re || '',
          body: payload?.body || '',
          from: payload?.from || extraInboxes[0] || 'human',
          now: !!payload?.now,
          sync: !!payload?.sync,
        }),
      });
      console.log(`本机收件箱 HTTP 已启动：http://127.0.0.1:${httpBox.port}` +
        (extraInboxes.length ? `（收件箱：${extraInboxes.join(', ')}）` : ''));
    }
    const shutdown = () => {
      abort.abort();
      if (httpBox && httpBox.server) httpBox.server.close();
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    try {
      return await network.runNode(config, () => discoverMembers(true, { tracker, cliDefaults, inboxes: extraInboxes }),
        receiveRemote, handlers.manage, handlers);
    } finally {
      if (httpBox && httpBox.server && httpBox.server.listening) httpBox.server.close();
    }
  }
  if (cmd === 'inbox') return cmdInbox(opt);
  if (cmd === 'list' || cmd === 'ls') return cmdList(opt);
  if (cmd === 'send') return cmdSend(opt);
  if (cmd === 'start' || cmd === 'stop') return cmdSession(opt);
  if (cmd === 'cancel') {
    const targetId = opt._[1];
    if (!targetId) throw new Error('用法：agbridge cancel <消息编号>');
    cancelDelivery(targetId);
    console.log(`已取消排队 #${targetId}`);
    return;
  }
  if (cmd === 'log') return cmdLog(opt);
  console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 20).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
  process.exitCode = cmd ? 1 : 0;
}

if (require.main === module) main().catch((e) => { console.error(String(e.message || e)); process.exit(1); });
module.exports = {
  envelope, resolveTo, parseArgs, nameOf,
  createStateTracker, discoverMembers, receiveRemote, createNodeHandlers,
  readLocalLogs, mergeBridgeLogs, sendBridgeMessage,
  cancelDelivery, isCancelled, deliverHuman, deliverInbox, collectListData,
};
