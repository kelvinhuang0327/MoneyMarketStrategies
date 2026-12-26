import { dirname, resolve } from "node:path";
import { stderr, stdout } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  loadCashDividendProtocol,
  readDividendSnapshot,
  type ExRightEvent,
} from "./cashDividendSnapshot.js";
import {
  loadCostGatedInputs,
  prepareSymbolInputs,
  readPinned,
  replayCandidateSegments,
  sameExposureHoldPnlMinor,
  type CostGatedProtocol,
  type PriceBar,
  type SegmentReplay,
  type Split,
  type SymbolAudit,
  type TrendCandidate,
} from "./costGatedSelection.js";
import { asRecord, parseJsonRecord } from "./forwardEvidenceAccumulator.js";
import { formatTwdMinor } from "./zscoreWinRateSelector.js";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const FUND_DISTRIBUTIONS_PATH = "data/market/0050-corporate-actions-v2/dividends.json";
const FUND_DISTRIBUTIONS_SHA256 = "f82f4aa3fcc9a19f1dda7cae5d31039e06685f0b450e4a087322e01f518c3e6b";
const MICRO_PER_MINOR = 10_000n;

/** Pre-tax cash one segment's holdings are entitled to: shares held after the last close before each ex date. */
export function segmentDividendsMinor(
  dates: readonly string[],
  { positionQuantities }: Pick<SegmentReplay, "positionQuantities">,
  events: readonly Pick<ExRightEvent, "exDate" | "kind" | "cashPerShareMicroTwd">[],
): bigint {
  if (dates.length !== positionQuantities.length) throw new TypeError("a segment needs one position per bar");
  return events.reduce((sum, { exDate, kind, cashPerShareMicroTwd }) => {
    if (kind !== "CASH") return sum;
    const quantity = positionQuantities[dates.filter((date) => date < exDate).length - 1] ?? 0;
    return sum + (BigInt(quantity) * BigInt(cashPerShareMicroTwd!)) / MICRO_PER_MINOR;
  }, 0n);
}

/**
 * Checks each event against the price file, so that a wrong unit, share basis or ex date cannot slip through.
 * Returns the events whose previous trading day has no price to compare with.
 */
export function assertEventsMatchPrices(
  events: readonly ExRightEvent[],
  bars: readonly PriceBar[],
  { missingDates }: Pick<SymbolAudit, "missingDates">,
  split: Split | undefined,
): readonly ExRightEvent[] {
  return events.filter(({ symbol, exDate, previousCloseMinor }) => {
    if (exDate === split?.effectiveDate) {
      throw new TypeError(`DIVIDEND_ON_SPLIT_DATE: ${symbol} ${exDate} 是已處理過的分割日，不可再算一次`);
    }
    const previous = bars.filter(({ date }) => date < exDate).at(-1);
    if (previous === undefined || missingDates.some((date) => date > previous.date && date < exDate)) return true;
    if (previous.event.priceMinor.toString() !== previousCloseMinor) {
      throw new TypeError(
        `DIVIDEND_PRICE_MISMATCH: ${symbol} ${exDate} 的除權息前收盤價 ${formatTwdMinor(BigInt(previousCloseMinor))}`
        + ` 和價格檔 ${previous.date} 的收盤價 ${formatTwdMinor(previous.event.priceMinor)} 不同`,
      );
    }
    return false;
  });
}

/** The fund company's record already in the repo must list the same 0050 cash dividends. */
export function assertMatchesFundRecord(
  events: readonly ExRightEvent[],
  fundEvents: readonly { readonly exDate: string; readonly amountPerShareMinor: string }[],
): void {
  const exchange = events.filter(({ symbol, kind }) => symbol === "0050" && kind === "CASH")
    .map(({ exDate, cashPerShareMicroTwd }) => `${exDate} ${cashPerShareMicroTwd!}`);
  const fund = fundEvents.map(({ exDate, amountPerShareMinor }) => `${exDate} ${BigInt(amountPerShareMinor) * MICRO_PER_MINOR}`);
  const different = [...exchange.filter((row) => !fund.includes(row)), ...fund.filter((row) => !exchange.includes(row))].sort();
  if (different.length > 0) {
    throw new TypeError(`DIVIDEND_SOURCE_CONFLICT: 0050 的證交所資料和基金公司紀錄不同：${different.map((row) => row.split(" ")[0]).join("、")}`);
  }
}

export interface ReplayedSegment {
  readonly dates: readonly string[];
  readonly replay: SegmentReplay;
  readonly hold: SegmentReplay;
}

interface Pair {
  readonly strategy: bigint;
  readonly hold: bigint;
}

