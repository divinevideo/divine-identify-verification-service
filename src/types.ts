import type { VerificationMethod, VerificationProvenance } from './identity-link'

export type Bindings = {
  CACHE_KV: KVNamespace
  RATE_LIMIT_KV: KVNamespace
  GITHUB_TOKEN?: string
  // YouTube Data API v3 key — set via wrangler secret put YOUTUBE_API_KEY
  YOUTUBE_API_KEY?: string
  // Discord bot token — set via wrangler secret put DISCORD_BOT_TOKEN
  DISCORD_BOT_TOKEN?: string
  // Discord channel ID for verification messages (e.g. #verify channel in the Divine server)
  DISCORD_VERIFY_CHANNEL_ID?: string
  // OAuth — set via wrangler secret
  TWITTER_CLIENT_ID?: string
  TWITTER_CLIENT_SECRET?: string
  // App-only token for the optional X account recheck. Separate from OAuth sign-in.
  TWITTER_ACCOUNT_LOOKUP_TOKEN?: string
  TWITTER_ACCOUNT_LOOKUP_TTL_SECONDS?: string
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: string
  INSTAGRAM_CLIENT_ID?: string
  INSTAGRAM_CLIENT_SECRET?: string
  INSTAGRAM_OAUTH_ENABLED?: string
  TIKTOK_CLIENT_KEY?: string
  TIKTOK_CLIENT_SECRET?: string
  TIKTOK_OAUTH_ENABLED?: string
  // Base URL for OAuth callbacks (e.g., https://verifier.divine.video)
  OAUTH_REDIRECT_BASE?: string
  // "required" (what wrangler.toml sets, #113) counts only confirmed sign-ins.
  // Unset or "optional" counts unconfirmed sign-ins for a day; any other
  // value, empty included, is treated as "required".
  SIGNIN_CONFIRMATION?: string
  // "query" puts the sign-in's one-time code in the query instead of after the #.
  SIGNIN_CODE_PLACEMENT?: string
  // A Worker secret listing sign-in platforms whose links are withdrawn. Listed
  // platforms' links stop counting and new sign-ins and confirmations are
  // refused, unlike removing credentials, which only stops new sign-ins.
  SIGNIN_LINKS_OFF?: string
  // "off" (unset), "shadow" or "on": whether Divine Confirmation gates access.
  // Any other value is treated as "off".
  CONFIRMATION_GATE?: string
  // A Worker secret listing lowercase hex pubkeys (separated by commas or
  // spaces) that are treated as having Confirmation, in every gate mode,
  // without asking the access service.
  CONFIRMATION_TESTERS?: string
  // A Worker secret listing lowercase hex pubkeys (separated by commas or
  // spaces) that need Confirmation whatever the gate mode. A tester on this
  // list is still a tester.
  CONFIRMATION_REQUIRED?: string
  // Base URL of the access service the gate asks whether a pubkey has Confirmation.
  CONFIRMATION_ACCESS_URL?: string
  // A Worker secret: the bearer token the access service requires.
  CONFIRMATION_ACCESS_TOKEN?: string
}

export type OAuthPlatform = 'twitter' | 'bluesky' | 'youtube' | 'tiktok' | 'instagram'

export interface OAuthState {
  platform: OAuthPlatform
  pubkey: string
  codeVerifier: string
  returnUrl: string
  createdAt: number
  // Bluesky-specific: DPoP keypair (exported JWK) and authorization server
  dpopPrivateJwk?: JsonWebKey
  dpopPublicJwk?: JsonWebKey
  issuer?: string
  tokenEndpoint?: string
  // Bluesky: the account and handle the sign-in started with
  did?: string
  handle?: string
  // Hash of the start secret the client keeps (#113). Absent for a sign-in
  // started without one, which can never be confirmed.
  startCheck?: string
}

