import * as os from "os";
import * as path from "path";
import { PricedCost } from "./pricing";
import { CostWindow } from "./types";
import { Zone, intlZone, partsOf } from "./zone";

// Built once: toLocaleString builds a formatter on every call, some 10
// microseconds each, which made fmtInt and fmtCost most of the cost of drawing
// the stats tab.
const INT_FORMAT = new Intl.NumberFormat("en-US");
const [CENTS_FORMAT, SUB_CENT_FORMAT] = [2, 4].map(
  (digits) =>
    new Intl.NumberFormat("en-US", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    })
);

export function fmtInt(n: number): string {
  return INT_FORMAT.format(Math.round(n));
}

// Largest first, so a count takes the biggest unit it reaches.
const COMPACT_UNITS: [number, string][] = [
  [1e9, "B"],
  [1e6, "M"],
  [1e3, "K"],
];

/** A number of things, in words: "1 request", "1,949 requests". */
export function fmtCount(n: number, one: string): string {
  return n === 1 ? `1 ${one}` : `${fmtInt(n)} ${one}s`;
}

/** A count rounded to three significant figures under a K, M or B suffix
 *  ("4.25M", "28.4M", "178K"), for a column whose values run to eight digits
 *  and more. A count below a thousand prints in full. Rounding comes before
 *  the unit is picked, so 999,999 reads "1.00M" rather than "1000K". */
export function fmtIntCompact(n: number): string {
  const r = Number(Math.round(n).toPrecision(3));
  for (const [unit, suffix] of COMPACT_UNITS) {
    if (r < unit) continue;
    const v = r / unit;
    // Past 999B the suffixes run out and toPrecision would turn exponential.
    return (v < 1000 ? v.toPrecision(3) : fmtInt(v)) + suffix;
  }
  return fmtInt(n);
}

export function fmtTokPerSec(n: number): string {
  return n.toFixed(2);
}

// Figure space (U+2007): a whitespace character that, in the proportional fonts
// VS Code uses for the status bar, is exactly as wide as a digit (and, unlike an
// ASCII space, is never collapsed by the renderer). Padding with it aligns digit
// columns pixel-for-pixel.
const FIGURE_SPACE = "\u2007";

/**
 * Status-bar variant of {@link fmtTokPerSec}: one decimal place, with the integer
 * part reserved to two digits using figure spaces so the rendered width stays
 * constant for any value below 100 ("5.0" and "99.9" occupy the same space).
 * This keeps the status-bar item from jittering as the digit count changes; values
 * >= 100 tok/s widen the item by one character (and >= 1000 also gain a thousands
 * separator), which is uncommon in practice.
 * `undefined` (no interaction yet) renders as a right-aligned "-".
 */
export function fmtTokPerSecFixed(n: number | undefined): string {
  const s =
    n !== undefined && Number.isFinite(n)
      ? n.toLocaleString("en-US", {
          minimumFractionDigits: 1,
          maximumFractionDigits: 1,
        })
      : "-";
  return s.padStart(4, FIGURE_SPACE); // "99.9", the widest padded form, is 4 chars
}

/** ms as a duration: "812ms" below a second, otherwise "1h 2min 3sec" with the
 *  hour and minute parts dropped while they are zero (seconds are always shown).
 *  Seconds are whole numbers; sub-second values fall back to integer ms. */
export function fmtTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "-";
  if (Math.round(ms) < 1000) return `${Math.round(ms)}ms`;
  const totalSec = Math.round(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const parts: string[] = [];
  if (h > 0) parts.push(`${h}h`);
  if (h > 0 || m > 0) parts.push(`${m}min`);
  parts.push(`${s}sec`);
  return parts.join(" ");
}

/** A turn's cost, or the word "unpriced" when nothing could price it. An
 *  unpriced turn must never render as "$0.00": that reads as a free turn, which
 *  is the invisible error this whole path exists to avoid. */
export function fmtPricedCost(c: PricedCost): string {
  return c.state === "unpriced" ? "unpriced" : fmtCost(c.usd);
}

