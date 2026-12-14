// Resilient auto-continue retry recovery for local LLMs run through OpenCode.
// Pure domain rules + stateful coordinator. Never stores conversation content or raw error text.

export const OPENCODE_AGENTS = ['opencode', 'opencode2'] as const
export type OpenCodeAgentId = (typeof OPENCODE_AGENTS)[number]

export const HERMES_AGENTS = ['hermes'] as const
export type HermesAgentId = (typeof HERMES_AGENTS)[number]

export type LocalRecoveryAgentId = OpenCodeAgentId | HermesAgentId

export function isOpenCodeAgent(agent: unknown): agent is OpenCodeAgentId {
  return typeof agent === 'string' && (OPENCODE_AGENTS as readonly string[]).includes(agent)
}

export function isHermesAgent(agent: unknown): agent is HermesAgentId {
  return typeof agent === 'string' && (HERMES_AGENTS as readonly string[]).includes(agent)
}

/** Provider sources automatically recognized as local (Q13, Q16). */
export const KNOWN_LOCAL_PROVIDERS = ['ollama', 'lmstudio', 'vllm', 'llamacpp'] as const
const KNOWN_LOCAL_ALIASES = new Set<string>(['ollama', 'lmstudio', 'lm-studio', 'vllm', 'llamacpp', 'llama-cpp', 'llama.cpp'])

/** Hard backoff / Retry-After cap (2 minutes, matching OAH's Fibonacci backoff ceiling; Q26, Q29, Q37). */
export const MAX_RECOVERY_BACKOFF_MS = 120_000
export const DEFAULT_OPENCODE_MAX_RETRIES = 6
export const DEFAULT_OPENCODE_CONTINUE_PROMPT = 'Continue where you left off.'

export type OpenCodeErrorCategory = 'network' | 'timeout' | 'rate_limit' | 'overload' | 'server_error'
export type OpenCodeNonTransientCategory = 'auth' | 'config' | 'context_limit' | 'malformed' | 'refusal' | 'other'

export type OpenCodeStructuredError = {
  type?: string
  message?: string
  status?: number
  retryAfterMs?: number
}

export type OpenCodeProviderInfo = {
  id: string
  name?: string
  activation?: string
  baseURL?: string
}

export type OpenCodeModelInfo = {
  /** Model ID within its provider (e.g. `google/gemma-4-31b` or `qwen3:32b`). */
  id: string
  providerID: string
  name?: string
  enabled?: boolean
  status?: string
}

export type OpenCodeModelRef = {
  providerID: string
  id: string
  variant?: string
}

export type OpenCodeSessionInfo = {
  id: string
  parentID?: string
  model?: OpenCodeModelRef
  outcome?: 'succeeded' | 'failed' | 'interrupted'
  time: {
    created: number
    updated: number
    busy?: number
    idle?: number
    archived?: number
  }
  title?: string
  directory?: string
}

export type OpenCodeIdleMessage = {
  id: string
  created: number
  outcome: 'succeeded' | 'failed' | 'interrupted'
  error?: OpenCodeStructuredError
}

export type OpenCodeWorkspaceOverride = {
  allDetected?: boolean
  selectedModels?: string[]
  excludedModels?: string[]
}

export type OpenCodeRecoveryConfig = {
  /** Opt-in mode that automatically includes all detected local models (Q2, Q11). */
  allDetected: boolean
  /** Explicit ordered eligible models (`providerID/modelID`). Also sets preferred order in all-detected mode (Q2, Q20). */
  selectedModels: string[]
  /** Models explicitly excluded from recovery (Q9, Q20). */
  excludedModels: string[]
  /** Additional configured OpenCode provider IDs marked as local by the user (Q13, Q16). */
  customLocalProviders: string[]
  /** Per-workspace overrides keyed by workspaceId or directory path; replaces global list when set (Q14, Q35). */
  workspaceOverrides: Record<string, OpenCodeWorkspaceOverride>
  /** Shared per-turn automatic recovery send cap, excluding the original failed request (Q5, Q17, Q21, Q38). */
  maxRetries: number
  /** Brief continuation prompt sent on retry or after a model switch (Q18, Q45). */
  continuePrompt: string
}

export const DEFAULT_OPENCODE_RECOVERY_CONFIG: OpenCodeRecoveryConfig = {
  allDetected: false,
  selectedModels: [],
  excludedModels: [],
  customLocalProviders: [],
  workspaceOverrides: {},
  maxRetries: DEFAULT_OPENCODE_MAX_RETRIES,
  continuePrompt: DEFAULT_OPENCODE_CONTINUE_PROMPT
}

export type OpenCodeStopReason =
  | 'retry_limit'
  | 'no_available_models'
  | 'retry_after_exceeded'
  | 'unsent_draft'
  | 'unchecked_draft'
  | 'session_ambiguous'
  | 'interface_unavailable'
  | 'non_transient_error'
  | 'send_failed'

export type OpenCodeRecoveryStatus = 'waiting' | 'retrying' | 'stopped' | 'succeeded'

/** Persisted per-session tracker. Strictly metadata only — no conversation or raw error text (Q31). */
export type OpenCodeSessionTracker = {
  sessionId: string
  surface: 'terminal' | 'chat'
  orcaSessionId?: string
  terminalId?: string
  workspaceId?: string
  directory?: string
  title?: string
  status: OpenCodeRecoveryStatus
  currentModel: string
  initialModel: string
  attempts: number
  attemptsOnCurrent: number
  maxAttempts: number
  errorCategory?: OpenCodeErrorCategory
  stopReason?: OpenCodeStopReason
  nextRetryAt?: number
  retryAfterAt?: number
  lastHandledIdleId?: string
  updatedAt: number
}

export type OpenCodeRecoveryState = {
  sessions: Record<string, OpenCodeSessionTracker>
}

export function emptyOpenCodeRecoveryState(): OpenCodeRecoveryState {
  return { sessions: {} }
}

/** Snapshot item shown in the panel for active or recently stopped OpenCode recoveries (Q12, Q40). */
export type OpenCodeRecoveryItem = {
  sessionId: string
  surface: 'terminal' | 'chat'
  orcaSessionId?: string
  terminalId?: string
  workspaceId?: string
  title?: string
  status: OpenCodeRecoveryStatus
  currentModel: string
  initialModel: string
  attempt: number
  maxAttempts: number
  errorCategory?: OpenCodeErrorCategory
  stopReason?: OpenCodeStopReason
  nextRetryAt?: number
  retryAfterAt?: number
  canRetry: boolean
  updatedAt: number
}

