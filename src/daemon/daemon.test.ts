// Tests for `FileStore` and `OahDaemon` (Unix socket JSON-RPC, subscriptions, host bridge).
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { OahClient } from '../cli/client.ts'
import { Rotator, type Cli, type HostLike } from '../core/engine.ts'
import { memoryFiles } from '../core/statusline-files.ts'
import { DEFAULT_CONFIG } from '../core/types.ts'
import { VERSION } from '../core/version.ts'
import { createLineParser, encodeMessage, type WireMessage } from './ipc.ts'
import { OahDaemon } from './server.ts'
import { FileStore } from './store.ts'

function fakeHost(): HostLike {
  return {
    async call(method: string) {
      if (method === 'agents.list') return { agents: [] }
      if (method === 'workspace.list') return { workspaces: [] }
      if (method === 'workspace.getFocused') return { workspace: null }
      if (method === 'project.list') return { projects: [] }
      return {}
    }
  }
}

function fakeCli(accounts: Record<string, any> = {}): Cli {
  const selected: string[] = []
  return {
    async listAccounts() {
      return {
        claude: {
          activeAccountId: 'a1',
          accounts: [
            { id: 'a1', email: 'work@example.com', rateLimits: { claude: { session: { usedPercent: 20, resetsAt: null }, weekly: { usedPercent: 10, resetsAt: null } } } },
            { id: 'a2', email: 'personal@example.com', rateLimits: { claude: { session: { usedPercent: 5, resetsAt: null }, weekly: { usedPercent: 5, resetsAt: null } } } }
          ]
        },
        ...accounts
      }
    },
    async select(provider, accountId) {
      selected.push(`${provider}:${accountId}`)
    },
    async closeTerminal() {},
    async sendText() {},
    async git() {
      return ''
    },
    async activeTerminals() {
      return []
    },
    async visibleTerminals() {
      return []
    },
    async draft() {
      return ''
    }
  }
}

test('direct quota still updates a known profile while Orca account listing is unavailable', async () => {
  const cli = fakeCli({
    codex: { activeAccountId: 'c1', accounts: [{ id: 'c1' }] },
    rateLimits: { claude: { status: 'ok', session: { usedPercent: 50, resetsAt: null } } }
  })
  const listAccounts = cli.listAccounts
  let lastOrcaOptions: Parameters<Cli['listAccounts']>[1]
  let forceProviderChecks = false
  let offline = false
  let now = 1_790_000_000_000
  cli.listAccounts = async (...args) => {
    lastOrcaOptions = args[1]
    if (offline) throw new Error('offline')
    return listAccounts(...args)
  }
  const rotator = new Rotator({
    cli,
    host: fakeHost(),
    now: () => now,
    sleep: async () => {},
    loadState: async () => null,
    saveState: async () => {},
    config: async () => ({ ...DEFAULT_CONFIG, quotaLinks: ['codex:c1'] }),
    log: () => {},
    notify: async () => {},
    publish: () => {},
    loadUsage: async () => null,
    saveUsage: async () => {},
    readLive: async () => null,
    loadSamples: async () => null,
    saveSamples: async () => {},
    refreshProfileQuota: async (profiles, seats, force) => {
      forceProviderChecks = force
      assert.equal(profiles.codex.accounts[0].id, 'c1')
      assert.deepEqual(seats.map((seat) => seat.key), ['codex:c1'])
      seats.find((seat) => seat.key === 'codex:c1')!.usage = {
        known: true,
        source: 'live',
        origin: 'codex-profile',
        updatedAt: now,
        session: { usedPercent: offline ? 60 : 20, resetsAt: now + 3600_000 }
      }
    }
  })
  await rotator.init()
  await rotator.accounts(true, true, true)
  // Orca first, stale only, within its throttles: never a forced refresh.
  assert.deepEqual(lastOrcaOptions, { refreshStaleUsage: true })
  assert.equal(forceProviderChecks, true)
  offline = true
  now += 60_000
  await rotator.accounts(true, true)
  assert.deepEqual(lastOrcaOptions, { refreshStaleUsage: true })
  assert.equal(forceProviderChecks, false)
  // Direct checks run in the background: their answer arrives after the read.
  await rotator.directChecksSettled()
  const snapshot = rotator.snapshot()
  assert.equal(snapshot.error, 'orca account list failed: offline')
  const direct = snapshot.seats.find((seat) => seat.key === 'codex:c1')!.usage
  assert.deepEqual([direct.source, direct.origin, direct.session?.usedPercent], ['live', 'codex-profile', 60])
  assert.equal(snapshot.seats.find((seat) => seat.key === 'claude:a1')?.usage.source, 'cached')
})

