// Turns `orca account list --json` (its `result`) into seats with usage. Orca already polls usage
// for every managed account, so the plugin never touches tokens or keychains itself.
import { liveKeyOfHome } from './live-usage.ts'
import { withBuckets } from './models.ts'
import type { ModelWindow, Provider, Seat, SeatUsage, UsageWindow } from './types.ts'

type Json = Record<string, any>

/** Shortest billing month (28 days minus 1 h DST, matching probes.ts) and weekly window threshold
 *  so Codex Free/Go 30-day windows reported in `r.session` (Orca 1.4.329 #72270) map to `monthly`. */
const MIN_MONTHLY_WINDOW_MINUTES = (28 * 24 - 1) * 60
const MIN_WEEKLY_WINDOW_MINUTES = 6.5 * 24 * 60

function win(value: unknown): UsageWindow | undefined {
  if (!value || typeof value !== 'object') return undefined
  const v = value as Json
  if (typeof v.usedPercent !== 'number') return undefined
  return { usedPercent: v.usedPercent, resetsAt: typeof v.resetsAt === 'number' ? v.resetsAt : null }
}

function spentDatedWindow(w: UsageWindow | undefined): UsageWindow | undefined {
  return w && w.usedPercent >= 100 && w.resetsAt !== null ? w : undefined
}

