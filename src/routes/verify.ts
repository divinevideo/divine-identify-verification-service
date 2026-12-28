import { Hono } from 'hono'
import type { Bindings, VerifyClaim, VerifyResult, CachedResult, Platform, OAuthVerification } from '../types'
import { validateClaim, normalizePubkey, fitsStorageKeys, VALID_PLATFORMS } from '../utils/validation'
import { hexToNpub } from '../utils/npub'
import { cacheKey, getCached, putCached } from '../utils/cache'
import { checkRateLimit, reserveChecks, RATE_LIMITS, type CheckRefusal, type CheckReservation, type CheckWant } from '../utils/rate-limit'
import { getVerifier } from '../platforms/registry'
import { PLATFORM_CHECK_TIME_BUDGET_MS, PlatformUnavailableError, withinTimeBudget } from '../platforms/base'
import { isDiscordMessageLink, MESSAGE_LINK_HOSTS } from '../platforms/discord'
import { confirmationAccess, type ConfirmationAccess } from '../oauth/confirmation-access'
import { isConfirmationTester } from '../oauth/confirmation-gate'
import { getCountedSignIn } from '../oauth/signin-records'
import { blueskySignInAccount, signInAccountStillMatches } from '../oauth/signin-account'
import { tidyClaim } from '../utils/tidy-claim'
import { clearUnansweredDays, unansweredDay, UNANSWERED_DAYS_TO_FAIL } from '../utils/unanswered-days'
import { setPagePolicy } from '../content-security-policy'

const verify = new Hono<{ Bindings: Bindings }>()

export const MAX_BATCH_SIZE = 10

// Platforms whose accounts can be linked by signing in, and the proof value
// Divine's page and app write for such a link: there is no post to check, only
// the verifier's record of the sign-in.
export const SIGNIN_PLATFORMS: ReadonlySet<Platform> = new Set<Platform>(['twitter', 'bluesky', 'youtube', 'tiktok', 'instagram'])
const SIGNIN_PROOF = 'oauth'

// The public answer is the same for every sign-in link without a counting
// record, including those held back by the Confirmation gate.
function lapsedSignIn(platform: Platform, identity: string, checkedAt: number, cached: boolean): VerifyResult {
  return {
    platform,
    identity,
    verified: false,
    error: 'No current sign-in verifies this account.',
    code: 'signin_expired',
    checked_at: checkedAt,
    cached,
  }
}

// The clean values for a verified answer: the platform's own (a TikTok post
// number, a Mastodon web domain) win over what tidying produced.
function cleanValues(
  result: { canonicalProof?: string; canonicalIdentity?: string },
  tidied: { canonical_identity?: string; canonical_proof?: string },
): { canonical_identity?: string; canonical_proof?: string } {
  const identity = result.canonicalIdentity ?? tidied.canonical_identity
  const proof = result.canonicalProof ?? tidied.canonical_proof
  return {
    ...(identity ? { canonical_identity: identity } : {}),
    ...(proof ? { canonical_proof: proof } : {}),
  }
}

// Remembering an answer is a side effect of a check, not part of its answer: a
// save that fails is logged and the person still gets the answer.
async function rememberResult(env: Bindings, key: string, platform: string, entry: CachedResult): Promise<void> {
  try {
    await putCached(env.CACHE_KV, key, entry)
  } catch (err) {
    console.error(`Saving the ${platform} result failed:`, err)
  }
}

// Platforms whose claims live on a server the person chose, where a server gone
// for good would otherwise read as an outage forever (#124). Their verifiers
// name that server on a PlatformUnavailableError; the days it didn't answer are
// counted per claim, and any answered check clears the count. Bluesky (an
// account's own server or did:web host) waits on open questions in
// docs/superpowers/plans/2026-12-17-unanswered-days.md.
// TODO(#124): add 'bluesky' (and NIP-05 after #109) once the plan's open questions are decided.
const COUNTS_UNANSWERED_DAYS: ReadonlySet<Platform> = new Set<Platform>(['mastodon'])

// Adds today to the claim's unanswered days and returns the count. The record
// is a side effect: if it can't be read or saved, the count is unknown and the
// claim stays "couldn't check right now", so a storage problem never fails it.
async function countUnansweredDay(env: Bindings, key: string, platform: string, now: number): Promise<number> {
  try {
    return await unansweredDay(env.CACHE_KV, key, now)
  } catch (err) {
    console.error(`Counting the ${platform} claim's unanswered days failed:`, err)
    return 0
  }
}

// A completed check still answers even if neither the clear nor its fallback
// marker could be saved. KV cannot guarantee a reset during a write outage: the
// old days then still count, so a later unanswered check can fail the claim
// until its next answered check.
async function forgetUnansweredDays(env: Bindings, key: string, platform: string): Promise<void> {
  try {
    await clearUnansweredDays(env.CACHE_KV, key)
  } catch (err) {
    console.error(`Clearing the ${platform} claim's unanswered days failed:`, err)
  }
}

// Normalize pubkey to lowercase for consistent cache keys. Validation treats a
// Bluesky proof that is only whitespace as no proof, so make it no proof here
// too: the same cache entry, and the Bluesky check's own no-proof answer.
function normalizeClaim(claim: VerifyClaim): VerifyClaim {
  const proof = claim.proof || ''
  return {
    ...claim,
    pubkey: normalizePubkey(claim.pubkey),
    proof: claim.platform === 'bluesky' && proof.trim() === '' ? '' : proof,
  }
}

/**
 * The form verifyClaims checks a claim in and keys its storage by, or null when
 * no form's storage keys fit. Other callers ask this rather than size a claim
 * themselves, so they judge exactly the claim that would be checked.
 */
export function storageForm(claim: VerifyClaim): VerifyClaim | null {
  const normalized = normalizeClaim(claim)
  // People paste handles and links in many shapes, so the tidy form is checked and cached.
  const tidy = tidyClaim(normalized.platform, normalized.identity, normalized.proof)
  if (fitsStorageKeys(normalized.platform, tidy.identity, tidy.proof, normalized.pubkey)) {
    return { ...normalized, identity: tidy.identity, proof: tidy.proof }
  }
  // The tidy account can be longer than the one sent: a Telegram channel copied
  // into the account in place of "s". Then the claim is checked as sent, so a
  // claim validation accepted stays checkable.
  return fitsStorageKeys(normalized.platform, normalized.identity, normalized.proof, normalized.pubkey) ? normalized : null
}

// What a claim that needs its platform asked carries from the first look to the check.
interface PendingCheck {
  claim: VerifyClaim
  tidy: { identity: string; proof: string }
  tidied: { canonical_identity?: string; canonical_proof?: string }
  key: string
  isSignInLink: boolean
  now: number
  startedAt: number
  // Set when a counted Bluesky sign-in's claim now names another account: that
  // account's DID, so the check asks about it without resolving the handle
  // again. The check only looks for other evidence, so any answer but
  // "verified" says the sign-in stopped counting.
  movedTo?: string
}

// What a counted sign-in record settles to once its account is looked up: an
// answer, or a check for a proof post or identity-link record.
type SignInLook = { answer: VerifyResult } | { check: PendingCheck & { movedTo: string } }

// The least of the batch's 8 seconds worth starting a check after a mismatch
// with. That check asks at least two hosts in a row (the account's DID
// document, then its server's records), so with under a second left it would
// almost always run out of time, and running out of time after a mismatch
// answers signin_account_changed anyway: starting it would only spend a unit.
const MIN_CHECK_AFTER_MISMATCH_MS = 1_000
const tooLittleLeftAfterMismatch = (startedAt: number) => PLATFORM_CHECK_TIME_BUDGET_MS - (Date.now() - startedAt) < MIN_CHECK_AFTER_MISMATCH_MS

// signIn stays a promise of its own so its account lookup holds up neither the
// claims beside it nor the request's reservation for them.
type FirstLook = { answer: Promise<VerifyResult> } | { check: PendingCheck } | { signIn: Promise<SignInLook> }

// Not "expired": the record is intact, but the handle was deleted or now
// points to another account, or the account is no longer active. Apps offer
// the same "Sign in again" for both codes, where the platform offers sign-in.
// An account gone for the long term answers as an inactive one; neither changes storage.
function accountChangedAnswer(claim: VerifyClaim, now: number, why: 'moved' | 'inactive' | 'gone'): VerifyResult {
  const platformName = claim.platform === 'twitter' ? 'X' : 'Bluesky'
  return {
    platform: claim.platform,
    identity: claim.identity,
    verified: false,
    error: why === 'moved'
      ? 'This handle no longer points to the account that signed in, so the link no longer counts.'
      : `The account that signed in is no longer active on ${platformName}, so the link no longer counts.`,
    code: 'signin_account_changed',
    checked_at: now,
    cached: false,
  }
}

