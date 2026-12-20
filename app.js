'use strict';
var $ = function (s) { return document.querySelector(s); };
var sessions = [], current = null, searchMode = false, lastTerms = [], favs = {};
var SHARE = new URLSearchParams(location.search).get('share'); // 访客只读模式
// 登录身份（/api/me 回填）：子账号只读，收藏/删除/tmux/文件区都不给
var ME = { admin: false, user: '', canShare: false };
// 数据源：claude / codex / agy 各自一页（列表、搜索、统计互不混）。收藏键与后端 keyOf 对齐
var SRCS = ['claude', 'codex', 'agy'];
var SRC = SRCS.indexOf(localStorage.getItem('chv-src')) >= 0
  ? localStorage.getItem('chv-src') : 'claude';
var SRC_ON = { claude: true, codex: false, agy: false }; // 由 /api/me 回填
function bySrc(arr) { return arr.filter(function (s) { return (s.src || 'claude') === SRC; }); }
function aiName(src) { return src === 'codex' ? 'Codex' : src === 'agy' ? 'Agy' : 'Claude'; }
function favKey(s) {
  return s.src && s.src !== 'claude' ? s.src + ':' + s.id : s.project + '/' + s.id;
}
function shareQ() { return SHARE ? '&share=' + encodeURIComponent(SHARE) : ''; }
var PAGE = 80; // 每次加载的消息条数

function esc(s) {
  return (s || '').replace(/[&<>]/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c];
  });
}
function escapeRe(t) { return t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function hi(s, terms) {
  var h = esc(s);
  (terms || []).forEach(function (t) {
    if (!t) return;
    h = h.replace(new RegExp('(' + escapeRe(t) + ')', 'ig'), '<mark>$1</mark>');
  });
  return h;
}
function rel(ts) {
  if (!ts) return '';
  var d = (Date.now() - new Date(ts)) / 1000;
  if (d < 60) return '刚刚';
  if (d < 3600) return Math.floor(d / 60) + '分钟前';
  if (d < 86400) return Math.floor(d / 3600) + '小时前';
  if (d < 86400 * 30) return Math.floor(d / 86400) + '天前';
  return new Date(ts).toLocaleDateString('zh-CN');
}
function projName(p) { return p.replace(/^-/, '/').replace(/-/g, '/').replace(/\/\//g, '-') || p; }
function tsOf(s) { return s.lastTs ? new Date(s.lastTs).getTime() : s.mtime; }
function fuzzy(text, q) {
  text = text.toLowerCase(); q = q.toLowerCase();
  var i = 0;
  for (var k = 0; k < q.length; k++) { i = text.indexOf(q[k], i); if (i < 0) return false; i++; }
  return true;
}

// ---------- 轻量 Markdown 渲染（先埋高亮哨兵，渲染后还原为 <mark>）----------
var BT = String.fromCharCode(96), MA = String.fromCharCode(1),
    MB = String.fromCharCode(2), CP = String.fromCharCode(3);
function sentinelize(text, terms) {
  if (!terms || !terms.length) return text;
  var out = text;
  terms.forEach(function (t) {
    if (!t) return;
    out = out.replace(new RegExp(escapeRe(t), 'ig'), function (m) { return MA + m + MB; });
  });
  return out;
}
function escAttr(s) { return esc(s).replace(/"/g, '&quot;'); }
function previewPath(raw, cwd, isLink) {
  if (cwd == null) return '';
  var p = raw;
  if (isLink) {
    p = p.split('#')[0];
    try { p = decodeURIComponent(p); } catch (e) { return ''; }
  }
  p = p.replace(/^(?:sandbox:|file:\/\/)(?=\/)/i, '')
    .replace(/(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/i, '');
  if (!PV_RE.test(p) || /[\x00-\x1f\\]/.test(p) || /^(?:[\w+.-]+:|\/\/|~(?!\/))/.test(p)) return '';
  if (p[0] === '/' || p.startsWith('~/')) return p;
  return cwd.startsWith('/') ? cwd.replace(/\/$/, '') + '/' + p : '';
}
function mdInline(s, terms, cwd) {
  var tokens = [];
  function hold(html) { tokens.push(html); return CP + (tokens.length - 1) + CP; }
  function label(text) { return esc(sentinelize(text, terms)); }
  function preview(path, html) {
    return '<button type="button" class="docpath" data-path="' + escAttr(path) +
      '" title="预览 ' + escAttr(path) + '">' + html + '</button>';
  }
  // 先收起链接和行内代码，避免把链接标签、网址或生成的 HTML 属性再次当作文件名解析。
  var inlineToken = /`([^`]+)`|\[([^\[\]]+)\]\((?:<([^>]+)>|((?:[^()\s]|\([^()\s]*\))+))\)/g;
  var h = s.replace(inlineToken, function (all, code, caption, angled, dest) {
    if (code !== undefined) {
      var body = '<code>' + label(code) + '</code>';
      var file = previewPath(code, cwd, false);
      return hold(file ? preview(file, body) : body);
    }
    var target = angled || dest;
    var path = previewPath(target, cwd, true);
    if (path) return hold(preview(path, mdInline(caption, terms, null)));
    if (/^https?:\/\//i.test(target)) {
      return hold('<a href="' + escAttr(target) + '" target="_blank" rel="noopener">' +
        mdInline(caption, terms, null) + '</a>');
    }
    return hold(label(all));
  });
  // 只对正文中的独立路径建立入口。空格文件名可放在行内代码或尖括号链接中。
  var bare = /[^\s\x03<>"'`()[\]{},;*!，。；：！？、（）【】“”‘’《》]+/g;
  function prose(part) {
    if (cwd == null) return label(part);
    var pos = 0, out = '';
    part.replace(bare, function (word, offset) {
      var name = word.replace(/\.+$/, '');
      if (!name || /[?=]/.test(name) || /^www\./i.test(name)) return;
      var file = previewPath(name, cwd, false);
      if (!file) return;
      out += label(part.slice(pos, offset)) + hold(preview(file, label(name)));
      pos = offset + name.length;
    });
    return out + label(part.slice(pos));
  }
  h = h.split(/(\x03\d+\x03)/).map(function (part) {
    return part[0] === CP ? part : prose(part);
  }).join('');
  h = h.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  h = h.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
  h = h.replace(/(^|[\s(])_([^_]+)_(?=$|[\s).,!?])/g, '$1<em>$2</em>');
  h = h.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  return h.replace(/\x03(\d+)\x03/g, function (m, idx) { return tokens[+idx]; });
}
// 表格：按 GFM 切单元格（\| 为转义竖线，首尾竖线可省）
function mdCells(line) {
  var s = line.trim();
  if (s.charAt(0) === '|') s = s.slice(1);
  if (s.charAt(s.length - 1) === '|' && s.charAt(s.length - 2) !== '\\') s = s.slice(0, -1);
  var cells = [], cur = '';
  for (var k = 0; k < s.length; k++) {
    var c = s.charAt(k);
    if (c === '\\' && s.charAt(k + 1) === '|') { cur += '|'; k++; continue; }
    if (c === '|') { cells.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  cells.push(cur.trim());
  return cells;
}
function mdIsSep(l) {
  if (l.indexOf('|') < 0) return false;
  var cs = mdCells(l);
  return cs.length > 0 && cs.every(function (c) { return /^:?-+:?$/.test(c); });
}
function mdTable(head, sep, rows, inline) {
  var aligns = mdCells(sep).map(function (c) {
    var l = c.charAt(0) === ':', r = c.charAt(c.length - 1) === ':';
    return l && r ? 'center' : r ? 'right' : l ? 'left' : '';
  });
  var hs = mdCells(head);
  var cell = function (tag, txt, i) {
    var a = aligns[i] ? ' style="text-align:' + aligns[i] + '"' : '';
    return '<' + tag + a + '>' + inline(txt) + '</' + tag + '>';
  };
  var out = '<div class="tw"><table class="mtbl"><thead><tr>' +
    hs.map(function (c, i) { return cell('th', c, i); }).join('') + '</tr></thead><tbody>';
  rows.forEach(function (r) {
    var cs = mdCells(r), tr = '';
    for (var i = 0; i < hs.length; i++) tr += cell('td', cs[i] === undefined ? '' : cs[i], i);
    out += '<tr>' + tr + '</tr>';
  });
  return out + '</tbody></table></div>';
}
function mdBlocks(text, inline, terms) {
  var lines = text.split('\n'), html = [], i = 0, fence = BT + BT + BT;
  var isList = function (l) { return /^\s*([-*+]|\d+[.)])\s+/.test(l); };
  // 表格要看下一行是不是分隔行（|---|---|），所以带一个 lookahead
  var isTable = function (l, nx) { return l.indexOf('|') >= 0 && mdIsSep(nx || ''); };
  var isBlock = function (l, nx) {
    return l.slice(0, 3) === fence || /^#{1,6}\s+/.test(l) || /^\s*>/.test(l) ||
      isList(l) || /^\s*([-*_])\1\1+\s*$/.test(l) || isTable(l, nx);
  };
  while (i < lines.length) {
    var line = lines[i];
    if (line.slice(0, 3) === fence) {
      var lang = line.slice(3).trim().split(/\s+/)[0] || '';
      var buf = []; i++;
      while (i < lines.length && lines[i].slice(0, 3) !== fence) { buf.push(lines[i]); i++; }
      i++;
      html.push('<div class="codeblock"><div class="cbhead"><span class="cblang">' +
        esc(lang || 'code') + '</span><button type="button" class="cbcopy">复制</button></div>' +
        '<pre class="cb"><code>' + esc(sentinelize(buf.join('\n'), terms)) + '</code></pre></div>');
      continue;
    }
    var hm = line.match(/^(#{1,6})\s+(.*)$/);
    if (hm) {
      var lv = Math.min(6, hm[1].length + 2);
      html.push('<h' + lv + ' class="mh">' + inline(hm[2]) + '</h' + lv + '>'); i++; continue;
    }
    if (/^\s*([-*_])\1\1+\s*$/.test(line)) { html.push('<hr>'); i++; continue; }
    if (/^\s*>/.test(line)) {
      var q = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) { q.push(lines[i].replace(/^\s*>\s?/, '')); i++; }
      html.push('<blockquote>' + mdBlocks(q.join('\n'), inline, terms) + '</blockquote>'); continue;
    }
    if (isTable(line, lines[i + 1])) {
      var head = line, sep = lines[i + 1], rows = [];
      i += 2;
      while (i < lines.length && lines[i].indexOf('|') >= 0 && !/^\s*$/.test(lines[i])) {
        rows.push(lines[i]); i++;
      }
      html.push(mdTable(head, sep, rows, inline));
      continue;
    }
    if (isList(line)) {
      var ordered = /^\s*\d+[.)]\s+/.test(line), items = [];
      while (i < lines.length && isList(lines[i])) {
        items.push(lines[i].replace(/^\s*([-*+]|\d+[.)])\s+/, '')); i++;
      }
      html.push((ordered ? '<ol>' : '<ul>') +
        items.map(function (it) { return '<li>' + inline(it) + '</li>'; }).join('') +
        (ordered ? '</ol>' : '</ul>'));
      continue;
    }
    if (/^\s*$/.test(line)) { i++; continue; }
    var para = [];
    while (i < lines.length && !/^\s*$/.test(lines[i]) && !isBlock(lines[i], lines[i + 1])) {
      para.push(lines[i]); i++;
    }
    html.push('<p>' + para.map(inline).join('<br>') + '</p>');
  }
  return html.join('');
}
function md(text, terms, cwd) {
  var out = mdBlocks(text.replace(/[\x01-\x03]/g, ''), function (s) {
    return mdInline(s, terms, cwd);
  }, terms);
  return out.split(MA).join('<mark>').split(MB).join('</mark>');
}

// ---------- 筛选 ----------
function applyFilters(arr) {
  var proj = $('#fproj').value, sel = $('#ftime').value;
  var lo = 0, hi = Infinity;                       // 自定义区间按本地日历日，含首含尾
  if (sel === 'custom') {
    var f = $('#ffrom').value, t = $('#fto').value;
    if (f) lo = new Date(f + 'T00:00:00').getTime();
    if (t) hi = new Date(t + 'T23:59:59.999').getTime();
  } else if (+sel) {
    lo = Date.now() - (+sel) * 86400e3;
  }
  return arr.filter(function (s) {
    if (proj && s.project !== proj) return false;
    var ts = tsOf(s);
    if (ts < lo || ts > hi) return false;
    return true;
  });
}
function fillProjects() {
  var sel = $('#fproj'), cur = sel.value, ps = {};
  bySrc(sessions).forEach(function (s) { ps[s.project] = 1; });
  sel.innerHTML = '<option value="">全部项目</option>' +
    Object.keys(ps).sort().map(function (p) {
      return '<option value="' + esc(p) + '">' + esc(projName(p)) + '</option>';
    }).join('');
  sel.value = cur;
  syncCSel(sel);
}

// ---------- 列表 / 搜索 ----------
async function loadList() {
  var r = await fetch('api/sessions');
  if (r.status === 401) { showLogin(); return; }
  sessions = await r.json(); fillProjects(); render('');
}
function render(filter) {
  var list = $('#list'); list.innerHTML = '';
  var items = applyFilters(bySrc(sessions));
  if (filter) items = items.filter(function (s) {
    return fuzzy(s.title + ' ' + (s.firstPrompt || '') + ' ' + s.project, filter);
  });
  $('#count').textContent = items.length + ' 段对话';
  $('#mode').textContent = filter ? '标题过滤' : '';
  // 收藏组置顶
  var favItems = items.filter(function (s) { return favs[favKey(s)]; });
  if (favItems.length) {
    var fg = document.createElement('div'); fg.className = 'grp'; fg.textContent = '★ 收藏';
    list.appendChild(fg);
    favItems.forEach(function (s) { list.appendChild(itemEl(s, filter)); });
  }
  var byProj = {};
  items.forEach(function (s) { (byProj[s.project] = byProj[s.project] || []).push(s); });
  var projs = Object.keys(byProj).sort(function (a, b) {
    return Math.max.apply(0, byProj[b].map(tsOf)) - Math.max.apply(0, byProj[a].map(tsOf));
  });
  projs.forEach(function (proj) {
    var g = document.createElement('div'); g.className = 'grp'; g.textContent = projName(proj);
    list.appendChild(g);
    byProj[proj].forEach(function (s) { list.appendChild(itemEl(s, filter)); });
  });
  if (!items.length) emptyMsg(list, '无匹配');
}
function emptyMsg(list, t) {
  var e = document.createElement('div'); e.className = 'empty';
  e.style.marginTop = '40px'; e.textContent = t; list.appendChild(e);
}
function shortModel(m) { // 省地方：去掉 claude- 前缀与 -20250929 式日期后缀
  return (m || '').replace(/^claude-/, '').replace(/-\d{8}$/, '');
}
function sessionModels(s) { // usageByDay 里出现过的模型，按输出量降序
  var agg = {};
  Object.keys(s.usageByDay || {}).forEach(function (d) {
    var by = s.usageByDay[d];
    Object.keys(by).forEach(function (m) {
      if (m === '(unknown)') return;
      agg[m] = (agg[m] || 0) + (by[m].out || 0);
    });
  });
  return Object.keys(agg).sort(function (a, b) { return agg[b] - agg[a]; });
}
function extras(s) {
  var out = '';
  var m = s.lastModel || sessionModels(s)[0];
  if (m) out += '<span>' + esc(shortModel(m)) + '</span>';
  if (s.usage && s.usage.msgs) out += '<span>' + usageCost(s.usage) + '</span>';
  if (s.agentName) out += '<span>⚙ ' + esc(s.agentName) + '</span>';
  if (s.sidechainCount) out += '<span>🤖 ' + s.sidechainCount + ' 子代理</span>';
  if (s.hasSummary) out += '<span>📦 续接</span>';
  return out;
}
function isLive(s) { return Date.now() - s.mtime < 120e3; }
function itemEl(s, filter) {
  var el = document.createElement('div');
  el.className = 'item' + (current && current.id === s.id ? ' on' : '');
  var fv = favs[favKey(s)];
  el.innerHTML = '<div class="t">' + (fv ? '<span class="fstar">★</span>' : '') +
    (filter ? hi(s.title, [filter]) : esc(s.title)) + '</div>' +
    (fv && fv.note ? '<div class="fnote">' + esc(fv.note) + '</div>' : '') +
    '<div class="r">' + (isLive(s) ? '<span class="liveb">进行中</span>' : '') +
    '<span>' + rel(s.lastTs) + '</span><span>' + s.msgCount + ' 条</span>' +
    extras(s) + '</div>';
  el.onclick = function () { open(s); };
  return el;
}
function searchItemEl(s) {
  var el = document.createElement('div');
  el.className = 'item' + (current && current.id === s.id ? ' on' : '');
  var html = '<div class="t">' + hi(s.title, lastTerms) + '</div>';
  if (s.hits) html += '<div class="r"><span class="badge">' + s.hits +
    ' 处命中</span><span>' + rel(s.lastTs) + '</span>' + extras(s) + '</div>';
  if (s.snippet) html += '<div class="snip"><b>' + (s.snippet.kind === 'thinking' ? '💭 ' : '') +
    (s.snippet.role === 'user' ? '你' : s.snippet.role === 'agent' ? '子代理' : aiName(s.src)) +
    '：</b>' + hi(s.snippet.text, lastTerms) + '</div>';
  el.innerHTML = html;
  el.onclick = function () { open(s); };
  return el;
}
async function doSearch(q) {
  var inc = $('#fthink').checked ? '&thinking=1' : '';
  var res = await (await fetch('api/search?q=' + encodeURIComponent(q) + inc +
    '&src=' + SRC)).json();
  lastTerms = q.toLowerCase().split(/\s+/).filter(Boolean);
  res = applyFilters(res);
  var list = $('#list'); list.innerHTML = '';
  $('#count').textContent = res.length + ' 段命中'; $('#mode').textContent = '内容搜索';
  if (!res.length) { emptyMsg(list, '无匹配'); return; }
  res.forEach(function (s) { list.appendChild(searchItemEl(s)); });
}

// ---------- 会话渲染 ----------
// view：当前会话的加载状态。offset 是已加载区间的起点，上滚时继续往前取。
var view = { offset: 0, total: 0, terms: [], mode: 'main', loading: false, wrap: null, older: null };

function apiSession(s, params) {
  return fetch('api/session?project=' + encodeURIComponent(s.project) +
    '&id=' + encodeURIComponent(s.id) + '&src=' + (s.src || 'claude') +
    shareQ() + (params || ''))
    .then(function (r) { return r.json(); });
}
async function open(s, jumpIdx) {
  // 搜索模式或锚点跳转时全量加载（要能定位任意位置）；平时只取最近 PAGE 条
  var full = (searchMode && lastTerms.length) || jumpIdx != null;
  var data = await apiSession(s, full ? '&limit=0' : '&limit=' + PAGE);
  if (data.error) return;
  current = data;
  stopPane(); hideComposer();
  view = { offset: data.offset, total: data.total, terms: full ? lastTerms : [],
    mode: 'main', loading: false, wrap: null, older: null };
  syncNavBtns();
  $('#top').style.display = 'flex'; $('#ttl').textContent = data.title;
  $('#top').classList.remove('open'); $('#more').classList.remove('on'); // 换会话时收起操作栏
  var models = sessionModels(data);
  var mainModel = shortModel(data.lastModel || models[0] || '');
  var bits = [projName(data.project), '<span id="mcount">' + data.msgCount + ' 条消息</span>',
    mainModel ? ('<span class="mbadge" title="' + esc(models.map(shortModel).join(' / ') || mainModel) +
      '">' + esc(mainModel) + (models.length > 1 ? ' +' + (models.length - 1) : '') + '</span>') : '',
    '<span class="uchip" id="uchip" title="点击展开按模型的用量明细"></span>',
    data.agentName ? ('⚙ ' + esc(data.agentName)) : '',
    data.gitBranch ? ('⎇ ' + data.gitBranch) : '',
    data.cwd ? ('<span class="mono">' + esc(data.cwd) + '</span>') : '',
    data.firstTs ? new Date(data.firstTs).toLocaleString('zh-CN') : ''].filter(Boolean);
  $('#sub').innerHTML = bits.map(function (b) { return '<span>' + b + '</span>'; }).join('');
  hideUdetail(); // 换会话时收起用量明细
  $('#exp').onclick = function (e) { // 展开导出菜单（完整 / 纯对话）
    e.stopPropagation();
    $('#exp').parentNode.classList.toggle('open');
  };
  $('#expdd').querySelectorAll('button').forEach(function (b) {
    b.onclick = function () {
      $('#exp').parentNode.classList.remove('open');
      var a = document.createElement('a');
      a.href = 'api/export?project=' + encodeURIComponent(data.project) +
        '&id=' + encodeURIComponent(data.id) + '&src=' + (data.src || 'claude') +
        (b.dataset.mode === 'clean' ? '&mode=clean' : '') + shareQ();
      a.download = ''; document.body.appendChild(a); a.click(); a.remove();
    };
  });
  $('#del').onclick = function () { delSession(data); };
  if (SHARE) {
    $('#fav').style.display = 'none'; $('#share').style.display = 'none';
    $('#del').style.display = 'none'; // 访客只读，不能删
    $('#sub').innerHTML += '<span class="robadge">只读分享</span>';
  } else if (!ME.admin) { // 子账号：只读，收藏/删除藏掉，分享看权限
    $('#fav').style.display = 'none'; $('#del').style.display = 'none';
    $('#share').style.display = ME.canShare ? '' : 'none';
    $('#sub').innerHTML += '<span class="robadge">只读账号</span>';
  }
  showUsage(data);
  syncFavUI(data);
  renderChains(data);
  renderMain(data.messages);
  bindComposer(data);
  document.body.classList.remove('nav-open'); // 移动端选完会话收起抽屉
  if (jumpIdx != null) jumpToMsg(jumpIdx);
  history.replaceState(null, '', '#s=' +
    (data.src && data.src !== 'claude' ? data.src + ':' : '') +
    encodeURIComponent(data.project) + '/' +
    encodeURIComponent(data.id) + (jumpIdx != null ? '/' + jumpIdx : ''));
  scheduleLive();
  if (searchMode) doSearch($('#q').value.trim()); else render($('#q').value.trim());
}
function jumpToMsg(idx) {
  var el = $('#conv').querySelector('.msg[data-idx="' + idx + '"]');
  if (!el) return;
  if (cleanMode && el.classList.contains('no-text')) setCleanMode(false);
  el.scrollIntoView({ block: 'center' });
  el.classList.add('flash');
  setTimeout(function () { el.classList.remove('flash'); }, 2000);
}
// #s=[codex:|agy:]项目/会话ID[/消息序号] 直达定位
function navFromHash() {
  var m = location.hash.match(/^#s=(codex:|agy:)?([^/]+)\/([^/]+)(?:\/(\d+))?$/);
  if (!m) return;
  var s = { src: m[1] ? m[1].slice(0, -1) : 'claude',
    project: decodeURIComponent(m[2]), id: decodeURIComponent(m[3]) };
  var idx = m[4] === undefined ? null : +m[4];
  if (current && current.project === s.project && current.id === s.id && idx != null &&
      $('#conv').querySelector('.msg[data-idx="' + idx + '"]')) { jumpToMsg(idx); return; }
  open(s, idx);
}
window.addEventListener('hashchange', navFromHash);

// ---------- 收藏 ----------
async function loadFavs() {
  try { favs = await (await fetch('api/favs')).json(); } catch (e) { favs = {}; }
}
function syncFavUI(s) {
  var fv = favs[favKey(s)];
  var favSpan = $('#fav span');
  if (favSpan) favSpan.textContent = fv ? '已收藏' : '收藏';
  $('#fav').classList.toggle('on', !!fv);
  var inp = $('#favnote');
  inp.style.display = fv ? 'block' : 'none';
  inp.value = fv ? (fv.note || '') : '';
  $('#fav').onclick = function () { setFav(s, !fv, fv ? fv.note : ''); };
  inp.onkeydown = function (e) { if (e.key === 'Enter') { setFav(s, true, inp.value); inp.blur(); } };
  inp.onblur = function () { if (favs[favKey(s)]) setFav(s, true, inp.value); };
}
async function setFav(s, fav, note) {
  var old = JSON.stringify(favs[favKey(s)] || null);
  var r = await fetch('api/fav', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: s.project, id: s.id, src: s.src || 'claude',
      fav: fav, note: note || '' })
  });
  var j = await r.json();
  if (!j.ok) return;
  favs = j.favs;
  if (JSON.stringify(favs[favKey(s)] || null) === old) return; // 无变化不重绘
  if (current && current.id === s.id) syncFavUI(s);
  render($('#q').value.trim());
}

// ---------- 删除会话（删磁盘上的 .jsonl，不可恢复）----------
async function delSession(s) {
  if (!confirm('删除这段对话？\n\n将删除磁盘上的对话文件（含子代理侧链），不可恢复。')) return;
  var r = await fetch('api/delete', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: s.project, id: s.id, src: s.src || 'claude' })
  });
  var j = await r.json().catch(function () { return {}; });
  if (!j.ok) { alert('删除失败：' + (j.error || r.status)); return; }
  sessions = sessions.filter(function (x) { return favKey(x) !== favKey(s); });
  delete favs[favKey(s)];
  if (current && favKey(current) === favKey(s)) {   // 关掉正在看的这段
    current = null; clearTimeout(liveTimer); hideComposer();
    $('#top').style.display = 'none'; $('#chains').style.display = 'none'; hideUdetail();
    $('#conv').innerHTML = '<div class="empty">对话已删除</div>';
    history.replaceState(null, '', location.pathname + location.search);
  }
  if (searchMode) doSearch($('#q').value.trim()); else render($('#q').value.trim());
}

