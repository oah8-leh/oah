// Every setting the panel's Settings tab shows, declared once: the worker checks values against
// it and reads them through `settingValues`, the panel draws its Basic and Advanced sections from
// it, and a test keeps orca-plugin.json's settings in step with it.

import { assertNever } from './types.ts'

export type Choice = { value: string; label: string; help: string }
/** Shown only while another setting has this value (otherwise greyed out, with why). */
type When = { key: string; is: string | boolean | readonly string[]; why: string }
type Base = { key: string; title: string; help: string; when?: When }
export type SettingSpec =
  | (Base & { kind: 'choice'; default: string; options: Choice[]; renamed?: Record<string, string> })
  | (Base & { kind: 'number'; default: number; min: number; max: number; unit: string })
  | (Base & { kind: 'boolean'; default: boolean })
  | (Base & { kind: 'text'; default: string; placeholder?: string })

export type SettingValue = string | number | boolean
export type SettingValues = Record<string, SettingValue>

const EARLY: When = { key: 'timing', is: 'early', why: 'Only used when When to hand off is Early when away.' }
const HELD: When = { key: 'active_terminal', is: ['ask', 'wait'], why: 'Not used when Session on screen is Move right away.' }

/** What counts as you being at Orca, said the same way wherever a setting depends on it. */
const HERE = 'sending or answering a prompt, typing in a waiting session, switching tabs, using the Auto Hand-off panel or one of its commands'
const ASK_FIRST: When = { key: 'active_terminal', is: ['ask'], why: 'Only used when Session on screen is Ask me first.' }

/** The few choices most people want to make. */
export const BASIC_SETTINGS: SettingSpec[] = [
  {
    key: 'pick',
    title: 'Pick the next account',
    kind: 'choice',
    default: 'smart',
    help: 'Which account a session is handed off to.',
    options: [
      { value: 'smart', label: 'Auto', help: 'Picks the account with the most room, judged by how fast each one is being used.' },
      { value: 'my-order', label: "Orca's order", help: "Uses the order in Orca's AI Provider Accounts settings as a ranking, and moves back to a higher account once it is free again." }
    ]
  },
  {
    key: 'timing',
    title: 'When to hand off',
    kind: 'choice',
    default: 'early',
    help: 'When sessions are handed off to another account.',
    options: [
      { value: 'early', label: 'Early when away', help: 'Once you have been away a while, Claude sessions hand off shortly before an account runs out, so work does not stop at a limit. While you are using Orca, sessions hand off only at a limit. Other services always hand off only at a limit.' },
      { value: 'at-limit', label: 'At limit', help: 'A session hands off only when it hits a limit. Each account is used to the end.' }
    ]
  },
  {
    key: 'when_all_used',
    title: 'When everything is used up',
    kind: 'choice',
    default: 'wait',
    help: 'When no account of the service has room.',
    options: [
      { value: 'wait', label: 'Wait and resume', help: 'The session waits for the first account to reset, then continues by itself.' },
      { value: 'stop', label: 'Stop', help: 'The session stops and you are told.' }
    ]
  },
  {
    key: 'active_terminal',
    title: 'Session on screen',
    kind: 'choice',
    default: 'ask',
    help: 'The session in the tab Orca is showing. You may be reading or typing in it, so it gets extra care.',
    options: [
      { value: 'ask', label: 'Ask me first', help: 'Never handed off early. At a limit the Auto Hand-off panel asks whether to hand it off now. If you do not answer, it waits while you are using Orca, then counts down. Not now: it waits until you switch tabs.' },
      { value: 'wait', label: 'Wait for me', help: 'Stays until you switch to another tab or press Hand off now.' },
      { value: 'now', label: 'Move right away', help: 'No waiting: it hands off as soon as it is between turns, early hand-offs included, like sessions in other tabs.' }
    ],
    // 0.9 had "Wait, then count down": "Ask me first" does the same and asks too, so a stored
    // `careful` reads as it.
    renamed: { careful: 'ask' }
  },
  { key: 'direct_quota', title: 'Live quota', kind: 'boolean', default: true, help: "Fills the gaps in Orca's usage readings. Orca reads only the account in use, and only while you are using Orca; when its reading of an account is missing or old, OAH asks the provider directly, with the sign-in Orca saved for it (Claude at most every 15 minutes, the others every 10), so accounts not in use and the time you are away stay current too. Off: usage comes only from Orca. Not every service can: Antigravity only for the account signed in to Antigravity on this Mac, and never for an agent's own login." },
  { key: 'console_statusline', title: 'Claude status line', kind: 'boolean', default: true, help: "Shows each account's usage at the bottom of Claude Code, in every workspace on this computer, in Orca terminals only (Claude started from another terminal shows just your own status line). A status line you already had keeps showing, with these rows below it. It also installs OAH's StopFailure hook for instant rate-limit detection in each workspace's .claude/settings.local.json; turning it off removes both and puts back what was there." }
]

