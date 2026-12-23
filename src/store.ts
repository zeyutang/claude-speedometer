import { EventEmitter } from "events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { sweepDeadPidFiles, writeFileAtomic } from "./pidFiles";
import {
  CostWindows,
  Snapshot,
  Turn,
  costWindows,
  selectLatest,
  selectRecent,
  splitsFromTurns,
} from "./types";

// A stable, user-visible location shared by every VS Code window. (os.tmpdir()
// can differ between the extension host and a terminal on macOS, so we avoid it.)
const DIR = path.join(os.homedir(), ".claude-speedometer");
const FILE = path.join(DIR, "state.json");
const BASENAME = "state.json";
// The temporary files `writeFileAtomic` renames into place, by writer pid.
const TEMP_NAME = /^state\.json\.(\d+)\.tmp$/;

/**
 * Machine-wide shared state, persisted to a single small file (bounded to the
 * most recent turns). The leader window writes it atomically; every window reads
 * and watches it, so all windows render the same speedometer.
 */
export class SpeedStore extends EventEmitter {
  private current: Snapshot | undefined;
  private watcher: fs.FSWatcher | undefined;
  private debounce: NodeJS.Timeout | undefined;

  constructor() {
    super();
    this.current = this.readFile();
  }

  static filePath(): string {
    return FILE;
  }

  /** Begin watching the shared file; emits "update" on external changes. */
  startWatching(): void {
    try {
      fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    } catch {
      /* ignore */
    }
    // Reclaim what a window that crashed mid-write left behind.
    sweepDeadPidFiles(DIR, TEMP_NAME);
    try {
      this.watcher = fs.watch(DIR, (_event, filename) => {
        // Ignore the leader's temp files; only react to the state file itself.
        if (filename && filename !== BASENAME) return;
        if (this.debounce) clearTimeout(this.debounce);
        this.debounce = setTimeout(() => {
          const snap = this.readFile();
          if (snap) {
            this.current = snap;
            this.emit("update");
          }
        }, 80);
      });
    } catch {
      /* watching unavailable: leader still updates its own UI via write() */
    }
  }

  /** Leader-only: publish a new snapshot atomically and update local UI. */
  write(snap: Snapshot): void {
    try {
      fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
      // Readable by this account alone, like the relays: it names every
      // project directory and session the receiver has seen.
      writeFileAtomic(FILE, JSON.stringify(snap), 0o600);
      this.current = snap;
      this.emit("update");
    } catch {
      /* best-effort */
    }
  }

  getSnapshot(): Snapshot | undefined {
    return this.current;
  }

  getLatest(): Turn | undefined {
    return selectLatest(this.current?.turns ?? [], this.current?.displayId);
  }

  getRecent(limit: number): Turn[] {
    return selectRecent(this.current?.turns ?? [], limit);
  }

  /** Cost summed over today / this week (from Sunday) / this month / last
   *  month, in USD, with days starting at midnight in `zone`. */
  getCostWindows(nowMs: number, zone: "utc" | "local"): CostWindows {
    return costWindows(this.current, nowMs, zone);
  }

  private readFile(): Snapshot | undefined {
    try {
      const snap = JSON.parse(fs.readFileSync(FILE, "utf8")) as Snapshot;
      // A window still on a build that keeps no day splits may be leading.
      snap.daySplits ??= splitsFromTurns(snap);
      return snap;
    } catch {
      return undefined;
    }
  }

  dispose(): void {
    if (this.debounce) clearTimeout(this.debounce);
    this.watcher?.close();
    this.watcher = undefined;
  }
}
