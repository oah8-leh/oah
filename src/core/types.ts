// Shared domain types. Plain JSON so everything here can live in orca.storage.
import {
  DEFAULT_OPENCODE_RECOVERY_CONFIG,
  type OpenCodeRecoveryConfig,
  type OpenCodeRecoveryItem
} from './opencode-recovery.ts'

export const PROVIDERS = ['claude', 'codex', 'antigravity'] as const
export type Provider = (typeof PROVIDERS)[number]
export type HistoryProvider = Provider | 'opencode' | 'hermes'

export function isProvider(value: unknown): value is Provider {
  return typeof value === 'string' && (PROVIDERS as readonly string[]).includes(value)
}

export function isHistoryProvider(value: unknown): value is HistoryProvider {
  return isProvider(value) || value === 'opencode' || value === 'hermes'
}

/** One usage window as Orca reports it (`rateLimits.<provider>.session|weekly`). */
export type UsageWindow = {
  usedPercent: number
  resetsAt: number | null
  /** A remembered window whose reset time has passed: shown as 0 %, "reset since". */
  reset?: true
}

/** True when a usage window has already reset (marked `reset` or its `resetsAt` is at or before `now`). */
export function isWindowExpired(w: Pick<UsageWindow, 'resetsAt' | 'reset'> | undefined, now?: number): boolean {
  if (!w) return false
  if (w.reset) return true
  return now !== undefined && typeof w.resetsAt === 'number' && w.resetsAt <= now
}

/** Effective used percentage for a window, treating missing or expired windows as 0 %. */
export function effectiveUsedPercent(w: Pick<UsageWindow, 'usedPercent' | 'resetsAt' | 'reset'> | undefined, now?: number): number {
  if (!w || isWindowExpired(w, now)) return 0
  return w.usedPercent
}

/** Returns the usage window matching `rateLimitReachedType` (`session` | `weekly` | `monthly` | `model`). */
export function windowForLimitType(
  usage: Pick<SeatUsage, 'rateLimitReachedType' | 'session' | 'weekly' | 'monthly' | 'model'>
): UsageWindow | undefined {
  switch (usage.rateLimitReachedType) {
    case 'session':
      return usage.session
    case 'weekly':
      return usage.weekly
    case 'monthly':
      return usage.monthly
    case 'model':
      return usage.model
    default:
      return undefined
  }
}

/** Verified Claude login metadata for a running pane (`email` lowercase + optional `organizationUuid`). */
export type ClaudeLogin = { email: string; organizationUuid?: string }

/** One model's own usage window on an account, by the model's name (`fable`, `opus`, …). */
export type ModelWindow = UsageWindow & { name: string }

/** Paying again does not notify Orca/OAH, so an account without a plan gets another try a day
 *  later (Orca 1.4.328 #94617). */
export const CLAUDE_NO_PLAN_COOLDOWN_MS = 24 * 60 * 60 * 1000

/** True when Claude refused this account's plan and its 24h skip window has not elapsed yet
 *  (Orca 1.4.328 #94617), or Live quota directly observed `no-subscription`. */
export function isPlanRefused(
  usage: Pick<SeatUsage, 'reason' | 'planRefusedAt'> | undefined,
  now: number,
  directQuotaIssue?: Seat['directQuotaIssue']
): boolean {
  if (usage?.reason === 'no-subscription') {
    return usage.planRefusedAt === undefined || now - usage.planRefusedAt < CLAUDE_NO_PLAN_COOLDOWN_MS
  }
  return directQuotaIssue?.reason === 'no-subscription'
}

/** Why Orca has no live numbers for an account right now. */
export type UsageReason = 'stale-token' | 'rate-limited' | 'sign-in' | 'no-subscription' | 'fetching' | 'not-reported' | 'no-usage-api' | 'error'