/** Fine-tuning, folded away in the panel. */
export const ADVANCED_SETTINGS: SettingSpec[] = [
  { key: 'away_minutes', title: "Start early hand-offs after you've been away", kind: 'number', default: 10, min: 0, max: 240, unit: 'min', help: `Early hand-offs start only once there has been no sign of you this long (${HERE}). 0 = always, even while you are here.`, when: EARLY },
  { key: 'early_minutes', title: 'Hand off this long before running out', kind: 'number', default: 10, min: 1, max: 120, unit: 'min', help: 'Hand off when an account would run out within this many minutes at its current pace.', when: EARLY },
  { key: 'early_percent_left', title: 'Always hand off below (% left)', kind: 'number', default: 1, min: 0, max: 50, unit: '%', help: 'Also hand off when less than this much of the 5-hour window is left, however slowly it is being used. 1 % by default: an account at 99 % is left whatever its pace, since one big turn could use the rest. 0 = by pace only.', when: EARLY },
  { key: 'idle_minutes', title: 'Hand off idle sessions after', kind: 'number', default: 15, min: 0, max: 1440, unit: 'min', help: 'A session idle this long is handed off from an account that is about to run out, or to an account whose weekly quota would expire unused. 0 = never: idle sessions stay, and expiring quota is spent only by new sessions.', when: EARLY },
  { key: 'switch_cooldown_minutes', title: 'Minimum time between early hand-offs', kind: 'number', default: 5, min: 0, max: 240, unit: 'min', help: 'Early hand-offs never change the account more often than this. A limit always hands off.' },
  { key: 'active_countdown_seconds', title: 'Countdown for the session on screen', kind: 'number', default: 20, min: 10, max: 3600, unit: 's', help: 'How long the countdown lasts before the session on screen hands off anyway.', when: ASK_FIRST },
  { key: 'active_presence_seconds', title: 'Keep the session on screen waiting after your last activity', kind: 'number', default: 60, min: 10, max: 3600, unit: 's', help: `You count as using Orca for this long after your last activity (${HERE}).`, when: ASK_FIRST },
  { key: 'active_reminder_minutes', title: 'Remind me when the session on screen has waited', kind: 'number', default: 10, min: 0, max: 1440, unit: 'min', help: 'One reminder when the session on screen has waited this long to hand off. 0 = none.', when: HELD },
  { key: 'exact_resume', title: 'Resume Codex and Antigravity sessions by ID', kind: 'boolean', default: true, help: 'Codex and Antigravity: at a limit, or when you hand off by hand, the same session is resumed on the next account by its ID (Orca\'s, or the one the agent prints when OAH ends it with /exit), and a summary hand-off is used only when that fails. Off: always a new session with a summary.' },
  {
    key: 'terminal_handoff',
    title: 'Who restarts terminal sessions',
    kind: 'choice',
    default: 'oah',
    help: 'How a session in a terminal gets onto the next account. Chats are not affected: for them OAH always only selects the account, and Orca continues them.',
    options: [
      { value: 'oah', label: 'OAH', help: "OAH closes the session, resumes it on the next account and continues the interrupted work. The other running sessions stay where they are until OAH hands each one off: OAH asks Orca not to restart them." },
      { value: 'orca', label: 'Orca (experimental)', help: "Experimental: OAH cannot see what Orca restarts, so it goes by what Orca lists. Claude and Antigravity: once nothing keeps the session where it is (unsent text, a job in its tab, the session on screen), OAH only selects the next account, and Orca restarts the running sessions on it. Orca does that unless its own setting (Settings → AI Provider Accounts → When you switch accounts while Claude is running in terminals) is Never restart; then sessions stay where they are. For this OAH-initiated account change, OAH does not continue work interrupted by the limit. Orca 1.4.302+ can still switch eligible terminals at a limit and continue them itself (Codex and Antigravity from 1.4.304), regardless of this setting. Other services, and a hand-off you start by hand, still use OAH." }
    ]
  },
  { key: 'restore_unsent_text', title: 'Put unsent text back after a hand-off', kind: 'boolean', default: true, help: 'Claude: text typed and not sent goes back, unsent, into the session after a hand-off. Off, and for other services: the session waits until the text is sent or cleared. Pasted images or blocks, queued messages, and text over 4,000 characters always wait.' },
  { key: 'protect_background_jobs', title: 'Keep sessions whose tab runs a job', kind: 'boolean', default: true, help: "A hand-off closes the session's tab, and with it whatever else runs there: a dev server, a build, a watcher. On: when something you started there still runs, the session waits at a limit until you press Hand off anyway or Don't hand off (or the job ends), and early hand-offs leave it alone. Only for tabs on this computer. Off: the tab is closed as before." },
  { key: 'auto_message', title: 'First message after a limit', kind: 'text', default: 'Continue where you left off. Retry with the same models you were using, including for subagents.', help: 'Typed into a session whose work was interrupted (a limit or an API error) once it continues, and when a waiting session wakes. Empty = none after a hand-off; an API error retry then types “continue”.' },
  { key: 'max_api_retries', title: 'API error retries', kind: 'number', default: 6, min: 0, max: 50, unit: '', help: 'Retry a turn that failed with a passing API error (overloaded, 5xx) at most this many times in a row, with growing pauses. 0 = never retry.' },
  { key: 'model_fallback', title: 'Model fallback', kind: 'text', default: '', placeholder: 'claude=sonnet,haiku', help: "Models to switch to on the same account when a model hits its own limit, in order. Per service, separated by semicolons. The policy below sets whether this comes before or after another account." },
  {
    key: 'model_window_policy',
    title: 'Per-model weekly cap policy',
    kind: 'choice',
    default: 'fallback-model',
    help: "Some models have a weekly limit of their own (Claude Fable). It counts only for a session OAH knows is using that model: from the Claude status line, or from the limit message. A session on another model, or one whose model is not known, is never moved or kept waiting for it. This sets what changes when it runs out.",
    options: [
      { value: 'fallback-model', label: 'Change the model', help: "At the model's limit the session switches to the next model in Model fallback, on the same account. With none set or left, it is handed off to an account with room for that model." },
      { value: 'rotate', label: 'Change the account', help: 'The session is handed off to an account with room for that model: early, like the weekly limit (Early when away), and at the limit. Model fallback is used only when no account has room.' },
      { value: 'ignore', label: 'Ignore', help: 'Model limits are not read: they start no early hand-off and rule out no account. A session that hits one is handled as with Change the model.' }
    ]
  },
  { key: 'default_cooldown_minutes', title: 'Cooldown when a limit gives no reset time', kind: 'number', default: 60, min: 1, max: 1440, unit: 'min', help: "How long an account is set aside when its limit message gives no reset time. When Orca moved the session itself, OAH uses Orca's 5 hours instead, so it does not send a session back to an account Orca still counts as spent. A reading that shows the account refilled ends it early." },
  { key: 'poll_interval_seconds', title: 'Read usage every', kind: 'number', default: 60, min: 15, max: 3600, unit: 's', help: 'How often usage is read from Orca.' },
  { key: 'skip_shell_wrappers', title: 'Start agents without shell wrappers', kind: 'boolean', default: true, help: "Agents Orca starts run the real program (command claude, command codex, …), not a shell function or alias with the same name. Some account tools add one that picks its own account (ClaudeBar's In use), which would override the account Orca chose. Off: Orca's command runs as your shell resolves it. A Command set in Orca's settings is never changed, and sessions Orca resumes are not covered." },
  { key: 'orca_cli_path', title: 'Orca CLI path', kind: 'text', default: '', placeholder: 'found automatically', help: 'Only if the orca command is not found by itself.' }
]

