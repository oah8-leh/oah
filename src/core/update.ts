// Update checks for the plugin itself, pure: version compare, picking the newest release tag, when
// the next check and the next automatic update are due, and how this copy was installed. The daemon
// (daemon/updater.ts) does the fetching, the `orca plugin update` call and the saving.

/** The GitHub repository releases are tagged in (`vX.Y.Z`): what `orca plugin update` moves a
 *  Git install to, so the newest tag is the newest version an update can reach. */
export const REPOSITORY = 'oah8-leh/oah'
export const REPOSITORY_URL = `https://github.com/${REPOSITORY}`
export const WEBSITE_URL = 'https://oah8-leh.github.io/oah/'
export const INSTALL_COMMAND = `orca plugin install ${REPOSITORY}`

export const HOUR = 3_600_000
/** Between checks. */
export const CHECK_EVERY = 12 * HOUR
/** Spread over this much after `CHECK_EVERY`, so many installs do not ask at the same minute. */
export const CHECK_JITTER = 30 * 60_000
/** After a failed check: 1 h, 2 h, 4 h, … never more than `CHECK_EVERY`. */
export const CHECK_BACKOFF = HOUR
/** A new version waits this long after it was first seen before it is installed by itself. */
export const AUTO_SOAK = HOUR
/** Failed automatic updates of one version are tried again after these waits, then left to the user. */
export const AUTO_RETRY = [HOUR, 6 * HOUR, 24 * HOUR] as const
/** No sign of the user at Orca for this long before an automatic update. */
export const AUTO_AWAY = 10 * 60_000
/** "Remind me later". */
export const REMIND_LATER = 24 * HOUR
/** An update that has not brought a new version after this long has failed. */
export const PENDING_TIMEOUT = 5 * 60_000
/** Entries kept in the Update tab's log. */
export const LOG_SIZE = 20

export type Version = [number, number, number]

/** `x.y.z` or `vx.y.z` as numbers; anything else (pre-releases too) is not a version here. */
export function parseVersion(text: unknown): Version | null {
  if (typeof text !== 'string') return null
  const m = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(text.trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

/** Below 0 when `a` is older than `b`, 0 when the same, above 0 when newer. Unparsable is oldest. */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a)
  const y = parseVersion(b)
  if (!x || !y) return x ? 1 : y ? -1 : 0
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!
  return 0
}

/** The newest `vX.Y.Z` among tag names, without the `v`; undefined when there is none. */
export function latestTag(names: readonly string[]): string | undefined {
  let best: string | undefined
  for (const name of names) {
    if (!name.startsWith('v')) continue
    const v = name.slice(1)
    if (!parseVersion(v)) continue
    if (!best || compareVersions(v, best) > 0) best = v
  }
  return best
}

/** How this copy of the plugin was installed, from `orca plugin list --json`. */
export type InstallKind =
  /** From a Git repository: `orca plugin update` moves it to the newest version tag. */
  | 'git'
  /** From a catalog: moves to the release the catalog offers. */
  | 'catalog'
  /** From a folder: an update copies the folder again. */
  | 'folder'
  /** A development plugin (`orca plugin dev load`): reloaded, never updated. */
  | 'dev'
  /** Not found in Orca's plugin list (run on its own, or Orca could not be asked). */
  | 'none'

export type InstallInfo = { kind: InstallKind; pluginKey?: string; reference?: string; version?: string }

/** The plugin key from the path this code runs from: `<userData>/plugins/<key>/<hash>/src/…`. */
export function pluginKeyFromPath(path: string): string | undefined {
  const m = /[\\/]plugins[\\/]([A-Za-z0-9][A-Za-z0-9._-]*)[\\/][^\\/]+[\\/]src[\\/]/.exec(path)
  return m?.[1]
}

/** This plugin's row in `orca plugin list --json`, as an install kind. The row is the one with the
 *  key this code runs under, else the one from this repository. */
export function installFromList(list: unknown, key?: string): InstallInfo {
  const root = list && typeof list === 'object' ? ((list as any).result ?? list) : undefined
  const rows: any[] = Array.isArray(root) ? root : Array.isArray(root?.plugins) ? root.plugins : []
  const row =
    (key && rows.find((r) => r?.pluginKey === key)) ||
    rows.find((r) => typeof r?.repository === 'string' && r.repository.replace(/\.git$/, '').endsWith(`/${REPOSITORY}`) && !r.bundled)
  if (!row) return { kind: 'none' }
  const source = row.source ?? {}
  const kind: InstallKind = row.isDev
    ? 'dev'
    : source.kind === 'local-path' || source.kind === 'folder'
      ? 'folder'
      : source.kind === 'marketplace' || source.kind === 'catalog'
        ? 'catalog'
        : source.kind === 'bundled'
          ? 'none'
          : 'git'
  const out: InstallInfo = { kind, pluginKey: String(row.pluginKey) }
  const reference = typeof source.reference === 'string' ? source.reference : typeof source.ref === 'string' ? source.ref : undefined
  if (reference) out.reference = reference
  if (typeof row.version === 'string') out.version = row.version
  return out
}

/** Whether an update can be run from the panel for this kind of install. */
export const updatable = (kind: InstallKind) => kind === 'git' || kind === 'catalog' || kind === 'folder'
/** Whether an update may run by itself for this kind of install (a folder is the user's own copy). */
export const autoUpdatable = (kind: InstallKind) => kind === 'git' || kind === 'catalog'

export type UpdateLogEntry = {
  at: number
  from: string
  to?: string
  result: 'updated' | 'failed' | 'approval' | 'unchanged'
  by: 'user' | 'auto'
  detail?: string
}