export interface OAuthVerification {
  platform: OAuthPlatform
  identity: string
  pubkey: string
  verified: true
  method: 'oauth'
  checked_at: number
  // The provider's permanent account ID: a Bluesky DID, an X user ID, a
  // YouTube channel ID or a TikTok open_id. Bluesky and YouTube handles are
  // checked against it (signin-account.ts); X and TikTok handles aren't yet.
  account_id?: string
  // The linked handle, so unlinking by handle or by DID removes both records.
  handle?: string
  // Set once the account owner confirmed the sign-in (#113). Records without
  // it stop counting when confirmation is required.
  confirmed?: true
  // The confirming event, so a later unlink can tell a newer list from an older one (#76).
  confirm_event_id?: string
  confirm_created_at?: number
  // Stored with no expiry (#90). Set only by storeOAuthVerification, for confirmed Bluesky records.
  kept?: true
  // Saved while the Confirmation gate was on for the owner (the gate was on, or the
  // owner was listed in CONFIRMATION_REQUIRED), so it counts only if confirmed. It is
  // checked only while the gate is on for its owner; then it counts only while they have
  // Confirmation. Records without it are never checked.
  access_required?: true
}

export type Platform = 'github' | 'twitter' | 'mastodon' | 'telegram' | 'bluesky' | 'discord' | 'youtube' | 'tiktok' | 'instagram'

export type VerificationCode =
  | 'discord_invalid_proof_format'
  | 'discord_dm_link'
  | 'discord_channel_link'
  | 'discord_invite_refused'
  | 'discord_not_configured'
  | 'discord_bot_no_access'
  | 'discord_message_not_found'
  | 'discord_api_error'
  | 'discord_author_mismatch'
  | 'discord_message_content_unavailable'
  | 'discord_npub_not_in_message'
  | 'temporarily_unavailable'
  | 'signin_expired'
  | 'signin_account_changed'

export interface VerifyClaim {
  pubkey: string
  platform: Platform
  identity: string
  proof: string
}

export interface VerifyResult {
  platform: Platform
  identity: string
  verified: boolean
  /**
   * Whether this verified claim's owner currently holds Divine Confirmation
   * (standalone or via Supporter). Present only when `verified` is true and
   * Confirmation access could be checked (`true` or `false`); omitted when
   * `verified` is false or when the access service is unconfigured or unavailable.
   */
  confirmed?: boolean
  error?: string
  /**
   * Stable machine-readable reason the claim isn't verified; see
   * PlatformVerifier.verify. `temporarily_unavailable` means it couldn't be
   * checked right now, not that it was rejected.
   */
  code?: VerificationCode
  method?: VerificationMethod
  provenance?: VerificationProvenance
  /** The proof to publish instead of the one sent: tidied, or resolved by the platform check (see PlatformVerifier.verify). */
  canonical_proof?: string
  /** The account to publish instead of the one sent: tidied, or named on the server that holds it (see PlatformVerifier.verify). */
  canonical_identity?: string
  checked_at: number
  cached: boolean
}

export interface CachedResult {
  verified: boolean
  error?: string
  /**
   * Stable machine-readable reason the claim isn't verified; see
   * PlatformVerifier.verify. `temporarily_unavailable` means it couldn't be
   * checked right now, not that it was rejected.
   */
  code?: VerificationCode
  method?: VerificationMethod
  provenance?: VerificationProvenance
  /** Only the platform check's own values; tidied values are worked out per request, never cached. */
  canonical_proof?: string
  canonical_identity?: string
  checked_at: number
  type: 'verified' | 'failed' | 'platform_error'
}

export interface Nip05VerifyResult {
  name: string
  domain: string
  pubkey: string
  verified: boolean
  error?: string
  checked_at: number
  cached: boolean
}

export interface PlatformInfo {
  label: string
  // Whether this deployment offers a verification method for this platform.
  supported: boolean
  // Explicitly false for platforms without a proof post method.
  proof_post?: boolean
  // Whether sign-in (OAuth) is set up for this platform, matching what
  // /auth/:platform/start would do. Present only for the platforms that
  // offer a sign-in path.
  oauth?: boolean
  // Days a confirmed sign-in link on this platform lasts, then the person signs
  // in again. Present where oauth is true.
  signin_expires_after_days?: number
  // What a person needs before a sign-in link counts, while the Divine
  // Confirmation gate is on. Present where oauth is true.
  signin_requires?: 'confirmation'
}

export interface SignInCallbackResult {
  success: boolean
  returnUrl: string
  error?: string
  identity?: string
  // The one-time code the owner confirms with, for a sign-in started with a start check.
  confirmCode?: string
}
