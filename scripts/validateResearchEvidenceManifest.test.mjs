import assert from "node:assert/strict";
import { test } from "node:test";

import { validateResearchEvidenceManifest } from "./validateResearchEvidenceManifest.mjs";

const sha = "a".repeat(64);

function validManifest() {
  return {
    schemaVersion: 1,
    kind: "RESEARCH_EVIDENCE_MANIFEST",
    diagnosticOnly: true,
    run: {
      command: "npm run research:tw",
      startedAt: "2026-12-10T00:00:00.000Z",
      finishedAt: "2026-12-10T00:01:00.000Z",
      gitCommit: "b".repeat(40),
      gitDirty: false,
      nodeVersion: "v22.0.0",
    },
    inputs: [{ role: "ohlcv-export", path: "data/ohlcv.json", sha256: sha, byteCount: 10 }],
    parameters: { lookback: 20 },
    artifacts: [
      { filename: "mms_per_symbol_logistic_challenger_v1.json", sha256: sha, byteCount: 5 },
      { filename: "tw_strategy_research_study_v1.json", sha256: sha, byteCount: 5 },
    ],
  };
}

test("accepts a valid manifest", () => {
  assert.deepEqual(validateResearchEvidenceManifest(validManifest()), []);
});

test("rejects unknown schemaVersion and missing diagnosticOnly", () => {
  const manifest = validManifest();
  manifest.schemaVersion = 2;
  manifest.diagnosticOnly = false;
  const errors = validateResearchEvidenceManifest(manifest);
  assert.ok(errors.some((e) => e.includes("schemaVersion")));
  assert.ok(errors.some((e) => e.includes("diagnosticOnly")));
});

test("rejects absolute input paths and bad digests", () => {
  const manifest = validManifest();
  manifest.inputs[0].path = "/home/user/data.json";
  manifest.artifacts[0].sha256 = "xyz";
  const errors = validateResearchEvidenceManifest(manifest);
  assert.ok(errors.some((e) => e.includes("repo-relative")));
  assert.ok(errors.some((e) => e.includes("sha256")));
});

test("rejects unsorted artifacts and short gitCommit", () => {
  const manifest = validManifest();
  manifest.artifacts.reverse();
  manifest.run.gitCommit = "abc123";
  const errors = validateResearchEvidenceManifest(manifest);
  assert.ok(errors.some((e) => e.includes("sorted")));
  assert.ok(errors.some((e) => e.includes("gitCommit")));
});
