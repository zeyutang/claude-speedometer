// The route Claude Code reports for a request, its `anthropic.provider` and
// `anthropic.custom_base_url`: how it settles where the request went against
// configuration and against what the request's project directory billed
// before.

import { after, test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  BillingContext,
  BillingSource,
  PriceTable,
  RequestRoute,
  TokenRates,
  costBasisFor,
  emptyPriceTable,
  parseProviders,
  priceTurn,
  reconcileRoute,
} from "../pricing";
import { Attrs, Snapshot, Turn, utcDayKey } from "../types";

// A session resolves to its project directory through its transcript, found
// under a home directory that is fixed when the aggregator's modules load, so
// they load only once it is a scratch one.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "speedometer-route-"));
process.env.HOME = HOME;
after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const { Aggregator } =
  require("../aggregator") as typeof import("../aggregator");
type Aggregator = InstanceType<typeof Aggregator>;

const ANTHROPIC = "https://api.anthropic.com";
const GATEWAY = "https://gateway.example/anthropic";
const OPUS = "claude-opus-5-5";
const GLM = "accounts/fireworks/models/glm-5p3";
const PROJECT = path.join(HOME, "project");
fs.mkdirSync(PROJECT);

/** As Claude Code reports a request to Anthropic's API on its own host. */
const ANTHROPIC_API: RequestRoute = {
  provider: "firstParty",
  customBaseUrl: false,
};
/** As Claude Code reports a request through any other base URL. */
const CUSTOM_BASE_URL: RequestRoute = {
  provider: "firstParty",
  customBaseUrl: true,
};

const RATE: TokenRates = { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1 };
const TOKENS = [10, 100, 0, 0] as const;
const AT_RATE = (TOKENS[0] * RATE.input + TOKENS[1] * RATE.output) / 1e6;
const REPORTED = 0.25;

interface Request {
  session: string;
  id: string;
  prompt?: string;
  model?: string;
  /** Absent for a Claude Code that reports no route. */
  route?: RequestRoute;
}

function send(agg: Aggregator, r: Request, spell = false): void {
  const attrs: Attrs = {
    "prompt.id": r.prompt ?? `${r.session}-p1`,
    "session.id": r.session,
    request_id: r.id,
    model: r.model ?? OPUS,
    input_tokens: TOKENS[0],
    output_tokens: TOKENS[1],
    cache_read_tokens: TOKENS[2],
    cache_creation_tokens: TOKENS[3],
    duration_ms: 1_000,
    cost_usd: REPORTED,
  };
  if (r.route?.provider !== undefined) {
    attrs["anthropic.provider"] = r.route.provider;
  }
  if (r.route?.customBaseUrl !== undefined) {
    attrs["anthropic.custom_base_url"] = spell
      ? String(r.route.customBaseUrl)
      : r.route.customBaseUrl;
  }
  agg.handleEvent("claude_code.api_request", attrs);
}

/** Give `session` a transcript recording that it runs from `dir`, filed the
 *  way Claude Code files one, so that its requests resolve to `dir`. */
function transcript(session: string, dir: string): void {
  const folder = path.join(
    HOME,
    ".claude",
    "projects",
    dir.replace(/[^a-zA-Z0-9]/g, "-"),
  );
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(
    path.join(folder, `${session}.jsonl`),
    JSON.stringify({ type: "user", cwd: dir }) + "\n",
  );
}

/** A billing source answering `inProject` for a session in the project and
 *  nothing readable for any other. */
function billing(
  inProject: BillingContext,
  prices: PriceTable = emptyPriceTable(),
): BillingSource {
  return {
    context: (workspace) =>
      workspace === PROJECT ? inProject : { overrideSeen: false },
    prices: () => prices,
  };
}

function withAggregator(
  source: BillingSource,
  body: (agg: Aggregator) => void,
): void {
  const agg = new Aggregator(source);
  try {
    body(agg);
  } finally {
    agg.dispose();
  }
}

function rowOf(snap: Snapshot, session: string): Turn {
  const row = snap.turns.find((t) => t.sessionId === session);
  assert.ok(row, `no row for ${session}`);
  return row;
}

