import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadForwardEvidenceState, runForwardEvidenceAccumulator } from "./forwardEvidenceAccumulator.js";
import { LUCK_CHECK_RESULT_PATH } from "./forwardEvidenceStatusReport.js";
import {
  assertForwardStrategiesAdmitted,
  FORWARD_STRATEGY_REGISTRY,
  ForwardAdmissionError,
  LUCK_CHECK_PROTOCOL_SHA256,
  STARTED_BEFORE_LUCK_CHECK,
} from "./forwardStrategyAdmission.js";

const NEW_STRATEGY = "new-strategy";
const PATHS = { luck: "results/luck.json", selection: "results/selection.json", calibration: "results/calibration.json" } as const;
const digest = (contents: string) => createHash("sha256").update(contents).digest("hex");

let root = "";
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "mms-admission-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function write(path: string, value: unknown): Promise<string> {
  const contents = typeof value === "string" ? value : JSON.stringify(value);
  await mkdir(dirname(resolve(root, path)), { recursive: true });
  await writeFile(resolve(root, path), contents);
  return digest(contents);
}

interface Changes {
  readonly luck?: object;
  readonly test?: object;
  readonly selection?: object;
  readonly gatesPassed?: boolean;
  readonly calibration?: object;
}

/** Writes a complete passing set of result files with the given changes, and returns its registration. */
async function register({ luck, test, selection, gatesPassed = true, calibration }: Changes = {}) {
  const selectionSha256 = await write(PATHS.selection, {
    selectedCandidateId: NEW_STRATEGY, candidateDiagnostics: [{ candidateId: NEW_STRATEGY, gates: { passed: gatesPassed } }], ...selection,
  });
  const calibrationSha256 = await write(PATHS.calibration, { accepted: true, protocolSha256: LUCK_CHECK_PROTOCOL_SHA256, ...calibration });
  const luckCheckSha256 = await write(PATHS.luck, {
    artifactId: "luck-check-v1",
    protocolSha256: LUCK_CHECK_PROTOCOL_SHA256,
    candidateId: NEW_STRATEGY,
    selectionPath: PATHS.selection,
    selectionSha256,
    calibrationPath: PATHS.calibration,
    calibrationSha256,
    test: { status: "PASSED", pValue: 0.05, ...test },
    ...luck,
  });
  return { candidateId: NEW_STRATEGY, evidence: { luckCheckPath: PATHS.luck, luckCheckSha256 } };
}

const admit = (entry: Awaited<ReturnType<typeof register>> | { candidateId: string; evidence: null }) => (
  assertForwardStrategiesAdmitted(root, [NEW_STRATEGY], [...FORWARD_STRATEGY_REGISTRY, entry])
);

