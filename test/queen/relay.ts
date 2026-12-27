import { type Relay as Regular0, Relay as Regular, readRelayInvite } from '../../src/relay.js';
import { mixed, Rust } from './bridge.js';
export { readRelayInvite, serverAddress } from '../../src/relay.js';

export class QueenRelay {
  readonly group: string; readonly member: string; readonly auth: string;
  constructor(readonly rust: Rust, about: { group: string; member: string; auth: string }) { this.group = about.group; this.member = about.member; this.auth = about.auth; }
  set maxSend(n: number) { this.rust.now('maxSend', { n }); }
  /** The tests only ever make it fail, and put it back. */
  get push(): object { return PUSH; }
  set push(how: object) { this.rust.now('env', { HIVEMIND_TEST_OFFLINE: how === PUSH ? '' : '1' }); }
  members() { return this.rust.now('relay').members; }
  erase() { return this.rust.call('erase'); }
  unlock(label: string, box: Buffer) { return this.rust.now('unseal', { label, box: box.toString('base64url') }); }
}
const PUSH = { bind: () => PUSH };
export const Relay = {
  async create(server: string, adminCode: string, member: string, name: string, home: string): Promise<any> {
    if (mixed) return Regular.create(server, adminCode, member, name, home);
    const rust = new Rust();
    return new QueenRelay(rust, await rust.call('relayCreate', { server, adminCode, member, name, home }));
  },
  async join(invite: ReturnType<typeof readRelayInvite>, member: string, name: string, home: string): Promise<any> {
    const rust = new Rust();
    return new QueenRelay(rust, await rust.call('relayJoin', { invite, member, name, home }));
  },
};
export type Relay = Regular0;
