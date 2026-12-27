// ABOUTME: Tests the public `confirmed` field on /verify answers: true only when the claim verified
// ABOUTME: and the owner holds Divine Confirmation, false when verified without Confirmation, and
// ABOUTME: omitted when unverified or when the access service is unconfigured or unavailable.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import worker from '../index'
import type { Bindings } from '../types'
import { oauthVerificationKey } from '../oauth/state'
import { confirmationAccessKey } from '../oauth/confirmation-access'
import { cacheKey } from '../utils/cache'
import { storageForm } from './verify'
import { hexToNpub } from '../utils/npub'
import { schnorr } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/curves/utils.js'

const PUBKEY = 'ab'.repeat(32)
const OTHER_PUBKEY = `${PUBKEY.slice(0, 32)}cd${PUBKEY.slice(34)}`
const ACCESS_URL = 'https://access.example.test/v1/confirmation-access'

type Answer = {
  platform: string
  identity: string
  verified: boolean
  confirmed?: boolean
  error?: string
  code?: string
  method?: string
  cached?: boolean
}

function makeEnv(vars: Partial<Bindings> = {}) {
  const store = new Map<string, string>()
  const kv = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => { store.set(key, value) }),
    delete: vi.fn(async (key: string) => { store.delete(key) }),
    list: vi.fn(async () => ({ keys: [], list_complete: true, caches_used: 0 })),
  }
  const env = {
    CACHE_KV: kv as unknown as KVNamespace,
    RATE_LIMIT_KV: kv as unknown as KVNamespace,
    SIGNIN_CONFIRMATION: 'required',
    CONFIRMATION_ACCESS_URL: ACCESS_URL,
    CONFIRMATION_ACCESS_TOKEN: 'secret-token',
    ...vars,
  } as Bindings
  return { env, store, kv }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn(async () => new Response('', { status: 404 }))
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

type AccessAnswer = 'yes' | 'no' | 'down'

function stubAccess(answer: AccessAnswer | Record<string, AccessAnswer>) {
  const answers = new Map(Object.entries(typeof answer === 'string' ? { [PUBKEY]: answer } : answer))
  fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith(`${ACCESS_URL}/`)) {
      const said = answers.get(url.slice(ACCESS_URL.length + 1))
      if (said === 'down') return new Response('', { status: 500 })
      if (said === 'yes' || said === 'no') return json({ isActive: said === 'yes' })
    }
    return new Response('', { status: 404 })
  })
}

const accessUrls = () => fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith(ACCESS_URL))

function seedVerifiedProof(store: Map<string, string>, platform: 'github' | 'twitter', identity: string, proof: string, pubkey = PUBKEY) {
  const form = storageForm({ platform, identity, proof, pubkey })!
  store.set(cacheKey(platform, form.identity, form.proof, form.pubkey), JSON.stringify({
    verified: true,
    method: 'proof_post',
    checked_at: 1_700_000_000,
    type: 'verified',
  }))
}

function seedSignIn(store: Map<string, string>, platform: 'twitter', identity: string, { pubkey = PUBKEY, marked = false } = {}) {
  store.set(oauthVerificationKey(platform, identity, pubkey), JSON.stringify({
    platform,
    identity,
    pubkey,
    verified: true,
    method: 'oauth',
    checked_at: Math.floor(Date.now() / 1000),
    confirmed: true,
    ...(marked ? { access_required: true } : {}),
  }))
}

async function single(env: Bindings, platform: string, identity: string, proof: string, pubkey = PUBKEY): Promise<Answer> {
  const res = await worker.fetch(new Request('https://verifier.divine.video/verify/single', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform, identity, proof, pubkey }),
  }), env)
  return await res.json() as Answer
}

async function apiVerify(env: Bindings, platform: string, identity: string, proof: string, pubkey = PUBKEY): Promise<Answer> {
  const res = await worker.fetch(new Request('https://verifier.divine.video/api/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform, identity, proof, pubkey }),
  }), env)
  return await res.json() as Answer
}

