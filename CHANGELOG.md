# Changelog

## Unreleased

- The stats tab now goes by one timezone at a time: yours, or UTC once you pick it at the top right.
  The cost totals, the models, both heat maps, the workspaces, and every time shown follow it, and so does the overlay.
  The Cost section therefore has one column, where it had one for each, and your pick is remembered.
- The ranking of the models now fits beside the cost totals in a narrower tab.

## 1.9.8

- The stats tab now ranks the models you used, by their cost, interactions, tokens, cache hit rate, or speed, over today, this week, this month, last month, or the past year.
  Click a column to rank by it, and the tab opens on the ranking you picked last.
  In a wide tab, cache reads, cache writes, and uncached input have columns of their own too.

## 1.9.7

- The Activity heat map can now show input tokens, output tokens, or cost in place of interactions, and the hourly heat map of a workspace follows.
  Hovering a square shows all of them, and the tab opens on the one you picked last.
- Both heat maps now share one color scale, in which a stronger orange means more: brighter in a dark theme, deeper in a light one.
- The hourly heat map now names only Monday, Wednesday, and Friday, as the yearly one does.
- Its squares are now as large as the yearly map's too, so more weeks show at once.

## 1.9.6

- The stats tab now has an Activity heat map, which shades each day of the past year by how many interactions ended on it, whichever model or provider they ran on.
  Darker means more, and hovering a day shows its count and cost.
- The stats tab now goes by workspace, with a table of what each one cost today, this week, this month, last month, and over the past year.
  It opens on the workspace open in the window, and clicking another shows that one's interactions, first by the hour, week by week, then as a list.
  Clicking it again shows those of all workspaces, as the Recent interactions table did.
- The list of interactions goes back up to a year, where the Recent table stopped at the latest 200.
- A wide stats tab now shows the whole id of a session, and a narrower one shows it on hover.
- The stats tab now says how long history is kept, and that Claude Code's `cleanupPeriodDays` setting decides it.
- That setting now also counts where your organization delivers it from a server or, on a Mac, through device management.
- Claude Code's settings and transcripts are now read from where `CLAUDE_CONFIG_DIR` moves them.
- Where interactions from before 1.9.5 are gone and only their cost is known, the heat map and the table of workspaces say so.

## 1.9.5

- The stats can now count your other machines too.
  Put a copy of another machine's `~/.claude-speedometer/` folder in `~/.claude-speedometer/machines/`, and its usage is in the cost totals and in the Recent interactions table, with each machine's part on hover.
- History is now kept for as long as Claude Code keeps its transcripts, which is 30 days unless its `cleanupPeriodDays` setting says otherwise.
  Before, interactions went after 7 days and daily costs after 95.
- History now goes by whole months, and this month and last month always stay.
- When the period gets shorter, including because the setting was removed, the extension asks before it deletes any history.
- Interactions beyond the latest 1,000 now move to `~/.claude-speedometer/history/`, in a file for each month.
- The `claudeSpeedometer.retentionDays` setting is gone, and a value set there no longer counts.

## 1.9.4

- The Cost section of the stats tab now shows each total by the days of your current timezone, named in the column's header (`Local (PST)`), beside the total by UTC days.
  Most days recorded before this version are known only by their UTC total, and a local total that starts or ends within one is marked `≈`.
- Today in the overlay now starts at midnight in your current timezone, which its label names (`Today (PST)`), rather than at midnight UTC.
- The rows of the Recent interactions table now alternate in shade.
- An interaction that runs past midnight UTC now counts only on the day it ends.
  What it had cost by midnight could stay on the day before as well, as on the first day of a new history, and so count twice in the week's and month's totals.
- A total that leaves out an unpriced interaction now stays marked `≥` once that interaction is older than `claudeSpeedometer.retentionDays`, where a later priced one on the same day could clear the mark.

## 1.9.3

- An auto mode check that a tool runs on Anthropic's API for a session on another provider, and records in `~/.claude-code-byok/auto-mode-checks.jsonl`, now shows as an interaction of its own, billed by Anthropic at the recorded cost, where it was missing from the stats tab and from the cost totals.

## 1.9.2

- A web search that a tool runs on Anthropic's API for a session on another provider, and records in `~/.claude-code-byok/web-searches.jsonl`, now shows as an interaction of its own, billed by Anthropic at the recorded cost, where it read as `unpriced` or at the provider's rate.
- A web search recorded in `~/.claude-code-byok/web-searches.jsonl` now shows at the effort level its line gives, where it showed the level Claude Code reported for it.
- An interaction that Claude Code reports sending through a custom base URL, such as an LLM gateway's, now reads as `unpriced` unless you have a rate for it, where a `claude-` model id had it priced as Claude whenever no setting or BYOK record named that URL.
- An interaction that Claude Code reports sending to Anthropic's API now keeps Claude Code's own cost in a project that has billed another provider before, or whose settings, BYOK record or provider extension name another base URL, where it could read as `unpriced` or at that provider's rate.