test('FileStore persists config, state, and enforces 0700/0600 permissions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oah-store-'))
  try {
    const store = new FileStore(join(dir, 'oah'))
    const initial = store.loadConfig()
    assert.equal(initial.mode, 'smart')
    assert.equal(initial.services.claude, true)

    store.setSetting('timing', 'at-limit')
    store.setSetting('service_codex', false)
    assert.deepEqual(store.autoLinkQuota(['codex:test-account']), ['codex:test-account'])

    // Re-read from disk with a fresh FileStore instance
    const reloaded = new FileStore(join(dir, 'oah'))
    const cfg = reloaded.loadConfig()
    assert.equal(cfg.runningSessions, 'limit')
    assert.equal(cfg.services.codex, false)
    assert.deepEqual(cfg.quotaLinks, ['codex:test-account'])
    // Automatic linking links only what is new.
    assert.deepEqual(reloaded.autoLinkQuota(['codex:test-account', 'claude:a1']), ['claude:a1'])
    assert.deepEqual(reloaded.autoLinkQuota(['claude:a1']), [])
    assert.deepEqual(new FileStore(join(dir, 'oah')).loadConfig().quotaLinks, ['claude:a1', 'codex:test-account'])
    assert.equal(cfg.services.claude, true)
    assert.equal(statSync(reloaded.home).mode & 0o777, 0o700)
    assert.equal(statSync(reloaded.configPath).mode & 0o777, 0o600)

    assert.throws(() => reloaded.setSetting('nonexistent_key', 1), /Unknown setting/)
    assert.throws(() => reloaded.setSetting('timing', 'invalid'), /Invalid value/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('OahDaemon serves ping, snapshot, pause, settings, service toggles, and subscriptions over Unix socket', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oah-daemon-'))
  const daemon = new OahDaemon({
    home: dir,
    host: fakeHost(),
    cli: fakeCli(),
    files: memoryFiles('/home/test'),
    background: false
  })
  try {
    await daemon.start()
    const client = new OahClient(dir, daemon.sockPath)

    const ping = await client.ping()
    assert.ok(ping)
    assert.equal(ping!.version, VERSION)
    assert.equal(ping!.bridgeConnected, false)

    const snap = await client.call('snapshot', { refresh: true })
    assert.equal(snap.paused, false)
    assert.equal(snap.seats.length, 2)
    assert.equal(snap.seats[0].label, 'work@example.com')

    // Subscribe to push events on a separate socket
    const received: WireMessage[] = []
    const sub = createConnection(daemon.sockPath)
    sub.setEncoding('utf8')
    const parse = createLineParser((m) => received.push(m))
    sub.on('data', (c) => parse(c.toString('utf8')))
    await new Promise<void>((resolve) => sub.on('connect', () => resolve()))
    sub.write(encodeMessage({ type: 'req', id: 's1', method: 'subscribe', params: {} }))
    await new Promise((r) => setTimeout(r, 40))

    // Pause -> triggers snapshot push event
    await client.call('pause', { paused: true })
    await new Promise((r) => setTimeout(r, 40))
    const pausedSnap = await client.call('snapshot', {})
    assert.equal(pausedSnap.paused, true)
    assert.ok(received.some((m) => m.type === 'event' && m.event === 'snapshot'))

    // Settings update
    const updated = await client.call('settings', { key: 'timing', value: 'at-limit' })
    assert.equal(updated.timing, 'at-limit')
    assert.ok(received.some((m) => m.type === 'event' && m.event === 'settings'))

    // Service toggle
    const svc = await client.call('setService', { provider: 'claude', enabled: false })
    assert.equal(svc.services.claude, false)

    sub.destroy()
  } finally {
    await daemon.stop()
    assert.equal(existsSync(daemon.sockPath), false)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('FileStore: held-out accounts are kept by seat key, each once, and only while held', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oah-held-'))
  try {
    const store = new FileStore(join(dir, 'oah'))
    assert.deepEqual(store.loadConfig().heldOut, [])
    assert.deepEqual(store.setHeldOut('claude:b', true), ['claude:b'])
    assert.deepEqual(store.setHeldOut('claude:a', true), ['claude:a', 'claude:b'])
    assert.deepEqual(store.setHeldOut('claude:a', true), ['claude:a', 'claude:b'])
    // Kept beside the settings, which it leaves alone; a fresh store reads it.
    store.setSetting('timing', 'at-limit')
    const reloaded = new FileStore(join(dir, 'oah'))
    assert.deepEqual(reloaded.loadConfig().heldOut, ['claude:a', 'claude:b'])
    assert.equal(reloaded.loadConfig().runningSessions, 'limit')
    assert.deepEqual(reloaded.setHeldOut('claude:b', false), ['claude:a'])
    assert.deepEqual(new FileStore(join(dir, 'oah')).getHeldOut(), ['claude:a'])
    // It is not a setting: `oah config set` does not take it.
    assert.throws(() => reloaded.setSetting('heldOut', 'claude:a'), /Unknown setting/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('held out of rotation: `hold` keeps it in config.json, the snapshot and `active` say so, and export and import carry it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oah-hold-'))
  const daemon = new OahDaemon({ home: dir, host: fakeHost(), cli: fakeCli(), files: memoryFiles('/home/test'), background: false })
  try {
    await daemon.start()
    const client = new OahClient(dir, daemon.sockPath)
    await client.call('snapshot', { refresh: true })
    const heldSeats = async () => (await client.call('snapshot', {})).seats.filter((s: { heldOut?: boolean }) => s.heldOut).map((s: { key: string }) => s.key)
    assert.deepEqual(await heldSeats(), [])
    assert.deepEqual(await client.call('hold', { target: { seatKey: 'claude:a2' }, held: true }), { heldOut: ['claude:a2'] })
    assert.deepEqual(await heldSeats(), ['claude:a2'])
    assert.deepEqual(new FileStore(dir).loadConfig().heldOut, ['claude:a2'])
    // An account that is not listed cannot be held out; any key can be put back.
    await assert.rejects(() => client.call('hold', { target: { seatKey: 'claude:nobody' }, held: true }), /Unknown account claude:nobody/)
    assert.deepEqual(await client.call('hold', { target: { seatKey: 'claude:nobody' }, held: false }), { heldOut: ['claude:a2'] })
    // The account new sessions start on can be held out too, and `oah active` says so.
    await client.call('hold', { target: { seatKey: 'claude:a1' }, held: true })
    assert.deepEqual((await client.call('active', {})).active.map((a: { key: string; heldOut?: boolean }) => [a.key, a.heldOut]), [['claude:a1', true]])
    await client.call('hold', { target: { seatKey: 'claude:a1' }, held: false })
    // Export and import carry it.
    const exported = await client.call('sync.export', {})
    assert.deepEqual(exported.settings.heldOut, ['claude:a2'])
    assert.deepEqual(await client.call('hold', { target: { seatKey: 'claude:a2' }, held: false }), { heldOut: [] })
    assert.deepEqual(await heldSeats(), [])
    await client.call('sync.import', { config: exported })
    assert.deepEqual(new FileStore(dir).loadConfig().heldOut, ['claude:a2'])
    assert.deepEqual(await heldSeats(), ['claude:a2'])
  } finally {
    await daemon.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('OahDaemon routes host.call requests to a registered Orca plugin bridge', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oah-bridge-'))
  const daemon = new OahDaemon({
    home: dir,
    cli: fakeCli(),
    files: memoryFiles('/home/test'),
    background: false
  })
  try {
    await daemon.start()
    const client = new OahClient(dir, daemon.sockPath)

    // Register a mock plugin bridge over Unix socket
    const bridge = createConnection(daemon.sockPath)
    bridge.setEncoding('utf8')
    const bridgeCalls: string[] = []
    const parse = createLineParser((msg: WireMessage) => {
      if (msg.type === 'req' && msg.method === 'host.call') {
        const p = msg.params as { method: string; params?: unknown }
        bridgeCalls.push(p.method)
        bridge.write(encodeMessage({ type: 'res', id: msg.id, ok: true, result: { bridged: true, method: p.method } }))
      }
    })
    bridge.on('data', (c) => parse(c.toString('utf8')))
    await new Promise<void>((resolve) => bridge.on('connect', () => resolve()))
    bridge.write(encodeMessage({ type: 'req', id: 'reg1', method: 'bridge.register', params: {} }))
    await new Promise((r) => setTimeout(r, 50))

    const ping = await client.ping()
    assert.equal(ping?.bridgeConnected, true)

    const res = await daemon.transport.call('agent.resume', { sessionId: 'sess-1' })
    assert.deepEqual(res, { bridged: true, method: 'agent.resume' })
    assert.deepEqual(bridgeCalls, ['agent.resume'])

    bridge.destroy()
    await new Promise((r) => setTimeout(r, 50))
    const pingAfter = await client.ping()
    assert.equal(pingAfter?.bridgeConnected, false)
  } finally {
    await daemon.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('OahDaemon falls back to the previous bridge when a temporary second bridge disconnects', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oah-bridge-fallback-'))
  const daemon = new OahDaemon({
    home: dir,
    cli: fakeCli(),
    files: memoryFiles('/home/test'),
    background: false
  })
  try {
    await daemon.start()
    const client = new OahClient(dir, daemon.sockPath)

    const connectMock = async (tag: string) => {
      const sock = createConnection(daemon.sockPath)
      sock.setEncoding('utf8')
      const parse = createLineParser((msg: WireMessage) => {
        if (msg.type === 'req' && msg.method === 'host.call') {
          const p = msg.params as { method: string }
          sock.write(encodeMessage({ type: 'res', id: msg.id, ok: true, result: { from: tag, method: p.method } }))
        }
      })
      sock.on('data', (c) => parse(c.toString('utf8')))
      await new Promise<void>((resolve) => sock.on('connect', () => resolve()))
      sock.write(encodeMessage({ type: 'req', id: `reg-${tag}`, method: 'bridge.register', params: {} }))
      await new Promise((r) => setTimeout(r, 40))
      return sock
    }

    const first = await connectMock('primary')
    const second = await connectMock('temp')

    assert.deepEqual(await daemon.transport.call('agents.list'), { from: 'temp', method: 'agents.list' })

    second.destroy()
    await new Promise((r) => setTimeout(r, 50))
    assert.equal((await client.ping())?.bridgeConnected, true)
    assert.deepEqual(await daemon.transport.call('agents.list'), { from: 'primary', method: 'agents.list' })

    first.destroy()
    await new Promise((r) => setTimeout(r, 50))
    assert.equal((await client.ping())?.bridgeConnected, false)
  } finally {
    await daemon.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('accounts a direct check can serve are turned on automatically and checked in the same read', async () => {
  const cli = fakeCli({
    codex: { activeAccountId: 'c1', accounts: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }] },
    rateLimits: { claude: { status: 'ok', session: { usedPercent: 50, resetsAt: null } } }
  })
  let links: string[] = []
  const checked: string[][] = []
  const rotator = new Rotator({
    cli,
    host: fakeHost(),
    now: () => 1_790_000_000_000,
    sleep: async () => {},
    loadState: async () => null,
    saveState: async () => {},
    config: async () => ({ ...DEFAULT_CONFIG, quotaLinks: links }),
    log: () => {},
    notify: async () => {},
    publish: () => {},
    loadUsage: async () => null,
    saveUsage: async () => {},
    readLive: async () => null,
    loadSamples: async () => null,
    saveSamples: async () => {},
    // Only c1 has a sign-in a check can use.
    quotaStatus: (_accounts, seats) => {
      const added = seats.filter((s) => s.key === 'codex:c1' && !links.includes(s.key)).map((s) => s.key)
      links = [...links, ...added]
      return { added }
    },
    refreshProfileQuota: async (_profiles, seats) => {
      checked.push(seats.map((s) => s.key))
    }
  })
  await rotator.init()
  await rotator.accounts(true)
  assert.deepEqual(links, ['codex:c1'])
  assert.deepEqual(checked.at(-1), ['codex:c1'])
  const snap = rotator.snapshot()
  assert.equal(snap.seats.find((s) => s.key === 'codex:c1')?.quotaLinked, true)
  assert.equal(snap.seats.find((s) => s.key === 'codex:c2')?.quotaLinked, undefined)
})

test('with Live quota off no direct check is made and nothing is turned on; a direct check asked for says why', async () => {
  const cli = fakeCli({
    codex: { activeAccountId: 'c1', accounts: [{ id: 'c1' }] },
    rateLimits: { claude: { status: 'ok', session: { usedPercent: 50, resetsAt: null } } }
  })
  const calls: string[] = []
  const rotator = new Rotator({
    cli,
    host: fakeHost(),
    now: () => 1_790_000_000_000,
    sleep: async () => {},
    loadState: async () => null,
    saveState: async () => {},
    config: async () => ({ ...DEFAULT_CONFIG, quotaLinks: ['codex:c1'], directQuota: false }),
    log: () => {},
    notify: async () => {},
    publish: () => {},
    loadUsage: async () => null,
    saveUsage: async () => {},
    readLive: async () => null,
    loadSamples: async () => null,
    saveSamples: async () => {},
    quotaStatus: () => {
      calls.push('status')
      return { added: [] }
    },
    refreshProfileQuota: async () => {
      calls.push('check')
    }
  })
  await rotator.init()
  await rotator.accounts(true, true)
  assert.deepEqual(calls, [])
  assert.equal(rotator.snapshot().seats.find((s) => s.key === 'codex:c1')?.quotaLinked, undefined)
  const refused = await rotator.accounts(true, true, true).then(() => '', (error: Error) => error.message)
  assert.match(refused, /Live quota is off in Settings/)
})

test('Live quota fills the gaps: an account Orca read recently is not asked directly; one Orca has no recent reading of is', async () => {
  let now = 1_790_000_000_000
  const cli = fakeCli({
    codex: { activeAccountId: 'c1', accounts: [{ id: 'c1' }, { id: 'c2' }] },
    rateLimits: { codex: { status: 'ok', updatedAt: now - 60_000, session: { usedPercent: 10, resetsAt: null } } }
  })
  const asked: string[][] = []
  const rotator = new Rotator({
    cli,
    host: fakeHost(),
    now: () => now,
    sleep: async () => {},
    loadState: async () => null,
    saveState: async () => {},
    config: async () => ({ ...DEFAULT_CONFIG, quotaLinks: ['codex:c1', 'codex:c2'] }),
    log: () => {},
    notify: async () => {},
    publish: () => {},
    loadUsage: async () => null,
    saveUsage: async () => {},
    readLive: async () => null,
    loadSamples: async () => null,
    saveSamples: async () => {},
    refreshProfileQuota: async (_profiles, seats) => {
      asked.push(seats.map((s) => s.key))
    }
  })
  await rotator.init()
  await rotator.accounts(true)
  // c1 is in use and Orca read it a minute ago; c2 is not in use and Orca has nothing for it.
  assert.deepEqual(asked.at(-1), ['codex:c2'])
  // Eleven minutes on, Orca's reading of c1 is older than the check interval: both are gaps.
  now += 11 * 60_000
  await rotator.accounts(true)
  assert.deepEqual(asked.at(-1), ['codex:c1', 'codex:c2'])
})

test('Live quota checks run beside the account read: a slow provider never holds the read up, and its answer shows when it comes', async () => {
  let now = 1_790_000_000_000
  const cli = fakeCli({ codex: { activeAccountId: 'c1', accounts: [{ id: 'c1' }, { id: 'c2' }] }, rateLimits: {} })
  let release!: () => void
  const slow = new Promise<void>((resolve) => (release = resolve))
  const published: unknown[] = []
  const rotator = new Rotator({
    cli,
    host: fakeHost(),
    now: () => now,
    sleep: async () => {},
    loadState: async () => null,
    saveState: async () => {},
    config: async () => ({ ...DEFAULT_CONFIG, quotaLinks: ['codex:c2'] }),
    log: () => {},
    notify: async () => {},
    publish: (snap) => published.push(snap),
    loadUsage: async () => null,
    saveUsage: async () => {},
    readLive: async () => null,
    loadSamples: async () => null,
    saveSamples: async () => {},
    refreshProfileQuota: async (_profiles, seats) => {
      await slow
      const seat = seats.find((s) => s.key === 'codex:c2')!
      seat.usage = { known: true, source: 'live', origin: 'codex-profile', updatedAt: now, session: { usedPercent: 30, resetsAt: null } }
    }
  })
  await rotator.init()
  // The read answers while the check still waits on the provider.
  await rotator.accounts(true)
  assert.equal(rotator.snapshot().seats.find((s) => s.key === 'codex:c2')?.usage.known, false)
  const before = published.length
  release()
  await rotator.directChecksSettled()
  const c2 = rotator.snapshot().seats.find((s) => s.key === 'codex:c2')!.usage
  assert.deepEqual([c2.known, c2.source, c2.session?.usedPercent], [true, 'live', 30])
  assert.ok(published.length > before, 'the answer is published')
})

test('an account read that fails is not taken for a fresh one: the next read asks Orca again', async () => {
  let now = 1_790_000_000_000
  let offline = false
  let asked = 0
  const cli = fakeCli({ codex: { activeAccountId: 'c1', accounts: [{ id: 'c1' }] }, rateLimits: {} })
  const listAccounts = cli.listAccounts
  cli.listAccounts = async (...args) => {
    asked++
    if (offline) throw new Error('offline')
    return listAccounts(...args)
  }
  const rotator = new Rotator({
    cli,
    host: fakeHost(),
    now: () => now,
    sleep: async () => {},
    loadState: async () => null,
    saveState: async () => {},
    config: async () => ({ ...DEFAULT_CONFIG, quotaLinks: ['codex:c1'] }),
    log: () => {},
    notify: async () => {},
    publish: () => {},
    loadUsage: async () => null,
    saveUsage: async () => {},
    readLive: async () => null,
    loadSamples: async () => null,
    saveSamples: async () => {},
    refreshProfileQuota: async () => {}
  })
  await rotator.init()
  await rotator.accounts(true)
  offline = true
  now += 1000
  await rotator.accounts(true)
  assert.equal(rotator.snapshot().error, 'orca account list failed: offline')
  // A read within the poll interval, not forced: it asks Orca again rather than keep the failure.
  offline = false
  const before = asked
  now += 1000
  await rotator.accounts()
  assert.equal(asked, before + 1)
  assert.equal(rotator.snapshot().error, undefined)
})

test('OrcaTransport agents.list without a bridge: no workspace lists every one, chats are left out, and a missing time is now', async () => {
  const { writeFileSync, readFileSync, chmodSync } = await import('node:fs')
  const { OrcaTransport } = await import('./orca-transport.ts')
  const dir = mkdtempSync(join(tmpdir(), 'oah-transport-'))
  try {
    // A stand-in `orca` that records its arguments and answers like the real CLI.
    const cli = join(dir, 'orca')
    const calls = join(dir, 'calls.txt')
    writeFileSync(
      cli,
      `#!/bin/sh
echo "$@" >> '${calls}'
case "$1 $2" in
  "agent list") echo '{"ok":true,"result":{"agents":[{"kind":"terminal","agent":"claude","state":"working","paneKey":"tab1:leaf1","orcaSessionId":"s1"},{"kind":"chat","agent":"claude","state":"working","paneKey":"structured-agent-session-x:y","updatedAt":5}]}}' ;;
  "terminal list") echo '{"ok":true,"result":{"terminals":[{"handle":"term_1","tabId":"tab1","leafId":"leaf1"}]}}' ;;
  *) echo '{"ok":true,"result":{}}' ;;
esac
`
    )
    chmodSync(cli, 0o755)
    const transport = new OrcaTransport(() => cli, () => undefined)
    const before = Date.now()
    const { agents } = await transport.call('agents.list')
    // (`--worktree active` would go by the daemon's own folder and never match.)
    const lines = readFileSync(calls, 'utf8').trim().split('\n')
    assert.ok(lines.every((l) => !l.includes('--worktree')), lines.join(' | '))
    assert.equal(agents.length, 1)
    assert.equal(agents[0].terminalId, 'term_1')
    assert.ok(agents[0].stateStartedAt >= before, String(agents[0].stateStartedAt))
    // With a workspace, both listings are scoped to it.
    await transport.call('agents.list', { workspaceId: 'w1' })
    const scoped = readFileSync(calls, 'utf8').trim().split('\n').slice(lines.length)
    assert.ok(scoped.length === 2 && scoped.every((l) => l.includes('--worktree id:w1')), scoped.join(' | '))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
