import { EventEmitter } from "events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { FiledTurns } from "./history";
import { sweepDeadPidFiles, writeFileAtomic } from "./pidFiles";
import { firstMonthKept } from "./retention";
import {
  OtherMachines,
  addWindows,
  readSnapshot,
  withoutRepeats,
} from "./machines";
import {
  CostLedger,
  CostWindows,
  Snapshot,
  Turn,
  costWindows,
  rowKey,
  selectLatest,
  utcMonthKey,
} from "./types";
import { Zone } from "./zone";

// A stable, user-visible location shared by every VS Code window. (os.tmpdir()
// can differ between the extension host and a terminal on macOS, so we avoid it.)
const DIR = path.join(os.homedir(), ".claude-speedometer");
const FILE = path.join(DIR, "state.json");
const BASENAME = "state.json";
// The temporary files `writeFileAtomic` renames into place, by writer pid.
const TEMP_NAME = /^state\.json\.(\d+)\.tmp$/;
// How often to look for changes in the other machines' files. The watcher below
// reports none inside a subfolder, and looking also finds a folder that appears
// later, or that is a link to one elsewhere.
const MACHINES_POLL_MS = 2000;

/** A turn as listed, with the machine it ran on where that is another one, and
 *  whether it was read from its month's file (see `./history`). */
export type ListedTurn = Turn & { machine?: string; filed?: boolean };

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
 * `./machines`), which only {@link getCosts}, {@link getCostWindows},
 * {@link getDailyCosts} and {@link getTurns} count in. {@link getSnapshot} and
 * {@link getLatest} stay this machine's own.
 */
export class SpeedStore extends EventEmitter {
  private current: Snapshot | undefined;
  private watcher: fs.FSWatcher | undefined;
  private debounce: NodeJS.Timeout | undefined;
  private readonly machines = new OtherMachines();
  private machinesTimer: NodeJS.Timeout | undefined;
  private readonly filed = new FiledTurns();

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

  /** The turns of all machines that ended at `sinceMs` or later, in no order,
   *  with those that have left the state read from their months' files. One that
   *  two files list counts once, as it ended last. Those of another machine go
   *  with the month that they ended in, as this one's do, though its copy here is
   *  not cleaned up. */
  getTurns(sinceMs: number): ListedTurn[] {
    const rows = new Map<string, ListedTurn>();
    const add = (turns: ListedTurn[], fromMs: number): void => {
      for (const t of turns) {
        if (!(t.lastMs >= fromMs)) continue;
        const key = rowKey(t);
        const known = rows.get(key);
        if (!known || known.lastMs < t.lastMs) rows.set(key, t);
      }
    };
    // The state first, so that a turn also in its month's file, as when a leader
    // crashed between the two writes, stands as the one that can still change.
    add(this.current?.turns ?? [], sinceMs);
    add(this.filed.since(utcMonthKey(sinceMs)), sinceMs);
    const days = this.current?.retention?.days;
    const month = days === undefined ? "" : firstMonthKept(days, Date.now());
    const keptMs = Math.max(sinceMs, Date.parse(month) || 0);
    for (const { name, snap, historyDir } of this.machines.list()) {
      const turns = snap.turns.map((t) => ({ ...t, machine: name }));
      add(turns, keptMs);
      add(this.filed.since(utcMonthKey(keptMs), historyDir, name), keptMs);
    }
    return [...rows.values()];
  }

  /** The other machines that are counted in, and how far each one's file goes. */
  getMachines(): { name: string; updatedMs: number }[] {
    return this.machines
      .list()
      .map(({ name, snap }) => ({ name, updatedMs: snap.updatedMs }));
  }

  /** What each machine adds to the cost windows, this one first. */
  getCosts(nowMs: number, zone: Zone): MachineCosts[] {
    return this.ledgers().map(({ machine, ledger }) => ({
      machine,
      windows: costWindows(ledger, nowMs, zone),
    }));
  }

  /** Cost of all machines by UTC day, keyed as `Snapshot.dailyCost` is. */
  getDailyCosts(): Map<string, number> {
    const daily = new Map<string, number>();
    for (const { ledger } of this.ledgers()) {
      for (const [day, usd] of Object.entries(ledger?.dailyCost ?? {})) {
        daily.set(day, (daily.get(day) ?? 0) + usd);
      }
    }
    return daily;
  }

  /** Each machine's cost ledger, this one's first, each less what another of
   *  them holds too. */
  private ledgers(): { machine?: string; ledger?: CostLedger }[] {
    const others = this.machines.list();
    if (others.length === 0) return [{ ledger: this.current }];
    const own = this.current ?? { version: 0, updatedMs: 0, turns: [] };
    const ledgers = withoutRepeats([own, ...others.map(({ snap }) => snap)]);
    return ledgers.map((ledger, i) => ({
      machine: others[i - 1]?.name,
      ledger,
    }));
  }

  /** Cost of all machines summed over today / this week (from Sunday) / this
   *  month / last month, in USD, with days starting at midnight in `zone`. */
  getCostWindows(nowMs: number, zone: Zone): CostWindows {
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
