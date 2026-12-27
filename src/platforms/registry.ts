import type { PlatformVerifier } from './base'
import type { Bindings, Platform, PlatformInfo } from '../types'
import { GitHubVerifier } from './github'
import { TwitterVerifier } from './twitter'
import { MastodonVerifier } from './mastodon'
import { TelegramVerifier } from './telegram'
import { BlueskyVerifier } from './bluesky'
import { DiscordVerifier } from './discord'
import { YouTubeVerifier } from './youtube'
import { TikTokVerifier } from './tiktok'
import { isTwitterOAuthUsable } from '../oauth/twitter'
import { isBlueskyOAuthUsable } from '../oauth/bluesky'
import { isYouTubeOAuthUsable } from '../oauth/youtube'
import { isInstagramOAuthUsable } from '../oauth/instagram'
import { isTikTokOAuthUsable } from '../oauth/tiktok'

export function getVerifier(platform: Platform, githubToken?: string, youtubeApiKey?: string, discordBotToken?: string, discordVerifyChannelId?: string, cacheKv?: KVNamespace): PlatformVerifier {
  switch (platform) {
    case 'github': return new GitHubVerifier(githubToken)
    case 'twitter': return new TwitterVerifier()
    case 'mastodon': return new MastodonVerifier()
    case 'telegram': return new TelegramVerifier()
    case 'bluesky': return new BlueskyVerifier()
    case 'discord': return new DiscordVerifier(discordBotToken, discordVerifyChannelId)
    case 'youtube': return new YouTubeVerifier(youtubeApiKey, cacheKv)
    case 'instagram': return {
      name: 'instagram', label: 'Instagram',
      async verify() { return { verified: false, error: 'Instagram requires a confirmed sign-in' } },
    }
    case 'tiktok': return new TikTokVerifier()
    default: {
      // A platform added to Platform without a case here fails the typecheck:
      // the claim check calls this outside its try, so a throw would fail every
      // claim in the request, not just this one.
      const unhandled: never = platform
      throw new Error(`Unknown platform: ${unhandled}`)
    }
  }
}

export function getPlatformInfo(opts?: {
  youtubeEnabled?: boolean
  discordEnabled?: boolean
  // Whether sign-in (OAuth) is set up for each sign-in platform, matching
  // what /auth/:platform/start would do. Only read for twitter, bluesky,
  // youtube, instagram and tiktok; other platforms have no sign-in path.
  oauthAvailable?: { twitter?: boolean; bluesky?: boolean; youtube?: boolean; tiktok?: boolean; instagram?: boolean }
  // Days a confirmed sign-in link lasts. Reported on every platform where
  // sign-in is set up (oauth is true), except Bluesky, whose confirmed links
  // last until unlinked.
  signinLifetimeDays?: number
  // Set while the Divine Confirmation gate is on. Reported on every platform
  // where sign-in is set up (oauth is true), whether or not a lifetime is given.
  signinRequires?: 'confirmation'
}): Record<string, PlatformInfo> {
  const platforms: Record<string, PlatformInfo> = {
    github: { label: 'GitHub', supported: true },
    twitter: { label: 'Twitter / X', supported: true, oauth: !!opts?.oauthAvailable?.twitter },
    mastodon: { label: 'Mastodon', supported: true },
    telegram: { label: 'Telegram', supported: true },
    bluesky: { label: 'Bluesky', supported: true, oauth: !!opts?.oauthAvailable?.bluesky },
    // Discord resolves the proof message through the bot API; a server invite cannot
    // bind an account, so without the bot token there is no verification path.
    discord: { label: 'Discord', supported: !!opts?.discordEnabled },
  }
  if (opts?.youtubeEnabled) {
    platforms.youtube = { label: 'YouTube', supported: true, oauth: !!opts?.oauthAvailable?.youtube }
  }
  // TikTok proof posts use TikTok's public oEmbed and need no credentials, so
  // TikTok is always supported; only its sign-in waits for approval (#39).
  platforms.tiktok = { label: 'TikTok', supported: true, oauth: !!opts?.oauthAvailable?.tiktok }
  if (opts?.oauthAvailable?.instagram) {
    platforms.instagram = { label: 'Instagram (professional)', supported: true, oauth: true, proof_post: false }
  }
  const days = opts?.signinLifetimeDays
  if (typeof days === 'number') {
    for (const [name, info] of Object.entries(platforms)) {
      // A confirmed Bluesky link lasts until it is unlinked, so it has no length to report.
      if (info.oauth && name !== 'bluesky') info.signin_expires_after_days = days
    }
  }
  const requires = opts?.signinRequires
  if (requires) {
    for (const info of Object.values(platforms)) {
      if (info.oauth) info.signin_requires = requires
    }
  }
  return platforms
}

// Single source of truth for which platforms and sign-ins this deployment can
// complete. Both GET /platforms and the rendered pages (/, /docs, /lookup)
// read availability through this helper so they cannot disagree.
export function getDeploymentPlatforms(env: Bindings, opts?: {
  tiktokOAuthReviewEnabled?: boolean
  signinLifetimeDays?: number
  signinRequires?: 'confirmation'
}): Record<string, PlatformInfo> {
  return getPlatformInfo({
    youtubeEnabled: !!env.YOUTUBE_API_KEY,
    discordEnabled: !!env.DISCORD_BOT_TOKEN,
    oauthAvailable: {
      twitter: isTwitterOAuthUsable(env),
      bluesky: isBlueskyOAuthUsable(env),
      youtube: isYouTubeOAuthUsable(env),
      instagram: isInstagramOAuthUsable(env),
      tiktok: isTikTokOAuthUsable(env, opts?.tiktokOAuthReviewEnabled),
    },
    signinLifetimeDays: opts?.signinLifetimeDays,
    signinRequires: opts?.signinRequires,
  })
}