// ---------- 只读分享 ----------
$('#share').onclick = async function () {
  if (!current) return;
  var r = await fetch('api/share', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: current.project, id: current.id,
      src: current.src || 'claude', days: 7 })
  });
  var j = await r.json();
  if (!j.token) return;
  var link = location.origin + location.pathname + '?share=' + encodeURIComponent(j.token) +
    '#s=' + (current.src && current.src !== 'claude' ? current.src + ':' : '') +
    encodeURIComponent(current.project) + '/' + encodeURIComponent(current.id);
  var note = '只读链接（' + new Date(j.exp).toLocaleDateString('zh-CN') + ' 过期）：';
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(link).then(function () {
      var b = $('#share span') || $('#share'); b.textContent = '已复制';
      setTimeout(function () { b.textContent = '分享'; }, 1500);
    }, function () { window.prompt(note, link); });
  } else window.prompt(note, link);
};
// 访客只读视图：无侧栏，仅渲染 token 对应的会话
function showShareView() {
  $('#login').style.display = 'none'; $('#side').style.display = 'none';
  $('#main').style.display = 'flex';
  navFromHash();
}

// ---------- 实时跟踪进行中的会话 ----------
var liveTimer = null;
function scheduleLive() {
  clearTimeout(liveTimer);
  if (!current) return;
  // 活跃会话（2 分钟内有写入）3s 一查，闲置的 15s 一查
  liveTimer = setTimeout(pollLive, isLive(current) ? 3000 : 15000);
}
async function pollLive() {
  if (!current) return;
  if (document.hidden) { scheduleLive(); return; }
  try {
    var meta = await apiSession(current, '&meta=1');
    if (!current || meta.id !== current.id) return; // 期间切换了会话
    if (current.mtime !== meta.mtime) {
      current.mtime = meta.mtime;
      current.usage = meta.usage;
      current.usageByDay = meta.usageByDay;
      showUsage(current);
    }
    var mc = $('#mcount'); if (mc) mc.textContent = meta.total + ' 条消息';
    if (view.mode === 'main' && meta.total > view.total) {
      var delta = await apiSession(current,
        '&limit=' + (meta.total - view.total) + '&before=' + meta.total);
      if (!current || delta.id !== current.id || view.mode !== 'main') return;
      var conv = $('#conv');
      var follow = conv.scrollHeight - conv.scrollTop - conv.clientHeight < 150;
      delta.messages.forEach(function (m, j) {
        if (!m.isMeta) view.wrap.appendChild(msgEl(m, view.terms, false, delta.offset + j));
      });
      view.total = meta.total;
      if (follow) conv.scrollTop = conv.scrollHeight; // 在底部时自动跟随
    } else if (meta.total < view.total) {
      open(current); return; // 文件被重写（罕见），整体重开
    }
  } catch (e) { /* 网络抖动，下轮再试 */ }
  scheduleLive();
}
// 侧栏列表每分钟静默刷新（保持滚动位置；搜索模式不打扰）
setInterval(function () {
  if (document.hidden || searchMode) return;
  fetch('api/sessions').then(function (r) { return r.ok ? r.json() : null; })
    .then(function (d) {
      if (!d) return;
      var list = $('#list'), st = list.scrollTop;
      sessions = d; fillProjects(); render($('#q').value.trim());
      list.scrollTop = st;
    });
}, 60000);
function renderMain(msgs) {
  var conv = $('#conv'); conv.innerHTML = '';
  var wrap = document.createElement('div'); wrap.className = 'wrap';
  // 顺序：历史摘要横幅 → 「加载更早」按钮 → 消息
  (current.summaries || []).forEach(function (t) {
    var d = document.createElement('details'); d.className = 'pack block';
    d.innerHTML = '<summary>📦 历史摘要（此会话由压缩续接而来）</summary>' +
      '<div class="mdbody md">' + md(t, view.terms) + '</div>';
    d.style.marginBottom = '14px';
    wrap.appendChild(d);
  });
  var older = document.createElement('button'); older.id = 'older';
  older.onclick = loadOlder;
  wrap.appendChild(older);
  view.wrap = wrap; view.older = older;
  msgs.forEach(function (m, j) {
    if (!m.isMeta) wrap.appendChild(msgEl(m, view.terms, false, view.offset + j));
  });
  conv.appendChild(wrap);
  updateOlder();
  if (view.terms.length) { conv.scrollTop = 0; setupHits(); }
  else { hideHits(); conv.scrollTop = conv.scrollHeight; } // 平时从最新处看起
}
function updateOlder() {
  var b = view.older; if (!b) return;
  if (view.mode !== 'main' || view.offset <= 0) { b.style.display = 'none'; return; }
  b.style.display = 'block';
  b.textContent = '↑ 还有 ' + view.offset + ' 条更早消息（上滚或点击加载）';
}
async function loadOlder() {
  if (view.loading || view.offset <= 0 || view.mode !== 'main') return;
  view.loading = true;
  view.older.textContent = '加载中…';
  var data = await apiSession(current, '&limit=' + PAGE + '&before=' + view.offset);
  var conv = $('#conv'), prevH = conv.scrollHeight;
  var frag = document.createDocumentFragment();
  data.messages.forEach(function (m, j) {
    if (!m.isMeta) frag.appendChild(msgEl(m, view.terms, false, data.offset + j));
  });
  view.wrap.insertBefore(frag, view.older.nextSibling);
  view.offset = data.offset;
  conv.scrollTop += conv.scrollHeight - prevH; // 保持视口不跳
  updateOlder();
  view.loading = false;
}
$('#conv').addEventListener('scroll', function () {
  if (view.mode === 'main' && !view.loading && view.offset > 0 &&
      $('#conv').scrollTop < 300) loadOlder();
});

// ---------- 子代理侧链 ----------
function renderChains(data) {
  var box = $('#chains'); box.innerHTML = '';
  var scs = data.sidechains || [];
  if (!scs.length) { box.style.display = 'none'; return; }
  box.style.display = 'flex';
  var mainChip = document.createElement('button');
  mainChip.className = 'chip on'; mainChip.textContent = '主对话';
  mainChip.onclick = function () { switchChain(null); };
  box.appendChild(mainChip);
  scs.forEach(function (sc) {
    var c = document.createElement('button'); c.className = 'chip';
    c.title = sc.firstPrompt || sc.agentId;
    c.textContent = '🤖 ' + (sc.firstPrompt || sc.agentId).slice(0, 40) +
      ' · ' + sc.msgCount + '条';
    c.onclick = function () { switchChain(sc.agentId, c); };
    box.appendChild(c);
  });
}
async function switchChain(agentId, chipEl) {
  document.querySelectorAll('#chains .chip').forEach(function (c) { c.classList.remove('on'); });
  if (!agentId) {
    // 回主对话：重取最近一页（或搜索模式全量）
    view.mode = 'main';
    document.querySelector('#chains .chip').classList.add('on');
    var data = await apiSession(current, view.terms.length ? '&limit=0' : '&limit=' + PAGE);
    view.offset = data.offset; view.total = data.total;
    renderMain(data.messages);
    return;
  }
  chipEl.classList.add('on');
  view.mode = agentId;
  var sc = await (await fetch('api/sidechain?project=' + encodeURIComponent(current.project) +
    '&id=' + encodeURIComponent(current.id) + '&src=' + (current.src || 'claude') +
    '&agent=' + encodeURIComponent(agentId) + shareQ())).json();
  var conv = $('#conv'); conv.innerHTML = '';
  var wrap = document.createElement('div'); wrap.className = 'wrap';
  var head = document.createElement('div'); head.className = 'divider';
  head.textContent = '子代理侧链 · ' + sc.messages.length + ' 条';
  wrap.appendChild(head);
  sc.messages.forEach(function (m) {
    if (!m.isMeta) wrap.appendChild(msgEl(m, view.terms, true));
  });
  conv.appendChild(wrap); conv.scrollTop = 0;
  if (view.terms.length) setupHits(); else hideHits();
}

// ---------- 工具调用友好渲染 ----------
function shortPath(p) { return String(p || '').replace(/^\/(root|home\/[^/]+)\//, '~/'); }
// 工具块里的文档类文件（md/html…）给个「预览」按钮，点开全屏渲染磁盘上的当前内容。
// 只认绝对路径 / ~ 路径：相对路径没法知道当初的 cwd，解析出来会指错文件
var PV_RE = /\.(md|markdown|html?|svg|txt|json|csv|log)$/i;
function pvBtn(p) {
  p = String(p || '');
  if (SHARE || !ME.admin || !PV_RE.test(p) || !/^[/~]/.test(p)) return ''; // /api/file 仅管理员
  return ' <button class="pv" data-path="' + escAttr(p) +
    '" title="渲染预览（读取磁盘当前内容）">预览</button>';
}
function clip(s, n) {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n) + '…' : s;
}
function bodyDiv(html) { return '<div class="body">' + html + '</div>'; }
function diffBody(oldS, newS, terms) {
  var h = '';
  if (oldS) String(oldS).split('\n').forEach(function (l) {
    h += '<span class="dl">- ' + hi(l, terms) + '</span>';
  });
  if (newS) String(newS).split('\n').forEach(function (l) {
    h += '<span class="al">+ ' + hi(l, terms) + '</span>';
  });
  return '<div class="body diff">' + h + '</div>';
}
// codex 的 apply_patch 补丁按 +/- 上色（*** Add File: 等头部行保持原样）
function patchBody(patch, terms) {
  var h = '';
  String(patch).slice(0, 40000).split('\n').forEach(function (l) {
    var c = l.charAt(0);
    if (c === '+') h += '<span class="al">' + hi(l, terms) + '</span>';
    else if (c === '-' && l.slice(0, 3) !== '---') h += '<span class="dl">' + hi(l, terms) + '</span>';
    else h += hi(l, terms) + '\n';
  });
  return '<div class="body diff">' + h + '</div>';
}
// 注册表驱动：TOOL_VIEWS[工具名] = { match(inp)?, view(inp, terms, name) -> {sum, body?} }
// match 缺省 = 只按名字命中；view 不回 body 时走通用 JSON 展示。
// 加新工具的渲染 = 调一次 reg()，与 claude / codex 数据源无关。
var TOOL_VIEWS = {};
function reg(names, match, view) {
  names.split(' ').forEach(function (n) { TOOL_VIEWS[n] = { match: match, view: view }; });
}
// shell 类：$ 命令 + 注释行
function shellView(cmd, note, terms) {
  return { sum: '🖥 ' + esc(clip(cmd, 90)),
    body: bodyDiv('$ ' + hi(cmd, terms) + (note ? '\n\n# ' + hi(note, terms) : '')) };
}
// 待办 / 计划类：☑▶☐ 列表 + 完成计数
function planView(label, items, textOf, terms) {
  var done = items.filter(function (t) { return t.status === 'completed'; }).length;
  return { sum: '📋 ' + label + ' ' + done + '/' + items.length,
    body: bodyDiv(items.map(function (t) {
      var ic = t.status === 'completed' ? '☑' : t.status === 'in_progress' ? '▶' : '☐';
      return ic + ' ' + hi(textOf(t), terms);
    }).join('\n')) };
}
reg('Bash', function (i) { return i.command; }, function (i, t) {
  return shellView(i.command, i.description, t);
});
reg('exec_command', function (i) { return i.cmd; }, function (i, t) { // codex 的 shell 工具
  return shellView(i.cmd, i.workdir ? 'cwd ' + i.workdir : '', t);
});
reg('Read', function (i) { return i.file_path; }, function (i) {
  return { sum: '📖 Read · ' + esc(shortPath(i.file_path)) +
    (i.offset ? esc(' :' + i.offset + (i.limit ? '+' + i.limit : '')) : '') +
    pvBtn(i.file_path) };
});
reg('Write', function (i) { return i.file_path; }, function (i, t) {
  return { sum: '📝 Write · ' + esc(shortPath(i.file_path)) + pvBtn(i.file_path),
    body: bodyDiv(hi(String(i.content || '').slice(0, 20000), t)) };
});
reg('Edit', function (i) { return i.file_path; }, function (i, t) {
  return { sum: '✏️ Edit · ' + esc(shortPath(i.file_path)) + (i.replace_all ? ' · 全部替换' : '') +
    pvBtn(i.file_path),
    body: diffBody(i.old_string, i.new_string, t) };
});
reg('NotebookEdit', function (i) { return i.notebook_path; }, function (i) {
  return { sum: '✏️ NotebookEdit · ' + esc(shortPath(i.notebook_path)) };
});
reg('TodoWrite update_todos', function (i) { return Array.isArray(i.todos); }, function (i, t) {
  return planView('待办', i.todos, function (x) { return x.content || x.subject || ''; }, t);
});
reg('update_plan', function (i) { return Array.isArray(i.plan); }, function (i, t) { // codex 的计划工具
  return planView('计划', i.plan, function (x) { return x.step || ''; }, t);
});
reg('write_stdin', function (i) { return i.session_id !== undefined; }, function (i) {
  return { sum: '⌨ write_stdin' + (i.chars ? ' · ' + esc(clip(i.chars, 60)) : ' · （等待输出）') };
});
reg('web_search', null, function (i) { // codex 的联网搜索（input 是 action，可能只有 type）
  return { sum: '🌐 web_search' +
    (i.query || i.type ? ' · ' + esc(clip(i.query || i.type, 70)) : '') };
});
// agy（Antigravity CLI）的工具：args 是大驼峰字段，附带的 toolAction/toolSummary 是给
// CLI 状态行的提示语，不用专门展示（通用 JSON body 里能看到）
reg('view_file', function (i) { return i.AbsolutePath; }, function (i) {
  return { sum: '📖 view_file · ' + esc(shortPath(i.AbsolutePath)) + pvBtn(i.AbsolutePath) };
});
reg('list_dir', function (i) { return i.DirectoryPath; }, function (i) {
  return { sum: '📁 list_dir · ' + esc(shortPath(i.DirectoryPath)) };
});
reg('run_command', function (i) { return i.CommandLine; }, function (i, t) {
  return shellView(i.CommandLine, i.Cwd ? 'cwd ' + i.Cwd : '', t);
});
reg('grep_search', function (i) { return i.Query; }, function (i, t) {
  return { sum: '🔍 grep_search · ' + esc(clip(i.Query, 60)) +
    (i.SearchPath ? ' <span class="dim">' + esc(shortPath(i.SearchPath)) + '</span>' : '') };
});
reg('search_web', function (i) { return i.query; }, function (i) {
  return { sum: '🌐 search_web · ' + esc(clip(i.query, 70)) };
});
reg('read_url_content', function (i) { return i.Url || i.url; }, function (i) {
  return { sum: '🌐 read_url_content · ' + esc(clip(i.Url || i.url, 70)) };
});
reg('write_to_file', function (i) { return i.CodeContent !== undefined; }, function (i, t) {
  return { sum: '📝 write_to_file · ' + esc(shortPath(i.TargetFile || i.AbsolutePath || '')) +
    pvBtn(i.TargetFile || i.AbsolutePath),
    body: bodyDiv(hi(String(i.CodeContent || '').slice(0, 20000), t)) };
});
reg('replace_file_content', function (i) { return i.ReplacementContent !== undefined; },
  function (i, t) {
    return { sum: '✏️ replace_file_content · ' + esc(shortPath(i.TargetFile || '')) +
      (i.Description ? ' · ' + esc(clip(i.Description, 50)) : '') + pvBtn(i.TargetFile),
      body: diffBody(i.TargetContent || '', i.ReplacementContent, t) };
  });
reg('Task Agent', function (i) { return i.prompt || i.description; }, function (i, t, name) {
  return { sum: '🤖 ' + esc(name) + (i.subagent_type ? ' · ' + esc(i.subagent_type) : '') +
    ' · ' + esc(clip(i.description || '', 50)),
    body: bodyDiv(hi(i.prompt || '', t)) };
});
reg('TaskCreate', function (i) { return i.subject; }, function (i, t) {
  return { sum: '📋 建任务 · ' + esc(clip(i.subject, 70)),
    body: bodyDiv(hi(i.subject + (i.description ? '\n\n' + i.description : ''), t)) };
});
reg('TaskUpdate', function (i) { return i.taskId; }, function (i) {
  return { sum: '📋 任务 #' + esc(String(i.taskId)) +
    (i.status ? ' → ' + esc(i.status) : ' 更新') };
});
reg('Grep Glob', function (i) { return i.pattern; }, function (i, t, name) {
  return { sum: '🔍 ' + esc(name) + ' · ' + esc(clip(i.pattern, 60)) +
    (i.path ? ' <span class="dim">' + esc(shortPath(i.path)) + '</span>' : '') };
});
reg('WebFetch WebSearch', function (i) { return i.url || i.query; }, function (i, t, name) {
  return { sum: '🌐 ' + esc(name) + ' · ' + esc(clip(i.url || i.query, 70)) };
});
reg('AskUserQuestion', function (i) { return Array.isArray(i.questions); }, function (i, t) {
  return { sum: '❓ 提问 · ' + esc(clip((i.questions[0] || {}).question || '', 60)),
    body: bodyDiv(i.questions.map(function (q) {
      return hi(q.question || '', t) + '\n' + (q.options || []).map(function (o) {
        return '  ○ ' + hi(o.label || '', t);
      }).join('\n');
    }).join('\n\n')) };
});
reg('Skill', function (i) { return i.skill; }, function (i) {
  return { sum: '⚡ /' + esc(i.skill) + (i.args ? ' ' + esc(clip(i.args, 50)) : '') };
});
reg('ExitPlanMode EnterPlanMode', null, function (i, t, name) {
  return { sum: '🗺 ' + esc(name === 'EnterPlanMode' ? '进入规划模式' : '退出规划模式') };
});
// 字符串 input（codex custom_tool_call：apply_patch 补丁 / exec 脚本）单独一张表
var STR_TOOL_VIEWS = {
  apply_patch: function (inp, terms) {
    var pfiles = [], raws = [];
    inp.split('\n').forEach(function (l) {
      var m = l.match(/^\*\*\* (?:Add|Update) File: (.+)$/);
      if (m) raws.push(m[1]);
      m = m || l.match(/^\*\*\* Delete File: (.+)$/);
      if (m) pfiles.push(shortPath(m[1]));
    });
    return { sum: '✏️ apply_patch' + (pfiles.length ? ' · ' + esc(clip(pfiles.join(', '), 80)) : '') +
      raws.slice(0, 3).map(pvBtn).join(''), // 删除的文件不给预览按钮
      body: patchBody(inp, terms) };
  },
};
function toolView(name, inp, terms) {
  if (typeof inp === 'string') {
    var sv = STR_TOOL_VIEWS[name];
    if (sv) return sv(inp, terms);
    return { sum: '🖥 ' + esc(name) + ' · ' + esc(clip(inp, 80)),
      body: bodyDiv(hi(inp.slice(0, 20000), terms)) };
  }
  var e = TOOL_VIEWS[name];
  var v = e && (!e.match || e.match(inp)) ? e.view(inp, terms, name)
    : { sum: '🔧 ' + esc(name) };
  if (!v.body) v.body = bodyDiv(hi(JSON.stringify(inp, null, 2) || '', terms));
  return v;
}

// ---------- 消息 ----------
// 直接复制数据中的正文，避免从渲染后的 DOM 取文本时丢失 Markdown 和代码缩进。
async function copyMessageText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try { await navigator.clipboard.writeText(text); return; }
    catch (e) { /* HTTP / WebView 或权限受限时回退到选中文本复制 */ }
  }
  var active = document.activeElement, selection = window.getSelection();
  var ranges = [];
  if (selection) {
    for (var i = 0; i < selection.rangeCount; i++) ranges.push(selection.getRangeAt(i).cloneRange());
  }
  var field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.style.cssText = 'position:fixed;top:0;left:-9999px;font-size:16px';
  document.body.appendChild(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    if (!document.execCommand('copy')) throw new Error('copy failed');
  } finally {
    field.remove();
    if (active && active.isConnected) active.focus({ preventScroll: true });
    if (selection) {
      selection.removeAllRanges();
      ranges.forEach(function (range) { selection.addRange(range); });
    }
  }
}
function msgEl(m, terms, side, idx) {
  if (m.blocks.length === 1 && m.blocks[0].kind === 'compact') {
    var dv = document.createElement('div'); dv.className = 'divider';
    dv.textContent = m.blocks[0].text; return dv;
  }
  var el = document.createElement('div');
  var hasText = m.compact || m.blocks.some(function (b) {
    return (b.kind === 'text' || b.kind === 'compact') && (b.text || '').trim();
  });
  el.className = 'msg ' + m.role + (side && m.role === 'assistant' ? ' agent' : '') +
    (hasText ? '' : ' no-text');
  var who = m.role === 'user' ? (side ? '任务' : '你') :
            m.role === 'system' ? '系统' :
            (side ? '子代理' : aiName(current && current.src));
  var cwd = null;
  if (m.role === 'assistant' && ME.admin && !SHARE) {
    cwd = typeof m.cwd === 'string' ? m.cwd : (current && current.cwd) || '';
  }
  var inner = '';
  m.blocks.forEach(function (b) {
    if (b.kind === 'text')
      inner += '<div class="block md">' + md(b.text, terms, cwd) + '</div>';
    else if (b.kind === 'compact')
      inner += '<div class="divider">' + esc(b.text) + '</div>';
    else if (b.kind === 'thinking')
      inner += '<details class="think block"><summary>思考 · ' + b.text.length +
        ' 字</summary><div class="mdbody md">' + md(b.text, terms) + '</div></details>';
    else if (b.kind === 'tool_use') {
      var tv = toolView(b.name, b.input || {}, terms);
      var pvs = [];
      var sumMain = tv.sum.replace(/ ?<button class="pv"[^>]*>[^<]*<\/button>/g, function (m) {
        pvs.push(m.trim()); return '';
      });
      inner += '<details class="tool block"><summary><span class="tsum">' + sumMain +
        '</span>' + pvs.join('') + '</summary>' + tv.body + '</details>';
    }
    else if (b.kind === 'tool_result')
      inner += '<details class="tool block' + (b.isError ? ' terr' : '') +
        '"><summary><span class="tsum">' + (b.isError ? '⚠ 工具报错' : '↩ 工具结果') + ' · ' + (b.text || '').length +
        ' 字</span></summary><div class="body">' + hi((b.text || '').slice(0, 20000), terms) + '</div></details>';
  });
  if (m.compact) {
    inner = '<details class="pack block"><summary>📦 压缩摘要（续接会话的上文）</summary>' +
      '<div class="mdbody">' + inner + '</div></details>';
  }
  var anchor = '';
  if (!side && idx !== undefined) {
    el.dataset.idx = idx;
    anchor = '<button class="alink" title="复制此消息的直达链接" aria-label="复制直达链接">' +
      '<svg class="ico" style="width:13px;height:13px" viewBox="0 0 24 24">' +
      '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7.1-7.1l-1.7 1.7"/>' +
      '<path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7.1 7.1l1.7-1.7"/></svg></button>';
  }
  el.innerHTML = '<div class="who ' + m.role + '"><span class="who-tag">' + who +
    '</span></div><div class="bubble">' + anchor + inner + '</div>';
  var text = m.blocks.filter(function (b) { return b.kind === 'text'; })
    .map(function (b) { return b.text; }).join('\n\n');
  if (text) {
    el.classList.add('has-copy');
    var copy = document.createElement('button');
    copy.type = 'button'; copy.className = 'msg-copy';
    var icons = {
      idle: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>',
      done: '<path d="m5 12 4 4L19 6"/>',
      error: '<circle cx="12" cy="12" r="9"/><path d="M12 7v6m0 4h.01"/>'
    };
    function showCopyState(state) {
      var label = state === 'done' ? '已复制' : state === 'error' ? '复制失败，点击重试' : '复制原文';
      copy.dataset.state = state;
      copy.title = label;
      copy.setAttribute('aria-label', label);
      copy.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
        'stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" ' +
        'aria-hidden="true" focusable="false">' + icons[state] + '</svg>';
    }
    showCopyState('idle');
    copy.setAttribute('aria-live', 'polite');
    copy.onclick = async function () {
      copy.disabled = true;
      try { await copyMessageText(text); showCopyState('done'); }
      catch (e) { showCopyState('error'); }
      setTimeout(function () { showCopyState('idle'); copy.disabled = false; }, 1500);
    };
    el.appendChild(copy);
  }
  return el;
}
// 锚点按钮：事件委托，复制 #s= 直达链接
$('#conv').addEventListener('click', function (e) {
  var btn = e.target && e.target.closest ? e.target.closest('.alink') : null;
  if (!btn || !current) return;
  var msg = btn.closest('.msg');
  var link = location.origin + location.pathname + '#s=' +
    encodeURIComponent(current.project) + '/' + encodeURIComponent(current.id) +
    '/' + msg.dataset.idx;
  var done = function () {
    var orig = btn.innerHTML;
    btn.dataset.copied = '1';
    btn.innerHTML = '<svg class="ico" style="width:13px;height:13px" viewBox="0 0 24 24"><polyline points="5 12 10 17 19 7"/></svg>';
    setTimeout(function () { delete btn.dataset.copied; btn.innerHTML = orig; }, 1200);
  };
  if (navigator.clipboard && navigator.clipboard.writeText)
    navigator.clipboard.writeText(link).then(done, function () { window.prompt('复制链接：', link); });
  else window.prompt('复制链接：', link);
});
// 代码块一键复制（对话正文 + 预览浮层通用）
document.addEventListener('click', function (e) {
  var btn = e.target && e.target.closest ? e.target.closest('.cbcopy') : null;
  if (!btn) return;
  var box = btn.closest('.codeblock');
  var code = box && box.querySelector('pre.cb code');
  if (!code) return;
  copyMessageText(code.textContent || '').then(function () {
    btn.classList.add('done'); btn.textContent = '✓ 已复制';
    setTimeout(function () { btn.classList.remove('done'); btn.textContent = '复制'; }, 1500);
  }, function () {
    btn.textContent = '复制失败';
    setTimeout(function () { btn.textContent = '复制'; }, 1500);
  });
});

