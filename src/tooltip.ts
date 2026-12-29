import * as vscode from "vscode";
import { BillingService } from "./billing";
import { SpeedStore } from "./store";
import {
  fmtClock,
  fmtCostWindow,
  fmtEffort,
  fmtEndpoint,
  fmtInt,
  fmtModel,
  fmtPricedCost,
  fmtTime,
  fmtTokPerSec,
  fmtZone,
  isFastModeOn,
  refreshLocalZone,
} from "./format";
import { viewOf } from "./types";
import { Zone } from "./zone";

type Row = [string, string];
interface Section {
  title: string;
  rows: Row[];
}

const GAP = "     "; // spacing between the label and value columns
const MIN_VALUE_WIDTH = 12; // keep the value column roomy even for small numbers
const MAX_VALUE_WIDTH = 14; // wider values (e.g. a model id) overflow their own row

/**
 * The overlay shown when hovering the speedometer: a rich Markdown box that
 * pops up just above it. Sections render as monospace code blocks sharing one
 * column layout, so values align across every section. Today starts, and the time
 * is given, in `zone`, as on the stats tab.
 *
 * What it shows changes only with what it reports (a new interaction, rate, day
 * or time zone), never with the time elapsed since: VS Code replaces a hover
 * that is showing whenever the item's tooltip changes, fading the replacement
 * in from transparent, so a value that ticks over between interactions, such
 * as an "x ago" hint, makes the open overlay blink at every rebuild.
 */
export function buildTooltip(
  store: SpeedStore,
  billing: BillingService,
  zone: Zone
): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  // A trusted MarkdownString that carries interactive command links makes VS Code
  // render the status-bar hover as an interactive popup: the cursor can move into
  // it and it lingers, instead of a passive tooltip that vanishes on mouse-out.
  // (The status-bar item also carries a `command`, which the hover requires to
  // fire; see microsoft/vscode#75909.) Without interactive content, no amount of
  // trust makes the hover sticky, so the action row near the end is what enables it.
  md.isTrusted = true;
  md.supportThemeIcons = true;
  refreshLocalZone();
  const now = Date.now();

  const latest = store.getLatest();
  if (!latest) {
    md.appendMarkdown(
      "**Claude Code Speedometer**\n\nWaiting for the next Claude Code interaction…"
    );
    return md;
  }

  const v = viewOf(latest, now, billing.prices());
  const cw = store.getCostWindows(now, zone);

  const L: string[] = [];
  L.push("**Claude Code · Latest Interaction**");
  L.push("");
  L.push(`## ${fmtTokPerSec(v.totalTokPerSec)} tok/s`);
  // The timestamp sits on its own line below the headline rather than beside
  // the title: as plain body text it wraps if it must, whereas on the title
  // line it set a minimum width that stretched the whole popup. It is the clock
  // time alone, with no "x ago" hint (see above).
  L.push("");
  L.push(fmtClock(v.lastMs, now, zone));

  const sections: Section[] = [
    {
      title: "Model",
      rows: [
        ["Model", fmtModel(v.model)],
        // Endpoint row appears only for a turn Claude Code could not price
        // itself, where which endpoint served it is what decides the cost below.
        ...(v.costBasis === "local"
          ? [["Endpoint", fmtEndpoint(v.endpoint)] as Row]
          : []),
        // Effort row appears only when the model reports an effort setting.
        ...(v.effort ? [["Effort", fmtEffort(v.effort)] as Row] : []),
        // Fast Mode row appears only when the model supports it and it is on.
        ...(isFastModeOn(v.speed) ? [["Fast Mode", "On"] as Row] : []),
      ],
    },
    {
      title: "Tokens",
      rows: [
        ["Uncached Input", fmtInt(v.inputTokens)],
        ["Output", fmtInt(v.outputTokens)],
        ["Cache Write", fmtInt(v.cacheCreationTokens)],
        ["Cache Read", fmtInt(v.cacheReadTokens)],
      ],
    },
    {
      title: "Timing",
      rows: [
        ["Total Request Time", fmtTime(v.totalMs)],
        ["API Requests", String(v.requests)],
      ],
    },
    {
      title: "Cost (estimated)",
      rows: [
        ["Latest Interaction", fmtPricedCost(v.cost)],
        [`Today (${fmtZone(zone, now)})`, fmtCostWindow(cw.today)],
      ],
    },
  ];

  // One shared right edge across every section's key/value block. A value wider than
  // MAX_VALUE_WIDTH (e.g. a model id) is an outlier: it does not widen the shared
  // column, so the numeric rows stay compact, yet it still right-aligns to the same edge
  // by borrowing the room left free by its short key.
  const allRows = sections.flatMap((s) => s.rows);
  const kw = Math.max(...allRows.map((r) => r[0].length));
  const vw = Math.max(
    MIN_VALUE_WIDTH,
    ...allRows.map((r) => r[1].length).filter((n) => n <= MAX_VALUE_WIDTH)
  );
  const rightEdge = kw + GAP.length + vw; // column where every value's last char lands

  for (const s of sections) {
    L.push("", "---", "");
    L.push(`**${s.title}**`);
    const body = s.rows
      .map(([k, val]) => {
        // Right-align the value to the shared edge. Normal rows keep at least a full GAP;
        // a wide value (e.g. a model id) eats into that gap. One too wide to fit even
        // against its key keeps a single GAP and overflows on its own row.
        const pad = rightEdge - k.length - val.length;
        return pad >= 1 ? `${k}${" ".repeat(pad)}${val}` : `${k}${GAP}${val}`;
      })
      .join("\n");
    L.push("```text\n" + body + "\n```");
  }

  // Action row of command links. Beyond being useful shortcuts, these interactive
  // elements are what make the hover sticky (see the isTrusted note at the top).
  L.push("", "---", "");
  L.push(
    `[$(graph) Open stats tab](command:claudeSpeedometer.togglePanel)` +
      ` · ` +
      `[$(gear) Configure telemetry](command:claudeSpeedometer.configureTelemetry)`
  );

  md.appendMarkdown(L.join("\n"));
  return md;
}
