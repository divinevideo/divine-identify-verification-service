import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_BATCH_SIZE, renderVerifyHtml } from './verify'
import type { VerifyResult } from '../types'
import { VALID_PLATFORMS } from '../utils/validation'

// Runs the real script of the page behind a verification link (its init()
// and the code it reads linked accounts with) against stand-ins for the
// relays, the network and the page, so the test exercises the shipped script
// rather than a copy of it.

const PUBKEY = 'ab'.repeat(32)
const API = 'https://verifier.divine.video'
const RESULT: VerifyResult = { platform: 'github', identity: 'octocat', verified: true, checked_at: 1_700_000_000, cached: false }

function pageScript() {
  const html = renderVerifyHtml(RESULT, 'github', 'octocat', 'abc123', PUBKEY, 'npub1test', `${API}/verify/github/octocat/abc123?pubkey=${PUBKEY}`, API, 'test-nonce')
  const batchSize = Number(html.match(/var VERIFY_BATCH_SIZE = (\d+);/)?.[1])
  return { html, batchSize }
}

function section(html: string, from: string, to: string) {
  const start = html.indexOf(from)
  const end = html.indexOf(to, start)
  expect(start).toBeGreaterThan(-1)
  expect(end).toBeGreaterThan(start)
  return html.slice(start, end)
}

function loadInit() {
  const { html, batchSize } = pageScript()
  expect(batchSize).toBe(MAX_BATCH_SIZE)
  const source = [
    section(html, 'function fetchRelayEvents(', '\n    function tryParseJSON'),
    section(html, 'function linkedAccountClaims(', '\n    init();'),
  ].join('\n')
  const deps = ['RELAYS', 'PUBKEY', 'API', 'VERIFY_BATCH_SIZE', 'WebSocket', 'setTimeout', 'clearTimeout',
    'renderProfile', 'renderOtherIdentities', 'tryParseJSON', 'proofUrl', 'document', 'fetch']
  return (env: Record<string, unknown>) =>
    new Function(...deps, `${source}\nreturn init;`)(...deps.map(d => d === 'VERIFY_BATCH_SIZE' ? batchSize : env[d]))
}

function iTag(platform: string, identity: string, proof: string) {
  return ['i', `${platform}:${identity}`, proof]
}

type Event = { id: string, pubkey: string, kind: number, created_at: number, tags: unknown, content: string, sig: string }
type Filter = { kinds: number[], authors: string[], limit?: number }
type Relay = Array<Event | null> | { sendsAnyway: Array<Event | null> } | 'unreachable' | 'throws' | 'hangs' | 'refuses' | 'hangs-up'

const GOOD_SIG = 'aa'.repeat(64)

function relayEvent(kind: number, createdAt: number, tags: unknown, content = '', overrides: Partial<Event> = {}): Event {
  return { id: '11'.repeat(32), pubkey: PUBKEY, kind, created_at: createdAt, tags, content, sig: GOOD_SIG, ...overrides }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 20))

