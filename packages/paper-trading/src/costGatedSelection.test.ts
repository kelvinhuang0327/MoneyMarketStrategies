import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  auditSymbols,
  buildCostGatedSelectionResult,
  buildSegments,
  comparableCloses,
  COST_GATED_PROTOCOL_PATH,
  COST_GATED_PROTOCOL_SHA256,
  estimatePower,
  evaluateSelectionGates,
  gateFrozenCandidates,
  parseCostGatedProtocol,
  rankPassingCandidates,
  replayStates,
  sameExposureHoldPnlMinor,
  selectCostGatedCandidate,
  trendStates,
  type CostGatedProtocol,
  type GateInput,
  type PriceBar,
} from "./costGatedSelection.js";
import { COST_GATED_RESULT_PATH } from "./forwardEvidenceStatusReport.js";
import { parseHistoricalCsv } from "./historicalBaseline.js";
import { paperFillCostsV2, publicTwCostScenarioV2 } from "./paperCostModelV2.js";
import { ZSCORE_RISK_NORMALIZED_SELECTION_ARTIFACT_PATH } from "./zscoreWinRateSelector.js";

type Json = Record<string, unknown>;

const readRepo = (path: string) => readFileSync(resolve(process.cwd(), path));
const rawProtocol = () => JSON.parse(readRepo(COST_GATED_PROTOCOL_PATH).toString("utf8")) as Record<string, Json>;
const protocol = parseCostGatedProtocol(rawProtocol());
const day = (index: number) => new Date(Date.UTC(2020, 0, 1 + index)).toISOString().slice(0, 10);

function parsedFrom(symbol: string, closes: readonly number[], skip: readonly number[] = []) {
  const lines = closes.flatMap((close, index) => (skip.includes(index) ? [] : [`${day(index)},${symbol},${close.toFixed(2)}`]));
  return parseHistoricalCsv(`date,symbol,close\n${lines.join("\n")}\n`, symbol, "synthetic", "twse-daily-ohlcv-close-v1");
}

function bars(closes: readonly number[], skip: readonly number[] = []): readonly PriceBar[] {
  const parsed = parsedFrom("0050", closes, skip);
  return parsed.session.events.map((event, index) => ({ date: parsed.sourceRows[index]!.date, event }));
}

/** Small windows on synthetic prices; every rule that is not a window length stays as registered. */
function smallProtocol(length: number, overrides: Partial<CostGatedProtocol> = {}): CostGatedProtocol {
  return {
    ...protocol,
    startDate: day(0),
    cutoffDate: day(length - 1),
    splits: new Map(),
    shortVolatilityBars: 2,
    longVolatilityBars: 4,
    candidates: [
      { candidateId: "small-a", trendLookbackBars: 3, decisionEveryBars: 2, entryVolatilityFilter: false },
      { candidateId: "small-b", trendLookbackBars: 5, decisionEveryBars: 2, entryVolatilityFilter: true },
    ],
    ...overrides,
  };
}

const LENGTH = 120;
/** Slow waves: a trend filter earns on the way up and avoids most of the way down. */
const waves = (index: number) => 100 * 1.05 ** Math.abs(((index + 4) % 16) - 8);
const falling = (index: number) => 500 * 0.99 ** index;

function runSmall(price: (index: number) => number, skip: Readonly<Record<string, readonly number[]>> = {}, overrides = {}) {
  const closes = Array.from({ length: LENGTH }, (_, index) => price(index));
  return selectCostGatedCandidate(
    new Map(protocol.symbols.map((symbol) => [symbol, parsedFrom(symbol, closes, skip[symbol])])),
    smallProtocol(LENGTH, overrides),
  ) as Record<string, unknown> & {
    readonly candidateDiagnostics: readonly { readonly aggregate: Json; readonly gates: Json; readonly power: Json | null }[];
  };
}

