import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import type { Context } from 'hono'
import type { Bindings, OAuthPlatform, SignInCallbackResult } from '../types'
import { isValidHexPubkey, isValidIdentity, normalizePubkey } from '../utils/validation'
import { checkRateLimit, RATE_LIMITS } from '../utils/rate-limit'
import { readJsonBody } from '../utils/json-body'
import { verifyEventSignature, asLinkedAccountsList, LINKED_ACCOUNTS_MAX_SECONDS_AHEAD, type SignedNostrEvent } from '../utils/nostr-event'
import { deleteOAuthVerification, getOAuthVerification, getOAuthState, deleteOAuthState } from '../oauth/state'
import { listHoldsClaim, listIsNewerThanLink, readNostrAuthorization, sha256Hex, UNLINK_MAX_SECONDS_BEHIND } from '../oauth/unlink-proof'
import { tidyClaim } from '../utils/tidy-claim'
import { getCountedSignIn } from '../oauth/signin-records'
import { signInAccountStillMatches } from '../oauth/signin-account'
import { signInConfirmationMode, confirmCodePlacement, isSignInToken, type ConfirmCodePlacement } from '../oauth/confirm'
import { startTwitterOAuth, handleTwitterCallback } from '../oauth/twitter'
import { startBlueskyOAuth, handleBlueskyCallback, blueskyClientMetadata } from '../oauth/bluesky'
import { startYouTubeOAuth, handleYouTubeCallback } from '../oauth/youtube'
import { startInstagramOAuth, handleInstagramCallback } from '../oauth/instagram'
import { startTikTokOAuth, handleTikTokCallback, isTikTokOAuthUsable } from '../oauth/tiktok'
import { confirmationGate, confirmationGateFor } from '../oauth/confirmation-gate'
import { confirmationAccess } from '../oauth/confirmation-access'
import { signInLinksAreOff } from '../oauth/signin-switch'
import signInConfirm from './signin-confirm'

const auth = new Hono<{ Bindings: Bindings }>()
auth.route('/', signInConfirm)

// NIP-98 suggests 60s; login.divine.video enforced 60s when it did this check.
const NIP98_MAX_AGE_SECONDS = 60

type Nip98Event = SignedNostrEvent

function getFirstTagValue(tags: string[][], tagName: string): string | null {
  for (const tag of tags) {
    if (Array.isArray(tag) && tag[0] === tagName && typeof tag[1] === 'string') {
      return tag[1]
    }
  }
  return null
}

function parseAndValidateNip98Event(
  rawEvent: unknown,
  expectedUrl: string,
  expectedMethod: string,
  expectedPayload: string | null,
): { event: Nip98Event } | { error: string; status: 400 | 401 } {
  const event = rawEvent as
    | { id?: unknown; pubkey?: unknown; sig?: unknown; kind?: unknown; tags?: unknown; created_at?: unknown; content?: unknown }
    | undefined

  if (!event || typeof event !== 'object') {
    return { error: 'Missing event payload', status: 400 }
  }
  if (typeof event.id !== 'string' || typeof event.pubkey !== 'string' || typeof event.sig !== 'string') {
    return { error: 'Invalid event: id/pubkey/sig are required', status: 400 }
  }
  if (event.kind !== 27235) {
    return { error: 'Invalid event kind: expected 27235 (NIP-98)', status: 400 }
  }
  if (!Array.isArray(event.tags) || event.tags.some((tag) => !Array.isArray(tag))) {
    return { error: 'Invalid event tags', status: 400 }
  }
  if (typeof event.created_at !== 'number' || !Number.isInteger(event.created_at)) {
    return { error: 'Invalid event created_at', status: 400 }
  }
  if (typeof event.content !== 'string') {
    return { error: 'Invalid event content', status: 400 }
  }

  const now = Math.floor(Date.now() / 1000)
  if (Math.abs(now - event.created_at) > NIP98_MAX_AGE_SECONDS) {
    return { error: 'NIP-98 event is too old or too far in the future', status: 401 }
  }

  const urlTag = getFirstTagValue(event.tags as string[][], 'u')
  if (urlTag !== expectedUrl) {
    return { error: 'NIP-98 event URL does not match this action', status: 401 }
  }

  const methodTag = getFirstTagValue(event.tags as string[][], 'method')
  if (methodTag !== expectedMethod) {
    return { error: 'NIP-98 event method does not match this action', status: 401 }
  }

  if (expectedPayload !== null && getFirstTagValue(event.tags as string[][], 'payload')?.toLowerCase() !== expectedPayload) {
    return { error: 'NIP-98 event payload does not match the request body', status: 401 }
  }

  return {
    event: {
      id: event.id,
      pubkey: event.pubkey,
      sig: event.sig,
      kind: event.kind,
      tags: event.tags as string[][],
      created_at: event.created_at,
      content: event.content,
    },
  }
}

