// 群聊:和会话完全分开的一页(#/g、#/g/<群>)。左边按项目列群,中间聊天,右边成员 / 任务 / 记忆。
const gp = { on: false, id: null, ov: null, d: null, tab: localGet('g-tab', 'members'), reply: 0, loading: false, again: false, cards: new Map(),
  folded: new Set(JSON.parse(localGet('g-folded', '[]'))), drafts: {}, read: JSON.parse(localGet('g-read', '{}')), ovTimer: null };
const G = s => $(s, $('#groups'));
const gPerson = id => gp.ov?.people.find(p => p.id === id);
const gCli = id => gp.ov?.clis.find(c => c.id === id);
const gProj = cwd => cwd.startsWith('/home/') ? '~/' + cwd.split('/').slice(3).join('/') : cwd;
const G_STATUS = { todo: '待办', doing: '进行中', blocked: '卡住', review: '待验收', done: '完成', dropped: '不做了' };
const G_REC = { off: '不给看', project: '本项目的', all: '所有项目的' };
const G_ACC = { auto: 'auto:用自己的全部能力', read: '只读', chat: '只聊天和上网' };
const G_OPEN = ['todo', 'doing', 'blocked', 'review'];
const gSecs = s => s < 60 ? s + ' 秒' : Math.round(s / 60) + ' 分钟';
const G_SCOPE = { group: '仅本群', project: '本项目', all: '所有群' };

