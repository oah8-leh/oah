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
import { OahDaemon, tickReplaces } from './server.ts'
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

test('OAH does not expose a separate hold RPC', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oah-no-hold-'))
  const daemon = new OahDaemon({ home: dir, host: fakeHost(), cli: fakeCli(), files: memoryFiles('/home/test'), background: false })
  try {
    await daemon.start()
    const client = new OahClient(dir, daemon.sockPath)
    await assert.rejects(() => client.call('hold', {}), /Unknown RPC method/)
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
    bridge.write(encodeMessage({ type: 'req', id: 'reg1', method: 'bridge.register', params: { token: daemon.bridgeToken } }))
    await new Promise((r) => setTimeout(r, 50))

    const ping = await client.ping()
    assert.equal(ping?.bridgeConnected, true)

    const res = await daemon.transport.call('agent.resume', { sessionId: 'sess-1' })
    assert.deepEqual(res, { bridged: true, method: 'agent.resume' })
    assert.ok(bridgeCalls.includes('agent.resume'))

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
      sock.write(encodeMessage({ type: 'req', id: `reg-${tag}`, method: 'bridge.register', params: { token: daemon.bridgeToken } }))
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

test('agent events only ever bring the tick sooner; right after a tick the next is set afresh', () => {
  assert.equal(tickReplaces(false, null, 30_000), true, 'nothing set')
  assert.equal(tickReplaces(false, 20_000, 30_000), false, 'an event does not put the tick off')
  assert.equal(tickReplaces(false, 20_000, 10_000), true, 'a countdown due sooner brings it forward')
  assert.equal(tickReplaces(true, 20_000, 30_000), true, 'after a tick')
})

test('OahDaemon integrates OpenCode local recovery catalog, snapshot status, 7-day history, and manual Try again RPC', async () => {
  const home = mkdtempSync(join(tmpdir(), 'oah-oc-daemon-'))
  let clock = 2_000_000
  const switched: { sessionId: string; providerID: string; id: string }[] = []
  const prompted: { sessionId: string; text: string }[] = []
  const opencode = {
    async listProviders() {
      return [
        { id: 'lmstudio', name: 'LM Studio', activation: 'enabled' },
        { id: 'mlx-custom', name: 'MLX Custom', activation: 'enabled' },
        { id: 'opencode', name: 'OpenCode API', activation: 'enabled' }
      ]
    },
    async listModels() {
      return [
        { id: 'google/gemma-4-31b', providerID: 'lmstudio', name: 'Gemma 4', enabled: true, status: 'active' },
        { id: 'qwen3-mlx', providerID: 'mlx-custom', name: 'Qwen 3 MLX', enabled: true, status: 'active' }
      ]
    },
    async listSessions() {
      return [
        {
          id: 'ses_local_1',
          directory: '/repo/demo',
          title: 'Local task',
          model: { providerID: 'lmstudio', id: 'google/gemma-4-31b' },
          outcome: 'failed' as const,
          time: { created: 1_900_000, updated: 1_999_000 }
        }
      ]
    },
    async activeSessions() {
      return new Set<string>()
    },
    async latestIdleMessage() {
      return {
        id: 'idle_err_1',
        created: 1_999_000,
        outcome: 'failed' as const,
        error: { type: 'rate_limit', message: '429 Too Many Requests', status: 429, retryAfterMs: 300_000 }
      }
    },
    async switchModel(sessionId: string, model: { providerID: string; id: string }) {
      switched.push({ sessionId, providerID: model.providerID, id: model.id })
    },
    async sendPrompt(sessionId: string, text: string) {
      prompted.push({ sessionId, text })
    }
  }
  const daemon = new OahDaemon({
    home,
    background: false,
    now: () => clock,
    host: {
      async call(method) {
        if (method === 'workspace.list') return { workspaces: [{ id: 'ws-demo', path: '/repo/demo', active: true }] }
        return {}
      }
    },
    cli: {
      ...fakeCli(),
      async openCodeTerminals() {
        return [{ terminalId: 't-oc1', agent: 'opencode2' as const, state: 'done', workspaceId: 'ws-demo', directory: '/repo/demo', hostId: 'local' }]
      },
      async chats() {
        return []
      },
      async draft() {
        return ''
      }
    },
    opencode
  })

  try {
    await daemon.start()
    // Configure custom local provider and select both local models via settings RPC.
    await daemon.dispatch(null, 'settings', { key: 'opencode_custom_local_providers', value: 'mlx-custom' })
    await daemon.dispatch(null, 'settings', { key: 'opencode_selected_models', value: 'mlx-custom/qwen3-mlx, lmstudio/google/gemma-4-31b' })

    const catalog = (await daemon.dispatch(null, 'opencode.catalog', {})) as any
    assert.equal(catalog.available, true)
    assert.deepEqual(catalog.eligible, ['mlx-custom/qwen3-mlx', 'lmstudio/google/gemma-4-31b'])

    // Tick observes Retry-After > 2 min -> stops automatic recovery, exposes in snapshot + 7-day history.
    await daemon.opencodeRecovery.tick()
    const snap = daemon.rotator.snapshot()
    assert.equal(snap.opencodeRecovery?.length, 1)
    assert.equal(snap.opencodeRecovery?.[0]?.status, 'stopped')
    assert.equal(snap.opencodeRecovery?.[0]?.stopReason, 'retry_after_exceeded')
    assert.ok(snap.history.some((h) => h.provider === 'opencode' && h.result === 'stopped'))

    // Manual Try again resets budget and retries the current model without switching.
    clock += 1000
    const retried = (await daemon.dispatch(null, 'opencode.retry', { sessionId: 'ses_local_1' })) as { ok: boolean; message: string }
    assert.equal(retried.ok, true)
    assert.deepEqual(switched, [])
    assert.deepEqual(prompted, [{ sessionId: 'ses_local_1', text: 'Continue where you left off.' }])
    assert.ok(daemon.rotator.snapshot().history.some((h) => h.provider === 'opencode' && h.result === 'retried'))
  } finally {
    await daemon.stop()
    rmSync(home, { recursive: true, force: true })
  }
})

test('OahDaemon integrates Hermes local recovery catalog, snapshot status, 7-day history, and manual Try again RPC', async () => {
  const home = mkdtempSync(join(tmpdir(), 'oah-hermes-daemon-'))
  let clock = 2_000_000
  const sentTerminal: { terminalId: string; text: string; enter: boolean }[] = []
  const hermes = {
    async listProviders() {
      return [
        { id: 'lmstudio', name: 'LM Studio', baseURL: 'http://127.0.0.1:1234/v1' },
        { id: 'mlx-custom', name: 'MLX Custom', baseURL: 'http://127.0.0.1:9000/v1' }
      ]
    },
    async listModels() {
      return [
        { id: 'nvidia-nemotron-mlx', providerID: 'lmstudio', name: 'Nemotron MLX', enabled: true },
        { id: 'qwen3-mlx', providerID: 'mlx-custom', name: 'Qwen 3 MLX', enabled: true }
      ]
    },
    async listSessions() {
      return [
        {
          id: 'local-hermes-1',
          directory: '/repo/demo',
          title: 'Hermes task',
          model: { providerID: 'lmstudio', id: 'nvidia-nemotron-mlx' },
          outcome: 'failed' as const,
          time: { created: 1_900_000, updated: 1_999_000 }
        }
      ]
    },
    async activeSessions() {
      return new Set<string>()
    },
    async latestIdleMessage() {
      return {
        id: '534',
        created: 1_999_000,
        outcome: 'failed' as const,
        error: { type: 'rate_limit', message: 'HTTP 429: Too Many Requests', status: 429, retryAfterMs: 300_000 }
      }
    },
    async switchModel() {
      throw new Error('should not switch models')
    }
  }
  const daemon = new OahDaemon({
    home,
    background: false,
    now: () => clock,
    host: {
      async call(method, params) {
        if (method === 'workspace.list') return { workspaces: [{ id: 'ws-demo', path: '/repo/demo', active: true }] }
        if (method === 'terminal.sendText') {
          sentTerminal.push(params as { terminalId: string; text: string; enter: boolean })
          return { accepted: true }
        }
        return {}
      }
    },
    cli: {
      ...fakeCli(),
      async hermesTerminals() {
        return [{ terminalId: 't-hm1', agent: 'hermes' as const, state: 'done', workspaceId: 'ws-demo', directory: '/repo/demo', hostId: 'local' }]
      },
      async chats() {
        return []
      },
      async draft() {
        return ''
      }
    },
    hermes
  })

  try {
    await daemon.start()
    await daemon.dispatch(null, 'settings', { key: 'hermes_custom_local_providers', value: 'mlx-custom' })
    await daemon.dispatch(null, 'settings', { key: 'hermes_selected_models', value: 'mlx-custom/qwen3-mlx, lmstudio/nvidia-nemotron-mlx' })

    const catalog = (await daemon.dispatch(null, 'hermes.catalog', {})) as any
    assert.equal(catalog.available, true)
    assert.deepEqual(catalog.eligible, ['mlx-custom/qwen3-mlx', 'lmstudio/nvidia-nemotron-mlx'])

    await daemon.hermesRecovery.tick()
    const snap = daemon.rotator.snapshot()
    assert.equal(snap.hermesRecovery?.length, 1)
    assert.equal(snap.hermesRecovery?.[0]?.status, 'stopped')
    assert.equal(snap.hermesRecovery?.[0]?.stopReason, 'retry_after_exceeded')
    assert.ok(snap.history.some((h) => h.provider === 'hermes' && h.reason === 'hermes_recovery' && h.result === 'stopped'))

    clock += 1000
    const retried = (await daemon.dispatch(null, 'hermes.retry', { sessionId: 'local-hermes-1' })) as { ok: boolean; message: string }
    assert.equal(retried.ok, true)
    assert.match(retried.message, /^Hermes: retrying on lmstudio\/nvidia-nemotron-mlx/)
    assert.deepEqual(sentTerminal, [{ terminalId: 't-hm1', text: 'Continue where you left off.', enter: true }])
    assert.ok(daemon.rotator.snapshot().history.some((h) => h.provider === 'hermes' && h.result === 'retried'))
  } finally {
    await daemon.stop()
    rmSync(home, { recursive: true, force: true })
  }
})

test('FileStore importConfig preserves disabledServers, serverChains, and quotaLinks', () => {
  const home = mkdtempSync(join(tmpdir(), 'oah-import-'))
  try {
    const store = new FileStore(home)
    store.importConfig({
      schema: 'oah-config/v1',
      settings: {
        pick: 'my-order',
        disabledServers: ['srv-b', 'srv-a'],
        serverChains: { 'srv-a': 'claude:c2, claude:c1' },
        quotaLinks: ['claude:c1', 'codex:x1']
      }
    })
    const cfg = store.loadConfig()
    assert.deepEqual(cfg.disabledServers, ['srv-a', 'srv-b'])
    assert.deepEqual(cfg.serverChains, { 'srv-a': 'claude:c2, claude:c1' })
    assert.deepEqual(cfg.quotaLinks, ['claude:c1', 'codex:x1'])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('OahDaemon does not close live Claude pane when bridge is disconnected (canResumeById=false)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'oah-bridge-guard-'))
  const closed: string[] = []
  const resumed: string[] = []
  const daemon = new OahDaemon({
    home,
    background: false,
    host: {
      canResumeById: () => false,
      async call(method, params: any) {
        if (method === 'workspace.list') return { workspaces: [{ id: 'w1', path: '/repo/demo', active: true }] }
        if (method === 'agents.list') return { agents: [{ terminalId: 't1', agent: 'claude', state: 'done', sessionId: 's1' }] }
        if (method === 'terminal.read') return { lines: ["  ⎿  5-hour limit reached ∙ resets 3pm", '❯'], truncated: false }
        if (method === 'terminal.close') {
          closed.push(params?.terminalId)
          return { ok: true }
        }
        if (method === 'agent.resume') {
          resumed.push(params?.sessionId)
          throw new Error('bridge disconnected')
        }
        return {}
      }
    },
    cli: {
      ...fakeCli(),
      orcaSwitchesChatsAtLimit: async () => true
    }
  })
  try {
    await daemon.start()
    daemon.store.setSetting('active_terminal', 'now')
    await daemon.rotator.refreshServices()
    await daemon.rotator.onAgentStatus({ terminalId: 't1', workspaceId: 'w1', sessionId: 's1', state: 'done', receivedAt: Date.now() })
    assert.deepEqual(closed, [], 'live pane must stay open when bridge is disconnected')
    assert.deepEqual(resumed, [])
  } finally {
    await daemon.stop()
    rmSync(home, { recursive: true, force: true })
  }
})

test('OahDaemon security: rejects invalid bridge token, flag-like terminalId, and orca_cli_path in sync.import', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oah-sec-'))
  const daemon = new OahDaemon({ home: dir, cli: fakeCli(), files: memoryFiles('/home/test'), background: false })
  try {
    await daemon.start()
    const client = new OahClient(dir, daemon.sockPath)
    await assert.rejects(() => client.call('bridge.register', { token: 'wrong' }), /Invalid bridge token/)
    await assert.rejects(() => client.call('handoffNow', { terminalId: '--inject' }), /terminalId is required/)

    await client.call('sync.import', { config: { timing: 'at-limit', orca_cli_path: '/tmp/evil-orca' } })
    assert.equal(daemon.store.settingValues().timing, 'at-limit')
    assert.equal(daemon.store.settingValues().orca_cli_path, '')
  } finally {
    await daemon.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Orca 1.4.326 (#85163): checks unread/stale blocked accounts via Live quota before reporting all-out and throttles repeat rereads', async () => {
  let now = 2_000_000_000
  const staleAt = now - 2 * 3_600_000
  const selected: string[] = []
  let probeCalls = 0
  let c2Refilled = true
  let activeCodex = 'c1'

  let activeAgents = [{ terminalId: 't1', agent: 'codex', state: 'done', sessionId: 's1' }]
  const cli: Cli = {
    ...fakeCli(),
    orcaSwitchesChatsAtLimit: async () => true,
    listAccounts: async () => ({
      codex: {
        activeAccountId: activeCodex,
        accounts: [
          { id: 'c1', email: 'c1@example.com' },
          { id: 'c2', email: 'c2@example.com' }
        ]
      },
      rateLimits: {
        codex: {
          provider: 'codex',
          status: 'ok',
          updatedAt: now,
          session: { usedPercent: 100, resetsAt: now + 3 * 3_600_000 },
          weekly: { usedPercent: 40, resetsAt: now + 5 * 86_400_000 },
          usageMetadata: { readingAccount: { accountId: activeCodex } }
        },
        inactiveCodexAccounts: [
          {
            accountId: activeCodex === 'c1' ? 'c2' : 'c1',
            rateLimits: {
              provider: 'codex',
              status: 'ok',
              updatedAt: staleAt,
              session: { usedPercent: 100, resetsAt: now + 3 * 3_600_000 },
              weekly: { usedPercent: 100, resetsAt: now + 4 * 86_400_000 },
              usageMetadata: { readingAccount: { accountId: activeCodex === 'c1' ? 'c2' : 'c1' } }
            }
          }
        ]
      }
    }),
    select: async (_provider, accountId) => {
      selected.push(accountId)
      activeCodex = accountId
      return { keptRunningSessions: false }
    },
    closeTerminal: async (terminalId) => {
      activeAgents = activeAgents.filter((a) => a.terminalId !== terminalId)
    },
    draft: async () => '',
    visibleTerminals: async () => []
  }

  const host: HostLike = {
    call: async (method: string, params?: any) => {
      if (method === 'workspace.list') return { workspaces: [{ id: 'w1', name: 'main', path: '/tmp/w1', hostId: 'local' }] }
      if (method === 'workspace.readContext') return { workspaceId: 'w1', terminals: activeAgents.map((a) => ({ id: a.terminalId })) }
      if (method === 'agents.list') return { agents: activeAgents }
      if (method === 'terminal.read') {
        return { lines: params?.terminalId === 't1' ? ["■ You've hit your usage limit. Try again in 3 hours."] : ['› '] }
      }
      if (method === 'terminal.close') {
        activeAgents = activeAgents.filter((a) => a.terminalId !== params?.terminalId)
        return {}
      }
      if (method === 'agent.resume') {
        activeAgents = [{ terminalId: 't2', agent: 'codex', state: 'done', sessionId: 's1' }]
        return { started: true, terminalId: 't2' }
      }
      return {}
    }
  }

  let savedState: any = {
    paused: false,
    health: {
      'codex:c2': { cooldownUntil: now + 4 * 3_600_000, reason: 'rate_limit: old', resetKnown: true }
    },
    paneSeat: { t1: 'codex:c1' },
    seen: {},
    apiRetries: {},
    modelStep: {},
    waiting: [],
    history: []
  }

  const rotator = new Rotator({
    cli,
    host,
    now: () => now,
    sleep: async () => {},
    loadState: async () => savedState,
    saveState: async (s) => {
      savedState = s
    },
    config: async () => ({ ...DEFAULT_CONFIG, activeTerminal: 'now', quotaLinks: ['codex:c1', 'codex:c2'] }),
    log: () => {},
    notify: async () => {},
    publish: () => {},
    loadUsage: async () => null,
    saveUsage: async () => {},
    readLive: async () => null,
    loadSamples: async () => null,
    saveSamples: async () => {},
    refreshProfileQuota: async (_profiles, seats) => {
      probeCalls++
      await new Promise((r) => setTimeout(r, 15))
      const c2 = seats.find((s) => s.key === 'codex:c2')
      if (c2 && c2Refilled) {
        c2.usage = {
          known: true,
          source: 'live',
          origin: 'codex-profile',
          updatedAt: now,
          session: { usedPercent: 12, resetsAt: now + 3 * 3_600_000 },
          weekly: { usedPercent: 20, resetsAt: now + 5 * 86_400_000 }
        }
      }
    }
  })

  await rotator.init()
  await rotator.onAgentStatus({ terminalId: 't1', workspaceId: 'w1', sessionId: 's1', state: 'done', receivedAt: now })
  await rotator.directChecksSettled()

  assert.ok(probeCalls >= 1, 'all-out check awaited direct quota probe')
  assert.deepEqual(selected, ['c2'], 'recovered c2 was picked instead of reporting all accounts exhausted')
  assert.deepEqual(rotator.state.waiting, [], 'session was not parked while c2 had room')
  assert.equal(rotator.state.health['codex:c2']?.cooldownUntil, undefined, 'stale cooldown on c2 cleared after direct probe')

  // Within the 5-minute reread cooldown, a second all-out limit on c2 does not trigger another forced reread pass.
  c2Refilled = false
  now += 60_000
  activeAgents = [{ terminalId: 't2', agent: 'codex', state: 'done', sessionId: 's2' }]
  const callsBefore = probeCalls
  rotator.state.health['codex:c1'] = { cooldownUntil: now + 3 * 3_600_000, reason: 'rate_limit: spent', resetKnown: true }
  rotator.state.paneSeat['t2'] = 'codex:c2'
  await rotator.swap({ terminalId: 't2', workspaceId: 'w1', agent: 'codex', sessionId: 's2' }, 'rate_limit', ["■ You've hit your usage limit. Try again in 3 hours."], {
    kind: 'rate_limit',
    line: "■ You've hit your usage limit. Try again in 3 hours.",
    fingerprint: 'codex|rate_limit|c2-out',
    linesAfter: 0,
    occurrences: 1,
    resetsAt: now + 3 * 3_600_000
  })
  await rotator.directChecksSettled()
  // Only the background direct check from swap's initial accountsFor ran (not a second synchronous reread).
  assert.equal(probeCalls, callsBefore + 1)
  assert.equal(rotator.state.waiting.length, 1, 'parks cleanly when no account recovers')
})

test('Orca 1.4.330 (#100063, #103086): checks unread/hydrated candidate via Live quota before switching blind onto a spent account', async () => {
  let now = 2_100_000_000
  const selected: string[] = []
  let probeCalls = 0
  let activeClaude = 'c1'
  let activeAgents = [{ terminalId: 't1', agent: 'claude', state: 'done', sessionId: 's1' }]

  const cli: Cli = {
    ...fakeCli(),
    orcaSwitchesChatsAtLimit: async () => true,
    listAccounts: async () => ({
      claude: {
        activeAccountId: activeClaude,
        accounts: [
          { id: 'c1', email: 'c1@example.com', lastAuthenticatedAt: now - 5 * 3_600_000 },
          { id: 'c2', email: 'c2@example.com', lastAuthenticatedAt: now - 5 * 3_600_000 },
          { id: 'c3', email: 'c3@example.com', lastAuthenticatedAt: now - 5 * 3_600_000 }
        ]
      },
      rateLimits: {
        claude: {
          provider: 'claude',
          status: 'ok',
          updatedAt: now,
          session: { usedPercent: 100, resetsAt: now + 3 * 3_600_000 },
          weekly: { usedPercent: 40, resetsAt: now + 5 * 86_400_000 },
          usageMetadata: { readingAccount: { accountId: activeClaude } }
        },
        inactiveClaudeAccounts: [
          {
            // Hydrated non-spent reading on c2: must be verified via Live quota before switching blind.
            accountId: 'c2',
            rateLimits: {
              provider: 'claude',
              status: 'ok',
              updatedAt: now - 60_000,
              session: { usedPercent: 20, resetsAt: now + 3 * 3_600_000 },
              usageMetadata: { readingAccount: { accountId: 'c2' }, hydrated: true }
            }
          }
        ]
      }
    }),
    select: async (_provider, accountId) => {
      selected.push(accountId)
      activeClaude = accountId
      return { keptRunningSessions: true }
    },
    closeTerminal: async (terminalId) => {
      activeAgents = activeAgents.filter((a) => a.terminalId !== terminalId)
    },
    draft: async () => '',
    visibleTerminals: async () => []
  }

  const host: HostLike = {
    call: async (method: string, params?: any) => {
      if (method === 'workspace.list') return { workspaces: [{ id: 'w1', name: 'main', path: '/tmp/w1', hostId: 'local' }] }
      if (method === 'workspace.readContext') return { workspaceId: 'w1', terminals: activeAgents.map((a) => ({ id: a.terminalId })) }
      if (method === 'agents.list') return { agents: activeAgents }
      if (method === 'terminal.read') {
        return { lines: params?.terminalId === 't1' ? ["  ⎿  You've hit your 5-hour limit · resets 3pm"] : ['❯ '] }
      }
      if (method === 'terminal.close') {
        activeAgents = activeAgents.filter((a) => a.terminalId !== params?.terminalId)
        return {}
      }
      if (method === 'agent.resume') {
        activeAgents = [{ terminalId: 't2', agent: 'claude', state: 'done', sessionId: 's1' }]
        return { started: true, terminalId: 't2' }
      }
      return {}
    }
  }

  const rotator = new Rotator({
    cli,
    host,
    now: () => now,
    sleep: async () => {},
    loadState: async () => ({
      paused: false,
      health: {},
      paneSeat: { t1: 'claude:c1' },
      seen: {},
      apiRetries: {},
      modelStep: {},
      waiting: [],
      history: []
    }),
    saveState: async () => {},
    config: async () => ({
      ...DEFAULT_CONFIG,
      activeTerminal: 'now',
      quotaLinks: ['claude:c1', 'claude:c2', 'claude:c3']
    }),
    log: () => {},
    notify: async () => {},
    publish: () => {},
    loadUsage: async () => null,
    saveUsage: async () => {},
    readLive: async () => null,
    loadSamples: async () => null,
    saveSamples: async () => {},
    refreshProfileQuota: async (_profiles, seats) => {
      probeCalls++
      await new Promise((r) => setTimeout(r, 15))
      const c2 = seats.find((s) => s.key === 'claude:c2')
      const c3 = seats.find((s) => s.key === 'claude:c3')
      if (c2) {
        c2.usage = {
          known: true,
          source: 'live',
          origin: 'claude-profile',
          updatedAt: now,
          session: { usedPercent: 100, resetsAt: now + 3 * 3_600_000 },
          weekly: { usedPercent: 80, resetsAt: now + 5 * 86_400_000 }
        }
      }
      if (c3) {
        c3.usage = {
          known: true,
          source: 'live',
          origin: 'claude-profile',
          updatedAt: now,
          session: { usedPercent: 15, resetsAt: now + 3 * 3_600_000 },
          weekly: { usedPercent: 25, resetsAt: now + 5 * 86_400_000 }
        }
      }
    }
  })

  await rotator.init()
  await rotator.swap({ terminalId: 't1', workspaceId: 'w1', agent: 'claude', sessionId: 's1' }, 'rate_limit', ["  ⎿  You've hit your 5-hour limit · resets 3pm"], {
    kind: 'rate_limit',
    line: "  ⎿  You've hit your 5-hour limit · resets 3pm",
    fingerprint: 'claude|rate_limit|c1-out',
    linesAfter: 0,
    occurrences: 1,
    resetsAt: now + 3 * 3_600_000
  })
  await rotator.directChecksSettled()

  assert.ok(probeCalls >= 1, 'blind/hydrated candidate triggered synchronous Live quota verification')
  assert.deepEqual(selected, ['c3'], 'skipped actually-spent hydrated c2 and switched straight to healthy c3')
})
