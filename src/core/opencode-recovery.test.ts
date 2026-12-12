import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyOpenCodeError,
  computeRecoveryDelay,
  DEFAULT_OPENCODE_RECOVERY_CONFIG,
  isLocalProvider,
  matchOrcaToOpenCodeSessions,
  MAX_RECOVERY_BACKOFF_MS,
  OpenCodeRecoveryManager,
  pickNextRecoveryTarget,
  resolveEligibleModels,
  type OpenCodeClientLike,
  type OpenCodeHistoryEvent,
  type OpenCodeIdleMessage,
  type OpenCodeModelInfo,
  type OpenCodeOrcaBridge,
  type OpenCodeRecoveryConfig,
  type OpenCodeRecoveryState,
  type OpenCodeSessionInfo,
  type OrcaOpenCodeChat,
  type OrcaOpenCodeTerminal
} from './opencode-recovery.ts'

const MODELS: OpenCodeModelInfo[] = [
  { id: 'google/gemma-4-31b', providerID: 'lmstudio', name: 'Gemma 4 31B', enabled: true, status: 'active' },
  { id: 'qwen3:32b', providerID: 'ollama', name: 'Qwen 3 32B', enabled: true, status: 'active' },
  { id: 'llama-3.3-70b', providerID: 'vllm', name: 'Llama 3.3 70B', enabled: true, status: 'active' },
  { id: 'my-local-model', providerID: 'mlx-server', name: 'MLX Local', enabled: true, status: 'active' },
  { id: 'big-pickle', providerID: 'opencode', name: 'Hosted Big Pickle', enabled: true, status: 'active' }
]

test('isLocalProvider recognizes Ollama, LM Studio, vLLM automatically and custom providers only by opt-in', () => {
  assert.equal(isLocalProvider('ollama', []), true)
  assert.equal(isLocalProvider('LMStudio', []), true)
  assert.equal(isLocalProvider('vllm', []), true)
  assert.equal(isLocalProvider('opencode', []), false)
  assert.equal(isLocalProvider('mlx-server', []), false)
  assert.equal(isLocalProvider('mlx-server', ['mlx-server']), true)
})

test('resolveEligibleModels supports explicit selection, all-detected mode, exclusions, and workspace override replacement', () => {
  const empty = resolveEligibleModels(MODELS, DEFAULT_OPENCODE_RECOVERY_CONFIG)
  assert.deepEqual(empty.eligible, [])
  assert.equal(empty.detectedLocal.length, 3)

  const explicit = resolveEligibleModels(MODELS, {
    ...DEFAULT_OPENCODE_RECOVERY_CONFIG,
    selectedModels: ['ollama/qwen3:32b', 'lmstudio/google/gemma-4-31b', 'opencode/big-pickle']
  })
  assert.deepEqual(explicit.eligible, ['ollama/qwen3:32b', 'lmstudio/google/gemma-4-31b'])

  const allDetected = resolveEligibleModels(MODELS, {
    ...DEFAULT_OPENCODE_RECOVERY_CONFIG,
    allDetected: true,
    selectedModels: ['vllm/llama-3.3-70b'],
    excludedModels: ['ollama/qwen3:32b'],
    customLocalProviders: ['mlx-server']
  })
  assert.deepEqual(allDetected.eligible, [
    'vllm/llama-3.3-70b',
    'lmstudio/google/gemma-4-31b',
    'mlx-server/my-local-model'
  ])

  // Workspace override replaces global list completely.
  const overridden = resolveEligibleModels(
    MODELS,
    {
      ...DEFAULT_OPENCODE_RECOVERY_CONFIG,
      allDetected: true,
      workspaceOverrides: {
        'ws-1': { allDetected: false, selectedModels: ['ollama/qwen3:32b'] }
      }
    },
    ['ws-1', '/repo/a']
  )
  assert.equal(overridden.usingOverride, true)
  assert.deepEqual(overridden.eligible, ['ollama/qwen3:32b'])
})