function harness(opts: {
  identityEvent?: Event | null
  profile?: Event | null
  // Per-relay answers; when set, each key is queried in order.
  relays?: Record<string, Relay>
  failBatch?: number
  nip05Breaks?: boolean
  canonicalProof?: string
  canonicalIdentity?: string
}) {
  const defaultEvents: Event[] = []
  if (opts.identityEvent) defaultEvents.push(opts.identityEvent)
  if (opts.profile) defaultEvents.push(opts.profile)
  const relays: Record<string, Relay> = opts.relays ?? { 'wss://relay.example': defaultEvents }

  const rendered: Array<Array<Record<string, unknown>>> = []
  const steps: string[] = []
  const requests: string[] = []
  const relayRequests: Array<{ relay: string, filters: Filter[] }> = []
  const closed: string[] = []
  const profiles: unknown[] = []
  const verifyBatches: number[] = []
  const timers = new Map<number, { fn: () => void, ms: number }>()
  let nextTimer = 1
  const listElement = { innerHTML: '', style: { display: '' } }

  class StandInSocket {
    onopen?: () => void
    onmessage?: (msg: { data: string }) => void
    onerror?: () => void
    onclose?: () => void
    constructor(readonly url: string) {
      const relay = relays[url]
      if (relay === 'throws') throw new Error('blocked')
      steps.push(`open ${url}`)
      queueMicrotask(() => {
        if (relay === 'unreachable') { this.onerror?.(); this.onclose?.(); return }
        this.onopen?.()
      })
    }
    send(raw: string) {
      const message = JSON.parse(raw)
      if (message[0] !== 'REQ') return
      const [, subId, ...filters] = message as [string, string, ...Filter[]]
      relayRequests.push({ relay: this.url, filters })
      const relay = relays[this.url]
      queueMicrotask(() => {
        if (relay === 'hangs') return
        if (relay === 'hangs-up') { this.onclose?.(); return }
        if (relay === 'refuses') { this.onmessage?.({ data: JSON.stringify(['CLOSED', subId, 'blocked: not allowed']) }); return }
        const sent = Array.isArray(relay)
          ? filters.flatMap(filter => relay.filter(e => e && filter.kinds.includes(e.kind)))
          : (relay as { sendsAnyway: Array<Event | null> }).sendsAnyway
        for (const e of sent) this.onmessage?.({ data: JSON.stringify(['EVENT', subId, e]) })
        steps.push(`answer ${this.url}`)
        this.onmessage?.({ data: JSON.stringify(['EOSE', subId]) })
      })
    }
    close() { closed.push(this.url); queueMicrotask(() => this.onclose?.()) }
  }

  const env: Record<string, unknown> = {
    RELAYS: Object.keys(relays),
    PUBKEY,
    API,
    WebSocket: StandInSocket,
    setTimeout: (fn: () => void, ms: number) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id },
    clearTimeout: (id: number) => { timers.delete(id) },
    renderProfile: (profile: unknown) => { profiles.push(profile); steps.push('header') },
    renderOtherIdentities: (results: Array<Record<string, unknown>>) => { rendered.push(results) },
    tryParseJSON: (s: unknown) => { try { return JSON.parse(s as string) } catch { return null } },
    proofUrl: (platform: string, identity: string, proof: string) => `https://proof.example/${platform}/${identity}/${proof}`,
    document: { getElementById: () => listElement },
    fetch: async (url: string, init?: { body?: string }) => {
      requests.push(url)
      if (url.startsWith(`${API}/nip05/verify`)) {
        if (opts.nip05Breaks) return { json: async () => { throw new SyntaxError('Unexpected token <') } }
        return { json: async () => ({ verified: true, cached: false }) }
      }
      if (url === `${API}/verify`) {
        const { claims } = JSON.parse(init!.body!) as { claims: Array<{ platform: string, identity: string }> }
        verifyBatches.push(claims.length)
        // Mirror the server's batch limit.
        if (claims.length > MAX_BATCH_SIZE) return { json: async () => ({ error: `Maximum ${MAX_BATCH_SIZE} claims per request` }) }
        if (opts.failBatch === verifyBatches.length) throw new TypeError('Failed to fetch')
        return { json: async () => ({ results: claims.map(c => ({ ...c, verified: true, cached: false, ...(opts.canonicalProof ? { canonical_proof: opts.canonicalProof } : {}), ...(opts.canonicalIdentity ? { canonical_identity: opts.canonicalIdentity } : {}) })) }) }
      }
      throw new Error(`unexpected fetch ${url}`)
    },
  }
  const fireTimers = () => {
    for (const [id, timer] of [...timers]) { timers.delete(id); timer.fn() }
  }
  return { env, rendered, profiles, verifyBatches, listElement, steps, requests, relayRequests, closed, timers, fireTimers }
}

const profileWith = (content: Record<string, unknown>, tags: unknown = [], createdAt = 100, overrides: Partial<Event> = {}): Event =>
  relayEvent(0, createdAt, tags, JSON.stringify(content), overrides)
const identityEventWith = (tags: unknown, createdAt = 100, overrides: Partial<Event> = {}): Event =>
  relayEvent(10011, createdAt, tags, '', overrides)
const rows = (results: Array<Record<string, unknown>>) => results.map(r => `${r.platform}:${r.identity}`)

