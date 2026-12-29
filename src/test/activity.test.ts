// The past year that the stats tab draws its heat map, its workspaces and its
// models from: which interactions each day, each workspace and each model has,
// wherever they are kept, how many tokens they used, and what they cost against
// the totals.

import { after, afterEach, beforeEach, test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  CostWindows,
  Snapshot,
  Turn,
  bankedCost,
  bankedSplits,
  isUnpriced,
  splitTotal,
  turnKey,
  utcMonthKey,
} from "../types";
import type { Zone } from "../zone";

// The shared state and the history are under a home directory fixed when these
// modules load, so they load only once it is a scratch one.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "speedometer-activity-"));
process.env.HOME = HOME;
after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const { activityOf, modelsOf, sumOf, weeksByHour, workspaceNames } =
  require("../activity") as typeof import("../activity");
type Activity = import("../activity").Activity;
type ActivityCell = import("../activity").ActivityCell;
const { SpeedStore } = require("../store") as typeof import("../store");

const DIR = path.join(HOME, ".claude-speedometer");
const MACHINES = path.join(DIR, "machines");
const DAY_MS = 24 * 60 * 60 * 1000;
const LA = "America/Los_Angeles";
// A Tuesday, 5:30 PM in Los Angeles and already Wednesday in UTC.
const NOW = Date.parse("2026-12-23T01:30:00Z");

const realNow = Date.now;
const tz = process.env.TZ;
let nowMs = NOW;
beforeEach(() => {
  nowMs = NOW;
  Date.now = () => nowMs;
  process.env.TZ = LA;
});
afterEach(() => {
  Date.now = realNow;
  if (tz === undefined) delete process.env.TZ;
  else process.env.TZ = tz;
  fs.rmSync(DIR, { recursive: true, force: true });
});

let prompts = 0;

/** An interaction ending at `iso` that Claude Code costs at $1. */
function turn(iso: string | number, more: Partial<Turn> = {}): Turn {
  const ms = new Date(iso).getTime();
  return {
    promptId: `p${++prompts}`,
    startMs: ms,
    lastMs: ms,
    requests: 1,
    inputTokens: 1,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalDurationMs: 1_000,
    costUsd: 1,
    costBasis: "upstream",
    model: "claude-opus-5-6",
    workspace: "/src/app",
    ...more,
  };
}

/** What an interaction on another provider has in place of Claude Code's cost:
 *  what it was last priced at, or nothing where it never was. */
const priced = (usd?: number): Partial<Turn> => ({
  model: "glm-5.3",
  costBasis: "local",
  costUsd: 0,
  ...(usd === undefined
    ? {}
    : {
        lastRate: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        lastPricedUsd: usd,
      }),
});

/** Put a history in place as a leader leaves it: `state` in the shared state,
 *  `filed` in their months' files, and a ledger that counts both. */
function write(
  state: Turn[],
  { filed = [], dir = DIR, ...extra }: Partial<Snapshot> & Files = {},
): void {
  const splits = bankedSplits([...state, ...filed]);
  const daily = [...splits].map(([day, s]) => [day, splitTotal(s)] as const);
  const unpriced = [...splits].filter(([, s]) => s.unpriced.length > 0);
  const snap: Snapshot = {
    version: 9,
    updatedMs: nowMs,
    turns: state,
    dailyCost: Object.fromEntries(daily),
    unpricedDays: unpriced.map(([day]) => day),
    daySplits: Object.fromEntries(splits),
    ...extra,
  };
  fs.mkdirSync(path.join(dir, "history"), { recursive: true });
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(snap));
  for (const t of filed) file(t, dir);
}
interface Files {
  filed?: Turn[];
  dir?: string;
}
function file(t: Turn, dir = DIR): void {
  const month = `${utcMonthKey(t.lastMs)}.jsonl`;
  const line = `${JSON.stringify(t)}\n`;
  fs.appendFileSync(path.join(dir, "history", month), line);
}

