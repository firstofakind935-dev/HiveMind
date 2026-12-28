import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { parse, sameText } from './hub.js';
import { sha256 } from './lock.js';
import { errorText, isInside } from './util.js';
const PAGE = fileURLToPath(new URL('./ui', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
/** What the viewer may hand out. Anything else is only bytes. */
const VIEW_TYPES = { ...TYPES, '.htm': 'text/html; charset=utf-8', '.mjs': 'text/javascript', '.json': 'application/json', '.gltf': 'model/gltf+json', '.wasm': 'application/wasm', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif', '.woff': 'font/woff', '.ttf': 'font/ttf', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.mp4': 'video/mp4', '.webm': 'video/webm' };
/**
 * The page on this PC. Listens on 127.0.0.1 only. A socket needs the right Host and Origin,
 * then the random token as its first message, before it can do anything.
 */
export class UiServer {
    page;
    token = randomBytes(32).toString('base64url');
    port = 0;
    /** The secret address of the project's files. It opens nothing else. */
    view = `/view/${randomBytes(32).toString('base64url')}/`;
    setup;
    http;
    wss;
    open = new Set();
    app = null;
    listeners = {
        state: () => this.toAll({ type: 'state', state: this.app.state() }),
        console: (event) => this.toAll({ type: 'console', event }),
        chat: (message) => this.toAll({ type: 'chat', message }),
        chatReset: () => this.toAll({ type: 'chatAll', messages: this.app.chat }),
        terminal: () => this.toAll({ type: 'terminal' }),
        consoleReset: () => this.toAll({ type: 'consoleAll', events: this.app.console }),
    };
    /** Shows one project, or the start page that opens projects. */
    constructor(shown, page = PAGE) {
        this.page = page;
        this.setup = 'state' in shown && 'leave' in shown.calls ? shown : null;
        this.http = createServer((req, res) => {
            const here = `http://127.0.0.1:${this.port}`;
            const headers = {
                'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; connect-src ws://127.0.0.1:${this.port} ${here}/view/ data: blob:; frame-src http://localhost:${this.port}/view/; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
                'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store', 'Cross-Origin-Resource-Policy': 'same-origin',
            };
            // Pages from the project run under another name for this PC, so the browser gives them a process of their own and a stuck one can't freeze the app.
            const boxed = req.headers.host === `localhost:${this.port}` && !!req.url?.startsWith(this.view);
            if (!(boxed || this.goodHost(req)) || req.method !== 'GET') {
                res.writeHead(403, headers).end('Forbidden');
                return;
            }
            if (req.url?.startsWith(this.view)) {
                // Teammates' files: a page in here gets no origin, no internet and no way to the rest of the app.
                const box = { ...headers, 'Content-Security-Policy': `sandbox allow-scripts allow-pointer-lock; default-src http://${req.headers.host}${this.view} data: blob: 'unsafe-inline' 'unsafe-eval'; base-uri 'none'; form-action 'none'; frame-ancestors ${here}`,
                    'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin', 'X-DNS-Prefetch-Control': 'off' };
                let path = '';
                try {
                    path = decodeURIComponent(req.url.slice(this.view.length).split(/[?#]/)[0]);
                }
                catch { /* not found */ }
                const data = this.app?.view(path);
                if (!data) {
                    res.writeHead(404, box).end('Not found');
                    return;
                }
                res.writeHead(200, { ...box, 'Access-Control-Expose-Headers': 'ETag', ETag: `"${sha256(data)}"`, 'Content-Type': VIEW_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream' }).end(data);
                return;
            }
            let file;
            try {
                file = join(this.page, normalize(decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)));
            }
            catch {
                res.writeHead(400, headers).end();
                return;
            }
            if (file === join(this.page, '/') || file === this.page)
                file = join(this.page, 'index.html');
            const type = TYPES[extname(file)];
            if (!type || !isInside(this.page, file)) {
                res.writeHead(404, headers).end('Not found');
                return;
            }
            let data;
            try {
                data = readFileSync(file);
            }
            catch {
                res.writeHead(404, headers).end('Not found');
                return;
            }
            res.writeHead(200, { ...headers, 'Content-Type': type }).end(data);
        });
        this.wss = new WebSocketServer({ server: this.http, path: '/ui', maxPayload: 70 * 1024 * 1024 /* a 50 MB file as base64 */, perMessageDeflate: false,
            verifyClient: ({ req }) => this.goodHost(req) && req.headers.origin === `http://127.0.0.1:${this.port}` });
        this.wss.on('connection', (s) => this.connect(s));
        this.wss.on('error', () => { });
        if (this.setup) {
            this.setup.on('setup', () => this.toAll({ type: 'setup', setup: this.setup.state() }));
            this.setup.on('app', (app) => this.show(app));
        }
        else
            this.show(shown);
    }
    show(app) {
        for (const [name, f] of Object.entries(this.listeners)) {
            this.app?.off(name, f);
            app?.on(name, f);
        }
        this.app = app;
        for (const s of this.open)
            this.greet(s);
    }
    greet(socket) {
        const send = (o) => { if (socket.readyState === socket.OPEN)
            socket.send(JSON.stringify(o)); };
        if (this.setup)
            send({ type: 'setup', setup: { ...this.setup.state(), open: !!this.app } });
        if (!this.app)
            return;
        send({ type: 'view', at: this.view });
        send({ type: 'consoleAll', events: this.app.console });
        send({ type: 'chatAll', messages: this.app.chat });
        send({ type: 'state', state: this.app.state() });
    }
    /** Stops other sites from reaching us through a DNS name that points here. */
    goodHost(req) { return req.headers.host === `127.0.0.1:${this.port}`; }
    async listen(preferred) {
        const tryPort = (port) => new Promise((resolve, reject) => {
            this.http.once('error', reject);
            this.http.listen(port, '127.0.0.1', () => { this.http.off('error', reject); resolve(); });
        });
        try {
            await tryPort(preferred);
        }
        catch (e) {
            if (!['EADDRINUSE', 'EACCES'].includes(e.code ?? ''))
                throw e;
            await tryPort(0);
        }
        this.port = this.http.address().port;
        return this.url;
    }
    /** The token sits after #, so browsers never send it in a request. */
    get url() { return `http://127.0.0.1:${this.port}/#${this.token}`; }
    toAll(o) {
        const text = JSON.stringify(o);
        for (const s of this.open)
            if (s.readyState === s.OPEN)
                s.send(text);
    }
    connect(socket) {
        const timer = setTimeout(() => socket.close(4001), 5000);
        socket.on('error', () => socket.terminate());
        socket.on('close', () => { clearTimeout(timer); this.open.delete(socket); });
        socket.once('message', (data) => {
            clearTimeout(timer);
            const m = parse(data.toString());
            if (m?.type !== 'token' || typeof m.token !== 'string' || !sameText(m.token, this.token)) {
                socket.close(4003);
                return;
            }
            this.open.add(socket);
            this.greet(socket);
            socket.on('message', (d) => void this.call(socket, parse(d.toString())));
        });
    }
    async call(socket, m) {
        if (m?.type !== 'call' || typeof m.id !== 'number' || typeof m.name !== 'string')
            return;
        const reply = (o) => { if (socket.readyState === socket.OPEN)
            socket.send(JSON.stringify({ type: 'reply', id: m.id, ...o })); };
        const calls = [this.setup?.calls, this.app?.calls].find((c) => c && Object.hasOwn(c, m.name));
        if (!calls) {
            reply({ error: 'Unknown action.' });
            return;
        }
        try {
            const args = m.args && typeof m.args === 'object' ? m.args : {};
            reply({ result: await calls[m.name](args) });
        }
        catch (e) {
            reply({ error: errorText(e) });
        }
    }
    async close() {
        for (const s of this.wss.clients)
            s.terminate();
        this.wss.close();
        this.http.closeAllConnections();
        await new Promise((r) => this.http.close(r));
    }
}
