# Claude Code Speedometer

[![VS Marketplace](https://badgen.net/vs-marketplace/v/zeyutang.claude-speedometer?label=VS%20Marketplace)](https://marketplace.visualstudio.com/items?itemName=zeyutang.claude-speedometer)
[![VS Marketplace downloads](https://badgen.net/vs-marketplace/d/zeyutang.claude-speedometer)](https://marketplace.visualstudio.com/items?itemName=zeyutang.claude-speedometer)
[![Open VSX](https://img.shields.io/open-vsx/v/zeyutang/claude-speedometer?label=Open%20VSX)](https://open-vsx.org/extension/zeyutang/claude-speedometer)
[![Open VSX downloads](https://img.shields.io/open-vsx/dt/zeyutang/claude-speedometer)](https://open-vsx.org/extension/zeyutang/claude-speedometer)

A VS Code status-bar indicator showing the **token throughput and timing of your latest Claude Code interaction**.

The speedometer, a gauge icon followed by `70.2 tok/s`, sits at the right end of the status bar's left side and updates after every interaction.
**Hover** it for a quick stats overlay, and **click** it to open or close a full stats tab.

## What It Looks Like

The pictures show sample data.

<img src="tooltip.png" alt="The overlay above the speedometer, with the latest interaction's speed, model, tokens, timing, and cost" width="440">

![The stats tab, with the latest speed, cost totals, a ranking of the models used, a heat map of the past year, each workspace's costs, and the interactions of one by the hour and as a list](panel.png)

## Setup

1. On first run, the extension offers to configure Claude Code for you.
   Accept, or run **`Claude Speedometer: Configure Claude Code Telemetry`** from the Command Palette at any time.
   This adds the following to `~/.claude/settings.json` and keeps everything else in it:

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
   The speedometer updates once Claude Code has finished answering.

The telemetry stays on your machine, where the extension keeps its history in `~/.claude-speedometer/`.
If you already export Claude Code's telemetry to a collector of your own, these settings send it to the extension instead.

## Reading the Stats

- **Speed** is output tokens divided by total request time, which adds up how long each API request took.
  Time spent running tools or waiting for you is not counted.
  Output tokens include thinking as well as visible text, since Claude Code reports the two as one figure.
- **An interaction** is one prompt's API requests to one model, tool steps and subagents on that model included.
  A request that Claude Code sends to another model along the way, such as the Haiku call that names a new session, is listed on its own.
- **Input** adds up the whole prompt of every request, cache reads and writes included, so it can run to millions of tokens.
  Hover it for the breakdown, which a wide enough tab also shows in columns.
- **Session** is the session's id, which `claude --resume` takes.
  A narrower tab shows only its start, with all of it on hover.
- **Days** start at midnight in your timezone, or at midnight UTC once you pick it at the top right.
  The whole tab follows, down to the times it shows, and so does the overlay.
- **Models** ranks the models you used, at first by what they cost this month.
  Click another column to rank by it, and a button beside the heading for another period, up to the past year.
  Cache Hit is how much of the input was read from the cache.
  A model whose names differ only in capitals, spaces, or dots counts once, as when a gateway calls it `Claude Fable 5.2` and Anthropic `claude-fable-5-2`.
- **Activity** shades each day of the past year by how many interactions ended on it, whichever model or provider they ran on.
  The buttons beside it switch to input tokens, output tokens, or cost, both here and in the hourly map of a workspace.
  A stronger orange means more, compared with your other days, and hovering a day shows all of these.
- **Workspaces** are the folders your sessions run in, each with its costs.
  Click one to see its interactions, first by the hour, week by week, then as a list.
  Click it again to see those of all workspaces.

The stats cover every Claude Code session on your machine, and can [count your other machines](#counting-other-machines) too.
The tables shorten what they show, so hover a cell for its full value.

## Reading the Costs

The stats tab totals your spend for today, this week (from Sunday), this month, and last month.
The overlay shows today, and its label names the timezone that it goes by (`Today (PST)`).

| Shown as   | Meaning                                                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `$0.81`    | Claude Code's own figure, or for a third-party provider, the rates you set applied to the interaction's tokens.                       |
| `unpriced` | The interaction went to a third-party provider, and you have set no rate for it. See [Third-Party Providers](#third-party-providers). |
| `≥ $12.40` | A total that leaves out an `unpriced` interaction, so you spent at least this much.                                                   |
| `≈ $12.40` | A total in your timezone that starts or ends within a day recorded by version 1.9.3 or earlier, which was totaled only by UTC day.    |

Costs are estimates.
For what you are actually billed, see the [Claude Console](https://platform.claude.com/usage).

- **Keep Claude Code updated.**
  Its price table ships inside it, so an outdated version prices new requests at outdated rates.
- **On a Pro or Max subscription, the cost is not a charge.**
  It is what the same usage would have cost at standard API prices, and says nothing about how much of your plan's limits is left.
- **Totals can miss some usage.**
  Requests are recorded only while a VS Code window is open, and only once telemetry is configured.

## How Long History Is Kept

The extension keeps its history for as long as Claude Code keeps its transcripts, with no limit of its own.
That is 30 days, unless `cleanupPeriodDays` says otherwise in `~/.claude/settings.json` or in your organization's managed settings.
The stats tab says which period applies.

- **History goes by whole months.**
  A month is deleted once all of it is older than that, except that this month and last month always stay.
- **You are asked before a shorter period deletes anything.**
  This includes the setting having been removed.
  **Keep** goes on with the longer period, and **Delete** applies the shorter one.
- **The stats tab goes back up to a year.**
  To fill all of it, set `cleanupPeriodDays` to 365 or more, which keeps Claude Code's transcripts for as long too.
- **On Windows, a period that your organization sets in the registry is not seen.**
  Set the same `cleanupPeriodDays` in your own settings for the extension to follow it.
- **Older interactions are in files you can read.**
  Those beyond the latest 1,000 are in `~/.claude-speedometer/history/`, in a file of JSON lines for each month.

## Counting Other Machines

To count another machine's usage with this one's, put a copy of its `~/.claude-speedometer/` folder in `~/.claude-speedometer/machines/` here, under any name:

```text
~/.claude-speedometer/machines/
  old-laptop/                           # a copy of the old laptop's ~/.claude-speedometer/
  studio/                               # a copy of the studio's
```

Its usage is then in the cost totals, the models, the heat map, and the workspaces, and the stats tab says up to when.
Hover a total to see each machine's part of it, and a workspace to see which machine it is on.
A folder with the same path on both machines is one workspace.

- **Keep the copies up to date.**
  The extension only reads them, so a machine is counted up to its last copy.
- **Copy both ways to see everything on both.**
  Each machine counts only the copies it has.
- **Set a provider's rates on the machine that uses it.**
  An interaction counts at what it cost there.
- **Usage that is in two folders counts once.**
  Setting up one machine from a backup of another does not double what came before.

## Third-Party Providers

Claude Code prices a model it does not know at its own default model's rate, so the extension does not show that figure.
Until you set the provider's rates, the interaction reads as `unpriced`, and so does one on a Claude model that you reach through a gateway.

1. Run a prompt on the provider, then hover the interaction's cost in the stats tab.
   The tooltip names the model id and the endpoint to set rates for.
1. Run **`Preferences: Open User Settings (JSON)`** from the Command Palette and add them, with the provider's rates in USD per million tokens:

   ```jsonc
   "claudeSpeedometer.providers": {
     "zai": {
       "endpoint": "https://api.z.ai/api/anthropic",
       "models": {
         "glm-5.3": { "input": 1.4, "output": 4.4, "cacheRead": 0.26, "cacheWrite": 1.4 }
       }
     }
   }
   ```

1. Look at the stats tab again.
   The latest 1,000 interactions are now priced too, while older ones stay as they were.

A few things to get right:

- The name (`zai` here) is yours to choose.
- `endpoint` is the `ANTHROPIC_BASE_URL` you use for the provider, `https://` included, or a list of them.
- Every rate in the example is required.
  Where a provider does not charge separately for cache writes, repeat the input rate.
- Model ids have to match exactly, and there is no wildcard.
  Use the id in the tooltip, which can differ from the one you asked for.
- A model can also take `reportedAs`, for other ids that share its rates, and `longPrompt`, for a provider that charges more for long prompts.
  VS Code describes both as you type them.

### When the Endpoint Is Unresolved

The tooltip says so when the extension cannot tell where the requests went, as when `ANTHROPIC_BASE_URL` is exported in a terminal or set by another tool.
Any of these fixes it:

- Leave `endpoint` out of the provider's entry.
  Its rates then apply to every interaction whose endpoint is unresolved.
- Set `ANTHROPIC_BASE_URL` in the `env` block of `~/.claude/settings.json`, or of the project's `.claude/settings.local.json`.
  This works for new interactions only.
- Declare which projects the provider serves, in a `.json` file of any name in `~/.claude-code-byok/`.
  This too works for new interactions only, in those folders and any folder inside them, until you delete the file:

  ```json
  {
    "apiVersion": 1,
    "projectDirs": ["/Users/you/src/project"],
    "endpoint": "https://api.fireworks.ai/inference",
    "models": [
      {
        "requestedId": "accounts/fireworks/models/glm-5p3",
        "rate": {
          "input": 1.4,
          "output": 2.6,
          "cacheRead": 0.44,
          "cacheWrite": 1.4
        }
      }
    ]
  }
  ```

A tool that runs Claude Code on another provider can write such files itself, and can log the web searches and auto mode checks it runs on Anthropic's API, which are then listed as interactions of their own.
The formats are described in [byokRecords.ts](src/byokRecords.ts), [webSearches.ts](src/webSearches.ts), and [autoModeChecks.ts](src/autoModeChecks.ts).

## Settings

| Setting                                    | Default    | Meaning                                                                                                                                                            |
| ------------------------------------------ | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `claudeSpeedometer.port`                   | `4318`     | Port the extension receives telemetry on. Use the same one in every editor on this machine, and configure telemetry again (see [Setup](#setup)) after changing it. |
| `claudeSpeedometer.exportIntervalMs`       | `2000`     | How often Claude Code sends its telemetry, in ms. Like the port, it takes effect once telemetry is configured again.                                               |
| `claudeSpeedometer.statusBarAlignment`     | `left`     | Side of the status bar the speedometer sits on, `left` or `right`.                                                                                                 |
| `claudeSpeedometer.statusBarPriority`      | `-1000001` | Position within that side, where higher is further left.                                                                                                           |
| `claudeSpeedometer.providers`              | `{}`       | Rates for [Third-Party Providers](#third-party-providers).                                                                                                         |
| `claudeSpeedometer.billingContextProvider` | `auto`     | Which extension to ask for your provider's endpoint and rates, where one manages them. `auto` finds it, `off` asks none, and an extension id asks only that one.   |

## Uninstalling

Uninstalling leaves the extension's history and Claude Code's telemetry settings in place.
To remove them as well:

1. Delete `~/.claude-speedometer/`, once no editor on the machine runs the extension.
1. Remove the entries [Setup](#setup) added to the `env` block of `~/.claude/settings.json`, then restart Claude Code.
