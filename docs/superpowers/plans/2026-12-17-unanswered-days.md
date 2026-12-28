# Unanswered Days Implementation Plan (#124)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A claim on a server the person chose counts as failed once its checks have gone unanswered on 7 different days with no answered check in between; until then it stays `temporarily_unavailable`, and the message names that server.

**Architecture:** A verifier marks a `PlatformUnavailableError` with the host when the host that didn't answer is one the person chose. The verify service keeps a small per-claim KV record of the UTC days such errors happened on, clears it on any completed check, and answers a plain rejection once the record holds 7 days. Whole-platform errors carry no host, so they never count and never clear.

**Tech Stack:** Cloudflare Worker, Hono, Vitest, Workers KV, TypeScript.

**Spec:** issue #124, maintainer decision comment of 2026-10-21.

**Status (2026-12-17):** hand-off draft. Mastodon built (Tasks 1 and 2); Bluesky and NIP-05 not wired. See "Own server vs whole platform" and Open questions.

## Global Constraints

- 7 different days with an unanswered check, no answered check in between, counts as failed.
- Any answered check clears the count.
- An outage of a whole platform never counts.
- The `temporarily_unavailable` code stays as it is until the 7th day. Clients branch on `code`; `error` is free-form English (divine-mobile `verification_result.dart` documents it as "Not a stable key"; divine-web `LinkedAccounts.tsx` branches on `code`).
- The message names the person's own server when that is what didn't answer.
- Saving or reading the record is a side effect: if KV fails, log it and answer as today (`temporarily_unavailable`).

## Decisions

**Record.** Key `unanswered|<sha256 hex of the claim's cache key>`. The cache key (`v|platform|identity|proof|pubkey`) is already the claim's identity in storage; hashing keeps the new key a fixed 75 bytes, because `fitsStorageKeys` lets the cache key itself reach KV's 512-byte limit, so a prefix on it could overflow. Value `{"days":["YYYY-MM-DD", ...]}`: distinct UTC dates, sorted, at most the last 7.

**TTL.** 30 days, refreshed on the first unanswered check of each new day (a same-day check that adds nothing writes nothing). Record entries that are not `YYYY-MM-DD` dates are dropped on read. A claim that stops being checked leaves no record past 30 days. Consequence: a claim whose unanswered checks are more than 30 days apart restarts its count. This is a judgment call (see Open questions).

**When the clear fails.** If the record can't be read or deleted on an answered check, a random marker is saved under `reset|<record key>` for 30 days, and days recorded without that marker stop counting. If the marker can't be saved either, the person still gets the answer and the failure is logged, but the old days keep counting: a later unanswered check can fail the claim until its next answered check. See Open questions.

**Day.** The UTC calendar date of the check's `now` (seconds since the epoch, the same `checked_at` the answer carries). Several unanswered checks on one date add one day.

**What clears it.** Any check that completes with a verdict (verified or rejected) for a platform that counts unanswered days. To avoid a KV write on every answered check, the service reads the record and deletes it only when present.

**What counts.** Only failures the person's server itself causes: an unanswered status from it (`throwIfUnanswered`: 408, 425, 429, and 5xx other than 501 and 505), or a request that fails outright without timing out (the name can't be resolved, or the connection is refused). A request that fails outright on Divine's side, such as a Workers subrequest limit, looks the same and also counts; 7 different days makes that unlikely to fail a claim.