/** Discovered local catalog returned to OAH Settings UI for review and selection (Q11, Q16, Q20). */
export type OpenCodeCatalog = {
  available: boolean
  error?: string
  providers: {
    id: string
    name: string
    knownLocal: boolean
    customLocal: boolean
    local: boolean
    activation?: string
  }[]
  localModels: {
    key: string
    providerID: string
    id: string
    name: string
    available: boolean
    eligible: boolean
    excluded: boolean
  }[]
  eligible: string[]
  usingWorkspaceOverride: boolean
  workspaceKey?: string
}

/** Metadata-only history event emitted to OAH's 7-day History store (Q31, Q36). */
export type OpenCodeHistoryEvent = {
  at: number
  sessionId: string
  terminalId?: string
  surface: 'terminal' | 'chat'
  fromModel: string
  toModel: string
  attempt: number
  maxAttempts: number
  errorCategory?: OpenCodeErrorCategory
  outcome: 'retried' | 'model_switched' | 'succeeded' | 'stopped'
  stopReason?: OpenCodeStopReason
  retryAfterAt?: number
}

export type OrcaOpenCodeTerminal = {
  terminalId: string
  agent: LocalRecoveryAgentId
  state: string
  workspaceId?: string
  directory?: string
  sessionId?: string
  hostId?: string
}

export type OrcaOpenCodeChat = {
  orcaSessionId: string
  agent: LocalRecoveryAgentId
  state: string
  workspaceId?: string
  directory?: string
  title?: string
  updatedAt?: number
  hostId?: string
}

export type OpenCodeClientLike = {
  listProviders(directory?: string): Promise<OpenCodeProviderInfo[]>
  listModels(directory?: string): Promise<OpenCodeModelInfo[]>
  listSessions(limit?: number): Promise<OpenCodeSessionInfo[]>
  activeSessions(): Promise<Set<string>>
  latestIdleMessage(sessionId: string): Promise<OpenCodeIdleMessage | null>
  switchModel(sessionId: string, model: OpenCodeModelRef): Promise<void>
  sendPrompt?(sessionId: string, text: string): Promise<void>
}

export type OpenCodeOrcaBridge = {
  listTerminals(): Promise<OrcaOpenCodeTerminal[]>
  listChats(): Promise<OrcaOpenCodeChat[]>
  readTerminalDraft(terminalId: string): Promise<string | undefined>
  sendChat?(orcaSessionId: string, text: string): Promise<void>
  sendTerminal?(terminalId: string, text: string): Promise<void>
  focusedWorkspace?(): Promise<{ workspaceId?: string; directory?: string; hostId?: string } | null>
}

export type OpenCodeRecoveryDeps = {
  serviceName?: string
  opencode: OpenCodeClientLike
  orca: OpenCodeOrcaBridge
  config: () => OpenCodeRecoveryConfig
  isPaused?: () => boolean
  loadState: () => OpenCodeRecoveryState | null
  saveState: (state: OpenCodeRecoveryState) => void
  recordHistory: (event: OpenCodeHistoryEvent) => void
  notify: (title: string, body: string) => Promise<void>
  log: (message: string) => void
  now: () => number
  onChange: () => void
}

// ---- Pure helpers -------------------------------------------------------------------------

export function canonicalModelKey(providerID: string, modelID: string): string {
  const p = providerID.trim()
  const m = modelID.trim()
  if (!p) return m
  if (!m) return p
  return `${p}/${m}`
}

export function parseModelKey(key: string): OpenCodeModelRef | null {
  const trimmed = key.trim()
  const slash = trimmed.indexOf('/')
  if (slash <= 0 || slash >= trimmed.length - 1) return null
  return {
    providerID: trimmed.slice(0, slash),
    id: trimmed.slice(slash + 1)
  }
}

export function parseListSetting(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    const out: string[] = []
    for (const item of raw) {
      if (typeof item !== 'string') continue
      const s = item.trim()
      if (s && !out.includes(s)) out.push(s)
    }
    return out
  }
  if (typeof raw !== 'string') return []
  const out: string[] = []
  for (const part of raw.split(/[\n,;]+/)) {
    const s = part.trim()
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

export function normalizeProviderId(providerID: string): string {
  return providerID.trim().toLowerCase()
}

export function isKnownLocalProvider(providerID: string): boolean {
  return KNOWN_LOCAL_ALIASES.has(normalizeProviderId(providerID))
}

export function isLocalProvider(providerID: string, customLocalProviders: readonly string[]): boolean {
  const norm = normalizeProviderId(providerID)
  if (!norm) return false
  if (KNOWN_LOCAL_ALIASES.has(norm)) return true
  return customLocalProviders.some((c) => normalizeProviderId(c) === norm)
}

export function isLocalHost(hostId: string | undefined): boolean {
  return !hostId || hostId === 'local'
}

/** Parses optional workspace override JSON stored in settings (`workspaceId` or directory -> override). */
export function parseWorkspaceOverrides(raw: unknown): Record<string, OpenCodeWorkspaceOverride> {
  let obj: unknown = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return {}
    try {
      obj = JSON.parse(trimmed)
    } catch {
      return {}
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {}
  const out: Record<string, OpenCodeWorkspaceOverride> = {}
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = k.trim()
    if (!key || !v || typeof v !== 'object' || Array.isArray(v)) continue
    const rec = v as Record<string, unknown>
    const override: OpenCodeWorkspaceOverride = {}
    if (typeof rec.allDetected === 'boolean') override.allDetected = rec.allDetected
    if (rec.selectedModels !== undefined) override.selectedModels = parseListSetting(rec.selectedModels)
    if (rec.excludedModels !== undefined) override.excludedModels = parseListSetting(rec.excludedModels)
    if (override.allDetected !== undefined || override.selectedModels !== undefined || override.excludedModels !== undefined) {
      out[key] = override
    }
  }
  return out
}

/** Resolves effective eligible local models and availability for a workspace (Q2, Q9, Q11, Q14, Q20, Q27, Q35). */
export function resolveEligibleModels(
  detectedModels: readonly OpenCodeModelInfo[],
  config: OpenCodeRecoveryConfig,
  workspaceKeys: readonly (string | undefined)[] = []
): {
  eligible: string[]
  detectedLocal: OpenCodeModelInfo[]
  available: Set<string>
  excluded: Set<string>
  allDetected: boolean
  usingOverride: boolean
  matchedOverrideKey?: string
} {
  const detectedLocal = detectedModels.filter((m) => isLocalProvider(m.providerID, config.customLocalProviders))
  const available = new Set<string>()
  for (const m of detectedLocal) {
    if (m.enabled !== false && m.status !== 'deprecated') {
      available.add(canonicalModelKey(m.providerID, m.id))
    }
  }

  let override: OpenCodeWorkspaceOverride | undefined
  let matchedOverrideKey: string | undefined
  for (const candidate of workspaceKeys) {
    if (candidate && config.workspaceOverrides[candidate]) {
      override = config.workspaceOverrides[candidate]
      matchedOverrideKey = candidate
      break
    }
  }

  // Q35: an explicit workspace override replaces the global list for that workspace.
  const usingOverride = override !== undefined
  const allDetected = usingOverride ? override!.allDetected === true : config.allDetected
  const selectedRaw = usingOverride ? (override!.selectedModels ?? []) : config.selectedModels
  const excludedRaw = usingOverride ? (override!.excludedModels ?? []) : config.excludedModels
  const excluded = new Set(excludedRaw.map((m) => m.trim()).filter(Boolean))

  const eligible: string[] = []
  const add = (key: string) => {
    const trimmed = key.trim()
    if (!trimmed || excluded.has(trimmed) || eligible.includes(trimmed)) return
    const ref = parseModelKey(trimmed)
    if (!ref || !isLocalProvider(ref.providerID, config.customLocalProviders)) return
    eligible.push(trimmed)
  }

  // User-controlled order first.
  for (const key of selectedRaw) add(key)

  // In all-detected mode, append newly discovered local models in OpenCode's reported order (Q11, Q20).
  if (allDetected) {
    for (const m of detectedLocal) {
      add(canonicalModelKey(m.providerID, m.id))
    }
  }

  return { eligible, detectedLocal, available, excluded, allDetected, usingOverride, matchedOverrideKey }
}

/** Parses a Retry-After duration (ms) from structured error fields without retaining raw error text. */
function extractRetryAfterMs(error: OpenCodeStructuredError): number | undefined {
  if (typeof error.retryAfterMs === 'number' && Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0) {
    return Math.round(error.retryAfterMs)
  }
  const msg = typeof error.message === 'string' ? error.message : ''
  if (!msg) return undefined
  const m = msg.match(/\bretry[- ]after[:\s]+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?)?\b/i)
  if (!m) return undefined
  const value = Number(m[1])
  if (!Number.isFinite(value) || value <= 0) return undefined
  const unit = (m[2] ?? 's').toLowerCase()
  if (unit.startsWith('ms') || unit.startsWith('milli')) return Math.round(value)
  if (unit.startsWith('m')) return Math.round(value * 60_000)
  return Math.round(value * 1_000)
}

