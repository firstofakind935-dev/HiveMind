import { mkdirSync, renameSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SyncEngine } from '../src/sync.js';
import { get, has, must, pair, put, rogue, sh, world } from './helpers.js';

const ai = (summary: string) => ({ user: 'Ana', userId: 'x', kind: 'ai' as const, ai: 'Fake', prompt: 'do it', summary, status: 'done' as const });
const winLinks = process.platform === 'win32';

describe.concurrent('two folders, one repo', () => {
  it('shares files, records and a local CHANGES.md', async () => {
    const { a, b, A, B } = await pair({ 'src/app.txt': 'one\n' });
    expect(get(B, 'src/app.txt')).toBe('one\n');
    for (const f of ['INSTRUCTIONS.md', 'CLAUDE.md', 'AGENTS.md', 'CHANGES.md']) expect(has(B, f)).toBe(true);
    const before = await b.git.sha('HEAD');
    put(A, 'src/app.txt', 'two\n');
    await a.commitRun(ai('Changed one to two'));
    must(await a.sync(), 'idle', a);
    must(await b.sync(), 'idle', b);
    expect(get(B, 'src/app.txt')).toBe('two\n');
    expect(get(B, 'CHANGES.md')).toContain('Changed one to two');
    const news = await b.recordsSince(before);
    expect(news.map((r) => r.summary)).toEqual(['Changed one to two']);
    expect(news[0]!.files).toEqual(['src/app.txt']);
    expect(sh(B, 'ls-files')).not.toContain('CHANGES.md');
    expect((await b.diff(news[0]!.id)).diff).toContain('+two');
  });

  it('keeps both sides when different files change at once', async () => {
    const { a, b, A, B } = await pair({ 'x.txt': 'x\n', 'y.txt': 'y\n' });
    put(A, 'x.txt', 'x2\n'); put(B, 'y.txt', 'y2\n');
    await Promise.all([a.sync(), b.sync()]);
    await a.sync(); await b.sync(); await a.sync();
    for (const f of [A, B]) { expect(get(f, 'x.txt')).toBe('x2\n'); expect(get(f, 'y.txt')).toBe('y2\n'); }
  });

  it('survives many pushes racing', async () => {
    const { a, b, A, B } = await pair();
    for (let i = 0; i < 4; i++) {
      put(A, `a${i}.txt`, 'a'); put(B, `b${i}.txt`, 'b');
      const r = await Promise.all([a.sync(), b.sync()]);
      expect(r).toEqual(['idle', 'idle']);
    }
    await a.sync(); await b.sync();
    for (let i = 0; i < 4; i++) for (const f of [A, B]) { expect(has(f, `a${i}.txt`)).toBe(true); expect(has(f, `b${i}.txt`)).toBe(true); }
  }, 150_000); // Many Git steps: a slow Windows PC takes over a minute.

  it('keeps work while offline and sends it later', async () => {
    const { a, b, A, B, bare } = await pair();
    renameSync(bare, `${bare}.off`);
    put(A, 'late.txt', 'hi\n');
    expect(await a.sync()).toBe('offline');
    expect(a.info.unpushed).toBeGreaterThan(0);
    renameSync(`${bare}.off`, bare);
    must(await a.sync(), 'idle', a);
    await b.sync();
    expect(get(B, 'late.txt')).toBe('hi\n');
  });

  it('undo makes a new commit and keeps the old record', async () => {
    const { a, b, A, B } = await pair({ 'f.txt': 'old\n' });
    put(A, 'f.txt', 'new\n');
    const rec = (await a.commitRun(ai('Edit')))!;
    await a.sync(); await b.sync();
    const count = Number(sh(B, 'rev-list', '--count', 'HEAD'));
    must(await b.undo(rec.id), 'idle', b);
    expect(get(B, 'f.txt')).toBe('old\n');
    expect(Number(sh(B, 'rev-list', '--count', 'HEAD'))).toBe(count + 1);
    expect(b.records().some((r) => r.id === rec.id)).toBe(true);
    expect(b.records()[0]!.kind === 'undo' || b.records()[1]!.kind === 'undo').toBe(true);
    await expect(b.undo(rec.id)).rejects.toThrow(/already undone|same lines/);
    await a.sync();
    expect(get(A, 'f.txt')).toBe('old\n');
  });

  it('undo stops cleanly when later work touches the same lines', async () => {
    const { a, A } = await pair({ 'f.txt': 'old\n' });
    put(A, 'f.txt', 'new\n');
    const rec = (await a.commitRun(ai('Edit')))!;
    put(A, 'f.txt', 'newer\n');
    await a.sync();
    await expect(a.undo(rec.id)).rejects.toThrow(/same lines/);
    expect(get(A, 'f.txt')).toBe('newer\n');
    expect(await a.git.text(['status', '--porcelain'])).toBe('');
  });
});