## 1.9.1

- A rate in a BYOK record or in `claudeSpeedometer.providers` can now carry a `longPrompt` tier for a provider's long-context pricing, charging a request whose prompt passes `abovePromptTokens` the tier's rates on every token, the way Claude Code prices such a tier.
  Each request of an interaction is judged on its own prompt.
- When the stats tab is wide enough, the Recent table now splits the input count into cache reads, cache writes, and uncached tokens in columns of their own.

## 1.9.0

- The overlay's Model section and the stats tab's Recent table now keep the `claude-` prefix of a model id, reading `claude-opus-5-5` rather than `opus-5-5`.
- The overlay no longer blinks at regular intervals while it is open.
  It now shows the time of the latest interaction without the "x ago" hint, which the stats tab keeps.
- The Recent table in the stats tab now spans the width of the tab and adds columns for API requests, total request time, and cost, scrolling sideways when the tab is too narrow for all of them.
  Hovering a model notes when Fast mode was on, and hovering a cost that Claude Code did not supply says where it came from.
- The stats tab drops its Tokens, Timing, Model, and Workspace sections and its cost for the latest interaction, whose figures the Recent table now shows.
- This Week now starts on Sunday rather than Monday.

## 1.8.9

- The speedometer in the status bar now shows a gauge icon instead of a bolt, and the titles of its overlay and the stats tab now begin with Claude Code.
- The speedometer no longer disappears until the next interaction, or covers another extension's status bar item such as a word count, when `extensions.experimental.affinity` runs the two in separate extension hosts.

## 1.8.8

- Tooltips in the stats tab now look and behave like VS Code's own hovers: each appears after `editor.hover.delay` once the pointer reaches a value, and moving straight on to the next value shows its tooltip at once.
  The tab's refresh, every few seconds while Claude Code is working, no longer dismisses them or keeps them from appearing.
- The Recent interactions table now fills the rest of the stats tab and scrolls within it, listing up to the last 200 interactions under a header that stays in view.
  The note below it stays at the bottom of the tab, and once you scroll down, the rows in view stay put as new interactions arrive.
- A warning now appears when `claudeSpeedometer.billingContextProvider` pins an extension this one cannot ask, such as one that `extensions.experimental.affinity` runs in a separate extension host.
- A `claudeSpeedometer.billingContextProvider` value that is not a string, such as a number typed into VS Code's `settings.json`, now reads as `auto`, where it used to stop the extension from starting, or from recording interactions when set while it ran.

## 1.8.7

- The bolt now sits at the right end of the status bar's left side.
  Set `claudeSpeedometer.statusBarAlignment` to `right` to keep it beside the notification bell.
- A change to `claudeSpeedometer.statusBarPriority` now moves the bolt without a reload.
- The stats tab now shows the extension's icon.
- The stats tab, the status bar's context menu, and the overlay's waiting message now read Claude Code Speedometer.

## 1.8.6

- A session resumed after its project folder was renamed or moved now shows the new location under Recent and Workspace, where it showed `-` or the old path.
  A base URL set in that project's `.claude/settings.json` or `.claude/settings.local.json` now applies to its interactions too.
- Input under Recent now counts the whole prompt of every request, cache reads and writes included, where it showed only the uncached remainder, often a few tokens per request.
  It is rounded to three significant figures, and hovering shows the exact count split into cache reads, cache writes, and uncached tokens.
- The Input row of the overlay and the tab now reads Uncached Input, which is what it has always counted.

## 1.8.5

- A provider extension's `getBillingContext()` answer now prices its window's sessions whichever window runs the receiver.
  It used to be read only while its own window ran the receiver, so a session on Anthropic's API in a project that had billed another provider before could read `unpriced` with an unresolved endpoint.
- Where two windows' folders both contain a session, the provider in the window with the more specific folder now answers for it.
- Configuring telemetry now leaves `~/.claude/settings.json` as it is when the file is not valid JSON, reporting why, instead of replacing it with only the telemetry settings.
- A change to `claudeSpeedometer.port` or `claudeSpeedometer.retentionDays` now takes effect in every open window without a reload.
  Before, a window opened ahead of a port change kept the old port, and two windows could overwrite each other's history.
