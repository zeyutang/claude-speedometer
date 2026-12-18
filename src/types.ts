// Shared types and OTLP value helpers.

import {
  CostBasis,
  ModelRate,
  PriceTable,
  PricedCost,
  RequestTokens,
  emptyPriceTable,
  priceTurn,
} from "./pricing";

/** A flat attribute bag, merged from a log record's attributes and its
 *  resource attributes. Values are coerced to primitives. */
export type Attrs = Record<string, string | number | boolean>;

/** One Claude Code "interaction" = the api_request events that share a prompt.id
 *  *and* a model configuration (see {@link turnKey}). */
export interface Turn {
  promptId: string;

  // timing of the turn as a whole
  startMs: number; // wall-clock ms of first event (Date-derived, for "x ago")
  lastMs: number; // wall-clock ms of most recent event

  requests: number;

  // tokens (summed across the turn's API calls). inputTokens is Claude Code's
  // `input_tokens`, which counts only what follows a request's last cache
  // breakpoint, a few tokens once the conversation is cached. A request's
  // whole prompt is that plus the two cache fields.
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  /** Each request's own counts, recorded while the row is priced locally. A
   *  long-prompt tier is decided on the prompt of each request alone, which
   *  the sums above cannot recover, so a rate that has one prices the row
   *  request by request from these. A first-party row keeps none, Claude Code
   *  pricing its requests itself. */
  requestTokens?: RequestTokens[];
  /** The requests of Claude Code's WebSearch that this row took in while no
   *  web-search record named them, kept so that a record landing later can
   *  still take its request out of the row by id. Absent on a row that took
   *  in none. */
  searchRequests?: SearchRequest[];

  // timing (ms)
  totalDurationMs: number; // sum of per-request duration_ms (wall-clock, incl. retries)

  // Claude Code's own reported cost, summed, and accumulated only while
  // costBasis is "upstream". Anywhere else the reported figure is Claude Code's
  // guess at Anthropic's rate for a model it does not recognize, so it is
  // dropped at ingest rather than stored where something might later read it.
  costUsd: number;
  /** Where this row's requests went (normalized base URL), when it could be
   *  resolved. Stamped at ingest, because every input to it is current
   *  configuration: deriving it later would re-attribute old turns the moment
   *  the user switched providers. */
  endpoint?: string;
  /** Whether {@link costUsd} is authoritative or the row has to be priced from
   *  its token counts. Absent on snapshots written before cost attribution
   *  existed, which {@link priceTurn} reads as "upstream". */
  costBasis?: CostBasis;
  /** The rate that last priced this row, kept so the row still prices once no
   *  source this extension can read publishes one: a BYOK record lapses when
   *  the tool that wrote it exits, and a provider extension's rates when its
   *  window closes. Only ever taken from a rate matching the row's own
   *  endpoint and model, and dropped if the row is re-attributed, so it never
   *  prices a request at a rate that did not apply to it. Retained, and so
   *  reclaimed, with the row, which is as long as anything can re-price it. */
  lastRate?: ModelRate;
  /** The last cost this row was priced at locally. Superseded by
   *  {@link lastRate}, which also prices tokens that arrive after it is taken,
   *  but still written, because a build that predates the rate reads only this
   *  figure and may yet take over as leader from this state. Never written from
   *  an upstream figure: that one is Claude Code's, and memoizing it would
   *  survive the very reclassification that discards it. */
  lastPricedUsd?: number;

  // identity (part of the key; fixed when the turn is created)
  model?: string;
  effort?: string;
  /** Set on a row of web searches that a tool ran on Anthropic's API for this
   *  prompt, in place of the endpoint its session uses (see `./webSearches`).
   *  Anthropic billed them, so the row's endpoint is Anthropic's, its basis
   *  is "upstream", and its cost is what the tool recorded for each search,
   *  never Claude Code's figure, which prices a search as a request to the
   *  model the request named. Part of the key, so the row never shares a key
   *  with requests to the session's own endpoint. */
  webSearch?: WebSearches;
  /** Set on a row of auto mode checks that a tool ran on Anthropic's API for
   *  this prompt, its session's provider having no way to run Anthropic's
   *  server-side check (see `./autoModeChecks`). No event of Claude Code's
   *  reports them, each check being a request of the tool's own, so the row
   *  holds what the tool recorded: a request per check, with its tokens, billed
   *  by Anthropic at the cost recorded for it. Its endpoint is Anthropic's and
   *  its basis "upstream", it has no effort level, and it takes no request
   *  time, the record giving none. Part of the key, so the row never shares a
   *  key with requests Claude Code reported. */
  autoModeChecks?: AutoModeChecks;

