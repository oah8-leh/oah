// Command router for the `oah` CLI. Pure enough to test in-process with an injected `OahClient`.
import { existsSync, readFileSync } from 'node:fs'
import type { HistoryEntry, Snapshot } from '../core/types.ts'
import { VERSION } from '../core/version.ts'
import { logPathFor } from '../daemon/store.ts'
import type { OahClient } from './client.ts'
import { formatDaemonStatus, formatHistory, formatStatus, HELP_TEXT, resolveSeat } from './format.ts'

export type CliOutput = {
  code: number
  stdout: string
  stderr: string
}

const VALUE_FLAGS = new Set(['limit', 'session', 'terminal', 'workspace', 'cwd', 'error', 'server'])
const BOOL_FLAGS = new Set(['json', 'force', 'help'])

function parseArgs(argv: readonly string[]): { words: string[]; flags: Record<string, string | boolean> } {
  const words: string[] = []
  const flags: Record<string, string | boolean> = {}
  let positionalOnly = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (!positionalOnly && a === '--') {
      positionalOnly = true
      continue
    }
    if (!positionalOnly && a === '-h') {
      flags.help = true
      continue
    }
    if (!positionalOnly && a.startsWith('--')) {
      const eq = a.indexOf('=')
      const name = eq >= 0 ? a.slice(2, eq) : a.slice(2)
      const inlineVal = eq >= 0 ? a.slice(eq + 1) : undefined
      if (BOOL_FLAGS.has(name)) {
        if (inlineVal !== undefined) throw new Error(`Flag --${name} does not take a value.`)
        flags[name] = true
        continue
      }
      if (VALUE_FLAGS.has(name)) {
        if (inlineVal !== undefined) {
          flags[name] = inlineVal
        } else {
          const next = argv[i + 1]
          if (next === undefined || /^-(?!\d)/.test(next)) {
            throw new Error(`Flag --${name} requires a value.`)
          }
          flags[name] = next
          i++
        }
        continue
      }
      throw new Error(`Unknown flag "--${name}". Run \`oah help\`.`)
    }
    if (!positionalOnly && /^-(?!\d)/.test(a)) {
      throw new Error(`Unknown flag "${a}". Run \`oah help\`.`)
    }
    words.push(a)
  }
  return { words, flags }
}

function parseLimit(raw: string | boolean | undefined, fallback = 50): number {
  if (raw === undefined) return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`Invalid --limit value "${String(raw)}". Expected a positive integer.`)
  return n
}

function parseOnOff(word: string | undefined, fallback?: boolean): boolean {
  if (word === undefined) {
    if (fallback !== undefined) return fallback
    throw new Error('Specify "on" or "off".')
  }
  if (/^(on|yes|true|1)$/i.test(word)) return true
  if (/^(off|no|false|0)$/i.test(word)) return false
  throw new Error(`Expected "on" or "off", got "${word}".`)
}

function parseSettingValue(raw: string): string | number | boolean {
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw)
  return raw
}