describe("registered protocol", () => {
  it("is the exact file committed before any candidate ran", () => {
    expect(createHash("sha256").update(readRepo(COST_GATED_PROTOCOL_PATH)).digest("hex")).toBe(COST_GATED_PROTOCOL_SHA256);
    expect(protocol).toMatchObject({ cutoffDate: "2026-08-11", slippageBps: 100, targetNotionalMinor: 1_600_000n });
    expect(protocol.candidates).toHaveLength(12);
    expect(protocol.gates).toEqual({
      netPnlMinorGreaterThan: 0n,
      minimumPositiveSymbols: 3,
      minimumCompletedTrades: 20,
      excessOverSameExposureHoldMinorGreaterThan: 0n,
    });
    for (const { candidateId, trendLookbackBars, decisionEveryBars, entryVolatilityFilter } of protocol.candidates) {
      expect(candidateId).toBe(
        `trend-sma-${trendLookbackBars}-every-${decisionEveryBars}-volfilter-${entryVolatilityFilter ? "on" : "off"}`,
      );
    }
  });

  it.each([
    ["more than 24 candidates", (raw: Record<string, unknown>) => {
      raw["candidates"] = Array.from({ length: 25 }, (_, index) => ({
        candidateId: `c${index}`, trendLookbackBars: 60, decisionEveryBars: 10, entryVolatilityFilter: false,
      }));
    }, /1 to 24/],
    ["a duplicate candidate", (raw: Record<string, unknown>) => {
      const candidates = raw["candidates"] as unknown[];
      raw["candidates"] = [candidates[0], candidates[0]];
    }, /distinct/],
    ["a cheaper commission", (raw: Record<string, unknown>) => {
      (raw["costs"] as Json)["commissionRateMillionths"] = 400;
    }, /paperCostModelV2/],
    ["a larger exposure cap", (raw: Record<string, unknown>) => {
      (raw["execution"] as Json)["maximumExposureMinor"] = "9000000";
    }, /CROSS_SYMBOL_RESEARCH_RISK_V1/],
  ])("rejects %s", (_name, change, message) => {
    const raw = rawProtocol();
    change(raw);
    expect(() => parseCostGatedProtocol(raw)).toThrow(message);
  });
});

describe("selection gates", () => {
  const passing: GateInput = {
    netPnlMinor: 1n,
    perSymbolNetPnlMinor: [1n, 1n, 1n, -2n],
    completedTradeCount: 20,
    excessOverHoldMinor: 1n,
  };
  it.each([
    { name: "every condition at its smallest passing value", change: {}, failed: [] },
    { name: "net P&L exactly 0", change: { netPnlMinor: 0n }, failed: ["netPnlPositive"] },
    { name: "net loss", change: { netPnlMinor: -1n }, failed: ["netPnlPositive"] },
    { name: "only 2 symbols positive", change: { perSymbolNetPnlMinor: [9n, 9n, -1n, -1n] }, failed: ["enoughPositiveSymbols"] },
    { name: "a symbol at exactly 0 is not positive", change: { perSymbolNetPnlMinor: [9n, 9n, 0n, 0n] }, failed: ["enoughPositiveSymbols"] },
    { name: "19 trades", change: { completedTradeCount: 19 }, failed: ["enoughCompletedTrades"] },
    { name: "loses to holding", change: { excessOverHoldMinor: -1n }, failed: ["beatsSameExposureHold"] },
    { name: "ties with holding", change: { excessOverHoldMinor: 0n }, failed: ["beatsSameExposureHold"] },
    { name: "holding never compared", change: { excessOverHoldMinor: null }, failed: ["beatsSameExposureHold"] },
    {
      name: "no trades",
      change: { netPnlMinor: 0n, perSymbolNetPnlMinor: [0n, 0n, 0n, 0n], completedTradeCount: 0, excessOverHoldMinor: 0n },
      failed: ["netPnlPositive", "enoughPositiveSymbols", "enoughCompletedTrades", "beatsSameExposureHold"],
    },
    { name: "no usable symbols", change: { perSymbolNetPnlMinor: [] }, failed: ["enoughPositiveSymbols"] },
  ])("$name", ({ change, failed }) => {
    const { passed, ...conditions } = evaluateSelectionGates({ ...passing, ...change }, protocol.gates);
    expect(Object.entries(conditions).filter(([, value]) => !value).map(([key]) => key)).toEqual(failed);
    expect(passed).toBe(failed.length === 0);
  });

  it("passes none of the 24 frozen z-score candidates", () => {
    const frozen = JSON.parse(readRepo(ZSCORE_RISK_NORMALIZED_SELECTION_ARTIFACT_PATH).toString("utf8")) as Json;
    const rows = gateFrozenCandidates(frozen, protocol.gates);
    expect(rows).toHaveLength(24);
    expect(rows.filter(({ gates }) => gates.passed)).toEqual([]);
    // The unrecorded hold comparison is not what stops them: every one already lost money.
    expect(rows.filter(({ gates }) => gates.netPnlPositive)).toEqual([]);
    expect(rows.find(({ candidateId }) => candidateId === "lookback-40-entryz-1-exitz-0-hold-20"))
      .toMatchObject({ netPnlMinor: -85_416n, feesMinor: 111_706n, completedTradeCount: 136 });
  });

  it("ranks by excess, then net P&L, then fewer trades, then id, and ignores failures", () => {
    const row = (candidateId: string, excessMinor: bigint, netPnlMinor: bigint, completedTradeCount: number, passed = true) => ({
      rank: { candidateId, excessMinor, netPnlMinor, completedTradeCount },
      gates: { netPnlPositive: true, enoughPositiveSymbols: true, enoughCompletedTrades: true, beatsSameExposureHold: true, passed },
    });
    expect(rankPassingCandidates([
      row("failed", 99n, 99n, 20, false), row("d", 5n, 5n, 30), row("c", 5n, 5n, 20), row("b", 5n, 5n, 20), row("e", 5n, 9n, 40), row("a", 6n, 1n, 50),
    ]).map(({ rank }) => rank.candidateId)).toEqual(["a", "e", "b", "c", "d"]);
  });
});

