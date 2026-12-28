import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRIVATE_READ_GLOBS } from '../policy.js';
import { isInside, oneLine } from '../util.js';
import { ask, stream } from './child.js';
import type { AiLimit } from '../shared/types.js';
import type { AiAdapter } from './types.js';

/**
 * Flags checked against `claude --help` 2.1.357 and a real run:
 * --restricted      no shell or web fetch, ignores settings files, file tools stay in the folder
 * --tools           only these tools exist
 *                   WebSearch and WebFetch join them only when the user turned the web on
 * --permission-mode acceptEdits, with nobody to answer prompts: anything beyond an edit is denied
 */
const TEAM = fileURLToPath(new URL('../mcp-team.js', import.meta.url));
let canSwitch = false;

interface ClaudeOptions { session?: string | null; teamFile?: string | null; budgetUsd?: number | null; switchAccount?: boolean; model?: string | null; effort?: string | null; web?: boolean; commands?: boolean; team?: string }
export const claudeArgs = ({ session, teamFile, budgetUsd, switchAccount, model, effort, web, commands, team = TEAM }: ClaudeOptions = {}): string[] => {
  const allowed = [...(teamFile ? ['see_team', 'send_note', ...(commands ? ['run_command'] : [])].map((t) => `mcp__hivemind_team__${t}`) : []), ...(web ? ['WebSearch', 'WebFetch'] : [])];
  return [
    '-p', '--output-format', 'stream-json', '--verbose',
    '--restricted', '--strict-mcp-config', '--no-chrome',
    '--permission-mode', 'acceptEdits', '--permission-prompts', 'none',
    '--tools', `Read,Edit,Write,Glob,Grep${web ? ',WebSearch,WebFetch' : ''}`,
    '--settings', JSON.stringify({ permissions: { deny: [...PRIVATE_READ_GLOBS.map((g) => `Read(${g})`), 'Edit(/CHANGES.md)', 'Edit(/.hivemind/**)', ...(web ? ['WebFetch(domain:localhost)', 'WebFetch(domain:127.0.0.1)'] : [])] },
      // After each tool call, hand over notes that teammates' AIs sent meanwhile. Runs without a shell.
      ...(teamFile ? { hooks: { PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: process.execPath, args: [team, teamFile, '--hook'], timeout: 10 }] }] } } : {}) }),
    ...(teamFile ? ['--mcp-config', JSON.stringify({ mcpServers: { hivemind_team: { command: process.execPath, args: [team, teamFile, ...(commands ? ['--commands'] : [])] } } })] : []),
    ...(allowed.length ? ['--allowedTools', allowed.join(',')] : []),
    ...(model ? ['--model', model] : []),
    ...(effort ? ['--effort', effort] : []),
    ...(budgetUsd ? ['--max-budget-usd', String(budgetUsd)] : []),
    ...(session ? ['--resume', session, ...(switchAccount ? ['--allow-account-switch'] : [])] : []),
  ];
};

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** Claude Code always points the bare names at the newest model. Full names stay on one version. It has no command that lists them. */
const MODELS = [
  ...['Fable', 'Opus', 'Sonnet', 'Haiku'].map((name) => ({ id: name.toLowerCase(), label: `${name} (newest)`, efforts: EFFORTS })),
  ...['Fable 5.2', 'Fable 5.1', 'Opus 5.6', 'Opus 5.5', 'Opus 5', 'Sonnet 5.6', 'Sonnet 5.5', 'Sonnet 5', 'Haiku 5.5'].map((label) => ({ id: `claude-${label.toLowerCase().replace(/[ .]/g, '-')}`, label, efforts: EFFORTS })),
];

const WINDOWS: Record<string, string> = { five_hour: '5 hours', seven_day: 'Week' };
const windowName = (id: string): string => WINDOWS[id] ?? oneLine(id.replace(/^seven_day_/, 'week_').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()), 40);

/** Reads the limits Claude Code reports in each run on an account. */
export function readLimits(info: unknown): AiLimit[] {
  const o = (info && typeof info === 'object' ? info : {}) as { status?: unknown; rateLimitType?: unknown; resetsAt?: unknown; unifiedWindows?: unknown };
  const date = (s: unknown): string | null => (typeof s === 'number' && s > 0 && s < 1e11 ? new Date(s * 1000).toISOString() : null);
  const limits: AiLimit[] = [];
  for (const [id, w] of Object.entries((o.unifiedWindows ?? {}) as Record<string, { utilization?: unknown; resetsAt?: unknown } | null>)) {
    if (typeof w?.utilization === 'number') limits.push({ label: windowName(id), usedPercent: Math.round(w.utilization * 100), resetsAt: date(w.resetsAt) });
  }
  if (o.status === 'rejected' && typeof o.rateLimitType === 'string') {
    const label = windowName(o.rateLimitType);
    const hit = limits.find((l) => l.label === label);
    if (hit) hit.usedPercent = Math.max(100, hit.usedPercent); else limits.push({ label, usedPercent: 100, resetsAt: date(o.resetsAt) });
  }
  return limits;
}

const UUID = /^[0-9a-f-]{36}$/i;

