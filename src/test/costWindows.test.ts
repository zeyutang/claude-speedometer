// Cost windows by local days and by UTC ones: which turns each counts, how the
// ledger keeps a day's split in step with its figure, and what a day recorded
// without one leaves approximate.

import { after, test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fmtCostWindow, fmtLocalZone } from "../format";
import { BillingSource, emptyPriceTable } from "../pricing";
import {
  CostWindow,
  CostWindows,
  DaySplit,
  Snapshot,
  Turn,
  addToSplit,
  costWindows,
  utcDayKey,
} from "../types";

// The shared history and the transcripts are under a home directory fixed when
// these modules load, so they load only once it is a scratch one.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "speedometer-windows-"));
process.env.HOME = HOME;
after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const { Aggregator } =
  require("../aggregator") as typeof import("../aggregator");
type Aggregator = InstanceType<typeof Aggregator>;
const { SpeedStore } = require("../store") as typeof import("../store");

const LA = "America/Los_Angeles";
const DAY_MS = 24 * 60 * 60 * 1000;
// A Tuesday, 5:30 PM in Los Angeles and already Wednesday in UTC.
const NOW = "2026-12-23T01:30:00Z";

/** Sessions on a provider with no rate for anything. */
const UNPRICED: BillingSource = {
  context: () => ({
    endpoint: "https://llm.example/anthropic",
    overrideSeen: true,
  }),
  prices: () => emptyPriceTable(),
};

/** Run `body` in a time zone, with a clock that it can move. */
function withClock(
  zone: string,
  iso: string,
  body: (moveTo: (iso: string) => void) => void,
): void {
  const now = Date.now;
  const tz = process.env.TZ;
  let ms = Date.parse(iso);
  Date.now = () => ms;
  process.env.TZ = zone;
  try {
    body((next) => (ms = Date.parse(next)));
  } finally {
    Date.now = now;
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  }
}

/** Run `body` with an aggregator, disposed afterwards. */
function withAggregator(
  body: (agg: Aggregator) => void,
  billing?: BillingSource,
  retentionDays?: number,
): void {
  const agg = new Aggregator(billing, retentionDays);
  try {
    body(agg);
  } finally {
    agg.dispose();
  }
}

let requests = 0;

/** A request of `prompt` ending at `iso` that Claude Code costs at `usd`. */
function send(
  agg: Aggregator,
  prompt: string,
  iso: string,
  usd: number,
  model = "claude-opus-5-6",
): void {
  agg.handleEvent(
    "claude_code.api_request",
    {
      "prompt.id": prompt,
      "session.id": prompt,
      request_id: `req_${++requests}`,
      model,
      input_tokens: 10,
      output_tokens: 100,
      duration_ms: 1_000,
      cost_usd: usd,
    },
    Date.parse(iso),
  );
}

/** Hand the history over to a new leader, for which no prompt is running, so
 *  that every one past retention is pruned. */
function handOver(agg: Aggregator): void {
  agg.load(JSON.parse(JSON.stringify(agg.snapshot())) as Snapshot);
}

const usd = (w: CostWindows): number[] =>
  [w.today, w.week, w.month, w.lastMonth].map((x) => x.usd);
const flag = (w: CostWindows, name: "lowerBound" | "approximate"): boolean[] =>
  [w.today, w.week, w.month, w.lastMonth].map((x) => x[name]);
const NONE = [false, false, false, false];

test("each column counts from midnight in its own time zone", () => {
  withClock(LA, NOW, () => {
    withAggregator(
      (agg) => {
        // Powers of two, so that a total names the turns in it.
        send(agg, "nov 30, 9 PM", "2026-12-01T05:00:00Z", 16);
        send(agg, "sat, 11 PM", "2026-12-20T07:00:00Z", 8);
        send(agg, "mon, 11:59 PM", "2026-12-22T07:59:59.999Z", 1);
        send(agg, "tue, midnight", "2026-12-22T08:00:00Z", 2);
        send(agg, "tue, 4:10 PM", "2026-12-23T00:10:00Z", 4);
        const snap = agg.snapshot();
        const local = costWindows(snap, Date.now(), "local");
        assert.deepEqual(usd(local), [2 + 4, 1 + 2 + 4, 1 + 2 + 4 + 8, 16]);
        const utc = costWindows(snap, Date.now(), "utc");
        assert.deepEqual(usd(utc), [4, 1 + 2 + 4 + 8, 1 + 2 + 4 + 8 + 16, 0]);
        assert.deepEqual(flag(local, "approximate"), NONE);
        assert.deepEqual(flag(utc, "approximate"), NONE);
      },
      undefined,
      60,
    );
  });
});

