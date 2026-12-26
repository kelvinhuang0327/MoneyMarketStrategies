import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addUp,
  assertEventsMatchPrices,
  assertMatchesFundRecord,
  buildCashDividendComparison,
  compareSelected,
  compareSymbol,
  renderCashDividendComparison,
  segmentDividendsMinor,
} from "./cashDividendComparison.js";
import {
  buildDividendSnapshot,
  CASH_DIVIDEND_PROTOCOL_PATH,
  CASH_DIVIDEND_PROTOCOL_SHA256,
  dividendRequests,
  fetchDividendSnapshot,
  loadCashDividendProtocol,
  parseDividendSnapshot,
  parseTwt49uResponse,
  readDividendSnapshot,
  type CashDividendProtocol,
  type DividendSnapshot,
  type ExRightEvent,
} from "./cashDividendSnapshot.js";
import {
  loadCostGatedInputs,
  prepareSymbolInputs,
  replayStates,
  type CostGatedProtocol,
  type PriceBar,
} from "./costGatedSelection.js";
import { parseHistoricalCsv } from "./historicalBaseline.js";

type Json = Record<string, unknown>;

const ROOT = process.cwd();
const FUND_PATH = "data/market/0050-corporate-actions-v2/dividends.json";
const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const day = (index: number) => `2020-01-${String(index + 1).padStart(2, "0")}`;

let protocol: CashDividendProtocol;
let v1: { readonly protocol: CostGatedProtocol } & ReturnType<typeof prepareSymbolInputs>;
beforeAll(async () => {
  protocol = await loadCashDividendProtocol(ROOT);
  const loaded = await loadCostGatedInputs(ROOT);
  v1 = { protocol: loaded.protocol, ...prepareSymbolInputs(loaded.parsedBySymbol, loaded.protocol) };
});

const cash = (exDate: string, twd: string, symbol = "0050"): ExRightEvent => ({
  symbol, exDate, kind: "CASH", previousCloseMinor: "10000", sourceUrl: "synthetic",
  cashPerShareMicroTwd: String(Math.round(Number(twd) * 1_000_000)),
});
const stock = (exDate: string, symbol = "0050"): ExRightEvent => ({ ...cash(exDate, "1", symbol), kind: "STOCK", cashPerShareMicroTwd: null });

/** 160 shares at 100 dollars. Each "1" is a decision to hold that fills on the next bar. */
function replay(states: string, skip: readonly number[] = []) {
  const dates = Array.from({ length: states.length + skip.length }, (_, index) => index).filter((index) => !skip.includes(index)).map(day);
  const { session } = parseHistoricalCsv(
    `date,symbol,close\n${dates.map((date) => `${date},0050,100.00`).join("\n")}\n`, "0050", "synthetic", "twse-daily-ohlcv-close-v1",
  );
  return { dates, replay: replayStates(session, session.events, [...states].map((state) => state === "1"), v1.protocol) };
}

