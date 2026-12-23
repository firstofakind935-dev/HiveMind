/** Types shared by the app and the page. */

export type AiId = 'claude' | 'codex' | 'fake';
export type ChangeKind = 'ai' | 'manual' | 'undo' | 'conflict';

export interface ChangeRecord {
  id: string;
  time: string;
  user: string;
  userId: string;
  kind: ChangeKind;
  ai: string | null;
  prompt: string | null;
  summary: string;
  files: string[];
  status: 'done' | 'stopped' | 'failed';
}

export type SyncStatus = 'idle' | 'syncing' | 'offline' | 'approval' | 'conflict' | 'blocked' | 'error';

export interface ApprovalFile { path: string; author: string; diff: string }
export interface Approval { id: string; initial: boolean; files: ApprovalFile[] }

export interface ConflictFile {
  path: string;
  resolved: boolean;
  binary: boolean;
  /** null means that side deleted the file. */
  mine: string | null;
  theirs: string | null;
  current: string | null;
  hasMarkers: boolean;
}

export interface SyncInfo {
  status: SyncStatus;
  message: string;
  unpushed: number;
  lastSync: string | null;
  skipped: { path: string; reason: string }[];
}

export type ConsoleKind = 'prompt' | 'text' | 'tool' | 'status' | 'error';
export interface ConsoleEvent {
  id: string;
  runId: string;
  time: string;
  user: string;
  userId: string;
  ai: string;
  kind: ConsoleKind;
  text: string;
}

export interface OnlineUser { connId: string; name: string; userId: string; ai: string; aiRunning: boolean; sync: SyncStatus }

export interface AiInfo { id: AiId; label: string; ready: boolean; message: string; hasSession: boolean }

export interface AppState {
  me: { name: string; userId: string };
  project: string;
  folder: string;
  ais: AiInfo[];
  currentAi: AiId;
  aiRunning: boolean;
  aiStopping: boolean;
  sync: SyncInfo;
  approval: Approval | null;
  conflict: ConflictFile[] | null;
  live: { mode: 'host' | 'guest' | 'none'; connected: boolean; address: string | null; message: string; joinCode: string | null };
  users: OnlineUser[];
  changes: ChangeRecord[];
  whatsNew: ChangeRecord[];
}

/** Everything the local page may ask its own app to do. */
export interface UiCalls {
  prompt: { args: { text: string; fixConflict?: boolean }; result: null };
  stop: { args: Record<string, never>; result: null };
  setAi: { args: { id: AiId }; result: null };
  newChat: { args: Record<string, never>; result: null };
  recheckAi: { args: Record<string, never>; result: null };
  sync: { args: Record<string, never>; result: null };
  ackSeen: { args: Record<string, never>; result: null };
  diff: { args: { id: string }; result: { diff: string; undoable: boolean } };
  undo: { args: { id: string }; result: null };
  approve: { args: { id: string; accept: boolean }; result: null };
  resolve: { args: { path: string; choice: 'mine' | 'theirs' | 'current' | 'text'; text?: string }; result: null };
  finishConflict: { args: Record<string, never>; result: null };
  getInstructions: { args: Record<string, never>; result: { text: string; hash: string } };
  saveInstructions: { args: { text: string; hash: string }; result: { hash: string } };
}
