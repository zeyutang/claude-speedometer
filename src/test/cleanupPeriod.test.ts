// How long history is kept: Claude Code's `cleanupPeriodDays` from each place it
// can be set, when it cannot be told, and which month it makes the first kept.

import { after, afterEach, test } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { firstMonthKept } from "../retention";

// The user's settings are under a home directory fixed when the module loads.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "speedometer-period-"));
process.env.HOME = HOME;
delete process.env.CLAUDE_CONFIG_DIR;
after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const { cleanupPeriodDays } =
  require("../claudeSettings") as typeof import("../claudeSettings");

const USER = path.join(HOME, ".claude", "settings.json");
const DELIVERED = path.join(HOME, ".claude", "remote-settings.json");
const MANAGED = path.join(HOME, "managed");
const MANAGED_FILE = path.join(MANAGED, "managed-settings.json");
const DROP_INS = path.join(MANAGED, "managed-settings.d");

function write(file: string, content: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = typeof content === "string" ? content : JSON.stringify(content);
  fs.writeFileSync(file, text);
}
const days = (n: unknown): unknown => ({ cleanupPeriodDays: n });
const period = (...policies: string[]): number | undefined =>
  cleanupPeriodDays(MANAGED, policies);

afterEach(() => {
  for (const dir of [path.dirname(USER), MANAGED]) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the period is Claude Code's default where no file or no key sets it", () => {
  assert.equal(period(), 30);
  write(USER, { env: {} });
  write(MANAGED_FILE, {});
  assert.equal(period(), 30);
});

test("managed settings go over the user's, the last drop-in first", () => {
  write(USER, days(90));
  assert.equal(period(), 90);
  write(MANAGED_FILE, days(400));
  assert.equal(period(), 400);
  write(path.join(DROP_INS, "20-later.json"), days(200));
  write(path.join(DROP_INS, "10-earlier.json"), days(100));
  // Neither is one that Claude Code reads.
  write(path.join(DROP_INS, ".30-hidden.json"), days(1));
  write(path.join(DROP_INS, "40-notes.txt"), days(1));
  assert.equal(period(), 200);
});

test("a period that cannot be told is no period, rather than the default", () => {
  const unusable = [
    "",
    "{",
    "[]",
    '"30"',
    ...[0, -1, 1.5, "30", null].map(days),
  ];
  for (const content of unusable) {
    write(USER, content);
    assert.equal(period(), undefined, JSON.stringify(content));
  }
  // The user's file has no say once the managed ones give the period.
  write(MANAGED_FILE, days(60));
  assert.equal(period(), 60);
  for (const content of unusable) {
    write(path.join(DROP_INS, "10.json"), content);
    assert.equal(period(), undefined, `managed: ${JSON.stringify(content)}`);
  }
});

test("a settings file that is there and cannot be read is not a missing one", () => {
  fs.mkdirSync(USER, { recursive: true });
  assert.equal(period(), undefined, "a folder in its place");
  fs.rmdirSync(USER);
  fs.symlinkSync(path.join(HOME, "unmounted", "settings.json"), USER);
  assert.equal(period(), undefined, "a link to nowhere");
  fs.unlinkSync(USER);
  write(DROP_INS, "a file in place of the folder");
  assert.equal(period(), undefined, "drop-ins that cannot be listed");
});

test("settings delivered from a server go over the managed files", () => {
  write(USER, days(90));
  write(MANAGED_FILE, days(400));
  // Claude Code's copy of them, which is empty where none are delivered.
  write(DELIVERED, {});
  assert.equal(period(), 400);
  write(DELIVERED, days(200));
  assert.equal(period(), 200);
  // Delivering any others, they stand alone, so that the period is the user's.
  write(DELIVERED, { model: "opus" });
  assert.equal(period(), 90);
  write(DELIVERED, { wslInheritsWindowsSettings: true });
  assert.equal(period(), 400, "none that count");
  // Unless they say to merge what is below them.
  write(DELIVERED, { model: "opus", managedSourcesBehavior: "merge" });
  assert.equal(period(), 400);
  write(DELIVERED, { managedSourcesBehavior: "merge", ...Object(days(7)) });
  assert.equal(period(), 7);
  write(DELIVERED, "{");
  assert.equal(period(), undefined, "not to be told, rather than not there");
});

