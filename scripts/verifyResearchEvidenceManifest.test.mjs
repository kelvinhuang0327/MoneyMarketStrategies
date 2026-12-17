import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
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

// M2 fail-closed drill: every way artifact bytes can stop being the bytes
// the manifest recorded must report non-MATCH, never a silent pass.
test("fail-closed drill: every tamper class reports MISMATCH or MISSING", () => {
  const original = '{"x":1}\n';
  const cases = [
    ["byte flip, same length", (dir) => writeFileSync(path.join(dir, "a.json"), '{"x":2}\n'), "MISMATCH"],
    ["truncated", (dir) => writeFileSync(path.join(dir, "a.json"), '{"x":1}'), "MISMATCH"],
    ["appended byte", (dir) => writeFileSync(path.join(dir, "a.json"), `${original} `), "MISMATCH"],
    ["emptied", (dir) => writeFileSync(path.join(dir, "a.json"), ""), "MISMATCH"],
    ["missing", () => {}, "MISSING"],
    ["directory in place of file", (dir) => mkdirSync(path.join(dir, "a.json")), "MISMATCH"],
    ["symlink to identical bytes outside the run dir", (dir) => {
      const outside = mkdtempSync(path.join(tmpdir(), "mms-manifest-outside-"));
      writeFileSync(path.join(outside, "a.json"), original);
      symlinkSync(path.join(outside, "a.json"), path.join(dir, "a.json"));
    }, "MISMATCH"],
    ["symlink to identical bytes inside the run dir", (dir) => {
      writeFileSync(path.join(dir, "copy.json"), original);
      symlinkSync(path.join(dir, "copy.json"), path.join(dir, "a.json"));
    }, "MISMATCH"],
  ];
  for (const [name, arrange, expected] of cases) {
    withTempDir((dir) => {
      arrange(dir);
      const manifest = manifestFor([digestEntry("a.json", original)]);
      const { errors, results } = verifyResearchEvidenceManifest(manifest, dir);
      assert.deepEqual(errors, [], name);
      assert.deepEqual(results.map((r) => r.status), [expected], name);
    });
  }
});

test("fail-closed drill: edited manifest digests and counts report MISMATCH", () => {
  withTempDir((dir) => {
    writeFileSync(path.join(dir, "a.json"), "original");
    const editedDigest = manifestFor([digestEntry("a.json", "forged")]);
    assert.deepEqual(
      verifyResearchEvidenceManifest(editedDigest, dir).results.map((r) => r.status),
      ["MISMATCH"],
    );
    const entry = digestEntry("a.json", "original");
    entry.byteCount += 1;
    assert.deepEqual(
      verifyResearchEvidenceManifest(manifestFor([entry]), dir).results.map((r) => r.status),
      ["MISMATCH"],
    );
  });
});

function runVerifierCli(args) {
  try {
    const stdout = execFileSync(
      process.execPath,
      ["scripts/verifyResearchEvidenceManifest.mjs", ...args],
      { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] },
    );
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    return {
      status: error.status ?? 1,
      stdout: error.stdout?.toString() ?? "",
      stderr: error.stderr?.toString() ?? "",
    };
  }
}

test("verifier CLI exits 0 only on full MATCH, 1 on mismatch/invalid, 2 on usage", () => {
  withTempDir((dir) => {
    writeFileSync(path.join(dir, "a.json"), "original");
    const manifestPath = path.join(dir, "research_evidence_manifest_v1.json");
    const writeManifest = (manifest) => writeFileSync(manifestPath, JSON.stringify(manifest));

    writeManifest(manifestFor([digestEntry("a.json", "original")]));
    const match = runVerifierCli([manifestPath]);
    assert.equal(match.status, 0);
    assert.match(match.stdout, /MATCH: a\.json/);

    writeFileSync(path.join(dir, "a.json"), "tampered");
    const mismatch = runVerifierCli([manifestPath]);
    assert.equal(mismatch.status, 1);
    assert.match(mismatch.stdout, /MISMATCH: a\.json/);

    writeFileSync(manifestPath, "{not json");
    assert.equal(runVerifierCli([manifestPath]).status, 1);

    const invalid = manifestFor([digestEntry("a.json", "original")]);
    invalid.diagnosticOnly = false;
    writeManifest(invalid);
    const invalidRun = runVerifierCli([manifestPath]);
    assert.equal(invalidRun.status, 1);
    assert.match(invalidRun.stderr, /INVALID:/);

    assert.equal(runVerifierCli([]).status, 2);
    assert.equal(runVerifierCli([manifestPath, "--bogus"]).status, 2);
  });
});
