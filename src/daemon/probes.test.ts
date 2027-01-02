// Tests for live quota probe parsers (`codex app-server`, `claude -p /usage`).
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import type { Seat } from '../core/types.ts'
import { antigravityKeychainAccount, classifyClaudeOAuthHttpError, directQuotaUnavailable, managedProfileQuota, parseCodexUsage, probeClaudeUsage, parseAntigravityQuota, parseClaudeOAuthQuota, parseClaudeUsageJson } from './probes.ts'

test('a saved quota retry blocks a manual check in a fresh quota reader', async () => {
  const home = mkdtempSync(join(tmpdir(), 'oah-quota-retry-'))
  try {
    const at = 1_790_000_000_000
    const retryAt = at + 60_000
    const seat: Seat = { key: 'codex:example', provider: 'codex', accountId: 'example', label: 'Example', active: true, usage: { known: false } }
    let saved = false
    const quota = managedProfileQuota(() => at, {
      load: () => ({ [seat.key]: retryAt }),
      save: () => { saved = true }
    })
    await quota({ codex: { accounts: [{ id: seat.accountId, managedHomeRuntime: 'host', providerAccountId: 'native', home }] } }, [seat], true)
    assert.deepEqual(seat.directQuotaIssue, { reason: 'rate-limited', retryAt })
    assert.equal(seat.usage.known, false)
    assert.equal(saved, false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('parseAntigravityQuota preserves quota windows and the separate third-party pool', () => {
  const resetTime = '2026-11-24T12:00:00Z'
  const payload = { groups: [{ buckets: [
    { bucketId: 'gemini-5h', remainingFraction: 0.7, resetTime },
    { bucketId: 'gemini-weekly', remainingFraction: 0.5, resetTime },
    { bucketId: '3p-weekly', remainingFraction: 0, resetTime },
    { bucketId: '3p-5h' }
  ] }] }
  const quota = parseAntigravityQuota(payload, 1000)
  assert.deepEqual(quota.session, { usedPercent: 30, resetsAt: Date.parse(resetTime) })
  assert.equal(quota.weekly?.usedPercent, 50)
  assert.equal(quota.model?.usedPercent, 100)
  assert.equal(parseAntigravityQuota({ groups: [] }, 1000).known, false)
})

test('parseClaudeOAuthQuota reads subscription windows and the fullest known model cap', () => {
  const reset = '2026-11-24T12:00:00Z'
  const quota = parseClaudeOAuthQuota({
    five_hour: { utilization: 0, resets_at: reset },
    seven_day: { utilization: 42, resets_at: reset },
    seven_day_opus: { utilization: 90, resets_at: reset },
    seven_day_sonnet: { utilization: 20, resets_at: reset },
    extra_usage: { utilization: 100 }
  }, 1000)
  assert.equal(quota.known, true)
  assert.deepEqual(quota.session, { usedPercent: 0, resetsAt: Date.parse(reset) })
  assert.equal(quota.weekly?.usedPercent, 42)
  assert.equal(quota.model?.name, 'opus')
  assert.equal(parseClaudeOAuthQuota({ five_hour: null }, 1000).known, false)
})

test('parseClaudeUsageJson: parses free claude -p /usage JSON output including Fable model window', () => {
  const stdout = JSON.stringify({
    total_cost_usd: 0,
    num_turns: 0,
    result: 'Current session (5-hour): 42%\nAll models (weekly): 25%\nFable weekly: 98%'
  })
  const usage = parseClaudeUsageJson(stdout, 1_790_000_000_000)
  assert.equal(usage.known, true)
  assert.equal(usage.session?.usedPercent, 42)
  assert.equal(usage.weekly?.usedPercent, 25)
  assert.equal(usage.model?.name, 'fable')
  assert.equal(usage.model?.usedPercent, 98)
})

test('directQuotaUnavailable: a saved profile whose sign-in a check can use, else why not', () => {
  const root = mkdtempSync(join(tmpdir(), 'oah-quota-available-'))
  const oldRoot = process.env.ORCA_USER_DATA
  try {
    process.env.ORCA_USER_DATA = root
    const seat = (provider: Seat['provider'], accountId: string): Seat => ({ key: `${provider}:${accountId}`, provider, accountId, label: accountId, active: false, usage: { known: false } })
    const accounts = {
      claude: { accounts: [{ id: 'a1', managedAuthRuntime: 'host' }] },
      codex: { accounts: [{ id: 'k1', managedHomeRuntime: 'host', providerAccountId: 'acct-1', home: join(root, 'codex-home') }] },
      antigravity: { currentAccount: { subject: 's2' }, accounts: [{ id: 'g1', subject: 's1' }, { id: 'g2', subject: 's2' }] }
    }
    // No saved sign-in on disk yet: not available. Once its home is there, it is.
    assert.equal(directQuotaUnavailable(accounts, seat('codex', 'k1')), 'no saved sign-in on this computer')
    mkdirSync(join(root, 'codex-home'), { recursive: true })
    assert.equal(directQuotaUnavailable(accounts, seat('codex', 'k1')), undefined)
    assert.equal(directQuotaUnavailable(accounts, seat('codex', 'system')), "the agent's own login")
    assert.equal(directQuotaUnavailable(accounts, seat('codex', 'gone')), 'not saved in Orca')
    // Claude without an email: not available, and why.
    assert.equal(directQuotaUnavailable(accounts, seat('claude', 'a1')), 'Orca has no email for it')
    // Antigravity: only the account signed in to Antigravity on this Mac.
    if (process.platform === 'darwin') {
      assert.equal(directQuotaUnavailable(accounts, seat('antigravity', 'g1')), 'not the account signed in to Antigravity')
      assert.equal(directQuotaUnavailable(accounts, seat('antigravity', 'g2')), undefined)
    }
  } finally {
    if (oldRoot === undefined) delete process.env.ORCA_USER_DATA
    else process.env.ORCA_USER_DATA = oldRoot
    rmSync(root, { recursive: true, force: true })
  }
})

test("probeClaudeUsage for one account: runs Claude Code's /usage with that account's config folder, never a token from the environment", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oah-claude-usage-'))
  const oldToken = process.env.CLAUDE_CODE_OAUTH_TOKEN
  try {
    // A stand-in for `claude`: notes what it was given, then answers as `claude -p /usage` does.
    const bin = join(dir, 'claude')
    const seen = join(dir, 'seen')
    writeFileSync(bin, [
      '#!/bin/sh',
      `printf '%s|%s|%s' "$*" "$CLAUDE_CONFIG_DIR" "\${CLAUDE_CODE_OAUTH_TOKEN:-none}" > '${seen}'`,
      `printf '%s' '{"num_turns":0,"total_cost_usd":0,"result":"Current session: 3% used\\nCurrent week (all models): 87% used\\nCurrent week (Fable): 100% used"}'`,
      ''
    ].join('\n'), { mode: 0o755 })
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'from-env'
    const usage = await probeClaudeUsage({ claudeBin: bin, configDir: '/accounts/work', now: () => 1_790_000_000_000 })
    assert.equal(usage.known, true)
    assert.deepEqual([usage.session?.usedPercent, usage.weekly?.usedPercent, usage.model?.name, usage.model?.usedPercent], [3, 87, 'fable', 100])
    assert.equal(readFileSync(seen, 'utf8'), '-p /usage --output-format json|/accounts/work|none')
  } finally {
    if (oldToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = oldToken
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseCodexUsage: the session and weekly windows by their length, resets from reset_at or reset_after_seconds, and a reached limit', () => {
  const now = 1_790_000_000_000
  const usage = parseCodexUsage({
    plan_type: 'plus',
    rate_limit: {
      allowed: true,
      primary_window: { used_percent: 12.5, limit_window_seconds: 18_000, reset_at: 1_790_003_600 },
      secondary_window: { used_percent: 40, limit_window_seconds: 604_800, reset_after_seconds: 86_400 }
    }
  }, now)
  assert.deepEqual([usage.known, usage.origin, usage.session, usage.weekly], [true, 'codex-profile', { usedPercent: 12.5, resetsAt: 1_790_003_600_000 }, { usedPercent: 40, resetsAt: now + 86_400_000 }])
  assert.equal(parseCodexUsage({ rate_limit: { allowed: false, primary_window: { used_percent: 100, limit_window_seconds: 18_000 } } }, now).ordinaryUsageAllowed, false)
  assert.deepEqual([parseCodexUsage({}, now).known, parseCodexUsage({}, now).reason], [false, 'not-reported'])
})

test('Codex direct check: reads the saved sign-in and never renews it; an expired token asks nothing, another account backs off for the full interval, a refresh by hand asks again', async () => {
  const root = mkdtempSync(join(tmpdir(), 'oah-codex-direct-'))
  const originalFetch = globalThis.fetch
  try {
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    let now = 1_790_000_000_000
    const jwt = (exp: number) => `x.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.y`
    const auth = (exp: number, accountId: string) => writeFileSync(join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: jwt(exp), account_id: accountId, refresh_token: 'never-used' } }))
    const requests: Record<string, string>[] = []
    globalThis.fetch = async (url, init) => {
      assert.equal(url, 'https://chatgpt.com/backend-api/wham/usage')
      requests.push(Object.fromEntries(new Headers(init?.headers).entries()))
      return Response.json({ rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 18_000, reset_after_seconds: 3600 } } })
    }
    const accounts = { codex: { accounts: [{ id: 'c1', managedHomeRuntime: 'host', workspaceAccountId: 'acct-1', home }] } }
    const seat = (): Seat => ({ key: 'codex:c1', provider: 'codex', accountId: 'c1', label: 'C1', active: false, usage: { known: false } })
    const check = managedProfileQuota(() => now)
    // Expired: nothing is asked, and nothing renews it.
    auth(now / 1000 - 60, 'acct-1')
    let s = seat()
    await check(accounts, [s], false)
    assert.equal(requests.length, 0)
    assert.equal(s.directQuotaIssue?.reason, 'stale-token')
    // Valid, for this account: asked with the saved token and account.
    auth(now / 1000 + 3600, 'acct-1')
    now += 11 * 60_000
    s = seat()
    await check(accounts, [s], false)
    assert.equal(requests.length, 1)
    assert.equal(requests[0]!['chatgpt-account-id'], 'acct-1')
    assert.deepEqual([s.usage.known, s.usage.session?.usedPercent], [true, 20])
    // A refresh by hand two minutes later asks again (not Claude's 15-minute pace).
    now += 2 * 60_000
    s = seat()
    await check(accounts, [s], true)
    assert.equal(requests.length, 2)
    // Signed in as another account: a sign-in problem, tried again only after the full interval.
    auth(now / 1000 + 3600, 'someone-else')
    now += 11 * 60_000
    s = seat()
    await check(accounts, [s], false)
    assert.equal(s.directQuotaIssue?.reason, 'sign-in')
    const asked = requests.length
    now += 60_000
    await check(accounts, [seat()], false)
    assert.equal(requests.length, asked, 'not asked again a minute later')
  } finally {
    globalThis.fetch = originalFetch
    rmSync(root, { recursive: true, force: true })
  }
})