describe("forward strategy admission", () => {
  it("admits a new strategy that passed the cost gates and the luck check", async () => {
    await expect(admit(await register())).resolves.toBeUndefined();
  });

  it("keeps the two strategies that started before the luck check, and only those", async () => {
    const { strategies } = await loadForwardEvidenceState(process.cwd());
    const running = Object.values(strategies).map(({ candidateId }) => candidateId);
    expect([...STARTED_BEFORE_LUCK_CHECK].sort()).toEqual([...running].sort());
    expect(running).toHaveLength(2);
    // An empty directory: neither needs a result file.
    await expect(assertForwardStrategiesAdmitted(root, running)).resolves.toBeUndefined();
  });

  it.each([
    { name: "has no result file attached", entry: async () => ({ candidateId: NEW_STRATEGY, evidence: null }), message: /沒有附上成本關和運氣檢定的結果檔/ },
    {
      name: "points to a missing luck-check file",
      entry: async () => { const entry = await register(); await rm(resolve(root, PATHS.luck)); return entry; },
      message: /找不到結果檔 results\/luck.json/,
    },
    {
      name: "has a luck-check file edited after registration",
      entry: async () => { const entry = await register(); await write(PATHS.luck, { ...JSON.parse(await readFile(resolve(root, PATHS.luck), "utf8")), note: 1 }); return entry; },
      message: /luck.json 的 SHA-256 不符/,
    },
    {
      name: "has a selection file edited after the luck check",
      entry: async () => { const entry = await register(); await write(PATHS.selection, {}); return entry; },
      message: /selection.json 的 SHA-256 不符/,
    },
    {
      name: "has a calibration file edited after the luck check",
      entry: async () => { const entry = await register(); await write(PATHS.calibration, {}); return entry; },
      message: /calibration.json 的 SHA-256 不符/,
    },
    { name: "passed only the cost gates", entry: () => register({ test: { status: "NOT_DISTINGUISHABLE_FROM_LUCK", pValue: 0.83 } }), message: /沒有通過運氣檢定/ },
    { name: "claims a pass above 5%", entry: () => register({ test: { pValue: 0.0501 } }), message: /沒有通過運氣檢定/ },
    { name: "has no p-value", entry: () => register({ test: { pValue: null } }), message: /沒有通過運氣檢定/ },
    { name: "passed only the luck check", entry: () => register({ gatesPassed: false }), message: /沒有通過成本關/ },
    { name: "was not the selected candidate", entry: () => register({ selection: { selectedCandidateId: "other" } }), message: /沒有通過成本關/ },
    { name: "borrows another strategy's luck check", entry: () => register({ luck: { candidateId: "other" } }), message: /另一個策略/ },
    { name: "was checked under an unregistered protocol", entry: () => register({ luck: { protocolSha256: "0".repeat(64) } }), message: /已登記的協議/ },
    { name: "was checked with a rejected calibration", entry: () => register({ calibration: { accepted: false } }), message: /校正不合格/ },
    { name: "does not name its selection file", entry: () => register({ luck: { selectionPath: undefined } }), message: /沒有記錄它依據的檔案/ },
  ])("refuses a new strategy that $name", async ({ entry, message }) => {
    const refused = admit(await entry());
    await expect(refused).rejects.toBeInstanceOf(ForwardAdmissionError);
    await expect(refused).rejects.toThrow(message);
  });

  it("refuses a running strategy nobody registered", async () => {
    await expect(assertForwardStrategiesAdmitted(root, [NEW_STRATEGY])).rejects.toThrow(/沒有登記/);
  });

  it("refuses the current candidate: it passed the cost gates but not the luck check", async () => {
    const contents = await readFile(resolve(process.cwd(), LUCK_CHECK_RESULT_PATH), "utf8");
    const { candidateId } = JSON.parse(contents) as { candidateId: string };
    await expect(assertForwardStrategiesAdmitted(process.cwd(), [candidateId], [
      ...FORWARD_STRATEGY_REGISTRY,
      { candidateId, evidence: { luckCheckPath: LUCK_CHECK_RESULT_PATH, luckCheckSha256: digest(contents) } },
    ])).rejects.toThrow(/沒有通過運氣檢定/);
  });

  it.each([
    ["a new strategy without results", [...FORWARD_STRATEGY_REGISTRY, { candidateId: NEW_STRATEGY, evidence: null }], /沒有附上/],
    ["a running strategy missing from the registry", FORWARD_STRATEGY_REGISTRY.slice(1), /沒有登記/],
  ])("stops the forward evidence update before it fetches or writes: %s", async (_name, strategyRegistry, message) => {
    let fetched = false;
    let evaluated = false;
    await expect(runForwardEvidenceAccumulator({
      projectRoot: process.cwd(),
      strategyRegistry,
      fetchRows: async () => { fetched = true; throw new Error("must not fetch"); },
      evaluate: () => { evaluated = true; throw new Error("must not evaluate"); },
    })).rejects.toThrow(message);
    expect([fetched, evaluated]).toEqual([false, false]);
  });
});