export type SeatUsage = {
  /** True when the plugin has numbers to go by: Orca's live ones, or a recent remembered reading. */
  known: boolean
  /** live: Orca reports it now; cached: the last reading Orca gave; projected: a cached reading with
   *  a window reset since; unknown: nothing usable. */
  source?: 'live' | 'cached' | 'projected' | 'unknown'
  /** When the numbers were taken. */
  asOf?: number
  /** Readings supplied by a pane or an independently verified provider profile. */
  origin?: 'pane' | 'claude-profile' | 'codex-profile' | 'antigravity-profile'
  reason?: UsageReason
  /** Orca's own message for the reason, shortened. */
  detail?: string
  /** When Orca retries a rate-limited fetch. */
  retryAt?: number
  /** Claude: when the plan was refused, kept across repeated error responses (Orca 1.4.328 #94617). */
  planRefusedAt?: number
  /** Reconstructed by Orca from persisted readings on startup or retained as spent-only windows
   *  across transient Claude errors (Orca 1.4.330 #103086, #103386): may veto when spent, never
   *  proves room until freshly read. */
  hydrated?: true
  session?: UsageWindow
  weekly?: UsageWindow
  /** Provider monthly cap, for a service that reports one. */
  monthly?: UsageWindow
  /** The fullest of the model buckets below, for the places that show one (the status line's
   *  model column). Nothing is decided on it: a decision reads the bucket of the model a session
   *  runs (`models`, models.ts `bucketFor`). */
  model?: ModelWindow
  /** Every model's own weekly bucket in the reading (Claude `fableWeekly`, `opusWeekly`, …). A
   *  full one is that model used up on this account, not the account used up. */
  models?: ModelWindow[]
  /** Codex: false when ordinary work is blocked, even if another bucket (Spark, `codex_bengalfox`)
   *  shows 0 %. From Orca's reading, or from ChatGPT's usage endpoint. */
  ordinaryUsageAllowed?: boolean
  rateLimitReachedType?: string
  updatedAt?: number
}

/** One account Orca manages, or the provider's own `system` login. */
export type Seat = {
  /** `${provider}:${accountId}`; accountId is `system` for the provider's own login. */
  key: string
  provider: Provider
  accountId: string
  label: string
  active: boolean
  usage: SeatUsage
  /** Direct quota check failure, kept separately from the displayed fallback reading. */
  directQuotaIssue?: { reason: UsageReason | 'native-sign-in-required'; retryAt: number }
  /** Which per-pane live files describe this account (live-usage.ts): its Claude profile id,
   *  `system` for Claude's own login, or both when a managed account is that same login. Local
   *  Claude accounts only; never part of a snapshot. */
  liveKeys?: string[]
  /** The account's managed CODEX_HOME directory; never serialized in snapshots. */
  codexHome?: string
  /** Account login email (lowercase) and organization UUID, when reported by Orca; used to
   *  disambiguate multi-org same-email Claude accounts (`inUseKey`) without altering `label`. */
  email?: string
  organizationUuid?: string
  /** The paired Orca server this account is on; unset on this computer. A server's accounts are
   *  other accounts under the same keys. Never part of a snapshot. */
  server?: string
}

/** A seat and the server it belongs to: `seatKey` and `server` always travel together in
 *  seat-scoped requests (`switchTo`, `clearCooldown`, `forceTo`). `server` is unset
 *  on this computer. */
export type SeatTarget = { seatKey: string; server?: string }

export type SignalKind = 'rate_limit' | 'model_cap' | 'api_error' | 'auth'

/** What an adapter read in a terminal tail. */
export type Signal = {
  kind: SignalKind
  /** The line that matched, trimmed. */
  line: string
  /** The whole banner on one line, when a narrow pane wrapped it over several. */
  text?: string
  /** Epoch ms when the limit lifts, if the message said. */
  resetsAt?: number
  /** For model_cap: which model family hit its cap. */
  model?: string
  /** Stable id of the banner text. */
  fingerprint: string
  /** Non-empty lines printed after the banner. */
  linesAfter: number
  /** Copies of this exact banner anywhere in the read output. A new limit adds a copy; a resumed
   *  session redrawing its old transcript, or a repeated status event, does not. */
  occurrences: number
}

export type SeenSignal = {
  fingerprint: string
  occurrences: number
  /** The banner text, to recount copies as it scrolls away. */
  line?: string
  /** Banners handled before this one in the same session (newest last, at most 12). A resumed
   *  session redraws its whole transcript, and while it does, an older banner can briefly be the
   *  newest on screen (live, Orca 1.4.263): it is not a new limit. */
  earlier?: { fingerprint: string; occurrences: number; line?: string }[]
}

