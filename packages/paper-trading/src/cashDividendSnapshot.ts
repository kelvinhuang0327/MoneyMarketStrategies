import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { stderr, stdout } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readPinned } from "./costGatedSelection.js";
import { asRecord, parseJsonRecord } from "./forwardEvidenceAccumulator.js";

export const CASH_DIVIDEND_PROTOCOL_PATH = "packages/paper-trading/cash-dividend-comparison-protocol-v1.json" as const;
/** Pins the protocol committed before any dividend code existed. Changing the rules requires a v2 protocol. */
export const CASH_DIVIDEND_PROTOCOL_SHA256 = "25660132b3de41abe8cfc6dd687c792ddf2d143c1aa3d96373c1d3bd429311db" as const;

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const ARTIFACT_ID = "twse-ex-dividend-v1";
const REQUEST_PAUSE_MS = 3_500;
const MAX_REQUEST_MS = 30_000;
const MICRO_PER_MINOR = 10_000n;

export interface CashDividendProtocol {
  readonly selectionResultPath: string;
  readonly selectionResultSha256: string;
  readonly symbols: readonly string[];
  readonly startDate: string;
  readonly cutoffDate: string;
  readonly endpoint: string;
  readonly snapshotPath: string;
}

/** STOCK covers stock dividends and rights issues: recorded, never counted as cash. */
export type ExRightKind = "CASH" | "STOCK";

export interface ExRightEvent {
  readonly symbol: string;
  readonly exDate: string;
  readonly kind: ExRightKind;
  /** Pre-tax cash per raw share in millionths of a dollar; null for STOCK. */
  readonly cashPerShareMicroTwd: string | null;
  /** The exchange's close before the ex date, used to check the event against the price file. */
  readonly previousCloseMinor: string;
  readonly sourceUrl: string;
}

export interface DividendRequest {
  readonly url: string;
  readonly startDate: string;
  readonly endDate: string;
}

export interface DividendResponse extends DividendRequest {
  readonly fetchedAtUtc: string;
  readonly sha256: string;
  readonly rowCount: number;
}

export interface DividendSnapshot {
  readonly schemaVersion: 1;
  readonly artifactId: typeof ARTIFACT_ID;
  readonly startDate: string;
  readonly endDate: string;
  readonly symbols: readonly string[];
  readonly events: readonly ExRightEvent[];
  readonly eventsSha256: string;
  readonly responses: readonly DividendResponse[];
}

const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || value === "") throw new TypeError(`${label} must be a non-empty string`);
  return value;
}

