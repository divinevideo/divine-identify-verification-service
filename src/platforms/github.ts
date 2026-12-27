// ABOUTME: GitHub proof-post verifier: reads the gist and checks it for the
// ABOUTME: claimant's npub, via the JSON API when credentialed and the CDN otherwise.
import { discardBody, fetchFromPlatform, isUnanswered, PLATFORM_REQUEST_TIMEOUT_MS, readJson, readText, throwIfUnanswered, type PlatformVerifier } from './base'

// Unauthenticated api.github.com allows 60 calls/hour per IP, and a Worker's
// egress addresses are shared across the whole Cloudflare edge — so that budget
// gets spent by strangers and every verification returns 403. The gist CDN
// carries no API rate limit, and GitHub enforces the owner in the path: the
// same gist id under a different username is a 404. That gives us both facts
// this check needs without depending on a credential.
const RAW_HOST = 'https://gist.githubusercontent.com'
const API_HOST = 'https://api.github.com'

// The API "would not answer" when the platform didn't answer at all, or when it
// refused our credential (401, or 403 once the shared rate budget is spent).
// These fall through to the CDN rather than being reported to the user as
// though their proof had been rejected.
function apiUnavailable(status: number): boolean {
  return isUnanswered(status) || status === 401 || status === 403
}

export class GitHubVerifier implements PlatformVerifier {
  readonly name = 'github'
  readonly label = 'GitHub'
  private token?: string

  constructor(token?: string) {
    this.token = token
  }

  async verify(identity: string, proof: string, npub: string): Promise<{ verified: boolean; error?: string }> {
    // The API is preferred when it will answer: it searches every file in the
    // gist, where the CDN's /raw serves only the first one.
    if (this.token) {
      const viaApi = await this.verifyViaApi(identity, proof, npub)
      if (viaApi) return viaApi
    }
    return this.verifyViaRaw(identity, proof, npub)
  }

  // Returns null when the API declined to answer, so the caller can fall back.
  private async verifyViaApi(
    identity: string,
    proof: string,
    npub: string,
  ): Promise<{ verified: boolean; error?: string } | null> {
    let response: Response
    try {
      response = await fetch(`${API_HOST}/gists/${encodeURIComponent(proof)}`, {
        headers: {
          'Accept': 'application/vnd.github.v3+json',
          'User-Agent': 'divine-identity-verification-service',
          'Authorization': `token ${this.token}`,
        },
        signal: AbortSignal.timeout(PLATFORM_REQUEST_TIMEOUT_MS),
      })
    } catch {
      return null
    }

    if (response.status === 404) {
      return { verified: false, error: 'Gist not found' }
    }
    if (apiUnavailable(response.status)) {
      await discardBody(response)
      return null
    }
    if (!response.ok) {
      return { verified: false, error: `GitHub API error: ${response.status}` }
    }

    // An answer that stops arriving is the API not answering too: carry on with the public copy.
    let raw: unknown
    try {
      raw = await readJson<unknown>(response, this.label)
    } catch {
      return null
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const gist = raw as { owner?: unknown; files?: unknown }
    const rawOwner = gist.owner
    const login = rawOwner && typeof rawOwner === 'object' && !Array.isArray(rawOwner)
      ? (rawOwner as { login?: unknown }).login
      : undefined

    if (typeof login !== 'string' || login.toLowerCase() !== identity.toLowerCase()) {
      return { verified: false, error: 'Gist owner does not match claimed identity' }
    }

    const files = gist.files && typeof gist.files === 'object' && !Array.isArray(gist.files)
      ? Object.values(gist.files as Record<string, unknown>)
      : []
    for (const file of files) {
      const content = file && typeof file === 'object' && !Array.isArray(file)
        ? (file as { content?: unknown }).content
        : undefined
      if (typeof content === 'string' && content.includes(npub)) {
        return { verified: true }
      }
    }

    return { verified: false, error: 'npub not found in gist content' }
  }

  private async verifyViaRaw(
    identity: string,
    proof: string,
    npub: string,
  ): Promise<{ verified: boolean; error?: string }> {
    // The username in this path is load-bearing: GitHub serves a gist only
    // under its actual owner, so a 200 here *is* the ownership check. Both
    // segments are encoded because both are user input.
    const url = `${RAW_HOST}/${encodeURIComponent(identity)}/${encodeURIComponent(proof)}/raw`

    // A transport failure is an outage, not a verdict about the proof, so it
    // throws and takes the service layer's "couldn't be checked right now"
    // path: a network blip is never cached as though the gist had been rejected.
    const response = await fetchFromPlatform(this.label, url, {
      headers: { 'User-Agent': 'divine-identity-verification-service' },
    })

    if (response.status === 404) {
      return { verified: false, error: 'Gist not found for that account — check the owner and the gist ID' }
    }
    throwIfUnanswered(response, this.label)
    if (!response.ok) {
      return { verified: false, error: `GitHub error: ${response.status}` }
    }

    const { text: content, truncated } = await readText(response, this.label)
    if (content.includes(npub)) {
      return { verified: true }
    }

    return {
      verified: false,
      error:
        'npub not found in gist content. Without an API token only the first file of a gist is read, so put your npub in the first file.' +
        (truncated ? ' Only the first 1 MB of that file is read, so put it near the start.' : ''),
    }
  }
}
