import { Suspense, lazy, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Access, AiId, AiInfo, AppState, ChatMessage, ChangeRecord, ConflictFile, ConsoleEvent, UiCalls } from '../../src/shared/types.ts';
import { sharedEfforts } from '../../src/shared/types.ts';
import { Setup } from './Setup.tsx';
import { Files } from './Files.tsx';
import { Browser } from './Browser.tsx';
import { client, useClient } from './client.ts';
import { Cell, Diff, Rich, personColor, when } from './parts.tsx';

// Big, so it only loads when somebody needs it.
const Terminal = lazy(() => import('./Terminal.tsx'));

type Run = <K extends keyof UiCalls>(name: K, args: UiCalls[K]['args']) => Promise<UiCalls[K]['result'] | undefined>;

export function App() {
  const { state, events, chat, link, setup } = useClient();
  const [error, setError] = useState('');
  const [side, setSide] = useState<Side>('changes');
  const [screen, setScreen] = useState<Screen>('console');
  const [used, setUsed] = useState<Screen[]>([]);
  const go = (to: Screen) => { setScreen(to); if (!used.includes(to)) setUsed([...used, to]); };
  const unread = useUnread(chat, state?.me.userId ?? '', state?.project ?? '', side === 'chat' && screen === 'console');
  const run: Run = async (name, args) => {
    try { setError(''); return await client.call(name, args); } catch (e) { setError((e as Error).message); return undefined; }
  };
  // Another project starts at its console, with nothing open.
  useEffect(() => { setScreen('console'); setUsed([]); }, [state?.folder]);
  useEffect(() => { if (state) document.title = `${state.aiRunning ? '● ' : ''}${state.project} | HiveMind`; }, [state?.project, state?.aiRunning]);

  if (link === 'denied') return <Notice title="This link has expired">Start HiveMind again to get a new page.</Notice>;
  if (setup && !setup.open) return <Setup setup={setup} stopped={link !== 'open'} />;
  if (!state) return <Notice title={link === 'closed' ? 'HiveMind is not running' : 'Opening your project'}>{link === 'closed' ? 'Start it again on this PC.' : 'One moment.'}</Notice>;

  return (
    <div className="app">
      <Top state={state} run={run} screen={screen} go={go} browser={!!setup?.browser} leave={setup ? () => void client.setupCall('leave', {}).catch((e: Error) => setError(e.message)) : null} />
      {link !== 'open' && <p className="strip bad" role="alert">HiveMind stopped on this PC. Start it again.</p>}
      {error && <p className="strip bad" role="alert"><span>{error}</span><button onClick={() => setError('')}>Dismiss</button></p>}
      {state.asking && <CommandPanel key={state.asking.id} asking={state.asking} run={run} />}
      {/* Each stays as it was while another one shows. */}
      <div className="keep" hidden={screen !== 'files'}><Files key={state.folder} state={state} run={run} shown={screen === 'files'} /></div>
      {used.includes('terminal') && <div className="keep" hidden={screen !== 'terminal'}><Suspense fallback={<p className="empty">One moment.</p>}><Terminal key={state.folder} shown={screen === 'terminal'} /></Suspense></div>}
      {setup?.browser && used.includes('browser') && <div className="keep" hidden={screen !== 'browser'}><Browser key={state.folder} now={setup.browser} shown={screen === 'browser'} /></div>}
      <main hidden={screen !== 'console'}>
        <section className="work" aria-label="Shared console">
          {state.approval && <ApprovalPanel state={state} run={run} />}
          {state.conflict && <ConflictPanel state={state} files={state.conflict} run={run} />}
          {!state.approval && !state.conflict && state.whatsNew.length > 0 && <News items={state.whatsNew} run={run} />}
          {state.overflow && !state.aiRunning && <OverflowPanel state={state} run={run} />}
          <Console events={events} />
          <PromptBox state={state} run={run} fail={setError} />
        </section>
        <aside>
          <div className="tabs" role="tablist">
            {(['changes', 'chat', 'instructions', 'settings'] as const).map((s) => (
              <button key={s} role="tab" aria-selected={side === s} onClick={() => setSide(s)}>{SIDES[s]}{s === 'chat' && unread > 0 && <span className="count" aria-label={`${unread} unread`}>{unread > 99 ? '99+' : unread}</span>}</button>
            ))}
          </div>
          {side === 'changes' && <Changes state={state} run={run} />}
          {side === 'chat' && <Chat state={state} chat={chat} run={run} />}
          {side === 'settings' && <Settings state={state} run={run} fail={setError} />}
          {/* Stays mounted, so unsaved text survives a look at another tab. */}
          <div hidden={side !== 'instructions'} className="keep"><Instructions state={state} run={run} /></div>
        </aside>
      </main>
    </div>
  );
}

