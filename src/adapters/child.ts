import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { findCommand } from '../util.js';

const API_KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY'];

/** Keys lying around in the environment never reach the AI. Only one the user chose for it does. */
export function childEnv(env: NodeJS.ProcessEnv = process.env, chosen: Record<string, string> = {}): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const k of Object.keys(copy)) if (API_KEYS.includes(k.toUpperCase())) delete copy[k];
  return { ...copy, ...chosen };
}

export interface Spoken { code: number; out: string; err: string }

/** Runs a short command such as "claude auth status". Arguments are always fixed text. */
export function ask(name: string, args: string[], folder: string, timeoutMs = 20_000): Promise<Spoken | null> {
  const command = findCommand(name, folder);
  if (!command) return Promise.resolve(null);
  return new Promise((resolve) => {
    const child = spawn(command.file, [...command.args, ...args], { cwd: folder, env: childEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { err += d.toString(); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: 1, out, err: e.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, out, err }); });
  });
}

/** Runs an AI, feeding the prompt through stdin and handing back each JSON line. */
export function stream(name: string, args: string[], folder: string, stdin: string, signal: AbortSignal, onLine: (o: Record<string, unknown>) => void, chosen: Record<string, string> = {}): Promise<{ code: number; err: string }> {
  const command = findCommand(name, folder);
  if (!command) return Promise.reject(new Error(`${name} is not installed.`));
  return new Promise((resolve, reject) => {
    if (signal.aborted) { resolve({ code: 130, err: '' }); return; }
    const child = spawn(command.file, [...command.args, ...args], {
      cwd: folder, env: childEnv(process.env, chosen), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32',
    });
    const stop = (): void => killTree(child);
    signal.addEventListener('abort', stop, { once: true });
    let err = '';
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const read = new Promise<void>((done) => lines.on('close', done));
    lines.on('line', (line) => {
      try {
        const o: unknown = JSON.parse(line);
        if (o && typeof o === 'object') onLine(o as Record<string, unknown>);
      } catch { /* not a JSON line */ }
    });
    child.stderr.on('data', (d: Buffer) => { err = (err + d.toString()).slice(-20_000); });
    child.stdin.on('error', () => { /* it exited early; the exit code tells */ });
    child.on('error', (e) => { signal.removeEventListener('abort', stop); reject(e); });
    child.on('close', (code) => { signal.removeEventListener('abort', stop); void read.then(() => resolve({ code: code ?? 1, err })); });
    child.stdin.end(stdin);
  });
}

/**
 * Asks a JSON-RPC server that talks over stdio, such as "codex app-server", and closes it again.
 * Answers come back in the order asked.
 */
export async function rpc(name: string, args: string[], folder: string, asks: { method: string; params?: object }[], signal: AbortSignal): Promise<unknown[]> {
  const command = findCommand(name, folder);
  if (!command) throw new Error(`${name} is not installed.`);
  const child = spawn(command.file, [...command.args, ...args], { cwd: folder, env: childEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], detached: process.platform !== 'win32' });
  const stop = (): void => killTree(child);
  const gone = new Promise<void>((done) => child.once('close', () => done()));
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  child.stdin.on('error', () => { /* it exited early */ });
  const waiting = new Map<unknown, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
  const failAll = (e: Error): void => { for (const w of waiting.values()) w.fail(e); waiting.clear(); };
  child.on('error', failAll);
  child.on('close', () => failAll(new Error(signal.aborted ? `${name} took too long.` : `${name} closed early.`)));
  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      const m = JSON.parse(line) as { id?: unknown; method?: unknown; result?: unknown; error?: { message?: unknown } };
      const w = m.method === undefined ? waiting.get(m.id) : undefined;
      if (!w) return;
      waiting.delete(m.id);
      if (m.error) w.fail(new Error(String(m.error.message))); else w.ok(m.result);
    } catch { /* not a JSON line */ }
  });
  let next = 1;
  const call = (method: string, params: object = {}): Promise<unknown> => new Promise((ok, fail) => {
    if (child.exitCode !== null || child.signalCode !== null) { fail(new Error(`${name} closed early.`)); return; }
    waiting.set(next, { ok, fail });
    child.stdin.write(JSON.stringify({ id: next++, method, params }) + '\n');
  });
  try {
    await call('initialize', { clientInfo: { name: 'hivemind', title: 'HiveMind', version: '1' } });
    child.stdin.write('{"method":"initialized"}\n');
    const out: unknown[] = [];
    for (const a of asks) out.push(await call(a.method, a.params));
    return out;
  } finally {
    child.stdin.end();
    const timer = setTimeout(stop, 3000);
    void gone.then(() => { clearTimeout(timer); signal.removeEventListener('abort', stop); });
  }
}

export function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    spawnSync(taskkill, ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    return;
  }
  const pid = child.pid;
  const signal = (s: NodeJS.Signals): void => { try { process.kill(-pid, s); } catch { /* already gone */ } };
  signal('SIGTERM');
  const timer = setTimeout(() => signal('SIGKILL'), 4000);
  child.once('close', () => { clearTimeout(timer); signal('SIGKILL'); });
}
