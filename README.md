# Divine Identity Verification Service

A Cloudflare Worker that verifies [NIP-39](https://github.com/nostr-protocol/nips/blob/master/39.md) external identity claims for Divine. It fetches proof URLs server-side and checks that the claimed npub is present, working around the CORS limits that stop the browser from verifying most platforms directly. When someone links a GitHub, Twitter/X, Bluesky, Mastodon, Telegram, Discord, YouTube, or TikTok account to their Nostr identity, this service confirms the link is real so Divine can show a verified badge instead of a bare click-through.

Divine is a decentralized short-form video app that revives Vine's six-second format on Nostr. Cross-platform verification is how a profile proves it's genuinely the person it claims to be — an open, portable alternative to platform-owned checkmarks.

## Features

- **Eight platforms** — GitHub, Twitter/X, Bluesky, Mastodon, Telegram, Discord, YouTube, and TikTok, verified through a single API.
- **Two verification methods**: a *proof post* containing the user's npub, or an *OAuth login* (Twitter/X, Bluesky, and YouTube) that skips posting entirely. A sign-in link counts only once the Divine account owner confirms it. A new confirmed Bluesky sign-in link saved with its DID is stored until it is unlinked. Account checks do not change the stored record; an inactive account stops counting and counts again if a later check finds it active. Existing Bluesky links keep their original 30-day expiry; after expiry, sign in and confirm once more to get a record with no expiry. Other sign-in links last 30 days from confirmation, and after that you sign in again. A Bluesky sign-in claimed by handle also stops counting once the handle points to another account or no longer resolves (Bluesky's answer is reused for up to an hour, and while Bluesky can't answer, the link keeps counting unless the account's host reports the account inactive). A claim of the account's DID must match the DID saved at sign-in. For a claim by handle or by DID, the account's host is also asked whether the account is still active, and a deleted, deactivated, suspended or taken-down account stops counting. That answer is reused for up to an hour (five minutes for an inactive account), and while the host can't answer, the link keeps counting and the host is asked again after a minute. A YouTube sign-in claimed by handle counts only for the handle spelled as the sign-in saved it, apart from the letter case of A to Z. While a YouTube API key is set, it also stops counting once the handle belongs to another channel or YouTube finds no channel with it (YouTube's answer is reused for up to a day, and while YouTube can't answer, the link keeps counting). A sign-in saved under its channel ID (a channel without a handle) is compared with it exactly, without asking YouTube. TikTok uses proof posts while its production OAuth app is pending. When no sign-in currently counts for a sign-in link (it lapsed, was unlinked, was never confirmed, or never happened), `/verify` answers with the code `signin_expired`. `signin_account_changed` means the handle no longer points to the account that signed in (it was deleted, or now points to another account), or that account is no longer active. On Bluesky, when the handle points to another account, a proof post or identity-link record on that account is checked before this answer, and verifies the claim as usual. A verification of that claim remembered from the last 24 hours also counts. `signin_account_changed` also means, for a YouTube sign-in claimed by handle, that the claim spells the handle differently from the sign-in, beyond the letter case of A to Z. Apps can offer sign-in for either, where `GET /platforms` reports `oauth: true` for that platform.
- **Batch and single verification** — check up to 10 claims in one request, or verify a single claim over JSON or a shareable URL that returns HTML for browsers and JSON for API clients.
- **NIP-05 verification** — confirm that a NIP-05 identifier resolves to a given pubkey.
- **KV caching** — verified claims are cached for 24 hours, failures for 15 minutes, and platform outages for 5 minutes (answered with the code `temporarily_unavailable`, meaning "try again", not a rejection). A Mastodon claim whose own server has gone unanswered on 7 different days, with no answered check in between, is rejected instead; a check that timed out doesn't count as one of those days, and unanswered checks more than 30 days apart start the count again (#124).
- **Limits on platform requests** — each request to a platform gets 5 seconds, counted through the end of its answer, and at most 1 MB of an answer is read. A whole claim's check gets 8 seconds, so a batch waits at most that long on its slowest claim. A platform that doesn't answer in time is reported like any other outage (`temporarily_unavailable`).
- **Rate limiting** — per-IP (60/min), per-pubkey (20/min), and per-platform (30/min) windows guard the Worker and upstream APIs.
- **Interactive landing page:** a self-service verification UI served at `/`, with Nostr login (browser signer, login.divine.video, bunker, or Nostr Connect), Quick Connect OAuth, linking with a post, a Publish step, and a link manager. A public lookup tool is at `/lookup`.
- **Embeddable** — a postMessage NIP-07 bridge lets the flow run inside a trusted Divine iframe using the host's existing signer, so no second login is required.
- **Stateless** — no database; state lives in Cloudflare KV, so the Worker scales horizontally.

