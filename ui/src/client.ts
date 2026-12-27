import { useEffect, useState } from 'react';
import type { AppState, ChatMessage, ConsoleEvent, SetupCalls, SetupState, UiCalls } from '../../src/shared/types.ts';

const KEY = 'hivemind-token';

/** The token arrives after # and is taken out of the address bar at once. */
function takeToken(): string {
  const fromLink = location.hash.slice(1);
  if (fromLink) {
    sessionStorage.setItem(KEY, fromLink);
    history.replaceState(null, '', location.pathname);
  }
  return sessionStorage.getItem(KEY) ?? '';
}

type Link = 'connecting' | 'open' | 'closed' | 'denied';

class Client {
  state: AppState | null = null;
  events: ConsoleEvent[] = [];
  chat: ChatMessage[] = [];
  /** Only set when HiveMind was started with its start page. */
  setup: SetupState | null = null;
  /** Where this PC serves the project's files. */
  view = '';
  /** The terminal has new text. */
  terminal: () => void = () => undefined;
  link: Link = 'connecting';
  private readonly token = takeToken();
  private socket: WebSocket | null = null;
  private next = 1;
  private readonly waiting = new Map<number, { ok: (v: never) => void; fail: (e: Error) => void }>();
  private readonly listeners = new Set<() => void>();

  constructor() { this.connect(); }

  private connect(): void {
    const s = new WebSocket(`ws://${location.host}/ui`);
    this.socket = s;
    s.onopen = () => s.send(JSON.stringify({ type: 'token', token: this.token }));
    s.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.type === 'terminal') { this.terminal(); return; }
      if (m.type === 'state') { this.state = m.state; this.link = 'open'; }
      else if (m.type === 'setup') {
        this.setup = m.setup; this.link = 'open';
        if (!m.setup.open) { this.state = null; this.events = []; this.chat = []; }
      } else if (m.type === 'view') { this.view = m.at; this.terminal(); }
      else if (m.type === 'consoleAll') this.events = m.events;
      else if (m.type === 'console') this.events = [...this.events, m.event].slice(-1000);
      else if (m.type === 'chatAll') this.chat = m.messages;
      else if (m.type === 'chat') this.chat = [...this.chat, m.message].slice(-1000);
      else if (m.type === 'reply') {
        const w = this.waiting.get(m.id);
        this.waiting.delete(m.id);
        if (m.error) w?.fail(new Error(m.error)); else w?.ok(m.result as never);
        return;
      }
      this.tell();
    };
    s.onclose = (e) => {
      for (const w of this.waiting.values()) w.fail(new Error('HiveMind closed before it could answer.'));
      this.waiting.clear();
      this.link = e.code === 4003 ? 'denied' : 'closed';
      this.tell();
      if (this.link === 'closed') setTimeout(() => this.connect(), 1500);
    };
  }

  call<K extends keyof UiCalls>(name: K, args: UiCalls[K]['args']): Promise<UiCalls[K]['result']> { return this.send(name, args); }
  setupCall<K extends keyof SetupCalls>(name: K, args: SetupCalls[K]['args']): Promise<SetupCalls[K]['result']> { return this.send(name, args); }

  private send<R>(name: string, args: object): Promise<R> {
    return new Promise((ok, fail) => {
      if (this.socket?.readyState !== WebSocket.OPEN) { fail(new Error('HiveMind is not running on this PC.')); return; }
      const id = this.next++;
      this.waiting.set(id, { ok: ok as (v: never) => void, fail });
      this.socket.send(JSON.stringify({ type: 'call', id, name, args }));
    });
  }

  watch(f: () => void): () => void { this.listeners.add(f); return () => this.listeners.delete(f); }
  private tell(): void { for (const f of this.listeners) f(); }
}

export const client = new Client();

export function useClient(): Client {
  const [, bump] = useState(0);
  useEffect(() => client.watch(() => bump((n) => n + 1)), []);
  return client;
}
