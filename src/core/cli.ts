// The `orca` CLI and git, run from the worker (Node). The host API has no account switch, so
// selecting an account goes through Orca's RuntimeClient (the `accounts.*` methods the `orca` CLI
// itself calls), which can also say that the caller moves the running sessions itself, or through
// `orca account select` on this computer when that client is unavailable. A project on a paired
// Orca server always uses the RuntimeClient (`orca account` subcommands refuse `--environment`).
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
// Orca's runtime client is CommonJS; this module is an ES module, which has no `require` of its own.
// (Without it every runtime call below fell back to starting the `orca` CLI.)
const require = createRequire(import.meta.url)
import type { ChatInfo, Cli, Conversation, FocusedTab } from './engine.ts'
import { defaultOrcaUserData } from './statusline-files.ts'
import { assertNever, PROVIDERS, type Provider } from './types.ts'

const MAC_APP_CLI = '/Applications/Orca.app/Contents/Resources/bin/orca'
const MAC_UNPACKED_OUT = '/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out'

export function resolveOrcaCli(configured: string): string {
  if (configured.trim()) return configured.trim()
  const fromEnv = process.env.ORCA_CLI_COMMAND?.trim()
  if (fromEnv) return fromEnv
  if (process.platform === 'darwin' && existsSync(MAC_APP_CLI)) return MAC_APP_CLI
  // On Linux bare `orca` is usually the GNOME screen reader; Orca installs `orca-ide` there.
  return process.platform === 'linux' ? 'orca-ide' : 'orca'
}

function isTrustedOrcaOutDir(dir: string): boolean {
  if (dir === MAC_UNPACKED_OUT) return true
  if (dir.startsWith('/Applications/Orca.app/')) return true
  if (process.execPath) {
    const execDir = dirname(process.execPath)
    if (
      dir === join(dirname(execDir), 'Resources', 'app.asar.unpacked', 'out') ||
      dir === join(execDir, 'resources', 'app.asar.unpacked', 'out') ||
      dir === join(dirname(dirname(execDir)), 'app.asar.unpacked', 'out')
    ) {
      return true
    }
  }
  return dir.startsWith('/usr/') || dir.startsWith('/opt/')
}

function resolveUnpackedOut(cliPath: string): string | null {
  const candidates: string[] = []
  try {
    const real = realpathSync(cliPath)
    const derived = join(dirname(dirname(real)), 'app.asar.unpacked', 'out')
    if (isTrustedOrcaOutDir(derived)) candidates.push(derived)
  } catch {
    // `cliPath` may be a bare command name on PATH.
  }
  if (process.execPath) {
    const execDir = dirname(process.execPath)
    candidates.push(
      join(dirname(execDir), 'Resources', 'app.asar.unpacked', 'out'),
      join(execDir, 'resources', 'app.asar.unpacked', 'out'),
      join(dirname(dirname(execDir)), 'app.asar.unpacked', 'out')
    )
  }
  candidates.push(MAC_UNPACKED_OUT)
  for (const dir of candidates) {
    if (existsSync(join(dir, 'cli', 'runtime', 'client.js'))) return dir
  }
  return null
}

function openRuntimeClient(cliPath: string, server: string | null, timeoutMs = 30_000): any {
  const outDir = resolveUnpackedOut(cliPath)
  if (!outDir) throw new Error('Orca runtime client is unavailable on this installation')
  try {
    const storeExec = require(join(outDir, 'shared', 'remote-runtime', 'host-store', 'runtime-environment-store-execution.js')) as {
      environmentStoreRunsInline?: () => boolean
      useInlineEnvironmentStoreForCli?: () => void
    } | null
    if (storeExec && !storeExec.environmentStoreRunsInline?.()) {
      storeExec.useInlineEnvironmentStoreForCli?.()
    }
  } catch {
    // Already sealed in this process or not needed for local calls.
  }
  const { RuntimeClient } = require(join(outDir, 'cli', 'runtime', 'client.js')) as {
    RuntimeClient: new (a: undefined, timeoutMs: number, b: null, server: string | null) => any
  }
  return new RuntimeClient(undefined, timeoutMs, null, server)
}

/** Reuse the local runtime connection for short reads. */
let localRuntimeClient: any

async function localRuntimeRequest(cli: string, method: string, params?: object): Promise<any> {
  try {
    localRuntimeClient ??= openRuntimeClient(cli, null, 5_000)
    const response = await localRuntimeClient.call(method, params)
    if (response?.ok === false) throw new Error(response.error?.message ?? `${method} failed`)
    return response?.result ?? response
  } catch (error) {
    localRuntimeClient = undefined
    throw error
  }
}

async function terminalRequest(cli: string, server: string | undefined, method: string, params: object, args: string[]): Promise<any> {
  if (!server) {
    try {
      return await localRuntimeRequest(cli, method, params)
    } catch {
      // Use the CLI when the local runtime request fails.
    }
  }
  return orcaJson(cli, [...args, ...envArgs(server)])
}

/** The plugin bridge can return an identity selector instead of a raw worktree id. */
export function worktreeSelector(workspaceId: string): string {
  return /^(?:identity|folder|id):/.test(workspaceId) ? workspaceId : `id:${workspaceId}`
}

async function terminalList(cli: string, server?: string, workspaceId?: string): Promise<any> {
  const worktree = workspaceId ? worktreeSelector(workspaceId) : undefined
  return terminalRequest(
    cli,
    server,
    'terminal.list',
    { includeVisualLayouts: true, ...(worktree ? { worktree } : {}) },
    ['terminal', 'list', '--include-visual-layouts', ...(worktree ? ['--worktree', worktree] : [])]
  )
}

async function callListAccounts(client: any, refreshUsage: boolean, refreshStaleUsage = true): Promise<Record<string, any>> {
  const [response, antigravity] = await Promise.all([
    client.call('accounts.list', { refreshUsage, refreshStaleUsage }),
    client.call('accounts.antigravityList', { runtime: 'host' }).then((r: any) => r?.result ?? null, () => null)
  ])
  if (response?.ok === false) {
    const err = new Error(response.error?.message || 'accounts.list failed') as Error & { code?: string }
    if (typeof response.error?.code === 'string') err.code = response.error.code
    throw err
  }
  if (!response?.result || typeof response.result !== 'object') {
    throw new Error('accounts.list returned no result')
  }
  return antigravity ? { ...response.result, antigravity } : response.result
}

