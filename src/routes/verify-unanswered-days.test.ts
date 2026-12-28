// ABOUTME: A claim on a server the person chose fails once its checks go unanswered on 7 different
// ABOUTME: days with no answered check in between (#124); a whole platform's outage never counts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../index'
import type { Bindings } from '../types'
import { hexToNpub } from '../utils/npub'
import { cacheKey } from '../utils/cache'
import { MastodonVerifier } from '../platforms/mastodon'
import { PlatformUnavailableError } from '../platforms/base'

const PUBKEY = 'ab'.repeat(32)
const NPUB = hexToNpub(PUBKEY)
const CLAIM = { platform: 'mastodon', identity: 'social.example/@alice', proof: '109876543210' }
const FAILED_TTL = 15 * 60

const UNANSWERED = "Mastodon server social.example couldn't be checked right now. Try again in a few minutes."
const FAILED = "Mastodon server social.example hasn't answered on 7 different days, so this can't be verified."

// KV that forgets entries when their expirationTtl runs out, by the faked clock,
// so a "couldn't check" remembered for 5 minutes doesn't answer the next day's check.
function createEnv() {
  const store = new Map<string, { value: string; expiresAt: number }>()
  const live = (key: string) => {
    const entry = store.get(key)
    if (entry && entry.expiresAt > Date.now()) return entry.value
    store.delete(key)
    return null
  }
  const kv = {
    get: vi.fn(async (key: string) => live(key)),
    put: vi.fn(async (key: string, value: string, opts?: { expirationTtl?: number }) => {
      store.set(key, { value, expiresAt: Date.now() + (opts?.expirationTtl ?? 1e9) * 1000 })
    }),
    delete: vi.fn(async (key: string) => { store.delete(key) }),
  }
  const rateLimit = { get: vi.fn(async () => null), put: vi.fn(async () => {}) }
  const env = { CACHE_KV: kv, RATE_LIMIT_KV: rateLimit } as unknown as Bindings
  return { env, kv, store }
}

function onDay(day: number, hour = 10) {
  vi.setSystemTime(new Date(Date.UTC(2026, 11, day, hour)))
}

function serverUnreachable() {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed') }))
}

function serverAnswers(status: number) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status })))
}

function serverHasThePost() {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ account: { acct: 'alice' }, content: `<p>${NPUB}</p>` }), { status: 200 })))
}

async function check(env: Bindings, claim: Record<string, string> = CLAIM) {
  const response = await worker.fetch(new Request('https://example.com/verify/single', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...claim, pubkey: PUBKEY }),
  }), env)
  expect(response.status).toBe(200)
  return response.json() as Promise<Record<string, unknown>>
}

