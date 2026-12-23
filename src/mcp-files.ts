#!/usr/bin/env node
/**
 * File tools for an AI that has no shell. Speaks MCP over stdin/stdout.
 * Every path is checked: inside the folder, not through a link, not private.
 */
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { blockedReason, foldPath } from './policy.js';
import { errorText, isInside } from './util.js';

const MAX_READ = 2 * 1024 * 1024;
const MAX_LIST = 2000;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

export class FileTools {
  readonly root: string;
  constructor(root: string) { this.root = realpathSync(root); }

  private locate(input: unknown, forWrite: boolean): { full: string; rel: string } {
    if (typeof input !== 'string' || !input || input.includes('\0')) throw new Error('Give a path inside the project.');
    const full = resolve(this.root, input);
    if (!isInside(this.root, full)) throw new Error('That path is outside the project.');
    const rel = relative(this.root, full).replace(/\\/g, '/');
    if (rel) {
      const reason = blockedReason(rel);
      const readableLog = !forWrite && foldPath(rel) === 'changes.md';
      if (reason && !readableLog) throw new Error(`Not allowed: ${reason}.`);
      if (forWrite && foldPath(rel).startsWith('.hivemind')) throw new Error('Not allowed: HiveMind writes the change records.');
      let at = this.root;
      for (const part of rel.split('/')) {
        at = join(at, part);
        let st;
        try { st = lstatSync(at); } catch { break; }
        if (st.isSymbolicLink()) throw new Error('Not allowed: links can lead outside the project.');
      }
      // Catches anything else that redirects, such as Windows junctions.
      let real = full;
      while (!existsSync(real)) real = dirname(real);
      if (!isInside(this.root, realpathSync(real))) throw new Error('That path is outside the project.');
    }
    return { full, rel };
  }

  private load(full: string): string {
    const fd = openSync(full, constants.O_RDONLY | NOFOLLOW);
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new Error('Not a file.');
      if (st.nlink > 1) throw new Error('Not allowed: this file is linked from somewhere else.');
      if (st.size > MAX_READ) throw new Error('File is too big to read.');
      const data = readFileSync(fd);
      if (data.subarray(0, 8000).includes(0)) throw new Error('Not a text file.');
      return data.toString('utf8');
    } finally { closeSync(fd); }
  }

  private store(full: string, text: string): void {
    if (existsSync(full)) {
      const st = lstatSync(full);
      if (!st.isFile()) throw new Error('Not a file.');
      if (st.nlink > 1) throw new Error('Not allowed: this file is linked from somewhere else.');
    }
    mkdirSync(dirname(full), { recursive: true });
    const fd = openSync(full, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | NOFOLLOW, 0o644);
    try { writeFileSync(fd, text); } finally { closeSync(fd); }
  }

  private *walk(from: string): Generator<string> {
    const stack = [from];
    while (stack.length) {
      const dir = stack.pop()!;
      const entries = readdirSync(join(this.root, dir), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        const rel = dir ? `${dir}/${e.name}` : e.name;
        if (rel === '.hivemind' || (blockedReason(rel) && rel !== 'CHANGES.md')) continue;
        if (e.isDirectory()) stack.push(rel);
        else if (e.isFile()) yield rel;
      }
    }
  }

  list_files(a: Record<string, unknown>): string {
    const { rel } = this.locate(a.path ?? '.', false);
    const out: string[] = [];
    for (const f of this.walk(rel)) { if (out.length >= MAX_LIST) { out.push('… more files not shown; list a subfolder'); break; } out.push(f); }
    return out.join('\n') || 'No files.';
  }

  read_file(a: Record<string, unknown>): string {
    const text = this.load(this.locate(a.path, false).full);
    const start = typeof a.start_line === 'number' ? Math.max(1, Math.floor(a.start_line)) : 1;
    const end = typeof a.end_line === 'number' ? Math.floor(a.end_line) : Infinity;
    return start === 1 && end === Infinity ? text : text.split('\n').slice(start - 1, end).join('\n');
  }

  search_files(a: Record<string, unknown>): string {
    if (typeof a.text !== 'string' || !a.text) throw new Error('Give the text to find.');
    const { rel } = this.locate(a.path ?? '.', false);
    const needle = a.text.toLowerCase();
    const out: string[] = [];
    for (const f of this.walk(rel)) {
      let text: string;
      try { text = this.load(join(this.root, f)); } catch { continue; }
      if (!text.toLowerCase().includes(needle)) continue;
      for (const [i, line] of text.split('\n').entries()) {
        if (!line.toLowerCase().includes(needle)) continue;
        out.push(`${f}:${i + 1}: ${line.trim().slice(0, 300)}`);
        if (out.length >= 300) return `${out.join('\n')}\n… more matches not shown`;
      }
    }
    return out.join('\n') || 'No matches.';
  }

  write_file(a: Record<string, unknown>): string {
    if (typeof a.content !== 'string') throw new Error('Give the content.');
    const { full, rel } = this.locate(a.path, true);
    if (!rel) throw new Error('Give a file path.');
    this.store(full, a.content);
    return `Wrote ${rel}`;
  }

  edit_file(a: Record<string, unknown>): string {
    if (typeof a.old_text !== 'string' || !a.old_text || typeof a.new_text !== 'string') throw new Error('Give old_text and new_text.');
    const { full, rel } = this.locate(a.path, true);
    const text = this.load(full);
    const count = text.split(a.old_text).length - 1;
    if (!count) throw new Error('old_text was not found. Read the file and copy it exactly.');
    if (count > 1 && a.replace_all !== true) throw new Error(`old_text appears ${count} times. Add more context, or set replace_all.`);
    this.store(full, text.split(a.old_text).join(a.new_text));
    return `Edited ${rel}`;
  }

  delete_file(a: Record<string, unknown>): string {
    const { full, rel } = this.locate(a.path, true);
    if (!rel || !lstatSync(full).isFile()) throw new Error('Not a file.');
    unlinkSync(full);
    return `Deleted ${rel}`;
  }
}

