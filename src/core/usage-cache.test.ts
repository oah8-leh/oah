import { assert, test } from 'orca/testing'
import { parseAccounts } from './accounts.ts'
import { accountList, likeOrca } from '../fixtures'
import { buildChain, pickNext } from './selector.ts'
import { DEFAULT_CONFIG, type Seat } from './types.ts'
import { emptyUsageCache, isLive, loadedUsageCache, observe, resolve } from './usage-cache.ts'
import { tickMs } from '../worker'

const T0 = 1_000_000
const HOUR = 3_600_000
const WEEK = 7 * 24 * HOUR

function seat(over: Partial<Seat> & { usage: Seat['usage'] }): Seat {
  return { key: 'claude:c2', provider: 'claude', accountId: 'c2', label: 'two', active: false, ...over }
}

const live = (session: number, weekly: number, at = T0, resets = { s: T0 + HOUR, w: T0 + 24 * HOUR }) =>
  seat({
    usage: {
      known: true,
      source: 'live',
      updatedAt: at,
      session: { usedPercent: session, resetsAt: resets.s },
      weekly: { usedPercent: weekly, resetsAt: resets.w }
    }
  })
const gone = (reason: Seat['usage']['reason'] = 'stale-token') =>
  seat({ usage: { known: false, source: 'unknown', reason, detail: 'Claude usage updates the next time Claude runs.' } })

test('a live reading is remembered and used when Orca later has nothing, keeping Orca\'s reason', () => {
  const cache = emptyUsageCache()
  assert.equal(observe(cache, [live(40, 20)], T0, {}), true)
  const u = resolve(gone(), cache, T0 + 10 * 60_000, WEEK, {})
  assert.equal(u.source, 'cached')
  assert.equal(u.known, true)
  assert.equal(u.asOf, T0)
  assert.equal(u.session?.usedPercent, 40)
  assert.equal(u.reason, 'stale-token')
})

test('a monthly provider window is remembered and projected with its own duration', () => {
  const cache = emptyUsageCache()
  const usage: Seat['usage'] = {
    known: true,
    source: 'live',
    updatedAt: T0,
    monthly: { usedPercent: 63, resetsAt: T0 + 30 * 24 * HOUR }
  }
  const seat: Seat = { key: 'codex:go', provider: 'codex', accountId: 'go', label: 'Go', active: false, usage }
  assert.equal(observe(cache, [seat], T0, {}), true)
  const remembered: Seat = { ...seat, usage: { known: false, source: 'unknown' } }
  const quota = resolve(remembered, cache, T0 + 2 * 24 * HOUR, 31 * 24 * HOUR, {})
  assert.equal(quota.monthly?.usedPercent, 63)
  assert.equal(quota.monthly?.resetsAt, T0 + 30 * 24 * HOUR)
})

test('a remembered window whose reset time has passed counts as reset (0 %)', () => {
  const cache = emptyUsageCache()
  observe(cache, [live(100, 30)], T0, {})
  const u = resolve(gone(), cache, T0 + 2 * HOUR, WEEK, {})
  assert.equal(u.source, 'projected')
  assert.deepEqual(u.session, { usedPercent: 0, resetsAt: null, reset: true })
  assert.equal(u.weekly?.usedPercent, 30) // weekly has not reset yet
})

test('a window with no reset time expires after its length; past the max age the seat is unknown', () => {
  const cache = emptyUsageCache()
  observe(cache, [live(60, 60, T0, { s: null as unknown as number, w: T0 + 3 * 24 * HOUR })], T0, {})
  const u = resolve(gone(), cache, T0 + 6 * HOUR, WEEK, {})
  assert.equal(u.session, undefined)
  assert.equal(u.weekly?.usedPercent, 60)
  assert.equal(resolve(gone(), cache, T0 + 8 * 24 * HOUR, WEEK, {}).source, 'unknown')
  assert.equal(resolve(gone(), cache, T0 + 60_000, 0, {}).known, false) // max age 0 = cache off
})

test('asOf does not move when Orca repeats the same reading; prunes removed accounts', () => {
  const cache = emptyUsageCache()
  observe(cache, [live(40, 20, T0)], T0, {})
  const noTimestamp = live(40, 20)
  delete noTimestamp.usage.updatedAt
  assert.equal(observe(cache, [noTimestamp], T0 + HOUR, {}), false)
  assert.equal(cache.seats['claude:c2']?.asOf, T0)
  assert.equal(observe(cache, [], T0 + HOUR, {}), true)
  assert.deepEqual(cache.seats, {})
})

test('right after a switch, an older reading in the active slot is not credited to the new account', () => {
  const cache = emptyUsageCache()
  const stale = { ...live(95, 50, T0), active: true }
  const since = { claude: T0 + 5_000 }
  assert.equal(isLive(stale, since), false)
  assert.equal(observe(cache, [stale], T0 + 6_000, since), false)
  assert.equal(resolve(stale, cache, T0 + 6_000, WEEK, since).source, 'unknown')
  assert.equal(isLive({ ...live(10, 5, T0 + 9_000), active: true }, since), true)
})

