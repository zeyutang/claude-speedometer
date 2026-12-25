// Auto mode check records: how `auto-mode-checks.jsonl` is read, and how each
// line is counted in the prompt of its session's first request to end at or
// after it, whether the line is read before that request or after.

import { after, test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fmtPricedCost } from "../format";
import {
  BillingSource,
  RequestTokens,
  parseProviders,
  priceTurn,
} from "../pricing";
import { Snapshot, Turn, costWindows, utcDayKey, viewOf } from "../types";

// A session resolves to its project directory through transcripts under a
// home directory fixed when the aggregator's modules load, so they load only
// once it is a scratch one, where no transcript is found.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "speedometer-checks-"));
process.env.HOME = HOME;
after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const { Aggregator } =
  require("../aggregator") as typeof import("../aggregator");
type Aggregator = InstanceType<typeof Aggregator>;
const { AutoModeCheckLog } =
  require("../autoModeChecks") as typeof import("../autoModeChecks");
const { NO_WEB_SEARCHES } =
  require("../webSearches") as typeof import("../webSearches");

const PROVIDER = "https://llm.example/anthropic";
const ANTHROPIC = "https://api.anthropic.com";
const MAIN = "gpt-6.2-astra";
const OPUS = "claude-opus-5-5";
const HAIKU = "claude-haiku-5-5";
const SESSION = "3f0c6b1e-5d2a-4c8e-9b7f-2a1d4e6f8c90";
const OTHER_SESSION = "8a1d2c3b-0f9e-4d7c-a6b5-4e3d2c1b0a99";
const DAY_MS = 24 * 60 * 60 * 1000;
const MAIN_RATE = { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2 };
const PRICES = parseProviders({
  astra: { endpoint: PROVIDER, models: { [MAIN]: MAIN_RATE } },
});

/** Sessions on a provider that has no rate for a Claude model. */
const ON_PROVIDER: BillingSource = {
  context: () => ({ endpoint: PROVIDER, overrideSeen: true }),
  prices: () => PRICES,
};

// Where each test's requests and checks start: a minute ago, or the start of
// the UTC day where that is later, so that all of a test's fall on one day.
const NOW = Date.now();
const T0 = Math.max(
  NOW - 60_000,
  Date.UTC(
    new Date(NOW).getUTCFullYear(),
    new Date(NOW).getUTCMonth(),
    new Date(NOW).getUTCDate(),
  ),
);
const DAY = utcDayKey(T0);

const MAIN_TOKENS: RequestTokens = [2, 400, 30_000, 2_000];
const CHECK_TOKENS: RequestTokens = [2_300, 180, 41_200, 0];
const CHECK_COST = 0.02104;

interface Request {
  id: string;
  prompt: string;
  atMs: number;
  session?: string;
  tokens?: RequestTokens;
}

/** A request of the session's own, as Claude Code reports it. */
function send(agg: Aggregator, r: Request): void {
  const tokens = r.tokens ?? MAIN_TOKENS;
  agg.handleEvent(
    "claude_code.api_request",
    {
      "prompt.id": r.prompt,
      "session.id": r.session ?? SESSION,
      request_id: r.id,
      model: MAIN,
      effort: "high",
      query_source: "sdk",
      input_tokens: tokens[0],
      output_tokens: tokens[1],
      cache_read_tokens: tokens[2],
      cache_creation_tokens: tokens[3],
      duration_ms: 4_000,
      cost_usd: 0.5,
    },
    r.atMs,
  );
}

/** One line of the record, as a tool that ran the check writes it, for a
 *  check that ended at `atMs`. */
function line(
  requestId: string,
  atMs: number,
  extra: Record<string, unknown> = {},
): string {
  return (
    JSON.stringify({
      v: 1,
      at: new Date(atMs).toISOString(),
      sessionId: SESSION,
      filedUnder: MAIN,
      model: OPUS,
      requestId,
      outcome: "not_flagged",
      usage: {
        input_tokens: CHECK_TOKENS[0],
        output_tokens: CHECK_TOKENS[1],
        cache_read_input_tokens: CHECK_TOKENS[2],
        cache_creation_input_tokens: CHECK_TOKENS[3],
      },
      costUsd: CHECK_COST,
      ...extra,
    }) + "\n"
  );
}

