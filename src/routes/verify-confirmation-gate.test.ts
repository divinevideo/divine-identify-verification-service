// ABOUTME: Tests /verify with the Confirmation gate on, or for an account listed in CONFIRMATION_REQUIRED: a sign-in link saved
// ABOUTME: while Confirmation was required, whose owner lacks it, tries the free routes first, then answers
// ABOUTME: exactly as a lapsed link does, so held-back sign-in failures never reveal Confirmation status.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import worker from '../index'
import type { Bindings } from '../types'
import { oauthVerificationKey } from '../oauth/state'
import { confirmationAccessKey } from '../oauth/confirmation-access'
import { cacheKey } from '../utils/cache'
import { storageForm } from './verify'
import { hexToNpub } from '../utils/npub'

const PUBKEY = 'ab'.repeat(32)
const NPUB = hexToNpub(PUBKEY)
const DID = 'did:plc:abcdefghijklmnopqrstuvwx'
const PDS = 'https://example-pds.test'
const ACCESS_URL = 'https://access.example.test/v1/entitlements'
const LAPSED_MESSAGE = 'No current sign-in verifies this account.'

type Answer = { verified: boolean; error?: string; code?: string; method?: string }

function makeEnv(vars: Partial<Bindings> = {}) {
  const store = new Map<string, string>()
  const kv = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => { store.set(key, value) }),
    delete: vi.fn(async (key: string) => { store.delete(key) }),
    list: vi.fn(async () => ({ keys: [], list_complete: true, caches_used: 0 })),
  }
  const env = { CACHE_KV: kv as unknown as KVNamespace, RATE_LIMIT_KV: kv as unknown as KVNamespace, SIGNIN_CONFIRMATION: 'required', YOUTUBE_API_KEY: 'test-key', CONFIRMATION_GATE: 'on', CONFIRMATION_ACCESS_URL: ACCESS_URL, CONFIRMATION_ACCESS_TOKEN: 't', ...vars } as Bindings
  return { env, store, kv }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  // Any platform request a test doesn't expect answers 404: nothing found.
  fetchMock = vi.fn(async () => new Response('', { status: 404 }))
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

async function single(env: Bindings, platform: string, identity: string, proof: string): Promise<Answer> {
  const res = await worker.fetch(new Request('https://verifier.divine.video/verify/single', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform, identity, proof, pubkey: PUBKEY }),
  }), env)
  return await res.json() as Answer
}

type Claim = { platform: string; identity: string; proof: string; pubkey: string }

async function postClaims(env: Bindings, claims: readonly Claim[]): Promise<Answer[]> {
  const res = await worker.fetch(new Request('https://verifier.divine.video/verify', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ claims }),
  }), env)
  return (await res.json() as { results: Answer[] }).results
}

async function batch(env: Bindings, platform: string, identity: string, proof: string): Promise<Answer> {
  return (await postClaims(env, [{ platform, identity, proof, pubkey: PUBKEY }]))[0]
}

async function link(env: Bindings, platform: string, identity: string, proof: string): Promise<Answer> {
  const res = await worker.fetch(new Request(`https://verifier.divine.video/verify/${platform}/${identity}/${proof}?pubkey=${PUBKEY}`, { headers: { Accept: 'application/json' } }), env)
  return await res.json() as Answer
}

const ROUTES = [['single', single], ['batch', batch], ['link', link]] as const
const ACCOUNTS = [['twitter', 'jack'], ['youtube', '@somechannel'], ['tiktok', 'someone']] as const

function markedRecord(store: Map<string, string>, platform: string, identity: string, { marked = true, ageDays = 0, pubkey = PUBKEY } = {}) {
  store.set(oauthVerificationKey(platform as 'twitter', identity, pubkey), JSON.stringify({
    platform, identity, pubkey, verified: true, method: 'oauth',
    checked_at: Math.floor(Date.now() / 1000) - ageDays * 24 * 60 * 60, confirmed: true,
    ...(marked ? { access_required: true } : {}),
  }))
}

type AccessAnswer = 'yes' | 'no' | 'down'

