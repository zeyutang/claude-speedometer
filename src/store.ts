import { EventEmitter } from "events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { sweepDeadPidFiles, writeFileAtomic } from "./pidFiles";
import {
  OtherMachines,
  addWindows,
  readSnapshot,
  withoutRepeats,
} from "./machines";
import {
  CostWindows,
  Snapshot,
  Turn,
  costWindows,
  selectLatest,
  selectRecent,
  turnKey,
} from "./types";

// A stable, user-visible location shared by every VS Code window. (os.tmpdir()
// can differ between the extension host and a terminal on macOS, so we avoid it.)
const DIR = path.join(os.homedir(), ".claude-speedometer");
const FILE = path.join(DIR, "state.json");
const BASENAME = "state.json";
// The temporary files `writeFileAtomic` renames into place, by writer pid.
const TEMP_NAME = /^state\.json\.(\d+)\.tmp$/;
const DAY_MS = 24 * 60 * 60 * 1000;
// How often to look for changes in the other machines' files. The watcher below
// reports none inside a subfolder, and looking also finds a folder that appears
// later, or that is a link to one elsewhere.
const MACHINES_POLL_MS = 2000;

/** A turn as listed, with the machine it ran on where that is another one. */
export type ListedTurn = Turn & { machine?: string };

/** What one machine adds to each cost window. */
export interface MachineCosts {
  /** Undefined for this machine. */
  machine?: string;
  windows: CostWindows;
}

/**
 * Machine-wide shared state, persisted to a single small file (bounded to the
 * most recent turns). The leader window writes it atomically; every window reads
 * and watches it, so all windows render the same speedometer.
 *
 * Beside it, every window reads the files of the other machines (see
 * `./machines`), which only {@link getCosts}, {@link getCostWindows} and
 * {@link getRecent} count in. {@link getSnapshot} and {@link getLatest} stay
 * this machine's own.
 */
export class SpeedStore extends EventEmitter {
  private current: Snapshot | undefined;
  private watcher: fs.FSWatcher | undefined;
  private debounce: NodeJS.Timeout | undefined;
  private readonly machines = new OtherMachines();
  private machinesTimer: NodeJS.Timeout | undefined;

  constructor() {
    super();
    this.current = this.readFile();
    this.machines.refresh();
  }

  static filePath(): string {
    return FILE;
  }

  /** Begin watching the shared file, and looking into the other machines'
   *  folders; emits "update" on external changes. */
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
    this.machinesTimer = setInterval(() => {
      if (this.machines.refresh()) this.emit("update");
    }, MACHINES_POLL_MS);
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

  /** The latest turns of all machines, newest first. One that two files list
   *  counts once, as it ended last. Those of another machine go once they are
   *  older than history is kept for, since its copy here is not cleaned up. */
  getRecent(limit: number): ListedTurn[] {
    const rows = new Map<string, ListedTurn>();
    for (const t of this.current?.turns ?? []) rows.set(turnKey(t), t);
    const days = this.current?.retention?.days ?? Infinity;
    const since = Date.now() - days * DAY_MS;
    for (const { name, snap } of this.machines.list()) {
      for (const t of snap.turns) {
        const key = turnKey(t);
        const known = rows.get(key);
        if (t.lastMs < since || (known && known.lastMs >= t.lastMs)) continue;
        rows.set(key, { ...t, machine: name });
      }
    }
    return selectRecent([...rows.values()], limit);
  }

  /** The other machines that are counted in, and how far each one's file goes. */
  getMachines(): { name: string; updatedMs: number }[] {
    return this.machines
      .list()
      .map(({ name, snap }) => ({ name, updatedMs: snap.updatedMs }));
  }

  /** What each machine adds to the cost windows, this one first. */
  getCosts(nowMs: number, zone: "utc" | "local"): MachineCosts[] {
    const others = this.machines.list();
    if (others.length === 0) {
      return [{ windows: costWindows(this.current, nowMs, zone) }];
    }
    const own = this.current ?? { version: 0, updatedMs: 0, turns: [] };
    const ledgers = withoutRepeats([own, ...others.map(({ snap }) => snap)]);
    return ledgers.map((ledger, i) => ({
      machine: others[i - 1]?.name,
      windows: costWindows(ledger, nowMs, zone),
    }));
  }

  /** Cost of all machines summed over today / this week (from Sunday) / this
   *  month / last month, in USD, with days starting at midnight in `zone`. */
  getCostWindows(nowMs: number, zone: "utc" | "local"): CostWindows {
    return addWindows(this.getCosts(nowMs, zone).map((part) => part.windows));
  }

  private readFile(): Snapshot | undefined {
    try {
      return readSnapshot(FILE);
    } catch {
      return undefined;
    }
  }

  dispose(): void {
    clearInterval(this.machinesTimer);
    if (this.debounce) clearTimeout(this.debounce);
    this.watcher?.close();
    this.watcher = undefined;
  }
}