// Verifies a NIP-98 event in full, here. NIP-98 binds an event to the exact URL
// it is sent to, so it cannot be checked by forwarding it to another service:
// that service sees its own URL, not this one. With an expected payload (the
// SHA-256 hex of the request body), the event must carry it in a payload tag.
async function verifyNip98Event(
  rawEvent: unknown,
  expectedUrl: string,
  expectedMethod: string,
  expectedPayload: string | null = null,
): Promise<{ ok: true; event: Nip98Event } | { ok: false; error: string; status: 400 | 401 }> {
  const parsed = parseAndValidateNip98Event(rawEvent, expectedUrl, expectedMethod, expectedPayload)
  if ('error' in parsed) {
    return { ok: false, error: parsed.error, status: parsed.status }
  }

  const signature = await verifyEventSignature(parsed.event)
  if (!signature.ok) {
    return {
      ok: false,
      error: signature.reason === 'id'
        ? 'NIP-98 event id does not match its contents'
        : signature.reason === 'format'
          ? 'Invalid event: id, pubkey and sig must be lowercase hex'
          : 'NIP-98 event signature is invalid',
      status: signature.reason === 'format' ? 400 : 401,
    }
  }

  return { ok: true, event: parsed.event }
}

// Sign-ins return only to the verifier page (on either of its hosts; the page
// returns to the one it started on) and the Divine app's return address.
// Compared by origin and path; the query and fragment are the client's own
// (its sign-in id, the page's section).
const SIGNIN_RETURN_PAGES = new Set([
  'https://verifier.divine.video/',
  'https://verifyer.divine.video/',
  'https://divine.video/app/callback',
])

function isLocalHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

// requestUrl is the address this request reached the verifier on. The live
// verifier is only ever reached on its public hostnames, so a request that
// arrived on localhost means the verifier is running locally.
export function isAllowedReturnUrl(url: string, oauthRedirectBase?: string, requestUrl?: string): boolean {
  try {
    const parsed = new URL(url)
    // Only web addresses: some other schemes (blob:) report a trusted origin.
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    // The origin leaves out a user name or password, so refuse them here.
    if (parsed.username || parsed.password) return false
    const page = parsed.origin + parsed.pathname
    const base = oauthRedirectBase ? new URL(oauthRedirectBase) : null
    if (base && page === `${base.origin}/`) return true
    if (SIGNIN_RETURN_PAGES.has(page)) return true
    // Local development only: when the verifier itself runs on localhost,
    // also accept other local dev servers. Production never sends people to
    // localhost.
    const runningLocally = (base !== null && isLocalHostname(base.hostname))
      || (requestUrl !== undefined && isLocalHostname(new URL(requestUrl).hostname))
    return runningLocally && isLocalHostname(parsed.hostname)
  } catch {
    return false
  }
}

// Names only the verifier sets. A return address that arrived carrying any of
// them gets the verifier's values instead.
const RESERVED_RETURN_NAMES = ['oauth_verified', 'oauth_error', 'oauth_error_code', 'oauth_confirm', 'platform', 'identity']

// Why a sign-in didn't finish, as a code apps can branch on (#104), next to
// `oauth_error`, a readable reason kept for older app versions.
// TODO(#113): drop 'update_required' along with the GET start that sends it.
type UnfinishedSignInCode = 'cancelled' | 'provider_error' | 'failed' | 'update_required' | 'signin_unavailable'

function unfinishedSignIn(code: UnfinishedSignInCode, text: string): Record<string, string> {
  return { oauth_error: text, oauth_error_code: code }
}

const SIGN_IN_FAILED = unfinishedSignIn('failed', 'Verification failed')

function buildReturnUrl(
  returnUrl: string,
  params: Record<string, string>,
  confirm?: { code: string; placement: ConfirmCodePlacement },
): string {
  try {
    const url = new URL(returnUrl)
    for (const name of RESERVED_RETURN_NAMES) url.searchParams.delete(name)
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
    // A supplied fragment that mentions the code's name in any form,
    // percent-encoded included, is dropped.
    if (url.hash.includes('oauth_confirm') || new URLSearchParams(url.hash.slice(1)).has('oauth_confirm')) url.hash = ''
    // With a code, none of the supplied fragment is kept: it becomes exactly
    // the code, or is emptied when the code goes in the query. Clients put
    // back their own.
    if (confirm?.placement === 'query') {
      url.searchParams.set('oauth_confirm', confirm.code)
      url.hash = ''
    } else if (confirm) {
      url.hash = `oauth_confirm=${confirm.code}`
    }
    return url.toString()
  } catch {
    // Fallback: return relative path
    const qs = new URLSearchParams(params).toString()
    return `/?${qs}`
  }
}

