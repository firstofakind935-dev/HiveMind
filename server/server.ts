import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { WebSocketServer, type WebSocket } from 'ws';

/** One home gets a whole block of IPv6 addresses, so only the first half counts. */
export function sameHome(ip: string): string {
  if (!ip.includes(':') || ip.includes('.')) return ip;
  const [front, back] = ip.split('::').map((s) => s.split(':').filter(Boolean)) as [string[], string[] | undefined];
  const all = back ? [...front, ...Array<string>(Math.max(0, 8 - front.length - back.length)).fill('0'), ...back] : front;
  return all.slice(0, 4).map((x) => parseInt(x, 16)).join(':');
}

/**
 * Passes changes, chat and live text between the people of a group.
 * Everything arrives locked with a key this server never gets, so it can store and order things but not read them.
 * New changes wait as files on the volume. Once everyone has them, they move to the database.
 */
export type Rows = Record<string, any>[];
export type Query = (sql: string, params?: unknown[]) => Promise<Rows>;
export interface Db { query: Query; tx<T>(work: (q: Query) => Promise<T>): Promise<T> }
export interface Options { db: Db; dir: string; /** Set it to make the server private: then only people with this code can start a group. */ adminCode?: string; /** Then changes move to the database even if someone is still away. */ keepDays?: number; maxPackBytes?: number; maxGroupBytes?: number; maxTotalBytes?: number; /** New groups from one address in a day. */ groupsPerDay?: number; /** Bytes one address may send in a day. */ bytesPerDay?: number }