export async function remoteListAccounts(cliPath: string, server: string, refreshUsage = false): Promise<Record<string, any>> {
  return callListAccounts(openRuntimeClient(cliPath, server), refreshUsage)
}

export async function localListAccounts(cliPath: string, refreshUsage = false, refreshStaleUsage = true): Promise<Record<string, any>> {
  let client: any
  try {
    client = openRuntimeClient(cliPath, null)
  } catch {
    // Fall back to the CLI when the unpacked RuntimeClient isn't available on this install.
    return orcaJson(cliPath, ['account', 'list'])
  }
  try {
    return await callListAccounts(client, refreshUsage, refreshStaleUsage)
  } catch (error) {
    const code = (error as { code?: string })?.code
    if (code === 'incompatible_runtime' || code === 'invalid_params') {
      return orcaJson(cliPath, ['account', 'list'])
    }
    throw error
  }
}

/** The services whose select call takes Orca's `movesRunningSessions`: "the caller moves the
 *  running sessions itself". Without it, a selection made outside Orca's window makes Orca restart
 *  every running terminal session of the service on the account that was left (Orca #41064),
 *  unless its own setting is Never restart. Codex has no such restart, and no such option. */
const KEEPS_RUNNING_SESSIONS: ReadonlySet<Provider> = new Set<Provider>(['claude', 'antigravity'])

/** Selects an account through Orca's runtime. `keepRunningSessions` asks Orca to leave the
 *  running terminal sessions where they are (Claude and Antigravity). Returns whether Orca
 *  deferred restarting eligible running sessions (e.g. headless `orca serve` with `'ask'` policy). */
async function selectThrough(client: any, provider: Provider, accountId: string, keepRunningSessions: boolean): Promise<{ deferredRestarts?: boolean }> {
  const id = accountId === 'system' ? null : accountId
  const keep = keepRunningSessions && KEEPS_RUNNING_SESSIONS.has(provider) ? { movesRunningSessions: true } : {}
  const check = (response: any): { deferredRestarts?: boolean } => {
    if (response && response.ok === false) {
      throw Object.assign(new Error(response.error?.message ?? 'Orca could not select the account'), { code: response.error?.code })
    }
    const rs = response?.result?.runningSessions
    if (rs && typeof rs === 'object' && rs.restarting === 0 && typeof rs.canRestart === 'number' && rs.canRestart > 0) {
      return { deferredRestarts: true }
    }
    return {}
  }
  switch (provider) {
    case 'claude':
      return check(await client.call('accounts.selectClaude', { accountId: id, ...keep }))
    case 'codex':
      return check(await client.call('accounts.selectCodex', { accountId: id }))
    case 'antigravity':
      if (id === null) throw new Error('Antigravity has no system default.')
      return check(await client.call('accounts.antigravitySelect', { target: { runtime: 'host' }, accountId: id, ...keep }))
    default:
      return assertNever(provider)
  }
}

export async function remoteSelectAccount(cliPath: string, provider: Provider, accountId: string, server: string, keepRunningSessions = false): Promise<{ deferredRestarts?: boolean }> {
  return selectThrough(openRuntimeClient(cliPath, server), provider, accountId, keepRunningSessions)
}

/** An Orca that does not take `movesRunningSessions` (Antigravity's select call refuses an
 *  unknown option) or cannot be talked to this way: the selection is then made without it. */
function optionRefused(error: unknown): boolean {
  const code = (error as { code?: string })?.code
  return code === 'incompatible_runtime' || code === 'invalid_params'
}

/** Selects an account on a paired Orca server. `keptRunningSessions` is true when the server was
 *  asked to leave the running sessions where they are; `deferredRestarts` is true when the server
 *  deferred restarting running terminals (headless `'ask'` policy). */
export async function remoteSelectKeeping(cliPath: string, provider: Provider, accountId: string, server: string, keepRunningSessions: boolean): Promise<{ keptRunningSessions: boolean; deferredRestarts?: boolean }> {
  if (keepRunningSessions && KEEPS_RUNNING_SESSIONS.has(provider)) {
    try {
      const res = await remoteSelectAccount(cliPath, provider, accountId, server, true)
      return { keptRunningSessions: true, ...(res.deferredRestarts ? { deferredRestarts: true } : {}) }
    } catch (error) {
      if (!optionRefused(error)) throw error
    }
  }
  const res = await remoteSelectAccount(cliPath, provider, accountId, server)
  return { keptRunningSessions: false, ...(res.deferredRestarts ? { deferredRestarts: true } : {}) }
}

/** Selects an account on this computer and asks Orca to leave the running sessions where they
 *  are. False when that could not be asked (no runtime client on this install, or an Orca that
 *  does not take the option): the caller then selects with `orca account select`. Any other
 *  failure (an account that needs its sign-in again, …) is the caller's to report. */
export async function localSelectKeepingSessions(cliPath: string, provider: Provider, accountId: string): Promise<boolean> {
  if (!KEEPS_RUNNING_SESSIONS.has(provider)) return false
  let client: any
  try {
    client = openRuntimeClient(cliPath, null)
  } catch {
    return false
  }
  try {
    await selectThrough(client, provider, accountId, true)
    return true
  } catch (error) {
    if (optionRefused(error)) return false
    throw error
  }
}

/** Selects an account on this computer without `movesRunningSessions` through the RuntimeClient
 *  so we can inspect `runningSessions` (headless `'ask'` deferral). Returns null if unavailable. */
async function localSelectViaRuntime(cliPath: string, provider: Provider, accountId: string): Promise<{ deferredRestarts?: boolean } | null> {
  let client: any
  try {
    client = openRuntimeClient(cliPath, null)
  } catch {
    return null
  }
  try {
    return await selectThrough(client, provider, accountId, false)
  } catch (error) {
    if (optionRefused(error)) return null
    throw error
  }
}

/** Resolves a workspace's host (`runtime:<env>` or `local`) from the desktop's paired-server
 *  catalogs when local `workspace.list` / `project.list` does not carry the paired server's rows. */
