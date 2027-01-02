// Live fallback quota probes for `oahd` (strictly timeout-bounded, zero npm dependencies):
// 1. Codex: ChatGPT's usage endpoint (`/backend-api/wham/usage`) per saved profile, with the
//    sign-in in its `auth.json`. Never renewed, and no `codex app-server`, so a check cannot race
//    a running Codex session over the same refresh token.
// 2. Claude: the OAuth profile and usage endpoints per saved profile. When the saved sign-in has
//    expired, `claude -p "/usage" --output-format json` for that profile ($0 cost, 0 turns), so
//    Claude Code renews it itself.
// 3. Antigravity: Google's identity check, then the Cloud Code quota endpoint (macOS only).
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { parseReset } from '../core/adapters.ts'
import { withBuckets } from '../core/models.ts'
import { defaultOrcaUserData } from '../core/statusline-files.ts'
import type { ModelWindow, Seat, SeatUsage, UsageWindow } from '../core/types.ts'

type Json = Record<string, any>

function toMs(ts: unknown): number | null {
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    // Unix seconds vs milliseconds
    return ts < 1e12 ? Math.round(ts * 1000) : Math.round(ts)
  }
  if (typeof ts === 'string' && ts.trim()) {
    const parsed = Date.parse(ts)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function parseWindow(obj: unknown): UsageWindow | undefined {
  if (!obj || typeof obj !== 'object') return undefined
  const o = obj as Json
  const pct =
    typeof o.usedPercent === 'number'
      ? o.usedPercent
      : typeof o.used_percent === 'number'
        ? o.used_percent
        : typeof o.percent === 'number'
          ? o.percent
          : undefined
  if (pct === undefined || !Number.isFinite(pct)) return undefined
  return {
    usedPercent: Math.max(0, Math.min(100, pct)),
    resetsAt: toMs(o.resetsAt ?? o.resets_at ?? o.resetAt ?? o.reset_at)
  }
}

const PROFILE_QUOTA_MAX_AGE = 10 * 60_000
const PROFILE_QUOTA_RETRY = 60_000
const CLAUDE_QUOTA_INTERVAL = 15 * 60_000

function readKeychainSecret(service: string, account?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = ['find-generic-password', '-s', service, ...(account ? ['-a', account] : []), '-w']
    execFile('/usr/bin/security', args, { timeout: 3000, maxBuffer: 64 * 1024 },
      (error, stdout) => error ? reject(error) : resolve(stdout.trim()))
  })
}

export function parseClaudeOAuthQuota(payload: Json, now: number): SeatUsage {
  const window = (value: Json | null | undefined) =>
    parseWindow({ percent: value?.utilization ?? value?.used_percentage ?? value?.percent, resets_at: value?.resets_at })
  const session = window(payload?.five_hour)
  const weekly = window(payload?.seven_day)
  // Every model's own weekly bucket (`seven_day_opus`, `fable_weekly`, `limits` weekly_scoped, …)
  // is kept; `model` is the fullest.
  const buckets: ModelWindow[] = []
  const addBucket = (name: string, usage: UsageWindow | undefined) => {
    if (usage && !buckets.some((b) => b.name === name)) buckets.push({ ...usage, name })
  }
  for (const limit of Array.isArray(payload?.limits) ? payload.limits : []) {
    if (limit?.kind !== 'weekly_scoped') continue
    const modelName = typeof limit?.scope?.model?.display_name === 'string' ? limit.scope.model.display_name.trim().toLowerCase() : ''
    if (!modelName) continue
    addBucket(modelName, parseWindow({ percent: limit.percent, resets_at: limit.resets_at }))
  }
  addBucket('fable', window(payload?.fable_weekly))
  addBucket('fable', window(payload?.fable_seven_day))
  for (const [key, raw] of Object.entries(payload ?? {})) {
    const match = key.match(/^seven_day_([a-z0-9_-]+)$/i)
    if (!match) continue
    const name = match[1]!.toLowerCase()
    if (name === 'oauth_apps') continue
    addBucket(name, window(raw as Json | null | undefined))
  }
  return {
    known: !!(session || weekly || buckets.length),
    updatedAt: now,
    ...(session ? { session } : {}),
    ...(weekly ? { weekly } : {}),
    ...withBuckets(buckets)
  }
}

async function claudeProfileCredential(home: string): Promise<{ token: string; expiresAt?: number } | undefined> {
  try {
    const raw = process.platform === 'darwin'
      ? await readKeychainSecret(`Claude Code-credentials-${createHash('sha256').update(home).digest('hex').slice(0, 8)}`)
      : readFileSync(join(home, '.credentials.json'), 'utf8')
    const credentials = JSON.parse(raw).claudeAiOauth
    const token = credentials?.accessToken
    if (typeof token !== 'string' || !token) return undefined
    const expiresAt = toMs(credentials.expiresAt)
    return expiresAt === null ? { token } : { token, expiresAt }
  } catch {
    return undefined
  }
}