test('stored caches of another version start empty', () => {
  assert.deepEqual(loadedUsageCache({ v: 2, seats: { x: 1 } }), emptyUsageCache())
  assert.deepEqual(loadedUsageCache(null), emptyUsageCache())
})

test('Orca\'s reasons are parsed from the account list', () => {
  const result = accountList({ claudeActive: 'c1' })
  result.rateLimits.inactiveClaudeAccounts = [
    {
      accountId: 'c2',
      isFetching: false,
      rateLimits: { provider: 'claude', status: 'error', error: 'Claude usage is rate limited right now.', retryAtMs: T0 + 60_000, usageMetadata: { failureKind: 'rate-limited' } }
    },
    { accountId: 'c3', rateLimits: { provider: 'claude', status: 'error', error: 'Sign in again to use this account.', usageMetadata: { failureKind: 'missing-credentials' } } }
  ]
  const seats = parseAccounts(result).seats
  const c2 = seats.find((s) => s.key === 'claude:c2')!.usage
  assert.equal(c2.reason, 'rate-limited')
  assert.equal(c2.retryAt, T0 + 60_000)
  assert.equal(c2.detail, 'Claude usage is rate limited right now.')
  assert.equal(seats.find((s) => s.key === 'claude:c3')!.usage.reason, 'sign-in')
  assert.equal(seats.find((s) => s.key === 'claude:c1')!.usage.source, 'live')
})

test('Orca\'s failure kind decides the reason; the message is read only when there is no kind', () => {
  const reasonOf = (rateLimits: Record<string, unknown>) => {
    const result = accountList({ claudeActive: 'c1' })
    result.rateLimits.inactiveClaudeAccounts = [{ accountId: 'c2', rateLimits: { provider: 'claude', status: 'error', ...rateLimits } }]
    return parseAccounts(result).seats.find((s) => s.key === 'claude:c2')!.usage.reason
  }
  const expired = 'Codex access token expired; usage updates the next time Codex runs'
  // The agent renews this sign-in when it next runs: not a sign-in to do again, so still a target.
  assert.equal(reasonOf({ error: expired, usageMetadata: { failureKind: 'delegated-refresh-required' } }), 'stale-token')
  // A kind OAH does not know is not guessed from the message.
  assert.equal(reasonOf({ error: expired, usageMetadata: { failureKind: 'usage-unavailable' } }), 'error')
  // No kind: the message is all there is.
  assert.equal(reasonOf({ error: expired }), 'sign-in')
  assert.equal(reasonOf({ error: 'Something else went wrong' }), 'error')
})

test('the selector skips a remembered used-up seat, and takes it once its window has reset', () => {
  const cfg = DEFAULT_CONFIG
  const cache = emptyUsageCache()
  observe(cache, [live(100, 10, T0)], T0, {})
  const view = parseAccounts(accountList({ claudeActive: 'c1', claudeUsage: { session: 10, weekly: 10 } }))
  const now = T0 + 10 * 60_000
  const resolved = (at: number) =>
    view.seats.map((s) => ({ ...s, usage: s.key === 'claude:c2' ? resolve(s, cache, at, WEEK, {}) : s.usage }))
  const chain = buildChain(resolved(now), 'claude', cfg)
  assert.equal(pickNext(chain, 'claude:c1', {}, cfg, now)?.key, 'claude:c3')
  const later = T0 + 2 * HOUR
  assert.equal(pickNext(buildChain(resolved(later), 'claude', cfg), 'claude:c1', {}, cfg, later)?.key, 'claude:c2')
})

test('the tick follows the read period, between 15 and 30 s', () => {
  assert.equal(tickMs(15), 15_000)
  assert.equal(tickMs(60), 30_000)
  assert.equal(tickMs(3600), 30_000)
  assert.equal(tickMs(1), 15_000)
})

// ---- through the worker ---------------------------------------------------------------------
import { mockHost, mountWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Cli, Rotator } from './engine.ts'
import { activateWith } from '../worker'

function cliFor(result: () => Record<string, any>, calls: string[], gate?: Promise<void>): Cli {
  return {
    async listAccounts() {
      calls.push('list')
      if (gate) await gate
      return result()
    },
    async select(provider, accountId) {
      calls.push(`select ${provider} ${accountId}`)
    },
    async closeTerminal() {},
    async sendText() {},
    async git() {
      return ''
    },
    async draft() {
      return ''
    }
  }
}

async function mountWith(cli: Cli, storage: Record<string, never> = {}, now = () => T0) {
  const host = mockHost({ storage, results: { 'statusBar.update': { ok: true }, 'notifications.show': { delivered: true } } })
  let rotator!: Rotator
  const worker = await mountWorker(
    { default: async (orca: OrcaWorkerApi) => void (rotator = await activateWith(likeOrca(orca), { cli, now, sleep: async () => undefined }, { tick: false })) },
    { host }
  )
  return { host, worker, rotator: () => rotator }
}

