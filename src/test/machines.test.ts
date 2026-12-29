// Counting other machines: their totals and rows beside this machine's, usage
// that is in two files, folders that come and go, and what is kept out of this
// machine's own state.

import { after, afterEach, beforeEach, mock, test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fmtCostWindow } from "../format";
import { installVscodeStub, memento } from "../mockups/vscodeStub";
import { BillingSource, parseProviders } from "../pricing";
import { CostWindows, Snapshot, Turn, selectRecent } from "../types";

// Every machine's files are under a home directory fixed when these modules
// load, so they load only once it is a scratch one.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "speedometer-machines-"));
process.env.HOME = HOME;
delete process.env.CLAUDE_CONFIG_DIR;
after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const drawn = installVscodeStub();
const { Aggregator } =
  require("../aggregator") as typeof import("../aggregator");
type Aggregator = InstanceType<typeof Aggregator>;
const { LeaderManager } = require("../leader") as typeof import("../leader");
const { StatsPanel } = require("../panel") as typeof import("../panel");
const { SpeedStore } = require("../store") as typeof import("../store");
type SpeedStore = InstanceType<typeof SpeedStore>;

const DIR = path.join(HOME, ".claude-speedometer");
const MACHINES = path.join(DIR, "machines");
const DAY_MS = 24 * 60 * 60 * 1000;
// A Tuesday, 5:30 PM in Los Angeles and already Wednesday in UTC.
const NOW = "2026-12-23T01:30:00Z";

const realNow = Date.now;
const tz = process.env.TZ;
let nowMs = 0;
const open: { dispose(): void }[] = [];
const opened = <T extends { dispose(): void }>(part: T): T => {
  open.push(part);
  return part;
};
beforeEach(() => {
  nowMs = Date.parse(NOW);
  Date.now = () => nowMs;
  process.env.TZ = "America/Los_Angeles";
  fs.mkdirSync(DIR, { recursive: true });
});
afterEach(() => {
  for (const part of open.splice(0)) part.dispose();
  mock.timers.reset();
  Date.now = realNow;
  if (tz === undefined) delete process.env.TZ;
  else process.env.TZ = tz;
  fs.rmSync(DIR, { recursive: true, force: true });
});

const PROVIDER = "https://llm.example/anthropic";
/** Sessions on a provider, with a rate per million tokens for "rated" alone. */
const ON_PROVIDER: BillingSource = {
  context: () => ({ endpoint: PROVIDER, overrideSeen: true }),
  prices: () =>
    parseProviders({
      p: {
        endpoint: PROVIDER,
        models: { rated: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } },
      },
    }),
};

let requests = 0;

/** A machine at work, on its own or going on from another's file. */
class Machine {
  private readonly agg: Aggregator;
  constructor(from?: Snapshot, billing?: BillingSource) {
    this.agg = opened(new Aggregator(billing));
    if (from) this.agg.load(structuredClone(from));
  }
  /** A request of `prompt` ending at `iso`, which Claude Code costs at `usd`. */
  send(prompt: string, iso: string, usd: number, model = "claude-opus-5-6") {
    this.agg.handleEvent(
      "claude_code.api_request",
      {
        "prompt.id": prompt,
        "session.id": prompt,
        request_id: `req_${++requests}`,
        model,
        output_tokens: 1_000_000,
        duration_ms: 1_000,
        cost_usd: usd,
      },
      Date.parse(iso),
    );
    return this;
  }
  file(): Snapshot {
    return structuredClone(this.agg.snapshot());
  }
}

/** Put a state file in place: this machine's, or that of the copy `name`. */
function write(snap: Snapshot | string, name?: string): void {
  const dir = name === undefined ? DIR : path.join(MACHINES, name);
  fs.mkdirSync(dir, { recursive: true });
  const text = typeof snap === "string" ? snap : JSON.stringify(snap);
  fs.writeFileSync(path.join(dir, "state.json"), text);
}

const shown = (w: CostWindows): string[] =>
  [w.today, w.week, w.month, w.lastMonth].map(fmtCostWindow);
/** The totals as shown, by local days and by UTC ones. */
function totals(store = new SpeedStore()): { local: string[]; utc: string[] } {
  return {
    local: shown(store.getCostWindows(nowMs, "local")),
    utc: shown(store.getCostWindows(nowMs, "utc")),
  };
}
const interactions = (store: SpeedStore) => selectRecent(store.getTurns(0), 10);
const listed = (store: SpeedStore): string[] =>
  interactions(store).map((t) =>
    t.machine ? `${t.promptId} on ${t.machine}` : t.promptId,
  );

