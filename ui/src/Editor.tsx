import { useEffect, useRef } from 'react';
import { EditorView, basicSetup } from 'codemirror';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { cpp } from '@codemirror/lang-cpp';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { xml } from '@codemirror/lang-xml';
import { tags as t } from '@lezer/highlight';

const script = () => javascript({ jsx: true, typescript: true });
const LANGUAGES = [
  [/\.[cm]?[jt]sx?$/i, script], [/\.(json|gltf)$/i, json], [/\.html?$/i, html], [/\.css$/i, css], [/\.(xml|svg)$/i, xml],
  [/\.py$/i, python], [/\.(c|cc|cpp|h|hpp)$/i, cpp], [/\.md$/i, markdown],
] as const;

const COLORS = HighlightStyle.define([
  { tag: [t.keyword, t.tagName, t.heading], color: 'var(--p2)' }, { tag: [t.string, t.attributeValue], color: 'var(--p3)' },
  { tag: [t.number, t.bool, t.null], color: 'var(--p0)' }, { tag: [t.propertyName, t.attributeName], color: 'var(--p5)' },
  { tag: [t.typeName, t.className], color: 'var(--p7)' }, { tag: t.comment, color: 'var(--soft)', fontStyle: 'italic' },
]);
const LOOK = EditorView.theme({
  '&': { height: '100%', fontSize: '13px' }, '&.cm-focused': { outline: 'none' }, '.cm-scroller': { fontFamily: 'var(--mono)' },
  '.cm-content': { caretColor: 'var(--ink)' }, '.cm-cursor': { borderLeftColor: 'var(--ink)' },
  '.cm-gutters': { background: 'var(--sheet)', color: 'var(--soft)', borderRight: '1px solid var(--edge)' },
  '.cm-activeLine, .cm-activeLineGutter': { background: 'color-mix(in srgb, var(--edge) 28%, transparent)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': { background: 'color-mix(in srgb, var(--honey) 40%, transparent)' },
  '.cm-panels, .cm-tooltip': { background: 'var(--well)', color: 'var(--ink)', borderColor: 'var(--edge)' },
  '.cm-textfield, .cm-button': { background: 'var(--sheet)', border: '1px solid var(--edge)', borderRadius: '6px' },
});

export default function Editor({ path, value, onChange }: { path: string; value: string; onChange: (text: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const changed = useRef(onChange);
  changed.current = onChange;
  useEffect(() => {
    const v = new EditorView({ doc: value, parent: box.current!, extensions: [
      basicSetup, LOOK, syntaxHighlighting(COLORS), LANGUAGES.find(([end]) => end.test(path))?.[1]() ?? [],
      EditorView.contentAttributes.of({ 'aria-label': path }),
      EditorView.updateListener.of((u) => { if (u.docChanged) changed.current(u.state.doc.toString()); }),
    ] });
    view.current = v;
    return () => v.destroy();
  }, [path]);
  // A new version from a teammate or an AI.
  useEffect(() => {
    const v = view.current!;
    if (v.state.doc.toString() !== value) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: value } });
  }, [value]);
  return <div className="editor" ref={box} />;
}
