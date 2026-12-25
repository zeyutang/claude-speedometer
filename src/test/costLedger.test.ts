// The daily cost ledger: which UTC day each turn is counted on, and what is
// left of a day as its turns are pruned, as rates come and go, and as one
// window takes over from another.

import { after, test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { BillingSource, emptyPriceTable, parseProviders } from "../pricing";
import { DaySplit, Snapshot, splitsFromTurns } from "../types";

// Transcripts are looked for under a home directory fixed when the aggregator's
// modules load, so they load only once it is a scratch one.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "speedometer-ledger-"));
process.env.HOME = HOME;
const { Aggregator } =
  require("../aggregator") as typeof import("../aggregator");
type Aggregator = InstanceType<typeof Aggregator>;

const realNow = Date.now;
let nowMs = realNow();
Date.now = () => nowMs;
const made: Aggregator[] = [];
after(() => {
  for (const agg of made) agg.dispose();
  Date.now = realNow;
  fs.rmSync(HOME, { recursive: true, force: true });
});

const PROVIDER = "https://llm.example/anthropic";

/** A provider with a rate per million tokens for each model in `rates`, which a
 *  test can change. A model that is not there has none. */
function provider(rates: Record<string, number>): BillingSource {
  return {
    context: () => ({ endpoint: PROVIDER, overrideSeen: true }),
    prices: () => {
      const models = Object.entries(rates).map(([model, usd]) => [
        model,
        { input: usd, output: usd, cacheRead: usd, cacheWrite: usd },
      ]);
      return models.length > 0
        ? parseProviders({
            p: { endpoint: PROVIDER, models: Object.fromEntries(models) },
          })
        : emptyPriceTable();
    },
  };
}

function aggregator(billing?: BillingSource, maxTurns?: number) {
  const agg = new Aggregator(
    billing,
    undefined,
    undefined,
    undefined,
    maxTurns,
  );
  made.push(agg);
  return agg;
}

/** Takes the turns past the cap, as a leader's month files do. */
const TAKEN = (): boolean => true;

/** A window that takes over from `snap`, for which no prompt is running, so
 *  that every one past the cap can leave. */
function takeOver(
  snap: Snapshot,
  billing?: BillingSource,
  maxTurns?: number,
): Aggregator {
  const agg = aggregator(billing, maxTurns);
  agg.load(JSON.parse(JSON.stringify(snap)) as Snapshot);
  return agg;
}

let requests = 0;

/** A request of `prompt` that ends at `iso`, with the clock moved there. Claude
 *  Code costs it at $1, and it has a million tokens for a provider's rate. */
function send(
  agg: Aggregator,
  prompt: string,
  iso: string,
  model = "claude-opus-5-6",
): void {
  nowMs = Date.parse(iso);
  agg.handleEvent(
    "claude_code.api_request",
    {
      "prompt.id": prompt,
      "session.id": prompt,
      request_id: `req_${++requests}`,
      model,
      output_tokens: 1_000_000,
      duration_ms: 1_000,
      cost_usd: 1,
    },
    nowMs,
  );
}

/** What a snapshot's ledger comes to by day, a day marked as a lower bound
 *  ending in "+". Every split has to agree with its day on the way. */
function days(snap: Snapshot): Record<string, string> {
  const out: Record<string, string> = {};
  const marked = new Set(snap.unpricedDays);
  const daily = snap.dailyCost ?? {};
  for (const key of [...Object.keys(daily), ...marked]) {
    out[key] =
      `${Number((daily[key] ?? 0).toFixed(6))}${marked.has(key) ? "+" : ""}`;
  }
  for (const [key, split] of Object.entries(snap.daySplits ?? {})) {
    const sum = Object.values(split.usd).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(sum - (daily[key] ?? 0)) < 1e-9, `${key} adds up`);
    assert.equal(split.unpriced.length > 0, marked.has(key), `${key} marked`);
  }
  return out;
}

const splitOf = (snap: Snapshot, key: string): DaySplit | undefined =>
  snap.daySplits?.[key];

for (const handedOver of [false, true]) {
  const how = handedOver ? ", with a new leader in between" : "";
  test(`a turn running past midnight counts once, on the day it ends${how}`, () => {
    // On the first day of a history.
    let agg = aggregator();
    send(agg, "p", "2026-12-21T23:58:00Z");
    assert.deepEqual(days(agg.snapshot()), { "2026-12-21": "1" });
    if (handedOver) agg = takeOver(agg.snapshot());
    send(agg, "p", "2026-12-22T00:03:00Z");
    const snap = agg.snapshot();
    assert.deepEqual(days(snap), { "2026-12-22": "2" });
    assert.deepEqual(snap.daySplits, {
      "2026-12-22": { usd: { "00:00": 2 }, unpriced: [] },
    });
  });
}

