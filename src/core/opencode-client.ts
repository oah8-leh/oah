// Node adapter for the local OpenCode v2 HTTP API via `opencode api`.
// Talks only to the local OpenCode background service; never reads or edits OpenCode config files.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  OpenCodeClientLike,
  OpenCodeIdleMessage,
  OpenCodeModelInfo,
  OpenCodeModelRef,
  OpenCodeProviderInfo,
  OpenCodeSessionInfo,
  OpenCodeStructuredError
} from './opencode-recovery.ts'

export type ExecJsonFn = (file: string, args: string[], timeoutMs?: number) => Promise<string>

export function resolveOpenCodeCli(configured = ''): string {
  const trimmed = configured.trim()
  if (trimmed) return trimmed
  const fromEnv = process.env.OPENCODE_CLI_COMMAND?.trim()
  if (fromEnv) return fromEnv
  const candidates = [
    join(homedir(), '.opencode', 'bin', 'opencode'),
    '/opt/homebrew/bin/opencode',
    '/usr/local/bin/opencode'
  ]
  for (const path of candidates) {
    if (existsSync(path)) return path
  }
  return 'opencode'
}

function defaultExec(file: string, args: string[], timeoutMs = 15_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { cwd: homedir(), timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || stdout || '').trim().split('\n').slice(-3).join(' ')
        reject(new Error(`${file} ${args.slice(0, 2).join(' ')}: ${detail || err.message}`))
      } else {
        resolve(String(stdout ?? ''))
      }
    })
  })
}

export function parseOpenCodeProviders(raw: unknown): OpenCodeProviderInfo[] {
  const list = Array.isArray((raw as any)?.data) ? (raw as any).data : Array.isArray(raw) ? raw : []
  const out: OpenCodeProviderInfo[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object' || typeof (item as any).id !== 'string') continue
    const id = String((item as any).id).trim()
    if (!id) continue
    out.push({
      id,
      ...(typeof (item as any).name === 'string' && (item as any).name.trim() ? { name: (item as any).name.trim() } : {}),
      ...(typeof (item as any).activation === 'string' ? { activation: (item as any).activation } : {}),
      ...(typeof (item as any).settings?.baseURL === 'string' ? { baseURL: (item as any).settings.baseURL } : {})
    })
  }
  return out
}

export function parseOpenCodeModels(raw: unknown): OpenCodeModelInfo[] {
  const list = Array.isArray((raw as any)?.data) ? (raw as any).data : Array.isArray(raw) ? raw : []
  const out: OpenCodeModelInfo[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const providerID = typeof (item as any).providerID === 'string' ? (item as any).providerID.trim() : ''
    const id = typeof (item as any).id === 'string' ? (item as any).id.trim() : typeof (item as any).modelID === 'string' ? (item as any).modelID.trim() : ''
    if (!providerID || !id) continue
    out.push({
      id,
      providerID,
      ...(typeof (item as any).name === 'string' && (item as any).name.trim() ? { name: (item as any).name.trim() } : {}),
      ...(typeof (item as any).enabled === 'boolean' ? { enabled: (item as any).enabled } : {}),
      ...(typeof (item as any).status === 'string' ? { status: (item as any).status } : {})
    })
  }
  return out
}

export function parseOpenCodeSessions(raw: unknown): OpenCodeSessionInfo[] {
  const list = Array.isArray((raw as any)?.data) ? (raw as any).data : Array.isArray(raw) ? raw : []
  const out: OpenCodeSessionInfo[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object' || typeof (item as any).id !== 'string') continue
    const time = (item as any).time && typeof (item as any).time === 'object' ? (item as any).time : {}
    const created = typeof time.created === 'number' && Number.isFinite(time.created) ? time.created : 0
    const updated = typeof time.updated === 'number' && Number.isFinite(time.updated) ? time.updated : created
    const model =
      (item as any).model &&
      typeof (item as any).model === 'object' &&
      typeof (item as any).model.providerID === 'string' &&
      typeof (item as any).model.id === 'string'
        ? {
            providerID: String((item as any).model.providerID),
            id: String((item as any).model.id),
            ...(typeof (item as any).model.variant === 'string' ? { variant: (item as any).model.variant } : {})
          }
        : undefined
    const outcome =
      (item as any).outcome === 'succeeded' || (item as any).outcome === 'failed' || (item as any).outcome === 'interrupted'
        ? (item as any).outcome
        : undefined
    const directory =
      typeof (item as any).location?.directory === 'string'
        ? (item as any).location.directory
        : typeof (item as any).directory === 'string'
          ? (item as any).directory
          : undefined
    out.push({
      id: (item as any).id,
      ...(typeof (item as any).parentID === 'string' && (item as any).parentID ? { parentID: (item as any).parentID } : {}),
      ...(model ? { model } : {}),
      ...(outcome ? { outcome } : {}),
      time: {
        created,
        updated,
        ...(typeof time.busy === 'number' ? { busy: time.busy } : {}),
        ...(typeof time.idle === 'number' ? { idle: time.idle } : {}),
        ...(typeof time.archived === 'number' ? { archived: time.archived } : {})
      },
      ...(typeof (item as any).title === 'string' && (item as any).title.trim() ? { title: (item as any).title.trim() } : {}),
      ...(directory ? { directory } : {})
    })
  }
  return out
}