export async function resolveWorkspaceHostFromCatalog(cliPath: string, workspaceId?: string): Promise<string | undefined> {
  let client: any
  try {
    client = openRuntimeClient(cliPath, null, 10_000)
  } catch {
    return undefined
  }
  if (workspaceId) {
    const sep = workspaceId.indexOf('::')
    const repoId = sep > 0 ? workspaceId.slice(0, sep) : undefined
    const worktreePath = sep > 0 ? workspaceId.slice(sep + 2) : undefined
    try {
      const sections = (await client.call('mobileRelay.projectSections'))?.result?.catalog
      if (sections && repoId) {
        const setups: any[] = Array.isArray(sections.setups) ? sections.setups : []
        const byPath = setups.find((s) => (s?.repoId === repoId || s?.id === repoId) && worktreePath && s?.path && worktreePath.startsWith(s.path))
        const byRepo = byPath ?? setups.find((s) => s?.repoId === repoId || s?.id === repoId)
        if (byRepo) {
          if (typeof byRepo.runtimeOwnerEnvironmentId === 'string' && byRepo.runtimeOwnerEnvironmentId.trim()) {
            return `runtime:${encodeURIComponent(byRepo.runtimeOwnerEnvironmentId.trim())}`
          }
          if (typeof byRepo.hostId === 'string' && byRepo.hostId.trim()) return byRepo.hostId.trim()
          if (typeof byRepo.executionHostId === 'string' && byRepo.executionHostId.trim()) return byRepo.executionHostId.trim()
        }
        const repos: any[] = Array.isArray(sections.repos) ? sections.repos : []
        const repo =
          repos.find((r) => r?.id === repoId && worktreePath && r?.path && worktreePath.startsWith(r.path)) ??
          repos.find((r) => r?.id === repoId)
        if (typeof repo?.executionHostId === 'string' && repo.executionHostId.trim()) return repo.executionHostId.trim()
      }
      if (sections && workspaceId.startsWith('folder:')) {
        const folderId = workspaceId.slice('folder:'.length)
        const groups: any[] = Array.isArray(sections.projectGroups) ? sections.projectGroups : []
        for (const g of groups) {
          const folders: any[] = Array.isArray(g?.folderWorkspaces) ? g.folderWorkspaces : []
          const f = folders.find((x) => x?.id === folderId)
          if (f) {
            const host = f.executionHostId ?? g.executionHostId
            if (typeof host === 'string' && host.trim()) return host.trim()
          }
        }
      }
    } catch {
      // Fall through to paired host worktree lookup.
    }
    try {
      const hosts: any[] = (await client.call('mobileRelay.hosts.list'))?.result?.hosts ?? []
      for (const h of hosts) {
        if (typeof h?.hostId !== 'string' || !h.hostId.startsWith('runtime:')) continue
        const wts: any[] = (await client.call('mobileRelay.hosts.worktrees', { hostId: h.hostId }))?.result?.worktrees ?? []
        if (wts.some((w) => w?.worktreeId === workspaceId || w?.id === workspaceId)) return h.hostId
      }
    } catch {
      // Ignore relay lookup errors.
    }
    return undefined
  }
  try {
    const scope = (await client.call('ui.get'))?.result?.ui?.workspaceHostScope
    if (typeof scope === 'string' && scope.startsWith('runtime:')) return scope
  } catch {
    // Ignore ui.get errors.
  }
  return undefined
}

/** Runs a command and gives its exit code and output, failing or not (`run` keeps only success). */
export function runRaw(file: string, args: string[], timeout = 30_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { cwd: homedir(), timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') || (error && code === 1 ? String(error.message) : '') })
    })
  })
}

function run(file: string, args: string[], cwd?: string, timeout = 30_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { cwd: cwd ?? homedir(), timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        // `--json` failures print `{ ok: false, error: { code, message } }` on stdout.
        let detail = ''
        try {
          const parsed = JSON.parse(stdout.toString())
          if (parsed?.error) detail = `${parsed.error.code ?? 'error'}: ${parsed.error.message ?? ''}`
        } catch {
          // not JSON
        }
        if (!detail) detail = (stderr || stdout || '').toString().trim().split('\n').slice(-3).join(' ')
        reject(new Error(`${file} ${args.slice(0, 3).join(' ')}: ${detail || error.message}`))
      } else resolve(stdout.toString())
    })
  })
}

async function orcaJson(cli: string, args: string[], timeout?: number): Promise<any> {
  const out = await run(cli, [...args, '--json'], undefined, timeout)
  const parsed = JSON.parse(out)
  if (parsed && parsed.ok === false) {
    throw new Error(parsed.error?.message ?? 'orca command failed')
  }
  return parsed?.result ?? parsed
}

function envArgs(server?: string): string[] {
  return server ? ['--environment', server] : []
}

/** Parses Orca's `settings.get` payload for automatic account switching opt-in.
 *  - Orca >= 1.4.329 (#87581): `automaticAccountSwitchingByProvider` can disable individual
 *    providers (`{ claude: false }`) while the global `automaticAccountSwitching` switch stays on.
 *  - Orca >= 1.4.292: `automaticAccountSwitching` is a boolean (`true`), and `experimentalAccountSwitching` is no longer required unless explicitly `false`.
 *  - Orca 1.4.261–1.4.291: `experimentalAccountSwitching === true` and `automaticAccountSwitching.acceptedAt` is a positive timestamp. */
export function orcaAutoSwitchEnabled(settings: Record<string, any> | null | undefined, provider?: Provider): boolean {
  if (!settings || typeof settings !== 'object') return false
  let enabled: boolean
  if (typeof settings.automaticAccountSwitching === 'boolean') {
    enabled = settings.automaticAccountSwitching === true && settings.experimentalAccountSwitching !== false
  } else {
    const acceptedAt = settings.automaticAccountSwitching?.acceptedAt
    enabled = settings.experimentalAccountSwitching === true && Number.isSafeInteger(acceptedAt) && acceptedAt > 0
  }
  if (!enabled) return false
  if (!provider) return true
  const byProvider = settings.automaticAccountSwitchingByProvider
  return !(byProvider && typeof byProvider === 'object' && !Array.isArray(byProvider) && byProvider[provider] === false)
}

/** Providers whose automatic switching is explicitly disabled in Orca's per-provider settings
 *  (`automaticAccountSwitchingByProvider`, Orca 1.4.329 #87581). */
