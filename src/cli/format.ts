// Human-readable output formatters and account resolution for the `oah` CLI.
import { accountGroups, HELD_WORDS, HISTORY_PROVIDER_NAME, minLeft, PROVIDER_NAME } from '../core/labels.ts'
import { OPENCODE_STOP_WORDS } from '../core/opencode-recovery.ts'
import { modelBuckets } from '../core/models.ts'
import type { HistoryEntry, Snapshot } from '../core/types.ts'
import type { DaemonPing } from './client.ts'

function pct(w?: { usedPercent: number; resetsAt?: number | null; reset?: boolean }, now?: number): string {
  if (!w || typeof w.usedPercent !== 'number' || !Number.isFinite(w.usedPercent)) return '-'
  if (w.reset || (now !== undefined && typeof w.resetsAt === 'number' && w.resetsAt <= now)) return '100% left'
  return `${Math.max(0, Math.min(100, Math.floor(100 - w.usedPercent)))}% left`
}

function resetTag(w?: { resetsAt?: number | null; reset?: boolean }, now = Date.now()): string {
  if (!w || w.reset || typeof w.resetsAt !== 'number' || w.resetsAt <= now) return ''
  return ` (${span(w.resetsAt - now)})`
}

export function span(ms: number): string {
  if (!(ms > 0) || !Number.isFinite(ms)) return 'now'
  if (ms < 30_000) return '<1m'
  const m = Math.round(ms / 60_000)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h${m % 60 ? `${m % 60}m` : ''}`
  return `${Math.round(h / 24)}d`
}

export function formatStatus(snap: Snapshot, version: string, now = Date.now()): string {
  const out: string[] = []
  const mode = snap.mode === 'my-order' ? "Orca's order" : 'Auto'
  const timing = snap.atLimitOnly ? 'At limit' : 'Early when away'
  const where = snap.server ? ` · server ${snap.server}` : ''
  const serverPaused = snap.server && snap.serverPaused ? ' (automation paused)' : ''
  const header = `OAH ${version} · ${snap.paused ? 'Paused' : `${mode} · ${timing}`}${snap.held ? ' · held' : ''}${where}${serverPaused}`
  out.push(header)
  if (snap.sshHost) out.push('', `SSH target ${snap.sshHost}: Orca manages no accounts there; sessions are left alone.`)
  if (snap.held === 'orca-account-switching') out.push('', HELD_WORDS[snap.held].body)

  const groups = accountGroups(snap, now)

  if (groups.length === 0) {
    out.push('', 'No managed accounts reported by Orca yet.')
  }

  for (const { provider: p, seats } of groups) {
    out.push('')
    const orcaOff = !snap.held && snap.orcaAutoSwitchOff?.includes(p) ? '  (off in Orca Settings)' : ''
    const off = !orcaOff && snap.services?.[p] === false ? '  (automatic hand-off off)' : ''
    const onScreen = snap.focused === p ? '  · on screen' : ''
    out.push(`${PROVIDER_NAME[p] ?? p}${orcaOff}${off}${onScreen}`)
    // As the panel: the account the session on screen runs on is "active"; where new sessions
    // start, when that is another account, is "new sessions".
    const elsewhere = seats.some((x) => x.inUse)
    for (const s of seats) {
      const cooling = s.cooldownUntil && s.cooldownUntil > now
      const inUse = s.inUse || (s.active && !elsewhere)
      // Each model's own weekly window after the account's: one of them used up is that model
      // used up on the account, not the account.
      const models = s.usage?.known ? modelBuckets(s.usage).map((b) => ` · ${b.name} ${pct(b, now)}`).join('') : ''
      const monthly = s.usage?.known && s.usage.monthly ? ` · month ${pct(s.usage.monthly, now)}${resetTag(s.usage.monthly, now)}` : ''
      const spent = (s.modelOut ?? []).filter((m) => m.until > now).map((m) => `  ${m.name} used up here (${span(m.until - now)})`).join('')
      const usage = s.usage?.known
        ? `5h ${pct(s.usage.session, now)}${resetTag(s.usage.session, now)} · week ${pct(s.usage.weekly, now)}${resetTag(s.usage.weekly, now)}${monthly}${models}`
        : s.usage?.reason === 'no-subscription'
          ? 'plan unavailable'
          : 'no usage yet'
      // As the panel: a window with 10 % or less left is "drained", 20 % or less "low", ahead of
      // in use; an account used up by its reading alone is not on cooldown, and is not "ready".
      // Paused in Orca: said in place of "ready", and beside any other state.
      const left = minLeft(s, now)
      const standing = cooling
        ? `limited ${span(s.cooldownUntil! - now)}`
        : left !== undefined && left <= 10
          ? 'drained'
          : left !== undefined && left <= 20
            ? 'low'
            : inUse
              ? 'active'
              : s.active
                ? 'new sessions'
                : s.heldOut
                  ? 'paused in Orca'
                  : 'ready'
      const state = s.heldOut && standing !== 'paused in Orca' ? `${standing}, paused in Orca` : standing
      const circuit = s.circuit && s.circuit !== 'closed' ? `  [${s.circuit.replace('_', '-')}]` : ''
      const runway = s.runwayMs !== undefined ? `  ~${span(s.runwayMs)} left` : ''
      out.push(`  ${inUse ? '●' : '○'} ${s.label}  ${state}  ${usage}${runway}${circuit}${spent}`)
    }
  }

  if ((snap.waiting ?? []).length > 0) {
    out.push('', 'Waiting to hand off:')
    for (const w of snap.waiting) {
      const due = w.wakeAt > now ? `in ${span(w.wakeAt - now)}` : 'now'
      const screen = w.activeSince !== undefined ? ' · on screen' : ''
      out.push(`  ${PROVIDER_NAME[w.agent] ?? w.agent} ${w.terminalId} · ${due}${screen}`)
    }
  }

  if (snap.opencodeRecovery?.length) {
    out.push('', 'OpenCode local recovery:')
    for (const r of snap.opencodeRecovery) {
      const stop = r.stopReason ? ` · ${OPENCODE_STOP_WORDS[r.stopReason] ?? r.stopReason}` : ''
      out.push(`  [${r.status}] ${r.currentModel} (${r.attempt}/${r.maxAttempts})${stop}`)
    }
  }

  if (snap.hermesRecovery?.length) {
    out.push('', 'Hermes local recovery:')
    for (const r of snap.hermesRecovery) {
      const stop = r.stopReason ? ` · ${OPENCODE_STOP_WORDS[r.stopReason] ?? r.stopReason}` : ''
      out.push(`  [${r.status}] ${r.currentModel} (${r.attempt}/${r.maxAttempts})${stop}`)
    }
  }

  if (snap.error) out.push('', `Cannot read accounts: ${snap.error}`)
  return out.join('\n')
}

export function formatHistory(entries: HistoryEntry[]): string {
  if (!entries.length) return 'No hand-off history yet.'
  return entries
    .map((e) => {
      const ts = Number.isFinite(e.at) ? new Date(e.at).toISOString().replace('T', ' ').slice(0, 19) : 'unknown-time'
      const prov = HISTORY_PROVIDER_NAME[e.provider] ?? e.provider
      const route = e.from || e.to ? ` ${e.from ?? '?'} -> ${e.to ?? '?'}` : ''
      const note = e.why || e.detail ? ` — ${e.why ?? e.detail}` : ''
      return `${ts}  ${prov}  [${e.result}]${route} (${e.reason})${note}`
    })
    .join('\n')
}

export function formatDaemonStatus(info: DaemonPing | null, sockPath: string): string {
  if (!info) return `oahd is not running (socket: ${sockPath})`
  const bridge = info.bridgeConnected ? 'connected' : 'standalone (no Orca plugin bridge)'
  return [
    `oahd ${info.version} running (pid ${info.pid})`,
    `  uptime: ${span(info.uptimeMs)}`,
    `  socket: ${sockPath}`,
    `  orca bridge: ${bridge}`
  ].join('\n')
}

export function resolveSeat(snap: Snapshot, query: string | undefined): Snapshot['seats'][number] {
  if (!query?.trim()) throw new Error('Name an account. Run `oah status` to see them.')
  const raw = query.trim()
  const seats = snap.seats ?? []
  const colon = raw.indexOf(':')
  const scoped = colon > 0 ? seats.filter((s) => s.provider === raw.slice(0, colon).toLowerCase()) : []
  const pool = scoped.length ? scoped : seats
  const want = (scoped.length ? raw.slice(colon + 1) : raw).toLowerCase()

  const exact =
    seats.find((s) => s.key.toLowerCase() === raw.toLowerCase()) ??
    pool.find((s) => s.accountId.toLowerCase() === want || s.label.toLowerCase() === want)
  if (exact) return exact

  const partial = pool.filter((s) => s.label.toLowerCase().includes(want) || s.accountId.toLowerCase().includes(want))
  if (partial.length === 1) return partial[0]!
  if (partial.length > 1) {
    throw new Error(`"${query}" matches ${partial.length} accounts: ${partial.map((s) => s.key).join(', ')}`)
  }
  throw new Error(`No account matching "${query}". Run \`oah status\` to see them.`)
}

