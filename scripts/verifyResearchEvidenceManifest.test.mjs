import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { verifyResearchEvidenceManifest } from "./verifyResearchEvidenceManifest.mjs";

function digestEntry(filename, content) {
  const bytes = Buffer.from(content);
  return {
    filename,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    byteCount: bytes.length,
  };
}

function manifestFor(artifacts) {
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
    inputs: [],
    parameters: {},
    artifacts,
  };
}

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), "mms-manifest-verify-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("reports MATCH when artifact bytes are unchanged", () => {
  withTempDir((dir) => {
    writeFileSync(path.join(dir, "a.json"), '{"x":1}\n');
    const manifest = manifestFor([digestEntry("a.json", '{"x":1}\n')]);
    const { errors, results } = verifyResearchEvidenceManifest(manifest, dir);
    assert.deepEqual(errors, []);
    assert.deepEqual(results.map((r) => r.status), ["MATCH"]);
  });
});

test("reports MISMATCH after tampering and MISSING for absent files", () => {
  withTempDir((dir) => {
    writeFileSync(path.join(dir, "a.json"), "tampered");
    const manifest = manifestFor([
      digestEntry("a.json", "original"),
      digestEntry("b.json", "gone"),
    ]);
    const { errors, results } = verifyResearchEvidenceManifest(manifest, dir);
    assert.deepEqual(errors, []);
    assert.deepEqual(results.map((r) => r.status), ["MISMATCH", "MISSING"]);
  });
});

test("fails closed on schema-invalid manifest", () => {
  withTempDir((dir) => {
    const manifest = manifestFor([digestEntry("a.json", "x")]);
    manifest.schemaVersion = 2;
    const { errors, results } = verifyResearchEvidenceManifest(manifest, dir);
    assert.ok(errors.some((e) => e.includes("schemaVersion")));
    assert.deepEqual(results, []);
  });
});