  // context (last-write-wins; stable within a turn anyway)
  speed?: string;
  sessionId?: string;
  terminalType?: string;
  workspace?: string; // resolved from session.id -> transcript cwd
}

/** The searches a row of web searches holds (see {@link Turn.webSearch}). */
export interface WebSearches {
  /** Anthropic's id for each search's request, so that none is applied
   *  twice, whichever window reads its record. */
  requestIds: string[];
  /** How many searches those requests ran between them. */
  searches: number;
}

/** The checks a row of auto mode checks holds (see
 *  {@link Turn.autoModeChecks}). */
export interface AutoModeChecks {
  /** Each check's key (see `AutoModeCheck.key`), so that none is counted
   *  twice, whichever window reads its record. */
  keys: string[];
  /** How many of them the tool recorded no cost for. One is enough to leave
   *  the row without a figure, since a total missing it would read as
   *  complete. */
  unpriced: number;
}

/** One request of Claude Code's WebSearch, as the row that took it in holds
 *  it (see {@link Turn.searchRequests}): what it added to the row, so that
 *  taking it out leaves the row as if it had never arrived. */
export interface SearchRequest {
  /** The request's `request_id`. */
  id: string;
  /** Its four token counts. */
  tokens: RequestTokens;
  /** Its `duration_ms`. */
  durationMs: number;
  /** What it added to the row's `costUsd`, which is Claude Code's figure on an
   *  upstream row and nothing on one priced locally. */
  costUsd: number;
  /** Whether its counts are among the row's `requestTokens`. */
  recorded: boolean;
  /** When it was reported, in epoch ms. */
  atMs: number;
}

/**
 * Identity of one interaction: a prompt's API calls to a single model
 * configuration (model plus reasoning effort).
 *
 * Claude Code stamps every request it issues while a prompt is in flight with
 * that prompt's id, including calls it routes to a different model: at the start
 * of a session it asks Haiku to name the session, and that request carries the
 * first prompt's id. Keying on prompt.id alone would fold such a call into the
 * user's turn, adding its tokens to the turn's counts and relabelling the row
 * with whichever model happened to report last. Making the model configuration
 * part of the key gives each one its own row: the tokens land on the model that
 * produced them, and a row's Model | Effort label can never change once the row
 * exists.
 *
 * NUL separates the parts, a byte none of them can contain, so no two distinct
 * triples ever collide on one key. A row of web searches or of auto mode
 * checks adds a fourth part naming which, so it never shares a key with a row
 * whose three parts match its own.
 */
export function turnKey(
  t: Pick<
    Turn,
    "promptId" | "model" | "effort" | "webSearch" | "autoModeChecks"
  >
): string {
  const key = `${t.promptId}\u0000${t.model ?? ""}\u0000${t.effort ?? ""}`;
  const kind = t.webSearch ? "search" : t.autoModeChecks ? "check" : "";
  return kind ? `${key}\u0000${kind}` : key;
}

