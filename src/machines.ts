// The other machines whose usage is counted with this one's. Each folder in
// `~/.claude-speedometer/machines/` holds a copy of another machine's
// `~/.claude-speedometer/`, under that machine's name. What puts a copy there and
// keeps it current is not this extension, which only reads it.
//
// The machines are added up where totals and rows are read (see `SpeedStore`),
// never in the shared state: that is seeded into the next leader and published
// again as this machine's own, and each machine would get its usage back inside
// the copy of another's.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  CostLedger,
  CostWindow,
  CostWindows,
  DaySplit,
  ROUNDING_USD,
  Snapshot,
  bankedSplits,
  splitTotal,
  splitsFromTurns,
  subtractSplit,
  turnKey,
} from "./types";

const MACHINES_DIR = path.join(os.homedir(), ".claude-speedometer", "machines");

/** Another machine, as its copy here has it. */
export interface Machine {
  /** The name of its folder. */
  name: string;
  snap: Snapshot;
  /** Where its copy has the turns that its state no longer lists (see
   *  `./history`). */
  historyDir: string;
}

/** The snapshot in a state file, this machine's or another's, or undefined where
 *  the file holds none. Throws where it cannot be read. */
export function readSnapshot(file: string): Snapshot | undefined {
  const text = fs.readFileSync(file, "utf8");
  try {
    const snap = JSON.parse(text) as Snapshot;
    if (!Array.isArray(snap.turns)) return undefined;
    // Whatever wrote it may still be on a build that keeps no day splits.
    snap.daySplits ??= splitsFromTurns(snap);
    return snap;
  } catch {
    return undefined;
  }
}

/** Reads the other machines' files, and again whatever changes in them. */
export class OtherMachines {
  // By folder name, what the file looked like when last read, and the last
  // snapshot that could be read from it.
  private files = new Map<string, { stamp: string; snap?: Snapshot }>();

