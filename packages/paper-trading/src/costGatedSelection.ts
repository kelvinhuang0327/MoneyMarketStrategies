import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { stderr, stdout } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CROSS_SYMBOL_RESEARCH_RISK_V1 } from "./crossSymbolResearchRisk.js";
import { createFrozenMeanReversionStrategy, loadFrozenCrossSymbolChallenger } from "./crossSymbolWinRateValidationV1.js";
import { asRecord, parseJsonRecord } from "./forwardEvidenceAccumulator.js";
import { COST_GATED_RESULT_PATH } from "./forwardEvidenceStatusReport.js";
import { parseHistoricalCsv, type ParsedHistoricalCsv } from "./historicalBaseline.js";
import { publicTwCostScenarioV2 } from "./paperCostModelV2.js";
import { runPaperSession, type PaperSessionEquityPoint } from "./sessionRunner.js";
import type { MarketEvent, PaperStrategy, SimulationEvent, SyntheticTradingTerms } from "./types.js";
import {
  buildZScoreCandidateGrid,
  buildZScoreRollingOriginFolds,
  evaluateZScoreCandidate,
  formatTwdMinor,
  ZSCORE_RISK_NORMALIZED_SELECTION_ARTIFACT_PATH,
} from "./zscoreWinRateSelector.js";
import { RollingZScoreMeanReversionV1Strategy } from "./zscoreStrategy.js";

export const COST_GATED_PROTOCOL_PATH = "packages/paper-trading/cost-gated-selection-protocol-v1.json" as const;
/** Pins the protocol committed before any candidate ran. Changing the rules requires a v2 protocol. */
export const COST_GATED_PROTOCOL_SHA256 = "8e31e550923f566367244105ed97e2d686cedc8de3e82d39217aaf3f4477511d" as const;
export const MAX_CANDIDATES = 24;

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const LEGACY_STRATEGY_PATH = "packages/paper-trading/win-rate-strategy-family-v1.json";
const SOURCE_PROFILE = "twse-daily-ohlcv-close-v1" as const;
/** The existing forward gate; shown for comparison only and never changed here. */
const CURRENT_FORWARD_TRADE_THRESHOLD = 12;

type JsonRecord = Record<string, unknown>;

export interface TrendCandidate {
  readonly candidateId: string;
  readonly trendLookbackBars: number;
  readonly decisionEveryBars: number;
  readonly entryVolatilityFilter: boolean;
}

export interface Split {
  readonly effectiveDate: string;
  readonly postToPreShareRatio: number;
}

export interface SelectionGates {
  readonly netPnlMinorGreaterThan: bigint;
  readonly minimumPositiveSymbols: number;
  readonly minimumCompletedTrades: number;
  readonly excessOverSameExposureHoldMinorGreaterThan: bigint;
}

export interface CostGatedProtocol {
  readonly inputPath: string;
  readonly inputSha256: string;
  readonly symbols: readonly string[];
  readonly startDate: string;
  readonly cutoffDate: string;
  readonly splits: ReadonlyMap<string, Split>;
  readonly maximumDailyMovePercent: number;
  readonly maximumMissingTradingDates: number;
  readonly targetNotionalMinor: bigint;
  readonly maximumPositionQuantity: number;
  readonly slippageBps: number;
  readonly instrumentTypes: ReadonlyMap<string, "stock" | "equity-etf">;
  readonly shortVolatilityBars: number;
  readonly longVolatilityBars: number;
  readonly candidates: readonly TrendCandidate[];
  readonly gates: SelectionGates;
  readonly powerZSum: number;
}

export interface PriceBar {
  readonly date: string;
  readonly event: MarketEvent;
}

export interface GateInput {
  readonly netPnlMinor: bigint;
  readonly perSymbolNetPnlMinor: readonly bigint[];
  readonly completedTradeCount: number;
  /** null means the comparison was not made; it never passes. */
  readonly excessOverHoldMinor: bigint | null;
}

export interface GateOutcome {
  readonly netPnlPositive: boolean;
  readonly enoughPositiveSymbols: boolean;
  readonly enoughCompletedTrades: boolean;
  readonly beatsSameExposureHold: boolean;
  readonly passed: boolean;
}

function integer(value: unknown, label: string, minimum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw new TypeError(`${label} must be an integer of at least ${minimum}`);
  }
  return value;
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || value === "") throw new TypeError(`${label} must be a non-empty string`);
  return value;
}

function minor(value: unknown, label: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "string" && /^-?(?:0|[1-9]\d*)$/.test(value)) return BigInt(value);
  throw new TypeError(`${label} must be an exact integer in minor units`);
}

function list(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
  return value;
}