export async function runCli(
  argv: readonly string[],
  client: OahClient,
  opts: { autoStart?: boolean; now?: () => number; stdin?: string } = {}
): Promise<CliOutput> {
  const json = argv.includes('--json')
  const ok = (text: string, data?: unknown, code = 0): CliOutput => ({
    code,
    stdout: `${json ? JSON.stringify(data ?? { message: text }, null, 2) : text}\n`,
    stderr: ''
  })

  try {
    const { words, flags } = parseArgs(argv)
    if (flags.help || words[0] === 'help') return ok(HELP_TEXT, { help: HELP_TEXT })

    const cmd = words[0] ?? 'status'

    // Daemon lifecycle commands do not auto-start unless asked.
    if (cmd === 'daemon') {
      const sub = words[1] ?? 'status'
      if (sub === 'status') {
        const info = await client.ping()
        return ok(formatDaemonStatus(info, client.sockPath), { running: !!info, sockPath: client.sockPath, ...(info ?? {}) })
      }
      if (sub === 'start') {
        const info = await client.ensureDaemon()
        return ok(formatDaemonStatus(info, client.sockPath), { running: true, sockPath: client.sockPath, ...info })
      }
      if (sub === 'stop') {
        const res = await client.stopDaemon()
        return ok(res.stopped ? `oahd stopped${res.pid ? ` (pid ${res.pid})` : ''}` : 'oahd is not running', res)
      }
      if (sub === 'restart') {
        await client.stopDaemon()
        const info = await client.ensureDaemon()
        return ok(formatDaemonStatus(info, client.sockPath), { running: true, sockPath: client.sockPath, ...info })
      }
      if (sub === 'logs') {
        const logFile = logPathFor(client.home)
        if (!existsSync(logFile)) return ok('No daemon log yet.', { logFile, lines: [] })
        const trimmed = readFileSync(logFile, 'utf8').trim()
        const lines = trimmed ? trimmed.split('\n') : []
        const limit = parseLimit(flags.limit)
        const tail = lines.slice(-limit)
        return ok(tail.join('\n'), { logFile, lines: tail })
      }
      throw new Error(`Unknown daemon subcommand "${sub}". Use: start, stop, restart, status, logs.`)
    }

    if (cmd === 'version') {
      const info = await client.ping()
      const text = info ? `oah ${VERSION} · oahd ${info.version} (pid ${info.pid})` : `oah ${VERSION} · oahd not running`
      return ok(text, { cli: VERSION, daemon: info?.version ?? null, pid: info?.pid ?? null })
    }

    // All other commands talk to `oahd` (auto-starting it by default).
    if (opts.autoStart !== false) await client.ensureDaemon()
    const serverFlag = typeof flags.server === 'string' ? flags.server : undefined
    const serverParam = serverFlag !== undefined ? { server: serverFlag === 'local' ? '' : serverFlag } : {}
    const snap = () => client.call<Snapshot>('snapshot', serverParam)

    // Resolve a seat from a words index and pair it with the snapshot's server, so every
    // seat-scoped request threads `server` through in one place instead of repeating the
    // `resolveSeat(await snap(), ...)` + `server: s.server ?? ''` shape.
    const seatTarget = async (wordIndex: number) => {
      const s = await snap()
      const seat = resolveSeat(s, words[wordIndex])
      return { seat, server: s.server ?? '' }
    }

    switch (cmd) {
      case 'status':
      case 'refresh': {
        const data = await client.call<Snapshot>('snapshot', { ...(cmd === 'refresh' ? { refresh: true } : {}), ...serverParam })
        return ok(formatStatus(data, VERSION, opts.now?.()), data)
      }
      case 'history': {
        const limit = parseLimit(flags.limit)
        const data = await client.call<HistoryEntry[]>('history', { limit })
        return ok(formatHistory(data), data)
      }
      case 'use': {
        const { seat, server } = await seatTarget(1)
        let res = await client.call<{ message: string; draft?: { terminalId: string; text: string } }>('switchTo', { target: { seatKey: seat.key, server } }, 120_000)
        if (res.draft && flags.force) {
          res = await client.call('switchTo', { target: { seatKey: seat.key, server }, acceptDraft: true, draft: res.draft }, 120_000)
        }
        const extra = res.draft ? '\nRun again with --force to hand it off anyway; that text will be lost.' : ''
        return ok(`${res.message}${extra}`, res, res.draft ? 2 : 0)
      }
      case 'handoff': {
        const res = await client.call<{ message: string }>('handoff', {}, 120_000)
        return ok(res.message, res)
      }
      case 'next': {
        const provider = (words[1] ?? 'claude').toLowerCase()
        const res = await client.call<{ message: string }>('nextAccount', { provider })
        return ok(res.message, res)
      }
      case 'pause':
      case 'resume': {
        const paused = cmd === 'pause'
        if (serverFlag && serverFlag !== 'local') {
          const res = await client.call<{ disabledServers: string[] }>('setServerPaused', { server: serverFlag, paused })
          return ok(`Automatic hand-off on ${serverFlag} ${paused ? 'paused' : 'resumed'}`, res)
        }
        const res = await client.call<{ paused: boolean }>('pause', { paused })
        return ok(`Automatic hand-off ${paused ? 'paused' : 'resumed'}`, res)
      }
      case 'service': {
        const provider = String(words[1] ?? '').toLowerCase()
        if (!provider) throw new Error('Usage: oah service <claude|codex|antigravity> on|off')
        const enabled = parseOnOff(words[2])
        const res = await client.call('setService', { provider, enabled })
        return ok(`${provider}: automatic hand-off ${enabled ? 'on' : 'off'}`, res)
      }
      case 'clear': {
        const { seat, server } = await seatTarget(1)
        await client.call('clearCooldown', { target: { seatKey: seat.key, server } })
        return ok(`${seat.label}: cooldown cleared`, { seatKey: seat.key, cleared: true })
      }
      case 'hold':
      case 'unhold': {
        throw new Error("Account pauses are managed in Orca Settings → AI Provider Accounts. OAH follows Orca's paused-account list.")
      }
      // Orca's own account order (Settings → AI Provider Accounts), written there: OAH reads it.
      // For hosts without an Orca window (a headless `orca serve`).
      case 'order': {
        const dir = words[1]
        if (dir !== 'up' && dir !== 'down') throw new Error('Usage: oah order up|down <account>')
        const { seat, server } = await seatTarget(2)
        const res = await client.call<{ order: string[] }>('moveSeat', { target: { seatKey: seat.key, server }, by: dir === 'up' ? -1 : 1 })
        return ok(`${seat.label} moved ${dir} in Orca's account order`, { seatKey: seat.key, direction: dir, order: res.order })
      }
      case 'up':
      case 'down': {
        const { seat, server } = await seatTarget(1)
        const res = await client.call<{ order: string[] }>('moveSeat', { target: { seatKey: seat.key, server }, by: cmd === 'up' ? -1 : 1 })
        return ok(`${seat.label} moved ${cmd} in Orca's account order`, { seatKey: seat.key, direction: cmd, order: res.order })
      }
      case 'settings':
      case 'config': {
        const sub = cmd === 'settings' ? 'get' : words[1] ?? 'get'
        if (sub === 'set') {
          const key = words[2]
          if (!key || words.length < 4) throw new Error('Usage: oah config set <key> <value>')
          const val = parseSettingValue(words.slice(3).join(' '))
          const all = await client.call<Record<string, unknown>>('settings', { key, value: val })
          return ok(`${key} = ${JSON.stringify(all[key])}`, all)
        }
        const all = await client.call<Record<string, unknown>>('settings', {})
        const key = sub === 'get' ? words[2] : sub
        if (key && key !== 'get') {
          if (!(key in all)) throw new Error(`Unknown setting "${key}".`)
          return ok(`${key} = ${JSON.stringify(all[key])}`, { [key]: all[key] })
        }
        const text = Object.keys(all)
          .map((k) => `${k} = ${JSON.stringify(all[k])}`)
          .join('\n')
        return ok(text, all)
      }
      case 'set': {
        const key = words[1]
        if (!key || words.length < 3) throw new Error('Usage: oah set <key> <value>')
        const val = parseSettingValue(words.slice(2).join(' '))
        const all = await client.call<Record<string, unknown>>('settings', { key, value: val })
        return ok(`${key} = ${JSON.stringify(all[key])}`, all)
      }
      case 'now': {
        if (!words[1]) throw new Error('Usage: oah now <terminalId>')
        const res = await client.call<{ ok: true; message?: string }>('handoffNow', { terminalId: words[1] }, 120_000)
        return ok(res.message ?? 'Handed off', res)
      }
      case 'notnow': {
        if (!words[1]) throw new Error('Usage: oah notnow <terminalId>')
        const res = await client.call('declineHandoff', { terminalId: words[1] })
        return ok('Waiting until you switch tabs', res)
      }
      case 'cancel': {
        if (!words[1]) throw new Error('Usage: oah cancel <terminalId>')
        const res = await client.call('cancelWaiting', { terminalId: words[1] })
        return ok('No longer waiting to hand off', res)
      }
      case 'statusline': {
        const sub = words[1] ?? 'status'
        if (sub === 'status') {
          const res = await client.call<{ installed: boolean; workspace?: string; reason?: string }>('consoleLine', {})
          const text = res.installed
            ? `Status line installed (${res.workspace ?? 'workspace'})`
            : `Status line not installed${res.reason ? `: ${res.reason}` : ''}`
          return ok(text, res)
        }
        if (sub === 'install' || sub === 'remove') {
          const res = await client.call<{ installed: boolean; message?: string }>('consoleLine', { enabled: sub === 'install' })
          return ok(res.message ?? (sub === 'install' ? 'Installed' : 'Removed'), res)
        }
        throw new Error(`Unknown statusline subcommand "${sub}". Use: status, install, remove.`)
      }
      case 'debug': {
        const res = await client.call('debug', {})
        return ok(JSON.stringify(res, null, 2), res)
      }
      case 'rpc': {
        const method = words[1]
        if (!method) throw new Error('Usage: oah rpc <method> [jsonParams]')
        const params = words[2] ? (JSON.parse(words[2]) as Record<string, unknown>) : {}
        const res = await client.call(method, params)
        return ok(JSON.stringify(res, null, 2), res)
      }
      case 'active': {
        const provider = words[1]?.toLowerCase()
        const res = await client.call<{ active: { key: string; provider: string; accountId: string; label: string; circuit: string; heldOut?: boolean }[] }>('active', provider ? { provider } : {})
        const text =
          res.active.length === 0
            ? 'No active account reported.'
            : res.active.map((a) => `${a.provider}: ${a.label} (${a.key}) [${a.circuit}]${a.heldOut ? ' paused in Orca' : ''}`).join('\n')
        return ok(text, res)
      }
      case 'pins': {
        const res = await client.call<{ pins: Record<string, string> }>('pins', {})
        const entries = Object.entries(res.pins)
        const text = entries.length === 0 ? 'No pinned workspaces or terminals.' : entries.map(([k, v]) => `${k} -> ${v}`).join('\n')
        return ok(text, res)
      }
      case 'pin': {
        const target = words[1]
        if (!target || !words[2]) throw new Error('Usage: oah pin <workspaceId|terminalId> <account>')
        const seat = resolveSeat(await snap(), words[2])
        const res = await client.call<{ pins: Record<string, string> }>('pin', { target, seatKey: seat.key })
        return ok(`Pinned ${target} -> ${seat.label} (${seat.key})`, res)
      }
      case 'unpin': {
        const target = words[1]
        if (!target) throw new Error('Usage: oah unpin <workspaceId|terminalId>')
        const res = await client.call<{ pins: Record<string, string> }>('unpin', { target })
        return ok(`Unpinned ${target}`, res)
      }
      case 'event': {
        const kind = words[1]
        if (kind !== 'stop-failure') throw new Error(`Unknown event "${kind ?? ''}". Use: stop-failure`)
        let piped: Record<string, unknown> = {}
        if (opts.stdin && opts.stdin.trim()) {
          try {
            const parsed = JSON.parse(opts.stdin)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) piped = parsed as Record<string, unknown>
          } catch {
            // Ignore malformed stdin payloads; flags/env still apply.
          }
        }
        const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
        const flag = (k: string): string | undefined => str(flags[k])
        const res = await client.call<{ handled: boolean; detail: string }>('event.stopFailure', {
          sessionId: flag('session') ?? str(piped.session_id) ?? str(piped.sessionId) ?? str(process.env.ORCA_AGENT_SESSION_ID),
          terminalId: flag('terminal') ?? str(piped.terminal_id) ?? str(piped.terminalId) ?? str(process.env.ORCA_TERMINAL_HANDLE),
          workspaceId: flag('workspace') ?? str(piped.workspace_id) ?? str(piped.workspaceId) ?? str(process.env.ORCA_WORKSPACE_ID) ?? str(process.env.ORCA_WORKTREE_ID),
          cwd: flag('cwd') ?? str(piped.cwd),
          error: flag('error') ?? str(piped.error) ?? str(piped.reason) ?? str(piped.error_details) ?? 'rate_limit'
        })
        return ok(res.detail, res)
      }
      case 'sync': {
        const sub = words[1]
        if (sub === 'export') {
          const res = await client.call('sync.export', {})
          return ok(JSON.stringify(res, null, 2), res)
        }
        if (sub === 'import') {
          const file = words[2]
          if (!file) throw new Error('Usage: oah sync import <config.json>')
          if (!existsSync(file)) throw new Error(`File not found: ${file}`)
          const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
          const res = await client.call('sync.import', { config: parsed })
          return ok(`Imported config from ${file}`, res)
        }
        throw new Error('Usage: oah sync export | import <file>')
      }
      default:
        throw new Error(`Unknown command "${cmd}". Run \`oah help\`.`)
    }
  } catch (err) {
    const message = String((err as Error)?.message ?? err)
    return {
      code: 1,
      stdout: json ? `${JSON.stringify({ ok: false, error: { message } }, null, 2)}\n` : '',
      stderr: json ? '' : `oah: ${message}\n`
    }
  }
}
