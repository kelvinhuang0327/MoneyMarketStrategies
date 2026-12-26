import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  COST_GATED_PROTOCOL_PATH,
  parseCostGatedProtocol,
  prepareSymbolInputs,
  selectCostGatedCandidate,
  type CostGatedProtocol,
} from "./costGatedSelection.js";
import { LUCK_CHECK_RESULT_PATH } from "./forwardEvidenceStatusReport.js";
import { LUCK_CHECK_PROTOCOL_SHA256 } from "./forwardStrategyAdmission.js";
import { parseHistoricalCsv } from "./historicalBaseline.js";
import {
  analyseLuck,
  assertReconciled,
  buildLuckCheckResult,
  combineSeries,
  dailyExcess,
  readAcceptedCalibration,
  type SymbolSeries,
} from "./luckCheck.js";
import { isCalibrationAccepted, LUCK_CHECK_CALIBRATION_PATH, runCalibration } from "./luckCheckCalibration.js";
import { loadLuckCheckProtocol, LUCK_CHECK_PROTOCOL_PATH } from "./luckCheckProtocol.js";
import { formatTwdMinor } from "./zscoreWinRateSelector.js";

type Json = Record<string, unknown>;

const readRepo = (path: string) => readFileSync(resolve(process.cwd(), path));
const readRepoJson = (path: string) => JSON.parse(readRepo(path).toString("utf8")) as Json;
const selectionProtocol = parseCostGatedProtocol(readRepoJson(COST_GATED_PROTOCOL_PATH));
const day = (index: number) => new Date(Date.UTC(2020, 0, 1 + index)).toISOString().slice(0, 10);

describe("registered protocol", () => {
  it("is the exact file committed before any result", async () => {
    expect(createHash("sha256").update(readRepo(LUCK_CHECK_PROTOCOL_PATH)).digest("hex")).toBe(LUCK_CHECK_PROTOCOL_SHA256);
    expect(await loadLuckCheckProtocol(process.cwd())).toMatchObject({
      cutoffDate: "2026-08-11", minimumEvaluationDays: 250, alpha: 0.05, resamples: 10_000, seed: 20_261_226,
      calibration: { simulations: 4_000, falsePositiveRate: { minimum: 0.03, maximum: 0.07 } },
    });
  });
});

