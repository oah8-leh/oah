// Per-provider readers of an agent terminal's tail: rate limit, model cap, API error or auth.
// Patterns are deliberately specific (codex-auto lesson): only genuine limit banners in the
// last few lines count, never a conversation that merely mentions "rate limit".
import type { Provider, Signal, SignalKind } from './types.ts'

type Rule = { kind: SignalKind; re: RegExp; model?: (m: RegExpMatchArray) => string | undefined }

export type Adapter = {
  provider: Provider
  /** How the plugin continues a session on another seat of the same provider: resumed by its id
   *  (`by-session-id`); resumed by its id at a limit or by hand, with a summary hand-off when that
   *  fails (`try-session-id`); or a new session with a summary (`handoff-only`). */
  resume: 'by-session-id' | 'try-session-id' | 'handoff-only'
  /** Ending the agent in its pane, and the line it prints then that names the session: how the
   *  session id is had when Orca has none. `command(id)` resumes it by hand. */
  exit?: { text: string; resumeLine: RegExp; command: (id: string) => string }
  rules: Rule[]
  /** Lines that are the agent's own prose (never a CLI banner), e.g. Claude's `⏺` replies. */
  prose?: RegExp
  /** What a status/error line from the CLI itself looks like. Text that matches a rule but not
   *  this shape (indented prose, quoted output) never counts. */
  banner: RegExp
  /** Text typed to switch model in place, when the agent supports it. */
  modelSwitch?: (model: string) => string
}

/** Error/status markers the agent CLIs put in front of their own messages (Codex `■`,
 *  Antigravity `⚠`, …). Agent prose that merely mentions a limit has none of them. */
