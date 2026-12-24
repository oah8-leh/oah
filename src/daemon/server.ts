// `oahd` daemon server: owns the `Rotator` engine, file store, periodic ticks, live-usage watcher,
// and Unix domain socket JSON-RPC server serving `oah` CLI and the thin Orca plugin.
import { randomBytes } from 'node:crypto'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, watch, writeFileSync, writeSync, type FSWatcher } from 'node:fs'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveNodeRuntime } from '../cli/client.ts'
import { nodeCli, resolveOrcaCli, runRaw } from '../core/cli.ts'
import { Updater, type ExecLike, type FetchLike } from './updater.ts'
import { directQuotaUnavailable, managedProfileQuota } from './probes.ts'
import { Rotator, type Cli, type Deps, type HostLike, type StatusEvent } from '../core/engine.ts'
import { clockWords, PROVIDER_NAME } from '../core/labels.ts'
import { nodeHermesClient } from '../core/hermes-client.ts'
import { directoryFromWorktreeId, nodeOpenCodeClient } from '../core/opencode-client.ts'
import {
  DEFAULT_OPENCODE_RECOVERY_CONFIG,
  isHermesAgent,
  isOpenCodeAgent,
  OPENCODE_ERROR_WORDS,
  OPENCODE_STOP_WORDS,
  OpenCodeRecoveryManager,
  type OpenCodeClientLike,
  type OpenCodeHistoryEvent
} from '../core/opencode-recovery.ts'
import { liveFileName } from '../core/live-usage.ts'
import { findClaudeSession, parseSessionFile, readClaudeLoginInfo, resumeCommand, sessionFileName, shareTranscript, TERMINAL_HANDLE, within } from '../core/session-lookup.ts'
import { nodePaneJobs } from '../core/pane-jobs.ts'
import { homedir } from 'node:os'
import { ConsoleStatusLine, nodeFiles, type Files } from '../core/statusline-files.ts'
import { PROVIDERS, type Provider, type Snapshot } from '../core/types.ts'
import { VERSION } from '../core/version.ts'
import { createLineParser, encodeMessage, type RpcRequest, type RpcResponse, type WireMessage } from './ipc.ts'
import { OrcaTransport } from './orca-transport.ts'
import { FileStore, socketPathFor } from './store.ts'

const MAX_TICK_MS = 30_000
function tickMs(pollIntervalSeconds: number): number {
  return Math.min(MAX_TICK_MS, Math.max(15_000, pollIntervalSeconds * 1000))
}
function nextTickMs(period: number, due: number | undefined): number {
  return due === undefined ? period : Math.min(period, Math.max(1000, due + 250))
}
/** Whether a tick wanted at `at` replaces the one set for `setFor`. Right after a tick (`after`)
 *  the next one is set afresh. Otherwise (an agent event, a setting) the tick only ever comes
 *  sooner: an event that set it a full period off each time would hold it off for as long as
 *  events came more often than that, and busy sessions do (live: ticks 46 min apart while
 *  sessions ran, each taken for the computer having slept). */
export function tickReplaces(after: boolean, setFor: number | null, at: number): boolean {
  return after || setFor === null || at < setFor
}

const DAEMON_ENTRY = fileURLToPath(new URL('./main.ts', import.meta.url))
const CLI_ENTRY = fileURLToPath(new URL('../cli/main.ts', import.meta.url))

/** Checks whether an existing Unix socket already has a live listener so we never unlink a running daemon's socket. */
function probeLiveSocket(sockPath: string, timeoutMs = 600): Promise<boolean> {
  if (!existsSync(sockPath)) return Promise.resolve(false)
  return new Promise((resolve) => {
    let settled = false
    const done = (live: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        sock.destroy()
      } catch {
        // Ignore.
      }
      resolve(live)
    }
    const sock = createConnection(sockPath)
    const timer = setTimeout(() => done(false), timeoutMs)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    sock.on('connect', () => done(true))
    sock.on('error', () => done(false))
  })
}

export type DaemonOptions = {
  home?: string
  sockPath?: string
  cli?: Cli
  host?: HostLike
  files?: Files
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  log?: (msg: string) => void
  /** Set false in tests to disable background timers and fs.watch. */
  background?: boolean
  /** For the plugin's update checks (tests inject these). */
  fetch?: FetchLike
  exec?: ExecLike
  version?: string
  entryPath?: string
  /** OpenCode v2 API client (tests inject a stub). */
  opencode?: OpenCodeClientLike
  hermes?: OpenCodeClientLike
  /** Invoked after `stop()` completes (used by `main.ts` to remove PID file and exit). */
  onStop?: () => void
}

/** The version in a folder install's folder, from its orca-plugin.json. */
function folderVersion(path: string): string | undefined {
  try {
    const v = JSON.parse(readFileSync(join(path, 'orca-plugin.json'), 'utf8'))?.version
    return typeof v === 'string' ? v : undefined
  } catch {
    return undefined
  }
}

/** The plugin's update check waits this long after the daemon starts. */
const UPDATE_START_DELAY = 60_000

