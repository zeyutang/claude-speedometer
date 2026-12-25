import { EventEmitter } from "events";
import {
  Attrs,
  AutoModeChecks,
  DaySplit,
  ROUNDING_USD,
  Snapshot,
  Turn,
  WebSearches,
  accountsForDay,
  addSplits,
  addToSplit,
  bankedSplits,
  bool,
  num,
  selectLatest,
  selectRecent,
  splitTotal,
  str,
  subtractSplit,
  turnKey,
  utcDayKey,
  utcMonthKey,
} from "./types";
import {
  ANTHROPIC_DEFAULT_ENDPOINT,
  BillingContext,
  BillingSource,
  NO_BILLING_SOURCE,
  PriceTable,
  PricedCost,
  RequestRoute,
  RequestTokens,
  costBasisFor,
  isFirstPartyEndpoint,
  priceTurn,
  reconcileContext,
  reconcileHistory,
  reconcileRoute,
} from "./pricing";
import {
  AutoModeCheck,
  AutoModeCheckSource,
  NO_AUTO_MODE_CHECKS,
} from "./autoModeChecks";
import { NO_WEB_SEARCHES, WebSearch, WebSearchSource } from "./webSearches";
import { isWithinDir, resolveWorkspace } from "./workspace";

// Cap on retained turns. The whole set is serialized into state.json on every
// update and re-parsed by each window, so this bounds that file's size: ~1k
// turn records come to well under a megabyte, plus some 25 bytes for each
// request of a locally priced turn, which keeps every request's counts, and
// some 30 for each auto mode check, whose key its row keeps. Older turns leave
// for their months' files (see `./history`).
const MAX_TURNS = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
// How many days back a day of the cost ledger keeps its split, which is needed
// only where a window's edge cuts the day. Last Month reaches furthest back of
// the windows shown: its first day sits up to 61 days behind today (a 31-day
// previous month, viewed on the 31st of a 31-day one), so this leaves a full
// month of headroom. A split takes some 30 bytes for each quarter hour a turn
// ended in, about a kilobyte for a day of steady use, where the day's figure,
// kept for as long as history is, takes some 35.
const SPLIT_DAYS = 95;
// How many days a web-search or auto mode check record can wait for the request
// it belongs to before it is given up on.
const LATE_RECORD_DAYS = 7;
// The most web-search records, and the most auto mode check records, held
// while their requests are awaited. A record whose request never reaches the
// receiver waits until it is too old to apply.
const MAX_PENDING_RECORDS = 2000;
// The `query_source` of a request Claude Code's WebSearch makes.
const WEB_SEARCH_SOURCE = "web_search_tool";

/** A row of web searches run on Anthropic's API (see `Turn.webSearch`). */
type SearchRow = Turn & { webSearch: WebSearches };

/** A row of auto mode checks run on Anthropic's API (see
 *  `Turn.autoModeChecks`). */
type CheckRow = Turn & { autoModeChecks: AutoModeChecks };

/** Puts turns of one UTC month in that month's file, and says whether they are
 *  there. */
export type FileTurns = (month: string, turns: readonly Turn[]) => boolean;

/** What the retained rows show of one session's requests, for placing an
 *  auto mode check (see `Aggregator.applyHeldChecks`). */
interface SessionRequests {
  /** When the earliest of them ended. */
  firstMs: number;
  /** When the latest of them ended. */
  lastMs: number;
  /** Per prompt.id, when the prompt's latest request ended, and a row of the
   *  prompt to take the session's details from. */
  prompts: Map<string, { lastMs: number; row: Turn }>;
}

/** Parse an ISO-8601 timestamp to epoch ms, or undefined if unparseable. */
function isoMs(v: string | undefined): number | undefined {
  if (!v) return undefined;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Folds Claude Code OTEL events into per-turn aggregates (keyed by
 * {@link turnKey}: prompt.id plus model configuration).
 *
 * Only *completed* turns are displayed: while a turn is still receiving
 * api_request events it stays "running" and the bar keeps showing the previous
 * completed turn. Finalization is scoped per session.id: prompts are serial
 * within a session, so a new prompt.id in the *same* session marks that
 * session's previous prompt complete. Events from other concurrent sessions
 * never finalize each other, so two panels running at once keep accumulating
 * into their own turns instead of prematurely displaying each other's partials.
 * A turn is also finalized once its own session goes quiet. Throughput sums
 * each request's wall-clock `duration_ms` (server time plus network and any
 * retries), so only active request time counts; tool-execution gaps and idle
 * time between requests are excluded. Each request_id is folded in once, so a
 * redelivered export never double-counts a turn.
 *
 * Running state is tracked at prompt grain even though rows are finer: one
 * prompt's rows start and complete together, so a helper call on another model
 * never shows up on its own while the prompt it belongs to is still working.
 *
 * A request that a web-search record names by its id (see `./webSearches`) is
 * a search a tool ran on Anthropic's API in place of the session's endpoint,
 * and goes to a row of its own, billed by Anthropic at the recorded figure. A
 * record read only after its request was taken in moves the request there
 * from the row that took it in, which keeps every request of Claude Code's
 * WebSearch by its id for that. Every other request stays where it is.
 *
 * An auto mode check that a tool ran on Anthropic's API, and recorded in a
 * record of its own (see `./autoModeChecks`), is a request no event reports.
 * It is counted in a row of its own under the prompt of its session's first
 * request to end at or after the check, the check having run while that
 * request's reply, which carried its verdict, was still open.
 *
 * Emits "update" only when the displayed (finalized) turn changes.
 */