// ---------- 一键过滤工具调用与思考（只看输出）----------
var cleanMode = false;
try { cleanMode = localStorage.getItem('chv-clean') === '1'; } catch (e) {}
function syncCleanUI() {
  var conv = $('#conv'), btn = $('#cleanBtn');
  if (conv && conv.classList) conv.classList.toggle('clean', cleanMode);
  if (btn && btn.classList) {
    btn.classList.toggle('on', cleanMode);
    if (btn.setAttribute) btn.setAttribute('aria-pressed', cleanMode ? 'true' : 'false');
    btn.title = cleanMode
      ? '当前仅显示对话输出，点击恢复工具调用与思考'
      : '隐藏工具调用与思考，只看对话输出';
  }
}
function setCleanMode(on) {
  cleanMode = !!on;
  try { localStorage.setItem('chv-clean', cleanMode ? '1' : ''); } catch (e) {}
  syncCleanUI();
  if (current && view && view.terms && view.terms.length) setupHits();
}

// ---------- 搜索命中跳转 ----------
var hits = [], hitIdx = -1;
function setupHits() {
  hits = Array.prototype.slice.call($('#conv').querySelectorAll('mark')).filter(function (el) {
    return !cleanMode || !el.closest('details.tool, details.think, .msg.no-text');
  });
  // details 里的命中也要能跳过去：跳转时展开祖先 details
  hitIdx = -1;
  var bar = $('#hitbar');
  if (!hits.length) { bar.style.display = 'none'; return; }
  bar.style.display = 'flex';
  gotoHit(0);
}
function hideHits() { $('#hitbar').style.display = 'none'; hits = []; hitIdx = -1; }
function gotoHit(i) {
  if (!hits.length) return;
  if (hitIdx >= 0) hits[hitIdx].classList.remove('cur');
  hitIdx = ((i % hits.length) + hits.length) % hits.length;
  var el = hits[hitIdx];
  var p = el.parentElement;
  while (p) { if (p.tagName === 'DETAILS') p.open = true; p = p.parentElement; }
  el.classList.add('cur');
  el.scrollIntoView({ block: 'center' });
  $('#hitn').textContent = (hitIdx + 1) + ' / ' + hits.length + ' 处命中';
}
$('#hitPrev').onclick = function () { gotoHit(hitIdx - 1); };
$('#hitNext').onclick = function () { gotoHit(hitIdx + 1); };

// ---------- 用量统计面板 ----------
function fmtTok(n) {
  n = n || 0;
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(n);
}
function tile(v, k) {
  return '<div class="tile"><div class="v">' + v + '</div><div class="k">' + k + '</div></div>';
}
function fmtUSD(n) {
  n = n || 0;
  return '$' + (n >= 100 ? n.toFixed(0) : n >= 1 ? n.toFixed(2) : n.toFixed(3));
}
function usageCost(u) {
  if (u.unpriced && u.unpriced === u.msgs) return '暂无定价';
  var amount = u.cost > 0 && u.cost < 0.001 ? '不足 $0.001' : '≈' + fmtUSD(u.cost);
  return amount + (u.unpriced ? '（已定价部分）' : '');
}
function showUsage(data) {
  var el = $('#uchip'), u = data.usage || {};
  if (!el) return;
  el.parentElement.hidden = !u.msgs;
  el.textContent = '↑' + fmtTok(u.out) + ' ↓' + fmtTok(u.in) + ' · ' + usageCost(u);
  el.onclick = function () { toggleUdetail(data); };
  if ($('#udetail').classList.contains('show')) renderUdetail(data);
}
function usageRow(name, u, extra) {
  return '<tr><td>' + esc(name) + '</td>' + (extra || '') +
    '<td>' + u.msgs + '</td><td>' + fmtTok(u.out) + '</td><td>' + fmtTok(u.in) +
    '</td><td>' + fmtTok(u.cw) + '</td><td>' + fmtTok(u.cr) +
    '</td><td>' + usageCost(u) + '</td></tr>';
}
var USAGE_TH = '<th>消息</th><th>输出</th><th>输入</th><th>缓存写</th><th>缓存读</th><th>花费（估算）</th>';
// 顶栏用量小字 → 展开/收起本会话按模型的用量明细
function hideUdetail() {
  $('#udetail').classList.remove('show'); $('#udetail').innerHTML = '';
}
function toggleUdetail(data) {
  if ($('#udetail').classList.contains('show')) { hideUdetail(); return; }
  renderUdetail(data);
}
function renderUdetail(data) {
  var el = $('#udetail');
  var by = {}; // usageByDay（日期→模型→用量）压成 模型→用量
  Object.keys(data.usageByDay || {}).forEach(function (d) {
    Object.keys(data.usageByDay[d]).forEach(function (m) {
      var t = by[m] = by[m] || { in: 0, out: 0, cw: 0, cr: 0, msgs: 0, cost: 0 };
      var u = data.usageByDay[d][m];
      t.in += u.in || 0; t.out += u.out || 0; t.cw += u.cw || 0; t.cr += u.cr || 0;
      t.msgs += u.msgs || 0; t.cost += u.cost || 0;
      t.unpriced = (t.unpriced || 0) + (u.unpriced || 0);
    });
  });
  var rows = Object.keys(by).sort(function (a, b) { return by[b].out - by[a].out; })
    .map(function (m) { return usageRow(shortModel(m) || m, by[m]); }).join('');
  if (!rows) return;
  el.innerHTML = '<div class="tblwrap"><table class="stbl">' +
    '<tr><th>模型</th>' + USAGE_TH + '</tr>' + rows + '</table></div>';
  el.classList.add('show');
}
// 统计区间（UTC 日期，与后端按 timestamp 切出来的天对齐）
var statsRange = { preset: '30', from: '', to: '' };
function dayStr(d) { return new Date(d).toISOString().slice(0, 10); }
function shiftDay(day, n) { return dayStr(new Date(day + 'T00:00:00Z').getTime() + n * 86400e3); }
function daysBetween(a, b) {
  return Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400e3);
}
// 预设 -> {from,to}；'all' 交给后端（前端再用 range.minDay/maxDay 画图）
function presetRange(p) {
  var today = dayStr(Date.now());
  if (p === 'all') return { from: '', to: '' };
  if (p === 'year') return { from: today.slice(0, 4) + '-01-01', to: today };
  if (p === 'custom') return { from: statsRange.from, to: statsRange.to };
  return { from: shiftDay(today, -(+p - 1)), to: today };
}
// 区间太长时按周 / 月并柱，柱子数控制在 ~100 根以内
function bucketDays(from, to, daysMap) {
  var span = Math.max(1, Math.min(daysBetween(from, to) + 1, 3660));
  var unit = span <= 100 ? 'day' : span <= 400 ? 'week' : 'month';
  var list = [], index = {};
  for (var i = 0; i < span; i++) {
    var day = shiftDay(from, i);
    var key = unit === 'day' ? day
      : unit === 'week' ? shiftDay(from, Math.floor(i / 7) * 7)
      : day.slice(0, 7);
    var b = index[key];
    if (!b) {
      b = index[key] = {
        key: key, from: day, to: day,
        label: unit === 'month' ? key : key.slice(5),
        u: { in: 0, out: 0, cw: 0, cr: 0, msgs: 0, cost: 0 },
      };
      list.push(b);
    }
    b.to = day;
    var u = daysMap[day];
    if (u) {
      b.u.in += u.in; b.u.out += u.out; b.u.cw += u.cw; b.u.cr += u.cr;
      b.u.msgs += u.msgs; b.u.cost += u.cost || 0;
      b.u.unpriced = (b.u.unpriced || 0) + (u.unpriced || 0);
    }
  }
  return { unit: unit, list: list };
}
var UNIT_CN = { day: '每日', week: '每周', month: '每月' };
async function openStats() {
  var r = presetRange(statsRange.preset);
  var qs = ['src=' + SRC];
  if (r.from) qs.push('from=' + r.from);
  if (r.to) qs.push('to=' + r.to);
  var st = await (await fetch('api/stats?' + qs.join('&'))).json();
  current = null; view.mode = 'stats'; syncNavBtns(); clearTimeout(liveTimer);
  stopPane(); hideComposer();
  $('#top').style.display = 'none'; $('#chains').style.display = 'none'; hideUdetail(); hideHits();
  // 「全部」用库里数据的真实边界当区间；空库退化成今天
  var today = dayStr(Date.now());
  var cFrom = r.from || st.range.minDay || today;
  var cTo = r.to || st.range.maxDay || today;
  if (cTo < cFrom) cTo = cFrom;
  var bk = bucketDays(cFrom, cTo, st.days || {});
  var series = bk.list;
  var max = Math.max.apply(0, series.map(function (s) { return s.u.out; })) || 1;
  var bars = '', labels = '', peak = '', lblEvery = Math.ceil(series.length / 8);
  series.forEach(function (s, i) {
    var h = Math.round(s.u.out / max * 100);
    bars += '<div class="cbar" data-i="' + i + '"><i style="height:' + h + '%"></i></div>';
    labels += '<span>' + (i % lblEvery === 0 ? s.label : '') + '</span>';
    if (s.u.out === max && max > 0 && !peak)
      peak = '<div class="cpeak" style="left:' + ((i + 0.5) / series.length * 100) +
        '%;top:2px">' + fmtTok(s.u.out) + '</div>';
  });
  var presets = [['7', '近 7 天'], ['30', '近 30 天'], ['90', '近 90 天'], ['365', '近一年'],
    ['year', '今年'], ['all', '全部'], ['custom', '自定义']];
  var picker = '<div class="rpick">' + presets.map(function (p) {
    return '<button class="rbtn' + (statsRange.preset === p[0] ? ' on' : '') +
      '" data-p="' + p[0] + '">' + p[1] + '</button>';
  }).join('') +
    '<span class="rcustom"' + (statsRange.preset === 'custom' ? '' : ' style="display:none"') +
    '><input type="date" id="rfrom" value="' + (statsRange.from || cFrom) + '">' +
    '<span>→</span><input type="date" id="rto" value="' + (statsRange.to || cTo) + '">' +
    '<button class="rbtn" id="rgo">查询</button></span>' +
    '<span class="rnote">' + cFrom + ' ~ ' + cTo + '（UTC）</span></div>';
  var t = st.totals;
  var projRows = Object.keys(st.byProject).sort(function (a, b) {
    return st.byProject[b].out - st.byProject[a].out;
  }).map(function (pj) {
    var u = st.byProject[pj];
    return usageRow(projName(pj), u, '<td>' + u.sessions + '</td>');
  }).join('');
  var modelRows = Object.keys(st.byModel).sort(function (a, b) {
    return st.byModel[b].out - st.byModel[a].out;
  }).map(function (m) { return usageRow(m, st.byModel[m]); }).join('');
  $('#conv').innerHTML = '<div class="wrap stats"><div class="termbar"><b>用量统计</b><span>' +
    esc(aiName(SRC)) + ' · 按时间区间汇总</span></div>' + picker +
    '<div class="tiles">' +
    tile(t.sessions, '会话') + tile(t.msgTotal, '消息') +
    tile(fmtTok(t.out), '输出 token') + tile(fmtTok(t.in), '输入 token') +
    tile(fmtTok(t.cw), '缓存写入') + tile(fmtTok(t.cr), '缓存读取') +
    tile(usageCost(t), '花费（估算）') +
    '</div>' +
    '<h3>' + UNIT_CN[bk.unit] + '输出 token</h3>' +
    '<div class="chart">' + peak + '<div class="cbars">' + bars + '</div>' +
    '<div class="cxl">' + labels + '</div><div class="ctip" id="ctip"></div></div>' +
    '<h3>按项目</h3><div class="tblwrap"><table class="stbl">' +
    '<tr><th>项目</th><th>会话</th>' + USAGE_TH + '</tr>' + projRows + '</table></div>' +
    '<h3>按模型</h3><div class="tblwrap"><table class="stbl">' +
    '<tr><th>模型</th>' + USAGE_TH + '</tr>' + modelRows + '</table></div>' +
    '</div>';
  $('#conv').scrollTop = 0;
  // 区间选择
  $('#conv').querySelectorAll('.rbtn[data-p]').forEach(function (b) {
    b.onclick = function () {
      var p = b.dataset.p;
      if (p === 'custom' && statsRange.preset !== 'custom') {
        if (!statsRange.from) { statsRange.from = cFrom; statsRange.to = cTo; }
      }
      statsRange.preset = p;
      openStats();
    };
  });
  if ($('#rgo')) {
    $('#rgo').onclick = function () {
      var f = $('#rfrom').value, tt = $('#rto').value;
      if (!f || !tt) return;
      if (f > tt) { var sw = f; f = tt; tt = sw; }
      statsRange = { preset: 'custom', from: f, to: tt };
      openStats();
    };
  }
  // 悬浮提示：逐条柱子显示当格完整拆解
  var tip = $('#ctip');
  document.querySelectorAll('.cbar').forEach(function (bar) {
    bar.addEventListener('mouseenter', function () {
      var s = series[+bar.dataset.i];
      var u = s.u;
      var head = s.from === s.to ? s.from : s.from + ' ~ ' + s.to;
      tip.innerHTML = '<b>' + head + '</b><br>输出 ' + fmtTok(u.out) +
        ' · 输入 ' + fmtTok(u.in) + '<br>缓存写 ' + fmtTok(u.cw) +
        ' · 读 ' + fmtTok(u.cr) + '<br>' + u.msgs + ' 条回复 · ' + usageCost(u);
      tip.style.display = 'block';
      var r = bar.getBoundingClientRect(), c = bar.closest('.chart').getBoundingClientRect();
      var x = r.left - c.left + r.width / 2;
      tip.style.left = Math.min(Math.max(x - 60, 4), c.width - 150) + 'px';
      tip.style.top = '20px';
    });
    bar.addEventListener('mouseleave', function () { tip.style.display = 'none'; });
  });
  render($('#q').value.trim());
}

// ---------- tmux 控制台 ----------
// 语义化控制：后端解析终端状态（菜单/忙碌/空闲），这里渲染成原生控件；
// 点按钮 / 发消息再经 /api/tmux/send 翻译成按键注回 CLI。裸终端画面只作兜底。
var TMUX = { enabled: false, panes: [], loaded: false };
function encCwd(p) { return String(p || '').replace(/[^A-Za-z0-9]/g, '-'); }
async function loadTmux() {
  try { TMUX = await (await fetch('api/tmux')).json(); }
  catch (e) { TMUX = { enabled: false, panes: [] }; }
  TMUX.loaded = true;
  var tb = $('#termBtn');
  if (tb) tb.style.display = TMUX.enabled ? '' : 'none';
  if (TMUX.enabled && !SHARE && !badgeTimer) pollTermBadge();
  return TMUX;
}

// ---- ANSI → HTML（只认 SGR 着色，其余转义丢弃；终端画面固定深底）----
var PAL = ['#20232a', '#e05561', '#8cc265', '#d3b45e', '#4aa5f0', '#c162de', '#42b3c2', '#cfd3dc',
  '#5c6370', '#ff616e', '#a5e075', '#f0c674', '#4dc4ff', '#de73ff', '#4cd1e0', '#ffffff'];
function ansi256(n) {
  n = +n;
  if (n < 16) return PAL[n];
  if (n < 232) {
    n -= 16;
    var v = function (x) { return x ? 55 + x * 40 : 0; };
    return 'rgb(' + v(Math.floor(n / 36)) + ',' + v(Math.floor(n % 36 / 6)) + ',' + v(n % 6) + ')';
  }
  var l = 8 + (n - 232) * 10;
  return 'rgb(' + l + ',' + l + ',' + l + ')';
}
function sgrApply(st, params) {
  var ps = params ? params.split(/[;:]/).map(Number) : [0];
  for (var i = 0; i < ps.length; i++) {
    var c = ps[i];
    if (c === 0 || isNaN(c)) { st.fg = st.bg = null; st.b = st.d = st.i = st.u = st.inv = 0; }
    else if (c === 1) st.b = 1; else if (c === 2) st.d = 1;
    else if (c === 3) st.i = 1; else if (c === 4) st.u = 1; else if (c === 7) st.inv = 1;
    else if (c === 22) { st.b = 0; st.d = 0; } else if (c === 23) st.i = 0;
    else if (c === 24) st.u = 0; else if (c === 27) st.inv = 0;
    else if (c >= 30 && c <= 37) st.fg = PAL[c - 30];
    else if (c === 39) st.fg = null;
    else if (c >= 40 && c <= 47) st.bg = PAL[c - 40];
    else if (c === 49) st.bg = null;
    else if (c >= 90 && c <= 97) st.fg = PAL[c - 90 + 8];
    else if (c >= 100 && c <= 107) st.bg = PAL[c - 100 + 8];
    else if (c === 38 || c === 48) {
      var fg = c === 38, mode = ps[i + 1], col = null;
      if (mode === 5) { col = ansi256(ps[i + 2]); i += 2; }
      else if (mode === 2) { col = 'rgb(' + ps[i + 2] + ',' + ps[i + 3] + ',' + ps[i + 4] + ')'; i += 4; }
      if (col) { if (fg) st.fg = col; else st.bg = col; }
    }
  }
}
function sgrStyle(st) {
  var fg = st.fg, bg = st.bg;
  if (st.inv) { var t = fg || '#cfd3dc'; fg = bg || '#14161b'; bg = t; }
  var s = '';
  if (fg) s += 'color:' + fg + ';';
  if (bg) s += 'background:' + bg + ';';
  if (st.b) s += 'font-weight:700;';
  if (st.d) s += 'opacity:.6;';
  if (st.i) s += 'font-style:italic;';
  if (st.u) s += 'text-decoration:underline;';
  return s;
}
var ESC_CH = String.fromCharCode(27), BEL_CH = String.fromCharCode(7);
function ansiToHtml(s) {
  // 先丢弃 OSC / 非 SGR 的 CSI / 字符集切换与杂散控制符
  s = String(s)
    .replace(new RegExp(ESC_CH + '\\][^' + BEL_CH + ESC_CH + ']*(' + BEL_CH + '|' + ESC_CH + '\\\\)?', 'g'), '')
    .replace(new RegExp(ESC_CH + '\\[[0-9;?:]*[A-LN-Za-ln-z]', 'g'), '')
    .replace(new RegExp(ESC_CH + '[()][0-9A-B]', 'g'), '')
    .replace(/[\u0000-\u0008\u000b-\u001a\u001c-\u001f]/g, '');
  var re = new RegExp(ESC_CH + '\\[([0-9;:]*)m', 'g');
  var st = { fg: null, bg: null, b: 0, d: 0, i: 0, u: 0, inv: 0 };
  var out = '', last = 0, m;
  var flush = function (txt) {
    if (!txt) return;
    var sty = sgrStyle(st);
    var body = cellAlign(esc(txt));
    out += sty ? '<span style="' + sty + '">' + body + '</span>' : body;
  };
  while ((m = re.exec(s))) {
    flush(s.slice(last, m.index));
    sgrApply(st, m[1]);
    last = re.lastIndex;
  }
  flush(s.slice(last));
  return out;
}
// 终端网格对齐：浏览器字体里 CJK ≠ 2×拉丁宽、制表线也可能不是 1 格，TUI 边框会错位。
// 全角字符强制 2 格、制表线强制 1 格：修正量由 termCellCSS() 实测字宽后写进 CSS 变量。
var TERM_WIDE_RE = /[ᄀ-ᅟ⺀-〾ぁ-㏿㐀-䶿一-鿿ꀀ-꓏가-힣豈-﫿︰-﹏！-｠￠-￦]+/g;
var TERM_BOX_RE = /[─-╿]+/g;
function cellAlign(escaped) {
  return escaped
    .replace(TERM_WIDE_RE, '<span class="tw">$&</span>')
    .replace(TERM_BOX_RE, '<span class="tb">$&</span>');
}
function termCellCSS() {
  var pre = $('#termpre');
  if (!pre) return;
  var mk = function (t) {
    var p = document.createElement('span');
    p.style.cssText = 'position:absolute;visibility:hidden;white-space:pre;letter-spacing:0';
    p.textContent = t; pre.appendChild(p);
    var w = p.getBoundingClientRect().width; p.remove(); return w;
  };
  var cw = mk(new Array(51).join('0')) / 50;
  if (!cw) return;
  pre.style.setProperty('--lsw', (2 * cw - mk(new Array(11).join('中')) / 10).toFixed(3) + 'px');
  pre.style.setProperty('--lsb', (cw - mk(new Array(11).join('─')) / 10).toFixed(3) + 'px');
}