function usageFrom(
  rl: unknown,
  row?: Json,
  expectedAccountId?: string | readonly string[],
  lastAuthenticatedAt?: number,
  provider?: Provider
): SeatUsage {
  if (!rl || typeof rl !== 'object') return { known: false, source: 'unknown', reason: 'not-reported' }
  const r = rl as Json
  const resolvedProvider = provider ?? (r.provider === 'claude' || r.provider === 'codex' || r.provider === 'antigravity' ? r.provider : undefined)
  const readingId =
    typeof r.usageMetadata?.readingAccount?.accountId === 'string'
      ? r.usageMetadata.readingAccount.accountId
      : typeof r.usageMetadata?.account?.id === 'string'
        ? r.usageMetadata.account.id
        : undefined
  const readingMatches = (expected: string, reading: string): boolean =>
    reading === expected ||
    (expected === 'system' &&
      (reading === 'claude-system-default' || reading === 'codex-system-default' || reading === 'antigravity-system-default'))
  const expectedIds = typeof expectedAccountId === 'string' ? [expectedAccountId] : expectedAccountId
  if (expectedIds?.length && readingId && !expectedIds.some((id) => readingMatches(id, readingId))) {
    // Orca's active slot still carries the previous account's numbers right after a switch.
    return { known: false, source: 'unknown', reason: 'fetching' }
  }
  const updatedAt = typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : undefined
  const staleByAuth =
    typeof lastAuthenticatedAt === 'number' &&
    Number.isFinite(lastAuthenticatedAt) &&
    updatedAt !== undefined &&
    updatedAt < lastAuthenticatedAt
  const hydrated = r.usageMetadata?.hydrated === true
  // Orca 1.4.330 (#103086): hydrated readings older than the latest login are ignored.
  if (hydrated && staleByAuth) {
    return { known: false, source: 'unknown', reason: 'not-reported' }
  }
  let session = win(r.session)
  let weekly = win(r.weekly)
  let monthly = win(r.monthly)
  // Orca 1.4.329 (#72270): Codex Free/Go plans report their single 30-day window in `r.session`
  // with `windowMinutes: 43200` (snapped ±1 min). Promote long windows to `monthly` / `weekly`
  // so OAH's `accounts.ts` and `probes.ts` agree and 30d usage is never halved or expired as 5h.
  const sessionMins = typeof r.session?.windowMinutes === 'number' && Number.isFinite(r.session.windowMinutes) ? r.session.windowMinutes : undefined
  if (session && sessionMins !== undefined) {
    if (!monthly && sessionMins >= MIN_MONTHLY_WINDOW_MINUTES) {
      monthly = session
      session = undefined
    } else if (!weekly && sessionMins >= MIN_WEEKLY_WINDOW_MINUTES && sessionMins < MIN_MONTHLY_WINDOW_MINUTES) {
      weekly = session
      session = undefined
    }
  }
  // Model buckets: Claude reports e.g. `fableWeekly`, `opusWeekly`. Every one is kept, since a
  // session is judged by its own model's; `model` is the fullest, for the places that show one.
  const buckets: ModelWindow[] = []
  for (const [k, v] of Object.entries(r)) {
    const m = k.match(/^([a-z]+)Weekly$/)
    const w = m ? win(v) : undefined
    if (m && w) buckets.push({ ...w, name: m[1]! })
  }
  // Antigravity: Orca reports pool windows in `r.buckets` (`gemini-5h`, `gemini-weekly`, `3p-5h`,
  // `3p-weekly`). Fall back to `gemini-5h` / `gemini-weekly` when top-level `session` / `weekly`
  // are absent, and keep the fuller 3P bucket as a model window (matching probes.ts) so a full
  // Claude/GPT pool stays visible without marking the Gemini account itself exhausted.
  if ((r.provider === 'antigravity' || r.provider === undefined) && Array.isArray(r.buckets)) {
    const byId = new Map<string, UsageWindow>()
    for (const b of r.buckets) {
      if (!b || typeof b !== 'object' || typeof b.id !== 'string') continue
      const w = win(b)
      if (w) byId.set(b.id, w)
    }
    if (!session) session = byId.get('gemini-5h')
    if (!weekly) weekly = byId.get('gemini-weekly')
    const paid5h = byId.get('3p-5h')
    const paidWeekly = byId.get('3p-weekly')
    // Orca 1.4.328 (#94763): when both 3P windows are spent (100 %), pick the one that resets last.
    const fullerPaid =
      paidWeekly && paid5h
        ? paid5h.usedPercent >= 100 && paidWeekly.usedPercent >= 100
          ? typeof paid5h.resetsAt === 'number' && (typeof paidWeekly.resetsAt !== 'number' || paid5h.resetsAt > paidWeekly.resetsAt)
            ? paid5h
            : paidWeekly
          : paid5h.usedPercent > paidWeekly.usedPercent
            ? paid5h
            : paidWeekly
        : (paidWeekly ?? paid5h)
    if (fullerPaid && (!weekly || fullerPaid.usedPercent !== weekly.usedPercent || fullerPaid.resetsAt !== weekly.resetsAt)) {
      buckets.push({ ...fullerPaid, name: fullerPaid === paid5h ? 'Claude and GPT 5h' : 'Claude and GPT weekly' })
    }
  }
  const ordinaryAllowed = typeof r.ordinaryUsageAllowed === 'boolean' ? r.ordinaryUsageAllowed : undefined
  const limitType = typeof r.rateLimitReachedType === 'string' && r.rateLimitReachedType.trim() ? r.rateLimitReachedType.trim() : undefined
  const hasOkWindows = !!(session || weekly || monthly) || ordinaryAllowed === false
  const knownOk = r.status === 'ok' && hasOkWindows
  const usage: SeatUsage = {
    known: knownOk,
    source: knownOk ? (hydrated ? 'cached' : 'live') : 'unknown',
    ...(knownOk && hydrated ? { hydrated: true as const } : {})
  }
  if (knownOk) {
    if (session) usage.session = session
    if (weekly) usage.weekly = weekly
    if (monthly) usage.monthly = monthly
    if (ordinaryAllowed !== undefined) usage.ordinaryUsageAllowed = ordinaryAllowed
    if (limitType) usage.rateLimitReachedType = limitType
    Object.assign(usage, withBuckets(buckets))
  }
  if (updatedAt !== undefined) {
    usage.updatedAt = updatedAt
    if (knownOk && hydrated) usage.asOf = updatedAt
  }
  if (!knownOk) {
    // Why Orca has nothing: its own failure kind decides. The message is read only when Orca
    // gives no kind, since a message can name an expired token for a sign-in that is still good
    // ("Codex access token expired; usage updates the next time Codex runs").
    const kind = typeof r.usageMetadata?.failureKind === 'string' ? r.usageMetadata.failureKind : undefined
    const errText = typeof r.error === 'string' ? r.error : ''
    const signedOut = typeof r.usageMetadata?.signedOutAt === 'number' && Number.isFinite(r.usageMetadata.signedOutAt)
    const planRefusedAt =
      kind === 'no-subscription'
        ? typeof r.usageMetadata?.planRefusedAt === 'number' && Number.isFinite(r.usageMetadata.planRefusedAt)
          ? r.usageMetadata.planRefusedAt
          : updatedAt
        : undefined
    const looksAuth = !kind && /not signed in|authentication required|re-authenticate|token.*expired|invalid.*key|unauthenticated/i.test(errText)
    usage.reason =
      row?.isFetching || r.status === 'fetching'
        ? 'fetching'
        : kind === 'stale-token' || kind === 'delegated-refresh-required' || kind === 'refreshable-credentials-without-token'
          ? 'stale-token'
          : kind === 'rate-limited'
            ? 'rate-limited'
            : kind === 'no-subscription'
              ? 'no-subscription'
              : kind === 'missing-credentials' || kind === 'missing-scope' || signedOut || looksAuth
                ? 'sign-in'
                : kind === 'deferred-by-live-session'
                  ? 'not-reported'
                  : r.status === 'error'
                    ? 'error'
                    : 'not-reported'
    if (planRefusedAt !== undefined) usage.planRefusedAt = planRefusedAt
    if (typeof r.error === 'string' && r.error.trim()) usage.detail = r.error.replace(/\s+/g, ' ').trim().slice(0, 120)
    const retryAt = r.retryAtMs ?? r.usageMetadata?.retryAtMs
    if (typeof retryAt === 'number') usage.retryAt = retryAt
    // Orca 1.4.330 (#103086): transient Claude errors retain spent dated future windows to veto
    // switching onto a spent account across errors/restarts. Strictly scoped to Claude, attributed
    // (`readingAccount`), not login-refused, and not invalidated by re-authentication.
    if (
      resolvedProvider === 'claude' &&
      r.status === 'error' &&
      r.usageMetadata?.readingAccount !== undefined &&
      !staleByAuth &&
      !signedOut &&
      usage.reason !== 'sign-in' &&
      usage.reason !== 'no-subscription'
    ) {
      const spentSession = spentDatedWindow(session)
      const spentWeekly = spentDatedWindow(weekly)
      const spentMonthly = spentDatedWindow(monthly)
      if (spentSession || spentWeekly || spentMonthly) {
        usage.known = true
        usage.source = 'cached'
        usage.hydrated = true
        if (updatedAt !== undefined) usage.asOf = updatedAt
        if (spentSession) usage.session = spentSession
        if (spentWeekly) usage.weekly = spentWeekly
        if (spentMonthly) usage.monthly = spentMonthly
      }
    }
  }
  return usage
}

