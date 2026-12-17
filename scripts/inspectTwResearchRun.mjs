#!/usr/bin/env node
// Read-only CLI inspector for one or two completed research:tw output directories.
// Inventories the four canonical artifacts, verifies the sibling evidence
// manifest when one is present (absence is normal for runs predating
// automatic manifest writing), and delegates prediction-result validation
// and concise summary formatting to the existing implementations.

import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readPredictionRetrainingResultArtifact } from "@mms/contracts";

import { formatPredictionRetrainingResultSummary } from "./inspectPredictionRetrainingResult.mjs";
import { verifyResearchEvidenceManifest } from "./verifyResearchEvidenceManifest.mjs";

export const EVIDENCE_MANIFEST_FILENAME = "research_evidence_manifest_v1.json";

export const CANONICAL_ARTIFACT_FILENAMES = Object.freeze([
  "tw_strategy_research_study_v1.json",
  "tw_strategy_research_study_v1.md",
  "mms_per_symbol_logistic_challenger_v1.json",
  "mms_prediction_retraining_result_v1.json",
]);

const PREDICTION_RESULT_FILENAME = CANONICAL_ARTIFACT_FILENAMES.at(-1);

/**
 * Parses CLI arguments. Requires exactly one --run-dir value and accepts one
 * optional --compare-to value.
 */
export function parseArgs(argv) {
  let runDir = null;
  let compareTo = null;

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--run-dir") {
      if (runDir !== null) {
        throw new Error("duplicate --run-dir argument");
      }
      const value = argv[index + 1];
      if (value === undefined || value.length === 0 || value.startsWith("--")) {
        throw new Error("missing required value for --run-dir <path>");
      }
      runDir = value;
      index += 1;
    } else if (flag.startsWith("--run-dir=")) {
      if (runDir !== null) {
        throw new Error("duplicate --run-dir argument");
      }
      const value = flag.slice("--run-dir=".length);
      if (value.length === 0) {
        throw new Error("missing required value for --run-dir <path>");
      }
      runDir = value;
    } else if (flag === "--compare-to") {
      if (compareTo !== null) {
        throw new Error("duplicate --compare-to argument");
      }
      const value = argv[index + 1];
      if (value === undefined || value.length === 0 || value.startsWith("--")) {
        throw new Error("missing required value for --compare-to <path>");
      }
      compareTo = value;
      index += 1;
    } else if (flag.startsWith("--compare-to=")) {
      if (compareTo !== null) {
        throw new Error("duplicate --compare-to argument");
      }
      const value = flag.slice("--compare-to=".length);
      if (value.length === 0) {
        throw new Error("missing required value for --compare-to <path>");
      }
      compareTo = value;
    } else if (flag.startsWith("--")) {
      throw new Error(`unrecognized flag ${flag}`);
    } else {
      throw new Error(`unexpected positional argument: ${flag}`);
    }
  }

  if (runDir === null) {
    throw new Error("missing required argument: --run-dir <path>");
  }

  return compareTo === null ? { runDir } : { runDir, compareTo };
}

function resolveRunDirectory(runDir) {
  const resolvedRunDir = path.resolve(runDir);
  let stats;
  try {
    stats = lstatSync(resolvedRunDir);
  } catch (error) {
    throw new Error(`failed to access run directory "${runDir}": ${error.message}`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`run directory is not a directory: "${runDir}"`);
  }
  return resolvedRunDir;
}

function readCanonicalArtifact(runDir, filename) {
  const filePath = path.join(runDir, filename);
  let stats;
  try {
    stats = lstatSync(filePath);
  } catch (error) {
    throw new Error(`failed to access required artifact "${filename}": ${error.message}`);
  }
  if (!stats.isFile()) {
    throw new Error(`required artifact is not a regular file: "${filename}"`);
  }

  let bytes;
  try {
    bytes = readFileSync(filePath);
  } catch (error) {
    throw new Error(`failed to read required artifact "${filename}": ${error.message}`);
  }

  return {
    filename,
    byteCount: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes,
  };
}

/**
 * Verifies the sibling evidence manifest of one run directory.
 *
 * Absence is normal (runs predating automatic manifest writing) and is
 * reported as ABSENT, never as an error. A manifest that is present,
 * however, must vouch for exactly the four canonical artifacts: an
 * unreadable, non-regular, unparseable, or schema-invalid manifest is
 * INVALID, and a valid manifest whose digests disagree with the bytes
 * on disk — or that omits a canonical artifact or lists an extra one —
 * is MISMATCH. Only a manifest listing exactly the canonical set with
 * every digest matching is MATCH, so a comparison can never silently
 * treat tampered or unevidenced bytes as a verified run.
 */