test('remembered usage survives a worker restart and fills in an account Orca no longer reports', async () => {
  const calls: string[] = []
  const first = await mountWith(cliFor(() => accountList({ claudeActive: 'c1', claudeUsage: { session: 33, weekly: 12 }, updatedAt: T0 }), calls))
  await first.rotator().accounts(true)
  const stored = first.host.data().storage.usage as { seats: Record<string, { asOf: number }> }
  assert.equal(stored.seats['claude:c1']?.asOf, T0)
  await first.worker.deactivate()

  // Later c2 is in use; Orca has nothing for c1 (expired token).
  const later = () => {
    const r = accountList({ claudeActive: 'c2', updatedAt: T0 + HOUR / 2 })
    r.rateLimits.inactiveClaudeAccounts = [
      { accountId: 'c1', rateLimits: { provider: 'claude', status: 'error', error: 'Claude usage updates the next time Claude runs.', usageMetadata: { failureKind: 'stale-token' } } }
    ]
    return r
  }
  const second = await mountWith(cliFor(later, calls), { usage: stored as never }, () => T0 + HOUR / 2)
  const c1 = (await second.rotator().accounts(true)).seats.find((s) => s.key === 'claude:c1')!
  assert.equal(c1.usage.source, 'cached')
  assert.equal(c1.usage.session?.usedPercent, 33)
  assert.equal(c1.usage.reason, 'stale-token')
  const snap = await second.worker.request('rotator.snapshot', {})
  assert.equal(snap.seats.find((s) => s.key === 'claude:c1')?.usage.source, 'cached')
  await second.worker.deactivate()
})

test('concurrent refreshes share one orca account list call', async () => {
  const calls: string[] = []
  let open!: () => void
  const gate = new Promise<void>((resolve) => (open = resolve))
  const { rotator, worker } = await mountWith(cliFor(() => accountList(), calls, gate))
  const before = calls.length
  const reads = [rotator().accounts(true), rotator().accounts(true), rotator().accounts(true)]
  open()
  await Promise.all(reads)
  assert.equal(calls.length - before <= 1, true)
  await worker.deactivate()
})

test('after the plugin switches accounts it reads usage again (Orca refreshes inactive accounts then)', async () => {
  const calls: string[] = []
  const { rotator, worker } = await mountWith(cliFor(() => accountList({ claudeActive: 'c1' }), calls))
  await rotator().accounts(true)
  const before = calls.filter((c) => c === 'list').length
  await rotator().selectSeat('claude:c2')
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.ok(calls.includes('select claude c2'))
  assert.ok(calls.filter((c) => c === 'list').length >= before + 2, calls.join(','))
  await worker.deactivate()
})

test('parseAccounts rejects an active reading whose readingAccount belongs to a different account', () => {
  const result = accountList({ claudeActive: 'c2', claudeUsage: { session: 88, weekly: 44 }, updatedAt: T0 })
  result.rateLimits.claude.usageMetadata = { readingAccount: { accountId: 'c1' } }
  const c2 = parseAccounts(result).seats.find((s) => s.key === 'claude:c2')!
  assert.equal(c2.usage.known, false)
  assert.equal(c2.usage.reason, 'fetching')

  result.rateLimits.claude.usageMetadata = { readingAccount: { accountId: 'c2' } }
  const matched = parseAccounts(result).seats.find((s) => s.key === 'claude:c2')!
  assert.equal(matched.usage.known, true)
  assert.equal(matched.usage.session?.usedPercent, 88)
})

test('scoped cache isolates paired servers from local seats and prunes per scope', () => {
  const cache = emptyUsageCache()
  observe(cache, [live(25, 10, T0)], T0, {})
  observe(cache, [live(75, 40, T0)], T0, {}, 'remote-box')
  assert.equal(resolve(gone(), cache, T0 + 60_000, WEEK, {}).session?.usedPercent, 25)
  assert.equal(resolve(gone(), cache, T0 + 60_000, WEEK, {}, 'remote-box').session?.usedPercent, 75)
  // Pruning remote-box must not touch local, and vice versa.
  observe(cache, [], T0 + 60_000, {}, 'remote-box')
  assert.equal(resolve(gone(), cache, T0 + 60_000, WEEK, {}).session?.usedPercent, 25)
  assert.equal(resolve(gone(), cache, T0 + 60_000, WEEK, {}, 'remote-box').known, false)
})