function retryAfter(response: Response, now: number): number {
  const value = response.headers.get('retry-after')
  const retryAt = value && Number.isFinite(Number(value)) ? now + Number(value) * 1000 : Date.parse(value ?? '')
  return Number.isFinite(retryAt) ? retryAt : 0
}

/** Classifies a non-OK Claude OAuth profile/usage HTTP response (Orca 1.4.328 #94617). */
export async function classifyClaudeOAuthHttpError(response: Response, now: number): Promise<SeatUsage> {
  if (response.status === 429) {
    return { known: false, reason: 'rate-limited', retryAt: retryAfter(response, now) }
  }
  if (response.status === 403) {
    const body = (await response.json().catch(() => null)) as Json | null
    if (body?.error?.details?.error_code === 'oauth_not_allowed_for_organization') {
      return { known: false, reason: 'no-subscription', planRefusedAt: now, detail: 'OAuth subscription refused.' }
    }
  }
  return { known: false, reason: response.status === 401 || response.status === 403 ? 'stale-token' : 'error' }
}

/** Asks one saved Claude account for its usage with its saved sign-in, after checking the sign-in
 *  is that account's (email and organization). An expired sign-in is not renewed here: `renew`
 *  runs Claude Code's own `/usage` for the account, which renews it the way Claude Code always
 *  does, and the check goes on with the renewed sign-in (or that `/usage` reading). */
async function probeClaudeProfile(home: string, email: string, org: string, now: () => number, renew?: () => Promise<SeatUsage>): Promise<SeatUsage> {
  let credential = await claudeProfileCredential(home)
  if (!credential) return { known: false, reason: 'sign-in' }
  const expired = (c: { expiresAt?: number }) => c.expiresAt !== undefined && c.expiresAt <= now()
  if (expired(credential)) {
    if (!renew) return { known: false, reason: 'stale-token' }
    const reading = await renew()
    const again = await claudeProfileCredential(home)
    if (!again || expired(again)) {
      return reading.known ? { ...reading, source: 'live', origin: 'claude-profile' } : { known: false, reason: 'stale-token' }
    }
    credential = again
  }
  try {
    const signal = AbortSignal.timeout(6000)
    for (const endpoint of ['profile', 'usage']) {
      const response = await fetch(`https://api.anthropic.com/api/oauth/${endpoint}`, {
        headers: { Authorization: `Bearer ${credential.token}`, 'anthropic-beta': 'oauth-2025-04-20' },
        redirect: 'error',
        signal
      })
      if (!response.ok) return classifyClaudeOAuthHttpError(response, now())
      const result = await response.json() as Json
      if (endpoint === 'usage') return parseClaudeOAuthQuota(result, now())
      if (result.account?.email?.toLowerCase() !== email.toLowerCase() || result.organization?.uuid !== org) {
        return { known: false, reason: 'sign-in' }
      }
    }
  } catch {
    return { known: false, reason: 'error' }
  }
  return { known: false, reason: 'not-reported' }
}