export const claude: AiAdapter = {
  id: 'claude',
  label: 'Claude Code',

  async check(folder, withKey) {
    const help = await ask('claude', ['--help'], folder);
    if (!help) return { ready: false, message: 'Claude Code is not installed. See https://code.claude.com/docs/en/setup' };
    if (!['--restricted', '--permission-prompts'].every((f) => help.out.includes(f))) return { ready: false, message: 'Your Claude Code is too old. Run "claude update", then check again.' };
    canSwitch = help.out.includes('--allow-account-switch');
    if (withKey) return { ready: true, message: '' };
    const status = await ask('claude', ['auth', 'status'], folder);
    let info: { loggedIn?: unknown; authMethod?: unknown } = {};
    try { info = JSON.parse(status?.out ?? '') as typeof info; } catch { /* treated as logged out */ }
    if (info.loggedIn !== true) return { ready: false, message: 'Claude Code is logged out. Run "claude auth login" in a terminal, then check again.' };
    if (/api.?key/i.test(String(info.authMethod))) return { ready: false, message: 'Claude Code is logged in with an API key. Run "claude auth login" and pick your subscription, or choose API key in Settings.' };
    return { ready: true, message: '' };
  },

  models: () => Promise.resolve(MODELS),

  // Claude Code only reports limits along with an answer, so this asks its smallest model for one word.
  usageIsFree: false,
  async usage(folder, signal) {
    let limits: AiLimit[] = []; let error = '';
    const done = await stream('claude', ['-p', '--output-format', 'stream-json', '--verbose', '--restricted', '--strict-mcp-config', '--no-chrome',
      '--tools', '', '--no-session-persistence', '--model', 'haiku', '--effort', 'low', '--system-prompt', 'Reply with the word ok.'], folder, 'ok', signal, (o) => {
      if (o.type === 'rate_limit_event') { const l = readLimits(o.rate_limit_info); if (l.length) limits = l; }
      else if (o.type === 'result' && o.is_error === true) error = String(o.result ?? '');
    });
    if (!limits.length) throw new Error(signal.aborted ? 'Claude took too long. Try again.' : oneLine(error || done.err, 300) || 'Claude did not report any limits.');
    return limits;
  },

  async run({ folder, prompt, session, signal, onEvent, apiKey, budgetUsd, teamFile, model, effort, web, commands }) {
    let summary = ''; let error: string | null = null; let ok = false; let limitHit = false; let totalUsd: number | undefined; let limits: AiLimit[] | undefined;
    let id = session && UUID.test(session) ? session : null;
    const done = await stream('claude', claudeArgs({ session: id, teamFile, budgetUsd: apiKey ? budgetUsd : null, switchAccount: canSwitch, model, effort, web, commands }), folder, prompt, signal, (o) => {
      if (o.type === 'system' && o.subtype === 'init' && typeof o.session_id === 'string') id = o.session_id;
      else if (o.type === 'rate_limit_event') {
        limitHit = (o.rate_limit_info as { status?: unknown } | undefined)?.status === 'rejected';
        const seen = readLimits(o.rate_limit_info);
        if (seen.length) limits = seen;
      }
      else if (o.type === 'assistant' && !o.parent_tool_use_id) {
        const content = (o.message as { content?: unknown } | undefined)?.content;
        for (const block of Array.isArray(content) ? (content as Record<string, unknown>[]) : []) {
          if (block.type === 'text' && typeof block.text === 'string') onEvent('text', block.text);
          else if (block.type === 'tool_use') onEvent('tool', describeTool(folder, String(block.name), block.input as Record<string, unknown> | undefined));
        }
      } else if (o.type === 'result') {
        ok = o.is_error !== true && o.subtype === 'success';
        if (typeof o.result === 'string') summary = o.result;
        if (typeof o.total_cost_usd === 'number') totalUsd = o.total_cost_usd;
        if (!ok) error = summary || (Array.isArray(o.errors) ? o.errors.join('; ') : '') || (o.subtype === 'error_max_budget_usd' ? `Stopped at your limit of $${budgetUsd} for one run.` : `Claude stopped: ${String(o.subtype)}`);
      }
    }, apiKey ? { ANTHROPIC_API_KEY: apiKey } : {});
    const lostSession = !!session && !ok && /no conversation found/i.test(`${error ?? ''} ${done.err}`);
    if (!ok && !error) error = oneLine(done.err, 500) || `Claude Code ended with code ${done.code}`;
    return { ok, summary, session: id, error, lostSession, limitHit: !ok && !apiKey && limitHit, totalUsd, limits: apiKey ? undefined : limits };
  },
};

export function describeTool(folder: string, name: string, input: Record<string, unknown> = {}): string {
  const online = [input.url, input.query].find((v): v is string => typeof v === 'string');
  if (online !== undefined) return oneLine(`${name} ${online}`, 300);
  const target = [input.file_path, input.path, input.pattern].find((v): v is string => typeof v === 'string') ?? '';
  const shown = target && isInside(folder, target) ? relative(folder, target).replace(/\\/g, '/') || '.' : target;
  return oneLine(`${name.replace('mcp__hivemind_team__', '')} ${shown}`, 300);
}