// Bluesky client metadata (AT Protocol OAuth requires this to be publicly hosted)
auth.get('/bluesky/client-metadata.json', (c) => {
  const baseUrl = c.env.OAUTH_REDIRECT_BASE || new URL(c.req.url).origin
  return c.json(blueskyClientMetadata(baseUrl))
})

// Nostr login: proves the caller holds the key for `pubkey`.
// POST /auth/nostr/login { event: NIP-98 event whose u tag is this endpoint's URL }
auth.post('/nostr/login', async (c) => {
  const clientIp = c.req.header('cf-connecting-ip') || 'unknown'
  const ipLimit = await checkRateLimit(c.env.RATE_LIMIT_KV, RATE_LIMITS.ip, clientIp)
  if (!ipLimit.allowed) {
    return c.json({ error: 'Rate limit exceeded' }, 429)
  }

  let body: { event?: unknown }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }

  if (!body || typeof body !== 'object') {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }

  const loginUrl = new URL(c.req.url).toString()
  const verification = await verifyNip98Event(body.event, loginUrl, 'POST')
  if (!verification.ok) {
    return c.json({ error: verification.error }, verification.status)
  }

  return c.json({
    authenticated: true,
    pubkey: verification.event.pubkey,
    method: 'nostr_nip98',
  })
})

// Whether the signed-in account has Divine Confirmation. The Divine app asks
// before it shows the sign-in button or the card offering Confirmation.
// GET /auth/confirmation-access
// Authorization: Nostr <base64 NIP-98 event whose u tag is this URL and method GET>
// Answers 200 {"access":"yes"|"no"|"unavailable"}, plus "signin_requires":"confirmation"
// when this account needs Confirmation to link by signing in. Refusals carry no
// code: the app reads any other status or body as unknown.
//
// Only the signer's own pubkey is ever looked up. Nothing in the query or a
// body can name another, so the answer never reveals anyone else's status.
// `access` does not depend on CONFIRMATION_GATE. `signin_requires` reports
// whether this account needs Confirmation to link by signing in: it is present
// when the account is listed in CONFIRMATION_REQUIRED or the gate is on, and
// absent otherwise. Apps that read only `access` are unaffected.
//
// No replay store. Treat the signed header as a short-lived credential for
// the signer's access status: it can be reused within ±60 seconds of created_at.
// Registered for every method so anything but GET gets a 405 here rather than
// the app-wide 404. CORS preflights never reach it: the middleware answers them.
auth.all('/confirmation-access', async (c) => {
  // Every answer is about the signer of this request, so none is cached or shared.
  c.header('Cache-Control', 'no-store')
  c.header('Vary', 'Authorization')
  // One line per answer, never the pubkey, the header or the IP.
  const refuse = (status: 400 | 401 | 405 | 429 | 503, error: string) => {
    console.info(`Confirmation access: refused, ${status}`)
    return c.json({ error }, status)
  }

  // The event is checked as GET, so HEAD is refused too.
  if (c.req.method !== 'GET') {
    c.header('Allow', 'GET')
    return refuse(405, 'Method not allowed')
  }

  const clientIp = c.req.header('cf-connecting-ip') || 'unknown'
  let ipAllowed: boolean
  try {
    ipAllowed = (await checkRateLimit(c.env.RATE_LIMIT_KV, RATE_LIMITS.access, clientIp)).allowed
  } catch (err) {
    // Storage failing must still refuse in this route's shape, not the app-wide 500.
    // Only the error's kind is logged: its message can carry the key, which holds the IP.
    console.error('Counting a confirmation access request failed:', err instanceof Error ? err.name : typeof err)
    return refuse(503, 'Temporarily unavailable, try again shortly')
  }
  if (!ipAllowed) {
    return refuse(429, 'Rate limit exceeded')
  }

  const authorization = readNostrAuthorization(c.req.header('authorization'))
  if (authorization.kind !== 'event') {
    return refuse(400, 'Missing or invalid Authorization header: expected Nostr and a base64 NIP-98 event')
  }
  // The expected URL is derived as the header-form unlink on /auth/oauth/revoke does.
  const verification = await verifyNip98Event(authorization.event, new URL(c.req.url).toString(), 'GET')
  if (!verification.ok) {
    return refuse(verification.status, verification.error)
  }

  const access = await confirmationAccess(c.env, verification.event.pubkey, { trustCachedNo: false })
  console.info(`Confirmation access: ${access}`)
  const requiresConfirmation = confirmationGateFor(c.env, verification.event.pubkey) === 'on'
  return c.json(requiresConfirmation ? { access, signin_requires: 'confirmation' as const } : { access })
})

