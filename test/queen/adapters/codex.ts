import { args, limits, queenAi } from './ai.js';
export const codex = queenAi('codex');
export const codexArgs = (folder: string, features: string[], session: string | null, teamFile: string | null = null, _files = '', _team = '', pick: object = {}): string[] => args('codex', { folder, features, session, teamFile, ...pick });
export const readLimits = (info: unknown) => limits('codex', info);
