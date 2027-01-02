import { assert, test } from 'orca/testing'
import { classify, classifyClaudeScreenLimit, draftOf, exitedSessionId, hasDraft, isClaudeHint, parseModelFallback, parseReset } from './adapters.ts'
import * as fx from '../fixtures'

const NOW = new Date(2026, 10, 18, 10, 0, 0).getTime()

test('real Codex/Ollama credits banner is a rate limit, not a transient API error', () => {
  const s = classify('codex', fx.CODEX_OLLAMA_CREDITS, NOW)
  assert.equal(s?.kind, 'rate_limit')
  assert.match(s!.line, /Add usage credits/)
  assert.equal(s!.linesAfter, 1)
})

test('real Antigravity quota banner is a rate limit with a parsed reset', () => {
  const s = classify('antigravity', fx.AGY_QUOTA, NOW)
  assert.equal(s?.kind, 'rate_limit')
  assert.equal(s!.resetsAt, NOW + (135 * 3600 + 42 * 60 + 31) * 1000)
})

test('Antigravity: every notice Orca counts as a usage limit is one for OAH too (AI credits 1.4.315, Workspace 1.4.320)', () => {
  const banners = [
    '⚠ Third-party quota reached. Resets in 2h30m0s.',
    '⚠ Weekly quota reached.',
    '⚠ 5-hour third-party usage limit reached. Resets in 1h5m0s.',
    '⚠ 5-hour limit reached.',
    '⚠ Weekly usage limit reached.',
    '⚠ Usage limit reached.',
    '⚠ Quota limit reached.',
    '⚠ You have exhausted your quota on this model.',
    '⚠ You have exhausted your capacity on this model.',
    "⚠ Your organization's prepaid balance is insufficient.",
    '⚠ Your AI credits balance is too low to continue.',
    '⚠ Your usage limit has been reached. Contact your administrator to enable overages.'
  ]
  for (const banner of banners) {
    const s = classify('antigravity', ['● Ran 1 command', banner, 'Error ID: 00000000-0000-4000-8000-000000000001-5'], NOW)
    assert.equal(s?.kind, 'rate_limit', banner)
  }
  // Balance and Workspace notices name no reset; a timed one is still read.
  assert.equal(classify('antigravity', [banners[10]!], NOW)!.resetsAt, undefined)
  assert.equal(classify('antigravity', [banners[11]!], NOW)!.resetsAt, undefined)
  assert.equal(classify('antigravity', [banners[2]!], NOW)!.resetsAt, NOW + (3600 + 5 * 60) * 1000)
  // The model writing about credits is not agy's notice: no warning mark, no limit.
  assert.equal(classify('antigravity', ['Your AI credits balance is too low to continue, the docs say.'], NOW), null)
  // A third-party error without "your" does not falsely match the Workspace usage-limit phrase.
  assert.equal(classify('antigravity', ['⚠ GitHub: Usage limit has been reached for this token.'], NOW), null)
})

test('Claude 5-hour banner resets at the next 3pm', () => {
  const s = classify('claude', fx.CLAUDE_SESSION_LIMIT, NOW)
  assert.equal(s?.kind, 'rate_limit')
  assert.equal(new Date(s!.resetsAt!).getHours(), 15)
  assert.ok(s!.resetsAt! > NOW)
})

test('Claude auto-continue screen and the five-hour result line both report the limit', () => {
  for (const lines of [fx.CLAUDE_AUTO_CONTINUE_LIMIT, fx.CLAUDE_AUTO_CONTINUE_LIMIT.slice(0, 1), fx.CLAUDE_AUTO_CONTINUE_LIMIT.slice(5)]) {
    const signal = classify('claude', lines, NOW)
    assert.equal(signal?.kind, 'rate_limit')
    assert.equal(new Date(signal!.resetsAt!).getHours(), 15)
    assert.equal(new Date(signal!.resetsAt!).getMinutes(), 20)
  }
  assert.equal(classify('claude', [
    ...fx.CLAUDE_AUTO_CONTINUE_LIMIT.slice(0, 2),
    '⏺ Usage limit reset · Continuing automatically',
    ...fx.CLAUDE_AUTO_CONTINUE_LIMIT.slice(2, 5)
  ], NOW), null)
})

test('periodic Claude detection requires a live footer and ignores earlier warnings', () => {
  const lines = fx.CLAUDE_AUTO_CONTINUE_LIMIT
  assert.equal(classifyClaudeScreenLimit(lines, NOW)?.kind, 'rate_limit')
  assert.equal(classifyClaudeScreenLimit(lines.slice(0, 5), NOW), null)
  assert.equal(classifyClaudeScreenLimit([...lines, '❯ Keep going', '⏺ Done.', '❯'], NOW), null)
  assert.equal(classifyClaudeScreenLimit([
    '❯',
    '  ⚠ Usage limit reached · limit resets 3:20pm · clau.de/wrap-up',
    '⏸ background-task paused · usage limit resets at 3:20pm'
  ], NOW)?.kind, 'rate_limit')
})

