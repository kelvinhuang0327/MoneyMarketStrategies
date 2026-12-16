import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  isRepoRelativeManifestPath,
  validateResearchEvidenceManifest,
} from "./validateResearchEvidenceManifest.mjs";
import { verifyResearchEvidenceManifest } from "./verifyResearchEvidenceManifest.mjs";

export const EVIDENCE_MANIFEST_FILENAME = "research_evidence_manifest_v1.json";

function digestFile(filePath) {
  const bytes = readFileSync(filePath);
  return {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    byteCount: bytes.length,
  };
}

function resolveInside(baseDir, relativePath, label) {
  if (typeof relativePath !== "string" || relativePath.length === 0) {
    throw new Error(`${label} must be a non-empty relative path`);
  }
  // Same spellings the validator rejects (Windows drive/rooted/UNC,
  // backslash traversal, "~", home env vars): on a POSIX host several of
  // those look like harmless relative names, so check them explicitly
  // instead of relying on path.isAbsolute alone.
  if (!isRepoRelativeManifestPath(relativePath)) {
    throw new Error(`${label} must be a relative path without "..": ${relativePath}`);
  }
  const base = path.resolve(baseDir);
  const resolved = path.resolve(base, relativePath);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new Error(`${label} escapes its base directory: ${relativePath}`);
  }
  return resolved;
}

/**
 * Build (but do not write) a research_evidence_manifest_v1 object.
 * Inputs are { role, path } with repo-relative paths resolved under
 * repoRoot; artifacts are filenames resolved under artifactDir. Digests
 * cover exact file bytes. Entries are sorted as the schema requires.
 * Throws on unreadable files or a schema-invalid result (fail closed).
 */
