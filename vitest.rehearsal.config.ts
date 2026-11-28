import { defineConfig } from 'vitest/config';

// p7/rehearsal: the go-live day rehearsal runs only on its own scratch databases
// (tests/p7-rehearsal.check.ts). It is not part of `vitest run`: the shared
// kanei_crm_mvp_test database is never touched by it.
export default defineConfig({
  esbuild: { jsx: 'automatic' },
  test: {
    environment: 'node',
    include: ['tests/p7-rehearsal.check.ts', 'tests/p7-rehearsal-guard.check.ts'],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
    sequence: { concurrent: false }
  }
});
