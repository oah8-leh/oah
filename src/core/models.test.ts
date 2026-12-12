// A model's own weekly window: which bucket is a model's, and which is the one shown.
import assert from 'node:assert/strict'
import test from 'node:test'
import { bucketFor, fullest, modelBuckets, modelName, sameModel, withBuckets } from './models.ts'
import type { ModelWindow, SeatUsage } from './types.ts'

const bucket = (name: string, usedPercent: number): ModelWindow => ({ name, usedPercent, resetsAt: null })

test('a model: a family as a banner or a bucket names it, or a full model id', () => {
  assert.equal(sameModel('fable', 'claude-fable-5-2'), true)
  assert.equal(sameModel('claude-fable-5-2[1m]', 'Fable'), true)
  assert.equal(sameModel('fable', 'fable'), true)
  assert.equal(sameModel('opus', 'claude-fable-5-2'), false)
  // Token boundaries prevent substring false positives (e.g. o3 vs gpt-4o3).
  assert.equal(sameModel('o3', 'gpt-4o3'), false)
  assert.equal(sameModel('o3', 'openai/o3-mini'), true)
  // Antigravity's shared pool is no model a session is known to run.
  assert.equal(sameModel('Claude and GPT weekly', 'claude-fable-5-2'), false)
  assert.equal(sameModel(undefined, 'fable'), false)
  assert.equal(sameModel('', 'fable'), false)
  assert.equal(modelName('fable'), 'Fable')
})

test('the bucket of a model is its own, whichever is the fullest; a reading with one bucket has that one', () => {
  const usage: SeatUsage = { known: true, model: bucket('fable', 100), models: [bucket('fable', 100), bucket('opus', 40)] }
  assert.equal(bucketFor(usage, 'claude-opus-5-5')?.usedPercent, 40)
  assert.equal(bucketFor(usage, 'fable')?.usedPercent, 100)
  assert.equal(bucketFor(usage, 'claude-sonnet-5-5'), undefined)
  // A session whose model is not known has no bucket; nor has an account with no numbers.
  assert.equal(bucketFor(usage, undefined), undefined)
  assert.equal(bucketFor({ ...usage, known: false }, 'fable'), undefined)
  // A reading from before every bucket was kept: the one it has.
  const old: SeatUsage = { known: true, model: bucket('fable', 70) }
  assert.deepEqual(modelBuckets(old), [bucket('fable', 70)])
  assert.equal(bucketFor(old, 'claude-fable-5-2')?.usedPercent, 70)
  assert.equal(bucketFor(old, 'claude-opus-5-5'), undefined)
  assert.deepEqual(modelBuckets({}), [])
  assert.deepEqual(modelBuckets(undefined), [])
})

test('the one shown is the fullest; no buckets, no fields', () => {
  assert.equal(fullest([bucket('fable', 19), bucket('opus', 64), bucket('sonnet', 64)])?.name, 'opus')
  assert.equal(fullest([]), undefined)
  assert.deepEqual(withBuckets([bucket('fable', 19), bucket('opus', 64)]), { model: bucket('opus', 64), models: [bucket('fable', 19), bucket('opus', 64)] })
  assert.deepEqual(withBuckets([]), {})
})