const OAUTH_PLATFORMS = new Set(['twitter', 'bluesky', 'youtube', 'tiktok', 'instagram'])
const platformForLog = (platform: string) => (OAUTH_PLATFORMS.has(platform) ? platform : 'unknown')

interface StartRequest {
  platform: string
  pubkey: unknown
  returnUrl: unknown
  handle: unknown
  startCheck: string | undefined
}

// The part of starting a sign-in both routes share. Answers the start
// function's 302 to the provider, or a JSON error.
async function startSignIn(c: Context<{ Bindings: Bindings }>, req: StartRequest): Promise<Response> {
  if (typeof req.pubkey !== 'string' || !isValidHexPubkey(req.pubkey)) {
    return c.json({ error: 'Invalid or missing pubkey (64-char hex)' }, 400)
  }
  // With no return address, come back to the verifier page on the host the
  // sign-in started on, or else the configured one. Always a full address:
  // a bare "/" can't carry the one-time code back.
  const base = c.env.OAUTH_REDIRECT_BASE
  const here = `${new URL(c.req.url).origin}/`
  const fallback = !isAllowedReturnUrl(here, base, c.req.url) && base ? `${new URL(base).origin}/` : here
  const given = typeof req.returnUrl === 'string' && req.returnUrl ? req.returnUrl : undefined
  const returnUrl = given ?? fallback
  // Without OAUTH_REDIRECT_BASE no start below runs (each says it isn't set
  // up), so only an address the client sent is worth refusing then.
  if ((given !== undefined || base) && !isAllowedReturnUrl(returnUrl, base, c.req.url)) {
    return c.json({ error: 'Invalid return_url: must be a trusted origin' }, 400)
  }
  const normalizedPubkey = normalizePubkey(req.pubkey)

  switch (req.platform) {
    case 'twitter':
      return startTwitterOAuth(c.env, normalizedPubkey, returnUrl, req.startCheck)

    case 'bluesky': {
      // People type handles the way Bluesky shows them, with a leading @.
      const bareHandle = typeof req.handle === 'string' ? req.handle.trim().replace(/^@/, '').trim() : ''
      if (!bareHandle) {
        return c.json({ error: 'Missing handle parameter (e.g., user.bsky.social)' }, 400)
      }
      return startBlueskyOAuth(c.env, normalizedPubkey, bareHandle, returnUrl, req.startCheck)
    }

    case 'youtube':
      return startYouTubeOAuth(c.env, normalizedPubkey, returnUrl, req.startCheck)

    case 'instagram':
      return startInstagramOAuth(c.env, normalizedPubkey, returnUrl, req.startCheck)

    case 'tiktok': {
      const allowSandbox = getCookie(c, 'tiktok_oauth_review') === '1'
      if (!isTikTokOAuthUsable(c.env, allowSandbox)) {
        // The reason differs: withdrawn links are not a configuration problem.
        return c.json({ error: signInLinksAreOff(c.env, 'tiktok') ? 'Sign-in for TikTok is switched off right now.' : 'TikTok OAuth not configured' }, 503)
      }
      return startTikTokOAuth(c.env, normalizedPubkey, returnUrl, req.startCheck)
    }

    default:
      return c.json({ error: 'OAuth not supported for this platform. Supported: twitter, bluesky, youtube, tiktok, instagram' }, 400)
  }
}

const START_BODY_LIMIT = 4096

// Start a sign-in the owner can confirm (#113).
// POST /auth/:platform/start { pubkey, return_url?, handle?, start_check } -> { url }
// The start check never goes in an address, and the answer is the provider
// address rather than a redirect, which a browser would follow without the body.
auth.post('/:platform/start', async (c) => {
  const clientIp = c.req.header('cf-connecting-ip') || 'unknown'
  const ipLimit = await checkRateLimit(c.env.RATE_LIMIT_KV, RATE_LIMITS.ip, clientIp)
  if (!ipLimit.allowed) {
    return c.json({ error: 'Rate limit exceeded' }, 429)
  }
  const read = await readJsonBody(c, START_BODY_LIMIT)
  if (!read.ok) return read.response
  const body = (read.body && typeof read.body === 'object' ? read.body : {}) as Record<string, unknown>
  if (!isSignInToken(body.start_check)) {
    return c.json({ error: 'Invalid or missing start_check' }, 400)
  }
  const res = await startSignIn(c, {
    platform: c.req.param('platform'),
    pubkey: body.pubkey,
    returnUrl: body.return_url,
    handle: body.handle,
    startCheck: body.start_check,
  })
  if (res.status !== 302) return res
  return c.json({ url: res.headers.get('Location') })
})

