import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Access, AiId, AiNote, AiUsage, KeySpend } from './shared/types.js';
import { newId } from './util.js';

/** Kept in .git/hivemind, so it can never sync. */
export interface LocalState {
  userId: string;
  name: string;
  branch: string;
  /** Newest commit the user has been shown. */
  lastSeen: string | null;
  /** Commit the user's AI last started from. */
  lastAiRun: string | null;
  /** Accepted instruction files, as path:blob. */
  trusted: string[];
  conflictFiles: string[];
  /** Some of my files are not saved in Git yet. */
  waiting: boolean;
  sessions: Partial<Record<AiId, string>>;
  ai: AiId | null;
  access: Partial<Record<AiId, Access>>;
  models: Partial<Record<AiId, { model: string | null; effort: string | null }>>;
  usage: Partial<Record<AiId, AiUsage>>;
  spent: Partial<Record<AiId, KeySpend>>;
  /** The AIs report totals for a whole chat. This is the last total, to work out one run's share. */
  counted: Partial<Record<AiId, KeySpend & { session: string }>>;
  autoOverflow: boolean;
  /** Most one run may spend on an API key, where the AI supports a limit. */
  budgetUsd: number | null;
  notes: boolean;
  /** What my own AI may do besides working on files. Off until I turn it on. */
  web: boolean;
  commands: boolean;
  inbox: AiNote[];
  hostCode: string | null;
  joined: { address: string; code: string } | null;
  /** The group on a HiveMind server, and the last change taken from it. The keys are in the user's own folder. */
  relay: { group: string; member: string; seq: number; tip: string | null } | null;
}

export class StateStore {
  readonly dir: string;
  data: LocalState;
  constructor(gitDir: string, name: string, branch: string, userId = newId(8)) {
    this.dir = join(gitDir, 'hivemind');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const fresh: LocalState = {
      userId, name, branch, lastSeen: null, lastAiRun: null, trusted: [], conflictFiles: [], waiting: false,
      sessions: {}, ai: null, access: {}, models: {}, usage: {}, spent: {}, counted: {}, autoOverflow: false, budgetUsd: 5, notes: true, web: false, commands: false, inbox: [], hostCode: null, joined: null, relay: null,
    };
    let saved: Partial<LocalState> = {};
    try { saved = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<LocalState>; } catch { /* first run */ }
    this.data = { ...fresh, ...saved, branch: saved.branch ?? branch };
  }
  private get file(): string { return join(this.dir, 'state.json'); }

  static exists(gitDir: string): boolean {
    try { readFileSync(join(gitDir, 'hivemind', 'state.json')); return true; } catch { return false; }
  }

  update(patch: Partial<LocalState>): void {
    Object.assign(this.data, patch);
    const temp = `${this.file}.tmp`;
    writeFileSync(temp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    renameSync(temp, this.file);
  }

  /** One app per folder. Returns a release function. */
  lock(): () => void {
    const file = join(this.dir, 'lock');
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(file, 'wx');
        writeFileSync(fd, String(process.pid));
        closeSync(fd);
        // A crash leaves the file behind, and another program may get our number. So we also show that we are alive.
        const beat = setInterval(() => { try { utimesSync(file, new Date(), new Date()); } catch { /* the folder is gone */ } }, 10_000);
        beat.unref();
        return () => { clearInterval(beat); rmSync(file, { force: true }); };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        const pid = Number(readFileSync(file, 'utf8'));
        if (isAlive(pid) && Math.abs(Date.now() - statSync(file).mtimeMs) < 60_000) throw new Error('HiveMind is already open for this folder.');
        rmSync(file, { force: true });
      }
    }
    throw new Error('HiveMind is already open for this folder.');
  }
}

function isAlive(pid: number): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}
