import { small } from './bridge.js';
export function FileTools(this: unknown, folder: string): unknown { return new Proxy({}, { get: (_, name) => (args: object) => small('tool', { folder, name, args }) }); }
