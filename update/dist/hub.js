import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { newId, oneLine, plainText } from './util.js';
/**
 * The live server. It relays console text, presence and "go pull" notes.
 * It has no message that asks anyone to run a prompt.
 */
export const LIVE_VERSION = 1;
const HISTORY = 400;
const HELLO_MS = 8000;
const FAILS_ALLOWED = 5;
const FAIL_WINDOW_MS = 60_000;
const MESSAGES_PER_SECOND = 60;
const BURST = 300;
const MAX_USERS = 50;
const CHAT_KEPT = 500;
export const MAX_CHAT = 4000;
const NOTES_PER_MINUTE = 20;
const KINDS = ['prompt', 'text', 'tool', 'status', 'error', 'note'];
const STATUSES = ['idle', 'syncing', 'offline', 'approval', 'conflict', 'blocked', 'error'];
/** Never starts with "-", or a terminal would take it for an option. */
export const newJoinCode = () => { for (;;) {
    const code = randomBytes(20).toString('base64url');
    if (!code.startsWith('-'))
        return code;
} };
export const proof = (code, side, mine, theirs) => createHmac('sha256', code).update(`hivemind:${LIVE_VERSION}:${side}:${mine}:${theirs}`).digest('hex');
export const sameText = (a, b) => {
    const [x, y] = [Buffer.from(a), Buffer.from(b)];
    return x.length === y.length && timingSafeEqual(x, y);
};
export function cleanEvent(o) {
    const kind = KINDS.find((k) => k === o.kind);
    if (!kind || typeof o.text !== 'string' || typeof o.id !== 'string' || typeof o.runId !== 'string')
        return null;
    if (!/^[a-f0-9]{8,40}$/.test(o.id) || !/^[a-f0-9]{8,40}$/.test(o.runId))
        return null;
    const time = typeof o.time === 'string' && !Number.isNaN(Date.parse(o.time)) ? new Date(o.time).toISOString() : new Date().toISOString();
    return { id: o.id, runId: o.runId, time, kind, text: plainText(o.text), ai: oneLine(typeof o.ai === 'string' ? o.ai : '', 40) };
}
/** Returns a clean message, or null when a field is wrong. */
export function cleanChat(v) {
    if (!v || typeof v !== 'object')
        return null;
    const o = v;
    if (typeof o.id !== 'string' || !/^[a-f0-9]{8,40}$/.test(o.id) || typeof o.text !== 'string' || typeof o.time !== 'string' || Number.isNaN(Date.parse(o.time)))
        return null;
    return { id: o.id, time: new Date(o.time).toISOString(), text: plainText(o.text, MAX_CHAT), user: oneLine(String(o.user ?? ''), 60) || 'unknown', userId: String(o.userId ?? '').slice(0, 64) };
}
export class Hub {
    code;
    chatFile;
    http;
    wss;
    members = new Map();
    fails = new Map();
    history = [];
    heartbeat = null;
    chat = [];
    /** chatFile keeps the chat on the host's PC between runs. */
    constructor(code, chatFile = null) {
        this.code = code;
        this.chatFile = chatFile;
        this.loadChat();
        this.http = createServer((_req, res) => { res.writeHead(404).end(); });
        this.wss = new WebSocketServer({ server: this.http, path: '/live', maxPayload: 256 * 1024, perMessageDeflate: false,
            // Web pages always send Origin; the HiveMind app never does.
            verifyClient: ({ req }) => !req.headers.origin });
        this.wss.on('connection', (socket, req) => this.greet(socket, req.socket.remoteAddress ?? '?'));
    }
    loadChat() {
        if (!this.chatFile)
            return;
        let lines;
        try {
            lines = readFileSync(this.chatFile, 'utf8').split('\n').filter(Boolean);
        }
        catch {
            return;
        }
        this.chat = lines.slice(-CHAT_KEPT).map((l) => cleanChat(parse(l))).filter((c) => !!c);
        if (lines.length > CHAT_KEPT * 2)
            writeFileSync(this.chatFile, this.chat.map((c) => JSON.stringify(c) + '\n').join(''), { mode: 0o600 });
    }
    listen(port, bind) {
        return new Promise((resolve, reject) => {
            this.http.once('error', reject);
            this.wss.on('error', () => { });
            this.http.listen(port, bind, () => {
                this.http.off('error', reject);
                const alive = new WeakSet();
                this.wss.on('connection', (s) => { alive.add(s); s.on('pong', () => alive.add(s)); });
                this.heartbeat = setInterval(() => {
                    for (const s of this.wss.clients) {
                        if (!alive.has(s)) {
                            s.terminate();
                            continue;
                        }
                        alive.delete(s);
                        s.ping();
                    }
                }, 20_000);
                this.heartbeat.unref();
                resolve(this.http.address().port);
            });
        });
    }
    async close() {
        if (this.heartbeat)
            clearInterval(this.heartbeat);
        for (const s of this.wss.clients)
            s.terminate();
        this.wss.close();
        this.http.closeAllConnections();
        await new Promise((r) => this.http.close(r));
    }
    greet(socket, ip) {
        socket.on('error', () => socket.terminate());
        const send = (o) => { if (socket.readyState === socket.OPEN)
            socket.send(JSON.stringify(o)); };
        const fail = this.fails.get(ip);
        if (fail && fail.until > Date.now() && fail.count >= FAILS_ALLOWED) {
            send({ type: 'refused', reason: 'Too many wrong codes. Wait a minute.' });
            socket.close(4008);
            return;
        }
        if (this.members.size >= MAX_USERS) {
            send({ type: 'refused', reason: 'The project is full.' });
            socket.close(4009);
            return;
        }
        const nonce = randomBytes(24).toString('hex');
        const timer = setTimeout(() => socket.close(4001), HELLO_MS);
        socket.on('close', () => clearTimeout(timer));
        send({ type: 'challenge', version: LIVE_VERSION, nonce });
        socket.once('message', (data) => {
            clearTimeout(timer);
            const m = parse(data.toString());
            const theirs = typeof m?.nonce === 'string' ? m.nonce : '';
            const good = m?.type === 'hello' && /^[a-f0-9]{48}$/.test(theirs) && typeof m.proof === 'string' && sameText(m.proof, proof(this.code, 'client', theirs, nonce));
            const name = oneLine(typeof m?.name === 'string' ? m.name : '', 40);
            // Checked again here, so many sockets opened at once can't get extra tries.
            const now = this.fails.get(ip);
            if (!good || !name || (now && now.until > Date.now() && now.count >= FAILS_ALLOWED)) {
                this.noteFail(ip);
                send({ type: 'refused', reason: 'Wrong join code.' });
                socket.close(4003);
                return;
            }
            this.fails.delete(ip);
            this.admit(socket, send, name, typeof m.userId === 'string' ? m.userId.slice(0, 64) : '', proof(this.code, 'server', nonce, theirs));
        });
    }
    noteFail(ip) {
        const now = Date.now();
        for (const [k, v] of this.fails)
            if (v.until <= now)
                this.fails.delete(k);
        const f = this.fails.get(ip);
        this.fails.set(ip, { count: (f?.count ?? 0) + 1, until: now + FAIL_WINDOW_MS });
    }
    admit(socket, send, wanted, userId, serverProof) {
        const names = new Set([...this.members.values()].map((m) => m.name.toLowerCase()));
        let name = wanted;
        for (let i = 2; names.has(name.toLowerCase()); i++)
            name = `${wanted} (${i})`;
        const member = { connId: newId(6), name, userId, ai: '', aiRunning: false, sync: 'idle', task: '', files: [], noteTimes: [], socket, tokens: BURST, refilled: Date.now() };
        this.members.set(member.connId, member);
        send({ type: 'welcome', proof: serverProof, connId: member.connId, name, history: this.history, chat: this.chat });
        this.presence();
        socket.on('message', (data) => {
            const now = Date.now();
            member.tokens = Math.min(BURST, member.tokens + ((now - member.refilled) / 1000) * MESSAGES_PER_SECOND);
            member.refilled = now;
            if (member.tokens < 1)
                return;
            member.tokens -= 1;
            const m = parse(data.toString());
            if (m)
                this.handle(member, m);
        });
        socket.on('close', () => { this.members.delete(member.connId); this.presence(); });
    }
    /** The whole list of things a member can do. Anything else is dropped. */
    handle(from, m) {
        switch (m.type) {
            case 'console': {
                const clean = m.event && typeof m.event === 'object' ? cleanEvent(m.event) : null;
                if (!clean)
                    return;
                // The name comes from the connection, so nobody can speak as someone else.
                const event = { ...clean, user: from.name, userId: from.userId };
                this.history.push(event);
                if (this.history.length > HISTORY)
                    this.history.shift();
                this.broadcast({ type: 'console', event }, from.connId);
                return;
            }
            case 'status':
                from.ai = oneLine(typeof m.ai === 'string' ? m.ai : '', 40);
                from.aiRunning = m.aiRunning === true;
                from.sync = STATUSES.find((s) => s === m.sync) ?? 'idle';
                from.task = from.aiRunning ? oneLine(typeof m.task === 'string' ? m.task : '', 300) : '';
                from.files = from.aiRunning && Array.isArray(m.files) ? m.files.filter((f) => typeof f === 'string').slice(0, 50).map((f) => oneLine(f, 200)) : [];
                this.presence();
                return;
            case 'chat': {
                const text = plainText(typeof m.text === 'string' ? m.text : '', MAX_CHAT).trim();
                if (!text)
                    return;
                const message = { id: newId(8), time: new Date().toISOString(), user: from.name, userId: from.userId, text };
                this.chat.push(message);
                if (this.chat.length > CHAT_KEPT)
                    this.chat.shift();
                if (this.chatFile)
                    try {
                        appendFileSync(this.chatFile, JSON.stringify(message) + '\n', { mode: 0o600 });
                    }
                    catch { /* disk full: the chat still works live */ }
                this.broadcast({ type: 'chat', message });
                return;
            }
            case 'note': {
                // Waits in the other app until its AI looks, or its owner prompts. It starts nothing.
                const text = oneLine(typeof m.text === 'string' ? m.text : '', 1000);
                const now = Date.now();
                from.noteTimes = from.noteTimes.filter((t) => t > now - 60_000);
                if (!text || from.noteTimes.length >= NOTES_PER_MINUTE)
                    return;
                from.noteTimes.push(now);
                const note = { id: newId(8), time: new Date(now).toISOString(), user: from.name, ai: from.ai, text };
                const to = typeof m.to === 'string' ? m.to : null;
                this.broadcast({ type: 'note', note }, from.connId, to);
                return;
            }
            case 'pushed':
                this.broadcast({ type: 'pull' }, from.connId);
                return;
            default:
        }
    }
    presence() {
        this.broadcast({ type: 'presence', users: [...this.members.values()].map(({ connId, name, userId, ai, aiRunning, sync, task, files }) => ({ connId, name, userId, ai, aiRunning, sync, task, files })) });
    }
    broadcast(o, except, only = null) {
        const text = JSON.stringify(o);
        for (const m of this.members.values()) {
            if (m.connId === except || (only !== null && m.connId !== only) || m.socket.readyState !== m.socket.OPEN)
                continue;
            if (m.socket.bufferedAmount > 8 * 1024 * 1024) {
                m.socket.terminate();
                continue;
            }
            m.socket.send(text);
        }
    }
}
export function parse(text) {
    try {
        const o = JSON.parse(text);
        return o && typeof o === 'object' && !Array.isArray(o) ? o : null;
    }
    catch {
        return null;
    }
}
