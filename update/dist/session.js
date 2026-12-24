import { readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { HiveApp } from './app.js';
import { Hub, newJoinCode } from './hub.js';
import { DEFAULT_PORT, LiveClient, liveUrl } from './live.js';
import { Relay } from './relay.js';
import { RelayLive } from './relay-live.js';
import { SyncEngine } from './sync.js';
import { errorText, newId } from './util.js';
const wrap = (h) => (h.includes(':') ? `[${h}]` : h);
const LOCAL = ['127.0.0.1', 'localhost', '::1'];
/** Opens one project, with the live server when this PC hosts. The caller still has to start the app. */
export async function openSession(start, adapters) {
    const notes = [];
    let live;
    let hub = null;
    let engine;
    if (start.as === 'relay') {
        engine = await SyncEngine.open({ folder: start.folder, name: start.name, role: start.role, relay: start.relay });
        return relaySession(engine, start.relay, adapters);
    }
    if (start.as === 'open') {
        const saved = savedRelay(start.folder);
        if (saved) {
            const relay = Relay.open(saved.group, saved.member, start.home);
            engine = await SyncEngine.open({ folder: start.folder, name: start.name ?? '', role: 'open', relay });
            // A new name can wait until the server is back.
            void relay.refresh().then(() => relay.setName(engine.store.data.name)).catch(() => undefined);
            return relaySession(engine, relay, adapters);
        }
    }
    if (start.as === 'host') {
        engine = await SyncEngine.open({ folder: start.folder, repo: start.repo, name: start.name, role: 'host' });
        const code = (!start.newCode && engine.store.data.hostCode) || newJoinCode();
        engine.store.update({ hostCode: code, joined: null });
        const bind = start.bind ?? '127.0.0.1';
        hub = new Hub(code, join(engine.store.dir, 'chat.jsonl'));
        const wanted = start.port ?? DEFAULT_PORT;
        const port = await hub.listen(wanted, bind).catch(async (e) => {
            if (e.code === 'EADDRINUSE' && start.anyPort) {
                hub = new Hub(code, join(engine.store.dir, 'chat.jsonl'));
                return hub.listen(0, bind);
            }
            throw new Error(e.code === 'EADDRINUSE' ? `Port ${wanted} is in use. Close the other HiveMind, or pick another port with --port.` : e.code === 'EADDRNOTAVAIL' ? `This PC doesn't have the address ${bind}.` : errorText(e));
        });
        const any = bind === '0.0.0.0' || bind === '::';
        const shown = any ? lanAddresses().map((a) => `${wrap(a)}:${port}`) : [`${wrap(bind)}:${port}`];
        const solo = LOCAL.includes(bind);
        live = { mode: 'host', url: liveUrl(`${any ? '127.0.0.1' : wrap(bind)}:${port}`), address: shown[0] ?? `127.0.0.1:${port}`, code, joinCode: solo ? null : code, repo: start.repo };
        notes.push(`\nLive server on ${shown.join(', ')}`, solo ? 'Only this PC can reach it. Add --bind <your LAN or Tailscale IP> so others can join.' : 'Keep it on your LAN or Tailscale. Do not open this port to the internet.', `\nOthers join with:\n  hivemind join ${shown[0]} --code ${code} --repo ${start.repo} --folder <new folder> --name <their name>\n`);
    }
    else if (start.as === 'join') {
        const url = liveUrl(start.address);
        const reached = await probe(url, start.code, start.name);
        if (reached === 'refused')
            throw new Error('The host refused that join code. Check it, or wait a minute after several tries.');
        if (reached === 'offline')
            notes.push('The host is offline. Joining through the repo; the live console starts when they are back.');
        engine = await SyncEngine.open({ folder: start.folder, repo: start.repo, name: start.name, role: 'join' });
        engine.store.update({ joined: { address: start.address, code: start.code } });
        live = { mode: 'guest', url, address: start.address, code: start.code, joinCode: null };
    }
    else {
        engine = await SyncEngine.open({ folder: start.folder, name: start.name ?? '', role: 'open' });
        const { joined, hostCode } = engine.store.data;
        if (joined)
            live = { mode: 'guest', url: liveUrl(joined.address), address: joined.address, code: joined.code, joinCode: null };
        else if (hostCode)
            notes.push('Opened without the live server. Use "hivemind host" to start it.');
    }
    const app = new HiveApp({ engine, adapters, live });
    return { app, engine, notes, close: async () => { await app.close(); await hub?.close(); } };
}
function relaySession(engine, relay, adapters) {
    const app = new HiveApp({ engine, adapters, live: { mode: 'relay', client: new RelayLive(relay), relay, address: 'HiveMind server' } });
    return { app, engine, notes: ['\nConnected through the HiveMind server'], close: () => app.close() };
}
/** Reads which group a folder belongs to, without opening it. */
export function savedRelay(folder) {
    try {
        const r = JSON.parse(readFileSync(join(folder, '.git', 'hivemind', 'state.json'), 'utf8')).relay;
        return r && /^[a-f0-9]{16,64}$/.test(r.group) && /^[a-f0-9]{16,64}$/.test(r.member) ? r : null;
    }
    catch {
        return null;
    }
}
function probe(url, code, name) {
    return new Promise((resolve) => {
        const client = new LiveClient(url, code, { name, userId: newId(8) });
        const end = (r) => { clearTimeout(timer); client.removeAllListeners(); client.close(); resolve(r); };
        const timer = setTimeout(() => end('offline'), 8000);
        client.on('change', () => end(client.connected ? 'ok' : client.refused ? 'refused' : 'offline'));
        client.start();
    });
}
export const lanAddresses = () => Object.values(networkInterfaces()).flat().filter((n) => n && !n.internal && n.family === 'IPv4').map((n) => n.address);
