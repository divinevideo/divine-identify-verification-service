# Divine Confirmation: the plan to finish

Status as of 2026-12-10. This is a checkpoint, not a spec: several pieces are still moving (open pull requests, the product questions below, and the platform reviews), so expect parts of it to change. Where something is undecided, it says so. Code references are to main at `1dba559`.

**Responses welcome.** Comment on #159, or reply in our internal channels.

This work has run on a series of plans and designs: the gate, keeping Bluesky links, the web unlink and the app screens. Much of it has landed, and the rest is in open pull requests. This lines up the finish: what's done, what's left and in what order, and the questions we need answered to close it out. Merged code ships switched off, so changing course is cheap.

## What we're finishing

- Linking an outside account to a Divine profile by **signing in** (Bluesky, X, YouTube, TikTok) becomes part of **Divine Confirmation**.
- Linking by **proof post** stays free for everyone.
- Confirmation will be **sold on its own** and **included with the Supporter membership** (question 1).
- Nobody already using sign-in links is cut off without a free way back. Bluesky links made before the 2026-11-23 deploy keep their 30-day expiry; signing in once more before the gate is on (while it is off or in shadow) gives a link that lasts until it is unlinked, at no cost.

## Done

- **The gate (#188, merged, switched off).** The server can require Confirmation for a new sign-in link, and stop a paid link counting if Confirmation lapses. It has off, shadow and on modes, and a tester list that always passes.
- **Bluesky account check (#189, merged).** A Bluesky link stops counting once its account is deleted, deactivated, suspended or taken down. A handle that moved can still be proven with a proof post.
- **Unlink on the web (divine-web #775, merged).** Removing a linked account clears the verifier's record, as mobile already did.
- **Inactive accounts during an outage (#191, merged).** An account Bluesky reports inactive stops counting even while Bluesky's handle lookup is down. This was Alex's (hm21) suggestion.
- **Per-account access answers (#192, merged).** Tests pin that one account's Confirmation answer never stands in for another's. Meylis strengthened them in review.
- **Keep Bluesky links until unlinked (#193, merged 2026-11-17).** Alex and Daniel found that the automatic cleanup for deleted accounts could undo an unlink in a narrow case, so the cleanup and the one-off script were dropped.
- **Space-padded platform fix (divine-web #785, merged 2026-11-19).** A linked account saved with stray spaces in its platform can be removed.
- **YouTube channel field (divine-web #767, merged 2026-11-23).** The web asks for the YouTube channel rather than publishing a video id as the account, and replacing a linked sign-in account clears the old account's sign-in record, as Remove does.
- **Verifier deployed (2026-11-23).** Everything above that lives in the verifier is live, with the gate off, and it was deployed again on 2026-12-02 (step 2). Bluesky sign-in links made since last until unlinked.
- **The app screens (divine-mobile #11123, merged 2026-11-23, behind an internal flag).** rabble's review found an ordering bug in the access check, fixed before merge. Meylis pushed 13 fixes and approved; Daniel found no new blockers.
- **A developer setting to preview them (divine-mobile #11414, merged 2026-11-24).** "Act as if Confirmation is required" lets a tester see the screens on a TestFlight or store build while the production gate is off. Meylis tightened its tests and docs and fixed two failing guard checks; rabble reviewed and merged it.
- **Both are in the iOS 1.0.38 build,** still behind the internal flag.
- **A yes-or-no answer for the verifier (divine-supporters #36, merged and live 2026-12-08).** divine-supporters can tell the verifier whether an account has Confirmation, and nothing else. Daniel reviewed it. The verifier isn't connected to it yet (question 2).

## Left to finish, in order (steps 1 and 2 are done)

**1. Done: "do I have Confirmation?" (#194, merged 2026-12-01).** It answers for the signed-in account only. The lookup has its own per-IP counter, so it can't make a sign-in fail. The shared limiter can still fail when two requests land in the same second, which affects other routes too; that is #195, for Platform.

**2. Done: the verifier was deployed with #194 (2026-12-02)**, by hand. The automatic deploy workflow (#165) is merged but not switched on (#153), so deploys stay manual until it is. Until the verifier is connected to divine-supporters (question 2), the access answer is "unavailable" for everyone but testers. The app shows no offer either way while the gate is off.

**3. Check by hand:** divine-web's unlink live, with a test account; and each app state on the 1.0.38 build, using the developer settings described under "The app" (all but the three states listed there that need a verifier with the gate on), with the screenshots posted on divine-mobile #11123.

**4. Keep the gate off until at least 2026-12-23**, 30 days after the 2026-11-23 deploy. Bluesky links made before that deploy keep their 30-day expiry. Signing in again while the gate is off or in shadow gives a link that lasts until it is unlinked. Once every old link has had its chance, the gate can move on.

**5. Selling Confirmation, and the access answer** (in divine-supporters). It will be sold on its own and included with Supporter (question 1). What's left:
- **Connect the verifier to divine-supporters.** The route is live; what's left is question 2.
- **Tell a Confirmation purchase from a Supporter one** (divine-supporters #37, approved, not merged). It lists no product, so nothing new goes on sale.
- **The purchase screen** (divine-mobile #11884, draft). It sells Confirmation on its own, and tells Supporters they already have it. rabble found and fixed a case where a failed re-check offered the purchase again to someone who already had it. It stays a draft until the real store product exists; its product ID is a placeholder.
- **Let the app read the per-account answer** (mobile, not started). The app shows the offer to an account whose own access answer says it needs Confirmation, and uses that answer for "Needs Confirmation". It has to be in the step 7 release, because that's the build the stores review.
- **Before either store sells Confirmation on its own:** divine-supporters has to recognize the product, and its answer to the verifier has to count people who bought it. Proposed: sell Confirmation and Supporter as separate subscriptions, so someone who switches keeps their Supporter history.

**6. Privacy policy:** account linking and purchases. Start this early: Google, TikTok, Meta and both app stores read the privacy policy during review, and divine.video/privacy names no linked platforms today. It's drafted in divine-web #813, which is on hold until we first submit to a platform or app store. Who approves it is question 3.

**7. App release, with the gate still off.** The release that carries the purchase ships with the `confirmationSignIn` flag on (`FF_CONFIRMATION_SIGN_IN`) while the production gate stays off. That is safe for everyone on every build: today the app shows the offer only when the verifier's `/platforms` reports `signin_requires: "confirmation"` (`confirmationSignInRequired` in divine-mobile's `confirmation_requirement.dart`), and the verifier reports it only while the gate is on (`src/routes/platforms.ts:29`). Until then people on the new build see plain sign-in, as today, and `/auth/confirm` refuses nobody for Confirmation (`src/routes/signin-confirm.ts:90-96` refuses only in `on`). The same holds throughout the App Store's phased release and Play's staged rollout, because the gate stays off until step 10. The app's Confirmation text also needs translating.

**8. Store review of that release.** Both app stores need a reviewer to reach and use what they review, so the review notes say how. What exists today, and where each falls short:
- **The release on its own:** with the gate off, a reviewer sees plain sign-in like everyone else, so the offer and the purchase screen don't appear.
- **The developer setting** "Act as if Confirmation is required" (divine-mobile #11414) works on a store build in developer mode. With the access check answering "no" (or the developer access setting forcing "no"), it reaches the card and the purchase screen. The verifier still approves every sign-in, so the refusal sheet and "Needs Confirmation" stay out of reach.
- **The tester list** (`CONFIRMATION_TESTERS`) works the wrong way round for a store reviewer: a tester gets "yes" (`src/oauth/confirmation-access.ts:61`), so the app shows them plain sign-in and never the offer.
- **No staging verifier:** store builds talk to the production verifier (`productionVerifierBaseUrl` in divine-mobile's `environment_config.dart`; `VERIFIER_BASE_URL` is a build-time override, so it can't be in the build under review), and `wrangler.toml` defines no other environment.
- **Turning the gate on for the review** would refuse every shipped client at once, so it's ruled out.

So the complete flow can't be shown to a store reviewer yet. **Decided 2026-12-02 (Matt, on #196):** the production verifier will require Confirmation for named reviewer accounts only, while the gate stays off for everyone else. #197 (open, awaiting a Platform review) is the verifier's half: it checks those accounts when they confirm a sign-in and when their saved links are read, and it tells the app through the account's own access answer, since `/platforms` is the same for everyone. Before any account goes on that list, the verifier has to be connected to divine-supporters (question 2), and the app has to read that answer (step 5). Reviewer accounts should start with no sign-in links, because links saved before an account is listed keep counting. A reviewer's test purchase also has to count in divine-supporters, which hasn't been tried from start to finish.

**9. Shadow.** Run the gate in shadow mode for a while and read the logs. Shadow refuses nobody: `/auth/confirm` only logs `pass`, `would_refuse`, `tester` or `unavailable` (`src/routes/signin-confirm.ts:91-99`). It can run alongside steps 7 and 8. Bluesky links confirmed in shadow are never checked for Confirmation later (`access_required` is saved only while the gate is on, `src/oauth/signin-records.ts:85`), so they stay free until unlinked, like links made while the gate is off.

**10. On,** only when all of these hold:
- it is 2026-12-23 or later (step 4);
- the step 7 release is approved by both stores and fully rolled out;
- enough people are on a build with the flag on: the threshold, and where it's read, are question 8. The verifier can't tell, because it doesn't see app versions;
- the access service is configured and answering. Without `CONFIRMATION_ACCESS_URL` and `CONFIRMATION_ACCESS_TOKEN` every answer is "unavailable" (`src/oauth/confirmation-access.ts:65`), and with the gate on every non-tester confirm would get a 503 (`src/routes/signin-confirm.ts:96`);
- a purchase reaches divine-supporters (step 5), and the shadow logs look as expected;
- older builds are told to update: raise the app's minimum version (a `minimum_version` marker in the latest divine-mobile GitHub release) as the gate goes on, so the builds in "What each client sees" below get an update prompt instead of a generic failure;
- one account has gone the whole way: refused without Confirmation, bought it, then confirmed a sign-in. The access service answering doesn't prove this, because "no" is also an answer. Once #197 is live, an account on its list can do this while the gate is off for everyone else.

**What each client sees once the gate is on.** Links saved before then keep counting: only links saved while the gate is on are checked (`src/oauth/signin-records.ts:134`). A new sign-in link:
- **Builds with the flag on** (the step 7 release and later): without Confirmation, the offer card, and the refusal sheet if a sign-in is refused.
- **Builds with the app screens but the flag off** (iOS 1.0.38 up to the step 7 release): the refusal ends the sign-in with a message that it needs Confirmation and that the proof post still works, with nowhere to buy (`verify_connect_cubit.dart` with the flag off).
- **Older builds that confirm sign-ins** (1.0.25 up to the builds before divine-mobile #11123): they read `confirmation_required` as an unknown refusal (`SignInRefusal.fromCode` before #11123), so a generic failure, with no offer. Proof posts still work. Planned: when the gate goes on, these builds are told to update the app to continue (step 10).
- **1.0.24 and earlier:** already refused, because `SIGNIN_CONFIRMATION` is `required` (`wrangler.toml:30`). The verifier's reason says to update the app, but the app shows a generic failure instead. The gate doesn't change that.
- **The verifier's web page:** the refusal text, "Linking by sign-in needs Divine Confirmation. Proof posts stay free." (`src/index.ts:1655`), with no way to buy. See question 9.

**Alongside all of this: platform reviews.** Each platform except Bluesky and X has its own approval before its sign-in can open to everyone (X needs only a developer account and an app set up), and the app stores review the purchase. Some take weeks, so they start now and run in parallel. See "Platform reviews".

## How it works when finished

**The gate.** #197 adds a list of accounts for which the gate is always on. Everything in this plan about the gate being off, in shadow or on describes everyone else.
- When someone confirms a new sign-in link, the verifier asks "does this account have Confirmation?". If not, it refuses with a clear code. If the access check is down, it refuses with a retry code.
- When a badge is shown, only links saved while the gate was on are checked. A lapsed Confirmation stops those links counting, and renewing restores them without signing in again. If the access check is down, existing links keep counting.
- `/platforms` reports the requirement only while the gate is on, so apps show the offer only then.

**Bluesky links that last until unlinked.**
- Only confirmed links saved with the account's DID are kept. X, YouTube and TikTok keep 30 days, and so does a Bluesky link without its DID, because it can't be checked against the account.
- An account check never changes the stored record. A deleted, deactivated, suspended or taken-down account stops counting within an hour, if its host answers (an "active" answer is reused for up to an hour, and after that the link keeps counting while the host can't be reached), and counts again if a later check finds it active. Bluesky's own spec says even deleted or taken-down accounts are often restored.
- Records are never re-saved when a badge check reads them, so a briefly stale read can't undo an unlink.

**Checking your own access.**
- A signed-in account can ask the verifier about itself only, proven by a signed request. Nothing in the request can name another account.
- Accounts on the tester list get "yes", which is how platform reviewers reach the sign-in flow.

**The app**, behind an internal flag until the release in step 7:
- Without Confirmation, the sign-in button becomes a short card with a "Get Divine Confirmation" button, and the proof post stays right below.
- A refusal at confirm opens a sheet offering Confirmation or a proof post. It keeps the sign-in, so approving again afterwards needs no second sign-in, but only within 10 minutes of signing in, which is how long the verifier holds a sign-in. Until #197 is live, a "no" is also remembered for 60 seconds, so approving again within a minute of the refusal is refused again, even right after a purchase.
- A link whose Confirmation lapsed shows "Needs Confirmation" with a Renew action. With #197, the verifier stops giving that reason, because its answer is public, and says the sign-in expired. The app then offers to sign in again, so it needs another way to tell, such as the account's own access answer.
- The purchase screen on main is a placeholder; divine-mobile #11884 is the real one.
- **Where the app gets its answer:** from the verifier, so there's one source of truth, the same one the gate uses.
  - The check is passive: opening the screen never makes an external signer such as Amber ask for approval. People who use one without having granted that permission see the sign-in button, and get the offer only if a sign-in is refused.
  - When the answer can't be had, the app shows sign-in as today. The server stays the backstop.
- **Testing:** in developer mode, one setting forces each access answer, and another ("Act as if Confirmation is required") makes the app treat sign-in as needing Confirmation while the production gate is off. Together they reach most states, on any build, before launch. They don't change what the verifier answers, and while the gate is off it approves every sign-in and never marks a link as needing Confirmation, so three states need a verifier with the gate on: the two refusals at confirm (no Confirmation, and "couldn't check") and a saved link's "Needs Confirmation". Once #197 is live, an account on its list can reach the refusals with the gate off, and "Needs Confirmation" waits for the app change above.
- **No offer where sign-in can't work** (iOS below 17.4). Where a build can't offer it, a line says where to get it instead.

## Platform reviews

How review goes for each platform, from each platform's own documentation (read 2026-11-17; sources are linked). Where the documentation didn't say, it is marked as not confirmed. Platforms change these processes, so re-check before each submission.

**What applies to all of them**
- **A reviewer has to be able to reach the sign-in.** Meta: "If we are unable to access your app to test it, your entire submission will be rejected." Apple asks for a demo account that doesn't expire. Each review gets its own test Divine account and written steps from opening the app (or the verifier page) to finishing the sign-in.
- **Run them while the gate is off, where possible.** Then a reviewer reaches sign-in directly. Once the gate is on, each sign-in reviewer's test account (Google, TikTok, Meta) goes on the verifier's tester list (`CONFIRMATION_TESTERS`). Not the store reviewers': a tester gets "yes" from the access check, so the app shows them plain sign-in and never the offer, and they couldn't reach the purchase. How a store reviewer reaches the offer while the gate is off, and buys it, is step 8.
- **The verifier's web page is the surface to show** for TikTok and Instagram. Instagram Login supports only web and mobile web, and TikTok's submission already uses the verifier page.
- **The privacy policy comes first.** Google, TikTok and Meta all need a privacy policy URL that covers what we read; see step 6.

| Platform | Review | Lead time |
|---|---|---|
| Bluesky | None. Its sign-in has no app approval step. | none |
| X | No app review documented; a developer account and an app in X's console. Turning it on is still to be decided (#78). | days |
| YouTube | Google's sensitive-scope verification. Needs the Google Cloud project, and divine.video's DNS and privacy page. | Google says up to 10 days, after setup |
| TikTok | Login Kit production review. | not stated by TikTok |
| Instagram | Meta App Review plus Business Verification. | not stated by Meta; likely the longest |
| App Store and Google Play | Review of the purchase, with the app release. | ships with an app version |

**X.** Set up an app in X's developer console with OAuth 2.0 and our callback; no review step is documented. X charges per request from prepaid credits, so the practical risk is credits running out, and sign-in needs a clear "X sign-in unavailable right now" (already in the X decision). Not confirmed: whether X's per-plan limits apply to `/2/users/me`. [X pricing](https://docs.x.com/x-api/getting-started/pricing), [OAuth 2.0](https://docs.x.com/resources/fundamentals/authentication/oauth-2-0/authorization-code)

**YouTube (Google).** We ask for `youtube.readonly`, only to read the signed-in channel. Until Google verifies the app, people see an "unverified app" screen and the app is capped at "100 new users in total", so it can't launch unverified. The scope is widely treated as sensitive (not confirmed; the Cloud Console shows the label when the scope is added). Verification needs:
- a public homepage, and a privacy policy on the same domain that says what Google data we read and why;
- the domains verified in Search Console by an Owner or Editor of the Cloud project;
- the app's branding verified first;
- a justification for the scope, including why a narrower one won't do (none returns the channel id);
- an English demo video, unlisted on YouTube, showing the consent screen with the app's name, the address bar with the OAuth client id, and what the scope is used for.

Sign in with Google (divine-mobile #11396, merged 2026-11-30) already uses OAuth clients in an existing Google Cloud project, `openvine-co`; whether YouTube joins it is question 6. A sign-in costs 1 unit of the 10,000-a-day default. YouTube also needs the verifier's `YOUTUBE_API_KEY`: `/platforms` lists YouTube only while it is set, and production has none today. That key pays for YouTube handle lookups in badge checks (each answer reused for a day) and for proof-post checks, while a sign-in uses the person's own token. They share one daily quota only if the key and the sign-in client are in the same Google Cloud project, so how to size it depends on question 6. Still to read before submitting: the YouTube API Services terms and developer policies. [Verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification), [unverified apps](https://support.google.com/cloud/answer/7454865), [quota](https://developers.google.com/youtube/v3/guides/quota_and_compliance_audits)

**TikTok.** Login Kit with `user.info.basic` and `user.info.profile`. The submission needs:
- a demo video of the whole flow (up to five, 50 MB each);
- a justification for each scope (drafted in `docs/tiktok-review-submission.md`);
- verified terms, privacy and website URLs, by domain or URL prefix with a signature file.

Not confirmed: review time and common rejections. Before submitting, the drafted reviewer steps need a test Divine account (on the tester list if the gate is on by then), and the demo is recorded on verifier.divine.video. [Login Kit for Web](https://developers.tiktok.com/doc/login-kit-web), [creating and submitting an app](https://developers.tiktok.com/doc/getting-started-create-an-app)

**Instagram (Meta).** Instagram Login with `instagram_business_basic`, professional accounts only, and not built yet. Signing in people who aren't on the app's roles needs Advanced Access, which "requires App Review and Business Verification".
- **Business Verification:** "only someone with an Admin role in the Business" can complete it.
- **App Review:** a screencast for each permission, test credentials and step-by-step instructions, text for each permission explaining how it's used, and a privacy policy URL.
- **Live mode:** the app goes Live only after review. In Development mode only people with a role on the app can sign in.
- **To check before building:** whether Facebook Login and Instagram Login can share one Meta app with what the existing app already carries (not confirmed).

[App modes](https://developers.facebook.com/docs/development/build-and-test/app-modes), [Business Verification](https://developers.facebook.com/docs/development/release/business-verification), [App Review](https://developers.facebook.com/docs/resp-plat-initiatives/individual-processes/app-review)

**App Store and Google Play: the purchase.**
- **Apple:** unlocking a feature must use in-app purchase (3.1.1), with a way to restore purchases; the first in-app purchase of a type ships with a new app version; review needs a demo account that doesn't expire, notes on how to reach the feature, and the server running. New features must be reachable for review (2.3.1) and nothing may be hidden (2.5.19), which is why the step 7 release ships with the flag on, and why step 8 needs a way for the reviewer to reach the offer while the gate is off.
- **Google Play:** Play Billing is required for digital features; license testers test purchases; reviewer credentials go under App access; the Data safety form has to cover linked accounts.
- **One open question, Apple 5.1.1(v):** "The app must also include a mechanism to revoke social network credentials and disable data access between the app and social network from within the app. An app may not store credentials or tokens to social networks off of the device and may only use such credentials or tokens to directly connect to the social network from the app itself while the app is in use."
  - The verifier stores no social tokens: it reads the account once and keeps only the link, and unlinking in the app removes the link.
  - If Confirmation includes crossposting, which keeps tokens on a server to post on someone's behalf, it's a judgment call whether Apple applies this rule (it sits under "Account Sign-In"). See question 5.

[App Review Guidelines](https://developer.apple.com/app-store/review/guidelines/), [Play Payments policy](https://support.google.com/googleplay/android-developer/answer/10281818)

**Order, by lead time.** Start Meta Business Verification now. Google's verification next; the privacy policy (divine-web #813) goes up with the first submission. Then TikTok, then X when we decide to turn it on. The store review goes with the app release that carries the purchase.

## Questions

1. **Decided 2026-12-02: how is Confirmation offered?** Both ways: people can buy it on its own, and it's included with the Supporter membership. Either one counts as having Confirmation. The remaining details are being settled in divine-supporters #22.
2. **Mostly answered: which divine-supporters answer should the verifier read?** The yes-or-no route from divine-supporters #36, with a token of the verifier's own. Being a Supporter counts as yes today, and buying Confirmation on its own will too (step 5). Left to do: set the same new token on both services, and the route's address on the verifier.
3. **Who approves the privacy policy?** Account linking and purchases are both drafted in divine-web #813, and platform reviews need it.
4. **Can these platform steps start now?** Meta Business Verification and the X developer account. Instagram's App Review has to wait for Instagram Login, which isn't built yet, because Meta's reviewer must be able to use it; and the stores review the purchase with the app release in steps 7 and 8.
5. **How do we handle Apple 5.1.1(v)** if crossposting is part of Confirmation?
6. **Does YouTube sign-in (#87) use the Google Cloud project Sign in with Google already uses (divine-mobile #11396), or its own?** One project means people see one Divine app on Google's consent screen, but YouTube's scope would put that project through Google's sensitive-scope verification (branding, domains, demo video), which plain sign-in doesn't need.
7. **Decided 2026-12-02: how does a store reviewer reach the whole flow while the gate is off?** The verifier will require Confirmation for named reviewer accounts only (step 8, #197).
8. **How many people need a build with the flag on before the gate goes on, and where is that read?** The verifier can't see app versions, so it would come from the stores' own figures or the app's analytics. Whatever the threshold, anyone still on an older build then gets a refusal with no way to buy, though proof posts still work.
9. **Should the verifier's web page offer Confirmation when it refuses a sign-in?** Today it shows the refusal and points to proof posts, with no way to buy.

## What would change this plan

- **A different way of offering Confirmation:** nothing changes in the verifier. divine-supporters decides who counts as having it. The app's purchase screen may change.
- **Proof posts gated too:** more than a switch. The access check runs only for sign-in links, when one is confirmed and when a saved one is read. Proof posts, Bluesky identity-link records and remembered results (kept up to 24 hours) are verified without it, so each would need a check of its own.
- **Different lapse or grandfathering rules:** a shorter lifetime is a single rule in the verifier. A longer one, or keeping links already stored, also means saving those records again: each record's expiry is set when it is saved, which is why Bluesky links from before the 2026-11-23 deploy still expire after 30 days.
