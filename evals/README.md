# Evals

These scripts provide simple repeatable checks for memory behavior.

Run them after building:

```bash
npm run build
npm run eval:retrieval
```

Current evals:

- `agent-life/`: years of simulated work with known truth, against simple baselines: how often memory is worse than none, how long a false belief survives, what compaction leaves; see `agent-life/README.md` and `agent-life/team/README.md`
- `retrieval-quality.mjs`: mean reciprocal rank over 102 cases, with a gate
- `scenario-evals.mjs`: runs continuity scenarios for retrieval, bootstrap, unresolved work, and temporal recall
- `experience/`: benchmarks, demo and results for the Experience Compiler; see `docs/EXPERIENCE_COMPILER.md`
- `infection/`: one false sentence spread over eight agents, corrected once; what still says it, and what brings it back
- `memory-quality/index.mjs`: runs the full memory-quality harness covering retention, contradictions, false memories, fidelity, and long-horizon behavior

Nineteen metrics of `memory-quality` graded themselves: the evaluation did the work of the library, or could
not fail. They are measured again in `memory-quality/remeasured.mjs`, and both values are printed side by side
against the same threshold. Four of the new values miss it:

| Metric | Old | New | Threshold |
|---|---|---|---|
| contradictionResolutionAccuracy | 1 | 0 | at least 0.85 |
| falseMemoryRate | 0 | 1 | at most 0.05 |
| graphReportTokenBudget | 1 | 0 | at least 0.9 |
| reflectSourceAttribution | 1 | 0.093 | at least 0.9 |

In words: "Data is stored in plaintext" is stored beside "Data must be encrypted at rest", and nothing marks
the clash. When the model's summary contains something nobody said, it is kept out of the facts but shown as the current objective.

Two of the old values miss their threshold by decision since facts are admitted by who said them:
`contradictionResolutionAccuracy` (1, now 0) wants a person's plain contradiction kept out, and
`postMaintenanceFidelityScore` (1, now 0.667) wants a trusted fact demoted because it is old. Both evaluations
are unchanged. They are printed as known regressions, and `--enforce` holds them to the recorded value.

`--enforce` still decides on the old values, and fails when a new one gets worse than recorded in
`memory-quality/baseline.json`. Three of the four above are at the worst possible score, so for them this cannot
happen: `--enforce` protects nothing there until they get better and the better value is recorded.
`node --test evals/memory-quality/remeasured.test.mjs` checks that a library which finds no facts fails
`updateCorrectnessRate` and `contradictionResolutionAccuracy`, that plain denials ("must not") pass
the latter, and that this table holds what is recorded.
