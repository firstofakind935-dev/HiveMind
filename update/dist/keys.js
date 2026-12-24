import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isInside } from './util.js';
const SHAPE = {
    claude: { ok: /^sk-ant-api[\w-]{10,400}$/, hint: 'A Claude API key starts with "sk-ant-api". Get one at platform.claude.com.' },
    codex: { ok: /^sk-(?!ant-)[\w-]{16,400}$/, hint: 'An OpenAI API key starts with "sk-". Get one at platform.openai.com.' },
    fake: { ok: /^sk-fake-[\w-]{4,}$/, hint: 'A Fake AI key starts with "sk-fake-".' },
};
/** HiveMind's own folder on this PC, outside every project. */
export const hivemindHome = () => resolve(process.env.HIVEMIND_HOME ?? join(homedir(), '.hivemind'));
/** Catches keys that were pasted somewhere they shouldn't be. */
export const hideKeys = (text) => text.replace(/\bsk-[\w-]{16,}/g, '[key removed]');
/**
 * API keys for this PC, in the user's own folder. They go to the user's own AI and nowhere else.
 * The page only learns whether a key exists.
 */
export class KeyStore {
    dir;
    constructor(projectFolder, dir = hivemindHome()) {
        this.dir = resolve(dir);
        if (isInside(resolve(projectFolder), this.dir))
            this.dir = '';
    }
    get file() {
        if (!this.dir)
            throw new Error('This project holds your whole user folder, so a key can\'t be kept safely. Use a smaller folder.');
        return join(this.dir, 'keys.json');
    }
    read() {
        if (!this.dir)
            return {};
        try {
            const o = JSON.parse(readFileSync(this.file, 'utf8'));
            return o && typeof o === 'object' ? o : {};
        }
        catch {
            return {};
        }
    }
    get(id) {
        const key = this.read()[id];
        return typeof key === 'string' && SHAPE[id]?.ok.test(key) ? key : null;
    }
    /** null removes the key. */
    set(id, key) {
        const clean = key?.trim();
        const shape = SHAPE[id];
        if (clean !== undefined && (!shape || !shape.ok.test(clean)))
            throw new Error(shape?.hint ?? 'This AI takes no key.');
        const all = { ...this.read() };
        if (clean === undefined)
            delete all[id];
        else
            all[id] = clean;
        const file = this.file;
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        const temp = `${file}.${process.pid}.tmp`;
        writeFileSync(temp, JSON.stringify(all), { mode: 0o600 });
        chmodSync(temp, 0o600);
        renameSync(temp, file);
    }
}