test('periodic Claude detection catches live compaction limits above the prompt and ignores stale ones', () => {
  const signal = classifyClaudeScreenLimit(fx.CLAUDE_COMPACTION_SESSION_LIMIT, NOW)
  assert.equal(signal?.kind, 'rate_limit')
  assert.equal(new Date(signal!.resetsAt!).getHours(), 19)

  // Wrapped continuation line before the prompt box.
  const wrapped = classifyClaudeScreenLimit([
    '❯ /compact',
    "  ⎿  Error during compaction: You've hit your 5-hour limit",
    '     · resets 7pm (Asia/Taipei)',
    '───────────────────────────────────────────────',
    '❯',
    '───────────────────────────────────────────────',
    '  ▶ work      5h ████████ 100%  7d ████████ 100%',
    '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
  ], NOW)
  assert.equal(wrapped?.kind, 'rate_limit')
  assert.equal(new Date(wrapped!.resetsAt!).getHours(), 19)

  // Curly apostrophe, bare/weekly limits, model cap, and transient layout without a bottom prompt.
  for (const [line, expected] of [
    ["  ⎿  Error during compaction: You’ve hit your limit · resets 7pm (Asia/Taipei)", 'rate_limit'],
    ["  ⎿  Error during compaction: You've hit your weekly limit · resets Mon 9am", 'rate_limit'],
    ["  ⎿  Error during compaction: You've hit your Opus limit · resets Mon 9am", 'model_cap']
  ] as const) {
    assert.equal(classifyClaudeScreenLimit(['❯ /compact', line, '────────────────────────', '❯'], NOW)?.kind, expected)
  }
  assert.equal(classifyClaudeScreenLimit([
    '❯',
    "  ⎿ Error during compaction: You've hit your 5-hour limit · resets 7pm (Asia/Taipei)",
    '───────────────────────────────────────────────',
    '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
  ], NOW)?.kind, 'rate_limit')

  // Stale compaction error after the user continued, submitted a prompt, or another result ran.
  assert.equal(classifyClaudeScreenLimit([
    ...fx.CLAUDE_COMPACTION_SESSION_LIMIT.slice(0, 2),
    '❯ Keep going',
    '⏺ Done.',
    '───────────────────────────────────────────────',
    '❯'
  ], NOW), null)
  assert.equal(classifyClaudeScreenLimit([
    ...fx.CLAUDE_COMPACTION_SESSION_LIMIT.slice(0, 2),
    '❯ Keep going',
    '───────────────────────────────────────────────',
    '❯'
  ], NOW), null)
  assert.equal(classifyClaudeScreenLimit([
    ...fx.CLAUDE_COMPACTION_SESSION_LIMIT.slice(0, 2),
    '  ⎿  Compacted',
    '───────────────────────────────────────────────',
    '❯'
  ], NOW), null)

  // Non-limit compaction error (API error) does not trigger the periodic limit sweep.
  assert.equal(classifyClaudeScreenLimit([
    '❯ /compact',
    '  ⎿  Error during compaction: API Error: 529 overloaded_error',
    '───────────────────────────────────────────────',
    '❯'
  ], NOW), null)
})

test('Claude legacy epoch banner', () => {
  const s = classify('claude', fx.CLAUDE_LEGACY_EPOCH, NOW)
  assert.equal(s?.kind, 'rate_limit')
  assert.equal(s!.resetsAt, 1_795_000_000_000)
})

test('Claude model cap names the model', () => {
  const s = classify('claude', fx.CLAUDE_MODEL_CAP, NOW)
  assert.equal(s?.kind, 'model_cap')
  assert.equal(s!.model, 'fable')
})

test('Claude API 529 is an api_error', () => {
  assert.equal(classify('claude', fx.CLAUDE_API_ERROR, NOW)?.kind, 'api_error')
})

test('talking about limits is not a limit', () => {
  assert.equal(classify('claude', fx.CLAUDE_TALKING_ABOUT_LIMITS, NOW), null)
  assert.equal(classify('codex', ['plan: handle rate limits and quota in the adapter'], NOW), null)
  // The banner's own words, where an agent wrote them: an indented line of a Claude reply, and a
  // Codex line without an error mark. The same words as a CLI status line do count.
  const words = '5-hour limit reached ∙ resets 3pm'
  assert.equal(classify('claude', ['⏺ The adapter looks for this text:', `     ${words}`, '  Done.'], NOW), null)
  assert.equal(classify('claude', [`  ⎿  ${words}`], NOW)?.kind, 'rate_limit')
  const codex = "You've hit your usage limit. Upgrade to Pro or try again in 2 days."
  assert.equal(classify('codex', [`• The banner reads: ${codex}`], NOW), null)
  assert.equal(classify('codex', [`■ ${codex}`], NOW)?.kind, 'rate_limit')
})

