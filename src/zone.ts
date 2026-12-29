// The two time zones that the stats can go by: the system's own, and UTC. The one
// picked on the stats tab holds for all of that tab and for the overlay, so that
// every Today is the same day, and every time is given in the zone that the days
// start in.

import type { Memento } from "vscode";

export type Zone = "local" | "utc";

// The pick is remembered under this.
const ZONE_KEY = "claudeSpeedometer.timeZone";

export function isZone(value: unknown): value is Zone {
  return value === "local" || value === "utc";
}

/** The zone picked last, in this window or in another one, since VS Code hands
 *  what an extension remembers to every window. It is therefore read afresh for
 *  each drawing rather than held, so that a window's tab and overlay agree. */
export function pickedZone(memory: Memento): Zone {
  const zone = memory.get(ZONE_KEY);
  return isZone(zone) ? zone : "local";
}

export function pickZone(memory: Memento, zone: Zone): void {
  void memory.update(ZONE_KEY, zone);
}

/** An instant's date and time of day. */
export interface DateParts {
  year: number;
  /** From 0 for January, as `Date` has it. */
  month: number;
  date: number;
  /** From 0 for Sunday. */
  weekday: number;
  hour: number;
  minute: number;
  second: number;
}

export function partsOf(ms: number, zone: Zone): DateParts {
  const d = new Date(ms);
  return zone === "utc"
    ? {
        year: d.getUTCFullYear(),
        month: d.getUTCMonth(),
        date: d.getUTCDate(),
        weekday: d.getUTCDay(),
        hour: d.getUTCHours(),
        minute: d.getUTCMinutes(),
        second: d.getUTCSeconds(),
      }
    : {
        year: d.getFullYear(),
        month: d.getMonth(),
        date: d.getDate(),
        weekday: d.getDay(),
        hour: d.getHours(),
        minute: d.getMinutes(),
        second: d.getSeconds(),
      };
}

/** When a date starts, or an hour of it. A month or a date out of range counts
 *  back into the year or the month before, or on into the next, as `Date` has
 *  it. */
export function startOf(
  zone: Zone,
  year: number,
  month: number,
  date: number,
  hour = 0,
): number {
  return zone === "utc"
    ? Date.UTC(year, month, date, hour)
    : new Date(year, month, date, hour).getTime();
}

/** A zone as `Intl` takes it, which goes by the system's own where given none. */
export function intlZone(zone: Zone): "UTC" | undefined {
  return zone === "utc" ? "UTC" : undefined;
}
