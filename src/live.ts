import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import type { AiNote, ChatMessage, ConsoleEvent, OnlineUser, SyncStatus } from './shared/types.js';
import { cleanChat, cleanEvent, parse, proof, sameText } from './hub.js';
import { oneLine } from './util.js';

export const DEFAULT_PORT = 4747;

export function liveUrl(address: string): string {
  const text = address.trim();
  const url = new URL(/^wss?:\/\//i.test(text) ? text : `ws://${text}`);
  if (!/^wss?:$/.test(url.protocol) || !url.hostname || url.username || url.password) throw new Error('That server address is not valid.');
  if (!url.port && url.protocol === 'ws:' && !/:80\/?$/.test(text)) url.port = String(DEFAULT_PORT);
  url.pathname = '/live'; url.search = ''; url.hash = '';
  return url.toString();
}

/**
 * Connection to the live server. It understands console text, chat, notes for the AI,
 * who is online, "go pull", and refusals. Whatever else a server sends is ignored.
 *
 * Events: change, console(event), history(events), chat(message), chatHistory(messages), note(note), pull
 */
export class LiveClient extends EventEmitter {
  connected = false;
  message = 'Connecting…';
  refused = false;
  users: OnlineUser[] = [];
  connId = '';
  private socket: WebSocket | null = null;
  private timer: NodeJS.Timeout | null = null;
  private wait = 1000;
  private closed = false;

  constructor(private readonly url: string, private readonly code: string, private readonly me: { name: string; userId: string }) { super(); }

  start(): void {
    if (this.closed) return;
    const socket = new WebSocket(this.url, { handshakeTimeout: 8000, maxPayload: 16 * 1024 * 1024, perMessageDeflate: false });
    this.socket = socket;
    const nonce = randomBytes(24).toString('hex');
    let serverNonce = '';
    let quiet: NodeJS.Timeout | undefined;
    const heard = (): void => { clearTimeout(quiet); quiet = setTimeout(() => socket.terminate(), 50_000); };
    socket.on('open', heard);
    socket.on('ping', heard);
    socket.on('message', (data) => {
      heard();
      const m = parse(data.toString());
      if (!m) return;
      if (m.type === 'refused') { this.message = oneLine(String(m.reason ?? 'Refused.'), 200); this.refused = true; return; }
      if (!this.connected) {
        if (m.type === 'challenge' && !serverNonce && typeof m.nonce === 'string') {
          serverNonce = m.nonce;
          socket.send(JSON.stringify({ type: 'hello', nonce, proof: proof(this.code, 'client', nonce, serverNonce), name: this.me.name, userId: this.me.userId }));
        } else if (m.type === 'welcome' && serverNonce) {
          if (typeof m.proof !== 'string' || !sameText(m.proof, proof(this.code, 'server', serverNonce, nonce))) { this.message = 'That is not your host\'s server.'; socket.terminate(); return; }
          this.connected = true; this.refused = false; this.message = ''; this.wait = 1000;
          this.emit('history', Array.isArray(m.history) ? m.history.map(readEvent).filter(Boolean) : []);
          this.connId = String(m.connId ?? '');
          this.emit('chatHistory', Array.isArray(m.chat) ? m.chat.map(cleanChat).filter((c): c is ChatMessage => !!c) : []);
          this.emit('change');
          this.emit('pull');
        }
        return;
      }
      if (m.type === 'console') { const e = readEvent(m.event); if (e) this.emit('console', e); }
      else if (m.type === 'presence' && Array.isArray(m.users)) { this.users = m.users.slice(0, 100).map(readUser).filter((u): u is OnlineUser => !!u); this.emit('change'); }
      else if (m.type === 'chat') { const c = cleanChat(m.message); if (c) this.emit('chat', c); }
      else if (m.type === 'note') { const n = readNote(m.note); if (n) this.emit('note', n); }
      else if (m.type === 'pull') this.emit('pull');
    });
    socket.on('error', () => { if (!this.refused) this.message = 'The host is offline. Sync still works through the repo.'; });
    socket.on('close', () => {
      clearTimeout(quiet);
      const was = this.connected;
      this.connected = false; this.users = [];
      if (was) this.message = 'The host is offline. Sync still works through the repo.';
      if (!this.closed) {
        this.timer = setTimeout(() => this.start(), this.refused ? 65_000 : this.wait);
        this.wait = Math.min(this.wait * 2, 30_000);
      }
      this.emit('change');
    });
  }

  private send(o: unknown): void { if (this.connected && this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(o)); }
  console(event: ConsoleEvent): void { this.send({ type: 'console', event }); }
  status(s: { ai: string; aiRunning: boolean; sync: SyncStatus; task: string; files: string[] }): void { this.send({ type: 'status', ...s }); }
  chat(text: string): void { this.send({ type: 'chat', text }); }
  note(text: string, to: string | null): void { this.send({ type: 'note', text, to }); }
  pushed(): void { this.send({ type: 'pushed' }); }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.socket?.terminate();
  }
}

export function readEvent(v: unknown): ConsoleEvent | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const clean = cleanEvent(o);
  return clean && { ...clean, user: oneLine(String(o.user ?? ''), 60) || 'unknown', userId: String(o.userId ?? '').slice(0, 64) };
}

export function readNote(v: unknown): AiNote | null {
  const c = cleanChat(v);
  return c && { id: c.id, time: c.time, user: c.user, text: oneLine(c.text, 1000), ai: oneLine(String((v as Record<string, unknown>).ai ?? ''), 40) || 'AI' };
}

export function readUser(v: unknown): OnlineUser | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  return { connId: String(o.connId ?? '').slice(0, 40), name: oneLine(String(o.name ?? ''), 60) || 'unknown', userId: String(o.userId ?? '').slice(0, 64),
    ai: oneLine(String(o.ai ?? ''), 40), aiRunning: o.aiRunning === true, sync: (['idle', 'syncing', 'offline', 'approval', 'conflict', 'blocked', 'error'] as const).find((s) => s === o.sync) ?? 'idle',
    task: oneLine(String(o.task ?? ''), 300), files: Array.isArray(o.files) ? o.files.filter((f): f is string => typeof f === 'string').slice(0, 50).map((f) => oneLine(f, 200)) : [] };
}
