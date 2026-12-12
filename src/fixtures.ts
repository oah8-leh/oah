// Terminal tails and `orca account list --json` results used by the tests.
// REAL = captured from the real CLIs (2026-11-18); the rest follow each CLI's known banner wording.
import { readFileSync } from 'node:fs'

/** REAL: Codex on Ollama Cloud out of credits (orchestration review worker). */
export const CODEX_OLLAMA_CREDITS = [
  '  Deliverable: report via worker_done a review with (1) factual errors vs the Orca API',
  '■ stream disconnected before completion: Add usage credits or subscribe and save up to 66%: https://ollama.com/plans (ref: 00000000-0000-4000-8000-000000000000)',
  '',
  '› Ask Codex to do anything',
  '  gemma4:31b:cloud default · ~/projects/demo · Ask coordinator for guidance',
  '  ← for agents · ? for shortcuts'
]

/** REAL: Antigravity individual quota (orchestration review worker). */
export const AGY_QUOTA = [
  '● Explored 1 file (plan.md)',
  '● Ran 2 commands (+1 · orca account --help && orca account list --json && agy --help) (ctrl+o to expand)',
  '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 135h42m31s.',
  'Error ID: 00000000-0000-4000-8000-000000000001-5',
  '───────────────────────────────────────────────────────────────',
  '>',
  '───────────────────────────────────────────────────────────────',
  '? for shortcuts                                       auto · Gemini 4 Argon · medium'
]

/** REAL: the Claude Code screen while it is waiting to continue automatically. */
export const CLAUDE_AUTO_CONTINUE_LIMIT = [
  "  ⎿  You've hit your 5-hour limit · resets 3:20pm (Asia/Taipei)",
  '⏺ Usage limit reached · set to continue automatically at 3:20pm',
  '───────────────────────────────────────────────',
  '❯',
  '───────────────────────────────────────────────',
  '  ⚠ Usage limit reached · limit resets 3:20pm',
  '    Continuing automatically at 3:20pm · Esc to cancel',
  '  ▶ work      5h ████████ 100%  7d ████████ 100%',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
]

/** Claude's compaction failure when the five-hour window is exhausted. */
export const CLAUDE_COMPACTION_SESSION_LIMIT = [
  '❯ /compact',
  "  ⎿  Error during compaction: You've hit your 5-hour limit · resets 7pm (Asia/Taipei)",
  '───────────────────────────────────────────────',
  '❯',
  '───────────────────────────────────────────────',
  '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
]

export const CLAUDE_SESSION_LIMIT = [
  '⏺ I updated the parser and the tests pass.',
  '',
  '  ⎿  5-hour limit reached ∙ resets 3pm',
  '     /upgrade to increase your usage limit.',
  '',
  '╭──────────────────────────────────────────────╮',
  '│ >                                            │',
  '╰──────────────────────────────────────────────╯'
]

/** A limit banner that does not say when the limit lifts. */
export const CLAUDE_LIMIT_NO_RESET = ['⏺ Working on it.', '', '  ⎿  5-hour limit reached', '     /upgrade to increase your usage limit.']

export const CLAUDE_LEGACY_EPOCH = ['⏺ Working on it', 'Claude AI usage limit reached|1795000000']

export const CLAUDE_MODEL_CAP = ['⏺ Reading files', '  ⎿  Fable weekly limit reached ∙ resets Mon 9am', '     /model to switch models.']

export const CLAUDE_API_ERROR = ['⏺ Running tests', '  ⎿  API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}']

export const CLAUDE_TALKING_ABOUT_LIMITS = [
  '⏺ The adapter matches messages such as a rate limit or a quota.',
  '  It never retries on its own when the user discusses limits.',
  '  Done: 3 files changed.'
]

export const CODEX_USAGE_LIMIT = [
  '• Edited src/app.ts (+4 -1)',
  "■ You've hit your usage limit. Upgrade to Pro (https://openai.com/chatgpt/pricing) or try again in 2 days 3 hours 4 minutes."
]

