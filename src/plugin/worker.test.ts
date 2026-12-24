// End-to-end integration test for the thin Orca plugin worker connected to a live `OahDaemon`.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Cli } from '../core/engine.ts'
import { memoryFiles } from '../core/statusline-files.ts'
import { OahDaemon } from '../daemon/server.ts'
import { activateThin } from './worker.ts'

function fakeCli(): Cli {
  return {
    async listAccounts() {
      return {
        claude: {
          activeAccountId: 'a1',
          accounts: [
            { id: 'a1', email: 'work@example.com', rateLimits: { claude: { session: { usedPercent: 25, resetsAt: null }, weekly: { usedPercent: 10, resetsAt: null } } } },
            { id: 'a2', email: 'personal@example.com', rateLimits: { claude: { session: { usedPercent: 5, resetsAt: null }, weekly: { usedPercent: 5, resetsAt: null } } } }
          ]
        }
      }
    },
    async select() {},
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

function makeMockOrca(hostImpl: (method: string, params?: unknown) => Promise<any>) {
  const panelHandlers = new Map<string, (input: any) => Promise<any>>()
  const posted: { event: string; payload: unknown }[] = []
  const api = {
    log: () => undefined,
    host: { call: hostImpl },
    events: { on: () => undefined },
    hooks: { on: () => undefined },
    commands: { register: () => undefined },
    panels: {
      handle: (name: string, fn: (input: any) => Promise<any>) => {
        panelHandlers.set(name, fn)
      },
      post: (event: string, payload: unknown) => {
        posted.push({ event, payload })
      }
    }
  } as unknown as OrcaWorkerApi

  return {
    api,
    posted,
    request: (name: string, input: unknown) => {
      const h = panelHandlers.get(name)
      if (!h) throw new Error(`No handler for ${name}`)
      return h(input)
    }
  }
}

test('thin Orca plugin worker bridges host calls, relays panel RPCs, and receives daemon push events', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oah-thin-worker-'))
  const daemon = new OahDaemon({
    home: dir,
    cli: fakeCli(),
    files: memoryFiles('/home/test'),
    background: false,
    exec: async () => ({ code: 0, stdout: JSON.stringify({ ok: true, result: { plugins: [] } }), stderr: '' }),
    fetch: async () => ({ status: 200, ok: true, headers: { get: () => null }, json: async () => [{ name: 'v9.9.9' }] })
  })

  const hostCalls: string[] = []
  const mock = makeMockOrca(async (method: string) => {
    hostCalls.push(method)
    if (method === 'agents.list') return { agents: [] }
    if (method === 'workspace.list') return { workspaces: [] }
    if (method === 'workspace.getFocused') return { workspace: null }
    if (method === 'project.list') return { projects: [] }
    if (method === 'agent.resume') return { terminalId: 't-resumed' }
    return {}
  })

  let bridge: { stop(): void } | undefined
  try {
    await daemon.start()
    bridge = await activateThin(mock.api, { home: dir, sockPath: daemon.sockPath, autoStart: false })
    await new Promise((r) => setTimeout(r, 60))

    assert.equal(daemon.transport.bridgeConnected, true)

    // Panel RPC relays to oahd and returns live accounts
    const snap = await mock.request('rotator.snapshot', { refresh: true })
    assert.equal(snap.seats.length, 2)
    assert.equal(snap.seats[0].label, 'work@example.com')

    // Pause via panel RPC -> oahd broadcasts snapshot back to panel
    await mock.request('rotator.pause', { paused: true })
    await new Promise((r) => setTimeout(r, 50))
    assert.ok(mock.posted.some((p) => p.event === 'rotator.changed' && (p.payload as any)?.paused === true))

    // Settings update via panel RPC -> oahd persists & broadcasts settings
    const settings = await mock.request('rotator.settings', { key: 'timing', value: 'at-limit' })
    assert.equal(settings.timing, 'at-limit')
    await new Promise((r) => setTimeout(r, 50))
    assert.ok(mock.posted.some((p) => p.event === 'rotator.settings' && (p.payload as any)?.timing === 'at-limit'))

    // The Update tab: relayed to oahd, and every change pushed to the panel.
    const update = await mock.request('rotator.update', { action: 'check' })
    assert.equal(update.latest, '9.9.9')
    assert.equal(update.available, true)
    await new Promise((r) => setTimeout(r, 50))
    assert.ok(mock.posted.some((p) => p.event === 'rotator.update' && (p.payload as any)?.latest === '9.9.9'))
    assert.equal((await mock.request('rotator.update', { action: 'skip' })).skipped, '9.9.9')

    // Pause is owned by Orca Settings; the thin worker no longer registers an OAH hold RPC.
    await assert.rejects(async () => mock.request('rotator.hold', {}), /No handler for rotator\.hold/)

    // oahd can invoke Orca host methods (like agent.resume) through the thin bridge
    const resumed = await daemon.transport.call('agent.resume', { sessionId: 's1' })
    assert.deepEqual(resumed, { terminalId: 't-resumed' })
    assert.ok(hostCalls.includes('agent.resume'))
  } finally {
    bridge?.stop()
    await daemon.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('thin worker: launch wrapper requires Orca setup and the OAH wrapper setting', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oah-thin-launch-'))
  let setupReady = false
  const cli = { ...fakeCli(), orcaSwitchesChatsAtLimit: async () => setupReady }
  const daemon = new OahDaemon({ home: dir, cli, files: memoryFiles('/home/test'), background: false })
  const hooks = new Map<string, (event: any, next: (e?: any) => any) => any>()
  const stored: Record<string, unknown> = {}
  const mock = makeMockOrca(async (method: string) => (method === 'agents.list' ? { agents: [] } : method === 'workspace.list' ? { workspaces: [] } : {}))
  ;(mock.api as any).hooks = { on: (name: string, fn: any) => hooks.set(name, fn) }
  ;(mock.api as any).settings = {
    get: async (key?: string) => (key === undefined ? { ...stored } : stored[key]),
    set: async (key: string, value: unknown) => {
      stored[key] = value
    }
  }
  const shell = process.env.SHELL
  process.env.SHELL = '/bin/zsh'
  let bridge: { stop(): void } | undefined
  try {
    await daemon.start()
    bridge = await activateThin(mock.api, { home: dir, sockPath: daemon.sockPath, autoStart: false })
    const fire = (event: any) => hooks.get('agent.launch.before')!(event, (e?: any) => ({ next: e }))
    const event = { agent: 'claude', workspaceId: 'w1', workspaceKind: 'worktree', terminalId: 't1', command: 'claude --plugin-dir /x', env: {} }

    assert.equal(await fire(event), undefined)
    setupReady = true
    await daemon.rotator.accounts(true)
    const unix = process.platform !== 'win32'
    assert.deepEqual(await fire(event), unix ? { next: { ...event, command: 'command claude --plugin-dir /x' } } : undefined)
    // A Command the person set in Orca stays as it is.
    assert.equal(await fire({ ...event, command: '/opt/claude' }), undefined)

    stored.skip_shell_wrappers = false
    assert.equal(await fire(event), undefined)
  } finally {
    if (shell === undefined) delete process.env.SHELL
    else process.env.SHELL = shell
    bridge?.stop()
    await daemon.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('thin worker: held snapshot and settings.set echo never disable service_* in oahd', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oah-thin-held-sync-'))
  let setupReady = false
  const cli = { ...fakeCli(), orcaSwitchesChatsAtLimit: async () => setupReady }
  const daemon = new OahDaemon({ home: dir, cli, files: memoryFiles('/home/test'), background: false })
  const stored: Record<string, unknown> = {
    service_claude: true,
    service_codex: true,
    service_antigravity: true
  }
  const listeners: ((change: { key: string }) => void)[] = []
  const mock = makeMockOrca(async (method: string) => (method === 'agents.list' ? { agents: [] } : method === 'workspace.list' ? { workspaces: [] } : {}))
  ;(mock.api as any).settings = {
    get: async (key?: string) => (key === undefined ? { ...stored } : stored[key]),
    set: async (key: string, value: unknown) => {
      stored[key] = value
      // Orca can emit onDidChange before settings.set resolves.
      for (const fn of listeners) fn({ key })
    },
    onDidChange: (fn: (change: { key: string }) => void) => {
      listeners.push(fn)
      return { dispose: () => undefined }
    }
  }
  let bridge: { stop(): void } | undefined
  try {
    await daemon.start()
    bridge = await activateThin(mock.api, { home: dir, sockPath: daemon.sockPath, autoStart: false })
    await new Promise((r) => setTimeout(r, 80))

    // While Orca setup is not ready, snapshot reports held + services all false for UI display,
    // but stored settings in Orca and oahd must stay enabled.
    const heldSnap = await mock.request('rotator.snapshot', {})
    assert.equal(heldSnap.held, 'orca-account-switching')
    assert.deepEqual(heldSnap.services, { claude: false, codex: false, antigravity: false })
    assert.equal(stored.service_claude, true)
    assert.equal(stored.service_codex, true)
    assert.equal(stored.service_antigravity, true)

    // Once Orca setup becomes ready, all services are immediately back on.
    setupReady = true
    await daemon.rotator.accounts(true)
    await new Promise((r) => setTimeout(r, 60))
    const readySnap = await mock.request('rotator.snapshot', {})
    assert.equal(readySnap.held, undefined)
    assert.deepEqual(readySnap.services, { claude: true, codex: true, antigravity: true })

    // A genuine user toggle from Orca Settings still propagates to oahd.
    stored.service_codex = false
    for (const fn of listeners) fn({ key: 'service_codex' })
    await new Promise((r) => setTimeout(r, 60))
    const afterToggle = await mock.request('rotator.snapshot', {})
    assert.deepEqual(afterToggle.services, { claude: true, codex: false, antigravity: true })
  } finally {
    bridge?.stop()
    await daemon.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('F-07 & F-21: thin worker reconnects with fresh token after rejected bridge.register and honors daemon skip_shell_wrappers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oah-thin-f07-'))
  const cli = { ...fakeCli(), orcaSwitchesChatsAtLimit: async () => true }
  const daemon = new OahDaemon({ home: dir, cli, files: memoryFiles('/home/test'), background: false })
  const hooks = new Map<string, (event: any, next: (e?: any) => any) => any>()
  const mock = makeMockOrca(async (method: string) => (method === 'agents.list' ? { agents: [] } : method === 'workspace.list' ? { workspaces: [] } : {}))
  const logs: string[] = []
  ;(mock.api as any).log = (m: string) => logs.push(m)
  ;(mock.api as any).hooks = { on: (name: string, fn: any) => hooks.set(name, fn) }
  const { writeFileSync } = await import('node:fs')
  const shell = process.env.SHELL
  process.env.SHELL = '/bin/zsh'
  let bridge: { stop(): void } | undefined
  try {
    await daemon.start()
    const tokenPath = join(dir, 'oahd.bridge.token')
    const realToken = daemon.bridgeToken
    // Simulate stale bridge token on first connect (race during oahd restart).
    writeFileSync(tokenPath, 'stale-token\n', { mode: 0o600 })
    bridge = await activateThin(mock.api, { home: dir, sockPath: daemon.sockPath, autoStart: false })
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(daemon.transport.bridgeConnected, false, 'stale token must be rejected')
    assert.ok(logs.some((l) => l.includes('bridge.register rejected')), logs.join(' | '))

    // Write the real token; worker must reconnect automatically and establish bridgeConnected.
    writeFileSync(tokenPath, `${realToken}\n`, { mode: 0o600 })
    const deadline = Date.now() + 3500
    while (!daemon.transport.bridgeConnected && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 80))
    }
    assert.equal(daemon.transport.bridgeConnected, true, 'worker reconnected with fresh token')

    // F-21: daemon-side skip_shell_wrappers=false disables wrapper directly via event.launchBefore reply.
    await daemon.dispatch(null, 'settings', { key: 'skip_shell_wrappers', value: false })
    const fire = (event: any) => hooks.get('agent.launch.before')!(event, (e?: any) => ({ next: e }))
    const event = { agent: 'claude', workspaceId: 'w1', workspaceKind: 'worktree', terminalId: 't1', command: 'claude --plugin-dir /x', env: {} }
    assert.equal(await fire(event), undefined)
  } finally {
    if (shell === undefined) delete process.env.SHELL
    else process.env.SHELL = shell
    bridge?.stop()
    await daemon.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
