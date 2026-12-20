'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const { promisify } = require('node:util');
const { setTimeout: sleep } = require('node:timers/promises');
const { makeRelay, formatRoomCode } = require('../tools/bridge-network');
const { startInboxHttpServer, registerInbox, receiveInbox } = require('../tools/bridge-inboxes');

const cli = path.join(__dirname, '../tools/bridge.js');
const exec = promisify(execFile);

function httpRequest(port, method, reqPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: {
        ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch { /* non-json */ }
        resolve({ status: res.statusCode, raw, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agb-inbox-'));
  const cleanups = [() => fs.rmSync(dir, { recursive: true, force: true })];
  t.after(async () => {
    for (const fn of cleanups.reverse()) await fn();
  });

  function node(name) {
    const stateDir = path.join(dir, name);
    const bin = path.join(stateDir, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    const env = { ...process.env, PATH: bin, AGBRIDGE_DIR: stateDir, TMUX: '', TMUX_PANE: '' };
    function run(...args) {
      return exec(process.execPath, [cli, ...args], { env, timeout: 15000 });
    }
    return { name, stateDir, env, run };
  }

  return { dir, node, cleanups };
}

async function until(check, label = '条件超时') {
  const deadline = Date.now() + 12000;
  while (!await check()) {
    if (Date.now() >= deadline) throw new Error(label);
    await sleep(100);
  }
}

test('通用收件箱本地登记、发信、拉取、去重确认及命名校验', async t => {
  const { node } = makeFixture(t);
  const local = node('local');

  await local.run('inbox', 'add', 'fk-workbench');
  await assert.rejects(local.run('inbox', 'add', 'human'), /无效的收件箱名称/);
  await assert.rejects(local.run('inbox', 'add', 'firekeeper-x'), /无效的收件箱名称/);
  await assert.rejects(local.run('inbox', 'add', '../escape'), /无效的收件箱名称/);

  const sendRes = JSON.parse((await local.run('send', 'fk-workbench', 'ask', '请检查 P2-2', '--from', 'chuyu', '--json')).stdout);
  assert.equal(sendRes.status, 'sent');
  assert.equal(sendRes.to, 'fk-workbench');

  const listed = JSON.parse((await local.run('list', '--json')).stdout);
  assert.equal(listed.members.length, 1);
  assert.equal(listed.members[0].type, 'inbox');
  assert.equal(listed.members[0].name, 'fk-workbench');
  assert.equal(listed.members[0].unread, 1);

  const peek = JSON.parse((await local.run('inbox', 'pull', 'fk-workbench', '--json')).stdout);
  assert.equal(peek.unread, 1);
  assert.equal(peek.messages.length, 1);
  assert.equal(peek.messages[0].body, '请检查 P2-2');
  assert.match(peek.messages[0].envelope, /^\[bridge #chuyu-1 from=chuyu to=fk-workbench kind=ask\]/);

  const pulled = JSON.parse((await local.run('inbox', 'pull', 'fk-workbench', '--ack', '--json')).stdout);
  assert.equal(pulled.messages.length, 1);
  assert.equal(pulled.unread, 0);

  const empty = JSON.parse((await local.run('inbox', 'pull', 'fk-workbench', '--json')).stdout);
  assert.equal(empty.messages.length, 0);
  assert.equal(empty.unread, 0);

  const all = JSON.parse((await local.run('inbox', 'pull', 'fk-workbench', '--all', '--json')).stdout);
  assert.equal(all.messages.length, 1);

  await local.run('inbox', 'rm', 'fk-workbench', '--purge');
  const afterRm = JSON.parse((await local.run('inbox', 'list', '--json')).stdout);
  assert.deepEqual(afterRm.inboxes, []);
});

test('跨机收件箱与本机回环 HTTP 端口完整闭环（含长轮询与双向回信）', async t => {
  const { node, cleanups } = makeFixture(t);
  const group = crypto.randomBytes(32).toString('hex');
  const relay = makeRelay(group);
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const relayPort = relay.address().port;
  cleanups.push(() => new Promise(resolve => relay.close(resolve)));

  const roomCode = formatRoomCode(`127.0.0.1:${relayPort}`, group);
  const win = node('win-pc');
  const linux = node('node5');

  // 用 --room 一行加入房间
  await win.run('join', '--room', roomCode, 'win-pc');
  await linux.run('join', '--room', roomCode, 'node5');

  // 启动两端节点：win 开启收件箱 + 本机随机端口 HTTP，linux 也开一个收件箱以便双向收发
  const winUp = spawn(process.execPath, [cli, 'up', '--inbox', 'fk-workbench', '--http', '0'], {
    env: win.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let winOut = '';
  winUp.stdout.on('data', chunk => { winOut += chunk.toString('utf8'); });
  cleanups.push(async () => {
    if (winUp.exitCode === null) { winUp.kill(); await once(winUp, 'exit'); }
  });

  const linuxUp = spawn(process.execPath, [cli, 'up', '--inbox', 'chuyu-box'], {
    env: linux.env, stdio: 'ignore',
  });
  cleanups.push(async () => {
    if (linuxUp.exitCode === null) { linuxUp.kill(); await once(linuxUp, 'exit'); }
  });

  // 等待 win HTTP 端口打印并确认两端上线
  let httpPort = 0;
  await until(() => {
    const m = winOut.match(/http:\/\/127\.0\.0\.1:(\d+)/);
    if (m) httpPort = Number(m[1]);
    return httpPort > 0;
  }, '等待 win HTTP 端口启动超时');

  await until(async () => {
    const list = JSON.parse((await linux.run('list', '--json')).stdout);
    return list.members.some(m => m.type === 'inbox' && m.address === 'win-pc/fk-workbench' && m.state === 'online');
  }, '等待 win-pc/fk-workbench 上线心跳超时');

  // 先在 win HTTP 上发起长轮询等待新消息，同时由 linux 跨机发信
  const waitPromise = httpRequest(httpPort, 'GET', '/inbox/fk-workbench?wait=8');
  await sleep(150);
  const sent = JSON.parse((await linux.run('send', 'win-pc/fk-workbench', 'ask', 'P2-3 进展如何？', '--from', 'chuyu-box', '--json')).stdout);
  assert.equal(sent.status, 'sent');

  const pulled = await waitPromise;
  assert.equal(pulled.status, 200);
  assert.equal(pulled.json.ok, true);
  assert.equal(pulled.json.unread, 1);
  assert.equal(pulled.json.messages.length, 1);
  const msg = pulled.json.messages[0];
  assert.equal(msg.body, 'P2-3 进展如何？');
  assert.equal(msg.kind, 'ask');
  assert.match(msg.from, /\/chuyu-box$/);

  // 通过 win HTTP POST /send 跨机回信给 linux 的收件箱
  const replyRes = await httpRequest(httpPort, 'POST', '/send', {
    body: { to: msg.from, kind: 'reply', re: msg.id, body: 'P2-3 正在跑验收', from: 'fk-workbench' },
  });
  assert.equal(replyRes.status, 200);
  assert.equal(replyRes.json.ok, true);
  assert.equal(replyRes.json.status, 'sent');

  // linux 侧拉取回信
  const linuxInbox = JSON.parse((await linux.run('inbox', 'pull', 'chuyu-box', '--ack', '--json')).stdout);
  assert.equal(linuxInbox.messages.length, 1);
  assert.equal(linuxInbox.messages[0].kind, 'reply');
  assert.equal(linuxInbox.messages[0].re, msg.id);
  assert.equal(linuxInbox.messages[0].body, 'P2-3 正在跑验收');
  assert.match(linuxInbox.messages[0].from, /\/fk-workbench$/);

  // win 通过 HTTP ack 确认已读并校验健康检查和列表
  const ackRes = await httpRequest(httpPort, 'POST', '/inbox/fk-workbench/ack', { body: { id: msg.id } });
  assert.equal(ackRes.status, 200);
  assert.equal(ackRes.json.acked, 1);
  assert.equal(ackRes.json.unread, 0);

  const health = await httpRequest(httpPort, 'GET', '/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.online, true);
  assert.equal(health.json.inboxes[0].unread, 0);

  const listHttp = await httpRequest(httpPort, 'GET', '/list');
  assert.equal(listHttp.status, 200);
  assert.equal(listHttp.json.ok, true);
  assert.ok(listHttp.json.members.some(m => m.address === 'node5/chuyu-box'));
});

test('本机收件箱 HTTP 安全边界：拒绝跨站 Origin、非法 Host 与错误 Token', async t => {
  const { node, cleanups } = makeFixture(t);
  const local = node('sec');
  registerInbox(local.stateDir, 'desk');
  receiveInbox(local.stateDir, 'desk', { id: 'm-1', from: 'a', kind: 'note', body: 'hi', envelope: 'hi' });

  const { server, port } = await startInboxHttpServer({
    stateDir: local.stateDir,
    port: 0,
    token: 'secret-123',
    extraInboxes: ['desk'],
  });
  cleanups.push(() => new Promise(resolve => server.close(resolve)));

  const badOrigin = await httpRequest(port, 'GET', '/health', { headers: { Origin: 'https://evil.example' } });
  assert.equal(badOrigin.status, 403);

  const badHost = await httpRequest(port, 'GET', '/health', { headers: { Host: 'evil.example:7433' } });
  assert.equal(badHost.status, 403);

  const noToken = await httpRequest(port, 'GET', '/inbox/desk');
  assert.equal(noToken.status, 401);

  const wrongToken = await httpRequest(port, 'GET', '/inbox/desk', { headers: { Authorization: 'Bearer wrong' } });
  assert.equal(wrongToken.status, 401);

  const okRes = await httpRequest(port, 'GET', '/inbox/desk', { headers: { Authorization: 'Bearer secret-123' } });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.json.messages.length, 1);
});
