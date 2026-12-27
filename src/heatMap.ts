// The stats tab's two heat maps. That of the past year is laid out as GitHub lays
// out contributions, with a column for each week and a square for each of its
// days. That by the hour keeps its rows and opens each column up into the 24
// hours of its days, with as many weeks in view as the tab has room for. What the
// shades go by is picked for both at once.

import { ActivityCell, ActivityDay, ActivityWeek, sumOf } from "./activity";
import {
  fmtCost,
  fmtCostWindow,
  fmtDays,
  fmtInt,
  fmtIntCompact,
} from "./format";
import { escapeHtml, tip } from "./html";
import { KeptHistory } from "./retention";

// The sizes of each map, in px. A square answers to the pointer along with the
// gap around it, so that running across squares does not drop the tooltip
// between them.
const DAY = { square: 10, gap: 3 };
const LABEL_WIDTH = 26; // "Mon" and "Wed" at the labels' 10px type

/** What the map of the year takes across with all of its 53 weeks, in px. */
export const YEAR_MAP_WIDTH = LABEL_WIDTH + 53 * (DAY.square + DAY.gap);

/** The most weeks by the hour in view at once, in a tab some 4,000px wide. */
export const WEEKS_IN_VIEW = 8;

// The sizes of the map by the hour, in px, those of an hour with its gap
// included. The weeks in view share the width of the tab evenly. Another one
// comes into view once that would make an hour larger than the most, unless it
// would then be smaller than the least.
const HOUR = { gap: 2, least: 12, most: 20 };
const WEEK_GAP = 16;

// The names of the rows. The year has every other one, as GitHub does.
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const EVERY_OTHER_WEEKDAY = WEEKDAYS.map((day, i) => (i % 2 === 1 ? day : ""));

/** What the shades of both maps can go by. */
export type Measure = "interactions" | "input" | "output" | "cost";

/** How a measure is taken from a stretch of time, and how it is put in words. */
interface MeasureText {
  name: string;
  /** What it adds up, for the picker's hover. */
  about: string;
  /** The figure of a stretch of time. */
  of(cell: ActivityCell): number;
  /** That figure in words, in full, or rounded where it can run long. */
  say(cell: ActivityCell, rounded?: boolean): string;
  /** An end of a range in the legend, and what follows the range. */
  short(figure: number): string;
  unit: string;
}

const tokens = (kind: "input" | "output") => ({
  of: (cell: ActivityCell) => cell[kind],
  say: (cell: ActivityCell, rounded = false) =>
    rounded && cell[kind] >= 1_000
      ? `${fmtIntCompact(cell[kind])} ${kind} tokens`
      : counted(cell[kind], `${kind} token`),
  short: fmtIntCompact,
  unit: ` ${kind} tokens`,
});

const MEASURES: Record<Measure, MeasureText> = {
  interactions: {
    name: "Interactions",
    about: "How many interactions ended on a day or in an hour.",
    of: (cell) => cell.count,
    say: (cell) => counted(cell.count, "interaction"),
    short: fmtInt,
    unit: " interactions",
  },
  input: {
    name: "Input tokens",
    about:
      "The whole prompt of every request, cache reads and writes included.",
    ...tokens("input"),
  },
  output: {
    name: "Output tokens",
    about: "What the models wrote, thinking included.",
    ...tokens("output"),
  },
  cost: {
    name: "Cost",
    about: "What the interactions cost, as the cost totals count them.",
    of: (cell) => cell.cost.usd,
    say: (cell) => fmtCostWindow(cell.cost),
    short: fmtCost,
    unit: "",
  },
};
const MEASURE_KEYS = Object.keys(MEASURES) as Measure[];

export function isMeasure(value: unknown): value is Measure {
  return MEASURE_KEYS.some((measure) => measure === value);
}

/** Buttons that pick what the shades of both maps go by. */
export function measurePicker(picked: Measure): string {
  const buttons = MEASURE_KEYS.map((measure) => {
    const { name, about } = MEASURES[measure];
    return `<button type="button" aria-pressed="${measure === picked}" data-measure="${measure}"${tip(about)}>${name}</button>`;
  });
  return `<span class="measures" role="group" aria-label="Shade the heat maps by">${buttons.join("")}</span>`;
}

