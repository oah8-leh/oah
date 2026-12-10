// Thin Orca plugin worker: zero business logic, zero local state.
// Connects to `oahd` over its Unix domain socket (auto-starting `oahd` on demand), registers as
// the live Orca host bridge (for `agent.resume`, `notifications.show`, etc.), forwards Orca events
// to `oahd`, relays panel RPCs & commands to `oahd`, and pushes `oahd` updates to the panel.
import { existsSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import type { OrcaWorkerApi } from 'orca/worker'
import { OahClient } from '../cli/client.ts'
import { skipShellWrappers } from '../core/launch-command.ts'
import { ALL_SETTINGS, checked, LEGACY_KEYS, upgradedValues, wasManual } from '../core/settings.ts'
import { PROVIDERS, type Snapshot } from '../core/types.ts'
import { createLineParser, encodeMessage, type WireMessage } from '../daemon/ipc.ts'
import { resolveOahHome, socketPathFor } from '../daemon/store.ts'
import '../protocol.ts'

export type ThinWorkerOptions = {
  home?: string
  sockPath?: string
  autoStart?: boolean
}

type BridgeHandle = {
  stop(): void
}

type SettingsSyncHooks = {
  onDaemonSettings(values: Record<string, unknown>): void
  onDaemonSnapshot(snap: Snapshot): void
  onChainChanged(): void
  stop(): void
}

function setupSettingsSync(
  orca: OrcaWorkerApi,
  rpc: <T = any>(method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<T>
): SettingsSyncHooks | undefined {
  if (!orca.settings?.get || !orca.settings?.set) return undefined

  const lastPushed = new Map<string, unknown>()
  let stopped = false

  const pushOne = async (key: string, value: unknown): Promise<void> => {
    if (stopped || value === undefined || value === null) return
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return
    if (lastPushed.get(key) === value) return
    lastPushed.set(key, value)
    await orca.settings.set(key, value).catch(() => undefined)
  }

  const initSync = async (): Promise<void> => {
    try {
      const orcaStored = { ...((await orca.settings.get()) as Record<string, unknown>) }
      const legacyChain = await orca.settings.get('chain').catch(() => undefined)
      for (const legacyKey of LEGACY_KEYS) {
        if (orcaStored[legacyKey] !== undefined) continue
        const v = await orca.settings.get(legacyKey).catch(() => undefined)
        if (v !== undefined && v !== null) orcaStored[legacyKey] = v
      }
      if (stopped) return

      if (typeof legacyChain === 'string' && legacyChain.trim() && (await orca.storage.get('legacyOrderNoticeShown').catch(() => false)) !== true) {
        await orca.storage.set('legacyOrderNoticeShown', true as never).catch(() => undefined)
        await orca.host.call('notifications.show', {
          title: 'Account order now follows Orca',
          body: "OAH now reads account order from Orca Settings → AI Provider Accounts. Its earlier custom order is ignored."
        }).catch(() => undefined)
      }

      const exported = await rpc<{ settings?: Record<string, unknown> }>('sync.export', {})
      if (stopped) return
      const raw = exported?.settings ?? {}

      const upgraded = upgradedValues(orcaStored)
      for (const [k, v] of Object.entries(upgraded)) {
        if (v !== undefined) await pushOne(k, v)
      }
      const effective = { ...orcaStored, ...upgraded }

      const seed: Record<string, unknown> = {}
      for (const spec of ALL_SETTINGS) {
        if (raw[spec.key] === undefined) {
          const v = checked(spec, effective[spec.key])
          if (v !== undefined && v !== spec.default) {
            seed[spec.key] = v
            lastPushed.set(spec.key, v)
          }
        } else if (orcaStored[spec.key] !== raw[spec.key]) {
          await pushOne(spec.key, raw[spec.key])
        } else {
          lastPushed.set(spec.key, raw[spec.key])
        }
      }

      for (const p of PROVIDERS) {
        const skey = `service_${p}`
        if (raw[skey] === undefined) {
          if (typeof effective[skey] === 'boolean' && effective[skey] !== true) {
            seed[skey] = effective[skey]
            lastPushed.set(skey, effective[skey])
          }
        } else if (typeof raw[skey] === 'boolean') {
          if (orcaStored[skey] !== raw[skey]) await pushOne(skey, raw[skey])
          else lastPushed.set(skey, raw[skey])
        }
      }

      if (raw.chain === undefined) {
        if (typeof effective.chain === 'string' && effective.chain.trim() !== '') {
          seed.chain = effective.chain
          lastPushed.set('chain', effective.chain)
        }
      } else if (typeof raw.chain === 'string') {
        if (orcaStored.chain !== raw.chain) await pushOne('chain', raw.chain)
        else lastPushed.set('chain', raw.chain)
      }

      if (Object.keys(seed).length > 0 && !stopped) {
        await rpc('sync.import', { config: seed })
      }

      const unseededDaemon = Object.keys(raw).filter((k) => k !== 'quotaLinks').length === 0
      if (unseededDaemon && wasManual(orcaStored) && !stopped) {
        const alreadyMigrated = await orca.storage?.get?.('migrated-manual').catch(() => true)
        if (alreadyMigrated !== true) {
          await rpc('pause', { paused: true }).catch(() => undefined)
          await orca.storage?.set?.('migrated-manual', true).catch(() => undefined)
        }
      }
    } catch (err) {
      orca.log(`settings sync init failed: ${String((err as Error)?.message ?? err)}`)
    }
  }

  const sub = orca.settings.onDidChange?.((change) => {
    const key = change?.key
    if (!key || stopped) return
    void (async () => {
      const val = await orca.settings.get(key).catch(() => undefined)
      if (stopped || val === undefined || val === null || lastPushed.get(key) === val) return
      lastPushed.set(key, val)
      if (key.startsWith('service_')) {
        const provider = key.slice('service_'.length)
        if ((PROVIDERS as readonly string[]).includes(provider) && typeof val === 'boolean') {
          await rpc('setService', { provider, enabled: val }).catch(() => undefined)
        }
      } else if (key === 'chain' || ALL_SETTINGS.some((s) => s.key === key)) {
        await rpc('settings', { key, value: val }).catch(() => undefined)
      }
    })()
  })

  void initSync()

  return {
    onDaemonSettings(values: Record<string, unknown>) {
      if (!values || typeof values !== 'object') return
      for (const spec of ALL_SETTINGS) {
        if (values[spec.key] !== undefined) void pushOne(spec.key, values[spec.key])
      }
    },
    onDaemonSnapshot(snap: Snapshot) {
      if (!snap?.services) return
      for (const p of PROVIDERS) {
        if (typeof snap.services[p] === 'boolean') void pushOne(`service_${p}`, snap.services[p])
      }
    },
    onChainChanged() {
      void rpc<{ settings?: Record<string, unknown> }>('sync.export', {})
        .then((res) => {
          const chain = res?.settings?.chain
          if (typeof chain === 'string') return pushOne('chain', chain)
        })
        .catch(() => undefined)
    },
    stop() {
      stopped = true
      sub?.dispose()
    }
  }
}

function connectBridge(
  orca: OrcaWorkerApi,
  sockPath: string,
  ensure: () => Promise<void>,
  syncHooks?: SettingsSyncHooks
): BridgeHandle {
  let stopped = false
  let sock: Socket | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let seq = 0

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer) return
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      void open()
    }, 1000)
  }

  const open = async () => {
    if (stopped) return
    try {
      await ensure()
    } catch (err) {
      orca.log(`oahd unavailable: ${String((err as Error)?.message ?? err)}`)
      scheduleReconnect()
      return
    }
    if (stopped) return

    const s = createConnection(sockPath)
    sock = s
    s.setEncoding('utf8')

    const parse = createLineParser((msg: WireMessage) => {
      if (msg.type === 'event') {
        if (msg.event === 'snapshot') {
          syncHooks?.onDaemonSnapshot(msg.data as Snapshot)
          orca.panels.post('rotator.changed', msg.data as any)
        } else if (msg.event === 'settings') {
          syncHooks?.onDaemonSettings(msg.data as Record<string, unknown>)
          orca.panels.post('rotator.settings', msg.data as any)
        } else if (msg.event === 'consoleLine') {
          orca.panels.post('rotator.consoleLine', msg.data as any)
        } else if (msg.event === 'update') {
          orca.panels.post('rotator.update', msg.data as any)
        }
        return
      }
      if (msg.type === 'req' && msg.method === 'host.call') {
        const p = (msg.params ?? {}) as { method: string; params?: unknown }
        void Promise.resolve(orca.host.call(p.method as any, p.params as any)).then(
          (result) => {
            try {
              s.write(encodeMessage({ type: 'res', id: msg.id, ok: true, result }))
            } catch {
              // Socket closed.
            }
          },
          (err) => {
            try {
              s.write(encodeMessage({ type: 'res', id: msg.id, ok: false, error: { message: String((err as Error)?.message ?? err) } }))
            } catch {
              // Socket closed.
            }
          }
        )
      }
    })

    s.on('data', (chunk) => parse(chunk.toString('utf8')))
    s.on('connect', () => {
      s.write(encodeMessage({ type: 'req', id: `w${++seq}`, method: 'bridge.register', params: {} }))
      s.write(encodeMessage({ type: 'req', id: `w${++seq}`, method: 'subscribe', params: {} }))
    })
    s.on('error', () => {
      // Handled by close.
    })
    s.on('close', () => {
      if (sock === s) sock = null
      scheduleReconnect()
    })
  }

  void open()

  return {
    stop() {
      stopped = true
      syncHooks?.stop()
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      sock?.destroy()
      sock = null
    }
  }
}

