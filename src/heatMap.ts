// The stats tab's heat map of the past year, laid out as GitHub lays out
// contributions: a column for each week, a row for each day of it, and a cell
// for each day, shaded by how many interactions ended on it.

import { ActivityDay } from "./activity";
import { fmtCostWindow, fmtDays, fmtInt } from "./format";
import { escapeHtml, tip } from "./html";
import { KeptHistory } from "./retention";

// The sizes of the heat map, in px. A day takes its square and the gap around
// it, all of which answers to the pointer, so that running across days does not
// drop the tooltip between them.
const SQUARE = 10;
const GAP = 3;
const DAY = SQUARE + GAP;
const LABEL_WIDTH = 26; // "Mon" and "Wed" at the labels' 10px type

/** What the heat map takes across with all of its 53 weeks, in px. */
export const HEAT_MAP_WIDTH = LABEL_WIDTH + 53 * DAY;

// Every other row is named, as many as there is room for.
const ROW_LABELS = ["", "Mon", "", "Wed", "", "Fri", ""];

/** The past year by the day, with how many interactions it had. Days from before
 *  the history that is `kept` say so. */
export function heatMap(
  days: readonly ActivityDay[],
  kept: KeptHistory | undefined,
): string {
  const ends = shadeEnds(days);
  // Built for each drawing, since a formatter keeps the time zone it was built
  // in, and only once for all days, building one being slow.
  const date = new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  const cell = (day: ActivityDay): string => {
    const on = date.format(day.startMs);
    const shade = shadeOf(day, ends);
    if (shade > 0) return square(`s${shade}`, describeDay(day, on));
    if (day.incomplete) return square("cost-only", describeDay(day, on));
    if (!kept || day.startMs >= kept.fromMs) {
      return square("s0", `No interactions on record for ${on}`);
    }
    const past =
      `Older than the ${fmtDays(kept.days)} that history is kept for, per ` +
      `Claude Code's cleanupPeriodDays setting.`;
    return square("past", `${on}\n${past}`);
  };
  const rows = ROW_LABELS.map((label, weekday) => {
    const cells = days.filter((_, i) => i % 7 === weekday).map(cell);
    return `<tr><th scope="row">${label}</th>${cells.join("")}</tr>`;
  });
  const costOnly = days.some((day) => day.count === 0 && day.incomplete)
    ? `<span class="heat-key"><i class="cost-only"></i> ${COST_ONLY}</span>`
    : "";
  return `<div class="heat-scroll">
          <table class="heat" aria-label="Interactions by day">
            <thead><tr><td></td>${monthLabels(days)}</tr></thead>
            <tbody>${rows.join("")}</tbody>
          </table>
        </div>
        <p class="muted heat-foot"><span>${total(days)}</span>${costOnly}${legend(ends)}</p>`;
}

/** What is said of a cost whose interactions are gone. */
export const COST_ONLY = "Cost only (before 1.9.5)";

/** Why it is so, which was not for any setting. */
export const COST_ONLY_REASON =
  "Versions of the speedometer before 1.9.5 dropped interactions after 7 days " +
  "and kept only what they cost.";

/** A square, named by its hover text, having none of its own to be read out. */
function square(kind: string, hover: string): string {
  const text = escapeHtml(hover);
  return `<td class="${kind}" data-tip="${text}" aria-label="${text}"></td>`;
}

/** The most that each shade has, from the first, but for the last one, which has
 *  the rest. Each takes its even share of the squares with interactions that the
 *  lighter ones leave, which is a quarter of them all where no two are alike.
 *  Those with the same count go to the lighter one, so that days of one
 *  interaction each do not look busy for being alike, nor one of two for being
 *  the exception. */
function shadeEnds(days: readonly ActivityDay[]): number[] {
  let left = days.map((day) => day.count).filter((count) => count > 0);
  left.sort((a, b) => a - b);
  const ends: number[] = [];
  for (let shades = 4; shades > 1 && left.length > 0; shades--) {
    const most = left[Math.ceil(left.length / shades) - 1];
    ends.push(most);
    left = left.filter((count) => count > most);
  }
  return ends;
}

/** Which shade a square has, from 1, or 0 for one without interactions. */
function shadeOf({ count }: ActivityDay, ends: readonly number[]): number {
  return count === 0 ? 0 : 1 + ends.filter((most) => count > most).length;
}

/** Hover text for a day that had interactions, or of which only the cost is
 *  left. */
function describeDay(day: ActivityDay, on: string): string {
  if (!day.incomplete) return describe(day, on);
  return day.count > 0
    ? `${describe(day, on)}\nSome of it is known by cost only. ${COST_ONLY_REASON}`
    : `${on}\n${fmtCostWindow(day.cost)}\n${COST_ONLY_REASON}`;
}

/** Hover text for a day: how many interactions it had, and what it cost. */
function describe({ count, cost }: ActivityDay, when: string): string {
  const lines = [`${interactions(count)} on ${when}`];
  if (cost.usd > 0 || cost.lowerBound) lines.push(fmtCostWindow(cost));
  return lines.join("\n");
}

