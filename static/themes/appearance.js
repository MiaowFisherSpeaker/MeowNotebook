// 主题由 CSS 实现。预设和可选操作共用这里的设置，聊天状态由 app.js 管理。
const appearance = (() => {
  const root = document.documentElement;
  const systemDark = matchMedia('(prefers-color-scheme: dark)');
  const skins = [
    { id: '', name: '经典', description: '原有笔记布局' },
    { id: 'desk', name: '案头', description: '紧凑的工作台，醒目的问答分区' },
    { id: 'stardust', name: '星糖', description: '莓粉与软紫，聊天气泡' },
  ];
  const options = {
    accent: ['jade', 'blue', 'rose', 'amber'],
    width: ['narrow', 'wide'],
    density: ['compact', 'relaxed'],
    send: ['modifier'],
  };
  const defaults = { skin: '', accent: '', width: '', density: '', send: '' };
  const read = key => {
    try { return localStorage.getItem('ccnb.' + key); } catch { return null; }
  };
  const save = (key, value) => {
    try { localStorage.setItem('ccnb.' + key, value); } catch {}
  };
  const look = { ...defaults };
  try {
    const saved = JSON.parse(read('appearance')) || {};
    if (skins.some(skin => skin.id === saved.skin)) look.skin = saved.skin;
    for (const [key, values] of Object.entries(options)) {
      if (values.includes(saved[key])) look[key] = saved[key];
    }
  } catch {}
  const modes = ['auto', 'light', 'dark'];
  let scheme = read('theme');
  if (!modes.includes(scheme)) scheme = 'auto';

  function apply() {
    if (scheme === 'auto') delete root.dataset.theme;
    else root.dataset.theme = scheme;
    root.dataset.scheme = scheme === 'auto' ? (systemDark.matches ? 'dark' : 'light') : scheme;
    document.getElementById('hl-light').media = root.dataset.scheme === 'light' ? 'all' : 'not all';
    document.getElementById('hl-dark').media = root.dataset.scheme === 'dark' ? 'all' : 'not all';
    for (const key of ['skin', 'accent', 'width', 'density']) {
      if (look[key]) root.dataset[key] = look[key];
      else delete root.dataset[key];
    }
  }
  apply();
  if (systemDark.addEventListener) systemDark.addEventListener('change', apply);
  else systemDark.addListener(apply);

  function connect(changed) {
    const cards = document.getElementById('set-skin');
    const custom = document.querySelector('.theme-custom');
    const inputs = [...custom.querySelectorAll('[data-look]')];
    const modesBox = document.getElementById('set-theme');
    for (const skin of skins) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.skin = skin.id;
      const swatch = document.createElement('span');
      swatch.className = 'theme-swatch';
      swatch.setAttribute('aria-hidden', 'true');
      const title = document.createElement('strong');
      title.textContent = skin.name;
      const description = document.createElement('small');
      description.textContent = skin.description;
      button.append(swatch, title, description);
      cards.append(button);
    }
    function sync() {
      apply();
      for (const button of cards.children) button.setAttribute('aria-pressed', String(button.dataset.skin === look.skin));
      for (const button of modesBox.querySelectorAll('button')) {
        const selected = button.dataset.v === scheme;
        button.classList.toggle('on', selected);
        button.setAttribute('aria-pressed', String(selected));
      }
      for (const input of inputs) input.value = look[input.dataset.look];
    }
    function update() {
      save('appearance', JSON.stringify(look));
      sync();
      changed();
    }
    cards.addEventListener('click', event => {
      const button = event.target.closest('[data-skin]');
      if (!button) return;
      look.skin = button.dataset.skin;
      update();
    });
    modesBox.addEventListener('click', event => {
      const button = event.target.closest('button');
      if (!button) return;
      scheme = button.dataset.v;
      save('theme', scheme);
      sync();
      changed();
    });
    for (const input of inputs) input.addEventListener('change', () => {
      look[input.dataset.look] = input.value;
      update();
    });
    custom.querySelector('#set-look-reset').addEventListener('click', () => {
      Object.assign(look, defaults, { skin: look.skin });
      update();
    });
    sync();
  }

  return {
    connect,
    sendKey: () => look.send === 'modifier' ? 'Ctrl/⌘+Enter' : 'Enter',
    shouldSend(event) {
      return event.key === 'Enter' && !event.isComposing && event.keyCode !== 229 && !event.shiftKey && !event.altKey &&
        (look.send !== 'modifier' || Boolean(event.ctrlKey || event.metaKey));
    },
  };
})();
