import { randomBytes } from "crypto";
import * as vscode from "vscode";
import { BillingService } from "./billing";
import { addWindows } from "./machines";
import { MachineCosts, SpeedStore } from "./store";
import {
  fmtCostWindow,
  fmtEndpoint,
  fmtInt,
  fmtIntCompact,
  fmtLocalZone,
  fmtModel,
  fmtPricedCost,
  fmtTime,
  fmtTimestamp,
  fmtTimestampShort,
  fmtTokPerSec,
  fmtUpTo,
  fmtWhen,
  isFastModeOn,
  refreshLocalZone,
} from "./format";
import { CostWindows, TurnView, turnKey, viewOf } from "./types";

/**
 * The stats tab opened by clicking the speedometer. Opens in the active editor
 * group, reuses the existing tab if already open, and toggles closed on a
 * second click.
 */
// While the panel is open, redraw on this cadence so the header's relative
// "(x ago)" hint advances. A redraw that changes nothing sends nothing.
const REFRESH_MS = 10_000;

// Rows the Recent table holds. It scrolls within whatever height the window
// leaves it, so this only has to fill the tallest window plausibly in use
// (some 60 rows in one 2,000px tall) with room to scroll back, while keeping
// each redraw, which carries every row, small.
const RECENT_ROWS = 200;

/** One column of the Recent table: (1) its header, (2) whether it holds a
 *  figure, which right-aligns it, (3) its width in px, which a column of
 *  free text leaves out so as to share what the others leave of the
 *  viewport, and (4) whether it shows only in a wide table. */
interface Column {
  head: string;
  num?: boolean;
  width?: number;
  wide?: boolean;
}

// How far the shade of a row reaches past its text on either side, in px. The
// table is wider than the sections above it by as much, which leaves its text
// lined up with theirs.
const ROW_INSET = 8;

// The Recent table's columns, in the order its rows' cells follow. A width is
// the column's worst-case content at the table's 12px type, as measured in
// the macOS system font, plus the 12px gutter that every cell but the last
// keeps as its padding-right, so that no figure is ever cut short and the
// figures sit as close together as their worst cases allow. The worst cases
// are (1) the year-less "MM-DD HH:MM:SS" stamp, (2) an 8-char session, (3) an
// input count rounded to three significant figures ("28.4M"), (4) the Cache
// Read, Cache Write and Uncached headers, which are wider than any count
// rounded that way below them, (5) a seven-digit output count ("9,999,999"),
// (6) the Requests header, which is wider than any four-digit count ("9,999")
// below it, (7) a request time under ten hours ("9h 59min 59sec"), (8) a
// speed below 1000 ("999.99 tok/s"), and (9) a cost below $10,000
// ("$9,999.99"). Workspace and Model | Effort, whose text has no such bound,
// split what the viewport has left, ellipsizing what overflows, with the full
// text on hover. The wide columns split Input as its hover does, and show
// only where the table can spare them (see RECENT_WIDE_WIDTH). The first and
// last columns add the ROW_INSET that their cells keep on the outer side.
const RECENT_COLUMNS: Column[] = [
  { head: "When (Local)", width: 106 + ROW_INSET },
  { head: "Workspace" },
  { head: "Session", width: 74 },
  { head: "Model | Effort" },
  { head: "Input", num: true, width: 50 },
  { head: "Cache Read", num: true, width: 82, wide: true },
  { head: "Cache Write", num: true, width: 84, wide: true },
  { head: "Uncached", num: true, width: 72, wide: true },
  { head: "Output", num: true, width: 74 },
  { head: "Requests", num: true, width: 68 },
  { head: "Request Time", num: true, width: 106 },
  { head: "Speed", num: true, width: 84 },
  { head: "Cost", num: true, width: 62 + ROW_INSET },
];

// The least width a free-text column keeps, its gutter included, which holds
// either one's header whole and a dozen characters of its text. Where the
// window cannot spare this and the widths set for the columns that always
// show, the table stops narrowing and scrolls sideways within its box instead.
const FLEX_MIN_WIDTH = 92;

// The least width a free-text column keeps while the wide columns show, its
// gutter included, which holds a model label such as "claude-sonnet-5-5 |
// medium" (163px) whole. The wide columns repeat what Input's hover gives, so
// they take only the width that the free-text columns can spare beyond this.
const FLEX_WIDE_WIDTH = 176;

// The table's least width, below which it scrolls sideways.
const RECENT_MIN_WIDTH = RECENT_COLUMNS.filter((c) => !c.wide).reduce(
  (sum, c) => sum + (c.width ?? FLEX_MIN_WIDTH),
  0,
);

// The width from which the table shows its wide columns too.
const RECENT_WIDE_WIDTH = RECENT_COLUMNS.reduce(
  (sum, c) => sum + (c.width ?? FLEX_WIDE_WIDTH),
  0,
);