test('parseAntigravityQuota: a full Claude/GPT 5h bucket does not make the Gemini session window look exhausted', () => {
  const resetTime = '2026-11-24T12:00:00Z'
  const quota = parseAntigravityQuota({ groups: [{ buckets: [
    { bucketId: 'gemini-5h', remainingFraction: 0.9, resetTime },
    { bucketId: '3p-5h', remainingFraction: 0, resetTime }
  ] }] }, 1000)
  assert.equal(quota.session?.usedPercent, 10)
  assert.equal(quota.model?.usedPercent, 100)
})

test('every model bucket is kept, each under its own name: the usage API\'s, and the /usage text\'s', () => {
  const reset = '2026-11-24T12:00:00Z'
  const quota = parseClaudeOAuthQuota({
    five_hour: { utilization: 0, resets_at: reset },
    seven_day: { utilization: 42, resets_at: reset },
    seven_day_opus: { utilization: 20, resets_at: reset },
    seven_day_fable: { utilization: 100, resets_at: reset },
    seven_day_oauth_apps: { utilization: 3, resets_at: reset }
  }, 1000)
  assert.deepEqual(quota.models?.map((b) => [b.name, b.usedPercent, b.resetsAt]), [['opus', 20, Date.parse(reset)], ['fable', 100, Date.parse(reset)]])
  assert.equal(quota.model?.name, 'fable')
  // None: neither field.
  const plain = parseClaudeOAuthQuota({ five_hour: { utilization: 1, resets_at: reset } }, 1000)
  assert.equal(plain.model, undefined)
  assert.equal(plain.models, undefined)

  const stdout = JSON.stringify({ result: 'Current session (5-hour): 42%\nAll models (weekly): 25%\nOpus weekly: 12%\nFable weekly: 98%' })
  const usage = parseClaudeUsageJson(stdout, 1_790_000_000_000)
  assert.deepEqual(usage.models?.map((b) => [b.name, b.usedPercent]), [['opus', 12], ['fable', 98]])
  assert.equal(usage.model?.name, 'fable')
})

