import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, type KeyObject } from 'node:crypto';

/**
 * Locks everything a group sends, with AES-256-GCM. The label says what a piece is and where it belongs,
 * so the server can't pass off one piece as another.
 */
const VERSION = 1;
const HEAD = 1 + 4 + 16 + 12;
const derive = (key: Uint8Array, salt: Uint8Array | string, use: string): Buffer => Buffer.from(hkdfSync('sha256', key, salt, `hivemind:${use}`, 32));

export const sha256 = (text: string | Uint8Array): string => createHash('sha256').update(text).digest('hex');
export const newKey = (): Buffer => randomBytes(32);
/** What a new member shows the server. It can't be turned back into the key. */
export const joinToken = (key: Buffer, group: string): string => derive(key, group, 'join').toString('base64url');

export function lock(key: Buffer, epoch: number, label: string, data: Uint8Array): Buffer {
  const head = Buffer.alloc(HEAD);
  head[0] = VERSION; head.writeUInt32BE(epoch, 1); randomBytes(28).copy(head, 5);
  const c = createCipheriv('aes-256-gcm', derive(key, head.subarray(5, 21), 'data'), head.subarray(21, HEAD));
  c.setAAD(Buffer.concat([head, Buffer.from(label)]));
  return Buffer.concat([head, c.update(data), c.final(), c.getAuthTag()]);
}

export const epochOf = (box: Buffer): number => { if (box.length < HEAD + 16 || box[0] !== VERSION) throw new Error('This was locked by another version of HiveMind.'); return box.readUInt32BE(1); };

export function unlock(key: Buffer, label: string, box: Buffer): Buffer {
  epochOf(box);
  const head = box.subarray(0, HEAD);
  const d = createDecipheriv('aes-256-gcm', derive(key, head.subarray(5, 21), 'data'), head.subarray(21, HEAD), { authTagLength: 16 });
  d.setAAD(Buffer.concat([head, Buffer.from(label)]));
  d.setAuthTag(box.subarray(-16));
  try { return Buffer.concat([d.update(box.subarray(HEAD, -16)), d.final()]); } catch { throw new Error('The key does not fit. Someone changed this on the way.'); }
}

// Each member also has a key pair, so the owner can hand a new group key to everyone except the person who was removed.
export interface Pair { pub: string; priv: string }
export function newPair(): Pair {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  return { pub: (publicKey.export({ format: 'jwk' }) as { x: string }).x, priv: (privateKey.export({ format: 'jwk' }) as { d: string }).d };
}
const pubKey = (x: string): KeyObject => createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x }, format: 'jwk' });
const privKey = (p: Pair): KeyObject => createPrivateKey({ key: { kty: 'OKP', crv: 'X25519', x: p.pub, d: p.priv }, format: 'jwk' });

/** Only `to` can open it, and it proves that it comes from `from`. */
export function handOver(from: Pair, to: string, epoch: number, label: string, key: Buffer): Buffer {
  const once = newPair();
  const shared = Buffer.concat([diffieHellman({ privateKey: privKey(once), publicKey: pubKey(to) }), diffieHellman({ privateKey: privKey(from), publicKey: pubKey(to) })]);
  const pub = Buffer.from(once.pub, 'base64url');
  return Buffer.concat([pub, lock(derive(shared, pub, 'handover'), epoch, label, key)]);
}
export function takeOver(me: Pair, from: string, label: string, box: Buffer): Buffer {
  const pub = box.subarray(0, 32);
  const shared = Buffer.concat([diffieHellman({ privateKey: privKey(me), publicKey: pubKey(pub.toString('base64url')) }), diffieHellman({ privateKey: privKey(me), publicKey: pubKey(from) })]);
  return unlock(derive(shared, pub, 'handover'), label, box.subarray(32));
}