export function buildResearchEvidenceManifest({
  run,
  inputs = [],
  parameters = {},
  artifactDir,
  artifactFilenames,
  repoRoot = process.cwd(),
} = {}) {
  if (!artifactDir) throw new Error("artifactDir is required");
  if (!Array.isArray(artifactFilenames) || artifactFilenames.length === 0) {
    throw new Error("artifactFilenames must be a non-empty array");
  }
  const manifest = {
    schemaVersion: 1,
    kind: "RESEARCH_EVIDENCE_MANIFEST",
    diagnosticOnly: true,
    run,
    inputs: inputs
      .map((input) => ({
        role: input?.role,
        path: input?.path,
        ...digestFile(resolveInside(repoRoot, input?.path, "input path")),
      }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    parameters,
    artifacts: artifactFilenames
      .map((filename) => {
        if (path.basename(filename ?? "") === EVIDENCE_MANIFEST_FILENAME) {
          throw new Error("manifest must not list itself as an artifact (no self-hash)");
        }
        return {
          filename,
          ...digestFile(resolveInside(artifactDir, filename, "artifact filename")),
        };
      })
      .sort((a, b) => a.filename.localeCompare(b.filename)),
  };
  const errors = validateResearchEvidenceManifest(manifest);
  if (errors.length > 0) {
    throw new Error(`refusing to build invalid manifest: ${errors.join("; ")}`);
  }
  return manifest;
}

/**
 * Build, validate, digest-verify, then atomically write the manifest.
 * Refuses to overwrite an existing manifest unless overwrite is true, so
 * recorded evidence is never silently replaced. Returns { manifest, outputPath }.
 */
export function writeResearchEvidenceManifest(options = {}) {
  const artifactDir = options.artifactDir;
  const outputPath = path.resolve(
    options.outputPath ?? path.join(artifactDir ?? ".", EVIDENCE_MANIFEST_FILENAME),
  );
  if (existsSync(outputPath) && !options.overwrite) {
    throw new Error(`manifest already exists (pass overwrite to replace): ${outputPath}`);
  }
  const manifest = buildResearchEvidenceManifest(options);
  const { errors, results } = verifyResearchEvidenceManifest(
    manifest,
    path.resolve(artifactDir),
  );
  if (errors.length > 0 || results.some((r) => r.status !== "MATCH")) {
    throw new Error(
      `refusing to write manifest that does not verify: ${[
        ...errors,
        ...results.filter((r) => r.status !== "MATCH").map((r) => `${r.status}: ${r.filename}`),
      ].join("; ")}`,
    );
  }
  const tmpPath = `${outputPath}.tmp-${process.pid}`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    renameSync(tmpPath, outputPath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
  return { manifest, outputPath };
}

function gitValue(repoRoot, args) {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
}

/**
 * Write the manifest for a research run that has just (over)written its
 * artifacts. Fills the run record from the producing checkout (git commit,
 * dirty state, node version, finish time) unless explicitly overridden.
 * Overwrite is intentional here, unlike the manual CLI: a re-run replaces
 * the artifacts, so the manifest must be replaced too rather than going
 * stale or failing the run. Fails closed if git state cannot be read.
 */
export function writeResearchRunEvidenceManifest({
  artifactDir,
  artifactFilenames,
  command,
  startedAt,
  inputs = [],
  parameters = {},
  repoRoot = process.cwd(),
  finishedAt,
  gitCommit,
  gitDirty,
  nodeVersion,
} = {}) {
  const resolvedRepoRoot = path.resolve(repoRoot);
  return writeResearchEvidenceManifest({
    artifactDir,
    artifactFilenames,
    inputs,
    parameters,
    repoRoot: resolvedRepoRoot,
    overwrite: true,
    run: {
      command,
      startedAt,
      finishedAt: finishedAt ?? new Date().toISOString(),
      gitCommit: gitCommit ?? gitValue(resolvedRepoRoot, ["rev-parse", "HEAD"]),
      gitDirty:
        gitDirty ?? gitValue(resolvedRepoRoot, ["status", "--porcelain"]).length > 0,
      nodeVersion: nodeVersion ?? process.version,
    },
  });
}

function parseArgs(argv) {
  const options = { inputs: [], artifactFilenames: [], parameters: {} };
  const run = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    const take = () => {
      if (value === undefined) throw new Error(`${flag} requires a value`);
      i += 1;
      return value;
    };
    switch (flag) {
      case "--artifact-dir": options.artifactDir = take(); break;
      case "--artifact": options.artifactFilenames.push(take()); break;
      case "--output": options.outputPath = take(); break;
      case "--repo-root": options.repoRoot = take(); break;
      case "--parameters-json": options.parameters = JSON.parse(take()); break;
      case "--force": options.overwrite = true; break;
      case "--input": {
        const spec = take();
        const eq = spec.indexOf("=");
        if (eq <= 0) throw new Error("--input must be role=repo-relative-path");
        options.inputs.push({ role: spec.slice(0, eq), path: spec.slice(eq + 1) });
        break;
      }
      case "--command": run.command = take(); break;
      case "--started-at": run.startedAt = take(); break;
      case "--finished-at": run.finishedAt = take(); break;
      case "--git-commit": run.gitCommit = take(); break;
      case "--git-dirty": run.gitDirty = take() === "true"; break;
      case "--node-version": run.nodeVersion = take(); break;
      default: throw new Error(`unknown argument: ${flag}`);
    }
  }
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const now = new Date().toISOString();
  options.repoRoot = repoRoot;
  options.run = {
    command: run.command,
    startedAt: run.startedAt ?? now,
    finishedAt: run.finishedAt ?? now,
    gitCommit: run.gitCommit ?? gitValue(repoRoot, ["rev-parse", "HEAD"]),
    gitDirty:
      run.gitDirty ?? gitValue(repoRoot, ["status", "--porcelain"]).length > 0,
    nodeVersion: run.nodeVersion ?? process.version,
  };
  return options;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { outputPath } = writeResearchEvidenceManifest(parseArgs(process.argv.slice(2)));
    console.log(`WROTE: ${outputPath}`);
  } catch (error) {
    console.error(`ERROR: ${error.message}`);
    console.error(
      "usage: node scripts/writeResearchEvidenceManifest.mjs --artifact-dir <dir> " +
        "--artifact <filename> [--artifact <filename>...] --command <cmd> " +
        "[--input role=repo-relative-path...] [--parameters-json <json>] " +
        "[--started-at <iso>] [--finished-at <iso>] [--force]",
    );
    process.exit(1);
  }
}