## Architecture

The service is a single [Hono](https://hono.dev) app running on Cloudflare Workers (`src/index.ts`). Routes are split by concern under `src/routes/`:

- `POST /verify` — batch verification, up to 10 claims.
- `POST /verify/single` and `POST /api/verify` — single-claim verification (the `/api/verify` alias exists for divine-web compatibility).
- `GET /verify/:platform/*` — URL-based verification; returns HTML for browsers, JSON with `?format=json`.
- `GET /verified/:pubkey` and `GET /verified?platform=&identity=` — read-only badge lookups in the shape verify.divine.video answered: the links a person's current list verifies now, or the pubkey that owns an account.
- `GET /nip05/verify` — NIP-05 lookup.
- `GET /platforms` — list platforms currently available to clients; deployment configuration controls YouTube and Discord availability. Sign-in platforms also report an `oauth` field for whether sign-in is set up, and, where sign-in is set up, `signin_expires_after_days`. Bluesky leaves it out: new confirmed links saved with a DID have no expiry. Account inactivity stops a link counting without changing its stored record.
- `GET /health` and `GET /api/health` — health checks.
- `/auth/*`: sign-in start (`POST /auth/:platform/start`; `GET`, used by app versions that can't confirm, is refused while confirmation is required), provider callbacks, `POST /auth/confirm`, Nostr login, Bluesky client metadata, sign-in status, revoke, and `GET /auth/confirmation-access`, which tells an account signed in with a NIP-98 `Authorization: Nostr` header whether it has Divine Confirmation (`access`: `yes`, `no` or `unavailable`; only the signer's own account is checked). The answer also carries `signin_requires: "confirmation"` exactly when this account needs Confirmation to link by signing in (it is listed in `CONFIRMATION_REQUIRED`, or the gate is `on`), and has no such key otherwise.
- `GET /` — the interactive landing page (returns JSON when the client asks for it).
- `GET /docs` — the API reference.
- `GET /lookup`: the page to look up which accounts a person has linked.

Each platform is a verifier in `src/platforms/` behind a shared interface, wired up in `registry.ts`; adding a platform is a matter of adding a verifier rather than reshaping the service. OAuth handlers live in `src/oauth/`, and shared helpers (caching, rate limiting, validation, npub encoding) live in `src/utils/`.

Verification is layered: the Worker checks any OAuth login record for OAuth-capable platforms first, then the KV cache, and finally fetches the proof from the platform. Bluesky verification also understands AT Protocol identity-link records (`video.divine.identity.link`) alongside proof posts. Results carry provenance describing how the link was confirmed.

The service backs Divine's identity and trust surface: divine-web and Divine mobile call it on demand to render verified badges, and the published verification is written into the user's own signed Nostr identity event (NIP-39), so the proof stays portable and owned by the user rather than by any single platform.

### Linking an account by signing in

1. The client keeps a random start secret: 32 random bytes written as 43 base64url characters. It sends a hash of it, the start check. Both hashes in this flow (the start check and the binding in step 3) are SHA-256 over the UTF-8 text shown, meaning the 43-character strings and not the raw bytes, written as base64url without padding.

   ```http
   POST /auth/bluesky/start
   Content-Type: application/json

   {"pubkey":"<64 hex>","return_url":"https://verifier.divine.video/?signin=<id>","handle":"alice.bsky.social","start_check":"<base64url(sha256('divine-signin-start:' + secret))>"}
   ```

   The answer is `{"url":"https://…"}`, the provider page to open.
2. After the provider, the verifier returns to `return_url` with `platform` and `identity` in the query, and a one-time code after the `#`: `#oauth_confirm=<code>`. The code is valid for 10 minutes. Any of these names already in `return_url` are replaced. While confirmation is optional, the query also carries `oauth_verified=true` for app versions that can't confirm; don't rely on it.

   A sign-in that didn't finish returns with `oauth_error`, a readable reason kept for older app versions (don't parse it), and `oauth_error_code`, a fixed value to branch on:
   - `cancelled`: the person cancelled or declined at the platform;
   - `provider_error`: the platform reported another error;
   - `failed`: the verifier couldn't check the account with the platform;
   - `update_required`: the sign-in was started with `GET /auth/:platform/start`, as older app versions do, which is no longer accepted;
   - `signin_unavailable`: sign-in links for this platform are switched off, so nothing was linked.

   Treat a code you don't know as `failed`. When the verifier can't tell where a sign-in started, or the sign-in fails unexpectedly, it returns to its own page instead.
