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

export type ConsoleKind = 'prompt' | 'text' | 'tool' | 'status' | 'error' | 'note';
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

export interface OnlineUser { connId: string; name: string; userId: string; ai: string; aiRunning: boolean; sync: SyncStatus; task: string; files: string[] }

export interface ChatMessage { id: string; time: string; user: string; userId: string; text: string }
export interface AiNote { id: string; time: string; user: string; ai: string; text: string }

/** account: login only. key: API key only. overflow: login first, key when its limit is hit. */
export type Access = 'account' | 'key' | 'overflow';

export interface AiModel { id: string; label: string; efforts: string[] }
/** One account limit, such as "5 hours". */
export interface AiLimit { label: string; usedPercent: number; resetsAt: string | null }
export interface AiUsage { limits: AiLimit[]; checkedAt: string }
/** What runs on the API key used in this project. Claude reports dollars, Codex only tokens. */
export interface KeySpend { usd: number; tokens: number }

export interface AiInfo {
  models: AiModel[];
  /** null means the AI's own default. */
  model: string | null;
  effort: string | null;
  usage: AiUsage | null;
  usageIsFree: boolean;
  spent: KeySpend | null;
  id: AiId; label: string; ready: boolean; message: string; hasSession: boolean; access: Access; keySaved: boolean }

/** waiting: how many changes this person has not got yet. */
export interface GroupMember { id: string; name: string; me: boolean; owner: boolean; waiting: number }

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
  live: { mode: 'host' | 'guest' | 'relay' | 'none'; connected: boolean; address: string | null; message: string; joinCode: string | null; repo: string | null };
  /** Set when the project goes through a HiveMind server. */
  group: { owner: boolean; members: GroupMember[] } | null;
  users: OnlineUser[];
  /** Set when the account hit its limit and a key could go on. */
  overflow: { ai: string; message: string } | null;
  settings: { autoOverflow: boolean; budgetUsd: number | null; notes: boolean; web: boolean; commands: boolean };
  /** A command my AI wants to run. It waits for my yes. */
  asking: { id: string; command: string } | null;
  waitingNotes: number;
  changes: ChangeRecord[];
  whatsNew: ChangeRecord[];
}

/** Everything the local page may ask its own app to do. */
export interface UiCalls {
  prompt: { args: { text: string; fixConflict?: boolean }; result: null };
  /** Puts a file from this PC in the project. data is base64. */
  /** Every file teammates can have too. `stamp` changes when the file does. */
  listFiles: { args: Record<string, never>; result: { files: { path: string; stamp: string }[]; more: boolean } };
  /** `hash` is the one the file had when it was opened. */
  saveFile: { args: { path: string; text: string; hash: string }; result: { hash: string } };
  addFile: { args: { name: string; data: string }; result: { path: string } };
  stop: { args: Record<string, never>; result: null };
  setAi: { args: { id: AiId }; result: null };
  /** Send only what changed, so two quick picks can't undo each other. null means the default. */
  setModel: { args: { id: AiId; model?: string | null; effort?: string | null }; result: null };
  /** For Claude this sends one tiny message, so only a click may call it. */
  checkUsage: { args: Record<string, never>; result: null };
  setAccess: { args: { id: AiId; access: Access }; result: null };
  /** The key goes in and never comes back out. null removes it. */
  setKey: { args: { id: AiId; key: string | null }; result: null };
  setSettings: { args: { autoOverflow?: boolean; budgetUsd?: number | null; notes?: boolean; web?: boolean; commands?: boolean }; result: null };
  /** Only this lets a command run. */
  answerCommand: { args: { id: string; allow: boolean }; result: null };
  overflow: { args: { accept: boolean; always?: boolean }; result: null };
  chat: { args: { text: string }; result: null };
  /** This is the group's key, so it only leaves the app on a click. */
  getInvite: { args: Record<string, never>; result: { invite: string } };
  /** Everyone else gets a new key. */
  removeMember: { args: { id: string }; result: null };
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
  /** Starts the terminal, or comes back to the one that runs. `old` is its text so far, and new text starts at `end`. */
  openTerminal: { args: { cols: number; rows: number }; result: { old: string; end: number } };
  /** After a "terminal" message: everything since `from`. on: it still runs. */
  readTerminal: { args: { from: number }; result: { text: string; end: number; on: boolean } };
  typeTerminal: { args: { text: string }; result: null };
  sizeTerminal: { args: { cols: number; rows: number }; result: null };
}

