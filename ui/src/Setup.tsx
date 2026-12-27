import { useState, type ReactNode } from 'react';
import type { SetupCalls, SetupPlan, SetupState } from '../../src/shared/types.ts';
import { client } from './client.ts';

type Mode = SetupPlan['mode'];
const MODES: Record<Mode, { label: string; about: string }> = {
  solo: { label: 'Just me', about: 'Everything stays on this PC. You can share the project later.' },
  share: { label: 'New group', about: 'HiveMind makes a key for this project. Everyone with the key gets every change, on any network.' },
  join: { label: 'I have a key', about: 'Paste a key from a friend, or from your other PC. Then choose an empty folder.' },
};

export function Setup({ setup, stopped }: { setup: SetupState; stopped: boolean }) {
  const [mode, setMode] = useState<Mode>('solo');
  const [name, setName] = useState(setup.name);
  const [via, setVia] = useState<'shared' | 'server' | 'repo'>('shared');
  const [server, setServer] = useState(setup.server ?? '');
  const [adminCode, setAdminCode] = useState('');
  const [repo, setRepo] = useState('');
  const [invite, setInvite] = useState('');
  const [bind, setBind] = useState('');
  const [path, setPath] = useState('');
  const [error, setError] = useState('');
  const [quitting, setQuitting] = useState(false);
  const plan: SetupPlan = { mode, name, via: via === 'repo' ? 'repo' : 'server', server: via === 'server' ? server : '', adminCode, repo, invite, bind: bind || setup.addresses[0]?.ip };
  const run = async <K extends keyof SetupCalls>(call: K, args: SetupCalls[K]['args']) => {
    try { setError(''); await client.setupCall(call, args); } catch (e) { setError((e as Error).message); }
  };
  const busy = setup.busy !== null;
  const off = busy || stopped || setup.gitMissing || setup.ask !== null;
  const unfinished = mode === 'share' && via === 'server' && !server.trim();
  const picking = busy && setup.busy!.startsWith('Choose');

  if (stopped && quitting) return <div className="notice"><img src="/icon.svg" alt="" width="56" /><h1>HiveMind is closed</h1><p>You can close this window.</p></div>;

  return (
    <div className="setup">
      <header><img src="/icon.svg" alt="" width="34" /><b>{setup.queen?.on ? 'HiveMind Queen Bee' : 'HiveMind'}</b><button onClick={() => { setQuitting(true); void run('quit', {}); }}>Quit HiveMind</button></header>
      <main>
        <section className="ways">
          <h1>Choose a folder and start building</h1>
          <p className="lead">HiveMind sets up the history, the instructions and the sharing for you. Your files stay where they are.</p>

          {stopped && <p className="strip bad" role="alert">HiveMind stopped on this PC. Start it again.</p>}
          {setup.gitMissing && <p className="strip bad" role="alert"><span>Git is missing on this PC. Install it from <a href="https://git-scm.com" target="_blank" rel="noreferrer">git-scm.com</a>, then start HiveMind again.</span></p>}
          {(error || setup.problem) && <p className="strip bad" role="alert">{error || setup.problem}</p>}

          {(setup.update?.status === 'new' || setup.update?.status === 'setup') && !setup.ask && <p className="strip" role="status">
            <span>HiveMind {setup.update.found} is here. You have {setup.update.version}.{setup.update.status === 'setup' && <> This one needs the new setup file from <a href="https://github.com/firstofakind935-dev/HiveMind/actions" target="_blank" rel="noreferrer">GitHub</a>.</>}</span>
            {setup.update.status === 'new' && <button className="go" disabled={busy || stopped} onClick={() => void run('installUpdate', {})}>Update now</button>}
          </p>}

          {setup.ask ? (
            <div className="check" role="alertdialog" aria-label="Check before you go on">
              <h2>Check this first</h2>
              <code>{setup.ask.folder}</code>
              {setup.ask.lines.map((l) => <p key={l}>{l}</p>)}
              <div className="row"><button className="go" autoFocus onClick={() => void run('answer', { yes: false })}>Choose another folder</button><button onClick={() => void run('answer', { yes: true })}>Use this folder anyway</button></div>
            </div>
          ) : (
            <fieldset disabled={off}>
              <legend className="away">How do you want to work?</legend>
              <div className="modes">
                {(Object.keys(MODES) as Mode[]).map((m) => <label key={m} className={m === mode ? 'on' : ''}><input type="radio" name="mode" checked={m === mode} onChange={() => { setMode(m); setError(''); }} />{MODES[m].label}</label>)}
              </div>
              <p className="about">{MODES[mode].about}</p>
              <label className="field">Your name<input value={name} maxLength={40} autoComplete="off" onChange={(e) => setName(e.target.value)} /></label>
              {mode === 'share' && <details className="other"><summary>Use another way to share</summary>
                <fieldset className="via"><legend className="away">What carries the changes?</legend>
                  <label className="tick"><input type="radio" name="via" checked={via === 'shared'} onChange={() => setVia('shared')} /> The HiveMind server</label>
                  <label className="tick"><input type="radio" name="via" checked={via === 'server'} onChange={() => setVia('server')} /> A private server</label>
                  <label className="tick"><input type="radio" name="via" checked={via === 'repo'} onChange={() => setVia('repo')} /> A GitHub repo</label>
                </fieldset>
              </details>}
              {mode === 'share' && via === 'server' && <>
                <label className="field">Address of the private server<input value={server} spellCheck={false} autoComplete="off" placeholder="https://something.up.railway.app" onChange={(e) => setServer(e.target.value)} />
                  <small><a href="https://github.com/firstofakind935-dev/HiveMind/blob/main/server/README.md" target="_blank" rel="noreferrer">How to run your own</a></small></label>
                {setup.server && server.trim() === setup.server
                  ? <p className="hint">Your admin code is saved on this PC.</p>
                  : <label className="field">Admin code<input type="password" value={adminCode} autoComplete="off" spellCheck={false} onChange={(e) => setAdminCode(e.target.value)} /><small>Only if the server has one.</small></label>}
              </>}
              {mode === 'share' && via === 'repo' && <>
                <label className="field">Address of the repo<input value={repo} spellCheck={false} autoComplete="off" placeholder="https://github.com/you/project.git" onChange={(e) => setRepo(e.target.value)} />
                  <small>Make it on <a href="https://github.com/new" target="_blank" rel="noreferrer">github.com/new</a>: private, and with no files in it.</small></label>
                {setup.addresses.length > 1 && <label className="field">Friends reach this PC through<select value={plan.bind} onChange={(e) => setBind(e.target.value)}>
                  {setup.addresses.map((a) => <option key={a.ip} value={a.ip}>{a.tailscale ? 'Tailscale' : 'This network'} ({a.ip})</option>)}</select></label>}
              </>}
              {mode === 'join' && <label className="field">Key<textarea rows={3} value={invite} spellCheck={false} placeholder="hive-key:…" onChange={(e) => setInvite(e.target.value)} /></label>}
              <details>
                <summary>Type the folder's path instead</summary>
                <form className="row" onSubmit={(e) => { e.preventDefault(); void run('typeFolder', { ...plan, path }); }}>
                  <input aria-label="Folder path" value={path} spellCheck={false} placeholder="C:\Projects\shop" onChange={(e) => setPath(e.target.value)} /><button disabled={!path.trim() || unfinished}>Use this path</button>
                </form>
              </details>
            </fieldset>
          )}
        </section>

        <section className="hive" aria-label="Projects">
          <Comb setup={setup} off={off || unfinished} busy={busy} choose={() => void run('chooseFolder', plan)} run={run} />
          <p className="step" role="status">{setup.busy ?? ''}{picking && <button onClick={() => void run('cancelChoose', {})}>Cancel</button>}</p>
        </section>
      </main>
      {setup.update && <footer><span>Version {setup.update.version}</span>
        <button disabled={busy || stopped || setup.gitMissing || setup.update.status === 'checking'} onClick={() => void run('checkUpdate', {})}>{setup.update.status === 'checking' ? 'Checking' : 'Check for updates'}</button>
        <span role="status">{setup.update.problem || (setup.update.status === 'latest' ? 'You have the newest version.' : '')}</span>
        {setup.queen?.ready && <button className="edition" disabled={busy || stopped || setup.ask !== null} title={setup.queen.on ? 'Your projects, keys and groups stay.' : 'The same HiveMind, smaller and faster. You can go back any time. Your projects, keys and groups stay.'}
          onClick={() => void run('switchEdition', {})}>{setup.queen.on ? 'Back to regular HiveMind' : 'Upgrade to Queen Bee'}</button>}</footer>}
    </div>
  );
}