export class Aggregator extends EventEmitter {
  private turns = new Map<string, Turn>(); // insertion-ordered, turnKey -> Turn
  private displayId: string | undefined; // turnKey of the last finalized turn
  // Per session.id, the prompt.id currently receiving requests. Scoping by
  // session keeps concurrent sessions from cross-finalizing one another.
  private runningBySession = new Map<string, string>();
  // Per session.id quiet-timer, so each session finalizes on its own idle gap.
  private settleTimers = new Map<string, NodeJS.Timeout>();
  // Per prompt.id, the request_ids already folded in, so a duplicated or
  // redelivered export never double-counts. Kept at prompt grain so a prompt's
  // rows share one dedup scope. In-memory and leader-lifetime only (not
  // serialized): seeded turns keep their baked-in counts after a handover.
  private seenRequests = new Map<string, Set<string>>();
  // Running cost per UTC calendar day ("YYYY-MM-DD"). Banked as events arrive
  // (deduped via seenRequests) and persisted, so day/week/month totals survive
  // turn pruning.
  private dailyCost = new Map<string, number>();
  // UTC days holding at least one turn that no rate, current or remembered, can
  // put a figure on. Those turns bank no dollars, so without this marker a day
  // of unpriced work would read as a free one instead of as an understated one.
  // Listed as `Snapshot.unpricedDays` is.
  private unpricedDays: string[] = [];
  // How each of those days falls across its hours, for summing the days of the
  // local time zone. A day past SPLIT_DAYS, or whose split was never known, has
  // none.
  private daySplits = new Map<string, DaySplit>();
  // The part of each of those days that is its pruned turns', each counted at
  // its cost when it was dropped. Kept apart because the day's figure alone
  // cannot say how much of it is theirs, and their months' files are not read
  // for it.
  private prunedSplits = new Map<string, DaySplit>();
  // The same where that part has no split, the day being past SPLIT_DAYS or
  // banked by a build that kept none: only what it comes to, and whether an
  // unpriced turn is in it.
  private unsplitDays = new Map<string, { usd: number; unpriced: boolean }>();
  // The first UTC month of the history, those before it having been let go of
  // (see `keepFrom`). Empty until a cleanup says.
  private firstMonth = "";
  // When the latest of the turns that left for their months' files ended.
  private filedMs = 0;
  // Project directories whose traffic has been attributed anywhere other than
  // Anthropic, mapped to when that was last seen. Shuts the model-id fallback
  // for those directories; see `reconcileHistory`.
  private gatewayWorkspaces = new Map<string, number>();
  // Web searches read from their record and not yet applied, by request id.
  // A search's record is usually read before its request reaches the
  // receiver, the tool that ran it writing as the reply ends while Claude
  // Code's telemetry waits for its next export, so it is held until then.
  private pendingSearches = new Map<string, WebSearch>();
  // Auto mode checks read from their record and not yet counted, by key. A
  // check is recorded while the request whose reply carries its verdict is
  // still open, and Claude Code reports that request only once it has ended,
  // at its next export, so a check is usually read before the request it
  // belongs to reaches the receiver, and is held until then.
  private pendingChecks = new Map<string, AutoModeCheck>();

  constructor(
    private readonly billing: BillingSource = NO_BILLING_SOURCE,
    private readonly searchLog: WebSearchSource = NO_WEB_SEARCHES,
    private readonly checkLog: AutoModeCheckSource = NO_AUTO_MODE_CHECKS,
    private readonly settleMs = 3000,
    private readonly maxTurns = MAX_TURNS
  ) {
    super();
  }

