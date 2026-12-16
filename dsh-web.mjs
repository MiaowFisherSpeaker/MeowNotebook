// DSH restores its last selection before opening a workspace. Override it
// only for a Notebook link, before the browser client initializes.
export const name = 'meownotebook-web';
export const inject = ['webServer'];

export function selectSession() {
  const sid = new URLSearchParams(location.hash.slice(1)).get('meownotebook');
  if (!sid || !/^[\w-]{1,100}$/.test(sid)) return;
  try {
    localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: sid }));
    history.replaceState(history.state, '', location.pathname + location.search);
  } catch {
    // Browser storage may be disabled. Leave DSH's default navigation intact.
  }
}

export function apply(ctx) {
  const tag = '<script id="meownotebook-session">(' + selectSession.toString() + ')()</script>';
  ctx.effect(() => ctx.webServer.tapIndex(html => html.includes('id="meownotebook-session"')
    ? html : html.replace('</head>', tag + '</head>')));
}