test('every model bucket is remembered and reset by its own time; an entry from before they were kept apart reads as its one bucket', () => {
  const cache = emptyUsageCache()
  const fable = { name: 'fable', usedPercent: 100, resetsAt: T0 + HOUR }
  const opus = { name: 'opus', usedPercent: 40, resetsAt: T0 + 3 * 24 * HOUR }
  const reading = seat({ usage: { ...live(30, 10).usage, model: fable, models: [fable, opus] } })
  assert.equal(observe(cache, [reading], T0, {}), true)
  // Remembered as taken.
  const soon = resolve(gone(), cache, T0 + 10 * 60_000, WEEK, {})
  assert.deepEqual(soon.models, [fable, opus])
  assert.deepEqual(soon.model, fable)
  // Fable's window has ended, Opus's has not: each stands as its own time says, and the one
  // shown is the fullest that is left.
  const later = resolve(gone(), cache, T0 + 2 * HOUR, WEEK, {})
  assert.deepEqual(later.models, [{ name: 'fable', usedPercent: 0, resetsAt: null, reset: true }, opus])
  assert.deepEqual(later.model, opus)
  assert.equal(later.source, 'projected')
  // A change in a bucket that is not the fullest is a new reading too.
  const moved = seat({ usage: { ...reading.usage, updatedAt: T0 + 60_000, models: [fable, { ...opus, usedPercent: 41 }] } })
  assert.equal(observe(cache, [moved], T0 + 60_000, {}), true)
  assert.equal(resolve(gone(), cache, T0 + 2 * 60_000, WEEK, {}).models?.[1]?.usedPercent, 41)
  // A reading without buckets takes them out, as it always did for the one.
  assert.equal(observe(cache, [live(31, 10, T0 + 120_000)], T0 + 120_000, {}), true)
  assert.equal(resolve(gone(), cache, T0 + 180_000, WEEK, {}).models, undefined)

  // Written before every bucket was kept: only `model`.
  const old = loadedUsageCache({ v: 1, seats: { 'claude:c2': { asOf: T0, sig: 'x', session: { usedPercent: 30, resetsAt: T0 + HOUR }, model: { name: 'fable', usedPercent: 70, resetsAt: T0 + 24 * HOUR } } } })
  const read = resolve(gone(), old, T0 + 60_000, WEEK, {})
  assert.deepEqual(read.models, [{ name: 'fable', usedPercent: 70, resetsAt: T0 + 24 * HOUR }])
  assert.equal(read.model?.name, 'fable')
})

test('observe never lets an older timestamped Orca reading overwrite a newer Orca reading', () => {
  const cache = emptyUsageCache()
  assert.equal(observe(cache, [live(100, 50, T0 + HOUR)], T0 + HOUR, {}), true)
  // A lagging inactive reading with an older updatedAt must be ignored.
  assert.equal(observe(cache, [live(10, 20, T0)], T0 + HOUR + 5_000, {}), false)
  assert.equal(cache.seats['claude:c2']?.session?.usedPercent, 100)
  assert.equal(cache.seats['claude:c2']?.asOf, T0 + HOUR)
})

test('Orca 1.4.315–1.4.322 account parsing: antigravityAccounts, inactiveAntigravityReads, 3p buckets, mismatchedLogin, runsOnSystemDefault, and failureKinds', () => {
  const raw = accountList({ claudeActive: 'c1' })
  raw.claude.accounts[1].mismatchedLogin = { email: 'other@example.com', organizationUuid: 'org-2', organizationName: 'Other' }
  raw.claude.accounts[2].runsOnSystemDefault = true
  raw.rateLimits.inactiveClaudeAccounts = [
    { accountId: 'c3', rateLimits: { provider: 'claude', status: 'error', error: 'token needs refresh', usageMetadata: { failureKind: 'refreshable-credentials-without-token' } } }
  ]
  raw.rateLimits.inactiveCodexAccounts = [
    { accountId: 'x2', rateLimits: { provider: 'codex', status: 'error', error: 'scope missing', usageMetadata: { failureKind: 'missing-scope' } } }
  ]
  raw.antigravity = {
    activeAccountId: 'a1',
    selectedAccountId: 'a1',
    accounts: [
      { id: 'a1', email: 'one@example.com' },
      { id: 'a2', email: 'two@example.com' },
      { id: 'a3', email: 'three@example.com' },
      { id: 'a4', email: 'four@example.com' }
    ]
  }
  raw.rateLimits.antigravity = {
    provider: 'antigravity',
    status: 'ok',
    session: { usedPercent: 12, resetsAt: T0 + HOUR },
    weekly: { usedPercent: 30, resetsAt: T0 + 3 * 24 * HOUR },
    buckets: [
      { id: 'gemini-5h', usedPercent: 12, resetsAt: T0 + HOUR },
      { id: 'gemini-weekly', usedPercent: 30, resetsAt: T0 + 3 * 24 * HOUR },
      { id: '3p-5h', usedPercent: 85, resetsAt: T0 + HOUR },
      { id: '3p-weekly', usedPercent: 40, resetsAt: T0 + 3 * 24 * HOUR }
    ],
    updatedAt: T0,
    usageMetadata: { account: { id: 'a1', email: 'one@example.com' } }
  }
  raw.rateLimits.antigravityAccounts = [
    {
      accountId: 'a2',
      email: 'two@example.com',
      active: false,
      rateLimits: {
        provider: 'antigravity',
        status: 'ok',
        session: { usedPercent: 26, resetsAt: T0 + HOUR },
        weekly: { usedPercent: 95, resetsAt: T0 + 2 * 24 * HOUR },
        updatedAt: T0
      }
    }
  ]
  raw.rateLimits.inactiveAntigravityReads = [
    { accountId: 'a3', status: 'reading' },
    { accountId: 'a4', status: 'sign-in-hold' }
  ]

  const view = parseAccounts(raw)
  const c2 = view.seats.find((s) => s.key === 'claude:c2')!
  assert.equal(c2.usage.reason, 'sign-in')
  assert.match(c2.usage.detail ?? '', /other@example\.com/)

  const c3 = view.seats.find((s) => s.key === 'claude:c3')!
  assert.ok(c3.liveKeys?.includes('system'))
  assert.equal(c3.usage.reason, 'stale-token')

  const x2 = view.seats.find((s) => s.key === 'codex:x2')!
  assert.equal(x2.usage.reason, 'sign-in')

  const a1 = view.seats.find((s) => s.key === 'antigravity:a1')!
  assert.equal(a1.usage.known, true)
  assert.equal(a1.usage.session?.usedPercent, 12)
  assert.equal(a1.usage.model?.name, 'Claude and GPT 5h')
  assert.equal(a1.usage.model?.usedPercent, 85)

  const a2 = view.seats.find((s) => s.key === 'antigravity:a2')!
  assert.equal(a2.usage.known, true)
  assert.equal(a2.usage.weekly?.usedPercent, 95)

  assert.equal(view.seats.find((s) => s.key === 'antigravity:a3')!.usage.reason, 'fetching')
  assert.equal(view.seats.find((s) => s.key === 'antigravity:a4')!.usage.reason, 'sign-in')

  // Guard active Antigravity reading when Orca still reports outgoing account's id after a switch.
  raw.antigravity.activeAccountId = 'a2'
  raw.antigravity.selectedAccountId = 'a2'
  const switched = parseAccounts(raw)
  assert.equal(switched.seats.find((s) => s.key === 'antigravity:a2')!.usage.reason, 'fetching')

  // Stale live reading whose windows have reset since updatedAt projects past reset cleanly (#77788).
  const cache = emptyUsageCache()
  const aged = resolve(a2, cache, T0 + 3 * 24 * HOUR, WEEK, {})
  assert.equal(aged.source, 'projected')
  assert.equal(aged.session, undefined) // 5h window expired > 5h ago
  assert.deepEqual(aged.weekly, { usedPercent: 0, resetsAt: null, reset: true })
})

