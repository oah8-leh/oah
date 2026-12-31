// Tests for the `oah` CLI commands and formatting against a live in-process `OahDaemon`.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { Cli, HostLike } from '../core/engine.ts'
import { memoryFiles } from '../core/statusline-files.ts'
import { VERSION } from '../core/version.ts'
import { OahDaemon } from '../daemon/server.ts'
import { OahClient, resolveNodeRuntime } from './client.ts'
import { runCli } from './commands.ts'
import { formatStatus } from './format.ts'

function setupDaemon() {
  const dir = mkdtempSync(join(tmpdir(), 'oah-cli-'))
  const selected: string[] = []
  let orcaOrder = ['a1', 'a2']
  const host: HostLike = {
    async call(method: string) {
      if (method === 'agents.list') return { agents: [] }
      if (method === 'workspace.list') return { workspaces: [] }
      if (method === 'workspace.getFocused') return { workspace: null }
      if (method === 'project.list') return { projects: [] }
      return {}
    }
  }
  const cli: Cli = {
    async listAccounts() {
      return {
        claude: {
          activeAccountId: 'a1',
          accounts: [
            { id: 'a1', email: 'work@example.com', rateLimits: { claude: { session: { usedPercent: 30, resetsAt: null }, weekly: { usedPercent: 15, resetsAt: null } } } },
            { id: 'a2', email: 'personal@example.com', rateLimits: { claude: { session: { usedPercent: 5, resetsAt: null }, weekly: { usedPercent: 10, resetsAt: null } } } }
          ]
        }
      }
    },
    async select(provider, accountId) {
      selected.push(`${provider}:${accountId}`)
    },
    // Orca's own order, which `oah order` writes and OAH reads.
    async orcaAccountOrder() {
      return { claude: orcaOrder.map((id) => `claude:${id}`) }
    },
    async orcaMoveInOrder(provider, accountId, by) {
      const order = [...orcaOrder]
      const at = order.indexOf(accountId)
      if (at + by < 0 || at + by >= order.length) return null
      ;[order[at], order[at + by]] = [order[at + by]!, order[at]!]
      selected.push(`order ${provider} ${order.join(',')}`)
      orcaOrder = order
      return order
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
  const daemon = new OahDaemon({ home: dir, host, cli, files: memoryFiles('/home/test'), background: false })
  const client = new OahClient(dir, daemon.sockPath)
  return { dir, daemon, client, selected }
}

test('oah CLI: help, version, status, --json, pause/resume, service, config', async () => {
  const { dir, daemon, client, selected } = setupDaemon()
  try {
    await daemon.start()

    const help = await runCli(['help'], client, { autoStart: false })
    assert.equal(help.code, 0)
    assert.match(help.stdout, /oah — Orca Auto Hand-off CLI/)

    const ver = await runCli(['version', '--json'], client, { autoStart: false })
    assert.equal(ver.code, 0)
    assert.equal(JSON.parse(ver.stdout).cli, VERSION)
    assert.equal(JSON.parse(ver.stdout).daemon, VERSION)

    const status = await runCli(['refresh'], client, { autoStart: false })
    assert.equal(status.code, 0)
    assert.match(status.stdout, /work@example\.com/)
    assert.match(status.stdout, /personal@example\.com/)

    const paused = await runCli(['pause', '--json'], client, { autoStart: false })
    assert.equal(paused.code, 0)
    assert.equal(JSON.parse(paused.stdout).paused, true)

    const resumed = await runCli(['resume'], client, { autoStart: false })
    assert.equal(resumed.code, 0)
    assert.match(resumed.stdout, /resumed/)

    const svc = await runCli(['service', 'claude', 'off', '--json'], client, { autoStart: false })
    assert.equal(svc.code, 0)
    assert.equal(JSON.parse(svc.stdout).services.claude, false)

    // Skip is gone: an unknown command.
    const skip = await runCli(['skip', 'personal', '--json'], client, { autoStart: false })
    assert.ok(skip.code !== 0)

    const set = await runCli(['config', 'set', 'timing', 'at-limit', '--json'], client, { autoStart: false })
    assert.equal(set.code, 0)
    assert.equal(JSON.parse(set.stdout).timing, 'at-limit')

    const getOne = await runCli(['config', 'get', 'timing'], client, { autoStart: false })
    assert.equal(getOne.code, 0)
    assert.match(getOne.stdout, /timing = "at-limit"/)

    const daemonStatus = await runCli(['daemon', 'status'], client, { autoStart: false })
    assert.equal(daemonStatus.code, 0)
    assert.match(daemonStatus.stdout, /oahd .* running/)

    // `oah order` writes Orca's own account order (for a host without an Orca window).
    const ordered = await runCli(['order', 'up', 'personal', '--json'], client, { autoStart: false })
    assert.equal(ordered.code, 0, ordered.stderr)
    assert.deepEqual(JSON.parse(ordered.stdout).order, ['claude:a2', 'claude:a1'])
    assert.ok(selected.includes('order claude a2,a1'))
    // Shown at once, not at the next tick.
    const reordered = await runCli(['status', '--json'], client, { autoStart: false })
    assert.deepEqual(JSON.parse(reordered.stdout).order?.claude, ['claude:a2', 'claude:a1'])
    const atTop = await runCli(['order', 'up', 'personal'], client, { autoStart: false })
    assert.ok(atTop.code !== 0)
    assert.match(atTop.stderr, /already first in Orca's account order/)

    const cleared = await runCli(['clear', 'work', '--json'], client, { autoStart: false })
    assert.equal(cleared.code, 0)
    assert.equal(JSON.parse(cleared.stdout).cleared, true)

    const hist = await runCli(['history', '--limit', '10', '--json'], client, { autoStart: false })
    assert.equal(hist.code, 0)
    assert.ok(Array.isArray(JSON.parse(hist.stdout)))

    const dbg = await runCli(['debug', '--json'], client, { autoStart: false })
    assert.equal(dbg.code, 0)
    assert.equal(JSON.parse(dbg.stdout).version, VERSION)

    const rpc = await runCli(['rpc', 'ping'], client, { autoStart: false })
    assert.equal(rpc.code, 0)
    assert.equal(JSON.parse(rpc.stdout).version, VERSION)

    // v0.5.0: active, pin/pins/unpin, event stop-failure, sync export
    const active = await runCli(['active', 'claude', '--json'], client, { autoStart: false })
    assert.equal(active.code, 0)
    assert.equal(JSON.parse(active.stdout).active[0].label, 'work@example.com')

    const pin = await runCli(['pin', 'ws-1', 'personal', '--json'], client, { autoStart: false })
    assert.equal(pin.code, 0)
    assert.equal(JSON.parse(pin.stdout).pins['ws-1'], 'claude:a2')

    const pins = await runCli(['pins'], client, { autoStart: false })
    assert.equal(pins.code, 0)
    assert.match(pins.stdout, /ws-1 -> claude:a2/)

    const unpin = await runCli(['unpin', 'ws-1', '--json'], client, { autoStart: false })
    assert.equal(unpin.code, 0)
    assert.deepEqual(JSON.parse(unpin.stdout).pins, {})

    const stopEv = await runCli(['event', 'stop-failure', '--error', 'rate_limit', '--json'], client, { autoStart: false })
    assert.equal(stopEv.code, 0)
    assert.equal(JSON.parse(stopEv.stdout).handled, false)

    // The HTTP proxy is gone: its commands are unknown.
    for (const words of [['proxy', 'status'], ['provider', 'list'], ['bench']]) {
      const gone = await runCli([...words, '--json'], client, { autoStart: false })
      assert.ok(gone.code !== 0, words.join(' '))
    }

    const exp = await runCli(['sync', 'export'], client, { autoStart: false })
    assert.equal(exp.code, 0)
    assert.equal(JSON.parse(exp.stdout).schema, 'oah-config/v1')

    const bad = await runCli(['unknown-cmd'], client, { autoStart: false })
    assert.equal(bad.code, 1)
    assert.match(bad.stderr, /Unknown command/)

    const badJson = await runCli(['unknown-cmd', '--json'], client, { autoStart: false })
    assert.equal(badJson.code, 1)
    assert.equal(JSON.parse(badJson.stdout).ok, false)
  } finally {
    await daemon.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('legacy hold commands direct users to Orca Pause', async () => {
  const { dir, daemon, client } = setupDaemon()
  try {
    await daemon.start()
    for (const command of ['hold', 'unhold']) {
      const result = await runCli([command, 'personal'], client, { autoStart: false })
      assert.ok(result.code !== 0)
      assert.match(result.stderr, /Pause.*Orca/i)
    }
  } finally {
    await daemon.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('status: an account used up by its reading alone reads "drained", not "ready"', () => {
  const seat = (id: string, session: number, weekly: number, sessionResetsAt?: number | null) => ({
    key: `claude:${id}`,
    provider: 'claude',
    accountId: id,
    label: id,
    active: false,
    usage: { known: true, session: { usedPercent: session, ...(sessionResetsAt !== undefined ? { resetsAt: sessionResetsAt } : {}) }, weekly: { usedPercent: weekly } }
  })
  const now = 10_000_000
  const snap = { seats: [seat('full', 10, 100), seat('nearly', 85, 20), seat('roomy', 10, 20), seat('resetwin', 100, 10, now - 60_000)], waiting: [] } as unknown as Parameters<typeof formatStatus>[0]
  const out = formatStatus(snap, '0.0.0', now)
  assert.match(out, /full {2}drained/)
  assert.match(out, /nearly {2}low/)
  assert.match(out, /roomy {2}ready/)
  assert.match(out, /resetwin {2}ready {2}5h 100% left · week 90% left/)
})

test('CLI flag validation: rejects unknown flags, missing values, invalid --limit, and missing import files', async () => {
  const { dir, daemon, client } = setupDaemon()
  try {
    await daemon.start()
    const unknown = await runCli(['status', '--bogus'], client, { autoStart: false })
    assert.equal(unknown.code, 1)
    assert.match(unknown.stderr, /Unknown flag/)

    const missingVal = await runCli(['history', '--limit', '--json'], client, { autoStart: false })
    assert.equal(missingVal.code, 1)
    assert.equal(JSON.parse(missingVal.stdout).ok, false)

    const badLimit = await runCli(['history', '--limit=abc'], client, { autoStart: false })
    assert.equal(badLimit.code, 1)
    assert.match(badLimit.stderr, /Invalid --limit/)

    const inlineLimit = await runCli(['history', '--limit=5', '--json'], client, { autoStart: false })
    assert.equal(inlineLimit.code, 0)

    const missingFile = await runCli(['sync', 'import', '/nonexistent/oah-config.json'], client, { autoStart: false })
    assert.equal(missingFile.code, 1)
    assert.match(missingFile.stderr, /File not found/)
  } finally {
    await daemon.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveNodeRuntime handles Orca 1.4.321+ Bun AOT plugin host (orca-runtime), Electron, headless orcad, and plain Node', () => {
  // Plain Node stays as-is.
  assert.deepEqual(
    resolveNodeRuntime({ execPath: '/usr/local/bin/node', versions: { node: '24.0.0' }, platform: 'darwin' }),
    { execPath: '/usr/local/bin/node', electronRunAsNode: false }
  )
  // Electron uses ELECTRON_RUN_AS_NODE=1.
  assert.deepEqual(
    resolveNodeRuntime({ execPath: '/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper', versions: { electron: '45.6.1' }, platform: 'darwin' }),
    { execPath: '/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper', electronRunAsNode: true }
  )
  // macOS Bun AOT `orca-runtime` resolves sibling Orca Helper first.
  const helper = '/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper'
  assert.deepEqual(
    resolveNodeRuntime({
      execPath: '/Applications/Orca.app/Contents/Resources/runtime/bun-aot/orca-runtime',
      versions: { bun: '1.5.0' },
      platform: 'darwin',
      exists: (p) => p === helper
    }),
    { execPath: helper, electronRunAsNode: true }
  )
  // Headless `orcad` with no Electron app falls back to `node` on PATH.
  assert.deepEqual(
    resolveNodeRuntime({
      execPath: '/usr/local/bin/orcad',
      versions: { bun: '1.5.0' },
      platform: 'linux',
      envPath: '/opt/bin:/usr/bin',
      exists: (p) => p === '/usr/bin/node'
    }),
    { execPath: '/usr/bin/node', electronRunAsNode: false }
  )
})

test('event stop-failure reads ORCA_TERMINAL_HANDLE from the environment', async () => {
  const seen: Record<string, unknown>[] = []
  const fakeClient = {
    home: '/tmp',
    sockPath: '/tmp/oah.sock',
    ensureDaemon: async () => ({ version: '99.0.0', pid: 1, uptimeMs: 10, bridgeConnected: true }),
    call: async (method: string, params: Record<string, unknown>) => {
      if (method === 'event.stopFailure') seen.push(params)
      return { handled: true, detail: 'ok' }
    }
  } as unknown as OahClient

  const prevHandle = process.env.ORCA_TERMINAL_HANDLE
  process.env.ORCA_TERMINAL_HANDLE = 'term_env_42'
  try {
    const out = await runCli(['event', 'stop-failure', '--json'], fakeClient, { autoStart: false })
    assert.equal(out.code, 0)
    assert.equal(seen.length, 1)
    assert.equal(seen[0]!.terminalId, 'term_env_42')
  } finally {
    if (prevHandle === undefined) delete process.env.ORCA_TERMINAL_HANDLE
    else process.env.ORCA_TERMINAL_HANDLE = prevHandle
  }
})

test('OahClient.ensureDaemon keeps a strictly newer running oahd without downgrading', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oah-client-newer-'))
  try {
    const client = new OahClient(dir)
    let stopped = false
    client.ping = async () => ({ version: '99.0.0', pid: 4242, uptimeMs: 1000, bridgeConnected: true })
    client.stopDaemon = async () => {
      stopped = true
      return { stopped: true, pid: 4242 }
    }
    const info = await client.ensureDaemon()
    assert.equal(info.version, '99.0.0')
    assert.equal(stopped, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('formatStatus notes providers turned off in Orca Settings (orcaAutoSwitchOff)', () => {
  const text = formatStatus(
    {
      paused: false,
      updatedAt: 1_000_000,
      seats: [
        { key: 'claude:c1', provider: 'claude', accountId: 'c1', label: 'c1@example.com', active: true, usage: { known: false } },
        { key: 'codex:x1', provider: 'codex', accountId: 'x1', label: 'x1@example.com', active: true, usage: { known: false } }
      ],
      waiting: [],
      history: [],
      services: { claude: true, codex: true, antigravity: true },
      orcaAutoSwitchOff: ['claude']
    },
    VERSION,
    1_000_000
  )
  assert.match(text, /Claude {2}\(off in Orca Settings\)/)
  assert.equal(/Codex {2}\(off in Orca Settings\)/.test(text), false)
})
