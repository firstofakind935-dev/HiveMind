import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { Queen } from '../src/queen.js';
import { until, world } from './helpers.js';

const handOver = createRequire(import.meta.url)('../installer/queen.cjs') as (home: string, waitMs?: number) => Promise<boolean>;
const win = process.platform === 'win32';
const FILE = win ? 'HiveMind Queen Bee.exe' : 'hivemind-queen-bee';
const built = join(process.cwd(), 'app', 'target', 'debug', win ? 'hivemind.exe' : 'hivemind');
const VERSION = /^version = "(.+)"/m.exec(readFileSync('app/Cargo.toml', 'utf8'))![1]!;
const saved = { ...process.env };
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) await c(); process.env = { ...saved }; });

/** A pretend GitHub. */
async function shop(version: string, exe: Buffer) {
  const now = { version, exe, sha: createHash('sha256').update(exe).digest('hex') };
  const s = createServer((q, r) => {
    const at = `http://127.0.0.1:${(s.address() as { port: number }).port}`;
    if (q.url === '/feed') r.end(JSON.stringify({ version: now.version, files: { [`${process.platform}-${process.arch}`]: { url: `${at}/exe`, sha256: now.sha }, 'win32-x64': { url: `${at}/exe`, sha256: now.sha }, 'darwin-arm64': { url: `${at}/exe`, sha256: now.sha } } }));
    else r.end(now.exe);
  });
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok)); cleanup.push(() => { s.closeAllConnections(); s.close(); });
  return { now, feed: `http://127.0.0.1:${(s.address() as { port: number }).port}/feed` };
}
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
const place = (home: string, version: string, exe: Buffer | string) => { const d = join(home, 'queen', 'versions', version); mkdirSync(d, { recursive: true }); writeFileSync(join(d, FILE), exe); chmodSync(join(d, FILE), 0o755); };

