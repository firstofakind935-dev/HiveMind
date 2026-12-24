import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { cleanChat, cleanEvent, parse, proof, sameText } from './hub.js';
import { oneLine } from './util.js';
export const DEFAULT_PORT = 4747;
export function liveUrl(address) {
    const text = address.trim();
    const url = new URL(/^wss?:\/\//i.test(text) ? text : `ws://${text}`);
    if (!/^wss?:$/.test(url.protocol) || !url.hostname || url.username || url.password)
        throw new Error('That server address is not valid.');
    if (!url.port && url.protocol === 'ws:' && !/:80\/?$/.test(text))
        url.port = String(DEFAULT_PORT);
    url.pathname = '/live';
    url.search = '';
    url.hash = '';
    return url.toString();
}
/**
 * Connection to the live server. It understands console text, chat, notes for the AI,
 * who is online, "go pull", and refusals. Whatever else a server sends is ignored.
 *
 * Events: change, console(event), history(events), chat(message), chatHistory(messages), note(note), pull
 */
export class LiveClient extends EventEmitter {
    url;
    code;
    me;
    connected = false;
    message = 'Connecting…';
    refused = false;
    users = [];
    connId = '';
    socket = null;
    timer = null;
    wait = 1000;
    closed = false;
    constructor(url, code, me) {
        super();
        this.url = url;
        this.code = code;
        this.me = me;
    }
    start() {
        if (this.closed)
            return;
        const socket = new WebSocket(this.url, { handshakeTimeout: 8000, maxPayload: 16 * 1024 * 1024, perMessageDeflate: false });
        this.socket = socket;
        const nonce = randomBytes(24).toString('hex');
        let serverNonce = '';
        let quiet;
        const heard = () => { clearTimeout(quiet); quiet = setTimeout(() => socket.terminate(), 50_000); };
        socket.on('open', heard);
        socket.on('ping', heard);
        socket.on('message', (data) => {
            heard();
            const m = parse(data.toString());
            if (!m)
                return;
            if (m.type === 'refused') {
                this.message = oneLine(String(m.reason ?? 'Refused.'), 200);
                this.refused = true;
                return;
            }
            if (!this.connected) {
                if (m.type === 'challenge' && !serverNonce && typeof m.nonce === 'string') {
                    serverNonce = m.nonce;
                    socket.send(JSON.stringify({ type: 'hello', nonce, proof: proof(this.code, 'client', nonce, serverNonce), name: this.me.name, userId: this.me.userId }));
                }
                else if (m.type === 'welcome' && serverNonce) {
                    if (typeof m.proof !== 'string' || !sameText(m.proof, proof(this.code, 'server', serverNonce, nonce))) {
                        this.message = 'That is not your host\'s server.';
                        socket.terminate();
                        return;
                    }
                    this.connected = true;
                    this.refused = false;
                    this.message = '';
                    this.wait = 1000;
                    this.emit('history', Array.isArray(m.history) ? m.history.map(readEvent).filter(Boolean) : []);
                    this.connId = String(m.connId ?? '');
                    this.emit('chatHistory', Array.isArray(m.chat) ? m.chat.map(cleanChat).filter((c) => !!c) : []);
                    this.emit('change');
                    this.emit('pull');
                }
                return;
            }
            if (m.type === 'console') {
                const e = readEvent(m.event);
                if (e)
                    this.emit('console', e);
            }
            else if (m.type === 'presence' && Array.isArray(m.users)) {
                this.users = m.users.slice(0, 100).map(readUser).filter((u) => !!u);
                this.emit('change');
            }
            else if (m.type === 'chat') {
                const c = cleanChat(m.message);
                if (c)
                    this.emit('chat', c);
            }
            else if (m.type === 'note') {
                const n = readNote(m.note);
                if (n)
                    this.emit('note', n);
            }
            else if (m.type === 'pull')
                this.emit('pull');
        });
        socket.on('error', () => { if (!this.refused)
            this.message = 'The host is offline. Sync still works through the repo.'; });
        socket.on('close', () => {
            clearTimeout(quiet);
            const was = this.connected;
            this.connected = false;
            this.users = [];
            if (was)
                this.message = 'The host is offline. Sync still works through the repo.';
            if (!this.closed) {
                this.timer = setTimeout(() => this.start(), this.refused ? 65_000 : this.wait);
                this.wait = Math.min(this.wait * 2, 30_000);
            }
            this.emit('change');
        });
    }
    send(o) { if (this.connected && this.socket?.readyState === WebSocket.OPEN)
        this.socket.send(JSON.stringify(o)); }
    console(event) { this.send({ type: 'console', event }); }
    status(s) { this.send({ type: 'status', ...s }); }
    chat(text) { this.send({ type: 'chat', text }); }
    note(text, to) { this.send({ type: 'note', text, to }); }
    pushed() { this.send({ type: 'pushed' }); }
    close() {
        this.closed = true;
        if (this.timer)
            clearTimeout(this.timer);
        this.socket?.terminate();
    }
}
export function readEvent(v) {
    if (!v || typeof v !== 'object')
        return null;
    const o = v;
    const clean = cleanEvent(o);
    return clean && { ...clean, user: oneLine(String(o.user ?? ''), 60) || 'unknown', userId: String(o.userId ?? '').slice(0, 64) };
}
export function readNote(v) {
    const c = cleanChat(v);
    return c && { id: c.id, time: c.time, user: c.user, text: oneLine(c.text, 1000), ai: oneLine(String(v.ai ?? ''), 40) || 'AI' };
}
export function readUser(v) {
    if (!v || typeof v !== 'object')
        return null;
    const o = v;
    return { connId: String(o.connId ?? '').slice(0, 40), name: oneLine(String(o.name ?? ''), 60) || 'unknown', userId: String(o.userId ?? '').slice(0, 64),
        ai: oneLine(String(o.ai ?? ''), 40), aiRunning: o.aiRunning === true, sync: ['idle', 'syncing', 'offline', 'approval', 'conflict', 'blocked', 'error'].find((s) => s === o.sync) ?? 'idle',
        task: oneLine(String(o.task ?? ''), 300), files: Array.isArray(o.files) ? o.files.filter((f) => typeof f === 'string').slice(0, 50).map((f) => oneLine(f, 200)) : [] };
}
