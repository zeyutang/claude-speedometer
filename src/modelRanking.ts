// The stats tab's table of models: what each one did over a window, ranked by
// whichever of its figures is picked in the header, with a bar behind each name
// for how the model compares in that one.

import { Activity, ModelActivity, WorkspaceCosts } from "./activity";
import {
  fmtCost,
  fmtCostWindow,
  fmtCount,
  fmtInt,
  fmtIntCompact,
  fmtModel,
  fmtTime,
} from "./format";
import { COST_ONLY, costOnlyTitle, orange } from "./heatMap";
import {
  ROW_INSET,
  escapeHtml,
  inputBreakdown,
  marksOf,
  picker,
  speedCell,
  tip,
} from "./html";

/** What the ranking can go over: the windows of the Cost section, by local days,
 *  and the whole past year. */
export type Period = keyof WorkspaceCosts;

const PERIODS: Record<Period, string> = {
  today: "Today",
  week: "This Week",
  month: "This Month",
  lastMonth: "Last Month",
  year: "Past Year",
};

/** What the models can be ranked by. */
export type Rank =
  | "interactions"
  | "input"
  | "cacheRead"
  | "cacheWrite"
  | "uncached"
  | "cacheHit"
  | "output"
  | "speed"
  | "cost";

/** One of the table's figures, each a column that can rank it. */
interface Figure {
  head: string;
  /** What a click on the header does, for its hover. */
  about: string;
  /** Its column's width in px. */
  width: number;
  /** Whether it shows only in a wide tab, unless it is what ranks the table. */
  wide?: boolean;
  /** The figure, or undefined where it is not known. */
  of(m: ModelActivity): number | undefined;
  /** The figure as its cell has it. */
  show(m: ModelActivity): string;
  /** What the cell says on hover, given all of the window's models, if it has
   *  anything to add. */
  hover(m: ModelActivity, all: readonly ModelActivity[]): string;
  /** What a bar of full length stands for, where the figure cannot be higher.
   *  Otherwise it stands for the highest of the models here. */
  whole?: number;
}

/** One of the parts of Input. Its hover has them all, and a wide tab a column for
 *  each, as in the list of interactions. */
const partOfInput = (
  head: string,
  width: number,
  part: "cacheRead" | "cacheWrite" | "uncached",
  about: string,
): Figure => ({
  head,
  about,
  width,
  wide: true,
  of: (m) => m[part],
  show: (m) => fmtIntCompact(m[part]),
  hover: (m) => exactly(m[part]),
});

// The figures in the order of their columns. The widths are set like those of the
// other tables, each by its worst case at their 12px type, as measured in the macOS
// system font, plus the 12px gutter. The worst case is the header, with the arrow
// that it has while it ranks the table and which takes 11px, but for (1) a speed
// below 1000 ("999.99 tok/s") and (2) a cost below $100,000 behind the mark of a
// lower bound. Counts of tokens are rounded to three significant figures
// ("28.4M"), since those of a model run to ten digits, with the exact one on hover.
// The last column adds the ROW_INSET that its cells keep on the outer side.
const FIGURES: Record<Rank, Figure> = {
  interactions: {
    head: "Interactions",
    about: "Rank by how many interactions ran on each model.",
    width: 94,
    of: (m) => m.count,
    show: (m) => fmtInt(m.count),
    hover: (m, all) => {
      const count = fmtCount(
        all.reduce((sum, { count }) => sum + count, 0),
        "interaction",
      );
      return `${fmtInt(m.count)} of ${count}, in ${fmtCount(m.requests, "request")}`;
    },
  },
  input: {
    head: "Input",
    about:
      "Rank by the whole prompt of every request, cache reads and writes included.",
    width: 54,
    of: (m) => m.input,
    show: (m) => fmtIntCompact(m.input),
    hover: (m) => inputBreakdown(m.requests, m),
  },
  cacheRead: partOfInput(
    "Cache Read",
    94,
    "cacheRead",
    "Rank by the input read from the cache.",
  ),
  cacheWrite: partOfInput(
    "Cache Write",
    96,
    "cacheWrite",
    "Rank by the input written to the cache.",
  ),
  uncached: partOfInput(
    "Uncached",
    84,
    "uncached",
    "Rank by the input neither read from the cache nor written to it.",
  ),
  cacheHit: {
    head: "Cache Hit",
    about: "Rank by the share of the input that was read from the cache.",
    width: 82,
    whole: 1,
    of: (m) => (m.input > 0 ? m.cacheRead / m.input : undefined),
    show: (m) =>
      m.input > 0 ? `${((100 * m.cacheRead) / m.input).toFixed(1)}%` : "-",
    hover: (m) =>
      `${fmtInt(m.cacheRead)} of ${fmtCount(m.input, "input token")} read from the cache`,
  },
  output: {
    head: "Output",
    about: "Rank by what each model wrote, thinking included.",
    width: 66,
    of: (m) => m.output,
    show: (m) => fmtIntCompact(m.output),
    hover: (m) => exactly(m.output),
  },
  speed: {
    head: "Speed",
    about: "Rank by output tokens per second of request time.",
    width: 84,
    of: speedOf,
    show: (m) => speedCell(speedOf(m)),
    hover: (m) =>
      m.requestMs > 0
        ? `${fmtCount(m.timedOutput, "output token")} in ${fmtTime(m.requestMs)} of request time`
        : "",
  },
  cost: {
    head: "Cost",
    about: "Rank by what the interactions cost, as the cost totals count them.",
    width: 80 + ROW_INSET,
    of: (m) => (isUnpriced(m) ? undefined : m.cost.usd),
    show: (m) => (isUnpriced(m) ? "unpriced" : fmtCostWindow(m.cost)),
    hover: (m, all) => {
      if (isUnpriced(m)) {
        return "None of these interactions has ever had a configured rate.";
      }
      if (m.cost.lowerBound) return marksOf(m.cost).join("\n");
      // Of an unknown whole, a share would be a guess.
      if (all.some(({ cost }) => cost.lowerBound)) return "";
      const usd = all.reduce((sum, { cost }) => sum + cost.usd, 0);
      return usd > 0
        ? `${shareOf(m.cost.usd, usd)} of the ${fmtCost(usd)} that all models cost`
        : "";
    },
  },
};
const RANKS = Object.keys(FIGURES) as Rank[];