type Screen = 'console' | 'files' | 'terminal' | 'browser';
const SCREENS: Record<Screen, string> = { console: 'Console', files: 'Files', terminal: 'Terminal', browser: 'Browser' };
type Side = 'changes' | 'chat' | 'instructions' | 'settings';
const SIDES: Record<Side, string> = { changes: 'Changes', chat: 'Chat', instructions: 'Instructions', settings: 'Settings' };

/** Counts other people's messages since the chat was last open, also across restarts. */
function useUnread(chat: ChatMessage[], me: string, project: string, open: boolean): number {
  const key = `hivemind-read:${project}`;
  const [read, setRead] = useState('');
  useEffect(() => { setRead(localStorage.getItem(key) ?? ''); }, [key]);
  const last = chat.at(-1)?.time ?? '';
  useEffect(() => { if (open && last) { localStorage.setItem(key, last); setRead(last); } }, [open, last, key]);
  return open ? 0 : chat.filter((m) => m.userId !== me && m.time > read).length;
}

function Notice({ title, children }: { title: string; children: string }) {
  return <div className="notice"><img src="/icon.svg" alt="" width="56" /><h1>{title}</h1><p>{children}</p></div>;
}

const SYNC_WORDS: Record<AppState['sync']['status'], string> = {
  idle: 'In sync', syncing: 'Syncing', offline: 'Repo offline', approval: 'Needs your yes', conflict: 'Conflict', blocked: 'Sync stopped', error: 'Sync problem',
};

function Top({ state, run, screen, go, browser, leave }: { state: AppState; run: Run; screen: Screen; go: (to: Screen) => void; /** This window can show websites. */ browser: boolean; leave: (() => void) | null }) {
  const { sync, live, users } = state;
  const [copied, setCopied] = useState(false);
  const people = users.length ? users : [{ connId: 'me', name: state.me.name, userId: state.me.userId, ai: '', aiRunning: state.aiRunning, sync: sync.status, task: '', files: [] }];
  const shareable = live.joinCode !== null || state.group !== null;
  const copy = async () => {
    const got = state.group ? await run('getInvite', {}) : null;
    if (state.group && !got) return;
    await navigator.clipboard.writeText(got ? got.invite : invite);
    setCopied(true); setTimeout(() => setCopied(false), 1800);
  };
  const invite = `hivemind join ${live.address} --code ${live.joinCode} --repo ${live.repo ?? '<repo>'} --folder <new folder> --name <name>`;
  return (
    <header>
      <h1 title={state.folder}>{state.project}</h1>
      <ul className="people" aria-label="Online">
        {people.map((u) => (
          <li key={u.connId}>
            <Cell name={u.name} id={u.userId} busy={u.aiRunning} />
            <span><b>{u.name}{u.userId === state.me.userId ? ' (you)' : ''}</b><small>{u.aiRunning ? <span title={u.task}>{u.ai || 'AI'} is working</span> : u.sync !== 'idle' && u.sync !== 'syncing' ? SYNC_WORDS[u.sync] : u.ai || 'Online'}</small></span>
          </li>
        ))}
      </ul>
      <div className="status">
        <div className={`sync ${sync.status}`} role="status">
          <b>{SYNC_WORDS[sync.status]}</b>
          <small>{sync.unpushed ? `${sync.unpushed} to send` : live.mode === 'none' ? 'No live console' : live.connected ? 'Live' : live.mode === 'relay' ? 'Not connected' : 'Host offline'}</small>
        </div>
        <nav className="screens" aria-label="Screens">
          {(Object.keys(SCREENS) as Screen[]).map((s) => (s !== 'browser' || browser) && <button key={s} aria-current={screen === s} onClick={() => go(s)}>{SCREENS[s]}</button>)}
        </nav>
        {shareable && <button onClick={() => void copy()}>{state.group ? (copied ? 'Key copied' : 'Copy key') : copied ? 'Invite copied' : 'Copy invite'}</button>}
        {leave && <button disabled={state.aiRunning} onClick={leave}>Projects</button>}
        <button onClick={() => void run('sync', {})} disabled={sync.status === 'syncing' || state.aiRunning}>Sync now</button>
      </div>
      {sync.message && !['approval', 'conflict'].includes(sync.status) && <p className={`strip ${sync.status === 'offline' ? '' : 'bad'}`}>{sync.message}</p>}
      {live.mode !== 'none' && !live.connected && live.message && live.message !== sync.message && <p className="strip">{live.message}</p>}
    </header>
  );
}