describe("symbol audit", () => {
  const rules = {
    startDate: day(0), cutoffDate: day(9), splits: new Map(), maximumDailyMovePercent: 10, maximumMissingTradingDates: 5,
  };
  const flat = Array.from({ length: 10 }, () => 100);
  const jump = (value: number) => flat.map((close, index) => (index >= 5 ? value : close));
  it.each([
    { name: "complete", closes: flat, skip: [], splits: new Map(), missing: 0, reasons: [] },
    { name: "one missing day is recorded, not filled", closes: flat, skip: [4], splits: new Map(), missing: 1, reasons: [] },
    { name: "5 missing days", closes: flat, skip: [2, 3, 4, 5, 6], splits: new Map(), missing: 5, reasons: [] },
    { name: "6 missing days", closes: flat, skip: [2, 3, 4, 5, 6, 7], splits: new Map(), missing: 6, reasons: ["TOO_MANY_MISSING_DATES"] },
    { name: "missing cutoff day", closes: flat, skip: [9], splits: new Map(), missing: 1, reasons: ["INCOMPLETE_DATE_RANGE"] },
    { name: "missing start day", closes: flat, skip: [0], splits: new Map(), missing: 1, reasons: ["INCOMPLETE_DATE_RANGE"] },
    { name: "a limit-down day", closes: jump(90), skip: [], splits: new Map(), missing: 0, reasons: [] },
    { name: "just past the limit", closes: jump(89.99), skip: [], splits: new Map(), missing: 0, reasons: ["UNHANDLED_CORPORATE_ACTION_JUMP"] },
    {
      name: "a documented 4:1 split", closes: jump(25), skip: [],
      splits: new Map([["0050", { effectiveDate: day(5), postToPreShareRatio: 4 }]]), missing: 0, reasons: [],
    },
    {
      name: "a split documented on the wrong day", closes: jump(25), skip: [],
      splits: new Map([["0050", { effectiveDate: day(6), postToPreShareRatio: 4 }]]), missing: 0, reasons: ["UNHANDLED_CORPORATE_ACTION_JUMP"],
    },
  ])("$name", ({ closes, skip, splits, missing, reasons }) => {
    const [audit] = auditSymbols(new Map([["0050", bars(closes, skip)], ["0056", bars(flat)]]), { ...rules, splits });
    expect(audit).toMatchObject({ rowCount: 10 - skip.length, exclusionReasons: reasons });
    expect(audit!.missingDates).toHaveLength(missing);
  });

  it("refuses data after the cutoff", () => {
    expect(() => auditSymbols(new Map([["0050", bars([...flat, 100])]]), rules)).toThrow(/after the cutoff/);
  });
});

