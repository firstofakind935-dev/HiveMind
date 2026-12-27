import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import type { AppState, UiCalls } from '../../src/shared/types.ts';
import { client } from './client.ts';

// Big, so they only load when somebody needs them.
const Editor = lazy(() => import('./Editor.tsx'));
const Model = lazy(() => import('./Model.tsx'));

export type Listed = UiCalls['listFiles']['result']['files'][number];
type Run = <K extends keyof UiCalls>(name: K, args: UiCalls[K]['args']) => Promise<UiCalls[K]['result'] | undefined>;
/** `at` is the address the files are served from. It changes when HiveMind restarts. */
interface List { at: string; files: Listed[]; more: boolean }
interface Draft { text: string; hash: string }
interface Opened extends Draft { path: string; windows: boolean; problem: string }

const MODEL = /\.(gltf|glb|obj|stl)$/i;
const PICTURE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;
const PAGE = /\.html?$/i;
const MAX_TEXT = 2 * 1024 * 1024;

export function Files({ state, run, shown }: { state: AppState; run: Run; shown: boolean }) {
  const [list, setList] = useState<List | null>(null);
  const [path, setPath] = useState('');
  const [code, setCode] = useState(true);
  const [find, setFind] = useState('');
  const [opened, setOpened] = useState<Opened | null>(null);
  const [again, setAgain] = useState(0);
  const [drafts, setDrafts] = useDrafts(state.folder);

  // Also notices files from other programs, such as an export from Blender.
  useEffect(() => {
    if (!shown) return;
    let timer = 0, over = false, before = '';
    const look = async () => {
      if (!document.hidden) try {
        const next = { at: client.view, ...await client.call('listFiles', {}) };
        const text = JSON.stringify(next);
        if (!over && text !== before) { before = text; setList(next); }
      } catch { /* the top of the page says when HiveMind stopped */ }
      if (!over) timer = window.setTimeout(look, 3000);
    };
    void look();
    return () => { over = true; clearTimeout(timer); };
  }, [shown]);

  const file = list?.files.find((f) => f.path === path);
  const viewable = MODEL.test(path) || PICTURE.test(path) || PAGE.test(path);
  const url = list && path ? list.at + path.split('/').map(encodeURIComponent).join('/') : '';
  useEffect(() => {
    if (!file || !code) return;
    let over = false;
    void read(url, path).then((o) => { if (!over) setOpened(o); });
    return () => { over = true; };
  }, [url, code, file?.stamp]);

  const open = (p: string) => { setPath(p); setCode(!(MODEL.test(p) || PICTURE.test(p))); };
  const now = opened?.path === path ? opened : null;
  const draft = drafts[path];
  const newer = !!draft && !!now && !now.problem && draft.hash !== now.hash;
  const keep = (p: string, d: Draft | null) => setDrafts((all) => { const { [p]: _, ...rest } = all; return d ? { ...rest, [p]: d } : rest; });
  const locked = state.aiRunning || !!state.conflict;
  const save = async () => {
    if (!draft || !now || newer || locked) return;
    const r = await run('saveFile', { path, text: now.windows ? draft.text.replaceAll('\n', '\r\n') : draft.text, hash: draft.hash });
    if (!r) return;
    setOpened((o) => (o?.path === path ? { ...o, text: draft.text, hash: r.hash } : o));
    // Typing may have gone on while it saved.
    setDrafts((all) => { const { [path]: d, ...rest } = all; return d && d.text !== draft.text ? { ...rest, [path]: { text: d.text, hash: r.hash } } : rest; });
  };

  return (
    <div className="files" onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void save(); } }}>
      <nav aria-label="Project files">
        <input type="search" aria-label="Find a file" placeholder="Find a file" value={find} onChange={(e) => setFind(e.target.value)} />
        <div className="scroll">
          {!list ? <p className="hint">Loading the files.</p> : <Tree files={list.files} find={find} path={path} drafts={drafts} open={open} />}
          {list?.more && <p className="hint">Only the first 5000 files are shown.</p>}
        </div>
      </nav>
      <section aria-label={path || 'File'}>
        {!path ? <div className="empty"><h2>Pick a file</h2><p>Read and change code, turn 3D models, look at pictures, and run web pages.</p></div> : <>
          <div className="row head">
            <b>{path}</b>
            {viewable && <><button aria-pressed={!code} onClick={() => setCode(false)}>View</button>
              {!/\.glb$/i.test(path) && <button aria-pressed={code} onClick={() => setCode(true)}>Code</button>}</>}
            {PAGE.test(path) && !code && <button onClick={() => setAgain(again + 1)}>Reload</button>}
            {code && <button className="go" disabled={!draft || !now || newer || locked} title={locked ? 'Wait until your AI is done and conflicts are settled' : 'Ctrl+S'} onClick={() => void save()}>Save and share</button>}
          </div>
          {list && !file && <p className="strip bad" role="alert">{path} is gone.{draft ? ' Your unsaved text is still below.' : ''}</p>}
          {newer && <p className="strip bad" role="alert"><span>{path} changed while you were editing. Copy what you need, then load the new version.</span><button onClick={() => keep(path, null)}>Throw away my text</button></p>}
          <Suspense fallback={<p className="hint">One moment.</p>}>
            {code ? now?.problem ? <p className="hint">{now.problem}</p> : (now || draft) && <Editor key={path} path={path} value={draft?.text ?? now!.text}
              onChange={(text) => { if (text === now?.text) keep(path, null); else keep(path, { text, hash: draft?.hash ?? now!.hash }); }} />
              : !file ? null
              : MODEL.test(path) ? <Model key={list!.at + path} base={list!.at} path={path} files={list!.files} />
              : PICTURE.test(path) ? <div className="picture"><img src={`${url}?${file.stamp}`} alt={path} /></div>
              : <><iframe key={again} title={path} sandbox="allow-scripts allow-pointer-lock" src={`http://localhost:${location.port}${url}`} /><p className="hint">Runs in a locked box, without internet.</p></>}
          </Suspense>
        </>}
      </section>
    </div>
  );
}