// A result cached for this claim, echoing the identity as sent.
function cachedAnswer(claim: VerifyClaim, cached: CachedResult, tidied: PendingCheck['tidied']): VerifyResult {
  return {
    platform: claim.platform,
    identity: claim.identity,
    verified: cached.verified,
    error: cached.error,
    code: cached.code,
    method: cached.method,
    provenance: cached.provenance,
    // The entry may have been written for the clean form, so the tidy values
    // of this claim fill in what the platform didn't supply.
    ...(cached.verified ? cleanValues({ canonicalProof: cached.canonical_proof, canonicalIdentity: cached.canonical_identity }, tidied) : {}),
    checked_at: cached.checked_at,
    cached: true,
  }
}

// The answer for a counted sign-in whose account still matches.
function signedInAnswer(claim: VerifyClaim, oauthResult: OAuthVerification, tidied: PendingCheck['tidied']): VerifyResult {
  return {
    platform: claim.platform,
    identity: claim.identity,
    verified: true,
    method: 'oauth',
    provenance: {
      method: 'oauth',
      evidence: ['oauth_verification_cache'],
    },
    // A sign-in claim can carry a pasted proof too, so both clean values apply.
    ...cleanValues({}, tidied),
    checked_at: oauthResult.checked_at,
    cached: true,
  }
}

// A counted sign-in on another platform has no other evidence to fall back
// on. Check the saved account where configured, then use the sign-in record
// directly rather than checking a proof post.
async function signInAnswer(
  env: Bindings,
  oauthResult: OAuthVerification,
  claim: VerifyClaim,
  tidy: { identity: string; proof: string },
  tidied: PendingCheck['tidied'],
  now: number,
): Promise<VerifyResult> {
  const account = await signInAccountStillMatches(env, oauthResult, tidy.identity)
  if (account !== 'matches') return accountChangedAnswer(claim, now, account)
  return signedInAnswer(claim, oauthResult, tidied)
}

// A counted Bluesky sign-in answers without a platform check while its account
// still matches. One whose claim now names another account can still be
// verified by a proof post or identity-link record on that account, so it is
// checked for those (from the cache, or by a check of its own). Everything
// else answers that the account changed and spends no platform quota.
// Checking never changes the saved sign-in record.
async function signInLook(env: Bindings, oauthResult: OAuthVerification, pending: PendingCheck): Promise<SignInLook> {
  const { claim, tidy, tidied, key, now } = pending
  const account = await blueskySignInAccount(env, oauthResult, tidy.identity)
  if (account === 'matches') {
    return { answer: signedInAnswer(claim, oauthResult, tidied) }
  }
  // An inactive or gone account, a look-alike spelling and a handle that no
  // longer resolves are answered as they stand: no cache read, no reservation,
  // no Bluesky fetch. None gives a check an account to look for other
  // evidence on: an inactive or gone answer comes either from a claim that
  // still names the account that signed in, or from a handle lookup that
  // couldn't say which account the handle names now.
  if (typeof account === 'string') return { answer: accountChangedAnswer(claim, now, account) }

  // Only a verification stands in for the sign-in; anything else cached (a
  // failure, an outage) is no better than the sign-in's own answer.
  const cached = await getCached(env.CACHE_KV, key)
  if (cached?.verified) return { answer: cachedAnswer(claim, cached, tidied) }
  if (cached) return { answer: accountChangedAnswer(claim, now, 'moved') }
  // Whether enough of the budget is left is checked just before this check's
  // reservation (verifyClaims), after any wait for the reservations before it.
  return { check: { ...pending, movedTo: account.movedTo } }
}

// Everything that can answer a claim without asking its platform. Only what is
// left over needs a unit from the limits.
async function lookFirst(
  claim: VerifyClaim,
  env: Bindings,
  accessFor: (pubkey: string) => Promise<ConfirmationAccess>,
  startedAt: number,
): Promise<FirstLook> {
  const now = Math.floor(Date.now() / 1000)
  const normalizedClaim = normalizeClaim(claim)
  // Check and cache the storage form, but echo the identity as sent: clients
  // match results on it. Validation sized the claim as sent, so a claim with no
  // form that fits is one no caller sends; it keeps the form as sent rather than
  // changing what is checked.
  const tidy = storageForm(normalizedClaim) ?? normalizedClaim
  // The tidy values to hand back, on a verified answer, when tidying changed something.
  const tidied = {
    ...(tidy.identity !== normalizedClaim.identity ? { canonical_identity: tidy.identity } : {}),
    ...(tidy.proof !== normalizedClaim.proof ? { canonical_proof: tidy.proof } : {}),
  }
  const key = cacheKey(normalizedClaim.platform, tidy.identity, tidy.proof, normalizedClaim.pubkey)
  const isSignInLink = SIGNIN_PLATFORMS.has(normalizedClaim.platform) && tidy.proof === SIGNIN_PROOF

  // Only Bluesky has other evidence a sign-in link can still be verified by
  // (an identity-link record on the account), so the others never reach the
  // result cache, the limits or a platform check. Answering in their own
  // promise keeps a slow Confirmation check or handle lookup from holding up
  // sibling claims in the batch.
  if (isSignInLink && normalizedClaim.platform !== 'bluesky') {
    return {
      answer: (async () => {
        const record = await getCountedSignIn(env, normalizedClaim.platform, tidy.identity, normalizedClaim.pubkey, accessFor)
        if (record) return signInAnswer(env, record, normalizedClaim, tidy, tidied, now)
        return lapsedSignIn(normalizedClaim.platform, normalizedClaim.identity, now, false)
      })(),
    }
  }

  // A sign-in record answers first, so a result cached before a fresh sign-in
  // (a failed check, or one made right after an unlink) can't hide it.
  if (SIGNIN_PLATFORMS.has(normalizedClaim.platform)) {
    const record = await getCountedSignIn(env, normalizedClaim.platform, tidy.identity, normalizedClaim.pubkey, accessFor)
    if (record) {
      if (normalizedClaim.platform === 'bluesky') {
        return { signIn: signInLook(env, record, { claim: normalizedClaim, tidy, tidied, key, isSignInLink, now, startedAt }) }
      }
      return { answer: signInAnswer(env, record, normalizedClaim, tidy, tidied, now) }
    }
  }

  // Then the result cache
  const cached = await getCached(env.CACHE_KV, key)
  if (cached) {
    // A failure Bluesky gave this sign-in link earlier; an outage stays "try again".
    if (isSignInLink && !cached.verified && cached.code !== 'temporarily_unavailable') {
      return { answer: Promise.resolve(lapsedSignIn(normalizedClaim.platform, normalizedClaim.identity, cached.checked_at, true)) }
    }
    return { answer: Promise.resolve(cachedAnswer(normalizedClaim, cached, tidied)) }
  }

  return { check: { claim: normalizedClaim, tidy, tidied, key, isSignInLink, now, startedAt } }
}

// A claim the limits had no unit for. It is not remembered: the next request
// with units left checks it.
function refusedAnswer(check: PendingCheck, refusal: CheckRefusal): VerifyResult {
  const { claim } = check
  return {
    platform: claim.platform,
    identity: claim.identity,
    verified: false,
    // Every one of these texts starts with "Rate limit exceeded" on purpose.
    // Divine app builds before 1.0.24 (divine-mobile#9999) recognise rate
    // limiting by that prefix, not by `code: temporarily_unavailable`, so the
    // prefix and the pubkey and per-platform texts stay as they are.
    error: refusal.unreadable
      ? 'Rate limit exceeded: the limits could not be checked right now'
      : refusal.counter === 'address'
        ? 'Rate limit exceeded for this IP address'
        : refusal.counter === 'pubkey'
          ? 'Rate limit exceeded for this pubkey'
          : `Rate limit exceeded for ${claim.platform}`,
    code: 'temporarily_unavailable',
    checked_at: check.now,
    cached: false,
  }
}

