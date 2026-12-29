import * as vscode from "vscode";
import { BillingService } from "./billing";
import { SpeedStore } from "./store";
import { fmtTokPerSecFixed } from "./format";
import { viewOf } from "./types";
import { buildTooltip } from "./tooltip";
import { pickedZone } from "./zone";

/**
 * The speedometer in the status bar. Reads the shared store, so every window
 * shows the same machine-wide value. Hovering shows the stats overlay; clicking
 * toggles the solid (highlighted) vs hollow (plain) appearance.
 */
// How often to rebuild the overlay between interactions, so that a new day or
// time zone reaches it, one picked in another window's stats tab included: at
// midnight Today's cost starts over and the interaction's time gains its date.
// Nothing else in it moves with the clock (see buildTooltip), and VS Code ignores
// a tooltip equal to the one it has, so the rebuilds in between leave an open
// overlay alone.
const REFRESH_MS = 60_000;

// The speedometer's id. VS Code numbers an item created without one per
// extension host, yet files every host's items in one table by that number, so
// once `extensions.experimental.affinity` splits a window's extensions across
// hosts, the speedometer can share a slot with another host's item (a word
// count, say), each update of either replacing the other. An id is qualified by
// the extension's own, so it cannot collide.
const ITEM_ID = "speedometer";

export class SpeedStatusBar {
  private item: vscode.StatusBarItem;
  private active = false;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly store: SpeedStore,
    private readonly billing: BillingService,
    private readonly memory: vscode.Memento,
    alignment: vscode.StatusBarAlignment,
    priority: number
  ) {
    this.item = this.createItem(alignment, priority);
    this.store.on("update", () => this.render());
    this.timer = setInterval(() => this.render(), REFRESH_MS);
  }

  /** Move the speedometer to another side or position. VS Code fixes an item's
   *  alignment and priority when it is created, so moving it means replacing
   *  its item. */
  place(alignment: vscode.StatusBarAlignment, priority: number): void {
    if (alignment === this.item.alignment && priority === this.item.priority) {
      return;
    }
    // The old item has to go first: the new one reuses its id, so created first
    // it would be applied to the old entry and then removed along with it.
    this.item.dispose();
    this.item = this.createItem(alignment, priority);
  }

  /** Reflect the stats tab being open (solid) vs closed (hollow). */
  setActive(active: boolean): void {
    this.active = active;
    this.render();
  }

  /** Rebuild outside the usual triggers, for a change (an edited price table, or
   *  another time zone picked) that alters the hover without altering the shared
   *  state. */
  refresh(): void {
    this.render();
  }

  private createItem(
    alignment: vscode.StatusBarAlignment,
    priority: number
  ): vscode.StatusBarItem {
    const item = vscode.window.createStatusBarItem(
      ITEM_ID,
      alignment,
      priority
    );
    item.command = "claudeSpeedometer.togglePanel";
    // The label the status bar's context menu lists the speedometer under.
    item.name = "Claude Code Speedometer";
    this.render(item);
    item.show();
    return item;
  }

  private render(item = this.item): void {
    const turn = this.store.getLatest();
    const speedStr = fmtTokPerSecFixed(
      turn ? viewOf(turn, Date.now()).totalTokPerSec : undefined
    );

    item.text = `$(dashboard) ${speedStr} tok/s`;
    // While the stats tab is open, fill the item with the warning background to
    // mark the active state. VS Code only allows warning/error *backgrounds* for
    // status-bar items, and it auto-pairs a contrasting foreground, so this stays
    // legible in both light and dark themes. (A plain foreground tint such as
    // prominentForeground renders near-white and vanishes on light backgrounds.)
    item.backgroundColor = this.active
      ? new vscode.ThemeColor("statusBarItem.warningBackground")
      : undefined;
    item.tooltip = buildTooltip(
      this.store,
      this.billing,
      pickedZone(this.memory)
    );
  }

  dispose(): void {
    clearInterval(this.timer);
    this.item.dispose();
  }
}
