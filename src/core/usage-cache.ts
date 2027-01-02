// Last-known usage per account. Orca polls only the active account in the background and fetches
// inactive ones only when its usage view opens or right after an account switch; an inactive
// Claude account with an expired token reports nothing until it runs again. So the plugin keeps
// the last reading Orca gave for every account and shows it with its
// age, treating windows whose reset time has passed as reset.
import { LIVE_FRESH_MS, type LiveReading } from './live-usage.ts'

/** How long a direct reading (Live quota) counts as current: Claude's check interval, the longest. */
const DIRECT_FRESH_MS = 15 * 60_000
import { fullest, modelBuckets } from './models.ts'
import { windowForLimitType, type ModelWindow, type Provider, type Seat, type SeatUsage, type UsageWindow } from './types.ts'

export type CachedSeat = {
  session?: UsageWindow
  weekly?: UsageWindow
  monthly?: UsageWindow
  /** The fullest model bucket, and every one of them (an entry written before they were kept
   *  apart has only `model`: read as that one bucket, `modelBuckets`). */
  model?: ModelWindow
  models?: ModelWindow[]
  ordinaryUsageAllowed?: boolean
  rateLimitReachedType?: string
  /** When Orca took this reading (its `updatedAt`), or when the plugin first saw it. */
  asOf: number
  /** Orca's last numbers and reset times, so a repeated cached row never looks fresh. */
  sig: string
  /** Set when session and weekly come from a pane's status line (`observeLive`), not from Orca. */
  origin?: SeatUsage['origin']
}

export type UsageCache = { v: 1; seats: Record<string, CachedSeat> }

export function emptyUsageCache(): UsageCache {
  return { v: 1, seats: {} }
}

/** A stored value, or an empty cache when it is missing or from another version. */
export function loadedUsageCache(value: unknown): UsageCache {
  const c = value as UsageCache | null
  return c && c.v === 1 && c.seats && typeof c.seats === 'object' ? c : emptyUsageCache()
}

const HOUR = 3_600_000
/** How long a window lasts when Orca gave no reset time. */
const WINDOW_MS = { session: 5 * HOUR, weekly: 7 * 24 * HOUR, monthly: 31 * 24 * HOUR, model: 7 * 24 * HOUR }

function strip(w: UsageWindow | undefined): UsageWindow | undefined {
  return w ? { usedPercent: w.usedPercent, resetsAt: w.resetsAt } : undefined
}

function signature(u: SeatUsage): string {
  const part = (w: UsageWindow | undefined) => (w ? `${w.usedPercent}@${w.resetsAt ?? '-'}` : '-')
  const buckets = modelBuckets(u).map((b) => `${b.name}:${part(b)}`).join(',') || '-'
  const windows = [part(u.session), part(u.weekly), part(u.monthly), buckets].join('|')
  return u.ordinaryUsageAllowed === undefined ? windows : `${windows}|${u.ordinaryUsageAllowed}|${u.rateLimitReachedType ?? ''}`
}

/**
 * Is this seat's current reading really Orca's live numbers for it? Right after an account switch
 * Orca's active slot can still hold the previous account's numbers: a reading older than the
 * switch is not trusted for the new account.
 */
export function isLive(seat: Seat, activeSince: Partial<Record<Provider, number>>): boolean {
  if (!seat.usage.known || seat.usage.hydrated) return false
  if (seat.usage.origin && seat.usage.origin !== 'pane') return true
  const since = seat.active ? activeSince[seat.provider] : undefined
  return !(since !== undefined && seat.usage.updatedAt !== undefined && seat.usage.updatedAt < since)
}

/** Puts a reading's model buckets in a cache entry, or takes them out when it has none. */
function keepBuckets(entry: CachedSeat, usage: Pick<SeatUsage, 'model' | 'models'>): void {
  const buckets = modelBuckets(usage).map((b) => ({ ...strip(b)!, name: b.name }))
  const top = fullest(buckets)
  if (top) {
    entry.model = top
    entry.models = buckets
  } else {
    delete entry.model
    delete entry.models
  }
}

