// Unix socket RPC client for `oahd`, with on-demand daemon auto-start and lifecycle helpers.
import { spawn } from 'node:child_process'
import { existsSync, openSync, closeSync, readFileSync, mkdirSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compareVersions } from '../core/update.ts'
import { VERSION } from '../core/version.ts'
import { createLineParser, encodeMessage, type WireMessage } from '../daemon/ipc.ts'
import { logPathFor, pidPathFor, resolveOahHome, rotateLogIfNeeded, socketPathFor } from '../daemon/store.ts'

export type NodeRuntime = { execPath: string; electronRunAsNode: boolean }

function pathBase(p: string): string {
  const parts = p.split(/[\\/]/)
  return parts[parts.length - 1] ?? ''
}

function findOnPath(
  name: string,
  envPath: string | undefined,
  platform: string,
  exists: (p: string) => boolean
): string | undefined {
  const dirs = (envPath ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean)
  const names = platform === 'win32' && !name.endsWith('.exe') ? [`${name}.exe`, name] : [name]
  for (const dir of dirs) {
    for (const candidate of names) {
      const full = join(dir, candidate)
      if (exists(full)) return full
    }
  }
  return undefined
}

/** Resolves a JS/TS runtime executable that can run OAH's daemon/CLI scripts.
 *  - Under Electron (`Orca Helper`), `process.execPath` runs scripts with `ELECTRON_RUN_AS_NODE=1`.
 *  - Under Orca 1.4.321+'s compiled Bun AOT plugin host (`orca-runtime` / `orcad`), `process.execPath`
 *    is a compiled CLI binary that rejects script paths (`Unknown command: …`), so we resolve Orca's
 *    sibling `Orca Helper` / Electron binary first, then `node` (or `bun`) on PATH. */
export function resolveNodeRuntime(opts?: {
  execPath?: string
  versions?: Record<string, string | undefined>
  platform?: string
  envPath?: string
  exists?: (p: string) => boolean
}): NodeRuntime {
  const execPath = opts?.execPath ?? process.execPath
  const versions = opts?.versions ?? (process.versions as Record<string, string | undefined>)
  const platform = opts?.platform ?? process.platform
  const envPath = opts?.envPath ?? process.env.PATH
  const exists = opts?.exists ?? existsSync

  if (versions.electron) return { execPath, electronRunAsNode: true }

  const base = pathBase(execPath).toLowerCase()
  const isCompiledOrcaRuntime =
    base === 'orca-runtime' ||
    base === 'orca-runtime.exe' ||
    base === 'orcad' ||
    base === 'orcad.exe' ||
    (!!versions.bun && base !== 'bun' && base !== 'bun.exe')

  if (!isCompiledOrcaRuntime) return { execPath, electronRunAsNode: false }

  if (platform === 'darwin') {
    const marker = '/Contents/'
    const idx = execPath.indexOf(marker)
    const candidates = [
      ...(idx > 0 ? [join(execPath.slice(0, idx), 'Contents', 'Frameworks', 'Orca Helper.app', 'Contents', 'MacOS', 'Orca Helper')] : []),
      '/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper'
    ]
    for (const helper of candidates) {
      if (exists(helper)) return { execPath: helper, electronRunAsNode: true }
    }
  } else {
    const resourcesMarker = platform === 'win32' ? '\\resources\\' : '/resources/'
    const idx = execPath.toLowerCase().indexOf(resourcesMarker)
    if (idx > 0) {
      const appDir = execPath.slice(0, idx)
      for (const name of platform === 'win32' ? ['Orca.exe', 'orca.exe'] : ['orca', 'orca-ide']) {
        const helper = join(appDir, name)
        if (exists(helper)) return { execPath: helper, electronRunAsNode: true }
      }
    }
  }

  for (const bin of ['node', 'bun']) {
    const found = findOnPath(bin, envPath, platform, exists)
    if (found) return { execPath: found, electronRunAsNode: false }
  }
  return { execPath: 'node', electronRunAsNode: false }
}

export type DaemonPing = {
  version: string
  pid: number
  uptimeMs: number
  bridgeConnected: boolean
  entryPath?: string
}

/** Singleflight map per socket path so concurrent `ensureDaemon()` callers never spawn duplicate daemons. */
const inflightStarts = new Map<string, Promise<DaemonPing>>()

export class OahClient {
  readonly home: string
  readonly sockPath: string
  private seq = 0

  constructor(home: string = resolveOahHome(), sockPath?: string) {
    this.home = home
    this.sockPath = sockPath ?? socketPathFor(home)
  }