test("an unpriced turn running past midnight marks only the day it ends on", () => {
  const agg = aggregator(provider({}));
  send(agg, "p", "2026-12-21T23:58:00Z", "unrated");
  assert.deepEqual(days(agg.snapshot()), { "2026-12-21": "0+" });
  send(agg, "p", "2026-12-22T00:03:00Z", "unrated");
  assert.deepEqual(days(agg.snapshot()), { "2026-12-22": "0+" });
});

test("a turn that goes on after its day has lost turns leaves that day too", () => {
  // With room for one turn, and taken over once "a" has ended.
  const first = aggregator();
  send(first, "a", "2026-12-21T01:00:00Z");
  const agg = takeOver(first.snapshot(), undefined, 1);
  send(agg, "p", "2026-12-21T23:58:00Z");
  const before = agg.snapshot(TAKEN);
  assert.equal(before.turns.length, 1);
  assert.deepEqual(days(before), { "2026-12-21": "2" });
  send(agg, "p", "2026-12-22T00:03:00Z");
  assert.deepEqual(days(agg.snapshot()), {
    "2026-12-21": "1",
    "2026-12-22": "2",
  });
});

for (const [unpricedAt, pricedAt] of [
  ["03:00", "20:00"],
  ["03:01", "03:13"], // within one quarter hour
]) {
  test(`a day stays marked once its unpriced turn is pruned (${unpricedAt}, ${pricedAt})`, () => {
    const billing = provider({ rated: 2 });
    const first = aggregator(billing);
    send(first, "u", `2026-12-10T${unpricedAt}:00Z`, "unrated");
    send(first, "p", `2026-12-10T${pricedAt}:00Z`, "rated");
    const both = first.snapshot();
    assert.deepEqual(days(both), { "2026-12-10": "2+" });

    // There is room for the later turn alone, which is the priced one.
    const one = takeOver(both, billing, 1).snapshot(TAKEN);
    assert.deepEqual(
      one.turns.map((t) => t.promptId),
      ["p"],
    );
    assert.deepEqual(days(one), { "2026-12-10": "2+" });
    assert.deepEqual(splitOf(one, "2026-12-10")?.unpriced, ["03:00"]);

    // Nor does another leader, or the end of the priced turn, clear the mark.
    const next = takeOver(one, billing).snapshot(TAKEN);
    assert.deepEqual(days(next), { "2026-12-10": "2+" });
    const none = takeOver(next, billing, 0).snapshot(TAKEN);
    assert.equal(none.turns.length, 0);
    assert.deepEqual(days(none), { "2026-12-10": "2+" });
    assert.deepEqual(days(takeOver(none, billing).snapshot()), days(none));
  });
}

test("a pruned unpriced turn outlives another of its quarter hour being priced", () => {
  const rates: Record<string, number> = {};
  const first = aggregator(provider(rates));
  send(first, "a", "2026-12-10T03:01:00Z", "m");
  send(first, "b", "2026-12-10T03:13:00Z", "m");
  // The snapshot that prunes "a" is the one the next leader starts from, and
  // only then is "b" priced.
  const snap = takeOver(first.snapshot(), provider(rates), 1).snapshot(TAKEN);
  assert.equal(snap.turns.length, 1);
  const third = takeOver(snap, provider(rates));
  rates.m = 3;
  assert.deepEqual(days(third.snapshot()), { "2026-12-10": "3+" });
});

test("a day is no longer marked once its unpriced turn prices", () => {
  const rates: Record<string, number> = {};
  const agg = aggregator(provider(rates));
  send(agg, "p", "2026-12-10T03:00:00Z", "m");
  const before = agg.snapshot();
  assert.deepEqual(days(before), { "2026-12-10": "0+" });
  rates.m = 3;
  assert.deepEqual(days(agg.snapshot()), { "2026-12-10": "3" });
  // The same where the window that takes over is the one with a rate.
  const next = takeOver(before, provider(rates));
  assert.deepEqual(days(next.snapshot()), { "2026-12-10": "3" });
});