// Start a sign-in the way app versions without confirmation do.
// GET /auth/:platform/start?pubkey=hex&return_url=https://...&handle=user.bsky.social
// Its sign-ins can't be confirmed, so once confirmation is required it is refused.
// TODO(#113): remove once SIGNIN_CONFIRMATION is "required".
auth.get('/:platform/start', async (c) => {
  const platform = c.req.param('platform')
  if (c.req.query('start_check') !== undefined) {
    return c.json({ error: 'start_check is only accepted in a POST body' }, 400)
  }
  // Rate limited first, so refusals (and their log lines) are limited too.
  const clientIp = c.req.header('cf-connecting-ip') || 'unknown'
  const ipLimit = await checkRateLimit(c.env.RATE_LIMIT_KV, RATE_LIMITS.ip, clientIp)
  if (!ipLimit.allowed) {
    return c.json({ error: 'Rate limit exceeded' }, 429)
  }
  if (signInConfirmationMode(c.env) === 'required') {
    console.info(`${platformForLog(platform)} sign-in start refused: GET start`)
    const returnUrl = c.req.query('return_url')
    // A browser opening this address (an app's fallback when its own request
    // failed) is sent back with a reason rather than left on a JSON page.
    if (c.req.header('sec-fetch-mode') === 'navigate' && returnUrl && isAllowedReturnUrl(returnUrl, c.env.OAUTH_REDIRECT_BASE, c.req.url)) {
      return c.redirect(buildReturnUrl(returnUrl, unfinishedSignIn('update_required', 'update the Divine app to link by signing in')))
    }
    return c.json({ error: 'Update the Divine app to link by signing in' }, 400)
  }
  return startSignIn(c, {
    platform,
    pubkey: c.req.query('pubkey'),
    returnUrl: c.req.query('return_url'),
    handle: c.req.query('handle'),
    startCheck: undefined,
  })
})

const SIGN_IN_LABELS: Record<OAuthPlatform, string> = {
  twitter: 'Twitter',
  youtube: 'YouTube',
  instagram: 'Instagram',
  tiktok: 'TikTok',
  bluesky: 'Bluesky',
}

// Logged with nothing that identifies the person. The two finish lines are
// told apart so the share of installed-app sign-ins can be read from the logs.
function finishSignIn(c: Context<{ Bindings: Bindings }>, platform: OAuthPlatform, result: SignInCallbackResult): Response {
  if (!result.success) return c.redirect(buildReturnUrl(result.returnUrl, SIGN_IN_FAILED))
  // A sign-in that began before its platform's links were switched off saved
  // nothing in optional mode, so it gets its own line rather than counting as
  // a finished installed-app sign-in.
  const refusedWhileOff = signInConfirmationMode(c.env) === 'optional' && signInLinksAreOff(c.env, platform)
  console.info(`${platform} sign-in finished: ${refusedWhileOff ? 'refused, links switched off' : result.confirmCode ? 'awaiting confirmation' : 'installed app, unconfirmed'}`)
  const params: Record<string, string> = { platform, identity: result.identity || '' }
  // Apps that can't confirm read this as "linked"; once confirmation is
  // required nothing is linked until the owner confirms.
  // TODO(#113): remove once SIGNIN_CONFIRMATION is "required".
  if (signInConfirmationMode(c.env) === 'optional') {
    // holdSignIn saved nothing for a switched-off platform; say so instead of
    // reporting it linked.
    if (refusedWhileOff) Object.assign(params, unfinishedSignIn('signin_unavailable', 'Sign-in links for this platform are switched off right now.'))
    // While the gate is shadow or on nothing was saved, so nothing is linked.
    // The global gate only, unlike holdSignIn's save: this answer must not
    // depend on whether the unproven pubkey is listed in CONFIRMATION_REQUIRED,
    // so a listed account's skipped save is answered like any other.
    else if (confirmationGate(c.env) === 'off') params.oauth_verified = 'true'
  }
  const confirm = result.confirmCode ? { code: result.confirmCode, placement: confirmCodePlacement(c.env) } : undefined
  return c.redirect(buildReturnUrl(result.returnUrl, params, confirm))
}