  /** Sends a single JSON-RPC request over a short-lived Unix socket connection. */
  call<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    const id = `c${++this.seq}-${Math.random().toString(36).slice(2, 7)}`
    return new Promise<T>((resolvePromise, rejectPromise) => {
      let settled = false
      let sock: Socket | null = null
      const done = (err: Error | null, val?: T) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          sock?.end()
          sock?.destroy()
        } catch {
          // Ignore close errors.
        }
        if (err) rejectPromise(err)
        else resolvePromise(val as T)
      }
      const timer = setTimeout(() => done(new Error(`oahd timed out on ${method}`)), timeoutMs)
      try {
        sock = createConnection(this.sockPath)
      } catch (err) {
        done(err as Error)
        return
      }
      sock.setEncoding('utf8')
      const parse = createLineParser((msg: WireMessage) => {
        if (msg.type === 'res' && msg.id === id) {
          if (msg.ok) done(null, msg.result as T)
          else done(new Error(msg.error.message))
        }
      })
      sock.on('data', (chunk) => parse(chunk.toString('utf8')))
      sock.on('error', (err) => done(err))
      sock.on('close', () => {
        if (!settled) done(new Error(`oahd closed connection during ${method}`))
      })
      sock.on('connect', () => {
        sock!.write(encodeMessage({ type: 'req', id, method, params }))
      })
    })
  }

  async ping(timeoutMs = 1500): Promise<DaemonPing | null> {
    if (!existsSync(this.sockPath)) return null
    try {
      return await this.call<DaemonPing>('ping', {}, timeoutMs)
    } catch {
      return null
    }
  }

  /** Ensures `oahd` is running (and matches our version/entrypoint), spawning it detached on demand if needed. */
  async ensureDaemon(daemonEntry?: string): Promise<DaemonPing> {
    const entry = resolve(daemonEntry ?? resolveDaemonEntry())
    const key = `${this.sockPath}|${entry}`
    const pending = inflightStarts.get(key)
    if (pending) return pending
    const run = this.ensureDaemonOnce(entry).finally(() => {
      if (inflightStarts.get(key) === run) inflightStarts.delete(key)
    })
    inflightStarts.set(key, run)
    return run
  }

  private async ensureDaemonOnce(entry: string): Promise<DaemonPing> {
    const existing = await this.ping()
    if (existing) {
      // Keep any running daemon that is the same or newer version (prevent older CLI binaries or
      // plugin copies from downgrading a newer running oahd and causing startup flapping).
      const upToDate = compareVersions(existing.version, VERSION) >= 0
      // Another install of the same/newer version (the Orca plugin's copy beside a separately
      // installed `oah`) runs it from elsewhere: that daemon is kept, or the two would keep
      // restarting each other. It is replaced only when its own entry file is gone.
      const entryUsable = !existing.entryPath || existing.entryPath === entry || existsSync(existing.entryPath)
      if (upToDate && entryUsable) return existing
      await this.stopDaemon().catch(() => undefined)
    }

    mkdirSync(this.home, { recursive: true, mode: 0o700 })
    const logPath = logPathFor(this.home)
    rotateLogIfNeeded(logPath)
    const logFd = openSync(logPath, 'a', 0o600)
    let spawnError: Error | null = null
    const runtime = resolveNodeRuntime()
    try {
      const child = spawn(runtime.execPath, [entry], {
        cwd: homedir(),
        detached: true,
        stdio: ['ignore', logFd, logFd],
        env: {
          ...process.env,
          OAH_HOME: this.home,
          ...(runtime.electronRunAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {})
        }
      })
      child.once('error', (err) => {
        spawnError = err instanceof Error ? err : new Error(String(err))
      })
      child.unref()
    } finally {
      closeSync(logFd)
    }

    const deadline = Date.now() + 6000
    while (Date.now() < deadline) {
      if (spawnError) throw new Error(`oahd failed to spawn: ${(spawnError as Error).message}`)
      await new Promise((r) => setTimeout(r, 80))
      const up = await this.ping(500)
      if (up) return up
    }
    if (spawnError) throw new Error(`oahd failed to spawn: ${(spawnError as Error).message}`)
    throw new Error(`oahd failed to start within 6s. Check ${logPath}`)
  }

  async stopDaemon(): Promise<{ stopped: boolean; pid?: number }> {
    const info = await this.ping(1000)
    if (info) {
      await this.call('shutdown', {}, 3000).catch(() => undefined)
      const deadline = Date.now() + 3000
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 60))
        if (!(await this.ping(300))) return { stopped: true, pid: info.pid }
      }
      try {
        process.kill(info.pid, 'SIGTERM')
      } catch {
        // Already exited.
      }
      const killDeadline = Date.now() + 2000
      while (Date.now() < killDeadline) {
        try {
          process.kill(info.pid, 0)
        } catch {
          break
        }
        await new Promise((r) => setTimeout(r, 60))
      }
      return { stopped: true, pid: info.pid }
    }
    const pidFile = pidPathFor(this.home)
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8').trim())
      if (Number.isFinite(pid) && pid > 0) {
        try {
          process.kill(pid, 'SIGTERM')
          const killDeadline = Date.now() + 2000
          while (Date.now() < killDeadline) {
            try {
              process.kill(pid, 0)
            } catch {
              break
            }
            await new Promise((r) => setTimeout(r, 60))
          }
          return { stopped: true, pid }
        } catch {
          // Stale PID.
        }
      }
    }
    return { stopped: false }
  }
}

export function resolveDaemonEntry(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  return resolve(here, '..', 'daemon', 'main.ts')
}