export function parseCostGatedProtocol(raw: JsonRecord): CostGatedProtocol {
  if (raw["schemaVersion"] !== 1 || raw["protocolId"] !== "cost-gated-selection-protocol-v1") {
    throw new TypeError("unsupported cost-gated selection protocol");
  }
  const data = asRecord(raw["data"], "protocol.data");
  const execution = asRecord(raw["execution"], "protocol.execution");
  const costs = asRecord(raw["costs"], "protocol.costs");
  const family = asRecord(raw["strategyFamily"], "protocol.strategyFamily");
  const gates = asRecord(raw["gates"], "protocol.gates");
  const symbols = list(data["symbols"], "protocol.data.symbols").map((symbol) => text(symbol, "protocol symbol"));
  const instrumentTypes = new Map(Object.entries(asRecord(costs["instrumentTypes"], "protocol.costs.instrumentTypes"))
    .map(([symbol, type]) => {
      if (type !== "stock" && type !== "equity-etf") throw new TypeError(`unsupported instrument type for ${symbol}`);
      const scenario = publicTwCostScenarioV2(type);
      if (
        costs["model"] !== scenario.version
        || costs["commissionRateMillionths"] !== scenario.commissionRateMillionths
        || costs["minimumCommissionMinor"] !== scenario.minimumCommissionMinor.toString()
        || costs["stockSellTaxRateMillionths"] !== scenario.stockSellTaxRateMillionths
        || costs["equityEtfSellTaxRateMillionths"] !== scenario.equityEtfSellTaxRateMillionths
      ) {
        throw new TypeError("protocol costs do not match paperCostModelV2");
      }
      return [symbol, type] as const;
    }));
  if (symbols.some((symbol) => !instrumentTypes.has(symbol))) throw new TypeError("every protocol symbol needs an instrument type");
  if (
    execution["initialCapitalMinor"] !== CROSS_SYMBOL_RESEARCH_RISK_V1.initialCapitalMinor.toString()
    || execution["maximumExposureMinor"] !== CROSS_SYMBOL_RESEARCH_RISK_V1.maxExposureMinor.toString()
  ) {
    throw new TypeError("protocol capital limits do not match CROSS_SYMBOL_RESEARCH_RISK_V1");
  }
  const candidates = list(raw["candidates"], "protocol.candidates").map((value): TrendCandidate => {
    const row = asRecord(value, "protocol candidate");
    if (typeof row["entryVolatilityFilter"] !== "boolean") throw new TypeError("entryVolatilityFilter must be a boolean");
    return Object.freeze({
      candidateId: text(row["candidateId"], "candidateId"),
      trendLookbackBars: integer(row["trendLookbackBars"], "trendLookbackBars", 2),
      decisionEveryBars: integer(row["decisionEveryBars"], "decisionEveryBars", 1),
      entryVolatilityFilter: row["entryVolatilityFilter"],
    });
  });
  if (
    candidates.length === 0
    || candidates.length > MAX_CANDIDATES
    || new Set(candidates.map(({ candidateId }) => candidateId)).size !== candidates.length
  ) {
    throw new TypeError(`protocol must list 1 to ${MAX_CANDIDATES} distinct candidates`);
  }
  const zSum = asRecord(raw["power"], "protocol.power")["zSum"];
  if (typeof zSum !== "number" || !(zSum > 0)) throw new TypeError("protocol.power.zSum must be positive");
  return Object.freeze({
    inputPath: text(data["inputPath"], "protocol.data.inputPath"),
    inputSha256: text(data["sha256"], "protocol.data.sha256"),
    symbols: Object.freeze(symbols),
    startDate: text(data["startDate"], "protocol.data.startDate"),
    cutoffDate: text(data["cutoffDate"], "protocol.data.cutoffDate"),
    splits: new Map(list(data["corporateActions"], "protocol.data.corporateActions").map((value) => {
      const action = asRecord(value, "protocol corporate action");
      if (action["type"] !== "SPLIT") throw new TypeError("only splits have an existing treatment");
      return [text(action["symbol"], "corporate action symbol"), Object.freeze({
        effectiveDate: text(action["effectiveDate"], "split effectiveDate"),
        postToPreShareRatio: integer(action["postToPreShareRatio"], "split ratio", 2),
      })] as const;
    })),
    maximumDailyMovePercent: integer(
      asRecord(data["unhandledJumpPolicy"], "unhandledJumpPolicy")["maximumDailyMovePercent"], "maximumDailyMovePercent", 1,
    ),
    maximumMissingTradingDates: integer(
      asRecord(data["missingDatePolicy"], "missingDatePolicy")["maximumMissingTradingDates"], "maximumMissingTradingDates", 0,
    ),
    targetNotionalMinor: minor(execution["targetNotionalMinor"], "targetNotionalMinor"),
    maximumPositionQuantity: integer(execution["maximumPositionQuantity"], "maximumPositionQuantity", 1),
    slippageBps: integer(costs["slippageBps"], "slippageBps", 0),
    instrumentTypes,
    shortVolatilityBars: integer(family["shortVolatilityBars"], "shortVolatilityBars", 2),
    longVolatilityBars: integer(family["longVolatilityBars"], "longVolatilityBars", 2),
    candidates: Object.freeze(candidates),
    gates: Object.freeze({
      netPnlMinorGreaterThan: minor(gates["netPnlMinorGreaterThan"], "netPnlMinorGreaterThan"),
      minimumPositiveSymbols: integer(gates["minimumPositiveSymbols"], "minimumPositiveSymbols", 1),
      minimumCompletedTrades: integer(gates["minimumCompletedTrades"], "minimumCompletedTrades", 1),
      excessOverSameExposureHoldMinorGreaterThan: minor(
        gates["excessOverSameExposureHoldMinorGreaterThan"], "excessOverSameExposureHoldMinorGreaterThan",
      ),
    }),
    powerZSum: zSum,
  });
}

/** Every gate must hold. There is deliberately no option to relax or skip one. */
export function evaluateSelectionGates(input: GateInput, gates: SelectionGates): GateOutcome {
  const netPnlPositive = input.netPnlMinor > gates.netPnlMinorGreaterThan;
  const enoughPositiveSymbols = input.perSymbolNetPnlMinor.filter((value) => value > 0n).length >= gates.minimumPositiveSymbols;
  const enoughCompletedTrades = input.completedTradeCount >= gates.minimumCompletedTrades;
  const beatsSameExposureHold = input.excessOverHoldMinor !== null
    && input.excessOverHoldMinor > gates.excessOverSameExposureHoldMinorGreaterThan;
  return Object.freeze({
    netPnlPositive,
    enoughPositiveSymbols,
    enoughCompletedTrades,
    beatsSameExposureHold,
    passed: netPnlPositive && enoughPositiveSymbols && enoughCompletedTrades && beatsSameExposureHold,
  });
}

