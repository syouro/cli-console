'use strict';
// node:test 骨架 —— 覆盖 server.js 的纯函数、parseSession 与 JSON 索引。
// 运行：node --test
// 前端 app.js 依赖浏览器全局（document/location），不在此测；md() 等需另配 DOM 环境。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 用临时目录当扫描根与索引，隔离真实 ~/.claude 与仓库文件。必须在 require server 前设好。
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'chv-test-'));
const PROJECTS = path.join(TMP, 'projects');
fs.mkdirSync(PROJECTS, { recursive: true });
process.env.CLAUDE_PROJECTS_DIR = PROJECTS; // → ROOTS 单根
process.env.INDEX_PATH = path.join(TMP, 'index.json');
process.env.INDEX_BLOBS_PATH = path.join(TMP, 'blobs.json');
process.env.BLOB_TTL_MS = '200'; // 缩短释放时间以便测惰性释放
process.env.CONFIG_PATH = path.join(TMP, 'no-config.json'); // 不存在 → 全默认

const S = require('../server.js');

function writeSession(project, id, records) {
  const dir = path.join(PROJECTS, project);
  fs.mkdirSync(dir, { recursive: true });
  const fp = path.join(dir, id + '.jsonl');
  fs.writeFileSync(fp, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return fp;
}
// 造一条 assistant 消息记录（带用量）
const asst = (text, extra = {}) => ({
  type: 'assistant', timestamp: '2026-08-01T10:00:00.000Z',
  message: { role: 'assistant', model: 'claude-opus-4-8',
    content: [{ type: 'text', text }], usage: { input_tokens: 100, output_tokens: 50 } },
  ...extra,
});
const usr = (text) => ({
  type: 'user', timestamp: '2026-08-01T09:59:00.000Z',
  message: { role: 'user', content: text },
});

test('globToRe: * 与 ? 通配，其余按字面', () => {
  assert.ok(S.globToRe('-tmp-*').test('-tmp-foo'));
  assert.ok(!S.globToRe('-tmp-*').test('x-tmp-foo'));
  assert.ok(S.globToRe('a?c').test('abc'));
  assert.ok(!S.globToRe('a?c').test('ac'));
  assert.ok(!S.globToRe('a.b').test('axb')); // . 不当通配
});

test('extractBlocks: 字符串 / 数组内容与空块过滤', () => {
  assert.deepEqual(S.extractBlocks('user', 'hi'), [{ kind: 'text', text: 'hi' }]);
  assert.deepEqual(S.extractBlocks('user', '   '), []); // 纯空白丢弃
  const b = S.extractBlocks('assistant', [
    { type: 'text', text: 'a' },
    { type: 'thinking', thinking: 't' },
    { type: 'tool_use', name: 'Bash', input: { command: 'ls' } },
    { type: 'tool_result', content: 'ok', is_error: true },
    { type: 'unknown' },
  ]);
  assert.equal(b.length, 4);
  assert.equal(b[1].kind, 'thinking');
  assert.equal(b[2].name, 'Bash');
  assert.equal(b[3].isError, true);
});

test('toolResultText: 字符串 / 文本数组 / 图片占位', () => {
  assert.equal(S.toolResultText('x'), 'x');
  assert.equal(S.toolResultText([{ type: 'text', text: 'a' }, { type: 'image' }]), 'a\n[image]');
});

test('priceFor: 精确命中、去日期后缀、未知返回 null', () => {
  assert.deepEqual(S.priceFor('claude-opus-4-8'), { in: 5, out: 25 });
  assert.deepEqual(S.priceFor('claude-sonnet-4-5-20250929'), { in: 3, out: 15 });
  assert.equal(S.priceFor('claude-opus-5-5').in, 4);
  assert.deepEqual(S.priceFor('gemini-4-neon-high'), { in: 3, out: 15, cr: 0.15 });
  assert.deepEqual(S.priceFor('Gemini 4 Neon (High)'), { in: 3, out: 15, cr: 0.15 });
  assert.deepEqual(S.priceFor('Orchestrator (Neon)'), { in: 3, out: 15, cr: 0.15 });
  assert.deepEqual(S.priceFor('Gemini 3.8 Flash (High)'), { in: 0.75, out: 3.75, cr: 0.075 });
  assert.deepEqual(S.priceFor('gpt-5.4-2026-03-05'), { in: 2.5, out: 15, cr: 0.25 });
  assert.deepEqual(S.priceFor('gpt-5.3-codex'), { in: 1.75, out: 14, cr: 0.175 });
  assert.equal(S.priceFor('gpt-4'), null);
  assert.equal(S.priceFor(''), null);
});

test('costOf: 含缓存档位系数；未知模型返回 null', () => {
  const c = S.costOf({ input_tokens: 1e6, output_tokens: 1e6,
    cache_creation_input_tokens: 1e6, cache_read_input_tokens: 1e6 }, 'claude-opus-4-8');
  // 5 + 25 + 5*1.25 + 5*0.1 = 36.75
  assert.ok(Math.abs(c - 36.75) < 1e-6);
  assert.equal(S.costOf({ input_tokens: 100 }, 'unknown-model'), null);
});

test('costOf: 缓存写入按 5m/1h 拆分计价，模型自带缓存读取价', () => {
  const c = S.costOf({ input_tokens: 0, output_tokens: 0,
    cache_creation_input_tokens: 3e6, cache_read_input_tokens: 1e6,
    cache_creation: { ephemeral_1h_input_tokens: 2e6, ephemeral_5m_input_tokens: 1e6 } }, 'claude-opus-5-5');
  // 2*4*2 + 1*4*1.25 + 1*0.2 = 21.2
  assert.ok(Math.abs(c - 21.2) < 1e-6);
});

test('parseSession: 标题/首问/消息数/用量/侧链', () => {
  const fp = writeSession('proj-a', 's1', [
    { type: 'ai-title', aiTitle: '搜索索引重构' },
    { type: 'summary', summary: '早前的历史摘要' },
    usr('帮我加个 sqlite 索引'),
    asst('好的，我用 JSON 索引'),
    { type: 'system', subtype: 'compact_boundary', timestamp: '2026-08-01T10:01:00.000Z' },
    asst('子代理在忙', { isSidechain: true, agentId: 'ag1' }),
  ]);
  const s = S.parseSession('proj-a', 's1', fp);
  assert.equal(s.title, '搜索索引重构');
  assert.equal(s.firstPrompt, '帮我加个 sqlite 索引');
  assert.equal(s.summaries.length, 1);
  assert.ok(s.msgCount >= 3);                    // 含 compact 边界
  assert.equal(s.usage.msgs, 2);                 // 两条 assistant 计用量
  assert.equal(s.usage.in, 200);
  assert.ok(s.usage.cost > 0);
  assert.equal(s.sidechains.length, 1);
  assert.equal(s.sidechains[0].agentId, 'ag1');
});

test('searchBlobs: 正文与思考分离、统一小写', () => {
  const s = { messages: [{ isMeta: false, blocks: [
    { kind: 'text', text: 'Hello WORLD' },
    { kind: 'thinking', text: 'SECRET thought' },
    { kind: 'tool_use', name: 'Bash' },
  ] }], sidechains: [] };
  const { text, think } = S.searchBlobs(s);
  assert.ok(text.includes('hello world'));
  assert.ok(text.includes('bash'));
  assert.ok(!text.includes('secret'));           // 思考不进正文 blob
  assert.ok(think.includes('secret thought'));
});

test('toMarkdown：clean 模式去掉工具/思考/子代理，只剩工具结果的消息跳过', () => {
  const s = { title: 'T', project: 'p', msgCount: 3, summaries: [], src: 'claude',
    messages: [
      { role: 'user', blocks: [{ kind: 'text', text: '你好' }] },
      { role: 'assistant', blocks: [
        { kind: 'thinking', text: '秘密思考' },
        { kind: 'text', text: '我看看' },
        { kind: 'tool_use', name: 'Bash', input: { command: 'ls -la' } }] },
      { role: 'user', blocks: [{ kind: 'tool_result', text: 'file1 file2' }] },
      { role: 'assistant', blocks: [{ kind: 'text', text: '搞定' }] },
    ],
    sidechains: [{ agentId: 'ag1', firstPrompt: '子任务',
      messages: [{ role: 'assistant', blocks: [{ kind: 'text', text: '子代理正文' }] }] }] };
  const full = S.toMarkdown(s);
  assert.ok(full.includes('秘密思考') && full.includes('ls -la') && full.includes('file1')
    && full.includes('子代理正文'));
  const clean = S.toMarkdown(s, { clean: true });
  assert.ok(clean.includes('你好') && clean.includes('我看看') && clean.includes('搞定'));
  assert.ok(!clean.includes('秘密思考') && !clean.includes('ls -la') && !clean.includes('file1'));
  assert.ok(!clean.includes('子代理正文') && !clean.includes('🔧'));
  assert.equal((clean.match(/^### /gm) || []).length, 3); // 纯 tool_result 的 user 回合被跳过
});

test('listAll + 索引：增量刷新与命中', () => {
  writeSession('proj-b', 's2', [usr('独特关键词 alpaca'), asst('回复 alpaca')]);
  const list = S.listAll();                       // 触发 refreshIndex 建索引
  assert.ok(list.some((x) => x.project === 'proj-b' && x.id === 's2'));
});

test('search：blob 粗筛 + 精确命中数', () => {
  const hits = S.search('alpaca', false);
  const one = hits.find((r) => r.id === 's2');
  assert.ok(one, '应命中含 alpaca 的会话');
  assert.ok(one.hits >= 1);
  const none = S.search('这个词绝不存在xyzzy', false);
  assert.equal(none.length, 0);
});

test('search：含思考开关影响 thinking 命中', () => {
  writeSession('proj-c', 's3', [
    usr('普通提问'),
    { type: 'assistant', timestamp: '2026-08-02T10:00:00.000Z',
      message: { role: 'assistant', model: 'claude-opus-4-8',
        content: [{ type: 'thinking', thinking: '内心独白 zephyr' }] } },
  ]);
  S.refreshIndex(true);
  assert.equal(S.search('zephyr', false).length, 0);      // 默认不搜思考
  assert.ok(S.search('zephyr', true).some((r) => r.id === 's3')); // 含思考才命中
});

test('blobs.json 落盘且不进 index.json（摘要与 blob 分离）', () => {
  S.search('alpaca', false);                               // 触发 blob 载入
  S.saveIndex(); S.saveBlobs();                             // 强制落盘（跳过 3s 防抖）
  const idx = JSON.parse(fs.readFileSync(process.env.INDEX_PATH, 'utf8'));
  assert.equal(idx.version, 7);
  const anyEntry = Object.values(idx.entries)[0];
  assert.ok(anyEntry.summary && anyEntry.stamp);
  assert.ok(!('text' in anyEntry) && !('think' in anyEntry)); // 摘要索引不含 blob
  const blobs = JSON.parse(fs.readFileSync(process.env.INDEX_BLOBS_PATH, 'utf8'));
  assert.ok(blobs.blobs['proj-b/s2'].text.includes('alpaca'));
});

test('blob stamp 过期时自愈重建（改文件后仍能搜到新内容）', () => {
  writeSession('proj-b', 's2', [usr('换了内容 beluga'), asst('回复 beluga')]);
  S.refreshIndex(true);                                    // 更新摘要 stamp
  const hit = S.search('beluga', false);                  // blobFor 发现 stamp 不符 → 重建
  assert.ok(hit.some((r) => r.id === 's2'));
  assert.equal(S.search('alpaca', false).length, 0);      // 旧内容已不在
});

test('deleteSession：删文件、清索引，搜索/列表随之消失', () => {
  const fp = writeSession('proj-d', 's4', [usr('待删 gonna-delete'), asst('ok')]);
  S.refreshIndex(true);
  assert.ok(S.listAll().some((x) => x.id === 's4'));
  assert.equal(S.deleteSession('proj-d', 's4'), true);
  assert.equal(fs.existsSync(fp), false);                 // 磁盘文件已删
  assert.ok(!S.listAll().some((x) => x.id === 's4'));
  assert.equal(S.deleteSession('proj-d', 's4'), false);   // 再删返回 false
  assert.equal(S.deleteSession('../evil', 'x'), false);   // 路径穿越被拒
});

test('projAllowed：管理员全通，子账号按 projects glob 白名单', () => {
  const admin = { admin: true };
  const acc = { admin: false, projects: ['-root-codexDir-HNLGDT*'].map(S.globToRe), share: true };
  assert.ok(S.projAllowed(admin, '-root-codexDir-Hearth'));
  assert.ok(S.projAllowed(acc, '-root-codexDir-HNLGDT'));
  assert.ok(S.projAllowed(acc, '-root-codexDir-HNLGDT-sub')); // 通配尾
  assert.ok(!S.projAllowed(acc, '-root-codexDir-Hearth'));    // 不在白名单
  assert.ok(!S.projAllowed(null, '-root-codexDir-HNLGDT'));   // 未登录
  const empty = { admin: false, projects: [], share: false };
  assert.ok(!S.projAllowed(empty, 'anything'));               // 空白名单啥也看不见
});

test('safeUpName：文件区文件名白名单（防穿越 / 限扩展名）', () => {
  assert.equal(S.safeUpName('笔记-2026.md'), '笔记-2026.md');
  assert.equal(S.safeUpName('IMG_1234.PNG'), 'IMG_1234.PNG');   // 大写扩展名也认
  assert.equal(S.safeUpName('a b (1).jpeg'), 'a b (1).jpeg');
  assert.equal(S.safeUpName('../../etc/passwd'), null);         // 路径穿越
  assert.equal(S.safeUpName('..md'), null);                     // 点开头
  assert.equal(S.safeUpName('.hidden.md'), null);
  assert.equal(S.safeUpName('a/b.md'), null);                   // 带分隔符
  assert.equal(S.safeUpName('evil.sh'), null);                  // 扩展名不在白名单
  assert.equal(S.safeUpName('noext'), null);
  assert.equal(S.safeUpName(''), null);
});

test('redactSecrets: 已知 token / 赋值 / URL 密码 / 私钥块，放过占位符', () => {
  const src = [
    'OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456',
    '"password": "hunter2hunter2"',
    'token: ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    'export AWS_ACCESS_KEY_ID=AKIAABCDEFGHIJKLMNOP',
    'db = postgres://admin:s3cretPass@db.local:5432/x',
    'Authorization: Bearer abcdefghijklmnop1234567890',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nxyz\n-----END RSA PRIVATE KEY-----',
    'api_key = "your_api_key_here"',
    'secret: ${SECRET}',
    'tokens 统计：1234567（不是密钥）',
  ].join('\n');
  const r = S.redactSecrets(src);
  for (const leak of ['abcdefghijklmnopqrstuvwxyz123456', 'hunter2hunter2', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    'AKIAABCDEFGHIJKLMNOP', 's3cretPass', 'abcdefghijklmnop1234567890', 'MIIEow']) {
    assert.ok(!r.text.includes(leak), '泄露：' + leak);
  }
  assert.ok(r.text.includes('your_api_key_here'));
  assert.ok(r.text.includes('${SECRET}'));
  assert.ok(r.text.includes('1234567'));
  assert.ok(r.text.includes('sk-p••••••')); // 留前 4 位便于辨认
  assert.ok(r.count >= 7);
  assert.equal(S.redactSecrets('普通文本 nothing here').count, 0);
});

test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* */ } });
