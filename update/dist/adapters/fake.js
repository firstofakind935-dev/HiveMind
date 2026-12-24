import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { askApp } from '../team.js';
import { isInside, newId } from '../util.js';
const limits = (usedPercent) => [{ label: '5 hours', usedPercent, resetsAt: new Date(Date.now() + 3 * 3_600_000).toISOString() }, { label: 'Week', usedPercent: 40, resetsAt: null }];
/**
 * A pretend AI for tests and for trying the app. It obeys lines in the user's request:
 *   write <file> <text>   delete <file>   wait <ms>   fail   limit   note <text>   team
 * "limit" acts like an account that ran out, unless an API key pays.
 */
export const fake = {
    id: 'fake',
    label: 'Fake AI',
    check: () => Promise.resolve({ ready: true, message: '' }),
    models: () => Promise.resolve([{ id: 'fast', label: 'Fast', efforts: ['low', 'high'] }, { id: 'smart', label: 'Smart', efforts: ['low', 'high', 'max'] }]),
    usageIsFree: false,
    usage: () => Promise.resolve(limits(10)),
    async run({ folder, prompt, session, signal, onEvent, apiKey, teamFile }) {
        const id = session ?? newId(8);
        const request = prompt.slice(prompt.lastIndexOf('<request>') + 9, prompt.lastIndexOf('</request>'));
        onEvent('text', 'Working on it.');
        let count = 0;
        for (const line of request.split('\n').map((l) => l.trim())) {
            if (signal.aborted)
                break;
            const [, verb, rest = ''] = /^(write|delete|wait|fail|limit|note|team)\b ?(.*)$/.exec(line) ?? [];
            if (verb === 'fail')
                return { ok: false, summary: '', session: id, error: 'Told to fail' };
            if (verb === 'limit' && !apiKey)
                return { ok: false, summary: '', session: id, error: 'You\'ve hit your limit', limitHit: true };
            if (teamFile && verb === 'note')
                onEvent('text', await askApp(teamFile, 'send_note', { text: rest }));
            if (teamFile && verb === 'team')
                onEvent('text', await askApp(teamFile, 'see_team'));
            if (verb === 'wait')
                await new Promise((r) => { const t = setTimeout(r, Number(rest)); signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); });
            if (verb !== 'write' && verb !== 'delete')
                continue;
            const [path = '', ...words] = rest.split(' ');
            const file = resolve(folder, path);
            if (!isInside(folder, file))
                return { ok: false, summary: '', session: id, error: 'Outside the folder' };
            onEvent('tool', `${verb} ${path}`);
            if (verb === 'delete')
                rmSync(file, { force: true });
            else {
                mkdirSync(dirname(file), { recursive: true });
                writeFileSync(file, words.join(' ').replace(/\\n/g, '\n') + '\n');
            }
            count++;
        }
        const notes = teamFile ? await askApp(teamFile, 'take_notes').catch(() => '') : '';
        if (notes)
            onEvent('text', notes);
        const summary = `Changed ${count} file${count === 1 ? '' : 's'}.`;
        onEvent('text', summary);
        return { ok: true, summary, session: id, error: null, limits: apiKey ? undefined : limits(20), totalUsd: 0.25 };
    },
};