async function checkPlatform(check: PendingCheck, env: Bindings): Promise<VerifyResult> {
  const { claim: normalizedClaim, tidy, tidied, key, isSignInLink, now, startedAt, movedTo } = check

  // Convert hex pubkey to npub for content search
  const npub = hexToNpub(normalizedClaim.pubkey)

  // Perform verification within whatever remains of the batch's 8-second budget
  // after any Confirmation access check in lookFirst, and any sign-in account
  // lookup in signInLook.
  const verifier = getVerifier(normalizedClaim.platform, env.GITHUB_TOKEN, env.YOUTUBE_API_KEY, env.DISCORD_BOT_TOKEN, env.DISCORD_VERIFY_CHANNEL_ID, env.CACHE_KV)
  const budgetMs = PLATFORM_CHECK_TIME_BUDGET_MS - Math.max(0, Date.now() - startedAt)
  let result: Awaited<ReturnType<typeof verifier.verify>>
  try {
    if (budgetMs <= 0) {
      throw new PlatformUnavailableError(`${verifier.label} didn't finish within ${PLATFORM_CHECK_TIME_BUDGET_MS / 1000} seconds`)
    }
    result = await withinTimeBudget(
      // A sign-in link has no post, so only Bluesky's identity-link record is
      // tried, never a post named "oauth". After a mismatch, the account is the
      // one the sign-in's handle lookup found.
      verifier.verify(movedTo ?? tidy.identity, isSignInLink ? '' : tidy.proof, npub),
      budgetMs,
      verifier.label,
    )
  } catch (err) {
    // A throw means the check didn't complete. Usually the platform didn't
    // answer or couldn't be reached (PlatformUnavailableError); that isn't a
    // verdict on the proof, so it's remembered briefly and reported as "try
    // again", unless the person's own server has gone unanswered too long
    // (below). Anything else might be a bug here, so it's logged in full, with
    // its stack.
    if (err instanceof PlatformUnavailableError) {
      console.warn(`${normalizedClaim.platform} couldn't be checked:`, err.message)
    } else {
      console.error(`${normalizedClaim.platform} check failed:`, err)
    }

    // Only a server the person chose counts towards failing the claim. A
    // shared service that didn't answer, or the batch running out of time,
    // carries no server, so a whole platform's outage never counts.
    const server = err instanceof PlatformUnavailableError && COUNTS_UNANSWERED_DAYS.has(normalizedClaim.platform)
      ? err.server
      : undefined
    // On the last of those days the claim gets a plain rejection, which apps
    // treat as final; the next answered check clears the count and verifies
    // the claim again if the proof is still there.
    const failed = !!server && await countUnansweredDay(env, key, normalizedClaim.platform, now) >= UNANSWERED_DAYS_TO_FAIL
    const error = failed
      ? `${verifier.label} server ${server} hasn't answered on ${UNANSWERED_DAYS_TO_FAIL} different days, so this can't be verified.`
      : server
        ? `${verifier.label} server ${server} couldn't be checked right now. Try again in a few minutes.`
        : `${verifier.label} couldn't be checked right now. Try again in a few minutes.`
    const code = failed ? undefined : 'temporarily_unavailable'

    const cacheResult: CachedResult = {
      verified: false,
      error,
      ...(code ? { code } : {}),
      checked_at: now,
      type: failed ? 'failed' : 'platform_error',
    }
    await rememberResult(env, key, normalizedClaim.platform, cacheResult)

    // The proof check after a sign-in stopped matching can only add a
    // verification, so an outage keeps the sign-in's own answer.
    if (movedTo) return accountChangedAnswer(normalizedClaim, now, 'moved')

    return {
      platform: normalizedClaim.platform,
      identity: normalizedClaim.identity,
      verified: false,
      error,
      ...(code ? { code } : {}),
      checked_at: now,
      cached: false,
    }
  }

  // Remember the result. This is outside the try: a check that completed has
  // its answer, and failing to save it must not turn that into "try again".
  const cacheResult: CachedResult = {
    verified: result.verified,
    error: result.error,
    code: result.code,
    method: result.method,
    provenance: result.provenance,
    // Only the platform's own values: tidied ones belong to this request, not the entry.
    ...(result.verified ? cleanValues(result, {}) : {}),
    checked_at: now,
    type: result.verified ? 'verified' : 'failed',
  }
  await Promise.all([
    rememberResult(env, key, normalizedClaim.platform, cacheResult),
    COUNTS_UNANSWERED_DAYS.has(normalizedClaim.platform) ? forgetUnansweredDays(env, key, normalizedClaim.platform) : undefined,
  ])

  if (movedTo && !result.verified) return accountChangedAnswer(normalizedClaim, now, 'moved')

  // A Bluesky sign-in link with no identity-link record either: the cache keeps
  // Bluesky's own answer, and the person is told to sign in again.
  if (isSignInLink && !result.verified) {
    return lapsedSignIn(normalizedClaim.platform, normalizedClaim.identity, now, false)
  }

  return {
    platform: normalizedClaim.platform,
    identity: normalizedClaim.identity,
    verified: result.verified,
    error: result.error,
    code: result.code,
    method: result.method,
    provenance: result.provenance,
    ...(result.verified ? cleanValues(result, tidied) : {}),
    checked_at: now,
    cached: false,
  }
}

/**
 * Answers a request's claims, one promise per claim in input order. Claims a
 * sign-in record or the cache answers settle on their own; the rest share one
 * reservation against the address, pubkey and platform limits, so every
 * platform check the request makes is counted. A Bluesky sign-in that no longer
 * matches its account learns it needs a check only after its account lookup,
 * so that check takes a reservation of its own (below).
 */
export function verifyClaims(
  claims: readonly VerifyClaim[],
  env: Bindings,
  clientIp: string,
  options: { includeConfirmed?: boolean } = {},
): Array<Promise<VerifyResult>> {
  const startedAt = Date.now()
  const includeConfirmed = options.includeConfirmed ?? true
  // Share one Confirmation access check per pubkey within this call so a batch
  // or /verified list neither fans out duplicate fetches nor writes the same KV
  // key concurrently. Kept strictly per call for Workers request isolation.
  const accessByPubkey = new Map<string, Promise<ConfirmationAccess>>()
  const accessFor = (pubkey: string): Promise<ConfirmationAccess> => {
    const normalized = normalizePubkey(pubkey)
    let pending = accessByPubkey.get(normalized)
    if (!pending) {
      pending = confirmationAccess(env, normalized)
      accessByPubkey.set(normalized, pending)
    }
    return pending
  }
  const withConfirmed = (claim: VerifyClaim, pending: Promise<VerifyResult>): Promise<VerifyResult> => {
    if (!includeConfirmed) return pending
    return pending.then(async (result) => {
      if (!result.verified) return result
      const pubkey = normalizePubkey(claim.pubkey)
      if (isConfirmationTester(env, pubkey)) return { ...result, confirmed: true }
      if (!env.CONFIRMATION_ACCESS_URL?.trim() && !env.CONFIRMATION_ACCESS_TOKEN?.trim()) {
        return result
      }
      const remainingMs = PLATFORM_CHECK_TIME_BUDGET_MS - Math.max(0, Date.now() - startedAt)
      if (remainingMs <= 0) return result
      const access = await withinTimeBudget(accessFor(pubkey), remainingMs, 'confirmation access')
        .catch(() => 'unavailable' as const)
      if (access === 'unavailable') return result
      return { ...result, confirmed: access === 'yes' }
    })
  }
  const looks = claims.map(claim => lookFirst(claim, env, accessFor, startedAt))
  // allSettled: one claim whose first look fails must not keep the others
  // from their units.
  const reservation = Promise.allSettled(looks).then(async settled => {
    const indices: number[] = []
    const wants: CheckWant[] = []
    settled.forEach((outcome, index) => {
      if (outcome.status === 'fulfilled' && 'check' in outcome.value) {
        indices.push(index)
        const { pubkey, platform } = outcome.value.check.claim
        wants.push({ pubkey, platform })
      }
    })
    const { refusals, written } = await reserveChecks(env.RATE_LIMIT_KV, wants, clientIp)
    const refusalAt = new Map<number, CheckRefusal>()
    refusals.forEach((refusal, j) => {
      if (refusal) refusalAt.set(indices[j], refusal)
    })
    return { refusalAt, written }
  })

  // Late reservations, for checks a sign-in's account lookup asks for. They
  // stay out of the batch reservation so a slow lookup doesn't hold up the
  // claims beside it, and run one at a time after the batch's writes, so no two
  // reservations in a request read the same counters before either writes.
  let late: Promise<void> = reservation.then(r => r.written, () => {})

  return looks.map((look, index) => withConfirmed(claims[index], look.then(async first => {
    if ('answer' in first) return first.answer
    if ('signIn' in first) {
      const settled = await first.signIn
      if ('answer' in settled) return settled.answer
      const { check } = settled
      const { pubkey, platform } = check.claim
      // Checked here, after the wait for the reservations before this one,
      // which can use up the time left; this reservation's own counter read
      // is the one wait it doesn't cover.
      const mine = late.then(() => tooLittleLeftAfterMismatch(check.startedAt) ? null : reserveChecks(env.RATE_LIMIT_KV, [{ pubkey, platform }], clientIp))
      late = mine.then(r => r?.written, () => {})
      // Everything but a verification after a mismatch says why the sign-in
      // stopped counting, a refused check and too little time left included.
      let mineReservation: CheckReservation | null
      try {
        mineReservation = await mine
      } catch {
        return accountChangedAnswer(check.claim, check.now, 'moved')
      }
      if (!mineReservation || mineReservation.refusals[0]) return accountChangedAnswer(check.claim, check.now, 'moved')
      const [result] = await Promise.all([checkPlatform(check, env), mineReservation.written])
      return result
    }
    const { refusalAt, written } = await reservation
    const refusal = refusalAt.get(index)
    if (refusal) return refusedAnswer(first.check, refusal)
    const [result] = await Promise.all([checkPlatform(first.check, env), written])
    return result
  })))
}