test('Codex usage limit with a multi-unit duration', () => {
  const s = classify('codex', fx.CODEX_USAGE_LIMIT, NOW)
  assert.equal(s?.kind, 'rate_limit')
  assert.equal(s!.resetsAt, NOW + ((2 * 24 + 3) * 60 + 4) * 60_000)
})

test('a banner that has scrolled out of the latest output is ignored', () => {
  const old = [...fx.CLAUDE_SESSION_LIMIT.slice(0, 3), ...Array.from({ length: 20 }, (_, i) => `⏺ step ${i}`)]
  assert.equal(classify('claude', old, NOW), null)
})

test('parseReset formats', () => {
  assert.equal(parseReset('resets in 45 min', NOW), NOW + 45 * 60_000)
  // Explicit IANA timezone is honored regardless of the host's local timezone.
  const berlinNow = Date.UTC(2026, 10, 18, 9, 0, 0) // 10:00 CET in Europe/Berlin -> next 9:30 AM is Nov 19 08:30 UTC
  assert.equal(parseReset('limit will reset at 9:30 AM (Europe/Berlin)', berlinNow), Date.UTC(2026, 10, 19, 8, 30, 0))
  // Earlier in the day in Europe/Berlin (07:00 UTC = 08:00 CET) -> same day Nov 18 08:30 UTC
  assert.equal(parseReset('limit will reset at 9:30 AM (Europe/Berlin)', Date.UTC(2026, 10, 18, 7, 0, 0)), Date.UTC(2026, 10, 18, 8, 30, 0))
  assert.equal(parseReset('no time here', NOW), undefined)
})

test('model fallback setting', () => {
  assert.deepEqual(parseModelFallback('claude=sonnet, haiku; codex=gpt-5-mini; bogus=x'), {
    claude: ['sonnet', 'haiku'],
    codex: ['gpt-5-mini']
  })
})

test('Claude quoting a banner in its own reply is not a limit; the same text as tool output is', () => {
  assert.equal(classify('claude', ['⏺ The banner reads: 5-hour limit reached ∙ resets 3pm'], NOW), null)
  assert.equal(classify('claude', ['⏺ Bash(echo limit)', '  ⎿  5-hour limit reached ∙ resets 3pm'], NOW)?.kind, 'rate_limit')
})

test('a typed prompt that mentions a limit is not a limit (live: Claude ❯ prompt line)', () => {
  const tail = [
    "❯ Live test. Use the Bash tool to run exactly: echo '5-hour limit reached ∙ resets 3pm' ; then end your turn",
    '  Ran 1 shell command',
    '⏺ ok',
    '✻ Brewed for 2s · done 8:08 AM'
  ]
  assert.equal(classify('claude', tail, NOW), null)
})

test('unsent text in the input box is a draft; placeholders and empty boxes are not', () => {
  assert.equal(hasDraft(['⏺ Done.', '╭────╮', '│ > fix the flaky test', '╰────╯']), true)
  assert.equal(hasDraft(['⏺ Done.', '╭────╮', '│ >', '╰────╯']), false)
  assert.equal(hasDraft(['⏺ Done.', '╭────╮', '│ > Try "fix lint errors"', '╰────╯']), false)
  assert.equal(hasDraft(fx.CODEX_OLLAMA_CREDITS), false)
  assert.equal(hasDraft(['■ done', '› rerun the tests', '  gpt-5 · ~/repo']), true)
  assert.equal(hasDraft(['❯ Continue.', '⏺ Working on it']), false)
})

// Live (Orca 1.4.263, Claude Code with the console status line installed): `terminal.read` gives the
// rendered screen, and under the input box come the plugin's own account rows and Claude's mode line.
const STATUS_ROWS = [
  '  ▶ work          5h ███████░  78%  7d ████████  96%  fable ████████  94%',
  '  · personal      5h ████████ 100%  7d ████████ 100%  fable ████████ 100%',
  '  · side          5h ░░░░░░░░   0%  7d ██████░░  81%  fable ██████░░  81%  ⏸1h20m',
  '  · fourth        5h ········  n/a  7d ········  n/a  model ········  n/a'
]
const MODE_LINE = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
const FRAME = '─'.repeat(60)

test('live: the console status line rows under the input box are not output printed after a banner', () => {
  const screen = [
    '⏺ I updated the parser and the tests pass.',
    '  ⎿  5-hour limit reached ∙ resets 3pm',
    '     /upgrade to increase your usage limit.',
    `${FRAME} claude ─`,
    '❯',
    FRAME,
    ...STATUS_ROWS,
    MODE_LINE
  ]
  const s = classify('claude', screen, NOW)
  assert.equal(s?.kind, 'rate_limit')
  assert.equal(s?.linesAfter, 1)
  // The rows are not a banner either, whatever they say.
  assert.equal(classify('claude', ['⏺ Done.', FRAME, '❯', FRAME, ...STATUS_ROWS, MODE_LINE], NOW), null)
})

