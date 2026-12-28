import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { sharedEfforts } from './shared/types.js';
import { MAX_CHAT } from './hub.js';
import { hideKeys, KeyStore } from './keys.js';
import { LiveClient } from './live.js';
import { buildPrompt } from './prompt.js';
import { FileTools } from './mcp-files.js';
import { isTemplate } from './scaffold.js';
import { blockedReason, foldPath, MAX_FILE_BYTES } from './policy.js';
import { Terminal } from './terminal.js';
import { MAX_NOTE, NOTES_PER_RUN, showNotes, showTeam, TeamBridge } from './team.js';
import { errorText, newId, oneLine, plainText } from './util.js';
const MAX_CONSOLE = 1000;
const MAX_PROMPT = 200_000;
const MAX_INBOX = 20;
const MAX_SHOWN = 5000;
const WRITES = /^(?:Write|Edit|write|delete|write_file|edit_file|delete_file) (.+)$/;
/**
 * One person's app. `prompt` is the only thing that starts an AI, and only the local page calls it.
 * Nothing that arrives from the live server or the repo leads there.
 *
 * Events: state, console(event), consoleReset, chat(message), chatReset
 */
export class HiveApp extends EventEmitter {
    options;
    shown = new Map();
    console = [];
    chat = [];
    keys;
    task = '';
    touched = [];
    notesSent = 0;
    offer = null;
    engine;
    live;
    relay;
    ais;
    models = {};
    reading = null;
    running = null;
    runDone = Promise.resolve();
    syncQueued = false;
    conflict = null;
    fixedBy = null;
    changes = [];
    whatsNew = [];
    timers = [];
    release = null;
    lastMark = '';
    markSince = 0;
    stateTimer = null;
    closed = false;
    project = '';
    terminal;
    constructor(options) {
        super();
        this.options = options;
        this.engine = options.engine;
        this.terminal = new Terminal(this.engine.folder, () => this.emit('terminal'));
        this.keys = options.keys ?? new KeyStore(this.engine.folder);
        this.ais = options.adapters.map((a) => this.describe(a, { ready: false, message: 'Checking…' }));
        const l = options.live;
        this.relay = l?.mode === 'relay' ? l.relay : null;
        this.live = !l ? null : l.mode === 'relay' ? l.client : new LiveClient(l.url, l.code, this.me);
        if (this.relay)
            this.relay.onPeople = () => this.changed();
    }
    get store() { return this.engine.store; }
    get me() { return { name: this.store.data.name, userId: this.store.data.userId }; }
    describe(a, check) {
        const { sessions, access, models, usage, spent } = this.store.data;
        return {
            models: this.models[a.id] ?? [], model: models[a.id]?.model ?? null, effort: models[a.id]?.effort ?? null,
            usage: usage[a.id] ?? null, usageIsFree: a.usageIsFree, spent: spent[a.id] ?? null, id: a.id, label: a.label, ...check, hasSession: !!sessions[a.id], access: access[a.id] ?? 'account', keySaved: this.keys.get(a.id) !== null
        };
    }
    redescribe() {
        this.ais = this.ais.map((x) => this.describe(this.options.adapters.find((a) => a.id === x.id), { ready: x.ready, message: x.message }));
        this.changed();
    }
    /** What teammates see: the AI, and the model if I picked one. */
    get aiName() {
        const { id, label } = this.adapter;
        const model = this.store.data.models[id]?.model;
        return model ? oneLine(`${label}, ${this.models[id]?.find((m) => m.id === model)?.label ?? model}`, 40) : label;
    }
    get adapter() {
        return this.options.adapters.find((a) => a.id === this.store.data.ai) ?? this.options.adapters[0];
    }
    async start() {
        this.release = this.store.lock();
        this.project = await this.engine.projectName();
        if (!this.store.data.lastSeen) {
            const head = await this.engine.git.sha('HEAD');
            if (head)
                this.store.update({ lastSeen: head });
        }
        this.engine.on('change', () => { this.tellStatus(); this.changed(); });
        this.engine.on('pushed', () => this.live?.pushed());
        if (this.live) {
            this.live.on('change', () => { this.changed(); });
            this.live.on('console', (e) => this.remember(e));
            this.live.on('history', (events) => {
                const ids = new Set(events.map((e) => e.id));
                const mine = this.console.filter((e) => !ids.has(e.id));
                this.console.splice(0, this.console.length, ...events, ...mine);
                this.emit('consoleReset');
                this.tellStatus();
            });
            this.live.on('pull', () => this.requestSync());
            this.live.on('chatHistory', (messages) => { this.chat.splice(0, this.chat.length, ...messages); this.emit('chatReset'); });
            this.live.on('chat', (m) => { this.chat.push(m); if (this.chat.length > MAX_CONSOLE)
                this.chat.shift(); this.emit('chat', m); });
            // A note only waits here. My AI sees it if it is already working, or when I next prompt it.
            this.live.on('note', (n) => {
                if (!this.store.data.notes)
                    return;
                try {
                    this.store.update({ inbox: [...this.store.data.inbox, n].slice(-MAX_INBOX) });
                    this.changed();
                }
                catch (e) {
                    this.trouble(e);
                }
            });
            this.live.start();
        }
        void this.checkAis();
        await this.syncAndRefresh();
        const every = (ms, job) => { const t = setInterval(job, ms); this.timers.push(t); };
        every(this.options.pollMs ?? 3000, () => void this.watchEdits());
        every(this.options.pullMs ?? 60_000, () => { if (this.engine.info.status !== 'conflict')
            this.requestSync(); });
    }
    async close() {
        if (this.closed)
            return;
        this.closed = true;
        for (const t of this.timers)
            clearInterval(t);
        if (this.stateTimer)
            clearTimeout(this.stateTimer);
        this.terminal.close();
        this.running?.abort();
        this.reading?.abort();
        await this.runDone;
        await this.engine.exclusive(async () => undefined);
        this.live?.close();
        this.release?.();
    }
    // ---- sync -----------------------------------------------------------------
    /** Syncs now, or right after my AI finishes. */
    requestSync() {
        if (this.closed)
            return;
        if (this.running)
            return; // every run ends with a sync
        if (this.syncQueued)
            return;
        this.syncQueued = true;
        void this.syncAndRefresh();
    }
    async syncAndRefresh() {
        // The AI may have started while this waited in line.
        await this.engine.exclusive(async () => { this.syncQueued = false; });
        if (this.running)
            return; // every run ends with a sync
        await this.engine.sync();
        // Nobody waits for this one, so an error here would end the whole app.
        await this.refresh().catch((e) => this.trouble(e));
    }
    /** An error nobody waits for. The sync may have said it better already. */
    trouble(e) { if (this.engine.info.status !== 'error')
        this.engine.fail(e); }
    async refresh() {
        if (!this.store.data.lastSeen) {
            const head = await this.engine.git.sha('HEAD');
            if (head)
                this.store.update({ lastSeen: head });
        }
        this.conflict = await this.engine.conflict();
        this.changes = this.engine.records();
        this.whatsNew = (await this.engine.recordsSince(this.store.data.lastSeen)).filter((r) => r.userId !== this.me.userId);
        this.changed();
    }
    async watchEdits() {
        if (this.running || this.engine.info.status === 'syncing' || this.closed)
            return;
        try {
            const mark = await this.engine.editMark();
            if (mark !== this.lastMark) {
                this.lastMark = mark;
                this.markSince = Date.now();
                return;
            }
            if (mark && Date.now() - this.markSince >= (this.options.quietMs ?? 15_000)) {
                this.markSince = Date.now();
                this.requestSync();
            }
        }
        catch { /* the next sync reports git trouble */ }
    }
    // ---- console --------------------------------------------------------------
    say(runId, kind, text) {
        const clean = hideKeys(plainText(text, 200_000)).split(this.engine.folder + sep).join('').split(this.engine.folder).join('.');
        for (let i = 0; i < clean.length || i === 0; i += 30_000) {
            const event = { id: newId(8), runId, time: new Date().toISOString(), user: this.me.name, userId: this.me.userId, ai: this.aiName, kind, text: clean.slice(i, i + 30_000) };
            this.remember(event);
            this.live?.console(event);
        }
    }
    remember(event) {
        this.console.push(event);
        if (this.console.length > MAX_CONSOLE)
            this.console.splice(0, this.console.length - MAX_CONSOLE);
        this.emit('console', event);
    }
    tellStatus() { this.live?.status({ ai: this.aiName, aiRunning: !!this.running, sync: this.engine.info.status, task: this.task, files: this.touched }); }
    // ---- my AI ----------------------------------------------------------------
    async checkAis() {
        await Promise.all(this.options.adapters.map((a) => this.checkAi(a)));
        if (!this.store.data.ai) {
            const ready = this.ais.find((a) => a.ready);
            if (ready)
                this.store.update({ ai: ready.id });
        }
        this.tellStatus();
        this.changed();
        // Codex tells its limits for free, so show them right away. Claude's wait for a run or a click.
        if (this.adapter.usageIsFree)
            void this.readUsage().catch(() => undefined);
    }
    saveLimits(id, limits) {
        this.store.update({ usage: { ...this.store.data.usage, [id]: { limits: limits.slice(0, 8), checkedAt: new Date().toISOString() } } });
        this.redescribe();
    }
    async readUsage() {
        const a = this.adapter;
        if (this.reading)
            throw new Error('Already checking.');
        if ((this.store.data.access[a.id] ?? 'account') === 'key' || !this.ais.find((x) => x.id === a.id)?.ready)
            throw new Error('Limits need a logged-in account.');
        const control = this.reading = new AbortController();
        const timer = setTimeout(() => control.abort(), 30_000);
        try {
            const limits = await a.usage(this.engine.folder, control.signal);
            if (!limits.length)
                throw new Error(`${a.label} did not report any limits.`);
            if (!this.closed)
                this.saveLimits(a.id, limits);
        }
        finally {
            clearTimeout(timer);
            this.reading = null;
        }
    }
    /** Works out what this run used, from the chat's totals before and after it. */
    countSpend(id, before, result, onKey) {
        if (!result.session || (result.totalUsd === undefined && result.totalTokens === undefined))
            return null;
        const total = { usd: result.totalUsd ?? 0, tokens: result.totalTokens ?? 0 };
        const last = this.store.data.counted[id];
        const known = before === null ? { usd: 0, tokens: 0 } : last?.session === before ? last : null;
        this.store.update({ counted: { ...this.store.data.counted, [id]: { session: result.session, ...total } } });
        if (!onKey || !known)
            return null;
        const share = (now, was) => (now >= was ? now - was : now);
        const used = { usd: share(total.usd, known.usd), tokens: share(total.tokens, known.tokens) };
        const spent = this.store.data.spent[id] ?? { usd: 0, tokens: 0 };
        this.store.update({ spent: { ...this.store.data.spent, [id]: { usd: spent.usd + used.usd, tokens: spent.tokens + used.tokens } } });
        return used;
    }
    async checkAi(a) {
        const access = this.store.data.access[a.id] ?? 'account';
        const key = this.keys.get(a.id);
        const result = access === 'key' && !key ? { ready: false, message: 'Add your API key in Settings.' }
            : await a.check(this.engine.folder, access === 'key' || this.payWithKey).catch((e) => ({ ready: false, message: errorText(e) }));
        if (result.ready && !this.models[a.id]?.length) {
            // Without a list the AI still runs on its default model.
            void a.models(this.engine.folder).then((list) => { this.models[a.id] = list; if (!this.closed) {
                this.redescribe();
                this.tellStatus();
            } }).catch(() => undefined);
        }
        const info = this.describe(a, result);
        this.ais = this.ais.map((x) => (x.id === a.id ? info : x));
        this.changed();
        return info;
    }
    /** True while a run was approved to go on with the key after the account ran out. */
    payWithKey = false;
    startPrompt(text, fix, onKey = false) {
        if (this.running)
            throw new Error('Your AI is still working. Stop it or wait.');
        if (!text.trim())
            throw new Error('Type a prompt first.');
        if (text.length > MAX_PROMPT)
            throw new Error('That prompt is too long.');
        if (this.engine.approval)
            throw new Error('Look at the changed instruction files first.');
        if (this.conflict && !fix)
            throw new Error('Settle the conflict first, or ask your AI to fix it.');
        if (!this.conflict && fix)
            throw new Error('There is no conflict now.');
        this.offer = null;
        this.payWithKey = onKey;
        this.task = hideKeys(oneLine(text, 300));
        this.touched = [];
        this.notesSent = 0;
        const control = new AbortController();
        this.running = control;
        this.tellStatus();
        this.changed();
        this.runDone = this.runAi(text, fix, control.signal, onKey);
    }
    // ---- team notes -----------------------------------------------------------
    get teammates() { return (this.live?.users ?? []).filter((u) => u.connId !== this.live.connId); }
    takeNotes() {
        const { inbox, notes } = this.store.data;
        if (!inbox.length)
            return [];
        this.store.update({ inbox: [] });
        this.changed();
        return notes ? inbox : [];
    }
    /** The only things my running AI can ask of the app. */
    openBridge(runId) {
        return TeamBridge.open({
            see_team: () => showTeam(this.teammates),
            take_notes: () => {
                const notes = this.takeNotes();
                if (notes.length)
                    this.say(runId, 'status', `Read ${notes.length === 1 ? 'a note' : `${notes.length} notes`} from ${[...new Set(notes.map((n) => `${n.user}'s AI`))].join(', ')}.`);
                return showNotes(notes);
            },
            send_note: ({ text, to }) => {
                const note = typeof text === 'string' ? hideKeys(oneLine(text, MAX_NOTE)) : '';
                if (!note)
                    throw new Error('The note is empty.');
                if (this.notesSent >= NOTES_PER_RUN)
                    throw new Error(`Only ${NOTES_PER_RUN} notes per run.`);
                if (!this.live?.connected)
                    throw new Error('The live server is offline, so no note was sent.');
                const wanted = typeof to === 'string' && to.trim() ? to.trim().toLowerCase() : null;
                const targets = this.teammates.filter((u) => !wanted || u.name.toLowerCase() === wanted);
                if (!targets.length)
                    throw new Error(wanted ? 'Nobody online has that name.' : 'No teammates are online.');
                this.notesSent++;
                if (wanted)
                    for (const t of targets)
                        this.live.note(note, t.connId);
                else
                    this.live.note(note, null);
                this.say(runId, 'note', `To ${targets.map((t) => t.name).join(', ')}: ${note}`);
                return `Sent to ${targets.map((t) => t.name).join(', ')}. AIs that are working see it soon; idle ones see it at their next prompt.`;
            },
        }, join(this.store.dir, 'team.json'));
    }
    // ---- one run --------------------------------------------------------------
    async runAi(text, fix, signal, onKey) {
        const runId = newId(8);
        const adapter = this.adapter;
        let bridge = null;
        let goOn = false;
        this.say(runId, 'prompt', text);
        try {
            const check = await this.checkAi(adapter);
            if (!check.ready) {
                this.say(runId, 'error', check.message);
                return;
            }
            if (!fix) {
                let status = await this.engine.sync();
                if (status === 'idle' && this.engine.waiting)
                    this.say(runId, 'status', 'Saving all your files first. This can take a while.');
                while (status === 'idle' && this.engine.waiting && !signal.aborted)
                    status = await this.engine.sync();
                await this.refresh();
                if (status === 'conflict') {
                    this.say(runId, 'error', 'Not started: teammates changed the same lines as you. Settle the conflict first.');
                    return;
                }
                if (status === 'approval') {
                    this.say(runId, 'error', 'Not started: a teammate changed the instruction files. Look at them first.');
                    return;
                }
                if (status !== 'idle')
                    this.say(runId, 'status', `Working from this PC's copy. ${this.engine.info.message}`);
            }
            if (signal.aborted) {
                this.say(runId, 'status', 'Stopped before it started.');
                return;
            }
            // Git has no copy of a file that waits, so what the AI does to it could never be undone.
            if (this.engine.waiting || (fix && await this.engine.editedInConflict())) {
                this.say(runId, 'error', `Not started: some of your files are not saved yet. ${fix ? 'Settle this conflict yourself, then sync.' : 'Sync first.'}`);
                return;
            }
            const { lastAiRun, sessions, userId } = this.store.data;
            const since = (await this.engine.recordsSince(lastAiRun)).filter((r) => !(r.userId === userId && r.kind === 'ai'));
            const head = await this.engine.git.sha('HEAD');
            const access = this.store.data.access[adapter.id] ?? 'account';
            const apiKey = access === 'key' || onKey ? this.keys.get(adapter.id) : null;
            if ((access === 'key' || onKey) && !apiKey) {
                this.say(runId, 'error', 'Add your API key in Settings.');
                return;
            }
            if (apiKey)
                this.say(runId, 'status', 'This run is paid by an API key.');
            const team = this.store.data.notes && this.live?.connected ? { users: this.teammates, notes: this.takeNotes() } : null;
            if (team)
                bridge = await this.openBridge(runId);
            const prompt = buildPrompt(onKey ? `Your last run was cut short by a usage limit. Check what is already done, then finish this:\n${text}` : text, lastAiRun ? since : since.slice(0, 10), fix ? this.conflict : null, team, !fix && isTemplate(this.engine.folder));
            const pick = this.store.data.models[adapter.id];
            const run = (session) => adapter.run({
                model: pick?.model ?? null, effort: pick?.effort ?? null,
                folder: this.engine.folder, prompt, session, signal, apiKey, budgetUsd: this.store.data.budgetUsd, teamFile: bridge?.file ?? null,
                onEvent: (kind, t) => {
                    this.say(runId, kind, t);
                    const file = kind === 'tool' ? WRITES.exec(t)?.[1] : undefined;
                    if (file && !this.touched.includes(file) && this.touched.length < 50) {
                        this.touched.push(file);
                        this.tellStatus();
                    }
                },
            }).catch((e) => ({ ok: false, summary: '', session, error: errorText(e) }));
            let before = sessions[adapter.id] ?? null;
            let result = await run(before);
            if (result.lostSession && !signal.aborted) {
                this.say(runId, 'status', 'The earlier chat is gone, so this starts a new one.');
                before = null;
                result = await run(null);
            }
            const used = this.countSpend(adapter.id, before, result, !!apiKey);
            if (used?.usd)
                this.say(runId, 'status', `Cost on the API key: about $${used.usd.toFixed(2)}.`);
            if (result.limits?.length)
                this.saveLimits(adapter.id, result.limits);
            this.store.update({
                lastAiRun: result.ok ? head : lastAiRun,
                sessions: { ...this.store.data.sessions, [adapter.id]: result.session ?? undefined },
            });
            const status = signal.aborted ? 'stopped' : result.ok ? 'done' : 'failed';
            if (status === 'stopped')
                this.say(runId, 'status', 'Stopped. Files it already changed are kept.');
            else if (status === 'failed')
                this.say(runId, 'error', result.error ?? 'It failed.');
            if (result.limitHit && status === 'failed' && access === 'overflow' && this.keys.get(adapter.id)) {
                this.offer = { ai: adapter.id, text, fix, message: oneLine(result.error ?? '', 200) };
                goOn = this.store.data.autoOverflow;
            }
            const summary = hideKeys(plainText(result.summary, 2000)).trim() || (status === 'done' ? 'Finished without a summary' : oneLine(hideKeys(result.error ?? 'Stopped early'), 500));
            if (fix) {
                this.fixedBy = { ai: this.aiName, prompt: hideKeys(text), summary: oneLine(summary, 800) };
                this.say(runId, 'status', 'Look at each file, then finish the conflict.');
            }
            else {
                await this.engine.commitRun({ ...this.me, user: this.me.name, kind: 'ai', ai: this.aiName, prompt: hideKeys(text), summary, status });
            }
        }
        catch (e) {
            this.say(runId, 'error', errorText(e));
        }
        finally {
            await bridge?.close();
            this.running = null;
            this.payWithKey = false;
            this.task = '';
            this.touched = [];
            this.redescribe();
            this.tellStatus();
            if (adapter.usageIsFree && !onKey && !this.closed)
                void this.readUsage().catch(() => undefined);
            if (!this.closed || !fix)
                await this.syncAndRefresh().catch(() => undefined);
            if (goOn && !this.closed && !this.running)
                this.continueOnKey();
        }
    }
    continueOnKey() {
        const offer = this.offer;
        if (!offer)
            throw new Error('There is nothing to continue.');
        if (offer.ai !== this.adapter.id)
            throw new Error('You switched to another AI. Send your prompt again.');
        try {
            this.startPrompt(offer.text, offer.fix, true);
        }
        catch (e) {
            this.offer = offer;
            throw e;
        }
    }
    // ---- calls from the local page --------------------------------------------
    idle() { if (this.running)
        throw new Error('Wait until your AI is done, or stop it.'); }
    calls = {
        openTerminal: async ({ cols, rows }) => { if (this.closed)
            throw new Error('This project is closed.'); return this.terminal.open(cols, rows); },
        readTerminal: async ({ from }) => this.terminal.read(from),
        typeTerminal: async ({ text }) => { this.terminal.type(text); return null; },
        sizeTerminal: async ({ cols, rows }) => { this.terminal.size(cols, rows); return null; },
        prompt: async ({ text, fixConflict }) => { this.startPrompt(String(text ?? ''), fixConflict === true); return null; },
        listFiles: async () => {
            // Skipped files stay out: a page in the viewer can read all of these, and teammates have them anyway.
            const { stdout } = await this.engine.git.run(['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
            const paths = [...new Set(stdout.toString('utf8').split('\0'))].filter((p) => p && !p.startsWith('.hivemind/') && !blockedReason(p)).sort();
            const all = await Promise.all(paths.slice(0, MAX_SHOWN).map(async (path) => {
                const st = await lstat(join(this.engine.folder, path)).catch(() => null);
                return st?.isFile() ? { path, stamp: `${st.mtimeMs}-${st.size}` } : null;
            }));
            const files = all.filter((f) => f !== null);
            this.shown = new Map(files.map((f) => [foldPath(f.path), f.path]));
            return { files, more: paths.length > MAX_SHOWN };
        },
        saveFile: async ({ path, text, hash }) => {
            this.idle();
            if (typeof text !== 'string')
                throw new Error('Give the text.');
            const next = await this.engine.exclusive(async () => {
                if (await this.engine.inMerge())
                    throw new Error('Settle the conflict first.');
                return new FileTools(this.engine.folder).replace(path, text, hash);
            });
            this.requestSync();
            return { hash: next };
        },
        addFile: async ({ name, data }) => {
            this.idle();
            if (typeof name !== 'string' || !name || typeof data !== 'string')
                throw new Error('Choose a file first.');
            const bytes = Buffer.from(data, 'base64');
            if (bytes.length > MAX_FILE_BYTES)
                throw new Error(`${name} is bigger than 50 MB.`);
            const path = await this.engine.exclusive(async () => {
                if (await this.engine.inMerge())
                    throw new Error('Settle the conflict first.');
                // This Git command stops when paths are set to be literal.
                if ((await this.engine.git.run(['check-ignore', '-q', '--', `files/${name}`], { allowFail: true, env: { GIT_LITERAL_PATHSPECS: '0' } })).code === 0)
                    throw new Error(`${name} was not added. This project's .gitignore skips it, so nobody else would get it.`);
                try {
                    return new FileTools(this.engine.folder).addNew(name, bytes);
                }
                catch (e) {
                    throw new Error(`${name} was not added. ${errorText(e)}`);
                }
            });
            this.requestSync();
            return { path };
        },
        stop: async () => { this.running?.abort(); this.changed(); return null; },
        setAi: async ({ id }) => {
            this.idle();
            if (!this.options.adapters.some((a) => a.id === id))
                throw new Error('Unknown AI.');
            this.offer = null;
            this.reading?.abort();
            this.store.update({ ai: id });
            this.tellStatus();
            this.changed();
            return null;
        },
        setModel: async ({ id, ...change }) => {
            this.idle();
            const now = this.store.data.models[id];
            const model = change.model === undefined ? now?.model ?? null : change.model;
            const effort = change.effort === undefined ? now?.effort ?? null : change.effort;
            const known = this.models[id] ?? [];
            const picked = known.find((m) => m.id === model);
            if (!this.options.adapters.some((a) => a.id === id) || (change.model && !picked))
                throw new Error('That model is not in the list.');
            const efforts = picked?.efforts ?? sharedEfforts(known);
            this.store.update({ models: { ...this.store.data.models, [id]: { model, effort: effort !== null && efforts.includes(effort) ? effort : null } } });
            this.redescribe();
            this.tellStatus();
            return null;
        },
        checkUsage: async () => { await this.readUsage(); return null; },
        setAccess: async ({ id, access }) => {
            this.idle();
            const a = this.options.adapters.find((x) => x.id === id);
            if (!a || !['account', 'key', 'overflow'].includes(access))
                throw new Error('Unknown choice.');
            if (access !== 'account' && !this.keys.get(id))
                throw new Error('Save your API key first.');
            this.offer = null;
            this.store.update({ access: { ...this.store.data.access, [id]: access } });
            await this.checkAi(a);
            return null;
        },
        setKey: async ({ id, key }) => {
            this.idle();
            const a = this.options.adapters.find((x) => x.id === id);
            if (!a || (key !== null && typeof key !== 'string'))
                throw new Error('Unknown AI.');
            this.keys.set(id, key);
            if (key === null) {
                this.offer = null;
                this.store.update({ access: { ...this.store.data.access, [id]: 'account' } });
            }
            await this.checkAi(a);
            return null;
        },
        setSettings: async ({ autoOverflow, budgetUsd, notes }) => {
            if (budgetUsd !== undefined && budgetUsd !== null && !(typeof budgetUsd === 'number' && budgetUsd >= 0.01 && budgetUsd <= 10_000))
                throw new Error('Pick a limit between $0.01 and $10,000.');
            this.store.update({
                ...(autoOverflow === undefined ? {} : { autoOverflow: autoOverflow === true }),
                ...(budgetUsd === undefined ? {} : { budgetUsd }),
                ...(notes === undefined ? {} : { notes: notes === true, ...(notes ? {} : { inbox: [] }) }),
            });
            this.changed();
            return null;
        },
        overflow: async ({ accept, always }) => {
            if (accept === true) {
                this.continueOnKey();
                if (always === true)
                    this.store.update({ autoOverflow: true });
            }
            else
                this.offer = null;
            this.changed();
            return null;
        },
        chat: async ({ text }) => {
            const clean = typeof text === 'string' ? hideKeys(text.trim()) : '';
            if (!clean)
                throw new Error('Type a message first.');
            if (clean.length > MAX_CHAT)
                throw new Error('That message is too long.');
            if (!this.live?.connected)
                throw new Error(this.relay ? 'Chat needs the server. Try again when it is back.' : 'Chat needs the host online.');
            this.live.chat(clean);
            return null;
        },
        getInvite: async () => { if (!this.relay)
            throw new Error('This project has no group.'); return { invite: await this.relay.invite() }; },
        removeMember: async ({ id }) => { if (!this.relay)
            throw new Error('This project has no group.'); await this.relay.remove(String(id)); return null; },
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
        undo: async ({ id }) => { this.idle(); try {
            await this.engine.undo(String(id));
        }
        finally {
            await this.refresh();
        } return null; },
        approve: async ({ id, accept }) => { this.idle(); await this.engine.answerApproval(String(id), accept === true); await this.refresh(); return null; },
        resolve: async ({ path, choice, text }) => {
            this.idle();
            if (!['mine', 'theirs', 'current', 'text'].includes(choice))
                throw new Error('Unknown choice.');
            await this.engine.resolve(String(path), choice, text);
            await this.refresh();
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
            if (typeof text !== 'string' || text.length > 1_000_000)
                throw new Error('That text is too long.');
            const next = await this.engine.exclusive(async () => {
                if (await this.engine.inMerge())
                    throw new Error('Settle the conflict first.');
                if (this.readInstructions().hash !== hash)
                    throw new Error('INSTRUCTIONS.md changed since you opened it. Copy your text, reload the file, and try again.');
                writeFileSync(join(this.engine.folder, 'INSTRUCTIONS.md'), text);
                return this.readInstructions().hash;
            });
            this.requestSync();
            return { hash: next };
        },
    };
    /** A file from the last list. Models made on Windows often spell names in another case. */
    view(path) {
        const real = this.shown.get(foldPath(path));
        try {
            return real === undefined ? null : new FileTools(this.engine.folder).bytes(real);
        }
        catch {
            return null;
        }
    }
    readInstructions() {
        const file = join(this.engine.folder, 'INSTRUCTIONS.md');
        if (existsSync(file) && !lstatSync(file).isFile())
            throw new Error('INSTRUCTIONS.md is not a normal file.');
        const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
        return { text, hash: createHash('sha256').update(text).digest('hex') };
    }
    async deleteGroup() {
        this.idle();
        if (!this.relay)
            throw new Error('This project has no group.');
        await this.engine.leaveGroup();
    }
    // ---- state for the page ---------------------------------------------------
    changed() {
        if (this.stateTimer || this.closed)
            return;
        this.stateTimer = setTimeout(() => { this.stateTimer = null; this.emit('state'); }, 30);
    }
    state() {
        const l = this.options.live;
        return {
            me: this.me, project: this.project, folder: this.engine.folder,
            ais: this.ais, currentAi: this.adapter.id, aiRunning: !!this.running, aiStopping: this.running?.signal.aborted ?? false,
            sync: this.engine.info, approval: this.engine.approval, conflict: this.conflict,
            live: { mode: l?.mode ?? 'none', connected: this.live?.connected ?? false, address: l?.address ?? null, message: this.live?.message ?? '', joinCode: l && l.mode !== 'relay' ? l.joinCode : null, repo: l && l.mode !== 'relay' ? l.repo ?? null : null },
            group: this.relay && { owner: this.relay.isOwner, members: this.relay.members() },
            users: this.live?.users ?? [],
            overflow: this.offer && { ai: this.adapter.label, message: this.offer.message },
            settings: { autoOverflow: this.store.data.autoOverflow, budgetUsd: this.store.data.budgetUsd, notes: this.store.data.notes },
            waitingNotes: this.store.data.inbox.length,
            changes: this.changes.slice(0, 300).map(short), whatsNew: this.whatsNew.slice(0, 100).map(short),
        };
    }
}
const short = (r) => (r.prompt && r.prompt.length > 2000 ? { ...r, prompt: `${r.prompt.slice(0, 2000)}…` } : r);
