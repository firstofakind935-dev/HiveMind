import type { AiId } from '../shared/types.js';

export interface AiCheck { ready: boolean; message: string }

export interface AiRun {
  folder: string;
  prompt: string;
  /** Continues an earlier chat when set. */
  session: string | null;
  signal: AbortSignal;
  onEvent: (kind: 'text' | 'tool' | 'error', text: string) => void;
}

export interface AiResult { ok: boolean; summary: string; session: string | null; error: string | null; lostSession?: boolean }

/** One per AI. Add a new AI by writing one of these and listing it in adapters/index.ts. */
export interface AiAdapter {
  id: AiId;
  label: string;
  /** Installed, new enough, and logged in with a subscription? */
  check(folder: string): Promise<AiCheck>;
  run(run: AiRun): Promise<AiResult>;
}
