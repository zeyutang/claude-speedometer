// The stats tab's views of the history: the heat maps' shades and what they say of
// a day and of an hour, how far back history goes and by whose word, whose
// interactions the list has, what the page can ask for, and what an interaction
// read from its month's file shows.

import { after, afterEach, beforeEach, test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DrawnTab, installVscodeStub } from "../mockups/vscodeStub";
import { parseProviders } from "../pricing";
import { KeptHistory } from "../retention";
import { Snapshot, Turn, utcDayKey, utcMonthKey } from "../types";

// The shared state and the history are under a home directory fixed when these
// modules load, so they load only once it is a scratch one.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "speedometer-tab-"));
process.env.HOME = HOME;
delete process.env.CLAUDE_CONFIG_DIR;
after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const drawn = installVscodeStub();
const vscode = require("vscode") as {
  workspace: { workspaceFolders: unknown };
};
const { hourMap, yearMap } =
  require("../heatMap") as typeof import("../heatMap");
const { weeksByHour } = require("../activity") as typeof import("../activity");
const { StatsPanel } = require("../panel") as typeof import("../panel");
const { SpeedStore } = require("../store") as typeof import("../store");
type SpeedStore = InstanceType<typeof SpeedStore>;

const DIR = path.join(HOME, ".claude-speedometer");
const SETTINGS = path.join(HOME, ".claude", "settings.json");
const DAY_MS = 24 * 60 * 60 * 1000;
// A Tuesday afternoon in UTC, which the tests run in.
const NOW = Date.parse("2026-12-22T15:00:00Z");
const PROVIDER = "https://llm.example/anthropic";

const realNow = Date.now;
const tz = process.env.TZ;
let nowMs = NOW;
const open: { dispose(): void }[] = [];
beforeEach(() => {
  nowMs = NOW;
  Date.now = () => nowMs;
  process.env.TZ = "UTC";
  fs.mkdirSync(path.join(DIR, "history"), { recursive: true });
});
afterEach(() => {
  for (const part of open.splice(0)) part.dispose();
  Date.now = realNow;
  if (tz === undefined) delete process.env.TZ;
  else process.env.TZ = tz;
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.rmSync(path.dirname(SETTINGS), { recursive: true, force: true });
  setFolders();
});

/** Have the window open these folders. */
function setFolders(...folders: string[]): void {
  vscode.workspace.workspaceFolders = folders.map((fsPath) => ({
    uri: { scheme: "file", fsPath },
  }));
}

/** An interaction in `workspace`, ending `minutes` ago, that cost $1. */
function turn(
  id: string,
  workspace: string | undefined,
  minutes: number,
  more: Partial<Turn> = {},
): Turn {
  const ms = nowMs - minutes * 60_000;
  return {
    promptId: id,
    startMs: ms,
    lastMs: ms,
    requests: 1,
    inputTokens: 1_000_000,
    outputTokens: 1_000,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalDurationMs: 10_000,
    costUsd: 1,
    costBasis: "upstream",
    model: "claude-opus-5-6",
    workspace,
    ...more,
  };
}

function snapshot(turns: Turn[], more: Partial<Snapshot> = {}): Snapshot {
  const dailyCost: Record<string, number> = {};
  for (const t of turns) {
    const day = utcDayKey(t.lastMs);
    dailyCost[day] = (dailyCost[day] ?? 0) + (t.lastPricedUsd ?? t.costUsd);
  }
  const displayId = turns[0]?.promptId;
  return { version: 9, updatedMs: nowMs, displayId, turns, dailyCost, ...more };
}

/** A rate of $1 per million tokens of any kind, or another, for "rated". */
const rateOf = (usd: number) => ({
  p: {
    endpoint: PROVIDER,
    models: {
      rated: { input: usd, output: usd, cacheRead: usd, cacheWrite: usd },
    },
  },
});

