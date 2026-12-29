// The history the README's pictures show: requests as Claude Code's telemetry
// reports them, for the extension's own aggregator to take in, so that every
// figure in a picture is one the extension worked out.

import * as fs from "fs";
import * as path from "path";
import { Attrs } from "../types";

/** The time zone the pictures are drawn in. */
export const ZONE = "America/Los_Angeles";

/** The moment they are drawn at, a Tuesday afternoon. */
export const NOW = Date.parse("2026-12-22T14:36:12-08:00");

const DAY_MS = 24 * 60 * 60 * 1000;

// How far back the history goes, which is past the start of the heat map.
const YEAR_DAYS = 380;

// The latest interactions, newest first: when each ended, in local time, its
// project, its model and effort level, its requests, its tokens (uncached input,
// output, cache reads and cache writes), and its request time in ms. Those from
// the evening before count toward today in UTC alone.
const LATEST = `
  2026-12-22T14:35:48  web-app        claude-opus-5-6    high    14    28   9412  1288412   41870  134080
  2026-12-22T14:21:07  web-app        claude-opus-5-6    high     6    12   2874   486310   12455   43900
  2026-12-22T14:08:33  docs-site      glm-5.3            high     9  8240   5316   402880       0   61200
  2026-12-22T13:52:19  api-server     claude-sonnet-5-6  medium  22    44  14208  2104560   88214  171500
  2026-12-22T13:40:02  api-server     claude-sonnet-5-6  medium   3     6   1045   171240    9806   14200
  2026-12-22T13:36:41  api-server     claude-haiku-5-5   -        1  1208     19        0       0     840
  2026-12-22T11:48:30  web-app        claude-opus-5-6    high    31    62  21377  3918204  131096  318700
  2026-12-22T11:20:14  data-pipeline  claude-opus-5-6    xhigh   18    36  16022  1730118   76540  246400
  2026-12-22T10:57:45  docs-site      glm-5.3            high     4  3912   1988   148224       0   22800
  2026-12-22T09:31:26  web-app        claude-sonnet-5-6  medium  11    22   6730   842905   35618   84300
  2026-12-21T21:14:52  api-server     claude-opus-5-6    high    19    38  12956  1604377   69204  188900
  2026-12-21T18:40:09  data-pipeline  claude-opus-5-6    xhigh    8    16   7841   655092   28733  121600
  2026-12-21T15:22:37  web-app        claude-sonnet-5-6  medium  16    32  10164  1377860   52411  127400
`
  .trim()
  .split("\n")
  .map((line) => line.trim().split(/\s+/));

// The projects of the year before those: how much of the work each one took, from
// when to when, in days ago, and what it ran on.
const PROJECTS: Record<
  string,
  { share: number; days: [number, number]; model: string; effort: string }
> = {
  "web-app": {
    share: 5,
    days: [280, 0],
    model: "claude-opus-5-6",
    effort: "high",
  },
  "api-server": {
    share: 4,
    days: [YEAR_DAYS, 0],
    model: "claude-sonnet-5-6",
    effort: "medium",
  },
  "data-pipeline": {
    share: 2,
    days: [170, 0],
    model: "claude-opus-5-6",
    effort: "xhigh",
  },
  "docs-site": { share: 1, days: [100, 0], model: "glm-5.3", effort: "high" },
  "design-system": {
    share: 3,
    days: [330, 40],
    model: "claude-sonnet-5-6",
    effort: "medium",
  },
  "load-tests": {
    share: 2,
    days: [240, 190],
    model: "claude-opus-5-6",
    effort: "high",
  },
};

// What a project ran on before it moved to its model, and how many days ago it
// did, so that the models of one month are not those of another.
const BEFORE: Record<string, { model: string; until: number }> = {
  "claude-opus-5-6": { model: "claude-opus-5-5", until: 19 },
  "claude-sonnet-5-6": { model: "claude-sonnet-5-5", until: 13 },
};

// The fewest ms that each of them took for a token.
const PACE: Record<string, number> = {
  "claude-opus-5-6": 13,
  "claude-opus-5-5": 15,
  "claude-sonnet-5-6": 10,
  "claude-sonnet-5-5": 11,
  "glm-5.3": 9,
};

