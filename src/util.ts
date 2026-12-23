import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const newId = (bytes = 8): string => randomBytes(bytes).toString('hex');

export const errorText = (e: unknown): string => scrub(e instanceof Error ? e.message : String(e));

/** Removes logins that a tool may have printed inside a URL. */
export const scrub = (text: string): string => text.replace(/(\w+:\/\/)[^/\s@]+@/g, '$1');

/** Drops terminal codes and control characters. */
export function plainText(text: string, max = 32_000): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, max);
}

/** Makes invisible characters visible, for diffs the user must judge. */
export const showHidden = (text: string): string =>
  text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufe00-\ufe0f\ufeff\u{e0000}-\u{e007f}]/gu,
    (c) => (c === '\r' ? '' : `\\u{${c.codePointAt(0)!.toString(16)}}`));

export const oneLine = (text: string, max: number): string => {
  const line = plainText(text, 100_000).replace(/\s+/g, ' ').trim();
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
};

export function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\'));
}

export interface Command { file: string; args: string[] }

/**
 * Finds a program on PATH without a shell. Never looks in the project folder, so a synced file
 * named git.exe or claude.cmd can't be picked up. npm's .cmd launchers are unwrapped on Windows.
 */
export function findCommand(name: string, projectFolder: string, env: NodeJS.ProcessEnv = process.env, platform = process.platform): Command | null {
  const key = Object.keys(env).find((k) => (platform === 'win32' ? k.toUpperCase() === 'PATH' : k === 'PATH'));
  for (const dir of (key ? env[key]! : '').split(delimiter)) {
    if (!dir || !isAbsolute(dir) || isInside(resolve(projectFolder), resolve(dir))) continue;
    if (platform !== 'win32') {
      const file = join(dir, name);
      try {
        const st = statSync(file);
        if (st.isFile() && st.mode & 0o111) return { file, args: [] };
      } catch { /* keep looking */ }
      continue;
    }
    const exe = join(dir, `${name}.exe`);
    if (existsSync(exe)) return { file: exe, args: [] };
    const cmd = join(dir, `${name}.cmd`);
    if (existsSync(cmd)) {
      const found = unwrapNpmLauncher(cmd);
      if (found) return found;
    }
  }
  return null;
}

export function unwrapNpmLauncher(cmdFile: string): Command | null {
  const matches = [...readFileSync(cmdFile, 'utf8').matchAll(/"%(?:~dp0|dp0%)\\([^"%]+\.(?:js|cjs|mjs|exe))"/gi)]
    .map((m) => m[1]!).filter((p) => p.toLowerCase() !== 'node.exe');
  const target = matches.pop();
  if (!target) return null;
  const full = join(dirname(cmdFile), ...target.split('\\'));
  if (!existsSync(full)) return null;
  return full.toLowerCase().endsWith('.exe') ? { file: full, args: [] } : { file: process.execPath, args: [full] };
}
