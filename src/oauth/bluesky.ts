import type { Bindings, OAuthState, SignInCallbackResult } from '../types'
import { generatePKCE, generateRandomString, generateDPoPKeyPair, importDPoPPrivateKey, createDPoPProof } from './crypto'
import { storeOAuthState, getOAuthState, deleteOAuthState } from './state'
import { holdSignIn } from './signin-records'
import { getHandleFromDidDocument, getPdsEndpoint, resolveDidDocument, resolveHandle } from '../atproto'
import { isSafeUrl } from '../utils/validation'
import { fetchPublic } from '../utils/safe-fetch'
import { PlatformUnavailableError, fetchFromPlatform, throwIfUnanswered } from '../platforms/base'
import { signInLinksAreOff } from './signin-switch'

// The AT Protocol OAuth spec requires both metadata documents to answer
// "HTTP 200 (not 2xx or redirect)", so these two fetches follow no redirect: a
// redirect comes back as a non-ok answer. A server that doesn't answer or can't
// be reached is an outage rather than a "no", so it throws a
// PlatformUnavailableError.
async function fetchMetadata(label: string, url: string): Promise<Response> {
  const response = await fetchFromPlatform(label, url, { redirect: 'manual' })
  throwIfUnanswered(response, label)
  return response
}

// The authorization server a PDS (resource server) declares.
async function pdsAuthorizationServer(pdsUrl: string): Promise<string | null> {
  const resourceResp = await fetchMetadata('Bluesky PDS metadata', `${pdsUrl}/.well-known/oauth-protected-resource`)
  if (!resourceResp.ok) return null
  let resourceMeta: { authorization_servers?: string[] } | null
  try {
    resourceMeta = await resourceResp.json() as typeof resourceMeta
  } catch { return null }
  const issuer = resourceMeta?.authorization_servers?.[0]
  if (!issuer || !isSafeUrl(issuer)) return null
  return issuer
}

// Sign-in can't start without the account or its server, so a lookup that
// didn't answer stops it the same way one that found nothing does. It's logged
// so an outage can be told apart from a handle that doesn't exist.
async function orNullIfUnanswered<T>(lookup: Promise<T | null>): Promise<T | null> {
  try {
    return await lookup
  } catch (err) {
    if (!(err instanceof PlatformUnavailableError)) throw err
    // The message names the lookup and its status, never the handle or a URL.
    console.warn('Bluesky sign-in discovery:', err.message)
    return null
  }
}

// AT Protocol OAuth: discover the authorization server for a handle
async function resolveAuthServer(handle: string): Promise<{
  did: string
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  pushedAuthorizationRequestEndpoint: string
} | null> {
  // 1. Resolve handle to PDS
  const did = await orNullIfUnanswered(resolveHandle(handle))
  if (!did) return null

  // 2. Get PDS from DID document
  const didDoc = await orNullIfUnanswered(resolveDidDocument(did))
  if (!didDoc) return null
  const pdsUrl = getPdsEndpoint(didDoc)
  if (!pdsUrl) return null

  // 3. Get authorization server from PDS resource metadata
  const issuer = await orNullIfUnanswered(pdsAuthorizationServer(pdsUrl))
  if (!issuer) return null

  // 4. Get authorization server metadata
  const authResp = await orNullIfUnanswered(
    fetchMetadata('Bluesky authorization server metadata', `${issuer}/.well-known/oauth-authorization-server`),
  )
  if (!authResp?.ok) return null
  let authMeta: {
    issuer: string
    authorization_endpoint: string
    token_endpoint: string
    pushed_authorization_request_endpoint: string
  } | null
  try {
    authMeta = await authResp.json() as typeof authMeta
  } catch { return null }

  // The metadata must describe the server it was fetched from
  if (!authMeta || authMeta.issuer !== issuer) return null

  // Validate all discovered endpoints are safe HTTPS URLs
  if (!isSafeUrl(authMeta.authorization_endpoint) ||
      !isSafeUrl(authMeta.token_endpoint) ||
      !isSafeUrl(authMeta.pushed_authorization_request_endpoint)) {
    return null
  }

  return {
    did,
    issuer: authMeta.issuer,
    authorizationEndpoint: authMeta.authorization_endpoint,
    tokenEndpoint: authMeta.token_endpoint,
    pushedAuthorizationRequestEndpoint: authMeta.pushed_authorization_request_endpoint,
  }
}

// Bluesky sign-in discovers each account's own authorization server at
// request time, so the only fixed setting startBlueskyOAuth needs up front is
// the redirect base it registers as its client_id and callback. /platforms
// uses this so the page knows whether to offer Bluesky sign-in, and the
// start step uses it too. A platform whose links are switched off
// (signin-switch.ts) isn't offered either.
export function isBlueskyOAuthUsable(env: Bindings): boolean {
  return !!env.OAUTH_REDIRECT_BASE && !signInLinksAreOff(env, 'bluesky')
}