test('inactive system-default usage, active system-default readingAccount, and multi-org deduplication', () => {
  const raw = accountList({ claudeActive: null, codexActive: 'x1' })
  raw.claude.systemDefaultEmail = 'shared@example.test'
  raw.claude.systemDefaultOrganizationUuid = 'org-sys'
  // Multi-org same-email managed account in a DIFFERENT org must NOT deduplicate system default.
  raw.claude.accounts[0].email = 'shared@example.test'
  raw.claude.accounts[0].organizationUuid = 'org-managed'
  raw.rateLimits.claude = {
    provider: 'claude',
    status: 'ok',
    session: { usedPercent: 22, resetsAt: T0 + HOUR },
    weekly: { usedPercent: 40, resetsAt: T0 + 2 * 24 * HOUR },
    updatedAt: T0,
    usageMetadata: { readingAccount: { accountId: 'claude-system-default' } }
  }
  raw.rateLimits.inactiveCodexAccounts = [
    {
      accountId: 'codex-system-default',
      rateLimits: {
        provider: 'codex',
        status: 'error',
        error: 'Codex access token expired',
        usageMetadata: { failureKind: 'delegated-refresh-required' }
      }
    }
  ]

  const view = parseAccounts(raw)
  const claudeSys = view.seats.find((s) => s.key === 'claude:system')
  assert.ok(claudeSys, 'system default with different organizationUuid stays a distinct seat')
  assert.equal(claudeSys!.usage.known, true, 'readingAccount claude-system-default matches active system seat')
  assert.equal(claudeSys!.usage.session?.usedPercent, 22)
  assert.equal(claudeSys!.organizationUuid, 'org-sys')
  assert.equal(view.seats.find((s) => s.key === 'claude:c1')?.organizationUuid, 'org-managed')

  const codexSys = view.seats.find((s) => s.key === 'codex:system')
  assert.ok(codexSys)
  assert.equal(codexSys!.usage.reason, 'stale-token', 'reads inactiveCodexAccounts[codex-system-default]')

  // Same email + SAME organizationUuid deduplicates into the managed seat and still accepts
  // `claude-system-default` as the active readingAccount when activeAccountId is null.
  raw.claude.accounts[0].organizationUuid = 'org-sys'
  const deduped = parseAccounts(raw)
  assert.equal(deduped.seats.find((s) => s.key === 'claude:system'), undefined)
  const twin = deduped.seats.find((s) => s.key === 'claude:c1')
  assert.ok(twin?.liveKeys?.includes('system'))
  assert.equal(twin?.active, true)
  assert.equal(twin?.usage.known, true, 'deduplicated active twin seat accepts claude-system-default readingAccount')
  assert.equal(twin?.usage.session?.usedPercent, 22)
})