// ---- 控制条（会话视图与终端视图共用底部 #composer）----
var COMP = { target: null, host: '', hostName: '', mode: null, sig: '' }; // mode: 'session' | 'pane'
var cstateTimer = null, paneTimer = null, badgeTimer = null;
function paneLabel(pn) {
  return pn.win !== undefined ? (pn.session + ':' + pn.win + '.' + pn.paneIdx) : (pn.session + ' (' + pn.id + ')');
}
var HUMAN_SEEN = null, HUMAN_UNREAD = 0;
function loadHumanSeen() {
  if (HUMAN_SEEN) return HUMAN_SEEN;
  try {
    var arr = JSON.parse(localStorage.getItem('chv-human-seen') || 'null');
    HUMAN_SEEN = Array.isArray(arr) ? arr : null;
  } catch (e) { HUMAN_SEEN = null; }
  return HUMAN_SEEN;
}
function saveHumanSeen(arr) {
  HUMAN_SEEN = arr.slice(-120);
  try { localStorage.setItem('chv-human-seen', JSON.stringify(HUMAN_SEEN)); } catch (e) { /* */ }
}
function ccShowToast(msg) {
  var box = $('#cctoasts');
  if (!box) return;
  while (box.children.length >= 4) box.firstElementChild.remove();
  var el = document.createElement('div');
  el.className = 'cctoast';
  var from = msg.fromLabel || msg.from || 'agent';
  var isAsk = msg.kind === 'ask';
  el.innerHTML = '<div class="cctoast-hd"><b>💬 ' + esc(from) + '</b>' +
    '<span class="cc-kind ' + esc(msg.kind || 'note') + '">' + esc(msg.kind || 'note') + '</span>' +
    '<span>' + esc(fmtRelTime(msg.ts)) + '</span>' +
    '<button class="cctoast-x" title="关闭">✕</button></div>' +
    '<div class="cctoast-body">' + esc(msg.body || '') + '</div>' +
    '<div class="cctoast-acts">' +
    (from !== 'human' ? '<button class="primary cc-t-reply">回复</button>' : '') +
    '<button class="cc-t-view">查看</button></div>';
  var dismiss = function () { if (el.parentNode) el.remove(); };
  el.querySelector('.cctoast-x').onclick = dismiss;
  var rb = el.querySelector('.cc-t-reply');
  if (rb) {
    rb.onclick = async function () {
      dismiss();
      HUMAN_UNREAD = 0;
      if (view.mode !== 'term') await openTermList();
      ccPrefillSend(from, isAsk ? 'reply' : 'ask', isAsk ? msg.id : '');
    };
  }
  el.querySelector('.cc-t-view').onclick = async function () {
    dismiss();
    HUMAN_UNREAD = 0;
    if (view.mode !== 'term') await openTermList();
    var wrap = $('.ccwrap');
    if (wrap && window.matchMedia('(max-width:900px)').matches) ccSetMobileTab('feed');
    var card = document.querySelector('.cc-log[data-lid="' + String(msg.id || '').replace(/"/g, '\\"') + '"]');
    if (card) {
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      card.classList.add('flash');
      setTimeout(function () { card.classList.remove('flash'); }, 1800);
    }
  };
  box.appendChild(el);
  setTimeout(dismiss, msg.kind === 'note' ? 15000 : 35000);
}
function ccProcessHumanInbox(inbox) {
  if (!Array.isArray(inbox)) return;
  var seen = loadHumanSeen();
  if (!seen) {
    // 首次打开页面：把已有历史记为已见，不刷屏旧消息
    saveHumanSeen(inbox.map(function (m) { return m.id; }));
    return;
  }
  var fresh = [];
  for (var i = inbox.length - 1; i >= 0; i--) {
    var m = inbox[i];
    if (m && m.id && seen.indexOf(m.id) < 0) {
      seen.push(m.id);
      fresh.push(m);
    }
  }
  if (!fresh.length) return;
  saveHumanSeen(seen);
  if (view.mode !== 'term') HUMAN_UNREAD += fresh.length;
  fresh.slice(-3).forEach(ccShowToast);
}
function updateTermBadge(count) {
  var btn = $('#termBtn');
  if (!btn) return;
  var total = (count || 0) + (view.mode === 'term' ? 0 : HUMAN_UNREAD);
  var b = btn.querySelector('.tbadge');
  if (total > 0) {
    if (!b) { b = document.createElement('span'); b.className = 'tbadge'; btn.appendChild(b); }
    b.textContent = total > 99 ? '99+' : String(total);
    btn.title = '总控台（' + (count || 0) + ' 待审批' + (HUMAN_UNREAD ? ' · ' + HUMAN_UNREAD + ' 条新消息' : '') + '）';
  } else {
    if (b) b.remove();
    btn.title = '总控台 / tmux 控制台';
  }
}
async function pollTermBadge() {
  clearTimeout(badgeTimer);
  if (!TMUX.enabled || SHARE) return;
  if (!document.hidden && view.mode !== 'term') {
    try {
      var r = await fetch('api/console/overview');
      if (r.ok) {
        var ov = await r.json();
        if (ov && ov.enabled) {
          CC.ov = ov;
          TMUX.panes = (ov.local && ov.local.panes) || [];
        }
        ccProcessHumanInbox(ov.humanInbox || []);
        updateTermBadge((ov.pendingApprovals || []).length);
      }
    } catch (e) { /* 静默重试 */ }
  }
  badgeTimer = setTimeout(pollTermBadge, 10000);
}
// 窗格上后端认出的会话（sid）与当前打开的会话是否同一条
function paneIsSession(pn, data) {
  return !!(pn && data && pn.sid && pn.sid === data.id && (pn.ssrc || 'claude') === (data.src || 'claude'));
}
// opts（会话视图）：{ data, cands }——cands 是所有可选窗格，多于一个时给下拉让用户改绑
function showComposer(pn, mode, opts) {
  opts = opts || {};
  COMP = { target: pn.id, host: opts.host || '', hostName: opts.hostName || '', mode: mode, sig: '' };
  $('#composer').classList.add('show');
  $('#cterm').style.display = mode === 'pane' ? 'none' : '';
  $('#ckill').style.display = mode === 'session' ? '' : 'none'; // 会话头部的「关 tmux」
  var tg = $('#ctarget'), cands = opts.cands || [], exact = paneIsSession(pn, opts.data);
  var desc = function (c) {
    return paneLabel(c) + ' · ' + (c.cmd || c.agent || '') + ' · ' + (c.cwd || '') +
      (paneIsSession(c, opts.data) ? ' · ✓ 本会话' : c.sid ? ' · 别的会话' : '');
  };
  if (mode === 'session' && cands.length > 1) {
    tg.innerHTML = '→ tmux <select id="cpick">' + cands.map(function (c) {
      return '<option value="' + esc(c.id) + '"' + (c.id === pn.id ? ' selected' : '') + '>' +
        esc(desc(c)) + '</option>';
    }).join('') + '</select>' +
      (exact ? '' : '<span class="cwarn">按目录猜的，同目录有多个窗格，发错请在此改选</span>');
    $('#cpick').onchange = function () {
      var c = cands.filter(function (x) { return x.id === $('#cpick').value; })[0];
      if (!c) return;
      try { localStorage.setItem(paneKey(opts.data), c.id); } catch (e) { /* 隐私模式 */ }
      showComposer(c, mode, opts);
    };
  } else {
    tg.textContent = (COMP.host ? ('→ 远端 ' + (COMP.hostName || COMP.host) + ' · ') : '→ tmux ') +
      desc(pn) + (mode === 'session' && !exact && !pn.sid ? '（按目录猜的）' : '');
  }
  $('#cstate').innerHTML = '';
  if (mode === 'session') schedCState(400);
}
function paneKey(data) { return 'chv-pane:' + (data.src || 'claude') + ':' + data.id; }
function hideComposer() {
  COMP = { target: null, host: '', hostName: '', mode: null, sig: '' };
  clearTimeout(cstateTimer);
  $('#composer').classList.remove('show');
  $('#ckill').style.display = 'none';
  $('#cstate').innerHTML = '';
}
function schedCState(ms) { clearTimeout(cstateTimer); cstateTimer = setTimeout(pollCState, ms); }
async function pollCState() {
  if (!COMP.target || COMP.mode !== 'session') return;
  if (document.hidden) { schedCState(4000); return; }
  try {
    var j = await (await fetch('api/tmux/pane?lite=1&lines=60&t=' +
      encodeURIComponent(COMP.target))).json();
    if (!COMP.target || COMP.mode !== 'session') return;
    if (j.error) { hideComposer(); return; } // 窗格没了
    updateCState(j.state);
  } catch (e) { /* 网络抖动，下轮再试 */ }
  schedCState(2500);
}
var MODE_CN = { 'manual mode': '手动', 'accept edits': '自动改', 'auto-accept': '自动改',
  'plan mode': '规划', 'bypass permissions': '放飞', 'bypassing permissions': '放飞',
  'auto mode': '自动' };
function updateCState(st) {
  var sig = JSON.stringify(st);
  if (sig === COMP.sig) return;
  COMP.sig = sig;
  // ⇧Tab 按钮上带出当前权限模式，切完立刻能看到落在哪个档
  var mb = document.querySelector('#composer .ckey[data-k=BTab]');
  if (mb) mb.textContent = st.mode ? '⇧Tab ' + (MODE_CN[st.mode] || st.mode) : '⇧Tab';
  var el = $('#cstate'), h = '';
  if (st.kind === 'menu') {
    if (st.question) h += '<div class="cq">' + esc(st.question) + '</div>';
    h += '<div class="copts">' + st.options.map(function (o) {
      return '<button class="copt' + (o.sel ? ' sel' : '') + '" data-n="' +
        (st.nav ? o.i : o.n) + '">' + (st.nav ? '' : '<b>' + o.n + '</b>') + esc(o.label) +
        (o.desc ? '<small>' + esc(o.desc) + '</small>' : '') + '</button>';
    }).join('') + '</div>';
  } else if (st.kind === 'busy') {
    h = '<div class="cbusy">正在执行…（Esc 可打断，此时发出的消息会排队）</div>';
  }
  el.innerHTML = h;
  el.querySelectorAll('.copt').forEach(function (b) {
    b.onclick = function () {
      b.disabled = true;
      if (st.nav) {
        // 无编号菜单（agy 信任框 / 模型选择器等）：按数字无效，换算成 ↑/↓ 步数 + 回车
        var cur = 0;
        st.options.forEach(function (o) { if (o.sel) cur = o.i; });
        var d = (+b.dataset.n) - cur, keys = [];
        for (var k = 0; k < Math.abs(d); k++) keys.push(d > 0 ? 'Down' : 'Up');
        keys.push('Enter');
        sendTmux({ keys: keys });
        return;
      }
      // codex 的菜单按数字只移动光标，要补一个回车确认（st.enter 由后端从提示行识别）
      var p = { text: String(b.dataset.n) };
      if (st.enter) p.keys = ['Enter'];
      sendTmux(p);
    };
  });
}
async function sendTmux(payload) {
  if (!COMP.target) return;
  payload.t = COMP.target;
  var url = 'api/tmux/send';
  if (COMP.host) {
    payload.host = COMP.host;
    url = 'api/console/remote/input';
  }
  try {
    var r = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    var j = await r.json().catch(function () { return {}; });
    if (!j.ok) { alert('发送失败：' + (j.error || r.status)); return; }
    COMP.sig = ''; // 状态马上会变，强制下轮重绘
    if (COMP.mode === 'session') schedCState(600);
    else if (COMP.mode === 'pane') { // 发过键立刻回快档，马上看到反应
      paneIdle = 0; clearTimeout(paneTimer);
      paneHold = 0; panePend = ''; // 发了命令就是想看结果：解除冻结、跳回底部
      var scr = $('#termscr');
      if (scr) { scr.scrollTop = scr.scrollHeight; $('#tresume').style.display = 'none'; }
      var pt = COMP.target, ph = COMP.host;
      paneTimer = setTimeout(function () { pollPane(pt, ph); }, 300);
    }
  } catch (e) { alert('发送失败：' + e); }
}
// 会话视图：找到这条会话对应的 tmux 窗格才显示控制条。
// 优先后端认出来的会话 id（pn.sid：claude 从 ~/.claude/sessions/<pid>.json、codex/agy 从进程打开的
// 文件），这才是真绑定；认不出才退回 cwd / 项目名匹配——且跳过已确认属于别的会话的窗格，
// 同目录仍有多个候选时先用用户上次选过的（localStorage），再优先 agent 进程的窗格，并给下拉改选
function pickPane(panes, data) {
  var exact = panes.filter(function (pn) { return paneIsSession(pn, data); })[0];
  var cands = panes.filter(function (pn) {
    if (pn.sid && !paneIsSession(pn, data)) return false; // 已确认是别的会话的
    return (data.cwd && pn.cwd === data.cwd) || encCwd(pn.cwd) === data.project;
  });
  if (exact && cands.indexOf(exact) < 0) cands.unshift(exact); // 进程里 cd 走了也认
  var pn = exact;
  if (!pn) {
    var saved = null;
    try { saved = localStorage.getItem(paneKey(data)); } catch (e) { /* */ }
    pn = cands.filter(function (x) { return x.id === saved; })[0] ||
      cands.filter(function (x) { return x.claude; })[0] || cands[0];
  }
  return { pane: pn || null, cands: cands };
}
async function bindComposer(data) {
  if (SHARE || (TMUX.loaded && !TMUX.enabled)) return;
  await loadTmux();
  if (!TMUX.enabled || !current || current.id !== data.id || view.mode !== 'main') return;
  var r = pickPane(TMUX.panes || [], data);
  if (r.pane) showComposer(r.pane, 'session', { data: data, cands: r.cands });
}

// ---- 终端视图（窗格列表 / 单窗格裸终端）----
function stopPane() {
  clearTimeout(paneTimer); paneTimer = null;
  if (typeof CC !== 'undefined' && CC.logsFollowTimer) {
    clearTimeout(CC.logsFollowTimer); CC.logsFollowTimer = null;
  }
}
// 服务器状态条：内存/负载 + 「还能再开几个 agent」（数据来自 /api/tmux/sys）
function fmtMem(b) {
  if (!isFinite(b)) return '?';
  var g = b / 1073741824;
  return g >= 10 ? Math.round(g) + 'G' : g >= 1 ? g.toFixed(1) + 'G'
    : Math.round(b / 1048576) + 'M';
}
function sysBarHTML(sys) {
  if (!sys || !sys.mem || !sys.mem.total) return '';
  var used = sys.mem.total - sys.mem.avail;
  var pct = Math.max(0, Math.min(100, Math.round(used / sys.mem.total * 100)));
  var est = sys.est || {}, n = est.canOpen || 0;
  var cls = n >= 2 ? 'ok' : n === 1 ? 'tight' : 'full';
  var barCls = pct >= 90 ? ' full' : pct >= 75 ? ' tight' : '';
  var h = '<div class="sysbar" id="sysbar">' +
    '<span class="est ' + cls + '">还能再开约 <b>' + n + '</b> 个 agent</span>' +
    '<span title="每个 agent 按 ' + fmtMem(est.perAgent) +
    (est.sampled ? '（' + est.sampled + ' 个现有窗格实测中位数）' : '（默认估计值）') +
    ' 估算，并给系统留了余量"><span class="membar' + barCls + '"><i style="width:' + pct +
    '%"></i></span>内存 ' + fmtMem(used) + ' / ' + fmtMem(sys.mem.total) +
    ' · 可用 ' + fmtMem(sys.mem.avail) + '</span>' +
    '<span>负载 ' + (sys.load && sys.load[0] != null ? sys.load[0].toFixed(2) : '?') +
    ' · ' + (sys.cpus || '?') + ' 核</span>';
  if (sys.swap && sys.swap.total) {
    h += '<span>swap 已用 ' + fmtMem(sys.swap.total - sys.swap.free) + '</span>';
  }
  if (sys.disk) h += '<span>磁盘可用 ' + fmtMem(sys.disk.avail) + '</span>';
  return h + '</div>';
}
async function fetchSys() {
  try {
    var r = await fetch('api/tmux/sys');
    if (!r.ok) return null;
    return await r.json();
  } catch (e) { return null; }
}
// ---- 总控台（多终端审批 / 卡片树 / 全网通信流 / 房间与权限）----
var CC = {
  mtab: 'overview', showRoom: false, showNew: false,
  filter: '', onlyAsk: false, onlyHuman: false,
  collapsed: {}, expandedLogs: {},
  ov: null, logs: [], logsMeta: {}, sys: null,
  logsLoaded: false, logsLoading: false, openSeq: 0, logsFollowTimer: null, logsFollowLeft: 0,
  policyDirty: false, roomSig: '', polMsg: null, roomMsg: null,
  upd: null, updMsg: null,
};
function ccRoomSig(ov) {
  var pol = (ov && ov.local && ov.local.policy) || null;
  var r = (ov && ov.room) || null;
  return JSON.stringify({
    pol: pol,
    room: r ? {
      joined: !!r.joined, online: !!r.online, address: r.address || '',
      name: r.name || '', machineId: r.machineId || '', error: r.error || '',
      roomCode: r.roomCode || '', suggestedHost: r.suggestedHost || '', relayPort: r.relayPort || 7432,
    } : null,
  });
}
function ccSyncFeedLayout() {
  var conv = $('#conv');
  if (!conv) return;
  conv.classList.toggle('cc-feed-mode', !!(view && view.mode === 'term' && CC.mtab === 'feed'));
}
function ccSetMobileTab(tab) {
  CC.mtab = tab;
  var wrap = $('.ccwrap');
  if (wrap) {
    wrap.dataset.mtab = tab;
    wrap.querySelectorAll('.cc-mtabs button').forEach(function (b) {
      b.classList.toggle('on', b.dataset.mt === tab);
    });
  }
  if (tab === 'room') ccLoadUpdateInfo(false);
  ccSyncFeedLayout();
}
function ccAckMap() {
  try { return JSON.parse(localStorage.getItem('chv-ack-stop') || '{}') || {}; } catch (e) { return {}; }
}
function ccIsAck(key) { return !!ccAckMap()[key]; }
function ccAck(key) {
  try {
    var m = ccAckMap();
    m[key] = Date.now();
    var ks = Object.keys(m);
    if (ks.length > 100) {
      ks.sort(function (a, b) { return m[a] - m[b]; }).slice(0, ks.length - 80).forEach(function (k) { delete m[k]; });
    }
    localStorage.setItem('chv-ack-stop', JSON.stringify(m));
  } catch (e) { /* 隐私模式 */ }
}
function fmtDur(since) {
  if (!since) return '';
  var sec = Math.max(0, Math.floor((Date.now() - since) / 1000));
  if (sec < 5) return '刚刚';
  if (sec < 60) return sec + '秒';
  var min = Math.floor(sec / 60);
  if (min < 60) return min + '分' + (sec % 60 ? (sec % 60) + '秒' : '');
  var hr = Math.floor(min / 60);
  if (hr < 24) return hr + '小时' + (min % 60 ? (min % 60) + '分' : '');
  return Math.floor(hr / 24) + '天';
}
function fmtRelTime(v) {
  if (!v) return '';
  var ms = typeof v === 'number' ? v : Date.parse(v);
  if (!isFinite(ms)) return '';
  var sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 10) return '刚刚';
  if (sec < 60) return sec + '秒前';
  if (sec < 3600) return Math.floor(sec / 60) + '分钟前';
  if (sec < 86400) return Math.floor(sec / 3600) + '小时前';
  var d = new Date(ms);
  var pad = function (n) { return n < 10 ? '0' + n : '' + n; };
  return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}
function ccStateText(st, since) {
  var d = fmtDur(since);
  if (st === 'busy') return '运行中' + (d ? ' · ' + d : '');
  if (st === 'menu') return '等审批' + (d ? ' · 已等 ' + d : '');
  if (st === 'idle') return '已停下' + (d ? ' · ' + d + (d === '刚刚' ? '' : '前') : '');
  if (st === 'online') return '在线';
  if (st === 'offline') return '离线';
  return '终端' + (d ? ' · ' + d : '');
}
function ccRoomPillHTML(room) {
  if (!room || !room.joined) return '<span class="cc-rpill"><span class="rdot"></span>单机模式</span>';
  if (room.online) {
    return '<span class="cc-rpill on"><span class="rdot"></span>房间在线 · ' +
      (room.nodes ? room.nodes.length : 1) + ' 台机器（' + esc(room.name) + '）</span>';
  }
  return '<span class="cc-rpill err" title="' + esc(room.error || '') + '"><span class="rdot"></span>未连上房间</span>';
}
function ccPendingHTML(list) {
  if (!list || !list.length) return '';
  return '<div class="cc-pending"><div class="cc-pending-hd"><span>⚠ 待你处理 · ' + list.length +
    ' 项审批 / 提问</span><span style="font-size:11.5px;font-weight:400">直接点选项即可放行或回复</span></div>' +
    '<div class="cc-ap-list">' + list.map(function (ap, idx) {
      var who = (ap.local ? '本机' : ap.hostName) + ' · ' + (ap.session || ap.target);
      var body = '';
      if (ap.oldNode) {
        body = '<div class="cc-note">该节点为旧版本，升级并重启 agbridge 后可在此直接审批</div>';
      } else if (!ap.menu || !ap.menu.options || !ap.menu.options.length) {
        body = '<div class="cc-note">正在等待菜单详情…</div>';
      } else {
        body = (ap.menu.question ? '<div class="cc-ap-q">' + esc(ap.menu.question) + '</div>' : '') +
          '<div class="copts">' + ap.menu.options.map(function (o, oi) {
            var ch = ap.menu.nav ? (o.i !== undefined ? o.i : oi) : o.n;
            return '<button class="copt cc-ap-opt' + (o.sel ? ' sel' : '') + '" data-ai="' + idx +
              '" data-ch="' + esc(String(ch)) + '"' + (ap.canApprove ? '' : ' disabled title="目标机未开启跨机审批权限"') + '>' +
              (ap.menu.nav ? '' : '<b>' + esc(String(o.n)) + '</b>') + esc(o.label) +
              (o.desc ? '<small>' + esc(o.desc) + '</small>' : '') + '</button>';
          }).join('') + '</div>' +
          (ap.canApprove ? '' : '<div class="cc-note">目标机未勾选「允许跨机审批」，当前只读展示</div>');
      }
      return '<div class="cc-ap-card"><div class="cc-ap-meta"><b>' + esc(who) + '</b>' +
        (ap.agent ? '<span class="badge">' + esc(ap.agent) + '</span>' : '') +
        '<span class="cc-st menu">' + esc(ccStateText('menu', ap.stateSince)) + '</span>' +
        (ap.cwd ? '<span class="mono" style="max-width:100%;overflow:hidden;text-overflow:ellipsis">' + esc(ap.cwd) + '</span>' : '') +
        '</div>' + body + '</div>';
    }).join('') + '</div></div>';
}
function ccNodeCapsHTML(caps, isLocal, oldNode) {
  if (isLocal) return '<span class="cc-node-caps"><span class="cc-cap on">本机全权限</span></span>';
  if (oldNode || !caps) return '<span class="cc-node-caps"><span class="cc-cap" title="升级远端 cli-console 并重启 agbridge 后生效">旧版本节点</span></span>';
  var items = [['approve', '审批'], ['control', '控屏'], ['manage', '管理'], ['logs', '日志']];
  return '<span class="cc-node-caps">' + items.map(function (it) {
    return '<span class="cc-cap' + (caps[it[0]] ? ' on' : '') + '">' + it[1] + '</span>';
  }).join('') + '</span>';
}
function ccCardTreeHTML(ov, sys) {
  if (!ov || !ov.local) return '<div class="cc-empty">加载中…</div>';
  var html = '';
  // 1. 本机节点
  var lp = ov.local.panes || [], lmb = ov.local.mailboxes || [], linb = ov.local.inboxes || [];
  var lMenu = lp.filter(function (p) { return p.state === 'menu'; }).length;
  var lBusy = lp.filter(function (p) { return p.state === 'busy'; }).length;
  var lIdle = lp.filter(function (p) { return p.state === 'idle'; }).length;
  var lOpen = CC.collapsed['local'] ? '' : ' open';
  html += '<details class="cc-node" data-nid="local"' + lOpen + '><summary>' +
    '<span>🖥 ' + esc(ov.local.name) + '</span><span class="badge">本机</span>' +
    '<span style="font-size:11.5px;color:var(--muted);font-weight:400">' +
    (lMenu ? '🟠 ' + lMenu + ' · ' : '') + '🟢 ' + lBusy + ' · ⚪ ' + lIdle + '（共 ' + lp.length + '）</span>' +
    ccNodeCapsHTML(ov.local.policy, true, false) + '</summary><div class="cc-cards">';
  if (!lp.length && !lmb.length && !linb.length) {
    html += '<div class="cc-empty">暂无运行中的 tmux 窗格，可点上方「＋ 新建会话」启动</div>';
  }
  lp.forEach(function (pn, idx) {
    var ackKey = 'local:' + pn.id + ':' + (pn.stateSince || 0);
    var freshStop = pn.prevState === 'busy' && pn.state === 'idle' && !ccIsAck(ackKey);
    var cls = 'cc-card' + (pn.state === 'menu' ? ' st-menu' : freshStop ? ' st-stopped' : '');
    var targetAddr = pn.session || pn.id;
    html += '<div class="' + cls + '" data-local-i="' + idx + '">' +
      '<div class="cc-card-top"><span class="cc-st ' + esc(pn.state || 'unknown') + '">' +
      esc(ccStateText(pn.state, pn.stateSince)) + '</span>' +
      (freshStop ? '<button class="cc-fresh" data-ack="' + esc(ackKey) + '" title="刚从运行状态停下，点击标为已知晓">刚停下 ✓</button>' : '') +
      (pn.mode ? '<span class="cc-cap">' + esc(MODE_CN[pn.mode] || pn.mode) + '</span>' : '') +
      (pn.ssrc ? '<span class="badge">' + esc(pn.ssrc) + '</span>' : (pn.claude ? '<span class="badge">' + esc(pn.cmd) + '</span>' : '')) +
      '</div><div class="cc-card-t">' + esc(paneLabel(pn)) +
      (pn.sessionTitle ? ' <span style="font-weight:400;color:var(--muted);font-size:12px">· ' + esc(pn.sessionTitle.slice(0, 42)) + '</span>' : '') +
      '</div><div class="cc-card-r"><span class="mono" title="' + esc(pn.cwd) + '">' + esc(pn.cwd) + '</span>' +
      (pn.sessionMtime ? '<span>历史更新 ' + esc(fmtRelTime(pn.sessionMtime)) + '</span>' : '') +
      (sys && sys.paneMem && sys.paneMem[pn.id] > 1048576 ? '<span>内存 ' + fmtMem(sys.paneMem[pn.id]) + '</span>' : '') +
      '</div><div class="cc-acts">' +
      '<button class="cc-open-local" data-i="' + idx + '" data-ack="' + esc(ackKey) + '">看终端</button>' +
      (pn.sid && pn.sessionProject ? '<button class="cc-open-sess" data-src="' + esc(pn.ssrc || 'claude') +
        '" data-proj="' + esc(pn.sessionProject) + '" data-sid="' + esc(pn.sid) +
        '" data-ack="' + esc(ackKey) + '">看会话</button>' : '') +
      '<button class="cc-msg-to" data-to="' + esc(targetAddr) + '">发消息</button>' +
      '<button class="cc-kill-local danger" data-i="' + idx + '">关闭</button>' +
      '</div></div>';
  });
  lmb.forEach(function (mb) {
    html += '<div class="cc-card"><div class="cc-card-top"><span class="cc-st ' +
      (mb.state === 'online' ? 'busy' : 'offline') + '">' + (mb.state === 'online' ? '信箱在线' : '信箱离线') +
      '</span><span class="badge">Firekeeper</span></div><div class="cc-card-t">' + esc(mb.name) +
      '</div><div class="cc-acts"><button class="cc-msg-to" data-to="' + esc(mb.name) + '">发消息</button></div></div>';
  });
  linb.forEach(function (ib) {
    html += '<div class="cc-card"><div class="cc-card-top"><span class="cc-st ' +
      (ib.state === 'online' ? 'busy' : 'offline') + '">' + (ib.state === 'online' ? '收件箱在线' : '收件箱离线') +
      '</span><span class="badge">Inbox</span>' +
      (ib.unread > 0 ? '<span class="cc-cap">' + esc(ib.unread) + ' 未读</span>' : '') +
      '</div><div class="cc-card-t">' + esc(ib.name) +
      '</div><div class="cc-acts"><button class="cc-msg-to" data-to="' + esc(ib.name) + '">发消息</button></div></div>';
  });
  html += '</div></details>';

  // 2. 远端节点
  var remotes = (ov.room && ov.room.nodes || []).filter(function (n) { return !n.local; });
  remotes.forEach(function (node) {
    var ags = node.agents || [], mbs = node.mailboxes || [], inbs = node.inboxes || [];
    var rMenu = ags.filter(function (a) { return a.state === 'menu'; }).length;
    var rBusy = ags.filter(function (a) { return a.state === 'busy'; }).length;
    var rIdle = ags.filter(function (a) { return a.state === 'idle'; }).length;
    var openAttr = CC.collapsed[node.id] ? '' : ' open';
    var oldNode = !node.version || node.version < 2;
    var canControl = !!(node.caps && node.caps.control);
    var canManage = !!(node.caps && node.caps.manage);
    html += '<details class="cc-node" data-nid="' + esc(node.id) + '"' + openAttr + '><summary>' +
      '<span>🌐 ' + esc(node.name) + '</span><span class="cc-cap">' + esc(node.id.slice(0, 8)) + '</span>' +
      '<span style="font-size:11.5px;color:var(--muted);font-weight:400">' +
      (rMenu ? '🟠 ' + rMenu + ' · ' : '') + '🟢 ' + rBusy + ' · ⚪ ' + rIdle + '（共 ' + ags.length + '）</span>' +
      ccNodeCapsHTML(node.caps, false, oldNode) + '</summary><div class="cc-cards">';
    if (!ags.length && !mbs.length && !inbs.length) {
      html += '<div class="cc-empty">该机器当前没有运行中的 agent 窗格</div>';
    }
    ags.forEach(function (ag, ai) {
      var ackKey = node.id + ':' + ag.id + ':' + (ag.stateSince || 0);
      var freshStop = ag.prevState === 'busy' && ag.state === 'idle' && !ccIsAck(ackKey);
      var cls = 'cc-card' + (ag.state === 'menu' ? ' st-menu' : freshStop ? ' st-stopped' : '');
      var addr = node.name + '/' + (ag.session || ag.id);
      html += '<div class="' + cls + '">' +
        '<div class="cc-card-top"><span class="cc-st ' + esc(ag.state || 'unknown') + '">' +
        esc(ccStateText(ag.state, ag.stateSince)) + '</span>' +
        (freshStop ? '<button class="cc-fresh" data-ack="' + esc(ackKey) + '" title="刚从运行状态停下，点击标为已知晓">刚停下 ✓</button>' : '') +
        (ag.mode ? '<span class="cc-cap">' + esc(MODE_CN[ag.mode] || ag.mode) + '</span>' : '') +
        '<span class="badge">' + esc(ag.agent || 'agent') + '</span></div>' +
        '<div class="cc-card-t">' + esc(ag.session) + ' <span class="mono" style="font-size:11.5px;color:var(--muted)">' + esc(ag.id) + '</span></div>' +
        '<div class="cc-card-r"><span class="mono" title="' + esc(ag.cwd) + '">' + esc(ag.cwd) + '</span></div>' +
        '<div class="cc-acts">' +
        '<button class="cc-open-remote" data-host="' + esc(node.id) + '" data-hname="' + esc(node.name) +
        '" data-ai="' + ai + '" data-ack="' + esc(ackKey) + '"' +
        (canControl ? '' : ' disabled title="目标机未勾选「允许跨机查看裸终端与按键控制」"') + '>看终端</button>' +
        '<button class="cc-msg-to" data-to="' + esc(addr) + '">发消息</button>' +
        (canManage ? '<button class="cc-stop-remote danger" data-host="' + esc(node.id) +
          '" data-hname="' + esc(node.name) + '" data-sess="' + esc(ag.session) + '">停止</button>' : '') +
        '</div></div>';
    });
    mbs.forEach(function (mb) {
      var addr = node.name + '/' + mb.name;
      html += '<div class="cc-card"><div class="cc-card-top"><span class="cc-st ' +
        (mb.state === 'online' ? 'busy' : 'offline') + '">' + (mb.state === 'online' ? '信箱在线' : '信箱离线') +
        '</span><span class="badge">Firekeeper</span></div><div class="cc-card-t">' + esc(mb.name) +
        '</div><div class="cc-acts"><button class="cc-msg-to" data-to="' + esc(addr) + '">发消息</button></div></div>';
    });
    inbs.forEach(function (ib) {
      var addr = node.name + '/' + ib.name;
      html += '<div class="cc-card"><div class="cc-card-top"><span class="cc-st ' +
        (ib.state === 'online' ? 'busy' : 'offline') + '">' + (ib.state === 'online' ? '收件箱在线' : '收件箱离线') +
        '</span><span class="badge">Inbox</span>' +
        (ib.unread > 0 ? '<span class="cc-cap">' + esc(ib.unread) + ' 未读</span>' : '') +
        '</div><div class="cc-card-t">' + esc(ib.name) +
        '</div><div class="cc-acts"><button class="cc-msg-to" data-to="' + esc(addr) + '">发消息</button></div></div>';
    });
    html += '</div></details>';
  });
  return html;
}
function ccLogsHTML(entries, meta) {
  var list = (entries || []).filter(function (e) {
    if (CC.onlyAsk && e.kind !== 'ask') return false;
    if (CC.onlyHuman && !e.isHuman) return false;
    if (CC.filter) {
      var f = CC.filter.toLowerCase();
      var hay = [e.from, e.fromLabel, e.toName, e.toLabel, e.toSession, e.id, e.re].join(' ').toLowerCase();
      if (hay.indexOf(f) < 0) return false;
    }
    return true;
  });
  var note = '';
  if (meta && meta.oldRelay) {
    note += '<div class="cc-note" style="padding:0 2px 6px">⚠ 当前中转为旧版本，仅展示本机通信记录；升级中转机后自动合并全网记录</div>';
  }
  if (meta && meta.refreshing) {
    note += '<div class="cc-note" style="padding:0 2px 6px">正在后台同步远端通信记录…</div>';
  }
  if (!list.length) {
    if (!CC.logsLoaded && CC.logsLoading) return note + '<div class="cc-empty">通信记录加载中…</div>';
    return note + '<div class="cc-empty">暂无匹配的 agent 通信记录</div>';
  }
  var statText = { sent: '已送达', queued: '排队中', cancelled: '已取消', timeout: '超时', gone: '窗格已关', error: '失败' };
  return note + list.map(function (e) {
    var body = String(e.body || '');
    var long = body.length > 260 || body.split('\n').length > 4;
    var exp = !!CC.expandedLogs[e.id];
    var replyTo = e.fromLabel || e.from || '';
    var canReply = replyTo && replyTo !== 'human' && (e.kind === 'ask' || e.isHuman);
    return '<div class="cc-log' + (e.isHuman ? ' to-human' : '') + '" data-lid="' + esc(e.id) + '">' +
      '<div class="cc-log-hd"><b>' + esc(e.fromLabel || e.from) + '</b><span>→</span><b>' +
      esc(e.toLabel || e.toName) + '</b>' +
      (e.isHuman ? '<span class="badge">发给我</span>' : '') +
      '<span class="cc-kind ' + esc(e.kind) + '">' + esc(e.kind) + '</span>' +
      '<span class="mono">#' + esc(e.id) + '</span>' +
      (e.re ? '<button class="cc-re" data-jump="' + esc(e.re) + '">↩ #' + esc(e.re) + '</button>' : '') +
      '<span class="cc-lstat ' + esc(e.status) + '">' + esc(statText[e.status] || e.status) + '</span>' +
      (e.status === 'queued' ? '<button class="cc-cancel-btn" data-cid="' + esc(e.id) + '" data-to="' + esc(e.toName || e.toLabel || '') + '">取消排队</button>' : '') +
      '<span style="margin-left:auto" title="' + esc(e.ts || '') + '">' + esc(fmtRelTime(e.ts)) + '</span></div>' +
      '<div class="cc-log-body' + (long && !exp ? ' clamped' : '') + '">' + esc(body) + '</div>' +
      '<div class="cc-log-ft">' +
      (long ? '<button class="cc-lexp" data-lid="' + esc(e.id) + '">' + (exp ? '收起' : '展开全部') + '</button>' : '') +
      (canReply ? '<button class="cc-lreply" data-to="' + esc(replyTo) + '" data-kind="' +
        (e.kind === 'ask' ? 'reply' : 'ask') + '" data-re="' + esc(e.kind === 'ask' ? e.id : '') + '">' +
        (e.kind === 'ask' ? '回复 #' + esc(e.id) : '继续追问') + '</button>' : '') +
      (e.error ? '<span style="color:var(--danger)">' + esc(e.error) + '</span>' : '') +
      '</div></div>';
  }).join('');
}
function ccTargetOptions(ov) {
  var opts = [];
  if (!ov) return opts;
  (ov.local && ov.local.panes || []).forEach(function (pn) {
    var v = pn.session || pn.id;
    opts.push({ v: v, label: '本机 · ' + pn.session + ' (' + pn.id + (pn.ssrc ? ' · ' + pn.ssrc : '') + ')' });
  });
  (ov.local && ov.local.mailboxes || []).forEach(function (mb) {
    opts.push({ v: mb.name, label: '本机信箱 · ' + mb.name });
  });
  (ov.local && ov.local.inboxes || []).forEach(function (ib) {
    opts.push({ v: ib.name, label: '本机收件箱 · ' + ib.name + (ib.unread > 0 ? ' (' + ib.unread + '未读)' : '') });
  });
  (ov.room && ov.room.nodes || []).filter(function (n) { return !n.local; }).forEach(function (n) {
    (n.agents || []).forEach(function (ag) {
      var v = n.name + '/' + (ag.session || ag.id);
      opts.push({ v: v, label: n.name + ' · ' + ag.session + ' (' + ag.agent + ')' });
    });
    (n.mailboxes || []).forEach(function (mb) {
      opts.push({ v: n.name + '/' + mb.name, label: n.name + ' 信箱 · ' + mb.name });
    });
    (n.inboxes || []).forEach(function (ib) {
      opts.push({ v: n.name + '/' + ib.name, label: n.name + ' 收件箱 · ' + ib.name + (ib.unread > 0 ? ' (' + ib.unread + '未读)' : '') });
    });
  });
  return opts;
}
function ccUpdateBoxHTML() {
  var u = CC.upd;
  var cfg = (u && u.config) || { enabled: false, intervalSec: 300, remote: 'origin', branch: 'main' };
  var st = (u && u.status) || null;
  var verText = st
    ? ('当前 <span class="mono">' + esc(st.tag || st.shortHead || '?') + '</span>' +
      (st.behind > 0 ? ' · <b style="color:var(--warn)">落后 ' + st.behind + ' 个提交</b>' : ' · 已同步') +
      (st.dirty ? ' · <span style="color:var(--danger)">工作区有未提交改动</span>' : ''))
    : '点击「检查更新」查看当前版本';
  return '<div class="cc-subbox" id="ccUpdBox" style="margin-top:12px"><b>自动升级与重启钩子</b>' +
    '<div class="cc-note" style="margin-top:0" id="ccUpdVer">' + verText + '</div>' +
    '<label class="cc-chk" style="margin-top:4px"><input type="checkbox" id="ccUpdAuto"' + (cfg.enabled ? ' checked' : '') + '>' +
    '<span>启用自动检测升级并重启<small>定时 git fetch 检查 ' + esc((cfg.remote || 'origin') + '/' + (cfg.branch || 'main')) +
    '，有新提交且工作区干净时自动 ff-only 拉取、语法校验并重启服务</small></span></label>' +
    '<div class="cc-row"><select id="ccUpdInterval" style="border:1px solid var(--line);background:var(--field);color:var(--ink);border-radius:7px;padding:5px 8px;font-size:12px">' +
    [[60, '每 1 分钟'], [300, '每 5 分钟'], [900, '每 15 分钟'], [3600, '每 1 小时']].map(function (it) {
      return '<option value="' + it[0] + '"' + (Number(cfg.intervalSec || 300) === it[0] ? ' selected' : '') + '>' + it[1] + '</option>';
    }).join('') + '</select>' +
    '<button id="ccUpdCheck">检查更新</button>' +
    '<button id="ccUpdApply" class="primary">立即升级并重启</button></div>' +
    '<div id="ccUpdMsg" class="cc-note' + (CC.updMsg && CC.updMsg.cls ? ' ' + CC.updMsg.cls : '') +
    '" style="margin:0">' + esc(CC.updMsg ? CC.updMsg.text : '') + '</div></div>';
}
async function ccLoadUpdateInfo(doFetch) {
  try {
    var r = await fetch('api/console/update' + (doFetch ? '?fetch=1' : ''));
    if (!r.ok) return;
    var j = await r.json();
    if (!j || !j.ok) return;
    CC.upd = j;
    var box = $('#ccUpdBox');
    if (box) {
      box.outerHTML = ccUpdateBoxHTML();
      ccBindUpdateEvents();
    }
  } catch (e) { /* 忽略 */ }
}
function ccRoomPanelHTML(ov) {
  var pol = (ov && ov.local && ov.local.policy) || { approve: false, control: false, manage: false, logs: true };
  var room = (ov && ov.room) || { joined: false, suggestedHost: '127.0.0.1', relayPort: 7432, name: '' };
  var left = '<div><h4>本机跨机权限设置</h4><div class="cc-checks">' +
    '<label class="cc-chk"><input type="checkbox" id="polApprove"' + (pol.approve ? ' checked' : '') + '>' +
    '<span>允许跨机审批确认<small>房间内其他机器可直接点选本机当前的权限/提问菜单（核对进程和菜单防误点）</small></span></label>' +
    '<label class="cc-chk"><input type="checkbox" id="polControl"' + (pol.control ? ' checked' : '') + '>' +
    '<span>允许跨机查看裸终端与按键控制<small>开放远端查看终端屏幕、发送文本与快捷键（高权限，仅对信任房间开启）</small></span></label>' +
    '<label class="cc-chk"><input type="checkbox" id="polManage"' + (pol.manage ? ' checked' : '') + '>' +
    '<span>允许跨机新建 / 关闭会话<small>对应 agbridge --allow-manage，允许远端在本机启停 agent 会话</small></span></label>' +
    '<label class="cc-chk"><input type="checkbox" id="polLogs"' + (pol.logs ? ' checked' : '') + '>' +
    '<span>共享本机通信记录<small>允许房间总控台汇总本机的 agbridge 消息流</small></span></label>' +
    '</div><div class="cc-row"><button id="ccSavePol" class="primary">保存并生效</button>' +
    '<span id="ccPolMsg" class="cc-note' + (CC.polMsg && CC.polMsg.cls ? ' ' + CC.polMsg.cls : '') +
    '" style="margin:0">' + esc(CC.polMsg ? CC.polMsg.text : '修改后自动热加载（≤5 秒同步至房间）') + '</span></div>' +
    ccUpdateBoxHTML() + '</div>';

  var right = '<div><h4>跨机房间（agbridge TLS 群组）</h4>';
  if (room.joined) {
    right += '<div class="cc-subbox"><b>当前已加入房间</b>' +
      '<div class="cc-note" style="margin-top:0">中转地址：<span class="mono">' + esc(room.address) + '</span> · 本机名：<b>' +
      esc(room.name) + '</b> · ID：<span class="mono">' + esc(room.machineId) + '</span></div>' +
      (room.error ? '<div class="cc-note err">' + esc(room.error) + '</div>' : '<div class="cc-note ok">✓ 已连接在线</div>') +
      (room.roomCode ? '<div class="cc-code"><span id="ccRoomCode" title="把房间码发给其他机器在终端页加入即可互通">' +
        esc(room.roomCode) + '</span><button id="ccCopyCode">复制房间码</button></div>' : '') +
      '<div class="cc-row">' +
      (!room.online ? '<button id="ccRoomConn" class="primary">上线连接</button>' : '') +
      '<button id="ccRoomLeave" class="danger">退出房间</button></div></div>';
  }
  right += '<div class="cc-subbox"><b>' + (room.joined ? '切换 / 加入其他房间' : '加入已有房间') + '</b>' +
    '<div class="cc-row"><input id="ccJoinCode" style="flex:2 1 160px;min-width:0" placeholder="粘贴房间码（地址:端口#加入码）" autocomplete="off">' +
    '<input id="ccJoinName" style="flex:1 1 110px;min-width:0" value="' + esc(room.name || '') + '" placeholder="本机名称" autocomplete="off">' +
    '<button id="ccJoinBtn" class="primary">加入房间</button></div></div>' +
    '<div class="cc-subbox"><b>在本机创建新房间（起中转服务）</b>' +
    '<div class="cc-row"><input id="ccHostIp" style="flex:1.4 1 130px;min-width:0" value="' + esc(room.suggestedHost || '127.0.0.1') + '" placeholder="对外可达 IP（如 Tailscale IP）">' +
    '<input id="ccHostPort" style="width:76px;flex:0 0 76px" value="' + esc(String(room.relayPort || 7432)) + '" placeholder="端口">' +
    '<input id="ccHostName" style="flex:1 1 100px;min-width:0" value="' + esc(room.name || '') + '" placeholder="本机名称">' +
    '<button id="ccCreateRoom">创建房间</button></div>' +
    '<div class="cc-note">其他机器在 cli-console 终端页粘贴生成的房间码加入后，即可互相看到终端与通信</div></div>' +
    '<div id="ccRoomMsg" class="cc-note' + (CC.roomMsg && CC.roomMsg.cls ? ' ' + CC.roomMsg.cls : '') + '">' +
    esc(CC.roomMsg ? CC.roomMsg.text : '') + '</div></div>';
  return '<div class="cc-panel-grid">' + left + right + '</div>';
}
function ccNewBoxHTML(ov) {
  var cwds = {};
  sessions.forEach(function (s) { if (s.cwd) cwds[s.cwd] = 1; });
  var remoteManage = (ov && ov.room && ov.room.nodes || []).filter(function (n) {
    return !n.local && n.caps && n.caps.manage;
  });
  return '<div class="termbar tnew" style="margin-bottom:12px">' +
    '<select id="tnewHost" style="border:1px solid var(--line);background:var(--field);color:var(--ink);border-radius:9px;padding:7px 9px;font-size:12.5px">' +
    '<option value="">本机（' + esc(ov && ov.local ? ov.local.name : 'local') + '）</option>' +
    remoteManage.map(function (n) {
      return '<option value="' + esc(n.id) + '">远端 · ' + esc(n.name) + '</option>';
    }).join('') + '</select>' +
    '<input id="tname" placeholder="会话名（本机可空，远端必填）" autocomplete="off">' +
    '<input id="tcwd" list="tcwds" placeholder="工作目录（远端须填绝对路径）" autocomplete="off">' +
    '<datalist id="tcwds">' + Object.keys(cwds).sort().map(function (c) {
      return '<option value="' + esc(c) + '">';
    }).join('') + '</datalist>' +
    '<input id="tcmd" placeholder="启动命令（空=shell；远端填 claude/codex/agy）" autocomplete="off">' +
    '<button id="tcreate" class="primary">＋ 启动</button></div>';
}
function ccBindDynamicEvents() {
  var conv = $('#conv');
  if (!conv) return;
  // 待审批选项点击
  conv.querySelectorAll('.cc-ap-opt').forEach(function (btn) {
    btn.onclick = async function () {
      var ap = CC.ov && CC.ov.pendingApprovals && CC.ov.pendingApprovals[+btn.dataset.ai];
      if (!ap || !ap.canApprove) return;
      var card = btn.closest('.cc-ap-card');
      card.querySelectorAll('button').forEach(function (b) { b.disabled = true; });
      try {
        var r = await fetch('api/console/approve', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            host: ap.host, target: ap.target, choice: btn.dataset.ch,
            nav: !!(ap.menu && ap.menu.nav), enter: !!(ap.menu && ap.menu.enter),
            expectedQuestion: (ap.menu && ap.menu.question) || '',
          })
        });
        var j = await r.json().catch(function () { return {}; });
        if (!j.ok) alert('审批发送失败：' + (j.error || r.status));
      } catch (e) { alert('审批发送失败：' + e); }
      refreshConsoleData(true);
    };
  });
  // 卡片树折叠记忆
  conv.querySelectorAll('.cc-node').forEach(function (d) {
    d.ontoggle = function () { CC.collapsed[d.dataset.nid] = !d.open; };
  });
  // 「刚停下」标记消掉
  conv.querySelectorAll('.cc-fresh').forEach(function (b) {
    b.onclick = function (e) {
      e.stopPropagation();
      ccAck(b.dataset.ack);
      ccRenderDynamic();
    };
  });
  // 本机看终端
  conv.querySelectorAll('.cc-open-local').forEach(function (b) {
    b.onclick = function () {
      if (b.dataset.ack) ccAck(b.dataset.ack);
      var pn = CC.ov && CC.ov.local && CC.ov.local.panes[+b.dataset.i];
      if (pn) openPane(pn);
    };
  });
  // 本机看会话
  conv.querySelectorAll('.cc-open-sess').forEach(function (b) {
    b.onclick = function () {
      if (b.dataset.ack) ccAck(b.dataset.ack);
      var src = b.dataset.src || 'claude';
      if (src !== SRC) switchSrc(src);
      open({ src: src, project: b.dataset.proj, id: b.dataset.sid });
    };
  });
  // 本机关闭窗格
  conv.querySelectorAll('.cc-kill-local').forEach(function (b) {
    b.onclick = async function () {
      var pn = CC.ov && CC.ov.local && CC.ov.local.panes[+b.dataset.i];
      if (!pn) return;
      if (!confirm('关闭窗格 ' + paneLabel(pn) + '（' + pn.cmd + '）？\n\n其中运行的进程会被终止。')) return;
      var r = await fetch('api/tmux/kill', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ t: pn.id })
      });
      var j = await r.json().catch(function () { return {}; });
      if (!j.ok) { alert('关闭失败：' + (j.error || r.status)); return; }
      refreshConsoleData(true);
    };
  });
  // 远端看终端
  conv.querySelectorAll('.cc-open-remote').forEach(function (b) {
    b.onclick = function () {
      if (b.dataset.ack) ccAck(b.dataset.ack);
      var node = (CC.ov && CC.ov.room && CC.ov.room.nodes || []).filter(function (n) { return n.id === b.dataset.host; })[0];
      var ag = node && node.agents[+b.dataset.ai];
      if (node && ag) openRemotePane(node.id, node.name, ag);
    };
  });
  // 远端停止会话
  conv.querySelectorAll('.cc-stop-remote').forEach(function (b) {
    b.onclick = async function () {
      if (!confirm('停止远端会话 ' + b.dataset.hname + '/' + b.dataset.sess + '？')) return;
      var r = await fetch('api/console/remote/session', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ host: b.dataset.host, action: 'stop', session: b.dataset.sess })
      });
      var j = await r.json().catch(function () { return {}; });
      if (!j.ok) { alert('停止失败：' + (j.error || r.status)); return; }
      refreshConsoleData(true);
    };
  });
  // 快捷发消息预填
  conv.querySelectorAll('.cc-msg-to').forEach(function (b) {
    b.onclick = function () { ccPrefillSend(b.dataset.to, 'ask', ''); };
  });
  // 日志展开/收起、引用跳转、快捷回复
  conv.querySelectorAll('.cc-lexp').forEach(function (b) {
    b.onclick = function () {
      CC.expandedLogs[b.dataset.lid] = !CC.expandedLogs[b.dataset.lid];
      ccRenderLogs();
    };
  });
  conv.querySelectorAll('.cc-re').forEach(function (b) {
    b.onclick = function () {
      var target = conv.querySelector('.cc-log[data-lid="' + b.dataset.jump.replace(/"/g, '\\"') + '"]');
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        target.classList.add('flash');
        setTimeout(function () { target.classList.remove('flash'); }, 1500);
      }
    };
  });
  conv.querySelectorAll('.cc-lreply').forEach(function (b) {
    b.onclick = function () { ccPrefillSend(b.dataset.to, b.dataset.kind || 'reply', b.dataset.re || ''); };
  });
  conv.querySelectorAll('.cc-cancel-btn').forEach(function (b) {
    b.onclick = async function () {
      if (!confirm('确认取消排队消息 #' + b.dataset.cid + '？')) return;
      b.disabled = true; b.textContent = '取消中…';
      try {
        var r = await fetch('api/console/cancel', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: b.dataset.cid, toName: b.dataset.to || '' })
        });
        var j = await r.json().catch(function () { return {}; });
        if (!j.ok) { alert('取消失败：' + (j.error || r.status)); return; }
        if (j.remoteNote) alert(j.remoteNote);
        refreshConsoleData(false);
      } finally { b.disabled = false; }
    };
  });
}
function ccPrefillSend(to, kind, re) {
  var wrap = $('.ccwrap');
  if (wrap && window.matchMedia('(max-width:900px)').matches) ccSetMobileTab('feed');
  var sel = $('#ccSendTo'), custom = $('#ccSendToCustom'), kSel = $('#ccSendKind'), reIn = $('#ccSendRe'), body = $('#ccSendBody');
  if (sel) {
    var matched = false;
    for (var i = 0; i < sel.options.length; i++) {
      if (sel.options[i].value === to) { sel.value = to; matched = true; break; }
    }
    if (!matched && custom) { sel.value = '__custom__'; custom.style.display = ''; custom.value = to; }
    else if (custom) { custom.style.display = 'none'; }
  }
  if (kSel && kind) kSel.value = kind;
  if (reIn) {
    reIn.value = re || '';
    reIn.style.display = (kSel && kSel.value === 'reply') ? '' : 'none';
  }
  if (body) body.focus();
}
function ccBindRoomEvents() {
  var setPolMsg = function (cls, text) {
    CC.polMsg = text ? { cls: cls, text: text } : null;
    var msg = $('#ccPolMsg');
    if (msg) { msg.className = 'cc-note' + (cls ? ' ' + cls : ''); msg.textContent = text; }
  };
  var setRoomMsg = function (cls, text) {
    CC.roomMsg = text ? { cls: cls, text: text } : null;
    var msg = $('#ccRoomMsg');
    if (msg) { msg.className = 'cc-note' + (cls ? ' ' + cls : ''); msg.textContent = text; }
  };
  var savePol = $('#ccSavePol');
  if (savePol) {
    ['#polApprove', '#polControl', '#polManage', '#polLogs'].forEach(function (id) {
      var el = $(id);
      if (el) el.onchange = function () { CC.policyDirty = true; };
    });
    savePol.onclick = async function () {
      savePol.disabled = true;
      setPolMsg('', '保存中…');
      try {
        var r = await fetch('api/console/policy', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            approve: !!$('#polApprove').checked,
            control: !!$('#polControl').checked,
            manage: !!$('#polManage').checked,
            logs: !!$('#polLogs').checked,
          })
        });
        var j = await r.json().catch(function () { return {}; });
        if (!j.ok) { setPolMsg('err', '保存失败：' + (j.error || r.status)); return; }
        CC.policyDirty = false;
        setPolMsg('ok', '✓ 已保存，跨机权限几秒内自动生效');
        refreshConsoleData(true);
      } catch (e) {
        setPolMsg('err', '保存失败：' + (e && e.message ? e.message : e));
      } finally { savePol.disabled = false; }
    };
  }
  var copyBtn = $('#ccCopyCode');
  if (copyBtn) {
    copyBtn.onclick = function () {
      var code = $('#ccRoomCode') && $('#ccRoomCode').textContent;
      if (!code) return;
      copyMessageText(code).then(function () {
        if (!copyBtn.isConnected) return;
        copyBtn.textContent = '已复制 ✓';
        setTimeout(function () { if (copyBtn.isConnected) copyBtn.textContent = '复制房间码'; }, 1500);
      }).catch(function () { window.prompt('复制房间码：', code); });
    };
  }
  var roomAction = async function (payload, btn, okText) {
    if (btn) btn.disabled = true;
    setRoomMsg('', '处理中…');
    try {
      var r = await fetch('api/console/room', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      var j = await r.json().catch(function () { return {}; });
      if (!j.ok) {
        setRoomMsg('err', '失败：' + (j.error || r.status));
        return false;
      }
      setRoomMsg('ok', okText);
      CC.policyDirty = false;
      await refreshConsoleData(true);
      return true;
    } catch (e) {
      setRoomMsg('err', '失败：' + (e && e.message ? e.message : e));
      return false;
    } finally { if (btn && btn.isConnected) btn.disabled = false; }
  };
  var createBtn = $('#ccCreateRoom');
  if (createBtn) {
    createBtn.onclick = function () {
      roomAction({
        action: 'create',
        advertiseHost: $('#ccHostIp').value.trim(),
        port: Number($('#ccHostPort').value.trim() || 7432),
        name: $('#ccHostName').value.trim(),
      }, createBtn, '✓ 房间已创建并上线，可复制房间码给其他机器加入');
    };
  }
  var joinBtn = $('#ccJoinBtn');
  if (joinBtn) {
    joinBtn.onclick = function () {
      var code = $('#ccJoinCode').value.trim();
      if (!code) { setRoomMsg('err', '请先粘贴房间码'); return; }
      roomAction({
        action: 'join',
        roomCode: code,
        name: $('#ccJoinName').value.trim(),
      }, joinBtn, '✓ 已加入房间并上线');
    };
  }
  var connBtn = $('#ccRoomConn');
  if (connBtn) {
    connBtn.onclick = function () { roomAction({ action: 'connect' }, connBtn, '✓ 正在上线连接…'); };
  }
  var leaveBtn = $('#ccRoomLeave');
  if (leaveBtn) {
    leaveBtn.onclick = function () {
      if (!confirm('确认退出当前跨机房间？本机将断开与其他机器的互通。')) return;
      roomAction({ action: 'leave' }, leaveBtn, '已退出房间');
    };
  }
  ccBindUpdateEvents();
}
function ccBindUpdateEvents() {
  var setUpdMsg = function (cls, text) {
    CC.updMsg = text ? { cls: cls, text: text } : null;
    var el = $('#ccUpdMsg');
    if (el) { el.className = 'cc-note' + (cls ? ' ' + cls : ''); el.textContent = text; }
  };
  var saveCfg = async function () {
    var chk = $('#ccUpdAuto'), sel = $('#ccUpdInterval');
    if (!chk || !sel) return;
    setUpdMsg('', '保存中…');
    try {
      var r = await fetch('api/console/update', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'config', enabled: !!chk.checked, intervalSec: Number(sel.value || 300) })
      });
      var j = await r.json().catch(function () { return {}; });
      if (!j.ok) { setUpdMsg('err', '保存失败：' + (j.error || r.status)); return; }
      if (CC.upd) CC.upd.config = j.config;
      setUpdMsg('ok', j.config && j.config.enabled
        ? '✓ 已开启自动升级钩子（每 ' + j.config.intervalSec + ' 秒检查一次）'
        : '已关闭自动升级钩子');
    } catch (e) { setUpdMsg('err', '保存失败：' + e); }
  };
  var chk = $('#ccUpdAuto'), sel = $('#ccUpdInterval');
  if (chk) chk.onchange = saveCfg;
  if (sel) sel.onchange = saveCfg;
  var chkBtn = $('#ccUpdCheck');
  if (chkBtn) {
    chkBtn.onclick = async function () {
      chkBtn.disabled = true;
      setUpdMsg('', '正在连接远端仓库检查更新…');
      try {
        var r = await fetch('api/console/update', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'check' })
        });
        var j = await r.json().catch(function () { return {}; });
        if (!j.ok) { setUpdMsg('err', '检查失败：' + (j.error || r.status)); return; }
        CC.upd = j;
        var st = j.status || {};
        if (st.behind > 0) setUpdMsg('ok', '发现 ' + st.behind + ' 个新提交（' + (st.shortRemote || '') + '：' + (st.remoteSubject || '') + '）');
        else setUpdMsg('ok', '✓ 当前已是最新版本（' + (st.tag || st.shortHead || '') + '）');
        var box = $('#ccUpdBox');
        if (box) { box.outerHTML = ccUpdateBoxHTML(); ccBindUpdateEvents(); }
      } catch (e) { setUpdMsg('err', '检查失败：' + e); }
      finally { if (chkBtn.isConnected) chkBtn.disabled = false; }
    };
  }
  var appBtn = $('#ccUpdApply');
  if (appBtn) {
    appBtn.onclick = async function () {
      if (!confirm('确认从远端拉取最新代码并重启本机 cli-console / agbridge 服务？')) return;
      appBtn.disabled = true;
      setUpdMsg('', '正在拉取并校验…');
      try {
        var r = await fetch('api/console/update', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'apply' })
        });
        var j = await r.json().catch(function () { return {}; });
        if (!j.ok) { setUpdMsg('err', '升级失败：' + (j.error || (j.result && j.result.error) || r.status)); return; }
        var res = j.result || {};
        if (!res.updated) {
          setUpdMsg('ok', '✓ ' + (res.message || '已是最新版本，无需重启'));
        } else {
          setUpdMsg('ok', '✓ 已升级至 ' + (res.shortHead || '') + '，正在重启服务，几秒后自动刷新…');
          setTimeout(function () { location.reload(); }, 3500);
        }
      } catch (e) { setUpdMsg('err', '升级失败：' + e); }
      finally { if (appBtn.isConnected) appBtn.disabled = false; }
    };
  }
}
function ccSyncLogTopBtn() {
  var el = $('#ccLogs'), btn = $('#ccLogTop');
  if (el && btn) btn.style.display = el.scrollTop > 180 ? '' : 'none';
}
function ccRenderLogs() {
  var el = $('#ccLogs');
  if (!el) return;
  var nextHTML = ccLogsHTML(CC.logs, CC.logsMeta);
  var mtFeed = $('.cc-mtabs button[data-mt="feed"]');
  if (mtFeed) mtFeed.textContent = '通信流' + (CC.logs.length ? ' (' + CC.logs.length + ')' : '');
  if (el._lastHTML === nextHTML) { ccSyncLogTopBtn(); return; }
  var prevScroll = el.scrollTop;
  el.innerHTML = nextHTML;
  el._lastHTML = nextHTML;
  if (prevScroll > 0) el.scrollTop = prevScroll;
  ccSyncLogTopBtn();
  ccBindDynamicEvents();
}
function ccSyncTargetSelect() {
  var sel = $('#ccSendTo');
  if (sel && CC.ov) {
    var cur = sel.value;
    var opts = ccTargetOptions(CC.ov);
    sel.innerHTML = opts.map(function (o) {
      return '<option value="' + esc(o.v) + '">' + esc(o.label) + '</option>';
    }).join('') + '<option value="__custom__">手动输入地址…</option>';
    if (cur && (cur === '__custom__' || opts.some(function (o) { return o.v === cur; }))) sel.value = cur;
  }
  var nh = $('#tnewHost');
  if (nh && CC.ov) {
    var curH = nh.value;
    var remoteManage = (CC.ov.room && CC.ov.room.nodes || []).filter(function (n) {
      return !n.local && n.caps && n.caps.manage;
    });
    nh.innerHTML = '<option value="">本机（' + esc(CC.ov.local ? CC.ov.local.name : 'local') + '）</option>' +
      remoteManage.map(function (n) {
        return '<option value="' + esc(n.id) + '">远端 · ' + esc(n.name) + '</option>';
      }).join('');
    if (curH && remoteManage.some(function (n) { return n.id === curH; })) nh.value = curH;
  }
}
function ccRenderOverviewParts() {
  if (view.mode !== 'term' || !CC.ov) return;
  var rp = $('#ccRoomPill');
  if (rp) rp.innerHTML = ccRoomPillHTML(CC.ov.room);
  var pend = $('#ccPending');
  if (pend) pend.innerHTML = ccPendingHTML(CC.ov.pendingApprovals);
  var tree = $('#ccTree');
  if (tree) tree.innerHTML = ccCardTreeHTML(CC.ov, CC.sys);
  var mtOv = $('.cc-mtabs button[data-mt="overview"]');
  if (mtOv) {
    var apN = (CC.ov.pendingApprovals || []).length;
    mtOv.textContent = '总览' + (apN ? ' · ' + apN + '待审批' : '');
  }
  updateTermBadge((CC.ov.pendingApprovals || []).length);
  ccSyncTargetSelect();
  ccBindDynamicEvents();
  var roomPanel = $('#ccRoomPanel');
  var sig = ccRoomSig(CC.ov);
  if (roomPanel && sig !== CC.roomSig && !CC.policyDirty && !roomPanel.contains(document.activeElement)) {
    CC.roomSig = sig;
    roomPanel.innerHTML = ccRoomPanelHTML(CC.ov);
    ccBindRoomEvents();
  }
}
function ccRenderDynamic() {
  ccRenderOverviewParts();
  ccRenderLogs();
}
function ccRenderSysBar() {
  if (view.mode !== 'term' || !CC.sys || !CC.sys.mem) return;
  var sb = $('#sysbar');
  if (sb) sb.outerHTML = sysBarHTML(CC.sys);
  if (CC.ov) {
    var tree = $('#ccTree');
    if (tree) {
      tree.innerHTML = ccCardTreeHTML(CC.ov, CC.sys);
      ccBindDynamicEvents();
    }
  }
}
async function ccLoadOverview(seq) {
  try {
    var r = await fetch('api/console/overview');
    var ov = r.ok ? await r.json() : { enabled: false };
    if (view.mode !== 'term' || seq !== CC.openSeq) return;
    if (!ov || !ov.enabled) {
      clearTimeout(paneTimer);
      clearTimeout(CC.logsFollowTimer);
      $('#conv').innerHTML = '<div class="empty"><b>tmux 控制台未开启</b>需管理员身份且服务端开启 tmux 桥接</div>';
      return;
    }
    CC.ov = ov;
    HUMAN_UNREAD = 0;
    TMUX = { enabled: true, panes: ov.local.panes || [], loaded: true };
    ccProcessHumanInbox(ov.humanInbox || []);
    ccRenderOverviewParts();
  } catch (e) { /* 网络抖动，下轮继续 */ }
}
async function ccLoadSys(seq) {
  try {
    var sys = await fetchSys();
    if (view.mode !== 'term' || seq !== CC.openSeq || !sys) return;
    CC.sys = sys;
    ccRenderSysBar();
  } catch (e) { /* 忽略 */ }
}
async function ccLoadLogs(seq, forceRefresh, isFollow) {
  clearTimeout(CC.logsFollowTimer);
  CC.logsLoading = true;
  try {
    var url = 'api/console/logs?limit=150' + (forceRefresh ? '&refresh=1' : '');
    var r = await fetch(url);
    var lg = r.ok ? await r.json() : null;
    if (view.mode !== 'term' || seq !== CC.openSeq) return;
    CC.logsLoading = false;
    if (lg) {
      CC.logsLoaded = true;
      CC.logs = lg.entries || [];
      CC.logsMeta = {
        oldRelay: !!lg.oldRelay,
        remoteErrors: lg.remoteErrors || [],
        refreshing: !!lg.refreshing,
      };
      ccRenderLogs();
      // 服务端命中本机/缓存先行返回、后台正拉远端时，短延迟补拉一次展示最新远端记录
      if (lg.refreshing) {
        if (!isFollow) CC.logsFollowLeft = 3;
        if (CC.logsFollowLeft > 0) {
          CC.logsFollowLeft--;
          CC.logsFollowTimer = setTimeout(function () {
            if (view.mode === 'term' && seq === CC.openSeq) ccLoadLogs(seq, false, true);
          }, 1800);
        }
      } else {
        CC.logsFollowLeft = 0;
      }
    }
  } catch (e) {
    CC.logsLoading = false;
  }
}
function refreshConsoleData(includeSys, opts) {
  if (view.mode !== 'term') return;
  opts = opts || {};
  var seq = CC.openSeq;
  var pOv = ccLoadOverview(seq);
  var tasks = [pOv];
  if (opts.logs !== false) tasks.push(ccLoadLogs(seq, !!opts.forceLogs, false));
  if (includeSys) tasks.push(ccLoadSys(seq));
  return Promise.all(tasks);
}
var ccPollTick = 0;
async function pollConsole() {
  if (view.mode !== 'term') return;
  if (!document.hidden) {
    ccPollTick++;
    // 三个接口各自独立更新，logs 降频到每 8 秒（服务端已带缓存+增量），sys 每 12 秒
    refreshConsoleData(ccPollTick % 3 === 0, { logs: ccPollTick % 2 === 0 });
  }
  if (view.mode === 'term') paneTimer = setTimeout(pollConsole, 4000);
}
function openTermList() {
  current = null; view.mode = 'term'; syncNavBtns(); clearTimeout(liveTimer);
  stopPane(); hideComposer();
  clearTimeout(CC.logsFollowTimer);
  $('#top').style.display = 'none'; $('#chains').style.display = 'none'; hideUdetail(); hideHits();
  CC.policyDirty = false; CC.polMsg = null; CC.roomMsg = null;
  var seq = ++CC.openSeq;
  var ov = CC.ov;
  var sys = CC.sys;
  CC.roomSig = ov ? ccRoomSig(ov) : '';
  HUMAN_UNREAD = 0;
  if (ov && ov.enabled) updateTermBadge((ov.pendingApprovals || []).length);

  // 立即渲染总控台壳子与已有缓存快照（0ms 秒开），三个接口独立并发加载、先回先渲染
  var h = '<div class="ccwrap" data-mtab="' + esc(CC.mtab) + '">' +
    '<div class="termbar cc-head"><div class="cc-head-l"><b>总控台</b><span id="ccRoomPill">' +
    (ov ? ccRoomPillHTML(ov.room) : '<span class="cc-rpill"><span class="rdot"></span>连接中…</span>') +
    '</span></div><div class="cc-head-r">' +
    '<button id="trefresh">刷新</button>' +
    '<button id="ccToggleNew">＋ 新建会话</button>' +
    '<button id="ccToggleRoom"' + (CC.showRoom ? ' class="primary"' : '') + '>房间与权限</button>' +
    '</div></div>' +
    '<div class="cc-mtabs">' +
    '<button data-mt="overview"' + (CC.mtab === 'overview' ? ' class="on"' : '') + '>总览</button>' +
    '<button data-mt="feed"' + (CC.mtab === 'feed' ? ' class="on"' : '') + '>通信流</button>' +
    '<button data-mt="room"' + (CC.mtab === 'room' ? ' class="on"' : '') + '>房间与权限</button></div>' +
    (sysBarHTML(sys) || '<div id="sysbar" style="display:none"></div>') +
    '<div id="ccNewBox" style="display:' + (CC.showNew ? '' : 'none') + '">' + ccNewBoxHTML(ov) + '</div>' +
    '<div id="ccRoomPanel" class="cc-panel" style="display:' + (CC.showRoom ? '' : 'none') + '">' + ccRoomPanelHTML(ov) + '</div>' +
    '<div id="ccPending">' + (ov ? ccPendingHTML(ov.pendingApprovals) : '') + '</div>' +
    '<div class="cc-grid">' +
    '<div class="cc-tree"><div class="cc-col-hd"><span>全部终端（卡片树）</span></div><div id="ccTree">' +
    ccCardTreeHTML(ov, sys) + '</div></div>' +
    '<div class="cc-feed"><div class="cc-feed-bar"><b style="color:var(--ink)">agent 通信流</b>' +
    '<input id="ccLogFilter" value="' + esc(CC.filter) + '" placeholder="筛选机器 / agent…" style="flex:1;min-width:100px;border:1px solid var(--line);background:var(--panel);color:var(--ink);border-radius:7px;padding:4px 8px;font-size:12px">' +
    '<label class="chk"><input type="checkbox" id="ccOnlyHuman"' + (CC.onlyHuman ? ' checked' : '') + '>发给我</label>' +
    '<label class="chk"><input type="checkbox" id="ccOnlyAsk"' + (CC.onlyAsk ? ' checked' : '') + '>仅 ask</label></div>' +
    '<div class="cc-logs-wrap"><div class="cc-logs" id="ccLogs"></div>' +
    '<button id="ccLogTop" class="cc-log-top" style="display:none" title="回到顶部">↑ 顶部</button></div>' +
    '<div class="cc-send"><div class="cc-send-row">' +
    '<select id="ccSendTo" style="flex:1.4;min-width:140px"></select>' +
    '<input id="ccSendToCustom" placeholder="如 lab/codex" style="display:none;flex:1;min-width:110px">' +
    '<select id="ccSendKind" style="width:82px"><option value="ask">ask</option><option value="note">note</option><option value="reply">reply</option></select>' +
    '<input id="ccSendRe" placeholder="回复编号" style="display:none;width:112px">' +
    '</div><textarea id="ccSendBody" placeholder="以 human 身份给选定 agent 发消息（对方回复将直达本总控台并弹窗提醒，Ctrl+Enter 发送）…"></textarea>' +
    '<div class="cc-send-row" style="justify-content:space-between"><span id="ccSendMsg" class="cc-note" style="margin:0"></span>' +
    '<button id="ccSendBtn" class="primary">发送消息</button></div>' +
    '</div></div></div></div>';

  var conv = $('#conv');
  conv.innerHTML = h; conv.scrollTop = 0;
  ccSyncFeedLayout();

  $('#trefresh').onclick = function () { refreshConsoleData(true, { logs: true, forceLogs: true }); };
  $('#ccToggleNew').onclick = function () {
    if (window.matchMedia('(max-width:900px)').matches && CC.mtab !== 'overview') {
      ccSetMobileTab('overview');
      CC.showNew = true;
    } else {
      CC.showNew = !CC.showNew;
    }
    $('#ccNewBox').style.display = CC.showNew ? '' : 'none';
  };
  $('#ccToggleRoom').onclick = function () {
    CC.showRoom = !CC.showRoom;
    $('#ccRoomPanel').style.display = CC.showRoom ? '' : 'none';
    $('#ccToggleRoom').classList.toggle('primary', CC.showRoom);
    if (CC.showRoom) ccLoadUpdateInfo(false);
  };
  conv.querySelectorAll('.cc-mtabs button').forEach(function (b) {
    b.onclick = function () { ccSetMobileTab(b.dataset.mt); };
  });
  var ccLogsEl = $('#ccLogs'), ccLogTopBtn = $('#ccLogTop');
  if (ccLogsEl) ccLogsEl.addEventListener('scroll', ccSyncLogTopBtn, { passive: true });
  if (ccLogTopBtn) ccLogTopBtn.onclick = function () {
    if (ccLogsEl) ccLogsEl.scrollTo({ top: 0, behavior: 'smooth' });
  };
  $('#tcreate').onclick = async function () {
    var b = $('#tcreate'); b.disabled = true; b.textContent = '启动中…';
    try {
      var host = $('#tnewHost').value;
      var name = $('#tname').value.trim(), cwd = $('#tcwd').value.trim(), cmd = $('#tcmd').value.trim();
      var r, j;
      if (host) {
        r = await fetch('api/console/remote/session', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ host: host, action: 'start', session: name, agent: cmd || 'claude', cwd: cwd })
        });
        j = await r.json().catch(function () { return {}; });
        if (!j.ok) { alert('远端启动失败：' + (j.error || r.status)); return; }
        CC.showNew = false; $('#ccNewBox').style.display = 'none';
        refreshConsoleData(true);
      } else {
        r = await fetch('api/tmux/new', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: name, cwd: cwd, cmd: cmd })
        });
        j = await r.json().catch(function () { return {}; });
        if (!j.ok) { alert('创建失败：' + (j.error || r.status)); return; }
        if (j.pane) openPane(j.pane); else refreshConsoleData(true);
      }
    } finally { b.disabled = false; b.textContent = '＋ 启动'; }
  };
  $('#ccLogFilter').oninput = function () { CC.filter = this.value.trim(); ccRenderLogs(); };
  $('#ccOnlyHuman').onchange = function () { CC.onlyHuman = !!this.checked; ccRenderLogs(); };
  $('#ccOnlyAsk').onchange = function () { CC.onlyAsk = !!this.checked; ccRenderLogs(); };
  $('#ccSendTo').onchange = function () {
    $('#ccSendToCustom').style.display = this.value === '__custom__' ? '' : 'none';
  };
  $('#ccSendKind').onchange = function () {
    $('#ccSendRe').style.display = this.value === 'reply' ? '' : 'none';
  };
  var doSendBridge = async function () {
    var to = $('#ccSendTo').value === '__custom__' ? $('#ccSendToCustom').value.trim() : $('#ccSendTo').value;
    var kind = $('#ccSendKind').value, re = $('#ccSendRe').value.trim(), body = $('#ccSendBody').value.trim();
    var msg = $('#ccSendMsg'), btn = $('#ccSendBtn');
    if (!to || !body) { msg.className = 'cc-note err'; msg.textContent = '请选定收件人并输入内容'; return; }
    btn.disabled = true; msg.className = 'cc-note'; msg.textContent = '发送中…';
    try {
      var r = await fetch('api/console/send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: to, kind: kind, re: re, body: body, from: 'human' })
      });
      var j = await r.json().catch(function () { return {}; });
      if (!j.ok) { msg.className = 'cc-note err'; msg.textContent = '失败：' + (j.error || r.status); return; }
      $('#ccSendBody').value = '';
      msg.className = 'cc-note ok';
      msg.textContent = (j.status === 'sent' ? '✓ 已送达 #' : '⏳ 已排队 #') + j.id;
      refreshConsoleData(false);
    } finally { btn.disabled = false; }
  };
  $('#ccSendBtn').onclick = doSendBridge;
  $('#ccSendBody').onkeydown = function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); doSendBridge(); }
  };

  ccBindRoomEvents();
  ccSyncTargetSelect();
  CC.logsLoading = true;
  ccRenderLogs();
  ccBindDynamicEvents();
  ccPollTick = 0;
  paneTimer = setTimeout(pollConsole, 4000);
  render($('#q').value.trim());
  // 三个接口各自独立请求、先回先渲染
  ccLoadOverview(seq);
  ccLoadSys(seq);
  ccLoadLogs(seq, false, false);
}
function openRemotePane(hostId, hostName, ag) {
  openPane({ id: ag.id, session: ag.session, cmd: ag.agent || 'agent', cwd: ag.cwd || '' },
    { host: hostId, hostName: hostName });
}
function openPane(pn, remote) {
  remote = remote || {};
  current = null; view.mode = 'pane'; syncNavBtns(); clearTimeout(liveTimer); stopPane();
  $('#top').style.display = 'none'; $('#chains').style.display = 'none'; hideUdetail(); hideHits();
  $('#conv').innerHTML = '<div class="termwrap"><div class="termbar">' +
    '<button id="tback">← 总控台</button><b>' +
    (remote.host ? ('🌐 ' + esc(remote.hostName || remote.host) + ' · ') : '') +
    esc(paneLabel(pn)) + '</b><span>' +
    esc(pn.cmd || pn.agent || '') + '</span><span class="mono">' + esc(pn.cwd || '') + '</span>' +
    (remote.host ? '' : '<button id="tfit" title="把 tmux 窗口调成当前屏幕放得下的列数和行数，TUI 会自己重排">适配屏幕</button>') +
    '</div><div class="termscr" id="termscr"><pre id="termpre"></pre></div>' +
    '<button id="tresume" style="display:none">⏸ 已暂停刷新 · 回到底部</button></div>';
  $('#tback').onclick = openTermList;
  var tfit = $('#tfit');
  if (tfit) tfit.onclick = function () { fitPane(pn.id, false); };
  termCellCSS();
  // 滑动查看历史时冻结刷新（新画面攒在 panePend），否则每 1.5s 重建 DOM 会掐断手势、
  // 而且抓屏窗口在滚动，内容会在手底下跳
  var scr = $('#termscr');
  var holdOn = function () { paneHold = Date.now() + 60e3; };   // 手指按住：一直冻结
  var holdOff = function () { paneHold = Date.now() + 800; };   // 松手：再留 800ms 给惯性滚动
  scr.addEventListener('touchstart', holdOn, { passive: true });
  scr.addEventListener('touchend', holdOff);
  scr.addEventListener('touchcancel', holdOff);
  scr.addEventListener('wheel', holdOff, { passive: true });
  scr.addEventListener('scroll', function () { // 手动滑回底部即恢复刷新
    if (panePend && paneGap(scr) < 20) paneApply();
  });
  $('#tresume').onclick = paneApply;
  // 窄屏自动把 tmux 窗口调成屏幕放得下的宽高（仅本机）
  if (!remote.host && window.matchMedia('(max-width:720px)').matches) {
    var cols = fitCols(), rows = fitRows();
    if ((cols && Math.abs(pn.w - cols) > 2) || (rows && Math.abs(pn.h - rows) > 2)) {
      fitPane(pn.id, true);
    }
  }
  showComposer(pn, 'pane', remote); // 状态由 pollPane 顺带喂给控制条，不再单独轮询
  paneIdle = 0; paneLast = ''; paneHold = 0; panePend = '';
  pollPane(pn.id, remote.host || '');
}
function paneGap(scr) { return scr.scrollHeight - scr.scrollTop - scr.clientHeight; }
function paneApply() { // 把攒着的最新画面刷出来并回到底部
  var scr = $('#termscr');
  if (!scr) return;
  if (panePend) { $('#termpre').innerHTML = ansiToHtml(panePend); panePend = ''; }
  scr.scrollTop = scr.scrollHeight;
  $('#tresume').style.display = 'none';
}
// 量出等宽字符实际宽度，算 termscr 能放下的列数
function fitCols() {
  var scr = $('#termscr'), pre = $('#termpre');
  if (!scr || !pre) return 0;
  var probe = document.createElement('span');
  probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
  probe.textContent = new Array(51).join('0'); // 50 个字符取均值，避免亚像素误差
  pre.appendChild(probe);
  var cw = probe.getBoundingClientRect().width / 50;
  probe.remove();
  if (!cw) return 0;
  var pad = 24; // .termscr 左右 padding 12px×2
  return Math.max(20, Math.min(500, Math.floor((scr.clientWidth - pad) / cw)));
}
// 量出行高，算 termscr 撑满 max-height 时能放下的行数
// （框本身没有固定高度、是被内容撑开的，所以量上限而不是量 clientHeight）
function fitRows() {
  var scr = $('#termscr'), pre = $('#termpre');
  if (!scr || !pre) return 0;
  var probe = document.createElement('span');
  probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
  probe.textContent = new Array(10).join('0\n') + '0'; // 10 行取均值，避免亚像素误差
  pre.appendChild(probe);
  var lh = probe.getBoundingClientRect().height / 10;
  probe.remove();
  if (!lh) return 0;
  var maxH = parseFloat(getComputedStyle(scr).maxHeight); // calc(100dvh-…) 解析成 px
  if (!isFinite(maxH) || maxH <= 0) maxH = window.innerHeight - 240;
  var pad = 20; // .termscr 上下 padding 10px×2
  return Math.max(10, Math.min(300, Math.floor((maxH - pad) / lh)));
}
async function fitPane(t, quiet) {
  var cols = fitCols(), rows = fitRows();
  if (!cols && !rows) return;
  var body = { t: t };
  if (cols) body.x = cols;
  if (rows) body.y = rows;
  try {
    var r = await fetch('api/tmux/resize', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    var j = await r.json().catch(function () { return {}; });
    if (!j.ok && !quiet) alert('调整尺寸失败：' + (j.error || r.status));
  } catch (e) { if (!quiet) alert('调整尺寸失败：' + e); }
}
// 自适应节流：画面在变 1.5s 一抓；连着没变化就逐步退到 6s，一有动静（或发过键）立刻回快档
var paneIdle = 0, paneLast = '', paneHold = 0, panePend = '';
function paneDelay() {
  return [1500, 1500, 3000, 4500, 6000][Math.min(paneIdle, 4)];
}
async function pollPane(t, host) {
  host = host || '';
  if (view.mode !== 'pane' || COMP.target !== t || COMP.host !== host) return;
  if (document.hidden) { paneTimer = setTimeout(function () { pollPane(t, host); }, 3000); return; }
  try {
    var url = host
      ? ('api/console/remote/pane?host=' + encodeURIComponent(host) + '&lines=300&t=' + encodeURIComponent(t))
      : ('api/tmux/pane?lines=300&t=' + encodeURIComponent(t));
    var j = await (await fetch(url)).json();
    if (view.mode !== 'pane' || COMP.target !== t || COMP.host !== host) return;
    if (j.error) {
      $('#termpre').textContent = '抓取失败：' + j.error;
    } else {
      if (j.text !== paneLast) {
        paneLast = j.text; paneIdle = 0;
        var scr = $('#termscr');
        if (Date.now() < paneHold || paneGap(scr) >= 90) { // 冻结中：攒着，亮出恢复浮标
          panePend = j.text;
          $('#tresume').style.display = '';
        } else {
          $('#termpre').innerHTML = ansiToHtml(j.text);
          panePend = '';
          scr.scrollTop = scr.scrollHeight;
        }
      } else paneIdle++;
      // 画面没变但人已经回到底部：把冻结期攒下的刷出来
      if (panePend && Date.now() >= paneHold && paneGap($('#termscr')) < 90) paneApply();
      if (j.state) updateCState(j.state);
    }
  } catch (e) { /* 网络抖动 */ }
  paneTimer = setTimeout(function () { pollPane(t, host); }, paneDelay());
}

// ---------- 文件区（上传 md / 图片 + 在线编辑，仅管理员，见 /api/files*） ----------
var UP_IMG_RE = /^\.(png|jpe?g|gif|webp)$/;
var UPFILES = [];
function upExt(name) { return ('.' + String(name).split('.').pop()).toLowerCase(); }
function upIcon(ext) {
  return UP_IMG_RE.test(ext) ? '🖼' : /^\.(md|markdown)$/.test(ext) ? '📝' : '📄';
}
function fmtSize(b) {
  if (b >= 1048576) return (b / 1048576).toFixed(1) + 'MB';
  if (b >= 1024) return Math.round(b / 1024) + 'KB';
  return b + 'B';
}
async function openFilesPage() {
  current = null; view.mode = 'files'; syncNavBtns(); clearTimeout(liveTimer);
  stopPane(); hideComposer();
  $('#top').style.display = 'none'; $('#chains').style.display = 'none'; hideUdetail(); hideHits();
  var j = {};
  try { j = await (await fetch('api/files')).json(); } catch (e) { /* */ }
  if (view.mode !== 'files') return;
  UPFILES = j.files || [];
  var h = '<div class="wrap"><div class="termbar"><b>文件区</b><span>' + UPFILES.length +
    ' 个 · Markdown 支持在线编辑</span>' +
    '<button id="fup" class="primary">⇧ 上传</button><button id="fnew">＋ 新建 md</button>' +
    '<button id="frefresh">刷新</button>' +
    '<input type="file" id="fpick" multiple style="display:none" accept=".md,.markdown,.txt,' +
    '.json,.csv,.log,.html,.htm,.svg,.png,.jpg,.jpeg,.gif,.webp,.pdf"></div>';
  if (j.error) h += '<div class="empty">' + esc(j.error) + '</div>';
  else if (!UPFILES.length)
    h += '<div class="empty"><b>还没有文件</b>点击「上传」放入文档与图片，或「新建 md」直接在线编写</div>';
  else h += '<div class="card-list">' + UPFILES.map(function (f, i) {
    return '<div class="card-item" data-i="' + i + '"><div class="t">' + upIcon(f.ext) + ' ' +
      esc(f.name) + '</div><div class="r"><span>' + fmtSize(f.size) + '</span><span>' +
      rel(f.mtime) + '</span><button class="fdel" data-i="' + i + '">删除</button></div></div>';
  }).join('') + '</div>';
  h += '</div>';
  var conv = $('#conv');
  conv.innerHTML = h; conv.scrollTop = 0;
  $('#frefresh').onclick = openFilesPage;
  $('#fup').onclick = function () { $('#fpick').click(); };
  $('#fpick').onchange = async function () {
    var fl = Array.prototype.slice.call(this.files || []);
    for (var i = 0; i < fl.length; i++) await uploadOne(fl[i]);
    openFilesPage();
  };
  $('#fnew').onclick = function () {
    var n = prompt('新建文件名（md / txt）：', '笔记-' + dayStr(Date.now()) + '.md');
    if (!n) return;
    n = n.trim();
    if (!/\.(md|markdown|txt)$/i.test(n)) n += '.md';
    if (UPFILES.some(function (f) { return f.name === n; })) { alert('已存在同名文件：' + n); return; }
    editUpFile(n, '', true);
  };
  conv.querySelectorAll('.card-item[data-i]').forEach(function (el) {
    el.onclick = function () { openUpPreview(UPFILES[+el.dataset.i].name); };
  });
  conv.querySelectorAll('.fdel').forEach(function (b) {
    b.onclick = async function (e) {
      e.stopPropagation(); // 别顺手打开了预览
      var f = UPFILES[+b.dataset.i];
      if (!confirm('删除文件 ' + f.name + '？不可恢复。')) return;
      var r = await fetch('api/files/delete', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: f.name })
      });
      var jj = await r.json().catch(function () { return {}; });
      if (!jj.ok) { alert('删除失败：' + (jj.error || r.status)); return; }
      openFilesPage();
    };
  });
  render($('#q').value.trim());
}
// 与后端 safeUpName 同款白名单：不合规字符替换成 -（相机文件名常见奇怪符号）
function upSafeName(n) {
  return String(n || '').trim()
    .replace(/[^\w.()（）【】一-鿿 -]+/g, '-').replace(/^[.-]+/, '').slice(0, 120);
}
async function uploadOne(f, force) {
  var name = upSafeName(f.name);
  var r = await fetch('api/files/upload?name=' + encodeURIComponent(name) +
    (force ? '&force=1' : ''), { method: 'POST', body: f });
  var j = await r.json().catch(function () { return {}; });
  if (r.status === 409 && !force) {
    if (confirm('已存在同名文件：' + name + '\n\n覆盖吗？')) return uploadOne(f, true);
    return;
  }
  if (!j.ok) alert('上传失败：' + name + ' — ' + (j.error || r.status));
}
// 复用会话里的预览浮层（#pvov）看文件区的文件；文本类多一个「编辑」按钮
async function openUpPreview(name) {
  var ext = upExt(name);
  var ov = $('#pvov'), body = $('#pvbody');
  if (!ov.classList.contains('show')) { history.pushState({ pv: 1 }, ''); PV_PUSHED = true; }
  ov.classList.add('show');
  PV_CUR = 'up:' + name;
  $('#pvname').textContent = name; $('#pvpath').textContent = '文件区';
  if ($('#pvsec')) $('#pvsec').style.display = 'none'; // 文件区不脱敏（要能编辑原文）
  $('#pved').style.display = 'none';
  $('#pvdl').style.display = '';
  $('#pvdl').onclick = function () {
    location.href = 'api/files/raw?dl=1&name=' + encodeURIComponent(name);
  };
  body.className = 'pvbody'; body.innerHTML = '<div class="empty">读取中…</div>';
  if (UP_IMG_RE.test(ext)) {
    body.className = 'pvbody imgv';
    body.innerHTML = '<img src="api/files/raw?name=' + encodeURIComponent(name) + '" alt="">';
    return;
  }
  if (!/^\.(md|markdown|txt|json|csv|log|html?|svg)$/.test(ext)) { // pdf 等二进制：只给下载
    body.innerHTML = '<div class="empty">该类型不支持预览，点右上角 ⇩ 下载</div>';
    return;
  }
  var j;
  try { j = await (await fetch('api/files/get?name=' + encodeURIComponent(name))).json(); }
  catch (e) { j = { error: '拉取失败：' + e }; }
  if (PV_CUR !== 'up:' + name || !ov.classList.contains('show')) return;
  if (j.error) { body.innerHTML = '<div class="empty">' + esc(j.error) + '</div>'; return; }
  $('#pved').style.display = '';
  $('#pved').onclick = function () { editUpFile(name, j.content); };
  if (ext === '.html' || ext === '.htm' || ext === '.svg') {
    body.className = 'pvbody raw'; body.innerHTML = '';
    var ifr = document.createElement('iframe');
    ifr.setAttribute('sandbox', 'allow-scripts'); // 不给 same-origin，拿不到本站 cookie/API
    body.appendChild(ifr);
    ifr.srcdoc = j.content;
  } else if (ext === '.md' || ext === '.markdown') {
    body.innerHTML = '<div class="mdbody md">' + md(j.content, []) + '</div>';
  } else {
    body.innerHTML = '<pre></pre>';
    body.firstChild.textContent = j.content;
  }
}
// 在线编辑器（textarea + 预览切换 + 保存）；PV_ORIG 用来做未保存提醒
var PV_ORIG = '';
function editUpFile(name, content, isNew) {
  var ov = $('#pvov'), body = $('#pvbody');
  if (!ov.classList.contains('show')) { history.pushState({ pv: 1 }, ''); PV_PUSHED = true; }
  ov.classList.add('show');
  PV_CUR = 'edit:' + name; PV_ORIG = content;
  $('#pvname').textContent = (isNew ? '新建 · ' : '编辑 · ') + name;
  $('#pvpath').textContent = '文件区';
  $('#pved').style.display = 'none'; $('#pvdl').style.display = 'none';
  body.className = 'pvbody edit';
  body.innerHTML = '<div class="edwrap"><textarea id="fed" spellcheck="false"></textarea>' +
    '<div class="edbar"><span id="edmsg"></span>' +
    (/\.(md|markdown)$/.test(upExt(name)) ? '<button id="edpv">预览</button>' : '') +
    '<button id="edsave">保存</button></div></div>';
  $('#fed').value = content;
  $('#edsave').onclick = async function () {
    var v = $('#fed').value;
    var r = await fetch('api/files/save', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name, content: v })
    });
    var j = await r.json().catch(function () { return {}; });
    if (!j.ok) { alert('保存失败：' + (j.error || r.status)); return; }
    PV_ORIG = v;
    $('#edmsg').textContent = '✓ 已保存 ' + new Date().toLocaleTimeString('zh-CN');
  };
  var pb = $('#edpv');
  if (pb) pb.onclick = function () { // 就地切换 编辑 ⇄ 渲染，不动 textarea 内容
    var t = $('#fed'), pvd = $('#edrender');
    if (pvd) { pvd.remove(); t.style.display = ''; pb.textContent = '预览'; return; }
    pvd = document.createElement('div'); pvd.id = 'edrender'; pvd.className = 'md';
    pvd.innerHTML = md(t.value, []);
    t.style.display = 'none'; t.parentNode.insertBefore(pvd, t);
    pb.textContent = '继续编辑';
  };
  setTimeout(function () { $('#fed').focus(); }, 50);
}
function pvDirty() {
  var t = $('#fed');
  return !!t && String(PV_CUR).slice(0, 5) === 'edit:' && t.value !== PV_ORIG;
}
$('#filesBtn').onclick = function () {
  document.body.classList.remove('nav-open');
  openFilesPage();
};

