// What the stats tab's views of the history are drawn from: the past year's
// interactions by the day they ended on, by the workspace they ran in, by the
// model that served them, and week by week by the hour. Every interaction counts,
// whichever model or provider served it and whichever machine it ran on, and days
// and hours are those of the time zone that the tab goes by.

import { fmtModel } from "./format";
import { ListedTurn, SpeedStore } from "./store";
import {
  CostWindow,
  CostWindows,
  bankedCost,
  isListed,
  isUnpriced,
  promptTokens,
  windowBounds,
} from "./types";
import { Zone, partsOf, startOf } from "./zone";

const DAY_MS = 24 * 60 * 60 * 1000;

// The weeks of the heat map, this one included. They reach back a year, to the
// Sunday that starts the week it began in.
const WEEKS = 53;

// The least that a figure of the ledger and what its interactions add up to
// differ by for the difference to be shown, which is half a cent.
const LEAST_GAP_USD = 0.005;

/** A stretch of time, by the interactions that ended in it. */
export interface ActivityCell {
  count: number;
  /** Tokens of the prompts sent, which is what the list has as Input. */
  input: number;
  output: number;
  cost: CostWindow;
}

/** One day of the past year. */
export interface ActivityDay extends ActivityCell {
  startMs: number;
  /** Whether part of its cost is that of interactions no longer kept, which the
   *  other figures therefore leave out. */
  incomplete: boolean;
}

/** One week by the hour. */
export interface ActivityWeek {
  /** When its Sunday starts. */
  startMs: number;
  /** Its hours, 24 for each day. */
  hours: ActivityCell[];
  /** Whether it is one from before the first interaction, there to fill the
   *  view. */
  filler: boolean;
}

/** A cost over each window that the Cost section totals, and over the whole past
 *  year. */
export type WorkspaceCosts = CostWindows & { year: CostWindow };

/** The past year of one workspace. */
export interface WorkspaceActivity {
  /** Its path, or "" for the interactions whose workspace was not found. */
  path: string;
  /** All that ran in it, in no order. */
  turns: ListedTurn[];
  /** How many of those are interactions to list. */
  count: number;
  /** When the latest of them ended. */
  lastMs: number;
  costs: WorkspaceCosts;
}

/** What one model did over a window. */
export interface ModelActivity extends ActivityCell {
  /** What tells it from the others (see {@link modelKey}). */
  key: string;
  /** Its interactions by each id that it was reported under. */
  ids: Map<string, number>;
  /** Its interactions by effort level, of those that had one. */
  efforts: Map<string, number>;
  requests: number;
  /** The parts of `input`. */
  cacheRead: number;
  cacheWrite: number;
  uncached: number;
  /** How long its requests took, in ms, and the output of those with a time on
   *  record, which a row of auto mode checks has none of. */
  requestMs: number;
  timedOutput: number;
}

export interface Activity {
  /** All that ran in the year, in no order. */
  turns: ListedTurn[];
  /** From a Sunday to today. */
  days: ActivityDay[];
  /** In no order. */
  workspaces: WorkspaceActivity[];
  /** What the Cost section's totals have beyond the workspaces', and beyond the
   *  models' as well: the cost of interactions no longer kept, so that neither is
   *  known of them. Undefined where it comes to nothing. */
  unplaced?: WorkspaceCosts;
}

/**
 * The past year of all machines, by the days of `zone`. Each interaction costs
 * what it was counted at in the cost ledger, so that the workspaces add up to
 * `totals`, which are the ledger's by the same days.
 *
 * The ledger can have more than its interactions do: through 1.9.4 they were
 * dropped after 7 days, or past the newest 1,000, and only their days' costs
 * stayed. What they cost is told apart by UTC day, as the ledger is kept, since
 * most of its days no longer say how they fall across their hours.
 */