export function parseAntigravityQuota(payload: Json, now: number): SeatUsage {
  const buckets = new Map<string, UsageWindow>()
  const isWeeklyBucket = (b: Json) =>
    b?.window === 'weekly' || (typeof b?.bucketId === 'string' && b.bucketId.endsWith('-weekly'))
  const isFiveHourBucket = (b: Json) =>
    b?.window === '5h' || (typeof b?.bucketId === 'string' && b.bucketId.endsWith('-5h'))
  for (const group of Array.isArray(payload?.groups) ? payload.groups : []) {
    const rawBuckets = Array.isArray(group?.buckets) ? group.buckets : []
    const enabledEntries: { raw: Json; id: string; win: UsageWindow }[] = []
    for (const bucket of rawBuckets) {
      if (!bucket || typeof bucket !== 'object' || bucket.disabled === true || typeof bucket.bucketId !== 'string') continue
      const remaining = bucket.remainingFraction
      if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue
      // Orca 1.4.330 (#103323): never promote sub-100 remainingFraction > 0 to 100 %.
      const usedPercent = remaining <= 0 ? 100 : Math.min(99.99, Math.round((1 - remaining) * 10_000) / 100)
      const win: UsageWindow = { usedPercent, resetsAt: toMs(bucket.resetTime) }
      enabledEntries.push({ raw: bucket, id: bucket.bucketId, win })
      buckets.set(bucket.bucketId, win)
    }
    // Orca 1.4.330 (#102246): agy marks a group's 5h bucket disabled while its weekly cap is
    // spent; preserve it as 100 % until the weekly reset, and drop disabled buckets otherwise so
    // an unmetered bucket never invents 0 % headroom.
    let exhaustedWeekly: UsageWindow | null = null
    for (const { raw, win } of enabledEntries) {
      if (!isWeeklyBucket(raw) || win.usedPercent < 100) continue
      if (!exhaustedWeekly || (win.resetsAt !== null && (exhaustedWeekly.resetsAt === null || win.resetsAt > exhaustedWeekly.resetsAt))) {
        exhaustedWeekly = win
      }
    }
    let hasEnabled5h = enabledEntries.some(({ raw }) => isFiveHourBucket(raw))
    if (exhaustedWeekly && !hasEnabled5h) {
      for (const bucket of rawBuckets) {
        if (!bucket || typeof bucket !== 'object' || bucket.disabled !== true || typeof bucket.bucketId !== 'string') continue
        if (!isFiveHourBucket(bucket)) continue
        const rem = bucket.remainingFraction
        if (rem !== undefined && rem !== null && (typeof rem !== 'number' || !Number.isFinite(rem))) continue
        buckets.set(bucket.bucketId, { usedPercent: 100, resetsAt: exhaustedWeekly.resetsAt })
        hasEnabled5h = true
        break
      }
    }
  }
  const gemini5h = buckets.get('gemini-5h')
  const paid5h = buckets.get('3p-5h')
  // The account's own window is Gemini's: a full Claude/GPT bucket alone must not make the whole
  // account look exhausted. That bucket is reported as the `model` window (below).
  const session = gemini5h ?? paid5h
  const weekly = buckets.get('gemini-weekly') ?? buckets.get('3p-weekly')
  const paidWeekly = buckets.get('3p-weekly')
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
  const model = fullerPaid && weekly !== fullerPaid ? { ...fullerPaid, name: fullerPaid === paid5h ? 'Claude and GPT 5h' : 'Claude and GPT weekly' } : undefined
  return {
    known: !!(session || weekly),
    source: 'live',
    origin: 'antigravity-profile',
    updatedAt: now,
    ...(session ? { session } : {}),
    ...(weekly ? { weekly } : {}),
    ...(model ? { model } : {})
  }
}

type QuotaBackoff = { get(seatKey: string): number; record(seatKey: string, retryAt: number): void }

/** Orca 1.4.310 / agy 1.5.30+ stores unified Google logins under `gemini:antigravity-unified`
 *  when `~/.gemini/antigravity-unified-session` exists and `AGY_UNIFIED_LOGIN` is not turned off. */
export function antigravityKeychainAccount(
  env: Record<string, string | undefined> = process.env,
  userHome: string = homedir()
): 'antigravity-unified' | 'antigravity' {
  const raw = (env.AGY_UNIFIED_LOGIN ?? '').trim().toLowerCase()
  const unifiedAllowed = raw === '' || raw === '1' || raw === 'true' || raw === 'on'
  return unifiedAllowed && existsSync(join(userHome, '.gemini', 'antigravity-unified-session'))
    ? 'antigravity-unified'
    : 'antigravity'
}

