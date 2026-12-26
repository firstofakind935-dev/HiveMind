import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFileSync, existsSync, lstatSync, rmSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, basename, dirname, join, resolve } from 'node:path';
import type { Approval, ChangeRecord, ConflictFile, SyncInfo, SyncStatus } from './shared/types.js';
import { Git, GitError } from './git.js';
import { blockedReason, foldPath, isProtected, MAX_FILE_BYTES, RECORD_DIR } from './policy.js';
import { buildChangesFile, newRecord, readRecords, recordPath, writeRecord } from './records.js';
import { RelayError, type Relay } from './relay.js';
import { AI_NOTE, INSTRUCTIONS, scaffold } from './scaffold.js';
import { StateStore } from './state.js';
import { errorText, oneLine, showHidden } from './util.js';

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const MARKERS = /^(<{7}|>{7}) /m;
const SHOW_LIMIT = 200_000;

interface TreeEntry { mode: string; blob: string; path: string }

export interface SyncOptions { folder: string; name: string; repo?: string; role: 'host' | 'join' | 'open'; /** Sends through a HiveMind server in place of a Git repo. */ relay?: Relay }

export function checkRepoUrl(url: string): void {
  if (url.startsWith('-') || url.includes('::') || /[\u0000-\u0020]/.test(url.replace(/ /g, 'x'))) throw new Error('That repo address is not valid.');
  if (/^http:/i.test(url)) throw new Error('Use an https or ssh repo address, not http.');
  const userinfo = /^\w+:\/\/([^/@]+)@/.exec(url)?.[1];
  if (userinfo && (userinfo.includes(':') || userinfo.length > 39 || /^(gh[a-z]_|github_pat_|glpat-)/.test(userinfo))) {
    throw new Error('The repo address contains a password or token. Leave it out and log in to Git instead.');
  }
}

/**
 * Keeps one folder in step with the shared repo. All steps run one at a time.
 * Never force pushes, and never merges anything it has not checked.
 */
