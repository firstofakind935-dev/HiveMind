import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { cleanChat, cleanEvent, MAX_CHAT, parse } from './hub.js';
import { readEvent, readNote, readUser } from './live.js';
import { OFFLINE, OUT, type Relay } from './relay.js';
import type { ChatMessage, ConsoleEvent, OnlineUser, SyncStatus } from './shared/types.js';
import { newId, oneLine, plainText } from './util.js';

/** The same job as LiveClient, through the HiveMind server. Every text is locked with the group's key. */
export class RelayLive extends EventEmitter {
  connected = false;
  message = 'Connecting…';
  users: OnlineUser[] = [];
  connId = '';
  private socket: WebSocket | null = null;
  private timer: NodeJS.Timeout | null = null;
  private wait = 1000;
  private closed = false;
  private peers: { conn: string; member: string; status: string | null }[] = [];
  private work: Promise<unknown> = Promise.resolve();

  constructor(private readonly relay: Relay) { super(); }

  start(): void { void this.connect(); }

  private async connect(): Promise<void> {
    if (this.closed) return;
    let server: string;
    try { server = await this.relay.server(); } catch (e) {
      this.message = e instanceof Error ? e.message : OFFLINE;
      if (!this.closed) { this.timer = setTimeout(() => this.start(), this.wait); this.wait = Math.min(this.wait * 2, 30_000); }
      this.emit('change');
      return;
    }
    if (this.closed) return;
    const socket = new WebSocket(`${server.replace(/^http/, 'ws')}/v1/groups/${this.relay.group}/live`, { handshakeTimeout: 10_000, maxPayload: 64 * 1024 * 1024, perMessageDeflate: false, headers: { authorization: this.relay.auth } });
    this.socket = socket;
    let quiet: NodeJS.Timeout | undefined;
    let out = false;
    const heard = (): void => { clearTimeout(quiet); quiet = setTimeout(() => socket.terminate(), 50_000); };
    socket.on('open', heard);
    socket.on('ping', heard);
    socket.on('message', (raw) => {
      heard();
      const m = parse(String(raw));
      // One after the other: a message may have to wait for a new key.
      if (m) this.work = this.work.then(() => (this.closed || this.socket !== socket ? undefined : this.read(m))).catch(() => undefined);
    });
    socket.on('unexpected-response', (_req, res) => { out = res.statusCode === 401; socket.terminate(); });
    socket.on('error', () => undefined);
    socket.on('close', (code) => {
      clearTimeout(quiet);
      if (code === 4003) out = true;
      this.connected = false; this.users = []; this.peers = [];
      this.message = out ? OUT : OFFLINE;
      if (!this.closed) { this.timer = setTimeout(() => this.start(), out ? 300_000 : this.wait); this.wait = Math.min(this.wait * 2, 30_000); }
      this.emit('change');
      if (out) this.emit('pull'); // the sync says it too
    });
  }

  private async read(m: Record<string, unknown>): Promise<void> {
    switch (m.type) {
      case 'welcome': {
        await this.relay.refresh();
        this.connId = String(m.conn ?? '');
        const all = async <T>(list: unknown, get: (o: Record<string, unknown>) => Promise<T | null>): Promise<T[]> => {
          const found: T[] = [];
          for (const o of Array.isArray(list) ? list.slice(-500) : []) { const x = await get(o as Record<string, unknown>).catch(() => null); if (x) found.push(x); }
          return found;
        };
        const history = await all(m.console, (o) => this.event(o));
        const chat = await all(m.chat, (o) => this.chatOf(o));
        this.connected = true; this.message = ''; this.wait = 1000;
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
        this.peers = Array.isArray(m.peers) ? m.peers.slice(0, 200).map((p: Record<string, unknown>) => ({ conn: String(p.conn), member: String(p.member), status: typeof p.status === 'string' ? p.status : null })) : [];
        if (this.peers.some((p) => !this.relay.people.some((x) => x.id === p.member))) await this.relay.refresh();
        await this.presence();
        return;
      case 'pull': this.emit('pull'); return;
      case 'console': { const e = await this.event(m); if (e) this.emit('console', e); return; }
      case 'chat': { const c = await this.chatOf(m); if (c) this.emit('chat', c); return; }
      case 'note': {
        const o = await this.open('note', m);
        const n = o && readNote({ ...o, user: this.relay.nameOf(String(m.member)) });
        if (n) this.emit('note', n);
        return;
      }
      default:
    }
  }

  private async open(kind: string, m: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const box = Buffer.from(String(m.data ?? ''), 'base64url');
    if (!this.relay.knows(box)) await this.relay.refresh();
    return parse(this.relay.unlock(`live:${kind}:${String(m.member)}`, box).toString('utf8'));
  }
  private async event(m: Record<string, unknown>): Promise<ConsoleEvent | null> {
    const o = await this.open('console', m);
    return o && readEvent({ ...o, user: this.relay.nameOf(String(m.member)), userId: m.member });
  }
  private async chatOf(m: Record<string, unknown>): Promise<ChatMessage | null> {
    const o = await this.open('chat', m);
    return o && cleanChat({ ...o, user: this.relay.nameOf(String(m.member)), userId: m.member });
  }
  private async presence(): Promise<void> {
    const users: OnlineUser[] = [];
    for (const p of this.peers) {
      const status = p.status ? await this.open('status', { member: p.member, data: p.status }).catch(() => null) : null;
      const u = readUser({ ...status, connId: p.conn, name: this.relay.nameOf(p.member), userId: p.member });
      if (u) users.push(u);
    }
    this.users = users;
    this.emit('change');
  }

  private send(kind: string, o: unknown, extra: object = {}): void {
    if (!this.connected || this.socket?.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify({ type: kind, ...extra, data: this.relay.lock(`live:${kind}:${this.relay.member}`, Buffer.from(JSON.stringify(o))).toString('base64url') }));
  }
  console(event: ConsoleEvent): void { const clean = cleanEvent({ ...event }); if (clean) this.send('console', clean); }
  status(s: { ai: string; aiRunning: boolean; sync: SyncStatus; task: string; files: string[] }): void { this.send('status', { ...s, files: s.files.slice(0, 50) }); }
  chat(text: string): void { const t = plainText(text, MAX_CHAT).trim(); if (t) this.send('chat', { id: newId(8), time: new Date().toISOString(), text: t }); }
  note(text: string, to: string | null): void {
    this.send('note', { id: newId(8), time: new Date().toISOString(), text: oneLine(text, 1000), ai: this.users.find((u) => u.connId === this.connId)?.ai ?? '' }, to ? { to } : {});
  }
  /** The server tells the others itself. */
  pushed(): void { /* nothing to do */ }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.socket?.terminate();
  }
}
