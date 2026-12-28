# MoneyMarketStrategies

MoneyMarketStrategies is an auditable strategy-research and personal
decision-context platform. It is not a second general ETF information portal.

The project is beginning as a TypeScript modular monolith. Its initial package
map is deliberately small:

- `@mms/contracts` holds minimal shared identity and diagnostic-mode contracts.
- `@mms/research-kernel` is the boundary for deterministic quantitative
  research code.
- `@mms/experiment-registry` records immutable diagnostic experiment evidence.
- `@mms/research-runner` coordinates deterministic research studies.
- `@mms/strategy-simulator` replays single-symbol, non-overlapping long/cash
  strategies against a cost-matched always-long benchmark.
- `@mms/execution-gateway` holds order-intent gateway contracts and durable
  orchestration code.
- `@mms/paper-trading` holds paper/research session and diagnostic code.

The current foundation is diagnostic-only and research-only. Historical replay
positions are research evidence, not current trading signals. The platform does
not provide investment advice or trading execution. No production database has
been selected, and the local bootstrap has no configured remote.

## Forward evidence status

Show, in a few lines of Chinese, whether the frozen strategies can be compared
yet, how old the forward data is, and which command to run next:

```sh
npm run build
npm run paper:status
npm run --silent paper:status -- --json --as-of 2026-12-25
```

The command reads checked-in evidence only: no network access, no file
changes. Without `--as-of` it uses today's date in Taipei. Data counts as
stale after more than five weekdays (national holidays are not subtracted).

| Exit code | Meaning |
| --- | --- |
| 0 | Evidence is fresh and sufficient |
| 1 | Evidence could not be read, or an argument is invalid |
| 2 | Evidence is fresh but insufficient |
| 3 | Data is stale, whether or not it is sufficient |
| 4 | Compiled report is missing or older than its source; run `npm run build` first |

The `歷史回測` line says whether the strategies now under forward observation made
or lost money historically after costs. It comes from the selection result below.
The last lines give the luck check of the currently selected candidate.

## Cost-gated strategy selection

```sh
npm run paper:select-cost-gated
```

A new strategy must have made money historically after costs before it enters
forward observation; the ones already there are unchanged. The rules, the 12
candidates and the data cutoff are fixed in
`packages/paper-trading/cost-gated-selection-protocol-v1.json`, committed before
any candidate ran and pinned by hash; the command takes no options. All of these
must hold: net P&L above 0, at least 3 symbols positive, at least 20 completed
trades, and a better net result than holding the same exposure.

The result is `packages/paper-trading/cost-gated-selection-v1.json`.
`NO_CANDIDATE` is a normal outcome (exit code 0) and never relaxes the rules. A
selected candidate does not start a forward batch, and passing on already-seen
history is not evidence that a strategy works.

## Luck check and the forward gate

```sh
npm run paper:luck-check            # a few seconds
npm run paper:luck-check:calibrate  # about a minute, synthetic data only
```

The best of 12 candidates looks good by luck alone. The luck check resamples the
daily excess over holding (White reality check, stationary bootstrap) and passes
only when that luck explains the advantage less than 5% of the time. The method,
seed and accepted calibration range are fixed in
`packages/paper-trading/luck-check-protocol-v1.json`, committed before any
result; the real result is refused unless the calibration was accepted. The
current candidate did not pass: see `packages/paper-trading/luck-check-v1.json`.

`npm run paper:update-forward-evidence` starts only if every strategy in
`FORWARD_STRATEGY_REGISTRY` (`src/forwardStrategyAdmission.ts`) either is one of
the two that began before this check existed, both of which lost money
historically, or points to a hash-pinned luck-check result that passed the cost
gates and the luck check. To add a strategy, register its result file there.

## Cash dividends in the hold comparison

```sh
npm run paper:fetch-dividends          # TWSE, 7 requests, about half a minute
npm run paper:compare-dividends        # add -- --json for JSON
```

The selection above ignores cash dividends on both sides. The comparison repeats
it for the already selected candidate and shows every symbol without and with
dividends. The rules (held at the close before the ex date, pre-tax, not
reinvested) are fixed in
`packages/paper-trading/cash-dividend-comparison-protocol-v1.json`, committed
before any dividend code; nothing is re-selected and no gate changes.

Only the fetch command uses the network. It writes
`data/market/twse-ex-dividend-v1/dividends.json` once and makes no request when a
valid file exists. Without that file the comparison says `還沒有資料`. A missing
symbol, a duplicate, an unexpected format, or a disagreement with the price file
or the 0050 fund record stops it before any number with dividends is shown. The
JSON form of the TWSE table could not be checked in advance; the protocol lists
what was confirmed and what is assumed.

