// ABOUTME: Tests GET /auth/confirmation-access: an account asks, with a NIP-98 header, whether it has Divine Confirmation.
// ABOUTME: Covers the signer-only answer, refusals before any access lookup, the IP limit first, headers, and logs without pubkeys.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { schnorr } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/curves/utils.js'
import type { Bindings } from '../types'
import type { SignedNostrEvent } from '../utils/nostr-event'
import worker from '../index'
import { confirmationAccessKey } from '../oauth/confirmation-access'

const ORIGIN = 'https://verifier.divine.video'
const ACCESS_URL = `${ORIGIN}/auth/confirmation-access`
const ACCESS_SERVICE = 'https://access.example.test/v1/entitlements'
const CLIENT_IP = '203.0.113.7'

function createMockKV(): KVNamespace {
  const store = new Map<string, string>()
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => { store.set(key, value) },
    delete: async (key: string) => { store.delete(key) },
    list: async () => ({ keys: [], list_complete: true, caches_used: 0 }),
  } as unknown as KVNamespace
}

// Every counter reads as spent, so any rate limit refuses.
function spentKV(): KVNamespace {
  return { ...createMockKV(), get: async () => '9999' } as unknown as KVNamespace
}

function env(extra: Partial<Bindings> = {}): Bindings {
  return {
    CACHE_KV: createMockKV(),
    RATE_LIMIT_KV: createMockKV(),
    CONFIRMATION_ACCESS_URL: ACCESS_SERVICE,
    CONFIRMATION_ACCESS_TOKEN: 'access-token',
    ...extra,
  }
}

const pubkeyOf = (secretKey: Uint8Array) => bytesToHex(schnorr.getPublicKey(secretKey))

// A really signed NIP-98 event (NIP-01 id + BIP-340 signature).
async function signNip98(
  secretKey: Uint8Array,
  over: Partial<{ url: string; method: string; created_at: number; kind: number }> = {},
): Promise<SignedNostrEvent> {
  const pubkey = pubkeyOf(secretKey)
  const created_at = over.created_at ?? Math.floor(Date.now() / 1000)
  const kind = over.kind ?? 27235
  const tags = [['u', over.url ?? ACCESS_URL], ['method', over.method ?? 'GET']]
  const serialized = JSON.stringify([0, pubkey, created_at, kind, tags, ''])
  const id = bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(serialized))))
  const sig = bytesToHex(schnorr.sign(hexToBytes(id), secretKey))
  return { id, pubkey, sig, kind, tags, created_at, content: '' }
}

const nostrHeader = (event: unknown) => 'Nostr ' + btoa(JSON.stringify(event))

