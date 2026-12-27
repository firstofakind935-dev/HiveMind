import { useEffect, useRef, useState } from 'react';
import { Terminal as Screen } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { client } from './client.ts';

const MAC = /mac/i.test(navigator.platform);

export default function Terminal({ shown }: { shown: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const screen = useRef<Screen | null>(null);
  const [on, setOn] = useState(true);
  const [problem, setProblem] = useState('');
  const [turn, setTurn] = useState(0);

  useEffect(() => {
    const t = new Screen({ fontFamily: getComputedStyle(box.current!).fontFamily, fontSize: 13, cursorBlink: true, scrollback: 5000, theme: { background: '#1c1628', foreground: '#efeaf9', cursor: '#f0ab1f', selectionBackground: '#6b5a92' } });
    const fit = new FitAddon();
    t.loadAddon(fit);
    t.open(box.current!);
    fit.fit();
    screen.current = t;
    const show = (text: string) => new Promise<void>((done) => t.write(text, done));
    const lost = (e: Error) => { if (!over) setProblem(e.message); };
    let over = false, live = false, from = 0, reading = false, more = false;
    // Asks for new text only after the last one is on the screen, so a flood can't pile up.
    const read = async () => {
      if (!live || over) return;
      if (reading) { more = true; return; }
      reading = true;
      try {
        do {
          more = false;
          const got = await client.call('readTerminal', { from });
          if (over) return;
          from = got.end; setOn(got.on);
          if (got.text) await show(got.text);
        } while (more);
      } catch { /* the top of the page says when HiveMind stopped */ } finally { reading = false; }
    };
    client.terminal = () => void read();
    // Text from before can ask the screen questions that were answered long ago. Answering again would type into the shell.
    t.onData((text) => { if (live) client.call('typeTerminal', { text }).catch(lost); });
    t.onResize(({ cols, rows }) => { if (live) client.call('sizeTerminal', { cols, rows }).catch(lost); });
    // Ctrl+C copies when text is marked, as in other Windows terminals. Ctrl+V pastes.
    t.attachCustomKeyEventHandler((e) => {
      if (MAC || !e.ctrlKey || e.altKey || e.type !== 'keydown') return true;
      if (e.code === 'KeyV') return false;
      if (e.code !== 'KeyC' || !t.hasSelection()) return true;
      void navigator.clipboard.writeText(t.getSelection());
      t.clearSelection(); e.preventDefault();
      return false;
    });
    const watch = new ResizeObserver(() => { if (box.current?.offsetWidth) fit.fit(); });
    watch.observe(box.current!);
    setProblem(''); setOn(true);
    client.call('openTerminal', { cols: t.cols, rows: t.rows }).then(async ({ old, end }) => {
      from = end;
      if (old) await show(old);
      if (over) return;
      live = true;
      // The window may have changed its size meanwhile.
      client.call('sizeTerminal', { cols: t.cols, rows: t.rows }).catch(lost);
      void read();
      t.focus();
    }).catch(lost);
    return () => { over = true; client.terminal = () => undefined; watch.disconnect(); t.dispose(); };
  }, [turn]);
  useEffect(() => { if (shown) screen.current?.focus(); }, [shown]);

  return (
    <section className="tool terminal" aria-label="Terminal">
      {(problem || !on) && <p className="strip" role="alert"><span>{problem ? `The terminal did not start: ${problem}` : 'The terminal has ended.'}</span><button onClick={() => setTurn(turn + 1)}>Start again</button></p>}
      <div ref={box} className="shell" />
    </section>
  );
}