test('classifyOpenCodeError accepts transient failures and rejects auth, config, context, malformed, and refusal errors', () => {
  assert.deepEqual(classifyOpenCodeError({ type: 'provider.network', message: 'ECONNREFUSED 127.0.0.1:1234' }), {
    transient: true,
    category: 'network'
  })
  assert.deepEqual(classifyOpenCodeError({ type: 'provider.timeout', message: 'Request timed out', status: 504 }), {
    transient: true,
    category: 'timeout'
  })
  assert.deepEqual(classifyOpenCodeError({ type: 'rate_limit', message: '429 Too Many Requests', status: 429, retryAfterMs: 15_000 }), {
    transient: true,
    category: 'rate_limit',
    retryAfterMs: 15_000
  })
  assert.deepEqual(classifyOpenCodeError({ type: 'overloaded', message: 'Server overloaded, retry after 30s', status: 529 }), {
    transient: true,
    category: 'overload',
    retryAfterMs: 30_000
  })
  assert.deepEqual(classifyOpenCodeError({ type: 'provider.error', message: 'Internal server error', status: 500 }), {
    transient: true,
    category: 'server_error'
  })

  // Excluded non-transient categories:
  assert.deepEqual(classifyOpenCodeError({ type: 'auth', message: 'Invalid API key', status: 401 }), {
    transient: false,
    category: 'auth'
  })
  assert.deepEqual(classifyOpenCodeError({ type: 'provider.no-route', message: 'Model unavailable: lmstudio/foo' }), {
    transient: false,
    category: 'config'
  })
  assert.deepEqual(classifyOpenCodeError({ type: 'context_length_exceeded', message: 'Prompt is too long for context window', status: 413 }), {
    transient: false,
    category: 'context_limit'
  })
  assert.deepEqual(classifyOpenCodeError({ type: 'malformed', message: 'Empty response from model', status: 422 }), {
    transient: false,
    category: 'malformed'
  })
  assert.deepEqual(classifyOpenCodeError({ type: 'safety', message: 'Content filter refusal' }), {
    transient: false,
    category: 'refusal'
  })
})

test('pickNextRecoveryTarget retries current once, advances in order, skips unavailable, wraps around, and respects 6-attempt budget', () => {
  const eligible = ['lmstudio/a', 'ollama/b', 'vllm/c']
  const available = new Set(['lmstudio/a', 'vllm/c']) // ollama/b is unavailable

  // Failure 1 on A: retry A once.
  assert.deepEqual(
    pickNextRecoveryTarget({ currentModel: 'lmstudio/a', eligible, available, totalAttempts: 0, attemptsOnCurrent: 0, maxRetries: 6 }),
    { ok: true, model: 'lmstudio/a', switched: false }
  )
  // Failure 2 on A: skip unavailable B, switch to C.
  assert.deepEqual(
    pickNextRecoveryTarget({ currentModel: 'lmstudio/a', eligible, available, totalAttempts: 1, attemptsOnCurrent: 1, maxRetries: 6 }),
    { ok: true, model: 'vllm/c', switched: true }
  )
  // Failure 3 on C: wrap around to A.
  assert.deepEqual(
    pickNextRecoveryTarget({ currentModel: 'vllm/c', eligible, available, totalAttempts: 2, attemptsOnCurrent: 1, maxRetries: 6 }),
    { ok: true, model: 'lmstudio/a', switched: true }
  )
  // Budget exhausted at 6 attempts.
  assert.deepEqual(
    pickNextRecoveryTarget({ currentModel: 'lmstudio/a', eligible, available, totalAttempts: 6, attemptsOnCurrent: 1, maxRetries: 6 }),
    { ok: false, stopReason: 'retry_limit' }
  )
  // Single eligible model still wraps up to 6 retries.
  assert.deepEqual(
    pickNextRecoveryTarget({ currentModel: 'lmstudio/a', eligible: ['lmstudio/a'], available: new Set(['lmstudio/a']), totalAttempts: 3, attemptsOnCurrent: 3, maxRetries: 6 }),
    { ok: true, model: 'lmstudio/a', switched: false }
  )
  // Manual Try again starts from first available eligible model.
  assert.deepEqual(
    pickNextRecoveryTarget({ currentModel: 'vllm/c', eligible, available, totalAttempts: 0, attemptsOnCurrent: 0, maxRetries: 6, fromFirst: true }),
    { ok: true, model: 'lmstudio/a', switched: true }
  )
})