function News({ items, run }: { items: ChangeRecord[]; run: Run }) {
  return (
    <section className="panel news">
      <div className="row"><h2>{items.length === 1 ? '1 change' : `${items.length} changes`} since you were last here</h2><button onClick={() => void run('ackSeen', {})}>Got it</button></div>
      <ul>{items.slice(0, 6).map((r) => <li key={r.id}><Cell name={r.user} id={r.userId} /><span><b>{r.user}{r.ai ? ` with ${r.ai}` : ''}</b> {first(r.summary)}</span></li>)}</ul>
      {items.length > 6 && <p>And {items.length - 6} more in the change list.</p>}
    </section>
  );
}

const first = (s: string): string => { const l = s.split('\n').find((x) => x.trim()) ?? ''; return l.length > 180 ? `${l.slice(0, 179)}…` : l; };

function Console({ events }: { events: ConsoleEvent[] }) {
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const runs = useMemo(() => {
    const map = new Map<string, ConsoleEvent[]>();
    for (const e of events) { const k = `${e.userId}:${e.user}:${e.runId}`; const list = map.get(k); if (list) list.push(e); else map.set(k, [e]); }
    return [...map.entries()];
  }, [events]);
  useEffect(() => {
    const b = box.current!;
    const watch = new ResizeObserver(() => { if (stick.current) b.scrollTop = b.scrollHeight; });
    watch.observe(b);
    return () => watch.disconnect();
  }, []);
  useLayoutEffect(() => { if (stick.current && box.current) box.current.scrollTop = box.current.scrollHeight; }, [events]);
  return (
    <div className="console" ref={box} tabIndex={0} aria-label="Prompts and AI output" onScroll={(e) => { const b = e.currentTarget; stick.current = b.scrollHeight - b.scrollTop - b.clientHeight < 60; }}>
      {!runs.length && <div className="empty"><h2>Nothing here yet</h2><p>Prompts and answers from everyone show up here. Ask your AI for something below.</p></div>}
      {runs.map(([key, list]) => <RunBlock key={key} list={list} />)}
    </div>
  );
}

function RunBlock({ list }: { list: ConsoleEvent[] }) {
  const { user, userId, ai, time } = list[0]!;
  const groups: ConsoleEvent[][] = [];
  for (const e of list) {
    const last = groups.at(-1);
    if (e.kind === 'tool' && last?.[0]!.kind === 'tool') last.push(e); else groups.push([e]);
  }
  return (
    <article className="run" style={personColor(userId || user)}>
      <header><Cell name={user} id={userId} /><b>{user}</b><span>{ai}</span><time dateTime={time}>{when(time)}</time></header>
      {groups.map((g) => g[0]!.kind === 'tool'
        ? <ul key={g[0]!.id} className="tools">{g.map((e) => <li key={e.id}>{e.text}</li>)}</ul>
        : <p key={g[0]!.id} className={`line ${g[0]!.kind}`}>{g[0]!.kind === 'text' ? <Rich text={g[0]!.text} /> : g[0]!.text}</p>)}
    </article>
  );
}

const base64 = (f: File): Promise<string> => new Promise((ok, no) => {
  if (f.size > 50 * 1024 * 1024) { no(new Error('too big')); return; }
  const r = new FileReader();
  r.onload = () => ok(String(r.result).split(',')[1] ?? '');
  r.onerror = () => no(r.error);
  r.readAsDataURL(f);
});