/** Open the tab on a history, with a rate of `usd` in force. */
function openTab(turns: Turn[], more?: Partial<Snapshot>, usd = 1) {
  const store = new SpeedStore();
  store.write(snapshot(turns, more));
  const prices = parseProviders(rateOf(usd));
  const billing = { prices: () => prices } as never;
  const panel = new StatsPanel(store, billing, {} as never, () => {});
  open.push(panel);
  panel.toggle();
  return { store, tab: drawn.tabs[drawn.tabs.length - 1] };
}

/** The body the page shows. */
const body = (tab: DrawnTab): string =>
  tab.posted.length > 0
    ? tab.posted[tab.posted.length - 1].html
    : tab.webview.html.slice(tab.webview.html.indexOf("<body>"));
/** The workspaces in the table, with the listed one marked. */
const workspaces = (tab: DrawnTab): string[] =>
  [...body(tab).matchAll(/<tr [^>]*data-workspace="([^"]*)"([^>]*)>/g)].map(
    ([, name, rest]) => (rest.includes("listed") ? `* ${name}` : name),
  );
/** The interactions in the list, by prompt. */
const listed = (tab: DrawnTab): string[] =>
  [...body(tab).matchAll(/<tr data-key="([^"%]*)%00/g)].map(([, id]) => id);

test("the list has the workspace open in the window, until another is picked", () => {
  setFolders("/src/app");
  const turns = [
    turn("a1", "/src/app", 60),
    turn("a2", "/src/app/docs", 50),
    turn("b1", "/src/apple", 5),
    turn("c1", undefined, 1),
  ];
  const { store, tab } = openTab(turns);
  // The window's own first, those inside its folder among them, and the unknown
  // last, however late it was active.
  assert.deepEqual(workspaces(tab), [
    "* /src/app/docs",
    "/src/app",
    "/src/apple",
    "",
  ]);
  assert.equal(body(tab).match(/>this window</g)?.length, 2);
  assert.deepEqual(listed(tab), ["a2"]);

  tab.send({ type: "workspace", path: "/src/apple" });
  assert.deepEqual(listed(tab), ["b1"]);
  assert.match(body(tab), /Interactions in <span>apple<\/span>/);
  // It stays with that one as others go on.
  nowMs += 60_000;
  store.write(snapshot([turn("a3", "/src/app", 0), ...turns]));
  assert.deepEqual(workspaces(tab), [
    "/src/app",
    "/src/app/docs",
    "* /src/apple",
    "",
  ]);
  tab.send({ type: "workspace", path: "" });
  assert.deepEqual(listed(tab), ["c1"]);

  // Nothing else that a page could send changes that.
  for (const path of [undefined, 1, null, {}]) {
    tab.send({ type: "workspace", path });
  }
  tab.send(undefined);
  tab.send({ type: "other" });
  assert.deepEqual(listed(tab), ["c1"]);
  // One that has gone gives way to the window's own.
  store.write(snapshot(turns.slice(0, 3)));
  assert.deepEqual(listed(tab), ["a2"]);
});

