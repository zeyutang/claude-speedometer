// The history a leader keeps beyond the shared state: interactions leaving for
// their months' files, and the cleanup of whole months, which asks before it
// deletes more than the period in force would.

import { after, afterEach, beforeEach, mock, test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as http from "http";
import { AddressInfo } from "net";
import * as os from "os";
import * as path from "path";
import {
  PeriodAnswer,
  PeriodQuestion,
  firstMonthKept,
  questionText,
} from "../retention";
import { Snapshot, Turn, turnKey, utcDayKey, utcMonthKey } from "../types";

// The shared state and the history are under a home directory fixed when these
// modules load, so they load only once it is a scratch one.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "speedometer-history-"));
process.env.HOME = HOME;
after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const { LeaderManager } = require("../leader") as typeof import("../leader");
type LeaderManager = InstanceType<typeof LeaderManager>;
const { SpeedStore } = require("../store") as typeof import("../store");
const { appendToMonth, readMonth } =
  require("../history") as typeof import("../history");

const DIR = path.join(HOME, ".claude-speedometer");
const STATE = path.join(DIR, "state.json");
const HISTORY = path.join(DIR, "history");
const NOW = Date.parse("2026-12-24T12:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;

const realNow = Date.now;
const tz = process.env.TZ;
let nowMs = NOW;
const leaders: LeaderManager[] = [];
beforeEach(() => {
  nowMs = NOW;
  Date.now = () => nowMs;
  process.env.TZ = "UTC";
  fs.mkdirSync(DIR, { recursive: true });
});
afterEach(() => {
  for (const leader of leaders.splice(0)) leader.dispose();
  Date.now = realNow;
  if (tz === undefined) delete process.env.TZ;
  else process.env.TZ = tz;
  mock.timers.reset();
  fs.rmSync(DIR, { recursive: true, force: true });
});

/** An interaction that Claude Code costs at $1, ending at `iso`. */
function turn(prompt: string, iso: string | number): Turn {
  const ms = new Date(iso).getTime();
  return {
    promptId: prompt,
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
  };
}

/** `count` interactions a minute apart, the last of them at `iso`. */
function turns(count: number, iso: string): Turn[] {
  const end = Date.parse(iso);
  return Array.from({ length: count }, (_, i) =>
    turn(`t${i}`, end - (count - 1 - i) * 60_000),
  );
}

/** What `turns` cost by day. */
function costOf(rows: readonly Turn[]): Record<string, number> {
  const daily: Record<string, number> = {};
  for (const t of rows) {
    const day = utcDayKey(t.lastMs);
    daily[day] = (daily[day] ?? 0) + t.costUsd;
  }
  return daily;
}

function writeState(rows: Turn[], extra: Partial<Snapshot> = {}): void {
  const snap: Snapshot = {
    version: 9,
    updatedMs: nowMs,
    turns: rows,
    dailyCost: costOf(rows),
    ...extra,
  };
  fs.writeFileSync(STATE, JSON.stringify(snap));
}

const readState = (): Snapshot =>
  JSON.parse(fs.readFileSync(STATE, "utf8")) as Snapshot;
const filed = (month: string): Turn[] =>
  readMonth(path.join(HISTORY, `${month}.jsonl`));
const months = (): string[] =>
  fs.existsSync(HISTORY)
    ? fs.readdirSync(HISTORY).map((name) => name.replace(".jsonl", ""))
    : [];
const ids = (rows: readonly Turn[]): string[] => rows.map((t) => t.promptId);

/** Claude Code's period, which a test can change, with each question kept until
 *  the test answers it. */
class Period {
  asked: PeriodQuestion[] = [];
  private answers: ((answer: PeriodAnswer) => void)[] = [];
  constructor(public days: number | undefined) {}
  current = (): number | undefined => this.days;
  ask = (question: PeriodQuestion): Promise<PeriodAnswer> => {
    this.asked.push(question);
    return new Promise((resolve) => this.answers.push(resolve));
  };
  /** Answer the question asked first among those still open. */
  async answer(answer: PeriodAnswer): Promise<void> {
    this.answers.shift()?.(answer);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** A window that takes the lead, on a port of its own. */
async function lead(
  period?: Period,
  store = new SpeedStore(),
): Promise<LeaderManager> {
  const leader = new LeaderManager(store, 0, undefined, period);
  leaders.push(leader);
  await leader.start();
  assert.ok(leader.isLeader());
  return leader;
}

test("the oldest interactions leave for the file of the month they ended in", async () => {
  // The turn of the month falls 60 rows in.
  const rows = turns(1_001, "2026-12-01T15:40:00Z");
  writeState(rows);
  await lead();
  const state = readState();
  assert.deepEqual(ids(state.turns), ids(rows.slice(100)));
  assert.deepEqual(filed("2026-11"), rows.slice(0, 60));
  assert.deepEqual(filed("2026-12"), rows.slice(60, 100));
  // Every day keeps its figure, whichever side its interactions are on.
  assert.deepEqual(state.dailyCost, costOf(rows));

  // The next hundred change no file.
  const before = fs.statSync(path.join(HISTORY, "2026-12.jsonl")).size;
  writeState([...state.turns, ...turns(99, "2026-12-02T00:00:00Z")]);
  await lead();
  assert.equal(readState().turns.length, 1_000);
  assert.equal(fs.statSync(path.join(HISTORY, "2026-12.jsonl")).size, before);
});

test("interactions whose append fails stay in the state until one succeeds", async () => {
  const rows = turns(1_001, "2026-12-20T12:00:00Z");
  writeState(rows);
  fs.writeFileSync(HISTORY, "in the way of the folder");
  const leader = await lead();
  assert.deepEqual(readState().turns, rows);
  fs.rmSync(HISTORY);
  leader.republish();
  assert.deepEqual(ids(readState().turns), ids(rows.slice(100)));
  assert.deepEqual(filed("2026-12"), rows.slice(0, 100));
  assert.deepEqual(readState().dailyCost, costOf(rows));
});

test("a crash between the two writes neither loses nor repeats an interaction", async () => {
  const rows = turns(1_001, "2026-12-20T12:00:00Z");
  writeState(rows);
  // A leader that files interactions and gets no further.
  const store = new SpeedStore();
  store.write = () => {};
  (await lead(undefined, store)).dispose();
  assert.equal(filed("2026-12").length, 100);
  assert.equal(readState().turns.length, 1_001);

  await lead();
  const state = readState();
  const text = fs.readFileSync(path.join(HISTORY, "2026-12.jsonl"), "utf8");
  assert.equal(text.trim().split("\n").length, 200, "filed only once");
  assert.deepEqual([...filed("2026-12"), ...state.turns], rows);
  assert.deepEqual(state.dailyCost, costOf(rows));
});

test("an interaction filed twice reads as it was last", () => {
  const first = turn("a", "2026-12-20T12:00:00Z");
  const later = { ...first, lastMs: first.lastMs + 60_000, requests: 2 };
  const priced = { ...later, lastPricedUsd: 3 };
  // Gone on once filed, which opened a row of its own.
  const again = {
    ...later,
    startMs: later.lastMs + 1,
    lastMs: later.lastMs + 9,
  };
  for (const t of [first, later, priced, first, again]) {
    assert.ok(appendToMonth("2026-12", [t]));
  }
  assert.deepEqual(filed("2026-12"), [priced, again]);
});

test("a line cut short costs no other interaction", () => {
  const [a, b, c] = turns(3, "2026-12-20T12:00:00Z");
  assert.ok(appendToMonth("2026-12", [a]));
  const file = path.join(HISTORY, "2026-12.jsonl");
  fs.appendFileSync(file, JSON.stringify(b).slice(0, 40));
  assert.ok(appendToMonth("2026-12", [b, c]));
  assert.deepEqual(filed("2026-12"), [a, b, c]);
});

test("a window that fails to lead writes nothing", async () => {
  writeState(turns(1_001, "2026-12-20T12:00:00Z"));
  const before = fs.readFileSync(STATE, "utf8");
  const other = http.createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => other.once("listening", resolve));
  try {
    const { port } = other.address() as AddressInfo;
    const period = new Period(1);
    const store = new SpeedStore();
    const window = new LeaderManager(store, port, undefined, period);
    leaders.push(window);
    await window.start();
    assert.equal(window.isLeader(), false);
    assert.deepEqual(fs.readdirSync(DIR), ["state.json"]);
    assert.equal(fs.readFileSync(STATE, "utf8"), before);
  } finally {
    other.close();
  }
});

/** A history with an interaction in the middle of each month from January, the
 *  last three still in the state and the others filed. */
function writeYear(extra: Partial<Snapshot> = {}): void {
  const rows = Array.from({ length: 12 }, (_, i) =>
    turn(`m${i + 1}`, Date.UTC(2026, i, 15)),
  );
  for (const t of rows.slice(0, 9)) {
    appendToMonth(new Date(t.lastMs).toISOString().slice(0, 7), [t]);
  }
  writeState(rows.slice(9), { dailyCost: costOf(rows), ...extra });
}

/** The months that a history holds anything of, in the files, among the state's
 *  interactions and in its daily costs. */
function held(): { files: string; turns: string; costs: string } {
  const state = readState();
  const span = (all: string[]): string => {
    const sorted = [...new Set(all.map((key) => key.slice(0, 7)))].sort();
    return `${sorted[0]} to ${sorted[sorted.length - 1]}, ${sorted.length}`;
  };
  return {
    files: span(months()),
    turns: span(state.turns.map((t) => utcDayKey(t.lastMs))),
    costs: span(Object.keys(state.dailyCost ?? {})),
  };
}
const WHOLE_YEAR = {
  files: "2026-01 to 2026-09, 9",
  turns: "2026-10 to 2026-12, 3",
  costs: "2026-01 to 2026-12, 12",
};

test("months past the period go from the files, the interactions and the daily costs", async () => {
  // 145 days before Christmas Eve is August 1st, so July has just gone.
  writeYear({ retention: { days: 145 } });
  await lead(new Period(145));
  assert.deepEqual(held(), {
    files: "2026-08 to 2026-09, 2",
    turns: "2026-10 to 2026-12, 3",
    costs: "2026-08 to 2026-12, 5",
  });
});

test("this month and last month stay however short the period", async () => {
  writeYear({ retention: { days: 1 } });
  await lead(new Period(1));
  assert.deepEqual(months(), []);
  assert.deepEqual(ids(readState().turns), ["m11", "m12"]);
  assert.deepEqual(Object.keys(readState().dailyCost ?? {}), [
    "2026-11-15",
    "2026-12-15",
  ]);
});

test("the interaction on display outlasts its month, and its cost does not", async () => {
  const shown = turn("m10", "2026-10-15T00:00:00Z");
  writeState([shown], {
    displayId: turnKey(shown),
    retention: { days: 30 },
  });
  await lead(new Period(30));
  assert.deepEqual(ids(readState().turns), ["m10"]);
  assert.deepEqual(readState().dailyCost, {});
});

test("a first period is in force at once where nothing has been filed", async () => {
  const old = turn("old", "2026-10-30T00:00:00Z");
  writeState([old, turn("new", "2026-12-20T00:00:00Z")]);
  const period = new Period(30);
  await lead(period);
  assert.deepEqual(period.asked, []);
  assert.deepEqual(readState().retention, { days: 30 });
  assert.deepEqual(ids(readState().turns), ["new"]);
});

test("a history with no period remembered loses nothing unasked", async () => {
  writeYear();
  const period = new Period(100);
  await lead(period);
  assert.deepEqual(held(), WHOLE_YEAR);
  assert.deepEqual(period.asked, [{ from: undefined, to: 100, months: 8 }]);
  await period.answer("delete");
  assert.deepEqual(readState().retention, { days: 100 });
  assert.equal(held().costs, "2026-09 to 2026-12, 4");
});

test("a longer period is in force at once", async () => {
  writeYear({ retention: { days: 145 } });
  const period = new Period(3_650);
  await lead(period);
  assert.deepEqual(held(), WHOLE_YEAR);
  assert.deepEqual(readState().retention, { days: 3_650 });
  assert.deepEqual(period.asked, []);
});

test("a period that cannot be told deletes nothing, past the one in force or not", async () => {
  writeYear({ retention: { days: 145 } });
  const period = new Period(undefined);
  await lead(period);
  assert.deepEqual(held(), WHOLE_YEAR);
  assert.deepEqual(readState().retention, { days: 145 });
  assert.deepEqual(period.asked, []);
});

test("a shorter period deletes nothing until the user agrees, and then its months", async () => {
  writeYear({ retention: { days: 300 } });
  const period = new Period(100);
  await lead(period);
  // The one in force goes on meanwhile: 300 days reach back to February.
  assert.deepEqual(held(), {
    ...WHOLE_YEAR,
    files: "2026-02 to 2026-09, 8",
    costs: "2026-02 to 2026-12, 11",
  });
  assert.deepEqual(period.asked, [{ from: 300, to: 100, months: 7 }]);
  await period.answer("delete");
  assert.deepEqual(held(), {
    files: "2026-09 to 2026-09, 1",
    turns: "2026-10 to 2026-12, 3",
    costs: "2026-09 to 2026-12, 4",
  });
  assert.deepEqual(readState().retention, { days: 100 });
});

test("a period the user keeps history from is not asked about again", async () => {
  writeYear({ retention: { days: 365 } });
  const period = new Period(100);
  const leader = await lead(period);
  await period.answer("keep");
  assert.deepEqual(held(), WHOLE_YEAR);
  leader.dispose();
  await lead(period);
  assert.equal(period.asked.length, 1);
  assert.deepEqual(held(), WHOLE_YEAR);

  // Another one is, after which the first still is not.
  period.days = 200;
  await lead(period);
  assert.deepEqual(period.asked[1], { from: 365, to: 200, months: 5 });
  await period.answer("keep");
  period.days = 100;
  await lead(period);
  assert.equal(period.asked.length, 2);
  assert.deepEqual(held(), WHOLE_YEAR);
});

test("a question closed without an answer is put again once VS Code has restarted", async () => {
  writeYear({ retention: { days: 365 } });
  const period = new Period(100);
  await lead(period);
  await period.answer(undefined);
  assert.deepEqual(held(), WHOLE_YEAR);
  // Another window of the same VS Code takes the lead.
  await lead(period);
  assert.equal(period.asked.length, 1);

  const { closed, ...rest } = readState().retention!;
  assert.deepEqual(closed, { days: 100, pid: process.ppid });
  const earlier = { days: 100, pid: process.ppid + 1 };
  writeState(readState().turns, {
    ...readState(),
    retention: { ...rest, closed: earlier },
  });
  await lead(period);
  assert.equal(period.asked.length, 2);
  assert.deepEqual(held(), WHOLE_YEAR);
});

test("an answer counts only for the setting it was asked about", async () => {
  for (const answer of ["delete", "keep"] as const) {
    writeYear({ retention: { days: 365 } });
    const period = new Period(100);
    await lead(period);
    // Set back before the answer.
    period.days = 365;
    await period.answer(answer);
    assert.deepEqual(held(), WHOLE_YEAR);
    assert.deepEqual(readState().retention, { days: 365 });
    assert.equal(period.asked.length, 1);
    fs.rmSync(HISTORY, { recursive: true });
  }

  // Set to another one, which is asked about in turn.
  writeYear({ retention: { days: 365 } });
  const period = new Period(100);
  await lead(period);
  period.days = 200;
  await period.answer("delete");
  assert.deepEqual(held(), WHOLE_YEAR);
  assert.deepEqual(period.asked[1], { from: 365, to: 200, months: 5 });
});

test("a shorter period that would delete nothing yet is asked about once it would", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  writeState([turn("nov", "2026-11-15T00:00:00Z")], {
    retention: { days: 365 },
  });
  const period = new Period(30);
  await lead(period);
  assert.deepEqual(period.asked, []);
  // The leader looks again once a day has passed, not before.
  nowMs = Date.parse("2027-01-31T12:00:00Z");
  mock.timers.tick(DAY_MS);
  assert.deepEqual(period.asked, [{ from: 365, to: 30, months: 1 }]);
  // The question stays open, and is not put a second time.
  nowMs += 2 * DAY_MS;
  mock.timers.tick(DAY_MS);
  assert.equal(period.asked.length, 1);
  assert.deepEqual(ids(readState().turns), ["nov"]);
});

test("whatever the setting goes through, no history within it is lost", async () => {
  let state = 7;
  /** The next of a fixed run of numbers from 0 up to `below`. */
  const next = (below: number): number => {
    state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
    return Math.floor((state / 2 ** 31) * below);
  };
  const settings = [undefined, 1, 7, 30, 45, 90, 200, 365, 3_650];
  const period = new Period(30);
  nowMs = Date.parse("2024-06-01T12:00:00Z");
  writeState([]);
  let expected: Turn[] = [];
  const seen = { asked: 0, deleted: 0, filed: 0, shorter: 0 };

  /** Every interaction expected is kept once, at its cost, and none of a month
   *  before the period in force. */
  const check = (step: string): void => {
    const { turns, dailyCost, retention } = readState();
    const inForce = retention?.days ?? 0;
    assert.ok(inForce >= (period.days ?? 0), `${step}: ${inForce} in force`);
    const first = firstMonthKept(inForce, nowMs);
    const before = expected.length;
    expected = expected.filter((t) => utcMonthKey(t.lastMs) >= first);
    seen.deleted += before - expected.length;
    const inFiles = months().flatMap(filed);
    seen.filed = Math.max(seen.filed, inFiles.length);
    const all = [...inFiles, ...turns];
    assert.deepEqual(ids(all).sort(), ids(expected).sort(), step);
    assert.deepEqual(dailyCost, costOf(expected), step);
  };

  for (let step = 0; step < 90; step++) {
    // Up to three weeks go by, with interactions all along.
    const span = (1 + next(21)) * DAY_MS;
    const fresh = Array.from({ length: next(160) }, (_, i) =>
      turn(`${step}-${i}`, nowMs + next(span)),
    ).sort((a, b) => a.lastMs - b.lastMs);
    nowMs += span;
    expected.push(...fresh);
    const { turns, dailyCost, ...rest } = readState();
    const costs = costOf(fresh);
    for (const [day, usd] of Object.entries(dailyCost ?? {})) {
      costs[day] = (costs[day] ?? 0) + usd;
    }
    writeState([...turns, ...fresh], { ...rest, dailyCost: costs });

    // The setting changes now and then, and a window takes the lead.
    if (next(3) === 0) period.days = settings[next(settings.length)];
    const asked = period.asked.length;
    const leader = await lead(period);
    check(`step ${step}, at ${period.days}`);
    if (period.asked.length > asked) {
      seen.asked += 1;
      const answer = (["delete", "keep", undefined] as const)[next(3)];
      await period.answer(answer);
      check(`step ${step}, at ${period.days}, answered ${answer}`);
      if (answer === "delete") seen.shorter += 1;
    }
    leader.dispose();
  }
  // It went through all of it.
  for (const [what, count] of Object.entries(seen)) assert.ok(count > 0, what);
});

test("the question names both periods, the months that would go, and that they are gone for good", () => {
  assert.equal(
    questionText({ from: 365, to: 30, months: 10 }),
    "Claude Speedometer: Claude Code now keeps its transcripts for 30 days " +
      "instead of 365 (cleanupPeriodDays), and your usage history is kept for " +
      "as long. Delete the 10 months of it past that? They cannot be recovered.",
  );
  assert.equal(
    questionText({ to: 1, months: 1 }),
    "Claude Speedometer: Claude Code keeps its transcripts for 1 day " +
      "(cleanupPeriodDays), and your usage history is kept for as long. " +
      "Delete the 1 month of it past that? It cannot be recovered.",
  );
});
