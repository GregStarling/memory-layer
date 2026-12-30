import { defineConfig } from 'vitest/config';

import { NO_KEYS, REPORTERS } from './vitest.config.js';

/**
 * Postgres behavioral coverage config (plan item 5.3, decision D5).
 *
 * The DEFAULT test job (vitest.config.ts) has no Postgres, so it EXCLUDES
 * src/adapters/postgres/** from coverage — measuring it there would report a
 * misleading ~0%. Real pg coverage is measured HERE instead, and this config is
 * run by the `postgres-integration` CI job (which stands up a pgvector service
 * and sets POSTGRES_TEST_URL). See the npm script + CI step owned by the Wiring
 * worker.
 *
 * Local behavior: without POSTGRES_TEST_URL every suite below collects as
 * SKIPPED (the pg leg of each parameterized `describe.each` / the pg `it`s guard
 * on POSTGRES_ENABLED). Run `vitest run --config vitest.postgres.config.ts`
 * (no --coverage) to confirm clean collection locally. Coverage thresholds are
 * only enforced when the CI step passes --coverage, i.e. only where pg is live.
 */
export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    env: NO_KEYS,
    reporters: REPORTERS,
    // EVERY pg-gated suite, exactly once. This config is the single source of
    // truth for what the postgres-integration job executes (test:postgres runs
    // it), so omitting a file here means its pg leg runs NOWHERE:
    //  - integration + conformance + parity: run against real pg since Phase 3;
    //  - replay-equivalence, event-integrity-conformance, cursor-conformance:
    //    the three Phase 2 (4.3.0) release-gating verification suites — their
    //    pg legs had never executed in CI until Phase 5 added them here;
    //  - temporal-replay-equivalence: the Phase 5 seeded-PRNG property test
    //    (distinct from the Phase 2 replay-equivalence gate above);
    //  - concurrency/**: the pg-only race tier (5.4);
    //  - property/**: the differential harness and laws over all three adapters;
    //  - model/**: the models, and every order of two calls on real connections;
    //  - upgrade/**: databases written by earlier releases.
    include: [
      'src/__tests__/postgres-integration.test.ts',
      'src/__tests__/adapter-conformance.test.ts',
      'src/__tests__/postgres-phase3-parity.test.ts',
      'src/__tests__/postgres-migrations.test.ts',
      'src/__tests__/postgres-new-members.test.ts',
      'src/__tests__/postgres-indexes.test.ts',
      'src/__tests__/postgres-belief.test.ts',
      'src/__tests__/belief-correct.test.ts',
      'src/__tests__/infection.test.ts',
      'src/__tests__/divided-facts.test.ts',
      'src/__tests__/demo.test.ts',
      'src/__tests__/counterexamples/adapters.test.ts',
      'src/__tests__/counterexamples/admission.test.ts',
      'src/__tests__/counterexamples/carriers.test.ts',
      'src/__tests__/counterexamples/correction-boundaries.test.ts',
      'src/__tests__/counterexamples/demo.test.ts',
      'src/__tests__/counterexamples/formation.test.ts',
      'src/__tests__/belief-why.test.ts',
      'src/__tests__/belief-branch.test.ts',
      'src/__tests__/belief-replay.test.ts',
      'src/__tests__/belief-bisect.test.ts',
      'src/__tests__/belief-smallest-change.test.ts',
      'src/__tests__/belief-receipts.test.ts',
      'src/__tests__/callbacks.test.ts',
      'src/__tests__/promises.test.ts',
      'src/__tests__/purity.test.ts',
      'src/__tests__/whole-changes.test.ts',
      'src/__tests__/counterexamples/past.test.ts',
      'src/__tests__/counterexamples/replay-causes.test.ts',
      'src/__tests__/counterexamples/postgres.test.ts',
      'src/__tests__/counterexamples/writers.test.ts',
      'src/__tests__/replay-equivalence.test.ts',
      'src/__tests__/event-integrity-conformance.test.ts',
      'src/__tests__/cursor-conformance.test.ts',
      'src/__tests__/temporal-replay-equivalence.test.ts',
      'src/__tests__/temporal-past.test.ts',
      'src/__tests__/recall.test.ts',
      'src/__tests__/replacements.test.ts',
      'src/__tests__/counterexamples/sentence-context.test.ts',
      'src/__tests__/counterexamples/summary-recovery.test.ts',
      'src/__tests__/statement-formation.test.ts',
      'src/__tests__/concurrency/**/*.concurrency.test.ts',
      'src/__tests__/property/**/*.test.ts',
      'src/__tests__/model/**/*.test.ts',
      'src/__tests__/upgrade/**/*.test.ts',
    ],
    coverage: {
      // Provider consistent with the main config (vitest.config.ts).
      provider: 'v8',
      reporter: ['text', 'lcov'],
      // Scope coverage to the pg adapter ONLY — this config exists to measure
      // exactly the code the default job cannot. Restrict to .ts: the bare
      // `**` glob pulled in schema.sql, which the coverage remapper tried to
      // parse as a module and crashed (RolldownError) on the first CI run.
      include: ['src/adapters/postgres/**/*.ts'],
      // Ratcheted from the first measured postgres-integration run
      // (CI run 29419443126, 2026-07-15): stmts 67.8 / branch 55.79 /
      // funcs 71.91 / lines 71.53 — thresholds pinned at measured − 5.
      // Raise these only from a newer measured run, never aspirationally.
      thresholds: {
        statements: 62,
        branches: 50,
        functions: 66,
        lines: 66,
      },
    },
  },
});