test('computeRecoveryDelay uses Fibonacci backoff capped at 2 min and stops when Retry-After exceeds 2 min', () => {
  assert.deepEqual(computeRecoveryDelay(0), { ok: true, delayMs: 5_000 })
  assert.deepEqual(computeRecoveryDelay(1), { ok: true, delayMs: 5_000 })
  assert.deepEqual(computeRecoveryDelay(2), { ok: true, delayMs: 10_000 })
  assert.deepEqual(computeRecoveryDelay(10), { ok: true, delayMs: MAX_RECOVERY_BACKOFF_MS })
  // Retry-After <= 2 min is honored when longer than Fibonacci delay.
  assert.deepEqual(computeRecoveryDelay(0, 45_000), { ok: true, delayMs: 45_000 })
  // Retry-After > 2 min stops automatic recovery.
  assert.deepEqual(computeRecoveryDelay(0, 180_000), {
    ok: false,
    stopReason: 'retry_after_exceeded',
    retryAfterMs: 180_000
  })
})

test('matchOrcaToOpenCodeSessions ignores subagents, ignores remote hosts, and flags ambiguous matches', () => {
  const sessions: OpenCodeSessionInfo[] = [
    { id: 'ses_main', title: 'Task A', directory: '/repo/one', outcome: 'failed', time: { created: 1, updated: 2 } },
    { id: 'ses_child', parentID: 'ses_main', title: 'Explore', directory: '/repo/one', outcome: 'failed', time: { created: 1, updated: 3 } },
    { id: 'ses_dup1', title: 'Other 1', directory: '/repo/dup', outcome: 'failed', time: { created: 1, updated: 2 } },
    { id: 'ses_dup2', title: 'Other 2', directory: '/repo/dup', outcome: 'failed', time: { created: 1, updated: 3 } }
  ]
  const terminals: OrcaOpenCodeTerminal[] = [
    { terminalId: 't-local', agent: 'opencode2', state: 'done', directory: '/repo/one', hostId: 'local' },
    { terminalId: 't-remote', agent: 'opencode2', state: 'done', directory: '/repo/one', hostId: 'runtime:remote-1' },
    { terminalId: 't-ambig', agent: 'opencode', state: 'done', directory: '/repo/dup', hostId: 'local' }
  ]
  const res = matchOrcaToOpenCodeSessions(terminals, [], sessions)
  assert.equal(res.length, 2)
  assert.equal(res[0]!.kind, 'matched')
  if (res[0]!.kind === 'matched') assert.equal(res[0]!.match.session.id, 'ses_main')
  assert.equal(res[1]!.kind, 'ambiguous')
})