// How many interactions a day of that year had at most, by day of the week from
// Sunday, and the weeks off, in days ago, when it had none.
const MOST = [4, 13, 17, 15, 18, 12, 3];
const WEEKS_OFF = [137, 121];

export const PROJECT_COUNT = Object.keys(PROJECTS).length;

// Each project's session at the end, whose id the list shortens. Those of the
// weeks before start differently.
const SESSIONS: Record<string, string> = {
  "web-app": "3f0c6b1e-5d2a-4c8e-9b7f-2a1d4e6f8c90",
  "api-server": "8a1d2c3b-0f9e-4d7c-a6b5-4e3d2c1b0a99",
  "docs-site": "c41e7d92-7b36-4f0a-8e15-9d2b6a3c5f78",
  "data-pipeline": "5b9f02aa-e6c4-4d1b-b283-7f5e1a0d9c64",
  "design-system": "e7a3519c-2c68-4b0d-9f41-6b8e0d3a7c25",
  "load-tests": "19d4c8f6-a05b-4e72-8c3d-0f7a9b2e6d14",
};

/** The id of a project's session in the week that began `weeks` ago. */
function sessionOf(project: string, weeks: number): string {
  const id = SESSIONS[project];
  const start = (parseInt(id.slice(0, 8), 16) + weeks * 0x1f3a5c71) >>> 0;
  return start.toString(16).padStart(8, "0") + id.slice(8);
}

const folderOf = (home: string, project: string): string =>
  path.join(home, "src", project);

/** The folder open in the window, which is one project's. */
export const openFolder = (home: string): string => folderOf(home, "web-app");

// USD per million of each kind of token, for the cost Claude Code reports: input,
// output, cache reads, and cache writes that are kept for an hour.
const OPUS = [4, 20, 0.2, 8];
const SONNET = [2, 10, 0.1, 4];
const CLAUDE_RATES: Record<string, number[]> = {
  "claude-opus-5-6": OPUS,
  "claude-opus-5-5": OPUS,
  "claude-sonnet-5-6": SONNET,
  "claude-sonnet-5-5": SONNET,
  "claude-haiku-5-5": [0.1, 0.5, 0.01, 0.2],
};

/** The record that has the extension price the one project on another
 *  provider. */
const providerRecord = (home: string) => ({
  apiVersion: 1,
  projectDirs: [folderOf(home, "docs-site")],
  endpoint: "https://api.z.ai/api/anthropic",
  models: [
    {
      requestedId: "glm-5.3",
      rate: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 1.4 },
    },
  ],
});

/** Put in a home directory what the extension reads there besides its own
 *  history: that record, Claude Code's settings, by which a year of history is
 *  kept, and a transcript for each session, which is where its workspace is read
 *  from. */