export async function startBlueskyOAuth(
  env: Bindings,
  pubkey: string,
  handle: string,
  returnUrl: string,
  startCheck: string | undefined,
): Promise<Response> {
  if (!isBlueskyOAuthUsable(env)) {
    return new Response(JSON.stringify({ error: signInLinksAreOff(env, 'bluesky') ? 'Sign-in for Bluesky is switched off right now.' : 'OAuth not configured' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  // Discover authorization server
  const authServer = await resolveAuthServer(handle)
  if (!authServer) {
    return new Response(JSON.stringify({ error: 'Could not discover Bluesky authorization server for this handle' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  const { verifier, challenge } = await generatePKCE()
  const stateId = generateRandomString(16)
  const { publicJwk, privateJwk } = await generateDPoPKeyPair()

  const redirectUri = `${env.OAUTH_REDIRECT_BASE}/auth/bluesky/callback`
  // client_id is the URL to client metadata (hosted by this worker)
  const clientId = `${env.OAUTH_REDIRECT_BASE}/auth/bluesky/client-metadata.json`

  // Store state with DPoP keys
  const state: OAuthState = {
    platform: 'bluesky',
    pubkey,
    codeVerifier: verifier,
    returnUrl,
    createdAt: Date.now(),
    dpopPrivateJwk: privateJwk,
    dpopPublicJwk: publicJwk,
    issuer: authServer.issuer,
    tokenEndpoint: authServer.tokenEndpoint,
    did: authServer.did,
    handle: handle.toLowerCase(),
    ...(startCheck ? { startCheck } : {}),
  }
  await storeOAuthState(env.CACHE_KV, stateId, state)

  // PAR: Push Authorization Request (required by AT Protocol OAuth)
  const privateKey = await importDPoPPrivateKey(privateJwk)
  const dpopProof = await createDPoPProof(
    privateKey,
    publicJwk,
    'POST',
    authServer.pushedAuthorizationRequestEndpoint,
  )

  const parBody = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: 'atproto',
    state: stateId,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    login_hint: handle,
  })

  const parEndpoint = authServer.pushedAuthorizationRequestEndpoint

  async function postPar(proof: string): Promise<Response | null> {
    try {
      return await fetchPublic(parEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'DPoP': proof,
        },
        body: parBody,
      })
    } catch (err) {
      // Log only the error kind so neither the authorization server URL nor
      // the handle can leak through a network error message.
      console.error('Bluesky PAR unreachable:', err instanceof Error ? err.name : typeof err)
      return null
    }
  }

  // AT Protocol OAuth requires DPoP nonce exchange: the auth server rejects
  // the first PAR request with a use_dpop_nonce error and a DPoP-Nonce header.
  // We retry once with the nonce included in the DPoP proof.
  let parResp = await postPar(dpopProof)

  if (parResp && !parResp.ok) {
    const dpopNonce = parResp.headers.get('DPoP-Nonce')
    if (dpopNonce) {
      const dpopProofWithNonce = await createDPoPProof(
        privateKey,
        publicJwk,
        'POST',
        authServer.pushedAuthorizationRequestEndpoint,
        dpopNonce,
      )
      parResp = await postPar(dpopProofWithNonce)
    }
  }

  if (!parResp) {
    return new Response(JSON.stringify({ error: 'Bluesky authorization request failed' }), {
      status: 502,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  if (!parResp.ok) {
    let detail = ''
    try { detail = await parResp.text() } catch {}
    // Log only the authorization server's error code, not its full response
    // body, the way a provider's sign-in error code is logged in
    // src/routes/auth.ts.
    let errorCode = 'other'
    try {
      const parsed = JSON.parse(detail) as { error?: unknown }
      if (typeof parsed.error === 'string' && /^[a-z_]{1,64}$/.test(parsed.error)) errorCode = parsed.error
    } catch {}
    console.error('Bluesky PAR failed:', parResp.status, errorCode)
    return new Response(JSON.stringify({ error: 'Bluesky authorization request failed', status: parResp.status, detail }), {
      status: 502,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  let parData: { request_uri?: string } | null
  try {
    parData = await parResp.json() as typeof parData
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid response from Bluesky authorization server' }), {
      status: 502,
      headers: { 'Content-Type': 'application/json' },
    })
  }
  if (!parData?.request_uri) {
    return new Response(JSON.stringify({ error: 'Missing request_uri from Bluesky authorization server' }), {
      status: 502,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  // Redirect to authorization endpoint
  const authParams = new URLSearchParams({
    client_id: clientId,
    request_uri: parData.request_uri,
  })

  return Response.redirect(`${authServer.authorizationEndpoint}?${authParams}`, 302)
}

export async function handleBlueskyCallback(
  env: Bindings,
  code: string,
  stateId: string,
  iss: string,
): Promise<SignInCallbackResult> {
  const state = await getOAuthState(env.CACHE_KV, stateId)
  if (!state || state.platform !== 'bluesky') {
    return { success: false, returnUrl: '/', error: 'Invalid or expired OAuth state' }
  }

  await deleteOAuthState(env.CACHE_KV, stateId)

  // Verify issuer matches
  if (iss !== state.issuer) {
    return { success: false, returnUrl: state.returnUrl, error: 'Issuer mismatch' }
  }

  if (!state.dpopPrivateJwk || !state.dpopPublicJwk || !state.tokenEndpoint || !env.OAUTH_REDIRECT_BASE) {
    return { success: false, returnUrl: state.returnUrl, error: 'Incomplete OAuth state' }
  }

  const privateKey = await importDPoPPrivateKey(state.dpopPrivateJwk)
  const clientId = `${env.OAUTH_REDIRECT_BASE}/auth/bluesky/client-metadata.json`
  const redirectUri = `${env.OAUTH_REDIRECT_BASE}/auth/bluesky/callback`

  // Exchange code for token with DPoP
  const dpopProof = await createDPoPProof(
    privateKey,
    state.dpopPublicJwk,
    'POST',
    state.tokenEndpoint,
  )

  const tokenResp = await fetchPublic(state.tokenEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'DPoP': dpopProof,
    },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: state.codeVerifier,
    }),
  })

  if (!tokenResp.ok) {
    // Handle DPoP nonce requirement (common in AT Proto)
    const dpopNonce = tokenResp.headers.get('DPoP-Nonce')
    if (dpopNonce && tokenResp.status === 400) {
      // Retry with nonce
      const dpopProofRetry = await createDPoPProof(
        privateKey,
        state.dpopPublicJwk,
        'POST',
        state.tokenEndpoint,
        dpopNonce,
      )

      const retryResp = await fetchPublic(state.tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'DPoP': dpopProofRetry,
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: clientId,
          code_verifier: state.codeVerifier,
        }),
      })

      if (!retryResp.ok) {
        return { success: false, returnUrl: state.returnUrl, error: 'Bluesky token exchange failed' }
      }

      return await processBlueskyToken(retryResp, state, env)
    }

    return { success: false, returnUrl: state.returnUrl, error: 'Bluesky token exchange failed' }
  }

  return await processBlueskyToken(tokenResp, state, env)
}

async function confirmedHandle(did: string, state: OAuthState): Promise<string | null> {
  const failed = (check: string) => {
    console.warn(`Bluesky sign-in not confirmed: ${check}`)
    return null
  }
  if (!state.did || !state.handle) return failed('state')
  if (did !== state.did) return failed('account')
  try {
    const didDoc = await resolveDidDocument(did)
    if (!didDoc) return failed('did_document')
    const pdsUrl = getPdsEndpoint(didDoc)
    if (!pdsUrl || await pdsAuthorizationServer(pdsUrl) !== state.issuer) return failed('authorization_server')
    // The first handle a DID document lists is the one it claims
    if (getHandleFromDidDocument(didDoc)?.toLowerCase() !== state.handle) return failed('handle')
    return state.handle
  } catch (err) {
    return failed(err instanceof PlatformUnavailableError ? 'lookup_unavailable' : 'lookup')
  }
}

async function processBlueskyToken(
  tokenResp: Response,
  state: OAuthState,
  env: Bindings,
): Promise<SignInCallbackResult> {
  let tokenData: { sub?: string } | null
  try {
    tokenData = await tokenResp.json() as typeof tokenData
  } catch {
    return { success: false, returnUrl: state.returnUrl, error: 'Invalid response from Bluesky token endpoint' }
  }

  // sub is the user's DID
  const did = tokenData?.sub
  if (!did) {
    return { success: false, returnUrl: state.returnUrl, error: 'No DID in token response' }
  }

  // Confirm the account, as the AT Protocol OAuth spec requires: it is the one
  // the sign-in started with, its PDS uses the authorization server the sign-in
  // went through, and its DID document claims the handle the person entered.
  const handle = await confirmedHandle(did, state)
  if (!handle) {
    return { success: false, returnUrl: state.returnUrl, error: 'Bluesky account not confirmed' }
  }

  // Saving the link (and tidying up after earlier sign-ins) happens once the
  // owner confirms it. Until the switch, it is also saved unconfirmed now.
  return holdSignIn(env, state, { platform: 'bluesky', identity: handle, account_id: did, handle })
}

export function blueskyClientMetadata(baseUrl: string): object {
  return {
    client_id: `${baseUrl}/auth/bluesky/client-metadata.json`,
    client_name: 'Divine Identity Verification',
    client_uri: baseUrl,
    redirect_uris: [`${baseUrl}/auth/bluesky/callback`],
    grant_types: ['authorization_code'],
    response_types: ['code'],
    scope: 'atproto',
    token_endpoint_auth_method: 'none',
    application_type: 'web',
    dpop_bound_access_tokens: true,
  }
}
