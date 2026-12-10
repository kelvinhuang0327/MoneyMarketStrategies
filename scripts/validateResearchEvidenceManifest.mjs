import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Schema validator for research_evidence_manifest_v1.json.
 * Implements the rules in docs/research-evidence-manifest.md.
 * Returns a list of error strings; an empty list means valid.
 */
export function validateResearchEvidenceManifest(manifest) {
  const errors = [];
  const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isObject(manifest)) return ["manifest must be a JSON object"];

  if (manifest.schemaVersion !== 1) {
    errors.push(`unknown schemaVersion: ${JSON.stringify(manifest.schemaVersion)}`);
  }
  if (manifest.kind !== "RESEARCH_EVIDENCE_MANIFEST") {
    errors.push('kind must be "RESEARCH_EVIDENCE_MANIFEST"');
  }
  if (manifest.diagnosticOnly !== true) {
    errors.push("diagnosticOnly must be true");
  }

  const run = manifest.run;
  if (!isObject(run)) {
    errors.push("run must be an object");
  } else {
    if (typeof run.command !== "string" || run.command.length === 0) {
      errors.push("run.command must be a non-empty string");
    }
    for (const field of ["startedAt", "finishedAt"]) {
      if (typeof run[field] !== "string" || Number.isNaN(Date.parse(run[field]))) {
        errors.push(`run.${field} must be an ISO-8601 timestamp`);
      }
    }
    if (
      typeof run.startedAt === "string" &&
      typeof run.finishedAt === "string" &&
      Date.parse(run.finishedAt) < Date.parse(run.startedAt)
    ) {
      errors.push("run.finishedAt must not precede run.startedAt");
    }
    if (typeof run.gitCommit !== "string" || !/^[0-9a-f]{40}$/.test(run.gitCommit)) {
      errors.push("run.gitCommit must be a full 40-hex commit SHA");
    }
    if (typeof run.gitDirty !== "boolean") {
      errors.push("run.gitDirty must be a boolean");
    }
    if (typeof run.nodeVersion !== "string" || run.nodeVersion.length === 0) {
      errors.push("run.nodeVersion must be a non-empty string");
    }
  }

  const checkDigestEntries = (entries, label, nameField) => {
    if (!Array.isArray(entries)) {
      errors.push(`${label} must be an array`);
      return;
    }
    const names = [];
    entries.forEach((entry, i) => {
      if (!isObject(entry)) {
        errors.push(`${label}[${i}] must be an object`);
        return;
      }
      const name = entry[nameField];
      if (typeof name !== "string" || name.length === 0) {
        errors.push(`${label}[${i}].${nameField} must be a non-empty string`);
      } else {
        names.push(name);
        if (path.isAbsolute(name) || name.split("/").includes("..")) {
          errors.push(`${label}[${i}].${nameField} must be a repo-relative path`);
        }
      }
      if (typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
        errors.push(`${label}[${i}].sha256 must be a 64-hex digest`);
      }
      if (!Number.isInteger(entry.byteCount) || entry.byteCount < 0) {
        errors.push(`${label}[${i}].byteCount must be a non-negative integer`);
      }
    });
    const sorted = [...names].sort();
    if (names.some((name, i) => name !== sorted[i])) {
      errors.push(`${label} must be sorted by ${nameField}`);
    }
    if (new Set(names).size !== names.length) {
      errors.push(`${label} must not contain duplicate ${nameField} entries`);
    }
  };

  checkDigestEntries(manifest.inputs, "inputs", "path");
  if (Array.isArray(manifest.inputs)) {
    manifest.inputs.forEach((entry, i) => {
      if (isObject(entry) && (typeof entry.role !== "string" || entry.role.length === 0)) {
        errors.push(`inputs[${i}].role must be a non-empty string`);
      }
    });
  }
  checkDigestEntries(manifest.artifacts, "artifacts", "filename");
  if (Array.isArray(manifest.artifacts) && manifest.artifacts.length === 0) {
    errors.push("artifacts must not be empty");
  }

  if (!isObject(manifest.parameters)) {
    errors.push("parameters must be an object recording every effective parameter");
  }

  return errors;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: node scripts/validateResearchEvidenceManifest.mjs <manifest.json>");
    process.exit(2);
  }
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  const errors = validateResearchEvidenceManifest(manifest);
  if (errors.length > 0) {
    for (const error of errors) console.error(`INVALID: ${error}`);
    process.exit(1);
  }
  console.log("VALID");
}
