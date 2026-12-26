import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Git } from './git.js';
import { hivemindHome } from './keys.js';
import { epochOf, handOver, joinToken, lock, newKey, newPair, sha256, takeOver, unlock, type Pair } from './lock.js';
import type { GroupMember } from './shared/types.js';
import type { StateStore } from './state.js';
import { newId, oneLine } from './util.js';

/** Kept in the user's own folder, never in the project. */
interface Secrets { /** Empty: the shared server, wherever it is now. */ server: string; group: string; member: string; token: string; pair: Pair; owner: string; epoch: number; keys: Record<string, string> }
export interface Invite { server: string; group: string; epoch: number; key: string; owner: string }
interface Info {
  epoch: number; rev: number; lastSeq: number; box: string | null;
  members: { id: string; card: string; owner: boolean; removed: boolean; acked: number }[];
  oldKeys: { epoch: number; blob: string }[];
}
interface Person { id: string; name: string; pub: string; owner: boolean; removed: boolean; acked: number }

/** final: trying again won't help until the user does something. */
export class RelayError extends Error { constructor(message: string, readonly final: boolean, readonly reason = '') { super(message); } }

export const OUT = 'You are not in this group any more. Your files stay on this PC. Ask for a new key to join again.';
export const OFFLINE = 'Can\'t reach the HiveMind server. Your work is saved here and will be sent later.';
const PREFIX = 'hive-key:';
const ADDRESS_FILE = 'https://raw.githubusercontent.com/firstofakind935-dev/HiveMind/main/server/address.txt';
/** The server takes 250 MB at once. This leaves room for what Git adds. */
export const MAX_SEND = 240 * 1024 * 1024;
const KEY = /^[A-Za-z0-9_-]{43}$/;
const b64 = (b: Buffer): string => b.toString('base64url');
const raw = (s: string): Buffer => Buffer.from(s, 'base64url');