export function writeHome(home: string): void {
  const write = (file: string, content: unknown): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(content)}\n`);
  };
  write(
    path.join(home, ".claude-code-byok", "sample.json"),
    providerRecord(home),
  );
  write(path.join(home, ".claude", "settings.json"), {
    cleanupPeriodDays: 365,
  });
  for (const project of Object.keys(PROJECTS)) {
    const cwd = folderOf(home, project);
    const folder = cwd.replace(/[^a-zA-Z0-9]/g, "-");
    for (let weeks = 0; weeks <= YEAR_DAYS / 7; weeks++) {
      const file = `${sessionOf(project, weeks)}.jsonl`;
      write(path.join(home, ".claude", "projects", folder, file), { cwd });
    }
  }
}

/** One request, as the event that reports it. */
interface Request {
  atMs: number;
  attrs: Attrs;
}

/** Every request of the history, oldest first. Local times are read in the
 *  process's own zone, which the caller has set to {@link ZONE}. */
export function sampleRequests(): Request[] {
  const requests = [...earlier(), ...LATEST].flatMap(requestsOf);
  return requests.sort((a, b) => a.atMs - b.atMs);
}

/** An interaction's requests, a second apart, its tokens and its time shared
 *  out evenly among them. */
function requestsOf(interaction: string[]): Request[] {
  const [end, project, model, effort, ...figures] = interaction;
  const [count, ...totals] = figures.map(Number);
  const rates = CLAUDE_RATES[model];
  const endMs = new Date(end).getTime();
  const weeks = Math.floor((NOW - endMs) / (7 * DAY_MS));
  return Array.from({ length: count }, (_, i) => {
    const [input, output, cacheRead, cacheWrite, ms] = totals.map(
      (total) =>
        Math.floor((total * (i + 1)) / count) - Math.floor((total * i) / count),
    );
    const tokens = [input, output, cacheRead, cacheWrite];
    return {
      atMs: endMs - (count - 1 - i) * 1000,
      attrs: {
        "prompt.id": end,
        "session.id": sessionOf(project, weeks),
        request_id: `${end} ${i}`,
        model,
        ...(effort === "-" ? {} : { effort }),
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cacheRead,
        cache_creation_tokens: cacheWrite,
        duration_ms: ms,
        cost_usd:
          tokens.reduce((usd, n, k) => usd + n * (rates?.[k] ?? 0), 0) / 1e6,
        // Where Claude Code says it went: Anthropic's API or elsewhere.
        "anthropic.provider": "firstParty",
        "anthropic.custom_base_url": rates === undefined,
      },
    };
  });
}

/** A fixed run of numbers, each from 0 up to the `below` it is asked for with. */
function numbers(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
    return (state / 2 ** 31) * below;
  };
}

/** The interactions of the year before the latest ones, each as those are given.
 *  They follow from fixed numbers, so that every drawing has the same. */
function earlier(): string[][] {
  const next = numbers(11);
  const nextName = numbers(5);
  const latestDay = new Date(LATEST[LATEST.length - 1][0]).setHours(0, 0, 0, 0);
  const out: string[][] = [];
  for (let ago = YEAR_DAYS; ago > 0; ago--) {
    const day = new Date(NOW - ago * DAY_MS);
    if (day.setHours(0, 0, 0, 0) >= latestDay) break;
    if (ago <= WEEKS_OFF[0] && ago >= WEEKS_OFF[1]) continue;
    const underway = Object.entries(PROJECTS).filter(
      ([, { days }]) => ago <= days[0] && ago >= days[1],
    );
    const shares = underway.flatMap(([name, { share }]) =>
      Array<string>(share).fill(name),
    );
    // Work comes in bursts, one in the morning, one in the afternoon and one in
    // the evening, each starting on some hour from 9.
    const bursts = [9, 13, 17].map((hour) => hour + Math.floor(next(3)));
    for (let left = Math.floor(next(MOST[day.getDay()])); left > 0; left--) {
      const project = shares[Math.floor(next(shares.length))];
      const { model: latest, effort } = PROJECTS[project];
      const before = BEFORE[latest];
      const model = before && ago > before.until ? before.model : latest;
      const burst = bursts[Math.floor(next(bursts.length))];
      day.setHours(burst, 0, Math.floor(next(100 * 60)));
      const requests = 1 + Math.floor(next(24));
      const output = requests * (300 + Math.floor(next(600)));
      const context = 30_000 + Math.floor(next(90_000));
      // What each request adds to the prompt is written to Claude's cache, where
      // the models before took more of it, and not to the other provider's.
      const added = model === latest ? 1_500 : 2_600;
      const [uncached, written] = CLAUDE_RATES[model]
        ? [requests * 2, 20_000 + requests * added]
        : [requests * 9_000, 0];
      const figures = [
        requests,
        uncached,
        output,
        requests * context,
        written,
        Math.floor(output * (PACE[model] + next(4))),
      ];
      out.push([
        day.toISOString(),
        project,
        model,
        effort,
        ...figures.map(String),
      ]);
      // Some start a session, which Haiku then names.
      if (nextName(1) < 0.24) {
        const tokens = [900 + nextName(700), 14 + nextName(16)].map(Math.floor);
        const ms = Math.floor(600 + nextName(500));
        out.push([
          new Date(day.getTime() + 1_000).toISOString(),
          project,
          "claude-haiku-5-5",
          "-",
          ...[1, ...tokens, 0, 0, ms].map(String),
        ]);
      }
      day.setHours(0, 0, 0, 0);
    }
  }
  return out;
}
