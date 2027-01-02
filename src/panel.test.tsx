import { assert, mockHost, mount, test, type TreeSnapshot } from 'orca/testing'
import { formatStatus } from './cli/format.ts'
import { renderStatusFile } from './core/statusline.ts'
import type { SeatTarget } from './core/types.ts'
import { VERSION } from './core/version.ts'
import * as panel from './panel'
import type { Snapshot } from './protocol'

const NOW = Date.now()

function snapshot(over: Partial<Snapshot> = {}): Snapshot {
  return {
    paused: false,
    updatedAt: NOW,
    // The focused terminal runs Claude: its block offers "Hand off to this account".
    focused: 'claude',
    services: { claude: true, codex: true, antigravity: true },
    waiting: [],
    history: [
      { at: NOW - 60_000, provider: 'claude', reason: 'rate_limit', result: 'resumed', from: 'claude:c1', to: 'claude:c2', terminalId: 't2' }
    ],
    seats: [
      { key: 'claude:c1', provider: 'claude', accountId: 'c1', label: 'one@example.test', active: false, usage: { known: true, session: { usedPercent: 100, resetsAt: NOW + 3_600_000 }, weekly: { usedPercent: 40, resetsAt: NOW + 86_400_000 } }, cooldownUntil: NOW + 3_600_000, cooldownReason: 'rate_limit' },
      { key: 'claude:c2', provider: 'claude', accountId: 'c2', label: 'two@example.test', active: true, usage: { known: true, session: { usedPercent: 7, resetsAt: NOW + 3_600_000 }, weekly: { usedPercent: 18, resetsAt: NOW + 86_400_000 }, model: { name: 'fable', usedPercent: 19, resetsAt: NOW + 86_400_000 } } },
      { key: 'codex:x1', provider: 'codex', accountId: 'x1', label: 'plus@example.test', active: true, usage: { known: false } }
    ],
    ...over
  }
}