/** A window total, prefixed with the greater-or-equal sign when it leaves out
 *  interactions nothing could price, or with the almost-equal sign when a day at
 *  the window's edge counts whole, which can put it off in either direction. */
export function fmtCostWindow(w: CostWindow): string {
  const mark = w.approximate ? "\u2248 " : w.lowerBound ? "\u2265 " : "";
  return mark + fmtCost(w.usd);
}

/** Have local times follow the system's time zone. Node looks the zone up when
 *  the extension host starts, and again only when TZ is set or deleted, so a
 *  laptop taken to another time zone would otherwise keep the old one until its
 *  windows reload. Where TZ is not set, deleting it prompts that look-up and
 *  changes nothing else. On Windows, Node takes a new zone only from a TZ that
 *  is set, so there it still waits for the reload. */
export function refreshLocalZone(): void {
  if (process.env.TZ === undefined) delete process.env.TZ;
}

/** The local time zone in force at an instant: its abbreviation where English
 *  has a common one ("PST"), and otherwise its offset ("UTC+9"). */
export function fmtLocalZone(ms: number): string {
  const name = new Intl.DateTimeFormat("en-US", { timeZoneName: "short" })
    .formatToParts(ms)
    .find((part) => part.type === "timeZoneName");
  // Intl writes an offset from GMT, where the other zone to pick is named UTC.
  return name?.value.replace(/^GMT(?=[+-])/, "UTC") ?? "-";
}

/** The name of a zone at an instant: "UTC", or see {@link fmtLocalZone}. */
export function fmtZone(zone: Zone, ms: number): string {
  return zone === "utc" ? "UTC" : fmtLocalZone(ms);
}

/** A path as shown in the UI, from the home directory where it is inside it. */
export function fmtPath(p: string): string {
  const home = os.homedir();
  return p === home || p.startsWith(home + path.sep)
    ? `~${p.slice(home.length)}`
    : p;
}

/** A base URL as shown in the UI: the scheme carries no information here and
 *  costs a dozen columns in a tight two-column layout. */
export function fmtEndpoint(endpoint: string | undefined): string {
  if (!endpoint) return "unresolved";
  return endpoint.replace(/^https?:\/\//, "");
}

/** A model id as shown in the UI, without the vendor namespace every id from
 *  one provider shares ("accounts/fireworks/models/glm-5p3" -> "glm-5p3"),
 *  which costs more columns than the name itself. The name keeps a `claude-`
 *  prefix ("claude-opus-5[1m]"), which tells a Claude model from another
 *  provider's. Callers pair it with the full id on hover wherever the surface
 *  allows one. A degenerate id that stripping would empty ("vendor/") keeps
 *  its full text instead. */
export function fmtModel(model: string | undefined): string {
  if (!model) return "-";
  return model.slice(model.lastIndexOf("/") + 1) || model;
}

export function fmtCost(usd: number): string {
  if (!usd) return "$0.00";
  // Group thousands ("$1,083.28", "$1,234,567.89"). Sub-cent amounts keep four
  // decimals so tiny per-interaction costs don't collapse to "$0.00".
  return `$${(usd < 0.01 ? SUB_CENT_FORMAT : CENTS_FORMAT).format(usd)}`;
}

/** Claude Code's `speed` attribute: true only when fast mode is on. */
export function isFastModeOn(speed: string | undefined): boolean {
  return (speed ?? "").toLowerCase() === "fast";
}

/** Claude Code's `effort` attribute, presented for display ("-" if absent). */
export function fmtEffort(effort: string | undefined): string {
  if (!effort) return "-";
  return effort.charAt(0).toUpperCase() + effort.slice(1);
}

/** A number of days: "1 day", "3,650 days". */
export function fmtDays(days: number): string {
  return days === 1 ? "1 day" : `${fmtInt(days)} days`;
}

/** ms-ago -> "just now" / "12s ago" / "3m ago" / "1h ago". */
export function fmtAgo(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 3) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return `${h}h ago`;
}

