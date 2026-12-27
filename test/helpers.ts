import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SyncEngine } from '../src/sync.js';

export const sh = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=Raw', '-c', 'user.email=raw@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();

export function world(): { root: string; bare: string; dir: (n: string) => string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hivemind-')));
  const bare = join(root, 'hub.git');
  mkdirSync(bare);
  sh(bare, 'init', '-q', '--bare', '-b', 'main');
  return { root, bare, dir: (n) => join(root, n) };
}

export const put = (folder: string, path: string, text: string): void => {
  mkdirSync(dirname(join(folder, path)), { recursive: true });
  writeFileSync(join(folder, path), text);
};
export const get = (folder: string, path: string): string => readFileSync(join(folder, path), 'utf8').replace(/\r\n/g, '\n');
export const has = (folder: string, path: string): boolean => existsSync(join(folder, path));

/** Host "ana" and guest "ben" on one bare repo. */
export async function pair(files: Record<string, string> = {}) {
  const w = world();
  mkdirSync(w.dir('a'));
  for (const [p, t] of Object.entries(files)) put(w.dir('a'), p, t);
  const a = await SyncEngine.open({ folder: w.dir('a'), name: 'Ana', repo: w.bare, role: 'host' });
  must(await a.sync(), 'idle', a);
  const b = await SyncEngine.open({ folder: w.dir('b'), name: 'Ben', repo: w.bare, role: 'join' });
  must(await b.sync(), 'idle', b);
  return { ...w, a, b, A: a.folder, B: b.folder };
}

/** A plain clone, standing in for someone who bypasses HiveMind. */
export function rogue(w: { root: string; bare: string }): string {
  const dir = join(w.root, `rogue${Math.random().toString(36).slice(2)}`);
  sh(w.root, 'clone', '-q', w.bare, dir);
  return dir;
}

export function must(got: string, want: string, e: SyncEngine): void {
  if (got !== want) throw new Error(`expected ${want}, got ${got}: ${e.info.message}`);
}

export async function until(check: () => boolean | Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  // Git takes a file away for a moment when it puts a new version there.
  const now = async (): Promise<boolean> => { try { return await check(); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e; } };
  while (!(await now())) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
