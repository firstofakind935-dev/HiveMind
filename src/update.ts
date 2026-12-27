import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Git } from './git.js';
import type { UpdateState } from './shared/types.js';
import { errorText } from './util.js';

const REPO = 'https://github.com/firstofakind935-dev/HiveMind.git';
export const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;

export function newer(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number)) as [number[], number[]];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
  return false;
}

interface UpdaterOptions { home: string; version: string; base: number; repo?: string }

/**
 * Gets new versions with Git and the user's own GitHub login. The repo keeps the newest release, ready to run, in its
 * "update" folder. We put it in <home>/updates/versions/<version>, and installer/shell/boot.cjs starts the newest one.
 */
export class Updater extends EventEmitter {
  private status: UpdateState['status'] = 'idle';
  private problem = '';
  private found: { version: string; commit: string } | null = null;
  private readonly dir: string;
  private working: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: UpdaterOptions) { super(); this.dir = join(options.home, 'updates'); }

  state(): UpdateState { return { version: this.options.version, status: this.status, found: this.found?.version ?? null, problem: this.problem }; }
  private set(status: UpdateState['status'], problem = ''): void { this.status = status; this.problem = problem; this.emit('change'); }
  private one<T>(job: () => Promise<T>): Promise<T> { const next = this.working.then(job); this.working = next.catch(() => undefined); return next; }

  /** A quiet check never opens a login window and never complains. */
  check(quiet: boolean): Promise<void> {
    return this.one(async () => {
      const before = this.status;
      if (!quiet) this.set('checking');
      try {
        const git = await this.store();
        await git.run(['fetch', '--quiet', '--no-tags', '--depth=1', this.options.repo ?? REPO, '+refs/heads/main:refs/heads/main'],
          quiet ? { timeoutMs: 60_000, env: { GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' } } : { timeoutMs: 300_000 });
        const commit = await git.text(['rev-parse', '--verify', 'refs/heads/main']);
        const text = await git.run(['show', `${commit}:update/package.json`], { allowFail: true });
        const about = text.code === 0 ? JSON.parse(text.stdout.toString('utf8')) as { version?: unknown; base?: unknown } : {};
        if (typeof about.version !== 'string' || !VERSION.test(about.version) || !newer(about.version, this.options.version)) { this.found = null; this.set(quiet ? 'idle' : 'latest'); return; }
        this.found = { version: about.version, commit };
        this.set(typeof about.base === 'number' && about.base <= this.options.base ? 'new' : 'setup');
      } catch (e) {
        if (quiet) { this.set(before, this.problem); return; }
        this.set(this.found ? before : 'idle', explain(errorText(e)));
      }
    });
  }

  /** Puts the new version next to the running one. It counts from the next start. */
  install(): Promise<void> {
    return this.one(async () => {
      const found = this.found;
      if (!found || this.status !== 'new') throw new Error('There is no update to install.');
      const temp = join(this.dir, 'next');
      const versions = join(this.dir, 'versions');
      const target = join(versions, found.version);
      try {
        rmSync(temp, { recursive: true, force: true });
        mkdirSync(temp, { recursive: true }); mkdirSync(versions, { recursive: true });
        const git = await this.store();
        rmSync(join(this.dir, 'repo.git', 'index'), { force: true });
        await git.run(['-c', 'core.autocrlf=false', '-c', 'core.symlinks=false', `--git-dir=${git.folder}`, `--work-tree=${temp}`, 'checkout', '--force', found.commit, '--', 'update']);
        const got = join(temp, 'update');
        const about = JSON.parse(readFileSync(join(got, 'package.json'), 'utf8')) as { version?: unknown };
        if (about.version !== found.version || !existsSync(join(got, 'dist', 'cli.js')) || !existsSync(join(got, 'window.cjs'))) throw new Error('The update is not complete.');
        rmSync(target, { recursive: true, force: true });
        await moveFolder(got, target);
        for (const old of readdirSync(versions)) if (old !== found.version && old !== this.options.version) rmSync(join(versions, old), { recursive: true, force: true });
        this.forgetTries();
      } finally { rmSync(temp, { recursive: true, force: true }); }
    });
  }

  private forgetTries(): void { writeFileSync(join(this.dir, 'tries.json'), '{}'); }

  private async store(): Promise<Git> {
    const folder = join(this.dir, 'repo.git');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const git = new Git(folder);
    if (!existsSync(join(folder, 'HEAD'))) await git.run(['init', '--quiet', '--bare', '--template=', folder]);
    return git;
  }
}

/** Virus scanners on Windows hold new files for a moment. */
export async function moveFolder(from: string, to: string): Promise<void> {
  for (let i = 0; ; i++) {
    try { renameSync(from, to); return; } catch (e) { if (i >= 20) throw e; await new Promise((r) => setTimeout(r, 250)); }
  }
}

function explain(message: string): string {
  if (/not found|403|authentication|could not read (username|password)|terminal prompts|permission denied/i.test(message)) return 'GitHub did not let you in. Log in with an account that can open the HiveMind repo, then check again.';
  if (/resolve host|could not connect|failed to connect|timed out|network/i.test(message)) return 'GitHub could not be reached. Check your internet, then check again.';
  return `The update did not work: ${message}`;
}