export function orcaDisabledAutoSwitchProviders(settings: Record<string, any> | null | undefined): Provider[] {
  const byProvider = settings?.automaticAccountSwitchingByProvider
  if (!byProvider || typeof byProvider !== 'object' || Array.isArray(byProvider)) return []
  return PROVIDERS.filter((provider) => byProvider[provider] === false)
}

const PANE_ACCOUNT_PROVIDERS: ReadonlySet<string> = new Set(['claude', 'codex', 'antigravity'])
/** How many panes Orca keeps a record of (its `MAX_PANES`), so how many terminals are asked for. */
const ORCA_PANE_RECORDS = 2000

/** Which account each terminal runs on, as Orca 1.4.313+ records it (`terminal-pane-accounts.json`
 *  and its `.jsonl` journal, keyed by PTY id): terminal handle -> OAH seat key
 *  (`<provider>:<account id>`, `<provider>:system` for the system login). A record counts only
 *  for the PTY incarnation the terminal runs now, so one left from an earlier process in the same
 *  pane (Orca reuses PTY ids) is not taken for it. Orca writes these when it starts a Codex or
 *  Antigravity terminal and when it restarts any terminal on another account at a limit.
 *
 *  `codex` is Orca's older record of Codex terminals alone (`codex-pane-accounts.json`, by PTY id,
 *  without an incarnation; Orca removes an entry when its PTY ends). It places a Codex terminal
 *  the newer file has nothing on, such as one started before Orca was updated. */
export function orcaPaneSeatsIn(snapshot: string, journal: string, terminals: unknown, codex = ''): Record<string, string> {
  const records = new Map<string, { provider: string; incarnationId: string; accountId: string | null }>()
  const take = (id: unknown, raw: any) => {
    if (typeof id !== 'string') return
    if (raw === null) {
      records.delete(id)
      return
    }
    if (!raw || typeof raw !== 'object' || !PANE_ACCOUNT_PROVIDERS.has(raw.provider)) return
    if (typeof raw.incarnationId !== 'string' || !raw.incarnationId) return
    if (raw.accountId !== null && (typeof raw.accountId !== 'string' || !raw.accountId)) return
    records.set(id, { provider: raw.provider, incarnationId: raw.incarnationId, accountId: raw.accountId })
  }
  const parsed = (text: string): any => {
    try {
      return text ? JSON.parse(text) : null
    } catch {
      return null
    }
  }
  const base = parsed(snapshot)
  if (base && typeof base === 'object' && base.panes && typeof base.panes === 'object') {
    for (const [id, raw] of Object.entries(base.panes)) take(id, raw)
  }
  // Journal batches apply only to the snapshot generation they were written against. Like Orca,
  // a snapshot that names none (not written yet, or unreadable) is known by its text's hash.
  const generation = base && typeof base === 'object' && typeof base.generation === 'string'
    ? base.generation
    : createHash('sha256').update(snapshot).digest('hex')
  for (const line of journal.split('\n')) {
    if (!line) continue
    const batch = parsed(line)
    if (!Array.isArray(batch) || batch[0] !== generation || !Array.isArray(batch[1])) continue
    for (const change of batch[1]) if (Array.isArray(change)) take(change[0], change[1])
  }
  const older = parsed(codex)
  const codexPanes: Record<string, any> = older && typeof older === 'object' && older.version === 2 && older.panes && typeof older.panes === 'object' ? older.panes : {}
  const out: Record<string, string> = {}
  for (const t of Array.isArray(terminals) ? terminals : []) {
    if (typeof t?.handle !== 'string' || typeof t?.ptyId !== 'string') continue
    const record = records.get(t.ptyId)
    if (record) {
      if (typeof t.incarnationId === 'string' && record.incarnationId === t.incarnationId) out[t.handle] = `${record.provider}:${record.accountId ?? 'system'}`
      continue
    }
    const own = Object.hasOwn(codexPanes, t.ptyId) ? codexPanes[t.ptyId] : undefined
    // (`selectionKey: host` is this computer's accounts; a WSL distro's are not OAH's.)
    if (!own || typeof own !== 'object' || own.selectionKey !== 'host') continue
    if (own.accountId !== null && (typeof own.accountId !== 'string' || !own.accountId)) continue
    out[t.handle] = `codex:${own.accountId ?? 'system'}`
  }
  return out
}

/** Extracts Orca's native `pausedAccounts` (`{ claude?: string[], codex?: string[], antigravity?: string[] }`)
 *  as OAH `heldOutKey` entries (`<provider>:<id>` locally, `<server>|<provider>:<id>` remotely). */
export function orcaPausedSeatKeys(settings: Record<string, any> | null | undefined, server?: string): string[] {
  const paused = settings?.pausedAccounts
  if (!paused || typeof paused !== 'object' || Array.isArray(paused)) return []
  const keys: string[] = []
  for (const provider of ['claude', 'codex', 'antigravity'] as const) {
    const ids = paused[provider]
    if (!Array.isArray(ids)) continue
    for (const id of ids) {
      if (typeof id !== 'string' || !id.trim()) continue
      const seatKey = `${provider}:${id.trim()}`
      keys.push(server ? `${server}|${seatKey}` : seatKey)
    }
  }
  return keys
}

/** Turns Orca's saved provider order into qualified seat keys. Accounts not named by Orca's
 *  managed-account order (including a provider's system login) remain after these in list order. */
export function orcaSeatOrder(settings: Record<string, any> | null | undefined, accounts: Record<string, any> | null | undefined): Partial<Record<Provider, string[]>> {
  const saved = settings?.providerAccountOrder && typeof settings.providerAccountOrder === 'object' ? settings.providerAccountOrder : {}
  const result: Partial<Record<Provider, string[]>> = {}
  for (const provider of ['claude', 'codex'] as const) {
    const ids = saved[provider]
    if (Array.isArray(ids)) result[provider] = ids.filter((id: unknown): id is string => typeof id === 'string' && !!id.trim()).map((id: string) => `${provider}:${id.trim()}`)
  }
  // Orca keeps Antigravity's order in its account service rather than global settings.
  const agyKeys = agySeatKeys(accounts?.antigravity?.accounts)
  if (agyKeys) result.antigravity = agyKeys
  return result
}

