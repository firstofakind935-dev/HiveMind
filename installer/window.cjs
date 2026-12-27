// The desktop window. The engine (dist/cli.js) runs hidden behind it with its own Node.js, and they talk
// in JSON lines over stdin and stdout. When this program ends, the engine's stdin closes and it quits too.
// Started by installer/shell/boot.cjs. It travels with the engine, so updates cover it too.
const { app, BrowserWindow, Menu, WebContentsView, dialog, screen, shell, session } = require('electron');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { homedir } = require('node:os');
const { join, resolve } = require('node:path');
const handOver = require('./queen.cjs');

let boot;
let win = null;
let engine = null;
let origin = '';
let quitting = false;

module.exports = (from) => {
  boot = from;
  app.setAppUserModelId('HiveMind');
  app.on('second-instance', show);
  app.on('activate', show);
  app.on('window-all-closed', quit);
  app.on('before-quit', (e) => { if (engine) { e.preventDefault(); quit(); } });
  app.whenReady().then(async () => { if (await handOver(resolve(process.env.HIVEMIND_HOME ?? join(homedir(), '.hivemind')))) { boot.works(); app.quit(); } else start(); }).catch(fail);
};

function show() { if (!win) return; if (win.isMinimized()) win.restore(); win.show(); win.focus(); }