// The table's column widths and header row, the same on every redraw. A wide
// column's col and header carry the class that hides them until the table is
// wide, as its cell in each row does.
const RECENT_HEAD = [
  "<colgroup>",
  ...RECENT_COLUMNS.map((c) => {
    const cls = c.wide ? ' class="wide"' : "";
    const style = c.width ? ` style="width:${c.width}px"` : "";
    return `<col${cls}${style} />`;
  }),
  "</colgroup><thead><tr>",
  ...RECENT_COLUMNS.map((c) => {
    const names = [c.num ? "num" : "", c.wide ? "wide" : ""].filter(Boolean);
    const cls = names.length > 0 ? ` class="${names.join(" ")}"` : "";
    return `<th${cls}>${escapeHtml(c.head)}</th>`;
  }),
  "</tr></thead>",
].join("");

export class StatsPanel {
  private panel: vscode.WebviewPanel | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  // The body the page last received, so a redraw that changes nothing sends
  // nothing.
  private shown: string | undefined;

  constructor(
    private readonly store: SpeedStore,
    private readonly billing: BillingService,
    private readonly extensionUri: vscode.Uri,
    private readonly onVisibilityChange: (visible: boolean) => void,
  ) {
    this.store.on("update", () => this.redraw());
  }

  /** Click handler: open (in the current group) if closed, else close. */
  toggle(): void {
    if (this.panel) {
      this.panel.dispose();
      return;
    }
    this.panel = vscode.window.createWebviewPanel(
      "claudeSpeedometer.stats",
      "Claude Code Speedometer",
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      { enableScripts: true, retainContextWhenHidden: true },
    );
    // The tab shows the extension's logo, the same icon.png its listing uses.
    this.panel.iconPath = vscode.Uri.joinPath(this.extensionUri, "icon.png");
    // The page asks for the current body each time it loads. A reload by VS
    // Code rewrites the page from the html assigned below, which would
    // otherwise show that first render until the next change.
    this.panel.webview.onDidReceiveMessage((msg: { type?: string }) => {
      if (msg?.type === "ready") this.redraw(true);
    });
    // Every body carries the hover delay, so a changed one reaches the page
    // with a redraw.
    const config = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("editor.hover.delay")) this.redraw(true);
    });
    this.shown = this.renderBody();
    this.panel.webview.html = wrapHtml(this.shown, newNonce(), hoverDelay());
    this.onVisibilityChange(true);
    this.timer = setInterval(() => this.redraw(), REFRESH_MS);
    this.panel.onDidDispose(() => {
      config.dispose();
      this.stopTimer();
      this.panel = undefined;
      this.shown = undefined;
      this.onVisibilityChange(false);
    });
  }

  dispose(): void {
    this.stopTimer();
    this.panel?.dispose();
    this.panel = undefined;
  }

  /** Redraw outside the usual triggers, for a change (an edited price table)
   *  that alters what is rendered without altering the shared state. */
  refresh(): void {
    this.redraw();
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /**
   * Send the current body to the page, which patches it into what is showing.
   * Assigning `webview.html` instead would have VS Code build a fresh iframe
   * and discard the old one, taking down a tooltip that is showing or waiting
   * out its delay, and the new page shows none until the pointer moves again.
   */
  private redraw(force = false): void {
    if (!this.panel) return;
    const body = this.renderBody();
    if (!force && body === this.shown) return;
    this.shown = body;
    void this.panel.webview.postMessage({
      type: "body",
      html: body,
      hoverDelay: hoverDelay(),
    });
  }

  private renderBody(): string {
    refreshLocalZone();
    const now = Date.now();
    const latest = this.store.getLatest();
    if (latest) {
      return this.renderLatest(viewOf(latest, now), now) + this.renderAll(now);
    }
    // Before this machine has an interaction, others can have theirs to show.
    return this.store.getMachines().length > 0
      ? this.renderEmpty(" on this machine") + this.renderAll(now)
      : this.renderEmpty();
  }

  private renderEmpty(where = ""): string {
    return `
      <div class="empty">
        <p>No interactions captured${where} yet.</p>
        <p class="muted">Once Claude Code finishes a request, its throughput and
        timing will appear here. If nothing shows up after a request, run
        <code>Claude Speedometer: Configure Claude Code Telemetry</code> from the
        Command Palette, then restart Claude Code.</p>
      </div>`;
  }

  /** This machine's latest interaction. */
  private renderLatest(v: TurnView, now: number): string {
    return `
      <div class="head">
        <span class="title">Claude Code · Latest Interaction</span>
        <span class="muted">${fmtWhen(v.lastMs, now)}</span>
      </div>

      <div class="hero">
        <span class="hero-num">${fmtTokPerSec(v.totalTokPerSec)}</span>
        <span class="hero-unit">tok/s</span>
      </div>

      <div class="hero-sub">Output Tokens (Thinking + Text) / Total Request Time</div>`;
  }

  /** The totals and the latest interactions of every machine counted. */
  private renderAll(now: number): string {
    const prices = this.billing.prices();
    const cost = {
      local: this.store.getCosts(now, "local"),
      utc: this.store.getCosts(now, "utc"),
    };
    const recentRows = this.store
      .getRecent(RECENT_ROWS)
      .map((t) => {
        // Another machine's row costs what it was counted at there, as its part
        // of the totals does.
        const rv = viewOf(t, now, t.machine ? undefined : prices);
        const session = rv.sessionId ? rv.sessionId.slice(0, 8) : "-";
        // Model column reads e.g. "claude-opus-5-5 | max": the id without a
        // vendor namespace (see fmtModel) plus the lowercased effort level.
        const name = fmtModel(rv.model);
        const effort = rv.effort ? rv.effort.toLowerCase() : "";
        const modelCell = effort ? `${name} | ${effort}` : name;
        // Workspace column shows just the innermost folder ("claude-speedometer"),
        // the part that identifies the project; the full path is the tooltip.
        // It falls back to "-" for turns whose transcript could not be read, and
        // for history recorded before paths were resolved.
        // A row of another machine's names the machine there too.
        const workspace = rv.workspace;
        const workspaceCell = workspace ? leafDir(workspace) : "-";
        const workspaceTip = [workspace, t.machine && `On ${t.machine}`]
          .filter(Boolean)
          .join("\n");
        // Input column reads e.g. "4.25M": every request's whole prompt,
        // summed and rounded (see fmtIntCompact). The tooltip has the exact
        // count and its split between the cache and the uncached remainder,
        // which a wide table also shows in the columns after it.
        const inputCell = fmtIntCompact(rv.totalInputTokens);
        const inputTip = inputBreakdown(rv);
        // Cost column reads e.g. "$0.81", or "unpriced" where nothing could
        // put a figure on the interaction. A figure Claude Code did not
        // supply, or its absence, explains itself on hover.
        const costTip = costProvenance(rv, t.machine);
        // The key lets the page match each row to the one it already shows,
        // so rows arriving above leave the rest, and the scroll, in place.
        // Percent-encoding makes the NUL separators safe in an attribute.
        const key = encodeURIComponent(turnKey(t));
        return `<tr data-key="${key}">
          <td${tip(fmtTimestamp(rv.lastMs))}>${fmtTimestampShort(rv.lastMs)}</td>
          <td${workspaceTip ? tip(workspaceTip) : ""}>${escapeHtml(workspaceCell)}</td>
          <td>${escapeHtml(session)}</td>
          <td${tip(modelDetail(rv))}>${escapeHtml(modelCell)}</td>
          <td class="num"${tip(inputTip)}>${inputCell}</td>
          ${inputPartCell(rv.cacheReadTokens)}
          ${inputPartCell(rv.cacheCreationTokens)}
          ${inputPartCell(rv.inputTokens)}
          <td class="num">${fmtInt(rv.outputTokens)}</td>
          <td class="num">${fmtInt(rv.requests)}</td>
          <td class="num">${fmtTime(rv.totalMs)}</td>
          <td class="num">${speedCell(rv)}</td>
          <td class="num"${costTip ? tip(costTip) : ""}>${fmtPricedCost(rv.cost)}</td>
        </tr>`;
      })
      .join("");

    return `

      <hr />
      <h3>Cost</h3>
      ${costTable(cost, now)}${machinesLine(this.store.getMachines(), now)}

      <hr />
      <h3>Recent interactions</h3>
      <div class="recent-scroll">
        <table class="recent">
          ${RECENT_HEAD}
          <tbody>${recentRows}</tbody>
        </table>
      </div>
      <p class="muted note">Each row is one prompt's API calls to one model, so
      a helper call on another model, such as the Haiku call that names a
      session, gets its own row. Input adds up the prompt each of those
      calls sent, cache reads and writes included, with the breakdown on
      hover, and in columns of its own once the tab is wide enough. Request
      Time adds up how long each call took. Stats span all Claude Code
      sessions, not just this window. Cost totals accrue from when telemetry
      was enabled. Their days start at midnight in the time zone each column
      names, and their weeks on Sunday.
      Interactions Claude Code cannot price are costed from configured rates,
      and hovering such a cost says where its figure came from. One with no
      rate reads "unpriced", and any total that includes it is marked
      \u2265.</p>`;
  }
}

