import { fileURLToPath } from 'node:url';
import { oneLine } from '../util.js';
import type { AiLimit, AiModel } from '../shared/types.js';
import { ask, rpc, stream } from './child.js';
import type { AiAdapter } from './types.js';

const TEAM = fileURLToPath(new URL('../mcp-team.js', import.meta.url));
const FILE_TOOLS = fileURLToPath(new URL('../mcp-files.js', import.meta.url));

/** Features that run commands, reach outside the folder, or start other agents. */
const OFF = [
  'shell_tool', 'unified_exec', 'view_image', 'apps', 'plugins', 'remote_plugin', 'hooks', 'multi_agent', 'goals', 'sleep_tool', 'tool_suggest',
  'skill_mcp_dependency_install', 'browser_use', 'browser_use_external', 'browser_use_full_cdp_access', 'in_app_browser', 'computer_use', 'image_generation', 'worktrees',
];

/** Older versions take the effort only as a config value. */
let hasEffortFlag = true;
/** These start other agents or long goals, which HiveMind turns off. */
const NO_EFFORT = ['ultra', 'persistent'];

/**
 * Flags checked against `codex exec --help` 0.180.0. With the shell off, Codex reads and edits
 * through HiveMind's file tools. Its own patch tool stays blocked by the read-only sandbox.
 */
export function codexArgs(folder: string, features: string[], session: string | null, teamFile: string | null = null, fileTools = FILE_TOOLS, team = TEAM, pick: { model?: string | null; effort?: string | null; web?: boolean; commands?: boolean } = {}): string[] {
  const toml = (s: string): string => JSON.stringify(s); // JSON strings are valid TOML strings
  const server = (name: string, args: string[]): string[] => [
    `command=${toml(process.execPath)}`, `args=[${args.map(toml).join(', ')}]`, 'required=true', 'default_tools_approval_mode="approve"',
  ].flatMap((line) => ['-c', `mcp_servers.${name}.${line}`]);
  return [
    'exec', '--json', '--sandbox', 'read-only', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--web-search', pick.web ? 'live' : 'disabled',
    ...OFF.filter((f) => features.includes(f)).flatMap((f) => ['--disable', f]),
    '-c', 'approval_policy="never"',
    ...(pick.model ? ['--model', pick.model] : []),
    ...(pick.effort ? (hasEffortFlag ? ['--effort', pick.effort] : ['-c', `model_reasoning_effort=${toml(pick.effort)}`]) : []),
    ...server('hivemind_files', [fileTools, folder, ...(teamFile ? [teamFile] : [])]),
    ...(teamFile ? server('hivemind_team', [team, teamFile, ...(pick.commands ? ['--commands'] : [])]) : []),
    // Codex gives up on a tool after a minute, but a user may need longer to say yes.
    ...(teamFile && pick.commands ? ['-c', 'mcp_servers.hivemind_team.tool_timeout_sec=960'] : []),
    ...(session ? ['resume', session] : []),
    '-',
  ];
}

const HOW = `Work on this project with the hivemind_files tools: list_files, read_file, search_files, write_file, edit_file, delete_file.
They are the only way to read or change files here. There is no built-in shell, and apply_patch is blocked.

`;

const text = (v: unknown, max: number): string => oneLine(typeof v === 'string' ? v : '', max);

function readModels(answer: unknown): AiModel[] {
  const data = (answer as { data?: unknown } | null)?.data;
  return (Array.isArray(data) ? (data as Record<string, unknown>[]) : []).filter((m) => m && m.hidden !== true && typeof m.model === 'string').map((m) => ({
    id: text(m.model, 80), label: text(m.displayName, 60) || text(m.model, 60),
    efforts: (Array.isArray(m.supportedReasoningEfforts) ? (m.supportedReasoningEfforts as { reasoningEffort?: unknown }[]) : []).map((e) => text(e?.reasoningEffort, 20)).filter((e) => e && !NO_EFFORT.includes(e)),
  }));
}

/** Reads the answer to "account/rateLimits/read". */
export function readLimits(answer: unknown): AiLimit[] {
  type Window = { usedPercent?: unknown; windowDurationMins?: unknown; resetsAt?: unknown } | null | undefined;
  type Bucket = { limitId?: unknown; limitName?: unknown; primary?: Window; secondary?: Window };
  const o = (answer ?? {}) as { rateLimits?: Bucket; rateLimitsByLimitId?: Record<string, Bucket> | null };
  const main = o.rateLimits;
  const others = Object.values(o.rateLimitsByLimitId ?? {}).filter((b) => b && b.limitId !== main?.limitId);
  return [main, ...others].flatMap((b) => [b?.primary, b?.secondary].flatMap((w): AiLimit[] => {
    if (typeof w?.usedPercent !== 'number') return [];
    const mins = typeof w.windowDurationMins === 'number' ? w.windowDurationMins : 0;
    const span = mins === 10080 ? 'Week' : mins >= 2880 ? `${Math.round(mins / 1440)} days` : mins ? `${Math.max(1, Math.round(mins / 60))} hours` : 'Limit';
    const name = b === main ? '' : text(b?.limitName ?? b?.limitId, 40);
    return [{ label: name ? `${name}, ${span.toLowerCase()}` : span, usedPercent: Math.round(w.usedPercent),
      resetsAt: typeof w.resetsAt === 'number' && w.resetsAt > 0 && w.resetsAt < 1e11 ? new Date(w.resetsAt * 1000).toISOString() : null }];
  }));
}