describe("luck check outcome", () => {
  const rules = { minimumEvaluationDays: 250, alpha: 0.05, resamples: 1_999, seed: 5 };
  const ids = Array.from({ length: 12 }, (_, index) => `c${index}`);
  /** Two symbols; `value` is the whole-panel daily excess in minor units, split 3:1 between them. */
  const series = (length: number, value: (index: number, candidate: number) => number, missing: readonly number[] = []): SymbolSeries[] => {
    const rows = (share: bigint, skip: readonly number[]) => {
      const days = new Map<string, bigint[]>();
      let carried = ids.map(() => 0n);
      for (let index = 0; index < length; index += 1) {
        const moves = ids.map((_, candidate) => carried[candidate]! + BigInt(value(index, candidate)) * share);
        if (skip.includes(index)) {
          carried = moves;
        } else {
          days.set(day(index), moves);
          carried = ids.map(() => 0n);
        }
      }
      return days;
    };
    return [{ symbol: "A", days: rows(3n, []) }, { symbol: "B", days: rows(1n, missing) }];
  };
  const total = (length: number, value: (index: number) => number, share: number) => (
    formatTwdMinor(BigInt(share * Array.from({ length }, (_, index) => value(index)).reduce((sum, amount) => sum + amount, 0)))
  );
  const wobble = (index: number) => ((index * 7_919) % 201) - 100;
  const analyse = (rows: readonly SymbolSeries[]) => analyseLuck(rows, ids, "c3", rules);

  it.each([
    { name: "all 0", rows: series(300, () => 0), status: "NOT_DISTINGUISHABLE_FROM_LUCK", days: 300, excess: "0.00", pValue: 1, required: null },
    { name: "one day only", rows: series(1, () => 1_000), status: "NOT_EVALUABLE", days: 1, excess: "40.00", pValue: null, required: null },
    { name: "one day short of the minimum", rows: series(249, () => 1_000), status: "NOT_EVALUABLE", days: 249, excess: "9960.00", pValue: null, required: null },
    { name: "a loss", rows: series(300, (index) => wobble(index) - 50), status: "NOT_DISTINGUISHABLE_FROM_LUCK", days: 300, excess: total(300, (index) => wobble(index) - 50, 4), required: null },
    { name: "one extreme day", rows: series(300, (index) => (index === 9 ? 900_000 : 0)), status: "NOT_DISTINGUISHABLE_FROM_LUCK", days: 300, excess: "36000.00" },
    { name: "a steady advantage", rows: series(300, (index) => wobble(index) + 60), status: "PASSED", days: 300, excess: total(300, (index) => wobble(index) + 60, 4) },
  ])("$name", ({ rows, status, days, excess, pValue, required }) => {
    const result = analyse(rows);
    expect(result.test).toMatchObject({ status, evaluationDays: days, excess });
    if (pValue !== undefined) expect(result.test.pValue).toBe(pValue);
    if (required !== undefined) expect(result.requiredDays.thisCandidateOnly).toBe(required);
    expect(result.conclusions).toHaveLength(3);
    expect(result.conclusions[2]).toBe(status === "PASSED" ? "建議：可以排進前瞻觀察。" : "建議：不進前瞻觀察。");
  });

  it("keeps a missing day's move on the symbol's next day and fills nothing in", () => {
    const value = (index: number) => wobble(index) + 60;
    const [complete, gapped] = [combineSeries(series(300, value), 12), combineSeries(series(300, value, [40, 41]), 12)];
    expect(gapped.dates).toEqual(complete.dates);
    const at = (panel: typeof gapped, index: number) => panel.values[index * 12 + 3]!;
    expect(at(gapped, 40)).toBe(3 * value(40));
    expect(at(gapped, 42)).toBe(3 * value(42) + value(40) + value(41) + value(42));
    expect(analyse(series(300, value, [40, 41])).test.excess).toBe(analyse(series(300, value)).test.excess);
  });

  it("treats 12 identical candidates as one", () => {
    const value = (index: number) => wobble(index) + 5;
    const rows = series(300, value);
    const alone = rows.map(({ symbol, days }) => ({ symbol, days: new Map([...days].map(([date, row]) => [date, [row[3]!]] as const)) }));
    const { test: many, luckOfTheBest } = analyse(rows);
    const single = analyseLuck(alone, ["c3"], "c3", rules);
    expect(many).toEqual(single.test);
    expect(luckOfTheBest).toEqual(single.luckOfTheBest);
  });

  it("is identical when repeated and shows the result without each symbol", () => {
    const rows = series(300, (index, candidate) => wobble(index + candidate) + 8);
    const result = analyse(rows);
    expect(JSON.stringify(analyse(rows))).toBe(JSON.stringify(result));
    expect(result.descriptiveOnly.leaveOneSymbolOut).toMatchObject([
      { withoutSymbol: "A", excess: total(300, (index) => wobble(index + 3) + 8, 1) },
      { withoutSymbol: "B", excess: total(300, (index) => wobble(index + 3) + 8, 3) },
    ]);
    expect(result.descriptiveOnly.blockLengthSensitivity.map((row) => row.expectedBlockLength)).toEqual([4, 14]);
  });

  it("rejects a candidate that was not checked", () => {
    expect(() => analyseLuck(series(300, () => 0), ids, "other", rules)).toThrow(/not one of the checked candidates/);
  });
});

describe("daily excess", () => {
  const LENGTH = 120;
  const closes = (phase: number) => Array.from({ length: LENGTH }, (_, index) => 100 * 1.05 ** Math.abs(((index + phase) % 16) - 8));
  const protocol: CostGatedProtocol = {
    ...selectionProtocol,
    startDate: day(0),
    cutoffDate: day(LENGTH - 1),
    splits: new Map(),
    shortVolatilityBars: 2,
    longVolatilityBars: 4,
    candidates: [
      { candidateId: "small-a", trendLookbackBars: 3, decisionEveryBars: 2, entryVolatilityFilter: false },
      { candidateId: "small-b", trendLookbackBars: 5, decisionEveryBars: 2, entryVolatilityFilter: true },
    ],
  };
  const parsed = new Map(protocol.symbols.map((symbol, index) => {
    const lines = closes(4 + index).flatMap((close, at) => (
      // Day 66 is a trough, so the two-day move across the gap stays inside the daily limit.
      symbol === "2317" && at === 66 ? [] : [`${day(at)},${symbol},${close.toFixed(2)}`]
    ));
    return [symbol, parseHistoricalCsv(`date,symbol,close\n${lines.join("\n")}\n`, symbol, "synthetic", "twse-daily-ohlcv-close-v1")] as const;
  }));
  const selection = selectCostGatedCandidate(parsed, protocol);
  const series = prepareSymbolInputs(parsed, protocol).inputs.map((input) => dailyExcess(input, protocol.candidates, protocol));

  it("adds up to the published excess of every candidate and symbol, with a day missing", () => {
    // 119 rows leave floor(119 / 4) = 29 for warmup.
    expect(series.map(({ symbol, days }) => [symbol, days.size])).toEqual(protocol.symbols.map((symbol) => [symbol, 90]));
    expect(series[2]!.days.has(day(66))).toBe(false);
    expect(() => assertReconciled(series, protocol.candidates, selection)).not.toThrow();
    expect(series.some(({ days }) => [...days.values()].some(([excess]) => excess !== 0n))).toBe(true);
  });

  it.each([
    ["one cent moved to another symbol", (rows: SymbolSeries[]) => {
      const [first, second] = [rows[0]!, rows[1]!].map(({ symbol, days }) => ({ symbol, days: new Map(days) }));
      const [a, b] = [[...first!.days][0]!, [...second!.days][0]!];
      first!.days.set(a[0], a[1].map((value) => value + 1n));
      second!.days.set(b[0], b[1].map((value) => value - 1n));
      return [first!, second!, ...rows.slice(2)];
    }],
    ["a symbol dropped", (rows: SymbolSeries[]) => rows.slice(1)],
  ])("stops on %s", (_name, change) => {
    expect(() => assertReconciled(change([...series]), protocol.candidates, selection)).toThrow(/does not add up/);
  });
});