function ask(e: Bindings, authorization?: string, url = ACCESS_URL): Promise<Response> {
  const headers: Record<string, string> = { 'cf-connecting-ip': CLIENT_IP }
  if (authorization !== undefined) headers.Authorization = authorization
  return Promise.resolve(worker.fetch(new Request(url, { headers }), e))
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const fetchMock = vi.fn()

beforeEach(() => {
  fetchMock.mockReset()
  fetchMock.mockImplementation(async () => json({ isActive: true }))
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// The middle of a rate-limit minute, for the tests that freeze the clock.
const FROZEN_NOW = 1_800_000_030

describe('GET /auth/confirmation-access', () => {
  it("answers yes for a tester's own valid signature", async () => {
    const key = schnorr.utils.randomSecretKey()
    const e = env({ CONFIRMATION_TESTERS: pubkeyOf(key), CONFIRMATION_ACCESS_URL: undefined, CONFIRMATION_ACCESS_TOKEN: undefined })
    const res = await ask(e, nostrHeader(await signNip98(key)))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ access: 'yes' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers no and yes from the access service for the signer\'s pubkey', async () => {
    for (const [isActive, access] of [[false, 'no'], [true, 'yes']] as const) {
      fetchMock.mockReset()
      fetchMock.mockImplementation(async () => json({ isActive }))
      const key = schnorr.utils.randomSecretKey()
      const res = await ask(env(), nostrHeader(await signNip98(key)))
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ access })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(String(fetchMock.mock.calls[0][0]).endsWith(`/${pubkeyOf(key)}`)).toBe(true)
    }
  })

  it('asks again instead of trusting a remembered no', async () => {
    const key = schnorr.utils.randomSecretKey()
    const e = env()
    await e.CACHE_KV.put(confirmationAccessKey(pubkeyOf(key)), 'no', { expirationTtl: 60 })
    const res = await ask(e, nostrHeader(await signNip98(key)))
    expect(await res.json()).toEqual({ access: 'yes' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('reports signin_requires for a listed signer while the gate is off', async () => {
    const key = schnorr.utils.randomSecretKey()
    const res = await ask(env({ CONFIRMATION_GATE: 'off', CONFIRMATION_REQUIRED: pubkeyOf(key) }), nostrHeader(await signNip98(key)))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ access: 'yes', signin_requires: 'confirmation' })
  })

  it('leaves signin_requires out entirely for an unlisted signer while the gate is off', async () => {
    const listed = pubkeyOf(schnorr.utils.randomSecretKey())
    const key = schnorr.utils.randomSecretKey()
    const res = await ask(env({ CONFIRMATION_GATE: 'off', CONFIRMATION_REQUIRED: listed }), nostrHeader(await signNip98(key)))
    const body = await res.json()
    expect(body).toEqual({ access: 'yes' })
    expect(body).not.toHaveProperty('signin_requires')
  })

  it('leaves signin_requires out for an unlisted signer in shadow mode, and reports it for a listed one', async () => {
    const listed = schnorr.utils.randomSecretKey()
    const unlisted = schnorr.utils.randomSecretKey()
    const e = env({ CONFIRMATION_GATE: 'shadow', CONFIRMATION_REQUIRED: pubkeyOf(listed) })
    const unlistedBody = await (await ask(e, nostrHeader(await signNip98(unlisted)))).json()
    expect(unlistedBody).toEqual({ access: 'yes' })
    expect(unlistedBody).not.toHaveProperty('signin_requires')
    expect(await (await ask(e, nostrHeader(await signNip98(listed)))).json()).toEqual({ access: 'yes', signin_requires: 'confirmation' })
  })

  it('reports signin_requires for any signer while the gate is on, whatever the access answer', async () => {
    fetchMock.mockImplementation(async () => json({ isActive: false }))
    const key = schnorr.utils.randomSecretKey()
    const res = await ask(env({ CONFIRMATION_GATE: 'on' }), nostrHeader(await signNip98(key)))
    expect(await res.json()).toEqual({ access: 'no', signin_requires: 'confirmation' })
  })

  it('answers about the signer only, whatever the query names', async () => {
    const tester = pubkeyOf(schnorr.utils.randomSecretKey())
    const key = schnorr.utils.randomSecretKey()
    fetchMock.mockImplementation(async () => json({ isActive: false }))
    const url = `${ACCESS_URL}?pubkey=${tester}`
    const res = await ask(env({ CONFIRMATION_TESTERS: tester }), nostrHeader(await signNip98(key, { url })), url)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ access: 'no' })
    expect(String(fetchMock.mock.calls[0][0]).endsWith(`/${pubkeyOf(key)}`)).toBe(true)
  })

  it('answers unavailable when the access service is down', async () => {
    for (const down of [async () => { throw new TypeError('network down') }, async () => new Response('', { status: 503 })]) {
      fetchMock.mockReset()
      fetchMock.mockImplementation(down)
      const res = await ask(env(), nostrHeader(await signNip98(schnorr.utils.randomSecretKey())))
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ access: 'unavailable' })
    }
  })

  it('answers unavailable when the access service is not configured, for a non-tester', async () => {
    const e = env({ CONFIRMATION_ACCESS_URL: undefined, CONFIRMATION_ACCESS_TOKEN: undefined })
    const res = await ask(e, nostrHeader(await signNip98(schnorr.utils.randomSecretKey())))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ access: 'unavailable' })
  })

  it('refuses a signature for another URL, another method or a stale time with 401, without asking the access service', async () => {
    // Frozen, so a second rolling over between signing and checking cannot
    // bring "61 seconds ahead" inside the 60 second window.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(FROZEN_NOW * 1000)
    const key = schnorr.utils.randomSecretKey()
    const now = FROZEN_NOW
    const cases: [string, Partial<{ url: string; method: string; created_at: number }>, RegExp][] = [
      ['another URL', { url: `${ORIGIN}/auth/oauth/revoke` }, /URL does not match/],
      ['another host', { url: 'https://elsewhere.example/auth/confirmation-access' }, /URL does not match/],
      ['another method', { method: 'POST' }, /method does not match/],
      ['too old', { created_at: now - 61 }, /too old/],
      ['too far ahead', { created_at: now + 61 }, /too old/],
    ]
    for (const [name, over, message] of cases) {
      // Not a tester: any access lookup would reach the access service.
      const res = await ask(env(), nostrHeader(await signNip98(key, over)))
      expect(res.status, name).toBe(401)
      const body = await res.json() as Record<string, unknown>
      expect(body.error, name).toMatch(message)
      expect(body, name).not.toHaveProperty('access')
      expect(body, name).not.toHaveProperty('code')
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses a missing or malformed Authorization header with 400', async () => {
    const key = schnorr.utils.randomSecretKey()
    const headers: [string, string | undefined][] = [
      ['missing', undefined],
      ['another scheme', 'Bearer abc'],
      ['no token', 'Nostr'],
      ['not base64', 'Nostr !!!'],
      ['not JSON', 'Nostr ' + btoa('not json')],
      ['not an object', nostrHeader('event')],
      ['no signature', nostrHeader({ kind: 27235 })],
      ['wrong kind', nostrHeader(await signNip98(key, { kind: 1 }))],
    ]
    for (const [name, header] of headers) {
      const res = await ask(env(), header)
      expect(res.status, name).toBe(400)
      const body = await res.json() as Record<string, unknown>
      expect(typeof body.error, name).toBe('string')
      expect(body, name).not.toHaveProperty('access')
      expect(body, name).not.toHaveProperty('code')
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses a tampered event (pubkey swapped after signing) with 401', async () => {
    const victim = pubkeyOf(schnorr.utils.randomSecretKey())
    const attacker = schnorr.utils.randomSecretKey()
    // Not a tester: any access lookup would reach the access service.
    const e = env()
    const signed = await signNip98(attacker)

    // The id no longer matches the contents.
    const swapped = { ...signed, pubkey: victim }
    // The id recomputed for the victim, but the signature is the attacker's.
    const serialized = JSON.stringify([0, victim, signed.created_at, 27235, signed.tags, ''])
    const victimId = bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(serialized))))
    const resigned = { ...signed, pubkey: victim, id: victimId, sig: bytesToHex(schnorr.sign(hexToBytes(victimId), attacker)) }

    for (const [name, event] of [['id mismatch', swapped], ['bad signature', resigned]] as const) {
      const res = await ask(e, nostrHeader(event))
      expect(res.status, name).toBe(401)
      expect(await res.json(), name).not.toHaveProperty('access')
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses every method but GET with 405, even with a valid GET-signed event, without asking the access service', async () => {
    const key = schnorr.utils.randomSecretKey()
    for (const method of ['HEAD', 'POST', 'PUT', 'DELETE', 'PATCH']) {
      const res = await worker.fetch(new Request(ACCESS_URL, {
        method,
        headers: { 'cf-connecting-ip': CLIENT_IP, Authorization: nostrHeader(await signNip98(key)) },
      }), env())
      expect(res.status, method).toBe(405)
      expect(res.headers.get('Allow'), method).toBe('GET')
      expect(res.headers.get('Cache-Control'), method).toBe('no-store')
      expect(res.headers.get('Vary') ?? '', method).toMatch(/(^|,\s*)Authorization(\s*,|$)/i)
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('still answers a CORS preflight, as every route does', async () => {
    const res = await worker.fetch(new Request(ACCESS_URL, {
      method: 'OPTIONS',
      headers: { Origin: 'https://divine.video', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' },
    }), env())
    expect(res.status).toBe(204)
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses with 503, not the app-wide 500, when the IP limit cannot be read', async () => {
    const key = schnorr.utils.randomSecretKey()
    const lines: string[] = []
    const capture = (...args: unknown[]) => { lines.push(args.map(a => String(a)).join(' ')) }
    vi.spyOn(console, 'info').mockImplementation(capture)
    vi.spyOn(console, 'error').mockImplementation(capture)
    // A storage error's message can carry the key it failed on, and the key holds the IP.
    const kv = {
      ...createMockKV(),
      get: async () => { throw new Error(`KV GET failed: rl:access:${CLIENT_IP}:1`) },
    } as unknown as KVNamespace
    const res = await ask(env({ RATE_LIMIT_KV: kv, CONFIRMATION_TESTERS: pubkeyOf(key) }), nostrHeader(await signNip98(key)))
    expect(res.status).toBe(503)
    const body = await res.json() as Record<string, unknown>
    expect(typeof body.error).toBe('string')
    expect(body).not.toHaveProperty('access')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(lines.filter(line => line.startsWith('Confirmation access: '))).toEqual(['Confirmation access: refused, 503'])
    for (const line of lines) expect(line).not.toContain(CLIENT_IP)
  })

  it('still answers when saving the IP limit fails, without logging the address', async () => {
    const key = schnorr.utils.randomSecretKey()
    const lines: string[] = []
    const capture = (...args: unknown[]) => { lines.push(args.map(a => String(a)).join(' ')) }
    vi.spyOn(console, 'info').mockImplementation(capture)
    vi.spyOn(console, 'error').mockImplementation(capture)
    const kv = {
      ...createMockKV(),
      put: async () => { throw new Error(`KV PUT failed: 429 Too Many Requests rl:access:${CLIENT_IP}:1`) },
    } as unknown as KVNamespace
    const res = await ask(env({ RATE_LIMIT_KV: kv, CONFIRMATION_TESTERS: pubkeyOf(key) }), nostrHeader(await signNip98(key)))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ access: 'yes' })
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    for (const line of lines) expect(line).not.toContain(CLIENT_IP)
  })

  it('answers 429 when the IP limit is hit, before verifying', async () => {
    const key = schnorr.utils.randomSecretKey()
    const e = env({ RATE_LIMIT_KV: spentKV() })
    // A valid signature: no access lookup is made.
    const valid = await ask(e, nostrHeader(await signNip98(key)))
    expect(valid.status).toBe(429)
    expect(await valid.json()).not.toHaveProperty('access')
    // A header verification would refuse with 400 still gets 429: the limit comes first.
    const malformed = await ask(e, 'Nostr !!!')
    expect(malformed.status).toBe(429)
    const missing = await ask(e)
    expect(missing.status).toBe(429)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('counts each request against the IP limit', async () => {
    // Frozen, so a minute rolling over mid-test cannot start a fresh counter.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(FROZEN_NOW * 1000)
    const kv = createMockKV()
    const key = schnorr.utils.randomSecretKey()
    const e = env({ RATE_LIMIT_KV: kv, CONFIRMATION_TESTERS: pubkeyOf(key) })
    const header = nostrHeader(await signNip98(key))
    for (let i = 0; i < 60; i++) expect((await ask(e, header)).status).toBe(200)
    expect((await ask(e, header)).status).toBe(429)
  })

  // Sign-in start counts per IP too; with an empty body it answers 400 once past the
  // limit. Sharing its counter would let a background lookup and a sign-in tap write
  // the same storage key in one second, which can fail the sign-in (#195), and
  // spending one budget would refuse the other.
  function postStart(e: Bindings): Promise<Response> {
    return Promise.resolve(worker.fetch(new Request(`${ORIGIN}/auth/bluesky/start`, {
      method: 'POST',
      headers: { 'cf-connecting-ip': CLIENT_IP, 'Content-Type': 'application/json' },
      body: '{}',
    }), e))
  }

  it('never writes a counter that sign-in start reads', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(FROZEN_NOW * 1000)
    const base = createMockKV()
    const read: string[] = []
    const written: string[] = []
    const kv = {
      ...base,
      get: async (k: string) => { read.push(k); return base.get(k) },
      put: async (k: string, v: string) => { written.push(k); return base.put(k, v) },
    } as unknown as KVNamespace
    const key = schnorr.utils.randomSecretKey()
    const e = env({ RATE_LIMIT_KV: kv, CONFIRMATION_TESTERS: pubkeyOf(key) })

    expect((await ask(e, nostrHeader(await signNip98(key)))).status).toBe(200)
    const lookupWrites = [...written]
    read.length = 0
    await postStart(e)

    expect(lookupWrites).not.toHaveLength(0)
    expect(read).not.toHaveLength(0)
    expect(lookupWrites.filter(k => read.includes(k))).toEqual([])
  })

  it('keeps its own budget: a spent lookup limit leaves sign-in start alone, and the reverse', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(FROZEN_NOW * 1000)
    const key = schnorr.utils.randomSecretKey()
    const header = nostrHeader(await signNip98(key))

    const lookupsFirst = env({ RATE_LIMIT_KV: createMockKV(), CONFIRMATION_TESTERS: pubkeyOf(key) })
    for (let i = 0; i < 60; i++) expect((await ask(lookupsFirst, header)).status).toBe(200)
    expect((await ask(lookupsFirst, header)).status).toBe(429)
    expect((await postStart(lookupsFirst)).status).toBe(400)

    const startsFirst = env({ RATE_LIMIT_KV: createMockKV(), CONFIRMATION_TESTERS: pubkeyOf(key) })
    for (let i = 0; i < 60; i++) expect((await postStart(startsFirst)).status).toBe(400)
    expect((await postStart(startsFirst)).status).toBe(429)
    expect((await ask(startsFirst, header)).status).toBe(200)
  })

  it('sets Cache-Control: no-store and Vary: Authorization', async () => {
    const key = schnorr.utils.randomSecretKey()
    const answers: [string, () => Promise<Response>][] = [
      ['200', async () => ask(env(), nostrHeader(await signNip98(key)))],
      ['400', async () => ask(env())],
      ['401', async () => ask(env(), nostrHeader(await signNip98(key, { method: 'POST' })))],
      ['429', async () => ask(env({ RATE_LIMIT_KV: spentKV() }), nostrHeader(await signNip98(key)))],
    ]
    for (const [status, answer] of answers) {
      const res = await answer()
      expect(String(res.status), status).toBe(status)
      expect(res.headers.get('Cache-Control'), status).toBe('no-store')
      expect(res.headers.get('Vary') ?? '', status).toMatch(/(^|,\s*)Authorization(\s*,|$)/i)
    }
  })

  it('logs the outcome without the pubkey', async () => {
    const tester = schnorr.utils.randomSecretKey()
    const member = schnorr.utils.randomSecretKey()
    const lines: string[] = []
    const capture = (...args: unknown[]) => { lines.push(args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')) }
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, level).mockImplementation(capture)
    }

    const testerHeader = nostrHeader(await signNip98(tester))
    await ask(env({ CONFIRMATION_TESTERS: pubkeyOf(tester) }), testerHeader)
    fetchMock.mockImplementation(async () => json({ isActive: false }))
    await ask(env(), nostrHeader(await signNip98(member)))
    fetchMock.mockImplementation(async () => new Response('', { status: 503 }))
    await ask(env(), nostrHeader(await signNip98(member)))
    await ask(env(), nostrHeader(await signNip98(member, { method: 'POST' })))
    await ask(env({ RATE_LIMIT_KV: spentKV() }), testerHeader)

    const outcomes = lines.filter(line => line.startsWith('Confirmation access: '))
    expect(outcomes.map(line => line.split(/[ ,]/)[2])).toEqual(['yes', 'no', 'unavailable', 'refused', 'refused'])
    for (const line of lines) {
      expect(line).not.toMatch(/[0-9a-f]{64}/i)
      expect(line).not.toContain(CLIENT_IP)
      expect(line).not.toContain(testerHeader.slice(6, 40))
    }
  })
})