/** The Claude status line's optional header line: not in the panel's Settings tab (kept for anyone
 *  who set one; set with `oah settings` or on Orca's Settings page). */
export const STATUS_LINE_SETTINGS: SettingSpec[] = [
  { key: 'console_statusline_format', title: 'Status line header', kind: 'text', default: '', placeholder: '{model} │ ctx {ctxbar} │ 5h reset {reset}', help: 'An optional first line of the Claude status line. Empty = account rows only.', when: { key: 'console_statusline', is: true, why: 'Only used when Claude status line is on.' } }
]

/** Settings with a control of their own elsewhere in the panel, not in the Settings tab: the
 *  Update tab's switches. */
export const HIDDEN_SETTINGS: SettingSpec[] = [
  { key: 'update_check', title: 'Check for updates', kind: 'boolean', default: true, help: 'Looks for a new OAH version on GitHub every 12 hours and reminds you once per version. Nothing is installed unless you choose to.' },
  { key: 'auto_update', title: 'Update automatically', kind: 'boolean', default: false, help: "Installs a new OAH version by itself, an hour after it is released, while no hand-off is running and you are away. A version that asks Orca for more access is never installed by itself; the Update tab shows the command to approve it." }
]

/** OpenCode local-model recovery settings: shown in the panel's dedicated OpenCode local recovery section. */
export const OPENCODE_SETTINGS: SettingSpec[] = [
  {
    key: 'opencode_all_detected',
    title: 'All detected local models',
    kind: 'boolean',
    default: false,
    help: 'Automatically include newly discovered local models from Ollama, LM Studio, vLLM, llama.cpp, and any custom local providers. Off: only models in your explicit eligible list are recovered.'
  },
  {
    key: 'opencode_selected_models',
    title: 'Eligible local models',
    kind: 'text',
    default: '',
    placeholder: 'lmstudio/google/gemma-4-31b, ollama/qwen3:32b',
    help: 'List of local models (`provider/model`, comma-separated) eligible for automatic retry on transient errors (never switches models). Selecting models enables recovery automatically.'
  },
  {
    key: 'opencode_excluded_models',
    title: 'Excluded local models',
    kind: 'text',
    default: '',
    placeholder: 'ollama/small-test-model',
    help: 'Local models (`provider/model`, comma-separated) excluded from automatic recovery, including in All detected local models mode.'
  },
  {
    key: 'opencode_custom_local_providers',
    title: 'Custom local providers',
    kind: 'text',
    default: '',
    placeholder: 'mlx-server, local-openai',
    help: 'Additional configured OpenCode provider IDs (comma-separated) explicitly treated as local alongside Ollama, LM Studio, vLLM, and llama.cpp.'
  },
  {
    key: 'opencode_workspace_overrides',
    title: 'Workspace model overrides',
    kind: 'text',
    default: '',
    placeholder: '{"workspace-id":{"allDetected":false,"selectedModels":["ollama/qwen3:32b"]}}',
    help: 'Optional JSON object mapping a workspace ID or folder path to `{ allDetected, selectedModels, excludedModels }`. Replaces the global list for that workspace.'
  },
  {
    key: 'opencode_max_retries',
    title: 'OpenCode recovery attempts',
    kind: 'number',
    default: 6,
    min: 0,
    max: 50,
    unit: '',
    help: 'Maximum automatic retry sends per failed turn on the current local model (excluding the original failed request). 0 = off.'
  },
  {
    key: 'opencode_continue_prompt',
    title: 'OpenCode continuation prompt',
    kind: 'text',
    default: 'Continue where you left off.',
    help: 'Brief continuation prompt sent when retrying a failed local model turn.'
  }
]

