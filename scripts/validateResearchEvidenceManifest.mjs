import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Schema validator for research_evidence_manifest_v1.json.
 * Implements the rules in docs/research-evidence-manifest.md.
 * Returns a list of error strings; an empty list means valid.
 */

// Rule 4 (no absolute paths) covers every spelling of an absolute or
// home-relative path, not only the POSIX form path.isAbsolute recognizes
// on the host running the validator: Windows drive and rooted forms,
// UNC shares, backslash separators/traversal, "~" and home environment
// variables must not slip into a manifest produced on one OS and checked
// on another. Canonical repo-relative paths use forward slashes only.
const NON_REPO_RELATIVE = new RegExp(
  [
    "^[\\\\/]", // rooted: /x, \\x, \\\\server\\share
    "^[A-Za-z]:",
    "^~(?:[\\\\/]|$)",
    "^\\$\\{?[A-Za-z_][A-Za-z0-9_]*\\}?(?:[\\\\/]|$)",
    "^%[A-Za-z_][A-Za-z0-9_]*%(?:[\\\\/]|$)",
    "\\\\", // any backslash separator or traversal (a\\..\\b)
  ].join("|"),
);

export function isRepoRelativeManifestPath(value) {
  return typeof value === "string" && value.length > 0
    && !NON_REPO_RELATIVE.test(value)
    && !value.split("/").includes("..")
    && !value.split("/").includes("");
}

// The same rule applies to free-text fields: a home path embedded in the
// recorded command or a parameter value leaks the producing machine just
// as surely as one in inputs[].path. Segment names are spelled with
// character classes so this source file does not itself contain the
// literal home-path text the tracked-file guard rejects.
const EMBEDDED_HOME_PATH = new RegExp(
  [
    "(?<![\\w.-])\\/(?:[Uu]sers|[Hh]ome|[Rr]oot)(?=[\\\\/]|[\\s\"'`)\\],;:}>|<]|$)",
    "[A-Za-z]:[\\\\/]+[Uu]sers(?=[\\\\/]|[\\s\"'`)\\],;:}>|<]|$)",
    "(?<![\\w.-])\\\\+[Uu]sers(?=[\\\\/]|[\\s\"'`)\\],;:}>|<]|$)",
    "(?<![\\w.-])~[\\\\/]",
    "\\$(?:\\{HOME\\}|HOME\\b)",
    "%(?:USERPROFILE|HOMEPATH)%",
  ].join("|"),
);

function scanForEmbeddedHomePaths(value, label, errors) {
  if (typeof value === "string") {
    if (EMBEDDED_HOME_PATH.test(value)) {
      errors.push(`${label} must not contain an absolute or home path`);
    }
  } else if (Array.isArray(value)) {
    value.forEach((entry, i) => scanForEmbeddedHomePaths(entry, `${label}[${i}]`, errors));
  } else if (typeof value === "object" && value !== null) {
    for (const [key, entry] of Object.entries(value)) {
      scanForEmbeddedHomePaths(entry, `${label}.${key}`, errors);
    }
  }
}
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
        if (!isRepoRelativeManifestPath(name)) {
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

  // Free-text fields get the same no-home-path rule as the path fields.
  if (isObject(run)) scanForEmbeddedHomePaths(run.command, "run.command", errors);
  if (isObject(manifest.parameters)) {
    scanForEmbeddedHomePaths(manifest.parameters, "parameters", errors);
  }
  if (Array.isArray(manifest.inputs)) {
    manifest.inputs.forEach((entry, i) => {
      if (isObject(entry)) scanForEmbeddedHomePaths(entry.role, `inputs[${i}].role`, errors);
    });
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
