import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  MANAGED_LEGACY_INPUT_DIRECTORY, MANAGED_REFIT_REPORT_PATH, MANAGED_FEATURE_SOURCE_PATH,
  ORIGINAL_LEGACY_REPOSITORY, ORIGINAL_REFIT_REPORT_PATH, ORIGINAL_FEATURE_SOURCE_PATH,
  readLegacyResearchInput, parseLegacyRefitReport,
} from "./legacyResearchInputs.mjs";
import { parseArgs } from "./runTwStrategyResearchStudy.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const syntheticReport = Buffer.from(JSON.stringify({ run: { runId: "synthetic-only", interpretation: "synthetic diagnostic",
  holdoutMetrics: { accuracy: 0.4, majorityBaselineAccuracy: 0.6 } } }));

function fixture() {
  const repository = mkdtempSync(path.join(tmpdir(), "mms-legacy-input-"));
  const directory = path.join(repository, MANAGED_LEGACY_INPUT_DIRECTORY);
  mkdirSync(directory, { recursive: true });
  const feature = Buffer.from("# synthetic evidence only; must never execute\nraise Exception('do not execute')\n");
  writeFileSync(path.join(repository, MANAGED_REFIT_REPORT_PATH), syntheticReport);
  writeFileSync(path.join(repository, MANAGED_FEATURE_SOURCE_PATH), feature);
  const files = [["REFIT_REPORT", MANAGED_REFIT_REPORT_PATH, syntheticReport], ["FEATURE_SOURCE", MANAGED_FEATURE_SOURCE_PATH, feature]]
    .map(([kind, relativePath, bytes]) => ({ kind, relativePath, bytes: bytes.length, sha256: hash(bytes),
      originalRepository: "fixture://synthetic-origin", originalPath: kind === "REFIT_REPORT" ? ORIGINAL_REFIT_REPORT_PATH : ORIGINAL_FEATURE_SOURCE_PATH,
      originalRef: "WORKTREE" }));
  const manifest = { schemaVersion: 1, classification: "PRIVATE_LOCAL_LEGACY_SNAPSHOT", files };
  const manifestPath = path.join(directory, "manifest.json");
  const save = () => writeFileSync(manifestPath, JSON.stringify(manifest));
  save();
  return { repository, manifest, save, args: { legacyRepo: repository, ref: "WORKTREE", refitReportPath: MANAGED_REFIT_REPORT_PATH,
    featureSourcePath: MANAGED_FEATURE_SOURCE_PATH, managedLegacyInputs: true }, dispose: () => rmSync(repository, { recursive: true, force: true }) };
}

test("defaults use private managed inputs while explicit legacy/Git overrides retain their paths and refs", () => {
  const defaults = parseArgs([]);
  assert.equal(defaults.legacyRepo, root);
  assert.equal(defaults.refitReportPath, MANAGED_REFIT_REPORT_PATH);
  assert.equal(defaults.featureSourcePath, MANAGED_FEATURE_SOURCE_PATH);
  assert.equal(defaults.managedLegacyInputs, true);
  for (const flags of [["--legacy-repo", "/caller/legacy", "--ref", "pinned"], ["--ref", "pinned", "--legacy-repo", "/caller/legacy"]]) {
    const args = parseArgs(flags);
    assert.equal(args.legacyRepo, "/caller/legacy");
    assert.equal(args.ref, "pinned");
    assert.equal(args.managedLegacyInputs, false);
    assert.equal(args.refitReportPath, ORIGINAL_REFIT_REPORT_PATH);
    assert.equal(args.featureSourcePath, ORIGINAL_FEATURE_SOURCE_PATH);
  }
  const refOnly = parseArgs(["--ref", "old-ref"]);
  assert.equal(refOnly.legacyRepo, ORIGINAL_LEGACY_REPOSITORY);
  // Derived relative to this repo (sibling workspace), not a hardcoded home path.
  assert.equal(
    ORIGINAL_LEGACY_REPOSITORY,
    path.resolve(root, "../../Kelvin-WorkSpace/Stock-Prediction-System"),
  );
  assert.ok(!ORIGINAL_LEGACY_REPOSITORY.includes("/Users/kelvin"));
  assert.equal(refOnly.csvRef, "old-ref");
  const selected = parseArgs(["--legacy-repo", "/caller/source", "--refit-report-path", "report.json", "--feature-source-path", "feature.py",
    "--csv-repo", root, "--csv-ref", "WORKTREE"]);
  assert.equal(selected.refitReportPath, "report.json");
  assert.equal(selected.featureSourcePath, "feature.py");
  assert.equal(selected.csvRepo, root);
});

