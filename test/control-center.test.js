'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-test-'));
process.env.AGBRIDGE_DIR = TMP;

const net = require('../tools/bridge-network');
const bridge = require('../tools/bridge');
const autoUpdater = require('../tools/auto-update');
const { trackLocalState, dedupeRoomNodes } = require('../server');
const { execFileSync } = require('node:child_process');

test.after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('policy.json 默认值、CLI 默认覆盖、写入 0600 权限与按 mtime 热加载', () => {
  const def = net.readPolicy();
  assert.deepEqual(def, { approve: false, control: false, manage: false, logs: true });

  // 无 policy.json 时走 CLI 默认值
  assert.deepEqual(net.readPolicy({ manage: true, approve: true }), {
    approve: true, control: false, manage: true, logs: true,
  });

  // 写入 policy.json 后，显式布尔值覆盖 CLI 默认值
  const saved = net.writePolicy({ approve: true, control: false, manage: false, logs: false });
  assert.deepEqual(saved, { approve: true, control: false, manage: false, logs: false });
  const st = fs.statSync(path.join(TMP, 'policy.json'));
  assert.equal(st.mode & 0o777, 0o600);

  // 即便传入 cliDefaults.manage = true，显式关闭的 policy.json 仍然生效
  assert.equal(net.readPolicy({ manage: true }).manage, false);
  assert.equal(net.readPolicy({ manage: true }).approve, true);

  // 非法字段类型报错
  assert.throws(() => net.writePolicy({ approve: 'yes' }), /布尔值/);
});

test('formatRoomCode / parseRoomCode 解析与校验', () => {
  const key = 'a'.repeat(64);
  const code = net.formatRoomCode('100.94.232.68:7432', key);
  assert.equal(code, `100.94.232.68:7432#${key}`);
  const parsed = net.parseRoomCode('  ' + code + '  ');
  assert.equal(parsed.host, '100.94.232.68');
  assert.equal(parsed.port, 7432);
  assert.equal(parsed.group, key);

  const ipv6 = net.parseRoomCode(`[::1]:7432#${key}`);
  assert.equal(ipv6.host, '::1');
  assert.equal(ipv6.port, 7432);

  assert.throws(() => net.parseRoomCode('badcode'), /房间码格式/);
  assert.throws(() => net.parseRoomCode(`100.1.1.1:7432#short`), /加入码格式无效/);
  assert.throws(() => net.parseRoomCode(`bad host#${key}`), /中转地址格式/);
});

test('sanitizeMenu 与 sanitizeCaps 过滤控制字符并限制数量', () => {
  const raw = {
    question: '允许运行\x07命令吗？',
    options: Array.from({ length: 30 }, (_, i) => ({
      n: i + 1, label: `选项 ${i + 1}\x1b`, desc: '说明', sel: i === 0,
    })),
    enter: true,
  };
  const m = net.sanitizeMenu(raw);
  assert.equal(m.question, '允许运行命令吗？');
  assert.equal(m.options.length, 24);
  assert.equal(m.options[0].label, '选项 1');
  assert.equal(m.enter, true);
  assert.equal(m.nav, undefined);

  assert.equal(net.sanitizeMenu({ options: [] }), undefined);
  assert.deepEqual(net.sanitizeCaps({ approve: true, control: 1, manage: false, logs: true }), {
    approve: true, control: false, manage: false, logs: true,
  });
});

test('createStateTracker 与 trackLocalState 追踪状态跳变和冷启动兜底', () => {
  const tr = bridge.createStateTracker();
  const r1 = tr.update('%1', 'idle', 10000, 5000);
  assert.deepEqual(r1, { stateSince: 5000, prevState: '' });

  // 状态未变，时间戳不变
  const r2 = tr.update('%1', 'idle', 15000, 5000);
  assert.deepEqual(r2, { stateSince: 5000, prevState: '' });

  // idle -> busy -> idle 跳变
  const r3 = tr.update('%1', 'busy', 20000);
  assert.deepEqual(r3, { stateSince: 20000, prevState: 'idle' });
  const r4 = tr.update('%1', 'idle', 35000);
  assert.deepEqual(r4, { stateSince: 35000, prevState: 'busy' });

  tr.prune(['%2']);
  const r5 = tr.update('%1', 'idle', 40000);
  assert.deepEqual(r5, { stateSince: 40000, prevState: '' });

  // server.js 导出的 trackLocalState 同款语义
  const s1 = trackLocalState('%99', 'busy', 1000, 0);
  assert.equal(s1.stateSince, 1000);
  const s2 = trackLocalState('%99', 'idle', 2500, 0);
  assert.deepEqual(s2, { stateSince: 2500, prevState: 'busy' });
});