describe('verification-link page: all verified identities', () => {
  it('checks every platform accepted by the API and skips unknown platforms', async () => {
    const init = loadInit()
    const h = harness({
      identityEvent: identityEventWith([...VALID_PLATFORMS.map(platform => iTag(platform, 'account', 'proof')), iTag('unknown', 'account', 'proof')]),
      profile: profileWith({}),
    })
    await init(h.env)()
    expect(h.rendered[0].map(result => result.platform)).toEqual(VALID_PLATFORMS)
  })

  it('lists the accounts in the identity event, not only the older profile format', async () => {
    const init = loadInit()
    const h = harness({
      identityEvent: identityEventWith([iTag('github', 'octocat', 'abc123'), iTag('bluesky', 'alice.bsky.social', 'post1')]),
      profile: profileWith({ name: 'Alice' }, [iTag('twitter', 'old_handle', '111')]),
    })
    await init(h.env)()
    expect(rows(h.rendered[0])).toEqual(['github:octocat', 'bluesky:alice.bsky.social'])
    expect(h.profiles[0]).toMatchObject({ kind: 0 })
  })

  it('falls back to the accounts in the profile when there is no identity event', async () => {
    const init = loadInit()
    const h = harness({ profile: profileWith({ name: 'Alice' }, [iTag('github', 'octocat', 'abc123')]) })
    await init(h.env)()
    expect(rows(h.rendered[0])).toEqual(['github:octocat'])
  })

  // Two full batches and a partial one, whatever the server's limit is.
  const accounts = 2 * MAX_BATCH_SIZE + 3
  const manyTags = () => Array.from({ length: accounts }, (_, i) => iTag('github', `user${i}`, `gist${i}`))

  it('checks more accounts than one request allows, in batches the server accepts', async () => {
    const init = loadInit()
    const h = harness({ identityEvent: identityEventWith(manyTags()), profile: profileWith({}) })
    await init(h.env)()
    expect(h.verifyBatches).toEqual([MAX_BATCH_SIZE, MAX_BATCH_SIZE, 3])
    expect(h.rendered[0]).toHaveLength(accounts)
    const last = accounts - 1
    expect(h.rendered[0][last]).toMatchObject({ identity: `user${last}`, _proofUrl: `https://proof.example/github/user${last}/gist${last}` })
  })

  it('skips entries that are not well-formed linked accounts and lists the rest', async () => {
    const init = loadInit()
    const h = harness({
      identityEvent: identityEventWith([
        null,
        'i',
        ['i', 123, 'proof'],
        ['i', 'github:no-proof'],
        ['i', 'github:numeric-proof', 7],
        ['i', { platform: 'github' }, 'proof'],
        iTag('github', 'octocat', 'abc123'),
      ]),
      profile: profileWith({}),
    })
    await init(h.env)()
    expect(rows(h.rendered[0])).toEqual(['github:octocat'])
  })

  it('shows nothing, without failing, when the identity event\'s tags are not a list', async () => {
    const init = loadInit()
    const h = harness({ identityEvent: identityEventWith({ 0: ['i', 'github:octocat', 'abc123'] }), profile: profileWith({}) })
    await expect(init(h.env)()).resolves.toBeUndefined()
    expect(h.rendered).toEqual([])
    expect(h.verifyBatches).toEqual([])
  })

  it('still checks and lists the other batches when one in the middle fails', async () => {
    const init = loadInit()
    const h = harness({ identityEvent: identityEventWith(manyTags()), profile: profileWith({}), failBatch: 2 })
    await init(h.env)()
    expect(h.verifyBatches).toEqual([MAX_BATCH_SIZE, MAX_BATCH_SIZE, 3])
    expect(h.rendered[0]).toHaveLength(MAX_BATCH_SIZE + 3)
    expect(h.rendered[0][MAX_BATCH_SIZE + 2]).toMatchObject({ identity: `user${accounts - 1}` })
  })

  it('sends the batches together and still lists the accounts in order', async () => {
    const init = loadInit()
    const h = harness({ identityEvent: identityEventWith(manyTags()), profile: profileWith({}) })
    // Hold every answer until all the batches have been sent: a page that sends
    // them one at a time never gets there.
    const answer = h.env.fetch as (url: string, init?: { body?: string }) => Promise<{ json: () => Promise<unknown> }>
    let release!: () => void
    const allSent = new Promise<void>(resolve => { release = resolve })
    h.env.fetch = async (url: string, req?: { body?: string }) => {
      const response = await answer(url, req)
      if (url === `${API}/verify` && h.verifyBatches.length === 3) release()
      if (url === `${API}/verify`) await allSent
      return response
    }
    await init(h.env)()
    expect(h.verifyBatches).toEqual([MAX_BATCH_SIZE, MAX_BATCH_SIZE, 3])
    expect(rows(h.rendered[0])).toEqual(Array.from({ length: accounts }, (_, i) => `github:user${i}`))
  })

  it('uses the newest identity event across relays, not the first relay\'s copy', async () => {
    const init = loadInit()
    const h = harness({
      relays: {
        'wss://one.example': [identityEventWith([iTag('github', 'old_user', 'g1')], 100)],
        'wss://two.example': [identityEventWith([iTag('github', 'new_user', 'g3'), iTag('bluesky', 'alice.bsky.social', 'p3')], 300)],
        'wss://three.example': [identityEventWith([iTag('github', 'mid_user', 'g2')], 200)],
      },
    })
    await init(h.env)()
    expect(rows(h.rendered[0])).toEqual(['github:new_user', 'bluesky:alice.bsky.social'])
  })

  it('uses the newest profile across relays for the header and NIP-05, not the first relay\'s copy', async () => {
    const init = loadInit()
    const newestProfile = profileWith({ name: 'New Alice', nip05: 'new@divine.video' }, [], 300)
    const h = harness({
      relays: {
        'wss://one.example': [
          identityEventWith([iTag('github', 'octocat', 'abc123')], 100),
          profileWith({ name: 'Old Alice', nip05: 'old@divine.video' }, [], 100),
        ],
        'wss://two.example': [newestProfile],
        'wss://three.example': [profileWith({ name: 'Mid Alice', nip05: 'mid@divine.video' }, [], 200)],
      },
    })
    await init(h.env)()
    expect(h.profiles).toEqual([newestProfile])
    expect(h.rendered[0][0]).toMatchObject({ platform: 'nip05', identity: 'new@divine.video', verified: true })
  })

  it('picks the newest identity event and newest profile independently across relays', async () => {
    const init = loadInit()
    const newestProfile = profileWith({ name: 'Newest Profile' }, [], 400)
    const h = harness({
      relays: {
        'wss://one.example': [
          identityEventWith([iTag('github', 'from_one', 'g1')], 500),
          profileWith({ name: 'Old Profile' }, [], 100),
        ],
        'wss://two.example': [
          identityEventWith([iTag('github', 'from_two', 'g2')], 200),
          newestProfile,
        ],
      },
    })
    await init(h.env)()
    expect(h.profiles).toEqual([newestProfile])
    expect(rows(h.rendered[0])).toEqual(['github:from_one'])
  })

  it('breaks created_at ties by lowest id for both identity events and profiles (NIP-01)', async () => {
    const init = loadInit()
    const lowProfile = profileWith({ name: 'Low ID' }, [], 300, { id: 'aa'.repeat(32) })
    const h = harness({
      relays: {
        'wss://one.example': [
          identityEventWith([iTag('github', 'mid_id', 'g1')], 300, { id: 'bb'.repeat(32) }),
          profileWith({ name: 'High ID' }, [], 300, { id: 'cc'.repeat(32) }),
        ],
        'wss://two.example': [
          identityEventWith([iTag('github', 'low_id', 'g2')], 300, { id: 'aa'.repeat(32) }),
          lowProfile,
        ],
        'wss://three.example': [
          identityEventWith([iTag('github', 'high_id', 'g3')], 300, { id: 'cc'.repeat(32) }),
          profileWith({ name: 'Mid ID' }, [], 300, { id: 'bb'.repeat(32) }),
        ],
      },
    })
    await init(h.env)()
    expect(h.profiles).toEqual([lowProfile])
    expect(rows(h.rendered[0])).toEqual(['github:low_id'])
  })

  it('uses an identity event over a newer profile for linked accounts, even when the identity event has none', async () => {
    const init = loadInit()
    const newerProfile = profileWith({ name: 'Alice' }, [iTag('twitter', 'old_handle', '111')], 900)
    const h = harness({
      relays: {
        'wss://one.example': [newerProfile],
        'wss://two.example': [identityEventWith([], 100)],
      },
    })
    await init(h.env)()
    expect(h.profiles).toEqual([newerProfile])
    expect(h.rendered).toEqual([])
    expect(h.verifyBatches).toEqual([])
  })

  it('falls back to the newest profile when no relay has an identity event', async () => {
    const init = loadInit()
    const newestProfile = profileWith({ name: 'New Alice' }, [iTag('github', 'new_octocat', 'g2')], 200)
    const h = harness({
      relays: {
        'wss://one.example': [profileWith({ name: 'Old Alice' }, [iTag('github', 'old_octocat', 'g1')], 100)],
        'wss://two.example': [newestProfile],
      },
    })
    await init(h.env)()
    expect(h.profiles).toEqual([newestProfile])
    expect(rows(h.rendered[0])).toEqual(['github:new_octocat'])
  })

  it('asks every relay before any answers, once per relay for both kinds', async () => {
    const init = loadInit()
    const h = harness({
      relays: {
        'wss://one.example': [identityEventWith([iTag('github', 'octocat', 'abc123')], 100)],
        'wss://two.example': [profileWith({ name: 'Alice' }, [], 100)],
        'wss://three.example': [],
      },
    })
    await init(h.env)()
    expect(h.steps.slice(0, 3)).toEqual(['open wss://one.example', 'open wss://two.example', 'open wss://three.example'])
    const both = [{ kinds: [10011], authors: [PUBKEY], limit: 1 }, { kinds: [0], authors: [PUBKEY], limit: 1 }]
    expect(h.relayRequests).toEqual([
      { relay: 'wss://one.example', filters: both },
      { relay: 'wss://two.example', filters: both },
      { relay: 'wss://three.example', filters: both },
    ])
    expect(h.closed.sort()).toEqual(['wss://one.example', 'wss://three.example', 'wss://two.example'])
  })

  it('still uses answers from reachable relays when others fail, refuse, hang up or can\'t open', async () => {
    const init = loadInit()
    const h = harness({
      relays: {
        'wss://down.example': 'unreachable',
        'wss://refuses.example': 'refuses',
        'wss://hangsup.example': 'hangs-up',
        'wss://throws.example': 'throws',
        'wss://up.example': [identityEventWith([iTag('github', 'octocat', 'abc123')], 100), profileWith({ name: 'Alice' }, [], 100)],
      },
    })
    await init(h.env)()
    expect(h.profiles[0]).toMatchObject({ kind: 0 })
    expect(rows(h.rendered[0])).toEqual(['github:octocat'])
    expect(h.timers.size).toBe(0)
  })

  it('waits at most 8 seconds for a relay that never answers, then uses the rest', async () => {
    const init = loadInit()
    const h = harness({
      relays: {
        'wss://one.example': [identityEventWith([iTag('github', 'octocat', 'abc123')], 100)],
        'wss://hangs.example': 'hangs',
      },
    })
    const pending = init(h.env)()
    await settle()
    expect(h.rendered).toEqual([])
    expect([...h.timers.values()].map(t => t.ms)).toEqual([8000])

    h.fireTimers()
    await pending
    expect(rows(h.rendered[0])).toEqual(['github:octocat'])
    expect(h.timers.size).toBe(0)
  })

  it('lists the accounts from the identity event when no relay has a profile', async () => {
    const init = loadInit()
    const h = harness({ identityEvent: identityEventWith([iTag('github', 'octocat', 'abc123')]) })
    await init(h.env)()
    expect(rows(h.rendered[0])).toEqual(['github:octocat'])
    expect(h.profiles).toEqual([null])
    expect(h.requests.some(url => url.includes('/nip05/verify'))).toBe(false)
  })

  it('normalizes an uppercase pubkey in the rendered script so relay queries and checks match NIP-01 lowercase hex', () => {
    const upper = PUBKEY.toUpperCase()
    const html = renderVerifyHtml(RESULT, 'github', 'octocat', 'abc123', upper, 'npub1test', `${API}/verify/github/octocat/abc123?pubkey=${upper}`, API, 'test-nonce')
    expect(html).toContain(`var PUBKEY = '${PUBKEY}';`)
  })

  it('links each account\'s proof with the post number the server resolved', async () => {
    const init = loadInit()
    const h = harness({
      identityEvent: identityEventWith([iTag('tiktok', 'alice', 'https://vm.tiktok.com/ZMabc/')]),
      profile: profileWith({}),
      canonicalProof: '7380000000000000000',
    })
    await init(h.env)()
    expect(h.rendered[0][0]).toMatchObject({ _proofUrl: 'https://proof.example/tiktok/alice/7380000000000000000' })
  })

  it('links each account\'s proof on the server the verifier found it on', async () => {
    const init = loadInit()
    const h = harness({
      identityEvent: identityEventWith([iTag('mastodon', 'example.com/@alice', '109876543210')]),
      profile: profileWith({}),
      canonicalIdentity: 'social.example.com/@alice',
    })
    await init(h.env)()
    expect(h.rendered[0][0]).toMatchObject({ _proofUrl: 'https://proof.example/mastodon/social.example.com/@alice/109876543210' })
  })

  it('leaves out a NIP-05 that isn\'t text, without checking it', async () => {
    const init = loadInit()
    const h = harness({ identityEvent: identityEventWith([iTag('github', 'octocat', 'abc123')]), profile: profileWith({ nip05: 42 }) })
    await init(h.env)()
    expect(rows(h.rendered[0])).toEqual(['github:octocat'])
    expect(h.requests.some(url => url.includes('/nip05/verify'))).toBe(false)
  })

  it('shows the NIP-05 as not verified, and keeps the other accounts, when its check fails', async () => {
    const init = loadInit()
    const h = harness({
      identityEvent: identityEventWith([iTag('github', 'octocat', 'abc123')]),
      profile: profileWith({ nip05: 'alice@divine.video' }),
      nip05Breaks: true,
    })
    await init(h.env)()
    expect(h.rendered[0]).toEqual([
      expect.objectContaining({ platform: 'nip05', identity: 'alice@divine.video', verified: false }),
      expect.objectContaining({ platform: 'github', identity: 'octocat', verified: true }),
    ])
  })
})