/** Run `body` with the path of a record file in a scratch directory, which
 *  starts out absent. */
function withRecord(body: (file: string) => void): void {
  const dir = fs.mkdtempSync(path.join(HOME, "record-"));
  try {
    body(path.join(dir, "auto-mode-checks.jsonl"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** An aggregator reading the record at `file`, disposed after `body`. */
function withAggregator(file: string, body: (agg: Aggregator) => void): void {
  const agg = new Aggregator(
    ON_PROVIDER,
    NO_WEB_SEARCHES,
    new AutoModeCheckLog(file),
  );
  try {
    body(agg);
  } finally {
    agg.dispose();
  }
}

/** Every row of checks in `snap`. */
function checkRows(snap: Snapshot): Turn[] {
  return snap.turns.filter((t) => t.autoModeChecks !== undefined);
}

/** The prompt's row of checks on `model`. */
function checkRowOf(
  snap: Snapshot,
  prompt: string,
  model = OPUS,
): Turn | undefined {
  return checkRows(snap).find(
    (t) => t.promptId === prompt && t.model === model,
  );
}

/** A row's four sums, in the order a request's counts are kept. */
function sumsOf(t: Turn): RequestTokens {
  return [
    t.inputTokens,
    t.outputTokens,
    t.cacheReadTokens,
    t.cacheCreationTokens,
  ];
}

/** `tokens` taken `n` times. */
function times(n: number, tokens: RequestTokens): RequestTokens {
  return tokens.map((count) => n * count) as RequestTokens;
}

function assertUsd(actual: number, expected: number): void {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
}

/** What `tokens` cost at the main model's rate on the provider. */
function atMainRate([input, output, read, write]: RequestTokens): number {
  return (
    (input * MAIN_RATE.input +
      output * MAIN_RATE.output +
      read * MAIN_RATE.cacheRead +
      write * MAIN_RATE.cacheWrite) /
    1e6
  );
}

/** A row of checks, checked whole: billed by Anthropic, with no effort level
 *  or request time, holding `keys` with the default line's counts, at the
 *  default cost for each but the `unpriced` many. */
function assertCheckRow(
  row: Turn | undefined,
  keys: string[],
  unpriced = 0,
): asserts row is Turn {
  assert.ok(row, "no row of checks");
  assert.equal(row.endpoint, ANTHROPIC);
  assert.equal(row.costBasis, "upstream");
  assert.equal(row.effort, undefined);
  assert.equal(row.totalDurationMs, 0);
  assert.equal(row.requests, keys.length);
  assert.deepEqual(sumsOf(row), times(keys.length, CHECK_TOKENS));
  assertUsd(row.costUsd, (keys.length - unpriced) * CHECK_COST);
  assert.deepEqual(row.autoModeChecks, { keys, unpriced });
}

test("the reader yields each line it can count, and nothing from a missing file", () => {
  withRecord((file) => {
    const log = new AutoModeCheckLog(file);
    assert.deepEqual(log.readNew(), []);
    assert.equal(fs.existsSync(file), false, "a reader created the file");

    const without = (field: string): string => {
      const { [field]: _, ...rest } = JSON.parse(line("req_x", T0));
      return JSON.stringify(rest) + "\n";
    };
    fs.writeFileSync(
      file,
      line("req_ok", T0) +
        line("req_v2", T0, { v: 2 }) +
        without("at") +
        line("req_bad_at", T0, { at: "not a time" }) +
        without("sessionId") +
        line("req_no_session", T0, { sessionId: null }) +
        without("model") +
        without("usage") +
        line("req_usage_list", T0, { usage: [1, 2, 3, 4] }) +
        "not json\n" +
        line("req_cost_text", T0, { costUsd: "0.02" }) +
        line("req_counts", T0, {
          usage: { output_tokens: 7, input_tokens: -1 },
        }) +
        line("", T0, { requestId: null }) +
        line("", T0 + 1, { requestId: "" }),
    );
    const read = log.readNew();
    assert.deepEqual(read[0], {
      key: "req_ok",
      sessionId: SESSION,
      atMs: T0,
      model: OPUS,
      tokens: CHECK_TOKENS,
      costUsd: CHECK_COST,
    });
    // A cost that is not a figure reads as none, never as free.
    assert.equal(read[1].key, "req_cost_text");
    assert.equal(read[1].costUsd, undefined);
    // A count that is missing or not a count reads as none.
    assert.equal(read[2].key, "req_counts");
    assert.deepEqual(read[2].tokens, [0, 7, 0, 0]);
    // A line with no request id is keyed by its session, time and model.
    assert.deepEqual(
      read.slice(3).map((check) => check.key),
      [
        `${SESSION} ${new Date(T0).toISOString()} ${OPUS}`,
        `${SESSION} ${new Date(T0 + 1).toISOString()} ${OPUS}`,
      ],
    );
    assert.equal(read.length, 5);
    assert.deepEqual(log.readNew(), [], "a line was read twice");
  });
});

test("a line read before its request's event lands in that event's prompt", () => {
  // Read at a write of the state before the request arrives, and read with
  // the request itself.
  for (const readFirst of [true, false]) {
    withRecord((file) => {
      withAggregator(file, (agg) => {
        send(agg, { id: "r1", prompt: "p1", atMs: T0 + 1_000 });
        fs.writeFileSync(file, line("req_c1", T0 + 4_000));
        if (readFirst) {
          assert.deepEqual(checkRows(agg.snapshot()), [], "counted too soon");
        }
        send(agg, { id: "r2", prompt: "p2", atMs: T0 + 5_000 });
        const snap = agg.snapshot();
        const row = checkRowOf(snap, "p2");
        assertCheckRow(row, ["req_c1"]);
        assert.equal(row.sessionId, SESSION);
        assert.equal(row.lastMs, T0 + 4_000);
        assert.equal(checkRows(snap).length, 1);
      });
    });
  }
});

test("a line read after its turn's events lands in that turn, not in an earlier or later prompt of the session", () => {
  withRecord((file) => {
    withAggregator(file, (agg) => {
      send(agg, { id: "r1", prompt: "p1", atMs: T0 + 1_000 });
      send(agg, { id: "r2", prompt: "p1", atMs: T0 + 3_000 });
      send(agg, { id: "r3", prompt: "p2", atMs: T0 + 10_000 });
      send(agg, { id: "r4", prompt: "p2", atMs: T0 + 14_000 });
      send(agg, { id: "r5", prompt: "p3", atMs: T0 + 30_000 });
      assert.deepEqual(checkRows(agg.snapshot()), []);

      // Checks of p2's first request and of its last.
      fs.writeFileSync(
        file,
        line("req_c1", T0 + 9_000) + line("req_c2", T0 + 13_500),
      );
      const snap = agg.snapshot();
      assertCheckRow(checkRowOf(snap, "p2"), ["req_c1", "req_c2"]);
      assert.equal(checkRows(snap).length, 1);
    });
  });
});

test("a request ending at the very time of a check is the check's own", () => {
  for (const late of [false, true]) {
    withRecord((file) => {
      withAggregator(file, (agg) => {
        send(agg, { id: "r1", prompt: "p1", atMs: T0 + 1_000 });
        if (!late) fs.writeFileSync(file, line("req_c1", T0 + 3_000));
        send(agg, { id: "r2", prompt: "p1", atMs: T0 + 3_000 });
        send(agg, { id: "r3", prompt: "p2", atMs: T0 + 8_000 });
        if (late) fs.writeFileSync(file, line("req_c1", T0 + 3_000));
        const snap = agg.snapshot();
        assertCheckRow(checkRowOf(snap, "p1"), ["req_c1"]);
        assert.equal(checkRows(snap).length, 1);
      });
    });
  }
});

test("a line whose session has no event yet waits, and is given up on after seven days", () => {
  withRecord((file) => {
    withAggregator(file, (agg) => {
      fs.writeFileSync(
        file,
        line("req_c1", T0 + 2_000, { sessionId: OTHER_SESSION }),
      );
      // Another session's requests leave it waiting.
      send(agg, { id: "r1", prompt: "p1", atMs: T0 + 3_000 });
      send(agg, { id: "r2", prompt: "p2", atMs: T0 + 6_000 });
      assert.deepEqual(checkRows(agg.snapshot()), []);
      // Its own session's first request counts it.
      send(agg, {
        id: "r3",
        prompt: "q1",
        session: OTHER_SESSION,
        atMs: T0 + 9_000,
      });
      const row = checkRowOf(agg.snapshot(), "q1");
      assertCheckRow(row, ["req_c1"]);
      assert.equal(row.sessionId, OTHER_SESSION);
    });
  });

  // Its session's first request days later still counts it, until seven days
  // have passed, when a write of the state lets it go.
  const realNow = Date.now;
  for (const [days, kept] of [
    [6.5, true],
    [7.5, false],
  ] as const) {
    try {
      withRecord((file) => {
        withAggregator(file, (agg) => {
          fs.writeFileSync(
            file,
            line("req_c2", T0, { sessionId: OTHER_SESSION }),
          );
          assert.deepEqual(checkRows(agg.snapshot()), []);
          const later = realNow() + days * DAY_MS;
          Date.now = () => later;
          agg.snapshot();
          send(agg, {
            id: "r1",
            prompt: "q1",
            session: OTHER_SESSION,
            atMs: later,
          });
          const snap = agg.snapshot();
          if (kept) assertCheckRow(checkRowOf(snap, "q1"), ["req_c2"]);
          else assert.deepEqual(checkRows(snap), [], `kept at ${days} days`);
        });
      });
    } finally {
      Date.now = realNow;
    }
  }
});

test("the lines of two sessions written in between each other land in their own sessions", () => {
  for (const late of [false, true]) {
    withRecord((file) => {
      withAggregator(file, (agg) => {
        const other = { sessionId: OTHER_SESSION, model: HAIKU };
        const lines =
          line("req_a1", T0 + 2_000) +
          line("req_b1", T0 + 2_100, other) +
          line("req_a2", T0 + 2_200) +
          line("req_b2", T0 + 2_300, other);
        if (!late) fs.writeFileSync(file, lines);
        send(agg, { id: "a1", prompt: "pa", atMs: T0 + 1_000 });
        send(agg, {
          id: "b1",
          prompt: "pb",
          session: OTHER_SESSION,
          atMs: T0 + 1_500,
        });
        send(agg, { id: "a2", prompt: "pa", atMs: T0 + 3_000 });
        send(agg, {
          id: "b2",
          prompt: "pb",
          session: OTHER_SESSION,
          atMs: T0 + 3_500,
        });
        if (late) fs.writeFileSync(file, lines);
        const snap = agg.snapshot();
        const a = checkRowOf(snap, "pa");
        assertCheckRow(a, ["req_a1", "req_a2"]);
        assert.equal(a.sessionId, SESSION);
        const b = checkRowOf(snap, "pb", HAIKU);
        assertCheckRow(b, ["req_b1", "req_b2"]);
        assert.equal(b.sessionId, OTHER_SESSION);
        assert.equal(checkRows(snap).length, 2);
      });
    });
  }
});

test("reading the file again after a leader handover applies no line twice", () => {
  withRecord((file) => {
    const noId = line("", T0 + 5_500, { requestId: null });
    let first: Snapshot | undefined;
    fs.writeFileSync(file, line("req_c1", T0 + 2_000));
    withAggregator(file, (agg) => {
      // Counted as its request arrives.
      send(agg, { id: "r1", prompt: "p1", atMs: T0 + 1_000 });
      send(agg, { id: "r2", prompt: "p1", atMs: T0 + 3_000 });
      send(agg, { id: "r3", prompt: "p2", atMs: T0 + 6_000 });
      agg.snapshot();
      // Counted at once, its request already in, and held, its request not.
      fs.appendFileSync(
        file,
        line("req_c2", T0 + 5_000) + noId + line("req_c3", T0 + 8_000),
      );
      first = JSON.parse(JSON.stringify(agg.snapshot()));
    });
    assertCheckRow(checkRowOf(first!, "p1"), ["req_c1"]);
    const key = `${SESSION} ${new Date(T0 + 5_500).toISOString()} ${OPUS}`;
    assertCheckRow(checkRowOf(first!, "p2"), ["req_c2", key]);
    assert.equal(checkRows(first!).length, 2);

    withAggregator(file, (agg) => {
      agg.load(JSON.parse(JSON.stringify(first)));
      const again = agg.snapshot();
      assert.deepEqual(again.turns, first!.turns);
      assert.deepEqual(again.dailyCost, first!.dailyCost);
      assert.deepEqual(again.unpricedDays, first!.unpricedDays);
      // The one held at the handover is counted once its request arrives.
      send(agg, { id: "r4", prompt: "p3", atMs: T0 + 9_000 });
      const snap = agg.snapshot();
      assertCheckRow(checkRowOf(snap, "p3"), ["req_c3"]);
      assert.equal(checkRows(snap).length, 3);
    });
  });
});

test("a null costUsd gives an unpriced row with its tokens", () => {
  withRecord((file) => {
    fs.writeFileSync(
      file,
      line("req_c1", T0 + 2_000, { costUsd: null }) +
        line("req_c2", T0 + 2_500) +
        line("req_c3", T0 + 2_600, { model: HAIKU, costUsd: 0.0031 }),
    );
    withAggregator(file, (agg) => {
      send(agg, { id: "r1", prompt: "p1", atMs: T0 + 3_000 });
      const snap = agg.snapshot();
      // One check without a cost leaves its row without a figure.
      const row = checkRowOf(snap, "p1");
      assertCheckRow(row, ["req_c1", "req_c2"], 1);
      assert.equal(priceTurn(row, PRICES).state, "unpriced");
      assert.equal(fmtPricedCost(viewOf(row, NOW, PRICES).cost), "unpriced");
      // A row of checks on another model keeps its own.
      const haiku = checkRowOf(snap, "p1", HAIKU);
      assert.ok(haiku);
      assert.deepEqual(priceTurn(haiku, PRICES), {
        state: "upstream",
        usd: 0.0031,
      });
      // The day is marked as understated, and its total holds the rest.
      assert.deepEqual(snap.unpricedDays, [DAY]);
      assertUsd(snap.dailyCost?.[DAY] ?? 0, atMainRate(MAIN_TOKENS) + 0.0031);
    });
  });
});

test("the day's total includes the checks' cost", () => {
  withRecord((file) => {
    fs.writeFileSync(
      file,
      line("req_c1", T0 + 2_000) +
        line("req_c2", T0 + 2_500, { model: HAIKU, costUsd: 0.0125 }),
    );
    withAggregator(file, (agg) => {
      send(agg, { id: "r1", prompt: "p1", atMs: T0 + 1_000 });
      send(agg, { id: "r2", prompt: "p1", atMs: T0 + 3_000 });
      const snap = agg.snapshot();
      const expected = 2 * atMainRate(MAIN_TOKENS) + CHECK_COST + 0.0125;
      assertUsd(snap.dailyCost?.[DAY] ?? 0, expected);
      assert.deepEqual(snap.unpricedDays, []);
      const windows = costWindows(snap, T0, "utc");
      for (const window of [windows.today, windows.week, windows.month]) {
        assertUsd(window.usd, expected);
        assert.equal(window.lowerBound, false);
      }
    });
  });
});

test("a line whose prompt was pruned does not join a later prompt of its session", () => {
  withRecord((file) => {
    withAggregator(file, (agg) => {
      send(agg, { id: "r1", prompt: "p1", atMs: T0 + 1_000 });
      // Rows enough after it for the cap on those retained, a thousand, to
      // have it leave for its month's file.
      for (let i = 0; i < 1_000; i++) {
        send(agg, {
          id: `f${i}`,
          prompt: `f${i}`,
          session: OTHER_SESSION,
          atMs: T0 + 2_000 + i,
        });
      }
      send(agg, { id: "r2", prompt: "p2", atMs: T0 + 5_000 });
      send(agg, { id: "r3", prompt: "p3", atMs: T0 + 6_000 });
      const pruned = agg.snapshot(() => true);
      assert.equal(
        pruned.turns.some((t) => t.promptId === "p1"),
        false,
        "the first prompt was kept",
      );
      assert.ok(pruned.turns.some((t) => t.promptId === "p2"));

      // Written for the pruned prompt, and read only now.
      fs.writeFileSync(file, line("req_c1", T0 + 500));
      assert.deepEqual(checkRows(agg.snapshot()), []);
      send(agg, { id: "r4", prompt: "p3", atMs: T0 + 7_000 });
      assert.deepEqual(checkRows(agg.snapshot()), []);
    });
  });
});

test("a line counted in a row that has left is not counted again by the next leader", () => {
  withRecord((file) => {
    let snap: Snapshot | undefined;
    const lead = (body: (agg: Aggregator) => void): Snapshot => {
      withAggregator(file, (agg) => {
        if (snap) agg.load(snap);
        body(agg);
        snap = JSON.parse(JSON.stringify(agg.snapshot(() => true))) as Snapshot;
      });
      return snap!;
    };
    fs.writeFileSync(file, line("req_c1", T0 + 2_000));
    const first = lead((agg) =>
      send(agg, { id: "r1", prompt: "p1", atMs: T0 + 3_000 }),
    );
    assertCheckRow(checkRowOf(first, "p1"), ["req_c1"]);

    // Under the next, rows enough of another session for all of this one's to
    // leave.
    const second = lead((agg) => {
      for (let i = 0; i < 1_000; i++) {
        send(agg, {
          id: `f${i}`,
          prompt: `f${i}`,
          session: OTHER_SESSION,
          atMs: T0 + 4_000 + i,
        });
      }
    });
    assert.ok(!second.turns.some((t) => t.sessionId === SESSION));

    // The one after reads the record from its start, and the session goes on.
    fs.appendFileSync(file, line("req_c2", T0 + 7_500));
    const third = lead((agg) =>
      send(agg, { id: "r2", prompt: "p2", atMs: T0 + 8_000 }),
    );
    assertCheckRow(checkRowOf(third, "p2"), ["req_c2"]);
    assert.equal(checkRows(third).length, 1);
    assertUsd(
      third.dailyCost?.[DAY] ?? 0,
      1_002 * atMainRate(MAIN_TOKENS) + 2 * CHECK_COST,
    );
  });
});

test("a row of checks is listed with its prompt but never displayed", () => {
  withRecord((file) => {
    // A check that outputs more than its prompt's own requests did, and one
    // that output nothing.
    fs.writeFileSync(
      file,
      line("req_c1", T0 + 2_000, {
        usage: { input_tokens: 900, output_tokens: 5_000 },
      }) +
        line("req_c2", T0 + 2_100, {
          model: HAIKU,
          usage: { input_tokens: 600, output_tokens: 0 },
        }),
    );
    withAggregator(file, (agg) => {
      send(agg, {
        id: "r1",
        prompt: "p1",
        atMs: T0 + 3_000,
        tokens: [2, 100, 30_000, 0],
      });
      send(agg, { id: "r2", prompt: "p2", atMs: T0 + 9_000 });
      const latest = agg.getLatest();
      assert.equal(latest?.promptId, "p1");
      assert.equal(latest?.model, MAIN);
      assert.equal(latest?.autoModeChecks, undefined);
      const listed = agg.getRecent(10).filter((t) => t.autoModeChecks);
      assert.deepEqual(listed.map((t) => t.model).sort(), [HAIKU, OPUS]);
    });
  });
});

test("the same history comes out whether or not the record exists", () => {
  const snapshotWith = (record: string | undefined): Snapshot => {
    let snap: Snapshot | undefined;
    withRecord((file) => {
      if (record !== undefined) fs.writeFileSync(file, record);
      withAggregator(file, (agg) => {
        send(agg, { id: "r1", prompt: "p1", atMs: T0 + 1_000 });
        send(agg, { id: "r2", prompt: "p1", atMs: T0 + 3_000 });
        send(agg, { id: "r3", prompt: "p2", atMs: T0 + 8_000 });
        snap = agg.snapshot();
      });
    });
    return { ...snap!, updatedMs: 0 };
  };
  const absent = snapshotWith(undefined);
  assert.deepEqual(snapshotWith(""), absent);
  assert.deepEqual(snapshotWith(line("req_c1", T0 + 2_000, { v: 2 })), absent);
});