/** Shape of `orca account list --json` → result (emails replaced). */
export function accountList(options: {
  claudeActive?: string | null
  claudeUsage?: { session: number; weekly: number; sessionReset?: number; weeklyReset?: number }
  codexActive?: string | null
  codexUsage?: { session: number; weekly: number }
  inactiveCodex?: Record<string, number>
  /** Claude accounts not in use that Orca has numbers for; the others report nothing. */
  inactiveClaude?: Record<string, { session: number; weekly: number; fable?: number }>
  /** When Orca took the active readings (its `updatedAt`). */
  updatedAt?: number
} = {}): Record<string, any> {
  const updatedAt = options.updatedAt ?? 1_000_000
  const claudeUsage = options.claudeUsage ?? { session: 7, weekly: 18 }
  const codexUsage = options.codexUsage ?? { session: 0, weekly: 0 }
  return {
    claude: {
      accounts: [
        { id: 'c1', email: 'one@example.test', authMethod: 'subscription-oauth', home: '/home/me/orca/claude-profiles/c1/home' },
        { id: 'c2', email: 'two@example.test', authMethod: 'subscription-oauth', home: '/home/me/orca/claude-profiles/c2/home' },
        { id: 'c3', email: 'me@example.test', authMethod: 'subscription-oauth', home: '/home/me/orca/claude-profiles/c3/home' }
      ],
      activeAccountId: options.claudeActive === undefined ? 'c1' : options.claudeActive,
      systemDefaultHome: '/home/me/.claude',
      systemDefaultEmail: 'me@example.test'
    },
    codex: {
      accounts: [
        { id: 'x1', email: 'one@example.test', workspaceLabel: 'Personal (Plus)' },
        { id: 'x2', email: 'two@example.test', workspaceLabel: 'Personal (Plus)' }
      ],
      activeAccountId: options.codexActive === undefined ? 'x1' : options.codexActive,
      systemDefault: { hasAuth: true, email: 'free@example.test', workspaceLabel: 'Personal (Free)' }
    },
    antigravity: { accounts: [], activeAccountId: null, selectedAccountId: null },
    rateLimits: {
      claude: {
        provider: 'claude',
        status: 'ok',
        session: { usedPercent: claudeUsage.session, windowMinutes: 300, resetsAt: claudeUsage.sessionReset ?? 1_000_000 + 3_600_000 },
        weekly: { usedPercent: claudeUsage.weekly, windowMinutes: 10080, resetsAt: claudeUsage.weeklyReset ?? 1_000_000 + 86_400_000 },
        fableWeekly: { usedPercent: 19, windowMinutes: 10080, resetsAt: 1_000_000 + 86_400_000 },
        updatedAt
      },
      codex: {
        provider: 'codex',
        status: 'ok',
        session: { usedPercent: codexUsage.session, windowMinutes: 300, resetsAt: 1_000_000 + 3_600_000 },
        weekly: { usedPercent: codexUsage.weekly, windowMinutes: 10080, resetsAt: 1_000_000 + 86_400_000 },
        updatedAt
      },
      inactiveClaudeAccounts: [
        ...(options.inactiveClaude?.c2
          ? []
          : [{ accountId: 'c2', rateLimits: { provider: 'claude', status: 'error', session: null, weekly: null, error: 'Claude usage updates the next time Claude runs.' } }]),
        ...Object.entries(options.inactiveClaude ?? {}).map(([accountId, used]) => ({
          accountId,
          rateLimits: {
            provider: 'claude',
            status: 'ok',
            session: { usedPercent: used.session, windowMinutes: 300, resetsAt: 1_000_000 + 3_600_000 },
            weekly: { usedPercent: used.weekly, windowMinutes: 10080, resetsAt: 1_000_000 + 86_400_000 },
            ...(used.fable === undefined ? {} : { fableWeekly: { usedPercent: used.fable, windowMinutes: 10080, resetsAt: 1_000_000 + 86_400_000 } }),
            updatedAt
          }
        }))
      ],
      inactiveCodexAccounts: Object.entries(options.inactiveCodex ?? { x2: 100 }).map(([accountId, used]) => ({
        accountId,
        rateLimits: {
          provider: 'codex',
          status: 'ok',
          session: { usedPercent: used, windowMinutes: 300, resetsAt: 1_000_000 + 7_200_000 },
          weekly: null
        }
      }))
    }
  }
}

// ---- Orca's settings, as the real app serves them ------------------------------------------------

type Declared = { key: string; type: 'string' | 'number' | 'integer' | 'boolean'; default?: unknown; enum?: unknown[] }
let declaredSettings: Declared[] | undefined
const declared = (): Declared[] =>
  (declaredSettings ??= JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url) as never, 'utf8')).contributes.settings as Declared[])

type SettingsLike = {
  get(key?: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  onDidChange(listener: (change: { key: string }) => void): { dispose(): void }
}

/**
 * The worker API with settings that behave as live Orca's do (checked on Orca 1.4.263), where the
 * test host's plain store does not:
 * - `settings.get()` returns only the settings orca-plugin.json declares, each as its declared
 *   default until it is changed; a stored key that is not declared (a 0.2 one) is left out;
 * - `settings.get(key)` returns a stored value even when the key is not declared;
 * - `settings.set` refuses a declared setting's value of the wrong type with `action_failed`.
 * `failing` makes reads (`get`) or writes (`set`) fail, as when Orca cannot be asked; its
 * `changed` is filled in with a way to tell the worker's listeners that a setting changed.
 */
export type SettingsFaults = { get?: () => boolean; set?: (key: string) => boolean; changed?: (key: string) => void }
export function likeOrca<T extends { settings: unknown }>(orca: T, failing: SettingsFaults = {}): T {
  const real = orca.settings as SettingsLike
  const refuse = (message: string) => Object.assign(new Error(message), { code: 'action_failed', retryable: false })
  const settings: SettingsLike = {
    async get(key?: string) {
      if (failing.get?.()) throw refuse('settings are not available')
      const stored = (await real.get()) as Record<string, unknown>
      if (key !== undefined) return stored[key] ?? declared().find((d) => d.key === key)?.default
      return Object.fromEntries(declared().map((d) => [d.key, stored[d.key] ?? d.default]))
    },
    async set(key, value) {
      if (failing.set?.(key)) throw refuse('settings cannot be written')
      const spec = declared().find((d) => d.key === key)
      const type = spec?.type === 'integer' ? 'number' : spec?.type
      if (spec && typeof value !== type) throw refuse(`${key} takes a ${type}`)
      await real.set(key, value)
    },
    onDidChange: (listener) => {
      const before = failing.changed
      failing.changed = (key) => {
        before?.(key)
        listener({ key })
      }
      return real.onDidChange(listener)
    }
  }
  // A copy with the settings replaced (the worker API is frozen, so it cannot be changed in place).
  return Object.create(Object.getPrototypeOf(orca), { ...Object.getOwnPropertyDescriptors(orca), settings: { value: settings, enumerable: true } }) as T
}
