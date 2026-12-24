import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { findCommand, scrub } from './util.js';
export class GitError extends Error {
}
/** Settings that keep a repo from running programs or changing how HiveMind reads it. */
const SAFE_CONFIG = [
    'core.hooksPath=/dev/null', 'core.fsmonitor=false', 'core.quotePath=false', 'core.longpaths=true',
    'commit.gpgSign=false', 'merge.directoryRenames=false', 'merge.autoStash=false', 'merge.verifySignatures=false',
    'rerere.enabled=false', 'submodule.recurse=false', 'fetch.recurseSubmodules=false', 'push.followTags=false',
    'gc.auto=0', 'advice.detachedHead=false', 'color.ui=false',
];
export class Git {
    folder;
    identity;
    command = null;
    constructor(folder, identity = null) {
        this.folder = folder;
        this.identity = identity;
    }
    async run(args, options = {}) {
        this.command ??= findCommand('git', this.folder);
        if (!this.command)
            throw new GitError('Git is not installed. Get it from https://git-scm.com and start HiveMind again.');
        const config = [...SAFE_CONFIG];
        if (this.identity)
            config.push(`user.name=${this.identity.name}`, `user.email=${this.identity.email}`);
        const env = {
            ...process.env, LC_ALL: 'C', LANGUAGE: 'C', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file:https:http:ssh',
            GIT_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no', GIT_LITERAL_PATHSPECS: '1', ...options.env,
        };
        // These would point git at another repo or program.
        for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_EXTERNAL_DIFF'])
            delete env[k];
        const full = [...this.command.args, ...config.flatMap((c) => ['-c', c]), ...args];
        const result = await new Promise((resolve, reject) => {
            const child = spawn(this.command.file, full, { cwd: this.folder, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
            const out = [];
            let err = '';
            let timedOut = false;
            const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, options.timeoutMs ?? 120_000);
            child.stdout.on('data', (d) => out.push(d));
            child.stderr.on('data', (d) => { if (err.length < 200_000)
                err += d.toString('utf8'); });
            child.stdin.on('error', () => { });
            child.on('error', (e) => { clearTimeout(timer); reject(new GitError(`Could not run git: ${e.message}`)); });
            child.on('close', (code) => {
                clearTimeout(timer);
                resolve({ code: timedOut ? 124 : code ?? 1, stdout: Buffer.concat(out), stderr: scrub(timedOut ? 'git timed out' : err.trim()) });
            });
            child.stdin.end(options.input ?? '');
        });
        if (result.code !== 0 && !options.allowFail) {
            throw new GitError(`git ${args[0]} failed: ${result.stderr || scrub(result.stdout.toString('utf8').trim()) || `code ${result.code}`}`);
        }
        return result;
    }
    /** undefined means "ask git": linked worktrees and other storage formats. */
    readRef(ref, depth = 0) {
        const dir = join(this.folder, '.git');
        try {
            if (depth > 3 || !statSync(dir).isDirectory() || existsSync(join(dir, 'reftable')))
                return undefined;
            let text = null;
            try {
                text = readFileSync(join(dir, ref), 'utf8').trim();
            }
            catch { /* maybe packed */ }
            if (text !== null) {
                if (/^[0-9a-f]{40}$/.test(text))
                    return text;
                const next = /^ref: (refs\/\S+)$/.exec(text)?.[1];
                return next ? this.readRef(next, depth + 1) : undefined;
            }
            if (ref === 'HEAD')
                return undefined;
            let packed = '';
            try {
                packed = readFileSync(join(dir, 'packed-refs'), 'utf8');
            }
            catch { /* none packed */ }
            const line = packed.split('\n').find((l) => l.endsWith(` ${ref}`));
            return line ? line.slice(0, 40) : null;
        }
        catch {
            return undefined;
        }
    }
    async text(args, options) {
        return (await this.run(args, options)).stdout.toString('utf8').trim();
    }
    /** Splits NUL-separated output, the only form that is safe for odd file names. */
    async list(args, options) {
        return (await this.run(args, options)).stdout.toString('utf8').split('\0').filter(Boolean);
    }
    async ok(args) {
        return (await this.run(args, { allowFail: true })).code === 0;
    }
    /** Commit id for a ref, or null. Reads the ref file when it can, since starting git is slow on Windows. */
    async sha(ref) {
        if (ref === 'HEAD' || ref.startsWith('refs/')) {
            const quick = this.readRef(ref);
            if (quick !== undefined)
                return quick;
        }
        const r = await this.run(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true });
        return r.code === 0 ? r.stdout.toString('utf8').trim() : null;
    }
}
