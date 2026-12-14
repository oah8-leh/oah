// File-backed persistence for `oahd` under `~/.orca/oah/` (or `OAH_HOME` for tests/isolation).
// Atomic writes (temp + rename) with 0700 directory and 0600 file permissions.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { heldOutList } from '../core/selector.ts'
import { ALL_SETTINGS, checked, settingValues, type SettingValues } from '../core/settings.ts'
import {
  DEFAULT_OPENCODE_CONTINUE_PROMPT,
  parseListSetting,
  parseWorkspaceOverrides,
  type OpenCodeRecoveryState
} from '../core/opencode-recovery.ts'
import { DATA_DIR, LIVE_DIR } from '../core/statusline.ts'
import { DEFAULT_CONFIG, PROVIDERS, type Config, type RotatorState } from '../core/types.ts'
import type { UsageCache } from '../core/usage-cache.ts'
import type { UsageSamples } from '../core/usage-history.ts'
import type { UpdateStore } from '../core/update.ts'

const DIR_MODE = 0o700
const FILE_MODE = 0o600

export function resolveOahHome(env: Record<string, string | undefined> = process.env): string {
  const custom = env.OAH_HOME?.trim()
  return custom || join(homedir(), '.orca', 'oah')
}

export function socketPathFor(home: string): string {
  return join(home, 'oahd.sock')
}

export function pidPathFor(home: string): string {
  return join(home, 'oahd.pid')
}

export function logPathFor(home: string): string {
  return join(home, 'oahd.log')
}

/** Caps `oahd.log` at `maxBytes` (default 2 MB), retaining the newest half on a line boundary. */
export function rotateLogIfNeeded(logPath: string, maxBytes = 2 * 1024 * 1024): void {
  try {
    if (!existsSync(logPath)) return
    const st = statSync(logPath)
    if (st.size <= maxBytes) return
    const text = readFileSync(logPath, 'utf8')
    const keepFrom = Math.max(0, text.length - Math.floor(maxBytes / 2))
    const nl = text.indexOf('\n', keepFrom)
    const slice = text.slice(nl >= 0 && nl + 1 < text.length ? nl + 1 : keepFrom)
    const tmp = `${logPath}.${process.pid}.tmp`
    writeFileSync(tmp, slice, { mode: FILE_MODE, encoding: 'utf8' })
    renameSync(tmp, logPath)
  } catch {
    // Best-effort log rotation.
  }
}

/** Converts raw stored settings (from `config.json`) into the engine's `Config`. */
export function configFromStored(s: Record<string, unknown>): Config {
  const v = settingValues(s)
  const d = DEFAULT_CONFIG
  const num = (k: string) => v[k] as number
  const str = (k: string) => v[k] as string
  const early = v.timing === 'early'
  const ordered = v.pick === 'my-order'
  return {
    ...d,
    mode: ordered ? 'my-order' : 'smart',
    strategy: ordered ? 'drain' : 'smart',
    switchBack: ordered,
    horizonMinutes: early ? num('early_minutes') : 0,
    lowFiveHour: early ? 97 : 100,
    floorFiveHour: early && num('early_percent_left') > 0 ? 100 - num('early_percent_left') : 100,
    lowSevenDay: early ? 99 : 100,
    runningSessions: early ? 'move' : 'limit',
    autoSwitchOnThreshold: early,
    autoSwapIdleAfterSeconds: early ? num('idle_minutes') * 60 : 0,
    waitForReset: v.when_all_used !== 'stop',
    switchCooldownMinutes: num('switch_cooldown_minutes'),
    minHeadroomGap: d.minHeadroomGap,
    autoMessage: str('auto_message'),
    retryOnApiError: num('max_api_retries') > 0,
    maxApiRetries: num('max_api_retries'),
    chain: ordered && typeof s.chain === 'string' ? s.chain : d.chain,
    ...(ordered && s.serverChains && typeof s.serverChains === 'object' && !Array.isArray(s.serverChains)
      ? {
          serverChains: Object.fromEntries(
            Object.entries(s.serverChains as Record<string, unknown>).filter(
              (entry): entry is [string, string] => typeof entry[0] === 'string' && typeof entry[1] === 'string'
            )
          )
        }
      : {}),
    ...(Array.isArray(s.disabledServers)
      ? { disabledServers: s.disabledServers.filter((id): id is string => typeof id === 'string' && id.trim() !== '') }
      : {}),
    modelFallback: str('model_fallback'),
    defaultCooldownMinutes: num('default_cooldown_minutes'),
    pollIntervalSeconds: num('poll_interval_seconds'),
    usageCacheMaxAgeHours: d.usageCacheMaxAgeHours,
    orcaCliPath: str('orca_cli_path'),
    activeTerminal: v.active_terminal as Config['activeTerminal'],
    countdownSeconds: num('active_countdown_seconds'),
    presenceSeconds: num('active_presence_seconds'),
    reminderMinutes: num('active_reminder_minutes'),
    restoreUnsent: v.restore_unsent_text as boolean,
    protectBackgroundJobs: v.protect_background_jobs !== false,
    exactResume: v.exact_resume !== false,
    terminalHandoff: v.terminal_handoff === 'orca' ? 'orca' : 'oah',
    directQuota: v.direct_quota !== false,
    awayMinutes: num('away_minutes'),
    modelWindowPolicy: v.model_window_policy as Config['modelWindowPolicy'],
    pins: s.pins && typeof s.pins === 'object' && !Array.isArray(s.pins) ? { ...(s.pins as Record<string, string>) } : {},
    heldOut: heldOutList(s.heldOut),
    quotaLinks: Array.isArray(s.quotaLinks) ? s.quotaLinks.filter((key): key is string => typeof key === 'string') : [],
    services: Object.fromEntries(
      PROVIDERS.map((p) => [p, typeof s[`service_${p}`] === 'boolean' ? s[`service_${p}`] : d.services[p]])
    ) as Config['services'],
    opencodeRecovery: {
      allDetected: v.opencode_all_detected === true,
      selectedModels: parseListSetting(str('opencode_selected_models')),
      excludedModels: parseListSetting(str('opencode_excluded_models')),
      customLocalProviders: parseListSetting(str('opencode_custom_local_providers')),
      workspaceOverrides: parseWorkspaceOverrides(str('opencode_workspace_overrides')),
      maxRetries: num('opencode_max_retries'),
      continuePrompt: str('opencode_continue_prompt').trim() || DEFAULT_OPENCODE_CONTINUE_PROMPT
    },
    hermesRecovery: {
      allDetected: v.hermes_all_detected === true,
      selectedModels: parseListSetting(str('hermes_selected_models')),
      excludedModels: parseListSetting(str('hermes_excluded_models')),
      customLocalProviders: parseListSetting(str('hermes_custom_local_providers')),
      workspaceOverrides: parseWorkspaceOverrides(str('hermes_workspace_overrides')),
      maxRetries: num('hermes_max_retries'),
      continuePrompt: str('hermes_continue_prompt').trim() || DEFAULT_OPENCODE_CONTINUE_PROMPT
    }
  }
}

