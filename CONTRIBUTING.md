# Contributing to memory-layer

## Development Setup

```bash
git clone <repo-url>
cd memory-layer
npm install
npm test
```

Requires Node 20+.

## Project Structure

```
src/
  contracts/    Type definitions and interfaces (StorageAdapter, policies, etc.)
  core/         Business logic (manager, orchestrator, context, monitor, runtime)
  adapters/     Storage implementations (sqlite, memory)
  integrations/ Protocol adapters (MCP, middleware, Claude/OpenAI tools)
  summarizers/  Compaction providers (Claude, OpenAI, extractive)
  __tests__/    All test files
examples/       Integration pattern examples
evals/          Evaluation scripts
benchmarks/     Performance benchmarks
scripts/        Export/import utilities
```

## Running Tests

```bash
npm test              # Run all tests once
npm run test:watch    # Watch mode
npm run lint          # Type check without emitting
npm run eval:gate     # Evals (enforced)
```

The property tests draw new cases every day in CI (`PROPERTY_SEED=today`). A red run prints the seed:
run the same test again with `PROPERTY_SEED=<that number>`.

Every code block of README.md and docs/BELIEF.md runs in `src/__tests__/docs.test.ts`, and must print
what the page says it prints. docs/laws.json names the tests that hold each law; the suite fails when
one of them does not run. After adding, renaming or removing such a test, run the whole suite once with
`UPDATE_LAWS=1`.

The gates that CI runs beside the tests:

```bash
npm run test:property          # the property tests
npm run test:models            # what runs at once, at small bounds
npm run gate:budget            # code lines per directory, against scripts/code-budget.json
npm run gate:laws              # docs/laws.json and docs/LAWS.md
npm run gate:rows              # database work per operation at a small size
npm run gate:infection         # one false sentence, corrected once, in a small memory
npm run gate:experience-report # docs/EXPERIENCE_COMPILER.md against the result files
npm run demo:past -- --small   # the demo, small
```

## Adding a New Storage Adapter

1. Implement the `StorageAdapter` interface from `src/contracts/storage.ts`
2. Run the adapter conformance test harness against your implementation
3. Add an example showing setup
4. Export from `src/index.ts`

## Adding a New Summarizer or Extractor

1. Implement the `Summarizer` or `Extractor` type from `src/core/orchestrator.ts` / `src/core/extractor.ts`
2. Use dynamic imports for any SDK dependencies (keep them as optional peer deps)
3. Add tests with mocked SDK responses
4. Export from `src/index.ts`

## Code Style

- TypeScript strict mode
- Factory functions over classes
- Composition over inheritance
- Optional peer dependencies with dynamic imports for provider SDKs
- All new features need tests

## Commit Messages

Use conventional commits: `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`

## Pull Requests

- Include tests for new functionality
- Ensure `npm run lint && npm test && npm run build` passes
- Update README if adding user-facing features
