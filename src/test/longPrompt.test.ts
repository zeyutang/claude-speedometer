// The long-prompt tier: how a rate's `longPrompt` is read, wherever rates come
// from, and how a request and a turn are priced against one.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Aggregator } from "../aggregator";
import { readRecordsIn } from "../byokRecords";
import {
  BillingSource,
  CostInputs,
  LongPromptTier,
  ModelRate,
  RequestTokens,
  TokenCounts,
  TokenRates,
  computeCost,
  emptyPriceTable,
  lookupRate,
  parseProviders,
  priceTurn,
  requestCost,
} from "../pricing";

const ENDPOINT = "https://gateway.example/v1";

// Twice the input and cache rates, and 1.5 times output, past 272,000 tokens.
const ORDINARY: TokenRates = {
  input: 2,
  output: 10,
  cacheRead: 0.1,
  cacheWrite: 2.5,
};
const LONG: LongPromptTier = {
  abovePromptTokens: 272_000,
  input: 4,
  output: 15,
  cacheRead: 0.2,
  cacheWrite: 5,
};
const RATE: ModelRate = { ...ORDINARY, longPrompt: LONG };

/** Every token of `t` at the rates `r`, worked out apart from the module under
 *  test. */
function at(t: TokenCounts, r: TokenRates): number {
  return (
    (t.inputTokens * r.input +
      t.outputTokens * r.output +
      t.cacheReadTokens * r.cacheRead +
      t.cacheCreationTokens * r.cacheWrite) /
    1e6
  );
}

function counts([input, output, read, write]: RequestTokens): TokenCounts {
  return {
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: read,
    cacheCreationTokens: write,
  };
}