/** The native agy sign-in can differ from Orca's selected profile. Bind using Google's subject. */
function antigravityNativeQuota(now: () => number, backoff: QuotaBackoff) {
  const nextCheck = new Map<string, number>()
  const issues = new Map<string, NonNullable<Seat['directQuotaIssue']>>()
  let last: { subject: string; usage: SeatUsage } | undefined
  return async (accountBlock: Json | undefined, seats: Seat[]): Promise<void> => {
    const rows = accountBlock?.accounts
    const linked = seats.filter((seat) => seat.provider === 'antigravity')
    if (process.platform !== 'darwin' || !Array.isArray(rows)) {
      for (const seat of linked) seat.directQuotaIssue = { reason: 'no-usage-api', retryAt: 0 }
      return
    }
    const profiles = rows.filter((profile) => linked.some((seat) => seat.accountId === profile?.id))
    const nativeSubject = accountBlock?.currentAccount?.subject
    const matches = profiles.filter((profile) => typeof nativeSubject === 'string' && profile?.subject === nativeSubject)
    for (const seat of linked) {
      if (matches.length !== 1 || matches[0].id !== seat.accountId) {
        seat.directQuotaIssue = { reason: 'native-sign-in-required', retryAt: 0 }
      }
    }
    if (matches.length !== 1) return
    const seat = linked.find((row) => row.accountId === matches[0].id)
    if (!seat) return
    const blockedUntil = backoff.get(seat.key)
    const issue = issues.get(seat.key)
    if (issue) seat.directQuotaIssue = issue
    if (blockedUntil > now()) seat.directQuotaIssue = { reason: 'rate-limited', retryAt: blockedUntil }
    const recordIssue = (reason: NonNullable<Seat['directQuotaIssue']>['reason'], retryAt = nextCheck.get(seat.key) ?? 0) => {
      const issue = { reason, retryAt }
      issues.set(seat.key, issue)
      seat.directQuotaIssue = issue
    }
    const recordFailure = (response: Response) => {
      if (response.status === 429) {
        const at = now()
        const retryAt = Math.max(at + PROFILE_QUOTA_MAX_AGE, retryAfter(response, at))
        backoff.record(seat.key, retryAt)
        recordIssue('rate-limited', retryAt)
      } else {
        recordIssue(response.status === 401 || response.status === 403 ? 'stale-token' : 'error')
      }
    }
    if (now() >= Math.max(blockedUntil, nextCheck.get(seat.key) ?? 0)) {
      // Orca 1.4.328 (#87226): stamp `updatedAt` with when the usage check started so a probe
      // begun before a quota refusal cannot clear the cooldown afterward.
      const startedAt = now()
      nextCheck.set(seat.key, startedAt + PROFILE_QUOTA_MAX_AGE)
      try {
        const secret = await readKeychainSecret('gemini', antigravityKeychainAccount())
        const prefix = 'go-keyring-base64:'
        const raw = secret.startsWith(prefix) ? Buffer.from(secret.slice(prefix.length), 'base64').toString('utf8') : secret
        const token = JSON.parse(raw).token
        const accessToken = token?.access_token
        if (typeof accessToken !== 'string' || !accessToken) {
          recordIssue('sign-in')
          return
        }
        const expiresAt = toMs(token?.expiry)
        if (expiresAt !== null && expiresAt <= now()) {
          recordIssue('stale-token')
          return
        }
        const signal = AbortSignal.timeout(6000)
        const headers = { Authorization: `Bearer ${accessToken}` }
        const identity = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', { headers, signal, redirect: 'error' })
        if (!identity.ok) {
          recordFailure(identity)
          return
        }
        const { sub } = await identity.json() as Json
        if (sub !== nativeSubject) {
          recordIssue('native-sign-in-required')
          return
        }
        const version = accountBlock?.chatAgyVersion
        const response = await fetch('https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary', {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json', ...(typeof version === 'string' && /^[\d.]+$/.test(version)
            ? { 'User-Agent': `antigravity/cli/${version}` } : {}) },
          body: '{}',
          signal,
          redirect: 'error'
        })
        if (!response.ok) {
          recordFailure(response)
          return
        }
        const usage = parseAntigravityQuota(await response.json() as Json, startedAt)
        if (usage.known) {
          last = { subject: sub, usage }
          issues.delete(seat.key)
          delete seat.directQuotaIssue
        } else {
          recordIssue('not-reported')
        }
      } catch {
        recordIssue('error')
        return
      }
    }
    if (last?.subject === nativeSubject && last && now() - (last.usage.updatedAt ?? 0) < PROFILE_QUOTA_MAX_AGE) {
      seat.usage = last.usage
    }
  }
}

/** Shortest Codex billing month (28 days minus 1 h DST, Orca 1.4.320 #76714). */
const MIN_CODEX_MONTHLY_SECONDS = (28 * 24 - 1) * 3600

/** Parses ChatGPT's `GET /backend-api/wham/usage` (what Codex itself shows) into a `SeatUsage`:
 *  `rate_limit.primary_window` and `secondary_window`, each with `used_percent`, `reset_at`
 *  (epoch seconds) or `reset_after_seconds`, and `limit_window_seconds`; a window of ~28+ days
 *  is monthly, ~7 days is weekly (allowing short weeks), and a shorter one is the session. */
export function parseCodexUsage(payload: Json, now: number): SeatUsage {
  const usage: SeatUsage = { known: false, source: 'live', origin: 'codex-profile', updatedAt: now, asOf: now }
  const rateLimit = payload?.rate_limit
  for (const raw of [rateLimit?.primary_window, rateLimit?.secondary_window]) {
    const used = raw?.used_percent
    if (typeof used !== 'number' || !Number.isFinite(used)) continue
    const resetsAt = typeof raw.reset_at === 'number' && raw.reset_at > 0
      ? raw.reset_at * 1000
      : typeof raw.reset_after_seconds === 'number' && raw.reset_after_seconds >= 0 ? now + raw.reset_after_seconds * 1000 : null
    const window = { usedPercent: Math.min(100, Math.max(0, used)), resetsAt }
    const seconds = typeof raw.limit_window_seconds === 'number' ? raw.limit_window_seconds : 0
    if (seconds >= MIN_CODEX_MONTHLY_SECONDS) usage.monthly = window
    else if (seconds >= 6.5 * 86_400) usage.weekly = window
    else usage.session = window
  }
  if (rateLimit?.allowed === false || rateLimit?.limit_reached === true) usage.ordinaryUsageAllowed = false
  usage.known = !!(usage.session || usage.weekly || usage.monthly) || usage.ordinaryUsageAllowed === false
  if (!usage.known) usage.reason = 'not-reported'
  return usage
}