async function unansweredOnDays(env: Bindings, days: number[]) {
  const answers = []
  for (const day of days) {
    onDay(day)
    answers.push(await check(env))
  }
  return answers
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('a Mastodon server that stops answering', () => {
  it('stays "couldn\'t check right now" for 6 unanswered days, naming the server', async () => {
    const { env } = createEnv()
    serverUnreachable()
    for (const answer of await unansweredOnDays(env, range(1, 6))) {
      expect(answer).toMatchObject({ verified: false, code: 'temporarily_unavailable', error: UNANSWERED, cached: false })
    }
  })

  it('fails the claim on the 7th different day', async () => {
    const { env, kv } = createEnv()
    serverUnreachable()
    const answers = await unansweredOnDays(env, range(1, 7))
    const seventh = answers[6]
    expect(seventh).toMatchObject({ verified: false, error: FAILED, cached: false })
    expect(seventh.code).toBeUndefined()
    // Remembered as the rejection it is, for as long as any rejection.
    const key = cacheKey('mastodon', CLAIM.identity, CLAIM.proof, PUBKEY)
    const saves = kv.put.mock.calls.filter(([k]) => k === key)
    const saved = saves[saves.length - 1]
    expect(JSON.parse(saved[1] as string)).toMatchObject({ verified: false, error: FAILED, type: 'failed' })
    expect(saved[2]).toEqual({ expirationTtl: FAILED_TTL })
  })

  it('stays failed while the server keeps not answering', async () => {
    const { env } = createEnv()
    serverUnreachable()
    await unansweredOnDays(env, range(1, 7))
    onDay(7, 12)
    expect(await check(env)).toMatchObject({ verified: false, error: FAILED })
    onDay(9)
    expect(await check(env)).toMatchObject({ verified: false, error: FAILED })
  })

  it('counts a server failing on its side the same as one that can\'t be reached', async () => {
    const { env } = createEnv()
    // 522 is Cloudflare's "origin didn't answer", common for self-hosted servers.
    serverAnswers(522)
    const answers = await unansweredOnDays(env, range(1, 7))
    expect(answers[5]).toMatchObject({ code: 'temporarily_unavailable', error: UNANSWERED })
    expect(answers[6]).toMatchObject({ verified: false, error: FAILED })
  })

  it('counts several unanswered checks on one day once', async () => {
    const { env } = createEnv()
    serverUnreachable()
    // Three checks on day 1, hours apart so none is answered from the 5-minute cache.
    for (const hour of [1, 9, 17]) {
      onDay(1, hour)
      expect(await check(env)).toMatchObject({ code: 'temporarily_unavailable' })
    }
    const later = await unansweredOnDays(env, range(2, 6))
    expect(later[later.length - 1]).toMatchObject({ code: 'temporarily_unavailable', error: UNANSWERED })
    onDay(7)
    expect(await check(env)).toMatchObject({ verified: false, error: FAILED })
  })

  it('starts the count again after an answered check', async () => {
    const { env } = createEnv()
    serverUnreachable()
    await unansweredOnDays(env, range(1, 4))
    // The server answers on day 5: the post isn't there, a rejection of its own.
    serverAnswers(404)
    onDay(5)
    expect(await check(env)).toMatchObject({ verified: false, error: 'Mastodon status not found' })
    serverUnreachable()
    const after = await unansweredOnDays(env, range(6, 11))
    expect(after[after.length - 1]).toMatchObject({ code: 'temporarily_unavailable', error: UNANSWERED })
    onDay(12)
    expect(await check(env)).toMatchObject({ verified: false, error: FAILED })
  })

  it('verifies again once the server answers, and counts from scratch after that', async () => {
    const { env } = createEnv()
    serverUnreachable()
    await unansweredOnDays(env, range(1, 7))
    serverHasThePost()
    onDay(8)
    expect(await check(env)).toMatchObject({ verified: true })
    serverUnreachable()
    // The verification is remembered for 24 hours, so the next check is two days on.
    onDay(10)
    expect(await check(env)).toMatchObject({ code: 'temporarily_unavailable', error: UNANSWERED })
  })

  it('stays "couldn\'t check right now" when the record of unanswered days can\'t be read', async () => {
    const { env, kv } = createEnv()
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const get = kv.get.getMockImplementation()!
    kv.get.mockImplementation(async (key: string) => {
      if (key.startsWith('unanswered|')) throw new Error('KV unavailable')
      return get(key)
    })
    serverUnreachable()
    for (const answer of await unansweredOnDays(env, range(1, 8))) {
      expect(answer).toMatchObject({ code: 'temporarily_unavailable', error: UNANSWERED })
    }
    expect(logError).toHaveBeenCalled()
  })

  it.each(['read', 'delete'])('starts over after a failed %s during reset, even after the answer expires', async failure => {
    const { env, kv } = createEnv()
    serverUnreachable()
    await unansweredOnDays(env, range(1, 6))

    const get = kv.get.getMockImplementation()!
    if (failure === 'read') {
      kv.get.mockImplementation(async key => {
        if (key.startsWith('unanswered|')) throw new Error('record read failed')
        return get(key)
      })
    } else {
      kv.delete.mockRejectedValueOnce(new Error('record delete failed'))
    }
    serverHasThePost()
    onDay(7)
    expect(await check(env)).toMatchObject({ verified: true, cached: false })
    kv.get.mockImplementation(get)

    // Wait out the verified answer's 24-hour cache. The old six days
    // must no longer contribute, but a fresh seven days still count.
    serverUnreachable()
    for (const answer of await unansweredOnDays(env, range(9, 14))) {
      expect(answer).toMatchObject({ code: 'temporarily_unavailable', cached: false })
    }
    onDay(15)
    expect(await check(env)).toMatchObject({ verified: false, error: FAILED })
  })

  it('cannot reject from an old streak while the reset marker cannot be read', async () => {
    const { env, kv } = createEnv()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    serverUnreachable()
    await unansweredOnDays(env, range(1, 6))
    const get = kv.get.getMockImplementation()!
    kv.get.mockImplementation(async key => {
      if (key.startsWith('reset|unanswered|')) throw new Error('marker read failed')
      return get(key)
    })
    onDay(7)
    expect(await check(env)).toMatchObject({ code: 'temporarily_unavailable' })
  })

  // The one gap in the reset: with both writes refused, nothing records that
  // the check was answered. This pins what happens next, so a change to it is
  // a decision and not an accident.
  it('counts the old days again if neither reset write was saved, until the next answered check', async () => {
    const { env, kv } = createEnv()
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    serverUnreachable()
    await unansweredOnDays(env, range(1, 6))
    kv.delete.mockRejectedValueOnce(new Error('record delete failed'))
    const put = kv.put.getMockImplementation()!
    kv.put.mockImplementation(async (key, value, opts) => {
      if (key.startsWith('reset|unanswered|')) throw new Error('marker write failed')
      return put(key, value, opts)
    })
    serverHasThePost()
    onDay(7)
    // The person still gets the answer, and the failed reset is logged.
    expect(await check(env)).toMatchObject({ verified: true, cached: false })
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/clearing .*unanswered days/i), expect.any(Error))
    kv.put.mockImplementation(put)

    // Storage works again and the verified answer has expired.
    serverUnreachable()
    onDay(9)
    expect(await check(env)).toMatchObject({ verified: false, error: FAILED, cached: false })

    // The next answered check verifies the claim and clears the count.
    serverHasThePost()
    onDay(9, 11)
    expect(await check(env)).toMatchObject({ verified: true, cached: false })
    serverUnreachable()
    onDay(11)
    expect(await check(env)).toMatchObject({ code: 'temporarily_unavailable', cached: false })
  })

  it('still verifies when the record of unanswered days can\'t be cleared', async () => {
    const { env, kv } = createEnv()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const get = kv.get.getMockImplementation()!
    kv.get.mockImplementation(async (key: string) => {
      if (key.startsWith('unanswered|')) throw new Error('KV unavailable')
      return get(key)
    })
    serverHasThePost()
    onDay(1)
    expect(await check(env)).toMatchObject({ verified: true })
  })
})

