import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { fake } from '../src/adapters/fake.js';
import type { HiveApp } from '../src/app.js';
import { handOver, lock, newKey, newPair, takeOver, unlock } from '../src/lock.js';
import { readRelayInvite, Relay, serverAddress } from '../src/relay.js';
import { openSession, type Session } from '../src/session.js';
import { Setup } from '../src/setup.js';
import { newId } from '../src/util.js';
import { type Db, HiveServer, type Rows, sameHome } from '../server/server.ts';
import { get, has, put, sh, until, world } from './helpers.js';

const ADMIN = 'test-admin-code-0123456789';
let db: Db; let stop: () => Promise<void>;
// PGlite is Postgres in one process. With TEST_DATABASE_URL the same tests use a real one.
beforeAll(async () => {
  if (process.env.TEST_DATABASE_URL) {
    const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    db = { query: async (s, p) => (await pool.query(s, p)).rows as Rows, tx: async (w) => { const c = await pool.connect(); try { await c.query('BEGIN'); const r = await w(async (s, p) => (await c.query(s, p)).rows as Rows); await c.query('COMMIT'); return r; } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); } } };
    stop = () => pool.end();
  } else {
    const lite = new PGlite();
    db = { query: async (s, p) => (await lite.query(s, p)).rows as Rows, tx: (w) => lite.transaction((t) => w(async (s, p) => (await t.query(s, p)).rows as Rows)) as Promise<never> };
    stop = () => lite.close();
  }
}, 60_000);
afterAll(() => stop());
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) await c(); });

async function serve(root: string, port = 0, extra = {}) {
  const dir = join(root, 'volume');
  const s = new HiveServer({ db, dir, adminCode: ADMIN, ...extra });
  const at = await s.listen(port, '127.0.0.1');
  cleanup.push(() => s.close());
  return { s, dir, port: at, url: `http://127.0.0.1:${at}` };
}
const idle = (s: Session) => until(() => s.app.state().sync.status === 'idle' && s.app.state().sync.lastSync !== null && s.app.state().sync.unpushed === 0 && s.app.state().live.connected, 'sync');
async function run(s: Session) { cleanup.push(() => s.close()); void s.app.start(); return s; }
async function host(root: string, url: string) {
  put(root, 'a/shop.txt', 'one\ntwo\nthree\n');
  const relay = await Relay.create(url, ADMIN, newId(8), 'Ana', join(root, 'home-a'));
  const s = await run(await openSession({ as: 'relay', role: 'host', folder: join(root, 'a'), name: 'Ana', relay }, [fake]));
  await idle(s);
  return { s, relay };
}
async function guest(root: string, invite: string, name: string) {
  const relay = await Relay.join(readRelayInvite(invite), newId(8), name, join(root, `home-${name}`));
  const s = await run(await openSession({ as: 'relay', role: 'join', folder: join(root, name), name, relay }, [fake]));
  await idle(s).catch(async () => { throw new Error(JSON.stringify(s.app.state().sync)); });
  return { s, relay };
}
const packs = (group: string) => db.query('SELECT seq, archived FROM packs WHERE group_id = $1 ORDER BY seq', [group]);
const files = (dir: string, group: string) => (existsSync(join(dir, group)) ? readdirSync(join(dir, group)) : []);
const say = async (app: HiveApp, text: string) => { await app.calls.prompt({ text }); await until(() => !app.state().aiRunning, 'run'); };

describe('locks', () => {
  it('opens only with the right key, label and content', () => {
    const [k, other] = [newKey(), newKey()];
    const box = lock(k, 1, 'pack:1', Buffer.from('secret'));
    expect(unlock(k, 'pack:1', box).toString()).toBe('secret');
    expect(() => unlock(other, 'pack:1', box)).toThrow(/key does not fit/);
    expect(() => unlock(k, 'pack:2', box)).toThrow(/key does not fit/);
    for (const i of [2, 10, 25, box.length - 1]) { const bad = Buffer.from(box); bad[i]! ^= 1; expect(() => unlock(k, 'pack:1', bad)).toThrow(); }
  });
  it('hands a key to one person, and proves who sent it', () => {
    const [owner, ben, eve] = [newPair(), newPair(), newPair()]; const key = newKey();
    const box = handOver(owner, ben.pub, 2, 'k', key);
    expect(takeOver(ben, owner.pub, 'k', box).equals(key)).toBe(true);
    expect(() => takeOver(eve, owner.pub, 'k', box)).toThrow();
    expect(() => takeOver(ben, owner.pub, 'k', handOver(eve, ben.pub, 2, 'k', key))).toThrow();
  });
  it('takes only safe server addresses and whole invites', () => {
    expect(serverAddress('x.up.railway.app/')).toBe('https://x.up.railway.app');
    for (const bad of ['http://x.up.railway.app', 'https://u:p@x.com', 'ftp://x.com', 'nonsense', '']) expect(() => serverAddress(bad)).toThrow();
    expect(() => readRelayInvite('hive-key:abc')).toThrow(/not complete/);
  });
});

