import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const wrapperSource = readFileSync(path.join(repositoryRoot, "scripts/paperStatus.mjs"), "utf8");
const sourceRelativePath = "packages/paper-trading/src/forwardEvidenceStatusReport.ts";
const reportRelativePath = "packages/paper-trading/dist/forwardEvidenceStatusReport.js";
const reportSource = [
  `process.stdout.write(JSON.stringify(process.argv.slice(2)) + "\\n");`,
  `process.stderr.write("report stderr\\n");`,
  "process.exitCode = 3;",
  "",
].join("\n");

function fingerprintFiles(root) {
  const files = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(absolutePath);
      } else if (entry.isFile()) {
        files.push([
          path.relative(root, absolutePath).split(path.sep).join("/"),
          createHash("sha256").update(readFileSync(absolutePath)).digest("hex"),
        ]);
      }
    }
  };
  visit(root);
  return files.sort(([left], [right]) => left.localeCompare(right));
}

function createProject({ reportTime, sourceTime, withReport }) {
  const root = mkdtempSync(path.join(tmpdir(), "mms-paper-status-"));
  const write = (relativePath, contents) => {
    const target = path.join(root, relativePath);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, contents);
    return target;
  };

  write("scripts/paperStatus.mjs", wrapperSource);
  const sourcePath = write(sourceRelativePath, "// synthetic source for freshness check\n");
  if (sourceTime) utimesSync(sourcePath, sourceTime, sourceTime);
  if (withReport) {
    const reportPath = write(reportRelativePath, reportSource);
    if (reportTime) utimesSync(reportPath, reportTime, reportTime);
  }
  return { root, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

function runWrapper(project, args) {
  const before = fingerprintFiles(project.root);
  const result = spawnSync(
    process.execPath,
    [path.join(project.root, "scripts/paperStatus.mjs"), ...args],
    { cwd: project.root, encoding: "utf8" },
  );
  const after = fingerprintFiles(project.root);
  assert.deepEqual(after, before, "paper:status changed a file or its contents");
  assert.equal(result.error, undefined);
  return result;
}

const args = ["--json", "--as-of", "2026-12-25", "--extra=value", "two words"];
const reportExitCodes = new Set([0, 1, 2, 3]);
const buildRequiredExitCode = 4;
assert.equal(reportExitCodes.has(buildRequiredExitCode), false);

test("missing dist asks for a build without changing files", () => {
  const project = createProject({ withReport: false });
  try {
    assert.equal(existsSync(path.join(project.root, reportRelativePath)), false);
    const result = runWrapper(project, args);
    assert.equal(result.status, buildRequiredExitCode);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "請先執行 npm run build\n");
  } finally {
    project.dispose();
  }
});

test("stale dist asks for a build without changing files", () => {
  const project = createProject({
    withReport: true,
    sourceTime: new Date("2026-01-02T00:00:00.000Z"),
    reportTime: new Date("2026-01-01T00:00:00.000Z"),
  });
  try {
    const sourcePath = path.join(project.root, sourceRelativePath);
    const reportPath = path.join(project.root, reportRelativePath);
    assert.ok(statSync(reportPath).mtimeMs < statSync(sourcePath).mtimeMs);
    const result = runWrapper(project, args);
    assert.equal(result.status, buildRequiredExitCode);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "請先執行 npm run build\n");
  } finally {
    project.dispose();
  }
});

test("current dist passes through arguments, output, and exit code without changing files", () => {
  const project = createProject({
    withReport: true,
    sourceTime: new Date("2026-01-01T00:00:00.000Z"),
    reportTime: new Date("2026-01-02T00:00:00.000Z"),
  });
  try {
    const before = fingerprintFiles(project.root);
    const report = spawnSync(
      process.execPath,
      [path.join(project.root, reportRelativePath), ...args],
      { cwd: project.root, encoding: "utf8" },
    );
    const result = runWrapper(project, args);
    assert.deepEqual(fingerprintFiles(project.root), before);
    assert.equal(result.status, report.status);
    assert.equal(result.stdout, report.stdout);
    assert.equal(result.stderr, report.stderr);
  } finally {
    project.dispose();
  }
});
