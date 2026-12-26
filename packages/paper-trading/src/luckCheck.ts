import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { stderr, stdout } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  loadCostGatedInputs,
  prepareSymbolInputs,
  readPinned,
  replayCandidateSegments,
  sameExposureHoldPnlMinor,
  type CostGatedProtocol,
  type SymbolInput,
  type TrendCandidate,
} from "./costGatedSelection.js";
import { asRecord, parseJsonRecord } from "./forwardEvidenceAccumulator.js";
import { LUCK_CHECK_RESULT_PATH, luckCheckConclusions, type LuckCheckStatus } from "./forwardEvidenceStatusReport.js";
import { LUCK_CHECK_PROTOCOL_SHA256 } from "./forwardStrategyAdmission.js";
import { BOOTSTRAP_PURPOSE, LUCK_CHECK_CALIBRATION_PATH } from "./luckCheckCalibration.js";
import { loadLuckCheckProtocol, LUCK_CHECK_PROTOCOL_PATH, type LuckCheckProtocol } from "./luckCheckProtocol.js";
import { createRandom, expectedBlockLength, requiredDays, runRealityCheck, type ExcessPanel, type RealityCheck } from "./realityCheck.js";
import { formatTwdMinor } from "./zscoreWinRateSelector.js";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const Z_ONE_SIDED_5_PERCENT = 1.6448536;

/** One symbol's daily excess in minor units: one value per candidate for every date the symbol has. */
export interface SymbolSeries {
  readonly symbol: string;
  readonly days: ReadonlyMap<string, readonly bigint[]>;
}

export interface DatedPanel extends ExcessPanel {
  readonly dates: readonly string[];
}

export interface LuckCheckOutcome {
  readonly status: LuckCheckStatus;
  readonly evaluationDays: number;
  readonly blockLength: number;
  readonly excessMinor: bigint;
  readonly check: RealityCheck | null;
}

/** Candidate P&L minus same-exposure hold P&L, day by day. Every segment adds up to its selection-result excess. */
export function dailyExcess(input: SymbolInput, candidates: readonly TrendCandidate[], protocol: CostGatedProtocol): SymbolSeries {
  const days = new Map<string, bigint[]>();
  candidates.forEach((candidate, column) => {
    for (const { segment, replay, hold } of replayCandidateSegments(candidate, input, protocol)) {
      let previous = 0n;
      replay.cumulativePnlMinor.forEach((own, offset) => {
        const excess = own - sameExposureHoldPnlMinor(
          { netPnlMinor: hold.cumulativePnlMinor[offset]!, exposureMinorDays: hold.exposureMinorDays },
          replay.exposureMinorDays,
        );
        const { date } = input.bars[segment.startIndex + offset]!;
        const row = days.get(date) ?? candidates.map(() => 0n);
        row[column] = excess - previous;
        days.set(date, row);
        previous = excess;
      });
    }
  });
  return { symbol: input.symbol, days };
}

/** Adds the symbols up per date. A symbol without that date adds 0; its next real day carries the whole move. */
export function combineSeries(series: readonly SymbolSeries[], candidateCount: number): DatedPanel {
  const dates = [...new Set(series.flatMap(({ days }) => [...days.keys()]))].sort();
  const values = Float64Array.from(dates.flatMap((date) => (
    Array.from({ length: candidateCount }, (_, column) => (
      Number(series.reduce((sum, { days }) => sum + (days.get(date)?.[column] ?? 0n), 0n))
    ))
  )));
  return { dates, values, dayCount: dates.length, candidateCount };
}

export function checkLuck(
  panel: ExcessPanel,
  selected: number,
  { minimumEvaluationDays, alpha, resamples, seed }: Pick<LuckCheckProtocol, "minimumEvaluationDays" | "alpha" | "resamples" | "seed">,
  blockLength = expectedBlockLength(panel.dayCount),
): LuckCheckOutcome {
  let total = 0;
  for (let day = 0; day < panel.dayCount; day += 1) total += panel.values[day * panel.candidateCount + selected]!;
  const outcome = { evaluationDays: panel.dayCount, blockLength, excessMinor: BigInt(total) };
  if (panel.dayCount < minimumEvaluationDays) return Object.freeze({ ...outcome, status: "NOT_EVALUABLE", check: null });
  const check = runRealityCheck(panel, selected, {
    resamples, expectedBlockLength: blockLength, random: createRandom(seed, 0, BOOTSTRAP_PURPOSE),
  });
  return Object.freeze({
    ...outcome,
    status: total > 0 && check.pValue <= alpha ? "PASSED" : "NOT_DISTINGUISHABLE_FROM_LUCK",
    check,
  });
}

