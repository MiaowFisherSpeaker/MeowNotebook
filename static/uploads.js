const fileTransfers = (() => {
  const maxFiles = 5, maxBytes = 20 * 1024 * 1024, imageLimit = 6 * 1024 * 1024;
  const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  const chat = new Map(), project = new Map();
  const list = (sid, directory) => (directory ? project : chat).get(sid) || [];
  const id = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
  const endpoint = row => `/api/sessions/${encodeURIComponent(row.sid)}/uploads/${row.token}`;
  const canceled = row => row.phase === 'canceling' || row.phase === 'cancel-error';
  let changed = () => {}, saved = () => {};

  async function cancel(row) {
    if (!row.token || row.phase === 'saved') return remove(row);
    row.phase = 'canceling';
    row.xhr?.abort();
    changed();
    const result = await api(endpoint(row) + '/cancel', { method: 'POST' }).catch(() => null);
    if (result?.ok) remove(row);
    else if (result?.saved) {
      row.phase = 'saved';
      changed();
      if (row.directory) saved(row);
    } else {
      row.phase = 'cancel-error';
      changed();
    }
  }
  function remove(row) {
    const rows = row.directory ? project : chat;
    const entries = list(row.sid, row.directory).filter(item => item !== row);
    if (entries.length) rows.set(row.sid, entries); else rows.delete(row.sid);
    changed();
  }
  async function save(row) {
    row.phase = 'saving';
    changed();
    const result = await api(endpoint(row) + '/save', { method: 'POST' }).catch(() => null);
    if (result?.ok) {
      row.phase = 'saved';
      saved(row);
    } else {
      row.phase = 'save-error';
      row.error = result?.error || '服务器还未确认保存';
    }
    changed();
  }
  function start(row) {
    if (row.token) api(endpoint(row) + '/cancel', { method: 'POST' }).catch(() => {});
    row.token = id();
    row.phase = 'uploading';
    row.loaded = 0;
    const xhr = row.xhr = new XMLHttpRequest();
    const params = new URLSearchParams({ name: row.name });
    if (row.directory) params.set('directory', row.directory);
    if (row.image) params.set('image', row.file.type);
    let timer;
    const deadline = () => {
      clearTimeout(timer);
      timer = setTimeout(() => xhr.abort(), 60000);
    };
    xhr.upload.onprogress = event => {
      deadline();
      row.loaded = Math.min(event.loaded, row.file.size);
      const progress = document.getElementById('upload-' + row.key);
      const bar = progress?.querySelector('progress');
      if (bar) {
        bar.value = row.loaded;
        progress.querySelector('.upload-bytes').textContent = byteLabel(row);
      }
    };
    xhr.upload.onload = () => {
      if (canceled(row)) return;
      deadline();
      row.loaded = row.file.size;
      row.phase = 'confirming';
      changed();
    };
    const finish = error => {
      clearTimeout(timer);
      row.xhr = null;
      if (canceled(row)) return;
      if (error) {
        row.phase = 'error'; row.error = error;
        changed();
      } else if (row.directory) save(row);
      else {
        row.phase = 'ready';
        changed();
      }
    };
    xhr.onload = () => finish(xhr.status === 200 && xhr.response?.ok ? '' : xhr.response?.error || '服务器未确认上传');
    xhr.onerror = () => finish('连接中断，可以重试');
    xhr.onabort = () => finish('传输超时，可以重试');
    xhr.open('POST', endpoint(row) + '?' + params);
    xhr.responseType = 'json';
    deadline();
    xhr.send(row.file);
  }
  const byteLabel = row => `${row.file.size ? Math.floor(100 * row.loaded / row.file.size) : 0}% · ${fmtSize(row.loaded)} / ${fmtSize(row.file.size)}`;
  function render(container, entries, locked = false) {
    container.hidden = !entries.length;
    setHTML(container, entries.map(row => {
      const statuses = {
        uploading: '正在上传', confirming: '100% · 等待服务器确认', ready: row.image ? 'DSH 图片已就绪' : '已就绪',
        saving: '正在保存', saved: '已上传', canceling: '传输已停止，正在确认取消',
        'cancel-error': '传输已停止，服务器尚未确认取消', error: row.error, 'save-error': row.error,
      };
      const progress = row.phase === 'uploading' && row.file.size
        ? `<progress aria-label="上传进度" max="${row.file.size}" value="${row.loaded}"></progress><span class="upload-bytes">${byteLabel(row)}</span>`
        : '';
      const busy = ['canceling', 'saving'].includes(row.phase);
      const removeLabel = ({ uploading: '取消', confirming: '取消', 'cancel-error': '确认取消', saved: '关闭' })[row.phase] || '移除';
      return `<div class="upload-row" id="upload-${row.key}"><div class="upload-info"><span class="upload-name" title="${esc(row.name)}">${esc(row.name)}</span><small role="status">${esc(statuses[row.phase] || '')}</small>${progress}</div>
        ${['error', 'save-error'].includes(row.phase) ? '<button type="button" data-upload="retry">重试</button>' : ''}
        <button type="button" data-upload="remove"${busy || locked ? ' disabled' : ''}>${removeLabel}</button></div>`;
    }).join(''));
  }
  function act(event, entries) {
    const button = event.target.closest('button[data-upload]');
    if (!button) return;
    const row = entries.find(item => 'upload-' + item.key === button.closest('.upload-row').id);
    if (!row) return;
    if (button.dataset.upload === 'retry') {
      if (row.phase === 'save-error') save(row); else start(row);
      changed();
    } else cancel(row);
  }
  function add(sid, files, { directory, dsh } = {}) {
    if (!files.length) return;
    const current = list(sid, directory);
    const existingImages = current.filter(row => row.image && !canceled(row));
    let count = existingImages.length, bytes = existingImages.reduce((sum, row) => sum + row.file.size, 0);
    if (current.filter(row => row.phase !== 'saved' && !canceled(row)).length + files.length > maxFiles)
      return toast('每次最多添加 5 个文件', 3000);
    if (files.some(file => file.size > maxBytes)) return toast('单个文件大小上限为 20 MiB', 3000);
    const entries = files.map(file => {
      const image = dsh && imageTypes.has(file.type) && file.size && count < 4 && bytes + file.size <= imageLimit;
      if (image) { count++; bytes += file.size; }
      return { key: id(), sid, file, name: file.name, image, directory };
    });
    (directory ? project : chat).set(sid, [...current.filter(row => row.phase !== 'saved'), ...entries]);
    entries.forEach(start);
    changed();
  }
  function reference(sid, path) {
    const entries = list(sid);
    if (entries.some(row => row.path === path)) return;
    if (entries.filter(row => !canceled(row)).length >= maxFiles) return toast('每条消息最多添加 5 个文件', 3000);
    const name = path.slice(path.lastIndexOf('/') + 1);
    chat.set(sid, [...entries, { key: id(), sid, name, path, phase: 'ready' }]);
    changed();
    return true;
  }
  function rename(from, to) {
    for (const records of [chat, project]) {
      if (!records.has(from)) continue;
      const entries = records.get(from);
      for (const row of entries) row.sid = to;
      records.set(to, [...(records.get(to) || []), ...entries]);
      records.delete(from);
    }
  }

  return {
    connect(onChange, onSave) { changed = onChange; saved = onSave; },
    chat: sid => list(sid),
    project: sid => project.get(sid) || [],
    add, act, reference, render, rename,
    pending: sid => list(sid).some(row => row.phase !== 'ready' && !canceled(row)),
    ready: sid => list(sid).filter(row => row.phase === 'ready'),
    sent(sid) {
      const waiting = list(sid).filter(row => row.phase !== 'ready');
      if (waiting.length) chat.set(sid, waiting); else chat.delete(sid);
    },
  };
})();