/** What each machine adds to the cost windows with days starting at local
 *  midnight, and at midnight UTC. */
interface CostByZone {
  local: MachineCosts[];
  utc: MachineCosts[];
}

// The Cost section's rows, in order: each window's label and its field.
const COST_ROWS: [string, keyof CostWindows][] = [
  ["Today", "today"],
  ["This Week", "week"],
  ["This Month", "month"],
  ["Last Month", "lastMonth"],
];

const UNRESOLVED_ENDPOINT =
  "Claude Code's base URL could not be read from any settings file, from a " +
  "BYOK record, from a provider extension in any open window, or from this " +
  "window's environment.";

const UNRESOLVED_ENDPOINT_FIX =
  "Add a claudeSpeedometer.providers entry with no endpoint to price such " +
  "interactions.";

const LOWER_BOUND_TITLE =
  "Lower bound: this window contains interactions that have never had a " +
  "configured rate, which contribute nothing to the total.";

const APPROXIMATE_TITLE =
  "Approximate: this window starts or ends partway through a UTC day whose " +
  "cost was recorded only as a daily total, so all of that day counts on " +
  "whichever side holds most of it.";

/** The Cost section: each window's total by local days, under a header that
 *  names the time zone, beside its total by UTC days, of all machines. */
function costTable(cost: CostByZone, nowMs: number): string {
  const rows = COST_ROWS.map(
    ([label, key]) => `<tr>
          <th scope="row">${label}</th>
          ${costCell(cost.local, key)}
          ${costCell(cost.utc, key)}
        </tr>`,
  ).join("");
  return `<table class="cost">
        <thead><tr>
          <td></td>
          <th scope="col">Local (${escapeHtml(fmtLocalZone(nowMs))})</th>
          <th scope="col">UTC</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>`;
}