test("a second click on a workspace lists the interactions of all", () => {
  setFolders("/src/a");
  const turns = [turn("a", "/src/a", 3), turn("b", "/src/x/b", 2)];
  const { store, tab } = openTab([...turns, turn("c", undefined, 1)]);
  const heads = (): string[] =>
    [...body(tab).matchAll(/<th(?: class="num")?>([^<]*)</g)].map(([, h]) => h);
  assert.deepEqual(workspaces(tab)[0], "* /src/a");
  assert.match(body(tab), /Click again for the interactions of all workspaces/);
  assert.equal(heads().filter((head) => head === "Workspace").length, 1);

  // The one it began with counts as clicked once.
  tab.send({ type: "workspace", path: "/src/a" });
  assert.deepEqual(workspaces(tab), ["/src/a", "/src/x/b", ""]);
  assert.deepEqual(listed(tab), ["c", "b", "a"]);
  assert.match(body(tab), /Interactions in <span>all workspaces<\/span>/);
  assert.doesNotMatch(body(tab), /Click again/);
  // Each says which workspace it ran in, in a column of its own.
  assert.equal(heads().filter((head) => head === "Workspace").length, 2);
  const names = [
    ...body(tab).matchAll(/<tr data-key="\w%00.*?<\/td>\s*<td[^>]*>([^<]*)</gs),
  ];
  assert.deepEqual(
    names.map(([, name]) => name),
    ["Unknown", "b", "a"],
  );

  // It stays with all as they go on, until one is clicked.
  nowMs += 60_000;
  store.write(snapshot([turn("a2", "/src/a", 0), ...turns]));
  assert.deepEqual(listed(tab), ["a2", "b", "a"]);
  tab.send({ type: "workspace", path: "/src/x/b" });
  assert.deepEqual(listed(tab), ["b"]);
  tab.send({ type: "workspace", path: "/src/x/b" });
  assert.deepEqual(listed(tab), ["a2", "b", "a"]);
  // A tab opened again begins with the window's own.
  assert.deepEqual(listed(openTab(turns).tab), ["a"]);
});

test("the list stays where it is in a window with none of the workspaces open", () => {
  const turns = [turn("a", "/src/a", 10), turn("b", "/src/b", 20)];
  const { store, tab } = openTab(turns);
  assert.deepEqual(workspaces(tab), ["* /src/a", "/src/b"]);
  nowMs += 60_000;
  store.write(snapshot([turn("b2", "/src/b", 0), ...turns]));
  assert.deepEqual(workspaces(tab), ["/src/b", "* /src/a"]);
  // Until the window's own has its first interaction.
  setFolders("/src/c");
  store.write(snapshot([turn("c", "/src/c", 0), ...turns]));
  assert.deepEqual(workspaces(tab), ["* /src/c", "/src/a", "/src/b"]);
});

test("only a path inside the window's folder is the window's own", () => {
  // Where no path, or one of another kind of machine's, would lead.
  setFolders(process.cwd());
  const { tab } = openTab([
    turn("a", undefined, 1),
    turn("b", "/src/b", 2),
    turn("c", "D:\\work\\game", 3),
  ]);
  assert.deepEqual(workspaces(tab), ["* /src/b", "D:\\work\\game", ""]);
  assert.match(body(tab), />Unknown<\/button>/);
  assert.doesNotMatch(body(tab), /this window/);
});

test("a folder opened through a link is the window's own by where it leads", () => {
  const real = fs.realpathSync(HOME);
  const [folder, link] = [path.join(real, "app"), path.join(real, "link")];
  fs.mkdirSync(folder);
  fs.symlinkSync(folder, link);
  setFolders(link);
  const { tab } = openTab([turn("a", "/src/a", 1), turn("b", folder, 2)]);
  assert.deepEqual(listed(tab), ["b"]);
});

test("a workspace says where its folder is, from the home directory if inside it", () => {
  // Run from inside the home directory, which a path left empty would lead to.
  const [cwd, home] = [process.cwd(), fs.realpathSync(HOME)];
  process.env.HOME = home;
  process.chdir(DIR);
  try {
    const paths = [
      path.join(home, "src", "app"),
      path.join(home, "tool"),
      `${home}-elsewhere/site`,
      "/top",
      "D:\\work\\game",
      undefined,
    ];
    const { tab } = openTab(paths.map((p, i) => turn(`t${i}`, p, i)));
    const shown = [
      ...body(tab).matchAll(
        /<button[^>]*>([^<]*)<\/button>.*?<span class="in">([^<]*)</g,
      ),
    ].map(([, name, where]) => [name, where]);
    assert.deepEqual(shown, [
      ["app", "~/src"],
      ["tool", "~"],
      ["site", `${home}-elsewhere`],
      ["top", ""],
      ["game", "D:\\work"],
      ["Unknown", ""],
    ]);
  } finally {
    process.chdir(cwd);
    process.env.HOME = HOME;
  }
});

test("older interactions are listed when asked for", () => {
  const turns = Array.from({ length: 450 }, (_, i) =>
    turn(`t${i}`, i < 430 ? "/src/a" : "/src/b", i),
  );
  const { tab } = openTab(turns);
  const count = (): [number, string | undefined] => [
    listed(tab).length,
    /Show older interactions \((\d+) more\)/.exec(body(tab))?.[1],
  ];
  assert.deepEqual(count(), [200, "230"]);
  tab.send({ type: "older" });
  assert.deepEqual(count(), [400, "30"]);
  tab.send({ type: "older" });
  assert.deepEqual(count(), [430, undefined]);
  // Any other list starts over, that of all workspaces included.
  tab.send({ type: "workspace", path: "/src/b" });
  assert.deepEqual(count(), [20, undefined]);
  tab.send({ type: "workspace", path: "/src/b" });
  assert.deepEqual(count(), [200, "250"]);
  tab.send({ type: "older" });
  assert.deepEqual(count(), [400, "50"]);
  tab.send({ type: "workspace", path: "/src/a" });
  assert.deepEqual(count(), [200, "230"]);
});

test("a redraw with nothing new sends the page nothing", () => {
  const { store, tab } = openTab([turn("a", "/src/a", 200)]);
  store.emit("update");
  assert.equal(tab.posted.length, 0);
  // Unless it has just loaded.
  tab.send({ type: "ready" });
  assert.equal(tab.posted.length, 1);
});

test("an interaction from its month's file keeps the cost it was filed at", () => {
  const local: Partial<Turn> = {
    endpoint: PROVIDER,
    costBasis: "local",
    costUsd: 0,
  };
  const rate = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 };
  const rated = { ...local, model: "rated", lastRate: rate, lastPricedUsd: 5 };
  const kept = turn("kept", "/src/a", 1, rated);
  const filed = [
    turn("filed", "/src/a", 2, { ...rated, requestTokens: [[1, 1, 1, 1]] }),
    turn("unrated", "/src/a", 3, { ...local, model: "rated" }),
  ];
  const month = `${utcMonthKey(nowMs)}.jsonl`;
  const lines = filed.map((t) => `${JSON.stringify(t)}\n`).join("");
  fs.writeFileSync(path.join(DIR, "history", month), lines);
  const { tab } = openTab([kept], { dailyCost: { "2026-12-22": 10 } }, 3);

  const rows = body(tab).split("<tr data-key=").slice(-3);
  const costs = rows.map((row) => /([^>]*)<\/td>\s*<\/tr>/.exec(row)?.[1]);
  assert.deepEqual(costs, ["$3.00", "$5.00", "unpriced"]);
  assert.match(rows[0], /Recomputed from the rate/);
  assert.match(rows[1], /Priced at the rate that last applied to rated at/);
  assert.match(rows[1], /too old for a rate set now to change its cost/);
  assert.match(rows[2], /No rate was configured for rated at llm\.example/);
  // Which is what the totals have it at.
  assert.match(body(tab), /\u2265 \$10\.00<\/td>\s*<\/tr>/);
  assert.doesNotMatch(body(tab), /Cost only/);
});