function cacheKey(scope: string | undefined, seatKey: string): string {
  return scope ? `${scope}|${seatKey}` : seatKey
}

function inScope(scope: string | undefined, key: string): boolean {
  return scope ? key.startsWith(`${scope}|`) : !key.includes('|')
}

/** Records every live reading; prunes accounts Orca no longer lists (with `prune` off, `seats` is
 *  only some of the accounts, such as Live quota's checks, and nothing else is touched). Returns
 *  whether it changed. */
export function observe(
  cache: UsageCache,
  seats: readonly Seat[],
  now: number,
  activeSince: Partial<Record<Provider, number>>,
  scope?: string,
  prune = true
): boolean {
  let changed = false
  const listed = new Set(seats.map((s) => cacheKey(scope, s.key)))
  for (const key of prune ? Object.keys(cache.seats) : []) {
    if (inScope(scope, key) && !listed.has(key)) {
      delete cache.seats[key]
      changed = true
    }
  }
  for (const seat of seats) {
    if (!isLive(seat, activeSince)) continue
    const key = cacheKey(scope, seat.key)
    const sig = signature(seat.usage)
    const prev = cache.seats[key]
    const asOf = seat.usage.updatedAt ?? now
    const direct = seat.usage.origin && seat.usage.origin !== 'pane'
    if (prev?.origin && prev.origin !== 'pane' && (prev.asOf > asOf || (!direct && seat.usage.updatedAt === undefined))) continue
    // Never let an older timestamped Orca reading overwrite a newer Orca reading.
    if (prev && !prev.origin && !direct && seat.usage.updatedAt !== undefined && prev.asOf > seat.usage.updatedAt) continue
    if (prev && prev.sig === sig && !(direct && asOf > prev.asOf)) continue
    if (prev?.origin === 'pane' && prev.asOf >= asOf) {
      // A pane reported after Orca took this reading: its session and weekly stand. The model
      // buckets only ever come from Orca.
      prev.sig = sig
      keepBuckets(prev, seat.usage)
      changed = true
      continue
    }
    const entry: CachedSeat = { asOf, sig }
    if (direct) entry.origin = seat.usage.origin
    if (seat.usage.ordinaryUsageAllowed !== undefined) entry.ordinaryUsageAllowed = seat.usage.ordinaryUsageAllowed
    if (seat.usage.rateLimitReachedType) entry.rateLimitReachedType = seat.usage.rateLimitReachedType
    const session = strip(seat.usage.session)
    const weekly = strip(seat.usage.weekly)
    const monthly = strip(seat.usage.monthly)
    if (session) entry.session = session
    if (weekly) entry.weekly = weekly
    if (monthly) entry.monthly = monthly
    keepBuckets(entry, seat.usage)
    cache.seats[key] = entry
    changed = true
  }
  return changed
}

/** Two readings of one window: both give its reset time, at most a minute apart. */
function sameWindow(a: UsageWindow, b: UsageWindow): boolean {
  return a.resetsAt !== null && b.resetsAt !== null && Math.abs(a.resetsAt - b.resetsAt) <= 60_000
}

/** One window of a pane reading against what is remembered. Panes of one account each show the
 *  limits of their own last answer from Claude, so an idle pane can report older numbers than a
 *  busy one: within one window usage never goes down, and a pane that only knows a window that
 *  has ended does not replace a current one. */
function merged(prev: UsageWindow | undefined, next: UsageWindow | undefined, now: number): UsageWindow | undefined {
  if (!next) return prev
  if (!prev) return kept(next)
  if (next.reset && prev.resetsAt !== null && prev.resetsAt > now) return prev
  if (sameWindow(prev, next) && next.usedPercent < prev.usedPercent) return { usedPercent: prev.usedPercent, resetsAt: next.resetsAt }
  return kept(next)
}

function kept(w: UsageWindow): UsageWindow {
  return w.reset ? { usedPercent: w.usedPercent, resetsAt: w.resetsAt, reset: true } : { usedPercent: w.usedPercent, resetsAt: w.resetsAt }
}

