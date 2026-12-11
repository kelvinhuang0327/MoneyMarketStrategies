# Research Evidence Manifest — Design

> Status: a schema validator exists at
> `scripts/validateResearchEvidenceManifest.mjs`, an artifact digest
> verifier at `scripts/verifyResearchEvidenceManifest.mjs`, and a writer
> at `scripts/writeResearchEvidenceManifest.mjs` (all with tests).
> The canonical research run (`npm run research:tw`) now writes a manifest
> automatically after its four artifacts, and so does every non-canonical
> mode (the challenger variants, challenger-temporal, temporal robustness,
> and transaction-cost sensitivity), listing exactly that mode's own
> artifacts. Input-digest re-checking is implemented as an opt-in verifier
> mode (`--check-inputs [--repo-root <dir>]`, default repo root is the
> current directory); without it, only artifact digests are checked, as
> before. The Research Evidence Kernel remains unimplemented, as
> stated in the README.

## Problem

`npm run inspect:research-run -- --compare-to <dir>` reports `SAME` /
`DIFFERENT` from exact file-content SHA-256 hashes computed at inspection
time. That proves two directories hold identical bytes *now*; it does not
prove what produced them. A run directory today carries no self-describing
record of:

- which code revision and command produced the artifacts;
- which input datasets (and which versions/hashes of them) were consumed;
- which parameters were in effect;
- whether a file was modified after the run.

A manifest closes that gap without changing any research or simulator logic:
it is an additional, append-only record written next to the existing four
canonical artifacts.

## Canonical artifacts today

The inspector (`scripts/inspectTwResearchRun.mjs`) inventories exactly:

1. `tw_strategy_research_study_v1.json`
2. `tw_strategy_research_study_v1.md`
3. `mms_per_symbol_logistic_challenger_v1.json`
4. `mms_prediction_retraining_result_v1.json`

A manifest (`research_evidence_manifest_v1.json`) is a fifth sibling file.
The canonical run writes it automatically via
`writeResearchRunEvidenceManifest`: run record (command, start/finish,
git commit and dirty state, node version), the effective parameters, and
digests of the four artifacts. Inputs are recorded only when they are
worktree files inside this repository, so their digests cover the exact
bytes the run read; pinned-ref or external-repo inputs are omitted rather
than mis-hashed from the worktree. Because a re-run overwrites the four
artifacts, the automatic write replaces an existing manifest instead of
leaving stale digests; if the manifest cannot be written, the run fails
after writing artifacts rather than silently producing unevidenced output.
The manual writer (`npm run write:evidence-manifest -- --artifact-dir <dir>
--artifact <filename>... --command <cmd> [--input role=repo-relative-path...]
[--parameters-json <json>]`) hashes exact bytes, sorts inputs/artifacts,
validates against the schema, digest-verifies before an atomic write, and
refuses to overwrite an existing manifest without `--force`. Non-canonical
modes write the same manifest filename next to their own artifacts, with
`parameters.mode`, the effective cutoff dates (defaults recorded
explicitly), and — for cost sensitivity — the cost grid in place of the
scalar round-trip cost. Inspectors must keep treating a manifest's absence
as normal (runs predating automatic writing), not as an error.

## Proposed manifest fields

```jsonc
{
  "schemaVersion": 1,
  "kind": "RESEARCH_EVIDENCE_MANIFEST",
  "diagnosticOnly": true,
  "run": {
    "command": "npm run research:tw",
    "startedAt": "<ISO-8601 UTC>",
    "finishedAt": "<ISO-8601 UTC>",
    "gitCommit": "<full commit SHA of the producing checkout>",
    "gitDirty": false,
    "nodeVersion": "<process.version>"
  },
  "inputs": [
    {
      "role": "<e.g. ohlcv-export>",
      "path": "<repo-relative path, never an absolute local path>",
      "sha256": "<hex digest of exact file bytes>",
      "byteCount": 0
    }
  ],
  "parameters": {
    // Every effective parameter, after defaults are resolved.
    // Defaults must be recorded explicitly; "absent" must never mean
    // "whatever the default was that day".
  },
  "artifacts": [
    {
      "filename": "tw_strategy_research_study_v1.json",
      "sha256": "<hex digest of exact file bytes>",
      "byteCount": 0
    }
    // ... one entry per canonical artifact, sorted by filename
  ]
}
```

## Rules for a future implementation

1. **Hash exact bytes.** Digests cover the file bytes as written — no
   newline normalization, no JSON re-serialization. This matches the
   inspector's current SHA-256 semantics.
2. **No self-hash.** The manifest does not contain its own digest. If
   tamper-evidence for the manifest itself is ever needed, record its digest
   in the experiment registry, not inside the file.
3. **Deterministic ordering.** `inputs` and `artifacts` are sorted by
   path/filename so two equivalent runs diff cleanly.
4. **No secrets, no absolute paths.** Repo-relative paths only; never record
   environment variables, tokens, or home-directory paths.
5. **Diagnostic-only labelling.** `diagnosticOnly: true` is mandatory and
   must survive copying. A manifest is research evidence, not a trading
   signal and not investment advice.
6. **Fail closed on mismatch.** A verifier that finds a digest or byte-count
   mismatch reports `MISMATCH` per file; it must not silently re-hash and
   declare the run valid.
7. **Version, don't mutate.** Any field change bumps `schemaVersion` (and
   the filename suffix). Old manifests stay readable.

## Verification sketch (steps 1–4 implemented in `scripts/verifyResearchEvidenceManifest.mjs`)

1. Read the manifest; reject unknown `schemaVersion`.
2. For each `artifacts[]` entry, recompute SHA-256 and byte count of the
   sibling file; report `MATCH` / `MISMATCH` / `MISSING` per file.
3. Optionally re-check `inputs[]` digests against the current checkout and
   report drift separately from artifact integrity. Opt in with
   `--check-inputs` (repo root defaults to the current directory, override
   with `--repo-root <dir>`); each input reports
   `INPUT MATCH/MISMATCH/MISSING: <role> <path>` and any non-`MATCH` input
   makes the verifier exit non-zero. Input drift means the checkout's
   inputs no longer match what the run consumed — it does not by itself
   invalidate the artifacts.
4. Print `gitCommit` and `gitDirty` so a reader can reproduce the run from
   the pinned revision.

## Out of scope

- Signing / PKI, remote attestation, or a production database.
- Changing strategy, simulator, or cost-model logic.
- Declaring one run "better" than another — comparison stays descriptive.

See also: [research-conclusion-disclosure-template.md](research-conclusion-disclosure-template.md)
for how conclusions drawn from a run should be written up.