test("a session shows the start of its id, with the rest there for a wide table", () => {
  const id = "0f3380e5-7865-4da0-8dc9-f290bc17eae1";
  const { tab } = openTab([
    turn("a", "/src/a", 1, { sessionId: id }),
    turn("b", "/src/a", 2),
  ]);
  assert.match(
    body(tab),
    new RegExp(
      `<td class="session" data-tip="${id}"[^>]*>0f3380e5` +
        `<span class="rest">${id.slice(8)}</span></td>`,
    ),
  );
  assert.match(body(tab), /<td class="session">-<\/td>/);
});

test("a workspace's name is only text, whatever is in it", () => {
  const nasty = `/src/<img src=x onerror="alert(1)">&'`;
  const { tab } = openTab([turn("a", nasty, 1), turn("b", "/src/b", 2)]);
  assert.doesNotMatch(body(tab), /<img/);
  assert.match(
    body(tab),
    /Interactions in <span>&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;&amp;'<\/span>/,
  );
  tab.send({ type: "workspace", path: "/src/b" });
  tab.send({ type: "workspace", path: nasty });
  assert.deepEqual(listed(tab), ["a"]);
  // Among those of all workspaces too.
  tab.send({ type: "workspace", path: nasty });
  assert.deepEqual(listed(tab), ["a", "b"]);
  assert.doesNotMatch(body(tab), /<img/);
});