export function parseOpenCodeIdleMessage(raw: unknown): OpenCodeIdleMessage | null {
  const list = Array.isArray((raw as any)?.data) ? (raw as any).data : Array.isArray(raw) ? raw : []
  const msg = list.find((m: any) => m && typeof m === 'object' && m.type === 'idle')
  if (!msg || typeof msg.id !== 'string') return null
  const outcome = msg.outcome === 'succeeded' || msg.outcome === 'failed' || msg.outcome === 'interrupted' ? msg.outcome : null
  if (!outcome) return null
  const created = typeof msg.time?.created === 'number' && Number.isFinite(msg.time.created) ? msg.time.created : 0
  let error: OpenCodeStructuredError | undefined
  if (msg.error && typeof msg.error === 'object') {
    error = {
      ...(typeof msg.error.type === 'string' ? { type: msg.error.type } : {}),
      ...(typeof msg.error.message === 'string' ? { message: msg.error.message } : {}),
      ...(typeof msg.error.status === 'number' && Number.isFinite(msg.error.status) ? { status: msg.error.status } : {}),
      ...(typeof msg.error.retryAfterMs === 'number' && Number.isFinite(msg.error.retryAfterMs) ? { retryAfterMs: msg.error.retryAfterMs } : {})
    }
  }
  return { id: msg.id, created, outcome, ...(error ? { error } : {}) }
}

/** Extracts the directory path from an Orca worktreeId (`<repoId>::<path>` or plain path). */
export function directoryFromWorktreeId(worktreeId: string | undefined): string | undefined {
  if (!worktreeId) return undefined
  const sep = worktreeId.indexOf('::')
  if (sep >= 0) {
    const rest = worktreeId.slice(sep + 2).trim()
    return rest || undefined
  }
  return worktreeId.startsWith('/') ? worktreeId : undefined
}

export function nodeOpenCodeClient(
  getPath: () => string = () => '',
  exec: ExecJsonFn = defaultExec
): OpenCodeClientLike & { sendPrompt: NonNullable<OpenCodeClientLike['sendPrompt']> } {
  const apiJson = async (operation: string, params: string[] = [], data?: unknown, timeoutMs = 15_000): Promise<any> => {
    const cli = resolveOpenCodeCli(getPath())
    const args = ['api', operation]
    for (const p of params) args.push('--param', p)
    if (data !== undefined) args.push('--data', JSON.stringify(data))
    const out = await exec(cli, args, timeoutMs)
    const trimmed = out.trim()
    if (!trimmed) return null
    return JSON.parse(trimmed)
  }

  return {
    async listProviders(directory) {
      const params = directory ? [`location[directory]=${directory}`] : []
      return parseOpenCodeProviders(await apiJson('provider.list', params))
    },
    async listModels(directory) {
      const params = directory ? [`location[directory]=${directory}`] : []
      return parseOpenCodeModels(await apiJson('model.list', params))
    },
    async listSessions(limit = 50) {
      return parseOpenCodeSessions(
        await apiJson('session.list', [`limit=${limit}`, 'order=desc', 'parentID=null', 'archived=false'])
      )
    },
    async activeSessions() {
      const raw = await apiJson('session.active')
      const data = raw?.data && typeof raw.data === 'object' ? raw.data : {}
      return new Set<string>(Object.keys(data))
    },
    async latestIdleMessage(sessionId) {
      // Request only type=idle (limit 1) so conversation content is never even fetched (Q31).
      const raw = await apiJson('session.message.list', [`sessionID=${sessionId}`, 'type=idle', 'limit=1', 'order=desc'])
      return parseOpenCodeIdleMessage(raw)
    },
    async switchModel(sessionId: string, model: OpenCodeModelRef) {
      await apiJson('session.switchModel', [`sessionID=${sessionId}`], { model })
    },
    async sendPrompt(sessionId: string, text: string) {
      await apiJson('session.prompt', [`sessionID=${sessionId}`], { text, resume: true })
    }
  }
}