export type CircuitState = 'closed' | 'open' | 'half_open'

/** Per-seat state. Every field is optional: entries stored by older versions hold only
 *  `cooldownUntil` and `reason`. */
export type SeatHealth = {
  cooldownUntil?: number
  reason?: string
  /** Limit banners this seat showed while the plugin had no usage numbers for it (or right after
   *  an automatic move onto it without numbers). Counted for 24 h after `strikeAt`. */
  strikes?: number
  /** When the last strike happened. */
  strikeAt?: number
  /** The current or last cooldown ends at a real reset time (from the banner or Orca's numbers),
   *  not at a guessed one. */
  resetKnown?: boolean
  /** When the last cooldown expired. */
  freedAt?: number
  /** Formal 3-state circuit breaker: closed (healthy), open (cooling), half_open (probing recovery). */
  circuit?: CircuitState
  /** Consecutive failures/limits since the last clean turn or manual clear. */
  consecutiveFailures?: number
}

/** A model's own limit hit on an account (its banner): that model is used up there until `until`,
 *  for the sessions that run it, and the account is not cooled for it. `at`: when it was hit, so
 *  a newer reading that shows room in that model's bucket ends it. */
export type ModelOut = { until: number; at: number; resetKnown?: boolean; sessionIds?: string[] }

/** How long a strike counts, and how long an expired cooldown is remembered. */
export const STRIKE_TTL_MS = 24 * 3_600_000
/** The longest guessed cooldown for a seat without usage numbers. */
export const BLIND_COOLDOWN_CAP_MINUTES = 300

/** After an automatic move onto a seat without usage numbers: until `until`, no advisory move or
 *  switch-back for that provider, and a limit banner on `key` counts as a strike. */
export type Probation = { key: string; until: number }

export type SwapReason = 'rate_limit' | 'threshold' | 'auth' | 'manual' | 'reset' | 'model_cap' | 'switch_back' | 'idle' | 'expiring'
export type SwapResult =
  | 'resumed'
  | 'handoff'
  | 'retried'
  | 'model'
  | 'waiting'
  | 'failed'
  | 'selected'
  /** A waiting session whose pane the user closed: dropped, not resumed. */
  | 'closed'
  /** Automatic recovery stopped (e.g. retry limit, Retry-After > 2 min, or safety guard). */
  | 'stopped'

/** A chat as the panel shows it (`Snapshot.chats`). */
export type ChatRow = { sessionId: string; provider: Provider; state: string; title?: string; updatedAt?: number }

export type HistoryEntry = {
  at: number
  terminalId?: string
  provider: HistoryProvider
  from?: string
  to?: string
  reason: SwapReason | 'api_error' | 'opencode_recovery' | 'hermes_recovery'
  result: SwapResult
  detail?: string
  /** Why it happened, in one line a person can read ("work is over its usage threshold (used
   *  97 % of 5h); moved to personal (used 12 % of 5h)"). Entries from older versions have none. */
  why?: string
  /** Text the user had typed and not sent, which went with the session and could not be put
   *  back (the hand-off failed, or the new session's input box was not free): kept here in full
   *  so it is never lost. The panel shows it with the entry, to copy. */
  unsent?: string
  /** Remote Orca server (`environmentId`) when the swap happened on a paired server. */
  server?: string
  /** The session a failed hand-off left without a pane (closed to resume it, or ended to read
   *  its id), and the command that resumes it by hand (`claude --resume <id>`). The panel shows
   *  the command with the entry, to copy. */
  sessionId?: string
  resume?: string
}