const JSON_LIMIT = 512 * 1024;
const REPLY_BYTES = 64 * 1024 * 1024;
const CHUNK = 1024 * 1024;
const MAX_MEMBERS = 50;
const MAX_GROUPS = 20_000;
const MB = 1024 * 1024;
const CHAT_KEPT = 500;
const CONSOLE_KEPT = 400;
const LIVE_LIMIT = 256 * 1024;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS groups (id text PRIMARY KEY, join_hash text NOT NULL, epoch int NOT NULL DEFAULT 1, rev int NOT NULL DEFAULT 1, last_seq int NOT NULL DEFAULT 0, created timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS members (group_id text NOT NULL REFERENCES groups(id), id text NOT NULL, token_hash text NOT NULL, card text NOT NULL, box text, owner boolean NOT NULL DEFAULT false, removed boolean NOT NULL DEFAULT false, acked int NOT NULL DEFAULT 0, joined timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (group_id, id));
CREATE TABLE IF NOT EXISTS old_keys (group_id text NOT NULL REFERENCES groups(id), epoch int NOT NULL, blob text NOT NULL, PRIMARY KEY (group_id, epoch));
CREATE TABLE IF NOT EXISTS packs (group_id text NOT NULL REFERENCES groups(id), seq int NOT NULL, size int NOT NULL, member_id text NOT NULL, archived boolean NOT NULL DEFAULT false, created timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (group_id, seq));
CREATE TABLE IF NOT EXISTS pack_chunks (group_id text NOT NULL, seq int NOT NULL, n int NOT NULL, data bytea NOT NULL, PRIMARY KEY (group_id, seq, n));
CREATE TABLE IF NOT EXISTS chat (id bigserial PRIMARY KEY, group_id text NOT NULL REFERENCES groups(id), member_id text NOT NULL, data text NOT NULL);
CREATE INDEX IF NOT EXISTS chat_group ON chat (group_id, id);
CREATE INDEX IF NOT EXISTS packs_waiting ON packs (group_id) WHERE NOT archived;`;

const hash = (text: string): string => createHash('sha256').update(text).digest('hex');
const same = (a: string, b: string): boolean => { const [x, y] = [Buffer.from(hash(a)), Buffer.from(hash(b))]; return timingSafeEqual(x, y); };
const ID = /^[a-f0-9]{16,64}$/;
const HASH = /^[a-f0-9]{64}$/;
const isBlob = (v: unknown, max = 4096): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && /^[A-Za-z0-9_-]+$/.test(v);

class Refuse extends Error {
  status: number; reason: string;
  constructor(status: number, reason: string) { super(reason); this.status = status; this.reason = reason; }
}

interface Member { id: string; owner: boolean; acked: number }
interface Peer { conn: string; member: string; socket: WebSocket; status: string | null; tokens: number; refilled: number }
interface Upload { group: string; from: string; size: number }
interface Room { peers: Map<string, Peer>; console: { member: string; data: string }[]; /** When the last person went offline. */ left: number }

export class HiveServer {
  private readonly o: Options;
  private readonly http: Server;
  private readonly wss: WebSocketServer;
  private readonly rooms = new Map<string, Room>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly timers: NodeJS.Timeout[] = [];
  private adminFails = { count: 0, until: 0 };
  /** What each address did today: groups made and bytes sent. */
  private today = { until: 0, groups: new Map<string, number>(), bytes: new Map<string, number>() };
  private readonly uploads = new Set<Upload>();
  private closing = false;

  constructor(options: Options) {
    this.o = options;
    this.http = createServer((req, res) => {
      this.route(req, res).catch((e: unknown) => {
        const known = e instanceof Refuse;
        if (!known && !this.closing) console.error(`${req.method} failed:`, e instanceof Error ? e.message : e);
        if (res.headersSent) { res.destroy(); return; }
        const full = (e as NodeJS.ErrnoException)?.code === 'ENOSPC';
        // The rest of a refused upload is read and dropped. Hanging up can break the line before the answer arrives.
        this.json(res, known ? e.status : full ? 507 : 500, { error: known ? e.reason : full ? 'full' : 'failed' });
      });
    });
    this.http.requestTimeout = 14 * 60_000;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: LIVE_LIMIT, perMessageDeflate: false });
    this.http.on('upgrade', (req, socket, head) => { this.upgrade(req, socket, head).catch(() => socket.destroy()); });
  }

  async listen(port: number, host?: string): Promise<number> {
    await mkdir(join(this.o.dir, 'incoming'), { recursive: true });
    for (const f of await readdir(join(this.o.dir, 'incoming'))) await rm(join(this.o.dir, 'incoming', f), { force: true });
    for (const statement of SCHEMA.split(';\n')) if (statement.trim()) await this.o.db.query(statement);
    await new Promise<void>((ok, fail) => { this.http.once('error', fail); this.http.listen(port, host, () => { this.http.off('error', fail); ok(); }); });
    const alive = new WeakSet<WebSocket>();
    this.wss.on('connection', (s: WebSocket) => { alive.add(s); s.on('pong', () => alive.add(s)); });
    this.timers.push(setInterval(() => { for (const s of this.wss.clients) { if (!alive.has(s)) { s.terminate(); continue; } alive.delete(s); s.ping(); } }, 20_000));
    this.timers.push(setInterval(() => void this.sweep(), 3600_000));
    void this.sweep();
    return (this.http.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    this.closing = true;
    this.timers.forEach(clearInterval);
    for (const s of this.wss.clients) s.terminate();
    this.http.closeIdleConnections();
    const force = setTimeout(() => this.http.closeAllConnections(), 5000);
    await new Promise((r) => this.http.close(r));
    clearTimeout(force);
    await Promise.allSettled(this.locks.values());
  }

  /** One change to a group at a time. There is only one server per volume. */
  private lock<T>(group: string, job: () => Promise<T>): Promise<T> {
    const next = (this.locks.get(group) ?? Promise.resolve()).then(job, job);
    const quiet = next.catch(() => undefined).then(() => { if (this.locks.get(group) === quiet) this.locks.delete(group); });
    this.locks.set(group, quiet);
    return next;
  }

  // ---- requests -------------------------------------------------------------

  private json(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
  }

  private async body(req: IncomingMessage): Promise<Record<string, unknown>> {
    const parts: Buffer[] = [];
    let size = 0;
    for await (const part of req) { size += (part as Buffer).length; if (size > JSON_LIMIT) throw new Refuse(413, 'too big'); parts.push(part as Buffer); }
    try {
      const o: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (o && typeof o === 'object' && !Array.isArray(o)) return o as Record<string, unknown>;
    } catch { /* below */ }
    throw new Refuse(400, 'bad request');
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Web pages always send Origin. The HiveMind app never does.
    if (req.headers.origin) throw new Refuse(403, 'not for web pages');
    const url = new URL(req.url ?? '/', 'http://x');
    const call = `${req.method} ${url.pathname}`;
    if (call === 'GET /health') { await this.o.db.query('SELECT 1'); this.json(res, 200, { hivemind: 1 }); return; }
    if (call === 'POST /v1/groups') { this.json(res, 200, await this.createGroup(req)); return; }
    const m = /^\/v1\/groups\/([a-f0-9]{16,64})(?:\/(join|me|rotate|packs|ack))?$/.exec(url.pathname);
    if (!m) throw new Refuse(404, 'not found');
    const group = m[1]!;
    const what = `${req.method} ${m[2] ?? ''}`.trim();
    if (what === 'POST join') { this.json(res, 200, await this.join(group, req)); return; }
    const me = await this.who(group, req);
    const num = (k: string): number => { const n = Number(url.searchParams.get(k) ?? NaN); if (!Number.isInteger(n) || n < 0 || n > 2 ** 31 - 2) throw new Refuse(400, 'bad request'); return n; };
    switch (what) {
      case 'GET': this.json(res, 200, await this.describe(group, me)); return;
      case 'DELETE': await this.erase(group, me); this.json(res, 200, {}); return;
      case 'PUT me': {
        const { card } = await this.body(req);
        if (!isBlob(card)) throw new Refuse(400, 'bad request');
        await this.o.db.query('UPDATE members SET card = $3 WHERE group_id = $1 AND id = $2 AND NOT removed', [group, me.id, card]);
        this.toRoom(group, { type: 'members' });
        this.json(res, 200, {}); return;
      }
      case 'POST rotate': this.json(res, 200, await this.rotate(group, me, await this.body(req))); return;
      case 'POST ack': await this.ack(group, me, num('seq')); this.json(res, 200, {}); return;
      case 'POST packs': this.json(res, 200, await this.take(group, me, num('after'), num('epoch'), req)); return;
      case 'GET packs': await this.give(group, num('after'), res); return;
      default: throw new Refuse(405, 'not found');
    }
  }

  /** "Bearer <member>.<token>" */
  private async who(group: string, req: IncomingMessage): Promise<Member> {
    const m = /^Bearer ([a-f0-9]{16,64})\.([A-Za-z0-9_-]{20,100})$/.exec(req.headers.authorization ?? '');
    const row = m && (await this.o.db.query('SELECT token_hash, owner, acked FROM members WHERE group_id = $1 AND id = $2 AND NOT removed', [group, m[1]]))[0];
    if (!m || !row || !same(row.token_hash, hash(m[2]!))) throw new Refuse(401, 'not a member');
    return { id: m[1]!, owner: row.owner, acked: row.acked };
  }

  private readMember(v: unknown): { id: string; tokenHash: string; card: string } {
    const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
    if (typeof o.id !== 'string' || !ID.test(o.id) || typeof o.tokenHash !== 'string' || !HASH.test(o.tokenHash) || !isBlob(o.card)) throw new Refuse(400, 'bad request');
    return { id: o.id, tokenHash: o.tokenHash, card: o.card };
  }

  /** Who is counted for the daily limits. Starts a new day when the old one is over. */
  private sender(req: IncomingMessage): string {
    if (this.today.until <= Date.now()) this.today = { until: Date.now() + 86_400_000, groups: new Map(), bytes: new Map() };
    // Railway's edge sets this header itself, so a caller can't choose it.
    const ip = String(req.headers['x-real-ip'] ?? req.socket.remoteAddress ?? '');
    return hash(sameHome(ip));
  }

  private async createGroup(req: IncomingMessage): Promise<unknown> {
    const now = Date.now();
    const from = this.sender(req);
    if ((this.today.groups.get(from) ?? 0) >= (this.o.groupsPerDay ?? 20)) throw new Refuse(429, 'enough groups today');
    if (this.adminFails.until <= now) this.adminFails = { count: 0, until: now + 60_000 };
    if (this.adminFails.count >= 20) throw new Refuse(429, 'slow down');
    if (this.o.adminCode && !same(String(req.headers['x-admin-code'] ?? ''), this.o.adminCode)) { this.adminFails.count++; throw new Refuse(403, 'wrong admin code'); }
    const b = await this.body(req);
    const member = this.readMember(b.member);
    if (typeof b.id !== 'string' || !ID.test(b.id) || typeof b.joinHash !== 'string' || !HASH.test(b.joinHash)) throw new Refuse(400, 'bad request');
    if (Number((await this.o.db.query('SELECT count(*) AS n FROM groups'))[0]!.n) >= MAX_GROUPS) throw new Refuse(409, 'too many groups');
    await this.o.db.tx(async (q) => {
      const made = await q('INSERT INTO groups (id, join_hash) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id', [b.id, b.joinHash]);
      if (!made.length) throw new Refuse(409, 'exists');
      await q('INSERT INTO members (group_id, id, token_hash, card, owner) VALUES ($1, $2, $3, $4, true)', [b.id, member.id, member.tokenHash, member.card]);
    });
    this.today.groups.set(from, (this.today.groups.get(from) ?? 0) + 1);
    return {};
  }

  /** The join token comes from the group key, so only someone with the key has it. */
  private async join(group: string, req: IncomingMessage): Promise<unknown> {
    const token = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    const member = this.readMember(await this.body(req));
    await this.lock(group, () => this.o.db.tx(async (q) => {
      const g = (await q('SELECT join_hash FROM groups WHERE id = $1 FOR UPDATE', [group]))[0];
      if (!g || !same(g.join_hash, hash(token))) throw new Refuse(403, 'wrong invite');
      if (Number((await q('SELECT count(*) AS n FROM members WHERE group_id = $1 AND NOT removed', [group]))[0]!.n) >= MAX_MEMBERS) throw new Refuse(409, 'group is full');
      const made = await q('INSERT INTO members (group_id, id, token_hash, card) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING id', [group, member.id, member.tokenHash, member.card]);
      if (!made.length) throw new Refuse(409, 'exists');
      await q('UPDATE groups SET rev = rev + 1 WHERE id = $1', [group]);
    }));
    this.toRoom(group, { type: 'members' });
    return {};
  }

  private async describe(group: string, me: Member): Promise<unknown> {
    const { query } = this.o.db;
    const g = (await query('SELECT epoch, rev, last_seq FROM groups WHERE id = $1', [group]))[0]!;
    const members = await query('SELECT id, card, owner, removed, acked, box FROM members WHERE group_id = $1 ORDER BY joined, id', [group]);
    return {
      epoch: g.epoch, rev: g.rev, lastSeq: g.last_seq, box: members.find((m) => m.id === me.id)?.box ?? null,
      members: members.map((m) => ({ id: m.id, card: m.card, owner: m.owner, removed: m.removed, acked: m.acked })),
      oldKeys: (await query('SELECT epoch, blob FROM old_keys WHERE group_id = $1 ORDER BY epoch', [group])).map((k) => ({ epoch: k.epoch, blob: k.blob })),
    };
  }

  /** Takes people out and gives everyone else a new key, each locked so that only they can open it. */
  private async rotate(group: string, me: Member, b: Record<string, unknown>): Promise<unknown> {
    if (!me.owner) throw new Refuse(403, 'not the owner');
    const remove = Array.isArray(b.remove) ? b.remove.filter((x): x is string => typeof x === 'string' && ID.test(x)) : [];
    const boxes = (b.boxes && typeof b.boxes === 'object' ? b.boxes : {}) as Record<string, unknown>;
    if (remove.includes(me.id) || !isBlob(b.oldKey) || typeof b.joinHash !== 'string' || !HASH.test(b.joinHash) || !Object.values(boxes).every((x) => isBlob(x))) throw new Refuse(400, 'bad request');
    await this.lock(group, () => this.o.db.tx(async (q) => {
      const g = (await q('SELECT epoch, rev FROM groups WHERE id = $1 FOR UPDATE', [group]))[0]!;
      if (g.rev !== b.rev || g.epoch + 1 !== b.epoch) throw new Refuse(409, 'changed');
      const stay = (await q('SELECT id FROM members WHERE group_id = $1 AND NOT removed', [group])).map((m) => m.id as string).filter((id) => !remove.includes(id));
      if (stay.length !== Object.keys(boxes).length || stay.some((id) => !Object.hasOwn(boxes, id))) throw new Refuse(409, 'changed');
      for (const id of remove) await q("UPDATE members SET removed = true, token_hash = '', box = NULL WHERE group_id = $1 AND id = $2", [group, id]);
      for (const id of stay) await q('UPDATE members SET box = $3 WHERE group_id = $1 AND id = $2', [group, id, boxes[id]]);
      await q('INSERT INTO old_keys (group_id, epoch, blob) VALUES ($1, $2, $3)', [group, g.epoch, b.oldKey]);
      await q('UPDATE groups SET epoch = epoch + 1, rev = rev + 1, join_hash = $2 WHERE id = $1', [group, b.joinHash]);
    }));
    for (const p of this.rooms.get(group)?.peers.values() ?? []) if (remove.includes(p.member)) p.socket.close(4003);
    this.toRoom(group, { type: 'members' });
    void this.archive(group);
    return {};
  }

  /** Frees all the space of a group. People keep the files on their own PCs. */
  private async erase(group: string, me: Member): Promise<void> {
    if (!me.owner) throw new Refuse(403, 'not the owner');
    await this.lock(group, async () => {
      await this.o.db.tx(async (q) => {
        for (const table of ['pack_chunks', 'packs', 'chat', 'old_keys', 'members']) await q(`DELETE FROM ${table} WHERE group_id = $1`, [group]);
        await q('DELETE FROM groups WHERE id = $1', [group]);
      });
      await rm(join(this.o.dir, group), { recursive: true, force: true });
    });
    const room = this.rooms.get(group);
    this.rooms.delete(group);
    for (const p of room?.peers.values() ?? []) p.socket.close(4003);
  }

  // ---- changes --------------------------------------------------------------

  private file(group: string, seq: number): string { return join(this.o.dir, group, `${seq}.pack`); }

  /** Takes a change only from someone who has all the others, so there is one clear order. */
  private async take(group: string, me: Member, after: number, epoch: number, req: IncomingMessage): Promise<unknown> {
    const check = async (q: Query): Promise<void> => {
      const g = (await q('SELECT epoch, last_seq FROM groups WHERE id = $1', [group]))[0];
      if (!g) throw new Refuse(401, 'not a member');
      if (g.epoch !== epoch) throw new Refuse(409, 'new key');
      if (g.last_seq !== after) throw new Refuse(409, 'behind');
    };
    await check(this.o.db.query);
    const max = this.o.maxPackBytes ?? 250 * 1024 * 1024;
    const from = this.sender(req);
    // Counted before it arrives, so uploads at the same time can't all slip under a limit. Without a length, count the most it can be.
    const upload: Upload = { group, from, size: Number(req.headers['content-length']) || max };
    if (upload.size > max) throw new Refuse(413, 'too big');
    const temp = join(this.o.dir, 'incoming', randomBytes(12).toString('hex'));
    const seq = after + 1;
    this.uploads.add(upload);
    try {
      await this.room(upload);
      let size = 0;
      await pipeline(req, async function* (source: AsyncIterable<Buffer>) {
        for await (const part of source) { size += part.length; if (size > max) throw new Refuse(413, 'too big'); yield part; }
      }, createWriteStream(temp, { mode: 0o600 }));
      if (!size) throw new Refuse(400, 'bad request');
      const f = await open(temp, 'r+'); try { await f.sync(); } finally { await f.close(); }
      await this.lock(group, async () => {
        await check(this.o.db.query);
        await mkdir(join(this.o.dir, group), { recursive: true });
        // The file goes first. If the database then fails, the next change with this number replaces it.
        await rename(temp, this.file(group, seq));
        await this.o.db.tx(async (q) => {
          // Asked again here: the sender may have been removed while the upload ran.
          if (!(await q('UPDATE members SET acked = GREATEST(acked, $3) WHERE group_id = $1 AND id = $2 AND NOT removed RETURNING id', [group, me.id, seq])).length) throw new Refuse(401, 'not a member');
          if (!(await q('UPDATE groups SET last_seq = $3 WHERE id = $1 AND last_seq = $2 RETURNING id', [group, after, seq])).length) throw new Refuse(409, 'behind');
          await q('INSERT INTO packs (group_id, seq, size, member_id) VALUES ($1, $2, $3, $4)', [group, seq, size, me.id]);
        });
      });
      this.today.bytes.set(from, (this.today.bytes.get(from) ?? 0) + size);
    } finally { this.uploads.delete(upload); await rm(temp, { force: true }); }
    this.toRoom(group, { type: 'pull' }, (p) => p.member !== me.id);
    void this.archive(group);
    return { seq };
  }

  /** One group can't use up the space of all the others, and one address can't fill many groups. */
  private async room({ group, from, size }: Upload): Promise<void> {
    const used = (await this.o.db.query('SELECT coalesce(sum(size), 0) AS total, coalesce(sum(size) FILTER (WHERE group_id = $1), 0) AS mine FROM packs', [group]))[0]!;
    const coming = (which: (u: Upload) => boolean): number => [...this.uploads].reduce((n, u) => n + (which(u) ? u.size : 0), 0);
    if ((this.today.bytes.get(from) ?? 0) + coming((u) => u.from === from) > (this.o.bytesPerDay ?? 1024 * MB)) throw new Refuse(429, 'enough sent today');
    // Only one of the uploads in a group can win, so the others don't count.
    if (Number(used.mine) + size > (this.o.maxGroupBytes ?? 500 * MB)) throw new Refuse(507, 'group storage full');
    if (Number(used.total) + coming(() => true) > (this.o.maxTotalBytes ?? 4096 * MB)) throw new Refuse(507, 'full');
  }

  /** Frames of: number (4 bytes), length (4 bytes), data. */
  private async give(group: string, after: number, res: ServerResponse): Promise<void> {
    const last = (await this.o.db.query('SELECT last_seq FROM groups WHERE id = $1', [group]))[0]!.last_seq as number;
    const rows = await this.o.db.query('SELECT seq, size FROM packs WHERE group_id = $1 AND seq > $2 ORDER BY seq LIMIT 1000', [group, after]);
    let total = 0;
    const send = rows.filter((r, i) => { total += r.size; return i === 0 || total <= REPLY_BYTES; });
    const self = this;
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', 'x-last-seq': String(last), 'content-length': send.reduce((n, r) => n + r.size + 8, 0) });
    await pipeline(async function* () {
      for (const r of send) {
        const head = Buffer.alloc(8);
        head.writeUInt32BE(r.seq, 0); head.writeUInt32BE(r.size, 4);
        yield head;
        yield* self.read(group, r.seq);
      }
    }, res);
  }

  private async* read(group: string, seq: number): AsyncGenerator<Buffer> {
    const row = (await this.o.db.query('SELECT archived FROM packs WHERE group_id = $1 AND seq = $2', [group, seq]))[0]!;
    if (!row.archived) {
      // Open first: an open file stays readable while it moves to the database.
      const f = await open(this.file(group, seq), 'r').catch(() => null);
      if (f) { yield* createReadStream('', { fd: f, highWaterMark: CHUNK }) as AsyncIterable<Buffer>; return; }
    }
    for (let n = 0; ; n++) {
      const chunk = (await this.o.db.query('SELECT data FROM pack_chunks WHERE group_id = $1 AND seq = $2 AND n = $3', [group, seq, n]))[0];
      if (!chunk) { if (n === 0) throw new Error(`Change ${seq} is missing`); return; }
      yield Buffer.from(chunk.data as Uint8Array);
    }
  }

  private async ack(group: string, me: Member, seq: number): Promise<void> {
    await this.o.db.query('UPDATE members SET acked = LEAST($3, (SELECT last_seq FROM groups WHERE id = $1)) WHERE group_id = $1 AND id = $2 AND acked < $3', [group, me.id, seq]);
    this.toRoom(group, { type: 'members' });
    void this.archive(group);
  }

  /** Moves changes that everyone has, or that waited too long, from the volume to the database. */
  archive(group: string): Promise<void> {
    return this.lock(group, async () => {
      const old = new Date(Date.now() - (this.o.keepDays ?? 30) * 86_400_000).toISOString();
      const rows = await this.o.db.query(`SELECT seq FROM packs WHERE group_id = $1 AND NOT archived AND (created < $2 OR seq <= (SELECT min(acked) FROM members WHERE group_id = $1 AND NOT removed)) ORDER BY seq`, [group, old]);
      for (const { seq } of rows) {
        if (this.closing) return;
        await this.o.db.tx(async (q) => {
          await q('DELETE FROM pack_chunks WHERE group_id = $1 AND seq = $2', [group, seq]);
          const f = await open(this.file(group, seq), 'r');
          try {
            for (let n = 0; ; n++) {
              const buffer = Buffer.alloc(CHUNK);
              let filled = 0;
              while (filled < CHUNK) { const { bytesRead } = await f.read(buffer, filled, CHUNK - filled); if (!bytesRead) break; filled += bytesRead; }
              if (!filled) break;
              await q('INSERT INTO pack_chunks (group_id, seq, n, data) VALUES ($1, $2, $3, $4)', [group, seq, n, buffer.subarray(0, filled)]);
            }
          } finally { await f.close(); }
          await q('UPDATE packs SET archived = true WHERE group_id = $1 AND seq = $2', [group, seq]);
        });
        await rm(this.file(group, seq), { force: true });
      }
    }).catch((e: unknown) => { if (!this.closing) console.error('Archive:', e instanceof Error ? e.message : e); });
  }

  private async sweep(): Promise<void> {
    for (const [group, room] of this.rooms) if (!room.peers.size && room.left < Date.now() - 86_400_000) this.rooms.delete(group);
    try { for (const { group_id } of await this.o.db.query('SELECT DISTINCT group_id FROM packs WHERE NOT archived')) await this.archive(group_id); } catch (e) { if (!this.closing) console.error('Sweep:', e instanceof Error ? e.message : e); }
  }

  // ---- live -----------------------------------------------------------------

  private async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    socket.on('error', () => socket.destroy());
    const group = /^\/v1\/groups\/([a-f0-9]{16,64})\/live$/.exec(req.url ?? '')?.[1];
    const no = (status: string): void => { socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); };
    if (!group || req.headers.origin) { no('404 Not Found'); return; }
    let me: Member;
    try { me = await this.who(group, req); } catch (e) { no(e instanceof Refuse ? '401 Unauthorized' : '500 Internal Server Error'); return; }
    this.wss.handleUpgrade(req, socket, head, (ws) => { this.wss.emit('connection', ws, req); void this.enter(group, me, ws); });
  }

  private async enter(group: string, me: Member, socket: WebSocket): Promise<void> {
    let room = this.rooms.get(group);
    if (!room) this.rooms.set(group, room = { peers: new Map(), console: [], left: 0 });
    const here = room;
    if ([...here.peers.values()].filter((p) => p.member === me.id).length >= 5) { socket.close(4009); return; }
    const peer: Peer = { conn: randomBytes(6).toString('hex'), member: me.id, socket, status: null, tokens: 300, refilled: Date.now() };
    here.peers.set(peer.conn, peer);
    socket.on('error', () => socket.terminate());
    socket.on('close', () => { here.peers.delete(peer.conn); here.left = Date.now(); this.presence(group); });
    // Kept in order, and nothing is lost while the chat loads.
    let work: Promise<void> = Promise.resolve().then(async () => {
      const chat = (await this.o.db.query('SELECT member_id, data FROM chat WHERE group_id = $1 ORDER BY id DESC LIMIT $2', [group, CHAT_KEPT])).reverse();
      this.send(peer, { type: 'welcome', conn: peer.conn, console: here.console, chat: chat.map((c) => ({ member: c.member_id, data: c.data })) });
      this.presence(group);
    }).catch(() => socket.terminate());
    socket.on('message', (raw) => {
      const now = Date.now();
      peer.tokens = Math.min(300, peer.tokens + ((now - peer.refilled) / 1000) * 60);
      peer.refilled = now;
      if (peer.tokens < 1) return;
      peer.tokens -= 1;
      let m: Record<string, unknown>;
      try { m = JSON.parse(String(raw)) as Record<string, unknown>; } catch { return; }
      if (!m || !isBlob(m.data, LIVE_LIMIT)) return;
      const data = m.data;
      work = work.then(() => this.handle(group, here, peer, m, data)).catch((e: unknown) => { if (!this.closing) console.error('Live:', e instanceof Error ? e.message : e); });
    });
  }

  /** The whole list. The member comes from the connection, so nobody can speak as someone else. */
  private async handle(group: string, room: Room, from: Peer, m: Record<string, unknown>, data: string): Promise<void> {
    const item = { member: from.member, data };
    switch (m.type) {
      case 'console':
        room.console.push(item);
        for (let size = room.console.reduce((n, c) => n + c.data.length, 0); room.console.length > CONSOLE_KEPT || size > 4_000_000;) size -= room.console.shift()!.data.length;
        this.toRoom(group, { type: 'console', ...item }, (p) => p !== from);
        return;
      case 'status': from.status = data; this.presence(group); return;
      case 'chat':
        if (data.length > 32_000) return;
        await this.o.db.query('INSERT INTO chat (group_id, member_id, data) VALUES ($1, $2, $3)', [group, from.member, data]);
        await this.o.db.query('DELETE FROM chat WHERE group_id = $1 AND id <= (SELECT id FROM chat WHERE group_id = $1 ORDER BY id DESC OFFSET $2 LIMIT 1)', [group, CHAT_KEPT]);
        this.toRoom(group, { type: 'chat', ...item });
        return;
      case 'note': this.toRoom(group, { type: 'note', ...item }, (p) => p !== from && (typeof m.to !== 'string' || p.conn === m.to)); return;
      default:
    }
  }

  private presence(group: string): void {
    const room = this.rooms.get(group);
    if (!room) return;
    if (!room.peers.size) { if (!room.console.length) this.rooms.delete(group); return; }
    this.toRoom(group, { type: 'peers', peers: [...room.peers.values()].map(({ conn, member, status }) => ({ conn, member, status })) });
  }

  private send(p: Peer, o: unknown): void {
    if (p.socket.readyState !== p.socket.OPEN) return;
    if (p.socket.bufferedAmount > 16 * 1024 * 1024) { p.socket.terminate(); return; }
    p.socket.send(JSON.stringify(o));
  }
  private toRoom(group: string, o: unknown, who: (p: Peer) => boolean = () => true): void {
    for (const p of this.rooms.get(group)?.peers.values() ?? []) if (who(p)) this.send(p, o);
  }
}