export const HELP_TEXT = [
  'oah — Orca Auto Hand-off CLI',
  '',
  'Usage: oah <command> [options]',
  '',
  'Status & inspection:',
  '  oah [status] [--json]               Accounts, usage, cooldowns, circuit state, waiting sessions and local recoveries',
  '  oah active [service] [--json]       Active account(s) for scripts and external agents',
  '  oah refresh [--json]                Ask Orca to refresh usage, then show status',
  '  oah history [--limit N] [--json]    Recent hand-off and OpenCode/Hermes local recovery history',
  '  oah debug [--json]                  Daemon health and recent status events',
  '  oah version [--json]                CLI and daemon version',
  '',
  'Account & hand-off controls:',
  '  oah use <account> [--force]         Select <account> and hand off the on-screen session',
  '  oah handoff                         Hand off the focused workspace session',
  '  oah next [service]                  Select the next healthy account for new sessions',
  '  oah pause | resume                  Turn automatic hand-off off or on globally',
  '  oah service <service> on|off        Turn automatic hand-off on or off for one service',
  '  oah clear <account>                 Clear an account cooldown / reset circuit breaker',
  "  oah order up|down <account>         Move an account in Orca's own account order (for hosts without an Orca window)",
  '  oah pin <id> <account>              Pin a workspace or terminal to one account',
  '  oah unpin <id> | oah pins           Remove or list explicit pins',
  '',
  'Hooks, sync & sessions:',
  '  oah event stop-failure              Instant Claude StopFailure hook trigger',
  '  oah sync export | import <file>     Export or import portable config JSON',
  '  oah session                         Persistent NDJSON stdio session attached to oahd',
  '  oah rpc <method> [json]             Call a raw daemon RPC method',
  '',
  'Waiting session responses:',
  '  oah now <terminalId>                Hand off a waiting on-screen session now',
  '  oah notnow <terminalId>             Wait until you switch tabs',
  '  oah cancel <terminalId>             Cancel a waiting hand-off',
  '',
  'Configuration & status line:',
  '  oah config [get [key]]              Show settings',
  '  oah config set <key> <value>        Change a setting (aliases: settings, set)',
  '  oah statusline [status|install|remove]  Manage the Claude Code status line',
  '  oah statusline antigravity             Render Antigravity account quotas',
  '  oah statusline codex                   Serve the Codex status line over MCP',
  '',
  'Daemon:',
  '  oah daemon start|stop|restart|status|logs',
  '',
  'Flags:',
  '  --json           Print machine-readable JSON output',
  '  --force          Proceed over unsent text that cannot go along (`oah use`)',
  '  --server <id>    Target a paired Orca server (or `local`)',
  '  --limit <N>      Maximum history or log lines to print',
  '  -h, --help       Show this help'
].join('\n')