/**
 * Records a pane's own reading for a seat (live-usage.ts). It replaces session and weekly, keeps
 * the model buckets (only Orca reports them) and marks the entry `origin: 'pane'`. A reading no newer
 * than what is remembered is ignored. Returns whether the cache changed.
 */
export function observeLive(cache: UsageCache, seatKey: string, reading: LiveReading, now: number, scope?: string): boolean {
  const key = cacheKey(scope, seatKey)
  const prev = cache.seats[key]
  if (prev && reading.asOf <= prev.asOf) return false
  const entry: CachedSeat = { asOf: reading.asOf, sig: prev?.sig ?? '', origin: 'pane' }
  const session = merged(prev?.session, reading.session, now)
  const weekly = merged(prev?.weekly, reading.weekly, now)
  if (session) entry.session = session
  if (weekly) entry.weekly = weekly
  if (prev?.monthly) entry.monthly = kept(prev.monthly)
  if (prev?.ordinaryUsageAllowed === false) {
    entry.ordinaryUsageAllowed = false
    if (prev.rateLimitReachedType) entry.rateLimitReachedType = prev.rateLimitReachedType
  }
  if (prev) keepBuckets(entry, prev)
  cache.seats[key] = entry
  return true
}

/** A cached window as it stands now: reset when its reset time has passed, gone when too old. */
function project(w: UsageWindow | undefined, asOf: number, lengthMs: number, now: number): UsageWindow | undefined {
  if (!w) return undefined
  // A pane reading taken after its window had ended (see `parseLive`).
  if (w.reset && w.resetsAt === null) return now - asOf > lengthMs ? undefined : { usedPercent: 0, resetsAt: null, reset: true }
  if (w.resetsAt !== null && w.resetsAt <= now) {
    return now - w.resetsAt > lengthMs ? undefined : { usedPercent: 0, resetsAt: null, reset: true }
  }
  if (w.resetsAt === null && now - asOf > lengthMs) return undefined
  return { usedPercent: w.usedPercent, resetsAt: w.resetsAt }
}

/**
 * The usage the plugin should use for a seat: Orca's live numbers when it has them, else the last
 * reading (projected past resets), else unknown. Orca's current reason (stale token, rate limited,
 * …) is kept either way.
 *
 * A pane's own reading (`observeLive`) wins over Orca's when it is the newer of the two, and counts
 * as live for 10 minutes. It belongs to the account whose pane wrote it, so the `activeSince` guard
 * (which protects against Orca's active slot still holding the previous account) does not apply.
 */
