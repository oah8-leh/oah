import assert from 'node:assert/strict'
import test from 'node:test'
import { renderStatusFile } from '../core/statusline.ts'
import type { Snapshot } from '../core/types.ts'
import { antigravityFooter, codexReply } from './statusline.ts'

const request = (method: string, params?: unknown) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
const uri = 'ui://oah-statusline/footer'
type FooterNode = string | { type: string; props?: { color?: string; weight?: string }; children: FooterNode[] }
const content = (node: FooterNode): string => typeof node === 'string' ? node : node.children.map(content).join('')

test("both terminal footers use Claude-style account rows, the active account first", () => {
  const now = 1_800_000_000_000
  const seats: Snapshot['seats'] = []
  for (const provider of ['codex', 'antigravity'] as const) {
    seats.push(
      { key: `${provider}:a`, provider, accountId: 'a', label: 'Active account long', active: true, usage: { known: false } },
      { key: `${provider}:b`, provider, accountId: 'b', label: 'First', active: false, usage: {
        known: true, session: { usedPercent: 99, resetsAt: null }, weekly: { usedPercent: 50, resetsAt: null },
        model: { name: 'gemini', usedPercent: 100, resetsAt: null }
      } }
    )
  }
  const source = renderStatusFile({
    paused: false, updatedAt: now, seats, waiting: [], history: [],
    services: { claude: true, codex: true, antigravity: true },
    order: { codex: ['codex:b', 'codex:a'], antigravity: ['antigravity:b', 'antigravity:a'] }
  }, '', now, 4)
  // The active account leads, though Orca lists it second.
  const expected = [
    '▶ Active account…  5h ····  n/a  7d ····  n/a  model  ····  n/a',
    '· First            5h █░░░   1%  7d ██░░  50%  gemini ░░░░   0%'
  ].join('\n')
  const agy = antigravityFooter(source)
  assert.equal(agy.replace(/\x1b\[[\d;]+m/g, ''), expected)
  assert.ok(agy.includes('\x1b[31m█\x1b[0m'))
  assert.ok(agy.includes('\x1b[1mActive account…\x1b[0m'))
  const read = codexReply(request('resources/read', { uri }), () => source) as { result: { contents: { text: string }[] } }
  const tree: Exclude<FooterNode, string> = JSON.parse(read.result.contents[0]!.text)
  assert.equal(content(tree).replace(/\u00a0/g, ' '), expected)
  assert.ok(tree.children.some(node => typeof node !== 'string' && node.props?.color === 'red' && content(node) === '█'))
  assert.ok(tree.children.some(node => typeof node !== 'string' && node.props?.weight === 'bold' && content(node) === 'Active\u00a0account…'))
})

test('Codex can discover and read the footer over MCP', () => {
  const discover = codexReply(request('tools/list'), () => '') as { result: { tools: { _meta: { 'openai/ui': { entrypoints: { type: string; resourceUri: string }[] } } }[] } }
  const entry = discover.result.tools[0]?._meta['openai/ui'].entrypoints[0]
  assert.equal(entry?.type, 'statusline')
  const read = codexReply(request('resources/read', {
    uri: entry?.resourceUri,
    _meta: { 'com.openai/codex-statusline-state': { thread: { model: { display_name: 'Codex model' } } } }
  }), () => 'width\t4\nseat\tcodex\ta\tAccount\t1\t0\t20') as { result: { contents: { mimeType: string; text: string }[] } }
  assert.equal(read.result.contents[0]?.mimeType, 'application/json')
  assert.equal(content(JSON.parse(read.result.contents[0]!.text)).replace(/\u00a0/g, ' '), 'Codex model\n▶ Account  5h ████ 100%  7d ███░  80%')
  assert.equal(codexReply('{"jsonrpc":"2.0","method":"notifications/initialized"}', () => ''), undefined)
})

test('both terminal footers mark an account paused in Orca, by its pause row', () => {
  const source = [
    'width\t4',
    'seat\tcodex\ta\tActive\t1\t0\t20',
    'seat\tcodex\tb\tSpare\t0\t10\t10',
    'seat\tantigravity\tb\tOther\t1\t0\t0',
    // Held out: the Codex account `b`. An Antigravity account with the same id is another account.
    'hold\tcodex\tb'
  ].join('\n')
  const plainText = (s: string) => s.replace(/\x1b\[[\d;]+m/g, '')
  const read = codexReply(request('resources/read', { uri }), () => source) as { result: { contents: { text: string }[] } }
  assert.equal(content(JSON.parse(read.result.contents[0]!.text)).replace(/ /g, ' '), [
    '▶ Active  5h ████ 100%  7d ███░  80%',
    '· Spare   5h ████  90%  7d ████  90%  paused in Orca'
  ].join('\n'))
  assert.equal(plainText(antigravityFooter(source)), '▶ Other  5h ████ 100%  7d ████ 100%')
  // The mark is dim, as the row's other quiet parts are.
  assert.ok(antigravityFooter(source.replace('hold\tcodex\tb', 'hold\tantigravity\tb')).includes('\x1b[2m  paused in Orca\x1b[0m'))
})