/** Read a single OTLP AnyValue into a JS primitive. */
export function readAnyValue(v: unknown): string | number | boolean | undefined {
  if (v == null || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  if ("stringValue" in o) return String(o.stringValue);
  if ("intValue" in o) return Number(o.intValue); // OTLP encodes int64 as string
  if ("doubleValue" in o) return Number(o.doubleValue);
  if ("boolValue" in o) return Boolean(o.boolValue);
  return undefined;
}

/** Turn an OTLP `attributes` array ([{key, value}]) into a flat bag. */
export function readAttributes(
  arr: unknown,
  into: Attrs = {}
): Attrs {
  if (!Array.isArray(arr)) return into;
  for (const kv of arr) {
    if (!kv || typeof kv !== "object") continue;
    const key = (kv as { key?: unknown }).key;
    if (typeof key !== "string") continue;
    const val = readAnyValue((kv as { value?: unknown }).value);
    if (val !== undefined) into[key] = val;
  }
  return into;
}

export function num(attrs: Attrs, key: string): number | undefined {
  const v = attrs[key];
  if (v === undefined) return undefined;
  const n = typeof v === "number" ? v : parseFloat(String(v));
  return Number.isFinite(n) ? n : undefined;
}

export function str(attrs: Attrs, key: string): string | undefined {
  const v = attrs[key];
  return v === undefined ? undefined : String(v);
}

/** A boolean attribute, which an exporter may also spell as the string "true"
 *  or "false". Any other value reads as absent. */
export function bool(attrs: Attrs, key: string): boolean | undefined {
  const v = attrs[key];
  if (v === true || v === "true") return true;
  if (v === false || v === "false") return false;
  return undefined;
}

/** Serializable shared state written by the leader, read by all windows. */
export interface Snapshot {
  // 2 adds the per-turn cost basis and the unpriced-day markers below, 3 the
  // remembered per-turn cost and the gateway-directory memory, 4 the remembered
  // per-turn rate, 5 the per-request counts and a rate's long-prompt tier, 6
  // the rows of web searches run on Anthropic's API and the WebSearch requests
  // a row keeps for a record that lands late, 7 the rows of auto mode checks
  // run on Anthropic's API. All are additions, so an older build still reads a
  // newer snapshot and a newer build an older one. Nothing gates on this
  // number, which is kept as a record.
  version: number;
  updatedMs: number;
  displayId?: string;
  turns: Turn[];
  // Running cost (USD) per UTC calendar day, keyed "YYYY-MM-DD". Banked as
  // events arrive and kept beyond the per-turn retention, so Today/Week/Month
  // totals stay accurate even after old turns are pruned.
  dailyCost?: Record<string, number>;
  // UTC days ("YYYY-MM-DD") whose banked total leaves out a turn that no rate,
  // current or remembered, could put a figure on. Such a turn contributes
  // nothing, so the day, and any window containing it, is a lower bound rather
  // than a total.
  unpricedDays?: string[];
  // Project directories whose traffic has been attributed anywhere other than
  // Anthropic, mapped to the epoch ms that was last seen. Persisted because it
  // has to outlive the turns that evidenced it: the gap it closes opens exactly
  // when the configuration naming the gateway has gone missing.
  gatewayWorkspaces?: Record<string, number>;
}

/** UTC calendar-day key ("YYYY-MM-DD") for an epoch-ms instant. */
export function utcDayKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** One window's spend. `lowerBound` marks a total that is missing the cost of
 *  at least one turn no rate could put a figure on, so it understates by an
 *  unknown amount rather than being merely approximate. */
export interface CostWindow {
  usd: number;
  lowerBound: boolean;
}

/** Cost (USD) summed over the day, the week (from Sunday), the month, and the
 *  whole of the preceding calendar month. */
export interface CostWindows {
  today: CostWindow;
  week: CostWindow;
  month: CostWindow;
  lastMonth: CostWindow;
}

/** Sum a daily-cost ledger into Today / This Week (Sunday-start) / This Month /
 *  Last Month, all in UTC. "YYYY-MM-DD" keys order lexically, so range checks
 *  are plain string comparisons. Last Month is the only closed window: bounded
 *  above by the first of this month, it stops growing once the month turns. */
export function costWindows(
  daily: Record<string, number> | undefined,
  unpricedDays: readonly string[] | undefined,
  nowMs: number
): CostWindows {
  const out: CostWindows = {
    today: { usd: 0, lowerBound: false },
    week: { usd: 0, lowerBound: false },
    month: { usd: 0, lowerBound: false },
    lastMonth: { usd: 0, lowerBound: false },
  };
  const unpriced = new Set(unpricedDays ?? []);
  // A day every one of whose turns went unpriced banks no dollars at all, so it
  // has no entry in the ledger and still has to reach its windows as a marker.
  const days = new Set([...Object.keys(daily ?? {}), ...unpriced]);
  if (days.size === 0) return out;
  const now = new Date(nowMs);
  const todayKey = utcDayKey(nowMs);
  const dow = now.getUTCDay(); // days since Sunday (0 = Sunday)
  // A day index below 1 rolls back into the previous month.
  const sundayMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() - dow
  );
  const sundayKey = utcDayKey(sundayMs);
  const monthKey = utcDayKey(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)
  );
  // Month index -1 rolls back into the previous December, so January needs no
  // special case.
  const lastMonthKey = utcDayKey(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)
  );
  const add = (w: CostWindow, usd: number, lowerBound: boolean): void => {
    w.usd += usd;
    if (lowerBound) w.lowerBound = true;
  };
  for (const key of days) {
    const usd = daily?.[key] ?? 0;
    const lb = unpriced.has(key);
    if (key === todayKey) add(out.today, usd, lb);
    if (key >= sundayKey) add(out.week, usd, lb);
    if (key >= monthKey) add(out.month, usd, lb);
    else if (key >= lastMonthKey) add(out.lastMonth, usd, lb);
  }
  return out;
}