test('mergeBridgeLogs 合并排队/送达与双端跨机记录并按时间倒序', () => {
  const idA = 'a'.repeat(24), idB = 'b'.repeat(24);
  const names = { [idA]: 'desk', [idB]: 'lab' };
  const merged = bridge.mergeBridgeLogs([
    {
      machineId: idA, machineName: 'desk',
      entries: [
        { id: 'claude-1', ts: '2026-12-07T10:00:00Z', from: 'claude', toName: 'codex', kind: 'ask', body: 'hi', status: 'queued' },
        { id: 'claude-1', ts: '2026-12-07T10:00:05Z', from: 'claude', toName: 'codex', kind: 'ask', body: 'hi', status: 'sent', waitedMs: 5000 },
        { id: 'net-100', ts: '2026-12-07T10:01:00Z', from: 'claude', toName: 'lab/codex', kind: 'ask', body: 'cross', status: 'queued' },
      ],
    },
    {
      machineId: idB, machineName: 'lab',
      entries: [
        { id: 'net-100', ts: '2026-12-07T10:01:04Z', from: `${idA}/%0`, toName: 'codex', kind: 'ask', body: 'cross', status: 'sent', waitedMs: 4000 },
      ],
    },
  ], names, 50);

  assert.equal(merged.length, 2);
  assert.equal(merged[0].id, 'net-100');
  assert.equal(merged[0].status, 'sent');
  assert.equal(merged[0].fromLabel, 'desk/%0');
  assert.equal(merged[0].toLabel, 'lab/codex');
  assert.equal(merged[0].queuedTs, '2026-12-07T10:01:00Z');
  assert.deepEqual(merged[0].machines.sort(), ['desk', 'lab']);

  assert.equal(merged[1].id, 'claude-1');
  assert.equal(merged[1].status, 'sent');
  assert.equal(merged[1].waitedMs, 5000);
});

