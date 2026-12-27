import type { Bindings } from './types'
import { signInLinksAreOff } from './oauth/signin-switch'
import { getDeploymentPlatforms } from './platforms/registry'

// What this deployment offers, as the landing page, /docs, and /lookup all
// need it. Derived from getDeploymentPlatforms (the same getPlatformInfo call
// GET /platforms uses), so the pages and the API cannot disagree about which
// platforms and sign-in paths this deployment can complete.
export interface PlatformFlags {
  hasDiscord: boolean
  hasYouTube: boolean
  hasTikTok: boolean
  instagramOAuthEnabled?: boolean
  twitterOAuthEnabled: boolean
  blueskyOAuthEnabled: boolean
  youtubeOAuthEnabled: boolean
  tiktokOAuthEnabled: boolean
  // The operator withdrew TikTok's sign-in links, so none of them count, old
  // ones included. /docs uses it to stop saying existing links stay recognized.
  tiktokLinksOff: boolean
}

export interface OAuthPlatform {
  value: string
  name: string
  shortLabel: string
  optionLabel: string
}

// Joins names the way the page's copy reads them: "A", "A and B", "A, B, and C".
export function listInProse(items: string[]): string {
  if (items.length <= 2) return items.join(' and ')
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`
}

export function platformFlags(env: Bindings, tiktokOAuthReviewEnabled: boolean): PlatformFlags {
  const info = getDeploymentPlatforms(env, { tiktokOAuthReviewEnabled })
  return {
    hasDiscord: !!info.discord?.supported,
    hasYouTube: !!info.youtube?.supported,
    hasTikTok: !!info.tiktok?.supported,
    instagramOAuthEnabled: !!info.instagram?.oauth,
    twitterOAuthEnabled: !!info.twitter?.oauth,
    blueskyOAuthEnabled: !!info.bluesky?.oauth,
    youtubeOAuthEnabled: !!info.youtube?.oauth,
    tiktokOAuthEnabled: !!info.tiktok?.oauth,
    tiktokLinksOff: signInLinksAreOff(env, 'tiktok'),
  }
}

// Sign-in platforms, in picker order. Leaves out every platform whose sign-in
// is unconfigured or switched off. The picker and every list of sign-in
// platforms in the copy are built from this one list, so the copy never
// advertises a path the picker omits.
export function oauthPlatformsFor(flags: PlatformFlags): OAuthPlatform[] {
  return [
    ...(flags.twitterOAuthEnabled ? [{ value: 'twitter', name: 'Twitter', shortLabel: 'Twitter/X', optionLabel: 'Twitter / X' }] : []),
    ...(flags.blueskyOAuthEnabled ? [{ value: 'bluesky', name: 'Bluesky', shortLabel: 'Bluesky', optionLabel: 'Bluesky' }] : []),
    ...(flags.youtubeOAuthEnabled ? [{ value: 'youtube', name: 'YouTube', shortLabel: 'YouTube', optionLabel: 'YouTube' }] : []),
    ...(flags.instagramOAuthEnabled ? [{ value: 'instagram', name: 'Instagram', shortLabel: 'Instagram', optionLabel: 'Instagram (professional)' }] : []),
    ...(flags.hasTikTok && flags.tiktokOAuthEnabled ? [{ value: 'tiktok', name: 'TikTok', shortLabel: 'TikTok', optionLabel: 'TikTok' }] : []),
  ]
}
