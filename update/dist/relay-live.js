import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { cleanChat, cleanEvent, MAX_CHAT, parse } from './hub.js';
import { readEvent, readNote, readUser } from './live.js';
import { OFFLINE, OUT } from './relay.js';
import { newId, oneLine, plainText } from './util.js';
/** The same job as LiveClient, through the HiveMind server. Every text is locked with the group's key. */
export class RelayLive extends EventEmitter {
    relay;
    connected = false;
    message = 'Connecting…';
    users = [];
    connId = '';
    socket = null;
    timer = null;
    wait = 1000;
    closed = false;
    peers = [];
    work = Promise.resolve();
    constructor(relay) {
        super();
        this.relay = relay;
    }
    start() { void this.connect(); }
    async connect() {
        if (this.closed)
            return;
        let server;
        try {
            server = await this.relay.server();
        }
        catch (e) {
            this.message = e instanceof Error ? e.message : OFFLINE;
            if (!this.closed) {
                this.timer = setTimeout(() => this.start(), this.wait);
                this.wait = Math.min(this.wait * 2, 30_000);
            }
            this.emit('change');
            return;
        }
        if (this.closed)
            return;
        const socket = new WebSocket(`${server.replace(/^http/, 'ws')}/v1/groups/${this.relay.group}/live`, { handshakeTimeout: 10_000, maxPayload: 64 * 1024 * 1024, perMessageDeflate: false, headers: { authorization: this.relay.auth } });
        this.socket = socket;
        let quiet;
        let out = false;
        const heard = () => { clearTimeout(quiet); quiet = setTimeout(() => socket.terminate(), 50_000); };
        socket.on('open', heard);
        socket.on('ping', heard);
        socket.on('message', (raw) => {
            heard();
            const m = parse(String(raw));
            // One after the other: a message may have to wait for a new key.
            if (m)
                this.work = this.work.then(() => (this.closed || this.socket !== socket ? undefined : this.read(m))).catch(() => undefined);
        });
        socket.on('unexpected-response', (_req, res) => { out = res.statusCode === 401; socket.terminate(); });
        socket.on('error', () => undefined);
        socket.on('close', (code) => {
            clearTimeout(quiet);
            if (code === 4003)
                out = true;
            this.connected = false;
            this.users = [];
            this.peers = [];
            this.message = out ? OUT : OFFLINE;
            if (!this.closed) {
                this.timer = setTimeout(() => this.start(), out ? 300_000 : this.wait);
                this.wait = Math.min(this.wait * 2, 30_000);
            }
            this.emit('change');
            if (out)
                this.emit('pull'); // the sync says it too
        });
    }
    async read(m) {
        switch (m.type) {
            case 'welcome': {
                await this.relay.refresh();
                this.connId = String(m.conn ?? '');
                const all = async (list, get) => {
                    const found = [];
                    for (const o of Array.isArray(list) ? list.slice(-500) : []) {
                        const x = await get(o).catch(() => null);
                        if (x)
                            found.push(x);
                    }
                    return found;
                };
                const history = await all(m.console, (o) => this.event(o));
                const chat = await all(m.chat, (o) => this.chatOf(o));
                this.connected = true;
                this.message = '';
                this.wait = 1000;
                this.emit('history', history);
                this.emit('chatHistory', chat);
                this.emit('change');
                this.emit('pull');
                return;
            }
            case 'members':
                await this.relay.refresh();
                await this.presence();
                return;
            case 'peers':
                this.peers = Array.isArray(m.peers) ? m.peers.slice(0, 200).map((p) => ({ conn: String(p.conn), member: String(p.member), status: typeof p.status === 'string' ? p.status : null })) : [];
                if (this.peers.some((p) => !this.relay.people.some((x) => x.id === p.member)))
                    await this.relay.refresh();
                await this.presence();
                return;
            case 'pull':
                this.emit('pull');
                return;
            case 'console': {
                const e = await this.event(m);
                if (e)
                    this.emit('console', e);
                return;
            }
            case 'chat': {
                const c = await this.chatOf(m);
                if (c)
                    this.emit('chat', c);
                return;
            }
            case 'note': {
                const o = await this.open('note', m);
                const n = o && readNote({ ...o, user: this.relay.nameOf(String(m.member)) });
                if (n)
                    this.emit('note', n);
                return;
            }
            default:
        }
    }
    async open(kind, m) {
        const box = Buffer.from(String(m.data ?? ''), 'base64url');
        if (!this.relay.knows(box))
            await this.relay.refresh();
        return parse(this.relay.unlock(`live:${kind}:${String(m.member)}`, box).toString('utf8'));
    }
    async event(m) {
        const o = await this.open('console', m);
        return o && readEvent({ ...o, user: this.relay.nameOf(String(m.member)), userId: m.member });
    }
    async chatOf(m) {
        const o = await this.open('chat', m);
        return o && cleanChat({ ...o, user: this.relay.nameOf(String(m.member)), userId: m.member });
    }
    async presence() {
        const users = [];
        for (const p of this.peers) {
            const status = p.status ? await this.open('status', { member: p.member, data: p.status }).catch(() => null) : null;
            const u = readUser({ ...status, connId: p.conn, name: this.relay.nameOf(p.member), userId: p.member });
            if (u)
                users.push(u);
        }
        this.users = users;
        this.emit('change');
    }
    send(kind, o, extra = {}) {
        if (!this.connected || this.socket?.readyState !== WebSocket.OPEN)
            return;
        this.socket.send(JSON.stringify({ type: kind, ...extra, data: this.relay.lock(`live:${kind}:${this.relay.member}`, Buffer.from(JSON.stringify(o))).toString('base64url') }));
    }
    console(event) { const clean = cleanEvent({ ...event }); if (clean)
        this.send('console', clean); }
    status(s) { this.send('status', { ...s, files: s.files.slice(0, 50) }); }
    chat(text) { const t = plainText(text, MAX_CHAT).trim(); if (t)
        this.send('chat', { id: newId(8), time: new Date().toISOString(), text: t }); }
    note(text, to) {
        this.send('note', { id: newId(8), time: new Date().toISOString(), text: oneLine(text, 1000), ai: this.users.find((u) => u.connId === this.connId)?.ai ?? '' }, to ? { to } : {});
    }
    /** The server tells the others itself. */
    pushed() { }
    close() {
        this.closed = true;
        if (this.timer)
            clearTimeout(this.timer);
        this.socket?.terminate();
    }
}
