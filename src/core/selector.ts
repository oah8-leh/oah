// Which seat comes next: the chain, eligibility, Smart or the account order, switch-back, earliest reset.
import { bucketFor } from './models.ts'
import { NO_CONTEXT, candidateOf, headroom, rank, type SmartContext, type Tier } from './smart.ts'
import {
  BLIND_COOLDOWN_CAP_MINUTES,
  STRIKE_TTL_MS,
  effectiveUsedPercent,
  isPlanRefused,
  windowForLimitType,
  type CircuitState,
  type Config,
  type Provider,
  type Seat,
  type SeatHealth,
  type SeatTarget
} from './types.ts'

export type { Tier }

function tokens(list: string): string[] {
  return list
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean)
}

function matches(seat: Seat, token: string): boolean {
  if (token.endsWith(':*')) return seat.provider === token.slice(0, -2)
  if (seat.key.toLowerCase() === token || seat.label.toLowerCase() === token) return true
  // `provider:account`, e.g. `claude:work@example.com`: that service's account by its label.
  const colon = token.indexOf(':')
  return colon > 0 && seat.provider === token.slice(0, colon) && seat.label.toLowerCase() === token.slice(colon + 1)
}

/** Does an entry of an account list name one of these seats? */
export function namesAny(seats: readonly Seat[], token: string): boolean {
  const t = token.trim().toLowerCase()
  return seats.some((s) => matches(s, t))
}

/**
 * The ordered seats a pane on `provider` may move through: only that provider's own accounts,
 * never another service. `chain` orders them; tokens are a seat key (`claude:<id>`), an
 * email/label, or `provider:*`. Seats the chain leaves out follow in Orca's order.
 */
export function buildChain(seats: readonly Seat[], provider: Provider, config: Config): Seat[] {
  const ordered: Seat[] = []
  const add = (s: Seat) => {
    if (!ordered.includes(s)) ordered.push(s)
  }
  const server = seats.find((s) => s.provider === provider)?.server ?? seats[0]?.server
  const rawChain = server ? (config.serverChains?.[server] ?? '') : config.chain
  for (const token of tokens(rawChain)) seats.filter((s) => matches(s, token)).forEach(add)
  // Seats of this provider that the chain does not mention still belong to its pool.
  seats.filter((s) => s.provider === provider).forEach(add)
  return ordered.filter((s) => s.provider === provider)
}

/** Held out of rotation (`Config.heldOut`): the account keeps its place and its sign-in, and
 *  nothing the plugin decides picks it. An account the user names (the panel's hand-off to it,
 *  `oah use`) does not come through here. */
export function heldOut(seat: Pick<Seat, 'key' | 'server'>, config: Pick<Config, 'heldOut'> | undefined): boolean {
  return !!config?.heldOut?.includes(heldOutKey({ seatKey: seat.key, server: seat.server }))
}

/** How a held-out account is stored: its seat key on this computer and `<server>|<seat key>` on a
 *  paired server, whose accounts are other accounts under the same keys (as the engine's
 *  `scopedKey`). A key that already names its server is kept. */
export function heldOutKey(target: SeatTarget): string {
  return target.server && !target.seatKey.includes('|') ? `${target.server}|${target.seatKey}` : target.seatKey
}

/** The held-out accounts as stored (`heldOut` in config.json): seat keys, each once. Anything
 *  else reads as none, so an account is held out only when it was said so. */
export function heldOutList(stored: unknown): string[] {
  if (!Array.isArray(stored)) return []
  return [...new Set(stored.filter((key): key is string => typeof key === 'string' && key.trim() !== '').map((key) => key.trim()))]
}

function full(window: { usedPercent: number; resetsAt: number | null } | undefined, now: number) {
  if (!window) return false
  if (window.resetsAt !== null && window.resetsAt <= now) return false // already reset
  return window.usedPercent >= 100
}

/** Formal 3-state circuit breaker for a seat: `open` (cooling), `half_open` (probing recovery), or `closed` (healthy). */
export function circuitState(health: SeatHealth | undefined, now: number): CircuitState {
  if (health?.cooldownUntil && health.cooldownUntil > now) return 'open'
  if (health?.circuit === 'half_open') return 'half_open'
  if ((health?.consecutiveFailures ?? 0) > 0 && (health?.freedAt !== undefined || health?.cooldownUntil !== undefined)) {
    return 'half_open'
  }
  return 'closed'
}

