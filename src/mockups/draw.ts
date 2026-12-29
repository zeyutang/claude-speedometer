// Runs the extension over the sample history, outside VS Code, for what it hands
// VS Code to show.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { NOW, ZONE, openFolder, sampleRequests, writeHome } from "./sample";
import { DrawnItem, DrawnTab, installVscodeStub, memento } from "./vscodeStub";

export interface Displays {
  /** The speedometer, with the overlay it shows on hover. */
  speedometer: DrawnItem;
  /** The stats tab, and the speedometer while the tab is open. */
  tab: DrawnTab;
  activeSpeedometer: DrawnItem;
}

/** Draw everything the pictures show, at the sample's time and place whatever
 *  the machine's own: the extension reads the clock, the time zone, the home
 *  directory and two environment variables, which are the sample's until this
 *  is done. */
export async function drawDisplays(): Promise<Displays> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "speedometer-mockups-"));
  const clock = Date.now;
  const env = setEnv({
    HOME: home,
    USERPROFILE: home,
    TZ: ZONE,
    ANTHROPIC_BASE_URL: undefined,
    CLAUDE_CONFIG_DIR: undefined,
  });
  try {
    writeHome(home);
    return await draw(home);
  } finally {
    setEnv(env);
    Date.now = clock;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

// The interactions that the shared state keeps here, fewer than it does in use,
// so that most of the sample's year is in its months' files, as most of a longer
// history is.
const KEPT_TURNS = 100;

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

async function draw(home: string): Promise<Displays> {
  const drawn = installVscodeStub([openFolder(home)]);
  // Loaded only now, since some take the home directory as they load.
  const { StatusBarAlignment, Uri } =
    require("vscode") as typeof import("vscode");
  const { Aggregator } =
    require("../aggregator") as typeof import("../aggregator");
  const { BillingService } =
    require("../billing") as typeof import("../billing");
  const { appendToMonth } =
    require("../history") as typeof import("../history");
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
      new Aggregator(billing, undefined, undefined, 0, KEPT_TURNS),
    );
    /** Publish the state as the leader does, with every interaction so far
     *  complete. One completes once its session has been quiet for a while, here
     *  none at all. */
    const publish = async (): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      store.write(aggregator.snapshot(appendToMonth));
    };
    let taken = 0;
    for (const { atMs, attrs } of sampleRequests()) {
      Date.now = () => atMs;
      aggregator.handleEvent("api_request", attrs, atMs);
      if (++taken % 5_000 === 0) await publish();
    }
    Date.now = () => NOW;
    await publish();

    const memory = memento();
    const statusBar = run(
      new SpeedStatusBar(store, billing, memory, StatusBarAlignment.Left, 0),
    );
    const panel = run(
      new StatsPanel(
        store,
        billing,
        Uri.file(""),
        memory,
        (open) => statusBar.setActive(open),
        () => statusBar.refresh(),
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
