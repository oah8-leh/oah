// Orca transport for `oahd`: implements `HostLike` by delegating to a connected thin Orca plugin
// bridge when available (for instant `agent.resume`, `notifications.show`, and focused workspace
// metadata), and falling back cleanly to the `orca` CLI when running standalone/headless.
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { resolveOrcaCli, worktreeSelector } from '../core/cli.ts'
import type { HostLike } from '../core/engine.ts'

export type BridgeCaller = (method: string, params?: unknown) => Promise<any>

function runOrcaJson(cliPath: string, args: string[], timeout = 30_000): Promise<any> {
  return new Promise((resolve, reject) => {
    execFile(cliPath, [...args, '--json'], { cwd: homedir(), timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        let detail = ''
        try {
          const parsed = JSON.parse(stdout.toString())
          if (parsed?.error) detail = `${parsed.error.code ?? 'error'}: ${parsed.error.message ?? ''}`
        } catch {
          // Not JSON.
        }
        if (!detail) detail = (stderr || stdout || '').toString().trim().split('\n').slice(-3).join(' ')
        reject(new Error(`orca ${args.slice(0, 3).join(' ')}: ${detail || error.message}`))
        return
      }
      try {
        const parsed = JSON.parse(stdout.toString())
        if (parsed && parsed.ok === false) {
          reject(new Error(parsed.error?.message ?? 'orca command failed'))
          return
        }
        resolve(parsed?.result ?? parsed)
      } catch (parseErr) {
        reject(new Error(`orca ${args.slice(0, 2).join(' ')}: invalid JSON: ${String((parseErr as Error).message)}`))
      }
    })
  })
}

export class OrcaTransport implements HostLike {
  private bridge: BridgeCaller | null = null
  private readonly getCliPath: () => string
  private readonly log: (msg: string) => void

  constructor(getCliPath: () => string, log: (msg: string) => void) {
    this.getCliPath = getCliPath
    this.log = log
  }

  get bridgeConnected(): boolean {
    return this.bridge !== null
  }

  canResumeById(): boolean {
    return this.bridge !== null
  }

  setBridge(caller: BridgeCaller | null): void {
    this.bridge = caller
  }