/** What `~/.orca/oah/update.json` keeps. */
export type UpdateStore = {
  /** Newest released version, as last read. */
  latest?: string
  /** When `latest` was first seen (the automatic update waits `AUTO_SOAK` after it). */
  latestSeenAt?: number
  etag?: string
  checkedAt?: number
  error?: string
  failures?: number
  notes?: string
  notesUrl?: string
  /** The version an Orca notification was shown for. */
  notified?: string
  /** "Skip this version". */
  skipped?: string
  /** "Remind me later": no in-panel reminder before this. */
  remindAt?: number
  /** An update started, not yet seen to finish (the plugin restarts during it). */
  pending?: { from: string; to?: string; startedAt: number; by: 'user' | 'auto' }
  /** The version whose update needs the user's approval: never tried by itself again. */
  autoBlocked?: string
  /** Failed automatic tries of `latest`. */
  attempts?: { version: string; count: number; lastAt: number }
  /** The last run's outcome, for the panel. */
  run?: UpdateRun
  log?: UpdateLogEntry[]
}

export type UpdateRun = {
  phase: 'running' | 'done' | 'failed' | 'approval' | 'unchanged'
  from: string
  to?: string
  at: number
  message?: string
  approveCommand?: string
}

/** What the Update tab shows. */
export type UpdateState = {
  current: string
  latest?: string
  /** `latest` is newer than `current`. */
  available: boolean
  checkedAt?: number
  checking?: boolean
  error?: string
  notes?: string
  notesUrl?: string
  install: InstallInfo
  /** The command that updates this install by hand. */
  command?: string
  /** For a folder install: the version in that folder now (an update copies it). */
  folderVersion?: string
  skipped?: string
  remindAt?: number
  autoUpdate: boolean
  checkEnabled: boolean
  run?: UpdateRun
  log: UpdateLogEntry[]
}

/** Whether a check is due now. */
export function checkDue(store: UpdateStore, now: number, jitter = 0): boolean {
  if (store.checkedAt === undefined) return true
  const failures = store.failures ?? 0
  const wait = failures > 0 ? Math.min(CHECK_EVERY, CHECK_BACKOFF * 2 ** (failures - 1)) : CHECK_EVERY + jitter
  return now - store.checkedAt >= wait
}

/** Whether the automatic update may run now. `quiet`: no hand-off running or waiting; `idleMs`:
 *  since the user last showed signs of being at Orca. */
export function autoDue(store: UpdateStore, current: string, kind: InstallKind, now: number, quiet: boolean, idleMs: number): boolean {
  const latest = store.latest
  if (!latest || !parseVersion(current) || compareVersions(latest, current) <= 0) return false
  if (!autoUpdatable(kind) || store.pending) return false
  if (store.skipped === latest || store.autoBlocked === latest) return false
  if (store.latestSeenAt !== undefined && now - store.latestSeenAt < AUTO_SOAK) return false
  if (!quiet || idleMs < AUTO_AWAY) return false
  const tries = store.attempts?.version === latest ? store.attempts : undefined
  if (tries && tries.count > 0) {
    if (tries.count >= AUTO_RETRY.length + 1) return false
    if (now - tries.lastAt < AUTO_RETRY[Math.min(tries.count, AUTO_RETRY.length) - 1]!) return false
  }
  return true
}

/** Adds an entry to the log, newest first, keeping `LOG_SIZE`. */
export function withLog(log: readonly UpdateLogEntry[] | undefined, entry: UpdateLogEntry): UpdateLogEntry[] {
  return [entry, ...(log ?? [])].slice(0, LOG_SIZE)
}

/** The command that updates this install by hand. */
export function updateCommand(install: InstallInfo): string | undefined {
  if (install.kind === 'dev') return 'orca plugin dev reload'
  if (!install.pluginKey || install.kind === 'none') return undefined
  return `orca plugin update ${install.pluginKey}`
}

const SAFE_PLUGIN_KEY = /^[A-Za-z0-9._-]+$/
const SAFE_FINGERPRINT = /^[A-Za-z0-9._-]+$/
const SAFE_APPROVE_CMD = /^orca plugin (?:update|install) [A-Za-z0-9._/@:-]+ --approve [A-Za-z0-9._-]+$/

/** The approve command from `orca plugin update --json` when it needs approval, or a fallback. */
export function approveCommandFrom(output: string, install: InstallInfo): string | undefined {
  const safeKey = (raw: unknown): string | undefined =>
    typeof raw === 'string' && SAFE_PLUGIN_KEY.test(raw) ? raw : install.pluginKey && SAFE_PLUGIN_KEY.test(install.pluginKey) ? install.pluginKey : undefined
  try {
    const parsed = JSON.parse(output)
    const err = parsed?.error ?? parsed
    const data = err?.data ?? {}
    const command = data.command ?? data.approveCommand ?? data.retryCommand
    if (typeof command === 'string' && SAFE_APPROVE_CMD.test(command.trim())) return command.trim()
    const fp = data.approvalFingerprint ?? data.fingerprint ?? data.consentFingerprint
    const key = safeKey(data.pluginKey)
    if (typeof fp === 'string' && SAFE_FINGERPRINT.test(fp) && key) return `orca plugin update ${key} --approve ${fp}`
    const match = /orca plugin (?:update|install) [A-Za-z0-9._/@:-]+ --approve [A-Za-z0-9._-]+/.exec(String(err?.message ?? ''))
    if (match) return match[0]
  } catch {
    const match = /orca plugin (?:update|install) [A-Za-z0-9._/@:-]+ --approve [A-Za-z0-9._-]+/.exec(output)
    if (match) return match[0]
  }
  const key = safeKey(undefined)
  return key ? `orca plugin update ${key}` : undefined
}