function toBars(parsed: ParsedHistoricalCsv): readonly PriceBar[] {
  return parsed.session.events.map((event, index) => Object.freeze({ date: parsed.sourceRows[index]!.date, event }));
}

export interface SymbolAudit {
  readonly symbol: string;
  readonly rowCount: number;
  readonly missingDates: readonly string[];
  readonly unhandledJumps: readonly { readonly date: string; readonly previousCloseMinor: string; readonly closeMinor: string }[];
  readonly exclusionReasons: readonly string[];
}

/** Lists price jumps no documented corporate action explains, and missing dates against the union calendar. */
export function auditSymbols(
  barsBySymbol: ReadonlyMap<string, readonly PriceBar[]>,
  protocol: Pick<CostGatedProtocol, "startDate" | "cutoffDate" | "splits" | "maximumDailyMovePercent" | "maximumMissingTradingDates">,
): readonly SymbolAudit[] {
  const calendar = [...new Set([...barsBySymbol.values()].flatMap((bars) => bars.map(({ date }) => date)))].sort();
  if (calendar.length > 0 && calendar.at(-1)! > protocol.cutoffDate) {
    throw new TypeError(`selection data contains ${calendar.at(-1)!}, after the cutoff ${protocol.cutoffDate}`);
  }
  return Object.freeze([...barsBySymbol].map(([symbol, bars]) => {
    const dates = new Set(bars.map(({ date }) => date));
    const missingDates = calendar.filter((date) => !dates.has(date));
    const split = protocol.splits.get(symbol);
    const unhandledJumps = bars.slice(1).flatMap((bar, offset) => {
      const previous = bars[offset]!;
      const crossesSplit = split !== undefined && previous.date < split.effectiveDate && bar.date >= split.effectiveDate;
      const close = bar.event.priceMinor * (crossesSplit ? BigInt(split.postToPreShareRatio) : 1n);
      const base = previous.event.priceMinor;
      const move = close > base ? close - base : base - close;
      return move * 100n > base * BigInt(protocol.maximumDailyMovePercent)
        ? [Object.freeze({ date: bar.date, previousCloseMinor: base.toString(), closeMinor: close.toString() })]
        : [];
    });
    const exclusionReasons = [
      ...(unhandledJumps.length > 0 ? ["UNHANDLED_CORPORATE_ACTION_JUMP"] : []),
      ...(missingDates.length > protocol.maximumMissingTradingDates ? ["TOO_MANY_MISSING_DATES"] : []),
      ...(!dates.has(protocol.startDate) || !dates.has(protocol.cutoffDate) ? ["INCOMPLETE_DATE_RANGE"] : []),
    ];
    return Object.freeze({
      symbol,
      rowCount: bars.length,
      missingDates: Object.freeze(missingDates),
      unhandledJumps: Object.freeze(unhandledJumps),
      exclusionReasons: Object.freeze(exclusionReasons),
    });
  }));
}

export interface Segment {
  readonly foldId: string;
  readonly startIndex: number;
  readonly endIndex: number;
}

/** The three rolling-origin validation slices, cut at a split so that no position spans it. */
export function buildSegments(bars: readonly PriceBar[], split: Split | undefined): readonly Segment[] {
  const splitIndex = split === undefined ? -1 : bars.findIndex(({ date }) => date >= split.effectiveDate);
  return Object.freeze(buildZScoreRollingOriginFolds(bars.length).flatMap(({ id, validationStartIndex, validationEndIndex }) => (
    splitIndex > validationStartIndex && splitIndex < validationEndIndex
      ? [
        { foldId: id, startIndex: validationStartIndex, endIndex: splitIndex },
        { foldId: id, startIndex: splitIndex, endIndex: validationEndIndex },
      ]
      : [{ foldId: id, startIndex: validationStartIndex, endIndex: validationEndIndex }]
  )).map((segment) => Object.freeze(segment)));
}

/** Closes in pre-split units, so indicators are continuous. Orders still use raw prices. */
export function comparableCloses(bars: readonly PriceBar[], split: Split | undefined): readonly number[] {
  return bars.map(({ date, event }) => (
    Number(event.priceMinor) * (split !== undefined && date >= split.effectiveDate ? split.postToPreShareRatio : 1)
  ));
}

function returnVariance(closes: readonly number[], index: number, length: number): number | null {
  if (index < length) return null;
  const returns = Array.from({ length }, (_, offset) => {
    const at = index - length + 1 + offset;
    return closes[at]! / closes[at - 1]! - 1;
  });
  const mean = returns.reduce((sum, value) => sum + value, 0) / length;
  return returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / length;
}

/** Desired long/flat state for each bar of a segment, decided from closes up to and including that bar. */
export function trendStates(
  closes: readonly number[],
  segment: Pick<Segment, "startIndex" | "endIndex">,
  candidate: Omit<TrendCandidate, "candidateId">,
  volatility: { readonly shortVolatilityBars: number; readonly longVolatilityBars: number },
): readonly boolean[] {
  const states: boolean[] = [];
  let long = false;
  for (let index = segment.startIndex; index < segment.endIndex; index += 1) {
    if ((index - segment.startIndex) % candidate.decisionEveryBars === 0) {
      const lookback = candidate.trendLookbackBars;
      if (index + 1 < lookback) {
        long = false;
      } else {
        let sum = 0;
        for (let at = index - lookback + 1; at <= index; at += 1) sum += closes[at]!;
        const scaledClose = closes[index]! * lookback;
        if (scaledClose < sum) {
          long = false;
        } else if (!long && scaledClose > sum) {
          const short = returnVariance(closes, index, volatility.shortVolatilityBars);
          const base = returnVariance(closes, index, volatility.longVolatilityBars);
          long = !candidate.entryVolatilityFilter || (short !== null && base !== null && short <= base);
        }
      }
    }
    states.push(long);
  }
  return Object.freeze(states);
}