/** Orca's saved order with one account moved a place up (`by` -1) or down (1), as the complete
 *  list Orca requires when it is written: the saved ids first (those still saved as accounts),
 *  then the accounts it does not name, in list order (Orca's `normalizeProviderAccountOrder`).
 *  Null when the account is not saved or is already at that end. */
export function movedAccountOrder(roster: readonly string[], saved: unknown, accountId: string, by: -1 | 1): string[] | null {
  const remaining = new Set(roster)
  const ordered: string[] = []
  for (const id of Array.isArray(saved) ? saved : []) {
    if (typeof id === 'string' && remaining.delete(id)) ordered.push(id)
  }
  ordered.push(...remaining)
  const at = ordered.indexOf(accountId)
  const to = at + by
  if (at < 0 || to < 0 || to >= ordered.length) return null
  ;[ordered[at], ordered[to]] = [ordered[to]!, ordered[at]!]
  return ordered
}

/** One runtime call on this computer (`server` unset) or on a paired Orca server. */
async function runtimeCall(cli: string, server: string | undefined, method: string, params?: object): Promise<any> {
  if (!server) return localRuntimeRequest(cli, method, params)
  const response = await openRuntimeClient(cli, server, 5_000).call(method, params)
  if (response?.ok === false) throw new Error(response.error?.message ?? `${method} failed`)
  return response?.result
}

function agySeatKeys(rows: unknown): string[] | undefined {
  if (!Array.isArray(rows)) return undefined
  return rows.filter((row: any) => typeof row?.id === 'string').map((row: any) => `antigravity:${row.id}`)
}

