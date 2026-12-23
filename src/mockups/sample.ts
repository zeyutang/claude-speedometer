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

// The interactions the Recent table lists, newest first: when each ended, in
// local time, its project, its model and effort level, its requests, its tokens
// (uncached input, output, cache reads and cache writes), and its request time
// in ms. Those from the evening before count toward today in UTC alone.
const LISTED = `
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

/** How many interactions the Recent table lists. */
export const LISTED_COUNT = LISTED.length;

// What each day before those cost, by day of the week from Sunday, and how much
// of it came in the evening, which UTC counts toward the day after. They reach
// back past the start of last month, and show only in the totals.
const DAILY_USD = [6.4, 24.1, 31.7, 28.9, 35.2, 22.6, 4.8];
const EVENING_SHARE = 0.2;
const DAYS_BACK = 60;

// Each project's session, whose id the table shortens.
const SESSIONS: Record<string, string> = {
  "web-app": "3f0c6b1e-5d2a-4c8e-9b7f-2a1d4e6f8c90",
  "api-server": "8a1d2c3b-0f9e-4d7c-a6b5-4e3d2c1b0a99",
  "docs-site": "c41e7d92-7b36-4f0a-8e15-9d2b6a3c5f78",
  "data-pipeline": "5b9f02aa-e6c4-4d1b-b283-7f5e1a0d9c64",
};

const folderOf = (project: string): string => `/Users/you/src/${project}`;

// USD per million of each kind of token, for the cost Claude Code reports.
const CLAUDE_RATES: Record<string, number[]> = {
  "claude-opus-5-6": [5, 25, 0.5, 10],
  "claude-sonnet-5-6": [3, 15, 0.3, 6],
  "claude-haiku-5-5": [1, 5, 0.1, 2],
};

// The record that has the extension price the one project on another provider.
const PROVIDER_RECORD = {
  apiVersion: 1,
  projectDirs: [folderOf("docs-site")],
  endpoint: "https://api.z.ai/api/anthropic",
  models: [
    {
      requestedId: "glm-5.3",
      rate: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 1.4 },
    },
  ],
};

/** Put in a home directory what the extension reads there besides its own
 *  history: that record, and a transcript for each session, which is where the
 *  Workspace column comes from. */
export function writeHome(home: string): void {
  const write = (file: string, content: unknown): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(content)}\n`);
  };
  write(path.join(home, ".claude-code-byok", "sample.json"), PROVIDER_RECORD);
  for (const [project, id] of Object.entries(SESSIONS)) {
    const cwd = folderOf(project);
    const folder = cwd.replace(/[^a-zA-Z0-9]/g, "-");
    write(path.join(home, ".claude", "projects", folder, `${id}.jsonl`), {
      cwd,
    });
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
  const requests = [...earlierRequests(), ...LISTED.flatMap(requestsOf)];
  return requests.sort((a, b) => a.atMs - b.atMs);
}

/** An interaction's requests, a second apart, its tokens and its time shared
 *  out evenly among them. */
function requestsOf(listed: string[]): Request[] {
  const [end, project, model, effort, ...figures] = listed;
  const [count, ...totals] = figures.map(Number);
  const rates = CLAUDE_RATES[model];
  return Array.from({ length: count }, (_, i) => {
    const [input, output, cacheRead, cacheWrite, ms] = totals.map(
      (total) =>
        Math.floor((total * (i + 1)) / count) - Math.floor((total * i) / count),
    );
    const tokens = [input, output, cacheRead, cacheWrite];
    return {
      atMs: new Date(end).getTime() - (count - 1 - i) * 1000,
      attrs: {
        "prompt.id": end,
        "session.id": SESSIONS[project],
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
        ...route(rates !== undefined),
      },
    };
  });
}

/** The days before the listed interactions, as a request late each morning and
 *  one each evening. Having no tokens, they stay out of the Recent table. */
function earlierRequests(): Request[] {
  const before = new Date(LISTED[LISTED.length - 1][0]).setHours(0, 0, 0, 0);
  const out: Request[] = [];
  for (let day = DAYS_BACK; day > 0; day--) {
    const date = new Date(NOW - day * DAY_MS);
    const usd = DAILY_USD[date.getDay()];
    for (const [hour, share] of [
      [11, 1 - EVENING_SHARE],
      [19, EVENING_SHARE],
    ]) {
      const atMs = date.setHours(hour, 0, 0, 0);
      if (atMs >= before) continue;
      out.push({
        atMs,
        attrs: {
          "prompt.id": String(atMs),
          model: "claude-opus-5-6",
          cost_usd: usd * share,
          ...route(true),
        },
      });
    }
  }
  return out;
}

/** Where Claude Code says a request went: Anthropic's API or elsewhere. */
function route(anthropic: boolean): Attrs {
  return {
    "anthropic.provider": "firstParty",
    "anthropic.custom_base_url": !anthropic,
  };
}