type Run = <K extends keyof SetupCalls>(call: K, args: SetupCalls[K]['args']) => Promise<void>;

/** Rows of three and two, like a real comb. Empty cells show there is room for more. */
function Comb({ setup, off, busy, choose, run }: { setup: SetupState; off: boolean; busy: boolean; choose: () => void; run: Run }) {
  const cells = [
    <button key="choose" className={`hex pick ${busy ? 'busy' : ''}`} disabled={off} onClick={choose}><span>{busy ? 'Working' : 'Choose folder'}</span></button>,
    ...setup.projects.map((p) => (
      <button key={p.folder} className={`hex ${p.missing ? 'gone' : ''}`} disabled={off} title={p.folder} onClick={() => void run(p.missing ? 'forget' : 'openProject', { folder: p.folder })}>
        <span>{p.name}<small>{p.missing ? 'Folder is gone. Remove' : 'Open'}</small></span>
      </button>
    )),
  ];
  const rows: ReactNode[][] = [];
  const total = Math.max(cells.length, 5);
  for (let i = 0; i < total;) {
    const size = rows.length % 2 ? 3 : 2;
    rows.push(Array.from({ length: size }, (_, k) => cells[i + k] ?? <i key={`empty${k}`} className="hex empty" aria-hidden="true" />));
    i += size;
  }
  return <div className="comb">{rows.map((r, i) => <div key={i}>{r}</div>)}</div>;
}
