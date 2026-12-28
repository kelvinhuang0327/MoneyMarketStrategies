import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FORWARD_EVIDENCE_BATCH_DIRECTORY,
  FORWARD_EVIDENCE_STATUS_PATH,
  runForwardEvidenceAccumulator,
} from "./forwardEvidenceAccumulator.js";
import {
  COST_GATED_RESULT_PATH,
  countWeekdaysAfter,
  LUCK_CHECK_RESULT_PATH,
  luckCheckConclusions,
  MAX_FRESH_WEEKDAY_LAG,
  runPaperStatusCli,
  type PaperStatusReport,
} from "./forwardEvidenceStatusReport.js";
import {
  decideFreshWinRateImprovement,
  evaluateZScoreCrossSymbolForward,
  ZSCORE_FORWARD_SYMBOLS,
  type FreshMarketRow,
} from "./zscoreCrossSymbolForwardEvaluator.js";
import { wilsonLowerBound95 } from "./winRateOptimizerV2.js";

// Hash-pinned frozen inputs only. Batches and the status file are generated below, so a later
// data update in this repository cannot change what these tests see.
const FROZEN_FILES = [
  "data/market/p194-twstock-ohlcv-v1/p194_twstock_ohlcv_export.csv",
  "data/market/p194-twstock-ohlcv-v1/provenance.json",
  "data/market/forward/cross-symbol-risk-normalized-v1/cross_symbol_forward.csv",
  "data/market/forward/cross-symbol-risk-normalized-v1/provenance.json",
  "packages/paper-trading/zscore-risk-normalized-cross-symbol-forward-v1.json",
  "packages/paper-trading/zscore-win-rate-strategy-risk-normalized-v1.json",
  "packages/paper-trading/win-rate-strategy-family-v1.json",
  COST_GATED_RESULT_PATH,
  LUCK_CHECK_RESULT_PATH,
] as const;
const FIRST_BATCH = `${FORWARD_EVIDENCE_BATCH_DIRECTORY}/2026-10-01-2026-10-02`;
const TWO_DAYS = ["2026-10-01", "2026-10-02"];
const SIX_DAYS = [...TWO_DAYS, "2026-10-05", "2026-10-06", "2026-10-07", "2026-10-08"];

type Wins = readonly [wins: number, trades: number];
type Evaluate = typeof evaluateZScoreCrossSymbolForward;

let root = "";

function row(symbol: string, date: string): FreshMarketRow {
  return { symbol, date, open: "100.00", high: "100.00", low: "100.00", close: "100.00", volume: "1000", source: "twse/STOCK_DAY" };
}

/** Replaces the evaluator's trade counts, given as [wins, trades] per symbol in fixed order. */
function withTrades(legacy: readonly Wins[], challenger: readonly Wins[]): Evaluate {
  return (input) => {
    const strategy = (trades: readonly Wins[]) => {
      const metrics = ([wins, count]: Wins) => ({
        WIN: wins,
        LOSS: count - wins,
        BREAKEVEN: 0,
        rawNetWinRate: count === 0 ? null : wins / count,
        WilsonLowerBound95: wilsonLowerBound95(wins, count),
        netPnl: "0.00",
        fees: "0.00",
      });
      const wins = trades.reduce((sum, [value]) => sum + value, 0);
      const count = trades.reduce((sum, [, value]) => sum + value, 0);
      const total = metrics([wins, count]);
      const symbols = trades.filter(([, value]) => value > 0).length;
      return {
        total,
        counts: { symbolsWithCompletedTrades: symbols, aggregateCompletedTrades: count, sufficient: symbols >= 3 && count >= 12 },
        result: {
          perSymbol: ZSCORE_FORWARD_SYMBOLS.map((symbol, index) => ({
            symbol, completedTradeCount: trades[index]![1], ...metrics(trades[index]!),
          })),
          aggregate: {
            aggregateCompletedTrades: count, aggregateW: total.WIN, aggregateL: total.LOSS, aggregateBE: 0,
            aggregateRawNetWinRate: total.rawNetWinRate, aggregateWilsonLowerBound95: total.WilsonLowerBound95,
            netPnl: total.netPnl, fees: total.fees,
          },
        },
      };
    };
    const [left, right] = [strategy(legacy), strategy(challenger)];
    const real = evaluateZScoreCrossSymbolForward(input);
    return {
      ...real,
      legacyReference: left.result,
      newFrozenChallenger: right.result,
      freshEvidenceSufficiency: {
        ...(real["freshEvidenceSufficiency"] as Record<string, unknown>),
        legacyReference: left.counts,
        newFrozenChallenger: right.counts,
      },
      tradingWinRateImprovement: decideFreshWinRateImprovement(
        left.total, right.total, left.counts.sufficient && right.counts.sufficient,
      ),
    };
  };
}