  /** Feed one normalized event (attrs already merged with resource attrs).
   *  eventTimeMs is the event's own wall-clock time (from the OTLP record),
   *  used in preference to our receive time so batched exports keep ordering. */
  handleEvent(eventName: string, attrs: Attrs, eventTimeMs?: number): void {
    const name = eventName.replace(/^claude_code\./, "");
    if (name !== "api_request") return; // user_prompt etc. don't drive display
    const promptId = str(attrs, "prompt.id");
    if (!promptId) return;

    // Idempotency: skip an api_request whose request_id was already folded into
    // this turn (a duplicate/redelivered export), so counts stay exact. Retries
    // of a logical request carry distinct request_ids, so real work isn't lost.
    const requestId = str(attrs, "request_id");
    if (requestId) {
      let seen = this.seenRequests.get(promptId);
      if (!seen) {
        seen = new Set();
        this.seenRequests.set(promptId, seen);
      }
      if (seen.has(requestId)) return;
      seen.add(requestId);
    }

    // Prefer the event's own timestamp over our receive time; with batched
    // exports (up to exportIntervalMs apart) receive time collapses ordering.
    const ts =
      eventTimeMs ?? isoMs(str(attrs, "event.timestamp")) ?? Date.now();

    // Resolved before the row exists, because a project-scoped Claude Code
    // settings file is one of the inputs to the row's cost basis and the project
    // directory is how that file is found. Hits are cached for the rest of the
    // prompt, so after a prompt's first event this is a map lookup.
    const sessionId = str(attrs, "session.id");
    const workspace = sessionId
      ? resolveWorkspace(sessionId, promptId)
      : undefined;
    // Every request of a row comes from one Claude Code process, so each
    // reports the same route, and whichever event reads it speaks for all.
    const route = routeOf(attrs);

    // The auto mode checks of this session that this request is the first of
    // the session to end at or after, which are counted in its prompt. Settled
    // before the request is taken in, which would make it a retained request
    // ending after them.
    this.readChecks();
    const dueChecks = sessionId ? this.checksDueAt(sessionId, ts) : [];

    // A request that a web-search record names goes to the prompt's row of
    // searches instead. Its record has usually been written by now, the tool
    // that ran the search writing it as the reply ends, while Claude Code
    // exports the request at its next interval. The row takes the effort level
    // the record gives, where it gives one, over the event's, which is the
    // level Claude Code put on its own request rather than the one the search
    // ran at.
    this.readSearches();
    const search = requestId ? this.pendingSearches.get(requestId) : undefined;
    const searchRow = search
      ? this.ensureSearchRow(
          promptId,
          search.model,
          search.effort ?? str(attrs, "effort"),
          ts
        )
      : undefined;
    const turn =
      searchRow ?? this.ensureTurn(promptId, attrs, ts, workspace, route);

    if (turn.webSearch) {
      // Billed by Anthropic whatever the session's own configuration says, so
      // the directory only labels the row.
      turn.workspace ??= workspace;
    } else if (!turn.workspace && workspace) {
      // The row was classified before its session's transcript revealed the
      // project directory, so it was classified without whatever base URL that
      // project's own settings file sets. Re-derive now that the file can be
      // found.
      //
      // Only a move to "local" is applied. Going the other way would leave the
      // row reporting an upstream figure that is missing what its earlier
      // requests reported and had dropped, and a quietly undercounted total is
      // the failure this path exists to prevent. Staying local costs the row
      // from its complete token counts, or marks it unpriced.
      turn.workspace = workspace;
      const ctx = this.contextFor(turn.model, workspace, route);
      if (costBasisFor(turn.model, ctx) === "local") {
        // Whatever was remembered under the earlier reading priced the row as
        // if its requests had gone somewhere they did not.
        if (turn.endpoint !== ctx.endpoint) {
          turn.lastRate = undefined;
          turn.lastPricedUsd = undefined;
        }
        turn.endpoint = ctx.endpoint;
        if (turn.costBasis !== "local") {
          turn.costBasis = "local";
          turn.costUsd = 0;
        }
        this.rememberRate(turn);
      }
    }

    const duration = num(attrs, "duration_ms") ?? 0;
    const tokens: RequestTokens = [
      num(attrs, "input_tokens") ?? 0,
      num(attrs, "output_tokens") ?? 0,
      num(attrs, "cache_read_tokens") ?? 0,
      num(attrs, "cache_creation_tokens") ?? 0,
    ];

    turn.requests += 1;
    turn.inputTokens += tokens[0];
    turn.outputTokens += tokens[1];
    turn.cacheReadTokens += tokens[2];
    turn.cacheCreationTokens += tokens[3];
    turn.totalDurationMs += duration;
    if (search && searchRow) {
      // Banked at what Anthropic billed for it. Claude Code's own figure prices
      // the search as a request to the model the request named.
      this.takeSearch(searchRow, search);
    } else {
      // Only a first-party figure is banked. Anywhere else `cost_usd` is Claude
      // Code's guess at Anthropic's rate for a model it does not recognize, so
      // the row keeps its token counts and is priced from them at render
      // time: each request's as well as their sums, since a long-prompt tier
      // is decided on the prompt of one request at a time.
      const local = turn.costBasis === "local";
      const reported = local ? 0 : num(attrs, "cost_usd") ?? 0;
      turn.costUsd += reported;
      if (local) (turn.requestTokens ??= []).push(tokens);
      // A WebSearch request whose record may yet land, kept so that the record
      // can take it out of this row by its id.
      if (requestId && str(attrs, "query_source") === WEB_SEARCH_SOURCE) {
        (turn.searchRequests ??= []).push({
          id: requestId,
          tokens,
          durationMs: duration,
          costUsd: reported,
          recorded: local,
          atMs: ts,
        });
      }
    }
    // Events can arrive out of order within a batch: keep the extremes.
    if (ts > turn.lastMs) turn.lastMs = ts;
    if (ts < turn.startMs) turn.startMs = ts;

    // model and effort are part of the key, so they are already set and must
    // not be reassigned: a request reporting a different pair belongs to a
    // different row.
    const speed = str(attrs, "speed");
    if (speed) turn.speed = speed;
    if (sessionId) turn.sessionId = sessionId;
    const terminal = str(attrs, "terminal.type");
    if (terminal) turn.terminalType = terminal;
    for (const check of dueChecks) this.applyCheck(promptId, check, turn);

    // Within a session, prompts are serial: a new prompt.id means this session's
    // previous prompt finished -> display it. Events from other sessions don't
    // touch this scope, so concurrent turns never finalize each other.
    const scope = turn.sessionId ?? promptId;
    const prevRunning = this.runningBySession.get(scope);
    if (prevRunning !== promptId) {
      this.runningBySession.set(scope, promptId);
      if (prevRunning) this.finalize(prevRunning);
    }

    // Fallback: finalize this session's turn once it goes quiet (last turn of a
    // session, or a long idle gap).
    this.armSettleTimer(scope, promptId);
  }

  /**
   * The billing context for a request from `workspace`, reconciled against the
   * model the event names, then the route Claude Code reports for it, then
   * what this directory has billed before. The event's own evidence comes
   * first, being about this request rather than about the directory.
   *
   * Also the one place gateway traffic is recorded, that being a property of the
   * resolved context rather than of what any caller does with it. Recording is
   * driven off the context *before* the directory's own history is applied, so
   * the memory is only ever refreshed by independent evidence and cannot keep
   * itself alive.
   */
  private contextFor(
    model: string | undefined,
    workspace: string | undefined,
    route: RequestRoute
  ): BillingContext {
    const ctx = reconcileRoute(
      model,
      route,
      reconcileContext(model, this.billing.context(workspace))
    );
    if (workspace) {
      if (isFirstPartyEndpoint(ctx.endpoint)) {
        // A resolved Anthropic URL is the one thing that can retire the memory
        // early, configured or reported by Claude Code, and the fallback can
        // never produce one, so this cannot become circular. Without it a
        // project moved back to Anthropic would read as unpriced until its
        // entry aged out. Only the exact directory is retired, a containing
        // entry being someone else's claim to withdraw.
        this.gatewayWorkspaces.delete(workspace);
      } else if (costBasisFor(model, ctx) === "local") {
        // Any conclusion of "not Anthropic" counts, an unrecognized model id
        // included, so one gateway-served model protects the first-party
        // spellings served beside it.
        this.gatewayWorkspaces.set(workspace, Date.now());
      }
    }
    return reconcileHistory(ctx, this.billedGateway(workspace));
  }

  /** True when `workspace`, or a directory containing it, has billed a gateway.
   *  Containment matters because a project's sessions carry whichever directory
   *  each was launched from, so an exact-path test alone would protect a session
   *  started at the repository root and not one started below it. */
  private billedGateway(workspace: string | undefined): boolean {
    if (!workspace) return false;
    for (const dir of this.gatewayWorkspaces.keys()) {
      if (isWithinDir(workspace, dir)) return true;
    }
    return false;
  }

