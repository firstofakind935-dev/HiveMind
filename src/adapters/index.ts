import type { AiAdapter } from './types.js';
import { claude } from './claude.js';
import { codex } from './codex.js';
import { fake } from './fake.js';

export const adapters = (withFake = process.env.HIVEMIND_FAKE_AI === '1'): AiAdapter[] => (withFake ? [fake, claude, codex] : [claude, codex]);