export interface ReplayTrade {
  readonly netPnlMinor: bigint;
  readonly entryNotionalMinor: bigint;
  /** Closed by the end of the data segment rather than by the strategy. */
  readonly forced: boolean;
}

export interface Replay {
  readonly netPnlMinor: bigint;
  readonly feesMinor: bigint;
  readonly slippageMinor: bigint;
  /** Sum of daily closing market value: the exposure the capital actually carried. */
  readonly exposureMinorDays: bigint;
  readonly heldBars: number;
  /** Shares held after each bar's fills, one value per bar. */
  readonly positionQuantities: readonly number[];
  readonly riskRejections: number;
  readonly trades: readonly ReplayTrade[];
}

export interface SegmentReplay extends Replay {
  /** Marked-to-market P&L since the segment started, one value per bar; the last one is netPnlMinor. */
  readonly cumulativePnlMinor: readonly bigint[];
}

/** Summarises a finished paper session. The account must be flat unless openPositionAllowed. */
function summarizeReplay(result: JsonRecord, events: readonly MarketEvent[], openPositionAllowed: boolean): Replay {
  const journal = result["journal"] as readonly SimulationEvent[];
  const account = asRecord(result["accountSummary"], "accountSummary");
  if (!openPositionAllowed && account["positionQuantity"] !== 0) throw new Error("segment did not end flat");
  const statistics = asRecord(result["tradingStatistics"], "tradingStatistics");
  const priceByEvent = new Map(events.map((event) => [event.eventId, event.priceMinor]));
  const fillsByEvent = new Map<string, number>();
  const entryNotionals = new Map<string, bigint>();
  let slippageMinor = 0n;
  let riskRejections = 0;
  for (const entry of journal) {
    if (entry.kind === "decision" && entry.status === "risk-rejected") riskRejections += 1;
    if (entry.kind !== "fill" || entry.sourceMarketEventId === undefined) continue;
    const signed = entry.side === "buy" ? entry.quantity : -entry.quantity;
    const reference = priceByEvent.get(entry.sourceMarketEventId)!;
    slippageMinor += (entry.executionPriceMinor - reference) * BigInt(signed);
    fillsByEvent.set(entry.sourceMarketEventId, (fillsByEvent.get(entry.sourceMarketEventId) ?? 0) + signed);
    entryNotionals.set(entry.fillId, entry.executionPriceMinor * BigInt(entry.quantity));
  }
  let quantity = 0;
  let exposureMinorDays = 0n;
  let heldBars = 0;
  const positionQuantities: number[] = [];
  for (const event of events) {
    quantity += fillsByEvent.get(event.eventId) ?? 0;
    positionQuantities.push(quantity);
    exposureMinorDays += event.priceMinor * BigInt(quantity);
    if (quantity > 0) heldBars += 1;
  }
  const lastTimestamp = events.at(-1)!.timestamp;
  const trades = list(statistics["completedTrades"], "completedTrades").map((value): ReplayTrade => {
    const trade = asRecord(value, "completed trade");
    return Object.freeze({
      netPnlMinor: minor(trade["netPnlMinor"], "netPnlMinor"),
      entryNotionalMinor: list(trade["entryFillIds"], "entryFillIds")
        .reduce((sum: bigint, id) => sum + entryNotionals.get(id as string)!, 0n),
      forced: !openPositionAllowed && trade["closedAtTimestamp"] === lastTimestamp,
    });
  });
  return Object.freeze({
    netPnlMinor: trades.reduce((sum, trade) => sum + trade.netPnlMinor, 0n),
    feesMinor: minor(account["feesPaidMinor"], "feesPaidMinor"),
    slippageMinor,
    exposureMinorDays,
    heldBars,
    positionQuantities: Object.freeze(positionQuantities),
    riskRejections,
    trades: Object.freeze(trades),
  });
}

function costTerms(symbol: string, protocol: Pick<CostGatedProtocol, "instrumentTypes" | "slippageBps">): SyntheticTradingTerms {
  return Object.freeze({
    label: "SYNTHETIC_ONLY",
    feeBps: 0,
    slippageBps: protocol.slippageBps,
    costModel: publicTwCostScenarioV2(protocol.instrumentTypes.get(symbol)!),
  });
}

/** Follows the given per-bar states with next-bar fills, and is always flat after the segment's last bar. */
export function replayStates(
  session: ParsedHistoricalCsv["session"],
  events: readonly MarketEvent[],
  states: readonly boolean[],
  protocol: Pick<CostGatedProtocol, "instrumentTypes" | "slippageBps" | "targetNotionalMinor" | "maximumPositionQuantity" | "inputSha256">,
): SegmentReplay {
  if (events.length < 3 || states.length !== events.length) throw new TypeError("segment needs one state per bar and at least three bars");
  const stateByTimestamp = new Map(events.map((event, index) => [event.timestamp, index < events.length - 2 && states[index]!]));
  const strategy: PaperStrategy = {
    strategyVersion: "cost-gated-long-cash-v1",
    decide: ({ current, positionQuantity }) => {
      if (stateByTimestamp.get(current.timestamp) !== true) return 0;
      return positionQuantity > 0 ? positionQuantity : Number(protocol.targetNotionalMinor / current.priceMinor);
    },
  };
  const result = runPaperSession({
    ...session,
    simulation: {
      ...session.simulation,
      risk: { ...session.simulation.risk, maxPositionQuantity: protocol.maximumPositionQuantity },
      terms: costTerms(session.asset.symbol, protocol),
    },
    events,
  }, protocol.inputSha256, undefined, strategy, CROSS_SYMBOL_RESEARCH_RISK_V1, { captureEquityCurve: true });
  const replay = summarizeReplay(result, events, false);
  const cumulativePnlMinor = (result["equityCurve"] as readonly PaperSessionEquityPoint[])
    .map(({ equityMinor }) => equityMinor - CROSS_SYMBOL_RESEARCH_RISK_V1.initialCapitalMinor);
  if (cumulativePnlMinor.length !== events.length || cumulativePnlMinor.at(-1) !== replay.netPnlMinor) {
    throw new Error("daily P&L does not reconcile with the segment's net P&L");
  }
  return Object.freeze({ ...replay, cumulativePnlMinor: Object.freeze(cumulativePnlMinor) });
}