const drawn = (store = new SpeedStore(), zone: Zone = "local"): Activity =>
  activityOf(store, store.getCostWindows(nowMs, zone), nowMs, zone);
/** The days with anything on them, by local date. */
function days(activity = drawn()): Record<string, string> {
  const busy = activity.days.filter((d) => d.count > 0 || d.cost.usd > 0);
  return Object.fromEntries(
    busy.map(({ startMs, count, cost, incomplete }) => [
      new Date(startMs).toDateString(),
      `${count} for ${cost.lowerBound ? "at least " : ""}$${cost.usd}` +
        (incomplete ? " and more" : ""),
    ]),
  );
}
const usd = (w: CostWindows): number[] =>
  [w.today, w.week, w.month, w.lastMonth].map((x) => x.usd);

test("a day has every interaction that ended on it by local time, whatever ran it", () => {
  const webSearch = { requestIds: ["r"], searches: 1 };
  const autoModeChecks = { keys: ["c"], unpriced: 0 };
  write([
    turn("2026-12-21T07:59:59.999Z"),
    turn("2026-12-21T08:00:00Z"),
    turn("2026-12-21T20:00:00Z", priced(2)),
    turn("2026-12-22T07:59:59.999Z", { webSearch, costUsd: 4 }),
    // Begun the day before, and with no reply but still run.
    turn("2026-12-22T08:00:00Z", { startMs: Date.parse("2026-12-22T07:00Z") }),
    turn("2026-12-22T09:00:00Z", { autoModeChecks, outputTokens: 0 }),
    turn("2026-12-22T10:00:00Z", priced()),
    // Not an interaction, but not free either.
    turn("2026-12-23T01:00:00Z", { outputTokens: 0, costUsd: 8 }),
  ]);
  assert.deepEqual(days(), {
    "Sun Dec 20 2026": "1 for $1",
    "Mon Dec 21 2026": "3 for $7",
    "Tue Dec 22 2026": "3 for at least $10",
  });
});

test("days and hours have the tokens of all that ran, the cache's among the input", () => {
  write([
    turn("2026-12-22T01:10:00Z", {
      inputTokens: 1,
      cacheReadTokens: 20,
      cacheCreationTokens: 300,
      outputTokens: 4_000,
    }),
    // Of any provider, priced or not.
    turn("2026-12-22T01:50:00Z", { ...priced(), inputTokens: 5 }),
    // Not an interaction, but its prompt was sent.
    turn("2026-12-22T02:00:00Z", { inputTokens: 60, outputTokens: 0 }),
  ]);
  const activity = drawn();
  const figures = ({ count, input, output, cost }: ActivityCell) => [
    count,
    input,
    output,
    cost.usd,
    cost.lowerBound,
  ];
  // Monday by local time, at 5 and 6 PM.
  const busy = activity.days.filter((day) => day.input > 0);
  assert.deepEqual(
    busy.map((day) => [new Date(day.startMs).toDateString(), figures(day)]),
    [["Mon Dec 21 2026", [2, 386, 4_001, 2, true]]],
  );
  const [{ hours }] = weeksByHour(activity.turns, nowMs, "local", 1);
  assert.deepEqual(figures(hours[24 + 17]), [2, 326, 4_001, 1, true]);
  assert.deepEqual(figures(hours[24 + 18]), [0, 60, 0, 1, false]);
  // However they are taken apart, they add up to the same.
  const whole = figures(sumOf(activity.days));
  assert.deepEqual(whole, [2, 386, 4_001, 2, true]);
  assert.deepEqual(figures(sumOf(hours)), whole);
  assert.deepEqual(figures(sumOf([])), [0, 0, 0, 0, false]);
});

test("the year is the last 365 days, from the Sunday of the week they start in", () => {
  for (let i = 0; i < 7; i++) {
    nowMs = NOW + i * DAY_MS;
    const { days } = drawn();
    const [first, last] = [days[0], days[days.length - 1]].map(
      ({ startMs }) => new Date(startMs),
    );
    const today = new Date(nowMs);
    assert.equal(first.getDay(), 0);
    assert.equal(last.toDateString(), today.toDateString());
    // The last 365 days, and those of the first week before them.
    assert.equal(days.length, 365 + today.getDay());
  }
});