/** v1's own numbers, and the same numbers with cash dividends added on both sides when there are any to add. */
export function compareSymbol(segments: readonly ReplayedSegment[], events: readonly ExRightEvent[] | null) {
  const total = (withDividends: readonly ExRightEvent[]): Pair => segments.reduce((sum, { dates, replay, hold }) => ({
    strategy: sum.strategy + replay.netPnlMinor + segmentDividendsMinor(dates, replay, withDividends),
    hold: sum.hold + sameExposureHoldPnlMinor({
      netPnlMinor: hold.netPnlMinor + segmentDividendsMinor(dates, hold, withDividends),
      exposureMinorDays: hold.exposureMinorDays,
    }, replay.exposureMinorDays),
  }), { strategy: 0n, hold: 0n });
  return { withoutDividends: total([]), withDividends: events === null ? null : total(events) };
}

type SymbolComparison = ReturnType<typeof compareSymbol> & { readonly symbol: string };

const amounts = ({ strategy, hold }: Pair) => ({
  strategyNetPnl: formatTwdMinor(strategy),
  sameExposureHoldNetPnl: formatTwdMinor(hold),
  excessOverSameExposureHold: formatTwdMinor(strategy - hold),
});

export function addUp(rows: readonly SymbolComparison[]): ReturnType<typeof compareSymbol> {
  const add = (pairs: readonly Pair[]): Pair => pairs.reduce(
    (sum, { strategy, hold }) => ({ strategy: sum.strategy + strategy, hold: sum.hold + hold }), { strategy: 0n, hold: 0n },
  );
  const withDividends = rows.flatMap((row) => row.withDividends ?? []);
  return {
    withoutDividends: add(rows.map((row) => row.withoutDividends)),
    withDividends: withDividends.length === rows.length ? add(withDividends) : null,
  };
}

/** Replays the selected candidate on every symbol exactly as v1 did, then adds the dividends. */
export function compareSelected(
  candidate: TrendCandidate,
  { audits, inputs }: ReturnType<typeof prepareSymbolInputs>,
  protocol: CostGatedProtocol,
  dividends: readonly ExRightEvent[] | null,
): { readonly rows: readonly SymbolComparison[]; readonly uncheckedEvents: readonly ExRightEvent[] } {
  const uncheckedEvents: ExRightEvent[] = [];
  const rows = inputs.map((input): SymbolComparison => {
    const { symbol, bars } = input;
    const events = dividends?.filter((event) => event.symbol === symbol) ?? null;
    if (events !== null) {
      uncheckedEvents.push(...assertEventsMatchPrices(
        events, bars, audits.find((audit) => audit.symbol === symbol)!, protocol.splits.get(symbol),
      ));
    }
    const segments = replayCandidateSegments(candidate, input, protocol).map(({ segment, replay, hold }) => ({
      dates: bars.slice(segment.startIndex, segment.endIndex).map(({ date }) => date), replay, hold,
    }));
    return { symbol, ...compareSymbol(segments, events) };
  });
  return { rows, uncheckedEvents };
}

/** Stops unless the numbers without dividends are v1's published ones, to the cent. */
function assertReconciled(rows: readonly SymbolComparison[], published: Record<string, unknown>): void {
  const expected = [asRecord(published["aggregate"], "aggregate"), ...(published["perSymbol"] as readonly unknown[]).map((row) => asRecord(row, "perSymbol"))];
  const actual = [{ symbol: undefined, ...addUp(rows) }, ...rows];
  const matches = expected.length === actual.length && actual.every(({ symbol, withoutDividends }, index) => {
    const row = expected[index]!;
    const own = amounts(withoutDividends);
    return row["symbol"] === symbol && row["netPnl"] === own.strategyNetPnl
      && row["sameExposureHoldNetPnl"] === own.sameExposureHoldNetPnl
      && row["excessOverSameExposureHold"] === own.excessOverSameExposureHold;
  });
  if (!matches) throw new Error("不含股利的數字和 v1 結果檔對不上，已停下");
}

