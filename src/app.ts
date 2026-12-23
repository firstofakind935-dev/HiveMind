import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import type { AiAdapter } from './adapters/types.js';
import type { AiInfo, AppState, ChangeRecord, ConflictFile, ConsoleEvent, ConsoleKind, UiCalls } from './shared/types.js';
import { LiveClient } from './live.js';
import { buildPrompt } from './prompt.js';
import type { SyncEngine } from './sync.js';
import { errorText, newId, oneLine, plainText } from './util.js';

export interface AppOptions {
  engine: SyncEngine;
  adapters: AiAdapter[];
  live?: { mode: 'host' | 'guest'; url: string; address: string; code: string; joinCode: string | null };
  quietMs?: number;
  pollMs?: number;
  pullMs?: number;
}

const MAX_CONSOLE = 1000;
const MAX_PROMPT = 200_000;

/**
 * One person's app. `prompt` is the only thing that starts an AI, and only the local page calls it.
 * Nothing that arrives from the live server or the repo leads there.
 *
 * Events: state, console(event), consoleReset
 */
export class HiveApp extends EventEmitter {
  readonly console: ConsoleEvent[] = [];
  private readonly engine: SyncEngine;
  private readonly live: LiveClient | null;
  private ais: AiInfo[];
  private running: AbortController | null = null;
  private runDone: Promise<void> = Promise.resolve();
  private syncQueued = false;
  private conflict: ConflictFile[] | null = null;
  private fixedBy: { ai: string; prompt: string; summary: string } | null = null;
  private changes: ChangeRecord[] = [];
  private whatsNew: ChangeRecord[] = [];
  private timers: NodeJS.Timeout[] = [];
  private release: (() => void) | null = null;
  private lastMark = '';
  private markSince = 0;
  private stateTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private project = '';

  constructor(private readonly options: AppOptions) {
    super();
    this.engine = options.engine;
    this.ais = options.adapters.map((a) => ({ id: a.id, label: a.label, ready: false, message: 'Checking…', hasSession: !!this.store.data.sessions[a.id] }));
    const l = options.live;
    this.live = l ? new LiveClient(l.url, l.code, this.me) : null;
  }

  private get store() { return this.engine.store; }
  private get me() { return { name: this.store.data.name, userId: this.store.data.userId }; }
  private get adapter(): AiAdapter {
    return this.options.adapters.find((a) => a.id === this.store.data.ai) ?? this.options.adapters[0]!;
  }