describe("signals and replay", () => {
  const candidate = { trendLookbackBars: 3, decisionEveryBars: 2, entryVolatilityFilter: false };
  const volatility = { shortVolatilityBars: 2, longVolatilityBars: 4 };

  it.each([
    { name: "waits for the lookback", closes: [1, 2, 3, 4, 5, 6], start: 0, change: {}, expected: "001111" },
    { name: "decides only every second bar", closes: [1, 2, 3, 1, 4, 1], start: 2, change: {}, expected: "1111" },
    { name: "exits below the average", closes: [1, 2, 3, 3, 1, 9], start: 2, change: {}, expected: "1100" },
    { name: "keeps the position when equal to the average", closes: [1, 2, 3, 2, 2.5, 2.5], start: 2, change: {}, expected: "1111" },
    { name: "stays flat when equal to the average", closes: [2, 2, 2, 2, 2, 2], start: 2, change: {}, expected: "0000" },
    { name: "blocks entry on rising volatility", closes: [100, 101, 102, 103, 104, 90, 120, 130], start: 6, change: { entryVolatilityFilter: true }, expected: "00" },
    { name: "enters on calm volatility", closes: [100, 90, 100, 101, 102, 103, 104, 105], start: 6, change: { entryVolatilityFilter: true }, expected: "11" },
  ])("$name", ({ closes, start, change, expected }) => {
    const states = trendStates(closes, { startIndex: start, endIndex: closes.length }, { ...candidate, ...change }, volatility);
    expect(states.map(Number).join("")).toBe(expected);
  });

  it("never uses a later close", () => {
    const closes = Array.from({ length: 60 }, (_, index) => waves(index));
    const rules = { ...candidate, entryVolatilityFilter: true };
    const full = trendStates(closes, { startIndex: 10, endIndex: 60 }, rules, volatility);
    for (let end = 11; end < 60; end += 1) {
      const changed = closes.map((close, index) => (index < end ? close : 1));
      expect(trendStates(changed, { startIndex: 10, endIndex: 60 }, rules, volatility).slice(0, end - 10)).toEqual(full.slice(0, end - 10));
    }
  });

  it("cuts the fold at a split and keeps indicators continuous across it", () => {
    const split = { effectiveDate: day(9), postToPreShareRatio: 4 };
    const history = bars([...Array.from({ length: 9 }, () => 100), 25, 25, 25]);
    expect(buildSegments(history, split).map(({ foldId, startIndex, endIndex }) => [foldId, startIndex, endIndex]))
      .toEqual([["fold-1", 3, 6], ["fold-2", 6, 9], ["fold-3", 9, 12]]);
    expect(buildSegments(history, { ...split, effectiveDate: day(8) }).map(({ foldId, startIndex, endIndex }) => [foldId, startIndex, endIndex]))
      .toEqual([["fold-1", 3, 6], ["fold-2", 6, 8], ["fold-2", 8, 9], ["fold-3", 9, 12]]);
    expect(new Set(comparableCloses(history, split))).toEqual(new Set([10_000]));
  });

  it("charges paperCostModelV2 and slippage on both sides and ends flat", () => {
    const parsed = parsedFrom("2317", [100, 100, 100, 100, 100, 100]);
    const run = (states: string) => replayStates(parsed.session, parsed.session.events, [...states].map((state) => state === "1"), protocol);
    const model = publicTwCostScenarioV2("stock");
    const fees = paperFillCostsV2("buy", 10_100n, 160, model).totalFeeMinor + paperFillCostsV2("sell", 9_900n, 160, model).totalFeeMinor;
    const natural = run("110000");
    expect(natural).toMatchObject({ feesMinor: fees, slippageMinor: 32_000n, netPnlMinor: -(32_000n + fees), heldBars: 2, exposureMinorDays: 3_200_000n });
    expect(natural.trades).toEqual([{ netPnlMinor: -(32_000n + fees), entryNotionalMinor: 1_616_000n, forced: false }]);
    // Held to the end of the data: the loss counts, the trade does not.
    expect(run("111111").trades).toMatchObject([{ forced: true }]);
    expect(run("111111").netPnlMinor).toBe(natural.netPnlMinor);
    expect(run("000000")).toMatchObject({ netPnlMinor: 0n, feesMinor: 0n, exposureMinorDays: 0n, trades: [] });
  });

  it.each([
    [1_000n, 100n, 50n, 500n], [1_001n, 100n, 50n, 501n], [-1_001n, 100n, 50n, -500n], [1_000n, 100n, 0n, 0n],
  ])("scales a hold P&L of %s from exposure %s to %s without favouring the candidate", (netPnlMinor, exposureMinorDays, own, expected) => {
    expect(sameExposureHoldPnlMinor({ netPnlMinor, exposureMinorDays }, own)).toBe(expected);
  });

  it("estimates how many trading days are needed to tell the mean from zero", () => {
    const trade = (netPnlMinor: bigint, forced = false) => ({ netPnlMinor, entryNotionalMinor: 100n, forced });
    const power = estimatePower([trade(30n), trade(-10n), trade(30n), trade(-10n, true)], 300, 2.801585) as Record<string, Record<string, number>>;
    expect(power["meanNetReturnPerTrade"]).toBeCloseTo(0.1);
    // sd = 0.230940..., n = ceil((2.801585 * 2.30940)^2) = 42, at 3 trades per 300 days
    expect(power["enoughToDistinguish"]).toMatchObject({ completedTrades: 42, estimatedTradingDays: 4_200 });
    expect(power["enoughToDistinguish"]!["detectableNetReturnPerTradeDifference"]).toBeLessThanOrEqual(0.1);
    expect(power["atCurrentForwardThreshold"]).toMatchObject({ completedTrades: 12, estimatedTradingDays: 1_200 });
    expect(estimatePower([trade(-10n), trade(-20n)], 300, 2.8)).toMatchObject({ status: "NOT_DISTINGUISHABLE_FROM_ZERO", enoughToDistinguish: null });
    expect(estimatePower([], 300, 2.8)).toEqual({ status: "NOT_ESTIMABLE" });
  });
});

