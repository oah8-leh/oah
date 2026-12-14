import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  inferHermesProviderFromBaseUrl,
  nodeHermesClient,
  parseHermesConfigYaml,
  parseHermesFailedTurnError,
  resolveHermesSessionModel
} from './hermes-client.ts'

test('parseHermesConfigYaml extracts model defaults, providers map, and legacy custom_providers list', () => {
  const yaml = `
_config_version: 59
model:
  default: "qwen3:32b" # inline comment
  provider: "ollama"
  base_url: "http://127.0.0.1:11434/v1"
providers:
  mlx-local:
    name: "MLX Local"
    base_url: "http://127.0.0.1:9000/v1"
custom_providers:
  - name: "llama-box"
    base_url: "http://127.0.0.1:8080/v1"
`
  const parsed = parseHermesConfigYaml(yaml)
  assert.equal(parsed.defaultModel, 'qwen3:32b')
  assert.equal(parsed.defaultProvider, 'ollama')
  assert.equal(parsed.defaultBaseUrl, 'http://127.0.0.1:11434/v1')
  assert.deepEqual(parsed.providers, [
    { id: 'mlx-local', name: 'MLX Local', baseUrl: 'http://127.0.0.1:9000/v1' },
    { id: 'llama-box', name: 'llama-box', baseUrl: 'http://127.0.0.1:8080/v1' }
  ])
})

test('parseHermesFailedTurnError parses HTTP status, error_surface, and retry_after', () => {
  const err = parseHermesFailedTurnError(
    JSON.stringify({
      error: 'HTTP 503: Service Unavailable',
      error_surface: { code: 'provider_overload', retry_after: 12 }
    })
  )
  assert.deepEqual(err, {
    type: 'provider_overload',
    message: 'HTTP 503: Service Unavailable',
    status: 503,
    retryAfterMs: 12_000
  })

  const inferred = inferHermesProviderFromBaseUrl('http://127.0.0.1:1234/v1')
  assert.equal(inferred, 'lmstudio')
})

test('resolveHermesSessionModel infers provider from billing, base_url, prefix, and discovered local hints', () => {
  const cfg = parseHermesConfigYaml('model:\n  default: "gemma-4"\n  provider: "lmstudio"\n')
  const hints = new Map([['nvidia-nemotron-3.5-super-vl-120b-a12b-mlx', 'lmstudio']])

  assert.deepEqual(
    resolveHermesSessionModel({
      rawModel: 'nvidia-nemotron-3.5-super-vl-120b-a12b-mlx',
      billingProvider: null,
      billingBaseUrl: null,
      modelConfig: null,
      config: cfg,
      modelProviderHints: hints
    }),
    { providerID: 'lmstudio', id: 'nvidia-nemotron-3.5-super-vl-120b-a12b-mlx' }
  )

  assert.deepEqual(
    resolveHermesSessionModel({
      rawModel: 'qwen3:32b',
      billingProvider: 'custom',
      billingBaseUrl: 'http://127.0.0.1:11434/v1',
      modelConfig: null,
      config: cfg
    }),
    { providerID: 'ollama', id: 'qwen3:32b' }
  )
})

test('nodeHermesClient probes local models and reads state.db sessions and failed_turn metadata read-only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oah-hermes-test-'))
  try {
    writeFileSync(
      join(dir, 'config.yaml'),
      `model:\n  default: "qwen3:32b"\n  provider: "ollama"\nproviders:\n  mlx-local:\n    base_url: "http://127.0.0.1:9000/v1"\n`
    )

    const db = new DatabaseSync(join(dir, 'state.db'))
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        model TEXT,
        model_config TEXT,
        parent_session_id TEXT,
        started_at REAL NOT NULL,
        ended_at REAL,
        cwd TEXT,
        billing_provider TEXT,
        billing_base_url TEXT,
        title TEXT,
        last_activity_at REAL,
        archived INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT,
        finish_reason TEXT,
        display_kind TEXT,
        display_metadata TEXT,
        timestamp REAL NOT NULL
      );
    `)
    db.exec(`
      INSERT INTO sessions (id, source, model, parent_session_id, started_at, ended_at, cwd, billing_provider, billing_base_url, title, last_activity_at, archived)
      VALUES
        ('local-1', 'local', 'nvidia-nemotron-mlx', NULL, 1000, NULL, '/repo/app', NULL, NULL, 'Fix bug', 1050, 0),
        ('local-sub', 'local', 'qwen3:32b', 'local-1', 1001, NULL, '/repo/app', 'ollama', NULL, 'Sub', 1051, 0),
        ('local-busy', 'local', 'qwen3:32b', NULL, 1002, NULL, '/repo/app', 'ollama', NULL, 'Running', 1995, 0),
        ('local-cron', 'cron', 'qwen3:32b', NULL, 1003, NULL, '/repo/app', 'ollama', NULL, 'Cron', 1053, 0);
      INSERT INTO messages (session_id, role, content, finish_reason, display_kind, display_metadata, timestamp)
      VALUES
        ('local-1', 'user', 'SECRET USER PROMPT', NULL, NULL, NULL, 1040),
        ('local-1', 'assistant', 'SECRET ERROR TEXT', NULL, 'failed_turn', '{"error":"HTTP 503: overloaded","error_surface":{"status":503}}', 1050),
        ('local-busy', 'user', 'still running', NULL, NULL, NULL, 1995);
    `)
    db.close()

    const client = nodeHermesClient({
      hermesHome: () => dir,
      now: () => 2_000_000,
      fetch: async (url) => {
        if (url === 'http://127.0.0.1:1234/v1/models') {
          return { ok: true, status: 200, json: async () => ({ data: [{ id: 'nvidia-nemotron-mlx' }] }) }
        }
        if (url === 'http://127.0.0.1:11434/api/tags') {
          return { ok: true, status: 200, json: async () => ({ models: [{ name: 'qwen3:32b' }] }) }
        }
        if (url === 'http://127.0.0.1:9000/v1/models') {
          return { ok: true, status: 200, json: async () => ({ data: [{ id: 'gemma-4-mlx' }] }) }
        }
        return { ok: false, status: 404, json: async () => ({}) }
      }
    })

    const providers = await client.listProviders()
    assert.ok(providers.some((p) => p.id === 'lmstudio'))
    assert.ok(providers.some((p) => p.id === 'ollama'))
    assert.ok(providers.some((p) => p.id === 'mlx-local'))

    const models = await client.listModels()
    assert.deepEqual(
      models.map((m) => `${m.providerID}/${m.id}`).sort(),
      ['lmstudio/nvidia-nemotron-mlx', 'mlx-local/gemma-4-mlx', 'ollama/qwen3:32b']
    )

    const sessions = await client.listSessions(20)
    // Excludes subagent and cron.
    assert.deepEqual(sessions.map((s) => s.id), ['local-busy', 'local-1'])
    const failed = sessions.find((s) => s.id === 'local-1')!
    assert.deepEqual(failed.model, { providerID: 'lmstudio', id: 'nvidia-nemotron-mlx' })
    assert.equal(failed.outcome, 'failed')
    assert.equal(failed.directory, '/repo/app')

    const active = await client.activeSessions()
    assert.equal(active.has('local-busy'), true)
    assert.equal(active.has('local-1'), false)

    const idle = await client.latestIdleMessage('local-1')
    assert.ok(idle)
    assert.equal(idle.outcome, 'failed')
    assert.equal(idle.error?.status, 503)
    assert.equal(idle.error?.message, 'HTTP 503: overloaded')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
