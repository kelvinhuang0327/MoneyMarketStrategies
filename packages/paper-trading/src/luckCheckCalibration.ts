import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { stderr, stdout } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadCostGatedInputs, trendStates, type CostGatedProtocol } from "./costGatedSelection.js";
import { LUCK_CHECK_PROTOCOL_SHA256 } from "./forwardStrategyAdmission.js";
import { loadLuckCheckProtocol, LUCK_CHECK_PROTOCOL_PATH, type LuckCheckProtocol, type SyntheticSettings } from "./luckCheckProtocol.js";
import { bootstrapMaxima, candidateTotals, createRandom, expectedBlockLength, pValueOf, type ExcessPanel } from "./realityCheck.js";
import { buildZScoreRollingOriginFolds } from "./zscoreWinRateSelector.js";

export const LUCK_CHECK_CALIBRATION_PATH = "packages/paper-trading/luck-check-calibration-v1.json" as const;

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const TRADING_DAYS_PER_YEAR = 250;
const DAILY_MOVE_LIMIT = 0.099;
const SYNTHETIC_DATA_PURPOSE = 1;
export const BOOTSTRAP_PURPOSE = 2;

type TrendRules = Pick<CostGatedProtocol, "candidates" | "shortVolatilityBars" | "longVolatilityBars">;

function createNormal(random: () => number): () => number {
  let spare: number | null = null;
  return () => {
    if (spare !== null) {
      const value = spare;
      spare = null;
      return value;
    }
    const radius = Math.sqrt(-2 * Math.log(1 - random()));
    const angle = 2 * Math.PI * random();
    spare = radius * Math.sin(angle);
    return radius * Math.cos(angle);
  };
}

/** Driftless daily returns with volatility clustering, fat tails and a common factor, one row per symbol. */
function syntheticReturns(settings: SyntheticSettings, random: () => number): readonly Float64Array[] {
  const normal = createNormal(random);
  const { rowsPerSymbol, garchAlpha, garchBeta, studentDegreesOfFreedom: degrees, crossSymbolCorrelation } = settings;
  const longRun = settings.dailyVolatility ** 2;
  const variances = new Float64Array(settings.symbols).fill(longRun);
  const returns = Array.from({ length: settings.symbols }, () => new Float64Array(rowsPerSymbol));
  for (let row = 1; row < rowsPerSymbol; row += 1) {
    const common = normal();
    let chiSquare = 0;
    for (let index = 0; index < degrees; index += 1) chiSquare += normal() ** 2;
    const tail = Math.sqrt((degrees - 2) / chiSquare);
    for (let symbol = 0; symbol < settings.symbols; symbol += 1) {
      const shock = Math.sqrt(crossSymbolCorrelation) * common + Math.sqrt(1 - crossSymbolCorrelation) * normal();
      const move = Math.sqrt(variances[symbol]!) * tail * shock;
      const value = Math.max(-DAILY_MOVE_LIMIT, Math.min(DAILY_MOVE_LIMIT, move));
      returns[symbol]![row] = value;
      variances[symbol] = longRun * (1 - garchAlpha - garchBeta) + garchAlpha * value ** 2 + garchBeta * variances[symbol]!;
    }
  }
  return returns;
}

/** The registered trend rules on driftless prices: every daily excess has an expected value of exactly 0. */
export function syntheticPanel(settings: SyntheticSettings, rules: TrendRules, random: () => number): ExcessPanel {
  const folds = buildZScoreRollingOriginFolds(settings.rowsPerSymbol);
  const firstRow = folds[0]!.validationStartIndex;
  const dayCount = settings.rowsPerSymbol - firstRow;
  const candidateCount = rules.candidates.length;
  const values = new Float64Array(dayCount * candidateCount);
  for (const returns of syntheticReturns(settings, random)) {
    let price = 100;
    const closes = Array.from(returns, (value) => (price *= 1 + value));
    rules.candidates.forEach((candidate, column) => {
      for (const { validationStartIndex: startIndex, validationEndIndex: endIndex } of folds) {
        const states = trendStates(closes, { startIndex, endIndex }, candidate, rules);
        for (let row = startIndex; row < endIndex; row += 1) {
          // Decided at one close, filled at the next, so it first earns the return after that.
          const held = row - startIndex >= 2 && states[row - startIndex - 2]! ? 1 : 0;
          values[(row - firstRow) * candidateCount + column]! += Math.round(
            settings.notionalMinor * (held - settings.holdExposureShare) * returns[row]!,
          );
        }
      }
    });
  }
  // Math.round can leave -0, which would print and compare differently from 0.
  return { values: values.map((value) => value + 0), dayCount, candidateCount };
}

interface Tally {
  readonly falsePositives: number;
  /** Per edge size: how often the check passed, and passed for the candidate that has the edge. */
  readonly detections: readonly number[];
  readonly exceedancesSha256: string;
}

interface CalibrationRun {
  readonly dayCount: number;
  readonly blockLength: number;
  readonly dailyEdgesMinor: readonly number[];
  readonly prefix: Tally;
  readonly full: Tally;
}