/** When a JWT expires (its `exp`, in ms), when it says. */
function jwtExpiry(token: string): number | undefined {
  try {
    const exp = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'))?.exp
    return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : undefined
  } catch {
    return undefined
  }
}

/** Asks ChatGPT for one saved Codex profile's usage with the sign-in saved in its home
 *  (`auth.json`), and never renews it: an expired access token is said as such and left for
 *  Codex to renew when it next runs, so this check can never race a running Codex session over
 *  the same rotating refresh token. `accountId` is the account the sign-in belongs to. */
async function probeCodexProfile(home: string, now: () => number): Promise<{ accountId?: string; usage: SeatUsage }> {
  let token: string | undefined
  let accountId: string | undefined
  try {
    const tokens = JSON.parse(readFileSync(join(home, 'auth.json'), 'utf8'))?.tokens
    token = typeof tokens?.access_token === 'string' && tokens.access_token ? tokens.access_token : undefined
    accountId = typeof tokens?.account_id === 'string' && tokens.account_id ? tokens.account_id : undefined
  } catch {
    // No saved sign-in to read.
  }
  if (!token) return { usage: { known: false, reason: 'sign-in' } }
  const expiresAt = jwtExpiry(token)
  if (expiresAt !== undefined && expiresAt <= now()) return { ...(accountId ? { accountId } : {}), usage: { known: false, reason: 'stale-token' } }
  try {
    const response = await fetch('https://chatgpt.com/backend-api/wham/usage', {
      headers: { Authorization: `Bearer ${token}`, ...(accountId ? { 'ChatGPT-Account-Id': accountId } : {}), Accept: 'application/json', 'User-Agent': 'codex-cli' },
      signal: AbortSignal.timeout(6000),
      redirect: 'error'
    })
    if (response.status === 429) return { ...(accountId ? { accountId } : {}), usage: { known: false, reason: 'rate-limited', retryAt: retryAfter(response, now()) } }
    if (!response.ok) return { ...(accountId ? { accountId } : {}), usage: { known: false, reason: response.status === 401 || response.status === 403 ? 'stale-token' : 'error' } }
    return { ...(accountId ? { accountId } : {}), usage: parseCodexUsage(await response.json() as Json, now()) }
  } catch {
    return { ...(accountId ? { accountId } : {}), usage: { known: false, reason: 'error' } }
  }
}

/** Services whose saved Orca profiles can be asked for usage with the profile's own sign-in. */
const PROFILE_PROVIDERS = new Set<Seat['provider']>(['claude', 'codex'])

type ProfileTarget = { profile: Json; expectedId: string; home: string; claude: boolean }

const SERVICE_NAME: Record<Seat['provider'], string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' }

/** What a direct check of one saved profile needs (its Orca profile, the account id it must answer
 *  for, and its home on disk), or why this profile cannot be checked directly, in a few words. */
function profileTarget(accounts: Json, seat: Seat): ProfileTarget | { why: string } {
  if (seat.server) return { why: 'runs on a remote Orca server' }
  const claude = seat.provider === 'claude'
  if (!PROFILE_PROVIDERS.has(seat.provider)) return { why: `${SERVICE_NAME[seat.provider]} offers no direct check` }
  if (seat.accountId === 'system') return { why: "the agent's own login" }
  const profiles = accounts?.[seat.provider]?.accounts
  const profile = Array.isArray(profiles) ? profiles.find((row: Json | null) => row?.id === seat.accountId) : undefined
  if (!profile) return { why: 'not saved in Orca' }
  if (profile.needsSignIn === true || !!profile.mismatchedLogin) return { why: 'needs sign-in in Orca' }
  if (claude && profile.runsOnSystemDefault === true) return { why: 'uses System default login' }
  if ((claude ? profile.managedAuthRuntime : profile.managedHomeRuntime) !== 'host') return { why: 'its sign-in is not kept on this computer' }
  if (claude && (typeof profile.email !== 'string' || !profile.email)) return { why: 'Orca has no email for it' }
  const expectedId = claude ? profile.organizationUuid : profile.workspaceAccountId || profile.providerAccountId
  if (typeof expectedId !== 'string' || !expectedId.trim()) return { why: 'Orca has no account ID for it' }
  const userData = defaultOrcaUserData(homedir())
  const home = typeof profile.home === 'string' && isAbsolute(profile.home)
    ? profile.home
    : !claude && userData && /^[a-z0-9_-]+$/i.test(seat.accountId)
      ? join(userData, 'codex-accounts', seat.accountId, 'home')
      : undefined
  if (!home || !existsSync(home)) return { why: 'no saved sign-in on this computer' }
  return { profile, expectedId, home, claude }
}