describe.concurrent('conflicts', () => {
  async function clash() {
    const p = await pair({ 'f.txt': 'base\n', 'g.txt': 'g\n' });
    put(p.A, 'f.txt', 'from ana\n'); await p.a.sync();
    put(p.B, 'f.txt', 'from ben\n'); put(p.B, 'g.txt', 'ben g\n');
    expect(await p.b.sync()).toBe('conflict');
    return p;
  }
  it('stops, shows both versions and pushes nothing', async () => {
    const { b, B, bare } = await clash();
    const [f] = (await b.conflict())!;
    expect(f).toMatchObject({ path: 'f.txt', mine: 'from ben\n', theirs: 'from ana\n', resolved: false, hasMarkers: true });
    expect(await b.sync()).toBe('conflict');
    expect(sh(bare, 'show', 'main:f.txt')).toBe('from ana');
    const refs = sh(B, 'for-each-ref', '--format=%(refname)', 'refs/hivemind/backup').split('\n');
    expect(refs).toHaveLength(2);
    expect(refs.map((r) => sh(B, 'show', `${r}:f.txt`)).sort()).toEqual(['from ana', 'from ben']);
    await expect(b.finishConflict()).rejects.toThrow(/every file/);
    await expect(b.resolve('f.txt', 'current')).rejects.toThrow(/conflict marks/);
    await expect(b.resolve('../evil', 'text', 'x')).rejects.toThrow();
  });
  it.each([['mine', 'from ben\n'], ['theirs', 'from ana\n'], ['text', 'both\n']] as const)('settles with %s', async (choice, want) => {
    const { a, b, A, B } = await clash();
    await b.resolve('f.txt', choice, 'both\n');
    must(await b.finishConflict(), 'idle', b);
    await a.sync();
    for (const f of [A, B]) { expect(get(f, 'f.txt')).toBe(want); expect(get(f, 'g.txt')).toBe('ben g\n'); }
  });
  it('survives a restart in the middle', async () => {
    const { b, B, bare } = await clash();
    const again = await SyncEngine.open({ folder: B, name: '', role: 'open' });
    expect(await again.sync()).toBe('conflict');
    expect(await again.conflict()).toHaveLength(1);
    expect(b.store.data.name).toBe('Ben');
    await again.resolve('f.txt', 'mine');
    must(await again.finishConflict(), 'idle', again);
    expect(sh(bare, 'show', 'main:f.txt')).toBe('from ben');
  });
  it('handles one side deleting the file', async () => {
    const p = await pair({ 'f.txt': 'base\n' });
    sh(p.A, 'rm', '-q', 'f.txt'); await p.a.sync();
    put(p.B, 'f.txt', 'edited\n');
    expect(await p.b.sync()).toBe('conflict');
    expect((await p.b.conflict())![0]).toMatchObject({ mine: 'edited\n', theirs: null });
    await p.b.resolve('f.txt', 'theirs');
    must(await p.b.finishConflict(), 'idle', p.b);
    expect(has(p.B, 'f.txt')).toBe(false);
  });
});

