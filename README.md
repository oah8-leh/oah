# OAH (Orca Auto Hand-off) v0.26.1

**Terminal hand-offs, early account switching, and OpenCode / Hermes local-model recovery for Orca.**

OAH uses your saved **Claude, Codex and Antigravity** accounts (including custom account names and paused accounts from Orca) to hand off terminal sessions and switch accounts before quota runs out, and also provides resilient auto-continue retries for local **OpenCode** and **Hermes** models (LM Studio, Ollama, vLLM, llama.cpp, or custom local providers) without switching models. Orca handles confirmed chat limits and can also move eligible terminal sessions when they hit a usage limit: Claude since **1.4.302**, Codex and Antigravity since **1.4.304**. OAH gives Orca the first chance on those terminal limits, then handles the hand-off itself if Orca does not move the session. OAH also handles early switching, SSH sessions, waiting for a reset, and fallback. Account switching requires Orca's **Switch accounts automatically** setting on each host.

The name also echoes **OA̍H**, a Taigi Pe̍h-ōe-jī word meaning “alive.”

Product page: <https://oah8-leh.github.io/>

## Why OAH

Orca owns accounts, credentials, pauses, account order, and its native response to confirmed limits. OAH adds quota-aware planning and terminal hand-off management: it can move before a limit, protect and resume terminal work, wait for an account to reset, and cover paired-host or other cases Orca does not move itself.

