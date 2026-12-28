import { readFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { stderr, stdout } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  asRecord,
  FORWARD_EVIDENCE_STATUS_PATH,
  loadForwardEvidenceState,
  parseJsonRecord,
  validDate,
} from "./forwardEvidenceAccumulator.js";
import { STARTED_BEFORE_LUCK_CHECK } from "./forwardStrategyAdmission.js";
import { taipeiDate } from "./zscoreCrossSymbolForwardEvaluator.js";

/** Selection result that also records how the strategies in forward observation did historically. */
export const COST_GATED_RESULT_PATH = "packages/paper-trading/cost-gated-selection-v1.json" as const;

/** Whether the selected candidate's historical advantage can be told from luck. */
export const LUCK_CHECK_RESULT_PATH = "packages/paper-trading/luck-check-v1.json" as const;

/** Data is stale once it trails the as-of date by more than this many weekdays. */
export const MAX_FRESH_WEEKDAY_LAG = 5;

export const PAPER_STATUS_EXIT_CODES = Object.freeze({
  CONCLUSIVE: 0,
  READ_ERROR: 1,
  INSUFFICIENT_EVIDENCE: 2,
  STALE_DATA: 3,
});

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const UPDATE_COMMAND = "npm run paper:update-forward-evidence";
const DETAIL_COMMAND = "npm run --silent paper:status -- --json";
const INSPECT_COMMAND = "git status --short data packages/paper-trading";
const DAY_MS = 86_400_000;

const STRATEGIES = Object.freeze([
  Object.freeze({ key: "frozenChallenger", label: "新策略" }),
  Object.freeze({ key: "legacyReference", label: "舊策略" }),
] as const);

type StrategyKey = (typeof STRATEGIES)[number]["key"];
type Verdict = Exclude<keyof typeof PAPER_STATUS_EXIT_CODES, "READ_ERROR">;
type Improvement = "YES" | "NO" | "NOT_EVALUABLE";

export type LuckCheckStatus = "PASSED" | "NOT_DISTINGUISHABLE_FROM_LUCK" | "NOT_EVALUABLE";

export interface LuckCheckHeadline {
  readonly candidateId: string;
  readonly candidateCount: number;
  readonly test: {
    readonly status: LuckCheckStatus;
    /** TWD over same-exposure holding, summed over every evaluated day. */
    readonly excess: string;
    readonly pValue: number | null;
    readonly alpha: number;
  };
  readonly requiredDays: {
    /** Trading days needed when only this candidate is observed; null when it has no advantage. */
    readonly thisCandidateOnly: number | null;
  };
}

interface StrategyHistory {
  readonly completedTrades: number;
  /** Net P&L in TWD with the costs the frozen selection used. */
  readonly netPnl: string;
  /** The same trades priced with paperCostModelV2, which adds the 20 TWD minimum commission. */
  readonly netPnlWithMinimumCommission: string;
}

interface StrategyReport {
  readonly key: StrategyKey;
  readonly label: string;
  readonly candidateId: string;
  readonly lookback: number;
  readonly completedTrades: number;
  readonly symbolsWithCompletedTrades: number;
  readonly sufficient: boolean;
  /** null while there is no completed trade: an unknown rate is not a 0% rate. */
  readonly winRate: number | null;
  readonly warmup: readonly { readonly symbol: string; readonly tradingDaysRemaining: number }[];
  readonly history: StrategyHistory;
  /** Began forward observation before the luck check existed, so it carries no result file. */
  readonly startedBeforeLuckCheck: boolean;
}

export interface PaperStatusReport {
  readonly schemaVersion: 1;
  readonly verdict: Verdict;
  readonly exitCode: number;
  readonly asOf: string;
  readonly conclusion: string;
  readonly data: {
    /** Last date recorded for every symbol; the slowest symbol decides freshness. */
    readonly latestCompleteDate: string;
    readonly newestDate: string;
    readonly datesAligned: boolean;
    readonly weekdayLag: number;
    readonly maxFreshWeekdayLag: number;
    readonly stale: boolean;
    readonly holidaysExcluded: false;
    readonly perSymbol: readonly {
      readonly symbol: string;
      readonly tradingDays: number;
      readonly latestDate: string;
    }[];
  };
  readonly requirements: {
    readonly minimumCompletedTrades: number;
    readonly minimumSymbolsWithCompletedTrades: number;
  };
  readonly strategies: readonly StrategyReport[];
  readonly selectedCandidate: LuckCheckHeadline & { readonly conclusions: readonly string[] };
  readonly tradingWinRateImprovement: Improvement;
  readonly nextCommand: string;
  readonly nextStep: string;
}