const KEPT: KeptHistory = { days: 3_650, fromMs: Date.UTC(2016, 11) };

/** A map of the year with these counts on its last days, up to a Tuesday. */
function mapOf(
  counts: number[],
  incomplete = false,
  kept: KeptHistory | undefined = KEPT,
): string {
  const first = Date.UTC(2025, 11, 21);
  const length = (Date.UTC(2026, 11, 22) - first) / DAY_MS + 1;
  const days = Array.from({ length }, (_, i) => {
    const count = counts[i - (length - counts.length)] ?? 0;
    const cost = { usd: count / 4, lowerBound: false, approximate: false };
    return {
      startMs: first + i * DAY_MS,
      count,
      cost,
      incomplete: count > 0 && incomplete,
    };
  });
  return yearMap(days, kept);
}
/** The kind of each of the last `count` days, in order. */
function kinds(map: string, count: number): string {
  const cells = [
    ...map.matchAll(
      /<td class="([\w-]+)" data-tip aria-label="[^"]*?(\w{3} \d+, \d{4})/g,
    ),
  ].map(([, kind, date]) => ({ kind, at: Date.parse(date) }));
  assert.equal(cells.length, 367);
  return cells
    .sort((a, b) => a.at - b.at)
    .slice(-count)
    .map(({ kind }) => kind)
    .join(" ");
}

test("each shade takes its share of the busy days, and days alike the lighter", () => {
  const shades = (counts: number[]) => kinds(mapOf(counts), counts.length);
  assert.equal(
    shades([1, 2, 3, 4, 0, 5, 6, 7, 80]),
    "s1 s1 s2 s2 s0 s3 s3 s4 s4",
  );
  assert.equal(shades([0, 3, 0]), "s0 s1 s0");
  assert.equal(shades([5, 5, 5, 5, 5]), "s1 s1 s1 s1 s1");
  // However many are alike, the next count takes the next shade.
  assert.equal(shades([1, 9]), "s1 s2");
  assert.equal(shades([1, 1, 1, 1, 1, 2, 2, 3]), "s1 s1 s1 s1 s1 s2 s2 s3");
  assert.equal(
    shades([1, 1, 1, 1, 1, 1, 2, 2, 3, 4, 9]),
    "s1 s1 s1 s1 s1 s1 s2 s2 s3 s3 s4",
  );
  assert.equal(shades([0]), "s0");
});

test("the year says what each day had, what the shades mean, and since when", () => {
  const map = mapOf([1, 0, 1_234]);
  assert.match(map, /"1 interaction on Sun, Dec 20, 2026\n\$0\.25"/);
  assert.match(map, /"No interactions on record for Mon, Dec 21, 2026"/);
  assert.match(map, /"1,234 interactions on Tue, Dec 22, 2026\n\$308\.50"/);
  assert.match(map, /1,235 interactions since Dec 20, 2026</);
  assert.match(map, /<i class="s1" data-tip="1 interaction"/);
  assert.match(map, /<i class="s2" data-tip="2 to 1,234 interactions"/);
  assert.match(map, /<i class="s3" data-tip="1,235 or more interactions"/);
  assert.match(map, /<i class="s4"><\/i>/);
  assert.doesNotMatch(map, /Cost only/);

  assert.match(mapOf([]), />No interactions in the past year</);
  const year = mapOf(Array<number>(367).fill(2));
  assert.match(year, />734 interactions in the past year</);
  assert.match(
    mapOf([3], true),
    /"3 interactions on Tue, Dec 22, 2026\n\$0\.75\nSome of it is known by cost only\. Versions of the speedometer before 1\.9\.5/,
  );
});