test('跨机中转支持心跳菜单/权限广播、RPC 转发、热更新权限与老节点兼容', async (t) => {
  const group = crypto.randomBytes(32).toString('hex');
  const relay = net.makeRelay(group);
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  t.after(() => new Promise(resolve => relay.close(resolve)));
  const port = relay.address().port;
  const addr = `127.0.0.1:${port}`;

  const keyA = crypto.randomBytes(32).toString('hex');
  const keyB = crypto.randomBytes(32).toString('hex');
  const idA = net.machineId(keyA), idB = net.machineId(keyB);
  const cfgA = { host: '127.0.0.1', port, group, key: keyA, name: 'old-node' };
  const cfgB = { host: '127.0.0.1', port, group, key: keyB, name: 'v2-node' };

  const ac = new AbortController();
  t.after(() => ac.abort());

  // 节点 A 模拟老版本：心跳不带 caps / version / menu
  const runA = net.runNode(cfgA, async () => ({
    agents: [{ id: '%0', session: 's0', agent: 'claude', state: 'idle', cwd: '/tmp' }],
    mailboxes: [],
  }), async () => ({ status: 'sent' }), undefined, { signal: ac.signal, quiet: true });

  // 节点 B 模拟新版本：带 menu、stateSince、caps 及远端 RPC 处理器
  let allowApprove = false;
  let approvedChoice = null;
  const runB = net.runNode(cfgB, async () => ({
    agents: [{
      id: '%2', session: 'dev', agent: 'codex', state: 'menu', cwd: '/srv/app',
      stateSince: 1700000000000, prevState: 'busy', mode: 'manual mode',
      menu: {
        question: 'Run npm test?',
        options: [{ n: 1, label: 'Yes', sel: true }, { n: 2, label: 'No', sel: false }],
        enter: true,
      },
    }],
    mailboxes: [],
    caps: { approve: allowApprove, control: true, manage: false, logs: true },
    version: 2,
  }), async () => ({ status: 'sent' }), undefined, {
    signal: ac.signal, quiet: true,
    approve: async (data) => {
      if (!allowApprove) throw new Error('目标机未开启跨机审批权限');
      if (data.expectedQuestion && data.expectedQuestion !== 'Run npm test?') throw new Error('菜单已变化');
      approvedChoice = data.choice;
      return { ok: true };
    },
    capture: async (data) => ({ text: 'screen:' + data.target, state: { kind: 'menu' } }),
    input: async (data) => ({ ok: true, got: data.keys }),
    logs: async () => ({ entries: [{ id: 'b-1', ts: '2026-12-07T12:00:00Z', from: 'codex', toName: 'claude', kind: 'note', body: 'done', status: 'sent' }] }),
  });

  // 等待两个节点完成注册与首次心跳
  let nodes = [];
  for (let i = 0; i < 40; i++) {
    nodes = await net.call(cfgA, 'list');
    if (nodes.some(n => n.id === idA && n.agents.length) && nodes.some(n => n.id === idB && n.agents.length)) break;
    await sleep(100);
  }
  const nA = nodes.find(n => n.id === idA);
  const nB = nodes.find(n => n.id === idB);
  assert.ok(nA && nB);
  assert.equal(nA.version, undefined);
  assert.equal(nA.caps, undefined);
  assert.equal(nB.version, 2);
  assert.equal(nB.caps.approve, false);
  assert.equal(nB.agents[0].menu.question, 'Run npm test?');
  assert.equal(nB.agents[0].stateSince, 1700000000000);
  assert.equal(nB.agents[0].prevState, 'busy');

  // 未授权审批时拒绝；开启后立刻通过（且校验 expectedQuestion）
  await assert.rejects(
    net.call(cfgA, 'approve', { key: keyA, host: idB, target: '%2', choice: '1', expectedQuestion: 'Run npm test?' }),
    /未开启跨机审批权限/,
  );
  allowApprove = true;
  await assert.rejects(
    net.call(cfgA, 'approve', { key: keyA, host: idB, target: '%2', choice: '1', expectedQuestion: 'Wrong?' }),
    /菜单已变化/,
  );
  const ap = await net.call(cfgA, 'approve', { key: keyA, host: idB, target: '%2', choice: '1', expectedQuestion: 'Run npm test?' });
  assert.equal(ap.ok, true);
  assert.equal(approvedChoice, '1');

  // capture / input / logs 转发
  const cap = await net.call(cfgA, 'capture', { key: keyA, host: idB, target: '%2', lines: 100 });
  assert.equal(cap.text, 'screen:%2');
  const inp = await net.call(cfgA, 'input', { key: keyA, host: idB, target: '%2', keys: ['Enter'] });
  assert.deepEqual(inp.got, ['Enter']);
  const lg = await net.call(cfgA, 'logs', { key: keyA, host: idB, limit: 20 });
  assert.equal(lg.entries.length, 1);
  assert.equal(lg.entries[0].id, 'b-1');

  // join({ replace: true }) 同一房间沿用旧 key（不重复造 ID），换房间才生成新 key
  const joinedId = await net.join(addr, 'ui-box', group, { replace: true });
  assert.ok(/^[a-f0-9]{24}$/.test(joinedId));
  assert.equal(net.readConfig().name, 'ui-box');
  const rejoinedId = await net.join(addr, 'ui-box-2', group, { replace: true });
  assert.equal(rejoinedId, joinedId);
  assert.equal(net.readConfig().name, 'ui-box-2');
  net.leave();
  assert.equal(net.readConfig(), null);

  // callPooled 复用连接并转发增量 since 参数
  const listPooled = await net.callPooled(cfgA, 'list');
  assert.equal(listPooled.length, 2);
  const lgPooled = await net.callPooled(cfgA, 'logs', { key: keyA, host: idB, limit: 20, since: '2026-12-07T11:00:00Z' });
  assert.equal(lgPooled.entries.length, 1);
  net.closePool();

  ac.abort();
  await Promise.allSettled([runA, runB]);
});

