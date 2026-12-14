// The plugin's update checks, pure parts: versions, tags, when checks and automatic updates are
// due, and how this copy was installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  approveCommandFrom,
  AUTO_AWAY,
  AUTO_SOAK,
  autoDue,
  CHECK_EVERY,
  checkDue,
  compareVersions,
  HOUR,
  installFromList,
  latestTag,
  LOG_SIZE,
  parseVersion,
  pluginKeyFromPath,
  updateCommand,
  withLog
} from './update.ts'

test('versions: x.y.z compared as numbers; anything else is not a version', () => {
  assert.deepEqual(parseVersion('v0.10.2'), [0, 10, 2])
  assert.equal(parseVersion('0.9.0-beta.1'), null)
  assert.equal(parseVersion('1.2'), null)
  assert.ok(compareVersions('0.10.0', '0.9.9') > 0)
  assert.ok(compareVersions('0.8.1', '0.8.2') < 0)
  assert.equal(compareVersions('v1.0.0', '1.0.0'), 0)
  assert.ok(compareVersions('junk', '0.0.1') < 0)
})

test('the newest release tag: vX.Y.Z only, by number not by text', () => {
  assert.equal(latestTag(['v0.6.0', 'v0.10.0', 'v0.9.3', 'v1', 'v2.0.0-rc.1', 'latest']), '0.10.0')
  assert.equal(latestTag(['nightly']), undefined)
})

test('checks: every 12 h (plus jitter); after failures 1 h, 2 h, 4 h, never more than 12 h', () => {
  const at = 1_000_000_000
  assert.equal(checkDue({}, at), true)
  assert.equal(checkDue({ checkedAt: at }, at + CHECK_EVERY - 1), false)
  assert.equal(checkDue({ checkedAt: at }, at + CHECK_EVERY, 60_000), false)
  assert.equal(checkDue({ checkedAt: at }, at + CHECK_EVERY + 60_000, 60_000), true)
  assert.equal(checkDue({ checkedAt: at, failures: 1 }, at + HOUR), true)
  assert.equal(checkDue({ checkedAt: at, failures: 3 }, at + 3 * HOUR), false)
  assert.equal(checkDue({ checkedAt: at, failures: 3 }, at + 4 * HOUR), true)
  assert.equal(checkDue({ checkedAt: at, failures: 10 }, at + CHECK_EVERY), true)
})

test('automatic update: only a newer, unskipped, unblocked version, an hour after it is out, quiet and away, from GitHub or a catalog', () => {
  const at = 1_000_000_000
  const base = { latest: '0.9.0', latestSeenAt: at - AUTO_SOAK }
  const due = (over: object, kind: Parameters<typeof autoDue>[2] = 'git', quiet = true, idle = AUTO_AWAY) => autoDue({ ...base, ...over }, '0.8.1', kind, at, quiet, idle)
  assert.equal(due({}), true)
  assert.equal(due({ latest: '0.8.1' }), false, 'not newer')
  assert.equal(due({ latestSeenAt: at - AUTO_SOAK + 1 }), false, 'too fresh')
  assert.equal(due({ skipped: '0.9.0' }), false)
  assert.equal(due({ autoBlocked: '0.9.0' }), false, 'needs approval')
  assert.equal(due({ pending: { from: '0.8.1', startedAt: at, by: 'auto' } }), false)
  assert.equal(due({}, 'folder'), false)
  assert.equal(due({}, 'dev'), false)
  assert.equal(due({}, 'catalog'), true)
  assert.equal(due({}, 'git', false), false, 'a hand-off is running')
  assert.equal(due({}, 'git', true, AUTO_AWAY - 1), false, 'the user is here')
  // Failed tries: again after 1 h, 6 h, 24 h, then left to the user.
  assert.equal(due({ attempts: { version: '0.9.0', count: 1, lastAt: at - HOUR + 1 } }), false)
  assert.equal(due({ attempts: { version: '0.9.0', count: 1, lastAt: at - HOUR } }), true)
  assert.equal(due({ attempts: { version: '0.9.0', count: 3, lastAt: at - 24 * HOUR } }), true)
  assert.equal(due({ attempts: { version: '0.9.0', count: 4, lastAt: at - 100 * HOUR } }), false)
  assert.equal(due({ attempts: { version: '0.8.9', count: 4, lastAt: at } }), true, 'tries of another version do not count')
})