// ---------- 顶部视图按钮激活态 ----------
function syncNavBtns() {
  var m = view && view.mode;
  var tb = $('#termBtn'), fb = $('#filesBtn'), sb = $('#statsBtn');
  if (tb) tb.classList.toggle('on', m === 'term' || m === 'pane');
  if (fb) fb.classList.toggle('on', m === 'files');
  if (sb) sb.classList.toggle('on', m === 'stats');
  ccSyncFeedLayout();
}

// ---------- 数据源切换（Claude / Codex / Agy 各自一页） ----------
function syncSrcUI() {
  document.documentElement.setAttribute('data-src', SRC);
  // 有任一附加源才显示页签条；没启用的源藏掉自己的按钮
  $('#srctabs').style.display = (SRC_ON.codex || SRC_ON.agy) ? 'flex' : 'none';
  document.querySelectorAll('#srctabs button').forEach(function (b) {
    b.style.display = SRC_ON[b.dataset.s] ? '' : 'none';
    b.classList.toggle('on', b.dataset.s === SRC);
  });
  var pill = $('#srcPill');
  if (pill) pill.textContent = aiName(SRC);
}
function switchSrc(s) {
  if (s === SRC) return;
  SRC = s; localStorage.setItem('chv-src', s);
  syncSrcUI();
  // 两页独立：关掉当前会话视图，回到本源的列表
  current = null; clearTimeout(liveTimer); stopPane(); hideComposer();
  view.mode = 'idle'; syncNavBtns();
  $('#top').style.display = 'none'; $('#chains').style.display = 'none'; hideUdetail(); hideHits();
  $('#conv').innerHTML = '<div class="empty"><b>选择一段对话开始查看</b>从左侧列表点选会话，或在搜索框输入关键词跨全部会话检索正文</div>';
  history.replaceState(null, '', location.pathname + location.search);
  fillProjects(); $('#fproj').value = ''; syncCSel($('#fproj'));
  reRun();
}
document.querySelectorAll('#srctabs button').forEach(function (b) {
  b.onclick = function () { switchSrc(b.dataset.s); };
});

