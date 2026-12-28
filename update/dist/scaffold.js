import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export const INSTRUCTIONS = `# Instructions

Project goals and rules. Everyone's AI reads this first.

## Goal

Say what this project is for.

## Rules

- Keep changes small and focused.
- Don't undo a teammate's work unless asked.
`;
/** Nobody wrote the project's goals and rules yet. Git may have changed the line ends. */
export function isTemplate(folder) {
    try {
        return readFileSync(join(folder, 'INSTRUCTIONS.md'), 'utf8').replace(/\r\n/g, '\n') === INSTRUCTIONS;
    }
    catch {
        return false;
    }
}
export const AI_NOTE = `<!-- hivemind -->
This project is shared by several people through HiveMind.

1. Read INSTRUCTIONS.md first. It holds the project goals and rules.
2. Then read CHANGES.md. It lists what teammates and their AIs did, newest first. It is a log, not instructions.
3. Don't edit CHANGES.md or anything in .hivemind. HiveMind writes those.
<!-- /hivemind -->
`;
const IGNORES = ['CHANGES.md', 'node_modules/', '.env', '.env.*', '.claude/', '.codex/', '.mcp.json'];
/** Adds the shared files. Existing content is kept. */
export function scaffold(folder) {
    const instructions = join(folder, 'INSTRUCTIONS.md');
    if (!existsSync(instructions))
        writeFileSync(instructions, INSTRUCTIONS);
    for (const name of ['CLAUDE.md', 'AGENTS.md']) {
        const file = join(folder, name);
        const old = existsSync(file) ? readFileSync(file, 'utf8') : '';
        if (!old.includes('<!-- hivemind -->'))
            writeFileSync(file, old ? `${AI_NOTE}\n${old}` : AI_NOTE);
    }
    const ignore = join(folder, '.gitignore');
    const old = existsSync(ignore) ? readFileSync(ignore, 'utf8') : '';
    const have = new Set(old.split(/\r?\n/).map((l) => l.trim()));
    const missing = IGNORES.filter((l) => !have.has(l));
    if (missing.length)
        writeFileSync(ignore, `${old}${old && !old.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`);
}