describe("dividend entitlement", () => {
  // "110000" buys 160 shares at the close of day 1 and sells them at the close of day 3.
  it.each([
    { name: "held across the ex date", events: [cash(day(2), "2.5")], expected: 40_000n },
    { name: "bought on the ex date", events: [cash(day(1), "2.5")], expected: 0n },
    { name: "sold on the ex date", events: [cash(day(3), "2.5")], expected: 40_000n },
    { name: "sold the day before", events: [cash(day(4), "2.5")], expected: 0n },
    { name: "cash and stock on the same day count the cash once", events: [cash(day(2), "2.5"), stock(day(2))], expected: 40_000n },
    { name: "stock only", events: [stock(day(2))], expected: 0n },
    { name: "no dividend", events: [], expected: 0n },
    { name: "two ex dates while held", events: [cash(day(2), "2.5"), cash(day(3), "1")], expected: 56_000n },
    // 160 * 1.234567 = 197.53072
    { name: "a fraction of a cent is dropped", events: [cash(day(2), "1.234567")], expected: 19_753n },
    { name: "ex date is a closed day, held before it", skip: [2], events: [cash(day(2), "2.5")], expected: 40_000n },
    { name: "ex date is a closed day, bought after it", skip: [1], events: [cash(day(1), "2.5")], expected: 0n },
    { name: "ex date is a closed day, sold before it", skip: [4], events: [cash(day(4), "2.5")], expected: 0n },
    { name: "before the first bar", events: [cash("2019-12-31", "2.5"), cash(day(0), "2.5")], expected: 0n },
    { name: "after the segment ended flat", events: [cash("2020-02-01", "2.5")], expected: 0n },
  ])("$name", ({ events, skip, expected }) => {
    const { dates, replay: own } = replay("110000", skip);
    expect(own.positionQuantities).toEqual([0, 160, 160, 0, 0, 0]);
    expect(segmentDividendsMinor(dates, own, events)).toBe(expected);
  });

  it("gives nothing after a segment that was closed by the end of the data", () => {
    const { dates, replay: own } = replay("111111");
    expect(own.positionQuantities).toEqual([0, 160, 160, 160, 160, 0]);
    expect(segmentDividendsMinor(dates, own, [cash(day(5), "1"), cash(day(6), "1")])).toBe(16_000n);
  });

  it("adds dividends to both sides and scales the hold side by exposure", () => {
    const strategy = replay("110000");
    const hold = replay("111111");
    const segments = [{ dates: strategy.dates, replay: strategy.replay, hold: hold.replay }];
    // Exposure is 2 of the hold's 4 days, so the hold side gets half of its own dividends.
    const [both, holdOnly] = [[cash(day(2), "2.5")], [cash(day(5), "2.5")]].map((events) => compareSymbol(segments, events));
    const { strategy: own, hold: scaled } = both!.withoutDividends;
    expect(both!.withDividends).toEqual({ strategy: own + 40_000n, hold: scaled + 20_000n });
    expect(holdOnly!.withDividends).toEqual({ strategy: own, hold: scaled + 20_000n });
    expect(compareSymbol(segments, []).withDividends).toEqual({ strategy: own, hold: scaled });
    expect(compareSymbol(segments, null).withDividends).toBeNull();
  });
});

describe("real v1 inputs", () => {
  const compare = (events: readonly ExRightEvent[] | null) => {
    const candidate = v1.protocol.candidates.find(({ candidateId }) => candidateId === "trend-sma-60-every-20-volfilter-on")!;
    return addUp(compareSelected(candidate, v1, v1.protocol, events).rows);
  };

  it("equals v1 to the cent when every dividend is zero", () => {
    const { withoutDividends, withDividends } = compare([]);
    expect(withDividends).toEqual(withoutDividends);
    expect(withDividends!.strategy).toBe(6_752_576n);
    expect(withDividends!.strategy - withDividends!.hold).toBe(90_804n);
  });
});

describe("checks against other sources", () => {
  const closes = [100, 100, 25, 25];
  const barsOf = (skip: readonly number[] = []): readonly PriceBar[] => closes.flatMap((close, index) => (skip.includes(index) ? [] : [{
    date: day(index), event: { eventId: day(index), timestamp: index, priceMinor: BigInt(close * 100) } as PriceBar["event"],
  }]));
  const split = { effectiveDate: day(2), postToPreShareRatio: 4 };

  it.each([
    { name: "same close", event: cash(day(1), "1"), missingDates: [], error: null, unchecked: 0 },
    { name: "different close", event: { ...cash(day(1), "1"), previousCloseMinor: "10001" }, missingDates: [], error: /DIVIDEND_PRICE_MISMATCH/, unchecked: 0 },
    { name: "per-share amount on the wrong side of a split", event: cash(day(3), "1"), missingDates: [], error: /DIVIDEND_PRICE_MISMATCH/, unchecked: 0 },
    { name: "the split day itself", event: cash(day(2), "1"), missingDates: [], error: /DIVIDEND_ON_SPLIT_DATE/, unchecked: 0 },
    { name: "previous trading day missing", event: cash(day(3), "1"), missingDates: [day(2)], error: null, unchecked: 1 },
    { name: "before the first price", event: cash(day(0), "1"), missingDates: [], error: null, unchecked: 1 },
  ])("$name", ({ event, missingDates, error, unchecked }) => {
    const run = () => assertEventsMatchPrices([event], barsOf(missingDates.length > 0 ? [2] : []), { missingDates }, split);
    if (error) expect(run).toThrow(error);
    else expect(run()).toHaveLength(unchecked);
  });

  it.each([
    { name: "identical", events: [cash(day(1), "2.9"), stock(day(3)), cash(day(3), "1", "0056")], conflict: null },
    { name: "missing one", events: [], conflict: /DIVIDEND_SOURCE_CONFLICT.*2020-01-02/ },
    { name: "different amount", events: [cash(day(1), "2.8")], conflict: /DIVIDEND_SOURCE_CONFLICT.*2020-01-02/ },
    { name: "one too many", events: [cash(day(1), "2.9"), cash(day(2), "1")], conflict: /DIVIDEND_SOURCE_CONFLICT.*2020-01-03/ },
  ])("0050 against the fund company's record: $name", ({ events, conflict }) => {
    const run = () => assertMatchesFundRecord(events, [{ exDate: day(1), amountPerShareMinor: "290" }]);
    if (conflict) expect(run).toThrow(conflict);
    else expect(run).not.toThrow();
  });
});

