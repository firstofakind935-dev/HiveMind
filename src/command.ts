import { spawn } from 'node:child_process';
import { childEnv, killTree } from './adapters/child.js';
import { hideKeys } from './keys.js';
import { plainText, showHidden } from './util.js';

const MAX_OUTPUT = 20_000;
/** An AI's tool call waits this long for its user, and then this long for the command. */
export const ASK_MS = 10 * 60_000;
const RUN_MS = 5 * 60_000;

/** What the user reads must be all that runs, so nothing may hide in it. */
export function readCommand(value: unknown): string {
  const command = typeof value === 'string' ? value.trim() : '';
  if (!command) throw new Error('Give the command.');
  if (command.length > 2000) throw new Error('That command is too long. Put it in a script file.');
  if (/[\r\n\t]/.test(command) || showHidden(command) !== command) throw new Error('Use one line without hidden characters.');
  return command;
}

/** Runs a command the user said yes to: cmd on Windows, sh elsewhere. No API keys in its environment. */
export function runCommand(command: string, folder: string, signal: AbortSignal, runMs = RUN_MS): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(command, { shell: true, cwd: folder, env: childEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    let out = ''; let end = ''; let cut = false; let over = false;
    const add = (d: string): void => { out += d; if (out.length > MAX_OUTPUT) { cut = true; out = out.slice(-MAX_OUTPUT); } };
    const finish = (how: string): void => {
      if (over) return;
      over = true;
      clearTimeout(timer); signal.removeEventListener('abort', stop);
      child.stdout.destroy(); child.stderr.destroy();
      resolve(`${how}\n${cut ? '(only the end is shown)\n' : ''}${hideKeys(plainText(out, MAX_OUTPUT)).trim() || '(no output)'}`);
    };
    const halt = (how: string): void => { end = how; killTree(child); setTimeout(() => finish(how), 5000).unref(); };
    const stop = (): void => halt('Stopped by the user.');
    const timer = setTimeout(() => halt(`Stopped after ${Math.round(runMs / 60_000)} minutes.`), runMs);
    signal.addEventListener('abort', stop, { once: true });
    child.stdout.setEncoding('utf8').on('data', add); child.stderr.setEncoding('utf8').on('data', add);
    child.on('error', (e) => finish(`It did not start: ${e.message}`));
    // Something it left running can hold the output open, so don't wait for that.
    // shortcut: on Windows a program left running stays, use a job object when that bothers people.
    child.on('exit', (code) => setTimeout(() => { if (process.platform !== 'win32') killTree(child); finish(end || `Exit code ${code ?? 'unknown'}`); }, 300));
    child.on('close', (code) => finish(end || `Exit code ${code ?? 'unknown'}`));
    if (signal.aborted) stop();
  });
}