/** With the default model we don't know which one runs, so offer only what every model takes. */
export const sharedEfforts = (models: AiModel[]): string[] => (models[0]?.efforts ?? []).filter((e) => models.every((m) => m.efforts.includes(e)));

/** solo: history stays on this PC. share: through a HiveMind server or an online repo. join: someone else's project. */
export interface SetupPlan { mode: 'solo' | 'share' | 'join'; name: string; via?: 'server' | 'repo'; server?: string; adminCode?: string; repo?: string; invite?: string; bind?: string }
export interface UpdateState {
  version: string;
  /** "setup" means the update needs a new setup file. */
  status: 'idle' | 'checking' | 'latest' | 'new' | 'setup';
  found: string | null;
  problem: string;
}
export interface SetupState {
  /** A project is open, so the page shows that instead. */
  open: boolean;
  busy: string | null;
  problem: string;
  ask: { folder: string; lines: string[] } | null;
  name: string;
  gitMissing: boolean;
  projects: { folder: string; name: string; missing: boolean }[];
  addresses: { ip: string; tailscale: boolean }[];
  /** The private server used last, if any. Its admin code is saved, but never shown. */
  server: string | null;
  /** Only in the desktop app. */
  update: UpdateState | null;
  /** Only in the desktop app. on: this is Queen Bee, the version in Rust. ready: the switch can work here. */
  queen: { on: boolean; ready: boolean } | null;
  /** The browser inside the window. null: there is no window for it. */
  browser: BrowserState | null;
}
export interface BrowserState { url: string; title: string; loading: boolean; back: boolean; forward: boolean; problem: string }
export const NO_PAGE: BrowserState = { url: '', title: '', loading: false, back: false, forward: false, problem: '' };
/** url: go there, or close it with "". place: where in the window it shows, null hides it. */
export interface Browse { url?: string; go?: 'back' | 'forward' | 'reload' | 'stop'; place?: { x: number; y: number; width: number; height: number } | null }
export interface SetupCalls {
  chooseFolder: { args: SetupPlan; result: null };
  cancelChoose: { args: Record<string, never>; result: null };
  typeFolder: { args: SetupPlan & { path: string }; result: null };
  answer: { args: { yes: boolean }; result: null };
  openProject: { args: { folder: string }; result: null };
  forget: { args: { folder: string }; result: null };
  leave: { args: Record<string, never>; result: null };
  /** Takes the open project's group off the server and goes back to the start page. */
  deleteGroup: { args: Record<string, never>; result: null };
  checkUpdate: { args: Record<string, never>; result: null };
  installUpdate: { args: Record<string, never>; result: null };
  /** From regular HiveMind to Queen Bee, or back. Restarts into the other one. */
  switchEdition: { args: Record<string, never>; result: null };
  browse: { args: Browse; result: null };
  quit: { args: Record<string, never>; result: null };
}
const NO_SPACE_NAME = /^([\p{L}\d-]+\.)+\p{L}{2,}\.?(:\d+)?([/?#]|$)/u;
const ON_THIS_NETWORK = /^(localhost|[\d.]+\.\d+|\[[\da-f:]+\]|[\w-]+(?=:\d))(:\d+)?([/?#]|$)/i;
/** What somebody typed in the address bar, as an address. Anything that isn't one becomes a search. */
export function webAddress(typed: string): string {
  const t = typed.trim();
  if (/^https?:\/\//i.test(t)) return t;
  if (ON_THIS_NETWORK.test(t)) return `http://${t}`;
  return NO_SPACE_NAME.test(t) ? `https://${t}` : `https://duckduckgo.com/?q=${encodeURIComponent(t)}`;
}