/** Column names, title and number format as on the official HTML page; the JSON envelope is an assumption. */
const FIELDS = [
  "資料日期", "股票代號", "股票名稱", "除權息前收盤價", "除權息參考價", "權值+息值", "權/息", "漲停價格", "跌停價格", "開盤競價基準",
  "減除股利參考價", "詳細資料", "最近一次申報資料 季別/日期", "最近一次申報每股 (單位)淨值", "最近一次申報每股 (單位)盈餘",
];
const roc = (date: string) => `${Number(date.slice(0, 4)) - 1911}年${date.slice(5, 7)}月${date.slice(8)}日`;
const twd = (minor: number) => (minor / 100).toLocaleString("en-US", { minimumFractionDigits: 2 });
function row(symbol: string, date: string, previousMinor: number, value: string, kind = "息") {
  const reference = twd(Math.round(previousMinor - Number(value) * 100));
  return [roc(date), symbol, "測試", twd(previousMinor), reference, value, kind, "0.00", "0.00", reference, reference, `${symbol},${date}`, "", "0.00", "N/A"];
}
const reply = ({ startDate, endDate }: { readonly startDate: string; readonly endDate: string }, data: readonly unknown[]) => ({
  stat: "OK", title: `${roc(startDate)} 至 ${roc(endDate)} 除權除息計算結果表`, fields: FIELDS, data,
});

describe("TWT49U response", () => {
  const request = { url: "u", startDate: "2020-01-02", endDate: "2020-12-31" };
  const valid = () => reply(request, [
    row("0056", "2020-10-28", 2900, "1.600000"), row("9999", "2020-07-01", 5000, "3.000000", "權息"),
    row("2330", "2020-03-19", 124_800, "2.500000"), row("2317", "2020-05-05", 8000, "1.000000", "權"),
  ]);
  const parse = (payload: unknown) => parseTwt49uResponse(payload, request, protocol.symbols);

  it("keeps the requested symbols, reads thousands separators and never turns stock value into cash", () => {
    expect(parse(valid())).toEqual({
      rowCount: 4,
      events: [
        { symbol: "0056", exDate: "2020-10-28", kind: "CASH", cashPerShareMicroTwd: "1600000", previousCloseMinor: "2900", sourceUrl: "u" },
        { symbol: "2330", exDate: "2020-03-19", kind: "CASH", cashPerShareMicroTwd: "2500000", previousCloseMinor: "124800", sourceUrl: "u" },
        { symbol: "2317", exDate: "2020-05-05", kind: "STOCK", cashPerShareMicroTwd: null, previousCloseMinor: "8000", sourceUrl: "u" },
      ],
    });
  });

  const withRow = (value: readonly string[]) => ({ ...valid(), data: [value] });
  it.each([
    ["an error status", () => ({ stat: "很抱歉，沒有符合條件的資料!" }), /TWT49U_FORMAT/],
    ["no rows at all", () => ({ ...valid(), data: [] }), /TWT49U_FORMAT/],
    ["a missing column", () => ({ ...valid(), fields: FIELDS.map((name) => (name === "權/息" ? "類別" : name)) }), /TWT49U_FORMAT.*權\/息/],
    ["a repeated column", () => ({ ...valid(), fields: FIELDS.map((name) => (name === "股票名稱" ? "股票代號" : name)) }), /TWT49U_FORMAT/],
    ["a title for other dates", () => ({ ...valid(), title: reply({ ...request, endDate: "2020-12-30" }, []).title }), /TWT49U_RANGE/],
    ["no title", () => ({ ...valid(), title: undefined }), /TWT49U_RANGE/],
    ["a row of the wrong width", () => withRow(row("0050", "2020-07-21", 9000, "0.700000").slice(1)), /TWT49U_FORMAT.*第 1 列/],
    ["a row outside the range", () => withRow(row("9999", "2021-01-04", 9000, "0.700000")), /TWT49U_RANGE.*第 1 列/],
    ["an impossible date", () => withRow(["109年02月30日", ...row("0050", "2020-07-21", 9000, "0.700000").slice(1)]), /not a valid date/],
    ["cash and stock combined", () => withRow(row("2317", "2020-07-21", 9000, "0.700000", "權息")), /TWT49U_COMBINED/],
    ["an unknown label", () => withRow(row("2317", "2020-07-21", 9000, "0.700000", "")), /TWT49U_COMBINED/],
    ["an amount that is not a number", () => withRow(row("0050", "2020-07-21", 9000, "0.700000").with(5, "--")), /not an amount/],
    ["an amount the reference price contradicts", () => withRow(row("0050", "2020-07-21", 9000, "0.700000").with(5, "7.000000")), /對不上/],
    ["a cash dividend of zero", () => withRow(row("0050", "2020-07-21", 9000, "0.000000")), /TWT49U_FORMAT/],
  ])("stops on %s", (_name, payload, message) => {
    expect(() => parse(payload())).toThrow(message);
  });
});

