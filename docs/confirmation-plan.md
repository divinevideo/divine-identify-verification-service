# Divine Confirmation: hand-off

Status as of 2026-12-31. Code references are to main at `c554dfc`. This is the document to pick the work up from: what Confirmation is, what is live, what is merged but not released, and the remaining steps in order, each with what blocks it, where it lives and how to check it is done. Where something is undecided, it says so.

**Responses welcome.** Comment on #159, which tracks the rollout.

## What we're finishing

- Linking an outside account to a Divine profile by **signing in** (Bluesky, X, YouTube, TikTok) becomes part of **Divine Confirmation**.
- Linking by **proof post** stays free for everyone.
- Confirmation will be **sold on its own** and **included with the Supporter membership**.
- A profile with Confirmation (or Supporter) **and** at least one verified link shows a **Confirmed checkmark** that anyone can tap to see the linked accounts. Links without it show as plain **Linked accounts** (decided 2026-12-27, divine-mobile #8278 and #9298).
- Links made before the gate is on keep counting for as long as they last. A Bluesky link confirmed since the 2026-11-23 deploy lasts until it is unlinked; X, YouTube and TikTok links last 30 days.

## Where things stand

**Live in the verifier** (last deployed 2026-12-27, at `ca0a1a3`):
- **The gate (#188), switched off.** The server can require Confirmation for a new sign-in link, and stop a paid link counting if Confirmation lapses. It has off, shadow and on modes, and a tester list that always passes. `/health` reports the mode as `confirmation_gate`.
- **Connected to divine-supporters.** The access secrets are set on both services. On 2026-12-28 a signed `GET /auth/confirmation-access` from a new account answered `{"access":"no"}`, so the verifier is getting real answers. A "yes" from a real Supporter or Confirmation buyer hasn't been checked yet.
- **Confirmation for named accounts (#197).** Accounts listed in `CONFIRMATION_REQUIRED` need Confirmation whatever the gate mode, so store reviewers can see the whole flow while the gate is off for everyone else (step 4). Their own access answer carries `"signin_requires":"confirmation"`. The list isn't set in production, so today this changes nothing.
- **"Do I have Confirmation?" (#194).** A signed-in account can ask about itself only.
- **Bluesky account check (#189, #191).** A Bluesky link stops counting once its account is deleted, deactivated, suspended or taken down. A handle that moved can still be proven with a proof post.
- **Keep Bluesky links until unlinked (#193).**
- **X sign-in is on.** `/platforms` offers it, with a 30-day lifetime. #78, which tracks that decision, is still open.
- **Built, but off:** a check that a signed-in X account still exists (#206), which needs an X app-only credential and a budget decision (#173); and Instagram sign-in for professional accounts (#209), which needs Meta's approval, credentials and `INSTAGRAM_OAUTH_ENABLED`. TikTok sign-in is off until its production review passes (#39), and YouTube is off (#87). Before TikTok or YouTube sign-in is turned on, check the account-check decisions recorded on #173.

**Merged in the verifier, not deployed:**
- **`confirmed` on verified claims (#218).** `/verify` answers say whether the account has Confirmation, which the Confirmed checkmark reads. It works with the gate off, and is left out when the access check can't answer.
- Smaller changes: the shared rate limiter no longer fails requests that land in the same second (#210, for #195); the verifier's page suggests a proof post to copy (#212); and fixes #211 and #213 to #215.

**Live in divine-supporters:**
- **A yes-or-no answer for the verifier (#36)**, which counts an active Supporter membership or a standalone Confirmation purchase (#41).
- **A Confirmation purchase doesn't make someone a Supporter (#37).**

**In the Divine app:**
- **In 1.0.48:** the purchase screen (divine-mobile #11884), behind the `confirmationSignIn` flag, which is off unless a build sets `FF_CONFIRMATION_SIGN_IN`; and unlinking with one signer prompt (#12235).
- **In 1.0.50** (on GitHub since 2026-12-28): the Confirmed checkmark and Linked accounts on profiles (#12673). On other people's profiles it reads only public Supporter status.
- **In 1.0.53** (on GitHub since 2026-12-30): reading `confirmed` from the verifier for other people's profiles, and a reminder to people who move from Confirmation to Supporter to cancel the separate subscription (#12682).
- **The flag is off in 1.0.48, 1.0.50 and 1.0.53.** 1.0.48's release notes say people can buy Confirmation in the app, but the store builds can't show the purchase screen: `codemagic.yaml` passes them a fixed list of settings, and `FF_CONFIRMATION_SIGN_IN` isn't one of them. On 2026-12-31 the U.S. App Store offered 1.0.52.

**On divine.video:** unlinking clears the verifier's record (divine-web #775), and the privacy policy covers proof posts, linking Bluesky by signing in, and Supporter purchases (#813, corrected in #938). Not built yet: the Confirmed checkmark. The decision covers the web too, but divine.video doesn't read `confirmed` and shows linked accounts without it.

**Decided** (divine-supporters #22): the price; that Confirmation is an annual subscription separate from Supporter; that proof posts stay free; and what happens to existing links and on a lapse. The product exists in both stores as `divine.confirmation.annual`. When this was written it wasn't recorded as on sale in either.

## Next steps, in order

Each step names what blocks it, where it lives, and how to tell it is done. Steps 1 to 3 can run in parallel.

**1. Deploy the verifier with #218.** **Before deploying, update the privacy policy** to describe what the Confirmed checkmark makes public, including for Supporters. It also needs to cover signing in with X, and each other service before its sign-in opens (see "Platform reviews"). Deploys are by hand: the automatic deploy workflow (#165) is merged but not switched on (#153). Until this is live, `/verify` answers carry no `confirmed`, which the app's Confirmed checkmark reads for other people's profiles (divine-mobile #12682, in 1.0.53), so someone who bought Confirmation alone may not show one to others. *Check:* `/health` answers with `confirmation_gate` still `off`, and `POST /verify/single` for a verified claim includes `confirmed`. `/health` doesn't show which commit is live, so `confirmed` is the real test. If it's missing from a verified claim, either the deploy didn't take or the access check couldn't answer; a signed `GET /auth/confirmation-access` tells you which.

**2. Check a "yes".** From an account that is a Supporter, a signed `GET /auth/confirmation-access` answers `{"access":"yes"}`. Only the "no" has been checked live.

**3. Get the app release ready.** In divine-mobile:
- **Use the account's own `signin_requires`.** The app reads and stores it (`signInRequiresConfirmation` in `identity_claims_repository.dart`), but no screen uses it: `confirmationSignInRequired` in `confirmation_requirement.dart` still looks only at `/platforms`, which reports the requirement only while the gate is on. Until this is wired up, on the linking screens a listed reviewer account sees plain sign-in first, and meets the offer only after signing in and being refused at confirm. It should be in the release the stores review, so the reviewer sees the offer up front.
- **Bring back "Needs Confirmation".** The app shows it only for the code `signin_needs_confirmation` (`sign_in_lapse.dart`), which the verifier stopped sending in #197. Until the app works it out another way, such as from the account's own access answer, a lapsed Confirmation reads as an expired sign-in, and signing in again is refused. The store review doesn't need this, but it's worth having before the gate goes on.
- **Test a purchase and a restore in each store.** On Google Play, activate the annual base plan first, because a draft plan can't be bought. No released build shows the purchase screen while the flag is off, so use a build with it on. *Check:* a test purchase of Confirmation alone makes the access answer `"yes"`, and doesn't make the account a Supporter.
- **Ship it with `FF_CONFIRMATION_SIGN_IN` on**, while the production gate stays off. This needs a change to `codemagic.yaml`: add the flag to the settings written for store builds ("Write Shorebird dart-defines"). Setting it only in Codemagic's environment does nothing. No sign-in is refused because of it: `/auth/confirm` refuses nobody for Confirmation unless the gate is on or the account is listed (`src/routes/signin-confirm.ts`). It does mean people can buy Confirmation before the gate is on, from the Confirmed checkmark on someone else's profile, once the products are on sale. See question 7.

**4. Store review of that release.** List each store reviewer's test account in `CONFIRMATION_REQUIRED` (lowercase hex pubkeys). Use fresh accounts with no sign-in links, because links saved before an account is listed keep counting. Blocked on step 3. The Apple subscription is submitted with that app version, and the Google Play plan is already active from step 3. *Check:* before submitting, one listed account goes the whole way: refused without Confirmation, buys it, then confirms a sign-in. What else exists, and why it falls short for a store reviewer:
- **The developer setting** "Act as if Confirmation is required" (divine-mobile #11414) reaches the card and the purchase screen, but the verifier still approves every sign-in, so the refusal sheet stays out of reach.
- **The tester list** (`CONFIRMATION_TESTERS`) works the wrong way round: a tester gets "yes" (`src/oauth/confirmation-access.ts`), so the app never shows them the offer.
- **No staging verifier:** store builds talk to the production verifier (`productionVerifierBaseUrl` in divine-mobile's `environment_config.dart`), and `wrangler.toml` defines no other environment.
- **Turning the gate on for the review** would refuse every shipped client at once, so it's ruled out.

**5. Check by hand:** divine-web's unlink, with a test account; and each app state on the release build, using the developer settings described under "The app".

**6. Shadow.** Run the gate in shadow mode for a while and read the logs. Set it with `wrangler secret put CONFIRMATION_GATE`, so it needs no deploy. Shadow refuses nobody: `/auth/confirm` only logs `pass`, `would_refuse`, `tester` or `unavailable` (`src/routes/signin-confirm.ts`). It can run now, alongside steps 1 to 4. Links confirmed in shadow are never checked for Confirmation later (`access_required` is saved only while Confirmation is required, `src/oauth/signin-records.ts`), like links made while the gate is off.

**7. On,** only when all of these hold:
- the step 3 release is approved by both stores and fully rolled out;
- enough people are on a build with the flag on: the threshold, and where it's read, are question 5. The verifier can't tell, because it doesn't see app versions;
- the access service is answering. If it stops, every non-tester confirm gets a 503 while the gate is on;
- a real purchase reaches divine-supporters (step 3), and the shadow logs look as expected;
- older builds are asked to update: as the gate goes on, and once both stores offer the new version, set `minimum_version` in divine-mobile's `release-notes/update-prompt.json` and add the marker to the current GitHub release. This is a dialog people can close, so some will still meet the generic failure. Builds that have the newer required-version check can be stopped until they update, but that is meant for serious problems. See `mobile/docs/REQUIRED_APP_VERSION.md` in divine-mobile;
- the whole-way check from step 4 has passed.

The waiting period for older Bluesky links is over: it ran to 2026-12-23, 30 days after the 2026-11-23 deploy.

**What each client sees once the gate is on.** Links saved before then keep counting: only links saved while Confirmation is required are checked (`src/oauth/signin-records.ts`). A new sign-in link:
- **Builds with the flag on** (the step 3 release and later): without Confirmation, the offer card, and the refusal sheet if a sign-in is refused.
- **Builds with the app screens but the flag off** (from divine-mobile #11123 up to the step 3 release): the refusal ends the sign-in with a message that it needs Confirmation and that the proof post still works, with nowhere to buy (`verify_connect_cubit.dart` with the flag off).
- **Older builds that confirm sign-ins** (1.0.25 up to the builds before divine-mobile #11123): they read `confirmation_required` as an unknown refusal (`SignInRefusal.fromCode` before #11123), so a generic failure, with no offer. Proof posts still work. Planned: when the gate goes on, these builds get a prompt to update, which people can close (step 7).
- **1.0.24 and earlier:** already refused, because `SIGNIN_CONFIRMATION` is `required` (`wrangler.toml`). The verifier's reason says to update the app, but the app shows a generic failure instead. The gate doesn't change that.
- **The verifier's web page:** the refusal text, "Linking by sign-in needs Divine Confirmation. Proof posts stay free.", with no way to buy. See question 6.

**Alongside all of this: the Confirmed checkmark on divine.video.** In divine-web, read `confirmed` from the verifier (needs step 1), and show the checkmark and its list of accounts as the app does. It doesn't block the gate. *Check:* a profile with Confirmation and a verified link shows the checkmark on divine.video.

**Also alongside: platform reviews.** Google, TikTok and Meta each have to approve their sign-in before it can open to everyone, and the app stores review the purchase. Some take weeks, so they start early and run in parallel. See "Platform reviews".

## How it works when finished

**The gate.** Accounts listed in `CONFIRMATION_REQUIRED` (#197) always need Confirmation. Everything in this document about the gate being off, in shadow or on describes everyone else.
- When someone confirms a new sign-in link, the verifier asks "does this account have Confirmation?". If not, it refuses with a clear code. If the access check is down, it refuses with a retry code.
- When a badge is shown, only links saved while the gate was on are checked. A lapsed Confirmation stops those links counting, and renewing restores them without signing in again. If the access check is down, existing links keep counting.
- `/platforms` reports the requirement only while the gate is on, so the app's sign-in screens show the offer only then. With the flag on, the Confirmed checkmark on someone else's profile also links to the purchase screen, whatever the gate says (divine-mobile #12682).

**Bluesky links that last until unlinked.**
- Only confirmed links saved with the account's DID are kept. X, YouTube and TikTok keep 30 days, and so does a Bluesky link without its DID, because it can't be checked against the account.
- An account check never changes the stored record. A deleted, deactivated, suspended or taken-down account stops counting within an hour, if its host answers (an "active" answer is reused for up to an hour, and after that the link keeps counting while the host can't be reached), and counts again if a later check finds it active. Bluesky's own spec says even deleted or taken-down accounts are often restored.
- Records are never re-saved when a badge check reads them, so a briefly stale read can't undo an unlink.

**Checking your own access.**
- A signed-in account can ask the verifier about itself only, proven by a signed request. Nothing in the request can name another account.
- Accounts on the tester list get "yes", which is how platform reviewers reach the sign-in flow.

**The app**, behind an internal flag until the release in step 3:
- Without Confirmation, the sign-in button becomes a short card with a "Get Divine Confirmation" button, and the proof post stays right below.
- A refusal at confirm opens a sheet offering Confirmation or a proof post. It keeps the sign-in, so approving again afterwards needs no second sign-in, but only within 10 minutes of signing in, which is how long the verifier holds a sign-in. Confirming always asks divine-supporters afresh after a "no", so approving right after a purchase works.
- The app has a "Needs Confirmation" state with a Renew action for a link whose Confirmation lapsed, but nothing triggers it today. Since #197, the verifier no longer gives that reason, because its answer is public, and says the sign-in expired. The app then offers to sign in again, so it needs another way to tell, such as the account's own access answer.
- **The Confirmed checkmark** needs an active Confirmation or Supporter membership and at least one verified link. Tapping it lists the verified accounts. It says who controls the accounts, not who the person legally is.
- **Where the app gets its answer:** from the verifier, so there's one source of truth, the same one the gate uses.
  - The check is passive: opening the screen never makes an external signer such as Amber ask for approval. People who use one without having granted that permission see the sign-in button, and get the offer only if a sign-in is refused.
  - When the answer can't be had, the app shows sign-in as today. The server stays the backstop.
- **Testing:** in developer mode, one setting forces each access answer, and another ("Act as if Confirmation is required") makes the app treat sign-in as needing Confirmation while the production gate is off. Together they reach most states, on any build, before launch. They don't change what the verifier answers, and while the gate is off it approves every sign-in. So the two refusals at confirm (no Confirmation, and "couldn't check") need a verifier with the gate on, or an account listed in `CONFIRMATION_REQUIRED`. "Needs Confirmation" can't be reached in any mode until the app change in step 3.
- **No offer where sign-in can't work** (iOS below 17.4). Where a build can't offer it, a line says where to get it instead.

## Platform reviews

How review goes for each platform, from each platform's own documentation (read 2026-11-17; sources are linked). Where the documentation didn't say, it is marked as not confirmed. Platforms change these processes, so re-check before each submission.

**What applies to all of them**
- **A reviewer has to be able to reach the sign-in.** Meta: "If we are unable to access your app to test it, your entire submission will be rejected." Apple asks for a demo account that doesn't expire. Each review gets its own test Divine account and written steps from opening the app (or the verifier page) to finishing the sign-in.
- **Run them while the gate is off, where possible.** Then a reviewer reaches sign-in directly. Once the gate is on, each sign-in reviewer's test account (Google, TikTok, Meta) goes on the verifier's tester list (`CONFIRMATION_TESTERS`). Not the store reviewers': a tester gets "yes" from the access check, so the app shows them plain sign-in and never the offer, and they couldn't reach the purchase. How a store reviewer reaches the offer while the gate is off, and buys it, is step 4.
- **The verifier's web page is the surface to show** for TikTok and Instagram. Instagram Login supports only web and mobile web, and TikTok's submission already uses the verifier page.
- **The privacy policy is live, but needs an update before each submission.** Google, TikTok and Meta all need a privacy policy URL that covers what we read. divine.video/privacy covers proof posts, linking Bluesky by signing in, and Supporter purchases (divine-web #813 and #938). It doesn't yet describe signing in with X, YouTube, TikTok or Instagram, or buying Confirmation on its own. Add X now, because its sign-in is on. Add each other service before submitting it, and Confirmation before the store review.

| Platform | Review | Lead time |
|---|---|---|
| Bluesky | None. Its sign-in has no app approval step. | none |
| X | None documented; X sign-in is on in production. | done |
| YouTube | Google's sensitive-scope verification. Needs the Google Cloud project, and divine.video's DNS and privacy page. | Google says up to 10 days, after setup |
| TikTok | Login Kit production review. | not stated by TikTok |
| Instagram | Meta App Review plus Business Verification. | not stated by Meta; likely the longest |
| App Store and Google Play | Review of the purchase, with the app release. | ships with an app version |

**X.** Sign-in is on. X charges per request from prepaid credits, so the practical risk is credits running out, and sign-in needs a clear "X sign-in unavailable right now" (already in the X decision). Not confirmed: whether X's per-plan limits apply to `/2/users/me`. [X pricing](https://docs.x.com/x-api/getting-started/pricing), [OAuth 2.0](https://docs.x.com/resources/fundamentals/authentication/oauth-2-0/authorization-code)

**YouTube (Google).** We ask for `youtube.readonly`, only to read the signed-in channel. Until Google verifies the app, people see an "unverified app" screen and the app is capped at "100 new users in total", so it can't launch unverified. The scope is widely treated as sensitive (not confirmed; the Cloud Console shows the label when the scope is added). Verification needs:
- a public homepage, and a privacy policy on the same domain that says what Google data we read and why;
- the domains verified in Search Console by an Owner or Editor of the Cloud project;
- the app's branding verified first;
- a justification for the scope, including why a narrower one won't do (none returns the channel id);
- an English demo video, unlisted on YouTube, showing the consent screen with the app's name, the address bar with the OAuth client id, and what the scope is used for.

Sign in with Google (divine-mobile #11396, merged 2026-11-30) already uses OAuth clients in an existing Google Cloud project, `openvine-co`; whether YouTube joins it is question 4. A sign-in costs 1 unit of the 10,000-a-day default. YouTube also needs the verifier's `YOUTUBE_API_KEY`: `/platforms` lists YouTube only while it is set, and production has none today. That key pays for YouTube handle lookups in badge checks (each answer reused for a day) and for proof-post checks, while a sign-in uses the person's own token. They share one daily quota only if the key and the sign-in client are in the same Google Cloud project, so how to size it depends on question 4. Still to read before submitting: the YouTube API Services terms and developer policies. [Verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification), [unverified apps](https://support.google.com/cloud/answer/7454865), [quota](https://developers.google.com/youtube/v3/guides/quota_and_compliance_audits)

**TikTok.** Login Kit with `user.info.basic` and `user.info.profile`, reading only the username and the app-specific account ID (#207). The submission needs:
- a demo video of the whole flow (up to five, 50 MB each);
- a justification for each scope (drafted in `docs/tiktok-review-submission.md`);
- verified terms, privacy and website URLs, by domain or URL prefix with a signature file.

Not confirmed: review time and common rejections. Before submitting, the drafted reviewer steps need a test Divine account (on the tester list if the gate is on by then), and the demo is recorded on verifier.divine.video. [Login Kit for Web](https://developers.tiktok.com/doc/login-kit-web), [creating and submitting an app](https://developers.tiktok.com/doc/getting-started-create-an-app)

**Instagram (Meta).** Instagram Login with `instagram_business_basic`, professional accounts only. Built (#209) and off until Meta approves it. Signing in people who aren't on the app's roles needs Advanced Access, which "requires App Review and Business Verification".
- **Business Verification:** "only someone with an Admin role in the Business" can complete it.
- **App Review:** a screencast for each permission, test credentials and step-by-step instructions, text for each permission explaining how it's used, and a privacy policy URL.
- **Live mode:** the app goes Live only after review. In Development mode only people with a role on the app can sign in.
- **To check before submitting:** whether Facebook Login and Instagram Login can share one Meta app with what the existing app already carries (not confirmed).

[App modes](https://developers.facebook.com/docs/development/build-and-test/app-modes), [Business Verification](https://developers.facebook.com/docs/development/release/business-verification), [App Review](https://developers.facebook.com/docs/resp-plat-initiatives/individual-processes/app-review)

**App Store and Google Play: the purchase.**
- **Apple:** unlocking a feature must use in-app purchase (3.1.1), with a way to restore purchases; the first in-app purchase of a type ships with a new app version; review needs a demo account that doesn't expire, notes on how to reach the feature, and the server running. New features must be reachable for review (2.3.1) and nothing may be hidden (2.5.19), which is why the step 3 release ships with the flag on, and why step 4 needs a way for the reviewer to reach the offer while the gate is off.
- **Google Play:** Play Billing is required for digital features; license testers test purchases; reviewer credentials go under App access; the Data safety form has to cover linked accounts.
- **One open question, Apple 5.1.1(v):** "The app must also include a mechanism to revoke social network credentials and disable data access between the app and social network from within the app. An app may not store credentials or tokens to social networks off of the device and may only use such credentials or tokens to directly connect to the social network from the app itself while the app is in use."
  - The verifier stores no social tokens: it reads the account once and keeps only the link, and unlinking in the app removes the link.
  - If Confirmation includes crossposting, which keeps tokens on a server to post on someone's behalf, it's a judgment call whether Apple applies this rule (it sits under "Account Sign-In"). See question 3.

[App Review Guidelines](https://developer.apple.com/app-store/review/guidelines/), [Play Payments policy](https://support.google.com/googleplay/android-developer/answer/10281818)

**Order, by lead time.** Start Meta Business Verification first, then Google's verification, then TikTok. Each submission needs its service added to the privacy policy first. The store review goes with the app release that carries the purchase (steps 3 and 4).

## Questions

**Decided:**
- **How Confirmation is offered:** on its own, and included with Supporter. Price, packaging, lapses and existing links are settled in divine-supporters #22.
- **Which answer the verifier reads:** the yes-or-no route from divine-supporters #36, with a token of the verifier's own.
- **How a store reviewer reaches the whole flow while the gate is off:** the verifier requires Confirmation for named reviewer accounts only (#197; step 4).

**Open:**
1. **Who takes each platform submission?** Meta Business Verification can start now, and needs someone with an Admin role in the business. Google and TikTok each need a demo video and test accounts.
2. **What is the budget for X?** The account check in #206 costs a paid read per lookup, so it needs a budget and a cache lifetime before it is switched on (#173).
3. **How do we handle Apple 5.1.1(v)** if crossposting is part of Confirmation?
4. **Does YouTube sign-in (#87) use the Google Cloud project Sign in with Google already uses (divine-mobile #11396), or its own?** One project means people see one Divine app on Google's consent screen, but YouTube's scope would put that project through Google's sensitive-scope verification (branding, domains, demo video), which plain sign-in doesn't need.
5. **How many people need a build with the flag on before the gate goes on, and where is that read?** The verifier can't see app versions, so it would come from the stores' own figures or the app's analytics. Whatever the threshold, anyone still on an older build then gets a refusal with no way to buy, though proof posts still work.
6. **Should the verifier's web page offer Confirmation when it refuses a sign-in?** Today it shows the refusal and points to proof posts, with no way to buy.
7. **Should people be able to buy Confirmation before the gate is on?** With the flag on, the Confirmed checkmark on someone else's profile links to the purchase screen (step 3). If not, that button needs to follow the gate too.

## What would change this plan

- **A different way of offering Confirmation:** nothing changes in the verifier. divine-supporters decides who counts as having it. The app's purchase screen may change.
- **Proof posts gated too:** more than a switch. The access check runs only for sign-in links, when one is confirmed and when a saved one is read. Proof posts, Bluesky identity-link records and remembered results (kept up to 24 hours) are verified without it, so each would need a check of its own.
- **Different lapse or grandfathering rules:** a shorter lifetime is a single rule in the verifier. A longer one, or keeping links already stored, also means saving those records again: each record's expiry is set when it is saved, which is why Bluesky links from before the 2026-11-23 deploy still expire after 30 days.
