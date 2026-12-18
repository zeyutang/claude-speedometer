import { Aggregator } from "./aggregator";
import { BillingSource, NO_BILLING_SOURCE } from "./pricing";
import { OtlpReceiver } from "./receiver";
import { SpeedStore } from "./store";
import { AutoModeCheckLog } from "./autoModeChecks";
import { WebSearchLog } from "./webSearches";

const RETRY_MS = 2500;

/**
 * Owns leader election. Exactly one window at a time binds the OTLP port and
 * becomes the leader: it runs the receiver and publishes aggregated state to the
 * shared store. Other windows retry binding periodically, so when the leader
 * window closes (freeing the port) a follower seamlessly takes over, seeding its
 * aggregator from the shared store for continuity.
 */
export class LeaderManager {
  private receiver: OtlpReceiver | undefined;
  private agg: Aggregator | undefined;
  private timer: NodeJS.Timeout | undefined;
  private leader = false;
  private disposed = false;

  constructor(
    private readonly store: SpeedStore,
    readonly port: number,
    readonly retentionDays = 7,
    private readonly billing: BillingSource = NO_BILLING_SOURCE,
    private readonly onRoleChange?: (isLeader: boolean) => void
  ) {}

  /** Re-publish the current snapshot without waiting for an event. The daily
   *  cost ledger is derived from the price table, so a change to the rates has
   *  to be folded in and shared out on its own. A no-op in a follower window,
   *  which owns no aggregator. */
  republish(): void {
    if (this.agg) this.store.write(this.agg.snapshot());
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
      this.retentionDays,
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
    agg.on("update", () => this.store.write(agg.snapshot()));
    // Publish once now so the recomputed daily-cost ledger (and the seeded turns)
    // reach every window immediately, rather than only after the next turn.
    this.store.write(agg.snapshot());
    this.onRoleChange?.(true);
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
    this.receiver?.dispose();
    this.agg?.dispose();
    this.receiver = undefined;
    this.agg = undefined;
    this.leader = false;
  }
}