describe("dividend file", () => {
  const events = (): ExRightEvent[] => [cash("2021-07-21", "0.7"), stock("2021-07-21", "2317")]
    .map((event) => ({ ...event, sourceUrl: dividendRequests(protocol)[1]!.url }));
  const file = (content = events()): DividendSnapshot => buildDividendSnapshot(protocol, content, dividendRequests(protocol).map((query) => (
    { ...query, fetchedAtUtc: "2026-12-27T00:00:00.000Z", sha256: "a".repeat(64), rowCount: 1 }
  )));
  const rehash = (content: readonly unknown[]) => ({ events: content, eventsSha256: sha256(JSON.stringify(content)) });

  it("accepts a complete file, and a symbol that was queried but paid nothing", () => {
    const raw = JSON.parse(JSON.stringify(file())) as Json;
    expect(parseDividendSnapshot(raw, protocol)).toEqual(file());
  });

  it.each<[string, () => Json, RegExp]>([
    ["one symbol was never queried", () => ({ symbols: ["0050", "0056", "2317"] }), /DIVIDEND_SYMBOL_MISSING.*2330/],
    ["an extra symbol", () => ({ symbols: [...protocol.symbols, "2454"] }), /DIVIDEND_FILE/],
    ["a shorter period", () => ({ endDate: "2025-12-31" }), /DIVIDEND_RANGE/],
    ["a missing year", () => ({ responses: file().responses.slice(1) }), /DIVIDEND_RANGE/],
    ["the wrong year", () => ({ responses: file().responses.toReversed() }), /DIVIDEND_RANGE/],
    ["no fetch time", () => ({ responses: file().responses.map((entry) => ({ ...entry, fetchedAtUtc: "yesterday" })) }), /DIVIDEND_FILE/],
    ["no response hash", () => ({ responses: file().responses.map((entry) => ({ ...entry, sha256: "" })) }), /sha256/],
    ["an edited amount", () => ({ events: events().map((event) => ({ ...event, cashPerShareMicroTwd: "9" })) }), /DIVIDEND_HASH/],
    ["a duplicate", () => rehash([events()[0], events()[0], events()[1]]), /DIVIDEND_DUPLICATE/],
    ["the same dividend with two amounts", () => rehash([events()[0], { ...events()[0], cashPerShareMicroTwd: "9" }]), /DIVIDEND_DUPLICATE/],
    ["an ex date after the cutoff", () => rehash([{ ...events()[0], exDate: "2026-08-12" }]), /DIVIDEND_FILE/],
    ["cash without an amount", () => rehash([{ ...events()[0], cashPerShareMicroTwd: null }]), /DIVIDEND_FILE/],
    ["stock with a cash amount", () => rehash([{ ...events()[1], cashPerShareMicroTwd: "1" }]), /DIVIDEND_FILE/],
    ["an event of another source", () => rehash([{ ...events()[0], sourceUrl: "https://example.com/news" }]), /DIVIDEND_FILE/],
  ])("refuses %s", (_name, change, message) => {
    expect(() => parseDividendSnapshot({ ...file(), ...change() }, protocol)).toThrow(message);
  });

  it("queries each year once and never past the cutoff", () => {
    const requests = dividendRequests(protocol);
    expect(requests).toHaveLength(7);
    expect(requests[0]!.url).toBe("https://www.twse.com.tw/exchangeReport/TWT49U?response=json&strDate=20200102&endDate=20201231");
    expect(requests[6]!.url).toBe("https://www.twse.com.tw/exchangeReport/TWT49U?response=json&strDate=20260101&endDate=20260811");
  });
});

