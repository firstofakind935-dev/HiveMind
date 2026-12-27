import { Hub as Regular } from '../../src/hub.js';
import { mixed, Rust } from './bridge.js';
export { newJoinCode, proof } from '../../src/hub.js';

class QueenHub {
  private readonly rust = new Rust();
  constructor(private readonly code: string, private readonly file?: string) {}
  listen(port: number, bind: string): Promise<number> { return this.rust.call('hub', { code: this.code, file: this.file, port, bind }); }
  async close(): Promise<void> { await this.rust.call('close'); this.rust.end(); }
}
export function Hub(this: unknown, code: string, file?: string): unknown { return mixed ? new Regular(code, file) : new QueenHub(code, file); }