  /** The row this request belongs to, created on first sight. The model and
   *  effort it reports form part of the row's key, so a request Claude Code
   *  routes to another model under the same prompt.id opens its own row rather
   *  than landing in (and relabelling) the user's turn. */
  private ensureTurn(
    promptId: string,
    attrs: Attrs,
    nowMs: number,
    workspace: string | undefined,
    route: RequestRoute
  ): Turn {
    const model = str(attrs, "model");
    const effort = str(attrs, "effort");
    const key = turnKey({ promptId, model, effort });
    let t = this.turns.get(key);
    if (!t) {
      // Where the requests are going is read once, here, and stamped on: it
      // comes from configuration the user can change at any moment, so deriving
      // it later would re-attribute this row the next time they switched. The
      // answer is reconciled with the model the event names and the route
      // Claude Code reports, which are the direct evidence of what served the
      // request.
      const ctx = this.contextFor(model, workspace, route);
      t = {
        promptId,
        startMs: nowMs,
        lastMs: nowMs,
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalDurationMs: 0,
        costUsd: 0,
        endpoint: ctx.endpoint,
        costBasis: costBasisFor(model, ctx),
        model,
        effort,
        sessionId: str(attrs, "session.id"),
        terminalType: str(attrs, "terminal.type"),
        workspace,
      };
      // Remembered at creation as well as at each bank, since a row is created
      // while whatever attributed it is live. One whose window closes before
      // the ledger next banks, a prompt still running at the time for
      // instance, would otherwise never price.
      this.rememberRate(t);
      this.turns.set(key, t);
    }
    return t;
  }

  /** Remember the rate that prices `t` now, if one does. See
   *  {@link Turn.lastRate}. */
  private rememberRate(t: Turn): void {
    const cost = priceTurn(t, this.billing.prices());
    if (cost.state === "recomputed") t.lastRate = cost.rate;
  }

  /**
   * The prompt's row of web searches run on Anthropic's API under one model
   * configuration, created on first sight with the session details of `from`.
   * Its endpoint and basis are fixed, Anthropic having billed every search in
   * it, and its cost is what each search's record gives (see
   * {@link takeSearch}).
   */
  private ensureSearchRow(
    promptId: string,
    model: string,
    effort: string | undefined,
    atMs: number,
    from: Pick<Turn, "sessionId" | "terminalType" | "workspace" | "speed"> = {}
  ): SearchRow {
    const webSearch: WebSearches = { requestIds: [], searches: 0 };
    const key = turnKey({ promptId, model, effort, webSearch });
    const found = this.turns.get(key);
    if (isSearchRow(found)) return found;
    const row: SearchRow = {
      promptId,
      startMs: atMs,
      lastMs: atMs,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalDurationMs: 0,
      costUsd: 0,
      endpoint: ANTHROPIC_DEFAULT_ENDPOINT,
      costBasis: "upstream",
      model,
      effort,
      webSearch,
      speed: from.speed,
      sessionId: from.sessionId,
      terminalType: from.terminalType,
      workspace: from.workspace,
    };
    this.turns.set(key, row);
    return row;
  }

  /** Bank a search on its row at what Anthropic billed for it, and stop
   *  waiting for its request. The request's counts are added by the caller. */
  private takeSearch(row: SearchRow, search: WebSearch): void {
    row.costUsd += search.costUsd;
    row.webSearch.requestIds.push(search.requestId);
    row.webSearch.searches += search.searches;
    this.pendingSearches.delete(search.requestId);
  }

  /** Take in the web searches recorded since the last read, passing over
   *  those a row of searches already holds, as every search applied before a
   *  leader takes over is when it reads the record again, and those too old
   *  for their requests to be awaited. One whose row has left for its month's
   *  file finds no request to take, and waits until it is too old. */
  private readSearches(): void {
    const fresh = this.searchLog.readNew();
    if (fresh.length === 0) return;
    const held = new Set<string>();
    for (const t of this.turns.values()) {
      for (const id of t.webSearch?.requestIds ?? []) held.add(id);
    }
    const cutoff = this.searchCutoff();
    for (const search of fresh) {
      if (held.has(search.requestId) || search.atMs < cutoff) continue;
      this.pendingSearches.set(search.requestId, search);
    }
    prunePending(this.pendingSearches, cutoff);
  }

  /**
   * Apply each web search whose request a row took in before the search's
   * record was read, as happens to a record landing a moment after its request
   * is exported, and to history that the leader before this one took in. The
   * request is found by its id among those the rows keep (see
   * {@link Turn.searchRequests}), and nothing else.
   */
  private applyLateSearches(): void {
    if (this.pendingSearches.size === 0) return;
    const rowOf = new Map<string, string>(); // request id -> row key
    for (const [key, t] of this.turns) {
      for (const request of t.searchRequests ?? []) rowOf.set(request.id, key);
    }
    for (const search of this.pendingSearches.values()) {
      const key = rowOf.get(search.requestId);
      if (key !== undefined) this.moveSearch(key, search);
    }
  }