// A sign-in the provider did not complete comes back with `error` and, per
// RFC 6749 4.1.2.1, the `state` we sent. Send the person back to where the
// sign-in started, like the success path does, instead of leaving them on a
// raw error. The provider's own error text is not passed on. A state that is
// missing, expired or belongs to another platform falls back to the verifier
// page and is left untouched.
async function redirectAfterUnfinishedSignIn(
  c: Context<{ Bindings: Bindings }>,
  platform: OAuthPlatform,
  providerError: string,
  stateId: string | undefined,
): Promise<Response> {
  // Log only the provider's error code, and only when it looks like one, so
  // a misconfigured app can be told apart from a person saying no. The
  // description and the state id are never logged.
  console.warn(`${platform} sign-in returned an error:`, /^[a-z_]{1,64}$/.test(providerError) ? providerError : 'other')

  // `access_denied` means the request was refused, usually by the person; any
  // other code means the sign-in failed for another reason, possibly our own
  // configuration, so it isn't described as a cancel.
  const label = SIGN_IN_LABELS[platform]
  const reason = providerError === 'access_denied'
    ? unfinishedSignIn('cancelled', `cancelled or declined at ${label}`)
    : unfinishedSignIn('provider_error', `could not be completed at ${label}`)
  const fallback = () => c.redirect(buildReturnUrl('/', reason))
  if (!stateId) return fallback()

  let returnUrl: string
  try {
    const state = await getOAuthState(c.env.CACHE_KV, stateId)
    if (!state || state.platform !== platform) return fallback()
    returnUrl = state.returnUrl
  } catch (err) {
    // Like the success path: a storage failure must not strand the person.
    console.error(`${platform} unfinished sign-in state lookup failed:`, err instanceof Error ? err.message : err)
    return fallback()
  }
  try {
    await deleteOAuthState(c.env.CACHE_KV, stateId)
  } catch (err) {
    // The return address is already known and was checked when the sign-in
    // started; the leftover state expires on its own (src/oauth/state.ts).
    console.error(`${platform} unfinished sign-in state cleanup failed:`, err instanceof Error ? err.message : err)
  }
  return c.redirect(buildReturnUrl(returnUrl, reason))
}

// OAuth callbacks
auth.get('/twitter/callback', async (c) => {
  const code = c.req.query('code')
  const state = c.req.query('state')
  const error = c.req.query('error')

  if (error) {
    return redirectAfterUnfinishedSignIn(c, 'twitter', error, state)
  }
  if (!code || !state) {
    return c.json({ error: 'Missing code or state parameter' }, 400)
  }

  try {
    const result = await handleTwitterCallback(c.env, code, state)
    return finishSignIn(c, 'twitter', result)
  } catch (err) {
    console.error('Twitter callback error:', err instanceof Error ? err.message : err)
    return c.redirect(buildReturnUrl('/', SIGN_IN_FAILED))
  }
})

auth.get('/youtube/callback', async (c) => {
  const code = c.req.query('code')
  const state = c.req.query('state')
  const error = c.req.query('error')

  if (error) {
    return redirectAfterUnfinishedSignIn(c, 'youtube', error, state)
  }
  if (!code || !state) {
    return c.json({ error: 'Missing code or state parameter' }, 400)
  }

  try {
    const result = await handleYouTubeCallback(c.env, code, state)
    return finishSignIn(c, 'youtube', result)
  } catch (err) {
    console.error('YouTube callback error:', err instanceof Error ? err.message : err)
    return c.redirect(buildReturnUrl('/', SIGN_IN_FAILED))
  }
})

auth.get('/instagram/callback', async (c) => {
  const { code, state, error } = c.req.query()
  if (error) return redirectAfterUnfinishedSignIn(c, 'instagram', error, state)
  if (!code || !state) return c.json({ error: 'Missing code or state parameter' }, 400)
  try {
    return finishSignIn(c, 'instagram', await handleInstagramCallback(c.env, code, state))
  } catch {
    return c.redirect(buildReturnUrl('/', SIGN_IN_FAILED))
  }
})

auth.get('/tiktok/callback', async (c) => {
  const code = c.req.query('code')
  const state = c.req.query('state')
  const error = c.req.query('error')

  if (error) {
    return redirectAfterUnfinishedSignIn(c, 'tiktok', error, state)
  }
  if (!code || !state) {
    return c.json({ error: 'Missing code or state parameter' }, 400)
  }

  try {
    const result = await handleTikTokCallback(c.env, code, state)
    return finishSignIn(c, 'tiktok', result)
  } catch (err) {
    console.error('TikTok callback error:', err instanceof Error ? err.message : err)
    return c.redirect(buildReturnUrl('/', SIGN_IN_FAILED))
  }
})

