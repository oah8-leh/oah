// Node adapter for local Hermes Agent sessions and local LLM providers.
// Strictly read-only against ~/.hermes/config.yaml and ~/.hermes/state.db; never reads message content.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  OpenCodeClientLike,
  OpenCodeIdleMessage,
  OpenCodeModelInfo,
  OpenCodeModelRef,
  OpenCodeProviderInfo,
  OpenCodeSessionInfo,
  OpenCodeStructuredError
} from './opencode-recovery.ts'
import { isKnownLocalProvider, normalizeProviderId } from './opencode-recovery.ts'

export type HermesFetchLike = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal }
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

export type HermesConfiguredProvider = {
  id: string
  name?: string
  baseUrl?: string
}

export type HermesConfigSummary = {
  defaultModel?: string
  defaultProvider?: string
  defaultBaseUrl?: string
  providers: HermesConfiguredProvider[]
}

export function resolveHermesHome(configured = ''): string {
  const trimmed = configured.trim()
  if (trimmed) return trimmed
  const fromEnv = process.env.HERMES_HOME?.trim()
  if (fromEnv) return fromEnv
  return join(homedir(), '.hermes')
}

function stripYamlComment(line: string): string {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (ch === "'" && !inDouble) inSingle = !inSingle
    else if (ch === '"' && !inSingle && line[i - 1] !== '\\') inDouble = !inDouble
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i).trimEnd()
    }
  }
  return line.trimEnd()
}

function unquoteYamlScalar(raw: string): string {
  const s = raw.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim()
  }
  return s
}

/** Lightweight parser for the `model:`, `providers:`, and `custom_providers:` blocks in `~/.hermes/config.yaml`. */
export function parseHermesConfigYaml(raw: string): HermesConfigSummary {
  const summary: HermesConfigSummary = { providers: [] }
  const providersById = new Map<string, HermesConfiguredProvider>()
  const upsertProvider = (id: string, patch: Partial<HermesConfiguredProvider>) => {
    const clean = id.trim()
    if (!clean) return
    const key = clean.toLowerCase()
    const prev = providersById.get(key) ?? { id: clean }
    providersById.set(key, {
      ...prev,
      ...(patch.name ? { name: patch.name } : {}),
      ...(patch.baseUrl ? { baseUrl: patch.baseUrl } : {})
    })
  }

  let section: '' | 'model' | 'providers' | 'custom_providers' = ''
  let currentProviderId = ''
  let currentCustom: { id?: string; name?: string; baseUrl?: string } | null = null

  const flushCustom = () => {
    if (!currentCustom) return
    const id = currentCustom.id || currentCustom.name
    if (id) {
      upsertProvider(id, {
        ...(currentCustom.name ? { name: currentCustom.name } : {}),
        ...(currentCustom.baseUrl ? { baseUrl: currentCustom.baseUrl } : {})
      })
    }
    currentCustom = null
  }

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = stripYamlComment(rawLine)
    if (!line.trim()) continue
    const indent = line.length - line.trimStart().length
    const trimmed = line.trim()

    if (indent === 0) {
      flushCustom()
      currentProviderId = ''
      if (trimmed === 'model:') section = 'model'
      else if (trimmed === 'providers:') section = 'providers'
      else if (trimmed === 'custom_providers:') section = 'custom_providers'
      else section = ''
      continue
    }

    if (section === 'model' && indent === 2) {
      const m = trimmed.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/)
      if (!m) continue
      const key = m[1]!
      const val = unquoteYamlScalar(m[2]!)
      if (!val) continue
      if (key === 'default' || key === 'model') summary.defaultModel = val
      else if (key === 'provider') summary.defaultProvider = val
      else if (key === 'base_url' || key === 'url') summary.defaultBaseUrl = val
      continue
    }

    if (section === 'providers') {
      if (indent === 2) {
        const m = trimmed.match(/^([a-zA-Z0-9_.-]+):\s*$/)
        currentProviderId = m ? m[1]! : ''
        if (currentProviderId) upsertProvider(currentProviderId, {})
      } else if (indent >= 4 && currentProviderId) {
        const m = trimmed.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/)
        if (!m) continue
        const key = m[1]!
        const val = unquoteYamlScalar(m[2]!)
        if (!val) continue
        if (key === 'base_url' || key === 'api' || key === 'url') {
          upsertProvider(currentProviderId, { baseUrl: val })
        } else if (key === 'name') {
          upsertProvider(currentProviderId, { name: val })
        }
      }
      continue
    }

    if (section === 'custom_providers') {
      if (trimmed.startsWith('- ')) {
        flushCustom()
        currentCustom = {}
        const rest = trimmed.slice(2).trim()
        const m = rest.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/)
        if (m) {
          const key = m[1]!
          const val = unquoteYamlScalar(m[2]!)
          if (key === 'id') currentCustom.id = val
          else if (key === 'name') currentCustom.name = val
          else if (key === 'base_url' || key === 'url') currentCustom.baseUrl = val
        }
      } else if (currentCustom) {
        const m = trimmed.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/)
        if (!m) continue
        const key = m[1]!
        const val = unquoteYamlScalar(m[2]!)
        if (!val) continue
        if (key === 'id') currentCustom.id = val
        else if (key === 'name') currentCustom.name = val
        else if (key === 'base_url' || key === 'url') currentCustom.baseUrl = val
      }
    }
  }
  flushCustom()

  summary.providers = [...providersById.values()]
  return summary
}