test("managed report/source reads preserve exact bytes and origin metadata without executing Python", () => {
  const f = fixture();
  try {
    const report = readLegacyResearchInput(f.args, "REFIT_REPORT");
    assert.deepEqual(report.bytes, syntheticReport);
    assert.equal(parseLegacyRefitReport(report.bytes).run.runId, "synthetic-only");
    assert.equal(report.provenance.originalSource.path, ORIGINAL_REFIT_REPORT_PATH);
    assert.equal(readLegacyResearchInput(f.args, "FEATURE_SOURCE").provenance.sha256, f.manifest.files[1].sha256);
    assert.deepEqual(readdirSync(path.join(f.repository, MANAGED_LEGACY_INPUT_DIRECTORY)).sort(), ["manifest.json", "p193_real_ohlcv_refit_report.json", "stock_features.py"]);
  } finally { f.dispose(); }
});

test("managed inputs reject tampered bytes, wrong size, absent/ambiguous identity and manifest paths", () => {
  const f = fixture();
  try {
    writeFileSync(path.join(f.repository, MANAGED_REFIT_REPORT_PATH), Buffer.from("tampered synthetic"));
    assert.throws(() => readLegacyResearchInput(f.args, "REFIT_REPORT"), /HASH_OR_SIZE_MISMATCH/);
    writeFileSync(path.join(f.repository, MANAGED_REFIT_REPORT_PATH), syntheticReport);
    f.manifest.files[0].bytes += 1; f.save();
    assert.throws(() => readLegacyResearchInput(f.args, "REFIT_REPORT"), /HASH_OR_SIZE_MISMATCH/);
    f.manifest.files[0].bytes -= 1; f.manifest.files[0].relativePath = "wrong-path"; f.save();
    assert.throws(() => readLegacyResearchInput(f.args, "REFIT_REPORT"), /INVALID_MANAGED_LEGACY_MANIFEST_ENTRY/);
    f.manifest.files = []; f.save();
    assert.throws(() => readLegacyResearchInput(f.args, "REFIT_REPORT"), /INVALID_MANAGED_LEGACY_MANIFEST_ENTRY/);
    assert.throws(() => readLegacyResearchInput({ ...f.args, ref: "old-commit" }, "REFIT_REPORT"), /REQUIRE_WORKTREE/);
  } finally { f.dispose(); }
});