export function nodeCli(getPath: () => Promise<string>): Cli {
  const pausedByServer = new Map<string, string[]>()
  const disabledAutoSwitchByServer = new Map<string, Provider[]>()
  const codexSharesByServer = new Map<string, boolean>()
  const orderByServer = new Map<string, { at: number; order: Partial<Record<Provider, string[]>> }>()
  const agyOrderByServer = new Map<string, string[]>()
  const noteAgyOrder = (cacheKey: string, accounts: Record<string, any> | null | undefined) => {
    const keys = agySeatKeys(accounts?.antigravity?.accounts)
    if (keys) agyOrderByServer.set(cacheKey, keys)
  }
  const cacheOrcaSettings = (cacheKey: string, server: string | undefined, settings: unknown) => {
    if (settings && typeof settings === 'object') {
      pausedByServer.set(cacheKey, orcaPausedSeatKeys(settings as Record<string, any>, server))
      disabledAutoSwitchByServer.set(cacheKey, orcaDisabledAutoSwitchProviders(settings as Record<string, any>))
      codexSharesByServer.set(cacheKey, (settings as Record<string, any>).codexShareHistoryAcrossAccounts !== false)
    }
  }
  return {
    async listAccounts(server, options) {
      const cli = resolveOrcaCli(await getPath())
      const refreshUsage = !!options?.refreshUsage
      const listed = server ? await remoteListAccounts(cli, server, refreshUsage) : await localListAccounts(cli, refreshUsage, options?.refreshStaleUsage)
      noteAgyOrder(server ?? 'local', listed)
      return listed
    },
    async orcaSwitchesChatsAtLimit(server) {
      const cli = resolveOrcaCli(await getPath())
      const result = await runtimeCall(cli, server, 'settings.get')
      const settings = result?.settings
      cacheOrcaSettings(server ?? 'local', server, settings)
      return orcaAutoSwitchEnabled(settings)
    },
    async orcaAccountOrder(server) {
      const cacheKey = server ?? 'local'
      const cached = orderByServer.get(cacheKey)
      if (cached && Date.now() - cached.at < 10_000) return cached.order
      const cli = resolveOrcaCli(await getPath())
      const result = await runtimeCall(cli, server, 'settings.get')
      const settings = result?.settings
      cacheOrcaSettings(cacheKey, server, settings)
      let agyOrder = agyOrderByServer.get(cacheKey)
      if (!agyOrder) {
        const listed = await runtimeCall(cli, server, 'accounts.antigravityList', { runtime: 'host' }).catch(() => null)
        const ids = agySeatKeys(listed?.accounts)
        if (ids) {
          agyOrder = ids
          agyOrderByServer.set(cacheKey, ids)
        }
      }
      const order = orcaSeatOrder(settings, undefined)
      if (agyOrder) order.antigravity = agyOrder
      orderByServer.set(cacheKey, { at: Date.now(), order })
      return order
    },
    async orcaVersion(server) {
      const cli = resolveOrcaCli(await getPath())
      let result: any
      if (server) {
        const response = await openRuntimeClient(cli, server, 5_000).call('status.get')
        if (response?.ok === false) throw new Error(response.error?.message ?? 'status.get failed')
        result = response?.result
      } else {
        result = await localRuntimeRequest(cli, 'status.get')
      }
      return typeof result?.appVersion === 'string' ? result.appVersion : undefined
    },
    orcaPausedAccounts(server) {
      return pausedByServer.get(server ?? 'local') ?? []
    },
    orcaDisabledProviders(server) {
      return disabledAutoSwitchByServer.get(server ?? 'local') ?? []
    },
    async orcaMoveInOrder(provider, accountId, by, server) {
      const cli = resolveOrcaCli(await getPath())
      let order: string[] | null
      if (provider === 'antigravity') {
        // Orca keeps Antigravity's order with its accounts, which it lists in that order.
        const target = { runtime: 'host' }
        const listed = await runtimeCall(cli, server, 'accounts.antigravityList', target)
        const ids = (Array.isArray(listed?.accounts) ? listed.accounts : []).map((a: any) => a?.id).filter((id: unknown): id is string => typeof id === 'string')
        order = movedAccountOrder(ids, ids, accountId, by)
        if (order) await runtimeCall(cli, server, 'accounts.antigravityReorder', { target, accountIds: order })
      } else {
        const listed = await runtimeCall(cli, server, 'accounts.list')
        const ids = (Array.isArray(listed?.[provider]?.accounts) ? listed[provider].accounts : []).map((a: any) => a?.id).filter((id: unknown): id is string => typeof id === 'string')
        const settings = (await runtimeCall(cli, server, 'settings.get'))?.settings
        order = movedAccountOrder(ids, settings?.providerAccountOrder?.[provider], accountId, by)
        if (order) await runtimeCall(cli, server, 'settings.update', { providerAccountOrder: { [provider]: order } })
      }
      orderByServer.delete(server ?? 'local')
      if (provider === 'antigravity') agyOrderByServer.delete(server ?? 'local')
      return order
    },
    orcaCodexSharesHistory(server) {
      return codexSharesByServer.get(server ?? 'local')
    },
    async orcaPaneSeats(server) {
      // The registry is a file on the host that runs the terminals: only this computer's is read.
      const dir = server ? undefined : defaultOrcaUserData(homedir())
      if (!dir) return {}
      // (Small files: Orca keeps at most 2000 panes and checkpoints its journal.)
      const optional = (name: string) => {
        try {
          return readFileSync(join(dir, name), 'utf8')
        } catch {
          return ''
        }
      }
      // Orca checkpoints by writing a new snapshot and then removing the journal. The journal is
      // read between two reads of the snapshot, and the three are read again when the snapshot
      // changed meanwhile, so the journal is never matched to another snapshot than its own.
      let snapshot = optional('terminal-pane-accounts.json')
      let journal = ''
      for (let round = 0; round < 3; round++) {
        journal = optional('terminal-pane-accounts.jsonl')
        const again = optional('terminal-pane-accounts.json')
        if (again === snapshot) break
        snapshot = again
      }
      const codex = optional('codex-pane-accounts.json')
      // Orca before 1.4.313 keeps only the Codex file, and none before it started a terminal.
      if (!snapshot && !journal && !codex) return {}
      const cli = resolveOrcaCli(await getPath())
      const limit = ORCA_PANE_RECORDS
      const listed = await terminalRequest(cli, undefined, 'terminal.list', { limit }, ['terminal', 'list', '--limit', String(limit)])
      return orcaPaneSeatsIn(snapshot, journal, listed?.terminals, codex)
    },
    async terminalIncarnation(terminalId: string, server?: string) {
      const cli = resolveOrcaCli(await getPath())
      const shown = await terminalRequest(
        cli,
        server,
        'terminal.show',
        { terminal: terminalId },
        ['terminal', 'show', '--terminal', terminalId]
      ).catch(() => null)
      const inc = shown?.terminal?.incarnationId
      return typeof inc === 'string' && inc ? inc : undefined
    },
    async select(provider: Provider, accountId: string, server?: string, options?: { keepRunningSessions?: boolean }) {
      const cli = resolveOrcaCli(await getPath())
      const keep = !!options?.keepRunningSessions && KEEPS_RUNNING_SESSIONS.has(provider)
      if (server) return remoteSelectKeeping(cli, provider, accountId, server, keep)
      if (keep && (await localSelectKeepingSessions(cli, provider, accountId))) return { keptRunningSessions: true }
      if (!keep) {
        const viaRuntime = await localSelectViaRuntime(cli, provider, accountId)
        if (viaRuntime) return { keptRunningSessions: false, ...(viaRuntime.deferredRestarts ? { deferredRestarts: true } : {}) }
      }
      await orcaJson(cli, ['account', 'select', '--agent', provider, '--account', accountId])
      return { keptRunningSessions: false }
    },
    async closeTerminal(terminalId: string, server?: string) {
      await orcaJson(resolveOrcaCli(await getPath()), ['terminal', 'close', '--terminal', terminalId, ...envArgs(server)])
    },
    async focusTerminal(terminalId: string, server?: string) {
      await orcaJson(resolveOrcaCli(await getPath()), ['terminal', 'switch', '--terminal', terminalId, ...envArgs(server)])
    },
    async sendText(terminalId: string, text: string, server?: string) {
      // `--text=…`: as a word of its own, a text that starts with `--` is read as another flag
      // (live, Orca 1.4.263: `--text --enter` is refused as invalid_argument).
      await orcaJson(resolveOrcaCli(await getPath()), ['terminal', 'send', '--terminal', terminalId, `--text=${text}`, '--enter', ...envArgs(server)])
    },
    async typeText(terminalId: string, text: string, server?: string) {
      await orcaJson(resolveOrcaCli(await getPath()), ['terminal', 'send', '--terminal', terminalId, `--text=${text}`, ...envArgs(server)])
    },
    async git(cwd: string, args: string[]) {
      return run('git', ['-C', cwd, ...args], undefined, 10_000)
    },
    async activeTerminals(server?: string, workspaceId?: string) {
      return shownTerminalsIn(await terminalList(resolveOrcaCli(await getPath()), server, workspaceId))
    },
    async focusedTab(workspaceId: string, server?: string) {
      // Read the desktop renderer's selection even for a paired workspace. The remote
      // runtime can have a different tab selected by another client.
      const cli = resolveOrcaCli(await getPath())
      const snapshot = await localRuntimeRequest(cli, 'session.tabs.list', { worktree: worktreeSelector(workspaceId) })
      const tab = focusedTabIn(snapshot)
      if (!tab?.terminalId || tab.agent) return tab
      // Focusing a terminal can clear the renderer's cached agent status. Resolve the agent
      // from that exact handle while Orca rebuilds the status, including for adopted terminals.
      const shown = await terminalRequest(cli, server, 'terminal.show', { terminal: tab.terminalId },
        ['terminal', 'show', '--terminal', tab.terminalId]).catch(() => null)
      const terminal = shown?.terminal
      if (terminal?.connected === true && typeof terminal.agentIdentity === 'string') {
        return { ...tab, agent: terminal.agentIdentity }
      }
      return tab
    },
    async visibleTerminals(server?: string) {
      return shownTerminalsIn(await terminalList(resolveOrcaCli(await getPath()), server), true)
    },
    async claudeTerminals(server) {
      const cli = resolveOrcaCli(await getPath())
      const result = await terminalRequest(cli, server, 'terminal.list', { limit: 1000 }, ['terminal', 'list', '--limit', '1000'])
      if (!Array.isArray(result?.terminals)) return []
      return result.terminals
        .filter((row: any) => row?.agentIdentity === 'claude' && row.connected !== false &&
          !row.executionHostId?.startsWith('ssh:') && typeof row.handle === 'string' && typeof row.worktreeId === 'string')
        .map((row: any) => ({ terminalId: row.handle, workspaceId: row.worktreeId }))
    },
    async terminalScreen(terminalId, server) {
      const cli = resolveOrcaCli(await getPath())
      const result = await terminalRequest(cli, server, 'terminal.read', { terminal: terminalId, screen: true, limit: 80 },
        ['terminal', 'read', '--terminal', terminalId, '--screen', '--limit', '80'])
      const terminal = result?.terminal
      if (terminal?.source !== 'screen' || !Array.isArray(terminal.tail)) return null
      return { lines: terminal.tail, truncated: terminal.truncated === true || terminal.limited === true }
    },
    async conversation(terminalId: string, server?: string) {
      const cli = resolveOrcaCli(await getPath())
      // terminal handle -> its pane (`tabId:leafId`) -> the agent row Orca keeps for that pane
      // (`paneKey`) -> the conversation by its Orca session id. Short timeouts: the hand-off waits.
      const listed = await terminalRequest(cli, server, 'terminal.list', { limit: 1000 }, ['terminal', 'list', '--limit', '1000'])
      const term = Array.isArray(listed?.terminals) ? listed.terminals.find((t: any) => t?.handle === terminalId) : undefined
      if (typeof term?.tabId !== 'string' || typeof term?.leafId !== 'string') return null
      const paneKey = `${term.tabId}:${term.leafId}`
      const { agents } = await orcaJson(cli, ['agent', 'list', ...envArgs(server)], 8_000)
      const row = Array.isArray(agents) ? agents.find((a: any) => a?.paneKey === paneKey) : undefined
      if (!row) return null
      const id = typeof row.orcaSessionId === 'string' && row.orcaSessionId ? row.orcaSessionId : null
      const read = id ? await orcaJson(cli, ['agent', 'read', id, '--limit', '40', ...envArgs(server)], 8_000).catch(() => null) : null
      return conversationOf(row, read)
    },
    async chats(server?: string) {
      const listed = await orcaJson(resolveOrcaCli(await getPath()), ['agent', 'list', ...envArgs(server)], 8_000)
      return chatsOf(listed)
    },
    async terminalAgents(server?: string) {
      const listed = await orcaJson(resolveOrcaCli(await getPath()), ['agent', 'list', ...envArgs(server)], 8_000)
      return terminalAgentsOf(listed)
    },
    async chatConversation(sessionId: string, server?: string) {
      const read = await orcaJson(resolveOrcaCli(await getPath()), ['agent', 'read', sessionId, '--limit', '40', ...envArgs(server)], 8_000)
      return conversationOf({}, read)
    },
    async sendChat(sessionId: string, text: string, server?: string) {
      await orcaJson(resolveOrcaCli(await getPath()), ['agent', 'send', `--id=${sessionId}`, `--text=${text}`, ...envArgs(server)], 15_000)
    },
    async openCodeTerminals(server?: string) {
      const cli = resolveOrcaCli(await getPath())
      return listAgentTerminals<'opencode' | 'opencode2'>(cli, ['opencode', 'opencode2'], server)
    },
    async hermesTerminals(server?: string) {
      const cli = resolveOrcaCli(await getPath())
      return listAgentTerminals<'hermes'>(cli, ['hermes'], server)
    },
    async draft(terminalId: string, server?: string) {
      const result = await orcaJson(resolveOrcaCli(await getPath()), ['terminal', 'read', '--terminal', terminalId, '--limit', '1', ...envArgs(server)])
      // Orca leaves `draft` out when the input box is empty. An answer without the terminal is
      // no answer: the engine then treats the pane as possibly holding unsent text.
      const terminal = result?.terminal
      if (!terminal || typeof terminal !== 'object') return undefined
      return typeof terminal.draft === 'string' ? terminal.draft : ''
    },
    async workspaceServer(workspaceId?: string) {
      return resolveWorkspaceHostFromCatalog(resolveOrcaCli(await getPath()), workspaceId)
    }
  }
}