/** A session parked until a seat frees up (every seat exhausted, wait_for_reset on). */
export type WaitingEntry = {
  terminalId: string
  workspaceId: string
  agent: Provider
  /** Orca's own agent id when it differs from the provider (none today). */
  agentId?: string
  sessionId?: string
  fromSeat?: string
  wakeAt: number
  /** Remote Orca server (`environmentId` from `runtime:<environmentId>`) when the workspace is not on `local`. */
  server?: string
  /** `short`: the session waits for its own account to reset (a few minutes) and is only woken
   *  at `wakeAt`, not as soon as another account has room. `stay`: the user pressed *Wait here
   *  for reset*: the same, for as long as the reset takes, and it never moves to another account;
   *  once its own account is free it continues where it is (`goOnThere`). */
  hold?: 'short' | 'stay'
  /** Waiting for this model's bucket: woken at `wakeAt`, or once an account is known to have room
   *  in that bucket. */
  model?: string
  /** The move found unsent text in the pane's input box: the pane is not closed, the user was
   *  told (at this time), and every tick looks again until the text is gone. */
  draftAt?: number
  /** With `draftAt`: held because Orca could not say whether the pane is between turns with an
   *  empty input box, not because text was seen there. */
  unchecked?: boolean
  /** With `draftAt`: what is there is Claude's hint for queued messages (sent, waiting in the
   *  session), not text being typed. */
  queued?: boolean
  /** With `draftAt`: the text in the input box as last read, for the panel to show and to send
   *  back with *Keep text in History and hand off* (the move goes on only while the box still
   *  holds exactly that). */
  draft?: string
  /** The move found jobs running in the pane's tab (a dev server, a build: `Deps.paneJobs`),
   *  which closing the pane would stop: the pane is not closed, the user was told (at this time),
   *  and it waits until the jobs end or the user answers. `jobs`: the first few, by name. */
  jobsAt?: number
  jobs?: string[]
  /** The user pressed *Hand off anyway* over those jobs: they are not looked for again. */
  jobsOk?: boolean
  /** The limit whose move waits for that text (absent for a wait for a reset). */
  reason?: SwapReason
  /** Held because the pane is in the terminal tab the user is on (`Config.activeTerminal`): since
   *  when. Every tick looks again; the pane moves once that tab is no longer the one shown, or
   *  once the countdown below runs out with no sign of the user. */
  activeSince?: number
  /** The countdown before an active pane is moved anyway: started at `countdownFrom`, moves at
   *  `countdownUntil`. Absent while the user shows signs of being there. */
  countdownFrom?: number
  countdownUntil?: number
  /** The user pressed *Hand off now*: the hold is over. */
  forceAt?: number
  /** Hand-offs of this session that failed before its pane was closed (the account could not be
   *  selected, the new session not started): another account is tried, a few times at most. */
  failures?: number
  /** The one reminder for a long hold was given. */
  reminded?: boolean
  /** "Ask me first": the panel asks whether to move it now. */
  asked?: boolean
  /** The user answered *Not now*: it waits for another tab to be shown, with no countdown. */
  declined?: boolean
  /** This hold already said that a countdown runs, and that the session was not handed off:
   *  each is said at most once per hold, however often the user comes and goes. */
  toldCountdown?: boolean
  toldHeld?: boolean
}

/** How the plugin picks the next account (the `pick` setting). */
export type Mode = 'smart' | 'my-order'

