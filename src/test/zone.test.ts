// The time zone that the stats go by: which one is in force, how each date and time
// reads in it, and that nothing given in UTC could pass for local.

import { after, beforeEach, test } from "node:test";
import * as assert from "node:assert/strict";
import {
  fmtClock,
  fmtTimestamp,
  fmtTimestampShort,
  fmtUpTo,
  fmtWhen,
  fmtZone,
} from "../format";
import { memento } from "../mockups/vscodeStub";
import { Zone, partsOf, pickZone, pickedZone, startOf } from "../zone";

const LA = "America/Los_Angeles";
// A Tuesday, 5:30 PM in Los Angeles and already Wednesday in UTC.
const NOW = Date.parse("2026-12-23T01:30:00Z");

const tz = process.env.TZ;
beforeEach(() => {
  process.env.TZ = LA;
});
after(() => {
  if (tz === undefined) delete process.env.TZ;
  else process.env.TZ = tz;
});

/** A text with the narrow space that Intl puts before AM and PM as an ordinary
 *  one. */
const plain = (text: string): string => text.replace(/\u202f/g, " ");

test("the zone is the local one until another is picked, and stays as picked", () => {
  const memory = memento();
  assert.equal(pickedZone(memory), "local");
  pickZone(memory, "utc");
  assert.equal(pickedZone(memory), "utc");
  pickZone(memory, "local");
  assert.equal(pickedZone(memory), "local");
  // One that another version remembered and this one does not have.
  for (const other of ["Asia/Tokyo", "UTC", "", 1, null, {}]) {
    void memory.update("claudeSpeedometer.timeZone", other);
    assert.equal(pickedZone(memory), "local");
  }
});

test("a time reads in its zone, and says so where that is UTC", () => {
  const at = Date.parse("2026-12-23T01:05:09Z");
  const all = (zone: Zone): string[] =>
    [
      fmtClock(at, NOW, zone),
      fmtWhen(at, NOW, zone),
      fmtUpTo(at, NOW, zone),
      fmtTimestamp(at, zone),
      fmtTimestampShort(at, zone),
      fmtZone(zone, at),
    ].map(plain);
  assert.deepEqual(all("local"), [
    "5:05:09 PM",
    "5:05:09 PM (25m ago)",
    "5:05 PM",
    "2026-12-22 17:05:09",
    "12-22 17:05:09",
    "PST",
  ]);
  // The short stamp is for a column, whose header names the zone.
  assert.deepEqual(all("utc"), [
    "01:05:09 UTC",
    "01:05:09 UTC (25m ago)",
    "01:05 UTC",
    "2026-12-23 01:05:09 UTC",
    "12-23 01:05:09",
    "UTC",
  ]);
  for (const zone of ["local", "utc"] as const) {
    for (const none of [0, NaN]) {
      assert.equal(fmtClock(none, NOW, zone), "-");
      assert.equal(fmtWhen(none, NOW, zone), "-");
      assert.equal(fmtTimestamp(none, zone), "-");
      assert.equal(fmtTimestampShort(none, zone), "-");
    }
  }
});

test("a time gains its date once its zone has another day, and its year another year", () => {
  // This afternoon in Los Angeles, and yesterday in UTC.
  const before = Date.parse("2026-12-22T23:50:00Z");
  assert.equal(plain(fmtClock(before, NOW, "local")), "3:50:00 PM");
  assert.equal(fmtClock(before, NOW, "utc"), "Dec 22, 23:50 UTC");
  assert.equal(plain(fmtUpTo(before, NOW, "local")), "3:50 PM");
  assert.equal(fmtUpTo(before, NOW, "utc"), "Dec 22, 23:50 UTC");
  // Late the evening before there, and today in UTC.
  const [late, morning] = [
    Date.parse("2026-12-22T07:30:00Z"),
    Date.parse("2026-12-22T15:00:00Z"),
  ];
  assert.equal(plain(fmtClock(late, morning, "local")), "Dec 21, 11:30 PM");
  assert.equal(fmtClock(late, morning, "utc"), "07:30:00 UTC");
  // New Year's Eve there, and New Year in UTC.
  const [eve, day] = [
    Date.parse("2027-01-01T02:00:00Z"),
    Date.parse("2027-01-01T20:00:00Z"),
  ];
  assert.equal(fmtUpTo(eve, day, "local"), "Dec 31, 2026");
  assert.equal(fmtUpTo(eve, day, "utc"), "02:00 UTC");
});

test("a date starts at midnight in its zone, and one out of range counts on or back", () => {
  const at = (zone: Zone, ...date: [number, number, number, number?]): string =>
    new Date(startOf(zone, ...date)).toISOString().slice(0, 16);
  assert.equal(at("utc", 2026, 11, 22), "2026-12-22T00:00");
  assert.equal(at("local", 2026, 11, 22), "2026-12-22T08:00");
  assert.equal(at("utc", 2026, 11, 22, 24), "2026-12-23T00:00");
  assert.equal(at("local", 2026, 6, 1, 13), "2026-07-01T20:00");
  assert.equal(at("utc", 2026, 0, 0), "2025-12-31T00:00");
  assert.equal(at("local", 2026, -1, 1), "2025-12-01T08:00");
  // An instant's own date and hour lead back to the start of that hour.
  for (const zone of ["local", "utc"] as const) {
    for (let hours = 0; hours < 24 * 370; hours += 7) {
      const ms = NOW - hours * 3_600_000 - 754_321;
      const { year, month, date, hour, minute, second } = partsOf(ms, zone);
      const start = startOf(zone, year, month, date, hour);
      const past = ms - start - (minute * 60 + second) * 1_000;
      // The hour that the clocks go through twice starts at the first.
      assert.ok([0, 3_600_000].includes(past - (past % 1_000)), String(ms));
      if (zone === "utc") assert.ok(past < 1_000);
    }
  }
});