const twd = (minor: number) => formatTwdMinor(BigInt(Math.round(minor)));

/** Stops unless every candidate's daily series adds up to the amounts already published, per symbol and in total. */
export function assertReconciled(
  series: readonly SymbolSeries[],
  candidates: readonly TrendCandidate[],
  selection: Record<string, unknown>,
): void {
  const rows = (selection["candidateDiagnostics"] as readonly unknown[]).map((row) => asRecord(row, "candidateDiagnostics"));
  candidates.forEach(({ candidateId }, column) => {
    const published = rows.find((row) => row["candidateId"] === candidateId);
    if (published === undefined) throw new TypeError(`selection result has no candidate ${candidateId}`);
    const totals = series.map(({ symbol, days }) => ({
      symbol, minor: [...days.values()].reduce((sum, row) => sum + row[column]!, 0n),
    }));
    const expected = (published["perSymbol"] as readonly unknown[]).map((row) => asRecord(row, "perSymbol"));
    if (
      expected.length !== totals.length
      || totals.some(({ symbol, minor }) => (
        expected.find((row) => row["symbol"] === symbol)?.["excessOverSameExposureHold"] !== formatTwdMinor(minor)
      ))
      || asRecord(published["aggregate"], "aggregate")["excessOverSameExposureHold"]
        !== formatTwdMinor(totals.reduce((sum, { minor }) => sum + minor, 0n))
    ) {
      throw new Error(`daily excess of ${candidateId} does not add up to the selection result`);
    }
  });
}

/** The registered analysis of one selected candidate. Everything after `test` is descriptive only. */
export function analyseLuck(
  series: readonly SymbolSeries[],
  candidateIds: readonly string[],
  candidateId: string,
  protocol: Pick<LuckCheckProtocol, "minimumEvaluationDays" | "alpha" | "resamples" | "seed">,
) {
  const selected = candidateIds.indexOf(candidateId);
  if (selected < 0) throw new TypeError(`${candidateId} is not one of the checked candidates`);
  const panel = combineSeries(series, candidateIds.length);
  const main = checkLuck(panel, selected, protocol);
  const { check, evaluationDays } = main;
  const days = (critical: number) => (
    check === null ? null : requiredDays(evaluationDays, check.statistic, critical, check.selectedStandardDeviation)
  );
  const summary = ({ status, evaluationDays: count, excessMinor, check: result }: LuckCheckOutcome) => ({
    evaluationDays: count, excess: formatTwdMinor(excessMinor), pValue: result?.pValue ?? null, status,
  });
  const headline = {
    candidateId,
    candidateCount: candidateIds.length,
    test: {
      ...summary(main),
      alpha: protocol.alpha,
      statistic: "SUM_OF_DAILY_EXCESS_OVER_SAME_EXPOSURE_HOLD",
      startDate: panel.dates[0] ?? null,
      endDate: panel.dates.at(-1) ?? null,
      expectedBlockLength: main.blockLength,
      resamples: protocol.resamples,
      seed: protocol.seed,
    },
    luckOfTheBest: check === null ? null : {
      median: twd(check.luckMedian),
      percentile95: twd(check.luck95thPercentile),
    },
    requiredDays: {
      power: 0.8,
      thisCandidateOnly: days(Z_ONE_SIDED_5_PERCENT * (check?.selectedStandardDeviation ?? 0)),
      bestOfAllCandidates: days(check?.luck95thPercentile ?? 0),
    },
  };
  return {
    ...headline,
    conclusions: luckCheckConclusions(headline),
    descriptiveOnly: {
      excessStandardDeviation: check === null ? null : twd(check.selectedStandardDeviation),
      leaveOneSymbolOut: series.map(({ symbol }) => ({
        withoutSymbol: symbol,
        ...summary(checkLuck(combineSeries(series.filter((row) => row.symbol !== symbol), candidateIds.length), selected, protocol)),
      })),
      blockLengthSensitivity: [main.blockLength / 2, main.blockLength * 2].map((length) => {
        const blockLength = Math.max(1, Math.round(length));
        return { expectedBlockLength: blockLength, pValue: checkLuck(panel, selected, protocol, blockLength).check?.pValue ?? null };
      }),
    },
  };
}