auth.get('/bluesky/callback', async (c) => {
  const code = c.req.query('code')
  const state = c.req.query('state')
  const iss = c.req.query('iss')
  const error = c.req.query('error')

  if (error) {
    return redirectAfterUnfinishedSignIn(c, 'bluesky', error, state)
  }
  if (!code || !state || !iss) {
    return c.json({ error: 'Missing code, state, or iss parameter' }, 400)
  }

  try {
    const result = await handleBlueskyCallback(c.env, code, state, iss)
    return finishSignIn(c, 'bluesky', result)
  } catch (err) {
    console.error('Bluesky callback error:', err instanceof Error ? err.message : err)
    return c.redirect(buildReturnUrl('/', SIGN_IN_FAILED))
  }
})

// Check OAuth verification status
// GET /auth/:platform/status?pubkey=hex&identity=handle
auth.get('/:platform/status', async (c) => {
  const platform = c.req.param('platform')
  const pubkey = c.req.query('pubkey')
  const identity = c.req.query('identity')

  if (!pubkey || !isValidHexPubkey(pubkey)) {
    return c.json({ error: 'Invalid or missing pubkey' }, 400)
  }
  if (!identity) {
    return c.json({ error: 'Missing identity parameter' }, 400)
  }
  if (platform !== 'twitter' && platform !== 'bluesky' && platform !== 'youtube' && platform !== 'tiktok' && platform !== 'instagram') {
    return c.json({ error: 'OAuth status only available for twitter, bluesky, youtube, tiktok, and instagram' }, 400)
  }

  const normalizedPubkey = normalizePubkey(pubkey)
  const verification = await getCountedSignIn(c.env, platform, identity, normalizedPubkey)

  const account = verification ? await signInAccountStillMatches(c.env, verification, identity) : null
  if (verification && account === 'matches') {
    return c.json({
      platform,
      identity: verification.identity,
      pubkey: normalizedPubkey,
      verified: true,
      method: 'oauth',
      checked_at: verification.checked_at,
    })
  }

  return c.json({
    platform,
    identity,
    pubkey: normalizedPubkey,
    verified: false,
    method: null,
  })
})

const REVOKE_BODY_LIMIT = 65536

type UnlinkProof = 'header' | 'body' | 'list'
type UnlinkRefusal = 'unlink_proof_invalid' | 'unlink_list_older' | 'unlink_claim_listed'

