import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AiId, AppState, ChangeRecord, ConflictFile, ConsoleEvent, UiCalls } from '../../src/shared/types.ts';
import { client, useClient } from './client.ts';
import { Cell, Diff, Rich, personColor, when } from './parts.tsx';

type Run = <K extends keyof UiCalls>(name: K, args: UiCalls[K]['args']) => Promise<UiCalls[K]['result'] | undefined>;

export function App() {
  const { state, events, link } = useClient();
  const [error, setError] = useState('');
  const [side, setSide] = useState<'changes' | 'instructions'>('changes');
  const run: Run = async (name, args) => {
    try { setError(''); return await client.call(name, args); } catch (e) { setError((e as Error).message); return undefined; }
  };
  useEffect(() => { if (state) document.title = `${state.aiRunning ? '● ' : ''}${state.project} | HiveMind`; }, [state?.project, state?.aiRunning]);

  if (link === 'denied') return <Notice title="This link has expired">Open the link that HiveMind printed in your terminal.</Notice>;
  if (!state) return <Notice title={link === 'closed' ? 'HiveMind is not running' : 'Opening your project'}>{link === 'closed' ? 'Start it in your terminal with "hivemind open".' : 'One moment.'}</Notice>;

  return (
    <div className="app">
      <Top state={state} run={run} />
      {link !== 'open' && <p className="strip bad" role="alert">HiveMind stopped on this PC. Start it again in your terminal.</p>}
      {error && <p className="strip bad" role="alert"><span>{error}</span><button onClick={() => setError('')}>Dismiss</button></p>}
      <main>
        <section className="work" aria-label="Shared console">
          {state.approval && <ApprovalPanel state={state} run={run} />}
          {state.conflict && <ConflictPanel state={state} files={state.conflict} run={run} />}
          {!state.approval && !state.conflict && state.whatsNew.length > 0 && <News items={state.whatsNew} run={run} />}
          <Console events={events} />
          <PromptBox state={state} run={run} />
        </section>
        <aside>
          <div className="tabs" role="tablist">
            <button role="tab" aria-selected={side === 'changes'} onClick={() => setSide('changes')}>Changes</button>
            <button role="tab" aria-selected={side === 'instructions'} onClick={() => setSide('instructions')}>Instructions</button>
          </div>
          {side === 'changes' ? <Changes state={state} run={run} /> : <Instructions state={state} run={run} />}
        </aside>
      </main>
    </div>
  );
}

function Notice({ title, children }: { title: string; children: string }) {
  return <div className="notice"><img src="/icon.svg" alt="" width="56" /><h1>{title}</h1><p>{children}</p></div>;
}

const SYNC_WORDS: Record<AppState['sync']['status'], string> = {
  idle: 'In sync', syncing: 'Syncing', offline: 'Repo offline', approval: 'Needs your yes', conflict: 'Conflict', blocked: 'Sync stopped', error: 'Sync problem',
};

function Top({ state, run }: { state: AppState; run: Run }) {
  const { sync, live, users } = state;
  const [copied, setCopied] = useState(false);
  const people = users.length ? users : [{ connId: 'me', name: state.me.name, userId: state.me.userId, ai: '', aiRunning: state.aiRunning, sync: sync.status }];
  const invite = `hivemind join ${live.address} --code ${live.joinCode} --repo <repo> --folder <new folder> --name <name>`;
  return (
    <header>
      <h1 title={state.folder}>{state.project}</h1>
      <ul className="people" aria-label="Online">
        {people.map((u) => (
          <li key={u.connId}>
            <Cell name={u.name} id={u.userId} busy={u.aiRunning} />
            <span><b>{u.name}{u.userId === state.me.userId ? ' (you)' : ''}</b><small>{u.aiRunning ? `${u.ai || 'AI'} is working` : u.sync !== 'idle' && u.sync !== 'syncing' ? SYNC_WORDS[u.sync] : u.ai || 'Online'}</small></span>
          </li>
        ))}
      </ul>
      <div className="status">
        <div className={`sync ${sync.status}`} role="status">
          <b>{SYNC_WORDS[sync.status]}</b>
          <small>{sync.unpushed ? `${sync.unpushed} to send` : live.mode === 'none' ? 'No live console' : live.connected ? 'Live' : 'Host offline'}</small>
        </div>
        {live.joinCode && <button onClick={() => void navigator.clipboard.writeText(invite).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1800); })}>{copied ? 'Invite copied' : 'Copy invite'}</button>}
        <button onClick={() => void run('sync', {})} disabled={sync.status === 'syncing' || state.aiRunning}>Sync now</button>
      </div>
      {sync.message && !['approval', 'conflict'].includes(sync.status) && <p className={`strip ${sync.status === 'offline' ? '' : 'bad'}`}>{sync.message}</p>}
      {live.mode !== 'none' && !live.connected && live.message && <p className="strip">{live.message}</p>}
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

function PromptBox({ state, run }: { state: AppState; run: Run }) {
  const [text, setText] = useState('');
  const ai = state.ais.find((a) => a.id === state.currentAi);
  const held = state.approval ? 'Review the instruction files above first.' : state.conflict ? 'Settle the conflict above first.' : '';
  const send = async () => {
    if (!text.trim() || state.aiRunning || held) return;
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
        <button type="button" disabled={state.aiRunning || !ai?.hasSession} onClick={() => void run('newChat', {})}>New chat</button>
        <span className="hint">Everyone in the project can read your prompts.</span>
        {state.aiRunning
          ? <button type="button" className="stop" disabled={state.aiStopping} onClick={() => void run('stop', {})}>{state.aiStopping ? 'Stopping' : 'Stop my AI'}</button>
          : <button className="go" disabled={!text.trim() || !!held}>Send</button>}
      </div>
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
      <p>Goals and rules that every AI reads first.</p>
      <textarea aria-label="INSTRUCTIONS.md" spellCheck value={text} disabled={!file} onChange={(e) => { setText(e.target.value); setSaved(false); }} />
      <div className="row">
        <button className="go" disabled={!dirty || state.aiRunning || !!state.conflict} onClick={() => void run('saveInstructions', { text, hash: file!.hash }).then((r) => { if (r) { setFile({ text, hash: r.hash }); setSaved(true); } })}>Save and share</button>
        <button disabled={!file} onClick={() => void load()}>Reload</button>
        {saved && !dirty && <span className="hint" role="status">Saved</span>}
      </div>
    </div>
  );
}