function makeHarness(opts: {
  config?: Partial<OpenCodeRecoveryConfig>
  models?: OpenCodeModelInfo[]
  sessions?: OpenCodeSessionInfo[]
  active?: string[]
  idleMessages?: Record<string, OpenCodeIdleMessage>
  terminals?: OrcaOpenCodeTerminal[]
  chats?: OrcaOpenCodeChat[]
  drafts?: Record<string, string | undefined>
  failSendPrompt?: boolean
} = {}) {
  let clock = 1_000_000
  let state: OpenCodeRecoveryState | null = null
  const switched: { sessionId: string; providerID: string; id: string }[] = []
  const prompted: { sessionId: string; text: string }[] = []
  const chatSent: { orcaSessionId: string; text: string }[] = []
  const history: OpenCodeHistoryEvent[] = []
  const notices: { title: string; body: string }[] = []
  let config: OpenCodeRecoveryConfig = {
    ...DEFAULT_OPENCODE_RECOVERY_CONFIG,
    selectedModels: ['lmstudio/google/gemma-4-31b', 'ollama/qwen3:32b'],
    ...opts.config
  }
  const sessions = opts.sessions ?? []
  const active = new Set(opts.active ?? [])
  const idleMessages = opts.idleMessages ?? {}
  const drafts = opts.drafts ?? {}
  let failSendPrompt = opts.failSendPrompt ?? false

  const opencode: OpenCodeClientLike = {
    async listProviders() {
      return [
        { id: 'lmstudio', name: 'LM Studio', activation: 'enabled' },
        { id: 'ollama', name: 'Ollama', activation: 'enabled' },
        { id: 'opencode', name: 'OpenCode API', activation: 'enabled' }
      ]
    },
    async listModels() {
      return opts.models ?? MODELS
    },
    async listSessions() {
      return sessions
    },
    async activeSessions() {
      return active
    },
    async latestIdleMessage(sessionId) {
      return idleMessages[sessionId] ?? null
    },
    async switchModel(sessionId, model) {
      switched.push({ sessionId, providerID: model.providerID, id: model.id })
      const s = sessions.find((x) => x.id === sessionId)
      if (s) s.model = { providerID: model.providerID, id: model.id }
    },
    async sendPrompt(sessionId, text) {
      if (failSendPrompt) throw new Error('prompt endpoint unavailable')
      prompted.push({ sessionId, text })
    }
  }

  const orca: OpenCodeOrcaBridge = {
    async listTerminals() {
      return opts.terminals ?? []
    },
    async listChats() {
      return opts.chats ?? []
    },
    async readTerminalDraft(terminalId) {
      return terminalId in drafts ? drafts[terminalId] : ''
    },
    async sendChat(orcaSessionId, text) {
      chatSent.push({ orcaSessionId, text })
    }
  }

  const mgr = new OpenCodeRecoveryManager({
    opencode,
    orca,
    config: () => config,
    loadState: () => state,
    saveState: (s) => {
      state = JSON.parse(JSON.stringify(s))
    },
    recordHistory: (e) => history.push(e),
    notify: async (title, body) => {
      notices.push({ title, body })
    },
    log: () => undefined,
    now: () => clock,
    onChange: () => undefined
  })

  return {
    mgr,
    advance(ms: number) {
      clock += ms
    },
    setConfig(next: Partial<OpenCodeRecoveryConfig>) {
      config = { ...config, ...next }
    },
    setFailSendPrompt(v: boolean) {
      failSendPrompt = v
    },
    sessions,
    active,
    idleMessages,
    drafts,
    switched,
    prompted,
    chatSent,
    history,
    notices
  }
}