describe('the switch to Queen Bee', () => {
  it('downloads it, checks it, and stays regular when the download is damaged', async () => {
    const w = world(); const home = w.dir('home'); const s = await shop('1.0.0', Buffer.from('program')); const file = join(home, 'queen', 'edition.json');
    const q = new Queen(home, ['/app'], s.feed); expect(q.state()).toEqual({ on: false, ready: true }); expect(new Queen(home, [], s.feed).state()!.ready).toBe(false);
    s.now.sha = 'ab'.repeat(32); await expect(q.choose()).rejects.toThrow(/broke/); expect(existsSync(file)).toBe(false); expect(existsSync(join(home, 'queen', 'versions', '1.0.0'))).toBe(false);
    s.now.version = '../../x'; await expect(q.choose()).rejects.toThrow(/damaged/);
    s.now.version = '1.0.0'; s.now.sha = createHash('sha256').update('program').digest('hex'); await q.choose();
    expect(read(file)).toEqual({ on: true, version: '1.0.0', previous: null, regular: ['/app'] }); expect(readFileSync(join(home, 'queen', 'versions', '1.0.0', FILE), 'utf8')).toBe('program');
    // Later, without internet, the one on this PC will do.
    await new Queen(home, ['/app'], 'http://127.0.0.1:9/feed').choose(); expect(read(file).version).toBe('1.0.0');
    await expect(new Queen(w.dir('other'), ['/app'], 'http://127.0.0.1:9/feed').choose()).rejects.toThrow(/could not be found/);
  });

  it('opens regular HiveMind when Queen Bee is missing, broken or silent, and says so once', async () => {
    const w = world(); const home = w.dir('home'); const file = join(home, 'queen', 'edition.json');
    expect(await handOver(home)).toBe(false);
    for (const make of [() => undefined, () => place(home, '1.0.0', 'not a program'), ...(win ? [] : [() => place(home, '1.0.0', '#!/bin/sh\nexit 1\n'), () => place(home, '1.0.0', '#!/bin/sh\nsleep 30\n')])]) {
      mkdirSync(join(home, 'queen'), { recursive: true }); writeFileSync(file, JSON.stringify({ on: true, version: '1.0.0', previous: null, regular: ['/app'] })); make();
      expect(await handOver(home, 700)).toBe(false); expect(read(file).on).toBe(false);
      const q = new Queen(home, ['/app'], ''); expect([q.failed(), q.failed()]).toEqual([true, false]);
      expect(await handOver(home)).toBe(false);
    }
  });

  it.skipIf(!existsSync(built))('opens Queen Bee, which updates itself, survives a bad update, and goes back', async () => {
    const w = world(); const home = w.dir('home'); const file = join(home, 'queen', 'edition.json'); const running = join(home, 'running.json'); const again = w.dir('again.txt');
    const s = await shop(VERSION, readFileSync(built));
    Object.assign(process.env, { HIVEMIND_HOME: home, HIVEMIND_QUEEN_FEED: s.feed, HIVEMIND_FAKE_AI: '1', ...(win ? {} : { PATH: `${w.dir('bin')}:${saved.PATH}` }) });
    // Where Linux would open a browser.
    mkdirSync(w.dir('bin')); writeFileSync(join(w.dir('bin'), 'xdg-open'), '#!/bin/sh\n', { mode: 0o755 });
    // In place of regular HiveMind, a program that only writes down that it was started.
    await new Queen(home, [process.execPath, '-e', `require('fs').appendFileSync(${JSON.stringify(again)}, 'x')`], s.feed).choose();
    const starts = () => (existsSync(again) ? readFileSync(again, 'utf8').length : 0);
    const page = async () => {
      const [at, token] = (read(running).url as string).split('#') as [string, string];
      const ws = new WebSocket(`${at.replace('http', 'ws')}ui`, { origin: at.slice(0, -1) }); const got: any[] = []; let id = 0; let gone = false;
      ws.on('message', (d) => got.push(JSON.parse(d.toString()))); ws.on('close', () => { gone = true; }); ws.on('error', () => undefined);
      await new Promise((ok) => ws.once('open', ok)); ws.send(JSON.stringify({ type: 'token', token })); await until(() => got.length > 0, 'page');
      return { setup: () => got.filter((g) => g.type === 'setup').at(-1).setup, gone: () => gone, call: async (name: string) => { const n = ++id; ws.send(JSON.stringify({ type: 'call', id: n, name, args: {} })); await until(() => gone || got.some((g) => g.type === 'reply' && g.id === n), name); expect(got.find((g) => g.type === 'reply' && g.id === n)?.error).toBeUndefined(); } };
    };
    const stop = async () => { if (existsSync(running)) await (await page()).call('quit'); }; cleanup.push(stop);

    expect(await handOver(home)).toBe(true);
    let p = await page(); expect(p.setup().queen).toEqual({ on: true, ready: true }); expect(p.setup().update.version).toBe(VERSION);
    // A second start shows the one that is open.
    expect(await handOver(home)).toBe(true); expect(p.gone()).toBe(false);

    // An update that can't start gives way to the version before.
    s.now.version = '99.0.1'; s.now.exe = Buffer.from('broken'); s.now.sha = createHash('sha256').update('broken').digest('hex');
    await p.call('checkUpdate'); await until(() => p.setup().update.status === 'new', 'update'); await p.call('installUpdate');
    await until(() => p.gone() && starts() === 1 && !existsSync(running), 'restart'); expect(read(file)).toMatchObject({ on: true, version: '99.0.1', previous: VERSION });
    expect(await handOver(home)).toBe(true); expect(read(file)).toMatchObject({ on: true, version: VERSION });

    p = await page(); await p.call('switchEdition'); await until(() => p.gone() && starts() === 2 && !existsSync(running), 'way back');
    expect(read(file).on).toBe(false); expect(await handOver(home)).toBe(false);
  });
});