/** Hold P&L scaled to the candidate's exposure, rounded up so that rounding never helps the candidate. */
export function sameExposureHoldPnlMinor(
  hold: Pick<Replay, "netPnlMinor" | "exposureMinorDays">,
  candidateExposureMinorDays: bigint,
): bigint {
  if (candidateExposureMinorDays === 0n) return 0n;
  if (hold.exposureMinorDays <= 0n) throw new RangeError("hold comparison has no exposure");
  const numerator = hold.netPnlMinor * candidateExposureMinorDays;
  const quotient = numerator / hold.exposureMinorDays;
  return numerator > 0n && numerator % hold.exposureMinorDays !== 0n ? quotient + 1n : quotient;
}

/** Trades needed to tell the historical mean net return per trade from zero. */
export function estimatePower(
  trades: readonly ReplayTrade[],
  evaluatedTradingDays: number,
  zSum: number,
): JsonRecord {
  const returns = trades.map(({ netPnlMinor, entryNotionalMinor }) => Number(netPnlMinor) / Number(entryNotionalMinor));
  const completed = trades.filter(({ forced }) => !forced).length;
  if (returns.length < 2 || completed === 0) return Object.freeze({ status: "NOT_ESTIMABLE" });
  const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const deviation = Math.sqrt(returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (returns.length - 1));
  const tradesPerTradingDay = completed / evaluatedTradingDays;
  const at = (count: number) => Object.freeze({
    completedTrades: count,
    estimatedTradingDays: Math.ceil(count / tradesPerTradingDay),
    detectableNetReturnPerTradeDifference: (zSum * deviation) / Math.sqrt(count),
  });
  return Object.freeze({
    status: mean > 0 ? "ESTIMATED" : "NOT_DISTINGUISHABLE_FROM_ZERO",
    meanNetReturnPerTrade: mean,
    standardDeviationPerTrade: deviation,
    completedTradesPerTradingDay: tradesPerTradingDay,
    enoughToDistinguish: mean > 0 ? at(Math.max(2, Math.ceil(((zSum * deviation) / mean) ** 2))) : null,
    atCurrentForwardThreshold: at(CURRENT_FORWARD_TRADE_THRESHOLD),
  });
}

export interface SymbolInput {
  readonly symbol: string;
  readonly session: ParsedHistoricalCsv["session"];
  readonly bars: readonly PriceBar[];
  readonly closes: readonly number[];
  readonly segments: readonly Segment[];
  readonly holds: readonly SegmentReplay[];
}

function sumOf<T>(rows: readonly T[], pick: (row: T) => bigint): bigint {
  return rows.reduce((sum, row) => sum + pick(row), 0n);
}

const naturalCount = (trades: readonly ReplayTrade[]) => trades.filter(({ forced }) => !forced).length;
/** Fees and slippage as basis points of each day's held market value; null without exposure. */
function costBpsPerExposureDay(replays: readonly Replay[]): number | null {
  const exposure = sumOf(replays, ({ exposureMinorDays }) => exposureMinorDays);
  const costs = sumOf(replays, ({ feesMinor, slippageMinor }) => feesMinor + slippageMinor);
  return exposure === 0n ? null : Number((costs * 1_000_000n) / exposure) / 100;
}

/** Replays one candidate over one symbol's validation segments. */
export function replayCandidateSegments(candidate: TrendCandidate, input: SymbolInput, protocol: CostGatedProtocol) {
  return input.segments.map((segment, index) => {
    const replay = replayStates(
      input.session,
      input.bars.slice(segment.startIndex, segment.endIndex).map(({ event }) => event),
      trendStates(input.closes, segment, candidate, protocol),
      protocol,
    );
    return { segment, hold: input.holds[index]!, replay, holdMinor: sameExposureHoldPnlMinor(input.holds[index]!, replay.exposureMinorDays) };
  });
}