/** Why a direct check cannot work for this saved account right now, or undefined when it can: the
 *  same conditions the check itself uses, so an account turned on automatically never only shows
 *  "not available". Antigravity only for the account signed in to Antigravity on this Mac (its
 *  check reads the native sign-in). */
export function directQuotaUnavailable(accounts: Json, seat: Seat): string | undefined {
  if (seat.server) return 'runs on a remote Orca server'
  if (seat.accountId === 'system') return "the agent's own login"
  if (seat.provider === 'antigravity') {
    if (process.platform !== 'darwin') return 'only on macOS'
    const block = accounts?.antigravity
    const subject = block?.currentAccount?.subject
    const matches = Array.isArray(block?.accounts) && typeof subject === 'string' ? block.accounts.filter((row: Json | null) => row?.subject === subject) : []
    return matches.length === 1 && matches[0].id === seat.accountId ? undefined : 'not the account signed in to Antigravity'
  }
  const target = profileTarget(accounts, seat)
  return 'why' in target ? target.why : undefined
}

/** Check native profiles without changing Orca's active selection. */
export function managedProfileQuota(now: () => number, persisted: {
  load(): Record<string, number>
  save(retries: Record<string, number>): void
} = { load: () => ({}), save: () => {} }) {
  const readings = new Map<string, { retryAt: number; checkedAt: number; usage?: SeatUsage; issue?: Seat['directQuotaIssue'] }>()
  const retries = new Map(Object.entries(persisted.load()).filter(([, retryAt]) => Number.isFinite(retryAt) && retryAt > now()))
  const backoff: QuotaBackoff = {
    get: (key) => retries.get(key) ?? 0,
    record: (key, retryAt) => {
      for (const [id, until] of retries) if (until <= now()) retries.delete(id)
      retries.set(key, Math.max(retryAt, retries.get(key) ?? 0))
      try { persisted.save(Object.fromEntries(retries)) } catch { /* Keep the in-memory backoff. */ }
    }
  }
  const nativeAntigravity = antigravityNativeQuota(now, backoff)
  // Claude Code's own `/usage` for an account whose saved sign-in expired: at most once per
  // check interval per account, since it starts Claude Code.
  const renewedAt = new Map<string, number>()
  const inFlight = new Map<string, Promise<void>>()
  const renewClaude = (home: string) => async (): Promise<SeatUsage> => {
    if (now() - (renewedAt.get(home) ?? 0) < CLAUDE_QUOTA_INTERVAL) return { known: false, reason: 'stale-token' }
    renewedAt.set(home, now())
    return probeClaudeUsage({ configDir: home, timeoutMs: 30_000, now })
  }
  return async (accounts: Json, seats: Seat[], force: boolean): Promise<void> => {
    const attemptedAt = now()
    const pending: (() => Promise<void>)[] = []
    const managedIds = new Set<string>()
    for (const seat of seats) {
      if (seat.server || !PROFILE_PROVIDERS.has(seat.provider) || seat.accountId === 'system') continue
      seat.directQuotaIssue = { reason: 'no-usage-api', retryAt: 0 }
      const target = profileTarget(accounts, seat)
      if ('why' in target) continue
      const { profile, expectedId, home, claude } = target
      delete seat.directQuotaIssue
      const key = JSON.stringify([seat.key, expectedId, home, claude ? profile.email : null])
      managedIds.add(key)
      const prev = readings.get(key)
      const usage = prev?.usage
      if (prev?.issue) seat.directQuotaIssue = prev.issue
      const directAt = usage?.updatedAt ?? 0
      const interval = claude ? CLAUDE_QUOTA_INTERVAL : PROFILE_QUOTA_MAX_AGE
      const recentDirect = !!usage && attemptedAt - directAt < interval
      // An earlier direct reading stands in only when Orca has nothing newer (or only a hydrated reading).
      if (usage && recentDirect && (!seat.usage.known || seat.usage.hydrated || (usage.updatedAt ?? 0) >= (seat.usage.updatedAt ?? 0))) seat.usage = usage
      const blockedUntil = backoff.get(seat.key)
      if (blockedUntil > attemptedAt) {
        seat.directQuotaIssue = { reason: 'rate-limited', retryAt: blockedUntil }
        continue
      }
      const authFailure = prev?.issue?.reason === 'sign-in' || prev?.issue?.reason === 'stale-token' || prev?.issue?.reason === 'no-subscription'
      const authenticatedAt = toMs(profile.lastAuthenticatedAt)
      const canRetrySignIn = !!prev && authFailure && (
        (authenticatedAt !== null && authenticatedAt > prev.checkedAt) ||
        (force && attemptedAt - prev.checkedAt >= PROFILE_QUOTA_RETRY)
      )
      // A manual refresh asks again at once, except Claude: its usage endpoint locks an account out
      // for an hour when asked more often than every 15 minutes, so it keeps its pace.
      const forced = force && !claude
      if (!force && recentDirect && !canRetrySignIn) continue
      if (prev && attemptedAt < prev.retryAt && !canRetrySignIn && !forced) continue
      const existing = inFlight.get(key)
      if (existing) {
        pending.push(async () => {
          await existing
          const updated = readings.get(key)
          if (updated?.issue) seat.directQuotaIssue = updated.issue
          else if (updated?.usage) {
            delete seat.directQuotaIssue
            seat.usage = updated.usage
          }
        })
        continue
      }
      pending.push(async () => {
        const run = (async () => {
          const result = claude
            ? { accountId: expectedId, usage: await probeClaudeProfile(home, profile.email, expectedId, now, renewClaude(home)) }
            : await probeCodexProfile(home, now)
          // What went wrong, if anything, decided first: a sign-in for another account is a sign-in
          // problem (it does not go away in a minute), whatever the numbers said.
          const mismatch = result.accountId !== undefined && result.accountId !== expectedId
          const reason = mismatch ? (result.usage.known ? 'sign-in' : (result.usage.reason ?? 'sign-in')) : result.usage.known ? undefined : (result.usage.reason ?? 'not-reported')
          const delay = claude || reason === 'rate-limited' || reason === 'sign-in' || reason === 'stale-token' || reason === 'no-subscription'
            ? interval
            : PROFILE_QUOTA_RETRY
          const checkedAt = now()
          const retryAt = Math.max(checkedAt + delay, result.usage.retryAt ?? 0)
          if (reason === 'rate-limited') backoff.record(seat.key, retryAt)
          if (reason) {
            const issue = { reason, retryAt }
            readings.set(key, { retryAt, checkedAt, usage, issue })
            seat.directQuotaIssue = issue
            return
          }
          const origin = claude ? 'claude-profile' : 'codex-profile'
          const verified: SeatUsage = { ...result.usage, source: 'live', origin }
          readings.set(key, { retryAt, checkedAt, usage: verified })
          delete seat.directQuotaIssue
          seat.usage = verified
        })()
        inFlight.set(key, run)
        try {
          await run
        } finally {
          if (inFlight.get(key) === run) inFlight.delete(key)
        }
      })
    }
    for (const [key, reading] of readings) {
      if (!managedIds.has(key) && reading.retryAt <= attemptedAt) readings.delete(key)
    }
    if (seats.some((seat) => seat.provider === 'antigravity')) pending.push(() => nativeAntigravity(accounts.antigravity, seats))
    for (let start = 0; start < pending.length; start += 3) {
      await Promise.all(pending.slice(start, start + 3).map((probe) => probe()))
    }
  }
}