test("days from before the history kept say that it is by Claude Code's setting", () => {
  const month = { days: 30, fromMs: Date.UTC(2026, 11, 20) };
  const map = mapOf([0, 4, 0, 0], false, month);
  assert.equal(kinds(map, 4), "past s1 s0 s0");
  assert.match(
    map,
    /"Sat, Dec 19, 2026\nOlder than the 30 days that history is kept for, per Claude Code's cleanupPeriodDays setting\."/,
  );
  // One with an interaction, as the one displayed can be, is shown for it.
  assert.equal(kinds(mapOf([2, 0, 0, 0], false, month), 4), "s1 s0 s0 s0");
  assert.doesNotMatch(map, /unlimited|undefined/);
});

/** The note on how long history is kept. */
const note = (tab: DrawnTab): string | undefined =>
  />(History kept[^<]*)</.exec(body(tab))?.[1];

test("the tab says how long history is kept, and that Claude Code's setting says so", () => {
  const turns = [turn("a", "/src/a", 1)];
  const set = (value: unknown): void => {
    fs.mkdirSync(path.dirname(SETTINGS), { recursive: true });
    fs.writeFileSync(SETTINGS, JSON.stringify({ cleanupPeriodDays: value }));
  };
  const per = "per Claude Code's cleanupPeriodDays setting";
  // The default, where it is not set.
  assert.equal(note(openTab(turns).tab), `History kept for 30 days, ${per}`);
  set(3_650);
  assert.equal(note(openTab(turns).tab), `History kept for 3,650 days, ${per}`);
  assert.match(
    body(openTab(turns).tab),
    /The speedometer has no limit of its own\..*otherwise in ~\/\.claude\/settings\.json/,
  );
  // A longer one than is in force counts already.
  const inForce = (days: number) => openTab(turns, { retention: { days } }).tab;
  assert.equal(note(inForce(30)), `History kept for 3,650 days, ${per}`);
  set(1);
  assert.equal(note(inForce(1)), `History kept for 1 day, ${per}`);
  // A shorter one does not until the user agrees.
  assert.equal(
    note(inForce(365)),
    "History kept for 365 days, longer than Claude Code's cleanupPeriodDays setting of 1",
  );
  // Where it cannot be told, the one in force goes on.
  set("soon");
  assert.equal(note(inForce(90)), `History kept for 90 days, ${per}`);
  assert.equal(note(openTab(turns).tab), undefined);
});

test("days and costs of which only the cost is left say which versions dropped them", () => {
  const dailyCost = { "2026-12-22": 1, "2026-11-30": 16 };
  const { tab } = openTab([turn("a", "/src/a", 1)], { dailyCost });
  assert.match(
    body(tab),
    /<td class="cost-only" data-tip aria-label="Mon, Nov 30, 2026\n\$16\.00\nVersions of the speedometer before 1\.9\.5 dropped interactions after 7 days/,
  );
  assert.match(
    body(tab),
    /<i class="cost-only"><\/i> Cost only \(before 1\.9\.5\)/,
  );
  const row = /<tr data-key="unplaced"[^]*?<\/tr>/.exec(body(tab))?.[0] ?? "";
  assert.match(row, />Cost only \(before 1\.9\.5\)</);
  const costs = [...row.matchAll(/>(\$[^<]*)</g)].map(([, usd]) => usd);
  assert.deepEqual(costs, ["$0.00", "$0.00", "$0.00", "$16.00", "$16.00"]);
});

