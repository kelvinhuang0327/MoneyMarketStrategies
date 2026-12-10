import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { validateResearchEvidenceManifest } from "./validateResearchEvidenceManifest.mjs";

/**
 * Artifact digest verifier for research_evidence_manifest_v1.json.
 * Implements step 2 of the verification sketch in
 * docs/research-evidence-manifest.md: recompute SHA-256 and byte count of
 * each sibling artifact file (exact bytes, no normalization) and report
 * MATCH / MISMATCH / MISSING per file. Fails closed: a schema-invalid
 * manifest yields errors and no artifact results.
 * Input-digest re-checking (sketch step 3) remains unimplemented.
 * Manifest writing lives in scripts/writeResearchEvidenceManifest.mjs.
 */
export function verifyResearchEvidenceManifest(manifest, manifestDir) {
  const errors = validateResearchEvidenceManifest(manifest);
  if (errors.length > 0) return { errors, results: [] };

  const baseDir = path.resolve(manifestDir);
  const results = manifest.artifacts.map((entry) => {
    const result = {
      filename: entry.filename,
      status: "MISSING",
      expectedSha256: entry.sha256,
      expectedByteCount: entry.byteCount,
    };
    const filePath = path.resolve(baseDir, entry.filename);
    if (filePath !== baseDir && !filePath.startsWith(baseDir + path.sep)) {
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
  });

  return { errors, results };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: node scripts/verifyResearchEvidenceManifest.mjs <manifest.json>");
    process.exit(2);
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    console.error(`INVALID: cannot read manifest: ${error.message}`);
    process.exit(1);
  }
  const { errors, results } = verifyResearchEvidenceManifest(
    manifest,
    path.dirname(path.resolve(file)),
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
  process.exit(results.every((r) => r.status === "MATCH") ? 0 : 1);
}