/** Classifies an OpenCode structured error into transient vs non-transient categories (Q4, Q33). */
export function classifyOpenCodeError(
  error: OpenCodeStructuredError | null | undefined
):
  | { transient: true; category: OpenCodeErrorCategory; retryAfterMs?: number }
  | { transient: false; category: OpenCodeNonTransientCategory } {
  if (!error || (typeof error.type !== 'string' && typeof error.message !== 'string' && typeof error.status !== 'number')) {
    return { transient: false, category: 'other' }
  }
  const type = (error.type ?? '').toLowerCase()
  const message = (error.message ?? '').toLowerCase()
  const combined = `${type} ${message}`
  const status = typeof error.status === 'number' && Number.isFinite(error.status) ? error.status : undefined

  // Explicit non-transient exclusions first (Q4, Q33): auth/config, context limits, malformed/empty, refusals.
  if (
    status === 401 ||
    status === 403 ||
    /\b(auth|unauthorized|forbidden|invalid[_ ]api[_ ]key|authentication|unauthenticated|credential|not logged in|permission denied)\b/.test(combined)
  ) {
    return { transient: false, category: 'auth' }
  }
  if (
    /\b(provider\.no-route|model[_ ]not[_ ]found|model unavailable|unsupported[_ ]model|provider[_ ]not[_ ]found|invalid[_ ]config|not configured|unknown model)\b/.test(
      combined
    )
  ) {
    return { transient: false, category: 'config' }
  }
  if (
    status === 413 ||
    /\b(context[_ ]length|context window|maximum context|too many tokens|prompt is too long|token limit|input too long|exceeds.*context|context_length_exceeded)\b/.test(
      combined
    )
  ) {
    return { transient: false, category: 'context_limit' }
  }
  if (/\b(refusal|content[_ ]filter|safety|policy violation|blocked by safety|moderation)\b/.test(combined)) {
    return { transient: false, category: 'refusal' }
  }
  if (
    status === 400 ||
    status === 422 ||
    /\b(malformed|invalid[_ ]json|json parse|empty response|invalid[_ ]request|validation error|schema error)\b/.test(combined)
  ) {
    return { transient: false, category: 'malformed' }
  }

  const retryAfterMs = extractRetryAfterMs(error)

  // Recognized transient failures (Q33).
  if (status === 429 || /\b(rate[_ ]limit|too many requests|throttl|429)\b/.test(combined)) {
    return { transient: true, category: 'rate_limit', ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) }
  }
  if (
    status === 503 ||
    status === 529 ||
    /\b(overload|overloaded|service unavailable|temporarily unavailable|capacity|server busy|529|503)\b/.test(combined)
  ) {
    return { transient: true, category: 'overload', ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) }
  }
  if (status === 408 || status === 504 || /\b(timeout|timed out|etimedout|deadline exceeded|gateway timeout|408|504)\b/.test(combined)) {
    return { transient: true, category: 'timeout', ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) }
  }
  if (
    /\b(econnrefused|econnreset|enotfound|ehostunreach|epipe|eai_again|socket hang up|fetch failed|connection error|connection refused|connection reset|network error|stream disconnected|stream closed|transport error|provider\.network|terminated)\b/.test(
      combined
    )
  ) {
    return { transient: true, category: 'network', ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) }
  }
  if (
    (status !== undefined && status >= 500 && status <= 599) ||
    /\b(internal server error|bad gateway|server[_ ]error|upstream error|500|502)\b/.test(combined)
  ) {
    return { transient: true, category: 'server_error', ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) }
  }

  return { transient: false, category: 'other' }
}

