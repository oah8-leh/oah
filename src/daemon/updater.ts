// The plugin's own updates, run by `oahd`: looks for a newer release tag on GitHub, reminds the
// user once per version, and runs `orca plugin update` when asked (or by itself, when the user
// turned that on). An update replaces this very code: Orca starts the new worker, which replaces
// this daemon because its version differs (cli/client.ts). So `install` records the update as
// pending and the new daemon finishes the story in `resumeAfterRestart`.
import {
  AUTO_AWAY,
  approveCommandFrom,
  autoDue,
  CHECK_JITTER,
  checkDue,
  compareVersions,
  installFromList,
  latestTag,
  PENDING_TIMEOUT,
  pluginKeyFromPath,
  REMIND_LATER,
  REPOSITORY,
  REPOSITORY_URL,
  updatable,
  updateCommand,
  withLog,
  type InstallInfo,
  type UpdateLogEntry,
  type UpdateState,
  type UpdateStore
} from '../core/update.ts'

type Response = {
  status: number
  ok: boolean
  headers: { get(name: string): string | null }
  json(): Promise<any>
}
export type FetchLike = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<Response>
export type ExecLike = (file: string, args: string[], timeoutMs: number) => Promise<{ code: number; stdout: string; stderr: string }>

export type UpdaterDeps = {
  version: string
  load(): UpdateStore
  save(store: UpdateStore): void
  fetch: FetchLike
  exec: ExecLike
  orcaCli(): string
  /** The path this daemon runs from (its plugin key is in it). */
  entryPath: string
  now(): number
  /** Shows an Orca notification; true when it was shown. */
  notify(title: string, body: string): Promise<boolean>
  log(message: string): void
  settings(): { autoUpdate: boolean; checkEnabled: boolean }
  /** From the engine: nothing handed off or held right now, and time since the user was last seen. */
  quiet(): { quiet: boolean; idleMs: number }
  /** The version in a folder install's folder (its orca-plugin.json). */
  folderVersion(path: string): string | undefined
  onChange(state: UpdateState): void
  /** Waits before asking Orca to restart the plugin after an update it did not restart itself. */
  sleep?(ms: number): Promise<void>
}

const API = `https://api.github.com/repos/${REPOSITORY}`
const HEADERS = { 'User-Agent': 'oah-update-check', Accept: 'application/vnd.github+json' }
/** A forced check ("Check now") at most this often. */
const FORCE_GAP = 30_000
const NOTES_MAX = 4000

export class Updater {
  private install: InstallInfo | undefined
  private checking: Promise<void> | undefined
  private lastForced = 0
  private readonly jitter = Math.floor(Math.random() * CHECK_JITTER)
  private starting = false
  private stopped = false
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private cancelRestart: (() => void) | null = null

  private readonly deps: UpdaterDeps

  constructor(deps: UpdaterDeps) {
    this.deps = deps
  }

  stop(): void {
    this.stopped = true
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    this.cancelRestart?.()
    this.cancelRestart = null
  }

  /** What the Update tab shows. */
  state(): UpdateState {
    const s = this.deps.load()
    const install = this.install ?? { kind: 'none' as const }
    const current = this.deps.version
    const folderVersion = install.kind === 'folder' && install.reference ? this.deps.folderVersion(install.reference) : undefined
    const newer = (v: string | undefined) => !!v && compareVersions(v, current) > 0
    const settings = this.deps.settings()
    const out: UpdateState = {
      current,
      available: newer(s.latest) || newer(folderVersion),
      install,
      autoUpdate: settings.autoUpdate,
      checkEnabled: settings.checkEnabled,
      log: s.log ?? []
    }
    if (s.latest) out.latest = s.latest
    if (s.checkedAt !== undefined) out.checkedAt = s.checkedAt
    if (this.checking) out.checking = true
    if (s.error) out.error = s.error
    if (s.notes) out.notes = s.notes
    if (s.notesUrl) out.notesUrl = s.notesUrl
    const command = updateCommand(install)
    if (command) out.command = command
    if (folderVersion) out.folderVersion = folderVersion
    if (s.skipped) out.skipped = s.skipped
    if (s.remindAt !== undefined) out.remindAt = s.remindAt
    if (s.run) out.run = s.run
    return out
  }

  private change(next: UpdateStore): void {
    this.deps.save(next)
    this.deps.onChange(this.state())
  }

