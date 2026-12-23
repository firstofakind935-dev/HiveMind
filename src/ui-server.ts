import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import type { HiveApp } from './app.js';
import { parse, sameText } from './hub.js';
import { errorText, isInside } from './util.js';

const PAGE = fileURLToPath(new URL('./ui', import.meta.url));
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

/**
 * The page on this PC. Listens on 127.0.0.1 only. A socket needs the right Host and Origin,
 * then the random token as its first message, before it can do anything.
 */
export class UiServer {
  readonly token = randomBytes(32).toString('base64url');
  port = 0;
  private readonly http: Server;
  private readonly wss: WebSocketServer;
  private readonly open = new Set<WebSocket>();

  constructor(private readonly app: HiveApp, private readonly page = PAGE) {
    this.http = createServer((req, res) => {
      const headers = {
        'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src ws://127.0.0.1:${this.port}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store', 'Cross-Origin-Resource-Policy': 'same-origin',
      };
      if (!this.goodHost(req) || req.method !== 'GET') { res.writeHead(403, headers).end('Forbidden'); return; }
      let file: string;
      try { file = join(this.page, normalize(decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname))); } catch { res.writeHead(400, headers).end(); return; }
      if (file === join(this.page, '/') || file === this.page) file = join(this.page, 'index.html');
      const type = TYPES[extname(file)];
      if (!type || !isInside(this.page, file)) { res.writeHead(404, headers).end('Not found'); return; }
      let data: Buffer;
      try { data = readFileSync(file); } catch { res.writeHead(404, headers).end('Not found'); return; }
      res.writeHead(200, { ...headers, 'Content-Type': type }).end(data);
    });
    this.wss = new WebSocketServer({ server: this.http, path: '/ui', maxPayload: 4 * 1024 * 1024, perMessageDeflate: false,
      verifyClient: ({ req }: { req: IncomingMessage }) => this.goodHost(req) && req.headers.origin === `http://127.0.0.1:${this.port}` });
    this.wss.on('connection', (s) => this.connect(s));
    this.wss.on('error', () => { /* reported through http */ });
    app.on('state', () => this.toAll({ type: 'state', state: app.state() }));
    app.on('console', (event) => this.toAll({ type: 'console', event }));
    app.on('chat', (message) => this.toAll({ type: 'chat', message }));
    app.on('chatReset', () => this.toAll({ type: 'chatAll', messages: app.chat }));
    app.on('consoleReset', () => this.toAll({ type: 'consoleAll', events: app.console }));
  }

  /** Stops other sites from reaching us through a DNS name that points here. */
  private goodHost(req: IncomingMessage): boolean { return req.headers.host === `127.0.0.1:${this.port}`; }

  async listen(preferred: number): Promise<string> {
    const tryPort = (port: number): Promise<void> => new Promise((resolve, reject) => {
      this.http.once('error', reject);
      this.http.listen(port, '127.0.0.1', () => { this.http.off('error', reject); resolve(); });
    });
    try { await tryPort(preferred); } catch (e) {
      if (!['EADDRINUSE', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
      await tryPort(0);
    }
    this.port = (this.http.address() as AddressInfo).port;
    return this.url;
  }

  /** The token sits after #, so browsers never send it in a request. */
  get url(): string { return `http://127.0.0.1:${this.port}/#${this.token}`; }

  private toAll(o: unknown): void {
    const text = JSON.stringify(o);
    for (const s of this.open) if (s.readyState === s.OPEN) s.send(text);
  }

  private connect(socket: WebSocket): void {
    const timer = setTimeout(() => socket.close(4001), 5000);
    socket.on('error', () => socket.terminate());
    socket.on('close', () => { clearTimeout(timer); this.open.delete(socket); });
    socket.once('message', (data) => {
      clearTimeout(timer);
      const m = parse(data.toString());
      if (m?.type !== 'token' || typeof m.token !== 'string' || !sameText(m.token, this.token)) { socket.close(4003); return; }
      this.open.add(socket);
      socket.send(JSON.stringify({ type: 'state', state: this.app.state() }));
      socket.send(JSON.stringify({ type: 'consoleAll', events: this.app.console }));
      socket.send(JSON.stringify({ type: 'chatAll', messages: this.app.chat }));
      socket.on('message', (d) => void this.call(socket, parse(d.toString())));
    });
  }

  private async call(socket: WebSocket, m: Record<string, unknown> | null): Promise<void> {
    if (m?.type !== 'call' || typeof m.id !== 'number' || typeof m.name !== 'string') return;
    const reply = (o: object): void => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ type: 'reply', id: m.id, ...o })); };
    if (!Object.hasOwn(this.app.calls, m.name)) { reply({ error: 'Unknown action.' }); return; }
    try {
      const args = m.args && typeof m.args === 'object' ? m.args : {};
      const run = this.app.calls[m.name as keyof HiveApp['calls']] as (a: unknown) => Promise<unknown>;
      reply({ result: await run(args) });
    } catch (e) { reply({ error: errorText(e) }); }
  }

  async close(): Promise<void> {
    for (const s of this.wss.clients) s.terminate();
    this.wss.close();
    this.http.closeAllConnections();
    await new Promise((r) => this.http.close(r));
  }
}
