import { small } from './bridge.js';
export const buildPrompt = (request: string, changes: object[]): string => small('buildPrompt', { request, changes });