/** https only. Plain http is for tests on this PC. */
export function serverAddress(text: string): string {
  let url: URL;
  try { url = new URL(/^https?:\/\//i.test(text.trim()) ? text.trim() : `https://${text.trim()}`); } catch { throw new Error('That server address is not valid. It looks like https://something.up.railway.app'); }
  const here = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.username || url.password || !(url.protocol === 'https:' || (here && url.protocol === 'http:')) || (!here && !url.hostname.includes('.'))) throw new Error('That server address is not valid. It looks like https://something.up.railway.app');
  return url.origin;
}

/** The server everybody shares. Its address is in the HiveMind repo, so it can move without a new version. */
export async function sharedServer(home = hivemindHome()): Promise<string> {
  if (process.env.HIVEMIND_SERVER) return serverAddress(process.env.HIVEMIND_SERVER);
  const file = join(home, 'shared-server.txt');
  const read = (text: string): string => { const line = text.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#')); return line ? serverAddress(line) : ''; };
  let reached = false;
  try {
    const res = await fetch(ADDRESS_FILE, { signal: AbortSignal.timeout(8000) });
    if (res.ok) {
      reached = true;
      const found = read(await res.text());
      if (found) { mkdirSync(home, { recursive: true, mode: 0o700 }); writeFileSync(file, found); return found; }
    }
  } catch { /* the last known address may still work */ }
  try { const last = read(readFileSync(file, 'utf8')); if (last) return last; } catch { /* never known */ }
  throw new RelayError(reached ? 'The shared HiveMind server is not set up yet. Try again later.' : OFFLINE, false);
}

export const isRelayInvite = (text: string): boolean => text.includes(PREFIX);
export function readRelayInvite(text: string): Invite {
  try {
    // Chat apps break long lines, so spaces inside the key don't matter. The length and a checksum find the end.
    const b = raw(/^[A-Za-z0-9_-]+/.exec(text.slice(text.indexOf(PREFIX) + PREFIX.length).replace(/\s+/g, ''))![0]);
    const size = 84 + b[83]!;
    if (b[0] === 1 && b.length >= size + 4 && b.subarray(size, size + 4).equals(check(b.subarray(0, size)))) {
      const server = b.subarray(84, size).toString('utf8');
      return { server: server && serverAddress(server), group: b.subarray(3, 19).toString('hex'), epoch: b.readUInt16BE(1), key: b64(b.subarray(19, 51)), owner: b64(b.subarray(51, 83)) };
    }
  } catch { /* below */ }
  throw new Error('That key is not complete. Press "Copy key" again and paste all of it.');
}
const check = (b: Uint8Array): Buffer => createHash('sha256').update(b).digest().subarray(0, 4);
export function writeRelayInvite(i: Invite): string {
  const server = Buffer.from(i.server);
  const head = Buffer.alloc(3); head[0] = 1; head.writeUInt16BE(i.epoch, 1);
  const b = Buffer.concat([head, Buffer.from(i.group, 'hex'), raw(i.key), raw(i.owner), Buffer.from([server.length]), server]);
  return PREFIX + b64(Buffer.concat([b, check(b)]));
}

/** One person's link to their group on the HiveMind server. The server only gets locked data. */
export class Relay {
  people: Person[] = [];
  /** Tests lower this. */
  maxSend = MAX_SEND;
  private info: Info | null = null;
  private acked = -1;
  /** Called when names or members changed. */
  onPeople: () => void = () => undefined;

  private constructor(private s: Secrets, private readonly home: string) {}

  private address = '';
  /** Only a label for Git, which never uses it. */
  get url(): string { return `https://hivemind.invalid/group/${this.s.group}`; }
  /** Where the group lives. The shared server may have moved since last time. */
  async server(): Promise<string> { return this.address ||= this.s.server || await sharedServer(this.home); }
  get group(): string { return this.s.group; }
  get member(): string { return this.s.member; }
  get isOwner(): boolean { return this.s.owner === this.s.pair.pub; }
  get auth(): string { return `Bearer ${this.s.member}.${this.s.token}`; }

  private static file(home: string, group: string, member: string): string { return join(home, 'groups', `${group}.${member}.json`); }
  private save(): void {
    mkdirSync(join(this.home, 'groups'), { recursive: true, mode: 0o700 });
    const file = Relay.file(this.home, this.s.group, this.s.member);
    writeFileSync(`${file}.tmp`, JSON.stringify(this.s, null, 2), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }

  static async create(server: string, adminCode: string, member: string, name: string, home = hivemindHome()): Promise<Relay> {
    const pair = newPair();
    const key = newKey();
    const r = new Relay({ server: server && serverAddress(server), group: newId(16), member, token: b64(newKey()), pair, owner: pair.pub, epoch: 1, keys: { 1: b64(key) } }, home);
    r.save();
    await r.call('POST', '/v1/groups', { json: { id: r.group, joinHash: sha256(joinToken(key, r.group)), member: r.asMember(name) }, headers: { ...(adminCode.trim() ? { 'x-admin-code': adminCode.trim() } : {}), authorization: '' } });
    return r;
  }

  static async join(invite: Invite, member: string, name: string, home = hivemindHome()): Promise<Relay> {
    const r = new Relay({ server: invite.server, group: invite.group, member, token: b64(newKey()), pair: newPair(), owner: invite.owner, epoch: invite.epoch, keys: { [invite.epoch]: invite.key } }, home);
    r.save();
    await r.call('POST', `/v1/groups/${r.group}/join`, { json: r.asMember(name), headers: { authorization: `Bearer ${joinToken(raw(invite.key), r.group)}` } });
    return r;
  }

  static open(group: string, member: string, home = hivemindHome()): Relay {
    try { return new Relay(JSON.parse(readFileSync(Relay.file(home, group, member), 'utf8')) as Secrets, home); } catch { throw new Error('The key for this group is not on this PC. Ask for the key again and use an empty folder.'); }
  }

  // ---- talking to the server ------------------------------------------------

  private async fetch(method: string, path: string, o: { json?: unknown; body?: Buffer; headers?: Record<string, string>; ms?: number } = {}): Promise<Response> {
    let res: Response;
    const server = await this.server();
    const headers: Record<string, string> = { authorization: this.auth, ...(o.json ? { 'content-type': 'application/json' } : {}), ...(o.body ? { 'content-type': 'application/octet-stream' } : {}), ...o.headers };
    if (!headers.authorization) delete headers.authorization;
    try {
      res = await fetch(server + path, { method, headers, body: o.json ? JSON.stringify(o.json) : o.body ? new Uint8Array(o.body.buffer as ArrayBuffer, o.body.byteOffset, o.body.length) : undefined, redirect: 'error', signal: AbortSignal.timeout(o.ms ?? 20_000) });
    } catch { this.address = ''; throw new RelayError(OFFLINE, false); }
    if (res.ok) return res;
    const reason = await res.json().then((b) => String((b as { error?: unknown }).error ?? ''), () => '');
    // Without a reason in our own words, something else answered: a proxy, or a server that is starting.
    const said: Record<string, string> = {
      'not a member': OUT,
      'wrong invite': 'This key does not work any more. Ask for a new one.', 'wrong admin code': 'This is a private server. Its admin code is missing or wrong.',
      'too big': 'This change is too big for the server.', full: 'The HiveMind server is full. Your work is saved here.', 'group storage full': 'This group used all its space on the server. Your work is saved here. The person who made the group can delete it in Settings and make a new one.', 'enough sent today': 'You sent a lot today. Your work is saved here and will be sent tomorrow.', 'enough groups today': 'You made a lot of groups today. Try again tomorrow.', 'group is full': 'This group is full.',
      'too many groups': 'The server has too many groups.', 'slow down': 'Too many wrong codes. Wait a minute.', 'not the owner': 'Only the person who made the group can do that.',
    };
    if (said[reason]) throw new RelayError(said[reason], reason !== 'slow down', reason);
    throw new RelayError(reason ? `The server said: ${oneLine(reason, 100)}` : `No HiveMind server answered at ${server}. Try again in a moment.`, false, reason);
  }
  private async call(method: string, path: string, o: Parameters<Relay['fetch']>[2] = {}): Promise<unknown> {
    const res = await this.fetch(method, path, o);
    return res.json().catch(() => { throw new RelayError('No HiveMind server answered. Try again in a moment.', false); });
  }

  // ---- keys and people ------------------------------------------------------

  private asMember(name: string): { id: string; tokenHash: string; card: string } { return { id: this.member, tokenHash: sha256(this.s.token), card: this.card(name) }; }
  private card(name: string): string { return b64(this.lock(`card:${this.member}`, Buffer.from(JSON.stringify({ name, pub: this.s.pair.pub })))); }

  lock(label: string, data: Uint8Array): Buffer { return lock(raw(this.s.keys[this.s.epoch]!), this.s.epoch, `${this.s.group}:${label}`, data); }
  knows(box: Buffer): boolean { return this.s.keys[epochOf(box)] !== undefined; }
  unlock(label: string, box: Buffer): Buffer {
    const key = this.s.keys[epochOf(box)];
    if (!key) throw new RelayError('A new key is on its way. Sync again in a moment.', false);
    return unlock(raw(key), `${this.s.group}:${label}`, box);
  }

  /** Gets who is in the group, and the new key if the owner changed it. */
  async refresh(): Promise<void> {
    const info = await this.call('GET', `/v1/groups/${this.group}`) as Info;
    if (info.epoch > this.s.epoch) {
      if (!info.box) throw new RelayError('The new key for this group is missing. Ask the owner.', true);
      const key = takeOver(this.s.pair, this.s.owner, `${this.group}:key:${info.epoch}:${this.member}`, raw(info.box));
      this.s = { ...this.s, epoch: info.epoch, keys: { ...this.s.keys, [info.epoch]: b64(key) } };
    }
    // Each key opens the one before it, so new members can read the whole history.
    let learned = false;
    for (let e = this.s.epoch - 1; e >= 1; e--) {
      if (this.s.keys[e]) continue;
      const blob = info.oldKeys.find((k) => k.epoch === e)?.blob;
      if (!blob) break;
      this.s.keys[e] = b64(this.unlock(`old:${e}`, raw(blob)));
      learned = true;
    }
    if (learned || this.info?.epoch !== info.epoch) this.save();
    this.info = info;
    this.people = info.members.map((m) => {
      let card = { name: 'unknown', pub: '' };
      try { card = JSON.parse(this.unlock(`card:${m.id}`, raw(m.card)).toString('utf8')) as typeof card; } catch { /* not made with our key: never trust it */ }
      const pub = typeof card.pub === 'string' && KEY.test(card.pub) ? card.pub : '';
      return { id: m.id, name: oneLine(String(card.name), 40) || 'unknown', pub, owner: pub !== '' && pub === this.s.owner, removed: m.removed, acked: m.acked };
    });
    const used = new Set<string>();
    for (const p of this.people) { const base = p.name; for (let i = 2; used.has(p.name.toLowerCase()); i++) p.name = `${base} (${i})`; used.add(p.name.toLowerCase()); }
    this.onPeople();
  }

  nameOf(member: string): string { return this.people.find((p) => p.id === member)?.name ?? 'unknown'; }
  members(): GroupMember[] { return this.people.filter((p) => !p.removed).map((p) => ({ id: p.id, name: p.name, me: p.id === this.member, owner: p.owner, waiting: Math.max(0, (this.info?.lastSeq ?? 0) - p.acked) })); }

  async setName(name: string): Promise<void> {
    if (this.nameOf(this.member).replace(/ \(\d+\)$/, '') !== name) { await this.call('PUT', `/v1/groups/${this.group}/me`, { json: { card: this.card(name) } }); await this.refresh(); }
  }

  async invite(): Promise<string> {
    await this.refresh();
    return writeRelayInvite({ server: this.s.server, group: this.group, epoch: this.s.epoch, key: this.s.keys[this.s.epoch]!, owner: this.s.owner });
  }

  /** Gives everyone but this person a new key. What they already have stays with them. */
  async remove(member: string): Promise<void> {
    if (!this.isOwner) throw new Error('Only the person who made the group can remove someone.');
    if (member === this.member) throw new Error('You can\'t remove yourself.');
    for (let attempt = 0; ; attempt++) {
      await this.refresh();
      const now = this.people.filter((p) => !p.removed);
      if (!now.some((p) => p.id === member)) return;
      // Anyone whose card our key can't open never had the key, so they don't get the new one.
      const stay = now.filter((p) => p.id !== member && p.pub);
      const key = newKey();
      const epoch = this.s.epoch + 1;
      const next: Secrets = { ...this.s, epoch, keys: { ...this.s.keys, [epoch]: b64(key) } };
      const boxes = Object.fromEntries(stay.map((p) => [p.id, b64(handOver(this.s.pair, p.pub, epoch, `${this.group}:key:${epoch}:${p.id}`, key))]));
      const oldKey = b64(lock(key, epoch, `${this.group}:old:${this.s.epoch}`, raw(this.s.keys[this.s.epoch]!)));
      try {
        await this.call('POST', `/v1/groups/${this.group}/rotate`, { json: { epoch, rev: this.info!.rev, remove: now.filter((p) => !stay.includes(p)).map((p) => p.id), boxes, oldKey, joinHash: sha256(joinToken(key, this.group)) } });
      } catch (e) { if (e instanceof RelayError && e.reason === 'changed' && attempt < 4) continue; throw e; }
      this.s = next; this.save();
      await this.refresh();
      return;
    }
  }

  /** Takes the whole group off the server. Everyone keeps their files. */
  async erase(): Promise<void> {
    if (!this.isOwner) throw new Error('Only the person who made the group can delete it.');
    // "not a member" means an earlier try got through.
    try { await this.call('DELETE', `/v1/groups/${this.group}`); } catch (e) { if (!(e instanceof RelayError && e.reason === 'not a member')) throw e; }
  }

  // ---- changes --------------------------------------------------------------

  private at(store: StateStore): { seq: number; tip: string | null } { return { seq: store.data.relay!.seq, tip: store.data.relay!.tip }; }
  private keep(store: StateStore, seq: number, tip: string): void { store.update({ relay: { ...store.data.relay!, seq, tip } }); }

  /** Gets everything new and moves `ref` to the newest commit. Nothing touches the project's files here. */
  async pull(git: Git, store: StateStore, ref: string): Promise<void> {
    if (!this.info) await this.refresh();
    for (;;) {
      const { seq } = this.at(store);
      const res = await this.fetch('GET', `/v1/groups/${this.group}/packs?after=${seq}`, { ms: 600_000 });
      const last = Number(res.headers.get('x-last-seq') ?? NaN);
      if (!Number.isInteger(last)) throw new RelayError('No HiveMind server answered. Try again in a moment.', false);
      if (last < seq) throw new RelayError('The server lost some changes. Everyone still has the whole project on their PC. Make a new group to go on.', true);
      let data: Buffer;
      try { data = Buffer.from(await res.arrayBuffer()); } catch { throw new RelayError('The connection broke. Trying again soon.', false); }
      for (let i = 0; i < data.length;) {
        const n = data.readUInt32BE(i); const size = data.readUInt32BE(i + 4);
        await this.takeIn(git, store, ref, n, data.subarray(i + 8, i + 8 + size));
        i += 8 + size;
      }
      if (this.at(store).seq >= last || !data.length) break;
    }
    const { seq } = this.at(store);
    if (seq > this.acked) { await this.call('POST', `/v1/groups/${this.group}/ack?seq=${seq}`); this.acked = seq; }
  }

  private async takeIn(git: Git, store: StateStore, ref: string, seq: number, box: Buffer): Promise<void> {
    const at = this.at(store);
    if (seq !== at.seq + 1) throw new RelayError('The server sent changes in the wrong order.', true);
    if (!this.knows(box)) await this.refresh();
    const data = this.unlock(`pack:${seq}`, box);
    const about = JSON.parse(data.subarray(4, 4 + data.readUInt32BE(0)).toString('utf8')) as { prev: unknown; tip: unknown };
    const pack = data.subarray(4 + data.readUInt32BE(0));
    const { tip } = about;
    if (about.prev !== at.tip || typeof tip !== 'string' || !/^[0-9a-f]{40}$/.test(tip)) throw new RelayError('A change does not fit on the one before it.', true);
    // Small packs become loose objects, like a normal fetch does, so packs don't pile up.
    if (pack.length) await git.run(pack.readUInt32BE(8) < 100 ? ['unpack-objects', '-q'] : ['index-pack', '--stdin', '--fix-thin'], { input: pack, timeoutMs: 600_000 });
    if (!(await git.ok(['cat-file', '-e', `${tip}^{commit}`])) || (at.tip && !(await git.ok(['merge-base', '--is-ancestor', at.tip, tip])))) throw new RelayError('A change would drop earlier work, so it was refused.', true);
    await git.run(['update-ref', ref, tip]);
    this.keep(store, seq, tip);
  }

  /** Sends what is new since `ref`. "behind" means someone was faster: pull first. */
  async push(git: Git, store: StateStore, ref: string, head: string): Promise<'ok' | 'behind'> {
    const { seq, tip } = this.at(store);
    const pack = (await git.run(['pack-objects', '--revs', '--stdout', '--thin', '--delta-base-offset', '-q'], { input: `${head}\n${tip ? `^${tip}\n` : ''}`, timeoutMs: 600_000 })).stdout;
    const about = Buffer.from(JSON.stringify({ prev: tip, tip: head }));
    const size = Buffer.alloc(4); size.writeUInt32BE(about.length);
    const epoch = this.s.epoch;
    try {
      await this.fetch('POST', `/v1/groups/${this.group}/packs?after=${seq}&epoch=${epoch}`, { body: this.lock(`pack:${seq + 1}`, Buffer.concat([size, about, pack])), ms: 600_000 });
    } catch (e) {
      if (e instanceof RelayError && e.reason === 'behind') return 'behind';
      if (e instanceof RelayError && e.reason === 'new key') { await this.refresh(); return 'behind'; }
      throw e;
    }
    await git.run(['update-ref', ref, head]);
    this.keep(store, seq + 1, head);
    this.acked = Math.max(this.acked, seq + 1);
    return 'ok';
  }
}