describe("calibration", () => {
  let root = "";
  afterEach(async () => { if (root !== "") await rm(root, { recursive: true, force: true }); });

  it("reproduces the first simulations of the checked-in run", async () => {
    const protocol = await loadLuckCheckProtocol(process.cwd());
    const { simulations, ...recorded } = readRepoJson(LUCK_CHECK_CALIBRATION_PATH)["reproducibilityPrefix"] as Json;
    expect(simulations).toBe(protocol.calibration.prefix);
    expect(runCalibration(protocol, selectionProtocol, protocol.calibration.prefix).prefix).toEqual(recorded);
  }, 60_000);

  it("records a full run inside the registered range", async () => {
    const { calibration } = await loadLuckCheckProtocol(process.cwd());
    const recorded = readRepoJson(LUCK_CHECK_CALIBRATION_PATH) as { simulations: number; accepted: boolean; noEdge: Record<string, number>; knownEdge: { detections: number }[] };
    expect(recorded.simulations).toBe(calibration.simulations);
    expect(recorded.accepted).toBe(isCalibrationAccepted({
      falsePositives: recorded.noEdge["falsePositives"]!, detections: recorded.knownEdge.map(({ detections }) => detections),
    }, calibration));
    expect(recorded.accepted).toBe(true);
  });

  it.each([
    { name: "at the lower limit", falsePositives: 120, detected: 4_000, accepted: true },
    { name: "just below it", falsePositives: 119, detected: 4_000, accepted: false },
    { name: "at the upper limit", falsePositives: 280, detected: 4_000, accepted: true },
    { name: "just above it", falsePositives: 281, detected: 4_000, accepted: false },
    { name: "too blind to a large advantage", falsePositives: 200, detected: 3_199, accepted: false },
  ])("accepts or not: $name", async ({ falsePositives, detected, accepted }) => {
    const { calibration } = await loadLuckCheckProtocol(process.cwd());
    expect(isCalibrationAccepted({ falsePositives, detections: [0, 0, 0, detected] }, calibration)).toBe(accepted);
  });

  it.each([
    ["not accepted", { accepted: false }],
    ["made under another protocol", { protocolSha256: "0".repeat(64) }],
  ])("refuses to compute the real result when the calibration is %s", async (_name, change) => {
    root = await mkdtemp(join(tmpdir(), "mms-luck-check-"));
    const target = resolve(root, LUCK_CHECK_CALIBRATION_PATH);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, JSON.stringify({ ...readRepoJson(LUCK_CHECK_CALIBRATION_PATH), ...change }));
    await expect(readAcceptedCalibration(root)).rejects.toThrow(/校正不合格/);
  });
});

describe("checked-in result", () => {
  it("is reproduced byte for byte, twice, and adds up to the selection result", async () => {
    const contents = await buildLuckCheckResult(process.cwd());
    expect(contents).toBe(readRepo(LUCK_CHECK_RESULT_PATH).toString("utf8"));
    expect(await buildLuckCheckResult(process.cwd())).toBe(contents);
    // The amounts published in cost-gated-selection-v1.json; the builder checks all 12 candidates the same way.
    expect(JSON.parse(contents)).toMatchObject({
      candidateId: "trend-sma-60-every-20-volfilter-on",
      historicalDataEnd: "2026-08-11",
      test: { excess: "908.04", endDate: "2026-08-11" },
      excessBySymbol: [
        { symbol: "0050", excess: "-2249.18" }, { symbol: "0056", excess: "-483.72" },
        { symbol: "2317", excess: "4134.74" }, { symbol: "2330", excess: "-493.80" },
      ],
    });
  }, 120_000);
});
