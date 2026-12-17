import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { validateResearchEvidenceManifest } from "./validateResearchEvidenceManifest.mjs";

/**
 * Artifact digest verifier for research_evidence_manifest_v1.json.
 * Implements steps 2 and 3 of the verification sketch in
 * docs/research-evidence-manifest.md: recompute SHA-256 and byte count of
 * each sibling artifact file (exact bytes, no normalization) and report
 * MATCH / MISMATCH / MISSING per file. Fails closed: a schema-invalid
 * manifest yields errors and no results.
 *
 * Input-digest re-checking (sketch step 3) is opt-in: pass
 * `{ repoRoot }` to also re-check each inputs[] digest against that
 * checkout, reported separately as `inputResults` so input drift is never
 * conflated with artifact integrity. Without `repoRoot`, `inputResults`
 * is empty and behavior is unchanged (the manifest writer relies on this
 * for its pre-write artifact check).
 * Manifest writing lives in scripts/writeResearchEvidenceManifest.mjs.
 */
function checkDigestEntry(baseDir, relativePath, entry) {
  const result = {
    status: "MISSING",
    expectedSha256: entry.sha256,
    expectedByteCount: entry.byteCount,
  };
  const filePath = path.resolve(baseDir, relativePath);
  if (filePath !== baseDir && !filePath.startsWith(baseDir + path.sep)) {
    result.status = "MISMATCH";
    return result;
  }
  // Fail closed on anything that is not a regular file in place: a
  // symlink (even one whose target bytes hash correctly), a directory,
  // or a device is not the artifact the run wrote, and following it
  // would let bytes outside the run directory vouch for the run. This
  // matches the inspector, which requires canonical artifacts to be
  // regular files via lstat.
  let stats;
  try {
    stats = lstatSync(filePath);
  } catch (error) {
    result.status = error?.code === "ENOENT" ? "MISSING" : "MISMATCH";
    return result;
  }
  if (!stats.isFile()) {
    result.status = "MISMATCH";
    return result;
  }
  let bytes;
  try {
    bytes = readFileSync(filePath);
  } catch (error) {
    result.status = error?.code === "ENOENT" ? "MISSING" : "MISMATCH";
    return result;
  }
  result.actualSha256 = createHash("sha256").update(bytes).digest("hex");
  result.actualByteCount = bytes.length;
  result.status =
    result.actualSha256 === entry.sha256 && result.actualByteCount === entry.byteCount
      ? "MATCH"
      : "MISMATCH";
  return result;
}

export function verifyResearchEvidenceManifest(manifest, manifestDir, options = {}) {
  const errors = validateResearchEvidenceManifest(manifest);
  if (errors.length > 0) return { errors, results: [], inputResults: [] };

  const baseDir = path.resolve(manifestDir);
  const results = manifest.artifacts.map((entry) => ({
    filename: entry.filename,
    ...checkDigestEntry(baseDir, entry.filename, entry),
  }));

  const inputResults =
    options.repoRoot === undefined
      ? []
      : manifest.inputs.map((entry) => ({
          role: entry.role,
          path: entry.path,
          ...checkDigestEntry(path.resolve(options.repoRoot), entry.path, entry),
        }));

  return { errors, results, inputResults };
}

function parseArgs(argv) {
  const options = { checkInputs: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check-inputs") {
      options.checkInputs = true;
    } else if (arg === "--repo-root") {
      i += 1;
      if (argv[i] === undefined) return null;
      options.repoRoot = argv[i];
      options.checkInputs = true;
    } else if (arg.startsWith("--") || options.file !== undefined) {
      return null;
    } else {
      options.file = arg;
    }
  }
  return options.file === undefined ? null : options;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const options = parseArgs(process.argv.slice(2));
  if (!options) {
    console.error(
      "usage: node scripts/verifyResearchEvidenceManifest.mjs <manifest.json> " +
        "[--check-inputs] [--repo-root <dir>]",
    );
    process.exit(2);
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(options.file, "utf8"));
  } catch (error) {
    console.error(`INVALID: cannot read manifest: ${error.message}`);
    process.exit(1);
  }
  const { errors, results, inputResults } = verifyResearchEvidenceManifest(
    manifest,
    path.dirname(path.resolve(options.file)),
    options.checkInputs ? { repoRoot: options.repoRoot ?? process.cwd() } : {},
  );
  if (errors.length > 0) {
    for (const error of errors) console.error(`INVALID: ${error}`);
    process.exit(1);
  }
  console.log(`gitCommit: ${manifest.run.gitCommit}`);
  console.log(`gitDirty: ${manifest.run.gitDirty}`);
  for (const result of results) {
    console.log(`${result.status}: ${result.filename}`);
  }
  for (const result of inputResults) {
    console.log(`INPUT ${result.status}: ${result.role} ${result.path}`);
  }
  process.exit(
    [...results, ...inputResults].every((r) => r.status === "MATCH") ? 0 : 1,
  );
}