function assertUsd(actual: number, expected: number): void {
  assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`);
}

/** A locally priced turn that recorded `recorded`, or nothing when it is
 *  empty, its sums and request count taken from them unless `rest` says
 *  otherwise. */
function turn(
  recorded: RequestTokens[],
  rest: Partial<CostInputs> = {},
): CostInputs {
  const sum = (i: number) => recorded.reduce((total, r) => total + r[i], 0);
  return {
    model: "gpt-x",
    endpoint: ENDPOINT,
    costBasis: "local",
    costUsd: 0,
    requests: recorded.length,
    requestTokens: recorded.length > 0 ? recorded : undefined,
    ...counts([sum(0), sum(1), sum(2), sum(3)]),
    ...rest,
  };
}

/** The rate filed for `model` once `models` is read as one provider's. */
function parsed(
  models: Record<string, unknown>,
  model = "gpt-x",
): ModelRate | undefined {
  const table = parseProviders({ gw: { endpoint: ENDPOINT, models } });
  return lookupRate(table, ENDPOINT, model);
}

test("a rate without longPrompt reads as its four rates alone", () => {
  assert.deepEqual(parsed({ "gpt-x": ORDINARY }), ORDINARY);
});

test("a well-formed longPrompt is kept with its rate", () => {
  assert.deepEqual(parsed({ "gpt-x": RATE }), RATE);
});

test("a malformed longPrompt drops its model's rate and no other", () => {
  const { cacheWrite: _, ...missingOne } = LONG;
  const malformed: unknown[] = [
    missingOne,
    { ...LONG, abovePromptTokens: 0 },
    { ...LONG, abovePromptTokens: 272_000.5 },
    { ...LONG, abovePromptTokens: "272000" },
    { ...LONG, output: -1 },
    null,
  ];
  for (const longPrompt of malformed) {
    const models = { "gpt-x": { ...ORDINARY, longPrompt }, "gpt-y": RATE };
    assert.equal(parsed(models), undefined, JSON.stringify(longPrompt));
    assert.deepEqual(parsed(models, "gpt-y"), RATE);
  }
});

test("a BYOK record's rate keeps its longPrompt, under every id", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "speedometer-test-"));
  try {
    const record = {
      apiVersion: 1,
      projectDirs: ["/Users/you/src/project"],
      endpoint: ENDPOINT,
      models: [{ requestedId: "gpt-x", reportedAs: ["gpt-x-0"], rate: RATE }],
    };
    fs.writeFileSync(path.join(dir, "gateway.json"), JSON.stringify(record));
    const [read] = readRecordsIn(dir, Infinity);
    assert.deepEqual(lookupRate(read.prices, ENDPOINT, "gpt-x"), RATE);
    assert.deepEqual(lookupRate(read.prices, ENDPOINT, "gpt-x-0"), RATE);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a prompt of exactly abovePromptTokens is charged the ordinary rates", () => {
  const t = counts([2_000, 500, 270_000, 0]);
  assertUsd(requestCost(t, RATE), at(t, ORDINARY));
});

test("a prompt one token longer charges every token the tier's rates", () => {
  const t = counts([2_001, 500, 270_000, 0]);
  assertUsd(requestCost(t, RATE), at(t, LONG));
});

test("cached tokens can tip a prompt over the threshold", () => {
  // Ten uncached input tokens, the rest of the prompt read from the cache or
  // written to it.
  const t = counts([10, 500, 260_000, 12_000]);
  assertUsd(requestCost(t, RATE), at(t, LONG));
});

/** One "message" iteration of a request's usage, as the API spells it. */
function iteration(output: number) {
  return {
    type: "message",
    input_tokens: 2,
    output_tokens: output,
    cache_read_input_tokens: 200_000,
    cache_creation_input_tokens: 1_000,
  };
}

test("two iterations each under the threshold are charged the ordinary rates", () => {
  // 402,004 tokens of prompt in all, but 201,002 in each iteration.
  const usage = {
    ...counts([4, 900, 400_000, 2_000]),
    iterations: [iteration(400), iteration(500)],
  };
  assertUsd(requestCost(usage, RATE), at(usage, ORDINARY));
});

test("iterations that do not add up to their request leave it whole", () => {
  const usage = {
    ...counts([4, 900, 400_000, 2_000]),
    iterations: [iteration(400)],
  };
  assertUsd(requestCost(usage, RATE), at(usage, LONG));
});

test("a turn's requests are judged one at a time, never on their sums", () => {
  const short: RequestTokens = [2, 300, 150_000, 1_000];
  const long: RequestTokens = [2, 400, 280_000, 1_000];
  assertUsd(
    computeCost(turn([short, long]), RATE),
    at(counts(short), ORDINARY) + at(counts(long), LONG),
  );
});

test("a rate without longPrompt prices a turn from its sums as before", () => {
  const t = turn([
    [2, 300, 150_000, 1_000],
    [2, 400, 280_000, 1_000],
  ]);
  assertUsd(computeCost(t, ORDINARY), at(t, ORDINARY));
});

test("a request taken before its row was priced locally is judged alone", () => {
  // The row's first request arrived while it read as first-party, so only
  // the two after it were recorded.
  const first: RequestTokens = [2, 400, 280_000, 1_000];
  const later: RequestTokens[] = [
    [2, 300, 150_000, 1_000],
    [2, 300, 151_000, 1_000],
  ];
  const t = turn(later, {
    ...counts([6, 1_000, 581_000, 3_000]),
    requests: 3,
  });
  assertUsd(
    computeCost(t, RATE),
    at(counts(first), LONG) + at(counts([4, 600, 301_000, 2_000]), ORDINARY),
  );
});

test("an earlier build's one-request row is judged exactly", () => {
  const t = turn([], { ...counts([2, 400, 280_000, 1_000]), requests: 1 });
  assertUsd(computeCost(t, RATE), at(t, LONG));
});

test("an earlier build's rows of several requests keep the ordinary rates", () => {
  // Summed, the prompts pass the threshold, which no one of them need do.
  const t = turn([], { ...counts([6, 1_200, 600_000, 3_000]), requests: 3 });
  assertUsd(computeCost(t, RATE), at(t, ORDINARY));
});

test("a locally priced row records each request and prices it alone", () => {
  const prices = parseProviders({
    gw: { endpoint: ENDPOINT, models: { "gpt-x": RATE } },
  });
  const billing: BillingSource = {
    context: () => ({ endpoint: ENDPOINT, overrideSeen: true }),
    prices: () => prices,
  };
  const agg = new Aggregator(billing);
  try {
    const sent: RequestTokens[] = [
      [2, 300, 150_000, 1_000],
      [2, 400, 280_000, 1_000],
    ];
    sent.forEach(([input, output, read, write], i) =>
      agg.handleEvent("claude_code.api_request", {
        "prompt.id": "p1",
        request_id: `r${i}`,
        model: "gpt-x",
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: read,
        cache_creation_tokens: write,
        cost_usd: 99,
      }),
    );
    const [row] = agg.snapshot().turns;
    assert.equal(row.costBasis, "local");
    assert.deepEqual(row.requestTokens, sent);
    const cost = priceTurn(row, prices);
    assert.ok(cost.state === "recomputed");
    assertUsd(
      cost.usd,
      at(counts(sent[0]), ORDINARY) + at(counts(sent[1]), LONG),
    );
  } finally {
    agg.dispose();
  }
});

test("a first-party row keeps no per-request counts", () => {
  const billing: BillingSource = {
    context: () => ({
      endpoint: "https://api.anthropic.com",
      overrideSeen: false,
    }),
    prices: emptyPriceTable,
  };
  const agg = new Aggregator(billing);
  try {
    agg.handleEvent("claude_code.api_request", {
      "prompt.id": "p1",
      request_id: "r0",
      model: "claude-haiku-5-5",
      input_tokens: 2,
      output_tokens: 300,
      cache_read_tokens: 150_000,
      cache_creation_tokens: 1_000,
      cost_usd: 0.2,
    });
    const [row] = agg.snapshot().turns;
    assert.equal(row.costBasis, "upstream");
    assert.equal(row.requestTokens, undefined);
  } finally {
    agg.dispose();
  }
});