  /** How this copy was installed, from Orca's plugin list. Kept when Orca cannot be asked. */
  async refreshInstall(): Promise<InstallInfo> {
    const key = pluginKeyFromPath(this.deps.entryPath)
    try {
      const res = await this.deps.exec(this.deps.orcaCli(), ['plugin', 'list', '--json'], 15_000)
      if (res.code === 0) this.install = installFromList(JSON.parse(res.stdout), key)
    } catch (err) {
      this.deps.log(`update: plugin list failed: ${String((err as Error)?.message ?? err)}`)
    }
    if (!this.install) this.install = key ? { kind: 'git', pluginKey: key } : { kind: 'none' }
    return this.install
  }

  /** Looks for a newer version now. `force`: "Check now" (at most every 30 s). */
  async check(force = false): Promise<UpdateState> {
    if (this.checking) {
      await this.checking
      return this.state()
    }
    const now = this.deps.now()
    if (force) {
      if (now - this.lastForced < FORCE_GAP) return this.state()
      this.lastForced = now
    }
    const run = this.runCheck()
    this.checking = run
    this.deps.onChange(this.state())
    try {
      await run
    } finally {
      this.checking = undefined
    }
    const state = this.state()
    this.deps.onChange(state)
    return state
  }

  private async runCheck(): Promise<void> {
    await this.refreshInstall()
    const s = this.deps.load()
    const now = this.deps.now()
    let latest = s.latest
    let etag = s.etag
    let error: string | undefined
    try {
      const res = await this.deps.fetch(`${API}/tags?per_page=100`, { headers: { ...HEADERS, ...(etag && latest ? { 'If-None-Match': etag } : {}) } })
      if (res.status === 304) {
        // Unchanged since the last look.
      } else if (res.ok) {
        const rows = await res.json()
        const names = Array.isArray(rows) ? rows.map((r) => String(r?.name ?? '')) : []
        latest = latestTag(names) ?? latest
        etag = res.headers.get('etag') ?? undefined
      } else if (res.status === 403 || res.status === 429) {
        latest = (await this.lsRemote()) ?? latest
      } else {
        throw new Error(`GitHub answered ${res.status}`)
      }
    } catch (err) {
      const fromGit = await this.lsRemote().catch(() => undefined)
      if (fromGit) latest = fromGit
      else error = `Could not check for updates: ${String((err as Error)?.message ?? err)}`
    }

    // Reload store before saving so concurrent later/skip/unskip/dismiss edits are preserved.
    const latestStore = this.deps.load()
    const next: UpdateStore = { ...latestStore, checkedAt: now }
    if (etag) next.etag = etag
    if (error) {
      next.error = error
      next.failures = (latestStore.failures ?? 0) + 1
    } else {
      delete next.error
      delete next.failures
    }
    if (latest && latest !== latestStore.latest) {
      next.latest = latest
      next.latestSeenAt = now
      delete next.notes
      delete next.notesUrl
      if (compareVersions(latest, this.deps.version) > 0) Object.assign(next, await this.notes(latest))
    }
    this.deps.save(next)
  }

  /** The release notes of a version, or a link to what changed since this one. */
  private async notes(version: string): Promise<Pick<UpdateStore, 'notes' | 'notesUrl'>> {
    try {
      const res = await this.deps.fetch(`${API}/releases/tags/v${version}`, { headers: HEADERS })
      if (res.ok) {
        const body = await res.json()
        const text = typeof body?.body === 'string' ? body.body.trim() : ''
        return {
          ...(text ? { notes: text.length > NOTES_MAX ? `${text.slice(0, NOTES_MAX)}…` : text } : {}),
          notesUrl: typeof body?.html_url === 'string' ? body.html_url : `${REPOSITORY_URL}/releases/tag/v${version}`
        }
      }
    } catch {
      // The compare link below.
    }
    return { notesUrl: `${REPOSITORY_URL}/compare/v${this.deps.version}...v${version}` }
  }

  /** The newest tag from `git ls-remote`, when GitHub's API is rate-limited or unreachable. */
  private async lsRemote(): Promise<string | undefined> {
    const res = await this.deps.exec('git', ['ls-remote', '--tags', '--refs', `${REPOSITORY_URL}.git`, 'v*'], 20_000)
    if (res.code !== 0) return undefined
    const names = res.stdout
      .split('\n')
      .map((line) => line.split('\t')[1]?.replace('refs/tags/', '') ?? '')
      .filter(Boolean)
    return latestTag(names)
  }