3. The owner signs their linked-accounts list (kind 10011). The new claim's tag carries a fourth value, `base64url(sha256('divine-signin-confirm:' + code + ':' + start_check))`. The client sends:

   ```http
   POST /auth/confirm
   Content-Type: application/json

   {"code":"<code>","start_secret":"<secret>","event":{…signed kind 10011…}}
   ```

   The answer is `{"linked":true,"platform":"bluesky","identity":"alice.bsky.social"}`. The client then publishes the same event to relays. Errors carry a `code`:
   - `invalid_request` (400: a malformed `code` or `start_secret`);
   - `signin_not_found` (expired or not visible yet; retry briefly);
   - `signin_used`;
   - `signin_wrong_account`;
   - `signin_not_yours`;
   - `signin_claim_mismatch`;
   - `signin_unavailable` (403: sign-in links for this platform are switched off);
   - `invalid_event`.

Return addresses are limited to `https://verifier.divine.video/`, `https://verifyer.divine.video/` and `https://divine.video/app/callback` (any query or fragment).

## Getting started

Requires Node.js 22.12 or newer and a Cloudflare account with [Wrangler](https://developers.cloudflare.com/workers/wrangler/).

```bash
npm install       # install dependencies
npm run dev       # run the Worker locally with Wrangler
npm test          # run the Vitest suite (watch mode)
npm run test:once # run the tests once, for CI
```

The page's nostr-tools code is served from `public/vendor/nostr-tools.mjs`, which is built from the pinned `nostr-tools` version and committed. After changing that version, run `npm run build:vendor` and commit the result. CI runs `npm run check:vendor`, and Wrangler runs it before every deploy, versions upload and `wrangler dev` start. It fails if the file differs from a fresh build; if your `node_modules` doesn't match the lockfile, run `npm ci` first. After a change that removes or changes a function in the module (a nostr-tools upgrade, or an edit to the function list in `scripts/build-browser-vendor.mjs`), fix forward instead of rolling back past it: the server ignores the address's hash, so a browser that cached the newer file may keep using it with the older page.

## Configuration

Configuration lives in `wrangler.toml`.

**KV namespaces** (bound in `wrangler.toml`):

- `CACHE_KV` — verification result cache.
- `RATE_LIMIT_KV` — rate-limit counters.

**Vars:**

- `DISCORD_VERIFY_CHANNEL_ID` — the Discord channel used for message-based Discord verification.
- `TIKTOK_OAUTH_ENABLED` — set to `"true"` only after production OAuth credentials pass an end-to-end check; defaults to `"false"`.
- `SIGNIN_CONFIRMATION`: `"required"` (set in `wrangler.toml`): only confirmed sign-ins count, and `GET /auth/:platform/start` is refused. `"optional"` (the default when unset): a finished sign-in can count unconfirmed for 24 hours when the Confirmation gate is off for that account, so app versions that can't confirm keep working. Capitals and surrounding spaces are ignored. Any other value, empty included, is treated as `"required"` and logged as a warning. `GET /health` reports the mode in effect as `signin_confirmation`.
- `SIGNIN_CODE_PLACEMENT`: `"fragment"` (default) or `"query"`: where the one-time code goes in the return address. Either way, a return with a code keeps none of the fragment the return address carried.

**Secrets** (set with `wrangler secret put …`, never committed):

- `GITHUB_TOKEN` — optional, raises the GitHub API rate limit.
- `YOUTUBE_API_KEY` — enables YouTube verification (the platform is hidden when unset).
- `DISCORD_BOT_TOKEN` — enables message-based Discord verification.
- `TWITTER_CLIENT_ID`, `TWITTER_CLIENT_SECRET` — Twitter/X OAuth 2.0 credentials. Twitter sign-in is offered only when both are set along with `OAUTH_REDIRECT_BASE`; Twitter proof posts work without them.
- `TWITTER_ACCOUNT_LOOKUP_TOKEN`, `TWITTER_ACCOUNT_LOOKUP_TTL_SECONDS` — optional X sign-in account recheck. Set an app-only bearer token and the cache lifetime in whole seconds (3,600–86,400) only after approving X API spend. The verifier uses the saved X user ID. A confirmed missing user answers `signin_account_changed`. Inconclusive responses leave the link valid and are cached for five minutes. The existing controls still set link lifetime and sign-in availability. See [X User Lookup](https://docs.x.com/x-api/users/get-user-by-id) and [X API pricing](https://docs.x.com/x-api/getting-started/pricing).
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` — Google OAuth 2.0 credentials, used for YouTube login. YouTube sign-in is offered only when both are set along with `OAUTH_REDIRECT_BASE` and `YOUTUBE_API_KEY`; otherwise, while `YOUTUBE_API_KEY` is set, YouTube is linked with a post.
- `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET` — TikTok Login Kit credentials.
- `OAUTH_REDIRECT_BASE`: base URL for OAuth callbacks (for example `https://verifier.divine.video`), also used to validate return URLs against open redirects. Its origin's `/` is also accepted as a return address, for staging and local development.
- `SIGNIN_LINKS_OFF`: optional. The sign-in platforms (`twitter`, `bluesky`, `youtube`, `tiktok`) whose sign-in links are switched off, separated by commas or spaces. While a platform is listed, its links stop counting (checks answer `signin_expired`), new sign-ins and confirmations are refused, and `/platforms` reports `oauth: false`. Links are kept, so clearing the secret restores every link that still counts. Set it with `npx wrangler secret put SIGNIN_LINKS_OFF` and clear it with `npx wrangler secret delete SIGNIN_LINKS_OFF`. `GET /health` reports the effective list as `signin_links_off`; unknown names are ignored and logged. Removing a platform's credentials (or setting `TIKTOK_OAUTH_ENABLED` to `"false"`) only stops new sign-ins, and existing links keep counting.
- `CONFIRMATION_GATE`: optional. `off` (the default when unset), `shadow` or `on`. For accounts outside `CONFIRMATION_REQUIRED`, off leaves sign-ins unchanged and shadow checks access at confirmation and logs what the gate would decide without enforcing it. While sign-in confirmation is optional, shadow and on also stop saving a sign-in that has not been confirmed. On requires Divine Confirmation to link an account by signing in, and the public docs and `/platforms` then say so. Capitals and surrounding spaces are ignored. Any other value is treated as `off` and logged as a warning. `GET /health` reports the mode in effect as `confirmation_gate`. With on, a link saved while it was on stops counting while its owner lacks Confirmation; if the access service cannot answer, the link keeps counting. Only links saved when the gate was on for the account are checked. Switching the global gate off lets those links count if otherwise valid, unless the owner is still listed in `CONFIRMATION_REQUIRED`. Set it with `npx wrangler secret put CONFIRMATION_GATE`, like `SIGNIN_LINKS_OFF`, so the mode switches without a deploy.
- `CONFIRMATION_TESTERS`: optional. Pubkeys that are treated as having Confirmation without asking the access service. Lowercase hex, separated by commas or spaces. Uppercase hex is lowercased. An `npub` or any malformed entry is ignored and logged without the entry. Set it with `npx wrangler secret put CONFIRMATION_TESTERS`.
- `CONFIRMATION_REQUIRED`: optional. Pubkeys that need Divine Confirmation while the global `CONFIRMATION_GATE` stays `off`, such as store reviewers. For a listed pubkey the gate behaves as `on`; every other account behaves as the global mode says. Same format as `CONFIRMATION_TESTERS`: lowercase hex separated by commas or spaces, uppercase hex is lowercased, and an `npub` or any malformed entry is ignored and logged by count only. A pubkey on both lists is a tester, so it counts as having Confirmation. Set `CONFIRMATION_ACCESS_URL` and `CONFIRMATION_ACCESS_TOKEN` before listing anyone: without them access can't be checked, so `POST /auth/confirm` refuses a listed account that isn't a tester with `confirmation_unavailable` (503). Links saved while the gate was off or in shadow for that account are unaffected. Start a store review from an account with no sign-in links. To check the list parsed, while the gate is off or in shadow, ask `GET /auth/confirmation-access` signed as that account and look for `signin_requires`. `GET /platforms` and `GET /health` keep reporting the global mode. Set it with `npx wrangler secret put CONFIRMATION_REQUIRED`, so the list changes without a deploy.
- `CONFIRMATION_ACCESS_URL`: the base URL of the access service. The worker calls `GET {CONFIRMATION_ACCESS_URL}/{pubkey}` and expects a JSON object with a boolean `isActive`. Any other answer, a timeout (3 seconds) or a redirect counts as unavailable. Used by the gate for accounts in effective `shadow` or `on` mode, including listed accounts when the global gate is off. `GET /auth/confirmation-access` uses it in any mode. Verified `/verify` results also attach `confirmed: true | false` from this check in any mode (omitted when `verified` is `false` or access is unavailable). Set it with `npx wrangler secret put CONFIRMATION_ACCESS_URL`.
- `CONFIRMATION_ACCESS_TOKEN`: the bearer token sent in the `Authorization` header of that call. Set it with `npx wrangler secret put CONFIRMATION_ACCESS_TOKEN`.

The API reference (`GET /docs`) documents the API with request and response examples. `PRD.md` is the original product brief; its API section predates sign-in and the Discord, YouTube and TikTok verifiers.

## Deployment

```bash
npm run deploy    # wrangler deploy to Cloudflare
```

The Worker is named `divine-identity-verification-service` in `wrangler.toml`. Set the required secrets in the target environment before deploying.

For checked main-branch releases, CI prerequisites, release receipts, safe health
verification, and operator rollback, see [production deployment](docs/production-deployment.md).

---

Part of [Divine](https://divine.video) — your playground for human creativity · [Brand guidelines](https://github.com/divinevideo/brand-guidelines)

### Instagram professional accounts

Account verification uses a separate read-only Instagram Login grant. It requests only `instagram_business_basic`. Add the HTTPS callback at `/auth/instagram/callback` on the configured verifier origin. Use managed settings for `INSTAGRAM_CLIENT_ID` and `INSTAGRAM_CLIENT_SECRET`. Leave `INSTAGRAM_OAUTH_ENABLED` unset until approved and tested. Enabling requires `SIGNIN_CONFIRMATION=required`. Keep the sign-in switch and the subscription rollout independent.

When available, GET /platforms reports `instagram` with `oauth: true` and `proof_post: false`. Creator and business accounts can confirm a link with their signed list. The verifier discards tokens. Handle changes are not rechecked during the sign-in lifetime. Test account changes and unlinking before enabling. Use `SIGNIN_LINKS_OFF` to withdraw existing links. None of these settings authorize publishing or login to Divine.