export function resolve(
  seat: Seat,
  cache: UsageCache,
  now: number,
  maxAgeMs: number,
  activeSince: Partial<Record<Provider, number>>,
  scope?: string
): SeatUsage {
  const current = seat.usage
  const key = cacheKey(scope, seat.key)
  const cachedEntry = cache.seats[key]
  const cachedPane = cachedEntry?.origin === 'pane' ? cachedEntry : undefined
  const orcaLive = isLive(seat, activeSince)
  const paneAge = cachedPane ? now - cachedPane.asOf : -1
  const paneFresh = !!cachedPane && paneAge >= 0 && paneAge <= LIVE_FRESH_MS
  // A direct reading (Live quota) within its check interval is as current as numbers get: it is
  // shown as live, not as an old reading.
  const entryAge = cachedEntry ? now - cachedEntry.asOf : -1
  const directFresh = !!cachedEntry?.origin && cachedEntry.origin !== 'pane' && entryAge >= 0 && entryAge <= DIRECT_FRESH_MS
  const newerCachedReading =
    !!cachedEntry?.origin &&
    entryAge >= 0 &&
    cachedEntry.asOf > (current.updatedAt ?? 0) &&
    (!!cachedPane || (maxAgeMs > 0 && entryAge <= maxAgeMs))
  if (orcaLive && !newerCachedReading) {
    const asOf = current.updatedAt
    const rawBuckets = modelBuckets(current)
    const allWindows = [current.session, current.weekly, current.monthly, ...rawBuckets]
    const hasResetSince =
      typeof asOf === 'number' &&
      allWindows.some((w) => w && typeof w.resetsAt === 'number' && w.resetsAt > asOf && w.resetsAt <= now)
    const hasPastReset = allWindows.some((w) => w && typeof w.resetsAt === 'number' && w.resetsAt <= now)
    if (!hasPastReset) {
      const live: SeatUsage = { ...current, known: true, source: 'live' }
      if (current.updatedAt !== undefined) live.asOf = current.updatedAt
      return live
    }
    const baseAsOf = asOf ?? now
    // Orca 1.4.320+ (#77788) and cached inactive readings (e.g. `rateLimits.antigravityAccounts`)
    // can carry windows whose `resetsAt` has already passed. When a window was already past its
    // reset at the time the live reading was taken (e.g. an idle window whose `resetsAt` is more
    // than one window length old), project it to `{ usedPercent: 0, resetsAt: null, reset: true }`
    // instead of dropping it; only age out windows that reset *after* `asOf` and have since elapsed
    // past another full window.
    const projectLive = (w: UsageWindow | undefined, lengthMs: number): UsageWindow | undefined => {
      if (!w) return undefined
      if (w.resetsAt !== null && w.resetsAt <= now && (typeof asOf !== 'number' || w.resetsAt <= asOf)) {
        return { usedPercent: 0, resetsAt: null, reset: true }
      }
      return project(w, baseAsOf, lengthMs, now)
    }
    const session = projectLive(current.session, WINDOW_MS.session)
    const weekly = projectLive(current.weekly, WINDOW_MS.weekly)
    const monthly = projectLive(current.monthly, WINDOW_MS.monthly)
    const buckets: ModelWindow[] = []
    for (const b of rawBuckets) {
      const w = projectLive(b, WINDOW_MS.model)
      if (w) buckets.push({ ...w, name: b.name })
    }
    const modelWin = fullest(buckets)
    const blockedWindow = windowForLimitType(current)
    const allKnownReset =
      !blockedWindow &&
      [current.session, current.weekly, current.monthly, current.model].some((w) => w?.resetsAt != null) &&
      [current.session, current.weekly, current.monthly, current.model].every((w) => w?.resetsAt == null || w.resetsAt <= now)
    const knownBlocked =
      current.ordinaryUsageAllowed === false &&
      !allKnownReset &&
      (blockedWindow?.resetsAt == null || blockedWindow.resetsAt > now)
    const known = !!(session || weekly || monthly || modelWin || knownBlocked)
    const hasFreshWindow = [session, weekly, monthly, ...buckets].some((w) => w && !w.reset) || knownBlocked
    const projected: SeatUsage = {
      known,
      source: !known ? 'unknown' : !hasResetSince && hasFreshWindow ? 'live' : 'projected',
      ...(current.updatedAt !== undefined ? { asOf: current.updatedAt, updatedAt: current.updatedAt } : {}),
      ...(current.origin ? { origin: current.origin } : {}),
      ...(current.reason ? { reason: current.reason } : {}),
      ...(current.detail ? { detail: current.detail } : {}),
      ...(current.retryAt ? { retryAt: current.retryAt } : {})
    }
    if (knownBlocked) {
      projected.ordinaryUsageAllowed = false
      if (current.rateLimitReachedType) projected.rateLimitReachedType = current.rateLimitReachedType
    }
    if (session) projected.session = session
    if (weekly) projected.weekly = weekly
    if (monthly) projected.monthly = monthly
    if (modelWin) {
      projected.model = modelWin
      projected.models = buckets
    }
    return projected
  }
  const keep: Partial<SeatUsage> = {}
  if (current.reason) keep.reason = current.reason
  if (current.detail) keep.detail = current.detail
  if (current.retryAt) keep.retryAt = current.retryAt
  if (current.planRefusedAt !== undefined) keep.planRefusedAt = current.planRefusedAt
  const cached = cachedEntry
  const upToDate = paneFresh || directFresh
  const hasCached = !!cached && entryAge >= 0 && (upToDate || (maxAgeMs > 0 && entryAge <= maxAgeMs))
  const cachedWins =
    hasCached &&
    (!current.hydrated || (upToDate && cached!.asOf >= (current.updatedAt ?? 0)) || cached!.asOf > (current.updatedAt ?? 0))
  // Orca 1.4.330 (#103086): preserve hydrated startup readings and Claude kept-error spent windows
  // when OAH has no newer cached reading, dropping elapsed windows without inventing 0 % room.
  if (current.hydrated && !cachedWins) {
    const keepUnreset = (w: UsageWindow | undefined): UsageWindow | undefined =>
      w && (w.resetsAt === null || w.resetsAt > now) ? { usedPercent: w.usedPercent, resetsAt: w.resetsAt } : undefined
    const session = keepUnreset(current.session)
    const weekly = keepUnreset(current.weekly)
    const monthly = keepUnreset(current.monthly)
    const buckets: ModelWindow[] = []
    for (const b of modelBuckets(current)) {
      const w = keepUnreset(b)
      if (w) buckets.push({ ...w, name: b.name })
    }
    const modelWin = fullest(buckets)
    const known = !!(session || weekly || monthly || modelWin)
    if (!known) return { ...keep, known: false, source: 'unknown' }
    const hydratedUsage: SeatUsage = {
      ...keep,
      known: true,
      source: 'cached',
      hydrated: true,
      ...(current.updatedAt !== undefined ? { asOf: current.updatedAt, updatedAt: current.updatedAt } : {})
    }
    if (session) hydratedUsage.session = session
    if (weekly) hydratedUsage.weekly = weekly
    if (monthly) hydratedUsage.monthly = monthly
    if (modelWin) {
      hydratedUsage.model = modelWin
      hydratedUsage.models = buckets
    }
    return hydratedUsage
  }
  if (!hasCached) {
    return { ...keep, known: false, source: 'unknown' }
  }
  const session = project(cached.session, cached.asOf, WINDOW_MS.session, now)
  const weekly = project(cached.weekly, cached.asOf, WINDOW_MS.weekly, now)
  const monthly = project(cached.monthly, cached.asOf, WINDOW_MS.monthly, now)
  // Each model bucket as it stands now; the fullest of them is the one shown.
  const buckets: ModelWindow[] = []
  for (const b of modelBuckets(cached)) {
    const w = project(b, cached.asOf, WINDOW_MS.model, now)
    if (w) buckets.push({ ...w, name: b.name })
  }
  const modelWin = fullest(buckets)
  const blockedWindow = windowForLimitType(cached)
  const allKnownReset =
    !blockedWindow &&
    [cached.session, cached.weekly, cached.monthly, cached.model].some((w) => w?.resetsAt != null) &&
    [cached.session, cached.weekly, cached.monthly, cached.model].every((w) => w?.resetsAt == null || w.resetsAt <= now)
  const knownBlocked =
    cached.ordinaryUsageAllowed === false &&
    !allKnownReset &&
    (blockedWindow?.resetsAt == null || blockedWindow.resetsAt > now)
  const usage: SeatUsage = { ...keep, known: !!(session || weekly || monthly || modelWin || knownBlocked), source: upToDate ? 'live' : 'cached', asOf: cached.asOf }
  if (knownBlocked) {
    usage.ordinaryUsageAllowed = false
    if (cached.rateLimitReachedType) usage.rateLimitReachedType = cached.rateLimitReachedType
  }
  if (cached.origin) usage.origin = cached.origin
  if (session) usage.session = session
  if (weekly) usage.weekly = weekly
  if (monthly) usage.monthly = monthly
  if (modelWin) {
    usage.model = modelWin
    usage.models = buckets
  }
  if ([session, weekly, monthly, ...buckets].some((w) => w?.reset)) usage.source = 'projected'
  if (!usage.known) usage.source = 'unknown'
  return usage
}
