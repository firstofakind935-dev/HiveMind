import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { newer, Updater } from '../src/update.js';
import { put, sh, world } from './helpers.js';

function release(root: string, version: string, base = 1, extra: Record<string, string> = {}): void {
  const files = { 'package.json': JSON.stringify({ version, base }), 'dist/cli.js': `// ${version}\n`, 'window.cjs': 'x\n', 'node_modules/ws/index.js': 'ws\n', ...extra };
  for (const [f, text] of Object.entries(files)) put(root, `code/update/${f}`, text);
  sh(join(root, 'code'), 'add', '-A', '-f'); sh(join(root, 'code'), 'commit', '-qm', version);
}
function setup() {
  const w = world(); put(w.root, 'code/src/private.ts', 'x');
  sh(w.dir('code'), 'init', '-q', '-b', 'main'); sh(w.dir('code'), 'config', 'user.name', 'T'); sh(w.dir('code'), 'config', 'user.email', 't@t');
  const updater = (version: string, base = 1, repo = w.dir('code')) => new Updater({ home: w.dir('home'), version, base, repo });
  return { root: w.root, updater, versions: join(w.dir('home'), 'updates', 'versions') };
}

describe('updates', () => {
  it('compares versions as numbers', () => {
    expect(newer('0.10.0', '0.9.9')).toBe(true); expect(newer('1.0.0', '1.0.0')).toBe(false); expect(newer('0.9.0', '0.10.0')).toBe(false);
  });

  it('finds a newer release, installs it, and drops the ones before', async () => {
    const s = setup(); release(s.root, '0.4.0');
    const a = s.updater('0.3.0');
    await a.check(true); expect(a.state()).toMatchObject({ status: 'new', found: '0.4.0' });
    await a.install();
    expect(readFileSync(join(s.versions, '0.4.0', 'dist', 'cli.js'), 'utf8')).toBe('// 0.4.0\n');
    expect(existsSync(join(s.versions, '0.4.0', 'src'))).toBe(false);
    release(s.root, '0.5.0'); const b = s.updater('0.4.0'); await b.check(false); await b.install();
    release(s.root, '0.6.0'); const c = s.updater('0.5.0'); await c.check(false); await c.install();
    expect([existsSync(join(s.versions, '0.4.0')), existsSync(join(s.versions, '0.5.0')), existsSync(join(s.versions, '0.6.0'))]).toEqual([false, true, true]);
    const d = s.updater('0.6.0'); await d.check(false); expect(d.state()).toMatchObject({ status: 'latest', found: null });
    await expect(d.install()).rejects.toThrow(/no update/);
  });

  it('asks for a new setup file when the window program is too old, and never goes back a version', async () => {
    const s = setup(); release(s.root, '0.4.0', 2);
    const a = s.updater('0.3.0'); await a.check(false); expect(a.state().status).toBe('setup'); await expect(a.install()).rejects.toThrow();
    const b = s.updater('0.5.0', 2); await b.check(false); expect(b.state().status).toBe('latest');
  });

  it('refuses odd versions, and explains a repo it cannot reach only when asked', async () => {
    const s = setup(); release(s.root, '../../evil');
    const a = s.updater('0.3.0'); await a.check(false); expect(a.state().status).toBe('latest');
    const b = s.updater('0.3.0', 1, join(s.root, 'nowhere'));
    await b.check(true); expect(b.state().problem).toBe('');
    await b.check(false); expect(b.state()).toMatchObject({ status: 'idle' }); expect(b.state().problem).not.toBe('');
  });
});