test('live: unsent text is seen with the console status line rows and the mode line under the input box', () => {
  assert.equal(hasDraft(['⏺ Done.', FRAME, '❯ also update the docs', FRAME, ...STATUS_ROWS, MODE_LINE]), true)
  assert.equal(hasDraft(['⏺ Done.', FRAME, '❯', FRAME, ...STATUS_ROWS, MODE_LINE]), false)
  // A sent prompt with a reply under it is still no draft.
  assert.equal(hasDraft(['❯ also update the docs', '⏺ Updated.', FRAME, '❯', FRAME, ...STATUS_ROWS, MODE_LINE]), false)
})

test('the unsent text itself is read from the box; queued messages are never taken for a harmless hint', () => {
  assert.equal(draftOf(['⏺ Done.', FRAME, '❯ also update the docs', FRAME, ...STATUS_ROWS, MODE_LINE]), 'also update the docs')
  assert.equal(draftOf(['⏺ Done.', '╭────╮', '│ > fix the flaky test  │', '╰────╯']), 'fix the flaky test')
  assert.equal(draftOf(['⏺ Done.', FRAME, '❯', FRAME, MODE_LINE]), null)
  // Queued messages wait to be sent at the end of the turn: closing the pane would lose them.
  assert.equal(isClaudeHint('Press up to edit queued messages'), false)
  assert.equal(isClaudeHint('  Press up to edit queued messages \n'), false)
  for (const typed of ['Press up to edit queued messages.', 'press up to edit queued messages', 'Press up to edit queued messages now', 'Press up to edit', 'keep going', '']) {
    assert.equal(isClaudeHint(typed), false, typed)
  }
})

test('Claude: "You\'ve hit your Opus limit" is a model cap naming the model; "reached your usage limit" is a rate limit', () => {
  const opus = classify('claude', ['⏺ Reading files', "  ⎿  You've hit your Opus limit ∙ resets Mon 9am", '     /model to switch models'], NOW)
  assert.equal(opus?.kind, 'model_cap')
  assert.equal(opus?.model, 'opus')
  assert.ok(opus!.resetsAt! > NOW)
  // As an unindented system line too, and for the other models.
  assert.equal(classify('claude', ["You've hit your Sonnet weekly limit"], NOW)?.model, 'sonnet')
  const usage = classify('claude', ['⏺ Working on it', "  ⎿  You've reached your usage limit ∙ resets 3pm", '     /upgrade to increase your usage limit.'], NOW)
  assert.equal(usage?.kind, 'rate_limit')
  assert.equal(new Date(usage!.resetsAt!).getHours(), 15)
  assert.equal(classify('claude', ["You've reached your weekly limit"], NOW)?.kind, 'rate_limit')
  // Prose that mentions them is no limit: Claude's own reply, its indented continuation, a typed prompt.
  for (const words of ["You've hit your Opus limit", "You've reached your usage limit"]) {
    assert.equal(classify('claude', [`⏺ The banner would read: ${words}`], NOW), null, words)
    assert.equal(classify('claude', ['⏺ The adapter looks for this text:', `     ${words}`, '  Done.'], NOW), null, words)
    assert.equal(classify('claude', [`❯ what happens when it says "${words}"?`, '⏺ It moves to the next account.'], NOW), null, words)
  }
  // A banner that scrolled out of the latest output no longer counts.
  const old = ['⏺ Reading files', "  ⎿  You've hit your Opus limit", ...Array.from({ length: 20 }, (_, i) => `⏺ step ${i}`)]
  assert.equal(classify('claude', old, NOW), null)
})

test('parseReset: a month-day reset already past is a stale banner, not next year', () => {
  // NOW is Nov 18, 10:00. A banner for 4pm on Nov 17 was read after its reset.
  assert.equal(parseReset('resets Nov 17 at 4pm', NOW), undefined)
  assert.equal(new Date(parseReset('resets Nov 19 at 4pm', NOW)!).getFullYear(), 2026)
  // Far behind: next year's date ("resets Jan 2" read in November).
  assert.equal(new Date(parseReset('resets Jan 2 at 9am', NOW)!).getFullYear(), 2027)
})

