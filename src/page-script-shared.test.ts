import { describe, expect, it } from 'vitest'
import { bech32, hex } from '@scure/base'
import worker from './index'
import { SHARED_PAGE_SCRIPT } from './page-script-shared'

const PUBKEY = 'ab'.repeat(32)
const page = async (path: string) => (await worker.fetch(new Request(`https://verifier.divine.video${path}`), {} as never)).text()
const load = () => new Function('document', `${SHARED_PAGE_SCRIPT}\nreturn { DIVINE_RELAY, PROFILE_RELAYS, npubToHex, setStatus, clearStatus };`)({ getElementById: () => null })

describe('the helpers both pages share', () => {
  const VALID_NPUB = bech32.encode('npub', bech32.toWords(hex.decode(PUBKEY)))
  const BAD_MSG = "That doesn't look like a complete npub. Check it and try again."

  it('decode an npub to its hex public key', () => {
    expect(load().npubToHex(VALID_NPUB)).toBe(PUBKEY)
    expect(load().npubToHex(VALID_NPUB.toUpperCase())).toBe(PUBKEY)
  })

  it('rejects a truncated, bad-checksum, wrong-length, mixed-case, or wrong-prefix npub', () => {
    const { npubToHex } = load()
    const flipped = VALID_NPUB.slice(0, -1) + (VALID_NPUB.endsWith('q') ? 'p' : 'q')
    const shortPayload = bech32.encode('npub', bech32.toWords(new Uint8Array(16)))
    const longPayload = bech32.encode('npub', bech32.toWords(new Uint8Array(33)))
    const wrongPrefix = bech32.encode('nsec', bech32.toWords(hex.decode(PUBKEY)))
    const mixedCase = 'Npub' + VALID_NPUB.slice(4)

    for (const bad of ['npub1qq', 'npub1', flipped, shortPayload, longPayload, wrongPrefix, mixedCase, 'not-an-npub']) {
      expect(() => npubToHex(bad), bad).toThrow(BAD_MSG)
    }
  })

  it('ignores a malformed npub query hint on the main page instead of crashing or setting an empty key', async () => {
    const html = await page('/')
    const fnStart = html.indexOf('function extractHexFromText(')
    const fnEnd = html.indexOf('function applyLoginQueryHint()')
    expect(fnStart).toBeGreaterThan(-1)
    expect(fnEnd).toBeGreaterThan(fnStart)
    const { inferLoginQueryPubkey } = new Function(
      'document',
      `${SHARED_PAGE_SCRIPT}\n${html.slice(fnStart, fnEnd)}\nreturn { inferLoginQueryPubkey };`,
    )({ getElementById: () => null })

    expect(inferLoginQueryPubkey(new URLSearchParams('npub=npub1qq'))).toBeNull()
    expect(inferLoginQueryPubkey(new URLSearchParams(`npub=npub1qq&pubkey=${PUBKEY}`))).toBe(PUBKEY)
    expect(inferLoginQueryPubkey(new URLSearchParams(`npub=${VALID_NPUB}`))).toBe(PUBKEY)
  })

  it('read Divine\'s relay first', () => {
    const { DIVINE_RELAY, PROFILE_RELAYS } = load()
    expect(PROFILE_RELAYS).toEqual(['wss://relay.divine.video', 'wss://relay.damus.io', 'wss://relay.primal.net'])
    expect(DIVINE_RELAY).toBe(PROFILE_RELAYS[0])
  })
  it.each(['/', '/lookup'])('are on %s exactly once', async (path) => {
    const html = await page(path)
    expect(html.split(SHARED_PAGE_SCRIPT).length - 1).toBe(1)
    expect(html.split('function npubToHex(').length - 1).toBe(1)
  })
})