function PromptBox({ state, run, fail }: { state: AppState; run: Run; fail: (message: string) => void }) {
  const [text, setText] = useState('');
  const ai = state.ais.find((a) => a.id === state.currentAi);
  const held = state.approval ? 'Review the instruction files above first.' : state.conflict ? 'Settle the conflict above first.' : '';
  const picker = useRef<HTMLInputElement>(null);
  const [adding, setAdding] = useState(false);
  const add = async (files: File[]) => {
    setAdding(true);
    for (const f of files) {
      const data = await base64(f).catch(() => null);
      if (data === null) { fail(`${f.name} can't be read, or is bigger than 50 MB.`); break; }
      const added = await run('addFile', { name: f.name, data });
      if (!added) break;
      setText((t) => `${t}${t && !/\s$/.test(t) ? ' ' : ''}"${added.path}" `);
    }
    setAdding(false);
  };
  const send = async () => {
    if (!text.trim() || adding || state.aiRunning || held) return;
    if ((await run('prompt', { text })) === null) setText('');
  };
  return (
    <form className="prompt" style={personColor(state.me.userId)} onSubmit={(e) => { e.preventDefault(); void send(); }}>
      <label htmlFor="ask">Ask my AI</label>
      <textarea id="ask" rows={held ? 1 : 3} value={text} placeholder={held || `What should ${ai?.label ?? 'your AI'} do?`} disabled={!!held}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} />
      <div className="row">
        <select aria-label="My AI" value={state.currentAi} disabled={state.aiRunning} onChange={(e) => void run('setAi', { id: e.target.value as AiId })}>
          {state.ais.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
        </select>
        {ai && <ModelPick ai={ai} busy={state.aiRunning} run={run} />}
        <button type="button" disabled={state.aiRunning || !ai?.hasSession} onClick={() => void run('newChat', {})}>New chat</button>
        <button type="button" disabled={state.aiRunning || adding || !!held} title="Copies files into this project. Everyone in it gets them." onClick={() => picker.current?.click()}>{adding ? 'Adding' : 'Add files'}</button>
        <input ref={picker} type="file" multiple hidden aria-label="Files to add" onChange={(e) => { const files = [...e.target.files ?? []]; e.target.value = ''; void add(files); }} />
        <span className="hint">{state.waitingNotes ? `${state.waitingNotes} note${state.waitingNotes === 1 ? '' : 's'} from teammates' AIs will go with your next prompt.` : ai?.access === 'key' ? 'Paid by your API key.' : 'Everyone in the project can read your prompts.'}</span>
        {state.aiRunning
          ? <button type="button" className="stop" disabled={state.aiStopping} onClick={() => void run('stop', {})}>{state.aiStopping ? 'Stopping' : 'Stop my AI'}</button>
          : <button className="go" disabled={!text.trim() || adding || !!held}>Send</button>}
      </div>
      {ai?.ready && <Usage ai={ai} run={run} />}
      {ai && !ai.ready && ai.message && <p className="strip"><span>{ai.message}</span><button type="button" onClick={() => void run('recheckAi', {})}>Check again</button></p>}
    </form>
  );
}

function ApprovalPanel({ state, run }: { state: AppState; run: Run }) {
  const a = state.approval!;
  return (
    <section className="panel ask">
      <h2>{a.initial ? 'Read this project\'s AI instructions' : 'A teammate changed the AI instructions'}</h2>
      <p>{a.initial ? 'These files tell your AI what to do. The project comes in once you accept them.' : 'These files tell your AI what to do. Nothing new comes in until you answer.'}</p>
      {a.files.map((f) => <div key={f.path}><h3>{f.path} <small>by {f.author}</small></h3><Diff text={f.diff} /></div>)}
      <div className="row">
        <button className="go" disabled={state.aiRunning} onClick={() => void run('approve', { id: a.id, accept: true })}>Accept</button>
        {!a.initial && <button disabled={state.aiRunning} onClick={() => void run('approve', { id: a.id, accept: false })}>Keep mine</button>}
        {!a.initial && <span className="hint">Keep mine makes your version the shared one.</span>}
      </div>
    </section>
  );
}

function ConflictPanel({ state, files, run }: { state: AppState; files: ConflictFile[]; run: Run }) {
  const left = files.filter((f) => !f.resolved).length;
  const fix = 'Combine both versions so that nobody\'s work is lost.';
  return (
    <section className="panel ask">
      <h2>You and a teammate changed the same lines</h2>
      <p>Both versions are safe. Pick what to keep in each file, or let your AI combine them.</p>
      {files.map((f) => <ConflictCard key={f.path} f={f} busy={state.aiRunning} run={run} />)}
      <div className="row">
        <button className="go" disabled={left > 0 || state.aiRunning} onClick={() => void run('finishConflict', {})}>{left ? `${left} file${left === 1 ? '' : 's'} left` : 'Finish and sync'}</button>
        {state.aiRunning
          ? <button className="stop" onClick={() => void run('stop', {})}>Stop my AI</button>
          : <button disabled={!left} onClick={() => void run('prompt', { text: fix, fixConflict: true })}>Ask my AI to fix it</button>}
      </div>
    </section>
  );
}