async function read(url: string, path: string): Promise<Opened> {
  const no = (problem: string): Opened => ({ path, text: '', hash: '', windows: false, problem });
  try {
    const r = await fetch(url);
    if (!r.ok) { void r.body?.cancel(); return no('This file cannot be opened. It may be bigger than 50 MB.'); }
    const data = new Uint8Array(await r.arrayBuffer());
    if (data.length > MAX_TEXT) return no('This file is too big for the editor. It can be 2 MB at most.');
    if (data.subarray(0, 8000).includes(0)) return no('This is not a text file.');
    // Strict, because a guess would be saved over the real letters.
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    return { path, text: text.replace(/\r\n?/g, '\n'), hash: r.headers.get('etag')!.replaceAll('"', ''), windows: text.includes('\r\n'), problem: '' };
  } catch (e) { return no(e instanceof TypeError && /decod|encod/i.test(e.message) ? 'This file does not use UTF-8 letters, so editing could break it.' : 'This file cannot be opened right now.'); }
}

/** Unsaved text, kept when the project or the app closes. */
function useDrafts(folder: string) {
  const key = `hivemind-drafts:${folder}`;
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() => { try { return JSON.parse(localStorage.getItem(key) ?? '{}'); } catch { return {}; } });
  const last = useRef(drafts);
  last.current = drafts;
  const put = () => { try { if (Object.keys(last.current).length) localStorage.setItem(key, JSON.stringify(last.current)); else localStorage.removeItem(key); } catch { /* shortcut: about 5 MB of unsaved text fits, use IndexedDB if that is ever too little */ } };
  useEffect(() => { const t = setTimeout(put, 400); return () => clearTimeout(t); }, [drafts]);
  useEffect(() => { addEventListener('pagehide', put); return () => { removeEventListener('pagehide', put); put(); }; }, []);
  return [drafts, setDrafts] as const;
}

interface Folder { folders: Map<string, Folder>; files: Listed[] }
interface Pick { path: string; drafts: Record<string, Draft>; open: (path: string) => void }

function Tree({ files, find, ...pick }: { files: Listed[]; find: string } & Pick) {
  const root = useMemo(() => {
    const top: Folder = { folders: new Map(), files: [] };
    for (const f of files) {
      let at = top;
      for (const part of f.path.split('/').slice(0, -1)) { let next = at.folders.get(part); if (!next) at.folders.set(part, next = { folders: new Map(), files: [] }); at = next; }
      at.files.push(f);
    }
    return top;
  }, [files]);
  const want = find.trim().toLowerCase();
  if (want) {
    const hits = files.filter((f) => f.path.toLowerCase().includes(want));
    return hits.length ? <ul>{hits.slice(0, 200).map((f) => <Leaf key={f.path} file={f} name={f.path} {...pick} />)}</ul> : <p className="hint">No file with that name.</p>;
  }
  return files.length ? <Branch folder={root} {...pick} /> : <p className="hint">No files yet.</p>;
}

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

function Branch({ folder, ...pick }: { folder: Folder } & Pick) {
  return (
    <ul>
      {[...folder.folders].sort(([a], [b]) => byName(a, b)).map(([name, f]) => <Closed key={name} name={name} folder={f} {...pick} />)}
      {[...folder.files].sort((a, b) => byName(a.path, b.path)).map((f) => <Leaf key={f.path} file={f} name={f.path.split('/').at(-1)!} {...pick} />)}
    </ul>
  );
}

function Closed({ name, folder, ...pick }: { name: string; folder: Folder } & Pick) {
  const [open, setOpen] = useState(false);
  return <li><button className="folder" aria-expanded={open} onClick={() => setOpen(!open)}>{name}</button>{open && <Branch folder={folder} {...pick} />}</li>;
}

function Leaf({ file, name, path, drafts, open }: { file: Listed; name: string } & Pick) {
  return <li><button aria-current={file.path === path} title={file.path} onClick={() => open(file.path)}>{name}{drafts[file.path] && <i> unsaved</i>}</button></li>;
}