// Revoke an OAuth sign-in record (a Bluesky one under both its handle and DID) (#76)
// POST /auth/oauth/revoke { platform, identity, pubkey, event?, list? }
// The owner proves the unlink one of three ways. The proof is chosen in this
// order, and once chosen it is the only one tried (no fallback): a NIP-98
// event in an `Authorization: Nostr` header whose payload tag is the SHA-256
// of the body, a NIP-98 event in the body, or a newly signed linked-accounts
// list (kind 10011) that no longer holds the claim. An empty `event` or
// `list` counts as absent.
auth.post('/oauth/revoke', async (c) => {
  const clientIp = c.req.header('cf-connecting-ip') || 'unknown'
  const ipLimit = await checkRateLimit(c.env.RATE_LIMIT_KV, RATE_LIMITS.ip, clientIp)
  if (!ipLimit.allowed) {
    return c.json({ error: 'Rate limit exceeded' }, 429)
  }

  const read = await readJsonBody(c, REVOKE_BODY_LIMIT)
  if (!read.ok) return read.response
  if (!read.body || typeof read.body !== 'object') {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }
  const body = read.body as { platform?: string; identity?: string; pubkey?: string; event?: unknown; list?: unknown }

  const { platform, identity, pubkey, event, list } = body
  const authorization = readNostrAuthorization(c.req.header('authorization'))
  // An empty field counts as absent, so a client that sends '' for the form
  // it is not using still reaches the proof it did send.
  const hasEvent = !!event
  const hasList = !!list
  if (!platform || !identity || !pubkey || (authorization.kind === 'absent' && !hasEvent && !hasList)) {
    return c.json({ error: 'Missing required fields: platform, identity, pubkey, and a proof (event, list or Authorization header)' }, 400)
  }
  // Checked before any signature work: deleting the record lowercases identity.
  if (!isValidIdentity(identity)) {
    return c.json({ error: 'Invalid identity' }, 400)
  }
  if (!OAUTH_PLATFORMS.has(platform)) {
    return c.json({ error: `OAuth revoke only supported for: ${[...OAUTH_PLATFORMS].join(', ')}` }, 400)
  }
  if (!isValidHexPubkey(pubkey)) {
    return c.json({ error: 'Invalid pubkey (64-char hex required)' }, 400)
  }
  const normalizedBodyPubkey = normalizePubkey(pubkey)
  const proof: UnlinkProof = authorization.kind !== 'absent' ? 'header' : hasEvent ? 'body' : 'list'
  // Counted by proof so the body form can be retired once it goes unused.
  const log = (outcome: string) => console.info(`${platform} unlink: ${proof} proof, ${outcome}`)
  const refuse = (status: 400 | 401 | 409, code: UnlinkRefusal, error: string) => {
    log(code)
    return c.json({ error, code }, status)
  }

  let signed: SignedNostrEvent
  if (proof === 'list') {
    const listEvent = asLinkedAccountsList(list)
    if (!listEvent) {
      return refuse(400, 'unlink_proof_invalid', 'The list must be a signed linked-accounts list (kind 10011)')
    }
    const now = Math.floor(Date.now() / 1000)
    if (listEvent.created_at > now + LINKED_ACCOUNTS_MAX_SECONDS_AHEAD) {
      return refuse(400, 'unlink_proof_invalid', 'The list is dated too far ahead')
    }
    if (listEvent.created_at < now - UNLINK_MAX_SECONDS_BEHIND) {
      return refuse(401, 'unlink_proof_invalid', 'The list is too old. Sign and publish a fresh list and try again.')
    }
    // Before any ordering: on the same second, NIP-01 orders lists by id, which
    // means something only once the id is known to be the event's own.
    const signature = await verifyEventSignature(listEvent)
    if (!signature.ok) {
      return signature.reason === 'format'
        ? refuse(400, 'unlink_proof_invalid', 'Invalid list: id, pubkey and sig must be lowercase hex')
        : refuse(401, 'unlink_proof_invalid', signature.reason === 'id' ? 'List id does not match its contents' : 'List signature is invalid')
    }
    if (listEvent.pubkey !== normalizedBodyPubkey) {
      return refuse(401, 'unlink_proof_invalid', 'Pubkey mismatch: body pubkey does not match list pubkey')
    }
    signed = listEvent
  } else {
    const revokeUrl = new URL(c.req.url).toString()
    let verification: Awaited<ReturnType<typeof verifyNip98Event>>
    if (proof === 'header') {
      // A Nostr header that can't be read is refused, not passed over for the body.
      if (authorization.kind !== 'event') {
        return refuse(400, 'unlink_proof_invalid', 'Invalid Authorization header: expected Nostr and a base64 NIP-98 event')
      }
      // The bytes are hashed exactly as sent (a leading BOM included).
      verification = await verifyNip98Event(authorization.event, revokeUrl, 'POST', await sha256Hex(read.bytes))
    } else {
      // TODO(#76): retire the body form once logged proof counts show mobile 1.0.24-1.0.27 are gone.
      verification = await verifyNip98Event(event, revokeUrl, 'POST')
    }
    if (!verification.ok) {
      return refuse(verification.status, 'unlink_proof_invalid', verification.error)
    }
    if (verification.event.pubkey !== normalizedBodyPubkey) {
      return refuse(401, 'unlink_proof_invalid', 'Pubkey mismatch: body pubkey does not match event pubkey')
    }
    signed = verification.event
  }

  // The record is looked up and deleted under the tidy identity /verify counts
  // it by (for example no leading @ on Twitter, a YouTube handle given its @,
  // no stray spaces), whatever form was typed.
  const storedIdentity = tidyClaim(platform, identity, '').identity
  // Only the signer's own records are read or deleted.
  const record = await getOAuthVerification(c.env.CACHE_KV, platform, storedIdentity, signed.pubkey)
  if (proof === 'list') {
    if (record && !listIsNewerThanLink(signed, record)) {
      return refuse(409, 'unlink_list_older', 'This list is older than the sign-in link. Publish your current list and try again.')
    }
    if (listHoldsClaim(signed, platform as OAuthPlatform, identity, record ?? { identity: storedIdentity })) {
      return refuse(409, 'unlink_claim_listed', 'This list still holds the linked account. Remove the remaining row for this account (including any alternate handle or platform name), then retry.')
    }
  } else if (record && signed.created_at < record.checked_at) {
    // NIP-98 is checked against the server clock, as is checked_at; the
    // confirming list's date may be up to 600 seconds ahead of that clock.
    return refuse(401, 'unlink_proof_invalid', 'NIP-98 event predates this sign-in link')
  }

  // A missing KV read can be a cached miss; still delete the owner's key.
  await deleteOAuthVerification(c.env.CACHE_KV, platform, storedIdentity, signed.pubkey, record)
  log('revoked')
  return c.json({ revoked: true, platform, identity })
})

export default auth