  /** "Update now", or the automatic update. Returns at once; the update runs on. */
  async start(by: 'user' | 'auto'): Promise<UpdateState> {
    if (this.starting || this.deps.load().pending) return this.state()
    this.starting = true
    try {
      const install = this.install ?? (await this.refreshInstall())
      const s = this.deps.load()
      if (s.pending) return this.state()
      if (!updatable(install.kind) || !install.pluginKey) {
        this.change({ ...s, run: { phase: 'failed', from: this.deps.version, at: this.deps.now(), message: 'This copy of OAH cannot be updated from the panel.' } })
        return this.state()
      }
      const to = install.kind === 'folder' && install.reference ? this.deps.folderVersion(install.reference) ?? s.latest : s.latest
      const pending = { from: this.deps.version, ...(to ? { to } : {}), startedAt: this.deps.now(), by }
      this.change({ ...s, pending, run: { phase: 'running', from: this.deps.version, ...(to ? { to } : {}), at: this.deps.now() } })
      void this.runUpdate(install, by).catch((err) => this.deps.log(`update failed: ${String((err as Error)?.message ?? err)}`))
      return this.state()
    } finally {
      this.starting = false
    }
  }

  private async runUpdate(install: InstallInfo, by: 'user' | 'auto'): Promise<void> {
    const cli = this.deps.orcaCli()
    const key = install.pluginKey!
    this.deps.log(`update: orca plugin update ${key} (${by})`)
    let res: { code: number; stdout: string; stderr: string }
    try {
      res = await this.deps.exec(cli, ['plugin', 'update', key, '--json'], 300_000)
    } catch (err) {
      const s = this.deps.load()
      const from = this.deps.version
      const to = s.pending?.to
      const at = this.deps.now()
      const detail = String((err as Error)?.message ?? err)
      const attempts = by === 'auto' && s.latest ? { version: s.latest, count: (s.attempts?.version === s.latest ? s.attempts.count : 0) + 1, lastAt: at } : s.attempts
      const next: UpdateStore = {
        ...s,
        ...(attempts ? { attempts } : {}),
        run: { phase: 'failed', from, ...(to ? { to } : {}), at, message: detail },
        log: withLog(s.log, { at, from, by, result: 'failed', ...(to ? { to } : {}), detail })
      }
      delete next.pending
      this.change(next)
      throw err
    }
    const output = `${res.stdout}\n${res.stderr}`
    const s = this.deps.load()
    const from = this.deps.version
    const to = s.pending?.to
    const at = this.deps.now()
    const done = (run: NonNullable<UpdateStore['run']>, entry: Omit<UpdateLogEntry, 'at' | 'from' | 'by'>, extra: Partial<UpdateStore> = {}) => {
      const next: UpdateStore = { ...s, ...extra, run, log: withLog(s.log, { at, from, by, ...entry }) }
      delete next.pending
      this.change(next)
    }

    if (res.code === 3 || /approval_(required|stale)/.test(output)) {
      const approveCommand = approveCommandFrom(res.stdout, install)
      this.deps.log(`update: needs approval (${approveCommand ?? 'no command'})`)
      done(
        { phase: 'approval', from, ...(to ? { to } : {}), at, message: 'This version asks Orca for more access. Run the command below to approve and install it.', ...(approveCommand ? { approveCommand } : {}) },
        { result: 'approval', ...(to ? { to } : {}) },
        s.latest ? { autoBlocked: s.latest } : {}
      )
      if (by === 'auto' && s.latest) await this.deps.notify(`OAH ${s.latest} needs your approval`, 'It asks Orca for more access. Open the OAH panel\'s Update tab to approve it.').catch(() => false)
      return
    }
    if (res.code !== 0) {
      const detail = errorText(res.stdout) ?? (res.stderr.trim().split('\n').slice(-2).join(' ') || `exit ${res.code}`)
      this.deps.log(`update: failed: ${detail}`)
      const attempts = by === 'auto' && s.latest ? { version: s.latest, count: (s.attempts?.version === s.latest ? s.attempts.count : 0) + 1, lastAt: at } : s.attempts
      done({ phase: 'failed', from, ...(to ? { to } : {}), at, message: detail }, { result: 'failed', ...(to ? { to } : {}), detail }, attempts ? { attempts } : {})
      return
    }
    const installed = versionFrom(res.stdout)
    if (installed && compareVersions(installed, from) === 0) {
      done(
        { phase: 'unchanged', from, at, message: install.kind === 'folder' ? 'The folder holds the same version.' : 'Nothing newer for this install (it may follow a branch or be pinned to a commit).' },
        { result: 'unchanged' }
      )
      return
    }
    // Installed. Orca normally starts the new worker, which replaces this daemon; if it has not
    // after a while, ask it to.
    this.deps.log(`update: installed ${installed ?? to ?? '?'}; waiting for the plugin to restart`)
    if (this.deps.sleep) {
      await this.deps.sleep(15_000)
    } else {
      await new Promise<void>((resolve) => {
        if (this.stopped) return resolve()
        this.cancelRestart = resolve
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null
          this.cancelRestart = null
          resolve()
        }, 15_000)
      })
    }
    if (this.stopped) return
    await this.deps.exec(cli, ['plugin', 'restart', key, '--json'], 30_000).catch(() => undefined)
  }

  /** At start: an update this daemon was started by (a new version) is done; one still pending
   *  with the same version after `PENDING_TIMEOUT` has failed. */
  resumeAfterRestart(): void {
    const s = this.deps.load()
    if (!s.pending) return
    const now = this.deps.now()
    const { from, by } = s.pending
    if (compareVersions(this.deps.version, from) !== 0) {
      const next: UpdateStore = {
        ...s,
        run: { phase: 'done', from, to: this.deps.version, at: now, message: `Updated ${from} → ${this.deps.version}.` },
        log: withLog(s.log, { at: now, from, to: this.deps.version, result: 'updated', by })
      }
      delete next.pending
      delete next.attempts
      this.deps.log(`update: now running ${this.deps.version} (was ${from})`)
      this.change(next)
    } else if (now - s.pending.startedAt > PENDING_TIMEOUT) {
      const message = 'The update did not bring a new version. Try again, or run the command by hand.'
      const attempts = by === 'auto' && s.latest ? { version: s.latest, count: (s.attempts?.version === s.latest ? s.attempts.count : 0) + 1, lastAt: now } : s.attempts
      const next: UpdateStore = {
        ...s,
        ...(attempts ? { attempts } : {}),
        run: { phase: 'failed', from, ...(s.pending.to ? { to: s.pending.to } : {}), at: now, message },
        log: withLog(s.log, { at: now, from, ...(s.pending.to ? { to: s.pending.to } : {}), result: 'failed', by, detail: 'timed out' })
      }
      delete next.pending
      this.change(next)
    }
  }

  later(): UpdateState {
    this.change({ ...this.deps.load(), remindAt: this.deps.now() + REMIND_LATER })
    return this.state()
  }

  skip(): UpdateState {
    const s = this.deps.load()
    if (s.latest) this.change({ ...s, skipped: s.latest })
    return this.state()
  }

  unskip(): UpdateState {
    const s = { ...this.deps.load() }
    delete s.skipped
    this.change(s)
    return this.state()
  }

  /** Clears the last run's outcome (the panel's "Dismiss"). */
  dismiss(): UpdateState {
    const s = { ...this.deps.load() }
    if (s.pending) return this.state()
    delete s.run
    this.change(s)
    return this.state()
  }

  /** The daemon's tick: check when due, remind once per version, update by itself when allowed. */
  async tick(): Promise<void> {
    this.resumeAfterRestart()
    const settings = this.deps.settings()
    if (settings.checkEnabled && checkDue(this.deps.load(), this.deps.now(), this.jitter)) await this.check()
    if (!this.install) await this.refreshInstall()
    const s = this.deps.load()
    const current = this.deps.version
    const latest = s.latest
    if (!latest || compareVersions(latest, current) <= 0) return
    if (settings.checkEnabled && s.notified !== latest && s.skipped !== latest && !s.pending) {
      const auto = settings.autoUpdate && this.install?.kind !== undefined && (this.install.kind === 'git' || this.install.kind === 'catalog')
      const shown = await this.deps
        .notify(`OAH ${latest} is available`, auto ? 'It installs by itself when you are away and no hand-off is running.' : "You're on " + current + '. Open the OAH panel\'s Update tab to update.')
        .catch(() => false)
      if (shown) this.deps.save({ ...this.deps.load(), notified: latest })
    }
    if (settings.autoUpdate) {
      const { quiet, idleMs } = this.deps.quiet()
      if (autoDue(this.deps.load(), current, this.install?.kind ?? 'none', this.deps.now(), quiet, idleMs)) {
        this.deps.log(`update: installing ${latest} by itself (idle ${Math.round(idleMs / 60_000)} min, at least ${AUTO_AWAY / 60_000})`)
        await this.start('auto')
      }
    }
  }
}

/** The message of a `{ ok: false, error }` answer from the Orca CLI. */
function errorText(stdout: string): string | undefined {
  try {
    const parsed = JSON.parse(stdout)
    const err = parsed?.error
    if (err) return `${err.code ? `${err.code}: ` : ''}${err.message ?? ''}`.trim()
  } catch {
    // Not JSON.
  }
  return undefined
}

/** The version `orca plugin update --json` says it installed, when it says. */
function versionFrom(stdout: string): string | undefined {
  try {
    const parsed = JSON.parse(stdout)
    const r = parsed?.result ?? parsed
    const v = r?.version ?? r?.plugin?.version ?? r?.updated?.version ?? r?.to?.version ?? r?.installed?.version
    return typeof v === 'string' ? v : undefined
  } catch {
    return undefined
  }
}
