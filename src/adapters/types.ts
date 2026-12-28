import type { AiId, AiLimit, AiModel } from '../shared/types.js';

export interface AiCheck { ready: boolean; message: string }

export interface AiRun {
  folder: string;
  prompt: string;
  /** Continues an earlier chat when set. */
  session: string | null;
  /** null means the AI's own default. */
  model: string | null;
  effort: string | null;
  /** Set only when this run should be paid by the user's API key. */
  apiKey: string | null;
  /** Most this run may spend on the key, where the AI supports it. */
  budgetUsd: number | null;
  /** Lets the AI's team tools reach the app. null turns them off. */
  teamFile: string | null;
  /** The user lets this AI read the web. */
  web: boolean;
  /** The user lets this AI ask to run commands. Each one needs their yes in the app. */
  commands: boolean;
  signal: AbortSignal;
  onEvent: (kind: 'text' | 'tool' | 'error', text: string) => void;
}

export interface AiResult { ok: boolean; summary: string; session: string | null; error: string | null; lostSession?: boolean; limitHit?: boolean; /** Totals for the whole chat, not this run. */ totalUsd?: number; totalTokens?: number; limits?: AiLimit[] }

/** One per AI. Add a new AI by writing one of these and listing it in adapters/index.ts. */
export interface AiAdapter {
  id: AiId;
  label: string;
  /** Installed, new enough, and logged in with a subscription? With a key, no login is needed. */
  check(folder: string, withKey: boolean): Promise<AiCheck>;
  /** The models a user can pick. Must not cost anything. */
  models(folder: string): Promise<AiModel[]>;
  /** Is reading the account's limits free? If not, only a click may do it. */
  usageIsFree: boolean;
  usage(folder: string, signal: AbortSignal): Promise<AiLimit[]>;
  run(run: AiRun): Promise<AiResult>;
}