/** Retries the current local model when it is eligible and available, within the retry budget. Never switches models. */
export function pickNextRecoveryTarget(params: {
  currentModel: string
  eligible: readonly string[]
  available: ReadonlySet<string>
  totalAttempts: number
  attemptsOnCurrent: number
  maxRetries: number
  fromFirst?: boolean
}):
  | { ok: true; model: string; switched: false }
  | { ok: false; stopReason: 'retry_limit' | 'no_available_models' } {
  const { currentModel, eligible, available, totalAttempts, maxRetries } = params
  if (maxRetries <= 0 || totalAttempts >= maxRetries) {
    return { ok: false, stopReason: 'retry_limit' }
  }
  if (eligible.includes(currentModel) && available.has(currentModel)) {
    return { ok: true, model: currentModel, switched: false }
  }
  return { ok: false, stopReason: 'no_available_models' }
}

/** Fibonacci backoff schedule matching OAH's `backoffMs` (5s, 5s, 10s, 15s, 25s, 40s, ... capped at 2 min). */
export function recoveryBackoffMs(attempt: number): number {
  let a = 1
  let b = 1
  for (let i = 0; i < attempt; i++) [a, b] = [b, a + b]
  return Math.min(a * 5_000, MAX_RECOVERY_BACKOFF_MS)
}

/** Computes Fibonacci backoff capped at 2 min, honoring Retry-After up to 2 min (Q26, Q29, Q37). */
export function computeRecoveryDelay(
  attemptIndex: number,
  retryAfterMs?: number
): { ok: true; delayMs: number } | { ok: false; stopReason: 'retry_after_exceeded'; retryAfterMs: number } {
  const base = recoveryBackoffMs(Math.max(0, attemptIndex))
  if (retryAfterMs !== undefined && retryAfterMs > MAX_RECOVERY_BACKOFF_MS) {
    return { ok: false, stopReason: 'retry_after_exceeded', retryAfterMs }
  }
  return { ok: true, delayMs: Math.max(base, retryAfterMs ?? 0) }
}

export const OPENCODE_ERROR_WORDS: Record<OpenCodeErrorCategory, string> = {
  network: 'connection error',
  timeout: 'request timed out',
  rate_limit: 'rate limit',
  overload: 'server overloaded',
  server_error: 'server error'
}

export const OPENCODE_STOP_WORDS: Record<OpenCodeStopReason, string> = {
  retry_limit: 'reached retry limit',
  no_available_models: 'local model is not eligible or available',
  retry_after_exceeded: 'provider requested wait over 2 min',
  unsent_draft: 'paused for unsent text in input box',
  unchecked_draft: 'could not confirm input box is empty',
  session_ambiguous: 'could not safely match session',
  interface_unavailable: 'session interface unavailable',
  non_transient_error: 'non-transient error',
  send_failed: 'could not send continuation prompt'
}

// ---- Session matching ---------------------------------------------------------------------

type MatchedSurface = {
  surface: 'terminal' | 'chat'
  session: OpenCodeSessionInfo
  orcaSessionId?: string
  terminalId?: string
  workspaceId?: string
  orcaState: string
}

type MatchOutcome =
  | { kind: 'matched'; match: MatchedSurface }
  | { kind: 'ambiguous'; key: string; surface: 'terminal' | 'chat'; terminalId?: string; orcaSessionId?: string; workspaceId?: string; title?: string }

function normalizeDir(dir: string | undefined): string {
  if (!dir) return ''
  return dir.replace(/\/+$/, '')
}

/** Matches local Orca OpenCode terminals and chats to main OpenCode sessions without guessing ambiguously (Q24, Q28, Q43). */
export function matchOrcaToOpenCodeSessions(
  terminals: readonly OrcaOpenCodeTerminal[],
  chats: readonly OrcaOpenCodeChat[],
  sessions: readonly OpenCodeSessionInfo[]
): MatchOutcome[] {
  // Q28: main sessions only (exclude subagents with parentID and archived sessions).
  const mainSessions = sessions.filter((s) => !s.parentID && !s.time.archived)
  const byId = new Map(mainSessions.map((s) => [s.id, s]))
  const results: MatchOutcome[] = []
  const claimed = new Set<string>()

  // Match chats first (often carry exact titles + directories).
  for (const chat of chats) {
    if (!isLocalHost(chat.hostId)) continue
    const direct = byId.get(chat.orcaSessionId)
    if (direct) {
      claimed.add(direct.id)
      results.push({
        kind: 'matched',
        match: { surface: 'chat', session: direct, orcaSessionId: chat.orcaSessionId, workspaceId: chat.workspaceId, orcaState: chat.state }
      })
      continue
    }
    const dir = normalizeDir(chat.directory)
    const dirMatches = dir ? mainSessions.filter((s) => normalizeDir(s.directory) === dir && !claimed.has(s.id)) : []
    const title = chat.title?.trim().toLowerCase()
    const byTitle = title ? dirMatches.filter((s) => (s.title ?? '').trim().toLowerCase() === title) : []
    if (byTitle.length === 1) {
      claimed.add(byTitle[0]!.id)
      results.push({
        kind: 'matched',
        match: { surface: 'chat', session: byTitle[0]!, orcaSessionId: chat.orcaSessionId, workspaceId: chat.workspaceId, orcaState: chat.state }
      })
    } else if (dirMatches.length === 1) {
      claimed.add(dirMatches[0]!.id)
      results.push({
        kind: 'matched',
        match: { surface: 'chat', session: dirMatches[0]!, orcaSessionId: chat.orcaSessionId, workspaceId: chat.workspaceId, orcaState: chat.state }
      })
    } else if (dirMatches.length > 1) {
      // Narrow to a single failed session in that directory if only one failed and title didn't disambiguate.
      const failed = dirMatches.filter((s) => s.outcome === 'failed')
      if (failed.length === 1 && !title) {
        claimed.add(failed[0]!.id)
        results.push({
          kind: 'matched',
          match: { surface: 'chat', session: failed[0]!, orcaSessionId: chat.orcaSessionId, workspaceId: chat.workspaceId, orcaState: chat.state }
        })
      } else if (failed.length > 0) {
        results.push({
          kind: 'ambiguous',
          key: `chat:${chat.orcaSessionId}`,
          surface: 'chat',
          orcaSessionId: chat.orcaSessionId,
          workspaceId: chat.workspaceId,
          title: chat.title
        })
      }
    }
  }

  // Match terminals (exact sessionId, else unambiguous directory match).
  for (const term of terminals) {
    if (!isLocalHost(term.hostId)) continue
    if (term.sessionId && byId.has(term.sessionId)) {
      const s = byId.get(term.sessionId)!
      claimed.add(s.id)
      results.push({
        kind: 'matched',
        match: { surface: 'terminal', session: s, terminalId: term.terminalId, workspaceId: term.workspaceId, orcaState: term.state }
      })
      continue
    }
    const dir = normalizeDir(term.directory)
    if (!dir) continue
    const dirMatches = mainSessions.filter((s) => normalizeDir(s.directory) === dir && !claimed.has(s.id))
    if (dirMatches.length === 1) {
      claimed.add(dirMatches[0]!.id)
      results.push({
        kind: 'matched',
        match: { surface: 'terminal', session: dirMatches[0]!, terminalId: term.terminalId, workspaceId: term.workspaceId, orcaState: term.state }
      })
    } else if (dirMatches.length > 1) {
      const failed = dirMatches.filter((s) => s.outcome === 'failed')
      if (failed.length > 0) {
        results.push({
          kind: 'ambiguous',
          key: `terminal:${term.terminalId}`,
          surface: 'terminal',
          terminalId: term.terminalId,
          workspaceId: term.workspaceId
        })
      }
    }
  }

  return results
}

