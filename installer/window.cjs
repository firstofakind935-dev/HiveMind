// The desktop window. The engine (dist/cli.js) runs hidden behind it with its own Node.js, and they talk
// in JSON lines over stdin and stdout. When this program ends, the engine's stdin closes and it quits too.
// Started by installer/shell/boot.cjs. It travels with the engine, so updates cover it too.
const { app, BrowserWindow, Menu, dialog, screen, shell, session } = require('electron');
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
  win.on('close', (e) => {
    // The page puts a dot in the title while the user's AI works.
    if (quitting || !win.getTitle().startsWith('●')) return;
    const answer = dialog.showMessageBoxSync(win, { type: 'question', message: 'Your AI is still working', detail: 'If you quit now, it stops. Files it already changed are kept.', buttons: ['Keep working', 'Stop and quit'], defaultId: 0, cancelId: 0, noLink: true });
    if (answer === 0) e.preventDefault();
  });
  win.on('closed', () => { win = null; });
  void win.loadURL(url);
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