/** Not cooling down, and not known to be used up. */
export function isEligible(seat: Seat, health: SeatHealth | undefined, now: number, config?: Config): boolean {
  if (circuitState(health, now) === 'open') return false
  if (seat.usage.reason === 'sign-in') return false
  if (isPlanRefused(seat.usage, now, seat.directQuotaIssue)) return false
  return !exhausted(seat, now, config)
}

/** Strikes that still count: they lapse 24 h after the last one. */
export function strikesOf(health: SeatHealth | undefined, now: number): number {
  if (!health?.strikes || typeof health.strikeAt !== 'number') return 0
  return now - health.strikeAt < STRIKE_TTL_MS ? health.strikes : 0
}

/** The guessed cooldown after the `strikes`-th banner on a seat with no numbers and no reset time:
 *  the default, doubled per strike, capped at 5 h (or at the default, when that is longer). */
export function blindCooldownMs(config: Config, strikes: number): number {
  const base = Math.max(1, config.defaultCooldownMinutes)
  const minutes = Math.min(base * 2 ** Math.max(0, strikes - 1), Math.max(BLIND_COOLDOWN_CAP_MINUTES, base))
  return minutes * 60_000
}

/**
 * How much the plugin knows about a seat it could switch to:
 * - `A`: usage is known (live, or a remembered reading) and not used up;
 * - `B+`: no numbers, but a cooldown that ended at a real reset time has expired and the seat has
 *   no strikes, so it is presumed reset;
 * - `B`: no numbers at all;
 * - null: cooling down or used up, so not a target.
 */
const RANK: Record<Tier, number> = { A: 0, 'B+': 1, B: 2 }

export function tier(seat: Seat, health: SeatHealth | undefined, now: number, config?: Config): Tier | null {
  if (!isEligible(seat, health, now, config)) return null
  // Orca 1.4.330 (#103086): hydrated startup readings never prove room, so they never claim Tier A.
  if (seat.usage.known && !seat.usage.hydrated) return 'A'
  const expired = health?.freedAt !== undefined || health?.cooldownUntil !== undefined
  return health?.resetKnown && expired && strikesOf(health, now) === 0 ? 'B+' : 'B'
}

/** Known to be at 100 % in a window that has not reset yet, or Codex ordinaryUsageAllowed === false.
 *  The account's own windows only: a model's own weekly window that is full is that model used
 *  up on the account, for the sessions that run it (models.ts), not the account used up.
 *  (`config` is taken for the callers that pass it; nothing in it is read.) */
export function exhausted(seat: Seat, now: number, _config?: Config): boolean {
  if (!seat.usage.known) return false
  if (seat.usage.ordinaryUsageAllowed === false) return true
  return full(seat.usage.session, now) || full(seat.usage.weekly, now) || full(seat.usage.monthly, now)
}

/** Lower is better (the headroom gap). Unknown usage counts as the middle. When `now` is given,
 *  windows whose reset time has already passed are ignored (Orca 1.4.320 #77788). */
export function load(seat: Seat, now?: number): number {
  if (!seat.usage.known || seat.usage.hydrated) return 50
  return Math.max(
    effectiveUsedPercent(seat.usage.weekly, now),
    effectiveUsedPercent(seat.usage.monthly, now),
    effectiveUsedPercent(seat.usage.session, now) / 2
  )
}

/**
 * Hysteresis for advisory (threshold) moves: with both usages known, the target must have at
 * least `minHeadroomGap` points more room, so two seats near the line never ping-pong. An
 * exhausted seat (100 %) may always leave. A target without numbers is never "clearly better":
 * only a seat known to be at 100 % may move onto it.
 *
 * `low`: the seat is being left because it is about to run out (Auto, Custom order). It then
 * counts as having no room left, and the target needs the gap as room in its fullest window.
 * `load` halves 5-hour use, so a seat at 97 % of its 5-hour window would otherwise fail the gap
 * against any target with moderate weekly use, and never leave before the limit.
 */
export function enoughGap(from: Seat | undefined, to: Seat, config: Config, low = false, /** The model the session runs, when known: its own window counts as the others do (`rotate`). */ model?: string, now?: number): boolean {
  if (!from) return true
  const own = model && config.modelWindowPolicy === 'rotate' ? effectiveUsedPercent(bucketFor(from.usage, model), now) : 0
  const worst = from.usage.known
    ? Math.max(
        effectiveUsedPercent(from.usage.session, now),
        effectiveUsedPercent(from.usage.weekly, now),
        effectiveUsedPercent(from.usage.monthly, now),
        own
      )
    : 0
  if (!to.usage.known || to.usage.hydrated) return worst >= 100
  // Only Orca's live numbers are compared: a remembered reading ("reset since", a few hours old)
  // is good enough to rule a seat in or out, not to measure a few points of headroom.
  const live = (s: Seat) => s.usage.known && !s.usage.hydrated && (s.usage.source === undefined || s.usage.source === 'live')
  if (!live(from) || !live(to)) return true
  if (worst >= 100) return true
  if (low) return headroom(to, config, model, now) >= config.minHeadroomGap
  return load(from, now) - load(to, now) >= config.minHeadroomGap
}

