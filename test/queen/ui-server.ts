import { UiServer as Regular } from '../../src/ui-server.js';
import type { Rust } from './bridge.js';

class QueenUi {
  port = 0; token = '';
  constructor(private readonly rust: Rust) {}
  async listen(port: number): Promise<string> { const url = String(await this.rust.call('ui', { port })); this.port = Number(new URL(url).port); this.token = url.split('#')[1]!; return url; }
  async close(): Promise<void> { await this.rust.call('close'); }
}
export function UiServer(this: unknown, shown: { rust?: Rust }, page: string): unknown { return shown.rust ? new QueenUi(shown.rust) : new Regular(shown as never, page); }
