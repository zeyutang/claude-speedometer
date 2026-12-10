// Web-search records: how `web-searches.jsonl` is read, and how a record moves
// the request it names by id onto a row billed by Anthropic, whichever of the
// two lands first.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Aggregator } from "../aggregator";
import {
  BillingSource,
  RequestTokens,
  parseProviders,
  priceTurn,
} from "../pricing";
import { Snapshot, Turn, turnKey, utcDayKey } from "../types";
import { WebSearchLog } from "../webSearches";

const FIREWORKS = "https://api.fireworks.ai/inference";
const ANTHROPIC = "https://api.anthropic.com";
const MAIN = "accounts/fireworks/models/kimi-k3";
const FILED_UNDER = "accounts/fireworks/models/glm-5p3";
const HAIKU = "claude-haiku-5-5";
const SESSION = "00000000-0000-4000-8000-00000000search";
const MAIN_RATE = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 };
const PRICES = parseProviders({
  fw: { endpoint: FIREWORKS, models: { [MAIN]: MAIN_RATE } },
});

// The search's request as Claude Code reports it, and its record.
const SEARCH_TOKENS: RequestTokens = [12_277, 1_346, 0, 0];
const SEARCH_COST = 0.011919;
const CLAUDE_CODE_GUESS = 0.105035;

/** A session on Fireworks, which has no rate for the search model. */
const ON_FIREWORKS: BillingSource = {
  context: () => ({ endpoint: FIREWORKS, overrideSeen: true }),
  prices: () => PRICES,
};

/** A session whose endpoint nothing names, so a `claude-` model reads as
 *  first party and Claude Code's figure is kept. */
const UNRESOLVED: BillingSource = {
  context: () => ({ overrideSeen: false }),
  prices: () => PRICES,
};

interface Request {
  id: string;
  model: string;
  tokens: RequestTokens;
  prompt?: string;
  source?: string;
  durationMs?: number;
  costUsd?: number;
}

function send(agg: Aggregator, r: Request, atMs = Date.now()): void {
  agg.handleEvent(
    "claude_code.api_request",
    {
      "prompt.id": r.prompt ?? "p1",
      "session.id": SESSION,
      request_id: r.id,
      model: r.model,
      effort: "high",
      query_source: r.source ?? "sdk",
      input_tokens: r.tokens[0],
      output_tokens: r.tokens[1],
      cache_read_tokens: r.tokens[2],
      cache_creation_tokens: r.tokens[3],
      duration_ms: r.durationMs ?? 1_000,
      cost_usd: r.costUsd ?? 0.5,
    },
    atMs,
  );
}

const MAIN_FIRST: Request = {
  id: "req_main_1",
  model: MAIN,
  tokens: [2, 900, 40_000, 3_000],
};
const SEARCH: Request = {
  id: "req_search_1",
  model: HAIKU,
  tokens: SEARCH_TOKENS,
  source: "web_search_tool",
  durationMs: 6_800,
  costUsd: CLAUDE_CODE_GUESS,
};
const MAIN_LAST: Request = {
  id: "req_main_2",
  model: MAIN,
  tokens: [2, 400, 45_000, 1_000],
};

/** One line of the record, as a tool that ran the search writes it. */
function line(requestId: string, extra: Record<string, unknown> = {}): string {
  return (
    JSON.stringify({
      v: 1,
      at: new Date().toISOString(),
      sessionId: SESSION,
      filedUnder: FILED_UNDER,
      model: HAIKU,
      requestId,
      usage: {
        input_tokens: SEARCH_TOKENS[0],
        output_tokens: SEARCH_TOKENS[1],
        cache_read_input_tokens: SEARCH_TOKENS[2],
        cache_creation_input_tokens: SEARCH_TOKENS[3],
        web_search_requests: 1,
      },
      costUsd: SEARCH_COST,
      ...extra,
    }) + "\n"
  );
}

/** Run `body` with the path of a record file in a scratch directory, which
 *  starts out absent. */