/** One window's total, with each machine's part of it on hover where there are
 *  several, and what any mark on it means. */
function costCell(costs: MachineCosts[], key: keyof CostWindows): string {
  const w = addWindows(costs.map((c) => c.windows))[key];
  const parts = costs.map(
    (c) => `${c.machine ?? "This machine"}: ${fmtCostWindow(c.windows[key])}`,
  );
  const lines = [
    ...(parts.length > 1 ? parts : []),
    w.approximate ? APPROXIMATE_TITLE : "",
    w.lowerBound ? LOWER_BOUND_TITLE : "",
  ].filter(Boolean);
  const hover = lines.length > 0 ? tip(lines.join("\n")) : "";
  return `<td${hover}>${fmtCostWindow(w)}</td>`;
}

/** The line below the totals that names the other machines in them and says how
 *  far each one's copy goes, or nothing where there are none. */
function machinesLine(
  machines: { name: string; updatedMs: number }[],
  nowMs: number,
): string {
  if (machines.length === 0) return "";
  const named = machines.map(({ name, updatedMs }) => {
    const upTo = `up to ${fmtUpTo(updatedMs, nowMs)}`;
    return machines.length === 1 ? `${name}, ${upTo}` : `${name} (${upTo})`;
  });
  const names = new Intl.ListFormat("en").format(named);
  return `
      <p class="muted machines">Includes ${escapeHtml(names)}</p>`;
}

/** Hover text for a Recent row's Model cell: the full id, which the cell
 *  shows without a vendor namespace and may cut short, with the effort level,
 *  then a line of its own for each of fast mode being on and the row being
 *  web searches run on Anthropic's API. */
function modelDetail(v: TurnView): string {
  const id = v.model ?? "-";
  const lines = [v.effort ? `${id} | ${v.effort.toLowerCase()}` : id];
  if (isFastModeOn(v.speed)) lines.push("Fast mode on");
  if (v.webSearches !== undefined) lines.push("Web search on Anthropic's API");
  return lines.join("\n");
}

/** Hover text for a Recent row's Cost cell, saying where a figure Claude Code
 *  did not supply came from, or why there is none, so that a recomputed,
 *  remembered or missing figure explains itself. It names the endpoint the
 *  interaction went to, which is what decided the figure, and where there was
 *  none to resolve, says why on a line of its own, adding what would price
 *  the interaction when nothing did. Claude Code's own figure has nothing to
 *  explain and gets no hover, while web searches and auto mode checks billed
 *  by Anthropic say where their figure came from instead. An interaction of
 *  another machine's was priced there, or is to be. */