export function isRank(value: unknown): value is Rank {
  return RANKS.some((rank) => rank === value);
}

export function isPeriod(value: unknown): value is Period {
  return Object.keys(PERIODS).some((period) => period === value);
}

/** The exact count behind a rounded one, or nothing where the two are alike. */
function exactly(n: number): string {
  const exact = fmtInt(n);
  return exact === fmtIntCompact(n) ? "" : exact;
}

/** Output tokens per second of the request time on record, if there is any. */
function speedOf(m: ModelActivity): number | undefined {
  return m.requestMs > 0 ? m.timedOutput / (m.requestMs / 1000) : undefined;
}

/** Whether nothing says what any of a model's interactions cost. */
function isUnpriced({ cost }: ModelActivity): boolean {
  return cost.lowerBound && cost.usd === 0;
}

/** A part of a whole in percent, one that is not nothing never reading 0%. */
function shareOf(part: number, whole: number): string {
  const percent = (100 * part) / whole;
  return percent > 0 && percent < 0.5 ? "<1%" : `${Math.round(percent)}%`;
}

// The least width that Model keeps, which holds "claude-sonnet-5-6" (108px) whole.
// It takes what the figures leave of the table, ellipsizing what overflows, with
// the full id on hover.
const MODEL_MIN_WIDTH = 130;

/** What the table takes across with these figures, in px, at the least. */
const widthOf = (ranks: readonly Rank[]): number =>
  ranks.reduce((sum, rank) => sum + FIGURES[rank].width, MODEL_MIN_WIDTH);

/** The least width of the table in a narrow tab, below which it scrolls sideways
 *  in its box, and with all of its columns. */
export const RANKING_MIN_WIDTH = widthOf(RANKS.filter((r) => !FIGURES[r].wide));
export const RANKING_FULL_WIDTH = widthOf(RANKS);

// The heights of its header and of a row, which put its rows level with those of
// the totals beside it.
const HEAD_HEIGHT = 17;
const ROW_HEIGHT = 20;

/** Buttons that pick the window that the models are ranked over. */
export function periodPicker(picked: Period): string {
  const options = Object.entries(PERIODS) as [Period, string][];
  return picker("period", "Rank the models over", options, picked);
}

/** The models of a window, from the first by `rank` down, and last what the
 *  window cost beyond them, if anything (see {@link Activity.unplaced}). */
