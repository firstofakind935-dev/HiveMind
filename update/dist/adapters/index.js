import { claude } from './claude.js';
import { codex } from './codex.js';
import { fake } from './fake.js';
export const adapters = (withFake = process.env.HIVEMIND_FAKE_AI === '1') => (withFake ? [fake, claude, codex] : [claude, codex]);
