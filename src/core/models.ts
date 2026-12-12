// A model's own weekly window (Claude Fable, …) is a fact about one account and one model: "Fable
// is used up on this account", not "this account is used up". It counts for a session only when
// the plugin knows that session runs that model. Pure helpers: which bucket is a model's, and
// which is the fullest (for the places that show one).
import type { ModelWindow, SeatUsage } from './types.ts'

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const hasToken = (haystack: string, needle: string) =>
  new RegExp(`(?:^|[^a-z0-9])${escapeRe(needle)}(?:$|[^a-z0-9])`).test(haystack)

/** Do two model names mean the same model? One is a family as a banner or a bucket names it
 *  (`fable`), the other may be a full model id (`claude-fable-5-2[1m]`): matched on token boundaries. */
export function sameModel(a: string | undefined, b: string | undefined): boolean {
  const x = a?.trim().toLowerCase()
  const y = b?.trim().toLowerCase()
  if (!x || !y) return false
  return x === y || hasToken(x, y) || hasToken(y, x)
}

/** Every model bucket of a reading. A reading from before buckets were kept apart (a remembered
 *  one, an older daemon's) has only the fullest: that one. */
export function modelBuckets(usage: Pick<SeatUsage, 'model' | 'models'> | undefined): ModelWindow[] {
  if (!usage) return []
  if (usage.models?.length) return usage.models
  return usage.model ? [usage.model] : []
}

/** The bucket of `model` in a reading, when it has one. */
export function bucketFor(usage: Pick<SeatUsage, 'known' | 'model' | 'models'> | undefined, model: string | undefined): ModelWindow | undefined {
  if (!usage?.known || !model) return undefined
  return modelBuckets(usage).find((bucket) => sameModel(bucket.name, model))
}

/** The fullest of some buckets (the first of equals), or none. */
export function fullest(buckets: readonly ModelWindow[]): ModelWindow | undefined {
  let best: ModelWindow | undefined
  for (const bucket of buckets) if (!best || bucket.usedPercent > best.usedPercent) best = bucket
  return best
}

/** `model` and `models` for a reading, from the buckets it carries: nothing when it has none. */
export function withBuckets(buckets: readonly ModelWindow[]): Pick<SeatUsage, 'model' | 'models'> {
  const top = fullest(buckets)
  return top ? { model: top, models: [...buckets] } : {}
}

/** A model's name as a person reads it: `fable` → `Fable`. */
export function modelName(name: string): string {
  return name ? name[0]!.toUpperCase() + name.slice(1) : name
}