async function batch(env: Bindings, claims: Array<{ platform: string; identity: string; proof: string; pubkey: string }>): Promise<Answer[]> {
  const res = await worker.fetch(new Request('https://verifier.divine.video/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ claims }),
  }), env)
  return (await res.json() as { results: Answer[] }).results
}

async function link(env: Bindings, platform: string, identity: string, proof: string, pubkey = PUBKEY): Promise<Answer> {
  const res = await worker.fetch(
    new Request(`https://verifier.divine.video/verify/${platform}/${identity}/${proof}?pubkey=${pubkey}&format=json`),
    env,
  )
  return await res.json() as Answer
}

const ROUTES = [
  ['POST /verify/single', single],
  ['POST /api/verify', apiVerify],
  ['POST /verify', async (env: Bindings, platform: string, identity: string, proof: string, pubkey = PUBKEY) => (await batch(env, [{ platform, identity, proof, pubkey }]))[0]],
  ['GET /verify/:platform/*', link],
] as const

describe.each(ROUTES)('%s — confirmed field', (_name, check) => {
  it('returns confirmed: true for a verified proof post when access is yes (even with gate off)', async () => {
    const { env, store } = makeEnv({ CONFIRMATION_GATE: 'off' })
    seedVerifiedProof(store, 'github', 'octocat', 'abc123')
    stubAccess('yes')

    const answer = await check(env, 'github', 'octocat', 'abc123')
    expect(answer).toMatchObject({ verified: true, confirmed: true })
  })

  it('returns confirmed: false for a verified proof post when access is no (plain linked account)', async () => {
    const { env, store } = makeEnv({ CONFIRMATION_GATE: 'off' })
    seedVerifiedProof(store, 'github', 'octocat', 'abc123')
    stubAccess('no')

    const answer = await check(env, 'github', 'octocat', 'abc123')
    expect(answer).toMatchObject({ verified: true, confirmed: false })
  })

  it('omits confirmed for a verified claim when the access service is unavailable, keeping verified: true', async () => {
    const { env, store } = makeEnv({ CONFIRMATION_GATE: 'off' })
    seedVerifiedProof(store, 'github', 'octocat', 'abc123')
    stubAccess('down')

    const answer = await check(env, 'github', 'octocat', 'abc123')
    expect(answer.verified).toBe(true)
    expect('confirmed' in answer).toBe(false)
  })

  it('omits confirmed and makes no access fetch or warning when the access service is unconfigured or blank', async () => {
    for (const vars of [
      { CONFIRMATION_ACCESS_URL: undefined, CONFIRMATION_ACCESS_TOKEN: undefined },
      { CONFIRMATION_ACCESS_URL: '  ', CONFIRMATION_ACCESS_TOKEN: '\n' },
    ]) {
      const { env, store } = makeEnv(vars)
      seedVerifiedProof(store, 'github', 'octocat', 'abc123')
      fetchMock.mockClear()
      vi.mocked(console.warn).mockClear()

      const answer = await check(env, 'github', 'octocat', 'abc123')
      expect(answer.verified).toBe(true)
      expect('confirmed' in answer).toBe(false)
      expect(fetchMock).not.toHaveBeenCalled()
      expect(console.warn).not.toHaveBeenCalled()
    }
  })

  it('returns confirmed: true for a verified CONFIRMATION_TESTERS account with no access fetch', async () => {
    const { env, store } = makeEnv({
      CONFIRMATION_ACCESS_URL: undefined,
      CONFIRMATION_ACCESS_TOKEN: undefined,
      CONFIRMATION_TESTERS: PUBKEY,
    })
    seedVerifiedProof(store, 'github', 'octocat', 'abc123')

    const answer = await check(env, 'github', 'octocat', 'abc123')
    expect(answer).toMatchObject({ verified: true, confirmed: true })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('omits confirmed and makes no access fetch when a claim does not verify', async () => {
    const { env } = makeEnv()
    stubAccess('yes')

    const answer = await check(env, 'github', 'octocat', 'missing-proof')
    expect(answer.verified).toBe(false)
    expect('confirmed' in answer).toBe(false)
    expect(accessUrls()).toEqual([])
  })
})

describe('confirmed — pre-gate links, caching, and batching', () => {
  it('keeps an existing pre-gate sign-in link verified while marking confirmed: false when unpaid', async () => {
    const { env, store } = makeEnv({ CONFIRMATION_GATE: 'on' })
    seedSignIn(store, 'twitter', 'jack', { marked: false })
    stubAccess('no')

    const answer = await single(env, 'twitter', 'jack', 'oauth')
    expect(answer).toMatchObject({ verified: true, method: 'oauth', confirmed: false })
  })

  it('marks an existing pre-gate sign-in link confirmed: true once the owner has Confirmation', async () => {
    const { env, store } = makeEnv({ CONFIRMATION_GATE: 'on' })
    seedSignIn(store, 'twitter', 'jack', { marked: false })
    stubAccess('yes')

    const answer = await single(env, 'twitter', 'jack', 'oauth')
    expect(answer).toMatchObject({ verified: true, method: 'oauth', confirmed: true })
  })

  it('never caches confirmed inside the 24-hour verification result cache', async () => {
    const { env, store } = makeEnv()
    seedVerifiedProof(store, 'github', 'octocat', 'abc123')
    stubAccess('yes')

    const first = await single(env, 'github', 'octocat', 'abc123')
    expect(first).toMatchObject({ verified: true, confirmed: true })

    // Clear only the Confirmation access cache (simulating expiry/lapse) while keeping the 24h proof cache intact.
    store.delete(confirmationAccessKey(PUBKEY))
    stubAccess('no')

    const second = await single(env, 'github', 'octocat', 'abc123')
    expect(second).toMatchObject({ verified: true, cached: true, confirmed: false })
    const cachedRaw = store.get(cacheKey('github', 'octocat', 'abc123', PUBKEY))
    expect(cachedRaw).not.toContain('confirmed')
  })

  it('deduplicates Confirmation access per normalized pubkey across verified claims in a batch', async () => {
    const { env, store, kv } = makeEnv()
    seedVerifiedProof(store, 'github', 'octocat', 'abc123', PUBKEY)
    seedSignIn(store, 'twitter', 'jack', { pubkey: PUBKEY, marked: false })
    seedVerifiedProof(store, 'github', 'other', 'def456', OTHER_PUBKEY)
    stubAccess({ [PUBKEY]: 'yes', [OTHER_PUBKEY]: 'no' })

    const results = await batch(env, [
      { platform: 'github', identity: 'octocat', proof: 'abc123', pubkey: PUBKEY.toUpperCase() },
      { platform: 'twitter', identity: 'jack', proof: 'oauth', pubkey: PUBKEY },
      { platform: 'github', identity: 'other', proof: 'def456', pubkey: OTHER_PUBKEY },
      // Unverified claim for a third pubkey must not trigger an access check.
      { platform: 'twitter', identity: 'lapsed', proof: 'oauth', pubkey: 'ef'.repeat(32) },
    ])

    expect(results[0]).toMatchObject({ verified: true, confirmed: true })
    expect(results[1]).toMatchObject({ verified: true, confirmed: true })
    expect(results[2]).toMatchObject({ verified: true, confirmed: false })
    expect(results[3].verified).toBe(false)
    expect('confirmed' in results[3]).toBe(false)
    expect(accessUrls().sort()).toEqual([`${ACCESS_URL}/${PUBKEY}`, `${ACCESS_URL}/${OTHER_PUBKEY}`])
    expect(kv.put.mock.calls.filter(([key]) => key === confirmationAccessKey(PUBKEY))).toHaveLength(1)
  })

  it('leaves GET /verified/<pubkey> in its legacy shape without fetching Confirmation access', async () => {
    const secret = hexToBytes('22'.repeat(32))
    const pubkey = bytesToHex(schnorr.getPublicKey(secret))
    const { env, store } = makeEnv({ CONFIRMATION_GATE: 'off' })
    seedVerifiedProof(store, 'github', 'octocat', 'abc123', pubkey)

    const createdAt = 1_700_000_000
    const tags = [['i', 'github:octocat', 'abc123']]
    const id = bytesToHex(new Uint8Array(await crypto.subtle.digest(
      'SHA-256', new TextEncoder().encode(JSON.stringify([0, pubkey, createdAt, 10011, tags, ''])),
    )))
    const sig = bytesToHex(schnorr.sign(hexToBytes(id), secret))
    const listEvent = { id, pubkey, created_at: createdAt, kind: 10011, tags, content: '', sig }

    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : null
      const url = req ? req.url : String(input)
      const upgrade = new Headers(init?.headers ?? req?.headers).get('Upgrade')
      if (upgrade?.toLowerCase() === 'websocket') {
        const socket = new EventTarget() as EventTarget & { accept(): void; send(msg: string): void; close(): void }
        socket.accept = () => {}
        socket.close = () => {}
        socket.send = (msg: string) => {
          const parsed = JSON.parse(msg)
          if (parsed[0] === 'REQ') {
            queueMicrotask(() => {
              if (url === 'https://relay.divine.video') {
                socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(['EVENT', parsed[1], listEvent]) }))
              }
              socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(['EOSE', parsed[1]]) }))
            })
          }
        }
        return { status: 101, webSocket: socket } as unknown as Response
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const res = await worker.fetch(new Request(`https://verifier.divine.video/verified/${pubkey}`), env)
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['pubkey', 'unchecked', 'verifications'])
    expect(accessUrls()).toEqual([])
  })

  it('leaves GET /verified?platform=&identity= in its legacy shape without fetching Confirmation access', async () => {
    const secret = hexToBytes('33'.repeat(32))
    const pubkey = bytesToHex(schnorr.getPublicKey(secret))
    const { env, store } = makeEnv({ CONFIRMATION_GATE: 'off' })
    seedSignIn(store, 'twitter', 'jack', { pubkey, marked: false })
    store.set(oauthVerificationKey('twitter', 'jack', pubkey), JSON.stringify({
      platform: 'twitter', identity: 'jack', pubkey, verified: true, method: 'oauth',
      checked_at: Math.floor(Date.now() / 1000), confirmed: true,
    }))
    ;(env.CACHE_KV.list as ReturnType<typeof vi.fn>).mockImplementation(async ({ prefix = '' }: { prefix?: string } = {}) => ({
      keys: [...store.keys()].filter(key => key.startsWith(prefix)).sort().map(name => ({ name })),
      list_complete: true,
      caches_used: 0,
    }))

    const createdAt = 1_700_000_000
    const tags = [['i', 'twitter:jack', 'oauth']]
    const id = bytesToHex(new Uint8Array(await crypto.subtle.digest(
      'SHA-256', new TextEncoder().encode(JSON.stringify([0, pubkey, createdAt, 10011, tags, ''])),
    )))
    const sig = bytesToHex(schnorr.sign(hexToBytes(id), secret))
    const listEvent = { id, pubkey, created_at: createdAt, kind: 10011, tags, content: '', sig }

    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : null
      const url = req ? req.url : String(input)
      const upgrade = new Headers(init?.headers ?? req?.headers).get('Upgrade')
      if (upgrade?.toLowerCase() === 'websocket') {
        const socket = new EventTarget() as EventTarget & { accept(): void; send(msg: string): void; close(): void }
        socket.accept = () => {}
        socket.close = () => {}
        socket.send = (msg: string) => {
          const parsed = JSON.parse(msg)
          if (parsed[0] === 'REQ') {
            queueMicrotask(() => {
              if (url === 'https://relay.divine.video') {
                socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(['EVENT', parsed[1], listEvent]) }))
              }
              socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(['EOSE', parsed[1]]) }))
            })
          }
        }
        return { status: 101, webSocket: socket } as unknown as Response
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const res = await worker.fetch(new Request('https://verifier.divine.video/verified?platform=x&identity=jack'), env)
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    expect(body).toMatchObject({ platform: 'x', identity: 'jack', pubkey, method: 'oauth' })
    expect('confirmed' in body).toBe(false)
    expect(accessUrls()).toEqual([])
  })

  it('never writes confirmed into CACHE_KV on an uncached proof-post verification', async () => {
    const { env, store } = makeEnv()
    const npub = hexToNpub(PUBKEY)
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === `${ACCESS_URL}/${PUBKEY}`) return json({ isActive: true })
      if (url === 'https://gist.githubusercontent.com/octocat/abc123/raw') {
        return new Response(`Verifying my Nostr account: ${npub}`, { status: 200 })
      }
      return new Response('', { status: 404 })
    })

    const answer = await single(env, 'github', 'octocat', 'abc123')
    expect(answer).toMatchObject({ verified: true, cached: false, confirmed: true })
    const cachedRaw = store.get(cacheKey('github', 'octocat', 'abc123', PUBKEY))
    expect(cachedRaw).toBeDefined()
    expect(JSON.parse(cachedRaw!)).not.toHaveProperty('confirmed')
  })

  it('shares one Confirmation access fetch between the sign-in gate and confirmed for yes and unavailable', async () => {
    for (const outcome of ['yes', 'down'] as const) {
      const { env, store } = makeEnv({ CONFIRMATION_GATE: 'on' })
      seedSignIn(store, 'twitter', 'jack', { marked: true })
      fetchMock.mockClear()
      stubAccess(outcome)

      const answer = await single(env, 'twitter', 'jack', 'oauth')
      expect(answer.verified).toBe(true)
      if (outcome === 'yes') {
        expect(answer.confirmed).toBe(true)
      } else {
        expect('confirmed' in answer).toBe(false)
      }
      expect(accessUrls()).toEqual([`${ACCESS_URL}/${PUBKEY}`])
    }
  })

  it('skips Confirmation access lookup when GET /verify/:platform/* serves HTML', async () => {
    const { env, store } = makeEnv()
    seedVerifiedProof(store, 'github', 'octocat', 'abc123')
    stubAccess('yes')

    const res = await worker.fetch(
      new Request(`https://verifier.divine.video/verify/github/octocat/abc123?pubkey=${PUBKEY}`, {
        headers: { Accept: 'text/html' },
      }),
      env,
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(accessUrls()).toEqual([])
  })

  it('keeps a slow verified platform check plus slow Confirmation access inside the 8-second batch budget', async () => {
    vi.useFakeTimers()
    try {
      const { env } = makeEnv()
      const npub = hexToNpub(PUBKEY)
      fetchMock.mockImplementation((input: RequestInfo | URL) => {
        const url = String(input)
        if (url === 'https://gist.githubusercontent.com/octocat/slowproof1/raw') {
          // Finishes after 4.5s (inside the 5s per-request limit and 8s batch budget).
          return new Promise((resolve) => setTimeout(() => resolve(new Response(`Verifying: ${npub}`, { status: 200 })), 4_500))
        }
        if (url === `${ACCESS_URL}/${PUBKEY}`) {
          // Takes longer than the 3.5s remaining in the 8s batch budget.
          return new Promise((resolve) => setTimeout(() => resolve(json({ isActive: true })), 4_000))
        }
        return Promise.resolve(new Response('', { status: 404 }))
      })

      const pending = single(env, 'github', 'octocat', 'slowproof1')
      await vi.advanceTimersByTimeAsync(8_000)
      const answer = await pending

      expect(answer).toMatchObject({ verified: true, cached: false })
      expect('confirmed' in answer).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})