function inactiveUsage(list: unknown, accountId: string, lastAuthenticatedAt?: number, provider?: Provider): SeatUsage {
  if (!Array.isArray(list)) return { known: false, source: 'unknown', reason: 'not-reported' }
  const row = list.find((r: Json) => r && typeof r === 'object' && r.accountId === accountId)
  if (!row) return { known: false, source: 'unknown', reason: 'not-reported' }
  // Orca 1.4.317 (#74830): an inactive account can keep its pre-login unavailable/sign-out result
  // until the next usage check. Ignore stale failure/unavailable readings older than the latest login.
  const rl = row.rateLimits
  const failureRefusedAt =
    rl && typeof rl === 'object' && rl.usageMetadata?.failureKind === 'no-subscription' && typeof rl.usageMetadata?.planRefusedAt === 'number'
      ? rl.usageMetadata.planRefusedAt
      : typeof rl?.updatedAt === 'number'
        ? rl.updatedAt
        : undefined
  if (
    rl &&
    typeof rl === 'object' &&
    rl.status !== 'ok' &&
    typeof failureRefusedAt === 'number' &&
    typeof lastAuthenticatedAt === 'number' &&
    failureRefusedAt < lastAuthenticatedAt
  ) {
    return { known: false, source: 'unknown', reason: 'not-reported' }
  }
  return usageFrom(rl, row, undefined, lastAuthenticatedAt, provider)
}