test('end-to-end terminal recovery: draft guard, retry current once, switch model, keep model and reset budget on success', async () => {
  const h = makeHarness({
    sessions: [
      {
        id: 'ses_1',
        directory: '/repo/app',
        model: { providerID: 'lmstudio', id: 'google/gemma-4-31b' },
        outcome: 'failed',
        time: { created: 900_000, updated: 999_000 }
      }
    ],
    idleMessages: {
      ses_1: {
        id: 'idle_1',
        created: 999_000,
        outcome: 'failed',
        error: { type: 'provider.network', message: 'secret user context ECONNREFUSED' }
      }
    },
    terminals: [{ terminalId: 'term-1', agent: 'opencode2', state: 'done', workspaceId: 'ws-1', directory: '/repo/app', hostId: 'local' }],
    drafts: { 'term-1': 'unsent text typing' }
  })

  // Unsent draft blocks automatic recovery and records stop reason.
  await h.mgr.tick()
  assert.equal(h.prompted.length, 0)
  assert.equal(h.mgr.items()[0]?.stopReason, 'unsent_draft')

  // Draft cleared -> schedules backoff (5s) for attempt 1 on same model.
  h.drafts['term-1'] = ''
  await h.mgr.tick()
  assert.equal(h.prompted.length, 0)
  assert.equal(h.mgr.items()[0]?.status, 'waiting')
  assert.equal(h.mgr.nextDueIn(), 5_000)

  // Advance 5s -> executes attempt 1 on same model (no switch).
  h.advance(5_000)
  await h.mgr.tick()
  assert.equal(h.switched.length, 0)
  assert.deepEqual(h.prompted, [{ sessionId: 'ses_1', text: 'Continue where you left off.' }])
  assert.equal(h.mgr.items()[0]?.attempt, 1)

  // Second transient failure -> switches to second eligible model (ollama/qwen3:32b).
  h.idleMessages.ses_1 = {
    id: 'idle_2',
    created: 1_010_000,
    outcome: 'failed',
    error: { type: 'overload', message: '503 Service Unavailable', status: 503 }
  }
  await h.mgr.tick()
  assert.equal(h.mgr.items()[0]?.status, 'waiting')
  h.advance(5_000)
  await h.mgr.tick()
  assert.deepEqual(h.switched, [{ sessionId: 'ses_1', providerID: 'ollama', id: 'qwen3:32b' }])
  assert.equal(h.prompted.length, 2)
  assert.equal(h.mgr.items()[0]?.currentModel, 'ollama/qwen3:32b')
  assert.equal(h.mgr.items()[0]?.attempt, 2)

  // Assistant turn succeeds -> stays on ollama/qwen3:32b and resets retry budget.
  h.sessions[0]!.outcome = 'succeeded'
  await h.mgr.tick()
  assert.equal(h.mgr.items()[0]?.status, 'succeeded')
  assert.equal(h.mgr.items()[0]?.attempt, 0)
  assert.equal(h.mgr.items()[0]?.currentModel, 'ollama/qwen3:32b')

  // Verify Q31: no raw error text or conversation content leaked into history.
  const serialized = JSON.stringify(h.history)
  assert.ok(!serialized.includes('secret user context'))
  assert.ok(h.history.some((e) => e.outcome === 'retried' && e.errorCategory === 'network'))
  assert.ok(h.history.some((e) => e.outcome === 'model_switched' && e.toModel === 'ollama/qwen3:32b'))
  assert.ok(h.history.some((e) => e.outcome === 'succeeded' && e.toModel === 'ollama/qwen3:32b'))
})

test('Orca chat recovery supports in-place orca agent send fallback on same-model retry and Retry-After > 2 min stop + manual Try again', async () => {
  const h = makeHarness({
    sessions: [
      {
        id: 'ses_chat',
        title: 'My local chat',
        directory: '/repo/chat',
        model: { providerID: 'ollama', id: 'qwen3:32b' },
        outcome: 'failed',
        time: { created: 900_000, updated: 999_000 }
      }
    ],
    idleMessages: {
      ses_chat: {
        id: 'idle_ra',
        created: 999_000,
        outcome: 'failed',
        error: { type: 'rate_limit', message: '429 Too Many Requests', status: 429, retryAfterMs: 300_000 }
      }
    },
    chats: [{ orcaSessionId: 'orca-chat-1', agent: 'opencode2', state: 'done', workspaceId: 'ws-chat', directory: '/repo/chat', title: 'My local chat', hostId: 'local' }],
    failSendPrompt: true
  })

  // Retry-After = 5 min (> 2 min cap) stops automatic recovery and notifies.
  await h.mgr.tick()
  const item = h.mgr.items()[0]
  assert.equal(item?.status, 'stopped')
  assert.equal(item?.stopReason, 'retry_after_exceeded')
  assert.equal(item?.canRetry, true)
  assert.equal(h.notices.length, 1)

  // Manual Try again starts from first eligible model (lmstudio/google/gemma-4-31b); switches model + prompts.
  h.setFailSendPrompt(false)
  const res = await h.mgr.retryNow('ses_chat')
  assert.equal(res.ok, true)
  assert.deepEqual(h.switched, [{ sessionId: 'ses_chat', providerID: 'lmstudio', id: 'google/gemma-4-31b' }])
  assert.equal(h.prompted.length, 1)

  // Now simulate same-model retry on chat where OpenCode prompt fails -> falls back to orca.sendChat.
  h.setFailSendPrompt(true)
  h.setConfig({ selectedModels: ['lmstudio/google/gemma-4-31b'] })
  const res2 = await h.mgr.retryNow('ses_chat')
  assert.equal(res2.ok, true)
  assert.deepEqual(h.chatSent, [{ orcaSessionId: 'orca-chat-1', text: 'Continue where you left off.' }])
})