export function rankingTable(
  models: readonly ModelActivity[],
  rank: Rank,
  period: Period,
  unplaced: Activity["unplaced"],
): string {
  const rest = unplaced?.[period];
  const hasRest = rest !== undefined && (rest.usd > 0 || rest.lowerBound);
  if (models.length === 0 && !hasRest) {
    const when = PERIODS[period].toLowerCase();
    return `<p class="muted">No interactions ${period === "year" ? "in the " : ""}${when}.</p>`;
  }
  // The column that ranks the table shows in a narrow one as well.
  const classOf = (r: Rank): string =>
    r === rank ? "num ranked" : FIGURES[r].wide ? "num wide" : "num";
  const cells = (text: (r: Rank) => string, hover: (r: Rank) => string) =>
    RANKS.map((r) => {
      const more = hover(r);
      return `<td class="${classOf(r)}"${more ? tip(more) : ""}>${text(r)}</td>`;
    }).join("");

  const { of, whole } = FIGURES[rank];
  const most = whole ?? Math.max(...models.map((m) => of(m) ?? 0));
  const row = (m: ModelActivity): string => {
    const part = most > 0 ? (of(m) ?? 0) / most : 0;
    return `<tr data-key="${escapeHtml(m.key)}">
              <td class="model" style="--part:${(100 * part).toFixed(2)}%"${tip(nameHover(m))}>${escapeHtml(fmtModel(mostFirst(m.ids)[0][0]))}</td>
              ${cells(
                (r) => FIGURES[r].show(m),
                (r) => FIGURES[r].hover(m, models),
              )}
            </tr>`;
  };
  // No model's key has a space in it.
  const restRow = hasRest
    ? `<tr data-key="cost only" class="muted">
              <td${tip(costOnlyTitle("models"))}>${COST_ONLY}</td>
              ${cells(
                (r) => (r === "cost" ? fmtCostWindow(rest) : ""),
                (r) => (r === "cost" ? marksOf(rest).join("\n") : ""),
              )}
            </tr>`
    : "";
  const heads = RANKS.map((r) => {
    const { head, about } = FIGURES[r];
    const sort = r === rank ? ' aria-sort="descending"' : "";
    return `<th class="${classOf(r)}" data-rank="${r}"${sort}${tip(about)}><button type="button">${head}</button></th>`;
  });
  const least = widthOf(RANKS.filter((r) => r === rank || !FIGURES[r].wide));
  return `<div class="table-scroll models-scroll">
          <table class="rows ranking" style="min-width:${least}px">
            <colgroup><col />${RANKS.map((r) => `<col class="${classOf(r)}" style="width:${FIGURES[r].width}px" />`).join("")}</colgroup>
            <thead><tr><th>Model</th>${heads.join("")}</tr></thead>
            <tbody>${ranked(models, of).map(row).join("")}${restRow}</tbody>
          </table>
        </div>`;
}

/** The models from the highest figure down, those without one last. Between two
 *  alike, the one with more interactions comes first. */
function ranked(
  models: readonly ModelActivity[],
  of: Figure["of"],
): ModelActivity[] {
  const figure = (m: ModelActivity): number => of(m) ?? -1;
  return [...models].sort(
    (a, b) =>
      figure(b) - figure(a) || b.count - a.count || (a.key < b.key ? -1 : 1),
  );
}

/** What was counted, each with its count, from the highest down. */
function mostFirst(counts: ReadonlyMap<string, number>): [string, number][] {
  return [...counts].sort((a, b) => b[1] - a[1]);
}

/** Hover text for a model's name: every id that it was reported under, in full,
 *  the one it goes by first, and how many interactions it had at each effort
 *  level, as in "155 interactions at max effort, 8 at high". */
function nameHover({ ids, efforts }: ModelActivity): string {
  const levels = mostFirst(efforts)
    .filter(([, count]) => count > 0)
    .map(([level, count], i) =>
      i === 0
        ? `${fmtCount(count, "interaction")} at ${level} effort`
        : `${fmtInt(count)} at ${level}`,
    );
  return [...mostFirst(ids).map(([id]) => id || "-"), levels.join(", ")]
    .filter(Boolean)
    .join("\n");
}

export const RANKING_CSS = `
  /* Shows every model while they are few, and otherwise six and a half, the cut
     one being the cue that more follow. */
  .models-scroll { max-height: ${HEAD_HEIGHT + 6.5 * ROW_HEIGHT}px; }
  .ranking { line-height: 14px; }
  /* Until the tab is wide enough (see FULL_RANKING_WIDTH). */
  .ranking .wide { display: none; }
  table.ranking th { padding-top: 0; padding-bottom: ${HEAD_HEIGHT - 14}px; }
  table.ranking td { padding-top: ${(ROW_HEIGHT - 14) / 2}px; padding-bottom: ${(ROW_HEIGHT - 14) / 2}px; }
  .ranking th[data-rank] { cursor: pointer; }
  .ranking th[data-rank]:hover, .ranking th.ranked { color: var(--vscode-foreground); }
  /* From the most down. */
  .ranking th.ranked button::before { content: ""; display: inline-block; margin-right: 4px; border: solid transparent; border-width: 4px 3.5px 0; border-top-color: currentColor; vertical-align: 2px; }
  /* The figures that do not rank the table give way to those that do. */
  .ranking td:not(.ranked, :first-child) { color: var(--vscode-descriptionForeground); }
  /* Smaller than the figure before it, it must not make its row the taller. */
  .ranking .unit { line-height: 1; }
  /* Behind the name, from the edge of the row, a bar for how the model compares.
     It is cut to its length rather than sized to it, so that a full one ends
     where the gutter starts. */
  .ranking .model { position: relative; isolation: isolate; }
  .ranking .model::before { content: ""; position: absolute; z-index: -1; inset: 1px 12px 1px 0; clip-path: inset(0 calc(100% - var(--part)) 0 0 round 0 3px 3px 0); background: ${orange(36, "editor-background")}; }
  .vscode-high-contrast .ranking .model::before { background: ${orange(64, "editor-background")}; }
`;