/** Parses `claude -p "/usage" --output-format json` stdout into a `SeatUsage`. */
export function parseClaudeUsageJson(stdout: string, now = Date.now()): SeatUsage {
  try {
    const parsed = JSON.parse(stdout) as Json
    const text = typeof parsed?.result === 'string' ? parsed.result : typeof parsed === 'string' ? parsed : stdout
    // Parse structured JSON fields if present, otherwise extract percentages from `/usage` output.
    const session = parseWindow(parsed?.session ?? parsed?.five_hour)
    const weekly = parseWindow(parsed?.weekly ?? parsed?.seven_day)
    if (session || weekly) {
      return { known: true, source: 'live', asOf: now, updatedAt: now, ...(session ? { session } : {}), ...(weekly ? { weekly } : {}) }
    }
    const NEXT_BUCKET = /(?:5[- ]?hour|7[- ]?day|weekly|session|\b(?:fable|opus|sonnet)\b|all models(?=\s*[:\d]))/i
    const parseResetNear = (fullText: string, start: number, matchLen: number): number | null => {
      const afterStart = start + matchLen
      const lineEnd = fullText.indexOf('\n', afterStart)
      const tailOfLine = fullText.slice(afterStart, lineEnd >= 0 ? lineEnd : undefined)
      const nextBucket = tailOfLine.search(NEXT_BUCKET)
      const boundedEnd = nextBucket >= 0 ? afterStart + nextBucket : lineEnd >= 0 ? lineEnd : fullText.length
      const sameLine = fullText.slice(start, boundedEnd)
      const direct = parseReset(sameLine, now)
      if (direct !== undefined) return direct
      if (nextBucket >= 0 || lineEnd < 0) return null
      const nextLineEnd = fullText.indexOf('\n', lineEnd + 1)
      const nextLine = fullText.slice(lineEnd + 1, nextLineEnd >= 0 ? nextLineEnd : undefined)
      // Only inspect the wrapped continuation line if it does not begin a different usage bucket.
      if (NEXT_BUCKET.test(nextLine)) return null
      return parseReset(nextLine, now) ?? null
    }
    const toUsedWindow = (
      rawPct: string | undefined,
      qualifier: string | undefined,
      fullText: string,
      start: number,
      matchLen: number
    ): UsageWindow | undefined => {
      const raw = Number(rawPct)
      if (!Number.isFinite(raw)) return undefined
      const pct = Math.max(0, Math.min(100, raw))
      const isLeft = typeof qualifier === 'string' && /^(?:left|remaining)$/i.test(qualifier)
      const usedPercent = isLeft ? Math.max(0, Math.min(100, 100 - pct)) : pct
      const resetsAt = parseResetNear(fullText, start, matchLen)
      return { usedPercent, resetsAt }
    }
    const fiveMatch = text.match(/(?:5[- ]?hour|session)[^\n%]{0,40}?(\d{1,3}(?:\.\d+)?)\s*%(?:\s*(left|remaining|used))?/i)
    const weekMatch = text.match(/(?:7[- ]?day|all models|weekly)[^\n%]{0,40}?(\d{1,3}(?:\.\d+)?)\s*%(?:\s*(left|remaining|used))?/i)
    const s = fiveMatch ? toUsedWindow(fiveMatch[1], fiveMatch[2], text, fiveMatch.index ?? 0, fiveMatch[0].length) : undefined
    const w = weekMatch ? toUsedWindow(weekMatch[1], weekMatch[2], text, weekMatch.index ?? 0, weekMatch[0].length) : undefined
    // Every model the text gives a window for, the first number of each.
    const buckets: ModelWindow[] = []
    for (const match of text.matchAll(/\b(fable|opus|sonnet)\b[^\n%]{0,40}?(\d{1,3}(?:\.\d+)?)\s*%(?:\s*(left|remaining|used))?/gi)) {
      const name = match[1]!.toLowerCase()
      if (buckets.some((b) => b.name === name)) continue
      const win = toUsedWindow(match[2], match[3], text, match.index ?? 0, match[0].length)
      if (win) buckets.push({ name, ...win })
    }
    const known = !!(s || w)
    return {
      known,
      source: known ? 'live' : 'unknown',
      asOf: now,
      updatedAt: now,
      ...(s ? { session: s } : {}),
      ...(w ? { weekly: w } : {}),
      ...withBuckets(buckets),
      ...(!known ? { reason: 'not-reported' as const } : {})
    }
  } catch {
    return { known: false, source: 'unknown', reason: 'error', detail: 'Could not parse claude /usage output' }
  }
}

