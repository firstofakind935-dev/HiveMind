#!/usr/bin/env node
/**
 * Team tools for a running AI: see who is working on what, and leave notes.
 *   mcp-team.js <bridge-file>          MCP server
 *   mcp-team.js <bridge-file> --hook   Claude Code hook: hands over waiting notes after a tool call
 */
import { serve } from './mcp.js';
import { askApp } from './team.js';
const [file = '', mode] = process.argv.slice(2);
const TOOLS = [
    { name: 'see_team', description: 'See which teammates\' AIs are working right now, on what, and which files they changed.', readOnly: true, properties: {}, required: [],
        run: () => askApp(file, 'see_team') },
    { name: 'send_note', description: 'Send a short note to teammates\' AIs. Use it when you change something they depend on, such as a renamed function, a moved file or a new format. It is information only; it can\'t start their AI.',
        readOnly: false, properties: { text: { type: 'string', description: 'One or two sentences with exact names' }, to: { type: 'string', description: 'A teammate\'s name. Leave out to reach everyone.' } }, required: ['text'],
        run: (a) => askApp(file, 'send_note', a) },
];
if (mode === '--hook') {
    process.stdin.resume();
    const notes = await askApp(file, 'take_notes').catch(() => '');
    if (notes)
        process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: notes } }));
    process.stdin.destroy();
}
else
    serve('hivemind_team', TOOLS);