export class SyncEngine extends EventEmitter {
  info: SyncInfo = { status: 'idle', message: '', unpushed: 0, lastSync: null, skipped: [] };
  approval: Approval | null = null;
  private approvalKeys: string[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private checkedTree: string | null = null;

  private constructor(readonly git: Git, readonly store: StateStore, private readonly relay: Relay | null = null) { super(); }

  get folder(): string { return this.git.folder; }
  private get branch(): string { return this.store.data.branch; }
  private get remoteRef(): string { return `refs/remotes/origin/${this.branch}`; }

  // ---- setup ----------------------------------------------------------------

  static async open(options: SyncOptions): Promise<SyncEngine> {
    const { role, relay } = options;
    const repo = relay?.url ?? options.repo;
    const wanted = resolve(options.folder);
    if (role === 'open' && !existsSync(join(wanted, '.git'))) throw new Error('This folder is not set up yet. Use "hivemind host" or "hivemind join" first.');
    if (role !== 'open') {
      if (!repo) throw new Error('--repo is needed.');
      if (!relay) checkRepoUrl(repo);
      mkdirSync(wanted, { recursive: true });
    }
    const folder = realpathSync(wanted);
    const git = new Git(folder);
    const isRepo = existsSync(join(folder, '.git'));
    if (!isRepo && role === 'join' && readdirSync(folder).length) throw new Error('The folder is not empty. Join with a new, empty folder.');
    if (!isRepo) {
      await git.run(['init', '-q']);
      await git.run(['remote', 'add', 'origin', repo!]);
    }
    const gitDir = await git.text(['rev-parse', '--absolute-git-dir']);
    if (role !== 'open') {
      const origin = await git.run(['remote', 'get-url', 'origin'], { allowFail: true });
      const current = origin.stdout.toString('utf8').trim();
      if (origin.code !== 0) await git.run(['remote', 'add', 'origin', repo!]);
      else if (!sameRepo(current, repo!)) throw new Error('This folder already uses a different Git repo.');
    }
    const known = StateStore.exists(gitDir);
    if (role === 'open' && !known) throw new Error('This folder is not set up yet. Use "hivemind host" or "hivemind join" first.');
    const branch = known ? '' : relay ? await localBranch(git) ?? 'main' : await pickBranch(git);
    const store = new StateStore(gitDir, options.name, branch, relay?.member);
    if (relay && store.data.relay?.group !== relay.group) store.update({ relay: { group: relay.group, member: relay.member, seq: 0, tip: null }, joined: null, hostCode: null });
    const name = oneLine(options.name || store.data.name, 40).replace(/[<>]/g, '');
    if (!name) throw new Error('--name is needed.');
    const email = (await git.run(['config', 'user.email'], { allowFail: true })).stdout.toString('utf8').trim();
    git.identity = { name, email: email || `${store.data.userId}@hivemind.invalid` };
    const engine = new SyncEngine(git, store, relay ?? null);
    await engine.prepare(role, name, known);
    return engine;
  }

  private async prepare(role: SyncOptions['role'], name: string, known: boolean): Promise<void> {
    const { git } = this;
    const defaults = await Promise.all(([['INSTRUCTIONS.md', INSTRUCTIONS], ['CLAUDE.md', AI_NOTE], ['AGENTS.md', AI_NOTE]] as const)
      .map(async ([path, text]) => `${path}:${await git.text(['hash-object', '--stdin'], { input: text })}`));
    const head = await git.sha('HEAD');
    if (head) {
      const at = await git.text(['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFail: true });
      if (at !== this.branch) throw new Error(`This folder is on another Git branch. Switch to "${this.branch}" and try again.`);
    } else {
      await git.run(['symbolic-ref', 'HEAD', `refs/heads/${this.branch}`]);
      if (role !== 'open') {
        const remote = await this.fetch();
        if (remote === 'failed') throw new Error(relayless(this.relay, `Can't reach the repo. ${this.info.message}`, this.info.message));
        const hasRemote = await git.sha(this.remoteRef);
        if (!hasRemote && role === 'join') throw new Error('The repo is still empty. The host has to run "hivemind host" first.');
        if (hasRemote && role === 'host' && readdirSync(this.folder).some((f) => f !== '.git')) {
          throw new Error('Both the folder and the repo already have files. Use an empty folder, or an empty repo.');
        }
      }
    }
    this.store.update({ name, trusted: [...new Set([...this.store.data.trusted, ...defaults])] });
    const exclude = join(dirname(this.store.dir), 'info', 'exclude');
    mkdirSync(dirname(exclude), { recursive: true });
    if (!known) appendFileSync(exclude, '\n/CHANGES.md\nnode_modules/\n.env\n.env.*\n.claude/\n.codex/\n.mcp.json\n');
    const emptyRepo = !(await git.sha('HEAD')) && !(await git.sha(this.remoteRef));
    if (role === 'host' && (emptyRepo || (await git.sha('HEAD')))) scaffold(this.folder);
    this.setStatus('idle');
  }

  // ---- queue and status -----------------------------------------------------

  /** Runs one job at a time. */
  exclusive<T>(job: () => Promise<T>): Promise<T> {
    const next = this.queue.then(job, job);
    this.queue = next.catch(() => undefined);
    return next;
  }

  fail(e: unknown): void { this.setStatus('error', errorText(e)); }

  private setStatus(status: SyncStatus, message = ''): void {
    this.info = { ...this.info, status, message };
    this.emit('change');
  }

  // ---- main loop ------------------------------------------------------------

  /** Saves my edits, pulls, merges, pushes. Resolves with the outcome; problems land in `info`. */
  sync(): Promise<SyncStatus> { return this.exclusive(() => this.syncNow()); }

  private async syncNow(): Promise<SyncStatus> {
    try {
      if (!existsSync(this.folder)) throw new Error('The project folder is gone. Did it move, or get a new name? Put it back, or wait a minute and open it again from its new place.');
      if (await this.inMerge()) { this.setStatus('conflict', 'Two people changed the same lines.'); return 'conflict'; }
      this.setStatus('syncing');
      try { await this.commitManual(); } catch (e) { this.setWaiting(true); throw e; }
      const result = await this.exchange();
      if (await this.git.sha('HEAD')) buildChangesFile(this.folder, readRecords(this.folder));
      await this.countUnpushed();
      if (result === 'idle') this.info.lastSync = new Date().toISOString();
      this.setStatus(result, result === 'idle' ? '' : this.info.message);
      return result;
    } catch (e) {
      await this.countUnpushed().catch(() => undefined);
      this.fail(e);
      return 'error';
    }
  }

  private async exchange(): Promise<SyncStatus> {
    for (let attempt = 0; attempt < 8; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, Math.random() * 250 * attempt));
      const fetched = await this.fetch();
      if (fetched === 'failed') return this.info.status === 'error' ? 'error' : 'offline';
      const merged = await this.integrate();
      if (merged !== 'idle') return merged;
      const head = await this.git.sha('HEAD');
      if (!head || head === (await this.git.sha(this.remoteRef))) return 'idle';
      const bad = await this.outgoingProblem();
      if (bad) { this.info.message = bad; return 'blocked'; }
      if (this.relay) {
        try { if (await this.relay.push(this.git, this.store, this.remoteRef, head) === 'behind') continue; } catch (e) { return this.explainRelay(e); }
        this.emit('pushed', head);
        return 'idle';
      }
      const push = await this.git.run(['push', '--porcelain', 'origin', `${head}:refs/heads/${this.branch}`], { allowFail: true });
      if (push.code === 0) {
        await this.git.run(['update-ref', this.remoteRef, head]);
        this.emit('pushed', head);
        return 'idle';
      }
      const said = `${push.stdout.toString('utf8')}\n${push.stderr}`;
      const raced = /\[rejected\]|non-fast-forward|fetch first|cannot lock ref|failed to update ref|incorrect old value/i.test(said);
      if (!raced) return this.explain(push.stderr || said);
    }
    this.info.message = 'The repo is busy. Your work is saved here and will be sent soon.';
    return 'offline';
  }

  private explain(stderr: string): SyncStatus {
    const detail = oneLine(stderr.split('\n').find((l) => /fatal|error|denied/i.test(l)) ?? stderr, 300);
    const login = /authentication failed|could not read (username|password)|permission denied|terminal prompts disabled|repository not found|access denied|\b403\b|host key verification/i.test(stderr);
    const refused = /remote rejected|protected branch|pre-receive|hook declined/i.test(stderr);
    if (login) this.info.message = `Git could not log in to the repo. Log in to Git on this PC, then sync again. (${detail})`;
    else if (refused) this.info.message = `The repo refused the push. Your work is saved here. (${detail})`;
    else this.info.message = `Can't reach the repo. Your work is saved here and will be sent later. (${detail})`;
    this.info.status = login || refused ? 'error' : 'offline';
    return this.info.status;
  }

  private explainRelay(e: unknown): SyncStatus {
    if (!(e instanceof RelayError)) throw e;
    this.info.message = e.message;
    this.info.status = e.final ? 'error' : 'offline';
    return this.info.status;
  }

  private async fetch(): Promise<'ok' | 'failed'> {
    if (this.relay) {
      try { await this.relay.pull(this.git, this.store, this.remoteRef); return 'ok'; } catch (e) { this.explainRelay(e); return 'failed'; }
    }
    const r = await this.git.run(['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', 'origin', `+refs/heads/${this.branch}:${this.remoteRef}`], { allowFail: true });
    if (r.code === 0 || /couldn't find remote ref/i.test(r.stderr)) return 'ok';
    this.explain(r.stderr);
    return 'failed';
  }

  private async countUnpushed(): Promise<void> {
    const [head, remote] = [await this.git.sha('HEAD'), await this.git.sha(this.remoteRef)];
    if (!head || head === remote) { this.info.unpushed = 0; return; }
    const range = remote ? `${this.remoteRef}..HEAD` : 'HEAD';
    this.info.unpushed = Number(await this.git.text(['rev-list', '--count', range]));
  }

  // ---- saving local work ----------------------------------------------------

  /** Some of my files are not saved yet, so Git has no copy of them. Kept in the state, because a restart must not forget it. */
  get waiting(): boolean { return this.store.data.waiting; }
  private setWaiting(waiting: boolean): void { if (waiting !== this.waiting) this.store.update({ waiting }); }

  /** Stages every file that may sync. Returns the staged paths. */
  private async stage(run = false): Promise<string[]> {
    const candidates = new Set(await this.git.list(['ls-files', '-z', '-m', '-d', '-o', '--exclude-standard']));
    const tracked = new Map((candidates.size ? await this.git.list(['ls-files', '-z']) : []).map((p) => [foldPath(p), p]));
    const skipped: SyncInfo['skipped'] = [];
    const add: string[] = [];
    // The server takes only so much at once, so the rest waits for the next sync.
    // Files the team already has go first, then small ones, so code and text rarely wait.
    // shortcut: files staged or saved by hand with Git are not held back, so more than 250 MB of those still gets stuck.
    // Small steps, so one also gets through on a slow line before the time is up. What an AI did stays together if it can.
    let left = this.relay && candidates.size ? Math.min(this.relay.maxSend, run ? Infinity : 64 * 1024 * 1024) - await unsentBytes(this.git, await this.git.sha(this.remoteRef)) : Infinity;
    const known = new Set(tracked.values());
    let waiting = false;
    const files = [...candidates].map((path) => ({ path, size: this.sizeOf(path) }));
    for (const { path, size } of files.sort((a, b) => Number(known.has(b.path)) - Number(known.has(a.path)) || a.size - b.size)) {
      const problem = this.localProblem(path, tracked);
      const waits = !problem && size > 0 && size > left;
      if (waits) waiting = true;
      if (problem || waits) skipped.push({ path, reason: problem ?? 'waits until the changes before it are sent' });
      else { add.push(path); tracked.set(foldPath(path), path); left -= size; }
    }
    this.info.skipped = skipped.slice(0, 100);
    if (add.length) await this.git.run(['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: add.join('\0') });
    this.setWaiting(waiting);
    // The user may have staged something by hand.
    const range = (await this.git.sha('HEAD')) ?? EMPTY_TREE;
    const staged = parseRaw(await this.git.list(['diff-index', '--cached', '--raw', '-z', '--no-renames', '--abbrev=40', range]));
    const bad = staged.filter((e) => e.mode !== '000000' && (entryProblem(e.mode, e.path) !== null));
    if (bad.length) {
      await this.git.run((await this.git.sha('HEAD'))
        ? ['reset', '-q', '--pathspec-from-file=-', '--pathspec-file-nul']
        : ['rm', '-q', '--cached', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: bad.map((e) => e.path).join('\0') });
    }
    const badPaths = new Set(bad.map((e) => e.path));
    return staged.map((e) => e.path).filter((p) => !badPaths.has(p));
  }

  private sizeOf(path: string): number { try { return lstatSync(join(this.folder, path)).size; } catch { return 0; /* deleted */ } }

  private localProblem(path: string, tracked: Map<string, string>): string | null {
    if (path.endsWith('/')) return 'it is a separate Git repo';
    const reason = blockedReason(path);
    if (reason) return reason;
    try {
      const st = lstatSync(join(this.folder, path));
      if (st.isSymbolicLink()) return 'links never sync';
      if (!st.isFile()) return 'not a normal file';
      if (st.size > MAX_FILE_BYTES) return 'bigger than 50 MB';
      const same = tracked.get(foldPath(path));
      if (same !== undefined && same !== path && existsSync(join(this.folder, same))) return `same name as ${same} apart from capitals`;
    } catch { /* deleted files may sync */ }
    return null;
  }

  private async commitManual(): Promise<void> {
    // A folder that is still waiting for its first pull has nothing of its own yet.
    if (!(await this.git.sha('HEAD')) && (await this.git.sha(this.remoteRef))) return;
    const staged = await this.stage();
    const files = staged.filter((p) => !p.startsWith(RECORD_DIR + '/'));
    if (!files.length) {
      if (staged.length) await this.git.run(['commit', '-q', '-m', 'Save change records']);
      return;
    }
    const { name, userId } = this.store.data;
    await this.commitWith(newRecord({
      user: name, userId, kind: 'manual', ai: null, prompt: null, status: 'done',
      summary: `Edited ${files.length === 1 ? files[0] : `${files.length} files`} by hand`, files: files.slice(0, 1000),
    }));
  }

  private async commitWith(record: ChangeRecord, extra: string[] = []): Promise<void> {
    writeRecord(this.folder, record);
    const author = record.ai ? `${record.user}/${record.ai}` : record.user;
    try {
      await this.git.run(['add', '--', recordPath(record.id)]);
      await this.git.run(['commit', '-q', ...extra, '-F', '-', '--cleanup=verbatim'], { input: `[${author}] ${oneLine(record.summary, 90) || record.kind}\n` });
    } catch (e) {
      // The next sync saves the files with a new record. Two records in one commit can't be undone.
      rmSync(join(this.folder, recordPath(record.id)), { force: true });
      throw e;
    }
    buildChangesFile(this.folder, readRecords(this.folder));
  }

  /** Saves what an AI run did, as one commit with its record. */
  commitRun(record: Omit<ChangeRecord, 'id' | 'time' | 'files'>): Promise<ChangeRecord | null> {
    return this.exclusive(async () => {
      const files = (await this.stage(true)).filter((p) => !p.startsWith(RECORD_DIR + '/'));
      if (!files.length && record.status === 'failed') return null;
      const full = newRecord({ ...record, files: files.slice(0, 1000) });
      await this.commitWith(full);
      return full;
    });
  }

  // ---- taking in other people's work ----------------------------------------

  private async tree(commit: string): Promise<TreeEntry[]> {
    return (await this.git.list(['ls-tree', '-r', '-z', '--full-tree', commit])).map((line) => {
      const tab = line.indexOf('\t');
      const [mode, , blob] = line.slice(0, tab).split(' ');
      return { mode: mode!, blob: blob!, path: line.slice(tab + 1) };
    });
  }

  private async incomingProblem(remote: string): Promise<string | null> {
    if (this.checkedTree === remote) return null;
    const problems = treeProblems(await this.tree(remote));
    if (!problems.length) { this.checkedTree = remote; return null; }
    const list = problems.slice(0, 5).map((p) => `${showHidden(p.path)} (${p.reason})`).join(', ');
    return `Pull refused. The shared repo has files that must not sync: ${list}${problems.length > 5 ? ` and ${problems.length - 5} more` : ''}. Someone has to remove them from the repo.`;
  }

  private async outgoingProblem(): Promise<string | null> {
    const known = await this.git.sha(this.remoteRef);
    // Look at every commit, not only the last one: history gets pushed too.
    const lines = await this.git.list(['log', '-m', '--raw', '-z', '--no-renames', '--abbrev=40', '--format=', ...(known ? [`${known}..HEAD`] : ['HEAD'])]);
    const bad = parseRaw(lines).filter((e) => e.mode !== '000000').map((e) => ({ path: e.path, reason: entryProblem(e.mode, e.path) })).filter((e) => e.reason);
    const all = [...bad, ...treeProblems(await this.tree('HEAD'))];
    if (!all.length) return null;
    return `Push stopped. A saved commit holds something that must not sync: ${showHidden(all[0]!.path)} (${all[0]!.reason}). Take it out of your Git history, then sync again.`;
  }

  private async integrate(): Promise<SyncStatus> {
    const remote = await this.git.sha(this.remoteRef);
    const head = await this.git.sha('HEAD');
    if (!remote || remote === head || (head && (await this.git.ok(['merge-base', '--is-ancestor', remote, head])))) { this.approval = null; return 'idle'; }
    const problem = await this.incomingProblem(remote);
    if (problem) {
      this.approval = null;
      this.info.message = problem;
      return 'blocked';
    }

    const rejected = await this.reviewProtected(head, remote);
    if (this.approval) { this.info.message = 'Instruction files changed. Look at them before they come in.'; return 'approval'; }

    const inWay = await this.untrackedInWay(head, remote);
    if (inWay) { this.info.message = `${inWay} is on your PC but not synced yet, and a teammate changed or added a file with that name. Rename yours, then sync again.`; return 'blocked'; }

    if (!head) {
      await this.git.run(['reset', '-q', '--hard', remote]);
      return 'idle';
    }
    const message = `Merge teammates' work into ${this.store.data.name}'s copy`;
    const merge = await this.git.run(['merge', '--no-edit', '--no-stat', '-q', ...(rejected.length ? ['--no-ff', '--no-commit'] : []), '-m', message, remote], { allowFail: true });
    if (rejected.length && (await this.inMerge())) {
      await this.keepMine(head, rejected);
      if (!(await this.unmerged()).size) { await this.git.run(['commit', '-q', '--no-edit']); return 'idle'; }
    } else if (merge.code === 0) return 'idle';
    const files = [...(await this.unmerged()).keys()];
    if (!files.length) {
      if (await this.inMerge()) await this.git.run(['merge', '--abort'], { allowFail: true });
      throw new GitError(`Could not merge: ${oneLine(merge.stderr || merge.stdout.toString('utf8'), 300)}`);
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    await this.git.run(['update-ref', `refs/hivemind/backup/${stamp}-mine`, head]);
    await this.git.run(['update-ref', `refs/hivemind/backup/${stamp}-theirs`, remote]);
    this.store.update({ conflictFiles: files });
    this.info.message = 'Two people changed the same lines.';
    return 'conflict';
  }

  /** Puts instruction files that need a yes in `approval`. Returns those the user said no to. */
  private async reviewProtected(head: string | null, remote: string): Promise<string[]> {
    const pick = async (c: string | null): Promise<Map<string, string>> =>
      new Map(c ? (await this.tree(c)).filter((e) => isProtected(e.path)).map((e) => [e.path, e.blob]) : []);
    const baseSha = head ? (await this.git.text(['merge-base', head, remote], { allowFail: true })).split('\n')[0] || null : null;
    const [base, mine, theirs] = [await pick(baseSha), await pick(head), await pick(remote)];
    const trusted = new Set(this.store.data.trusted);
    const files: Approval['files'] = [];
    const keys: string[] = [];
    const rejected: string[] = [];
    for (const path of new Set([...base.keys(), ...theirs.keys()])) {
      const now = theirs.get(path) ?? 'gone';
      if (now === (base.get(path) ?? 'gone') || now === (mine.get(path) ?? 'gone')) continue;
      const key = `${path}:${now}`;
      if (trusted.has(`no:${key}`)) { rejected.push(path); continue; }
      if (trusted.has(key)) continue;
      const diff = await this.git.text(['diff', '--text', '--no-ext-diff', '--no-textconv', '--no-renames', baseSha ?? EMPTY_TREE, remote, '--', path]);
      const author = await this.git.text(['log', '-1', '--format=%an', remote, '--', path], { allowFail: true });
      files.push({ path: showHidden(path), author: oneLine(author, 60) || 'unknown', diff: showHidden(diff) });
      keys.push(key);
    }
    // Set once at the end, so an open question stays on screen while this looks again.
    if (!files.length) this.approval = null;
    else {
      this.approval = { id: createHash('sha256').update(keys.join('\n')).digest('hex').slice(0, 24), initial: !head, files };
      this.approvalKeys = keys;
    }
    return rejected;
  }

  /** Answers for exactly the versions shown. A newer version asks again. */
  answerApproval(id: string, accept: boolean): Promise<SyncStatus> {
    return this.exclusive(async () => {
      if (!this.approval || this.approval.id !== id) throw new Error('These files changed again. Look at the new version.');
      if (!accept && this.approval.initial) throw new Error('You need these files to get the project.');
      const add = this.approvalKeys.map((k) => (accept ? k : `no:${k}`));
      const drop = new Set(this.approvalKeys.map((k) => (accept ? `no:${k}` : k)));
      this.store.update({ trusted: [...this.store.data.trusted.filter((k) => !drop.has(k)), ...add].slice(-500) });
      return this.syncNow();
    });
  }

  private async keepMine(head: string, paths: string[]): Promise<void> {
    for (const path of paths) {
      if (await this.git.ok(['cat-file', '-e', `${head}:${path}`])) await this.git.run(['checkout', '-q', head, '--', path]);
      else await this.git.run(['rm', '-q', '-f', '--ignore-unmatch', '--', path]);
    }
  }

  /** Git would silently replace ignored files, and refuses to merge over a file that still waits to be saved. So look first. */
  private async untrackedInWay(head: string | null, remote: string): Promise<string | null> {
    const mine = new Set((head ? await this.git.list(['ls-files', '-z']) : []).map(foldPath));
    const base = head ? (await this.git.text(['merge-base', head, remote], { allowFail: true })).split('\n')[0] || EMPTY_TREE : EMPTY_TREE;
    const unsaved = head ? await this.git.list(['ls-files', '-z', '-m']) : [];
    if (unsaved.length) {
      const theirs = new Set(await this.git.list(['diff-tree', '-r', '-z', '--name-only', '--no-renames', base, remote]));
      const both = unsaved.find((p) => theirs.has(p));
      if (both) return both;
    }
    for (const path of await this.git.list(['diff-tree', '-r', '-z', '--name-only', '--no-renames', '--diff-filter=A', base, remote])) {
      if (mine.has(foldPath(path))) continue;
      const parts = path.split('/');
      for (let i = 1; i <= parts.length; i++) {
        const part = parts.slice(0, i).join('/');
        let st;
        try { st = lstatSync(join(this.folder, part)); } catch { break; }
        if (st.isSymbolicLink() || (i === parts.length) || !st.isDirectory()) {
          // A tracked file turning into a folder is git's business.
          if (!mine.has(foldPath(part))) return part;
          break;
        }
      }
    }
    return null;
  }

  /** Deletes the group, and makes this a project of its own again. */
  leaveGroup(): Promise<void> {
    return this.exclusive(async () => {
      if (await this.inMerge()) throw new Error('Settle the conflict first.');
      await this.relay!.erase();
      this.store.update({ relay: null });
      await this.git.run(['remote', 'remove', 'origin']);
      await this.git.run(['update-ref', '-d', this.remoteRef]);
    });
  }

  // ---- conflicts ------------------------------------------------------------

  async projectName(): Promise<string> {
    const url = await this.git.text(['remote', 'get-url', 'origin'], { allowFail: true });
    if (this.relay || isAbsolute(url)) return oneLine(basename(this.folder), 60); // history on this PC: its name means nothing to the user
    return oneLine(normalizeUrl(url).split(/[/:]/).pop() ?? '', 60) || basename(this.folder);
  }

  async inMerge(): Promise<boolean> { return existsSync(join(dirname(this.store.dir), 'MERGE_HEAD')); }

  /** A sync saves nothing during a conflict, so Git has no copy of what I changed in other files since then. */
  async editedInConflict(): Promise<boolean> {
    const open = await this.unmerged();
    return (await this.git.list(['ls-files', '-z', '-m', '-d', '-o', '--exclude-standard'])).some((p) => !open.has(p) && !this.localProblem(p, new Map()));
  }

  private async unmerged(): Promise<Map<string, Map<number, string>>> {
    const map = new Map<string, Map<number, string>>();
    for (const line of await this.git.list(['ls-files', '-u', '-z'])) {
      const tab = line.indexOf('\t');
      const [, blob, stage] = line.slice(0, tab).split(' ');
      const path = line.slice(tab + 1);
      if (!map.has(path)) map.set(path, new Map());
      map.get(path)!.set(Number(stage), blob!);
    }
    return map;
  }

  async conflict(): Promise<ConflictFile[] | null> {
    if (!(await this.inMerge())) return null;
    const open = await this.unmerged();
    const paths = [...new Set([...this.store.data.conflictFiles, ...open.keys()])];
    const files: ConflictFile[] = [];
    for (const path of paths) {
      const stages = open.get(path);
      const side = async (ref: string, stage: number): Promise<Buffer | null> => {
        const spec = stages ? stages.get(stage) : `${ref}:${path}`;
        if (!spec) return null;
        const r = await this.git.run(['cat-file', 'blob', spec], { allowFail: true });
        return r.code === 0 ? r.stdout : null;
      };
      const mine = await side('HEAD', 2);
      const theirs = await side('MERGE_HEAD', 3);
      let current: Buffer | null = null;
      try { current = readFileSync(join(this.folder, path)); } catch { /* deleted */ }
      const binary = [mine, theirs].some((b) => b?.subarray(0, 8000).includes(0) ?? false);
      const show = (b: Buffer | null): string | null => (b === null ? null : binary ? `Binary file, ${b.length} bytes` : b.toString('utf8').slice(0, SHOW_LIMIT));
      files.push({
        path, resolved: !stages, binary, mine: show(mine), theirs: show(theirs), current: show(current),
        hasMarkers: !binary && current !== null && MARKERS.test(current.toString('utf8')),
      });
    }
    return files;
  }

  resolve(path: string, choice: 'mine' | 'theirs' | 'current' | 'text', text?: string): Promise<void> {
    return this.exclusive(async () => {
      if (!(await this.inMerge())) throw new Error('There is no conflict now.');
      const stages = (await this.unmerged()).get(path);
      if (!stages) throw new Error('That file is already settled.');
      const file = join(this.folder, path);
      if (choice === 'mine' || choice === 'theirs') {
        if (stages.has(choice === 'mine' ? 2 : 3)) {
          await this.git.run(['checkout', '-q', choice === 'mine' ? '--ours' : '--theirs', '--', path]);
          await this.git.run(['add', '-f', '--', path]);
        } else await this.git.run(['rm', '-q', '-f', '--', path]);
      } else {
        if (choice === 'text') {
          if (typeof text !== 'string') throw new Error('No text given.');
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, text);
        }
        if (existsSync(file)) {
          if (MARKERS.test(readFileSync(file, 'utf8'))) throw new Error('The file still has conflict marks (<<<<<<< or >>>>>>>).');
          await this.git.run(['add', '-f', '--', path]);
        } else await this.git.run(['rm', '-q', '-f', '--', path]);
      }
      this.emit('change');
    });
  }

  finishConflict(helper?: { ai: string; prompt: string; summary: string }): Promise<SyncStatus> {
    return this.exclusive(async () => {
      if (!(await this.inMerge())) throw new Error('There is no conflict now.');
      if ((await this.unmerged()).size) throw new Error('Settle every file first.');
      await this.stage();
      await this.git.run(['commit', '-q', '--no-edit']);
      const { name, userId, conflictFiles } = this.store.data;
      await this.commitWith(newRecord({
        user: name, userId, kind: 'conflict', ai: helper?.ai ?? null, prompt: helper?.prompt ?? null, status: 'done',
        summary: `Settled a conflict in ${conflictFiles.join(', ') || 'the merge'}${helper ? `. ${helper.summary}` : ''}`, files: conflictFiles,
      }));
      this.store.update({ conflictFiles: [] });
      return this.syncNow();
    });
  }

  // ---- change list ----------------------------------------------------------

  records(): ChangeRecord[] { return readRecords(this.folder); }

  /** Records that arrived after a commit. */
  async recordsSince(commit: string | null): Promise<ChangeRecord[]> {
    if (commit && commit === (await this.git.sha('HEAD'))) return [];
    if (!commit || !(await this.git.sha(commit)) || !(await this.git.sha('HEAD'))) return this.records();
    const names = await this.git.list(['diff', '--name-only', '-z', '--no-renames', '--diff-filter=A', commit, 'HEAD', '--', RECORD_DIR]);
    return readRecords(this.folder, new Set(names.map((n) => n.slice(RECORD_DIR.length + 1, -5))));
  }

  private async recordCommit(id: string): Promise<{ commit: string; files: string[] } | null> {
    if (blockedReason(recordPath(id))) return null;
    const commit = await this.git.text(['log', '--no-merges', '--diff-filter=A', '-1', '--format=%H', 'HEAD', '--', recordPath(id)], { allowFail: true });
    if (!commit) return null;
    const all = await this.git.list(['diff-tree', '--root', '-r', '-z', '--name-only', '--no-commit-id', '--no-renames', commit]);
    const files = all.filter((p) => !p.startsWith(RECORD_DIR + '/'));
    // A fresh start saves old records together with the whole project. Undoing one of them would take everything away.
    if (all.length - files.length > 1) return null;
    return { commit, files };
  }

  async diff(id: string): Promise<{ diff: string; undoable: boolean }> {
    const found = await this.recordCommit(id);
    if (!found) return { diff: '', undoable: false };
    if (!found.files.length) return { diff: '', undoable: false };
    const out: string[] = [];
    let size = 0;
    for (const path of found.files) {
      if (size > 1_000_000) { out.push(`\n… ${found.files.length - out.length} more files not shown`); break; }
      const part = await this.git.text(['show', '--format=', '--no-ext-diff', '--no-textconv', '--no-renames', found.commit, '--', path]);
      out.push(part.length > 200_000 ? part.slice(0, 200_000) + '\n… cut' : part);
      size += part.length;
    }
    return { diff: showHidden(out.join('\n')), undoable: true };
  }

  undo(id: string): Promise<SyncStatus> {
    return this.exclusive(async () => {
      if (await this.inMerge()) throw new Error('Settle the conflict first.');
      const found = await this.recordCommit(id);
      const original = this.records().find((r) => r.id === id);
      if (!found || !found.files.length || !original) throw new Error('This change has nothing to undo.');
      await this.commitManual();
      const revert = await this.git.run(['revert', '--no-commit', found.commit], { allowFail: true });
      const cancel = async (why: string): Promise<never> => {
        await this.git.run(['reset', '-q', '--merge', 'HEAD']);
        throw new Error(why);
      };
      if (revert.code !== 0) return cancel('Later work changed the same lines, so this can\'t be undone by itself. Nothing was changed.');
      await this.git.run(['checkout', '-q', 'HEAD', '--', RECORD_DIR]);
      const staged = parseRaw(await this.git.list(['diff-index', '--cached', '--raw', '-z', '--no-renames', '--abbrev=40', 'HEAD']));
      if (!staged.length) return cancel('This change is already undone.');
      if (staged.some((e) => e.mode !== '000000' && entryProblem(e.mode, e.path))) return cancel('Undo would bring back a file that must not sync.');
      const size = staged.reduce((n, e) => n + this.sizeOf(e.path), 0);
      if (this.relay && size > this.relay.maxSend - await unsentBytes(this.git, await this.git.sha(this.remoteRef))) return cancel('This would bring back more than the server takes at once. Nothing was changed.');
      const { name, userId } = this.store.data;
      await this.commitWith(newRecord({
        user: name, userId, kind: 'undo', ai: null, prompt: null, status: 'done',
        summary: `Undid ${original.user}'s change: ${oneLine(original.summary, 200)}`, files: staged.map((e) => e.path),
      }));
      return this.syncNow();
    });
  }

  /** A cheap mark that changes when files on disk change. */
  async editMark(): Promise<string> {
    if (!(await this.git.sha('HEAD')) || (await this.inMerge())) return '';
    const paths = (await this.git.list(['ls-files', '-z', '-m', '-d', '-o', '--exclude-standard'])).filter((p) => !p.endsWith('/') && !blockedReason(p));
    const hash = createHash('sha1');
    let any = false;
    for (const p of paths) {
      try {
        const st = lstatSync(join(this.folder, p));
        if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
        hash.update(`${p}\0${st.size}\0${st.mtimeMs}\n`);
      } catch { hash.update(`${p}\0gone\n`); }
      any = true;
    }
    return any ? hash.digest('hex') : '';
  }
}

function entryProblem(mode: string, path: string): string | null {
  if (mode === '120000') return 'links never sync';
  if (mode === '160000') return 'it is a separate Git repo';
  if (mode !== '100644' && mode !== '100755') return 'not a normal file';
  return blockedReason(path);
}

function treeProblems(entries: TreeEntry[]): { path: string; reason: string }[] {
  const problems: { path: string; reason: string }[] = [];
  const seen = new Map<string, string>();
  for (const e of entries) {
    const reason = entryProblem(e.mode, e.path);
    if (reason) { problems.push({ path: e.path, reason }); continue; }
    // Folders count as well: "Src/a" and "src" can't both exist on Windows or a Mac.
    const parts = e.path.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const real = parts.slice(0, i).join('/');
      const folded = foldPath(real);
      const other = seen.get(folded);
      if (other === undefined) seen.set(folded, real);
      else if (other !== real) { problems.push({ path: e.path, reason: `same name as ${other} apart from capitals` }); break; }
    }
  }
  return problems;
}

/** Reads `--raw -z` output: ":oldmode newmode oldblob newblob status", then the path. */
function parseRaw(parts: string[]): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (let i = 0; i + 1 < parts.length; i++) {
    const head = /^\n*:+(?:\d{6} )*?(\d{6}) (?:[0-9a-f]{40} )*?([0-9a-f]{40}) [A-Z]/.exec(parts[i]!);
    if (head) entries.push({ mode: head[1]!, blob: head[2]!, path: parts[++i]! });
  }
  return entries;
}

export const sameRepo = (a: string, b: string): boolean => normalizeUrl(a) === normalizeUrl(b);
const normalizeUrl = (url: string): string => url.trim().replace(/\\/g, '/').replace(/\/+$/, '').replace(/\.git$/, '');

const relayless = (relay: Relay | null, text: string, own: string): string => (relay ? own : text);

/** The full size of everything the others don't have yet. Git may store less, as a difference to something that is not sent. */
async function unsentBytes(git: Git, sent: string | null): Promise<number> {
  if (!(await git.sha('HEAD'))) return 0;
  const ids = await git.text(['rev-list', '--objects', '--no-object-names', 'HEAD', ...(sent ? [`^${sent}`] : [])]);
  if (!ids) return 0;
  return (await git.text(['cat-file', '--batch-check=%(objectsize)'], { input: `${ids}\n` })).split('\n').reduce((n, size) => n + Number(size), 0);
}

async function localBranch(git: Git): Promise<string | null> {
  const local = await git.text(['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFail: true });
  return local && (await git.sha('HEAD')) ? local : null;
}

async function pickBranch(git: Git): Promise<string> {
  const local = await localBranch(git);
  if (local) return local;
  const remote = await git.run(['ls-remote', '--symref', 'origin', 'HEAD'], { allowFail: true });
  return /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(remote.stdout.toString('utf8'))?.[1] ?? 'main';
}