// ---------- 事件 ----------
var timer = null;
function syncQClear() {
  var c = $('#qclear');
  if (c) c.classList.toggle('show', !!$('#q').value);
}
function onQuery() {
  syncQClear();
  var v = $('#q').value.trim(); clearTimeout(timer);
  if (!v) { searchMode = false; render(''); return; }
  render(v); timer = setTimeout(function () { searchMode = true; doSearch(v); }, 280);
}
function reRun() { var v = $('#q').value.trim(); if (searchMode && v) doSearch(v); else render(v); }

// ---------- 深浅色 ----------
var THEME_SVG = {
  auto: '<svg class="ico" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 0 0 16z" fill="currentColor" stroke="none"/></svg>',
  dark: '<svg class="ico" viewBox="0 0 24 24"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>',
  light: '<svg class="ico" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4.5"/><line x1="12" y1="2.5" x2="12" y2="5"/><line x1="12" y1="19" x2="12" y2="21.5"/><line x1="2.5" y1="12" x2="5" y2="12"/><line x1="19" y1="12" x2="21.5" y2="12"/><line x1="5.3" y1="5.3" x2="7.1" y2="7.1"/><line x1="16.9" y1="16.9" x2="18.7" y2="18.7"/><line x1="18.7" y1="5.3" x2="16.9" y2="7.1"/><line x1="7.1" y1="16.9" x2="5.3" y2="18.7"/></svg>'
};
function syncThemeUI() {
  var t = document.documentElement.getAttribute('data-theme') || 'auto';
  var btn = $('#theme'); if (!btn) return;
  btn.innerHTML = THEME_SVG[t] || THEME_SVG.auto;
  btn.title = t === 'dark' ? '外观：深色（点击切浅色）'
    : t === 'light' ? '外观：浅色（点击跟随系统）' : '外观：跟随系统（点击切深色）';
}
function initTheme() {
  document.documentElement.setAttribute('data-src', SRC);
  var t = localStorage.getItem('chv-theme');
  if (t) document.documentElement.setAttribute('data-theme', t);
  syncThemeUI();
}