/** The turn to display: the one whose {@link turnKey} is the current display id.
 *  A snapshot written before rows were keyed per model carries a bare prompt.id,
 *  so fall back to matching that, keeping the bar populated across an upgrade
 *  (and while a window still running the older build is the leader). */
export function selectLatest(
  turns: Turn[],
  displayId: string | undefined
): Turn | undefined {
  if (!displayId) return undefined;
  return (
    turns.find((t) => turnKey(t) === displayId) ??
    turns.find((t) => t.promptId === displayId)
  );
}

/** Most recent turns that produced output, newest first, with every row of auto
 *  mode checks among them: a check that produced none still ran, and its cost
 *  is in the totals. */
export function selectRecent(turns: Turn[], limit: number): Turn[] {
  return turns
    .filter((t) => t.outputTokens > 0 || t.autoModeChecks !== undefined)
    .sort((a, b) => b.lastMs - a.lastMs)
    .slice(0, limit);
}

/** Derived, display-ready figures for a turn. */
export interface TurnView {
  outputTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  /** Every prompt token the turn's requests sent, cache reads and writes
   *  included, of which {@link inputTokens} is the uncached part. Summed over
   *  requests like {@link outputTokens}, so context that each request reads
   *  again counts once per request. */
  totalInputTokens: number;
  totalTokens: number;

  totalMs: number;
  requests: number;

  totalTokPerSec: number;

  cost: PricedCost;
  endpoint?: string;
  costBasis?: CostBasis;
  /** On a row of web searches run on Anthropic's API (see
   *  {@link Turn.webSearch}), how many searches its requests ran. */
  webSearches?: number;
  /** On a row of auto mode checks run on Anthropic's API (see
   *  {@link Turn.autoModeChecks}), how many checks it holds, one request
   *  each. */
  autoModeChecks?: number;
  /** On such a row, how many of those checks the tool recorded no cost
   *  for. */
  unpricedChecks?: number;
  model?: string;
  speed?: string;
  effort?: string;
  sessionId?: string;
  terminalType?: string;
  workspace?: string;
  ageMs: number;
  lastMs: number; // wall-clock ms of the most recent event (for absolute time)
}

// Shared rather than built per call: a price table is only ever read, and this
// is the default on a function the recent-interactions list calls per row.
const NO_PRICES: PriceTable = emptyPriceTable();

/** `prices` is what turns a row Claude Code could not price into a figure. Omit
 *  it when only the non-cost fields are read, and every such row reads as
 *  unpriced. */
export function viewOf(
  t: Turn,
  nowMs: number,
  prices: PriceTable = NO_PRICES
): TurnView {
  const totalSec = t.totalDurationMs / 1000;
  return {
    outputTokens: t.outputTokens,
    inputTokens: t.inputTokens,
    cacheReadTokens: t.cacheReadTokens,
    cacheCreationTokens: t.cacheCreationTokens,
    totalInputTokens:
      t.inputTokens + t.cacheReadTokens + t.cacheCreationTokens,
    totalTokens:
      t.inputTokens +
      t.outputTokens +
      t.cacheReadTokens +
      t.cacheCreationTokens,
    totalMs: t.totalDurationMs,
    requests: t.requests,
    totalTokPerSec: totalSec > 0 ? t.outputTokens / totalSec : 0,
    cost: priceTurn(t, prices),
    endpoint: t.endpoint,
    costBasis: t.costBasis,
    webSearches: t.webSearch?.searches,
    autoModeChecks: t.autoModeChecks ? t.requests : undefined,
    unpricedChecks: t.autoModeChecks?.unpriced,
    model: t.model,
    speed: t.speed,
    effort: t.effort,
    sessionId: t.sessionId,
    terminalType: t.terminalType,
    workspace: t.workspace,
    ageMs: Math.max(0, nowMs - t.lastMs),
    lastMs: t.lastMs,
  };
}