test('antigravity parses gemini-5h/gemini-weekly bucket fallbacks and guards antigravity:system against stale readingAccount', () => {
  const raw = accountList({ claudeActive: 'c1', codexActive: 'x1' })
  raw.antigravity = {
    selectedAccountId: null,
    accounts: [{ id: 'ag1', email: 'other@example.test' }],
    currentAccount: { email: 'host@example.test', authMethod: 'google-oauth' }
  }
  raw.rateLimits.antigravity = {
    provider: 'antigravity',
    status: 'ok',
    buckets: [
      { id: 'gemini-5h', usedPercent: 30, resetsAt: T0 + 2 * HOUR },
      { id: 'gemini-weekly', usedPercent: 45, resetsAt: T0 + 3 * 24 * HOUR },
      { id: '3p-5h', usedPercent: 95, resetsAt: T0 + HOUR }
    ],
    usageMetadata: { readingAccount: { accountId: 'antigravity-system-default' } }
  }
  const view = parseAccounts(raw)
  const agSys = view.seats.find((s) => s.key === 'antigravity:system')
  assert.ok(agSys)
  assert.equal(agSys!.usage.known, true)
  assert.equal(agSys!.usage.session?.usedPercent, 30)
  assert.equal(agSys!.usage.weekly?.usedPercent, 45)
  assert.equal(agSys!.usage.model?.usedPercent, 95)

  // Stale reading belonging to a different managed account is rejected on antigravity:system.
  raw.rateLimits.antigravity.usageMetadata = { readingAccount: { accountId: 'ag1' } }
  const staleView = parseAccounts(raw)
  const staleSys = staleView.seats.find((s) => s.key === 'antigravity:system')
  assert.equal(staleSys?.usage.known, false)
  assert.equal(staleSys?.usage.reason, 'fetching')
})

test('fresh live reading with already-past session reset projects to 0 % reset even when reset is over 5h old', () => {
  const seatWithPastSession = {
    key: 'claude:c1',
    provider: 'claude' as const,
    accountId: 'c1',
    label: 'one@example.test',
    active: true,
    usage: {
      known: true,
      source: 'live' as const,
      updatedAt: T0,
      session: { usedPercent: 100, resetsAt: T0 - 8 * HOUR },
      weekly: { usedPercent: 35, resetsAt: T0 + 24 * HOUR }
    }
  }
  const resolved = resolve(seatWithPastSession, emptyUsageCache(), T0, WEEK, {})
  assert.equal(resolved.source, 'live')
  assert.deepEqual(resolved.session, { usedPercent: 0, resetsAt: null, reset: true })
  assert.deepEqual(resolved.weekly, { usedPercent: 35, resetsAt: T0 + 24 * HOUR })
})

test('Orca 1.4.328 (#94617, #94763): parses Claude no-subscription with planRefusedAt/re-auth and Antigravity 3P latest-reset tie-break', () => {
  const raw = {
    claude: {
      activeAccountId: 'c1',
      accounts: [
        { id: 'c1', email: 'active@example.test', lastAuthenticatedAt: T0 - 2 * HOUR },
        { id: 'c2', email: 'ended@example.test', lastAuthenticatedAt: T0 - 2 * HOUR },
        { id: 'c3', email: 'reauthed@example.test', lastAuthenticatedAt: T0 - 10 * 60_000 }
      ]
    },
    antigravity: {
      selectedAccountId: 'ag1',
      accounts: [{ id: 'ag1', email: 'ag@example.test' }]
    },
    rateLimits: {
      claude: {
        provider: 'claude',
        status: 'error',
        error: 'OAuth subscription refused.',
        updatedAt: T0,
        usageMetadata: { failureKind: 'no-subscription', planRefusedAt: T0 - HOUR, readingAccount: { accountId: 'c1' } }
      },
      inactiveClaudeAccounts: [
        {
          accountId: 'c2',
          rateLimits: {
            provider: 'claude',
            status: 'error',
            error: 'OAuth subscription refused.',
            updatedAt: T0,
            usageMetadata: { failureKind: 'no-subscription', planRefusedAt: T0 - 30 * 60_000 }
          }
        },
        {
          accountId: 'c3',
          rateLimits: {
            provider: 'claude',
            status: 'error',
            error: 'OAuth subscription refused.',
            updatedAt: T0,
            // Refused before re-authentication -> stale refusal ignored.
            usageMetadata: { failureKind: 'no-subscription', planRefusedAt: T0 - HOUR }
          }
        }
      ],
      antigravity: {
        provider: 'antigravity',
        status: 'ok',
        updatedAt: T0,
        buckets: [
          { id: 'gemini-5h', usedPercent: 10, resetsAt: T0 + 2 * HOUR },
          { id: 'gemini-weekly', usedPercent: 20, resetsAt: T0 + 5 * 24 * HOUR },
          { id: '3p-5h', usedPercent: 100, resetsAt: T0 + 4 * HOUR },
          { id: '3p-weekly', usedPercent: 100, resetsAt: T0 + HOUR }
        ]
      }
    }
  }

  const view = parseAccounts(raw)
  const c1 = view.seats.find((s) => s.key === 'claude:c1')!
  const c2 = view.seats.find((s) => s.key === 'claude:c2')!
  const c3 = view.seats.find((s) => s.key === 'claude:c3')!
  assert.equal(c1.usage.reason, 'no-subscription')
  assert.equal(c1.usage.planRefusedAt, T0 - HOUR)
  assert.equal(c2.usage.reason, 'no-subscription')
  assert.equal(c2.usage.planRefusedAt, T0 - 30 * 60_000)
  assert.equal(c3.usage.reason, 'not-reported', 'plan refusal older than lastAuthenticatedAt is ignored')

  // Cache resolution preserves no-subscription and planRefusedAt even when cached numbers exist.
  const cache = emptyUsageCache()
  cache.seats['claude:c2'] = { asOf: T0 - 2 * HOUR, sig: 'old', session: { usedPercent: 10, resetsAt: T0 + 3 * HOUR } }
  const resolved = resolve(c2, cache, T0, WEEK, {})
  assert.equal(resolved.reason, 'no-subscription')
  assert.equal(resolved.planRefusedAt, T0 - 30 * 60_000)

  // #94763: when both 3P windows are 100 %, pick the one that resets last (here 3p-5h at +4h > 3p-weekly at +1h).
  const ag1 = view.seats.find((s) => s.key === 'antigravity:ag1')!
  assert.equal(ag1.usage.model?.name, 'Claude and GPT 5h')
  assert.equal(ag1.usage.model?.resetsAt, T0 + 4 * HOUR)
})