/** The past year by the day, with what the shades stand for apart, for the
 *  heading, and what the year adds up to. Days from before the history that is
 *  `kept` say so. */
export function yearMap(
  days: readonly ActivityDay[],
  kept: KeptHistory | undefined,
  measure: Measure,
): { map: string; key: string; total: string } {
  const ends = shadeEnds(days, measure);
  const date = dateFormat();
  const cell = (day: ActivityDay): string => {
    const on = date.format(day.startMs);
    if (hasAny(day)) {
      return square(kindOf(day, ends, measure), describeDay(day, on, measure));
    }
    if (!kept || day.startMs >= kept.fromMs) {
      return square("s0", `No interactions on record for ${on}`);
    }
    const past =
      `Older than the ${fmtDays(kept.days)} that history is kept for, per ` +
      `Claude Code's cleanupPeriodDays setting.`;
    return square("past", `${on}\n${past}`);
  };
  const map = `<div class="heat-scroll">
          <table class="heat" style="width:${YEAR_MAP_WIDTH}px" aria-label="${MEASURES[measure].name} by day">
            <thead><tr><td></td>${monthLabels(days)}</tr></thead>
            <tbody>${rows(EVERY_OTHER_WEEKDAY, (weekday) => days.filter((_, i) => i % 7 === weekday).map(cell))}</tbody>
          </table>
        </div>`;
  return { map, key: legend(days, ends, measure), total: total(days, measure) };
}

/** What is said of a cost whose interactions are gone. */
export const COST_ONLY = "Cost only (before 1.9.5)";

/** Why it is so, which was not for any setting. */
export const COST_ONLY_REASON =
  "Versions of the speedometer before 1.9.5 dropped interactions after 7 days " +
  "and kept only what they cost.";

/** The weeks by the hour, each under its dates, with what they show and what the
 *  shades stand for apart, for the heading. Hours from before the history at
 *  `fromMs` are fainter, like such days. */
export function hourMap(
  weeks: readonly ActivityWeek[],
  nowMs: number,
  fromMs: number,
  measure: Measure,
): { map: string; key: string } {
  const all = weeks.flatMap((week) => week.hours);
  const ends = shadeEnds(all, measure);
  const date = dateFormat();
  const hours = Array.from({ length: 24 }, (_, hour) => hour);
  const cells = (week: ActivityWeek, weekday: number): string[] => {
    const sunday = new Date(week.startMs);
    const [y, m, d] = [
      sunday.getFullYear(),
      sunday.getMonth(),
      sunday.getDate() + weekday,
    ];
    const day = date.format(new Date(y, m, d));
    return hours.map((hour) => {
      const startMs = new Date(y, m, d, hour).getTime();
      // An hour still to come has no square, like a day still to come.
      if (startMs > nowMs) return "<td></td>";
      if (startMs < fromMs) return `<td class="past"></td>`;
      const { [weekday * 24 + hour]: at } = week.hours;
      if (!hasAny(at)) return `<td class="s0"></td>`;
      const when = `${day}, ${clock(hour)} to ${clock(hour + 1)}`;
      return square(kindOf(at, ends, measure), describe(at, when, measure));
    });
  };
  const names = hours
    .filter((hour) => hour % 3 === 0)
    .map((hour) => `<td colspan="3">${clock(hour).slice(0, 2)}</td>`);
  const { name } = MEASURES[measure];
  const table = (week: ActivityWeek): string =>
    `<div class="week${week.filler ? " filler" : ""}">
          <table class="heat" aria-label="${name} by hour">
            <thead>
              <tr><td></td><td colspan="24">${weekLabel(week, nowMs)}</td></tr>
              <tr><td></td>${names.join("")}</tr>
            </thead>
            <tbody>${rows(WEEKDAYS, (weekday) => cells(week, weekday))}</tbody>
          </table>
        </div>`;
  const map = `<div class="hours">${weeks.map(table).join("")}</div>`;
  // The heading starts by saying that these are interactions.
  const shown = measure === "interactions" ? "By" : `${name} by`;
  return { map, key: `${shown} the hour ${legend(all, ends, measure)}` };
}