class PaperStatusError extends Error {
  constructor(message: string, readonly nextCommand: string) {
    super(message);
  }
}

/** Monday-to-Friday days after `from`, through `to`. National holidays are not excluded. */
export function countWeekdaysAfter(from: string, to: string): number {
  if (!validDate(from) || !validDate(to) || from > to) throw new TypeError(`invalid weekday range: ${from} to ${to}`);
  const start = Date.parse(`${from}T00:00:00.000Z`);
  const days = Math.round((Date.parse(`${to}T00:00:00.000Z`) - start) / DAY_MS);
  let count = Math.floor(days / 7) * 5;
  for (let offset = days - (days % 7) + 1; offset <= days; offset += 1) {
    const weekday = new Date(start + offset * DAY_MS).getUTCDay();
    if (weekday !== 0 && weekday !== 6) count += 1;
  }
  return count;
}

function integer(value: unknown, label: string, minimum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw new TypeError(`${label} must be an integer of at least ${minimum}`);
  }
  return value;
}

async function readStatusArtifact(root: string): Promise<Record<string, unknown>> {
  const path = FORWARD_EVIDENCE_STATUS_PATH;
  let bytes: Uint8Array;
  try {
    bytes = await readFile(resolve(root, path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new PaperStatusError(`找不到檔案 ${path}`, UPDATE_COMMAND);
  }
  const status = parseJsonRecord(bytes, path);
  if (status["schemaVersion"] !== 1) throw new TypeError(`${path} has an unsupported schemaVersion`);
  return status;
}

async function readResult(root: string, path: string): Promise<Record<string, unknown>> {
  return parseJsonRecord(await readFile(resolve(root, path)), path);
}

/** Three lines: is it luck, how many days it would take, and whether it may enter forward observation. */
export function luckCheckConclusions({ candidateCount, test, requiredDays }: LuckCheckHeadline): readonly string[] {
  const { status, excess, pValue, alpha } = test;
  const days = requiredDays.thisCandidateOnly;
  const gain = excess.startsWith("-") ? `少賺 ${excess.slice(1)} 元` : `多賺 ${excess} 元`;
  const years = days === null ? "" : days < 2_500 ? (days / 250).toFixed(1) : Math.round(days / 250).toLocaleString("en-US");
  const chance = pValue === null
    ? ""
    : `：比同曝險持有${gain}，${candidateCount} 個候選都沒有優勢時，挑最好的那個${status === "PASSED" ? "只" : "也"}有 ${(pValue * 100).toFixed(1)}% 的機會做到（${alpha * 100}% 以下才算過關）`;
  return Object.freeze([
    status === "PASSED"
      ? `分得出不是運氣${chance}。`
      : status === "NOT_EVALUABLE" ? "無法判斷是不是運氣：天數太少。" : `分不出是不是運氣${chance}。`,
    days === null
      ? "需要多少天：看不到優勢，無法估計。"
      : `需要多少天：照目前的優勢大小，只看這一個候選也要約 ${days.toLocaleString("en-US")} 個交易日（約 ${years} 年）才有八成機會分辨出來。`,
    status === "PASSED" ? "建議：可以排進前瞻觀察。" : "建議：不進前瞻觀察。",
  ]);
}

function readLuckCheck(result: Record<string, unknown>, selection: Record<string, unknown>): PaperStatusReport["selectedCandidate"] {
  const path = LUCK_CHECK_RESULT_PATH;
  const candidateId = result["candidateId"];
  if (typeof candidateId !== "string" || candidateId !== selection["selectedCandidateId"]) {
    throw new TypeError(`${path} does not check the candidate selected in ${COST_GATED_RESULT_PATH}`);
  }
  const test = asRecord(result["test"], `${path} test`);
  const { excess, pValue, alpha, status } = test;
  if (typeof excess !== "string" || !/^-?(?:0|[1-9]\d*)\.\d{2}$/.test(excess)) {
    throw new TypeError(`${path} test.excess must be a TWD amount with two decimals`);
  }
  if (typeof alpha !== "number" || (pValue !== null && !(typeof pValue === "number" && pValue > 0 && pValue <= 1))) {
    throw new TypeError(`${path} test.pValue is not a probability`);
  }
  const expected: LuckCheckStatus = pValue === null
    ? "NOT_EVALUABLE"
    : pValue <= alpha && !/^-|^0\.00$/.test(excess) ? "PASSED" : "NOT_DISTINGUISHABLE_FROM_LUCK";
  if (status !== expected) throw new TypeError(`${path} test.status does not match its own numbers`);
  const days = asRecord(result["requiredDays"], `${path} requiredDays`)["thisCandidateOnly"];
  const headline: LuckCheckHeadline = Object.freeze({
    candidateId,
    candidateCount: integer(result["candidateCount"], `${path} candidateCount`, 1),
    test: Object.freeze({ status: expected, excess, pValue: pValue as number | null, alpha }),
    requiredDays: Object.freeze({ thisCandidateOnly: days === null ? null : integer(days, `${path} requiredDays.thisCandidateOnly`, 1) }),
  });
  return Object.freeze({ ...headline, conclusions: luckCheckConclusions(headline) });
}

function strategyHistories(selection: Record<string, unknown>): (key: StrategyKey, candidateId: string) => StrategyHistory {
  const path = COST_GATED_RESULT_PATH;
  const recorded = asRecord(selection["forwardStrategyHistory"], `${path} forwardStrategyHistory`);
  const rows = Array.isArray(recorded["strategies"]) ? recorded["strategies"] as unknown[] : [];
  return (key, candidateId) => {
    const label = `${path} forwardStrategyHistory.${key}`;
    const row = asRecord(rows.find((value) => asRecord(value, label)["key"] === key), label);
    if (row["candidateId"] !== candidateId) throw new TypeError(`${label} does not match the frozen strategy`);
    const netPnl = (cost: string): string => {
      const value = asRecord(row[cost], `${label}.${cost}`)["netPnl"];
      if (typeof value !== "string" || !/^-?(?:0|[1-9]\d*)\.\d{2}$/.test(value)) {
        throw new TypeError(`${label}.${cost}.netPnl must be a TWD amount with two decimals`);
      }
      return value;
    };
    return Object.freeze({
      completedTrades: integer(row["completedTradeCount"], `${label}.completedTradeCount`, 0),
      netPnl: netPnl("frozenCost"),
      netPnlWithMinimumCommission: netPnl("paperCostModelV2"),
    });
  };
}

function conclusionFor(
  stale: boolean,
  strategies: readonly StrategyReport[],
  improvement: Improvement,
): string {
  const sufficient = strategies.every((strategy) => strategy.sufficient);
  if (sufficient && stale) return "還不能下結論：完成交易已達門檻，但資料已過期，要先更新資料。";
  if (sufficient) {
    if (improvement === "YES") return "可以下結論：依既定規則，新策略的勝率優於舊策略。";
    return "可以下結論：依既定規則，新策略的勝率沒有優於舊策略。";
  }
  const reasons = [
    ...(stale ? ["資料已過期"] : []),
    ...strategies
      .filter(({ warmup }) => warmup.some(({ tradingDaysRemaining }) => tradingDaysRemaining > 0))
      .map(({ label }) => `${label}還沒暖身完`),
    "完成交易不足",
  ];
  return `還不能下結論：${reasons.join("、")}。`;
}

export async function loadPaperStatusReport(options: {
  readonly asOf: string;
  readonly projectRoot?: string;
}): Promise<PaperStatusReport> {
  const root = resolve(options.projectRoot ?? PROJECT_ROOT);
  const state = await loadForwardEvidenceState(root);
  const status = await readStatusArtifact(root);
  const selection = await readResult(root, COST_GATED_RESULT_PATH);
  const historyOf = strategyHistories(selection);
  const selectedCandidate = readLuckCheck(await readResult(root, LUCK_CHECK_RESULT_PATH), selection);
  const label = FORWARD_EVIDENCE_STATUS_PATH;
  const recordedBatches = Array.isArray(status["batchHashes"])
    ? (status["batchHashes"] as unknown[]).map((raw) => {
      const batch = asRecord(raw, `${label} batchHashes`);
      const range = asRecord(batch["dateRange"], `${label} batchHashes.dateRange`);
      return [range["start"], range["end"], batch["sha256"]];
    })
    : null;
  const actualBatches = state.batchHashes.map(({ dateRange, sha256 }) => [dateRange.start, dateRange.end, sha256]);
  if (
    status["latestForwardDate"] !== state.latestForwardDate
    || JSON.stringify(recordedBatches) !== JSON.stringify(actualBatches)
  ) {
    throw new PaperStatusError(`${label} 和前瞻批次對不上，交易筆數不是用目前的資料算的`, UPDATE_COMMAND);
  }

  const sufficiency = asRecord(status["sufficiency"], `${label} sufficiency`);
  const requirements = Object.freeze({
    minimumCompletedTrades: integer(sufficiency["minimumAggregateCompletedTrades"], `${label} minimumAggregateCompletedTrades`, 1),
    minimumSymbolsWithCompletedTrades: integer(
      sufficiency["minimumSymbolsWithAtLeastOneCompletedTrade"],
      `${label} minimumSymbolsWithAtLeastOneCompletedTrade`,
      1,
    ),
  });
  const authorities = asRecord(status["strategyAuthorities"], `${label} strategyAuthorities`);
  const strategies = Object.freeze(STRATEGIES.map(({ key, label: name }): StrategyReport => {
    const frozen = state.strategies[key];
    if (asRecord(authorities[key], `${label} strategyAuthorities.${key}`)["candidateId"] !== frozen.candidateId) {
      throw new TypeError(`${label} strategyAuthorities.${key} does not match the frozen strategy`);
    }
    const counts = asRecord(sufficiency[key], `${label} sufficiency.${key}`);
    const completedTrades = integer(counts["aggregateCompletedTrades"], `${label} sufficiency.${key}.aggregateCompletedTrades`, 0);
    const symbolsWithCompletedTrades = integer(
      counts["symbolsWithCompletedTrades"],
      `${label} sufficiency.${key}.symbolsWithCompletedTrades`,
      0,
    );
    const aggregate = asRecord(asRecord(status[key], `${label} ${key}`)["aggregate"], `${label} ${key}.aggregate`);
    const wins = integer(aggregate["WIN"], `${label} ${key}.aggregate.WIN`, 0);
    const sufficient = completedTrades >= requirements.minimumCompletedTrades
      && symbolsWithCompletedTrades >= requirements.minimumSymbolsWithCompletedTrades;
    if (
      aggregate["completedTradeCount"] !== completedTrades
      || wins > completedTrades
      || symbolsWithCompletedTrades > Math.min(completedTrades, state.perSymbol.length)
      || counts["sufficient"] !== sufficient
    ) {
      throw new TypeError(`${label} ${key} trade counts do not reconcile`);
    }
    return Object.freeze({
      key,
      label: name,
      candidateId: frozen.candidateId,
      lookback: frozen.lookback,
      completedTrades,
      symbolsWithCompletedTrades,
      sufficient,
      winRate: completedTrades === 0 ? null : wins / completedTrades,
      warmup: Object.freeze(state.perSymbol.map(({ symbol, tradingDays }) => Object.freeze({
        symbol,
        tradingDaysRemaining: Math.max(0, frozen.lookback - tradingDays),
      }))),
      history: historyOf(key, frozen.candidateId),
      startedBeforeLuckCheck: STARTED_BEFORE_LUCK_CHECK.has(frozen.candidateId),
    });
  }));
  const improvement = status["tradingWinRateImprovement"];
  const sufficient = strategies.every((strategy) => strategy.sufficient);
  if (sufficient ? improvement !== "YES" && improvement !== "NO" : improvement !== "NOT_EVALUABLE") {
    throw new TypeError(`${label} tradingWinRateImprovement does not match its evidence`);
  }

  const latestDates = state.perSymbol.map(({ latestDate }) => latestDate).sort();
  const latestCompleteDate = latestDates[0]!;
  if (options.asOf < state.latestForwardDate) {
    throw new PaperStatusError(
      `基準日 ${options.asOf} 早於資料最後日期 ${state.latestForwardDate}，請改用較晚的 --as-of`,
      "npm run paper:status",
    );
  }
  const weekdayLag = countWeekdaysAfter(latestCompleteDate, options.asOf);
  const stale = weekdayLag > MAX_FRESH_WEEKDAY_LAG;
  const verdict: Verdict = stale ? "STALE_DATA" : sufficient ? "CONCLUSIVE" : "INSUFFICIENT_EVIDENCE";
  const nextCommand = verdict === "CONCLUSIVE" ? DETAIL_COMMAND : UPDATE_COMMAND;
  const nextStep = verdict === "CONCLUSIVE"
    ? "看完整數字"
    : weekdayLag === 0
      ? "下一個交易日收盤後再更新資料，會連網並寫入新批次"
      : "更新資料，會連網並寫入新批次";
  return Object.freeze({
    schemaVersion: 1,
    verdict,
    exitCode: PAPER_STATUS_EXIT_CODES[verdict],
    asOf: options.asOf,
    conclusion: conclusionFor(stale, strategies, improvement as Improvement),
    data: Object.freeze({
      latestCompleteDate,
      newestDate: state.latestForwardDate,
      datesAligned: latestCompleteDate === latestDates.at(-1),
      weekdayLag,
      maxFreshWeekdayLag: MAX_FRESH_WEEKDAY_LAG,
      stale,
      holidaysExcluded: false,
      perSymbol: state.perSymbol,
    }),
    requirements,
    strategies,
    selectedCandidate,
    tradingWinRateImprovement: improvement as Improvement,
    nextCommand,
    nextStep,
  });
}

/** Joins symbols that share a value: "0056、2317 各有 36 天；2330 有 34 天". */
function groupSymbols<T extends { readonly symbol: string }>(items: readonly T[], describe: (item: T) => string): string {
  const groups = new Map<string, string[]>();
  for (const item of items) {
    const text = describe(item);
    groups.set(text, [...(groups.get(text) ?? []), item.symbol]);
  }
  return [...groups].map(([text, symbols]) => `${symbols.join("、")} ${symbols.length > 1 ? "各" : ""}${text}`).join("；");
}

function warmupText({ lookback, warmup }: StrategyReport): string {
  if (warmup.every(({ tradingDaysRemaining }) => tradingDaysRemaining === 0)) return `已暖身完（需 ${lookback} 個交易日）`;
  const remaining = new Set(warmup.map(({ tradingDaysRemaining }) => tradingDaysRemaining));
  const text = remaining.size === 1
    ? `每檔還差 ${warmup[0]!.tradingDaysRemaining} 個交易日`
    : groupSymbols(warmup, ({ tradingDaysRemaining }) => (
      tradingDaysRemaining === 0 ? "已暖身完" : `還差 ${tradingDaysRemaining} 個交易日`
    ));
  return `${text}才可能出訊號（需 ${lookback} 個交易日）`;
}

function profitText(netPnl: string): string {
  if (/^-?0\.00$/.test(netPnl)) return "不賺不賠";
  return netPnl.startsWith("-") ? `賠 ${netPnl.slice(1)} 元` : `賺 ${netPnl} 元`;
}

function historyText(strategies: readonly StrategyReport[]): string {
  const recorded = strategies.map(({ label, history }) => (
    history.completedTrades === 0 ? `${label}沒有完成交易` : `${label}${profitText(history.netPnl)}（${history.completedTrades} 筆）`
  ));
  const traded = strategies.filter(({ history }) => history.completedTrades > 0);
  const repriced = traded.map(({ label, history }) => `${label}${profitText(history.netPnlWithMinimumCommission)}`);
  return `歷史回測（扣成本）：${recorded.join("、")}`
    + (repriced.length === 0 ? "" : `；再計入最低手續費 20 元：${repriced.join("、")}`);
}

/** "新策略、舊策略是檢定前就開始，歷史上賠錢", grouping strategies that share a description. */
function admissionText(strategies: readonly StrategyReport[]): string {
  const groups = new Map<string, string[]>();
  for (const { label, history, startedBeforeLuckCheck } of strategies) {
    const result = history.completedTrades === 0 || /^-?0\.00$/.test(history.netPnl)
      ? "沒有賺賠"
      : history.netPnl.startsWith("-") ? "賠錢" : "賺錢";
    const text = `${startedBeforeLuckCheck ? "檢定前就開始" : "已附檢定結果"}，歷史上${result}`;
    groups.set(text, [...(groups.get(text) ?? []), label]);
  }
  return `前瞻資格：${[...groups].map(([text, labels]) => `${labels.join("、")}是${text}`).join("；")}`;
}

export function formatPaperStatusReport(report: PaperStatusReport): string {
  const { data, requirements } = report;
  const lines = [
    `結論：${report.conclusion}`,
    `資料：最後日期 ${data.latestCompleteDate}，到 ${report.asOf} 落後 ${data.weekdayLag} 個平日`
      + `（超過 ${data.maxFreshWeekdayLag} 個算過期；平日含國定假日，沒有扣除）`,
  ];
  if (!data.datesAligned) {
    lines.push(`注意：各檔最後日期不一致，以最舊的為準。${groupSymbols(data.perSymbol, ({ latestDate }) => `到 ${latestDate}`)}`);
  }
  lines.push(`前瞻交易日：${groupSymbols(data.perSymbol, ({ tradingDays }) => `有 ${tradingDays} 天`)}`);
  for (const strategy of report.strategies) {
    const winRate = strategy.winRate === null ? "無法計算（還沒有完成交易）" : `${(strategy.winRate * 100).toFixed(1)}%`;
    lines.push(
      `${strategy.label}：完成交易 ${strategy.completedTrades}/${requirements.minimumCompletedTrades}`
        + `，有交易的標的 ${strategy.symbolsWithCompletedTrades}/${requirements.minimumSymbolsWithCompletedTrades}`
        + `，勝率${strategy.winRate === null ? "" : " "}${winRate}；${warmupText(strategy)}`,
    );
  }
  lines.push(historyText(report.strategies));
  lines.push(admissionText(report.strategies));
  lines.push(`候選 ${report.selectedCandidate.candidateId}：${report.selectedCandidate.conclusions[0]!}`);
  lines.push(...report.selectedCandidate.conclusions.slice(1));
  lines.push(`下一步：${report.nextCommand}（${report.nextStep}）`);
  return `${lines.join("\n")}\n`;
}

export function parsePaperStatusArgs(args: readonly string[]): { readonly json: boolean; readonly asOf: string | null } {
  let json = false;
  let asOf: string | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === "--json") {
      json = true;
    } else if (argument === "--as-of" || argument.startsWith("--as-of=")) {
      const value = argument === "--as-of" ? args[index += 1] : argument.slice("--as-of=".length);
      if (asOf !== null || !validDate(value)) {
        throw new PaperStatusError("--as-of 要給一個有效日期，格式是 YYYY-MM-DD", "npm run paper:status -- --as-of YYYY-MM-DD");
      }
      asOf = value;
    } else {
      throw new PaperStatusError(`不支援的參數 ${argument}，只支援 --json 和 --as-of YYYY-MM-DD`, "npm run paper:status");
    }
  }
  return Object.freeze({ json, asOf });
}