function isoDate(value: unknown, label: string): string {
  const date = text(value, label);
  const timestamp = Date.parse(`${date}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== date) {
    throw new TypeError(`${label} is not a valid date: ${date}`);
  }
  return date;
}

export async function loadCashDividendProtocol(root: string): Promise<CashDividendProtocol> {
  const raw = parseJsonRecord(
    await readPinned(root, CASH_DIVIDEND_PROTOCOL_PATH, CASH_DIVIDEND_PROTOCOL_SHA256), CASH_DIVIDEND_PROTOCOL_PATH,
  );
  const comparison = asRecord(raw["comparison"], "protocol.comparison");
  const source = asRecord(raw["source"], "protocol.source");
  return Object.freeze({
    selectionResultPath: text(comparison["selectionResultPath"], "selectionResultPath"),
    selectionResultSha256: text(comparison["selectionResultSha256"], "selectionResultSha256"),
    symbols: Object.freeze([...(comparison["symbols"] as readonly string[])]),
    startDate: isoDate(comparison["startDate"], "startDate"),
    cutoffDate: isoDate(comparison["cutoffDate"], "cutoffDate"),
    endpoint: text(source["endpoint"], "endpoint"),
    snapshotPath: text(source["snapshotPath"], "snapshotPath"),
  });
}

/** One request per calendar year, from the start date to the cutoff and never past it. */
export function dividendRequests(
  { startDate, cutoffDate, endpoint }: Pick<CashDividendProtocol, "startDate" | "cutoffDate" | "endpoint">,
): readonly DividendRequest[] {
  const [first, last] = [startDate, cutoffDate].map((date) => Number(date.slice(0, 4))) as [number, number];
  return Array.from({ length: last - first + 1 }, (_, index) => {
    const year = first + index;
    const from = year === first ? startDate : `${year}-01-01`;
    const to = year === last ? cutoffDate : `${year}-12-31`;
    const compact = (date: string) => date.replaceAll("-", "");
    return { url: `${endpoint}?response=json&strDate=${compact(from)}&endDate=${compact(to)}`, startDate: from, endDate: to };
  });
}

function rocDates(value: string): readonly string[] {
  return [...value.matchAll(/(\d{2,3})年(\d{1,2})月(\d{1,2})日/g)].map(([, year, month, day]) => (
    isoDate(`${Number(year) + 1911}-${month!.padStart(2, "0")}-${day!.padStart(2, "0")}`, "TWT49U date")
  ));
}

/** Exact amount in millionths of a dollar. */
function micro(value: string, label: string): bigint {
  const match = /^(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,6}))?$/.exec(value);
  if (!match) throw new TypeError(`${label} is not an amount with at most six decimals: ${value}`);
  return BigInt(match[1]!.replaceAll(",", "")) * 1_000_000n + BigInt((match[2] ?? "").padEnd(6, "0"));
}

/** Reads the requested symbols from one TWT49U response. Anything unexpected stops the run. */
export function parseTwt49uResponse(
  payload: unknown,
  request: DividendRequest,
  symbols: readonly string[],
): { readonly rowCount: number; readonly events: readonly ExRightEvent[] } {
  const response = asRecord(payload, "TWT49U response");
  const { stat, title, fields, data } = response as Record<"stat" | "title" | "fields" | "data", unknown>;
  const received = `stat=${JSON.stringify(stat)}, title=${JSON.stringify(title)}, fields=${JSON.stringify(fields)}`;
  if (stat !== "OK" || !Array.isArray(fields) || !Array.isArray(data) || data.length === 0) {
    throw new TypeError(`TWT49U_FORMAT: ${request.startDate} 起的回應沒有預期的內容（${received}）`);
  }
  const range = typeof title === "string" ? rocDates(title) : [];
  if (range.length !== 2 || range[0] !== request.startDate || range[1] !== request.endDate) {
    throw new TypeError(`TWT49U_RANGE: 標題的起訖日不是查詢的 ${request.startDate} 至 ${request.endDate}（${received}）`);
  }
  const names = fields.map((field) => String(field).replace(/\s/g, ""));
  const column = (name: string) => {
    const index = names.indexOf(name);
    if (index < 0 || names.lastIndexOf(name) !== index) throw new TypeError(`TWT49U_FORMAT: 沒有唯一的欄位「${name}」（${received}）`);
    return index;
  };
  const columns = {
    date: column("資料日期"),
    symbol: column("股票代號"),
    previousClose: column("除權息前收盤價"),
    reference: column("除權息參考價"),
    value: column("權值+息值"),
    kind: column("權/息"),
  };
  const events = data.flatMap((row: unknown, index): readonly ExRightEvent[] => {
    if (!Array.isArray(row) || row.length !== fields.length) throw new TypeError(`TWT49U_FORMAT: 第 ${index + 1} 列的欄數不對`);
    const cell = (key: keyof typeof columns) => String(row[columns[key]]).trim();
    const dates = rocDates(cell("date"));
    const exDate = dates[0];
    if (dates.length !== 1 || exDate === undefined || exDate < request.startDate || exDate > request.endDate) {
      throw new TypeError(`TWT49U_RANGE: 第 ${index + 1} 列的日期 ${cell("date")} 不在查詢範圍內`);
    }
    const symbol = cell("symbol");
    if (!symbols.includes(symbol)) return [];
    const label = `${symbol} ${exDate}`;
    const previousClose = micro(cell("previousClose"), `${label} 除權息前收盤價`);
    if (previousClose <= 0n || previousClose % MICRO_PER_MINOR !== 0n) throw new TypeError(`TWT49U_FORMAT: ${label} 的除權息前收盤價不合理`);
    const event = {
      symbol, exDate, previousCloseMinor: (previousClose / MICRO_PER_MINOR).toString(), sourceUrl: request.url,
    };
    if (cell("kind") === "權") return [{ ...event, kind: "STOCK", cashPerShareMicroTwd: null }];
    if (cell("kind") !== "息") {
      throw new TypeError(`TWT49U_COMBINED: ${label} 標示為「${cell("kind")}」，無法從這張表確認現金股利是多少，需要另外查證`);
    }
    const cash = micro(cell("value"), `${label} 權值+息值`);
    const difference = previousClose - micro(cell("reference"), `${label} 除權息參考價`) - cash;
    if (cash <= 0n || difference > MICRO_PER_MINOR || difference < -MICRO_PER_MINOR) {
      throw new TypeError(`TWT49U_FORMAT: ${label} 的權值+息值 ${cell("value")} 和收盤價減參考價對不上`);
    }
    return [{ ...event, kind: "CASH", cashPerShareMicroTwd: cash.toString() }];
  });
  return { rowCount: data.length, events };
}

const eventOrder = ({ symbol, exDate, kind }: ExRightEvent) => `${symbol} ${exDate} ${kind}`;

function assertDistinct(events: readonly ExRightEvent[]): void {
  events.forEach((event, index) => {
    if (index > 0 && eventOrder(event) <= eventOrder(events[index - 1]!)) {
      throw new TypeError(`DIVIDEND_DUPLICATE: ${eventOrder(event)} 重複或沒有照順序`);
    }
  });
}

export function buildDividendSnapshot(
  protocol: CashDividendProtocol,
  events: readonly ExRightEvent[],
  responses: readonly DividendResponse[],
): DividendSnapshot {
  const sorted = [...events].sort((left, right) => (eventOrder(left) < eventOrder(right) ? -1 : 1));
  assertDistinct(sorted);
  return {
    schemaVersion: 1,
    artifactId: ARTIFACT_ID,
    startDate: protocol.startDate,
    endDate: protocol.cutoffDate,
    symbols: protocol.symbols,
    events: sorted,
    eventsSha256: sha256(JSON.stringify(sorted)),
    responses,
  };
}

/** Accepts only a complete, untampered snapshot: every protocol symbol, the whole period, no duplicates. */
export function parseDividendSnapshot(raw: Record<string, unknown>, protocol: CashDividendProtocol): DividendSnapshot {
  if (raw["schemaVersion"] !== 1 || raw["artifactId"] !== ARTIFACT_ID) throw new TypeError("DIVIDEND_FILE: 不是這個版本的股利檔");
  const symbols = raw["symbols"];
  const missing = protocol.symbols.filter((symbol) => !Array.isArray(symbols) || !symbols.includes(symbol));
  if (missing.length > 0) throw new TypeError(`DIVIDEND_SYMBOL_MISSING: 股利檔沒有查過 ${missing.join("、")}`);
  if ((symbols as unknown[]).length !== protocol.symbols.length) throw new TypeError("DIVIDEND_FILE: 股利檔多了協議以外的標的");
  const requests = dividendRequests(protocol);
  const responses = raw["responses"];
  if (
    raw["startDate"] !== protocol.startDate || raw["endDate"] !== protocol.cutoffDate
    || !Array.isArray(responses) || responses.length !== requests.length
  ) {
    throw new TypeError(`DIVIDEND_RANGE: 股利檔沒有涵蓋 ${protocol.startDate} 至 ${protocol.cutoffDate}`);
  }
  requests.forEach(({ url, startDate, endDate }, index) => {
    const response = asRecord(responses[index], "dividend response");
    const fetchedAtUtc = text(response["fetchedAtUtc"], "fetchedAtUtc");
    if (response["url"] !== url || response["startDate"] !== startDate || response["endDate"] !== endDate) {
      throw new TypeError(`DIVIDEND_RANGE: 股利檔缺少 ${startDate} 至 ${endDate} 的查詢`);
    }
    if (
      !Number.isFinite(Date.parse(fetchedAtUtc)) || new Date(fetchedAtUtc).toISOString() !== fetchedAtUtc
      || !/^[a-f0-9]{64}$/.test(text(response["sha256"], "sha256"))
    ) {
      throw new TypeError(`DIVIDEND_FILE: ${startDate} 的查詢紀錄缺少抓取時間或雜湊`);
    }
  });
  if (!Array.isArray(raw["events"]) || sha256(JSON.stringify(raw["events"])) !== raw["eventsSha256"]) {
    throw new TypeError("DIVIDEND_HASH: 股利內容和檔案記錄的 SHA-256 不符");
  }
  for (const value of raw["events"] as readonly unknown[]) {
    const event = asRecord(value, "dividend event");
    const exDate = isoDate(event["exDate"], "exDate");
    const cash = event["cashPerShareMicroTwd"];
    const positive = (amount: unknown) => typeof amount === "string" && /^[1-9]\d*$/.test(amount);
    if (
      !protocol.symbols.includes(event["symbol"] as string)
      || event["sourceUrl"] !== requests.find(({ startDate, endDate }) => exDate >= startDate && exDate <= endDate)?.url
      || !positive(event["previousCloseMinor"])
      || !(event["kind"] === "CASH" ? positive(cash) : event["kind"] === "STOCK" && cash === null)
    ) {
      throw new TypeError(`DIVIDEND_FILE: ${String(event["symbol"])} ${exDate} 的內容不合格式`);
    }
  }
  assertDistinct(raw["events"] as readonly ExRightEvent[]);
  return raw as unknown as DividendSnapshot;
}

/** null means nobody has fetched the data yet; a broken file is an error, never "no data". */
export async function readDividendSnapshot(root: string, protocol: CashDividendProtocol): Promise<DividendSnapshot | null> {
  const bytes = await readFile(resolve(root, protocol.snapshotPath)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  return bytes === null ? null : parseDividendSnapshot(parseJsonRecord(bytes, protocol.snapshotPath), protocol);
}

async function requestTwse(url: string): Promise<Uint8Array> {
  const response = await fetch(url, {
    headers: { Accept: "application/json", "Accept-Language": "zh-TW,zh;q=0.9,en;q=0.8" },
    redirect: "manual",
    signal: AbortSignal.timeout(MAX_REQUEST_MS),
  });
  if (response.status !== 200) throw new Error(`TWSE_REQUEST_FAILED: 證交所回傳 HTTP ${response.status}，已停下，沒有重試`);
  return new Uint8Array(await response.arrayBuffer());
}

export interface FetchDividendOptions {
  readonly root?: string;
  readonly request?: (url: string) => Promise<Uint8Array>;
  readonly now?: () => Date;
  readonly pauseMs?: number;
}

/** Fetches every year, then writes one file. An existing valid file is kept as is, without any request. */
export async function fetchDividendSnapshot(
  { root = PROJECT_ROOT, request = requestTwse, now = () => new Date(), pauseMs = REQUEST_PAUSE_MS }: FetchDividendOptions = {},
): Promise<{ readonly status: "ALREADY_PRESENT" | "WRITTEN"; readonly snapshot: DividendSnapshot }> {
  const protocol = await loadCashDividendProtocol(root);
  const existing = await readDividendSnapshot(root, protocol);
  if (existing !== null) return { status: "ALREADY_PRESENT", snapshot: existing };
  const events: ExRightEvent[] = [];
  const responses: DividendResponse[] = [];
  for (const query of dividendRequests(protocol)) {
    if (responses.length > 0) await new Promise((done) => setTimeout(done, pauseMs));
    const bytes = await request(query.url);
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      throw new TypeError(`TWT49U_FORMAT: ${query.startDate} 起的回應不是 JSON`);
    }
    const parsed = parseTwt49uResponse(payload, query, protocol.symbols);
    events.push(...parsed.events);
    responses.push({ ...query, fetchedAtUtc: now().toISOString(), sha256: sha256(bytes), rowCount: parsed.rowCount });
  }
  const snapshot = buildDividendSnapshot(protocol, events, responses);
  const target = resolve(root, protocol.snapshotPath);
  const temporary = `${target}.${randomUUID()}.tmp`;
  await mkdir(dirname(target), { recursive: true });
  try {
    await writeFile(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    await rename(temporary, target);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
  return { status: "WRITTEN", snapshot };
}

async function main(args: readonly string[]): Promise<void> {
  if (args.length > 0) throw new TypeError("抓取指令不接受參數；標的和期間由協議決定");
  const { status, snapshot } = await fetchDividendSnapshot();
  const count = (symbol: string, kind: ExRightKind) => snapshot.events.filter((event) => event.symbol === symbol && event.kind === kind).length;
  stdout.write([
    status === "WRITTEN" ? "已抓取並存檔。" : "已經有股利檔，沒有連網，也沒有改檔。",
    ...snapshot.symbols.map((symbol) => `${symbol}：現金股利 ${count(symbol, "CASH")} 筆，股票股利或增資 ${count(symbol, "STOCK")} 筆`),
    "下一步：npm run paper:compare-dividends",
    "",
  ].join("\n"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void main(process.argv.slice(2)).catch((error: unknown) => {
    stderr.write(`paper:fetch-dividends: ${error instanceof Error ? error.message : "unknown error"}\n沒有寫入任何檔案。\n`);
    process.exitCode = 1;
  });
}