function inactiveAntigravityUsage(rl: Json, account: Json): SeatUsage {
  const fromList = inactiveUsage(rl.antigravityAccounts, account.id, typeof account.lastAuthenticatedAt === 'number' ? account.lastAuthenticatedAt : undefined)
  if (fromList.known || (fromList.reason && fromList.reason !== 'not-reported')) return fromList
  if (account.usage && typeof account.usage === 'object') return usageFrom(account.usage, account)
  const reads = rl.inactiveAntigravityReads
  const status = Array.isArray(reads)
    ? reads.find((r: Json) => r && typeof r === 'object' && r.accountId === account.id)?.status
    : undefined
  if (status === 'reading') return { known: false, source: 'unknown', reason: 'fetching' }
  if (status === 'sign-in-hold') return { known: false, source: 'unknown', reason: 'sign-in', detail: 'Sign in again in Orca Settings → AI Provider Accounts' }
  if (status === 'failed') return { known: false, source: 'unknown', reason: 'error' }
  return { known: false, source: 'unknown', reason: 'not-reported' }
}

const lower = (s: unknown) => (typeof s === 'string' ? s.toLowerCase() : undefined)
/** A name to show, when it is one: text, not empty. */
const name = (s: unknown) => (typeof s === 'string' && s.trim() ? s : undefined)
/** A block of the answer, when it is one (`{}` otherwise, which lists no accounts). */
const asRecord = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {})
/** The accounts of a block that can be named and selected: rows with an id. Anything else (a
 *  broken row) is left out rather than become an account nobody can switch to. */
const rows = (v: unknown): Json[] => (Array.isArray(v) ? v.filter((a) => a && typeof a === 'object' && typeof a.id === 'string' && a.id !== '') : [])
const idOf = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)

export type AccountView = {
  seats: Seat[]
  /** Active seat key per provider. */
  active: Partial<Record<Provider, string>>
}