test("a day keeps its total as its turns are pruned and their rate goes", () => {
  const rates: Record<string, number> = { m: 2 };
  const first = aggregator(provider(rates));
  send(first, "a", "2026-12-10T03:00:00Z", "m");
  send(first, "b", "2026-12-10T20:00:00Z", "m");
  let snap = first.snapshot();
  delete rates.m;
  for (const kept of [2, 1, 0]) {
    snap = takeOver(snap, provider(rates), kept).snapshot(TAKEN);
    assert.equal(snap.turns.length, kept);
    assert.deepEqual(days(snap), { "2026-12-10": "4" });
    assert.deepEqual(splitOf(snap, "2026-12-10"), {
      usd: { "03:00": 2, "20:00": 2 },
      unpriced: [],
    });
  }
});

test("a day keeps the cost of the turns that the cap on turns drops", () => {
  // "early" is taken in second of the 1,001, and is the first to have ended.
  const first = aggregator();
  send(first, "late", "2026-12-11T04:00:00Z");
  send(first, "early", "2026-12-10T23:00:00Z");
  for (let i = 0; i < 999; i++) send(first, `t${i}`, "2026-12-11T03:00:00Z");
  let snap = first.snapshot();
  assert.equal(snap.turns.length, 1_001, "dropped with no file to go to");
  for (let leader = 0; leader < 2; leader++) {
    snap = takeOver(snap).snapshot(TAKEN);
    // A hundred at once, so that the next hundred change nothing.
    assert.equal(snap.turns.length, 901);
    const kept = new Set(snap.turns.map((t) => t.promptId));
    assert.ok(kept.has("late") && !kept.has("early"), "not the oldest");
    assert.deepEqual(days(snap), { "2026-12-10": "1", "2026-12-11": "1000" });
  }
});

test("a corrected rate reaches every turn still retained", () => {
  const rates: Record<string, number> = { m: 4 };
  const first = aggregator(provider(rates));
  send(first, "a", "2026-12-10T03:00:00Z", "m");
  send(first, "b", "2026-12-10T20:00:00Z", "m");
  send(first, "c", "2026-12-11T10:00:00Z", "m");
  const agg = takeOver(first.snapshot(), provider(rates), 2);
  assert.deepEqual(days(agg.snapshot(TAKEN)), {
    "2026-12-10": "8",
    "2026-12-11": "4",
  });
  // Lowered, on a complete day and for what is left of one that has lost "a".
  rates.m = 1;
  assert.deepEqual(days(agg.snapshot()), {
    "2026-12-10": "5",
    "2026-12-11": "1",
  });
});

test("a window that waits to lead can load the same history again and again", () => {
  // Its own rate prices the turns otherwise than the leader's did.
  const lead = aggregator(provider({ m: 2 }));
  send(lead, "p", "2026-12-10T12:00:00Z", "m");
  send(lead, "u", "2026-12-10T12:30:00Z", "other");
  const snap = JSON.parse(JSON.stringify(lead.snapshot())) as Snapshot;
  const asWritten = JSON.stringify(snap);
  const billing = provider({ m: 1, other: 3 });
  let agg = aggregator(billing);
  for (let attempt = 0; attempt < 3; attempt++) {
    agg = aggregator(billing);
    agg.load(snap);
  }
  assert.equal(JSON.stringify(snap), asWritten);
  assert.deepEqual(days(agg.snapshot()), { "2026-12-10": "4" });
});

test("a build that prices a turn otherwise leaves nothing of the old figure", () => {
  const lead = aggregator(provider({ m: 2 }));
  send(lead, "p", "2026-12-10T12:00:00Z", "m");
  const snap = lead.snapshot();
  // As a build with another rule for the same rate would have counted it.
  snap.turns[0].lastPricedUsd = 5;
  snap.dailyCost = { "2026-12-10": 5 };
  snap.daySplits = { "2026-12-10": { usd: { "12:00": 5 }, unpriced: [] } };
  assert.deepEqual(days(takeOver(snap, provider({ m: 2 })).snapshot()), {
    "2026-12-10": "2",
  });
});

test("a day whose split does not add up to its figure goes by the figure", () => {
  const first = aggregator();
  send(first, "p", "2026-12-10T12:00:00Z");
  const snap = first.snapshot();
  snap.dailyCost = { "2026-12-10": 4 };
  const next = takeOver(snap).snapshot();
  assert.deepEqual(next.daySplits, {});
  assert.deepEqual(days(next), { "2026-12-10": "4" });
});