| Capability | Orca | OAH |
|---|---|---|
| Accounts and sign-in | Owns saved accounts, credentials, pause controls, and account order | Uses Orca's accounts, pauses, and order; does not handle provider credentials |
| Confirmed limits | Switches eligible chats and local terminals at a limit, then continues supported sessions | Gives Orca first chance, records its terminal moves, and handles sessions Orca cannot move |
| Before a limit | No quota-runway hand-off | Can use live usage and burn rate to hand off eligible sessions early |
| Terminal continuity | Continues sessions it can resume after its own switch | Resumes terminal sessions by ID, restores supported unsent text, or supplies a structured summary if exact resume fails |
| Reset and waiting | Continues eligible chats when their limits reset | Can park terminal sessions until an account resets and resume them automatically |
| A second limit soon after | A chat that hits a limit again on a turn Orca continued by itself is not switched again; it waits for that account's reset | Changes the selected account when it is spent, so the next turn uses one with room |
| Back to a preferred account | Takes the next account after the current one; never returns by itself | In **Orca's order** mode, returns to a higher account once it has room again |
| Cooldowns | Sets an account aside until the reset the limit names, or 5 hours; only that time ends it | Ends a cooldown early when a reading shows the account refilled; after Orca's own move, keeps Orca's 5 hours when no reset is known |
| Hosts and visibility | Native account settings and limit switching | Local and paired-host terminal hand-offs, usage across accounts, runway, cooldowns, history (Orca's terminal moves included, with a notice), waiting sessions, and a CLI |
| Local OpenCode & Hermes models | Runs OpenCode (`opencode` / `opencode2`) and Hermes (`hermes`) sessions | Bounded auto-continue retries on eligible local models (LM Studio, Ollama, vLLM, llama.cpp, or custom local providers) on transient failures without switching models, for both terminals and Orca chats |

OAH complements Orca by handling the work around a switch: spotting low runway, choosing a destination using Orca's order or live quota, keeping the session safe while moving it, and waiting when all accounts are spent. Orca remains the source of truth for accounts and credentials.

---

## Install

1. **Add accounts in Orca:** Open **Orca → Settings → AI Provider Accounts** and sign in to at least two accounts for a service (e.g., two Claude or Codex accounts).
2. **Install & approve OAH:**

   ```sh
   orca plugin install oah8-leh/oah
   ```

   Orca lists the requested capabilities and prints the exact approval command (`orca plugin install oah8-leh/oah --approve ap1-…`). Run that command to enable the plugin.
   *(The panel's **Update** tab tells you when a new version is out and updates OAH for you. Orca lists the plugin as `oah8-leh.oah` and puts that key in front of each notification. To install from a local checkout, run `orca plugin install . --json` and approve with the printed fingerprint. An install made from the old address (`ngoohebi/orca-auto-handoff`) keeps its key `ngoohebi.oah` and keeps updating, since GitHub forwards the old address; to get the new key, run `orca plugin uninstall ngoohebi.oah` and install again as above. Your accounts, settings and history are kept, since they live in `~/.orca/oah`.)*
3. **Complete Orca setup.** On each Orca host you use with OAH, turn on **Switch accounts automatically** in **Settings → AI Provider Accounts** (on older Orca builds before v1.4.292, first enable **Account order and auto-switching** in **Settings → Experimental**). OAH requires this opt-in for automatic and manual hand-offs, and respects any accounts you pause in Orca. Its panel and `oah status` show the setup instructions until the host confirms it.
4. **Open the OAH panel.** Click the **OAH** gauge icon in Orca's right sidebar. The defaults are **Auto · Early when away**, **Live quota** on, and **Claude status line** on.

---

## How It Works

### Same-Service Account Pooling & Hand-off
- **Claude (exact resume):** Cools down the limited account, selects the next healthy Claude account (`orca account select`), safely closes the old pane, resumes the exact same session (`agent.resume`), types the configured continuation message (Orca's wording by default), restores plain unsent text via bracketed paste, and adopts the new pane into a real tab. If the resume fails after the old pane closed (for example the next account's sign-in expired), OAH tries the same account again, then up to two other accounts, before giving up.
- **Codex and Antigravity (exact resume, summary as fallback):** At a real limit (or when you click **Early hand off**), OAH resumes the same session on the next account by its ID (`agent.resume`): Orca's session ID for the tab when it has one; else the ID from Orca's Agent Session History, taken only when exactly one session of that agent runs in the workspace, so it cannot be another tab's; otherwise OAH ends the agent with `/exit` and reads the resume line it prints (`codex resume <id>`, `agy --conversation=<id>`). If no ID is printed, or the new account cannot open the session, it falls back to the summary hand-off below. If both fail after the agent was ended, the notification gives the command to resume it by hand. Turn this off with `exact_resume` to always use the summary.
- **Summary hand-off (the fallback for Codex and Antigravity):** when a session cannot be resumed by its ID, OAH hands it off into a new session with a structured summary (≤4,096 chars) laid out like Orca's own **Hand off to agent** prompt: the stop reason, session title and Orca task, branch, the session's **last user prompt** and **last assistant update** (read with `orca agent list`/`read`; nudges like `Continue.` or `cont` are skipped), `git status`, `git diff --stat`, and the newest terminal output to fill the rest. It marks the quoted context as reference data only (not instructions), and tells the new agent to check the workspace first, then continue, or say the task is done and wait. The old pane closes only once the new session has the summary. If the new session stops on a trust or sign-in prompt, the old pane stays open and OAH asks you to answer the prompt instead of launching again.
- **Chats (Orca's chat view).** A Claude, Codex or Antigravity chat uses the selected account for each new turn. OAH can change that selection when quota runs low, including while you are at Orca with **Early when away**. A turn already running finishes on its original account. Antigravity chats signed in with an API key keep their original account and wait for its reset.
- **Native Claude, Codex, and Antigravity chat switching.** Orca handles confirmed chat limits using its saved account order (Claude and Codex since 1.4.292; Antigravity since 1.4.304). When quota is exhausted and a recent chat is present, OAH gives Orca 30 seconds to switch before its quota-based fallback can run. A switch observed during that wait starts OAH's usual cooldown. OAH reads Orca's account order and paused-account list for its own choices too. With automatic account switching on, Orca continues eligible chats after its switch; OAH does not need to mirror the separate auto-continue setting. [Orca PR #55258](https://github.com/stablyai/orca/pull/55258)
- **Terminal limits in Orca 1.4.302 and later (Claude), 1.4.304 and later (Codex, Antigravity).** Orca can switch an eligible local terminal session to another saved account and continue it in place when it reaches a usage limit. OAH recognizes the limit and gives Orca up to 30 seconds to move the session. This covers a model's own weekly limit too, which Orca also answers by changing the account. OAH reads Orca's version (`status.get`) to know, and does not change that service's selection during the wait, since that would stop Orca's switch. If Orca moves it, OAH cools the account that hit the limit (for a model's limit, notes that model as used up there), writes it in History as *moved by Orca*, and shows a notice, since Orca's own is quiet for terminals. If Orca does not move it in that time, OAH carries out its usual hand-off: for example Orca had no account ready (OAH then waits for the reset and continues), or the pane cannot follow (Claude Agent Teams). Orca also moves a Claude or Antigravity terminal whose turn ends on an account that is no longer selected and that Orca has marked as cooling down. When such a pane stops at a limit, OAH gives Orca 15 seconds to restart it on the selected account and notes the move the same way. Since **1.4.320**, switching host accounts with **Switch accounts automatically** on also makes Orca continue eligible usage-limited chats and local terminals in place; if Orca already moves a waiting or handing-off terminal onto the selected account, OAH records it as *moved by Orca* instead of moving it a second time. It does not count a pane you closed. Codex is Orca's only while its *share history across accounts* setting is on (the default); off, Orca cannot resume a Codex session on another account, so OAH hands it off at once. Orca does not move a Codex pane on 1.4.302 or 1.4.303, or an Antigravity pane on the selected account before 1.4.304. OAH continues to handle early moves, sessions Orca cannot move, and sessions on SSH.
- **Antigravity limit notices:** OAH reads the same notices Orca counts as a usage limit: account, third-party and weekly quota, the 5-hour and weekly limits, a model's own quota or capacity, an empty prepaid balance or AI credits balance (since **1.4.315**), and the Google Workspace usage limit notice (`Your usage limit has been reached`, since **1.4.320**). Balance and Workspace notices name no reset time, so the account is set aside for `default_cooldown_minutes` (Orca's 5 hours when Orca moved the session).
- **Who restarts terminal sessions (`terminal_handoff`):** By default OAH does, as described above, one session at a time. For account changes OAH initiates, Orca itself restarts every running Claude or Antigravity terminal session unless OAH asks it to leave them where they are (the `movesRunningSessions` option of Orca's select call). OAH uses that option for its own one-at-a-time hand-offs. When the option cannot be used (Orca's runtime client is not found and OAH falls back to `orca account select`), Orca may restart them; setting Orca to **Never restart** prevents it. Set to **Orca** (experimental: OAH cannot see what Orca restarts, so it goes by what Orca lists), OAH only selects the next account for Claude and Antigravity terminal sessions and leaves the restart to Orca, which does so unless its *When you switch accounts while Claude is running in terminals* setting (Settings → AI Provider Accounts) is **Never restart**; then sessions stay where they are. (On a headless Orca server, **Ask** also leaves them until someone answers.) Orca's own 1.4.302+ limit switch is separate from this setting: OAH lets Orca move eligible Claude sessions at a limit first, as described above. Other services, and hand-offs you start by hand, still use OAH.
- **Terminal sessions move at a limit:** when another account has room, OAH can hand off a terminal session even if its own account resets in a few minutes or the next account has little room left. Early and idle hand-offs leave the session in place if its account resets within 5 minutes, because a hand-off re-reads the whole conversation.
- **When every account is used up:** Sessions wait for the earliest reset and continue automatically (or stop if *When everything is used up* is set to *Stop*). If a waiting session's own account resets first, it continues right where it is.
- **Account order and pauses:** OAH reads the order and paused accounts from Orca. Change them in **Settings → AI Provider Accounts**; the Accounts tab lists the active account first, the others in that order, and marks paused accounts. On a host without an Orca window (a headless `orca serve`), `oah order up|down <account>` moves an account in Orca's own order and writes it there, so Orca and OAH still share one list. Pauses can only be changed in Orca's Settings: Orca does not let plugins change them. OAH's **Orca's order** mode treats the list as a preference ranking and returns to a higher-ranked account when its quota is available again. Auto still ranks by live quota and runway, using Orca's order to break ties. Existing OAH-only order and hold-out values are ignored.

### Several Sessions at a Limit at Once
- **Spread over the accounts (Auto):** sessions moved onto an account in the last minute count as sessions already there when Auto projects each account's runway, so the next session of a burst goes to the account with the most room left after them.
- **First messages one after another (both modes):** the second session resumed on the same account within a minute waits 15 s before its first message, the third 30 s, and so on (at most 60 s), so they do not all start a turn in the same second. The wait runs after the hand-off, without holding up the other sessions, and the usual checks (a turn already running, unsent text in the box) come after it.

### OpenCode & Hermes Local-Model Recovery
OAH recovers local-host **OpenCode** (`opencode` and `opencode2`) and **Hermes** (`hermes`) main sessions—both **terminals** and **Orca chats**—when a local LLM fails with a transient error:
- **Local provider detection & opt-in:** Recognizes **LM Studio**, **Ollama**, **vLLM**, and **llama.cpp** automatically by provider source, and lets you explicitly mark custom configured OpenCode or Hermes providers as local. Selection is the opt-in: choose an explicit model list or enable **All detected local models** (which auto-includes newly discovered local models and lists them in Settings for review). Leaving the eligible list empty keeps recovery off. OpenCode and Hermes config files are never modified.
- **Global defaults with workspace overrides:** Eligible models and exclusions live in OAH Settings (`~/.orca/oah/config.json`) independently for OpenCode and Hermes. Workspaces inherit the global list by default; setting a workspace override replaces the global list for that workspace.
- **Transient errors & dual safety guards:** Retries only recognized transient failures (connection/network errors, timeouts, rate limits, server overload, and 5xx errors). Authentication/configuration errors, context-length limits, malformed/empty responses, and refusals are never retried automatically. Recovery runs only on main sessions (subagents with a parent session and Hermes cron/subagent jobs are ignored) and requires both a structured transient failure (OpenCode `idle` error or Hermes `failed_turn` metadata in `~/.hermes/state.db`) and a safely idle session with no unsent draft. Ambiguous session matches or unavailable session interfaces are left untouched with a clear reason.
- **Bounded retries & backoff (no model switching):** Uses a per-turn retry budget (default **6** automatic retry sends, excluding the original failed request) that resets after a successful assistant turn. On a failure, OAH retries the current local model in place—never switching to a different model—using Fibonacci backoff capped at **2 minutes**. Provider-reported `Retry-After` delays are honored up to 2 minutes; longer requested waits stop automatic recovery and show when to retry. OAH sends a brief continuation prompt (`Continue where you left off.` by default).
- **In-place control, live status & manual retry:** Continues OpenCode sessions in place through OpenCode's session interface (or `orca agent send` for Orca chats), and continues Hermes sessions in place via `orca agent send` (Orca chats) or `terminal.sendText` (Orca terminals, after verifying the input box is empty). While recovery runs, the OAH panel shows the active model and retry count; when recovery stops, it shows the stop reason and offers **Try again** to start a fresh 6-retry budget on the current model while keeping session context intact. Recovery events are stored in the same 7-day History log with metadata only (model names, attempt counts, error categories, timestamps, outcomes, and stop reasons—never conversation text or raw error bodies).

### Direct Live Quota (on by default)
Orca is the primary source of usage (OAH reads Orca's local socket in ~1 ms, using stale-only refreshes within Orca's throttles). Because Orca only polls the active account while you are using Orca, **Live quota** fills missing or stale readings (>15 min for Claude, >10 min for other services) directly from each provider using the sign-in Orca already saved:

| Provider | Direct Quota Source | Notes |
|---|---|---|
| **Claude** | OAuth profile check → Anthropic usage API | If a saved sign-in is expired, OAH runs Claude Code's own `claude -p /usage` for that profile (at most every 15 min) so Claude Code renews it. OAH never writes the Keychain. |
| **Codex** | Direct Codex usage API per managed profile | Verified by account ID; gates on `ordinaryUsageAllowed` (ignoring the `codex_bengalfox` Spark bucket). |
| **Antigravity** | Google identity check → Cloud Code quota API | Direct check for the account signed in on this Mac; falls back to Orca's cached readings for other saved profiles. The Gemini 5h bucket is the session window; the Claude/GPT pool is shown as the model window, so a full Claude/GPT pool alone does not mark the account as used up, under any `model_window_policy`. |

Turn **Live quota** off in Settings if you prefer usage strictly from Orca.

### Smart Forecasting & 3-State Circuit Breaker
- **Auto (`smart`) vs. Orca's order (`my-order`):**
  - *Auto* ranks accounts by projected runway (2-sample burn rate + nested whole-window projection `usedPercent / elapsedFraction` with a 5% minimum elapsed guard), spends expiring weekly quota (`>15%` left, `<48h` to reset) first, and avoids flapping (`leftLow`). A monthly quota counts too: it uses the weekly low threshold, and History names the month when it is the reason.
  - *Orca's order* follows the ranking in Orca Settings and switches back to higher-priority accounts once they recover.
- **Formal 3-State Circuit Breaker (`closed` / `open` / `half_open`):** Cooldowns open the circuit; after expiry, seats enter `half_open` and stay behind healthy `closed` seats until a clean turn completes (or **End cooldown** resets it).
- **A model's own weekly limit (`model_window_policy`):** Some models have a weekly limit of their own (Claude Fable), often the first one hit. OAH treats it as that model used up on one account, not as the account used up:
  - **It counts only for a session that runs that model.** OAH reads the model from the Claude status line or from a limit message that names it. If the model is unreadable after a resume, OAH remembers which session hit the limit and avoids sending it back to that account while the limit is active. Other sessions with no model reading can still use the account. The limit leaves the account selection for new sessions and chats alone.
  - **Where such a session goes:** to an account known to have room for that model, then to one not known to be full in it. At a limit of the account itself, when neither exists, to any account with room.
  - **The setting says what changes first when it runs out.** `fallback-model` (*Change the model*, the default): at the limit, the next model in `model_fallback` on the same account; with none set or left, an account with room for that model. `rotate` (*Change the account*): an account with room for that model, early like the weekly limit (*Early when away*) and at the limit; `model_fallback` only when no account has room. `ignore`: model limits are not read, and a session that hits one is handled as with `fallback-model`. When nothing has room, the session waits for that model's reset.
  - **The account stays in use.** A model's limit message no longer cools the account: it notes that model as used up there until its reset (the Accounts tab says "Fable is used up here; other models still work", and **End cooldown** clears it). Every model's window is kept and shown as its own bar.

### Quiet 4-Tab Orca Panel
- **Fits any sidebar width:** In a narrow sidebar, usage bars keep a readable track and their readings, account actions and waiting-session buttons wrap to the next line instead of squeezing, and only the tab strip scrolls sideways. In a wide sidebar, services and the main settings sit side by side in columns, and the panel stops at a readable width (960 px).
- **Minimal header:** The global switch sits alone on the first line (`OAH (Orca Auto Hand-off) v0.26.1`), with current state, reading age, and refresh icon directly below.
- **Accounts:** Monochrome, hairline-divided rows list the active account first, then follow Orca's account order, and show Orca-paused accounts. Actions include **Early hand off** and **End cooldown**. **Early hand off** moves the on-screen session and keeps automatic hand-off ON. The focused service follows tab switches within ~1 second. Active or stopped OpenCode and Hermes local-model recoveries appear in status callouts above the tabs with active model, retry count, stop reason, and **Try again**.
- **History:** Entries grouped by day (failed hand-offs highlighted in danger tone), including OpenCode and Hermes local-model retries, recoveries, and stop reasons.
- **Settings:** 6 core settings up front, grouped **Advanced** fine-tuning below, dedicated **OpenCode local recovery** and **Hermes local recovery** sections (with live local provider/model discovery, custom local provider toggles, and workspace overrides), and explicit **Save / Undo** buttons for typed values.
- **Update:** Installed and latest version, **Check now**, the release notes, **Update now**, **Remind me later** and **Skip this version**, the update switches, and a log of recent updates. The bottom of Settings and Update links the website, source and issues.

### Updates
- **Checks (`update_check`, on by default):** OAH looks for a newer `vX.Y.Z` release tag on GitHub every 12 hours (with an ETag, so an unchanged answer costs nothing; `git ls-remote` when GitHub's API refuses). A new version shows once as an Orca notification, as a reminder above the panel's tabs, and as **Update · new** on the tab.
- **Update now:** runs `orca plugin update <plugin key>`. Orca restarts the plugin and the daemon with the new code; the Update tab then says **Updated 0.8.1 → 0.9.0**. A folder install gets **Re-copy from folder** (pull the newest code into the folder first); a development plugin is reloaded with `orca plugin dev reload`.
- **Automatic update (`auto_update`, off by default):** installs a new version by itself an hour after it is released, while no hand-off is running, held or waiting and you have been away from Orca for 10 minutes. Failed tries come back after 1 h, 6 h and 24 h, then are left to you. Installs from GitHub or a catalog only.
- **Approval:** a version that asks Orca for more access (new capabilities, settings, commands or panels) is never installed by itself. Orca answers `approval_required`; the Update tab shows the exact `orca plugin update … --approve …` command to run, so you see what it asks for first.

### Session Safety & Global Claude Status Line
- **Session-on-screen care (`active_terminal`):** `ask` (default: asks in the panel, waits while you are using Orca, then counts down: you count as using Orca for 60 s after your last activity, and the countdown lasts 20 s), `wait` (wait for tab switch), or `now`. A `careful` setting from 0.9 reads as `ask`.
- **Jobs in the session's tab (`protect_background_jobs`, on by default):** a hand-off closes the session's tab, and with it whatever else runs there. Before closing it, OAH looks at the tab's processes (`ps`, by Orca's terminal handle; `lsof` for listening ports). When something you started there still runs (a dev server, a build, a watcher), a limit does not close the tab: the session waits, you are told once, and the panel offers **Hand off anyway** or **Don't hand off**. It hands off by itself once the job ends. Early and idle hand-offs simply leave such a session alone. The agent's own tools don't count, except a server it started that listens on a port. Tabs on a paired Orca server are not looked at.
- **Waiting sessions, your call:** a session held for unsent text that cannot go along (a pasted image, queued messages, a service that starts anew) offers **Keep text in History and hand off**: it hands off only while the input box still holds the text shown, and the text is kept with the History entry to copy. Any session waiting at a limit offers **Wait here for reset**: it stops looking for another account and continues where it is once its own account resets.
- **Heads-up before your next prompt:** the session on screen is never handed off early by itself (unless *Session on screen* is *Move right away* and you are away). When its turn ends on an account that is nearly used up (by the early hand-off settings, also while you are at Orca), the Accounts tab shows "*account* is nearly used up (…). Hand this session off to *next account* before your next prompt?" with **Hand off** (the same early hand-off as the account's button) and **Dismiss**, and the Claude status line marks that pane's row with `▲ low: hand off in OAH`. No notification, and nothing moves by itself. It goes away when the next turn starts, when the session is handed off, when the account is no longer low, or when dismissed (until the next turn).
- **Move back:** for 10 minutes after a hand-off, History offers **Move back** on the newest one, which moves the session back to the account it left (unless that account is cooling, or the session is mid-turn).
- **Unsent draft guard:** Reads the input box twice before closing; aborts if typing is in progress, restores plain text (≤4,000 chars) unsent on Claude, and parks panes with queued messages or pasted images.
- **Global Claude status line (`console_statusline`, on by default):** One switch in Settings shows live multi-account usage bars at the bottom of Claude Code across every workspace on this computer (~40 ms), in Orca terminals only (Claude started from another terminal shows just your own status line), keeping any existing status line above OAH's rows and matching launcher config dirs (such as ClaudeBar) automatically. It also installs OAH's `StopFailure` hook in each workspace's `.claude/settings.local.json` for instant rate-limit detection; turning it off removes both and restores your previous settings.
- **Instant `StopFailure` hook:** Installed automatically alongside `console_statusline` for zero-regex Claude limit detection. When the hook sends only a folder (without a `terminalId` or `sessionId`), OAH acts only if exactly one Claude pane runs in that worktree.
- **Sessions parked at a limit** keep waiting through `/clear` or `/compact`, which give the session a new ID.
- **Always a way back:** when a hand-off fails after the old session was closed (Claude) or ended to read its ID (Codex, Antigravity), the notification and History give the command that resumes it by hand (`claude --resume <id>`, `codex resume <id>`, `agy --conversation=<id>`), with the session ID.
- **Banners are checked:** a limit banner with no reset time, on an account whose live reading shows plenty of room (under 90 %), is looked at again at the next tick (≤30 s) before an account is cooled or a pane closed, so text that only looks like a banner (tool output quoting a limit) moves nothing once the session goes on. A reset time, Claude's own `⚠ Usage limit reached` warning or the `StopFailure` hook confirm a limit at once.
- **Notifications name the service:** Orca shows each one as `<plugin key>: <service>` (for example `oah8-leh.oah: Claude`), with what happened below it. Orca adds the plugin key itself; a notice about no single service is titled `Notice`.
- **Sleep-safe countdowns:** a countdown for the session on screen that ran out while the computer slept starts over when it wakes, instead of handing the session off the moment the lid opens.
- **Sessions Orca has no record of** (e.g. started with another launcher's login, such as ClaudeBar): at a limit OAH leaves the tab open, finds the session itself (from the Claude status line, or the tab's `claude` process), copies its transcript to the active account, and shows the one command that resumes it there: `cd <folder> && CLAUDE_CONFIG_DIR=<active account> command claude --resume <session id>` (naming the account, so a launcher's `claude` shell function cannot send it to another login).

---

## Settings

All settings are in the **OAH** panel's **Settings** tab (stored in `~/.orca/oah/config.json`):

### Core Settings
| Setting | Key | Default | Choices | What it does |
|---|---|---|---|---|
| **Pick the next account** | `pick` | `smart` | `smart`, `my-order` | Auto (runway + expiring quota) vs. Orca's order |
| **When to hand off** | `timing` | `early` | `early`, `at-limit` | Early when away (Claude) vs. At limit only |
| **When everything is used up** | `when_all_used` | `wait` | `wait`, `stop` | Wait for earliest reset vs. Stop |
| **Session on screen** | `active_terminal` | `ask` | `ask`, `wait`, `now` | Extra care for the session currently shown in Orca |
| **Live quota** | `direct_quota` | `true` | boolean | Fill missing/stale Orca readings directly from providers |
| **Claude status line** | `console_statusline` | `true` | boolean | Show multi-account usage rows in Claude Code across workspaces |
| **Check for updates** | `update_check` | `true` | boolean | Look for a new OAH version every 12 h and remind once per version (Update tab) |
| **Update automatically** | `auto_update` | `false` | boolean | Install new versions by itself while quiet and away (Update tab) |

### Advanced Settings
| Key | Default | Range / Choices | Purpose |
|---|---|---|---|
| `away_minutes` | `10` | `0–240` min | Inactivity before early hand-offs start (`0` = always) |
| `early_minutes` | `10` | `1–120` min | Runway horizon before handing off early |
| `early_percent_left` | `1` | `0–50` % | Fixed 5h floor regardless of pace (`0` = pace only) |
| `idle_minutes` | `15` | `0–1440` min | Idle hand-off threshold (`0` = never) |
| `switch_cooldown_minutes` | `5` | `0–240` min | Minimum interval between automatic early switches |
| `active_countdown_seconds` | `20` | `10–3600` s | Countdown duration before moving an on-screen session |
| `active_presence_seconds` | `60` | `10–3600` s | How long activity counts as being at Orca |
| `active_reminder_minutes` | `10` | `0–1440` min | One reminder when an on-screen session waits this long (`0` = none) |
| `exact_resume` | `true` | boolean | Resume Codex/Antigravity sessions by ID (Orca's, the one in Orca's Agent Session History, or the one printed after `/exit`), summary hand-off as fallback |
| `terminal_handoff` | `oah` | `oah` / `orca` | Who restarts terminal sessions: OAH (close, resume, continue), or Orca's own restart after OAH selects the account (Claude and Antigravity; not when Orca is set to **Never restart**) |
| `restore_unsent_text` | `true` | boolean | Restore plain unsent text via bracketed paste (Claude) |
| `protect_background_jobs` | `true` | boolean | Keep a session whose tab runs a job you started (dev server, build) until you say **Hand off anyway** or the job ends; early hand-offs leave it alone |
| `auto_message` | `Continue where you left off. Retry with the same models you were using, including for subagents.` | text | First message typed after a limit/API error interruption |
| `max_api_retries` | `6` | `0–50` | Fibonacci-backoff retries on 5xx / overloaded errors |
| `model_fallback` | empty | `claude=sonnet,haiku` | Models to switch to on the same account when a model hits its own limit, in order |
| `model_window_policy` | `fallback-model` | `fallback-model`, `rotate`, `ignore` | What changes when a model's own weekly limit (Fable) runs out for a session that uses it: the model first, the account first (early too), or nothing until its limit message |
| `default_cooldown_minutes` | `60` | `1–1440` min | Cooldown when a limit banner omits a reset time (after a move Orca made itself, Orca's 5 hours instead) |
| `poll_interval_seconds` | `60` | `15–3600` s | Background Orca usage poll cadence |
| `skip_shell_wrappers` | `true` | boolean | Start agents with `command claude` / `command codex` / … so a shell function or alias of the same name (e.g. ClaudeBar's **In use**) can't override the account Orca chose. A custom **Command** set in Orca is left alone |
| `console_statusline_format` | `bars` | `bars`, `compact`, `minimal` | Layout style for the Claude Code console status line |
| `service_claude` / `service_codex` / `service_antigravity` | `true` | boolean | Per-service automatic hand-off toggles |
| `orca_cli_path` | empty | path | Custom `orca` CLI binary path if not auto-detected |

### OpenCode & Hermes Local Recovery Settings
Both OpenCode (`opencode_*`) and Hermes (`hermes_*`) expose the same set of settings:

| Key | Default | Range / Format | Purpose |
|---|---|---|---|
| `opencode_all_detected` / `hermes_all_detected` | `false` | boolean | Automatically include newly discovered local models from LM Studio, Ollama, vLLM, llama.cpp, and any custom local providers |
| `opencode_selected_models` / `hermes_selected_models` | empty | `provider/model, …` | Eligible local models (`lmstudio/google/gemma-4-31b, ollama/qwen3:32b`) for automatic retry (never switches models). Selecting models turns recovery on |
| `opencode_excluded_models` / `hermes_excluded_models` | empty | `provider/model, …` | Local models excluded from recovery, including in All detected local models mode |
| `opencode_custom_local_providers` / `hermes_custom_local_providers` | empty | `provider, …` | Custom configured OpenCode or Hermes provider IDs explicitly marked as local alongside LM Studio, Ollama, vLLM, and llama.cpp |
| `opencode_workspace_overrides` / `hermes_workspace_overrides` | empty | JSON map | Optional per-workspace overrides (`{ "<workspaceId or dir>": { "allDetected", "selectedModels", "excludedModels" } }`) replacing the global list |
| `opencode_max_retries` / `hermes_max_retries` | `6` | `0–50` | Maximum automatic retry sends per failed turn on the current local model (`0` = off) |
| `opencode_continue_prompt` / `hermes_continue_prompt` | `Continue where you left off.` | text | Continuation prompt sent when retrying a failed local model turn |

---

## Permissions & Privacy

- **Credentials stay with Orca and provider CLIs:** OAH never writes the macOS Keychain, never creates accounts, and never copies subscription tokens into its own config.
- **Owner-only local storage (`~/.orca/oah/`):** Directory mode `0700`, files mode `0600`.
- **Session history, titles only:** OAH asks Orca for the list of past agent sessions (`history:read`) to find the ID of a Codex or Antigravity session to resume. It gets each session's ID, agent, workspace and title, never the conversation.
- **Metadata-only OpenCode & Hermes recovery:** OAH queries OpenCode only for provider/model catalogs, root session metadata, and the newest `idle` error outcome (`type=idle`, `limit=1`), and reads Hermes `~/.hermes/config.yaml` and `~/.hermes/state.db` read-only (selecting only session metadata and `failed_turn` `display_metadata`, never message `content`). OAH never modifies OpenCode or Hermes configuration, and records only model names, attempt counts, error categories, timestamps, and outcomes in 7-day history (never conversation text or raw error bodies).
- **No shell interpolation:** Runs external CLIs (`orca`, `opencode`, `claude`, `git`) via argument arrays only.

## Known Limitations

- A hand-off closes the old pane, which stops whatever runs in it. OAH holds the hand-off for a job you started there (`protect_background_jobs`), but not for panes on a paired Orca server (their processes are not visible from this computer), when the setting is off, or after **Hand off anyway**.
- Codex and Antigravity are resumed by ID only at real limits or by hand (never as early/idle advice).
- Account hand-off covers Claude, Codex and Antigravity. OpenCode (`opencode` / `opencode2`) and Hermes (`hermes`) support local-model transient-error recovery on the local host only (hosted models and remote/SSH hosts are left alone). Other agents Orca runs (Devin and the rest) are left alone.
- Antigravity direct quota checks apply to the account signed in on this Mac; other saved profiles fall back to Orca's cached readings.
- Scroll position is not preserved across pane hand-offs.
- The Claude console status line is a POSIX `sh` script (macOS/Linux/WSL).
- OAH knows which model a session runs only for Claude terminal sessions on this computer with the Claude status line on, and from a model's own limit message. For any other session a model's weekly window plays no part until that message appears. Its pace is known for the fullest model window of an account only; another model's window is judged by its level (99 %).
- Two parts work on macOS only: Antigravity's direct quota check, and finding Orca's data folder for the Claude status line when Orca does not pass it to OAH (`ORCA_USER_DATA_PATH`).
- `skip_shell_wrappers` covers agents Orca *launches*; Orca doesn't run plugin launch hooks for sessions it *resumes* (Claude hand-offs, restored tabs), so a shell wrapper such as ClaudeBar's **In use** can still pick the account there. It also needs a shell with a `command` builtin (zsh, bash, fish, sh), so it doesn't apply on Windows.

## Orca Issue #20512: Account Failover

OAH does, as a plugin, what [stablyai/orca#20512](https://github.com/stablyai/orca/issues/20512) asks Orca to do itself: switch to another account automatically at a rate limit. The notes below come from a review of that issue, its 27 comments and the issues and pull requests it links to, checked against Orca 1.4.286 on 3 December 2026.

At the time of that review, the issue was open and Orca lacked automatic switching. Orca later added opt-in switching for confirmed Claude and Codex chat limits, then added automatic switching for eligible local Claude terminal sessions in 1.4.302, and for Codex and Antigravity terminals in 1.4.304. OAH gives Orca first chance on those terminal limits and falls back to its own hand-off if Orca does not move the session. [Orca PR #55258](https://github.com/stablyai/orca/pull/55258) · [Orca releases](https://github.com/stablyai/orca/releases)

**What the issue asked for, as of Orca 1.4.286**

| Asked for | In Orca 1.4.286 | In OAH |
|---|---|---|
| Switch before the limit, at a threshold | No | Early hand-off by pace (`early_minutes`) with a floor (`early_percent_left`), for Claude. Codex and Antigravity terminal sessions hand off at a limit |
| Pick an account that has room | No | **Auto** (runway, expiring quota first) or **Orca's order**, which also moves back to a higher account once it is free ([#33193]) |
| Reach sessions that are already running | Yes, after a switch made by hand or with `orca account select`: terminals restart with `--resume` ([#29898], [#37943]), idle chats and bots move ([#45478]) | The same session is resumed on the next account and the interrupted work continues |
| A cooldown, so two nearly used-up accounts do not swap back and forth | No | Circuit breaker per account, `switch_cooldown_minutes` |
| Use from the CLI and on headless hosts | `orca account select` selects the account for new launches. A launch cannot name its own account ([#8770]) | The `oah` CLI |
| Leave a pinned session on its account | No ([#9496]) | `oah pin` |
| Respect account pauses | No | Follows Orca's **Pause** control in AI Provider Accounts |
| React to a model's own weekly window (Fable), and never land where it is spent; leave sessions that do not use that model alone | No | `model_window_policy`: counted only for a session known to run that model, as "model used up" on one account, not "account used up" |

**What OAH takes from the thread:**

- A usage reading counts only for the account it names (`usageMetadata.readingAccount` in `orca account list --json`). Right after a switch, Orca's reading for the selected account still holds the previous account's numbers.
- Codex: whether ordinary work is allowed (`ordinaryUsageAllowed`) decides, not a percentage. The `codex_bengalfox` bucket stays at 0 % on an account that is used up.
- A per-model weekly window (Claude Fable) can be full while the account has room. "Model used up" and "account used up" are kept apart, and `model_window_policy` says what to change first: the model or the account. It applies only to a session that uses that model.
- Among accounts with room, quota that is about to expire is spent first. Pace is measured from two readings, and a sample must cover at least 5 % of its window before it is projected.
- A sign-in that expired is not a limit, and an account with no reading is not counted as free.

**Out of date in the thread:**

- "No CLI command selects an account": `orca account select --agent claude|codex|antigravity` does.
- "`orca account list --json` gives one reading per agent, with no account": it now names the account each reading belongs to, gives the kind of failure (`usageMetadata.failureKind`), and lists readings for the accounts not in use.
- The `claude-accounts/<id>/auth/` paths, and Orca writing the selected account back into `~/.claude`: since [#26801] each Claude account has its own folder (`claude-profiles/<id>/home`) and the default folder is left alone. This is why tools that swap the credentials in `~/.claude` (claude-swap and others) no longer change which account an Orca session uses.
- The link to `karoliang/rightsize` no longer works.

**Still open in Orca, and what it would change for OAH:**

- A plugin cannot choose the account for one launch or one chat ([#43389], [#48466]). OAH changes the account Orca has selected, which every new session and every chat on the host then follows.
- Launch hooks do not run for sessions Orca resumes or restores ([#43379]). This is the `skip_shell_wrappers` limitation above.
- Usage cannot be refreshed on request from the CLI ([#44117]). **Live quota** asks the providers directly instead.
- There is no supported way to send a message to a chat. OAH leaves a chat that stopped at a limit to Orca's own auto-continue.

[#8770]: https://github.com/stablyai/orca/issues/8770
[#9496]: https://github.com/stablyai/orca/issues/9496
[#26801]: https://github.com/stablyai/orca/pull/26801
[#28044]: https://github.com/stablyai/orca/pull/28044
[#29060]: https://github.com/stablyai/orca/pull/29060
[#29898]: https://github.com/stablyai/orca/pull/29898
[#33193]: https://github.com/stablyai/orca/issues/33193
[#37943]: https://github.com/stablyai/orca/pull/37943
[#43379]: https://github.com/stablyai/orca/issues/43379
[#43389]: https://github.com/stablyai/orca/pull/43389
[#43578]: https://github.com/stablyai/orca/pull/43578
[#44117]: https://github.com/stablyai/orca/issues/44117
[#45478]: https://github.com/stablyai/orca/pull/45478
[#48466]: https://github.com/stablyai/orca/pull/48466
[#50052]: https://github.com/stablyai/orca/pull/50052
[#52386]: https://github.com/stablyai/orca/pull/52386

## Develop

```sh
npm run test:cli                 # standalone Node tests
npm run test:plugin              # full test suite via `orca plugin test`
npm run typecheck                # strict TypeScript check (zero npm deps)
npm run validate                 # validates orca-plugin.json
orca plugin check . --json       # renders the panel against the real worker
```

## License

MIT — see [LICENSE](LICENSE).

---

## CLI (Optional)

You never need the command line for everyday use in Orca. Under the hood, OAH runs a lightweight local background helper (`oahd` on `~/.orca/oah/oahd.sock`) so state and timers survive panel closes and reloads. For scripts, automation, or headless `orca serve` hosts, the optional **`oah` CLI** (`bin/oah`, `--json` on every command) exposes the same engine:

| Command | Arguments / Flags | What it does |
|---|---|---|
| `oah` / `oah status` | `[--server <id>] [--json]` | Show accounts, 5h/day/week usage, runway, cooldowns, circuit state, waiting sessions, and active/stopped OpenCode and Hermes local recoveries |
| `oah active` | `[service] [--server <id>] [--json]` | Print active account(s) with key and circuit state for scripts and external agents |
| `oah refresh` | `[--server <id>] [--json]` | Refresh usage, then show status |
| `oah version` / `oah debug` | `[--json]` | Print CLI/daemon version or daemon health & recent status events |
| `oah use` | `<account> [--force]` | Select `<account>` and hand off the on-screen session (`--force` overrides non-portable unsent text) |
| `oah handoff` / `oah next` | `[service] [--json]` | Hand off the focused workspace session, or select the next healthy account for new launches |
| `oah pause` / `oah resume` | `[--server <id>] [--json]` | Turn global (or per-server) automatic hand-off off or on (`oah service <svc> on\|off` per service) |
| `oah clear` | `<account>` | End cooldown & reset circuit breaker |
| `oah order` | `up\|down <account>` | Move an account in Orca's own account order (for hosts without an Orca window) |
| `oah pin` / `oah unpin` / `oah pins` | `<id> <account>` | Pin a workspace or terminal ID to one account, remove a pin, or list pins |
| `oah now` / `oah notnow` / `oah cancel` | `<terminalId>` | Answer a waiting on-screen hand-off |
| `oah history` | `[--limit 50] [--json]` | Show recent hand-off and OpenCode/Hermes local recovery history |
| `oah config` | `[get [key]] \| set <k> <v>` | Read or update `~/.orca/oah/config.json` (aliases: `oah settings`, `oah set`) |
| `oah statusline` | `[status\|install\|remove]` / `antigravity\|codex` | Check, enable, or disable the Claude status line, or print the Antigravity or Codex footer |
| `oah event` | `stop-failure [--session <id>]` | Instant Claude Code `StopFailure` hook trigger |
| `oah sync` | `export \| import <file>` | Export or import portable config JSON |
| `oah rpc` | `<method> [json]` | Invoke a raw daemon RPC method |
| `oah session` / `oah daemon` | `start\|stop\|restart\|status\|logs` | Persistent NDJSON stdio session and `oahd` lifecycle control |

The Orca plugin and a separately installed `oah` share one `oahd`. A running daemon of the same or newer version is kept, whichever copy started it; an older daemon or one whose files are gone is replaced.

### Antigravity and Codex status lines

Both footers use Claude's account row layout with aligned quota bars and percentages. They read OAH's cached quotas in the same Orca account order as the panel. `▶` marks the account in use (or, when none is known to be in use, the one new sessions start on), the same rule as the panel and `oah status`. `n/a` marks unknown quotas, and paused accounts are labelled. Use the absolute path to `oah` if the agent cannot find it on `PATH`.

- **Antigravity CLI** runs `oah statusline antigravity` as its `statusLine.command`. Set `stack_with_default` to `true` in `~/.gemini/antigravity-cli/settings.json` to keep the built-in line above OAH's quota rows. If you already use a custom status line, make its script run `oah statusline antigravity` after printing its own output.
- **Codex CLI** registers the footer with `codex mcp add oah-statusline -- oah statusline codex`. Enable **Custom status line** in `/experimental`, restart Codex, and select **OAH account quotas** under **Choose a status line provider** in `/statusline`. For a profile with its own `CODEX_HOME`, register the provider in that profile too.