test('the session id an agent prints when it ends: Codex, Antigravity, Claude', () => {
  const id = '019a2b3c-4d5e-7f60-8123-456789abcdef'
  assert.equal(exitedSessionId('codex', ['Token usage: total=1', `To continue this session, run codex resume ${id}`, '~/repo $']), id)
  assert.equal(exitedSessionId('antigravity', ['Resume with -c (or command below):', 'agy --conversation=cv_9f8e7d6c5b4a', '$ ']), 'cv_9f8e7d6c5b4a')
  assert.equal(exitedSessionId('antigravity', ['agy --resume 9f8e7d6c-5b4a']), '9f8e7d6c-5b4a')
  assert.equal(exitedSessionId('claude', ['Resume this session with:', `claude --resume ${id}`, '$']), id)
  // Only the last few lines: an older resume line higher up (an earlier run in the pane) is not it.
  const older = [`To continue this session, run codex resume ${id}`, '$ codex', ...Array.from({ length: 10 }, (_, i) => `line ${i}`)]
  assert.equal(exitedSessionId('codex', older), undefined)
  // Nothing printed, another agent's line, a service with no exit line, or no real id.
  assert.equal(exitedSessionId('codex', ['■ You hit your usage limit.']), undefined)
  assert.equal(exitedSessionId('codex', [`claude --resume ${id}`]), undefined)
  assert.equal(exitedSessionId('claude', [`codex resume ${id}`]), undefined)
  assert.equal(exitedSessionId('codex', ['codex resume $(rm -rf ~)']), undefined)
})

test('wrapped multi-clause error banners still classify as rate_limit and parseReset guards past epochs and weekday at', () => {
  // Wrapped Codex out-of-credits banner must not be misclassified as api_error.
  const wrappedCodex = classify('codex', [
    '■ stream disconnected before completion:',
    '  Add usage credits or subscribe and save up to 66%: https://ollama.com/plans',
    '› Ask Codex to do anything'
  ], NOW)
  assert.equal(wrappedCodex?.kind, 'rate_limit')

  // Past legacy epoch banner returns undefined instead of a past timestamp.
  assert.equal(parseReset('Claude AI usage limit reached|1700000000', NOW), undefined)
  // Weekday with "at" parses cleanly.
  const monAt = parseReset('resets Monday at 9am', NOW)
  assert.ok(monAt && monAt > NOW)
  assert.equal(new Date(monAt!).getDay(), 1)
  assert.equal(new Date(monAt!).getHours(), 9)
  // Leap-year Feb 29 read in December of the prior year stays Feb 29 (not Mar 1).
  const dec2027 = new Date(2027, 11, 10, 12, 0, 0).getTime()
  const feb29 = parseReset('resets Feb 29 at 9am', dec2027)
  assert.ok(feb29)
  assert.equal(new Date(feb29!).getFullYear(), 2028)
  assert.equal(new Date(feb29!).getMonth(), 1)
  assert.equal(new Date(feb29!).getDate(), 29)
})

test('parseReset handles explicit-year Codex and Claude reset formats across year boundaries', () => {
  const dec25 = new Date(2026, 11, 25, 2, 30, 0).getTime()
  const codexNext = parseReset("You've hit your usage limit. Try again at Jan 2nd, 2027 3:05 PM.", dec25)
  assert.ok(codexNext && codexNext > dec25)
  assert.equal(new Date(codexNext!).getFullYear(), 2027)
  assert.equal(new Date(codexNext!).getMonth(), 0)
  assert.equal(new Date(codexNext!).getDate(), 2)
  assert.equal(new Date(codexNext!).getHours(), 15)
  assert.equal(new Date(codexNext!).getMinutes(), 5)

  const claudeNext = parseReset('You’ve hit your weekly limit · resets Nov 20, 2027, 3pm (America/New_York)', dec25)
  assert.ok(claudeNext && claudeNext > dec25)
  // Nov 20, 2027 is EST (UTC-5), so 3:00 PM America/New_York === 20:00 UTC.
  assert.equal(claudeNext, Date.UTC(2027, 10, 20, 20, 0, 0))

  // Explicit past year is a stale banner, never pushed into the future.
  assert.equal(parseReset('Try again at Jan 2nd, 2025 3:05 PM.', dec25), undefined)
})

test('parseReset honors explicit IANA timezones across clock, weekday, and month-day formats', () => {
  // Clock time in UTC: now is 12:00 UTC -> 3pm (UTC) is 15:00 UTC same day.
  const noonUtc = Date.UTC(2026, 10, 18, 12, 0, 0)
  assert.equal(parseReset('resets 3pm (UTC)', noonUtc), Date.UTC(2026, 10, 18, 15, 0, 0))
  // Weekday in UTC: 2026-11-18 is Wednesday -> next Monday 9am UTC is 2026-11-23T09:00:00Z.
  assert.equal(parseReset('resets Mon 9am (UTC)', noonUtc), Date.UTC(2026, 10, 23, 9, 0, 0))
  // Month-day with explicit year and timezone.
  assert.equal(parseReset('resets Nov 20, 2026, 3pm (UTC)', noonUtc), Date.UTC(2026, 10, 20, 15, 0, 0))
  // Invalid timezone name falls back gracefully without throwing.
  const fallback = parseReset('resets 3pm (Not/A_Zone)', noonUtc)
  assert.ok(fallback && fallback > noonUtc)
})