  async call(method: string, params?: any): Promise<any> {
    // Prefer the connected thin Orca plugin bridge when available.
    const bridge = this.bridge
    if (bridge) {
      return bridge(method, params)
    }

    const cli = resolveOrcaCli(this.getCliPath())
    const envArgs = typeof params?.server === 'string' && params.server ? ['--environment', params.server] : []
    switch (method) {
      case 'agents.list': {
        // Orca's host `agents.list` lists terminal agents in the focused workspace (or `workspaceId`)
        // with `terminalId` and `stateStartedAt`. `orca agent list` spans every workspace unless
        // scoped with `--worktree`, includes chats (`kind: "chat"`), and reports `paneKey` / `updatedAt`.
        // (Without a workspace every one is listed: `--worktree active` goes by the current folder,
        // which for the daemon is the home folder, and would never match.)
        const scope = params?.workspaceId ? ['--worktree', worktreeSelector(String(params.workspaceId))] : []
        const [res, tRes] = await Promise.all([
          runOrcaJson(cli, ['agent', 'list', ...scope, ...envArgs]),
          runOrcaJson(cli, ['terminal', 'list', ...scope, ...envArgs]).catch(() => ({ terminals: [] }))
        ])
        const raw = Array.isArray(res?.agents) ? res.agents : Array.isArray(res) ? res : []
        const terminals = Array.isArray(tRes?.terminals) ? tRes.terminals : []
        const byPane = new Map<string, string>()
        for (const t of terminals) {
          const handle = typeof t?.handle === 'string' ? t.handle : typeof t?.id === 'string' ? t.id : ''
          if (handle && typeof t?.tabId === 'string' && typeof t?.leafId === 'string') {
            byPane.set(`${t.tabId}:${t.leafId}`, handle)
          }
        }
        const agents = raw
          .filter((a: any) => a?.kind !== 'chat')
          .map((a: any) => ({
            ...a,
            terminalId: a?.terminalId ?? (typeof a?.paneKey === 'string' ? byPane.get(a.paneKey) ?? null : null),
            // (Without a time the state is taken to have started now, never "idle since 1970".)
            stateStartedAt: typeof a?.stateStartedAt === 'number' ? a.stateStartedAt : typeof a?.updatedAt === 'number' ? a.updatedAt : Date.now()
          }))
        return { agents }
      }
      case 'workspace.list': {
        const res = await runOrcaJson(cli, ['worktree', 'list', ...envArgs])
        const list = Array.isArray(res?.worktrees) ? res.worktrees : Array.isArray(res) ? res : []
        return {
          workspaces: list.map((w: any) => ({
            id: w.id ?? w.worktreeId ?? '',
            path: w.path ?? '',
            branch: w.branch,
            name: w.name ?? w.displayName,
            hostId: w.hostId ?? w.executionHostId,
            ...(w.projectId ? { projectId: w.projectId } : {})
          }))
        }
      }
      case 'workspace.readContext': {
        try {
          const res = await runOrcaJson(cli, ['worktree', 'show', '--worktree', 'active'])
          const w = res?.worktree ?? res
          const workspaceId: string | undefined = w?.id ?? w?.worktreeId
          if (!workspaceId) return null
          const tRes = await runOrcaJson(cli, ['terminal', 'list', '--worktree', `id:${workspaceId}`]).catch(() => ({ terminals: [] }))
          const list = Array.isArray(tRes?.terminals) ? tRes.terminals : []
          return {
            workspaceId,
            branch: String(w?.branch ?? ''),
            displayName: String(w?.name ?? w?.displayName ?? ''),
            terminals: list
              .map((t: any) => ({
                id: String(t?.id ?? t?.handle ?? ''),
                ...(typeof t?.title === 'string' ? { title: t.title } : {})
              }))
              .filter((t: { id: string }) => Boolean(t.id))
          }
        } catch {
          return null
        }
      }
      case 'workspace.getFocused': {
        try {
          const res = await runOrcaJson(cli, ['worktree', 'show', '--worktree', 'active'])
          const w = res?.worktree ?? res
          if (!w?.id && !w?.worktreeId) return { workspace: null }
          return {
            workspace: {
              id: w.id ?? w.worktreeId,
              path: w.path ?? '',
              branch: w.branch,
              name: w.name ?? w.displayName,
              hostId: w.hostId ?? w.executionHostId
            }
          }
        } catch {
          return { workspace: null }
        }
      }
      case 'project.list': {
        const res = await runOrcaJson(cli, ['project', 'list', ...envArgs])
        return { projects: Array.isArray(res?.projects) ? res.projects : Array.isArray(res) ? res : [] }
      }
      case 'terminal.list': {
        const args = ['terminal', 'list']
        if (params?.workspaceId) args.push('--worktree', worktreeSelector(String(params.workspaceId)))
        args.push(...envArgs)
        const res = await runOrcaJson(cli, args)
        return { terminals: Array.isArray(res?.terminals) ? res.terminals : [] }
      }
      case 'terminal.read': {
        const args = ['terminal', 'read', '--terminal', String(params?.terminalId ?? ''), ...envArgs]
        if (params?.maxLines) args.push('--limit', String(params.maxLines))
        const res = await runOrcaJson(cli, args)
        const term = res?.terminal && typeof res.terminal === 'object' ? res.terminal : res
        const text = typeof term?.output === 'string' ? term.output : typeof term?.text === 'string' ? term.text : ''
        const lines = Array.isArray(term?.tail)
          ? term.tail
          : Array.isArray(term?.lines)
            ? term.lines
            : text
              ? text.split('\n')
              : []
        return { lines, text, truncated: Boolean(term?.truncated || term?.limited) }
      }
      case 'terminal.sendText': {
        const args = ['terminal', 'send', '--terminal', String(params?.terminalId ?? ''), `--text=${String(params?.text ?? '')}`, ...envArgs]
        if (params?.enter) args.push('--enter')
        await runOrcaJson(cli, args)
        return { accepted: true }
      }
      case 'terminal.close': {
        await runOrcaJson(cli, ['terminal', 'close', '--terminal', String(params?.terminalId ?? ''), ...envArgs])
        return { ok: true }
      }
      case 'agent.launch': {
        const args = ['agent', 'launch', '--agent', String(params?.agent ?? ''), '--surface', 'terminal', ...envArgs]
        if (params?.workspaceId) args.push('--worktree', worktreeSelector(String(params.workspaceId)))
        if (params?.prompt) args.push('--prompt', String(params.prompt))
        const res = await runOrcaJson(cli, args)
        return { terminalId: res?.terminalId ?? res?.terminal?.id ?? res?.handle }
      }
      case 'agent.resume': {
        throw new Error(
          'Resuming a session by ID requires the thin OAH Orca plugin to be enabled in Orca (orca agent launch does not yet expose --resume).'
        )
      }
      case 'agent.listSessions': {
        return { sessions: [], truncated: false }
      }
      case 'notifications.show': {
        this.log(`[notify] ${String(params?.title ?? 'OAH')}: ${String(params?.body ?? '')}`)
        return { ok: true }
      }
      default:
        throw new Error(`Unsupported standalone host method "${method}" (connect the thin OAH Orca plugin)`)
    }
  }
}
