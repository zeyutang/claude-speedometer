// The turns that have left the shared state, which keeps only the newest, in
// `~/.claude-speedometer/history/`: a file of JSON lines for each UTC month,
// `2026-12.jsonl`, with a line for each turn that ended in it, as the state held
// it. Only the leader writes here, and it only ever appends, until a cleanup
// deletes a month whole (see `./retention`).
//
// Turns are appended first, and the state published without them second. A crash
// in between leaves them in both, so the next leader files them again, perhaps
// with requests that came in since. A reader of a month therefore counts a turn
// once (see `readMonth`).
//
// Any window can read here, and the copies of other machines' folders have the
// same files (see `./machines`).

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { stampOf } from "./machines";
import { Turn, rowKey } from "./types";

const HISTORY_DIR = path.join(os.homedir(), ".claude-speedometer", "history");
const MONTH_NAME = /^(\d{4}-(?:0[1-9]|1[0-2]))\.jsonl$/;
const NEWLINE = 0x0a;

function fileOf(month: string, dir = HISTORY_DIR): string {
  return path.join(dir, `${month}.jsonl`);
}

/** Append turns to the file of the month they ended in. Returns false where not
 *  all of them are known to be on disk, for the caller to keep them and try
 *  again. */
export function appendToMonth(month: string, turns: readonly Turn[]): boolean {
  let fd: number | undefined;
  try {
    fs.mkdirSync(HISTORY_DIR, { recursive: true, mode: 0o700 });
    // Readable by this account alone, like the state the turns come from.
    fd = fs.openSync(fileOf(month), "a+", 0o600);
    // An append cut short, as by a full disk, leaves part of a line behind.
    // That line is ended first, or the next turn would be lost along with it.
    const start = endsMidLine(fd) ? "\n" : "";
    const lines = turns.map((t) => `${JSON.stringify(t)}\n`).join("");
    fs.writeFileSync(fd, start + lines);
    // On disk before the state that no longer has them can be.
    fs.fsyncSync(fd);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function endsMidLine(fd: number): boolean {
  const { size } = fs.fstatSync(fd);
  if (size === 0) return false;
  const last = Buffer.alloc(1);
  fs.readSync(fd, last, 0, 1, size - 1);
  return last[0] !== NEWLINE;
}

/** The months that have a file, or undefined where that cannot be told. */
export function filedMonths(dir = HISTORY_DIR): string[] | undefined {
  try {
    return fs
      .readdirSync(dir)
      .flatMap((name) => MONTH_NAME.exec(name)?.[1] ?? []);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
  }
}

/** Delete a month's file. One that cannot be deleted stays for the next cleanup
 *  to try again. */
export function deleteMonth(month: string): void {
  try {
    fs.rmSync(fileOf(month), { force: true });
  } catch {
    /* left as it is */
  }
}

/** The turns in one month's file, in the order filed. Of a turn filed twice, by
 *  its key and start, the one that ended later stands, or the one filed last
 *  where both ended together, which is the one its day's cost counts. A line
 *  that is not a whole turn, as an append cut short leaves one, is passed
 *  over. */
export function readMonth(file: string): Turn[] {
  const turns = new Map<string, Turn>();
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    let t: Turn;
    try {
      t = JSON.parse(line) as Turn;
    } catch {
      continue;
    }
    const key = rowKey(t);
    const filed = turns.get(key);
    if (!filed || t.lastMs >= filed.lastMs) turns.set(key, t);
  }
  return [...turns.values()];
}

/** A turn read from its month's file, with the machine it ran on where that is
 *  another one. Its cost is settled, being what the day it ended on counts it at
 *  whatever a rate has changed to since. */
export type FiledTurn = Turn & { filed: true; machine?: string };

/** Reads months' files, and again whatever changes in them. */
export class FiledTurns {
  // By path, what a file looked like when last read, and its turns.
  private files = new Map<string, { stamp: string; turns: FiledTurn[] }>();

  /** The turns filed for `month` and later ones, in this machine's history or in
   *  the copy of another's in `dir`. */
  since(month: string, dir?: string, machine?: string): FiledTurn[] {
    return (filedMonths(dir) ?? [])
      .filter((filed) => filed >= month)
      .flatMap((filed) => this.read(fileOf(filed, dir), machine));
  }

  /** A file that cannot be read, as while a copy of it is being replaced, has
   *  the turns it was last read with. */
  private read(file: string, machine?: string): FiledTurn[] {
    const known = this.files.get(file);
    try {
      const stamp = stampOf(file);
      if (stamp === known?.stamp) return known.turns;
      const turns = readMonth(file).map((t) => settled(t, machine));
      this.files.set(file, { stamp, turns });
      return turns;
    } catch {
      return known?.turns ?? [];
    }
  }
}

/** A filed turn without the counts of each request, which take most of its size
 *  and only price or correct a turn that can still change. */
function settled(t: Turn, machine?: string): FiledTurn {
  const { requestTokens: _, searchRequests: __, ...rest } = t;
  return { ...rest, filed: true, machine };
}