test('取消排队（本地标记 + 合并状态优先级）与 human 控制台收件箱', async () => {
  // 1. 取消排队标记与状态合并（cancelled 覆盖 queued，但不会覆盖已 sent）
  assert.equal(bridge.isCancelled('net-999'), false);
  const res = bridge.cancelDelivery('net-999', { from: 'human', toName: 'codex', kind: 'ask' });
  assert.equal(res.status, 'cancelled');
  assert.equal(bridge.isCancelled('net-999'), true);

  const merged = bridge.mergeBridgeLogs([{
    machineId: 'local', machineName: 'desk',
    entries: [
      { id: 'q-1', ts: '2026-12-07T10:00:00Z', from: 'human', toName: 'codex', kind: 'ask', body: 'wait', status: 'queued' },
      { id: 'q-1', ts: '2026-12-07T10:00:02Z', status: 'cancelled' },
      { id: 's-1', ts: '2026-12-07T10:01:00Z', from: 'human', toName: 'codex', kind: 'ask', body: 'fast', status: 'sent' },
      { id: 's-1', ts: '2026-12-07T10:01:01Z', status: 'cancelled' },
    ],
  }]);
  assert.equal(merged.find(e => e.id === 'q-1').status, 'cancelled');
  assert.equal(merged.find(e => e.id === 's-1').status, 'sent');

  // 2. human 收件箱（本机 sendBridgeMessage + 跨机 receiveRemote）
  const rLocal = await bridge.sendBridgeMessage({ to: 'human', kind: 'ask', body: '需要你确认一下', from: 'codex' });
  assert.equal(rLocal.status, 'sent');
  assert.equal(rLocal.to, 'human');

  const senderId = 'c'.repeat(24);
  const rRemote = await bridge.receiveRemote({
    sender: senderId,
    target: 'human',
    message: { id: 'net-4242', from: 'claude', kind: 'reply', re: 'net-100', body: '已完成测试' },
  }, 'd'.repeat(24));
  assert.equal(rRemote.status, 'sent');

  const logs = bridge.mergeBridgeLogs([{
    machineId: 'local', machineName: 'desk', entries: bridge.readLocalLogs(50),
  }], { [senderId]: 'lab' });
  const localMsg = logs.find(e => e.id === rLocal.id);
  const remoteMsg = logs.find(e => e.id === 'net-4242');
  assert.equal(localMsg.isHuman, true);
  assert.equal(localMsg.body, '需要你确认一下');
  assert.equal(remoteMsg.isHuman, true);
  assert.equal(remoteMsg.fromLabel, 'lab/claude');
  assert.equal(remoteMsg.re, 'net-100');
});

test('dedupeRoomNodes 清理同机重复注册节点，保留同名不同机器与本机节点', () => {
  const localId = '575338db48c71ef45b191f7d';
  const sameAgents = [
    { id: '%1', session: 'fk', agent: 'codex', cwd: '/root/fk' },
    { id: '%14', session: 'vic', agent: 'codex', cwd: '/root/vic' },
  ];
  const sameMailboxes = [{ name: 'firekeeper-a', state: 'online' }];
  const raw = [
    { id: localId, name: 'yahboom', version: 2, caps: { logs: true }, agents: [{ id: '%0', session: 'w', agent: 'agy', cwd: '/home' }], mailboxes: [] },
    // 同一台 chat-linux 重复上线两个 key，选 caps 更多 / id 更小者
    { id: '83017aa83ec80c4834a73e03', name: 'chat-linux', version: 2, caps: { logs: true }, agents: sameAgents, mailboxes: sameMailboxes },
    { id: '0ed6994314fe0bb77dcc4255', name: 'chat-linux', version: 2, caps: { logs: true, approve: true }, agents: [...sameAgents].reverse(), mailboxes: sameMailboxes },
    // 同名但窗格不同的另一台机器，不应被误合并
    { id: '999999999999999999999999', name: 'chat-linux', version: 2, caps: { logs: true }, agents: [{ id: '%9', session: 'other', agent: 'claude', cwd: '/srv/other' }], mailboxes: [] },
  ];
  const deduped = dedupeRoomNodes(raw, localId);
  assert.equal(deduped.length, 3);
  assert.ok(deduped.some(n => n.id === localId));
  assert.ok(deduped.some(n => n.id === '0ed6994314fe0bb77dcc4255'));
  assert.ok(!deduped.some(n => n.id === '83017aa83ec80c4834a73e03'));
  assert.ok(deduped.some(n => n.id === '999999999999999999999999'));
});