function costProvenance(v: TurnView, machine?: string): string | undefined {
  if (v.autoModeChecks !== undefined) return checksProvenance(v);
  if (v.webSearches !== undefined) {
    const searches =
      v.webSearches === 1
        ? "1 web search"
        : `${fmtInt(v.webSearches)} web searches`;
    return (
      `Billed by Anthropic for ${searches} that a tool ran on Anthropic's ` +
      `API in place of the session's provider, at the cost the tool ` +
      `recorded in ~/.claude-code-byok/web-searches.jsonl. Claude Code's own ` +
      `figure would price a search as a request to the model its request ` +
      `named.`
    );
  }
  if (v.cost.state === "upstream") return undefined;
  const model = v.model ?? "this model";
  const where = v.endpoint ? fmtEndpoint(v.endpoint) : "an unresolved endpoint";
  if (machine) {
    return v.cost.state === "unpriced"
      ? `${machine} has no rate for ${model} at ${where}. Set one there to price it.`
      : `Priced on ${machine}, at the rate that last applied there to ${model} at ${where}.`;
  }
  const lines: string[] = [];
  if (v.cost.state === "recomputed") {
    lines.push(
      `Recomputed from the rate that claudeSpeedometer.providers, a BYOK ` +
        `record or a provider extension declares for ${model} at ${where}. ` +
        `Claude Code's own figure assumes Anthropic's rates (its default ` +
        `model's, for a model it does not recognize), so it is discarded.`,
    );
  } else if (v.cost.state === "remembered") {
    lines.push(
      `Priced at the rate that last applied to ${model} at ${where}. No ` +
        `current rate is readable, as when the tool that wrote a BYOK record ` +
        `has exited or the window whose provider extension supplied the rate ` +
        `has closed.`,
    );
  } else {
    lines.push(
      `No rate configured for ${model} at ${where}, and Claude Code's own ` +
        `figure is a guess at Anthropic's rate rather than what this ` +
        `interaction cost. The model id is the one the response reported, ` +
        `which a gateway can resolve away from the one you asked for. If so, ` +
        `list it under reportedAs.`,
    );
  }
  if (!v.endpoint) {
    const fix =
      v.cost.state === "unpriced" ? ` ${UNRESOLVED_ENDPOINT_FIX}` : "";
    lines.push(UNRESOLVED_ENDPOINT + fix);
  }
  return lines.join("\n");
}

/** Hover text for the Cost cell of a row of auto mode checks: one line naming
 *  the record its figure came from, or that some check has none in it. */
function checksProvenance(v: TurnView): string {
  const count = v.autoModeChecks ?? 0;
  const checks =
    count === 1 ? "1 auto mode check" : `${fmtInt(count)} auto mode checks`;
  const unpriced = v.unpricedChecks ?? 0;
  const source =
    `Billed by Anthropic for ${checks} that a tool ran on Anthropic's API ` +
    `for a session on another provider`;
  const record = "~/.claude-code-byok/auto-mode-checks.jsonl";
  if (unpriced === 0) {
    return `${source}, at the cost the tool recorded in ${record}.`;
  }
  const which = unpriced >= count ? "" : ` for ${fmtInt(unpriced)} of them`;
  return `${source}, which the tool recorded in ${record} without a cost${which}.`;
}

/** A Recent row's Speed cell, or "-" where no request time was reported, as
 *  for a row of auto mode checks, whose record gives none: there the speed is
 *  unknown rather than nothing. */
function speedCell(v: TurnView): string {
  if (v.totalMs <= 0) return "-";
  return `${fmtTokPerSec(v.totalTokPerSec)} <span class="unit">tok/s</span>`;
}

/** Hover text for a Recent row's Input cell: the exact count behind the
 *  rounded figure, then how it splits between the cache and the uncached
 *  remainder, one part per line. */
function inputBreakdown(v: TurnView): string {
  const requests = v.requests === 1 ? "1 request" : `${v.requests} requests`;
  return [
    `${fmtInt(v.totalInputTokens)} input tokens across ${requests}:`,
    `${fmtInt(v.cacheReadTokens)} cache read`,
    `${fmtInt(v.cacheCreationTokens)} cache write`,
    `${fmtInt(v.inputTokens)} uncached`,
  ].join("\n");
}

/** A Recent row's cell for one part of its Input, in a column that shows only
 *  in a wide table: rounded as Input is, with the exact count on hover
 *  wherever the rounding drops digits. */
function inputPartCell(tokens: number): string {
  const cell = fmtIntCompact(tokens);
  const exact = fmtInt(tokens);
  const hover = cell === exact ? "" : tip(exact);
  return `<td class="num wide"${hover}>${cell}</td>`;
}

/** The innermost folder of a workspace path ("~/apps/my-project" -> "my-project"),
 *  which is what identifies the project at a glance. Splits on both separators so
 *  a Windows path resolves too, and falls back to the whole string if the path has
 *  no named segment (e.g. "/"). */
