import assert from 'node:assert/strict'
import test from 'node:test'
import {
  directoryFromWorktreeId,
  nodeOpenCodeClient,
  parseOpenCodeIdleMessage,
  parseOpenCodeModels,
  parseOpenCodeProviders,
  parseOpenCodeSessions
} from './opencode-client.ts'

test('opencode-client parsers extract providers, models, root sessions, and idle structured errors cleanly', () => {
  const providers = parseOpenCodeProviders({
    data: [
      { id: 'lmstudio', name: 'LM Studio', activation: 'enabled', settings: { baseURL: 'http://127.0.0.1:1234/v1' } },
      { id: 'opencode', name: 'OpenCode API', activation: 'enabled' }
    ]
  })
  assert.deepEqual(providers, [
    { id: 'lmstudio', name: 'LM Studio', activation: 'enabled', baseURL: 'http://127.0.0.1:1234/v1' },
    { id: 'opencode', name: 'OpenCode API', activation: 'enabled' }
  ])

  const models = parseOpenCodeModels({
    data: [{ id: 'google/gemma-4-31b', providerID: 'lmstudio', name: 'Gemma 4', enabled: true, status: 'active' }]
  })
  assert.deepEqual(models, [{ id: 'google/gemma-4-31b', providerID: 'lmstudio', name: 'Gemma 4', enabled: true, status: 'active' }])

  const sessions = parseOpenCodeSessions({
    data: [
      {
        id: 'ses_1',
        model: { id: 'google/gemma-4-31b', providerID: 'lmstudio', variant: 'default' },
        outcome: 'failed',
        time: { created: 10, updated: 20, idle: 20 },
        title: 'Build check',
        location: { directory: '/repo/a' }
      }
    ]
  })
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0]!.directory, '/repo/a')
  assert.equal(sessions[0]!.outcome, 'failed')

  const idle = parseOpenCodeIdleMessage({
    data: [
      {
        id: 'msg_1',
        type: 'idle',
        outcome: 'failed',
        time: { created: 123 },
        error: { type: 'rate_limit', message: '429', status: 429, retryAfterMs: 12000 }
      }
    ]
  })
  assert.deepEqual(idle, {
    id: 'msg_1',
    created: 123,
    outcome: 'failed',
    error: { type: 'rate_limit', message: '429', status: 429, retryAfterMs: 12000 }
  })

  assert.equal(directoryFromWorktreeId('repo-id::/Volumes/AI4TB/work'), '/Volumes/AI4TB/work')
  assert.equal(directoryFromWorktreeId('/Volumes/AI4TB/work'), '/Volumes/AI4TB/work')
  assert.equal(directoryFromWorktreeId('folder:abc'), undefined)
})

test('nodeOpenCodeClient invokes opencode api with exact operation IDs and params', async () => {
  const calls: string[][] = []
  const client = nodeOpenCodeClient(() => '/bin/opencode', async (_file, args) => {
    calls.push(args)
    if (args[1] === 'session.active') return JSON.stringify({ data: { ses_running: { type: 'running' } } })
    if (args[1] === 'session.switchModel') return ''
    return JSON.stringify({ data: [] })
  })

  await client.listProviders('/repo/x')
  await client.listModels('/repo/x')
  await client.listSessions(25)
  const active = await client.activeSessions()
  assert.equal(active.has('ses_running'), true)
  await client.latestIdleMessage('ses_1')
  await client.switchModel('ses_1', { providerID: 'ollama', id: 'qwen3:32b' })
  await client.sendPrompt('ses_1', 'Continue where you left off.')

  assert.deepEqual(calls[0], ['api', 'provider.list', '--param', 'location[directory]=/repo/x'])
  assert.deepEqual(calls[1], ['api', 'model.list', '--param', 'location[directory]=/repo/x'])
  assert.deepEqual(calls[2], ['api', 'session.list', '--param', 'limit=25', '--param', 'order=desc', '--param', 'parentID=null', '--param', 'archived=false'])
  assert.deepEqual(calls[4], ['api', 'session.message.list', '--param', 'sessionID=ses_1', '--param', 'type=idle', '--param', 'limit=1', '--param', 'order=desc'])
  assert.deepEqual(calls[5], ['api', 'session.switchModel', '--param', 'sessionID=ses_1', '--data', JSON.stringify({ model: { providerID: 'ollama', id: 'qwen3:32b' } })])
  assert.deepEqual(calls[6], ['api', 'session.prompt', '--param', 'sessionID=ses_1', '--data', JSON.stringify({ text: 'Continue where you left off.', resume: true })])
})