  /**
   * Take a search's request out of the row that took it in, undoing all it
   * added there, and onto the prompt's row of searches. A row left holding no
   * request is removed. The prompt's displayed row is then chosen again, the
   * move having changed what each of its rows output, or removed one.
   */
  private moveSearch(key: string, search: WebSearch): void {
    const row = this.turns.get(key);
    const requests = row?.searchRequests ?? [];
    const index = requests.findIndex((r) => r.id === search.requestId);
    if (!row || index < 0) return;
    const [request] = requests.splice(index, 1);
    if (requests.length === 0) delete row.searchRequests;
    const [input, output, read, write] = request.tokens;
    row.requests -= 1;
    row.inputTokens -= input;
    row.outputTokens -= output;
    row.cacheReadTokens -= read;
    row.cacheCreationTokens -= write;
    row.totalDurationMs -= request.durationMs;
    if (row.costBasis !== "local") {
      row.costUsd = Math.max(0, row.costUsd - request.costUsd);
    }
    if (request.recorded) {
      // Any one entry with these counts is this request's, as far as pricing
      // can tell: entries are priced one at a time, in no order.
      const recorded = row.requestTokens ?? [];
      const entry = recorded.findIndex((r) => sameCounts(r, request.tokens));
      if (entry >= 0) recorded.splice(entry, 1);
    }
    if (row.requests <= 0) this.turns.delete(key);

    // At the record's effort level where it gives one, as in handleEvent, and
    // otherwise at the event's, which the row that took the request in is
    // keyed on.
    const target = this.ensureSearchRow(
      row.promptId,
      search.model,
      search.effort ?? row.effort,
      request.atMs,
      row
    );
    target.requests += 1;
    target.inputTokens += input;
    target.outputTokens += output;
    target.cacheReadTokens += read;
    target.cacheCreationTokens += write;
    target.totalDurationMs += request.durationMs;
    if (request.atMs > target.lastMs) target.lastMs = request.atMs;
    if (request.atMs < target.startMs) target.startMs = request.atMs;
    this.takeSearch(target, search);

    const shown =
      this.displayId === key ? row : this.turns.get(this.displayId ?? "");
    if (shown?.promptId === row.promptId) {
      const main = this.mainRowOf(row.promptId);
      this.displayId = main ? turnKey(main) : undefined;
    }
  }

  /**
   * The prompt's row of auto mode checks on the model `check` ran on, created
   * on first sight with the check's session and the details of `from`, a row
   * of the same prompt. Its endpoint and basis are fixed, Anthropic having
   * billed every check in it, and its cost is what each check's record gives
   * (see {@link applyCheck}).
   */
  private ensureCheckRow(
    promptId: string,
    check: AutoModeCheck,
    from: Pick<Turn, "terminalType" | "workspace">
  ): CheckRow {
    const autoModeChecks: AutoModeChecks = { keys: [], unpriced: 0 };
    const key = turnKey({ promptId, model: check.model, autoModeChecks });
    const found = this.turns.get(key);
    if (isCheckRow(found)) return found;
    const row: CheckRow = {
      promptId,
      startMs: check.atMs,
      lastMs: check.atMs,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalDurationMs: 0,
      costUsd: 0,
      endpoint: ANTHROPIC_DEFAULT_ENDPOINT,
      costBasis: "upstream",
      model: check.model,
      autoModeChecks,
      sessionId: check.sessionId,
      terminalType: from.terminalType,
      workspace: from.workspace,
    };
    this.turns.set(key, row);
    return row;
  }

  /** Count a check as a request of its prompt's row of checks on the model it
   *  ran on, at the cost its tool recorded, and stop holding it. */
  private applyCheck(
    promptId: string,
    check: AutoModeCheck,
    from: Pick<Turn, "terminalType" | "workspace">
  ): void {
    const row = this.ensureCheckRow(promptId, check, from);
    const [input, output, read, write] = check.tokens;
    row.requests += 1;
    row.inputTokens += input;
    row.outputTokens += output;
    row.cacheReadTokens += read;
    row.cacheCreationTokens += write;
    if (check.costUsd === undefined) row.autoModeChecks.unpriced += 1;
    else row.costUsd += check.costUsd;
    row.autoModeChecks.keys.push(check.key);
    if (check.atMs > row.lastMs) row.lastMs = check.atMs;
    if (check.atMs < row.startMs) row.startMs = check.atMs;
    this.pendingChecks.delete(check.key);
  }

  /** Take in the auto mode checks recorded since the last read, passing over
   *  those a row of checks already holds, as every check counted before a
   *  leader takes over is when it reads the record again, those no later than
   *  the turns that left for their months' files, one of which may hold them,
   *  and those too old for their requests to be awaited.
   *  Each is counted at once where the retained rows already hold its request,
   *  and held otherwise. */
  private readChecks(): void {
    const fresh = this.checkLog.readNew();
    if (fresh.length === 0) return;
    const held = new Set<string>();
    for (const t of this.turns.values()) {
      for (const key of t.autoModeChecks?.keys ?? []) held.add(key);
    }
    const cutoff = this.checkCutoff();
    for (const check of fresh) {
      if (held.has(check.key) || check.atMs <= this.filedMs) continue;
      if (check.atMs < cutoff) continue;
      this.pendingChecks.set(check.key, check);
    }
    this.applyHeldChecks();
    prunePending(this.pendingChecks, cutoff);
  }

  /**
   * Count each held check whose request the retained rows already hold. That
   * is its session's first request to end at or after the check, so it is in
   * the prompt of the session whose latest request is the earliest to end at
   * or after the check, a session's prompts following one another.
   *
   * The rows are taken to hold it only where they also hold a request of the
   * session that ended at or before the check. Otherwise the prompt the check
   * ran in may have been pruned while a later prompt of the session was kept,
   * which would then be the earliest left, so the check stays held, and is
   * dropped once too old to count.
   */
  private applyHeldChecks(): void {
    if (this.pendingChecks.size === 0) return;
    const sessions = this.sessionRequests();
    for (const check of [...this.pendingChecks.values()]) {
      const session = sessions.get(check.sessionId);
      if (!session || session.firstMs > check.atMs) continue;
      let found: { lastMs: number; row: Turn } | undefined;
      for (const prompt of session.prompts.values()) {
        if (prompt.lastMs < check.atMs) continue;
        if (!found || prompt.lastMs < found.lastMs) found = prompt;
      }
      if (found) this.applyCheck(found.row.promptId, check, found.row);
    }
  }

