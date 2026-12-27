import { HiveApp as Regular } from '../../src/app.js';
import type { Rust } from './bridge.js';
import { QueenEngine } from './sync.js';

/** Stands in for a HiveApp that Rust holds already. */
export class QueenApp {
  constructor(readonly rust: Rust) {}
  readonly calls: Record<string, (args?: object) => Promise<any>> = new Proxy({}, { get: (_, name) => (args = {}) => this.rust.call('call', { name, args }) });
  get console() { return this.rust.now('console'); }
  get chat() { return this.rust.now('chat'); }
  get engine() { const { folder, dir } = this.rust.now('where'); return new QueenEngine(this.rust, folder, dir); }
  /** Only what the tests use. */
  get live() {
    return {
      note: (text: string, to: string | null) => { void this.rust.call('note', { text, to }); },
      once: (_: 'note', heard: () => void) => { const t = setInterval(() => { if (this.state().waitingNotes) { clearInterval(t); heard(); } }, 25); },
    };
  }
  state() { return this.rust.now('state'); }
  start() { return this.rust.call('start'); }
  close() { return this.rust.call('close'); }
}
export function HiveApp(this: unknown, o: { engine: unknown; adapters: unknown[]; keys?: object; quietMs?: number; pollMs?: number; pullMs?: number; live?: object }): unknown {
  if (!(o.engine instanceof QueenEngine)) return new Regular(o as never);
  const { rust } = o.engine;
  rust.adapters = o.adapters;
  const env: Record<string, string> = {};
  if (o.keys) env.HIVEMIND_HOME = (o.keys as { dir: string }).dir;
  for (const [k, v] of [['QUIET', o.quietMs], ['POLL', o.pollMs], ['PULL', o.pullMs]] as const) if (v) env[`HIVEMIND_TEST_${k}`] = String(v);
  rust.now('env', env);
  rust.now('app', { live: o.live });
  return new QueenApp(rust);
}