function describeError(error: unknown, root: string): { readonly message: string; readonly nextCommand: string } {
  if (error instanceof PaperStatusError) return { message: error.message, nextCommand: error.nextCommand };
  const { code, path } = error as NodeJS.ErrnoException;
  if (code !== undefined && path !== undefined) {
    const file = relative(root, path);
    return { message: code === "ENOENT" ? `找不到檔案 ${file}` : `無法讀取 ${file}（${code}）`, nextCommand: INSPECT_COMMAND };
  }
  return { message: error instanceof Error ? error.message : "unknown error", nextCommand: INSPECT_COMMAND };
}

/** Reads checked-in evidence only: no network access and no file writes. */
export async function runPaperStatusCli(
  args: readonly string[],
  options: { readonly projectRoot?: string; readonly today?: string } = {},
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const root = resolve(options.projectRoot ?? PROJECT_ROOT);
  try {
    const { json, asOf } = parsePaperStatusArgs(args);
    const report = await loadPaperStatusReport({ asOf: asOf ?? options.today ?? taipeiDate(), projectRoot: root });
    return Object.freeze({
      exitCode: report.exitCode,
      stdout: json ? `${JSON.stringify(report, null, 2)}\n` : formatPaperStatusReport(report),
      stderr: "",
    });
  } catch (error) {
    const { message, nextCommand } = describeError(error, root);
    const exitCode = PAPER_STATUS_EXIT_CODES.READ_ERROR;
    return Object.freeze({
      exitCode,
      stdout: args.includes("--json")
        ? `${JSON.stringify({ schemaVersion: 1, verdict: "READ_ERROR", exitCode, error: message, nextCommand }, null, 2)}\n`
        : "",
      stderr: `結論：讀取失敗，無法判斷。\n原因：${message}\n下一步：${nextCommand}\n`,
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void runPaperStatusCli(process.argv.slice(2)).then((result) => {
    stdout.write(result.stdout);
    stderr.write(result.stderr);
    process.exitCode = result.exitCode;
  });
}