/** A map's rows, one for each day of the week, after its name. */
function rows(
  names: readonly string[],
  cellsOf: (weekday: number) => string[],
): string {
  return names
    .map(
      (name, weekday) =>
        `<tr><th scope="row">${name}</th>${cellsOf(weekday).join("")}</tr>`,
    )
    .join("");
}

/** A square, named by its hover text, having none of its own to be read out. The
 *  tooltip takes its text from the name, there being up to 9,000 of these. */
function square(kind: string, hover: string): string {
  const text = escapeHtml(hover);
  return `<td class="${kind}" data-tip aria-label="${text}"></td>`;
}

/** The most that each shade has, from the faintest, but for the last one, which
 *  has the rest. Each takes its even share of the squares with any of the measure
 *  that the fainter ones leave, which is a quarter of them all where no two are
 *  alike. Those with the same figure go to the fainter one, so that hours of one
 *  interaction each do not look busy for being alike, nor one of two for being
 *  the exception. */
function shadeEnds(cells: readonly ActivityCell[], measure: Measure): number[] {
  let left = cells.map(MEASURES[measure].of).filter((figure) => figure > 0);
  left.sort((a, b) => a - b);
  const ends: number[] = [];
  for (let shades = 4; shades > 1 && left.length > 0; shades--) {
    const most = left[Math.ceil(left.length / shades) - 1];
    ends.push(most);
    left = left.filter((figure) => figure > most);
  }
  return ends;
}

/** Whether a stretch of time has anything to show in any of the measures. */
function hasAny(cell: ActivityCell): boolean {
  return cell.cost.lowerBound || MEASURE_KEYS.some((m) => MEASURES[m].of(cell));
}

/** What a square with anything to show looks like: the shade that its figure
 *  takes, or none for a figure of zero, or hollow for one that is not known. */
function kindOf(
  cell: ActivityCell | ActivityDay,
  ends: readonly number[],
  measure: Measure,
): string {
  const figure = MEASURES[measure].of(cell);
  if (figure > 0) return `s${1 + ends.filter((most) => figure > most).length}`;
  return isUnknown(cell, measure) ? "unknown" : "s0";
}

/** Whether a stretch of time had some of the measure and nothing says how much:
 *  what its interactions cost, where no rate prices any of them, and all but
 *  what they cost, where a version before 1.9.5 dropped them. */
function isUnknown(
  cell: ActivityCell | ActivityDay,
  measure: Measure,
): boolean {
  if (MEASURES[measure].of(cell) > 0) return false;
  if (measure === "cost") return cell.cost.lowerBound;
  return "incomplete" in cell && cell.incomplete;
}

/** Hover text for a day that had interactions, or of which only the cost is
 *  left. */
function describeDay(day: ActivityDay, on: string, measure: Measure): string {
  if (!day.incomplete) return describe(day, on, measure);
  return day.count > 0
    ? `${describe(day, on, measure)}\nSome of it is known by cost only. ${COST_ONLY_REASON}`
    : `${fmtCostWindow(day.cost)} on ${on}\n${COST_ONLY_REASON}`;
}

/** Hover text for a stretch of time: how much it had of what is shown, and below
 *  that, how much of the rest. */
function describe(cell: ActivityCell, when: string, measure: Measure): string {
  const rest = MEASURE_KEYS.filter((other) => other !== measure);
  return [
    `${MEASURES[measure].say(cell)} on ${when}`,
    ...rest.map((other) => MEASURES[other].say(cell)),
  ].join("\n");
}

/** A number of something: "No interactions", "1 interaction", "1,949
 *  interactions". */
function counted(n: number, one: string): string {
  return n === 1 ? `1 ${one}` : `${n === 0 ? "No" : fmtInt(n)} ${one}s`;
}

/** What the year adds up to, in full on hover where it is rounded, and since when
 *  where it does not go back to its first week. */
function total(days: readonly ActivityDay[], measure: Measure): string {
  const { of, say } = MEASURES[measure];
  const year = sumOf(days);
  const [text, full] = [say(year, true), say(year)];
  const first = days.findIndex((day) => of(day) > 0);
  let since = "in the past year";
  if (first >= 7) {
    const date = new Date(days[first].startMs).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
    since = `since ${date}`;
  }
  return `<span${text === full ? "" : tip(full)}>${text} ${since}</span>`;
}