/** Hermes local-model recovery settings: shown in the panel's dedicated Hermes local recovery section. */
export const HERMES_SETTINGS: SettingSpec[] = [
  {
    key: 'hermes_all_detected',
    title: 'All detected local models',
    kind: 'boolean',
    default: false,
    help: 'Automatically include newly discovered local models from LM Studio, Ollama, vLLM, llama.cpp, and any custom local providers. Off: only models in your explicit eligible list are recovered.'
  },
  {
    key: 'hermes_selected_models',
    title: 'Eligible local models',
    kind: 'text',
    default: '',
    placeholder: 'lmstudio/google/gemma-4-31b, ollama/qwen3:32b',
    help: 'List of local models (`provider/model`, comma-separated) eligible for automatic retry on transient errors (never switches models). Selecting models enables recovery automatically.'
  },
  {
    key: 'hermes_excluded_models',
    title: 'Excluded local models',
    kind: 'text',
    default: '',
    placeholder: 'ollama/small-test-model',
    help: 'Local models (`provider/model`, comma-separated) excluded from automatic recovery, including in All detected local models mode.'
  },
  {
    key: 'hermes_custom_local_providers',
    title: 'Custom local providers',
    kind: 'text',
    default: '',
    placeholder: 'mlx-server, local-openai',
    help: 'Additional configured Hermes provider IDs (comma-separated) explicitly treated as local alongside LM Studio, Ollama, vLLM, and llama.cpp.'
  },
  {
    key: 'hermes_workspace_overrides',
    title: 'Workspace model overrides',
    kind: 'text',
    default: '',
    placeholder: '{"workspace-id":{"allDetected":false,"selectedModels":["ollama/qwen3:32b"]}}',
    help: 'Optional JSON object mapping a workspace ID or folder path to `{ allDetected, selectedModels, excludedModels }`. Replaces the global list for that workspace.'
  },
  {
    key: 'hermes_max_retries',
    title: 'Hermes recovery attempts',
    kind: 'number',
    default: 6,
    min: 0,
    max: 50,
    unit: '',
    help: 'Maximum automatic retry sends per failed turn on the current local model (excluding the original failed request). 0 = off.'
  },
  {
    key: 'hermes_continue_prompt',
    title: 'Hermes continuation prompt',
    kind: 'text',
    default: 'Continue where you left off.',
    help: 'Brief continuation prompt sent when retrying a failed local model turn.'
  }
]