test("each day is right in any time zone, across its clock changes", () => {
  // Clocks that change at midnight, by half an hour, and past twelve hours from
  // UTC among them.
  for (const zone of [
    LA,
    "America/Santiago",
    "Australia/Lord_Howe",
    "Pacific/Auckland",
    "Asia/Kolkata",
  ]) {
    process.env.TZ = zone;
    const turns: Turn[] = [];
    const expected: Record<string, number> = {};
    const today = new Date(nowMs);
    const [y, m, d] = [today.getFullYear(), today.getMonth(), today.getDate()];
    for (let ago = 0; ago < 360; ago++) {
      const midnight = new Date(y, m, d - ago).getTime();
      for (const off of [-1, 0, 1, 11 * 3_600_000]) {
        const ms = midnight + off;
        if (ms > nowMs) continue;
        turns.push(turn(ms));
        const date = new Date(ms).toDateString();
        expected[date] = (expected[date] ?? 0) + 1;
      }
    }
    write(turns);
    const counts = drawn().days.map(({ startMs, count }) => [
      new Date(startMs).toDateString(),
      count,
    ]);
    const some = Object.fromEntries(counts.filter(([, count]) => count));
    assert.deepEqual(
      some,
      Object.fromEntries(Object.entries(expected).reverse()),
      zone,
    );
    fs.rmSync(DIR, { recursive: true });
  }
});

test("by UTC, the year is that of a machine set to UTC, whatever this one's zone", () => {
  const turns = busy(368).map((t, i) => ({ ...t, model: `m${i % 3}` }));
  write(turns.slice(400), { filed: turns.slice(0, 400) });
  /** All that the tab draws from the history. */
  const all = (zone: Zone) => {
    const store = new SpeedStore();
    const activity = drawn(store, zone);
    const windows = ["today", "week", "month", "lastMonth", "year"] as const;
    return {
      activity,
      totals: store.getCostWindows(nowMs, zone),
      models: windows.map((w) => modelsOf(activity.turns, w, nowMs, zone)),
      weeks: weeksByHour(activity.turns, nowMs, zone, 12),
    };
  };
  // In the evening in the Americas, and past midnight in UTC, on the first day of
  // a week, a month and a year by UTC among others.
  for (const now of [
    "2026-12-23T01:30Z",
    "2026-12-20T03:00Z",
    "2027-01-01T02:00Z",
  ]) {
    nowMs = Date.parse(now);
    process.env.TZ = "UTC";
    const expected = all("local");
    for (const zone of [LA, "Pacific/Auckland", "Asia/Kathmandu", "UTC"]) {
      process.env.TZ = zone;
      assert.deepEqual(all("utc"), expected, `${zone} at ${now}`);
    }
    // While its own days are others.
    process.env.TZ = LA;
    assert.notDeepEqual(all("local").totals, expected.totals);
  }
});

test("interactions that have left the state count from their months' files, once", () => {
  const [nov, dec, both] = [
    turn("2026-11-10T20:00:00Z", { costUsd: 2 }),
    turn("2026-12-10T20:00:00Z", { costUsd: 4 }),
    turn("2026-12-11T20:00:00Z", { costUsd: 8 }),
  ];
  // Filed twice, with a request that came in between, as after a crash.
  const early = { ...dec, lastMs: dec.lastMs - 60_000, costUsd: 1 };
  // Gone on once filed, which opened a row of its own.
  const again = {
    ...nov,
    startMs: nov.lastMs + DAY_MS,
    lastMs: nov.lastMs + DAY_MS,
  };
  const old = turn("2025-12-20T20:00:00Z");
  write([both, again], { filed: [old, nov, dec] });
  file(early);
  file(both);
  assert.deepEqual(days(), {
    "Tue Nov 10 2026": "1 for $2",
    "Wed Nov 11 2026": "1 for $2",
    "Thu Dec 10 2026": "1 for $4",
    "Fri Dec 11 2026": "1 for $8",
  });
  // The one in both can still change its cost, and so is taken from the state.
  const [app] = drawn().workspaces;
  const filed = app.turns.map((t) => [t.promptId, t.filed ?? false]);
  assert.deepEqual(Object.fromEntries(filed), {
    [both.promptId]: false,
    [again.promptId]: true,
    [dec.promptId]: true,
  });
});

