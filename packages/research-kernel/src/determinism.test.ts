import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  canonicalStringify,
  hashValue,
  runResearchEvidenceKernel,
  type MarketDataRow,
} from "./index.js";

function deterministicRows(): MarketDataRow[] {
  const start = Date.UTC(2022, 0, 1);
  return Array.from({ length: 110 }, (_, index) => {
    const close = 120 + Math.sin(index * Math.PI / 10) * 9 + index * 0.04;
    return {
      symbol: "DETERMINISTIC",
      date: new Date(start + index * 86_400_000).toISOString().slice(0, 10),
      open: close - 0.15,
      high: close + 0.7,
      low: close - 0.7,
      close,
      volume: 1100 + (index % 7) * 23,
      source: "test-owned/in-memory",
    };
  });
}

function invokeIndependently() {
  return runResearchEvidenceKernel({
    datasetVersion: {
      datasetId: "determinism-fixture",
      version: "v1",
      source: "test-owned/in-memory",
    },
    marketRows: deterministicRows(),
    logisticRegression: {
      iterations: 500,
      learningRate: 0.08,
      l2: 0.01,
    },
  });
}

describe("deterministic evidence identities", () => {
  it("matches a known SHA-256 vector for canonical JSON text", () => {
    expect(hashValue("abc"))
      .toBe("6cc43f858fbb763301637b5af970e2a46b46f461f27e5a0f41e009c59b827b25");
  });

  // Padding boundaries (55/56/63/64 bytes of payload around the 64-byte block), multi-block
  // input and 1-4 byte UTF-8 code points, checked against Node's own SHA-256.
  it.each([
    ["empty", ""],
    ["53 ascii", "a".repeat(53)],
    ["54 ascii", "a".repeat(54)],
    ["61 ascii", "b".repeat(61)],
    ["62 ascii", "b".repeat(62)],
    ["63 ascii", "c".repeat(63)],
    ["multi-block", "0123456789abcdef".repeat(1000)],
    ["two-byte utf8", "é".repeat(40)],
    ["three-byte utf8", "台積電".repeat(30)],
    ["four-byte utf8", "📈".repeat(25)],
    ["nested record", { b: [1, -0, 2.5e-7, "x"], a: { z: null, y: true } }],
  ])("hashValue matches node:crypto SHA-256 for %s", (_label, value) => {
    const expected = createHash("sha256").update(canonicalStringify(value), "utf8").digest("hex");
    expect(hashValue(value)).toBe(expected);
  });

  it("reproduces every required SHA-256 identity across independent invocations", () => {
    const first = invokeIndependently();
    const second = invokeIndependently();
    const firstHashes = {
      dataset: first.evidence.datasetSha256,
      features: first.evidence.featureRowsSha256,
      training: first.evidence.split.trainingRowsSha256,
      scaler: first.evidence.fit.scalerStateSha256,
      model: first.evidence.fit.modelStateSha256,
      validationCandidates: first.evidence.thresholdSelection.validationCandidateStateSha256,
      finalTestScoredRows: first.evidence.finalTest.finalTestScoredRowsSha256,
      normalizedEvidence: first.evidence.normalizedEvidenceSha256,
    };
    const secondHashes = {
      dataset: second.evidence.datasetSha256,
      features: second.evidence.featureRowsSha256,
      training: second.evidence.split.trainingRowsSha256,
      scaler: second.evidence.fit.scalerStateSha256,
      model: second.evidence.fit.modelStateSha256,
      validationCandidates: second.evidence.thresholdSelection.validationCandidateStateSha256,
      finalTestScoredRows: second.evidence.finalTest.finalTestScoredRowsSha256,
      normalizedEvidence: second.evidence.normalizedEvidenceSha256,
    };

    expect(secondHashes).toEqual(firstHashes);
    expect(Object.values(firstHashes).every((hash) => /^[a-f0-9]{64}$/.test(hash))).toBe(true);
    expect(canonicalStringify(second.evidence)).toBe(canonicalStringify(first.evidence));
  });

  // Values JSON cannot see used to be dropped silently, so each of these
  // collided with a plain value (Date/Map/Set/symbol-keyed all hashed as
  // "{}", a sparse array as if its holes were null). Hash inputs must be
  // JSON-shaped; anything else fails closed at any nesting depth.
  it.each([
    ["Date", new Date(0)],
    ["Map", new Map([["a", 1]])],
    ["Set", new Set([1])],
    ["typed array", new Uint8Array([1, 2])],
    ["class instance", new (class { a = 1; })()],
    ["symbol-keyed record", { [Symbol("s")]: 1 }],
    ["nested Date", { d: new Date(0) }],
    ["nested Map in array", [{ m: new Map() }]],
    ["sparse array", [1, , 3]],
    ["array with extra property", Object.assign([1, 2], { extra: 3 })],
    ["bigint", { a: 1n }],
    ["function", { a: () => 1 }],
    ["undefined array item", [undefined]],
    ["non-finite number", { a: Number.NaN }],
  ])("rejects %s instead of hashing a lossy projection", (_label, value) => {
    expect(() => hashValue(value)).toThrow(/failed closed/);
  });

  it("rejects circular structures with a fail-closed error, not a stack overflow", () => {
    const record: Record<string, unknown> = { a: 1 };
    record.self = record;
    const list: unknown[] = [1];
    list.push(list);
    expect(() => hashValue(record)).toThrow(/circular/);
    expect(() => hashValue(list)).toThrow(/circular/);
  });

  it("still hashes shared (non-circular) references and null-prototype records", () => {
    const shared = { a: 1 };
    expect(hashValue({ x: shared, y: shared })).toBe(hashValue({ x: { a: 1 }, y: { a: 1 } }));
    const nullPrototype: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    nullPrototype.a = 1;
    expect(hashValue(nullPrototype)).toBe(hashValue({ a: 1 }));
    // Key order and -0 normalization are unchanged from before the guard.
    expect(hashValue({ b: -0, a: 1 })).toBe(hashValue({ a: 1, b: 0 }));
  });
});