/** Lists live connected Orca terminal panes matching the given agent identities. */
async function listAgentTerminals<T extends string>(
  cli: string,
  agents: readonly T[],
  server?: string
): Promise<
  {
    terminalId: string
    agent: T
    state: string
    workspaceId?: string
    directory?: string
    sessionId?: string
    hostId?: string
  }[]
> {
  const result = await terminalRequest(cli, server, 'terminal.list', { limit: 1000 }, ['terminal', 'list', '--limit', '1000'])
  if (!Array.isArray(result?.terminals)) return []
  return result.terminals
    .filter(
      (row: any) =>
        typeof row?.agentIdentity === 'string' &&
        (agents as readonly string[]).includes(row.agentIdentity) &&
        row.connected !== false &&
        typeof row.handle === 'string'
    )
    .map((row: any) => {
      const worktreeId = typeof row.worktreeId === 'string' ? row.worktreeId : undefined
      const sep = worktreeId ? worktreeId.indexOf('::') : -1
      const directory =
        typeof row.cwd === 'string' && row.cwd.trim()
          ? row.cwd.trim()
          : sep >= 0
            ? worktreeId!.slice(sep + 2).trim() || undefined
            : undefined
      const state = typeof row.agentStatus?.state === 'string' ? row.agentStatus.state : 'done'
      const hostId = typeof row.executionHostId === 'string' && row.executionHostId.trim() ? row.executionHostId.trim() : 'local'
      const sessionId = typeof row.agentStatus?.sessionId === 'string' && row.agentStatus.sessionId.trim() ? row.agentStatus.sessionId.trim() : undefined
      return {
        terminalId: row.handle as string,
        agent: row.agentIdentity as T,
        state,
        ...(worktreeId ? { workspaceId: worktreeId } : {}),
        ...(directory ? { directory } : {}),
        ...(sessionId ? { sessionId } : {}),
        hostId
      }
    })
}

/** Read a renderer tab snapshot. Terminal rows are panes, so a split tab can have several rows
 *  with the same parentTabId. The selected pane is identified by the snapshot or its layout. */