test('Claude rate-limit regex matches bounded usage phrases and rejects non-quota limits', () => {
  const noonUtc = Date.UTC(2026, 10, 18, 12, 0, 0)
  assert.equal(classify('claude', ["  ⎿  You've hit your extra usage limit · resets 3pm (UTC)"], noonUtc)?.kind, 'rate_limit')
  assert.equal(classify('claude', ["  ⎿  You've hit your 7-day limit · resets Mon 9am (UTC)"], noonUtc)?.kind, 'rate_limit')
  assert.equal(classify('claude', ["  ⎿  You've hit your Opus limit · resets Mon 9am (UTC)"], noonUtc)?.kind, 'model_cap')
  // Non-quota limits (context/token/turn limits) must NOT classify as account rate limits.
  assert.equal(classify('claude', ["  ⎿  You've reached your context limit. Run /compact."], noonUtc), null)
  assert.equal(classify('claude', ["  ⎿  You've hit your token limit for this prompt."], noonUtc), null)
  assert.equal(classify('claude', ["  ⎿  You've reached your turn limit."], noonUtc), null)
})

test('Claude CLI 429 wrappers (Orca 1.4.323 #81080): reads recognized usage/spend limits and rejects throttles, non-429s, unknown hints, prose, and >3 labels', () => {
  const jan = Date.parse('2026-01-15T12:00:00.000Z')
  const janReset = Date.parse('2026-01-15T13:30:00.000Z')
  const fiveHour = "You've hit your 5-hour limit · resets 1:30pm (UTC)"

  for (const line of [
    fiveHour,
    `API Error: Request rejected (429) · ${fiveHour}`,
    `  ⎿  API Error: Request rejected (429) · ${fiveHour}`,
    `API Error: Request rejected (429) · HTTP 429: ${fiveHour}`,
    `API Error: Request rejected (429) · Example Gateway: ${fiveHour} (HTTP 429, rate_limit_error)`,
    `API Error: Request rejected (429) · Example Gateway: Claude Code: ${fiveHour} (HTTP 429, rate_limit_error)`,
    `API Error: Request rejected (429) · Edge: Example Gateway: Claude Code: ${fiveHour} (HTTP 429, rate_limit_error)`,
    "API Error: Request rejected (429) · Example Gateway: You've hit your session limit · resets 1:30pm (UTC) · /upgrade for higher limits (HTTP 429, rate_limit_error)"
  ]) {
    const s = classify('claude', [line], jan)
    assert.equal(s?.kind, 'rate_limit', line)
    assert.equal(s?.resetsAt, janReset, line)
  }

  // Wrapped across lines in a narrow pane.
  const wrappedLines = classify('claude', [
    "API Error: Request rejected (429) · Example Gateway: You've hit your 5-hour limit",
    '  · resets 1:30pm (UTC) (HTTP 429, rate_limit_error)'
  ], jan)
  assert.equal(wrappedLines?.kind, 'rate_limit')
  assert.equal(wrappedLines?.resetsAt, janReset)

  // Weekly limit with named timezone, spend / monthly spend limits, legacy epoch, and model cap.
  const octNow = Date.parse('2026-10-15T12:00:00.000Z')
  const weekly = classify('claude', [
    "API Error: Request rejected (429) · Example Gateway: You've hit your weekly limit · resets Oct 17, 9:30am (America/New_York) (HTTP 429, rate_limit_error)"
  ], octNow)
  assert.equal(weekly?.kind, 'rate_limit')
  assert.equal(weekly?.resetsAt, Date.parse('2026-10-17T13:30:00.000Z'))

  const spendWithReset = classify('claude', ["API Error: Request rejected (429) · You've hit your spend limit · resets 1:30pm (UTC)"], jan)
  assert.equal(spendWithReset?.kind, 'rate_limit')
  assert.equal(spendWithReset?.resetsAt, janReset)

  const spendNoReset = classify('claude', ["API Error: Request rejected (429) · Example Gateway: You've hit your spend limit. (HTTP 429, rate_limit_error)"], jan)
  assert.equal(spendNoReset?.kind, 'rate_limit')
  assert.equal(spendNoReset?.resetsAt, undefined)

  const monthlySpend = classify('claude', ["API Error: Request rejected (429) · You've hit your monthly spend limit · /usage-credits to raise it"], jan)
  assert.equal(monthlySpend?.kind, 'rate_limit')
  assert.equal(monthlySpend?.resetsAt, undefined)

  const legacy = classify('claude', ['API Error: Request rejected (429) · Example Gateway: Claude Code: Claude AI usage limit reached|1768483800 (HTTP 429, rate_limit_error)'], jan)
  assert.equal(legacy?.kind, 'rate_limit')
  assert.equal(legacy?.resetsAt, 1768483800 * 1000)

  const opus = classify('claude', ["API Error: Request rejected (429) · Example Gateway: You've hit your Opus limit · resets Mon 9am (UTC) (HTTP 429, rate_limit_error)"], jan)
  assert.equal(opus?.kind, 'model_cap')
  assert.equal(opus?.model, 'opus')

  // Rejects throttles, bad labels, unknown hints, gateway-only text, non-429 trailers, prose, and >3 labels.
  for (const rejected of [
    "Proxy: You've hit your weekly limit (HTTP 503)",
    "API Error: Request rejected (429) · Proxy: You've hit your weekly limit (HTTP 503)",
    `API Error: Request rejected (429) · Proxy: ${fiveHour} (HTTP 503)`,
    "API Error: Request rejected (429) · Example Gateway: You've hit your rate limit. (HTTP 429, rate_limit_error)",
    "API Error: Request rejected (429) · You've hit your daily request limit.",
    "API Error: Request rejected (429) · You've hit your session limit · /status for details",
    "API Error: Request rejected (429) · HTTP 503: You've hit your weekly limit",
    "API Error: Request rejected (429) · Gateway (HTTP 503): You've hit your weekly limit",
    "API Error: Request rejected (429) · Overloaded, last error: You've hit your weekly limit",
    'API Error: Request rejected (429) · Example Gateway: Claude Code: overloaded',
    "API Error: Request rejected (429) · You've hit your 5-hour limit? No, this request was overloaded.",
    `API Error: Request rejected (429) · A: B: C: D: ${fiveHour} (HTTP 429, rate_limit_error)`,
    "API Error: Request rejected (429) · A: B: C: You've hit your gateway: Claude AI usage limit reached|1768483800 (HTTP 429, rate_limit_error)"
  ]) {
    assert.equal(classify('claude', [rejected], jan), null, rejected)
  }
})