function normalizeHttpUrl(raw: string | undefined): string | undefined {
  const s = (raw ?? '').trim().replace(/\/+$/, '')
  if (!s) return undefined
  if (s.startsWith(':')) return `http://127.0.0.1${s}`
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) return `http://${s}`
  return s
}

function stripApiSuffix(url: string): string {
  return url.replace(/\/(?:api\/tags|v1\/models|api\/v1\/models|api|v1)$/i, '').replace(/\/+$/, '')
}

function isLoopbackUrl(url: string | undefined): boolean {
  if (!url) return false
  try {
    const parsed = new URL(url)
    const host = parsed.hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

export function inferHermesProviderFromBaseUrl(
  baseUrl: string | undefined,
  configured: readonly HermesConfiguredProvider[] = []
): string | undefined {
  const norm = normalizeHttpUrl(baseUrl)
  if (!norm) return undefined
  const normRoot = stripApiSuffix(norm).toLowerCase()
  for (const p of configured) {
    const pUrl = normalizeHttpUrl(p.baseUrl)
    if (pUrl && stripApiSuffix(pUrl).toLowerCase() === normRoot) {
      return p.id
    }
  }
  try {
    const parsed = new URL(norm)
    if (parsed.port === '11434') return 'ollama'
    if (parsed.port === '1234') return 'lmstudio'
    if (parsed.port === '8000') return 'vllm'
    if (parsed.port === '8080') return 'llamacpp'
  } catch {
    // ignore malformed URL
  }
  return undefined
}

/** Parses Hermes `display_metadata` JSON on a `failed_turn` row into structured error fields without reading message content. */
export function parseHermesFailedTurnError(displayMetadata: unknown): OpenCodeStructuredError | undefined {
  let obj: Record<string, unknown> | null = null
  if (typeof displayMetadata === 'string' && displayMetadata.trim()) {
    try {
      const parsed = JSON.parse(displayMetadata)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) obj = parsed as Record<string, unknown>
    } catch {
      return { message: displayMetadata.trim() }
    }
  } else if (displayMetadata && typeof displayMetadata === 'object' && !Array.isArray(displayMetadata)) {
    obj = displayMetadata as Record<string, unknown>
  }
  if (!obj) return undefined

  const surface =
    obj.error_surface && typeof obj.error_surface === 'object' && !Array.isArray(obj.error_surface)
      ? (obj.error_surface as Record<string, unknown>)
      : undefined

  const message =
    typeof obj.error === 'string' && obj.error.trim()
      ? obj.error.trim()
      : typeof surface?.message === 'string' && surface.message.trim()
        ? surface.message.trim()
        : typeof surface?.detail === 'string' && surface.detail.trim()
          ? surface.detail.trim()
          : undefined

  const type =
    typeof surface?.code === 'string' && surface.code.trim()
      ? surface.code.trim()
      : typeof surface?.kind === 'string' && surface.kind.trim()
        ? surface.kind.trim()
        : typeof obj.type === 'string' && obj.type.trim()
          ? obj.type.trim()
          : undefined

  let status: number | undefined
  if (typeof surface?.status === 'number' && Number.isFinite(surface.status)) {
    status = surface.status
  } else if (typeof obj.status === 'number' && Number.isFinite(obj.status)) {
    status = obj.status
  } else if (message) {
    const m = message.match(/\bHTTP\s+(\d{3})\b/i)
    if (m) status = Number(m[1])
  }

  let retryAfterMs: number | undefined
  if (typeof surface?.retry_after_ms === 'number' && Number.isFinite(surface.retry_after_ms)) {
    retryAfterMs = surface.retry_after_ms
  } else if (typeof obj.retryAfterMs === 'number' && Number.isFinite(obj.retryAfterMs)) {
    retryAfterMs = obj.retryAfterMs
  } else if (typeof surface?.retry_after === 'number' && Number.isFinite(surface.retry_after)) {
    retryAfterMs = Math.round(surface.retry_after * 1000)
  }

  if (!message && !type && status === undefined && retryAfterMs === undefined) return undefined
  return {
    ...(type ? { type } : {}),
    ...(message ? { message } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {})
  }
}

export function resolveHermesSessionModel(params: {
  rawModel: string | null | undefined
  billingProvider: string | null | undefined
  billingBaseUrl: string | null | undefined
  modelConfig: string | null | undefined
  config: HermesConfigSummary
  modelProviderHints?: ReadonlyMap<string, string>
}): OpenCodeModelRef | undefined {
  const rawModel = typeof params.rawModel === 'string' ? params.rawModel.trim() : ''
  if (!rawModel) return undefined

  let cfgProvider: string | undefined
  let cfgBaseUrl: string | undefined
  if (typeof params.modelConfig === 'string' && params.modelConfig.trim()) {
    try {
      const parsed = JSON.parse(params.modelConfig)
      if (parsed && typeof parsed === 'object') {
        if (typeof (parsed as any).provider === 'string' && (parsed as any).provider.trim()) {
          cfgProvider = (parsed as any).provider.trim()
        }
        if (typeof (parsed as any).base_url === 'string' && (parsed as any).base_url.trim()) {
          cfgBaseUrl = (parsed as any).base_url.trim()
        }
      }
    } catch {
      // ignore invalid JSON
    }
  }

  const billingProvider = typeof params.billingProvider === 'string' && params.billingProvider.trim() ? params.billingProvider.trim() : undefined
  const baseUrl = (typeof params.billingBaseUrl === 'string' && params.billingBaseUrl.trim()) || cfgBaseUrl

  let providerID = billingProvider || cfgProvider
  if (providerID && normalizeProviderId(providerID) === 'custom') {
    providerID = inferHermesProviderFromBaseUrl(baseUrl, params.config.providers) ?? 'custom'
  }
  if (!providerID && baseUrl) {
    providerID = inferHermesProviderFromBaseUrl(baseUrl, params.config.providers)
  }

  // Check explicit `provider/model` prefix when provider matches a known local or configured provider.
  let modelId = rawModel
  const slash = rawModel.indexOf('/')
  if (slash > 0 && slash < rawModel.length - 1) {
    const prefix = rawModel.slice(0, slash)
    const rest = rawModel.slice(slash + 1)
    const configuredMatch = params.config.providers.some((p) => normalizeProviderId(p.id) === normalizeProviderId(prefix))
    if (isKnownLocalProvider(prefix) || configuredMatch || (providerID && normalizeProviderId(providerID) === normalizeProviderId(prefix))) {
      providerID = providerID || prefix
      modelId = rest
    }
  }

  // Match bare model ID against live discovered local models (e.g. LM Studio MLX model when first turn failed before billing).
  if (!providerID && params.modelProviderHints?.has(modelId)) {
    providerID = params.modelProviderHints.get(modelId)
  }

  // Fall back to config.yaml default provider if this session uses the configured default model.
  if (!providerID && params.config.defaultProvider && (!params.config.defaultModel || params.config.defaultModel === rawModel || params.config.defaultModel === modelId)) {
    const def = params.config.defaultProvider
    providerID = normalizeProviderId(def) === 'custom'
      ? (inferHermesProviderFromBaseUrl(params.config.defaultBaseUrl, params.config.providers) ?? 'custom')
      : def
  }

  if (!providerID) return undefined
  return { providerID, id: modelId }
}

const BUILTIN_LOCAL_PROVIDERS: readonly { id: string; name: string; defaultUrl: () => string | undefined }[] = [
  { id: 'lmstudio', name: 'LM Studio', defaultUrl: () => normalizeHttpUrl(process.env.LM_BASE_URL) ?? 'http://127.0.0.1:1234/v1' },
  { id: 'ollama', name: 'Ollama', defaultUrl: () => normalizeHttpUrl(process.env.OLLAMA_HOST) ?? 'http://127.0.0.1:11434' },
  { id: 'vllm', name: 'vLLM', defaultUrl: () => undefined },
  { id: 'llamacpp', name: 'llama.cpp', defaultUrl: () => undefined }
]

async function fetchJsonQuiet(fetchFn: HermesFetchLike, url: string, timeoutMs: number): Promise<unknown | null> {
  try {
    const signal = (AbortSignal as any).timeout?.(timeoutMs)
    const res = await fetchFn(url, { ...(signal ? { signal } : {}) })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

function extractOpenAIModelIds(raw: unknown): { id: string; name?: string }[] {
  const list = Array.isArray((raw as any)?.data)
    ? (raw as any).data
    : Array.isArray((raw as any)?.models)
      ? (raw as any).models
      : Array.isArray(raw)
        ? raw
        : []
  const out: { id: string; name?: string }[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const id =
      typeof (item as any).id === 'string'
        ? (item as any).id.trim()
        : typeof (item as any).key === 'string'
          ? (item as any).key.trim()
          : typeof (item as any).name === 'string'
            ? (item as any).name.trim()
            : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name = typeof (item as any).display_name === 'string' && (item as any).display_name.trim()
      ? (item as any).display_name.trim()
      : typeof (item as any).name === 'string' && (item as any).name.trim()
        ? (item as any).name.trim()
        : undefined
    out.push({ id, ...(name ? { name } : {}) })
  }
  return out
}

export type NodeHermesClientOptions = {
  hermesHome?: () => string
  fetch?: HermesFetchLike
  probeTimeoutMs?: number
  now?: () => number
}

const ACTIVE_WINDOW_MS = 10 * 60_000

export function nodeHermesClient(opts: NodeHermesClientOptions = {}): OpenCodeClientLike {
  const getHome = opts.hermesHome ?? (() => resolveHermesHome())
  const fetchFn: HermesFetchLike =
    opts.fetch ?? ((url, init) => (globalThis as any).fetch(url, init))
  const probeTimeoutMs = opts.probeTimeoutMs ?? 2_000
  const now = opts.now ?? (() => Date.now())

  let lastModelProviderHints = new Map<string, string>()

  const readConfig = (): HermesConfigSummary => {
    const cfgPath = join(getHome(), 'config.yaml')
    if (!existsSync(cfgPath)) return { providers: [] }
    try {
      return parseHermesConfigYaml(readFileSync(cfgPath, 'utf8'))
    } catch {
      return { providers: [] }
    }
  }

  const resolveProviderEndpoints = (cfg: HermesConfigSummary): OpenCodeProviderInfo[] => {
    const byId = new Map<string, OpenCodeProviderInfo>()
    for (const b of BUILTIN_LOCAL_PROVIDERS) {
      const defUrl = b.defaultUrl()
      byId.set(b.id, { id: b.id, name: b.name, ...(defUrl ? { baseURL: defUrl } : {}) })
    }
    for (const p of cfg.providers) {
      const key = normalizeProviderId(p.id)
      const prev = byId.get(key)
      const url = normalizeHttpUrl(p.baseUrl) ?? prev?.baseURL
      byId.set(key, {
        id: prev?.id ?? p.id,
        name: p.name ?? prev?.name ?? p.id,
        ...(url ? { baseURL: url } : {})
      })
    }
    if (cfg.defaultProvider) {
      const key = normalizeProviderId(cfg.defaultProvider)
      if (key && key !== 'auto') {
        const prev = byId.get(key)
        const url = normalizeHttpUrl(cfg.defaultBaseUrl) ?? prev?.baseURL
        byId.set(key, {
          id: prev?.id ?? cfg.defaultProvider,
          name: prev?.name ?? cfg.defaultProvider,
          ...(url ? { baseURL: url } : {})
        })
      }
    }
    return [...byId.values()]
  }

  const probeProviderModels = async (provider: OpenCodeProviderInfo): Promise<OpenCodeModelInfo[]> => {
    const baseURL = provider.baseURL
    if (!baseURL) return []
    const normId = normalizeProviderId(provider.id)
    // Only auto-probe known local providers or loopback endpoints so we never hit remote cloud APIs.
    if (!isKnownLocalProvider(normId) && !isLoopbackUrl(baseURL)) return []

    const root = stripApiSuffix(baseURL)
    let raw: unknown | null = null
    if (normId === 'ollama') {
      raw = await fetchJsonQuiet(fetchFn, `${root}/api/tags`, probeTimeoutMs)
      if (!raw) raw = await fetchJsonQuiet(fetchFn, `${root}/v1/models`, probeTimeoutMs)
    } else if (normId === 'lmstudio' || normId === 'lm-studio') {
      raw = await fetchJsonQuiet(fetchFn, `${root}/v1/models`, probeTimeoutMs)
      if (!raw) raw = await fetchJsonQuiet(fetchFn, `${root}/api/v1/models`, probeTimeoutMs)
    } else {
      const target = /\/v1$/i.test(baseURL) ? `${baseURL}/models` : `${root}/v1/models`
      raw = await fetchJsonQuiet(fetchFn, target, probeTimeoutMs)
    }
    if (!raw) return []

    return extractOpenAIModelIds(raw).map((m) => ({
      id: m.id,
      providerID: provider.id,
      ...(m.name ? { name: m.name } : {}),
      enabled: true
    }))
  }

  const openDb = (): DatabaseSync => {
    const dbPath = join(getHome(), 'state.db')
    if (!existsSync(dbPath)) {
      throw new Error(`Hermes state.db not found at ${dbPath}`)
    }
    return new DatabaseSync(dbPath, { readOnly: true })
  }

  const listModelsImpl = async (): Promise<OpenCodeModelInfo[]> => {
    const cfg = readConfig()
    const providers = resolveProviderEndpoints(cfg)
    const nested = await Promise.all(providers.map((p) => probeProviderModels(p)))
    const models = nested.flat()
    const hints = new Map<string, string>()
    for (const m of models) {
      if (!hints.has(m.id)) hints.set(m.id, m.providerID)
    }
    lastModelProviderHints = hints
    return models
  }

  return {
    async listProviders() {
      const cfg = readConfig()
      return resolveProviderEndpoints(cfg)
    },

    async listModels() {
      return listModelsImpl()
    },

    async listSessions(limit = 50) {
      const cfg = readConfig()
      if (lastModelProviderHints.size === 0) {
        await listModelsImpl().catch(() => [])
      }
      const db = openDb()
      try {
        const rows = db
          .prepare(
            `SELECT s.id, s.parent_session_id, s.model, s.model_config, s.billing_provider, s.billing_base_url,
                    s.cwd, s.title, s.started_at, s.ended_at, s.last_activity_at, s.archived,
                    m.role AS last_role, m.finish_reason AS last_finish_reason, m.display_kind AS last_display_kind
               FROM sessions s
               LEFT JOIN messages m ON m.id = (
                 SELECT id FROM messages WHERE session_id = s.id ORDER BY id DESC LIMIT 1
               )
              WHERE s.archived = 0
                AND s.parent_session_id IS NULL
                AND COALESCE(s.source, '') NOT IN ('cron', 'subagent')
              ORDER BY COALESCE(s.last_activity_at, s.started_at) DESC
              LIMIT ?`
          )
          .all(Math.max(1, Math.min(200, Math.floor(limit))))

        const out: OpenCodeSessionInfo[] = []
        for (const row of rows) {
          const id = typeof row.id === 'string' ? row.id : ''
          if (!id) continue
          const created = typeof row.started_at === 'number' && Number.isFinite(row.started_at) ? Math.round(row.started_at * 1000) : 0
          const updatedSec = typeof row.last_activity_at === 'number' && Number.isFinite(row.last_activity_at) ? row.last_activity_at : typeof row.started_at === 'number' ? row.started_at : 0
          const updated = Math.round(updatedSec * 1000)
          const model = resolveHermesSessionModel({
            rawModel: typeof row.model === 'string' ? row.model : null,
            billingProvider: typeof row.billing_provider === 'string' ? row.billing_provider : null,
            billingBaseUrl: typeof row.billing_base_url === 'string' ? row.billing_base_url : null,
            modelConfig: typeof row.model_config === 'string' ? row.model_config : null,
            config: cfg,
            modelProviderHints: lastModelProviderHints
          })

          let outcome: 'succeeded' | 'failed' | 'interrupted' | undefined
          const lastKind = typeof row.last_display_kind === 'string' ? row.last_display_kind : ''
          const lastFinish = typeof row.last_finish_reason === 'string' ? row.last_finish_reason : ''
          const lastRole = typeof row.last_role === 'string' ? row.last_role : ''
          if (lastKind === 'failed_turn') outcome = 'failed'
          else if (lastFinish === 'interrupted') outcome = 'interrupted'
          else if (lastRole === 'assistant') outcome = 'succeeded'

          const directory = typeof row.cwd === 'string' && row.cwd.trim() ? row.cwd.trim() : undefined
          const title = typeof row.title === 'string' && row.title.trim() ? row.title.trim() : undefined
          out.push({
            id,
            ...(model ? { model } : {}),
            ...(outcome ? { outcome } : {}),
            time: { created, updated },
            ...(title ? { title } : {}),
            ...(directory ? { directory } : {})
          })
        }
        return out
      } finally {
        db.close()
      }
    },

    async activeSessions() {
      const db = openDb()
      try {
        const cutoffSec = (now() - ACTIVE_WINDOW_MS) / 1000
        const rows = db
          .prepare(
            `SELECT s.id
               FROM sessions s
               JOIN messages m ON m.id = (
                 SELECT id FROM messages WHERE session_id = s.id ORDER BY id DESC LIMIT 1
               )
              WHERE s.ended_at IS NULL
                AND s.archived = 0
                AND COALESCE(s.last_activity_at, s.started_at) >= ?
                AND m.role IN ('user', 'tool')`
          )
          .all(cutoffSec)
        const active = new Set<string>()
        for (const row of rows) {
          if (typeof row.id === 'string' && row.id) active.add(row.id)
        }
        return active
      } finally {
        db.close()
      }
    },

    async latestIdleMessage(sessionId: string): Promise<OpenCodeIdleMessage | null> {
      const db = openDb()
      try {
        // Explicitly omit `content` so conversation text is never even read from SQLite.
        const row = db
          .prepare(
            `SELECT id, role, finish_reason, display_kind, display_metadata, timestamp
               FROM messages
              WHERE session_id = ?
              ORDER BY id DESC
              LIMIT 1`
          )
          .get(sessionId)
        if (!row) return null
        const id = row.id !== undefined && row.id !== null ? String(row.id) : ''
        if (!id) return null
        const created = typeof row.timestamp === 'number' && Number.isFinite(row.timestamp) ? Math.round(row.timestamp * 1000) : 0
        const kind = typeof row.display_kind === 'string' ? row.display_kind : ''
        const finish = typeof row.finish_reason === 'string' ? row.finish_reason : ''
        const role = typeof row.role === 'string' ? row.role : ''

        let outcome: 'succeeded' | 'failed' | 'interrupted' | null = null
        if (kind === 'failed_turn') outcome = 'failed'
        else if (finish === 'interrupted') outcome = 'interrupted'
        else if (role === 'assistant') outcome = 'succeeded'
        if (!outcome) return null

        const error = outcome === 'failed' ? parseHermesFailedTurnError(row.display_metadata) : undefined
        return {
          id,
          created,
          outcome,
          ...(error ? { error } : {})
        }
      } finally {
        db.close()
      }
    },

    async switchModel() {
      throw new Error('Hermes local recovery retries the current model and does not switch models.')
    }
  }
}
