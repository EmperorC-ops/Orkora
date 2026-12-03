# Orkora API Security Review

Scope: NestJS API at `apps/api`, DOCS ONLY (no source changed). Focus on the recently
built features (engagement live room, spotlight, chat/Q&A moderation, ticket-code socket
auth, venue gating, VIP links, platform fee / connected accounts). Run against Assessment B
of `BUILD_RISK_ASSESSMENTS.md` plus injection, SSRF, websocket, payments, secrets/PII, and
rate-limiting checks.

Method: static read of controllers, services, guards, DTOs, providers, the websocket
gateway, the global pipe/filter, and the SSRF helper. No dynamic testing was performed, so
the exploitability calls below are reasoned from the code, not from live requests.

## Executive summary

Overall the build is in good shape on the attack path the playbook targets (BOLA, function
level authz, mass assignment). Organizer REST routes are consistently JWT guarded and
org scoped, the RolesGuard correctly anchors to the route org param and rejects header/body
org spoofing, services re-verify ownership by `(orgId, id)` and cross tenant lookups 404,
the global ValidationPipe is strict (whitelist + forbidNonWhitelisted + forbidUnknownValues)
so mass assignment is closed, raw SQL is parameterized, webhook signatures are verified in
constant time with a dedupe ledger, and user supplied URLs are never fetched server side.

The real issues are concentrated in the new websocket gateway: ticket socket event pinning
is not actually enforced for chat/poll/qa write actions (they trust a client supplied
`channelId` / `pollId` / `questionId` instead of the pinned event), there is no per action
rate limiting on the socket, and CORS on the gateway is `origin: '*'`.

Counts by severity:

- CRITICAL: 0
- HIGH: 0
- MEDIUM: 4
- LOW: 4
- INFO: 5

No launch blocker (no B2/B3/B4 critical FAIL) was found. The MEDIUM items are real but
bounded integrity/abuse issues, not cross tenant data disclosure.

---

## MEDIUM

### M1. Ticket socket event pinning is bypassable on chat/poll/qa writes (real issue)

- Where: `apps/api/src/modules/engagement/engagement.gateway.ts:139-159` (`onMessage`),
  `:161-181` (`onPollVote`), `:228-247` (`onUpvote`); service
  `apps/api/src/modules/engagement/engagement.service.ts:206-243` (`postMessage`),
  `:559-576` (`vote`), `:363-378` (`toggleUpvote`).
