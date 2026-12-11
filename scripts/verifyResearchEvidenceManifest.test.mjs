import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

function inputEntry(role, inputPath, content) {
  const bytes = Buffer.from(content);
  return {
    role,
    path: inputPath,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    byteCount: bytes.length,
  };
}

function manifestFor(artifacts, inputs = []) {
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
    inputs,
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
    const { errors, results, inputResults } = verifyResearchEvidenceManifest(
      manifest,
      dir,
      { repoRoot: dir },
    );
    assert.ok(errors.some((e) => e.includes("schemaVersion")));
    assert.deepEqual(results, []);
    assert.deepEqual(inputResults, []);
  });
});

test("re-checks input digests against repoRoot when opted in", () => {
  withTempDir((dir) => {
    mkdirSync(path.join(dir, "data"));
    writeFileSync(path.join(dir, "a.json"), '{"x":1}\n');
    writeFileSync(path.join(dir, "data", "in.csv"), "a,b\n1,2\n");
    writeFileSync(path.join(dir, "data", "drifted.csv"), "changed");
    const manifest = manifestFor(
      [digestEntry("a.json", '{"x":1}\n')],
      [
        inputEntry("drifted", "data/drifted.csv", "original"),
        inputEntry("gone", "data/gone.csv", "gone"),
        inputEntry("ohlcv-export", "data/in.csv", "a,b\n1,2\n"),
      ],
    );
    const { errors, results, inputResults } = verifyResearchEvidenceManifest(
      manifest,
      dir,
      { repoRoot: dir },
    );
    assert.deepEqual(errors, []);
    assert.deepEqual(results.map((r) => r.status), ["MATCH"]);
    assert.deepEqual(
      inputResults.map((r) => [r.role, r.path, r.status]),
      [
        ["drifted", "data/drifted.csv", "MISMATCH"],
        ["gone", "data/gone.csv", "MISSING"],
        ["ohlcv-export", "data/in.csv", "MATCH"],
      ],
    );
  });
});

test("does not re-check inputs without repoRoot (opt-in only)", () => {
  withTempDir((dir) => {
    writeFileSync(path.join(dir, "a.json"), "x");
    const manifest = manifestFor(
      [digestEntry("a.json", "x")],
      [inputEntry("ohlcv-export", "data/absent.csv", "y")],
    );
    const { errors, results, inputResults } =
      verifyResearchEvidenceManifest(manifest, dir);
    assert.deepEqual(errors, []);
    assert.deepEqual(results.map((r) => r.status), ["MATCH"]);
    assert.deepEqual(inputResults, []);
  });
});