// The access service answers for PUBKEY, or for each pubkey in a map; everything else (Bluesky) falls through to routes or 404.
function access(answer: AccessAnswer | Record<string, AccessAnswer>, routes?: (url: string) => Response | null) {
  const answers = new Map(Object.entries(typeof answer === 'string' ? { [PUBKEY]: answer } : answer))
  fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input)
    const said = url.startsWith(`${ACCESS_URL}/`) ? answers.get(url.slice(ACCESS_URL.length + 1)) : undefined
    if (said) return said === 'down' ? new Response('', { status: 500 }) : json({ isActive: said === 'yes' })
    return routes?.(url) ?? new Response('', { status: 404 })
  })
}

function blueskyRoutes(records: unknown[]) {
  return (url: string): Response | null => {
    if (url.startsWith('https://bsky.social/xrpc/com.atproto.identity.resolveHandle')) return json({ did: DID })
    if (url === `https://plc.directory/${DID}`) return json({ service: [{ id: '#atproto_pds', serviceEndpoint: PDS }] })
    if (url.startsWith(`${PDS}/xrpc/com.atproto.repo.listRecords`)) return json({ records })
    return null
  }
}
const accessUrls = () => fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith(ACCESS_URL))
const accessCalls = () => accessUrls().length
const BSKY = 'alice.bsky.social'
const LINK_RECORD = {
  uri: `at://${DID}/video.divine.identity.link/nostr-npub`,
  value: { $type: 'video.divine.identity.link', version: 1, target: { protocol: 'nostr', id: NPUB } },
}