function inspectEvidenceManifest(runDir) {
  const manifestPath = path.join(runDir, EVIDENCE_MANIFEST_FILENAME);
  let stats;
  try {
    stats = lstatSync(manifestPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { status: "ABSENT", filename: EVIDENCE_MANIFEST_FILENAME, errors: [], results: [] };
    }
    return {
      status: "INVALID",
      filename: EVIDENCE_MANIFEST_FILENAME,
      errors: [`failed to access manifest: ${error.message}`],
      results: [],
    };
  }
  if (!stats.isFile()) {
    return {
      status: "INVALID",
      filename: EVIDENCE_MANIFEST_FILENAME,
      errors: ["manifest is not a regular file"],
      results: [],
    };
  }

  const bytes = readFileSync(manifestPath);
  const identity = {
    filename: EVIDENCE_MANIFEST_FILENAME,
    byteCount: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  let manifest;
  try {
    manifest = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    return { ...identity, status: "INVALID", errors: [`manifest is not valid JSON: ${error.message}`], results: [] };
  }

  const { errors, results } = verifyResearchEvidenceManifest(manifest, runDir);
  if (errors.length > 0) {
    return { ...identity, status: "INVALID", errors, results: [] };
  }

  const listed = manifest.artifacts.map((entry) => entry.filename);
  const discrepancies = [
    ...CANONICAL_ARTIFACT_FILENAMES
      .filter((filename) => !listed.includes(filename))
      .map((filename) => `manifest does not list canonical artifact: ${filename}`),
    ...listed
      .filter((filename) => !CANONICAL_ARTIFACT_FILENAMES.includes(filename))
      .map((filename) => `manifest lists non-canonical artifact: ${filename}`),
  ];
  const status = discrepancies.length === 0
    && results.every((result) => result.status === "MATCH")
    ? "MATCH"
    : "MISMATCH";
  return {
    ...identity,
    status,
    errors: discrepancies,
    results,
    gitCommit: manifest.run.gitCommit,
    gitDirty: manifest.run.gitDirty,
  };
}

/**
 * Reads and validates one completed research:tw output directory.
 */
export function inspectTwResearchRun(runDir) {
  const resolvedRunDir = resolveRunDirectory(runDir);
  const artifacts = CANONICAL_ARTIFACT_FILENAMES.map((filename) => (
    readCanonicalArtifact(resolvedRunDir, filename)
  ));
  const predictionArtifact = artifacts.find(
    ({ filename }) => filename === PREDICTION_RESULT_FILENAME,
  );

  let predictionResult;
  try {
    predictionResult = readPredictionRetrainingResultArtifact(
      predictionArtifact.bytes.toString("utf8"),
    );
  } catch (error) {
    throw new Error(`prediction-result artifact validation failed: ${error.message}`);
  }

  return { artifacts, predictionResult, manifest: inspectEvidenceManifest(resolvedRunDir) };
}

function manifestOf(inspection) {
  return inspection.manifest
    ?? { status: "ABSENT", filename: EVIDENCE_MANIFEST_FILENAME, errors: [], results: [] };
}

function appendManifestLines(lines, manifest, labelPrefix = "") {
  lines.push(`${labelPrefix}Manifest Status: ${manifest.status}`);
  if (manifest.status === "ABSENT") return;
  lines.push(`${labelPrefix}Manifest Filename: ${manifest.filename}`);
  lines.push(`${labelPrefix}Manifest Byte Count: ${manifest.byteCount}`);
  lines.push(`${labelPrefix}Manifest Computed SHA-256: ${manifest.sha256}`);
  if (manifest.gitCommit !== undefined) {
    lines.push(`${labelPrefix}Manifest Git Commit: ${manifest.gitCommit}`);
    lines.push(`${labelPrefix}Manifest Git Dirty: ${manifest.gitDirty}`);
  }
  for (const result of manifest.results) {
    lines.push(`${labelPrefix}Manifest Artifact Status: ${result.status}: ${result.filename}`);
  }
  for (const error of manifest.errors) {
    lines.push(`${labelPrefix}Manifest Error: ${error}`);
  }
}

/**
 * Formats a deterministic human-readable research-run inventory and summary.
 */
export function formatTwResearchRunInspection(inspection) {
  const { artifacts, predictionResult } = inspection;
  const lines = [
    "MMS TW RESEARCH RUN INSPECTION",
    "",
    "CANONICAL ARTIFACTS",
  ];

  for (const artifact of artifacts) {
    lines.push(`Filename: ${artifact.filename}`);
    lines.push(`Byte Count: ${artifact.byteCount}`);
    lines.push(`Computed SHA-256: ${artifact.sha256}`);
    lines.push("");
  }

  lines.push("EVIDENCE MANIFEST");
  appendManifestLines(lines, manifestOf(inspection));
  lines.push("");

  lines.push("PREDICTION-RESULT SUMMARY");
  lines.push(formatPredictionRetrainingResultSummary(predictionResult).trimEnd());

  return `${lines.join("\n")}\n`;
}

/**
 * Formats a deterministic comparison of two validated research-run
 * inventories and their prediction-result summaries.
 */
export function formatTwResearchRunComparison({ primary, comparison }) {
  const lines = [
    "MMS TW RESEARCH RUN COMPARISON",
    "",
    "CANONICAL ARTIFACTS",
  ];

  for (let index = 0; index < CANONICAL_ARTIFACT_FILENAMES.length; index += 1) {
    const filename = CANONICAL_ARTIFACT_FILENAMES[index];
    const primaryArtifact = primary.artifacts[index];
    const comparisonArtifact = comparison.artifacts[index];

    lines.push(`Filename: ${filename}`);
    lines.push(`Primary Byte Count: ${primaryArtifact.byteCount}`);
    lines.push(`Comparison Byte Count: ${comparisonArtifact.byteCount}`);
    lines.push(`Primary Computed SHA-256: ${primaryArtifact.sha256}`);
    lines.push(`Comparison Computed SHA-256: ${comparisonArtifact.sha256}`);
    lines.push(
      `Content Status: ${primaryArtifact.sha256 === comparisonArtifact.sha256
        ? "SAME"
        : "DIFFERENT"}`,
    );
    lines.push("");
  }

  const primaryManifest = manifestOf(primary);
  const comparisonManifest = manifestOf(comparison);
  lines.push("EVIDENCE MANIFESTS");
  appendManifestLines(lines, primaryManifest, "Primary ");
  appendManifestLines(lines, comparisonManifest, "Comparison ");
  const manifestContentStatus = primaryManifest.status === "ABSENT"
    && comparisonManifest.status === "ABSENT"
    ? "ABSENT"
    : primaryManifest.sha256 !== undefined
        && primaryManifest.sha256 === comparisonManifest.sha256
      ? "SAME"
      : "DIFFERENT";
  lines.push(`Manifest Content Status: ${manifestContentStatus}`);
  lines.push("");

  lines.push("PRIMARY PREDICTION-RESULT SUMMARY");
  lines.push(formatPredictionRetrainingResultSummary(primary.predictionResult).trimEnd());
  lines.push("");
  lines.push("COMPARISON PREDICTION-RESULT SUMMARY");
  lines.push(formatPredictionRetrainingResultSummary(comparison.predictionResult).trimEnd());

  return `${lines.join("\n")}\n`;
}

/**
 * CLI main entrypoint.
 */
export async function main(argv = process.argv.slice(2)) {
  const { runDir, compareTo } = parseArgs(argv);
  const primaryInspection = inspectTwResearchRun(runDir);

  // Fail closed: the report is always printed as evidence, but a present
  // manifest that does not verify (MISMATCH / INVALID) makes the CLI exit
  // non-zero. An absent manifest stays a normal, zero-exit outcome.
  const failIfManifestUnverified = (...inspections) => {
    if (inspections.some(({ manifest }) => manifest.status === "MISMATCH"
      || manifest.status === "INVALID")) {
      process.exitCode = 1;
    }
  };

  if (compareTo === undefined) {
    process.stdout.write(formatTwResearchRunInspection(primaryInspection));
    failIfManifestUnverified(primaryInspection);
    return;
  }

  const comparisonInspection = inspectTwResearchRun(compareTo);
  process.stdout.write(formatTwResearchRunComparison({
    primary: primaryInspection,
    comparison: comparisonInspection,
  }));
  failIfManifestUnverified(primaryInspection, comparisonInspection);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`Error: ${error.message}\n`);
    process.exit(1);
  }
}
