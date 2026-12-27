import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import type { HiveApp } from './app.js';
import type { Setup } from './setup.js';
import { parse, sameText } from './hub.js';
import { sha256 } from './lock.js';
import { errorText, isInside } from './util.js';

const PAGE = fileURLToPath(new URL('./ui', import.meta.url));
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
/** What the viewer may hand out. Anything else is only bytes. */
const VIEW_TYPES: Record<string, string> = { ...TYPES, '.htm': 'text/html; charset=utf-8', '.mjs': 'text/javascript', '.json': 'application/json', '.gltf': 'model/gltf+json', '.wasm': 'application/wasm', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif', '.woff': 'font/woff', '.ttf': 'font/ttf', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.mp4': 'video/mp4', '.webm': 'video/webm' };

/**
 * The page on this PC. Listens on 127.0.0.1 only. A socket needs the right Host and Origin,
 * then the random token as its first message, before it can do anything.
 */
export class UiServer {
  readonly token = randomBytes(32).toString('base64url');
  port = 0;
  /** The secret address of the project's files. It opens nothing else. */
  private readonly view = `/view/${randomBytes(32).toString('base64url')}/`;
  private readonly setup: Setup | null;
  private readonly http: Server;
  private readonly wss: WebSocketServer;
  private readonly open = new Set<WebSocket>();

  private app: HiveApp | null = null;
  private readonly listeners: Record<string, (x?: unknown) => void> = {
    state: () => this.toAll({ type: 'state', state: this.app!.state() }),
    console: (event) => this.toAll({ type: 'console', event }),
    chat: (message) => this.toAll({ type: 'chat', message }),
    chatReset: () => this.toAll({ type: 'chatAll', messages: this.app!.chat }),
    terminal: () => this.toAll({ type: 'terminal' }),
    consoleReset: () => this.toAll({ type: 'consoleAll', events: this.app!.console }),
  };

  /** Shows one project, or the start page that opens projects. */
  constructor(shown: HiveApp | Setup, private readonly page = PAGE) {
    this.setup = 'state' in shown && 'leave' in shown.calls ? (shown as Setup) : null;
    this.http = createServer((req, res) => {
      const here = `http://127.0.0.1:${this.port}`;
      const headers = {
        'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; connect-src ws://127.0.0.1:${this.port} ${here}/view/ data: blob:; frame-src http://localhost:${this.port}/view/; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store', 'Cross-Origin-Resource-Policy': 'same-origin',
      };
      // Pages from the project run under another name for this PC, so the browser gives them a process of their own and a stuck one can't freeze the app.
      const boxed = req.headers.host === `localhost:${this.port}` && !!req.url?.startsWith(this.view);
      if (!(boxed || this.goodHost(req)) || req.method !== 'GET') { res.writeHead(403, headers).end('Forbidden'); return; }
      if (req.url?.startsWith(this.view)) {
        // Teammates' files: a page in here gets no origin, no internet and no way to the rest of the app.
        const box = { ...headers, 'Content-Security-Policy': `sandbox allow-scripts allow-pointer-lock; default-src http://${req.headers.host}${this.view} data: blob: 'unsafe-inline' 'unsafe-eval'; base-uri 'none'; form-action 'none'; frame-ancestors ${here}`,
          'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin', 'X-DNS-Prefetch-Control': 'off' };
        let path = '';
        try { path = decodeURIComponent(req.url.slice(this.view.length).split(/[?#]/)[0]!); } catch { /* not found */ }
        const data = this.app?.view(path);
        if (!data) { res.writeHead(404, box).end('Not found'); return; }
        res.writeHead(200, { ...box, 'Access-Control-Expose-Headers': 'ETag', ETag: `"${sha256(data)}"`, 'Content-Type': VIEW_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream' }).end(data);
        return;
      }
      let file: string;
      try { file = join(this.page, normalize(decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname))); } catch { res.writeHead(400, headers).end(); return; }
      if (file === join(this.page, '/') || file === this.page) file = join(this.page, 'index.html');
      const type = TYPES[extname(file)];
      if (!type || !isInside(this.page, file)) { res.writeHead(404, headers).end('Not found'); return; }
      let data: Buffer;
      try { data = readFileSync(file); } catch { res.writeHead(404, headers).end('Not found'); return; }
      res.writeHead(200, { ...headers, 'Content-Type': type }).end(data);
    });
    this.wss = new WebSocketServer({ server: this.http, path: '/ui', maxPayload: 70 * 1024 * 1024 /* a 50 MB file as base64 */, perMessageDeflate: false,
      verifyClient: ({ req }: { req: IncomingMessage }) => this.goodHost(req) && req.headers.origin === `http://127.0.0.1:${this.port}` });
    this.wss.on('connection', (s) => this.connect(s));
    this.wss.on('error', () => { /* reported through http */ });
    if (this.setup) {
      this.setup.on('setup', () => this.toAll({ type: 'setup', setup: this.setup!.state() }));
      this.setup.on('app', (app: HiveApp | null) => this.show(app));
    } else this.show(shown as HiveApp);
  }

  private show(app: HiveApp | null): void {
    for (const [name, f] of Object.entries(this.listeners)) { this.app?.off(name, f); app?.on(name, f); }
    this.app = app;
    for (const s of this.open) this.greet(s);
  }

  private greet(socket: WebSocket): void {
    const send = (o: object): void => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(o)); };
    if (this.setup) send({ type: 'setup', setup: { ...this.setup.state(), open: !!this.app } });
    if (!this.app) return;
    send({ type: 'view', at: this.view });
    send({ type: 'consoleAll', events: this.app.console });
    send({ type: 'chatAll', messages: this.app.chat });
    send({ type: 'state', state: this.app.state() });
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
      this.greet(socket);
      socket.on('message', (d) => void this.call(socket, parse(d.toString())));
    });
  }

  private async call(socket: WebSocket, m: Record<string, unknown> | null): Promise<void> {
    if (m?.type !== 'call' || typeof m.id !== 'number' || typeof m.name !== 'string') return;
    const reply = (o: object): void => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ type: 'reply', id: m.id, ...o })); };
    const calls = [this.setup?.calls, this.app?.calls].find((c) => c && Object.hasOwn(c, m.name as string)) as Record<string, (a: unknown) => Promise<unknown>> | undefined;
    if (!calls) { reply({ error: 'Unknown action.' }); return; }
    try {
      const args = m.args && typeof m.args === 'object' ? m.args : {};
      reply({ result: await calls[m.name]!(args) });
    } catch (e) { reply({ error: errorText(e) }); }
  }

  async close(): Promise<void> {
    for (const s of this.wss.clients) s.terminate();
    this.wss.close();
    this.http.closeAllConnections();
    await new Promise((r) => this.http.close(r));
  }
}
