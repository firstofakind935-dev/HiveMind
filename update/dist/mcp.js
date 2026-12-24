import { createInterface } from 'node:readline';
import { errorText } from './util.js';
const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
/** The small part of MCP that tools need. */
export async function answer(name, tools, m) {
    if (m.id === undefined || m.id === null)
        return null; // a notification
    const reply = (result) => ({ jsonrpc: '2.0', id: m.id, result });
    switch (m.method) {
        case 'initialize': {
            const asked = String(m.params?.protocolVersion);
            return reply({ protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name, version: '1' } });
        }
        case 'ping': return reply({});
        case 'tools/list': return reply({ tools: tools.map((t) => ({ name: t.name, description: t.description,
                inputSchema: { type: 'object', properties: t.properties, required: t.required, additionalProperties: false },
                annotations: { readOnlyHint: t.readOnly, destructiveHint: t.name.startsWith('delete'), openWorldHint: false } })) });
        case 'tools/call': {
            const tool = tools.find((t) => t.name === m.params?.name);
            if (!tool)
                return { jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Unknown tool' } };
            try {
                return reply({ content: [{ type: 'text', text: await tool.run((m.params?.arguments ?? {})) }] });
            }
            catch (e) {
                return reply({ content: [{ type: 'text', text: errorText(e) }], isError: true });
            }
        }
        default: return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Unknown method' } };
    }
}
export function serve(name, tools) {
    // One at a time, so edits to the same file can't cross.
    let queue = Promise.resolve();
    createInterface({ input: process.stdin }).on('line', (line) => {
        let m;
        try {
            m = JSON.parse(line);
        }
        catch {
            return;
        }
        if (!m || typeof m !== 'object')
            return;
        queue = queue.then(async () => {
            const out = await answer(name, tools, m);
            if (out)
                process.stdout.write(JSON.stringify(out) + '\n');
        });
    });
}
