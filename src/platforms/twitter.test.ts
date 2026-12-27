import { describe, it, expect, vi, beforeEach } from 'vitest'
import { TwitterVerifier } from './twitter'
import { PlatformUnavailableError } from './base'

describe('TwitterVerifier', () => {
  const verifier = new TwitterVerifier()
  const npub = 'npub10elfcs4fr0l0r8af98jlmgdh9c8tcxjvz9qkw038js35mp4dma8qzvjptg'
  const tweetId = '1234567890123456789'

  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('returns verified when npub is found in tweet html from the claimed author', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
      author_url: 'https://twitter.com/alice',
      html: `<blockquote><p>Verifying ${npub}</p></blockquote>`,
    })))

    const result = await verifier.verify('alice', tweetId, npub)
    expect(result).toEqual({ verified: true })
  })

  it('rejects a tweet written by another author', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
      author_url: 'https://x.com/bob',
      html: `<p>${npub}</p>`,
    })))

    const result = await verifier.verify('alice', tweetId, npub)
    expect(result).toEqual({ verified: false, error: 'Tweet author does not match claimed identity' })
  })

  it('rejects a tweet that does not contain the npub', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
      author_url: 'https://x.com/alice',
      html: '<p>just a tweet</p>',
    })))

    const result = await verifier.verify('alice', tweetId, npub)
    expect(result).toEqual({ verified: false, error: 'npub not found in tweet content' })
  })

  it('throws on upstream 503 so the service reports temporarily unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 503 })))

    await expect(verifier.verify('alice', tweetId, npub)).rejects.toBeInstanceOf(PlatformUnavailableError)
  })

  // An answer that is not shaped like a Twitter oEmbed object is a rejection
  // of this proof, not an outage: it must return a result, never throw.
  describe('an answer that is not shaped like a Twitter oEmbed object', () => {
    const badAuthorAnswers: Array<[string, unknown]> = [
      ['is null', null],
      ['is an empty list', []],
      ['is an empty object', {}],
      ['is text', 'x'],
      ['is a number', 5],
      ['has a null author_url', { author_url: null, html: `<p>${npub}</p>` }],
      ['has an author_url that is not text', { author_url: 42, html: `<p>${npub}</p>` }],
      ['has an author_url that is a list', { author_url: ['https://x.com/alice'], html: `<p>${npub}</p>` }],
    ]

    it.each(badAuthorAnswers)('rejects the proof when the answer %s', async (_name, answer) => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(answer)))

      const result = await verifier.verify('alice', tweetId, npub)
      expect(result).toEqual({ verified: false, error: 'Unable to verify tweet author' })
    })

    it.each([
      ['a number', 12345],
      ['a list containing the npub', [npub]],
      ['an object', { text: npub }],
    ])('rejects the proof when html is %s', async (_name, html) => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
        author_url: 'https://x.com/alice',
        html,
      })))

      const result = await verifier.verify('alice', tweetId, npub)
      expect(result).toEqual({ verified: false, error: 'npub not found in tweet content' })
    })
  })
})