function interactions(count: number): string {
  if (count === 0) return "No interactions";
  return count === 1 ? "1 interaction" : `${fmtInt(count)} interactions`;
}

/** How many interactions the heat map has, and since when where they do not go
 *  back to its first week. */
function total(days: readonly ActivityDay[]): string {
  const count = days.reduce((sum, day) => sum + day.count, 0);
  const first = days.findIndex((day) => day.count > 0);
  if (first < 7) return `${interactions(count)} in the past year`;
  const since = new Date(days[first].startMs).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  return `${interactions(count)} since ${since}`;
}

/** A label above the first week that starts in each month, spanning the weeks
 *  that do, or none where that is a single week, which is narrower than it. */
function monthLabels(days: readonly ActivityDay[]): string {
  const months: { name: string; weeks: number }[] = [];
  const format = new Intl.DateTimeFormat("en-US", { month: "short" });
  for (let i = 0; i < days.length; i += 7) {
    const name = format.format(days[i].startMs);
    const last = months[months.length - 1];
    if (last?.name === name) last.weeks += 1;
    else months.push({ name, weeks: 1 });
  }
  return months
    .map(({ name, weeks }) => {
      const label = weeks > 1 ? name : "";
      return `<td colspan="${weeks}">${label}</td>`;
    })
    .join("");
}

/** What the shades stand for, each with its counts on hover. */
function legend(ends: readonly number[]): string {
  const swatches = [1, 2, 3, 4].map((shade) => {
    // One darker than any count here calls for gets no text.
    if (shade > ends.length + 1) return `<i class="s${shade}"></i>`;
    const least = shade === 1 ? 1 : ends[shade - 2] + 1;
    const most = ends[shade - 1];
    const range =
      most === undefined
        ? `${fmtInt(least)} or more interactions`
        : least === most
          ? interactions(least)
          : `${fmtInt(least)} to ${fmtInt(most)} interactions`;
    return `<i class="s${shade}"${tip(range)}></i>`;
  });
  return `<span class="heat-key">Less <i class="s0"></i>${swatches.join("")} More</span>`;
}

// The shades from fewer interactions to more, from peach through Claude's own
// orange, the second, to wine. They get darker with more in every theme, by at
// least a tenth in OKLab lightness each, which tells them apart without their
// hues too, and the last still stands out from an empty square in a dark one.
const SHADES = ["#f6b294", "#d97757", "#c04444", "#8c2e4d"];

// Zero is a neutral gray, so that it reads as nothing rather than as little, and
// a day past the history that is kept a fainter one. A high contrast theme shows
// no gray that faint, so an outline stands for zero there, and nothing for such a
// day.
export const HEAT_MAP_CSS = `
  :root { ${SHADES.map((color, i) => `--shade-${i + 1}: ${color};`).join(" ")} }
  /* Laid out from the right, whichever way the page reads, so that a tab too
     narrow for all the weeks shows the latest and scrolls to the others, the
     names of the rows staying in view. */
  .heat-scroll { direction: rtl; overflow-x: auto; }
  table.heat { direction: ltr; width: ${HEAT_MAP_WIDTH}px; border-collapse: separate; border-spacing: 0; table-layout: fixed; font-size: 10px; line-height: ${SQUARE}px; color: var(--vscode-descriptionForeground); }
  table.heat td, table.heat th { box-sizing: border-box; height: ${DAY}px; padding: 0; font-weight: normal; text-align: left; white-space: nowrap; }
  table.heat tr > :first-child { position: sticky; left: 0; width: ${LABEL_WIDTH}px; background: var(--vscode-editor-background); }
  /* The gap is a border that the square's color stops at. */
  table.heat tbody td { border: ${GAP / 2}px solid transparent; border-radius: ${GAP / 2 + 2}px; background-clip: padding-box; }
  table.heat tbody td:hover { outline: 1px solid var(--vscode-foreground); outline-offset: -${GAP / 2}px; }
  .heat-foot { display: flex; flex-wrap: wrap; gap: 4px 16px; margin: 6px 0 0; }
  .heat-foot > :first-child { flex: 1; white-space: nowrap; }
  .heat-key { display: inline-flex; align-items: center; gap: ${GAP}px; white-space: nowrap; }
  .heat-key i { width: ${SQUARE}px; height: ${SQUARE}px; border-radius: 2px; }
  .s0 { background-color: color-mix(in oklab, var(--vscode-foreground) 10%, var(--vscode-editor-background)); }
  .past { background-color: color-mix(in oklab, var(--vscode-foreground) 4%, var(--vscode-editor-background)); }
  ${SHADES.map((_, i) => `.s${i + 1} { background-color: var(--shade-${i + 1}); }`).join("\n  ")}
  .cost-only { box-shadow: inset 0 0 0 1px var(--shade-2); }
  .vscode-high-contrast .s0 { box-shadow: inset 0 0 0 1px color-mix(in oklab, var(--vscode-contrastBorder) 50%, var(--vscode-editor-background)); }
`;
