import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SetupState } from './shared/types.js';
import { moveFolder, newer, VERSION } from './update.js';

// Made by .github/workflows/test.yml. app/src/queen.rs reads the same file.
const FEED = 'https://github.com/firstofakind935-dev/HiveMind/releases/latest/download/queen.json';
const FILE = process.platform === 'win32' ? 'HiveMind Queen Bee.exe' : 'hivemind-queen-bee';
const BROKE = 'The download broke. Check your internet, then try again.';

/** regular: how Queen Bee starts this app again. failed: it was chosen, but did not start. */
interface Edition { on: boolean; version: string; previous: string | null; regular: string[]; failed?: boolean }

/** Installs HiveMind Queen Bee, the version in Rust, next to this one. installer/queen.cjs opens it from the next start on. */
export class Queen {
  private readonly dir: string;
  constructor(home: string, private readonly regular: string[], private readonly feed = process.env.HIVEMIND_QUEEN_FEED ?? FEED) { this.dir = join(home, 'queen'); }

  private get file(): string { return join(this.dir, 'edition.json'); }
  private read(): Partial<Edition> { try { return JSON.parse(readFileSync(this.file, 'utf8')) as Partial<Edition>; } catch { return {}; } }
  private save(e: Edition): void { mkdirSync(this.dir, { recursive: true, mode: 0o700 }); writeFileSync(`${this.file}.new`, JSON.stringify(e)); renameSync(`${this.file}.new`, this.file); }

  state(): SetupState['queen'] { return { on: false, ready: this.regular.length > 0 }; }
  /** Says once that Queen Bee did not start. */
  failed(): boolean {
    const e = this.read();
    if (!e.failed) return false;
    try { this.save({ ...e, failed: false } as Edition); } catch { /* says it again next time */ }
    return true;
  }

  /** Gets the newest one. Without internet, the one that is here already will do. */
  async choose(): Promise<void> {
    const had = this.read().version;
    const here = had && VERSION.test(had) && existsSync(join(this.dir, 'versions', had, FILE)) ? had : null;
    const version = await this.get(here).catch((e: unknown) => { if (here) return here; throw e; });
    this.save({ on: true, version, previous: here && here !== version ? here : null, regular: this.regular });
  }

  private async get(here: string | null): Promise<string> {
    const about = await fetch(this.feed, { signal: AbortSignal.timeout(20_000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null) as { version?: unknown; files?: Record<string, { url?: unknown; sha256?: unknown }> } | null;
    if (!about) throw new Error('Queen Bee could not be found on GitHub. Check your internet, then try again.');
    const { version } = about; const file = about.files?.[`${process.platform}-${process.arch}`];
    if (typeof version !== 'string' || !VERSION.test(version)) throw new Error('Queen Bee\'s description on GitHub is damaged. Try again later.');
    if (typeof file?.url !== 'string') throw new Error('Queen Bee is not made for this kind of computer yet.');
    if (here && !newer(version, here)) return here;
    const data = await fetch(file.url, { signal: AbortSignal.timeout(600_000) }).then(async (r) => (r.ok ? Buffer.from(await r.arrayBuffer()) : null)).catch(() => null);
    if (!data || createHash('sha256').update(data).digest('hex') !== file.sha256) throw new Error(BROKE);
    const versions = join(this.dir, 'versions'); const next = join(this.dir, 'next'); const to = join(versions, version);
    rmSync(next, { recursive: true, force: true }); mkdirSync(next, { recursive: true }); mkdirSync(versions, { recursive: true });
    writeFileSync(join(next, FILE), data); chmodSync(join(next, FILE), 0o755);
    rmSync(to, { recursive: true, force: true });
    await moveFolder(next, to);
    for (const old of readdirSync(versions)) if (old !== version && old !== here) rmSync(join(versions, old), { recursive: true, force: true });
    return version;
  }
}
