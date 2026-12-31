// Auto Hand-off panel: every account's usage, cooldowns, waiting sessions, the hand-off history
// and the settings.
//
// What it changes goes through the worker: automatic hand-off on or off (all, or per service),
// "Hand off to this account", clearing a cooldown, answering
// for the session on screen (Hand off now, Not now, Don't hand off), and the Settings tab.
//
// Follows Orca's style guide (docs/STYLEGUIDE.md): monochrome and quiet, colour only for state
// (limited, paused, low headroom), hairline borders, no cards in cards, labelled controls without
// tooltips, a quiet back-out path, and copy that states what is known.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Code,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Image,
  Input,
  Link,
  Markdown,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Skeleton,
  Spinner,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  type OrcaNode,
  type PanelContext,
  type Tone
} from 'orca'
import { accountGroups, HELD_WORDS, HISTORY_PROVIDER_NAME, minLeft, percentLeft, PROVIDER_NAME, REASON_WORDS, resultWords, runwayWords } from './core/labels.ts'
import { modelBuckets } from './core/models.ts'
import { OPENCODE_ERROR_WORDS, OPENCODE_STOP_WORDS, parseListSetting, parseWorkspaceOverrides } from './core/opencode-recovery.ts'
import type { OpenCodeCatalog, OpenCodeRecoveryItem, SettingValues, Snapshot, UnsentDraft, UpdateState } from './protocol'
import { ADVANCED_SETTINGS, applies, BASIC_SETTINGS, checked, HERMES_SETTINGS, HIDDEN_SETTINGS, OPENCODE_SETTINGS, type SettingSpec } from './core/settings.ts'
import { compareVersions, INSTALL_COMMAND, REPOSITORY_URL, updatable, WEBSITE_URL } from './core/update.ts'
import { unrefTimer, type Provider } from './core/types.ts'
import { VERSION } from './core/version.ts'

/** The panel's first line, the switch for everything: named as the panel is in Orca's sidebar
 *  (orca-plugin.json), whose header shows only the panel's icon. */
export const PANEL_TITLE = `OAH (Orca Auto Hand-off) v${VERSION}`

const snapshot = atom<Snapshot | null>(null)
/** The actions on their way, by key. Each control waits only for its own action (and a hand-off
 *  for another hand-off), so one slow request never greys out the whole panel. */
const busy = atom<readonly string[]>([])
const isBusy = (key: string): boolean => read(busy).includes(key)
const busyWith = (prefix: string): boolean => read(busy).some((k) => k.startsWith(prefix))
/** A hand-off, or an answer about a session that would move, is on its way: the other hand-off
 *  controls wait for it, since two at once would race for the same session. */
const MOVING = /^(switch|now|decline|cancel|keep|stay|back|chat):/
const moving = (): boolean => read(busy).some((k) => MOVING.test(k))
/** What the last action did. `at` is where it is said: under the setting or switch that was
 *  changed, so it is seen where the change was made; without it, at the top of the panel. */
type Note = { text: string; tone: Tone; at?: string }
const message = atom<Note | null>(null)
/** The tabs there are. Any other stored tab (Live Quota, from an earlier version) opens Accounts. */
const TABS = ['accounts', 'history', 'settings', 'update'] as const
const tab = atom('tab', 'accounts', { persist: 'plugin' })
/** The Settings tab's values, as the worker last gave them. */
const settings = atom<SettingValues | null>(null)
const settingsMissing = atom(false)
const snapshotMissing = atom(false)
/** Detected OpenCode providers & local models for the OpenCode local recovery Settings section. */
const opencodeCatalog = atom<OpenCodeCatalog | null>(null)
/** Detected Hermes providers & local models for the Hermes local recovery Settings section. */
const hermesCatalog = atom<OpenCodeCatalog | null>(null)
/** The Update tab's state, as the worker last gave it. */
const update = atom<UpdateState | null>(null)
/** The update state could not be read (a worker of an older version during an update, or none). */
const updateMissing = atom(false)
/** The standby account whose *Hand off to this account* is waiting for confirmation. */
const confirming = atom<string | null>(null)
/** *Yes, hand off* found unsent text in the session that cannot go along with it (a pasted image or
 *  block, queued messages): the account it was for and the text, shown in a second confirmation.
 *  Only its *Hand off anyway* gives the text up. Plain text goes along and is not asked about. */
const draftAsk = atom<{ seatKey: string; draft: UnsentDraft } | null>(null)
/** Takes a new snapshot. A project on another server lists other accounts under the same keys,
 *  and has another session in front: a question about unsent text asked before is dropped. */
function show(next: Snapshot): void {
  if ((next.server ?? '') !== (read(snapshot)?.server ?? '')) {
    set(draftAsk, null)
    set(confirming, null)
  }
  set(snapshot, whole(next))
  set(snapshotMissing, false)
  // The Settings tab has nothing to show yet (Orca could not be asked when the panel opened):
  // the worker's pushes are the sign to ask again.
  if (read(settings) === null) askSettings()
  if (read(opencodeCatalog) === null) askOpenCodeCatalog()
  if (read(hermesCatalog) === null) askHermesCatalog()
  if (read(update) === null) askUpdate()
}

/** Reads the update state, one request at a time. */
let askingUpdate = false
function askUpdate(): void {
  if (askingUpdate) return
  askingUpdate = true
  void plugin
    .request('rotator.update', {})
    .then(
      (state) => {
        set(update, state)
        set(updateMissing, false)
      },
      () => {
        if (read(update) === null) set(updateMissing, true)
      }
    )
    .finally(() => {
      askingUpdate = false
    })
}

/** One of the Update tab's actions; the new state comes back with the answer. */
function updateAction(action: 'check' | 'install' | 'later' | 'skip' | 'unskip' | 'dismiss', said?: string): void {
  void act(
    `update:${action}`,
    async () => {
      set(update, await plugin.request('rotator.update', { action }))
      set(updateMissing, false)
      return said
    },
    undefined,
    'update'
  )
}

/** Reads the Settings tab's values, one request at a time. A failure leaves what is shown. */
let askingSettings = false
function askSettings(): void {
  if (askingSettings) return
  askingSettings = true
  const mine = opening
  void plugin
    .request('rotator.settings', {})
    .then(
      (values) => {
        if (mine !== opening) return
        set(settings, values)
        set(settingsMissing, false)
      },
      () => {
        if (mine === opening && read(settings) === null) set(settingsMissing, true)
      }
    )
    .finally(() => {
      askingSettings = false
    })
}

let askingCatalog = false
let catalogFetched = false
function askOpenCodeCatalog(force = false): void {
  if (askingCatalog || (catalogFetched && !force)) return
  askingCatalog = true
  const mine = opening
  void plugin
    .request('rotator.opencodeCatalog', {})
    .then(
      (cat) => {
        if (mine !== opening) return
        catalogFetched = true
        set(opencodeCatalog, cat)
      },
      () => undefined
    )
    .finally(() => {
      askingCatalog = false
    })
}

let askingHermesCatalog = false
let hermesCatalogFetched = false
function askHermesCatalog(force = false): void {
  if (askingHermesCatalog || (hermesCatalogFetched && !force)) return
  askingHermesCatalog = true
  const mine = opening
  void plugin
    .request('rotator.hermesCatalog', {})
    .then(
      (cat) => {
        if (mine !== opening) return
        hermesCatalogFetched = true
        set(hermesCatalog, cat)
      },
      () => undefined
    )
    .finally(() => {
      askingHermesCatalog = false
    })
}

/** A snapshot with every part the panel draws from. The worker always sends them all; one from a
 *  worker of another version (the panel and the worker restart apart during an update) may not,
 *  and a missing list must not leave the panel blank. */
function whole(next: Snapshot): Snapshot {
  const list = <T,>(value: T[] | undefined): T[] => (Array.isArray(value) ? value.filter((x) => x && typeof x === 'object') : [])
  return {
    ...next,
    seats: list(next.seats).filter((s) => s.usage && typeof s.usage === 'object'),
    waiting: list(next.waiting),
    history: list(next.history),
    services: next.services ?? ({} as Snapshot['services'])
  }
}

/** How much of the unsent text the second confirmation shows. */
const DRAFT_SHOWN = 80

/** The unsent text on one line, cut to what fits the confirmation. */
function shownDraft(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > DRAFT_SHOWN ? `${line.slice(0, DRAFT_SHOWN)}…` : line
}

/** Asks the worker to switch. When the session that would move shows unsent text nothing is
 *  switched and the second confirmation opens instead; `accepted` is the text its *Hand off anyway*
 *  gives up, and nothing else passes it. */
function switchTo(seatKey: string, accepted?: UnsentDraft): Promise<void> {
  let asked = false
  return act(
    `switch:${seatKey}`,
    async () => {
      const server = read(snapshot)?.server
      const target = server ? { server } : {}
      const result = await plugin.request(
        'rotator.switchTo',
        accepted ? { target: { seatKey, ...target }, acceptDraft: true, draft: accepted } : { target: { seatKey, ...target } },
        { timeoutMs: SWITCH_TIMEOUT_MS }
      )
      if (!result.draft) return result.message
      // Nothing changed yet (also when the text changed since it was shown): ask.
      asked = true
      set(draftAsk, { seatKey, draft: result.draft })
      set(message, null)
    },
    // Nothing to read again when nothing was switched.
    async () => {
      if (!asked) await load()
    }
  )
}

/** Counts the panel's openings and closings. A read takes a while (the retry below waits), and
 *  what it brings back after its panel closed is dropped: it is the answer to a question nobody
 *  is asking any more, and a panel opened since has asked for its own. */
let opening = 0

async function load(refresh = false, directQuota = false): Promise<void> {
  const mine = opening
  const next = await plugin.request('rotator.snapshot', { refresh, ...(directQuota ? { directQuota } : {}) })
  if (mine !== opening) return
  show(next)
}

/** How long *Yes, hand off* may take. The worker answers only once the pane in the tab has moved:
 *  it closes the pane and waits for the resumed session (over a minute at worst), and a request
 *  gets 30 s by default, after which a switch that worked would read as failed. */
const SWITCH_TIMEOUT_MS = 120_000

/** *Move back* is offered for a hand-off this recent (the worker refuses older ones too). */
const MOVE_BACK_MS = 10 * 60_000

/** Said after an action that worked when the list could not be read again afterwards. */
const NOT_REFRESHED = "Couldn't refresh the list; it updates shortly."

/** Runs one action and says what it did. `reload` reads the panel again afterwards: when only
 *  that fails the action still worked, so its own result is said, with the reload problem apart
 *  from it (the worker's next push brings the list up to date). `at` says the result next to the
 *  control that asked (see `Note`). The same action twice at once runs once. */
async function act(key: string, fn: () => Promise<string | void>, reload?: () => Promise<void>, at?: string): Promise<void> {
  if (isBusy(key)) return
  set(busy, [...read(busy), key])
  const say = (text: string, tone: Tone = 'neutral') => set(message, at ? { text, tone, at } : { text, tone })
  try {
    let text: string | void
    try {
      text = await fn()
    } catch (error) {
      say(`Failed: ${String((error as Error)?.message ?? error)}`, 'danger')
      return
    }
    let refreshed = true
    if (reload) {
      try {
        await reload()
      } catch {
        refreshed = false
      }
    }
    if (!refreshed) say(`${text ? text.replace(/[.\s]+$/, '') : 'Done'}. ${NOT_REFRESHED}`)
    else if (text) say(text)
  } finally {
    set(busy, read(busy).filter((k) => k !== key))
  }
}

