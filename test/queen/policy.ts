import { small } from './bridge.js';
export const blockedReason = (path: string): string | null => small('blockedReason', { path });
export const isProtected = (path: string): boolean => small('isProtected', { path });
export const PRIVATE_READ_GLOBS: string[] = small('privateGlobs');
