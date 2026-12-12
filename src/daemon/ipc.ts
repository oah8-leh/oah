// Newline-delimited JSON-RPC + push-event framing over a Unix domain socket.
// Shared by `oahd` (server), `oah` (CLI client), and the thin Orca plugin worker (bridge client).

export type RpcRequest = {
  type: 'req'
  id: string
  method: string
  params?: unknown
}

export type RpcResponse =
  | { type: 'res'; id: string; ok: true; result: unknown }
  | { type: 'res'; id: string; ok: false; error: { code?: string; message: string } }

export type RpcEvent = {
  type: 'event'
  event: string
  data: unknown
}

export type WireMessage = RpcRequest | RpcResponse | RpcEvent

export function encodeMessage(msg: WireMessage): string {
  return `${JSON.stringify(msg)}\n`
}

export const MAX_IPC_BUFFER_BYTES = 4 * 1024 * 1024

export function isWireMessage(value: unknown): value is WireMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const msg = value as Record<string, unknown>
  if (msg.type === 'req') {
    return typeof msg.id === 'string' && typeof msg.method === 'string'
  }
  if (msg.type === 'res') {
    if (typeof msg.id !== 'string' || typeof msg.ok !== 'boolean') return false
    if (msg.ok) return true
    return Boolean(msg.error && typeof msg.error === 'object' && typeof (msg.error as Record<string, unknown>).message === 'string')
  }
  if (msg.type === 'event') {
    return typeof msg.event === 'string'
  }
  return false
}

/** Splits an incoming UTF-8 stream into complete JSON messages. */
export function createLineParser(
  onMessage: (msg: WireMessage) => void,
  opts?: { maxBufferBytes?: number; onOverflow?: () => void }
): (chunk: string) => void {
  const maxBytes = opts?.maxBufferBytes ?? MAX_IPC_BUFFER_BYTES
  let buf = ''
  return (chunk: string) => {
    buf += chunk
    if (buf.length > maxBytes) {
      buf = ''
      opts?.onOverflow?.()
      return
    }
    let idx = buf.indexOf('\n')
    while (idx >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (line) {
        try {
          const parsed: unknown = JSON.parse(line)
          if (isWireMessage(parsed)) onMessage(parsed)
        } catch {
          // Drop malformed line rather than crashing the daemon or client.
        }
      }
      idx = buf.indexOf('\n')
    }
  }
}