test("local days are exact in any time zone, across its clock changes", () => {
  // Half-hour and quarter-hour offsets, a half-hour clock change, clocks that
  // change at midnight, and an offset past twelve hours.
  const zones = [
    "Asia/Kolkata",
    "Asia/Kathmandu",
    "Australia/Lord_Howe",
    "America/Santiago",
    "Pacific/Auckland",
    LA,
  ];
  for (const zone of zones) {
    // Weeks holding a change of clocks in one hemisphere or the other.
    for (const now of ["2026-04-08T03:20:00Z", "2026-11-03T14:40:00Z"]) {
      withClock(zone, now, () => {
        const splits = new Map<string, DaySplit>();
        const dailyCost: Record<string, number> = {};
        const turns: { at: Date; cost: number }[] = [];
        const add = (ms: number): void => {
          if (ms > Date.now()) return;
          const cost = 1 + (turns.length % 7);
          const key = utcDayKey(ms);
          const turn = { lastMs: ms, inputTokens: 1 } as Turn;
          addToSplit(splits, turn, { state: "upstream", usd: cost });
          dailyCost[key] = (dailyCost[key] ?? 0) + cost;
          turns.push({ at: new Date(ms), cost });
        };
        for (let d = 0; d < 70; d++) {
          const day = new Date(Date.now() - d * DAY_MS);
          const [y, m, date] = [
            day.getFullYear(),
            day.getMonth(),
            day.getDate(),
          ];
          const midnight = new Date(y, m, date).getTime();
          for (const off of [-1, 0, 1, 5 * 3_600_000, 17 * 3_600_000]) {
            add(midnight + off);
          }
        }

        // The same windows told by each turn's local calendar date alone.
        const today = new Date(Date.now());
        const day = (y: number, m: number, d: number): number =>
          Date.UTC(y, m, d) / DAY_MS;
        const [y, m] = [today.getFullYear(), today.getMonth()];
        const last = day(y, m, today.getDate());
        const sum = (from: number, to = Infinity): number =>
          turns
            .filter(({ at }) => {
              const n = day(at.getFullYear(), at.getMonth(), at.getDate());
              return n >= from && n < to;
            })
            .reduce((total, { cost }) => total + cost, 0);
        const ledger = { dailyCost, daySplits: Object.fromEntries(splits) };
        assert.deepEqual(
          usd(costWindows(ledger, Date.now(), "local")),
          [
            sum(last),
            sum(last - today.getDay()),
            sum(day(y, m, 1)),
            sum(day(y, m - 1, 1), day(y, m, 1)),
          ],
          `${zone} at ${now}`,
        );
      });
    }
  }
});

test("a turn running past local midnight counts once, on the day it ends", () => {
  // On the first day of a history, whose figure never falls, a total kept for
  // each quarter hour would hold on to what the turn had cost by the first.
  withClock(LA, "2026-12-22T07:50:00Z", (moveTo) => {
    withAggregator((agg) => {
      send(agg, "p", "2026-12-22T07:50:00Z", 1);
      const before = costWindows(agg.snapshot(), Date.now(), "local");
      assert.deepEqual(usd(before), [1, 1, 1, 0]);
      moveTo("2026-12-22T08:20:00Z");
      send(agg, "p", "2026-12-22T08:20:00Z", 1);
      const snap = agg.snapshot();
      const local = costWindows(snap, Date.now(), "local");
      assert.deepEqual(usd(local), [2, 2, 2, 0]);
      assert.deepEqual(snap.daySplits, {
        "2026-12-22": { usd: { "08:15": 2 }, unpriced: [] },
      });
    });
  });
});

test("a day keeps its split once its turns are pruned", () => {
  withClock(LA, "2026-12-02T00:00:00Z", (moveTo) => {
    withAggregator((agg) => {
      send(agg, "nov 30, 9 PM", "2026-12-01T05:00:00Z", 1);
      send(agg, "dec 1, noon", "2026-12-01T20:00:00Z", 2);
      // The first is past retention at the first of these times, and both are
      // at the second.
      for (const [later, kept] of [
        ["2026-12-08T12:00:00Z", 1],
        [NOW, 0],
      ] as const) {
        moveTo(later);
        handOver(agg);
        const snap = agg.snapshot();
        assert.equal(snap.turns.length, kept);
        const local = costWindows(snap, Date.now(), "local");
        assert.deepEqual(usd(local), [0, 0, 2, 1]);
        assert.deepEqual(flag(local, "approximate"), NONE);
      }
      // It goes with its day.
      moveTo("2027-06-01T00:00:00Z");
      const aged = agg.snapshot();
      assert.deepEqual(aged.dailyCost, {});
      assert.deepEqual(aged.daySplits, {});
    });
  });
});