test('shows every seat with usage, cooldown and history; the panel never switches accounts', async () => {
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snapshot(),
      'rotator.clearCooldown': () => ({ ok: true as const }),
      'rotator.pause': ({ paused }) => ({ paused }),
      'rotator.settings': ({ key, value }: { key?: string; value?: string | number | boolean }) => {
        if (key !== undefined && value !== undefined) stored = { ...stored, [key]: value }
        return stored
      }
    }
  })
  let stored: Record<string, string | number | boolean> = { console_statusline: false }
  const view = await mount(panel, { host })
  // Full labels in the panel; windows read as % left.
  assert.ok(view.find({ text: 'one@example.test' }))
  assert.ok(view.find({ text: '93% left' }))
  assert.ok(view.find({ text: 'Fable' }) && view.find({ text: '81% left' }))
  assert.ok(view.find({ text: '· limited' }))
  assert.ok(view.find({ text: /No usage yet/ }))
  assert.ok(!view.find({ text: /Use for new/ }))
  // The Claude status line: one setting for every workspace, under Usage.
  assert.ok(!view.find({ label: 'Claude status line' }))
  await view.select({ role: 'tablist' }, 'settings')
  assert.equal(view.valueOf({ label: 'Claude status line' }), false)
  assert.ok(view.find({ text: /in every workspace on this computer/ }))
  // The bottom of Settings links the product page, the source and issues.
  assert.ok(view.find({ text: 'OAH v' + VERSION }))
  for (const name of ['Website', 'Source', 'Issues']) assert.ok(view.find({ text: name }), name)
  // No header line field in Settings.
  assert.equal(view.find({ label: 'Status line header' }), null)
  await view.toggle({ label: 'Claude status line' })
  assert.equal(stored.console_statusline, true)
  assert.equal(view.valueOf({ label: 'Claude status line' }), true)
  assert.equal(view.find({ label: 'Status line header' }), null)
  assert.ok(view.find({ text: 'Claude status line: on' }))
  await view.select({ role: 'tablist' }, 'history')
  assert.equal(view.findAll({ text: /^resumed$/ }).length, 1)
  assert.ok(view.find({ text: /one@example.test → two@example.test/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('an account with a known pace shows about how long it lasts; history entries say why', async () => {
  const snap = snapshot()
  snap.seats[1]!.runwayMs = 8.4 * 60_000
  snap.history[0]!.why = 'one hit a usage limit; handed off to two (used 7 % of 5h, 18 % of the week)'
  const host = mockHost({ requests: { 'rotator.snapshot': () => snap, 'rotator.consoleLine': () => ({ installed: false, workspace: 'app' }) } })
  const view = await mount(panel, { host })
  // Only the account with a pace has the line.
  assert.equal(view.findAll({ text: /left at this pace/ }).length, 1)
  assert.ok(view.find({ text: 'About 8 min left at this pace' }))
  // Hours once it is long.
  await view.post('rotator.changed', { ...snap, seats: snap.seats.map((s, i) => (i === 1 ? { ...s, runwayMs: 5 * 3_600_000 } : s)) })
  assert.ok(view.find({ text: 'About 5 h left at this pace' }))
  await view.select({ role: 'tablist' }, 'history')
  assert.ok(view.find({ text: 'One hit a usage limit; handed off to two (used 7 % of 5h, 18 % of the week)' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('worker pushes keep the panel current; waiting sessions are called out', async () => {
  const cancelled: string[] = []
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snapshot(),
      'rotator.cancelWaiting': ({ terminalId }) => {
        cancelled.push(terminalId)
        return { ok: true as const }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.post('rotator.changed', snapshot({ waiting: [{ terminalId: 't1', workspaceId: 'w1', agent: 'claude', wakeAt: NOW + 600_000 }] }))
  assert.ok(view.find({ text: /Waiting for a limit to reset/ }))
  assert.ok(view.find({ text: /Claude session resumes/ }))
  // Paused: nothing resumes by itself, so no time is shown as if it would.
  await view.post('rotator.changed', snapshot({ paused: true, waiting: [{ terminalId: 't1', workspaceId: 'w1', agent: 'claude', wakeAt: NOW + 600_000 }] }))
  assert.ok(view.find({ text: /Claude session waits\. Automatic hand-off is paused/ }))
  assert.equal(view.findAll({ text: /session resumes/ }).length, 0)
  // A move that waits for unsent text says so instead of a time.
  await view.post('rotator.changed', snapshot({ waiting: [{ terminalId: 't1', workspaceId: 'w1', agent: 'claude', wakeAt: NOW, draftAt: NOW, reason: 'rate_limit' }] }))
  assert.ok(view.find({ text: /Claude session hands off once the text typed in it is sent or cleared/ }))
  assert.equal(view.findAll({ text: /session resumes/ }).length, 0)
  assert.ok(view.find({ text: /Waiting to hand off/ }))
  assert.equal(view.findAll({ text: /Waiting for a limit to reset/ }).length, 0)
  // The session on screen, asked about, then given text that cannot go along: the line says what
  // keeps it, not the question or a countdown that cannot end in a hand-off.
  await view.post('rotator.changed', snapshot({ waiting: [{ terminalId: 't1', workspaceId: 'w1', agent: 'claude', wakeAt: NOW, activeSince: NOW, asked: true, countdownFrom: NOW, countdownUntil: NOW + 60_000, draftAt: NOW, reason: 'rate_limit' }] }))
  assert.ok(view.find({ text: /Claude session hands off once the text typed in it is sent or cleared/ }))
  assert.equal(view.findAll({ text: /Hand it off to another account now\?/ }).length, 0)
  assert.equal(view.findAll({ text: /session on screen hands off/ }).length, 0)
  assert.ok(view.find({ text: "Don't hand off" }))
  // A hand-off that failed and is tried again with another account is not shown as a wait for a reset.
  await view.post('rotator.changed', snapshot({ waiting: [{ terminalId: 't1', workspaceId: 'w1', agent: 'claude', wakeAt: NOW, reason: 'rate_limit', failures: 1 }] }))
  assert.ok(view.find({ text: /Claude session hands off in a moment, to another account/ }))
  assert.ok(view.find({ text: /Waiting to hand off/ }))
  assert.equal(view.findAll({ text: /session resumes/ }).length, 0)
  // Queued messages are said as that: nobody is typing them.
  await view.post('rotator.changed', snapshot({ waiting: [{ terminalId: 't1', workspaceId: 'w1', agent: 'claude', wakeAt: NOW, draftAt: NOW, queued: true, reason: 'rate_limit' }] }))
  assert.ok(view.find({ text: /Claude session hands off once its queued messages are sent or cleared/ }))
  assert.equal(view.findAll({ text: /text typed in it/ }).length, 0)
  // Held because Orca could not be asked about the pane: not said as text the user typed.
  await view.post('rotator.changed', snapshot({ paused: true, waiting: [{ terminalId: 't1', workspaceId: 'w1', agent: 'claude', wakeAt: NOW, draftAt: NOW, unchecked: true, reason: 'rate_limit' }] }))
  assert.ok(view.find({ text: /Automatic hand-off is paused/ }))
  await view.post('rotator.changed', snapshot({ waiting: [{ terminalId: 't1', workspaceId: 'w1', agent: 'claude', wakeAt: NOW, draftAt: NOW, unchecked: true, reason: 'rate_limit' }] }))
  assert.ok(view.find({ text: /Claude session hands off once Orca can say that it is between turns with an empty input box/ }))
  assert.equal(view.findAll({ text: /text typed in it/ }).length, 0)
  await view.press({ text: 'Cancel' })
  assert.deepEqual(cancelled, ['t1'])
  await view.post('rotator.changed', snapshot({ paused: true }))
  assert.equal(view.valueOf({ label: 'OAH (Orca Auto Hand-off) v0.26.8' }), false)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('empty and error states', async () => {
  const host = mockHost({ requests: { 'rotator.snapshot': () => snapshot({ seats: [], history: [], error: 'orca account list failed: not running' }) } })
  const view = await mount(panel, { host })
  const summary = view.summary().join('\n')
  assert.match(summary, /Cannot read accounts/)
  assert.match(summary, /No accounts/)
  assert.equal(view.find({ type: 'EmptyState' })?.props.description, 'Manage sign-ins in Orca Settings → AI Provider Accounts.')
  await view.unmount()
})

test('each service with more than one account has its own auto hand-off toggle', async () => {
  const calls: { provider: string; enabled: boolean }[] = []
  const base = snapshot()
  const twoCodex: Snapshot = {
    ...base,
    seats: [...base.seats, { key: 'codex:x2', provider: 'codex', accountId: 'x2', label: 'spare@example.test', active: false, usage: { known: false } }]
  }
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => twoCodex,
      'rotator.setService': ({ provider, enabled }) => {
        calls.push({ provider, enabled })
        return { services: { claude: true, codex: enabled, antigravity: true } }
      }
    }
  })
  const view = await mount(panel, { host })
  assert.equal(view.valueOf({ testId: 'auto-claude' }), true)
  await view.toggle({ testId: 'auto-codex' })
  assert.deepEqual(calls, [{ provider: 'codex', enabled: false }])
  assert.equal(view.valueOf({ testId: 'auto-codex' }), false)
  assert.equal(view.valueOf({ testId: 'auto-claude' }), true)
  assert.ok(view.find({ text: /Codex: automatic hand-off off/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('services keep Orca’s order, except the one the user is working with comes first', async () => {
  const snap = snapshot({ focused: 'codex' })
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snap,
      'rotator.consoleLine': () => ({ installed: false })
    }
  })
  const view = await mount(panel, { host })
  assert.deepEqual(view.findAll({ text: /^(CLAUDE|CODEX)$/ }).map((n) => n.text), ['CODEX', 'CLAUDE'])
  assert.deepEqual(formatStatus(snap, 'test', NOW).match(/\S+@example\.test/g), ['plus@example.test', 'two@example.test', 'one@example.test'])
  assert.deepEqual([...renderStatusFile(snap, '', NOW).matchAll(/^seat\t([^\t]+\t[^\t]+)/gm)].map((m) => m[1]), ['codex\tx1', 'claude\tc2', 'claude\tc1'])
  // ...and is marked as the one behind the current terminal.
  assert.equal(view.findAll({ text: /on screen/ }).length, 1)
})

test('accounts in a service block: in use first, then by headroom, drained and limited last', async () => {
  const host = mockHost({
    requests: {
      'rotator.snapshot': () =>
        snapshot({
          seats: [
            { key: 'claude:a', provider: 'claude', accountId: 'a', label: 'drained@example.test', active: false, usage: { known: true, session: { usedPercent: 95, resetsAt: NOW + 3_600_000 } } },
            { key: 'claude:b', provider: 'claude', accountId: 'b', label: 'half@example.test', active: false, usage: { known: true, session: { usedPercent: 50, resetsAt: NOW + 3_600_000 } } },
            { key: 'claude:c', provider: 'claude', accountId: 'c', label: 'idle@example.test', active: false, usage: { known: false } },
            { key: 'claude:d', provider: 'claude', accountId: 'd', label: 'limited@example.test', active: false, usage: { known: true, session: { usedPercent: 20, resetsAt: NOW + 3_600_000 } }, cooldownUntil: NOW + 3_600_000, cooldownReason: 'rate_limit' },
            { key: 'claude:e', provider: 'claude', accountId: 'e', label: 'fresh@example.test', active: false, usage: { known: true, session: { usedPercent: 2, resetsAt: NOW + 3_600_000 } } },
            { key: 'claude:f', provider: 'claude', accountId: 'f', label: 'active@example.test', active: true, usage: { known: true, session: { usedPercent: 80, resetsAt: NOW + 3_600_000 } } }
          ]
        }),
      'rotator.consoleLine': () => ({ installed: false })
    }
  })
  const view = await mount(panel, { host })
  assert.deepEqual(
    view.findAll({ text: /@example\.test$/ }).map((n) => n.text),
    ['active@example.test', 'fresh@example.test', 'half@example.test', 'idle@example.test', 'limited@example.test', 'drained@example.test']
  )
})

test('the Settings tab: the basic choices first, the rest folded away under Advanced; changes go through the worker', async () => {
  let stored: Record<string, string | number | boolean> = {
    pick: 'smart', timing: 'early', when_all_used: 'wait', active_terminal: 'careful', early_minutes: 10, early_percent_left: 0, idle_minutes: 15,
    restore_unsent_text: true, auto_message: 'Continue.'
  }
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snapshot({ mode: 'smart' }),
      'rotator.consoleLine': () => ({ installed: false }),
      'rotator.settings': ({ key, value }: { key?: string; value?: string | number | boolean }) => {
        if (key !== undefined && value !== undefined) stored = { ...stored, [key]: value }
        return stored
      }
    }
  })
  const view = await mount(panel, { host })
  // The badge says what automatic hand-off is doing now.
  assert.ok(view.find({ text: 'Early hand-offs on' }))
  await view.select({ label: 'View' }, 'settings')
  assert.equal(view.valueOf({ label: 'Pick the next account' }), 'smart')
  assert.equal(view.valueOf({ label: 'When to hand off' }), 'early')
  assert.ok(view.find({ text: /Picks the account with the most room/ }))
  assert.ok(view.find({ type: 'Collapsible' }))
  await view.select({ label: 'When to hand off' }, 'at-limit')
  assert.equal(stored.timing, 'at-limit')
  assert.ok(view.find({ text: "When to hand off: At limit" }))
  // Advanced is folded away until opened. A number there is greyed out, with why, while it does
  // not apply, and saved on Enter.
  assert.equal(view.findAll({ text: "Only used when When to hand off is Early when away." }).length, 0)
  await view.toggle({ type: 'Collapsible' })
  assert.ok(view.findAll({ text: "Only used when When to hand off is Early when away." }).length >= 1)
  await view.select({ label: 'When to hand off' }, 'early')
  await view.type({ label: 'Hand off this long before running out (min)' }, '20', { replace: true, submit: true })
  assert.equal(stored.early_minutes, 20)
  await view.toggle({ label: 'Put unsent text back after a hand-off' })
  assert.equal(stored.restore_unsent_text, false)
  // A change made on Orca's Settings page shows up here.
  await view.post('rotator.settings', { ...stored, pick: 'my-order' } as never)
  assert.equal(view.valueOf({ label: 'Pick the next account' }), 'my-order')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test("Orca's order: the active account first, the others in the order in the snapshot, without OAH reorder controls", async () => {
  const base = snapshot()
  const third = { ...base.seats[1]!, key: 'claude:c3', accountId: 'c3', label: 'three@example.test', active: false }
  // c2 is the active account; Orca lists it second.
  const snap = snapshot({ mode: 'my-order', seats: [...base.seats, third], order: { claude: ['claude:c3', 'claude:c2', 'claude:c1'] } })
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snap,
      'rotator.consoleLine': () => ({ installed: false }),
    }
  })
  const view = await mount(panel, { host })
  const names = view.findAll({ text: /^(one|two|three)@example\.test$/ }).map((n) => n.text)
  assert.deepEqual(names, ['two@example.test', 'three@example.test', 'one@example.test'])
  assert.deepEqual(formatStatus(snap, 'test', NOW).match(/(?:one|two|three)@example\.test/g), names)
  assert.deepEqual([...renderStatusFile(snap, '', NOW).matchAll(/^seat\tclaude\t([^\t]+)/gm)].map((m) => m[1]), ['c2', 'c3', 'c1'])
  // The session on screen runs on another account than new sessions start on: that one leads.
  const moved = { ...snap, seats: snap.seats.map((s) => (s.key === 'claude:c1' ? { ...s, inUse: true } : s)) }
  assert.deepEqual([...renderStatusFile(moved, '', NOW).matchAll(/^seat\tclaude\t([^\t]+)/gm)].map((m) => m[1]), ['c1', 'c2', 'c3'])
  assert.equal(view.findAll({ label: /Move up/ }).length, 0)
  await view.unmount()
})

test('beside the switch, what automatic hand-off is doing now, in words and colour: green while early hand-offs are on or wait for you to step away, quiet at limit only, amber when paused', async () => {
  const host = mockHost({ requests: { 'rotator.snapshot': () => snapshot({ mode: 'smart' }), 'rotator.consoleLine': () => ({ installed: false }) } })
  const view = await mount(panel, { host })
  const state = () => view.find({ text: /^(Early hand-offs on|Early once you step away|At limit only|Paused)$/ })
  assert.equal(state()?.text, 'Early hand-offs on')
  assert.equal(state()?.props.tone, 'success')
  assert.equal(view.valueOf({ label: 'OAH (Orca Auto Hand-off) v0.26.8' }), true)
  await view.post('rotator.changed', snapshot({ mode: 'smart', userHere: true }))
  assert.equal(state()?.text, 'Early once you step away')
  assert.equal(state()?.props.tone, 'success')
  await view.post('rotator.changed', snapshot({ mode: 'my-order', atLimitOnly: true }))
  assert.equal(state()?.text, 'At limit only')
  assert.equal(state()?.props.tone, 'neutral')
  await view.post('rotator.changed', snapshot({ mode: 'smart', paused: true }))
  assert.equal(state()?.text, 'Paused')
  assert.equal(state()?.props.tone, 'warning')
  assert.equal(view.valueOf({ label: 'OAH (Orca Auto Hand-off) v0.26.8' }), false)
  // The first line is named as the panel is in Orca's sidebar; refresh beside the state.
  assert.ok(view.find({ label: 'OAH (Orca Auto Hand-off) v0.26.8' }))
  assert.ok(view.find({ label: 'Refresh usage' }))
  await view.unmount()
})
test('History uses the whole tab (no box of its own) and offers no way to clear it', async () => {
  const host = mockHost({ requests: { 'rotator.snapshot': () => snapshot(), 'rotator.consoleLine': () => ({ installed: false }) } })
  const view = await mount(panel, { host })
  await view.select({ label: 'View' }, 'history')
  assert.ok(view.find({ text: 'Last 7 days · 1 entry' }))
  assert.equal(view.find({ text: 'Clear' }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('"Ask me first": the panel asks whether to hand off the session on screen; Hand off now and Not now go to the worker', async () => {
  const calls: string[] = []
  const asked = { terminalId: 't1', workspaceId: 'w1', agent: 'claude' as const, wakeAt: NOW, activeSince: NOW, asked: true, countdownFrom: NOW, countdownUntil: NOW + 60_000, reason: 'rate_limit' as const }
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snapshot({ waiting: [asked] }),
      'rotator.consoleLine': () => ({ installed: false }),
      'rotator.handoffNow': () => {
        calls.push('now')
        return { ok: true }
      },
      'rotator.declineHandoff': () => {
        calls.push('decline')
        return { ok: true }
      }
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Claude hit its limit in the session on screen. Hand it off to another account now?' }))
  await view.press({ text: 'Not now' })
  await view.press({ text: 'Hand off now' })
  assert.deepEqual(calls, ['decline', 'now'])
  // Answered Not now: no question any more, the usual waiting line with Hand off now.
  await view.post('rotator.changed', snapshot({ waiting: [{ ...asked, declined: true, countdownUntil: undefined, countdownFrom: undefined }] }) as never)
  assert.equal(view.find({ text: 'Not now' }), null)
  assert.ok(view.find({ text: 'Hand off now' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a drained account is not counted as ready', async () => {
  const seats: Snapshot['seats'] = [
    { key: 'antigravity:system', provider: 'antigravity', accountId: 'system', label: 'system', active: true, usage: { known: true, session: { usedPercent: 0, resetsAt: NOW + 3_600_000 }, weekly: { usedPercent: 94, resetsAt: NOW + 86_400_000 } } },
    ...snapshot().seats.filter((s) => s.provider === 'claude')
  ]
  const host = mockHost({ requests: { 'rotator.snapshot': () => snapshot({ seats }), 'rotator.consoleLine': () => ({ installed: false }) } })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '0 of 1 ready · 1 drained' }))
  assert.ok(view.find({ text: '1 of 2 ready · 1 limited' }))
  await view.unmount()
})

test('a service with a single account shows no auto hand-off toggle', async () => {
  const host = mockHost({ requests: { 'rotator.snapshot': () => snapshot(), 'rotator.consoleLine': () => ({ installed: false }) } })
  const view = await mount(panel, { host })
  // The fixture's Codex has one account; Claude has two.
  assert.ok(view.find({ testId: 'auto-claude' }))
  assert.ok(!view.find({ testId: 'auto-codex' }))
  assert.ok(view.find({ text: 'plus@example.test' }))
})

test('"Early hand off" is offered only in the block of the focused terminal\'s service', async () => {
  const codex: Snapshot['seats'] = [
    { key: 'codex:x1', provider: 'codex', accountId: 'x1', label: 'plus@example.test', active: true, usage: { known: false } },
    { key: 'codex:x2', provider: 'codex', accountId: 'x2', label: 'pro@example.test', active: false, usage: { known: false } }
  ]
  const claude: Snapshot['seats'] = [
    { key: 'claude:a', provider: 'claude', accountId: 'a', label: 'inuse@example.test', active: true, usage: { known: true, session: { usedPercent: 50, resetsAt: NOW + 3_600_000 } } },
    { key: 'claude:b', provider: 'claude', accountId: 'b', label: 'spare@example.test', active: false, usage: { known: true, session: { usedPercent: 5, resetsAt: NOW + 3_600_000 } } }
  ]
  const seats = [...claude, ...codex]
  const host = mockHost({ requests: { 'rotator.snapshot': () => snapshot({ seats }), 'rotator.consoleLine': () => ({ installed: false }) } })
  const view = await mount(panel, { host })
  // Claude is focused: its standby has the button, Codex's standby has none.
  assert.equal(view.findAll({ text: 'Early hand off' }).length, 1)
  await view.post('rotator.changed', snapshot({ seats, focused: 'codex' }))
  assert.equal(view.findAll({ text: 'Early hand off' }).length, 1)
  await view.post('rotator.changed', snapshot({ seats, focused: undefined }))
  assert.equal(view.findAll({ text: 'Early hand off' }).length, 0)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('the account the session on screen runs on reads "active"; where new sessions start, when another, reads "new sessions"', async () => {
  const seats: Snapshot['seats'] = [
    { key: 'claude:a', provider: 'claude', accountId: 'a', label: 'selected@example.test', active: true, usage: { known: true, session: { usedPercent: 5, resetsAt: NOW + 3_600_000 } } },
    { key: 'claude:b', provider: 'claude', accountId: 'b', label: 'onscreen@example.test', active: false, inUse: true, usage: { known: true, session: { usedPercent: 40, resetsAt: NOW + 3_600_000 } } }
  ]
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snapshot({ seats, focused: 'claude' }),
      'rotator.consoleLine': () => ({ installed: false })
    }
  })
  const view = await mount(panel, { host })
  assert.equal(view.findAll({ text: '· active' }).length, 1)
  assert.equal(view.findAll({ text: '· new sessions' }).length, 1)
  // The session on screen is on `onscreen@example.test`, so `selected@example.test` ("new sessions")
  // still offers Early hand off to move the session on screen onto it.
  assert.equal(view.findAll({ text: 'Early hand off' }).length, 1)
})

test('a standby offers "Early hand off", asks first in plain words; automatic hand-off stays on', async () => {
  const calls: string[] = []
  let auto = true
  const seats: Snapshot['seats'] = [
    { key: 'claude:a', provider: 'claude', accountId: 'a', label: 'inuse@example.test', active: true, usage: { known: true, session: { usedPercent: 50, resetsAt: NOW + 3_600_000 } } },
    { key: 'claude:b', provider: 'claude', accountId: 'b', label: 'spare@example.test', active: false, usage: { known: true, session: { usedPercent: 5, resetsAt: NOW + 3_600_000 } } }
  ]
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snapshot({ seats, services: { claude: auto, codex: true, antigravity: true } }),
      'rotator.consoleLine': () => ({ installed: false }),
      'rotator.switchTo': ({ target: { seatKey } }) => {
        calls.push(`switch ${seatKey}`)
        return { message: 'Claude: new sessions start on spare@example.test' }
      }
    }
  })
  const view = await mount(panel, { host })
  // Only the standby can be chosen; the account in use has no such button.
  assert.equal(view.findAll({ text: 'Early hand off' }).length, 1)
  assert.ok(!view.find({ text: /Early hand off Claude to spare@example.test/ }))
  assert.ok(!view.find({ text: /Automatic hand-off for Claude is off/ }))
  await view.press({ text: 'Early hand off' })
  assert.ok(view.find({ text: 'Early hand off Claude to spare@example.test?' }))
  assert.ok(view.find({ text: 'New Claude sessions start here, and the session on screen moves if it is between turns. Automatic hand-off stays on and may move sessions again by its usual rules.' }))
  // While it asks, the button gives way to the question.
  assert.equal(view.findAll({ text: 'Early hand off' }).length, 0)
  // Cancel backs out without switching.
  await view.press({ text: 'Cancel' })
  assert.ok(!view.find({ text: /Early hand off Claude to spare@example.test/ }))
  assert.deepEqual(calls, [])
  await view.press({ text: 'Early hand off' })
  await view.press({ text: 'Yes, hand off' })
  assert.deepEqual(calls, ['switch claude:b'])
  assert.ok(view.find({ text: /new sessions start on/ }))
  // Automatic hand-off stays on.
  assert.ok(!view.find({ text: /Automatic hand-off for Claude is off/ }))
  assert.equal(view.valueOf({ testId: 'auto-claude' }), true)
})

test('"Yes, hand off" on a session with unsent text asks once more, with the text; only "Hand off anyway" gives it up', async () => {
  const LONG = `please also update the docs ${'and the changelog '.repeat(8)}`.trim()
  const calls: unknown[] = []
  let shown = { terminalId: 't1', text: 'keep going' }
  let auto = true
  const seats: Snapshot['seats'] = [
    { key: 'claude:a', provider: 'claude', accountId: 'a', label: 'inuse@example.test', active: true, usage: { known: true, session: { usedPercent: 50, resetsAt: NOW + 3_600_000 } } },
    { key: 'claude:b', provider: 'claude', accountId: 'b', label: 'spare@example.test', active: false, usage: { known: true, session: { usedPercent: 5, resetsAt: NOW + 3_600_000 } } }
  ]
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snapshot({ seats, services: { claude: auto, codex: true, antigravity: true } }),
      'rotator.consoleLine': () => ({ installed: false }),
      'rotator.switchTo': (input) => {
        calls.push(input)
        // The worker moves only over exactly the text that was accepted.
        if (input.acceptDraft !== true || input.draft?.text !== shown.text) return { message: 'Claude: this session has unsent text that cannot go along; nothing was handed off', draft: shown }
        auto = false
        return { message: 'Claude: new sessions start on spare@example.test; this session was handed off' }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.press({ text: 'Early hand off' })
  await view.press({ text: 'Yes, hand off' })
  assert.deepEqual(calls, [{ target: { seatKey: 'claude:b' } }])
  // The second confirmation, in the same block, with the text.
  assert.ok(view.find({ text: 'This session shows unsent text that cannot go along: “keep going”.' }))
  assert.ok(view.find({ text: 'Hand off anyway? The text would be lost.' }))
  assert.ok(view.find({ text: 'Hand off anyway' }))
  assert.ok(!view.find({ text: 'Yes, hand off' }))
  assert.ok(!view.find({ text: /nothing was handed off/ }))
  // Cancel does nothing: no further request, and the button is back.
  await view.press({ text: 'Cancel' })
  assert.equal(calls.length, 1)
  assert.ok(!view.find({ text: /This session shows unsent text/ }))
  assert.ok(view.find({ text: 'Early hand off' }))
  assert.equal(view.valueOf({ testId: 'auto-claude' }), true)
  // Again; the text changes before "Hand off anyway": the worker asks again, the panel shows the new
  // text (cut to 80 characters), and nothing has moved.
  await view.press({ text: 'Early hand off' })
  await view.press({ text: 'Yes, hand off' })
  shown = { terminalId: 't1', text: LONG }
  await view.press({ text: 'Hand off anyway' })
  assert.deepEqual(calls.at(-1), { target: { seatKey: 'claude:b' }, acceptDraft: true, draft: { terminalId: 't1', text: 'keep going' } })
  assert.ok(view.find({ text: `This session shows unsent text that cannot go along: “${LONG.slice(0, 80)}…”.` }))
  assert.ok(!view.find({ text: /this session was handed off/ }))
  // "Hand off anyway" sends the explicit acceptance with the whole text it showed.
  await view.press({ text: 'Hand off anyway' })
  assert.deepEqual(calls.at(-1), { target: { seatKey: 'claude:b' }, acceptDraft: true, draft: { terminalId: 't1', text: LONG } })
  assert.equal(calls.length, 4)
  assert.ok(view.find({ text: /this session was handed off/ }))
  assert.ok(!view.find({ text: /This session shows unsent text/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('the question about unsent text is dropped when the focus moves to a project on another server', async () => {
  // A paired server lists other accounts under the same keys: an answer there would be about an
  // account and a session the question never named.
  const calls: unknown[] = []
  const seats: Snapshot['seats'] = [
    { key: 'claude:a', provider: 'claude', accountId: 'a', label: 'inuse@example.test', active: true, usage: { known: true, session: { usedPercent: 50, resetsAt: NOW + 3_600_000 } } },
    { key: 'claude:b', provider: 'claude', accountId: 'b', label: 'spare@example.test', active: false, usage: { known: true, session: { usedPercent: 5, resetsAt: NOW + 3_600_000 } } }
  ]
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snapshot({ seats }),
      'rotator.consoleLine': () => ({ installed: false }),
      'rotator.switchTo': (input) => {
        calls.push(input)
        return { message: 'Claude: this session has unsent text that cannot go along; nothing was handed off', draft: { terminalId: 't1', text: 'keep going' } }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.press({ text: 'Early hand off' })
  await view.press({ text: 'Yes, hand off' })
  assert.ok(view.find({ text: 'Hand off anyway' }))
  await view.post('rotator.changed', snapshot({ server: 'ssh:studio', seats: seats.map((s) => ({ ...s, label: `remote-${s.label}` })) }))
  assert.ok(!view.find({ text: 'Hand off anyway' }))
  assert.ok(!view.find({ text: /This session shows unsent text/ }))
  assert.ok(view.find({ text: 'Early hand off' }))
  // Back on this computer it is not there again either.
  await view.post('rotator.changed', snapshot({ seats }))
  assert.ok(!view.find({ text: 'Hand off anyway' }))
  assert.equal(calls.length, 1)
  await view.unmount()
})

test('a project on an SSH target: the panel says Orca manages no accounts there', async () => {
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snapshot({ sshHost: 'build-box' }),
      'rotator.consoleLine': () => ({ installed: false })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: /SSH target build-box/ }))
  assert.ok(view.find({ text: /Orca manages no accounts there/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

const twoClaude: Snapshot['seats'] = [
  { key: 'claude:a', provider: 'claude', accountId: 'a', label: 'inuse@example.test', active: true, usage: { known: true, session: { usedPercent: 50, resetsAt: NOW + 3_600_000 } } },
  { key: 'claude:b', provider: 'claude', accountId: 'b', label: 'spare@example.test', active: false, usage: { known: true, session: { usedPercent: 5, resetsAt: NOW + 3_600_000 } } }
]

test('"Yes, hand off" that worked says so even when the list cannot be read again; only a switch that failed says Failed', async () => {
  let reads = 0
  let refuse = false
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => {
        // The first read draws the panel; every later one fails.
        if (reads++ > 0) throw new Error('worker restarting')
        return snapshot({ seats: twoClaude })
      },
      'rotator.consoleLine': () => ({ installed: false, workspace: 'app' }),
      'rotator.switchTo': () => {
        if (refuse) throw new Error('orca account select failed')
        return { message: 'Claude: new sessions start on spare@example.test; this session was handed off' }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.press({ text: 'Early hand off' })
  await view.press({ text: 'Yes, hand off' })
  assert.equal(reads, 2)
  // The switch's own result, then the reload problem, calmly and apart from it.
  assert.ok(view.find({ text: "Claude: new sessions start on spare@example.test; this session was handed off. Couldn't refresh the list; it updates shortly." }))
  assert.equal(view.findAll({ text: /Failed/ }).length, 0)
  assert.equal(view.findAll({ text: /worker restarting/ }).length, 0)
  // The controls work again.
  assert.equal(view.find({ text: 'Early hand off' })?.disabled, false)
  // A switch that itself failed is still reported as failed, with its own error.
  refuse = true
  await view.press({ text: 'Early hand off' })
  await view.press({ text: 'Yes, hand off' })
  assert.ok(view.find({ text: 'Failed: orca account select failed' }))
  assert.equal(view.findAll({ text: /Couldn't refresh/ }).length, 0)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a first read that fails is not an unhandled error: the worker\u2019s next push fills the panel', async () => {
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => {
        throw new Error('worker restarting')
      },
      'rotator.settings': () => ({ console_statusline: true })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: /Couldn't load accounts/ }))
  await view.post('rotator.changed', snapshot())
  assert.ok(view.find({ text: 'one@example.test' }))
  await view.select({ role: 'tablist' }, 'settings')
  assert.equal(view.valueOf({ label: 'Claude status line' }), true)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('"Yes, hand off" gives the worker longer than the 30 s a request gets by default: moving the pane waits for the resumed session', async () => {
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snapshot({ seats: twoClaude }),
      'rotator.consoleLine': () => ({ installed: false, workspace: 'app' }),
      'rotator.switchTo': () => ({ message: 'Claude: new sessions start on spare@example.test; this session was handed off' })
    }
  })
  const view = await mount(panel, { host })
  await view.press({ text: 'Early hand off' })
  await view.press({ text: 'Yes, hand off' })
  const call = (host.callsOf('plugin.request') as { name: string; timeoutMs?: number }[]).find((c) => c.name === 'rotator.switchTo')
  // The worker closes the pane (up to 10 s) and waits for the resumed session (up to 60 s) before
  // it answers; a request that timed out would read as a failed switch that in fact worked.
  assert.ok((call?.timeoutMs ?? 30_000) >= 90_000, `timeoutMs ${call?.timeoutMs}`)
  assert.ok(view.find({ text: /this session was handed off/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

/** Holds the panel's own poll timers (>= 1 s) so tests can fire them one at a time while leaving other timers real. */
async function withPollTimers(
  run: (timers: { held: { fn: () => void; ms: number }[]; settle: () => Promise<void>; fire: () => Promise<number> }) => Promise<void>
): Promise<void> {
  const g = globalThis as unknown as { setTimeout: (fn: () => void, ms?: number) => unknown }
  const real = g.setTimeout
  const held: { fn: () => void; ms: number }[] = []
  g.setTimeout = (fn, ms) => {
    if (typeof ms === 'number' && ms >= 1_000 && /[\\/]panel\.tsx/.test(new Error().stack ?? '')) {
      held.push({ fn, ms })
      return { unref() {} }
    }
    return real(fn, ms)
  }
  const settle = () => new Promise<void>((resolve) => real(resolve, 5))
  /** Fires the one timer the poll holds and returns how long it had asked to wait. */
  const fire = async () => {
    assert.equal(held.length, 1, `timers held: ${held.map((h) => h.ms).join(',')}`)
    const { fn, ms } = held.shift()!
    fn()
    await settle()
    return ms
  }
  try {
    await run({ held, settle, fire })
  } finally {
    g.setTimeout = real
  }
}

test('the focus poll asks every second, and again only after its answer; it follows a change of tab', async () => {
  await withPollTimers(async ({ held, settle, fire }) => {
    let asked = 0
    let answer: (focused: 'claude' | 'codex') => void = () => undefined
    const host = mockHost({
      requests: {
        'rotator.snapshot': () => snapshot({ focused: 'claude' }),
        'rotator.consoleLine': () => ({ installed: false, workspace: 'app' }),
        'rotator.focus': () => {
          asked++
          return new Promise<{ focused: 'claude' | 'codex' }>((resolve) => {
            answer = (focused) => resolve({ focused })
          })
        }
      }
    })
    const view = await mount(panel, { host })
    assert.equal(await fire(), 1_000)
    assert.equal(asked, 1)
    // The worker has not answered (live: a CLI process per answer): nothing is asked meanwhile.
    assert.equal(held.length, 0)
    answer('claude')
    await settle()
    // Same tab as before: backs off up to 10 s.
    const waits: number[] = []
    for (let i = 0; i < 4; i++) {
      waits.push(await fire())
      answer('claude')
      await settle()
    }
    assert.deepEqual(waits, [2_000, 4_000, 8_000, 10_000])
    assert.equal(asked, 5)
    // The user switched to a Codex tab: the panel follows, and asks quickly again.
    assert.equal(await fire(), 10_000)
    answer('codex')
    await settle()
    await view.settled()
    assert.deepEqual(view.findAll({ text: /^(CLAUDE|CODEX)$/ }).map((n) => n.text), ['CODEX', 'CLAUDE'])
    assert.equal(await fire(), 1_000)
    // Closing the panel ends the poll, also when an answer is still on its way.
    await view.unmount()
    answer('codex')
    await settle()
    assert.equal(held.length, 0)
    assert.equal(asked, 7)
    assert.deepEqual(view.errors, [])
  })
})

test('focus poll caps backoff at 3 s while waiting for Orca account switching setup and resets when unlocked', async () => {
  await withPollTimers(async ({ settle, fire }) => {
    let answer: () => void = () => undefined
    const host = mockHost({
      requests: {
        'rotator.snapshot': () => snapshot({ focused: 'claude', held: 'orca-account-switching' }),
        'rotator.consoleLine': () => ({ installed: false, workspace: 'app' }),
        'rotator.focus': () =>
          new Promise<{ focused: 'claude' }>((resolve) => {
            answer = () => resolve({ focused: 'claude' })
          })
      }
    })
    const view = await mount(panel, { host })
    assert.equal(await fire(), 1_000)
    answer()
    await settle()
    assert.equal(await fire(), 2_000)
    answer()
    await settle()
    assert.equal(await fire(), 3_000)
    answer()
    await settle()
    assert.equal(await fire(), 3_000)
    // Unlocking during focus poll resets backoff to 1 s.
    const posted = view.post('rotator.changed', snapshot({ focused: 'claude' }))
    answer()
    await posted
    await settle()
    assert.equal(await fire(), 1_000)
    answer()
    await settle()
    await view.unmount()
    assert.deepEqual(view.errors, [])
  })
})

test('panel highlights all supported Orca providers and removes on-screen marker and accent border when tab is unsupported', async () => {
  const allSeats: Snapshot['seats'] = [
    { key: 'claude:c1', provider: 'claude', accountId: 'c1', label: 'c1@example.test', active: true, usage: { known: true, session: { usedPercent: 10, resetsAt: null } } },
    { key: 'codex:x1', provider: 'codex', accountId: 'x1', label: 'x1@example.test', active: true, usage: { known: true, session: { usedPercent: 10, resetsAt: null } } },
    { key: 'antigravity:a1', provider: 'antigravity', accountId: 'a1', label: 'a1@example.test', active: true, usage: { known: true, session: { usedPercent: 10, resetsAt: null } } },
  ]
  const accentBoxes = (view: Awaited<ReturnType<typeof mount>>) =>
    drawn(view.tree()).filter((n) => n.type === 'Box' && n.props.border === 'accent')
  await withPollTimers(async ({ fire }) => {
    let nextFocus: { focused?: 'claude' | 'codex' | 'antigravity' } = { focused: 'claude' }
    const host = mockHost({
      requests: {
        'rotator.snapshot': () => snapshot({ focused: 'claude', seats: allSeats }),
        'rotator.consoleLine': () => ({ installed: false }),
        'rotator.focus': () => nextFocus
      }
    })
    const view = await mount(panel, { host })
    const pollOnce = async () => {
      await fire()
      await view.settled()
    }
    // Initial: Claude is on screen and outlined in accent.
    assert.equal(view.findAll({ text: /on screen/ }).length, 1)
    assert.equal(accentBoxes(view).length, 1)
    assert.equal(view.findAll({ text: /^(CLAUDE|CODEX|ANTIGRAVITY)$/ })[0]?.text, 'CLAUDE')

    // Switch to unsupported tab: no "on screen" and no accent outer line.
    nextFocus = {}
    await pollOnce()
    assert.equal(view.findAll({ text: /on screen/ }).length, 0)
    assert.equal(accentBoxes(view).length, 0)

    // Switch through remaining supported Orca providers.
    for (const [provider, heading] of [
      ['antigravity', 'ANTIGRAVITY'],
      ['codex', 'CODEX']
    ] as const) {
      nextFocus = { focused: provider }
      await pollOnce()
      assert.equal(view.findAll({ text: /on screen/ }).length, 1, provider)
      assert.equal(accentBoxes(view).length, 1, provider)
      assert.equal(view.findAll({ text: /^(CLAUDE|CODEX|ANTIGRAVITY)$/ })[0]?.text, heading, provider)
    }

    await view.unmount()
    assert.deepEqual(view.errors, [])
  })
})

test('History says reasons and results in words, and shows unsent text that could not be put back, to copy', async () => {
  const snap = snapshot({
    history: [
      { at: NOW - 120_000, provider: 'claude', reason: 'threshold', result: 'selected', from: 'claude:c1', to: 'claude:c2' },
      { at: NOW - 60_000, provider: 'claude', reason: 'rate_limit', result: 'failed', from: 'claude:c1', to: 'claude:c2', detail: 'session_not_found', unsent: 'fix the parser\nthen run the tests' }
    ]
  })
  snap.seats.push({ key: 'claude:c3', provider: 'claude', accountId: 'c3', label: 'three@example.test', active: false, usage: { known: false } })
  const host = mockHost({ requests: { 'rotator.snapshot': () => snap, 'rotator.consoleLine': () => ({ installed: false }) } })
  const view = await mount(panel, { host })
  // The cooling account says why in words, not as a code.
  assert.ok(view.find({ text: /^Limit reached/ }))
  assert.equal(view.findAll({ text: /rate_limit|Rate limit/ }).length, 0)
  // An account without usage numbers reads "no data", not "idle".
  assert.ok(view.find({ text: '· no data' }))
  await view.select({ label: 'View' }, 'history')
  assert.ok(view.find({ text: 'Claude · Limit reached' }))
  assert.ok(view.find({ text: 'Claude · Running low' }))
  assert.ok(view.find({ text: 'new sessions only' }))
  assert.ok(view.find({ text: 'failed' }))
  assert.equal(view.findAll({ text: /rate limit|threshold|selected/ }).length, 0)
  const code = view.find({ type: 'Code' })
  assert.match(code?.text ?? '', /^fix the parser\s+then run the tests$/)
  assert.equal(code?.props.block, true)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('History, empty: no hand-offs yet', async () => {
  const host = mockHost({ requests: { 'rotator.snapshot': () => snapshot({ history: [] }), 'rotator.consoleLine': () => ({ installed: false }) } })
  const view = await mount(panel, { host })
  await view.select({ label: 'View' }, 'history')
  assert.match(view.summary().join('\n'), /No hand-offs yet/)
  await view.unmount()
})

test('Hand off now that could not hand off shows why; paused, the question shows no countdown', async () => {
  const asked = { terminalId: 't1', workspaceId: 'w1', agent: 'claude' as const, wakeAt: NOW, activeSince: NOW, asked: true, countdownFrom: NOW, countdownUntil: NOW + 60_000, reason: 'rate_limit' as const }
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snapshot({ waiting: [asked] }),
      'rotator.consoleLine': () => ({ installed: false }),
      'rotator.handoffNow': () => ({ ok: true as const, message: 'No other Claude account has room.' })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: /If you do not answer, it hands off/ }))
  await view.press({ text: 'Hand off now' })
  assert.ok(view.find({ text: 'No other Claude account has room.' }))
  await view.post('rotator.changed', snapshot({ paused: true, waiting: [asked] }))
  assert.equal(view.findAll({ text: /If you do not answer, it hands off/ }).length, 0)
  assert.ok(view.find({ text: /Automatic hand-off is paused, so it waits until you turn it on/ }))
  await view.post('rotator.changed', snapshot({ services: { claude: false, codex: true, antigravity: true }, waiting: [asked] }))
  assert.ok(view.find({ text: /Automatic hand-off is off for Claude/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('"Yes, hand off" over queued messages says they would be lost, without quoting Claude’s hint', async () => {
  const seats: Snapshot['seats'] = [
    { key: 'claude:a', provider: 'claude', accountId: 'a', label: 'inuse@example.test', active: true, usage: { known: true, session: { usedPercent: 50, resetsAt: NOW + 3_600_000 } } },
    { key: 'claude:b', provider: 'claude', accountId: 'b', label: 'spare@example.test', active: false, usage: { known: true, session: { usedPercent: 5, resetsAt: NOW + 3_600_000 } } }
  ]
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snapshot({ seats }),
      'rotator.consoleLine': () => ({ installed: false }),
      'rotator.switchTo': () => ({ message: 'Claude: this session has queued messages that cannot go along; nothing was handed off', draft: { terminalId: 't1', text: 'Press up to edit queued messages', queued: true } })
    }
  })
  const view = await mount(panel, { host })
  await view.press({ text: 'Early hand off' })
  await view.press({ text: 'Yes, hand off' })
  assert.ok(view.find({ text: 'This session has queued messages that would be lost.' }))
  assert.equal(view.findAll({ text: /Press up to edit/ }).length, 0)
  assert.ok(view.find({ text: 'Hand off anyway' }))
  await view.unmount()
})

test('a snapshot with parts missing or of another version (the panel and the worker restart apart during an update) still draws', async () => {
  const partial = { paused: false, updatedAt: NOW, mode: 'custom', seats: [{ key: 'claude:c1', provider: 'claude', accountId: 'c1', label: 'one@example.test', active: true }, ...snapshot().seats.slice(1)] } as unknown as Snapshot
  const host = mockHost({ requests: { 'rotator.snapshot': () => partial, 'rotator.consoleLine': () => ({ installed: false }) } })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'two@example.test' }))
  assert.equal(view.find({ text: /undefined/ }), null)
  assert.ok(view.find({ text: 'Early hand-offs on' }))
  await view.post('rotator.changed', { paused: true } as never)
  assert.ok(view.find({ text: 'Paused' }))
  assert.match(view.summary().join('\n'), /No accounts/)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a question asked under "Ask me first" is not shown as one once Session on screen is set to something else', async () => {
  const asked = { terminalId: 't1', workspaceId: 'w1', agent: 'claude' as const, wakeAt: NOW, activeSince: NOW, asked: true, reason: 'rate_limit' as const }
  const host = mockHost({ requests: { 'rotator.snapshot': () => snapshot({ waiting: [asked], activeTerminal: 'ask' }), 'rotator.consoleLine': () => ({ installed: false }) } })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'If you do not answer, it waits while you are using Orca, then counts down.' }))
  await view.post('rotator.changed', snapshot({ waiting: [asked], activeTerminal: 'wait' }) as never)
  assert.equal(view.find({ text: /then counts down/ }), null)
  assert.ok(view.find({ text: /session on screen hands off when you switch to another tab$/ }))
  assert.ok(view.find({ text: 'Hand off now' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a service with a single account whose automatic hand-off was turned off elsewhere shows the switch, so it can be turned on again', async () => {
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snapshot({ services: { claude: true, codex: false, antigravity: true } }),
      'rotator.consoleLine': () => ({ installed: false })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ testId: 'auto-codex' }))
  assert.match(view.summary().join('\n'), /Automatic hand-off for Codex is off/)
  await view.unmount()
})

test('History: a session that went on where it was, on its own account, is not said to be "retried"', async () => {
  const host = mockHost({
    requests: {
      'rotator.snapshot': () =>
        snapshot({
          history: [
            { at: NOW - 120_000, provider: 'claude', reason: 'api_error', result: 'retried', terminalId: 't1', detail: 'attempt 1' },
            { at: NOW - 60_000, provider: 'claude', reason: 'reset', result: 'retried', from: 'claude:c1', to: 'claude:c1', terminalId: 't1', why: 'one has reset; the session continues there' }
          ]
        }),
      'rotator.consoleLine': () => ({ installed: false })
    }
  })
  const view = await mount(panel, { host })
  await view.select({ role: 'tablist' }, 'history')
  assert.equal(view.findAll({ text: /^same account$/ }).length, 1)
  // An API error retry keeps its word, and one account is not shown as going to itself.
  assert.equal(view.findAll({ text: /^retried$/ }).length, 1)
  assert.equal(view.findAll({ text: /→/ }).length, 0)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('while the settings are held (not read yet, or the upgrade not finished) the panel says why nothing is handed off, and shows no service as turned off; the Settings tab fills once Orca answers', async () => {
  const off = { claude: false, codex: false, antigravity: false }
  let readable = false
  const host = mockHost({
    requests: {
      'rotator.snapshot': () =>
        snapshot({ services: off, held: 'settings', mode: 'smart', waiting: [{ terminalId: 't9', workspaceId: 'w1', agent: 'claude', wakeAt: NOW + 600_000 }] }),
      'rotator.settings': () => {
        if (!readable) throw new Error('settings are not available')
        return { pick: 'smart', timing: 'at-limit', when_all_used: 'wait', active_terminal: 'ask' }
      },
      'rotator.consoleLine': () => ({ installed: false })
    }
  })
  const view = await mount(panel, { host })
  let text = view.summary().join('\n')
  assert.match(text, /Auto Hand-off is waiting for Orca's settings/)
  assert.ok(view.find({ text: /nothing is handed off or resumed automatically\. It tries again by itself/ }))
  // No badge saying early hand-offs are on while nothing is handed off.
  assert.ok(!view.find({ text: /Early hand-offs|Early once|At limit only/ }))
  // Nobody turned a service off: no switch shown as off, no "is off" callout, no "turn it on".
  assert.ok(!/Automatic hand-off for (Claude|Codex) is off/.test(text))
  assert.ok(!view.find({ testId: 'auto-claude' }) && !view.find({ testId: 'auto-codex' }))
  assert.ok(view.find({ text: /Claude session waits\. Auto Hand-off is waiting for Orca's settings, so it waits\./ }))
  assert.ok(!view.find({ text: /until you turn it on|Turn Automatic hand-off on/ }))
  // The Settings tab has no values yet, and does not show defaults in their place.
  await view.select({ role: 'tablist' }, 'settings')
  assert.ok(!view.find({ label: 'When to hand off' }))
  // The upgrade's words, then the hold ends: the callout goes, the switches are back, the tab fills.
  await view.post('rotator.changed', snapshot({ services: off, held: 'upgrade' }))
  assert.match(view.summary().join('\n'), /Auto Hand-off is finishing the upgrade/)
  await view.post('rotator.changed', snapshot({ services: off, held: 'orca-account-switching' }))
  assert.match(view.summary().join('\n'), /Orca account switching setup required/)
  assert.ok(view.find({ text: /Switch accounts automatically.*Account order and auto-switching/ }))
  readable = true
  await view.post('rotator.changed', snapshot({ mode: 'smart' }))
  await new Promise((resolve) => setTimeout(resolve, 5))
  text = view.summary().join('\n')
  assert.ok(view.find({ text: 'Early hand-offs on' }))
  assert.ok(!/waiting for Orca's settings|finishing the upgrade|setup required/.test(text))
  assert.equal(view.valueOf({ label: 'When to hand off' }), 'at-limit')
  await view.select({ role: 'tablist' }, 'accounts')
  assert.ok(view.find({ testId: 'auto-claude' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a hand-off on its way greys out only the hand-off controls; settings stay usable, and a failure reads as one', async () => {
  const seats: Snapshot['seats'] = [
    { key: 'claude:a', provider: 'claude', accountId: 'a', label: 'inuse@example.test', active: true, usage: { known: true, session: { usedPercent: 50, resetsAt: NOW + 3_600_000 } } },
    { key: 'claude:b', provider: 'claude', accountId: 'b', label: 'spare@example.test', active: false, usage: { known: true, session: { usedPercent: 5, resetsAt: NOW + 3_600_000 } } },
    { key: 'claude:c', provider: 'claude', accountId: 'c', label: 'third@example.test', active: false, usage: { known: true, session: { usedPercent: 9, resetsAt: NOW + 3_600_000 } } }
  ]
  let finish: (v: { message: string }) => void = () => undefined
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snapshot({ seats }),
      'rotator.consoleLine': () => ({ installed: false, workspace: 'app' }),
      'rotator.settings': () => ({ pick: 'smart', timing: 'early', when_all_used: 'wait', active_terminal: 'ask' }),
      'rotator.setExcluded': () => ({ ok: true as const }),
      'rotator.switchTo': () => new Promise((resolve) => (finish = resolve))
    }
  })
  const view = await mount(panel, { host })
  await view.press(view.findAll({ text: 'Early hand off' })[0]!)
  const pressed = view.press({ text: 'Yes, hand off' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  // The other standby's hand-off waits; the refresh does not.
  assert.equal(view.find({ text: 'Early hand off' })?.disabled, true)
  assert.equal(view.find({ label: 'Refresh usage' })?.disabled, false)
  finish({ message: 'Claude: new sessions start on spare@example.test' })
  await pressed
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a failed action is said in the danger tone; a setting says its result under itself, not at the top', async () => {
  let stored: Record<string, string | number | boolean> = { pick: 'smart', timing: 'early', when_all_used: 'wait', active_terminal: 'ask', early_minutes: 10 }
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snapshot({ mode: 'smart' }),
      'rotator.consoleLine': () => ({ installed: false, workspace: 'app' }),
      'rotator.clearCooldown': () => {
        throw new Error('worker restarting')
      },
      'rotator.settings': ({ key, value }: { key?: string; value?: string | number | boolean }) => {
        if (key !== undefined && value !== undefined) stored = { ...stored, [key]: value }
        return stored
      }
    }
  })
  const view = await mount(panel, { host })
  await view.press({ text: 'End cooldown' })
  assert.equal(view.find({ text: 'Failed: worker restarting' })?.props.tone, 'danger')
  await view.press({ label: 'Dismiss' })
  await view.select({ role: 'tablist' }, 'settings')
  // Typed and not saved: said, with Save and Undo.
  await view.toggle({ type: 'Collapsible' })
  await view.type({ label: 'Hand off this long before running out (min)' }, '25', { replace: true })
  assert.ok(view.find({ text: 'Not saved yet. Press Enter or Save.' }))
  await view.press({ text: 'Undo' })
  assert.equal(view.find({ text: /Not saved yet/ }), null)
  // Out of range is said as what it saves as; not a number cannot be saved.
  await view.type({ label: 'Hand off this long before running out (min)' }, '500', { replace: true })
  assert.ok(view.find({ text: 'Not saved yet. Saves as 120 (1–120).' }))
  await view.type({ label: 'Hand off this long before running out (min)' }, 'soon', { replace: true })
  assert.ok(view.find({ text: 'Not saved: enter a number, 1–120.' }))
  assert.equal(view.find({ text: 'Save' })?.disabled, true)
  await view.type({ label: 'Hand off this long before running out (min)' }, '25', { replace: true })
  await view.press({ text: 'Save' })
  assert.equal(stored.early_minutes, 25)
  assert.ok(view.find({ text: 'Hand off this long before running out: 25' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('Advanced groups its settings; a group none of which applies says why once', async () => {
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snapshot({ mode: 'smart' }),
      'rotator.consoleLine': () => ({ installed: false }),
      'rotator.settings': () => ({ pick: 'smart', timing: 'early', when_all_used: 'wait', active_terminal: 'move' })
    }
  })
  const view = await mount(panel, { host })
  await view.select({ role: 'tablist' }, 'settings')
  await view.toggle({ type: 'Collapsible' })
  assert.ok(view.find({ text: 'Early hand-offs' }) && view.find({ text: 'Limits and errors' }))
  // Session on screen is Move right away: its three settings are one line, not three greyed fields.
  assert.equal(view.find({ label: /Countdown for the session on screen/ }), null)
  assert.ok(view.find({ text: /Only used when Session on screen is Ask me first\./ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('Live quota is a setting, on by default; a check that needs a look says so on the account; Refresh asks the providers too', async () => {
  const asked: unknown[] = []
  let stored: Record<string, string | number | boolean> = { pick: 'smart', timing: 'early', when_all_used: 'wait', active_terminal: 'ask', direct_quota: true }
  const snap = snapshot()
  snap.seats = snap.seats.map((s) => (
    s.key === 'claude:c2'
      ? { ...s, quotaLinked: true, directQuotaIssue: { reason: 'stale-token' as const, retryAt: 0 } }
      : s.key === 'claude:c1'
        ? { ...s, quotaLinked: true, directQuotaIssue: { reason: 'sign-in' as const, retryAt: 0 } }
        : s
  ))
  const host = mockHost({
    requests: {
      'rotator.snapshot': (input: unknown) => {
        asked.push(input)
        return snap
      },
      'rotator.consoleLine': () => ({ installed: false }),
      'rotator.settings': ({ key, value }: { key?: string; value?: string | number | boolean }) => {
        if (key !== undefined && value !== undefined) stored = { ...stored, [key]: value }
        return stored
      }
    }
  })
  const view = await mount(panel, { host, persisted: { plugin: { tab: 'proxy' } } })
  // No Live Quota tab: a tab stored by an earlier version opens Accounts.
  assert.ok(view.find({ text: 'one@example.test' }))
  assert.ok(view.find({ text: 'Live quota: no matching saved sign-in for this account.' }))
  assert.ok(view.find({ text: 'Live quota: sign-in expired; it updates once Claude renews it.' }))
  await view.press({ label: 'Refresh usage' })
  assert.deepEqual(asked.at(-1), { refresh: true, directQuota: true })
  await view.select({ role: 'tablist' }, 'settings')
  assert.ok(view.find({ text: 'Usage' }))
  assert.equal(view.valueOf({ label: 'Live quota' }), true)
  assert.ok(view.find({ text: /Antigravity only for the account signed in to Antigravity on this Mac/ }))
  await view.toggle({ label: 'Live quota' })
  assert.equal(stored.direct_quota, false)
  assert.ok(view.find({ text: 'Live quota: off' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('History: entries under their day; the tab name has no count', async () => {
  const host = mockHost({
    requests: {
      'rotator.snapshot': () =>
        snapshot({
          history: [
            { at: NOW - 3 * 86_400_000, provider: 'claude', reason: 'rate_limit', result: 'failed', from: 'claude:c1', to: 'claude:c2' },
            { at: NOW - 60_000, provider: 'claude', reason: 'rate_limit', result: 'resumed', from: 'claude:c1', to: 'claude:c2' }
          ]
        }),
      'rotator.consoleLine': () => ({ installed: false })
    }
  })
  const view = await mount(panel, { host })
  assert.equal(view.find({ text: /History · |History \(/ }), null)
  await view.select({ role: 'tablist' }, 'history')
  assert.ok(view.find({ text: 'Today' }))
  assert.equal(view.findAll({ text: /^(Today|Yesterday)$/ }).length, 1)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

// ---- the Update tab ---------------------------------------------------------------------------

import type { UpdateState } from './protocol'

/** A callout's title is in the summary, not in the text `find` reads. */
const callout = (view: { summary(): string[] }, title: string) => view.summary().some((line) => line.includes(title))

function updateState(over: Partial<UpdateState> = {}): UpdateState {
  return {
    current: '0.8.1',
    latest: '0.9.0',
    available: true,
    checkedAt: NOW - 60_000,
    notes: '## Fixes\n- the status line',
    notesUrl: 'https://github.com/oah8-leh/oah/releases/tag/v0.9.1',
    install: { kind: 'git', pluginKey: 'ngoohebi.oah', reference: 'v0.9.1' },
    command: 'orca plugin update ngoohebi.oah',
    autoUpdate: false,
    checkEnabled: true,
    log: [],
    ...over
  }
}

function updateHost(state: () => UpdateState, actions: string[] = [], stored: Record<string, string | number | boolean> = {}) {
  return mockHost({
    requests: {
      'rotator.snapshot': () => snapshot(),
      'rotator.settings': ({ key, value }: { key?: string; value?: string | number | boolean }) => {
        if (key !== undefined && value !== undefined) stored[key] = value
        return { auto_update: false, update_check: true, ...stored }
      },
      'rotator.update': ({ action }: { action?: string }) => {
        if (action) actions.push(action)
        return state()
      }
    }
  })
}

test('update: a new version is announced above the tabs and on the tab; Update now asks the worker and shows progress', async () => {
  const actions: string[] = []
  let state = updateState()
  const view = await mount(panel, { host: updateHost(() => state, actions) })
  assert.ok(callout(view, 'OAH 0.9.0 is available'))
  assert.ok(view.find({ label: 'Update · new' }), 'the tab says there is something new')
  await view.select({ role: 'tablist' }, 'update')
  assert.equal(callout(view, 'OAH 0.9.0 is available'), false, 'no reminder on the Update tab itself')
  assert.ok(view.find({ text: 'Installed 0.8.1 · Latest 0.9.0' }))
  assert.ok(view.find({ text: 'Update available' }))
  assert.ok(view.find({ label: "What's new in 0.9.0" }), 'the release notes, folded')
  assert.equal(view.valueOf({ label: 'Update automatically' }), false)
  assert.equal(view.valueOf({ label: 'Check for updates' }), true)
  // The footer is here too.
  for (const name of ['Website', 'Source', 'Issues']) assert.ok(view.find({ text: name }), name)

  state = updateState({ run: { phase: 'running', from: '0.8.1', to: '0.9.0', at: NOW } })
  await view.press({ text: 'Update now (0.9.0)' })
  assert.deepEqual(actions, ['install'])
  assert.ok(view.find({ text: /Updating 0.8.1 → 0.9.0… the panel reloads by itself/ }))
  assert.equal(view.find({ text: 'Update now (0.9.0)' }), null, 'not twice')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('update: Later hides the reminder; skip and unskip; Check now', async () => {
  const actions: string[] = []
  let state = updateState()
  const view = await mount(panel, { host: updateHost(() => state, actions) })
  state = updateState({ remindAt: NOW + 86_400_000 })
  await view.press({ text: 'Later' })
  assert.equal(callout(view, 'OAH 0.9.0 is available'), false)
  await view.select({ role: 'tablist' }, 'update')
  state = updateState({ skipped: '0.9.0' })
  await view.press({ text: 'Skip this version' })
  assert.ok(view.find({ text: 'Skipped' }))
  assert.ok(view.find({ text: "Don't skip" }))
  assert.equal(view.find({ label: 'Update · new' }), null, 'no "new" on the tab for a skipped version')
  assert.ok(view.find({ label: 'Update' }))
  await view.press({ text: 'Check now' })
  assert.deepEqual(actions, ['later', 'skip', 'check'])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('update: approval shows the command to run; up to date, folder, dev and unlisted installs say what to do', async () => {
  let state = updateState({ run: { phase: 'approval', from: '0.8.1', to: '0.9.0', at: NOW, approveCommand: 'orca plugin update ngoohebi.oah --approve ap1-x' } })
  const view = await mount(panel, { host: updateHost(() => state) })
  await view.select({ role: 'tablist' }, 'update')
  assert.ok(callout(view, 'Orca needs your approval'))
  assert.ok(view.find({ text: 'orca plugin update ngoohebi.oah --approve ap1-x' }))
  await view.unmount()

  state = updateState({ latest: '0.8.1', available: false })
  const current = await mount(panel, { host: updateHost(() => state) })
  await current.select({ role: 'tablist' }, 'update')
  assert.ok(current.find({ text: 'Up to date' }))
  assert.equal(current.find({ text: /Update now/ }), null)
  await current.unmount()

  state = updateState({ latest: '0.8.1', folderVersion: '0.9.0', install: { kind: 'folder', pluginKey: 'local.oah', reference: '/repo' }, command: 'orca plugin update local.oah' })
  const folder = await mount(panel, { host: updateHost(() => state) })
  await folder.select({ role: 'tablist' }, 'update')
  assert.ok(folder.find({ text: 'Re-copy from folder (0.9.0)' }))
  assert.ok(folder.find({ text: /Installed from the folder \/repo \(it holds 0.9.0\)/ }))
  await folder.unmount()

  state = updateState({ install: { kind: 'dev', pluginKey: 'local.oah' }, command: 'orca plugin dev reload' })
  const dev = await mount(panel, { host: updateHost(() => state) })
  await dev.select({ role: 'tablist' }, 'update')
  assert.equal(dev.find({ text: /Update now/ }), null)
  assert.ok(dev.findAll({ text: 'orca plugin dev reload' }).length >= 1)
  await dev.unmount()

  state = updateState({ install: { kind: 'none' } })
  delete (state as { command?: string }).command
  const none = await mount(panel, { host: updateHost(() => state) })
  await none.select({ role: 'tablist' }, 'update')
  assert.ok(none.find({ text: 'orca plugin install oah8-leh/oah' }))
  assert.deepEqual(none.errors, [])
  await none.unmount()
})

test('update: a worker that cannot answer (mid-update) leaves a way to try again, not a blank tab', async () => {
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snapshot(),
      'rotator.settings': () => ({}),
      'rotator.update': () => {
        throw new Error('Unknown RPC method "update"')
      }
    }
  })
  const view = await mount(panel, { host })
  await view.select({ role: 'tablist' }, 'update')
  assert.ok(callout(view, 'Update state unavailable'))
  assert.ok(view.find({ text: 'Try again' }))
  await view.post('rotator.update', updateState({ latest: '0.8.1', available: false }))
  assert.ok(view.find({ text: 'Up to date' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

type Drawn = { type: string; props: Record<string, unknown>; text: string }
/** Every element of the drawn tree with the words under it: finders skip pure layout boxes,
 *  and the responsive layout lives in exactly those. */
function drawn(node: TreeSnapshot | string | null, out: Drawn[] = []): Drawn[] {
  if (!node || typeof node === 'string') return out
  const words = (n: TreeSnapshot | string): string => (typeof n === 'string' ? n : [String(n.props?.label ?? ''), ...(n.children ?? []).map(words)].join(' '))
  out.push({ type: node.type, props: node.props ?? {}, text: words(node) })
  for (const child of node.children ?? []) drawn(child, out)
  return out
}

test('responsive: rows wrap instead of squeezing, services and settings take columns when the panel is wide', async () => {
  // Orca gives a panel no width, so the layout responds by flow alone; this pins its shape.
  const host = mockHost({ requests: { 'rotator.snapshot': () => snapshot(), 'rotator.settings': () => ({}) } })
  const view = await mount(panel, { host })
  const all = () => drawn(view.tree())
  const boxes = () => all().filter((n) => n.type === 'Box')
  // The whole panel stops at a readable width; only the tab strip scrolls sideways.
  assert.equal(all()[0]?.props.maxWidth, 960)
  const nodes = all()
  const strip = nodes.findIndex((n) => n.type === 'Box' && n.props.scroll === 'x')
  assert.equal(nodes[strip + 1]?.type, 'Tabs')
  // Services in columns: one under another in a sidebar, side by side when wide, in the same
  // order. A column starts at 280 px and may shrink, so a narrow sidebar never scrolls sideways.
  const column = (n: Drawn) => n.type === 'Box' && n.props.width === 280 && n.props.grow === true && n.props.maxWidth === 480
  const services = boxes().find((b) => b.props.wrap === true && /CLAUDE[\s\S]*CODEX/.test(b.text) && !/OAH/.test(b.text) && nodes.some((n) => column(n) && /CLAUDE/.test(n.text)))
  assert.ok(services)
  assert.ok(!all().some((n) => n.type === 'Grid'))
  // No usage bar keeps a fixed reading column, and every bar row may wrap its reading below.
  assert.ok(!boxes().some((b) => b.props.width === 104))
  const bars = boxes().filter((b) => b.props.direction === 'row' && /^\s*(5h|Week|Fable)\b/.test(b.text))
  assert.ok(bars.length >= 5 && bars.every((b) => b.props.wrap === true), `${bars.length} bars`)
  // An account's actions wrap to the next line rather than squeeze its name away.
  assert.ok(boxes().some((b) => b.props.direction === 'row' && b.props.wrap === true && /one@example\.test/.test(b.text) && /End cooldown/.test(b.text) && !/5h/.test(b.text)))
  // Settings flow into columns when wide.
  await view.select({ role: 'tablist' }, 'settings')
  assert.ok(all().filter(column).length >= 4)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('a session held for a job in its tab says so; Hand off anyway and Don’t hand off go to the worker', async () => {
  const calls: string[] = []
  const held = { terminalId: 't1', workspaceId: 'w1', agent: 'claude' as const, wakeAt: NOW, jobsAt: NOW, jobs: ['npm run dev'], reason: 'rate_limit' as const, fromSeat: 'claude:c1' }
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snapshot({ waiting: [held] }),
      'rotator.consoleLine': () => ({ installed: false }),
      'rotator.handoffNow': ({ terminalId }) => {
        calls.push(`now ${terminalId}`)
        return { ok: true as const }
      },
      'rotator.cancelWaiting': ({ terminalId }) => {
        calls.push(`cancel ${terminalId}`)
        return { ok: true as const }
      }
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: "A job runs in this session's tab (npm run dev). Handing off would stop it." }))
  assert.ok(view.find({ text: /Waiting to hand off/ }))
  assert.equal(view.find({ text: 'Hand off now' }), null)
  await view.press({ text: 'Hand off anyway' })
  await view.press({ text: "Don't hand off" })
  assert.deepEqual(calls, ['now t1', 'cancel t1'])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a session held for unsent text offers to keep the text in History and hand off; Wait here for reset waits for its own account', async () => {
  const calls: unknown[] = []
  const held = { terminalId: 't1', workspaceId: 'w1', agent: 'claude' as const, wakeAt: NOW, draftAt: NOW, draft: 'also update the docs', reason: 'rate_limit' as const, fromSeat: 'claude:c1' }
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snapshot({ waiting: [held] }),
      'rotator.consoleLine': () => ({ installed: false }),
      'rotator.keepTextHandoff': (input) => {
        calls.push(input)
        return { ok: true as const }
      },
      'rotator.waitHere': (input) => {
        calls.push(input)
        return { ok: true as const, message: 'Claude: the session waits for one to reset and continues there at 3:00 pm.' }
      }
    }
  })
  const view = await mount(panel, { host })
  // Plain text: no warning about images.
  assert.equal(view.find({ text: 'Pasted images will not go along.' }), null)
  await view.press({ text: 'Keep text in History and hand off' })
  await view.press({ text: 'Wait here for reset' })
  assert.deepEqual(calls, [{ terminalId: 't1', acceptDraft: 'also update the docs' }, { terminalId: 't1' }])
  assert.ok(view.find({ text: /waits for one to reset/ }))
  // A pasted image, or queued messages: the button says what will not go along.
  await view.post('rotator.changed', snapshot({ waiting: [{ ...held, draft: 'look at this [Image #1]' }] }))
  assert.ok(view.find({ text: 'Pasted images will not go along.' }))
  await view.post('rotator.changed', snapshot({ waiting: [{ ...held, queued: true, draft: 'Press up to edit queued messages' }] }))
  assert.ok(view.find({ text: 'Pasted images will not go along.' }))
  // Held because Orca could not say: nothing to keep. Waiting here already: not offered again.
  await view.post('rotator.changed', snapshot({ waiting: [{ ...held, unchecked: true, draft: undefined }] }))
  assert.equal(view.find({ text: 'Keep text in History and hand off' }), null)
  await view.post('rotator.changed', snapshot({ waiting: [{ terminalId: 't1', workspaceId: 'w1', agent: 'claude', wakeAt: NOW + 600_000, hold: 'stay', fromSeat: 'claude:c1' }] }))
  assert.equal(view.find({ text: 'Wait here for reset' }), null)
  assert.ok(view.find({ text: /Claude session waits for one@example\.test to reset and continues there/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('History: Move back on the newest hand-off, only while it is recent and the account it left is not cooling', async () => {
  const calls: unknown[] = []
  const free = snapshot()
  free.seats[0] = { ...free.seats[0]!, cooldownUntil: undefined, cooldownReason: undefined }
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snapshot(),
      'rotator.consoleLine': () => ({ installed: false }),
      'rotator.moveBack': (input) => {
        calls.push(input)
        return { message: 'Claude: the session moved to one.', moved: true }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.select({ role: 'tablist' }, 'history')
  // The account it left cools: not offered.
  assert.equal(view.find({ text: 'Move back' }), null)
  await view.post('rotator.changed', free)
  await view.press({ text: 'Move back' })
  assert.deepEqual(calls, [{ terminalId: 't2' }])
  // Older than 10 minutes: not offered.
  await view.post('rotator.changed', { ...free, history: [{ ...free.history[0]!, at: NOW - 11 * 60_000 }] })
  assert.equal(view.find({ text: 'Move back' }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('the heads-up for the session on screen: Hand off is the early hand-off to that account; Dismiss tells the worker', async () => {
  const calls: unknown[] = []
  const low = { terminalId: 't1', provider: 'claude' as const, from: 'claude:c2', to: 'claude:c1', why: '5h 97 %' }
  const free = snapshot({ lowOnScreen: low })
  free.seats[0] = { ...free.seats[0]!, cooldownUntil: undefined, cooldownReason: undefined, usage: { known: true, session: { usedPercent: 5, resetsAt: NOW + 3_600_000 }, weekly: { usedPercent: 5, resetsAt: NOW + 86_400_000 } } }
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => free,
      'rotator.consoleLine': () => ({ installed: false }),
      'rotator.switchTo': (input) => {
        calls.push(['switchTo', input])
        return { message: 'Claude: new sessions start on one@example.test; this session was handed off' }
      },
      'rotator.dismissLow': (input) => {
        calls.push(['dismissLow', input])
        return { ok: true as const }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.post('rotator.changed', free)
  assert.ok(view.find({ text: 'two@example.test is nearly used up (5h 97 %). Hand this session off to one@example.test before your next prompt?' }))
  await view.press({ text: 'Hand off' })
  await view.press({ text: 'Dismiss' })
  assert.deepEqual(calls, [['switchTo', { target: { seatKey: 'claude:c1' } }], ['dismissLow', { terminalId: 't1' }]])
  // Gone once the worker says so.
  await view.post('rotator.changed', snapshot())
  assert.equal(view.find({ text: /nearly used up/ }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('Chats: those in use are counted under their service, and need nothing from you', async () => {
  const chats: NonNullable<Snapshot['chats']> = [
    { sessionId: 'a', provider: 'claude', state: 'working' },
    { sessionId: 'b', provider: 'claude', state: 'done' },
    { sessionId: 'c', provider: 'antigravity', state: 'done', title: 'Refactor the parser' }
  ]
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snapshot({ chats }),
      'rotator.consoleLine': () => ({ installed: false })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: /^2 chats in use: they run on the selected account from the next message, and Orca continues one that stopped at a limit\.$/ }))
  // A service whose accounts the panel does not show gets no line, and nothing is offered for a chat.
  assert.equal(view.findAll({ text: /chats? in use/ }).length, snapshot().seats.some((x) => x.provider === 'antigravity') ? 2 : 1)
  assert.equal(view.find({ text: 'Open in terminal on next account' }), null)
  // Without chats in the snapshot (an Orca whose CLI cannot list them) nothing is shown.
  await view.post('rotator.changed', snapshot())
  assert.equal(view.find({ text: /chats? in use/ }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('Orca Pause: a paused account is marked and excluded from ready accounts', async () => {
  const spare: Snapshot['seats'][number] = { key: 'claude:c3', provider: 'claude', accountId: 'c3', label: 'spare@example.test', active: false, usage: { known: true, session: { usedPercent: 5, resetsAt: NOW + 3_600_000 }, weekly: { usedPercent: 5, resetsAt: NOW + 86_400_000 } } }
  let snap = snapshot({ seats: [...snapshot().seats, spare] })
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snap,
      'rotator.consoleLine': () => ({ installed: false }),
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '2 of 3 ready · 1 limited' }))
  // A snapshot from Orca carries its pause; OAH displays it and excludes it from selection.
  snap = snapshot({ seats: [...snapshot().seats, { ...spare, heldOut: true }] })
  await view.post('rotator.changed', snap)
  assert.ok(view.find({ text: /paused in Orca/ }))
  assert.equal(view.findAll({ text: 'Hold out' }).length, 0)
  assert.equal(view.findAll({ text: 'Put back' }).length, 0)
  // Handing off to it by hand is still offered.
  assert.ok(view.findAll({ text: 'Early hand off' }).length >= 1)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('each model\'s own weekly window has its bar; a model used up on an account says so, and the account is not limited', async () => {
  const day = NOW + 86_400_000
  const seats = snapshot().seats.map((s) =>
    s.key === 'claude:c2'
      ? {
          ...s,
          usage: { ...s.usage, model: { name: 'fable', usedPercent: 100, resetsAt: day }, models: [{ name: 'fable', usedPercent: 100, resetsAt: day }, { name: 'opus', usedPercent: 40, resetsAt: day }] },
          modelOut: [{ name: 'fable', until: day }]
        }
      : s
  )
  const snap = snapshot({ seats })
  const host = mockHost({ requests: { 'rotator.snapshot': () => snap, 'rotator.consoleLine': () => ({ installed: false }) } })
  const view = await mount(panel, { host })
  // A bar for each bucket, not only the fullest.
  assert.ok(view.find({ text: 'Fable' }) && view.find({ text: 'Opus' }))
  assert.ok(view.find({ text: '60% left' }))
  // Fable is used up there; the account itself is in use, and counted as ready.
  assert.ok(view.find({ text: /Fable is used up here; other models still work/ }))
  assert.ok(view.find({ text: '· active' }))
  assert.ok(view.find({ text: '1 of 2 ready · 1 limited' }))
  // `oah status` says the same.
  const status = formatStatus(snap, 'test', NOW)
  assert.match(status, /● two@example\.test  active  5h 93% left \(1h\) · week 82% left \(24h\) · fable 0% left · opus 60% left  fable used up here \(24h\)/)
  // A reading from before every bucket was kept has the one: still a bar.
  await view.post('rotator.changed', snapshot())
  assert.ok(view.find({ text: 'Fable' }) && view.find({ text: '81% left' }))
  assert.equal(view.find({ text: 'Opus' }), null)
  assert.equal(view.find({ text: /is used up here/ }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('OpenCode local recovery: shows live retry status, stopped Try again action, history, and Settings discovery controls', async () => {
  const retriedSessions: string[] = []
  let stored: Record<string, string | number | boolean> = {
    opencode_all_detected: false,
    opencode_selected_models: 'lmstudio/google/gemma-4-31b',
    opencode_excluded_models: '',
    opencode_custom_local_providers: '',
    opencode_workspace_overrides: '',
    opencode_max_retries: 6,
    opencode_continue_prompt: 'Continue where you left off.'
  }
  const snap = snapshot({
    opencodeRecovery: [
      {
        sessionId: 'ses_active',
        surface: 'terminal',
        title: 'Local build',
        status: 'retrying',
        currentModel: 'ollama/qwen3:32b',
        initialModel: 'lmstudio/google/gemma-4-31b',
        attempt: 2,
        maxAttempts: 6,
        errorCategory: 'overload',
        canRetry: false,
        updatedAt: NOW
      },
      {
        sessionId: 'ses_stopped',
        surface: 'chat',
        title: 'Local chat',
        status: 'stopped',
        currentModel: 'lmstudio/google/gemma-4-31b',
        initialModel: 'lmstudio/google/gemma-4-31b',
        attempt: 6,
        maxAttempts: 6,
        errorCategory: 'timeout',
        stopReason: 'retry_limit',
        canRetry: true,
        updatedAt: NOW - 1000
      }
    ],
    history: [
      {
        at: NOW - 5_000,
        provider: 'opencode',
        reason: 'opencode_recovery',
        result: 'model',
        from: 'lmstudio/google/gemma-4-31b',
        to: 'ollama/qwen3:32b',
        why: 'attempt 2/6: switched lmstudio/google/gemma-4-31b → ollama/qwen3:32b (server overloaded)'
      }
    ]
  })
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snap,
      'rotator.settings': ({ key, value }: { key?: string; value?: string | number | boolean }) => {
        if (key !== undefined && value !== undefined) stored = { ...stored, [key]: value }
        return stored
      },
      'rotator.opencodeRetry': ({ sessionId }: { sessionId: string }) => {
        retriedSessions.push(sessionId)
        return { ok: true, message: 'OpenCode: retrying on lmstudio/google/gemma-4-31b (1/6).' }
      },
      'rotator.opencodeCatalog': () => ({
        available: true,
        workspaceKey: 'ws-local',
        usingWorkspaceOverride: false,
        providers: [
          { id: 'lmstudio', name: 'LM Studio', knownLocal: true, customLocal: false, local: true },
          { id: 'mlx-custom', name: 'MLX Custom', knownLocal: false, customLocal: String(stored.opencode_custom_local_providers).includes('mlx-custom'), local: String(stored.opencode_custom_local_providers).includes('mlx-custom') }
        ],
        localModels: [
          { key: 'lmstudio/google/gemma-4-31b', providerID: 'lmstudio', id: 'google/gemma-4-31b', name: 'Gemma 4', available: true, eligible: true, excluded: false },
          { key: 'ollama/qwen3:32b', providerID: 'ollama', id: 'qwen3:32b', name: 'Qwen 3', available: true, eligible: String(stored.opencode_selected_models).includes('ollama/qwen3:32b'), excluded: false }
        ],
        eligible: String(stored.opencode_selected_models).split(',').map((s) => s.trim()).filter(Boolean)
      })
    }
  })

  const view = await mount(panel, { host })
  // Live status callout shows active model & retry count, plus stopped item with Try again button.
  assert.ok(view.find({ text: /OpenCode local recovery/ }))
  assert.ok(view.find({ text: /ollama\/qwen3:32b/ }))
  assert.ok(view.find({ text: 'retry 2/6' }))
  assert.ok(view.find({ text: /reached retry limit/ }))
  await view.press({ text: 'Try again' })
  assert.deepEqual(retriedSessions, ['ses_stopped'])

  // History shows OpenCode local recovery entries.
  await view.select({ role: 'tablist' }, 'history')
  assert.ok(view.find({ text: /OpenCode · Local recovery/ }))
  assert.ok(view.find({ text: /lmstudio\/google\/gemma-4-31b → ollama\/qwen3:32b/ }))

  // Settings tab shows OpenCode local recovery discovery, custom provider toggle, model include, and workspace override.
  await view.select({ role: 'tablist' }, 'settings')
  assert.ok(view.find({ text: 'OpenCode local recovery' }))
  assert.ok(view.find({ text: 'Detected local models (1 eligible)' }))
  await view.press({ text: 'Include' })
  assert.ok(String(stored.opencode_selected_models).includes('ollama/qwen3:32b'))
  await view.press({ text: 'Mark local' })
  assert.equal(stored.opencode_custom_local_providers, 'mlx-custom')
  await view.press({ text: 'Override for this workspace' })
  assert.ok(String(stored.opencode_workspace_overrides).includes('ws-local'))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('Hermes local recovery: shows live retry status, stopped Try again action, history, and Settings discovery controls', async () => {
  const retriedSessions: string[] = []
  let stored: Record<string, string | number | boolean> = {
    hermes_all_detected: false,
    hermes_selected_models: 'lmstudio/nvidia-nemotron-mlx',
    hermes_excluded_models: '',
    hermes_custom_local_providers: '',
    hermes_workspace_overrides: '',
    hermes_max_retries: 6,
    hermes_continue_prompt: 'Continue where you left off.'
  }
  const snap = snapshot({
    hermesRecovery: [
      {
        sessionId: 'local-hm-stopped',
        surface: 'terminal',
        title: 'Hermes task',
        status: 'stopped',
        currentModel: 'lmstudio/nvidia-nemotron-mlx',
        initialModel: 'lmstudio/nvidia-nemotron-mlx',
        attempt: 6,
        maxAttempts: 6,
        errorCategory: 'overload',
        stopReason: 'retry_limit',
        canRetry: true,
        updatedAt: NOW - 1000
      }
    ],
    history: [
      {
        at: NOW - 5_000,
        provider: 'hermes',
        reason: 'hermes_recovery',
        result: 'retried',
        from: 'lmstudio/nvidia-nemotron-mlx',
        to: 'lmstudio/nvidia-nemotron-mlx',
        why: 'attempt 1/6: retried lmstudio/nvidia-nemotron-mlx (server overloaded)'
      }
    ]
  })
  const host = mockHost({
    requests: {
      'rotator.snapshot': () => snap,
      'rotator.settings': ({ key, value }: { key?: string; value?: string | number | boolean }) => {
        if (key !== undefined && value !== undefined) stored = { ...stored, [key]: value }
        return stored
      },
      'rotator.hermesRetry': ({ sessionId }: { sessionId: string }) => {
        retriedSessions.push(sessionId)
        return { ok: true, message: 'Hermes: retrying on lmstudio/nvidia-nemotron-mlx (1/6).' }
      },
      'rotator.hermesCatalog': () => ({
        available: true,
        workspaceKey: 'ws-hermes',
        usingWorkspaceOverride: false,
        providers: [
          { id: 'lmstudio', name: 'LM Studio', knownLocal: true, customLocal: false, local: true },
          { id: 'mlx-local', name: 'MLX Local', knownLocal: false, customLocal: String(stored.hermes_custom_local_providers).includes('mlx-local'), local: String(stored.hermes_custom_local_providers).includes('mlx-local') }
        ],
        localModels: [
          { key: 'lmstudio/nvidia-nemotron-mlx', providerID: 'lmstudio', id: 'nvidia-nemotron-mlx', name: 'Nemotron', available: true, eligible: true, excluded: false },
          { key: 'ollama/qwen3:32b', providerID: 'ollama', id: 'qwen3:32b', name: 'Qwen 3', available: true, eligible: String(stored.hermes_selected_models).includes('ollama/qwen3:32b'), excluded: false }
        ],
        eligible: String(stored.hermes_selected_models).split(',').map((s) => s.trim()).filter(Boolean)
      })
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: /Hermes local recovery/ }))
  assert.ok(view.find({ text: /lmstudio\/nvidia-nemotron-mlx/ }))
  await view.press({ text: 'Try again' })
  assert.deepEqual(retriedSessions, ['local-hm-stopped'])

  await view.select({ role: 'tablist' }, 'history')
  assert.ok(view.find({ text: /Hermes · Local recovery/ }))

  await view.select({ role: 'tablist' }, 'settings')
  assert.ok(view.find({ text: 'Hermes local recovery' }))
  assert.ok(view.find({ text: 'Detected local models (1 eligible)' }))
  await view.press({ text: 'Include' })
  assert.ok(String(stored.hermes_selected_models).includes('ollama/qwen3:32b'))
  await view.press({ text: 'Mark local' })
  assert.equal(stored.hermes_custom_local_providers, 'mlx-local')
  await view.press({ text: 'Override for this workspace' })
  assert.ok(String(stored.hermes_workspace_overrides).includes('ws-hermes'))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('UsageBar renders a window whose resetsAt has already passed as 100% left (#77788)', async () => {
  const host = mockHost({
    requests: {
      'rotator.snapshot': () =>
        snapshot({
          seats: [
            {
              key: 'antigravity:a1',
              provider: 'antigravity',
              accountId: 'a1',
              label: 'one@example.test',
              active: true,
              usage: {
                known: true,
                session: { usedPercent: 100, resetsAt: NOW - 60_000 },
                weekly: { usedPercent: 25, resetsAt: NOW + 86_400_000 }
              }
            }
          ]
        }),
      'rotator.consoleLine': () => ({ installed: false })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '100% left' }))
  assert.ok(view.find({ text: '75% left' }))
  assert.equal(view.find({ text: '0% left' }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('Orca 1.4.329 (#87581): panel marks a provider turned off in Orca Settings without hiding other providers', async () => {
  const base = snapshot()
  const host = mockHost({
    requests: {
      'rotator.snapshot': () =>
        snapshot({
          seats: [
            ...base.seats,
            { key: 'codex:x2', provider: 'codex', accountId: 'x2', label: 'pro@example.test', active: false, usage: { known: false } }
          ],
          orcaAutoSwitchOff: ['claude'],
          waiting: [{ terminalId: 't1', workspaceId: 'w1', agent: 'claude', wakeAt: NOW + 60_000 }]
        }),
      'rotator.consoleLine': () => ({ installed: false })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Automatic switching for Claude is off in Orca Settings → AI Provider Accounts.' }))
  assert.ok(view.find({ text: /Automatic switching for Claude is off in Orca Settings → AI Provider Accounts, so it waits\./ }))
  assert.equal(view.find({ testId: 'auto-claude' }), null)
  assert.ok(view.find({ testId: 'auto-codex' }), 'Codex switch stays visible when only Claude is off in Orca')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