// ---------- 登录 ----------
function showLogin() {
  $('#login').style.display = 'flex'; $('#side').style.display = 'none';
  $('#main').style.display = 'none'; $('#menuBtn').style.display = 'none';
  // 清掉上一个身份留在主区的内容（换账号登录时不该看到别人的页面）
  current = null; clearTimeout(liveTimer); stopPane(); hideComposer();
  view.mode = 'idle'; syncNavBtns();
  $('#top').style.display = 'none'; $('#chains').style.display = 'none';
  hideUdetail(); hideHits();
  $('#conv').innerHTML = '<div class="empty"><b>选择一段对话开始查看</b>从左侧列表点选会话，或在搜索框输入关键词跨全部会话检索正文</div>';
  setTimeout(function () { $('#pw').focus(); }, 50);
}
function applyMe(me) {
  ME.admin = !!me.admin; ME.user = me.user || ''; ME.canShare = !!me.canShare;
  SRC_ON.codex = !!me.codex; SRC_ON.agy = !!me.agy;
  if (!SRC_ON[SRC]) SRC = 'claude'; // 当前源被关掉后别卡在空页
}
function showApp() {
  $('#login').style.display = 'none'; $('#side').style.display = 'flex';
  $('#main').style.display = 'flex';
  $('#menuBtn').style.display = ''; // 交回 CSS 控制（桌面隐藏/移动显示）
  $('#filesBtn').style.display = ME.admin ? '' : 'none'; // 文件区仅管理员
  syncSrcUI();
  loadTmux();
  loadFavs().then(loadList).then(navFromHash).then(function () {
    // 移动端进来没有目标会话时，直接展开列表抽屉
    if (!current && window.matchMedia('(max-width:720px)').matches)
      document.body.classList.add('nav-open');
  });
}
async function doLogin() {
  var pw = $('#pw').value; $('#loginErr').textContent = '';
  var r = await fetch('api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ user: $('#lu').value.trim(), password: pw })
  });
  var j = await r.json();
  if (r.ok && j.ok) {
    $('#pw').value = '';
    applyMe(await (await fetch('api/me')).json()); // 登进来是谁（管理员/子账号）决定界面
    showApp();
  } else $('#loginErr').textContent = j.error || '登录失败';
}

