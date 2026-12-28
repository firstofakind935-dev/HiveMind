import { EventEmitter } from 'node:events';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { Git } from './git.js';
import { hivemindHome } from './keys.js';
import { pickFolder } from './pick.js';
import { blockedReason, MAX_FILE_BYTES } from './policy.js';
import { isRelayInvite, MAX_SEND, readRelayInvite, Relay, serverAddress } from './relay.js';
import { lanAddresses, openSession } from './session.js';
import { NO_PAGE } from './shared/types.js';
import { StateStore } from './state.js';
import { checkRepoUrl, sameRepo } from './sync.js';
import { errorText, findCommand, isInside, newId, oneLine, scrub } from './util.js';
const CLOUD = /^(onedrive|dropbox|google drive|googledrive|my drive|icloud ?drive|mobile documents|cloudstorage|box)\b/i;
const BIG_FOLDERS = ['desktop', 'documents', 'downloads', 'pictures', 'music', 'videos', 'movies', 'library', 'appdata', 'applications', 'public'];
/** What stands in the way of using this folder. Throws when it must not be used at all. */
export function checkFolder(folder, home = homedir()) {
    if (!existsSync(folder) || !statSync(folder).isDirectory())
        throw new Error('That folder does not exist.');
    const same = (a, b) => (process.platform === 'linux' ? a === b : a.toLowerCase() === b.toLowerCase());
    if (same(parse(folder).root, folder) || isInside(folder, home))
        throw new Error('That is too big: your AI could reach all your files. Pick or make a folder just for this project.');
    const up = dirname(folder);
    if (BIG_FOLDERS.includes(basename(folder).toLowerCase()) && (same(up, home) || CLOUD.test(basename(up))) || CLOUD.test(basename(folder)) && same(up, home)) {
        throw new Error(`That is your whole ${basename(folder)} folder. Pick or make a folder inside it.`);
    }
    for (const dir of [process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)']])
        if (dir && isInside(dir, folder))
            throw new Error('That folder belongs to Windows or a program. Pick your own project folder.');
    if (existsSync(join(folder, 'HEAD')) && existsSync(join(folder, 'objects')) && existsSync(join(folder, 'refs')))
        throw new Error('That folder only holds Git history, not your files. Pick the folder with your project files, or make a new one.');
    if (isInside(hivemindHome(), folder))
        throw new Error('That folder belongs to HiveMind itself. Pick your own project folder.');
    if (folder.split(/[\\/]/).includes('.git'))
        throw new Error('That folder is inside Git\'s own files. Pick your project folder.');
    for (let d = up; d !== dirname(d); d = dirname(d))
        if (StateStore.exists(join(d, '.git')))
            throw new Error(`That folder is inside another HiveMind project: ${d}`);
    const cloud = folder.split(/[\\/]/).find((p) => CLOUD.test(p));
    return cloud ? [`This folder is inside ${cloud}. It syncs files by itself and can damage the project's history. A folder outside it is safer.`] : [];
}
/** Reads the "hivemind join …" line that a host sends. */
export function readInvite(text) {
    const words = [...text.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
    const after = (flag) => words[words.indexOf(flag) + 1] ?? '';
    const [address, code, repo] = words.includes('join') && words.includes('--code') && words.includes('--repo') ? [after('join'), after('--code'), after('--repo')] : ['', '', ''];
    if (!address || !code || !repo || [address, code, repo].some((w) => /^(<|--(code|repo|folder|name)$)/.test(w)) || [address, repo].some((w) => w.startsWith('-')))
        throw new Error('That key is not complete. Press "Copy key" in the project and paste all of it here.');
    checkRepoUrl(repo);
    return { address, code, repo };
}
/** The start page: pick a folder, and this does the rest. Only the local page can call it. */
export class Setup extends EventEmitter {
    options;
    home;
    browser;
    saved;
    session = null;
    busy = null;
    problem = '';
    ask = null;
    picking = null;
    constructor(options) {
        super();
        this.options = options;
        this.home = options.home ?? hivemindHome();
        this.browser = options.browse ? NO_PAGE : null;
        options.updater?.on('change', () => this.changed());
        if (options.queen?.failed())
            this.problem = 'Queen Bee did not start, so this is regular HiveMind. Your projects are fine.';
        let saved = {};
        try {
            saved = JSON.parse(readFileSync(this.file, 'utf8'));
        }
        catch { /* first start */ }
        let user = '';
        try {
            user = userInfo().username;
        }
        catch { /* no account name */ }
        this.saved = { name: typeof saved.name === 'string' ? saved.name : oneLine(user, 40).replace(/[<>]/g, ''),
            projects: Array.isArray(saved.projects) ? saved.projects.filter((p) => p && typeof p.folder === 'string') : [] };
    }
    get file() { return join(this.home, 'projects.json'); }
    get app() { return this.session?.app ?? null; }
    save() {
        mkdirSync(this.home, { recursive: true, mode: 0o700 });
        writeFileSync(`${this.file}.tmp`, JSON.stringify(this.saved, null, 2), { mode: 0o600 });
        renameSync(`${this.file}.tmp`, this.file);
    }
    state() {
        return {
            open: !!this.session, busy: this.busy, problem: this.problem, ask: this.ask && { folder: this.ask.folder, lines: this.ask.lines }, name: this.saved.name,
            gitMissing: !findCommand('git', '/nowhere'),
            projects: this.saved.projects.map((p) => ({ folder: p.folder, name: basename(p.folder), missing: !existsSync(join(p.folder, '.git')) })),
            addresses: lanAddresses().map((ip) => ({ ip, tailscale: isTailscale(ip) })).sort((a, b) => Number(b.tailscale) - Number(a.tailscale)),
            server: this.server()?.address ?? null,
            update: this.options.updater?.state() ?? null,
            queen: this.options.queen?.state() ?? null,
            browser: this.browser,
        };
    }
    /** The window says what its browser shows now. */
    browsed(now) { this.browser = now; this.changed(); }
    /** Kept apart from the project list, and readable only by this user. */
    server() {
        try {
            const s = JSON.parse(readFileSync(join(this.home, 'server.json'), 'utf8'));
            return typeof s.address === 'string' && typeof s.adminCode === 'string' ? { address: s.address, adminCode: s.adminCode } : null;
        }
        catch {
            return null;
        }
    }
    saveServer(address, adminCode) {
        mkdirSync(this.home, { recursive: true, mode: 0o700 });
        writeFileSync(join(this.home, 'server.json'), JSON.stringify({ address, adminCode }), { mode: 0o600 });
    }
    changed() { this.emit('setup'); }
    step(text) { this.busy = text; this.changed(); }
    calls = {
        chooseFolder: async (plan) => {
            this.free();
            const ready = this.readPlan(plan);
            const control = this.picking = new AbortController();
            this.step('Choose a folder in the window that opened');
            let folder;
            try {
                folder = await (this.options.pick ?? pickFolder)(control.signal);
            }
            catch (e) {
                if (control.signal.aborted)
                    return null;
                throw e;
            }
            finally {
                this.picking = null;
                this.step(null);
            }
            if (folder)
                await this.begin(folder, ready);
            return null;
        },
        cancelChoose: async () => { this.picking?.abort(); return null; },
        typeFolder: async ({ path, ...plan }) => {
            this.free();
            const folder = String(path ?? '').trim().replace(/^"(.*)"$/, '$1').replace(/^~(?=[\\/]|$)/, homedir());
            if (!isAbsolute(folder))
                throw new Error('Type the whole path, such as C:\\Projects\\shop.');
            const ready = this.readPlan(plan);
            mkdirSync(folder, { recursive: true });
            await this.begin(folder, ready);
            return null;
        },
        answer: async ({ yes }) => {
            this.free();
            const ask = this.ask;
            this.ask = null;
            if (yes === true && ask)
                await this.begin(ask.folder, ask.plan, true);
            else
                this.changed();
            return null;
        },
        openProject: async ({ folder }) => {
            this.free();
            if (!this.saved.projects.some((p) => p.folder === folder))
                throw new Error('That project is not in the list.');
            await this.begin(folder, { mode: 'solo', name: '' }, true);
            return null;
        },
        forget: async ({ folder }) => { this.saved.projects = this.saved.projects.filter((p) => p.folder !== folder); this.save(); this.changed(); return null; },
        leave: async () => {
            if (!this.session)
                return null;
            if (this.session.app.state().aiRunning)
                throw new Error('Your AI is still working. Stop it or wait.');
            await this.closeSession();
            return null;
        },
        deleteGroup: async () => {
            if (!this.session)
                throw new Error('Open the project first.');
            await this.session.app.deleteGroup();
            await this.closeSession();
            return null;
        },
        checkUpdate: async () => { this.free(); await this.options.updater?.check(false); return null; },
        installUpdate: async () => {
            this.free();
            if (this.session)
                throw new Error('Go back to your projects first.');
            if (!this.options.updater)
                throw new Error('Updates only work in the desktop app.');
            this.step('Updating HiveMind. It restarts by itself');
            try {
                await this.options.updater.install();
            }
            catch (e) {
                this.step(null);
                throw e;
            }
            this.options.restart?.();
            return null;
        },
        switchEdition: async () => {
            this.free();
            if (!this.options.queen?.state().ready)
                throw new Error('Queen Bee only works in the desktop app.');
            this.step('Getting Queen Bee. HiveMind restarts by itself');
            try {
                await this.options.queen.choose();
            }
            catch (e) {
                this.step(null);
                throw e;
            }
            this.options.restart?.();
            return null;
        },
        browse: async ({ url, go, place }) => { this.options.browse?.({ url, go, place }); return null; },
        quit: async () => { setTimeout(() => this.options.quit?.(), 100); return null; },
    };
    free() { if (this.busy)
        throw new Error('One moment, HiveMind is still busy.'); if (this.session)
        throw new Error('Leave the open project first.'); this.problem = ''; }
    readPlan(p) {
        if (!['solo', 'share', 'join'].includes(p.mode))
            throw new Error('Unknown choice.');
        const name = oneLine(String(p.name ?? ''), 40).replace(/[<>]/g, '');
        if (!name)
            throw new Error('Type your name first.');
        if (name !== this.saved.name) {
            this.saved.name = name;
            this.save();
        }
        const repo = String(p.repo ?? '').trim();
        const via = p.via === 'server' ? 'server' : 'repo';
        let server = '';
        let adminCode = '';
        if (p.mode === 'share' && via === 'server') {
            // Without an address it is the server everybody shares.
            server = String(p.server ?? '').trim() && serverAddress(String(p.server));
            const saved = this.server();
            adminCode = server ? String(p.adminCode ?? '').trim() || (saved?.address === server ? saved.adminCode : '') : '';
        }
        else if (p.mode === 'share') {
            if (!repo)
                throw new Error('Paste the address of a new, empty, private GitHub repo first.');
            checkRepoUrl(repo);
        }
        if (p.mode === 'join') {
            const text = String(p.invite ?? '');
            if (isRelayInvite(text))
                readRelayInvite(text);
            else
                readInvite(text);
        }
        return { mode: p.mode, name, via, server, adminCode, repo, invite: String(p.invite ?? ''), bind: typeof p.bind === 'string' ? p.bind : undefined };
    }
    /** From a folder to a running project. Each step can be repeated safely if an earlier try stopped halfway. */
    async begin(path, plan, agreed = false) {
        this.step('Checking the folder');
        try {
            const folder = realpathSync(resolve(path));
            const warnings = checkFolder(folder);
            const start = await this.planFor(folder, plan, warnings);
            if (warnings.length && !agreed) {
                this.ask = { folder, lines: warnings, plan };
                return;
            }
            this.step(plan.mode === 'join' ? 'Getting the project' : 'Setting up the project');
            const ready = typeof start === 'function' ? await start() : typeof start.repo === 'function' ? { ...start, repo: await start.repo() } : start;
            const session = await openSession(ready, this.options.adapters);
            const bind = ready.as === 'host' && ready.bind !== '127.0.0.1' ? ready.bind ?? null : null;
            this.saved.projects = [{ folder, bind }, ...this.saved.projects.filter((p) => p.folder !== folder)].slice(0, 30);
            this.save();
            this.step('Opening it');
            const starting = session.app.start();
            starting.catch((e) => { this.problem = errorText(e); if (this.session === session)
                void this.closeSession(); });
            // A folder that is open elsewhere fails right away. The first sync may go on for a while.
            try {
                await Promise.race([starting, new Promise((r) => setTimeout(r, 200))]);
            }
            catch (e) {
                await session.close();
                throw e;
            }
            this.session = session;
            this.emit('app', session.app);
        }
        finally {
            this.step(null);
        }
    }
    async planFor(folder, plan, warnings) {
        const git = new Git(folder);
        const hasGit = existsSync(join(folder, '.git'));
        const gitDir = hasGit ? await git.text(['rev-parse', '--absolute-git-dir']) : '';
        const origin = hasGit ? (await git.run(['remote', 'get-url', 'origin'], { allowFail: true })).stdout.toString('utf8').trim() : '';
        const known = hasGit && StateStore.exists(gitDir) ? new StateStore(gitDir, '', '').data : null;
        const name = plan.name || known?.name || this.saved.name;
        if (known?.relay || (known?.joined && plan.mode !== 'share'))
            return { as: 'open', folder, name, home: this.home };
        if (plan.mode === 'join') {
            if (readdirSync(folder).length)
                throw new Error('Pick an empty folder. You can make a new one in the folder window.');
            if (isRelayInvite(plan.invite ?? '')) {
                const invite = readRelayInvite(plan.invite);
                return async () => ({ as: 'relay', role: 'join', folder, name, relay: await Relay.join(invite, newId(8), name, this.home) });
            }
            return { as: 'join', folder, name, ...readInvite(plan.invite ?? '') };
        }
        const mine = origin !== '' && isAbsolute(origin);
        if (plan.mode === 'share' && plan.via === 'server') {
            if (origin && !mine)
                throw new Error(`This folder already uses another repo: ${scrub(origin)}`);
            const max = this.options.maxSend ?? MAX_SEND;
            // The quick count can be far too low: Git may store a file as a difference to one that is not sent. So measure what would really go.
            const tooLong = hasGit && await git.sha('HEAD') !== null && (Number(await git.text(['rev-list', '--disk-usage', '--objects', 'HEAD'])) > max
                || (await git.run(['pack-objects', '--revs', '--stdout', '--delta-base-offset', '-q'], { input: 'HEAD\n', timeoutMs: 600_000 })).stdout.length > max);
            const drop = [];
            if (tooLong) {
                // Checked before there is a group, and before anything in the folder changes.
                const at = await git.text(['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFail: true });
                if (!at || (known?.branch && at !== known.branch))
                    throw new Error(`This folder is on another Git branch. Switch to "${known?.branch || 'main'}" and try again.`);
                if (await git.sha('MERGE_HEAD'))
                    throw new Error('Settle the conflict first.');
                // A sync finds all files again, except those that .gitignore skips but Git has. And Windows can't tell which files are programs.
                const ignored = new Set(await git.list(['ls-files', '-z', '-c', '-i', '--exclude-standard']));
                const files = (await git.list(['ls-files', '-z', '-s'])).map((line) => ({ mode: line.slice(0, 6), path: line.slice(line.indexOf('\t') + 1) }));
                let size = 0;
                for (const { mode, path } of files.sort((a, b) => Number(ignored.has(b.path)) - Number(ignored.has(a.path)))) {
                    let st;
                    try {
                        st = lstatSync(join(folder, path));
                    }
                    catch { /* gone, or its folder is a file now */ }
                    const bytes = st?.size ?? 0;
                    const canSync = st?.isFile() && mode.startsWith('100') && !blockedReason(path);
                    const fits = canSync && bytes <= MAX_FILE_BYTES;
                    if (fits && (ignored.has(path) || (mode === '100755' && size + bytes <= max))) {
                        size += bytes;
                        continue;
                    }
                    drop.push(path);
                    if (canSync && !fits && ignored.has(path))
                        warnings.push(`${path} is bigger than 50 MB, so friends don't get it.`);
                }
                if (size > max)
                    throw new Error('This project has too many big files that .gitignore skips but Git has. Take them out of Git, then try again.');
            }
            if (tooLong)
                warnings.push('This project has too much history to share. Friends get the files as they are now. The old versions stay on this PC.');
            return async () => {
                const relay = await Relay.create(plan.server, plan.adminCode, known?.userId ?? newId(8), name, this.home);
                if (plan.server)
                    this.saveServer(plan.server, plan.adminCode);
                if (tooLong)
                    await this.startFresh(new Git(folder, { name, email: `${relay.member}@hivemind.invalid` }), drop);
                // The history on this PC stays as a copy. Everything goes to the group with the first sync.
                if (origin)
                    await this.pointTo(git, relay.url);
                return { as: 'relay', role: 'host', folder, name, relay };
            };
        }
        if (plan.mode === 'share') {
            const repo = plan.repo;
            const base = { as: 'host', folder, name, bind: this.pickAddress(plan.bind ?? null) };
            if (!origin || sameRepo(origin, repo))
                return { ...base, repo };
            if (mine)
                return { ...base, repo: () => this.moveTo(git, repo) };
            throw new Error(`This folder already uses another repo: ${scrub(origin)}`);
        }
        // Opening a shared project again keeps its address, so old invites go on working.
        const bind = this.saved.projects.find((p) => p.folder === folder)?.bind;
        const base = { as: 'host', folder, name, bind: bind ? this.pickAddress(bind) : '127.0.0.1', anyPort: !bind };
        if (!origin)
            return { ...base, repo: () => this.newHistory(folder) };
        if (!known && !mine)
            warnings.push(`This folder already uses the Git repo ${scrub(origin)}. HiveMind will send every change there by itself.`);
        return { ...base, repo: origin };
    }
    pickAddress(wanted) {
        const all = lanAddresses();
        const best = (wanted && all.includes(wanted) ? wanted : null) ?? all.find(isTailscale) ?? all[0];
        if (!best)
            throw new Error('This PC has no network right now, so friends can\'t reach it. Connect first, or pick "Just me".');
        return best;
    }
    /** A private history store on this PC, in place of GitHub. */
    async newHistory(folder) {
        const slug = basename(folder).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'project';
        const bare = join(this.home, 'history', `${slug}-${newId(3)}.git`);
        mkdirSync(bare, { recursive: true, mode: 0o700 });
        await new Git(bare).run(['init', '-q', '--bare', '-b', 'main']);
        return bare;
    }
    /** Takes a project that lived on this PC to an empty online repo. The local history store stays as a copy. */
    async moveTo(git, repo) {
        const seen = await git.run(['ls-remote', '--heads', repo], { allowFail: true });
        if (seen.code !== 0)
            throw new Error(`Can't reach that repo. Check the address and your Git login. ${oneLine(scrub(seen.stderr), 200)}`);
        if (seen.stdout.toString('utf8').trim())
            throw new Error('That repo already has files. Make a new, empty one.');
        await this.pointTo(git, repo);
        return repo;
    }
    /** The next sync saves all files as one new start. The old history stays under refs/hivemind/old. */
    async startFresh(git, drop) {
        if (drop.length)
            await git.run(['update-index', '--force-remove', '-z', '--stdin'], { input: drop.join('\0') });
        const start = await git.text(['commit-tree', await git.text(['write-tree']), '-m', 'Start']);
        await git.run(['update-ref', `refs/hivemind/old/${Date.now()}`, 'HEAD']);
        await git.run(['update-ref', 'HEAD', start]);
    }
    async pointTo(git, repo) {
        await git.run(['remote', 'set-url', 'origin', repo]);
        for (const ref of (await git.text(['for-each-ref', '--format=%(refname)', 'refs/remotes/origin'])).split('\n').filter(Boolean))
            await git.run(['update-ref', '-d', ref]);
    }
    async closeSession() {
        const s = this.session;
        if (!s)
            return;
        this.session = null;
        this.emit('app', null);
        this.step('Closing the project');
        try {
            await s.close();
        }
        finally {
            this.step(null);
        }
    }
    async close() { this.picking?.abort(); await this.closeSession(); }
}
/** Tailscale gives out 100.64.0.0/10. */
export const isTailscale = (ip) => { const [a, b] = ip.split('.').map(Number); return a === 100 && b >= 64 && b < 128; };