export class FileStore {
  readonly home: string
  readonly configPath: string
  readonly statePath: string
  readonly usagePath: string
  readonly samplesPath: string
  readonly updatePath: string
  readonly opencodeStatePath: string
  readonly hermesStatePath: string
  readonly liveDir: string
  /** Legacy/shared statusline live directory (`~/.orca/account-rotator/live`) written by `claude-statusline.sh`. */
  readonly fallbackLiveDir: string | null
  private rawConfig: Record<string, unknown> | null = null

  constructor(home: string = resolveOahHome(), fallbackLiveDir?: string | null) {
    this.home = home
    this.configPath = join(home, 'config.json')
    this.statePath = join(home, 'state.json')
    this.usagePath = join(home, 'usage.json')
    this.samplesPath = join(home, 'samples.json')
    this.updatePath = join(home, 'update.json')
    this.opencodeStatePath = join(home, 'opencode-recovery.json')
    this.hermesStatePath = join(home, 'hermes-recovery.json')
    this.liveDir = join(home, 'live')
    const defaultHome = join(homedir(), '.orca', 'oah')
    this.fallbackLiveDir = fallbackLiveDir !== undefined ? fallbackLiveDir : home === defaultHome ? join(homedir(), DATA_DIR, LIVE_DIR) : null
  }

  ensureDir(): void {
    mkdirSync(this.home, { recursive: true, mode: DIR_MODE })
    try {
      chmodSync(this.home, DIR_MODE)
    } catch {
      // Ignore on filesystems that do not support chmod.
    }
  }

  private readJson<T>(filePath: string): T | null {
    try {
      if (!existsSync(filePath)) return null
      return JSON.parse(readFileSync(filePath, 'utf8')) as T
    } catch {
      try {
        if (existsSync(filePath)) renameSync(filePath, `${filePath}.corrupt.${Date.now()}`)
      } catch {
        // Best-effort preservation of corrupt JSON.
      }
      return null
    }
  }

