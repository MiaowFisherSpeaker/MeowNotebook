// MeowNotebook 前端:会话列表、问答渲染(Markdown + KaTeX)、进行中会话自动刷新
const $ = (s, el = document) => el.querySelector(s);
const state = {
  sessions: [], sid: null, data: null, version: null, jump: null, stars: [], starKeys: new Set(), excluded: new Set(),
  tab: localGet('tab', 'note'), eco: localGet('eco', '1') === '1', collapsed: new Set(JSON.parse(localGet('collapsed', '[]'))),
};

// 节能模式(默认开):光标不闪、后台标签页断开终端数据流、降低刷新频率。看不出区别的优化不受它控制,始终开着
const eco = () => state.eco;
function localGet(k, d) { try { return localStorage.getItem('ccnb.' + k) ?? d; } catch { return d; } }
function localSet(k, v) { try { localStorage.setItem('ccnb.' + k, v); } catch {} }
function esc(s) { return (s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function toast(msg, ms = 1400) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.timer); toast.timer = setTimeout(() => t.classList.remove('show'), ms);
}
// 请求带超时:网络差时请求可能挂很久,定时刷新会一个个叠起来;连续失败时右下角提示网络不稳定。
// 超时按"多久没收到新数据"算,不按总时长:慢网络下大的回复还在一点点到,中断了又得从头传,就永远传不完
const net = { fails: 0 };
async function api(url, opts = {}, ms = 15000) {
  const ctl = new AbortController();
  let timer = setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetch(url, { ...opts, signal: ctl.signal });
    let text = '';
    if (res.body?.getReader) {
      const rd = res.body.getReader(), dec = new TextDecoder();
      for (;;) {
        const { done, value } = await rd.read();
        if (done) break;
        clearTimeout(timer); timer = setTimeout(() => ctl.abort(), ms);
        text += dec.decode(value, { stream: true });
      }
      text += dec.decode();
    } else text = await res.text();
    const r = JSON.parse(text);
    netState(true);
    return r;
  } catch (e) {
    if (e.name !== 'SyntaxError') netState(false);
    throw e;
  } finally { clearTimeout(timer); }
}
function netState(ok) {
  net.fails = ok ? 0 : net.fails + 1;
  $('#net').hidden = net.fails < 2;
}
const post = (url, body) => api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body || {}) }, 60000);

function fmtTime(ts) {
  if (!ts) return '';
  const d = typeof ts === 'number' ? new Date(ts * 1000) : new Date(ts);
  if (isNaN(d)) return '';
  const p = n => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ---------- Markdown + 公式 ----------
marked.setOptions({ gfm: true, breaks: true });

// 行内 $…$:结尾的 $ 后面紧跟字母时(如 `$\alpha\cdot$KL`),只有内容明显是 TeX(含 \命令 或 ^)才算公式,
// 免得把 `$HOME/$USER`、`--env $e > out_$e.log` 这类 shell 变量当成公式;后面紧跟数字的一律不算(`$5 和 $10`)
const MATH_RE = [
  [/\$\$([\s\S]+?)\$\$/g, true],
  [/\\\[([\s\S]+?)\\\]/g, true],
  [/\\\(([\s\S]+?)\\\)/g, false],
  [/(?<![\\$\w])\$(?!\s)([^$\n]+?)(?<!\s)\$(?![\d$])/g, false, (tex, next) => !/\w/.test(next) || /\\[a-zA-Z]|\^/.test(tex)],
];
// 不在 \begin{…} 环境里的裸 & 是笔误(如 `$^{[Ma&Wu]}$`),KaTeX 会当成列分隔符报错 → 按字面的 & 显示
// KaTeX 没有的命令(\dddot、\ddddot:三阶 / 四阶导数),用宏补上,点的大小和 \ddot 一样。
// 每次传一个副本:公式里的 \gdef 会改写这个对象,不能让一处的定义漏到别处
const dots = n => `{\\overset{\\raisebox{-0.1em}{$\\smash{${Array(n).fill('.').join('\\kern-0.04em')}}$}}{#1}}`;
const TEX_MACROS = { '\\dddot': dots(3), '\\ddddot': dots(4) };
const fixTex = tex => /\\begin\{/.test(tex) ? tex : tex.replace(/(?<!\\)&/g, '\\&');

const decodeURIMaybe = t => { try { return decodeURIComponent(t); } catch { return t; } };
let mdCwd = '';  // 解析 Markdown 中相对路径图片用的目录(当前会话的 cwd)
function localImgs(html) {
  return html.replace(/<img([^>]*?) src="([^"]+)"/g, (m, pre, src) => {
    if (/^(https?:|data:|blob:|\/api\/)/.test(src)) return m;
    const path = decodeURIMaybe(unesc(src));  // marked 会把空格、中文转成 %XX,这里还原,免得编码两次
    return `<img${pre} loading="lazy" src="/api/file?path=${encodeURIComponent(path)}&cwd=${encodeURIComponent(mdCwd)}"`;
  });
}

function imgGrid(sid, ids) {
  return `<div class="imgs">${ids.map(k => `<a href="#/i/${sid}/${k}" title="点击查看大图"><img loading="lazy" src="/api/image/${sid}/${k}" alt="图片 ${k + 1}"></a>`).join('')}</div>`;
}

const unesc = t => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

// 代码块语法高亮(hljs 输出已转义,可安全插入)
function highlightCode(html) {
  if (!window.hljs) return html;
  return html.replace(/<pre><code(?: class="language-([\w+#-]+)")?>([\s\S]*?)<\/code><\/pre>/g, (m, lang, body) => {
    const code = unesc(body);
    if (code.length > 50000) return m;
    try {
      const r = lang && hljs.getLanguage(lang) ? hljs.highlight(code, { language: lang, ignoreIllegals: true })
        : code.length < 4000 ? hljs.highlightAuto(code) : null;
      return r ? `<pre><code class="hljs${lang ? ' language-' + lang : ''}">${r.value}</code></pre>` : m;
    } catch { return m; }
  });
}

