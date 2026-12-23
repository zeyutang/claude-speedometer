// Draws the README's pictures of the overlay and the stats tab, which are drawn
// rather than captured so that they follow the extension: `npm run mockups`,
// which every version bump also runs (see `preversion` in package.json).

import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { pathToFileURL } from "url";
import { drawDisplays } from "./draw";
import { overlayPage, tabPage } from "./pages";

const ROOT = path.join(__dirname, "..", "..");
const BROWSERS = path.join(
  os.homedir(),
  ".cache",
  "puppeteer",
  "chrome-headless-shell",
);

/** The newest headless shell in puppeteer's cache. */
function findBrowser(): string {
  const files = fs.existsSync(BROWSERS)
    ? fs.readdirSync(BROWSERS, { recursive: true, encoding: "utf8" })
    : [];
  const newest = files
    .filter((f) => /^chrome-headless-shell(\.exe)?$/.test(path.basename(f)))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
    .pop();
  if (newest) return path.join(BROWSERS, newest);
  const install =
    "npx @puppeteer/browsers install chrome-headless-shell@stable";
  throw new Error(
    `no chrome-headless-shell under ${BROWSERS}. To install one:\n` +
      `  ${install} --path ${path.dirname(BROWSERS)}`,
  );
}

/** Take the picture of a page, at twice its size for dense screens. */
function shoot(browser: string, page: string, picture: string): void {
  const url = pathToFileURL(page).href;
  const run = (...args: string[]): string =>
    execFileSync(
      browser,
      [
        "--force-device-scale-factor=2",
        "--hide-scrollbars",
        "--default-background-color=00000000",
        "--virtual-time-budget=2000",
        ...args,
        url,
      ],
      {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
  // Once to have the page work out its size, and once at that size.
  const size = /data-size="(\d+,\d+)"/.exec(run("--dump-dom"))?.[1];
  if (!size) throw new Error(`${page} did not lay out`);
  run(`--window-size=${size}`, `--screenshot=${picture}`);
  console.log(`${path.relative(ROOT, picture)}: ${size.replace(",", " x ")}`);
}

async function main(): Promise<void> {
  const browser = findBrowser();
  const displays = await drawDisplays();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "speedometer-pages-"));
  try {
    const page = path.join(scratch, "page.html");
    fs.writeFileSync(page, overlayPage(displays));
    shoot(browser, page, path.join(ROOT, "tooltip.png"));
    fs.writeFileSync(page, tabPage(displays));
    shoot(browser, page, path.join(ROOT, "panel.png"));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch((err: Error) => {
  console.error(`Could not draw the mockups: ${err.message}`);
  process.exitCode = 1;
});