export function activityOf(
  store: SpeedStore,
  totals: CostWindows,
  nowMs: number,
  zone: Zone,
): Activity {
  const starts = dayStarts(nowMs, zone);
  const days = starts.map((startMs): ActivityDay => ({
    startMs,
    ...emptyCell(),
    incomplete: false,
  }));
  const workspaces = new Map<string, WorkspaceActivity>();
  const bounds = windowBounds(nowMs, zone);
  const counted = new Map<number, number>(); // USD by UTC day, from the epoch
  const turns = store.getTurns(starts[0]);
  for (const t of turns) {
    const { usd, add } = costAdder(t);
    addTurn(days[indexOfDay(starts, t.lastMs)], t, add);
    const utcDay = Math.floor(t.lastMs / DAY_MS);
    counted.set(utcDay, (counted.get(utcDay) ?? 0) + usd);

    const path = t.workspace ?? "";
    let workspace = workspaces.get(path);
    if (!workspace) {
      workspace = { path, turns: [], count: 0, lastMs: 0, costs: noCosts() };
      workspaces.set(path, workspace);
    }
    workspace.turns.push(t);
    if (isListed(t)) workspace.count += 1;
    workspace.lastMs = Math.max(workspace.lastMs, t.lastMs);
    for (const key of WINDOWS) {
      const [fromMs, toMs] = bounds[key];
      if (t.lastMs >= fromMs && t.lastMs < toMs) add(workspace.costs[key]);
    }
    add(workspace.costs.year);
  }

  let unplacedUsd = 0;
  for (const [key, usd] of store.getDailyCosts()) {
    const startMs = Date.parse(key);
    // A day from before the first one here may have interactions from then too.
    if (startMs < starts[0]) continue;
    const gap = usd - (counted.get(startMs / DAY_MS) ?? 0);
    if (gap < LEAST_GAP_USD) continue;
    // Counted on the day here with most of it, as in the cost windows.
    const day = days[indexOfDay(starts, startMs + DAY_MS / 2)];
    day.cost.usd += gap;
    day.incomplete = true;
    unplacedUsd += gap;
  }
  return {
    turns,
    days,
    workspaces: [...workspaces.values()],
    unplaced: unplacedOf(totals, [...workspaces.values()], unplacedUsd),
  };
}

/** What a turn cost, and what adds it to a total. */
function costAdder(t: ListedTurn): {
  usd: number;
  add: (total: CostWindow) => void;
} {
  const cost = bankedCost(t);
  const usd = cost.state === "unpriced" ? 0 : cost.usd;
  const unpriced = isUnpriced(t, cost);
  const add = (total: CostWindow): void => {
    total.usd += usd;
    if (unpriced) total.lowerBound = true;
  };
  return { usd, add };
}

/** Count a turn in a stretch of time, with what adds its cost. */
function addTurn(
  cell: ActivityCell,
  t: ListedTurn,
  addCost: (total: CostWindow) => void,
): void {
  if (isListed(t)) cell.count += 1;
  cell.input += promptTokens(t);
  cell.output += t.outputTokens;
  addCost(cell.cost);
}

/** What each model did over one of the windows that a workspace's costs go by, in
 *  no order. Like the workspaces, they add up to the Cost section's totals, but
 *  for what {@link Activity.unplaced} has of the window. */
export function modelsOf(
  turns: readonly ListedTurn[],
  window: keyof WorkspaceCosts,
  nowMs: number,
  zone: Zone,
): ModelActivity[] {
  const [fromMs, toMs] =
    window === "year"
      ? [-Infinity, Infinity]
      : windowBounds(nowMs, zone)[window];
  const models = new Map<string, ModelActivity>();
  for (const t of turns) {
    if (t.lastMs < fromMs || t.lastMs >= toMs) continue;
    const id = t.model ?? "";
    const key = modelKey(id);
    let model = models.get(key);
    if (!model) {
      model = {
        ...emptyCell(),
        key,
        ids: new Map(),
        efforts: new Map(),
        requests: 0,
        cacheRead: 0,
        cacheWrite: 0,
        uncached: 0,
        requestMs: 0,
        timedOutput: 0,
      };
      models.set(key, model);
    }
    addTurn(model, t, costAdder(t).add);
    model.requests += t.requests;
    model.cacheRead += t.cacheReadTokens;
    model.cacheWrite += t.cacheCreationTokens;
    model.uncached += t.inputTokens;
    model.requestMs += t.totalDurationMs;
    if (t.totalDurationMs > 0) model.timedOutput += t.outputTokens;
    const listed = isListed(t) ? 1 : 0;
    model.ids.set(id, (model.ids.get(id) ?? 0) + listed);
    const effort = t.effort?.toLowerCase();
    if (effort) {
      model.efforts.set(effort, (model.efforts.get(effort) ?? 0) + listed);
    }
  }
  return [...models.values()];
}

/** What the ids of one model have in common: the name that the list shows for
 *  each, in one case and with its parts set apart one way. A gateway can report
 *  as "Claude Fable 5.2" what Anthropic reports as "claude-fable-5-2", and a
 *  provider puts a namespace of its own before the name. */
function modelKey(id: string): string {
  return fmtModel(id)
    .toLowerCase()
    .replace(/[\s.]+/g, "-");
}

/** Several stretches of time as one. */
export function sumOf(cells: readonly ActivityCell[]): ActivityCell {
  const sum = emptyCell();
  for (const { count, input, output, cost } of cells) {
    sum.count += count;
    sum.input += input;
    sum.output += output;
    sum.cost.usd += cost.usd;
    sum.cost.lowerBound ||= cost.lowerBound;
  }
  return sum;
}

/** The weeks from the first of the past year in which any of `turns` was an
 *  interaction to the last, the oldest first, by the hour each ended in. Ending
 *  there rather than today, they show when a workspace was last worked in. Where
 *  they are fewer than `least`, the weeks before them make up the number. */