// 代码块右上角的复制按钮(按钮文字由 CSS 画,选中正文复制时不会带上"复制"二字)
function codeBoxes(html) {
  return html.replace(/<pre><code([^>]*)>([\s\S]*?)<\/code><\/pre>/g, (m, attrs, body) => {
    const lang = attrs.match(/language-([\w+#-]+)/)?.[1];
    return `<div class="code-box"><button class="copy-code" type="button"${lang ? ` data-lang="${lang}"` : ''} title="复制代码" aria-label="复制代码"></button>${m}</div>`;
  });
}

// 行内代码里像文件路径的(如 `00_索引.md:429`、`~/projects/x/a.py`)变成可点击,打开只读预览
const FILE_EXT = /\.(md|markdown|txt|py|js|mjs|ts|tsx|jsx|json|jsonl|sh|bash|css|html|yaml|yml|toml|ini|conf|tex|bib|csv|tsv|xlsx|ipynb|pdf|png|jpe?g|gif|webp|svg|c|h|cpp|go|rs|java|rb|lua|sql|log|cfg)$/i;
function pathHref(raw) {
  let t = raw.trim(), line = null;
  if (/^file:\/\//i.test(t)) return localLink(t);
  if (/^https?:\/\/\S+$/i.test(t)) return webHref(t);
  const lm = t.match(/^(.*?):(\d+)(?:-\d+)?$/);
  if (lm) { t = lm[1]; line = lm[2]; }
  if (!t || /\s/.test(t) || t.length > 300 || /^[a-z]+:\/\//i.test(t)) return null;
  const hasSlash = t.includes('/');
  if (!(FILE_EXT.test(t) || (hasSlash && /^(~|\.{1,2})?\//.test(t) && !t.endsWith('/')))) return null;
  if (!hasSlash && !FILE_EXT.test(t)) return null;
  return fileHref(t, line);
}
function fileHref(t, line, cwd = mdCwd) {
  const abs = /^[\/~]/.test(t) ? t : (cwd ? cwd.replace(/\/$/, '') + '/' : '') + t.replace(/^\.\//, '');
  return '#/f/' + encodeURIComponent(abs) + (line ? '@' + line : '');
}
// Markdown 链接 [名字](路径) 指向本机文件时(Codex 习惯这样给文件:</home/x/我的 报告.pdf>、/x/a.py:12、a.md#L10、file:///…),
// 同样打开只读预览;不处理的话浏览器会当成本站网址,跳到一个没有样式的首页
function localLink(raw, cwd = mdCwd) {
  let t = raw.trim(), line = null;
  if (!t || /^([#?]|\/\/|\/api\/|www\.)/i.test(t)) return null;
  if (/^file:\/\//i.test(t)) {
    const m = t.match(/^file:\/\/(?:localhost)?(\/.*)$/i);
    if (!m) return null;
    t = m[1];
  }
  else if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^[^\/:]*\.\w+:\d+(?:[-:]\d+)?$/.test(t)) return null;  // http:、mailto: 等;a.py:12 不是协议
  const hm = t.match(/#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i);
  if (hm) { t = t.slice(0, hm.index); line = hm[1]; }
  else t = t.replace(/#[^\/.]*$/, '');  // 文档里的小节锚点
  const lm = !line && t.match(/^(.*?):(\d+)(?:[-:]\d+)?$/);
  if (lm) { t = lm[1]; line = lm[2]; }
  t = decodeURIMaybe(t);
  return t ? fileHref(t, line, cwd) : null;
}
function webHref(raw) {
  try {
    const url = new URL(raw);
    return /^https?:$/.test(url.protocol) ? url.href : null;
  } catch { return null; }
}
DOMPurify.addHook('beforeSanitizeAttributes', n => {  // 在清洗之前换掉:file:// 会被清洗掉
  if (n.nodeName !== 'A' || !n.hasAttribute('href')) return;
  const raw = n.getAttribute('href'), href = localLink(raw);
  if (!href) return;
  n.setAttribute('href', href);
  n.setAttribute('data-href', raw);  // 复制为 Markdown 时还原
  n.classList.add('fpath');
  if (!n.title) n.title = '打开只读预览';
});
function linkPaths(html) {
  return html.replace(/<a\b[\s\S]*?<\/a>|(?<!<pre>)<code>([^<]{2,300})<\/code>/g, (m, body) => {
    if (body === undefined) return m;  // 已经在链接里的不再套一层
    const href = pathHref(unesc(body));
    if (!href) return m;
    const preview = href.startsWith('#/f/') ? ' class="fpath" title="打开只读预览"' : '';
    return `<a href="${esc(href)}"${preview}><code>${body}</code></a>`;
  });
}

// 渲染结果按(目录, 原文)缓存:切换整理版 / 原始问答、勾选"过程文字"、增量刷新时不必重新解析 Markdown、排版公式
const mdCache = { map: new Map(), size: 0 };
function renderMD(src) {
  if (!src) return '';
  const key = mdCwd + '\0' + src;
  let html = mdCache.map.get(key);
  if (html !== undefined) return html;
  html = mdToHTML(src);
  if (mdCache.size > 40e6) { mdCache.map.clear(); mdCache.size = 0; }
  mdCache.map.set(key, html);
  mdCache.size += key.length + html.length;
  return html;
}

function mdToHTML(src) {
  const code = [], math = [];
  // 1. 先把代码保护起来,避免其中的 $ 被当成公式
  //    行内代码可以用多个反引号包住(``含 ` 的代码``)
  let s = src.replace(/(^|\n)(```|~~~)[^\n]*\n[\s\S]*?\n\2(?=\n|$)/g, m => `\x01C${code.push(m) - 1}\x01`)
             .replace(/(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g, m => `\x01C${code.push(m) - 1}\x01`);
  // 2. 抽出公式
  for (const [re, display, ok] of MATH_RE) {
    s = s.replace(re, (m, tex, off, str) => ok && !ok(tex, str[off + m.length] || '') ? m
      : `MATHPH${math.push({ tex: fixTex(tex), display }) - 1}XQ`);
  }
  // 2.5 加粗:CommonMark 规定结尾 ** 前是标点、后面紧跟文字时不算加粗,
  //     中文里"**原因：**后文"非常常见,所以先自己转成 <strong>
  s = s.replace(/\*\*(?=\S)([^*\n]+?)(?<=\S)\*\*/g, '<strong>$1</strong>');
  // 3. 还原代码,交给 marked
  s = s.replace(/\x01C(\d+)\x01/g, (_, i) => code[i]);
  let html = codeBoxes(highlightCode(linkPaths(localImgs(DOMPurify.sanitize(marked.parse(s))))));
  // 4. 把占位符换成 KaTeX
  html = html.replace(/MATHPH(\d+)XQ/g, (_, i) => {
    const { tex, display } = math[i];
    try { return katex.renderToString(tex.trim(), { displayMode: display, throwOnError: false, strict: 'ignore', macros: { ...TEX_MACROS } }); }
    catch { return `<span class="math-err">${esc(tex)}</span>`; }
  });
  // 5. 结构化引用块（> [引用 ...]）渲染为清晰引用卡片
  html = html.replace(/<blockquote>\s*<p>\[引用 ([^\]<]+)\](?:<br\s*\/?>\s*|\s*<\/p>\s*<p>)?/g,
    (_, tag) => `<blockquote class="quote-ref"><span class="quote-ref-tag">❝ ${tag}</span><p>`);
  return html;
}

// ---------- 复制为 Markdown ----------
// 正文里选中后右键:复制为 Markdown(表格、公式 $…$、代码块、列表、加粗等都还原成源码,
// 粘到 Markdown 编辑器里能直接渲染)/ 纯文本 / 富文本。Ctrl+C 保持浏览器默认行为。
const MD_SKIP = 'button, summary, script, style, .lab, .pending, .katex-mathml';
const mdBlock = s => s.trim() ? `\n\n${s.trim()}\n\n` : '';
const mdKids = (el, ctx) => [...el.childNodes].map(n => toMD(n, ctx)).join('');
const mdTex = k => k.querySelector('annotation[encoding="application/x-tex"]')?.textContent.trim() ?? k.textContent;
function mdWrap(inner, w) {
  const m = inner.match(/^(\s*)([\s\S]*?)(\s*)$/);
  return m[2] ? m[1] + w + m[2] + w + m[3] : inner;
}
function mdTable(t) {
  const trs = [...t.querySelectorAll('tr')];
  const rows = trs.map(tr => [...tr.children].map(c =>
    mdKids(c, { cell: true }).trim().replace(/\s*\n\s*/g, '<br>').replace(/(?<!\\)\|/g, '\\|')));
  if (!rows.length) return '';
  const w = Math.max(...rows.map(r => r.length));
  const align = [...Array(w)].map((_, i) => {
    const c = trs[0].children[i], a = c && (c.style.textAlign || c.getAttribute('align'));
    return a === 'center' ? ':---:' : a === 'right' ? '---:' : a === 'left' ? ':---' : '---';
  });
  const line = r => '| ' + [...Array(w)].map((_, i) => r[i] ?? '').join(' | ') + ' |';
  return mdBlock([line(rows[0]), '| ' + align.join(' | ') + ' |', ...rows.slice(1).map(line)].join('\n'));
}
function mdList(el, ctx) {
  let i = +(el.getAttribute('start') || 1);
  return mdBlock([...el.children].filter(li => li.tagName === 'LI').map(li => {
    const mark = el.tagName === 'OL' ? `${i++}. ` : '- ';
    return mark + mdKids(li, ctx).trim().replace(/\n{2,}/g, '\n').replace(/\n/g, '\n' + ' '.repeat(mark.length));
  }).join('\n'));
}
function toMD(n, ctx = {}) {
  if (n.nodeType === 3) return /^\s*\n\s*$/.test(n.nodeValue) ? '' : n.nodeValue.replace(/\s*\n\s*/g, ' ');
  if (n.nodeType === 11) return mdKids(n, ctx);
  if (n.nodeType !== 1 || n.matches(MD_SKIP)) return '';
  if (n.classList.contains('katex-display')) {
    const k = n.querySelector('.katex');
    return !k ? '' : ctx.cell ? `$$${mdTex(k)}$$` : mdBlock(`$$\n${mdTex(k)}\n$$`);
  }
  if (n.classList.contains('katex')) return `$${mdTex(n)}$`;
  const tag = n.tagName.toLowerCase(), kids = () => mdKids(n, ctx);
  switch (tag) {
    case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6':
      return mdBlock('#'.repeat(+tag[1]) + ' ' + kids().trim());
    case 'p': case 'div': case 'section': case 'article': case 'details': return mdBlock(kids());
    case 'pre': {
      const code = n.textContent.replace(/\n$/, '');
      const lang = n.querySelector('code')?.className.match(/language-([\w+#-]+)/)?.[1] || '';
      let f = '```'; while (code.includes(f)) f += '`';
      return mdBlock(`${f}${lang}\n${code}\n${f}`);
    }
    case 'code': { const t = n.textContent; return t.includes('`') ? '`` ' + t + ' ``' : '`' + t + '`'; }
    case 'strong': case 'b': return mdWrap(kids(), '**');
    case 'em': case 'i': return mdWrap(kids(), '*');
    case 'del': case 's': return mdWrap(kids(), '~~');
    case 'a': {
      const href = n.dataset.href || n.getAttribute('href') || '';
      return !href || href.startsWith('#') || n.querySelector('img') ? kids() : `[${kids()}](${href})`;
    }
    case 'img': {
      let src = n.getAttribute('src') || '';
      src = src.startsWith('/api/file?') ? new URLSearchParams(src.split('?')[1]).get('path') : new URL(src, location.href).href;
      return `![${n.getAttribute('alt') || ''}](${src})`;
    }
    case 'input': return n.type === 'checkbox' ? (n.checked ? '[x] ' : '[ ] ') : '';
    case 'br': return '\n';
    case 'hr': return mdBlock('---');
    case 'blockquote': return mdBlock(kids().trim().split('\n').map(l => l ? '> ' + l : '>').join('\n'));
    case 'ul': case 'ol': return mdList(n, ctx);
    case 'table': return mdTable(n);
    default: return kids();
  }
}
// 把指定选区克隆成 DOM(公式扩成整个、跨格选表格取整行并补表头)
function rangeToBox(range) {
  const elOf = n => n.nodeType === 1 ? n : n.parentElement;
  const r = range.cloneRange();
  const anc = elOf(r.commonAncestorContainer);
  const kx = n => { const k = elOf(n)?.closest('.katex'); return k?.closest('.katex-display') || k; };
  const ks = kx(r.startContainer), ke = kx(r.endContainer);
  if (ks) r.setStartBefore(ks);
  if (ke) r.setEndAfter(ke);
  const box = document.createElement('div');
  const tbl = anc?.closest('table');
  if (tbl && !anc.closest('td, th')) {
    const t = document.createElement('table');
    [...tbl.rows].filter((row, i) => i === 0 || r.intersectsNode(row)).forEach(row => t.appendChild(row.cloneNode(true)));
    box.appendChild(t);
  } else box.appendChild(r.cloneContents());
  return box;
}
function selectionBox(root = $('#article')) {
  const sel = getSelection();
  if (!sel.rangeCount || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  const elOf = n => n.nodeType === 1 ? n : n.parentElement;
  const anc = elOf(range.commonAncestorContainer);
  if (!root || !root.contains(anc)) return null;
  return rangeToBox(range);
}

// 右键菜单选好格式后借 execCommand('copy') 写剪贴板:非 https 访问时 navigator.clipboard 不可用,这条路都能用
let copyAs = null;
document.addEventListener('copy', e => {
  if (!copyAs) return;
  for (const [type, data] of Object.entries(copyAs)) e.clipboardData.setData(type, data);
  copyAs = null; e.preventDefault();
});
function writeCopyData(data) {
  copyAs = data;
  try { return document.execCommand('copy'); }
  finally { copyAs = null; }
}
function copyData(data, label) {
  const ok = writeCopyData(data);
  toast(ok ? '已复制为 ' + label : '复制失败');
  return ok;
}
document.addEventListener('click', e => {
  const b = e.target.closest('.copy-code');
  if (!b) return;
  e.preventDefault();
  const code = b.parentElement.querySelector('pre code')?.textContent.replace(/\n$/, '') ?? '';
  copyAs = { 'text/plain': code };
  const ok = document.execCommand('copy');
  copyAs = null;
  toast(ok ? `已复制代码(${code.split('\n').length} 行)` : '复制失败');
  if (ok) { b.classList.add('done'); clearTimeout(b.timer); b.timer = setTimeout(() => b.classList.remove('done'), 1500); }
});

const cmenu = document.createElement('div');
cmenu.id = 'cmenu'; cmenu.hidden = true;
document.body.appendChild(cmenu);
cmenu.addEventListener('mousedown', e => e.preventDefault());  // 点菜单时保住选区
cmenu.addEventListener('click', e => {
  const act = e.target.dataset?.as; if (!act) return;
  cmenu.hidden = true;
  if (act === 'quote-main') { const q = extractSelection(); if (q) { addMainQuote(q); getSelection()?.removeAllRanges(); } return; }
  if (act === 'quote-side') { const q = extractSelection(); if (q) { addSideQuote(q); getSelection()?.removeAllRanges(); } return; }
  if (act === 'side-new') { const q = extractSelection(); if (q) { openSideWithQuote(q); getSelection()?.removeAllRanges(); } return; }
  const root = $('#side-msgs')?.contains(getSelection()?.anchorNode) ? $('#side-msgs')
    : $('#change-diff')?.contains(getSelection()?.anchorNode) ? $('#change-diff') : $('#article');
  const box = selectionBox(root); if (!box) return;
  if (act === 'md') copyData({ 'text/plain': toMD(box).replace(/\n{3,}/g, '\n\n').trim() }, 'Markdown');
  else if (act === 'text') copyData({ 'text/plain': getSelection().toString() }, '纯文本');
  else copyData({ 'text/html': box.innerHTML, 'text/plain': getSelection().toString() }, '富文本');
});
document.addEventListener('contextmenu', e => {
  cmenu.hidden = true;
  const inArt = $('#article')?.contains(e.target), inSide = $('#side-msgs')?.contains(e.target), inDiff = $('#change-diff')?.contains(e.target);
  if (e.shiftKey || (!inArt && !inSide && !inDiff)) return;  // Shift+右键 = 浏览器原生菜单
  const q = extractSelection();
  if (!q) return;
  e.preventDefault();
  hideSelPop();
  const caps = quoteCapabilities(q);
  const items = [];
  if (caps.canMain) items.push('<button data-as="quote-main">❝ 引用到主对话</button>');
  if (caps.canSideNew) items.push('<button data-as="side-new">⑂ 侧栏讨论此段</button>');
  if (caps.canSideAdd) items.push('<button data-as="quote-side">❝ 引用到当前侧栏</button>');
  items.push('<button data-as="md">复制为 Markdown</button><button data-as="text">复制为纯文本</button><button data-as="html">复制为富文本</button>');
  cmenu.innerHTML = items.join('');
  cmenu.hidden = false;
  const { innerWidth: W, innerHeight: H } = window, r = cmenu.getBoundingClientRect();
  cmenu.style.left = Math.min(e.clientX, W - r.width - 4) + 'px';
  cmenu.style.top = Math.min(e.clientY, H - r.height - 4) + 'px';
});
document.addEventListener('mousedown', e => { if (!cmenu.contains(e.target)) cmenu.hidden = true; });
document.addEventListener('keydown', e => { if (e.key === 'Escape') { cmenu.hidden = true; hideSelPop(); } });
$('#main').addEventListener('scroll', () => { cmenu.hidden = true; hideSelPop(); });

// ---------- 用什么命令行打开项目 / 思考强度 ----------
// 全局一份,存在服务器上(data/cli.json),各个网页、桌面客户端共用;默认 Claude Code。
// 思考强度的选项跟着所选的命令行变(codex 的跟着它当前的模型),每个命令行各记各的。
const cli = { cur: 'claude', effort: {}, list: [] };
const cliInfo = id => cli.list.find(c => c.id === id);
const cliName = id => !id || id === 'claude' ? 'cc' : cliInfo(id)?.label || id;
// 每个命令行一个标签:会话数、有没有在运行 / 在等你选择;选中的那个决定侧栏列谁的会话、new 用谁打开
const sessCli = s => s.cli || 'claude';
function renderCli() {
  const box = $('#cli-tabs'), c = cliInfo(cli.cur);
  const list = cli.list.length ? cli.list : [{ id: 'claude', label: 'Claude Code', available: true }];
  const stat = id => {
    const ss = state.sessions.filter(x => sessCli(x) === id);
    const run = ss.filter(x => x.running), scr = run.map(x => tv.bySid.get(x.id)?.screen).filter(Boolean);
    return { n: ss.filter(x => x.questions || x.running).length, run: run.length, wait: scr.some(x => x.menu), busy: scr.some(x => x.busy) || run.some(x => x.busy) };
  };
  setHTML(box, list.map(x => {
    const st = stat(x.id), on = x.id === cli.cur;
    const dot = st.wait ? '<span class="ct-dot wait" title="有会话在等你选择"></span>' : st.busy ? '<span class="ct-dot busy" title="有会话正在回答"></span>'
      : st.run ? '<span class="ct-dot" title="有会话在运行"></span>' : '';
    return `<button class="ct${on ? ' on' : ''}" role="tab" aria-selected="${on}" data-cli="${esc(x.id)}"${x.available || on ? '' : ' disabled'} ` +
      `title="${esc(x.available ? `${x.label}:侧栏只列它的会话,new 也用它打开` : `${x.label} 未安装`)}">` +
      `<svg class="ct-i"><use href="#i-cli-${esc(x.id)}"/></svg><span class="ct-l">${esc(x.id === 'claude' ? 'Claude' : x.label)}</span>` +
      `${x.available ? `<span class="ct-n">${st.n}</span>` : '<span class="ct-n off">未装</span>'}${dot}</button>`;
  }).join(''));
  document.querySelectorAll('.proj-new:not([data-worktree], [data-dsh-web])').forEach(b => { b.title = `用 ${c?.label || 'Claude Code'} 在这个项目里新开会话`; });
}
function setCli(r) {
  if (!r || r.error) return false;
  cli.cur = r.cli; cli.effort = r.effort || {}; cli.list = r.clis || [];
  renderCli(); return true;
}
async function loadCli() { setCli(await api('/api/cli').catch(() => null)); }
async function saveCli(body) {
  const r = await post('/api/cli', body).catch(() => ({ error: '网络错误' }));
  if (!setCli(r)) { toast(r?.error || '没能保存', 2500); loadCli(); return; }
  renderSessions();
}
$('#cli-tabs').addEventListener('click', e => {
  const b = e.target.closest('.ct'); if (!b || b.disabled || b.dataset.cli === cli.cur) return;
  cli.cur = b.dataset.cli; renderCli(); renderSessions();  // 先切过去,再存到服务器
  saveCli({ cli: b.dataset.cli });
});
loadCli();

// ---------- 会话列表 ----------
// 同时发起的几次刷新(启动时、推送连上时、记录变化时…)共用一个请求
let sessionsReq = null;
const sessionExcluded = sid => !!sid && state.excluded.has(sid.split('_', 1)[0]);
function loadSessions() {
  return sessionsReq ||= fetchSessions().finally(() => { sessionsReq = null; });
}
async function fetchSessions() {
  const r = await api('/api/sessions').catch(() => null);
  if (!r) return;
  state.listLoaded = true;
  // 每 5~15 秒刷新一次,数据没变就不重建整个侧栏(几百个会话的 DOM)
  const key = JSON.stringify([r.sessions, r.terms, r.qq, r.excluded]);
  if (key === state.listKey) return;
  state.listKey = key;
  state.sessions = r.sessions;
  state.excluded = new Set(r.excluded || []);
  if (tabset.list.some(t => sessionExcluded(t.id))) {
    tabset.list = tabset.list.filter(t => !sessionExcluded(t.id));
    for (const id of tabset.cache.keys()) if (sessionExcluded(id)) tabset.cache.delete(id);
    saveTabs();
  }
  if (sessionExcluded(state.sid)) location.replace('#');
  renderQQ(r.qq || {});
  onTerms(r.terms);
  renderSessions();
  renderTabbar();
  if (state.data) { renderSendNote(); syncForks(); }
}
// 正开着的主线又分出了支线、支线有了新进展:标题栏的列表和正文里的卡片跟着更新
function syncForks() {
  const d = state.data, fs = state.sessions.find(s => s.id === d.meta.id)?.forks;
  if (!fs || $('#view').matches('.stars, .file') || JSON.stringify(fs) === JSON.stringify(d.forks || [])) return;
  const hit = () => d.turns.filter(t => forksIn(t).length).map(t => t.n), redraw = new Set(hit());
  d.forks = fs;
  hit().forEach(n => redraw.add(n));
  patchSession(redraw, d.turns.length);
}
// 支线按最近更新排;侧栏里每个主线下最多列 5 条(正在看的那条总在)
const forksByTime = fs => [...fs].sort((a, b) => (b.updated || '').localeCompare(a.updated || ''));
const forkMeta = f => `${f.active ? '<span class="dot live" title="还在跑"></span>' : ''}${fmtTime(f.updated)} · ${f.questions} 问`;
function forkRows(s) {
  const all = forksByTime(s.forks || []), show = all.filter((f, i) => i < 5 || f.id === state.sid);
  return show.map(f => `<a class="sess fork${f.id === state.sid ? ' on' : ''}" href="#/s/${esc(f.id)}" title="${esc(f.title)}">
        <div class="t"><span class="fk">⑂</span> ${esc(f.title)}</div><div class="m">${forkMeta(f)}</div></a>`).join('') +
    (all.length > show.length ? `<a class="sess fork more" href="#/s/${s.id}">还有 ${all.length - show.length} 条,在主线标题栏的支线列表里</a>` : '');
}
function forkMenu(forks) {
  const live = forks.filter(f => f.active).length;
  return `<details class="fork-menu"><summary title="支线列表">⑂ ${forks.length} 条支线${live ? ` · ${live} 条在跑` : ''}</summary><div class="pop">` +
    forksByTime(forks).map(f => `<a href="#/s/${esc(f.id)}"><span class="t">${esc(f.title)}</span><span class="m">${forkMeta(f)}</span></a>`).join('') + '</div></details>';
}
document.addEventListener('click', e => {  // 点别处、点了其中一条:收起支线列表
  document.querySelectorAll('.fork-menu[open]').forEach(d => { if (!d.contains(e.target) || e.target.closest('.pop a')) d.open = false; });
});

const projectButtons = label => `<button class="proj-new" title="用 ${esc(label)} 在这个项目里新开会话">new</button>` +
  '<button class="proj-new" data-worktree title="在独立 Git 工作树中新开会话">工作树</button>';

function renderSessions() {
  if (!state.listLoaded) return;  // 列表还没取到:先空着,别显示"没有匹配的会话"
  const kw = $('#search').value.trim().toLowerCase();
  if (kw && searchMode() !== 'title') return renderSearch();
  renderSrcFilter();
  renderCli();
  const groups = new Map(), allCwds = new Set();
  for (const s of state.sessions) {
    const cwd = s.project_cwd || s.cwd;
    if (cwd?.startsWith('/')) allCwds.add(cwd);
    if (sessCli(s) !== cli.cur) continue;  // 每个命令行的会话分开列,不混在一起
    if (state.src !== 'all' && (s.via?.platform || 'local') !== state.src) continue;
    if (kw && !`${s.title} ${s.first_q} ${s.cwd} ${cwd} ${s.id} ${s.via?.label || ''} ${(s.forks || []).map(f => f.title).join(' ')}`.toLowerCase().includes(kw)) continue;
    if (!groups.has(cwd)) groups.set(cwd, []);
    groups.get(cwd).push(s);
  }
  const home = '/home/';
  const label = cliInfo(cli.cur)?.label || 'Claude Code';
  const html = [...groups].map(([cwd, list]) => {
    const name = cwd.startsWith(home) ? '~/' + cwd.split('/').slice(3).join('/') : cwd;
    const cut = name.lastIndexOf('/') + 1;
    const col = state.collapsed.has(cwd) && !kw ? ' collapsed' : '';
    const live = list.some(x => x.running) ? '<span class="dot live" title="有运行中的会话"></span>' : '';
    return `<div class="proj${col}" data-cwd="${esc(cwd)}" title="${esc(cwd)}"><span class="caret"></span>` +
      `<span class="pn"><span class="pp">${esc(name.slice(0, cut))}</span>${esc(name.slice(cut) || name)}</span>` +
      (cwd.startsWith('/') ? projectButtons(label) : '') +
      `${live}<span class="cnt">${list.length}</span></div><div class="proj-list">` +
      list.map(s => `<a class="sess${s.id === state.sid ? ' on' : ''}" href="#/s/${s.id}">
        <div class="t">${esc(s.title)}</div>
        <div class="m">${s.running || s.waiting ? statusBadge(s) : ''}${s.archived ? '<span class="badge">Web 已归档</span>' : ''}${s.via ? `<span class="badge via" title="在 ${esc(s.via.label)} 里开的会话">${esc(s.via.label)}</span>` : ''}${s.active ? '<span class="dot live" title="记录正在更新"></span>' : ''}${fmtTime(s.mtime)} · ${s.questions} 问
        ${s.project_cwd ? `<span class="badge" title="${esc(s.cwd)}">工作树</span>` : ''}${s.noted ? '<span class="badge">整理版</span>' : ''}${s.side_count ? `<span class="side-cnt" title="${s.side_count} 条侧栏讨论">⑂ ${s.side_count}</span>` : ''}</div></a>${forkRows(s)}`).join('') + '</div>';
  }).join('');
  // 别的项目(只有其他命令行的会话):收在底下,也能用当前命令行新开
  const others = kw ? [] : [...allCwds].filter(c => !groups.has(c)).sort();
  const other = others.length ? `<div class="proj-other-h">其他项目 · 用 ${esc(label)} 新开</div>` + others.map(cwd => {
    const name = cwd.startsWith('/home/') ? '~/' + cwd.split('/').slice(3).join('/') : cwd, cut = name.lastIndexOf('/') + 1;
    return `<div class="proj other" data-cwd="${esc(cwd)}" title="${esc(cwd)}"><span class="pn"><span class="pp">${esc(name.slice(0, cut))}</span>` +
      `${esc(name.slice(cut) || name)}</span>${projectButtons(label)}</div>`;
  }).join('') : '';
  const empty = kw ? '<div class="hint">没有匹配的会话</div>' : `<div class="hint sm">还没有 ${esc(label)} 的会话。<br>在下面的项目上点 new 开一个。</div>`;
  const start = cli.cur === 'dsh' && !kw && cliInfo('dsh')?.available
    ? '<div class="proj other"><button class="proj-new" data-dsh-new>从目录新建 DSH 会话</button><button class="proj-new" data-dsh-web>打开 DSH Web</button></div>' : '';
  $('#sessions').innerHTML = start + (html || empty) + other;
}
// 运行中的会话:看它的终端画面,标出在回答 / 在等你选择 / 空闲(多个会话同时跑时一眼看出该去哪个)
function statusBadge(s) {
  if (s.waiting) return '<span class="badge wait">等待确认</span>';
  const scr = tv.bySid.get(s.id)?.screen;
  if (scr?.menu) return '<span class="badge wait" title="弹着菜单或在问你问题">等你选择</span>';
  if (scr?.busy || s.busy) return '<span class="badge busy">回答中</span>';
  return '<span class="badge run">运行中</span>';
}

// 来源筛选:有在 QQ 里开的会话时才显示
state.src = localGet('src', 'all');
function renderSrcFilter() {
  const plats = new Map(state.sessions.filter(s => s.via).map(s => [s.via.platform, s.via.label]));
  const box = $('#src-filter');
  box.hidden = !plats.size;
  if (!plats.size) { state.src = 'all'; return; }
  if (state.src !== 'all' && state.src !== 'local' && !plats.has(state.src)) state.src = 'all';
  box.innerHTML = [['all', '全部'], ['local', '本机'], ...plats].map(([k, l]) =>
    `<button data-src="${esc(k)}" class="${k === state.src ? 'on' : ''}">${esc(l)}</button>`).join('');
}
$('#src-filter').addEventListener('click', e => {
  const b = e.target.closest('[data-src]'); if (!b) return;
  state.src = b.dataset.src; localSet('src', state.src); renderSessions();
});

$('#sessions').addEventListener('click', async e => {
  if (e.target.closest('[data-dsh-web]')) return openDshWeb();
  const nb = e.target.closest('.proj-new');
  if (nb) {  // 在这个项目目录新开一个 cc,打开它的会话页,底部就是它的输入框
    e.stopPropagation();
    const cwd = nb.hasAttribute('data-dsh-new') ? prompt('输入 DSH 会话的项目绝对路径', state.data?.meta.cwd || '')?.trim()
      : nb.closest('.proj').dataset.cwd;
    if (!cwd) return;
    const worktree = nb.hasAttribute('data-worktree') ? prompt('从哪个 Git 提交开工作树？可填分支、标签或提交号。工作树从该提交开始。', 'HEAD') : undefined;
    if (worktree === null) return;
    nb.disabled = true;
    const r = await post('/api/terms/new', { cwd, cli: cli.cur, worktree }).catch(() => ({ error: '网络错误' }));
    nb.disabled = false;
    if (r.error) return toast(r.error);
    if (r.warning) toast(r.warning, 3500);
    else if (r.worktree) toast(`已新建工作树 ${r.worktree.branch}`, 3000);
    await loadTerms();
    if (r.sid) { location.hash = '#/s/' + r.sid; if (narrow.matches) showSide(false); }
    if (r.cli === 'codex' && !narrow.matches && !panelShown('terminal')) showPanel('terminal');
    loadSessions();
    return;
  }
  const p = e.target.closest('.proj');
  if (!p) return;
  const cwd = p.dataset.cwd;
  state.collapsed.has(cwd) ? state.collapsed.delete(cwd) : state.collapsed.add(cwd);
  localSet('collapsed', JSON.stringify([...state.collapsed]));
  renderSessions();
});
// ---------- 搜索:标题(本地过滤,最轻)/ 提问 / 全文(服务器搜索会话正文)----------
const PH = { title: '搜索标题 / 首问 / 目录…', q: '搜索所有提问,空格分隔多个词…', all: '搜索提问 + 回答 + 整理版…' };
const sr = { kw: '', mode: '', data: null, timer: null, seq: 0 };
const searchMode = () => $('#search-mode').value;
const searchWords = () => searchMode() === 'title' ? [] : $('#search').value.trim().toLowerCase().split(/\s+/).filter(Boolean);

function markSnip(text, words) {
  let h = esc(text);
  for (const w of words) h = h.replace(new RegExp(esc(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), m => `\x02${m}\x03`);
  return h.replace(/\x02/g, '<mark>').replace(/\x03/g, '</mark>');
}

function renderSearch() {
  const kw = $('#search').value.trim(), mode = searchMode();
  if (sr.kw !== kw || sr.mode !== mode) {  // 关键词变了才请求;定时刷新列表时沿用结果
    sr.kw = kw; sr.mode = mode; sr.data = null;
    const seq = ++sr.seq;
    fetch(`/api/search?scope=${mode}&q=${encodeURIComponent(kw)}`).then(r => r.json()).then(r => {
      if (seq === sr.seq) { sr.data = r; renderSessions(); }
    }).catch(() => {});
  }
  if (!sr.data) { $('#sessions').innerHTML = '<div class="sr-sum">搜索中…</div>'; return; }
  const words = searchWords(), d = sr.data;
  const cliOf = new Map(state.sessions.map(x => [x.id, sessCli(x)]));
  const res = (d.results || []).filter(x => (cliOf.get(x.id) || 'claude') === cli.cur);  // 只看当前命令行的会话
  $('#sessions').innerHTML = !res.length ? `<div class="hint">${esc(cliInfo(cli.cur)?.label || 'Claude Code')} 的会话里没有匹配的问答</div>`
    : `<div class="sr-sum">${res.length} 个会话有命中${d.sessions > d.results.length ? `(只搜了最相关的 ${d.results.length} 个会话)` : ''}</div>` +
      res.map(s => `<a class="sess${s.id === state.sid ? ' on' : ''}" href="#/s/${s.id}" title="${esc(s.cwd)}">
        <div class="t">${esc(s.title)}</div><div class="m">${fmtTime(s.mtime)} · ${s.count} 处命中</div></a>` +
        s.hits.map(h => `<a class="sr-hit" href="#/s/${s.id}${h.n ? '/' + h.n : ''}"><b>${h.n ? '#' + h.n + ' ' : ''}${h.where}</b>${markSnip(h.snip, words)}</a>`).join('') +
        (s.count > s.hits.length ? `<div class="sr-more">还有 ${s.count - s.hits.length} 处,打开会话后可用浏览器查找</div>` : '')).join('');
}

// 在正文里高亮搜索词,并展开包含命中的"过程文字"
function markArticle(root = $('#article')) {
  const words = searchWords();
  if (!words.length) return;
  const re = new RegExp(words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi');
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: n => n.parentElement.closest('.katex, script, style, mark') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  const nodes = [];
  while (walk.nextNode()) if (re.test(walk.currentNode.data)) nodes.push(walk.currentNode);
  for (const n of nodes) {
    const frag = document.createDocumentFragment();
    let last = 0;
    n.data.replace(re, (m, i) => {
      frag.append(n.data.slice(last, i), Object.assign(document.createElement('mark'), { textContent: m }));
      last = i + m.length;
    });
    frag.append(n.data.slice(last));
    n.replaceWith(frag);
  }
  root.querySelectorAll('details.proc').forEach(d => { if (d.querySelector('mark')) d.open = true; });
}

$('#search').addEventListener('input', () => {
  clearTimeout(sr.timer);
  if (searchMode() === 'title') return renderSessions();
  sr.timer = setTimeout(renderSessions, 300);
});
$('#search-mode').addEventListener('change', () => {
  localSet('search-mode', searchMode());
  $('#search').placeholder = PH[searchMode()];
  renderSessions();
  if (state.data) renderSession();
});
$('#search-mode').value = localGet('search-mode', 'title');
$('#search').placeholder = PH[searchMode()];

// ---------- 顶部标签栏 ----------
// 打开过的会话排在顶部,像浏览器标签一样切换。切走时把正文 DOM(已排好的 Markdown / 公式 / 展开状态)
// 连同数据、滚动位置原样收起来,切回来直接放回去,再按版本号取增量;没打开过的不渲染。
// 只缓存最近 CACHE_MAX 个的 DOM,更早的标签切回去时照常重新加载。
const TAB_MAX = 20, CACHE_MAX = 6;
const tabset = { list: [], cache: new Map(), drag: null };
try { tabset.list = JSON.parse(localGet('tabs', '[]')).filter(t => t?.id); } catch {}
const saveTabs = () => localSet('tabs', JSON.stringify(tabset.list.map(({ id, title, used }) => ({ id, title, used }))));
const tabIdx = id => tabset.list.findIndex(t => t.id === id);
// 文件也能成为标签(从回答里的链接、文件面板打开的 md / 图片 / 代码…):id 是 "f:" + 路径。会话 id 不含冒号,不会撞
const FILE_TAB = 'f:';
const isAgyPending = sid => /^agy-[\da-f]{12}$/.test(sid || '');
const isFileTab = id => id.startsWith(FILE_TAB);
const tabHref = id => isFileTab(id) ? '#/f/' + encodeURIComponent(id.slice(FILE_TAB.length)) : '#/s/' + id;
const baseName = p => p.replace(/\/+$/, '').split('/').pop() || p;
// 当前显示的是哪个标签
function curTab() {
  const f = location.hash.match(/^#\/f\/([^@]*)/);
  if (f) { try { return FILE_TAB + decodeURIComponent(f[1]); } catch { return null; } }
  return state.sid;
}

function openTab(sid) {
  let t = tabset.list[tabIdx(sid)];
  if (!t) {
    tabset.list.push(t = { id: sid, title: isFileTab(sid) ? baseName(sid.slice(FILE_TAB.length))
      : state.sessions.find(s => s.id === sid)?.title || sid.slice(0, 8) });
    while (tabset.list.length > TAB_MAX) {  // 太多了:关掉最久没看的那个
      const old = tabset.list.filter(x => x.id !== sid).sort((a, b) => (a.used || 0) - (b.used || 0))[0];
      tabset.list.splice(tabIdx(old.id), 1); tabset.cache.delete(old.id);
    }
  }
  t.used = Date.now();
  saveTabs();
  renderTabbar();
}
function closeTab(id) {
  const i = tabIdx(id);
  if (i < 0) return;
  tabset.list.splice(i, 1); tabset.cache.delete(id); saveTabs();
  if (id === curTab()) {  // 关掉的是当前标签:去右边那个,没有就左边那个
    let n = tabset.list[i] || tabset.list[i - 1];
    // 文件、支线是从别处点开的临时页:回到打开它之前看的那个标签
    if (isFileTab(id) || id.includes('_')) n = tabset.list.reduce((a, t) => (t.used || 0) > (a?.used || 0) ? t : a, null) || n;
    location.hash = n ? tabHref(n.id) : '#';
  }
  renderTabbar();
}
// 同一个标签换了会话(cc 换了新 id / 底部终端里 /clear)
function renameTab(from, to) {
  if (isAgyPending(from) && from !== to) {
    fileTransfers.rename(from, to);
    if (cm.sending === from) cm.sending = to;
    if (cm.sid === from && cmSaveT) cmSaveDraft(true);
    const draft = localGet(draftKey(from), '');
    if (draft && !localGet(draftKey(to), '')) {
      localSet(draftKey(to), draft);
      localSet(draftKey(from), '');
    }
  }
  const i = tabIdx(from);
  if (i < 0 || from === to) return;
  tabset.cache.delete(from);
  if (tabIdx(to) >= 0) tabset.list.splice(i, 1); else tabset.list[i].id = to;
  saveTabs();
}
function renderTabbar() {
  if (tabset.drag) return;  // 正在拖:松手后会重画
  const bar = $('#tabbar'), info = new Map(state.sessions.map(s => [s.id, s])), cur = curTab();
  let dirty = false;
  bar.hidden = !tabset.list.length;
  setHTML(bar, tabset.list.map(t => {
    const file = isFileTab(t.id), s = file ? null : info.get(t.id);
    if (s?.title && s.title !== t.title) { t.title = s.title; dirty = true; }
    return `<a class="tb${file ? ' file' : ''}${t.id === cur ? ' on' : ''}" href="${esc(tabHref(t.id))}" data-sid="${esc(t.id)}" draggable="false" ` +
      `title="${esc(file ? t.id.slice(FILE_TAB.length) : t.title)}">` +
      `${file ? `<span class="ic">${fileIcon({ name: t.title })}</span>` : s?.running || s?.active ? '<span class="dot live"></span>' : ''}<span class="tt">${esc(t.title)}</span>` +
      `<button class="tx" data-close="${esc(t.id)}" title="关闭标签(也可以中键点标签)">×</button></a>`;
  }).join(''));
  if (dirty) saveTabs();
  const on = bar.querySelector('.tb.on');  // 当前标签滚进可见范围(不用 scrollIntoView,免得带着页面一起滚)
  if (on) {
    const l = on.offsetLeft, r = l + on.offsetWidth;
    if (l < bar.scrollLeft) bar.scrollLeft = l - 12;
    else if (r > bar.scrollLeft + bar.clientWidth) bar.scrollLeft = r - bar.clientWidth + 12;
  }
  requestAnimationFrame(layoutMap);
}
{
  const bar = $('#tabbar');
  bar.addEventListener('click', e => {
    const x = e.target.closest('[data-close]');
    if (x) { e.preventDefault(); e.stopPropagation(); closeTab(x.dataset.close); }
  });
  bar.addEventListener('mousedown', e => { if (e.button === 1) e.preventDefault(); });  // 中键:不进入自动滚动
  bar.addEventListener('auxclick', e => {
    const a = e.target.closest('.tb');
    if (a && e.button === 1) { e.preventDefault(); closeTab(a.dataset.sid); }
  });
  bar.addEventListener('wheel', e => {  // 竖着滚轮也能横向翻标签
    if (bar.scrollWidth <= bar.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    e.preventDefault(); bar.scrollLeft += e.deltaY;
  }, { passive: false });
  // 拖动排序:用指针事件自己做(桌面客户端的 WebView 会拦下 HTML5 拖放,拖不动)。
  // 按下后横向挪过几个像素才算拖;拖的过程中只挪 DOM 节点,松手后按 DOM 顺序存,并吞掉这次松手带来的 click
  let pd = null, eatClick = false;
  const endDrag = () => {
    const d = pd; pd = null;
    if (!d?.on) return;
    d.a.classList.remove('drag'); bar.classList.remove('dragging'); tabset.drag = null;
    clearInterval(d.scroll);
    const order = [...bar.querySelectorAll('.tb')].map(a => a.dataset.sid);
    tabset.list.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    saveTabs(); bar._h = null; renderTabbar();
  };
  const placeAt = x => {
    const src = pd.a;
    for (const a of bar.querySelectorAll('.tb')) {
      if (a === src) continue;
      const r = a.getBoundingClientRect();
      if (x < r.left || x > r.right) continue;
      x > r.left + r.width / 2 ? a.after(src) : a.before(src);
      return;
    }
  };
  bar.addEventListener('pointerdown', e => {
    const a = e.target.closest('.tb');
    if (!a || e.button !== 0 || e.target.closest('[data-close]') || e.pointerType === 'touch') return;
    pd = { a, id: e.pointerId, x0: e.clientX, x: e.clientX, on: false };
  });
  bar.addEventListener('pointermove', e => {
    if (!pd || e.pointerId !== pd.id) return;
    pd.x = e.clientX;
    if (!pd.on) {
      if (Math.abs(e.clientX - pd.x0) < 6) return;
      pd.on = true; tabset.drag = pd.a;
      pd.a.classList.add('drag'); bar.classList.add('dragging');
      try { bar.setPointerCapture(e.pointerId); } catch {}
      pd.scroll = setInterval(() => {  // 拖到两端:标签栏跟着滚
        if (!pd) return;
        const r = bar.getBoundingClientRect(), edge = 36;
        const v = pd.x < r.left + edge ? -12 : pd.x > r.right - edge ? 12 : 0;
        if (v) { bar.scrollLeft += v; placeAt(pd.x); }
      }, 30);
    }
    e.preventDefault();
    placeAt(e.clientX);
  });
  bar.addEventListener('pointerup', () => {
    if (pd?.on) { eatClick = true; setTimeout(() => { eatClick = false; }, 0); }
    endDrag();
  });
  bar.addEventListener('pointercancel', endDrag);
  bar.addEventListener('lostpointercapture', endDrag);
  bar.addEventListener('click', e => {
    if (!eatClick) return;
    eatClick = false; e.preventDefault(); e.stopPropagation();
  }, true);
  bar.addEventListener('dragstart', e => e.preventDefault());  // 不要浏览器自带的拖链接
}

// 当前显示的是哪个标签页(整理版 / 原始问答)、哪些显示选项:放回去时选项变了就得重画
const shownTab = () => state.data?.note ? state.tab : 'raw';
const viewKey = tab => (tab === 'raw' ? [$('#show-process').checked, $('#show-misc').checked] : []).concat(searchWords()).join('\0');

// 切走前:把当前会话的正文收进缓存
function stash() {
  const sid = state.sid, art = $('#article');
  if (!sid || !state.data || state.data.meta.id !== sid || art.dataset.sid !== sid || tabIdx(sid) < 0
    || $('#view').hidden || $('#view').matches('.file, .stars')) return;
  if (fill.job) clearTimeout(fill.job.timer);
  const tab = shownTab();
  const c = { data: state.data, version: state.version, tab, key: viewKey(tab), scroll: $('#main').scrollTop,
    reading: readingTurn(), fill: fill.job, map: qmap.items, nodes: document.createDocumentFragment() };
  c.nodes.append(...art.childNodes);
  fill.job = null; art.dataset.sid = '';
  tabset.cache.delete(sid); tabset.cache.set(sid, c);  // Map 按插入顺序:最前面的是最久没看的
  while (tabset.cache.size > CACHE_MAX) tabset.cache.delete(tabset.cache.keys().next().value);
}
// 切回来:原样放回,回到上次看的位置;之后由 loadSession 取增量
function restore(c) {
  const sid = state.sid;
  tabset.cache.delete(sid);
  state.data = c.data; state.version = c.version; state.tab = state.jump ? 'raw' : c.tab;
  const art = $('#article');
  renderHead();
  art.replaceChildren(c.nodes); art.dataset.sid = state.sid;
  const main = $('#main');
  main.scrollTop = c.scroll;
  // 按上次读到的那一轮对齐(正文宽度可能变了:终端在 / 不在右侧)。节点离开过页面,content-visibility 记住的高度没了,
  // 放回时每轮先按估计的 600px 排,视口附近的几轮下一帧才换成真实高度,所以等它们排好再对一次(期间用户滚了就不动)
  const align = () => {
    const t = c.reading && document.getElementById('t' + c.reading.n);
    const d = t ? t.getBoundingClientRect().top - readLine() - c.reading.off : 0;
    if (Math.abs(d) >= 1) { anchor.mute = Date.now() + 200; main.scrollTop += d; }
    return main.scrollTop;
  };
  let at = align();
  const again = () => { if (state.sid === sid && main.scrollTop === at) at = align(); };
  requestAnimationFrame(() => { again(); setTimeout(again, 60); });
  if (shownTab() !== c.tab || viewKey(c.tab) !== c.key) renderSession();
  else {
    tabBtns(c.tab);
    renderMap(c.map);
    if (c.fill) { fill.job = c.fill; c.fill.timer = setTimeout(fillStep, 0); }
    syncDock();
  }
  if (state.jump) { if (!document.getElementById('t' + state.jump)) flushFill(); jumpToTurn(); }
}

// ---------- 单个会话 ----------
// 网络差时请求会重叠、乱序返回:晚到的旧回复若合并到新数据上,刚出现的轮次会消失、增量对不上。
// 所以每个请求编号,只应用比已应用的更新的回复;增量回复的基础版本不是手里的版本就重新要。
const sess = { seq: 0, applied: 0, inflight: 0 };
async function loadSession(force = false, poll = false) {
  if (!state.sid || (poll && sess.inflight)) return;  // 定时刷新:上一个请求还没回来就不叠加
  const sid = state.sid, seq = ++sess.seq;
  const v = force ? '' : (state.version || '');
  sess.inflight++;
  const r = await api(`/api/session/${sid}?lite=1&v=${encodeURIComponent(v)}${state.jump ? '&at=' + state.jump : ''}`).catch(() => null);
  sess.inflight--;
  if (sid !== state.sid || seq < sess.applied) return;
  if (!r) {  // 第一次就没取到:以前一片空白也不重试
    if (state.data || seq !== sess.seq) return;
    $('#empty').hidden = true; $('#view').hidden = false;
    $('#article').dataset.sid = '';
    $('#article').innerHTML = '<div class="hint">没取到这个会话的内容(网络慢或断了),3 秒后自动重试…<br>点悬浮球可以看是服务器忙还是网络在丢包。</div>';
    setTimeout(() => { if (state.sid === sid && !state.data && !sess.inflight) loadSession(true); }, 3000);
    return;
  }
  sess.applied = seq;
  if (state.data && !r.error && JSON.stringify(state.data.owner ?? null) !== JSON.stringify(r.owner ?? null)) {
    state.data.owner = r.owner; syncDock();
  }
  if (state.data && r.dsh && r.unchanged) {
    const active = !!r.dsh.running;
    const wasActive = state.data.active;
    state.data.dsh = r.dsh;
    state.data.active = active;
    if (active !== wasActive && state.data.turns.length && shownTab() === 'raw')
      patchSession(new Set([state.data.turns.length]), state.data.turns.length);
    else syncDock();
  }
  if (r.unchanged) return;
  if (r.delta && v !== (state.version || '')) return loadSession();
  // 这个会话已在新会话里继续(从 agent 视图重新进入时 cc 会换新 id)→ 跳到最新的那个
  if (r.moved) { renameTab(sid, r.moved); location.replace('#/s/' + r.moved + (state.jump ? '/' + state.jump : '')); return; }
  if (r.error) { $('#article').innerHTML = `<div class="hint">${esc(r.error)}</div>`; return; }
  const atBottom = $('#main').scrollTop + $('#main').clientHeight > $('#main').scrollHeight - 80;
  const first = !state.data || state.data.meta.id !== r.meta.id;
  if (r.delta && !first && !state.data.pending) {
    // 增量:服务器只回了变化 / 新增的轮次(按编号 n,从 1 开始连续),合并后只重画这些轮
    const old = state.data.turns, turns = old.slice(0, r.count);
    for (const t of r.turns) turns[t.n - 1] = t;
    const redraw = new Set(r.turns.map(t => t.n));
    if (old.length) redraw.add(old[old.length - 1].n);  // 原来的最后一轮:"回答生成中…"可能要撤掉
    state.data = { ...state.data, meta: r.meta, active: r.active, turns, ...(r.dsh ? { dsh: r.dsh } : {}) };
    state.version = r.version;
    patchSession(redraw, old.length);
  } else {
    if (r.delta) return loadSession(true);  // 手里没有可合并的基础数据,要完整的
    state.data = r; state.version = r.version;
    if (first && (r.active || state.jump)) state.tab = 'raw';  // 进行中的会话、或指定了某一轮 → 原始问答
    renderSession();
  }
  loadOlder();
  if (first) jumpToTurn();
  else if (atBottom && r.active && state.tab === 'raw') $('#main').scrollTop = $('#main').scrollHeight;
}

// 首次只有最近几轮是全文,更早的是占位(lite):一块一块往前补,补到哪画到哪。
// 失败了 3 秒后接着补,已经补上的不用重来;点问题地图 / 搜索结果跳到占位的轮次时先补那一段
const older = { busy: false, want: null, wantScroll: false };
async function loadOlder() {
  if (older.busy || document.hidden) return;
  older.busy = true;
  let retry = false;
  try {
    for (;;) {
      const sid = state.sid, d = state.data;
      if (!sid || !d || d.meta.id !== sid || !d.turns) return;
      const lite = d.turns.filter(t => t.lite);
      if (!lite.length) return;
      let target = lite[lite.length - 1].n;
      const want = older.want && d.turns[older.want - 1]?.lite ? older.want : null;
      if (want) target = Math.min(want + 2, d.turns.length);
      const r = await api(`/api/session/${sid}/turns?before=${target + 1}`).catch(() => null);
      if (state.sid !== sid || !state.data || document.hidden) { if (state.sid !== sid) continue; return; }
      if (!r?.turns?.length) { retry = true; return; }
      const cur = state.data.turns, redraw = new Set();
      for (const t of r.turns) if (cur[t.n - 1]?.lite) { cur[t.n - 1] = t; redraw.add(t.n); }
      if (!redraw.size) { retry = true; return; }
      const keep = shownTab() === 'raw' && readingTurn(), top = $('#main').scrollTop;
      patchSession(redraw, cur.length);
      const el = keep && document.getElementById('t' + keep.n);
      if (el && !(want && redraw.has(want))) {  // 上方的内容变高了:正在看的位置不动
        const dy = el.getBoundingClientRect().top - readLine() - keep.off;
        if (Math.abs(dy) >= 1) { anchor.mute = Date.now() + 200; $('#main').scrollTop += dy; }
      }
      if (want && redraw.has(want)) {
        older.want = null;
        if (Math.abs($('#main').scrollTop - top) < 4) document.getElementById('t' + want)?.scrollIntoView({ block: 'start' });
      }
    }
  } finally {
    older.busy = false;
    if (retry) setTimeout(loadOlder, 3000);
  }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) loadOlder(); });

function renderHead() {
  const { meta, turns, note, active } = state.data;
  mdCwd = meta.cwd || '';
  $('#empty').hidden = true; $('#view').hidden = false;
  $('#view').classList.remove('stars', 'file', 'summary'); $('#star-link').classList.remove('on'); $('#sum-link').classList.remove('on');
  fs.lastCwd = meta.cwd;
  if (panelShown('changes')) loadChanges();
  $('#title').textContent = meta.title;
  document.title = meta.title + ' · MeowNotebook';
  fs.uploadContext = !meta.fork && meta.cwd ? { sid: meta.id, cwd: meta.cwd } : null;
  renderProjectTransfers();
  const tab = tabset.list[tabIdx(meta.id)];
  if (tab && meta.title && tab.title !== meta.title) { tab.title = meta.title; saveTabs(); renderTabbar(); }
  const fk = meta.fork, forks = state.data.forks || [];
  // 标题栏收起时(默认)标题旁边只留这些
  setHTML($('#brief'), [
    active ? '<span class="dot live" title="记录更新中 · 自动刷新"></span>' : '', `<span>${meta.questions} 问</span>`,
    fk ? `<span class="fork-of">⑂ 从 <a href="#/s/${esc(fk.parent)}">${esc(fk.parent_title || fk.parent)}</a> 分出 · 只读</span>` : '',
    !fk && meta.forked_from ? `<span class="fork-of">⑂ 分叉自 <a href="#/s/${esc(meta.forked_from)}">${esc(state.sessions.find(x => x.id === meta.forked_from)?.title || meta.forked_from.slice(0, 8))}</a></span>` : '',
    forks.length ? forkMenu(forks) : '',
    note && state.tab === 'note' ? '<span class="badge">整理版</span>' : '',
  ].join(''));
  setHTML($('#sub'), [
    fk ? `<span class="fork-of">⑂ 支线 · 从 <a href="#/s/${esc(fk.parent)}">${esc(fk.parent_title || fk.parent)}</a> 分出,只读(要接着问请在 cc 里打开这条支线)</span>` : '',
    forks.length ? forkMenu(forks) : '',
    active ? '<span><span class="dot live"></span> 记录更新中 · 自动刷新</span>' : '',
    `<span>${esc(meta.cwd || '')}</span>`, `<span>${fmtTime(meta.started)} → ${fmtTime(meta.updated)}</span>`,
    `<span>${meta.questions} 问</span>`, `<span><code>${meta.id}</code></span>`,
  ].join(''));
  // 新终端分配了真实会话 ID 后,才有可以复制的命令
  $('#s-actions').querySelectorAll('[data-copy]').forEach(b => { b.hidden = !!fk || (!!state.data.pending && !!meta.cli && meta.cli !== 'claude'); });
  const isDsh = meta.cli === 'dsh', resume = $('#s-actions [data-copy="resume"]');
  resume.textContent = isDsh ? '复制会话 ID' : '复制 resume 命令';
  resume.title = isDsh ? '复制 DeepSeek Harness 会话 ID' : '复制恢复会话命令';
  if (isDsh) $('#s-actions [data-copy="notes"]').hidden = true;
  $('#dsh-note').hidden = !isDsh || !meta.questions;
  if (!$('#dsh-note').disabled) $('#dsh-note').textContent = note ? '重新生成整理版' : '生成整理版';
  syncSideForSession();
  const noteBtn = $('#tabs [data-tab=note]');
  noteBtn.disabled = !note;
  renderSendNote();
  noteBtn.textContent = note ? `整理版${note.meta.covered_turns && +note.meta.covered_turns < turns.length ? `(覆盖到第 ${note.meta.covered_turns} 轮,共 ${turns.length})` : ''}` : '整理版(未整理)';
}

function renderSession() {
  const { turns, note } = state.data;
  // 已在看原始问答时重画(勾选过程文字、整理版更新…):记住正在看的那一轮,重画后放回原处
  // 只认同一个会话:切换会话时正文里还是上一个会话的轮次,滚动又刚清零,读出来的会是它的第 1 轮,
  // 新会话就会被定位到开头,而不是最新一问
  const same = $('#article').dataset.sid === state.data.meta.id;
  const keep = same && state.jump == null && $('#article .turn[id^="t"]') ? readingTurn() : null;
  $('#article').dataset.sid = state.data.meta.id;
  renderHead();
  const tab = note ? state.tab : 'raw';
  tabBtns(tab);
  if (state.data.pending) {
    $('#article').innerHTML = state.data.dsh && !state.data.dsh.blank
      ? '<div class="hint">已连接 DSH Web，正在同步会话记录…</div>'
      : '<div class="hint">新会话,还没有提问。<br>在下方的输入框里开始对话,问答会实时显示在这里。</div>';
    $('#toc').innerHTML = '';
  } else if (tab === 'note') renderNote(note);
  else {
    renderRaw(turns, state.jump ?? keep?.n);
    const el = keep && $('#article').querySelector('.turn');
    if (keep) {
      const t = document.getElementById('t' + keep.n) || el;
      $('#main').scrollTop += t.getBoundingClientRect().top - readLine() - keep.off;
    }
  }
  markArticle();
  syncDock();
}

// 标题栏默认收成一行(标题 + 几问),右边的箭头展开目录、时间、编号、复制按钮和"整理版 / 原始问答"
function setHeadOpen(on) {
  $('#view').classList.toggle('compact', !on);
  const b = $('#head-toggle');
  b.title = on ? '收起标题栏' : '展开:目录、时间、会话编号、整理版 / 原始问答、显示选项';
  b.setAttribute('aria-expanded', on); b.setAttribute('aria-label', b.title);
}
setHeadOpen(localGet('head', '0') === '1');
$('#head-toggle').addEventListener('click', () => {
  const on = $('#view').classList.contains('compact');
  localSet('head', on ? '1' : '0'); setHeadOpen(on); layoutMap();
});

function tabBtns(tab) {
  document.querySelectorAll('#tabs [data-tab]').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  $('#show-process').parentElement.hidden = $('#show-misc').parentElement.hidden = tab !== 'raw';
}

// 阅读线(吸顶标题栏下沿)所在的那一轮和它相对阅读线的位置
function readingTurn() {
  const line = readLine();
  const t = [...$('#article').children].find(c => c.id && c.getBoundingClientRect().bottom > line);
  return t && /^t\d+$/.test(t.id) ? { n: +t.id.slice(1), off: t.getBoundingClientRect().top - line } : null;
}

// 增量更新:只重画 redraw 里的轮次,其余 DOM 原样保留(长会话不必每 3 秒整页重排 Markdown / 公式)
function patchSession(redraw, oldCount) {
  const { turns, note, active, meta } = state.data;
  renderHead();
  if ((note && state.tab === 'note') || state.data.pending) return syncDock();  // 整理版页面不受原始记录变化影响
  if (turns.length < oldCount || !$('#article').querySelector('.turn')) return renderSession();
  const showProc = $('#show-process').checked, showMisc = $('#show-misc').checked;
  const last = turns[turns.length - 1];
  for (const n of [...redraw].sort((a, b) => a - b)) {
    const t = turns[n - 1];
    const old = document.getElementById('t' + n);
    if (!old && fillPending(n)) continue;  // 还没补画到的轮次:补画时会用最新的数据
    const html = t ? rawHTML([t], active, showProc, showMisc, meta.id, last) : '';
    if (!html) { old?.remove(); continue; }
    const tpl = document.createElement('template');
    tpl.innerHTML = html.trim();
    const el = tpl.content.firstElementChild;
    if (old) {
      // 保留用户展开过的"过程文字 / 图片"
      const opened = [...old.querySelectorAll('details')].map(d => d.open);
      el.querySelectorAll('details').forEach((d, i) => { if (opened[i]) d.open = true; });
      // 新元素还没画过,content-visibility 会先按 600px 占位:很长的回答一下子变矮,
      // 滚动位置被压回前面几问(阅读位置和左侧问题地图都跳走)。先按旧元素的高度占位,画出来后自动换成真实高度
      el.style.containIntrinsicSize = `auto ${Math.round(old.getBoundingClientRect().height)}px`;
      old.replaceWith(el);
    } else {
      // 插到编号比它小的最后一个已显示轮次后面(新轮次一般就是追加到末尾)
      const prev = [...$('#article').querySelectorAll('.turn')].reverse().find(x => +x.id.slice(1) < n);
      prev ? prev.after(el) : $('#article').prepend(el);
    }
    markArticle(el);
  }
  const items = mapItems(turns);
  if (mapKey(items) !== qmap.key) renderMap(items);  // 只是回答在变时问题地图不用重画
  syncDock();
}
const mapItems = turns => turns.filter(t => t.kind === 'question').flatMap(t => [
  { id: 't' + t.n, n: t.n, text: t.q.replace(/\s+/g, ' ').slice(0, 240), len: t.qlen ?? t.q.length },
  ...(t.follows || []).map((x, k) => ({ id: `t${t.n}-${k + 1}`, n: `${t.n}-${k + 1}`, text: x.q.replace(/\s+/g, ' ').slice(0, 240), len: x.qlen ?? x.q.length, lv: 3 })),
]);

// 打开会话时定位:指定的轮次,否则最新一问
function jumpToTurn() {
  if (!state.data) return;
  const want = state.jump;
  state.jump = null;
  if (want && state.data.turns?.[want - 1]?.lite) { older.want = want; loadOlder(); }
  if ((state.tab === 'note' && state.data.note) && !want) return;
  const qs = state.data.turns.filter(t => t.kind === 'question');
  const n = want ?? qs[qs.length - 1]?.n;
  const el = n && document.getElementById('t' + n);
  const mk = want && el?.querySelector('mark');  // 从搜索结果跳来:定位到这一轮里第一个命中处
  if (el) requestAnimationFrame(() => (mk || el).scrollIntoView({ block: mk ? 'center' : 'start' }));
}

function renderNote(note) {
  const m = note.meta;
  $('#article').innerHTML = `<div class="note-meta">整理于 ${esc(m.updated || fmtTime(note.mtime))}${m.covered_turns ? ` · 覆盖第 1–${esc(m.covered_turns)} 轮` : ''}</div>
    <div class="md">${renderMD(note.body)}</div>`;
  const hs = [...$('#article').querySelectorAll('.md h2, .md h3')];
  hs.forEach((h, i) => h.id = 'h' + i);
  renderMap(hs.map(h => ({ id: h.id, text: h.textContent, len: h.textContent.length * 3, lv: +h.tagName[1] })));
}

// 这一轮进行时分出去的支线(cc 里 fork 出、和主线同时在后台跑的那一路):按开始时间落在这一轮和下一轮之间
function forksIn(t) {
  const fs = state.data?.forks;
  if (!fs?.length || !t.ts) return [];
  const next = state.data.turns[t.n]?.ts;  // n 从 1 开始,turns[n] 就是下一轮
  return fs.filter(f => f.started && f.started >= t.ts && (!next || f.started < next));
}
function rawHTML(turns, active, showProc, showMisc, sid, last = turns[turns.length - 1]) {
  const label = { question: '问', command: '命令', shell: 'Shell', summary: '上下文压缩摘要' };
  const items = turns.filter(t => showMisc || t.kind === 'question' || t.kind === 'summary');
  // 一段回答:前面的过程文字收起来,最后一段是正文
  const seg = (texts, showProc) => {
    const main = texts.length ? texts[texts.length - 1] : '', proc = texts.slice(0, -1);
    return (proc.length ? `<details class="proc"${showProc ? ' open' : ''}><summary>过程文字 ${proc.length} 段</summary>${proc.map(p => `<div class="md">${renderMD(p)}</div>`).join('')}</details>` : '') +
      (main ? `<div class="md">${renderMD(main)}</div>` : '');
  };
  return items.map(t => {
    // 回答中途插进来的追问(#n-1、#n-2…):把回答在追问出现处切开,追问卡片插在中间
    const fl = t.follows || [];
    let body = '', at = 0;
    fl.forEach((x, k) => {
      body += seg(t.texts.slice(at, x.at), showProc) +
        `<div class="q follow" id="t${t.n}-${k + 1}"><div class="lab"><span>#${t.n}-${k + 1} 追问</span><span>${fmtTime(x.ts)}</span></div><div class="md">${renderMD(x.q)}</div>${sid && x.q_images?.length ? imgGrid(sid, x.q_images) : ''}</div>`;
      at = x.at;
    });
    body += seg(t.texts.slice(at), showProc);
    const q = t.kind === 'summary'
      ? `<details><summary>上下文压缩摘要(点击展开)</summary><div class="md">${renderMD(t.q)}</div></details>`
      : `<div class="md">${t.kind === 'question' ? renderMD(t.q) : `<code>${esc(t.q)}</code>`}</div>`;
    const pending = active && t === last && (!t.texts.length || fl.at(-1)?.at === t.texts.length);  // 追问之后还没有回答也算
    const forks = forksIn(t);
    const isCodex = state.data?.meta?.cli === 'codex' && !state.data?.meta?.fork;
    const qActs = t.kind === 'question' && sid
      ? `<span class="turn-acts"><button type="button" class="turn-act" data-q-turn="${t.n}" data-q-part="q" title="引用这条提问到输入框">❝ 引用</button>${isCodex ? `<button type="button" class="turn-act" data-side-turn="${t.n}" title="从第 #${t.n} 轮原生态分叉开启侧栏讨论">⑂ 侧栏</button>` : ''}</span>${starBtn(sid, t.ts)}`
      : '';
    const aActs = sid
      ? `<span class="sp"></span><span class="turn-acts"><button type="button" class="turn-act" data-q-turn="${t.n}" data-q-part="a" title="引用这条回答到输入框">❝ 引用</button>${isCodex ? `<button type="button" class="turn-act" data-side-turn="${t.n}" title="从第 #${t.n} 轮原生态分叉开启侧栏讨论">⑂ 侧栏讨论</button>` : ''}</span>`
      : '';
    return `<section class="turn" id="t${t.n}">
      <div class="q ${t.kind}"><div class="lab"><span>#${t.n} ${label[t.kind] || t.kind}</span><span>${fmtTime(t.ts)}</span><span class="sp"></span>${qActs}</div>${q}${sid && t.q_images?.length ? imgGrid(sid, t.q_images) : ''}</div>
      ${t.lite ? '<div class="a"><div class="pending">内容加载中…</div></div>' : t.texts.length || t.notes.length || t.images?.length || fl.length || pending ? `<div class="a">
        <div class="lab"><span>答</span>${t.tools ? `<span>${t.tools} 次工具调用</span>` : ''}${aActs}</div>
        ${body}
        ${sid && t.images?.length ? `<details class="proc imgsec"><summary>工具图片 ${t.images.length} 张</summary>${imgGrid(sid, t.images)}</details>` : ''}
        ${t.reasoning?.length ? `<details class="proc"${showProc ? ' open' : ''}><summary>思考 ${t.reasoning.length} 段</summary>${t.reasoning.map(n => `<div class="md">${renderMD(n)}</div>`).join('')}</details>` : ''}
        ${t.notes.map(n => `<div class="md">${renderMD(n)}</div>`).join('')}
        ${pending ? '<div class="pending">回答生成中…</div>' : ''}
      </div>` : ''}
      ${forks.map(f => `<a class="fork-card" href="#/s/${esc(f.id)}"><span class="fk">⑂ 支线</span><span class="ft">${esc(f.title)}</span>` +
        `<span class="fm">${f.questions} 问 · ${fmtTime(f.started)}${f.active ? ' · <span class="dot live"></span> 进行中' : ''}</span></a>`).join('')}
    </section>`;
  }).join('');
}

// 长会话一次画完(Markdown + 公式 + 高亮,几 MB 的 HTML)会让页面卡住好几秒:
// 先画要看的那几轮(指定的一轮 / 正在看的一轮 / 最新一问),其余在空闲时分小块补上;
// 补在上方的内容会把正在看的位置往下推,补完一块就把滚动位置拉回来
const fill = { job: null };
function renderRaw(turns, focusN) {
  fill.job && clearTimeout(fill.job.timer);
  fill.job = null;
  const showProc = $('#show-process').checked, showMisc = $('#show-misc').checked;
  const { active, meta } = state.data, last = turns[turns.length - 1];
  const items = turns.filter(t => showMisc || t.kind === 'question' || t.kind === 'summary');
  focusN ??= turns.filter(t => t.kind === 'question').pop()?.n;
  let fi = items.findIndex(t => t.n >= focusN);
  if (fi < 0) fi = items.length - 1;
  const lo = Math.max(0, fi - 2), hi = Math.min(items.length, fi + 6);
  const html = ts => rawHTML(ts.map(t => state.data.turns[t.n - 1] || t), active, showProc, showMisc, meta.id, last);
  $('#article').innerHTML = html(items.slice(lo, hi));
  renderMap(mapItems(turns));
  if (lo > 0 || hi < items.length) fill.job = { items, lo, hi, html, timer: setTimeout(fillStep, 0) };
}
function fillPending(n) {
  const j = fill.job;
  if (!j) return false;
  return (j.lo > 0 && n < j.items[j.lo].n) || (j.hi < j.items.length && n > j.items[j.hi - 1].n && n <= j.items[j.items.length - 1].n);
}
function fillStep(budget = 12) {
  const j = fill.job;
  if (!j) return;
  const below = document.getElementById('t' + j.items[j.hi - 1]?.n), above = document.getElementById('t' + j.items[j.lo]?.n);
  if ((j.hi < j.items.length && !below) || (j.lo > 0 && !above)) { fill.job = null; return; }  // 正文已换成别的内容
  const t0 = performance.now(), up = [], down = [];
  const fresh = list => list.filter(t => !document.getElementById('t' + t.n));
  // 一次只画一轮再看用时:有的回答很长(大段代码高亮、公式),一次画几轮会让一块就卡上百毫秒
  for (let k = 0; performance.now() - t0 < budget && (j.lo > 0 || j.hi < j.items.length); k++) {
    if (j.hi < j.items.length && (k % 2 === 0 || j.lo === 0)) { down.push(j.html(fresh(j.items.slice(j.hi, j.hi + 1)))); j.hi++; }
    else { up.unshift(j.html(fresh(j.items.slice(j.lo - 1, j.lo)))); j.lo--; }
  }
  const frag = h => {
    const tpl = document.createElement('template');
    tpl.innerHTML = h;
    [...tpl.content.children].forEach(el => markArticle(el));
    return tpl.content;
  };
  if (down.length) below.after(frag(down.join('')));
  if (up.length) {
    const before = above.getBoundingClientRect().top;
    above.before(frag(up.join('')));
    const d = above.getBoundingClientRect().top - before;  // 浏览器自己做了滚动锚定时 d 已是 0
    if (d) { anchor.mute = Date.now() + 200; $('#main').scrollTop += d; }
  }
  if (j.lo > 0 || j.hi < j.items.length) j.timer = setTimeout(fillStep, 0);
  else { fill.job = null; spy(); }
}
function flushFill() { while (fill.job) { clearTimeout(fill.job.timer); fillStep(1e9); } }

// ---------- 问题地图(左侧横条)----------
// 垂直居中,最多显示 MAP_MAX 根横条(以当前问题为中心的窗口,滚轮翻动);
// 平时横条一样长,指针移上去才按问题长短展开,并浮出附近几问的文字
const MAP_MAX = 15;
const qmap = { items: [], els: [], start: 0, cur: 0, hover: false, hideT: null };
const mapKey = items => items.map(it => it.id + ':' + it.len).join();
function renderMap(items) {
  qmap.key = mapKey(items);
  qmap.items = items;
  qmap.els = items.map(() => null);
  qmap.start = Math.max(0, items.length - MAP_MAX);
  qmap.cur = items.length - 1;
  drawMap();
  layoutMap();
  requestAnimationFrame(spy);
}
function drawMap() {
  const n = qmap.items.length, toc = $('#toc');
  if (!n) { toc.innerHTML = ''; return; }
  const lo = qmap.start, hi = Math.min(n, lo + MAP_MAX), maxLen = Math.log(800);
  const bars = qmap.items.slice(lo, hi).map((it, k) => {
    const i = lo + k, w = 22 + 78 * Math.min(1, Math.log(Math.max(it.len, 3)) / maxLen);
    return `<a class="qi${it.lv === 3 ? ' lv3' : ''}${i === qmap.cur ? ' on' : ''}" data-i="${i}" style="--w:${w.toFixed(0)}%"><span class="bar"></span></a>`;
  }).join('');
  toc.innerHTML = `<div class="more" data-step="-${MAP_MAX}"${lo ? '' : ' hidden'}>↑ ${lo}</div>${bars}` +
    `<div class="more" data-step="${MAP_MAX}"${hi < n ? '' : ' hidden'}>↓ ${n - hi}</div>`;
}
function shiftMap(d) {
  const s = Math.max(0, Math.min(qmap.items.length - MAP_MAX, qmap.start + d));
  if (s !== qmap.start) { qmap.start = s; drawMap(); }
}
// 缓存的元素可能已被增量刷新换掉(离开页面的元素 top 恒为 0,会被当成"已经读过",地图就停在最后一问),失效了重新找
function mapTarget(i) {
  const el = qmap.els[i];
  return el?.isConnected ? el : (qmap.els[i] = document.getElementById(qmap.items[i].id));
}
// 值没变就不写:#main 上的 CSS 变量会被正文所有元素继承,改一次就要重算整页样式
function setVar(el, k, v) { if (el.style.getPropertyValue(k) !== v) el.style.setProperty(k, v); }
// 内容没变就不重写;别处直接改过 innerHTML 时(文件 / 收藏页)第一个子节点会变,照常重写
function setHTML(el, h) {
  if (el._h === h && el.firstChild === el._first) return;
  el.innerHTML = h; el._h = h; el._first = el.firstChild;
}
function layoutMap() {
  const toc = $('#toc');
  const top = ($('#top')?.offsetHeight || 80) + 8;
  setVar($('#main'), '--top-h', (top - 8) + 'px');
  setVar($('#composer'), '--main-height', $('#main').clientHeight + 'px');
  setVar(toc, '--toc-top', top + 'px');
  setVar(toc, '--toc-h', Math.max(160, $('#main').clientHeight - top - 8) + 'px');
}
function spy() {
  if (!qmap.items.length) return;
  // 某一问的开头到了吸顶栏下沿才算进入这一问;留 20px 余量:点地图跳转时开头停在下沿往下 10px(scroll-margin)
  const line = readLine() + 12;
  let cur = 0;
  for (let i = 0; i < qmap.items.length; i++) {
    const el = mapTarget(i);
    if (el && el.getBoundingClientRect().top <= line) cur = i;
  }
  const changed = cur !== qmap.cur;
  qmap.cur = cur;
  if (!qmap.hover) {  // 指针不在地图上时,窗口跟着当前问题走
    const s = Math.max(0, Math.min(qmap.items.length - MAP_MAX, cur - Math.floor(MAP_MAX / 2)));
    if (s !== qmap.start) { qmap.start = s; drawMap(); return; }
  }
  if (changed) $('#toc').querySelectorAll('.qi').forEach(b => b.classList.toggle('on', +b.dataset.i === cur));
}
function showPop(i, y) {
  clearTimeout(qmap.hideT);
  const pop = $('#qpop');
  const lo = Math.max(0, i - 3), hi = Math.min(qmap.items.length, i + 4);
  pop.innerHTML = qmap.items.slice(lo, hi).map((it, k) => {
    const j = lo + k;
    return `<a data-i="${j}" class="${j === i ? 'hot' : ''}${j === qmap.cur ? ' on' : ''}"><span class="n">${it.n ?? ''}</span>${esc(it.text)}</a>`;
  }).join('');
  pop.hidden = false;
  const r = $('#toc').getBoundingClientRect();
  pop.style.left = (r.right + 8) + 'px';
  pop.style.top = Math.max(8, Math.min(window.innerHeight - pop.offsetHeight - 8, y - pop.offsetHeight / 2)) + 'px';
  $('#toc').querySelectorAll('.qi').forEach(b => b.classList.toggle('hot', +b.dataset.i === i));
}
function hidePop() {
  qmap.hideT = setTimeout(() => {
    $('#qpop').hidden = true; qmap.hover = false;
    $('#toc').querySelectorAll('.qi').forEach(b => b.classList.remove('hot'));
    spy();
  }, 200);
}
function goMap(i) {
  const n = +String(qmap.items[i]?.id).match(/^t(\d+)/)?.[1];
  if (n && state.data?.turns?.[n - 1]?.lite) { older.want = n; loadOlder(); }
  if (!mapTarget(i)) flushFill();  // 要去的那一轮还没补画到
  mapTarget(i)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
$('#toc').addEventListener('mousemove', e => {
  qmap.hover = true;
  const b = e.target.closest('.qi');
  if (b) showPop(+b.dataset.i, e.clientY);
});
$('#toc').addEventListener('mouseleave', hidePop);
$('#toc').addEventListener('wheel', e => {  // 滚轮翻动地图窗口,不滚动页面
  if (qmap.items.length <= MAP_MAX) return;
  e.preventDefault();
  qmap.hover = true;
  shiftMap(e.deltaY > 0 ? 2 : -2);
  const b = document.elementFromPoint(e.clientX, e.clientY)?.closest('.qi');
  if (b) showPop(+b.dataset.i, e.clientY); else $('#qpop').hidden = true;
}, { passive: false });
$('#qpop').addEventListener('mouseenter', () => clearTimeout(qmap.hideT));
$('#qpop').addEventListener('mouseleave', hidePop);
$('#toc').addEventListener('click', e => {
  const m = e.target.closest('.more');
  if (m) { qmap.hover = true; shiftMap(+m.dataset.step); return; }
  const b = e.target.closest('.qi');
  if (b) goMap(+b.dataset.i);
});
$('#qpop').addEventListener('click', e => { const a = e.target.closest('a'); if (a) { goMap(+a.dataset.i); $('#qpop').hidden = true; } });
let spyQueued = false;
$('#main').addEventListener('scroll', () => {
  if (spyQueued) return;
  spyQueued = true;
  requestAnimationFrame(() => { spyQueued = false; spy(); });
});
window.addEventListener('resize', () => { layoutMap(); spy(); });

// ---------- 正文宽度变化时保持阅读位置 ----------
// 终端移到右侧 / 收起侧栏 / 改窗口大小后正文重新换行,同一个滚动距离对应的内容差很多:
// 按比例滚会往前跳好几问,把当前问题顶到开头又会丢掉读到的那一段。
// 所以滚动停下时记住"阅读线(吸顶标题栏下沿)上的那一小段(段落 / 列表项 / 表格行 / 公式块…)以及阅读线落在它的几分之几处",
// 宽度变了就把同一处放回阅读线上
const ANCHOR_SEL = 'li, tr, .md > *, summary, .lab, .imgs, .katex-display, .note-meta, .starcard .src, .sum-item, .code-wrap';
const anchor = { el: null, ratio: 0, off: 0, w: 0, t: null, mute: 0 };
function readLine() { return ($('#top')?.getBoundingClientRect().bottom || 0) + 8; }
function pickAnchor() {
  const art = $('#article');
  if (art.clientWidth !== anchor.w || Date.now() < anchor.mute) return;  // 宽度刚变、还没放回原处
  if ($('#view').hidden) { anchor.el = null; return; }
  const line = readLine();
  const block = [...art.children].find(c => c.getBoundingClientRect().bottom > line);
  if (!block) { anchor.el = null; return; }
  let el = null, r = null;
  for (const b of block.querySelectorAll(ANCHOR_SEL)) {  // 跨过阅读线的最里层一段;都没跨过(落在空隙里)就取下面最近的一段
    const br = b.getBoundingClientRect();
    if (!br.height || br.bottom <= line) continue;
    if (br.top <= line) { el = b; r = br; } else { if (!el) { el = b; r = br; } break; }
  }
  if (!el) { el = block; r = block.getBoundingClientRect(); }
  const ratio = r.top <= line ? (line - r.top) / r.height : 0;
  Object.assign(anchor, { el, ratio, off: line - (r.top + ratio * r.height) });
}
function restoreAnchor() {
  const a = anchor;
  if (!a.el?.isConnected) return;
  const r = a.el.getBoundingClientRect();
  const d = r.top + a.ratio * r.height + a.off - readLine();
  if (Math.abs(d) >= 1) { a.mute = Date.now() + 200; $('#main').scrollTop += d; }
}
$('#main').addEventListener('scroll', () => { clearTimeout(anchor.t); anchor.t = setTimeout(pickAnchor, 150); });
new ResizeObserver(() => {
  const w = $('#article').clientWidth;
  if (w === anchor.w) return;
  const had = anchor.w;
  anchor.w = w;
  if (had && w) { restoreAnchor(); layoutMap(); spy(); }
  clearTimeout(anchor.t); anchor.t = setTimeout(pickAnchor, 250);
}).observe($('#article'));

// ---------- 底部输入区(真实的 cc TUI)----------
// 会话页底部嵌入运行这个会话的 tmux 终端;输入框、斜杠菜单、权限确认、Esc 打断等与终端完全一致。
const tv = { name: null, term: null, fit: null, ws: null, retry: null, ro: null, terms: [], bySid: new Map(),
  cid: null, seq: 0, unacked: [] };
const dock = $('#dock');

function onTerms(terms) {
  if (!terms) return;
  const previous = tv.bySid.get(state.sid);
  const current = previous?.cli === 'agy' ? previous.name : state.data?.meta.id === state.sid && tv.name;
  tv.terms = terms;
  tv.bySid = new Map();
  // 终端当前所在的会话:有记录后用 sid(/clear 后会变),还没提问时用启动时指定的 launch_sid
  // 两个终端落在同一会话上时(如 agent 视图里 fork 前后),保留正连着的那个,免得底部终端来回换
  for (const t of terms) {
    const k = t.sid || t.launch_sid;
    if (k && tv.bySid.get(k)?.name !== tv.name) tv.bySid.set(k, t);
  }
  // 底部终端里 /clear 开了新会话 → 页面跟过去
  if (state.sid) {
    const t = terms.find(t => t.name === current || (isAgyPending(state.sid) && t.launch_sid === state.sid));
    if (t?.sid && t.sid !== state.sid) { renameTab(state.sid, t.sid); location.replace('#/s/' + t.sid); }
  }
  syncDock();
}

async function loadTerms() {
  const r = await api('/api/terms').catch(() => null);
  if (r) onTerms(r.terms);
}

// 网页上继续这个会话时用的命令(提示文字里显示)
const resumeCmd = (cli = state.data?.meta.cli) => ({ codex: 'codex resume', agy: 'agy --resume' })[cli] || 'cc --resume';
function syncDock() {
  requestAnimationFrame(layoutMap);
  const idle = !state.data || !!state.data.meta?.fork || state.data.meta?.cli === 'dsh' || $('#view').matches('.stars, .file, .summary');
  if (dock.classList.contains('idle') !== idle) { dock.classList.toggle('idle', idle); renderZones(); }
  if (idle) { dock.classList.remove('on'); setZoneInfo(); renderComposer(); return detachTerm(); }
  const t = tv.bySid.get(state.data.meta.id);
  if (t) {
    dock.classList.add('on');
    $('#dock-status').innerHTML = `<span class="badge run">${t.attach ? '后台会话' : '运行中'}</span> ${esc(t.name)} · ${t.clients} 个连接 · 点击终端后直接输入<span class="warn" id="input-wait"></span>`;
    $('#dock-kill').textContent = t.attach ? '关闭终端' : '结束会话';
    inputStatus();
    if (!panelShown('terminal')) detachTerm();  // 终端收着:不连网页终端,不占网络
    else if (tv.name !== t.name) attachTerm(t);
  } else {
    detachTerm();
    dock.classList.remove('on');
    // 服务器按 cc 登记的运行中进程判断(正在回答 QQ 消息的也认得出),不再看记录最近有没有写
    const owner = !state.data.pending && state.data.owner;
    $('#dock-go').disabled = !!owner && !owner.job;  // cc 后台会话(fork 出的会话)可以接入
    $('#dock-go').textContent = owner?.job ? '▶ 接入后台会话' : '▶ 在此继续对话';
    $('#dock-status').textContent = owner ? `在${owner.label}里运行中` : '未运行';
    if (owner) $('#dock-tip').textContent = owner.message;
    else $('#dock-tip').innerHTML = `将以 <code>${resumeCmd()}</code> 在后台启动(bypass 模式),这里出现与终端完全相同的输入框。`;
  }
  setZoneInfo();
  renderComposer();
}

// ---------- 输入框 ----------
// 在本页打字,整条消息一次发给服务器,由它粘贴进 tmux 里的 cc 再回车:打字不经网络,网络差也只影响"发送"这一下。
// cc 弹出选择菜单时(权限确认、提问、/model…)把选项列成按钮;正在回答时可以"停止"(= Esc)。
// 草稿按会话存在本机,没发出去不会丢。
// cc 正在回答时:发出的消息先排队(等它答完依次发,列在输入框上方);排队的每条可以"引导"(马上插进当前回答)、编辑、删掉。
// 撤回 / 编辑的消息回到输入框;输入框里已经有字时放进草稿箱,不覆盖正在写的东西。
const cm = { sid: null, sending: false, err: '', sentAt: 0, note: '', queue: [], drafts: [] };
// cc 提问(AskUserQuestion)时的特殊项:"Type something" = 自己填答案(用下面的输入框);[ ] / [✔] = 多选题
const FREE_RE = /^(\d+\.\s+)?(\[.\]\s+)?Type something/i, MULTI_RE = /^(\d+\.\s+)?\[.\]/;
const cmText = $('#cm-text');
const draftKey = sid => 'draft.' + sid;
// 输入框跟着内容长高。不能直接在输入框上 height=auto 再读 scrollHeight:那会让浏览器当场重排整页,
// 会话长了(几千个公式、代码块)每敲一个字都要排一遍,打字就卡。改成在页面布局之外的"影子"输入框里量,
// 高度真变了(多一行 / 少一行)才动真的输入框。
const cmMirror = Object.assign(document.createElement('textarea'), { tabIndex: -1, ariaHidden: 'true', rows: 1 });
cmMirror.style.cssText = 'position:fixed;left:-9999px;top:0;visibility:hidden;pointer-events:none;height:0;overflow:hidden;contain:strict;';
document.body.append(cmMirror);
let cmMirrorFor = '';
function cmAutosize() {
  const w = cmText.clientWidth;
  if (!w) return;
  if (cmMirrorFor !== cmText.className + w) {  // 字体等样式照抄一次(宽度变了再抄)
    const cs = getComputedStyle(cmText);
    for (const k of ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'letterSpacing', 'lineHeight', 'boxSizing', 'whiteSpace', 'wordBreak',
      'overflowWrap', 'tabSize', 'paddingTop', 'paddingBottom', 'paddingLeft', 'paddingRight',
      'borderTopWidth', 'borderBottomWidth', 'borderLeftWidth', 'borderRightWidth', 'borderTopStyle', 'borderBottomStyle', 'borderLeftStyle', 'borderRightStyle'])
      cmMirror.style[k] = cs[k];
    cmMirror.style.width = w + 'px';
    cmMirrorFor = cmText.className + w;
  }
  cmMirror.value = cmText.value;
  const h = Math.min(cmMirror.scrollHeight, innerHeight * 0.4) + 'px';
  if (cmText.style.height !== h) cmText.style.height = h;
}
// 草稿存本机:停手 300ms 再写,不是每个字都写一次 localStorage(同步操作,也会拖慢打字)
let cmSaveT = null;
function cmSaveDraft(now) {
  clearTimeout(cmSaveT);
  const sid = cm.sid, v = cmText.value;
  const save = () => { if (sid) localSet(draftKey(sid), v); };
  if (now) save(); else cmSaveT = setTimeout(save, 300);
}
addEventListener('pagehide', () => cmSaveDraft(true));
document.addEventListener('visibilitychange', () => { if (document.hidden) cmSaveDraft(true); });
$('#dsh-archived button').addEventListener('click', async () => {
  const sid = cm.sid;
  const result = await post(`/api/dsh/${sid}/unarchive`, {}).catch(() => ({ error: '网络错误' }));
  if (result.error) toast(result.error, 4000);
  if (state.sid === sid) loadSession(false, true);
});

function renderDshInputs(ds) {
  $('#dsh-archived').hidden = !ds?.archived;
  const box = $('#dsh-inputs'), requests = ds?.requests || [];
  box.hidden = !requests.length;
  // Keep drafts and focus when another request arrives or disappears.
  if (box.dataset.sid !== cm.sid) {
    box.replaceChildren();
    box.dataset.sid = cm.sid;
  }
  const cards = new Map([...box.children].map(card => [card.dataset.event, card]));
  for (const { eventId, event, request, arguments: args } of requests) {
    let card = cards.get(eventId);
    cards.delete(eventId);
    if (!card) {
      card = document.createElement('section');
      card.dataset.event = eventId;
      card.innerHTML = dshRequestHTML(event, request, eventId);
      box.append(card);
    }
    const pre = $('pre', card);
    if (pre.hidden && args != null) {
      pre.textContent = typeof args === 'string' ? args : JSON.stringify(args, null, 2);
      pre.hidden = false;
    }
  }
  for (const card of cards.values()) card.remove();
}

function dshRequestHTML(event, request, eventId) {
  const tool = '<pre hidden></pre>';
  let content;
  if (event === 'approval/request') {
    const reason = request.displayReason?.['zh-CN'] || request.reason || request.displayReason?.en;
    content = `<strong>请求使用 ${esc(request.toolName)}</strong><p>${esc(reason)}</p>${tool}
      <button data-answer="rejected">拒绝</button>
      <button class="primary" data-answer="allowed-once">仅允许这一次</button>`;
  } else {
    content = request.questions.map((q, i) => {
      const intent = q.intent?.kind === 'approval' ? q.intent : null;
      const choices = (q.options || []).filter(o => !intent || [intent.approve, intent.reject].includes(o.label));
      return `<fieldset><legend>${esc(q.question)}</legend>${q.detail ? `<p>${esc(q.detail)}</p>` : ''}
        ${choices.map(o => `<label><input type="${q.multiSelect ? 'checkbox' : 'radio'}" name="${esc(eventId)}-${i}"
          value="${esc(o.label)}"> ${esc(o.label)} ${esc(o.description)}</label>`).join('')}
        ${intent ? '' : '<textarea rows="2" placeholder="输入自己的回答"></textarea>'}</fieldset>`;
    }).join('') + tool + '<button class="primary" data-answer="questions">提交选择</button>';
  }
  return content;
}

$('#dsh-inputs').addEventListener('click', async e => {
  const button = e.target.closest('[data-answer]');
  if (!button) return;
  const sid = cm.sid, card = button.closest('section');
  const value = button.dataset.answer === 'questions' ? [...card.querySelectorAll('fieldset')].map(field => ({
    selected: [...field.querySelectorAll('input:checked')].map(el => el.value),
    custom: $('textarea', field)?.value || '',
  })) : button.dataset.answer;
  card.querySelectorAll('button').forEach(el => el.disabled = true);
  const result = await post(`/api/dsh/${sid}/answer`, { eventId: card.dataset.event, value })
    .catch(() => ({ error: '网络错误，请检查请求是否仍在等待' }));
  if (result.error) {
    toast(result.error, 4000);
    card.querySelectorAll('button').forEach(el => el.disabled = false);
  }
  if (state.sid === sid) loadSession(false, true);
});

function renderComposer() {
  const box = $('#composer');
  const show = !!state.data && !state.data.meta?.fork && !$('#view').hidden && !$('#view').matches('.file, .stars, .summary');
  box.hidden = !show;
  if (!show) { closeMenuReader(); return; }
  const sid = state.data.meta.id;
  if (cm.sid !== sid) {  // 换了会话:先把上一个会话没存完的草稿存掉,再放回这个会话的草稿
    closeMenuReader();
    if (cmSaveT) cmSaveDraft(true);
    sg.info = null; sg.sid = null; sgClose(); loadSessionCli(sid); $('#cm-info').hidden = true;
    cm.sid = sid; cm.err = ''; cm.sentAt = 0; cm.note = ''; cm.queue = [];
    cmText.value = localGet(draftKey(sid), ''); cmAutosize();
    loadQueue(sid);
  }
  renderMainQuotes();
  const t = tv.bySid.get(sid), ds = state.data.dsh;
  renderDshInputs(ds);
  const scr = ds ? { busy: ds.running, ready: ds.online } : t?.screen;
  const tcli = t?.cli || state.data.meta.cli || 'claude', who = cliName(tcli);
  const canSteer = tcli === 'claude' || !!cliInfo(tcli)?.steer;
  const owner = !t && !state.data.pending && state.data.owner;
  const blocked = (!!owner && !owner.job) || (ds && (!ds.online || ds.pending?.length));
  if (ds?.queue) cm.queue = ds.queue;
  cmText.disabled = blocked;
  $('#cm-add-file').disabled = blocked || cm.sending || !state.data.meta.cwd;
  renderChatTransfers();
  $('#cm-stop').hidden = !scr?.busy;
  const busy = !!scr?.busy && !scr?.menu;  // 回答中:发出去的消息先排队,要插进当前回答就点排队那条的"引导"
  const shortcut = appearance.sendKey();
  cm.canSteer = busy && canSteer && !blocked; cm.who = who;
  $('#cm-send').textContent = busy || cm.queue.length ? '排队' : '发送';
  $('#cm-send').title = busy || cm.queue.length ? `等 ${who} 答完再发（${shortcut}）` : `发送（${shortcut}）`;
  $('#cm-drafts').textContent = cm.drafts.length ? `草稿箱 ${cm.drafts.length}` : '草稿箱';
  renderQueue();
  renderModelChip();
  const st = $('#cm-status');
  let msg, warn = false;
  if (blocked) { msg = esc(ds ? (ds.error || (ds.requests?.length ? 'DSH 正在等待你的选择 ↑' : '正在获取 DSH 请求，若未显示可打开 DSH Web。')) : owner.message); warn = true; }
  else if (cm.sending) msg = '发送中…';
  else if (cm.err) { msg = esc(cm.err); warn = true; }
  else if (scr?.menu) { msg = `${esc(who)} 在等你选择 ↑`; warn = true; }
  else if (scr?.busy) msg = `<span class="dot live"></span>${esc(who)} 正在回答 · 发出的消息先排队` + (canSteer ? ',点排队那条的"引导"可以马上插进当前回答' : '');
  else if (cm.sentAt && Date.now() - cm.sentAt < 6000) msg = esc(cm.note || '已发送');
  else if (ds) msg = ds.blank ? '发送首条消息后，DSH Web 才会在项目中列出此会话' : 'DSH · 可以发送消息';
  else if (!t) msg = owner?.job ? '发送后接入 cc 后台会话' : `未运行 · 发送第一条消息时以 <code>${resumeCmd()}</code> 在后台启动 ${esc(who)}`;
  else if (scr && !scr.ready) msg = `${esc(who)} 还没准备好(启动中?)`;
  else msg = `<span class="dot live"></span>运行中 · ${esc(t.name)}`;
  st.innerHTML = msg; st.classList.toggle('warn', warn); st.title = st.textContent;
  $('#cm-term').textContent = ds ? '在 DSH Web 打开此会话' : panelShown('terminal') ? '收起终端' : '打开终端';
  if (ds) {
    $('#cm-term').removeAttribute('aria-expanded');
    $('#cm-term').removeAttribute('aria-controls');
  } else {
    $('#cm-term').setAttribute('aria-expanded', String(panelShown('terminal')));
    $('#cm-term').setAttribute('aria-controls', 'dock');
  }
  $('#cm-term').title = ds ? '在 DSH Web 中使用模型设置、权限确认和插件' : '打开 / 收起终端(Ctrl/⌘+J)';
  const menu = scr?.menu, mel = $('#cm-menu');
  const free = menu ? menu.options.findIndex(o => FREE_RE.test(o.text)) : -1;
  const multi = !!menu?.options.some(o => MULTI_RE.test(o.text));
  cmText.placeholder = free >= 0 ? (multi ? '自己填一项:输入后 Enter,会勾上这一项(再点 Next / Submit)' : '或者输入自己的答案,Enter 发送')
    : `给 ${who} 发消息…（${shortcut} 发送，${shortcut === 'Enter' ? 'Shift+Enter' : 'Enter'} 换行）`;
  cmText.enterKeyHint = shortcut === 'Enter' ? 'send' : 'enter';
  if (menu && free >= 0 && !blocked && !cm.sending && !cm.err) st.textContent = 'cc 在问你 ↑ 点一个选项,或在下面输入自己的答案';
  if (!menu) closeMenuReader();
  if (menu && (mel.hidden || mel.dataset.head !== menu.head)) mel.scrollTop = 0;
  mel.hidden = !menu;
  if (menu) {
    mel.dataset.head = menu.head;
    mel.dataset.revision = menu.revision || '';
    setHTML(mel, menuHTML(menu, { free, multi, who }));
  }
}
// ---------- 模型 / 思考强度 / 斜杠命令候选 ----------
// 输入框底栏的按钮显示这个会话现在的模型和强度,点开选;也可以输入 /model、/effort。
// 在 cc 里直接发 "/model xxx" "/effort xxx" 会存成 cc 全局的默认(影响以后所有会话),
// 所以这两个命令由网页处理:服务器走 cc 的 /model 菜单按 s(只用于本会话),codex 则带新参数接着这个会话。
// 输入 / 开头时弹出候选:命令(含 cc 的 skill);/model 后面是模型,/effort 后面是强度。↑↓ 选,Tab / Enter 确认,Esc 关。
const sg = { info: null, sid: null, items: [], i: 0, mode: null, open: false, busy: false };
const EFFORT_ZH = { low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高', ultra: '极限', minimal: '最少' };
async function loadSessionCli(sid) {
  const r = await api(`/api/sessions/${sid}/cli`).catch(() => null);
  if (r && !r.error && sid === state.data?.meta.id) { sg.info = r; sg.sid = sid; renderModelChip(); syncSideModels(); }
}
function curModel() {  // 正在运行的终端记着自己的模型 / 强度;没在运行时是下次启动要用的
  const t = tv.bySid.get(state.data?.meta.id), i = sg.info;
  if (!i) return {};
  return { model: t ? t.model : i.model, effort: t ? t.effort : i.effort };
}
const modelLabel = id => sg.info?.models.find(m => m.id === id)?.label || id;
function renderModelChip() {
  const b = $('#cm-model'), i = sg.info;
  const ok = !!i && i.cli !== 'agy' && sg.sid === state.data?.meta.id;
  b.hidden = !ok;
  if (!ok) return;
  const { model, effort } = curModel();
  setHTML(b, `<span class="mi">◆</span>${esc(model ? modelLabel(model) : '默认模型')}<span class="dotsep">·</span>` +
    `${esc(effort || '默认强度')}<span class="car">▾</span>`);
}
function sgItems(text) {
  const i = sg.info;
  if (!i) return null;
  let m = /^\/model\s+(\S*)$/.exec(text);
  if (m && i.cli !== 'agy') {
    const kw = m[1].toLowerCase(), cur = curModel().model;
    return { mode: 'model', items: i.models.filter(x => !kw || (x.id + ' ' + x.label).toLowerCase().includes(kw))
      .map(x => ({ kind: 'model', v: x.id, title: x.label, desc: x.id, on: x.id === cur })) };
  }
  m = /^\/effort\s+(\S*)$/.exec(text);
  if (m && i.cli !== 'agy') {
    const kw = m[1].toLowerCase(), cur = curModel();
    const mod = i.models.find(x => x.id === cur.model);
    return { mode: 'effort', items: (mod?.efforts || i.efforts).filter(e => !kw || e.startsWith(kw))
      .map(e => ({ kind: 'effort', v: e, title: e, desc: EFFORT_ZH[e] || '', on: e === cur.effort })) };
  }
  m = /^\/([^\s/]*)$/.exec(text);
  if (m) {
    const kw = m[1].toLowerCase();
    const list = i.commands.filter(c => c.name.slice(1).toLowerCase().startsWith(kw))
      .concat(kw ? i.commands.filter(c => !c.name.slice(1).toLowerCase().startsWith(kw) && (c.name + ' ' + c.desc).toLowerCase().includes(kw)) : []);
    return { mode: 'cmd', items: list.slice(0, 40).map(c => ({ kind: 'cmd', v: c.name, title: c.name, skill: c.skill,
      desc: i.info_cmds?.includes(c.name) ? `${c.desc} · 结果显示在这里` : c.desc })) };
  }
  return null;
}
function sgUpdate() {
  if (sg.mode === 'picker') return;
  const r = state.data && !cmText.disabled ? sgItems(cmText.value) : null;
  if (!r || !r.items.length) return sgClose();
  const same = sg.open && sg.mode === r.mode;
  Object.assign(sg, { open: true, mode: r.mode, items: r.items, i: same ? Math.min(sg.i, r.items.length - 1) : Math.max(0, r.items.findIndex(x => x.on)) });
  sgRender();
}
function sgOpenPicker() {  // 底栏按钮:模型列表 + 强度
  if (!sg.info) return;
  if (sg.open && sg.mode === 'picker') return sgClose();
  const cur = curModel(), mod = sg.info.models.find(x => x.id === cur.model);
  const items = sg.info.models.map(x => ({ kind: 'model', v: x.id, title: x.label, desc: x.id, on: x.id === cur.model }))
    .concat((mod?.efforts || sg.info.efforts).map(e => ({ kind: 'effort', v: e, title: e, desc: EFFORT_ZH[e] || '', on: e === cur.effort })));
  Object.assign(sg, { open: true, mode: 'picker', items, i: Math.max(0, items.findIndex(x => x.on)) });
  sgRender();
}
function sgClose() { sg.open = false; sg.mode = null; $('#cm-sg').hidden = true; }
function sgRender() {
  const box = $('#cm-sg'), who = cliName(sg.info?.cli);
  box.hidden = false;
  const row = (x, k) => `<div class="sg-it${k === sg.i ? ' on' : ''}${x.on ? ' cur' : ''}" data-k="${k}" role="option">` +
    `<span class="sg-t">${esc(x.title)}</span>${x.skill ? '<span class="sg-tag">skill</span>' : ''}<span class="sg-d">${esc(x.desc)}</span>` +
    `${x.on ? '<span class="sg-ck">✓ 当前</span>' : ''}</div>`;
  let h;
  if (sg.mode === 'picker') {
    const ms = sg.items.map((x, k) => [x, k]).filter(([x]) => x.kind === 'model'), es = sg.items.map((x, k) => [x, k]).filter(([x]) => x.kind === 'effort');
    h = `<div class="sg-h">模型 <small>只对这个会话 · 也会记成 ${esc(who)} 新会话的默认</small></div>` + ms.map(([x, k]) => row(x, k)).join('') +
      `<div class="sg-h">思考强度</div><div class="sg-effs">` + es.map(([x, k]) =>
        `<button class="sg-eff${k === sg.i ? ' on' : ''}${x.on ? ' cur' : ''}" data-k="${k}" title="${esc(x.desc)}">${esc(x.title)}</button>`).join('') + '</div>';
  } else {
    const head = { cmd: `${esc(who)} 的命令`, model: '选模型(只对这个会话)', effort: '选思考强度(只对这个会话)' }[sg.mode];
    h = `<div class="sg-h">${head}<small>↑↓ 选择 · Tab / Enter 确认 · Esc 关闭</small></div>` + sg.items.map(row).join('');
  }
  if (sg.busy) h += '<div class="sg-busy">切换中…</div>';
  setHTML(box, h);
  box.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
}
async function sgAccept(k = sg.i) {
  const x = sg.items[k];
  if (!x) return;
  if (x.kind === 'cmd') {
    cmText.value = x.v + ' '; cmAutosize(); cmSaveDraft(); cmText.focus();
    if (x.v === '/model' || x.v === '/effort') sgUpdate(); else sgClose();
    return;
  }
  const fromText = sg.mode !== 'picker';
  await applyModel(x.kind === 'model' ? { model: x.v } : { effort: x.v });
  if (fromText) { cmText.value = ''; cmAutosize(); cmSaveDraft(true); }
}
async function applyModel(body) {
  const sid = state.data?.meta.id;
  if (!sid || sg.busy) return;
  sg.busy = true; if (sg.open) sgRender();
  const r = await post(`/api/sessions/${sid}/model`, body).catch(() => ({ error: '网络错误' }));
  sg.busy = false; sgClose();
  if (r.error) return toast(r.error, 3000);
  const what = body.model ? modelLabel(body.model) : `思考强度 ${body.effort}`;
  toast(r.applied === 'later' ? `已选 ${what},下次启动这个会话时生效` : r.applied === 'restart' ? `已换成 ${what}(重新接上了这个会话)` : `已换成 ${what}(只对这个会话)`, 2200);
  await loadTerms(); await loadSessionCli(sid);
  if (r.applied === 'restart') setTimeout(loadTerms, 2500);
}
// /usage、/status、/cost、/context…:命令行里是要按 Esc 才关的面板,或只打印在终端里,网页看不到。
// 网页发这些命令时由服务器代办(发出去、抓下内容、关掉面板),结果显示在输入框上方。
const INFO_ZH = { '/usage': '用量', '/status': '状态', '/cost': '花费', '/stats': '统计', '/context': '上下文' };
async function runInfo(cmd) {
  const sid = state.data?.meta.id, box = $('#cm-info');
  if (!sid) return;
  box.hidden = false;
  setHTML(box, `<div class="ci-h"><b>${esc(cmd)}</b><span class="muted">正在读取…</span><span class="sp"></span><button class="x" data-close>✕</button></div>`);
  const r = await post(`/api/sessions/${sid}/info`, { cmd }).catch(() => ({ error: '网络错误' }));
  if (state.data?.meta.id !== sid) return;
  if (r.error) { box.hidden = true; return toast(r.error, 3000); }
  const rows = r.items.map(x => {
    const pct = /^(\d+(?:\.\d+)?)%\s*(used|left)/.exec(x.v), used = pct ? (pct[2] === 'used' ? +pct[1] : 100 - +pct[1]) : null;
    return `<div class="ci-row"><span class="k">${esc(x.k)}</span><span class="v">${esc(x.v)}` +
      (used != null ? `<i class="ci-bar"><i style="width:${Math.min(100, used)}%"></i></i>` : '') + '</span></div>';
  }).join('');
  setHTML(box, `<div class="ci-h"><b>${esc(cmd)}</b><span class="muted">${esc(INFO_ZH[cmd] || '')} · ${esc(cliName(sg.info?.cli))}</span>` +
    `<span class="sp"></span><button class="link" data-copy-info title="复制原文">复制</button><button class="x" data-close title="关闭">✕</button></div>` +
    (rows ? `<div class="ci-rows">${rows}</div>` : '') +
    `<details${rows ? '' : ' open'}><summary>原文</summary><pre>${esc(r.text)}</pre></details>`);
  box.dataset.text = r.text;
}
$('#cm-info').addEventListener('click', async e => {
  const box = $('#cm-info');
  if (e.target.closest('[data-close]')) box.hidden = true;
  else if (e.target.closest('[data-copy-info]')) { await navigator.clipboard?.writeText(box.dataset.text || '').catch(() => {}); toast('已复制'); }
});
// 发送 "/model xxx" "/effort xxx":网页处理;不带参数就打开候选
async function slashIntercept(text) {
  const i = sg.info, t = text.trim();
  if (i?.info_cmds?.includes(t)) {
    runInfo(t);
    cmText.value = ''; cmAutosize(); cmSaveDraft(true); sgClose();
    return true;
  }
  if (!i || i.cli === 'agy') return false;
  let m = /^\/model(?:\s+(\S+))?(?:\s+(\S+))?$/.exec(t);
  const e = /^\/effort(?:\s+(\S+))?$/.exec(t);
  if (!m && !e) return false;
  const arg = (m ? m[1] : e[1]) || '';
  if (!arg) { cmText.value = (m ? '/model ' : '/effort '); cmAutosize(); sgUpdate(); return true; }
  const body = {};
  if (m) {
    const kw = arg.toLowerCase();
    const mod = i.models.find(x => x.id === arg) || i.models.find(x => (x.id + ' ' + x.label).toLowerCase().includes(kw));
    if (!mod) { toast(`没有 ${arg} 这个模型`, 2500); return true; }
    body.model = mod.id;
    if (m[2]) body.effort = m[2].toLowerCase();
  } else body.effort = arg.toLowerCase();
  await applyModel(body);
  cmText.value = ''; cmAutosize(); cmSaveDraft(true);
  return true;
}
function sgKey(e) {
  if (!sg.open || e.isComposing || e.keyCode === 229) return false;
  const n = sg.items.length;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    sg.i = (sg.i + (e.key === 'ArrowDown' ? 1 : -1) + n) % n; sgRender();
  } else if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
    // 命令候选里 Enter:输入的已经是完整命令(如 /compact)就直接发送
    if (e.key === 'Enter' && sg.mode === 'cmd' && sg.items.some(x => x.v === cmText.value.trim()) && !['/model', '/effort'].includes(cmText.value.trim())) {
      sgClose(); return false;
    }
    sgAccept();
  } else if (e.key === 'Escape') sgClose();
  else return false;
  e.preventDefault(); e.stopPropagation();
  return true;
}
$('#cm-sg').addEventListener('mousedown', e => e.preventDefault());  // 点候选时输入框不失焦
$('#cm-sg').addEventListener('click', e => { const el = e.target.closest('[data-k]'); if (el) sgAccept(+el.dataset.k); });
$('#cm-model').addEventListener('click', () => { sgOpenPicker(); });
document.addEventListener('mousedown', e => { if (sg.open && !e.target.closest('#cm-sg, #cm-model, #cm-text')) sgClose(); });

// ---------- 选择菜单 / 提问 ----------
// 权限确认、/model 这类菜单:一列选项,点一下 = 在终端里移过去回车。
// cc 一次问几个问题时(AskUserQuestion):上面是题目标签,点标签切到那一题(终端里的 ←/→),
// 答过的题可以回去改,之前选的答案带 ✓;最后一页"检查答案"列出每题的答案,点某一题回去改。
const OPT_RE = /^(\d+)\.\s+(?:\[(.)\]\s+)?(.*)$/;
// 直接移动同一份菜单。切题、勾选和服务器刷新在展开前后保持一致。
const menuReader = document.createElement('dialog');
menuReader.id = 'menu-reader';
menuReader.setAttribute('aria-label', '完整选项');
document.body.append(menuReader);
function closeMenuReader() {
  if (menuReader.open) menuReader.close();
  if (menuReader.firstChild) $('#dsh-inputs').after(menuReader.firstChild);
}
menuReader.addEventListener('close', () => { if (!menuReader.open) closeMenuReader(); });
menuReader.addEventListener('click', e => { if (e.target === menuReader) closeMenuReader(); });
function menuHTML(menu, { free, multi, who }) {
  const tabs = menu.tabs || [], cur = tabs.findIndex(t => t.cur);
  const review = tabs[cur]?.submit || /^Review your answers/m.test(menu.head);
  const lines = (menu.head || '').split('\n').filter(Boolean);
  let h = `<div class="mq-bar"><b>${esc(who)} · ${review ? '检查答案' : '等待选择'}</b>
    <button type="button" data-expand><span>展开查看</span><span>收起</span></button></div>`;
  if (tabs.length) {
    const done = tabs.filter(t => t.done).length, total = tabs.filter(t => !t.submit).length;
    h += `<div class="mq-tabs"><span class="mq-prog">${done}/${total}</span>` + tabs.map((t, i) =>
      `<button class="mq-tab${t.cur ? ' cur' : ''}${t.done ? ' done' : ''}${t.submit ? ' submit' : ''}" data-tab="${i}" ` +
      `title="${t.submit ? '检查答案并提交' : t.done ? '已回答 · 点击回去修改' : '未回答'}">` +
      `<span class="mq-dot">${t.submit ? '✓' : t.done ? '✓' : i + 1}</span>${esc(t.submit ? '提交' : t.label)}</button>`).join('') + '</div>';
  }
  if (review) {  // 检查答案:● 问题 / → 答案
    const qa = [];
    let warn = '';
    for (const x of lines) {
      if (/^●/.test(x)) qa.push({ q: x.replace(/^●\s*/, ''), a: [] });
      else if (/^→/.test(x) && qa.length) qa.at(-1).a.push(x.replace(/^→\s*/, ''));
      else if (/^⚠/.test(x)) warn = x.replace(/^⚠\s*/, '');
      else if (qa.length) {
        const item = qa.at(-1);
        if (item.a.length) item.a[item.a.length - 1] += ' ' + x;
        else item.q += ' ' + x;
      }
    }
    h += `<div class="mq-q">检查答案</div>` + (warn ? `<div class="mq-warn">⚠ 还有问题没回答</div>` : '');
    // 检查页只列答过的题,顺序和标签一致:第 k 条对应第 k 个答过的标签
    const answered = tabs.map((t, i) => t.done && !t.submit ? i : -1).filter(i => i >= 0);
    h += '<div class="mq-review">' + qa.map((r, k) => {
      const i = qa.length === answered.length ? answered[k] : -1;
      return `<button class="mq-ans"${i >= 0 ? ` data-tab="${i}" title="回去修改"` : ' disabled'}><span class="q">${esc(r.q)}</span>` +
        `<span class="a">${esc(r.a.join('、'))}</span><span class="ed">修改</span></button>`;
    }).join('') + '</div>';
    const un = tabs.filter(t => !t.done && !t.submit);
    if (un.length) h += `<div class="mq-un">未回答:${un.map(t => `<button class="link" data-tab="${tabs.indexOf(t)}">${esc(t.label)}</button>`).join('、')}</div>`;
  } else if (lines.length) h += `<div class="mq-q">${esc(lines.join('\n'))}</div>`;
  if (tabs.length && !review) h += `<div class="mq-kind">${multi ? '多选 · 可以选几项,选好后点"下一步"' : '单选 · 点一项就选定'}</div>`;
  h += '<div class="mq-opts">' + menu.options.map((o, i) => {
    if (i === free) return '';  // 自己填答案:用下面的输入框
    const m = OPT_RE.exec(o.text);
    if (!m) {  // 不带序号的一项:多选题下面的 Next
      const next = /^next$/i.test(o.text.trim());
      return `<button class="mq-act${o.sel ? ' sel' : ''}" data-i="${i}">${esc(next ? '下一步 →' : o.text)}${o.desc ? `<small>${esc(o.desc)}</small>` : ''}</button>`;
    }
    const [, n, box, label] = m, checked = box && box !== ' ';
    const chat = /^chat about this$/i.test(label.trim());
    const mark = box != null ? `<span class="mq-box${checked ? ' on' : ''}">${checked ? '✓' : ''}</span>` : `<span class="mq-num">${n}</span>`;
    return `<button class="mq-opt${o.sel ? ' sel' : ''}${o.chosen || checked ? ' chosen' : ''}${chat ? ' chat' : ''}" data-i="${i}">` +
      `${mark}<span class="mq-t"><span class="mq-l">${esc(chat ? '换个方式:直接跟 ' + who + ' 聊' : label)}</span>` +
      `${o.desc ? `<small>${esc(o.desc)}</small>` : ''}</span>${o.chosen ? '<span class="mq-ck" title="之前选的答案">✓ 已选</span>' : ''}</button>`;
  }).join('') + '</div>';
  const tip = free >= 0 ? '✎ 可在会话输入框里写自己的答案' : menu.foot || '';
  const prev = cur > 0 ? `<button data-tab="${cur - 1}" title="上一题(终端里的 ←)">‹ 上一题</button>` : '';
  const next = cur >= 0 && cur < tabs.length - 1 ? `<button data-tab="${cur + 1}" title="下一题(终端里的 →)">${tabs[cur + 1].submit ? '去提交' : '下一题'} ›</button>` : '';
  h += `<div class="mq-foot"><span class="mq-tip">${esc(tip)}</span><span class="sp"></span>${prev}${next}` +
    `<button class="mq-cancel" data-key="Escape" title="相当于在终端里按 Esc">取消</button></div>`;
  return h;
}
async function cmKeys(body) {
  const sid = state.data?.meta.id; if (!sid) return;
  const r = await post(`/api/sessions/${sid}/keys`, body).catch(() => ({ error: '网络错误' }));
  if (r.error && sid === cm.sid) { closeMenuReader(); toast(r.error, 2500); }
  setTimeout(loadTerms, 250); setTimeout(loadTerms, 1200);  // 菜单 / 回答状态尽快刷新
}
function renderQueue() {
  const q = $('#cm-queue');
  q.hidden = !cm.queue.length;
  if (!cm.queue.length) return setHTML(q, '');
  const who = cm.who || 'cc';
  setHTML(q, `<div class="qh">排队中 ${cm.queue.length} 条 · ${esc(who)} 答完后按顺序发送</div>` + cm.queue.map((it, i) =>
    `<div class="qit" data-id="${esc(it.id)}"><span class="qn">#${i + 1}</span><span class="qt">${esc(it.text)}</span>` +
    (cm.canSteer && !it.steering ? `<button class="qb steer" data-act="steer" title="不等了:马上插进 ${esc(who)} 正在进行的回答">引导</button>` : '') +
    (it.attachments ? '<button class="qb" data-act="drop" title="删除这条待发消息及附件">✕</button>' :
      `<button class="qb" data-act="edit" title="拿回输入框修改(输入框里有字时放进草稿箱)">✎</button>` +
      '<button class="qb" data-act="cancel" title="撤回到输入框或草稿箱">✕</button>') + '</div>').join(''));
}
async function loadQueue(sid) {
  const r = await api(`/api/queue/${sid}`).catch(() => null);
  if (r && !r.error && cm.sid === sid) {
    cm.queue = r.queue || [];
    if (state.data?.dsh) state.data.dsh.queue = cm.queue;
    renderComposer();
  }
}
async function loadDrafts() {
  const r = await api('/api/drafts').catch(() => null);
  if (!r) return;
  cm.drafts = r.drafts || [];
  renderComposer(); if (!$('#drafts').hidden) renderDrafts();
}
// 撤回 / 编辑 / 草稿拿出来的文字:输入框空着就放进去;已经有字就存进草稿箱,弹窗说一声
async function returnText(text, what) {
  if (!cmText.value.trim()) {
    cmText.value = text; cmAutosize(); cmSaveDraft(true);
    cmText.focus(); cmText.setSelectionRange(text.length, text.length);
    return true;
  }
  const r = await post('/api/drafts', { op: 'add', text, sid: cm.sid, title: state.data?.meta.title || '' }).catch(() => null);
  if (!r || r.error) { toast(r?.error || '网络错误,没能存进草稿箱', 3000); return false; }
  cm.drafts = r.drafts; renderComposer();
  $('#cm-pop-text').textContent = `输入框里已经有内容,${what}的这条消息临时放到了草稿箱。`;
  $('#cm-pop').hidden = false; $('#cm-pop-ok').focus();
  return true;
}
$('#cm-queue').addEventListener('click', async e => {
  const b = e.target.closest('.qb'); if (!b) return;
  const id = b.closest('.qit').dataset.id, sid = cm.sid, steer = b.dataset.act === 'steer';
  b.disabled = true;
  const r = await post(`/api/queue/${sid}/${steer ? 'steer' : 'remove'}`, { id }).catch(() => null);
  b.disabled = false;
  if (!r || r.error) return toast(r?.error || '网络错误', 2500);
  if (cm.sid === sid) {
    cm.queue = r.queue;
    if (state.data?.dsh) state.data.dsh.queue = cm.queue;
    renderComposer();
  }
  if (!r.item) return toast('这条刚刚已经发出去了', 2500);
  if (steer) {
    toast(r.steered ? '已插进当前回答(引导)' : '已发送', 1800);
    loadTerms(); setTimeout(loadTerms, 1500);
    return;
  }
  if (b.dataset.act === 'drop') return toast('已删除待发消息');
  returnText(r.item.text, b.dataset.act === 'edit' ? '要编辑' : '撤回');
});
$('#cm-pop-ok').addEventListener('click', () => { $('#cm-pop').hidden = true; cmText.focus(); });
$('#cm-pop-open').addEventListener('click', () => { $('#cm-pop').hidden = true; openDrafts(); });

// ---------- 草稿箱 ----------
const dr = { editing: null };
function openDrafts() { $('#drafts').hidden = false; loadDrafts(); renderDrafts(); $('#dr-search').focus(); }
function closeDrafts() { $('#drafts').hidden = true; dr.editing = null; }
function renderDrafts() {
  const kw = $('#dr-search').value.trim().toLowerCase();
  const list = cm.drafts.filter(d => !kw || (d.text + ' ' + (d.title || '')).toLowerCase().includes(kw));
  $('#dr-list').innerHTML = (dr.editing === 'new' ? `<div class="dr-item" data-id="new"><textarea placeholder="写点什么…"></textarea>
      <div class="da"><button data-act="cancel">取消</button><button class="primary" data-act="save">保存</button></div></div>` : '') +
    (list.map(d => `<div class="dr-item" data-id="${esc(d.id)}">
      <div class="dm"><span>${esc(fmtTime(d.updated))}</span>${d.title ? `<span title="来自这个会话">· ${esc(d.title)}</span>` : ''}<span class="sp"></span></div>
      ${dr.editing === d.id ? `<textarea>${esc(d.text)}</textarea>
        <div class="da"><button data-act="cancel">取消</button><button class="primary" data-act="save">保存</button></div>`
        : `<div class="dt">${esc(d.text)}</div>
        <div class="da"><button class="danger" data-act="del">删除</button><button data-act="edit">编辑</button>${state.data ? '<button class="primary" data-act="use" title="放回输入框,从草稿箱里拿走">放回输入框</button>' : ''}</div>`}
    </div>`).join('') || (dr.editing === 'new' ? '' : `<div class="hint">${kw ? '没有匹配的草稿' : '草稿箱是空的'}</div>`));
  $('#dr-list textarea')?.focus();
}
async function draftOp(body) {
  const r = await post('/api/drafts', body).catch(() => null);
  if (!r || r.error) { toast(r?.error || '网络错误', 2500); return null; }
  cm.drafts = r.drafts; renderComposer(); renderDrafts();
  return r;
}
$('#dr-list').addEventListener('click', async e => {
  const b = e.target.closest('button[data-act]'); if (!b) return;
  const item = b.closest('.dr-item'), id = item.dataset.id, act = b.dataset.act;
  const d = cm.drafts.find(x => x.id === id);
  if (act === 'edit') { dr.editing = id; renderDrafts(); }
  else if (act === 'cancel') { dr.editing = null; renderDrafts(); }
  else if (act === 'save') {
    const text = item.querySelector('textarea').value;
    if (!text.trim()) return toast('草稿是空的');
    dr.editing = null;
    await draftOp(id === 'new' ? { op: 'add', text, sid: cm.sid, title: state.data?.meta.title || '' } : { op: 'update', id, text });
  } else if (act === 'del') {
    if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = '确定删除?'; setTimeout(() => { b.dataset.sure = ''; b.textContent = '删除'; }, 3000); return; }
    await draftOp({ op: 'delete', id });
  } else if (act === 'use' && d) {
    if (cmText.value.trim()) {  // 输入框里有字:互换,原来的存成一条新草稿
      const cur = cmText.value;
      if (!await draftOp({ op: 'add', text: cur, sid: cm.sid, title: state.data?.meta.title || '' })) return;
      toast('输入框原来的内容存成了一条新草稿', 2500);
    }
    if (!await draftOp({ op: 'delete', id })) return;
    cmText.value = ''; returnText(d.text, '');
    closeDrafts();
  }
});
$('#dr-new').addEventListener('click', () => { dr.editing = 'new'; renderDrafts(); });
$('#dr-search').addEventListener('input', renderDrafts);
$('#dr-close').addEventListener('click', closeDrafts);
$('#drafts').addEventListener('click', e => { if (e.target.id === 'drafts') closeDrafts(); });
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (!$('#cm-pop').hidden) { $('#cm-pop').hidden = true; return; }
  if (!$('#drafts').hidden && !e.target.closest?.('#dr-list textarea')) closeDrafts();
});
$('#cm-drafts').addEventListener('click', openDrafts);
$('#cm-save').addEventListener('click', async () => {
  const text = cmText.value;
  if (!text.trim()) return toast('输入框是空的');
  const r = await draftOp({ op: 'add', text, sid: cm.sid, title: state.data?.meta.title || '' });
  if (r) { cmText.value = ''; cmAutosize(); cmSaveDraft(true); toast('已存进草稿箱'); }
});

async function sendMsg(mode = 'queue') {
  const rawText = cmText.value;
  if (cm.sending || !state.data || cmText.disabled) return;
  const sid = state.data.meta.id, id = crypto.randomUUID?.() || String(Math.random()).slice(2) + Date.now();
  if (fileTransfers.pending(sid)) return toast('请等文件就绪，或移除未传完的文件');
  const entries = fileTransfers.ready(sid);
  const quotes = mainQuotes.get(sid) || [];
  if (!rawText.trim() && !entries.length && !quotes.length) return;
  if (entries.length && tv.bySid.get(sid)?.screen?.menu) return toast('请先完成终端里的选择，再发附件');
  if (!entries.length && !quotes.length && await slashIntercept(rawText)) return;
  const text = quotes.length ? formatQuotesPrompt(quotes, rawText) : rawText;
  const uploads = entries.filter(row => row.token).map(row => row.token);
  const files = entries.filter(row => row.path).map(row => row.path);
  const action = entries.length ? 'send-with-files' : 'send';
  cm.sending = sid; cm.err = ''; renderComposer();
  let r = null;
  for (let i = 0; i < 3 && !r; i++) {  // 网络断了就用同一个 id 重发:服务器认得,不会输入两遍
    r = await api(`/api/sessions/${sid}/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, id, mode, uploads, files }) }, 45000).catch(() => null);
    if (!r) await new Promise(ok => setTimeout(ok, 1000 * (i + 1)));
  }
  const sentSid = cm.sending;
  const active = state.data?.meta.id === sentSid;
  cm.sending = false;
  if (r && !r.error) {
    fileTransfers.sent(sentSid);
    if (quotes.length) { mainQuotes.delete(sentSid); renderMainQuotes(); }
    if (cm.sid === sentSid) {
      if (cmText.value === rawText) { cmText.value = ''; cmAutosize(); }
      cmSaveDraft(true);
    } else if (localGet(draftKey(sentSid), '') === rawText) {
      localSet(draftKey(sentSid), '');
    }
    if (r.answered && r.multi) toast('已填入并勾选,选好后点 Next / Submit', 2500);
    if (active) {
      cm.sentAt = Date.now(); cm.err = '';
      cm.note = r.queued ? '已排队,答完后发送' : r.steered ? '已插进当前回答(引导)' : '已发送';
      if (r.queued) cm.queue = [...cm.queue.filter(x => x.id !== r.item.id), r.item];
      if (shownTab() !== 'raw') { state.tab = 'raw'; renderSession(); }  // 去看原始问答,新的一问会出现在最后
      $('#main').scrollTop = $('#main').scrollHeight;
    }
    if (active && state.data.dsh) loadSession(false, true);
    else { loadTerms(); setTimeout(loadTerms, 1500); }
    setTimeout(renderComposer, 6500);
  } else {
    const error = entries.length && r?.error === 'not found' ? fileTransfers.unsupported
      : r?.error || '网络不通,消息没有送出(草稿还在,稍后再发)';
    if (active) cm.err = error; else toast(error, 3500);
  }
  renderComposer();
}
cmText.addEventListener('input', () => { cmAutosize(); cmSaveDraft(); sgUpdate(); });
cmText.addEventListener('keydown', e => {
  if (sgKey(e)) return;  // 斜杠命令候选开着:↑↓ / Tab / Enter / Esc 给候选列表
  // 输入法组字时的回车是确认候选词,不是发送
  if (!appearance.shouldSend(e)) return;
  e.preventDefault(); sendMsg('queue');
});
$('#cm-send').addEventListener('click', () => sendMsg('queue'));
$('#cm-stop').addEventListener('click', () => { cm.sentAt = 0; cmKeys({ keys: ['Escape'] }); });
function renderChatTransfers() {
  fileTransfers.render($('#cm-files'), fileTransfers.chat(cm.sid), cm.sending);
  $('#cm-send').disabled = cmText.disabled || cm.sending || fileTransfers.pending(cm.sid);
}
function addChatFiles(files) {
  if (!$('#cm-add-file').disabled && state.data?.meta.id === cm.sid) {
    fileTransfers.add(cm.sid, files, { dsh: state.data.meta.cli === 'dsh' });
  }
}
let chatPick;
$('#cm-add-file').addEventListener('click', () => {
  chatPick = { sid: cm.sid, dsh: state.data.meta.cli === 'dsh' };
  $('#cm-file-input').click();
});
$('#cm-file-input').addEventListener('change', e => {
  const files = [...e.target.files];
  if (chatPick) fileTransfers.add(chatPick.sid, files, chatPick); else addChatFiles(files);
  chatPick = null;
  e.target.value = '';
});
cmText.addEventListener('paste', e => {
  const clipboard = e.clipboardData;
  const files = [...(clipboard?.files || [])];
  if (!files.length) files.push(...[...(clipboard?.items || [])].filter(item => item.kind === 'file')
    .map(item => item.getAsFile()).filter(Boolean));
  if (!files.length || $('#cm-add-file').disabled) return;
  e.preventDefault(); addChatFiles(files);
});
$('#cm-files').addEventListener('click', e => fileTransfers.act(e, fileTransfers.chat(cm.sid)));
function dropFiles(target, enabled, add) {
  target.addEventListener('dragover', e => {
    if (!Array.from(e.dataTransfer.types).includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = enabled() ? 'copy' : 'none';
    target.classList.toggle('upload-over', enabled());
  });
  target.addEventListener('dragleave', e => {
    if (!(e.relatedTarget instanceof Node) || !target.contains(e.relatedTarget)) target.classList.remove('upload-over');
  });
  target.addEventListener('drop', e => {
    target.classList.remove('upload-over');
    if (!Array.from(e.dataTransfer.types).includes('Files')) return;
    e.preventDefault();
    if (enabled()) add([...e.dataTransfer.files]);
  });
}
dropFiles($('#composer'), () => !$('#cm-add-file').disabled, addChatFiles);
for (const type of ['dragover', 'drop']) document.addEventListener(type, e => {
  if (Array.from(e.dataTransfer?.types || []).includes('Files')) e.preventDefault();
});
async function openDshWeb(sid) {
  if (!shell) {
    window.open(sid ? '/dsh?sid=' + encodeURIComponent(sid) : '/dsh', '_blank', 'noopener');
    return;
  }
  const result = await post('/api/dsh/web', { sid }).catch(() => ({ error: '网络错误' }));
  if (result.error) return toast(result.error, 3500);
  location.assign(result.url);
}
$('#cm-term').addEventListener('click', () => state.data?.meta.cli === 'dsh' ? openDshWeb(state.data.meta.id) : showPanel('terminal', true));
$('#cm-menu').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.hasAttribute('data-expand')) {
    if (menuReader.open) return closeMenuReader();
    menuReader.append($('#cm-menu'));
    menuReader.showModal();
    $('#cm-menu').scrollTop = 0;
    return;
  }
  const revision = e.currentTarget.dataset.revision || undefined;
  if (b.dataset.i != null) cmKeys({ choose: +b.dataset.i, revision });
  else if (b.dataset.tab != null) cmKeys({ tab: +b.dataset.tab, revision });
  else if (b.dataset.key) cmKeys({ keys: [b.dataset.key] });
});

function fittedTermSize() {
  const terminal = tv.term;
  if (!terminal) return null;
  const fit = $('#termbox').offsetWidth && tv.fit.proposeDimensions();
  // tmux 的行数决定了 CLI 能画出多少选项。保留完整画布，让面板只决定可见范围。
  const cols = Math.max(40, fit?.cols || terminal.cols), rows = Math.max(64, fit?.rows || terminal.rows);
  if (terminal.cols !== cols || terminal.rows !== rows) terminal.resize(cols, rows);
  followTerm();
  return { cols, rows };
}

// 新输出跟随光标。用户正在往上翻时不抢走位置，输入后再跟随。
function followTerm(input = false) {
  if (input) tv.followTop = null;
  if (tv.followFrame) return;
  tv.followFrame = requestAnimationFrame(() => {
    tv.followFrame = 0;
    const box = $('#termbox'), term = tv.term;
    if (!term || !box.clientHeight) return;
    const max = box.scrollHeight - box.clientHeight;
    if (tv.followTop != null && Math.abs(box.scrollTop - tv.followTop) > 3 && box.scrollTop < max - 3) return;
    const buf = term.buffer.active;
    let row = buf.cursorY;
    // 隐藏光标的全屏程序常把光标移回左上角。
    if (!row) {
      for (let y = term.rows - 1; y > 0; y--) {
        if (buf.getLine(buf.baseY + y)?.translateToString(true).trim()) { row = y; break; }
      }
    }
    const cell = term.element.querySelector('.xterm-screen').offsetHeight / term.rows;
    box.scrollTop = (row + 3) * cell - box.clientHeight;
    tv.followTop = box.scrollTop;
  });
}

// 虚拟屏幕高于面板时先滚动面板。到达边界后继续交给 tmux 处理历史回滚。
$('#termbox').addEventListener('wheel', e => {
  const box = e.currentTarget;
  if (e.deltaY < 0 ? box.scrollTop > 0 : box.scrollTop + box.clientHeight < box.scrollHeight - 1) e.stopPropagation();
}, { capture: true, passive: true });
$('#termbox').addEventListener('touchmove', e => {
  const box = e.currentTarget;
  if (box.scrollHeight > box.clientHeight) e.stopPropagation();
}, { capture: true, passive: true });

function sendTermSize(ws, size) {
  if (!size || ws?.readyState !== 1) return;
  const message = '1' + JSON.stringify(size);
  if (ws.lastSize === message) return;
  ws.send(message);
  ws.lastSize = message;
}

function fitTerm() {
  clearTimeout(tv.resizeTimer);
  if (!tv.term || !$('#termbox').offsetWidth) return;
  // 拖动窗口时只把停下来的尺寸送进 tmux。agy 会在收到实际尺寸变化时重画聊天记录。
  tv.resizeTimer = setTimeout(() => sendTermSize(tv.ws, fittedTermSize()), 120);
}

function detachTerm() {
  clearTimeout(tv.retry);
  clearTimeout(tv.resizeTimer);
  cancelAnimationFrame(tv.followFrame);
  tv.followFrame = 0;
  tv.followTop = null;
  if (tv.ws) retireWS(tv.ws);
  tv.ro?.disconnect();
  tv.term?.dispose();
  $('#termbox').querySelectorAll('.xterm').forEach(x => x.remove());
  Object.assign(tv, { name: null, term: null, ws: null, ro: null, unacked: [], paused: false });
}

// 先等内置等宽字体加载完再建终端,否则 xterm 会按后备字体测量字宽,导致字间距错乱
const monoReady = Promise.race([document.fonts.load('14px "CCNB Mono"'), new Promise(r => setTimeout(r, 1500))]).catch(() => {});

// 终端库只在第一次打开终端时加载:大多数时候只是看问答,不用为它多下 290 KB
let xtermReady = null;
function loadXterm() {
  if (window.Terminal && window.FitAddon) return Promise.resolve();
  return xtermReady ||= [...$('#lazy-xterm').content.querySelectorAll('script')].reduce((p, s) => p.then(() => new Promise((ok, bad) => {
    const el = document.createElement('script'); el.src = s.getAttribute('src'); el.onload = ok;
    el.onerror = () => { xtermReady = null; bad(new Error('终端加载失败')); };
    document.head.appendChild(el);
  })), Promise.resolve());
}

function termLinkHref(uri, cwd) {
  return /^file:\/\//i.test(uri) ? localLink(uri, cwd) : webHref(uri);
}

function openTermLink(uri, cwd) {
  const href = termLinkHref(uri, cwd);
  if (href?.startsWith('#/f/')) location.hash = href;
  else if (href) window.open(href, '_blank', 'noopener,noreferrer');
}

function agyLinkProvider(terminal, cwd) {
  return { provideLinks(row, callback) {
    const buffer = terminal.buffer.active;
    let first = row - 1, last = first;
    while (first > 0 && buffer.getLine(first)?.isWrapped) first--;
    while (buffer.getLine(last + 1)?.isWrapped) last++;
    const points = [];
    let text = '';
    for (let y = first; y <= last; y++) {
      const line = buffer.getLine(y);
      if (!line) break;
      for (let x = 0; x < line.length; x++) {
        const cell = line.getCell(x);
        if (!cell?.getWidth()) continue;
        const chars = cell.getChars() || ' ';
        text += chars;
        for (let i = 0; i < chars.length; i++) points.push({ x: x + 1, y: y + 1 });
      }
    }
    const links = [];
    for (const match of text.matchAll(/\b(?:https?|file):\/\/(?:[^\s<>"'`\[\]{}()，。；！？、]+|\[[\da-f:]+\]|\([^()\s]+\))+/gi)) {
      const uri = match[0].replace(/[.,;!?]+$/, '');
      const start = points[match.index], end = points[match.index + uri.length - 1];
      if (start.y <= row && row <= end.y && termLinkHref(uri, cwd)) {
        links.push({ text: uri, range: { start, end }, activate: (_, url) => openTermLink(url, cwd) });
      }
    }
    callback(links.length ? links : undefined);
  } };
}

async function copyTermSelection() {
  const text = tv.term?.getSelection();
  if (!text) return toast('请先选中终端文字。若鼠标由远端接管，按住 Shift 拖动。', 2500);
  try {
    if (!writeCopyData({ 'text/plain': text })) await navigator.clipboard.writeText(text);
    toast('已复制到本机剪贴板');
  } catch { toast('复制失败'); }
}

$('#dock-copy').addEventListener('mousedown', e => e.preventDefault());
$('#dock-copy').addEventListener('click', copyTermSelection);
$('#dock-paste').addEventListener('click', async () => {
  const terminal = tv.term;
  if (!terminal) return;
  terminal.focus();
  let text;
  try { text = await navigator.clipboard.readText(); }
  catch { if (terminal === tv.term) toast('请使用 Ctrl+V / ⌘V 粘贴本机剪贴板', 2500); return; }
  if (terminal !== tv.term) return;
  if (text) terminal.paste(text);
  else toast('本机剪贴板里没有文本');
});

async function attachTerm({ name, cli, cwd }) {
  detachTerm();
  tv.name = name;
  try { await loadXterm(); } catch { if (tv.name === name) tv.name = null; toast('终端加载失败,网络不好?稍后会自动重试', 3000); return; }
  await monoReady;
  if (tv.name !== name || tv.term) return;
  if (!panelShown('terminal')) return detachTerm();
  tv.term = new Terminal({
    fontFamily: '"CCNB Mono", Menlo, Consolas, "DejaVu Sans Mono", "Noto Sans Mono CJK SC", "Sarasa Mono SC", monospace',
    // 光标闪烁是无限循环的 CSS 动画,终端有焦点时浏览器每帧都要处理,节能模式下关掉
    fontSize: narrow.matches ? 12 : 14, cursorBlink: !eco(), allowProposedApi: true, scrollback: 1000, theme: { background: '#1e1e1e' },
    ...(cli === 'agy' ? {
      minimumContrastRatio: 4.5,
      linkHandler: { allowNonHttpProtocols: true, activate: (_, uri) => openTermLink(uri, cwd) },
    } : {}),
  });
  tv.fit = new FitAddon.FitAddon();
  tv.term.loadAddon(tv.fit);
  tv.term.open($('#termbox'));
  if (cli === 'agy') tv.term.registerLinkProvider(agyLinkProvider(tv.term, cwd));
  Object.assign(tv, { cid: crypto.randomUUID?.() || String(Math.random()).slice(2) + Date.now(), seq: 0, unacked: [] });
  // 输入法开着时(哪怕切在英文),按键的 keyCode 是 229,xterm 会改用"按键前后比对 textarea 内容"来猜输入了什么:
  // 打字快时比对错位,会丢字,回车清空 textarea 时还会多发一个退格。所以 229 的按键不交给 xterm 比对。
  // 但字符有时仍由 xterm 发出(keypress,或输入法在松键后才提交文字时的 input 处理),有时 xterm 一个都不发,
  // 各家输入法不一样。这里不猜走哪条路:从上次按键 / 上次 input 起 xterm 一个字符都没发,才由这里补发 input 里的文字。
  // 拼音组字(composition)仍由 xterm 处理,它的 input 是 insertCompositionText,不在下面的表里。
  tv.dataN = tv.mark = 0;
  // 不回答"你是什么终端"的查询(tmux 连上时会问):网络慢时这个回答会被拆开、迟到,tmux 就当成打字,输入框里冒出 ?1;2c
  for (const id of [{ final: 'c' }, { prefix: '>', final: 'c' }]) tv.term.parser.registerCsiHandler(id, () => true);
  tv.term.onWriteParsed(() => followTerm());
  tv.term.onData(d => { followTerm(true); tv.dataN++; sendInput(d); });
  const keylog = localGet('keylog', '') === '1';  // 排查用:localStorage 里设 ccnb.keylog = 1,控制台打印按键和输入事件
  tv.term.attachCustomKeyEventHandler(e => {
    if (keylog) console.log(e.type, e.key, e.keyCode, e.isComposing);
    if (e.type !== 'keydown') return true;
    tv.mark = tv.dataN;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.isComposing) {
      const key = e.key.toLowerCase();
      if (key === 'v') return false;  // 交给浏览器触发 paste，xterm 会把剪贴板文本送进远端
      if (key === 'c' && tv.term.hasSelection()) {
        e.preventDefault(); copyTermSelection(); return false;
      }
    }
    return e.keyCode !== 229;
  });
  tv.term.textarea.addEventListener('input', e => {
    if (keylog) console.log('input', e.inputType, JSON.stringify(e.data), e.isComposing, tv.dataN !== tv.mark ? 'xterm 已发' : '');
    if (e.isComposing) return;
    const d = { insertText: e.data, insertLineBreak: '\r', deleteContentBackward: '\x7f' }[e.inputType];
    if (d && tv.dataN === tv.mark) tv.term.input(d);
    tv.mark = tv.dataN;
  });
  tv.ro = new ResizeObserver(() => fitTerm());
  tv.ro.observe($('#termbox'));
  connectTerm();
}

// 键盘输入带序号发送,服务器确认("a<序号>")后才算送达。网络差时连接可能悄悄断掉,
// 浏览器发送缓冲里的按键会跟着丢;没确认的输入一直留着,重连后补发(服务器按序号去重,不会重复输入)。
function sendInput(d) {
  const m = { seq: ++tv.seq, d, t: Date.now() };
  tv.unacked.push(m);
  const ws = tv.ws;
  if (ws?.readyState === 1 && ws.mode === 'ack') ws.send('2' + m.seq + ':' + d);
  else if (ws?.readyState === 1 && ws.mode === 'legacy') { ws.send('0' + d); tv.unacked.pop(); }
}

function inputStatus() {
  const el = $('#input-wait'); if (!el) return;
  const n = tv.unacked.reduce((a, m) => a + m.d.length, 0);
  const late = tv.unacked.length && Date.now() - tv.unacked[0].t > 1500;
  el.textContent = late ? ` · 网络慢,${n} 个字符等待送达…` : '';
}

function retireWS(ws) {
  ws.onclose = ws.onmessage = ws.onopen = null;
  try { ws.close(); } catch {}
}

function connectTerm() {
  const name = tv.name;
  if (!name || !tv.term) return;
  clearTimeout(tv.retry);
  clearTimeout(tv.resizeTimer);
  if (tv.ws) retireWS(tv.ws);
  const size = fittedTermSize();
  const query = new URLSearchParams({ cid: tv.cid, ...size });
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/term/${name}?${query}`);
  ws.binaryType = 'arraybuffer';
  ws.mode = null;  // 'ack':服务器支持带确认的输入;'legacy':旧版服务器(还没重启),退回直接发送
  tv.ws = ws;
  ws.onopen = () => {
    $('#term-overlay').hidden = true; sendTermSize(ws, fittedTermSize());
    setTimeout(() => {
      if (ws.mode || tv.ws !== ws || ws.readyState !== 1) return;
      ws.mode = 'legacy';
      for (const m of tv.unacked.splice(0)) ws.send('0' + m.d);
    }, 5000);
  };
  ws.onmessage = e => {
    if (tv.ws !== ws) return;
    if (typeof e.data === 'string') {  // "a<序号>":这之前的输入都已写进终端
      const n = +e.data.slice(1);
      tv.unacked = tv.unacked.filter(m => m.seq > n);
      if (!ws.mode) {  // 刚连上:服务器告诉我们它收到哪了,补发其余的
        ws.mode = 'ack';
        for (const m of tv.unacked) ws.send('2' + m.seq + ':' + m.d);
      }
      inputStatus();
      return;
    }
    tv.term.write(new Uint8Array(e.data));
  };
  ws.onclose = async () => {
    if (tv.name !== name || tv.ws !== ws) return;
    await loadTerms();
    if (tv.name !== name || tv.ws !== ws) return;
    const ov = $('#term-overlay');
    ov.hidden = false;
    ov.textContent = '连接断开,正在重连…(点击立即重连)' + (tv.unacked.length ? ',已输入的内容会在重连后补发' : '');
    tv.retry = setTimeout(connectTerm, 2000);
  };
}

// 节能模式:标签页在后台超过 20 秒就断开终端的数据流(cc 干活时每秒都在重画界面),切回来再连,tmux 会重画整屏
let termPauseT = null;
document.addEventListener('visibilitychange', () => {
  clearTimeout(termPauseT);
  if (document.hidden) {
    if (!eco()) return;
    termPauseT = setTimeout(() => {
      if (!document.hidden || !tv.ws || tv.unacked.length) return;
      clearTimeout(tv.retry); retireWS(tv.ws); tv.ws = null; tv.paused = true;
    }, 20000);
  } else if (tv.paused) {
    tv.paused = false;
    if (tv.name && tv.term) connectTerm();
  }
});

// 输入迟迟没有确认:连接多半已经死了(浏览器要很久才发现),换一条;断开太久的输入不再补发,明确告诉用户
setInterval(() => {
  if (!tv.unacked.length) return;
  const age = Date.now() - tv.unacked[0].t;
  if (age > 30000) {
    const n = tv.unacked.reduce((a, m) => a + m.d.length, 0);
    tv.unacked = [];
    toast(`网络中断太久,${n} 个字符没有送达,已丢弃,请重新输入`);
  } else if (age > 6000 && tv.ws?.readyState === 1 && tv.name && !tv.stale) {
    tv.stale = true;
    clearTimeout(tv.retry);
    connectTerm();
    setTimeout(() => { tv.stale = false; }, 5000);
  }
  inputStatus();
}, 1000);

$('#termbox').addEventListener('click', () => tv.term?.focus());
$('#term-overlay').addEventListener('click', () => { clearTimeout(tv.retry); if (tv.name) connectTerm(); });

$('#dock-go').addEventListener('click', async () => {
  if (!state.data) return;
  const b = $('#dock-go');
  b.disabled = true; b.textContent = '启动中…';
  const r = await post(`/api/sessions/${state.data.meta.id}/continue`).catch(() => ({ error: '网络错误' }));
  b.disabled = false; syncDock();
  if (r.error) return alert(r.error);
  await loadTerms();
  if (!narrow.matches) setTimeout(() => tv.term?.focus(), 300);
});
$('#dock-kill').addEventListener('click', async () => {
  const t = tv.terms?.find(x => x.name === tv.name);
  if (!tv.name || !confirm(t?.attach ? `关闭 ${tv.name}?只关掉这个接入终端,cc 后台会话照常运行。`
    : `结束 ${tv.name}?其中的 cc 会被关闭(对话记录保留,可随时"在此继续")。`)) return;
  await post(`/api/terms/${tv.name}/kill`).catch(() => null);
  detachTerm();
  await loadSessions();
  if (state.data?.pending) location.hash = '';
});

// ---------- 只读文件浏览 ----------
const fs = { dir: localGet('fsDir', ''), file: null };
const fmtSize = n => n == null ? '' : n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
const dirname = p => p.replace(/\/[^/]*$/, '') || '/';
const fileIcon = (e) => e.dir ? '▸' : /\.(png|jpe?g|gif|webp|bmp|avif|svg)$/i.test(e.name) ? '◩' : /\.pdf$/i.test(e.name) ? '▤'
  : /\.(md|markdown|txt)$/i.test(e.name) ? '≡' : '·';

// 文件面板显示出来时:优先显示当前上下文 —— 正在预览的文件所在目录 > 当前会话目录 > 上次浏览的目录
function onFilesShown() {
  const want = !$('#view').hidden && $('#view').classList.contains('file') && fs.file ? dirname(fs.file)
    : state.data?.meta.cwd || fs.dir || '~';
  renderProjectTransfers();
  if (want !== fs.dir || !$('#fs-list').childElementCount) loadDir(want);
}

async function loadDir(path) {
  const request = fs.listRequest = (fs.listRequest || 0) + 1;
  const r = await fetch(`/api/fs/list?path=${encodeURIComponent(path)}&hidden=${$('#fs-hidden').checked ? 1 : 0}`)
    .then(r => r.json()).catch(() => ({ error: '网络错误' }));
  if (request !== fs.listRequest) return;
  if (r.error) { toast(r.error); return; }
  fs.dir = r.path; localSet('fsDir', r.path);
  const parts = r.path.split('/').filter(Boolean);
  $('#fs-path').innerHTML = '<a data-p="/">/</a>' + parts.map((x, i) => `<a data-p="/${esc(parts.slice(0, i + 1).join('/'))}">${esc(x)}</a>`).join('/');
  $('#fs-up').disabled = !r.parent;
  $('#fs-up').dataset.p = r.parent || '';
  $('#fs-list').innerHTML = r.entries.map(e => {
    const full = r.path.replace(/\/$/, '') + '/' + e.name;
    return e.dir
      ? `<a class="fe" data-p="${esc(full)}"><span class="ic">${fileIcon(e)}</span><span class="nm">${esc(e.name)}</span></a>`
      : `<div class="file-entry"><a class="fe${full === fs.file ? ' on' : ''}" href="#/f/${encodeURIComponent(full)}"><span class="ic">${fileIcon(e)}</span><span class="nm">${esc(e.name)}</span><span class="sz">${fmtSize(e.size)}</span></a><button type="button" class="file-reference" data-ref-file="${esc(full)}" aria-label="添加 ${esc(e.name)} 到当前会话" title="添加到当前会话">＋</button></div>`;
  }).join('') + (r.truncated ? '<div class="hint">(只显示前 3000 项)</div>' : '') || '<div class="hint">空目录</div>';
  renderProjectTransfers();
}
$('#side-files').addEventListener('click', e => {
  const a = e.target.closest('[data-p]');
  if (a && a.dataset.p) { e.preventDefault(); loadDir(a.dataset.p); }
  const ref = e.target.closest('[data-ref-file]');
  const context = projectUploadContext();
  if (ref && context && !cm.sending && fileTransfers.reference(context.sid, ref.dataset.refFile)) {
    toast('已添加到会话输入框');
  }
});
$('#fs-home').addEventListener('click', () => loadDir(state.data?.meta.cwd || fs.lastCwd || '~'));
$('#fs-hidden').addEventListener('change', () => loadDir(fs.dir || '~'));
function projectUploadContext() {
  const context = fs.uploadContext;
  if (!context || (!$('#view').matches('.file') && state.sid !== context.sid)) return null;
  return context;
}
function renderProjectTransfers() {
  const context = projectUploadContext();
  const cwd = context?.cwd.replace(/\/$/, '');
  const inside = !!context && !!fs.dir && (fs.dir === context.cwd || fs.dir.startsWith(cwd + '/'));
  const button = $('#fs-upload');
  button.disabled = !inside;
  button.title = inside ? `上传到 ${fs.dir}` : '请打开会话工作目录中的文件夹';
  $('#p-files').classList.toggle('workspace-files', inside);
  fileTransfers.render($('#fs-transfers'), fileTransfers.project(context?.sid));
}
let projectPick;
$('#fs-upload').addEventListener('click', () => {
  projectPick = { sid: projectUploadContext().sid, directory: fs.dir };
  $('#fs-file-input').click();
});
$('#fs-file-input').addEventListener('change', e => {
  if (projectPick) fileTransfers.add(projectPick.sid, [...e.target.files], projectPick);
  projectPick = null;
  e.target.value = '';
});
$('#fs-transfers').addEventListener('click', e => fileTransfers.act(e, fileTransfers.project(projectUploadContext()?.sid)));
dropFiles($('#p-files'), () => !$('#fs-upload').disabled, files => {
  fileTransfers.add(projectUploadContext().sid, files, { directory: fs.dir });
});
fileTransfers.connect(() => {
  if (!$('#composer').hidden) renderChatTransfers();
  renderProjectTransfers();
}, row => {
  if (row.directory === fs.dir) loadDir(fs.dir);
});

// ---------- 当前会话的 Git 工作区 ----------
const changes = { cwd: '', result: null, statusId: 0, diffId: 0 };
const changeLabels = { staged: '已暂存', unstaged: '未暂存', untracked: '未跟踪' };

async function loadChanges(force = false) {
  const cwd = state.data?.meta.cwd || changes.cwd;
  if (!cwd || (!force && cwd === changes.cwd)) return;
  const id = ++changes.statusId;
  changes.diffId++;
  changes.cwd = cwd; changes.result = null;
  const list = $('#change-list'), refresh = $('#change-refresh');
  $('#change-branch').textContent = '';
  $('#change-cwd').textContent = cwd;
  $('#change-diff').hidden = true;
  list.className = 'hint'; list.textContent = '读取 Git 改动…';
  refresh.disabled = true;
  const result = await api(`/api/workspace?cwd=${encodeURIComponent(cwd)}`).catch(() => ({ error: '无法读取 Git 状态' }));
  if (id !== changes.statusId) return;
  refresh.disabled = false;
  if (result.error || !result.available) { list.textContent = result.error || '此会话目录不在 Git 工作区内。'; return; }
  changes.result = result;
  $('#change-branch').textContent = result.branch;
  if (!result.files.length) { list.textContent = '工作区干净。'; return; }
  list.className = '';
  const button = (i, scope) => `<button type="button" data-change-file="${i}" data-scope="${scope}">${changeLabels[scope]}</button>`;
  list.innerHTML = result.files.map((file, i) => {
    const name = file.previous ? `${file.previous} → ${file.path}` : file.path;
    const path = result.root + '/' + file.path;
    const title = file.staged === 'D' || file.unstaged === 'D' ? `<span class="change-name">${esc(name)}</span>`
      : `<a class="change-name" title="打开文件预览" href="${esc(fileHref(path))}">${esc(name)}</a>`;
    const buttons = file.untracked ? button(i, 'untracked')
      : (file.staged !== ' ' ? button(i, 'staged') : '') + (file.unstaged !== ' ' ? button(i, 'unstaged') : '');
    return `<div class="change-row">${title}${buttons}</div>`;
  }).join('') + (result.total > result.files.length ? `<div class="hint">只显示 ${result.total} 项中的前 ${result.files.length} 项。</div>` : '');
}

$('#change-refresh').addEventListener('click', () => loadChanges(true));
$('#change-list').addEventListener('click', async e => {
  const b = e.target.closest('[data-change-file]');
  const file = b && changes.result?.files[+b.dataset.changeFile];
  if (!file) return;
  const id = ++changes.diffId, scope = b.dataset.scope, box = $('#change-diff');
  box.hidden = false; box.textContent = '读取差异…';
  const query = new URLSearchParams({ cwd: changes.cwd, path: file.path, previous: file.previous, scope });
  const result = await api(`/api/workspace/diff?${query}`).catch(() => ({ error: '无法读取差异' }));
  if (id !== changes.diffId) return;
  if (result.error) { box.textContent = result.error; return; }
  const patch = result.diff.split('\n').map(line => {
    const color = /^\+(?!\+\+)/.test(line) ? 'add' : /^-(?!--)/.test(line) ? 'del' : '';
    return color ? `<span class="${color}">${esc(line)}</span>` : esc(line);
  }).join('\n');
  box.innerHTML = `<strong>${esc(file.path)} · ${changeLabels[scope]}</strong>` +
    (result.diff ? `<pre><code>${patch}</code></pre>` : '<p class="muted">这项改动已更新，或没有可显示的文本差异。</p>') +
    (result.truncated ? '<p class="muted">差异过长，只显示开头。</p>' : '');
  box.scrollIntoView({ block: 'nearest' });
});

// SVG:左边代码、右边图,中间的分隔条可以拖(双击恢复各一半,拖到头只看一边)。
// 图放在 <img> 里:浏览器不会执行里面的脚本、也不加载外部资源,不可信的 SVG 也碰不到本站
let svgUrl = null;
function svgImage(text) {
  let t = text.replace(/^\uFEFF/, '').replace(/^(\s*<\?xml[^>]*?)\s+encoding\s*=\s*(["'])[^"']*\2/, '$1');  // 文字已按 UTF-8 交给浏览器
  if (!/<svg\b[^>]*\sxmlns\s*=/.test(t)) t = t.replace(/<svg\b/, '<svg xmlns="http://www.w3.org/2000/svg"');
  if (svgUrl) URL.revokeObjectURL(svgUrl);
  return svgUrl = URL.createObjectURL(new Blob([t.trimStart()], { type: 'image/svg+xml' }));
}
function svgSplit(art, code, text) {
  art.innerHTML = `<div class="svg-split">${code}<div class="svg-bar" role="separator" tabindex="0" title="拖动调整比例;双击恢复各一半"></div>
    <div class="svg-pic"><img alt="SVG 预览" draggable="false"></div></div>`;
  const box = art.querySelector('.svg-split'), bar = box.querySelector('.svg-bar'), img = box.querySelector('img');
  img.onerror = () => { box.querySelector('.svg-pic').innerHTML = '<div class="hint">画不出来:SVG 的内容有语法错误。</div>'; };
  img.src = svgImage(text);
  let pct = 50;
  const set = (p, save) => {
    pct = !(p >= 0) ? 50 : p < 8 ? 0 : p > 92 ? 100 : p;
    box.style.setProperty('--split', pct / 100);
    box.classList.toggle('no-code', pct === 0); box.classList.toggle('no-pic', pct === 100);
    if (save) localSet('svgSplit', pct);
  };
  set(parseFloat(localGet('svgSplit', '50')));
  bar.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault(); bar.setPointerCapture(e.pointerId); box.classList.add('dragging');
  });
  bar.addEventListener('pointermove', e => {
    if (!bar.hasPointerCapture(e.pointerId)) return;
    const b = box.getBoundingClientRect(), col = getComputedStyle(box).flexDirection === 'column';  // 窄屏是上下排
    set((col ? (e.clientY - b.top) / b.height : (e.clientX - b.left) / b.width) * 100);
  });
  bar.addEventListener('lostpointercapture', () => { box.classList.remove('dragging'); set(pct, true); });
  bar.addEventListener('dblclick', () => set(50, true));
  bar.addEventListener('keydown', e => {
    const d = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
    if (!d) return;
    e.preventDefault(); e.stopPropagation();
    set(pct === 0 && d > 0 ? 10 : pct === 100 && d < 0 ? 90 : pct + d * 4, true);
  });
}

let pdfPreview = null;
async function openFile(path, line) {
  state.sid = null; state.data = null; state.version = null;
  syncDock();
  const here = pageHash();
  const r = await fetch(`/api/fs/read?path=${encodeURIComponent(path)}`).then(r => r.json()).catch(() => ({ error: '网络错误' }));
  if (pageHash() !== here) return;
  $('#empty').hidden = true; $('#view').hidden = false;
  $('#view').classList.remove('stars', 'summary'); $('#view').classList.add('file'); $('#star-link').classList.remove('on'); $('#sum-link').classList.remove('on');
  renderSessions();
  const original = $('#f-raw'), download = $('#f-dl');
  original.hidden = download.hidden = !!r.error;
  if (r.error) {
    fs.file = null;
    $('#title').textContent = path.split('/').pop(); $('#sub').innerHTML = `<span>${esc(path)}</span>`;
    $('#article').innerHTML = `<div class="hint">${esc(r.error)}</div>`; renderMap([]); return;
  }
  if (r.kind === 'dir') {  // 目录不开标签,在文件面板里打开
    const i = tabIdx(FILE_TAB + path); if (i >= 0) { tabset.list.splice(i, 1); saveTabs(); }
    showPanel('files'); loadDir(r.path); history.back(); return;
  }
  fs.file = r.path;
  const raw = `/api/fs/raw?path=${encodeURIComponent(r.path)}`;
  $('#title').textContent = r.name;
  document.title = r.name + ' · MeowNotebook';
  $('#sub').innerHTML = `<span>${esc(r.path)}</span><span>${fmtSize(r.size)}</span><span>${fmtTime(r.mtime)}</span><span>只读</span>`;
  original.href = raw; download.href = raw + '&dl=1';
  const art = $('#article');
  mdCwd = dirname(r.path);
  if (r.kind === 'markdown' && !line) {  // 带行号的链接指向源码行,显示源码
    art.innerHTML = `<div class="md">${renderMD(r.text)}</div>`;
    const hs = [...art.querySelectorAll('.md h1, .md h2, .md h3')];
    hs.forEach((h, i) => h.id = 'h' + i);
    renderMap(hs.map(h => ({ id: h.id, text: h.textContent, len: h.textContent.length * 3, lv: h.tagName === 'H3' ? 3 : 2 })));
  } else if (r.kind === 'text' || r.kind === 'markdown') {
    const lines = r.text.split('\n');
    let body = esc(r.text);
    try {
      if (r.text.length < 400000) body = r.lang && hljs.getLanguage(r.lang)
        ? hljs.highlight(r.text, { language: r.lang, ignoreIllegals: true }).value : body;
    } catch {}
    const code = `<div class="code-wrap"><pre class="gutter">${lines.map((_, i) => i + 1).join('\n')}</pre><pre class="src"><code class="hljs">${body}</code></pre></div>`;
    if (/\.svg$/i.test(r.name)) svgSplit(art, code, r.text); else art.innerHTML = code;
    renderMap([]);
    if (line) {
      const wrap = art.querySelector('.code-wrap'), lh = parseFloat(getComputedStyle(wrap).lineHeight) || 20;
      const mark = document.createElement('div');
      mark.className = 'mark'; mark.style.top = (10 + (line - 1) * lh) + 'px';
      wrap.appendChild(mark);
      requestAnimationFrame(() => mark.scrollIntoView({ block: 'center' }));
    }
  } else if (r.kind === 'image') {
    art.innerHTML = `<img class="fview-img" src="${raw}" alt="${esc(r.name)}">`; renderMap([]);
  } else if (r.kind === 'pdf') {
    const controller = pdfPreview = new AbortController();
    art.innerHTML = '<div class="hint" role="status">正在载入 PDF…</div>'; renderMap([]);
    import('./pdf-preview.mjs').then(({ previewPDF }) => previewPDF(art, raw, controller.signal)).catch(e => {
      if (controller.signal.aborted) return;
      const msg = e?.name === 'PasswordException' ? '此 PDF 需要密码。可用右上角「新标签页打开」或「下载」。'
        : 'PDF 预览失败。可用右上角「新标签页打开」或「下载」。';
      art.innerHTML = `<div class="hint" role="status">${msg}</div>`;
    });
  } else {
    art.innerHTML = `<div class="hint">${r.kind === 'large' ? '文件超过 2 MB,不在页面里预览。' : '二进制文件,无法预览。'}<br>可以用右上角"下载"。</div>`; renderMap([]);
  }
  if (!line) $('#main').scrollTop = 0;
  if (panelShown('files') && dirname(r.path) !== fs.dir) loadDir(dirname(r.path));
  else $('#fs-list').querySelectorAll('.fe').forEach(a => a.classList.toggle('on', a.getAttribute('href') === '#/f/' + encodeURIComponent(r.path)));
}

// ---------- 收藏 ----------
const starKey = (sid, ts) => sid + '|' + ts;
function starBtn(sid, ts) {
  const on = state.starKeys.has(starKey(sid, ts));
  return `<button class="star${on ? ' on' : ''}" data-sid="${sid}" data-ts="${esc(ts)}" title="${on ? '取消收藏' : '收藏这条问答'}">${on ? '★' : '☆'}</button>`;
}
function setStars(list) {
  state.stars = list;
  state.starKeys = new Set(list.map(x => starKey(x.sid, x.ts)));
  $('#star-count').textContent = list.length > 99 ? '99+' : list.length || '';
}
async function loadStars() {
  const r = await fetch('/api/stars').then(r => r.json()).catch(() => null);
  if (!r) return;
  setStars(r.stars);
  // 正文可能先于收藏列表画出来了:把已画的星标按收藏列表更新
  document.querySelectorAll('#article .star').forEach(x => {
    const on = state.starKeys.has(starKey(x.dataset.sid, x.dataset.ts));
    if (x.classList.contains('on') !== on) x.outerHTML = starBtn(x.dataset.sid, x.dataset.ts);
  });
}
document.addEventListener('click', async e => {
  const b = e.target.closest('.star');
  if (!b) return;
  e.preventDefault();
  const on = !b.classList.contains('on');
  const r = await fetch('/api/stars', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sid: b.dataset.sid, ts: b.dataset.ts, on }) }).then(r => r.json()).catch(() => null);
  if (!r || r.error) return toast(r?.error || '操作失败');
  setStars(r.stars);
  document.querySelectorAll(`.star[data-sid="${b.dataset.sid}"][data-ts="${CSS.escape(b.dataset.ts)}"]`).forEach(x => x.outerHTML = starBtn(x.dataset.sid, x.dataset.ts));
  toast(on ? '已收藏' : '已取消收藏');
  if (location.hash === '#/stars' && !on) renderStars();
});

// 有上次取到的列表就马上画出来,取到新的、确实变了再重画
async function openStars() {
  const had = JSON.stringify(state.stars);
  renderStars();
  if (!state.stars.length) $('#article').innerHTML = '<div class="hint">加载中…</div>';
  await loadStars();
  if (pageHash() === '#/stars' && (!state.stars.length || JSON.stringify(state.stars) !== had)) renderStars();
}
function renderStars() {
  $('#empty').hidden = true; $('#view').hidden = false;
  $('#view').classList.remove('file', 'summary'); $('#view').classList.add('stars'); syncDock(); $('#star-link').classList.add('on');
  $('#sum-link').classList.remove('on');
  $('#title').textContent = '★ 收藏';
  document.title = '收藏 · MeowNotebook';
  $('#sub').innerHTML = `<span>${state.stars.length} 条</span><span>存放在本地 data/stars.json(含问答快照)</span>`;
  $('#article').innerHTML = state.stars.map((x, i) => (mdCwd = x.cwd || '', '') + `<section class="starcard turn" id="star${i}">
      <div class="src"><a href="#/s/${x.sid}/${x.n}">${esc(x.title)} · 第 ${x.n} 轮</a><span>${fmtTime(x.ts)}</span><span class="sp"></span>${starBtn(x.sid, x.ts)}</div>
      <div class="q question"><div class="md">${renderMD(x.q)}</div></div>
      <div class="a"><div class="md">${renderMD(x.a)}</div></div>
    </section>`).join('') || '<div class="hint">还没有收藏。在问答页每个问题右上角点 ☆ 即可收藏。</div>';
  renderMap(state.stars.map((x, i) => ({ id: 'star' + i, n: i + 1, text: x.q.replace(/\s+/g, ' ').slice(0, 240), len: x.q.length })));
}

// ---------- 总结:输入要求(如"只要论文""开发 MeowNotebook"),选某一天或一段时间,让 cc 总结这期间的问答 ----------
const sum = { list: [], cur: null, mode: localGet('sum-mode', 'day'), timer: null };
const isoDay = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dayAgo = n => { const d = new Date(); d.setDate(d.getDate() - n); return isoDay(d); };

// 等数据时可能已经点去别的页面:回来晚了就不画,否则会盖住刚打开的会话(网址已是那个会话,再点也没反应)
const pageHash = () => imgv.open ? imgv.under : location.hash;
async function openSummary(id) {
  const here = pageHash();
  $('#empty').hidden = true; $('#view').hidden = false;
  $('#view').classList.remove('file'); $('#view').classList.add('stars', 'summary'); syncDock();
  $('#star-link').classList.remove('on'); $('#sum-link').classList.add('on');
  $('#title').textContent = '✦ 总结';
  document.title = '总结 · MeowNotebook';
  $('#sub').innerHTML = '<span>按你的要求,让 cc 总结某一天或一段时间里的问答</span><span>存放在本地 data/summaries/</span>';
  if (!$('#sum-form')) renderSumForm();
  const [l, cur] = await Promise.all([api('/api/summaries').catch(() => null), id ? api('/api/summaries/' + id).catch(() => null) : null]);
  if (pageHash() !== here) return;
  if (l) sum.list = l.summaries;
  sum.cur = cur && !cur.error ? cur : null;
  renderSumBody();
  clearTimeout(sum.timer);
  if (sum.list.some(x => x.status === 'running') && location.hash.startsWith('#/summary'))
    sum.timer = setTimeout(() => location.hash.startsWith('#/summary') && openSummary(id), 2500);
}

function renderSumForm() {
  $('#article').innerHTML = `<form id="sum-form" autocomplete="off">
      <input type="text" id="sum-topic" placeholder="要求,如:只要论文 / 我开发 MeowNotebook 的进展(留空 = 全部)">
      <span class="seg"><button type="button" data-mode="day">某一天</button><button type="button" data-mode="range">一段时间</button></span>
      <input type="date" id="sum-from"><span id="sum-to-wrap">至 <input type="date" id="sum-to"></span>
      <span class="presets"><button type="button" data-preset="0">今天</button><button type="button" data-preset="1">昨天</button><button type="button" data-preset="7">近 7 天</button><button type="button" data-preset="30">近 30 天</button></span>
      <select id="sum-engine" aria-label="总结模型"><option value="claude">Claude</option>${cliInfo('dsh')?.available ? '<option value="dsh">DeepSeek Harness</option>' : ''}</select>
      <button id="sum-go" type="submit">生成总结</button>
    </form><div id="sum-body"></div>`;
  $('#sum-topic').value = localGet('sum-topic', '');
  $('#sum-engine').value = cliInfo('dsh')?.available ? localGet('sum-engine', cli.cur === 'dsh' ? 'dsh' : 'claude') : 'claude';
  $('#sum-from').value = $('#sum-to').value = isoDay(new Date());
  $('#sum-from').max = $('#sum-to').max = isoDay(new Date());
  setSumMode(sum.mode);
  $('#sum-form').addEventListener('click', e => {
    const m = e.target.closest('[data-mode]'); if (m) return setSumMode(m.dataset.mode);
    const pr = e.target.closest('[data-preset]'); if (!pr) return;
    const n = +pr.dataset.preset;
    if (n <= 1) { setSumMode('day'); $('#sum-from').value = dayAgo(n); }
    else { setSumMode('range'); $('#sum-from').value = dayAgo(n - 1); $('#sum-to').value = dayAgo(0); }
  });
  $('#sum-form').addEventListener('submit', async e => {
    e.preventDefault();
    const from = $('#sum-from').value, to = sum.mode === 'day' ? from : $('#sum-to').value;
    if (!from || !to) return toast('请选择日期');
    const topic = $('#sum-topic').value.trim(), engine = $('#sum-engine').value;
    localSet('sum-topic', topic);
    localSet('sum-engine', engine);
    $('#sum-go').disabled = true;
    const r = await post('/api/summaries', { topic, from, to, engine }).catch(() => ({ error: '网络错误' }));
    $('#sum-go').disabled = false;
    if (r.error) return toast(r.error, 4000);
    location.hash = '#/summary/' + r.id;
  });
}
function setSumMode(m) {
  sum.mode = m; localSet('sum-mode', m);
  $('#sum-form').querySelectorAll('[data-mode]').forEach(b => b.classList.toggle('on', b.dataset.mode === m));
  $('#sum-to-wrap').hidden = m === 'day';
}

// 纳入了哪些会话:可以勾选/取消后按勾选重新生成(跳过 cc 的挑选)
function sumPicks(c) {
  if (!c.candidates?.length) return '';
  const rows = c.candidates.map(x => `<label class="sum-pick"><input type="checkbox" value="${esc(x.id)}"${x.picked ? ' checked' : ''}>
      <span class="topic">${esc(x.title)}</span><span class="st">${esc(x.cwd.split('/').pop())} · ${x.picked ? x.picked + '/' : ''}${x.turns} 问</span></label>`).join('');
  return `<details class="proc sum-picks"><summary>纳入 ${c.sessions}/${c.candidates.length} 个会话${c.manual ? '(手动勾选)' : '(按要求挑选)'}</summary>
      ${rows}<div class="sum-actions"><span>勾选后重新生成会用这些会话在这段时间里的全部提问</span><span class="sp"></span>
      <button data-sum-redo="${c.id}">按勾选重新生成</button></div></details>`;
}
const sumSpan = x => x.from === x.to ? x.from : `${x.from} 至 ${x.to}`;
function renderSumBody() {
  const st = x => x.status === 'running' ? '<span class="st">生成中…</span>'
    : x.status === 'error' ? '<span class="st err">失败</span>' : `<span class="st">${x.sessions} 个会话 · ${x.turns} 问</span>`;
  const list = sum.list.map(x => `<a class="sum-item${sum.cur?.id === x.id ? ' on' : ''}" href="#/summary/${x.id}">
      <span class="when">${esc(sumSpan(x))}</span><span class="topic">${esc(x.topic)}</span>${st(x)}</a>`).join('');
  let cur = '';
  const c = sum.cur;
  if (c) {
    const engine = c.engine === 'dsh' ? 'DeepSeek Harness' : 'Claude';
    const head = `<div class="sum-actions"><b>${esc(c.topic)}</b><span>${esc(sumSpan(c))} · ${c.sessions} 个会话 · ${c.turns} 问 · ${engine}</span><span class="sp"></span>
      ${c.status === 'done' && state.qq?.enabled ? `<button data-sum-send="${c.id}" ${state.qq.can_send ? '' : 'disabled title="QQ 只允许在你给机器人发消息后 60 分钟内回复"'}>发送到 QQ</button>` : ''}
      <button class="danger" data-sum-del="${c.id}">删除</button></div>`;
    cur = head + (c.status === 'running' ? `<div class="hint">${engine} ${c.stage === 'filter' ? '正在按要求挑出相关的会话…' : '正在总结问答…'}</div>`
      : c.status === 'error' ? `<div class="hint">生成失败:${esc(c.error || '')}</div>` : '')
      + sumPicks(c) + (c.status === 'done' ? `<div class="md">${renderMD(c.body)}</div>` : '');
  }
  mdCwd = '';
  $('#sum-body').innerHTML = cur + (list ? `<div class="sum-actions"><span>历史总结</span></div>${list}` : '');
  markArticle($('#sum-body'));
  renderMap([]);
}
$('#article').addEventListener('click', async e => {
  const sd = e.target.closest('[data-sum-send]'), dl = e.target.closest('[data-sum-del]'), rd = e.target.closest('[data-sum-redo]');
  if (rd) {
    const c = sum.cur; if (!c) return;
    const sessions = [...rd.closest('.sum-picks').querySelectorAll('input:checked')].map(x => x.value);
    if (!sessions.length) return toast('至少勾选一个会话');
    rd.disabled = true;
    const r = await post('/api/summaries', { topic: c.topic, from: c.from, to: c.to, sessions, engine: c.engine }).catch(() => ({ error: '网络错误' }));
    rd.disabled = false;
    if (r.error) return toast(r.error, 4000);
    location.hash = '#/summary/' + r.id;
  } else if (sd) {
    sd.disabled = true;
    const r = await post(`/api/summaries/${sd.dataset.sumSend}/send`).catch(() => ({ error: '网络错误' }));
    sd.disabled = false;
    toast(r.error ? '发送失败:' + r.error : '已发送到' + r.to, r.error ? 5000 : 2000);
  } else if (dl && confirm('删除这份总结?')) {
    await post(`/api/summaries/${dl.dataset.sumDel}/delete`).catch(() => null);
    location.hash = '#/summary';
  }
});

// ---------- 交互 ----------
document.querySelectorAll('#tabs [data-tab]').forEach(b => b.addEventListener('click', () => {
  state.tab = b.dataset.tab; localSet('tab', state.tab); renderSession();
}));
['#show-process', '#show-misc'].forEach(id => $(id).addEventListener('change', renderSession));

// QQ 机器人(data/qqbot.json 配好才有):侧栏顶部的连接状态,以及第一次发消息的用户等你允许
function renderQQ(qq) {
  state.qq = qq;
  const st = $('#qq-status');
  st.hidden = !qq.enabled;
  if (qq.enabled) {
    st.innerHTML = `<span class="dot ${qq.connected ? 'live' : 'off'}"></span>QQ`;
    st.title = qq.connected ? `QQ 机器人已连接 · 允许 ${qq.allowed} 个用户`
      : 'QQ 机器人未连接' + (qq.error ? ':' + qq.error : '') + '\n一直连不上?欢迎到 github.com/MiaowFisherSpeaker/MeowNotebook/issues 提 issue';
  }
  const pd = $('#qq-pending'), p = qq.pending;
  pd.hidden = !p;
  if (p) pd.innerHTML = `QQ 用户 <code>${esc(p.openid.slice(0, 8))}…</code> 发来:「${esc(p.text)}」<br>
    是你自己就允许它使用机器人(允许后它能在这台机器上运行 cc)。<br><button data-qq-allow="${esc(p.openid)}">允许</button>`;
}
$('#qq-pending').addEventListener('click', async e => {
  const b = e.target.closest('[data-qq-allow]'); if (!b) return;
  const r = await post('/api/qq/allow', { openid: b.dataset.qqAllow }).catch(() => ({ error: '网络错误' }));
  if (r.error) return toast(r.error, 4000);
  renderQQ(r.qq); toast('已允许,再在 QQ 里发一条消息试试', 3000);
});

// 整理版发回 QQ:QQ 只允许在你给机器人发消息后 60 分钟内回复,超时按钮变灰
function renderSendNote() {
  const b = $('#send-note');
  b.hidden = !(state.qq?.enabled && state.data?.note);
  b.disabled = !state.qq?.can_send;
  b.title = state.qq?.can_send ? '把整理版正文作为文字发到 QQ' : 'QQ 只允许在你给机器人发消息后 60 分钟内回复:先在 QQ 里给机器人发一条消息';
}
$('#send-note').addEventListener('click', async () => {
  const b = $('#send-note'), sid = state.data?.meta.id; if (!sid) return;
  b.disabled = true;
  const r = await post(`/api/sessions/${sid}/send-note`).catch(() => ({ error: '网络错误' }));
  b.disabled = false;
  toast(r.error ? '发送失败:' + r.error : '整理版已发送到' + r.to, r.error ? 5000 : 2000);
});

document.querySelectorAll('[data-copy]').forEach(b => b.addEventListener('click', async () => {
  const m = state.data?.meta; if (!m) return;
  const cwd = (m.cwd || '').replace(/'/g, "'\\''");
  const text = b.dataset.copy === 'resume'
    ? (m.cli === 'dsh' ? m.id : (cwd ? `cd '${cwd}' && ` : '') + `${resumeCmd(m.cli)} ${m.id}`)
    : `/qa-notes ${m.id}`;
  try { await navigator.clipboard.writeText(text); toast('已复制: ' + text); }
  catch { prompt('复制下面的命令', text); }
}));
$('#dsh-note').addEventListener('click', async () => {
  const sid = state.data?.meta.id, button = $('#dsh-note');
  if (!sid || button.disabled) return;
  const url = `/api/dsh/${sid}/note`;
  button.disabled = true; button.textContent = '正在整理…';
  try {
    let result = await post(url, {});
    while (result.status === 'running') {
      await new Promise(resolve => setTimeout(resolve, 2000));
      result = await api(url);
    }
    if (result.error) return toast(result.error, 4500);
    if (state.sid === sid) { state.tab = 'note'; await loadSession(true); }
    toast('整理版已生成');
  } catch { toast('无法读取整理进度，请稍后再试', 3500); }
  finally { button.disabled = false; button.textContent = state.data?.note ? '重新生成整理版' : '生成整理版'; }
});
// ---------- 布局:面板(会话 / 文件 / 终端)放在左 / 右 / 底三个停靠区,拖标题移动,同一区的多个面板变成标签页 ----------
const narrow = matchMedia('(max-width: 900px)');
const PANELS = {
  sessions: { title: '会话', icon: 'chat' },
  files: { title: '文件', icon: 'folder' },
  changes: { title: '改动', icon: 'changes' },
  side: { title: '侧栏讨论', icon: 'side' },
  terminal: { title: '终端', icon: 'term' },
};
const ZONE_NAMES = { left: '左侧', right: '右侧', bottom: '底部' };
const SIZE = { left: [200, 640], right: [320, 1400], bottom: [120, 2000] };
function defaultLayout() {
  return { v: 2, zones: {
    left: { panels: ['sessions', 'files'], active: 'sessions', open: true, size: 300 },
    right: { panels: ['changes', 'side'], active: 'changes', open: false, size: 520 },
    bottom: { panels: ['terminal'], active: 'terminal', open: false, size: 300 },
  } };
}
function loadLayout() {
  let l = null;
  try { l = JSON.parse(localGet('layout', 'null')); } catch {}
  if (!l || !(l.v >= 1)) {  // 从旧版本迁移:终端位置 / 尺寸、侧栏开关、侧栏标签
    l = defaultLayout();
    const z = l.zones;
    if (localGet('dockPos', '') === 'right') { z.bottom.panels = []; z.bottom.active = null; z.right.panels.push('terminal'); z.right.active = 'terminal'; z.right.open = true; }
    const w = +localGet('dockW', '0'), h = +localGet('dockH', '0');
    if (w) z.right.size = w;
    if (h) z.bottom.size = h + 31;  // 旧版只记终端本身的高度,新版含标题栏
    if (localGet('side', '1') === '0') z.left.open = false;
    if (localGet('side-tab', '') === 'files') z.left.active = 'files';
  }
  // v1 → v2:有了正文下方的输入框,终端默认收起(只有终端单独占着的那一处才收,和别的面板放在一起的不动)
  if (l.v === 1) {
    for (const z of Object.values(l.zones || {})) if (z.panels?.length === 1 && z.panels[0] === 'terminal') z.open = false;
    l.v = 2;
  }
  // 少了的面板补回默认位置,多余 / 重复的去掉
  const seen = new Set();
  for (const z of Object.values(l.zones)) {
    z.panels = z.panels.filter(p => PANELS[p] && !seen.has(p) && seen.add(p));
    if (!z.panels.includes(z.active)) z.active = z.panels[0] || null;
  }
  const d = defaultLayout().zones;
  for (const p of Object.keys(PANELS)) if (!seen.has(p)) {
    const zn = Object.keys(d).find(k => d[k].panels.includes(p));
    if ((p === 'changes' || p === 'side') && !l.zones[zn].panels.length) l.zones[zn].open = false;
    l.zones[zn].panels.push(p); l.zones[zn].active ||= p;
  }
  return l;
}
let lay = loadLayout();
const saveLayout = () => localSet('layout', JSON.stringify(lay));
const zoneOf = p => Object.keys(lay.zones).find(k => lay.zones[k].panels.includes(p));
// 窄屏:左侧抽屉放除终端外的所有面板,终端固定在底部,不用右侧
function effective() {
  if (!narrow.matches) return lay.zones;
  const others = Object.keys(PANELS).filter(p => p !== 'terminal');
  return {
    left: { panels: others, active: others.includes(lay.mobile) ? lay.mobile : 'sessions', open: true, size: 300 },
    right: { panels: [], active: null, open: false, size: 0 },
    bottom: { panels: ['terminal'], active: 'terminal', open: !!lay.mobileTerminal && !dock.classList.contains('idle'), size: lay.mobileHeight || 300 },
  };
}
function panelShown(p) {
  const z = effective()[Object.keys(effective()).find(k => effective()[k].panels.includes(p))];
  return !!z && z.open && z.active === p && (!narrow.matches || p === 'terminal' || !document.body.classList.contains('side-hidden'));
}
function renderZones() {
  const E = effective();
  for (const [zn, z] of Object.entries(E)) {
    const el = $('#z-' + zn), body = el.querySelector('.zbody');
    for (const p of z.panels) {
      const pe = $('#p-' + p);
      if (pe.parentNode !== body) body.appendChild(pe);
      pe.hidden = p !== z.active;
    }
    el.hidden = !z.panels.length || !z.open;
    // 底部只放着终端、又没有打开会话时,只留一条标题栏
    el.classList.toggle('min', zn === 'bottom' && z.active === 'terminal' && dock.classList.contains('idle'));
    el.style.setProperty(zn === 'bottom' ? '--zh-bottom' : '--zw-' + zn, z.size + 'px');
    const tabs = z.panels.map(p => `<button class="ztab${p === z.active ? ' on' : ''}" data-p="${p}" title="点击切换;拖动可移到别处">` +
      `<svg class="i"><use href="#i-${PANELS[p].icon}"/></svg>${PANELS[p].title}</button>`).join('');
    el.querySelector('.zhead').innerHTML = tabs + `<span class="zinfo"></span><span class="sp"></span>` +
      (narrow.matches && zn === 'left' ? '<button class="zbtn" type="button" data-act="settings" title="设置" aria-label="设置"><svg class="i"><use href="#i-gear"/></svg></button>' : '') +
      (narrow.matches ? '' : `<button class="zbtn" data-act="menu" title="移动面板 / 布局"><svg class="i"><use href="#i-more"/></svg></button>`) +
      `<button class="zbtn" data-act="close" aria-label="收起${zn === 'bottom' && z.active === 'terminal' ? '终端' : '面板'}" title="收起${zn === 'bottom' ? '(Ctrl/⌘+J)' : zn === 'left' ? '(Ctrl/⌘+B)' : ''}">${narrow.matches && zn === 'bottom' ? '收起' : '<svg class="i"><use href="#i-min"/></svg>'}</button>`;
  }
  document.querySelectorAll('#rail [data-panel]').forEach(b => b.classList.toggle('on', panelShown(b.dataset.panel)));
  if (panelShown('changes')) loadChanges();
  if (panelShown('side')) onSideShown();
  setZoneInfo();
  requestAnimationFrame(() => { fitTerm(); layoutMap(); spy(); syncDock(); });  // 终端显示 / 收起 → 连上 / 断开
}
// 底部收起成一条时,标题栏上显示终端状态
function setZoneInfo() {
  const zn = zoneOf('terminal'), el = $('#z-' + (narrow.matches ? 'bottom' : zn))?.querySelector('.zinfo');
  if (el) el.textContent = dock.classList.contains('idle') ? '打开会话后可用' : '';
}
function showPanel(p, toggle = false) {
  if (narrow.matches) {
    if (p === 'terminal') {
      lay.mobileTerminal = !toggle || !lay.mobileTerminal;
    } else {
      if (toggle && panelShown(p)) { showSide(false); return; }
      lay.mobile = p; document.body.classList.remove('side-hidden');
    }
  } else {
    const z = lay.zones[zoneOf(p)];
    if (toggle && panelShown(p)) z.open = false;
    else { z.open = true; z.active = p; }
  }
  saveLayout(); renderZones();
  if (panelShown(p)) {
    if (p === 'files') onFilesShown();
    if (p === 'side') onSideShown();
    if (p === 'terminal' && !narrow.matches) setTimeout(() => tv.term?.focus(), 50);
    if (p === 'sessions' && !toggle) $('#search').focus();
  }
}
function movePanel(p, to, before = null) {
  const from = lay.zones[zoneOf(p)], dest = lay.zones[to];
  from.panels = from.panels.filter(x => x !== p);
  if (from.active === p) from.active = from.panels[0] || null;
  const i = before ? dest.panels.indexOf(before) : -1;
  if (i >= 0) dest.panels.splice(i, 0, p); else dest.panels.push(p);
  dest.active = p; dest.open = true;
  saveLayout(); renderZones();
  if (p === 'files') onFilesShown();
}
function toggleZone(zn) {
  const z = lay.zones[zn];
  if (!z.panels.length) return;
  z.open = !z.open; saveLayout(); renderZones();
}
document.querySelectorAll('#rail [data-panel]').forEach(b => b.addEventListener('click', () => {
  // 在收藏 / 总结页点"会话":回到刚才的会话并展开列表,而不是把列表收起来
  if (b.dataset.panel === 'sessions' && $('#view').matches('.stars') && !$('#view').hidden && !narrow.matches) {
    showPanel('sessions');
    const sid = state.lastSid || [...tabset.list].filter(t => !isFileTab(t.id)).sort((x, y) => (y.used || 0) - (x.used || 0))[0]?.id;
    if (sid) location.hash = '#/s/' + sid;
    return;
  }
  showPanel(b.dataset.panel, true);
}));

// 标题栏:点标签切换,拖标签移动;"…"菜单;"−"收起
const zdrag = { p: null, x: 0, y: 0, on: false, target: null };
document.querySelectorAll('.zone .zhead').forEach(h => {
  h.addEventListener('pointerdown', e => {
    const t = e.target.closest('.ztab');
    if (!t || e.button !== 0 || narrow.matches) return;
    Object.assign(zdrag, { p: t.dataset.p, x: e.clientX, y: e.clientY, on: false, target: null });
  });
  h.addEventListener('click', e => {
    const t = e.target.closest('.ztab'), b = e.target.closest('.zbtn');
    const zn = h.parentNode.dataset.zone;
    if (narrow.matches && zn === 'bottom' && (t || b?.dataset.act === 'close')) {
      return showPanel('terminal', true);
    }
    if (t) {
      if (narrow.matches) { lay.mobile = t.dataset.p; saveLayout(); renderZones(); if (t.dataset.p === 'files') onFilesShown(); return; }
      const z = lay.zones[zn];
      if (z.active !== t.dataset.p) { z.active = t.dataset.p; saveLayout(); renderZones(); if (z.active === 'files') onFilesShown(); }
    } else if (b?.dataset.act === 'close') {
      if (narrow.matches && zn === 'left') showSide(false); else toggleZone(zn);
    } else if (b?.dataset.act === 'menu') openZoneMenu(zn, b);
  });
});
function dropTarget(x, y) {
  const W = innerWidth, H = innerHeight, rail = $('#rail').offsetWidth;
  const head = document.elementsFromPoint(x, y).find(el => el.classList?.contains('zhead'));
  const z = head ? head.parentNode.dataset.zone : x < rail + Math.min(320, W * .22) ? 'left' : x > W - Math.min(380, W * .25) ? 'right'
    : y > H * .62 ? 'bottom' : null;
  if (!z) return null;
  const el = $('#z-' + z), shown = !el.hidden;
  const r = shown ? el.getBoundingClientRect() : null;
  const box = shown ? { l: r.left, t: r.top, w: r.width, h: r.height }
    : z === 'left' ? { l: rail, t: 0, w: lay.zones.left.size, h: H }
    : z === 'right' ? { l: W - lay.zones.right.size, t: 0, w: lay.zones.right.size, h: H }
    : { l: rail + ($('#z-left').hidden ? 0 : $('#z-left').offsetWidth), t: H - lay.zones.bottom.size,
        w: $('#center').offsetWidth, h: lay.zones.bottom.size };
  const tab = head && document.elementsFromPoint(x, y).find(el => el.classList?.contains('ztab'));
  return { z, box, before: tab && tab.dataset.p !== zdrag.p ? tab.dataset.p : null };
}
addEventListener('pointermove', e => {
  if (!zdrag.p) return;
  if (!zdrag.on) {
    if (Math.hypot(e.clientX - zdrag.x, e.clientY - zdrag.y) < 6) return;
    zdrag.on = true;
    document.body.classList.add('dragging');
    $('#drop').hidden = false;
    $('#drop-ghost').textContent = PANELS[zdrag.p].title;
  }
  const g = $('#drop-ghost'); g.style.left = e.clientX + 'px'; g.style.top = e.clientY + 'px';
  // 遮罩挡住了下面的元素,找落点时先让它不接收指针
  $('#drop').style.pointerEvents = 'none';
  const t = zdrag.target = dropTarget(e.clientX, e.clientY);
  $('#drop').style.pointerEvents = '';
  const h = $('#drop-hint');
  h.classList.toggle('on', !!t);
  if (t) {
    Object.assign(h.style, { left: t.box.l + 6 + 'px', top: t.box.t + 6 + 'px', width: t.box.w - 12 + 'px', height: t.box.h - 12 + 'px' });
    h.dataset.label = `放到${ZONE_NAMES[t.z]}`;
  }
});
addEventListener('pointerup', () => {
  if (!zdrag.p) return;
  const { p, on, target } = zdrag;
  zdrag.p = null;
  if (!on) return;
  document.body.classList.remove('dragging');
  $('#drop').hidden = true; $('#drop-hint').classList.remove('on');
  if (target && (zoneOf(p) !== target.z || target.before)) movePanel(p, target.z, target.before);
});
addEventListener('pointercancel', () => { zdrag.p = null; document.body.classList.remove('dragging'); $('#drop').hidden = true; });

function openZoneMenu(zn, btn) {
  const z = lay.zones[zn], m = $('#zmenu');
  const items = z.active ? Object.keys(ZONE_NAMES).filter(k => k !== zn)
    .map(k => `<button data-move="${k}">把「${PANELS[z.active].title}」移到${ZONE_NAMES[k]}</button>`) : [];
  m.innerHTML = items.join('') + '<hr><button data-reset>恢复默认布局</button>';
  m.hidden = false;
  const r = btn.getBoundingClientRect();
  m.style.left = Math.min(innerWidth - m.offsetWidth - 8, r.right - m.offsetWidth) + 'px';
  m.style.top = (r.bottom + 4 + m.offsetHeight > innerHeight ? r.top - m.offsetHeight - 4 : r.bottom + 4) + 'px';
  m.onclick = e => {
    const b = e.target.closest('button'); if (!b) return;
    m.hidden = true;
    if (b.dataset.move) movePanel(z.active, b.dataset.move);
    else if ('reset' in b.dataset) resetLayout();
  };
}
document.addEventListener('pointerdown', e => { if (!e.target.closest('#zmenu, .zbtn')) $('#zmenu').hidden = true; });
function resetLayout() { lay = defaultLayout(); saveLayout(); renderZones(); toast('已恢复默认布局'); }

// 拖边缘调整大小
document.querySelectorAll('.zone .zsplit').forEach(sp => sp.addEventListener('pointerdown', e => {
  if (e.button !== 0) return;
  e.preventDefault();
  const zn = sp.parentNode.dataset.zone, z = lay.zones[zn], el = sp.parentNode;
  const vert = zn === 'bottom';
  document.body.classList.add('resizing', vert ? 'ns' : 'ew'); sp.classList.add('on');
  const move = ev => {
    const r = el.getBoundingClientRect();
    let v = zn === 'left' ? ev.clientX - r.left : zn === 'right' ? r.right - ev.clientX : r.bottom - ev.clientY;
    const max = vert ? innerHeight - 140 : Math.min(SIZE[zn][1], innerWidth - 420);
    const size = Math.round(Math.max(SIZE[zn][0], Math.min(max, v)));
    if (vert && narrow.matches) lay.mobileHeight = size;
    else z.size = size;
    el.style.setProperty(vert ? '--zh-bottom' : '--zw-' + zn, size + 'px');
  };
  const up = () => {
    removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up);
    document.body.classList.remove('resizing', 'ns', 'ew'); sp.classList.remove('on');
    saveLayout(); fitTerm(); layoutMap();
  };
  addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up);
}));
// Ctrl/⌘+B 收起 / 展开左侧,Ctrl/⌘+J 底部。焦点在终端里时不拦截(cc 自己用 Ctrl+B)
document.addEventListener('keydown', e => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.target.closest?.('.xterm, input, textarea:not(#cm-text)')) return;
  const k = e.key.toLowerCase();
  if (k === 'b') { e.preventDefault(); narrow.matches ? showSide(document.body.classList.contains('side-hidden')) : toggleZone('left'); }
  else if (k === 'j') { e.preventDefault(); narrow.matches ? showPanel('terminal', true) : toggleZone(zoneOf('terminal')); }
});
window.addEventListener('resize', () => { if (!narrow.matches) requestAnimationFrame(fitTerm); });

// 窄屏(手机)上左侧停靠区是盖在内容上的抽屉:默认收起,点遮罩或选了会话 / 文件后自动收起
function showSide(on) {
  if (!narrow.matches) { lay.zones.left.open = on; saveLayout(); renderZones(); return; }
  document.body.classList.toggle('side-hidden', !on);
}
document.querySelectorAll('.show-side').forEach(b => b.addEventListener('click', () => showSide(true)));
$('#side-mask').addEventListener('click', () => showSide(false));
$('#z-left').addEventListener('click', e => {
  if (e.target.closest('[data-act="settings"]')) openSettings();
  if (narrow.matches && e.target.closest('a[href^="#/"]')) showSide(false);
});
// 指向别的网站的链接一律新标签页打开,不把本页跳走(桌面客户端里新标签页 = 系统默认浏览器)
document.addEventListener('click', e => {
  const a = e.target.closest?.('a[href]');
  if (!a || a.target || a.hasAttribute('download')) return;
  let u;
  try { u = new URL(a.getAttribute('href'), location.href); } catch { return; }
  if (u.origin === location.origin || !/^(https?|mailto):$/.test(u.protocol)) return;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
}, true);
// 桌面客户端:opener 插件在 window 上拦下 _blank 链接去调原生接口,网站页面没有这个权限,点了就没反应。抢在它前面用 window.open,由客户端交给系统浏览器
if (new URLSearchParams(location.search).get('shell') === 'desktop') document.addEventListener('click', e => {
  if (e.defaultPrevented || e.button !== 0) return;
  const a = e.target.closest?.('a[href]');
  if (!a || a.hasAttribute('download') || !/^(https?|mailto):$/.test(a.protocol)) return;
  if (a.target !== '_blank' && !e.ctrlKey && !e.shiftKey) return;
  e.preventDefault();
  window.open(a.href, '_blank', 'noopener');
});
function initSide() {
  document.body.classList.toggle('side-hidden', narrow.matches && /^#\/(s|f|stars|summary)\b/.test(location.hash));
  renderZones();
}
narrow.addEventListener?.('change', initSide);

// ---------- 图片查看:盖在当前页面上,有自己的网址 #/i/<会话>/<编号>,返回就回到原来的位置 ----------
const imgv = { open: false, under: null, fromApp: false, sid: null, k: null };
let curHash = null;  // 最近一次路由到的非图片网址:图片层下面那一页
function sessionImages(sid) {
  if (state.data?.meta.id !== sid) return [];
  return [...new Set(state.data.turns.flatMap(t => [...(t.q_images || []), ...(t.images || [])]))].sort((a, b) => a - b);
}
function showImage(sid, k) {
  if (!imgv.open) { imgv.under = curHash; imgv.fromApp = curHash !== null; }
  Object.assign(imgv, { open: true, sid, k });
  const src = `/api/image/${sid}/${k}`, list = sessionImages(sid), i = list.indexOf(k);
  $('#iv-img').src = src;
  $('#iv-raw').href = src; $('#iv-dl').href = src;
  $('#iv-n').textContent = i >= 0 ? `${i + 1} / ${list.length}` : '';
  $('#iv-prev').hidden = !(i > 0); $('#iv-next').hidden = !(i >= 0 && i < list.length - 1);
  $('#imgview').hidden = false;
  document.body.classList.add('iv-open');
}
function hideImage() {
  imgv.open = false;
  $('#imgview').hidden = true; $('#iv-img').removeAttribute('src');
  document.body.classList.remove('iv-open');
}
function closeImage() {  // 从页面里点开的:浏览器返回;直接打开的图片链接:回到它所在的会话
  if (imgv.fromApp) history.back(); else location.replace('#/s/' + imgv.sid);
}
function stepImage(d) {
  const list = sessionImages(imgv.sid), i = list.indexOf(imgv.k);
  if (i >= 0 && list[i + d] != null) location.replace(`#/i/${imgv.sid}/${list[i + d]}`);
}
$('#iv-close').addEventListener('click', closeImage);
$('#iv-prev').addEventListener('click', () => stepImage(-1));
$('#iv-next').addEventListener('click', () => stepImage(1));
$('#imgview').addEventListener('click', e => { if (e.target.id === 'imgview' || e.target.id === 'iv-stage') closeImage(); });
document.addEventListener('keydown', e => {
  if (!imgv.open) return;
  if (e.key === 'Escape') closeImage();
  else if (e.key === 'ArrowLeft') stepImage(-1);
  else if (e.key === 'ArrowRight') stepImage(1);
  else return;
  e.preventDefault(); e.stopPropagation();
}, true);

function route() {
  const im = location.hash.match(/^#\/i\/([\w-]+)\/(\d+)$/);
  if (im) { showImage(im[1], +im[2]); return; }  // 下面那一页原样保留
  if (imgv.open) {
    hideImage();
    if (location.hash === imgv.under) return;  // 关掉图片回到原页:不重新加载,阅读位置不变
  }
  if (curHash !== location.hash) {
    closeMenuReader();
    pdfPreview?.abort();
    pdfPreview = null;
  }
  curHash = location.hash;
  if (/^#\/g(\/|$)/.test(curHash)) { stash(); state.sid = null; state.data = null; renderSessions(); renderTabbar(); syncDock(); }
  if (window.groupsRoute?.(curHash)) return;  // 群聊(groups.js)
  const t = location.hash.match(/^#\/t\/([\w-]+)/);  // 旧链接:终端名 → 对应会话
  if (t) {
    const term = tv.terms.find(x => x.name === t[1]);
    location.replace(term ? '#/s/' + (term.sid || term.launch_sid) : '#');
    return;
  }
  const f = location.hash.match(/^#\/f\/([^@]*)(?:@(\d+))?$/);
  if (f) {
    let path;
    try { path = decodeURIComponent(f[1]); } catch { location.replace('#'); return; }
    stash(); openTab(FILE_TAB + path); openFile(path, f[2] ? +f[2] : null); return;
  }
  if (location.hash === '#/stars') {
    stash(); state.sid = null; state.data = null; renderSessions(); renderTabbar(); openStars(); return;
  }
  const sm = location.hash.match(/^#\/summary(?:\/([\w-]+))?$/);
  if (sm) { stash(); state.sid = null; state.data = null; renderSessions(); renderTabbar(); openSummary(sm[1] || null); return; }
  const m = location.hash.match(/^#\/s\/([\w-]+)(?:\/(\d+))?/);
  const sid = m ? m[1] : null;
  if (sessionExcluded(sid)) { location.replace('#'); return; }
  if (m?.[2]) state.jump = +m[2];
  if (sid && sid === state.sid && state.data && state.jump) { state.tab = 'raw'; renderSession(); jumpToTurn(); return; }
  if (sid === state.sid && (sid || !$('#empty').hidden) && !$('#view').matches('.file, .stars')) return;
  if (sid) state.lastSid = sid;
  stash();
  state.sid = sid; state.data = null; state.version = null;
  if (!sid) { $('#view').hidden = true; $('#empty').hidden = false; syncDock(); }
  const c = sid && tabset.cache.get(sid);
  if (sid) openTab(sid); else renderTabbar();
  renderSessions();
  if (c) { restore(c); loadSession(false); loadOlder(); }  // 缓存过:原样放回,只取增量
  else { $('#main').scrollTop = 0; loadSession(true); }
}
window.addEventListener('hashchange', () => { route(); reportFocus(); });

// 告诉服务器这个网页选中的是哪个会话:终端里 cca 不带参数时进入它(多个网页开着时以最近操作的为准)
const pageId = crypto.randomUUID?.() || String(Math.random()).slice(2) + Date.now();
function reportFocus() {
  if (document.hidden) return;
  post('/api/focus', { page: pageId, sid: state.sid?.split('_')[0] ?? null }).catch(() => {});
}
window.addEventListener('focus', reportFocus);

// 服务器推送变化(SSE):记录、整理版或终端变了才取数据。推送连着时不再每 3 秒轮询;
// 断开时(网络差、代理不支持)EventSource 自己重连,其间退回轮询。会话列表 / 当前会话另有 15 秒的兜底刷新。
const live = { ok: false, es: null, last: 0, listT: 0, listTimer: null };
function refreshList() {  // 记录在写时每秒都有变化,列表最多 5 秒(节能模式 15 秒)刷新一次
  if (live.listTimer) return;
  live.listTimer = setTimeout(() => { live.listTimer = null; live.listT = Date.now(); loadSessions(); },
    Math.max(0, (eco() ? 15000 : 5000) - (Date.now() - live.listT)));
}
function onChanged(ids) {
  if (document.hidden) { live.missed = true; return; }
  const known = new Set(state.sessions.map(s => s.id));
  if (state.sid && (ids.includes(state.sid) || ids.some(id => !known.has(id) && !id.includes('_')))) loadSession(false, true);  // 带 _ 的是支线,不在列表里
  refreshList();
}
function connectLive() {
  if (!window.EventSource) return;
  const es = live.es = new EventSource('/api/events?page=' + pageId);
  es.onmessage = e => {
    live.last = Date.now();
    let ev; try { ev = JSON.parse(e.data); } catch { return; }
    if (ev.hello && ev.version) onServerVersion(ev.version);
    if (ev.update) onUpdate(ev.update);
    if (ev.hello) {  // 连上 / 重连:断开期间的变化不会补推,全量刷新一次
      live.ok = true; netState(true);
      loadTerms(); loadSessions(); loadSession(false, true); reportFocus();  // 服务器可能刚重启过,不记得选中的会话
      loadDrafts(); if (cm.sid) loadQueue(cm.sid);
      if (!$('#settings').hidden || codexAcc.ballOpen) loadCodexAccounts();
      if (sideChat.parentSid && panelShown('side')) loadSides(sideChat.parentSid, sideChat.activeId);
      window.groupsHello?.();
      return;
    }
    if (ev.terms) onTerms(ev.terms);
    if (ev.dsh?.length) {
      if (document.hidden) live.missed = true;
      else {
        if (ev.dsh.includes(state.sid)) loadSession();
        // A list fetch that began before this event may still carry the old badge.
        Promise.resolve(sessionsReq).then(loadSessions);
      }
    }
    if (ev.changed) onChanged(ev.changed);
    if (ev.group || ev.groups) window.groupsEvent?.(ev);
    if (ev.queue && ev.queue.sid === cm.sid) { cm.queue = ev.queue.items; renderComposer(); }
    if (ev.drafts) loadDrafts();
    if (ev.codex_accounts) onCodexAccountsEvent();
    if (ev.codex_side) onCodexSideEvent(ev.codex_side);
  };
  es.onerror = () => { live.ok = false; };
}
// 服务器至少每 15 秒发一次;40 秒没动静 = 连接卡死了(网络差时浏览器不一定察觉),先退回轮询并重连
setInterval(() => {
  if (!live.ok || Date.now() - live.last < 40000) return;
  live.ok = false; live.es.close(); connectLive();
}, 5000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) reportFocus();
  if (document.hidden || !live.missed) return;
  live.missed = false; loadSession(false, true); loadSessions();
});
// 推送断开时的轮询:3 秒(节能模式 6 秒);兜底的全量刷新:15 秒(节能模式 60 秒)
const tick = { n: 0, full: Date.now() };
setInterval(() => {
  if (document.hidden || (eco() && ++tick.n % 2)) return;
  if (state.data?.meta.cli === 'dsh' || (!live.ok && (state.data?.active || tv.name))) loadSession(false, true);
  if (!live.ok) { loadTerms(); if (sideChat.detail?.running) refreshActiveSide(sideChat.activeId); }
}, 3000);
setInterval(() => {
  if (document.hidden || Date.now() - tick.full < (eco() ? 60000 : 15000) - 1000) return;
  tick.full = Date.now();
  loadSessions(); if (state.data && (live.ok || !state.data.active)) loadSession(false, true);
}, 5000);
function setEco(on) {
  state.eco = on; localSet('eco', on ? '1' : '0');
  const b = $('#eco');
  b.classList.toggle('on', on);
  b.title = on ? '节能模式已开:光标不闪,后台标签页 20 秒后断开终端(切回自动重连),降低刷新频率。点击关闭'
    : '节能模式已关:实时刷新,光标闪烁,后台也保持终端连接。点击开启';
  if (tv.term) tv.term.options.cursorBlink = !on;
  $('#set-eco').checked = on;
}
$('#eco').addEventListener('click', () => { setEco(!state.eco); toast(state.eco ? '节能模式已开' : '节能模式已关'); });
// ---------- 设置:主题、节能、布局、版本与更新 ----------
// 客户端打开时带上平台、版本、服务器和转发列表。网站没有原生接口权限。
const shell = (() => {
  const q = new URLSearchParams(location.search);
  const android = q.get('shell') === 'android';
  if (!android && q.get('shell') !== 'desktop') return null;
  const fw = (q.get('fw') || '').split(',').filter(Boolean).map(x => {
    const m = x.match(/^(\d+):(.*):(\d+)$/); return m && { local: +m[1], host: m[2], remote: +m[3] };
  }).filter(Boolean);
  const home = android ? 'https://tauri.localhost/index.html?manual=1' : q.get('home') || '';
  return { android, v: q.get('v') || '?', ch: q.get('ch') === 'dev' ? '开发版' : q.get('ch') === 'test' ? '测试版' : '正式版', srv: q.get('srv') || '', fw, home };
})();
// 左下角"连接"按钮:连的是哪台服务器、转发了哪些端口;切换服务器 / 管理转发回到客户端的登录页
if (shell) {
  const b = $('#conn-btn'), pop = $('#conn-pop');
  b.hidden = false;
  if (shell.android) {
    $('#set-shell-row span').textContent = 'Android 客户端';
    // 手机没有左侧图标栏,在抽屉底部保留管理连接的入口。
    const manage = document.createElement('button');
    manage.id = 'conn-mobile';
    manage.type = 'button';
    manage.textContent = '服务器连接与端口转发';
    manage.onclick = () => b.click();
    $('#z-left').append(manage);
  }
  const lines = shell.fw.length ? shell.fw.map((f, i) => `localhost:${f.local} → ${f.host}:${f.remote}${i ? '' : '(网页)'}`) : [location.host + '(直接打开)'];
  b.title = `已连接 ${shell.srv}\n` + lines.join('\n');
  let auto = null;  // 客户端自动转发的端口;null = 还没收到(旧版客户端没有这功能,或网站是旧的)
  let why = '还没收到客户端的端口列表';
  // 链接写服务器上的端口号:客户端会换成实际转发到的本机端口,再交给系统浏览器
  const autoList = () => !auto ? (shell.fw.length ? `<div class="sub2">自动转发</div><ul><li><span class="nm">${esc(why)}</span></li></ul>` : '') : `<div class="sub2">自动转发(终端里的程序开了端口就会出现)</div>` + (auto.length ? `<ul>${auto.map(f =>
    `<li><span class="k">自动</span><span>${f.local}${f.local !== f.remote ? ' → ' + f.remote : ''}</span><span class="nm" title="${esc(f.name)}">${esc(f.name)}</span>` +
    `<a href="http://localhost:${f.remote}/" data-remote-port="${f.remote}" target="_blank">打开</a></li>`).join('')}</ul>` : '<ul><li><span class="nm">现在没有</span></li></ul>');
  const draw = () => { pop.innerHTML = `<div class="t"><span class="dot live"></span>${esc(shell.srv || location.host)}</div>
    <div class="sub2">${shell.android ? 'Android' : '桌面客户端'} ${esc(shell.v)} · ${esc(shell.ch)} · ${shell.fw.length ? 'SSH 端口转发' : '直接打开网址'}</div>
    ${shell.fw.length ? `<ul>${shell.fw.map((f, i) => `<li><span class="k">${i ? '转发' : '网页'}</span><span>${f.local} → ${esc(f.host)}:${f.remote}</span>${i ? `<a href="http://localhost:${f.local}/" data-remote-port="${f.remote}" target="_blank">打开</a>` : ''}</li>`).join('')}</ul>` : ''}
    ${autoList()}
    ${shell.home ? '<button class="go btn-primary" id="conn-home">切换服务器 / 管理转发</button>' : ''}`; };
  draw();
  window.ccnbPorts = list => {  // 客户端每隔几秒调用一次
    if (auto && JSON.stringify(auto) === JSON.stringify(list)) return;
    const fresh = auto ? list.filter(f => !auto.some(x => x.remote === f.remote)) : [];
    auto = list; draw();
    b.querySelector('.cnum').textContent = list.length || '';
    if (fresh.length) toast('已自动转发 ' + fresh.map(f => `localhost:${f.local}`).join('、'));
  };
  b.addEventListener('click', async () => {
    pop.hidden = !pop.hidden;
    if (pop.hidden || auto) return;
    try {  // 没收到列表:分清是网站旧还是客户端旧
      const res = await fetch('/api/ports');
      why = res.status === 404 ? '网站还是旧版,重启后才支持' : `没收到客户端的端口列表(客户端 ${shell.v} 可能还没有这个功能,需要更新)`;
    } catch { why = '连不上网站'; }
    if (!auto) draw();
  });
  document.addEventListener('pointerdown', e => { if (!e.target.closest('#conn-pop, #conn-btn, #conn-mobile')) pop.hidden = true; });
  pop.addEventListener('click', e => {
    if (e.target.closest('#conn-home')) location.replace(shell.home);
    const port = e.target.closest('[data-remote-port]')?.dataset.remotePort;
    if (+port === cliInfo('dsh')?.port) { e.preventDefault(); openDshWeb(); }
  });
}
// ---------- 悬浮球:到服务器的延迟、三个 agent 的额度 ----------
const ball = { el: $('#ball'), pop: $('#ball-pop'), rtt: [], agents: null, load: null, loadT: 0, loading: false, timer: 0, pingT: 0, pinging: false, fast: 0 };
const ballOn = () => localGet('ball', '1') === '1';
const rttColor = ms => ms == null ? 'var(--danger)' : ms < 150 ? 'var(--live)' : ms < 500 ? '#d97706' : 'var(--danger)';
const usedColor = u => u >= 90 ? 'var(--danger)' : u >= 70 ? '#d97706' : 'var(--live)';
// 重置时间已过:那个窗口已经清零,旧数字不作数
const winUsed = w => w.reset && w.reset * 1000 < Date.now() ? 0 : w.used;
const ballShort = id => ({ claude: 'C', codex: 'X', agy: 'A' })[id] || id[0].toUpperCase();
function untilText(w) {
  if (!w.reset) return w.reset_text ? w.reset_text + ' 重置' : '';
  const m = Math.round((w.reset * 1000 - Date.now()) / 60000);
  if (m <= 0) return '已重置';
  return (m < 60 ? `${m} 分钟` : m < 1440 ? `${Math.floor(m / 60)} 小时 ${m % 60} 分` : `${Math.floor(m / 1440)} 天 ${Math.floor(m % 1440 / 60)} 小时`) + '后重置';
}
async function ballPing() {
  if (!ballOn() || document.hidden || ball.pinging) return;
  ball.pinging = true; ball.pingT = Date.now();
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 8000), t0 = performance.now();
  let ms = null;
  try { const r = await fetch('/api/version', { signal: ctl.signal, cache: 'no-store' }); await r.text(); if (r.ok) ms = Math.round(performance.now() - t0); } catch {}
  clearTimeout(timer); ball.pinging = false;
  if (document.hidden) return;  // 测的中途切到后台了,数字不准
  ball.rtt.push(ms); if (ball.rtt.length > 40) ball.rtt.shift();
  drawBall();
}
async function ballQuota(why) {
  if (!ballOn()) return;
  const r = await (why ? post('/api/quota', { why }) : api('/api/quota')).catch(() => null);
  if (!r?.agents) { ball.agents ??= []; drawBall(); return; }
  ball.agents = r.agents; drawBall();
  clearTimeout(ball.fast);
  if (r.agents.some(a => a.busy)) ball.fast = setTimeout(ballQuota, 3000);  // 正在查:等结果
}
async function ballLoad() {
  if (!ballOn() || document.hidden || ball.loading) return;
  ball.loading = true; ball.loadT = Date.now();
  const r = await api('/api/load').catch(() => null);
  ball.loading = false;
  ball.load = r?.verdict ? { ...r, at: Date.now() } : r?.error === 'not found' ? { old: true } : ball.load;  // 网站是旧版
  drawBall();
}
const gb = b => b >= 1 << 30 ? (b / (1 << 30)).toFixed(1) + ' GB' : Math.round(b / (1 << 20)) + ' MB';
const verdictColor = l => ({ ok: 'var(--live)', warn: '#d97706', bad: 'var(--danger)' })[l?.verdict?.[0]] || 'var(--muted)';
function loadHTML() {
  const l = ball.load;
  if (!l) return '<div class="bp-h"><b>服务器负载</b></div><div class="bp-sub">读取中…</div>';
  if (l.old) return '<div class="bp-h"><b>服务器负载</b></div><div class="bp-sub">网站还是旧版,重启后才支持</div>';
  const bar = (k, u, v, r = '') => `<div class="bp-w"><span class="k">${k}</span><i class="ci-bar"><i style="width:${Math.min(100, u)}%;background:${usedColor(u)}"></i></i><span class="v">${v}</span><span class="r">${r}</span></div>`;
  const m = l.mem, d = l.disk, k = l.link, stale = Date.now() - l.at > 90000;
  return `<div class="bp-h"><b>服务器负载</b><span class="sp"></span><span class="bp-sub">${stale ? fmtTime(l.at / 1000) : ''}</span></div>
    <div class="bp-verdict" style="color:${verdictColor(l)}">${esc(l.verdict[1])}</div>` +
    (l.cpu != null ? bar('CPU', l.cpu, Math.round(l.cpu) + '%', `${l.ncpu} 核 · load ${l.load ? l.load.join(' / ') : '–'}${l.iowait >= 5 ? ` · 等磁盘 ${Math.round(l.iowait)}%` : ''}`) : '') +
    (m ? bar('内存', 100 * (1 - m.avail / m.total), gb(m.total - m.avail) + ' / ' + gb(m.total), m.swap_total ? `交换区 ${gb(m.swap_used)} / ${gb(m.swap_total)}` : '') : '') +
    (d ? bar('磁盘', 100 * (1 - d.free / d.total), '剩 ' + gb(d.free)) : '') +
    (k ? `<div class="bp-w"><span class="k">SSH 链路</span><span></span><span class="v" style="color:${k.loss >= 8 ? 'var(--danger)' : k.loss >= 3 ? '#d97706' : ''}">${k.loss == null ? '数据太少' : `重传 ${k.loss}%`}</span>` +
      `<span class="r">${k.conns} 条连接 · ${k.recent ? '最近一分钟' : '连上以来'}发 ${k.sent} 包、重传 ${k.retrans} · 往返 ${k.rtt} ms</span></div>` : '') +
    (l.top.length ? `<div class="bp-sub bp-top">${l.top.map(p => `<span>${esc(p.name)} <i>${p.pid}</i> · CPU ${Math.round(p.cpu)}% · ${gb(p.rss)}</span>`).join('')}</div>` : '');
}
function drawBall() {
  const ms = ball.rtt.at(-1), m = ball.el.querySelector('.ms');
  m.textContent = !ball.rtt.length ? '–' : ms == null ? '断开' : ms < 1000 ? ms + 'ms' : (ms / 1000).toFixed(1) + 's';
  m.style.color = ball.rtt.length ? rttColor(ms) : '';
  const tops = (ball.agents || []).map(a => ({ a, u: a.windows.length ? Math.max(...a.windows.map(winUsed)) : null }));
  setHTML(ball.el.querySelector('.bars'), tops.map(({ a, u }) =>
    `<i><b style="height:${u == null ? 0 : Math.max(6, u)}%;background:${usedColor(u || 0)}"></b><s>${esc(ballShort(a.id))}</s></i>`).join(''));
  ball.el.classList.toggle('hot', ball.load?.verdict?.[0] === 'bad');
  ball.el.title = ['到服务器 ' + m.textContent, ...(ball.load?.verdict ? [ball.load.verdict[1]] : []), ...tops.map(({ a, u }) => `${a.label} ${u == null ? '暂无数据' : `最紧的一项已用 ${Math.round(u)}%`}`)].join('\n');
  if (!ball.pop.hidden) drawBallPop();
}
// ---------- Codex 多账号切换 ----------
const codexAcc = {
  state: null, loading: false, switching: '', ballOpen: false,
  pendingStop: null, blockError: '', renaming: '', confirmDelete: '', adding: false, loginPoll: 0,
};
function copyPlain(text, msg = '已复制') {
  if (!text) return;
  if (writeCopyData({ 'text/plain': text })) { toast(msg); return; }
  navigator.clipboard?.writeText(text).then(() => toast(msg)).catch(() => toast('复制失败'));
}
function cxShortWin(name) {
  return name === '5 小时' ? '5h' : name === '本周' ? '周' : name;
}
function cxQuotaInline(q, compact = false) {
  if (!q?.windows?.length) return '';
  return q.windows.map(w => {
    const u = Math.round(winUsed(w));
    const nm = compact ? cxShortWin(w.name) : w.name;
    return compact
      ? `<span style="color:${usedColor(u)}">${esc(nm)} ${u}%</span>`
      : `<span class="cx-q-chip" style="color:${usedColor(u)}">${esc(nm)} ${u}%</span>`;
  }).join(compact ? ' · ' : '');
}
function cxPendingStopHTML(inBall = false) {
  const p = codexAcc.pendingStop;
  if (!p) return '';
  const terms = p.processes?.notebook_terms || [];
  const busy = codexAcc.switching === p.id;
  return `<div class="cx-box warn">
    <div>切换到 <b>${esc(p.label)}</b> 前，需先结束 ${terms.length} 个 MeowNotebook 内的 Codex 终端：</div>
    ${terms.length ? `<ul class="cx-terms">${terms.map(t => `<li>${esc(t.title || t.name)}</li>`).join('')}</ul>` : ''}
    <div class="bp-sub">会话记录全部保留，发消息时会自动以新账号继续；当前账号的最新 token 会先同步存档。</div>
    <div class="cx-box-acts">
      <button type="button" data-cx-cancel-stop ${busy ? 'disabled' : ''}>取消</button>
      <button type="button" class="btn-primary" data-cx-confirm-stop ${busy ? 'disabled' : ''}>${busy ? '切换中…' : (inBall ? '结束终端并切换' : '结束以上终端并切换')}</button>
    </div>
  </div>`;
}
function ballCodexSwitcherHTML() {
  const st = codexAcc.state;
  if (!st) return `<div class="bp-cx"><div class="bp-sub">${codexAcc.loading ? '读取账号列表…' : '暂无账号信息'}</div></div>`;
  const dupEmails = new Set();
  const seenEmails = new Set();
  for (const a of st.accounts || []) {
    if (!a.email) continue;
    const k = a.email.toLowerCase();
    if (seenEmails.has(k)) dupEmails.add(k); else seenEmails.add(k);
  }
  const rows = (st.accounts || []).map(a => {
    const busy = codexAcc.switching === a.id;
    const subParts = [];
    if (a.email && a.email !== a.label) subParts.push(a.email);
    if (a.account_id_short && (dupEmails.has((a.email || '').toLowerCase()) || !a.email)) subParts.push('..' + a.account_id_short);
    const qHtml = cxQuotaInline(a.quota, true);
    const dis = a.active || !st.store_ok || !!codexAcc.switching;
    return `<button type="button" class="bp-cx-row${a.active ? ' active' : ''}" data-cx-switch="${esc(a.id)}" ${dis ? 'disabled' : ''}>
      <i class="bp-cx-dot"></i>
      <span class="bp-cx-main">
        <span class="bp-cx-name"><span>${esc(a.label)}</span>${a.plan ? `<span class="badge">${esc(a.plan)}</span>` : ''}</span>
        ${subParts.length ? `<span class="bp-cx-sub">${esc(subParts.join(' · '))}</span>` : ''}
      </span>
      <span class="bp-cx-q">${busy ? '切换中…' : (qHtml || (a.active ? '<span class="bp-sub">当前</span>' : '<span class="bp-sub">切换</span>'))}</span>
    </button>`;
  }).join('');
  return `<div class="bp-cx">
    ${!st.store_ok ? `<div class="bp-err">${esc(st.store_error || '凭据模式不支持')}</div>` : ''}
    ${st.active && !st.active_saved ? `<div class="bp-cx-note"><span>当前登录尚未存档</span><span class="sp"></span><button type="button" class="link" data-cx-save-cur>保存当前</button></div>` : ''}
    ${rows ? `<div class="bp-cx-list">${rows}</div>` : '<div class="bp-sub">还没有已保存的账号，点下方「管理 / 添加」开始。</div>'}
    ${cxPendingStopHTML(true)}
    ${codexAcc.blockError ? `<div class="bp-err" style="margin-top:5px">${esc(codexAcc.blockError)}</div>` : ''}
    <div class="bp-cx-foot">
      <span class="bp-sub">${st.login?.status === 'waiting' ? '正在登录新账号…' : '只换 auth.json'}</span>
      <span class="sp"></span>
      <button type="button" class="link" data-cx-manage>管理 / 添加账号…</button>
    </div>
  </div>`;
}
function syncCodexLoginPoll() {
  clearTimeout(codexAcc.loginPoll);
  const st = codexAcc.state?.login?.status;
  if (st === 'starting' || st === 'waiting') {
    codexAcc.loginPoll = setTimeout(() => {
      if (!$('#settings').hidden || codexAcc.ballOpen || codexAcc.state?.login?.status === 'starting' || codexAcc.state?.login?.status === 'waiting') {
        loadCodexAccounts();
      }
    }, 2000);
  }
}
async function loadCodexAccounts() {
  codexAcc.loading = true;
  if (!$('#settings').hidden) renderCodexSettings();
  if (!ball.pop.hidden && codexAcc.ballOpen) drawBallPop();
  const r = await api('/api/codex/accounts').catch(() => null);
  codexAcc.loading = false;
  if (r && !r.error) {
    codexAcc.state = r;
    syncCodexLoginPoll();
  }
  if (!$('#settings').hidden) renderCodexSettings();
  if (!ball.pop.hidden) drawBallPop();
  return r;
}
function onCodexAccountsEvent() {
  if (ballOn()) ballQuota();
  if (!$('#settings').hidden || codexAcc.ballOpen || codexAcc.state?.login) loadCodexAccounts();
}
function codexAccLabel(id) {
  return codexAcc.state?.accounts?.find(a => a.id === id)?.label || id;
}
async function switchCodexAccount(id, stopNotebookTerms = false) {
  if (!id || codexAcc.switching) return;
  codexAcc.switching = id;
  codexAcc.blockError = '';
  if (!stopNotebookTerms) codexAcc.pendingStop = null;
  if (!$('#settings').hidden) renderCodexSettings();
  if (!ball.pop.hidden) drawBallPop();
  const r = await post('/api/codex/accounts/switch', { id, stop_notebook_terms: stopNotebookTerms }).catch(() => ({ error: '网络错误' }));
  codexAcc.switching = '';
  if (r.blocked) {
    if (r.can_stop_notebook) {
      codexAcc.pendingStop = { id, label: codexAccLabel(id), processes: r.processes, error: r.error };
    } else {
      codexAcc.pendingStop = null;
      codexAcc.blockError = r.error || '检测到正在运行的 Codex 进程';
      toast(codexAcc.blockError, 4500);
    }
  } else if (r.error) {
    codexAcc.pendingStop = null;
    codexAcc.blockError = r.error;
    toast('切换失败：' + r.error, 4500);
  } else {
    codexAcc.pendingStop = null;
    codexAcc.blockError = '';
    if (r.state) codexAcc.state = r.state;
    const lbl = r.account?.label || codexAccLabel(id);
    if (r.already_active) toast(`当前已经是 ${lbl}`);
    else toast(`已切换到 ${lbl}${r.daemon_restarted ? '（已重启 daemon）' : ''}`, 2600);
    if (r.daemon_warning) setTimeout(() => toast(r.daemon_warning, 4500), 2700);
    if (r.stopped_terms?.length) loadTerms();
    if (ballOn()) ballQuota();
  }
  if (!$('#settings').hidden) renderCodexSettings();
  if (!ball.pop.hidden) drawBallPop();
}
async function saveCurrentCodexAccount(label = '') {
  const r = await post('/api/codex/accounts/save', label ? { label } : {}).catch(() => ({ error: '网络错误' }));
  if (r.error) { toast('保存失败：' + r.error, 4000); return; }
  if (r.state) codexAcc.state = r.state;
  codexAcc.blockError = '';
  toast(`已保存当前账号：${r.account?.label || ''}`);
  if (ballOn()) ballQuota();
  if (!$('#settings').hidden) renderCodexSettings();
  if (!ball.pop.hidden) drawBallPop();
}
async function renameCodexAccount(id, label) {
  const clean = (label || '').trim();
  if (!clean) { toast('备注名不能为空'); return; }
  const r = await post('/api/codex/accounts/rename', { id, label: clean }).catch(() => ({ error: '网络错误' }));
  if (r.error) { toast('修改失败：' + r.error, 4000); return; }
  codexAcc.renaming = '';
  if (r.state) codexAcc.state = r.state;
  toast('已更新备注名');
  if (ballOn()) ballQuota();
  if (!$('#settings').hidden) renderCodexSettings();
  if (!ball.pop.hidden) drawBallPop();
}
async function deleteCodexAccount(id) {
  const r = await post('/api/codex/accounts/delete', { id }).catch(() => ({ error: '网络错误' }));
  if (r.error) { toast('删除失败：' + r.error, 4000); return; }
  codexAcc.confirmDelete = '';
  if (r.state) codexAcc.state = r.state;
  toast(`已删除存档 ${r.label || ''}（未登出当前登录）`, 2400);
  if (ballOn()) ballQuota();
  if (!$('#settings').hidden) renderCodexSettings();
  if (!ball.pop.hidden) drawBallPop();
}
async function startCodexLogin(label = '', restart = false) {
  codexAcc.blockError = '';
  const r = await post('/api/codex/login/start', { label: (label || '').trim() || null, restart }).catch(() => ({ error: '网络错误' }));
  if (r.error) { toast('启动登录失败：' + r.error, 4500); return; }
  codexAcc.adding = false;
  if (codexAcc.state) codexAcc.state = { ...codexAcc.state, login: r.login };
  syncCodexLoginPoll();
  renderCodexSettings();
  loadCodexAccounts();
}
async function cancelCodexLogin() {
  clearTimeout(codexAcc.loginPoll);
  await post('/api/codex/login/cancel').catch(() => {});
  if (codexAcc.state) codexAcc.state = { ...codexAcc.state, login: null };
  renderCodexSettings();
  if (!ball.pop.hidden) drawBallPop();
}
function renderCodexSettings() {
  const box = $('#set-codex');
  if (!box) return;
  const st = codexAcc.state;
  if (!st) {
    box.innerHTML = `<p class="tip">${codexAcc.loading ? '正在读取 Codex 账号状态…' : '无法读取 Codex 账号状态，网站重启到新版后生效。'}</p>`;
    return;
  }
  const ageText = at => {
    if (!at) return '';
    const m = Math.round((Date.now() / 1000 - at) / 60);
    return m < 1 ? '刚刚' : m < 60 ? `${m} 分钟前` : fmtTime(at);
  };
  let html = `<p class="tip">只切换 <code>auth.json</code> 快照，不改 <code>config.toml</code>，无常驻服务；切号前自动同步当前最新 token。</p>`;
  if (!st.available) {
    html += `<div class="cx-box warn">服务器上未检测到 <code>codex</code> 命令，安装 Codex CLI 后即可添加和切换账号。</div>`;
  }
  if (!st.store_ok) {
    html += `<div class="cx-box err">${esc(st.store_error)}</div>`;
  }
  if (st.live_error) {
    html += `<div class="cx-box warn">读取当前登录文件异常：${esc(st.live_error)}</div>`;
  }
  if (st.active && !st.active_saved) {
    html += `<div class="cx-box">当前登录 <b>${esc(st.active.label)}</b>${st.active.plan ? ` <span class="badge">${esc(st.active.plan)}</span>` : ''} 尚未存档到账号库。
      <div class="cx-box-acts"><button type="button" class="btn-primary" data-cx-save-cur ${!st.store_ok ? 'disabled' : ''}>保存当前账号</button></div></div>`;
  }

  const login = st.login;
  const loginActive = login && (login.status === 'starting' || login.status === 'waiting');
  html += `<div class="cx-bar">
    <button type="button" class="btn-primary" data-cx-add-toggle ${!st.available || !st.store_ok || loginActive ? 'disabled' : ''}>+ 添加新账号</button>
    ${st.active && st.active_saved ? `<button type="button" data-cx-save-cur ${!st.store_ok ? 'disabled' : ''} title="把当前 ~/.codex/auth.json 立即同步到存档">同步当前</button>` : ''}
    <span class="sp"></span>
    <button type="button" data-cx-refresh ${codexAcc.loading ? 'disabled' : ''}>${codexAcc.loading ? '刷新中…' : '刷新'}</button>
  </div>`;

  if (codexAcc.adding && !loginActive) {
    html += `<form class="cx-form" id="cx-add-form">
      <input type="text" id="cx-add-label" maxlength="48" placeholder="备注名（可选，如 工作号 / 个人号，留空用邮箱）">
      <button type="submit" class="btn-primary">开始登录</button>
      <button type="button" data-cx-add-cancel>取消</button>
    </form>`;
  }

  if (login) {
    if (login.status === 'starting') {
      html += `<div class="cx-box">正在独立临时目录启动 <code>codex login --device-auth</code>（不影响当前登录）…
        <div class="cx-box-acts"><button type="button" data-cx-login-cancel>取消</button></div></div>`;
    } else if (login.status === 'waiting') {
      const safeUrl = /^https:\/\//i.test(login.url || '') ? login.url : '';
      html += `<div class="cx-box">
        <div><b>添加新账号（device-auth）</b>${login.label ? ` · 备注：${esc(login.label)}` : ''}</div>
        <div class="cx-login-step"><span>1. 打开链接：</span>${safeUrl ? `<a href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">${esc(safeUrl)}</a>` : '<span>获取中…</span>'}</div>
        <div class="cx-login-step"><span>2. 输入代码：</span><span class="cx-code">${esc(login.code || '…')}</span>${login.code ? `<button type="button" data-cx-copy-code="${esc(login.code)}">复制代码</button>` : ''}</div>
        <div class="bp-sub">在浏览器完成登录授权后会自动导入存档，不会改动你当前正在用的账号（15 分钟内有效）。</div>
        <div class="cx-box-acts"><button type="button" data-cx-login-cancel>取消登录</button></div>
      </div>`;
    } else if (login.status === 'done') {
      const a = login.account;
      html += `<div class="cx-box ok">
        <div>已成功添加账号：<b>${esc(a?.label || '')}</b>${a?.email && a.email !== a.label ? `（${esc(a.email)}）` : ''}${a?.plan ? ` <span class="badge">${esc(a.plan)}</span>` : ''}</div>
        <div class="cx-box-acts">
          ${a && !a.active ? `<button type="button" class="btn-primary" data-cx-switch="${esc(a.id)}">立即切换到此账号</button>` : ''}
          <button type="button" data-cx-login-cancel>关闭</button>
        </div>
      </div>`;
    } else if (login.status === 'error') {
      html += `<div class="cx-box err">
        <div>添加账号失败：${esc(login.error || '未知错误')}</div>
        <div class="cx-box-acts">
          <button type="button" data-cx-login-retry>重试</button>
          <button type="button" data-cx-login-cancel>关闭</button>
        </div>
      </div>`;
    }
  }

  html += cxPendingStopHTML(false);
  if (codexAcc.blockError) {
    html += `<div class="cx-box err">${esc(codexAcc.blockError)}</div>`;
  }

  if (st.accounts.length) {
    html += `<div class="cx-list">` + st.accounts.map(a => {
      const busy = codexAcc.switching === a.id;
      const isRen = codexAcc.renaming === a.id;
      const isDel = codexAcc.confirmDelete === a.id;
      const metaParts = [];
      if (a.email && a.email !== a.label) metaParts.push(esc(a.email));
      if (a.account_id_short) metaParts.push(`ID ..${esc(a.account_id_short)}`);
      if (a.auth_mode && a.auth_mode !== 'chatgpt') metaParts.push(esc(a.auth_mode));
      const qHtml = cxQuotaInline(a.quota, false);
      const qAge = a.quota?.at ? `<span class="bp-sub">额度 ${esc(ageText(a.quota.at))}</span>` : '';
      return `<div class="cx-item${a.active ? ' active' : ''}">
        <div class="cx-top">
          <i class="bp-cx-dot" style="background:${a.active ? 'var(--live)' : 'var(--line-2)'}"></i>
          ${isRen
            ? `<form class="cx-ren" data-cx-ren-form="${esc(a.id)}"><input type="text" maxlength="48" value="${esc(a.label)}" aria-label="备注名"><button type="submit" class="btn-primary">保存</button><button type="button" data-cx-ren-cancel>取消</button></form>`
            : `<span class="cx-label" title="${esc(a.label)}">${esc(a.label)}</span>
               ${a.active ? '<span class="badge run">当前</span>' : ''}
               ${a.plan ? `<span class="badge">${esc(a.plan)}</span>` : ''}
               <span class="sp"></span>
               <span class="cx-acts">
                 ${a.active ? '' : `<button type="button" class="btn-primary" data-cx-switch="${esc(a.id)}" ${!st.store_ok || !!codexAcc.switching ? 'disabled' : ''}>${busy ? '切换中…' : '切换'}</button>`}
                 <button type="button" data-cx-ren="${esc(a.id)}">改名</button>
                 ${isDel
                   ? `<button type="button" class="danger" data-cx-del-ok="${esc(a.id)}">确认删除</button><button type="button" data-cx-del-no>取消</button>`
                   : `<button type="button" data-cx-del="${esc(a.id)}" title="仅删除存档，不会登出当前登录">删除</button>`}
               </span>`}
        </div>
        ${(metaParts.length || qHtml) ? `<div class="cx-meta">${metaParts.map(x => `<span>${x}</span>`).join('')}${qHtml}${qAge}</div>` : ''}
      </div>`;
    }).join('') + `</div>`;
  } else {
    html += `<p class="tip">还没有已保存的账号。可以点击「保存当前账号」存档当前登录，或点击「+ 添加新账号」添加新账号。</p>`;
  }

  const pr = st.processes || {};
  const procItems = [];
  if (pr.notebook_terms?.length) {
    procItems.push(`<li><b>Notebook Codex 终端（${pr.notebook_terms.length}）</b>：${esc(pr.notebook_terms.map(t => t.title || t.name).join('、'))}（切号时可一键结束，记录保留）</li>`);
  }
  if (pr.group_runs?.length) {
    procItems.push(`<li><b>群聊 Codex 任务（${pr.group_runs.length}）</b>：正在发言，需等结束后再切号</li>`);
  }
  if (pr.external?.length) {
    procItems.push(`<li><b>外部 Codex 进程（${pr.external.length}）</b>：PID ${esc(pr.external.map(p => p.pid).join(', '))}（请先在外部终端或 IDE 关闭后再切号）</li>`);
  }
  if (pr.daemon?.length) {
    procItems.push(`<li><b>codex app-server daemon</b>：运行中，切号后会自动重启加载新凭据</li>`);
  }
  if (procItems.length) {
    html += `<div class="cx-procs"><b>当前运行中的 Codex 进程</b><ul>${procItems.join('')}</ul></div>`;
  }

  box.innerHTML = html;
  if (codexAcc.adding) $('#cx-add-label')?.focus();
  if (codexAcc.renaming) {
    const inp = box.querySelector('.cx-ren input');
    if (inp) { inp.focus(); inp.select(); }
  }
}

function drawBallPop() {
  const ok = ball.rtt.filter(x => x != null), lost = ball.rtt.length - ok.length, top = Math.max(100, ...ok), now = ball.rtt.at(-1);
  const avg = ok.length ? Math.round(ok.reduce((a, b) => a + b, 0) / ok.length) : null;
  const age = a => { const m = Math.round((Date.now() / 1000 - a.at) / 60); return m < 1 ? '刚刚' : m < 60 ? m + ' 分钟前' : fmtTime(a.at); };
  const busy = ball.agents?.some(a => a.busy);
  const latency = $('#ball-latency');
  latency.style.color = rttColor(now);
  latency.textContent = ball.rtt.length ? now == null ? '没有响应' : now + ' ms' : '测量中';
  setHTML($('#ball-body'), `<div class="bp-spark">${ball.rtt.map(x => `<i style="height:${x == null ? 100 : Math.max(6, x / top * 100)}%;background:${rttColor(x)}"></i>`).join('')}</div>
    <div class="bp-sub">最近 ${ball.rtt.length} 次${avg != null ? ` · 平均 ${avg} · 最低 ${Math.min(...ok)} · 最高 ${Math.max(...ok)} ms` : ''}${lost ? ` · 失败 ${lost} 次` : ''}</div>
    ${loadHTML()}
    <div class="bp-h bp-sec"><b>额度</b><span class="sp"></span><button class="link" data-refresh ${busy ? 'disabled' : ''}>${busy ? '正在查…' : '刷新'}</button></div>` +
    (ball.agents == null ? '<div class="bp-sub">读取中…</div>' : !ball.agents.length ? '<div class="bp-sub">读不到额度:网络不通、网站还没重启到新版本,或服务器上没装这几个命令行。</div>' : ball.agents.map(a => {
      const cxAcc = a.id === 'codex' ? (codexAcc.state?.active || a.account) : null;
      const cxHead = a.id === 'codex'
        ? (cxAcc ? `<span class="bp-acc-pill" title="${esc(cxAcc.email || cxAcc.label)}${cxAcc.saved === false ? '（未存档）' : ''}">${esc(cxAcc.label)}</span>` : '') +
          `<button type="button" class="bp-acc-btn" data-cx-toggle>${codexAcc.ballOpen ? '收起' : '切号'}</button>`
        : '';
      return `<div class="bp-a"><div class="bp-n"><svg class="ct-i"><use href="#i-cli-${esc(a.id)}"/></svg><b>${esc(a.label)}</b>${a.plan ? `<span class="badge">${esc(a.plan)}</span>` : ''}${cxHead}<span class="sp"></span><span class="bp-sub">${a.busy ? '正在查…' : a.at ? age(a) : ''}</span></div>` +
        (a.id === 'codex' && codexAcc.ballOpen ? ballCodexSwitcherHTML() : '') +
        a.windows.map(w => { const u = winUsed(w); return `<div class="bp-w"><span class="k">${esc(w.name)}</span><i class="ci-bar"><i style="width:${u}%;background:${usedColor(u)}"></i></i><span class="v">已用 ${Math.round(u)}%</span><span class="r">${esc(untilText(w))}</span></div>`; }).join('') +
        (a.error ? `<div class="bp-err">${a.windows.length ? '这次没查到,上面是旧数据:' : '没查到:'}${esc(a.error)}</div>` : !a.windows.length && !a.busy ? '<div class="bp-sub">还没查过,点"刷新"</div>' : '') + '</div>';
    }).join('')));
  placeBallPop();
}
function showBallPop(open) {
  ball.pop.hidden = !open;
  ball.el.setAttribute('aria-expanded', String(open));
  if (!open) return;
  drawBallPop();
  $('#ball-body').scrollTop = 0;
  ballPing(); ballLoad(); ballQuota('open');
  if (codexAcc.ballOpen) loadCodexAccounts();
}
function placeBall(x, y) {
  const w = ball.el.offsetWidth || 54, h = ball.el.offsetHeight || 54;
  ball.x = Math.max(4, Math.min(innerWidth - w - 4, x)); ball.y = Math.max(4, Math.min(innerHeight - h - 4, y));
  ball.el.style.left = ball.x + 'px'; ball.el.style.top = ball.y + 'px';
  if (!ball.pop.hidden) placeBallPop();
}
function placeBallPop() {
  const b = ball.el.getBoundingClientRect(), p = ball.pop, w = p.offsetWidth, h = p.offsetHeight;
  if (narrow.matches) {
    p.style.left = Math.max(8, (innerWidth - w) / 2) + 'px';
    p.style.top = Math.max(8, Math.min(innerHeight - h - 8, b.top < innerHeight / 2 ? b.bottom + 8 : b.top - h - 8)) + 'px';
    return;
  }
  p.style.left = Math.max(8, Math.min(innerWidth - w - 8, b.left + b.width / 2 < innerWidth / 2 ? b.right + 8 : b.left - w - 8)) + 'px';
  p.style.top = Math.max(8, Math.min(innerHeight - h - 8, b.top + b.height / 2 - h / 2)) + 'px';
}
// 位置存成占窗口的比例:窗口大小变了也在差不多的地方
function ballHome() {
  let p = narrow.matches ? [1, 0] : [1, .62];
  try { const s = JSON.parse(localGet(narrow.matches ? 'mobileBallPos' : 'ballPos', 'null')); if (Array.isArray(s) && s.every(Number.isFinite)) p = s; } catch {}
  placeBall(p[0] * (innerWidth - 62) + 4, p[1] * (innerHeight - ball.el.offsetHeight - 8) + 4);
}
{
  let d = null, moved = false;
  ball.el.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    moved = false; d = { id: e.pointerId, dx: e.clientX - ball.x, dy: e.clientY - ball.y, x0: e.clientX, y0: e.clientY };
    ball.el.setPointerCapture(e.pointerId);
  });
  ball.el.addEventListener('pointermove', e => {
    if (!d || e.pointerId !== d.id) return;
    if (!moved && Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 5) return;
    moved = true; ball.el.classList.add('drag'); placeBall(e.clientX - d.dx, e.clientY - d.dy);
  });
  ball.el.addEventListener('lostpointercapture', () => {
    d = null; ball.el.classList.remove('drag');
    if (moved) localSet(narrow.matches ? 'mobileBallPos' : 'ballPos', JSON.stringify([(ball.x - 4) / Math.max(1, innerWidth - 62), (ball.y - 4) / Math.max(1, innerHeight - ball.el.offsetHeight - 8)]));
  });
  ball.el.addEventListener('click', () => {
    if (moved) { moved = false; return; }
    showBallPop(ball.pop.hidden);
  });
  $('#ball-close').addEventListener('click', () => { showBallPop(false); ball.el.focus({ preventScroll: true }); });
  document.addEventListener('pointerdown', e => { if (!ball.pop.hidden && !e.target.closest('#ball, #ball-pop')) showBallPop(false); });
  ball.pop.addEventListener('click', e => {
    if (e.target.closest('[data-refresh]')) return ballQuota('manual');
    if (e.target.closest('[data-cx-toggle]')) {
      codexAcc.ballOpen = !codexAcc.ballOpen;
      codexAcc.pendingStop = null;
      codexAcc.blockError = '';
      drawBallPop();
      if (codexAcc.ballOpen) loadCodexAccounts();
      return;
    }
    const sw = e.target.closest('[data-cx-switch]');
    if (sw && !sw.disabled) return switchCodexAccount(sw.dataset.cxSwitch, false);
    if (e.target.closest('[data-cx-confirm-stop]') && codexAcc.pendingStop) return switchCodexAccount(codexAcc.pendingStop.id, true);
    if (e.target.closest('[data-cx-cancel-stop]')) { codexAcc.pendingStop = null; drawBallPop(); return; }
    if (e.target.closest('[data-cx-save-cur]')) return saveCurrentCodexAccount();
    if (e.target.closest('[data-cx-manage]')) { showBallPop(false); openSettings('codex'); return; }
  });
  addEventListener('keydown', e => { if (e.key === 'Escape' && !ball.pop.hidden) showBallPop(false); });
  addEventListener('resize', ballHome);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) ballPing(); });
}
function setBall(on) {
  localSet('ball', on ? '1' : '0');
  ball.el.hidden = !on; showBallPop(false); $('#set-ball').checked = on;
  clearInterval(ball.timer); clearTimeout(ball.fast);
  if (!on) return;
  ballHome(); ballPing(); ballLoad(); ballQuota();
  // 延迟:10 秒一次(面板开着 2 秒,节能模式 60 秒);额度:每分钟看一眼缓存,节能模式不自动去查
  let n = 0;
  ball.timer = setInterval(() => {
    if (document.hidden) return;
    const gap = !ball.pop.hidden ? 2000 : eco() ? 60000 : 10000;
    if (Date.now() - ball.pingT >= gap - 100) ballPing();
    // 负载:面板开着 4 秒一次,平时 30 秒(节能模式 2 分钟)
    if (Date.now() - ball.loadT >= (!ball.pop.hidden ? 4000 : eco() ? 120000 : 30000) - 100) ballLoad();
    if (++n % 30 === 0) ballQuota(eco() ? undefined : 'auto');
  }, 2000);
}
$('#set-ball').addEventListener('change', e => setBall(e.target.checked));
setBall(ballOn());

appearance.connect(() => {
  cmMirrorFor = '';
  renderComposer();
  cmAutosize();
  requestAnimationFrame(() => { layoutMap(); spy(); fitTerm(); });
});
$('#set-eco').addEventListener('change', e => setEco(e.target.checked));
$('#set-reset').addEventListener('click', () => { resetLayout(); closeSettings(); });
function openSettings(focus) {
  $('#settings').hidden = false;
  $('#set-shell-row').hidden = !shell;
  if (shell) $('#set-shell').textContent = `${shell.v} · ${shell.ch}`;
  api('/api/update').then(onUpdate).catch(() => {});
  renderCodexSettings();
  loadCodexAccounts();
  if (focus === 'codex') requestAnimationFrame(() => $('#set-codex-sec')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
}
function closeSettings() {
  $('#settings').hidden = true;
  codexAcc.renaming = '';
  codexAcc.confirmDelete = '';
  codexAcc.adding = false;
}
$('#set-codex').addEventListener('click', e => {
  if (e.target.closest('[data-cx-refresh]')) { codexAcc.blockError = ''; return loadCodexAccounts(); }
  if (e.target.closest('[data-cx-save-cur]')) return saveCurrentCodexAccount();
  if (e.target.closest('[data-cx-add-toggle]')) { codexAcc.adding = !codexAcc.adding; renderCodexSettings(); return; }
  if (e.target.closest('[data-cx-add-cancel]')) { codexAcc.adding = false; renderCodexSettings(); return; }
  if (e.target.closest('[data-cx-login-cancel]')) return cancelCodexLogin();
  if (e.target.closest('[data-cx-login-retry]')) return startCodexLogin(codexAcc.state?.login?.label || '', true);
  const cp = e.target.closest('[data-cx-copy-code]');
  if (cp) return copyPlain(cp.dataset.cxCopyCode, '已复制一次性代码');
  const sw = e.target.closest('[data-cx-switch]');
  if (sw && !sw.disabled) return switchCodexAccount(sw.dataset.cxSwitch, false);
  if (e.target.closest('[data-cx-confirm-stop]') && codexAcc.pendingStop) return switchCodexAccount(codexAcc.pendingStop.id, true);
  if (e.target.closest('[data-cx-cancel-stop]')) { codexAcc.pendingStop = null; renderCodexSettings(); return; }
  const ren = e.target.closest('[data-cx-ren]');
  if (ren) { codexAcc.renaming = ren.dataset.cxRen; codexAcc.confirmDelete = ''; renderCodexSettings(); return; }
  if (e.target.closest('[data-cx-ren-cancel]')) { codexAcc.renaming = ''; renderCodexSettings(); return; }
  const del = e.target.closest('[data-cx-del]');
  if (del) { codexAcc.confirmDelete = del.dataset.cxDel; codexAcc.renaming = ''; renderCodexSettings(); return; }
  if (e.target.closest('[data-cx-del-no]')) { codexAcc.confirmDelete = ''; renderCodexSettings(); return; }
  const delOk = e.target.closest('[data-cx-del-ok]');
  if (delOk) return deleteCodexAccount(delOk.dataset.cxDelOk);
});
$('#set-codex').addEventListener('submit', e => {
  e.preventDefault();
  if (e.target.id === 'cx-add-form') return startCodexLogin($('#cx-add-label')?.value || '', false);
  const id = e.target.dataset.cxRenForm;
  if (id) return renameCodexAccount(id, e.target.querySelector('input')?.value || '');
});
$('#set-codex').addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (codexAcc.renaming || codexAcc.adding) {
    e.stopPropagation();
    codexAcc.renaming = '';
    codexAcc.adding = false;
    renderCodexSettings();
  }
});
$('#settings-btn').addEventListener('click', openSettings);
$('#set-close').addEventListener('click', closeSettings);
$('#settings').addEventListener('click', e => { if (e.target.id === 'settings') closeSettings(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#settings').hidden) closeSettings(); });

const upd = { st: null, server: null, applying: false };
function onServerVersion(v) {
  // 推送重连时服务器版本变了 = 网站刚更新并重启过:页面还是旧代码,提示刷新
  if (upd.server && upd.server !== v) showBanner(`网站已更新到 <b>${esc(v)}</b>,刷新页面就能用上新版本。`, [['刷新', () => location.reload(), true]]);
  upd.server = v;
  $('#set-ver').textContent = v;
}
function onUpdate(st) {
  if (!st) return;
  upd.st = st;
  if (st.current) $('#set-ver').textContent = st.current.version;
  $('#set-channel').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === st.channel));
  $('#set-auto').checked = !!st.auto;
  const when = st.checked ? new Date(st.checked * 1000).toLocaleString() : '';
  $('#set-upd-text').textContent = st.error ? '检查失败:' + st.error
    : st.available ? `有新版本 ${st.target.version}` : st.checked ? `已是最新 · ${when} 检查` : '还没有检查';
  const box = $('#set-upd');
  if (st.available) {
    box.innerHTML = `<div class="log">${st.commits.map(c => `<div><code>${esc(c.commit)}</code><span>${esc(c.subject)}</span></div>`).join('')}</div>
      <div class="acts"><button class="btn-primary" id="set-apply" ${st.can_apply ? '' : 'disabled'}>更新到 ${esc(st.target.version)}</button>
      ${st.reason ? `<span class="warn">${esc(st.reason)}</span>` : '<span class="muted">更新后网站会自动重启,cc 会话不受影响</span>'}</div>`;
    $('#set-apply').onclick = applyUpdate;
  } else box.innerHTML = '';
  $('#upd-dot').hidden = !st.available;
  const dismissed = localGet('upd-skip', '') === st.target?.commit;
  if (st.available && !dismissed && !upd.applying) {
    showBanner(`MeowNotebook 有新版本 <b>${esc(st.target.version)}</b>(${st.channel === 'dev' ? '开发版' : '正式版'})`,
      [['查看', openSettings], ...(st.can_apply ? [['更新', applyUpdate, true]] : [])], () => localSet('upd-skip', st.target.commit));
  } else if (!upd.applying && $('#banner').dataset.kind === 'update') hideBanner();
}
async function applyUpdate() {
  if (upd.applying) return;
  upd.applying = true;
  showBanner('正在更新,网站马上重启…');
  const b = $('#set-apply'); if (b) { b.disabled = true; b.textContent = '更新中…'; }
  const r = await post('/api/update/apply').catch(() => ({ error: '网络错误' }));
  if (r.error) { upd.applying = false; hideBanner(); toast('更新失败:' + r.error, 5000); if (b) { b.disabled = false; b.textContent = '重试'; } return; }
  // 服务器重启后推送会自动重连,hello 里带着新版本号 → onServerVersion 提示刷新
}
function showBanner(html, actions = [], onClose = null) {
  const el = $('#banner');
  el.dataset.kind = onClose ? 'update' : 'info';
  el.innerHTML = `<span>${html}</span><span class="sp"></span>`;
  for (const [label, fn, primary] of actions) {
    const b = document.createElement('button'); b.textContent = label; if (primary) b.className = 'btn-primary';
    b.onclick = fn; el.appendChild(b);
  }
  if (onClose) {
    const x = document.createElement('button'); x.className = 'x'; x.textContent = '✕'; x.title = '这个版本不再提示';
    x.onclick = () => { onClose(); hideBanner(); }; el.appendChild(x);
  }
  el.hidden = false; requestAnimationFrame(() => { layoutMap(); fitTerm(); });
}
function hideBanner() { $('#banner').hidden = true; $('#banner').dataset.kind = ''; requestAnimationFrame(() => { layoutMap(); fitTerm(); }); }
$('#set-check').addEventListener('click', async () => {
  const b = $('#set-check'); b.disabled = true; b.textContent = '检查中…';
  onUpdate(await post('/api/update/check').catch(() => ({ error: '网络错误' })));
  b.disabled = false; b.textContent = '检查更新';
});
$('#set-channel').addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
  onUpdate(await post('/api/update/settings', { channel: b.dataset.v }).catch(() => null));
  $('#set-check').click();
});
$('#set-auto').addEventListener('change', async e => onUpdate(await post('/api/update/settings', { auto: e.target.checked }).catch(() => null)));
// ---------- 通用引用（正文 / 侧栏 / 文件预览 / 改动 diff）+ Codex 原生侧栏讨论 ----------
const mainQuotes = new Map();  // sid -> Quote[]
const sideChat = {
  parentSid: null,
  sides: [],
  activeId: null,
  lastByParent: new Map(),  // parentSid -> sideId
  detail: null,
  loading: false,
  creating: false,
  createTurnN: null,
  createTurnId: null,
  renaming: false,
  confirmDelete: false,
  sending: false,
  quotesBySide: new Map(),  // sideId -> Quote[]
  drafts: new Map(),        // sideId -> string
  autoBringConclusion: null,
  fetchTimer: 0,
};

function targetSessionInfo() {
  if (state.data && !$('#view').matches('.file, .stars, .summary') && !state.data.meta?.fork) {
    return {
      sid: state.data.meta.id,
      cli: state.data.meta.cli || 'claude',
      cwd: state.data.meta.cwd || '',
      title: state.data.meta.title || '',
      pending: !!state.data.pending,
      onSessionView: true,
    };
  }
  const sid = state.lastSid;
  if (!sid) return null;
  const s = state.sessions.find(x => x.id === sid);
  return {
    sid,
    cli: s ? sessCli(s) : 'claude',
    cwd: s?.cwd || fs.lastCwd || '',
    title: s?.title || sid.slice(0, 8),
    pending: !s?.questions,
    onSessionView: false,
  };
}

function shortRelPath(path, cwd) {
  if (!path) return '';
  if (cwd && path.startsWith(cwd.replace(/\/$/, '') + '/')) return path.slice(cwd.replace(/\/$/, '').length + 1);
  return path.split('/').slice(-2).join('/');
}

function codeLineRange(srcPre, range) {
  try {
    const r1 = document.createRange();
    r1.setStart(srcPre, 0);
    r1.setEnd(range.startContainer, range.startOffset);
    const startLine = r1.toString().split('\n').length;
    const r2 = document.createRange();
    r2.setStart(srcPre, 0);
    r2.setEnd(range.endContainer, range.endOffset);
    const endText = r2.toString();
    let endLine = endText.split('\n').length;
    if (endText.endsWith('\n') && endLine > startLine) endLine--;
    return startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
  } catch {
    return '';
  }
}

function extractSelection() {
  const sel = getSelection();
  if (!sel || !sel.rangeCount || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  const elOf = n => n.nodeType === 1 ? n : n.parentElement;
  const anc = elOf(range.commonAncestorContainer);
  if (!anc) return null;
  const rect = range.getBoundingClientRect();
  if (!rect || (!rect.width && !rect.height)) return null;

  const art = $('#article'), sideEl = $('#side-msgs'), diffEl = $('#change-diff');
  const tgt = targetSessionInfo();

  if (sideEl && sideEl.contains(anc)) {
    const box = rangeToBox(range);
    const text = toMD(box).replace(/\n{3,}/g, '\n\n').trim() || sel.toString().trim();
    if (!text) return null;
    const stitle = sideChat.detail?.title || '侧栏讨论';
    return { id: Math.random().toString(36).slice(2, 10), source: 'side', label: `侧栏 · ${stitle}`, text, rect, fromSide: true };
  }

  if (diffEl && !diffEl.hidden && diffEl.contains(anc)) {
    const raw = sel.toString().replace(/^\n+|\n+$/g, '');
    if (!raw.trim()) return null;
    const head = diffEl.querySelector('strong')?.textContent?.trim() || '工作区改动';
    const text = '```diff\n' + raw + '\n```';
    return { id: Math.random().toString(36).slice(2, 10), source: 'diff', label: `改动 · ${head}`, text, rect, fromSide: false };
  }

  if (art && art.contains(anc)) {
    if ($('#view').classList.contains('file')) {
      const rel = shortRelPath(fs.file || '', tgt?.cwd || fs.lastCwd || '');
      const srcPre = anc.closest('.code-wrap')?.querySelector('.src');
      if (srcPre && srcPre.contains(anc)) {
        const raw = sel.toString().replace(/^\n+|\n+$/g, '');
        if (!raw.trim()) return null;
        const lines = codeLineRange(srcPre, range);
        const ext = (fs.file || '').split('.').pop()?.toLowerCase() || '';
        const lang = /^[a-z0-9_+-]{1,12}$/.test(ext) ? ext : '';
        const label = rel + (lines ? `:${lines}` : '');
        return { id: Math.random().toString(36).slice(2, 10), source: 'file', label, path: fs.file || '', lines,
          text: '```' + lang + '\n' + raw + '\n```', rect, fromSide: false };
      }
      const box = rangeToBox(range);
      const text = toMD(box).replace(/\n{3,}/g, '\n\n').trim() || sel.toString().trim();
      if (!text) return null;
      return { id: Math.random().toString(36).slice(2, 10), source: 'file', label: rel || '文件', path: fs.file || '', text, rect, fromSide: false };
    }

    const box = rangeToBox(range);
    const text = toMD(box).replace(/\n{3,}/g, '\n\n').trim() || sel.toString().trim();
    if (!text) return null;
    const turnEl = anc.closest('.turn[id^="t"]') || elOf(range.startContainer)?.closest('.turn[id^="t"]');
    const turnN = turnEl ? +turnEl.id.slice(1) : null;
    const turnObj = turnN && state.data?.turns ? state.data.turns.find(t => t.n === turnN) : null;
    const inQ = anc.closest('.q');
    const inA = anc.closest('.a');
    const role = inQ ? (inQ.classList.contains('follow') ? '追问' : '问') : inA ? '答' : '';
    const label = turnN ? `#${turnN}${role ? ' ' + role : ''}` : (state.tab === 'note' ? '整理版' : '对话');
    return {
      id: Math.random().toString(36).slice(2, 10),
      source: 'turn',
      label,
      text,
      turn_n: turnN || undefined,
      turn_id: turnObj?.turn_id || undefined,
      rect,
      fromSide: false,
    };
  }
  return null;
}

function quoteCapabilities(q) {
  const tgt = targetSessionInfo();
  const isCodex = tgt?.cli === 'codex' && !tgt.pending;
  const hasActiveSide = isCodex && sideChat.parentSid === tgt.sid && !!sideChat.activeId;
  return {
    canMain: !!tgt,
    canSideNew: isCodex && !q.fromSide,
    canSideAdd: hasActiveSide,
  };
}

function formatQuotesPrompt(quotes, text) {
  const blocks = (quotes || []).map(q => {
    const body = String(q.text || '').trim().split('\n').map(ln => ln ? '> ' + ln : '>').join('\n');
    return `> [引用 ${q.label}]\n${body}`;
  });
  const msg = String(text || '').trim();
  if (blocks.length && msg) return blocks.join('\n\n') + '\n\n' + msg;
  if (blocks.length) return blocks.join('\n\n');
  return msg;
}

function quoteChipSnippet(text) {
  return String(text || '').replace(/```[\w+-]*\n?/g, '').replace(/\s+/g, ' ').trim().slice(0, 72);
}

function renderQuoteBar(el, list, kind) {
  if (!el) return;
  if (!list || !list.length) { el.hidden = true; el.innerHTML = ''; return; }
  el.hidden = false;
  el.innerHTML = list.map(q =>
    `<span class="qchip" title="${esc(q.text.slice(0, 500))}">` +
    `<span class="qchip-tag">❝ ${esc(q.label)}</span>` +
    `<span class="qchip-txt">${esc(quoteChipSnippet(q.text))}</span>` +
    `<button type="button" class="qchip-x" data-q-rm="${esc(q.id)}" data-q-kind="${kind}" title="移除这条引用">✕</button></span>`
  ).join('');
}

function renderMainQuotes() {
  const sid = state.data?.meta?.id;
  const list = sid ? (mainQuotes.get(sid) || []) : [];
  renderQuoteBar($('#cm-quotes'), list, 'main');
}

function renderSideQuotes() {
  const key = sideChat.activeId;
  const list = key ? (sideChat.quotesBySide.get(key) || []) : [];
  renderQuoteBar($('#side-quotes'), list, 'side');
}

function addMainQuote(q, { focus = true, silent = false } = {}) {
  const tgt = targetSessionInfo();
  if (!tgt) return toast('请先打开一个会话');
  const list = mainQuotes.get(tgt.sid) || [];
  if (!list.some(x => x.label === q.label && x.text === q.text)) {
    list.push({ id: q.id || Math.random().toString(36).slice(2, 10), source: q.source || 'chat', label: q.label, text: q.text, turn_n: q.turn_n, path: q.path, lines: q.lines });
    mainQuotes.set(tgt.sid, list);
  }
  if (tgt.onSessionView) {
    renderMainQuotes();
    if (focus && !cmText.disabled) cmText.focus();
    if (!silent) toast(`已引用「${q.label}」到主对话`);
  } else {
    if (!silent) toast(`已引用到「${tgt.title}」（共 ${list.length} 条引用）`, 2400);
  }
}

function addSideQuote(q) {
  const tgt = targetSessionInfo();
  if (!tgt || tgt.cli !== 'codex') return toast('侧栏讨论仅支持 Codex 会话');
  if (!sideChat.activeId || sideChat.parentSid !== tgt.sid) return openSideWithQuote(q);
  const list = sideChat.quotesBySide.get(sideChat.activeId) || [];
  if (!list.some(x => x.label === q.label && x.text === q.text)) {
    list.push({ id: q.id || Math.random().toString(36).slice(2, 10), source: q.source || 'chat', label: q.label, text: q.text, turn_n: q.turn_n, path: q.path, lines: q.lines });
    sideChat.quotesBySide.set(sideChat.activeId, list);
  }
  if (!panelShown('side')) showPanel('side');
  renderSideQuotes();
  $('#side-text')?.focus();
  toast(`已引用「${q.label}」到当前侧栏`);
}

$('#cm-quotes').addEventListener('click', e => {
  const x = e.target.closest('[data-q-rm]');
  if (!x || !state.data) return;
  const sid = state.data.meta.id;
  const list = (mainQuotes.get(sid) || []).filter(q => q.id !== x.dataset.qRm);
  if (list.length) mainQuotes.set(sid, list); else mainQuotes.delete(sid);
  renderMainQuotes();
});

$('#side-quotes').addEventListener('click', e => {
  const x = e.target.closest('[data-q-rm]');
  if (!x || !sideChat.activeId) return;
  const list = (sideChat.quotesBySide.get(sideChat.activeId) || []).filter(q => q.id !== x.dataset.qRm);
  if (list.length) sideChat.quotesBySide.set(sideChat.activeId, list); else sideChat.quotesBySide.delete(sideChat.activeId);
  renderSideQuotes();
});

// 划词浮动工具条 (#sel-pop)
const selPop = { el: $('#sel-pop'), cur: null, timer: 0 };
function hideSelPop() {
  clearTimeout(selPop.timer);
  selPop.cur = null;
  if (selPop.el) selPop.el.hidden = true;
}
function showSelPop() {
  if (!cmenu.hidden) return hideSelPop();
  const q = extractSelection();
  if (!q) return hideSelPop();
  selPop.cur = q;
  const caps = quoteCapabilities(q);
  const btns = [];
  if (caps.canMain) btns.push(`<button type="button" data-sp="main"${q.fromSide ? ' class="pri"' : ''}>❝ ${q.fromSide ? '引用回主对话' : '引用到主对话'}</button>`);
  if (caps.canSideNew) btns.push(`<button type="button" class="pri" data-sp="side-new">⑂ 侧栏讨论</button>`);
  if (caps.canSideAdd) btns.push(`<button type="button" data-sp="side-add">❝ 引用到侧栏</button>`);
  btns.push('<span class="sp-sep"></span><button type="button" data-sp="copy">复制 MD</button>');
  selPop.el.innerHTML = btns.join('');
  selPop.el.hidden = false;
  const pw = selPop.el.offsetWidth || 220, ph = selPop.el.offsetHeight || 34;
  const x = Math.max(8, Math.min(innerWidth - pw - 8, q.rect.left + q.rect.width / 2 - pw / 2));
  const topSpace = q.rect.top - ph - 8;
  const y = topSpace > 8 ? topSpace : Math.min(innerHeight - ph - 8, q.rect.bottom + 8);
  selPop.el.style.left = x + 'px';
  selPop.el.style.top = y + 'px';
}
function scheduleSelPop() {
  clearTimeout(selPop.timer);
  selPop.timer = setTimeout(showSelPop, 25);
}
document.addEventListener('mouseup', e => {
  if (selPop.el.contains(e.target) || cmenu.contains(e.target)) return;
  if ($('#article')?.contains(e.target) || $('#side-msgs')?.contains(e.target) || $('#change-diff')?.contains(e.target)) scheduleSelPop();
  else hideSelPop();
});
document.addEventListener('keyup', e => {
  if (e.shiftKey && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) scheduleSelPop();
});
document.addEventListener('mousedown', e => {
  if (!selPop.el.contains(e.target)) hideSelPop();
});
selPop.el.addEventListener('mousedown', e => e.preventDefault());
selPop.el.addEventListener('click', e => {
  const b = e.target.closest('[data-sp]');
  const q = selPop.cur;
  if (!b || !q) return;
  const act = b.dataset.sp;
  hideSelPop();
  getSelection()?.removeAllRanges();
  if (act === 'main') addMainQuote(q);
  else if (act === 'side-new') openSideWithQuote(q);
  else if (act === 'side-add') addSideQuote(q);
  else if (act === 'copy') copyData({ 'text/plain': q.text }, 'Markdown');
});

// 正文每轮标题栏上的「引用 / 侧栏讨论」按钮
$('#article').addEventListener('click', e => {
  const qb = e.target.closest('[data-q-turn]');
  if (qb && state.data) {
    const n = +qb.dataset.qTurn, part = qb.dataset.qPart;
    const t = state.data.turns.find(x => x.n === n);
    if (!t) return;
    const text = part === 'q' ? (t.q || '').trim() : (t.texts?.at(-1) || t.texts?.join('\n\n') || '').trim();
    if (!text) return toast('这一段还没有文字可引用');
    addMainQuote({ source: 'turn', label: `#${n} ${part === 'q' ? '问' : '答'}`, text, turn_n: n, turn_id: t.turn_id });
    return;
  }
  const sb = e.target.closest('[data-side-turn]');
  if (sb && state.data) {
    const n = +sb.dataset.sideTurn;
    const t = state.data.turns.find(x => x.n === n);
    if (!t) return;
    openSideAtTurn(n, t.turn_id, (t.q || '').trim().slice(0, 36));
  }
});

// ---------- Codex 原生侧栏讨论面板 ----------
const sideTextEl = $('#side-text');
function sideAutosize() {
  if (!sideTextEl) return;
  sideTextEl.style.height = 'auto';
  sideTextEl.style.height = Math.min(160, sideTextEl.scrollHeight) + 'px';
}
sideTextEl?.addEventListener('input', () => {
  sideAutosize();
  if (sideChat.activeId) sideChat.drafts.set(sideChat.activeId, sideTextEl.value);
});

function updateSideIndicators() {
  const isCodex = state.data?.meta?.cli === 'codex' && !state.data?.meta?.fork && !$('#view').matches('.file, .stars, .summary');
  const btn = $('#open-side');
  const cnt = isCodex && sideChat.parentSid === state.data.meta.id ? sideChat.sides.length : 0;
  if (btn) {
    btn.hidden = !isCodex || !!state.data?.pending;
    btn.textContent = cnt ? `⑂ 侧栏讨论 (${cnt})` : '⑂ 侧栏讨论';
  }
  const badge = $('#side-count');
  if (badge) badge.textContent = cnt ? (cnt > 99 ? '99+' : String(cnt)) : '';
}

function syncSideModels() {
  const mSel = $('#side-model'), eSel = $('#side-effort');
  if (!mSel || !eSel) return;
  const models = (sg.info && sg.info.cli === 'codex' && sg.info.models?.length) ? sg.info.models : [];
  const curModelVal = sideChat.detail?.model || '';
  const curEffortVal = sideChat.detail?.effort || '';
  mSel.innerHTML = `<option value="">跟随主会话模型</option>` + models.map(m =>
    `<option value="${esc(m.id)}"${m.id === curModelVal ? ' selected' : ''}>${esc(m.label || m.id)}</option>`).join('');
  const picked = models.find(m => m.id === (mSel.value || sg.info?.model)) || models[0];
  const efforts = picked?.efforts?.length ? picked.efforts : ['low', 'medium', 'high', 'xhigh'];
  eSel.innerHTML = `<option value="">默认强度</option>` + efforts.map(ef =>
    `<option value="${esc(ef)}"${ef === curEffortVal ? ' selected' : ''}>${esc(ef)}</option>`).join('');
}
$('#side-model')?.addEventListener('change', syncSideModels);

function syncSideForSession() {
  const isCodex = state.data?.meta?.cli === 'codex' && !state.data?.meta?.fork && !$('#view').matches('.file, .stars, .summary');
  const sid = isCodex && !state.data.pending ? state.data.meta.id : null;
  if (sid !== sideChat.parentSid) {
    sideChat.parentSid = sid;
    sideChat.sides = [];
    sideChat.activeId = sid ? (sideChat.lastByParent.get(sid) || null) : null;
    sideChat.detail = null;
    sideChat.creating = false;
    sideChat.renaming = false;
    sideChat.confirmDelete = false;
    if (sid) loadSides(sid, sideChat.activeId);
    else renderSidePanel();
  }
  updateSideIndicators();
}

function onSideShown() {
  if (sideChat.parentSid) loadSides(sideChat.parentSid, sideChat.activeId);
  else renderSidePanel();
  syncSideModels();
}

async function loadSides(parentSid, wantSideId = null) {
  if (!parentSid) return;
  sideChat.loading = true;
  if (panelShown('side')) renderSidePanel();
  const q = new URLSearchParams({ parent: parentSid });
  if (wantSideId) q.set('side', wantSideId);
  const r = await api('/api/codex/sides?' + q).catch(() => null);
  if (parentSid !== sideChat.parentSid) return;
  sideChat.loading = false;
  if (r && !r.error) {
    sideChat.sides = r.sides || [];
    const pick = r.side?.id || (sideChat.sides.some(x => x.id === sideChat.activeId) ? sideChat.activeId : sideChat.sides[0]?.id) || null;
    sideChat.activeId = pick;
    if (pick) sideChat.lastByParent.set(parentSid, pick);
    sideChat.detail = r.side && r.side.id === pick ? r.side : (pick ? await api(`/api/codex/sides/${pick}`).catch(() => null) : null);
    if (sideChat.activeId && sideTextEl) {
      sideTextEl.value = sideChat.drafts.get(sideChat.activeId) || '';
      sideAutosize();
    }
  }
  updateSideIndicators();
  renderSidePanel();
  syncSideModels();
}

async function refreshActiveSide(sideId) {
  if (!sideId || sideId !== sideChat.activeId) return;
  const r = await api(`/api/codex/sides/${sideId}`).catch(() => null);
  if (!r || r.error || sideId !== sideChat.activeId) return;
  const msgsEl = $('#side-msgs');
  const nearBottom = !msgsEl || msgsEl.scrollHeight - msgsEl.scrollTop - msgsEl.clientHeight < 64;
  sideChat.detail = r;
  const idx = sideChat.sides.findIndex(x => x.id === r.id);
  if (idx >= 0) sideChat.sides[idx] = { ...sideChat.sides[idx], ...r };
  renderSidePanel();
  if (nearBottom && msgsEl) msgsEl.scrollTop = msgsEl.scrollHeight;

  if (sideChat.autoBringConclusion === sideId && !r.running) {
    sideChat.autoBringConclusion = null;
    const concl = [...(r.messages || [])].reverse().find(m => m.role === 'assistant' && m.is_conclusion && m.status === 'done' && m.text);
    if (concl) {
      addMainQuote({ source: 'side', label: `侧栏结论 · ${r.title}`, text: concl.text }, { focus: true, silent: true });
      toast('已生成侧栏结论并引用到主对话输入框', 3200);
    }
  }
}

function onCodexSideEvent(ev) {
  if (!ev || ev.parent_sid !== sideChat.parentSid) return;
  if (['created', 'deleted', 'renamed', 'promoted'].includes(ev.kind)) {
    loadSides(sideChat.parentSid, ev.kind === 'deleted' && ev.side_id === sideChat.activeId ? null : sideChat.activeId);
    loadSessions();
    return;
  }
  if (ev.side_id === sideChat.activeId) {
    clearTimeout(sideChat.fetchTimer);
    const delay = ev.kind === 'delta' ? 80 : 0;
    sideChat.fetchTimer = setTimeout(() => refreshActiveSide(ev.side_id), delay);
  } else if (ev.kind === 'done' || ev.kind === 'started') {
    loadSides(sideChat.parentSid, sideChat.activeId);
  }
}

async function openSideAtTurn(turnN = null, turnId = null, title = '') {
  const tgt = targetSessionInfo();
  if (!tgt || tgt.cli !== 'codex') return toast('原生侧栏讨论仅支持 Codex 会话');
  if (tgt.pending) return toast('主会话还没发出第一条消息，先发一轮后再开侧栏讨论');
  if (!panelShown('side')) showPanel('side');
  sideChat.parentSid = tgt.sid;
  sideChat.creating = false;
  toast('正在原生分叉主会话上下文…', 1800);
  const r = await post('/api/codex/sides', {
    parent_sid: tgt.sid,
    turn_n: turnN,
    turn_id: turnId,
    title: title || (turnN ? `从 #${turnN} 深入讨论` : ''),
    cwd: tgt.cwd,
  }).catch(() => ({ error: '网络错误' }));
  if (r.error) return toast('开启侧栏失败：' + r.error, 4500);
  sideChat.sides = r.sides || [];
  sideChat.activeId = r.side.id;
  sideChat.lastByParent.set(tgt.sid, r.side.id);
  sideChat.detail = r.side;
  if (sideTextEl) { sideTextEl.value = ''; sideAutosize(); }
  updateSideIndicators();
  renderSidePanel();
  syncSideModels();
  sideTextEl?.focus();
}

async function openSideWithQuote(q) {
  const tgt = targetSessionInfo();
  if (!tgt || tgt.cli !== 'codex') return toast('原生侧栏讨论仅支持 Codex 会话');
  if (tgt.pending) return toast('主会话还没发出第一条消息，先发一轮后再开侧栏讨论');
  if (!panelShown('side')) showPanel('side');
  sideChat.parentSid = tgt.sid;
  sideChat.creating = false;
  const snippetTitle = quoteChipSnippet(q.text).slice(0, 28);
  toast('正在从该轮原生分叉开启侧栏讨论…', 1800);
  const r = await post('/api/codex/sides', {
    parent_sid: tgt.sid,
    turn_n: q.turn_n ?? null,
    turn_id: q.turn_id ?? null,
    title: snippetTitle || `讨论 ${q.label}`,
    topic: `围绕引用内容（${q.label}）展开讨论并收敛结论`,
    cwd: tgt.cwd,
  }).catch(() => ({ error: '网络错误' }));
  if (r.error) return toast('开启侧栏失败：' + r.error, 4500);
  sideChat.sides = r.sides || [];
  sideChat.activeId = r.side.id;
  sideChat.lastByParent.set(tgt.sid, r.side.id);
  sideChat.detail = r.side;
  sideChat.quotesBySide.set(r.side.id, [{ id: q.id || Math.random().toString(36).slice(2, 10), source: q.source || 'turn', label: q.label, text: q.text, turn_n: q.turn_n, path: q.path, lines: q.lines }]);
  if (sideTextEl) { sideTextEl.value = ''; sideAutosize(); }
  updateSideIndicators();
  renderSidePanel();
  syncSideModels();
  sideTextEl?.focus();
}

async function sendSideMessage(mode = 'send') {
  const sideId = sideChat.activeId;
  if (!sideId || sideChat.sending) return;
  const text = (sideTextEl?.value || '').trim();
  const quotes = sideChat.quotesBySide.get(sideId) || [];
  if (!text && !quotes.length) return;
  const isRunning = !!sideChat.detail?.running;
  const sendMode = isRunning ? 'steer' : mode;
  sideChat.sending = true;
  renderSidePanel();
  const body = { text, quotes, mode: sendMode };
  const mv = $('#side-model')?.value;
  const ev = $('#side-effort')?.value;
  if (mv !== undefined) body.model = mv || null;
  if (ev !== undefined) body.effort = ev || null;
  const r = await post(`/api/codex/sides/${sideId}/send`, body).catch(() => ({ error: '网络错误' }));
  sideChat.sending = false;
  if (r.error) {
    toast('发送失败：' + r.error, 4000);
    renderSidePanel();
    return;
  }
  sideChat.quotesBySide.delete(sideId);
  sideChat.drafts.delete(sideId);
  if (sideTextEl) { sideTextEl.value = ''; sideAutosize(); }
  if (r.sides) sideChat.sides = r.sides;
  if (r.side) sideChat.detail = r.side;
  renderSidePanel();
  const msgsEl = $('#side-msgs');
  if (msgsEl) msgsEl.scrollTop = msgsEl.scrollHeight;
}

async function triggerSideConclusion() {
  const sideId = sideChat.activeId;
  const d = sideChat.detail;
  if (!sideId || !d) return;
  if (d.running) return toast('等当前回答完成后再总结结论');
  if (!d.messages?.length) return toast('先在侧栏讨论一轮，再总结结论');
  // 如果最新一条助手回答已经是总结好的结论，直接带回主对话
  const lastMsg = d.messages.at(-1);
  if (lastMsg?.role === 'assistant' && lastMsg.is_conclusion && lastMsg.status === 'done' && lastMsg.text) {
    addMainQuote({ source: 'side', label: `侧栏结论 · ${d.title}`, text: lastMsg.text }, { focus: true });
    return;
  }
  sideChat.autoBringConclusion = sideId;
  const r = await post(`/api/codex/sides/${sideId}/conclude`, {}).catch(() => ({ error: '网络错误' }));
  if (r.error) {
    sideChat.autoBringConclusion = null;
    return toast(r.error, 4000);
  }
  if (r.sides) sideChat.sides = r.sides;
  if (r.side) sideChat.detail = r.side;
  renderSidePanel();
  const msgsEl = $('#side-msgs');
  if (msgsEl) msgsEl.scrollTop = msgsEl.scrollHeight;
}

function renderSideMsg(m, idx) {
  if (m.role === 'user') {
    const qBlocks = (m.quotes || []).map(q =>
      `<blockquote class="quote-ref"><span class="quote-ref-tag">❝ ${esc(q.label)}</span>${renderMD(q.text)}</blockquote>`
    ).join('');
  return `<div class="side-msg user" data-mid="${esc(m.id || idx)}">
      <div class="side-msg-lab"><b>${m.steered ? '↪ 引导插入' : '你'}</b><span>${fmtTime(m.ts)}</span></div>
      <div class="md">${qBlocks}${m.text ? renderMD(m.text) : ''}</div>
    </div>`;
  }
  const running = m.status === 'running';
  const concl = !!m.is_conclusion;
  const tools = (m.tools || []).length
    ? `<details class="side-tools"><summary>只读检查 · ${m.tools.length} 次工具调用</summary><ul>${m.tools.map(t =>
        `<li><code>${esc(t.summary || t.kind)}</code>${t.status === 'running' ? ' · 运行中…' : ''}</li>`).join('')}</ul></details>`
    : '';
  const proc = (m.process || []).length
    ? `<details class="side-tools"><summary>过程文字（${m.process.length} 段）</summary>${m.process.map(x => `<div class="md">${renderMD(x)}</div>`).join('')}</details>`
    : '';
  const reason = (m.reasoning || []).length
    ? `<details class="side-tools"><summary>思考过程（${m.reasoning.length} 段）</summary>${m.reasoning.map(x => `<div class="md">${renderMD(x)}</div>`).join('')}</details>`
    : '';
  const foot = !running && m.text
    ? `<div class="side-msg-foot">
        <button type="button" class="${concl ? 'btn-primary' : ''}" data-side-to-main="${idx}">❝ ${concl ? '引用此结论回主对话' : '引用回主对话'}</button>
        <button type="button" class="link" data-side-copy="${idx}">复制 MD</button>
      </div>`
    : '';
  return `<div class="side-msg assistant${concl ? ' concl' : ''}" data-mid="${esc(m.id || idx)}">
    <div class="side-msg-lab">
      <b>${concl ? '✦ 讨论结论' : 'Codex 侧栏'}</b>
      ${running ? '<span class="dot live"></span><span>思考与只读核查中…</span>' : m.status === 'interrupted' ? '<span class="badge">已中断</span>' : ''}
      <span class="sp"></span><span>${fmtTime(m.ts)}</span>
    </div>
    ${tools}${proc}${reason}
    ${m.text ? `<div class="md">${renderMD(m.text)}</div>` : (running ? '<div class="pending">回答生成中…</div>' : '')}
    ${m.error ? `<div class="side-err">${esc(m.error)}</div>` : ''}
    ${foot}
  </div>`;
}

function renderSidePanel() {
  const bar = $('#side-bar'), head = $('#side-head'), createEl = $('#side-create'), msgsEl = $('#side-msgs'), comp = $('#side-composer');
  if (!bar || !msgsEl) return;
  const psid = sideChat.parentSid;

  if (!psid) {
    bar.innerHTML = '';
    head.hidden = true; createEl.hidden = true; comp.hidden = true;
    msgsEl.innerHTML = `<div class="side-empty">
      <b>Codex 原生侧栏讨论</b><br>
      打开任意已有对话记录的 <b>Codex</b> 会话后，可从任意轮次原生 <code>thread/fork</code> 开启只读侧栏，围绕单一子主题深入讨论并把结论一键带回主对话。<br><br>
      <span class="bp-sub">提示：划词「❝ 引用到主对话」对所有会话、文件预览与改动 diff 均已可用。</span>
    </div>`;
    return;
  }

  // 顶部多主题标签条
  bar.innerHTML = sideChat.sides.map(s =>
    `<button type="button" class="side-tab${s.id === sideChat.activeId ? ' on' : ''}" data-side-pick="${esc(s.id)}" title="${esc(s.title)}">
      ${s.running ? '<span class="dot live"></span>' : ''}<span class="st-t">${esc(s.title)}</span>
      ${s.parent_turn_n ? `<span class="st-a">#${s.parent_turn_n}</span>` : ''}
    </button>`).join('') +
    `<button type="button" class="side-new-btn" data-side-new>+ 新建讨论</button>`;

  if (sideChat.creating) {
    const turns = (state.data?.meta?.id === psid ? state.data.turns : []) || [];
    const opts = `<option value="">当前最新状态</option>` + turns.filter(t => t.kind === 'question').map(t =>
      `<option value="${t.n}" data-tid="${esc(t.turn_id || '')}"${sideChat.createTurnN === t.n ? ' selected' : ''}>#${t.n} · ${esc((t.q || '').slice(0, 26))}</option>`
    ).join('');
    createEl.hidden = false;
    createEl.innerHTML = `<form id="side-create-form">
      <div class="sc-row"><input type="text" id="sc-title" maxlength="60" placeholder="讨论主题（可选，如：缓存失效边界 / 方案对比）"></div>
      <div class="sc-row">
        <select id="sc-anchor" title="选择从主会话的哪一轮上下文分叉">${opts}</select>
        <button type="submit" class="btn-primary">原生分叉并开启</button>
        <button type="button" data-sc-cancel>取消</button>
      </div>
    </form>`;
    requestAnimationFrame(() => $('#sc-title')?.focus());
  } else {
    createEl.hidden = true;
    createEl.innerHTML = '';
  }

  const d = sideChat.detail;
  if (!d) {
    head.hidden = true; comp.hidden = true;
    msgsEl.innerHTML = `<div class="side-empty">
      <b>${sideChat.loading ? '正在加载侧栏讨论…' : '这条 Codex 会话还没有侧栏讨论'}</b><br>
      ${sideChat.loading ? '' : '在主对话中<b>划词 → ⑂ 侧栏讨论</b>，或在某轮点 <b>⑂ 侧栏</b>，即可基于原生 <code>thread/fork</code> 在只读沙箱里聚焦讨论，不干扰主线代码与上下文。'}
      ${sideChat.loading ? '' : '<div class="se-acts"><button type="button" class="btn-primary" data-side-quick>从当前上下文开一条讨论</button></div>'}
    </div>`;
    return;
  }

  // 头部：主题、分叉锚点、收敛与管理按钮
  head.hidden = false;
  if (sideChat.renaming) {
    head.innerHTML = `<form class="cx-ren" id="side-ren-form">
      <input type="text" maxlength="60" value="${esc(d.title)}" aria-label="侧栏主题名">
      <button type="submit" class="btn-primary">保存</button>
      <button type="button" data-side-ren-no>取消</button>
    </form>`;
    requestAnimationFrame(() => { const inp = head.querySelector('input'); inp?.focus(); inp?.select(); });
  } else {
    head.innerHTML = `<span class="side-title" data-side-ren title="点击修改主题名">${esc(d.title)}</span>
      ${d.parent_turn_n ? `<button type="button" class="side-anchor" data-side-jump="${d.parent_turn_n}" title="跳到主会话第 #${d.parent_turn_n} 轮">⑂ #${d.parent_turn_n}</button>` : '<span class="side-anchor">⑂ 最新上下文</span>'}
      ${d.promoted ? `<a class="badge" href="#/s/${esc(d.id)}" title="已提升为独立会话，点击打开">已提升 ›</a>` : ''}
      <span class="side-head-acts">
        ${!d.promoted ? `<button type="button" data-side-promote title="提升为独立 Codex 会话（出现在左侧主列表，可切换完整读写）">提升为主会话</button>` : ''}
        ${sideChat.confirmDelete
          ? `<button type="button" class="danger" data-side-del-ok>确认删除</button><button type="button" data-side-del-no>取消</button>`
          : `<button type="button" data-side-del title="删除这条侧栏讨论">删除</button>`}
      </span>
      ${d.topic ? `<div class="side-topic">主题聚焦：${esc(d.topic)}</div>` : ''}`;
  }

  // 消息流（流式更新时仅局部替换变化中的最后一条，保住前面消息的选区和折叠状态）
  const prevCwd = mdCwd;
  mdCwd = d.cwd || state.data?.meta?.cwd || mdCwd;
  if (d.messages?.length) {
    const existing = msgsEl.dataset.sideId === d.id ? [...msgsEl.querySelectorAll(':scope > .side-msg')] : [];
    if (existing.length === d.messages.length && existing.every((el, i) => el.dataset.mid === String(d.messages[i].id || i))) {
      const lastIdx = d.messages.length - 1;
      const prevEl = existing[lastIdx];
      const openStates = [...prevEl.querySelectorAll('details.side-tools')].map(el => el.open);
      const html = renderSideMsg(d.messages[lastIdx], lastIdx);
      if (prevEl._h !== html) {
        const tpl = document.createElement('template');
        tpl.innerHTML = html;
        const fresh = tpl.content.firstElementChild;
        fresh._h = html;
        fresh.querySelectorAll('details.side-tools').forEach((el, k) => { if (openStates[k]) el.open = true; });
        prevEl.replaceWith(fresh);
      }
    } else {
      msgsEl.dataset.sideId = d.id;
      msgsEl.innerHTML = d.messages.map((m, i) => renderSideMsg(m, i)).join('');
      msgsEl.querySelectorAll(':scope > .side-msg').forEach((el, i) => { el._h = el.outerHTML; });
    }
  } else {
    msgsEl.dataset.sideId = d.id;
    msgsEl.innerHTML = `<div class="side-empty">
      已原生继承主会话${d.parent_turn_n ? `截至第 <b>#${d.parent_turn_n} 轮</b>的` : '当前的'}完整上下文。<br>
      <span class="bp-sub">只读沙箱模式：可查文件与跑只读命令，绝不改主会话代码。讨论出结果后点下方「✦ 总结并带回主对话」。</span>
    </div>`;
  }
  mdCwd = prevCwd;

  // 输入区
  comp.hidden = false;
  renderSideQuotes();
  const running = !!d.running;
  $('#side-stop').hidden = !running;
  const sendBtn = $('#side-send');
  sendBtn.disabled = sideChat.sending;
  sendBtn.textContent = sideChat.sending ? '发送中…' : (running ? '引导' : '发送');
  sendBtn.title = running ? '插进当前侧栏回答（原生 turn/steer）' : '发送消息';
  $('#side-conclude-btn').disabled = running || !d.messages?.length;
  $('#side-status').textContent = running ? '回答中…' : '';
}

$('#open-side')?.addEventListener('click', () => {
  if (!panelShown('side')) showPanel('side');
  else if (!sideChat.sides.length) openSideAtTurn();
  else showPanel('side', true);
});

$('#side-bar')?.addEventListener('click', e => {
  const pick = e.target.closest('[data-side-pick]');
  if (pick) {
    const id = pick.dataset.sidePick;
    if (id === sideChat.activeId) return;
    sideChat.activeId = id;
    sideChat.creating = false; sideChat.renaming = false; sideChat.confirmDelete = false;
    if (sideChat.parentSid) sideChat.lastByParent.set(sideChat.parentSid, id);
    loadSides(sideChat.parentSid, id);
    return;
  }
  if (e.target.closest('[data-side-new]')) {
    sideChat.creating = !sideChat.creating;
    sideChat.createTurnN = null; sideChat.createTurnId = null;
    renderSidePanel();
  }
});

$('#side-create')?.addEventListener('click', e => {
  if (e.target.closest('[data-sc-cancel]')) { sideChat.creating = false; renderSidePanel(); }
});
$('#side-create')?.addEventListener('submit', e => {
  e.preventDefault();
  const title = $('#sc-title')?.value?.trim() || '';
  const sel = $('#sc-anchor');
  const opt = sel?.selectedOptions?.[0];
  const turnN = sel?.value ? +sel.value : null;
  const turnId = opt?.dataset?.tid || null;
  openSideAtTurn(turnN, turnId, title);
});

$('#side-head')?.addEventListener('click', async e => {
  const d = sideChat.detail;
  if (!d) return;
  if (e.target.closest('[data-side-ren]')) { sideChat.renaming = true; sideChat.confirmDelete = false; renderSidePanel(); return; }
  if (e.target.closest('[data-side-ren-no]')) { sideChat.renaming = false; renderSidePanel(); return; }
  const jmp = e.target.closest('[data-side-jump]');
  if (jmp) {
    const n = +jmp.dataset.sideJump;
    if (state.data?.meta?.id === d.parent_sid) {
      if (shownTab() !== 'raw') { state.tab = 'raw'; renderSession(); }
      state.jump = n; jumpToTurn();
    } else location.hash = `#/s/${d.parent_sid}/${n}`;
    return;
  }
  if (e.target.closest('[data-side-promote]')) {
    const r = await post(`/api/codex/sides/${d.id}/promote`, {}).catch(() => ({ error: '网络错误' }));
    if (r.error) return toast('提升失败：' + r.error, 4000);
    if (r.sides) sideChat.sides = r.sides;
    if (r.side) sideChat.detail = r.side;
    renderSidePanel(); loadSessions();
    toast('已提升为独立 Codex 会话，可在左侧会话列表或点上方「已提升 ›」打开', 3500);
    return;
  }
  if (e.target.closest('[data-side-del]')) { sideChat.confirmDelete = true; sideChat.renaming = false; renderSidePanel(); return; }
  if (e.target.closest('[data-side-del-no]')) { sideChat.confirmDelete = false; renderSidePanel(); return; }
  if (e.target.closest('[data-side-del-ok]')) {
    const r = await post(`/api/codex/sides/${d.id}/delete`, {}).catch(() => ({ error: '网络错误' }));
    if (r.error) return toast('删除失败：' + r.error, 4000);
    sideChat.confirmDelete = false;
    sideChat.quotesBySide.delete(d.id);
    sideChat.drafts.delete(d.id);
    sideChat.sides = r.sides || [];
    sideChat.activeId = sideChat.sides[0]?.id || null;
    sideChat.detail = sideChat.activeId ? await api(`/api/codex/sides/${sideChat.activeId}`).catch(() => null) : null;
    updateSideIndicators(); renderSidePanel(); loadSessions();
    toast('已删除侧栏讨论');
  }
});
$('#side-head')?.addEventListener('submit', async e => {
  e.preventDefault();
  const d = sideChat.detail;
  if (!d) return;
  const title = e.target.querySelector('input')?.value?.trim();
  if (!title) return toast('主题名不能为空');
  const r = await post(`/api/codex/sides/${d.id}/rename`, { title }).catch(() => ({ error: '网络错误' }));
  if (r.error) return toast('修改失败：' + r.error, 3500);
  sideChat.renaming = false;
  if (r.sides) sideChat.sides = r.sides;
  if (r.side) sideChat.detail = r.side;
  renderSidePanel();
});

$('#side-msgs')?.addEventListener('click', e => {
  if (e.target.closest('[data-side-quick]')) return openSideAtTurn();
  const toMain = e.target.closest('[data-side-to-main]');
  if (toMain && sideChat.detail) {
    const m = sideChat.detail.messages?.[+toMain.dataset.sideToMain];
    if (!m?.text) return;
    const tag = m.is_conclusion ? `侧栏结论 · ${sideChat.detail.title}` : `侧栏 · ${sideChat.detail.title}`;
    addMainQuote({ source: 'side', label: tag, text: m.text }, { focus: true });
    return;
  }
  const cp = e.target.closest('[data-side-copy]');
  if (cp && sideChat.detail) {
    const m = sideChat.detail.messages?.[+cp.dataset.sideCopy];
    if (m?.text) copyPlain(m.text, '已复制 Markdown');
  }
});
$('#side-msgs')?.addEventListener('scroll', hideSelPop);
$('#p-changes .side-pane')?.addEventListener('scroll', hideSelPop);

$('#side-send')?.addEventListener('click', () => sendSideMessage('send'));
$('#side-stop')?.addEventListener('click', async () => {
  if (!sideChat.activeId) return;
  sideChat.autoBringConclusion = null;
  await post(`/api/codex/sides/${sideChat.activeId}/stop`, {}).catch(() => {});
  refreshActiveSide(sideChat.activeId);
});
$('#side-conclude-btn')?.addEventListener('click', triggerSideConclusion);
sideTextEl?.addEventListener('keydown', e => {
  if (!appearance.shouldSend(e)) return;
  e.preventDefault();
  sendSideMessage('send');
});

// 快捷键：Alt+S 或 Ctrl/⌘+Shift+S 开关右侧栏讨论
document.addEventListener('keydown', e => {
  if (e.target.closest('.xterm')) return;
  const hitAltS = e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'KeyS';
  const hitShiftS = (e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.code === 'KeyS';
  if (!hitAltS && !hitShiftS) return;
  e.preventDefault();
  showPanel('side', true);
});

// 版本号由推送连接的 hello 带来;更新状态不急,等首屏加载完再查,不和会话列表抢连接
setTimeout(() => (window.requestIdleCallback || (f => f()))(() => api('/api/update').then(onUpdate).catch(() => {})), 4000);
setEco(state.eco);
connectLive();
initSide();
// 会话列表、收藏、当前会话同时取:正文不必等侧栏(列表要统计所有会话,长会话多时最慢)
// (旧的终端链接 #/t/<名字> 要靠列表里的终端信息才知道对应哪个会话,等列表到了再处理)
loadStars();
const listReady = loadSessions();
(location.hash.startsWith('#/t/') ? listReady : Promise.resolve()).then(() => {
  route(); reportFocus();
  if (panelShown('files')) onFilesShown();
  if (panelShown('side')) onSideShown();
});