/** The weeks of some interactions by the hour, as the map has them: the dates of
 *  each, and every hour with any by its hover text. */
function hoursOf(turns: Turn[]): { weeks: string[]; hours: string[] } {
  const { map } = hourMap(weeksByHour(turns, nowMs, 1), nowMs, 0);
  return {
    weeks: [...map.matchAll(/<td colspan="24">([^<]*)</g)].map(([, week]) =>
      week.replace(/[\s\u2009]+/g, " "),
    ),
    hours: [...map.matchAll(/data-tip aria-label="([^"]*)"/g)].map(
      ([, text]) => text,
    ),
  };
}

test("the hours go week by week, from the first with an interaction to the last", () => {
  const at = (iso: string): Turn =>
    turn(iso, "/src/a", (nowMs - Date.parse(iso)) / 60_000);
  const { weeks, hours } = hoursOf([
    at("2026-12-22T14:59:59Z"),
    at("2026-12-22T14:00:00Z"),
    at("2026-12-22T13:59:59Z"),
    at("2026-12-20T23:30:00Z"),
    at("2026-11-30T00:00:00Z"),
  ]);
  assert.deepEqual(weeks, [
    "Nov 29 \u2013 Dec 5",
    "Dec 6 \u2013 12",
    "Dec 13 \u2013 19",
    "Dec 20 \u2013 26",
  ]);
  // Within each week by the day, from Sunday.
  assert.deepEqual(hours, [
    "1 interaction on Mon, Nov 30, 2026, 00:00 to 01:00\n$1.00",
    "1 interaction on Sun, Dec 20, 2026, 23:00 to 24:00\n$1.00",
    "1 interaction on Tue, Dec 22, 2026, 13:00 to 14:00\n$1.00",
    "2 interactions on Tue, Dec 22, 2026, 14:00 to 15:00\n$2.00",
  ]);
  // One last worked in long ago shows when, and one worked in ever since goes
  // back the whole year.
  const longAgo = at("2025-12-27T12:00:00Z");
  assert.deepEqual(hoursOf([longAgo]), {
    weeks: ["Dec 21 \u2013 27, 2025"],
    hours: ["1 interaction on Sat, Dec 27, 2025, 12:00 to 13:00\n$1.00"],
  });
  assert.equal(hoursOf([longAgo, turn("now", "/src/a", 0)]).weeks.length, 53);
});

test("weeks before the first interaction fill the view, and only it", () => {
  const latest = turn("a", "/src/a", 0);
  const weeks = weeksByHour([latest], nowMs, 4);
  assert.deepEqual(
    weeks.map((week) => [new Date(week.startMs).toISOString(), week.filler]),
    [
      ["2026-11-29T00:00:00.000Z", true],
      ["2026-12-06T00:00:00.000Z", true],
      ["2026-12-13T00:00:00.000Z", true],
      ["2026-12-20T00:00:00.000Z", false],
    ],
  );
  const { map } = hourMap(weeks, nowMs, 0);
  assert.equal(map.match(/<div class="week filler">/g)?.length, 3);
  assert.equal(map.match(/<div class="week">/g)?.length, 1);
  // None where there are as many weeks without them, idle ones among them.
  const before = turn("b", "/src/a", 3 * 7 * 24 * 60);
  assert.deepEqual(
    weeksByHour([latest, before], nowMs, 4).map((week) => week.filler),
    [false, false, false, false],
  );
  assert.deepEqual(weeksByHour([], nowMs, 4), []);
});