describe('HiveMind server', () => {
  it('carries changes both ways, reads nothing, and moves them to the database once everyone has them', async () => {
    const w = world(); const srv = await serve(w.root);
    const a = await host(w.root, srv.url);
    const b = await guest(w.root, (await a.s.app.calls.getInvite({})).invite, 'ben');
    expect(get(w.dir('ben'), 'shop.txt')).toBe('one\ntwo\nthree\n');
    await say(b.s.app, 'write from-ben.txt SUPERSECRET-LINE');
    await until(() => has(w.dir('a'), 'from-ben.txt'), 'ben\'s file', 20_000);
    put(w.root, 'a/from-ana.txt', 'hello'); await a.s.engine.sync();
    await until(() => has(w.dir('ben'), 'from-ana.txt'), 'ana\'s file');
    await until(async () => (await packs(a.relay.group)).every((p) => p.archived) && !files(srv.dir, a.relay.group).length, 'archive');
    const stored = Buffer.concat((await db.query('SELECT data FROM pack_chunks WHERE group_id = $1', [a.relay.group])).map((r) => Buffer.from(r.data)));
    expect(stored.length).toBeGreaterThan(500);
    for (const word of ['SUPERSECRET', 'from-ben', 'Ana']) expect(stored.includes(word)).toBe(false);
    // Someone new gets the whole history from the database.
    await guest(w.root, (await b.s.app.calls.getInvite({})).invite, 'cleo');
    expect(get(w.dir('cleo'), 'from-ben.txt')).toContain('SUPERSECRET-LINE');
    expect(sh(w.dir('cleo'), 'rev-parse', 'HEAD')).toBe(sh(w.dir('a'), 'rev-parse', 'HEAD'));
  });

  it('keeps changes on the volume while someone is away, also through a restart', async () => {
    const w = world(); const srv = await serve(w.root);
    const a = await host(w.root, srv.url);
    const b = await guest(w.root, (await a.s.app.calls.getInvite({})).invite, 'ben');
    await b.s.close();
    put(w.root, 'a/later.txt', 'x'); await a.s.engine.sync(); await idle(a.s);
    await srv.s.archive(a.relay.group);
    expect(files(srv.dir, a.relay.group)).toHaveLength(1);
    expect(a.s.app.state().group!.members.find((m) => m.name === 'ben')!.waiting).toBeGreaterThanOrEqual(0);
    await srv.s.close();
    await until(() => !a.s.app.state().live.connected, 'offline');
    put(w.root, 'a/offline.txt', 'y'); await a.s.engine.sync();
    expect(a.s.app.state().sync).toMatchObject({ status: 'offline', unpushed: 1 });
    const again = await serve(w.root, srv.port);
    const back = await run(await openSession({ as: 'open', folder: w.dir('ben'), home: w.dir('home-ben') }, [fake]));
    await until(() => has(w.dir('ben'), 'later.txt') && has(w.dir('ben'), 'offline.txt'), 'both files', 30_000);
    await idle(back);
    await until(() => !files(again.dir, a.relay.group).length, 'archive');
  }, 60_000);

  it('moves old changes to the database even if someone never comes back, and they still get them', async () => {
    const w = world(); const srv = await serve(w.root);
    const a = await host(w.root, srv.url);
    const b = await guest(w.root, (await a.s.app.calls.getInvite({})).invite, 'ben');
    await b.s.close();
    put(w.root, 'a/later.txt', 'x'); await a.s.engine.sync(); await idle(a.s);
    await db.query("UPDATE packs SET created = now() - interval '31 days' WHERE group_id = $1", [a.relay.group]);
    await srv.s.archive(a.relay.group);
    expect(files(srv.dir, a.relay.group)).toHaveLength(0);
    await run(await openSession({ as: 'open', folder: w.dir('ben'), home: w.dir('home-ben') }, [fake]));
    await until(() => has(w.dir('ben'), 'later.txt'), 'the change');
  });

  it('merges work made at the same time, and stops with both versions when the same line changed', async () => {
    const w = world(); const srv = await serve(w.root);
    const a = await host(w.root, srv.url);
    const b = await guest(w.root, (await a.s.app.calls.getInvite({})).invite, 'ben');
    put(w.root, 'a/a.txt', 'a'); put(w.root, 'ben/b.txt', 'b');
    await Promise.all([a.s.engine.sync(), b.s.engine.sync()]);
    await until(() => has(w.dir('a'), 'b.txt') && has(w.dir('ben'), 'a.txt'), 'merge');
    await idle(a.s); await idle(b.s);
    await Promise.all([a.s.engine.exclusive(async () => { put(w.root, 'a/shop.txt', 'one\nANA\nthree\n'); }), b.s.engine.exclusive(async () => { put(w.root, 'ben/shop.txt', 'one\nBEN\nthree\n'); })]);
    await Promise.all([a.s.engine.sync(), b.s.engine.sync()]);
    const loser = await (async () => { let x: Session | undefined; await until(() => { x = [a.s, b.s].find((s) => s.app.state().sync.status === 'conflict'); return !!x; }, 'conflict'); return x!; })();
    await until(() => loser.app.state().conflict !== null, 'conflict files');
    expect([loser.app.state().conflict![0]!.mine, loser.app.state().conflict![0]!.theirs].join()).toMatch(/ANA[\s\S]*BEN|BEN[\s\S]*ANA/);
  });

  it('gives everyone a new key when a person is removed', async () => {
    const w = world(); const srv = await serve(w.root);
    const a = await host(w.root, srv.url);
    const old = (await a.s.app.calls.getInvite({})).invite;
    const b = await guest(w.root, old, 'ben'); const c = await guest(w.root, old, 'cleo');
    await expect(b.s.app.calls.removeMember({ id: c.relay.member })).rejects.toThrow(/made the group/);
    await a.s.app.calls.removeMember({ id: b.relay.member });
    put(w.root, 'a/after.txt', 'new'); await a.s.engine.sync();
    await until(() => has(w.dir('cleo'), 'after.txt'), 'the change for cleo');
    await say(c.s.app, 'write cleo.txt hi'); await until(() => has(w.dir('a'), 'cleo.txt'), 'the change for ana');
    await until(() => b.s.app.state().sync.status === 'error', 'ben to be out');
    expect(b.s.app.state().sync.message).toMatch(/not in this group/);
    expect(has(w.dir('ben'), 'after.txt')).toBe(false); expect(has(w.dir('ben'), 'shop.txt')).toBe(true);
    await expect(Relay.join(readRelayInvite(old), newId(8), 'ben', w.dir('home-x'))).rejects.toThrow(/key does not work/);
    // The old key opens nothing that came after, even with the data in hand.
    const last = await db.query('SELECT data FROM pack_chunks WHERE group_id = $1 ORDER BY seq DESC, n LIMIT 1', [a.relay.group]);
    if (last.length) expect(() => b.relay.unlock('pack:99', Buffer.from(last[0]!.data))).toThrow();
    const d = await guest(w.root, (await c.s.app.calls.getInvite({})).invite, 'dan');
    expect(has(w.dir('dan'), 'after.txt') && has(w.dir('dan'), 'shop.txt')).toBe(true);
    expect(d.s.app.state().group!.members.map((m) => m.name)).toEqual(['Ana', 'cleo', 'dan']);
  }, 60_000);

  it('carries chat, live text and who is online, and keeps the chat', async () => {
    const w = world(); const srv = await serve(w.root);
    const a = await host(w.root, srv.url);
    const b = await guest(w.root, (await a.s.app.calls.getInvite({})).invite, 'ben');
    await until(() => a.s.app.state().users.length === 2 && b.s.app.state().users.length === 2, 'presence');
    await a.s.app.calls.chat({ text: 'hello PRIVATE' });
    await until(() => b.s.app.chat.length === 1 && a.s.app.chat.length === 1, 'chat');
    expect(b.s.app.chat[0]).toMatchObject({ user: 'Ana', userId: a.relay.member, text: 'hello PRIVATE' });
    await say(a.s.app, 'say something');
    await until(() => b.s.app.console.some((e) => e.kind === 'prompt' && e.user === 'Ana'), 'live text');
    expect(JSON.stringify(await db.query('SELECT data FROM chat WHERE group_id = $1', [a.relay.group]))).not.toContain('PRIVATE');
    const c = await guest(w.root, (await a.s.app.calls.getInvite({})).invite, 'cleo');
    await until(() => c.s.app.chat[0]?.text === 'hello PRIVATE' && c.s.app.console.length > 0, 'history');
    expect(c.s.app.state().aiRunning).toBe(false);
  });

  it('turns away strangers', async () => {
    const w = world(); const srv = await serve(w.root);
    const a = await host(w.root, srv.url);
    await expect(Relay.create(srv.url, 'wrong-code-wrong-code', newId(8), 'Eve', w.dir('e'))).rejects.toThrow(/admin code is missing or wrong/);
    const at = `${srv.url}/v1/groups/${a.relay.group}`;
    const status = async (path: string, init: RequestInit = {}) => (await fetch(at + path, init)).status;
    expect(await status('')).toBe(401); expect(await status('/packs?after=0')).toBe(401);
    expect(await status('', { headers: { authorization: `Bearer ${a.relay.member}.${'A'.repeat(43)}` } })).toBe(401);
    expect(await status('', { headers: { authorization: a.relay.auth, origin: 'https://evil.example' } })).toBe(403);
    expect(await status('/packs?after=-1', { headers: { authorization: a.relay.auth } })).toBe(400);
    const wrong = { ...readRelayInvite((await a.s.app.calls.getInvite({})).invite), key: newKey().toString('base64url') };
    await expect(Relay.join(wrong, newId(8), 'Eve', w.dir('e'))).rejects.toThrow(/key does not work/);
    const other = await Relay.create(srv.url, ADMIN, newId(8), 'Eve', w.dir('e'));
    expect(await status('/packs?after=0', { headers: { authorization: other.auth } })).toBe(401);
  });

  it('refuses changes that are too big, and one that skips the line', async () => {
    const w = world(); const srv = await serve(w.root, 0, { maxPackBytes: 200_000 });
    const a = await host(w.root, srv.url);
    const send = async (after: number, body: BodyInit) => { const r = await fetch(`${srv.url}/v1/groups/${a.relay.group}/packs?after=${after}&epoch=1`, { method: 'POST', headers: { authorization: a.relay.auth }, body }); return `${r.status} ${((await r.json()) as { error?: string }).error}`; };
    expect(await send(0, 'x')).toBe('409 behind'); expect(await send(7, 'x')).toBe('409 behind');
    put(w.root, 'a/big.bin', Array.from({ length: 30_000 }, () => newId(8)).join('\n')); await a.s.engine.sync();
    expect(a.s.app.state().sync).toMatchObject({ status: 'error', unpushed: 1 }); expect(a.s.app.state().sync.message).toMatch(/too big/);
    expect(readdirSync(join(srv.dir, 'incoming'))).toEqual([]);
  });

  it('works from the start page, and takes a "Just me" project along', async () => {
    const w = world(); const srv = await serve(w.root); put(w.root, 'My Shop/index.html', 'hi'); mkdirSync(w.dir('Bens')); 
    const start = (home: string, folder: string) => { const s = new Setup({ adapters: [fake], home: w.dir(home), pick: async () => w.dir(folder) }); cleanup.push(() => s.close()); return s; };
    const synced = (s: Setup) => until(() => s.app?.state().sync.status === 'idle' && s.app.state().sync.lastSync !== null && s.app.state().live.connected, 'sync');
    const a = start('ha', 'My Shop'); await a.calls.chooseFolder({ mode: 'solo', name: 'Ana' }); await synced(a); await a.calls.leave({});
    await expect(a.calls.chooseFolder({ mode: 'share', via: 'server', name: 'Ana', server: srv.url, adminCode: 'nope' })).rejects.toThrow(/admin code/);
    await a.calls.chooseFolder({ mode: 'share', via: 'server', name: 'Ana', server: srv.url, adminCode: ADMIN }); await synced(a);
    expect(a.state().server).toBe(srv.url); expect(JSON.stringify([a.state(), a.app!.state()])).not.toContain(ADMIN);
    const { invite } = await a.app!.calls.getInvite({});
    const b = start('hb', 'Bens'); await b.calls.chooseFolder({ mode: 'join', name: 'Ben', invite: `Here:\n${invite}\n` }); await synced(b);
    expect(get(w.dir('Bens'), 'index.html')).toBe('hi');
    expect(readFileSync(join(w.dir('Bens'), '.git/hivemind/state.json'), 'utf8')).not.toContain(readRelayInvite(invite).key);
    await b.calls.leave({}); await b.calls.openProject({ folder: b.state().projects[0]!.folder }); await synced(b);
    expect(b.app!.state().live.mode).toBe('relay');
  }, 60_000);

  it('needs only the key on the server everybody shares', async () => {
    const w = world(); const srv = await serve(w.root, 0, { adminCode: undefined }); put(w.root, 'Game/a.txt', 'a'); mkdirSync(w.dir('Pc2'));
    process.env.HIVEMIND_SERVER = srv.url; cleanup.push(async () => { delete process.env.HIVEMIND_SERVER; });
    const start = (home: string, folder: string) => { const s = new Setup({ adapters: [fake], home: w.dir(home), pick: async () => w.dir(folder) }); cleanup.push(() => s.close()); return s; };
    const synced = (s: Setup) => until(() => s.app?.state().sync.status === 'idle' && s.app.state().sync.lastSync !== null && s.app.state().live.connected, 'sync');
    const a = start('ha', 'Game'); await a.calls.chooseFolder({ mode: 'share', via: 'server', name: 'Ana' }); await synced(a);
    const { invite } = await a.app!.calls.getInvite({});
    expect(invite).toMatch(/^hive-key:[\w-]{118}$/); expect(readRelayInvite(invite).server).toBe('');
    const b = start('hb', 'Pc2'); await b.calls.chooseFolder({ mode: 'join', name: 'Ana', invite: invite.replace(/(.{30})/g, '$1\n') }); await synced(b);
    expect(get(w.dir('Pc2'), 'a.txt')).toBe('a');
    for (const bad of [invite.slice(0, -1), invite.slice(0, 40), invite.replace(/.(?=.{20}$)/, (c) => (c === 'A' ? 'B' : 'A'))]) expect(() => readRelayInvite(bad)).toThrow(/not complete/);
    expect(readRelayInvite(`${invite}`).group).toBe(a.app!.state().group ? readRelayInvite(invite).group : '');
  }, 60_000);

  it('limits how much one group and one address can use', async () => {
    const w = world(); const srv = await serve(w.root, 0, { adminCode: undefined, maxGroupBytes: 60_000, groupsPerDay: 2 });
    const a = await host(w.root, srv.url);
    put(w.root, 'a/big.txt', Array.from({ length: 6000 }, () => newId(8)).join('\n')); await a.s.engine.sync();
    expect(a.s.app.state().sync).toMatchObject({ status: 'error', unpushed: 1 }); expect(a.s.app.state().sync.message).toMatch(/used all its space/);
    await Relay.create(srv.url, '', newId(8), 'Eve', w.dir('e'));
    await expect(Relay.create(srv.url, '', newId(8), 'Eve', w.dir('e'))).rejects.toThrow(/lot of groups/);
  });

  it('sends a big folder in steps', async () => {
    const w = world(); const srv = await serve(w.root); const a = await host(w.root, srv.url);
    const { engine } = a.s; const before = (await packs(a.relay.group)).length;
    // Held, so the app's own background sync can't come in between. After that it may do any of the steps.
    await engine.exclusive(async () => {
      for (let i = 0; i < 6; i++) writeFileSync(join(w.root, 'a', `big${i}.bin`), randomBytes(48_000));
      a.relay.maxSend = 240_000;
    });
    await engine.sync(); await engine.sync(); expect(engine.info).toMatchObject({ status: 'idle', skipped: [], unpushed: 0 });
    expect((await packs(a.relay.group)).length - before).toBe(2);
  }, 60_000);

  it('counts uploads while they run, and what one address sends in a day', async () => {
    const w = world(); const srv = await serve(w.root, 0, { adminCode: undefined, bytesPerDay: 3_000_000 }); const a = await host(w.root, srv.url);
    const body = new Uint8Array(randomBytes(1_000_000)); const after = () => a.relay.members()[0] && db.query('SELECT last_seq FROM groups WHERE id = $1', [a.relay.group]).then((r) => r[0]!.last_seq as number);
    const send = async (n: number) => (await fetch(`${srv.url}/v1/groups/${a.relay.group}/packs?after=${n}&epoch=1`, { method: 'POST', headers: { authorization: a.relay.auth }, body })).status;
    const n = (await after())!; const many = await Promise.all(Array.from({ length: 8 }, () => send(n)));
    expect(many.filter((x) => x === 200).length).toBeLessThanOrEqual(1); expect(many).toContain(429);
    for (let i = 0; i < 4; i++) await send((await after())!);
    expect(await send((await after())!)).toBe(429); expect(readdirSync(join(srv.dir, 'incoming'))).toEqual([]);
  });

  it('deletes a group for everyone, and the folder can start a new one', async () => {
    const w = world(); const srv = await serve(w.root); put(w.root, 'Shop/a.txt', 'a');
    const s = new Setup({ adapters: [fake], home: w.dir('ha'), pick: async () => w.dir('Shop') }); cleanup.push(() => s.close());
    const synced = () => until(() => s.app?.state().sync.status === 'idle' && s.app.state().sync.unpushed === 0 && s.app.state().sync.lastSync !== null && s.app.state().live.connected, 'sync');
    const plan = { mode: 'share' as const, via: 'server' as const, name: 'Ana', server: srv.url, adminCode: ADMIN };
    await s.calls.chooseFolder(plan); await synced();
    const invite = (await s.app!.calls.getInvite({})).invite; const { group } = readRelayInvite(invite); const b = await guest(w.root, invite, 'ben');
    await expect(b.relay.erase()).rejects.toThrow(/Only the person/);
    expect((await fetch(`${srv.url}/v1/groups/${group}`, { method: 'DELETE', headers: { authorization: b.relay.auth } })).status).toBe(403);
    await s.calls.deleteGroup({}); expect(s.app).toBeNull();
    for (const table of ['packs', 'pack_chunks', 'chat', 'members']) expect(await db.query(`SELECT 1 FROM ${table} WHERE group_id = $1`, [group])).toEqual([]);
    expect(files(srv.dir, group)).toEqual([]);
    await until(() => /not in this group/.test(b.s.app.state().live.message), 'ben hears it'); expect(get(w.dir('ben'), 'a.txt')).toBe('a');
    await s.calls.chooseFolder(plan); await synced();
    const next = (await s.app!.calls.getInvite({})).invite; expect(readRelayInvite(next).group).not.toBe(group);
    expect(get((await guest(w.root, next, 'cleo')).s.engine.folder, 'a.txt')).toBe('a');
  }, 60_000);

  /** A folder with more history than one change can hold. */
  function long(w: ReturnType<typeof world>) {
    const dir = w.dir('Old'); put(w.root, 'Old/keep.txt', 'k'); sh(dir, 'init', '-q', '-b', 'main');
    for (let i = 0; i < 6; i++) { writeFileSync(join(dir, 'v.bin'), randomBytes(45_000)); sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', `v${i}`); }
    return dir;
  }
  function sharer(w: ReturnType<typeof world>, url: string, dir: string) {
    const s = new Setup({ adapters: [fake], home: w.dir('ha'), pick: async () => dir, maxSend: 240_000 }); cleanup.push(() => s.close());
    const synced = () => until(() => s.app?.state().sync.status === 'idle' && s.app.state().sync.unpushed === 0 && s.app.state().sync.lastSync !== null && s.app.state().live.connected, 'sync');
    return { s, synced, share: () => s.calls.chooseFolder({ mode: 'share', via: 'server', name: 'Ana', server: url, adminCode: ADMIN }) };
  }

  it('starts fresh on the branch in use, with the files .gitignore skips but Git had', async () => {
    const w = world(); const srv = await serve(w.root); const dir = long(w); const main = sh(dir, 'rev-parse', 'main');
    sh(dir, 'checkout', '-q', '-b', 'dev'); put(w.root, 'Old/.gitignore', 'dist/\n'); put(w.root, 'Old/dist/app.js', 'app'); put(w.root, 'Old/dist/junk.js', 'junk');
    sh(dir, 'add', '-A'); sh(dir, 'add', '-f', 'dist/app.js'); sh(dir, 'commit', '-qm', 'dev');
    const a = sharer(w, srv.url, dir); await a.share(); await a.s.calls.answer({ yes: true }); await a.synced();
    expect(sh(dir, 'rev-parse', 'main')).toBe(main); expect(sh(dir, 'branch', '--show-current')).toBe('dev'); expect(sh(dir, 'rev-list', '--count', 'HEAD')).toBe('2');
    const ben = (await guest(w.root, (await a.s.app!.calls.getInvite({})).invite, 'ben')).s.engine.folder;
    expect([get(ben, 'dist/app.js'), has(ben, 'dist/junk.js')]).toEqual(['app', false]);
  }, 60_000);

  it('changes nothing in a folder without a branch', async () => {
    const w = world(); const srv = await serve(w.root); const dir = long(w); sh(dir, 'checkout', '-q', '--detach'); const before = sh(dir, 'rev-parse', 'HEAD');
    const groups = async () => (await db.query('SELECT id FROM groups')).length; const n = await groups();
    await expect(sharer(w, srv.url, dir).share()).rejects.toThrow(/another Git branch/);
    expect(sh(dir, 'rev-parse', 'HEAD')).toBe(before); expect(await groups()).toBe(n);
  });

  it('offers no undo for changes from before a fresh start', async () => {
    const w = world(); const srv = await serve(w.root); put(w.root, 'P/keep.txt', 'k'); const dir = w.dir('P'); const a = sharer(w, srv.url, dir);
    await a.share(); await a.synced(); await say(a.s.app!, 'write note.txt hello');
    for (let i = 0; i < 6; i++) { writeFileSync(join(dir, 'v.bin'), randomBytes(45_000)); expect(await a.s.app!.engine.sync()).toBe('idle'); }
    await a.synced(); await a.s.calls.deleteGroup({}); await a.share(); await a.s.calls.answer({ yes: true }); await a.synced();
    const { id } = a.s.app!.state().changes.find((c) => c.kind === 'ai')!;
    expect((await a.s.app!.calls.diff({ id })).undoable).toBe(false); await expect(a.s.app!.calls.undo({ id })).rejects.toThrow(/nothing to undo/); expect(get(dir, 'keep.txt')).toBe('k');
  }, 60_000);

  it('says what to do when a waiting file was changed by a teammate too', async () => {
    const w = world(); const srv = await serve(w.root); const a = await host(w.root, srv.url); const all = [0, 1, 2, 3, 4, 5]; const { engine } = a.s;
    const change = (who: string, i: number, size: number) => writeFileSync(join(w.root, who, `big${i}.bin`), randomBytes(size));
    for (const i of all) change('a', i, 1000); await engine.sync();
    const b = await guest(w.root, (await a.s.app.calls.getInvite({})).invite, 'ben'); a.relay.maxSend = 240_000;
    await engine.exclusive(async () => { for (const i of all) change('a', i, 48_000); change('ben', 5, 1000); await b.s.engine.sync(); });
    await engine.sync(); expect(engine.info.status).toBe('blocked'); expect(engine.info.message).toMatch(/big5\.bin.*Rename yours/);
    renameSync(join(w.root, 'a', 'big5.bin'), join(w.root, 'a', 'mine5.bin')); await engine.sync(); expect(engine.info.status).toBe('conflict');
    await engine.resolve('big5.bin', 'theirs'); await engine.finishConflict(); for (let i = 0; i < 3; i++) await engine.sync();
    expect(engine.info).toMatchObject({ status: 'idle', unpushed: 0, skipped: [] }); await b.s.engine.sync(); expect(has(w.dir('ben'), 'mine5.bin')).toBe(true);
  }, 60_000);

  it('does not call a group full because of an upload that hangs', async () => {
    const w = world(); const srv = await serve(w.root, 0, { maxGroupBytes: 3_000_000 }); const a = await host(w.root, srv.url);
    const hung = request(`${srv.url}/v1/groups/${a.relay.group}/packs?after=1&epoch=1`, { method: 'POST', headers: { authorization: a.relay.auth, 'content-length': 1_600_000 } }); hung.on('error', () => undefined); hung.write('x');
    await until(() => readdirSync(join(srv.dir, 'incoming')).length === 1, 'upload');
    writeFileSync(join(w.root, 'a', 'x.bin'), randomBytes(1_600_000)); await a.s.engine.sync(); hung.destroy();
    expect(a.s.engine.info).toMatchObject({ status: 'idle', unpushed: 0 });
  });

  it('counts one home as one sender', () => {
    for (const [x, y, same] of [['2a01:4f8::1', '2a01:4f8:0:0:1:2:3:4', true], ['2a02:1:2::1', '2a02:1:2:0:1:2:3:4', true], ['2a02:1:2:3::1', '2a02:1:2:4::1', false], ['::ffff:1.2.3.4', '::ffff:1.2.3.5', false], ['1.2.3.4', '1.2.3.5', false]] as const) expect(sameHome(x) === sameHome(y), `${x} ${y}`).toBe(same);
  });

  it('starts fresh when the history is too big for a new group', async () => {
    const w = world(); const srv = await serve(w.root); const dir = long(w); const before = sh(dir, 'rev-parse', 'HEAD'); const a = sharer(w, srv.url, dir);
    await a.share(); expect(a.s.state().ask!.lines.join()).toMatch(/too much history/); await a.s.calls.answer({ yes: true }); await a.synced();
    expect(sh(dir, 'rev-list', '--count', 'HEAD')).toBe('2'); expect(sh(dir, 'for-each-ref', '--format=%(objectname)', 'refs/hivemind/old')).toBe(before);
    expect(get(dir, 'keep.txt')).toBe('k');
  }, 60_000);

  it('keeps programs runnable after a fresh start, also from Windows', async () => {
    const w = world(); const srv = await serve(w.root); const dir = long(w); put(w.root, 'Old/run.sh', 'x'); sh(dir, 'config', 'core.fileMode', 'false');
    sh(dir, 'add', '-A'); sh(dir, 'update-index', '--chmod=+x', 'run.sh'); sh(dir, 'commit', '-qm', 'run');
    const a = sharer(w, srv.url, dir); await a.share(); await a.s.calls.answer({ yes: true }); await a.synced();
    expect(sh(dir, 'ls-files', '-s', 'run.sh')).toMatch(/^100755/);
  }, 60_000);

  it('does not save my waiting files as the work of the AI', async () => {
    const w = world(); const srv = await serve(w.root); const a = await host(w.root, srv.url); const { engine } = a.s; a.relay.maxSend = 240_000;
    const mine = (from: number, to: number) => { for (let i = from; i < to; i++) writeFileSync(join(w.root, 'a', `pic${i}.bin`), randomBytes(48_000)); };
    const last = () => engine.records().find((r) => r.kind === 'ai')!;
    mine(0, 8); await say(a.s.app, 'write zz.txt 1'); expect(last().files).toEqual(['zz.txt']);
    await engine.undo(last().id); expect(has(w.dir('a'), 'zz.txt')).toBe(false); expect(has(w.dir('a'), 'pic7.bin')).toBe(true);
    for (let i = 0; i < 3; i++) await engine.sync(); expect(engine.info).toMatchObject({ status: 'idle', skipped: [], unpushed: 0 });
  }, 60_000);

  it('sends small files first, so what the AI does to them is its own change', async () => {
    const w = world(); const srv = await serve(w.root); const a = await host(w.root, srv.url); const { engine } = a.s; a.relay.maxSend = 240_000;
    for (let i = 0; i < 8; i++) { put(w.root, `a/assets/pic${i}.bin`, ''); writeFileSync(join(w.root, 'a', 'assets', `pic${i}.bin`), randomBytes(48_000)); }
    put(w.root, 'a/index.txt', 'mine'); await say(a.s.app, 'write index.txt better');
    const last = engine.records().find((r) => r.kind === 'ai')!; expect(last.files).toEqual(['index.txt']); expect((await engine.diff(last.id)).undoable).toBe(true);
  }, 60_000);

  it('starts the AI only when all my files are saved', async () => {
    const w = world(); const srv = await serve(w.root); const a = await host(w.root, srv.url); const { engine, app } = a.s; a.relay.maxSend = 240_000;
    const pics = (name: string) => { for (let i = 0; i < 8; i++) writeFileSync(join(w.root, 'a', `${name}${i}.bin`), randomBytes(48_000)); };
    pics('pic'); const mine = readFileSync(join(w.root, 'a', 'pic7.bin')); await say(app, 'delete pic7.bin'); expect(has(w.dir('a'), 'pic7.bin')).toBe(false);
    await engine.undo(engine.records().find((r) => r.kind === 'ai')!.id); expect(readFileSync(join(w.root, 'a', 'pic7.bin')).equals(mine)).toBe(true);
    const push = a.relay.push.bind(a.relay); a.relay.push = () => Promise.reject(new Error('offline')); pics('more');
    await say(app, 'delete more7.bin'); expect(has(w.dir('a'), 'more7.bin')).toBe(true); expect(app.console.some((e) => /not saved yet/.test(e.text))).toBe(true);
    a.relay.push = push; await say(app, 'delete more7.bin'); expect(has(w.dir('a'), 'more7.bin')).toBe(false);
  }, 60_000);

  it('does not start the AI after saving failed, or after a restart in a conflict', async () => {
    const w = world(); const srv = await serve(w.root); const a = await host(w.root, srv.url); const { engine, app } = a.s; const dir = w.dir('a');
    const b = await guest(w.root, (await app.calls.getInvite({})).invite, 'ben'); a.relay.maxSend = 240_000;
    // Another program uses Git right now.
    put(w.root, 'a/novel.txt', 'mine'); writeFileSync(join(dir, '.git/index.lock'), ''); await say(app, 'delete novel.txt'); rmSync(join(dir, '.git/index.lock'));
    expect(get(dir, 'novel.txt')).toBe('mine'); await engine.sync(); expect(engine.waiting).toBe(false);
    await engine.exclusive(async () => { put(w.root, 'a/shop.txt', 'ana\n'); put(w.root, 'ben/shop.txt', 'ben\n'); for (let i = 0; i < 8; i++) writeFileSync(join(dir, `pic${i}.bin`), randomBytes(48_000)); await b.s.engine.sync(); });
    expect(await engine.sync()).toBe('conflict'); await a.s.close();
    const again = await run(await openSession({ as: 'open', folder: dir, name: 'Ana', home: join(w.root, 'home-a') }, [fake])); await until(() => !!again.app.state().conflict, 'conflict');
    await again.app.calls.prompt({ text: 'delete pic7.bin', fixConflict: true }); await until(() => !again.app.state().aiRunning, 'run');
    expect(again.app.console.some((e) => /Settle this conflict yourself/.test(e.text))).toBe(true);
  }, 60_000);

  it('does not let the AI settle a conflict while other files changed', async () => {
    const w = world(); const srv = await serve(w.root); const a = await host(w.root, srv.url); const { engine, app } = a.s; const dir = w.dir('a');
    const b = await guest(w.root, (await app.calls.getInvite({})).invite, 'ben');
    await engine.exclusive(async () => { put(w.root, 'a/shop.txt', 'ana\n'); put(w.root, 'ben/shop.txt', 'ben\n'); await b.s.engine.sync(); });
    await engine.sync(); await until(() => !!app.state().conflict, 'conflict'); expect(engine.waiting).toBe(false);
    const settle = async (text: string) => { await app.calls.prompt({ text, fixConflict: true }); await until(() => !app.state().aiRunning, 'run'); };
    put(w.root, 'a/late.txt', 'mine'); await settle('delete late.txt'); expect(get(dir, 'late.txt')).toBe('mine');
    rmSync(join(dir, 'late.txt')); await settle('write shop.txt both'); expect(get(dir, 'shop.txt').trim()).toBe('both');
  }, 60_000);

  it('keeps undo when saving an AI change failed once', async () => {
    const w = world(); const srv = await serve(w.root); const { engine } = (await host(w.root, srv.url)).s; const git = engine.git.run.bind(engine.git);
    for (const step of ['add', 'commit']) {
      put(w.root, 'a/n.txt', 'before'); await engine.sync(); put(w.root, 'a/n.txt', 'after');
      engine.git.run = (args, o) => (args[0] === step && (step === 'commit' || args[1] === '--') ? Promise.reject(new Error('busy')) : git(args, o));
      await expect(engine.commitRun({ userId: 'ana', user: 'Ana', kind: 'ai', ai: 'Fake', prompt: 'p', summary: 's', status: 'done' })).rejects.toThrow('busy');
      engine.git.run = git; await engine.sync(); await engine.undo(engine.records()[0]!.id); expect(get(w.dir('a'), 'n.txt')).toBe('before');
    }
  }, 60_000);

  it('does not undo a delete that is too big to send again', async () => {
    const w = world(); const srv = await serve(w.root, 0, { maxPackBytes: 250_000 }); const a = await host(w.root, srv.url); const dir = w.dir('a'); const { engine } = a.s; a.relay.maxSend = 240_000;
    const all = [0, 1, 2, 3, 4, 5].map((i) => join(dir, `pic${i}.bin`)); for (const f of all) writeFileSync(f, randomBytes(48_000)); for (let i = 0; i < 3; i++) await engine.sync();
    for (const f of all) rmSync(f); await engine.sync(); const { id } = engine.records().find((r) => r.files.length === 6)!;
    await expect(engine.undo(id)).rejects.toThrow(/more than the server takes/); expect(existsSync(all[0]!)).toBe(false);
    put(w.root, 'a/next.txt', 'n'); await engine.sync(); expect(engine.info).toMatchObject({ status: 'idle', unpushed: 0 });
  }, 60_000);

  it('sees too much history when Git stored files as differences to another branch', async () => {
    const w = world(); const srv = await serve(w.root, 0, { maxPackBytes: 250_000 }); const dir = w.dir('Old'); put(w.root, 'Old/lib/a.txt', 'k'); sh(dir, 'init', '-q', '-b', 'main');
    const parts = Array.from({ length: 8 }, () => randomBytes(47_000)); const save = (extra: number) => { parts.forEach((p, i) => writeFileSync(join(dir, `f${i}.bin`), Buffer.concat([p, randomBytes(extra)]))); sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', `v${extra}`); };
    save(0); sh(dir, 'checkout', '-q', '-b', 'dev'); save(1000); sh(dir, 'checkout', '-q', 'main'); sh(dir, 'gc', '-q');
    expect(Number(sh(dir, 'rev-list', '--disk-usage', '--objects', 'HEAD'))).toBeLessThan(240_000);
    // A folder that Git knows is a file now.
    rmSync(join(dir, 'lib'), { recursive: true }); put(w.root, 'Old/lib', 'x');
    const a = sharer(w, srv.url, dir); await a.share(); expect(a.s.state().ask!.lines.join()).toMatch(/too much history/);
  });

  it('keeps syncing after a fresh start with a file that is too big', async () => {
    const w = world(); const srv = await serve(w.root); const dir = long(w); put(w.root, 'Old/.gitignore', 'dist/\n'); put(w.root, 'Old/dist/app.js', 'x');
    writeFileSync(join(dir, 'dist/big.bin'), Buffer.alloc(51 * 1024 * 1024)); sh(dir, 'add', '-A'); sh(dir, 'add', '-f', 'dist'); sh(dir, 'commit', '-qm', 'big');
    const a = sharer(w, srv.url, dir); await a.share(); expect(a.s.state().ask!.lines.join()).toMatch(/dist\/big.bin is bigger/); await a.s.calls.answer({ yes: true }); await a.synced();
    const { engine } = a.s.app!; const saved = sh(dir, 'rev-list', '--count', 'HEAD'); await engine.sync(); expect(sh(dir, 'rev-list', '--count', 'HEAD')).toBe(saved);
    const b = await guest(w.root, (await a.s.app!.calls.getInvite({})).invite, 'ben'); expect(has(w.dir('ben'), 'dist/app.js')).toBe(true);
    put(w.root, 'ben/new.txt', 'hi'); await b.s.engine.sync(); await engine.sync(); expect(get(dir, 'new.txt')).toBe('hi'); expect(existsSync(join(dir, 'dist/big.bin'))).toBe(true);
  }, 60_000);

  it('keeps each step small enough when Git stored files as differences to old ones', async () => {
    const w = world(); const srv = await serve(w.root, 0, { maxPackBytes: 250_000 }); const a = await host(w.root, srv.url); const dir = w.dir('a'); const { engine } = a.s; a.relay.maxSend = 240_000;
    const parts = Array.from({ length: 12 }, () => randomBytes(47_000)); const save = (extra: number) => parts.forEach((p, i) => writeFileSync(join(dir, `f${i}.bin`), Buffer.concat([p, randomBytes(extra)])));
    // History that is on this PC but was never sent.
    await engine.exclusive(async () => {
      const keep = (name: string) => { sh(dir, 'add', '-A'); sh(dir, 'update-ref', `refs/hivemind/old/${name}`, sh(dir, 'commit-tree', sh(dir, 'write-tree'), '-m', name)); };
      save(1000); keep('1'); save(0); keep('2'); sh(dir, 'read-tree', 'HEAD'); sh(dir, 'gc', '-q');
    });
    const push = a.relay.push.bind(a.relay); a.relay.push = () => Promise.reject(new Error('offline')); for (let i = 0; i < 3; i++) await engine.sync();
    a.relay.push = push; for (let i = 0; i < 3; i++) await engine.sync();
    expect(engine.info).toMatchObject({ status: 'idle', unpushed: 0, skipped: [] });
  }, 60_000);

  it('forgets the AI output of a group that is long offline', async () => {
    const w = world(); const srv = await serve(w.root); const a = await host(w.root, srv.url); await say(a.s.app, 'write x.txt 1');
    const inside = srv.s as unknown as { rooms: Map<string, { left: number; peers: Map<string, unknown> }>; sweep(): Promise<void> };
    const room = () => inside.rooms.get(a.relay.group); await inside.sweep(); expect(room()).toBeDefined();
    await a.s.close(); await until(() => !room()!.peers.size, 'offline'); await inside.sweep(); expect(room()).toBeDefined();
    room()!.left -= 90_000_000; await inside.sweep(); expect(room()).toBeUndefined();
  });

  it('answers a refused upload instead of hanging up on it', async () => {
    const w = world(); const srv = await serve(w.root); const a = await host(w.root, srv.url); const body = new Uint8Array(30_000_000);
    const send = async () => { const r = await fetch(`${srv.url}/v1/groups/${a.relay.group}/packs?after=99&epoch=1`, { method: 'POST', headers: { authorization: a.relay.auth }, body }); return `${r.status} ${((await r.json()) as { error: string }).error}`; };
    expect(new Set(await Promise.all(Array.from({ length: 12 }, () => send().catch(() => 'hung up'))))).toEqual(new Set(['409 behind']));
  });
});
