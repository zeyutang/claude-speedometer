import { randomBytes } from "crypto";
import * as fs from "fs";
import * as vscode from "vscode";
import {
  Activity,
  WorkspaceActivity,
  WorkspaceCosts,
  activityOf,
  modelsOf,
  weeksByHour,
  workspaceNames,
} from "./activity";
import { BillingService } from "./billing";
import { cleanupPeriodDays, settingsPath } from "./claudeSettings";
import {
  COST_ONLY,
  HEAT_MAP_CSS,
  Measure,
  WEEKS_IN_VIEW,
  YEAR_MAP_WIDTH,
  costOnlyTitle,
  hourMap,
  isMeasure,
  measurePicker,
  yearMap,
} from "./heatMap";
import {
  ROW_INSET,
  escapeHtml,
  inputBreakdown,
  marksOf,
  picker,
  speedCell,
  tip,
} from "./html";
import { addWindows } from "./machines";
import {
  Period,
  RANKING_CSS,
  RANKING_FULL_WIDTH,
  RANKING_MIN_WIDTH,
  Rank,
  isPeriod,
  isRank,
  periodPicker,
  rankingTable,
} from "./modelRanking";
import { ListedTurn, MachineCosts, SpeedStore } from "./store";
import {
  fmtCostWindow,
  fmtDays,
  fmtEndpoint,
  fmtInt,
  fmtIntCompact,
  fmtLocalZone,
  fmtModel,
  fmtPath,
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
import { PriceTable } from "./pricing";
import { KeptHistory, keptHistory } from "./retention";
import {
  CostWindow,
  CostWindows,
  TurnView,
  rowKey,
  selectRecent,
  viewOf,
} from "./types";
import { isWithinDir } from "./workspace";
import { Zone, isZone, pickZone, pickedZone } from "./zone";

/**
 * The stats tab opened by clicking the speedometer. Opens in the active editor
 * group, reuses the existing tab if already open, and toggles closed on a
 * second click.
 */
// While the panel is open, redraw on this cadence so the header's relative
// "(x ago)" hint advances. A redraw that changes nothing sends nothing.
const REFRESH_MS = 10_000;

// Interactions the list shows at first, and how many more it shows each time it
// is asked for older ones. It scrolls within whatever height the window leaves
// it, so this only has to fill the tallest window plausibly in use (some 60 rows
// in one 2,000px tall) with room to scroll back, while keeping each redraw,
// which carries every row, small.
const LIST_ROWS = 200;

/** One column of a table: (1) its header, by the time zone that the tab goes by
 *  where it names that, (2) whether it holds a figure, which right-aligns it,
 *  (3) its width in px, which a column of free text leaves out so as to share
 *  what the others leave of the viewport, (4) whether it shows only in a wide
 *  table, and (5) the width it takes instead in a table wide enough to show the
 *  whole of its text. */
interface Column {
  head: string | Record<Zone, string>;
  num?: boolean;
  width?: number;
  wide?: boolean;
  full?: number;
}

// The columns of the table of workspaces, in the order its rows' cells follow. A
// width is the column's worst-case content at the table's 12px type, as measured
// in the macOS system font, plus the 12px gutter that every cell but the last
// keeps as its padding-right, so that no figure is ever cut short and the
// figures sit as close together as their worst cases allow. The worst cases here
// are (1) the year-less "MM-DD HH:MM:SS" stamp, (2) the Interactions header,
// which is wider than any six-digit count below it, and (3) a cost below $10,000,
// or below $100,000 over a year, behind the mark of a lower bound. Workspace,
// whose text has no such bound, takes what the viewport has left, ellipsizing
// what overflows, with the full path on hover. The last column adds the
// ROW_INSET that its cells keep on the outer side.
const WORKSPACE_COLUMNS: Column[] = [
  { head: "Workspace" },
  { head: "Last Active", width: 106 },
  { head: "Interactions", num: true, width: 82 },
  { head: "Today", num: true, width: 84 },
  { head: "This Week", num: true, width: 84 },
  { head: "This Month", num: true, width: 84 },
  { head: "Last Month", num: true, width: 84 },
  { head: "Past Year", num: true, width: 80 + ROW_INSET },
];

// The columns of one workspace's interactions, with their widths set the same
// way. The worst cases are (1) the same stamp, (2) an 8-char session, or a whole
// one of digits alone, (3) an input count rounded to three significant figures
// ("28.4M"), (4) the Cache Read, Cache Write and Uncached headers, which are
// wider than any count rounded that way below them, (5) a seven-digit output
// count ("9,999,999"), (6) the Requests header, which is wider than any
// four-digit count ("9,999") below it, (7) a request time under ten hours ("9h
// 59min 59sec"), (8) a speed below 1000 ("999.99 tok/s"), and (9) a cost below
// $10,000 ("$9,999.99"). Here Model | Effort takes what is left. The wide columns
// split Input as its hover does, and show only where the table can spare them,
// and past that the whole of the session shows too (see `listCss`).
const LIST_COLUMNS: Column[] = [
  {
    head: { local: "When (Local)", utc: "When (UTC)" },
    width: 106 + ROW_INSET,
  },
  { head: "Session", width: 74, full: 278 },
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

// Those of all workspaces' interactions, which say which one each ran in. It and
// Model | Effort split what the others leave.
const ALL_COLUMNS: Column[] = [
  LIST_COLUMNS[0],
  { head: "Workspace" },
  ...LIST_COLUMNS.slice(1),
];

// What was last picked is remembered under these for the next time the tab opens:
// what the heat maps show, what the models are ranked by, and over which window.
// The time zone, which the overlay goes by as well, is remembered in `./zone`.
const MEASURE_KEY = "claudeSpeedometer.heatMapMeasure";
const RANK_KEY = "claudeSpeedometer.modelRank";
const PERIOD_KEY = "claudeSpeedometer.modelPeriod";

// The least width that Workspace keeps in the table of workspaces, which holds a
// name of some two dozen characters, and that a column of free text does in the
// list, which holds its header and a dozen characters, gutters included. Where
// the window cannot spare it and the widths set for the columns that always
// show, a table stops narrowing and scrolls sideways within its box instead.
const WORKSPACE_MIN_WIDTH = 160;
const FREE_MIN_WIDTH = 92;

// The least width that a column of free text keeps while the wide columns show,
// its gutter included, which holds a model label such as "claude-sonnet-5-5 |
// medium" (163px) whole. The wide columns repeat what Input's hover gives, and
// the whole session what its own does, so they take only the width that the
// free text can spare beyond this.
const FREE_WIDE_WIDTH = 176;

/** What a table takes across, in px, with `free` for a column of free text. */
function widthOf(columns: Column[], free: number): number {
  return columns.reduce((sum, c) => sum + (c.width ?? free), 0);
}

// What the cost totals take across, which is at most some 200px, and the gap to
// the ranking of the models, which is beside them in a tab as wide as
// TWO_COLUMNS_WIDTH.
const TOTALS_WIDTH = 200;
const TOTALS_GAP = 56;
const TWO_COLUMNS_WIDTH =
  TOTALS_WIDTH + TOTALS_GAP + RANKING_MIN_WIDTH - 2 * ROW_INSET;

// What the latest interaction takes across, for its title and a time as long as
// "20:48:48 UTC (59m ago)" (355px) to stay on one line, and the gap to the
// ranking, which is beside it instead in a tab as wide as TWO_BY_TWO_WIDTH. The
// totals are below it there, with the heat map beside them.
const LATEST_WIDTH = 356;
const LATEST_GAP = 10;
const TWO_BY_TWO_WIDTH = LATEST_WIDTH + LATEST_GAP + YEAR_MAP_WIDTH;

// The width of the tab from which the ranking has all of its columns. It goes by
// the tab rather than by the table, which has the room for them in a tab just too
// narrow for two columns as well, so that widening the tab takes none away again.
const FULL_RANKING_WIDTH =
  LATEST_WIDTH + LATEST_GAP + RANKING_FULL_WIDTH - 2 * ROW_INSET;

/** A table's column widths and header row, which change only with the time zone.
 *  A wide column's col and header carry the class that hides them until the table
 *  is wide, as its cell in each row does. */
function tableHead(columns: Column[], zone: Zone): string {
  return [
    "<colgroup>",
    ...columns.map((c) => {
      const cls = c.wide ? ' class="wide"' : "";
      const width = c.full ? `var(--full, ${c.width}px)` : `${c.width}px`;
      const style = c.width ? ` style="width:${width}"` : "";
      return `<col${cls}${style} />`;
    }),
    "</colgroup><thead><tr>",
    ...columns.map((c) => {
      const names = [c.num ? "num" : "", c.wide ? "wide" : ""].filter(Boolean);
      const cls = names.length > 0 ? ` class="${names.join(" ")}"` : "";
      const head = typeof c.head === "string" ? c.head : c.head[zone];
      return `<th${cls}>${escapeHtml(head)}</th>`;
    }),
    "</tr></thead>",
  ].join("");
}

/** The styles that go by the widths of a list's columns: its least width, below
 *  which it scrolls sideways, and the widths of its box from which it shows its
 *  wide columns too, and then the whole of what it shortens otherwise. */
function listCss(name: string, columns: Column[]): string {
  const least = columns.filter((c) => !c.wide);
  const wide = widthOf(columns, FREE_WIDE_WIDTH);
  const full = Math.max(...columns.map((c) => c.full ?? 0));
  const added = columns.find((c) => c.full)?.width ?? 0;
  return `
  .${name} { min-width: ${widthOf(least, FREE_MIN_WIDTH)}px; }
  @container (min-width: ${wide}px) {
    .${name} col.wide { display: table-column; }
    .${name} th.wide, .${name} td.wide { display: table-cell; }
  }
  @container (min-width: ${wide + full - added}px) {
    .${name} { --full: ${full}px; }
    .${name} .rest { display: inline; }
  }`;
}

/** A workspace as the tab shows it. */
interface ShownWorkspace extends WorkspaceActivity {
  name: string;
  /** Whether it is in a folder open in this window. */
  open: boolean;
}

/** What the page sends: that it has loaded, the time zone picked for all of the
 *  tab, what the heat maps were picked to show, what the models were picked to be
 *  ranked by, or over, the workspace clicked in the table, by its path, or that
 *  older interactions were asked for. */
interface PageMessage {
  type?:
    "ready" | "zone" | "measure" | "rank" | "period" | "workspace" | "older";
  zone?: unknown;
  measure?: unknown;
  rank?: unknown;
  period?: unknown;
  path?: unknown;
}

export class StatsPanel {
  private panel: vscode.WebviewPanel | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  // The body the page last received, so a redraw that changes nothing sends
  // nothing.
  private shown: string | undefined;
  // What the shades of the heat maps go by.
  private measure: Measure = "interactions";
  // What the models are ranked by, and over which window.
  private rank: Rank = "cost";
  private period: Period = "month";
  // The workspace whose interactions are listed, by its path, or null for those
  // of all, whether that was picked on the page, and how many interactions the
  // list goes back.
  private listed: { path?: string | null; picked: boolean; rows: number } = {
    picked: false,
    rows: LIST_ROWS,
  };

  constructor(
    private readonly store: SpeedStore,
    private readonly billing: BillingService,
    private readonly extensionUri: vscode.Uri,
    private readonly memory: vscode.Memento,
    private readonly onVisibilityChange: (visible: boolean) => void,
    private readonly onZonePick: () => void,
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
    this.panel.webview.onDidReceiveMessage((msg: PageMessage) => {
      if (msg?.type === "ready") this.redraw(true);
      else if (msg?.type === "zone") this.goBy(msg.zone);
      else if (msg?.type === "measure") this.shadeBy(msg.measure);
      else if (msg?.type === "rank") this.rankBy(msg.rank);
      else if (msg?.type === "period") this.rankOver(msg.period);
      else if (msg?.type === "workspace") this.pick(msg.path);
      else if (msg?.type === "older") {
        this.listed.rows += LIST_ROWS;
        this.redraw();
      }
    });
    // Every body carries the hover delay, so a changed one reaches the page
    // with a redraw.
    const config = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("editor.hover.delay")) this.redraw(true);
    });
    const measure = this.memory.get(MEASURE_KEY);
    if (isMeasure(measure)) this.measure = measure;
    const rank = this.memory.get(RANK_KEY);
    if (isRank(rank)) this.rank = rank;
    const period = this.memory.get(PERIOD_KEY);
    if (isPeriod(period)) this.period = period;
    this.shown = this.renderBody();
    this.panel.webview.html = wrapHtml(this.shown, newNonce(), hoverDelay());
    this.onVisibilityChange(true);
    this.timer = setInterval(() => this.redraw(), REFRESH_MS);
    this.panel.onDidDispose(() => {
      config.dispose();
      this.stopTimer();
      this.panel = undefined;
      this.shown = undefined;
      this.listed = { picked: false, rows: LIST_ROWS };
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

  /** Have days start, and times given, in the time zone picked on the page, in
   *  the tab and in the overlay, from now on. */
  private goBy(zone: unknown): void {
    if (!isZone(zone)) return;
    pickZone(this.memory, zone);
    this.redraw();
    this.onZonePick();
  }

  /** Shade the heat maps by what was picked on the page, now and the next time
   *  the tab opens. */
  private shadeBy(measure: unknown): void {
    if (!isMeasure(measure)) return;
    this.measure = measure;
    void this.memory.update(MEASURE_KEY, measure);
    this.redraw();
  }

  /** Rank the models by the column clicked on the page, now and the next time the
   *  tab opens. */
  private rankBy(rank: unknown): void {
    if (!isRank(rank)) return;
    this.rank = rank;
    void this.memory.update(RANK_KEY, rank);
    this.redraw();
  }

  /** Rank the models over the window picked on the page, likewise. */
  private rankOver(period: unknown): void {
    if (!isPeriod(period)) return;
    this.period = period;
    void this.memory.update(PERIOD_KEY, period);
    this.redraw();
  }

  /** List the interactions of the workspace clicked on the page, by its path, or
   *  those of all once it is clicked again. */
  private pick(workspace: unknown): void {
    if (typeof workspace !== "string") return;
    const path = workspace === this.listed.path ? null : workspace;
    this.listed = { path, picked: true, rows: LIST_ROWS };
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
      return this.renderAll(this.renderLatest(viewOf(latest, now), now), now);
    }
    // Before this machine has an interaction, others can have theirs to show.
    return this.store.getMachines().length > 0
      ? this.renderAll(this.renderEmpty(" on this machine"), now)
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
        <span class="muted">${fmtWhen(v.lastMs, now, pickedZone(this.memory))}</span>
      </div>

      <div class="hero">
        <span class="hero-num">${fmtTokPerSec(v.totalTokPerSec)}</span>
        <span class="hero-unit">tok/s</span>
      </div>

      <div class="hero-sub">Output Tokens (Thinking + Text) / Total Request Time</div>`;
  }

  /** The totals and the interactions of every machine counted, with what is said
   *  of the `latest` on this one ahead of them. */
  private renderAll(latest: string, now: number): string {
    const zone = pickedZone(this.memory);
    const costs = this.store.getCosts(now, zone);
    const activity = activityOf(
      this.store,
      addWindows(costs.map((part) => part.windows)),
      now,
      zone,
    );
    const { retention } = this.store.getSnapshot() ?? {};
    const kept = keptHistory(retention, cleanupPeriodDays(), now);
    const year = yearMap(activity.days, kept, this.measure, zone);
    const models = modelsOf(activity.turns, this.period, now, zone);
    return `
      <div class="overview">
        <div class="latest">
          ${zonePicker(zone, now)}${latest}
        </div>
        <hr />
        <div class="costs">
          <h3>Cost</h3>
          ${costTable(costs, zone, now)}${machinesLine(this.store.getMachines(), now, zone)}
        </div>
        <hr />
        <div class="models">
          <div class="heading">
            <div><h3>Models</h3>${periodPicker(this.period)}</div>
          </div>
          ${rankingTable(models, this.rank, this.period, activity.unplaced)}
        </div>
        <hr />
        <div class="activity">
          <div class="heading">
            <div><h3>Activity</h3>${measurePicker(this.measure)}</div>
            <span class="muted">${year.key}</span>
          </div>
          ${year.map}
          <p class="muted heat-foot">${year.total}${kept ? keptNote(kept) : ""}</p>
        </div>
      </div>

      <hr />
      <h3>Workspaces</h3>
      ${this.renderWorkspaces(activity, now, zone, kept)}
      <p class="muted note">An interaction is one prompt's API calls to one
      model, so a helper call on another model, such as the Haiku call that
      names a session, counts as its own. Those of every Claude Code session in
      the past year count here, whichever model or provider they ran on, for as
      long as Claude Code keeps its transcripts. A workspace is the folder a
      session runs in. Click one for its interactions, and again for those of
      all. Input adds up the prompt each of an interaction's calls sent, cache
      reads and writes included, with the breakdown on hover, and in columns of
      its own once the tab is wide enough. Request Time adds up how long each
      call took. Cost totals accrue from when telemetry was enabled. Days start
      at midnight in your time zone, or at midnight UTC once that is picked at
      the top right, and weeks on Sunday. Interactions Claude Code cannot price
      are costed from configured rates, and hovering such a cost says where its
      figure came from. One with no rate reads "unpriced", and any total that
      includes it is marked \u2265.</p>`;
  }

  /** The table of workspaces, and below it the interactions of one, or of all:
   *  week by week by the hour, then as a list. */
  private renderWorkspaces(
    activity: Activity,
    now: number,
    zone: Zone,
    kept: KeptHistory | undefined,
  ): string {
    const workspaces = arrange(activity.workspaces);
    if (workspaces.length === 0) {
      return `<p class="muted">No interactions in the past year.</p>`;
    }
    const { unplaced } = activity;
    const listed = this.choose(workspaces);
    const turns = listed?.turns ?? activity.turns;
    const all = listed?.count ?? workspaces.reduce((n, w) => n + w.count, 0);
    const interactions = selectRecent(turns, this.listed.rows);
    const older = all - interactions.length;
    const prices = this.billing.prices();
    const names = listed
      ? undefined
      : new Map(workspaces.map((w) => [w.path, w.name]));
    const weeks = weeksByHour(turns, now, zone, WEEKS_IN_VIEW);
    const from = Math.max(activity.days[0].startMs, kept?.fromMs ?? 0);
    const hours =
      weeks.length > 0
        ? hourMap(weeks, now, zone, from, this.measure)
        : undefined;
    // Another list is another element to the page, and so starts at its top, and
    // its hours at the latest. No path is only a star.
    const id = escapeHtml(listed?.path ?? "*");
    return `<div class="table-scroll workspaces-scroll">
        <table class="rows workspaces">
          ${tableHead(WORKSPACE_COLUMNS, zone)}
          <tbody>${workspaces
            .map((w) => workspaceRow(w, w === listed, zone))
            .join("")}${unplaced ? unplacedRow(unplaced) : ""}</tbody>
        </table>
      </div>

      <div class="heading of">
        <h3>Interactions in <span>${escapeHtml(listed?.name ?? "all workspaces")}</span></h3>
        ${hours ? `<span class="muted">${hours.key}</span>` : ""}
      </div>
      ${hours ? `<div class="heat-scroll hours-scroll" data-key="${id}">${hours.map}</div>` : ""}
      <div class="table-scroll list-scroll" data-key="${id}">
        <table class="rows list ${listed ? "of-one" : "of-all"}">
          ${tableHead(listed ? LIST_COLUMNS : ALL_COLUMNS, zone)}
          <tbody>${interactions
            .map((t) => interactionRow(t, now, zone, prices, names))
            .join("")}</tbody>
        </table>
        ${older > 0 ? `<button type="button" class="older" data-older>Show older interactions (${fmtInt(older)} more)</button>` : ""}
      </div>`;
  }

  /**
   * The workspace whose interactions to list, or undefined for all: what was
   * picked on the page, and until anything is, the one open in this window. In a
   * window whose folder has no interactions it stays with the one it began with,
   * the latest at the time, rather than switch whenever another has an
   * interaction.
   */
  private choose(workspaces: ShownWorkspace[]): ShownWorkspace | undefined {
    if (this.listed.path === null) return undefined;
    const before = workspaces.find((w) => w.path === this.listed.path);
    if (before && (this.listed.picked || before.open)) return before;
    const next = workspaces.find((w) => w.open) ?? before ?? workspaces[0];
    if (next !== before) {
      this.listed = { path: next.path, picked: false, rows: LIST_ROWS };
    }
    return next;
  }
}

/** How long history is kept, and that it is Claude Code's setting which says so,
 *  with how to have it kept for longer on hover. */
function keptNote({ days, setting }: KeptHistory): string {
  const text =
    setting === undefined
      ? `History kept for ${fmtDays(days)}, per Claude Code's cleanupPeriodDays setting`
      : `History kept for ${fmtDays(days)}, longer than Claude Code's cleanupPeriodDays setting of ${fmtInt(setting)}`;
  const more =
    `The speedometer has no limit of its own. It keeps its history for as long ` +
    `as Claude Code keeps its transcripts, by whole months, and always keeps ` +
    `this month and last month. That is 30 days unless cleanupPeriodDays says ` +
    `otherwise in ${fmtPath(settingsPath())}, where a higher number keeps both ` +
    `for longer.`;
  return `<span class="muted"${tip(more)}>${escapeHtml(text)}</span>`;
}

/** The workspaces in the order the table has them: those open in this window,
 *  then the others, each from the latest active, and the interactions whose
 *  workspace was not found last. */
function arrange(workspaces: WorkspaceActivity[]): ShownWorkspace[] {
  const names = workspaceNames(workspaces.map((w) => w.path).filter(Boolean));
  const folders = windowFolders();
  const rank = (w: ShownWorkspace): number => (w.open ? 0 : w.path ? 1 : 2);
  return workspaces
    .map((w) => ({
      ...w,
      name: names.get(w.path) ?? "Unknown",
      open: folders.some((folder) => isWithinDir(w.path, folder)),
    }))
    .sort((a, b) => rank(a) - rank(b) || b.lastMs - a.lastMs);
}

/** The folders open in this window, each also by the path it really has, which
 *  is the one Claude Code goes by where the folder was opened through a link. */
function windowFolders(): string[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter(({ uri }) => uri.scheme === "file")
    .flatMap(({ uri }) => {
      try {
        return [uri.fsPath, fs.realpathSync(uri.fsPath)];
      } catch {
        return [uri.fsPath];
      }
    });
}

/** A workspace's row: its name and where its folder is, with the full path on
 *  hover and the machines it was worked in on where another is among them, when
 *  it was last active, how many interactions it had, and what they cost. */
function workspaceRow(w: ShownWorkspace, listed: boolean, zone: Zone): string {
  const key = escapeHtml(w.path);
  const hover = [
    w.path || UNKNOWN_WORKSPACE,
    machinesOf(w.turns),
    listed && "Click again for the interactions of all workspaces.",
  ];
  const open = w.open ? `<span class="here">this window</span>` : "";
  return `<tr data-key="${key}" data-workspace="${key}"${listed ? ` class="listed"` : ""}>
          <td${tip(hover.filter(Boolean).join("\n"))}><div class="workspace"><button type="button" aria-pressed="${listed}">${escapeHtml(w.name)}</button>${open}<span class="in">${escapeHtml(fmtPath(parentOf(w.path)))}</span></div></td>
          <td${tip(fmtTimestamp(w.lastMs, zone))}>${fmtTimestampShort(w.lastMs, zone)}</td>
          <td class="num">${fmtInt(w.count)}</td>
          ${costCells(w.costs)}
        </tr>`;
}

/** The folder that a workspace's is in. Another machine's path can have the other
 *  kind of separator. */
function parentOf(workspace: string): string {
  return workspace.replace(/[/\\]+[^/\\]*[/\\]*$/, "");
}

/** The row of what the workspaces leave of the Cost section's totals. */
function unplacedRow(costs: WorkspaceCosts): string {
  return `<tr data-key="unplaced" class="muted">
          <td${tip(costOnlyTitle("workspaces"))}>${COST_ONLY}</td>
          <td></td>
          <td></td>
          ${costCells(costs)}
        </tr>`;
}

/** A row's cells for its cost over each window. */
function costCells(costs: WorkspaceCosts): string {
  const { today, week, month, lastMonth, year } = costs;
  return [today, week, month, lastMonth, year]
    .map((w) => {
      const zero = w.usd === 0 && !w.lowerBound ? " zero" : "";
      return `<td class="num${zero}"${markTip(w)}>${fmtCostWindow(w)}</td>`;
    })
    .join("");
}

/** The machines that interactions ran on, where another is among them: "On
 *  old-laptop", or "On this machine and old-laptop". */
function machinesOf(turns: readonly ListedTurn[]): string {
  const others = new Set(turns.map((t) => t.machine));
  const own = others.delete(undefined);
  if (others.size === 0) return "";
  const names = [...others].map(String).sort();
  if (own) names.unshift("this machine");
  return `On ${new Intl.ListFormat("en").format(names)}`;
}

/** An interaction's row in the list, with its workspace's name among those of all
 *  workspaces, given as `names` by path. */
function interactionRow(
  t: ListedTurn,
  now: number,
  zone: Zone,
  prices: PriceTable,
  names?: Map<string, string>,
): string {
  // An interaction of another machine's costs what it was counted at there, and
  // one filed with its month what it was counted at then, as their parts of the
  // totals do.
  const v = viewOf(t, now, t.machine || t.filed ? undefined : prices);
  const machine = t.machine && `On ${t.machine}`;
  const path = t.workspace ?? "";
  const pathTip = [path || UNKNOWN_WORKSPACE, machine].filter(Boolean);
  const workspace = names
    ? `<td${tip(pathTip.join("\n"))}>${escapeHtml(names.get(path) ?? "-")}</td>`
    : "";
  // Session column reads e.g. "3f0c6b1e", the start of the id, and the rest of it
  // too in a table wide enough.
  const id = v.sessionId ?? "";
  const rest = `<span class="rest">${escapeHtml(id.slice(8))}</span>`;
  const session = id ? escapeHtml(id.slice(0, 8)) + rest : "-";
  const sessionTip = [id, machine].filter(Boolean).join("\n");
  // Model column reads e.g. "claude-opus-5-5 | max": the id without a vendor
  // namespace (see fmtModel) plus the lowercased effort level.
  const name = fmtModel(v.model);
  const effort = v.effort ? v.effort.toLowerCase() : "";
  const model = effort ? `${name} | ${effort}` : name;
  // Input column reads e.g. "4.25M": every request's whole prompt, summed and
  // rounded (see fmtIntCompact). The tooltip has the exact count and its split
  // between the cache and the uncached remainder, which a wide table also shows
  // in the columns after it.
  const input = fmtIntCompact(v.totalInputTokens);
  // Cost column reads e.g. "$0.81", or "unpriced" where nothing could put a
  // figure on the interaction. A figure Claude Code did not supply, or its
  // absence, explains itself on hover.
  const costTip = costProvenance(v, t);
  // The key lets the page match each row to the one it already shows, so rows
  // arriving above leave the rest, and the scroll, in place. Percent-encoding
  // makes the NUL separators safe in an attribute.
  const key = encodeURIComponent(rowKey(t));
  return `<tr data-key="${key}">
          <td${tip(fmtTimestamp(v.lastMs, zone))}>${fmtTimestampShort(v.lastMs, zone)}</td>${workspace}
          <td class="session"${sessionTip ? tip(sessionTip) : ""}>${session}</td>
          <td${tip(modelDetail(v))}>${escapeHtml(model)}</td>
          <td class="num"${tip(inputHover(v))}>${input}</td>
          ${inputPartCell(v.cacheReadTokens)}
          ${inputPartCell(v.cacheCreationTokens)}
          ${inputPartCell(v.inputTokens)}
          <td class="num">${fmtInt(v.outputTokens)}</td>
          <td class="num">${fmtInt(v.requests)}</td>
          <td class="num">${fmtTime(v.totalMs)}</td>
          <td class="num">${speedCell(v.totalMs > 0 ? v.totalTokPerSec : undefined)}</td>
          <td class="num"${costTip ? tip(costTip) : ""}>${fmtPricedCost(v.cost)}</td>
        </tr>`;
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

const UNKNOWN_WORKSPACE =
  "Interactions of sessions whose transcript was not found, which is where " +
  "the folder a session runs in is read from.";

/** A time zone as the tab names it: "Local (PST)" or "UTC". */
function zoneName(zone: Zone, nowMs: number): string {
  return zone === "utc" ? "UTC" : `Local (${escapeHtml(fmtLocalZone(nowMs))})`;
}

/** Buttons that pick the time zone that all of the tab goes by, and the overlay
 *  with it. */
function zonePicker(picked: Zone, nowMs: number): string {
  const where = "in all of this tab and in the speedometer's overlay";
  return picker(
    "zone",
    "Time zone of the days and times",
    [
      [
        "local",
        zoneName("local", nowMs),
        `Start days at midnight in your time zone and show times in it, ${where}.`,
      ],
      [
        "utc",
        zoneName("utc", nowMs),
        `Start days at midnight UTC and show times in UTC, ${where}.`,
      ],
    ],
    picked,
  );
}

/** The Cost section: each window's total of all machines, under a header that
 *  names the time zone that its days are in. */
function costTable(costs: MachineCosts[], zone: Zone, nowMs: number): string {
  const rows = COST_ROWS.map(
    ([label, key]) => `<tr>
          <th scope="row">${label}</th>
          ${costCell(costs, key)}
        </tr>`,
  ).join("");
  return `<table class="cost">
        <thead><tr>
          <td></td>
          <th scope="col">${zoneName(zone, nowMs)}</th>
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
  return `<td${markTip(w, parts.length > 1 ? parts : [])}>${fmtCostWindow(w)}</td>`;
}

/** The hover of a total, if it has any: the lines given, then what each mark on
 *  it means. */
function markTip(w: CostWindow, lines: string[] = []): string {
  const all = [...lines, ...marksOf(w)];
  return all.length > 0 ? tip(all.join("\n")) : "";
}

/** The line below the totals that names the other machines in them and says how
 *  far each one's copy goes, or nothing where there are none. */
function machinesLine(
  machines: { name: string; updatedMs: number }[],
  nowMs: number,
  zone: Zone,
): string {
  if (machines.length === 0) return "";
  const named = machines.map(({ name, updatedMs }) => {
    const upTo = `up to ${fmtUpTo(updatedMs, nowMs, zone)}`;
    return machines.length === 1 ? `${name}, ${upTo}` : `${name} (${upTo})`;
  });
  const names = new Intl.ListFormat("en").format(named);
  return `
      <p class="muted machines">Includes ${escapeHtml(names)}</p>`;
}

/** Hover text for a row's Model cell: the full id, which the cell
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

/** Hover text for a row's Cost cell, saying where a figure Claude Code
 *  did not supply came from, or why there is none, so that a recomputed,
 *  remembered or missing figure explains itself. It names the endpoint the
 *  interaction went to, which is what decided the figure, and where there was
 *  none to resolve, says why on a line of its own, adding what would price
 *  the interaction when nothing did. Claude Code's own figure has nothing to
 *  explain and gets no hover, while web searches and auto mode checks billed
 *  by Anthropic say where their figure came from instead. An interaction of
 *  another machine's was priced there, or is to be, and one filed with its
 *  month keeps the cost it was filed at. */
function costProvenance(v: TurnView, t: ListedTurn): string | undefined {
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
  if (t.machine) {
    return v.cost.state === "unpriced"
      ? `${t.machine} has no rate for ${model} at ${where}. Set one there to price it.`
      : `Priced on ${t.machine}, at the rate that last applied there to ${model} at ${where}.`;
  }
  if (t.filed) {
    return v.cost.state === "unpriced"
      ? `No rate was configured for ${model} at ${where}, and the interaction is too old for one set now to price it.`
      : `Priced at the rate that last applied to ${model} at ${where}. The interaction is too old for a rate set now to change its cost.`;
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

/** Hover text for a row's Input cell. */
function inputHover(v: TurnView): string {
  return inputBreakdown(v.requests, {
    cacheRead: v.cacheReadTokens,
    cacheWrite: v.cacheCreationTokens,
    uncached: v.inputTokens,
  });
}

/** A row's cell for one part of its Input, in a column that shows only
 *  in a wide table: rounded as Input is, with the exact count on hover
 *  wherever the rounding drops digits. */
function inputPartCell(tokens: number): string {
  const cell = fmtIntCompact(tokens);
  const exact = fmtInt(tokens);
  const hover = cell === exact ? "" : tip(exact);
  return `<td class="num wide"${hover}>${cell}</td>`;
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

// The page's one script, which does three things.
//
// It patches each body the extension sends into the live page: a node is kept
// wherever the new markup has one of the same kind at the same position (a
// table row, wherever it has one with the same key), and only text and
// attributes that differ are rewritten, so the cell under the pointer stays
// the same element through a redraw. Only #content is patched, leaving the
// tooltip, this script, and the body's own attributes (where VS Code stamps
// its theme and role) as they are. Once the list is scrolled, the rows in view
// stay where they are as new ones arrive above them, and scrolled or not, the
// rows keep the shade they had. The list of another workspace is another
// element, and so starts at its top, as its hours do at the latest.
//
// It tells the extension which time zone is picked, what the heat maps are picked
// to show, what the models are to be ranked by, and over, which workspace is
// clicked, and when older interactions are asked for, and shows each once the body
// that comes back has it.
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
// Scrolling a table is not running down it: a scroll that carries a value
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
      else if (old.nodeName !== node.nodeName || keyOf(old) !== keyOf(node))
        live.replaceChild(node, old);
      else patch(old, node);
    });
    for (const old of have.slice(want.length)) old.remove();
  }
  function keyOf(node) {
    return node.nodeType === Node.ELEMENT_NODE ? node.getAttribute("data-key") : null;
  }
  function keyed(node) {
    return keyOf(node) !== null;
  }
  // Keyed children, the rows of a table, are matched by key rather than by
  // position, so a row keeps its element, and its value, when rows arrive
  // above it: only the new rows are added, and only the stale ones removed.
  function patchKeyed(live, want) {
    const have = new Map();
    for (const node of Array.from(live.childNodes)) {
      if (keyed(node)) have.set(keyOf(node), node);
    }
    let spot = live.firstChild;
    for (const node of want) {
      const key = keyOf(node);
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
  // The topmost row of the list not hidden under its header, once the list is
  // scrolled at all: the row a redraw holds in place.
  function topRow() {
    const box = content.querySelector(".list-scroll");
    if (!box || box.scrollTop === 0) return null;
    const edge = box.querySelector("thead").getBoundingClientRect().bottom;
    for (const row of box.querySelectorAll("tbody tr")) {
      if (row.getBoundingClientRect().bottom > edge) return row;
    }
    return null;
  }

  // Every other row of the list is shaded, by position, so an odd number of
  // rows arriving above a row would switch its shade, and with it that of every
  // row in view. Which rows are shaded switches too wherever that leaves more
  // of them as they were, and starts over with the list of another workspace.
  function rowPositions() {
    const rows = content.querySelectorAll("table.list tbody tr");
    return new Map(Array.from(rows, (row, i) => [row, i]));
  }
  function holdShades(before) {
    let kept = 0;
    let switched = 0;
    for (const [row, i] of rowPositions()) {
      if (!before.has(row)) continue;
      kept += 1;
      if ((i - before.get(row)) % 2) switched += 1;
    }
    if (kept === 0) content.classList.remove("shade-odd");
    else if (switched > kept / 2) content.classList.toggle("shade-odd");
  }

  // The text of an element's tooltip, or its name where that is the text.
  const textOf = (el) => el.dataset.tip || el.getAttribute("aria-label");
  function show(fade) {
    timer = 0;
    if (!target || !target.isConnected || !textOf(target)) return hide();
    tip.textContent = textOf(target);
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
  // A workspace's row and a figure's header take a click anywhere on them, and one
  // by the keyboard on the button that holds the name.
  document.addEventListener("click", (e) => {
    const row = e.target.closest("[data-workspace]");
    const zone = e.target.closest("[data-zone]");
    const option = e.target.closest("[data-measure]");
    const rank = e.target.closest("[data-rank]");
    const period = e.target.closest("[data-period]");
    if (row) vscode.postMessage({ type: "workspace", path: row.dataset.workspace });
    else if (zone) vscode.postMessage({ type: "zone", zone: zone.dataset.zone });
    else if (option) vscode.postMessage({ type: "measure", measure: option.dataset.measure });
    else if (rank) vscode.postMessage({ type: "rank", rank: rank.dataset.rank });
    else if (period) vscode.postMessage({ type: "period", period: period.dataset.period });
    else if (e.target.closest("[data-older]")) vscode.postMessage({ type: "older" });
    // Another ranking starts at its first model.
    const models = (rank || period) && content.querySelector(".models-scroll");
    if (models) models.scrollTop = 0;
  });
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
    // Rows arriving above the ones in view push them down, so a scrolled list
    // scrolls by as much. At the top, the new rows come into view.
    const row = topRow();
    const top = row ? row.getBoundingClientRect().top : 0;
    const positions = rowPositions();
    patchChildren(content, next.body);
    holdShades(positions);
    if (row && row.isConnected) {
      const box = row.closest(".list-scroll");
      box.scrollTop += row.getBoundingClientRect().top - top;
    }
    // The element under the pointer may be another one now, or have a new
    // value.
    if (!target) return;
    const el = pointed();
    if (el !== target) aim(el);
    else if (!textOf(target)) hide();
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
  /* The tab fills the window: the sections above the list keep their height,
     the list takes the rest and scrolls, and the note sits at the bottom. The
     height is the window's, less the body's padding. Its width decides which
     sections sit side by side. */
  #content {
    display: flex;
    flex-direction: column;
    min-height: calc(100vh - 24px);
    container: tab / inline-size;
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
  h3 span { text-transform: none; letter-spacing: normal; font-size: 12px; color: var(--vscode-foreground); }
  /* A heading with a word on what is below it at the end of its line. */
  .heading { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 2px 24px; margin-bottom: 8px; }
  .heading h3 { margin: 0; }
  .heading > span { line-height: 13px; }
  .heading.of { justify-content: flex-start; margin-top: 16px; }
  .heading.of .heat-key { margin-left: 10px; }
  /* One can have a picker beside it, drawn like VS Code's own segmented controls.
     The picker is taller than the line, which it reaches past on both sides, so
     that the heading stays level with that of the totals beside it. */
  .activity .heading { row-gap: 10px; }
  .heading > div { display: flex; flex-wrap: wrap; align-items: baseline; gap: 12px 14px; }
  .picker { display: inline-flex; flex-wrap: wrap; gap: 1px; margin: -5px 0; padding: 1px; border: 1px solid color-mix(in srgb, var(--vscode-foreground) 18%, transparent); border-radius: 6px; font-size: 12px; }
  .picker button { height: 18px; padding: 0 8px; border-radius: 4px; color: var(--vscode-descriptionForeground); line-height: 18px; text-transform: capitalize; white-space: nowrap; }
  .picker button:hover { color: var(--vscode-foreground); }
  .picker button[aria-pressed="true"] { color: var(--vscode-foreground); background: color-mix(in srgb, var(--vscode-foreground) 14%, transparent); }
  .vscode-high-contrast .picker { border-color: var(--vscode-contrastBorder); }
  .vscode-high-contrast .picker button[aria-pressed="true"] { outline: 1px solid var(--vscode-contrastActiveBorder); outline-offset: -1px; }
  button {
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  .head { display: flex; flex-wrap: wrap; align-items: center; gap: 0 8px; }
  .title { font-weight: 600; }
  .muted { color: var(--vscode-descriptionForeground); font-size: 12px; }
  .hero { margin: 12px 0 2px; display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; }
  .hero-num { font-size: 34px; font-weight: 700; line-height: 1; }
  .hero-unit { font-size: 14px; color: var(--vscode-descriptionForeground); }
  .hero-sub { font-size: 12px; color: var(--vscode-descriptionForeground); margin: 0; }
  /* The latest interaction, the totals, the ranking of the models and the heat
     map, one below the other with a rule between them. The totals have the ranking
     beside them where the tab has the width for it, and the heat map in a wider
     one, which the ranking is then above, beside the latest interaction. */
  .overview { position: relative; display: grid; grid-template-columns: minmax(0, 1fr); }
  .activity { max-width: ${YEAR_MAP_WIDTH}px; }
  /* What all of it goes by is picked at the top right of the tab, whatever is
     beside it there: the title and the time of the latest interaction, which wrap
     before they reach it, or the heading of the models. */
  .latest > .picker { float: right; margin: -3px 0 0 24px; }
  @container (min-width: ${TWO_COLUMNS_WIDTH}px) {
    .overview { grid-template-columns: ${TOTALS_WIDTH}px minmax(0, 1fr); column-gap: ${TOTALS_GAP}px; }
    .overview > * { grid-column: 1 / -1; }
    .overview > .costs { grid-column: 1; }
    .overview > .models { grid-column: 2; }
    .overview > hr:nth-of-type(2) { display: none; }
  }
  @container (min-width: ${TWO_BY_TWO_WIDTH}px) {
    .overview { grid-template-columns: ${LATEST_WIDTH}px minmax(0, 1fr); column-gap: ${LATEST_GAP}px; }
    .overview > .latest { grid-area: 1 / 1; }
    .latest > .picker { position: absolute; top: 0; right: 0; margin: -3px 0 0; }
    /* Its heading level with the title beside it, whose type is larger. */
    .overview > .models { grid-area: 1 / 2; margin-top: 2px; }
    .overview > .costs { grid-area: 3 / 1; }
    .overview > .activity { grid-area: 3 / 2; }
    .overview > hr:nth-of-type(3) { display: none; }
  }
  @container tab (min-width: ${FULL_RANKING_WIDTH}px) {
    .ranking col.wide { display: table-column; }
    .ranking th.wide, .ranking td.wide { display: table-cell; }
  }
  /* Labels and totals keep to their own widths, however wide the window, with
     the totals right-aligned in a column wide enough for a five-figure one with
     a mark, so that a total gaining a digit moves nothing. */
  table.cost { border-collapse: collapse; font-variant-numeric: tabular-nums; white-space: nowrap; }
  table.cost th { font-weight: normal; color: var(--vscode-descriptionForeground); text-align: left; }
  table.cost th, table.cost td { padding: 0; }
  table.cost tr > :not(:first-child) { min-width: 7em; padding-left: 24px; text-align: right; }
  table.cost thead th { font-size: 12px; font-weight: 500; }
  table.cost tbody tr > * { padding-top: 5px; }
  /* Without a last line of one short word, such as the AM of a time. */
  .machines { margin: 8px 0 0; text-wrap: pretty; }
${HEAT_MAP_CSS}
  /* A table that scrolls within its box, whose text lines up with that of the
     sections above, and whose width, which the table fills, decides what the
     table shows. */
  .table-scroll { flex: none; margin: 0 -${ROW_INSET}px; overflow: auto; scrollbar-gutter: stable; container-type: inline-size scroll-state; }
  /* Shows every workspace while they are few, and otherwise eight and a half,
     the cut one being the cue that more follow, or less in a short window. */
  .workspaces-scroll { max-height: min(${19 + 8.5 * 21}px, 33vh); }
  /* Grows from nothing into the height the other sections leave, so the page
     itself scrolls only once that falls short of the header and five rows.
     The page script holds the rows in view in place as rows arrive, which
     the browser's own scroll anchoring does not do for this table. */
  .list-scroll { flex: 1 1 0px; min-height: 114px; overflow-anchor: none; }
  /* The hours are an overview of the list below them. The weeks in view fill
     the box, with none cut short as a cue that more follow, so its scrollbar is
     the cue: one of the page's own, since macOS hides the system's, and looking
     slimmer than the strip that takes the pointer. */
  .hours-scroll { margin-bottom: 10px; scrollbar-color: auto; }
  .hours-scroll::-webkit-scrollbar { height: 10px; }
  .hours-scroll::-webkit-scrollbar-thumb { border: 3px solid transparent; border-radius: 5px; background-clip: padding-box; }
  /* As wide as the window, the columns of free text taking what the others
     leave, down to the least width that they keep (see WORKSPACE_MIN_WIDTH and
     FREE_MIN_WIDTH), below which the table scrolls sideways within its box. */
  table.rows { width: 100%; border-collapse: collapse; table-layout: fixed; font-variant-numeric: tabular-nums; font-size: 12px; }
  .workspaces { min-width: ${widthOf(WORKSPACE_COLUMNS, WORKSPACE_MIN_WIDTH)}px; }
  /* The wide columns show only where every column fits with those of free text
     keeping FREE_WIDE_WIDTH, a column and its cells hiding together so that no
     cell shifts into another's column. */
  .list .wide, .list .rest { display: none; }
${listCss("of-one", LIST_COLUMNS)}${listCss("of-all", ALL_COLUMNS)}
  /* A click takes the whole id, for claude --resume. */
  .session { user-select: all; }
  /* Rows scroll under the header, so it takes the editor background that VS
     Code shows behind the page. */
  table.rows thead { position: sticky; top: 0; z-index: 1; background: var(--vscode-editor-background); }
  /* With rows scrolled out of sight above, the header casts the shadow VS
     Code's own lists show at their top edge. */
  @container scroll-state(scrollable: top) {
    table.rows thead { box-shadow: 0 6px 6px -6px var(--vscode-scrollbar-shadow); }
  }
  table.rows th { font-weight: 500; color: var(--vscode-descriptionForeground); text-align: left; }
  table.rows th, table.rows td { padding: 2px 0; }
  table.rows th:not(:last-child), table.rows td:not(:last-child) { padding-right: 12px; }
  table.rows tr > :first-child { padding-left: ${ROW_INSET}px; }
  table.rows tr > :last-child { padding-right: ${ROW_INSET}px; }
  table.rows th.num, table.rows td.num { text-align: right; }
  table.rows th, table.rows td { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* Every other row of the list is shaded, in the color VS Code gives the odd
     rows of its own tables, which high contrast themes leave out. The page
     script switches which rows those are as rows arrive (see holdShades). */
  #content:not(.shade-odd) .list tbody tr:nth-child(even),
  #content.shade-odd .list tbody tr:nth-child(odd) { background: var(--vscode-tree-tableOddRowsBackground); }
  table.rows .unit { color: var(--vscode-descriptionForeground); font-size: 11px; }
${RANKING_CSS}
  /* A workspace's row is picked like an item of VS Code's own lists. Its height
     is set, 21px below a header of 19px, for the box to cut one in half. */
  .workspaces { line-height: 15px; }
  .workspaces tbody td { padding-top: 3px; padding-bottom: 3px; }
  tr[data-workspace] { cursor: pointer; }
  tr[data-workspace]:hover { background: var(--vscode-list-hoverBackground); }
  tr.listed, tr.listed:hover { background: var(--vscode-list-inactiveSelectionBackground); }
  .vscode-high-contrast tr.listed { outline: 1px solid var(--vscode-contrastActiveBorder); outline-offset: -1px; }
  /* One line, of which only what fits shows: after the name, the mark of the
     window's own, and where the folder is, each dropping to a line out of sight
     where there is no room for it, so that neither takes any from the name. */
  .workspace { display: flex; flex-wrap: wrap; align-items: center; gap: 0 8px; height: 15px; overflow: hidden; }
  .workspace > * { overflow: hidden; text-overflow: ellipsis; }
  .workspace button { max-width: 100%; }
  .workspace .in { flex: 1 1 80px; min-width: 0; }
  .here { box-sizing: border-box; height: 15px; padding: 0 4px; border: 1px solid color-mix(in srgb, currentColor 40%, transparent); border-radius: 3px; font-size: 10px; line-height: 13px; }
  .here, .in, .zero { color: var(--vscode-descriptionForeground); }
  /* Clear of the scrollbar that macOS lays over the bottom of the box. */
  .older { position: sticky; left: ${ROW_INSET}px; margin: 6px 0 18px ${ROW_INSET}px; font-size: 12px; color: var(--vscode-textLink-foreground); }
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
