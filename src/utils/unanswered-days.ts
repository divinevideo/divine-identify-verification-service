// The days a claim's checks went unanswered by a server the person chose
// (#124). A claim on such a server fails once this reaches
// UNANSWERED_DAYS_TO_FAIL different days with no answered check in between,
// so a server that is gone for good stops reading as an outage forever.
// Counting days rather than time since the first failure keeps a claim that is
// rarely checked from failing on one check after a long gap.

/** Different days with an unanswered check, and no answered check between them, after which a claim fails. */
export const UNANSWERED_DAYS_TO_FAIL = 7

/**
 * How long a record outlives its last unanswered check, so a claim that stops
 * being checked leaves nothing behind. Unanswered checks further apart than
 * this start the count again.
 */
export const UNANSWERED_RECORD_TTL = 30 * 24 * 60 * 60

interface UnansweredRecord {
  // Distinct UTC dates (YYYY-MM-DD), oldest first, at most UNANSWERED_DAYS_TO_FAIL of them.
  days: string[]
  reset?: string
}

// The claim's cache key, hashed: the cache key may already use all of KV's
// 512 bytes (fitsStorageKeys), so a prefix on it could overflow.
async function recordKey(claimKey: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(claimKey))
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  return `unanswered|${hex}`
}

const UTC_DATE = /^\d{4}-\d{2}-\d{2}$/

// Only entries shaped like a date are kept, so a corrupt record can't add days.
function readRecord(raw: string | null, reset: string | null): UnansweredRecord {
  if (!raw) return { days: [] }
  try {
    const parsed = JSON.parse(raw) as { days?: unknown; reset?: unknown }
    // A fallback marker outlives every record written before that answer.
    // Once it expires, a newer record can keep counting its own days.
    if (reset !== null && parsed.reset !== reset) return { days: [] }
    if (Array.isArray(parsed.days)) {
      return { days: parsed.days.filter((day): day is string => typeof day === 'string' && UTC_DATE.test(day)) }
    }
  } catch {}
  return { days: [] }
}

/**
 * Adds the UTC day of `nowSeconds` to the claim's record and returns how many
 * different days it now holds. Only the last UNANSWERED_DAYS_TO_FAIL are kept,
 * which is all the count needs.
 */
export async function unansweredDay(kv: KVNamespace, claimKey: string, nowSeconds: number): Promise<number> {
  const key = await recordKey(claimKey)
  const today = new Date(nowSeconds * 1000).toISOString().slice(0, 10)
  const [raw, reset] = await Promise.all([kv.get(key), kv.get(`reset|${key}`)])
  const { days } = readRecord(raw, reset)
  const kept = [...new Set([...days, today])].sort().slice(-UNANSWERED_DAYS_TO_FAIL)
  // A day already recorded changes nothing, so it isn't saved again. The TTL
  // then runs from today's first unanswered check, which is close enough.
  if (days.includes(today)) return kept.length
  await kv.put(key, JSON.stringify({ days: kept, reset: reset ?? undefined } satisfies UnansweredRecord), { expirationTtl: UNANSWERED_RECORD_TTL })
  return kept.length
}

/**
 * Forgets the claim's unanswered days after an answered check. It reads
 * first, so the usual answered check, with no record, writes nothing.
 * KV is eventually consistent, so a clear racing an unanswered check of the
 * same claim elsewhere can be lost. That is rare, and the next answered
 * check clears the record again.
 */
export async function clearUnansweredDays(kv: KVNamespace, claimKey: string): Promise<void> {
  const key = await recordKey(claimKey)
  try {
    if (await kv.get(key) !== null) await kv.delete(key)
  } catch {
    // A delete may have hit the per-key write limit. Invalidate the old
    // record on a separate key instead of immediately writing it again.
    // A second failed reset needs a distinct marker even on the same day.
    await kv.put(`reset|${key}`, crypto.randomUUID(), { expirationTtl: UNANSWERED_RECORD_TTL })
    console.warn('Recorded a separate unanswered-day reset after the record could not be cleared')
  }
}