test('Orca 1.4.329 (#72270, #95236, #57209): Codex 30-day session window maps to monthly, omitted keyring systemDefault stays visible when live usage is ok, and usage-unavailable avoids sign-in', () => {
  // #72270: Codex Free/Go sends its single 30-day window in `rateLimits.codex.session` with `windowMinutes: 43200`.
  const freeGo = parseAccounts({
    codex: {
      activeAccountId: null,
      accounts: []
      // #95236: systemDefault omitted (keyring / unreadable auth.json)
    },
    rateLimits: {
      codex: {
        provider: 'codex',
        status: 'ok',
        updatedAt: T0,
        session: { usedPercent: 65, windowMinutes: 43_200, resetsAt: T0 + 25 * 24 * HOUR },
        usageMetadata: { readingAccount: { accountId: 'codex-system-default' } }
      }
    }
  })
  const sys = freeGo.seats.find((s) => s.key === 'codex:system')
  assert.ok(sys, 'keyring Codex systemDefault with ok reading creates codex:system seat')
  assert.equal(freeGo.active.codex, 'codex:system')
  assert.equal(sys.usage.known, true)
  assert.equal(sys.usage.session, undefined, '30-day window is not placed in 5h session slot')
  assert.equal(sys.usage.monthly?.usedPercent, 65)
  assert.equal(sys.usage.monthly?.resetsAt, T0 + 25 * 24 * HOUR)

  // Explicit proven-absent `systemDefault: { hasAuth: false, authKind: 'none' }` still omits codex:system.
  const provenAbsent = parseAccounts({
    codex: {
      activeAccountId: null,
      accounts: [{ id: 'x1', email: 'x1@example.test' }],
      systemDefault: { hasAuth: false, authKind: 'none' }
    },
    rateLimits: {
      codex: { provider: 'codex', status: 'ok', updatedAt: T0, session: { usedPercent: 10, windowMinutes: 300, resetsAt: T0 + HOUR } }
    }
  })
  assert.equal(provenAbsent.seats.find((s) => s.key === 'codex:system'), undefined)

  // #57209: API-key login in keyring reports `status: 'unavailable'` + `failureKind: 'usage-unavailable'` and must not trigger `sign-in`.
  const apiKeyKeyring = parseAccounts({
    codex: {
      activeAccountId: 'x1',
      accounts: [{ id: 'x1', email: 'x1@example.test' }]
    },
    rateLimits: {
      codex: {
        provider: 'codex',
        status: 'unavailable',
        error: 'ChatGPT authentication required to read rate limits',
        updatedAt: T0,
        usageMetadata: { failureKind: 'usage-unavailable', readingAccount: { accountId: 'x1' } }
      }
    }
  })
  const x1 = apiKeyKeyring.seats.find((s) => s.key === 'codex:x1')!
  assert.equal(x1.usage.known, false)
  assert.equal(x1.usage.reason, 'not-reported')
})

