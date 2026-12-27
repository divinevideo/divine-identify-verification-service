import { fetchFromPlatform, readJson, throwIfUnanswered, type PlatformVerifier } from './base'

export class TwitterVerifier implements PlatformVerifier {
  readonly name = 'twitter'
  readonly label = 'Twitter / X'

  async verify(identity: string, proof: string, npub: string): Promise<{ verified: boolean; error?: string }> {
    // Use Twitter's oEmbed endpoint which is publicly accessible
    const tweetUrl = `https://x.com/${identity}/status/${proof}`
    const oembedUrl = `https://publish.twitter.com/oembed?url=${encodeURIComponent(tweetUrl)}&omit_script=true`

    const response = await fetchFromPlatform(this.label, oembedUrl, {
      headers: { 'User-Agent': 'divine-identity-verification-service' },
    })

    if (response.status === 404) {
      return { verified: false, error: 'Tweet not found' }
    }
    throwIfUnanswered(response, this.label)
    if (!response.ok) {
      return { verified: false, error: `Twitter oEmbed error: ${response.status}` }
    }

    const raw = await readJson<unknown>(response, this.label)
    if (raw === undefined) {
      return { verified: false, error: 'Invalid JSON response from Twitter oEmbed' }
    }
    const data = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? raw as { html?: unknown; author_url?: unknown }
      : null

    // Verify the tweet author matches the claimed identity (mandatory check)
    if (typeof data?.author_url !== 'string' || !data.author_url) {
      return { verified: false, error: 'Unable to verify tweet author' }
    }
    const authorMatch = data.author_url.match(/(?:twitter|x)\.com\/(\w+)/)
    if (!authorMatch) {
      return { verified: false, error: 'Unable to parse tweet author URL' }
    }
    if (authorMatch[1].toLowerCase() !== identity.toLowerCase()) {
      return { verified: false, error: 'Tweet author does not match claimed identity' }
    }

    // Check the HTML content for the npub
    if (typeof data.html === 'string' && data.html.includes(npub)) {
      return { verified: true }
    }

    return { verified: false, error: 'npub not found in tweet content' }
  }
}