function ConflictCard({ f, busy, run }: { f: ConflictFile; busy: boolean; run: Run }) {
  const [draft, setDraft] = useState<string | null>(null);
  if (f.resolved) return <p className="settled"><b>{f.path}</b> settled</p>;
  const side = (title: string, text: string | null, choice: 'mine' | 'theirs') => (
    <div><h4>{title}</h4><pre tabIndex={0}>{text ?? 'Deleted'}</pre><button disabled={busy} onClick={() => void run('resolve', { path: f.path, choice })}>{choice === 'mine' ? 'Keep mine' : 'Keep theirs'}</button></div>
  );
  const combined = !f.hasMarkers && !f.binary && f.current !== null && f.current !== f.mine && f.current !== f.theirs;
  return (
    <div className="clash">
      <h3>{f.path}</h3>
      <div className="sides">{side('Mine', f.mine, 'mine')}{side('Theirs', f.theirs, 'theirs')}</div>
      {combined && draft === null && <div className="combined"><h4>Combined</h4><pre tabIndex={0}>{f.current}</pre><button disabled={busy} onClick={() => void run('resolve', { path: f.path, choice: 'current' })}>Use combined</button></div>}
      {!f.binary && draft === null && <button disabled={busy} onClick={() => setDraft(f.current ?? f.mine ?? f.theirs ?? '')}>Edit by hand</button>}
      {draft !== null && <div className="combined">
        <textarea aria-label={`Final text of ${f.path}`} rows={12} value={draft} onChange={(e) => setDraft(e.target.value)} />
        <div className="row"><button disabled={busy} onClick={() => void run('resolve', { path: f.path, choice: 'text', text: draft })}>Use this text</button><button onClick={() => setDraft(null)}>Cancel</button></div>
      </div>}
    </div>
  );
}

function Changes({ state, run }: { state: AppState; run: Run }) {
  const { changes, sync } = state;
  return (
    <div className="scroll">
      {!changes.length && <p className="empty">No changes yet. Each AI run and hand edit lands here.</p>}
      <ol className="changes">{changes.map((r) => <Change key={r.id} r={r} locked={state.aiRunning || !!state.conflict} run={run} />)}</ol>
      {sync.skipped.length > 0 && <details className="skipped"><summary>{sync.skipped.length} file{sync.skipped.length === 1 ? '' : 's'} kept on this PC only</summary><ul>{sync.skipped.map((s) => <li key={s.path}><code>{s.path}</code> {s.reason}</li>)}</ul></details>}
    </div>
  );
}

function Change({ r, locked, run }: { r: ChangeRecord; locked: boolean; run: Run }) {
  const [open, setOpen] = useState(false);
  const [diff, setDiff] = useState<{ diff: string; undoable: boolean } | null>(null);
  const [sure, setSure] = useState(false);
  const toggle = async () => { setOpen(!open); setSure(false); if (!open && !diff) setDiff((await run('diff', { id: r.id })) ?? null); };
  return (
    <li>
      <button className="change" aria-expanded={open} onClick={() => void toggle()}>
        <Cell name={r.user} id={r.userId} />
        <span><b>{r.user}{r.ai ? ` with ${r.ai}` : ''}</b><time dateTime={r.time}>{when(r.time)}</time>
          <span className="sum">{first(r.summary)}{r.status !== 'done' && <em> ({r.status})</em>}</span></span>
      </button>
      {open && <div className="detail">
        {r.prompt && <p className="asked">{r.prompt}</p>}
        {diff === null ? <p>Loading the diff.</p> : diff.diff ? <Diff text={diff.diff} /> : <p>No files changed.</p>}
        {diff?.undoable && (sure
          ? <div className="row"><button className="stop" disabled={locked} onClick={() => { setSure(false); void run('undo', { id: r.id }); }}>Undo for everyone</button><button onClick={() => setSure(false)}>Cancel</button></div>
          : <button disabled={locked} onClick={() => setSure(true)}>Undo this change</button>)}
      </div>}
    </li>
  );
}

