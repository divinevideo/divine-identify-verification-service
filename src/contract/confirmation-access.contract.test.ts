// ABOUTME: Pins GET /auth/confirmation-access as the Divine app reads it: a NIP-98 signed ask
// ABOUTME: about the signer's own account, answered {"access":"yes"|"no"|"unavailable"}.
import { describe, expect, it } from 'vitest'
import { schnorr } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/curves/utils.js'
import { adapter } from './adapter'
import { call, BASE_URL, type TargetEnv } from './harness'

const target = adapter.target
const PATH = '/auth/confirmation-access'
// A documentation address (RFC 5737), as the cf-connecting-ip header carries the client's.
const CLIENT_IP = '192.0.2.1'

// A really signed NIP-98 event, built the way the app builds one: u is the full URL, method GET.
async function nip98(secretKey: Uint8Array, url = `${BASE_URL}${PATH}`, method = 'GET') {
  const pubkey = bytesToHex(schnorr.getPublicKey(secretKey))
  const createdAt = Math.floor(Date.now() / 1000)
  const tags = [['u', url], ['method', method]]
  const id = bytesToHex(new Uint8Array(await crypto.subtle.digest(
    'SHA-256', new TextEncoder().encode(JSON.stringify([0, pubkey, createdAt, 27235, tags, ''])),
  )))
  const sig = bytesToHex(schnorr.sign(hexToBytes(id), secretKey))
  return 'Nostr ' + btoa(JSON.stringify({ id, pubkey, created_at: createdAt, kind: 27235, tags, content: '', sig }))
}

const pubkeyOf = (secretKey: Uint8Array) => bytesToHex(schnorr.getPublicKey(secretKey))

function ask(env: TargetEnv, authorization?: string, path = PATH) {
  const headers: Record<string, string> = { 'cf-connecting-ip': CLIENT_IP }
  if (authorization !== undefined) headers.Authorization = authorization
  return call(target, 'GET', path, undefined, env, headers)
}

// The app reads `access` only from a 200 and treats every other answer as unknown,
// so a refusal must never carry one.
async function expectNoAnswer(res: Response) {
  expect(res.status).not.toBe(200)
  // A refusal need not be JSON; only a JSON object could carry `access`.
  let body: unknown
  try { body = JSON.parse(await res.text()) } catch { return }
  if (body && typeof body === 'object') expect(body).not.toHaveProperty('access')
}

describe('GET /auth/confirmation-access (unreleased mobile PR)', () => {
  it("answers yes for a tester's own signed ask", async () => {
    const key = schnorr.utils.randomSecretKey()
    const { env } = adapter.env({ CONFIRMATION_TESTERS: pubkeyOf(key) })
    const res = await ask(env, await nip98(key))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ access: 'yes' })
  })

  it('adds signin_requires for a listed account and keeps access as shipped apps read it', async () => {
    const key = schnorr.utils.randomSecretKey()
    const { env } = adapter.env({ CONFIRMATION_TESTERS: pubkeyOf(key), CONFIRMATION_REQUIRED: pubkeyOf(key) })
    const res = await ask(env, await nip98(key))
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    // Today's apps read only `access`; the extra field must not change it.
    expect(body.access).toBe('yes')
    expect(body.signin_requires).toBe('confirmation')
    expect(Object.keys(body).sort()).toEqual(['access', 'signin_requires'])
  })

  it('leaves signin_requires out for an account that is not listed', async () => {
    const key = schnorr.utils.randomSecretKey()
    const { env } = adapter.env({ CONFIRMATION_TESTERS: pubkeyOf(key) })
    const body = await (await ask(env, await nip98(key))).json()
    expect(body).not.toHaveProperty('signin_requires')
  })

  it('answers unavailable, not no, when access cannot be checked', async () => {
    // No outside access service is configured, and the signer is not a tester.
    const { env } = adapter.env({})
    const res = await ask(env, await nip98(schnorr.utils.randomSecretKey()))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ access: 'unavailable' })
  })

  it('answers about the signer only, whatever the query names', async () => {
    const tester = schnorr.utils.randomSecretKey()
    const { env } = adapter.env({ CONFIRMATION_TESTERS: pubkeyOf(tester) })
    const path = `${PATH}?pubkey=${pubkeyOf(tester)}`
    const res = await ask(env, await nip98(schnorr.utils.randomSecretKey(), `${BASE_URL}${path}`), path)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ access: 'unavailable' })
  })

  it('gives no answer without a valid signature for this URL and GET', async () => {
    const key = schnorr.utils.randomSecretKey()
    const { env } = adapter.env({ CONFIRMATION_TESTERS: pubkeyOf(key) })
    await expectNoAnswer(await ask(env))
    await expectNoAnswer(await ask(env, await nip98(key, `${BASE_URL}/auth/oauth/revoke`)))
    await expectNoAnswer(await ask(env, await nip98(key, `${BASE_URL}${PATH}`, 'POST')))
  })

  it('gives no answer once its IP limit is spent', async () => {
    const key = schnorr.utils.randomSecretKey()
    const { env } = adapter.env({ CONFIRMATION_TESTERS: pubkeyOf(key) })
    await adapter.exhaustRateLimit(env, 'access', CLIENT_IP)
    await expectNoAnswer(await ask(env, await nip98(key)))
  })
})