export function focusedTabIn(snapshot: any): FocusedTab | undefined {
  if (!Array.isArray(snapshot?.tabs) || typeof snapshot.activeTabId !== 'string' || !snapshot.activeTabId) return undefined
  const id: string = snapshot.activeTabId
  const tab = snapshot.tabs.find((row: any) => row?.id === id)
  if (snapshot.activeTabType === 'agent-session') {
    return { id, agent: typeof tab?.agent === 'string' ? tab.agent : undefined }
  }
  if (snapshot.activeTabType !== 'terminal') return { id }
  const pane = tab?.type === 'terminal' ? tab : snapshot.tabs.find((row: any) =>
    row?.type === 'terminal' && row.parentTabId === id && row.leafId && row.leafId === row.parentLayout?.activeLeafId)
  if (pane?.type !== 'terminal') return { id }
  const visibleTerminalIds: string[] = Array.from(new Set<string>(
    snapshot.tabs
      .filter((row: any) => row?.type === 'terminal' && (row.id === id || row.parentTabId === id) && typeof row.terminal === 'string' && row.terminal)
      .map((row: any) => row.terminal as string)
  ))
  const terminalId = typeof pane.terminal === 'string' && pane.terminal ? pane.terminal : undefined
  if (terminalId && !visibleTerminalIds.includes(terminalId)) visibleTerminalIds.unshift(terminalId)
  return {
    id: typeof pane.id === 'string' ? pane.id : id,
    terminalId,
    ...(visibleTerminalIds.length ? { visibleTerminalIds } : {}),
    agent: typeof pane.agentStatus?.agentType === 'string' ? pane.agentStatus.agentType : undefined
  }
}

/** As `activeTerminalsIn`, for an answer of the CLI. An answer without layouts (an Orca that does
 *  not know `--include-visual-layouts` lists the terminals and leaves them out) does not say
 *  that no terminal is shown: it is no answer, so this throws, and the engine takes a session
 *  for the one on screen rather than for one in another tab. */
export function shownTerminalsIn(result: any, everyPane = false): string[] {
  if (!Array.isArray(result?.visualLayouts)) {
    if (Array.isArray(result?.terminals) && result.terminals.length === 0) return []
    throw new Error('orca terminal list gave no layouts')
  }
  return activeTerminalsIn(result, everyPane)
}

/** The terminal handles shown in each workspace's active tab, from `orca terminal list
 *  --include-visual-layouts`: its active leaf when the tab is split (the pane the user works
 *  in), or with `everyPane` every pane of that tab (all of them are on screen). */
export function activeTerminalsIn(result: any, everyPane = false): string[] {
  const handles: string[] = []
  const layouts: any[] = Array.isArray(result?.visualLayouts) ? result.visualLayouts : []
  const terminals = (node: any, out: any[] = []): any[] => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) {
      for (const n of node) terminals(n, out)
      return out
    }
    if (node.type === 'terminal' && typeof node.handle === 'string') out.push(node)
    for (const [k, v] of Object.entries(node)) if (k !== 'type' && typeof v === 'object') terminals(v, out)
    return out
  }
  const groups = (node: any, out: any[] = []): any[] => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) {
      for (const n of node) groups(n, out)
      return out
    }
    if (node.type === 'group' && Array.isArray(node.tabs)) out.push(node)
    for (const v of Object.values(node)) if (typeof v === 'object') groups(v, out)
    return out
  }
  for (const layout of layouts) {
    for (const group of groups(layout.root)) {
      const tab = group.activeTabId
        ? group.tabs.find((t: any) => t?.tabId === group.activeTabId)
        : group.tabs[0]
      if (!tab) continue
      const panes = terminals(tab.panes)
      if (everyPane) {
        handles.push(...panes.map((p) => p.handle))
        continue
      }
      const leaf = panes.find((p) => p.leafId && p.leafId === tab.activeLeafId) ?? panes.find((p) => p.active) ?? panes[0]
      if (leaf) handles.push(leaf.handle)
    }
  }
  return handles
}

/** The chats in `orca agent list --json` (`kind: "chat"`): Orca's chat view, which the host API
 *  never lists. Rows without a session id or an agent are left out. */
export function chatsOf(listed: any): ChatInfo[] {
  const rows: any[] = Array.isArray(listed?.agents) ? listed.agents : []
  return rows
    .filter((r) => r?.kind === 'chat' && typeof r.orcaSessionId === 'string' && r.orcaSessionId && typeof r.agent === 'string' && r.agent)
    .map((r) => ({
      sessionId: r.orcaSessionId as string,
      agent: r.agent as string,
      state: typeof r.state === 'string' ? r.state : 'done',
      ...(typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? { updatedAt: r.updatedAt } : {}),
      ...(typeof r.hostId === 'string' && r.hostId ? { hostId: r.hostId } : {}),
      ...(typeof r.worktreeId === 'string' && r.worktreeId ? { workspaceId: r.worktreeId } : {}),
      ...(typeof r.title === 'string' && r.title ? { title: r.title } : {})
    }))
}

/** The agents in terminals in `orca agent list --json` (`kind: "terminal"`), with the state Orca
 *  last knew for each. Unlike the host API's `agents.list`, the kind tells them from chats
 *  whether or not Orca can name their terminal. */
export function terminalAgentsOf(listed: any): { agent: string; state: string; hostId?: string }[] {
  const rows: any[] = Array.isArray(listed?.agents) ? listed.agents : []
  return rows
    .filter((r) => r?.kind === 'terminal' && typeof r.agent === 'string' && r.agent)
    .map((r) => ({ agent: r.agent as string, state: typeof r.state === 'string' ? r.state : 'done', ...(typeof r.hostId === 'string' && r.hostId ? { hostId: r.hostId } : {}) }))
}

/** An agent's newest user prompts (newest first, at most 5) and last assistant reply, from `orca
 *  agent read --json` entries, else the reply `orca agent list` gives. Prompts a harness injected
 *  (`<environment_context>`, `<system-reminder>`...) say nothing of the task and are left out. */
export function conversationOf(row: any, read: any): Conversation | null {
  const entries: any[] = Array.isArray(read?.entries) ? read.entries : []
  const texts = (role: string) =>
    entries
      .filter((e) => e?.kind === 'message' && e.role === role && typeof e.text === 'string' && e.text.trim())
      .map((e) => (e.text as string).trim())
  const prompts = texts('user').filter((t) => !/^<[a-z][\w-]*>/i.test(t)).reverse().slice(0, 5)
  const listed = typeof row?.lastAssistantMessage === 'string' ? row.lastAssistantMessage.trim() : ''
  const reply = texts('assistant').at(-1) ?? (listed || null)
  return prompts.length || reply ? { prompts, reply } : null
}