export type PickOptions = {
  /**
   * - `hard` (default): a limit was hit. Known seats first, then presumed-reset ones, then seats
   *   without numbers (fewest strikes first); Smart or the account order picks within one tier
   *   (the account order: the highest known or presumed-reset seat, else the next in turn).
   * - `advisory`: a threshold or idle move. Only a known seat, unless the source is known to be
   *   at 100 % and no known seat exists.
   * - `manual`: the user asked. Tiers are ignored; every eligible seat competes as before.
   */
  mode?: 'hard' | 'advisory' | 'manual'
  /** For `advisory`: the seat being left is known to be at 100 %. */
  sourceExhausted?: boolean
  /** For the `smart` strategy: usage history, pane counts and the accounts set aside. Without
   *  it Smart ranks on the accounts' numbers alone. */
  smart?: SmartContext
  /** Accounts an `advisory` move never goes to: left as Low a moment ago, or Low now. */
  avoid?: ReadonlySet<string>
  /** Only these accounts may be picked (a model cap: the ones with room in that model's bucket). */
  only?: ReadonlySet<string>
  /** Accounts that already refused the current message/turn until their limit resets or recovers
   *  (Orca 1.4.324 #84263); ignored for manual picks. */
  refused?: ReadonlySet<string>
  /** The account the session runs on, when it may be the answer (a waiting session goes on where
   *  it is once its own account has room): it stays a candidate although it is held out. */
  own?: string
}

export function pickNext(
  chain: readonly Seat[],
  currentKey: string | undefined,
  health: Record<string, SeatHealth>,
  config: Config,
  now: number,
  options: PickOptions = {}
): Seat | null {
  const mode = options.mode ?? 'hard'
  const tiers = new Map<Seat, Tier>()
  const smart = config.strategy === 'smart' ? (options.smart ?? NO_CONTEXT) : null
  const candidates = new Map<Seat, ReturnType<typeof candidateOf>>()
  const currentAt = smart ? chain.findIndex((x) => x.key === currentKey) : -1
  for (let index = 0; index < chain.length; index++) {
    const s = chain[index]!
    if (s.key === currentKey) continue
    // Held out of rotation: never picked, whoever asks (the next-account command too).
    if (heldOut(s, config) && s.key !== options.own) continue
    if (options.only && !options.only.has(s.key)) continue
    if (mode !== 'manual' && options.refused?.has(s.key)) continue
    if (mode === 'advisory' && options.avoid?.has(s.key)) continue
    const t = tier(s, health[s.key], now, config)
    if (!t) continue
    if (smart) {
      const rawChain = s.server ? (config.serverChains?.[s.server] ?? '') : config.chain
      const c = candidateOf(s, t, strikesOf(health[s.key], now), health[s.key], smart, config, now, {
        chainIndex: rawChain.trim() ? index : 0,
        turn: (index - currentAt - 1 + 2 * chain.length) % chain.length
      })
      // A move that is only advice never goes to an account that is itself about to run out, or
      // that was left for that reason a moment ago.
      if (mode === 'advisory' && (c.avoided || c.assessment.state === 'low')) continue
      candidates.set(s, c)
    }
    tiers.set(s, t)
  }
  if (tiers.size === 0) return null
  let pool = [...tiers.keys()]
  if (mode !== 'manual') {
    // The best tier that has a seat; Smart or the account order only chooses within it.
    const best = Math.min(...pool.map((s) => RANK[tiers.get(s)!]))
    if (mode === 'advisory' && best > RANK.A && !options.sourceExhausted) return null
    pool = pool.filter((s) => RANK[tiers.get(s)!] === best)
    if (best === RANK.B) {
      const fewest = Math.min(...pool.map((s) => strikesOf(health[s.key], now)))
      pool = pool.filter((s) => strikesOf(health[s.key], now) === fewest)
    }
    // Prefer `closed` circuit seats over `half_open` recovering seats within the same tier.
    const closedOnly = pool.filter((s) => circuitState(health[s.key], now) === 'closed')
    if (closedOnly.length > 0) pool = closedOnly
  }
  if (smart) return rank(pool.map((s) => candidates.get(s)!), config, now)[0]!.seat
  // The account order is a ranking: the highest account in it that is known to have room, or is
  // presumed reset (the same accounts a running session goes back to, `preferredOver`). So a
  // session on the second account goes to the first when that is free again, not on to the third
  // (after which new sessions would be sent back to the first anyway: two selection changes).
  if (mode !== 'manual' && RANK[tiers.get(pool[0]!)!] < RANK.B) return pool[0]!
  // Accounts without numbers, and the next-account command: the next seat after the current one
  // in chain order, wrapping around, so each is tried in turn.
  const at = chain.findIndex((s) => s.key === currentKey)
  for (let i = 1; i <= chain.length; i++) {
    const s = chain[(at + i + chain.length) % chain.length]!
    if (pool.includes(s)) return s
  }
  return pool[0]!
}

