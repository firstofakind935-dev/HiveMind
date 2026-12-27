#!/usr/bin/env node
/**
 * File tools for an AI that has no shell. Speaks MCP over stdin/stdout.
 * Every path is checked: inside the folder, not through a link, not private.
 */
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from './mcp.js';
import { blockedReason, foldPath, MAX_FILE_BYTES } from './policy.js';
import { askApp } from './team.js';
import { sha256 } from './lock.js';
import { isInside } from './util.js';
const MAX_READ = 2 * 1024 * 1024;
const MAX_LIST = 2000;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
export class FileTools {
    root;
    constructor(root) { this.root = realpathSync(root); }
    locate(input, forWrite) {
        if (typeof input !== 'string' || !input || input.includes('\0'))
            throw new Error('Give a path inside the project.');
        const full = resolve(this.root, input);
        if (!isInside(this.root, full))
            throw new Error('That path is outside the project.');
        const rel = relative(this.root, full).replace(/\\/g, '/');
        if (rel) {
            const reason = blockedReason(rel);
            const readableLog = !forWrite && foldPath(rel) === 'changes.md';
            if (reason && !readableLog)
                throw new Error(`Not allowed: ${reason}.`);
            if (forWrite && foldPath(rel).startsWith('.hivemind'))
                throw new Error('Not allowed: HiveMind writes the change records.');
            let at = this.root;
            for (const part of rel.split('/')) {
                at = join(at, part);
                let st;
                try {
                    st = lstatSync(at);
                }
                catch {
                    break;
                }
                if (st.isSymbolicLink())
                    throw new Error('Not allowed: links can lead outside the project.');
            }
            // Catches anything else that redirects, such as Windows junctions.
            let real = full;
            while (!existsSync(real))
                real = dirname(real);
            if (!isInside(this.root, realpathSync(real)))
                throw new Error('That path is outside the project.');
        }
        return { full, rel };
    }
    raw(full, max) {
        const fd = openSync(full, constants.O_RDONLY | NOFOLLOW);
        try {
            const st = fstatSync(fd);
            if (!st.isFile())
                throw new Error('Not a file.');
            if (st.nlink > 1)
                throw new Error('Not allowed: this file is linked from somewhere else.');
            if (st.size > max)
                throw new Error('File is too big to read.');
            return readFileSync(fd);
        }
        finally {
            closeSync(fd);
        }
    }
    load(full) {
        const data = this.raw(full, MAX_READ);
        if (data.subarray(0, 8000).includes(0))
            throw new Error('Not a text file.');
        return data.toString('utf8');
    }
    /** For the viewer on this PC. */
    bytes(path) { return this.raw(this.locate(path, false).full, MAX_FILE_BYTES); }
    /** For the editor in the app. Never writes over a file that is not the one that was opened. */
    replace(path, text, hash) {
        if (Buffer.byteLength(text) > MAX_READ)
            throw new Error('That file is too big for the editor. It can be 2 MB at most.');
        const { full, rel } = this.locate(path, true);
        let now = '';
        try {
            now = sha256(this.raw(full, MAX_READ));
        }
        catch (e) {
            if (e.code !== 'ENOENT')
                throw e;
        }
        if (!now || now !== hash)
            throw new Error(`${rel} changed since you opened it. Nothing was saved. Copy your text, load the new version, and try again.`);
        this.store(full, text);
        return sha256(text);
    }
    store(full, text) {
        if (existsSync(full)) {
            const st = lstatSync(full);
            if (!st.isFile())
                throw new Error('Not a file.');
            if (st.nlink > 1)
                throw new Error('Not allowed: this file is linked from somewhere else.');
        }
        mkdirSync(dirname(full), { recursive: true });
        const fd = openSync(full, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | NOFOLLOW, 0o644);
        try {
            writeFileSync(fd, text);
        }
        finally {
            closeSync(fd);
        }
    }
    /** For files the user adds in the app. Never replaces a file: a taken name gets a number. */
    addNew(name, data) {
        const dot = name.lastIndexOf('.') > 0 ? name.lastIndexOf('.') : name.length;
        for (let n = 1;; n++) {
            const { full, rel } = this.locate(`files/${n === 1 ? name : `${name.slice(0, dot)} (${n})${name.slice(dot)}`}`, true);
            mkdirSync(dirname(full), { recursive: true });
            try {
                writeFileSync(full, data, { flag: 'wx' });
                return rel;
            }
            catch (e) {
                if (e.code !== 'EEXIST')
                    throw e;
            }
        }
    }
    *walk(from) {
        const stack = [from];
        while (stack.length) {
            const dir = stack.pop();
            const entries = readdirSync(join(this.root, dir), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
            for (const e of entries) {
                const rel = dir ? `${dir}/${e.name}` : e.name;
                if (rel === '.hivemind' || (blockedReason(rel) && rel !== 'CHANGES.md'))
                    continue;
                if (e.isDirectory())
                    stack.push(rel);
                else if (e.isFile())
                    yield rel;
            }
        }
    }
    list_files(a) {
        const { rel } = this.locate(a.path ?? '.', false);
        const out = [];
        for (const f of this.walk(rel)) {
            if (out.length >= MAX_LIST) {
                out.push('… more files not shown; list a subfolder');
                break;
            }
            out.push(f);
        }
        return out.join('\n') || 'No files.';
    }
    read_file(a) {
        const text = this.load(this.locate(a.path, false).full);
        const start = typeof a.start_line === 'number' ? Math.max(1, Math.floor(a.start_line)) : 1;
        const end = typeof a.end_line === 'number' ? Math.floor(a.end_line) : Infinity;
        return start === 1 && end === Infinity ? text : text.split('\n').slice(start - 1, end).join('\n');
    }
    search_files(a) {
        if (typeof a.text !== 'string' || !a.text)
            throw new Error('Give the text to find.');
        const { rel } = this.locate(a.path ?? '.', false);
        const needle = a.text.toLowerCase();
        const out = [];
        for (const f of this.walk(rel)) {
            let text;
            try {
                text = this.load(join(this.root, f));
            }
            catch {
                continue;
            }
            if (!text.toLowerCase().includes(needle))
                continue;
            for (const [i, line] of text.split('\n').entries()) {
                if (!line.toLowerCase().includes(needle))
                    continue;
                out.push(`${f}:${i + 1}: ${line.trim().slice(0, 300)}`);
                if (out.length >= 300)
                    return `${out.join('\n')}\n… more matches not shown`;
            }
        }
        return out.join('\n') || 'No matches.';
    }
    write_file(a) {
        if (typeof a.content !== 'string')
            throw new Error('Give the content.');
        const { full, rel } = this.locate(a.path, true);
        if (!rel)
            throw new Error('Give a file path.');
        this.store(full, a.content);
        return `Wrote ${rel}`;
    }
    edit_file(a) {
        if (typeof a.old_text !== 'string' || !a.old_text || typeof a.new_text !== 'string')
            throw new Error('Give old_text and new_text.');
        const { full, rel } = this.locate(a.path, true);
        const text = this.load(full);
        const count = text.split(a.old_text).length - 1;
        if (!count)
            throw new Error('old_text was not found. Read the file and copy it exactly.');
        if (count > 1 && a.replace_all !== true)
            throw new Error(`old_text appears ${count} times. Add more context, or set replace_all.`);
        this.store(full, text.split(a.old_text).join(a.new_text));
        return `Edited ${rel}`;
    }
    delete_file(a) {
        const { full, rel } = this.locate(a.path, true);
        if (!rel || !lstatSync(full).isFile())
            throw new Error('Not a file.');
        unlinkSync(full);
        return `Deleted ${rel}`;
    }
}
const path = { type: 'string', description: 'Path from the project folder, such as src/app.ts' };
export const fileToolList = (t) => [
    { name: 'list_files', description: 'List project files, all levels.', readOnly: true, properties: { path: { type: 'string', description: 'Folder to list. Leave out for the whole project.' } }, required: [], run: (a) => t.list_files(a) },
    { name: 'read_file', description: 'Read a text file.', readOnly: true, properties: { path, start_line: { type: 'integer' }, end_line: { type: 'integer' } }, required: ['path'], run: (a) => t.read_file(a) },
    { name: 'search_files', description: 'Find plain text in files, ignoring case.', readOnly: true, properties: { text: { type: 'string' }, path: { type: 'string', description: 'Folder to search' } }, required: ['text'], run: (a) => t.search_files(a) },
    { name: 'write_file', description: 'Create a file or replace all of it.', readOnly: false, properties: { path, content: { type: 'string' } }, required: ['path', 'content'], run: (a) => t.write_file(a) },
    { name: 'edit_file', description: 'Replace exact text in a file.', readOnly: false, properties: { path, old_text: { type: 'string' }, new_text: { type: 'string' }, replace_all: { type: 'boolean' } }, required: ['path', 'old_text', 'new_text'], run: (a) => t.edit_file(a) },
    { name: 'delete_file', description: 'Delete a file.', readOnly: false, properties: { path }, required: ['path'], run: (a) => t.delete_file(a) },
];
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
    const [root = '', bridge] = process.argv.slice(2);
    // Waiting notes ride along with the next tool result.
    const withNotes = (tool) => ({ ...tool, run: async (a) => {
            const result = await tool.run(a);
            const notes = await askApp(bridge, 'take_notes').catch(() => '');
            return notes ? `${result}\n\n---\n${notes}` : result;
        } });
    const tools = fileToolList(new FileTools(root));
    serve('hivemind_files', bridge ? tools.map(withNotes) : tools);
}