function evaluateCandidate(candidate: TrendCandidate, inputs: readonly SymbolInput[], protocol: CostGatedProtocol) {
  const perSymbol = inputs.map((input) => ({ symbol: input.symbol, segments: replayCandidateSegments(candidate, input, protocol) }));
  const allSegments = perSymbol.flatMap(({ segments }) => segments);
  const trades = allSegments.flatMap(({ replay }) => replay.trades);
  const summary = (rows: typeof allSegments) => {
    const net = sumOf(rows, ({ replay }) => replay.netPnlMinor);
    const hold = sumOf(rows, ({ holdMinor }) => holdMinor);
    const own = rows.flatMap(({ replay }) => replay.trades);
    return Object.freeze({
      netPnl: formatTwdMinor(net),
      sameExposureHoldNetPnl: formatTwdMinor(hold),
      excessOverSameExposureHold: formatTwdMinor(net - hold),
      completedTradeCount: naturalCount(own),
      forcedLiquidationCount: own.length - naturalCount(own),
      heldBars: rows.reduce((sum, { replay }) => sum + replay.heldBars, 0),
      fees: formatTwdMinor(sumOf(rows, ({ replay }) => replay.feesMinor)),
      slippage: formatTwdMinor(sumOf(rows, ({ replay }) => replay.slippageMinor)),
      costBpsPerExposureDay: costBpsPerExposureDay(rows.map(({ replay }) => replay)),
      riskRejections: rows.reduce((sum, { replay }) => sum + replay.riskRejections, 0),
    });
  };
  const netPnlMinor = sumOf(allSegments, ({ replay }) => replay.netPnlMinor);
  const excessMinor = netPnlMinor - sumOf(allSegments, ({ holdMinor }) => holdMinor);
  const completedTradeCount = naturalCount(trades);
  const gates = evaluateSelectionGates({
    netPnlMinor,
    perSymbolNetPnlMinor: perSymbol.map(({ segments }) => sumOf(segments, ({ replay }) => replay.netPnlMinor)),
    completedTradeCount,
    excessOverHoldMinor: excessMinor,
  }, protocol.gates);
  const evaluatedBars = inputs.reduce((sum, { segments }) => (
    sum + segments.reduce((bars, { startIndex, endIndex }) => bars + endIndex - startIndex, 0)
  ), 0);
  return {
    rank: { netPnlMinor, excessMinor, completedTradeCount, candidateId: candidate.candidateId },
    gates,
    report: Object.freeze({
      ...candidate,
      aggregate: summary(allSegments),
      perSymbol: Object.freeze(perSymbol.map(({ symbol, segments }) => Object.freeze({
        symbol,
        ...summary(segments),
        netPnlByFold: Object.freeze([...new Set(segments.map(({ segment }) => segment.foldId))].map((foldId) => (
          formatTwdMinor(sumOf(segments.filter(({ segment }) => segment.foldId === foldId), ({ replay }) => replay.netPnlMinor))
        ))),
      }))),
      gates,
      power: gates.passed ? estimatePower(trades, evaluatedBars / inputs.length, protocol.powerZSum) : null,
    }),
  };
}

type Ranked = Pick<ReturnType<typeof evaluateCandidate>, "rank" | "gates">;

export function rankPassingCandidates<T extends Ranked>(rows: readonly T[]): readonly T[] {
  const descending = (left: bigint, right: bigint) => (left === right ? 0 : left > right ? -1 : 1);
  return rows.filter(({ gates }) => gates.passed).sort(({ rank: left }, { rank: right }) => (
    descending(left.excessMinor, right.excessMinor)
    || descending(left.netPnlMinor, right.netPnlMinor)
    || left.completedTradeCount - right.completedTradeCount
    || (left.candidateId < right.candidateId ? -1 : left.candidateId > right.candidateId ? 1 : 0)
  ));
}

/** Audits the protocol's symbols and prepares the usable ones, with a full hold replay per segment. */
export function prepareSymbolInputs(
  parsedBySymbol: ReadonlyMap<string, ParsedHistoricalCsv>,
  protocol: CostGatedProtocol,
): { readonly audits: readonly SymbolAudit[]; readonly inputs: readonly SymbolInput[] } {
  const barsBySymbol = new Map(protocol.symbols.map((symbol) => {
    const parsed = parsedBySymbol.get(symbol);
    if (!parsed || parsed.symbol !== symbol) throw new TypeError(`selection input for ${symbol} is missing`);
    return [symbol, toBars(parsed)] as const;
  }));
  const audits = auditSymbols(barsBySymbol, protocol);
  const inputs = audits.filter(({ exclusionReasons }) => exclusionReasons.length === 0).map(({ symbol }): SymbolInput => {
    const bars = barsBySymbol.get(symbol)!;
    const { session } = parsedBySymbol.get(symbol)!;
    const split = protocol.splits.get(symbol);
    const segments = buildSegments(bars, split);
    return {
      symbol,
      session,
      bars,
      segments,
      closes: comparableCloses(bars, split),
      holds: segments.map(({ startIndex, endIndex }) => {
        const events = bars.slice(startIndex, endIndex).map(({ event }) => event);
        return replayStates(session, events, events.map(() => true), protocol);
      }),
    };
  });
  return { audits, inputs };
}

/** Runs only the protocol's candidates on the protocol's symbols. NO_CANDIDATE is a normal outcome. */
export function selectCostGatedCandidate(
  parsedBySymbol: ReadonlyMap<string, ParsedHistoricalCsv>,
  protocol: CostGatedProtocol,
): JsonRecord {
  const { audits, inputs } = prepareSymbolInputs(parsedBySymbol, protocol);
  const evaluated = inputs.length === 0
    ? []
    : protocol.candidates.map((candidate) => evaluateCandidate(candidate, inputs, protocol));
  const selected = rankPassingCandidates(evaluated)[0] ?? null;
  return Object.freeze({
    symbolAudit: audits,
    includedSymbols: Object.freeze(inputs.map(({ symbol }) => symbol)),
    walkForward: Object.freeze(inputs.map(({ symbol, bars, segments, holds }) => Object.freeze({
      symbol,
      segments: Object.freeze(segments.map(({ foldId, startIndex, endIndex }, index) => Object.freeze({
        foldId,
        startDate: bars[startIndex]!.date,
        endDate: bars[endIndex - 1]!.date,
        rowCount: endIndex - startIndex,
        fullHoldNetPnl: formatTwdMinor(holds[index]!.netPnlMinor),
      }))),
    }))),
    candidateDiagnostics: Object.freeze(evaluated.map(({ report }) => report)),
    passedCandidateCount: evaluated.filter(({ gates }) => gates.passed).length,
    selectionStatus: selected === null ? "NO_CANDIDATE" : "CANDIDATE_SELECTED",
    selectedCandidateId: selected?.rank.candidateId ?? null,
  });
}