  private writeJson(filePath: string, data: unknown): void {
    this.ensureDir()
    mkdirSync(dirname(filePath), { recursive: true, mode: DIR_MODE })
    const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
    try {
      writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: FILE_MODE, encoding: 'utf8' })
      try {
        chmodSync(tmp, FILE_MODE)
      } catch {
        // Best-effort permission lock.
      }
      renameSync(tmp, filePath)
    } catch (err) {
      try {
        if (existsSync(tmp)) unlinkSync(tmp)
      } catch {
        // Ignore cleanup failure.
      }
      throw err
    }
  }

  loadRawConfig(): Record<string, unknown> {
    if (!this.rawConfig) {
      const parsed = this.readJson<Record<string, unknown>>(this.configPath)
      this.rawConfig = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    }
    return { ...this.rawConfig }
  }

  loadConfig(): Config {
    return configFromStored(this.loadRawConfig())
  }

  settingValues(): SettingValues {
    return settingValues(this.loadRawConfig())
  }

  setSetting(key: string, value: unknown): SettingValues {
    const raw = this.loadRawConfig()
    if (key.startsWith('service_')) {
      const provider = key.slice('service_'.length)
      if (!(PROVIDERS as readonly string[]).includes(provider) || typeof value !== 'boolean') {
        throw new Error(`Invalid service setting ${key}=${String(value)}`)
      }
      raw[key] = value
    } else if (key === 'chain') {
      if (typeof value !== 'string') throw new Error(`Invalid chain value: ${String(value)}`)
      raw[key] = value
    } else {
      const spec = ALL_SETTINGS.find((s) => s.key === key)
      if (!spec) throw new Error(`Unknown setting "${key}"`)
      const normalized = checked(spec, value)
      if (normalized === undefined) {
        throw new Error(`Invalid value for "${key}": ${String(value)}`)
      }
      raw[key] = normalized
    }
    this.writeJson(this.configPath, raw)
    this.rawConfig = raw
    return settingValues(raw)
  }

  /** Stores a paired server's Custom Order chain without colliding with local `chain`. */
  setServerChain(server: string, chain: string): void {
    const raw = this.loadRawConfig()
    const existing =
      raw.serverChains && typeof raw.serverChains === 'object' && !Array.isArray(raw.serverChains)
        ? { ...(raw.serverChains as Record<string, string>) }
        : {}
    existing[server] = chain
    raw.serverChains = existing
    this.writeJson(this.configPath, raw)
    this.rawConfig = raw
  }

  /** Enables or pauses automatic hand-offs for a specific paired remote server. */
  setServerDisabled(server: string, disabled: boolean): string[] {
    const raw = this.loadRawConfig()
    const current = Array.isArray(raw.disabledServers)
      ? raw.disabledServers.filter((id): id is string => typeof id === 'string' && id.trim() !== '')
      : []
    const next = current.filter((id) => id !== server)
    if (disabled) next.push(server)
    next.sort()
    raw.disabledServers = next
    this.writeJson(this.configPath, raw)
    this.rawConfig = raw
    return next
  }

  /** The plugin's own update checks (daemon/updater.ts). */
  loadUpdate(): UpdateStore {
    const parsed = this.readJson<UpdateStore>(this.updatePath)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  }

  saveUpdate(state: UpdateStore): void {
    this.writeJson(this.updatePath, state)
  }

  loadState(): RotatorState | null {
    return this.readJson<RotatorState>(this.statePath)
  }

  saveState(state: RotatorState): void {
    this.writeJson(this.statePath, state)
  }

  loadOpenCodeState(): OpenCodeRecoveryState | null {
    return this.readJson<OpenCodeRecoveryState>(this.opencodeStatePath)
  }

  saveOpenCodeState(state: OpenCodeRecoveryState): void {
    this.writeJson(this.opencodeStatePath, state)
  }

  loadHermesState(): OpenCodeRecoveryState | null {
    return this.readJson<OpenCodeRecoveryState>(this.hermesStatePath)
  }

  saveHermesState(state: OpenCodeRecoveryState): void {
    this.writeJson(this.hermesStatePath, state)
  }

  loadUsage(): unknown {
    return this.readJson<UsageCache>(this.usagePath)
  }

  saveUsage(cache: UsageCache): void {
    this.writeJson(this.usagePath, cache)
  }

  loadQuotaRetries(): Record<string, number> {
    const retries = this.readJson<Record<string, number>>(join(this.home, 'quota-retries.json'))
    return retries && typeof retries === 'object' && !Array.isArray(retries) ? retries : {}
  }

  saveQuotaRetries(retries: Record<string, number>): void {
    this.writeJson(join(this.home, 'quota-retries.json'), retries)
  }

  loadSamples(): unknown {
    return this.readJson<UsageSamples>(this.samplesPath)
  }

  saveSamples(samples: UsageSamples): void {
    this.writeJson(this.samplesPath, samples)
  }

  getPins(): Record<string, string> {
    const raw = this.loadRawConfig()
    return raw.pins && typeof raw.pins === 'object' && !Array.isArray(raw.pins) ? { ...(raw.pins as Record<string, string>) } : {}
  }

  /** Links the given accounts for Live quota unless they are linked already; returns the ones
   *  newly linked (none: nothing is written). */
  autoLinkQuota(seatKeys: string[]): string[] {
    const links = new Set(this.loadConfig().quotaLinks)
    const added = seatKeys.filter((key) => !links.has(key))
    if (!added.length) return []
    const raw = this.loadRawConfig()
    raw.quotaLinks = [...new Set([...links, ...added])].sort()
    this.writeJson(this.configPath, raw)
    this.rawConfig = raw
    return [...new Set(added)]
  }

  setPin(target: string, seatKey: string): Record<string, string> {
    const raw = this.loadRawConfig()
    const pins = this.getPins()
    pins[target] = seatKey
    raw.pins = pins
    this.writeJson(this.configPath, raw)
    this.rawConfig = raw
    return pins
  }

  removePin(target: string): Record<string, string> {
    const raw = this.loadRawConfig()
    const pins = this.getPins()
    delete pins[target]
    raw.pins = pins
    this.writeJson(this.configPath, raw)
    this.rawConfig = raw
    return pins
  }

  /** The accounts held out of rotation, by seat key. */
  getHeldOut(): string[] {
    return heldOutList(this.loadRawConfig().heldOut)
  }

  /** Holds an account out of rotation, or puts it back; returns the held-out accounts. Only the
   *  held-out ones are stored, so an account added later takes part without being named. */
  setHeldOut(seatKey: string, held: boolean): string[] {
    const raw = this.loadRawConfig()
    const keys = this.getHeldOut().filter((key) => key !== seatKey)
    if (held) keys.push(seatKey)
    raw.heldOut = keys.sort()
    this.writeJson(this.configPath, raw)
    this.rawConfig = raw
    return [...keys]
  }

  exportConfig(): Record<string, unknown> {
    return {
      schema: 'oah-config/v1',
      settings: this.loadRawConfig()
    }
  }

  importConfig(payload: Record<string, unknown>): Record<string, unknown> {
    const incoming = (payload.settings && typeof payload.settings === 'object' ? payload.settings : payload) as Record<string, unknown>
    const raw = this.loadRawConfig()
    let changed = false
    for (const [k, v] of Object.entries(incoming)) {
      if (k === 'orca_cli_path') continue
      if (k === 'pins' && v && typeof v === 'object' && !Array.isArray(v)) {
        raw.pins = { ...(v as Record<string, string>) }
        changed = true
        continue
      }
      if (k === 'heldOut' && Array.isArray(v)) {
        raw.heldOut = heldOutList(v).sort()
        changed = true
        continue
      }
      if (k === 'disabledServers' && Array.isArray(v)) {
        raw.disabledServers = [...new Set(v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim()))].sort()
        changed = true
        continue
      }
      if (k === 'serverChains' && v && typeof v === 'object' && !Array.isArray(v)) {
        const clean: Record<string, string> = {}
        for (const [srv, chain] of Object.entries(v as Record<string, unknown>)) {
          if (typeof chain === 'string') clean[srv] = chain
        }
        raw.serverChains = clean
        changed = true
        continue
      }
      if (k === 'quotaLinks' && Array.isArray(v)) {
        raw.quotaLinks = [...new Set(v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0))]
        changed = true
        continue
      }
      if (k.startsWith('service_')) {
        const provider = k.slice('service_'.length)
        if ((PROVIDERS as readonly string[]).includes(provider) && typeof v === 'boolean') {
          raw[k] = v
          changed = true
        }
        continue
      }
      if (k === 'chain') {
        if (typeof v === 'string') {
          raw[k] = v
          changed = true
        }
        continue
      }
      const spec = ALL_SETTINGS.find((s) => s.key === k)
      if (!spec) continue
      const normalized = checked(spec, v)
      if (normalized !== undefined) {
        raw[k] = normalized
        changed = true
      }
    }
    if (changed) {
      this.writeJson(this.configPath, raw)
      this.rawConfig = raw
    }
    return settingValues(raw)
  }

  readLive(fileName: string): string | null {
    const candidates = [
      join(this.liveDir, fileName),
      ...(this.fallbackLiveDir ? [join(this.fallbackLiveDir, fileName)] : [])
    ]
    let bestPath: string | null = null
    let bestMtime = -1
    for (const full of candidates) {
      try {
        if (!existsSync(full)) continue
        const mtime = statSync(full).mtimeMs
        if (mtime > bestMtime) {
          bestMtime = mtime
          bestPath = full
        }
      } catch {
        // Ignore unreadable candidate.
      }
    }
    if (!bestPath) return null
    try {
      return readFileSync(bestPath, 'utf8')
    } catch {
      return null
    }
  }

  removeStaleSocket(sockPath: string): void {
    try {
      if (existsSync(sockPath)) unlinkSync(sockPath)
    } catch {
      // Ignore if already gone.
    }
  }
}
