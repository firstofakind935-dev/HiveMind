import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { fake } from '../src/adapters/fake.js';
import { checkFolder, isTailscale, readInvite, Setup } from '../src/setup.js';
import { lanAddresses } from '../src/session.js';
import type { SetupPlan } from '../src/shared/types.js';
import { UiServer } from '../src/ui-server.js';
import { has, put, sh, until, world } from './helpers.js';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) await c(); });

const solo: SetupPlan = { mode: 'solo', name: 'Ana' };
function start(home: string) {
  const picked: (string | null)[] = [];
  const setup = new Setup({ adapters: [fake], home, pick: async () => picked.shift() ?? null });
  cleanup.push(() => setup.close());
  return { setup, choose: (folder: string | null, plan = solo) => { picked.push(folder); return setup.calls.chooseFolder(plan); } };
}
const synced = (s: Setup) => until(() => s.app?.state().sync.status === 'idle' && s.app.state().sync.lastSync !== null, 'sync');

describe('start page', () => {
  it('turns a plain folder into a running project, and opens it again later', async () => {
    const w = world(); const home = w.dir('home'); put(w.root, 'My Shop/index.html', '<h1>Hi</h1>'); put(w.root, 'My Shop/.env', 'SECRET=1');
    const a = start(home);
    await a.choose(w.dir('My Shop'));
    await synced(a.setup);
    expect(a.setup.state().open).toBe(true);
    expect(a.setup.app!.state().live).toMatchObject({ mode: 'host', joinCode: null });
    const store = sh(w.dir('My Shop'), 'remote', 'get-url', 'origin');
    expect(store.replace(/\\/g, '/')).toContain('/home/history/my-shop-');
    expect(sh(store, 'ls-tree', '-r', '--name-only', 'main').split('\n')).toEqual(expect.arrayContaining(['index.html', 'INSTRUCTIONS.md']));
    expect(sh(store, 'ls-tree', '-r', '--name-only', 'main')).not.toContain('.env');
    await a.setup.app!.calls.prompt({ text: 'write new.txt x' });
    await expect(a.setup.calls.leave({})).rejects.toThrow(/still working/);
    await until(() => !a.setup.app!.state().aiRunning && has(w.dir('My Shop'), 'new.txt'), 'run');
    await until(() => sh(store, 'ls-tree', '-r', '--name-only', 'main').includes('new.txt'), 'push');
    await a.setup.calls.leave({});
    expect(a.setup.state()).toMatchObject({ open: false, busy: null });

    const b = start(home);
    expect(b.setup.state()).toMatchObject({ name: 'Ana', projects: [{ name: 'My Shop', missing: false }] });
    await b.setup.calls.openProject({ folder: b.setup.state().projects[0]!.folder });
    await synced(b.setup);
    expect(sh(w.dir('My Shop'), 'remote', 'get-url', 'origin')).toBe(store);
    await expect(start(home).choose(w.dir('My Shop'))).rejects.toThrow(/already open/);
  });

  it('asks before it uses a repo the folder already has', async () => {
    const w = world(); mkdirSync(w.dir('p')); put(w.dir('p'), 'a.txt', 'a');
    sh(w.dir('p'), 'init', '-q', '-b', 'main'); sh(w.dir('p'), 'add', '.'); sh(w.dir('p'), 'commit', '-qm', 'one'); sh(w.dir('p'), 'remote', 'add', 'origin', 'https://example.invalid/x.git');
    const a = start(w.dir('home'));
    await a.choose(w.dir('p'));
    expect(a.setup.state().ask!.lines[0]).toContain('example.invalid'); expect(a.setup.state().open).toBe(false);
    expect(has(w.dir('p'), 'INSTRUCTIONS.md')).toBe(false);
    await a.setup.calls.answer({ yes: false });
    expect(a.setup.state()).toMatchObject({ ask: null, open: false });
  });

  it('keeps the history of a Git folder without a remote', async () => {
    const w = world(); mkdirSync(w.dir('p')); put(w.dir('p'), 'a.txt', 'a');
    sh(w.dir('p'), 'init', '-q', '-b', 'master'); sh(w.dir('p'), 'add', '.'); sh(w.dir('p'), 'commit', '-qm', 'my old commit');
    const a = start(w.dir('home')); await a.choose(w.dir('p')); await synced(a.setup);
    expect(sh(w.dir('p'), 'log', '--format=%s', 'origin/master')).toContain('my old commit');
  });

  it.skipIf(!lanAddresses().length)('moves a project from this PC to a shared repo, and a friend joins with the invite', async () => {
    const w = world(); mkdirSync(w.dir('p')); put(w.dir('p'), 'a.txt', 'a');
    const a = start(w.dir('home')); await a.choose(w.dir('p')); await synced(a.setup); await a.setup.calls.leave({});
    await a.choose(w.dir('p'), { mode: 'share', name: 'Ana', repo: w.bare, bind: lanAddresses()[0] }); await synced(a.setup);
    expect(sh(w.bare, 'ls-tree', '-r', '--name-only', 'main')).toContain('a.txt');
    const { live } = a.setup.app!.state();
    expect(live.repo).toBe(w.bare);
    const invite = `hivemind join ${live.address} --code ${live.joinCode} --repo ${live.repo} --folder <new folder> --name <name>`;
    const b = start(w.dir('home2')); mkdirSync(w.dir('full')); put(w.dir('full'), 'x', 'x'); mkdirSync(w.dir('ben'));
    await expect(b.choose(w.dir('full'), { mode: 'join', name: 'Ben', invite })).rejects.toThrow(/empty folder/);
    await b.choose(w.dir('ben'), { mode: 'join', name: 'Ben', invite });
    await until(() => has(w.dir('ben'), 'a.txt') && !!b.setup.app?.state().live.connected, 'join');
    // A second repo that already has files is refused.
    const other = world(); put(other.root, 's/z', 'z'); sh(other.dir('s'), 'init', '-q', '-b', 'main'); sh(other.dir('s'), 'add', '.'); sh(other.dir('s'), 'commit', '-qm', 'z'); sh(other.dir('s'), 'push', '-q', other.bare, 'main');
    const c = start(w.dir('home3')); mkdirSync(w.dir('q')); await c.choose(w.dir('q')); await synced(c.setup); await c.setup.calls.leave({});
    await expect(c.choose(w.dir('q'), { mode: 'share', name: 'C', repo: other.bare })).rejects.toThrow(/already has files/);
  });

  it('refuses folders that are too big or wrong, and warns about cloud folders', () => {
    const w = world(); const home = w.dir('u');
    for (const d of ['Desktop/shop', 'Downloads', 'OneDrive/Desktop/shop', 'code/shop', 'code/downloads']) mkdirSync(join(home, d), { recursive: true });
    for (const d of ['', 'Desktop', 'Downloads', 'OneDrive', 'OneDrive/Desktop']) expect(() => checkFolder(join(home, d), home), d).toThrow(/too big|whole/);
    expect(() => checkFolder(w.root, home)).toThrow(/too big/);
    expect(() => checkFolder(homedir())).toThrow(/too big/);
    expect(() => checkFolder(w.bare, home)).toThrow(/only holds Git history/);
    expect(() => checkFolder(w.dir('nope'), home)).toThrow(/does not exist/);
    for (const d of ['Desktop/shop', 'code/shop', 'code/downloads']) expect(checkFolder(join(home, d), home), d).toEqual([]);
    expect(checkFolder(join(home, 'OneDrive/Desktop/shop'), home)[0]).toContain('OneDrive');
  });

  it('reads invites and rejects broken ones', () => {
    // Codes from older versions may start with a dash.
    expect(readInvite('hivemind join 10.0.0.1:4747 --code -abc --repo https://github.com/a/b.git').code).toBe('-abc');
    expect(() => readInvite('hivemind join 10.0.0.1:4747 --code --repo https://github.com/a/b.git')).toThrow();
    expect(readInvite(' hivemind join 100.64.0.5:4747 --code abc --repo "C:/my repo.git" --folder <new folder> --name <name>\n')).toEqual({ address: '100.64.0.5:4747', code: 'abc', repo: 'C:/my repo.git' });
    for (const bad of ['', 'hello', 'hivemind join --code a --repo b', 'hivemind join x:1 --code a --repo <repo>', 'hivemind join x:1 --code a --repo --upload-pack=calc', 'hivemind join x:1 --code a --repo ext::sh']) expect(() => readInvite(bad), bad).toThrow();
    expect([isTailscale('100.64.0.1'), isTailscale('100.127.1.1'), isTailscale('100.128.0.1'), isTailscale('192.168.1.2')]).toEqual([true, true, false, false]);
  });

  it('works through the page, survives a closed folder window, and needs the token', async () => {
    const w = world(); const a = start(w.dir('home')); mkdirSync(w.dir('p'));
    const ui = new UiServer(a.setup, join(process.cwd(), 'dist', 'ui')); const url = await ui.listen(0); cleanup.push(() => ui.close());
    const dial = async (token: string) => {
      const s = new WebSocket(`ws://127.0.0.1:${ui.port}/ui`, { origin: `http://127.0.0.1:${ui.port}` }); const got: Record<string, any>[] = []; let code = 0;
      s.on('message', (d) => got.push(JSON.parse(d.toString()))); s.on('close', (c) => { code = c; }); s.on('open', () => s.send(JSON.stringify({ type: 'token', token })));
      return { got, code: () => code, call: async (id: number, name: string, args: object) => { s.send(JSON.stringify({ type: 'call', id, name, args })); await until(() => got.some((g) => g.type === 'reply' && g.id === id), name); return got.find((g) => g.type === 'reply' && g.id === id)!; } };
    };
    const bad = await dial('wrong'); await until(() => bad.code() === 4003, 'refusal'); expect(bad.got).toEqual([]);
    const page = await dial(url.split('#')[1]!); await until(() => page.got.length > 0, 'start');
    expect(page.got[0]).toMatchObject({ type: 'setup', setup: { open: false } });
    expect((await page.call(1, 'prompt', { text: 'x' })).error).toMatch(/Unknown/);
    expect((await page.call(2, 'chooseFolder', solo)).error).toBeUndefined(); expect(a.setup.state().open).toBe(false);
    expect((await page.call(3, 'typeFolder', { ...solo, path: 'relative' })).error).toMatch(/whole path/);
    expect((await page.call(4, 'typeFolder', { ...solo, name: ' ', path: w.dir('p') })).error).toMatch(/name/);
    expect((await page.call(5, 'typeFolder', { ...solo, path: w.dir('p') })).error).toBeUndefined();
    await until(() => page.got.some((g) => g.type === 'state' && g.state.project), 'project');
    expect(page.got.filter((g) => g.type === 'setup').at(-1)!.setup.open).toBe(true);
    await synced(a.setup); await page.call(6, 'leave', {});
    await until(() => page.got.filter((g) => g.type === 'setup').at(-1)!.setup.open === false, 'back');
  });
});
