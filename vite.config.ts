import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** QUEEN=all or QUEEN=mixed runs the same tests on the Rust engine. See test/queen/bridge.ts. */
const queen = { name: 'queen', enforce: 'pre' as const, resolveId(to: string, from?: string) {
  const name = /^\.\.\/src\/(.+)\.js$/.exec(to)?.[1];
  const file = join(process.cwd(), 'test', 'queen', `${name}.ts`);
  return name && from && /[\\/]test[\\/][\w.-]+\.ts$/.test(from) && existsSync(file) ? file : null;
} };

export default defineConfig({
  root: 'ui',
  plugins: [react(), ...(process.env.QUEEN ? [queen] : [])],
  build: { outDir: '../dist/ui', emptyOutDir: true },
  test: { root: '.', include: ['test/**/*.test.ts'], testTimeout: 60_000, hookTimeout: 30_000 },
});