export const ALL_SETTINGS: SettingSpec[] = [
  ...BASIC_SETTINGS,
  ...ADVANCED_SETTINGS,
  ...STATUS_LINE_SETTINGS,
  ...OPENCODE_SETTINGS,
  ...HERMES_SETTINGS,
  ...HIDDEN_SETTINGS
]

/** Every 0.2 setting the upgrade reads. They are no longer declared in orca-plugin.json, and Orca's
 *  `settings.get()` returns declared settings only, so the worker asks for each by name
 *  (`storedSettings`). */
export const LEGACY_KEYS = [
  'mode',
  'strategy',
  // Read the former OAH order once so an existing Custom-order install keeps order mode;
  // the actual order now comes from Orca's providerAccountOrder.
  'chain',
  'switch_early',
  'running_sessions',
  'auto_swap_idle_after_seconds',
  'auto_switch_on_rate_limit',
  'auto_switch_on_threshold',
  'auto_resume',
  'wait_for_reset',
  'retry_on_api_error'
] as const

/** Does a `when` condition hold for these values? */
export function applies(when: When | undefined, values: Record<string, unknown>): boolean {
  if (!when) return true
  const v = values[when.key]
  return Array.isArray(when.is) ? when.is.includes(v as string) : v === when.is
}

/** A value checked against its spec: the value, or `undefined` when it is not one the setting takes. */
export function checked(spec: SettingSpec, value: unknown): SettingValue | undefined {
  switch (spec.kind) {
    case 'choice': {
      const v = typeof value === 'string' ? (spec.renamed?.[value] ?? value) : value
      return typeof v === 'string' && spec.options.some((o) => o.value === v) ? v : undefined
    }
    case 'number': {
      const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
      return typeof n === 'number' && Number.isFinite(n) ? Math.min(spec.max, Math.max(spec.min, Math.round(n))) : undefined
    }
    case 'boolean':
      return typeof value === 'boolean' ? value : undefined
    case 'text':
      return typeof value === 'string' ? value : undefined
    default:
      return assertNever(spec)
  }
}

/** Every shown setting's value, from what Orca stores: a stored value the setting takes, else
 *  the default. */
export function settingValues(stored: Record<string, unknown>): SettingValues {
  const out: SettingValues = {}
  for (const spec of ALL_SETTINGS) out[spec.key] = checked(spec, stored[spec.key]) ?? spec.default
  return out
}

