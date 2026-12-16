import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { validateResearchEvidenceManifest } from "./validateResearchEvidenceManifest.mjs";
import { verifyResearchEvidenceManifest } from "./verifyResearchEvidenceManifest.mjs";
import {
  buildResearchEvidenceManifest,
  writeResearchEvidenceManifest,
  writeResearchRunEvidenceManifest,
} from "./writeResearchEvidenceManifest.mjs";

const run = {
  command: "npm run research:tw",
  startedAt: "2026-12-10T00:00:00.000Z",
  finishedAt: "2026-12-10T00:01:00.000Z",
  gitCommit: "b".repeat(40),
  gitDirty: false,
  nodeVersion: "v22.0.0",
};

function withDirs(fn) {
  const root = mkdtempSync(path.join(tmpdir(), "mms-manifest-write-"));
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function seed(root) {
  writeFileSync(path.join(root, "input.json"), '{"in":1}\n');
  writeFileSync(path.join(root, "b.json"), '{"b":2}\n');
  writeFileSync(path.join(root, "a.json"), '{"a":1}\n');
  return {
    run,
    repoRoot: root,
    artifactDir: root,
    inputs: [{ role: "ohlcv-export", path: "input.json" }],
    parameters: { lookback: 20 },
    artifactFilenames: ["b.json", "a.json"],
  };
}

test("writes a sorted manifest that validates and digest-verifies", () => {
  withDirs((root) => {
    const { manifest, outputPath } = writeResearchEvidenceManifest(seed(root));
    assert.equal(path.basename(outputPath), "research_evidence_manifest_v1.json");
    assert.deepEqual(manifest.artifacts.map((a) => a.filename), ["a.json", "b.json"]);
    const onDisk = JSON.parse(readFileSync(outputPath, "utf8"));
    assert.deepEqual(validateResearchEvidenceManifest(onDisk), []);
    const { errors, results } = verifyResearchEvidenceManifest(onDisk, root);
    assert.deepEqual(errors, []);
    assert.deepEqual(results.map((r) => r.status), ["MATCH", "MATCH"]);
  });
});

test("refuses to overwrite an existing manifest unless overwrite is set", () => {
  withDirs((root) => {
    writeResearchEvidenceManifest(seed(root));
    assert.throws(() => writeResearchEvidenceManifest(seed(root)), /already exists/);
    writeResearchEvidenceManifest({ ...seed(root), overwrite: true });
  });
});

test("fails closed on missing artifacts, traversal, and self-listing", () => {
  withDirs((root) => {
    const base = seed(root);
    assert.throws(
      () => buildResearchEvidenceManifest({ ...base, artifactFilenames: ["nope.json"] }),
      /ENOENT/,
    );
    assert.throws(
      () => buildResearchEvidenceManifest({ ...base, artifactFilenames: ["../a.json"] }),
      /without "\.\."/,
    );
    assert.throws(
      () =>
        buildResearchEvidenceManifest({
          ...base,
          inputs: [{ role: "x", path: "/etc/passwd" }],
        }),
      /relative path/,
    );
    assert.throws(
      () =>
        buildResearchEvidenceManifest({
          ...base,
          artifactFilenames: ["research_evidence_manifest_v1.json"],
        }),
      /no self-hash/,
    );
    assert.equal(existsSync(path.join(root, "research_evidence_manifest_v1.json")), false);
  });
});

test("fails closed on a schema-invalid run record", () => {
  withDirs((root) => {
    assert.throws(
      () =>
        buildResearchEvidenceManifest({
          ...seed(root),
          run: { ...run, gitCommit: "abc123" },
        }),
      /invalid manifest.*gitCommit/,
    );
  });
});

test("research run manifest fills the run record and replaces a stale manifest on re-run", () => {
  withDirs((root) => {
    writeFileSync(path.join(root, "input.json"), '{"in":1}\n');
    writeFileSync(path.join(root, "a.json"), '{"a":1}\n');
    const options = {
      artifactDir: root,
      artifactFilenames: ["a.json"],
      command: "npm run research:tw",
      startedAt: "2026-12-10T00:00:00.000Z",
      inputs: [{ role: "ohlcv-export", path: "input.json" }],
      parameters: { dataEndDate: "2026-08-11" },
      repoRoot: root,
      finishedAt: "2026-12-10T00:01:00.000Z",
      gitCommit: "b".repeat(40),
      gitDirty: true,
      nodeVersion: "v22.0.0",
    };
    const first = writeResearchRunEvidenceManifest(options);
    assert.deepEqual(first.manifest.run, {
      command: "npm run research:tw",
      startedAt: "2026-12-10T00:00:00.000Z",
      finishedAt: "2026-12-10T00:01:00.000Z",
      gitCommit: "b".repeat(40),
      gitDirty: true,
      nodeVersion: "v22.0.0",
    });
    // A re-run overwrites its artifacts; the manifest must follow instead
    // of refusing (manual CLI behavior) or keeping stale digests.
    writeFileSync(path.join(root, "a.json"), '{"a":2}\n');
    const second = writeResearchRunEvidenceManifest(options);
    assert.notEqual(second.manifest.artifacts[0].sha256, first.manifest.artifacts[0].sha256);
    const onDisk = JSON.parse(readFileSync(second.outputPath, "utf8"));
    assert.deepEqual(validateResearchEvidenceManifest(onDisk), []);
    const { errors, results } = verifyResearchEvidenceManifest(onDisk, root);
    assert.deepEqual(errors, []);
    assert.deepEqual(results.map((r) => r.status), ["MATCH"]);
  });
});

test("fails closed on Windows/home path spellings the POSIX host cannot see", () => {
  withDirs((root) => {
    const base = seed(root);
    for (const badPath of [
      "C:\\Users\\user\\input.json",
      "C:/Users/user/input.json",
      "\\\\server\\share\\input.json",
      "~/input.json",
      "$HOME/input.json",
      "data\\..\\input.json",
    ]) {
      assert.throws(
        () => buildResearchEvidenceManifest({
          ...base,
          inputs: [{ role: "x", path: badPath }],
        }),
        /relative path/,
        badPath,
      );
    }
    assert.throws(
      () => buildResearchEvidenceManifest({
        ...base,
        parameters: { outDir: "/Users/user/outputs" },
      }),
      /invalid manifest.*must not contain an absolute or home path/,
    );
  });
});
