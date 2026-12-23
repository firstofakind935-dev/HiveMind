import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRIVATE_READ_GLOBS } from '../policy.js';
import { isInside, oneLine } from '../util.js';
import { ask, stream } from './child.js';
import type { AiAdapter } from './types.js';

/**
 * Flags checked against `claude --help` 2.1.357 and a real run:
 * --restricted      no shell or web fetch, ignores settings files, file tools stay in the folder
 * --tools           only these tools exist
 * --permission-mode acceptEdits, with nobody to answer prompts: anything beyond an edit is denied
 */
const TEAM = fileURLToPath(new URL('../mcp-team.js', import.meta.url));
let canSwitch = false;

interface ClaudeOptions { session?: string | null; teamFile?: string | null; budgetUsd?: number | null; switchAccount?: boolean; team?: string }
export const claudeArgs = ({ session, teamFile, budgetUsd, switchAccount, team = TEAM }: ClaudeOptions = {}): string[] => [
  '-p', '--output-format', 'stream-json', '--verbose',
  '--restricted', '--strict-mcp-config', '--no-chrome',
  '--permission-mode', 'acceptEdits', '--permission-prompts', 'none',
  '--tools', 'Read,Edit,Write,Glob,Grep',
  '--settings', JSON.stringify({ permissions: { deny: [...PRIVATE_READ_GLOBS.map((g) => `Read(${g})`), 'Edit(/CHANGES.md)', 'Edit(/.hivemind/**)'] },
    // After each tool call, hand over notes that teammates' AIs sent meanwhile. Runs without a shell.
    ...(teamFile ? { hooks: { PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: process.execPath, args: [team, teamFile, '--hook'], timeout: 10 }] }] } } : {}) }),
  ...(teamFile ? ['--mcp-config', JSON.stringify({ mcpServers: { hivemind_team: { command: process.execPath, args: [team, teamFile] } } }),
    '--allowedTools', 'mcp__hivemind_team__see_team,mcp__hivemind_team__send_note'] : []),
  ...(budgetUsd ? ['--max-budget-usd', String(budgetUsd)] : []),
  ...(session ? ['--resume', session, ...(switchAccount ? ['--allow-account-switch'] : [])] : []),
];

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

  async run({ folder, prompt, session, signal, onEvent, apiKey, budgetUsd, teamFile }) {
    let summary = ''; let error: string | null = null; let ok = false; let limitHit = false; let costUsd: number | undefined;
    let id = session && UUID.test(session) ? session : null;
    const done = await stream('claude', claudeArgs({ session: id, teamFile, budgetUsd: apiKey ? budgetUsd : null, switchAccount: canSwitch }), folder, prompt, signal, (o) => {
      if (o.type === 'system' && o.subtype === 'init' && typeof o.session_id === 'string') id = o.session_id;
      else if (o.type === 'rate_limit_event') limitHit = (o.rate_limit_info as { status?: unknown } | undefined)?.status === 'rejected';
      else if (o.type === 'assistant' && !o.parent_tool_use_id) {
        const content = (o.message as { content?: unknown } | undefined)?.content;
        for (const block of Array.isArray(content) ? (content as Record<string, unknown>[]) : []) {
          if (block.type === 'text' && typeof block.text === 'string') onEvent('text', block.text);
          else if (block.type === 'tool_use') onEvent('tool', describeTool(folder, String(block.name), block.input as Record<string, unknown> | undefined));
        }
      } else if (o.type === 'result') {
        ok = o.is_error !== true && o.subtype === 'success';
        if (typeof o.result === 'string') summary = o.result;
        if (typeof o.total_cost_usd === 'number') costUsd = o.total_cost_usd;
        if (!ok) error = summary || (Array.isArray(o.errors) ? o.errors.join('; ') : '') || (o.subtype === 'error_max_budget_usd' ? `Stopped at your limit of $${budgetUsd} for one run.` : `Claude stopped: ${String(o.subtype)}`);
      }
    }, apiKey ? { ANTHROPIC_API_KEY: apiKey } : {});
    const lostSession = !!session && !ok && /no conversation found/i.test(`${error ?? ''} ${done.err}`);
    if (!ok && !error) error = oneLine(done.err, 500) || `Claude Code ended with code ${done.code}`;
    return { ok, summary, session: id, error, lostSession, limitHit: !ok && !apiKey && limitHit, costUsd };
  },
};

export function describeTool(folder: string, name: string, input: Record<string, unknown> = {}): string {
  const target = [input.file_path, input.path, input.pattern].find((v): v is string => typeof v === 'string') ?? '';
  const shown = target && isInside(folder, target) ? relative(folder, target).replace(/\\/g, '/') || '.' : target;
  return oneLine(`${name.replace('mcp__hivemind_team__', '')} ${shown}`, 300);
}