test("an unpriced turn marks only the windows it falls in", () => {
  withClock(LA, NOW, () => {
    withAggregator((agg) => {
      send(agg, "mon, 11 PM", "2026-12-22T07:00:00Z", 0, "some-model");
      const snap = agg.snapshot();
      const local = costWindows(snap, Date.now(), "local");
      assert.deepEqual(flag(local, "lowerBound"), [false, true, true, false]);
      // Marked as soon as there is one today, on a day already marked.
      send(agg, "tue, 1 AM", "2026-12-22T09:00:00Z", 0, "some-model");
      const now = costWindows(agg.snapshot(), Date.now(), "local");
      assert.deepEqual(flag(now, "lowerBound"), [true, true, true, false]);
      assert.deepEqual(usd(now), [0, 0, 0, 0]);
    }, UNPRICED);
  });
});

test("an unpriced turn marks its window after it is pruned", () => {
  withClock(LA, "2026-12-02T00:00:00Z", (moveTo) => {
    withAggregator((agg) => {
      send(agg, "nov 30, 7 PM", "2026-12-01T03:00:00Z", 0, "some-model");
      send(agg, "dec 1, noon", "2026-12-01T20:00:00Z", 0, "some-model");
      moveTo("2026-12-08T12:00:00Z");
      handOver(agg);
      const snap = agg.snapshot();
      assert.equal(snap.turns.length, 1);
      const local = costWindows(snap, Date.now(), "local");
      assert.deepEqual(flag(local, "lowerBound"), [false, false, true, true]);
    }, UNPRICED);
  });
});

test("a day recorded without its split counts whole, and says so", () => {
  const ledger = {
    dailyCost: {
      "2026-11-01": 40,
      "2026-11-30": 20,
      "2026-12-01": 10,
      "2026-12-10": 5,
    },
  };
  // Los Angeles starts the month at 08:00 UTC on the 1st, so most of that UTC
  // day is in the new month.
  withClock(LA, NOW, () => {
    const local = costWindows(ledger, Date.now(), "local");
    assert.deepEqual(usd(local), [0, 0, 15, 60]);
    assert.deepEqual(flag(local, "approximate"), [false, false, true, true]);
    assert.equal(fmtCostWindow(local.month), "\u2248 $15.00");
    const utc = costWindows(ledger, Date.now(), "utc");
    assert.deepEqual(usd(utc), [0, 0, 15, 60]);
    assert.deepEqual(flag(utc, "approximate"), NONE);
    assert.equal(fmtCostWindow(utc.month), "$15.00");
  });
  // Auckland starts it at 11:00 UTC the day before, so most of that one is.
  withClock("Pacific/Auckland", NOW, () => {
    const local = costWindows(ledger, Date.now(), "local");
    assert.deepEqual(usd(local), [0, 0, 35, 40]);
    assert.deepEqual(flag(local, "approximate"), [false, false, true, true]);
  });
});

test("a window following a leader that keeps no splits takes them from its turns", () => {
  withClock(LA, NOW, () => {
    withAggregator((agg) => {
      send(agg, "sat, 11 PM", "2026-12-20T07:00:00Z", 8);
      send(agg, "mon, 11 PM", "2026-12-22T07:00:00Z", 1);
      send(agg, "tue, 1 AM", "2026-12-22T09:00:00Z", 2);
      const { daySplits: _, ...snap } = agg.snapshot();
      // Turns worth another $3 are gone from the day this week starts on.
      snap.dailyCost!["2026-12-20"] += 3;
      const dir = path.join(HOME, ".claude-speedometer");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(snap));
      const local = new SpeedStore().getCostWindows(Date.now(), "local");
      const shown = (w: CostWindow): string => fmtCostWindow(w);
      assert.equal(shown(local.today), "$2.00");
      assert.equal(shown(local.week), "\u2248 $14.00");
      assert.equal(shown(local.month), "$14.00");
    });
  });
});

test("the local time zone is named by abbreviation, or else by offset", () => {
  const name = (zone: string, iso: string): string => {
    let label = "";
    withClock(zone, iso, () => (label = fmtLocalZone(Date.now())));
    return label;
  };
  assert.equal(name(LA, NOW), "PST");
  assert.equal(name(LA, "2026-07-01T00:00:00Z"), "PDT");
  assert.equal(name("Asia/Tokyo", NOW), "UTC+9");
  assert.equal(name("Asia/Kathmandu", NOW), "UTC+5:45");
  assert.equal(name("America/Sao_Paulo", NOW), "UTC-3");
  assert.equal(name("UTC", NOW), "UTC");
});
