#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { adapters } from './adapters/index.js';
import { hivemindHome } from './keys.js';
import { DEFAULT_PORT } from './live.js';
import { Queen } from './queen.js';
import { openSession } from './session.js';
import { Setup } from './setup.js';
import type { BrowserState } from './shared/types.js';
import { Updater } from './update.js';
import { UiServer } from './ui-server.js';
import { errorText } from './util.js';

const HELP = `HiveMind: several people, one project, each with their own AI.

  hivemind                Opens a page where you pick a folder. It does the rest.

  hivemind host --folder <path> --repo <private-git-url> --name <name>
  hivemind join <server-address> --code <code> --repo <private-git-url> --folder <path> --name <name>
  hivemind open --folder <path>

Host options
  --bind <ip>     Let others connect through this address (LAN or Tailscale). Default 127.0.0.1
  --port <n>      Live server port. Default ${DEFAULT_PORT}
  --new-code      Make a new join code. The old one stops working

All commands
  --ui-port <n>   Port for the page on this PC. Default 4750
  --no-browser    Don't open the page by itself
`;

async function main(): Promise<void> {
  const { values: v, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      folder: { type: 'string' }, repo: { type: 'string' }, name: { type: 'string' }, code: { type: 'string' }, bind: { type: 'string' },
      port: { type: 'string' }, 'ui-port': { type: 'string' }, 'new-code': { type: 'boolean' }, 'no-browser': { type: 'boolean' }, shell: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
  });
  const [command = 'start', address, ...extra] = positionals;
  if (v.help) { console.log(HELP); return; }
  if (command !== 'start' && command !== 'host' && command !== 'join' && command !== 'open') throw new Error(`Unknown command "${command}". Run "hivemind --help".`);
  if (extra.length || (command !== 'join' && address)) throw new Error('Too many words. Put quotes around paths and names with spaces.');
  const need = (key: 'folder' | 'repo' | 'name' | 'code'): string => { const x = v[key]; if (!x) throw new Error(`--${key} is needed. Run "hivemind --help".`); return x; };
  const uiPort = portNumber(v['ui-port'], 4750);

  if (command === 'start') { await startPage(uiPort, !v['no-browser'], v.shell === true); return; }

  const folder = need('folder');
  if (command === 'join' && !address) throw new Error('The server address is missing. Run "hivemind --help".');
  const session = await openSession(command === 'host' ? { as: 'host', folder, repo: need('repo'), name: need('name'), bind: v.bind, port: portNumber(v.port, DEFAULT_PORT), newCode: v['new-code'] }
    : command === 'join' ? { as: 'join', folder, repo: need('repo'), name: need('name'), code: need('code'), address: address! }
    : { as: 'open', folder, name: v.name }, adapters());
  for (const n of session.notes) console.log(n);
  const ui = new UiServer(session.app);
  quitWith(() => session.close(), ui);
  const url = await ui.listen(uiPort);
  console.log(`Your page (keep this link private):\n  ${url}\n\nPress Ctrl+C to quit.`);
  const starting = session.app.start();
  if (!v['no-browser']) openPage(url);
  await starting;
}

function quitWith(close: () => Promise<void>, ui: UiServer): () => void {
  let closing = false;
  const quit = (): void => {
    if (closing) process.exit(1);
    closing = true;
    console.log('\nClosing…');
    void (async () => { await close(); await ui.close(); process.exit(0); })();
  };
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(s, quit);
  return quit;
}