type InvalidClaimResult = {
  platform: string
  identity: string
  verified: false
  error: string
  checked_at: number
  cached: false
}
type BatchResult = VerifyResult | InvalidClaimResult

// Clients read platform and identity as strings to match results to their
// claims, so echo them when present and fall back to '' otherwise.
function invalidClaimResult(claim: unknown, error: string, checkedAt: number): InvalidClaimResult {
  const fields = claim && typeof claim === 'object' ? claim as Record<string, unknown> : {}
  return {
    platform: typeof fields.platform === 'string' ? fields.platform : '',
    identity: typeof fields.identity === 'string' ? fields.identity : '',
    verified: false,
    error,
    checked_at: checkedAt,
    cached: false,
  }
}

// POST /verify — batch verification
verify.post('/', async (c) => {
  const clientIp = c.req.header('cf-connecting-ip') || 'unknown'

  // IP rate limit
  const ipLimit = await checkRateLimit(c.env.RATE_LIMIT_KV, RATE_LIMITS.ip, clientIp)
  if (!ipLimit.allowed) {
    return c.json({ error: 'Rate limit exceeded' }, 429)
  }

  let body: { claims?: unknown[] } | null
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }

  if (!body || !Array.isArray(body.claims)) {
    return c.json({ error: 'Missing or invalid "claims" array' }, 400)
  }

  if (body.claims.length === 0) {
    return c.json({ error: 'Claims array is empty' }, 400)
  }

  if (body.claims.length > MAX_BATCH_SIZE) {
    return c.json({ error: `Maximum ${MAX_BATCH_SIZE} claims per request` }, 400)
  }

  // Each claim is judged on its own: one malformed signed tag must not hide the
  // results of the valid claims beside it (#35). Invalid claims become
  // verified:false results in place, and never reach rate limits or platforms.
  const now = Math.floor(Date.now() / 1000)
  const results: BatchResult[] = new Array(body.claims.length)
  const valid: VerifyClaim[] = []
  const validAt: number[] = []
  body.claims.forEach((claim, index) => {
    const invalid = validateClaim(claim, index)
    if (invalid) {
      results[index] = invalidClaimResult(claim, invalid.error, now)
    } else {
      valid.push(claim as VerifyClaim)
      validAt.push(index)
    }
  })
  // One call for every valid claim, so they share one reservation against the limits.
  const answers = await Promise.all(verifyClaims(valid, c.env, clientIp))
  answers.forEach((answer, j) => { results[validAt[j]] = answer })

  return c.json({ results })
})

// POST /verify/single — single claim verification (divine-web compatibility)
// divine-web sends { platform, identity, proof, pubkey } as a flat object
verify.post('/single', async (c) => {
  const clientIp = c.req.header('cf-connecting-ip') || 'unknown'

  const ipLimit = await checkRateLimit(c.env.RATE_LIMIT_KV, RATE_LIMITS.ip, clientIp)
  if (!ipLimit.allowed) {
    return c.json({ error: 'Rate limit exceeded' }, 429)
  }

  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400)
  }

  const invalid = validateClaim(body, 0)
  if (invalid) return c.json({ error: invalid.error }, 400)

  const result = await verifyClaims([body as VerifyClaim], c.env, clientIp)[0]
  return c.json(result)
})

// Platforms whose account can hold a slash: a Mastodon account always does
// (instance/@user), and a YouTube account can be sent as a channel link. For
// these the proof is what follows the last slash. No other platform's account
// can hold one, while its proof often does (a Telegram channel/post, a Discord
// message link), so there the account ends at the first slash. A slash in the
// other part can be sent as %2F, which the path keeps encoded until it is split.
const ACCOUNT_MAY_HOLD_SLASH: ReadonlySet<string> = new Set<Platform>(['mastodon', 'youtube'])

// GET /verify/:platform/* — single claim verification
// Wildcard handles slashes in the account or proof: /verify/mastodon/mastodon.social/@user/123456?pubkey=hex
verify.get('/:platform/*', async (c) => {
  const clientIp = c.req.header('cf-connecting-ip') || 'unknown'

  // IP rate limit
  const ipLimit = await checkRateLimit(c.env.RATE_LIMIT_KV, RATE_LIMITS.ip, clientIp)
  if (!ipLimit.allowed) {
    return c.json({ error: 'Rate limit exceeded' }, 429)
  }

  const platform = c.req.param('platform')
  const pubkey = c.req.query('pubkey')

  // Parse the wildcard path to extract identity and proof
  const prefix = `/verify/${platform}/`
  const prefixIdx = c.req.path.indexOf(prefix)
  if (prefixIdx === -1) {
    return c.json({ error: 'Invalid path' }, 400)
  }
  const wildcardPath = c.req.path.slice(prefixIdx + prefix.length)
  // A trailing slash still means no proof (a proofless sign-in claim), as it
  // always has, so it splits at the last slash on every platform.
  const lastSlashSplit = ACCOUNT_MAY_HOLD_SLASH.has(platform) || wildcardPath.endsWith('/')
  const split = lastSlashSplit ? wildcardPath.lastIndexOf('/') : wildcardPath.indexOf('/')
  if (split === -1) {
    return c.json({ error: 'Invalid path: expected /verify/:platform/:identity/:proof' }, 400)
  }

  let identity: string
  let proof: string
  try {
    identity = decodeURIComponent(wildcardPath.slice(0, split))
    proof = decodeURIComponent(wildcardPath.slice(split + 1))
  } catch {
    return c.json({ error: 'Invalid path encoding' }, 400)
  }

  const claim = { pubkey, platform, identity, proof }
  const invalid = validateClaim(claim, 0)
  if (invalid) return c.json({ error: invalid.error }, 400)
  const validatedClaim = claim as VerifyClaim

  // Content negotiation: HTML for browsers, JSON for API clients.
  // The HTML page does not display `confirmed`, so skip the Confirmation access lookup for HTML views.
  const accept = c.req.header('accept') || ''
  const formatParam = c.req.query('format')
  const wantsHtml = formatParam !== 'json' && accept.includes('text/html') && !accept.includes('application/json')
  const result = await verifyClaims([validatedClaim], c.env, clientIp, { includeConfirmed: !wantsHtml })[0]

  if (wantsHtml) {
    const npub = hexToNpub(validatedClaim.pubkey)
    const origin = new URL(c.req.url).origin
    const cspNonce = setPagePolicy(c)
    return c.html(renderVerifyHtml(result, platform, identity, proof, validatedClaim.pubkey, npub, c.req.url, origin, cspNonce))
  }

  return c.json(result)
})

const PLATFORM_LABELS: Record<string, string> = {
  github: 'GitHub',
  twitter: 'Twitter / X',
  bluesky: 'Bluesky',
  mastodon: 'Mastodon',
  telegram: 'Telegram',
  discord: 'Discord',
  youtube: 'YouTube',
  instagram: 'Instagram',
  tiktok: 'TikTok',
  nip05: 'NIP-05',
}