/**
 * The upgrade from 0.2, run once (worker.ts): the new settings an older version's settings stand
 * for, only those that differ from what is stored now. A new setting counts as untouched when it
 * is absent or at its default, because Orca's `settings.get()` reads every declared setting as its
 * default until it is changed. The 0.2 settings themselves must be read by name (`storedSettings`).
 * - Auto-switch `my-order`, or an account order with the old drain or priority strategy where 0.2
 *   ran it (`ranAdvanced`) → Pick the next account: Orca's order.
 * - Switch early `at-limit`, Running sessions `limit` or `launches`, or "Switch at usage
 *   threshold" off where 0.2 ran it → When to hand off: At limit.
 * - Switch early `earlier` → Early when away, 25 minutes before.
 * - "Wait for reset" off where 0.2 ran it → When everything is used up: Stop.
 * - "Retry on API errors" off → no retries; the idle time in seconds → minutes.
 */
export function upgradedValues(stored: Record<string, unknown>): Partial<SettingValues> {
  const now = settingValues(stored)
  const out: SettingValues = { ...now }
  const byKey = new Map(ALL_SETTINGS.map((x) => [x.key, x]))
  const spec = (key: string) => byKey.get(key)!
  const unset = (key: string) => stored[key] === undefined || stored[key] === spec(key).default
  if (unset('pick')) {
    const ordered = typeof stored.chain === 'string' && stored.chain.trim() !== ''
    const oldStrategy = stored.strategy === undefined || stored.strategy === 'drain' || stored.strategy === 'priority'
    // (`custom` chosen in 0.2 followed the order with those strategies too.)
    const oldOrder = stored.mode === 'my-order' || (ranAdvanced(stored) && ordered && oldStrategy)
    if (oldOrder) out.pick = 'my-order'
  }
  // (Moving before a limit was turned off: nobody gets early hand-offs back by upgrading.)
  const onlyAtLimit =
    stored.switch_early === 'at-limit' || stored.running_sessions === 'limit' || stored.running_sessions === 'launches' || (ranAdvanced(stored) && stored.auto_switch_on_threshold === false)
  if (unset('timing') && onlyAtLimit) out.timing = 'at-limit'
  // "Earlier" was a choice made on purpose: it stays early, as Early when away, unless running
  // sessions were to move only at a limit (that wins: it is the safer of the two).
  else if (unset('timing') && stored.switch_early === 'earlier') out.timing = 'early'
  if (unset('early_minutes') && stored.switch_early === 'earlier') out.early_minutes = 25
  // "Wait for reset" off, where 0.2 ran it: a session with no account left did not go on by itself.
  if (unset('when_all_used') && ranAdvanced(stored) && stored.wait_for_reset === false) out.when_all_used = 'stop'
  // "Retry on API errors" off (0.2) is now no retries.
  if (unset('max_api_retries') && stored.retry_on_api_error === false) out.max_api_retries = 0
  if (unset('idle_minutes') && typeof stored.auto_swap_idle_after_seconds === 'number' && stored.auto_swap_idle_after_seconds !== 900) {
    // Up to whole minutes, so a short idle time does not become 0 (never).
    out.idle_minutes = Math.min(1440, Math.max(0, Math.ceil(stored.auto_swap_idle_after_seconds / 60)))
  }

  const changed: Partial<SettingValues> = {}
  for (const [key, value] of Object.entries(out)) if (value !== now[key]) changed[key] = value
  return changed
}

/**
 * An older version was set not to hand sessions off by itself:
 * - Auto-switch `manual`; or
 * - with Auto-switch left at `auto` or set to `custom` (0.2 then ran the Advanced settings as
 *   stored): Strategy `manual`, "Switch on rate limit" off, or "Resume automatically" off.
 * Auto-switch `smart` or `my-order` chosen in 0.2 overrode those Advanced settings, so a leftover
 * one does not count.
 */
export function wasManual(stored: Record<string, unknown>): boolean {
  if (stored.mode === 'manual') return true
  if (!ranAdvanced(stored)) return false
  return stored.strategy === 'manual' || stored.auto_switch_on_rate_limit === false || stored.auto_resume === false
}

/** Did 0.2 run its Advanced settings as stored? Not with Auto-switch `smart`, `my-order` or
 *  `manual` chosen: those overrode them. */
function ranAdvanced(stored: Record<string, unknown>): boolean {
  return stored.mode !== 'smart' && stored.mode !== 'my-order' && stored.mode !== 'manual'
}