/** Applies the new gates to the frozen 24 rows as recorded. Hold was never recorded, so that gate cannot pass. */
export function gateFrozenCandidates(frozen: JsonRecord, gates: SelectionGates) {
  return list(frozen["candidateDiagnostics"], "frozen candidateDiagnostics").map((value) => {
    const row = asRecord(value, "frozen candidate");
    const aggregate = asRecord(row["aggregate"], "frozen aggregate");
    const netPnl = (metrics: JsonRecord) => minor(text(metrics["netPnl"], "netPnl").replace(".", "").replace(/^(-?)0+(?=\d)/, "$1"), "netPnl");
    return Object.freeze({
      candidateId: text(row["candidateId"], "frozen candidateId"),
      completedTradeCount: integer(aggregate["completedTradeCount"], "frozen completedTradeCount", 0),
      netPnlMinor: netPnl(aggregate),
      feesMinor: minor(text(aggregate["fees"], "fees").replace(".", "").replace(/^0+(?=\d)/, ""), "fees"),
      gates: evaluateSelectionGates({
        netPnlMinor: netPnl(aggregate),
        perSymbolNetPnlMinor: list(row["perSymbol"], "frozen perSymbol").map((symbol) => netPnl(asRecord(symbol, "frozen symbol"))),
        completedTradeCount: integer(aggregate["completedTradeCount"], "frozen completedTradeCount", 0),
        excessOverHoldMinor: null,
      }, gates),
    });
  });
}

function withCostModelV2(
  parsedBySymbol: ReadonlyMap<string, ParsedHistoricalCsv>,
  protocol: CostGatedProtocol,
): ReadonlyMap<string, ParsedHistoricalCsv> {
  return new Map([...parsedBySymbol].map(([symbol, parsed]) => [symbol, {
    ...parsed,
    session: {
      ...parsed.session,
      simulation: { ...parsed.session.simulation, terms: costTerms(symbol, protocol) },
    },
  }]));
}

/** Replays a strategy already in forward observation over the old folds, with the old fixed 3-share size. */
function replayForwardStrategy(
  parsedBySymbol: ReadonlyMap<string, ParsedHistoricalCsv>,
  createStrategy: () => PaperStrategy,
  inputSha256: string,
) {
  const replays = [...parsedBySymbol.values()].flatMap(({ session }) => (
    buildZScoreRollingOriginFolds(session.events.length).map(({ validationStartIndex, validationEndIndex }) => {
      const events = session.events.slice(0, validationEndIndex);
      const activeFrom = events[validationStartIndex]!.timestamp;
      const inner = createStrategy();
      const strategy: PaperStrategy = {
        strategyVersion: inner.strategyVersion,
        decide: (input) => (input.current.timestamp < activeFrom ? 0 : inner.decide(input)),
      };
      return summarizeReplay(
        runPaperSession({ ...session, events }, inputSha256, undefined, strategy, CROSS_SYMBOL_RESEARCH_RISK_V1),
        events,
        true,
      );
    })
  ));
  return {
    completedTradeCount: replays.reduce((sum, { trades }) => sum + trades.length, 0),
    netPnlMinor: sumOf(replays, ({ netPnlMinor }) => netPnlMinor),
    feesMinor: sumOf(replays, ({ feesMinor }) => feesMinor),
    costBpsPerExposureDay: costBpsPerExposureDay(replays),
  };
}

const money = ({ netPnlMinor, feesMinor }: { readonly netPnlMinor: bigint; readonly feesMinor: bigint }) => Object.freeze({
  netPnl: formatTwdMinor(netPnlMinor),
  fees: formatTwdMinor(feesMinor),
});

/** Re-prices the old candidates with paperCostModelV2. The old parameters, signals and trades are unchanged. */
export function compareFrozenCandidateCosts(
  parsedBySymbol: ReadonlyMap<string, ParsedHistoricalCsv>,
  frozen: JsonRecord,
  legacyArtifact: unknown,
  protocol: CostGatedProtocol,
): JsonRecord {
  const repriced = withCostModelV2(parsedBySymbol, protocol);
  const frozenRows = gateFrozenCandidates(frozen, protocol.gates);
  const candidates = buildZScoreCandidateGrid();
  if (frozenRows.length !== candidates.length || frozenRows.some(({ candidateId }, index) => candidateId !== candidates[index]!.candidateId)) {
    throw new TypeError("frozen selection does not contain the fixed z-score grid");
  }
  const repricedRows = gateFrozenCandidates({
    candidateDiagnostics: candidates.map((candidate) => (
      evaluateZScoreCandidate(repriced, candidate, protocol.inputSha256, CROSS_SYMBOL_RESEARCH_RISK_V1)
    )),
  }, protocol.gates);
  const compare = (before: typeof frozenRows[number], after: typeof frozenRows[number]) => Object.freeze({
    candidateId: before.candidateId,
    completedTradeCount: before.completedTradeCount,
    frozenCost: money(before),
    paperCostModelV2: Object.freeze({ completedTradeCount: after.completedTradeCount, ...money(after) }),
    netPnlDifference: formatTwdMinor(after.netPnlMinor - before.netPnlMinor),
  });
  const selectedId = asRecord(frozen["selectedFutureCandidate"], "selectedFutureCandidate")["id"];
  const selected = candidates.find(({ candidateId }) => candidateId === selectedId);
  if (selected === undefined) throw new TypeError("frozen selected candidate is not in its own grid");
  const legacy = loadFrozenCrossSymbolChallenger(legacyArtifact);
  const history = (key: string, candidateId: string, createStrategy: () => PaperStrategy) => {
    const [before, after] = [parsedBySymbol, repriced].map((parsed) => replayForwardStrategy(parsed, createStrategy, protocol.inputSha256));
    return Object.freeze({
      key,
      candidateId,
      completedTradeCount: before!.completedTradeCount,
      frozenCost: Object.freeze({ ...money(before!), costBpsPerExposureDay: before!.costBpsPerExposureDay }),
      paperCostModelV2: Object.freeze({ ...money(after!), costBpsPerExposureDay: after!.costBpsPerExposureDay }),
    });
  };
  const challengerHistory = history(
    "frozenChallenger", selected.candidateId, () => new RollingZScoreMeanReversionV1Strategy(selected.parameters),
  );
  const recorded = frozenRows.find(({ candidateId }) => candidateId === selectedId)!;
  if (
    challengerHistory.frozenCost.netPnl !== formatTwdMinor(recorded.netPnlMinor)
    || challengerHistory.completedTradeCount !== recorded.completedTradeCount
  ) {
    throw new Error("replayed forward strategy does not reproduce its frozen result");
  }
  return Object.freeze({
    frozenCandidateGateCheck: Object.freeze({
      sourcePath: ZSCORE_RISK_NORMALIZED_SELECTION_ARTIFACT_PATH,
      candidateCount: frozenRows.length,
      passedWithFrozenCost: frozenRows.filter(({ gates }) => gates.passed).length,
      passedWithPaperCostModelV2: repricedRows.filter(({ gates }) => gates.passed).length,
      holdComparison: "NOT_RECORDED_IN_FROZEN_FILE_TREATED_AS_NOT_PASSED",
      gatePassCountsWithFrozenCost: gateCounts(frozenRows),
      gatePassCountsWithPaperCostModelV2: gateCounts(repricedRows),
      candidates: Object.freeze(frozenRows.map((row, index) => compare(row, repricedRows[index]!))),
    }),
    forwardStrategyHistory: Object.freeze({
      basis: "三段驗證合計，五檔（0050、0056、2317、2330、2454），每次 3 股，每檔曝險上限 20,000 元，已扣成本",
      strategies: Object.freeze([
        challengerHistory,
        history("legacyReference", legacy.id, () => createFrozenMeanReversionStrategy(legacy)),
      ]),
    }),
  });
}

