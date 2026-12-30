import { defineConfig } from 'vitest/config';

/** Tests never reach a provider, whatever the shell has set: with a key `createMemory()` would use it. */
export const NO_KEYS = { OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '', VOYAGE_API_KEY: '' };

/** The last one fails a run in which a law of docs/laws.json was not held. */
export const REPORTERS = [
  'default',
  ...(process.env.GITHUB_ACTIONS ? ['github-actions'] : []),
  './src/__tests__/property/law-index.ts',
];

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    env: NO_KEYS,
    include: ['src/**/*.test.ts'],
    reporters: REPORTERS,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.ts'],
      exclude: [
        'bin/**',
        'benchmarks/**',
        'dist/**',
        'docs/**',
        'evals/**',
        'examples/**',
        'scripts/**',
        'src/**/*.test.ts',
        'src/**/__tests__/**',
        'src/index.ts',
        'src/server/index.ts',
        'src/contracts/async-storage.ts',
        'src/contracts/embedding.ts',
        'src/contracts/storage.ts',
        'src/adapters/postgres/**',
        'src/embeddings/openai.ts',
        'src/embeddings/voyage.ts',
      ],
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 70,
        statements: 80,
      },
    },
  },
});