test("explicit Git-ref input reads the pinned committed bytes rather than a later worktree edit", () => {
  const f = fixture();
  const git = (argv) => execFileSync("git", argv, { cwd: f.repository, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  try {
    git(["init", "--quiet"]);
    git(["add", MANAGED_REFIT_REPORT_PATH]);
    git(["-c", "user.name=Synthetic Test", "-c", "user.email=synthetic@example.invalid", "commit", "--quiet", "-m", "synthetic input fixture"]);
    const ref = git(["rev-parse", "HEAD"]).trim();
    writeFileSync(path.join(f.repository, MANAGED_REFIT_REPORT_PATH), "later synthetic change");
    const result = readLegacyResearchInput({ ...f.args, managedLegacyInputs: false, ref }, "REFIT_REPORT");
    assert.deepEqual(result.bytes, syntheticReport);
    assert.equal(result.provenance.ref, ref);
    assert.equal(result.provenance.mode, "EXPLICIT_SOURCE_OVERRIDE");
  } finally { f.dispose(); }
});

test("legacy report parsing rejects missing fields, malformed JSON and nonfinite/out-of-range metrics", () => {
  assert.throws(() => parseLegacyRefitReport(Buffer.from("{}")), /REQUIRED_FIELDS/);
  assert.throws(() => parseLegacyRefitReport(Buffer.from("not-json")), SyntaxError);
  const report = JSON.parse(syntheticReport.toString());
  report.run.holdoutMetrics.accuracy = 4;
  assert.throws(() => parseLegacyRefitReport(Buffer.from(JSON.stringify(report))), /REQUIRED_FIELDS/);
});

test("actual CLI verifies isolated synthetic legacy inputs from another cwd without CSV/models/artifacts", () => {
  const f = fixture();
  try {
    const before = readdirSync(path.join(f.repository, MANAGED_LEGACY_INPUT_DIRECTORY));
    const result = JSON.parse(execFileSync(process.execPath, [path.join(root, "scripts/runTwStrategyResearchStudy.mjs"), "--check-legacy-inputs",
      "--legacy-repo", f.repository, "--refit-report-path", MANAGED_REFIT_REPORT_PATH, "--feature-source-path", MANAGED_FEATURE_SOURCE_PATH],
    { cwd: tmpdir(), encoding: "utf8" }));
    assert.equal(result.status, "LEGACY_INPUTS_VERIFIED");
    assert.equal(result.inputs.length, 2);
    assert.equal(result.inputs[0].sha256, hash(syntheticReport));
    assert.equal(result.researchExecuted, false);
    assert.equal(result.featureSourceExecuted, false);
    assert.equal(result.artifactsWritten, false);
    assert.deepEqual(readdirSync(path.join(f.repository, MANAGED_LEGACY_INPUT_DIRECTORY)), before);
    assert.deepEqual(readFileSync(path.join(f.repository, MANAGED_REFIT_REPORT_PATH)), syntheticReport);
  } finally { f.dispose(); }
});

test("executable source contains no hardcoded home path (historical fixtures excluded)", () => {
  // Phase 12: Phases 8/10/11 removed hardcoded home paths from tests,
  // runtime code, and authority docs. Pin the whole executable surface so
  // they cannot regress. Historical provenance records (fixtures,
  // experiments, outputs) intentionally keep their original absolute
  // paths and are out of scope.
  // Phase 13: close the remaining gaps in that surface -- the Python
  // scripts and the root executable configs were not scanned, and only
  // the macOS form was rejected. Linux (/home/<user>/) and Windows
  // (<drive>:\Users\) home paths are equally machine-specific.
  // Phase 14: the JSON configs were still unscanned. Root and per-package
  // package.json scripts and tsconfig paths execute/resolve on every
  // build, so a hardcoded home path there breaks other machines just as
  // surely as one in source.
  // Phase 15: the root tool dotfile configs were still unscanned (.npmrc
  // can pin cache/prefix under a home directory), and the Windows form
  // only rejected backslashes -- JSON configs conventionally write
  // C:/Users/<name>/ with forward slashes, which slipped through.
  // Phase 16: the CI workflow configs were still unscanned -- a home
  // path in a run step or working-directory breaks every other machine
  // and the runner. Enumerate them so future workflows are covered too.
  // The match is also case-insensitive now: Windows and default macOS
  // filesystems resolve c:/users/<name>/ and /users/<name>/ to the same
  // home directory, so the lowercase forms slipped through.
  // Phase 17: .gitignore and package-lock.json were the last unscanned
  // root files -- a file:/Users/<name>/ dependency resolves into the
  // lockfile even if package.json is later cleaned, so scan both and
  // the whole root surface is covered (README via the authority test
  // below). The match also closes form gaps: Linux required a slash
  // after the user name, so a bare "/home/<name>" value slipped
  // through while the macOS/Windows equivalents were caught; the
  // Windows rooted form \Users\<name> (no drive letter, e.g. escaped
  // "\\Users\\<name>" in JSON) and bare "/Users" / "C:\Users" values
  // slipped through too. A leading-boundary lookbehind keeps URL or
  // relative path segments (example.com/home/<name>) from matching.
  // Phase 18: the operator documentation was still unscanned by this
  // guard -- README was only checked for the literal "/Users/kelvin"
  // by the authority test below, so Linux/Windows home paths in
  // README, docs/, or scripts/*.md slipped through, yet those are the
  // commands operators copy-paste on other machines. Enumerate the
  // Markdown docs so future ones are covered too. The .ai context
  // documents stay out of scope pending an owner decision on their
  // canonical-path entries; historical fixtures/outputs remain
  // excluded as before.
  // Phase 19: that Markdown enumeration was top-level only, so a
  // nested operator document (docs/<topic>/guide.md) would slip
  // through unscanned; walk docs/ and scripts/ recursively. The
  // match also closes the last bare-form asymmetry from Phase 17:
  // bare "/Users" and "C:\Users" were rejected, but a bare "/home"
  // value and a bare rooted "\Users" value still slipped through.
  const sources = ["eslint.config.mjs", "vitest.config.ts",
    "package.json", "package-lock.json", "tsconfig.json", "tsconfig.base.json",
    ".npmrc", ".nvmrc", ".editorconfig", ".gitignore", "README.md"];
  const walkMarkdown = (directory) => {
    for (const entry of readdirSync(path.join(root, directory), { withFileTypes: true })) {
      const relative = path.join(directory, entry.name);
      if (entry.isDirectory()) walkMarkdown(relative);
      else if (entry.name.endsWith(".md")) sources.push(relative);
    }
  };
  walkMarkdown("docs");
  walkMarkdown("scripts");
  for (const entry of readdirSync(path.join(root, ".github", "workflows"))) {
    if (entry.endsWith(".yml") || entry.endsWith(".yaml")) {
      sources.push(path.join(".github", "workflows", entry));
    }
  }
  for (const pkg of readdirSync(path.join(root, "packages"))) {
    sources.push(path.join("packages", pkg, "package.json"));
    sources.push(path.join("packages", pkg, "tsconfig.json"));
  }
  for (const entry of readdirSync(path.join(root, "scripts"))) {
    if (entry.endsWith(".mjs") && !entry.endsWith(".test.mjs")) sources.push(path.join("scripts", entry));
    else if (entry.endsWith(".py") && !entry.startsWith("test")) sources.push(path.join("scripts", entry));
  }
  const walk = (directory) => {
    for (const entry of readdirSync(path.join(root, directory), { withFileTypes: true })) {
      const relative = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(relative);
      else if (entry.name.endsWith(".ts")) sources.push(relative);
    }
  };
  for (const pkg of readdirSync(path.join(root, "packages"))) walk(path.join("packages", pkg, "src"));
  assert.ok(sources.length > 50, `expected a real source surface, got ${sources.length} files`);
  for (const pinned of ["eslint.config.mjs", "vitest.config.ts", "package.json", "package-lock.json", ".gitignore", "tsconfig.base.json", ".npmrc",
    "README.md", path.join("docs", "research-evidence-manifest.md"), path.join("scripts", "p194CsvInputs.md"),
    path.join(".github", "workflows", "ci.yml"),
    path.join("packages", "paper-trading", "package.json"), path.join("packages", "paper-trading", "tsconfig.json"),
    path.join("scripts", "checkSavedExitCosts.py"), path.join("scripts", "extract0050CorporateActions.py")]) {
    assert.ok(sources.includes(pinned), `guard surface must keep covering ${pinned}`);
  }
  const homePath = /(?<![\w.-])\/Users(?=\/|[\s"'`)\],;:]|$)|(?<![\w.-])\/home(?=\/|[\s"'`)\],;:]|$)|[A-Za-z]:[\\/]+Users(?=[\\/]|[\s"'`)\],;:]|$)|(?<![\w.-])\\+Users(?=\\|[\s"'`)\],;:]|$)/i;
  for (const relativePath of sources) {
    const source = readFileSync(path.join(root, relativePath), "utf8");
    assert.ok(!homePath.test(source), `${relativePath} must derive paths, not hardcode a home path`);
  }
});

test("authority documentation names the legacy repository without a hardcoded home path", () => {
  // Phase 11: README and project context state the same pinned legacy
  // authority; the repository is identified by name plus the derived
  // sibling-workspace location, not a machine-specific absolute path.
  for (const relativePath of ["README.md", ".ai/ai-context/PROJECT_CONTEXT.md"]) {
    const document = readFileSync(path.join(root, relativePath), "utf8");
    assert.ok(!document.includes("/Users/kelvin"), `${relativePath} must not hardcode a home path`);
    assert.ok(document.includes("Stock-Prediction-System"), `${relativePath} must still name the legacy repository`);
    assert.ok(
      document.includes("2fc90673cd79b711108e3c7d92cbaa2b6dd461dc"),
      `${relativePath} must keep the pinned legacy commit`,
    );
  }
});