// 群消息里有网上来的内容:净化之后再去掉会自动向外发请求的东西(图片、外部样式)和表单
function gMD(text) {
  mdCwd = gp.d?.cwd || '';
  const t = document.createElement('template');
  // 网址后面直接跟中文时,补个空格,免得中文被当成网址的一部分
  t.innerHTML = renderMD(text.replace(/(https?:\/\/[\x21-\x7e]+?)([,;.:]*)(?=[^\x00-\x7f])/g, '$1 $2'));
  t.content.querySelectorAll('img, picture, video, audio, source, iframe, object, embed, form, input, style, link').forEach(e => {
    if (e.tagName === 'IMG' && e.alt) e.replaceWith(`[图片:${e.alt}]`); else e.remove();
  });
  t.content.querySelectorAll('[style*="url("], [background], [srcset]').forEach(e => { e.removeAttribute('style'); e.removeAttribute('background'); e.removeAttribute('srcset'); });
  t.content.querySelectorAll('a[href]').forEach(a => {
    const h = a.getAttribute('href');
    if (/^https?:\/\//i.test(h)) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
    else if (!h.startsWith('#/f/')) a.removeAttribute('href');
  });
  return t.innerHTML;
}
function gAvatar(p, name, cls = '') {
  return `<span class="g-av ${cls}" style="--c:${/^#[0-9a-f]{6}$/i.test(p?.color || '') ? p.color : '#888888'}">${esc([...(p?.name || name || '?')][0])}</span>`;
}
async function gPost(url, body) {
  const r = await post('/api/groups' + url, body).catch(() => ({ error: '网络错误' }));
  if (r.error) { toast(r.error, 4500); return null; }
  return r;
}

// ---------- 进出 ----------
// app.js 的 route() 每次先问这里:是群聊的网址就接管,不是就收起来
function groupsRoute(hash) {
  const m = hash.match(/^#\/g(?:\/([0-9a-f]{10}))?$/);
  if (!m) {
    if (gp.on) { gp.on = false; gp.id = null; gp.d = null; document.body.classList.remove('groups-on'); $('#groups').hidden = true; $('#g-link').classList.remove('on'); }
    return false;
  }
  gp.on = true;
  document.body.classList.add('groups-on');
  $('#groups').hidden = false;
  $('#g-link').classList.add('on'); $('#star-link').classList.remove('on'); $('#sum-link').classList.remove('on');
  const id = m[1] || null;
  if (id !== gp.id || !gp.d) {
    if (gp.id) gp.drafts[gp.id] = G('#g-text').value;
    gp.id = id; gp.d = null; gp.reply = 0; gp.cards.clear();
    G('#g-msgs').innerHTML = ''; G('#g-text').value = gp.drafts[id] || '';
    gGrow();
  }
  document.body.classList.toggle('g-open', !!id);
  gRender();
  gLoadOverview();
  if (id) gLoad();
  return true;
}
$('#rail').addEventListener('click', e => {  // 在群聊页点"会话 / 文件 / 终端":先回到会话
  if (gp.on && e.target.closest('[data-panel]')) { e.stopPropagation(); location.hash = state.lastSid ? '#/s/' + state.lastSid : '#'; }
}, true);

// ---------- 取数据 ----------
async function gLoadOverview() {
  const r = await api('/api/groups').catch(() => null);
  if (!r || r.error) return;
  gp.ov = r;
  gBadge();
  if (gp.on) gRender();
}
async function gLoad() {
  if (gp.loading) { gp.again = true; return; }
  const id = gp.id;
  if (!id) return;
  gp.loading = true;
  const after = gp.d?.id === id ? gp.d.messages.at(-1)?.id || 0 : 0;
  const r = await api(`/api/groups/${id}?after=${after}`).catch(() => null);
  gp.loading = false;
  if (id === gp.id && r) {
    if (r.error) { toast('这个群不在了'); location.hash = '#/g'; return; }
    if (after && gp.d?.id === id) r.messages = [...gp.d.messages, ...r.messages.filter(m => m.id > after)];
    gp.d = r;
    gMarkRead();
    gRender();
  }
  if (gp.again || id !== gp.id) { gp.again = false; gLoad(); }
}
function gMarkRead() {
  if (!gp.d || document.hidden) return;
  gp.read[gp.id] = gp.d.last_id;
  localSet('g-read', JSON.stringify(gp.read));
  gBadge();
}
const gUnread = g => g.last_id > (gp.read[g.id] || 0);
function gBadge() {
  const n = gp.ov ? gp.ov.groups.filter(g => gUnread(g) && g.count && g.id !== gp.id).length + gp.ov.drafts.filter(d => d.status === 'ready').length : 0;
  $('#g-count').textContent = n || '';
}
// 服务器推送:某个群变了 / 列表变了
function groupsEvent(ev) {
  if (ev.group && ev.group === gp.id) gLoad();
  if (ev.group || ev.groups) {
    if (gp.ovTimer) return;
    gp.ovTimer = setTimeout(() => { gp.ovTimer = null; gLoadOverview(); if (ev.groups && gp.id) gLoad(); }, gp.on ? 300 : 3000);
  }
}
function groupsHello() { gLoadOverview(); if (gp.id) gLoad(); }
document.addEventListener('visibilitychange', () => { if (!document.hidden && gp.id) gLoad(); });
setInterval(() => { if (gp.on && !document.hidden && !live.ok) { gLoadOverview(); gLoad(); } }, 4000);

// ---------- 画 ----------
function gSet(el, html) { if (el._h !== html) { el._h = html; el.innerHTML = html; } }
function gRender() {
  gRenderList();
  const d = gp.d;
  G('#g-empty').hidden = !!gp.id;
  G('#g-chat').hidden = !gp.id;
  G('#g-side').hidden = !gp.id;
  if (!gp.id) { document.title = '群聊 · MeowNotebook'; return; }
  if (!d || !gp.ov) return;
  document.title = d.name + ' · 群聊';
  gRenderHead(); gRenderMsgs(); gRenderSide();
}
function gRenderList() {
  const ov = gp.ov;
  if (!ov) return;
  const by = new Map();
  for (const g of ov.groups) { if (!by.has(g.cwd)) by.set(g.cwd, []); by.get(g.cwd).push(g); }
  const drafts = ov.drafts.map(d => `<div class="g-draft ${d.status}" data-draft="${d.id}"><b>${{ group: '新群', person: '人物', tasks: '任务' }[d.kind]}草稿</b>
    <span>${d.status === 'running' ? 'AI 正在起草…' : d.status === 'error' ? '没写出来:' + esc(d.error) : '等你审核'}</span><small>${esc(d.hint.slice(0, 40))}</small></div>`).join('');
  const list = [...by].map(([cwd, gs]) => {
    const name = gProj(cwd), cut = name.lastIndexOf('/') + 1;
    return `<div class="proj${gp.folded.has(cwd) ? ' collapsed' : ''}" data-cwd="${esc(cwd)}" title="${esc(cwd)}"><span class="caret"></span>
      <span class="pn"><span class="pp">${esc(name.slice(0, cut))}</span>${esc(name.slice(cut))}</span>
      <button class="proj-new" data-new="${esc(cwd)}" title="在这个项目里建群">new</button><span class="cnt">${gs.length}</span></div><div class="proj-list">` +
      gs.map(g => `<a class="g-item${g.id === gp.id ? ' on' : ''}" href="#/g/${g.id}">
        <div class="t"><span>${esc(g.name)}</span>${g.running ? '<span class="badge busy">在聊</span>' : ''}${g.review ? `<span class="badge wait">${g.review} 待验收</span>` : ''}${gUnread(g) && g.count && g.id !== gp.id ? '<span class="g-dot"></span>' : ''}</div>
        <div class="m">${g.last ? esc(g.last.from + ':' + g.last.text) : '还没有消息'}</div></a>`).join('') + '</div>';
  }).join('');
  gSet(G('#g-list'), (drafts ? `<div class="g-drafts">${drafts}</div>` : '') + (list || '<div class="hint sm">还没有群。点上面的"建群"开一个。</div>'));
  gSet(G('#g-usage'), `今天调用 ${ov.usage.total || 0} / ${ov.daily_total} 次`);
}
function gRenderHead() {
  const d = gp.d, p = d.thinking && gPerson(d.thinking);
  gSet(G('#g-title'), `<b>${esc(d.name)}</b><small title="${esc(d.cwd)}">${esc(gProj(d.cwd))} · 今天 ${d.calls}/${d.daily} 次</small>`);
  gSet(G('#g-ops'), (d.running ? '<button data-op="pause" class="danger">暂停</button>' : (d.mode === 'deep' && d.deep === 'await' ? '<button data-op="run" class="primary">按计划开工</button>' : `<button data-op="run" title="不说话,让他们接着来">${d.mode === 'deep' && d.deep === 'new' ? '让跟进人出计划' : '接着聊'}</button>`)) +
    `<button data-op="report" ${d.running || d.reporting || !d.count ? 'disabled' : ''}>${d.reporting ? '写汇报中…' : '汇报'}</button>` +
    (d.count && !d.ended ? '<button data-op="end" class="danger" title="马上停掉,封存这次聊天,下一句开始新话题">终止</button>' : '') +
    '<button data-op="settings">设置</button><button data-op="side" class="g-side-btn">详情</button>');
  const busy = (d.working || []).map(gPerson).filter(Boolean);
  gSet(G('#g-state'), d.running ? (busy.length ? busy.map(q => gAvatar(q, '', 'sm')).join('') + ` ${esc(busy.map(q => q.name).join('、'))} 在干活…` : p ? `${gAvatar(p, '', 'sm')} ${esc(p.name)} 正在想(可能在查资料)…` : '在聊') + ` · 这一轮发言 ${d.ai_count}/${d.cap || '不限'} 次`
    : d.reporting ? '正在写汇报…' : d.ended ? '已终止 · 你说一句就开始新话题' : d.mode === 'deep' ? (d.deep === 'await' ? '计划等你过目 · 回一句话或点「按计划开工」' : '攻坚模式 · 在休息') : `在休息 · 你说一句就开始,最多自动发言 ${d.cap || '不限'} 次`);
  if (document.activeElement !== G('#g-cap')) G('#g-cap').value = d.cap;
}
function gCard(m, prev) {
  if (m.from === 'system' && m.kind !== 'report') return `<div class="g-sys">${esc(m.text)}${m.meta?.change ? ` <button class="link" data-diff="${m.id}">看改动</button>` : ''}</div>`;
  const me = m.from === 'user', p = gPerson(m.from), name = me ? '你' : p?.name || m.name || '已移除的成员';
  const cont = prev && prev.from === m.from && m.from !== 'system' && !m.kind && !prev.kind && m.ts - prev.ts < 120 && !m.reply_to;
  const q = m.reply_to && gp.d.messages.find(x => x.id === m.reply_to);
  const links = (m.links || []).map(x => `<span class="g-link ${x.opened ? 'ok' : ''}" title="${esc(x.url)}">${x.opened ? '✓ 已打开' : '未打开'} · ${esc(x.url.replace(/^https?:\/\/(www\.)?/, '').slice(0, 48))}</span>`).join('');
  const report = m.kind === 'report';
  const qq = report && state.qq?.enabled ? `<button class="link" data-qq="${m.id}" ${state.qq.can_send ? '' : 'disabled title="QQ 只允许在你给机器人发消息后 60 分钟内回复"'}>发到 QQ</button>` : '';
  return `<div class="g-msg${me ? ' me' : ''}${cont ? ' cont' : ''}${report ? ' report' : ''}" data-id="${m.id}">${me ? '' : gAvatar(p, name)}
    <div class="g-body">${cont ? '' : `<div class="g-who">${esc(name)}${p && !me && gCli(p.cli)?.label !== p.name ? `<i>${esc(gCli(p.cli)?.label || '')}</i>` : ''}${m.via ? `<i>${esc(m.via)}</i>` : ''}${report ? `<i class="rp">${m.title ? '报告' : '汇报'}</i>` : ''}${m.title ? `<i class="rp">${esc(m.title)}</i>` : ''}${m.meta?.change ? `<button class="link" data-diff="${m.id}">改了 ${m.meta.change.files.length} 个文件</button>` : ''}${m.meta?.nosrc ? '<i class="bad" title="派活时要求查资料,但这次没有任何搜索或打开网页">没查资料</i>' : ''}<time>${fmtTime(m.ts)}${m.meta ? ` · ${m.meta.reads ? `看了记录 ${m.meta.reads} 次 · ` : ''}${m.meta.steps ? `查了 ${m.meta.steps} 次 · ` : ''}${m.meta.model ? esc(m.meta.model + (m.meta.effort ? ' ' + m.meta.effort : '')) + ' · ' : ''}${gSecs(m.meta.secs)}` : ''}</time></div>`}
      ${q ? `<div class="g-quote">${esc((q.from === 'user' ? '你' : gPerson(q.from)?.name || '') + ':' + q.text.slice(0, 80))}</div>` : ''}
      <div class="g-bubble md${m.text.length > 1500 && !report ? ' fold' : ''}">${gMD(m.text)}</div>${m.text.length > 1500 && !report ? '<button class="link" data-unfold>展开 / 收起</button>' : ''}${m.file ? `<a class="btn g-file" href="#/f/${encodeURIComponent(m.file)}">打开报告文件</a>` : ''}${links ? `<div class="g-links">${links}</div>` : ''}
      <div class="g-act"><button class="link" data-reply="${m.id}">回复</button>${qq}</div></div></div>`;
}
function gRenderMsgs() {
  const box = G('#g-msgs'), ms = gp.d.messages;
  const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 80 || !box.childElementCount;
  // 人物改名 / QQ 状态变了才整页重画,平时只接着往下加
  const key = gp.id + JSON.stringify(gp.ov.people.map(p => [p.id, p.name, p.color, p.cli])) + !!state.qq?.can_send;
  if (box._key !== key) { box._key = key; box.innerHTML = ''; gp.cards.clear(); }
  let html = '';
  ms.forEach((m, i) => { if (!gp.cards.has(m.id)) { gp.cards.set(m.id, 1); html += gCard(m, ms[i - 1]); } });
  if (html) box.insertAdjacentHTML('beforeend', html);
  if (atEnd && html) box.scrollTop = box.scrollHeight;
  G('#g-down').hidden = atEnd || !html;
}
function gRenderSide() {
  const d = gp.d;
  const n = { members: d.members.length, tasks: d.tasks.filter(t => G_OPEN.includes(t.status)).length, memory: d.memories.length };
  gSet(G('#g-tabs'), [['members', '成员'], ['tasks', '任务'], ['memory', '记忆']].map(([k, t]) =>
    `<button data-gtab="${k}" class="${gp.tab === k ? 'on' : ''}">${t} ${n[k] || ''}</button>`).join(''));
  const el = G('#g-pane');
  if (el.contains(document.activeElement) && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) return;  // 正在填,别打断
  if (gp.tab === 'members') gSet(el, (d.goal ? `<div class="g-note"><b>目标</b>${esc(d.goal)}</div>` : '') + (d.notes ? `<div class="g-note"><b>群公告</b>${esc(d.notes)}</div>` : '') + (d.consensus ? `<div class="g-note"><b>目前的共识</b>${esc(d.consensus)}</div>` : '') +
    d.members.map(id => { const p = gPerson(id); return p ? `<div class="g-mem">${gAvatar(p)}<div><b>${esc(p.name)}</b><i>${esc(gModelText(p))}${d.lead_now === id ? ' · 跟进人' : ''}${(p.access || 'auto') !== 'auto' ? ' · ' + G_ACC[p.access] : ''}</i>
      <p>${p.persona ? esc(p.persona) : '<span class="muted">没有人设,自由发挥</span>'}</p></div><button class="link" data-person="${id}">编辑</button></div>` : ''; }).join('') +
    '<button data-op="settings" class="wide">加人 / 移出</button>');
  else if (gp.tab === 'tasks') gSet(el, `<p class="muted">不用先定死:在群里说就行,${esc(gPerson(d.lead_now)?.name || '跟进人')}会跟进、增改任务。你定为完成 / 不做的,他们不能再改。</p>` +
    [...d.tasks.filter(t => G_OPEN.includes(t.status)), ...d.tasks.filter(t => !G_OPEN.includes(t.status)).reverse()].map(t => `<div class="g-task ${t.status}" data-task="${t.id}"><div class="r"><b data-ttitle="${t.id}" title="点一下改标题">${esc(t.title)}</b>${t.locked ? '<i title="你定的,成员不能改">🔒</i>' : ''}<button class="link" data-tdel="${t.id}" title="删除">✕</button></div>
      <div class="r"><select data-towner="${t.id}"><option value="">没定</option>${d.members.map(id => `<option value="${id}" ${t.owner === id ? 'selected' : ''}>${esc(gPerson(id)?.name)}</option>`).join('')}</select>
      <select data-tstatus="${t.id}">${Object.entries(G_STATUS).map(([k, v]) => `<option value="${k}" ${t.status === k ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
      ${t.result ? `<p>${esc(t.result)}</p>` : ''}${t.status === 'review' ? `<div class="r"><button data-tok="${t.id}" class="primary">通过</button><button data-tback="${t.id}">退回</button></div>` : ''}
      ${t.log?.length ? `<details><summary>${t.log.length} 次变动</summary>${[...t.log].reverse().map(l => `<div>${fmtTime(l.ts)} ${esc(l.by === 'user' ? '你' : gPerson(l.by)?.name || '')} ${esc(l.text)}</div>`).join('')}</details>` : ''}</div>`).join('') +
    `<form class="g-add" id="g-task-add"><input maxlength="200" placeholder="新任务,回车添加"></form>
     <form class="g-add" id="g-task-ai"><input maxlength="500" placeholder="一句话,让 AI 拆任务(先出草稿)"></form>`);
  else gSet(el, '<p class="muted">成员自己记的。默认只有记下它的群能用;放开要你批准。</p>' + (d.memories.map(m => `<div class="g-memo${m.wants ? ' wants' : ''}"><div class="r"><b>${esc(gPerson(m.person)?.name || '')}</b>
      <i>${esc(m.group_name)}</i><button class="link" data-mdel="${m.id}" title="删除">✕</button></div><p>${esc(m.text)}</p>
      ${m.wants ? `<div class="r ask"><span>申请放开到「${G_SCOPE[m.wants]}」</span><button data-mok="${m.id}" data-scope="${m.wants}" class="primary">批准</button><button data-mno="${m.id}">不准</button></div>` : ''}
      <select data-mscope="${m.id}">${Object.entries(G_SCOPE).map(([k, v]) => `<option value="${k}" ${m.scope === k ? 'selected' : ''}>${v}</option>`).join('')}</select></div>`).join('') || '<div class="hint sm">还没有记忆</div>'));
}

// ---------- 操作 ----------
$('#groups').addEventListener('click', async e => {
  const t = e.target, b = s => t.closest(s);
  let x;
  if ((x = b('[data-op]'))) return gOp(x.dataset.op);
  if ((x = b('[data-new]'))) { e.stopPropagation(); return gNewGroup(x.dataset.new); }
  if ((x = b('.proj[data-cwd]'))) {
    const c = x.dataset.cwd; gp.folded.has(c) ? gp.folded.delete(c) : gp.folded.add(c);
    localSet('g-folded', JSON.stringify([...gp.folded])); return gRenderList();
  }
  if ((x = b('[data-draft]'))) return gOpenDraft(x.dataset.draft);
  if ((x = b('[data-gtab]'))) { gp.tab = x.dataset.gtab; localSet('g-tab', gp.tab); return gRenderSide(); }
  if ((x = b('[data-person]'))) return gEditPerson(gPerson(x.dataset.person));
  if ((x = b('[data-diff]'))) return gDiff(+x.dataset.diff);
  if ((x = b('[data-unfold]'))) return x.previousElementSibling.classList.toggle('fold');
  if ((x = b('[data-reply]'))) return gSetReply(+x.dataset.reply);
  if ((x = b('[data-qq]'))) { x.disabled = true; if (await gPost(`/${gp.id}/qq`, { message: +x.dataset.qq })) toast('已发到 QQ'); x.disabled = false; return; }
  if ((x = b('[data-tdel]'))) { if (confirm('删除这个任务?')) gTask({ op: 'delete', id: x.dataset.tdel }); return; }
  if ((x = b('[data-tok]'))) return gTask({ op: 'edit', id: x.dataset.tok, status: 'done' });
  if ((x = b('[data-tback]'))) return gTask({ op: 'edit', id: x.dataset.tback, status: 'doing' });
  if ((x = b('[data-ttitle]'))) { const v = prompt('改任务标题', gp.d.tasks.find(q => q.id === x.dataset.ttitle)?.title); if (v?.trim()) gTask({ op: 'edit', id: x.dataset.ttitle, title: v }); return; }
  if (b('#g-usage')) {
    const v = prompt('所有群合计每天最多调用几次(1~5000)', gp.ov?.daily_total);
    if (v && await gPost('/settings', { daily_total: +v })) gLoadOverview();
    return;
  }
  if ((x = b('[data-mdel]'))) { if (confirm('删除这条记忆?')) gMemo({ id: x.dataset.mdel, op: 'delete' }); return; }
  if ((x = b('[data-mok]'))) return gMemo({ id: x.dataset.mok, op: 'scope', scope: x.dataset.scope });
  if ((x = b('[data-mno]'))) return gMemo({ id: x.dataset.mno, op: 'deny' });
});
$('#groups').addEventListener('change', e => {
  const s = e.target, v = s.value;
  if (s.dataset.towner) { s.blur(); gTask({ op: 'edit', id: s.dataset.towner, owner: v || null }); }
  if (s.dataset.tstatus) { s.blur(); gTask({ op: 'edit', id: s.dataset.tstatus, status: v }); }
  if (s.id === 'g-cap') { s.blur(); gPost(`/${gp.id}/update`, { cap: v === '' ? 12 : +v }).then(r => { if (r) { toast(+v ? `改成每轮最多发言 ${v} 次` : '改成不限次数(每日上限仍有效)', 2500); gLoad(); } }); }
  if (s.dataset.mscope) { s.blur(); gMemo({ id: s.dataset.mscope, op: 'scope', scope: v }); }
});
$('#groups').addEventListener('submit', async e => {
  e.preventDefault();
  const inp = $('input', e.target), v = inp.value.trim();
  if (!v) return;
  inp.value = ''; inp.blur();
  if (e.target.id === 'g-task-add') gTask({ op: 'add', title: v });
  if (e.target.id === 'g-task-ai' && await gPost('/draft', { kind: 'tasks', group: gp.id, hint: v })) toast('AI 在起草,好了会出现在左上角');
});
async function gTask(b) { if (await gPost(`/${gp.id}/task`, b)) gLoad(); }
async function gMemo(b) { if (await gPost('/memory', b)) gLoad(); }
async function gOp(op) {
  if (op === 'new') return gNewGroup();
  if (op === 'people') return gPeople();
  if (op === 'settings') return gSettings();
  if (op === 'end') return gEnd();
  if (op === 'side') return $('#groups').classList.toggle('show-side-pane');
  if (op === 'back') { location.hash = '#/g'; return; }
  if (op === 'exit') { location.hash = state.lastSid ? '#/s/' + state.lastSid : '#'; return; }
  if (op === 'down') { G('#g-msgs').scrollTop = 1e9; G('#g-down').hidden = true; return; }
  if (op === 'noreply') return gSetReply(0);
  if (op === 'send') return gSend();
  if (await gPost(`/${gp.id}/${op}`, {})) gLoad();
}
function gSetReply(id) {
  gp.reply = id;
  const m = id && gp.d.messages.find(x => x.id === id);
  G('#g-replying').hidden = !m;
  if (m) { G('#g-replying span').textContent = `回复 ${m.from === 'user' ? '你' : gPerson(m.from)?.name || m.name || ''}:${m.text.slice(0, 60)}`; G('#g-text').focus(); }
}
async function gSend() {
  const ta = G('#g-text'), text = ta.value.trim();
  if (!text || ta.disabled || !gp.id) return;
  const id = gp.id;
  ta.disabled = true;
  const r = await gPost(`/${id}/send`, { text, reply_to: gp.reply });
  ta.disabled = false;
  if (r && id === gp.id) { ta.value = ''; gp.drafts[id] = ''; gSetReply(0); gGrow(); G('#g-msgs').scrollTop = 1e9; gLoad(); }
  ta.focus();
}
function gGrow() {
  const ta = G('#g-text');
  ta.style.height = 'auto';
  if (ta.scrollHeight && ta.value) ta.style.height = Math.min(ta.scrollHeight + 2, 160) + 'px';
}
// 输入 @ 时列出成员
function gAtMenu() {
  const ta = G('#g-text'), m = ta.value.slice(0, ta.selectionStart).match(/@([^\s@]*)$/), box = G('#g-at');
  const list = m && gp.d ? ['所有人', ...gp.d.members.map(id => gPerson(id)?.name).filter(Boolean)].filter(n => n.toLowerCase().startsWith(m[1].toLowerCase())) : [];
  box.hidden = !list.length;
  gp.at = list.length ? { list, i: 0 } : null;
  box.innerHTML = list.map((n, i) => `<button data-at="${esc(n)}" class="${i ? '' : 'on'}">@${esc(n)}</button>`).join('');
}
function gAtPick(n) {
  const ta = G('#g-text'), p = ta.selectionStart, head = ta.value.slice(0, p).replace(/@[^\s@]*$/, '@' + n + ' ');
  ta.value = head + ta.value.slice(p); ta.selectionStart = ta.selectionEnd = head.length;
  G('#g-at').hidden = true; gp.at = null; ta.focus();
}
G('#g-text').addEventListener('input', () => { gGrow(); gAtMenu(); });
G('#g-at').addEventListener('mousedown', e => { const x = e.target.closest('[data-at]'); if (x) { e.preventDefault(); gAtPick(x.dataset.at); } });
G('#g-text').addEventListener('blur', () => { G('#g-at').hidden = true; gp.at = null; });
G('#g-text').addEventListener('keydown', e => {
  if (e.isComposing) return;
  if (gp.at && ['ArrowDown', 'ArrowUp'].includes(e.key)) {
    e.preventDefault();
    gp.at.i = (gp.at.i + (e.key === 'ArrowDown' ? 1 : -1) + gp.at.list.length) % gp.at.list.length;
    [...G('#g-at').children].forEach((c, i) => c.classList.toggle('on', i === gp.at.i));
  } else if (gp.at && (e.key === 'Tab' || e.key === 'Enter')) { e.preventDefault(); gAtPick(gp.at.list[gp.at.i]); }
  else if (gp.at && e.key === 'Escape') { G('#g-at').hidden = true; gp.at = null; }
  else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); gSend(); }
});

// ---------- 弹窗 ----------
function gDialog(title, html, onSubmit) {
  const m = $('#g-modal');
  m.innerHTML = `<div class="dlg" role="dialog" aria-label="${esc(title)}"><header><h2>${esc(title)}</h2><button class="x" type="button" title="关闭(Esc)">✕</button></header><form autocomplete="off">${html}</form></div>`;
  m.hidden = false;
  const f = $('form', m);
  f.addEventListener('submit', async e => {
    e.preventDefault();
    const btns = [...f.querySelectorAll('button')];
    btns.forEach(b => b.disabled = true);
    const ok = await onSubmit(f, e.submitter);
    btns.forEach(b => b.disabled = false);
    if (ok) { if ($('form', m) === f) gClose(); gLoadOverview(); if (gp.id) gLoad(); }
  });
  $('input:not([type=checkbox]), textarea', f)?.focus();
  return f;
}
function gClose() { $('#g-modal').hidden = true; $('#g-modal').innerHTML = ''; }
$('#g-modal').addEventListener('click', e => { if (e.target.closest('.x')) gClose(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#g-modal').hidden) { e.stopPropagation(); gClose(); } }, true);

const gPick = (sel = []) => `<div class="g-pick">${gp.ov.people.map(p => `<label><input type="checkbox" name="member" value="${p.id}" ${sel.includes(p.id) ? 'checked' : ''}>${gAvatar(p, '', 'sm')} ${esc(p.name)}<i>${esc(gCli(p.cli)?.label)}</i></label>`).join('')}</div>`;
const gChecked = f => [...f.querySelectorAll('[name=member]:checked')].map(x => x.value);
const gProjects = () => `<datalist id="g-projs">${gp.ov.projects.map(c => `<option value="${esc(c)}">`).join('')}</datalist>`;
const gCliSel = (v, name = 'cli') => `<select name="${name}">${gp.ov.clis.map(c => `<option value="${c.id}" ${c.id === v ? 'selected' : ''}>${esc(c.label)}${c.available ? '' : '(没装)'}</option>`).join('')}</select>`;

function gNewGroup(cwd = gp.d?.cwd || '') {
  if (!gp.ov) return;
  gDialog('建群', `${gProjects()}<label>项目目录<input name="cwd" list="g-projs" value="${esc(cwd)}" placeholder="/home/…/项目" required></label>
    <div class="g-ai"><label>说一句想干什么,让 AI 帮你填(先出草稿,你审过才建)<textarea name="hint" rows="2" placeholder="如:找可商用的鸟声数据集,要有人专门挑毛病"></textarea></label><button value="ai">AI 起草</button></div>
    <div class="g-or">或者自己填</div>
    <label>群名<input name="name" maxlength="40"></label><label>目标(可空)<textarea name="goal" rows="2"></textarea></label>
    <label>成员</label>${gPick(gp.ov.people.slice(0, 3).map(p => p.id))}<div class="btns"><button value="make" class="primary">建群</button></div>`,
  async (f, by) => {
    if (by?.value === 'ai') {
      const r = await gPost('/draft', { kind: 'group', cwd: f.cwd.value, hint: f.hint.value });
      if (r) toast('AI 在起草,好了会出现在左上角', 2500);
      return r;
    }
    const r = await gPost('/create', { cwd: f.cwd.value, name: f.name.value || f.elements.name.value, goal: f.goal.value, members: gChecked(f) });
    if (r) location.hash = '#/g/' + r.id;
    return r;
  });
}
function gSettings() {
  const d = gp.d;
  const f = gDialog('群设置', `<label>群名<input name="name" maxlength="40" value="${esc(d.name)}"></label><label>目标<textarea name="goal" rows="3">${esc(d.goal)}</textarea></label>
    <label>群公告(成员每次都看得到)<textarea name="notes" rows="2">${esc(d.notes)}</textarea></label><label>成员</label>${gPick(d.members)}
    <div class="g-two"><label>模式<select name="mode"><option value="chat">闲聊:短句,自由聊</option><option value="deep" ${d.mode === 'deep' ? 'selected' : ''}>攻坚:跟进人派活,各自独立写,互审,交报告</option></select></label>
      <label>攻坚开工前<select name="gate"><option value="1">先给我看计划</option><option value="" ${d.gate ? '' : 'selected'}>直接开工</option></select></label></div>
    <div class="g-presets">场景:<button type="button" data-preset="12,120,10">闲聊</button><button type="button" data-preset="40,300,20">深入讨论</button><button type="button" data-preset="0,800,45">长任务</button></div>
    <div class="g-two"><label>每轮最多发言几次(0 = 不限)<input name="cap" type="number" min="0" max="1000" value="${d.cap}"></label><label>本群每天最多调用<input name="daily" type="number" min="1" max="5000" value="${d.daily}"></label>
      <label>单次发言最长(分钟)<input name="minutes" type="number" min="1" max="120" value="${d.minutes}"></label>
      <label>任务完成<select name="accept"><option value="lead">跟进人可以直接标完成</option><option value="me" ${d.accept === 'me' ? 'selected' : ''}>都要我验收</option></select></label></div>
    <p class="muted">一次发言 = 一次命令行调用,里面可以搜索、打开网页很多次,最后发 1~3 条消息。</p>
    <label>跟进人(盯任务进度,随时改任务)<select name="lead"><option value="">自动(Claude)</option>${d.members.map(id => `<option value="${id}" ${d.lead === id ? 'selected' : ''}>${esc(gPerson(id)?.name)}</option>`).join('')}</select></label>
    <label>汇报人<select name="reporter"><option value="">自动(Gemini)</option>${d.members.map(id => `<option value="${id}" ${d.reporter === id ? 'selected' : ''}>${esc(gPerson(id)?.name)}</option>`).join('')}</select></label>
    <label>共识(跟进人维护,你也能改)<textarea name="consensus" rows="2">${esc(d.consensus)}</textarea></label>
    <label>成员能查哪些记录(会话、收藏、笔记、群聊;只读)<select name="records">${Object.entries(G_REC).map(([k, v]) => `<option value="${k}" ${d.records === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
    <p class="muted">查到的原文会发给对应模型的厂商(Anthropic / OpenAI / Google)。权限设成“只聊”的人物查不了。</p>
    <label>给成员看的项目文件(一行一个,相对项目目录;只读,内容会发给各家模型)<textarea name="files" rows="2" placeholder="README.md">${esc(d.files.join('\n'))}</textarea></label>
    <div class="btns"><button type="button" class="danger" id="g-del">删除群</button><span class="sp"></span><button class="primary">保存</button></div>`,
  f => gPost(`/${d.id}/update`, { name: f.elements.name.value, goal: f.goal.value, notes: f.notes.value, members: gChecked(f), cap: f.cap.value, daily: f.daily.value, minutes: f.minutes.value, accept: f.accept.value, records: f.records.value, consensus: f.consensus.value, gate: !!f.gate.value, ...(f.mode.value !== d.mode ? { mode: f.mode.value } : {}), lead: f.lead.value || null,
    reporter: f.reporter.value || null, files: f.files.value.split('\n').map(x => x.trim()).filter(Boolean) }));
  f.addEventListener('click', e => {
    const x = e.target.closest('[data-preset]'); if (!x) return;
    [f.cap.value, f.daily.value, f.minutes.value] = x.dataset.preset.split(',');
  });
  $('#g-del', f).addEventListener('click', async () => {
    if (!confirm(`删除群「${d.name}」?聊天记录会移到 data/groups/.trash。`)) return;
    if (await gPost(`/${d.id}/delete`, {})) { gClose(); location.hash = '#/g'; gLoadOverview(); }
  });
}
function gPeople() {
  const f = gDialog('人物', `<p class="muted">人物是全局的,一个人可以进多个群,记忆跟着人走。</p>${gp.ov.people.map(p => `<div class="g-mem">${gAvatar(p)}<div><b>${esc(p.name)}</b><i>${esc(gModelText(p))}</i><p>${esc(p.persona) || '<span class="muted">没有人设</span>'}</p></div><button type="button" class="link" data-edit="${p.id}">编辑</button></div>`).join('')}
    <div class="g-ai"><label>说一句,让 AI 起草一个人物<input name="hint" placeholder="如:专挑许可证漏洞的人"></label><button value="ai">AI 起草</button></div>
    <div class="g-two"><label>辅助用的 Claude 型号(起草、QQ 传话、代写汇报)<select name="model"></select></label><label>思考强度<select name="effort"></select></label></div>
    <div class="btns"><button value="aux">保存辅助型号</button><button type="button" class="primary" id="g-padd">自己填一个</button></div>`,
  async (f, by) => {
    if (by?.value === 'aux') return gPost('/settings', { aux: { model: f.elements.model.value, effort: f.elements.effort.value } });
    const r = await gPost('/draft', { kind: 'person', hint: f.hint.value }); if (r) toast('AI 在起草,好了会出现在左上角', 2500); return r; });
  gModelPick(f, gp.ov.aux);
  f.addEventListener('click', e => { const x = e.target.closest('[data-edit]'); if (x) gEditPerson(gPerson(x.dataset.edit)); });
  $('#g-padd', f).addEventListener('click', () => gEditPerson(null));
}
const gPersonFields = p => `<div class="g-two"><label>名字<input name="name" maxlength="20" value="${esc(p?.name || '')}" required></label><label>模型${gCliSel(p?.cli || 'claude')}</label></div>
  <div class="g-two"><label>型号<select name="model"></select></label><label>思考强度<select name="effort"></select></label></div>
  <label>权限<select name="access">${Object.entries(G_ACC).map(([k, v]) => `<option value="${k}" ${(p?.access || 'auto') === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
  <label>人设(可以留空)<textarea name="persona" rows="5" maxlength="2000">${esc(p?.persona || '')}</textarea></label>`;
const gModelText = p => { const c = gCli(p.cli); if (!c) return ''; const m = c.models.find(x => x.id === p.model); return p.model ? `${m?.label || p.model}${p.effort ? ' · ' + p.effort : ''}` : `auto(${c.auto})${p.effort ? ' · ' + p.effort : ''}`; };
// 型号、强度下拉:跟着选的命令行变。auto = 跟着命令行自己的设定
function gModelPick(f, p) {
  const ms = f.elements.model, es = f.elements.effort, cli = () => f.elements.cli?.value || 'claude';
  const opt = (v, t, on) => `<option value="${esc(v)}" ${on ? 'selected' : ''}>${esc(t)}</option>`;
  const fillE = cur => {
    const c = gCli(cli()), m = c.models.find(x => x.id === ms.value), list = m ? m.efforts : c.efforts;
    es.innerHTML = opt('', list.length ? 'auto' : '由型号决定', !cur) + list.map(e => opt(e, e, e === cur)).join('');
    es.disabled = !list.length;
  };
  const fillM = (cur, e) => {
    const c = gCli(cli());
    ms.innerHTML = opt('', `auto(${c.auto})`, !cur) + c.models.map(m => opt(m.id, m.label, m.id === cur)).join('') +
      (cur && !c.models.some(m => m.id === cur) ? opt(cur, cur, true) : '');
    fillE(e);
  };
  f.elements.cli?.addEventListener('change', () => fillM('', ''));
  ms.addEventListener('change', () => fillE(es.value));
  fillM(p?.model || '', p?.effort || '');
}
async function gDiff(id) {
  const r = await gPost(`/${gp.id}/diff`, { message: id });
  if (!r) return;
  gDialog(`#${id} 期间的文件改动`, `<p class="muted">这是那次发言前后项目里变了的文件,你自己同时改的也会算在里面。撤销时,之后又变过的文件不动。</p>
    <ul>${r.files.map(f => `<li>${{ A: '新增', D: '删除', M: '修改', T: '类型变了' }[f.op] || esc(f.op)} <code>${esc(f.path)}</code></li>`).join('')}</ul><pre class="g-diff">${esc(r.diff)}</pre>
    <div class="btns"><button class="danger">撤销这些改动</button></div>`,
  async () => {
    if (!confirm('撤销这些改动?新增的文件会删掉,改过的恢复成之前的样子。')) return null;
    const u = await gPost(`/${gp.id}/undo`, { message: id });
    if (u) toast(`恢复了 ${u.done.length} 个文件${u.kept.length ? `,${u.kept.length} 个没动` : ''}`, 3500);
    return u;
  });
}
function gEnd() {
  gDialog('终止这次聊天?', `<p>马上停掉(包括正在跑的调用和汇报),之前的内容封存:还能翻看,但成员不再看到。你下一句话开始新话题,任务和记忆都留着。</p>
    <div class="btns"><button value="report">终止并写汇报</button><button value="end" class="danger">终止</button></div>`,
  (f, by) => gPost(`/${gp.id}/end`, { report: by?.value === 'report' }));
}
function gEditPerson(p) {
  const f = gDialog(p ? '编辑 ' + p.name : '新人物', gPersonFields(p) + `<label>颜色<input name="color" type="color" value="${esc(p?.color || '#7a5af0')}"></label>` +
    (p ? '<div class="g-ai"><label>让 AI 改(先出草稿)<input name="hint" placeholder="如:更毒舌一点"></label><button value="ai" formnovalidate>AI 改写</button></div>' : '') +
    `<div class="btns">${p ? '<button type="button" class="danger" id="g-pdel">删除</button>' : ''}<span class="sp"></span><button class="primary">保存</button></div>`,
  async (f, by) => {
    if (by?.value === 'ai') { const r = await gPost('/draft', { kind: 'person', person: p.id, hint: f.hint.value }); if (r) toast('AI 在起草,好了会出现在左上角', 2500); return r; }
    return gPost('/person', { ...(p ? { id: p.id } : {}), name: f.elements.name.value, cli: f.cli.value, model: f.model.value, effort: f.effort.value, access: f.access.value, persona: f.persona.value, color: f.color.value });
  });
  gModelPick(f, p);
  if (p) $('#g-pdel', f).addEventListener('click', async () => {
    if (confirm(`删除人物「${p.name}」和 TA 的全部记忆?`) && await gPost('/person/delete', { id: p.id })) { gClose(); gLoadOverview(); }
  });
}
// 审核草稿:每一项都能改,点确认才生效
function gOpenDraft(id) {
  const d = gp.ov.drafts.find(x => x.id === id);
  if (!d || d.status === 'running') return;
  const drop = async () => { if (await gPost(`/draft/${id}/drop`, {})) { gClose(); gLoadOverview(); } };
  if (d.status === 'error') { if (confirm('没写出来:' + d.error + '\n\n删掉这份草稿?')) drop(); return; }
  const b = d.body;
  const tasks = (b.tasks || []).map(t => `<div class="g-two dt"><input name="t-title" value="${esc(t.title)}"><input name="t-owner" value="${esc(t.owner)}" placeholder="负责人(可空)"></div>`).join('');
  const body = d.kind === 'person' ? gPersonFields(b)
    : d.kind === 'tasks' ? `<label>任务(清空标题就不要这条)</label>${tasks}`
    : `<div class="muted">项目:${esc(d.cwd)}</div><label>群名<input name="name" maxlength="40" value="${esc(b.name)}" required></label><label>目标<textarea name="goal" rows="3">${esc(b.goal)}</textarea></label>
      <label>已有人物</label><div class="g-pick">${gp.ov.people.map(p => `<label><input type="checkbox" name="member" value="${esc(p.name)}" ${b.members.includes(p.name) ? 'checked' : ''}>${gAvatar(p, '', 'sm')} ${esc(p.name)}</label>`).join('')}</div>
      ${b.new_people.map(p => `<fieldset class="np"><legend><label><input type="checkbox" name="np-on" checked> 新人物</label></legend><div class="g-two"><input name="np-name" value="${esc(p.name)}" maxlength="20">${gCliSel(p.cli, 'np-cli')}</div><textarea name="np-persona" rows="3">${esc(p.persona)}</textarea></fieldset>`).join('')}
      ${tasks ? '<label>任务(清空标题就不要这条)</label>' + tasks : ''}`;
  const f = gDialog('审核草稿', `<p class="muted">你的要求:${esc(d.hint)}</p>${body}<div class="btns"><button type="button" class="danger" id="g-drop">不要了</button><span class="sp"></span><button class="primary">确认,生效</button></div>`,
  async f => {
    const ts = [...f.querySelectorAll('.dt')].map(x => ({ title: $('[name=t-title]', x).value.trim(), owner: $('[name=t-owner]', x).value.trim() })).filter(t => t.title);
    const out = d.kind === 'person' ? { name: f.elements.name.value, cli: f.cli.value, model: f.model.value, effort: f.effort.value, access: f.access.value, persona: f.persona.value }
      : d.kind === 'tasks' ? { tasks: ts }
      : { name: f.elements.name.value, goal: f.goal.value, members: gChecked(f), tasks: ts,
        new_people: [...f.querySelectorAll('.np')].filter(x => $('[name=np-on]', x).checked).map(x => ({ name: $('[name=np-name]', x).value, cli: $('[name=np-cli]', x).value, persona: $('[name=np-persona]', x).value })) };
    const r = await gPost(`/draft/${id}/accept`, { body: out });
    if (r?.group) location.hash = '#/g/' + r.group;
    return r;
  });
  if (d.kind === 'person') gModelPick(f, gPerson(d.person)?.cli === b.cli ? gPerson(d.person) : null);
  $('#g-drop', f).addEventListener('click', drop);
}

// app.js 先跑完一次 route() 才轮到这个文件:直接打开群聊网址时补一次
if (/^#\/g(\/|$)/.test(location.hash)) route(); else gLoadOverview();