// ---- Coordinator --------------------------------------------------------------------------

const TRACKER_RETENTION_MS = 7 * 86_400_000
const SUCCEEDED_DISPLAY_MS = 10 * 60_000

export class OpenCodeRecoveryManager {
  private readonly deps: OpenCodeRecoveryDeps
  private readonly serviceName: string
  private state: OpenCodeRecoveryState = emptyOpenCodeRecoveryState()
  private loaded = false
  private running = false

  constructor(deps: OpenCodeRecoveryDeps) {
    this.deps = deps
    this.serviceName = deps.serviceName?.trim() || 'OpenCode'
  }

  init(): void {
    const raw = this.deps.loadState()
    if (raw && raw.sessions && typeof raw.sessions === 'object') {
      this.state = { sessions: { ...raw.sessions } }
    } else {
      this.state = emptyOpenCodeRecoveryState()
    }
    this.loaded = true
    this.pruneOld()
  }

  private ensureLoaded(): void {
    if (!this.loaded) this.init()
  }

  private persist(): void {
    this.pruneOld()
    this.deps.saveState(this.state)
  }

  private pruneOld(): void {
    const cutoff = this.deps.now() - TRACKER_RETENTION_MS
    for (const [id, tracker] of Object.entries(this.state.sessions)) {
      if (!tracker || typeof tracker.updatedAt !== 'number' || tracker.updatedAt < cutoff) {
        delete this.state.sessions[id]
      }
    }
  }

  /** Items shown in the OAH panel (active retries, waiting backoffs, stopped sessions with Try again). */
  items(): OpenCodeRecoveryItem[] {
    this.ensureLoaded()
    const now = this.deps.now()
    const out: OpenCodeRecoveryItem[] = []
    for (const t of Object.values(this.state.sessions)) {
      if (t.status === 'succeeded' && now - t.updatedAt > SUCCEEDED_DISPLAY_MS) continue
      out.push({
        sessionId: t.sessionId,
        surface: t.surface,
        ...(t.orcaSessionId ? { orcaSessionId: t.orcaSessionId } : {}),
        ...(t.terminalId ? { terminalId: t.terminalId } : {}),
        ...(t.workspaceId ? { workspaceId: t.workspaceId } : {}),
        ...(t.title ? { title: t.title } : {}),
        status: t.status,
        currentModel: t.currentModel,
        initialModel: t.initialModel,
        attempt: t.attempts,
        maxAttempts: t.maxAttempts,
        ...(t.errorCategory ? { errorCategory: t.errorCategory } : {}),
        ...(t.stopReason ? { stopReason: t.stopReason } : {}),
        ...(t.nextRetryAt !== undefined ? { nextRetryAt: t.nextRetryAt } : {}),
        ...(t.retryAfterAt !== undefined ? { retryAfterAt: t.retryAfterAt } : {}),
        canRetry: t.status === 'stopped' && !t.sessionId.startsWith('chat:') && !t.sessionId.startsWith('terminal:'),
        updatedAt: t.updatedAt
      })
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt)
    return out
  }

  /** Milliseconds until the earliest scheduled backoff retry is due, or `undefined` when none wait. */
  nextDueIn(now = this.deps.now()): number | undefined {
    this.ensureLoaded()
    let earliest: number | undefined
    for (const t of Object.values(this.state.sessions)) {
      if (t.status !== 'waiting' || t.nextRetryAt === undefined) continue
      const due = Math.max(0, t.nextRetryAt - now)
      if (earliest === undefined || due < earliest) earliest = due
    }
    return earliest
  }

  /** Reads OpenCode providers & local models for the Settings UI (Q11, Q16, Q20). */
  async discoverCatalog(workspace?: { workspaceId?: string; directory?: string }): Promise<OpenCodeCatalog> {
    const cfg = this.deps.config()
    const focused = workspace ?? (await this.deps.orca.focusedWorkspace?.().catch(() => null)) ?? undefined
    const dir = focused?.directory
    try {
      const [providers, models] = await Promise.all([
        this.deps.opencode.listProviders(dir),
        this.deps.opencode.listModels(dir)
      ])
      const resolved = resolveEligibleModels(models, cfg, [focused?.workspaceId, focused?.directory])
      return {
        available: true,
        providers: providers.map((p) => {
          const knownLocal = isKnownLocalProvider(p.id)
          const customLocal = !knownLocal && isLocalProvider(p.id, cfg.customLocalProviders)
          return {
            id: p.id,
            name: p.name?.trim() || p.id,
            knownLocal,
            customLocal,
            local: knownLocal || customLocal,
            ...(p.activation ? { activation: p.activation } : {})
          }
        }),
        localModels: resolved.detectedLocal.map((m) => {
          const key = canonicalModelKey(m.providerID, m.id)
          return {
            key,
            providerID: m.providerID,
            id: m.id,
            name: m.name?.trim() || m.id,
            available: resolved.available.has(key),
            eligible: resolved.eligible.includes(key),
            excluded: resolved.excluded.has(key)
          }
        }),
        eligible: resolved.eligible,
        usingWorkspaceOverride: resolved.usingOverride,
        ...(resolved.matchedOverrideKey ? { workspaceKey: resolved.matchedOverrideKey } : focused?.workspaceId ? { workspaceKey: focused.workspaceId } : {})
      }
    } catch (err) {
      return {
        available: false,
        error: String((err as Error)?.message ?? err),
        providers: [],
        localModels: [],
        eligible: [],
        usingWorkspaceOverride: false
      }
    }
  }

