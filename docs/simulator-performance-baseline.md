# Simulator Performance Baseline (post-#39)

Baseline record for the strategy-simulator temporal challenger tests after
#39 (`832ab79`, kernel hot-path fixes: standardized inputs computed once
per logistic fit, int32 SHA-256, memoized `isCanonicalIsoDate`, shared
default-fixture replays). Before #39 the temporal test files took
40-200s each and hit their per-test timeouts under load; no timeout was
raised and no assertion removed to get here.

## Baseline measurement

Measured 2026-12-16 at `832ab79` on the agent VM (shared CPU, Node
v24.22.1; CI runs Node 22, so treat absolute seconds as
machine-relative and the ratios below as the durable part):

```sh
npx vitest run packages/strategy-simulator/src/*Temporal.test.ts
```

| Run | Files | Tests | Wall | Vitest duration |
|---|---|---|---|---|
| 1 | 8 passed | 33 passed | 89.1s | 87.69s |
| 2 | 8 passed | 33 passed | 87.0s | 84.92s |

Slowest single tests observed were about 9.4s (cutoff-refit isolation)
and 8.0s (as-of isolation replay), well under the explicit 30-90s
per-test timeouts in the temporal files. Full `npm run verify` on the
same machine took 177.6s wall (exit 0; script tests 83/83).

## Regression thresholds

Investigate as a hot-path regression (profile before touching
timeouts; raising a timeout is not a fix) when any of these holds on a
comparable machine:

- The 8-file temporal suite exceeds **150s wall** (about 1.7x the
  baseline above), or
- any single temporal test exceeds **20s** (about 2x the slowest baseline test, before the 30s timeouts start firing), or
- `npm run verify` wall time grows by more than **50%** against the
  last recorded baseline without an added test surface explaining it.

Re-measure and update this table when a change intentionally moves the
baseline (new temporal challenger, fixture size change, kernel
optimization), recording commit, Node version, and machine class so
the next comparison stays honest. Determinism is part of the baseline:
`normalizedResultSha256` values must not move when only performance
changes.
