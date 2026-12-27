// ABOUTME: Checks whether X can still find the stable ID saved with a sign-in link.
import { discardBody, fetchFromPlatform, PlatformUnavailableError, readJson, withinTimeBudget } from '../platforms/base'
import type { Bindings } from '../types'

const UNKNOWN_TTL_SECONDS = 5 * 60
const LOOKUP_BUDGET_MS = 3000
const NOT_FOUND_TYPES = new Set([
  'https://api.x.com/2/problems/resource-not-found',
  'https://api.twitter.com/2/problems/resource-not-found',
])

type AccountStatus = 'active' | 'gone' | 'unknown'
type LookupBody = {
  data?: { id?: unknown } | null
  errors?: Array<{ type?: string; resource_type?: string; resource_id?: string; value?: string } | null>
}

async function lookUpAccount(accountId: string, token: string): Promise<AccountStatus> {
  const response = await fetchFromPlatform('X account lookup', `https://api.x.com/2/users/${accountId}`, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
    redirect: 'error',
  })
  if (response.status !== 200 && response.status !== 404) {
    await discardBody(response)
    return 'unknown'
  }
  const body = await readJson<LookupBody>(response, 'X account lookup')
  if (response.ok && body?.data?.id === accountId) return 'active'
  if (body?.data != null || !Array.isArray(body?.errors)) return 'unknown'

  // A generic HTTP 404 says nothing about the user. The provider's
  // resource-not-found problem must name this user ID.
  const missing = body.errors.some(problem => {
    if (!problem?.type || !NOT_FOUND_TYPES.has(problem.type) || problem.resource_type !== 'user') return false
    const ids = [problem.resource_id, problem.value].filter(id => id !== undefined)
    return ids.length > 0 && ids.every(id => id === accountId)
  })
  return missing ? 'gone' : 'unknown'
}

function lookupSettings(env: Bindings, accountId: string): { token: string; ttl: number } | undefined {
  const token = env.TWITTER_ACCOUNT_LOOKUP_TOKEN?.trim()
  const configuredTtl = env.TWITTER_ACCOUNT_LOOKUP_TTL_SECONDS?.trim() ?? ''
  const ttl = Number(configuredTtl)
  if (!token || !/^[0-9]{1,19}$/.test(accountId) || !/^[0-9]{4,5}$/.test(configuredTtl)
      || ttl < 3600 || ttl > 86400) return undefined
  return { token, ttl }
}

const cacheKey = (accountId: string) => `x_account_status:${accountId}`

async function remember(env: Bindings, key: string, status: AccountStatus, ttl: number): Promise<void> {
  try {
    await env.CACHE_KV.put(key, status, { expirationTtl: status === 'unknown' ? UNKNOWN_TTL_SECONDS : ttl })
  } catch {
    // A cache write cannot change the provider's answer.
  }
}

/** A fresh X sign-in supersedes an earlier missing-account answer. */
export async function rememberXSignIn(env: Bindings, accountId: string): Promise<void> {
  const settings = lookupSettings(env, accountId)
  if (settings) await remember(env, cacheKey(accountId), 'active', settings.ttl)
}

/** An account stays linked unless X confirms that its saved user ID is missing. */
export async function xAccountIsGone(env: Bindings, accountId: string): Promise<boolean> {
  const settings = lookupSettings(env, accountId)
  if (!settings) return false

  const key = cacheKey(accountId)
  let cached: string | null
  try {
    cached = await env.CACHE_KV.get(key)
  } catch {
    // Without the cache, repeat requests could incur unchecked API spend.
    return false
  }
  if (cached === 'gone') return true
  if (cached === 'active' || cached === 'unknown') return false

  let status: AccountStatus
  try {
    status = await withinTimeBudget(lookUpAccount(accountId, settings.token), LOOKUP_BUDGET_MS, 'X account lookup')
  } catch (err) {
    if (!(err instanceof PlatformUnavailableError)) throw err
    status = 'unknown'
  }

  await remember(env, key, status, settings.ttl)
  return status === 'gone'
}