// ---------- 绑定 ----------
$('#q').addEventListener('input', onQuery);
// ---------- 文件渲染预览 ----------
// md 走内置渲染器；html/svg 进沙箱 iframe（allow-scripts 但不同源，拿不到本站 cookie/API）；
// 其余按纯文本。读的是 /api/file 返回的磁盘当前内容，不是写入当时的快照。
var PV_CUR = '', PV_PUSHED = false, PV_RAW = false;
// raw=true 时取原文（后端默认对密钥/密码脱敏，见 server.js redactSecrets）
async function openPreview(p, raw) {
  if (p !== PV_CUR) raw = false; // 换文件就回到脱敏态，原文只对当前文件生效
  PV_CUR = p; PV_RAW = !!raw;
  if ($('#pvsec')) $('#pvsec').style.display = 'none';
  var ov = $('#pvov'), body = $('#pvbody');
  if (!ov.classList.contains('show')) {
    // 压一个历史状态：手机（尤其安卓壳）按返回键 = 关预览，而不是退出页面
    history.pushState({ pv: 1 }, '');
    PV_PUSHED = true;
  }
  $('#pved').style.display = 'none'; $('#pvdl').style.display = 'none'; // 文件区专用按钮
  ov.classList.add('show');
  $('#pvname').textContent = p.split('/').pop();
  $('#pvpath').textContent = shortPath(p);
  body.className = 'pvbody'; body.innerHTML = '<div class="empty">读取中…</div>';
  var j;
  try { j = await (await fetch('api/file?path=' + encodeURIComponent(p) + (raw ? '&raw=1' : ''))).json(); }
  catch (e) { j = { error: '拉取失败：' + e }; }
  if (PV_CUR !== p || !ov.classList.contains('show')) return; // 已关闭或又点开了别的
  if (j.error) { body.innerHTML = '<div class="empty">' + esc(j.error) + '</div>'; return; }
  var sec = $('#pvsec');
  if (sec && (j.raw || j.redacted)) { // 有东西被遮了才露出开关；看原文时开关变红提醒
    sec.style.display = '';
    sec.classList.toggle('raw', !!j.raw);
    sec.textContent = j.raw ? '⚠ 原文 · 点此脱敏' : '🔒 已脱敏 ' + j.redacted + ' 处 · 看原文';
  }
  var ext = (j.ext || '').toLowerCase();
  if (ext === '.html' || ext === '.htm' || ext === '.svg') {
    body.className = 'pvbody raw'; body.innerHTML = '';
    var ifr = document.createElement('iframe');
    ifr.setAttribute('sandbox', 'allow-scripts');
    body.appendChild(ifr);
    ifr.srcdoc = j.content;
  } else if (ext === '.md' || ext === '.markdown') {
    body.innerHTML = '<div class="mdbody md">' + md(j.content, []) + '</div>';
  } else {
    body.innerHTML = '<pre></pre>';
    body.firstChild.textContent = j.content;
  }
}
function pvClose() {
  $('#pvov').classList.remove('show'); $('#pvbody').innerHTML = '';
  if ($('#pvsec')) $('#pvsec').style.display = 'none'; PV_RAW = false;
  var wasEdit = String(PV_CUR).slice(0, 5) === 'edit:';
  PV_CUR = ''; PV_ORIG = '';
  $('#pved').style.display = 'none'; $('#pvdl').style.display = 'none';
  if (wasEdit && view.mode === 'files') openFilesPage(); // 编辑完回列表，顺带刷新
}
function closePreview() { // ✕ / Esc：先退掉压入的历史状态，由 popstate 真正关，保持历史栈干净
  if (pvDirty() && !confirm('有未保存的修改，放弃吗？')) return;
  if (PV_PUSHED) { history.back(); return; }
  pvClose();
}
window.addEventListener('popstate', function () {
  PV_PUSHED = false;
  if (!$('#pvov').classList.contains('show')) return;
  if (pvDirty() && !confirm('有未保存的修改，放弃吗？')) {
    history.pushState({ pv: 1 }, ''); PV_PUSHED = true; return; // 反悔：把状态压回去
  }
  pvClose();
});
document.addEventListener('click', function (e) {
  var b = e.target.closest ? e.target.closest('.pv, .docpath') : null;
  if (!b) return;
  e.preventDefault(); e.stopPropagation(); // 按钮长在 <summary> 里，别顺手折叠了工具块
  openPreview(b.dataset.path);
});
$('#pvx').onclick = closePreview;
$('#pvre').onclick = function () { // 重新读取：按来源分发（磁盘路径 / 文件区 / 编辑器）
  if (!PV_CUR) return;
  var s = String(PV_CUR);
  if (s.slice(0, 3) === 'up:') openUpPreview(s.slice(3));
  else if (s.slice(0, 5) === 'edit:') {
    if (pvDirty() && !confirm('重新读取会丢掉未保存的修改，继续吗？')) return;
    openUpPreview(s.slice(5));
  } else openPreview(PV_CUR, PV_RAW);
};
if ($('#pvsec')) {
  $('#pvsec').onclick = function () {
    if (PV_CUR && !/^(up|edit):/.test(PV_CUR)) openPreview(PV_CUR, !PV_RAW);
  };
}
document.addEventListener('keydown', function (e) {
  if (e.key === 'Escape' && $('#pvov').classList.contains('show')) closePreview();
});

$('#q').addEventListener('keydown', function (e) {
  if (e.key === 'Escape') { e.target.value = ''; syncQClear(); searchMode = false; render(''); }
});
if ($('#qclear')) {
  $('#qclear').onclick = function () {
    $('#q').value = ''; syncQClear(); searchMode = false; render(''); $('#q').focus();
  };
}
// ---------- 自定义下拉（渐进增强原生 select，保持 .value 与 change 事件不变） ----------
var CSEL_ARR = '<svg class="ico csel-arr" viewBox="0 0 24 24"><polyline points="6 9 12 15 18 9"/></svg>';
var CSEL_CHK = '<svg class="ico csel-chk" viewBox="0 0 24 24"><polyline points="5 12 10 17 19 7"/></svg>';
function closeCSels(except) {
  document.querySelectorAll('.csel.open').forEach(function (w) {
    if (w !== except) {
      w.classList.remove('open');
      var b = w.querySelector('.csel-btn');
      if (b) b.setAttribute('aria-expanded', 'false');
    }
  });
}
function syncCSel(sel) {
  if (sel && sel._syncCSel) sel._syncCSel();
}
function initCSel(sel, opts) {
  if (!sel || sel._syncCSel) return;
  opts = opts || {};
  var wrap = document.createElement('div');
  wrap.className = 'csel' + (opts.alignRight ? ' csel-right' : '');
  sel.parentNode.insertBefore(wrap, sel);
  sel.classList.add('csel-native');
  wrap.appendChild(sel);
  var btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'csel-btn';
  btn.setAttribute('aria-haspopup', 'listbox');
  btn.setAttribute('aria-expanded', 'false');
  btn.innerHTML = '<span class="csel-val"></span>' + CSEL_ARR;
  var menu = document.createElement('div');
  menu.className = 'csel-menu'; menu.setAttribute('role', 'listbox');
  wrap.appendChild(btn); wrap.appendChild(menu);
  var valEl = btn.querySelector('.csel-val');
  function sync() {
    var idx = sel.selectedIndex >= 0 ? sel.selectedIndex : 0;
    var cur = sel.options[idx];
    var txt = cur ? cur.textContent : '';
    valEl.textContent = txt;
    btn.title = txt;
    wrap.classList.toggle('filtered', idx > 0);
    menu.innerHTML = '';
    Array.prototype.forEach.call(sel.options, function (o, i) {
      var item = document.createElement('button');
      item.type = 'button'; item.setAttribute('role', 'option');
      var isOn = i === idx;
      item.className = 'csel-opt' + (isOn ? ' on' : '');
      item.setAttribute('aria-selected', isOn ? 'true' : 'false');
      item.title = o.textContent;
      item.innerHTML = '<span class="csel-lbl">' + esc(o.textContent) + '</span>' + CSEL_CHK;
      item.onclick = function (e) {
        e.stopPropagation();
        var changed = sel.value !== o.value;
        sel.value = o.value;
        closeCSels();
        sync();
        if (changed) sel.dispatchEvent(new Event('change', { bubbles: true }));
      };
      menu.appendChild(item);
    });
  }
  btn.onclick = function (e) {
    e.stopPropagation();
    var willOpen = !wrap.classList.contains('open');
    closeCSels(willOpen ? wrap : null);
    var ew = $('#exp') && $('#exp').parentNode; if (ew) ew.classList.remove('open');
    wrap.classList.toggle('open', willOpen);
    btn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    if (willOpen) {
      var active = menu.querySelector('.csel-opt.on');
      if (active) active.scrollIntoView({ block: 'nearest' });
    }
  };
  wrap.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && wrap.classList.contains('open')) {
      e.stopPropagation(); closeCSels(); btn.focus(); return;
    }
    if (!wrap.classList.contains('open') && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault(); btn.click(); return;
    }
    if (wrap.classList.contains('open') && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      var items = Array.prototype.slice.call(menu.querySelectorAll('.csel-opt'));
      var pos = items.indexOf(document.activeElement);
      var next = pos < 0 ? (sel.selectedIndex >= 0 ? sel.selectedIndex : 0)
        : (pos + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      if (items[next]) items[next].focus();
    }
  });
  sel.addEventListener('change', sync);
  sel._syncCSel = sync;
  sync();
}
initCSel($('#fproj'));
initCSel($('#ftime'), { alignRight: true });
document.addEventListener('click', function () { closeCSels(); });

$('#fproj').addEventListener('change', reRun);
$('#ftime').addEventListener('change', function () {
  var custom = $('#ftime').value === 'custom';
  $('#fdates').style.display = custom ? 'flex' : 'none';
  if (custom && !$('#ffrom').value) {                 // 首次切过来给个近 30 天的默认区间
    var today = new Date();
    var local = function (d) {
      return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    };
    $('#fto').value = local(today);
    $('#ffrom').value = local(new Date(today.getTime() - 29 * 86400e3));
  }
  reRun();
});
$('#ffrom').addEventListener('change', reRun);
$('#fto').addEventListener('change', reRun);
$('#fthink').addEventListener('change', reRun);
$('#theme').onclick = function () {
  var cur = document.documentElement.getAttribute('data-theme');
  var next = cur === 'dark' ? 'light' : cur === 'light' ? '' : 'dark';
  if (next) document.documentElement.setAttribute('data-theme', next);
  else document.documentElement.removeAttribute('data-theme');
  localStorage.setItem('chv-theme', next);
  syncThemeUI();
};
$('#statsBtn').onclick = function () {
  document.body.classList.remove('nav-open');
  openStats();
};
$('#termBtn').onclick = function () {
  document.body.classList.remove('nav-open');
  openTermList();
};
function autoGrowCin() {
  var t = $('#cin'); if (!t) return;
  t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight, 132) + 'px';
}
$('#cin').addEventListener('input', autoGrowCin);
$('#csend').onclick = function () {
  var v = $('#cin').value;
  if (!v.trim() || !COMP.target) return;
  sendTmux({ text: v, keys: ['Enter'] });
  $('#cin').value = '';
  autoGrowCin();
};
$('#cin').addEventListener('keydown', function (e) {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#csend').onclick(); }
});
// 对话输入框贴图/传文件：上传进文件区（files/），把服务器绝对路径插进输入框——
// 发出去后 tmux 里的 CLI agent 直接 Read 这个路径就能看到内容
function tsName() {
  var d = new Date(), p = function (n) { return (n < 10 ? '0' : '') + n; };
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' +
    p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}
async function composerUpload(files) {
  if (!files.length) return;
  var lbl = $('#cattach span') || $('#cattach');
  lbl.textContent = '上传中…';
  try {
    var paths = [];
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      var name = upSafeName(f.name);
      // 剪贴板贴图的名字千篇一律（image.png / blob），换成带时间戳的
      if (!name || /^(image|blob)\.\w+$/i.test(name)) {
        var ext = ((f.type || '').split('/')[1] || 'png').replace('jpeg', 'jpg');
        name = '贴-' + tsName() + '.' + ext;
      }
      var r = await fetch('api/files/upload?auto=1&name=' + encodeURIComponent(name),
        { method: 'POST', body: f });
      var j = await r.json().catch(function () { return {}; });
      if (j.ok && j.path) paths.push(j.path);
      else alert('上传失败：' + name + ' — ' + (j.error || r.status));
    }
    if (paths.length) {
      var t = $('#cin');
      var sep = t.value && !/\s$/.test(t.value) ? ' ' : '';
      t.value += sep + paths.join(' ') + ' ';
      autoGrowCin();
      t.focus();
    }
  } finally { lbl.textContent = '上传'; }
}
$('#cattach').onclick = function () { $('#cfile').click(); };
$('#cfile').onchange = function () {
  composerUpload(Array.prototype.slice.call(this.files || []));
  this.value = ''; // 允许连续选同一个文件
};
$('#cin').addEventListener('paste', function (e) {
  var fl = e.clipboardData && e.clipboardData.files;
  if (!fl || !fl.length) return;
  e.preventDefault(); // 有文件就不往输入框贴乱码
  composerUpload(Array.prototype.slice.call(fl));
});
$('#cin').addEventListener('dragover', function (e) { e.preventDefault(); });
$('#cin').addEventListener('drop', function (e) {
  var fl = e.dataTransfer && e.dataTransfer.files;
  if (!fl || !fl.length) return;
  e.preventDefault();
  composerUpload(Array.prototype.slice.call(fl));
});
document.querySelectorAll('#composer .ckey[data-k]').forEach(function (b) {
  b.onclick = function () { sendTmux({ keys: [b.dataset.k] }); };
});
$('#ckill').onclick = async function () { // 会话头部直接关掉对应的 tmux 窗格，不用切去终端页
  var pn = (TMUX.panes || []).filter(function (x) { return x.id === COMP.target; })[0];
  if (!pn) return;
  var sure = paneIsSession(pn, current) ? '（已确认是本会话）' : '（⚠ 按目录猜的，未确认是本会话）';
  if (!confirm('关闭 tmux 窗格 ' + paneLabel(pn) + ' · ' + pn.cmd + ' · ' + pn.cwd + sure +
      '？\n\n其中运行的进程会被终止。')) return;
  var b = $('#ckill'); b.disabled = true;
  try {
    var r = await fetch('api/tmux/kill', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ t: pn.id })
    });
    var j = await r.json().catch(function () { return {}; });
    if (!j.ok) { alert('关闭失败：' + (j.error || r.status)); return; }
    TMUX.panes = (TMUX.panes || []).filter(function (x) { return x.id !== pn.id; });
    hideComposer();
  } finally { b.disabled = false; }
};
$('#cterm').onclick = function () { // 从会话控制条跳到裸终端画面
  var pn = (TMUX.panes || []).filter(function (x) { return x.id === COMP.target; })[0];
  if (pn) openPane(pn);
};
if ($('#cleanBtn')) $('#cleanBtn').onclick = function () { setCleanMode(!cleanMode); };
$('#more').onclick = function () { // 手机上展开/收起 收藏·分享·导出·删除
  var on = $('#top').classList.toggle('open');
  $('#more').classList.toggle('on', on);
};
document.addEventListener('click', function () { // 点空白处收起导出菜单
  var w = $('#exp') && $('#exp').parentNode; if (w) w.classList.remove('open');
});
$('#menuBtn').onclick = function () { document.body.classList.toggle('nav-open'); };
$('#scrim').onclick = function () { document.body.classList.remove('nav-open'); };
$('#loginBtn').onclick = doLogin;
$('#pw').addEventListener('keydown', function (e) { if (e.key === 'Enter') doLogin(); });
$('#lu').addEventListener('keydown', function (e) { if (e.key === 'Enter') $('#pw').focus(); });
$('#logout').onclick = async function () { await fetch('api/logout'); showLogin(); };

initTheme();
syncCleanUI();
(async function () {
  var me = await (await fetch('api/me')).json();
  applyMe(me);
  if (me.authed) showApp();
  else if (SHARE) showShareView();
  else showLogin();
})();
