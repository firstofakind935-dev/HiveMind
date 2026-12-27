import { mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join, posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { blockedReason, isProtected, PRIVATE_READ_GLOBS } from '../src/policy.js';
import { findCommand, scrub, showHidden } from '../src/util.js';
import { checkRepoUrl } from '../src/sync.js';
import { webAddress } from '../src/shared/types.js';
import { parseRecord } from '../src/records.js';
import { world } from './helpers.js';

describe('address bar', () => {
  it.each([
    ['example.com', 'https://example.com'], [' bücher.de/a b ', 'https://bücher.de/a b'], ['HTTP://x.y/z', 'HTTP://x.y/z'], ['localhost:3000/a', 'http://localhost:3000/a'], ['localhost', 'http://localhost'],
    ['192.168.1.5:8080', 'http://192.168.1.5:8080'], ['[::1]:5173', 'http://[::1]:5173'], ['my-pc:3000', 'http://my-pc:3000'],
    ['how to center a div', 'https://duckduckgo.com/?q=how%20to%20center%20a%20div'], ['react', 'https://duckduckgo.com/?q=react'], ['what is node.js?', 'https://duckduckgo.com/?q=what%20is%20node.js%3F'],
    ['file:///etc/passwd', 'https://duckduckgo.com/?q=file%3A%2F%2F%2Fetc%2Fpasswd'], ['javascript:alert(1)', 'https://duckduckgo.com/?q=javascript%3Aalert(1)'],
  ])('%s', (typed, to) => { expect(webAddress(typed)).toBe(to); });
});

describe('policy', () => {
  it.each([
    '.claude/settings.json', 'sub/.claude/hooks.json', '.CLAUDE/x', '.codex/config.toml', '.agents/skills/a/SKILL.md', '.mcp.json', 'a/.MCP.json',
    '.env', '.env.local', '.ENV', '.envrc', '.env-prod', 'prod.env', 'node_modules/a/index.js', 'x/Node_Modules/a', 'server.pem', 'id_rsa', 'a/id_ed25519', 'tls.KEY', '.npmrc',
    '.cl\u200caude/settings.json', '.claude./x', '.claude /x', 'CLAUDE~1/settings.json', '.env::$DATA', '\uff0eclaude/x',
    '../x', '/etc/passwd', 'a/../../x', 'a//b', '.git/config', 'a/.git/hooks/pre-commit', 'C:\\x', 'a\\b', 'nul', 'con.txt', '.gitmodules',
    'CHANGES.md', 'changes.MD', '.hivemind/state.json', '.hivemind/changes/x.json', '.hivemind', 'CLAUDE.local.md', 'AGENTS.override.md', '',
  ])('blocks %j', (p) => expect(blockedReason(p)).not.toBeNull());

  it.each(['src/app.ts', 'CLAUDE.md', '.gitignore', 'environment.ts', 'docs/keys.md', 'id_rsa.pub', 'docs/CHANGES.md', 'café/ü.txt', 'a b.txt', '.github/workflows/ci.yml',
    '.hivemind/changes/2026-01-01T10-00-00Z-ana-0123456789ab.json'])('allows %j', (p) => expect(blockedReason(p)).toBeNull());

  it('keeps Claude from reading the secrets that never sync', () => {
    for (const p of ['.env', '.env.local', '.env-prod', '.env_local', '.env~', '.env copy', 'prod.env', 'a/id_ed25519_sk', '.claude.json', '_netrc', '.gnupg/x', '.aws/credentials', 'a/tls.pem', '.npmrc']) {
      expect(blockedReason(p), p).not.toBeNull();
      expect(PRIVATE_READ_GLOBS.some((g) => posix.matchesGlob(p, g)), p).toBe(true);
    }
    expect(PRIVATE_READ_GLOBS.some((g) => posix.matchesGlob('src/environment.ts', g))).toBe(false);
  });

  it('knows the instruction files', () => {
    for (const p of ['INSTRUCTIONS.md', 'claude.md', 'src/AGENTS.md', 'AGENTS.MD']) expect(isProtected(p)).toBe(true);
    for (const p of ['docs/INSTRUCTIONS.md', 'README.md']) expect(isProtected(p)).toBe(false);
  });
});

describe('small safety helpers', () => {
  it('refuses repo addresses that hold a login or run a program', () => {
    for (const u of ['https://ana:pw@github.com/x/y', 'https://ghp_abcdef@github.com/x/y', 'ext::sh -c id', '--upload-pack=x', 'http://github.com/x/y']) expect(() => checkRepoUrl(u)).toThrow();
    for (const u of ['https://github.com/x/y.git', 'git@github.com:x/y.git', 'ssh://git@host/x', 'C:\\repos\\hub.git', '/tmp/my hub.git']) expect(() => checkRepoUrl(u)).not.toThrow();
  });
  it('removes logins from messages', () => expect(scrub('fatal: https://ana:secret@host/x')).toBe('fatal: https://host/x'));
  it('shows hidden characters', () => expect(showHidden('a\u202eb')).toBe('a\\u{202e}b'));
  it('cleans records from others', () => {
    const name = '2026-01-01T10-00-00Z-ana-0123456789ab.json';
    expect(parseRecord('../../x.json', '{}')).toBeNull();
    expect(parseRecord(name, 'nope')).toBeNull();
    const r = parseRecord(name, JSON.stringify({ time: '2026-01-01T10:00:00Z', user: 'A\nna\u001b[31m', files: [1, 'x'], prompt: {}, summary: 5 }))!;
    expect(r).toMatchObject({ user: 'A na', files: ['x'], prompt: null, summary: '' });
  });
  it('never finds programs inside the project, and unwraps npm launchers on Windows', () => {
    const w = world();
    const project = w.dir('p'); const bin = w.dir('bin');
    mkdirSync(join(project, 'bin'), { recursive: true });
    mkdirSync(join(bin, 'node_modules', 'codex', 'bin'), { recursive: true });
    writeFileSync(join(project, 'bin', 'codex.exe'), '');
    writeFileSync(join(bin, 'node_modules', 'codex', 'bin', 'codex.js'), '');
    writeFileSync(join(bin, 'codex.cmd'), '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\n"%_prog%"  "%dp0%\\node_modules\\codex\\bin\\codex.js" %*\r\n');
    const env = { Path: [join(project, 'bin'), '.', bin].join(delimiter) };
    expect(findCommand('codex', project, env, 'win32')).toEqual({ file: process.execPath, args: [join(bin, 'node_modules', 'codex', 'bin', 'codex.js')] });
  });
});
