// Markup shared by the parts of the stats tab.

import { fmtCount, fmtInt, fmtTokPerSec } from "./format";
import { CostWindow } from "./types";

/** How far the shade of a row reaches past its text on either side, in px. The
 *  tables are wider than the sections above them by as much, which leaves their
 *  text lined up with theirs. */
export const ROW_INSET = 8;

const LOWER_BOUND_TITLE =
  "Lower bound: this window contains interactions that have never had a " +
  "configured rate, which contribute nothing to the total.";

const APPROXIMATE_TITLE =
  "Approximate: this window starts or ends partway through a UTC day whose " +
  "cost was recorded only as a daily total, so all of that day counts on " +
  "whichever side holds most of it.";

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Attributes giving an element the page's own tooltip. The same text is its
 *  accessible description, the part of a native title that assistive tech
 *  reads. */
export function tip(text: string): string {
  const t = escapeHtml(text);
  return ` data-tip="${t}" aria-description="${t}"`;
}

/** Buttons beside a heading, one of which is picked, each given as its key, its
 *  name and what it says on hover, if anything. A click sends the page's script
 *  the key, which the button has as `data-<what>`. */
export function picker<K extends string>(
  what: string,
  label: string,
  options: readonly (readonly [key: K, name: string, about?: string])[],
  picked: K,
): string {
  const buttons = options.map(
    ([key, name, about]) =>
      `<button type="button" aria-pressed="${key === picked}" data-${what}="${key}"${about ? tip(about) : ""}>${name}</button>`,
  );
  return `<span class="picker" role="group" aria-label="${label}">${buttons.join("")}</span>`;
}

/** Hover text for a rounded count of input tokens: the exact one, then how it
 *  splits between the cache and the uncached remainder, one part per line. */
export function inputBreakdown(
  requests: number,
  parts: { cacheRead: number; cacheWrite: number; uncached: number },
): string {
  const { cacheRead, cacheWrite, uncached } = parts;
  return [
    `${fmtInt(cacheRead + cacheWrite + uncached)} input tokens across ${fmtCount(requests, "request")}:`,
    `${fmtInt(cacheRead)} cache read`,
    `${fmtInt(cacheWrite)} cache write`,
    `${fmtInt(uncached)} uncached`,
  ].join("\n");
}

/** What each mark on a total means, for its hover. */
export function marksOf(w: CostWindow): string[] {
  return [
    w.approximate ? APPROXIMATE_TITLE : "",
    w.lowerBound ? LOWER_BOUND_TITLE : "",
  ].filter(Boolean);
}

/** A speed in a table's cell, or "-" where it is not known, as for a row of auto
 *  mode checks, whose record gives no request time. */
export function speedCell(tokPerSec: number | undefined): string {
  if (tokPerSec === undefined) return "-";
  return `${fmtTokPerSec(tokPerSec)} <span class="unit">tok/s</span>`;
}