/** The result of an action said next to the control it came from (`at`), with a way to dismiss it. */
function NoteLine({ at }: { at?: string }) {
  const note = read(message)
  if (!note || note.at !== at) return null
  return (
    <SplitRow min={96} actions={<IconButton icon="close" label="Dismiss" variant="ghost" size="xs" onPress={() => set(message, null)} />}>
      <Text size="xs" tone={note.tone} muted={note.tone === 'neutral'}>
        {note.text}
      </Text>
    </SplitRow>
  )
}

/** Switching terminal tabs raises no event, so while the panel is open it asks which service the
 *  current terminal's agent belongs to, every second. The daemon asks Orca over its local socket
 *  (a millisecond or two, no process started), and the next question is asked only after the
 *  answer. (A workspace or agent change is pushed by the worker at once anyway.) */
const FOCUS_POLL_MS = 1_000
const FOCUS_POLL_MAX_MS = 10_000
const SETUP_POLL_MAX_MS = 3_000

export function setup(ctx: PanelContext): void {
  opening++
  catalogFetched = false
  hermesCatalogFetched = false
  set(opencodeCatalog, null)
  set(hermesCatalog, null)
  set(snapshotMissing, false)
  set(settingsMissing, false)
  ctx.subscriptions.push(plugin.on('rotator.changed', (payload) => show(payload)))
  // Settings changed here or on Orca's Settings page.
  ctx.subscriptions.push(
    plugin.on('rotator.settings', (payload) => {
      set(settings, payload)
      set(settingsMissing, false)
    })
  )
  askSettings()
  askOpenCodeCatalog()
  askHermesCatalog()
  // A check, or an update starting or ending.
  ctx.subscriptions.push(
    plugin.on('rotator.update', (payload) => {
      set(update, payload)
      set(updateMissing, false)
    })
  )
  askUpdate()
  let timer: ReturnType<typeof setTimeout> | undefined
  let closed = false
  const poll = (wait: number): void => {
    timer = setTimeout(async () => {
      let moved = false
      const beforeServer = read(snapshot)?.server
      const beforeHeld = read(snapshot)?.held
      try {
        const { focused } = await plugin.request('rotator.focus', {})
        const current = read(snapshot)
        if (!closed && current) {
          if (current.focused !== focused) {
            moved = true
            show({ ...current, focused })
          } else if (current.server !== beforeServer || current.held !== beforeHeld) {
            moved = true
          }
        }
      } catch {
        // The worker may be restarting; ask again later.
      }
      const heldForSetup = read(snapshot)?.held === 'orca-account-switching'
      const maxWait = heldForSetup ? SETUP_POLL_MAX_MS : FOCUS_POLL_MAX_MS
      if (!closed) poll(moved ? FOCUS_POLL_MS : Math.min(wait * 2, maxWait))
    }, wait)
    // Never keep a Node host (the test runner) alive for the poll.
    unrefTimer(timer)
  }
  poll(FOCUS_POLL_MS)
  ctx.subscriptions.push({
    dispose: () => {
      closed = true
      opening++
      catalogFetched = false
      hermesCatalogFetched = false
      set(opencodeCatalog, null)
      set(hermesCatalog, null)
      set(confirming, null)
      set(draftAsk, null)
      set(message, null)
      set(snapshotMissing, false)
      set(settingsMissing, false)
      if (timer) clearTimeout(timer)
    }
  })
  // The first read can race the worker's restart: the worker's next push then fills the list.
  const mine = opening
  void load().catch(() => {
    if (mine === opening && read(snapshot) === null) set(snapshotMissing, true)
  })
}

// ---- wording ------------------------------------------------------------------------------

/** Brand colours cannot be given to Orca's components (only theme tones), so each service's
 *  colour ships as a small image in assets/brand: a rounded tile before its name, like an app
 *  icon, so nothing in the block but the usage bars is a bar. Claude is Anthropic's terracotta,
 *  Codex OpenAI's green, Antigravity Google's blue. */
const brandMark = (p: Provider) => `assets/brand/${p}-mark.png`
/** What automatic hand-off is doing right now, beside its switch: the state only, in words that
 *  need no legend (how accounts are picked is on the Settings tab). Colour backs the words:
 *  amber while paused, green while early hand-offs are on or wait for you to step away, quiet
 *  while sessions move only at a limit. */
function handOffState(snap: Snapshot): { label: string; tone: Tone } {
  if (snap.paused) return { label: 'Paused', tone: 'warning' }
  if (snap.atLimitOnly) return { label: 'At limit only', tone: 'neutral' }
  if (snap.userHere) return { label: 'Early once you step away', tone: 'success' }
  return { label: 'Early hand-offs on', tone: 'success' }
}

/** Why Orca has no live numbers for this account, in plain words. */
function reasonText(seat: { usage: Snapshot['seats'][number]['usage']; active: boolean }): string | undefined {
  switch (seat.usage.reason) {
    case 'stale-token':
      return 'Updates the next time this account runs.'
    case 'sign-in':
      return 'Sign in to this account again in Orca.'
    case 'no-subscription':
      return 'Claude plan has ended or is unavailable for this account.'
    case 'rate-limited':
      return 'Usage check is throttled for now; the account itself may be fine.'
    case 'fetching':
      return 'Orca is fetching usage.'
    case 'no-usage-api':
      return 'This service reports no usage; only a limit hands it off.'
    case 'not-reported':
      return seat.active ? 'Orca has not reported usage yet.' : 'Orca reports usage for this account only while it is in use.'
    case 'error':
      return seat.usage.detail ?? 'Orca could not read usage.'
    default:
      return undefined
  }
}

/** Why an account is cooling down, in words: the stored reason starts with a code
 *  (`rate_limit: <banner>`, `threshold: …`, `hand-off failed: …`). */
function cooldownWords(reason: string | undefined): string {
  if (!reason) return 'Limited'
  if (/^threshold\b/.test(reason)) return 'Used up'
  const m = reason.match(/^(\w+)(?:: ([\s\S]*))?$/)
  const code = m?.[1] as keyof typeof REASON_WORDS | undefined
  if (m && code && code in REASON_WORDS) return m[2] ? `${REASON_WORDS[code]}: ${m[2]}` : REASON_WORDS[code]
  return capital(reason)
}