  list(): Machine[] {
    return [...this.files]
      .flatMap(([name, { snap }]) => {
        const historyDir = path.join(MACHINES_DIR, name, "history");
        return snap ? [{ name, snap, historyDir }] : [];
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Read what is new or has changed since the last call, and forget a folder
   *  that is gone. Returns whether that changed anything. A file that cannot be
   *  read, as while it is being replaced, leaves its machine as it was. */
  refresh(): boolean {
    let names: string[];
    try {
      names = fs.readdirSync(MACHINES_DIR);
    } catch (err) {
      // Not listed for now, or without any machine.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return false;
      names = [];
    }
    const before = this.files;
    this.files = new Map();
    let changed = false;
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const file = path.join(MACHINES_DIR, name, "state.json");
      let known = before.get(name);
      try {
        const stamp = stampOf(file);
        if (stamp !== known?.stamp) {
          const snap = readSnapshot(file);
          known = { stamp, snap: snap ?? known?.snap };
          if (snap) changed = true;
        }
      } catch {
        /* no such file, or none that can be read for now */
      }
      if (known) this.files.set(name, known);
    }
    for (const [name, { snap }] of before) {
      if (snap && !this.files.has(name)) changed = true;
    }
    return changed;
  }
}

/** What changes with a file's content, taken before the file is read, so that a
 *  change in between shows at the next look. */
export function stampOf(file: string): string {
  const { ino, size, mtimeMs, ctimeMs } = fs.statSync(file);
  return [ino, size, mtimeMs, ctimeMs].join(" ");
}

/**
 * The cost ledgers of several files, each less what another of them holds too,
 * so that adding them up counts all usage once. Files share usage where one
 * began as a copy of the other, or is one that lags behind. It is known by:
 *
 * - The interactions both list, by their key. Each counts in the file where it
 *   ended later, the other having been copied while it ran, or else in the first.
 * - A quarter hour of a day with the same figure in both, or a whole day where
 *   either has no split for it, which covers what a file no longer lists. It
 *   counts in the first.
 *
 * Figures alone would miss the quarter hour a copy was taken in, once another
 * interaction has ended in it in one of the files.
 */
export function withoutRepeats(files: readonly Snapshot[]): CostLedger[] {
  const latest = new Map<string, { file: Snapshot; lastMs: number }>();
  for (const file of files) {
    for (const t of file.turns) {
      const key = turnKey(t);
      const other = latest.get(key);
      if (other && other.lastMs >= t.lastMs) continue;
      latest.set(key, { file, lastMs: t.lastMs });
    }
  }
  const ledgers = files.map((file) => new Ledger(file));
  return files.map((file, i) => {
    const elsewhere = bankedSplits(
      file.turns.filter((t) => latest.get(turnKey(t))?.file !== file),
    );
    return ledgers[i].without(elsewhere, ledgers.slice(0, i));
  });
}

const NOTHING: DaySplit = { usd: {}, unpriced: [] };

/** One file's cost ledger, for comparing with others'. */
class Ledger {
  private readonly daily: Record<string, number>;
  private readonly marked: Set<string>;
  private readonly splits: Record<string, DaySplit>;

  constructor(snap: Snapshot) {
    this.daily = snap.dailyCost ?? {};
    this.marked = new Set(snap.unpricedDays);
    this.splits = snap.daySplits ?? {};
  }

  /** The ledger less `turns`, counted by day, and less what it has the same
   *  figure for as one of `others`. */
  without(turns: Map<string, DaySplit>, others: readonly Ledger[]): CostLedger {
    const dailyCost: Record<string, number> = {};
    const unpricedDays: string[] = [];
    const daySplits: Record<string, DaySplit> = {};
    for (const day of new Set([...Object.keys(this.daily), ...this.marked])) {
      const usd = this.daily[day] ?? 0;
      const split = this.splits[day];
      const same = others.find((other) => other.hasSameDay(this, day));
      if (same) {
        // The same spend, though perhaps with an unpriced interaction more.
        if (!this.marked.has(day) || same.marked.has(day)) continue;
        unpricedDays.push(day);
        if (split) daySplits[day] = { ...split, usd: {} };
        continue;
      }
      const part = turns.get(day) ?? NOTHING;
      if (!split) {
        const left = usd - splitTotal(part);
        if (left > ROUNDING_USD) dailyCost[day] = left;
        if (this.marked.has(day)) unpricedDays.push(day);
        continue;
      }
      const rest = subtractSplit(split, part);
      for (const slot of new Set([
        ...Object.keys(rest.usd),
        ...rest.unpriced,
      ])) {
        const twin = others.find((other) => other.hasSameSlot(this, day, slot));
        if (!twin) continue;
        delete rest.usd[slot];
        if (twin.splits[day].unpriced.includes(slot)) {
          rest.unpriced = rest.unpriced.filter((s) => s !== slot);
        }
      }
      // The day as recorded, less what was taken out of it.
      const left = splitTotal(rest);
      if (left > 0) dailyCost[day] = usd - (splitTotal(split) - left);
      if (rest.unpriced.length > 0) unpricedDays.push(day);
      daySplits[day] = rest;
    }
    return { dailyCost, unpricedDays, daySplits };
  }

  /** Whether a day comes to the same in both, where only its figure can tell. */
  private hasSameDay(other: Ledger, day: string): boolean {
    if (this.splits[day] && other.splits[day]) return false;
    if (!(day in this.daily) && !this.marked.has(day)) return false;
    return isSame(this.daily[day], other.daily[day]);
  }

  private hasSameSlot(other: Ledger, day: string, slot: string): boolean {
    const split = this.splits[day];
    if (!split) return false;
    if (!(slot in split.usd) && !split.unpriced.includes(slot)) return false;
    return isSame(split.usd[slot], other.splits[day].usd[slot]);
  }
}

function isSame(a = 0, b = 0): boolean {
  return Math.abs(a - b) <= ROUNDING_USD;
}

/** Several machines' windows as one: each total is their sum, and a lower bound
 *  or approximate if any part of it is. */
export function addWindows(parts: readonly CostWindows[]): CostWindows {
  const add = (key: keyof CostWindows): CostWindow => ({
    usd: parts.reduce((usd, part) => usd + part[key].usd, 0),
    lowerBound: parts.some((part) => part[key].lowerBound),
    approximate: parts.some((part) => part[key].approximate),
  });
  return {
    today: add("today"),
    week: add("week"),
    month: add("month"),
    lastMonth: add("lastMonth"),
  };
}
