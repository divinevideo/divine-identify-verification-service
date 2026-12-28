import type { Bindings, OAuthState, SignInCallbackResult } from '../types'
import { generatePKCE, generateRandomString } from './crypto'
import { storeOAuthState, getOAuthState, deleteOAuthState } from './state'
import { holdSignIn } from './signin-records'
import { signInLinksAreOff } from './signin-switch'

const TWITTER_AUTH_URL = 'https://x.com/i/oauth2/authorize'
const TWITTER_TOKEN_URL = 'https://api.x.com/2/oauth2/token'
const TWITTER_USER_URL = 'https://api.x.com/2/users/me'

// Sign-in only works end to end when every credential is set: the start step
// needs the client ID and redirect base, and the callback's token exchange
// also needs the client secret. The page uses this to decide whether to offer
// Twitter sign-in at all, and the start step uses it so nobody is sent to
// Twitter for a sign-in that cannot finish. A platform whose links are
// switched off (signin-switch.ts) isn't offered either.
export function isTwitterOAuthUsable(env: Bindings): boolean {
  return !!env.TWITTER_CLIENT_ID && !!env.TWITTER_CLIENT_SECRET && !!env.OAUTH_REDIRECT_BASE
    && !signInLinksAreOff(env, 'twitter')
}

export async function startTwitterOAuth(
  env: Bindings,
  pubkey: string,
  returnUrl: string,
  startCheck: string | undefined,
): Promise<Response> {
  // The explicit checks after isTwitterOAuthUsable let TypeScript see both values are set.
  if (!isTwitterOAuthUsable(env) || !env.TWITTER_CLIENT_ID || !env.OAUTH_REDIRECT_BASE) {
    return new Response(JSON.stringify({ error: signInLinksAreOff(env, 'twitter') ? 'Sign-in for Twitter is switched off right now.' : 'Twitter OAuth not configured' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  const { verifier, challenge } = await generatePKCE()
  const stateId = generateRandomString(16)

  const state: OAuthState = {
    platform: 'twitter',
    pubkey,
    codeVerifier: verifier,
    returnUrl,
    createdAt: Date.now(),
    ...(startCheck ? { startCheck } : {}),
  }

  await storeOAuthState(env.CACHE_KV, stateId, state)

  const redirectUri = `${env.OAUTH_REDIRECT_BASE}/auth/twitter/callback`
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: env.TWITTER_CLIENT_ID,
    redirect_uri: redirectUri,
    scope: 'users.read tweet.read',
    state: stateId,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  })

  return Response.redirect(`${TWITTER_AUTH_URL}?${params}`, 302)
}

export async function handleTwitterCallback(
  env: Bindings,
  code: string,
  stateId: string,
): Promise<SignInCallbackResult> {
  const state = await getOAuthState(env.CACHE_KV, stateId)
  if (!state || state.platform !== 'twitter') {
    return { success: false, returnUrl: '/', error: 'Invalid or expired OAuth state' }
  }

  await deleteOAuthState(env.CACHE_KV, stateId)

  if (!env.TWITTER_CLIENT_ID || !env.TWITTER_CLIENT_SECRET || !env.OAUTH_REDIRECT_BASE) {
    return { success: false, returnUrl: state.returnUrl, error: 'Twitter OAuth not configured' }
  }

  const redirectUri = `${env.OAUTH_REDIRECT_BASE}/auth/twitter/callback`

  // Exchange code for token
  const tokenResponse = await fetch(TWITTER_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Authorization': `Basic ${btoa(`${env.TWITTER_CLIENT_ID}:${env.TWITTER_CLIENT_SECRET}`)}`,
    },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: env.TWITTER_CLIENT_ID,
      code,
      redirect_uri: redirectUri,
      code_verifier: state.codeVerifier,
    }),
  })

  if (!tokenResponse.ok) {
    return { success: false, returnUrl: state.returnUrl, error: 'Twitter token exchange failed' }
  }

  let tokenData: { access_token?: string }
  try {
    tokenData = await tokenResponse.json() as { access_token?: string }
  } catch {
    return { success: false, returnUrl: state.returnUrl, error: 'Invalid response from Twitter token endpoint' }
  }
  if (!tokenData.access_token) {
    return { success: false, returnUrl: state.returnUrl, error: 'No access token in Twitter response' }
  }

  // Get user info
  const userResponse = await fetch(TWITTER_USER_URL, {
    headers: { 'Authorization': `Bearer ${tokenData.access_token}` },
  })

  if (!userResponse.ok) {
    return { success: false, returnUrl: state.returnUrl, error: 'Failed to fetch Twitter user info' }
  }

  let userData: { data?: { username?: string; id?: string } }
  try {
    userData = await userResponse.json() as { data?: { username?: string; id?: string } }
  } catch {
    return { success: false, returnUrl: state.returnUrl, error: 'Invalid response from Twitter user endpoint' }
  }
  const identity = userData.data?.username
  if (!identity) {
    return { success: false, returnUrl: state.returnUrl, error: 'Twitter did not return a username' }
  }

  // The user ID stays with the account when its username changes, so it's
  // kept with the link to tell this account from a later owner of the name.
  const accountId = userData.data?.id
  return holdSignIn(env, state, { platform: 'twitter', identity, ...(typeof accountId === 'string' && accountId ? { account_id: accountId } : {}) })
}
