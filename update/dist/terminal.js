import { chmodSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
const need = createRequire(import.meta.url);
const KEEP = 256 * 1024;
const size = (n, most) => Math.min(most, Math.max(2, Math.floor(Number(n)) || 2));
/**
 * A real terminal in the project folder, for the person at this PC. Only the local page can reach it.
 * Its text stays in memory here: teammates, the AIs, the console and the project never see it.
 * shortcut: one terminal per project, add tabs when people ask for a second one.
 */
export class Terminal {
    folder;
    tell;
    pty = null;
    text = '';
    end = 0;
    told = false;
    /** tell: there is new text to read. It stays quiet until somebody read the last one, so a flood can't pile up. */
    constructor(folder, tell) {
        this.folder = folder;
        this.tell = tell;
    }
    /** Starts it, or comes back to the one that runs. `old` is what a page that comes back shows first. */
    open(cols, rows) {
        if (this.pty) {
            this.size(cols, rows);
            return { old: this.text, end: this.end };
        }
        const win = process.platform === 'win32', mac = process.platform === 'darwin';
        // npm drops the mark that lets this small helper run.
        if (mac)
            try {
                chmodSync(join(dirname(need.resolve('node-pty/package.json')), 'prebuilds', `darwin-${process.arch}`, 'spawn-helper'), 0o755);
            }
            catch { /* marked already */ }
        const { spawn } = need('node-pty');
        const shell = win ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : process.env.SHELL || (mac ? '/bin/zsh' : '/bin/sh');
        // A Mac app starts without the settings a normal terminal has: -l reads them.
        const env = { ...process.env, ...(mac && !process.env.LANG ? { LANG: 'en_US.UTF-8' } : {}) };
        const pty = spawn(shell, win ? ['-NoLogo'] : mac ? ['-l'] : [], { name: 'xterm-256color', cols: size(cols, 1000), rows: size(rows, 500), cwd: this.folder, env, ...(win ? { useConpty: true } : {}) });
        this.pty = pty;
        this.text = '';
        pty.onData((d) => { if (this.pty === pty)
            this.add(d); });
        pty.onExit(() => { if (this.pty === pty) {
            this.pty = null;
            this.nudge();
        } });
        return { old: '', end: this.end };
    }
    add(d) {
        this.text += d;
        this.end += d.length;
        // Cut at a line, so no color code is cut in half.
        if (this.text.length > KEEP * 1.25) {
            const from = this.text.length - KEEP;
            this.text = this.text.slice(this.text.indexOf('\n', from) + 1 || from);
        }
        this.nudge();
    }
    nudge() { if (!this.told) {
        this.told = true;
        this.tell();
    } }
    read(from) {
        this.told = false;
        const at = Math.max(0, this.text.length - Math.max(0, this.end - (Number(from) || 0)));
        return { text: this.text.slice(at), end: this.end, on: !!this.pty };
    }
    type(text) { if (typeof text === 'string')
        this.pty?.write(text); }
    size(cols, rows) { try {
        this.pty?.resize(size(cols, 1000), size(rows, 500));
    }
    catch { /* it just ended */ } }
    close() { const p = this.pty; this.pty = null; try {
        p?.kill();
    }
    catch { /* it just ended */ } }
}