test('install source: from the plugin key this code runs under, or this repository', () => {
  assert.equal(pluginKeyFromPath('/Users/me/Library/Application Support/orca/plugins/local.oah/3487bb/src/daemon/main.ts'), 'local.oah')
  assert.equal(pluginKeyFromPath('/Volumes/x/orca-auto-handoff/src/daemon/main.ts'), undefined)
  const list = {
    ok: true,
    result: {
      plugins: [
        { pluginKey: 'stablyai.theme', source: { kind: 'bundled' }, bundled: true },
        { pluginKey: 'local.oah', version: '0.8.0', isDev: false, repository: 'https://github.com/oah8-leh/oah', source: { kind: 'local-path', reference: '/repo' } },
        { pluginKey: 'ngoohebi.oah', version: '0.8.1', repository: 'https://github.com/oah8-leh/oah.git', source: { kind: 'git', reference: 'v0.8.1' } }
      ]
    }
  }
  assert.deepEqual(installFromList(list, 'local.oah'), { kind: 'folder', pluginKey: 'local.oah', reference: '/repo', version: '0.8.0' })
  assert.deepEqual(installFromList(list, 'ngoohebi.oah'), { kind: 'git', pluginKey: 'ngoohebi.oah', reference: 'v0.8.1', version: '0.8.1' })
  assert.equal(installFromList({ result: { plugins: [{ pluginKey: 'x.oah', isDev: true, source: { kind: 'local-path' } }] } }, 'x.oah').kind, 'dev')
  assert.equal(installFromList({ result: { plugins: [{ pluginKey: 'x.oah', source: { kind: 'marketplace' } }] } }, 'x.oah').kind, 'catalog')
  assert.deepEqual(installFromList({ result: { plugins: [] } }), { kind: 'none' })
  assert.equal(updateCommand({ kind: 'git', pluginKey: 'ngoohebi.oah' }), 'orca plugin update ngoohebi.oah')
  assert.equal(updateCommand({ kind: 'dev' }), 'orca plugin dev reload')
  assert.equal(updateCommand({ kind: 'none' }), undefined)
})

test('approval: the approve command from the CLI answer, else one built from its fingerprint', () => {
  const install = { kind: 'git' as const, pluginKey: 'ngoohebi.oah' }
  assert.equal(
    approveCommandFrom(JSON.stringify({ ok: false, error: { code: 'approval_required', data: { command: 'orca plugin update ngoohebi.oah --approve ap1-xyz' } } }), install),
    'orca plugin update ngoohebi.oah --approve ap1-xyz'
  )
  assert.equal(approveCommandFrom(JSON.stringify({ ok: false, error: { code: 'approval_required', data: { fingerprint: 'ap1-abc' } } }), install), 'orca plugin update ngoohebi.oah --approve ap1-abc')
  assert.equal(approveCommandFrom('Run: orca plugin update ngoohebi.oah --approve ap1-q to approve', install), 'orca plugin update ngoohebi.oah --approve ap1-q')
  // What Orca 1.4 answers (new settings count as more access).
  assert.equal(
    approveCommandFrom(JSON.stringify({ id: 'local', ok: false, error: { code: 'approval_required', message: 'local.oah 0.9.0 needs approval…', data: { pluginKey: 'local.oah', version: '0.9.0', action: 'update', approvalFingerprint: 'ap1-93d1' } } }), { kind: 'folder', pluginKey: 'local.oah' }),
    'orca plugin update local.oah --approve ap1-93d1'
  )
  assert.equal(approveCommandFrom('{}', install), 'orca plugin update ngoohebi.oah')
})

test('the log: newest first, the last 20', () => {
  let log = withLog(undefined, { at: 1, from: '0.1.0', result: 'failed', by: 'auto' })
  for (let i = 2; i <= 30; i++) log = withLog(log, { at: i, from: '0.1.0', result: 'failed', by: 'auto' })
  assert.equal(log.length, LOG_SIZE)
  assert.equal(log[0]!.at, 30)
})

test('one version everywhere: package.json, orca-plugin.json (and its panel title), version.ts, README', async () => {
  const { readFileSync } = await import('node:fs')
  const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url) as never, 'utf8')
  const { VERSION } = await import('./version.ts')
  const manifest = JSON.parse(read('orca-plugin.json'))
  assert.equal(JSON.parse(read('package.json')).version, VERSION)
  assert.equal(manifest.version, VERSION)
  assert.ok(manifest.contributes.panels.every((p: { title: string }) => p.title.endsWith(`v${VERSION}`)))
  assert.ok(read('README.md').startsWith(`# OAH (Orca Auto Hand-off) v${VERSION}\n`))
})