function capital(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

/** Headroom is state: little left reads as a warning, none as danger; the rest stays neutral. */
function headroomTone(left: number | undefined): Tone {
  if (left === undefined) return 'neutral'
  if (left <= 10) return 'danger'
  if (left <= 20) return 'warning'
  return 'neutral'
}

/** Only outcomes that need attention get colour. */
const RESULT_TONE: Partial<Record<Snapshot['history'][number]['result'], Tone>> = {
  waiting: 'warning',
  stopped: 'warning',
  failed: 'danger'
}

// ---- accounts -----------------------------------------------------------------------------

type SeatRow = Snapshot['seats'][number]
type Window = NonNullable<SeatRow['usage']['session']>

/** One light and one word, as the worktree sidebar shows an agent's state. The account in use
 *  is a filled green dot, as the worktree sidebar marks a running agent; a healthy standby is a
 *  hollow ring in the plain text colour, so green is kept for the account in use (and, hollow,
 *  the one new sessions start on). Trouble is always a filled dot in warning or danger. */
type SeatStatus = { tone: Tone; word: string; filled: boolean; dim?: boolean }
/** `elsewhere`: the session on screen is known to run on another account of this service, so the
 *  account new sessions start on is not the one in use, and says so. */
function seatStatus(seat: SeatRow, now: number, elsewhere = false): SeatStatus {
  if (seat.cooldownUntil && seat.cooldownUntil > now) return { tone: 'danger', word: 'limited', filled: true }
  const left = minLeft(seat, now)
  if (left !== undefined && left <= 10) return { tone: 'danger', word: 'drained', filled: true }
  if (left !== undefined && left <= 20) return { tone: 'warning', word: 'low', filled: true }
  if (seat.inUse) return { tone: 'success', word: 'active', filled: true }
  if (seat.active) return elsewhere ? { tone: 'success', word: 'new sessions', filled: false } : { tone: 'success', word: 'active', filled: true }
  // Orca-paused and not in use: not a standby, whatever its numbers.
  if (seat.heldOut) return { tone: 'neutral', word: 'paused in Orca', filled: false, dim: true }
  if (!seat.usage.known) return { tone: 'neutral', word: 'no data', filled: false, dim: true }
  return { tone: 'neutral', word: 'ready', filled: false }
}

/** The status light: a filled circle for the account in use, the same circle hollow for a
 *  standby in the same colour, muted when there is nothing to say. */
function StatusDot({ tone, filled, dim }: { tone: Tone; filled: boolean; dim?: boolean }) {
  // Never squeezed: beside a truncated name it would otherwise lose its gap.
  return (
    <Box shrink={false}>
      <Text size="xs" tone={tone} muted={!!dim}>
        {filled ? '●' : '○'}
      </Text>
    </Box>
  )
}

// ---- responsive layout --------------------------------------------------------------------
// Orca tells a components panel nothing about its width (no size, resize event or breakpoint),
// and the right sidebar runs from about 220 px to the whole window. So the layout responds by
// flow alone: a row's text side starts at a small width and grows into the free space, its
// controls keep their size, and the row wraps (controls to the right edge of the next line)
// when both do not fit. Wide panels get columns from `Grid minItemWidth`, and the whole panel
// stops at a readable width.

/** The narrowest a usage bar's track gets before its reading moves to the next line. */
const BAR_MIN = 40
/** The reading's width beside a bar ("100% left · 28m"), so the bars of one account line up. */
const READING_MIN = 96
/** The narrowest an account's name gets before its actions move to the next line. */
const NAME_MIN = 128
/** The narrowest a sentence gets beside its buttons before they move to the next line. */
const SENTENCE_MIN = 160
/** The panel's widest: past this, lines and bars get too long to read in one sweep. */
const PANEL_MAX = 960
/** A column's starting width: two fit side by side from a panel about 600 px wide, three from
 *  about 900. Alone on its line a column shrinks to the panel, so a narrow sidebar never
 *  scrolls sideways (Orca's `Grid minItemWidth` keeps its minimum even past the panel's edge). */
const COLUMN_MIN = 280
/** A column's widest, so a service or setting alone on the last line does not stretch out. */
const COLUMN_MAX = 480

/** Items one under another in a sidebar, side by side in columns once the panel is wide. */
function Columns({ items }: { items: readonly { key: string; node: OrcaNode }[] }) {
  return (
    <Box direction="row" align="start" gap="md" wrap>
      {items.map(({ key, node }) => (
        <Box key={key} grow width={COLUMN_MIN} maxWidth={COLUMN_MAX}>
          {node}
        </Box>
      ))}
    </Box>
  )
}

/** A sentence and its controls on one line, the controls at the right edge; when both do not
 *  fit, the controls wrap to the right edge of the next line. */
function SplitRow({ children, actions, min = SENTENCE_MIN }: { children: OrcaNode; actions: OrcaNode; min?: number }) {
  return (
    <Box direction="row" align="center" justify="end" gap="sm" wrap>
      <Box grow width={min}>
        {children}
      </Box>
      <Box direction="row" align="center" gap="xs" shrink={false}>
        {actions}
      </Box>
    </Box>
  )
}

/** One usage window on one line: its name, the bar, then headroom and reset. The bar is drawn
 *  as Orca's account switcher draws it: a thin rounded track, filled with what is left, green
 *  while healthy, yellow from 80 % used and red from 90 % used. */
function UsageBar({ name, window, now }: { name: string; window: Window | undefined; now?: number }) {
  const expired = !!window && (window.reset === true || (now !== undefined && typeof window.resetsAt === 'number' && window.resetsAt <= now))
  const left = expired ? 100 : percentLeft(window?.usedPercent)
  const tone = headroomTone(left)
  const reading = left === undefined ? '–' : `${left}% left`
  const resetsAt = !expired && typeof window?.resetsAt === 'number' ? window.resetsAt : null
  // Orca paints the fill solid. Components only tint a background but paint a border solid, so
  // the fill is two 2 px strips that are all border: one solid 4 px bar in the tone.
  const fill: Tone = tone === 'neutral' ? 'success' : tone
  // Responsive: the bar never shrinks below a readable track. In a narrow sidebar the reading
  // wraps under the bar, at the right edge, rather than squeezing the bar to a sliver.
  return (
    <Box direction="row" align="center" justify="end" gap="sm" wrap>
      <Box width={40} shrink={false}>
        <Text size="xs" muted truncate>
          {name}
        </Text>
      </Box>
      <Box grow width={BAR_MIN} height={4} radius="full" background="muted">
        {left ? (
          <Box width={`${left}%`} gap="none" radius="full">
            <Box height={2} radius="full" border={fill} />
            <Box height={2} radius="full" border={fill} />
          </Box>
        ) : null}
      </Box>
      <Box minWidth={READING_MIN} shrink={false} direction="row" justify="end" gap="xs">
        <Text size="xs" tone={tone} muted={tone === 'neutral'}>
          {reading}
        </Text>
        {resetsAt ? (
          <Text size="xs" muted>
            · <RelativeTime at={resetsAt} format="duration" muted />
          </Text>
        ) : null}
      </Box>
    </Box>
  )
}

/** Where the numbers come from, on one muted line, when it is worth saying. */
function SourceLine({ seat }: { seat: SeatRow }) {
  const { usage } = seat
  if (!usage.known) return null
  // A current reading needs no line, whether Orca or Live quota took it.
  if (usage.source === 'cached' || usage.source === 'projected') {
    return (
      <Text muted size="xs">
        Last reading {usage.asOf ? <RelativeTime at={usage.asOf} muted /> : null}
        {usage.source === 'projected' ? ' · a window has reset since' : ''}
        {reasonText(seat) ? ` · ${reasonText(seat)}` : ''}
      </Text>
    )
  }
  return null
}

/** Live quota could not ask the provider for this account: what to do, in one muted line. Only
 *  what needs a look; "this service cannot" is said once, in Settings. */
function DirectIssue({ seat, now }: { seat: SeatRow; now: number }) {
  const issue = seat.quotaLinked ? seat.directQuotaIssue : undefined
  if (!issue) return null
  const name = PROVIDER_NAME[seat.provider]
  const words =
    issue.reason === 'rate-limited'
      ? 'Live quota: rate-limited for now.'
      : issue.reason === 'stale-token'
        ? `Live quota: sign-in expired; it updates once ${name} renews it.`
        : issue.reason === 'sign-in'
          ? 'Live quota: no matching saved sign-in for this account.'
          : issue.reason === 'no-subscription'
            ? 'Live quota: Claude plan has ended or is unavailable for this account.'
            : issue.reason === 'native-sign-in-required'
            ? `Live quota: sign in to this account in ${name} first.`
            : issue.reason === 'no-usage-api'
              ? null
              : 'Live quota: could not check this account.'
  if (!words) return null
  return (
    <Text size="xs" tone="warning">
      {words}
      {issue.reason === 'rate-limited' && issue.retryAt > now ? (
        <>
          {' '}Retries <RelativeTime at={issue.retryAt} tone="warning" />.
        </>
      ) : null}
    </Text>
  )
}

/** The one look for a small action anywhere in the panel: small text in a clearly visible
 *  neutral outline, twice a hairline thick (Orca draws every border one line thin, so two
 *  bordered boxes sit inside one another), around a button with no outline of its own. `main`:
 *  the one stronger action of a question, a small solid button. */
function SmallAction({ label, tooltip, disabled, main, onPress }: { label: string; tooltip?: string; disabled?: boolean; main?: boolean; onPress: () => void }) {
  const props = { size: 'xs' as const, disabled: !!disabled, onPress, ...(tooltip ? { tooltip } : {}) }
  if (main) {
    return (
      <Button variant="solid" {...props}>
        {label}
      </Button>
    )
  }
  return (
    <Box border="neutral" radius="md" shrink={false}>
      <Box border="neutral" radius="md">
        <Button variant="ghost" {...props}>
          {label}
        </Button>
      </Box>
    </Box>
  )
}

function SeatCard({ seat, now, switchable, elsewhere }: { seat: SeatRow; now: number; switchable: boolean; elsewhere: boolean }) {
  const cooling = !!seat.cooldownUntil && seat.cooldownUntil > now
  const status = seatStatus(seat, now, elsewhere)
  const name = PROVIDER_NAME[seat.provider]
  const handOff = switchable && !(elsewhere ? seat.inUse : seat.active) && !cooling
  const draft = read(draftAsk)?.seatKey === seat.key ? read(draftAsk)!.draft : undefined
  const confirm = !draft && read(confirming) === seat.key
  const asking = !!draft || confirm
  return (
    <Box gap="xs" paddingY="xs">
      {/* Who, its state, and what can be done with it, on one line; its usage right under it. */}
      <Box direction="row" justify="end" align="center" gap="sm" wrap>
        {/* Who and its state on the left; the actions on the right edge, in line with the
            right edge of the bars. The name gives way first (truncated), its state never
            breaks; in a narrow sidebar the actions wrap to the right of the next line. */}
        <Box direction="row" align="center" gap="xs" grow width={NAME_MIN}>
          <StatusDot tone={status.tone} filled={status.filled} dim={status.dim} />
          <Text truncate>{seat.label}</Text>
          <Box shrink={false}>
            <Text size="xs" tone={status.tone} muted={!!status.dim}>
              {`· ${status.word}`}
            </Text>
          </Box>
        </Box>
        <Box direction="row" gap="xs" align="center" shrink={false}>
          {cooling ? (
            <SmallAction
              label="End cooldown"
              tooltip="Count this account as free again now"
              disabled={isBusy(`clear:${seat.key}`)}
              onPress={() => act(`clear:${seat.key}`, async () => {
                const server = read(snapshot)?.server
                await plugin.request('rotator.clearCooldown', { target: { seatKey: seat.key, ...(server ? { server } : {}) } })
              })}
            />
          ) : null}
          {/* While it asks, the question sits below and the button gives way to it. */}
          {handOff && !asking ? (
            <SmallAction
              label="Early hand off"
              tooltip={`Hand ${name} off to this account now, without waiting; automatic hand-off stays on and follows its usual rules`}
              disabled={moving()}
              onPress={() => {
                // One question at a time: an older one about unsent text is dropped.
                set(draftAsk, null)
                set(confirming, seat.key)
              }}
            />
          ) : null}
        </Box>
      </Box>
      {seat.usage.known ? (
        <Stack gap="xs">
          <UsageBar name="5h" window={seat.usage.session} now={now} />
          <UsageBar name="Week" window={seat.usage.weekly} now={now} />
          {seat.usage.monthly ? <UsageBar name="Month" window={seat.usage.monthly} now={now} /> : null}
          {/* Each model's own weekly window: one model used up is not the account used up. */}
          {modelBuckets(seat.usage).map((bucket) => (
            <UsageBar key={bucket.name} name={capital(bucket.name)} window={bucket} now={now} />
          ))}
          {/* The pace of use, when the last readings show one; half an hour or less takes a colour. */}
          {seat.runwayMs !== undefined ? (
            <Text size="xs" tone={seat.runwayMs <= 10 * 60_000 ? 'danger' : seat.runwayMs <= 30 * 60_000 ? 'warning' : 'neutral'} muted={seat.runwayMs > 30 * 60_000}>
              {capital(runwayWords(seat.runwayMs))}
            </Text>
          ) : null}
        </Stack>
      ) : (
        <Text muted size="xs">
          {reasonText(seat) ?? 'No usage yet: Orca reports it once this account runs.'}
        </Text>
      )}
      {/* Where the numbers come from, and a Live quota check that needs a look. */}
      <SourceLine seat={seat} />
      <DirectIssue seat={seat} now={now} />
      {cooling ? (
        <Text size="xs" tone="danger">
          {cooldownWords(seat.cooldownReason)} · ends <RelativeTime at={seat.cooldownUntil!} tone="danger" />
        </Text>
      ) : null}
      {/* A model's own limit hit here: that model is used up on this account, the account is not. */}
      {(seat.modelOut ?? []).filter((m) => m.until > now).map((m) => (
        <Text key={m.name} size="xs" tone="warning">
          {`${capital(m.name)} is used up here; other models still work`} · resets <RelativeTime at={m.until} tone="warning" />
        </Text>
      ))}
      {seat.heldOut ? (
        <Text size="xs" muted>
          Paused in Orca: automatic hand-offs skip this account.
        </Text>
      ) : null}
      {handOff && draft ? (
        <Box border="accent" radius="md" padding="sm" gap="sm">
          <Text size="sm" weight="medium">
            {draft.queued
              ? 'This session has queued messages that would be lost.'
              : `This session shows unsent text that cannot go along: “${shownDraft(draft.text)}”.`}
          </Text>
          <Text size="xs" muted>
            {draft.queued ? 'Hand off anyway?' : 'Hand off anyway? The text would be lost.'}
          </Text>
          <Row justify="end" gap="xs" wrap>
            <SmallAction label="Cancel" onPress={() => set(draftAsk, null)} />
            <SmallAction
              main
              label="Hand off anyway"
              disabled={moving()}
              onPress={() => {
                const asked = read(draftAsk)
                set(draftAsk, null)
                if (asked) void switchTo(seat.key, asked.draft)
              }}
            />
          </Row>
        </Box>
      ) : handOff && confirm ? (
        <Box border="accent" radius="md" padding="sm" gap="sm">
          <Text size="sm" weight="medium">{`Early hand off ${name} to ${seat.label}?`}</Text>
          <Text size="xs" muted>
            {`New ${name} sessions start here, and the session on screen moves if it is between turns. Automatic hand-off stays on and may move sessions again by its usual rules.`}
          </Text>
          <Row justify="end" gap="xs" wrap>
            <SmallAction label="Cancel" onPress={() => set(confirming, null)} />
            <SmallAction
              main
              label="Yes, hand off"
              disabled={moving()}
              onPress={() => {
                set(confirming, null)
                void switchTo(seat.key)
              }}
            />
          </Row>
        </Box>
      ) : null}
    </Box>
  )
}

// ---- settings -----------------------------------------------------------------------------

/** What is typed in a number or text setting and not saved yet (Enter or Save saves it). */
const drafts = atom<Record<string, string>>({})

function dropDraft(key: string): void {
  const rest = { ...read(drafts) }
  delete rest[key]
  set(drafts, rest)
}

function saveSetting(spec: SettingSpec, value: string | number | boolean): void {
  void act(
    `setting:${spec.key}`,
    async () => {
      set(settings, await plugin.request('rotator.settings', { key: spec.key, value }))
      dropDraft(spec.key)
      const shown = spec.kind === 'choice' ? (spec.options.find((o) => o.value === value)?.label ?? String(value)) : spec.kind === 'boolean' ? (value ? 'on' : 'off') : String(value) || 'empty'
      return `${spec.title}: ${shown}`
    },
    undefined,
    `setting:${spec.key}`
  )
}

/** One setting: its control, one muted line saying what the current value does (or why it does
 *  not apply right now), and the result of the last change made to it. */
function SettingRow({ spec, values }: { spec: SettingSpec; values: SettingValues }) {
  const value = values[spec.key] ?? spec.default
  const off = !applies(spec.when, values)
  const disabled = off || isBusy(`setting:${spec.key}`)
  let control: OrcaNode
  let help = spec.help
  let unsaved: OrcaNode = null
  if (spec.kind === 'choice') {
    // The options in their own order (as on Orca's Settings page), the default named.
    control = <Select label={spec.title} value={String(value)} options={spec.options.map((o) => ({ value: o.value, label: o.value === spec.default ? `${o.label} (Default)` : o.label }))} disabled={disabled} onChange={(v: string) => saveSetting(spec, v)} />
    help = spec.options.find((o) => o.value === value)?.help ?? spec.help
  } else if (spec.kind === 'boolean') {
    control = <Switch label={spec.title} checked={value === true} disabled={disabled} onChange={(v: boolean) => saveSetting(spec, v)} />
  } else {
    const typed = read(drafts)[spec.key]
    const label = spec.kind === 'number' && spec.unit ? `${spec.title} (${spec.unit})` : spec.title
    const valid = typed === undefined ? undefined : checked(spec, typed)
    control = (
      <Input
        label={label}
        value={typed ?? String(value)}
        {...(spec.kind === 'text' && spec.placeholder ? { placeholder: spec.placeholder } : {})}
        invalid={spec.kind === 'number' && typed !== undefined && valid === undefined}
        disabled={disabled}
        onChange={(v: string) => set(drafts, { ...read(drafts), [spec.key]: v })}
        onSubmit={(v: string) => {
          const ok = checked(spec, v)
          if (ok !== undefined) saveSetting(spec, ok)
        }}
      />
    )
    if (spec.kind === 'number') help = `${help} ${spec.min}–${spec.max}${spec.unit ? ` ${spec.unit}` : ''}.`
    // Typed and not saved: said in the accent, with Save and Undo, so it is not left behind.
    if (typed !== undefined && typed !== String(value)) {
      unsaved = (
        <SplitRow
          min={120}
          actions={
            <>
              <SmallAction label="Undo" onPress={() => dropDraft(spec.key)} />
              <SmallAction main label="Save" disabled={disabled || valid === undefined} onPress={() => valid !== undefined && saveSetting(spec, valid)} />
            </>
          }
        >
          <Text size="xs" tone={valid === undefined ? 'danger' : 'accent'}>
            {valid === undefined && spec.kind === 'number'
              ? `Not saved: enter a number, ${spec.min}–${spec.max}.`
              : spec.kind === 'number' && String(valid) !== typed.trim()
                ? `Not saved yet. Saves as ${valid} (${spec.min}–${spec.max}).`
                : 'Not saved yet. Press Enter or Save.'}
          </Text>
        </SplitRow>
      )
    }
  }
  return (
    <Stack gap="xs">
      {control}
      {unsaved ?? (
        <Text size="xs" muted>
          {off ? spec.when!.why : help}
        </Text>
      )}
      {spec.key === 'timing' && value === 'early' && read(snapshot)?.userHere ? (
        <Text size="xs" tone="warning">
          Right now you are using Orca, so sessions hand off only at a limit.
        </Text>
      ) : null}
      <NoteLine at={`setting:${spec.key}`} />
    </Stack>
  )
}

/** The basic settings about where usage readings come from, under their own heading. */
const USAGE_KEYS = ['direct_quota', 'console_statusline']

/** Advanced, in groups. A key not named here (a setting added later) goes under Other. */
const ADVANCED_GROUPS: { title: string; keys: string[] }[] = [
  { title: 'Early hand-offs', keys: ['away_minutes', 'early_minutes', 'early_percent_left', 'idle_minutes', 'switch_cooldown_minutes'] },
  { title: 'Session on screen', keys: ['active_countdown_seconds', 'active_presence_seconds', 'active_reminder_minutes'] },
  { title: 'Limits and errors', keys: ['exact_resume', 'restore_unsent_text', 'protect_background_jobs', 'auto_message', 'max_api_retries', 'model_fallback', 'model_window_policy', 'default_cooldown_minutes'] },
  { title: 'Other', keys: [] }
]

function advancedGroups(): { title: string; specs: SettingSpec[] }[] {
  const named = new Set(ADVANCED_GROUPS.flatMap((g) => g.keys))
  return ADVANCED_GROUPS.map((g) => ({
    title: g.title,
    specs: g.keys.length ? ADVANCED_SETTINGS.filter((s) => g.keys.includes(s.key)) : ADVANCED_SETTINGS.filter((s) => !named.has(s.key))
  })).filter((g) => g.specs.length > 0)
}

/** One group of advanced settings. When none of them applies, the group says why once instead of
 *  showing a column of greyed-out fields. */
function SettingGroup({ title, specs, values }: { title: string; specs: SettingSpec[]; values: SettingValues }) {
  const allOff = specs.every((s) => s.when && !applies(s.when, values))
  return (
    <Stack gap="sm">
      <Heading level={3}>{title}</Heading>
      {allOff ? (
        <Text size="xs" muted>
          {[...new Set(specs.map((s) => s.when!.why))].join(' ')}
        </Text>
      ) : (
        specs.map((spec) => <SettingRow key={spec.key} spec={spec} values={values} />)
      )}
    </Stack>
  )
}

/** Where to read more, at the bottom of the Settings and Update tabs: the product page first,
 *  then the source and issues. */
function AboutLine() {
  return (
    <Stack gap="sm">
      <Separator />
      <Row gap="sm" align="center" wrap>
        <Text size="xs" muted>{`OAH v${VERSION}`}</Text>
        <Link href={WEBSITE_URL}>Website</Link>
        <Link href={REPOSITORY_URL}>Source</Link>
        <Link href={`${REPOSITORY_URL}/issues`}>Issues</Link>
      </Row>
    </Stack>
  )
}

type LocalRecoveryUiSpec = {
  prefix: 'opencode' | 'hermes'
  title: string
  serviceName: string
  providersSummary: string
  specs: readonly SettingSpec[]
  catalogAtom: typeof opencodeCatalog
  catalogRpc: 'rotator.opencodeCatalog' | 'rotator.hermesCatalog'
  refreshCatalog: (force?: boolean) => void
  noteAt: string
}

const OPENCODE_UI: LocalRecoveryUiSpec = {
  prefix: 'opencode',
  title: 'OpenCode local recovery',
  serviceName: 'OpenCode',
  providersSummary: 'Ollama, LM Studio, vLLM, llama.cpp, or custom local providers',
  specs: OPENCODE_SETTINGS,
  catalogAtom: opencodeCatalog,
  catalogRpc: 'rotator.opencodeCatalog',
  refreshCatalog: askOpenCodeCatalog,
  noteAt: 'opencode-settings'
}

const HERMES_UI: LocalRecoveryUiSpec = {
  prefix: 'hermes',
  title: 'Hermes local recovery',
  serviceName: 'Hermes',
  providersSummary: 'LM Studio, Ollama, vLLM, llama.cpp, or custom local providers',
  specs: HERMES_SETTINGS,
  catalogAtom: hermesCatalog,
  catalogRpc: 'rotator.hermesCatalog',
  refreshCatalog: askHermesCatalog,
  noteAt: 'hermes-settings'
}

function saveLocalRecoveryKey(ui: LocalRecoveryUiSpec, key: string, value: string | number | boolean, note?: string): void {
  void act(
    `setting:${key}`,
    async () => {
      set(settings, await plugin.request('rotator.settings', { key, value }))
      dropDraft(key)
      ui.refreshCatalog(true)
      return note
    },
    undefined,
    ui.noteAt
  )
}

function LocalRecoverySettingsSection({ ui, values }: { ui: LocalRecoveryUiSpec; values: SettingValues }) {
  const catalog = read(ui.catalogAtom)
  const k = (suffix: string) => `${ui.prefix}_${suffix}`
  const specOf = (key: string) => ui.specs.find((s) => s.key === key)!
  const selected = parseListSetting(values[k('selected_models')])
  const excluded = parseListSetting(values[k('excluded_models')])
  const customProviders = parseListSetting(values[k('custom_local_providers')])
  const allDetected = values[k('all_detected')] === true
  const overrides = parseWorkspaceOverrides(values[k('workspace_overrides')])
  const wsKey = catalog?.workspaceKey
  const hasWsOverride = !!(wsKey && overrides[wsKey])

  const toggleModel = (modelKey: string, currentlyEligible: boolean) => {
    if (allDetected) {
      const nextExcl = currentlyEligible
        ? [...new Set([...excluded, modelKey])]
        : excluded.filter((m) => m !== modelKey)
      saveLocalRecoveryKey(ui, k('excluded_models'), nextExcl.join(', '), `${modelKey}: ${currentlyEligible ? 'excluded' : 'included'}`)
    } else {
      const nextSel = currentlyEligible
        ? selected.filter((m) => m !== modelKey)
        : [...new Set([...selected, modelKey])]
      saveLocalRecoveryKey(ui, k('selected_models'), nextSel.join(', '), `${modelKey}: ${currentlyEligible ? 'removed' : 'selected'}`)
    }
  }

  const toggleCustomProvider = (providerId: string, currentlyCustom: boolean) => {
    const next = currentlyCustom
      ? customProviders.filter((p) => p.toLowerCase() !== providerId.toLowerCase())
      : [...new Set([...customProviders, providerId])]
    saveLocalRecoveryKey(ui, k('custom_local_providers'), next.join(', '), `${providerId}: ${currentlyCustom ? 'not local' : 'marked local'}`)
  }

  const toggleWorkspaceOverride = () => {
    if (!wsKey) return
    const next = { ...overrides }
    if (hasWsOverride) {
      delete next[wsKey]
      saveLocalRecoveryKey(ui, k('workspace_overrides'), Object.keys(next).length ? JSON.stringify(next) : '', 'Workspace now inherits global local models')
    } else {
      next[wsKey] = {
        allDetected,
        selectedModels: catalog?.eligible.length ? catalog.eligible : selected,
        excludedModels: excluded
      }
      saveLocalRecoveryKey(ui, k('workspace_overrides'), JSON.stringify(next), 'Saved workspace override from current eligible models')
    }
  }

  return (
    <Stack gap="sm">
      <SplitRow
        actions={
          <SmallAction
            label="Refresh models"
            disabled={isBusy(`${ui.prefix}-catalog`)}
            onPress={() =>
              act(
                `${ui.prefix}-catalog`,
                async () => {
                  set(ui.catalogAtom, await plugin.request(ui.catalogRpc, {}))
                  return `${ui.serviceName} models refreshed`
                },
                undefined,
                ui.noteAt
              )
            }
          />
        }
      >
        <Heading level={2}>{ui.title}</Heading>
      </SplitRow>
      <Text size="xs" muted>
        {`Automatically retries transient failures on local ${ui.serviceName} models (${ui.providersSummary}) without switching models. Selecting models or enabling All detected local models turns recovery on.`}
      </Text>
      <SettingRow spec={specOf(k('all_detected'))} values={values} />
      <Columns
        items={[
          { key: k('max_retries'), node: <SettingRow spec={specOf(k('max_retries'))} values={values} /> },
          { key: k('continue_prompt'), node: <SettingRow spec={specOf(k('continue_prompt'))} values={values} /> }
        ]}
      />
      {catalog?.available ? (
        <Stack gap="xs">
          {wsKey ? (
            <SplitRow
              actions={
                <SmallAction
                  label={hasWsOverride ? 'Use global list' : 'Override for this workspace'}
                  onPress={toggleWorkspaceOverride}
                />
              }
            >
              <Text size="xs" muted>
                {hasWsOverride
                  ? 'This workspace uses its own eligible-model override.'
                  : 'This workspace inherits the global eligible-model list.'}
              </Text>
            </SplitRow>
          ) : null}
          {catalog.localModels.length > 0 ? (
            <Stack gap="xs">
              <Text size="xs" weight="semibold" muted>
                {`Detected local models (${catalog.eligible.length} eligible)`}
              </Text>
              {catalog.localModels.map((m) => (
                <Box key={m.key} border radius="md" padding="xs" gap="xs">
                  <SplitRow
                    actions={
                      <SmallAction
                        label={m.eligible ? 'Exclude' : 'Include'}
                        onPress={() => toggleModel(m.key, m.eligible)}
                      />
                    }
                  >
                    <Row gap="xs" align="center" wrap>
                      <Text size="xs" weight="medium">
                        {m.key}
                      </Text>
                      <Badge tone={m.available ? (m.eligible ? 'success' : 'neutral') : 'warning'}>
                        {!m.available ? 'unavailable' : m.eligible ? 'on' : 'off'}
                      </Badge>
                    </Row>
                  </SplitRow>
                </Box>
              ))}
            </Stack>
          ) : (
            <Text size="xs" muted>
              {`No local models detected from ${ui.providersSummary} yet.`}
            </Text>
          )}
          {catalog.providers.filter((p) => !p.knownLocal).length > 0 ? (
            <Stack gap="xs">
              <Text size="xs" weight="semibold" muted>
                {`Other ${ui.serviceName} providers`}
              </Text>
              {catalog.providers
                .filter((p) => !p.knownLocal)
                .map((p) => (
                  <SplitRow
                    key={p.id}
                    actions={
                      <SmallAction
                        label={p.customLocal ? 'Unmark local' : 'Mark local'}
                        onPress={() => toggleCustomProvider(p.id, p.customLocal)}
                      />
                    }
                  >
                    <Row gap="xs" align="center">
                      <Text size="xs">{p.name}</Text>
                      <Text size="xs" muted>
                        {`(${p.id})`}
                      </Text>
                      {p.customLocal ? <Badge tone="success">local</Badge> : null}
                    </Row>
                  </SplitRow>
                ))}
            </Stack>
          ) : null}
        </Stack>
      ) : catalog && !catalog.available ? (
        <Text size="xs" muted>
          {`${ui.serviceName} local service was not reached; you can still edit eligible models and custom local providers below.`}
        </Text>
      ) : null}
      <Collapsible title="Manual lists & workspace overrides" description="Edit eligible models, exclusions, custom local providers, or per-workspace overrides directly.">
        <Stack gap="md">
          <SettingRow spec={specOf(k('selected_models'))} values={values} />
          <SettingRow spec={specOf(k('excluded_models'))} values={values} />
          <SettingRow spec={specOf(k('custom_local_providers'))} values={values} />
          <SettingRow spec={specOf(k('workspace_overrides'))} values={values} />
        </Stack>
      </Collapsible>
      <NoteLine at={ui.noteAt} />
    </Stack>
  )
}

function SettingsView() {
  const values = read(settings)
  if (!values) {
    if (read(settingsMissing)) {
      return (
        <Callout tone="warning" title="Couldn't load settings">
          <Stack gap="xs">
            <Text size="xs">The OAH worker did not respond.</Text>
            <Row gap="xs">
              <Button variant="outline" onPress={() => { set(settingsMissing, false); askSettings() }}>
                Try again
              </Button>
            </Row>
          </Stack>
        </Callout>
      )
    }
    return <Skeleton shape="text" lines={4} label="Loading settings" />
  }
  return (
    <Stack gap="md">
      {/* What matters most first: how and when sessions hand off. */}
      {/* One column in a sidebar; side by side once the panel is wide enough for two. */}
      <Heading level={2}>Hand-off</Heading>
      <Columns
        items={BASIC_SETTINGS.filter((spec) => !USAGE_KEYS.includes(spec.key)).map((spec) => ({
          key: spec.key,
          node: <SettingRow spec={spec} values={values} />
        }))}
      />
      {/* Where usage comes from and where it is shown: Live quota, then the Claude status line,
          which shows that usage in Claude Code. */}
      <Heading level={2}>Usage</Heading>
      <Columns
        items={BASIC_SETTINGS.filter((spec) => USAGE_KEYS.includes(spec.key)).map((spec) => ({
          key: spec.key,
          node: <SettingRow spec={spec} values={values} />
        }))}
      />
      <Collapsible title="Advanced" description="Fine-tuning. The defaults suit most people.">
        <Stack gap="lg">
          {advancedGroups().map((g) => (
            <SettingGroup key={g.title} title={g.title} specs={g.specs} values={values} />
          ))}
        </Stack>
      </Collapsible>
      <LocalRecoverySettingsSection ui={OPENCODE_UI} values={values} />
      <LocalRecoverySettingsSection ui={HERMES_UI} values={values} />
      <Text size="xs" muted>
        The same settings are on Orca's Settings page under Plugins → Auto Hand-off.
      </Text>
      <AboutLine />
    </Stack>
  )
}

function ServiceSection({ provider, seats, snap, now }: { provider: Provider; seats: Snapshot['seats']; snap: Snapshot; now: number }) {
  const displaySeats = seats
  const orcaOff = !snap.held && !!snap.orcaAutoSwitchOff?.includes(provider)
  const on = !orcaOff && snap.services?.[provider] !== false
  const name = PROVIDER_NAME[provider]
  // Ready means there is room to hand off to: a limited account (cooling down) and a drained one
  // (10 % or less left in a window) are not, and are counted apart. Nor is one paused in Orca,
  // whatever its numbers: automatic hand-offs skip it.
  const elsewhere = seats.some((s) => s.inUse)
  const states = seats.map((s) => seatStatus(s, now, elsewhere).word)
  const limited = states.filter((w) => w === 'limited').length
  const drained = states.filter((w) => w === 'drained').length
  const held = seats.filter((s, i) => s.heldOut && states[i] !== 'limited' && states[i] !== 'drained').length
  const summary = [
    `${seats.length - limited - drained - held} of ${seats.length} ready`,
    drained ? `${drained} drained` : null,
    limited ? `${limited} limited` : null,
    held ? `${held} paused in Orca` : null
  ]
    .filter(Boolean)
    .join(' · ')
  const rank: Tone[] = ['danger', 'warning', 'success', 'neutral']
  const active = seats.find((s) => s.inUse) ?? seats.find((s) => s.active)
  // The service light follows the account in use; with none in use, the worst standby.
  const light: SeatStatus = active
    ? seatStatus(active, now, elsewhere)
    : { tone: rank.find((t) => seats.some((s) => seatStatus(s, now, elsewhere).tone === t)) ?? 'neutral', word: '', filled: false, dim: true }
  // The service of the agent the user is working with (see `Snapshot.focused`) is outlined in
  // the accent so it stands out from the other services at a glance. No wash behind any service:
  // colour is kept for state, and the brand tile carries the brand.
  const focused = snap.focused === provider
  return (
    <Box border={focused ? 'accent' : true} radius="lg" padding="sm" gap="xs">
      {/* The header: the service and its own switch on one line; under it, how many accounts
          have room. The switch is shown only with more than one account (nothing to switch to
          otherwise), unless it was turned off elsewhere (Orca's Settings page), so it can be
          turned on again; and not while every service only counts as off (`Snapshot.held`):
          nobody turned it off, and the callout at the top says why. */}
      <Row justify="between" align="center" gap="sm" wrap>
        <Row gap="xs" align="center">
          <Box width={12} height={12} shrink={false}>
            <Image src={brandMark(provider)} alt="" size="full" fit="contain" />
          </Box>
          <Text size="xs" weight="semibold" muted>
            {name.toUpperCase()}
          </Text>
          {/* Right after the service name: the service of the agent in the focused terminal. */}
          {focused ? (
            <Text size="xs" weight="medium">
              · on screen
            </Text>
          ) : null}
        </Row>
        {!snap.held && !orcaOff && (seats.length > 1 || !on) ? (
          <Switch
            key={`auto-${provider}`}
            label="Auto hand-off"
            checked={on}
            disabled={isBusy(`service:${provider}`)}
            onChange={(enabled: boolean) =>
              act(`service:${provider}`, async () => {
                const { services } = await plugin.request('rotator.setService', { provider, enabled })
                const current = read(snapshot)
                if (current) show({ ...current, services })
                return `${name}: automatic hand-off ${enabled ? 'on' : 'off'}`
              })
            }
          />
        ) : null}
      </Row>
      {/* The service light follows the account in use, as the summary beside it does. "Hand off"
          moves the session in the focused terminal, so only that terminal's service offers it;
          the others say where it is. */}
      <Row gap="xs" align="center">
        <StatusDot tone={light.tone} filled={light.filled} dim={light.dim} />
        <Text size="xs" muted>
          {!focused && seats.length > 1 ? `${summary} · hand off by hand from ${/^[aeiou]/i.test(name) ? 'an' : 'a'} ${name} terminal` : summary}
        </Text>
      </Row>
      {orcaOff ? (
        <Text size="xs" tone="warning">
          {`Automatic switching for ${name} is off in Orca Settings → AI Provider Accounts.`}
        </Text>
      ) : !on && !snap.held ? (
        <Text size="xs" tone="warning">
          {`Automatic hand-off for ${name} is off: limits are not handled.`}
        </Text>
      ) : null}
      <ChatLines provider={provider} snap={snap} />
      {provider === 'antigravity' && seats.length < 2 ? (
        <Text muted size="xs">
          To add another Antigravity account, save each sign-in in Orca Settings → AI Provider Accounts, then refresh.
        </Text>
      ) : null}
      {/* The active account first, the others in Orca's saved order. */}
      {displaySeats.map((s) => (
        <Stack key={s.key} gap="none">
          <Separator />
          <SeatCard
            seat={s}
            now={now}
            switchable={focused && seats.length > 1}
            elsewhere={elsewhere}
          />
        </Stack>
      ))}
    </Box>
  )
}

/** The heads-up for the session on screen: its account is nearly used up, and it is not handed
 *  off early by itself. *Hand off* is the Accounts tab's own early hand-off to that account (the
 *  session on screen moves, unsent text asked about as there); *Dismiss* hides it until the
 *  session's next turn. */
function LowOnScreen({ snap }: { snap: Snapshot }) {
  const low = snap.lowOnScreen
  if (!low || (low.server ?? undefined) !== snap.server || !snap.seats.some((s) => s.key === low.to)) return null
  const name = (key: string) => snap.seats.find((s) => s.key === key)?.label ?? key
  return (
    <Callout tone="warning" title="Account nearly used up">
      <SplitRow
        actions={
          <>
            <SmallAction label="Dismiss" disabled={moving()} onPress={() => act(`dismiss:${low.terminalId}`, async () => {
              await plugin.request('rotator.dismissLow', { terminalId: low.terminalId })
            })} />
            <SmallAction main label="Hand off" disabled={moving()} onPress={() => switchTo(low.to)} />
          </>
        }
      >
        <Text size="sm">{`${name(low.from)} is nearly used up (${low.why}). Hand this session off to ${name(low.to)} before your next prompt?`}</Text>
      </SplitRow>
    </Callout>
  )
}

function Accounts({ snap }: { snap: Snapshot }) {
  const now = Date.now()
  const groups = accountGroups(snap, now)
  // Accounts belong to the Orca that runs the agent: for a project on a paired server the tab
  // shows that server's accounts and says so, since they differ from this computer's.
  const where = (
    <>
      {snap.server ? (
        <Callout tone={snap.serverPaused ? 'warning' : 'neutral'} title={`Remote Orca server: ${snap.server}`}>
          <SplitRow
            actions={
              <SmallAction
                label={snap.serverPaused ? 'Resume automation' : 'Pause on this server'}
                tooltip={
                  snap.serverPaused
                    ? `Let this computer's OAH hand off sessions on ${snap.server} automatically again`
                    : `Stop this computer's OAH from automatically handing off sessions on ${snap.server} (use this if ${snap.server} runs its own OAH)`
                }
                disabled={isBusy(`serverPause:${snap.server}`)}
                onPress={() =>
                  act(`serverPause:${snap.server}`, async () => {
                    await plugin.request('rotator.setServerPaused', { server: snap.server!, paused: !snap.serverPaused })
                  })
                }
              />
            }
          >
            <Text size="xs" muted>
              {snap.serverPaused
                ? `Automatic hand-off from this computer is paused for ${snap.server} (manual actions still work).`
                : `This project runs on Orca server ${snap.server}; the accounts below are that server's.`}
            </Text>
          </SplitRow>
        </Callout>
      ) : null}
      {snap.sshHost ? (
        <Callout tone="warning" title={`This project runs on SSH target ${snap.sshHost}`}>
          Orca manages no accounts there: its agents use that machine's own login, so the accounts below do not apply to it and its sessions are left alone.
        </Callout>
      ) : null}
      <LowOnScreen snap={snap} />
    </>
  )
  if (groups.length === 0) {
    return (
      <Stack gap="md">
        {where}
        <EmptyState title="No accounts" description="Manage sign-ins in Orca Settings → AI Provider Accounts." icon="agent">
          <SmallAction label="Refresh" disabled={isBusy('refresh')} onPress={() => act('refresh', () => load(true))} />
        </EmptyState>
      </Stack>
    )
  }
  return (
    <Stack gap="md">
      {where}
      {/* One service under another in a sidebar; side by side once the panel is wide. */}
      <Columns
        items={groups.map(({ provider, seats }) => ({
          key: provider,
          node: <ServiceSection provider={provider} seats={seats} snap={snap} now={now} />
        }))}
      />
    </Stack>
  )
}

// ---- history ------------------------------------------------------------------------------

/** The day an entry belongs to, as a heading: Today, Yesterday, then the weekday and date. */
function dayLabel(at: number, now: number): string {
  const start = (t: number) => {
    const d = new Date(t)
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  }
  const days = Math.round((start(now) - start(at)) / 86_400_000)
  if (days <= 0) return 'Today'
  if (days === 1) return 'Yesterday'
  return new Date(at).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' })
}

function History({ snap }: { snap: Snapshot }) {
  const labelFor = (h: Snapshot['history'][number], key: string | undefined) =>
    (h.server ?? undefined) === snap.server ? (snap.seats.find((s) => s.key === key)?.label ?? key ?? '') : (key ?? '')
  const entries = [...snap.history].reverse()
  if (entries.length === 0) {
    return (
      <Stack gap="sm">
        <Box maxWidth={360}>
          <Image src="assets/brand/oah-flow.png" alt="An account hand-off moving a session to an account with room" size="full" fit="contain" />
        </Box>
        <EmptyState title="No hand-offs yet" description="Hand-offs of the last 7 days appear here." icon="activity" />
      </Stack>
    )
  }
  const now = Date.now()
  // *Move back* goes with the newest hand-off that resumed a session on the focused server, for a
  // few minutes, while the account it left is not cooling.
  const newest = entries.find((h) => h.result === 'resumed' && (h.server ?? undefined) === snap.server)
  const left = snap.seats.find((s) => s.key === newest?.from)
  const back =
    newest?.terminalId && left && now - newest.at < MOVE_BACK_MS && !(left.cooldownUntil && left.cooldownUntil > now) ? newest : undefined
  return (
    <Stack gap="xs">
      <Text size="xs" muted>
        {`Last 7 days · ${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}`}
      </Text>
      {/* The whole tab: the panel scrolls, not a box of its own. Entries under their day. */}
      <Stack gap="none">
        {entries.map((h, i) => {
          const day = dayLabel(h.at, now)
          const first = i === 0 || dayLabel(entries[i - 1]!.at, now) !== day
          return (
            <Stack key={`${h.at}-${i}`} gap="none">
              {first ? (
                <Box paddingY={i === 0 ? 'none' : 'sm'}>
                  <Text size="xs" weight="semibold" muted>
                    {day}
                  </Text>
                </Box>
              ) : null}
              <Separator />
              <Box paddingY="sm" gap="none">
                <SplitRow min={140} actions={<RelativeTime at={h.at} format="short" muted />}>
                  <Row gap="xs" align="center" wrap>
                    <Text size="sm" weight="medium">
                      {HISTORY_PROVIDER_NAME[h.provider] ?? h.provider} · {REASON_WORDS[h.reason] ?? h.reason}
                      {(h.server ?? undefined) !== snap.server ? ` · ${h.server ?? 'this machine'}` : ''}
                    </Text>
                    <Badge tone={RESULT_TONE[h.result] ?? 'neutral'}>{resultWords(h)}</Badge>
                  </Row>
                </SplitRow>
                <Text size="xs" muted truncate>
                  {h.to && h.to !== h.from ? `${labelFor(h, h.from)} → ${labelFor(h, h.to)}` : labelFor(h, h.from)}
                </Text>
                {h === back ? (
                  <SplitRow actions={<SmallAction label="Move back" disabled={moving()} onPress={() => moveBack(h.terminalId!)} />}>
                    <Text size="xs" muted>
                      {`Not what you wanted? Move the session back to ${labelFor(h, h.from)}.`}
                    </Text>
                  </SplitRow>
                ) : null}
                {h.why ? <Text size="xs">{capital(h.why)}</Text> : null}
                {h.detail ? (
                  <Text size="xs" muted>
                    {h.detail}
                  </Text>
                ) : null}
                {/* A session a failed hand-off left without a pane: the command that resumes it, to copy. */}
                {h.resume ? (
                  <Stack gap="xs">
                    <Text size="xs" tone="warning">
                      To continue the session, open a new tab and run:
                    </Text>
                    <Code block>{h.resume}</Code>
                  </Stack>
                ) : null}
                {/* Unsent text that went with the session and could not be put back: kept whole, to copy. */}
                {h.unsent ? (
                  <Stack gap="xs">
                    <Text size="xs" tone="warning">
                      Your unsent text, not put back:
                    </Text>
                    <Code block>{h.unsent}</Code>
                  </Stack>
                ) : null}
              </Box>
            </Stack>
          )
        })}
      </Stack>
    </Stack>
  )
}

// ---- panel --------------------------------------------------------------------------------

/** *Hand off now*: the worker says why, when it could not hand the session off. */
function handOffNow(terminalId: string): Promise<void> {
  return act(`now:${terminalId}`, async () => (await plugin.request('rotator.handoffNow', { terminalId })).message)
}

/** *Keep text in History and hand off*: the text as shown goes back with the request, so the worker
 *  hands off only while the input box still holds exactly that. */
function keepTextHandOff(terminalId: string, text: string): Promise<void> {
  return act(`keep:${terminalId}`, async () => (await plugin.request('rotator.keepTextHandoff', { terminalId, acceptDraft: text }, { timeoutMs: SWITCH_TIMEOUT_MS })).message)
}

/** *Wait here for reset*: the session waits for its own account and continues there. */
function waitHere(terminalId: string): Promise<void> {
  return act(`stay:${terminalId}`, async () => (await plugin.request('rotator.waitHere', { terminalId })).message)
}

/** The chats of a service in Orca's chat view (`Snapshot.chats`): they follow the selected
 *  account by themselves, so they are only counted. */
function ChatLines({ provider, snap }: { provider: Provider; snap: Snapshot }) {
  const chats = (snap.chats ?? []).filter((c) => c.provider === provider).length
  if (!chats) return null
  return (
    <Text size="xs" muted>
      {`${chats === 1 ? '1 chat in use: it runs' : `${chats} chats in use: they run`} on the selected account from the next message, and Orca continues one that stopped at a limit.`}
    </Text>
  )
}

/** *Move back*: the newest hand-off's session goes back to the account it left. */
function moveBack(terminalId: string): Promise<void> {
  return act(`back:${terminalId}`, async () => (await plugin.request('rotator.moveBack', { terminalId }, { timeoutMs: SWITCH_TIMEOUT_MS })).message)
}

/** What a waiting session's input box holds is more than plain text: queued messages, or a pasted
 *  image or block, which keeping the text in History cannot keep. */
const notPlain = (w: Snapshot['waiting'][number]) => !!w.queued || /\[(Image|Pasted text)[^\]]*#\d+/.test(w.draft ?? '')

/** *Wait here for reset* is offered for a session waiting at a limit (not a sign-in problem, nor
 *  a wait it chose already) whose account is listed: it can wait for that account instead. */
const canWaitHere = (w: Snapshot['waiting'][number], snap: Snapshot) =>
  w.hold === undefined &&
  (w.server ?? undefined) === snap.server &&
  (w.reason === undefined || w.reason === 'rate_limit' || w.reason === 'model_cap') &&
  !!w.fromSeat &&
  snap.seats.some((s) => s.key === w.fromSeat)

/** *Not now*: the session on screen waits for another tab, with no countdown. */
function notNow(terminalId: string): Promise<void> {
  return act(`decline:${terminalId}`, async () => {
    await plugin.request('rotator.declineHandoff', { terminalId })
    return 'It waits until you switch to another tab'
  })
}

function Waiting({ snap }: { snap: Snapshot }) {
  if (snap.waiting.length === 0) return null
  const sameServer = (w: Snapshot['waiting'][number]) => (w.server ?? undefined) === snap.server
  // Paused, or the service off: nothing hands off by itself, so no countdown is shown as if it ran.
  const stopped = (w: Snapshot['waiting'][number]) =>
    snap.paused || (sameServer(w) && (snap.serverPaused || snap.services?.[w.agent] === false || !!snap.orcaAutoSwitchOff?.includes(w.agent)))
  const stoppedWords = (w: Snapshot['waiting'][number]) =>
    snap.paused
      ? 'Automatic hand-off is paused, so it waits until you turn it on.'
      : sameServer(w) && snap.serverPaused
        ? `Automatic hand-off from this computer is paused for ${snap.server}, so it waits.`
        : sameServer(w) && snap.held
          ? `${HELD_WORDS[snap.held]?.title ?? 'Auto Hand-off is not ready'}, so it waits.`
          : sameServer(w) && snap.orcaAutoSwitchOff?.includes(w.agent)
            ? `Automatic switching for ${PROVIDER_NAME[w.agent] ?? w.agent} is off in Orca Settings → AI Provider Accounts, so it waits.`
            : `Automatic hand-off is off for ${PROVIDER_NAME[w.agent] ?? w.agent}, so it waits until you turn it on.`
  // Text that cannot go along keeps the session where it is whatever is answered: its line says
  // that, not the question or a countdown.
  // (Asked under "Ask me first" and the setting changed since: its line then says what the new
  // setting does, without the question's "then counts down".)
  const asks = (w: Snapshot['waiting'][number]) => w.activeSince !== undefined && w.asked && !w.declined && !w.draftAt && !w.jobsAt && (snap.activeTerminal ?? 'ask') === 'ask'
  // A hand-off at a limit that is tried again at the next look (the last look found the session
  // busy or being typed in, or the hand-off failed and another account is next).
  const retrying = (w: Snapshot['waiting'][number]) => w.reason !== undefined && w.reason !== 'reset' && w.activeSince === undefined && !w.draftAt && !w.jobsAt
  // Held for jobs in its tab: only the user's answer (or the jobs ending) moves it.
  const forJobs = (w: Snapshot['waiting'][number]) => w.jobsAt !== undefined && !w.jobsOk && !w.draftAt
  const name = (key: string | undefined, w?: Snapshot['waiting'][number]) =>
    (!w || sameServer(w) ? snap.seats.find((s) => s.key === key)?.label : undefined) ?? key ?? 'its account'
  const held = snap.waiting.some((w) => w.activeSince !== undefined || w.draftAt !== undefined || forJobs(w) || retrying(w))
  const asking = snap.waiting.some(asks)
  return (
    <Callout tone="warning" title={asking ? 'Hand off the session on screen?' : held ? 'Waiting to hand off' : 'Waiting for a limit to reset'}>
      <Stack gap="xs">
        {snap.waiting.map((w) =>
          // "Ask me first": the question, until it is answered (or the session moves).
          asks(w) ? (
            <Stack key={w.terminalId} gap="xs">
              <Text size="sm" weight="medium">
                {w.reason === 'reset'
                  ? `An account is free again for the ${PROVIDER_NAME[w.agent] ?? w.agent} session on screen. Hand it off now?`
                  : `${PROVIDER_NAME[w.agent] ?? w.agent} hit its limit in the session on screen. Hand it off to another account now?`}
              </Text>
              <Text size="xs" muted>
                {stopped(w) ? (
                  stoppedWords(w)
                ) : w.countdownUntil !== undefined ? (
                  <>
                    If you do not answer, it hands off <RelativeTime at={w.countdownUntil} />.
                  </>
                ) : (
                  'If you do not answer, it waits while you are using Orca, then counts down.'
                )}
              </Text>
              <Row justify="end" gap="xs" wrap>
                {canWaitHere(w, snap) ? <SmallAction label="Wait here for reset" disabled={moving()} onPress={() => waitHere(w.terminalId)} /> : null}
                <SmallAction label="Not now" disabled={moving()} onPress={() => notNow(w.terminalId)} />
                <SmallAction main label="Hand off now" disabled={moving()} onPress={() => handOffNow(w.terminalId)} />
              </Row>
            </Stack>
          ) : (
          // The sentence first; its buttons at the right edge, or under it in a narrow sidebar
          // (where the buttons themselves wrap too).
          <Box key={w.terminalId} direction="row" align="center" justify="end" gap="sm" wrap>
            <Box grow width={SENTENCE_MIN}>
              <Text size="xs">
                {stopped(w) ? (
                  <>
                    {PROVIDER_NAME[w.agent] ?? w.agent} session waits. {stoppedWords(w)}
                  </>
                ) : w.draftAt && w.unchecked ? (
                  <>{PROVIDER_NAME[w.agent] ?? w.agent} session hands off once Orca can say that it is between turns with an empty input box</>
                ) : w.draftAt && w.queued ? (
                  <>{PROVIDER_NAME[w.agent] ?? w.agent} session hands off once its queued messages are sent or cleared</>
                ) : w.draftAt ? (
                  <>{PROVIDER_NAME[w.agent] ?? w.agent} session hands off once the text typed in it is sent or cleared</>
                ) : forJobs(w) ? (
                  `A job runs in this session's tab (${(w.jobs ?? []).join(', ') || 'a job'}). Handing off would stop it.`
                ) : w.hold === 'stay' ? (
                  <>
                    {PROVIDER_NAME[w.agent] ?? w.agent} session waits for {name(w.fromSeat)} to reset and continues there <RelativeTime at={w.wakeAt} />
                  </>
                ) : w.activeSince !== undefined && w.countdownUntil !== undefined ? (
                  <>
                    {PROVIDER_NAME[w.agent] ?? w.agent} session on screen hands off <RelativeTime at={w.countdownUntil} />
                  </>
                ) : w.activeSince !== undefined ? (
                  <>
                    {PROVIDER_NAME[w.agent] ?? w.agent} session on screen hands off when you switch to another tab
                    {w.declined || snap.activeTerminal === 'wait' ? '' : ' or step away'}
                  </>
                ) : retrying(w) ? (
                  `${PROVIDER_NAME[w.agent] ?? w.agent} session hands off in a moment${w.failures ? ', to another account' : ''}`
                ) : (
                  <>
                    {PROVIDER_NAME[w.agent] ?? w.agent} session resumes <RelativeTime at={w.wakeAt} />
                  </>
                )}
              </Text>
            </Box>
            <Box direction="row" gap="xs" align="center" justify="end" wrap>
              {/* Held for text that cannot go along: hand off anyway, the text kept in History. */}
              {w.draftAt && !w.unchecked && w.draft !== undefined && !stopped(w) ? (
                <>
                  {notPlain(w) ? (
                    <Text size="xs" tone="warning">
                      Pasted images will not go along.
                    </Text>
                  ) : null}
                  <SmallAction label="Keep text in History and hand off" disabled={moving()} onPress={() => keepTextHandOff(w.terminalId, w.draft!)} />
                </>
              ) : null}
              {canWaitHere(w, snap) && !stopped(w) ? <SmallAction label="Wait here for reset" disabled={moving()} onPress={() => waitHere(w.terminalId)} /> : null}
              {/* Not now: no countdown, it waits for another tab (Cancel gives up the hand-off). */}
              {w.activeSince !== undefined && !w.declined && snap.activeTerminal !== 'wait' && !stopped(w) && !forJobs(w) ? (
                <SmallAction label="Not now" disabled={moving()} onPress={() => notNow(w.terminalId)} />
              ) : null}
              {forJobs(w) ? (
                <SmallAction main label="Hand off anyway" disabled={moving()} onPress={() => handOffNow(w.terminalId)} />
              ) : w.activeSince !== undefined ? (
                <SmallAction main label="Hand off now" disabled={moving()} onPress={() => handOffNow(w.terminalId)} />
              ) : null}
              <SmallAction
                label={w.activeSince !== undefined || forJobs(w) ? "Don't hand off" : 'Cancel'}
                disabled={moving()}
                onPress={() => act(`cancel:${w.terminalId}`, async () => {
                  await plugin.request('rotator.cancelWaiting', { terminalId: w.terminalId })
                })}
              />
            </Box>
          </Box>
          )
        )}
      </Stack>
    </Callout>
  )
}

// ---- update -------------------------------------------------------------------------------

/** A newer version is out and the user has not skipped it. */
function updateWaiting(u: UpdateState | null): boolean {
  return !!u && u.available && !(u.latest && u.skipped === u.latest && !newerFolder(u))
}

/** A folder install whose folder holds a newer version than the one running. */
const newerFolder = (u: UpdateState) => !!u.folderVersion && compareVersions(u.folderVersion, u.current) > 0

/** The version an update would bring. */
const target = (u: UpdateState) => (u.install.kind === 'folder' ? (newerFolder(u) ? u.folderVersion : undefined) : u.latest)

/** Whether "Update now" can do anything for this install right now. */
function canUpdate(u: UpdateState): boolean {
  if (!updatable(u.install.kind) || u.run?.phase === 'running') return false
  return u.install.kind === 'folder' ? newerFolder(u) : u.available
}

const updateLabel = (u: UpdateState) => (u.install.kind === 'folder' ? 'Re-copy from folder' : 'Update now')

/** Above the tabs, while a new version is out and not snoozed or skipped. */
function UpdateReminder() {
  const u = read(update)
  if (!u || !updateWaiting(u) || u.run?.phase === 'running') return null
  if (u.remindAt !== undefined && Date.now() < u.remindAt) return null
  const to = target(u) ?? u.latest
  return (
    <Callout tone="accent" title={`OAH ${to} is available`} icon="download">
      <Stack gap="xs">
        <Text size="xs">{`You're on ${u.current}.`}</Text>
        <Row gap="xs" wrap>
          {canUpdate(u) ? (
            <Button size="sm" variant="solid" tone="accent" disabled={isBusy('update:install')} onPress={() => updateAction('install')}>
              {updateLabel(u)}
            </Button>
          ) : null}
          <Button size="sm" variant="outline" onPress={() => set(tab, 'update')}>
            What's new
          </Button>
          <Button size="sm" variant="ghost" disabled={isBusy('update:later')} onPress={() => updateAction('later', 'Reminder hidden for a day.')}>
            Later
          </Button>
        </Row>
      </Stack>
    </Callout>
  )
}

/** How this copy was installed, and what an update does for it. */
function InstallLine({ u }: { u: UpdateState }) {
  const { kind, reference } = u.install
  switch (kind) {
    case 'git':
      return <Text size="xs" muted>{`Installed from ${reference ?? 'GitHub'}. An update moves it to the newest release.`}</Text>
    case 'catalog':
      return <Text size="xs" muted>Installed from a plugin catalog. An update moves it to the release the catalog offers.</Text>
    case 'folder':
      return (
        <Text size="xs" muted>
          {`Installed from the folder ${reference ?? ''}${u.folderVersion ? ` (it holds ${u.folderVersion})` : ''}. ${updateLabel(u)} copies it again; pull the newest code into it first. Automatic updates are for installs from GitHub.`}
        </Text>
      )
    case 'dev':
      return (
        <Stack gap="xs">
          <Text size="xs" muted>A development plugin: reload it after pulling the newest code.</Text>
          <Code block>orca plugin dev reload</Code>
        </Stack>
      )
    default:
      return (
        <Stack gap="xs">
          <Text size="xs" muted>Orca does not list this copy of OAH. Install it from GitHub to get updates:</Text>
          <Code block>{INSTALL_COMMAND}</Code>
        </Stack>
      )
  }
}

/** The last update's outcome. */
function RunLine({ u }: { u: UpdateState }) {
  const run = u.run
  if (!run) return null
  const dismiss = <Button size="sm" variant="ghost" onPress={() => updateAction('dismiss')}>Dismiss</Button>
  switch (run.phase) {
    case 'running':
      return (
        <Row gap="xs" align="center" wrap>
          <Spinner label="Updating" labelHidden />
          <Text size="xs">{`Updating ${run.from}${run.to ? ` → ${run.to}` : ''}… the panel reloads by itself.`}</Text>
        </Row>
      )
    case 'done':
      return (
        <Callout tone="success" title={`Updated to ${run.to ?? u.current}`}>
          <SplitRow min={120} actions={dismiss}>
            <Text size="xs">{run.message ?? ''}</Text>
          </SplitRow>
        </Callout>
      )
    case 'approval':
      return (
        <Callout tone="warning" title="Orca needs your approval">
          <Stack gap="xs">
            <Text size="xs">{run.message ?? 'This version asks Orca for more access.'}</Text>
            {run.approveCommand ? <Code block>{run.approveCommand}</Code> : null}
            <Text size="xs" muted>Run it in a terminal: Orca lists what the new version asks for before anything changes.</Text>
            <Row gap="xs" align="center" wrap>
              {u.notesUrl ? <Link href={u.notesUrl}>What changed</Link> : null}
              {dismiss}
            </Row>
          </Stack>
        </Callout>
      )
    case 'unchanged':
      return (
        <Callout tone="neutral" title="Already up to date">
          <SplitRow min={120} actions={dismiss}>
            <Text size="xs">{run.message ?? ''}</Text>
          </SplitRow>
        </Callout>
      )
    default:
      return (
        <Callout tone="danger" title="Update failed">
          <Stack gap="xs">
            <Text size="xs">{run.message ?? 'The update did not finish.'}</Text>
            {u.command ? <Code block>{u.command}</Code> : null}
            <Row gap="xs">{dismiss}</Row>
          </Stack>
        </Callout>
      )
  }
}

const LOG_WORDS: Record<UpdateState['log'][number]['result'], { word: string; tone: Tone }> = {
  updated: { word: 'updated', tone: 'success' },
  failed: { word: 'failed', tone: 'danger' },
  approval: { word: 'needs approval', tone: 'warning' },
  unchanged: { word: 'nothing newer', tone: 'neutral' }
}

function UpdateView() {
  const u = read(update)
  if (!u) {
    return read(updateMissing) ? (
      <Callout tone="warning" title="Update state unavailable">
        <Stack gap="xs">
          <Text size="xs">OAH may be restarting after an update.</Text>
          <Row>
            <Button size="sm" variant="outline" onPress={() => askUpdate()}>
              Try again
            </Button>
          </Row>
        </Stack>
      </Callout>
    ) : (
      <Skeleton shape="text" lines={4} label="Loading update state" />
    )
  }
  const values = read(settings)
  const to = target(u)
  const skipped = !!u.latest && u.skipped === u.latest && u.available
  const status: { word: string; tone: Tone } =
    u.run?.phase === 'running'
      ? { word: 'Updating', tone: 'accent' }
      : skipped
        ? { word: 'Skipped', tone: 'neutral' }
        : u.available
          ? { word: 'Update available', tone: 'accent' }
          : u.latest
            ? { word: 'Up to date', tone: 'success' }
            : { word: 'Not checked yet', tone: 'neutral' }
  return (
    <Stack gap="md">
      <Stack gap="xs">
        <Row justify="between" align="center" gap="sm" wrap>
          <Text weight="semibold">{`Installed ${u.current}${u.latest ? ` · Latest ${u.latest}` : ''}`}</Text>
          <Badge tone={status.tone}>{status.word}</Badge>
        </Row>
        <Row gap="xs" align="center" wrap>
          {u.checking ? (
            <Text size="xs" muted>Checking…</Text>
          ) : u.checkedAt ? (
            <Row gap="xs" align="center">
              <Text size="xs" muted>Last checked</Text>
              <RelativeTime at={u.checkedAt} format="short" muted />
            </Row>
          ) : (
            <Text size="xs" muted>Not checked yet.</Text>
          )}
          <Button size="sm" variant="ghost" icon="refresh" disabled={u.checking || isBusy('update:check')} onPress={() => updateAction('check')}>
            Check now
          </Button>
        </Row>
        {u.error ? <Text size="xs" tone="warning">{u.error}</Text> : null}
      </Stack>

      <RunLine u={u} />

      {u.available && to ? (
        <Stack gap="xs">
          <Row gap="xs" wrap>
            {canUpdate(u) ? (
              <Button variant="solid" tone="accent" disabled={isBusy('update:install')} onPress={() => updateAction('install')}>
                {`${updateLabel(u)} (${to})`}
              </Button>
            ) : null}
            {u.run?.phase !== 'running' && !skipped ? (
              <Button variant="ghost" disabled={isBusy('update:later')} onPress={() => updateAction('later', 'Reminder hidden for a day.')}>
                Remind me later
              </Button>
            ) : null}
            {u.run?.phase !== 'running' && u.latest ? (
              skipped ? (
                <Button variant="ghost" disabled={isBusy('update:unskip')} onPress={() => updateAction('unskip', `Reminders for ${u.latest} are back.`)}>
                  Don't skip
                </Button>
              ) : (
                <Button variant="ghost" disabled={isBusy('update:skip')} onPress={() => updateAction('skip', `Skipped ${u.latest}: no reminders for it.`)}>
                  Skip this version
                </Button>
              )
            ) : null}
          </Row>
          {!canUpdate(u) && u.command && updatable(u.install.kind) && u.run?.phase !== 'running' ? (
            <Code block>{u.command}</Code>
          ) : null}
        </Stack>
      ) : null}
      <NoteLine at="update" />

      {u.available && (u.notes || u.notesUrl) ? (
        <Collapsible title={`What's new in ${u.latest}`}>
          <Stack gap="xs">
            {u.notes ? <Markdown content={u.notes} /> : null}
            {u.notesUrl ? <Link href={u.notesUrl}>Read it on GitHub</Link> : null}
          </Stack>
        </Collapsible>
      ) : null}

      <InstallLine u={u} />

      {values ? (
        <Stack gap="sm">
          {HIDDEN_SETTINGS.map((spec) => (
            <SettingRow key={spec.key} spec={spec} values={values} />
          ))}
        </Stack>
      ) : null}

      {u.log.length ? (
        <Stack gap="xs">
          <Heading level={3}>Recent updates</Heading>
          {u.log.slice(0, 5).map((e) => {
            const logWord = LOG_WORDS[e.result] ?? { word: e.result, tone: 'neutral' as Tone }
            return (
              <Row key={`${e.at}-${e.result}`} gap="xs" align="center" wrap>
                <Badge tone={logWord.tone}>{logWord.word}</Badge>
                <Text size="xs">{`${e.from}${e.to ? ` → ${e.to}` : ''} · ${e.by === 'auto' ? 'automatically' : 'by you'}`}</Text>
                <RelativeTime at={e.at} format="short" muted />
              </Row>
            )
          })}
        </Stack>
      ) : null}

      <AboutLine />
    </Stack>
  )
}

function LocalRecoveries({
  snap,
  title,
  items,
  retryRpc,
  busyPrefix
}: {
  snap: Snapshot
  title: string
  items: OpenCodeRecoveryItem[]
  retryRpc: 'rotator.opencodeRetry' | 'rotator.hermesRetry'
  busyPrefix: string
}) {
  if (snap.server) return null
  if (items.length === 0) return null
  const hasStopped = items.some((i) => i.status === 'stopped')
  const tone: Tone = hasStopped ? 'warning' : 'neutral'
  return (
    <Callout tone={tone} title={title}>
      <Stack gap="xs">
        {items.map((item) => {
          const surface = item.surface === 'chat' ? 'Chat' : 'Terminal'
          const label = item.title ? `${surface} · ${item.title}` : surface
          const err = item.errorCategory ? ` · ${OPENCODE_ERROR_WORDS[item.errorCategory]}` : ''
          const stop = item.stopReason ? OPENCODE_STOP_WORDS[item.stopReason] : undefined
          return (
            <SplitRow
              key={item.sessionId}
              actions={
                item.canRetry ? (
                  <SmallAction
                    main
                    label="Try again"
                    disabled={isBusy(`${busyPrefix}:${item.sessionId}`)}
                    onPress={() =>
                      act(
                        `${busyPrefix}:${item.sessionId}`,
                        async () => {
                          const res = await plugin.request(retryRpc, { sessionId: item.sessionId })
                          return res.message
                        },
                        () => load()
                      )
                    }
                  />
                ) : null
              }
            >
              <Stack gap="none">
                <Row gap="xs" align="center" wrap>
                  <Text size="xs" weight="medium">
                    {label} · {item.currentModel}
                  </Text>
                  <Badge tone={item.status === 'stopped' ? 'warning' : item.status === 'succeeded' ? 'success' : 'neutral'}>
                    {item.status === 'stopped'
                      ? 'stopped'
                      : item.status === 'succeeded'
                        ? 'recovered'
                        : `retry ${item.attempt}/${item.maxAttempts}`}
                  </Badge>
                </Row>
                <Text size="xs" muted>
                  {item.status === 'waiting' && item.nextRetryAt ? (
                    <>
                      Next attempt ({item.attempt + 1}/{item.maxAttempts}) <RelativeTime at={item.nextRetryAt} />
                      {err}
                    </>
                  ) : item.status === 'retrying' ? (
                    <>
                      Continuing on {item.currentModel} (attempt {item.attempt}/{item.maxAttempts}){err}
                    </>
                  ) : item.status === 'stopped' ? (
                    <>
                      {stop ?? 'Stopped'}
                      {item.retryAfterAt ? (
                        <>
                          {' · retry '}
                          <RelativeTime at={item.retryAfterAt} />
                        </>
                      ) : null}
                      {err}
                    </>
                  ) : (
                    <>Recovered on {item.currentModel}</>
                  )}
                </Text>
              </Stack>
            </SplitRow>
          )
        })}
      </Stack>
    </Callout>
  )
}

export default function Panel() {
  const snap = read(snapshot)
  if (!snap) {
    if (read(snapshotMissing)) {
      return (
        <Box maxWidth={PANEL_MAX}>
          <Callout tone="warning" title="Couldn't load accounts">
            <Stack gap="xs">
              <Text size="xs">The OAH worker did not respond.</Text>
              <Row gap="xs">
                <Button
                  variant="outline"
                  onPress={() => {
                    set(snapshotMissing, false)
                    void load().catch(() => {
                      if (read(snapshot) === null) set(snapshotMissing, true)
                    })
                  }}
                >
                  Try again
                </Button>
              </Row>
            </Stack>
          </Callout>
        </Box>
      )
    }
    return <Skeleton shape="text" lines={6} label="Loading accounts" />
  }
  const stored = read(tab)
  const current = (TABS as readonly string[]).includes(stored) ? stored : 'accounts'
  return (
    <Box maxWidth={PANEL_MAX}>
      <Stack gap="md">
        {/* Orca's panel header already names the panel, so the top is the one control for
            everything, alone on its line; under it, what it is doing now on the left, and how
            fresh the numbers are with the way to refresh them on the right. The state words are
            left out while every service only counts as off (`Snapshot.held`): the callout below
            says what is happening, and a green "on" beside it would say the opposite. */}
        <Stack gap="xs">
          <Row gap="sm" align="center">
            <Box width={30} height={30} shrink={false}>
              <Image src="assets/brand/oah-mark.png" alt="" size="full" fit="contain" />
            </Box>
            <Switch
              label={PANEL_TITLE}
              checked={!snap.paused}
              disabled={isBusy('pause')}
              onChange={(on: boolean) =>
                act('pause', async () => {
                  await plugin.request('rotator.pause', { paused: !on })
                })
              }
            />
          </Row>
          {/* The state on the left; the age and refresh at the right edge, under it when narrow. */}
          <Row justify="end" align="center" gap="sm" wrap>
            <Box grow>
              {snap.paused || (snap.mode && !snap.held)
                ? (() => {
                    const state = handOffState(snap)
                    return (
                      <Text size="xs" weight="medium" tone={state.tone} muted={state.tone === 'neutral'}>
                        {state.label}
                      </Text>
                    )
                  })()
                : null}
            </Box>
            <Row gap="xs" align="center">
              {snap.updatedAt ? <RelativeTime at={snap.updatedAt} format="short" muted /> : null}
              <IconButton
                icon="refresh"
                label="Refresh usage"
                variant="ghost"
                size="sm"
                disabled={isBusy('refresh')}
                onPress={() => act('refresh', () => load(true, !snap.server && snap.seats.some((s) => s.quotaLinked)))}
              />
            </Row>
          </Row>
        </Stack>

        {/* Every service counts as off though nobody turned one off: why, and that it ends by itself. */}
        {snap.held && HELD_WORDS[snap.held] ? (
          <Callout tone="warning" title={HELD_WORDS[snap.held].title}>
            {HELD_WORDS[snap.held].body}
          </Callout>
        ) : null}
        {snap.error ? (
          <Callout tone="danger" title="Cannot read accounts">
            {snap.error}
          </Callout>
        ) : null}
        <Waiting snap={snap} />
        <LocalRecoveries
          snap={snap}
          title="OpenCode local recovery"
          items={snap.opencodeRecovery ?? []}
          retryRpc="rotator.opencodeRetry"
          busyPrefix="oc-retry"
        />
        <LocalRecoveries
          snap={snap}
          title="Hermes local recovery"
          items={snap.hermesRecovery ?? []}
          retryRpc="rotator.hermesRetry"
          busyPrefix="hm-retry"
        />
        {current !== 'update' ? <UpdateReminder /> : null}
        <NoteLine />

        {/* Orca's tab strip neither wraps nor scrolls, and four tabs are wider than a narrow
            sidebar: there it scrolls sideways on its own, instead of the whole panel. */}
        <Box scroll="x">
          <Tabs label="View" value={current} onChange={(v: string) => set(tab, v)}>
            <Tab value="accounts" label="Accounts">
              <Accounts snap={snap} />
            </Tab>
            <Tab value="history" label="History">
              <History snap={snap} />
            </Tab>
            <Tab value="settings" label="Settings">
              <SettingsView />
            </Tab>
            <Tab value="update" label={updateWaiting(read(update)) ? 'Update · new' : 'Update'}>
              <UpdateView />
            </Tab>
          </Tabs>
        </Box>
      </Stack>
    </Box>
  )
}
