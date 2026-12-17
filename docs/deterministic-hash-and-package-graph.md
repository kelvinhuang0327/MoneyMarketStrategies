# Deterministic Hash Coverage, Hot Paths, and Package Graph (M6+M7+M12)

Audit at `c5af127` (2026-12-16), with the fixes that fell out of it.
Counts below are production call sites (`packages/*/src/*.ts` and
`scripts/*.mjs`, tests excluded): `hashValue(` 74, `createHash("sha256")`
35, `normalizedResultSha256: hashValue(...)` producers 28.

## M6 — which hashes are verified, which are only produced

### Verified (recomputed and compared, fail-closed)

| Path | What is recomputed |
|---|---|
| `scripts/verifyResearchEvidenceManifest.mjs` | Every manifest artifact's SHA-256 and byte count |
| `packages/experiment-registry/src/evidenceAttachment.ts` | `normalizedEvidenceSha256` from the evidence body |
| `packages/experiment-registry/src/ledger.ts` | Each ledger `eventHash` (payload, sequence, identity, type) |
| Pinned input files | Legacy managed inputs, cross-symbol / zscore / win-rate-selector historical inputs, forward-data provenance vs fresh bytes, historical-action locked source/corporate-action hashes, cost-covered plan/input/CSV pins, `research:tw --expected-sha256` |
| Internal consistency (equality, not recomputation) | Scaler/model/split `rowIdentitySha256`, threshold/final-test partition hashes, challenger-vs-control group hashes |
| The primitive itself | Pure-JS SHA-256 vs `node:crypto` over padding-boundary and 1–4-byte UTF-8 table cases (`determinism.test.ts`) |

### Produced only / format only (not recomputed by any consumer)

| Path | Gap |
|---|---|
| `normalizedResultSha256` (28 producers) | Consumers check non-blank or 64-hex format only (`contracts` result reader, walk-forward stability gate). The normalized body is never rehashed, so a tampered body carrying the original hash passes. `contracts` cannot recompute it: it is a leaf package and the normalized body is not the contract input. Recomputation belongs in `strategy-simulator`/`research-kernel` next to each producer, or in the manifest verifier over whole artifacts (which already covers files on disk). |
| Evidence partition hashes (`datasetSha256`, `featureRowsSha256`, training/validation/final-test row hashes) | Equality-checked between components; the source rows are not available to a downstream consumer, so nobody recomputes them from rows. |
| `inputSha256` / `sourceSha256` in paper-trading reports | Recorded for provenance; only the cost-covered resume paths compare them on re-entry. |
| `inspect:research-run` SAME/DIFFERENT | Exact file-hash comparison between two runs, explicitly not verified against a manifest (see README). |
| Provenance references in the result contract | Hashes copied through; only some are checked non-blank. |
| Duplicate canonicalizers in `fundamentalSnapshots.ts` (`stable`) and `financialDerivationAdapter.ts` (`canonical`) | Identity comparison only, never hashed. They sort keys with `localeCompare` and treat `undefined`/`NaN` differently from `canonicalStringify`, so "same content" means something slightly different there. Unifying them changes conflict-detection semantics and needs its own decision. |

### Fixed in this audit: lossy canonicalization collisions

`canonicalize` dropped whatever JSON cannot see, so distinct values
collided on one hash: a `Date`, a `Map`, a `Set`, a symbol-keyed record
and `{}` all hashed as `"{}"`; a sparse array hashed as if its holes
were `null`; a circular structure crashed with a stack overflow instead
of failing closed. Hash inputs must now be JSON-shaped (plain objects,
dense arrays, finite numbers); anything else fails closed at any depth.
Hashes of plain JSON values are unchanged, and shared non-circular
references still hash by value. Table-driven cases are in
`packages/research-kernel/src/determinism.test.ts`.

## M7 — next hot paths, ranked by measured share

Profile: one return-hurdle temporal replay (520 rows × 2 symbols,
4 cutoffs, the slowest test file) under `node --cpu-prof`, plus a full
Vitest run's per-file durations (86 files; strategy-simulator 74% of
summed test time, paper-trading 20%, the eight `*Temporal` files alone
about 73%).

| Rank | Hot path | Measured share | Fix / design | Expected gain |
|---|---|---|---|---|
| 1 | `fitLogisticRegression` + `dot` + `sigmoid` (2500 fixed iterations, per-row function calls, gradient reallocated per iteration) | 63% of replay | **Done**: flat `Float64Array` inputs/targets/observation weights, inlined dot/sigmoid, reused gradient buffer, identical summation order | Replay median 5186ms → 2293ms (−56%) together with rank 2; `normalizedResultSha256` bit-identical |
| 2 | Hash path: `utf8Bytes` per-byte `push`, then pure-JS SHA-256, `canonicalize` deep copy | ~20% of replay (utf8 8.2%, sha256 5.4%, canonicalize 4.1%) | **Done** for utf8: `TextEncoder` (byte-identical on canonical JSON text, manual encoder kept as fallback). Remaining: streaming canonical stringify without the deep copy; avoid double-hashing payloads already covered by a sub-hash inside `normalized` | utf8 share → ~1%; streaming canonicalize is the next ~4–8% |
| 3 | `sessionRunner` / `historicalBaseline` CLI tests spawn `npm run paper:*`, which rebuilds paper-trading (`tsc -b`) on every spawn | Two slowest paper-trading files (~15% of summed test time under load) | Build once (global setup or reuse `verify`'s build) and invoke `dist/*.js` directly in CLI tests | Most of those two files' wall time |
| 4 | Determinism/isolation tests recompute full temporal replays | By design (that is what they assert) | Share fixtures only where the assertion allows (already done for default-fixture readers in #39); do not cut iterations or fixture size, which would move accepted numbers | — |
| 5 | `canonicalize` key sorting per object | Included in rank 2 | Cache sorted key lists per object shape if streaming stringify is not enough | Small |

Determinism is the constraint on every row: a faster path that moves
any `normalizedResultSha256` is a semantics change, not an optimization.

## M12 — seven-package dependency direction

Production graph (all edges declared in `package.json`; no cycles, no
relative imports leaving a package, no `node:` imports outside the IO
layer):

```
contracts            (leaf)
research-kernel      (leaf)
execution-gateway    (leaf)
experiment-registry  -> contracts, research-kernel
strategy-simulator   -> research-kernel
research-runner      -> contracts, experiment-registry, research-kernel
paper-trading        -> execution-gateway        (only IO layer)
scripts/             -> any package (composition root)
```

Gaps found, and what now guards them
(`scripts/checkPackageDependencyDirection.mjs`, run by
`test:scripts`; `node scripts/checkPackageDependencyDirection.mjs`
prints the graph):

- Root `tsconfig.json` referenced only 5 of 7 packages (missing
  `experiment-registry`, `research-runner`) and
  `experiment-registry/tsconfig.json` had no references despite two
  declared dependencies. Both fixed; the guard now requires root
  references = all seven and per-package references = allowed deps.
- Nothing enforced direction: the Vitest alias map resolves every
  `@mms/*` name for every test file, so an upward import compiles and
  passes. The guard pins the allowed graph in one table and checks
  `package.json` deps, tsconfig references, root build order
  (topological), the Vitest alias list, production imports, test
  imports, relative-import escapes, self/unknown packages, and `node:`
  imports in the six pure packages.
- Three test files import upward against the production direction
  (`contracts` result test → kernel + simulator; two kernel temporal
  tests → simulator). They are listed as exact test-only exceptions;
  a stale exception fails the guard, so the list can only shrink.
  Moving each test to the topmost package it imports removes its entry.