  async start(): Promise<void> {
    this.release = this.store.lock();
    this.project = await this.engine.projectName();
    if (!this.store.data.lastSeen) {
      const head = await this.engine.git.sha('HEAD');
      if (head) this.store.update({ lastSeen: head });
    }
    this.engine.on('change', () => { this.tellStatus(); this.changed(); });
    this.engine.on('pushed', () => this.live?.pushed());
    if (this.live) {
      this.live.on('change', () => { this.changed(); });
      this.live.on('console', (e: ConsoleEvent) => this.remember(e));
      this.live.on('history', (events: ConsoleEvent[]) => {
        const ids = new Set(events.map((e) => e.id));
        const mine = this.console.filter((e) => !ids.has(e.id));
        this.console.splice(0, this.console.length, ...events, ...mine);
        this.emit('consoleReset');
        this.tellStatus();
      });
      this.live.on('pull', () => this.requestSync());
      this.live.start();
    }
    void this.checkAis();
    await this.syncAndRefresh();
    const every = (ms: number, job: () => void): void => { const t = setInterval(job, ms); this.timers.push(t); };
    every(this.options.pollMs ?? 3000, () => void this.watchEdits());
    every(this.options.pullMs ?? 60_000, () => { if (this.engine.info.status !== 'conflict') this.requestSync(); });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const t of this.timers) clearInterval(t);
    if (this.stateTimer) clearTimeout(this.stateTimer);
    this.running?.abort();
    await this.runDone;
    await this.engine.exclusive(async () => undefined);
    this.live?.close();
    this.release?.();
  }

  // ---- sync -----------------------------------------------------------------

  /** Syncs now, or right after my AI finishes. */
  requestSync(): void {
    if (this.closed) return;
    if (this.running) return; // every run ends with a sync
    if (this.syncQueued) return;
    this.syncQueued = true;
    void this.syncAndRefresh();
  }

  private async syncAndRefresh(): Promise<void> {
    // The AI may have started while this waited in line.
    await this.engine.exclusive(async () => { this.syncQueued = false; });
    if (this.running) return; // every run ends with a sync
    await this.engine.sync();
    await this.refresh();
  }

  private async refresh(): Promise<void> {
    if (!this.store.data.lastSeen) {
      const head = await this.engine.git.sha('HEAD');
      if (head) this.store.update({ lastSeen: head });
    }
    this.conflict = await this.engine.conflict();
    this.changes = this.engine.records();
    this.whatsNew = (await this.engine.recordsSince(this.store.data.lastSeen)).filter((r) => r.userId !== this.me.userId);
    this.changed();
  }

  private async watchEdits(): Promise<void> {
    if (this.running || this.engine.info.status === 'syncing' || this.closed) return;
    try {
      const mark = await this.engine.editMark();
      if (mark !== this.lastMark) { this.lastMark = mark; this.markSince = Date.now(); return; }
      if (mark && Date.now() - this.markSince >= (this.options.quietMs ?? 15_000)) { this.markSince = Date.now(); this.requestSync(); }
    } catch { /* the next sync reports git trouble */ }
  }

  // ---- console --------------------------------------------------------------

  private say(runId: string, kind: ConsoleKind, text: string): void {
    const clean = plainText(text, 200_000).split(this.engine.folder + sep).join('').split(this.engine.folder).join('.');
    for (let i = 0; i < clean.length || i === 0; i += 30_000) {
      const event: ConsoleEvent = { id: newId(8), runId, time: new Date().toISOString(), user: this.me.name, userId: this.me.userId, ai: this.adapter.label, kind, text: clean.slice(i, i + 30_000) };
      this.remember(event);
      this.live?.console(event);
    }
  }

  private remember(event: ConsoleEvent): void {
    this.console.push(event);
    if (this.console.length > MAX_CONSOLE) this.console.splice(0, this.console.length - MAX_CONSOLE);
    this.emit('console', event);
  }

  private tellStatus(): void { this.live?.status(this.adapter.label, !!this.running, this.engine.info.status); }

  // ---- my AI ----------------------------------------------------------------

  private async checkAis(): Promise<void> {
    await Promise.all(this.options.adapters.map((a) => this.checkAi(a)));
    if (!this.store.data.ai) {
      const ready = this.ais.find((a) => a.ready);
      if (ready) this.store.update({ ai: ready.id });
    }
    this.tellStatus();
    this.changed();
  }

  private async checkAi(a: AiAdapter): Promise<AiInfo> {
    const result = await a.check(this.engine.folder).catch((e: unknown) => ({ ready: false, message: errorText(e) }));
    const info: AiInfo = { id: a.id, label: a.label, ...result, hasSession: !!this.store.data.sessions[a.id] };
    this.ais = this.ais.map((x) => (x.id === a.id ? info : x));
    this.changed();
    return info;
  }

  private startPrompt(text: string, fix: boolean): void {
    if (this.running) throw new Error('Your AI is still working. Stop it or wait.');
    if (!text.trim()) throw new Error('Type a prompt first.');
    if (text.length > MAX_PROMPT) throw new Error('That prompt is too long.');
    if (this.engine.approval) throw new Error('Look at the changed instruction files first.');
    if (this.conflict && !fix) throw new Error('Settle the conflict first, or ask your AI to fix it.');
    if (!this.conflict && fix) throw new Error('There is no conflict now.');
    const control = new AbortController();
    this.running = control;
    this.tellStatus();
    this.changed();
    this.runDone = this.runAi(text, fix, control.signal);
  }

  private async runAi(text: string, fix: boolean, signal: AbortSignal): Promise<void> {
    const runId = newId(8);
    const adapter = this.adapter;
    this.say(runId, 'prompt', text);
    try {
      const check = await this.checkAi(adapter);
      if (!check.ready) { this.say(runId, 'error', check.message); return; }
      if (!fix) {
        const status = await this.engine.sync();
        await this.refresh();
        if (status === 'conflict') { this.say(runId, 'error', 'Not started: teammates changed the same lines as you. Settle the conflict first.'); return; }
        if (status === 'approval') { this.say(runId, 'error', 'Not started: a teammate changed the instruction files. Look at them first.'); return; }
        if (status !== 'idle') this.say(runId, 'status', `Working from this PC's copy. ${this.engine.info.message}`);
      }
      if (signal.aborted) { this.say(runId, 'status', 'Stopped before it started.'); return; }

      const { lastAiRun, sessions, userId } = this.store.data;
      const since = (await this.engine.recordsSince(lastAiRun)).filter((r) => !(r.userId === userId && r.kind === 'ai'));
      const head = await this.engine.git.sha('HEAD');
      const prompt = buildPrompt(text, lastAiRun ? since : since.slice(0, 10), fix ? this.conflict : null);
      const run = (session: string | null) => adapter.run({ folder: this.engine.folder, prompt, session, signal, onEvent: (kind, t) => this.say(runId, kind, t) });
      let result = await run(sessions[adapter.id] ?? null).catch((e: unknown) => ({ ok: false, summary: '', session: null, error: errorText(e), lostSession: false }));
      if (result.lostSession && !signal.aborted) {
        this.say(runId, 'status', 'The earlier chat is gone, so this starts a new one.');
        result = await run(null).catch((e: unknown) => ({ ok: false, summary: '', session: null, error: errorText(e), lostSession: false }));
      }
      this.store.update({
        lastAiRun: result.ok ? head : lastAiRun,
        sessions: { ...this.store.data.sessions, [adapter.id]: result.session ?? undefined },
      });
      const status = signal.aborted ? 'stopped' : result.ok ? 'done' : 'failed';
      if (status === 'stopped') this.say(runId, 'status', 'Stopped. Files it already changed are kept.');
      else if (status === 'failed') this.say(runId, 'error', result.error ?? 'It failed.');
      const summary = plainText(result.summary, 2000).trim() || (status === 'done' ? 'Finished without a summary' : oneLine(result.error ?? 'Stopped early', 500));
      if (fix) {
        this.fixedBy = { ai: adapter.label, prompt: text, summary: oneLine(summary, 800) };
        this.say(runId, 'status', 'Look at each file, then finish the conflict.');
      } else {
        await this.engine.commitRun({ ...this.me, user: this.me.name, kind: 'ai', ai: adapter.label, prompt: text, summary, status });
      }
    } catch (e) {
      this.say(runId, 'error', errorText(e));
    } finally {
      this.running = null;
      this.ais = this.ais.map((a) => ({ ...a, hasSession: !!this.store.data.sessions[a.id] }));
      this.tellStatus();
      if (!this.closed || !fix) await this.syncAndRefresh().catch(() => undefined);
    }
  }

  // ---- calls from the local page --------------------------------------------

  private idle(): void { if (this.running) throw new Error('Wait until your AI is done, or stop it.'); }

  readonly calls: { [K in keyof UiCalls]: (args: UiCalls[K]['args']) => Promise<UiCalls[K]['result']> } = {
    prompt: async ({ text, fixConflict }) => { this.startPrompt(String(text ?? ''), fixConflict === true); return null; },
    stop: async () => { this.running?.abort(); this.changed(); return null; },
    setAi: async ({ id }) => {
      this.idle();
      if (!this.options.adapters.some((a) => a.id === id)) throw new Error('Unknown AI.');
      this.store.update({ ai: id }); this.tellStatus(); this.changed();
      return null;
    },
    newChat: async () => {
      this.idle();
      this.store.update({ sessions: { ...this.store.data.sessions, [this.adapter.id]: undefined } });
      this.ais = this.ais.map((a) => (a.id === this.adapter.id ? { ...a, hasSession: false } : a));
      this.changed();
      return null;
    },
    recheckAi: async () => { await this.checkAis(); return null; },
    sync: async () => { this.requestSync(); return null; },
    ackSeen: async () => { this.store.update({ lastSeen: await this.engine.git.sha('HEAD') }); await this.refresh(); return null; },
    diff: async ({ id }) => this.engine.diff(String(id)),
    undo: async ({ id }) => { this.idle(); try { await this.engine.undo(String(id)); } finally { await this.refresh(); } return null; },
    approve: async ({ id, accept }) => { this.idle(); await this.engine.answerApproval(String(id), accept === true); await this.refresh(); return null; },
    resolve: async ({ path, choice, text }) => {
      this.idle();
      if (!['mine', 'theirs', 'current', 'text'].includes(choice)) throw new Error('Unknown choice.');
      await this.engine.resolve(String(path), choice, text); await this.refresh();
      return null;
    },
    finishConflict: async () => {
      this.idle();
      await this.engine.finishConflict(this.fixedBy ?? undefined);
      this.fixedBy = null;
      await this.refresh();
      return null;
    },
    getInstructions: async () => this.readInstructions(),
    saveInstructions: async ({ text, hash }) => {
      this.idle();
      if (typeof text !== 'string' || text.length > 1_000_000) throw new Error('That text is too long.');
      const next = await this.engine.exclusive(async () => {
        if (await this.engine.inMerge()) throw new Error('Settle the conflict first.');
        if (this.readInstructions().hash !== hash) throw new Error('INSTRUCTIONS.md changed since you opened it. Copy your text, reload the file, and try again.');
        writeFileSync(join(this.engine.folder, 'INSTRUCTIONS.md'), text);
        return this.readInstructions().hash;
      });
      this.requestSync();
      return { hash: next };
    },
  };

  private readInstructions(): { text: string; hash: string } {
    const file = join(this.engine.folder, 'INSTRUCTIONS.md');
    if (existsSync(file) && !lstatSync(file).isFile()) throw new Error('INSTRUCTIONS.md is not a normal file.');
    const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
    return { text, hash: createHash('sha256').update(text).digest('hex') };
  }

  // ---- state for the page ---------------------------------------------------

  private changed(): void {
    if (this.stateTimer || this.closed) return;
    this.stateTimer = setTimeout(() => { this.stateTimer = null; this.emit('state'); }, 30);
  }

  state(): AppState {
    const l = this.options.live;
    return {
      me: this.me, project: this.project, folder: this.engine.folder,
      ais: this.ais, currentAi: this.adapter.id, aiRunning: !!this.running, aiStopping: this.running?.signal.aborted ?? false,
      sync: this.engine.info, approval: this.engine.approval, conflict: this.conflict,
      live: { mode: l?.mode ?? 'none', connected: this.live?.connected ?? false, address: l?.address ?? null, message: this.live?.message ?? '', joinCode: l?.joinCode ?? null },
      users: this.live?.users ?? [],
      changes: this.changes.slice(0, 300).map(short), whatsNew: this.whatsNew.slice(0, 100).map(short),
    };
  }
}

const short = (r: ChangeRecord): ChangeRecord => (r.prompt && r.prompt.length > 2000 ? { ...r, prompt: `${r.prompt.slice(0, 2000)}…` } : r);