describe("selection outcome", () => {
  it("selects a profitable candidate and attaches its power estimate", () => {
    const result = runSmall(waves);
    expect(result).toMatchObject({ selectionStatus: "CANDIDATE_SELECTED", includedSymbols: [...protocol.symbols] });
    expect(result["selectedCandidateId"]).toBeTypeOf("string");
    for (const { gates, power } of result.candidateDiagnostics) expect(power !== null).toBe(gates["passed"]);
  });

  it.each([
    { name: "a falling market", price: falling },
    { name: "a flat market with no trades", price: () => 100 },
  ])("ends normally with NO_CANDIDATE in $name", ({ price }) => {
    const result = runSmall(price);
    expect(result).toMatchObject({ selectionStatus: "NO_CANDIDATE", selectedCandidateId: null, passedCandidateCount: 0 });
    expect(result.candidateDiagnostics).toHaveLength(2);
    expect(result.candidateDiagnostics.every(({ power }) => power === null)).toBe(true);
  });

  it("keeps a symbol with one missing day and drops those with too many", () => {
    // Day 68 is a trough, so the two-day move across the gap stays inside the daily limit.
    expect(runSmall(waves, { "2317": [68] })["includedSymbols"]).toEqual([...protocol.symbols]);
    const gap = [60, 61, 62, 63, 64, 65];
    const result = runSmall(waves, { "0050": gap, "2317": gap, "2330": gap }, { maximumDailyMovePercent: 50 });
    // Two symbols left can never satisfy "at least 3 positive"; the condition is not relaxed for them.
    expect(result).toMatchObject({ includedSymbols: ["0056", "2454"], selectionStatus: "NO_CANDIDATE" });
  });

  it("reports NO_CANDIDATE when every symbol is excluded", () => {
    const result = runSmall((index) => (index < 60 ? 100 : 50));
    expect(result).toMatchObject({ includedSymbols: [], candidateDiagnostics: [], selectionStatus: "NO_CANDIDATE" });
  });
});

describe("checked-in result", () => {
  it("is reproduced byte for byte from the registered protocol", async () => {
    const contents = await buildCostGatedSelectionResult();
    expect(contents).toBe(readRepo(COST_GATED_RESULT_PATH).toString("utf8"));
    expect(JSON.parse(contents)).toMatchObject({
      candidateCount: 12,
      frozenCandidateGateCheck: { candidateCount: 24, passedWithFrozenCost: 0, passedWithPaperCostModelV2: 0 },
    });
  }, 600_000);
});
