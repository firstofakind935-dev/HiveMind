import { openSession as regular } from '../../src/session.js';
import { QueenApp } from './app.js';
import { Rust } from './bridge.js';
import { QueenRelay } from './relay.js';
export { lanAddresses } from '../../src/session.js';
export type { Session } from '../../src/session.js';

export async function openSession(start: any, adapters: unknown[]): Promise<any> {
  const known = start.relay instanceof QueenRelay;
  if (start.as === 'relay' && !known) return regular(start, adapters as never);
  const rust: Rust = known ? start.relay.rust : new Rust();
  rust.adapters = adapters;
  await rust.call('session', { folder: start.folder, name: start.name, role: start.role, home: start.home });
  const app = new QueenApp(rust);
  return { app, engine: app.engine, notes: [], close: () => app.close() };
}