/** Repeats the real decision on synthetic data: pick the largest total excess, then check it for luck. */
export function runCalibration(protocol: LuckCheckProtocol, rules: TrendRules, simulations: number): CalibrationRun {
  const { synthetic, resamplesPerSimulation, prefix, edgeCandidateId, annualEdgePercents } = protocol.calibration;
  const edgeColumn = rules.candidates.findIndex(({ candidateId }) => candidateId === edgeCandidateId);
  if (edgeColumn < 0) throw new TypeError("calibration edge candidate is not registered");
  const dailyEdgesMinor = annualEdgePercents.map((percent) => (
    Math.round((percent / 100) * settingsNotional(synthetic) / TRADING_DAYS_PER_YEAR)
  ));
  let falsePositives = 0;
  const detections = dailyEdgesMinor.map(() => 0);
  const hash = createHash("sha256");
  const tally = (): Tally => Object.freeze({
    falsePositives, detections: Object.freeze([...detections]), exceedancesSha256: hash.copy().digest("hex"),
  });
  let prefixTally: Tally | null = null;
  let dayCount = 0;
  let blockLength = 0;
  for (let simulation = 0; simulation < simulations; simulation += 1) {
    const panel = syntheticPanel(synthetic, rules, createRandom(protocol.seed, simulation, SYNTHETIC_DATA_PURPOSE));
    dayCount = panel.dayCount;
    blockLength = expectedBlockLength(dayCount);
    const { maxima } = bootstrapMaxima(panel, {
      resamples: resamplesPerSimulation,
      expectedBlockLength: blockLength,
      random: createRandom(protocol.seed, simulation, BOOTSTRAP_PURPOSE),
    }, edgeColumn);
    const totals = candidateTotals(panel);
    // A constant daily edge moves a candidate's resampled and observed totals alike, so the maxima stay the same.
    const decide = (dailyEdgeMinor: number) => {
      const shifted = totals.slice();
      shifted[edgeColumn]! += dailyEdgeMinor * panel.dayCount;
      const best = shifted.indexOf(Math.max(...shifted));
      const pValue = pValueOf(maxima, shifted[best]!);
      return { best, pValue, passed: shifted[best]! > 0 && pValue <= protocol.alpha };
    };
    const noEdge = decide(0);
    if (noEdge.passed) falsePositives += 1;
    hash.update(`${Math.round(noEdge.pValue * (resamplesPerSimulation + 1))}\n`);
    dailyEdgesMinor.forEach((edge, index) => {
      const { best, passed } = decide(edge);
      if (passed && best === edgeColumn) detections[index]! += 1;
    });
    if (simulation + 1 === prefix) prefixTally = tally();
  }
  if (prefixTally === null) throw new TypeError(`calibration needs at least ${prefix} simulations`);
  return Object.freeze({ dayCount, blockLength, dailyEdgesMinor: Object.freeze(dailyEdgesMinor), prefix: prefixTally, full: tally() });
}

function settingsNotional({ notionalMinor, symbols }: SyntheticSettings): number {
  return notionalMinor * symbols;
}

export function isCalibrationAccepted(
  { falsePositives, detections }: Pick<Tally, "falsePositives" | "detections">,
  { simulations, falsePositiveRate, minimumDetectionRateAtLargestEdge }: LuckCheckProtocol["calibration"],
): boolean {
  const rate = falsePositives / simulations;
  return rate >= falsePositiveRate.minimum
    && rate <= falsePositiveRate.maximum
    && detections.at(-1)! / simulations >= minimumDetectionRateAtLargestEdge;
}

export async function buildLuckCheckCalibration(root: string): Promise<string> {
  const protocol = await loadLuckCheckProtocol(root);
  const { protocol: rules } = await loadCostGatedInputs(root);
  const { calibration } = protocol;
  const { dayCount, blockLength, dailyEdgesMinor, prefix, full } = runCalibration(protocol, rules, calibration.simulations);
  const rate = full.falsePositives / calibration.simulations;
  return `${JSON.stringify({
    schemaVersion: 1,
    artifactId: "luck-check-calibration-v1",
    dataKind: "SYNTHETIC_ONLY",
    protocolPath: LUCK_CHECK_PROTOCOL_PATH,
    protocolSha256: LUCK_CHECK_PROTOCOL_SHA256,
    simulations: calibration.simulations,
    resamplesPerSimulation: calibration.resamplesPerSimulation,
    evaluationDays: dayCount,
    expectedBlockLength: blockLength,
    noEdge: {
      falsePositives: full.falsePositives,
      falsePositiveRate: rate,
      standardError: Math.sqrt((rate * (1 - rate)) / calibration.simulations),
      acceptedRange: calibration.falsePositiveRate,
    },
    knownEdge: calibration.annualEdgePercents.map((annualEdgePercent, index) => ({
      annualEdgePercent,
      totalEdgeTwd: (dailyEdgesMinor[index]! * dayCount) / 100,
      detections: full.detections[index],
      detectionRate: full.detections[index]! / calibration.simulations,
    })),
    accepted: isCalibrationAccepted(full, calibration),
    exceedancesSha256: full.exceedancesSha256,
    reproducibilityPrefix: { simulations: calibration.prefix, ...prefix },
  }, null, 2)}\n`;
}

async function main(args: readonly string[]): Promise<void> {
  if (args.length > 0) throw new TypeError("luck-check calibration accepts no overrides; the committed protocol is the only input");
  const contents = await buildLuckCheckCalibration(PROJECT_ROOT);
  await writeFile(resolve(PROJECT_ROOT, LUCK_CHECK_CALIBRATION_PATH), contents, "utf8");
  stdout.write(contents);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void main(process.argv.slice(2)).catch((error: unknown) => {
    stderr.write(`paper:luck-check:calibrate: ${error instanceof Error ? error.message : "unknown error"}\n`);
    process.exitCode = 1;
  });
}