export type Config = {
  /** `smart` (Auto): forecast and rank (smart.ts). `my-order` (Orca's order): the account order,
   *  with the same early leave. */
  mode: Mode
  /** A seat counts as Low when it would run out within this many minutes at its current pace.
   *  0 = no forecast. */
  horizonMinutes: number
  /** Without a pace, a seat is Low from this much use of its 5-hour window (100 = never)… */
  lowFiveHour: number
  /** …or of its weekly window. */
  lowSevenDay: number
  /** A seat is Low from this much use of its 5-hour window whatever its pace (100 = never). */
  floorFiveHour: number
  /** `move`: sessions move when idle or between turns. `limit`: only at a limit. */
  runningSessions: 'move' | 'limit'
  /** `smart` for Auto, `drain` (the account order) for Orca's order. */
  strategy: 'drain' | 'smart'
  autoSwitchOnThreshold: boolean
  /** Go back to an earlier seat in the chain once it is healthy again (Orca's order mode). */
  switchBack: boolean
  /** Minimum time between automatic selection changes of one provider (threshold, switch-back,
   *  idle moves); hard limits ignore it. */
  switchCooldownMinutes: number
  /** A threshold move needs a target with at least this many points more room (when known). */
  minHeadroomGap: number
  /** Move a session that has been idle this long off an over-threshold seat, or back to the
   *  preferred seat. 0 = off. */
  autoSwapIdleAfterSeconds: number
  autoMessage: string
  waitForReset: boolean
  retryOnApiError: boolean
  maxApiRetries: number
  /** Comma-separated chain: seat keys, emails, or `provider:*`. Empty = every seat of the provider. */
  chain: string
  /** Per-server Custom Order chains (`server -> chain`), so remote servers never collide with local `chain`. */
  serverChains?: Record<string, string>
  /** Remote paired servers whose automatic hand-offs are paused on this machine (e.g. managed by OAH on that server). */
  disabledServers?: string[]
  /** Comma-separated per provider, e.g. `claude=sonnet,haiku; codex=gpt-5-mini`. */
  modelFallback: string
  defaultCooldownMinutes: number
  pollIntervalSeconds: number
  /** How long a remembered reading stays usable; 0 turns the cache off. */
  usageCacheMaxAgeHours: number
  orcaCliPath: string
  /** Automatic hand-off per service; a service that is off is never touched automatically. */
  services: Record<Provider, boolean>
  /** The session on screen (the pane in the terminal tab the user is on). `ask`: only a limit
   *  moves it, the panel asks first, and with no answer it moves after a countdown with no sign
   *  of the user (0.9's `careful` without the question; a stored `careful` reads as this).
   *  `wait`: it waits until the tab is left or the user says so. `now`: moved like any other pane. */
  activeTerminal: 'ask' | 'wait' | 'now'
  /** `ask`: how long the countdown before an active pane moves anyway lasts. */
  countdownSeconds: number
  /** Typing, a tab switch or using the panel counts as the user being there for this long. */
  presenceSeconds: number
  /** One reminder when an active pane has been held this long; 0 = none. */
  reminderMinutes: number
  /** Put plain unsent text from the input box back into the moved session's input box. */
  restoreUnsent: boolean
  /** A pane whose tab runs a job (a dev server, a build) is not closed without the user's yes
   *  (setting `protect_background_jobs`; `Deps.paneJobs`). */
  protectBackgroundJobs: boolean
  /** Codex and Antigravity are resumed by id first (setting `exact_resume`). */
  exactResume: boolean
  /** Who gets a terminal session onto the next account (setting `terminal_handoff`): `oah`
   *  closes and resumes it; `orca` only selects the account and leaves the restart to Orca's own
   *  "When you switch accounts while … is running in terminals" (engine.ts ORCA_RESTARTS). */
  terminalHandoff: 'oah' | 'orca'
  /** "Early when away": early moves start only this long after the last sign of the user; 0 = always. */
  awayMinutes: number
  /** How per-model weekly caps (e.g. Claude Fable) are handled: fallback-model, rotate, or ignore. */
  modelWindowPolicy: 'fallback-model' | 'rotate' | 'ignore'
  /** Per-workspace or per-terminal explicit account pins (`workspaceId|terminalId` -> `seatKey`). */
  pins: Record<string, string>
  /** Orca-paused accounts as fully qualified seat keys, local or `<server>|<seat key>` remote.
   *  OAH uses this same list for every automatic selection path. */
  heldOut: string[]
  quotaLinks: string[]
  /** Live quota: ask each saved account's provider for its usage directly (the `direct_quota`
   *  setting). Off: usage comes from Orca only, and no direct check is made. */
  directQuota: boolean
  /** Set while the settings cannot be trusted, so every service counts as off whatever was chosen
   *  (worker.ts `configReader`): `settings` = Orca could not be asked for them yet, `upgrade` = the
   *  settings of an older version are not carried over yet. The panel says so. */
  held?: Held
  /** Resilient local-model auto-continue / model-fallback config for OpenCode sessions. */
  opencodeRecovery?: OpenCodeRecoveryConfig
  hermesRecovery?: OpenCodeRecoveryConfig
}

/** Why every service counts as off although none was turned off (`Config.held`). */
export type Held = 'settings' | 'upgrade' | 'orca-account-switching'

