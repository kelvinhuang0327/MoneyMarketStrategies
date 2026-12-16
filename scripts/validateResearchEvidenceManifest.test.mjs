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

test("rejects every absolute/home path spelling in path fields", () => {
  const badPaths = [
    "/home/user/data.json",
    "/Users/user/data.json",
    "C:/Users/user/data.json",
    "C:\\Users\\user\\data.json",
    "C:data.json",
    "\\Users\\user\\data.json",
    "\\\\server\\share\\data.json",
    "~/data.json",
    "~\\data.json",
    "$HOME/data.json",
    "${HOME}/data.json",
    "%USERPROFILE%\\data.json",
    "data\\..\\secret.json",
    "data/../secret.json",
    "../secret.json",
    "data//data.json",
    "data/",
  ];
  for (const badPath of badPaths) {
    const manifest = validManifest();
    manifest.inputs[0].path = badPath;
    const errors = validateResearchEvidenceManifest(manifest);
    assert.ok(
      errors.some((e) => e.includes("repo-relative")),
      `expected rejection for ${JSON.stringify(badPath)}, got ${JSON.stringify(errors)}`,
    );
  }
  const badArtifact = validManifest();
  badArtifact.artifacts[0].filename = "C:\\Users\\user\\a.json";
  assert.ok(
    validateResearchEvidenceManifest(badArtifact).some((e) => e.includes("repo-relative")),
  );
});

test("rejects home paths embedded in command, parameters, and roles", () => {
  const cases = [
    (m) => { m.run.command = "node /Users/user/run.mjs"; },
    (m) => { m.run.command = "node C:\\Users\\user\\run.mjs"; },
    (m) => { m.parameters = { outDir: "~/outputs/run1" }; },
    (m) => { m.parameters = { nested: [{ cache: "$HOME/.cache" }] }; },
    (m) => { m.parameters = { win: "%USERPROFILE%\\outputs" }; },
    (m) => { m.inputs[0].role = "/home/user/input"; },
  ];
  for (const mutate of cases) {
    const manifest = validManifest();
    mutate(manifest);
    const errors = validateResearchEvidenceManifest(manifest);
    assert.ok(
      errors.some((e) => e.includes("must not contain an absolute or home path")),
      `expected embedded-path rejection, got ${JSON.stringify(errors)}`,
    );
  }
  // Repo-relative values and ordinary parameters stay valid.
  const ok = validManifest();
  ok.parameters = { outDir: "outputs/run1", note: "home crowd", symbol: "0056" };
  assert.deepEqual(validateResearchEvidenceManifest(ok), []);
});
