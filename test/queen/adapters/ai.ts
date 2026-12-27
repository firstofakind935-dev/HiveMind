import { Rust, small } from '../bridge.js';

/** A fresh program each time, so it sees the environment of the test. */
async function once(what: string, args: object, signal?: AbortSignal): Promise<any> {
  const rust = new Rust();
  if (signal) { const stop = (): void => { rust.now('stop'); }; if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true }); }
  try { return await rust.call(what, args); } finally { rust.end(); }
}
export const queenAi = (ai: string) => ({
  id: ai,
  check: (folder: string, withKey: boolean) => once('aiCheck', { ai, folder, withKey }),
  models: (folder: string) => once('aiModels', { ai, folder }),
  usage: (folder: string, signal: AbortSignal) => once('aiUsage', { ai, folder }, signal),
  run: async ({ signal, onEvent, ...r }: any) => { const { events, ...o } = await once('aiRun', { ai, ...r }, signal); for (const [k, t] of events) onEvent(k, t); return o; },
});
export const limits = (ai: string, info: unknown) => small('aiLimits', { ai, info });
export const args = (ai: string, o: object) => small('aiArgs', { ai, ...o });