function withRecord(body: (file: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "speedometer-test-"));
  try {
    body(path.join(dir, "web-searches.jsonl"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** An aggregator reading the record at `file`, disposed after `body`. */
function withAggregator(
  billing: BillingSource,
  file: string,
  body: (agg: Aggregator) => void,
): void {
  const agg = new Aggregator(billing, 7, new WebSearchLog(file));
  try {
    body(agg);
  } finally {
    agg.dispose();
  }
}

function rowOf(
  snap: Snapshot,
  model: string,
  search = false,
): Turn | undefined {
  return snap.turns.find(
    (t) => t.model === model && (t.webSearch !== undefined) === search,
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

function assertUsd(actual: number, expected: number): void {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
}

/** What `tokens` cost at the main model's rate on Fireworks. */
function atMainRate([input, output, read, write]: RequestTokens): number {
  return (
    (input * MAIN_RATE.input +
      output * MAIN_RATE.output +
      read * MAIN_RATE.cacheRead +
      write * MAIN_RATE.cacheWrite) /
    1e6
  );
}

const MAIN_COST = atMainRate(MAIN_FIRST.tokens) + atMainRate(MAIN_LAST.tokens);

/** The row a search's record moved to Anthropic, checked whole, at an effort
 *  level that is by default the one `send` reports every request at. */
function assertSearchRow(
  snap: Snapshot,
  durationMs: number,
  effort = "high",
): void {
  const row = rowOf(snap, HAIKU, true);
  assert.ok(row, "no row of searches");
  assert.equal(row.endpoint, ANTHROPIC);
  assert.equal(row.costBasis, "upstream");
  assertUsd(row.costUsd, SEARCH_COST);
  assert.deepEqual(row.webSearch, { requestIds: [SEARCH.id], searches: 1 });
  assert.equal(row.requests, 1);
  assert.deepEqual(sumsOf(row), SEARCH_TOKENS);
  assert.equal(row.totalDurationMs, durationMs);
  assert.equal(row.effort, effort);
  assert.equal(row.sessionId, SESSION);
  assert.equal(row.requestTokens, undefined);
}

/** A prompt's snapshot once the record holds `record`, written before the
 *  search's request is reported or, if `late`, after it, when the request
 *  already sits on a row on Fireworks. */
function snapshotOfSearch(record: string, late: boolean): Snapshot {
  let snap: Snapshot | undefined;
  withRecord((file) => {
    if (!late) fs.writeFileSync(file, record);
    withAggregator(ON_FIREWORKS, file, (agg) => {
      send(agg, MAIN_FIRST);
      send(agg, SEARCH);
      send(agg, MAIN_LAST);
      if (late) {
        assert.equal(rowOf(agg.snapshot(), HAIKU)?.endpoint, FIREWORKS);
        fs.writeFileSync(file, record);
      }
      snap = agg.snapshot();
    });
  });
  return snap!;
}

test("the reader yields each whole line once, and only lines it knows", () => {
  withRecord((file) => {
    const log = new WebSearchLog(file);
    assert.deepEqual(log.readNew(), []);
    assert.equal(fs.existsSync(file), false, "a reader created the file");

    const { requestId: _, ...noId } = JSON.parse(line("x"));
    fs.writeFileSync(
      file,
      line("req_a") +
        line("req_v2", { v: 2 }) +
        "not json\n" +
        JSON.stringify(noId) +
        "\n" +
        line("req_no_cost", { costUsd: "0.01" }),
    );
    const [read, ...rest] = log.readNew();
    assert.deepEqual(rest, []);
    assert.equal(read.requestId, "req_a");
    assert.equal(read.model, HAIKU);
    assert.equal(read.searches, 1);
    assertUsd(read.costUsd, SEARCH_COST);
    assert.ok(Math.abs(read.atMs - Date.now()) < 60_000);
    assert.deepEqual(log.readNew(), [], "a line was read twice");

    // A line still being written is left until it is whole.
    const partial = line("req_b");
    fs.appendFileSync(file, partial.slice(0, 40));
    assert.deepEqual(log.readNew(), []);
    fs.appendFileSync(file, partial.slice(40));
    assert.deepEqual(
      log.readNew().map((s) => s.requestId),
      ["req_b"],
    );

    // A file cut short is read again from its start.
    fs.writeFileSync(file, line("req_c"));
    assert.deepEqual(
      log.readNew().map((s) => s.requestId),
      ["req_c"],
    );
  });
});

test("a long record is read from its tail, never from inside a line", () => {
  withRecord((file) => {
    // Lines of an odd length, so the tail starts inside one, none of which
    // a build can use.
    const filler = JSON.stringify({ v: 1, pad: "x".repeat(990) }) + "\n";
    const count = Math.ceil((4 * 1024 * 1024) / filler.length) + 7;
    fs.writeFileSync(file, filler.repeat(count) + line("req_last"));
    assert.deepEqual(
      new WebSearchLog(file).readNew().map((s) => s.requestId),
      ["req_last"],
    );
  });
});

test("a record read before its request sends the request to Anthropic", () => {
  withRecord((file) => {
    fs.writeFileSync(file, line(SEARCH.id));
    withAggregator(ON_FIREWORKS, file, (agg) => {
      send(agg, MAIN_FIRST);
      send(agg, SEARCH);
      send(agg, MAIN_LAST);
      const snap = agg.snapshot();
      assertSearchRow(snap, SEARCH.durationMs!);
      assert.equal(rowOf(snap, HAIKU), undefined, "left a row on Fireworks");
      const main = rowOf(snap, MAIN);
      assert.equal(main?.requests, 2);
      const today = utcDayKey(Date.now());
      assertUsd(snap.dailyCost?.[today] ?? 0, MAIN_COST + SEARCH_COST);
      assert.deepEqual(snap.unpricedDays, []);
    });
  });
});

test("a record landing after its request moves the request to Anthropic", () => {
  withRecord((file) => {
    withAggregator(ON_FIREWORKS, file, (agg) => {
      send(agg, MAIN_FIRST);
      send(agg, SEARCH);
      send(agg, MAIN_LAST);
      const before = agg.snapshot();
      const onFireworks = rowOf(before, HAIKU);
      assert.equal(onFireworks?.endpoint, FIREWORKS);
      assert.equal(priceTurn(onFireworks!, PRICES).state, "unpriced");
      assert.deepEqual(before.unpricedDays, [utcDayKey(Date.now())]);

      fs.writeFileSync(file, line(SEARCH.id));
      const after = agg.snapshot();
      assertSearchRow(after, SEARCH.durationMs!);
      assert.equal(rowOf(after, HAIKU), undefined, "left a row on Fireworks");
      assertUsd(
        after.dailyCost?.[utcDayKey(Date.now())] ?? 0,
        MAIN_COST + SEARCH_COST,
      );
      assert.deepEqual(after.unpricedDays, []);
    });
  });
});

test("a record's effort labels its row, whether read before its request or after", () => {
  for (const late of [false, true]) {
    const snap = snapshotOfSearch(line(SEARCH.id, { effort: "medium" }), late);
    assertSearchRow(snap, SEARCH.durationMs!, "medium");
    assert.equal(rowOf(snap, HAIKU), undefined, "left a row on Fireworks");
    assert.equal(rowOf(snap, MAIN)?.effort, "high");
  }
});

test("a record whose effort is empty or not a string applies at its request's", () => {
  for (const effort of ["", "  ", 2, null, ["medium"]]) {
    for (const late of [false, true]) {
      const snap = snapshotOfSearch(line(SEARCH.id, { effort }), late);
      assertSearchRow(snap, SEARCH.durationMs!);
      assert.equal(rowOf(snap, HAIKU), undefined, "left a row on Fireworks");
    }
  }
});

test("a late record takes out its request alone, Claude Code's figure with it", () => {
  // Claude Code's figure stands where the endpoint is unknown, so the row of
  // the search model is upstream, and it also holds the session's title.
  const title: Request = {
    id: "req_title_1",
    model: HAIKU,
    tokens: [900, 30, 0, 0],
    source: "generate_session_title",
    durationMs: 700,
    costUsd: 0.00105,
  };
  withRecord((file) => {
    withAggregator(UNRESOLVED, file, (agg) => {
      send(agg, title);
      send(agg, SEARCH);
      const before = rowOf(agg.snapshot(), HAIKU);
      assert.equal(before?.costBasis, "upstream");
      assertUsd(before!.costUsd, title.costUsd! + CLAUDE_CODE_GUESS);

      fs.writeFileSync(file, line(SEARCH.id));
      const after = agg.snapshot();
      const left = rowOf(after, HAIKU);
      assert.ok(left, "the title's row went too");
      assert.equal(left.requests, 1);
      assert.deepEqual(sumsOf(left), title.tokens);
      assert.equal(left.totalDurationMs, title.durationMs);
      assertUsd(left.costUsd, title.costUsd!);
      assert.equal(left.searchRequests, undefined);
      assertSearchRow(after, SEARCH.durationMs!);
    });
  });
});

test("late records take their requests one at a time out of a shared row", () => {
  // Two searches in one prompt share a row on Fireworks until their records
  // land, the first before the second.
  const second: Request = {
    ...SEARCH,
    id: "req_search_2",
    tokens: [9_000, 800, 0, 0],
    durationMs: 5_000,
  };
  withRecord((file) => {
    withAggregator(ON_FIREWORKS, file, (agg) => {
      send(agg, MAIN_FIRST);
      send(agg, SEARCH);
      send(agg, second);
      send(agg, MAIN_LAST);
      assert.equal(rowOf(agg.snapshot(), HAIKU)?.requests, 2);

      fs.writeFileSync(file, line(SEARCH.id));
      const snap = agg.snapshot();
      const left = rowOf(snap, HAIKU);
      assert.equal(left?.endpoint, FIREWORKS);
      assert.equal(left?.requests, 1);
      assert.deepEqual(left?.requestTokens, [second.tokens]);
      assert.equal(left?.totalDurationMs, second.durationMs);
      assert.deepEqual(
        left?.searchRequests?.map((r) => r.id),
        [second.id],
      );
      assertSearchRow(snap, SEARCH.durationMs!);
      assertUsd(rowOf(snap, MAIN)!.costUsd, 0);

      fs.appendFileSync(file, line(second.id, { costUsd: 0.008 }));
      const both = agg.snapshot();
      assert.equal(rowOf(both, HAIKU), undefined, "left a row on Fireworks");
      const searches = rowOf(both, HAIKU, true);
      assert.equal(searches?.requests, 2);
      assert.deepEqual(searches?.webSearch, {
        requestIds: [SEARCH.id, second.id],
        searches: 2,
      });
      assertUsd(searches!.costUsd, SEARCH_COST + 0.008);
      assert.equal(
        searches?.totalDurationMs,
        SEARCH.durationMs! + second.durationMs!,
      );
      assert.equal(searches?.outputTokens, SEARCH_TOKENS[1] + second.tokens[1]);
      assertUsd(
        both.dailyCost?.[utcDayKey(Date.now())] ?? 0,
        MAIN_COST + SEARCH_COST + 0.008,
      );
    });
  });
});

test("a record changes nothing but the request its id names", () => {
  withRecord((file) => {
    // Names the session and the main model, but no request of the session.
    fs.writeFileSync(file, line("req_elsewhere", { filedUnder: MAIN }));
    withAggregator(ON_FIREWORKS, file, (agg) => {
      send(agg, MAIN_FIRST);
      send(agg, SEARCH);
      send(agg, MAIN_LAST);
      const snap = agg.snapshot();
      assert.equal(snap.turns.length, 2);
      assert.equal(rowOf(snap, MAIN, true), undefined);
      assert.equal(rowOf(snap, HAIKU, true), undefined);
      assert.equal(rowOf(snap, MAIN)?.requests, 2);
      const unclaimed = rowOf(snap, HAIKU);
      assert.equal(unclaimed?.endpoint, FIREWORKS);
      assert.deepEqual(
        unclaimed?.searchRequests?.map((r) => r.id),
        [SEARCH.id],
      );
    });
  });
});

test("the same history comes out whether or not the record exists", () => {
  const t0 = Date.now() - 10_000;
  const snapshotWith = (record: string | undefined): Snapshot => {
    let snap: Snapshot | undefined;
    withRecord((file) => {
      if (record !== undefined) fs.writeFileSync(file, record);
      withAggregator(ON_FIREWORKS, file, (agg) => {
        send(agg, MAIN_FIRST, t0);
        send(agg, SEARCH, t0 + 1_000);
        send(agg, MAIN_LAST, t0 + 2_000);
        snap = agg.snapshot();
      });
    });
    return { ...snap!, updatedMs: 0 };
  };
  const absent = snapshotWith(undefined);
  assert.deepEqual(snapshotWith(""), absent);
  assert.deepEqual(snapshotWith(line(SEARCH.id, { v: 2 })), absent);
});

test("a leader reading the record again applies nothing twice", () => {
  withRecord((file) => {
    let first: Snapshot | undefined;
    // One search applied before its request arrived, one after.
    const late: Request = { ...SEARCH, id: "req_search_2", prompt: "p2" };
    fs.writeFileSync(file, line(SEARCH.id));
    withAggregator(ON_FIREWORKS, file, (agg) => {
      send(agg, MAIN_FIRST);
      send(agg, SEARCH);
      send(agg, MAIN_LAST);
      send(agg, { ...MAIN_FIRST, id: "req_main_3", prompt: "p2" });
      send(agg, late);
      agg.snapshot();
      fs.appendFileSync(file, line(late.id));
      first = JSON.parse(JSON.stringify(agg.snapshot()));
    });
    assert.equal(first!.turns.filter((t) => t.webSearch).length, 2);

    withAggregator(ON_FIREWORKS, file, (agg) => {
      agg.load(JSON.parse(JSON.stringify(first)));
      const again = agg.snapshot();
      assert.deepEqual(
        again.turns.map((t) => turnKey(t)),
        first!.turns.map((t) => turnKey(t)),
      );
      assert.deepEqual(again.turns, first!.turns);
      assert.deepEqual(again.dailyCost, first!.dailyCost);
    });
  });
});

test("the displayed row moves with a search that was displayed", () => {
  withRecord((file) => {
    withAggregator(ON_FIREWORKS, file, (agg) => {
      // The search outputs more than the main model did, so its row is the
      // one displayed once the prompt completes.
      send(agg, { ...MAIN_FIRST, tokens: [2, 100, 40_000, 0] });
      send(agg, SEARCH);
      send(agg, { ...MAIN_LAST, prompt: "p2" });
      assert.equal(agg.getLatest()?.model, HAIKU);
      assert.equal(agg.getLatest()?.endpoint, FIREWORKS);

      fs.writeFileSync(file, line(SEARCH.id));
      agg.snapshot();
      const latest = agg.getLatest();
      assert.equal(latest?.model, HAIKU);
      assert.equal(latest?.endpoint, ANTHROPIC);
      assert.ok(latest?.webSearch);
    });
  });
});