const twoDigits = (n: number): string => String(n).padStart(2, "0");

/** A time of day: "2:30 PM", or "22:30 UTC", which says that it is not local and
 *  is in the 24 hours that such a time is commonly given in. */
function fmtTimeOfDay(ms: number, zone: Zone, seconds = false): string {
  if (zone === "utc") {
    const { hour, minute, second } = partsOf(ms, zone);
    const parts = seconds ? [hour, minute, second] : [hour, minute];
    return `${parts.map(twoDigits).join(":")} UTC`;
  }
  return new Date(ms).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: seconds ? "2-digit" : undefined,
  });
}

/** A date, "Jun 12", with its year where asked for, "Jun 12, 2026". */
function fmtDate(ms: number, zone: Zone, year = false): string {
  return new Date(ms).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: year ? "numeric" : undefined,
    timeZone: intlZone(zone),
  });
}

function isSameDay(ms: number, otherMs: number, zone: Zone): boolean {
  const [a, b] = [partsOf(ms, zone), partsOf(otherMs, zone)];
  return a.year === b.year && a.month === b.month && a.date === b.date;
}

/** Absolute wall-clock time of an event: time-of-day (with seconds) for today,
 *  "Jun 12, 2:30 PM" for earlier days. Unlike a relative "x ago", this never
 *  goes stale between renders. */
export function fmtClock(ms: number, nowMs: number, zone: Zone): string {
  if (!Number.isFinite(ms) || ms <= 0) return "-";
  return isSameDay(ms, nowMs, zone)
    ? fmtTimeOfDay(ms, zone, true)
    : `${fmtDate(ms, zone)}, ${fmtTimeOfDay(ms, zone)}`;
}

/** How far something goes, to the minute: "10:31 AM" for today, "Dec 22, 10:31
 *  AM" for another day of the year, and "Dec 22, 2025" for an earlier one. */
export function fmtUpTo(ms: number, nowMs: number, zone: Zone): string {
  if (partsOf(ms, zone).year !== partsOf(nowMs, zone).year) {
    return fmtDate(ms, zone, true);
  }
  const time = fmtTimeOfDay(ms, zone);
  return isSameDay(ms, nowMs, zone) ? time : `${fmtDate(ms, zone)}, ${time}`;
}

/** Fixed-width timestamp "YYYY-MM-DD HH:MM:SS" (24-hour), followed by "UTC" where
 *  it is not local. The uniform length keeps tabular rows aligned; unlike
 *  {@link fmtClock} it never abbreviates or switches format across days. */
export function fmtTimestamp(ms: number, zone: Zone): string {
  const short = fmtTimestampShort(ms, zone);
  if (short === "-") return short;
  const stamp = `${partsOf(ms, zone).year}-${short}`;
  return zone === "utc" ? `${stamp} UTC` : stamp;
}

/** {@link fmtTimestamp} without the year: "MM-DD HH:MM:SS". The stats tab goes
 *  back a year, the newest first, so the year is the one part of the stamp that
 *  seldom tells anything, and dropping it buys a column's worth of width.
 *  Callers pair it with the full stamp on hover, which also says when it is in
 *  UTC. */
export function fmtTimestampShort(ms: number, zone: Zone): string {
  if (!Number.isFinite(ms) || ms <= 0) return "-";
  const { month, date, hour, minute, second } = partsOf(ms, zone);
  const day = [month + 1, date].map(twoDigits).join("-");
  return `${day} ${[hour, minute, second].map(twoDigits).join(":")}`;
}

/** Absolute time plus a relative hint: "2:34:05 PM (5s ago)". The absolute part
 *  is the source of truth; the relative part stays current only if the caller
 *  re-renders periodically, as the stats tab does. The overlay must not use it
 *  (see buildTooltip). */
export function fmtWhen(ms: number, nowMs: number, zone: Zone): string {
  if (!Number.isFinite(ms) || ms <= 0) return "-";
  return `${fmtClock(ms, nowMs, zone)} (${fmtAgo(Math.max(0, nowMs - ms))})`;
}