- `claudeSpeedometer.port` and `claudeSpeedometer.retentionDays` now apply machine-wide: they can be set only in user or remote settings, and Settings Sync no longer carries them between machines.
- `~/.claude-speedometer/state.json` is now readable only by your user account, and files left there by a crashed window are cleaned up.

## 1.8.4

- An interaction keeps its cost once the rate that priced it is no longer readable, instead of turning `unpriced`.
  That covers a `~/.claude-code-byok/` record lapsing when the tool that wrote it exits, and a window without the provider extension that supplied the rate, whether it is displaying the interaction or has taken over as leader.
- An interaction still running when its rate lapses now counts toward the totals, rather than marking the day `≥`.
- The stats tab no longer credits `claudeSpeedometer.providers` with a rate that a BYOK record or a provider extension supplied.

## 1.8.3

- Today, week and month totals keep accumulating while a rate is missing.
  1.8.2 held such a day at its last figure, which also held back interactions priced after it, so a total could sit unchanged while spend continued.
  An interaction now keeps the last cost it was priced at, so the day's figure stays whole and new spend still adds to it.
- The `≥` marker is reserved for a total genuinely missing an interaction's cost, which now means one that has never had a rate.
- A project that has billed a provider other than Anthropic is no longer trusted to Anthropic's rate on the strength of a `claude-` model id alone.
  Deleting that project's `~/.claude-code-byok/` record used to leave its interactions priced as Claude rather than as your provider, with nothing marking the figure as wrong.
  They now read as `unpriced` until a rate is configured, and setting the project's base URL to Anthropic's own clears the memory.

## 1.8.2

- Today, week and month totals no longer fall when a rate stops resolving.
  Deleting a `~/.claude-code-byok/` record, or another window taking over as leader without the provider extension that priced those interactions, used to erase cost already recorded for every day inside the retained history.
  Such a day now keeps its figure and is marked `≥`.
- A total stops reading as a lower bound once every interaction behind it can be priced again, rather than keeping the `≥` for as long as the day stays in the ledger.

## 1.8.1

- Interactions on models Claude Code cannot price are no longer costed at Claude's rate, which made a session on another provider report a wrong figure that looked ordinary.
- Added `claudeSpeedometer.providers`, where you can set per-million-token rates for a provider's models, nested provider then model.
  An interaction with no matching rate reads as "unpriced" rather than as free, and any total that leaves one out is marked with a ≥.
  Matching is exact, with no wildcard: a blanket per-endpoint rate would hide the very mismatch the figure is meant to expose.
- Cost is now derived when it is displayed, so correcting a rate also corrects the interactions already recorded.
- The Model section shows the endpoint for an interaction Claude Code could not price itself.
- A long model id is shortened to the name itself, dropping a provider namespace along with the shared `claude-` prefix, so `accounts/fireworks/models/glm-5p3` reads as `glm-5p3`.
  The stats tab keeps the full id on hover.
- A base-URL reading that points at Anthropic is no longer believed when the model id on the response is not one Anthropic's API has, so third-party traffic is no longer priced at Claude's rate when the reading is stale or describes another account.
- Added `claudeSpeedometer.billingContextProvider`, for setups that inject the base URL straight into the Claude Code process.
  An extension in the same window can supply the endpoint and its rates through a `getBillingContext()` export.
- A model entry can now list the ids it is `reportedAs`, so a rate matches a provider that resolves a router or an alias server-side.
  This is what left a Fireworks `routers/glm-5p3-fast` interaction unpriced: the response reports `models/glm-5p3` on every streamed request, and Claude Code only ever streams, so a rate written against the requested id could never match.
- A provider can now declare which project directories it serves, and at what rates, in a BYOK record under `~/.claude-code-byok/`.
  This costs a session whose base URL this extension cannot read, where before it was attributed to whatever provider was readable and so priced third-party traffic at Claude's rate.
  Any tool may write one; the format is documented in the README.
- A `getBillingContext()` export is trusted only for sessions rooted inside its own window's folders, since an extension answers for its own window and applying that to a session belonging to another one would confidently mis-attribute it.

## 1.7.1

- Added a Last Month total to the Cost section.
- The Recent interactions table drops the shared `claude-` prefix from model ids and gives the freed width to the Workspace column.
- The Workspace section shows a longer directory path before ellipsizing.
- The hover's timestamp moved below the tok/s headline, so a long model id no longer widens the popup.

## 1.7.0