function Instructions({ state, run }: { state: AppState; run: Run }) {
  const [file, setFile] = useState<{ text: string; hash: string } | null>(null);
  const [text, setText] = useState('');
  const [saved, setSaved] = useState(false);
  const load = async () => { const f = await run('getInstructions', {}); if (f) { setFile(f); setText(f.text); } };
  const dirty = file !== null && text !== file.text;
  // Follow teammates' edits, but never throw away what is being typed.
  useEffect(() => { if (!dirty) void load(); }, [state.changes[0]?.id]);
  return (
    <div className="instructions">
      <p>Goals and rules that every AI reads first. The first AI you ask fills them in, and you can change them here.</p>
      <textarea aria-label="INSTRUCTIONS.md" spellCheck value={text} disabled={!file} onChange={(e) => { setText(e.target.value); setSaved(false); }} />
      <div className="row">
        <button className="go" disabled={!dirty || state.aiRunning || !!state.conflict} onClick={() => void run('saveInstructions', { text, hash: file!.hash }).then((r) => { if (r) { setFile({ text, hash: r.hash }); setSaved(true); } })}>Save and share</button>
        <button disabled={!file} onClick={() => void load()}>Reload</button>
        {saved && !dirty && <span className="hint" role="status">Saved</span>}
      </div>
    </div>
  );
}

/** Shows on every screen, because the AI waits for the answer. */
function CommandPanel({ asking, run }: { asking: NonNullable<AppState['asking']>; run: Run }) {
  const [sent, setSent] = useState(false);
  const answer = (allow: boolean) => { setSent(true); void run('answerCommand', { id: asking.id, allow }); };
  return (
    <section className="panel ask command" role="alertdialog" aria-label="Your AI wants to run a command">
      <h2>Your AI wants to run this on your PC</h2>
      <pre>{asking.command}</pre>
      <p>A command can do everything you can, also outside this project. If you don't know what it does, say no.</p>
      <div className="row"><button disabled={sent} onClick={() => answer(false)}>Don't run</button><button className="go" disabled={sent} onClick={() => answer(true)}>Run it once</button></div>
    </section>
  );
}

function OverflowPanel({ state, run }: { state: AppState; run: Run }) {
  const [always, setAlways] = useState(false);
  const cap = state.currentAi !== 'codex' && state.settings.budgetUsd;
  return (
    <section className="panel ask">
      <h2>Your {state.overflow!.ai} account hit its limit</h2>
      <p>{state.overflow!.message}</p>
      <p>Continue with your API key? This costs money{cap ? `, at most about $${cap} for this run` : ''}.</p>
      <div className="row">
        <button className="go" onClick={() => void run('overflow', { accept: true, always })}>Continue with my key</button>
        <button onClick={() => void run('overflow', { accept: false })}>Not now</button>
        <label className="tick"><input type="checkbox" checked={always} onChange={(e) => setAlways(e.target.checked)} /> Don't ask again</label>
      </div>
    </section>
  );
}

function Chat({ state, chat, run }: { state: AppState; chat: ChatMessage[]; run: Run }) {
  const [text, setText] = useState('');
  const box = useRef<HTMLOListElement>(null);
  const stick = useRef(true);
  useLayoutEffect(() => { if (stick.current && box.current) box.current.scrollTop = box.current.scrollHeight; }, [chat]);
  const online = state.live.connected;
  const send = async () => { if (text.trim() && (await run('chat', { text })) === null) { setText(''); stick.current = true; } };
  return (
    <div className="chat">
      <ol ref={box} tabIndex={0} aria-label="Chat messages" onScroll={(e) => { const b = e.currentTarget; stick.current = b.scrollHeight - b.scrollTop - b.clientHeight < 60; }}>
        {!chat.length && <li className="empty">{online ? 'No messages yet. Say hello to your team.' : state.group ? 'Chat opens when the server can be reached.' : 'Chat opens when the host is online.'}</li>}
        {chat.map((m, i) => {
          const follows = i > 0 && chat[i - 1]!.userId === m.userId && chat[i - 1]!.user === m.user && Date.parse(m.time) - Date.parse(chat[i - 1]!.time) < 300_000;
          return (
            <li key={m.id} className={follows ? 'follows' : ''} style={personColor(m.userId || m.user)}>
              {follows ? <span className="gap" /> : <Cell name={m.user} id={m.userId} />}
              <div>{!follows && <header><b>{m.user}</b><time dateTime={m.time}>{when(m.time)}</time></header>}<p>{m.text}</p></div>
            </li>
          );
        })}
      </ol>
      <form onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <textarea aria-label="Message to your team" rows={2} maxLength={4000} value={text} disabled={!online} placeholder={online ? 'Message your team' : 'The host is offline'}
          onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} />
        <div className="row"><span className="hint">AIs can't see this chat.</span><button disabled={!online || !text.trim()}>Send message</button></div>
      </form>
    </div>
  );
}