async function features(folder: string): Promise<string[]> {
  const list = await ask('codex', ['features', 'list'], folder);
  return (list?.out ?? '').split('\n').map((l) => l.trim().split(/\s+/)[0]!).filter(Boolean);
}

export const codex: AiAdapter = {
  id: 'codex',
  label: 'Codex',

  async check(folder, withKey) {
    const help = await ask('codex', ['exec', '--help'], folder);
    if (!help) return { ready: false, message: 'Codex is not installed. Run "npm install -g @openai/codex", then check again.' };
    hasEffortFlag = help.out.includes('--effort');
    const known = await features(folder);
    if (!['--ignore-user-config', '--ignore-rules', '--web-search', '--disable'].every((f) => help.out.includes(f)) || !known.includes('shell_tool')) {
      return { ready: false, message: 'This Codex version can\'t run with its shell off. Update Codex, then check again.' };
    }
    if (withKey) return { ready: true, message: '' };
    const status = await ask('codex', ['login', 'status'], folder);
    const said = `${status?.out ?? ''} ${status?.err ?? ''}`;
    if (status?.code !== 0) return { ready: false, message: 'Codex is logged out. Run "codex login" in a terminal, then check again.' };
    if (/api key/i.test(said)) return { ready: false, message: 'Codex is logged in with an API key. Run "codex logout", then "codex login" with your ChatGPT account, or choose API key in Settings.' };
    return { ready: true, message: '' };
  },

  models: async (folder) => readModels((await rpc('codex', ['app-server'], folder, [{ method: 'model/list', params: { limit: 100 } }], AbortSignal.timeout(20_000)))[0]),
  usageIsFree: true,
  usage: async (folder, signal) => readLimits((await rpc('codex', ['app-server'], folder, [{ method: 'account/rateLimits/read' }], signal))[0]),

  async run({ folder, prompt, session, signal, onEvent, apiKey, teamFile, model, effort, web, commands }) {
    const known = await features(folder);
    if (!known.includes('shell_tool')) return { ok: false, summary: '', session, error: 'This Codex version can\'t run with its shell off.' };
    let summary = ''; let error: string | null = null; let finished = false; let totalTokens: number | undefined;
    let id = session && /^[0-9a-f-]{36}$/i.test(session) ? session : null;
    const done = await stream('codex', codexArgs(folder, known, id, teamFile, FILE_TOOLS, TEAM, { model, effort, web, commands }), folder, HOW + prompt, signal, (o) => {
      if (o.type === 'thread.started' && typeof o.thread_id === 'string') id = o.thread_id;
      else if (o.type === 'item.completed') {
        const item = (o.item ?? {}) as Record<string, unknown>;
        if (item.type === 'agent_message' && typeof item.text === 'string') { summary = item.text; onEvent('text', item.text); }
        else if (item.type === 'mcp_tool_call') {
          const args = (item.arguments ?? {}) as Record<string, unknown>;
          onEvent('tool', oneLine(`${String(item.tool)} ${String(args.path ?? args.text ?? '')}`, 300));
        } else if (item.type === 'web_search') onEvent('tool', oneLine(`web_search ${String(item.query ?? '')}`, 300));
        else if (item.type === 'error' && typeof item.message === 'string' && item.severity !== 'warning') onEvent('error', item.message);
      } else if (o.type === 'turn.completed') {
        finished = true;
        const u = o.usage as { input_tokens?: unknown; output_tokens?: unknown } | undefined;
        if (typeof u?.input_tokens === 'number' && typeof u.output_tokens === 'number') totalTokens = u.input_tokens + u.output_tokens;
      }
      else if (o.type === 'turn.failed') error = String((o.error as { message?: unknown } | undefined)?.message ?? 'Codex failed');
      else if (o.type === 'error' && typeof o.message === 'string') error = o.message;
    }, apiKey ? { CODEX_API_KEY: apiKey } : {});
    const ok = finished && done.code === 0;
    const lostSession = !!session && !ok && /no (rollout|session|thread|conversation|saved)|not found/i.test(`${error ?? ''} ${done.err}`) && !summary;
    const limitHit = !ok && !apiKey && /hit your usage limit|usage limit has been reached/i.test(error ?? '');
    return { ok, summary, session: id, limitHit, totalTokens, error: ok ? null : error ?? (oneLine(done.err, 500) || `Codex ended with code ${done.code}`), lostSession };
  },
};