const LOW: readonly Wins[] = [[1, 3], [1, 3], [1, 3], [1, 3]];
const HIGH: readonly Wins[] = [[3, 3], [3, 3], [3, 3], [2, 3]];
const TWO_SYMBOLS: readonly Wins[] = [[3, 6], [3, 6], [0, 0], [0, 0]];
const ONE_LOSS: readonly Wins[] = [[0, 1], [0, 0], [0, 0], [0, 0]];

async function writeEvidence(rows: readonly FreshMarketRow[], evaluate?: Evaluate): Promise<void> {
  await runForwardEvidenceAccumulator({
    projectRoot: root,
    fetchRows: async () => ({ rows, fetchedAtUtc: "2026-10-09T03:00:00.000Z" }),
    ...(evaluate === undefined ? {} : { evaluate }),
  });
}

const alignedRows = (dates: readonly string[]) => ZSCORE_FORWARD_SYMBOLS.flatMap((symbol) => dates.map((date) => row(symbol, date)));

async function fileHashes(): Promise<Readonly<Record<string, string>>> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort();
  return Object.fromEntries(await Promise.all(files.map(async (file) => [
    relative(root, file), createHash("sha256").update(await readFile(file)).digest("hex"),
  ])));
}

/** Runs the CLI in both formats and proves neither touched a file or the network. */
async function run(...args: string[]) {
  const before = await fileHashes();
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network is not allowed"));
  const text = await runPaperStatusCli(args, { projectRoot: root });
  const json = await runPaperStatusCli([...args, "--json"], { projectRoot: root });
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(await fileHashes()).toEqual(before);
  expect(json.exitCode).toBe(text.exitCode);
  const report = JSON.parse(json.stdout) as PaperStatusReport & { readonly error?: string };
  expect(report.exitCode).toBe(text.exitCode);
  return { exitCode: text.exitCode, text: text.stdout, stderr: text.stderr, report };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mms-paper-status-"));
  for (const path of FROZEN_FILES) {
    const target = resolve(root, path);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(resolve(process.cwd(), path), target);
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe("paper:status", () => {
  it("reports the 2026-10-02 evidence as of 2026-12-25", async () => {
    await writeEvidence(alignedRows(TWO_DAYS));
    const { exitCode, text, report } = await run("--as-of", "2026-12-25");

    expect(exitCode).toBe(3);
    expect(report).toMatchObject({
      verdict: "STALE_DATA",
      data: { latestCompleteDate: "2026-10-02", weekdayLag: 60, stale: true, datesAligned: true },
      requirements: { minimumCompletedTrades: 12, minimumSymbolsWithCompletedTrades: 3 },
      strategies: [
        { key: "frozenChallenger", lookback: 40, completedTrades: 0, symbolsWithCompletedTrades: 0, winRate: null },
        { key: "legacyReference", lookback: 20, completedTrades: 0, symbolsWithCompletedTrades: 0, winRate: null },
      ],
      nextCommand: "npm run paper:update-forward-evidence",
    });
    expect(report.data.perSymbol.map(({ tradingDays }) => tradingDays)).toEqual([36, 36, 36, 36]);
    expect(report.strategies.map(({ warmup }) => warmup.map(({ tradingDaysRemaining }) => tradingDaysRemaining)))
      .toEqual([[4, 4, 4, 4], [0, 0, 0, 0]]);
    expect(text).toBe([
      "結論：還不能下結論：資料已過期、新策略還沒暖身完、完成交易不足。",
      "資料：最後日期 2026-10-02，到 2026-12-25 落後 60 個平日（超過 5 個算過期；平日含國定假日，沒有扣除）",
      "前瞻交易日：0056、2317、2330、2454 各有 36 天",
      "新策略：完成交易 0/12，有交易的標的 0/3，勝率無法計算（還沒有完成交易）；每檔還差 4 個交易日才可能出訊號（需 40 個交易日）",
      "舊策略：完成交易 0/12，有交易的標的 0/3，勝率無法計算（還沒有完成交易）；已暖身完（需 20 個交易日）",
      "歷史回測（扣成本）：新策略賠 854.16 元（136 筆）、舊策略賠 4079.66 元（135 筆）；再計入最低手續費 20 元：新策略賠 5788.09 元、舊策略賠 8790.54 元",
      "前瞻資格：新策略、舊策略是檢定前就開始，歷史上賠錢",
      "候選 trend-sma-60-every-20-volfilter-on：分不出是不是運氣：比同曝險持有多賺 908.04 元，12 個候選都沒有優勢時，挑最好的那個也有 83.1% 的機會做到（5% 以下才算過關）。",
      "需要多少天：照目前的優勢大小，只看這一個候選也要約 1,688,746 個交易日（約 6,755 年）才有八成機會分辨出來。",
      "建議：不進前瞻觀察。",
      "下一步：npm run paper:update-forward-evidence（更新資料，會連網並寫入新批次）",
      "",
    ].join("\n"));
  });

  it.each([
    {
      name: "fresh and sufficient, challenger better",
      dates: SIX_DAYS, evaluate: withTrades(LOW, HIGH), asOf: "2026-10-08", exitCode: 0,
      text: ["可以下結論：依既定規則，新策略的勝率優於舊策略", "落後 0 個平日", "完成交易 12/12", "標的 4/3", "勝率 91.7%"],
    },
    {
      name: "fresh and sufficient, challenger not better",
      dates: SIX_DAYS, evaluate: withTrades(HIGH, LOW), asOf: "2026-10-08", exitCode: 0,
      text: ["可以下結論：依既定規則，新策略的勝率沒有優於舊策略", "勝率 33.3%"],
    },
    {
      name: "fresh at the exact lag limit, still warming up",
      dates: TWO_DAYS, evaluate: undefined, asOf: "2026-10-09", exitCode: 2,
      text: ["新策略還沒暖身完、完成交易不足", "落後 5 個平日", "還差 4 個交易日"],
    },
    {
      name: "one weekday past the limit, stale outranks insufficient",
      dates: TWO_DAYS, evaluate: undefined, asOf: "2026-10-12", exitCode: 3,
      text: ["資料已過期、新策略還沒暖身完、完成交易不足", "落後 6 個平日"],
    },
    {
      name: "first evidence only, six days short of warmup",
      dates: [], evaluate: undefined, asOf: "2026-09-30", exitCode: 2,
      text: ["各有 34 天", "還差 6 個交易日", "下一個交易日收盤後再更新資料"],
    },
    {
      name: "warmed up without a completed trade",
      dates: SIX_DAYS, evaluate: undefined, asOf: "2026-10-08", exitCode: 2,
      text: ["還不能下結論：完成交易不足。", "已暖身完（需 40 個交易日）", "完成交易 0/12", "勝率無法計算"],
    },
    {
      name: "enough trades in too few symbols",
      dates: SIX_DAYS, evaluate: withTrades(LOW, TWO_SYMBOLS), asOf: "2026-10-08", exitCode: 2,
      text: ["還不能下結論：完成交易不足。", "完成交易 12/12，有交易的標的 2/3"],
    },
    {
      name: "only the challenger is sufficient; a real 0% win rate is still shown",
      dates: SIX_DAYS, evaluate: withTrades(ONE_LOSS, HIGH), asOf: "2026-10-08", exitCode: 2,
      text: ["還不能下結論：完成交易不足。", "舊策略：完成交易 1/12，有交易的標的 1/3，勝率 0.0%"],
    },
    {
      name: "sufficient but stale",
      dates: SIX_DAYS, evaluate: withTrades(LOW, HIGH), asOf: "2026-10-30", exitCode: 3,
      text: ["還不能下結論：完成交易已達門檻，但資料已過期"],
    },
  ])("$name", async ({ dates, evaluate, asOf, exitCode, text }) => {
    await writeEvidence(alignedRows(dates), evaluate);
    const result = await run("--as-of", asOf);
    expect(result.exitCode).toBe(exitCode);
    for (const expected of text) expect(result.text).toContain(expected);
    if (result.report.strategies.every(({ completedTrades }) => completedTrades === 0)) {
      // The candidate's luck-check line quotes a probability; no other line may show a percentage.
      expect(result.text.split("\n").filter((line) => !line.startsWith("候選 ")).join("\n")).not.toMatch(/\d%/);
    }
    expect(result.stderr).toBe("");
  });

  it.each([
    { name: "within the limit", asOf: "2026-10-06", lag: 4, exitCode: 2 },
    { name: "past the limit only for the slowest symbol", asOf: "2026-10-08", lag: 6, exitCode: 3 },
  ])("measures misaligned symbols from the slowest one: $name", async ({ asOf, lag, exitCode }) => {
    await writeEvidence([
      ...["0056", "2317", "2330"].flatMap((symbol) => TWO_DAYS.map((date) => row(symbol, date))),
    ]);
    const { exitCode: actual, text, report } = await run("--as-of", asOf);
    expect(actual).toBe(exitCode);
    expect(report.data).toMatchObject({
      latestCompleteDate: "2026-09-30", newestDate: "2026-10-02", datesAligned: false, weekdayLag: lag,
    });
    expect(text).toContain("各檔最後日期不一致，以最舊的為準。0056、2317、2330 各到 2026-10-02；2454 到 2026-09-30");
    expect(text).toContain("前瞻交易日：0056、2317、2330 各有 36 天；2454 有 34 天");
    expect(text).toContain("0056、2317、2330 各還差 4 個交易日；2454 還差 6 個交易日才可能出訊號");
  });

  const batchFiles = [`${FIRST_BATCH}/forward.csv`, `${FIRST_BATCH}/provenance.json`];
  const everyFile = [FORWARD_EVIDENCE_STATUS_PATH, ...FROZEN_FILES, ...batchFiles];
  it.each(everyFile)("fails closed when %s is missing", async (path) => {
    await writeEvidence(alignedRows(TWO_DAYS));
    await rm(resolve(root, path));
    const { exitCode, text, stderr, report } = await run("--as-of", "2026-10-05");
    expect(exitCode).toBe(1);
    expect(text).toBe("");
    expect(stderr).toContain(`找不到檔案 ${path}`);
    expect(report).toMatchObject({ verdict: "READ_ERROR", error: `找不到檔案 ${path}` });
  });

  it.each(everyFile.filter((path) => path.endsWith(".json")))("fails closed when %s is broken JSON", async (path) => {
    await writeEvidence(alignedRows(TWO_DAYS));
    await writeFile(resolve(root, path), "{ broken");
    const { exitCode, stderr, report } = await run("--as-of", "2026-10-05");
    expect(exitCode).toBe(1);
    expect(stderr).toContain(`${path} is not valid JSON`);
    expect(report.verdict).toBe("READ_ERROR");
  });

  it.each([
    ["older than the batches", (status: string) => status.replace('"latestForwardDate": "2026-10-02"', '"latestForwardDate": "2026-10-01"'), /對不上/],
    ["computed from other bytes", (status: string) => status.replace(/"sha256": "[a-f0-9]{4}/g, '"sha256": "0000'), /對不上/],
    ["claiming sufficiency it lacks", (status: string) => status.replace('"sufficient": false', '"sufficient": true'), /do not reconcile/],
    ["with a non-numeric threshold", (status: string) => status.replace('"minimumAggregateCompletedTrades": 12', '"minimumAggregateCompletedTrades": "12"'), /minimumAggregateCompletedTrades/],
    ["for another strategy", (status: string) => status.replace('"candidateId": "lookback-40', '"candidateId": "lookback-41'), /does not match the frozen strategy/],
    ["with an unsupported improvement", (status: string) => status.replace('"NOT_EVALUABLE"', '"YES"'), /tradingWinRateImprovement/],
  ] as const)("fails closed on a status file %s", async (_name, tamper, message) => {
    await writeEvidence(alignedRows(TWO_DAYS));
    const path = resolve(root, FORWARD_EVIDENCE_STATUS_PATH);
    const original = await readFile(path, "utf8");
    const changed = tamper(original);
    expect(changed).not.toBe(original);
    await writeFile(path, changed);
    const { exitCode, stderr } = await run("--as-of", "2026-10-05");
    expect(exitCode).toBe(1);
    expect(stderr).toMatch(message);
  });

  it.each([
    {
      name: "profit, and a loss once the minimum commission is counted",
      change: { completedTradeCount: 3, frozenCost: { netPnl: "0.05" }, paperCostModelV2: { netPnl: "-119.95" } },
      text: "新策略賺 0.05 元（3 筆）、舊策略賠 4079.66 元（135 筆）；再計入最低手續費 20 元：新策略賠 119.95 元、",
    },
    {
      name: "exactly 0",
      change: { frozenCost: { netPnl: "0.00" } },
      text: "新策略不賺不賠（136 筆）、",
    },
    {
      name: "no completed trade",
      change: { completedTradeCount: 0, frozenCost: { netPnl: "0.00" }, paperCostModelV2: { netPnl: "0.00" } },
      text: "新策略沒有完成交易、舊策略賠 4079.66 元（135 筆）；再計入最低手續費 20 元：舊策略賠",
    },
    { name: "another strategy's history", change: { candidateId: "lookback-41" }, error: /does not match the frozen strategy/ },
    { name: "an unreadable amount", change: { frozenCost: { netPnl: -854.16 } }, error: /two decimals/ },
    { name: "a missing strategy", change: { key: "other" }, error: /forwardStrategyHistory.frozenChallenger/ },
  ])("shows the historical result in one line: $name", async ({ change, text, error }) => {
    await writeEvidence(alignedRows(TWO_DAYS));
    const path = resolve(root, COST_GATED_RESULT_PATH);
    const result = JSON.parse(await readFile(path, "utf8")) as { forwardStrategyHistory: { strategies: object[] } };
    Object.assign(result.forwardStrategyHistory.strategies[0]!, change);
    await writeFile(path, JSON.stringify(result));
    const actual = await run("--as-of", "2026-10-05");
    expect(actual.exitCode).toBe(error === undefined ? 2 : 1);
    if (error === undefined) expect(actual.text).toContain(`\n歷史回測（扣成本）：${text}`);
    else expect(actual.stderr).toMatch(error);
  });

  it.each([
    {
      name: "an advantage that passed", change: { pValue: 0.012, status: "PASSED", excess: "40000.00" }, days: 900,
      text: [
        "分得出不是運氣：比同曝險持有多賺 40000.00 元，12 個候選都沒有優勢時，挑最好的那個只有 1.2% 的機會做到",
        "約 900 個交易日（約 3.6 年）", "建議：可以排進前瞻觀察。",
      ],
    },
    { name: "too few days", change: { pValue: null, status: "NOT_EVALUABLE" }, days: null, text: ["無法判斷是不是運氣：天數太少。", "看不到優勢，無法估計。", "建議：不進前瞻觀察。"] },
    { name: "a claimed pass its p-value does not support", change: { status: "PASSED" }, error: /does not match its own numbers/ },
    { name: "a claimed pass on a loss", change: { status: "PASSED", pValue: 0.01, excess: "-1.00" }, error: /does not match its own numbers/ },
    { name: "an impossible p-value", change: { pValue: 0 }, error: /not a probability/ },
    { name: "an unreadable amount", change: { excess: 908.04 }, error: /two decimals/ },
    { name: "another candidate", candidateId: "trend-sma-120-every-20-volfilter-on", error: /does not check the candidate selected/ },
  ])("shows the selected candidate's luck check: $name", async ({ change, days, candidateId, text, error }) => {
    await writeEvidence(alignedRows(TWO_DAYS));
    const path = resolve(root, LUCK_CHECK_RESULT_PATH);
    const result = JSON.parse(await readFile(path, "utf8")) as { candidateId: string; test: object; requiredDays: { thisCandidateOnly: unknown } };
    Object.assign(result.test, change);
    if (days !== undefined) result.requiredDays.thisCandidateOnly = days;
    if (candidateId !== undefined) result.candidateId = candidateId;
    await writeFile(path, JSON.stringify(result));
    const actual = await run("--as-of", "2026-10-05");
    expect(actual.exitCode).toBe(error === undefined ? 2 : 1);
    if (error !== undefined) expect(actual.stderr).toMatch(error);
    for (const expected of text ?? []) expect(actual.text).toContain(expected);
  });

  it("repeats the conclusions stored in the checked-in result", async () => {
    const result = JSON.parse(await readFile(resolve(process.cwd(), LUCK_CHECK_RESULT_PATH), "utf8")) as Parameters<typeof luckCheckConclusions>[0] & { conclusions: string[] };
    expect(luckCheckConclusions(result)).toEqual(result.conclusions);
  });

  it.each([
    [["--as-of"]], [["--as-of", "2026-02-30"]], [["--as-of", "20261225"]], [["--as-of="]],
    [["--as-of", "2026-12-25", "--as-of", "2026-12-26"]], [["--symbol", "0050"]],
    [["--as-of", "2026-10-01"]],
  ])("rejects unusable arguments %j", async (args) => {
    await writeEvidence(alignedRows(TWO_DAYS));
    expect((await run(...args)).exitCode).toBe(1);
  });

  it("uses the given current date when --as-of is absent", async () => {
    await writeEvidence(alignedRows(TWO_DAYS));
    const result = await runPaperStatusCli(["--json"], { projectRoot: root, today: "2026-10-05" });
    expect(JSON.parse(result.stdout)).toMatchObject({ asOf: "2026-10-05", exitCode: 2, data: { weekdayLag: 1 } });
  });
});

describe("countWeekdaysAfter", () => {
  it.each([
    ["2026-10-02", "2026-10-02", 0],
    ["2026-10-02", "2026-10-04", 0],
    ["2026-10-02", "2026-10-05", 1],
    ["2026-10-03", "2026-10-11", 5],
    ["2026-10-02", "2026-10-09", MAX_FRESH_WEEKDAY_LAG],
    ["2026-10-02", "2026-12-25", 60],
    ["2026-12-31", "2027-01-04", 2],
  ])("counts %s to %s as %i", (from, to, expected) => {
    expect(countWeekdaysAfter(from, to)).toBe(expected);
  });

  it("rejects a reversed range", () => {
    expect(() => countWeekdaysAfter("2026-10-05", "2026-10-02")).toThrow(/invalid weekday range/);
  });
});
