import { useEffect, useRef, useState } from 'react';
import { webAddress, type Browse, type BrowserState } from '../../src/shared/types.ts';
import { client } from './client.ts';

/** Only the bar is ours. The website sits on top of the empty box, in a view of its own that the window draws. */
export function Browser({ now, shown }: { now: BrowserState; shown: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const [problem, setProblem] = useState('');
  const ask = (what: Browse) => { client.setupCall('browse', what).then(() => setProblem(''), (e: Error) => setProblem(e.message)); };
  const visible = shown && !!now.url && !now.problem;

  useEffect(() => {
    if (!visible) { ask({ place: null }); return; }
    const put = () => { const { x, y, width, height } = box.current!.getBoundingClientRect(); ask({ place: { x, y, width, height } }); };
    const watch = new ResizeObserver(put);
    watch.observe(box.current!);
    return () => watch.disconnect();
  }, [visible]);
  // The project closes, so its pages do too.
  useEffect(() => () => ask({ url: '', place: null }), []);
  useEffect(() => { if (shown && !now.url) field.current?.focus(); }, [shown]);

  return (
    <section className="tool" aria-label="Browser">
      <form className="bar" onSubmit={(e) => { e.preventDefault(); const text = (typed ?? now.url).trim(); if (text) { setTyped(null); ask({ url: webAddress(text) }); } }}>
        <button type="button" aria-label="Back" title="Back" disabled={!now.back} onClick={() => ask({ go: 'back' })}>←</button>
        <button type="button" aria-label="Forward" title="Forward" disabled={!now.forward} onClick={() => ask({ go: 'forward' })}>→</button>
        <button type="button" disabled={!now.url} onClick={() => ask(now.problem ? { url: now.url } : { go: now.loading ? 'stop' : 'reload' })}>{now.loading ? 'Stop' : 'Reload'}</button>
        <input ref={field} aria-label="Address or search" placeholder="Address, localhost:3000 or a search" spellCheck={false} autoCapitalize="off" autoComplete="off" value={typed ?? now.url} onChange={(e) => setTyped(e.target.value)} onFocus={(e) => e.target.select()} onBlur={() => setTyped(null)} />
        <button className="go">Go</button>
      </form>
      {problem && <p className="strip bad" role="alert">{problem}</p>}
      <div ref={box} className="web">
        {now.problem ? <div className="empty" role="alert"><h2>This page did not open</h2><p>{now.problem}</p></div>
          : !now.url && <div className="empty"><h2>{now.loading ? 'Opening' : 'Open a page'}</h2><p>Type an address, or the one your own site runs on, such as localhost:3000. Websites can't see your project or your AI.</p></div>}
      </div>
    </section>
  );
}