function leafDir(p: string): string {
  const parts = p.split(/[/\\]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : p;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Attributes giving an element the page's own tooltip. The same text is its
 *  accessible description, the part of a native title that assistive tech
 *  reads. */
function tip(text: string): string {
  const t = escapeHtml(text);
  return ` data-tip="${t}" aria-description="${t}"`;
}

/** The editor's delay before its hovers appear, so the tooltips of the tab, an
 *  editor itself, keep the editor's time. */
function hoverDelay(): number {
  return vscode.workspace
    .getConfiguration("editor.hover")
    .get<number>("delay", 300);
}

/** A fresh nonce for the page's one script, which the CSP admits by it. */
function newNonce(): string {
  return randomBytes(16).toString("hex");
}

// The page's one script, which does two things.
//
// It patches each body the extension sends into the live page: a node is kept
// wherever the new markup has one of the same kind at the same position (a
// table row, wherever it has one with the same key), and only text and
// attributes that differ are rewritten, so the cell under the pointer stays
// the same element through a redraw. Only #content is patched, leaving the
// tooltip, this script, and the body's own attributes (where VS Code stamps
// its theme and role) as they are. Once the Recent table is scrolled, the rows
// in view stay where they are as new ones arrive above them, and scrolled or
// not, the rows keep the shade they had.
//
// It draws the tooltips itself rather than leaving them to native titles,
// whose timing on macOS the page cannot control: Chromium restarts the
// system's tooltip delay whenever the pointer crosses onto another node, the
// edge of a cell's text included, and by default drops the tooltip while the
// window is not key. Like VS Code's own hovers, a tooltip here appears the
// editor's hover delay after the pointer reaches an element with one, however
// it then moves within it, and, as the workbench's hovers do, at once when
// reached within INSTANT_MS of the last one hiding, so running down a column
// reads each value without waiting again.
// Scrolling the table is not running down it: a scroll that carries a value
// out from under the pointer hides its tooltip, and the next waits out the
// delay.
const PAGE_SCRIPT = `(() => {
  const vscode = acquireVsCodeApi();
  const content = document.getElementById("content");
  const tip = document.getElementById("tip");
  const INSTANT_MS = 200;
  let delay = Number(tip.dataset.delay) || 0;
  let target = null;
  let timer = 0;
  let hiddenAt = -Infinity;
  // Where the pointer last was, since a scroll or a redraw can move what is
  // under it without the pointer moving.
  let pointerX = -1;
  let pointerY = -1;

  function patch(live, next) {
    if (live.nodeType !== Node.ELEMENT_NODE) {
      if (live.nodeValue !== next.nodeValue) live.nodeValue = next.nodeValue;
      return;
    }
    for (const { name } of Array.from(live.attributes)) {
      if (!next.hasAttribute(name)) live.removeAttribute(name);
    }
    for (const { name, value } of Array.from(next.attributes)) {
      if (live.getAttribute(name) !== value) live.setAttribute(name, value);
    }
    patchChildren(live, next);
  }
  function patchChildren(live, next) {
    const want = Array.from(next.childNodes);
    if (want.length > 0 && want.every(keyed)) return patchKeyed(live, want);
    const have = Array.from(live.childNodes);
    want.forEach((node, i) => {
      const old = have[i];
      if (!old) live.appendChild(node);
      else if (old.nodeType !== node.nodeType || old.nodeName !== node.nodeName)
        live.replaceChild(node, old);
      else patch(old, node);
    });
    for (const old of have.slice(want.length)) old.remove();
  }
  function keyed(node) {
    return node.nodeType === Node.ELEMENT_NODE && node.hasAttribute("data-key");
  }
  // Keyed children, the table's rows, are matched by key rather than by
  // position, so a row keeps its element, and its value, when rows arrive
  // above it: only the new rows are added, and only the stale ones removed.
  function patchKeyed(live, want) {
    const have = new Map();
    for (const node of Array.from(live.childNodes)) {
      if (keyed(node)) have.set(node.getAttribute("data-key"), node);
    }
    let spot = live.firstChild;
    for (const node of want) {
      const key = node.getAttribute("data-key");
      const old = have.get(key);
      have.delete(key);
      if (!old || old.nodeName !== node.nodeName) {
        live.insertBefore(node, spot);
        continue;
      }
      patch(old, node);
      if (old === spot) spot = spot.nextSibling;
      else live.insertBefore(old, spot);
    }
    while (spot) {
      const rest = spot.nextSibling;
      spot.remove();
      spot = rest;
    }
  }
  // The topmost row of the Recent table not hidden under its header, once
  // the table is scrolled at all: the row a redraw holds in place.
  function topRow() {
    const box = content.querySelector(".recent-scroll");
    if (!box || box.scrollTop === 0) return null;
    const edge = box.querySelector("thead").getBoundingClientRect().bottom;
    for (const row of box.querySelectorAll("tbody tr")) {
      if (row.getBoundingClientRect().bottom > edge) return row;
    }
    return null;
  }

  // Every other row of the Recent table is shaded, by position, so an odd
  // number of rows arriving above a row would switch its shade, and with it
  // that of every row in view. Which rows are shaded switches too wherever that
  // leaves more of them as they were.
  function rowPositions() {
    const rows = content.querySelectorAll("table.recent tbody tr");
    return new Map(Array.from(rows, (row, i) => [row, i]));
  }
  function holdShades(before) {
    let switched = 0;
    for (const [row, i] of rowPositions()) {
      if (before.has(row)) switched += (i - before.get(row)) % 2 ? 1 : -1;
    }
    if (switched > 0) content.classList.toggle("shade-odd");
  }

  function show(fade) {
    timer = 0;
    if (!target || !target.isConnected || !target.dataset.tip) return hide();
    tip.textContent = target.dataset.tip;
    tip.classList.toggle("fade", fade);
    tip.classList.add("shown");
    place();
  }
  // Below the element, or above it when only that fits, kept inside the page.
  function place() {
    const r = target.getBoundingClientRect();
    const page = document.documentElement;
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    const below = r.bottom + 4;
    const above = r.top - h - 4;
    const fits = below + h <= page.clientHeight - 8 || above < 8;
    tip.style.left = Math.max(8, Math.min(r.left, page.clientWidth - w - 8)) + "px";
    tip.style.top = (fits ? below : above) + "px";
  }
  function hide() {
    clearTimeout(timer);
    timer = 0;
    target = null;
    if (!tip.classList.contains("shown")) return;
    tip.classList.remove("shown");
    hiddenAt = performance.now();
  }
  // The element with a tooltip under the pointer, if any.
  function pointed() {
    const el = document.elementFromPoint(pointerX, pointerY);
    return el ? el.closest("[data-tip]") : null;
  }
  // Aim the tooltip at el, or at nothing, as the pointer reaching it does.
  function aim(el) {
    if (el === target) return;
    hide();
    if (!el) return;
    target = el;
    if (performance.now() - hiddenAt < INSTANT_MS) show(false);
    else timer = setTimeout(show, delay, true);
  }
  // Hide the tooltip such that the next one waits out the full delay.
  function dismiss() {
    hide();
    hiddenAt = -Infinity;
  }
  document.addEventListener("mousemove", (e) => {
    pointerX = e.clientX;
    pointerY = e.clientY;
  });
  document.addEventListener("mouseover", (e) => {
    const el = e.target instanceof Element ? e.target.closest("[data-tip]") : null;
    // Arriving where the pointer already was, it is the page that moved, as
    // in a scroll, whose hover update Chromium dispatches before the scroll
    // event itself.
    if (e.clientX === pointerX && e.clientY === pointerY && el !== target)
      dismiss();
    pointerX = e.clientX;
    pointerY = e.clientY;
    aim(el);
  });
  document.addEventListener("mouseout", (e) => {
    if (!e.relatedTarget) hide();
  });
  document.addEventListener("mousedown", hide);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") hide();
  });
  window.addEventListener("scroll", () => {
    if (!target) return;
    if (pointed() !== target) dismiss();
    else if (tip.classList.contains("shown")) place();
  }, true);

  window.addEventListener("message", (e) => {
    if (e.data?.type !== "body") return;
    if (typeof e.data.hoverDelay === "number") delay = e.data.hoverDelay;
    // Opened explicitly, the body keeps the leading whitespace that the live
    // page has, which a bare fragment would lose, shifting every position.
    const html = "<body>" + e.data.html;
    const next = new DOMParser().parseFromString(html, "text/html");
    // Rows arriving above the ones in view push them down, so a scrolled
    // table scrolls by as much. At the top, the new rows come into view.
    const row = topRow();
    const top = row ? row.getBoundingClientRect().top : 0;
    const positions = rowPositions();
    patchChildren(content, next.body);
    holdShades(positions);
    if (row && row.isConnected) {
      const box = row.closest(".recent-scroll");
      box.scrollTop += row.getBoundingClientRect().top - top;
    }
    // The element under the pointer may be another one now, or have a new
    // value.
    if (!target) return;
    const el = pointed();
    if (el !== target) aim(el);
    else if (!target.dataset.tip) hide();
    else if (tip.classList.contains("shown")) show(false);
  });
  vscode.postMessage({ type: "ready" });
})();`;

function wrapHtml(body: string, nonce: string, delayMs: number): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<style>
  body {
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
    color: var(--vscode-foreground);
    padding: 12px 16px;
  }
  /* The tab fills the window: the sections above Recent keep their height,
     the Recent table takes the rest and scrolls, and the note sits at the
     bottom. The height is the window's, less the body's padding. */
  #content {
    display: flex;
    flex-direction: column;
    min-height: calc(100vh - 24px);
  }
  hr {
    border: none;
    border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.3));
    margin: 14px 0;
  }
  h3 {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--vscode-descriptionForeground);
    margin: 0 0 8px 0;
  }
  .head { display: flex; align-items: center; gap: 8px; }
  .title { font-weight: 600; }
  .muted { color: var(--vscode-descriptionForeground); font-size: 12px; }
  .hero { margin: 12px 0 2px; display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; }
  .hero-num { font-size: 34px; font-weight: 700; line-height: 1; }
  .hero-unit { font-size: 14px; color: var(--vscode-descriptionForeground); }
  .hero-sub { font-size: 12px; color: var(--vscode-descriptionForeground); margin: 0; }
  /* Labels and totals keep to their own widths, however wide the window, with
     the totals right-aligned in columns wide enough for a five-figure one with
     a mark, so that a total gaining a digit moves nothing. */
  table.cost { align-self: start; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  table.cost th { font-weight: normal; color: var(--vscode-descriptionForeground); text-align: left; }
  table.cost th, table.cost td { padding: 0; }
  table.cost tr > :not(:first-child) { min-width: 7em; padding-left: 24px; text-align: right; }
  table.cost thead th { font-size: 12px; font-weight: 500; }
  table.cost tbody tr > * { padding-top: 5px; }
  .machines { margin: 8px 0 0; }
  /* Grows from nothing into the height the other sections leave, so the page
     itself scrolls only once that falls short of the header and five rows.
     The page script holds the rows in view in place as rows arrive, which
     the browser's own scroll anchoring does not do for this table. Its width,
     which the table fills, decides whether the wide columns show. */
  .recent-scroll { flex: 1 1 0px; min-height: 114px; margin: 0 -${ROW_INSET}px; overflow: auto; scrollbar-gutter: stable; overflow-anchor: none; container-type: inline-size scroll-state; }
  /* As wide as the window, its free-text columns taking what the others leave,
     down to the least width that keeps each of them its header and a dozen
     characters (see FLEX_MIN_WIDTH), below which it scrolls sideways within
     its box. */
  table.recent { width: 100%; min-width: ${RECENT_MIN_WIDTH}px; border-collapse: collapse; table-layout: fixed; font-variant-numeric: tabular-nums; font-size: 12px; }
  /* The wide columns show only where every column fits with each free-text
     one keeping FLEX_WIDE_WIDTH, a column and its cells hiding together so
     that no cell shifts into another's column. */
  table.recent .wide { display: none; }
  @container (min-width: ${RECENT_WIDE_WIDTH}px) {
    table.recent col.wide { display: table-column; }
    table.recent th.wide, table.recent td.wide { display: table-cell; }
  }
  /* Rows scroll under the header, so it takes the editor background that VS
     Code shows behind the page. */
  table.recent thead { position: sticky; top: 0; background: var(--vscode-editor-background); }
  /* With rows scrolled out of sight above, the header casts the shadow VS
     Code's own lists show at their top edge. */
  @container scroll-state(scrollable: top) {
    table.recent thead { box-shadow: 0 6px 6px -6px var(--vscode-scrollbar-shadow); }
  }
  table.recent th { font-weight: 500; color: var(--vscode-descriptionForeground); text-align: left; }
  table.recent th, table.recent td { padding: 2px 0; }
  table.recent th:not(:last-child), table.recent td:not(:last-child) { padding-right: 12px; }
  table.recent tr > :first-child { padding-left: ${ROW_INSET}px; }
  table.recent tr > :last-child { padding-right: ${ROW_INSET}px; }
  table.recent th.num, table.recent td.num { text-align: right; }
  table.recent th, table.recent td { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* Every other row is shaded, in the color VS Code gives the odd rows of its
     own tables, which high contrast themes leave out. The page script switches
     which rows those are as rows arrive (see holdShades). */
  #content:not(.shade-odd) table.recent tbody tr:nth-child(even),
  #content.shade-odd table.recent tbody tr:nth-child(odd) { background: var(--vscode-tree-tableOddRowsBackground); }
  table.recent .unit { color: var(--vscode-descriptionForeground); font-size: 11px; }
  .note { margin-top: 12px; }
  .empty { text-align: center; padding: 28px 8px; }
  code { background: var(--vscode-textCodeBlock-background); padding: 1px 4px; border-radius: 3px; }
  /* Drawn like VS Code's own compact hovers (the status bar's among them). Its
     shadow token is not passed to webviews, so its value is spelled out. */
  #tip {
    position: fixed;
    z-index: 40;
    display: none;
    box-sizing: border-box;
    max-width: min(700px, calc(100vw - 16px));
    padding: 2px 8px;
    font-size: 12px;
    line-height: 19px;
    white-space: pre-line;
    overflow-wrap: anywhere;
    color: var(--vscode-editorHoverWidget-foreground);
    background: var(--vscode-editorHoverWidget-background);
    border: 1px solid var(--vscode-editorHoverWidget-border);
    border-radius: 5px;
    box-shadow: 0 0 12px rgba(0, 0, 0, 0.14);
    pointer-events: none;
  }
  #tip.shown { display: block; }
  #tip.fade { animation: tip-fade 0.1s linear; }
  .vscode-reduce-motion #tip.fade { animation: none; }
  @keyframes tip-fade { from { opacity: 0; } }
</style>
</head>
<body><div id="content">${body}</div><div id="tip" aria-hidden="true" data-delay="${delayMs}"></div><script nonce="${nonce}">${PAGE_SCRIPT}</script></body></html>`;
}
