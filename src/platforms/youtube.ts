import { fetchFromPlatform, PlatformUnavailableError, readJson, throwIfUnanswered, type PlatformVerifier } from './base'
import { parseYouTubeIdentity } from '../utils/youtube-identity'
import { lookUpYouTubeHandle } from './youtube-handle'

// The 403 reasons Google's core API error reference (youtube/v3/docs/core_errors)
// gives for a used-up quota, rate or usage limit. They say nothing about the
// proof, so the check couldn't be done (#108). A missing or private video is a
// 200 with no items, so any other 403 (an API key problem, for one) stays a
// refusal. Taken from the reference; not yet seen in a live answer.
const ALLOWANCE_REASONS = new Set([
  'quotaExceeded', 'rateLimitExceeded', 'rateLimitExceededUnreg',
  'dailyLimitExceeded', 'dailyLimitExceededUnreg',
  'userRateLimitExceeded', 'userRateLimitExceededUnreg',
  'limitExceeded', 'servingLimitExceeded', 'concurrentLimitExceeded',
  'variableTermLimitExceeded', 'variableTermExpiredDailyExceeded',
])

/** The allowance reason a 403 from Google's API gives, if it gives one. */
async function allowanceReason(response: Response, label: string): Promise<string | undefined> {
  const body = await readJson<{ error?: { errors?: unknown } }>(response, label)
  const errors = body?.error?.errors
  if (!Array.isArray(errors)) return undefined
  for (const entry of errors) {
    const reason = (entry as { reason?: unknown } | null)?.reason
    if (typeof reason === 'string' && ALLOWANCE_REASONS.has(reason)) return reason
  }
  return undefined
}

export class YouTubeVerifier implements PlatformVerifier {
  readonly name = 'youtube'
  readonly label = 'YouTube'
  private apiKey?: string
  private cache?: KVNamespace

  constructor(apiKey?: string, cache?: KVNamespace) {
    this.apiKey = apiKey
    this.cache = cache
  }

  async verify(identity: string, proof: string, npub: string): Promise<{ verified: boolean; error?: string }> {
    // Validate video ID format (11 chars, alphanumeric + - _)
    if (!/^[a-zA-Z0-9_-]{11}$/.test(proof)) {
      return { verified: false, error: 'Invalid YouTube video ID format' }
    }

    // Only a channel id or a handle names a channel; anything else is refused before YouTube is asked.
    const parsed = parseYouTubeIdentity(identity)
    if (!parsed) {
      return {
        verified: false,
        error: "Invalid YouTube channel. Use the channel's @handle or its channel ID (UC followed by 22 characters).",
      }
    }

    if (!this.apiKey) {
      return { verified: false, error: 'YouTube API key not configured' }
    }

    const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${encodeURIComponent(proof)}&key=${encodeURIComponent(this.apiKey)}`

    const response = await fetchFromPlatform(this.label, url, {
      headers: { 'Accept': 'application/json' },
    })

    throwIfUnanswered(response, this.label)
    if (response.status === 403) {
      // The reason is one of ALLOWANCE_REASONS, never Google's free text, so the message stays fixed.
      const reason = await allowanceReason(response, this.label)
      if (reason) throw new PlatformUnavailableError(`${this.label} answered 403 (${reason})`)
    }
    if (!response.ok) {
      return { verified: false, error: `YouTube API error: ${response.status}` }
    }

    const raw = await readJson<unknown>(response, this.label)
    if (raw === undefined) {
      return { verified: false, error: 'Invalid JSON response from YouTube API' }
    }
    const items = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as { items?: unknown }).items
      : undefined
    if (!Array.isArray(items) || items.length === 0) {
      return { verified: false, error: 'Video not found' }
    }

    const first = items[0]
    const rawSnippet = first && typeof first === 'object' && !Array.isArray(first)
      ? (first as { snippet?: unknown }).snippet
      : undefined
    const snippet = rawSnippet && typeof rawSnippet === 'object' && !Array.isArray(rawSnippet)
      ? rawSnippet as { channelId?: unknown; description?: unknown }
      : null
    if (!snippet) {
      return { verified: false, error: 'Video snippet not available' }
    }

    const channelId = typeof snippet.channelId === 'string' ? snippet.channelId : ''
    if (!channelId) {
      return { verified: false, error: 'Unable to determine video channel' }
    }

    const MISMATCH = 'Video channel does not match claimed identity'
    if (parsed.kind === 'channel' && channelId !== parsed.channelId) {
      return { verified: false, error: MISMATCH }
    }

    // The handle is resolved only after the npub is found: a claim whose video
    // doesn't carry the npub then costs one API quota unit (the video fetch), not two.
    const description = typeof snippet.description === 'string' ? snippet.description : ''
    if (!description.includes(npub)) {
      return { verified: false, error: 'npub not found in video description' }
    }
    if (parsed.kind === 'channel') {
      return { verified: true }
    }

    const lookup = await lookUpYouTubeHandle({ CACHE_KV: this.cache, YOUTUBE_API_KEY: this.apiKey }, parsed.handle)
    if (lookup === null) {
      throw new PlatformUnavailableError("YouTube handle lookup didn't answer")
    }
    if ('notFound' in lookup) {
      return { verified: false, error: 'YouTube handle not found' }
    }
    return lookup.channelId === channelId ? { verified: true } : { verified: false, error: MISMATCH }
  }
}