export class OahDaemon {
  readonly store: FileStore
  readonly sockPath: string
  readonly transport: OrcaTransport
  readonly rotator: Rotator
  readonly opencodeRecovery: OpenCodeRecoveryManager
  readonly hermesRecovery: OpenCodeRecoveryManager
  readonly consoleLine: ConsoleStatusLine
  readonly updater: Updater
  private updating: Promise<void> | undefined
  private readonly log: (msg: string) => void
  private readonly now: () => number
  private readonly startedAt: number
  private server: Server | null = null
  private clients = new Set<Socket>()
  private subscribers = new Set<Socket>()
  private bridgeSocket: Socket | null = null
  private bridgeSockets: Socket[] = []
  private bridgePending = new Map<string, { socket: Socket; resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private bridgeSeq = 0
  private tickTimer: ReturnType<typeof setTimeout> | null = null
  /** When the timer set is due to run the tick (`scheduleTick`). */
  private tickAt: number | null = null
  private tickInFlight = false
  private tickAgain = false
  private liveWatchers: FSWatcher[] = []
  private liveDebounce: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  private stopPromise: Promise<void> | null = null
  private sockInode: number | null = null
  private lastAccountListError: string | null = null
  private readonly background: boolean
  private readonly onStop?: () => void
  readonly bridgeToken: string
  private readonly bridgeTokenPath: string

  constructor(opts: DaemonOptions = {}) {
    this.store = new FileStore(opts.home)
    this.sockPath = opts.sockPath ?? socketPathFor(this.store.home)
    this.bridgeToken = randomBytes(24).toString('hex')
    this.bridgeTokenPath = join(this.store.home, 'oahd.bridge.token')
    this.onStop = opts.onStop
    const rawLog = opts.log ?? (() => undefined)
    this.log = (msg: string) => {
      if (msg.startsWith('orca account list failed:')) {
        if (msg === this.lastAccountListError) return
        this.lastAccountListError = msg
        rawLog(msg)
        return
      }
      if (this.lastAccountListError && msg.startsWith('Orca plugin bridge connected')) {
        this.lastAccountListError = null
      }
      rawLog(msg)
    }
    this.now = opts.now ?? (() => Date.now())
    this.startedAt = this.now()
    this.background = opts.background !== false

    this.transport = new OrcaTransport(() => this.store.loadConfig().orcaCliPath, this.log)
    const host: HostLike = opts.host ?? this.transport
    const cli: Cli = opts.cli ?? nodeCli(async () => this.store.loadConfig().orcaCliPath)

    const files = opts.files ?? nodeFiles()
    this.consoleLine = new ConsoleStatusLine(files, {
      host,
      settings: async () => this.store.settingValues(),
      log: this.log,
      now: this.now
    })

    const deps: Deps = {
      host,
      cli,
      now: this.now,
      sleep: opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      loadState: async () => this.store.loadState(),
      saveState: async (s) => this.store.saveState(s),
      config: async () => this.store.loadConfig(),
      log: this.log,
      notify: async (title, body) => {
        await host.call('notifications.show', { title, body }).catch((err: Error) => {
          this.log(`notify failed: ${err.message}`)
        })
      },
      publish: (snap) => {
        this.consoleLine.writeStatus(snap)
        this.broadcast('snapshot', snap)
      },
      loadUsage: async () => this.store.loadUsage(),
      saveUsage: async (c) => this.store.saveUsage(c),
      refreshProfileQuota: opts.cli ? undefined : managedProfileQuota(this.now, {
        load: () => this.store.loadQuotaRetries(),
        save: (retries) => this.store.saveQuotaRetries(retries)
      }),
      quotaStatus: opts.cli
        ? undefined
        : (accounts, seats) => ({
            added: this.store.autoLinkQuota(seats.filter((seat) => !directQuotaUnavailable(accounts, seat)).map((seat) => seat.key))
          }),
      readLive: async (liveKey) => this.store.readLive(liveFileName(liveKey)),
      readClaudeLogin: opts.cli ? undefined : (terminalId) => readClaudeLoginInfo(terminalId, (path) => files.read(path)),
      sessionModel: async (terminalId) => {
        if (!TERMINAL_HANDLE.test(terminalId)) return null
        const file = parseSessionFile(this.store.readLive(sessionFileName(terminalId)))
        return file ? { sessionId: file.sessionId, ...(file.model ? { model: file.model } : {}) } : null
      },
      loadSamples: async () => this.store.loadSamples(),
      saveSamples: async (s) => this.store.saveSamples(s),
      // What else runs in a pane's tab (a dev server, a build), looked at with `ps` and `lsof`
      // before a hand-off closes it; at most 5 s, null when it cannot be told.
      paneJobs: opts.cli ? undefined : nodePaneJobs(this.now),
      claudeResume: opts.cli ? undefined : async (terminalId) => {
        // At most 10 s: the limit sweep waits for it.
        const found = await within(findClaudeSession(terminalId, (fileName) => this.store.readLive(fileName)), 10_000, null)
        if (!found) return null
        // The account new sessions start on: its profile home, else (none selected) Claude's own.
        const listed = await cli.listAccounts().catch(() => null)
        const block = listed?.claude
        const active = Array.isArray(block?.accounts) ? block.accounts.find((a: any) => a?.id === block.activeAccountId) : undefined
        const target = typeof active?.home === 'string' ? active.home
          : block && block.activeAccountId === null ? (typeof block.systemDefaultHome === 'string' ? block.systemDefaultHome : join(homedir(), '.claude'))
          : undefined
        return { ...found, ready: shareTranscript(found, target), command: resumeCommand(found, target) }
      },
      opencodeRecoveryItems: () => this.opencodeRecovery?.items() ?? [],
      hermesRecoveryItems: () => this.hermesRecovery?.items() ?? []
    }

    this.rotator = new Rotator(deps)

    const formatLocalRecoveryWhy = (serviceLabel: string, ev: OpenCodeHistoryEvent): string => {
      const err = ev.errorCategory ? ` (${OPENCODE_ERROR_WORDS[ev.errorCategory]})` : ''
      const surface = ev.surface === 'chat' ? 'chat' : 'terminal'
      if (ev.outcome === 'succeeded') {
        return `${serviceLabel} ${surface} recovered on ${ev.toModel} after ${ev.attempt} ${ev.attempt === 1 ? 'attempt' : 'attempts'}${err}`
      }
      if (ev.outcome === 'model_switched') {
        return `attempt ${ev.attempt}/${ev.maxAttempts}: switched ${ev.fromModel} → ${ev.toModel}${err}`
      }
      if (ev.outcome === 'retried') {
        return `attempt ${ev.attempt}/${ev.maxAttempts}: retried ${ev.toModel}${err}`
      }
      const stop = ev.stopReason ? OPENCODE_STOP_WORDS[ev.stopReason] : 'stopped'
      const retryAt = ev.retryAfterAt ? ` (retry after ${clockWords(ev.retryAfterAt, ev.at)})` : ''
      return `${serviceLabel} ${surface} ${stop}${err}${retryAt}`
    }

    const focusedWorkspace = async () => {
      const list = await host.call('workspace.list').catch(() => null)
      const rows: any[] = Array.isArray(list?.workspaces) ? list.workspaces : Array.isArray(list) ? list : []
      const focused = rows.find((w) => w?.active || w?.focused) ?? rows[0]
      if (!focused) return null
      const workspaceId = typeof focused.id === 'string' ? focused.id : typeof focused.workspaceId === 'string' ? focused.workspaceId : undefined
      const directory =
        typeof focused.path === 'string'
          ? focused.path
          : typeof focused.directory === 'string'
            ? focused.directory
            : directoryFromWorktreeId(workspaceId)
      const hostId = typeof focused.hostId === 'string' ? focused.hostId : undefined
      return { ...(workspaceId ? { workspaceId } : {}), ...(directory ? { directory } : {}), ...(hostId ? { hostId } : {}) }
    }

    const sendTerminalPrompt = async (terminalId: string, text: string): Promise<void> => {
      await host.call('terminal.sendText', { terminalId, text, enter: true })
    }

    const recordRecoveryHistory = (provider: 'opencode' | 'hermes', serviceLabel: string, ev: OpenCodeHistoryEvent) => {
      const result =
        ev.outcome === 'model_switched'
          ? 'model'
          : ev.outcome === 'retried'
            ? 'retried'
            : ev.outcome === 'succeeded'
              ? 'resumed'
              : 'stopped'
      this.rotator.recordExternalHistory({
        at: ev.at,
        provider,
        ...(ev.terminalId ? { terminalId: ev.terminalId } : {}),
        from: ev.fromModel,
        to: ev.toModel,
        reason: provider === 'hermes' ? 'hermes_recovery' : 'opencode_recovery',
        result,
        why: formatLocalRecoveryWhy(serviceLabel, ev)
      })
    }

    const notifyRecovery = async (title: string, body: string) => {
      await host.call('notifications.show', { title, body }).catch((err: Error) => {
        this.log(`notify failed: ${err.message}`)
      })
    }

    const onRecoveryChange = () => {
      this.rotator.publishNow()
      this.scheduleTick()
    }

    this.opencodeRecovery = new OpenCodeRecoveryManager({
      serviceName: 'OpenCode',
      opencode: opts.opencode ?? nodeOpenCodeClient(),
      orca: {
        listTerminals: async () => (await cli.openCodeTerminals?.()) ?? [],
        listChats: async () => {
          const chats = (await cli.chats?.()) ?? []
          return chats
            .filter((c) => isOpenCodeAgent(c.agent))
            .map((c) => ({
              orcaSessionId: c.sessionId,
              agent: c.agent as 'opencode' | 'opencode2',
              state: c.state,
              ...(c.workspaceId ? { workspaceId: c.workspaceId } : {}),
              ...(directoryFromWorktreeId(c.workspaceId) ? { directory: directoryFromWorktreeId(c.workspaceId) } : {}),
              ...(c.title ? { title: c.title } : {}),
              ...(c.updatedAt !== undefined ? { updatedAt: c.updatedAt } : {}),
              ...(c.hostId ? { hostId: c.hostId } : {})
            }))
        },
        readTerminalDraft: (terminalId) => cli.draft(terminalId),
        sendChat: cli.sendChat ? (orcaSessionId, text) => cli.sendChat!(orcaSessionId, text) : undefined,
        sendTerminal: sendTerminalPrompt,
        focusedWorkspace
      },
      config: () => this.store.loadConfig().opencodeRecovery ?? DEFAULT_OPENCODE_RECOVERY_CONFIG,
      isPaused: () => this.rotator.isPaused,
      loadState: () => this.store.loadOpenCodeState(),
      saveState: (s) => this.store.saveOpenCodeState(s),
      recordHistory: (ev) => recordRecoveryHistory('opencode', 'OpenCode', ev),
      notify: notifyRecovery,
      log: this.log,
      now: this.now,
      onChange: onRecoveryChange
    })

    this.hermesRecovery = new OpenCodeRecoveryManager({
      serviceName: 'Hermes',
      opencode: opts.hermes ?? nodeHermesClient(),
      orca: {
        listTerminals: async () => (await cli.hermesTerminals?.()) ?? [],
        listChats: async () => {
          const chats = (await cli.chats?.()) ?? []
          return chats
            .filter((c) => isHermesAgent(c.agent))
            .map((c) => ({
              orcaSessionId: c.sessionId,
              agent: 'hermes' as const,
              state: c.state,
              ...(c.workspaceId ? { workspaceId: c.workspaceId } : {}),
              ...(directoryFromWorktreeId(c.workspaceId) ? { directory: directoryFromWorktreeId(c.workspaceId) } : {}),
              ...(c.title ? { title: c.title } : {}),
              ...(c.updatedAt !== undefined ? { updatedAt: c.updatedAt } : {}),
              ...(c.hostId ? { hostId: c.hostId } : {})
            }))
        },
        readTerminalDraft: (terminalId) => cli.draft(terminalId),
        sendChat: cli.sendChat ? (orcaSessionId, text) => cli.sendChat!(orcaSessionId, text) : undefined,
        sendTerminal: sendTerminalPrompt,
        focusedWorkspace
      },
      config: () => this.store.loadConfig().hermesRecovery ?? DEFAULT_OPENCODE_RECOVERY_CONFIG,
      isPaused: () => this.rotator.isPaused,
      loadState: () => this.store.loadHermesState(),
      saveState: (s) => this.store.saveHermesState(s),
      recordHistory: (ev) => recordRecoveryHistory('hermes', 'Hermes', ev),
      notify: notifyRecovery,
      log: this.log,
      now: this.now,
      onChange: onRecoveryChange
    })

    const fetchImpl: FetchLike =
      opts.fetch ?? ((url, init) => (globalThis as any).fetch(url, { ...init, signal: (AbortSignal as any).timeout?.(15_000) }))
    this.updater = new Updater({
      version: opts.version ?? VERSION,
      load: () => this.store.loadUpdate(),
      save: (s) => this.store.saveUpdate(s),
      fetch: fetchImpl,
      exec: opts.exec ?? runRaw,
      orcaCli: () => resolveOrcaCli(this.store.loadConfig().orcaCliPath),
      entryPath: opts.entryPath ?? DAEMON_ENTRY,
      now: this.now,
      notify: async (title, body) => {
        if (!opts.host && !this.transport.bridgeConnected) return false
        const res = (await host.call('notifications.show', { title, body })) as { delivered?: boolean } | undefined
        return res?.delivered !== false
      },
      log: this.log,
      settings: () => {
        const v = this.store.settingValues()
        return { autoUpdate: v.auto_update === true, checkEnabled: v.update_check !== false }
      },
      quiet: () => this.rotator.quiet(),
      folderVersion,
      onChange: (state) => this.broadcast('update', state)
    })
  }

  /** The update checks' share of the tick: never holds the tick up, one at a time. */
  private tickUpdater(): void {
    if (this.updating || this.now() - this.startedAt < UPDATE_START_DELAY) return
    this.updating = this.updater
      .tick()
      .catch((err) => this.log(`update tick failed: ${String((err as Error)?.message ?? err)}`))
      .finally(() => {
        this.updating = undefined
      })
  }

  /** The `console_statusline` setting, applied: the wrapper in, or out of, every workspace on
   *  this computer. Only a change of the setting removes it, never startup or a focus change. */
  private async applyStatusLine(on: boolean): Promise<string> {
    try {
      const said = on ? await this.consoleLine.installEverywhere() : await this.consoleLine.uninstallEverywhere()
      this.log(said)
      const line = await this.consoleLine.status().catch(() => null)
      if (line) this.broadcast('consoleLine', line)
      return said
    } catch (error) {
      const said = `Claude status line: ${String((error as Error)?.message ?? error)}`
      this.log(said)
      return said
    }
  }

  private acquireStartLock(): () => void {
    const lockPath = join(this.store.home, 'oahd.start.lock')
    const pidAlive = (pid: number): boolean => {
      if (!Number.isInteger(pid) || pid <= 0) return false
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    const tryOpen = (): number | null => {
      try {
        const fd = openSync(lockPath, 'wx', 0o600)
        try {
          writeSync(fd, `${process.pid}\n`)
        } catch {
          // Best-effort PID recording.
        }
        return fd
      } catch (err: any) {
        if (err?.code !== 'EEXIST') throw err
        return null
      }
    }
    let fd = tryOpen()
    if (fd === null) {
      try {
        const st = statSync(lockPath)
        const holderPid = Number.parseInt(readFileSync(lockPath, 'utf8').trim(), 10)
        const holderDead = Number.isInteger(holderPid) && holderPid > 0 && !pidAlive(holderPid)
        if (holderDead || Date.now() - st.mtimeMs > 15_000) {
          unlinkSync(lockPath)
          fd = tryOpen()
        }
      } catch {
        fd = tryOpen()
      }
    }
    if (fd === null) {
      throw Object.assign(new Error(`listen EADDRINUSE: another oahd is starting for ${this.sockPath}`), { code: 'EADDRINUSE' })
    }
    let lockIno: number | null = null
    try {
      lockIno = statSync(lockPath).ino
    } catch {
      lockIno = null
    }
    let released = false
    return () => {
      if (released) return
      released = true
      try {
        closeSync(fd!)
      } catch {
        // Ignore.
      }
      try {
        if (lockIno === null || statSync(lockPath).ino === lockIno) unlinkSync(lockPath)
      } catch {
        // Ignore.
      }
    }
  }

  async start(): Promise<void> {
    this.store.ensureDir()
    const releaseLock = this.acquireStartLock()
    try {
      if (await probeLiveSocket(this.sockPath)) {
        throw Object.assign(new Error(`listen EADDRINUSE: address already in use ${this.sockPath}`), { code: 'EADDRINUSE' })
      }
      this.store.removeStaleSocket(this.sockPath)
      await this.rotator.init()
      this.opencodeRecovery.init()
      this.hermesRecovery.init()
      // An update that restarted this daemon is done (or, much later, has failed).
      try {
        this.updater.resumeAfterRestart()
      } catch (err) {
        this.log(`update resume failed: ${String((err as Error)?.message ?? err)}`)
      }
      // On: workspaces added while the daemon was down get the status line too.
      if (this.store.settingValues().console_statusline === true) void this.applyStatusLine(true)

      await new Promise<void>((resolve, reject) => {
        const srv = createServer((socket) => this.onConnection(socket))
        srv.on('error', reject)
        srv.listen(this.sockPath, () => {
          this.server = srv
          try {
            chmodSync(this.sockPath, 0o600)
          } catch {
            // Best-effort socket permission hardening.
          }
          try {
            writeFileSync(this.bridgeTokenPath, `${this.bridgeToken}\n`, { mode: 0o600, encoding: 'utf8' })
            chmodSync(this.bridgeTokenPath, 0o600)
          } catch {
            // Best-effort bridge token file.
          }
          try {
            this.sockInode = statSync(this.sockPath).ino
          } catch {
            this.sockInode = null
          }
          resolve()
        })
      })
    } finally {
      releaseLock()
    }

    if (this.background) {
      this.ensureCliShim()
      this.startLiveWatcher()
      void this.runTick()
    }
    this.log(`oahd ${VERSION} listening on ${this.sockPath}`)
  }

  /** Keeps `~/.orca/oah/bin/oah` pointed at this OAH installation so hooks (`STOP_FAILURE_HOOK_COMMAND`) work out of the box. */
  private ensureCliShim(): void {
    try {
      const binDir = join(this.store.home, 'bin')
      mkdirSync(binDir, { recursive: true, mode: 0o700 })
      const shimPath = join(binDir, 'oah')
      const quote = (s: string) => `'${s.split("'").join("'\\''")}'`
      const runtime = resolveNodeRuntime()
      const envPrefix = runtime.electronRunAsNode ? 'ELECTRON_RUN_AS_NODE=1 ' : ''
      const content = `#!/bin/sh\n${envPrefix}exec ${quote(runtime.execPath)} ${quote(CLI_ENTRY)} "$@"\n`
      const current = existsSync(shimPath) ? readFileSync(shimPath, 'utf8') : null
      if (current !== content) {
        writeFileSync(shimPath, content, { mode: 0o755, encoding: 'utf8' })
        chmodSync(shimPath, 0o755)
      }
    } catch {
      // Best-effort CLI shim creation.
    }
  }

  private ownsSocketFile(): boolean {
    if (this.sockInode === null) return true
    try {
      return existsSync(this.sockPath) && statSync(this.sockPath).ino === this.sockInode
    } catch {
      return false
    }
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    this.stopped = true
    this.stopPromise = (async () => {
      this.updater.stop()
      if (this.tickTimer) {
        clearTimeout(this.tickTimer)
        this.tickTimer = null
      }
      if (this.liveDebounce) {
        clearTimeout(this.liveDebounce)
        this.liveDebounce = null
      }
      for (const w of this.liveWatchers) {
        try {
          w.close()
        } catch {
          // Ignore watcher close errors.
        }
      }
      this.liveWatchers = []
      this.clearBridge(new Error('oahd shutting down'))
      for (const sock of this.clients) sock.destroy()
      this.clients.clear()
      this.subscribers.clear()
      this.rotator.dispose()
      const removeSocket = this.ownsSocketFile()
      if (this.server) {
        await new Promise<void>((resolve) => this.server!.close(() => resolve()))
        this.server = null
      }
      if (removeSocket) {
        this.store.removeStaleSocket(this.sockPath)
        try {
          if (existsSync(this.bridgeTokenPath) && readFileSync(this.bridgeTokenPath, 'utf8').trim() === this.bridgeToken) {
            unlinkSync(this.bridgeTokenPath)
          }
        } catch {
          // Ignore.
        }
      }
    })()
    return this.stopPromise
  }

  private scheduleTick(after = false): void {
    if (this.stopped || !this.background) return
    if (this.tickInFlight && !after) {
      this.tickAgain = true
      return
    }
    const period = tickMs(this.store.loadConfig().pollIntervalSeconds)
    const dueCandidates = [
      this.rotator.countdownDueIn(),
      this.opencodeRecovery.nextDueIn(this.now()),
      this.hermesRecovery.nextDueIn(this.now())
    ].filter((d): d is number => d !== undefined)
    const due = dueCandidates.length ? Math.min(...dueCandidates) : undefined
    const delay = nextTickMs(period, due)
    const now = this.now()
    // (A timer that fired is a tick running: it sets the next one when it ends.)
    if (!tickReplaces(after, this.tickTimer ? this.tickAt : null, now + delay)) return
    if (this.tickTimer) clearTimeout(this.tickTimer)
    this.tickAt = now + delay
    this.tickTimer = setTimeout(() => {
      this.tickTimer = null
      this.tickAt = null
      void this.runTick()
    }, delay)
  }

  private async runTick(): Promise<void> {
    if (this.stopped) return
    if (this.tickInFlight) {
      this.tickAgain = true
      return
    }
    this.tickInFlight = true
    this.tickAgain = false
    if (this.server && !this.ownsSocketFile()) {
      this.tickInFlight = false
      this.log('socket replaced on disk; shutting down orphaned oahd')
      await this.stop()
      return
    }
    try {
      await this.rotator.tick()
      await this.opencodeRecovery.tick().catch((err) => this.log(`opencode recovery tick failed: ${String((err as Error)?.message ?? err)}`))
      await this.hermesRecovery.tick().catch((err) => this.log(`hermes recovery tick failed: ${String((err as Error)?.message ?? err)}`))
      if (!this.rotator.snapshot().error) this.lastAccountListError = null
      this.tickUpdater()
    } catch (err) {
      this.log(`tick failed: ${String((err as Error)?.message ?? err)}`)
    } finally {
      const again = this.tickAgain
      this.tickInFlight = false
      this.tickAgain = false
      if (again && !this.stopped && this.background) {
        if (this.tickTimer) clearTimeout(this.tickTimer)
        this.tickAt = this.now()
        this.tickTimer = setTimeout(() => {
          this.tickTimer = null
          this.tickAt = null
          void this.runTick()
        }, 0)
      } else {
        this.scheduleTick(true)
      }
    }
  }

  private startLiveWatcher(): void {
    const dirs = [this.store.liveDir, ...(this.store.fallbackLiveDir ? [this.store.fallbackLiveDir] : [])]
    for (const dir of dirs) {
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        if (!existsSync(dir)) continue
        const watcher = watch(dir, () => {
          if (this.liveDebounce) clearTimeout(this.liveDebounce)
          this.liveDebounce = setTimeout(() => {
            this.liveDebounce = null
            void this.rotator.syncLivePanes().catch(() => undefined)
          }, 250)
        })
        watcher.on('error', () => undefined)
        this.liveWatchers.push(watcher)
      } catch {
        // Live directory watching is best-effort.
      }
    }
  }

  private broadcast(event: string, data: unknown): void {
    const wire = encodeMessage({ type: 'event', event, data })
    for (const sock of this.subscribers) {
      try {
        sock.write(wire)
      } catch {
        this.subscribers.delete(sock)
      }
    }
  }


  private clearBridge(reason: Error): void {
    this.bridgeSocket = null
    this.bridgeSockets = []
    this.transport.setBridge(null)
    for (const pending of this.bridgePending.values()) pending.reject(reason)
    this.bridgePending.clear()
  }

  private rejectBridgeCalls(socket: Socket, reason: Error): void {
    for (const [id, pending] of this.bridgePending) {
      if (pending.socket !== socket) continue
      this.bridgePending.delete(id)
      pending.reject(reason)
    }
  }

  private callBridge(method: string, params?: unknown): Promise<unknown> {
    const sock = this.bridgeSocket
    if (!sock) return Promise.reject(new Error('Orca plugin bridge is not connected'))
    const id = `b${++this.bridgeSeq}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.bridgePending.delete(id)) reject(new Error(`Orca bridge timed out calling ${method}`))
      }, 30_000)
      this.bridgePending.set(id, {
        socket: sock,
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        }
      })
      try {
        sock.write(encodeMessage({ type: 'req', id, method: 'host.call', params: { method, params } }))
      } catch (err) {
        this.bridgePending.delete(id)
        clearTimeout(timer)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private onConnection(socket: Socket): void {
    this.clients.add(socket)
    socket.setEncoding('utf8')

    const parse = createLineParser(
      (msg: WireMessage) => {
        if (msg.type === 'res') {
          const pending = this.bridgePending.get(msg.id)
          if (!pending || pending.socket !== socket) return
          this.bridgePending.delete(msg.id)
          if (msg.ok) pending.resolve(msg.result)
          else pending.reject(new Error(msg.error?.message || 'Bridge call failed'))
          return
        }
        if (msg.type === 'req') {
          void this.handleRequest(socket, msg)
        }
      },
      {
        onOverflow: () => {
          this.log('IPC client exceeded buffer limit; closing socket')
          socket.destroy()
        }
      }
    )

    socket.on('data', (chunk) => parse(chunk.toString('utf8')))
    socket.on('close', () => {
      this.clients.delete(socket)
      this.subscribers.delete(socket)
      this.bridgeSockets = this.bridgeSockets.filter((s) => s !== socket && !s.destroyed)
      this.rejectBridgeCalls(socket, new Error('Orca plugin bridge disconnected'))
      if (this.bridgeSocket === socket) {
        const fallback = this.bridgeSockets.at(-1) ?? null
        if (fallback) {
          this.bridgeSocket = fallback
          this.log('Orca plugin bridge fell back to previous connection')
        } else {
          this.clearBridge(new Error('Orca plugin bridge disconnected'))
          this.log('Orca plugin bridge disconnected')
        }
      }
    })
    socket.on('error', () => {
      this.clients.delete(socket)
      this.subscribers.delete(socket)
    })
  }

  private async handleRequest(socket: Socket, req: RpcRequest): Promise<void> {
    const reply = (res: RpcResponse) => {
      try {
        socket.write(encodeMessage(res))
      } catch {
        // Client gone.
      }
    }
    try {
      const result = await this.dispatch(socket, req.method, (req.params ?? {}) as Record<string, any>)
      reply({ type: 'res', id: req.id, ok: true, result })
    } catch (err) {
      const e = err as Error & { code?: string }
      reply({ type: 'res', id: req.id, ok: false, error: { code: e.code, message: String(e?.message ?? err) } })
    }
  }

  async dispatch(socket: Socket | null, method: string, p: Record<string, any>): Promise<unknown> {
    switch (method) {
      case 'ping':
        return {
          version: VERSION,
          pid: process.pid,
          uptimeMs: Math.max(0, this.now() - this.startedAt),
          bridgeConnected: this.transport.bridgeConnected,
          entryPath: DAEMON_ENTRY
        }
      case 'subscribe':
        if (socket) {
          this.subscribers.add(socket)
          try {
            socket.write(encodeMessage({ type: 'event', event: 'snapshot', data: this.rotator.snapshot() }))
            socket.write(encodeMessage({ type: 'event', event: 'settings', data: this.store.settingValues() }))
          } catch {
            this.subscribers.delete(socket)
          }
        }
        return { ok: true, version: VERSION }
      case 'bridge.register':
        if (socket) {
          if (typeof p.token !== 'string' || p.token !== this.bridgeToken) {
            throw new Error('Invalid bridge token')
          }
          this.bridgeSockets = [...this.bridgeSockets.filter((s) => s !== socket && !s.destroyed), socket]
          this.bridgeSocket = socket
          this.transport.setBridge((m, params) => this.callBridge(m, params))
          this.log('Orca plugin bridge connected')
        }
        return { ok: true, version: VERSION }
      case 'snapshot': {
        if (p.refresh) this.rotator.notePresence()
        const targetServer = typeof p.server === 'string' ? p.server : undefined
        await Promise.all([this.rotator.accounts(!!p.refresh, !!p.refresh, p.directQuota === true, targetServer), this.rotator.refreshFocus()])
        if (!p.refresh) await this.rotator.syncLivePanes(false)
        return this.rotator.snapshot()
      }
      case 'pause': {
        if (typeof p.paused !== 'boolean') throw new Error('paused (boolean) is required')
        this.rotator.notePresence()
        await this.rotator.setPaused(p.paused)
        if (!p.paused) this.scheduleTick()
        return { paused: p.paused }
      }
      case 'setServerPaused': {
        if (typeof p.server !== 'string' || !p.server.trim() || typeof p.paused !== 'boolean') {
          throw new Error('server and paused (boolean) are required')
        }
        this.rotator.notePresence()
        const disabledServers = this.store.setServerDisabled(p.server.trim(), p.paused)
        await this.rotator.refreshServices()
        this.scheduleTick()
        return { disabledServers }
      }
      case 'setService': {
        const provider = String(p.provider ?? '') as Provider
        if (!(PROVIDERS as readonly string[]).includes(provider)) throw new Error(`Unknown service "${provider}"`)
        if (typeof p.enabled !== 'boolean') throw new Error('enabled (boolean) is required')
        this.rotator.notePresence()
        this.store.setSetting(`service_${provider}`, p.enabled)
        await this.rotator.refreshServices()
        if (p.enabled) this.scheduleTick()
        return { services: this.rotator.services }
      }
      case 'settings': {
        if (p.key !== undefined) {
          this.rotator.notePresence()
          const values = this.store.setSetting(String(p.key), p.value)
          if (p.key === 'console_statusline') await this.applyStatusLine(values.console_statusline === true)
          await this.rotator.refreshServices()
          this.consoleLine.invalidate()
          this.rotator.publishNow()
          this.broadcast('settings', values)
          if (p.key === 'auto_update' || p.key === 'update_check') this.broadcast('update', this.updater.state())
          this.scheduleTick()
          return values
        }
        return this.store.settingValues()
      }
      case 'moveSeat': {
        const target = p.target
        if (typeof target?.seatKey !== 'string' || (p.by !== -1 && p.by !== 1)) {
          throw new Error('seatKey and by (-1 or 1) are required')
        }
        this.rotator.notePresence()
        const order = await this.rotator.moveInOrder(target, p.by)
        this.scheduleTick()
        return { ok: true, order }
      }
      case 'clearCooldown': {
        const target = p.target
        if (typeof target?.seatKey !== 'string') throw new Error('seatKey is required')
        this.rotator.notePresence()
        await this.rotator.clearCooldown(target)
        return { ok: true }
      }
      case 'switchTo': {
        const target = p.target
        if (typeof target?.seatKey !== 'string') throw new Error('seatKey is required')
        this.rotator.notePresence()
        const accepted =
          p.acceptDraft === true && typeof p.draft?.terminalId === 'string' && typeof p.draft?.text === 'string'
            ? { terminalId: p.draft.terminalId, text: p.draft.text }
            : undefined
        // An early hand-off by hand: automatic hand-off stays on and goes on by its usual rules.
        const { message, switched, draft } = await this.rotator.forceTo(target, undefined, accepted)
        if (draft !== undefined) return { message, draft }
        if (switched) this.rotator.publishNow()
        return { message }
      }
      case 'handoff': {
        this.rotator.notePresence()
        const message = await this.rotator.swapFocused()
        return { message }
      }
      case 'nextAccount': {
        const provider = String(p.provider ?? 'claude') as Provider
        if (!(PROVIDERS as readonly string[]).includes(provider)) throw new Error(`Unknown service "${provider}"`)
        this.rotator.notePresence()
        const message = await this.rotator.selectNext(provider)
        return { message }
      }
      case 'handoffNow': {
        if (typeof p.terminalId !== 'string' || !p.terminalId || p.terminalId.startsWith('-')) throw new Error('terminalId is required')
        this.rotator.notePresence()
        const message = await this.rotator.handoffNow(p.terminalId)
        return message ? { ok: true, message } : { ok: true }
      }
      case 'keepTextHandoff': {
        if (typeof p.terminalId !== 'string' || !p.terminalId || p.terminalId.startsWith('-') || typeof p.acceptDraft !== 'string') throw new Error('terminalId and acceptDraft are required')
        this.rotator.notePresence()
        const message = await this.rotator.handoffNow(p.terminalId, p.acceptDraft)
        return message ? { ok: true, message } : { ok: true }
      }
      case 'dismissLow': {
        if (typeof p.terminalId !== 'string' || !p.terminalId || p.terminalId.startsWith('-')) throw new Error('terminalId is required')
        this.rotator.notePresence()
        this.rotator.dismissLow(p.terminalId)
        return { ok: true }
      }
      case 'waitHere': {
        if (typeof p.terminalId !== 'string' || !p.terminalId || p.terminalId.startsWith('-')) throw new Error('terminalId is required')
        this.rotator.notePresence()
        return { ok: true, message: await this.rotator.waitHere(p.terminalId) }
      }
      case 'moveBack': {
        if (typeof p.terminalId !== 'string' || !p.terminalId || p.terminalId.startsWith('-')) throw new Error('terminalId is required')
        this.rotator.notePresence()
        const res = await this.rotator.moveBack(p.terminalId)
        if (res.moved) this.rotator.publishNow()
        return res
      }
      case 'declineHandoff': {
        if (typeof p.terminalId !== 'string' || !p.terminalId || p.terminalId.startsWith('-')) throw new Error('terminalId is required')
        this.rotator.notePresence()
        await this.rotator.declineHandoff(p.terminalId)
        return { ok: true }
      }
      case 'cancelWaiting': {
        if (typeof p.terminalId !== 'string' || !p.terminalId || p.terminalId.startsWith('-')) throw new Error('terminalId is required')
        this.rotator.notePresence()
        await this.rotator.cancelWaiting(p.terminalId)
        return { ok: true }
      }
      case 'focus': {
        if (await this.rotator.refreshFocus({ focusPoll: true })) this.rotator.publishNow()
        return this.rotator.focused ? { focused: this.rotator.focused } : {}
      }
      case 'consoleLine': {
        if (typeof p.enabled !== 'boolean') return this.consoleLine.status()
        this.rotator.notePresence()
        // The status line is one setting for every workspace: `oah statusline install` turns it on.
        const values = this.store.setSetting('console_statusline', p.enabled)
        this.broadcast('settings', values)
        const said = await this.applyStatusLine(p.enabled)
        const now = await this.consoleLine.status()
        return { ...now, message: said }
      }
      case 'history': {
        const snap: Snapshot = this.rotator.snapshot()
        const limit = typeof p.limit === 'number' && p.limit > 0 ? p.limit : 50
        return snap.history.slice(-limit)
      }
      case 'event.status': {
        await this.rotator.onAgentStatus(p as StatusEvent)
        if ((p as StatusEvent)?.state !== 'working') {
          await this.opencodeRecovery.tick().catch((err) => this.log(`opencode recovery status tick failed: ${String((err as Error)?.message ?? err)}`))
          await this.hermesRecovery.tick().catch((err) => this.log(`hermes recovery status tick failed: ${String((err as Error)?.message ?? err)}`))
        }
        this.scheduleTick()
        return { ok: true }
      }
      case 'event.workspace': {
        this.rotator.notePresence()
        if (await this.rotator.refreshFocus({ focusPoll: true })) this.rotator.publishNow()
        // A workspace opened since the status line was turned on gets it too.
        if (this.store.settingValues().console_statusline === true) {
          await this.consoleLine.ensureFocused().catch((error: Error) => this.log(`console status line: ${error.message}`))
        }
        const line = await this.consoleLine.status().catch(() => null)
        if (line) this.broadcast('consoleLine', line)
        return { ok: true }
      }
      case 'event.launchBefore': {
        const agent = typeof p.agent === 'string' ? p.agent : ''
        const terminalId = typeof p.terminalId === 'string' ? p.terminalId : ''
        const workspaceId = typeof p.workspaceId === 'string' ? p.workspaceId : undefined
        if (agent && terminalId) this.rotator.noteLaunch(agent, terminalId, workspaceId)
        const info = await this.rotator.launchHostInfo(workspaceId)
        return { ok: true, ...info, skipShellWrappers: this.store.settingValues().skip_shell_wrappers !== false }
      }
      case 'event.presence': {
        this.rotator.notePresence()
        return { ok: true }
      }
      case 'event.stopFailure': {
        const result = await this.rotator.onStopFailure({
          sessionId: typeof p.sessionId === 'string' ? p.sessionId : undefined,
          terminalId: typeof p.terminalId === 'string' ? p.terminalId : undefined,
          workspaceId: typeof p.workspaceId === 'string' ? p.workspaceId : undefined,
          cwd: typeof p.cwd === 'string' ? p.cwd : undefined,
          error: typeof p.error === 'string' ? p.error : undefined
        })
        this.scheduleTick()
        return result
      }
      case 'active': {
        const targetServer = typeof p.server === 'string' ? p.server : undefined
        await this.rotator.accounts(false, false, false, targetServer)
        const snap = this.rotator.snapshot()
        const want = typeof p.provider === 'string' ? p.provider.toLowerCase() : undefined
        const activeSeats = snap.seats.filter((s) => s.active && (!want || s.provider === want))
        return {
          ...(snap.server ? { server: snap.server } : {}),
          active: activeSeats.map((s) => ({
            key: s.key,
            provider: s.provider,
            accountId: s.accountId,
            label: s.label,
            circuit: s.circuit ?? 'closed',
            ...(s.heldOut ? { heldOut: true } : {}),
            ...(s.cooldownUntil ? { cooldownUntil: s.cooldownUntil } : {}),
            usage: s.usage
          }))
        }
      }
      case 'pins': {
        return { pins: this.store.getPins() }
      }
      case 'pin': {
        if (typeof p.target !== 'string' || !p.target.trim() || typeof p.seatKey !== 'string' || !p.seatKey.trim()) {
          throw new Error('target (workspaceId or terminalId) and seatKey are required')
        }
        this.rotator.notePresence()
        const pins = this.store.setPin(p.target.trim(), p.seatKey.trim())
        await this.rotator.refreshServices()
        return { pins }
      }
      case 'unpin': {
        if (typeof p.target !== 'string' || !p.target.trim()) throw new Error('target is required')
        this.rotator.notePresence()
        const pins = this.store.removePin(p.target.trim())
        await this.rotator.refreshServices()
        return { pins }
      }
      case 'sync.export': {
        return this.store.exportConfig()
      }
      case 'sync.import': {
        if (!p.config || typeof p.config !== 'object') throw new Error('config object is required')
        const values = this.store.importConfig(p.config as Record<string, unknown>)
        await this.rotator.refreshServices()
        this.rotator.publishNow()
        this.broadcast('settings', values)
        this.scheduleTick()
        return { ok: true, settings: values }
      }
      case 'update': {
        switch (p.action) {
          case 'check':
            return this.updater.check(true)
          case 'install':
            return this.updater.start('user')
          case 'later':
            return this.updater.later()
          case 'skip':
            return this.updater.skip()
          case 'unskip':
            return this.updater.unskip()
          case 'dismiss':
            return this.updater.dismiss()
          default:
            if (!this.updater.state().install.pluginKey) await this.updater.refreshInstall().catch(() => undefined)
            return this.updater.state()
        }
      }
      case 'opencode.catalog': {
        const workspace =
          typeof p.workspaceId === 'string' || typeof p.directory === 'string'
            ? {
                ...(typeof p.workspaceId === 'string' ? { workspaceId: p.workspaceId } : {}),
                ...(typeof p.directory === 'string' ? { directory: p.directory } : {})
              }
            : undefined
        return this.opencodeRecovery.discoverCatalog(workspace)
      }
      case 'opencode.retry': {
        if (typeof p.sessionId !== 'string' || !p.sessionId.trim()) throw new Error('sessionId is required')
        this.rotator.notePresence()
        const res = await this.opencodeRecovery.retryNow(p.sessionId.trim())
        this.rotator.publishNow()
        this.scheduleTick()
        return res
      }
      case 'hermes.catalog': {
        const workspace =
          typeof p.workspaceId === 'string' || typeof p.directory === 'string'
            ? {
                ...(typeof p.workspaceId === 'string' ? { workspaceId: p.workspaceId } : {}),
                ...(typeof p.directory === 'string' ? { directory: p.directory } : {})
              }
            : undefined
        return this.hermesRecovery.discoverCatalog(workspace)
      }
      case 'hermes.retry': {
        if (typeof p.sessionId !== 'string' || !p.sessionId.trim()) throw new Error('sessionId is required')
        this.rotator.notePresence()
        const res = await this.hermesRecovery.retryNow(p.sessionId.trim())
        this.rotator.publishNow()
        this.scheduleTick()
        return res
      }
      case 'debug': {
        return {
          version: VERSION,
          pid: process.pid,
          home: this.store.home,
          sockPath: this.sockPath,
          bridgeConnected: this.transport.bridgeConnected,
          events: this.rotator.recentEvents
        }
      }
      case 'shutdown': {
        setTimeout(() => {
          void this.stop().then(() => this.onStop?.())
        }, 10)
        return { ok: true }
      }
      default:
        throw new Error(`Unknown RPC method "${method}"`)
    }
  }
}