test('Orca 1.4.330 (#103086, #103386): hydrated Claude readings stay cached/non-live, Claude kept-error spent windows veto, and elapsed hydrated windows drop without inventing 0 % room', () => {
  const raw = {
    claude: {
      activeAccountId: 'c1',
      accounts: [
        { id: 'c1', email: 'c1@example.test', lastAuthenticatedAt: T0 - 5 * HOUR },
        { id: 'c2', email: 'c2@example.test', lastAuthenticatedAt: T0 - 5 * HOUR },
        { id: 'c3', email: 'c3@example.test', lastAuthenticatedAt: T0 - 5 * HOUR },
        { id: 'c4', email: 'c4@example.test', lastAuthenticatedAt: T0 - HOUR },
        { id: 'c5', email: 'c5@example.test', lastAuthenticatedAt: T0 - 5 * HOUR }
      ]
    },
    codex: {
      activeAccountId: 'x1',
      accounts: [{ id: 'x1', email: 'x1@example.test', lastAuthenticatedAt: T0 - 5 * HOUR }]
    },
    rateLimits: {
      claude: {
        provider: 'claude',
        status: 'ok',
        updatedAt: T0,
        session: { usedPercent: 10, resetsAt: T0 + 3 * HOUR },
        usageMetadata: { readingAccount: { accountId: 'c1' } }
      },
      inactiveClaudeAccounts: [
        {
          accountId: 'c2',
          rateLimits: {
            provider: 'claude',
            status: 'ok',
            updatedAt: T0 - 60_000,
            session: { usedPercent: 25, resetsAt: T0 + 3 * HOUR },
            weekly: { usedPercent: 40, resetsAt: T0 + 24 * HOUR },
            usageMetadata: { readingAccount: { accountId: 'c2' }, hydrated: true }
          }
        },
        {
          accountId: 'c3',
          rateLimits: {
            provider: 'claude',
            status: 'error',
            error: 'Network failed',
            updatedAt: T0 - 2 * HOUR,
            session: { usedPercent: 45, resetsAt: T0 + 2 * HOUR },
            weekly: { usedPercent: 100, resetsAt: T0 + 24 * HOUR },
            fableWeekly: { usedPercent: 100, resetsAt: null },
            usageMetadata: { readingAccount: { accountId: 'c3' }, failureKind: 'network' }
          }
        },
        {
          // Re-authenticated after the kept error: veto is cleared.
          accountId: 'c4',
          rateLimits: {
            provider: 'claude',
            status: 'error',
            error: 'Network failed',
            updatedAt: T0 - 2 * HOUR,
            weekly: { usedPercent: 100, resetsAt: T0 + 24 * HOUR },
            usageMetadata: { readingAccount: { accountId: 'c4' }, failureKind: 'network' }
          }
        },
        {
          // Signed-out Claude error must not emit a quota veto.
          accountId: 'c5',
          rateLimits: {
            provider: 'claude',
            status: 'error',
            error: 'Sign in again',
            updatedAt: T0 - 2 * HOUR,
            weekly: { usedPercent: 100, resetsAt: T0 + 24 * HOUR },
            usageMetadata: { readingAccount: { accountId: 'c5' }, failureKind: 'network', signedOutAt: T0 - 2 * HOUR }
          }
        }
      ],
      codex: {
        // Kept-error veto is strictly scoped to Claude; Codex error readings stay unknown.
        provider: 'codex',
        status: 'error',
        error: 'Network failed',
        updatedAt: T0 - 2 * HOUR,
        weekly: { usedPercent: 100, resetsAt: T0 + 24 * HOUR },
        usageMetadata: { readingAccount: { accountId: 'x1' }, failureKind: 'network' }
      }
    }
  }

  const view = parseAccounts(raw)
  const c2 = view.seats.find((s) => s.key === 'claude:c2')!
  const c3 = view.seats.find((s) => s.key === 'claude:c3')!
  const c4 = view.seats.find((s) => s.key === 'claude:c4')!
  const c5 = view.seats.find((s) => s.key === 'claude:c5')!
  const x1 = view.seats.find((s) => s.key === 'codex:x1')!

  assert.equal(c2.usage.known, true)
  assert.equal(c2.usage.source, 'cached')
  assert.equal(c2.usage.hydrated, true)
  assert.equal(c2.usage.session?.usedPercent, 25)

  assert.equal(c3.usage.known, true)
  assert.equal(c3.usage.source, 'cached')
  assert.equal(c3.usage.hydrated, true)
  assert.equal(c3.usage.reason, 'error')
  assert.equal(c3.usage.session, undefined, 'non-spent window is not retained on error reading')
  assert.equal(c3.usage.weekly?.usedPercent, 100)
  assert.equal(c3.usage.model, undefined, 'undated model window is not retained on error reading')

  assert.equal(c4.usage.known, false, 're-authenticated account drops pre-auth kept-error veto')
  assert.equal(c5.usage.known, false, 'signed-out Claude error drops kept-error veto')
  assert.equal(c5.usage.reason, 'sign-in')
  assert.equal(x1.usage.known, false, 'Codex error reading never emits kept-error veto')

  // observe() ignores hydrated seats so they never pollute OAH cache; resolve() preserves unexpired
  // hydrated/kept-error windows and drops elapsed ones without projecting 0 % room.
  const cache = emptyUsageCache()
  assert.equal(observe(cache, [c2, c3], T0, {}), false)
  assert.equal(cache.seats['claude:c2'], undefined)

  const resolvedC2 = resolve(c2, cache, T0, WEEK, {})
  assert.equal(resolvedC2.known, true)
  assert.equal(resolvedC2.source, 'cached')
  assert.equal(resolvedC2.hydrated, true)

  const resolvedC3 = resolve(c3, cache, T0, WEEK, {})
  assert.equal(resolvedC3.known, true)
  assert.equal(resolvedC3.hydrated, true)
  assert.equal(resolvedC3.weekly?.usedPercent, 100)

  const afterResetC3 = resolve(c3, cache, T0 + 25 * HOUR, WEEK, {})
  assert.equal(afterResetC3.known, false, 'elapsed kept-error window drops back to unknown')
  assert.equal(afterResetC3.reason, 'error')
})
