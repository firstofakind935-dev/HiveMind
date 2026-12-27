import { args, limits, queenAi } from './ai.js';
export const claude = queenAi('claude');
export const claudeArgs = (o: object = {}): string[] => args('claude', o);
export const readLimits = (info: unknown) => limits('claude', info);
