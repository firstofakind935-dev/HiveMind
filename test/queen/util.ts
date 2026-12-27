import { small } from './bridge.js';
export { findCommand, newId } from '../../src/util.js';
export const scrub = (text: string): string => small('scrub', { text });
export const showHidden = (text: string): string => small('showHidden', { text });