  /**
   * The held checks of `sessionId` whose request is the one ending at `ts`:
   * those that ended no later than it while no retained request of the
   * session ended at or after them, which makes it the first to. A check that
   * a retained request did end after is placed against the retained rows
   * instead (see {@link applyHeldChecks}).
   */
  private checksDueAt(sessionId: string, ts: number): AutoModeCheck[] {
    const due: AutoModeCheck[] = [];
    let latest: number | undefined;
    for (const check of this.pendingChecks.values()) {
      if (check.sessionId !== sessionId || check.atMs > ts) continue;
      latest ??= this.sessionRequests().get(sessionId)?.lastMs ?? -Infinity;
      if (check.atMs > latest) due.push(check);
    }
    return due;
  }

  /** What the retained rows show of each session's requests, by session.id.
   *  Rows of auto mode checks are left out, holding no request of Claude
   *  Code's. */
  private sessionRequests(): Map<string, SessionRequests> {
    const out = new Map<string, SessionRequests>();
    for (const t of this.turns.values()) {
      if (!t.sessionId || t.autoModeChecks) continue;
      let session = out.get(t.sessionId);
      if (!session) {
        session = { firstMs: t.startMs, lastMs: t.lastMs, prompts: new Map() };
        out.set(t.sessionId, session);
      }
      if (t.startMs < session.firstMs) session.firstMs = t.startMs;
      if (t.lastMs > session.lastMs) session.lastMs = t.lastMs;
      const prompt = session.prompts.get(t.promptId);
      if (!prompt) {
        session.prompts.set(t.promptId, { lastMs: t.lastMs, row: t });
      } else if (t.lastMs > prompt.lastMs) {
        prompt.lastMs = t.lastMs;
      }
    }
    return out;
  }

  /**
   * Complete a prompt: pick the row to display and notify. A prompt can hold
   * several rows (one per model configuration it used), so the displayed one is
   * whichever produced the most output, which is the agent's own turn: the
   * helper calls Claude Code makes alongside it (naming a session, summarizing
   * a tool result) run on small models and emit a fraction of the tokens.
   * A row of auto mode checks is never the one, having no request time to
   * give a speed. A prompt that produced no output leaves the display
   * untouched.
   */
  private finalize(promptId: string): void {
    const main = this.mainRowOf(promptId);
    if (!main) return;
    this.displayId = turnKey(main);
    this.prune();
    this.emit("update");
  }

  /** The row of `promptId` that produced the most output, if any did, other
   *  than a row of auto mode checks. */
  private mainRowOf(promptId: string): Turn | undefined {
    let main: Turn | undefined;
    for (const t of this.turns.values()) {
      if (t.promptId !== promptId || t.outputTokens <= 0) continue;
      if (t.autoModeChecks) continue;
      if (!main || t.outputTokens > main.outputTokens) main = t;
    }
    return main;
  }