export function parseAccounts(result: Json): AccountView {
  // An answer that names no service at all (empty, or not what `orca account list` gives) is no
  // answer: it must not pass for "there are no accounts", which would forget every account's
  // history and leave waiting sessions with nowhere to go. The caller keeps what it last read.
  const answered = !!result && typeof result === 'object' && !Array.isArray(result) && (['claude', 'codex', 'antigravity'] as const).some((p) => result[p] && typeof result[p] === 'object')
  if (!answered) throw new Error('the answer lists no service')
  const seats: Seat[] = []
  const active: Partial<Record<Provider, string>> = {}
  const rl: Json = asRecord(result.rateLimits)

  // Claude and Codex: managed accounts plus the provider's own (system) login.
  for (const provider of ['claude', 'codex'] as const) {
    const block: Json = asRecord(result[provider])
    const accounts: Json[] = rows(block.accounts)
    const activeId: string | null = idOf(block.activeAccountId)
    const inactive = provider === 'claude' ? rl.inactiveClaudeAccounts : rl.inactiveCodexAccounts
    const systemEmail = lower(provider === 'claude' ? block.systemDefaultEmail : block.systemDefault?.email)
    // Orca 1.4.324 (#82955, #84175): Claude reports `systemDefaultEmail` even when no managed
    // accounts are saved (`accounts.length === 0`), while omitting `systemDefaultHome` until at
    // least one account is saved. Keep an explicit `systemDefaultHome: null` as absent.
    // Orca 1.4.329 (#95236, #57209): Codex omits `systemDefault` when its login lives in the OS
    // keyring (`cli_auth_credentials_store != 'file'`) or `auth.json` could not be read, while
    // still reporting live usage (`rateLimits.codex.status === 'ok'`) via app-server RPC. Keep
    // explicit `systemDefault: { hasAuth: false, authKind: 'none' }` as proven absent.
    const hasCodexSystemReading =
      provider === 'codex' &&
      block.systemDefault == null &&
      ((activeId === null && rl.codex?.status === 'ok') ||
        (Array.isArray(inactive) &&
          inactive.some((row: Json) => row?.accountId === 'codex-system-default' && row?.rateLimits?.status === 'ok')))
    const hasSystem =
      provider === 'claude'
        ? !!block.systemDefaultHome || (block.systemDefaultHome !== null && accounts.length === 0 && !!systemEmail)
        : !!block.systemDefault?.hasAuth || hasCodexSystemReading

    for (const a of accounts) {
      const isActive = activeId === a.id
      const mismatchEmail = typeof a.mismatchedLogin?.email === 'string' && a.mismatchedLogin.email.trim() ? a.mismatchedLogin.email.trim() : undefined
      const usage: SeatUsage =
        a.needsSignIn === true || !!a.mismatchedLogin
          ? {
              known: false,
              source: 'unknown',
              reason: 'sign-in',
              detail: mismatchEmail
                ? `Folder is signed in as ${mismatchEmail}; sign in again in Orca Settings → AI Provider Accounts`
                : 'Sign in again in Orca Settings → AI Provider Accounts'
            }
          : isActive
            ? (() => {
                const lastAuth = typeof a.lastAuthenticatedAt === 'number' ? a.lastAuthenticatedAt : undefined
                const parsedUsage = usageFrom(rl[provider], undefined, a.id, lastAuth, provider)
                if (
                  parsedUsage.reason === 'no-subscription' &&
                  typeof parsedUsage.planRefusedAt === 'number' &&
                  typeof lastAuth === 'number' &&
                  parsedUsage.planRefusedAt < lastAuth
                ) {
                  return { known: false, source: 'unknown', reason: 'not-reported' as const }
                }
                return parsedUsage
              })()
            : inactiveUsage(inactive, a.id, typeof a.lastAuthenticatedAt === 'number' ? a.lastAuthenticatedAt : undefined, provider)
      const seatEmail = lower(a.email)
      const seatOrg = typeof a.organizationUuid === 'string' && a.organizationUuid.trim() ? a.organizationUuid.trim() : undefined
      const seat: Seat = {
        key: `${provider}:${a.id}`,
        provider,
        accountId: a.id,
        label: name(a.displayName) ?? name(a.email) ?? name(a.workspaceLabel) ?? a.id,
        active: isActive,
        usage,
        ...(seatEmail ? { email: seatEmail } : {}),
        ...(seatOrg ? { organizationUuid: seatOrg } : {})
      }
      // Claude panes report their own usage per profile (live-usage.ts). Only the profile id is
      // taken from the account's home; the path stays out of seats, snapshots and storage.
      const liveKey = provider === 'claude' ? liveKeyOfHome(a.home) : undefined
      const liveKeys = provider === 'claude' ? [...new Set([...(liveKey ? [liveKey] : []), ...(a.runsOnSystemDefault === true ? ['system'] : [])])] : []
      if (liveKeys.length) seat.liveKeys = liveKeys
      if (provider === 'codex' && typeof a.home === 'string' && a.home.trim()) seat.codexHome = a.home.trim()
      seats.push(seat)
    }
    const systemOrg =
      provider === 'claude' && typeof block.systemDefaultOrganizationUuid === 'string' && block.systemDefaultOrganizationUuid.trim()
        ? block.systemDefaultOrganizationUuid.trim()
        : undefined
    const sameSystemAccount = (a: Json): boolean => {
      if (!systemEmail || lower(a.email) !== systemEmail) return false
      if (provider === 'claude') {
        const aOrg = typeof a.organizationUuid === 'string' && a.organizationUuid.trim() ? a.organizationUuid.trim() : undefined
        if (systemOrg && aOrg && aOrg !== systemOrg) return false
      }
      return true
    }
    const systemNeedsSignIn =
      provider === 'claude' && (block.systemDefaultNeedsSignIn === 'expired' || block.systemDefaultNeedsSignIn === 'missing')
    const signInUsage = (): SeatUsage => ({
      known: false,
      source: 'unknown',
      reason: 'sign-in',
      detail: 'Sign in again in Orca Settings → AI Provider Accounts'
    })
    // The system login is a seat of its own unless it is the same person (and org, for Claude) as a managed account.
    const twinAccount = systemEmail ? accounts.find(sameSystemAccount) : undefined
    const duplicate = !!twinAccount
    if (hasSystem && !duplicate) {
      seats.push({
        key: `${provider}:system`,
        provider,
        accountId: 'system',
        label: systemEmail ? `system (${systemEmail})` : 'system',
        active: activeId === null,
        usage: systemNeedsSignIn
          ? signInUsage()
          : activeId === null
            ? usageFrom(rl[provider], undefined, 'system', undefined, provider)
            : inactiveUsage(inactive, `${provider}-system-default`, undefined, provider),
        ...(systemEmail ? { email: systemEmail } : {}),
        ...(systemOrg ? { organizationUuid: systemOrg } : {}),
        ...(provider === 'claude' ? { liveKeys: ['system'] } : {})
      })
    }
    // A managed account that is the system login runs under both: its profile and Claude's own.
    if (provider === 'claude' && hasSystem && twinAccount) {
      const twin = seats.find((s) => s.key === `claude:${twinAccount.id}`)
      if (twin) twin.liveKeys = [...new Set([...(twin.liveKeys ?? []), 'system'])]
    }
    if (activeId) active[provider] = `${provider}:${activeId}`
    else if (hasSystem && !duplicate) active[provider] = `${provider}:system`
    else if (hasSystem && twinAccount) {
      // System is active and is a managed account's login: that seat is the active one.
      const seat = seats.find((s) => s.key === `${provider}:${twinAccount.id}`)
      if (seat) {
        seat.active = true
        if (seat.usage.reason !== 'sign-in') {
          const lastAuth = typeof twinAccount.lastAuthenticatedAt === 'number' ? twinAccount.lastAuthenticatedAt : undefined
          seat.usage = systemNeedsSignIn ? signInUsage() : usageFrom(rl[provider], undefined, [twinAccount.id, 'system'], lastAuth, provider)
        }
        active[provider] = seat.key
      }
    }
  }

  // Antigravity: managed accounts, plus the host's own login when no managed account is selected.
  // Orca reports that login as `currentAccount` (often without an email) and polls its usage.
  {
    const block: Json = asRecord(result.antigravity)
    const accounts: Json[] = rows(block.accounts)
    const activeId: string | null = idOf(block.selectedAccountId) ?? idOf(block.activeAccountId)
    for (const a of accounts) {
      const isActive = activeId === a.id
      seats.push({
        key: `antigravity:${a.id}`,
        provider: 'antigravity',
        accountId: a.id,
        label: name(a.displayName) ?? name(a.email) ?? name(a.label) ?? a.id,
        active: isActive,
        // Orca publishes saved Antigravity readings in `rateLimits.antigravityAccounts` (and read
        // states in `inactiveAntigravityReads`; older fixtures may carry `a.usage`). For the active
        // account, guard against stale outgoing-account readings via `expectedAccountId`.
        usage:
          a.needsSignIn === true
            ? { known: false, source: 'unknown', reason: 'sign-in', detail: 'Sign in again in Orca Settings → AI Provider Accounts' }
            : isActive
              ? usageFrom(rl.antigravity, undefined, a.id)
              : inactiveAntigravityUsage(rl, a)
      })
      if (isActive) active.antigravity = `antigravity:${a.id}`
    }
    const current: Json | undefined = block.currentAccount && typeof block.currentAccount === 'object' ? block.currentAccount : undefined
    const hostLogin = !!current?.authMethod || rl.antigravity?.status === 'ok'
    const currentEmail = lower(current?.email)
    const duplicate = currentEmail && accounts.some((a) => lower(a.email) === currentEmail)
    if (activeId === null && hostLogin && !duplicate) {
      seats.push({
        key: 'antigravity:system',
        provider: 'antigravity',
        accountId: 'system',
        label: currentEmail ? `system (${currentEmail})` : 'system',
        active: true,
        usage: usageFrom(rl.antigravity, undefined, 'system')
      })
      active.antigravity = 'antigravity:system'
    } else if (activeId === null && hostLogin && duplicate && currentEmail) {
      const idx = accounts.findIndex((a) => lower(a.email) === currentEmail)
      const match = idx >= 0 ? seats.find((s) => s.key === `antigravity:${accounts[idx]!.id}`) : undefined
      if (match) {
        match.active = true
        if (match.usage.reason !== 'sign-in') match.usage = usageFrom(rl.antigravity, undefined, [accounts[idx]!.id, 'system'])
        active.antigravity = match.key
      }
    }
  }

  return { seats, active }
}
