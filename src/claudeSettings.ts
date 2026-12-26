import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CLAUDE_DIR } from "./claudeDir";

export interface TelemetryEnv {
  port: number;
  exportIntervalMs: number;
}

const SETTINGS_PATH = path.join(CLAUDE_DIR, "settings.json");

// Where Claude Code finds the settings an organization manages, by rank: (1) its
// copy of those delivered from a server, (2) the policies that device management
// puts on a Mac, the user's before the device's, and (3) a folder of settings
// files. On Windows it also reads policies from the registry, which this does
// not.
const DELIVERED = path.join(CLAUDE_DIR, "remote-settings.json");
const POLICY = "com.anthropic.claudecode.plist";
const POLICIES =
  process.platform === "darwin"
    ? [os.userInfo().username, ""].map((user) =>
        path.join("/Library/Managed Preferences", user, POLICY)
      )
    : [];
const MANAGED_DIR =
  process.platform === "darwin"
    ? "/Library/Application Support/ClaudeCode"
    : process.platform === "win32"
    ? "C:\\Program Files\\ClaudeCode"
    : "/etc/claude-code";

// The settings that only say how those sources combine, which by themselves do
// not make one count as having any.
const CONTROL_KEYS = ["managedSourcesBehavior", "wslInheritsWindowsSettings"];

// How many days Claude Code keeps its transcripts where no setting says.
const DEFAULT_CLEANUP_DAYS = 30;

function desiredEnv(cfg: TelemetryEnv): Record<string, string> {
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: "1",
    OTEL_LOGS_EXPORTER: "otlp",
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
    OTEL_EXPORTER_OTLP_ENDPOINT: `http://localhost:${cfg.port}`,
    OTEL_LOGS_EXPORT_INTERVAL: String(cfg.exportIntervalMs),
  };
}

/**
 * A settings file's contents, or `{}` when there is no such file. A file that
 * exists but cannot be read as a JSON object throws rather than reading as
 * empty: `applyConfiguration` writes back what this returns, so a typo read as
 * an empty file would erase every other setting in it, and `cleanupPeriodDays`
 * would take the default for a longer period that the file sets.
 */
function readSettings(file = SETTINGS_PATH): Record<string, unknown> {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  return parseSettings(raw);
}

function parseSettings(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    // A byte-order mark is valid UTF-8 but not valid JSON.
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new Error(`it is not valid JSON (${(err as Error).message})`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("its top level is not a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/** True if settings.json already has every desired var with the right value. */
export function isConfigured(cfg: TelemetryEnv): boolean {
  let parsed: Record<string, unknown>;
  try {
    parsed = readSettings();
  } catch {
    return false;
  }
  const env = (parsed.env ?? {}) as Record<string, unknown>;
  const want = desiredEnv(cfg);
  return Object.entries(want).every(([k, v]) => env[k] === v);
}

/**
 * Merge the telemetry env vars into ~/.claude/settings.json, preserving all
 * other settings and existing env entries. Creates the file/dir if needed, and
 * throws without writing when an existing file cannot be read as an object.
 */
export function applyConfiguration(cfg: TelemetryEnv): void {
  let parsed: Record<string, unknown>;
  try {
    parsed = readSettings();
  } catch (err) {
    throw new Error(`${(err as Error).message}, so it was left unchanged`);
  }
  const env =
    typeof parsed.env === "object" && parsed.env !== null
      ? (parsed.env as Record<string, string>)
      : {};
  parsed.env = { ...env, ...desiredEnv(cfg) };

  fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
  // Written in place rather than through a temporary file renamed over it: a
  // rename would turn a symlinked settings file (as dotfile managers keep it)
  // into a plain copy, and would reset a mode tightened because its `env` can
  // carry an API token.
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(parsed, null, 2) + "\n", "utf8");
}

export function settingsPath(): string {
  return SETTINGS_PATH;
}

/**
 * How many days Claude Code keeps its transcripts: its `cleanupPeriodDays`, from
 * an organization's managed settings where they give it, else from the user's
 * own, else its default. Undefined where that cannot be told, a file being
 * unreadable or the value not a whole number of at least 1, in which case Claude
 * Code pauses its own cleanup too. A project's settings are left out, since
 * Claude Code lets them only shorten the period, and the history kept here
 * covers every project.
 */
export function cleanupPeriodDays(
  managedDir = MANAGED_DIR,
  policies = POLICIES
): number | undefined {
  try {
    return (
      managedPeriod(managedDir, policies) ??
      periodIn([SETTINGS_PATH].map(readPresent)) ??
      DEFAULT_CLEANUP_DAYS
    );
  } catch {
    return undefined;
  }
}

/** The period in an organization's managed settings, if any. Claude Code takes
 *  all of them from the first source that has any, and passes over the others,
 *  unless that one says to merge them. */
function managedPeriod(dir: string, policies: string[]): number | undefined {
  const sources = [
    () => [readPresent(DELIVERED)],
    ...policies.map((file) => () => [readPolicy(file)]),
    () => managedFiles(dir).map(readPresent),
  ];
  let behavior: unknown;
  for (const read of sources) {
    const settings = read();
    const all: Record<string, unknown> = Object.assign({}, ...settings);
    behavior ??= all.managedSourcesBehavior;
    const days = periodIn(settings);
    if (days !== undefined) return days;
    const some = Object.keys(all).some((key) => !CONTROL_KEYS.includes(key));
    if (some && behavior !== "merge") return undefined;
  }
  return undefined;
}

/** The settings of a Mac's policy file, in whichever format it is in, or none
 *  where there is no such file. */
function readPolicy(file: string): Record<string, unknown> {
  if (!isPresent(file)) return {};
  const args = ["-convert", "json", "-o", "-", file];
  return parseSettings(
    execFileSync("/usr/bin/plutil", args, { encoding: "utf8", stdio: "pipe" })
  );
}

/** The managed settings files, in the order Claude Code applies them: the one
 *  file, then those of the folder beside it by name. */
function managedFiles(dir: string): string[] {
  const dropIns = path.join(dir, "managed-settings.d");
  let names: string[] = [];
  try {
    names = fs.readdirSync(dropIns);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return [
    path.join(dir, "managed-settings.json"),
    ...names
      .filter((name) => name.endsWith(".json") && !name.startsWith("."))
      .sort()
      .map((name) => path.join(dropIns, name)),
  ];
}

/** Whether there is a file at a path. A link whose target is gone, as while the
 *  disk holding it is not mounted, is a file that cannot be read rather than
 *  none, and throws. */
function isPresent(file: string): boolean {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return false;
  if (!fs.existsSync(file)) throw new Error(`${file} leads nowhere`);
  return true;
}

/** A settings file's contents, or none where there is no such file. */
function readPresent(file: string): Record<string, unknown> {
  return isPresent(file) ? readSettings(file) : {};
}

/** The `cleanupPeriodDays` of the last of `settings` to have one. Throws where
 *  any of them has one that is no period. */
function periodIn(settings: Record<string, unknown>[]): number | undefined {
  let days: number | undefined;
  for (const { cleanupPeriodDays: value } of settings) {
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
      throw new Error("cleanupPeriodDays is no number of days");
    }
    days = value;
  }
  return days;
}