function start() {
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
  // The page only ever needs to copy an invite.
  const allowed = (what) => what === 'clipboard-sanitized-write';
  session.defaultSession.setPermissionRequestHandler((_c, what, answer) => answer(allowed(what)));
  session.defaultSession.setPermissionCheckHandler((_c, what) => allowed(what));

  let said = '';
  engine = spawn(boot.node, [join(__dirname, 'dist', 'cli.js'), 'start', '--shell'], {
    env: { ...process.env, HIVEMIND_BASE: String(boot.base), HIVEMIND_APP: JSON.stringify(app.isPackaged ? [process.execPath] : [process.execPath, app.getAppPath()]) }, cwd: app.getPath('home'), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  engine.stdin.on('error', () => {});
  engine.stderr.on('data', (d) => { said = (said + d).slice(-2000); });
  engine.on('error', fail);
  engine.on('exit', (code) => {
    engine = null;
    if (quitting || code === 0 && origin && !elsewhere) { quitting = true; app.quit(); } else if (!elsewhere) fail(new Error(said.trim() || `The engine stopped (code ${code}).`));
  });
  let elsewhere = false;
  createInterface({ input: engine.stdout }).on('line', (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.type === 'url') { elsewhere = !m.mine; boot.works(); open(m.url); }
    else if (m.type === 'restart') { app.relaunch(); quit(); }
    else if (m.type === 'pick') void pick(m.id);
    else if (m.type === 'browse') browse(m);
  });
}

async function pick(id) {
  const r = await dialog.showOpenDialog(win, { title: 'Choose a project folder', buttonLabel: 'Use this folder', properties: ['openDirectory', 'createDirectory'] }).catch(() => ({ canceled: true, filePaths: [] }));
  tell({ type: 'picked', id, path: r.canceled ? null : r.filePaths[0] ?? null });
}

const tell = (o) => { if (engine?.stdin.writable) engine.stdin.write(JSON.stringify(o) + '\n'); };

function open(url) {
  origin = new URL(url).origin;
  const room = screen.getPrimaryDisplay().workAreaSize;
  win = new BrowserWindow({
    width: Math.min(1280, room.width), height: Math.min(820, room.height), minWidth: 420, minHeight: 520, show: false, title: 'HiveMind', backgroundColor: '#e4e2ef',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false },
  });
  win.once('ready-to-show', () => win.show());
  // Only HiveMind's own page may show in this window. Web links go to the normal browser.
  win.webContents.setWindowOpenHandler(({ url: to }) => { if (/^https:\/\//.test(to)) void shell.openExternal(to); return { action: 'deny' }; });
  const stay = (e, to) => { if (new URL(to).origin !== origin) e.preventDefault(); };
  win.webContents.on('will-navigate', stay);
  win.webContents.on('will-redirect', stay);
  // A fresh page of ours knows nothing of the browser on top of it.
  win.webContents.on('did-navigate', () => browse({ place: null }));
  win.on('close', (e) => {
    // The page puts a dot in the title while the user's AI works.
    if (quitting || !win.getTitle().startsWith('●')) return;
    const answer = dialog.showMessageBoxSync(win, { type: 'question', message: 'Your AI is still working', detail: 'If you quit now, it stops. Files it already changed are kept.', buttons: ['Keep working', 'Stop and quit'], defaultId: 0, cancelId: 0, noLink: true });
    if (answer === 0) e.preventDefault();
  });
  win.on('closed', () => { win = null; });
  void win.loadURL(url);
}

// The user's browser: websites in a view of their own on top of our page, with their own storage.
// They get no way to our page, the engine or the files on this PC.
let web = null;
let place = null;
let focus = false;
let problem = '';
const isWeb = (url) => { try { return /^https?:$/.test(new URL(url).protocol); } catch { return false; } };

function browse(m) {
  if (!win) return;
  if (m.place !== undefined) place = m.place;
  if (m.url === '') { web?.webContents.close(); return; }
  if (isWeb(m.url)) {
    web ??= openWeb();
    // did-fail-load tells about trouble.
    web.webContents.loadURL(m.url).catch(() => {});
    focus = true;
  }
  if (!web) return;
  const page = web.webContents, past = page.navigationHistory;
  if (m.go === 'back') past.goBack(); else if (m.go === 'forward') past.goForward(); else if (m.go === 'reload') page.reload(); else if (m.go === 'stop') page.stop();
  if (place) {
    const zoom = win.webContents.getZoomFactor(), n = (v) => Math.round(v * zoom) || 0;
    web.setBounds({ x: n(place.x), y: n(place.y), width: n(place.width), height: n(place.height) });
  }
  web.setVisible(!!place);
  if (place && focus) { focus = false; page.focus(); }
}

function openWeb() {
  const own = session.fromPartition('persist:browser');
  // Some sites refuse a browser with an unknown name.
  own.setUserAgent(app.userAgentFallback.replace(/ (HiveMind|Electron)\/\S+/gi, ''));
  // Camera, place, other programs and the like: always no.
  own.setPermissionRequestHandler((_c, what, answer) => answer(what === 'clipboard-sanitized-write'));
  own.setPermissionCheckHandler((_c, what) => what === 'clipboard-sanitized-write');
  const view = new WebContentsView({ webPreferences: { session: own, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, safeDialogs: true } });
  const page = view.webContents;
  view.setBackgroundColor('#ffffff');
  view.setVisible(false);
  win.contentView.addChildView(view);
  let last = '';
  const say = () => {
    const now = web !== view ? { url: '', title: '', loading: false, back: false, forward: false, problem: '' }
      : { url: page.getURL(), title: page.getTitle(), loading: page.isLoadingMainFrame(), back: page.navigationHistory.canGoBack(), forward: page.navigationHistory.canGoForward(), problem };
    if (JSON.stringify(now) !== last) { last = JSON.stringify(now); tell({ type: 'browser', now }); }
  };
  problem = '';
  // shortcut: a site's pop-up opens in the same view, so "log in with ..." pop-ups that report back don't work. Give them a window when people need that.
  page.setWindowOpenHandler(({ url }) => { if (isWeb(url)) page.loadURL(url).catch(() => {}); return { action: 'deny' }; });
  const stay = (e, to) => { if (!isWeb(to)) e.preventDefault(); };
  page.on('will-navigate', stay);
  page.on('will-redirect', stay);
  page.on('will-prevent-unload', (e) => e.preventDefault());
  page.on('did-start-navigation', (e) => { if (e.isMainFrame && !e.isSameDocument) problem = ''; say(); });
  page.on('did-fail-load', (_e, code, text, _url, main) => { if (main && code !== -3) problem = text || `Error ${code}`; say(); });
  page.on('render-process-gone', () => { problem = 'The page crashed'; say(); });
  for (const what of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page', 'page-title-updated']) page.on(what, say);
  page.once('destroyed', () => { if (web !== view) return; web = null; win?.contentView.removeChildView(view); say(); });
  return view;
}

/** Lets the engine save and stop the AI first. */
function quit() {
  if (quitting) return;
  quitting = true;
  win?.hide();
  if (!engine) { app.quit(); return; }
  tell({ type: 'quit' });
  const child = engine;
  setTimeout(() => child.kill(), 15_000).unref();
}

function fail(e) {
  if (quitting) return;
  quitting = true;
  // A new version that can't start gives way to the one before.
  if (!origin && boot.giveUp()) { if (engine) { engine.kill(); engine = null; } app.relaunch(); app.quit(); return; }
  dialog.showErrorBox('HiveMind could not go on', e instanceof Error ? e.message : String(e));
  if (engine) { engine.kill(); engine = null; }
  app.quit();
}