/**
 * Switch-back: the first usable seat *ahead* of `currentKey` in the chain, when the chain is a
 * priority order (Custom order, which turns `switchBack` on). Null when the current seat is already
 * the best one, or nothing ahead of it qualifies.
 *
 * - `pane`: a running session would be closed and resumed there, so the seat must be known (A) or
 *   presumed reset (B+).
 * - `launch` (default): only the selection for new launches moves, so a seat without numbers and
 *   without strikes (B) also qualifies; selecting it is what makes Orca fetch its usage.
 */
export function preferredOver(
  chain: readonly Seat[],
  currentKey: string | undefined,
  health: Record<string, SeatHealth>,
  config: Config,
  now: number,
  scope: 'pane' | 'launch' = 'launch',
  /** Accounts not to go back to yet: left as Low, or Low now. */
  avoid?: ReadonlySet<string>
): Seat | null {
  if (!config.switchBack || config.strategy !== 'drain') return null
  const at = chain.findIndex((s) => s.key === currentKey)
  if (at <= 0) return null
  // A session, or the selection, on an account held out of rotation was put there by hand: the
  // order does not take it back. Nor does anything go back to a held-out account.
  if (heldOut(chain[at]!, config)) return null
  for (const s of chain.slice(0, at)) {
    if (heldOut(s, config)) continue
    if (avoid?.has(s.key)) continue
    const t = tier(s, health[s.key], now, config)
    if (t === 'A' || t === 'B+') return s
    if (t === 'B' && scope === 'launch' && strikesOf(health[s.key], now) === 0) return s
  }
  return null
}

/** When the first seat in the chain frees up; null when nothing says. An account held out of
 *  rotation is not waited for, except `own`, the account the waiting session runs on. */
export function earliestReset(
  chain: readonly Seat[],
  health: Record<string, SeatHealth>,
  now: number,
  config?: Pick<Config, 'heldOut'>,
  own?: string
): number | null {
  let best: number | null = null
  for (const s of chain) {
    if (heldOut(s, config) && s.key !== own) continue
    if (s.usage.reason === 'sign-in' && s.key !== own) continue
    if (isPlanRefused(s.usage, now, s.directQuotaIssue) && s.key !== own) continue
    const windowTimes = [
      s.usage.session && s.usage.session.usedPercent >= 100 ? s.usage.session.resetsAt : null,
      s.usage.weekly && s.usage.weekly.usedPercent >= 100 ? s.usage.weekly.resetsAt : null,
      s.usage.monthly && s.usage.monthly.usedPercent >= 100 ? s.usage.monthly.resetsAt : null
    ].filter((t): t is number => typeof t === 'number' && t > now)
    // Codex can block ordinary usage (`ordinaryUsageAllowed === false`) while reporting < 100 %
    // on a window; honor the matching `rateLimitReachedType` window (or earliest future window)
    // even when a shorter cooldownUntil is also present.
    if (windowTimes.length === 0 && s.usage.known && s.usage.ordinaryUsageAllowed === false) {
      const matched = windowForLimitType(s.usage)?.resetsAt
      if (typeof matched === 'number' && matched > now) {
        windowTimes.push(matched)
      } else {
        const candidates = [s.usage.session?.resetsAt, s.usage.weekly?.resetsAt, s.usage.monthly?.resetsAt, s.usage.model?.resetsAt].filter(
          (t): t is number => typeof t === 'number' && t > now
        )
        if (candidates.length) windowTimes.push(Math.min(...candidates))
      }
    }
    const cooldown = health[s.key]?.cooldownUntil
    const fullTimes = [
      ...(typeof cooldown === 'number' && cooldown > now ? [cooldown] : []),
      ...windowTimes
    ]
    const seatFree = fullTimes.length ? Math.max(...fullTimes) : null
    if (seatFree !== null && (best === null || seatFree < best)) best = seatFree
  }
  return best
}