export function weeksByHour(
  turns: readonly ListedTurn[],
  nowMs: number,
  zone: Zone,
  least: number,
): ActivityWeek[] {
  const starts = dayStarts(nowMs, zone);
  let first = Infinity;
  let last = -Infinity;
  for (const t of turns) {
    if (!isListed(t)) continue;
    const week = Math.floor(indexOfDay(starts, t.lastMs) / 7);
    first = Math.min(first, week);
    last = Math.max(last, week);
  }
  if (first > last) return [];
  const from = Math.min(first, last + 1 - least);
  const { year, month, date } = partsOf(starts[0], zone);
  const weeks = Array.from({ length: last + 1 - from }, (_, i) => ({
    startMs: startOf(zone, year, month, date + 7 * (from + i)),
    hours: Array.from({ length: 7 * 24 }, emptyCell),
    filler: from + i < first,
  }));
  for (const t of turns) {
    const day = indexOfDay(starts, t.lastMs);
    const week = weeks[Math.floor(day / 7) - from];
    if (!week) continue;
    const hour = week.hours[(day % 7) * 24 + partsOf(t.lastMs, zone).hour];
    addTurn(hour, t, costAdder(t).add);
  }
  return weeks;
}

const WINDOWS = ["today", "week", "month", "lastMonth"] as const;

const nothing = (): CostWindow => ({
  usd: 0,
  lowerBound: false,
  approximate: false,
});

const emptyCell = (): ActivityCell => ({
  count: 0,
  input: 0,
  output: 0,
  cost: nothing(),
});

const noCosts = (): WorkspaceCosts => ({
  today: nothing(),
  week: nothing(),
  month: nothing(),
  lastMonth: nothing(),
  year: nothing(),
});

/** See {@link Activity.unplaced}. Each window's part is what its total has
 *  beyond the workspaces', a mark that none of them carries included. */
function unplacedOf(
  totals: CostWindows,
  workspaces: readonly WorkspaceActivity[],
  yearUsd: number,
): WorkspaceCosts | undefined {
  const costs = noCosts();
  costs.year.usd = yearUsd;
  for (const key of WINDOWS) {
    const { usd, lowerBound, approximate } = totals[key];
    const placed = workspaces.map((w) => w.costs[key]);
    const gap = placed.reduce((rest, w) => rest - w.usd, usd);
    costs[key] = {
      usd: gap < LEAST_GAP_USD ? 0 : gap,
      lowerBound: lowerBound && !placed.some((w) => w.lowerBound),
      approximate: approximate && gap >= LEAST_GAP_USD,
    };
  }
  const some = Object.values(costs).some((w) => w.usd > 0 || w.lowerBound);
  return some ? costs : undefined;
}

/** When each day of the past year starts, up to today. */
function dayStarts(nowMs: number, zone: Zone): number[] {
  const { year, month, date, weekday } = partsOf(nowMs, zone);
  const before = 7 * (WEEKS - 1) + weekday;
  return Array.from({ length: before + 1 }, (_, i) =>
    startOf(zone, year, month, date - before + i),
  );
}

/** Which of the days an instant at or after the first is on. A day can be an
 *  hour or so off from 24 of them, where the clocks change. One past the last
 *  is on the last, as in the cost windows, which are open to the future. */
function indexOfDay(starts: readonly number[], ms: number): number {
  let i = Math.min(Math.floor((ms - starts[0]) / DAY_MS), starts.length - 1);
  while (i + 1 < starts.length && starts[i + 1] <= ms) i++;
  while (starts[i] > ms) i--;
  return i;
}

/** A name for each workspace: its innermost folder ("~/src/web-app" ->
 *  "web-app"), which is what identifies a project at a glance, after as many of
 *  the folders around it as tell it from another of the same name. Splits on
 *  both separators, so that a Windows path resolves too. A path with no folder
 *  in it (e.g. "/") is its own name. */
export function workspaceNames(paths: readonly string[]): Map<string, string> {
  const ending = (path: string, folders: number): string =>
    path.split(/[/\\]/).filter(Boolean).slice(-folders).join("/") || path;
  const names = new Map<string, string>();
  let unnamed = [...paths];
  for (let folders = 1; unnamed.length > 0; folders++) {
    const count = new Map<string, number>();
    for (const path of unnamed) {
      const name = ending(path, folders);
      count.set(name, (count.get(name) ?? 0) + 1);
    }
    unnamed = unnamed.filter((path) => {
      const name = ending(path, folders);
      // Nothing is left to tell a path by that has no folder further out.
      const told = count.get(name) === 1 || ending(path, folders + 1) === name;
      if (told) names.set(path, name);
      return !told;
    });
  }
  return names;
}