function assertUsd(actual: number, expected: number): void {
  assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`);
}

/** The basis a context gives `model` once `route` is applied to it. */
function basis(
  model: string | undefined,
  route: RequestRoute,
  ctx: BillingContext,
): string {
  return costBasisFor(model, reconcileRoute(model, route, ctx));
}

test("a route Claude Code does not report leaves the context as it was", () => {
  const contexts: BillingContext[] = [
    { overrideSeen: false },
    { overrideSeen: true },
    { endpoint: ANTHROPIC, overrideSeen: true },
    { endpoint: GATEWAY, overrideSeen: true, reportedCostIsGuess: true },
  ];
  const partial: RequestRoute[] = [
    {},
    { provider: "firstParty" },
    { customBaseUrl: false },
  ];
  for (const ctx of contexts) {
    for (const route of partial) {
      assert.deepEqual(reconcileRoute(OPUS, route, ctx), ctx);
    }
  }
});

test("a custom base URL shuts the model-id fallback", () => {
  const nothingRead: BillingContext = { overrideSeen: false };
  assert.equal(costBasisFor(OPUS, nothingRead), "upstream");
  assert.deepEqual(reconcileRoute(OPUS, CUSTOM_BASE_URL, nothingRead), {
    overrideSeen: true,
  });
  assert.equal(basis(OPUS, CUSTOM_BASE_URL, nothingRead), "local");
  // A cloud platform's API reached through a base URL of its own, too.
  const vertex = { provider: "vertex", customBaseUrl: true };
  assert.equal(basis(OPUS, vertex, nothingRead), "local");
  // A gateway's configured endpoint stands, the report agreeing with it.
  const gateway: BillingContext = { endpoint: GATEWAY, overrideSeen: true };
  assert.deepEqual(reconcileRoute(OPUS, CUSTOM_BASE_URL, gateway), gateway);
});

test("a custom base URL refutes a configured claim of Anthropic's API", () => {
  for (const endpoint of [ANTHROPIC, "https://api.anthropic.com/v1"]) {
    const claim: BillingContext = { endpoint, overrideSeen: true };
    assert.equal(costBasisFor(OPUS, claim), "upstream");
    assert.deepEqual(reconcileRoute(OPUS, CUSTOM_BASE_URL, claim), {
      endpoint: undefined,
      overrideSeen: true,
    });
    assert.equal(basis(OPUS, CUSTOM_BASE_URL, claim), "local");
  }
});

test("Anthropic's API on its own host settles a first-party model's endpoint", () => {
  // Nothing readable, a directory's history, a settings file naming a
  // gateway, and a gateway's claim on the directory, each of which leaves
  // the request local without the report.
  const contexts: BillingContext[] = [
    { overrideSeen: false },
    { overrideSeen: true },
    { endpoint: GATEWAY, overrideSeen: true },
    { endpoint: GATEWAY, overrideSeen: true, reportedCostIsGuess: true },
  ];
  for (const ctx of contexts) {
    const settled = reconcileRoute(OPUS, ANTHROPIC_API, ctx);
    assert.equal(settled.endpoint, ANTHROPIC);
    assert.equal(settled.reportedCostIsGuess, undefined);
    assert.equal(costBasisFor(OPUS, settled), "upstream");
  }
  // A configured endpoint on Anthropic's API already agrees.
  const agreed: BillingContext = {
    endpoint: "https://api.anthropic.com/v1",
    overrideSeen: true,
  };
  assert.deepEqual(reconcileRoute(OPUS, ANTHROPIC_API, agreed), agreed);
});

test("a claim naming no endpoint keeps its word that the figure is a guess", () => {
  for (const ctx of [
    { overrideSeen: true, reportedCostIsGuess: true },
    { endpoint: ANTHROPIC, overrideSeen: true, reportedCostIsGuess: true },
  ]) {
    assert.deepEqual(reconcileRoute(OPUS, ANTHROPIC_API, ctx), ctx);
    assert.equal(basis(OPUS, ANTHROPIC_API, ctx), "local");
  }
});

test("nothing is vouched for off Anthropic's API or under a model it lacks", () => {
  const history: BillingContext = { overrideSeen: true };
  const vertex = { provider: "vertex", customBaseUrl: false };
  assert.deepEqual(reconcileRoute(OPUS, vertex, history), history);
  const gateway: BillingContext = { endpoint: GATEWAY, overrideSeen: true };
  assert.deepEqual(reconcileRoute(GLM, ANTHROPIC_API, gateway), gateway);
  assert.equal(basis(GLM, ANTHROPIC_API, gateway), "local");
  const nothingRead: BillingContext = { overrideSeen: false };
  assert.deepEqual(
    reconcileRoute(undefined, ANTHROPIC_API, nothingRead),
    nothingRead,
  );
});

test("a base URL set on the Claude Code process alone no longer reads as Anthropic", () => {
  // Nothing this extension can read names the gateway, which serves a
  // first-party spelling.
  withAggregator(billing({ overrideSeen: false }), (agg) => {
    send(agg, { session: "s-injected", id: "r1", route: CUSTOM_BASE_URL });
    send(agg, { session: "s-spelled", id: "r2", route: CUSTOM_BASE_URL }, true);
    send(agg, { session: "s-unreported", id: "r3" });
    const snap = agg.snapshot();
    for (const session of ["s-injected", "s-spelled"]) {
      const row = rowOf(snap, session);
      assert.equal(row.costBasis, "local");
      assert.equal(row.endpoint, undefined);
      assert.equal(row.costUsd, 0);
      assert.equal(priceTurn(row, emptyPriceTable()).state, "unpriced");
    }
    // Where Claude Code reports no route, its figure stands as before.
    const unreported = rowOf(snap, "s-unreported");
    assert.equal(unreported.costBasis, "upstream");
    assertUsd(unreported.costUsd, REPORTED);
    const today = utcDayKey(Date.now());
    assertUsd(snap.dailyCost?.[today] ?? 0, REPORTED);
    assert.deepEqual(snap.unpricedDays, [today]);
  });

  // A rate declared with no endpoint prices it.
  const prices = parseProviders({ gw: { models: { [OPUS]: RATE } } });
  withAggregator(billing({ overrideSeen: false }, prices), (agg) => {
    send(agg, { session: "s-rated", id: "r1", route: CUSTOM_BASE_URL });
    const row = rowOf(agg.snapshot(), "s-rated");
    const cost = priceTurn(row, prices);
    assert.ok(cost.state === "recomputed", cost.state);
    assertUsd(cost.usd, AT_RATE);
  });
});

test("a first-party session in a project that billed a gateway keeps Claude Code's figure", () => {
  for (const session of [
    "s-history-gateway",
    "s-history-unreported",
    "s-history-anthropic",
  ]) {
    transcript(session, PROJECT);
  }
  withAggregator(billing({ overrideSeen: false }), (agg) => {
    send(agg, {
      session: "s-history-gateway",
      id: "r1",
      route: CUSTOM_BASE_URL,
    });
    const flagged = agg.snapshot();
    assert.equal(rowOf(flagged, "s-history-gateway").workspace, PROJECT);
    assert.ok(flagged.gatewayWorkspaces?.[PROJECT]);

    // A Claude Code that reports no route is still kept from Anthropic's rate
    // there, which is the directory's history at work.
    send(agg, { session: "s-history-unreported", id: "r2" });
    assert.equal(
      rowOf(agg.snapshot(), "s-history-unreported").costBasis,
      "local",
    );

    send(agg, {
      session: "s-history-anthropic",
      id: "r3",
      route: ANTHROPIC_API,
    });
    const snap = agg.snapshot();
    const row = rowOf(snap, "s-history-anthropic");
    assert.equal(row.costBasis, "upstream");
    assert.equal(row.endpoint, ANTHROPIC);
    assertUsd(row.costUsd, REPORTED);
    // Anthropic's URL, reported, retires the directory's entry.
    assert.equal(snap.gatewayWorkspaces?.[PROJECT], undefined);
    assertUsd(snap.dailyCost?.[utcDayKey(Date.now())] ?? 0, REPORTED);
  });
});

test("a project moved back to Anthropic stays so under the next leader", () => {
  const sessions = ["s-moved-gateway", "s-moved-anthropic", "s-moved-after"];
  for (const session of sessions) transcript(session, PROJECT);
  let context: BillingContext = { endpoint: GATEWAY, overrideSeen: true };
  const source: BillingSource = {
    context: () => context,
    prices: emptyPriceTable,
  };
  let snap: Snapshot | undefined;
  withAggregator(source, (agg) => {
    send(agg, { session: sessions[0], id: "r1" });
    assert.ok(agg.snapshot().gatewayWorkspaces?.[PROJECT]);
    context = { endpoint: ANTHROPIC, overrideSeen: true };
    send(agg, { session: sessions[1], id: "r2" });
    snap = JSON.parse(JSON.stringify(agg.snapshot())) as Snapshot;
    assert.equal(snap.gatewayWorkspaces?.[PROJECT], undefined);
  });

  // Its turn on the gateway is still among those retained, and says nothing of
  // a session since, for which no route is reported and no setting is left.
  context = { overrideSeen: false };
  withAggregator(source, (agg) => {
    agg.load(snap!);
    assert.equal(agg.snapshot().gatewayWorkspaces?.[PROJECT], undefined);
    send(agg, { session: sessions[2], id: "r3" });
    assert.equal(rowOf(agg.snapshot(), sessions[2]).costBasis, "upstream");
  });

  // A history from a build that kept no such memory has only its turns to go by.
  withAggregator(source, (agg) => {
    const { gatewayWorkspaces: _, ...before } = snap!;
    agg.load(before);
    assert.ok(agg.snapshot().gatewayWorkspaces?.[PROJECT]);
  });
});

test("a gateway claiming the directory does not take a session sent to Anthropic", () => {
  const claim: BillingContext = {
    endpoint: GATEWAY,
    overrideSeen: true,
    reportedCostIsGuess: true,
  };
  const prices = parseProviders({
    gw: { endpoint: GATEWAY, models: { [GLM]: RATE } },
  });
  for (const session of ["s-glm", "s-opus", "s-opus-unreported"]) {
    transcript(session, PROJECT);
  }
  withAggregator(billing(claim, prices), (agg) => {
    send(agg, {
      session: "s-glm",
      id: "r1",
      model: GLM,
      route: CUSTOM_BASE_URL,
    });
    send(agg, { session: "s-opus", id: "r2", route: ANTHROPIC_API });
    send(agg, { session: "s-opus-unreported", id: "r3" });
    const snap = agg.snapshot();

    const glm = rowOf(snap, "s-glm");
    assert.equal(glm.endpoint, GATEWAY);
    assert.equal(glm.costBasis, "local");
    const glmCost = priceTurn(glm, prices);
    assert.ok(glmCost.state === "recomputed", glmCost.state);
    assertUsd(glmCost.usd, AT_RATE);

    const opus = rowOf(snap, "s-opus");
    assert.equal(opus.endpoint, ANTHROPIC);
    assert.equal(opus.costBasis, "upstream");
    assertUsd(opus.costUsd, REPORTED);

    // Without the report, the claim stands as before.
    const unreported = rowOf(snap, "s-opus-unreported");
    assert.equal(unreported.endpoint, GATEWAY);
    assert.equal(priceTurn(unreported, prices).state, "unpriced");
  });
});

test("project settings found after a row opens do not move a request sent to Anthropic", () => {
  // The project's settings name a gateway, which a session's own settings
  // can override, and they are read only once the transcript reveals the
  // project.
  const settings: BillingContext = { endpoint: GATEWAY, overrideSeen: true };
  withAggregator(billing(settings), (agg) => {
    for (const [session, route] of [
      ["s-late", ANTHROPIC_API],
      ["s-late-unreported", undefined],
    ] as const) {
      send(agg, { session, id: `${session}-r1`, route });
      transcript(session, PROJECT);
      send(agg, { session, id: `${session}-r2`, route });
    }
    const snap = agg.snapshot();

    const reported = rowOf(snap, "s-late");
    assert.equal(reported.workspace, PROJECT);
    assert.equal(reported.endpoint, ANTHROPIC);
    assert.equal(reported.costBasis, "upstream");
    assert.equal(reported.requests, 2);
    assertUsd(reported.costUsd, 2 * REPORTED);

    // Without the report, the settings move the row to the gateway.
    const unreported = rowOf(snap, "s-late-unreported");
    assert.equal(unreported.workspace, PROJECT);
    assert.equal(unreported.endpoint, GATEWAY);
    assert.equal(unreported.costBasis, "local");
    assert.equal(unreported.costUsd, 0);
  });
});
