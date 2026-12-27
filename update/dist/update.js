import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Git } from './git.js';
import { errorText } from './util.js';
const REPO = 'https://github.com/firstofakind935-dev/HiveMind.git';
export const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
export function newer(a, b) {
    const [x, y] = [a, b].map((v) => v.split('.').map(Number));
    for (let i = 0; i < 3; i++)
        if (x[i] !== y[i])
            return x[i] > y[i];
    return false;
}
/**
 * Gets new versions with Git and the user's own GitHub login. The repo keeps the newest release, ready to run, in its
 * "update" folder. We put it in <home>/updates/versions/<version>, and installer/shell/boot.cjs starts the newest one.
 */
export class Updater extends EventEmitter {
    options;
    status = 'idle';
    problem = '';
    found = null;
    dir;
    working = Promise.resolve();
    constructor(options) {
        super();
        this.options = options;
        this.dir = join(options.home, 'updates');
    }
    state() { return { version: this.options.version, status: this.status, found: this.found?.version ?? null, problem: this.problem }; }
    set(status, problem = '') { this.status = status; this.problem = problem; this.emit('change'); }
    one(job) { const next = this.working.then(job); this.working = next.catch(() => undefined); return next; }
    /** A quiet check never opens a login window and never complains. */
    check(quiet) {
        return this.one(async () => {
            const before = this.status;
            if (!quiet)
                this.set('checking');
            try {
                const git = await this.store();
                await git.run(['fetch', '--quiet', '--no-tags', '--depth=1', this.options.repo ?? REPO, '+refs/heads/main:refs/heads/main'], quiet ? { timeoutMs: 60_000, env: { GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' } } : { timeoutMs: 300_000 });
                const commit = await git.text(['rev-parse', '--verify', 'refs/heads/main']);
                const text = await git.run(['show', `${commit}:update/package.json`], { allowFail: true });
                const about = text.code === 0 ? JSON.parse(text.stdout.toString('utf8')) : {};
                if (typeof about.version !== 'string' || !VERSION.test(about.version) || !newer(about.version, this.options.version)) {
                    this.found = null;
                    this.set(quiet ? 'idle' : 'latest');
                    return;
                }
                this.found = { version: about.version, commit };
                this.set(typeof about.base === 'number' && about.base <= this.options.base ? 'new' : 'setup');
            }
            catch (e) {
                if (quiet) {
                    this.set(before, this.problem);
                    return;
                }
                this.set(this.found ? before : 'idle', explain(errorText(e)));
            }
        });
    }
    /** Puts the new version next to the running one. It counts from the next start. */
    install() {
        return this.one(async () => {
            const found = this.found;
            if (!found || this.status !== 'new')
                throw new Error('There is no update to install.');
            const temp = join(this.dir, 'next');
            const versions = join(this.dir, 'versions');
            const target = join(versions, found.version);
            try {
                rmSync(temp, { recursive: true, force: true });
                mkdirSync(temp, { recursive: true });
                mkdirSync(versions, { recursive: true });
                const git = await this.store();
                rmSync(join(this.dir, 'repo.git', 'index'), { force: true });
                await git.run(['-c', 'core.autocrlf=false', '-c', 'core.symlinks=false', `--git-dir=${git.folder}`, `--work-tree=${temp}`, 'checkout', '--force', found.commit, '--', 'update']);
                const got = join(temp, 'update');
                const about = JSON.parse(readFileSync(join(got, 'package.json'), 'utf8'));
                if (about.version !== found.version || !existsSync(join(got, 'dist', 'cli.js')) || !existsSync(join(got, 'window.cjs')))
                    throw new Error('The update is not complete.');
                rmSync(target, { recursive: true, force: true });
                await moveFolder(got, target);
                for (const old of readdirSync(versions))
                    if (old !== found.version && old !== this.options.version)
                        rmSync(join(versions, old), { recursive: true, force: true });
                this.forgetTries();
            }
            finally {
                rmSync(temp, { recursive: true, force: true });
            }
        });
    }
    forgetTries() { writeFileSync(join(this.dir, 'tries.json'), '{}'); }
    async store() {
        const folder = join(this.dir, 'repo.git');
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        const git = new Git(folder);
        if (!existsSync(join(folder, 'HEAD')))
            await git.run(['init', '--quiet', '--bare', '--template=', folder]);
        return git;
    }
}
/** Virus scanners on Windows hold new files for a moment. */
export async function moveFolder(from, to) {
    for (let i = 0;; i++) {
        try {
            renameSync(from, to);
            return;
        }
        catch (e) {
            if (i >= 20)
                throw e;
            await new Promise((r) => setTimeout(r, 250));
        }
    }
}
function explain(message) {
    if (/not found|403|authentication|could not read (username|password)|terminal prompts|permission denied/i.test(message))
        return 'GitHub did not let you in. Log in with an account that can open the HiveMind repo, then check again.';
    if (/resolve host|could not connect|failed to connect|timed out|network/i.test(message))
        return 'GitHub could not be reached. Check your internet, then check again.';
    return `The update did not work: ${message}`;
}