function Settings({ state, run, fail }: { state: AppState; run: Run; fail: (message: string) => void }) {
  const { settings } = state;
  const [cap, setCap] = useState(settings.budgetUsd === null ? '' : String(settings.budgetUsd));
  return (
    <div className="scroll settings">
      {state.group && <Group group={state.group} busy={state.aiRunning} run={run} fail={fail} />}
      {state.ais.map((a) => <AiAccess key={a.id} ai={a} busy={state.aiRunning} run={run} />)}
      <section>
        <h3>Spending on API keys</h3>
        <label className="tick"><input type="checkbox" checked={settings.autoOverflow} onChange={(e) => void run('setSettings', { autoOverflow: e.target.checked })} /> When my account runs out, use my key without asking</label>
        <form className="row" onSubmit={(e) => { e.preventDefault(); void run('setSettings', { budgetUsd: cap.trim() ? Number(cap) : null }); }}>
          <label htmlFor="cap">Claude limit per run, in dollars</label>
          <input id="cap" inputMode="decimal" value={cap} placeholder="none" onChange={(e) => setCap(e.target.value)} />
          <button disabled={cap.trim() === (settings.budgetUsd === null ? '' : String(settings.budgetUsd))}>Save limit</button>
        </form>
        <p className="hint">Codex has no limit per run. Set one in your OpenAI account.</p>
      </section>
      <section>
        <h3>What my AI may do</h3>
        <label className="tick"><input type="checkbox" checked={settings.web} onChange={(e) => void run('setSettings', { web: e.target.checked })} /> Search and read websites</label>
        <label className="tick"><input type="checkbox" checked={settings.commands} onChange={(e) => void run('setSettings', { commands: e.target.checked })} /> Run commands, after I say yes to each one</label>
        <p className="hint">Only for your own AI, from its next prompt. A bad website, file or note can trick an AI, so read every command before you allow it. An AI on the web could also send out what it reads in this project.</p>
      </section>
      <section>
        <h3>Notes between AIs</h3>
        <label className="tick"><input type="checkbox" checked={settings.notes} onChange={(e) => void run('setSettings', { notes: e.target.checked })} /> Let my AI send and read notes</label>
        <p className="hint">Notes tell a teammate's AI about things like a renamed function. They never start an AI.</p>
      </section>
    </div>
  );
}