export function allServices(on: boolean): Record<Provider, boolean> {
  return { claude: on, codex: on, antigravity: on }
}

/** The base every config is built on (worker.ts `configFrom` sets every field the settings
 *  cover; a fresh install runs Auto with Early when away). Tests start from it, or from
 *  `SMART_CONFIG` for Auto with the early-move thresholds. */
export const DEFAULT_CONFIG: Config = {
  mode: 'my-order',
  horizonMinutes: 0,
  lowFiveHour: 100,
  lowSevenDay: 100,
  floorFiveHour: 100,
  runningSessions: 'move',
  strategy: 'drain',
  autoSwitchOnThreshold: true,
  switchBack: true,
  switchCooldownMinutes: 5,
  minHeadroomGap: 10,
  autoSwapIdleAfterSeconds: 900,
  autoMessage: 'Continue where you left off. Retry with the same models you were using, including for subagents.',
  waitForReset: true,
  retryOnApiError: true,
  maxApiRetries: 6,
  chain: '',
  modelFallback: '',
  defaultCooldownMinutes: 60,
  pollIntervalSeconds: 60,
  usageCacheMaxAgeHours: 168,
  orcaCliPath: '',
  services: allServices(true),
  activeTerminal: 'ask',
  countdownSeconds: 20,
  presenceSeconds: 60,
  reminderMinutes: 10,
  restoreUnsent: true,
  protectBackgroundJobs: true,
  exactResume: true,
  terminalHandoff: 'oah',
  awayMinutes: 10,
  modelWindowPolicy: 'fallback-model',
  pins: {},
  heldOut: [],
  quotaLinks: [],
  directQuota: true,
  opencodeRecovery: DEFAULT_OPENCODE_RECOVERY_CONFIG,
  hermesRecovery: DEFAULT_OPENCODE_RECOVERY_CONFIG
}

/** Auto (`pick: smart`) with the thresholds of Early when away, for tests. */
export const SMART_CONFIG: Config = {
  ...DEFAULT_CONFIG,
  mode: 'smart',
  strategy: 'smart',
  switchBack: false,
  horizonMinutes: 10,
  lowFiveHour: 97,
  lowSevenDay: 99
}

/** A seat left because it was running Low: not a target again until `until` (the end of its
 *  5-hour window), unless a reading newer than `at` shows the window has started over. */
export type LeftLow = { at: number; until: number; used?: number }

/** Everything the worker persists, under one storage key. */
export type RotatorState = {
  paused: boolean
  /** By seat key for this computer's accounts, and by `<server>|<seat key>` for a paired server's
   *  (engine.ts `scopedKey`); `leftLow` likewise, `lastAutoSwitchAt` and `probation` by provider. */
  health: Record<string, SeatHealth>
  /** Which seat each agent terminal runs on, as far as the plugin knows. */
  paneSeat: Record<string, string>
  /** Remote Orca server (`environmentId`) for terminals on paired servers; persisted across restarts. */
  paneServer?: Record<string, string>
  /** Last signal fingerprint handled per terminal (dedupe). */
  seen: Record<string, SeenSignal>
  apiRetries: Record<string, number>
  modelStep: Record<string, number>
  waiting: WaitingEntry[]
  history: HistoryEntry[]
  /** Last selection change per provider (for the switch cooldown): the plugin's own, or one the
   *  user made with the next-account command, the move command or the panel's switch. */
  lastAutoSwitchAt?: Record<string, number>
  probation?: Record<string, Probation>
  /** Seats left as Low (smart.ts anti-flap), by seat key. */
  leftLow?: Record<string, LeftLow>
  /** Models used up on an account, by seat key (scoped as `health` is), then by the model's name
   *  as its banner gave it (`fable`). */
  modelOut?: Record<string, Record<string, ModelOut>>
}

export const HISTORY_CAP = 1000
/** Swap history older than this is dropped automatically. */
export const HISTORY_MAX_AGE_MS = 7 * 86_400_000

export function emptyState(): RotatorState {
  return {
    paused: false,
    health: {},
    paneSeat: {},
    seen: {},
    apiRetries: {},
    modelStep: {},
    waiting: [],
    history: [],
    lastAutoSwitchAt: {},
    probation: {},
    leftLow: {},
    modelOut: {}
  }
}