export async function buildCashDividendComparison(root: string = PROJECT_ROOT) {
  const dividendProtocol = await loadCashDividendProtocol(root);
  const snapshot = await readDividendSnapshot(root, dividendProtocol);
  const { selectionResultPath, selectionResultSha256 } = dividendProtocol;
  const selection = parseJsonRecord(await readPinned(root, selectionResultPath, selectionResultSha256), selectionResultPath);
  const { protocol, parsedBySymbol } = await loadCostGatedInputs(root);
  if (protocol.startDate !== dividendProtocol.startDate || protocol.cutoffDate !== dividendProtocol.cutoffDate) {
    throw new TypeError("dividend comparison and selection use different periods");
  }
  const candidate = protocol.candidates.find(({ candidateId }) => candidateId === selection["selectedCandidateId"]);
  if (candidate === undefined) throw new TypeError("selection result has no selected candidate to compare");
  const { audits, inputs } = prepareSymbolInputs(parsedBySymbol, protocol);
  if (inputs.map(({ symbol }) => symbol).join() !== dividendProtocol.symbols.join()) {
    throw new TypeError("dividend comparison and selection use different symbols");
  }
  if (snapshot !== null) {
    const fund = parseJsonRecord(await readPinned(root, FUND_DISTRIBUTIONS_PATH, FUND_DISTRIBUTIONS_SHA256), FUND_DISTRIBUTIONS_PATH);
    assertMatchesFundRecord(snapshot.events, fund["events"] as Parameters<typeof assertMatchesFundRecord>[1]);
  }
  const { rows, uncheckedEvents } = compareSelected(candidate, { audits, inputs }, protocol, snapshot?.events ?? null);
  const published = (selection["candidateDiagnostics"] as readonly unknown[]).map((row) => asRecord(row, "candidateDiagnostics"))
    .find((row) => row["candidateId"] === candidate.candidateId)!;
  assertReconciled(rows, published);
  const report = ({ withoutDividends, withDividends }: ReturnType<typeof compareSymbol>) => ({
    withoutDividends: amounts(withoutDividends),
    withDividends: withDividends === null ? null : amounts(withDividends),
  });
  return {
    status: snapshot === null ? "NO_DATA" as const : "COMPARED" as const,
    candidateId: candidate.candidateId,
    startDate: protocol.startDate,
    cutoffDate: protocol.cutoffDate,
    dividendsSha256: snapshot?.eventsSha256 ?? null,
    perSymbol: rows.map((row) => ({ symbol: row.symbol, ...report(row) })),
    aggregate: report(addUp(rows)),
    excludedSymbols: audits.filter(({ exclusionReasons }) => exclusionReasons.length > 0)
      .map(({ symbol, exclusionReasons }) => ({ symbol, reasons: exclusionReasons })),
    stockEventsNotCounted: (snapshot?.events ?? []).filter(({ kind }) => kind === "STOCK").map(({ symbol, exDate }) => ({ symbol, exDate })),
    priceCheckNotPossible: uncheckedEvents.map(({ symbol, exDate }) => ({ symbol, exDate })),
  };
}

export type CashDividendComparison = Awaited<ReturnType<typeof buildCashDividendComparison>>;

const NO_DATA = "還沒有資料";

export function renderCashDividendComparison(result: CashDividendComparison): string {
  const { status, aggregate } = result;
  const list = (events: readonly { readonly symbol: string; readonly exDate: string }[]) => (
    events.map(({ symbol, exDate }) => `${symbol} ${exDate}`).join("、")
  );
  const lines = ([
    ["策略", "strategyNetPnl"], ["同曝險抱著不動", "sameExposureHoldNetPnl"], ["策略多賺", "excessOverSameExposureHold"],
  ] as const);
  const table = [...result.perSymbol, { symbol: "合計", ...aggregate }].flatMap(({ symbol, withoutDividends, withDividends }) => (
    lines.map(([label, key]) => `| ${symbol} | ${label} | ${withoutDividends[key]} | ${withDividends?.[key] ?? NO_DATA} |`)
  ));
  const excess = aggregate.withDividends?.excessOverSameExposureHold;
  return [
    `策略和抱著不動的比較（${result.candidateId}，${result.startDate} 至 ${result.cutoffDate}，單位：元，稅前，股利不再投入）`,
    "",
    "| 標的 | 項目 | 不含股利 | 含股利 |",
    "| --- | --- | ---: | ---: |",
    ...table,
    ...result.excludedSymbols.map(({ symbol }) => `| ${symbol} | v1 已排除（價格跳動沒有處理） | 不比較 | 不比較 |`),
    "",
    excess === undefined
      ? `含股利：${NO_DATA}。請在連得到證交所的電腦執行 npm run paper:fetch-dividends。`
      : `含股利後，策略比同曝險抱著不動${excess.startsWith("-") ? "少賺" : "多賺"} ${excess.replace("-", "")} 元（不含股利時是 ${aggregate.withoutDividends.excessOverSameExposureHold} 元）。`,
    ...(result.stockEventsNotCounted.length > 0 ? [`注意：股票股利或增資沒有算進去：${list(result.stockEventsNotCounted)}。`] : []),
    ...(result.priceCheckNotPossible.length > 0 ? [`前一交易日缺價格，無法核對收盤價：${list(result.priceCheckNotPossible)}。`] : []),
    ...(status === "COMPARED" ? ["這是歷史資料的說明，不是新的過關條件，也不改變運氣檢定的結論。"] : []),
    "",
  ].join("\n");
}

async function main(args: readonly string[]): Promise<void> {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--json")) throw new TypeError("只接受 --json");
  const result = await buildCashDividendComparison();
  stdout.write(args.length === 1 ? `${JSON.stringify(result, null, 2)}\n` : renderCashDividendComparison(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void main(process.argv.slice(2)).catch((error: unknown) => {
    stderr.write(`paper:compare-dividends: ${error instanceof Error ? error.message : "unknown error"}\n沒有輸出含股利的數字。\n`);
    process.exitCode = 1;
  });
}