  /** Periodic sweep: detects local OpenCode failures, enforces guards, executes scheduled retries. */
  async tick(): Promise<void> {
    this.ensureLoaded()
    if (this.running) return
    const cfg = this.deps.config()
    // Q23, Q27: selection is the opt-in; if nothing is eligible globally or in any workspace override, skip unless tracking active recoveries.
    const hasOptIn =
      cfg.allDetected ||
      cfg.selectedModels.length > 0 ||
      Object.values(cfg.workspaceOverrides).some((o) => o.allDetected === true || (o.selectedModels?.length ?? 0) > 0)
    const hasTracked = Object.values(this.state.sessions).some((t) => t.status === 'waiting' || t.status === 'retrying')
    if (!hasOptIn && !hasTracked) return

    this.running = true
    try {
      await this.sweep(cfg)
    } finally {
      this.running = false
    }
  }

  private async sweep(cfg: OpenCodeRecoveryConfig): Promise<void> {
    const [terminals, chats] = await Promise.all([
      this.deps.orca.listTerminals().catch(() => [] as OrcaOpenCodeTerminal[]),
      this.deps.orca.listChats().catch(() => [] as OrcaOpenCodeChat[])
    ])
    const localTerminals = terminals.filter((t) => isLocalHost(t.hostId))
    const localChats = chats.filter((c) => isLocalHost(c.hostId))
    if (localTerminals.length === 0 && localChats.length === 0) return

    let sessions: OpenCodeSessionInfo[]
    let active: Set<string>
    try {
      ;[sessions, active] = await Promise.all([
        this.deps.opencode.listSessions(50),
        this.deps.opencode.activeSessions()
      ])
    } catch (err) {
      this.deps.log(`${this.serviceName.toLowerCase()} recovery: session interface unavailable (${String((err as Error)?.message ?? err)})`)
      return
    }

    const matched = matchOrcaToOpenCodeSessions(localTerminals, localChats, sessions)
    const modelsCache = new Map<string, OpenCodeModelInfo[]>()
    const getModels = async (directory?: string): Promise<OpenCodeModelInfo[]> => {
      const key = directory ?? ''
      const cached = modelsCache.get(key)
      if (cached) return cached
      const list = await this.deps.opencode.listModels(directory).catch(() => [] as OpenCodeModelInfo[])
      modelsCache.set(key, list)
      return list
    }

    let changed = false
    for (const outcome of matched) {
      if (outcome.kind === 'ambiguous') {
        const existing = this.state.sessions[outcome.key]
        if (!existing || existing.stopReason !== 'session_ambiguous') {
          this.state.sessions[outcome.key] = {
            sessionId: outcome.key,
            surface: outcome.surface,
            ...(outcome.orcaSessionId ? { orcaSessionId: outcome.orcaSessionId } : {}),
            ...(outcome.terminalId ? { terminalId: outcome.terminalId } : {}),
            ...(outcome.workspaceId ? { workspaceId: outcome.workspaceId } : {}),
            ...(outcome.title ? { title: outcome.title } : {}),
            status: 'stopped',
            currentModel: 'unknown',
            initialModel: 'unknown',
            attempts: 0,
            attemptsOnCurrent: 0,
            maxAttempts: cfg.maxRetries,
            stopReason: 'session_ambiguous',
            updatedAt: this.deps.now()
          }
          changed = true
        }
        continue
      }

      const didChange = await this.processMatched(outcome.match, active, cfg, getModels)
      if (didChange) changed = true
    }

    if (changed) {
      this.persist()
      this.deps.onChange()
    }
  }