test('Orca 1.4.324 (#84914): draftOf recognizes Codex unsent drafts above a bullet-separated footer', () => {
  const lines = [
    '■ You have hit your usage limit.',
    '› finish the migration please',
    '  gpt-5.4 high Fast • 12% left • ~/repo',
    '  ? for shortcuts'
  ]
  assert.equal(draftOf(lines), 'finish the migration please')
})

test('Orca 1.4.325 (#88313): classify recognizes wrapped 429 limits with allowance notes, gateway telemetry, and trailing periods', () => {
  const now = Date.parse('2026-12-25T09:29:00.000Z')
  const prefix = 'API Error: Request rejected (429) · Example Gateway: Claude Code: '
  const weekly = "You've hit your weekly limit · resets Dec 26, 4pm (America/Los_Angeles)"
  const fiveHour = "You've hit your 5-hour limit · resets 11:50pm (America/Los_Angeles)"
  const note = ' (out of its allowance: not asked again before Dec 26 16:00 UTC-8)'
  const trailer = ' (HTTP 429, rate_limit_error)'
  const weeklyReset = Date.parse('2026-12-27T00:00:00.000Z')
  const fiveHourReset = Date.parse('2026-12-26T07:50:00.000Z')

  for (const input of [
    [`${prefix}${weekly}${note}`, `gateway: (reset after 30h31m28s)${trailer}.`],
    [`${prefix}${weekly}`, `gateway: (reset after 34h33m55s)${trailer}`],
    [`${prefix}${weekly}${note}${trailer}`],
    [`${prefix}${weekly}${note}\ngateway: (reset after 30h31m28s)${trailer}.`]
  ]) {
    const sig = classify('claude', input, now)
    assert.equal(sig?.kind, 'rate_limit', input.join('\n'))
    assert.equal(sig?.resetsAt, weeklyReset, input.join('\n'))
  }

  const crlf = classify('claude', [`${prefix}${fiveHour}\r\ngateway: (reset after 14m47s)${trailer}`], now)
  assert.equal(crlf?.kind, 'rate_limit')
  assert.equal(crlf?.resetsAt, fiveHourReset)

  // Rejects non-429 trailers (including trailing period), non-limit bodies with telemetry,
  // arbitrary extra lines, and trailing text after an allowance note.
  for (const rejected of [
    [`${prefix}${fiveHour}`, 'gateway: (reset after 14m47s) (HTTP 503, api_error).'],
    [`${prefix}overloaded`, `gateway: (reset after 14m47s)${trailer}`],
    [`${prefix}${fiveHour}`, `Please retry later${trailer}`],
    [`${prefix}${fiveHour} (out of its allowance: until later) extra text${trailer}`]
  ]) {
    assert.equal(classify('claude', rejected, now), null, rejected.join('\n'))
  }
})