test("totals add up every machine, and carry a mark that any one's part does", () => {
  write(
    new Machine()
      .send("nov 30, 9 PM", "2026-12-01T05:00:00Z", 2)
      .send("tue, 4 PM", "2026-12-23T00:10:00Z", 1)
      .file(),
  );
  const alone = totals();
  assert.deepEqual(alone.local, ["$1.00", "$1.00", "$1.00", "$2.00"]);
  assert.deepEqual(alone.utc, ["$1.00", "$1.00", "$3.00", "$0.00"]);

  write(new Machine().send("tue, 2 AM", "2026-12-22T10:00:00Z", 4).file(), "a");
  const two = totals();
  assert.deepEqual(two.local, ["$5.00", "$5.00", "$5.00", "$2.00"]);
  assert.deepEqual(two.utc, ["$1.00", "$5.00", "$7.00", "$0.00"]);

  // An interaction with no rate on Monday, and a day known by its total alone,
  // which starts December for one column and is cut by its start in the other.
  const unrated = new Machine(undefined, ON_PROVIDER);
  write(unrated.send("mon", "2026-12-21T20:00:00Z", 9, "unrated").file(), "b");
  write(
    { version: 7, updatedMs: 0, turns: [], dailyCost: { "2026-12-01": 8 } },
    "c",
  );
  const all = totals();
  assert.deepEqual(all.local, [
    "$5.00",
    "\u2265 $5.00",
    "\u2248 $13.00",
    "\u2248 $2.00",
  ]);
  assert.deepEqual(all.utc, [
    "$1.00",
    "\u2265 $5.00",
    "\u2265 $15.00",
    "$0.00",
  ]);
});

test("a copy of this machine's own folder adds nothing, however far behind it is", () => {
  const own = new Machine()
    .send("a", "2026-12-22T10:01:00Z", 1)
    .send("b", "2026-12-22T18:02:00Z", 2);
  write(own.file());
  write(own.file(), "copy");
  assert.deepEqual(totals().utc, ["$0.00", "$3.00", "$3.00", "$0.00"]);
  // Another interaction of the quarter hour the copy was taken in, and one more
  // request of the last one it has.
  own.send("c", "2026-12-22T18:09:00Z", 4);
  own.send("b", "2026-12-22T18:20:00Z", 8);
  write(own.file());
  const store = new SpeedStore();
  assert.deepEqual(totals(store).utc, ["$0.00", "$15.00", "$15.00", "$0.00"]);
  assert.deepEqual(listed(store), ["b", "c", "a"]);
});

test("a machine set up from another's backup shares only what came before", () => {
  const old = new Machine()
    .send("a", "2026-12-21T10:00:00Z", 1)
    .send("b", "2026-12-22T18:02:00Z", 2);
  const own = new Machine(old.file());
  // Both go on, the old one with the interaction it was in at the time too.
  old.send("b", "2026-12-22T18:05:00Z", 4);
  old.send("c", "2026-12-22T18:07:00Z", 8);
  own.send("d", "2026-12-22T18:10:00Z", 16);
  write(own.file());
  write(old.file(), "old");
  const store = new SpeedStore();
  assert.deepEqual(totals(store).utc, ["$0.00", "$31.00", "$31.00", "$0.00"]);
  assert.deepEqual(totals(store).local, [
    "$30.00",
    "$31.00",
    "$31.00",
    "$0.00",
  ]);
  // The one in both is listed as it ended last, which is on the old one.
  assert.deepEqual(listed(store), ["d", "c on old", "b on old", "a"]);
  assert.equal(interactions(store)[2].requests, 2);
});

test("usage no longer listed counts once by its quarter hour, or by its day", () => {
  const { turns: _, ...ledger } = new Machine()
    .send("a", "2026-12-01T05:00:00Z", 1)
    .send("b", "2026-12-01T20:00:00Z", 2)
    .file();
  const own: Snapshot = { ...ledger, turns: [] };
  write(own);
  // The other one has since had $4 more, in a quarter hour of its own.
  const more = structuredClone(own);
  more.dailyCost!["2026-12-01"] = 7;
  more.daySplits!["2026-12-01"].usd["21:00"] = 4;
  write(more, "more");
  assert.deepEqual(totals().local, ["$0.00", "$0.00", "$6.00", "$1.00"]);

  // Without a split in one of them, the same day is one with the same total,
  // and this machine's still says which hours it fell in.
  const { daySplits: _s, ...unsplit } = own;
  write(unsplit as Snapshot, "more");
  assert.deepEqual(totals().local, ["$0.00", "$0.00", "$2.00", "$1.00"]);
  unsplit.dailyCost = { "2026-12-01": 7 };
  write(unsplit as Snapshot, "more");
  assert.deepEqual(totals().utc, ["$0.00", "$0.00", "$10.00", "$0.00"]);

  // An interaction with no rate adds nothing to a day but its mark.
  unsplit.dailyCost = { "2026-12-01": 3 };
  unsplit.unpricedDays = ["2026-12-01"];
  write(unsplit as Snapshot, "more");
  assert.equal(totals().utc[2], "\u2265 $3.00");
});