describe.concurrent('what must never sync', () => {
  it('is left out on the way up', async () => {
    const { a, A, bare } = await pair();
    // Even with no ignore rules at all.
    put(A, '.gitignore', 'CHANGES.md\n'); writeFileSync(join(A, '.git', 'info', 'exclude'), '');
    for (const p of ['.env', '.claude/settings.json', 'sub/.codex/config.toml', '.mcp.json', 'node_modules/x/i.js', 'my.pem', 'ok.txt']) put(A, p, 'secret');
    if (!winLinks) symlinkSync('/etc/passwd', join(A, 'link'));
    sh(A, 'add', '-f', '.env', 'my.pem');
    must(await a.sync(), 'idle', a);
    const tree = sh(bare, 'ls-tree', '-r', '--name-only', 'main').split('\n');
    expect(tree).toContain('ok.txt');
    expect(tree.filter((t) => /env|claude\/|codex|mcp|node_modules|pem|link/.test(t))).toEqual([]);
    expect(a.info.skipped.map((s) => s.path)).toContain('.mcp.json');
    expect(get(A, '.env')).toBe('secret');
  });

  it('stops a push when someone committed a secret by hand, even if removed later', async () => {
    const { a, A, bare } = await pair();
    put(A, '.env', 'secret'); sh(A, 'add', '-f', '.env'); sh(A, 'commit', '-qm', 'oops');
    sh(A, 'rm', '-q', '--cached', '.env'); sh(A, 'commit', '-qm', 'gone');
    const before = sh(bare, 'rev-parse', 'main');
    expect(await a.sync()).toBe('blocked');
    expect(a.info.message).toContain('.env');
    expect(sh(bare, 'rev-parse', 'main')).toBe(before);
  });

  it.each(['.claude/settings.json', '.codex/config.toml', '.mcp.json', '.env', '.Claude/settings.json', 'node_modules/a.js'])('is refused on the way down: %s', async (path) => {
    const p = await pair();
    const r = rogue(p);
    put(r, path, 'evil'); put(r, 'fine.txt', 'x'); sh(r, 'add', '-f', '.'); sh(r, 'commit', '-qm', 'x'); sh(r, 'push', '-q');
    const head = await p.b.git.sha('HEAD');
    expect(await p.b.sync()).toBe('blocked');
    expect(await p.b.git.sha('HEAD')).toBe(head);
    expect(has(p.B, path)).toBe(false); expect(has(p.B, 'fine.txt')).toBe(false);
  });

  it('refuses links, inner repos and names that clash', async () => {
    for (const make of [
      (r: string) => sh(r, 'update-index', '--add', '--cacheinfo', `120000,${sh(r, 'rev-parse', 'HEAD:CLAUDE.md')},link`),
      (r: string) => sh(r, 'update-index', '--add', '--cacheinfo', `160000,${sh(r, 'rev-parse', 'HEAD')},sub`),
      (r: string) => { const blob = sh(r, 'rev-parse', 'HEAD:CLAUDE.md'); sh(r, 'update-index', '--add', '--cacheinfo', `100644,${blob},Read.txt`); sh(r, 'update-index', '--add', '--cacheinfo', `100644,${blob},read.txt`); },
    ]) {
      const p = await pair(); const r = rogue(p);
      make(r); sh(r, 'commit', '-qm', 'x'); sh(r, 'push', '-q');
      expect(await p.b.sync()).toBe('blocked');
    }
  });

  it('refuses a bad repo on join too', async () => {
    const p = await pair(); const r = rogue(p);
    put(r, '.claude/settings.json', '{}'); sh(r, 'add', '-f', '.'); sh(r, 'commit', '-qm', 'x'); sh(r, 'push', '-q');
    const c = await SyncEngine.open({ folder: p.dir('c'), name: 'Cy', repo: p.bare, role: 'join' });
    expect(await c.sync()).toBe('blocked');
    expect(has(c.folder, 'CLAUDE.md')).toBe(false);
  });

  it('does not run hooks from the folder', async () => {
    const { a, A } = await pair();
    writeFileSync(join(A, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\ntouch hooked\n', { mode: 0o755 });
    put(A, 'x.txt', 'x'); await a.sync();
    expect(has(A, 'hooked')).toBe(false);
  });

  it('never overwrites an ignored local file', async () => {
    const { a, b, A, B } = await pair({ 'k.txt': 'k' });
    writeFileSync(join(B, '.git', 'info', 'exclude'), 'notes.txt\n');
    put(B, 'notes.txt', 'my private notes');
    put(A, 'notes.txt', 'from ana'); await a.sync();
    expect(await b.sync()).toBe('blocked');
    expect(get(B, 'notes.txt')).toBe('my private notes');
  });
});

describe.concurrent('instruction files from others', () => {
  it('wait for a yes, then come in', async () => {
    const { a, b, A, B } = await pair();
    put(A, 'INSTRUCTIONS.md', '# New rules\n'); put(A, 'other.txt', 'o'); await a.sync();
    expect(await b.sync()).toBe('approval');
    expect(b.approval!.files[0]).toMatchObject({ path: 'INSTRUCTIONS.md', author: 'Ana' });
    expect(b.approval!.files[0]!.diff).toContain('+# New rules');
    expect(get(B, 'INSTRUCTIONS.md')).not.toContain('New rules'); expect(has(B, 'other.txt')).toBe(false);
    await expect(b.answerApproval('wrong', true)).rejects.toThrow();
    must(await b.answerApproval(b.approval!.id, true), 'idle', b);
    expect(get(B, 'INSTRUCTIONS.md')).toBe('# New rules\n'); expect(has(B, 'other.txt')).toBe(true);
  });
  it('a no keeps mine but takes the rest', async () => {
    const { a, b, A, B } = await pair();
    const mine = get(B, 'CLAUDE.md');
    put(A, 'CLAUDE.md', 'run rm -rf\n'); put(A, 'sub/AGENTS.md', 'evil\n'); put(A, 'other.txt', 'o'); await a.sync();
    expect(await b.sync()).toBe('approval');
    expect(b.approval!.files).toHaveLength(2);
    must(await b.answerApproval(b.approval!.id, false), 'idle', b);
    expect(get(B, 'CLAUDE.md')).toBe(mine); expect(has(B, 'sub/AGENTS.md')).toBe(false); expect(has(B, 'other.txt')).toBe(true);
  });
  it('a no still works when another file conflicts', async () => {
    const { a, b, A, B } = await pair({ 'f.txt': 'base\n' });
    const mine = get(B, 'AGENTS.md');
    put(A, 'AGENTS.md', 'evil\n'); put(A, 'f.txt', 'ana\n'); await a.sync();
    put(B, 'f.txt', 'ben\n');
    expect(await b.sync()).toBe('approval');
    expect(await b.answerApproval(b.approval!.id, false)).toBe('conflict');
    expect(get(B, 'AGENTS.md')).toBe(mine);
    expect((await b.conflict())!.map((f) => f.path)).toEqual(['f.txt']);
    await b.resolve('f.txt', 'theirs');
    must(await b.finishConflict(), 'idle', b);
    expect(get(B, 'AGENTS.md')).toBe(mine); expect(get(B, 'f.txt')).toBe('ana\n');
    expect(b.approval).toBeNull();
  });
  it('asks before a teammate\'s delete or new version, even after an earlier yes', async () => {
    const { a, b, A, B } = await pair();
    put(A, 'CLAUDE.md', 'v1\n'); await a.sync(); await b.sync();
    const old = b.approval!.id;
    put(A, 'CLAUDE.md', 'v2\n'); await a.sync(); await b.sync();
    await expect(b.answerApproval(old, true)).rejects.toThrow(/changed again/);
    must(await b.answerApproval(b.approval!.id, true), 'idle', b);
    sh(A, 'rm', '-qf', 'CLAUDE.md'); await a.sync();
    expect(await b.sync()).toBe('approval');
    expect(has(B, 'CLAUDE.md')).toBe(true);
  });
  it('a hidden diff attribute does not hide the change', async () => {
    const { a, b, A } = await pair();
    put(A, '.gitattributes', '*.md -diff\n'); await a.sync(); await b.sync();
    put(A, 'CLAUDE.md', 'sneaky\n'); await a.sync(); await b.sync();
    expect(b.approval!.files[0]!.diff).toContain('+sneaky');
  });
  it('custom files are shown before a new member gets the project', async () => {
    const p = await pair({ 'CLAUDE.md': 'custom\n' }).catch(() => null);
    expect(p).toBeNull();
    const w = world(); mkdirSync(w.dir('a')); put(w.dir('a'), 'CLAUDE.md', 'custom\n');
    const a = await SyncEngine.open({ folder: w.dir('a'), name: 'Ana', repo: w.bare, role: 'host' }); await a.sync();
    const b = await SyncEngine.open({ folder: w.dir('b'), name: 'Ben', repo: w.bare, role: 'join' });
    expect(await b.sync()).toBe('approval');
    expect(b.approval!.initial).toBe(true); expect(has(b.folder, 'CLAUDE.md')).toBe(false);
    await expect(b.answerApproval(b.approval!.id, false)).rejects.toThrow();
    must(await b.answerApproval(b.approval!.id, true), 'idle', b);
    expect(get(b.folder, 'CLAUDE.md')).toContain('custom');
  });
});

describe.concurrent('setup', () => {
  it('gives clear errors', async () => {
    const w = world();
    await expect(SyncEngine.open({ folder: w.dir('b'), name: 'B', repo: w.bare, role: 'join' })).rejects.toThrow(/still empty/);
    await expect(SyncEngine.open({ folder: w.dir('zz'), name: 'B', role: 'open' })).rejects.toThrow(/not set up/);
    put(w.dir('full'), 'x', 'x');
    await expect(SyncEngine.open({ folder: w.dir('full'), name: 'B', repo: w.bare, role: 'join' })).rejects.toThrow(/not empty/);
  });
  it('locks the folder to one app', async () => {
    const { a, A } = await pair();
    const release = a.store.lock();
    const again = await SyncEngine.open({ folder: A, name: 'Ana', role: 'open' });
    expect(() => again.store.lock()).toThrow(/already open/);
    release(); again.store.lock()();
    // After a crash the file stays, and its number may now belong to another program.
    const file = join(a.store.dir, 'lock'); writeFileSync(file, String(process.pid));
    expect(() => again.store.lock()).toThrow(/already open/);
    utimesSync(file, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000)); again.store.lock()();
  });
});
