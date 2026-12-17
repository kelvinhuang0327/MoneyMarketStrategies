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

## Completeness and path-hygiene audit (2026-12-16, after #39)

Manifest production, sampled at `832ab79`:

| Surface | Result |
|---|---|
| `research:tw` canonical mode | writes manifest listing the 4 canonical artifacts |
| `research:tw` non-canonical modes | 8/8 write a manifest listing exactly their own artifacts |
| Tracked `outputs/retraining/` datasets | 4/4 CSVs have a sibling `.manifest.json`; 4/4 recorded `csvSha256` values match the tracked CSV bytes |

So every research-run mode (9/9) and every tracked retraining dataset
(4/4) carries its manifest. Other entry points (paper-trading session
runners, cost-covered experiments) keep their own provenance records and
are outside this manifest's scope; that boundary is unchanged.

Path hygiene, same audit: the tracked-file home-path guard
(`scripts/legacyResearchInputs.test.mjs`) covers the whole tracked
surface except historical provenance records. Residual absolute home
paths exist only inside the excluded classes, by design:

| Excluded class | Files with a home path | Disposition |
|---|---|---|
| `.ai/` agent context | 3 | pending owner decision (M8); not touched here |
| `data/` historical provenance | 3 | original paths are the provenance record; keep |
| `packages/*/experiments`, `packages/*/fixtures` | 4 | historical run records; keep |
| `scripts/*.test.mjs` fixtures | 2 | deliberate guard/validator fixtures; keep |
| Guarded surface (everything else) | 0 | — |

The audit also closed the spelling gaps the guard and this manifest's
validator shared: home paths written without a `Users`/`home` segment
(tilde, home environment variables), the root account's home, Windows
drive/rooted/UNC forms, and backslash traversal were accepted by the
validator on a POSIX host (where `path.isAbsolute` cannot see them) and
unscanned by the guard. Both now reject/scan the whole class, including
home paths embedded in `run.command`, `parameters`, and input roles,
with table-driven tests for every spelling.

## Fail-closed drill and inspector integration (2026-12-16, M2+M4)

The mismatch drill now covers the whole tamper class table-driven in
`scripts/verifyResearchEvidenceManifest.test.mjs`: byte flip at equal
length, truncation, appended byte, emptied file, missing file, a
directory in place of the artifact, edited manifest digest, and edited
byte count all report `MISMATCH`/`MISSING`, and the verifier CLI exits
0 only on a full `MATCH` (1 on mismatch/invalid, 2 on usage). The drill
found one real hole: an artifact replaced by a symlink to identical
bytes outside the run directory reported `MATCH`, because the verifier
followed the link. The verifier now requires every artifact and input
to be a regular file in place (`lstat`, matching the inspector's
canonical-artifact rule); a symlink, directory, or device is `MISMATCH`
even when its target bytes hash correctly.

Run inspection and comparison (`npm run inspect:research-run`) are now
integrated with the manifest instead of hashing current bytes alone:

| Manifest state | Inspector status | CLI exit |
|---|---|---|
| No manifest (pre-automatic-writing run) | `ABSENT` | 0 |
| Lists exactly the 4 canonical artifacts, all digests match | `MATCH` (+ `gitCommit`/`gitDirty`) | 0 |
| Digest mismatch, or canonical artifact omitted, or extra artifact listed | `MISMATCH` | 1 |
| Non-regular file, invalid JSON, or schema-invalid | `INVALID` | 1 |

The report is always printed as evidence; only the exit code fails
closed. Comparison additionally reports each side's manifest status and
a descriptive `Manifest Content Status` (`SAME`/`DIFFERENT`/`ABSENT`) —
two runs of identical artifacts normally have `DIFFERENT` manifests
because run timestamps differ, so that line describes provenance, not
quality. In particular, two directories tampered to identical bytes
still compare `SAME` per artifact but now fail the CLI with both
manifests `MISMATCH`.
