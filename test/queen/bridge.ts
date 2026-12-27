// Runs the tests of regular HiveMind against Queen Bee, the Rust engine in ../../app (see vite.config.ts).
//   QUEEN=all    every person uses Queen Bee
//   QUEEN=mixed  people in one group use different versions, so both have to understand each other
// First: npm run build && cargo build --features bridge --manifest-path app/Cargo.toml
// Each module here stands in for the one in src with the same name. app/src/bridge.rs is the other side.
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

export const mixed = process.env.QUEEN === 'mixed';
const exe = join(process.cwd(), 'app', 'target', 'debug', process.platform === 'win32' ? 'hivemind.exe' : 'hivemind');
const room = new SharedArrayBuffer(16 * 1024 * 1024);
const flag = new Int32Array(room, 0, 2);
// A thread of its own reads the answers, so the tests can also wait for one without giving up their turn.
const worker = new Worker(`
const { parentPort, workerData: { exe, room } } = require('node:worker_threads'); const { spawn } = require('node:child_process'); const { createInterface } = require('node:readline');
const flag = new Int32Array(room, 0, 2), text = new Uint8Array(room, 8), kids = new Map();
parentPort.on('message', (m) => {
  if (m.env) {
    const kid = spawn(exe, ['bridge'], { env: m.env, stdio: ['pipe', 'pipe', 'inherit'] }); Atomics.store(flag, 0, 1); Atomics.notify(flag, 0); kids.set(m.n, kid); kid.stdin.on('error', () => {});
    kid.on('exit', (code) => parentPort.postMessage({ n: m.n, gone: String(code) }));
    createInterface({ input: kid.stdout }).on('line', (line) => {
      if (!line.startsWith('{"id":"now"')) { parentPort.postMessage({ n: m.n, line }); return; }
      const b = Buffer.from(line); text.set(b); Atomics.store(flag, 1, b.length); Atomics.store(flag, 0, 1); Atomics.notify(flag, 0);
    });
  } else if (m.end) kids.get(m.n).stdin.end();
  else kids.get(m.n).stdin.write(m.line + '\\n');
});`, { eval: true, workerData: { exe, room } });
worker.unref();
const all = new Map<number, Rust>();
worker.on('message', (m: { n: number; line?: string; gone?: string }) => all.get(m.n)?.hear(m));

/** One Rust program that plays one person. */
export class Rust {
  private static count = 0;
  private readonly n = ++Rust.count;
  private next = 1;
  private readonly waiting = new Map<number, { ok: (v: any) => void; bad: (e: Error) => void }>();
  private readonly stops = new Map<number, AbortController>();
  adapters: any[] = [];
  pick: () => Promise<string | null> = async () => null;
  constructor(env: Record<string, string> = {}) {
    all.set(this.n, this); Atomics.store(flag, 0, 0);
    worker.postMessage({ n: this.n, env: { ...process.env, ...env } });
    // On Windows, a program that starts now also gets the pipes of one the test starts at the same moment, and that one then never ends. So wait.
    if (Atomics.wait(flag, 0, 0, 20_000) === 'timed-out') throw new Error('Queen Bee did not start');
  }

  call(what: string, args: object = {}): Promise<any> {
    const id = this.next++;
    return new Promise((ok, bad) => { this.waiting.set(id, { ok, bad }); this.send({ id, do: what, args }); });
  }
  now(what: string, args: object = {}): any {
    Atomics.store(flag, 0, 0);
    this.send({ id: 'now', do: what, args });
    if (Atomics.wait(flag, 0, 0, 20_000) === 'timed-out') throw new Error(`Queen Bee did not answer "${what}"`);
    const m = JSON.parse(Buffer.from(new Uint8Array(room, 8, flag[1])).toString()) as { result: unknown; error?: string };
    if (m.error !== undefined) throw new Error(m.error);
    return m.result;
  }
  end(): void { worker.postMessage({ n: this.n, end: true }); }
  private send(o: object): void { worker.postMessage({ n: this.n, line: JSON.stringify(o) }); }

  hear(m: { line?: string; gone?: string }): void {
    if (m.gone !== undefined) { all.delete(this.n); for (const w of this.waiting.values()) w.bad(new Error(`Queen Bee ended (${m.gone})`)); return; }
    const o = JSON.parse(m.line!);
    if (o.id !== undefined) { const w = this.waiting.get(o.id); this.waiting.delete(o.id); if (o.error !== undefined) w?.bad(new Error(o.error)); else w?.ok(o.result); }
    else if (o.cancel) this.stops.get(o.cancel)?.abort();
    else if (o.what?.pick) void this.pick().then((path) => this.send({ answer: o.ask, path }));
    else if (o.what?.run) {
      const stop = new AbortController(); this.stops.set(o.ask, stop);
      const run = { ...o.what.run, signal: stop.signal, onEvent: (kind: string, text: string) => this.send({ answer: o.ask, kind, text }) };
      void Promise.resolve(this.adapters[0].run(run)).catch((e: Error) => ({ ok: false, summary: '', session: null, error: e.message })).then((outcome) => this.send({ answer: o.ask, outcome }));
    }
  }
}

let shared: Rust | null = null;
/** For small parts that keep nothing. */
export const small = (what: string, args: object = {}): any => (shared ??= new Rust()).now(what, args);