- Interactions are now counted per model. A request Claude Code routes to a different model while your prompt runs, such as the Haiku call that names a new session, gets its own row with its own tokens instead of being merged into your turn and relabelling it.
- Added a Workspace column to the Recent interactions table, showing the innermost folder of each interaction's directory, with the full path on hover.
- Tightened the Recent interactions table. Every column is now sized to its content with one shared gutter, so the columns no longer drift apart; token counts take the width they actually reach, timestamps drop the year, and the stats tab is narrower to match. Hover any shortened cell for its full value.

## 1.6.10

- Refine model name overflow in status bar item display

## 1.6.9

- Refine stats display

## 1.6.6

- Trim status bar item display

## 1.6.4

- UTC time for cost aggregatation

## 1.6.3

- Made the hover overlay interactive: the cursor can now move into the popup (it lingers there instead of vanishing when you leave the bolt), and the overlay gained quick links to open the stats tab and configure telemetry.
- Added the throughput definition under the headline number in the stats tab, "Output Tokens (Thinking + Text) / Total Request Time", matching the hover.

## 1.6.2

- Moved the status-bar bolt to the far right, immediately left of the notification bell (or rightmost when the bell is hidden). The default `statusBarPriority` is now `-Number.MAX_SAFE_INTEGER`; raise it to move the bolt further left.
- Gave the bolt a fixed width so it no longer jitters as the speed changes: tok/s now shows one decimal with the integer part padded to three digits. Values of 1,000 tok/s and above gain a thousands separator and widen the item.

## 1.6.1

- Fixed the Cost section showing $0.00 for Today, This Week, and This Month (only the current interaction had a value) after upgrading. The daily ledger used to accrue from live events only, so it started empty and ignored existing history. It now recomputes from the retained turns, banking each day's total with a max so it never shrinks as turns age out, and the leader publishes the rebuilt totals immediately on startup instead of only after the next turn.

## 1.6.0

- Added a Cost section (split out from the old "Cost & Model") showing the estimated spend for the current interaction, today, this week (from Monday), and this month. Totals are summed in local time from a small daily ledger that is kept for ~70 days, so they stay accurate even after older turns are pruned. Model, reasoning effort, and Fast mode now live in their own Model section.
- Interaction times now show the wall-clock time with a live "x ago" hint instead of a relative age that froze at the value captured on the last update. The status-bar overlay and the stats tab refresh on their own so the hint stays current.
- Raised the retained-turn cap from 50 to 1,000 turns. Age-based retention (default 7 days) still applies, so the effective history is whichever limit is reached first.

## 1.5.5

- The Effort row now appears only when the model supports effort configuration, instead of always showing a placeholder. It is read from Claude Code's telemetry, so models that do not report an effort setting omit the row, the same way Fast mode shows only when it is on.
- Tidied the stats tab: dropped the throughput formula from under the headline number (it is still in the footnote and the hover overlay) and clarified the token and timing labels.

## 1.5.4

- Fixed the active-state indicator washing out in light themes. When the stats tab is open the bolt now uses a filled highlight that stays legible in both light and dark themes, instead of a near-white foreground tint that vanished on light backgrounds.
- Scoped turn completion per session. Two Claude Code panels running at once no longer cut each other's turns short or make the bar flip between them; each session's turn is finalized only when that session starts its next prompt or goes quiet.
- Made per-turn counts exactly-once. A redelivered telemetry export whose request id was already counted is now ignored, so tokens, duration, and cost are never double-counted.
- Ordered the Recent list and the "x ago" age by each event's own timestamp rather than the time it was received, so batched exports no longer blur the ordering of close-together turns.
- Clarified that output tokens, and therefore tok/s, include both thinking and visible text; Claude Code reports a single output count. Relabeled the Output rows and corrected the throughput description (summed per-request wall-clock time, including retries).

## 1.5.2

- Removed the time-to-first-token and generation-time readouts and the `speedBasis` setting. Claude Code's telemetry does not report time to first token, so those figures were always empty or identical to total time. The throughput figure is unchanged: output tokens divided by total request time.
- Renamed the "Total Time" field to "Total Request Time" for precision.

## 1.5.1

Initial public release.

- Status-bar bolt showing the output throughput (`tok/s`) of your latest Claude Code interaction, updated when each turn completes.
- Hover overlay and a click-to-open stats tab with a per-interaction breakdown: Speed, Tokens, Timing, Cost & Model (including reasoning effort, and Fast mode when active), Recent interactions, and Context (session id and workspace path).
- One-command telemetry setup (offered on first run): merges the required OTLP environment into `~/.claude/settings.json` without disturbing existing settings.
- One machine-wide speedometer mirrored across every VS Code window, with automatic leader handover when the receiving window closes.
- Settings for the receiver port, speed basis, export interval, status-bar priority, and history retention.