test("the list has every machine's interactions, those of others by the months kept", () => {
  const own = new Machine()
    .send("mine, old", "2026-11-02T12:00:00Z", 1)
    .send("mine", "2026-12-22T12:00:00Z", 1);
  const other = new Machine()
    .send("theirs, october", "2026-10-31T12:00:00Z", 1)
    .send("theirs, old", "2026-11-01T12:00:00Z", 1)
    .send("theirs", "2026-12-22T13:00:00Z", 1);
  write({ ...own.file(), retention: { days: 31 } });
  write(other.file(), "old-laptop");
  // Last month is kept however old it is, on this machine and on others alike.
  const recent = ["theirs on old-laptop", "mine", "mine, old"];
  const kept = [...recent, "theirs, old on old-laptop"];
  assert.deepEqual(listed(new SpeedStore()), kept);
  nowMs = Date.parse("2027-01-15T12:00:00Z");
  assert.deepEqual(listed(new SpeedStore()), recent);
  write({ ...own.file(), retention: { days: 100 } });
  const all = [...kept, "theirs, october on old-laptop"];
  assert.deepEqual(listed(new SpeedStore()), all);
  // The latest is this machine's own, though another's came later.
  write({ ...own.file(), displayId: "mine" });
  assert.equal(new SpeedStore().getLatest()?.promptId, "mine");
});

test("folders are counted as they appear, change and go", () => {
  mock.timers.enable({ apis: ["setInterval"] });
  const store = opened(new SpeedStore());
  let updates = 0;
  store.on("update", () => updates++);
  store.startWatching();
  /** What today comes to at the next look, and whether it was announced. */
  const next = (): string => {
    updates = 0;
    mock.timers.tick(2_000);
    return `${totals(store).local[0]}, ${updates} update(s)`;
  };
  assert.equal(next(), "$0.00, 0 update(s)");

  const other = new Machine().send("a", "2026-12-22T12:00:00Z", 1);
  write(other.file(), "old-laptop");
  assert.equal(next(), "$1.00, 1 update(s)");
  assert.equal(next(), "$1.00, 0 update(s)");
  write(other.send("b", "2026-12-22T13:00:00Z", 2).file(), "old-laptop");
  assert.equal(next(), "$3.00, 1 update(s)");

  // What cannot be read leaves a machine as it was last, whether half copied,
  // of another shape or not there, and is no machine where it never could be.
  for (const broken of ["{", '{"dailyCost":{"2026-12-22":100}}']) {
    write(broken, "old-laptop");
    write(broken, "never");
    assert.equal(next(), "$3.00, 0 update(s)");
  }
  fs.rmSync(path.join(MACHINES, "old-laptop", "state.json"));
  assert.equal(next(), "$3.00, 0 update(s)");
  write(other.file(), ".being-copied");
  fs.writeFileSync(path.join(MACHINES, "notes.txt"), "not a folder");
  assert.equal(next(), "$3.00, 0 update(s)");
  assert.deepEqual(
    store.getMachines().map((m) => m.name),
    ["old-laptop"],
  );

  fs.rmSync(path.join(MACHINES, "old-laptop"), { recursive: true });
  assert.equal(next(), "$0.00, 1 update(s)");
  write(other.file(), "never");
  assert.equal(next(), "$3.00, 1 update(s)");
  fs.rmSync(MACHINES, { recursive: true });
  assert.equal(next(), "$0.00, 1 update(s)");
});

test("a folder that is a link is counted like any other", () => {
  const elsewhere = path.join(DIR, "synced");
  fs.mkdirSync(elsewhere);
  fs.mkdirSync(MACHINES);
  fs.symlinkSync(elsewhere, path.join(MACHINES, "old-laptop"));
  const snap = new Machine().send("a", NOW, 1).file();
  fs.writeFileSync(path.join(elsewhere, "state.json"), JSON.stringify(snap));
  assert.equal(totals().local[0], "$1.00");
});

