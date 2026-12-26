import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { newId } from './util.js';
export class StateStore {
    dir;
    data;
    constructor(gitDir, name, branch, userId = newId(8)) {
        this.dir = join(gitDir, 'hivemind');
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        const fresh = {
            userId, name, branch, lastSeen: null, lastAiRun: null, trusted: [], conflictFiles: [], waiting: false,
            sessions: {}, ai: null, access: {}, models: {}, usage: {}, spent: {}, counted: {}, autoOverflow: false, budgetUsd: 5, notes: true, inbox: [], hostCode: null, joined: null, relay: null,
        };
        let saved = {};
        try {
            saved = JSON.parse(readFileSync(this.file, 'utf8'));
        }
        catch { /* first run */ }
        this.data = { ...fresh, ...saved, branch: saved.branch ?? branch };
    }
    get file() { return join(this.dir, 'state.json'); }
    static exists(gitDir) {
        try {
            readFileSync(join(gitDir, 'hivemind', 'state.json'));
            return true;
        }
        catch {
            return false;
        }
    }
    update(patch) {
        Object.assign(this.data, patch);
        const temp = `${this.file}.tmp`;
        writeFileSync(temp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
        renameSync(temp, this.file);
    }
    /** One app per folder. Returns a release function. */
    lock() {
        const file = join(this.dir, 'lock');
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const fd = openSync(file, 'wx');
                writeFileSync(fd, String(process.pid));
                closeSync(fd);
                // A crash leaves the file behind, and another program may get our number. So we also show that we are alive.
                const beat = setInterval(() => { try {
                    utimesSync(file, new Date(), new Date());
                }
                catch { /* the folder is gone */ } }, 10_000);
                beat.unref();
                return () => { clearInterval(beat); rmSync(file, { force: true }); };
            }
            catch (e) {
                if (e.code !== 'EEXIST')
                    throw e;
                const pid = Number(readFileSync(file, 'utf8'));
                if (isAlive(pid) && Math.abs(Date.now() - statSync(file).mtimeMs) < 60_000)
                    throw new Error('HiveMind is already open for this folder.');
                rmSync(file, { force: true });
            }
        }
        throw new Error('HiveMind is already open for this folder.');
    }
}
function isAlive(pid) {
    if (!pid)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (e) {
        return e.code === 'EPERM';
    }
}