test("a day banked by a build that kept no splits keeps its total and its mark", () => {
  const billing = provider({ rated: 2 });
  const first = aggregator(billing);
  send(first, "u", "2026-12-10T03:00:00Z", "unrated");
  send(first, "a", "2026-12-10T04:00:00Z", "rated");
  send(first, "b", "2026-12-10T20:00:00Z", "rated");
  send(first, "u2", "2026-12-11T03:00:00Z", "unrated");
  send(first, "c", "2026-12-11T20:00:00Z", "rated");
  send(first, "d", "2026-12-12T20:00:00Z", "rated");
  const { daySplits: _, ...snap } = first.snapshot();
  // Each of the first two days has lost turns: "u" and "a", and "u2" alone.
  snap.turns = snap.turns.filter((t) => ["b", "c", "d"].includes(t.promptId));
  const banked = {
    "2026-12-10": "4+",
    "2026-12-11": "2+",
    "2026-12-12": "2",
  };
  assert.deepEqual(days(snap), banked);
  // Neither has a split that its turns could give in full.
  assert.deepEqual(Object.keys(splitsFromTurns(snap)), ["2026-12-12"]);
  let next: Snapshot = { ...snap, daySplits: splitsFromTurns(snap) };
  for (const kept of [3, 0]) {
    next = takeOver(next, billing, kept).snapshot(TAKEN);
    assert.deepEqual(days(next), banked);
    assert.deepEqual(Object.keys(next.daySplits ?? {}), ["2026-12-12"]);
  }
  assert.equal(next.turns.length, 0);
});

test("a day banked without a split is unmarked once its unpriced turn prices", () => {
  const rates: Record<string, number> = { rated: 2 };
  const first = aggregator(provider(rates));
  send(first, "a", "2026-12-10T04:00:00Z", "rated");
  send(first, "u", "2026-12-10T20:00:00Z", "late");
  const { daySplits: _, ...snap } = first.snapshot();
  snap.turns = snap.turns.filter((t) => t.promptId === "u"); // "a" is pruned
  const agg = takeOver(snap, provider(rates));
  assert.deepEqual(days(agg.snapshot()), { "2026-12-10": "2+" });
  rates.late = 3;
  assert.deepEqual(days(agg.snapshot()), { "2026-12-10": "5" });
});

test("a day past 95 days keeps its total and its mark, without its split", () => {
  const rates: Record<string, number> = { m: 2 };
  const first = aggregator(provider(rates));
  // Of each kind of turn, one is pruned and one retained.
  send(first, "a", "2026-08-10T03:00:00Z", "m");
  send(first, "u", "2026-08-10T03:05:00Z", "unrated");
  send(first, "b", "2026-08-10T20:00:00Z", "m");
  send(first, "v", "2026-08-10T20:05:00Z", "late");
  send(first, "new", "2026-12-10T12:00:00Z", "m");
  let snap = takeOver(first.snapshot(), provider(rates), 3).snapshot(TAKEN);
  assert.deepEqual(
    snap.turns.map((t) => t.promptId),
    ["b", "v", "new"],
  );
  for (let leader = 0; leader < 3; leader++) {
    assert.deepEqual(days(snap), { "2026-08-10": "4+", "2026-12-10": "2" });
    assert.deepEqual(Object.keys(snap.daySplits ?? {}), ["2026-12-10"]);
    snap = takeOver(snap, provider(rates)).snapshot();
  }
  // A rate still reaches the retained turns, and the pruned one that never had
  // any still leaves the day marked.
  Object.assign(rates, { m: 3, late: 5 });
  snap = takeOver(snap, provider(rates)).snapshot();
  assert.deepEqual(days(snap), { "2026-08-10": "10+", "2026-12-10": "3" });

  // Nor does the rest leaving change it, a year on.
  nowMs = Date.parse("2027-12-10T12:00:00Z");
  snap = takeOver(snap, provider(rates), 0).snapshot(TAKEN);
  assert.equal(snap.turns.length, 0);
  assert.deepEqual(days(snap), { "2026-08-10": "10+", "2026-12-10": "3" });
  assert.deepEqual(snap.daySplits, {});
  assert.deepEqual(days(takeOver(snap).snapshot()), days(snap));
});

test("a day past 95 days is unmarked once its one unpriced turn prices", () => {
  const rates: Record<string, number> = { m: 2 };
  const first = aggregator(provider(rates));
  send(first, "a", "2026-08-10T03:00:00Z", "m");
  send(first, "v", "2026-08-10T20:05:00Z", "late");
  nowMs = Date.parse("2026-12-10T12:00:00Z");
  const snap = takeOver(first.snapshot(), provider(rates), 1).snapshot(TAKEN);
  assert.deepEqual(days(snap), { "2026-08-10": "2+" });
  rates.late = 5;
  const next = takeOver(snap, provider(rates)).snapshot();
  assert.deepEqual(days(next), { "2026-08-10": "7" });
});
