// ABOUTME: The per-claim record of the days a person's own server didn't answer a check (#124):
// ABOUTME: distinct UTC days, kept 30 days after the last one, cleared by an answered check.
import { describe, expect, it, vi } from 'vitest'
import { clearUnansweredDays, unansweredDay } from './unanswered-days'

const CLAIM_KEY = `v|mastodon|example.com/@alice|1|${'ab'.repeat(32)}`
// sha256 of CLAIM_KEY, worked out outside this code.
const RECORD_KEY = 'unanswered|8f544bdf93cb0cb1752fddf59bdd04dfdcd023fc3717ec07bbe84fe8a9b22071'

const at = (iso: string) => Date.parse(iso) / 1000

function memoryKv() {
  const store = new Map<string, string>()
  const kv = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string, _opts?: { expirationTtl?: number }) => { store.set(key, value) }),
    delete: vi.fn(async (key: string) => { store.delete(key) }),
  }
  return { kv, store, binding: kv as unknown as KVNamespace }
}

describe('unansweredDay', () => {
  it('starts a record for the claim, kept for 30 days', async () => {
    const { kv, store, binding } = memoryKv()
    expect(await unansweredDay(binding, CLAIM_KEY, at('2026-12-17T10:00:00Z'))).toBe(1)
    expect(JSON.parse(store.get(RECORD_KEY)!)).toEqual({ days: ['2026-12-17'] })
    expect(kv.put).toHaveBeenCalledWith(RECORD_KEY, expect.any(String), { expirationTtl: 30 * 24 * 60 * 60 })
  })

  it('counts several unanswered checks on one UTC day once', async () => {
    const { binding } = memoryKv()
    await unansweredDay(binding, CLAIM_KEY, at('2026-12-17T00:00:00Z'))
    expect(await unansweredDay(binding, CLAIM_KEY, at('2026-12-17T12:00:00Z'))).toBe(1)
    expect(await unansweredDay(binding, CLAIM_KEY, at('2026-12-17T23:59:59Z'))).toBe(1)
  })

  // A day already in the record changes nothing, so it isn't saved again.
  it('does not write again for a second unanswered check on the same day', async () => {
    const { kv, binding } = memoryKv()
    await unansweredDay(binding, CLAIM_KEY, at('2026-12-17T01:00:00Z'))
    await unansweredDay(binding, CLAIM_KEY, at('2026-12-17T20:00:00Z'))
    expect(kv.put).toHaveBeenCalledTimes(1)
  })

  it('counts the next UTC day as another day, however close in time', async () => {
    const { binding } = memoryKv()
    await unansweredDay(binding, CLAIM_KEY, at('2026-12-17T23:59:59Z'))
    expect(await unansweredDay(binding, CLAIM_KEY, at('2026-12-18T00:00:00Z'))).toBe(2)
  })

  it('counts days, not elapsed time, across a gap', async () => {
    const { binding } = memoryKv()
    await unansweredDay(binding, CLAIM_KEY, at('2026-12-01T10:00:00Z'))
    expect(await unansweredDay(binding, CLAIM_KEY, at('2026-12-20T10:00:00Z'))).toBe(2)
  })

  it('keeps only the last 7 days', async () => {
    const { store, binding } = memoryKv()
    for (let day = 1; day <= 9; day++) {
      await unansweredDay(binding, CLAIM_KEY, at(`2026-12-0${day}T10:00:00Z`))
    }
    expect(JSON.parse(store.get(RECORD_KEY)!)).toEqual({
      days: ['2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09'],
    })
  })

  it('starts over from a record it cannot read', async () => {
    const { store, binding } = memoryKv()
    store.set(RECORD_KEY, 'not json')
    expect(await unansweredDay(binding, CLAIM_KEY, at('2026-12-17T10:00:00Z'))).toBe(1)
    store.set(RECORD_KEY, JSON.stringify({ days: 'nope' }))
    expect(await unansweredDay(binding, CLAIM_KEY, at('2026-12-17T10:00:00Z'))).toBe(1)
  })

  it('drops entries that are not dates, so a corrupt record can\'t add days', async () => {
    const { store, binding } = memoryKv()
    store.set(RECORD_KEY, JSON.stringify({ days: ['a', 'b', 'c', 'd', 'e', 'f', '2026-12-1', '2026-12-16'] }))
    expect(await unansweredDay(binding, CLAIM_KEY, at('2026-12-17T10:00:00Z'))).toBe(2)
    expect(JSON.parse(store.get(RECORD_KEY)!)).toEqual({ days: ['2026-12-16', '2026-12-17'] })
  })
})

describe('clearUnansweredDays', () => {
  it('deletes the record, so the count starts over', async () => {
    const { kv, binding } = memoryKv()
    await unansweredDay(binding, CLAIM_KEY, at('2026-12-16T10:00:00Z'))
    await clearUnansweredDays(binding, CLAIM_KEY)
    expect(kv.delete).toHaveBeenCalledWith(RECORD_KEY)
    expect(await unansweredDay(binding, CLAIM_KEY, at('2026-12-17T10:00:00Z'))).toBe(1)
  })

  it('uses a separate reset key and lets a new streak survive marker expiry', async () => {
    const { kv, store, binding } = memoryKv()
    const marker = `reset|${RECORD_KEY}`
    await unansweredDay(binding, CLAIM_KEY, at('2026-12-01T10:00:00Z'))
    kv.delete.mockRejectedValueOnce(new Error('write throttled'))
    await clearUnansweredDays(binding, CLAIM_KEY)
    expect(kv.put).toHaveBeenLastCalledWith(marker, expect.any(String), { expirationTtl: 30 * 24 * 60 * 60 })
    expect(await unansweredDay(binding, CLAIM_KEY, at('2026-12-02T10:00:00Z'))).toBe(1)
    expect(await unansweredDay(binding, CLAIM_KEY, at('2026-12-03T10:00:00Z'))).toBe(2)
    store.delete(marker)
    expect(await unansweredDay(binding, CLAIM_KEY, at('2027-01-01T10:00:00Z'))).toBe(3)
  })

  it('invalidates a second stale streak even when both resets occur on the same day', async () => {
    const { kv, binding } = memoryKv()
    kv.delete.mockRejectedValue(new Error('write throttled'))
    await unansweredDay(binding, CLAIM_KEY, at('2026-12-01T10:00:00Z'))
    await clearUnansweredDays(binding, CLAIM_KEY)
    await unansweredDay(binding, CLAIM_KEY, at('2026-12-01T11:00:00Z'))
    await clearUnansweredDays(binding, CLAIM_KEY)
    expect(await unansweredDay(binding, CLAIM_KEY, at('2026-12-02T10:00:00Z'))).toBe(1)
  })

  // Most answered checks have no record, so they cost a read, not a write.
  it('writes nothing when there is no record', async () => {
    const { kv, binding } = memoryKv()
    await clearUnansweredDays(binding, CLAIM_KEY)
    expect(kv.delete).not.toHaveBeenCalled()
    expect(kv.put).not.toHaveBeenCalled()
  })
})