/** What names a day in a hover. Built for each drawing, since a formatter keeps
 *  the time zone it was built in, and only once for all of a map's squares,
 *  building one being slow. */
function dateFormat(): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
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

/** A week's dates ("Dec 20 to 26"), with the year where it began in another. */
function weekLabel({ startMs }: ActivityWeek, nowMs: number): string {
  const first = new Date(startMs);
  const last = new Date(first);
  last.setDate(first.getDate() + 6);
  const sameYear = first.getFullYear() === new Date(nowMs).getFullYear();
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: sameYear ? undefined : "numeric",
  }).formatRange(first, last);
}

/** An hour of the day as the list's times have it ("16:00"). */
function clock(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}

/** What the shades stand for, each with its range on hover, after what a hollow
 *  square does where there is one. */
function legend(
  cells: readonly ActivityCell[],
  ends: readonly number[],
  measure: Measure,
): string {
  const unknown = measure === "cost" ? "Unpriced" : COST_ONLY;
  const hollow = cells.some((cell) => isUnknown(cell, measure))
    ? `<span class="heat-key"><i class="unknown"></i> ${unknown}</span> `
    : "";
  const shades = SHADES.map((_, i) => {
    const range = rangeOf(i + 1, ends, measure);
    return `<i class="s${i + 1}"${range ? tip(range) : ""}></i>`;
  });
  return `${hollow}<span class="heat-key">Less <i class="s0"></i>${shades.join("")} More</span>`;
}

/** The figures that a shade stands for, or nothing for one stronger than any
 *  figure here calls for. */
function rangeOf(
  shade: number,
  ends: readonly number[],
  measure: Measure,
): string {
  const { short, unit } = MEASURES[measure];
  // The most of the shade before it, which the first does not have, and its own,
  // which the last does not.
  const above: number | undefined = ends[shade - 2];
  const most: number | undefined = ends[shade - 1];
  if (above === undefined && most === undefined) return "";
  if (measure === "interactions") {
    // Whole numbers, so a range can start with the one after.
    const least = (above ?? 0) + 1;
    if (least === most) return counted(least, "interaction");
    return most === undefined
      ? `${short(least)} or more${unit}`
      : `${short(least)} to ${short(most)}${unit}`;
  }
  if (above === undefined) return `Up to ${short(most)}${unit}`;
  if (most === undefined) return `More than ${short(above)}${unit}`;
  return `${short(above)} to ${short(most)}${unit}`;
}

// The shades of both maps, from less to more: Claude's own orange, fading into the
// page. More is then brighter in a dark theme and deeper in a light one, so that
// the busiest squares stand out most in either. Each step is about as far from the
// next in OKLab, and the first further than that from an empty square. On the
// black or white of a high contrast theme the faintest would hardly show, so there
// they start stronger, and go on past the orange towards the color of the text.
const ORANGE = "#d97757";
const orange = (percent: number, over: string): string =>
  `color-mix(in oklab, ${ORANGE} ${percent}%, var(--vscode-${over}))`;
const SHADES = [44, 62, 81, 100].map((p) => orange(p, "editor-background"));
const HIGH_CONTRAST_SHADES = [
  orange(64, "editor-background"),
  ORANGE,
  orange(75, "foreground"),
  orange(50, "foreground"),
];
const shadesCss = (colors: readonly string[]): string =>
  colors.map((color, i) => `--shade-${i + 1}: ${color};`).join(" ");

// How many weeks are in view, by the width of the tab, from the second on. Each
// comes with the filler that may be in its place, counted from the latest.
const widthOf = (weeks: number, hour: number): number =>
  weeks * (LABEL_WIDTH + 24 * hour) + (weeks - 1) * WEEK_GAP;
const WEEKS_THAT_FIT = Array.from({ length: WEEKS_IN_VIEW - 1 }, (_, i) => {
  const weeks = i + 2;
  const width = Math.max(
    widthOf(weeks - 1, HOUR.most) + 1,
    widthOf(weeks, HOUR.least),
  );
  return `@container (min-width: ${width}px) { .hours { --fit: ${weeks}; } .filler:nth-last-child(${weeks}) { display: block; } }`;
});