test("no leader takes another machine's usage into this machine's state", async () => {
  write(new Machine().send("mine", "2026-12-22T12:00:00Z", 1).file());
  write(new Machine().send("a", "2026-12-22T13:00:00Z", 2).file(), "a");
  write(new Machine().send("b", "2026-12-21T13:00:00Z", 4).file(), "b");
  const tree = (): string[] =>
    fs.readdirSync(MACHINES, { recursive: true, encoding: "utf8" }).map((f) => {
      const { mtimeMs, size } = fs.statSync(path.join(MACHINES, f));
      return `${f} ${mtimeMs} ${size}`;
    });
  const before = tree();
  for (let leader = 0; leader < 3; leader++) {
    const store = new SpeedStore();
    const window = opened(new LeaderManager(store, 0));
    await window.start();
    assert.ok(window.isLeader());
    const text = fs.readFileSync(path.join(DIR, "state.json"), "utf8");
    const state = JSON.parse(text) as Snapshot;
    assert.deepEqual(
      state.turns.map((t: Turn) => t.promptId),
      ["mine"],
    );
    assert.deepEqual(state.dailyCost, { "2026-12-22": 1 });
    // While what is shown has them all.
    assert.equal(totals(store).local[1], "$7.00");
    window.dispose();
  }
  assert.deepEqual(tree(), before);
});

/** The stats tab's page, opened on the files as they are, with rates of its own
 *  for what other machines run. */
function page(): string {
  const rate = { input: 9, output: 9, cacheRead: 9, cacheWrite: 9 };
  const prices = parseProviders({
    p: { endpoint: PROVIDER, models: { rated: rate, unrated: rate } },
  });
  const billing = { prices: () => prices } as never;
  const uri = {} as never;
  const panel = opened(
    new StatsPanel(
      new SpeedStore(),
      billing,
      uri,
      memento(),
      () => {},
      () => {},
    ),
  );
  panel.toggle();
  const { html } = drawn.tabs[drawn.tabs.length - 1].webview;
  return html.slice(html.indexOf("<body>")).replace(/\u202f/g, " ");
}

test("the tab shows the other machines before this one has an interaction", () => {
  assert.match(page(), /No interactions captured yet/);
  assert.doesNotMatch(page(), /<h3>Cost<\/h3>|Includes/);

  write(
    new Machine().send("a", "2026-12-22T20:00:00Z", 2).file(),
    "old-laptop",
  );
  const html = page();
  assert.match(html, /No interactions captured on this machine yet/);
  assert.match(
    html,
    /This machine: \$0\.00\nold-laptop: \$2\.00">\$2\.00<\/td>/,
  );
  assert.equal(html.match(/<tr data-key="a%00/g)?.length, 1);
});

test("the tab says whose usage is counted, how far it goes, and each one's part", () => {
  const mine = new Machine().send("mine", "2026-12-22T20:00:00Z", 1).file();
  write({ ...mine, displayId: "mine" });
  assert.doesNotMatch(page(), /Includes|This machine|On /);

  const other = new Machine(undefined, ON_PROVIDER)
    .send("a", "2026-12-22T18:00:00Z", 0, "rated")
    .send("b", "2026-12-22T18:10:00Z", 0, "unrated")
    .file();
  other.updatedMs = Date.parse("2026-12-22T18:31:40Z");
  for (const t of other.turns) t.workspace = "/Users/you/src/web-app";
  write(other, "old-laptop");
  const html = page();
  assert.match(
    html,
    /<p class="muted machines">Includes old-laptop, up to 10:31 AM<\/p>/,
  );
  assert.match(
    html,
    /This machine: \$1\.00\nold-laptop: \u2265 \$1\.00\nLower bound/,
  );
  assert.match(html, /data-tip="\/Users\/you\/src\/web-app\nOn old-laptop\n/);
  assert.match(html, /<td class="session" data-tip="a\nOn old-laptop"/);
  // Costed as counted there, whatever rates this machine has.
  assert.match(
    html,
    /Priced on old-laptop, at the rate that last applied there/,
  );
  assert.match(html, /old-laptop has no rate for unrated at llm\.example/);

  // A name is only a folder's, and can hold anything.
  other.updatedMs = Date.parse("2025-03-01T20:00:00Z");
  write({ ...other, turns: [] }, '<img src=x onerror="alert(1)">');
  const both = page();
  assert.doesNotMatch(both, /<img/);
  assert.match(
    both,
    /Includes &lt;img src=x onerror=&quot;alert\(1\)&quot;&gt; \(up to Mar 1, 2025\) and old-laptop \(up to 10:31 AM\)/,
  );
});