const path = { type: 'string', description: 'Path from the project folder, such as src/app.ts' };
const TOOLS = [
  { name: 'list_files', description: 'List project files, all levels.', readOnly: true, properties: { path: { type: 'string', description: 'Folder to list. Leave out for the whole project.' } }, required: [] },
  { name: 'read_file', description: 'Read a text file.', readOnly: true, properties: { path, start_line: { type: 'integer' }, end_line: { type: 'integer' } }, required: ['path'] },
  { name: 'search_files', description: 'Find plain text in files, ignoring case.', readOnly: true, properties: { text: { type: 'string' }, path: { type: 'string', description: 'Folder to search' } }, required: ['text'] },
  { name: 'write_file', description: 'Create a file or replace all of it.', readOnly: false, properties: { path, content: { type: 'string' } }, required: ['path', 'content'] },
  { name: 'edit_file', description: 'Replace exact text in a file.', readOnly: false, properties: { path, old_text: { type: 'string' }, new_text: { type: 'string' }, replace_all: { type: 'boolean' } }, required: ['path', 'old_text', 'new_text'] },
  { name: 'delete_file', description: 'Delete a file.', readOnly: false, properties: { path }, required: ['path'] },
] as const;

type ToolName = (typeof TOOLS)[number]['name'];
const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export function answer(tools: FileTools, m: { id?: unknown; method?: unknown; params?: Record<string, unknown> }): unknown {
  if (m.id === undefined || m.id === null) return null; // a notification
  const reply = (result: unknown): unknown => ({ jsonrpc: '2.0', id: m.id, result });
  switch (m.method) {
    case 'initialize': {
      const asked = String(m.params?.protocolVersion);
      return reply({ protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: 'hivemind_files', version: '1' } });
    }
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: TOOLS.map((t) => ({ name: t.name, description: t.description,
      inputSchema: { type: 'object', properties: t.properties, required: t.required, additionalProperties: false },
      annotations: { readOnlyHint: t.readOnly, destructiveHint: t.name === 'delete_file', openWorldHint: false } })) });
    case 'tools/call': {
      const name = TOOLS.find((t) => t.name === m.params?.name)?.name as ToolName | undefined;
      if (!name) return { jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Unknown tool' } };
      try {
        return reply({ content: [{ type: 'text', text: tools[name]((m.params?.arguments ?? {}) as Record<string, unknown>) }] });
      } catch (e) { return reply({ content: [{ type: 'text', text: errorText(e) }], isError: true }); }
    }
    default: return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Unknown method' } };
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const tools = new FileTools(process.argv[2] ?? '');
  createInterface({ input: process.stdin }).on('line', (line) => {
    let m: Parameters<typeof answer>[1];
    try { m = JSON.parse(line) as typeof m; } catch { return; }
    const out = m && typeof m === 'object' ? answer(tools, m) : null;
    if (out) process.stdout.write(JSON.stringify(out) + '\n');
  });
}
