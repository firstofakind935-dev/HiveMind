import type { CSSProperties, ReactNode } from 'react';

const COLORS = 8;
/** The same person gets the same color on every computer. */
export function personColor(key: string): CSSProperties {
  let h = 0;
  for (const c of key) h = (h * 31 + c.codePointAt(0)!) >>> 0;
  return { '--who': `var(--p${h % COLORS})` } as CSSProperties;
}

export function Cell({ name, id, busy }: { name: string; id: string; busy?: boolean }) {
  return <span className={`cell${busy ? ' busy' : ''}`} style={personColor(id || name)} aria-hidden="true">{[...name][0]?.toUpperCase()}</span>;
}

export function when(time: string): string {
  const d = new Date(time);
  const clock = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? clock : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${clock}`;
}

export function Diff({ text }: { text: string }) {
  const rows: ReactNode[] = [];
  let head = false;
  for (const [i, line] of text.split('\n').entries()) {
    if (line.startsWith('diff --git')) { head = true; rows.push(<div key={i} className="d-file">{line.replace(/^diff --git a\/.* b\//, '')}</div>); continue; }
    if (line.startsWith('@@')) { head = false; rows.push(<div key={i} className="d-gap">{line.replace(/^@@.*?@@ ?/, '') || '…'}</div>); continue; }
    if (head && !line.startsWith('Binary')) continue;
    const kind = line.startsWith('+') ? 'd-add' : line.startsWith('-') ? 'd-del' : 'd-same';
    rows.push(<div key={i} className={kind}>{line || ' '}</div>);
  }
  return <pre className="diff" tabIndex={0}>{rows}</pre>;
}

/** Bold and code only. Everything stays text, never HTML. */
export function Rich({ text }: { text: string }) {
  return <>{text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/).map((s, i) => (i % 2 === 0 ? s : s.startsWith('`') ? <code key={i}>{s.slice(1, -1)}</code> : <b key={i}>{s.slice(2, -2)}</b>))}</>;
}
