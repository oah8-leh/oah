// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { SettingValues } from './core/settings.ts'
import type { OpenCodeCatalog, OpenCodeRecoveryItem } from './core/opencode-recovery.ts'
import type { ConsoleLineState, Provider, Snapshot, SeatTarget } from './core/types.ts'
import type { UpdateState } from './core/update.ts'

export type { ConsoleLineState, OpenCodeCatalog, OpenCodeRecoveryItem, Snapshot, UpdateState }

export type { SettingValues } from './core/settings.ts'

/** Unsent text a pane shows in its input box (trimmed), and the pane. `queued`: it is Claude's
 *  hint for queued messages (sent, waiting in the session), not text the user typed. */
export type UnsentDraft = { terminalId: string; text: string; queued?: boolean }

declare module 'orca' {
  interface PluginRequests {
    /** Seats, cooldowns, parked sessions and recent history. */
    'rotator.snapshot': { input: { refresh?: boolean; directQuota?: boolean; server?: string }; output: Snapshot }
    /** Pause or resume automatic hand-off. */
    'rotator.pause': { input: { paused: boolean }; output: { paused: boolean } }
    /** Pause or resume automatic hand-off for a specific paired remote server. */
    'rotator.setServerPaused': { input: { server: string; paused: boolean }; output: { disabledServers: string[] } }
    /** Forget a seat's cooldown (e.g. after buying more usage). */
    'rotator.clearCooldown': { input: { target: SeatTarget }; output: { ok: true } }
    /** Turn automatic hand-off on or off for one service. */
    'rotator.setService': {
      input: { provider: Provider; enabled: boolean }
      output: { services: Snapshot['services'] }
    }
    /** The Claude console status line in the focused workspace: read it, or with `enabled` install or remove it. */
    'rotator.consoleLine': { input: { enabled?: boolean }; output: ConsoleLineState & { message?: string } }
    /** The Settings tab: read every shown setting (settings.ts), or with `key` and `value` change one first. */
    'rotator.settings': { input: { key?: string; value?: string | number | boolean }; output: SettingValues }
    /** Re-reads which service the current terminal's agent belongs to; the panel polls this
     *  while open because switching terminal tabs raises no event. */
    'rotator.focus': { input: Record<string, never>; output: { focused?: Provider } }
    /** The panel's *Hand off to this account*: select that account for its service, hand off the
     *  session on screen when it runs that service and is between turns (plain unsent text goes
     *  with it), and turn the service's automatic hand-off off so the choice is never undone.
     *  When the session shows unsent text that cannot go along, nothing is handed off and the
     *  text comes back as `draft`, with the pane it is in: the panel asks, and only its *Hand off
     *  anyway* sends the request again with `acceptDraft: true` and that same `draft`. The pane
     *  then moves only while it is that pane and its text is still exactly that; other text
     *  comes back as `draft` again. */
    'rotator.switchTo': { input: { target: SeatTarget; acceptDraft?: boolean; draft?: UnsentDraft }; output: { message: string; draft?: UnsentDraft } }
    'rotator.cancelWaiting': { input: { terminalId: string }; output: { ok: true } }
    /** *Not now* to "Ask me first": the session on screen waits for another tab, with no countdown. */
    'rotator.declineHandoff': { input: { terminalId: string }; output: { ok: true } }
    /** *Hand off now* for a waiting session (the one on screen, held for the user). `message`
     *  says why it was not handed off, when it was not. */
    'rotator.handoffNow': { input: { terminalId: string }; output: { ok: true; message?: string } }
    /** *Keep text in History and hand off* for a session held for unsent text that cannot go
     *  along: `acceptDraft` is the text as the panel showed it (`WaitingEntry.draft`). The session
     *  is handed off only while its input box still holds exactly that text, which is then kept
     *  with the History entry; `message` says why it was not handed off, when it was not. */
    'rotator.keepTextHandoff': { input: { terminalId: string; acceptDraft: string }; output: { ok: true; message?: string } }
    /** *Wait here for reset*: the waiting session stops looking for another account, waits for the
     *  one it ran on to reset and continues there. `message` says until when. */
    'rotator.waitHere': { input: { terminalId: string }; output: { ok: true; message: string } }
    /** *Move back* on the newest hand-off in History: the session (in its new pane, `terminalId`)
     *  goes back to the account it left, unless that account is cooling or the session works. */
    /** *Dismiss* on the heads-up for the session on screen (`Snapshot.lowOnScreen`): not shown for
     *  that pane again until its next turn starts. */
    'rotator.dismissLow': { input: { terminalId: string }; output: { ok: true } }
    'rotator.moveBack': { input: { terminalId: string }; output: { message: string; moved: boolean } }
    /** For looking into a problem (`orca plugin dev request`), not used by the panel: the last
     *  few status events, the focused workspace's agents and the workspaces Orca lists. */
    'rotator.debug': { input: Record<string, never>; output: Record<string, unknown> }
    'rotator.pins': { input: Record<string, never>; output: { pins: Record<string, string> } }
    'rotator.pin': { input: { target: string; seatKey: string }; output: { pins: Record<string, string> } }
    'rotator.unpin': { input: { target: string }; output: { pins: Record<string, string> } }
    /** The Update tab: read the update state, or act first (check now, update now, remind me
     *  later, skip this version, don't skip, dismiss the last outcome). */
    'rotator.update': { input: { action?: 'check' | 'install' | 'later' | 'skip' | 'unskip' | 'dismiss' }; output: UpdateState }
    /** OpenCode local-model discovery catalog for OAH Settings (providers, local models, active override). */
    'rotator.opencodeCatalog': { input: { workspaceId?: string; directory?: string }; output: OpenCodeCatalog }
    /** Manual "Try again" for a stopped OpenCode local-model recovery session (fresh retry budget from first eligible model). */
    'rotator.opencodeRetry': { input: { sessionId: string }; output: { ok: boolean; message: string } }
    /** Hermes local-model discovery catalog for OAH Settings (providers, local models, active override). */
    'rotator.hermesCatalog': { input: { workspaceId?: string; directory?: string }; output: OpenCodeCatalog }
    /** Manual "Try again" for a stopped Hermes local-model recovery session (fresh retry budget on the current model). */
    'rotator.hermesRetry': { input: { sessionId: string }; output: { ok: boolean; message: string } }
  }
  interface PluginPanelEvents {
    /** Posted to every open panel when anything the panel shows changes. */
    'rotator.changed': Snapshot
    /** Posted when the focused workspace changes: the console status line state there, so the
     *  panel's switch never shows the previous workspace's. */
    'rotator.consoleLine': ConsoleLineState
    /** Posted when the plugin's settings change, also from Orca's Settings page. */
    'rotator.settings': SettingValues
    /** Posted when the update state changes (a check, an update starting or ending). */
    'rotator.update': UpdateState
  }
}