test("hours from before the history are fainter than those without interactions", () => {
  const weeks = weeksByHour([turn("a", "/src/a", 0)], nowMs, 1);
  const kinds = (fromMs: number): Record<string, number> => {
    const { map } = hourMap(weeks, nowMs, fromMs);
    const count = (kind: string): number =>
      map.split(`<td class="${kind}"`).length - 1;
    return { past: count("past"), none: count("s0"), one: count("s1") };
  };
  // 16 of Tuesday's hours have begun, the last with the interaction.
  assert.deepEqual(kinds(0), { past: 0, none: 63, one: 1 });
  assert.deepEqual(kinds(Date.parse("2026-12-21T00:00Z")), {
    past: 24,
    none: 39,
    one: 1,
  });
  // The tab takes it from the start of the months kept, or of the year.
  const week = 7 * 24 * 60;
  const past = (minutesAgo: number, retention?: { days: number }): number => {
    const { tab } = openTab([turn("a", "/src/a", minutesAgo)], { retention });
    const [, map] = body(tab).split(`<div class="hours">`);
    return map.split(`<td class="past"`).length - 1;
  };
  // November, the first month kept for the default of 30 days, starts with the
  // second of eight weeks.
  assert.equal(past(week), 7 * 24);
  assert.equal(past(week, { days: 365 }), 0);
  assert.equal(past(52 * week, { days: 3_650 }), 7 * 7 * 24);
});

test("each week by the hour is a table of its own, with every day named", () => {
  const { map } = hourMap(
    weeksByHour([turn("a", "/src/a", 0)], nowMs, 5),
    nowMs,
    0,
  );
  const tables = map.split("<table").slice(1);
  assert.equal(tables.length, 5);
  for (const table of tables) {
    const [head, body] = table.split("<tbody>");
    assert.deepEqual(
      [...head.matchAll(/<td colspan="3">(\d\d)</g)].map(([, name]) => name),
      ["00", "03", "06", "09", "12", "15", "18", "21"],
    );
    const days = [...body.matchAll(/<th scope="row">([^<]*)<(.*?)<\/tr>/gs)];
    assert.deepEqual(
      days.map(([, day, hours]) => [day, hours.match(/<td/g)?.length]),
      ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((d) => [d, 24]),
    );
  }
});

test("an hour still to come has no square, and one is told by the local clock", () => {
  // The clocks go back an hour at 2 AM on Nov 1, and forward on Mar 8.
  process.env.TZ = "America/Los_Angeles";
  nowMs = Date.parse("2026-11-01T18:30:00Z"); // 10:30 AM
  const squares = (turns: Turn[]): number =>
    hourMap(weeksByHour(turns, nowMs, 1), nowMs, 0).map.match(/<td class="s/g)!
      .length;
  const both = [
    turn("before", "/src/a", 0, { lastMs: Date.parse("2026-11-01T08:15Z") }),
    turn("after", "/src/a", 0, { lastMs: Date.parse("2026-11-01T09:15Z") }),
  ];
  assert.deepEqual(hoursOf(both).hours, [
    "2 interactions on Sun, Nov 1, 2026, 01:00 to 02:00\n$2.00",
  ]);
  assert.equal(squares(both), 11);
  const spring = turn("spring", "/src/a", 0, {
    lastMs: Date.parse("2026-03-08T10:15Z"),
  });
  assert.deepEqual(hoursOf([spring]).hours, [
    "1 interaction on Sun, Mar 8, 2026, 03:00 to 04:00\n$1.00",
  ]);
  assert.equal(squares([spring]), 7 * 24);
});

test("the hours are of the workspace listed, and of all where all are", () => {
  setFolders("/src/a");
  const { tab } = openTab([
    turn("a", "/src/a", 0),
    turn("b", "/src/b", 60),
    turn("c", "/src/b", 61, { outputTokens: 0 }),
  ]);
  const hours = (): number =>
    body(tab).match(/data-tip aria-label="\d+ interactions? on [^"]*:00 to /g)
      ?.length ?? 0;
  assert.equal(hours(), 1);
  tab.send({ type: "workspace", path: "/src/a" });
  assert.equal(hours(), 2);
  // One with nothing to list has none to show.
  const only = openTab([turn("c", "/src/b", 1, { outputTokens: 0 })]).tab;
  assert.doesNotMatch(body(only), /By the hour|class="hours"/);
});