  private armSettleTimer(scope: string, promptId: string): void {
    const existing = this.settleTimers.get(scope);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.settleTimers.delete(scope);
      // Only finalize if this prompt is still the session's running one.
      if (this.runningBySession.get(scope) === promptId) {
        this.runningBySession.delete(scope);
        this.finalize(promptId);
      }
    }, this.settleMs);
    this.settleTimers.set(scope, timer);
  }

  /**
   * Sum the daily ledger: each UTC day comes to what its retained turns cost
   * now plus what its pruned ones cost when they were dropped (see
   * {@link prunedSplits}). Cost is derived here rather than at ingest so that a
   * later edit to the price table reaches history instead of only new turns.
   *
   * A turn that priced once keeps the rate in {@link Turn.lastRate} and is
   * costed from it for as long as it is retained, so a rate that goes missing
   * leaves the day where it was. Without that memo a removed
   * `~/.claude-code-byok/` record, or a leadership handover to a window that
   * cannot see the provider, would revalue the day's turns at zero. Only a turn
   * that has never priced contributes nothing, which is a real hole in the
   * total and is what {@link unpricedDays} marks.
   *
   * No day is held at the figure it had before, so a corrected rate lowers a
   * day as well as raises it, a turn that runs past midnight takes its cost
   * along to the day it ends on, and a day is no longer marked once its
   * unpriced turns price. A day still neither falls nor loses its mark as its
   * turns are pruned, since each leaves its part behind. The earlier figure
   * could not stand in for those parts: a turn moving to another day lowers the
   * sum just as one being pruned does, and an unpriced one being pruned does
   * not lower it at all. Summing from turns rather than adding per event also
   * self-heals, filling the ledger in from existing history after an upgrade or
   * a leadership handover.
   */
  private bankTurnsIntoLedger(): void {
    const prices = this.billing.prices();
    const retained = new Map<string, DaySplit>();
    for (const t of this.turns.values()) {
      addToSplit(retained, t, this.priceOf(t, prices));
    }
    const splitFrom = utcDayKey(Date.now() - SPLIT_DAYS * DAY_MS);
    this.unsplitBefore(splitFrom);
    this.dailyCost.clear();
    this.unpricedDays = [];
    this.daySplits.clear();
    for (const key of new Set([
      ...this.unsplitDays.keys(),
      ...this.prunedSplits.keys(),
      ...retained.keys(),
    ])) {
      if (key < this.firstMonth) continue;
      const pruned = this.prunedSplits.get(key);
      const rest = retained.get(key);
      const unsplit = this.unsplitDays.get(key);
      const split = addSplits(pruned, rest);
      const usd = splitTotal(split) + (unsplit?.usd ?? 0);
      if (usd > 0) this.dailyCost.set(key, usd);
      if (unsplit?.unpriced || pruned?.unpriced.length) {
        this.unpricedDays.push(key);
      }
      if (rest?.unpriced.length) this.unpricedDays.push(key);
      if (!unsplit && key >= splitFrom) this.daySplits.set(key, split);
    }
  }

  /** What a turn costs now, noted on it with the rate, which is what later
   *  pricing and the next leader go by (see {@link Turn.lastRate} and
   *  {@link Turn.lastPricedUsd}). */
  private priceOf(t: Turn, prices: PriceTable): PricedCost {
    const cost = priceTurn(t, prices);
    if (cost.state === "recomputed") t.lastRate = cost.rate;
    if (cost.state === "recomputed" || cost.state === "remembered") {
      t.lastPricedUsd = cost.usd;
    }
    return cost;
  }

  /** Keep only the figure and the mark of what is pruned of each day before
   *  `day`, which no window's edge can cut any more. */
  private unsplitBefore(day: string): void {
    for (const [key, split] of this.prunedSplits) {
      if (key >= day) continue;
      const before = this.unsplitDays.get(key);
      this.unsplitDays.set(key, {
        usd: (before?.usd ?? 0) + splitTotal(split),
        unpriced: before?.unpriced || split.unpriced.length > 0,
      });
      this.prunedSplits.delete(key);
    }
  }

  /**
   * Seed the part of each day of a snapshot that is its pruned turns', which is
   * the day less its retained turns, each at what the snapshot counted it at.
   */
  private seedPrunedDays(snap: Snapshot): void {
    this.prunedSplits.clear();
    this.unsplitDays.clear();
    const retained = bankedSplits(snap.turns);
    const daily = snap.dailyCost ?? {};
    const marks = new Map<string, number>();
    for (const key of snap.unpricedDays ?? []) {
      marks.set(key, (marks.get(key) ?? 0) + 1);
    }
    for (const key of new Set([...Object.keys(daily), ...marks.keys()])) {
      const turns = retained.get(key) ?? { usd: {}, unpriced: [] };
      const split = snap.daySplits?.[key];
      if (split && accountsForDay(snap, key, split)) {
        const rest = subtractSplit(split, turns);
        if (splitTotal(rest) > 0 || rest.unpriced.length > 0) {
          this.prunedSplits.set(key, rest);
        }
        continue;
      }
      // Past SPLIT_DAYS, banked by a build that kept no split, or changed by
      // hand since. Of its marks, one is its retained turns' where any of them
      // is unpriced, and any other its pruned ones'.
      const usd = Math.max(0, (daily[key] ?? 0) - splitTotal(turns));
      const own = turns.unpriced.length > 0 ? 1 : 0;
      const unpriced = (marks.get(key) ?? 0) > own;
      if (usd > ROUNDING_USD || unpriced) {
        this.unsplitDays.set(key, { usd, unpriced });
      }
    }
  }

  /** Drop remembered gateway directories not seen for as long as a day keeps its
   *  split, which is longer than a day of their spend can still be in a total
   *  shown. */
  private pruneGatewayWorkspaces(): void {
    const cutoff = Date.now() - SPLIT_DAYS * DAY_MS;
    for (const [dir, seen] of this.gatewayWorkspaces) {
      if (seen < cutoff) this.gatewayWorkspaces.delete(dir);
    }
  }

  /** The time before which a web search is given up on, a day before an auto
   *  mode check of the same age is: its request is found by its id, which is
   *  right however late it comes. */
  private searchCutoff(): number {
    return Date.now() - (LATE_RECORD_DAYS + 1) * DAY_MS;
  }

  /** The time before which an auto mode check is given up on. */
  private checkCutoff(): number {
    return Date.now() - LATE_RECORD_DAYS * DAY_MS;
  }

  /** The turns that may be let go of: all but the one displayed and those of a
   *  running prompt, which are held as a whole, since dropping one row of a
   *  prompt that is still accumulating would let its requests be counted
   *  again. */
  private settledTurns(): Turn[] {
    const running = new Set(this.runningBySession.values());
    return [...this.turns.values()].filter(
      (t) => turnKey(t) !== this.displayId && !running.has(t.promptId)
    );
  }

  /** Let go of what no longer counts: the months before the history's first,
   *  turns and daily costs alike, and the records and remembered directories
   *  past their time. Every window runs this at each attempt to lead, so it
   *  writes nothing. */
  private prune(): void {
    this.pruneGatewayWorkspaces();
    prunePending(this.pendingSearches, this.searchCutoff());
    prunePending(this.pendingChecks, this.checkCutoff());
    for (const t of this.settledTurns()) {
      const month = utcMonthKey(t.lastMs);
      if (month < this.firstMonth) this.turns.delete(turnKey(t));
    }
    for (const days of [this.prunedSplits, this.unsplitDays]) {
      for (const key of days.keys()) {
        if (key < this.firstMonth) days.delete(key);
      }
    }
    this.pruneSeenRequests();
  }

  /**
   * Have the oldest turns leave for their months' files once more than the cap
   * are retained, a tenth of it at a time so that a file does not change with
   * every interaction. Each that `file` takes leaves its part of its day in
   * {@link prunedSplits}, at its cost or as unpriced. Those it does not take
   * stay, and are tried again at the next write.
   */
  private fileOldest(file: FileTurns): void {
    const over = this.turns.size - this.maxTurns;
    if (over <= 0) return;
    const oldest = this.settledTurns()
      .sort((a, b) => a.lastMs - b.lastMs)
      .slice(0, Math.max(over, Math.ceil(this.maxTurns / 10)));
    const months = new Map<string, Turn[]>();
    for (const t of oldest) {
      const month = utcMonthKey(t.lastMs);
      const turns = months.get(month);
      if (turns) turns.push(t);
      else months.set(month, [t]);
    }
    const prices = this.billing.prices();
    for (const [month, turns] of months) {
      // Priced first, so that a turn is filed at what its day counts it at.
      const costs = turns.map((t) => this.priceOf(t, prices));
      if (!file(month, turns)) continue;
      turns.forEach((t, i) => {
        this.turns.delete(turnKey(t));
        addToSplit(this.prunedSplits, t, costs[i]);
        this.filedMs = Math.max(this.filedMs, t.lastMs);
      });
    }
  }

  /** Start the history at a UTC month, letting go of those before it at the next
   *  write. Of a turn that has to stay for now, such as the one displayed, the
   *  cost goes all the same. */
  keepFrom(month: string): void {
    this.firstMonth = month;
  }

  /** The UTC months with turns or daily costs that could be let go of. */
  months(): Set<string> {
    const days = [...this.dailyCost.keys(), ...this.unpricedDays];
    for (const t of this.settledTurns()) days.push(utcDayKey(t.lastMs));
    return new Set(days.map((day) => day.slice(0, 7)));
  }

  /** Drop the request-id sets of prompts that have no rows left. They are keyed
   *  at prompt grain, so one outlives any single row of its prompt and can only
   *  be released once every row of that prompt is gone. */
  private pruneSeenRequests(): void {
    if (this.seenRequests.size === 0) return;
    const live = new Set<string>();
    for (const t of this.turns.values()) live.add(t.promptId);
    for (const promptId of this.seenRequests.keys()) {
      if (!live.has(promptId)) this.seenRequests.delete(promptId);
    }
  }

  /** The turn currently shown on the status bar, if any. */
  getLatest(): Turn | undefined {
    return selectLatest([...this.turns.values()], this.displayId);
  }

  /** Most recent completed turns, newest first (excludes in-progress ones). */
  getRecent(limit: number): Turn[] {
    const running = new Set(this.runningBySession.values());
    const completed = [...this.turns.values()].filter(
      (t) => !running.has(t.promptId) || turnKey(t) === this.displayId
    );
    return selectRecent(completed, limit);
  }

  /** Serialize current state for publishing to the shared store. Every write
   *  applies the web searches whose records have landed since their requests
   *  were taken in, and counts the auto mode checks recorded since then whose
   *  requests the retained rows hold, then lets go of what no longer counts and
   *  sums the ledger, in that order so that the ledger and the turns published
   *  with it agree on which are pruned (see {@link seedPrunedDays}).
   *
   *  Only the leader gives a `file`, which turns past the cap leave for. They
   *  are in it before the state is published without them, so that a crash in
   *  between leaves them in both rather than in neither. */
  snapshot(file: FileTurns = () => false): Snapshot {
    this.readSearches();
    this.applyLateSearches();
    this.readChecks();
    this.prune();
    this.fileOldest(file);
    this.bankTurnsIntoLedger();
    return {
      version: 9,
      updatedMs: Date.now(),
      displayId: this.displayId,
      // Copied, as in load, so that what each was counted at stays as published.
      turns: [...this.turns.values()].map((t) => ({ ...t })),
      filedMs: this.filedMs || undefined,
      dailyCost: Object.fromEntries(this.dailyCost),
      unpricedDays: [...this.unpricedDays],
      daySplits: Object.fromEntries(this.daySplits),
      gatewayWorkspaces: Object.fromEntries(this.gatewayWorkspaces),
    };
  }

  /** Seed state from a shared snapshot (continuity on leadership handover). */
  load(snap: Snapshot): void {
    this.turns.clear();
    this.seenRequests.clear();
    // Copied, since pricing a turn here must not change what the snapshot says
    // it was counted at (see seedPrunedDays): a window following the leader
    // loads the same one again at every attempt to lead.
    for (const t of snap.turns) this.turns.set(turnKey(t), { ...t });
    // Re-derive the display key from the turn it points at, so a snapshot
    // written before rows were keyed per model (displayId is a bare prompt.id
    // there) still resolves to the same turn.
    const shown = selectLatest(snap.turns, snap.displayId);
    this.displayId = shown ? turnKey(shown) : undefined;
    this.runningBySession.clear();
    this.filedMs = snap.filedMs ?? 0;
    this.seedPrunedDays(snap);
    this.gatewayWorkspaces = new Map(
      Object.entries(snap.gatewayWorkspaces ?? {})
    );
    // Seed the directory memory from the retained turns where the snapshot has
    // none, so it fills in from existing history on upgrade and after a handover
    // from a build without it. Not where it has one, since turns are retained
    // for months, and one from before a directory was retired (see contextFor)
    // would flag it again at every handover. Read off a resolved non-Anthropic
    // endpoint rather than off the turn's basis, which the memory itself can
    // set, and so would make itself immortal.
    for (const t of snap.gatewayWorkspaces ? [] : snap.turns) {
      if (!t.workspace || !t.endpoint) continue;
      if (isFirstPartyEndpoint(t.endpoint)) continue;
      if (t.lastMs > (this.gatewayWorkspaces.get(t.workspace) ?? 0)) {
        this.gatewayWorkspaces.set(t.workspace, t.lastMs);
      }
    }
    // Seed the ledger from the retained turns too, so an upgrade from a version
    // without the ledger (or a handover) shows history immediately.
    this.prune();
    this.bankTurnsIntoLedger();
  }

  dispose(): void {
    for (const timer of this.settleTimers.values()) clearTimeout(timer);
    this.settleTimers.clear();
    this.seenRequests.clear();
  }
}

