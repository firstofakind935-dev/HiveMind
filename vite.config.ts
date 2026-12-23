import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  root: 'ui',
  plugins: [react()],
  build: { outDir: '../dist/ui', emptyOutDir: true },
  test: { root: '.', include: ['test/**/*.test.ts'], testTimeout: 30_000, hookTimeout: 30_000 },
});
