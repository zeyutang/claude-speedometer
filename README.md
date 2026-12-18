# Claude Code Speedometer

[![VS Marketplace](https://badgen.net/vs-marketplace/v/zeyutang.claude-speedometer?label=VS%20Marketplace)](https://marketplace.visualstudio.com/items?itemName=zeyutang.claude-speedometer)
[![VS Marketplace downloads](https://badgen.net/vs-marketplace/d/zeyutang.claude-speedometer)](https://marketplace.visualstudio.com/items?itemName=zeyutang.claude-speedometer)
[![Open VSX](https://img.shields.io/open-vsx/v/zeyutang/claude-speedometer?label=Open%20VSX)](https://open-vsx.org/extension/zeyutang/claude-speedometer)
[![Open VSX downloads](https://img.shields.io/open-vsx/dt/zeyutang/claude-speedometer)](https://open-vsx.org/extension/zeyutang/claude-speedometer)

A VS Code status-bar indicator showing the **token throughput and timing of your latest Claude Code interaction**.

The speedometer, a gauge icon followed by `70.2 tok/s`, sits at the right end of the status bar's left side and updates after every interaction.
**Hover** it for a quick stats overlay; **click** it to open a full stats tab (click again to close).

## What it looks like

| ![Hover overlay showing the full stats breakdown](tooltip.png) | ![Stats tab with the full per-interaction breakdown](panel.png) |
| :------------------------------------------------------------: | :-------------------------------------------------------------: |
|          _Hover the speedometer for a quick overlay_           |                _Click it for the full stats tab_                |

## Setup

Once installed, the extension needs Claude Code to export telemetry to it:

1. On first run it offers to configure Claude Code for you. Accept, or run **`Claude Speedometer: Configure Claude Code Telemetry`** from the Command Palette. This merges the following into `~/.claude/settings.json` (existing settings are preserved):

   ```json
   {
     "env": {
       "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
       "OTEL_LOGS_EXPORTER": "otlp",
       "OTEL_EXPORTER_OTLP_PROTOCOL": "http/json",
       "OTEL_EXPORTER_OTLP_ENDPOINT": "http://localhost:4318",
       "OTEL_LOGS_EXPORT_INTERVAL": "2000"
     }
   }
   ```

1. **Restart Claude Code** so it picks up the new environment.
1. Run a prompt.
   The speedometer updates with the throughput; hover for details.

## Reading the stats

The speedometer shows the **last completed** interaction's tok/s.
It updates when a turn finishes, not while it is still running, so the figure is stable.
The overlay breaks the latest turn into sections:

- **Speed**: output tok/s (output tokens / total request time).
- **Model**: model, plus **reasoning effort** (only when the model supports it) and **Fast mode** (only when it is on).
  A provider namespace is dropped from the id, so `accounts/fireworks/models/glm-5p3` reads as `glm-5p3`.
- **Tokens**: uncached input, output, cache-write, cache-read.
  Uncached input is the part of each prompt neither read from nor written to the cache, often a few tokens per request.
  "Output" counts thinking and visible text together; Claude Code's telemetry does not report them separately.
- **Timing**: total request time and API request count.
- **Cost (estimated)**: spend for the latest interaction and for today.

The stats tab shows the latest turn's speed above these sections:

- **Cost (estimated)**: spend today, this week (from Sunday), this month, and last month.
  The windows are bucketed by **UTC** calendar day, and the totals accrue from when telemetry was enabled and survive turn pruning.
  An interaction on a model Claude Code cannot price reads as `unpriced` unless you have configured a rate for it, and a total containing one is marked `≥`.
  See [Where the Cost Figures Come From](#where-the-cost-figures-come-from) for how the dollar amounts are computed and what they mean.
- **Recent**: up to the last 200 interactions, one row each, with local time, workspace folder, session id, model and effort, input tokens, output tokens, API requests, total request time, speed (tok/s), and cost.
  The table spans the width of the tab, fills the rest of its height, and scrolls within it, sideways too when the tab is too narrow for every column.
  The input count adds up the whole prompt of every request in the interaction, cache reads and writes included.
  In a wide enough tab, columns after it split that count into cache reads, cache writes, and uncached tokens.
  Cells are abbreviated to keep the columns tight: the time drops the year, the workspace shows only its innermost folder, the model id drops a provider namespace (and is cut short where the column is narrow), and the input count and its parts are rounded to three significant figures (`4.25M`).
  Hover any of them for the full value.
  Hovering also splits the input count into cache reads, cache writes, and uncached tokens, notes **Fast mode** on a model when it was on, and says where a cost that Claude Code did not supply came from.
  The session id is the start of the name of the session's `~/.claude/projects/.../<id>.jsonl` transcript, which is also its `claude --resume <id>` handle.

A few things to know about the numbers:

- tok/s is `output tokens / total request time`, summing each API call's wall-clock `duration_ms` (server time plus network and any retries). Tool-execution gaps and time you spend typing or queueing between requests are **not** counted.
- Output tokens, and therefore tok/s, include both thinking and visible text. Claude Code reports a single output count, so the two cannot be separated here.
- One "interaction" sums a single prompt's (`prompt.id`) API calls **to one model**, including tool-call steps and any sub-agents that run on that model.
  Claude Code stamps every request it makes while a prompt is in flight with that prompt's id, including ones it routes to a different model, so the Haiku call that names a new session becomes its own interaction instead of adding its tokens to your turn.
- Stats are **global** across all Claude Code sessions and windows, not filtered to the current workspace.
- Interaction times show the wall-clock time **in your local timezone**.
  The stats tab adds a live "x ago" hint that refreshes on its own, so it stays accurate instead of freezing at the value from the last interaction.

### Where the Cost Figures Come From

Every interaction is costed in one of these ways, and the tab and overlay show which:

| Shown as   | The interaction                      | Source of the figure                           |
| ---------- | ------------------------------------ | ---------------------------------------------- |
| `$0.81`    | went to Anthropic's API              | Claude Code's own `cost_usd`                   |
| `$0.02`    | went elsewhere, and you have a rate  | recomputed here from its token counts          |
| `unpriced` | went elsewhere, and you have no rate | none, and it is never shown as `$0.00` instead |
| `$0.01` | is a web search a tool ran on Anthropic's API | the cost that tool recorded, see [Web Searches Run on Anthropic's API](#web-searches-run-on-anthropics-api) |
| `$0.02` | is an auto mode check a tool ran on Anthropic's API | the cost that tool recorded (`unpriced` where it recorded none), see [Auto Mode Checks Run on Anthropic's API](#auto-mode-checks-run-on-anthropics-api) |

Claude Code computes `cost_usd` client-side, multiplying the token counts the API returns by a pricing table bundled into the CLI.
When no row in that table matches the model id it does not report nothing: it falls back to the default model's rate, so a request served by another provider arrives priced as Claude.
This extension therefore ignores that figure for any request it cannot confirm went to Anthropic, and prices the request from your own rates instead.
Which provider served a request is decided from the base URL, never from the model name, because a gateway can serve a model called `~anthropic/claude-opus-latest` at its own rates.
With one exception: a base-URL reading that says Anthropic is disbelieved when the model id on the response is not one Anthropic's API has (a provider path like `accounts/fireworks/models/glm-5p3` could never be served by api.anthropic.com), because the id is direct evidence while a configured URL can be stale or describe another window's account.
Claude Code also reports with each request whether it went to Anthropic's API or through a custom base URL, and that report outranks any base URL read from configuration.
A request it reports sent through a custom base URL is never priced as Claude on the strength of its model id, even when nothing this extension can read names that URL, and one it reports sent to Anthropic's API keeps Claude Code's figure even where your configuration names another provider.
Once a project's traffic has been attributed anywhere other than Anthropic, later requests from it that Claude Code does not report sending to Anthropic's API are not trusted to Anthropic's rate on the strength of a `claude-` model id alone, so losing the configuration that named your provider leaves them `unpriced` rather than priced as Claude.
A request reported sent to Anthropic's API clears this, as does setting that project's base URL to Anthropic's own or a provider extension reporting Anthropic from a window open on the project, provided this extension can ask it (see [Where the Base URL Comes From](#where-the-base-url-comes-from)).

In practice:

- **Accuracy tracks your Claude Code version, not this extension.** The price table ships inside the CLI, so an outdated Claude Code prices new requests with the stale rates it shipped with. Keep Claude Code updated if you want current rates. Anthropic's own docs call these figures approximations; for authoritative billing use the [Claude Console](https://platform.claude.com/usage).
- **On a Pro/Max subscription the number is not a charge.** Claude Code computes `cost_usd` the same way regardless of how you authenticate, so for subscribers it reads as "what this usage would have cost at standard per-token API prices". It is a value-of-usage gauge; subscription quota consumption is not part of the telemetry.
- **Totals are a floor.** Telemetry is only received while a VS Code window is open to run the receiver, so Claude Code sessions run with every window closed (or started before telemetry was configured) are never recorded. Events that lack a `cost_usd` field count as $0 regardless of their token counts, and a total that leaves out an unpriced interaction is marked `≥`.

### Pricing a Third-Party Provider

Set `claudeSpeedometer.providers` to your provider's rates, in USD per million tokens, nested provider then model:

```jsonc
"claudeSpeedometer.providers": {
  "zai": {
    "endpoint": "https://api.z.ai/api/anthropic",
    "models": {
      "glm-5.3": { "input": 1.4, "output": 4.4, "cacheRead": 0.26, "cacheWrite": 1.4 },
      "glm-5.3-flash": { "input": 0.15, "output": 0.5, "cacheRead": 0.03, "cacheWrite": 0.15 }
    }
  },
  "fireworks": {
    "endpoint": "https://api.fireworks.ai/inference",
    "models": {
      "accounts/fireworks/models/glm-5p3": {
        "input": 1.4, "output": 2.6, "cacheRead": 0.44, "cacheWrite": 1.4,
        "reportedAs": ["accounts/fireworks/models/glm-5p3"]
      }
    }
  }
}
```

The provider name is yours to choose and nothing keys on it.
`endpoint` is the `ANTHROPIC_BASE_URL` its traffic goes to, matched case-insensitively with its path kept; pass a list when one provider answers at several URLs.
Omit `endpoint` and those rates apply only to interactions whose base URL could not be read at all.

**Rates match the model id the response reports, not the one you asked for.**
Those differ on any gateway that resolves a router or an alias server-side: a request to `accounts/fireworks/models/glm-5p3` comes back as `accounts/fireworks/models/glm-5p3` whenever it is streamed, and Claude Code only ever streams.
List the reported ids under `reportedAs` and they price at the same rate.
Matching is exact and there is no wildcard, so a model you have no rate for reads as `unpriced` instead of being absorbed into a blanket figure that looks plausible and is not.

All four rates are required.
A cache write costs 1.25x to 2x the input rate on Anthropic's billing, but only the plain input rate on a gateway that bills input, cached input and output alone, so it cannot be derived from the others.
A model with long-context pricing can also take a `longPrompt` tier, described under [Declaring a Provider This Extension Cannot See](#declaring-a-provider-this-extension-cannot-see).

Where two serving tiers of one model report under the same id, no configuration can separate them, and the rate written against that id wins.
Point your task tiers at one of them, or accept that both are costed alike.

#### Where the Base URL Comes From

A BYOK setup points Claude Code at its provider by setting `ANTHROPIC_BASE_URL`, and the vendor guides differ on where.
Kimi Code and Z.AI Coding document `~/.claude/settings.json`; OpenRouter documents the project's `.claude/settings.local.json`; Fireworks and most others show a shell `export`.
All of them are read, in this order, later winning: `~/.claude/settings.json`, the session's own project `.claude/settings.json` and `.claude/settings.local.json`, then this window's environment.

Each interaction is classified on its own, so a session running one model for your turns and a cheaper one for background work is costed correctly at both rates.
That is the common case on a provider whose guide remaps the task tiers, such as Z.AI putting a flash model on the haiku tier.

Two routes cover a setup where the base URL never lands in a file at all: a shell `export` made in a terminal this window did not inherit, or a tool that sets it on the Claude Code process directly.
Claude Code's own report says only that such a request went through a custom base URL, never which one, so it reads as `unpriced` until one of these names the URL or a rate is declared with no `endpoint`.

- **A BYOK record** in `~/.claude-code-byok/`, declaring which project directories a provider serves and at what rates. It is the only source scoped to the _session's own_ project directory, so it is read first, and it is what lets this window cost a session it has no configuration for. See [Declaring a Provider This Extension Cannot See](#declaring-a-provider-this-extension-cannot-see).
- **A `getBillingContext()` export** from an extension in the same extension host as this one.
  VS Code exposes an extension's exports only within its own extension host, and no host spans two windows, so each window passes its own answer on to the one running the receiver.
  An answer is trusted only for a session rooted inside its window's folders, and where two windows' folders both contain a session, the more specific one wins (see `claudeSpeedometer.billingContextProvider`).
  Under `extensions.experimental.affinity`, where each positive number names an extension host of its own, a provider is asked only when it gets the same number as `zeyutang.claude-speedometer`, or neither gets one.
  A BYOK record is a file, read the same from every extension host, so it works either way.

#### Declaring a Provider This Extension Cannot See

There is a scope mismatch to close.
The receiver ingests every Claude Code session on the machine, since Claude Code's OTEL exporter talks to a single localhost port and only one process can hold it.
What this extension can read for itself reaches less far: the two settings files, and its own environment.
So a session whose base URL lives only in some other process's environment arrives with nothing to attribute it by, and falling back to whatever configuration _is_ readable would stamp one provider's endpoint and rates onto another's traffic: a wrong figure that looks ordinary, which is the failure this whole subsystem exists to prevent.

This extension only ever reads that directory, so it will not exist until something writes it. Create it and drop in a file named whatever you like:

```bash
mkdir -p ~/.claude-code-byok
```

```json
{
  "apiVersion": 1,
  "projectDirs": ["/Users/you/src/project"],
  "endpoint": "https://api.fireworks.ai/inference",
  "costBasis": "unknown",
  "models": [
    {
      "requestedId": "accounts/fireworks/routers/glm-5p3-fast",
      "reportedAs": ["accounts/fireworks/models/glm-5p3"],
      "rate": {
        "input": 2.1,
        "output": 6.6,
        "cacheRead": 0.39,
        "cacheWrite": 2.1
      }
    }
  ]
}
```

That is the whole of it, and it does not expire.
The file is read with `JSON.parse`, so no comments and no trailing commas.

Two further fields exist for an automated writer and are not worth setting by hand.
`pid` and `updatedMs` together express a lease: a record naming a live process, with a timestamp refreshed often enough to still look current, applies only while that process is around, so a tool that exits stops claiming new sessions whether or not it cleaned up.
Interactions it has already priced keep that rate for as long as they are retained, so they do not turn `unpriced` when the record lapses.
Each is checked only when present, which is why the record above, declaring neither, is a standing declaration instead.

**`projectDirs` is the only thing a session is matched on**, and a session matches when its own project directory is one of them or sits inside one, the longest match winning.
Scoping by directory rather than declaring one global answer matches how BYOK is actually configured: a project's own `.claude/settings.local.json` is where some vendor guides put the base URL, so two checkouts on one machine can bill two different providers.
Directories are also the only join available, telemetry carrying a session id and a session id resolving to a directory through its transcript.

`costBasis` is `"unknown"` when Claude Code did not recognize the model and priced it at its default model's rate, which is the only thing the writer knows and this extension cannot infer.
`reportedAs` works exactly as it does in the setting above, and `rate` takes the same four figures.

**A `rate` can add a `longPrompt` tier for a provider's long-context pricing**, which charges a request at dearer rates once its prompt passes a size:

```jsonc
"rate": {
  "input": 2, "output": 10, "cacheRead": 0.1, "cacheWrite": 2.5,
  "longPrompt": {
    "abovePromptTokens": 272000,
    "input": 4, "output": 15, "cacheRead": 0.2, "cacheWrite": 5
  }
}
```

A request whose prompt (its input, cache reads and cache writes together) comes to more than `abovePromptTokens` is charged the tier's rates on every token, its output included, and any other request the ordinary rates, which is how Claude Code prices the same tier in its own `modelPricing` overrides.
The tier needs all five figures, with `abovePromptTokens` a positive whole number, and a model with a malformed tier reads as `unpriced`, as one with a malformed rate does.
A `rate` without the tier prices as before.

**The format carries no credential and has no field for one.**
An endpoint, its model ids and their rates are all that pricing a turn requires.

#### Web Searches Run on Anthropic's API

A tool serving Claude Code on another provider can answer Claude Code's WebSearch with a search of its own on Anthropic's API, which the provider has no way to run.
Claude Code reports that request on the session's provider, under the model Anthropic's reply names, so it would read as `unpriced` there or be priced at that provider's rate.
The tool can append one line per search to `~/.claude-code-byok/web-searches.jsonl`, each a JSON object of this form on a single line:

```json
{
  "v": 1,
  "at": "2026-12-09T18:04:51.207Z",
  "sessionId": "3f0c6b1e-5d2a-4c8e-9b7f-2a1d4e6f8c90",
  "filedUnder": "accounts/fireworks/models/glm-5p3",
  "model": "claude-haiku-5-5",
  "effort": "medium",
  "requestId": "req_011CAbCdEfGhIjKlMnOpQrSt",
  "usage": {
    "input_tokens": 11800,
    "output_tokens": 1250,
    "cache_read_input_tokens": 0,
    "cache_creation_input_tokens": 0,
    "web_search_requests": 1
  },
  "costUsd": 0.011805
}
```

`requestId` is the `request-id` that Anthropic answered with, which Claude Code's telemetry reports for the same request, and it is the only thing a line is matched on.
The request it names becomes an interaction of its own on `model`, billed by Anthropic at `costUsd`, while every other request stays as it was.
`effort`, where a line has it, is the level the tool asked Anthropic for, and labels the interaction in place of the level Claude Code reports, which is the level Claude Code asked of the model it addressed.
A line that lands after its request was recorded still applies, for as long as the interaction is retained.
A line whose `v` is not 1 is skipped, and nothing changes while the file is absent.
This extension only reads the file, and a line carries no query, key or account.

#### Auto Mode Checks Run on Anthropic's API

In auto mode, Claude Code asks each request for Anthropic's server-side check of the tool calls in its reply, which a provider serving another model has no way to run.
A tool serving Claude Code on that provider can run the check on Anthropic's API itself and hand back the verdict, as Anthropic's server does for a Claude model.
Anthropic bills the tool for that call, while Claude Code makes no request of its own, so its telemetry never reports the check.
A check sends the conversation so far and can cost about as much as a turn, so without a record its cost would be missing from the turn and from the day's totals.
The tool can append one line per check to `~/.claude-code-byok/auto-mode-checks.jsonl`, each a JSON object of this form on a single line:

```json
{
  "v": 1,
  "at": "2026-12-17T21:04:51.207Z",
  "sessionId": "3f0c6b1e-5d2a-4c8e-9b7f-2a1d4e6f8c90",
  "filedUnder": "gpt-6.2-astra",
  "model": "claude-opus-5-5",
  "requestId": "req_011CAbCdEfGhIjKlMnOpQrSt",
  "outcome": "not_flagged",
  "usage": {
    "input_tokens": 2300,
    "output_tokens": 180,
    "cache_read_input_tokens": 41200,
    "cache_creation_input_tokens": 0
  },
  "costUsd": 0.02104
}
```

`at` is when the check ended, and `sessionId` is the session's id, which Claude Code sends with each request in its `X-Claude-Code-Session-Id` header and reports in its telemetry as `session.id`.
A check runs while the request whose reply carries its verdict is still open, and Claude Code reports that request only once it has ended, so a line belongs to the interaction of its session's first request to end at or after its `at`.
The checks of one prompt on one `model` show as an interaction of their own, with a request for each line and the token counts in `usage`, billed by Anthropic at the sum of their `costUsd`, which the cost totals include.
A line records no duration, so that interaction shows no request time or speed.
`costUsd` is null where the tool knows no rate for `model`, and such a check still counts its request and tokens, while its interaction reads `unpriced` and any total containing it is marked `≥`.
`requestId` is Anthropic's `request-id` for the check, or null where the reply gave none, and keeps a line from being counted twice, as `sessionId`, `at` and `model` together do where it is null.
`filedUnder` (the model of the session's request whose reply carried the verdict), `outcome` (the verdict, or why there was none) and an optional `why` are not read.
Write each line as its check ends, and it is read before its request is reported.
A line read only after its request was reported still applies, as long as a request of the same session that ended before the check is still retained.
A line whose request has not been reported waits for it for as long as interactions are retained.
A line whose `v` is not 1, or which lacks a usable `at`, `sessionId`, `model` or `usage` object, is skipped, and nothing changes while the file is absent.
This extension only reads the file, and a line carries no tool input, conversation, key or account.

## Settings

| Setting                                    | Default    | Meaning                                                                                                                                          |
| ------------------------------------------ | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `claudeSpeedometer.port`                   | `4318`     | Port the receiver listens on. Must match the OTLP endpoint and be the same in every editor on this machine.                                      |
| `claudeSpeedometer.exportIntervalMs`       | `2000`     | `OTEL_LOGS_EXPORT_INTERVAL` written during auto-config. Lower = more responsive.                                                                 |
| `claudeSpeedometer.statusBarAlignment`     | `left`     | Side of the status bar the speedometer sits on, `left` or `right`.                                                                               |
| `claudeSpeedometer.statusBarPriority`      | `-1000001` | Position within that side, where higher is further left. The default puts the speedometer at the side's right end.                               |
| `claudeSpeedometer.retentionDays`          | `7`        | Discard interactions older than this many days. Daily cost totals, and which projects billed another provider, are kept for 95 days.             |
| `claudeSpeedometer.providers`              | `{}`       | Rates for providers Claude Code cannot price, nested provider then model. See [Pricing a Third-Party Provider](#pricing-a-third-party-provider). |
| `claudeSpeedometer.billingContextProvider` | `auto`     | Which extension to ask where Claude Code is sending requests. `off` asks none, and any other value pins one extension id.                        |

## Uninstalling

Uninstalling leaves two things in place, since another editor may still run the extension and Claude Code's telemetry may serve something else.
To remove them as well:

1. Delete `~/.claude-speedometer/`, the history every window shares, once no editor on the machine runs the extension.
1. Remove the five entries [Setup](#setup) added to the `env` block of `~/.claude/settings.json`, then restart Claude Code.