test("a window sees what is filed while it is open", () => {
  const first = turn("2026-12-10T20:00:00Z");
  const next = turn("2026-12-11T20:00:00Z");
  write([next], { filed: [first] });
  const store = new SpeedStore();
  assert.equal(drawn(store).workspaces[0].count, 2);
  file(turn("2026-12-12T20:00:00Z"));
  file(turn("2026-10-12T20:00:00Z"));
  assert.equal(drawn(store).workspaces[0].count, 4);
  fs.rmSync(path.join(DIR, "history", "2026-10.jsonl"));
  assert.equal(drawn(store).workspaces[0].count, 3);
});

test("other machines' interactions count once, filed or not, in the months kept", () => {
  const mine = turn("2026-12-20T20:00:00Z");
  const shared = turn("2026-11-20T20:00:00Z", { costUsd: 2 });
  write([mine], { filed: [shared], retention: { days: 45 } });
  // Set up from a backup of this one, and gone on by itself.
  write([turn("2026-12-21T20:00:00Z", { costUsd: 4 })], {
    filed: [
      shared,
      turn("2026-11-21T20:00:00Z", { costUsd: 8 }),
      turn("2026-10-01T20:00:00Z", { costUsd: 16 }),
    ],
    dir: path.join(MACHINES, "studio"),
  });
  const { workspaces } = drawn();
  assert.equal(workspaces.length, 1);
  assert.equal(workspaces[0].count, 4);
  assert.deepEqual(usd(workspaces[0].costs), [0, 5, 5, 10]);
  const machines = workspaces[0].turns.map((t) => t.machine ?? "here");
  assert.deepEqual(machines.sort(), ["here", "here", "studio", "studio"]);
});

/** A history over the last `span` days, with interactions of every kind in a few
 *  workspaces, the oldest of them filed. */
function busy(span: number): Turn[] {
  let state = 5;
  const next = (below: number): number => {
    state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
    return Math.floor((state / 2 ** 31) * below);
  };
  return Array.from({ length: 600 }, () => {
    const cents = next(500) / 100;
    return turn(nowMs - next(span * DAY_MS), {
      workspace: ["/src/a", "/src/b", undefined][next(3)],
      ...[{ costUsd: cents }, priced(cents), priced()][next(20) % 3],
    });
  }).sort((a, b) => a.lastMs - b.lastMs);
}

test("the workspaces add up to the totals", () => {
  const turns = busy(360);
  write(turns.slice(400), { filed: turns.slice(0, 400) });
  const store = new SpeedStore();
  const { workspaces, unplaced, days } = drawn(store);
  assert.equal(unplaced, undefined);
  assert.deepEqual(workspaces.map((w) => w.path).sort(), [
    "",
    "/src/a",
    "/src/b",
  ]);
  const totals = store.getCostWindows(nowMs, "local");
  for (const key of ["today", "week", "month", "lastMonth"] as const) {
    const parts = workspaces.map((w) => w.costs[key]);
    const sum = parts.reduce((all, w) => all + w.usd, 0);
    assert.ok(Math.abs(sum - totals[key].usd) < 1e-9, key);
    assert.equal(
      parts.some((w) => w.lowerBound),
      totals[key].lowerBound,
      key,
    );
  }
  // And the year to what every interaction cost, by day as by workspace.
  const all = turns.reduce((sum, t) => {
    const cost = bankedCost(t);
    return sum + (cost.state === "unpriced" ? 0 : cost.usd);
  }, 0);
  const sums = [
    workspaces.reduce((sum, w) => sum + w.costs.year.usd, 0),
    days.reduce((sum, d) => sum + d.cost.usd, 0),
  ];
  for (const sum of sums) assert.ok(Math.abs(sum - all) < 1e-9);
  assert.ok(turns.some((t) => isUnpriced(t, bankedCost(t))));
  assert.ok(workspaces.every((w) => w.costs.year.lowerBound));
});

