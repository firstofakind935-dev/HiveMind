import { Setup as Regular } from '../../src/setup.js';
import { QueenApp } from './app.js';
import { mixed, Rust, small } from './bridge.js';
export { isTailscale } from '../../src/setup.js';

export const checkFolder = (folder: string, home?: string): string[] => small('checkFolder', { folder, home });
export const readInvite = (text: string) => small('readInvite', { text });

export class QueenSetup {
  readonly rust: Rust;
  constructor(o: { adapters: unknown[]; home: string; pick: () => Promise<string | null>; maxSend?: number }) {
    this.rust = new Rust({ HIVEMIND_HOME: o.home, ...(o.maxSend ? { HIVEMIND_TEST_MAX_SEND: String(o.maxSend) } : {}) });
    this.rust.adapters = o.adapters; this.rust.pick = o.pick;
    this.rust.now('setup', { home: o.home });
  }
  readonly calls: Record<string, (args?: object) => Promise<any>> = new Proxy({}, { get: (_, name) => (args = {}) => this.rust.call('setupCall', { name, args }) });
  get app(): QueenApp | null { return this.rust.now('hasApp') ? new QueenApp(this.rust) : null; }
  state() { return this.rust.now('setupState'); }
  close() { return this.rust.call('close'); }
}
let turn = 0;
export function Setup(this: unknown, o: ConstructorParameters<typeof QueenSetup>[0]): unknown { return mixed && turn++ % 2 === 0 ? new Regular(o as never) : new QueenSetup(o); }
