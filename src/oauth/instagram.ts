// Instagram professional accounts can prove control without granting publishing access.
import type { Bindings, SignInCallbackResult } from '../types'
import { generateRandomString } from './crypto'
import { deleteOAuthState, getOAuthState, storeOAuthState } from './state'
import { holdSignIn } from './signin-records'
import { signInLinksAreOff } from './signin-switch'

export function isInstagramOAuthUsable(env: Bindings): boolean {
  return env.INSTAGRAM_OAUTH_ENABLED === 'true' && !!env.INSTAGRAM_CLIENT_ID &&
    !!env.INSTAGRAM_CLIENT_SECRET && !!env.OAUTH_REDIRECT_BASE &&
    env.SIGNIN_CONFIRMATION === 'required' && !signInLinksAreOff(env, 'instagram')
}

const redirectUri = (env: Bindings) => `${env.OAUTH_REDIRECT_BASE}/auth/instagram/callback`

export async function startInstagramOAuth(env: Bindings, pubkey: string, returnUrl: string, startCheck?: string) {
  if (!isInstagramOAuthUsable(env) || !env.INSTAGRAM_CLIENT_ID || !startCheck) {
    return Response.json({ error: 'Instagram sign-in unavailable' }, { status: 503 })
  }
  const state = generateRandomString(32)
  await storeOAuthState(env.CACHE_KV, state, {
    platform: 'instagram', pubkey, returnUrl, startCheck, createdAt: Date.now(), codeVerifier: '',
  })
  const query = new URLSearchParams({
    client_id: env.INSTAGRAM_CLIENT_ID, response_type: 'code', redirect_uri: redirectUri(env),
    scope: 'instagram_business_basic', state, enable_fb_login: '0', force_authentication: '1',
  })
  return Response.redirect(`https://www.instagram.com/oauth/authorize?${query}`, 302)
}

function accessToken(response: unknown): string | null {
  if (!response || typeof response !== 'object') return null
  if ('data' in response) {
    if ('access_token' in response || !Array.isArray(response.data) || response.data.length !== 1) return null
    response = response.data[0]
  }
  if (!response || typeof response !== 'object' || !('access_token' in response)) return null
  return typeof response.access_token === 'string' && response.access_token.trim() ? response.access_token : null
}

export async function handleInstagramCallback(env: Bindings, code: string, id: string): Promise<SignInCallbackResult> {
  const state = await getOAuthState(env.CACHE_KV, id)
  if (state?.platform !== 'instagram' || !state.startCheck) {
    return { success: false, returnUrl: '/', error: 'Invalid or expired OAuth state' }
  }
  await deleteOAuthState(env.CACHE_KV, id)
  const failed = { success: false as const, returnUrl: state.returnUrl, error: 'Could not confirm Instagram account' }
  if (!isInstagramOAuthUsable(env) || !env.INSTAGRAM_CLIENT_ID || !env.INSTAGRAM_CLIENT_SECRET) return failed
  const body = new FormData()
  body.set('client_id', env.INSTAGRAM_CLIENT_ID)
  body.set('client_secret', env.INSTAGRAM_CLIENT_SECRET)
  body.set('grant_type', 'authorization_code')
  body.set('redirect_uri', redirectUri(env))
  body.set('code', code)
  const exchange = await fetch('https://api.instagram.com/oauth/access_token', {
    method: 'POST', body, redirect: 'error',
  })
  if (!exchange.ok) return failed
  const token = accessToken(await exchange.json())
  if (!token) return failed
  const profile = await fetch('https://graph.instagram.com/v23.0/me?fields=id,username', {
    headers: { Authorization: `Bearer ${token}` }, redirect: 'error',
  })
  if (!profile.ok) return failed
  const user = await profile.json() as { id?: unknown; username?: unknown } | null
  if (typeof user?.id !== 'string' || !/^[0-9]+$/.test(user.id) ||
      typeof user.username !== 'string' || !/^[a-z0-9._]{1,30}$/i.test(user.username)) return failed
  // Only the ID and public username reach the pending owner confirmation.
  return holdSignIn(env, state, { platform: 'instagram', identity: user.username, account_id: user.id })
}
