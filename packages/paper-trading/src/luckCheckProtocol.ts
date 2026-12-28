import { asRecord, parseJsonRecord } from "./forwardEvidenceAccumulator.js";
import { LUCK_CHECK_PROTOCOL_SHA256 } from "./forwardStrategyAdmission.js";
import { readPinned } from "./costGatedSelection.js";

export const LUCK_CHECK_PROTOCOL_PATH = "packages/paper-trading/luck-check-protocol-v1.json" as const;

export interface SyntheticSettings {
  readonly symbols: number;
  readonly rowsPerSymbol: number;
  readonly dailyVolatility: number;
  readonly garchAlpha: number;
  readonly garchBeta: number;
  readonly studentDegreesOfFreedom: number;
  readonly crossSymbolCorrelation: number;
  readonly holdExposureShare: number;
  readonly notionalMinor: number;
}

export interface LuckCheckProtocol {
  readonly selectionPath: string;
  readonly selectionSha256: string;
  readonly cutoffDate: string;
  readonly minimumEvaluationDays: number;
  readonly alpha: number;
  readonly resamples: number;
  readonly seed: number;
  readonly calibration: {
    readonly simulations: number;
    readonly resamplesPerSimulation: number;
    readonly prefix: number;
    readonly synthetic: SyntheticSettings;
    readonly falsePositiveRate: { readonly minimum: number; readonly maximum: number };
    readonly edgeCandidateId: string;
    readonly annualEdgePercents: readonly number[];
    readonly minimumDetectionRateAtLargestEdge: number;
  };
}

function field(parent: Record<string, unknown>, key: string): Record<string, unknown> {
  return asRecord(parent[key], `luck-check protocol ${key}`);
}

function number(parent: Record<string, unknown>, key: string): number {
  const value = parent[key];
  if (typeof value !== "number" || !Number.isFinite(value)) throw new TypeError(`luck-check protocol ${key} must be a number`);
  return value;
}

function text(parent: Record<string, unknown>, key: string): string {
  const value = parent[key];
  if (typeof value !== "string" || value === "") throw new TypeError(`luck-check protocol ${key} must be a non-empty string`);
  return value;
}

/** Reads the protocol committed before any result; its hash is pinned, so the values need no further checks. */
export async function loadLuckCheckProtocol(root: string): Promise<LuckCheckProtocol> {
  const raw = parseJsonRecord(
    await readPinned(root, LUCK_CHECK_PROTOCOL_PATH, LUCK_CHECK_PROTOCOL_SHA256), LUCK_CHECK_PROTOCOL_PATH,
  );
  const inputs = field(raw, "inputs");
  const test = field(raw, "test");
  const calibration = field(raw, "calibration");
  const synthetic = field(calibration, "syntheticData");
  const accepted = field(calibration, "falsePositiveRate");
  const edge = field(calibration, "knownEdge");
  return Object.freeze({
    selectionPath: text(inputs, "selectionResultPath"),
    selectionSha256: text(inputs, "selectionResultSha256"),
    cutoffDate: text(inputs, "cutoffDate"),
    minimumEvaluationDays: number(field(raw, "series"), "minimumEvaluationDays"),
    alpha: number(test, "oneSidedAlpha"),
    resamples: number(test, "resamples"),
    seed: number(field(test, "random"), "seed"),
    calibration: Object.freeze({
      simulations: number(calibration, "simulations"),
      resamplesPerSimulation: number(calibration, "resamplesPerSimulation"),
      prefix: number(calibration, "reproducibilityPrefix"),
      synthetic: Object.freeze({
        symbols: number(synthetic, "symbols"),
        rowsPerSymbol: number(synthetic, "rowsPerSymbol"),
        dailyVolatility: number(synthetic, "dailyVolatility"),
        garchAlpha: number(synthetic, "garchAlpha"),
        garchBeta: number(synthetic, "garchBeta"),
        studentDegreesOfFreedom: number(synthetic, "studentDegreesOfFreedom"),
        crossSymbolCorrelation: number(synthetic, "crossSymbolCorrelation"),
        holdExposureShare: number(synthetic, "holdExposureShare"),
        notionalMinor: number(synthetic, "notionalMinor"),
      }),
      falsePositiveRate: Object.freeze({ minimum: number(accepted, "minimum"), maximum: number(accepted, "maximum") }),
      edgeCandidateId: text(edge, "candidateId"),
      annualEdgePercents: Object.freeze([...(edge["annualEdgePercents"] as readonly number[])]),
      minimumDetectionRateAtLargestEdge: number(edge, "minimumDetectionRateAtLargestEdge"),
    }),
  });
}
