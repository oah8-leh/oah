// The daemon publishes status.tsv in display order. Footers only read it, so they can run on
// every redraw without starting the daemon or asking a provider for usage.
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { percentLeft } from '../core/labels.ts'
import { DATA_DIR, DEFAULT_BAR_WIDTH, STATUS_NAME } from '../core/statusline.ts'
import { nodeFiles, type Files } from '../core/statusline-files.ts'
import { VERSION } from '../core/version.ts'

type FooterProvider = 'antigravity' | 'codex'
type Tone = 'dim' | 'green' | 'yellow' | 'red' | 'boldRed' | 'bold' | 'boldYellow'
type Span = string | { text: string; tone: Tone }

function footerRows(source: string, provider: FooterProvider, now = Date.now()): Span[][] {
  let width = DEFAULT_BAR_WIDTH
  const seats = []
  /** Accounts paused in Orca Settings (`hold` rows), by account id. */
  const held = new Set<string>()
  for (const line of source.split('\n')) {
    const [kind, service, id, label, selected, fiveHour, week, cooldown, model, modelName] = line.split('\t')
    if (kind === 'width' && service && /^[1-9]\d?$/.test(service)) width = Number(service)
    if (kind === 'hold' && service === provider && id) held.add(id)
    if (kind !== 'seat' || service !== provider || !label) continue
    const chars = [...label]
    seats.push({
      id,
      label: chars.length > 15 ? `${chars.slice(0, 14).join('')}…` : label,
      length: Math.min(chars.length, 15),
      selected: selected === '1', fiveHour, week, cooldown, model,
      modelName: modelName && modelName !== '-' ? [...modelName].slice(0, 64).join('') : undefined
    })
  }
  const labelWidth = seats.reduce((max, seat) => Math.max(max, seat.length), 1)
  const modelWidth = seats.reduce((max, seat) => Math.max(max, [...(seat.modelName ?? '')].length), 5)
  const hasModel = seats.some(seat => seat.modelName || (seat.model && seat.model !== '-'))
  const quota = (used: string | undefined): Span[] => {
    const left = used && /^-?\d+$/.test(used) ? percentLeft(Number(used)) : undefined
    if (left === undefined) return [{ text: '·'.repeat(width), tone: 'dim' }, '  n/a']
    const filled = left > 0 ? Math.max(1, Math.round(left * width / 100)) : 0
    const tone = left === 0 ? 'boldRed' : left <= 20 ? 'red' : left <= 50 ? 'yellow' : 'green'
    return [
      { text: '█'.repeat(filled), tone },
      { text: '░'.repeat(width - filled), tone: 'dim' },
      { text: ` ${String(left).padStart(3)}%`, tone }
    ]
  }
  return seats.map(seat => {
    const row: Span[] = [
      seat.selected ? '▶ ' : { text: '· ', tone: 'dim' },
      seat.selected ? { text: seat.label, tone: 'bold' } : seat.label,
      `${' '.repeat(labelWidth - seat.length)}  5h `, ...quota(seat.fiveHour),
      '  7d ', ...quota(seat.week)
    ]
    if (hasModel) {
      const name = seat.modelName ?? 'model'
      row.push(`  ${name}${' '.repeat(modelWidth - [...name].length)} `, ...quota(seat.model))
    }
    const left = Number(seat.cooldown) - Math.floor(now / 1000)
    if (left > 0 && Number.isSafeInteger(left)) {
      const minutes = Math.floor(left / 60)
      const time = minutes >= 60 ? `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m` : minutes ? `${minutes}m` : `${left}s`
      row.push({ text: `  ⏸${time}`, tone: 'boldYellow' })
    }
    if (seat.id && held.has(seat.id)) row.push({ text: '  paused in Orca', tone: 'dim' })
    return row.filter(span => typeof span === 'string' || span.text.length > 0)
  })
}

const ANSI: Record<Tone, string> = { dim: '2', green: '32', yellow: '33', red: '31', boldRed: '1;31', bold: '1', boldYellow: '1;33' }

export function antigravityFooter(source: string, opts?: { color?: boolean }): string {
  const useColor = opts?.color ?? !('NO_COLOR' in process.env)
  return footerRows(source, 'antigravity').map(row => row.map(span => typeof span === 'string' || !useColor
    ? (typeof span === 'string' ? span : span.text)
    : `\x1b[${ANSI[span.tone]}m${span.text}\x1b[0m`).join('')).join('\n')
}

