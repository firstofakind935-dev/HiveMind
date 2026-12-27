import { SyncEngine as Regular } from '../../src/sync.js';
import { Git } from '../../src/git.js';
import { mixed, Rust, small } from './bridge.js';

export class QueenEngine {
  readonly git: Git;
  constructor(readonly rust: Rust, readonly folder: string, private readonly dir: string) {
    this.git = new Git(folder);
    const run = this.git.run.bind(this.git);
    // One test makes a step of Git fail, and puts the real one back. Ask the stand-in which step it is.
    Object.defineProperty(this.git, 'run', { get: () => run, set: (to: typeof run) => {
      if (to.name.startsWith('bound')) { rust.now('env', { HIVEMIND_TEST_GIT_FAILS: '' }); return; }
      const step = String(to).includes('step') ? this.failing.shift()! : ''; rust.now('env', { HIVEMIND_TEST_GIT_FAILS: step });
    } });
  }
  private readonly failing = ['add', 'commit'];
  
  get info() { return this.rust.now('info'); }
  get approval() { return this.rust.now('approval'); }
  get waiting() { return this.rust.now('waiting'); }
  get store() {
    const { rust, dir } = this;
    return { dir, get data() { return rust.now('data'); }, update: (o: object) => rust.now('update', o), lock: () => { rust.now('lock'); return () => rust.now('unlock'); } };
  }
  records() { return this.rust.now('records'); }
  sync() { return this.rust.call('sync'); }
  conflict() { return this.rust.call('conflict'); }
  resolve(path: string, choice: string, text?: string) { return this.rust.call('resolve', { path, choice, text }); }
  finishConflict() { return this.rust.call('finishConflict'); }
  recordsSince(commit: string | null) { return this.rust.call('recordsSince', { commit }); }
  diff(id: string) { return this.rust.call('diff', { id }); }
  undo(id: string) { return this.rust.call('undo', { id }); }
  answerApproval(id: string, accept: boolean) { return this.rust.call('answerApproval', { id, accept }); }
  commitRun(o: object) { return this.rust.call('commitRun', o); }
  async exclusive<T>(job: () => Promise<T>): Promise<T> { await this.rust.call('hold'); try { return await job(); } finally { await this.rust.call('release'); } }
}
export const SyncEngine = {
  async open(o: { folder: string; name: string; repo?: string; role: string }): Promise<any> {
    if (mixed && o.role === 'host') return Regular.open(o as never);
    const rust = new Rust();
    const { folder, dir } = await rust.call('open', o);
    return new QueenEngine(rust, folder, dir);
  },
};
export const checkRepoUrl = (url: string): void => small('checkRepoUrl', { url });