## Prediction result inspector

Inspect an already-validated prediction/retraining artifact with the existing
full report:

```sh
npm run inspect:prediction-result -- --artifact <path>
```

Use the optional `--summary` flag for concise deterministic triage while
preserving validation and diagnostic-only guardrails:

```sh
npm run inspect:prediction-result -- --artifact <path> --summary
```

## Research run producer

Produce the normal no-mode Taiwan strategy research run with:

```sh
npm run research:tw
```

For the invocation above, the default output directory is
`outputs/mms-tw-strategy-research-run-v1`, resolved under the repository root.

To choose an output directory explicitly:

```sh
npm run research:tw -- --out-dir <path>
```

The runner creates the selected directory as needed and writes the existing
four canonical artifacts as sibling files in it. Use that same selected
directory with the read-only inspector:

```sh
npm run inspect:research-run -- --run-dir <same-selected-directory>
```

`--out-dir` selects a location for the run; this documentation does not make
any specific directory a new durable or canonical artifact authority.

## Research run inspector

Inspect a completed `research:tw` output directory with the read-only run
inspector:

```sh
npm run inspect:research-run -- --run-dir <research-output-directory>
```

To compare two completed runs:

```sh
npm run inspect:research-run -- \
  --run-dir <primary-run> \
  --compare-to <comparison-run>
```

Both runs must contain the existing four canonical `research:tw` artifacts.
`SAME` and `DIFFERENT` refer only to exact file-content SHA-256 hashes
computed locally. When a run carries its evidence manifest, the inspector
also verifies it against the artifacts on disk (`MATCH` / `MISMATCH` /
`INVALID`; a present-but-unverified manifest makes the CLI exit non-zero,
while an absent manifest is normal for older runs). The prediction-result
sections reuse the existing validated summaries. The comparison does not
declare one run better than the other.

## Development

Requires Node.js 22 (see `.nvmrc`; `package.json` allows `>=20.19.0`).

```sh
npm ci
npm run verify
```

`verify` runs, in order: `lint` (ESLint over `packages` and
`vitest.config.ts`), `build` (all seven workspaces), `typecheck` (all
workspaces), `test` (Vitest over `packages/*/src/**/*.test.ts`), and
`test:scripts` (Node's test runner over `scripts/*.test.mjs`; it runs after
`build` because some script tests import the built workspace packages). The
individual scripts (`npm run lint`, `npm run build`, `npm run typecheck`,
`npm test`, `npm run test:scripts`) can also be run on their own.

CI (`.github/workflows/ci.yml`) runs the same gate: on pushes to `main` and
on pull requests it checks out the repository, sets up Node.js 22 with npm
caching, runs `npm ci`, then `npm run verify`, with read-only repository
permissions.

## Documentation index

- [docs/research-evidence-manifest.md](docs/research-evidence-manifest.md) —
  implemented per-run evidence manifest (writer, validator, verifier; every
  `research:tw` mode writes one automatically) recording producing commit,
  inputs, parameters, and artifact digests, with the latest completeness
  and path-hygiene audit.
- [docs/simulator-performance-baseline.md](docs/simulator-performance-baseline.md) —
  post-#39 simulator temporal-test performance baseline and the regression
  thresholds that trigger a hot-path investigation.
- [docs/deterministic-hash-and-package-graph.md](docs/deterministic-hash-and-package-graph.md) —
  which deterministic hashes are recomputed and verified vs only
  produced, the ranked hot-path profile after #39, and the
  seven-package dependency graph guarded by
  `scripts/checkPackageDependencyDirection.mjs`.
- [docs/research-conclusion-disclosure-template.md](docs/research-conclusion-disclosure-template.md) —
  template for writing up a research run with its guardrails, data, method,
  limitations, and bounded conclusion.

## Authority boundaries

Future legacy ports must read pinned Git objects, never the legacy current
working tree. The exact legacy source authority is:

- Repository: `Stock-Prediction-System` (sibling-workspace checkout;
  the default location is derived relative to this repository in
  `scripts/legacyResearchInputs.mjs`, never a hardcoded home path)
- Ref: `refs/remotes/origin/main`
- Commit: `2fc90673cd79b711108e3c7d92cbaa2b6dd461dc`
- Source: `src/lib/research/RealOhlcvRefit.ts`
- Source: `src/lib/research/RealOhlcvValidationProtocol.ts`

The research packages must remain deterministic and independent from UI,
database, and provider adapters. This foundation has no coupling to legacy
SQLite, `outputs/retraining`, runtime paths, or legacy worktree paths.

The next planned vertical slice is the **Research Evidence Kernel**. That
behavior is intentionally not implemented by this bootstrap.