**What does not count.** A `PlatformUnavailableError` with no `server`: a request, or the reading of its answer, that timed out or was aborted (`fetchFromPlatform` and `readText` mark it `timedOut`, and `onPersonsServer` leaves it unnamed, because a timeout can come from Divine's side, for example requests in one batch waiting on one another), a shared platform service that didn't answer, the batch's 8-second budget running out (`withinTimeBudget` in `src/routes/verify.ts`, which can be spent by work that isn't the person's server, such as the Confirmation access check), or any non-`PlatformUnavailableError` throw (a possible bug). These neither add a day nor clear the record. Rate-limit refusals and cached answers never reach the platform, so they don't touch the record either.

**7th day.** A plain rejection: `verified: false`, no `code` (Mastodon rejections carry none today, and apps treat a non-`temporarily_unavailable` rejection as final), cached as `type: 'failed'` (15 minutes), error:
`Mastodon server <host> hasn't answered on 7 different days, so this can't be verified.`
Every later unanswered check keeps 7 days in the record, so it stays rejected until a check is answered.

**Message before then.** `Mastodon server <host> couldn't be checked right now. Try again in a few minutes.` (keeps "couldn't be checked right now", which existing tests and app test fixtures match on).

### Own server vs whole platform, per platform

**Mastodon** (`src/platforms/mastodon.ts`): every fetch goes to a host from the claim or found from it: `/api/v1/statuses/:id` on the instance, WebFinger on the instance (handle domain), WebFinger on the web domain it names, then the status on the web domain. All are the person's chosen server (the handle domain and its web domain are one server). Clean case: tag every step with the host being asked; a step that timed out stays untagged. A timed-out check is still `temporarily_unavailable`, but its message names the platform rather than the server, since it isn't known which side was slow.

**Bluesky** (`src/platforms/bluesky.ts`, `src/atproto.ts`): the code already separates the hosts. `lookUp` treats a call with a `fetcher` (`fetchPublic`) as the person's host.
- Shared Bluesky services (never count): `bsky.social` handle resolution, `plc.directory`, `public.api.bsky.app` (the appview's `getPostThread`).
- Person's host: a `did:web` host's `/.well-known/did.json`, and the account's PDS (`listRecords`).

Two things are not settled by the code, so Bluesky is **not wired in this change**:
1. Most accounts' PDS is run by Bluesky (bsky.social accounts), not chosen by the person. The code treats every PDS as "the person's" (it is fetched with `fetchPublic`), but counting a Bluesky-run PDS outage would count what is really a platform outage. Telling them apart needs a list of Bluesky-operated PDS hostnames, which is policy, not something the code says today.
2. A Bluesky check can be half answered: the PDS doesn't answer but the appview answers about the post ("not found"). `BlueskyVerifier.verify` then throws the PDS error. Whether that day counts (the person's server didn't answer) or the appview's answer clears the count ("any answered check") needs a decision.

Once those are decided, wiring Bluesky is: wrap the `did:web` and PDS fetches with `onPersonsServer`, add `'bluesky'` to the platform set in Task 2, and repeat Task 2's tests for a `did:web` claim.

**NIP-05** (#109): out of scope until #109 lands; NIP-05 checks run in `src/routes/nip05.ts`, not through `checkPlatform`.

## Review Focus

- A Mastodon server answering 5xx (Cloudflare 52x) on 7 days must fail, same as a network failure: tests use both.
- A KV read of the record that throws must leave the answer `temporarily_unavailable`, not fail the request.
- A platform outage (a shared service, untagged error) on 7+ days stays `temporarily_unavailable`: test with a non-Mastodon platform.
- After the 7th day, one answered check must bring the claim back (verified again).
- The cached `platform_error` entry (5 minutes) must not hide an unanswered check from counting on a later day: tests move the clock past it.

---

### Task 1: Mark the person's server on unavailable errors; count days

**Files:**
- Modify: `src/platforms/base.ts` (`PlatformUnavailableError`, new `onPersonsServer`)
- Modify: `src/platforms/mastodon.ts` (wrap each fetch and read with the host asked)
- Create: `src/utils/unanswered-days.ts`
- Test: `src/platforms/mastodon.test.ts`, `src/utils/unanswered-days.test.ts`

**Interfaces:**
- Produces: `class PlatformUnavailableError { constructor(message: string, server?: string); readonly server?: string }`
- Produces: `onPersonsServer<T>(host: string, work: () => Promise<T>): Promise<T>`: rethrows an unmarked `PlatformUnavailableError` from `work` marked with `host`.
- Produces: `UNANSWERED_DAYS_TO_FAIL = 7`, `UNANSWERED_RECORD_TTL = 30 * 24 * 60 * 60`, `unansweredDay(kv: KVNamespace, claimKey: string, nowSeconds: number): Promise<number>` (adds today, returns distinct days), `clearUnansweredDays(kv: KVNamespace, claimKey: string): Promise<void>`.

- [x] Write failing tests: Mastodon unreachable or 503 throws `PlatformUnavailableError` with `server` set to the claimed instance; when the status lookup 404s and WebFinger names another web domain that then doesn't answer, `server` is the web domain. `unansweredDay` counts distinct UTC days, keeps at most 7, writes with `expirationTtl: UNANSWERED_RECORD_TTL`; `clearUnansweredDays` deletes only when a record exists.
- [x] Run, watch them fail; implement; run, watch them pass.

### Task 2: Count and clear in the verify service; name the server

**Files:**
- Modify: `src/routes/verify.ts` (`checkPlatform`)
- Modify: `src/docs-page.ts` and `README.md` (one sentence each on the 7-day rejection)
- Test: create `src/routes/verify-unanswered-days.test.ts`; adjust `src/routes/verify-unavailable.test.ts` and `src/routes/verify-slow-platform.test.ts`, whose `rememberedFor` asserted exactly one KV put, to ignore the `unanswered|` record.

**Interfaces:**
- Consumes: Task 1.
- Produces: `COUNTS_UNANSWERED_DAYS: ReadonlySet<Platform>` = `{'mastodon'}` in `verify.ts`.

- [x] Write failing tests through `POST /verify/single` with an in-memory KV that honours `expirationTtl`, moving the clock with `vi.setSystemTime`:
  - 6 unanswered days: each `temporarily_unavailable`, error names `Mastodon server <host>`.
  - 7th distinct day: `verified: false`, no `code`, error `Mastodon server <host> hasn't answered on 7 different days, so this can't be verified.`, cached as `failed`.
  - several unanswered checks on one day count once (7 checks on 6 days stays `temporarily_unavailable`).
  - an answered check in between resets (4 days, answered, 6 days: still `temporarily_unavailable`; the next day fails).
  - after failing, an answered verified check verifies again and clears the record.
  - a shared platform (GitHub) unanswered on 8 days stays `temporarily_unavailable` and writes no record.
  - a record read that throws leaves the answer `temporarily_unavailable`.
- [x] Run, watch them fail; implement; run, watch them pass.
- [x] Mutation-check the load-bearing conditions: `>=` to `>` on the 7-day threshold, drop the same-day dedupe, drop the clear; each must turn a test red.
- [x] `npm run test:once` and `npx tsc --noEmit` clean. Not committed: the coordinator commits.

## Open questions for the maintainer

1. Bluesky: does a Bluesky-run PDS count as "the account's own server"? If not, which hostnames mark a Bluesky-run PDS?
2. Bluesky: when the PDS doesn't answer but the appview answers about the post, does that day count, or does the appview's answer clear the count?
3. Record TTL: 30 days, refreshed on each new unanswered day, means unanswered checks more than 30 days apart restart the count. Longer keeps rarely checked claims counting; shorter stores less.
4. Should the 7th-day rejection carry a new machine-readable code (for example `server_unanswered`) so apps can explain it, or stay a plain rejection with no code, as built?
5. A person's server answering 429 (or 408 or 425) counts as unanswered today, though the server is alive and only asking us to slow down. Options: keep counting it, or keep answering `temporarily_unavailable` for those statuses but not count them towards the 7 days.
6. A half-answered Mastodon check counts a day: the status lookup on the handle domain answers 404, then the WebFinger lookup doesn't answer. Should Mastodon and Bluesky share one rule for half-answered checks (see question 2)? Options: a day counts whenever the person's server didn't answer, or any answer from any step clears the count instead.
7. Days are UTC calendar dates, so 7 different days can span about 5 days of real time (from late on the first date to early on the seventh is just over 5 days). Is that acceptable, or should the rule ask for 7 days measured from the first unanswered check, or for distinct days at least 24 hours apart?
8. A server that silently drops connections (every request times out) never fails under this rule, because timeouts can also come from Divine's side. Options: accept that; count timeouts only for a check that ran alone in its request; or confirm with a later scheduled re-check.
9. When an answered check can save neither the clear nor the fallback marker, the old days keep counting, so a later unanswered check can fail the claim until its next answered check. No reset kept in KV can close this, because nothing records that the check was answered. Options: accept it (recommended: it needs both writes to fail on one check of a claim that already has unanswered days, and the next answered check puts it right); keep the count somewhere other than KV, such as a Durable Object; or answer "couldn't check right now" when the reset can't be saved, which withholds a good answer.
