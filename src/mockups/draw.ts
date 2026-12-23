// Runs the extension over the sample history, outside VS Code, for what it hands
// VS Code to show.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { NOW, ZONE, sampleRequests, writeHome } from "./sample";
import { DrawnItem, DrawnTab, installVscodeStub } from "./vscodeStub";

export interface Displays {
  /** The speedometer, with the overlay it shows on hover. */
  speedometer: DrawnItem;
  /** The stats tab, and the speedometer while the tab is open. */
  tab: DrawnTab;
  activeSpeedometer: DrawnItem;
}

/** Draw everything the pictures show, at the sample's time and place whatever
 *  the machine's own: the extension reads the clock, the time zone, the home
 *  directory and one environment variable, which are the sample's until this
 *  is done. */
export async function drawDisplays(): Promise<Displays> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "speedometer-mockups-"));
  const clock = Date.now;
  const env = setEnv({
    HOME: home,
    USERPROFILE: home,
    TZ: ZONE,
    ANTHROPIC_BASE_URL: undefined,
  });
  try {
    writeHome(home);
    return await draw();
  } finally {
    setEnv(env);
    Date.now = clock;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

type Env = Record<string, string | undefined>;

/** Set environment variables, unsetting those given as undefined, and return
 *  what each was. */
function setEnv(vars: Env): Env {
  const before: Env = {};
  for (const [name, value] of Object.entries(vars)) {
    before[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  return before;
}

async function draw(): Promise<Displays> {
  const drawn = installVscodeStub();
  // Loaded only now, since some take the home directory as they load.
  const { StatusBarAlignment, Uri } =
    require("vscode") as typeof import("vscode");
  const { Aggregator } =
    require("../aggregator") as typeof import("../aggregator");
  const { BillingService } =
    require("../billing") as typeof import("../billing");
  const { StatsPanel } = require("../panel") as typeof import("../panel");
  const { SpeedStatusBar } =
    require("../statusBar") as typeof import("../statusBar");
  const { SpeedStore } = require("../store") as typeof import("../store");

  // What refreshes itself has to be stopped even where drawing fails, or its
  // timers would keep the process from ending.
  const running: { dispose(): void }[] = [];
  const run = <T extends { dispose(): void }>(part: T): T => {
    running.push(part);
    return part;
  };
  try {
    const store = new SpeedStore();
    const billing = run(new BillingService("zeyutang.claude-speedometer"));
    const aggregator = run(
      new Aggregator(billing, undefined, undefined, undefined, 0),
    );
    for (const { atMs, attrs } of sampleRequests()) {
      Date.now = () => atMs;
      aggregator.handleEvent("api_request", attrs, atMs);
      // Banks each day's cost before its requests are old enough to be dropped.
      aggregator.snapshot();
    }
    Date.now = () => NOW;
    // An interaction completes once its session has been quiet for a while,
    // here none at all.
    await new Promise((resolve) => setTimeout(resolve, 20));
    store.write(aggregator.snapshot());

    const statusBar = run(
      new SpeedStatusBar(store, billing, StatusBarAlignment.Left, 0),
    );
    const panel = run(
      new StatsPanel(store, billing, Uri.file(""), (open) =>
        statusBar.setActive(open),
      ),
    );
    const [item] = drawn.items;
    const speedometer = { ...item };
    panel.toggle();
    return { speedometer, tab: drawn.tabs[0], activeSpeedometer: { ...item } };
  } finally {
    for (const part of running) part.dispose();
  }
}