function gateCounts(rows: readonly { readonly gates: GateOutcome }[]) {
  const count = (key: keyof GateOutcome) => rows.filter(({ gates }) => gates[key]).length;
  return Object.freeze({
    netPnlPositive: count("netPnlPositive"),
    enoughPositiveSymbols: count("enoughPositiveSymbols"),
    enoughCompletedTrades: count("enoughCompletedTrades"),
  });
}

export async function readPinned(root: string, path: string, sha256: string): Promise<Uint8Array> {
  const bytes = await readFile(resolve(root, path));
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new TypeError(`${path} does not match its pinned SHA-256`);
  return bytes;
}

/** Reads the registered protocol and its price file, both pinned by hash. */
export async function loadCostGatedInputs(projectRoot: string): Promise<{
  readonly protocol: CostGatedProtocol;
  readonly parsedBySymbol: ReadonlyMap<string, ParsedHistoricalCsv>;
}> {
  const protocol = parseCostGatedProtocol(parseJsonRecord(
    await readPinned(projectRoot, COST_GATED_PROTOCOL_PATH, COST_GATED_PROTOCOL_SHA256), COST_GATED_PROTOCOL_PATH,
  ));
  const csv = new TextDecoder("utf-8", { fatal: true }).decode(await readPinned(projectRoot, protocol.inputPath, protocol.inputSha256));
  const parsedBySymbol = new Map(protocol.symbols.map((symbol) => (
    [symbol, parseHistoricalCsv(csv, symbol, protocol.inputPath, SOURCE_PROFILE)] as const
  )));
  return { protocol, parsedBySymbol };
}

export async function buildCostGatedSelectionResult(projectRoot: string = PROJECT_ROOT): Promise<string> {
  const { protocol, parsedBySymbol } = await loadCostGatedInputs(projectRoot);
  const readJson = async (path: string) => parseJsonRecord(await readFile(resolve(projectRoot, path)), path);
  const result = {
    schemaVersion: 1,
    artifactId: "cost-gated-selection-v1",
    classification: "RETROSPECTIVE_SELECTION_NOT_INVESTMENT_ADVICE",
    protocolPath: COST_GATED_PROTOCOL_PATH,
    protocolSha256: COST_GATED_PROTOCOL_SHA256,
    historicalInputSha256: protocol.inputSha256,
    historicalDataEnd: protocol.cutoffDate,
    candidateCount: protocol.candidates.length,
    ...selectCostGatedCandidate(parsedBySymbol, protocol),
    ...compareFrozenCandidateCosts(
      parsedBySymbol,
      await readJson(ZSCORE_RISK_NORMALIZED_SELECTION_ARTIFACT_PATH),
      await readJson(LEGACY_STRATEGY_PATH),
      protocol,
    ),
  };
  return `${JSON.stringify(result, null, 2)}\n`;
}

async function main(args: readonly string[]): Promise<void> {
  if (args.length > 0) throw new TypeError("cost-gated selection accepts no overrides; the committed protocol is the only input");
  const contents = await buildCostGatedSelectionResult();
  await writeFile(resolve(PROJECT_ROOT, COST_GATED_RESULT_PATH), contents, "utf8");
  const result = JSON.parse(contents) as JsonRecord;
  stdout.write(`${JSON.stringify({
    resultPath: COST_GATED_RESULT_PATH,
    selectionStatus: result["selectionStatus"],
    selectedCandidateId: result["selectedCandidateId"],
    passedCandidateCount: result["passedCandidateCount"],
    candidateCount: result["candidateCount"],
  })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void main(process.argv.slice(2)).catch((error: unknown) => {
    stderr.write(`paper:select-cost-gated: ${error instanceof Error ? error.message : "unknown error"}\n`);
    process.exitCode = 1;
  });
}