function Group({ group, busy: working, run, fail }: { group: NonNullable<AppState['group']>; busy: boolean; run: Run; fail: (message: string) => void }) {
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const remove = async (id: string) => { setBusy(true); await run('removeMember', { id }); setBusy(false); setAsking(null); };
  const erase = async () => { setBusy(true); await client.setupCall('deleteGroup', {}).catch((e: Error) => { fail(e.message); setBusy(false); }); };
  return (
    <section>
      <h3>People in this group</h3>
      <ul className="members">
        {group.members.map((m) => (
          <li key={m.id}>
            <Cell name={m.name} id={m.id} />
            <span><b>{m.name}{m.me ? ' (you)' : ''}</b><small>{m.owner ? 'Made the group' : ''}{m.owner && m.waiting ? ', ' : ''}{m.waiting ? `${m.waiting} ${m.waiting === 1 ? 'change' : 'changes'} waiting` : m.owner ? '' : 'Has everything'}</small></span>
            {group.owner && !m.me && asking !== m.id && <button onClick={() => setAsking(m.id)}>Remove</button>}
            {asking === m.id && <div className="sure"><p>{m.name} keeps the files they already have, but gets nothing new. Everyone else gets a new key by itself, and the old one stops working.</p><div className="row"><button className="go" autoFocus disabled={busy} onClick={() => setAsking(null)}>Keep {m.name}</button><button disabled={busy} onClick={() => void remove(m.id)}>{busy ? 'Removing' : `Remove ${m.name}`}</button></div></div>}
          </li>
        ))}
      </ul>
      <p className="hint">The key locks your files before they leave this PC, and finds them again on another one. Anyone who has it can read everything, so send it only to people you trust.</p>
      {group.owner && client.setup && asking !== 'group' && <button disabled={working} onClick={() => setAsking('group')}>Delete group</button>}
      {asking === 'group' && <div className="sure"><p>This stops the group for everyone and frees its space on the server. The chat is deleted too. Everyone keeps the files they already have. Changes that someone hasn't received yet are lost to them.</p><div className="row"><button className="go" autoFocus disabled={busy} onClick={() => setAsking(null)}>Keep group</button><button disabled={busy || working} onClick={() => void erase()}>{busy ? 'Deleting' : 'Delete for everyone'}</button></div></div>}
    </section>
  );
}

function AiAccess({ ai, busy, run }: { ai: AiInfo; busy: boolean; run: Run }) {
  const [key, setKey] = useState('');
  const choice = (access: Access, label: string) => (
    <label className="tick"><input type="radio" name={`access-${ai.id}`} checked={ai.access === access} disabled={busy || (access !== 'account' && !ai.keySaved)} onChange={() => void run('setAccess', { id: ai.id, access })} /> {label}</label>
  );
  return (
    <section>
      <h3>{ai.label}</h3>
      {choice('account', 'My account only')}
      {choice('overflow', 'My account first, then my API key')}
      {choice('key', 'My API key only')}
      {ai.keySaved
        ? <div className="row"><span>API key saved on this PC</span><button disabled={busy} onClick={() => void run('setKey', { id: ai.id, key: null })}>Remove key</button></div>
        : <form className="row" onSubmit={(e) => { e.preventDefault(); void run('setKey', { id: ai.id, key }).then((r) => { if (r === null) setKey(''); }); }}>
            <input type="password" autoComplete="off" spellCheck={false} aria-label={`${ai.label} API key`} placeholder="Paste an API key" value={key} onChange={(e) => setKey(e.target.value)} />
            <button disabled={busy || !key.trim()}>Save key</button>
          </form>}
      {!ai.ready && ai.message && <p className="hint">{ai.message}</p>}
    </section>
  );
}

const EFFORT_WORDS: Record<string, string> = { xhigh: 'extra high' };

function ModelPick({ ai, busy, run }: { ai: AiInfo; busy: boolean; run: Run }) {
  if (!ai.models.length && !ai.model) return null;
  const picked = ai.models.find((m) => m.id === ai.model);
  const efforts = picked?.efforts ?? sharedEfforts(ai.models);
  return (
    <>
      <select aria-label="Model" value={ai.model ?? ''} disabled={busy} onChange={(e) => void run('setModel', { id: ai.id, model: e.target.value || null })}>
        <option value="">Default model</option>
        {ai.model && !picked && <option value={ai.model}>{ai.model}</option>}
        {ai.models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
      </select>
      {efforts.length > 0 && <select aria-label="Effort" value={ai.effort ?? ''} disabled={busy} onChange={(e) => void run('setModel', { id: ai.id, effort: e.target.value || null })}>
        <option value="">Default effort</option>
        {efforts.map((x) => <option key={x} value={x}>Effort: {EFFORT_WORDS[x] ?? x}</option>)}
      </select>}
    </>
  );
}

function Usage({ ai, run }: { ai: AiInfo; run: Run }) {
  const [busy, setBusy] = useState(false);
  const spent = ai.spent && (ai.spent.usd > 0 ? `about $${ai.spent.usd.toFixed(2)}` : ai.spent.tokens > 0 ? `${ai.spent.tokens.toLocaleString()} tokens` : null);
  const key = (ai.access === 'key' || spent) && <span>{spent ? `Used on your API key in this project: ${spent}` : 'Nothing used on your API key in this project yet.'}</span>;
  if (ai.access === 'key') return <div className="usage">{key}</div>;
  const check = async () => { setBusy(true); await run('checkUsage', {}); setBusy(false); };
  return (
    <div className="usage">
      {ai.usage?.limits.map((l) => {
        const over = l.resetsAt !== null && Date.parse(l.resetsAt) <= Date.now();
        return (
          <span key={l.label} className={!over && l.usedPercent >= 90 ? 'full' : ''}>
            {l.label}: {over ? 'has reset' : `${l.usedPercent}% used`}
            <i aria-hidden="true"><i style={{ width: `${over ? 0 : Math.min(100, l.usedPercent)}%` }} /></i>
            {!over && l.resetsAt && <small>resets {when(l.resetsAt)}</small>}
          </span>
        );
      })}
      {!ai.usage && <span>Account limits show after your first run.</span>}
      {key}
      <button type="button" disabled={busy} onClick={() => void check()}
        title={`${ai.usage ? `Last checked ${when(ai.usage.checkedAt)}. ` : ''}${ai.usageIsFree ? 'Free.' : 'Sends one tiny message, which uses a little of your limit.'}`}>{busy ? 'Checking' : 'Check now'}</button>
    </div>
  );
}