test("the models add up to the totals", () => {
  const models = ["claude-opus-5-6", "claude-sonnet-5-6", "glm-5.3", undefined];
  const turns = busy(360).map((t, i) => ({ ...t, model: models[i % 4] }));
  write(turns.slice(400), { filed: turns.slice(0, 400) });
  const store = new SpeedStore();
  const activity = drawn(store);
  const totals = store.getCostWindows(nowMs, "local");
  for (const key of ["today", "week", "month", "lastMonth"] as const) {
    const { cost } = sumOf(modelsOf(activity.turns, key, nowMs, "local"));
    assert.ok(Math.abs(cost.usd - totals[key].usd) < 1e-9, key);
    assert.equal(cost.lowerBound, totals[key].lowerBound, key);
  }
  // And the year to what the days have, a model without a name among them.
  const year = modelsOf(activity.turns, "year", nowMs, "local");
  assert.equal(year.length, 4);
  const [byModel, byDay] = [sumOf(year), sumOf(activity.days)];
  assert.ok(Math.abs(byModel.cost.usd - byDay.cost.usd) < 1e-9);
  assert.deepEqual(
    [byModel.count, byModel.input, byModel.output],
    [byDay.count, byDay.input, byDay.output],
  );
});

test("a model has what ended in the window, by local time", () => {
  // Two at the first instant of each window and the last before it, from today
  // back, the clocks having changed in between.
  const ends = [
    "2026-12-22T08:00:00Z",
    "2026-12-22T07:59:59.999Z",
    "2026-12-20T08:00:00Z",
    "2026-12-20T07:59:59.999Z",
    "2026-12-01T08:00:00Z",
    "2026-12-01T07:59:59.999Z",
    "2026-11-01T07:00:00Z",
    "2026-11-01T06:59:59.999Z",
  ];
  const turns = ends.map((iso, i) => turn(iso, { model: "abcdefgh"[i] }));
  const had = (window: Parameters<typeof modelsOf>[1]): string =>
    modelsOf(turns, window, nowMs, "local")
      .map((m) => m.key)
      .join("");
  assert.equal(had("today"), "a");
  assert.equal(had("week"), "abc");
  assert.equal(had("month"), "abcde");
  assert.equal(had("lastMonth"), "fg");
  assert.equal(had("year"), "abcdefgh");
});

test("a model is one whatever the names it is reported under have between them", () => {
  const at = "2026-12-22T20:00:00Z";
  const model = "claude-fable-5-2";
  const turns = [
    turn(at, {
      model,
      effort: "max",
      requests: 3,
      inputTokens: 1,
      cacheReadTokens: 20,
      cacheCreationTokens: 300,
      outputTokens: 4_000,
      totalDurationMs: 2_000,
    }),
    turn(at, { model, effort: "Max" }),
    turn(at, { ...priced(2), model: "Claude Fable 5.2", effort: "high" }),
    // Not an interaction, but no less that model's.
    turn(at, { model: "vendor/claude-fable-5.2", outputTokens: 0 }),
    // Checks, of which no request time is known, and so no speed.
    turn(at, {
      model,
      autoModeChecks: { keys: ["c"], unpriced: 0 },
      outputTokens: 50,
      totalDurationMs: 0,
    }),
    turn(at, { model: "claude-fable-5-1" }),
    turn(at, { model: "claude-fable-5-2[1m]" }),
  ];
  const models = modelsOf(turns, "today", nowMs, "local");
  assert.deepEqual(
    models.map((m) => m.key),
    [model, "claude-fable-5-1", "claude-fable-5-2[1m]"],
  );
  const { ids, efforts, ...rest } = models[0];
  assert.deepEqual(Object.fromEntries(ids), {
    [model]: 3,
    "Claude Fable 5.2": 1,
    "vendor/claude-fable-5.2": 0,
  });
  assert.deepEqual(Object.fromEntries(efforts), { max: 2, high: 1 });
  assert.deepEqual(rest, {
    key: model,
    count: 4,
    input: 325,
    output: 4_052,
    cost: { usd: 6, lowerBound: false, approximate: false },
    requests: 7,
    cacheRead: 20,
    cacheWrite: 300,
    uncached: 5,
    requestMs: 5_000,
    timedOutput: 4_002,
  });
});