- What: A ticket authenticated socket is meant to be pinned to its own event
  (`eventAllowed`, gateway `:111-114`). `eventAllowed` only checks the client supplied
  `data.eventId` against `ticketEventId`. But the write actions then act on a different
  client supplied identifier that is never checked against the pinned event:
  - `onMessage` passes `data.channelId` straight to `postMessage`, which does
    `channel.findUnique({ where: { id: channelId } })` and creates a message with no check
    that the channel belongs to `data.eventId` (or to the ticket's event). A ticket holder
    for event A can post into event B's chat channel by sending `{ eventId: A, channelId:
    <B's channel> }`. The row lands in B's channel and surfaces in B's public
    `listMessages` feed.
  - `onPollVote` -> `vote(pollId)` loads the poll by id only; a ticket holder for event A
    can vote on any other event's open poll by id.
  - `onUpvote` -> `toggleUpvote(questionId)` loads the upvote by id only; same cross event
    reach.
- Why it matters: The gateway's own doc comment promises "a ticket socket is additionally
  pinned to its own event." That invariant is the authz boundary for unauthenticated
  ticket holders, and it does not hold for writes. Impact is integrity/abuse (spam or vote
  stuffing into events the holder has no ticket for), not data disclosure, which is why this
  is MEDIUM not HIGH.
- Fix: Resolve the target server side from the pinned/claimed event rather than trusting the
  child id. For chat, look up or derive the channel from `eventId` (as `qa:ask` already does
  via `getOrCreateEventQa`) and reject a `channelId` whose `channel.eventId` does not match
  the allowed event. For poll and upvote, load the resource and verify its
  `session.event.id` / `channel.eventId` equals the allowed event before mutating. Add a
  regression test per action with a ticket socket for event A targeting event B.

### M2. No rate limiting on websocket actions (real abuse vector)

- Where: gateway `apps/api/src/modules/engagement/engagement.gateway.ts` (all
  `@SubscribeMessage` handlers); the global throttler is HTTP only
  (`apps/api/src/app.module.ts:62,85`, `apps/api/src/common/guards/user-throttler.guard.ts`).
- What: `chat:message`, `qa:ask`, `poll:vote`, `qa:upvote` have no throttling. The
  `UserThrottlerGuard` / `ThrottlerModule` only apply to HTTP requests, not Socket.IO
  events. `postMessage` caps body length (1000 chars, service `:214`) but nothing caps
  message rate, so a single authenticated or ticket socket can flood an event room's chat
  and Q&A, and spam the DB with rows.
- Why it matters: Live event chat is a prime spam/abuse target, and the broadcast fans each
  message out to every socket in the room. No per connection throttle means one client can
  degrade the room for everyone and inflate storage.
- Fix: Add a per socket token bucket on the write actions (for example N messages / 10s,
  tighter for `viaTicket` sockets), rejecting with `{ ok: false, error: 'rate_limited' }`.
  Also cap connections per IP/ticket in `handleConnection`.

### M3. Websocket gateway CORS is `origin: '*'` (hardening, real)

- Where: `apps/api/src/modules/engagement/engagement.gateway.ts:62-65`.
- What: The gateway allows any origin, unlike the HTTP server which is locked to an explicit
  allow list (`apps/api/src/main.ts:35-44`). Auth is via `handshake.auth.token` / `.ticket`,
  not cookies, so this is not a classic CSWSH credential ride. But any website can open a
  socket to the gateway and, if it can obtain a token or ticket code (for example a leaked
  or shared ticket code, which is a bearer credential), drive it from an attacker page.
- Why it matters: Combined with M1 and M2 it widens who can abuse the room. Even alone it is
  an unnecessary deviation from the API's own origin policy.
- Fix: Reuse the same `CORS_ORIGINS` allow list as `main.ts` for the gateway `cors.origin`
  instead of `'*'`.

### M4. Unauthenticated ticket-code resolution on connect has no throttle (hardening)

- Where: gateway `handleConnection`
  `apps/api/src/modules/engagement/engagement.gateway.ts:78-104`; service
  `resolveTicketParticipant` `apps/api/src/modules/engagement/engagement.service.ts:29-41`.
- What: A socket may connect with only a ticket code, which is resolved against the DB with
  no connection/attempt throttling (websockets bypass the HTTP throttler, see M2). Ticket
  codes are 10 chars over a 31 symbol alphabet, so blind guessing is impractical, but the
  endpoint is an unbounded guess oracle (valid vs invalid code is distinguishable by whether
  the socket stays connected).
- Why it matters: Low standalone risk because of the code entropy, but it is an
  unthrottled, unauthenticated DB lookup reachable from any origin (M3).
- Fix: Rate limit connection attempts per IP at the gateway, and keep the generic
  disconnect behavior already in place so valid vs invalid is not trivially timable.

---

## LOW

### L1. Spotlight URL accepts `http://` and is stored unvalidated beyond scheme

- Where: `apps/api/src/modules/engagement/engagement.service.ts:99-101` (`setSpotlight`);
  DTO `apps/api/src/modules/engagement/engagement.controller.ts:38-56`.
- What: The spotlight `url` (kind `link` or `video`) is validated only by
  `/^https?:\/\/\S+$/i`, so `http://` is allowed and the value is broadcast to every
  participant to render as a link or embedded video. The regex does block `javascript:` /
  `data:` schemes, so this is not server side XSS, but an organizer (or a compromised
  organizer session) can push a plain `http` URL, and safe rendering is left entirely to the
  web client.
- Why it matters: Mixed content and reliance on the frontend to render an organizer
  controlled URL safely. Not fetched server side (no SSRF, see INFO I3).
- Fix: Require `https:` only, and treat the stored URL as untrusted in the renderer (no
  auto embed of arbitrary origins; allow list known video hosts for the `video` kind).

### L2. Story preview secret falls back to a hardcoded default

- Where: `apps/api/src/modules/events/events.service.ts:72-74`.
- What: `STORY_PREVIEW_SECRET = process.env.STORY_PREVIEW_SECRET || process.env.JWT_PRIVATE_KEY
  || 'orkora-dev-preview-secret'`. If both env vars were ever unset in a deployed
  environment, preview tokens would be signed with a publicly known constant, letting anyone
  mint a token that reveals an unpublished (draft) event's Story composition.
- Why it matters: In practice `JWT_PRIVATE_KEY` is required by the env schema so the
  hardcoded branch should not trigger in prod, and the token only exposes a draft event
  page, so impact is low. It is still a latent secret in source.
- Fix: Require an explicit `STORY_PREVIEW_SECRET` (fail closed if missing in production)
  and drop the hardcoded literal.

### L3. Reusing the JWT private key as the Story preview signing secret (key separation)

- Where: `apps/api/src/modules/events/events.service.ts:72-73`,
  `:839-862` (`signPreviewToken` / `verifyPreviewToken`).
- What: Preview tokens are HMAC-SHA256 signed with `JWT_PRIVATE_KEY` (an RSA private key used
  for RS256 JWTs). Using one key material for two unrelated purposes couples their
  lifecycles: rotating the JWT key silently invalidates outstanding preview links, and any
  future bug that echoes the preview secret would touch the JWT key.
- Why it matters: Defense in depth / key hygiene; no direct exploit.
- Fix: Use a dedicated `STORY_PREVIEW_SECRET` (see L2) distinct from any auth signing key.

### L4. `attendeesForOrg` builds `ORDER BY` by string interpolation

- Where: `apps/api/src/modules/registrations/registrations.service.ts:1115-1187`.
- What: `order by ${orderBy}` is interpolated into a `$queryRawUnsafe` call. Today this is
  SAFE: `orderBy` is derived from `query.sort` through a ternary that can only ever produce
  one of three constant strings, and all actual inputs (`orgId`, `search`, `take`, `skip`)
  are bound parameters. Flagged because an interpolated ORDER BY is one refactor away from
  injection if someone later lets the column come from user input.
- Why it matters: No current vulnerability; it is a fragile pattern worth hardening.
- Fix: Map `query.sort` to a fixed enum and assert membership before building the string, or
  branch to fully static query strings, so the interpolation can never carry caller data.

---

## INFO / by design (confirmed, no change required)

### I1. `getTicketByCode` returns a working `qrToken` for the ticket code holder

- Where: `apps/api/src/modules/registrations/registrations.service.ts:659-670`
  (`getTicketByCode`), `:1492-1546` (`publicTicket`).
- Finding: The public, unauthenticated by-code ticket endpoint returns the signed `qrToken`
  (the check-in credential) and the full venue/join URL, and only masks the email. This is
  intentional: the ticket code is itself a bearer credential, and `checkInByCode`
  (`:898-919`) already admits by code alone, so exposing the QR grants nothing beyond what
  the code already grants. The separate share payload `getTicketShare` (`:678-746`) correctly
  excludes `qrToken` and gates the venue behind `locationOnTicketOnly`. Keep the code secret
  as the actual credential. Noted because it is easy to mistake for a leak.

### I2. Venue/join URL exposure on the ticket is the intended gate behavior

- Where: events `applyLocationGate` `apps/api/src/modules/events/events.service.ts:182-200`,
  applied in `findPublicByCode` (`:164`), `findPublicBySlug` (`:317`), `findById` (`:348`);
  `getForOrg` (`:511-523`) stays ungated for organizers.
- Finding: The join link is always stripped from public reads; `venueName`/`venueAddress`/
  per session `streamUrl` are additionally stripped when `locationOnTicketOnly` is set. The
  venue reappears only on the ticket (`publicTicket`) and the ticket email, which matches the
  design. `findById` (JWT guarded, not org scoped) correctly hides drafts/archived/suspended
  and applies the same gate, so it cannot leak another org's unpublished venue. Consistent
  and correct.

### I3. No server side fetch of user supplied URLs (SSRF PASS)

- Where: searched all `fetch(` / `secureFetch` usages. `secureFetch`
  (`apps/api/src/common/http/secure-fetch.ts`) is the SSRF safe path (https only, private
  range block, redirects disabled, timeouts, body cap) and is used for user URLs in
  campaigns. The spotlight `url`, event `joinUrl`, session `streamUrl`, and recording `url`
  are only stored and handed back to clients, never fetched by the server
  (`recordings.service.ts:339-357` returns `recording.url` to the player; it does not fetch
  it). Payment provider calls go to hardcoded vendor hosts. No SSRF sink found.

### I4. Payments webhooks: signatures verified, idempotent, amount gated (PASS)

- Where: `apps/api/src/modules/payments/payments.controller.ts:85-108`,
  `payments.service.ts:412-466` (`handleWebhook`), providers
  `paystack.provider.ts:102-114` (HMAC-SHA512, constant time),
  `flutterwave.provider.ts:91-103` (constant time hash compare), Stripe uses the SDK verifier
  (not re-read here but same controller path requires the `stripe-signature` header).
- Finding: Raw body is captured (`main.ts:49`) and used for signature verification; a missing
  signature is 401; unknown provider is 400. Idempotency is enforced by a unique
  `webhook_events (provider, providerEventId)` insert plus an idempotent order state machine.
  A dedicated `verifySettlementAmount` (`:574-660`) quarantines underpaid/wrong currency
  captures before issuing tickets. The platform fee / connected accounts split is gated by
  `connectedAccountsEnabled()` and `assertReadyForProvider`, and the provider is resolved
  server side from the org preference, so the client cannot force a provider or skip the fee.
  Solid.

### I5. Core authz, mass assignment, and error hygiene (PASS)

- RolesGuard (`apps/api/src/common/guards/roles.guard.ts`) anchors to the route org param,
  rejects mismatching `X-Organization-Id` / body `organizationId`, uses a role hierarchy, and
  default denies. Organizer engagement controllers
  (`engagement.controller.ts:93-261`) all carry `AuthGuard('jwt') + RolesGuard` with
  `@Roles`, and the services re-verify ownership: spotlight scopes the event by `orgId`
  (`setSpotlight`/`clearSpotlight`), while chat/Q&A moderation re-checks organizer membership
  against the event's real org via `assertEventOrganizer` (`engagement.service.ts:344-361`),
  a DB backed check that does not trust JWT claims. `qa:answer` is refused to ticket sockets
  and org verified in the service, so a ticket socket can never post an organizer answer.
- Global ValidationPipe (`main.ts:90-102`) runs `whitelist + forbidNonWhitelisted +
  forbidUnknownValues`, so unknown/privileged fields are rejected at the boundary.
  `UpdateEventDto` (`dto/event.dto.ts:127-209`) exposes no `organizationId`, `status`,
  `vipToken`, or `platformFee*` fields; status changes go through dedicated guarded endpoints
  and the fee is stamped server side, so mass assignment escalation is closed.
- `AllExceptionsFilter` (`common/filters/all-exceptions.filter.ts`) replaces non
  HttpException messages with a generic string (so Stripe/Prisma/SDK internals, partial keys,
  and SQL never reach the wire), logs 5xx to Sentry with a request id, and never logs request
  bodies. JWT verification is RS256 only with issuer check and key rotation support
  (`strategies/jwt.strategy.ts`); the pino logger redacts `authorization`, `cookie`,
  `password`, and `token`. Refresh uses an httpOnly cookie plus a double submit CSRF token
  that is required whenever the refresh cookie is present (`auth.controller.ts:301-342`).
  Identifiers are CSPRNG backed (`randomBytes` for ticket/event/VIP codes; UUIDs for rows),
  so B1 (enumeration) passes.

---

## Assessment B scorecard

- B1 predictable identifiers: PASS (CSPRNG codes, UUID rows).
- B2 BOLA / IDOR: PASS for REST (every service scopes by `(orgId, id)` and 404s cross
  tenant). FAIL (bounded) for the engagement websocket writes, see M1.
- B3 function level authz: PASS (RolesGuard on all organizer routes; ticket sockets refused
  organizer actions; services re-verify org membership).
- B4 mass assignment: PASS (strict global ValidationPipe; no privileged fields on update
  DTOs).
- B5 supporting (JWT handling, rate limiting, error hygiene): mostly PASS, except websocket
  actions have no rate limiting (M2) and the gateway CORS is `*` (M3).