/** The real result may be computed only after the synthetic calibration was accepted under the same protocol. */
export async function readAcceptedCalibration(root: string): Promise<string> {
  const bytes = await readFile(resolve(root, LUCK_CHECK_CALIBRATION_PATH));
  const calibration = parseJsonRecord(bytes, LUCK_CHECK_CALIBRATION_PATH);
  if (calibration["protocolSha256"] !== LUCK_CHECK_PROTOCOL_SHA256 || calibration["accepted"] !== true) {
    throw new Error("合成資料校正不合格，或不是依目前的協議做的；不計算真實結果");
  }
  return createHash("sha256").update(bytes).digest("hex");
}

export async function buildLuckCheckResult(root: string = PROJECT_ROOT): Promise<string> {
  const calibrationSha256 = await readAcceptedCalibration(root);
  const luck = await loadLuckCheckProtocol(root);
  const selection = parseJsonRecord(await readPinned(root, luck.selectionPath, luck.selectionSha256), luck.selectionPath);
  const { protocol, parsedBySymbol } = await loadCostGatedInputs(root);
  if (protocol.cutoffDate !== luck.cutoffDate) throw new TypeError("luck check and selection use different cutoff dates");
  const candidateId = selection["selectedCandidateId"];
  if (typeof candidateId !== "string") throw new TypeError("selection result has no selected candidate to check");
  const series = prepareSymbolInputs(parsedBySymbol, protocol).inputs
    .map((input) => dailyExcess(input, protocol.candidates, protocol));
  assertReconciled(series, protocol.candidates, selection);
  const { conclusions, descriptiveOnly, ...analysis } = analyseLuck(
    series, protocol.candidates.map((candidate) => candidate.candidateId), candidateId, luck,
  );
  const column = protocol.candidates.findIndex((candidate) => candidate.candidateId === candidateId);
  return `${JSON.stringify({
    schemaVersion: 1,
    artifactId: "luck-check-v1",
    classification: "RETROSPECTIVE_LUCK_CHECK_NOT_INVESTMENT_ADVICE",
    conclusions,
    protocolPath: LUCK_CHECK_PROTOCOL_PATH,
    protocolSha256: LUCK_CHECK_PROTOCOL_SHA256,
    calibrationPath: LUCK_CHECK_CALIBRATION_PATH,
    calibrationSha256,
    selectionPath: luck.selectionPath,
    selectionSha256: luck.selectionSha256,
    historicalInputSha256: protocol.inputSha256,
    historicalDataEnd: protocol.cutoffDate,
    ...analysis,
    excessBySymbol: series.map(({ symbol, days }) => ({
      symbol,
      evaluationDays: days.size,
      excess: formatTwdMinor([...days.values()].reduce((sum, row) => sum + row[column]!, 0n)),
    })),
    descriptiveOnly,
  }, null, 2)}\n`;
}

async function main(args: readonly string[]): Promise<void> {
  if (args.length > 0) throw new TypeError("luck check accepts no overrides; the committed protocol is the only input");
  const contents = await buildLuckCheckResult();
  await writeFile(resolve(PROJECT_ROOT, LUCK_CHECK_RESULT_PATH), contents, "utf8");
  stdout.write(`${(JSON.parse(contents) as { readonly conclusions: readonly string[] }).conclusions.join("\n")}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void main(process.argv.slice(2)).catch((error: unknown) => {
    stderr.write(`paper:luck-check: ${error instanceof Error ? error.message : "unknown error"}\n`);
    process.exitCode = 1;
  });
}
