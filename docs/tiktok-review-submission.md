# TikTok App Review — Submission Collateral

Use these notes for the TikTok developer portal when submitting the production app for review. See plan Task 6 in `docs/superpowers/plans/2026-06-23-tiktok-oauth-production.md`.

**Config recap (for cross-checking against the portal):**
- App name: Divine Verifier
- Redirect URI: `https://verifier.divine.video/auth/tiktok/callback`
- Scopes: `user.info.basic`, `user.info.profile`
- Privacy: `https://divine.video/privacy` · Terms: `https://divine.video/terms`

---

## 1. Scope justification

Paste into each scope's usage/justification field when requesting scopes for the production app.

### `user.info.basic`
Login Kit authenticates the person who controls the TikTok account. We read the app-specific account ID (`open_id`) and retain it with the verified link when TikTok provides it. The ID remains stable if the account changes its username.

### `user.info.profile`
We read the account's **username** (the public @handle) to display the verified account. If the user chooses **Publish to my profile** in Divine, the signed Nostr profile includes a NIP-39 identity tag of the form `tiktok:<username>`. Verification requires a username from this scope. TikTok access is read-only. Divine discards TikTok access and refresh tokens after the one-time account lookup.

---

## 2. Reviewer instructions

Paste into the review-notes / description field of the submission. The attached demo video shows the same flow end to end.

### What Divine Verifier does
Divine Verifier lets a person prove they own an external social account and attach that proof to their Divine profile. For TikTok, the user signs in with Login Kit, reviews the returned username, and chooses whether to publish the verified link to their Divine profile.

### How to test the TikTok integration
1. Open `https://verifier.divine.video/?tiktok_oauth_review=1` in a web browser. This review URL enables TikTok Quick Connect for one hour so it remains available through the sign-in redirects, while the public picker stays hidden from production users. The review setting is remembered only on the address it was turned on, so open the review page on this exact address rather than an alias domain.
2. Select **Sign in with Divine login** and sign in with the designated Divine test account.
3. Under **Quick Connect**, choose **TikTok** and select **Continue to secure sign-in**.
4. Sign in with the designated TikTok sandbox account and approve the requested access.
5. Back in Divine Verifier, check the displayed TikTok username. Select **Publish to my profile** to publish the link on the test Divine profile, then confirm that the profile shows the linked TikTok account.

The complete end-to-end flow is shown in the attached demo video, recorded on `https://verifier.divine.video`.

### Data we access
- `user.info.basic` — to authenticate the TikTok sign-in and read the app-specific account ID.
- `user.info.profile` — to read the @username, which is the verified identifier.

---

## Open items before submitting
- [ ] Confirm how reviewers will access the dedicated Divine and TikTok sandbox test accounts.
- [ ] Confirm live Terms and Privacy links and the linked-account data disclosure.
- [ ] Complete the flow with the sandbox account and record the demo on `https://verifier.divine.video`, the domain in the submission. See the [TikTok App Review Guidelines](https://developers.tiktok.com/doc/app-review-guidelines/).
- [ ] Confirm the production app has both scopes enabled (plan Task 7, Step 2b).
- [ ] Keep `TIKTOK_OAUTH_ENABLED` set to `"false"` until the approved production credentials pass the Task 7 end-to-end check.