  private async processMatched(
    match: MatchedSurface,
    active: ReadonlySet<string>,
    cfg: OpenCodeRecoveryConfig,
    getModels: (dir?: string) => Promise<OpenCodeModelInfo[]>
  ): Promise<boolean> {
    const { session, surface, orcaSessionId, terminalId, workspaceId, orcaState } = match
    const now = this.deps.now()
    const existing = this.state.sessions[session.id]

    // Still running: never touch (Q15).
    if (active.has(session.id) || orcaState === 'working') {
      return false
    }

    // Q22: reset retry budget once an assistant response succeeds.
    if (session.outcome === 'succeeded') {
      if (!existing || existing.status === 'succeeded') return false
      const hadRecovery = existing.attempts > 0 || existing.status === 'waiting' || existing.status === 'retrying'
      const currentModel = session.model ? canonicalModelKey(session.model.providerID, session.model.id) : existing.currentModel
      if (hadRecovery) {
        this.deps.recordHistory({
          at: now,
          sessionId: session.id,
          ...(terminalId ? { terminalId } : {}),
          surface,
          fromModel: existing.initialModel,
          toModel: currentModel,
          attempt: existing.attempts,
          maxAttempts: existing.maxAttempts,
          ...(existing.errorCategory ? { errorCategory: existing.errorCategory } : {}),
          outcome: 'succeeded'
        })
      }
      this.state.sessions[session.id] = {
        ...existing,
        status: 'succeeded',
        currentModel,
        attempts: 0,
        attemptsOnCurrent: 0,
        nextRetryAt: undefined,
        retryAfterAt: undefined,
        stopReason: undefined,
        updatedAt: now
      }
      return true
    }

    if (session.outcome !== 'failed') return false

    // Paused globally: do not launch automatic recovery sends (manual Try again still works).
    if (this.deps.isPaused?.()) return false

    // Q1: local models only.
    if (!session.model || !isLocalProvider(session.model.providerID, cfg.customLocalProviders)) {
      return false
    }
    const currentModel = canonicalModelKey(session.model.providerID, session.model.id)

    const detectedModels = await getModels(session.directory)
    const resolved = resolveEligibleModels(detectedModels, cfg, [workspaceId, session.directory])
    if (resolved.eligible.length === 0) return false
    // Ensure the failing session's own model is eligible (unless we already started a recovery chain for it).
    if (!existing && !resolved.eligible.includes(currentModel)) return false

    // If a recovery is already scheduled and waiting for backoff, check if it's due!
    if (existing && existing.status === 'waiting' && existing.nextRetryAt !== undefined) {
      if (now < existing.nextRetryAt) return false
      return this.executeRecoveryAttempt(existing, match, resolved, cfg)
    }

    // Read latest idle message to inspect structured error & deduplicate by idle message id.
    const idleMsg = await this.deps.opencode.latestIdleMessage(session.id).catch(() => null)
    if (!idleMsg || idleMsg.outcome !== 'failed') return false

    // Already handled this exact failure (and stopped or waiting)? Don't re-trigger.
    if (existing && existing.lastHandledIdleId === idleMsg.id && existing.status === 'stopped') {
      // Except if previously paused solely due to unsent draft — recheck if draft cleared!
      if (existing.stopReason !== 'unsent_draft' && existing.stopReason !== 'unchecked_draft') {
        return false
      }
    }

    const classified = classifyOpenCodeError(idleMsg.error)
    if (!classified.transient) {
      // Q4, Q33: non-transient errors are never retried automatically.
      if (existing && (existing.status === 'waiting' || existing.status === 'retrying')) {
        this.stopTracker(existing, 'non_transient_error', now, undefined)
        return true
      }
      return false
    }

    // Check safety guard: terminal must have empty input box (Q15, Q30).
    const draftGuard = await this.checkDraftGuard(match)
    if (!draftGuard.ok) {
      const tracker: OpenCodeSessionTracker = existing
        ? {
            ...existing,
            surface,
            ...(orcaSessionId ? { orcaSessionId } : {}),
            ...(terminalId ? { terminalId } : {}),
            ...(workspaceId ? { workspaceId } : {}),
            ...(session.directory ? { directory: session.directory } : {}),
            ...(session.title ? { title: session.title } : {}),
            currentModel,
            errorCategory: classified.category,
            lastHandledIdleId: idleMsg.id
          }
        : {
            sessionId: session.id,
            surface,
            ...(orcaSessionId ? { orcaSessionId } : {}),
            ...(terminalId ? { terminalId } : {}),
            ...(workspaceId ? { workspaceId } : {}),
            ...(session.directory ? { directory: session.directory } : {}),
            ...(session.title ? { title: session.title } : {}),
            status: 'stopped',
            currentModel,
            initialModel: currentModel,
            attempts: 0,
            attemptsOnCurrent: 0,
            maxAttempts: cfg.maxRetries,
            errorCategory: classified.category,
            lastHandledIdleId: idleMsg.id,
            updatedAt: now
          }
      if (existing?.stopReason === draftGuard.reason && existing.lastHandledIdleId === idleMsg.id) return false
      this.stopTracker(tracker, draftGuard.reason, now, undefined)
      return true
    }

    const prevAttempts = existing && existing.status !== 'succeeded' ? existing.attempts : 0
    const prevAttemptsOnCurrent =
      existing && existing.status !== 'succeeded' && existing.currentModel === currentModel ? existing.attemptsOnCurrent : 0

    // Compute delay (Fibonacci capped at 2 min; honor Retry-After up to 2 min, else stop; Q26, Q29, Q37).
    const delay = computeRecoveryDelay(prevAttempts, classified.retryAfterMs)
    const baseTracker: OpenCodeSessionTracker = {
      sessionId: session.id,
      surface,
      ...(orcaSessionId ? { orcaSessionId } : {}),
      ...(terminalId ? { terminalId } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(session.directory ? { directory: session.directory } : {}),
      ...(session.title ? { title: session.title } : {}),
      status: 'waiting',
      currentModel,
      initialModel: existing && existing.status !== 'succeeded' ? existing.initialModel : currentModel,
      attempts: prevAttempts,
      attemptsOnCurrent: prevAttemptsOnCurrent,
      maxAttempts: cfg.maxRetries,
      errorCategory: classified.category,
      lastHandledIdleId: idleMsg.id,
      updatedAt: now
    }

    if (!delay.ok) {
      const retryAfterAt = now + delay.retryAfterMs
      this.stopTracker(baseTracker, 'retry_after_exceeded', now, retryAfterAt)
      await this.deps.notify(
        this.serviceName,
        `${currentModel} recovery stopped — provider requested waiting longer than 2 min (retry after ${new Date(retryAfterAt).toLocaleTimeString()}).`
      )
      return true
    }

    // Verify a valid next target exists before scheduling wait.
    const next = pickNextRecoveryTarget({
      currentModel,
      eligible: resolved.eligible,
      available: resolved.available,
      totalAttempts: prevAttempts,
      attemptsOnCurrent: prevAttemptsOnCurrent,
      maxRetries: cfg.maxRetries
    })
    if (!next.ok) {
      this.stopTracker(baseTracker, next.stopReason, now, undefined)
      await this.deps.notify(
        this.serviceName,
        next.stopReason === 'retry_limit'
          ? `${currentModel} recovery stopped — reached ${cfg.maxRetries} automatic recovery attempts (${OPENCODE_ERROR_WORDS[classified.category]}).`
          : `${currentModel} recovery stopped — model is not currently eligible or available.`
      )
      return true
    }

    baseTracker.nextRetryAt = now + delay.delayMs
    baseTracker.stopReason = undefined
    baseTracker.retryAfterAt = undefined
    this.state.sessions[session.id] = baseTracker
    if (delay.delayMs <= 0) {
      return this.executeRecoveryAttempt(baseTracker, match, resolved, cfg)
    }
    return true
  }

  private async checkDraftGuard(match: MatchedSurface): Promise<{ ok: true } | { ok: false; reason: 'unsent_draft' | 'unchecked_draft' }> {
    if (match.surface !== 'terminal' || !match.terminalId) return { ok: true }
    const draft = await this.deps.orca.readTerminalDraft(match.terminalId).catch(() => undefined)
    if (draft === undefined) return { ok: false, reason: 'unchecked_draft' }
    if (draft.trim() !== '') return { ok: false, reason: 'unsent_draft' }
    return { ok: true }
  }

  private async executeRecoveryAttempt(
    tracker: OpenCodeSessionTracker,
    match: MatchedSurface,
    resolved: ReturnType<typeof resolveEligibleModels>,
    cfg: OpenCodeRecoveryConfig,
    fromFirst = false
  ): Promise<boolean> {
    const now = this.deps.now()
    const draftGuard = await this.checkDraftGuard(match)
    if (!draftGuard.ok) {
      this.stopTracker(tracker, draftGuard.reason, now, undefined)
      return true
    }

    const target = pickNextRecoveryTarget({
      currentModel: tracker.currentModel,
      eligible: resolved.eligible,
      available: resolved.available,
      totalAttempts: tracker.attempts,
      attemptsOnCurrent: tracker.attemptsOnCurrent,
      maxRetries: cfg.maxRetries,
      fromFirst
    })
    if (!target.ok) {
      this.stopTracker(tracker, target.stopReason, now, undefined)
      await this.deps.notify(
        this.serviceName,
        target.stopReason === 'retry_limit'
          ? `${tracker.currentModel} recovery stopped — reached ${cfg.maxRetries} automatic recovery attempts.`
          : `${tracker.currentModel} recovery stopped — model is not currently eligible or available.`
      )
      return true
    }

    const fromModel = tracker.currentModel
    const prompt = cfg.continuePrompt.trim() || DEFAULT_OPENCODE_CONTINUE_PROMPT

    tracker.status = 'retrying'
    tracker.nextRetryAt = undefined
    tracker.updatedAt = now
    this.state.sessions[tracker.sessionId] = tracker
    this.deps.onChange()

    try {
      if (target.switched) {
        const ref = parseModelKey(target.model)
        if (!ref) throw new Error(`Invalid model key: ${target.model}`)
        await this.deps.opencode.switchModel(tracker.sessionId, ref)
      }
      // Prefer native session interface when provided; otherwise deliver via Orca chat or terminal surface.
      if (this.deps.opencode.sendPrompt) {
        try {
          await this.deps.opencode.sendPrompt(tracker.sessionId, prompt)
        } catch (promptErr) {
          if (!target.switched && match.surface === 'chat' && match.orcaSessionId && this.deps.orca.sendChat) {
            await this.deps.orca.sendChat(match.orcaSessionId, prompt)
          } else if (!target.switched && match.surface === 'terminal' && match.terminalId && this.deps.orca.sendTerminal) {
            await this.deps.orca.sendTerminal(match.terminalId, prompt)
          } else {
            throw promptErr
          }
        }
      } else if (match.surface === 'chat' && match.orcaSessionId && this.deps.orca.sendChat) {
        await this.deps.orca.sendChat(match.orcaSessionId, prompt)
      } else if (match.surface === 'terminal' && match.terminalId && this.deps.orca.sendTerminal) {
        await this.deps.orca.sendTerminal(match.terminalId, prompt)
      } else {
        throw new Error(`No delivery surface available for ${this.serviceName} ${match.surface} session`)
      }
    } catch (err) {
      this.deps.log(`${this.serviceName.toLowerCase()} recovery send failed for ${tracker.sessionId}: ${String((err as Error)?.message ?? err)}`)
      this.stopTracker(tracker, 'send_failed', this.deps.now(), undefined)
      return true
    }

    const doneAt = this.deps.now()
    const nextAttempt = tracker.attempts + 1
    this.state.sessions[tracker.sessionId] = {
      ...tracker,
      status: 'retrying',
      currentModel: target.model,
      attempts: nextAttempt,
      attemptsOnCurrent: target.switched ? 1 : tracker.attemptsOnCurrent + 1,
      nextRetryAt: undefined,
      stopReason: undefined,
      retryAfterAt: undefined,
      updatedAt: doneAt
    }

    this.deps.recordHistory({
      at: doneAt,
      sessionId: tracker.sessionId,
      ...(match.terminalId ? { terminalId: match.terminalId } : {}),
      surface: match.surface,
      fromModel,
      toModel: target.model,
      attempt: nextAttempt,
      maxAttempts: cfg.maxRetries,
      ...(tracker.errorCategory ? { errorCategory: tracker.errorCategory } : {}),
      outcome: target.switched ? 'model_switched' : 'retried'
    })
    return true
  }

  private stopTracker(
    tracker: OpenCodeSessionTracker,
    stopReason: OpenCodeStopReason,
    at: number,
    retryAfterAt: number | undefined
  ): void {
    this.state.sessions[tracker.sessionId] = {
      ...tracker,
      status: 'stopped',
      stopReason,
      nextRetryAt: undefined,
      retryAfterAt,
      updatedAt: at
    }
    this.deps.recordHistory({
      at,
      sessionId: tracker.sessionId,
      ...(tracker.terminalId ? { terminalId: tracker.terminalId } : {}),
      surface: tracker.surface,
      fromModel: tracker.currentModel,
      toModel: tracker.currentModel,
      attempt: tracker.attempts,
      maxAttempts: tracker.maxAttempts,
      ...(tracker.errorCategory ? { errorCategory: tracker.errorCategory } : {}),
      outcome: 'stopped',
      stopReason,
      ...(retryAfterAt !== undefined ? { retryAfterAt } : {})
    })
  }

  /** Manual "Try again": starts a fresh retry budget on the current local model (never switches models). */
  async retryNow(sessionId: string): Promise<{ ok: boolean; message: string }> {
    this.ensureLoaded()
    const tracker = this.state.sessions[sessionId]
    if (!tracker) return { ok: false, message: `${this.serviceName} recovery session not found.` }
    if (sessionId.startsWith('chat:') || sessionId.startsWith('terminal:')) {
      return { ok: false, message: `Could not safely match this session to ${this.serviceName}.` }
    }

    const cfg = this.deps.config()
    if (cfg.maxRetries <= 0) {
      return { ok: false, message: `${this.serviceName} recovery retry limit is 0.` }
    }

    let active: Set<string>
    let models: OpenCodeModelInfo[]
    try {
      ;[active, models] = await Promise.all([
        this.deps.opencode.activeSessions(),
        this.deps.opencode.listModels(tracker.directory)
      ])
    } catch {
      return { ok: false, message: `${this.serviceName} session interface is unavailable.` }
    }
    if (active.has(sessionId)) {
      return { ok: false, message: 'Session is already running.' }
    }

    const resolved = resolveEligibleModels(models, cfg, [tracker.workspaceId, tracker.directory])
    if (resolved.eligible.length === 0) {
      return { ok: false, message: 'No eligible local models are configured for this workspace.' }
    }

    // Reset budget fresh (Q39).
    const fresh: OpenCodeSessionTracker = {
      ...tracker,
      attempts: 0,
      attemptsOnCurrent: 0,
      maxAttempts: cfg.maxRetries,
      stopReason: undefined,
      retryAfterAt: undefined,
      nextRetryAt: undefined,
      updatedAt: this.deps.now()
    }
    const syntheticMatch: MatchedSurface = {
      surface: tracker.surface,
      session: {
        id: sessionId,
        time: { created: tracker.updatedAt, updated: tracker.updatedAt },
        directory: tracker.directory,
        title: tracker.title
      },
      orcaSessionId: tracker.orcaSessionId,
      terminalId: tracker.terminalId,
      workspaceId: tracker.workspaceId,
      orcaState: 'done'
    }

    await this.executeRecoveryAttempt(fresh, syntheticMatch, resolved, cfg, true)
    this.persist()
    this.deps.onChange()

    const updated = this.state.sessions[sessionId]
    if (updated?.status === 'stopped') {
      const reasonText = updated.stopReason ? OPENCODE_STOP_WORDS[updated.stopReason] : 'stopped'
      return { ok: false, message: `${this.serviceName}: ${reasonText}.` }
    }
    return {
      ok: true,
      message: `${this.serviceName}: retrying on ${updated?.currentModel ?? tracker.currentModel} (1/${cfg.maxRetries}).`
    }
  }
}
