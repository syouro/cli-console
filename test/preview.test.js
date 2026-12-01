'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// Load the shipped client without starting timers, fetching sessions, or needing a DOM package.
const element = { addEventListener() {}, _syncCSel() {} };
const page = {
  URLSearchParams, location: { search: '' }, localStorage: { getItem: () => null },
  document: {
    querySelector: () => element, querySelectorAll: () => [], addEventListener() {},
    documentElement: { setAttribute() {}, getAttribute: () => null },
  },
  window: { addEventListener() {} }, setInterval() {}, fetch: () => new Promise(() => {}),
};
vm.runInNewContext(fs.readFileSync(require.resolve('../app.js'), 'utf8'), page);

test('reply documents in links, code, lists and tables preserve the path while highlighting', () => {
  const html = page.md([
    '- [**设计**](<docs/设计 (v2).md:17>)',
    '- `~/报告.html`、/tmp/draft.md。',
    '| 文件 |', '| --- |', '| [`设计`](docs/%E8%AE%BE%E8%AE%A1.htm#L1) |',
  ].join('\n'), ['设计', 'draft'], '/workspace');
  assert.deepEqual([...html.matchAll(/data-path="([^"]+)"/g)].map(m => m[1]),
    ['/workspace/docs/设计 (v2).md', '~/报告.html', '/tmp/draft.md', '/workspace/docs/设计.htm']);
  assert.match(html, /<strong><mark>设计<\/mark><\/strong>/);
  assert.match(html, /<code><mark>设计<\/mark><\/code>/);
});

test('preview distinguishes URLs, literal code, and files that need a working directory', () => {
  const text = '[外链](https://example.org/a.html) https://example.org/b.md //host/d.md\n' +
    '```sh\ncat /tmp/code.md\n```\n' +
    'README.md report.pdf [远程](file://host/a.md) [源码](sandbox:/tmp/ok.html)';
  const html = page.md(text, ['example'], '');
  assert.deepEqual([...html.matchAll(/data-path="([^"]+)"/g)].map(m => m[1]), ['/tmp/ok.html']);
  assert.match(html, /href="https:\/\/example.org\/a.html"/);
  assert.doesNotMatch(page.md(text + ' `/tmp/ok.md`', [], null), /data-path=/);
});

test('quoted filenames and URL punctuation stay in their HTML attributes', () => {
  const html = page.md('[文件](<docs/A "B" & C.md>) [站点](https://example.org/?q=a&lang=zh)', [], '/work');
  assert.match(html, /data-path="\/work\/docs\/A &quot;B&quot; &amp; C.md"/);
  assert.match(html, /href="https:\/\/example.org\/\?q=a&amp;lang=zh"/);
});
