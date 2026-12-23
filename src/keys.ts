import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AiId } from './shared/types.js';
import { isInside } from './util.js';

const SHAPE: Partial<Record<AiId, { ok: RegExp; hint: string }>> = {
  claude: { ok: /^sk-ant-api[\w-]{10,400}$/, hint: 'A Claude API key starts with "sk-ant-api". Get one at platform.claude.com.' },
  codex: { ok: /^sk-(?!ant-)[\w-]{16,400}$/, hint: 'An OpenAI API key starts with "sk-". Get one at platform.openai.com.' },
  fake: { ok: /^sk-fake-[\w-]{4,}$/, hint: 'A Fake AI key starts with "sk-fake-".' },
};

/** HiveMind's own folder on this PC, outside every project. */
export const hivemindHome = (): string => resolve(process.env.HIVEMIND_HOME ?? join(homedir(), '.hivemind'));

/** Catches keys that were pasted somewhere they shouldn't be. */
export const hideKeys = (text: string): string => text.replace(/\bsk-[\w-]{16,}/g, '[key removed]');

/**
 * API keys for this PC, in the user's own folder. They go to the user's own AI and nowhere else.
 * The page only learns whether a key exists.
 */
export class KeyStore {
  private readonly dir: string;
  constructor(projectFolder: string, dir = hivemindHome()) {
    this.dir = resolve(dir);
    if (isInside(resolve(projectFolder), this.dir)) this.dir = '';
  }
  private get file(): string {
    if (!this.dir) throw new Error('This project holds your whole user folder, so a key can\'t be kept safely. Use a smaller folder.');
    return join(this.dir, 'keys.json');
  }

  private read(): Partial<Record<AiId, string>> {
    if (!this.dir) return {};
    try {
      const o: unknown = JSON.parse(readFileSync(this.file, 'utf8'));
      return o && typeof o === 'object' ? (o as Partial<Record<AiId, string>>) : {};
    } catch { return {}; }
  }

  get(id: AiId): string | null {
    const key = this.read()[id];
    return typeof key === 'string' && SHAPE[id]?.ok.test(key) ? key : null;
  }

  /** null removes the key. */
  set(id: AiId, key: string | null): void {
    const clean = key?.trim();
    const shape = SHAPE[id];
    if (clean !== undefined && (!shape || !shape.ok.test(clean))) throw new Error(shape?.hint ?? 'This AI takes no key.');
    const all = { ...this.read() };
    if (clean === undefined) delete all[id]; else all[id] = clean;
    const file = this.file;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(all), { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, file);
  }
}
