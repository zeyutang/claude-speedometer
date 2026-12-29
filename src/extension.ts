import * as vscode from "vscode";
import { BillingService } from "./billing";
import { SpeedStore } from "./store";
import { LeaderManager } from "./leader";
import { SpeedStatusBar } from "./statusBar";
import { StatsPanel } from "./panel";
import {
  applyConfiguration,
  cleanupPeriodDays,
  isConfigured,
  settingsPath,
  TelemetryEnv,
} from "./claudeSettings";
import { fmtPath } from "./format";
import { PeriodSource, questionText } from "./retention";

const DONT_ASK_KEY = "claudeSpeedometer.dontAskConfigure";

let store: SpeedStore | undefined;
let billing: BillingService | undefined;
let leader: LeaderManager | undefined;
let statusBar: SpeedStatusBar | undefined;
let panel: StatsPanel | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const cfg = readConfig();

  store = new SpeedStore();
  store.startWatching();

  billing = new BillingService(context.extension.id);

  statusBar = new SpeedStatusBar(
    store,
    billing,
    context.globalState,
    cfg.statusBarAlignment,
    cfg.statusBarPriority
  );
  panel = new StatsPanel(
    store,
    billing,
    context.extensionUri,
    context.globalState,
    (visible) => statusBar?.setActive(visible),
    () => statusBar?.refresh()
  );

  // Elect a leader: the window that binds the port runs the receiver and
  // publishes to the shared store. Followers mirror it; on leader close, a
  // follower takes over automatically.
  leader = new LeaderManager(store, cfg.port, billing, claudeCodePeriod);
  await leader.start();

  // A changed price table re-prices retained history, so the leader has to
  // re-derive and re-share the daily ledger, and this window has to redraw what
  // it derives locally. Every window sees the event, so the one that happens to
  // be the leader does the republishing wherever the edit was made.
  context.subscriptions.push(
    billing.onDidChange(() => {
      leader?.republish();
      statusBar?.refresh();
      panel?.refresh();
    })
  );

  // A manager's port is fixed for its lifetime, so a change to it re-runs the
  // election under the new one. Otherwise a window activated before a port
  // change keeps leading on the old port beside one activated after it on the
  // new, each overwriting the other's history.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("claudeSpeedometer.port")) restartLeader();
    })
  );

  // The speedometer's side and position apply as soon as either changes, rather
  // than at the next reload.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration("claudeSpeedometer.statusBarAlignment") ||
        e.affectsConfiguration("claudeSpeedometer.statusBarPriority")
      ) {
        const { statusBarAlignment, statusBarPriority } = readConfig();
        statusBar?.place(statusBarAlignment, statusBarPriority);
      }
    })
  );

  context.subscriptions.push(
    statusBar,
    { dispose: () => billing?.dispose() },
    { dispose: () => panel?.dispose() },
    { dispose: () => leader?.dispose() },
    { dispose: () => store?.dispose() },
    vscode.commands.registerCommand("claudeSpeedometer.togglePanel", () =>
      panel?.toggle()
    ),
    vscode.commands.registerCommand("claudeSpeedometer.configureTelemetry", () =>
      configure(readConfig(), true)
    )
  );

  // First-run: offer to wire up Claude Code's telemetry unless already done.
  if (
    !isConfigured(cfg) &&
    !context.globalState.get<boolean>(DONT_ASK_KEY, false)
  ) {
    void promptToConfigure(context, cfg);
  }
}

export function deactivate(): void {
  leader?.dispose();
  panel?.dispose();
  statusBar?.dispose();
  billing?.dispose();
  store?.dispose();
}

/**
 * Replace the leader manager with one built from the current settings. The
 * outgoing manager flushes first, so turns still accumulating in a leader's
 * memory reach the shared file that whichever window leads next seeds from.
 */
function restartLeader(): void {
  if (!store || !billing) return;
  const { port } = readConfig();
  if (leader?.port === port) return;
  const wasLeader = leader?.isLeader() ?? false;
  leader?.republish();
  leader?.dispose();
  leader = new LeaderManager(store, port, billing, claudeCodePeriod);
  void leader.start(wasLeader);
}

/** How long history is kept, with the user asked in a notification. Keep comes
 *  first, since VS Code highlights the first button and has a shortcut that
 *  takes it. */
const claudeCodePeriod: PeriodSource = {
  current: () => cleanupPeriodDays(),
  ask: (question) =>
    vscode.window
      .showWarningMessage(questionText(question), "Keep", "Delete")
      .then((choice) =>
        choice === "Keep" ? "keep" : choice === "Delete" ? "delete" : undefined
      ),
};

function readConfig(): TelemetryEnv & {
  statusBarAlignment: vscode.StatusBarAlignment;
  statusBarPriority: number;
} {
  const c = vscode.workspace.getConfiguration("claudeSpeedometer");
  return {
    port: c.get<number>("port", 4318),
    exportIntervalMs: c.get<number>("exportIntervalMs", 2000),
    statusBarAlignment:
      c.get<string>("statusBarAlignment", "left") === "right"
        ? vscode.StatusBarAlignment.Right
        : vscode.StatusBarAlignment.Left,
    statusBarPriority: c.get<number>("statusBarPriority", -1_000_001),
  };
}

async function promptToConfigure(
  context: vscode.ExtensionContext,
  cfg: TelemetryEnv
): Promise<void> {
  const file = fmtPath(settingsPath());
  const choice = await vscode.window.showInformationMessage(
    "Claude Speedometer: enable telemetry so this extension can read interaction stats? " +
      `This adds an \`env\` block to ${file} (Claude Code must be restarted afterward).`,
    "Configure",
    "Not now",
    "Don't ask again"
  );
  if (choice === "Configure") {
    configure(cfg, true);
  } else if (choice === "Don't ask again") {
    await context.globalState.update(DONT_ASK_KEY, true);
  }
}

function configure(cfg: TelemetryEnv, notify: boolean): void {
  try {
    applyConfiguration(cfg);
    if (notify) {
      vscode.window.showInformationMessage(
        `Telemetry configured in ${settingsPath()}. Restart Claude Code for it to take effect.`
      );
    }
  } catch (err) {
    vscode.window.showErrorMessage(
      `Claude Speedometer: could not update ${settingsPath()}: ${
        (err as Error).message
      }`
    );
  }
}