/** What the panel and the Claude console status line show. */
export type Snapshot = {
  paused: boolean
  updatedAt: number
  seats: (Seat & {
    quotaLinked?: boolean
    cooldownUntil?: number
    cooldownReason?: string
    /** How long until the first window is used up at the current pace (usage-history.ts); absent
     *  when the pace is unknown. Observed only: nothing switches on it yet. */
    runwayMs?: number
    /** Circuit breaker state for this seat (`closed` | `open` | `half_open`). */
    circuit?: CircuitState
    /** The session on screen runs on this account (as recorded when it was launched or handed
     *  off). `active` is only where new sessions start; the two differ until the pane moves. */
    inUse?: boolean
    /** Held out of rotation (`Config.heldOut`): automatic hand-offs skip this account. */
    heldOut?: true
    /** Models whose own limit was hit on this account and has not reset (`RotatorState.modelOut`):
     *  used up here for the sessions that run them, while the account goes on for other models. */
    modelOut?: { name: string; until: number }[]
  })[]
  waiting: WaitingEntry[]
  history: HistoryEntry[]
  /** Which services hand off automatically. */
  services: Record<Provider, boolean>
  /** Services whose automatic switching is turned off in Orca's own Settings (`automaticAccountSwitchingByProvider`,
   *  Orca 1.4.329 #87581) on this host while Orca's main switch is on. */
  orcaAutoSwitchOff?: Provider[]
  /** Every service counts as off for now, and why (`Config.held`): nobody turned them off. */
  held?: Held
  /** How the plugin picks the next account. */
  mode?: Mode
  /** When to hand off is "At limit" (only at a limit). */
  atLimitOnly?: boolean
  /** "Early when away" is chosen, and the user is at Orca: sessions move only at a limit for now. */
  userHere?: boolean
  /** Session on screen, as set (the panel words its waiting lines by it). */
  activeTerminal?: Config['activeTerminal']
  /** A heads-up for the session on screen: the account it runs on is nearly used up and, being on
   *  screen, it is not handed off early by itself. The panel offers to hand it off to `to` before
   *  the next prompt; the Claude status line marks it. `from` and `to` are seat keys; `why` is how
   *  low `from` is, in words. */
  lowOnScreen?: { terminalId: string; provider: Provider; from: string; to: string; why: string; server?: string }
  /** Orca's order: each service's accounts in that order, by seat key. */
  order?: Partial<Record<Provider, string[]>>
  /** The chats in use in Orca's chat view (working, or changed within a day), newest first.
   *  Each runs its next turn on the selected account, so it needs nothing from the user. Absent
   *  when Orca's CLI cannot list chats. */
  chats?: ChatRow[]
  /** The service of the agent the user is working with: the most recently active agent in the
   *  focused workspace. The panel lists that service first. */
  focused?: Provider
  /** Remote Orca server (`environmentId`) when the focused project runs on another server. */
  server?: string
  /** True when automatic hand-offs are paused specifically for `server` (e.g. managed remotely). */
  serverPaused?: boolean
  /** SSH target when the focused project runs on a direct SSH host. Orca manages no accounts
   *  there, so the seats shown do not apply to it and its panes are never switched. */
  sshHost?: string
  /** Active or recently stopped OpenCode local-model recoveries on this host. */
  opencodeRecovery?: OpenCodeRecoveryItem[]
  hermesRecovery?: OpenCodeRecoveryItem[]
  error?: string
}

/** What the panel's console status line switch shows: the focused workspace and whether the
 *  line is installed there (or why it cannot be). */
export type ConsoleLineState = { installed: boolean; workspace?: string; reason?: string }

/** Exhaustiveness helper for discriminated-union `switch` statements. */
export function assertNever(x: never): never {
  throw new Error(`Unexpected value: ${String(x)}`)
}

/** Calls `.unref()` on a Node timer handle when available (no-op in browser/DOM types). */
export function unrefTimer(timer: unknown): void {
  ;(timer as { unref?: () => void } | null | undefined)?.unref?.()
}
