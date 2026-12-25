import { Aggregator } from "./aggregator";
import { BillingSource, NO_BILLING_SOURCE } from "./pricing";
import { OtlpReceiver } from "./receiver";
import { SpeedStore } from "./store";
import { AutoModeCheckLog } from "./autoModeChecks";
import { WebSearchLog } from "./webSearches";
import { refreshLocalZone } from "./format";
import { appendToMonth, deleteMonth, filedMonths } from "./history";
import {
  NO_PERIOD,
  PeriodAnswer,
  PeriodQuestion,
  PeriodSource,
  planCleanup,
  settleAnswer,
} from "./retention";
import { Retention } from "./types";

const RETRY_MS = 2500;
const DAY_MS = 24 * 60 * 60 * 1000;
// How often a leader looks whether a day has passed since its last cleanup. The
// clock says so rather than one long timer, which stands still while the machine
// sleeps.
const CLEANUP_CHECK_MS = 60 * 60 * 1000;
// What tells one run of VS Code from the next: the process that every one of its
// windows' extension hosts is a child of. `vscode.env.sessionId` is new in every
// window and after every reload.
const VSCODE_PID = process.ppid;

/**
 * Owns leader election. Exactly one window at a time binds the OTLP port and
 * becomes the leader: it runs the receiver and publishes aggregated state to the
 * shared store. Other windows retry binding periodically, so when the leader
 * window closes (freeing the port) a follower seamlessly takes over, seeding its
 * aggregator from the shared store for continuity.
 *
 * The leader alone also writes the history: the turns that the shared state has
 * no room for (see `./history`), and the cleanup of the months past the period
 * history is kept for (see `./retention`), which it runs on taking the lead and
 * once a day.
 */
export class LeaderManager {
  private receiver: OtlpReceiver | undefined;
  private agg: Aggregator | undefined;
  private timer: NodeJS.Timeout | undefined;
  private cleanupTimer: NodeJS.Timeout | undefined;
  private cleanedMs = 0;
  private retention: Retention = {};
  // The questions on display, so that no cleanup puts one of them again.
  private readonly asking = new Set<string>();
  private leader = false;
  private disposed = false;

  constructor(
    private readonly store: SpeedStore,
    readonly port: number,
    private readonly billing: BillingSource = NO_BILLING_SOURCE,
    private readonly period: PeriodSource = NO_PERIOD,
    private readonly onRoleChange?: (isLeader: boolean) => void
  ) {}

  /** Publish the current snapshot, once the turns it has no room for are in
   *  their months' files. Called without an event too: the daily cost ledger is
   *  derived from the price table, so a change to the rates has to be folded in
   *  and shared out on its own. A no-op in a follower window, which owns no
   *  aggregator. */
  republish(): void {
    if (!this.agg) return;
    const snap = this.agg.snapshot(appendToMonth);
    this.store.write({ ...snap, retention: this.retention });
  }

  isLeader(): boolean {
    return this.leader;
  }

  /**
   * Enter the election. With `contend` false the first attempt waits a retry
   * interval, which is how a window that was following rejoins after a
   * settings change: the window that was leading re-binds first, and the
   * history it flushed on the way out reaches every window before any of them
   * could seed from it.
   */
  async start(contend = true): Promise<void> {
    if (contend) await this.tryBecomeLeader();
    if (!this.leader) this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (this.timer || this.disposed) return;
    this.timer = setInterval(() => {
      if (this.disposed || this.leader) {
        this.clearTimer();
        return;
      }
      void this.tryBecomeLeader().then(() => {
        if (this.leader) this.clearTimer();
      });
    }, RETRY_MS);
  }

  private async tryBecomeLeader(): Promise<void> {
    if (this.disposed || this.leader) return;

    // Readers of its own, which start from the beginning of the web-search and
    // auto mode check records, so that a line the previous leader read but had
    // not yet applied is not lost. They first read at the snapshot written on
    // taking the lead, never on an attempt that fails to bind.
    const agg = new Aggregator(
      this.billing,
      new WebSearchLog(),
      new AutoModeCheckLog()
    );
    // Seed from shared state so history survives a handover.
    const seed = this.store.getSnapshot();
    if (seed) agg.load(seed);

    const receiver = new OtlpReceiver(agg);
    try {
      await receiver.start(this.port);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EADDRINUSE") {
        console.error("[claude-speedometer] receiver error:", err);
      }
      receiver.dispose();
      return; // stay a follower
    }
    // Disposed while the bind was pending, as when a settings change replaces
    // this manager mid-election. Leading now would hold the port for a manager
    // that nothing will dispose again.
    if (this.disposed) {
      receiver.dispose();
      return;
    }

    this.leader = true;
    this.agg = agg;
    this.receiver = receiver;
    this.retention = seed?.retention ?? {};
    agg.on("update", () => this.republish());
    // Publishes once now, so the recomputed daily-cost ledger (and the seeded
    // turns) reach every window immediately, rather than only after the next
    // turn.
    this.cleanUp();
    this.cleanupTimer = setInterval(() => {
      if (Date.now() - this.cleanedMs >= DAY_MS) this.cleanUp();
    }, CLEANUP_CHECK_MS);
    this.onRoleChange?.(true);
  }

  /** Delete the months past the period, ask about any that only a shorter one
   *  would, and publish what is left. */
  private cleanUp(): void {
    if (!this.agg) return;
    this.cleanedMs = Date.now();
    // Which months are this one and the last is told by local time too.
    refreshLocalZone();
    const filed = filedMonths();
    // A folder that cannot be listed may hold anything, so nothing is settled.
    if (filed) {
      const { retention, keepFrom, question } = planCleanup(
        this.retention,
        this.period.current(),
        filed,
        this.agg.months(),
        Date.now(),
        VSCODE_PID
      );
      this.retention = retention;
      if (keepFrom) {
        for (const month of filed) if (month < keepFrom) deleteMonth(month);
        this.agg.keepFrom(keepFrom);
      }
      if (question) void this.ask(question);
    }
    this.republish();
  }

  /** Put a question to the user, and clean up again once it is answered. */
  private async ask(question: PeriodQuestion): Promise<void> {
    const key = `${question.from} to ${question.to}`;
    if (this.asking.has(key)) return;
    this.asking.add(key);
    let answer: PeriodAnswer;
    try {
      answer = await this.period.ask(question);
    } catch {
      return; // the window is going away, which answers nothing
    }
    this.asking.delete(key);
    if (!this.leader) return;
    this.retention = settleAnswer(
      this.retention,
      question,
      answer,
      this.period.current(),
      VSCODE_PID
    );
    this.cleanUp();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    clearInterval(this.cleanupTimer);
    this.receiver?.dispose();
    this.agg?.dispose();
    this.receiver = undefined;
    this.agg = undefined;
    this.leader = false;
  }
}
