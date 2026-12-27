import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Bindings } from '../types'
import { handleInstagramCallback, startInstagramOAuth } from './instagram'
import platforms from '../routes/platforms'

function setup() {
  const records = new Map<string, string>()
  const env = {
    INSTAGRAM_CLIENT_ID: 'client', INSTAGRAM_CLIENT_SECRET: 'secret',
    INSTAGRAM_OAUTH_ENABLED: 'true', OAUTH_REDIRECT_BASE: 'https://verify.example',
    SIGNIN_CONFIRMATION: 'required', CONFIRMATION_GATE: 'on',
    CACHE_KV: {
      get: async (key: string) => records.get(key),
      put: async (key: string, value: string) => records.set(key, value),
      delete: async (key: string) => records.delete(key),
    },
  } as unknown as Bindings
  return { records, env }
}

async function start(env: Bindings) {
  const response = await startInstagramOAuth(env, 'ab'.repeat(32), 'https://verify.example/', 'a'.repeat(43))
  const url = new URL(response.headers.get('location')!)
  expect(url.searchParams.get('scope')).toBe('instagram_business_basic')
  expect(url.searchParams.get('redirect_uri')).toBe('https://verify.example/auth/instagram/callback')
  return url.searchParams.get('state')!
}

describe('Instagram account verification', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('advertises only configured sign-in and honors the subscription and shutdown switches', async () => {
    const { env } = setup()
    const info = async () => (await (await platforms.request('/', {}, env)).json() as {platforms: Record<string, unknown>}).platforms.instagram
    expect(await info()).toMatchObject({ oauth: true, proof_post: false, signin_requires: 'confirmation' })
    env.SIGNIN_LINKS_OFF = 'instagram'
    expect(await info()).toBeUndefined()
    env.SIGNIN_LINKS_OFF = ''
    env.INSTAGRAM_OAUTH_ENABLED = 'false'
    expect(await info()).toBeUndefined()
  })

  it('holds a read-only link for signed confirmation without saving tokens or publishing', async () => {
    const { env, records } = setup()
    const id = await start(env)
    const request = vi.fn().mockResolvedValueOnce(Response.json({ data: [{ access_token: 'temporary' }] }))
      .mockResolvedValueOnce(Response.json({ id: '12345', username: 'example' }))
    vi.stubGlobal('fetch', request)
    expect(await handleInstagramCallback(env, 'code', id)).toMatchObject({
      success: true, identity: 'example', confirmCode: expect.any(String),
    })
    expect(records.size).toBe(1)
    expect([...records.values()][0]).toContain('"account_id":"12345"')
    expect([...records.values()][0]).not.toContain('temporary')
    expect([...records.keys()][0]).not.toContain('oauth_verified')
    expect((await handleInstagramCallback(env, 'code', id)).success).toBe(false)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('requires a provider ID and rejects a sign-in disabled during consent', async () => {
    const { env, records } = setup()
    const request = vi.fn().mockResolvedValueOnce(Response.json({ access_token: 'temporary' }))
      .mockResolvedValueOnce(Response.json({ username: 'example' }))
    vi.stubGlobal('fetch', request)
    expect((await handleInstagramCallback(env, 'code', await start(env))).success).toBe(false)
    const id = await start(env)
    env.SIGNIN_LINKS_OFF = 'instagram'
    expect((await handleInstagramCallback(env, 'code', id)).success).toBe(false)
    expect(request).toHaveBeenCalledTimes(2)
    expect(records.size).toBe(0)
  })
})
