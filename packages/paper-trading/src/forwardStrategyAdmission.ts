import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

/** Luck-check protocols registered before their results were computed. A changed protocol needs a new entry. */
export const LUCK_CHECK_PROTOCOL_SHA256 = "614fb590df28ecbe4dc3b86994e171a9840d11687adb9db0a8685e56dd0a34ce" as const;
const REGISTERED_LUCK_CHECK_PROTOCOLS: ReadonlySet<unknown> = new Set([LUCK_CHECK_PROTOCOL_SHA256]);
const MAXIMUM_P_VALUE = 0.05;

export interface ForwardStrategyEvidence {
  /** A luck-check result; it pins the selection result and the calibration by hash. */
  readonly luckCheckPath: string;
  readonly luckCheckSha256: string;
}

export interface ForwardStrategyRegistration {
  readonly candidateId: string;
  readonly evidence: ForwardStrategyEvidence | null;
}

/** They began forward observation before the luck check existed. Nothing may be added here. */
export const STARTED_BEFORE_LUCK_CHECK: ReadonlySet<string> = new Set([
  "lookback-40-entryz-1-exitz-0-hold-20",
  "lookback-20-entry-0.04-take-0.04-hold-10",
]);

/**
 * Every strategy allowed in forward observation. To add one, append its candidateId with the path and
 * SHA-256 of a luck-check result that passed; forward evidence updates refuse to start otherwise.
 */
export const FORWARD_STRATEGY_REGISTRY: readonly ForwardStrategyRegistration[] = Object.freeze(
  [...STARTED_BEFORE_LUCK_CHECK].map((candidateId) => Object.freeze({ candidateId, evidence: null })),
);

export class ForwardAdmissionError extends Error {
  constructor(readonly candidateId: string, reason: string) {
    super(`策略 ${candidateId} 不能進前瞻：${reason}`);
  }
}

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as JsonRecord : {};
}

async function assertPassingEvidence(root: string, { candidateId, evidence }: ForwardStrategyRegistration): Promise<void> {
  const refuse = (reason: string): never => { throw new ForwardAdmissionError(candidateId, reason); };
  if (evidence === null) return refuse("沒有附上成本關和運氣檢定的結果檔");
  const readPinned = async (path: unknown, sha256: unknown): Promise<JsonRecord> => {
    if (typeof path !== "string" || typeof sha256 !== "string") return refuse("結果檔沒有記錄它依據的檔案和 SHA-256");
    let bytes: Uint8Array;
    try {
      bytes = await readFile(resolve(root, path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return refuse(`找不到結果檔 ${path}`);
    }
    if (createHash("sha256").update(bytes).digest("hex") !== sha256) return refuse(`${path} 的 SHA-256 不符`);
    try {
      return record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    } catch {
      return refuse(`${path} 不是有效的 JSON`);
    }
  };

  const luck = await readPinned(evidence.luckCheckPath, evidence.luckCheckSha256);
  if (luck["artifactId"] !== "luck-check-v1" || !REGISTERED_LUCK_CHECK_PROTOCOLS.has(luck["protocolSha256"])) {
    return refuse("運氣檢定不是依已登記的協議做的");
  }
  if (luck["candidateId"] !== candidateId) return refuse("運氣檢定的對象是另一個策略");

  const selection = await readPinned(luck["selectionPath"], luck["selectionSha256"]);
  const rows = Array.isArray(selection["candidateDiagnostics"]) ? selection["candidateDiagnostics"].map(record) : [];
  const gates = record(rows.find((row) => row["candidateId"] === candidateId)?.["gates"]);
  if (selection["selectedCandidateId"] !== candidateId || gates["passed"] !== true) return refuse("沒有通過成本關");

  const calibration = await readPinned(luck["calibrationPath"], luck["calibrationSha256"]);
  if (calibration["accepted"] !== true || calibration["protocolSha256"] !== luck["protocolSha256"]) {
    return refuse("運氣檢定的校正不合格");
  }
  const test = record(luck["test"]);
  const pValue = test["pValue"];
  if (test["status"] !== "PASSED" || typeof pValue !== "number" || !(pValue > 0 && pValue <= MAXIMUM_P_VALUE)) {
    return refuse("沒有通過運氣檢定");
  }
}

/** Refuses unless every running strategy is registered, and every one added later passed both checks. */
export async function assertForwardStrategiesAdmitted(
  root: string,
  runningCandidateIds: readonly string[],
  registry: readonly ForwardStrategyRegistration[] = FORWARD_STRATEGY_REGISTRY,
): Promise<void> {
  for (const candidateId of runningCandidateIds) {
    if (!registry.some((entry) => entry.candidateId === candidateId)) {
      throw new ForwardAdmissionError(candidateId, "沒有登記，也沒有附上成本關和運氣檢定的結果檔");
    }
  }
  for (const entry of registry) {
    if (!STARTED_BEFORE_LUCK_CHECK.has(entry.candidateId)) await assertPassingEvidence(root, entry);
  }
}
