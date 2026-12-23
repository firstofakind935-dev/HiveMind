#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { adapters } from './adapters/index.js';
import { HiveApp, type AppOptions } from './app.js';
import { Hub, newJoinCode } from './hub.js';
import { DEFAULT_PORT, LiveClient, liveUrl } from './live.js';
import { SyncEngine } from './sync.js';
import { UiServer } from './ui-server.js';
import { errorText, newId } from './util.js';

const HELP = `HiveMind: several people, one project, each with their own AI.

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
      port: { type: 'string' }, 'ui-port': { type: 'string' }, 'new-code': { type: 'boolean' }, 'no-browser': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, address, ...extra] = positionals;
  if (v.help || !command) { console.log(HELP); return; }
  if (command !== 'host' && command !== 'join' && command !== 'open') throw new Error(`Unknown command "${command}". Run "hivemind --help".`);
  if (extra.length || (command !== 'join' && address)) throw new Error('Too many words. Put quotes around paths and names with spaces.');
  const need = (key: 'folder' | 'repo' | 'name' | 'code'): string => { const x = v[key]; if (!x) throw new Error(`--${key} is needed. Run "hivemind --help".`); return x; };
  const folder = need('folder');

  let live: AppOptions['live'];
  let hub: Hub | null = null;
  let engine: SyncEngine;

  if (command === 'host') {
    engine = await SyncEngine.open({ folder, repo: need('repo'), name: need('name'), role: 'host' });
    const code = (!v['new-code'] && engine.store.data.hostCode) || newJoinCode();
    engine.store.update({ hostCode: code, joined: null });
    const bind = v.bind ?? '127.0.0.1';
    hub = new Hub(code, join(engine.store.dir, 'chat.jsonl'));
    const port = await hub.listen(portNumber(v.port, DEFAULT_PORT), bind).catch((e: NodeJS.ErrnoException) => {
      throw new Error(e.code === 'EADDRINUSE' ? 'That port is in use. Pick another with --port.' : e.code === 'EADDRNOTAVAIL' ? `This PC doesn't have the address ${bind}.` : errorText(e));
    });
    const any = bind === '0.0.0.0' || bind === '::';
    const wrap = (h: string): string => (h.includes(':') ? `[${h}]` : h);
    const shown = any ? lanAddresses().map((a) => `${wrap(a)}:${port}`) : [`${wrap(bind)}:${port}`];
    live = { mode: 'host', url: liveUrl(`${any ? '127.0.0.1' : wrap(bind)}:${port}`), address: shown[0] ?? `127.0.0.1:${port}`, code, joinCode: code };
    console.log(`\nLive server on ${shown.join(', ')}`);
    if (bind === '127.0.0.1' || bind === 'localhost') console.log('Only this PC can reach it. Add --bind <your LAN or Tailscale IP> so others can join.');
    else console.log('Keep it on your LAN or Tailscale. Do not open this port to the internet.');
    console.log(`\nOthers join with:\n  hivemind join ${shown[0]} --code ${code} --repo ${v.repo} --folder <new folder> --name <their name>\n`);
  } else if (command === 'join') {
    if (!address) throw new Error('The server address is missing. Run "hivemind --help".');
    const url = liveUrl(address);
    const code = need('code'); const name = need('name'); const repo = need('repo');
    const reached = await probe(url, code, name);
    if (reached === 'refused') throw new Error('The host refused that join code. Check it, or wait a minute after several tries.');
    if (reached === 'offline') console.log('The host is offline. Joining through the repo; the live console starts when they are back.');
    engine = await SyncEngine.open({ folder, repo, name, role: 'join' });
    engine.store.update({ joined: { address, code } });
    live = { mode: 'guest', url, address, code, joinCode: null };
  } else {
    engine = await SyncEngine.open({ folder, name: v.name ?? '', role: 'open' });
    const { joined, hostCode } = engine.store.data;
    if (joined) live = { mode: 'guest', url: liveUrl(joined.address), address: joined.address, code: joined.code, joinCode: null };
    else if (hostCode) console.log('Opened without the live server. Use "hivemind host" to start it.');
  }

  const app = new HiveApp({ engine, adapters: adapters(), live });
  const ui = new UiServer(app);
  let closing = false;
  const quit = (): void => {
    if (closing) process.exit(1);
    closing = true;
    console.log('\nClosing…');
    void (async () => { await app.close(); await ui.close(); await hub?.close(); process.exit(0); })();
  };
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(s, quit);
  const url = await ui.listen(portNumber(v['ui-port'], 4750));
  console.log(`Your page (keep this link private):\n  ${url}\n\nPress Ctrl+C to quit.`);
  const starting = app.start();
  if (!v['no-browser']) openPage(url);
  await starting;
}

function portNumber(text: string | undefined, fallback: number): number {
  if (text === undefined) return fallback;
  const n = Number(text);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`"${text}" is not a port number.`);
  return n;
}

function probe(url: string, code: string, name: string): Promise<'ok' | 'refused' | 'offline'> {
  return new Promise((resolve) => {
    const client = new LiveClient(url, code, { name, userId: newId(8) });
    const end = (r: 'ok' | 'refused' | 'offline'): void => { clearTimeout(timer); client.removeAllListeners(); client.close(); resolve(r); };
    const timer = setTimeout(() => end('offline'), 8000);
    client.on('change', () => end(client.connected ? 'ok' : client.refused ? 'refused' : 'offline'));
    client.start();
  });
}

const lanAddresses = (): string[] => Object.values(networkInterfaces()).flat().filter((n) => n && !n.internal && n.family === 'IPv4').map((n) => n!.address);

function openPage(url: string): void {
  const [file, args] = process.platform === 'win32' ? [join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['/usr/bin/open', [url]] : ['xdg-open', [url]];
  const child = spawn(file as string, args as string[], { stdio: 'ignore', detached: true });
  child.on('error', () => { /* the link is printed above */ });
  child.unref();
}

main().catch((e: unknown) => { console.error(`HiveMind: ${errorText(e)}`); process.exit(1); });