describe('verification-link page: asking a relay for events', () => {
  afterEach(() => { vi.useRealTimers() })

  function loadFetchRelayEvents() {
    const { html } = pageScript()
    const source = section(html, 'function fetchRelayEvents(', '\n    // NIP-01:')
    return new Function('WebSocket', `${source}\nreturn fetchRelayEvents;`)
  }

  it('gives up cleanly, with no timer left to fire, when the socket can\'t be opened', async () => {
    vi.useFakeTimers()
    const Throws = function () { throw new Error('blocked') } as unknown as typeof WebSocket
    const fetchEvents = loadFetchRelayEvents()(Throws)
    await expect(fetchEvents('wss://relay.example', PUBKEY)).rejects.toThrow('blocked')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops waiting when the relay hangs up without answering', async () => {
    vi.useFakeTimers()
    let socket: { onclose?: () => void, close: () => void, send: () => void } | undefined
    const Hangs = function (this: unknown) { socket = { close: () => {}, send: () => {} }; return socket } as unknown as typeof WebSocket
    const fetchEvents = loadFetchRelayEvents()(Hangs)
    const result = fetchEvents('wss://relay.example', PUBKEY)
    socket!.onclose!()
    await expect(result).rejects.toThrow('ws closed')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops waiting when the relay refuses the subscription with CLOSED', async () => {
    vi.useFakeTimers()
    let subId = ''
    let closed = false
    let socket: { onopen?: () => void, onmessage?: (m: { data: string }) => void, close: () => void, send: (raw: string) => void } | undefined
    const Refuses = function (this: unknown) {
      socket = {
        close: () => { closed = true },
        send: (raw: string) => { const msg = JSON.parse(raw); if (msg[0] === 'REQ') subId = msg[1] },
      }
      return socket
    } as unknown as typeof WebSocket
    const fetchEvents = loadFetchRelayEvents()(Refuses)
    const result = fetchEvents('wss://relay.example', PUBKEY)
    socket!.onopen!()
    socket!.onmessage!({ data: JSON.stringify(['CLOSED', subId, 'blocked']) })
    await expect(result).rejects.toThrow('refused')
    expect(closed).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('verification-link page: profile header', () => {
  function loadRenderProfile() {
    const { html } = pageScript()
    const source = section(html, 'function renderProfile(', '\n    // Render other verified identities')
    return new Function('document', 'NPUB', 'esc', 'tryParseJSON', `${source}\nreturn renderProfile;`)
  }

  it('renders a profile whose name, picture and NIP-05 are not text, without failing', () => {
    const header = { innerHTML: '', style: { display: '' }, classList: { remove: () => {} }, querySelector: () => null }
    const document = {
      getElementById: () => header,
      querySelector: () => null,
      createElement: () => ({ setAttribute: () => {} }),
      head: { appendChild: () => {} },
    }
    const esc = (s: unknown) => String(s ?? '')
    const tryParseJSON = (s: string) => JSON.parse(s)
    const renderProfile = loadRenderProfile()(document, 'npub1test', esc, tryParseJSON)
    renderProfile({ kind: 0, tags: [], content: JSON.stringify({ name: { first: 'A' }, picture: 5, nip05: 42 }) })
    expect(header.style.display).toBe('flex')
    expect(header.innerHTML).toContain('npub1test')
    expect(header.innerHTML).not.toContain('42')
  })
})

describe('verification-link page: values placed in links and images', () => {
  // A stand-in for a browser element: like a real one, reading innerHTML back
  // from textContent escapes &, < and > (and no-break spaces) but not quotes.
  function fakeElement() {
    let text = ''
    return {
      set textContent(v: string) { text = String(v) },
      get innerHTML() { return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\u00a0/g, '&nbsp;') },
    }
  }

  function pageFunctions() {
    const { html } = pageScript()
    const esc = section(html, 'function esc(s) {', '\n    function proofUrl(')
    const renderOther = section(html, 'function renderOtherIdentities(', '\n    // The linked accounts on an event')
    const renderProfile = section(html, 'function renderProfile(', '\n    // Render other verified identities')
    return { esc, renderOther, renderProfile }
  }

  // Every attribute value in the output is one quoted string: a value with a
  // quote in it is escaped, so it can't end the attribute early.
  function attributes(markup: string) {
    return [...markup.matchAll(/\s([a-z-]+)=("[^"]*"|'[^']*')/g)].map(m => [m[1], m[2]])
  }

  it('keeps a proof link with quotes in it inside its href', () => {
    const { esc, renderOther } = pageFunctions()
    const list = { innerHTML: '', style: { display: '' } }
    const document = { createElement: fakeElement, getElementById: () => list }
    const render = new Function('document', 'PLATFORM_LABELS', 'CURRENT_PLATFORM', 'CURRENT_IDENTITY', 'platformIconHtml',
      `${esc}\n${renderOther}\nreturn renderOtherIdentities;`)(document, { github: 'GitHub' }, 'github', 'octocat', () => '')
    render([{ platform: 'github', identity: 'someone', verified: true, _proofUrl: 'https://gist.github.com/someone/x" data-extra="1' }])
    const hrefs = attributes(list.innerHTML).filter(([name]) => name === 'href')
    expect(hrefs).toEqual([['href', '"https://gist.github.com/someone/x&quot; data-extra=&quot;1"']])
    expect(list.innerHTML).not.toContain('data-extra="1"')
  })

  it('keeps a picture and profile link with quotes in them inside their attributes', () => {
    const { esc, renderProfile } = pageFunctions()
    const header = { innerHTML: '', style: { display: '' }, classList: { remove: () => {} }, querySelector: () => null }
    const document = {
      createElement: fakeElement,
      getElementById: () => header,
      querySelector: () => ({ setAttribute: () => {} }),
      head: { appendChild: () => {} },
    }
    const render = new Function('document', 'NPUB', 'tryParseJSON', `${esc}\n${renderProfile}\nreturn renderProfile;`)(
      document, 'npub1test', (s: string) => JSON.parse(s))
    render({ kind: 0, tags: [], content: JSON.stringify({ name: 'Alice', picture: 'https://img.example/a.png" data-extra="1', nip05: `x'y"z@divine.video` }) })
    expect(header.innerHTML).not.toContain('data-extra="1"')
    const src = attributes(header.innerHTML).find(([name]) => name === 'src')
    expect(src).toEqual(['src', '"https://img.example/a.png&quot; data-extra=&quot;1"'])
    const profileLink = attributes(header.innerHTML).find(([name]) => name === 'href')
    expect(profileLink).toEqual(['href', '"https://x&#39;y&quot;z.divine.video"'])
  })
})

describe('verification-link page: scripts', () => {
  it('loads no script from another site', () => {
    const { html } = pageScript()
    expect(html).not.toContain('esm.sh')
    expect(html).not.toMatch(/<script[^>]*\ssrc=/)
    expect(html).not.toMatch(/\bimport\(/)
  })
})