export function proofUrl(platform: string, identity: string, proof: string): string | null {
  // No proof, no post to link to: a Bluesky claim can be confirmed by sign-in
  // or an identity-link record alone.
  if (typeof proof !== 'string' || !proof.trim()) return null
  switch (platform) {
    case 'github': return `https://gist.github.com/${identity}/${proof}`
    case 'twitter': return `https://x.com/${identity}/status/${proof}`
    case 'bluesky': return `https://bsky.app/profile/${identity}/post/${proof}`
    case 'mastodon': {
      const instance = identity.split('/')[0]
      return `https://${instance}/statuses/${proof}`
    }
    case 'telegram': return `https://t.me/${proof}`
    // Unlike the other platforms, a Discord proof is already the full post
    // link (or, for a preconfigured-channel submission, a bare snowflake with
    // no guild ID to build a link from) — never a short code to wrap.
    case 'discord': {
      if (!isDiscordMessageLink(proof)) return null
      const url = new URL(proof.trim())
      url.protocol = 'https:'
      return url.toString()
    }
    case 'youtube': return `https://www.youtube.com/watch?v=${proof}`
    case 'tiktok': {
      // Link to the post only when its number is known: a bare number, or a
      // full TikTok video or photo link. A share link or anything else gets no
      // link rather than a broken one.
      if (/^\d{15,25}$/.test(proof)) return `https://www.tiktok.com/@${identity}/video/${proof}`
      const match = proof.match(/^https?:\/\/(?:www\.|m\.)?tiktok\.com\/@[^/?#]+\/(video|photo)\/(\d{15,25})(?:[/?#]|$)/i)
      return match ? `https://www.tiktok.com/@${identity}/${match[1].toLowerCase()}/${match[2]}` : null
    }
    default: return null
  }
}

function platformIcon(platform: string): string {
  switch (platform) {
    case 'github': return '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0024 12c0-6.63-5.37-12-12-12z"/></svg>'
    case 'twitter': return '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>'
    case 'bluesky': return '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M12 2C7.8 5.4 5 9 5 11.5c0 2.5 1.2 3.6 2.5 3.8-1 .3-3.5 1-2.5 3.2.7 1.5 3.5 1.5 5 .5 1-.7 1.7-1.7 2-2.7.3 1 1 2 2 2.7 1.5 1 4.3 1 5-.5 1-2.2-1.5-2.9-2.5-3.2 1.3-.2 2.5-1.3 2.5-3.8 0-2.5-2.8-6.1-7-9.5z"/></svg>'
    case 'mastodon': return '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M23.268 5.313c-.35-2.578-2.617-4.61-5.304-5.004C17.51.242 15.792 0 11.813 0h-.03c-3.98 0-4.835.242-5.288.309C3.882.692 1.496 2.518.917 5.127.64 6.412.61 7.837.661 9.143c.074 1.874.088 3.745.26 5.611.118 1.24.325 2.47.62 3.68.55 2.237 2.777 4.098 4.96 4.857 2.336.792 4.849.923 7.256.38.265-.061.527-.132.786-.213.585-.184 1.27-.39 1.774-.753a.057.057 0 00.023-.043v-1.809a.052.052 0 00-.02-.041.053.053 0 00-.046-.01 20.282 20.282 0 01-4.709.547c-2.73 0-3.463-1.284-3.674-1.818a5.593 5.593 0 01-.319-1.433.053.053 0 01.066-.054c1.517.363 3.072.546 4.632.546.376 0 .75 0 1.125-.01 1.57-.044 3.224-.124 4.768-.422.038-.008.077-.015.11-.024 2.435-.464 4.753-1.92 4.989-5.604.008-.145.03-1.52.03-1.67.002-.512.167-3.63-.024-5.545zm-3.748 9.195h-2.561V8.29c0-1.309-.55-1.976-1.67-1.976-1.23 0-1.846.79-1.846 2.35v3.403h-2.546V8.663c0-1.56-.617-2.35-1.848-2.35-1.112 0-1.668.668-1.668 1.977v6.218H4.822V8.102c0-1.31.337-2.35 1.011-3.12.696-.77 1.608-1.164 2.74-1.164 1.311 0 2.302.5 2.962 1.498l.638 1.06.638-1.06c.66-.999 1.65-1.498 2.96-1.498 1.13 0 2.043.395 2.74 1.164.675.77 1.012 1.81 1.012 3.12z"/></svg>'
    case 'telegram': return '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M11.944 0A12 12 0 000 12a12 12 0 0012 12 12 12 0 0012-12A12 12 0 0012 0a12 12 0 00-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 01.171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z"/></svg>'
    case 'discord': return '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1569 2.4189z"/></svg>'
    case 'youtube': return '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M23.498 6.186a3.016 3.016 0 00-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 00.502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 002.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 002.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z"/></svg>'
    case 'tiktok': return '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M12.525.02c1.31-.02 2.61-.01 3.91-.02.08 1.53.63 3.09 1.75 4.17 1.12 1.11 2.7 1.62 4.24 1.79v4.03c-1.44-.05-2.89-.35-4.2-.97-.57-.26-1.1-.59-1.62-.93-.01 2.92.01 5.84-.02 8.75-.08 1.4-.54 2.79-1.35 3.94-1.31 1.92-3.58 3.17-5.91 3.21-1.43.08-2.86-.31-4.08-1.03-2.02-1.19-3.44-3.37-3.65-5.71-.02-.5-.03-1-.01-1.49.18-1.9 1.12-3.72 2.58-4.96 1.66-1.44 3.98-2.13 6.15-1.72.02 1.48-.04 2.96-.04 4.44-.99-.32-2.15-.23-3.02.37-.63.41-1.11 1.04-1.36 1.75-.21.51-.15 1.07-.14 1.61.24 1.64 1.82 3.02 3.5 2.87 1.12-.01 2.19-.66 2.77-1.61.19-.33.4-.67.41-1.06.1-1.79.06-3.57.07-5.36.01-4.03-.01-8.05.02-12.07z"/></svg>'
    case 'nip05': return '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z"/></svg>'
    default: return ''
  }
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

export function renderVerifyHtml(result: VerifyResult, platform: string, identity: string, proof: string, pubkey: string, npub: string, requestUrl: string, apiOrigin: string, cspNonce: string): string {
  const verified = result.verified
  const platformLabel = PLATFORM_LABELS[platform] || platform
  const checkedAt = result.checked_at ? new Date(result.checked_at * 1000).toUTCString() : 'N/A'
  // A verified share link reports its post number, and a Mastodon account found
  // on its server's web domain reports that account; link the post by those,
  // since proofUrl can't build a working link from what was claimed.
  const proofLink = proofUrl(platform, result.canonical_identity || identity, result.canonical_proof || proof)
  const ogTitle = verified
    ? `${identity} is verified on ${platformLabel}`
    : `${identity} on ${platformLabel} — verification failed`
  const ogDescription = verified
    ? `${identity}'s ${platformLabel} account is cryptographically linked to their Nostr identity via Divine.`
    : `Verification of ${identity} on ${platformLabel} did not pass.`

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${esc(identity)} on ${esc(platformLabel)} — Divine Identity Verification</title>

  <!-- OpenGraph -->
  <meta property="og:title" content="${esc(ogTitle)}">
  <meta property="og:description" content="${esc(ogDescription)}">
  <meta property="og:type" content="profile">
  <meta property="og:url" content="${esc(requestUrl)}">
  <meta property="og:site_name" content="Divine Identity Verification">
  <meta name="twitter:card" content="summary">
  <meta name="twitter:title" content="${esc(ogTitle)}">
  <meta name="twitter:description" content="${esc(ogDescription)}">
  <!-- og:image is set dynamically via JS if avatar is found -->

  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,500;12..96,700;12..96,800&family=Inter:wght@400;500;600;700&display=swap">
  <style>
    :root {
      --green: #27C58B;
      --dark: #07241B;
      --mint: #D0FBCB;
      --off: #F9F7F6;
      --yellow: #FFF140;
      --pink: #FF7FAF;
      color-scheme: dark;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      background: var(--dark); color: var(--off);
      font-family: 'Inter', system-ui, -apple-system, sans-serif;
      font-size: 17px; line-height: 1.55; min-height: 100vh;
      -webkit-font-smoothing: antialiased;
    }
    h1, h2, h3, h4 {
      font-family: 'Bricolage Grotesque', 'Inter', sans-serif;
      font-weight: 800; letter-spacing: -0.02em; line-height: 1.05;
    }
    .container { max-width: 640px; margin: 0 auto; padding: 24px clamp(20px, 4vw, 32px); }

    /* Top brand bar */
    .topbar {
      display: flex; justify-content: space-between; align-items: center;
      padding: 0 0 24px; gap: 16px; flex-wrap: wrap;
    }
    .brand {
      display: inline-flex; align-items: center; gap: 12px;
      color: var(--off); text-decoration: none;
      font-family: 'Bricolage Grotesque', sans-serif; font-weight: 800; font-size: 1.15rem;
    }
    .logomark {
      width: 24px; height: 24px; border-radius: 50%;
      background: var(--green); border: 2px solid var(--off);
      position: relative; display: inline-block;
    }
    .logomark::after {
      content: ""; position: absolute; inset: 4px;
      background: var(--dark); border-radius: 50%;
    }
    .topbar .home-link {
      font-size: 0.88rem; color: var(--mint);
      border-bottom: 1.5px solid rgba(208, 251, 203, 0.4); padding-bottom: 1px;
      text-decoration: none;
    }
    .topbar .home-link:hover { color: var(--green); border-bottom-color: var(--green); }

    /* Profile header */
    .profile-header {
      background: var(--off); color: var(--dark);
      border: 2px solid var(--dark); border-radius: 22px;
      padding: 20px; margin-bottom: 14px;
      box-shadow: 6px 6px 0 var(--green);
      display: flex; align-items: center; gap: 16px;
    }
    .profile-header.loading { min-height: 80px; }
    .avatar {
      width: 64px; height: 64px; border-radius: 50%; object-fit: cover;
      background: var(--mint); border: 2px solid var(--dark); flex-shrink: 0;
    }
    .avatar-placeholder {
      width: 64px; height: 64px; border-radius: 50%;
      background: var(--mint); border: 2px solid var(--dark);
      display: flex; align-items: center; justify-content: center; flex-shrink: 0;
      color: var(--dark); font-size: 1.5rem;
      font-family: 'Bricolage Grotesque', sans-serif; font-weight: 800;
    }
    .profile-info { min-width: 0; }
    .display-name {
      font-family: 'Bricolage Grotesque', sans-serif; font-weight: 800;
      font-size: 1.3rem; color: var(--dark); line-height: 1.1;
    }
    .nip05 { font-size: 0.88rem; color: rgba(7, 36, 27, 0.7); margin-top: 2px; }
    .npub-display {
      font-size: 0.74rem; color: rgba(7, 36, 27, 0.5); word-break: break-all;
      font-family: 'SF Mono', Menlo, Consolas, monospace; margin-top: 4px;
    }
    .profile-links { display: flex; gap: 8px; margin-top: 8px; flex-wrap: wrap; }
    .profile-links a {
      font-family: 'Bricolage Grotesque', sans-serif; font-weight: 700;
      font-size: 0.78rem; color: var(--mint);
      background: var(--dark); padding: 4px 10px; border-radius: 999px;
      text-decoration: none; border: 1.5px solid var(--dark);
    }
    .profile-links a:hover { background: var(--green); color: var(--dark); border-color: var(--green); }

    /* Main verification card */
    .verify-card {
      background: var(--off); color: var(--dark);
      border: 2px solid var(--dark); border-radius: 22px; overflow: hidden;
      margin-bottom: 14px;
      box-shadow: 6px 6px 0 var(--green);
    }
    .verify-card.failed { box-shadow: 6px 6px 0 var(--pink); }
    .status-bar {
      padding: 16px 20px; display: flex; align-items: center; gap: 12px;
      font-family: 'Bricolage Grotesque', sans-serif; font-weight: 800;
      font-size: 1.1rem; line-height: 1.2;
      border-bottom: 2px solid var(--dark);
    }
    .status-bar.verified { background: var(--green); color: var(--dark); }
    .status-bar.failed { background: var(--pink); color: var(--dark); }
    .status-icon { font-size: 1.4rem; }
    .verify-body { padding: 20px; }
    .claim-row {
      display: flex; align-items: center; gap: 12px; margin-bottom: 14px;
      padding-bottom: 14px; border-bottom: 1px solid rgba(7, 36, 27, 0.12);
    }
    .claim-row:last-child { border-bottom: none; margin-bottom: 0; padding-bottom: 0; }
    .platform-icon { color: var(--dark); flex-shrink: 0; display: flex; align-items: center; }
    .claim-details { flex: 1; min-width: 0; }
    .claim-platform {
      font-family: 'Bricolage Grotesque', sans-serif; font-weight: 700;
      font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.06em;
      color: rgba(7, 36, 27, 0.6);
    }
    .claim-identity { font-size: 1rem; color: var(--dark); font-weight: 600; }
    .claim-links { display: flex; gap: 8px; margin-top: 4px; }
    .claim-links a {
      font-size: 0.78rem; color: var(--dark);
      border-bottom: 1.5px solid rgba(7, 36, 27, 0.4); padding-bottom: 1px;
      text-decoration: none; font-weight: 600;
    }
    .claim-links a:hover { border-bottom-color: var(--green); }
    .claim-status { flex-shrink: 0; font-size: 1.3rem; }

    .error-msg {
      background: rgba(255, 127, 175, 0.18);
      border: 1px solid rgba(255, 127, 175, 0.55); border-radius: 12px;
      padding: 12px 16px; color: #7a1133;
      font-size: 0.92rem; margin-bottom: 14px;
    }
    .meta {
      display: flex; gap: 20px; flex-wrap: wrap; padding-top: 14px;
      border-top: 1px solid rgba(7, 36, 27, 0.12);
      font-size: 0.78rem; color: rgba(7, 36, 27, 0.55);
    }

    /* Other identities */
    .other-identities {
      background: var(--off); color: var(--dark);
      border: 2px solid var(--dark); border-radius: 22px;
      padding: 20px; margin-bottom: 14px;
      box-shadow: 6px 6px 0 var(--mint);
    }
    .section-title {
      font-family: 'Bricolage Grotesque', sans-serif; font-weight: 800;
      font-size: 0.82rem; text-transform: uppercase; letter-spacing: 0.06em;
      color: rgba(7, 36, 27, 0.65); margin-bottom: 14px;
    }
    .identity-item {
      display: flex; align-items: center; gap: 12px;
      padding: 8px 0; border-bottom: 1px solid rgba(7, 36, 27, 0.08);
    }
    .identity-item:last-child { border-bottom: none; }
    .identity-item .platform-icon { color: var(--dark); }
    .identity-item .claim-identity { font-size: 0.95rem; }
    .identity-item .claim-links a { font-size: 0.74rem; }
    .identity-loading {
      color: rgba(7, 36, 27, 0.55); font-size: 0.88rem; padding: 8px 0;
      display: flex; align-items: center; gap: 8px;
    }
    .spinner {
      width: 14px; height: 14px;
      border: 2px solid rgba(7, 36, 27, 0.15);
      border-top-color: var(--green); border-radius: 50%;
      animation: spin 0.6s linear infinite;
    }
    @keyframes spin { to { transform: rotate(360deg); } }

    /* Footer */
    .page-footer {
      text-align: center; padding: 28px 0 12px;
      color: var(--mint); font-size: 0.86rem;
    }
    .page-footer a {
      color: var(--off);
      border-bottom: 1.5px solid rgba(249, 247, 246, 0.35); padding-bottom: 1px;
      text-decoration: none;
    }
    .page-footer a:hover { color: var(--green); border-bottom-color: var(--green); }
    .json-link {
      color: var(--mint); opacity: 0.65; font-size: 0.78rem;
      border-bottom-color: rgba(208, 251, 203, 0.3) !important;
    }
  </style>
</head>
<body>
  <div class="container">
    <!-- TOP BAR -->
    <nav class="topbar">
      <a class="brand" href="/"><span class="logomark" aria-hidden="true"></span><span>Divine Identity</span></a>
      <a class="home-link" href="/">← Verify another</a>
    </nav>

    <!-- Profile header (populated by JS) -->
    <div id="profile-header" class="profile-header loading" style="display:none;"></div>

    <!-- Main verification result -->
    <div class="verify-card ${verified ? '' : 'failed'}">
      <div class="status-bar ${verified ? 'verified' : 'failed'}">
        <span class="status-icon">${verified ? '&#10004;' : '&#10008;'}</span>
        <span>${esc(identity)} ${verified ? 'is verified' : 'is not verified'} on ${esc(platformLabel)}</span>
      </div>
      <div class="verify-body">
        <div class="claim-row">
          <div class="platform-icon">${platformIcon(platform)}</div>
          <div class="claim-details">
            <div class="claim-platform">${esc(platformLabel)}</div>
            <div class="claim-identity">${esc(identity)}</div>
            <div class="claim-links">
              ${proofLink ? `<a href="${esc(proofLink)}" target="_blank" rel="noopener">View proof post ↗</a>` : ''}
            </div>
          </div>
          <div class="claim-status">${verified ? '&#9989;' : '&#10060;'}</div>
        </div>
        ${result.error ? `<div class="error-msg">${esc(result.error)}</div>` : ''}
        <div class="meta">
          <span>Checked: ${esc(checkedAt)}</span>
          <span>${result.cached ? 'Cached' : 'Fresh'}</span>
        </div>
      </div>
    </div>

    <!-- Other verified identities (populated by JS) -->
    <div id="other-identities" style="display:none;"></div>

    <div class="page-footer">
      <a href="/">Divine Identity Verification Service</a> &middot; <a href="https://divine.video">divine.video</a>
      <br><a class="json-link" href="${esc(requestUrl + (requestUrl.includes('?') ? '&' : '?') + 'format=json')}">View as JSON</a>
    </div>
  </div>

  <script nonce="${esc(cspNonce)}">
  (function() {
    var PUBKEY = '${esc(pubkey)}';
    var NPUB = '${esc(npub)}';
    var CURRENT_PLATFORM = '${esc(platform)}';
    var CURRENT_IDENTITY = '${esc(identity)}';
    var API = '${esc(apiOrigin)}';
    var RELAYS = ['wss://relay.divine.video', 'wss://relay.damus.io', 'wss://relay.primal.net'];
    var VERIFY_BATCH_SIZE = ${MAX_BATCH_SIZE};
    var PLATFORM_LABELS = ${JSON.stringify(PLATFORM_LABELS)};
    var DISCORD_MESSAGE_LINK_HOSTS = ${JSON.stringify(MESSAGE_LINK_HOSTS)};

    function esc(s) {
      var d = document.createElement('div');
      d.textContent = s || '';
      // Reading innerHTML back escapes &, < and > but not quotes, and these
      // values also go into quoted attributes.
      return d.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function proofUrl(platform, identity, proof) {
      // Mirrors the server's proofUrl: no proof, no link. Claims here come from
      // tags on relay events, so a proof may not even be text.
      if (typeof proof !== 'string' || !proof.trim()) return null;
      switch (platform) {
        case 'github': return 'https://gist.github.com/' + identity + '/' + proof;
        case 'twitter': return 'https://x.com/' + identity + '/status/' + proof;
        case 'bluesky': return 'https://bsky.app/profile/' + identity + '/post/' + proof;
        case 'mastodon': return 'https://' + identity.split('/')[0] + '/statuses/' + proof;
        case 'telegram': return 'https://t.me/' + proof;
        case 'discord': {
          if (!isDiscordMessageLink(proof)) return null;
          var url = new URL(proof.trim());
          url.protocol = 'https:';
          return url.toString();
        }
        case 'youtube': return 'https://www.youtube.com/watch?v=' + proof;
        case 'tiktok': {
          // Mirrors the server's proofUrl: link only when the post number is known.
          if (/^\\d{15,25}$/.test(proof)) return 'https://www.tiktok.com/@' + identity + '/video/' + proof;
          var match = proof.match(/^https?:\\/\\/(?:www\\.|m\\.)?tiktok\\.com\\/@[^\\/?#]+\\/(video|photo)\\/(\\d{15,25})(?:[\\/?#]|$)/i);
          return match ? 'https://www.tiktok.com/@' + identity + '/' + match[1].toLowerCase() + '/' + match[2] : null;
        }
        default: return null;
      }
    }

    // Mirrors src/platforms/discord.ts's isDiscordMessageLink — a Discord
    // proof is already the full post link (or a bare snowflake with no guild
    // ID to build one from), never a short code this page can wrap itself.
    function isDiscordMessageLink(proof) {
      try {
        var u = new URL(proof);
        if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
        if (DISCORD_MESSAGE_LINK_HOSTS.indexOf(u.hostname.toLowerCase()) === -1) return false;
        var segs = u.pathname.split('/').filter(Boolean);
        return segs.length === 4 && segs[0] === 'channels' && /^\\d+$/.test(segs[1]) && /^\\d+$/.test(segs[2]) && /^\\d+$/.test(segs[3]);
      } catch (e) {
        return false;
      }
    }

    function platformIconHtml(platform) {
      var icons = {
        github: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0024 12c0-6.63-5.37-12-12-12z"/></svg>',
        twitter: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>',
        bluesky: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M12 2C7.8 5.4 5 9 5 11.5c0 2.5 1.2 3.6 2.5 3.8-1 .3-3.5 1-2.5 3.2.7 1.5 3.5 1.5 5 .5 1-.7 1.7-1.7 2-2.7.3 1 1 2 2 2.7 1.5 1 4.3 1 5-.5 1-2.2-1.5-2.9-2.5-3.2 1.3-.2 2.5-1.3 2.5-3.8 0-2.5-2.8-6.1-7-9.5z"/></svg>',
        mastodon: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M23.268 5.313c-.35-2.578-2.617-4.61-5.304-5.004C17.51.242 15.792 0 11.813 0h-.03c-3.98 0-4.835.242-5.288.309C3.882.692 1.496 2.518.917 5.127.64 6.412.61 7.837.661 9.143c.074 1.874.088 3.745.26 5.611.118 1.24.325 2.47.62 3.68.55 2.237 2.777 4.098 4.96 4.857 2.336.792 4.849.923 7.256.38.265-.061.527-.132.786-.213.585-.184 1.27-.39 1.774-.753a.057.057 0 00.023-.043v-1.809a.052.052 0 00-.02-.041.053.053 0 00-.046-.01 20.282 20.282 0 01-4.709.547c-2.73 0-3.463-1.284-3.674-1.818a5.593 5.593 0 01-.319-1.433.053.053 0 01.066-.054c1.517.363 3.072.546 4.632.546.376 0 .75 0 1.125-.01 1.57-.044 3.224-.124 4.768-.422.038-.008.077-.015.11-.024 2.435-.464 4.753-1.92 4.989-5.604.008-.145.03-1.52.03-1.67.002-.512.167-3.63-.024-5.545zm-3.748 9.195h-2.561V8.29c0-1.309-.55-1.976-1.67-1.976-1.23 0-1.846.79-1.846 2.35v3.403h-2.546V8.663c0-1.56-.617-2.35-1.848-2.35-1.112 0-1.668.668-1.668 1.977v6.218H4.822V8.102c0-1.31.337-2.35 1.011-3.12.696-.77 1.608-1.164 2.74-1.164 1.311 0 2.302.5 2.962 1.498l.638 1.06.638-1.06c.66-.999 1.65-1.498 2.96-1.498 1.13 0 2.043.395 2.74 1.164.675.77 1.012 1.81 1.012 3.12z"/></svg>',
        telegram: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M11.944 0A12 12 0 000 12a12 12 0 0012 12 12 12 0 0012-12A12 12 0 0012 0a12 12 0 00-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 01.171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z"/></svg>',
        discord: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1569 2.4189z"/></svg>',
        youtube: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M23.498 6.186a3.016 3.016 0 00-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 00.502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 002.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 002.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z"/></svg>',
        tiktok: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M12.525.02c1.31-.02 2.61-.01 3.91-.02.08 1.53.63 3.09 1.75 4.17 1.12 1.11 2.7 1.62 4.24 1.79v4.03c-1.44-.05-2.89-.35-4.2-.97-.57-.26-1.1-.59-1.62-.93-.01 2.92.01 5.84-.02 8.75-.08 1.4-.54 2.79-1.35 3.94-1.31 1.92-3.58 3.17-5.91 3.21-1.43.08-2.86-.31-4.08-1.03-2.02-1.19-3.44-3.37-3.65-5.71-.02-.5-.03-1-.01-1.49.18-1.9 1.12-3.72 2.58-4.96 1.66-1.44 3.98-2.13 6.15-1.72.02 1.48-.04 2.96-.04 4.44-.99-.32-2.15-.23-3.02.37-.63.41-1.11 1.04-1.36 1.75-.21.51-.15 1.07-.14 1.61.24 1.64 1.82 3.02 3.5 2.87 1.12-.01 2.19-.66 2.77-1.61.19-.33.4-.67.41-1.06.1-1.79.06-3.57.07-5.36.01-4.03-.01-8.05.02-12.07z"/></svg>',
        nip05: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z"/></svg>'
      };
      return icons[platform] || '';
    }

    // Fetch a person's latest event of one kind from a relay
    function fetchEventByKind(relayUrl, pubkey, kind) {
      return new Promise(function(resolve, reject) {
        var ws;
        var timeout = setTimeout(function() { if (ws) ws.close(); reject(new Error('timeout')); }, 8000);
        try { ws = new WebSocket(relayUrl); } catch(e) { clearTimeout(timeout); reject(e); return; }
        var subId = 'vp_' + Math.random().toString(36).slice(2, 8);
        ws.onopen = function() {
          ws.send(JSON.stringify(['REQ', subId, { kinds: [kind], authors: [pubkey], limit: 1 }]));
        };
        ws.onmessage = function(msg) {
          try {
            var data = JSON.parse(msg.data);
            if (data[0] === 'EVENT' && data[1] === subId) {
              clearTimeout(timeout);
              ws.send(JSON.stringify(['CLOSE', subId]));
              ws.close();
              resolve(data[2]);
            } else if (data[0] === 'EOSE' && data[1] === subId) {
              clearTimeout(timeout);
              ws.close();
              resolve(null);
            }
          } catch(e) {}
        };
        ws.onerror = function() { clearTimeout(timeout); reject(new Error('ws error')); };
        // A relay that hangs up without answering has nothing for us; don't
        // make the caller wait out the timeout.
        ws.onclose = function() { clearTimeout(timeout); reject(new Error('ws closed')); };
      });
    }

    function tryParseJSON(s) {
      try { return JSON.parse(s); } catch(e) { return null; }
    }

    // Render profile header
    function renderProfile(profile) {
      var el = document.getElementById('profile-header');
      if (!profile) { el.style.display = 'none'; return; }
      var content = tryParseJSON(profile.content);
      if (!content || typeof content !== 'object') { el.style.display = 'none'; return; }

      // Profiles come from relays, so a field may not be text; only text is used.
      function text(v) { return typeof v === 'string' ? v : ''; }
      var name = text(content.display_name) || text(content.displayName) || text(content.name) || NPUB.slice(0, 12) + '...';
      var avatar = text(content.picture) || text(content.image);
      var nip05 = text(content.nip05);
      var divineNip05 = '';

      // Check if they have a divine.video NIP-05
      if (nip05 && nip05.endsWith('@divine.video')) {
        var local = nip05.split('@')[0];
        if (local && local !== '_') {
          divineNip05 = 'https://' + local + '.divine.video';
        }
      }

      var profileLink = divineNip05 || 'https://divine.video/profile/' + NPUB;

      var html = '';
      if (avatar) {
        html += '<img class="avatar" src="' + esc(avatar) + '" alt="">';
        // Set OG image dynamically
        var ogImg = document.querySelector('meta[property="og:image"]');
        if (!ogImg) {
          ogImg = document.createElement('meta');
          ogImg.setAttribute('property', 'og:image');
          document.head.appendChild(ogImg);
        }
        ogImg.setAttribute('content', avatar);
        var twImg = document.querySelector('meta[name="twitter:image"]');
        if (!twImg) {
          twImg = document.createElement('meta');
          twImg.setAttribute('name', 'twitter:image');
          document.head.appendChild(twImg);
        }
        twImg.setAttribute('content', avatar);
      } else {
        html += '<div class="avatar-placeholder">&#9787;</div>';
      }

      html += '<div class="profile-info">';
      html += '<div class="display-name">' + esc(name) + '</div>';
      if (nip05) {
        html += '<div class="nip05">' + esc(nip05) + '</div>';
      }
      html += '<div class="npub-display">' + esc(NPUB) + '</div>';
      html += '<div class="profile-links">';
      html += '<a href="' + esc(profileLink) + '" target="_blank">View on Divine ↗</a>';
      html += '</div>';
      html += '</div>';

      el.innerHTML = html;
      el.style.display = 'flex';
      el.classList.remove('loading');
      var avatarImg = el.querySelector('.avatar');
      if (avatarImg) avatarImg.onerror = function() { this.style.display = 'none'; };
    }

    // Render other verified identities
    function renderOtherIdentities(results) {
      var el = document.getElementById('other-identities');
      if (!results || results.length === 0) { el.style.display = 'none'; return; }

      var html = '<div class="other-identities">';
      html += '<div class="section-title">All Verified Identities</div>';

      for (var i = 0; i < results.length; i++) {
        var r = results[i];
        var icon = platformIconHtml(r.platform);
        var label = PLATFORM_LABELS[r.platform] || r.platform;
        var link = r._proofUrl ? '<a href="' + esc(r._proofUrl) + '" target="_blank" rel="noopener">proof ↗</a>' : '';
        var status = r.verified ? '&#9989;' : '&#10060;';
        var isCurrent = (r.platform === CURRENT_PLATFORM && r.identity === CURRENT_IDENTITY);

        html += '<div class="identity-item"' + (isCurrent ? ' style="background:rgba(39,197,139,0.1);border-radius:12px;padding:8px 12px;"' : '') + '>';
        html += '<div class="platform-icon">' + icon + '</div>';
        html += '<div class="claim-details" style="flex:1;min-width:0;">';
        html += '<div class="claim-platform">' + esc(label) + '</div>';
        html += '<div class="claim-identity">' + esc(r.identity) + '</div>';
        html += '<div class="claim-links">' + link + '</div>';
        html += '</div>';
        html += '<div class="claim-status">' + status + '</div>';
        html += '</div>';
      }

      html += '</div>';
      el.innerHTML = html;
      el.style.display = 'block';
    }

    // The linked accounts on an event, skipping anything that isn't a
    // well-formed ['i', 'platform:identity', proof] tag. Events come from
    // relays, so one malformed entry mustn't hide the others.
    function linkedAccountClaims(event) {
      var supportedPlatforms = ${JSON.stringify(VALID_PLATFORMS)};
      var tags = event && Array.isArray(event.tags) ? event.tags : [];
      var claims = [];
      for (var i = 0; i < tags.length; i++) {
        var t = tags[i];
        if (!Array.isArray(t) || t[0] !== 'i' || typeof t[1] !== 'string' || typeof t[2] !== 'string' || !t[1] || !t[2]) continue;
        var parts = t[1].split(':');
        if (supportedPlatforms.indexOf(parts[0]) === -1) continue;
        claims.push({ platform: parts[0], identity: parts.slice(1).join(':'), proof: t[2], pubkey: PUBKEY });
      }
      return claims;
    }

    // Main: fetch the profile and the linked accounts, and check them
    async function init() {
      var identityEvent = null;
      var profile = null;
      var headerShown = false;
      function orNull() { return null; }
      // Show the header as soon as a profile arrives, without waiting for the
      // identity event or for the other relays.
      function showHeader(found) {
        if (found && !headerShown) {
          renderProfile(found);
          headerShown = true;
        }
        return found;
      }
      for (var i = 0; i < RELAYS.length; i++) {
        // Ask each relay for both events at once; a relay that fails or has
        // neither just leaves them for the next one.
        var found = await Promise.all([
          identityEvent || fetchEventByKind(RELAYS[i], PUBKEY, 10011).catch(orNull),
          profile || fetchEventByKind(RELAYS[i], PUBKEY, 0).catch(orNull).then(showHeader),
        ]);
        identityEvent = found[0];
        profile = found[1];
        // Keep going until both are found: the linked accounts live in the
        // identity event, the name, picture and NIP-05 in the profile.
        if (identityEvent && profile) break;
      }
      if (!headerShown) renderProfile(null);

      // Older profiles kept the linked accounts on the profile itself.
      var claims = linkedAccountClaims(identityEvent || profile);
      if (claims.length === 0) return;

      // Show loading state
      var el = document.getElementById('other-identities');
      el.innerHTML = '<div class="other-identities"><div class="section-title">All Verified Identities</div><div class="identity-loading"><div class="spinner"></div> Verifying ' + claims.length + ' identity claim(s)...</div></div>';
      el.style.display = 'block';

      // Check at most VERIFY_BATCH_SIZE claims per request (the server's limit),
      // all batches at once so the wait is the slowest batch, not the sum.
      // A batch that fails is left out; the accounts the others checked still show.
      var batches = [];
      for (var b = 0; b < claims.length; b += VERIFY_BATCH_SIZE) {
        batches.push(claims.slice(b, b + VERIFY_BATCH_SIZE));
      }
      var checked = await Promise.all(batches.map(async function(batch) {
        var batchResults = [];
        try {
          var resp = await fetch(API + '/verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ claims: batch }),
          });
          var data = await resp.json();
          if (!data || !Array.isArray(data.results)) return batchResults;
          for (var k = 0; k < data.results.length; k++) {
            var claim = batch[k];
            if (!claim) continue;
            data.results[k]._proofUrl = proofUrl(claim.platform, data.results[k].canonical_identity || claim.identity, data.results[k].canonical_proof || claim.proof);
            batchResults.push(data.results[k]);
          }
        } catch(e) { /* leave this batch out */ }
        return batchResults;
      }));
      // Batches keep their order, so the list reads in the order of the tags.
      var results = [].concat.apply([], checked);

      // Also check the NIP-05, which lives in the profile. If its check fails,
      // show it as not verified rather than dropping it.
      var content = profile ? tryParseJSON(profile.content) : null;
      var nip05 = content && typeof content.nip05 === 'string' ? content.nip05 : '';
      if (results.length > 0 && nip05) {
        try {
          var n5resp = await fetch(API + '/nip05/verify?name=' + encodeURIComponent(nip05) + '&pubkey=' + PUBKEY);
          var n5data = await n5resp.json();
          results.unshift({ platform: 'nip05', identity: nip05, verified: n5data.verified, error: n5data.error, cached: n5data.cached, _proofUrl: null });
        } catch(e) {
          results.unshift({ platform: 'nip05', identity: nip05, verified: false, error: 'NIP-05 check failed', cached: false, _proofUrl: null });
        }
      }

      if (results.length === 0) {
        el.innerHTML = '';
        el.style.display = 'none';
        return;
      }
      renderOtherIdentities(results);
    }

    init();
  })();
  </script>
</body>
</html>`
}

export default verify