describe.each(ROUTES)('%s, gate on', (_route, check) => {
  it.each(ACCOUNTS)('%s: a marked record without access gives signin_expired', async (platform, identity) => {
    const { env, store } = makeEnv(); markedRecord(store, platform, identity); access('no')
    const answer = await check(env, platform, identity, 'oauth')
    expect(answer).toMatchObject({ verified: false, code: 'signin_expired', error: LAPSED_MESSAGE })
  })

  it.each(ACCOUNTS)('%s: an unmarked record counts even without access, and makes no fetch when access is unconfigured', async (platform, identity) => {
    const { env, store } = makeEnv(); markedRecord(store, platform, identity, { marked: false }); access('no')
    const answer = await check(env, platform, identity, 'oauth')
    expect(answer).toMatchObject({ verified: true, confirmed: false })

    const unconfigured = makeEnv({ CONFIRMATION_ACCESS_URL: undefined, CONFIRMATION_ACCESS_TOKEN: undefined })
    markedRecord(unconfigured.store, platform, identity, { marked: false })
    fetchMock.mockClear()
    const plain = await check(unconfigured.env, platform, identity, 'oauth')
    expect(plain.verified).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each(ACCOUNTS)('%s: a marked record with access unavailable counts', async (platform, identity) => {
    const { env, store } = makeEnv(); markedRecord(store, platform, identity); access('down')
    const answer = await check(env, platform, identity, 'oauth')
    expect(answer.verified).toBe(true)
    expect(answer.method).toBe('oauth')
  })

  it.each(ACCOUNTS)('%s: a marked record with access counts', async (platform, identity) => {
    const { env, store } = makeEnv(); markedRecord(store, platform, identity); access('yes')
    expect((await check(env, platform, identity, 'oauth')).verified).toBe(true)
  })
})

describe('gate on, edge cases', () => {
  it('a held-back link\'s answer is identical to a lapsed link\'s', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now())
    const expiredOwner = 'cd'.repeat(32)
    const { env, store } = makeEnv()
    markedRecord(store, 'twitter', 'jack')
    markedRecord(store, 'twitter', 'jack', { ageDays: 31, pubkey: expiredOwner })
    access({ [PUBKEY]: 'no', [expiredOwner]: 'yes' })
    const [held, lapsed] = await postClaims(env, [
      { platform: 'twitter', identity: 'jack', proof: 'oauth', pubkey: PUBKEY },
      { platform: 'twitter', identity: 'jack', proof: 'oauth', pubkey: expiredOwner },
    ])
    expect(held.code).toBe('signin_expired')
    expect(held).toEqual(lapsed)
    expect(accessUrls()).toEqual([`${ACCESS_URL}/${PUBKEY}`])
  })

  it('no /verify answer contains "Confirmation"', async () => {
    const { env, store } = makeEnv()
    for (const [platform, identity] of ACCOUNTS) markedRecord(store, platform, identity)
    markedRecord(store, 'bluesky', BSKY)
    access('no', blueskyRoutes([]))
    const results = await postClaims(env, [
      ...ACCOUNTS.map(([platform, identity]) => ({ platform, identity, proof: 'oauth', pubkey: PUBKEY })),
      { platform: 'bluesky', identity: BSKY, proof: 'oauth', pubkey: PUBKEY },
    ])
    expect(results.every((r) => r.code === 'signin_expired')).toBe(true)
    expect(JSON.stringify(results)).not.toContain('Confirmation')
  })

  it('a marked record past its lifetime gives signin_expired, without an access fetch', async () => {
    const { env, store } = makeEnv(); markedRecord(store, 'twitter', 'jack', { ageDays: 31 }); access('no')
    const answer = await single(env, 'twitter', 'jack', 'oauth')
    expect(answer.code).toBe('signin_expired')
    expect(answer.error).toBe('No current sign-in verifies this account.')
    expect(accessCalls()).toBe(0)
  })

  it('a marked Bluesky record without access still verifies by its identity-link record', async () => {
    const { env, store } = makeEnv(); markedRecord(store, 'bluesky', BSKY); access('no', blueskyRoutes([LINK_RECORD]))
    const answer = await single(env, 'bluesky', BSKY, 'oauth')
    expect(answer.verified).toBe(true)
    expect(answer.method).toBe('identity_link')
  })

  it('a marked Bluesky record without access and no identity-link record gives signin_expired', async () => {
    const { env, store } = makeEnv(); markedRecord(store, 'bluesky', BSKY); access('no', blueskyRoutes([]))
    const answer = await single(env, 'bluesky', BSKY, 'oauth')
    expect(answer).toMatchObject({ verified: false, code: 'signin_expired', error: LAPSED_MESSAGE })
  })

  it('the lapse code is never stored in the result cache', async () => {
    const { env, store } = makeEnv(); markedRecord(store, 'bluesky', BSKY); access('no', blueskyRoutes([]))
    await single(env, 'bluesky', BSKY, 'oauth')
    const cached = store.get(cacheKey('bluesky', BSKY, 'oauth', PUBKEY))
    expect(cached).toBeDefined()
    expect(cached).not.toContain('signin_expired')
  })

  it('a marked Bluesky record without access and a cached Bluesky failure gives signin_expired, without asking Bluesky', async () => {
    const { env, store } = makeEnv(); markedRecord(store, 'bluesky', BSKY); access('no')
    store.set(cacheKey('bluesky', BSKY, 'oauth', PUBKEY), JSON.stringify({ verified: false, error: 'Bluesky post not found', checked_at: 1, type: 'failed' }))
    const answer = await single(env, 'bluesky', BSKY, 'oauth')
    expect(answer.code).toBe('signin_expired')
    expect(fetchMock.mock.calls.every(([u]) => String(u).startsWith(ACCESS_URL))).toBe(true)
  })

  it('a marked record without access does not stop a proof post from verifying', async () => {
    const { env, store } = makeEnv(); markedRecord(store, 'twitter', 'jack'); access('no')
    const proof = 'https://x.com/jack/status/1234567890123456789'
    const claim = storageForm({ platform: 'twitter', identity: 'jack', proof, pubkey: PUBKEY })!
    store.set(cacheKey('twitter', claim.identity, claim.proof, PUBKEY), JSON.stringify({ verified: true, method: 'proof_post', checked_at: 1, type: 'verified' }))
    const answer = await single(env, 'twitter', 'jack', proof)
    expect(answer.verified).toBe(true)
  })

  it.each(['off', 'shadow', undefined] as const)('gate %j: a marked record counts even without access, and makes no fetch when access is unconfigured', async (gate) => {
    const { env, store } = makeEnv({ CONFIRMATION_GATE: gate }); markedRecord(store, 'twitter', 'jack'); access('no')
    const answer = await single(env, 'twitter', 'jack', 'oauth')
    expect(answer).toMatchObject({ verified: true, confirmed: false })

    const unconfigured = makeEnv({ CONFIRMATION_GATE: gate, CONFIRMATION_ACCESS_URL: undefined, CONFIRMATION_ACCESS_TOKEN: undefined })
    markedRecord(unconfigured.store, 'twitter', 'jack')
    fetchMock.mockClear()
    const plain = await single(unconfigured.env, 'twitter', 'jack', 'oauth')
    expect(plain.verified).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('logs the refused check with platform and mode, and nothing that identifies anyone', async () => {
    const { env, store } = makeEnv(); markedRecord(store, 'twitter', 'jack'); access('no')
    await single(env, 'twitter', 'jack', 'oauth')
    const info = vi.mocked(console.info).mock.calls.map((c) => c.join(' '))
    expect(info).toContain('twitter confirmation check for a saved link (on): no')
    const all = [console.info, console.warn, console.error].flatMap((f) => vi.mocked(f).mock.calls.map((c) => c.join(' ')))
    for (const line of all) {
      expect(line).not.toContain(PUBKEY)
      expect(line).not.toContain('jack')
    }
  })

  it('fetches and caches Confirmation access once when a batch checks several marked links for one pubkey', async () => {
    const { env, store, kv } = makeEnv()
    for (const [platform, identity] of ACCOUNTS) markedRecord(store, platform, identity)
    access('no')

    const results = await postClaims(env, ACCOUNTS.map(([platform, identity]) => ({ platform, identity, proof: 'oauth', pubkey: PUBKEY })))

    expect(results).toHaveLength(3)
    for (const result of results) {
      expect(result).toMatchObject({ verified: false, code: 'signin_expired', error: LAPSED_MESSAGE })
    }
    expect(accessCalls()).toBe(1)
    const accessWrites = kv.put.mock.calls.filter(([key]) => key === confirmationAccessKey(PUBKEY))
    expect(accessWrites).toHaveLength(1)
  })

  it('fetches and caches Confirmation access once when one pubkey batches a marked sign-in link, a marked Bluesky sign-in link and a proof post', async () => {
    const { env, store, kv } = makeEnv()
    markedRecord(store, 'twitter', 'jack')
    markedRecord(store, 'bluesky', BSKY)
    access('no', blueskyRoutes([]))
    // Bluesky sign-in links and proof posts on sign-in platforms read the sign-in record on a path of their own.
    const proof = 'https://x.com/jack/status/1234567890123456789'
    const claim = storageForm({ platform: 'twitter', identity: 'jack', proof, pubkey: PUBKEY })!
    store.set(cacheKey('twitter', claim.identity, claim.proof, PUBKEY), JSON.stringify({ verified: true, method: 'proof_post', checked_at: 1, type: 'verified' }))

    const results = await postClaims(env, [
      { platform: 'twitter', identity: 'jack', proof: 'oauth', pubkey: PUBKEY },
      { platform: 'bluesky', identity: BSKY, proof: 'oauth', pubkey: PUBKEY },
      { platform: 'twitter', identity: 'jack', proof, pubkey: PUBKEY },
    ])

    expect(results[0]).toMatchObject({ verified: false, code: 'signin_expired' })
    expect(results[1]).toMatchObject({ verified: false, code: 'signin_expired' })
    expect(results[2]).toMatchObject({ verified: true, method: 'proof_post' })
    expect(accessCalls()).toBe(1)
    expect(kv.put.mock.calls.filter(([key]) => key === confirmationAccessKey(PUBKEY))).toHaveLength(1)
  })

  it('keeps Confirmation access per pubkey when one batch mixes marked sign-in links for two pubkeys', async () => {
    // Differs from PUBKEY only in its middle byte, so an answer kept under a pubkey's first 32 or last 30 hex characters can't pass for it.
    const OTHER = `${PUBKEY.slice(0, 32)}cd${PUBKEY.slice(34)}`
    const { env, store, kv } = makeEnv()
    // Two marked links per pubkey, so one ask per pubkey also shows each answer is shared.
    const links = [['twitter', 'jack'], ['youtube', '@somechannel']] as const
    const claims = [PUBKEY, OTHER].flatMap((pubkey) => links.map(([platform, identity]) => {
      markedRecord(store, platform, identity, { pubkey })
      return { platform, identity, proof: 'oauth', pubkey }
    }))
    access({ [PUBKEY]: 'yes', [OTHER]: 'no' })

    const results = await postClaims(env, claims)

    expect(results).toHaveLength(4)
    for (const result of results.slice(0, 2)) expect(result).toMatchObject({ verified: true, method: 'oauth' })
    for (const result of results.slice(2)) expect(result).toMatchObject({ verified: false, code: 'signin_expired', error: LAPSED_MESSAGE })
    expect(accessUrls().sort()).toEqual([`${ACCESS_URL}/${PUBKEY}`, `${ACCESS_URL}/${OTHER}`])
    // Each answer is cached once, under its own pubkey.
    for (const [pubkey, answer] of [[PUBKEY, 'yes'], [OTHER, 'no']]) {
      expect(kv.put.mock.calls.filter(([key]) => key === confirmationAccessKey(pubkey)).map(([, value]) => value)).toEqual([answer])
    }
  })

  it('does not hold a sibling platform check behind a slow Confirmation check for a sign-in link', async () => {
    const { env, store } = makeEnv()
    markedRecord(store, 'twitter', 'jack')

    let releaseAccess!: () => void
    const heldAccess = new Promise<void>((resolve) => { releaseAccess = resolve })
    let githubFetched = false
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === `${ACCESS_URL}/${PUBKEY}`) {
        await heldAccess
        return json({ isActive: false })
      }
      if (url.includes('proofsiblingx')) {
        githubFetched = true
        return new Response('', { status: 404 })
      }
      return new Response('', { status: 404 })
    })

    const pending = postClaims(env, [
      { platform: 'twitter', identity: 'jack', proof: 'oauth', pubkey: PUBKEY },
      { platform: 'github', identity: 'octocat', proof: 'proofsiblingx', pubkey: PUBKEY },
    ])

    await vi.waitFor(() => expect(githubFetched).toBe(true))
    releaseAccess()
    const results = await pending
    expect(results[0]).toMatchObject({ verified: false, code: 'signin_expired' })
    expect(results[1]).toMatchObject({ verified: false })
  })

  it('keeps a slow Confirmation check plus Bluesky fallback inside the 8-second batch budget', async () => {
    vi.useFakeTimers()
    try {
      const { env, store } = makeEnv()
      markedRecord(store, 'bluesky', BSKY)
      const routes = blueskyRoutes([])
      fetchMock.mockImplementation((input: RequestInfo | URL) => {
        const url = String(input)
        if (url === `${ACCESS_URL}/${PUBKEY}`) {
          return new Promise((resolve) => setTimeout(() => resolve(json({ isActive: false })), 2_500))
        }
        return new Promise((resolve) => setTimeout(() => resolve(routes(url) ?? new Response('', { status: 404 })), 4_900))
      })

      const pending = single(env, 'bluesky', BSKY, 'oauth')
      await vi.advanceTimersByTimeAsync(8_000)
      const answer = await pending

      expect(answer).toMatchObject({ verified: false, code: 'temporarily_unavailable' })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('gate off, listed account', () => {
  it('holds back only the listed owner\'s marked sign-in link when one batch mixes a listed and an unlisted owner', async () => {
    const OTHER = 'cd'.repeat(32)
    const { env, store } = makeEnv({ CONFIRMATION_GATE: 'off', CONFIRMATION_REQUIRED: PUBKEY })
    markedRecord(store, 'twitter', 'jack', { pubkey: PUBKEY })
    markedRecord(store, 'twitter', 'jack', { pubkey: OTHER })
    // Neither owner has Confirmation, so only the per-account mode decides which link is held back.
    access({ [PUBKEY]: 'no', [OTHER]: 'no' })

    const results = await postClaims(env, [
      { platform: 'twitter', identity: 'jack', proof: 'oauth', pubkey: PUBKEY },
      { platform: 'twitter', identity: 'jack', proof: 'oauth', pubkey: OTHER },
    ])

    expect(results[0]).toMatchObject({ verified: false, code: 'signin_expired', error: LAPSED_MESSAGE })
    expect(results[1]).toMatchObject({ verified: true, method: 'oauth', confirmed: false })
    expect(accessUrls().sort()).toEqual([`${ACCESS_URL}/${PUBKEY}`, `${ACCESS_URL}/${OTHER}`])
  })
})

describe('GET /auth/:platform/status, gate on', () => {
  async function status(env: Bindings): Promise<{ verified: boolean }> {
    const res = await worker.fetch(new Request(`https://verifier.divine.video/auth/twitter/status?pubkey=${PUBKEY}&identity=jack`), env)
    return await res.json() as { verified: boolean }
  }

  it('a marked record without access is not verified', async () => {
    const { env, store } = makeEnv(); markedRecord(store, 'twitter', 'jack'); access('no')
    expect(await status(env)).toMatchObject({ verified: false })
  })

  it('a marked record with access unavailable is verified', async () => {
    const { env, store } = makeEnv(); markedRecord(store, 'twitter', 'jack'); access('down')
    expect(await status(env)).toMatchObject({ verified: true })
  })
})