const ERROR_MARK = /^\s*(?:│\s*)?(■|⚠|✗|✘|×|❌|⎿|\[?error\]?\b|error:)/i
export const CLAUDE_LIMIT_WARNING = /^\s*⚠\s+Usage limit reached\b/i
// Claude can fail while compacting without drawing the usual usage-limit footer warning.
export const CLAUDE_COMPACTION_ERROR = /^\s*(?:⎿\s*)?Error during compaction:/i
const CLAUDE_LIMIT_RESET = /^\s*⏺\s+Usage limit reset\s*·\s*Continuing automatically\s*$/i
// Claude Code CLI 429 wrappers (Orca 1.4.323 #81080, 1.4.325 #88313): failed 429s wrap a limit
// sentence behind `API Error: Request rejected (429) · ` with 0–3 gateway labels, an optional
// allowance note or reset-after telemetry line, and an optional `(HTTP 429, …)` trailer (with an
// optional trailing period). Only recognized usage/spend limit lines inside the wrapper count;
// throttles, non-429 HTTP statuses, unknown hints, gateway-only text, prose, and >3 labels are
// rejected.
const CLAUDE_CLI_429_LINE = /^\s*(?:⎿\s*)?API Error: Request rejected \(429\) [\u00b7\u2219] */
const CLAUDE_CLI_429_PREFIX = /^API Error: Request rejected \(429\) [\u00b7\u2219] */
const CLAUDE_GATEWAY_LABELS =
  /^(?:[^\s:\n(),][^:\n(),]{0,63}: ){1,3}(?=You(?:'|\u2019)ve hit your |Claude AI usage limit reached\|)/i
const CLAUDE_NON_429_HTTP_STATUS = /\bHTTP(?:\/\d(?:\.\d)?)?\s+(?!429\b)\d{3}\b/i
const CLAUDE_GATEWAY_TRAILER = / \(HTTP (\d{3})(?:, [^()]+)?\)\.?$/
const CLAUDE_GATEWAY_TELEMETRY = /\r?\n[\w.-]+: \(reset after [^()\r\n]+\)\.?$/i
const CLAUDE_GATEWAY_TELEMETRY_LINE = /^[\w.-]+: \(reset after [^()\r\n]+\)/i
const CLAUDE_ALLOWANCE_NOTE = / \(out of its allowance: [^()\r\n]+\)\.?$/i
const CLAUDE_LEGACY_LIMIT_LINE = /^Claude AI usage limit reached\|(\d{9,11})\s*$/i
const CLAUDE_WRAPPED_HIT_LINE =
  /^You(?:'|\u2019)ve hit your (?:(?:session|5-hour|five-hour|weekly|7-day|seven-day|fable|opus|sonnet|haiku|usage|extra usage|(?:monthly )?spend) )?limit(?: ?[\u00b7\u2219] ?resets (?:(?:sun|mon|tue|wed|thu|fri|sat)[a-z]*\.?(?:,| at)? |[A-Z][a-z]{2} \d{1,2}(?:, \d{4})?(?:,| at) )?\d{1,2}(?::\d{2})? ?(?:am|pm)\b(?: \([^)]+\))?)?(?: ?[\u00b7\u2219] ?\/(?:usage-credits|upgrade)(?: [^\n\u00b7\u2219]+)?)?\.?$/i

// Claude terminal auth-vs-refusal classification (Orca 1.4.326 #81516): policy denials, generic
// HTTP 403 refusals, and upstream non-auth errors must leave a healthy account usable instead of
// cooling it as signed out; only proved login loss, revocation, or org-access loss triggers auth.
const CLAUDE_TERMINAL_POLICY_DENIAL = /\byour organization has disabled api key authentication\b/i
const CLAUDE_403_SIGN_OUT =
  /\b(?:oauth (?:access )?token has been revoked|account is no longer a member of the organization|this organization has been disabled)\b/i
const CLAUDE_HTTP_403 = /\bAPI Error:\s*403\b|\(HTTP\s+403(?:[,)]|\b)/i
const CLAUDE_UPSTREAM_NON_AUTH =
  /<!doctype\s+html\b|<html\b|\ba web page, not an API reply\b|\bservice\s+(?:is\s+)?temporarily\s+unavailable\b|\b(?:bad gateway|gateway timeout|service unavailable|upstream (?:connect error|request timeout|error))\b/i

// Claude ended-plan / no-subscription refusal (Orca 1.4.328 #94617): the login itself works, but
// Claude refuses every turn because its plan ended or a payment is past due.
export const CLAUDE_NO_SUBSCRIPTION =
  /\b(?:oauth_org_not_allowed|oauth_not_allowed_for_organization)\b|claude code can(?:'|\u2019)t use your claude subscription/i

// Codex wrapped safety refusal (Orca 1.4.328 #89040): a safety policy refusal wrapped in a stream
// disconnect message is not a transient API error and must not be auto-retried.
const CODEX_WRAPPED_SAFETY_REFUSAL =
  /\bstream disconnected before completion: [\w.:/-]{1,128} refused this request \(safety filter: (?:cyber_policy|bio_policy)(?: \u2014 |\))/i

// Claude gateway input-token context-full refusal wrapped in HTTP 500 (Orca 1.4.330 #101594):
// permanent context-window exhaustion is not a transient API error and must not be auto-retried.
// Per-time-unit token rate limits (per minute, TPM) stay outside this guard.
const CLAUDE_GATEWAY_CONTEXT_FULL = [
  /\binput token limit is \d+(?=\.?[ \t]*$|\.\s)/im,
  /\binput exceeds the context limit \(\d+ tokens\)/i
]

function isClaudeGatewayContextFull(text: string): boolean {
  const head = text.split(/\s\u00b7\s/, 1)[0] ?? text
  return CLAUDE_GATEWAY_CONTEXT_FULL.some((pattern) => pattern.test(head))
}

function isClaudeAuthRefusal(text: string): boolean {
  if (CLAUDE_NO_SUBSCRIPTION.test(text)) return false
  if (CLAUDE_TERMINAL_POLICY_DENIAL.test(text)) return true
  if (CLAUDE_UPSTREAM_NON_AUTH.test(text)) return true
  return CLAUDE_HTTP_403.test(text) && !CLAUDE_403_SIGN_OUT.test(text)
}

/** Unwraps a recognized Claude usage-limit line inside a CLI 429 wrapper (Orca 1.4.323 #81080,
 *  1.4.325 #88313). Returns `{ wrapped: false }` for ordinary lines, `{ wrapped: true, candidate }`
 *  for a valid wrapped limit, and `{ wrapped: true, candidate: null }` when the wrapper must be
 *  ignored. */
function unwrapClaudeCli429(text: string): { wrapped: false } | { wrapped: true; candidate: string | null } {
  const stripped = text.trim().replace(/^⎿\s*/, '')
  if (!CLAUDE_CLI_429_PREFIX.test(stripped)) return { wrapped: false }
  let body = stripped.replace(CLAUDE_CLI_429_PREFIX, '')
  const trailer = CLAUDE_GATEWAY_TRAILER.exec(body)
  if (trailer) {
    if (trailer[1] !== '429') return { wrapped: true, candidate: null }
    body = body.slice(0, trailer.index)
  }
  body = body.replace(CLAUDE_GATEWAY_TELEMETRY, '')
  const labels = CLAUDE_GATEWAY_LABELS.exec(body)?.[0]
  if (labels && CLAUDE_NON_429_HTTP_STATUS.test(labels)) return { wrapped: true, candidate: null }
  const candidate = (labels ? body.slice(labels.length) : body)
    .trim()
    .replace(CLAUDE_ALLOWANCE_NOTE, '')
    .trim()
  return {
    wrapped: true,
    candidate: CLAUDE_LEGACY_LIMIT_LINE.test(candidate) || CLAUDE_WRAPPED_HIT_LINE.test(candidate) ? candidate : null
  }
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

const CLAUDE: Adapter = {
  provider: 'claude',
  resume: 'by-session-id',
  // "Resume this session with:" / "claude --resume <id>".
  exit: { text: '/exit', resumeLine: new RegExp(`\\bclaude\\s+--resume\\s+(${UUID})\\b`, 'i'), command: (id) => `claude --resume ${id}` },
  modelSwitch: (model) => `/model ${model}`,
  prose: /^\s*⏺/,
  // Claude also puts its usage-limit warning below the prompt, with indentation.
  banner: /^(\s*⎿|\S)|^\s*⚠\s+Usage limit reached\b/i,
  rules: [
    {
      kind: 'auth',
      re: /(OAuth token (?:has )?(?:expired|been revoked)|OAuth access token has been revoked|OAuth token revoked|Login expired|Login reached its time limit|Invalid authentication credentials|Account is no longer a member of the organization|This organization has been disabled|oauth_org_not_allowed|oauth_not_allowed_for_organization|Claude Code can(?:'|\u2019)t use your Claude subscription|Invalid API key|Please run \/login|authentication_error|not logged in)/i
    },
    {
      kind: 'model_cap',
      // "Fable weekly limit reached", "You've reached your Opus limit", "You've hit your Opus limit".
      re: /\b(opus|sonnet|fable|haiku)\b[^\n]{0,40}\blimit (reached|hit)|(?:reached|hit) your (opus|sonnet|fable|haiku) (weekly )?limit/i,
      model: (m) => (m[1] ?? m[3])?.toLowerCase()
    },
    {
      kind: 'rate_limit',
      re: /(usage limit reached|(session|weekly|5-hour|five-hour|usage) limit (reached|hit)|(hit|reached) your (?:(?:session|weekly|5-hour|five-hour|7-day|seven-day|usage|extra usage|(?:monthly )?spend) )?limit\b|exhausted a shared session or weekly (?:usage )?limit|out of extra usage|rate_limit_error|limit will reset at)/i
    },
    {
      kind: 'api_error',
      re: /(API Error:? ?(5\d\d|529|overloaded|Connection error|Request timed out|terminated)|overloaded_error|Request timed out\.? Retrying)/i
    }
  ]
}

const CODEX: Adapter = {
  provider: 'codex',
  // Orca's Codex accounts share one sessions/ folder (live: each account's `sessions` links to
  // ~/.codex/sessions), and Orca's `agent.resume` takes Codex. Still untried on every setup: a
  // resume that does not come up falls back to a summary hand-off.
  resume: 'try-session-id',
  // "To continue this session, run codex resume <id>".
  exit: { text: '/exit', resumeLine: new RegExp(`\\bcodex\\s+resume\\s+(${UUID})\\b`, 'i'), command: (id) => `codex resume ${id}` },
  modelSwitch: (model) => `/model ${model}`,
  banner: ERROR_MARK,
  rules: [
    { kind: 'auth', re: /(401 Unauthorized|token (has )?expired|please (log|sign) ?in again|codex login)/i },
    {
      kind: 'rate_limit',
      re: /(hit your usage limit|usage limit (reached|exceeded)|rate limit (reached|exceeded)|Add usage credits|insufficient_quota|quota exceeded|exceeded your current quota|429 Too Many Requests)/i
    },
    { kind: 'api_error', re: /(stream disconnected before completion|stream error|Internal server error|5\d\d (Bad Gateway|Service Unavailable))/i }
  ]
}

const ANTIGRAVITY: Adapter = {
  provider: 'antigravity',
  // Accounts are sign-ins only; conversations stay in one ~/.gemini/antigravity for all of them.
  resume: 'try-session-id',
  // "Resume with -c (or command below):" / "agy --conversation=<id>" (also -r / --resume <id>).
  exit: { text: '/exit', resumeLine: /\bagy\s+(?:--conversation=|--resume\s+|-r\s+)([A-Za-z0-9_-]{8,128})(?![A-Za-z0-9_-])/, command: (id) => `agy --conversation=${id}` },
  banner: ERROR_MARK,
  rules: [
    { kind: 'auth', re: /(sign in again|not signed in|unauthenticated)/i },
    // Orca's own list of agy's limit notices (`antigravity-quota-words.ts`), so OAH and Orca agree
    // on what a limit is: account and model quota, the 5-hour and weekly limits, an empty prepaid
    // balance or AI credits balance (since 1.4.315), and the Google Workspace usage limit notice
    // (since 1.4.320; none of those three names a reset).
    {
      kind: 'rate_limit',
      re: /(quota reached|quota exceeded|exceeded your current quota|RESOURCE_EXHAUSTED|rate limit (reached|exceeded)|exhausted your (?:quota|capacity) on this model|(?:(?:5-hour|weekly) (?:third-party )?|(?:usage|quota) )limit reached|your usage limit has been reached|prepaid balance is insufficient|AI credits balance is too low to continue)/i
    },
    { kind: 'api_error', re: /(\bUNAVAILABLE\b|\bINTERNAL\b|503 Service Unavailable|[Ss]tream (closed|disconnected))/ }
  ]
}

export const ADAPTERS: Record<Provider, Adapter> = {
  claude: CLAUDE,
  codex: CODEX,
  antigravity: ANTIGRAVITY
}

/** A row of the plugin's own console status line (statusline.ts): `▶ work  5h ███████░  78%  7d …`.
 *  Claude prints one per account under the input box, so they are on every screen read. */
const STATUS_ROW = '[▶·]\\s.*\\s5h\\s+[█░·]{2,}'
const INPUT_LINE = /^\s*(?:│\s*)?(?:›|❯|>)(?:\s|$)/

/** Lines that are the agent's input box or footer, never a status message. */
export const CHROME = new RegExp(`^\\s*(›|❯|>|✻|⏵|⏸|◐|←|\\? for shortcuts|─{6,}|╭|╰|│\\s*>|${STATUS_ROW})`)

/** How many non-empty lines from the bottom count as "the latest output". */
export const TAIL_WINDOW = 14
/** A banner must be among the last lines printed: an agent that stopped on a limit stops there. */
export const MAX_LINES_AFTER = 4

export function classify(provider: Provider, lines: readonly string[], now: number): Signal | null {
  const adapter = ADAPTERS[provider]
  const tail = lines
    .map((l) => l.replace(/\s+$/, ''))
    .filter((l) => l.trim() !== '' && !CHROME.test(l))
    .slice(-TAIL_WINDOW)
  // Newest line first: the most recent banner decides.
  let claudeWarning: Signal | undefined
  for (let i = tail.length - 1; i >= 0; i--) {
    if (tail.length - 1 - i > MAX_LINES_AFTER) break
    const line = tail[i]!
    if (provider === 'claude' && CLAUDE_LIMIT_RESET.test(line)) break
    // Never match a rule piecemeal on a gateway telemetry or continuation line belonging to a
    // preceding Claude CLI 429 wrapper: let the loop unwrap the entire 429 block from its head.
    if (provider === 'claude') {
      if (CLAUDE_GATEWAY_TELEMETRY_LINE.test(line.trim())) continue
      let under429 = false
      for (let k = i - 1; k >= 0 && i - k <= 2; k--) {
        const prev = tail[k]!
        if (CLAUDE_CLI_429_LINE.test(prev)) {
          under429 = true
          break
        }
        if (adapter.prose?.test(prev) || ERROR_MARK.test(prev) || CLAUDE_LIMIT_RESET.test(prev)) break
      }
      if (under429 && !CLAUDE_CLI_429_LINE.test(line) && !ERROR_MARK.test(line)) continue
    }
    if (adapter.prose?.test(line) || !adapter.banner.test(line)) continue
    // Join immediate continuation lines (wrapped narrow-pane output) for explicit CLI error/result
    // markers (`■`, `⚠`, `⎿`, etc.) and Claude CLI 429 wrappers so multi-clause banners match the
    // right rule even when wrapped across lines.
    let matchText = line
    const isCli429 = provider === 'claude' && CLAUDE_CLI_429_LINE.test(line)
    if (ERROR_MARK.test(line) || isCli429) {
      const parts = [line]
      for (let j = i + 1; j < tail.length && parts.length < 3; j++) {
        const next = tail[j]!
        if (adapter.prose?.test(next) || ERROR_MARK.test(next) || CLAUDE_LIMIT_RESET.test(next) || (provider === 'claude' && CLAUDE_CLI_429_LINE.test(next))) break
        parts.push(next.trim())
      }
      matchText = parts.reduce(
        (acc, part, idx) =>
          idx === 0 ? part : acc + (isCli429 && CLAUDE_GATEWAY_TELEMETRY_LINE.test(part) ? '\n' : ' ') + part,
        ''
      )
    }
    let ruleText = matchText
    let resetContext = tail.slice(i, i + 3).join(' ')
    let non429HttpTrailer = false
    if (provider === 'claude') {
      const wrapped = unwrapClaudeCli429(matchText)
      if (wrapped.wrapped) {
        if (wrapped.candidate === null) continue
        ruleText = wrapped.candidate
        resetContext = wrapped.candidate
      } else {
        const trailer = CLAUDE_GATEWAY_TRAILER.exec(matchText.trim())
        if (trailer && trailer[1] !== '429') non429HttpTrailer = true
      }
    }
    for (const rule of adapter.rules) {
      if (non429HttpTrailer && (rule.kind === 'rate_limit' || rule.kind === 'model_cap')) continue
      if (provider === 'claude' && rule.kind === 'auth' && isClaudeAuthRefusal(ruleText)) continue
      if (provider === 'claude' && rule.kind === 'api_error' && isClaudeGatewayContextFull(ruleText)) continue
      if (provider === 'codex' && rule.kind === 'api_error' && CODEX_WRAPPED_SAFETY_REFUSAL.test(ruleText)) continue
      const m = ruleText.match(rule.re)
      if (!m) continue
      const signal: Signal = {
        kind: rule.kind,
        line: line.trim().slice(0, 300),
        fingerprint: `${provider}|${rule.kind}|${normalise(line)}`,
        linesAfter: tail.length - 1 - i,
        occurrences: countCopies(lines, line)
      }
      if (matchText !== line) signal.text = normalise(matchText)
      const resetsAt = parseReset(resetContext, now)
      if (resetsAt !== undefined) signal.resetsAt = resetsAt
      const model = rule.model?.(m)
      if (model) signal.model = model
      if (provider === 'claude' && CLAUDE_LIMIT_WARNING.test(line)) {
        claudeWarning ??= signal
        break
      }
      if (claudeWarning) {
        // A resumed pane may redraw the result line without the live warning. Remember the
        // result line when both describe the same limit, so the redraw is not a new limit.
        if (/^\s*⎿/.test(line) && (signal.kind === 'rate_limit' || signal.kind === 'model_cap') &&
            signal.resetsAt !== undefined && signal.resetsAt === claudeWarning.resetsAt) return signal
        return claudeWarning
      }
      return signal
    }
  }
  return claudeWarning ?? null
}

/** True when the matched compaction error is still the latest transcript output on screen, with
 *  at most its wrapped continuation lines and the single live bottom prompt/footer below it. */
function isLiveClaudeCompaction(lines: readonly string[], signalLine: string): boolean {
  const want = normalise(signalLine)
  const at = lines.map((line) => normalise(line) === want).lastIndexOf(true)
  if (at < 0) return false
  let sawInput = false
  let sawFrame = false
  for (const raw of lines.slice(at + 1)) {
    const line = raw.replace(/\s+$/, '')
    if (line.trim() === '') continue
    if (INPUT_LINE.test(line)) {
      if (sawInput) return false
      sawInput = true
      sawFrame = true
      continue
    }
    if (CLAUDE.prose?.test(line) || /^\s*⎿/.test(line)) return false
    if (CHROME.test(line) || FOOTER.test(line)) {
      if (/^\s*(?:─{3,}|╭|╰)/.test(line)) sawFrame = true
      continue
    }
    if (!sawFrame && /^\s+/.test(line)) continue
    return false
  }
  return true
}

/** A periodic check requires either the live warning below Claude's prompt or a compaction limit
 *  error as the latest output before the prompt. A transcript can keep showing a previous limit
 *  after the session has resumed or continued. */
export function classifyClaudeScreenLimit(lines: readonly string[], now: number): Signal | null {
  const signal = classify('claude', lines, now)
  if (signal?.kind !== 'rate_limit' && signal?.kind !== 'model_cap') return null
  const input = lines.map((line) => INPUT_LINE.test(line)).lastIndexOf(true)
  if (lines.slice(input + 1).some((line) => CLAUDE_LIMIT_WARNING.test(line))) return signal
  if (CLAUDE_COMPACTION_ERROR.test(signal.line) && isLiveClaudeCompaction(lines, signal.line)) return signal
  return null
}

/** Input-box placeholders the CLIs show when nothing is typed. */
const PLACEHOLDER = /^(ask (codex|claude|antigravity) (to do )?anything|try ["“]|type (a|your) (message|prompt)|what (can|should) i|send a message)/i
/** What may follow the input box: its frame and the CLI footer, never a reply. */
const FOOTER = new RegExp(`^\\s*(╰|─{3,}|│\\s*$|←|⏵|⏸|\\? for shortcuts|\\S[^\\n]*[·•]|${STATUS_ROW})`)

/**
 * Unsent text in the agent's input box (Orca issue #41488: an automatic restart threw away a
 * prompt the user was typing). The input line must be the last content on screen: a submitted
 * prompt looks the same but has a reply under it.
 */
export function hasDraft(lines: readonly string[]): boolean {
  return draftOf(lines) !== null
}

/** The unsent text `hasDraft` sees in the input box, or null when the box is empty. */
export function draftOf(lines: readonly string[]): string | null {
  const content = lines.map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim() !== '')
  const at = content.map((l) => INPUT_LINE.test(l)).lastIndexOf(true)
  if (at < 0 || !content.slice(at + 1).every((l) => FOOTER.test(l))) return null
  const text = content[at]!
    .replace(/^\s*(│\s*)?(›|❯|>)\s?/, '')
    .replace(/│\s*$/, '')
    .trim()
  return text.length > 0 && !PLACEHOLDER.test(text) ? text : null
}

/** Fixed lines Claude Code itself shows in an empty input box, which Orca reports as `draft`
 *  like typed text (Orca 1.4.263), and which never mean the user has input waiting. Only
 *  wordings seen as a whole draft belong here. Empty for now: none has been confirmed.
 *  "Press up to edit queued messages" is deliberately NOT here: it means messages the user
 *  queued are waiting to be sent when the turn ends, so closing the pane would lose them. */
export const CLAUDE_HINTS: readonly string[] = []

/** Is this draft one of Claude Code's own fixed hints, and so not text the user typed? The whole
 *  text must be the hint (after trimming): typing that only contains or resembles one is a draft. */
export function isClaudeHint(text: string): boolean {
  return CLAUDE_HINTS.includes(text.trim())
}

export function normalise(line: string): string {
  return line.trim().replace(/\s+/g, ' ').slice(0, 200)
}

/** Copies of `line` in a terminal read. */
export function countCopies(lines: readonly string[], line: string): number {
  const want = normalise(line)
  return lines.filter((l) => normalise(l) === want).length
}

const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 }

function parseClock(rawHour: string, rawMinute: string | undefined, rawAmpm: string | undefined): { hour: number; minute: number } | undefined {
  let hour = Number(rawHour)
  const minute = rawMinute ? Number(rawMinute) : 0
  const ampm = rawAmpm?.toLowerCase()
  if (ampm === 'pm' && hour < 12) hour += 12
  if (ampm === 'am' && hour === 12) hour = 0
  if (hour > 23 || minute > 59) return undefined
  return { hour, minute }
}

function zonedParts(ms: number, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: number } | undefined {
  let fmt: Intl.DateTimeFormat
  try {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23'
    })
  } catch {
    return undefined
  }
  const map: Record<string, string> = {}
  for (const part of fmt.formatToParts(new Date(ms))) {
    if (part.type !== 'literal') map[part.type] = part.value
  }
  const year = Number(map.year)
  const month = Number(map.month)
  const day = Number(map.day)
  const rawHour = Number(map.hour)
  const hour = rawHour === 24 ? 0 : rawHour
  const minute = Number(map.minute)
  const second = Number(map.second)
  const weekday = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].indexOf((map.weekday ?? '').slice(0, 3).toLowerCase())
  if (![year, month, day, hour, minute, second].every(Number.isFinite) || weekday < 0) return undefined
  return { year, month, day, hour, minute, second, weekday }
}

/** Converts a wall-clock date/time in an IANA timezone to epoch ms; undefined if the zone is invalid. */
function zonedToEpoch(year: number, monthIdx: number, day: number, hour: number, minute: number, timeZone: string): number | undefined {
  // Normalize day overflow (e.g. day + 1 at month end) via UTC calendar math first.
  const norm = new Date(Date.UTC(year, monthIdx, day, hour, minute, 0))
  const y = norm.getUTCFullYear()
  const mo = norm.getUTCMonth()
  const d = norm.getUTCDate()
  const targetUtc = Date.UTC(y, mo, d, hour, minute, 0)
  let guess = targetUtc
  for (let i = 0; i < 3; i++) {
    const p = zonedParts(guess, timeZone)
    if (!p) return undefined
    const shownUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
    const diff = targetUtc - shownUtc
    if (diff === 0) break
    guess += diff
  }
  return guess
}

/** Optional parenthesized IANA timezone suffix, e.g. `(Europe/Berlin)` or `(UTC)`. */
const TZ_SUFFIX = String.raw`(?:\s*\(([A-Za-z0-9_/+:-]+)\))?`

const MONTH_DAY_RE = new RegExp(
  String.raw`(?:resets?(?:\s+(?:on|at))?|try again(?:\s+(?:on|at))?|available again(?:\s+(?:on|at))?)\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?(?:\s*,|\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b${TZ_SUFFIX}`,
  'i'
)
const WEEKDAY_RE = new RegExp(
  String.raw`(?:resets?(?:\s+on)?|try again on|available again on)\s+(sun|mon|tue|wed|thu|fri|sat)[a-z]*\.?(?:\s*,|\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b${TZ_SUFFIX}`,
  'i'
)
const CLOCK_RE = new RegExp(
  String.raw`(?:resets?(?:\s+at)?|try again at|available again at|limit will reset at)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b${TZ_SUFFIX}`,
  'i'
)

type WallClock = {
  now: { year: number; monthIdx: number; day: number; weekday: number }
  toEpoch(year: number, monthIdx: number, day: number, hour: number, minute: number): number | undefined
}

/** Wall-clock calendar helper for an optional IANA timezone (falling back to host local time). */
function wallClockFor(now: number, tz: string | undefined): WallClock {
  const tzNow = tz ? zonedParts(now, tz) : undefined
  if (tz && tzNow) {
    return {
      now: { year: tzNow.year, monthIdx: tzNow.month - 1, day: tzNow.day, weekday: tzNow.weekday },
      toEpoch: (year, monthIdx, day, hour, minute) => zonedToEpoch(year, monthIdx, day, hour, minute, tz)
    }
  }
  const d = new Date(now)
  return {
    now: { year: d.getFullYear(), monthIdx: d.getMonth(), day: d.getDate(), weekday: d.getDay() },
    toEpoch: (year, monthIdx, day, hour, minute) => new Date(year, monthIdx, day, hour, minute, 0, 0).getTime()
  }
}

/**
 * Reads when a limit lifts from a banner. Handles:
 * - durations: "Resets in 135h42m31s", "try again in 2 days 3 hours", "resets in 45 min"
 * - epoch suffixes: "Claude AI usage limit reached|1717000000"
 * - clock times: "resets 3pm", "reset at 10:29 AM (Europe/Berlin)", "try again at 3:14 PM"
 *   (honoring an explicit IANA timezone in parentheses, or host local time otherwise).
 */
export function parseReset(text: string, now: number): number | undefined {
  const epoch = text.match(/\|(\d{10})(\d{3})?\b/)
  if (epoch) {
    const parsed = epoch[2] ? Number(`${epoch[1]}${epoch[2]}`) : Number(epoch[1]) * 1000
    if (Number.isFinite(parsed) && parsed > now) return parsed
  }

  const iso = text.match(/(?:resets?(?:\s+at)?|try again at|available again at|limit will reset at)\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i)
  if (iso) {
    const parsed = Date.parse(iso[1]!)
    if (Number.isFinite(parsed) && parsed > now) return parsed
  }

  const dur = text.match(/(?:resets?|try again|available again|retry)\s+in\s+([0-9a-z ,]+)/i)
  if (dur) {
    let total = 0
    const re = /(\d+)\s*(d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)(?![a-z])/gi
    for (const part of dur[1]!.matchAll(re)) {
      total += Number(part[1]) * (UNIT_MS[part[2]![0]!.toLowerCase()] ?? 0)
    }
    if (total > 0) return now + total
  }

  // "resets Dec 3 at 4pm" / "resets Nov 25, 9:30 AM" / "try again at Jan 2nd, 2027 3:05 PM." /
  // "resets Nov 20, 2027, 3pm (America/New_York)": calendar month + day + optional year + clock + optional TZ.
  const monthDay = text.match(MONTH_DAY_RE)
  if (monthDay) {
    const monthIdx = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(monthDay[1]!.toLowerCase())
    const dayNum = Number(monthDay[2])
    const explicitYear = monthDay[3] ? Number(monthDay[3]) : undefined
    const hm = parseClock(monthDay[4]!, monthDay[5], monthDay[6])
    if (hm && monthIdx >= 0 && dayNum >= 1 && dayNum <= 31) {
      const cal = wallClockFor(now, monthDay[7])
      const year = explicitYear ?? cal.now.year
      let ts = cal.toEpoch(year, monthIdx, dayNum, hm.hour, hm.minute)
      if (ts !== undefined && ts <= now) {
        if (explicitYear !== undefined) return undefined
        // A date already past is a banner read after its reset (a stale screen): it says nothing
        // about the future. Only one far behind is next year's ("resets Jan 2" read in December).
        if (now - ts < 180 * 24 * 3_600_000) return undefined
        ts = cal.toEpoch(year + 1, monthIdx, dayNum, hm.hour, hm.minute)
      }
      if (ts !== undefined) return ts
    }
  }

  // "resets Mon 9am" / "resets Monday at 9am (UTC)" (weekly and model caps): the next such weekday.
  const day = text.match(WEEKDAY_RE)
  if (day) {
    const want = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].indexOf(day[1]!.toLowerCase())
    const hm = parseClock(day[2]!, day[3], day[4])
    if (!hm) return undefined
    const cal = wallClockFor(now, day[5])
    let add = (want - cal.now.weekday + 7) % 7
    let ts = cal.toEpoch(cal.now.year, cal.now.monthIdx, cal.now.day + add, hm.hour, hm.minute)
    if (ts !== undefined && add === 0 && ts <= now) {
      ts = cal.toEpoch(cal.now.year, cal.now.monthIdx, cal.now.day + 7, hm.hour, hm.minute)
    }
    return ts
  }

  const clock = text.match(CLOCK_RE)
  if (clock) {
    const hm = parseClock(clock[1]!, clock[2], clock[3])
    if (!hm) return undefined
    const cal = wallClockFor(now, clock[4])
    let ts = cal.toEpoch(cal.now.year, cal.now.monthIdx, cal.now.day, hm.hour, hm.minute)
    if (ts !== undefined && ts <= now) {
      ts = cal.toEpoch(cal.now.year, cal.now.monthIdx, cal.now.day + 1, hm.hour, hm.minute)
    }
    return ts
  }
  return undefined
}

/** `claude=sonnet,haiku; codex=gpt-5-mini` → { claude: ['sonnet','haiku'], codex: [...] } */
export function parseModelFallback(text: string): Partial<Record<Provider, string[]>> {
  const out: Partial<Record<Provider, string[]>> = {}
  for (const part of text.split(';')) {
    const [name, list] = part.split('=')
    const provider = name?.trim() as Provider
    if (!provider || !list || !(provider in ADAPTERS)) continue
    out[provider] = list
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  }
  return out
}

/** The session id an agent printed when it ended (its resume line), from the last few lines of
 *  its pane: the line it prints on exit is just above the shell prompt, and an older one higher
 *  up (an earlier run in the same pane) is not taken. */
export function exitedSessionId(provider: Provider, lines: readonly string[], within = 8): string | undefined {
  const exit = ADAPTERS[provider].exit
  if (!exit) return undefined
  const tail = lines.filter((l) => l.trim()).slice(-within)
  for (let i = tail.length - 1; i >= 0; i--) {
    const m = tail[i]!.match(exit.resumeLine)
    if (m?.[1]) return m[1]
  }
  return undefined
}