/** External-auth and cloud-provider switches that route Claude away from a managed subscription
 *  login (Orca 1.4.324 #83207, #83033, #83697). Stripped when renewing a managed profile folder. */
const CLAUDE_NON_SUBSCRIPTION_ENV = [
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD'
] as const

/** Runs `claude -p "/usage" --output-format json` ($0 cost, 0 turns): for the active Claude
 *  account, or with `configDir` for one saved account (its `CLAUDE_CONFIG_DIR`). Claude Code renews
 *  that account's expired sign-in itself on the way, so nothing but Claude Code writes it. */
export function probeClaudeUsage(opts: { claudeBin?: string; timeoutMs?: number; now?: () => number; configDir?: string } = {}): Promise<SeatUsage> {
  const bin = opts.claudeBin ?? 'claude'
  const timeout = opts.timeoutMs ?? 8000
  const now = opts.now ?? (() => Date.now())
  // Never a token or external-auth cloud switch from the environment: the account is the config folder's.
  const env: Record<string, string | undefined> = { ...process.env }
  delete env.CLAUDE_CODE_OAUTH_TOKEN
  if (opts.configDir) {
    for (const key of CLAUDE_NON_SUBSCRIPTION_ENV) delete env[key]
    env.CLAUDE_CONFIG_DIR = opts.configDir
  }
  const options = { cwd: tmpdir(), timeout, maxBuffer: 2 * 1024 * 1024, ...(opts.configDir ? { env } : {}) }
  return new Promise((resolve) => {
    execFile(bin, ['-p', '/usage', '--output-format', 'json'], options, (err, stdout) => {
      if (err) {
        resolve({ known: false, source: 'unknown', reason: 'error', detail: err.message.slice(0, 120) })
        return
      }
      resolve(parseClaudeUsageJson(stdout.toString(), now()))
    })
  })
}