test(
  "a Mac's policies go between those and the managed files, the user's first",
  { skip: process.platform !== "darwin" },
  () => {
    const [mine, device] = ["mine", "device"].map((name) =>
      path.join(MANAGED, name, "com.anthropic.claudecode.plist"),
    );
    /** Write a policy as device management does, in a binary format. */
    const install = (file: string, content: unknown): void => {
      write(file, content);
      execFileSync("/usr/bin/plutil", ["-convert", "binary1", file]);
    };
    write(USER, days(90));
    write(MANAGED_FILE, days(400));
    assert.equal(period(mine, device), 400);
    install(device, days(300));
    assert.equal(period(mine, device), 300);
    install(mine, days(200));
    assert.equal(period(mine, device), 200);
    install(mine, { model: "opus" });
    assert.equal(period(mine, device), 90);
    write(DELIVERED, days(100));
    assert.equal(period(mine, device), 100);
    fs.unlinkSync(DELIVERED);
    write(mine, "no policy");
    assert.equal(period(mine, device), undefined);
  },
);

test("settings and transcripts are where CLAUDE_CONFIG_DIR moves them", () => {
  const moved = path.join(HOME, "work");
  write(USER, days(90));
  write(path.join(moved, "settings.json"), days(400));
  const cwd = "/src/app";
  write(path.join(moved, "projects", "-src-app", "s1.jsonl"), { cwd });
  const load = (name: string): string =>
    `require(${JSON.stringify(path.join(__dirname, "..", name))})`;
  const script =
    `console.log(${load("claudeSettings")}.cleanupPeriodDays("${MANAGED}", []),` +
    ` ${load("workspace")}.resolveWorkspace("s1", "p1"))`;
  const seen = (dir: string): string =>
    execFileSync(process.execPath, ["-e", script], {
      encoding: "utf8",
      env: { ...process.env, CLAUDE_CONFIG_DIR: dir },
    }).trim();
  assert.equal(seen(moved), "400 /src/app");
  // Not a full path, which leaves the user's where they are.
  assert.equal(seen("~/work"), "90 undefined");
  assert.equal(seen(""), "90 undefined");
});

/** The first month kept at `iso` in a time zone. */
function first(days: number, iso: string, zone = "UTC"): string {
  const tz = process.env.TZ;
  process.env.TZ = zone;
  try {
    return firstMonthKept(days, Date.parse(iso));
  } finally {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  }
}

test("a month is kept until its last day is past the period", () => {
  // November 30th ends 60 days before January 30th begins.
  assert.equal(first(60, "2026-01-29T23:59:59Z"), "2025-11");
  assert.equal(first(60, "2026-01-30T00:00:00Z"), "2025-12");
  assert.equal(first(3_650, "2026-12-24T12:00:00Z"), "2016-12");
  // Longer than any date goes back, as a setting to keep everything can be.
  assert.equal(
    first(Number.MAX_SAFE_INTEGER, "2026-12-24T12:00:00Z"),
    "1970-01",
  );
});

test("this month and last month are kept by the local time zone's months too", () => {
  assert.equal(first(1, "2026-12-24T12:00:00Z"), "2026-11");
  assert.equal(first(1, "2027-01-01T00:00:00Z"), "2026-12");
  // Still December in Los Angeles, so that last month is November.
  assert.equal(
    first(1, "2027-01-01T07:00:00Z", "America/Los_Angeles"),
    "2026-11",
  );
  assert.equal(
    first(1, "2027-01-01T08:00:00Z", "America/Los_Angeles"),
    "2026-12",
  );
  // December starts in Tokyo on November 30th in UTC.
  assert.equal(first(1, "2027-01-15T00:00:00Z", "Asia/Tokyo"), "2026-11");
});