test("the cost of interactions no longer kept is told apart", () => {
  const kept = [
    turn("2026-12-17T20:00:00Z", { costUsd: 1 }),
    turn("2026-12-22T20:00:00Z", { costUsd: 2 }),
  ];
  write(kept);
  const state = path.join(DIR, "state.json");
  const snap = JSON.parse(fs.readFileSync(state, "utf8")) as Snapshot;
  // Days as 1.9.4 left them, one of them with interactions kept as well, and one
  // from before the year.
  Object.assign(snap.dailyCost!, {
    "2025-12-01": 64,
    "2026-10-05": 32,
    "2026-11-30": 16,
    "2026-12-17": 1 + 8,
  });
  delete snap.daySplits!["2026-12-17"];
  fs.writeFileSync(state, JSON.stringify(snap));

  const { days: _, unplaced, workspaces } = drawn();
  assert.deepEqual(days(), {
    "Mon Oct 05 2026": "0 for $32 and more",
    "Mon Nov 30 2026": "0 for $16 and more",
    "Thu Dec 17 2026": "1 for $9 and more",
    "Tue Dec 22 2026": "1 for $2",
  });
  assert.deepEqual(usd(workspaces[0].costs), [2, 2, 3, 0]);
  assert.deepEqual(usd(unplaced!), [0, 0, 8, 16]);
  assert.equal(unplaced?.year.usd, 8 + 16 + 32);
});

test("a mark that no kept interaction explains goes with those no longer kept", () => {
  write([turn("2026-12-22T20:00:00Z")], { unpricedDays: ["2026-12-15"] });
  const { unplaced } = drawn();
  assert.deepEqual(usd(unplaced!), [0, 0, 0, 0]);
  assert.equal(unplaced?.week.lowerBound, false);
  assert.equal(unplaced?.month.lowerBound, true);

  // Where one that is kept does, nothing is said to be missing.
  write([turn("2026-12-22T20:00:00Z", priced())]);
  assert.equal(drawn().unplaced, undefined);
});

test("a workspace goes by its folder's name, or by as much of its path as is its own", () => {
  const names = (...paths: string[]) =>
    paths.map((p) => workspaceNames(paths).get(p));
  assert.deepEqual(names("/a/app", "/a/site/", "C:\\src\\tool"), [
    "app",
    "site",
    "tool",
  ]);
  assert.deepEqual(names("/x/api/server", "/x/web/server", "/x/web"), [
    "api/server",
    "web/server",
    "web",
  ]);
  // One path ending in all of another, and one with no folder to name it by.
  assert.deepEqual(names("/b/c", "/a/b/c", "/c", "/"), [
    "b/c",
    "a/b/c",
    "c",
    "/",
  ]);
  assert.deepEqual(names("/x/app", "/x/app/"), ["x/app", "x/app"]);
});

test("an interaction is told from another of its prompt by its key and start", () => {
  // The same prompt on another model, in the same second.
  const one = turn("2026-12-22T20:00:00Z");
  const other = { ...one, model: "claude-haiku-5-5" };
  assert.notEqual(turnKey(one), turnKey(other));
  write([one, other]);
  assert.equal(drawn().workspaces[0].count, 2);
});