const CODEX_STYLE: Record<Tone, { color?: string; weight?: 'bold' }> = {
  dim: { color: 'status-metadata' }, green: { color: 'green' }, yellow: { color: 'yellow' },
  red: { color: 'red' }, boldRed: { color: 'red', weight: 'bold' }, bold: { weight: 'bold' },
  boldYellow: { color: 'yellow', weight: 'bold' }
}

function codexTree(rows: Span[][], model: unknown) {
  const children: (string | { type: 'text'; props: typeof CODEX_STYLE[Tone]; children: string[] })[] = []
  if (typeof model === 'string' && model) children.push(model.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 100))
  let nodes = 1 + children.length
  let bytes = Buffer.from(String(children[0] ?? '')).length
  for (const row of rows.length ? rows : [['OAH: no quota data yet']]) {
    // Codex collapses ASCII spaces. Preserve the quota columns and use authored line breaks.
    const line = row.map(span => typeof span === 'string' ? span.replace(/ /g, '\u00a0') : {
      type: 'text' as const, props: CODEX_STYLE[span.tone], children: [span.text.replace(/ /g, '\u00a0')]
    })
    const lineNodes = line.reduce((sum, span) => sum + (typeof span === 'string' ? 1 : 2), 1)
    const lineBytes = line.reduce((sum, span) => sum + Buffer.from(typeof span === 'string' ? span : span.children[0]!).length, 1)
    if (nodes + lineNodes > 256 || bytes + lineBytes > 16 * 1024) break
    if (children.length) children.push('\n')
    children.push(...line)
    nodes += lineNodes
    bytes += lineBytes
  }
  return { type: 'text', children }
}

const FOOTER_URI = 'ui://oah-statusline/footer'
const TOOL = {
  name: 'statusline',
  title: 'OAH account quotas',
  description: 'Show Codex account quotas in the OAH display order.',
  inputSchema: { type: 'object', properties: {} },
  _meta: { 'openai/ui': { entrypoints: [{ type: 'statusline', resourceUri: FOOTER_URI }] } }
}
const RESOURCE = { uri: FOOTER_URI, name: 'OAH account quotas', mimeType: 'application/json' }

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function codexReply(line: string, readStatus: () => string): unknown {
  let request: Record<string, unknown>
  try {
    request = object(JSON.parse(line))
  } catch {
    return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }
  }
  const id = request.id
  const reply = { jsonrpc: '2.0', id: typeof id === 'string' || typeof id === 'number' ? id : null }
  if (request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    return { ...reply, error: { code: -32600, message: 'Invalid request' } }
  }
  if (id === undefined) return
  const params = object(request.params)
  switch (request.method) {
    case 'initialize':
      return { ...reply, result: {
        protocolVersion: params.protocolVersion === '2025-11-25' ? '2025-11-25' : '2025-06-18',
        capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'oah-statusline', version: VERSION }
      } }
    case 'ping': return { ...reply, result: {} }
    case 'tools/list': return { ...reply, result: { tools: [TOOL] } }
    case 'resources/list': return { ...reply, result: { resources: [RESOURCE] } }
    case 'resources/templates/list': return { ...reply, result: { resourceTemplates: [] } }
    case 'tools/call':
      if (params.name !== TOOL.name) break
      return { ...reply, result: { content: [{ type: 'text', text: 'Select OAH account quotas from /statusline.' }] } }
    case 'resources/read': {
      if (params.uri !== FOOTER_URI) break
      const state = object(object(params._meta)['com.openai/codex-statusline-state'])
      const model = object(object(state.thread).model).display_name
      const tree = codexTree(footerRows(readStatus(), 'codex'), model)
      return { ...reply, result: { contents: [{ ...RESOURCE, text: JSON.stringify(tree) }] } }
    }
    default: return { ...reply, error: { code: -32601, message: 'Method not found' } }
  }
  return { ...reply, error: { code: -32602, message: 'Invalid parameters' } }
}

export async function runFooter(provider: FooterProvider, files: Files = nodeFiles()): Promise<void> {
  const readStatus = () => files.read(join(files.home, DATA_DIR, STATUS_NAME)) ?? ''
  if (provider === 'antigravity') {
    const text = antigravityFooter(readStatus())
    if (text) process.stdout.write(`${text}\n`)
    return
  }
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of input) {
    if (!line.trim()) continue
    const reply = codexReply(line, readStatus)
    if (reply !== undefined) process.stdout.write(`${JSON.stringify(reply)}\n`)
  }
}