/** True when `t` is a row of web searches. */
function isSearchRow(t: Turn | undefined): t is SearchRow {
  return t?.webSearch !== undefined;
}

/** True when `t` is a row of auto mode checks. */
function isCheckRow(t: Turn | undefined): t is CheckRow {
  return t?.autoModeChecks !== undefined;
}

/** Drop the records in `pending` that can no longer apply: those from before
 *  `cutoff`, then those past the most held at once, oldest first. */
function prunePending(
  pending: Map<string, { atMs: number }>,
  cutoff: number
): void {
  for (const [key, record] of pending) {
    if (record.atMs < cutoff) pending.delete(key);
  }
  // Held in the order they were read, so the first are the oldest.
  for (const key of pending.keys()) {
    if (pending.size <= MAX_PENDING_RECORDS) break;
    pending.delete(key);
  }
}

/** Where Claude Code reports sending the request an event describes. */
function routeOf(attrs: Attrs): RequestRoute {
  return {
    provider: str(attrs, "anthropic.provider"),
    customBaseUrl: bool(attrs, "anthropic.custom_base_url"),
  };
}

/** True when a row's recorded entry holds the same four counts as `tokens`.
 *  An entry is checked for shape, a history edited by hand being able to hold
 *  anything. */
function sameCounts(entry: unknown, tokens: RequestTokens): boolean {
  return (
    Array.isArray(entry) &&
    entry.length === tokens.length &&
    entry.every((n, i) => n === tokens[i])
  );
}