test('readLocalLogs 支持按 since 增量过滤', () => {
  const logFile = path.join(TMP, 'log.jsonl');
  fs.writeFileSync(logFile, [
    JSON.stringify({ id: 'inc-1', ts: '2026-12-08T01:00:00.000Z', from: 'a', toName: 'b', kind: 'note', body: 'old', status: 'sent' }),
    JSON.stringify({ id: 'inc-2', ts: '2026-12-08T02:00:00.000Z', from: 'a', toName: 'b', kind: 'note', body: 'mid', status: 'sent' }),
    JSON.stringify({ id: 'inc-3', ts: '2026-12-08T03:00:00.000Z', from: 'a', toName: 'b', kind: 'note', body: 'new', status: 'sent' }),
  ].join('\n') + '\n');
  const delta = bridge.readLocalLogs(50, { since: '2026-12-08T02:00:00.000Z' });
  assert.deepEqual(delta.map(e => e.id), ['inc-2', 'inc-3']);
});

test('auto-update 钩子检测远端更新、脏工作区拦截、ff-only 升级与语法损坏自动回滚', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'au-test-'));
  try {
    const bare = path.join(work, 'remote.git');
    const src = path.join(work, 'src');
    const dst = path.join(work, 'dst');
    const gitSync = (cwd, args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();

    fs.mkdirSync(bare);
    gitSync(bare, ['init', '--bare', '-b', 'main']);
    fs.mkdirSync(src);
    gitSync(src, ['init', '-b', 'main']);
    gitSync(src, ['config', 'user.email', 'test@example.com']);
    gitSync(src, ['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(src, 'server.js'), 'const ver = 1;\n');
    gitSync(src, ['add', 'server.js']);
    gitSync(src, ['commit', '-m', 'init']);
    gitSync(src, ['remote', 'add', 'origin', bare]);
    gitSync(src, ['push', '-u', 'origin', 'main']);

    gitSync(work, ['clone', '-b', 'main', bare, dst]);
    const st0 = await autoUpdater.inspectRepo({ repoDir: dst, remote: 'origin', branch: 'main', fetch: true });
    assert.equal(st0.behind, 0);
    assert.equal(st0.dirty, false);

    // 远端推送一个正常新提交
    fs.writeFileSync(path.join(src, 'server.js'), 'const ver = 2;\n');
    gitSync(src, ['commit', '-am', 'v2']);
    gitSync(src, ['push', 'origin', 'main']);

    const st1 = await autoUpdater.inspectRepo({ repoDir: dst, remote: 'origin', branch: 'main', fetch: true });
    assert.equal(st1.behind, 1);
    assert.equal(st1.canFastForward, true);

    // 工作区脏时拒绝自动升级
    fs.writeFileSync(path.join(dst, 'server.js'), 'const dirty = true;\n');
    const blocked = await autoUpdater.applyUpdate({ repoDir: dst, remote: 'origin', branch: 'main', restart: false });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /未提交改动/);
    gitSync(dst, ['checkout', '--', 'server.js']);

    // 干净时成功 ff-only 升级
    const okRes = await autoUpdater.applyUpdate({ repoDir: dst, remote: 'origin', branch: 'main', restart: false });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.updated, true);
    assert.match(fs.readFileSync(path.join(dst, 'server.js'), 'utf8'), /ver = 2/);

    // 远端推送语法损坏的提交 → 升级后自动校验失败并回滚
    const goodHead = okRes.head;
    fs.writeFileSync(path.join(src, 'server.js'), 'function broken( {\n');
    gitSync(src, ['commit', '-am', 'broken syntax']);
    gitSync(src, ['push', 'origin', 'main']);

    const badRes = await autoUpdater.applyUpdate({ repoDir: dst, remote: 'origin', branch: 'main', restart: false });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.rolledBack, true);
    assert.equal(gitSync(dst, ['rev-parse', 'HEAD']), goodHead);
    assert.match(fs.readFileSync(path.join(dst, 'server.js'), 'utf8'), /ver = 2/);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});