let activeBridge: BridgeHandle | undefined

export async function activateThin(orca: OrcaWorkerApi, opts: ThinWorkerOptions = {}): Promise<BridgeHandle> {
  activeBridge?.stop()
  const home = opts.home ?? resolveOahHome()
  const sockPath = opts.sockPath ?? socketPathFor(home)
  const client = new OahClient(home, sockPath)
  const ensure = async () => {
    if (opts.autoStart !== false) await client.ensureDaemon()
  }
  const rpc = async <T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> => {
    await ensure()
    return client.call<T>(method, params, timeoutMs)
  }

  const syncHooks = setupSettingsSync(orca, rpc)
  const bridge = connectBridge(orca, sockPath, ensure, syncHooks)
  activeBridge = bridge

  // Forward Orca host events to oahd.
  orca.events.on('agent.status.changed', async (payload) => {
    await rpc('event.status', (payload ?? {}) as Record<string, unknown>).catch((err) => {
      orca.log(`event.status failed: ${String((err as Error)?.message ?? err)}`)
    })
  })
  orca.events.on('workspace.changed', async () => {
    await rpc('event.workspace', {}).catch(() => undefined)
  })
  orca.hooks.on('agent.launch.before', async (event, next) => {
    const params = (event ?? {}) as Record<string, unknown>
    if (existsSync(sockPath)) {
      const reply = await client
        .call<{ setupReady?: boolean; isLocal?: boolean; isSsh?: boolean }>('event.launchBefore', params, 1200)
        .catch(() => undefined)
      if (!reply?.setupReady || reply.isSsh || reply.isLocal === false) return
    } else {
      void rpc('event.launchBefore', params).catch(() => undefined)
      return
    }
    // Run the agent itself, not a shell function of the same name that would pick another account.
    if (!event || typeof event.command !== 'string' || typeof event.agent !== 'string') return
    let on: unknown
    try {
      on = await orca.settings?.get('skip_shell_wrappers')
    } catch {}
    if (on === false) return
    const command = skipShellWrappers(event.agent, event.command, { platform: process.platform, shell: process.env.SHELL })
    if (command !== undefined) return next({ ...event, command })
  })

  // Relay Orca commands to oahd.
  orca.commands.register('rotator.next', async (args) => {
    const provider = typeof args === 'string' ? args : 'claude'
    return (await rpc<{ message: string }>('nextAccount', { provider })).message
  })
  orca.commands.register('rotator.nextCodex', async () => {
    return (await rpc<{ message: string }>('nextAccount', { provider: 'codex' })).message
  })
  orca.commands.register('rotator.swapThisPane', async () => {
    return (await rpc<{ message: string }>('handoff', {}, 120_000)).message
  })
  orca.commands.register('rotator.togglePause', async () => {
    const snap = await rpc<{ paused: boolean }>('snapshot', {})
    const next = !snap.paused
    await rpc('pause', { paused: next })
    return next ? 'Automatic hand-off paused' : 'Automatic hand-off resumed'
  })
  orca.commands.register('rotator.refresh', async () => {
    await rpc('snapshot', { refresh: true })
    return 'Usage refreshed from Orca.'
  })
  orca.commands.register('rotator.installStatusLine', async () => {
    const res = await rpc<{ message?: string }>('consoleLine', { enabled: true })
    return res.message ?? 'Status line installed.'
  })
  orca.commands.register('rotator.uninstallStatusLine', async () => {
    const res = await rpc<{ message?: string }>('consoleLine', { enabled: false })
    return res.message ?? 'Status line removed.'
  })

  // Relay account pool and daemon controls to oahd.
  orca.panels.handle('rotator.snapshot', (input) => rpc('snapshot', (input ?? {}) as Record<string, unknown>))
  orca.panels.handle('rotator.pause', (input) => rpc('pause', (input ?? {}) as Record<string, unknown>))
  orca.panels.handle('rotator.setServerPaused', (input) => rpc('setServerPaused', (input ?? {}) as Record<string, unknown>))
  orca.panels.handle('rotator.setService', (input) => rpc('setService', (input ?? {}) as Record<string, unknown>))
  orca.panels.handle('rotator.settings', (input) => rpc('settings', (input ?? {}) as Record<string, unknown>))
  orca.panels.handle('rotator.moveSeat', async (input) => {
    const res = await rpc<{ ok: true }>('moveSeat', (input ?? {}) as Record<string, unknown>)
    syncHooks?.onChainChanged()
    return res
  })
  orca.panels.handle('rotator.clearCooldown', (input) => rpc('clearCooldown', (input ?? {}) as Record<string, unknown>))
  orca.panels.handle('rotator.hold', (input) => rpc('hold', (input ?? {}) as Record<string, unknown>))
  orca.panels.handle('rotator.switchTo', (input) => rpc('switchTo', (input ?? {}) as Record<string, unknown>, 120_000))
  orca.panels.handle('rotator.focus', () => rpc('focus', {}))
  orca.panels.handle('rotator.cancelWaiting', (input) => rpc('cancelWaiting', (input ?? {}) as Record<string, unknown>))
  orca.panels.handle('rotator.handoffNow', (input) => rpc('handoffNow', (input ?? {}) as Record<string, unknown>, 120_000))
  orca.panels.handle('rotator.keepTextHandoff', (input) => rpc('keepTextHandoff', (input ?? {}) as Record<string, unknown>, 120_000))
  orca.panels.handle('rotator.dismissLow', (input) => rpc('dismissLow', (input ?? {}) as Record<string, unknown>))
  orca.panels.handle('rotator.waitHere', (input) => rpc('waitHere', (input ?? {}) as Record<string, unknown>))
  orca.panels.handle('rotator.moveBack', (input) => rpc('moveBack', (input ?? {}) as Record<string, unknown>, 120_000))
  orca.panels.handle('rotator.declineHandoff', (input) => rpc('declineHandoff', (input ?? {}) as Record<string, unknown>))
  orca.panels.handle('rotator.consoleLine', (input) => rpc('consoleLine', (input ?? {}) as Record<string, unknown>))
  orca.panels.handle('rotator.debug', () => rpc('debug', {}))
  orca.panels.handle('rotator.pins', () => rpc('pins', {}))
  orca.panels.handle('rotator.pin', (input) => rpc('pin', (input ?? {}) as Record<string, unknown>))
  orca.panels.handle('rotator.unpin', (input) => rpc('unpin', (input ?? {}) as Record<string, unknown>))
  // A check can take a while (GitHub, then Orca's plugin list).
  orca.panels.handle('rotator.update', (input) => rpc('update', (input ?? {}) as Record<string, unknown>, 60_000))

  return bridge
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  await activateThin(orca)
}

export function deactivate(): void {
  activeBridge?.stop()
  activeBridge = undefined
}