test('Orca 1.4.326 (#81516): classify recognizes proved Claude sign-outs and ignores policy/403 refusals and upstream non-auth errors', () => {
  const now = Date.parse('2026-12-28T12:00:00.000Z')
  for (const signOut of [
    '  ⎿  Not logged in · Please run /login',
    '  ⎿  Login expired · Please run /login',
    '  ⎿  OAuth token revoked · Please run /login',
    '  ⎿  Login reached its time limit · Please run /login',
    '  ⎿  API Error: 401 Invalid authentication credentials',
    '  ⎿  API Error: 401 OAuth token has expired',
    '  ⎿  API Error: 403 OAuth token has been revoked',
    '  ⎿  API Error: 403 OAuth access token has been revoked',
    '  ⎿  API Error: 403 Account is no longer a member of the organization',
    '  ⎿  API Error: 403 Account is no longer a member of the organization associated with this token',
    '  ⎿  API Error: 403 This organization has been disabled'
  ]) {
    assert.equal(classify('claude', [signOut], now)?.kind, 'auth', signOut)
  }

  for (const refusal of [
    '  ⎿  Your organization has disabled API key authentication · Please run /login',
    '  ⎿  API Error: 403 Your organization has disabled API key authentication · Please run /login',
    '  ⎿  API Error: 403 Request denied by workspace policy · Please run /login',
    '  ⎿  API Error: 403 authentication_error: request refused for this project'
  ]) {
    assert.equal(classify('claude', [refusal], now), null, refusal)
  }

  // Upstream gateway/5xx failures mentioning /login must not classify as auth (they fall through to api_error).
  const upstream = classify('claude', ['  ⎿  API Error: 503 Service unavailable · Please run /login'], now)
  assert.equal(upstream?.kind, 'api_error')
})

test('Orca 1.4.328 (#94617, #89040, #93933): Claude no-subscription refusal, Codex wrapped safety refusal, and Antigravity weekly notice', () => {
  const now = Date.parse('2026-12-30T12:00:00.000Z')

  // #94617: Claude plan-ended refusals classify as auth (even behind HTTP 403), not ignored as generic 403 refusals.
  for (const noPlan of [
    "  ⎿  Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due · Pay or renew at https://claude.ai/settings/billing",
    '  ⎿  API Error: 403 oauth_not_allowed_for_organization',
    '  ⎿  API Error: 403 oauth_org_not_allowed'
  ]) {
    assert.equal(classify('claude', [noPlan], now)?.kind, 'auth', noPlan)
  }

  // #89040: Codex safety refusals wrapped as stream disconnects must not classify as retryable api_error.
  for (const refusal of [
    '■ stream disconnected before completion: example-model refused this request (safety filter: cyber_policy)',
    '■ stream disconnected before completion: gpt-5.4 refused this request (safety filter: bio_policy — policy details)'
  ]) {
    assert.equal(classify('codex', [refusal], now), null, refusal)
  }
  // Ordinary stream disconnects still classify as retryable api_error.
  assert.equal(
    classify('codex', ['■ stream disconnected before completion: unexpected EOF'], now)?.kind,
    'api_error'
  )

  // #93933: Antigravity weekly quota notices classify as rate_limit with reset parsing.
  const weekly3p = classify('antigravity', ['⚠ Weekly third-party usage limit reached. Resets in 2d.'], now)
  assert.equal(weekly3p?.kind, 'rate_limit')
  assert.equal(weekly3p?.resetsAt, now + 2 * 86_400_000)
  assert.equal(classify('antigravity', ['⚠ Weekly quota reached.'], now)?.kind, 'rate_limit')
})

test('Orca 1.4.330 (#101594): Claude gateway 500 input-token context-full refusals are not retryable api_error, while TPM/ordinary 500s remain api_error', () => {
  const now = Date.parse('2027-01-02T12:00:00.000Z')
  const base = 'Error calling acompletion for non-Anthropic model: BadRequestError: OpenAIException - input token limit is 1048576'
  for (const contextFull of [
    `  ⎿  API Error: 500 ${base}`,
    `  ⎿  API Error: 500 ${base} · Server-side issue`,
    `  ⎿  API Error: 500 ${base}. This is a server-side issue, usually temporary`,
    '  ⎿  API Error: 500 Error calling acompletion: Input exceeds the context limit (1048568 tokens). Please shorten the input.'
  ]) {
    assert.equal(classify('claude', [contextFull], now), null, contextFull)
  }

  for (const retryable of [
    '  ⎿  API Error: 500 Internal server error',
    '  ⎿  API Error: 500 input token limit is 30,000 per minute',
    '  ⎿  API Error: 500 input token limit is 30000 (TPM)',
    '  ⎿  API Error: 500 input token limit is 1.5M TPM'
  ]) {
    assert.equal(classify('claude', [retryable], now)?.kind, 'api_error', retryable)
  }
})