test('Orca 1.4.310 / agy 1.5.30+: antigravityKeychainAccount picks unified slot when marker exists and AGY_UNIFIED_LOGIN allows it', () => {
  const home = mkdtempSync(join(tmpdir(), 'oah-agy-slot-'))
  try {
    // No marker file: always legacy slot.
    assert.equal(antigravityKeychainAccount({}, home), 'antigravity')
    assert.equal(antigravityKeychainAccount({ AGY_UNIFIED_LOGIN: '1' }, home), 'antigravity')

    // Marker file present: unified slot unless AGY_UNIFIED_LOGIN turns it off.
    mkdirSync(join(home, '.gemini'), { recursive: true })
    writeFileSync(join(home, '.gemini', 'antigravity-unified-session'), '')
    for (const val of [undefined, '', '1', 'true', 'TRUE', 'on', ' On ']) {
      const env = val === undefined ? {} : { AGY_UNIFIED_LOGIN: val }
      assert.equal(antigravityKeychainAccount(env, home), 'antigravity-unified', `AGY_UNIFIED_LOGIN=${String(val)}`)
    }
    for (const val of ['0', 'false', 'off', 'no']) {
      assert.equal(antigravityKeychainAccount({ AGY_UNIFIED_LOGIN: val }, home), 'antigravity', `AGY_UNIFIED_LOGIN=${val}`)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('Orca 1.4.320 compatibility: parseCodexUsage distinguishes short weeks from short billing months, and parseClaudeOAuthQuota reads scoped limits & fable aliases', () => {
  const now = 1_790_000_000_000
  // 10,079-minute week (1 minute short) stays weekly; 28-day minus 1 h DST month is monthly.
  const codex = parseCodexUsage({
    rate_limit: {
      primary_window: { used_percent: 55, limit_window_seconds: (7 * 24 * 60 - 1) * 60, reset_after_seconds: 3600 },
      secondary_window: { used_percent: 70, limit_window_seconds: (28 * 24 - 1) * 3600, reset_after_seconds: 86_400 }
    }
  }, now)
  assert.equal(codex.known, true)
  assert.equal(codex.session, undefined)
  assert.equal(codex.weekly?.usedPercent, 55)
  assert.equal(codex.monthly?.usedPercent, 70)

  // Monthly-only Codex free/go plan counts as known.
  const monthlyOnly = parseCodexUsage({
    rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 30 * 86_400 } }
  }, now)
  assert.equal(monthlyOnly.known, true)
  assert.equal(monthlyOnly.monthly?.usedPercent, 25)

  // Claude OAuth scoped weekly limits array and fable_weekly / used_percentage shapes.
  const reset = '2026-11-24T12:00:00Z'
  const scoped = parseClaudeOAuthQuota({
    five_hour: { used_percentage: 12, resets_at: reset },
    limits: [
      { kind: 'weekly_scoped', percent: 88, resets_at: reset, scope: { model: { display_name: 'Fable' } } }
    ]
  }, now)
  assert.equal(scoped.known, true)
  assert.equal(scoped.session?.usedPercent, 12)
  assert.equal(scoped.model?.name, 'fable')
  assert.equal(scoped.model?.usedPercent, 88)

  const aliased = parseClaudeOAuthQuota({
    fable_weekly: { utilization: 64, resets_at: reset }
  }, now)
  assert.equal(aliased.known, true)
  assert.equal(aliased.model?.name, 'fable')
  assert.equal(aliased.model?.usedPercent, 64)
})

test('Orca 1.4.315+ (#72685): directQuotaUnavailable skips profiles marked needsSignIn, mismatchedLogin, or runsOnSystemDefault', () => {
  const root = mkdtempSync(join(tmpdir(), 'oah-quota-mismatch-'))
  try {
    mkdirSync(join(root, 'h1'), { recursive: true })
    mkdirSync(join(root, 'h2'), { recursive: true })
    mkdirSync(join(root, 'h3'), { recursive: true })
    const seat = (id: string): Seat => ({ key: `claude:${id}`, provider: 'claude', accountId: id, label: id, active: false, usage: { known: false } })
    const accounts = {
      claude: {
        accounts: [
          { id: 'c1', email: 'a@example.com', organizationUuid: 'org-1', managedAuthRuntime: 'host', home: join(root, 'h1'), needsSignIn: true },
          { id: 'c2', email: 'b@example.com', organizationUuid: 'org-1', managedAuthRuntime: 'host', home: join(root, 'h2'), mismatchedLogin: { email: 'wrong@example.com', organizationUuid: 'org-2', organizationName: 'Other' } },
          { id: 'c3', email: 'c@example.com', organizationUuid: 'org-1', managedAuthRuntime: 'host', home: join(root, 'h3'), runsOnSystemDefault: true }
        ]
      }
    }
    assert.equal(directQuotaUnavailable(accounts, seat('c1')), 'needs sign-in in Orca')
    assert.equal(directQuotaUnavailable(accounts, seat('c2')), 'needs sign-in in Orca')
    assert.equal(directQuotaUnavailable(accounts, seat('c3')), 'uses System default login')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Codex direct quota resolves managed home via ORCA_USER_DATA', () => {
  const root = mkdtempSync(join(tmpdir(), 'oah-codex-userdata-'))
  const saved = process.env.ORCA_USER_DATA
  try {
    mkdirSync(join(root, 'codex-accounts', 'x1', 'home'), { recursive: true })
    process.env.ORCA_USER_DATA = root
    const codexSeat: Seat = { key: 'codex:x1', provider: 'codex', accountId: 'x1', label: 'x1', active: false, usage: { known: false } }
    const accounts = {
      codex: {
        accounts: [{ id: 'x1', managedHomeRuntime: 'host', workspaceAccountId: 'ws-1' }]
      }
    }
    assert.equal(directQuotaUnavailable(accounts, codexSeat), undefined)
  } finally {
    if (saved === undefined) delete process.env.ORCA_USER_DATA
    else process.env.ORCA_USER_DATA = saved
    rmSync(root, { recursive: true, force: true })
  }
})

test('parseClaudeUsageJson handles % left/remaining, reset times, and same-line bucket boundaries', () => {
  const now = Date.UTC(2026, 10, 18, 12, 0, 0)
  const payload = JSON.stringify({
    result: [
      'Current session (5-hour): 25% remaining · resets 3pm (UTC)',
      'Current week (all models): 80% left · resets Mon 9am (UTC)',
      'Opus weekly: 10% left · resets Mon 9am (UTC)'
    ].join('\n')
  })
  const parsed = parseClaudeUsageJson(payload, now)
  assert.equal(parsed.known, true)
  assert.equal(parsed.session?.usedPercent, 75)
  assert.equal(parsed.session?.resetsAt, Date.UTC(2026, 10, 18, 15, 0, 0))
  assert.equal(parsed.weekly?.usedPercent, 20)
  assert.equal(parsed.weekly?.resetsAt, Date.UTC(2026, 10, 23, 9, 0, 0))
  assert.equal(parsed.model?.name, 'opus')
  assert.equal(parsed.model?.usedPercent, 90)
  assert.equal(parsed.model?.resetsAt, Date.UTC(2026, 10, 23, 9, 0, 0))

  // Two buckets on the same line: a bucket with no reset time must not steal the next bucket's reset.
  const sameLinePayload = JSON.stringify({
    result: '5-hour: 40% used | 7-day: 80% used (resets Mon 9am (UTC))'
  })
  const sameLine = parseClaudeUsageJson(sameLinePayload, now)
  assert.equal(sameLine.session?.usedPercent, 40)
  assert.equal(sameLine.session?.resetsAt, null)
  assert.equal(sameLine.weekly?.usedPercent, 80)
  assert.equal(sameLine.weekly?.resetsAt, Date.UTC(2026, 10, 23, 9, 0, 0))
})

test('Orca 1.4.324 (#83207, #83033, #83697): probeClaudeUsage strips external-auth and cloud provider env switches for managed profiles', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oah-claude-cloud-env-'))
  const vars = [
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
  const saved = Object.fromEntries(vars.map((k) => [k, process.env[k]]))
  try {
    const bin = join(dir, 'claude')
    const seen = join(dir, 'seen')
    writeFileSync(
      bin,
      [
        '#!/bin/sh',
        `printf '%s' "${vars.map((k) => `\${${k}:-none}`).join('|')}" > '${seen}'`,
        `printf '%s' '{"num_turns":0,"total_cost_usd":0,"result":"Current session: 10% used"}'`,
        ''
      ].join('\n'),
      { mode: 0o755 }
    )
    for (const k of vars) process.env[k] = '1'
    const usage = await probeClaudeUsage({ claudeBin: bin, configDir: '/accounts/work', now: () => 1_790_000_000_000 })
    assert.equal(usage.known, true)
    assert.equal(readFileSync(seen, 'utf8'), vars.map(() => 'none').join('|'))
  } finally {
    for (const k of vars) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Orca 1.4.328 (#94763): parseAntigravityQuota picks the spent 3P window that resets last', () => {
  const quota = parseAntigravityQuota(
    {
      groups: [
        {
          buckets: [
            { bucketId: 'gemini-5h', remainingFraction: 0.8, resetTime: '2026-12-30T15:00:00Z' },
            { bucketId: 'gemini-weekly', remainingFraction: 0.7, resetTime: '2027-01-04T00:00:00Z' },
            { bucketId: '3p-5h', remainingFraction: 0, resetTime: '2026-12-30T18:00:00Z' },
            { bucketId: '3p-weekly', remainingFraction: 0, resetTime: '2026-12-30T14:00:00Z' }
          ]
        }
      ]
    },
    Date.parse('2026-12-30T12:00:00Z')
  )
  assert.equal(quota.model?.name, 'Claude and GPT 5h')
  assert.equal(quota.model?.resetsAt, Date.parse('2026-12-30T18:00:00Z'))
})

test('Orca 1.4.328 (#94617): classifyClaudeOAuthHttpError distinguishes 403 oauth_not_allowed_for_organization from stale-token', async () => {
  const now = 1_790_000_000_000
  const noPlanRes = new Response(
    JSON.stringify({
      error: {
        type: 'permission_error',
        message: 'OAuth is not allowed for this organization.',
        details: { error_code: 'oauth_not_allowed_for_organization' }
      }
    }),
    { status: 403, headers: { 'Content-Type': 'application/json' } }
  )
  const noPlan = await classifyClaudeOAuthHttpError(noPlanRes, now)
  assert.equal(noPlan.known, false)
  assert.equal(noPlan.reason, 'no-subscription')
  assert.equal(noPlan.planRefusedAt, now)

  const generic403 = new Response(JSON.stringify({ error: { message: 'Forbidden' } }), { status: 403 })
  assert.equal((await classifyClaudeOAuthHttpError(generic403, now)).reason, 'stale-token')
})

test('Orca 1.4.330 (#102246, #103323): parseAntigravityQuota preserves disabled 5h bucket when sibling weekly is spent, drops it otherwise, and keeps sub-100 below 100', () => {
  const now = Date.parse('2027-01-02T12:00:00Z')
  const geminiReset = '2027-01-06T00:00:00Z'
  const thirdPartyReset = '2027-01-05T12:00:00Z'
  const spent = parseAntigravityQuota(
    {
      groups: [
        {
          buckets: [
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0, resetTime: geminiReset, disabled: false },
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 1, resetTime: '1970-01-01T00:00:00Z', disabled: true }
          ]
        },
        {
          buckets: [
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0, resetTime: thirdPartyReset, disabled: false },
            { bucketId: '3p-5h', window: '5h', disabled: true }
          ]
        }
      ]
    },
    now
  )
  assert.deepEqual(spent.session, { usedPercent: 100, resetsAt: Date.parse(geminiReset) })
  assert.deepEqual(spent.weekly, { usedPercent: 100, resetsAt: Date.parse(geminiReset) })
  assert.equal(spent.model?.name, 'Claude and GPT weekly')
  assert.equal(spent.model?.usedPercent, 100)
  assert.equal(spent.model?.resetsAt, Date.parse(thirdPartyReset))

  // When weekly is not exhausted, a disabled 5h bucket is dropped (never invents 0 % room).
  const notSpent = parseAntigravityQuota(
    {
      groups: [
        {
          buckets: [
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.4, resetTime: geminiReset },
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 1, resetTime: '1970-01-01T00:00:00Z', disabled: true }
          ]
        }
      ]
    },
    now
  )
  assert.equal(notSpent.session, undefined)
  assert.equal(notSpent.weekly?.usedPercent, 60)

  // #103323: tiny remainingFraction > 0 never promotes usedPercent to 100.
  const nearlySpent = parseAntigravityQuota(
    {
      groups: [
        {
          buckets: [{ bucketId: 'gemini-5h', remainingFraction: 0.00001, resetTime: geminiReset }]
        }
      ]
    },
    now
  )
  assert.ok(nearlySpent.session && nearlySpent.session.usedPercent < 100)
  assert.equal(nearlySpent.session?.usedPercent, 99.99)
})