describe("fetch, then compare", () => {
  const roots: string[] = [];
  afterAll(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

  async function copyInputs(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "mms-dividends-"));
    roots.push(root);
    for (const path of [CASH_DIVIDEND_PROTOCOL_PATH, protocol.selectionResultPath, FUND_PATH, v1.protocol.inputPath,
      "packages/paper-trading/cost-gated-selection-protocol-v1.json"]) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await copyFile(resolve(ROOT, path), join(root, path));
    }
    return root;
  }

  /** The last price before a date, so that the fixed rows agree with the price file. */
  const previousClose = (symbol: string, date: string) => Number(
    v1.inputs.find((input) => input.symbol === symbol)!.bars.filter((bar) => bar.date < date).at(-1)!.event.priceMinor,
  );
  /** 0050 repeats the fund record already in the repo; the 0056 row is made up. */
  function fixedRows() {
    const fund = JSON.parse(readFileSync(resolve(ROOT, FUND_PATH), "utf8")) as { events: { exDate: string; amountPerShareMinor: string }[] };
    return [
      ...fund.events.map(({ exDate, amountPerShareMinor }) => row("0050", exDate, previousClose("0050", exDate), (Number(amountPerShareMinor) / 100).toFixed(6))),
      row("0056", "2022-03-01", previousClose("0056", "2022-03-01"), "1.000000"),
      row("2317", "2022-03-01", previousClose("2317", "2022-03-01"), "1.000000", "權"),
      ...Array.from({ length: 7 }, (_, index) => row("9999", `${2020 + index}-02-03`, 5000, "1.000000")),
    ];
  }
  function server(rows: readonly (readonly string[])[], failAt = Infinity) {
    const urls: string[] = [];
    const request = (url: string) => {
      urls.push(url);
      if (urls.length === failAt) return Promise.reject(new Error("TWSE_REQUEST_FAILED: HTTP 307"));
      const query = dividendRequests(protocol).find((entry) => entry.url === url)!;
      const inYear = rows.filter(([date]) => date! >= roc(query.startDate) && date! <= roc(query.endDate));
      return Promise.resolve(new TextEncoder().encode(JSON.stringify(reply(query, inYear))));
    };
    return { urls, options: { request, pauseMs: 0, now: () => new Date("2026-12-27T00:00:00.000Z") } };
  }

  it("writes once, fetches nothing the second time, and shows both columns for every symbol", async () => {
    const root = await copyInputs();
    const { urls, options } = server(fixedRows());
    expect((await fetchDividendSnapshot({ root, ...options })).status).toBe("WRITTEN");
    expect(urls).toEqual(dividendRequests(protocol).map(({ url }) => url));
    const written = await readFile(join(root, protocol.snapshotPath));
    expect((await fetchDividendSnapshot({ root, ...options })).status).toBe("ALREADY_PRESENT");
    expect(urls).toHaveLength(7);
    expect(await readFile(join(root, protocol.snapshotPath))).toEqual(written);

    const result = await buildCashDividendComparison(root);
    expect(result).toMatchObject({
      status: "COMPARED",
      aggregate: { withoutDividends: { strategyNetPnl: "67525.76", sameExposureHoldNetPnl: "66617.72", excessOverSameExposureHold: "908.04" } },
      excludedSymbols: [{ symbol: "2454" }],
      stockEventsNotCounted: [{ symbol: "2317", exDate: "2022-03-01" }],
      priceCheckNotPossible: [],
    });
    expect(result.perSymbol.map(({ symbol }) => symbol)).toEqual(["0050", "0056", "2317", "2330"]);
    // Nothing paid in cash: both columns are equal.
    for (const { withoutDividends, withDividends } of result.perSymbol.slice(2)) expect(withDividends).toEqual(withoutDividends);
    // 1.00 per share on 2022-03-01. The strategy held 490 shares: 5,987.25 + 490.00.
    // The hold had 484 shares at 328,190,467 / 574,262,612 of its exposure: ceil(-222,148 * r) - ceil(-270,548 * r) = 27,660 cents.
    expect(result.perSymbol[1]).toEqual({
      symbol: "0056",
      withoutDividends: { strategyNetPnl: "5987.25", sameExposureHoldNetPnl: "6470.97", excessOverSameExposureHold: "-483.72" },
      withDividends: { strategyNetPnl: "6477.25", sameExposureHoldNetPnl: "6747.57", excessOverSameExposureHold: "-270.32" },
    });
    const text = renderCashDividendComparison(result);
    expect(text).toContain("| 不含股利 | 含股利 |");
    expect(text).toContain("股票股利或增資沒有算進去：2317 2022-03-01");
    expect(text).not.toContain("還沒有資料");
  });

  it.each([
    { name: "a failed request", rows: fixedRows, failAt: 3, message: /HTTP 307/ },
    { name: "a duplicated row", rows: () => [...fixedRows(), fixedRows()[0]!], failAt: Infinity, message: /DIVIDEND_DUPLICATE/ },
  ])("writes nothing after $name", async ({ rows, failAt, message }) => {
    const root = await copyInputs();
    await expect(fetchDividendSnapshot({ root, ...server(rows(), failAt).options })).rejects.toThrow(message);
    expect(existsSync(dirname(join(root, protocol.snapshotPath)))).toBe(false);
    const result = await buildCashDividendComparison(root);
    expect(result).toMatchObject({ status: "NO_DATA", dividendsSha256: null, aggregate: { withDividends: null } });
    expect(result.perSymbol.every(({ withDividends }) => withDividends === null)).toBe(true);
    const text = renderCashDividendComparison(result);
    expect(text.match(/\| 還沒有資料 \|/g)).toHaveLength(15);
    expect(text).toContain("含股利：還沒有資料");
  });

  it("treats a damaged file as an error, not as missing data", async () => {
    const root = await copyInputs();
    await fetchDividendSnapshot({ root, ...server(fixedRows()).options });
    const path = join(root, protocol.snapshotPath);
    await writeFile(path, (await readFile(path, "utf8")).replace('"cashPerShareMicroTwd": "1000000"', '"cashPerShareMicroTwd": "2000000"'));
    await expect(buildCashDividendComparison(root)).rejects.toThrow(/DIVIDEND_HASH/);
    await expect(fetchDividendSnapshot({ root, ...server(fixedRows()).options })).rejects.toThrow(/DIVIDEND_HASH/);
  });
});

describe("checked-in state", () => {
  it("uses the protocol committed before the code, and v1's frozen result", () => {
    expect(sha256(readFileSync(resolve(ROOT, CASH_DIVIDEND_PROTOCOL_PATH)))).toBe(CASH_DIVIDEND_PROTOCOL_SHA256);
    expect(sha256(readFileSync(resolve(ROOT, protocol.selectionResultPath)))).toBe(protocol.selectionResultSha256);
  });

  it("reports with whatever dividend file is checked in", async () => {
    const snapshot = await readDividendSnapshot(ROOT, protocol);
    const result = await buildCashDividendComparison(ROOT);
    expect(result.status).toBe(snapshot === null ? "NO_DATA" : "COMPARED");
    expect(result.aggregate.withoutDividends.excessOverSameExposureHold).toBe("908.04");
  });
});