// Zero is a neutral gray, so that it reads as nothing rather than as little, and
// a day past the history that is kept a fainter one. A high contrast theme shows
// no gray that faint, so an outline stands for zero there, and nothing for such a
// day.
export const HEAT_MAP_CSS = `
  :root { ${shadesCss(SHADES)} }
  .vscode-high-contrast { ${shadesCss(HIGH_CONTRAST_SHADES)} }
  /* Laid out from the right, whichever way the page reads, so that a tab too
     narrow for all the weeks shows the latest and scrolls to the others, the
     names of the rows staying in view. */
  .heat-scroll { flex: none; direction: rtl; overflow-x: auto; }
  .heat { --square: ${DAY.square}px; --edge: ${DAY.gap / 2}px; direction: ltr; margin-right: auto; border-collapse: separate; border-spacing: 0; table-layout: fixed; font-size: 10px; line-height: var(--square); color: var(--vscode-descriptionForeground); }
  .heat td, .heat th { box-sizing: border-box; height: calc(var(--square) + 2 * var(--edge)); padding: 0; font-weight: normal; text-align: left; white-space: nowrap; }
  .heat tr > :first-child { position: sticky; left: 0; width: ${LABEL_WIDTH}px; background: var(--vscode-editor-background); }
  /* The gap is a border that the square's color stops at. */
  .heat tbody td { border: var(--edge) solid transparent; border-radius: calc(var(--edge) + 2px); background-clip: padding-box; }
  .heat td[data-tip]:hover { outline: 1px solid var(--vscode-foreground); outline-offset: calc(-1 * var(--edge)); }
  /* The weeks in view share the width evenly, and each sizes its squares by its
     share. Fillers show only among them, so that the box scrolls to no more than
     there is. An hour is a whole number of pixels wide, where the browser can
     round, so that no gap comes out wider than another, and the names of the
     days take what that leaves. */
  .hours { --fit: 1; --week: calc((100cqw - (var(--fit) - 1) * ${WEEK_GAP}px) / var(--fit)); --share: calc((var(--week) - ${LABEL_WIDTH}px) / 24); --hour: max(${HOUR.least}px, var(--share)); display: flex; gap: ${WEEK_GAP}px; width: max-content; direction: ltr; }
  @supports (width: round(down, 1px, 1px)) { .hours { --share: round(down, (var(--week) - ${LABEL_WIDTH}px) / 24, 1px); } }
  /* Weeks out of view are not laid out, since doing so for a year of them makes
     resizing the tab lag. They still take the height that they would have. */
  .week { width: var(--week); content-visibility: auto; contain-intrinsic-height: auto calc(2 * 13px + 7 * var(--hour)); }
  .filler { display: none; }
  ${WEEKS_THAT_FIT.join("\n  ")}
  .week .heat { --edge: ${HOUR.gap / 2}px; --square: calc(var(--hour) - 2 * var(--edge)); width: 100%; }
  .week tr > :first-child { width: auto; }
  .week td[colspan="24"] { width: calc(24 * var(--share)); }
  .week thead td { height: 13px; line-height: 13px; }
  .heat-foot { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 2px 16px; margin: 6px 0 0; }
  /* As wide as the longest total, so that what is beside it goes on a line of its
     own for all of the measures or for none. */
  .heat-foot > :first-child { min-width: 20em; }
  .heat-key { display: inline-flex; align-items: center; gap: 3px; vertical-align: top; white-space: nowrap; }
  .heat-key + .heat-key { margin-left: 10px; }
  .heat-key i { width: 10px; height: 10px; border-radius: 2px; }
  .s0 { background-color: color-mix(in oklab, var(--vscode-foreground) 10%, var(--vscode-editor-background)); }
  .past { background-color: color-mix(in oklab, var(--vscode-foreground) 4%, var(--vscode-editor-background)); }
  ${SHADES.map((_, i) => `.s${i + 1} { background-color: var(--shade-${i + 1}); }`).join("\n  ")}
  /* Fainter than any shade, there being weeks on end of these where there are
     any. */
  .unknown { box-shadow: inset 0 0 0 1px var(--shade-1); }
  .vscode-high-contrast .s0 { box-shadow: inset 0 0 0 1px color-mix(in oklab, var(--vscode-contrastBorder) 50%, var(--vscode-editor-background)); }
`;