/** The start page. A second start shows the page that is already open. */
async function startPage(uiPort: number, browser: boolean, inShell: boolean): Promise<void> {
  widenPath();
  const shell = inShell ? new Shell() : null;
  const file = join(hivemindHome(), 'running.json');
  let last: { url?: unknown } = {};
  try { last = JSON.parse(readFileSync(file, 'utf8')) as typeof last; } catch { /* not running */ }
  if (typeof last.url === 'string' && /^http:\/\/127\.0\.0\.1:\d+\/#[\w-]+$/.test(last.url)) {
    const alive = await fetch(last.url.split('#')[0]!, { signal: AbortSignal.timeout(1500) }).then(async (r) => r.ok && (await r.text()).includes('<title>HiveMind')).catch(() => false);
    if (alive && shell) { shell.say({ type: 'url', url: last.url, mine: false }); process.exit(0); }
    if (alive) { console.log('HiveMind is already running.'); if (browser) openPage(last.url); return; }
  }
  let quit = (): void => undefined;
  const updater = shell ? new Updater({ home: hivemindHome(), version: ownVersion(), base: Number(process.env.HIVEMIND_BASE) || 0, repo: process.env.HIVEMIND_UPDATE_REPO }) : undefined;
  const queen = shell ? new Queen(hivemindHome(), JSON.parse(process.env.HIVEMIND_APP ?? '[]') as string[]) : undefined;
  const setup = new Setup({ updater, queen, restart: () => shell?.say({ type: 'restart' }), adapters: adapters(), quit: () => quit(), ...(shell ? { pick: (signal: AbortSignal) => shell.pick(signal), browse: (what) => shell.say({ type: 'browse', ...what }) } : {}) });
  const ui = new UiServer(setup);
  quit = quitWith(async () => { rmSync(file, { force: true }); await setup.close(); }, ui);
  const url = await ui.listen(uiPort);
  mkdirSync(hivemindHome(), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({ url }), { mode: 0o600 });
  if (shell) {
    shell.onBrowser = (now) => setup.browsed(now);
    shell.onQuit(() => quit());
    shell.say({ type: 'url', url, mine: true });
    void updater!.check(true);
    setInterval(() => void updater!.check(true), 6 * 3600_000).unref();
    return;
  }
  console.log(`HiveMind is running. Close this window to quit.\n\nYour page (keep this link private):\n  ${url}`);
  if (browser) openPage(url);
}

/** The desktop window that started us (installer/window.cjs). JSON lines over stdin and stdout. */
class Shell {
  private next = 1;
  private readonly picks = new Map<unknown, (path: string | null) => void>();
  private stop: (() => void) | null = null;
  private gone = false;
  onBrowser: (now: BrowserState) => void = () => undefined;
  constructor() {
    const lines = createInterface({ input: process.stdin });
    lines.on('line', (line) => {
      let m: { type?: unknown; id?: unknown; path?: unknown; now?: unknown };
      try { m = JSON.parse(line) as typeof m; } catch { return; }
      if (m?.type === 'quit') this.end();
      else if (m?.type === 'browser') this.onBrowser(m.now as BrowserState);
      else if (m?.type === 'picked') { this.picks.get(m.id)?.(typeof m.path === 'string' ? m.path : null); this.picks.delete(m.id); }
    });
    // The window is gone, however that happened. Never stay behind it.
    lines.on('close', () => this.end());
    process.stdout.on('error', () => this.end());
  }
  private end(): void { if (this.gone) return; this.gone = true; if (this.stop) this.stop(); else process.exit(0); }
  onQuit(stop: () => void): void { this.stop = stop; if (this.gone) stop(); }
  say(o: object): void { process.stdout.write(JSON.stringify(o) + '\n'); }
  pick(signal: AbortSignal): Promise<string | null> {
    return new Promise((resolve) => {
      const id = this.next++;
      this.picks.set(id, resolve);
      signal.addEventListener('abort', () => { this.picks.delete(id); resolve(null); }, { once: true });
      this.say({ type: 'pick', id });
    });
  }
}

const ownVersion = (): string => (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

/** Programs installed a moment ago may be missing from the PATH a shortcut starts with. */
function widenPath(): void {
  if (process.platform !== 'win32') return;
  const { ProgramFiles = 'C:\\Program Files', LOCALAPPDATA = '', APPDATA = '', USERPROFILE = '' } = process.env;
  const extra = [join(ProgramFiles, 'Git', 'cmd'), join(LOCALAPPDATA, 'Programs', 'Git', 'cmd'), join(USERPROFILE, '.local', 'bin'), join(APPDATA, 'npm')];
  const key = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'Path';
  process.env[key] = [process.env[key], ...extra].filter(Boolean).join(delimiter);
}

function portNumber(text: string | undefined, fallback: number): number {
  if (text === undefined) return fallback;
  const n = Number(text);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`"${text}" is not a port number.`);
  return n;
}

function openPage(url: string): void {
  const [file, args] = process.platform === 'win32' ? [join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['/usr/bin/open', [url]] : ['xdg-open', [url]];
  const child = spawn(file as string, args as string[], { stdio: 'ignore', detached: true });
  child.on('error', () => { /* the link is printed above */ });
  child.unref();
}

main().catch((e: unknown) => { console.error(`HiveMind: ${errorText(e)}`); process.exit(1); });