describe('an outage of a whole platform', () => {
  it('never counts, however many days it lasts', async () => {
    const { env, store } = createEnv()
    serverUnreachable()
    const claim = { platform: 'github', identity: 'synthetic-user', proof: 'abc123' }
    for (const day of range(1, 8)) {
      onDay(day)
      expect(await check(env, claim)).toMatchObject({ verified: false, code: 'temporarily_unavailable' })
    }
    expect([...store.keys()].filter(key => key.startsWith('unanswered|'))).toEqual([])
  })
})

describe('a Mastodon check that ran out of time', () => {
  // The batch's time budget can be spent by work that isn't the person's
  // server, so a check that ran out of time names no server and never counts.
  it('never counts, however many days it happens', async () => {
    const { env, store } = createEnv()
    vi.spyOn(MastodonVerifier.prototype, 'verify').mockRejectedValue(new PlatformUnavailableError("Mastodon didn't finish within 8 seconds"))
    for (const day of range(1, 8)) {
      onDay(day)
      expect(await check(env)).toMatchObject({ verified: false, code: 'temporarily_unavailable' })
    }
    expect([...store.keys()].filter(key => key.startsWith('unanswered|'))).toEqual([])
  })
})

describe('a Mastodon server whose requests time out', () => {
  // A timeout can come from Divine's side too, for example requests queued
  // behind slower claims in the same batch, so it never counts (#124).
  it('never counts a request that times out, however many days it happens', async () => {
    const { env, store } = createEnv()
    vi.stubGlobal('fetch', vi.fn(async () => { throw new DOMException('The operation timed out.', 'TimeoutError') }))
    for (const day of range(1, 8)) {
      onDay(day)
      expect(await check(env)).toMatchObject({ verified: false, code: 'temporarily_unavailable' })
    }
    expect([...store.keys()].filter(key => key.startsWith('unanswered|'))).toEqual([])
  })

  it('never counts an answer that stops arriving before its time runs out', async () => {
    const { env, store } = createEnv()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"account":'))
        controller.error(new DOMException('The operation timed out.', 'TimeoutError'))
      },
    }), { status: 200 })))
    for (const day of range(1, 8)) {
      onDay(day)
      expect(await check(env)).toMatchObject({ verified: false, code: 'temporarily_unavailable' })
    }
    expect([...store.keys()].filter(key => key.startsWith('unanswered|'))).toEqual([])
  })
})
