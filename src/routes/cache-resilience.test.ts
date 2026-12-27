// ABOUTME: Unreadable cache entries count as nothing remembered so the live check runs,
// ABOUTME: and a failed NIP-05 cache save logs the error kind without changing or breaking the answer.
import { afterEach, describe, expect, it, vi } from 'vitest'
import worker from '../index'
import type { Bindings } from '../types'
import { hexToNpub } from '../utils/npub'

const PUBKEY = 'ab'.repeat(32)
const NPUB = hexToNpub(PUBKEY)
const MESSAGE_ID = '99887766554433221'
const OTHER_MESSAGE_ID = '99887766554433222'

function createEnv(opts: { failGet?: boolean; failPut?: boolean } = {}) {
  const store = new Map<string, string>()
  const kv = {
    get: vi.fn(async (key: string) => {
      if (opts.failGet) throw new Error(`KV GET failed for ${key}`)
      return store.get(key) ?? null
    }),
    put: vi.fn(async (key: string, value: string) => {
      if (opts.failPut) throw new Error(`KV PUT failed for ${key}`)
      store.set(key, value)
    }),
  }
  const rateLimit = { get: vi.fn(async () => null), put: vi.fn(async () => {}) }
  const env = {
    CACHE_KV: kv,
    RATE_LIMIT_KV: rateLimit,
    DISCORD_BOT_TOKEN: 'synthetic-bot-token',
    DISCORD_VERIFY_CHANNEL_ID: '1234567890123456',
  } as unknown as Bindings
  return { env, kv, store }
}

function discordPostedMyNpub() {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    id: MESSAGE_ID,
    content: `Verifying: ${NPUB}`,
    author: { id: '111222333', username: 'synthetic', global_name: null },
    channel_id: '1234567890123456',
  })))
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('unreadable verification cache', () => {
  it('still verifies a single claim when reading the cache fails, without logging the pubkey', async () => {
    const { env } = createEnv({ failGet: true })
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {})
    discordPostedMyNpub()

    const response = await worker.fetch(new Request('https://example.com/verify/single', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'discord', identity: 'synthetic', proof: MESSAGE_ID, pubkey: PUBKEY }),
    }), env)

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ verified: true, cached: false })
    expect(logError).toHaveBeenCalled()
    expect(JSON.stringify(logError.mock.calls)).not.toContain(PUBKEY)
  })

  it('does not fail a batch when reading the cache fails', async () => {
    const { env } = createEnv({ failGet: true })
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {})
    discordPostedMyNpub()

    const response = await worker.fetch(new Request('https://example.com/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        claims: [
          { platform: 'discord', identity: 'synthetic', proof: MESSAGE_ID, pubkey: PUBKEY },
          { platform: 'discord', identity: 'synthetic', proof: OTHER_MESSAGE_ID, pubkey: PUBKEY },
        ],
      }),
    }), env)

    expect(response.status).toBe(200)
    const { results } = await response.json() as { results: Array<Record<string, unknown>> }
    expect(results).toHaveLength(2)
    expect(results.every(r => r.verified === true)).toBe(true)
    expect(logError).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(logError.mock.calls)).not.toContain(PUBKEY)
  })
})

describe('NIP-05 cache read and save failures', () => {
  const nip05Request = () =>
    new Request(`https://example.com/nip05/verify?name=alice@example.com&pubkey=${PUBKEY}`)

  it('still runs the NIP-05 check when reading the cache fails', async () => {
    const { env } = createEnv({ failGet: true })
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ names: { alice: PUBKEY } })))

    const response = await worker.fetch(nip05Request(), env)

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ verified: true, cached: false, name: 'alice', domain: 'example.com' })
    expect(logError).toHaveBeenCalled()
    expect(JSON.stringify(logError.mock.calls)).not.toContain(PUBKEY)
  })

  it('still returns verified: true when saving the NIP-05 result fails, without retrying a second save', async () => {
    const { env, kv } = createEnv({ failPut: true })
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ names: { alice: PUBKEY } })))

    const response = await worker.fetch(nip05Request(), env)

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ verified: true, cached: false })
    expect(kv.put).toHaveBeenCalledTimes(1)
    expect(logError).toHaveBeenCalledWith('Saving the nip05 result failed:', 'Error')
    expect(JSON.stringify(logError.mock.calls)).not.toContain(PUBKEY)
    expect(JSON.stringify(logError.mock.calls)).not.toContain('alice@example.com')
  })

  it('still returns the HTTP error answer when saving the NIP-05 result fails', async () => {
    const { env, kv } = createEnv({ failPut: true })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 503 })))

    const response = await worker.fetch(nip05Request(), env)

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ verified: false, error: 'NIP-05 fetch failed: HTTP 503', cached: false })
    expect(kv.put).toHaveBeenCalledTimes(1)
  })

  it('still returns the invalid-response answer when saving the NIP-05 result fails', async () => {
    const { env, kv } = createEnv({ failPut: true })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ notNames: {} })))

    const response = await worker.fetch(nip05Request(), env)

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ verified: false, error: 'Invalid NIP-05 response: missing names object', cached: false })
    expect(kv.put).toHaveBeenCalledTimes(1)
  })

  it('still returns the network error answer when saving the NIP-05 result fails', async () => {
    const { env, kv } = createEnv({ failPut: true })
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network timeout') }))

    const response = await worker.fetch(nip05Request(), env)

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ verified: false, error: 'network timeout', cached: false })
    expect(kv.put).toHaveBeenCalledTimes(1)
    expect(logError).toHaveBeenCalledWith('Saving the nip05 result failed:', 'Error')
  })
})
