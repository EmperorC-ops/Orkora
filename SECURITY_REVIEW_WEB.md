# Orkora Web App Security Review

Scope: `apps/web` (Next.js App Router), focused on recently built features (live second screen, spotlight, registration questions, venue gating, shareable OG cards, ticket page). Docs only, no source was modified. Cross referenced into `apps/api` and `packages/contracts` where the web behaviour depends on a server side control.

Date: 2026-10-03

## Executive summary

No critical or clearly exploitable remotely triggerable vulnerability was found in the web app. The recently built surfaces are, in the main, written defensively: all user and organizer supplied content is rendered as React text (no `dangerouslySetInnerHTML` exists anywhere in `app`, `lib`, or `components`), the video embed parser strictly allowlists YouTube and Vimeo, the registration linkify is http/https only, the open redirect sanitizer is robust, venue gating is honored on every public surface, and the OG ticket card excludes the QR token.

The findings below are mostly hardening items and two access control and credential handling items worth confirming against intent.

Counts by severity:

- CRITICAL: 0
- HIGH: 0
- MEDIUM: 2
- LOW: 3
- INFO: 6

Real exploitable issues: none confirmed. The MEDIUM items are an information exposure by design that should be confirmed, and a bearer credential carried in URLs. Everything else is defense in depth.

---

## MEDIUM

### M1. Live engagement reads are fully public by event id, so the "register to join" gate does not protect chat or Q&A content

- Files:
  - `apps/web/app/(public)/e/[code]/live/page.tsx:154-172` (unauthenticated bootstrap fetches)
  - `apps/api/src/modules/engagement/engagement.controller.ts:62-88` (`PublicEngagementController`, no guards)

- Why it matters: The live room client shows a register gate when there is no ticket code and no token (`setSignedOut(true)` at `live/page.tsx:148-151`), which reads as "you must register to see the room." But the REST bootstrap endpoints for chat, polls, questions, and spotlight are called with a plain `fetch` and no credential, and the server controller has no guard. The event id needed to call them is returned by the public `by-code` endpoint (`live/page.tsx:126`). So anyone, with no ticket, can read the full chat history and Q&A, which include each participant's `user.fullName`, by hitting `/v1/events/:eventId/engagement/chat` and `/questions` directly. Attendee display names and message bodies are effectively world readable.

- This is not a client self authorization bug. The client does not trust itself; the server intentionally serves these reads publicly (the controller comment says "Public read"). The concern is that the public scope is wider than the UI gate implies, and it discloses attendee names and chat content.

- Fix: Decide and document whether live engagement content is meant to be attendee only. If it is, gate the four `PublicEngagementController` reads behind the same ticket or token check the websocket uses (accept the `?t=` ticket code or a bearer token and verify it server side before returning messages). If public reads are intended, drop the display name to an initial or first name in the public payload and keep full names only on the authenticated organizer feed, and soften the gate copy so it does not overstate confidentiality.

### M2. Ticket code is a long lived bearer credential carried in page URLs (history, server and CDN logs)

- Files:
  - `apps/web/app/t/[code]/page.tsx:79` (`/e/${code}/live?t=${ticket.code}`)
  - `apps/web/app/(public)/e/[code]/live/page.tsx:139-147` (ticket code read from `?t=` and used as socket auth)
  - `apps/api/src/modules/registrations/registrations.service.ts:658-668` (`getTicketByCode` returns `qrToken`, masked email, venue, join link)

- Why it matters: The ticket code is a powerful secret. Possessing it lets the holder open the live room (it is the socket credential), and fetch the ticket payload which includes the signed `qrToken` (the check in credential) and the gated venue. The code is placed in the URL path (`/t/CODE`) and query string (`/live?t=CODE`). URLs land in browser history, referrer headers, proxy and CDN access logs, and any analytics that capture `location`. A code leaked from a log or a shared screenshot of the address bar grants live room access and reveals the QR token.

- Partial mitigations already present and verified: `Referrer-Policy: strict-origin-when-cross-origin` is set globally in `apps/web/next.config.mjs:55`, so cross origin subresources (the YouTube iframe) and outbound links receive only the origin, not the path or query. External anchors use `rel="noopener noreferrer"` (`live/page.tsx:348`, `t/[code]/page.tsx:129`). The holder email is masked server side (`getTicketByCode` at service `:667-668`). So third party referrer leakage of the code is already blocked; the residual exposure is logs and local history.

- Fix: Treat the code as a token in transit. Prefer carrying it in a header or a short lived exchanged session rather than the query string for the live room, or exchange `?t=CODE` for an httpOnly cookie on first load and strip it from the URL with `history.replaceState`. At minimum, ensure the ticket code and `?t=` query are scrubbed from any access log and analytics pipeline, and keep the current referrer policy. Consider rotating or expiring codes after the event.

---

## LOW

### L1. Spotlight video iframe has no `sandbox` attribute

- File: `apps/web/app/(public)/e/[code]/live/page.tsx:336-342`

- Why it matters: The iframe `src` is safe because it is produced only by `toEmbedUrl`, which strictly allowlists `youtube.com/embed/...` and `player.vimeo.com/video/...` (see `toEmbedUrl` at `:73-100`; it cannot emit `javascript:` or an arbitrary origin because the scheme is reconstructed from a fixed https string for YouTube and the Vimeo branch only returns `raw` after the parsed hostname equals `player.vimeo.com`). So this is defense in depth, not a live hole. Still, an embedded provider frame runs with no sandbox restrictions and a broad `allow` list.

- Fix: Add a minimal `sandbox="allow-scripts allow-same-origin allow-presentation"` to the iframe and trim the `allow` attribute to what playback needs.

### L2. CSP uses `style-src 'self' 'unsafe-inline'`

- File: `apps/web/middleware.ts:68`

- Why it matters: The script policy is strong (`'self' 'nonce-...' 'strict-dynamic'`, no `unsafe-inline`), which is what matters most and which also blocks `javascript:` URLs in enforced mode. Inline styles are a lower risk vector, but `'unsafe-inline'` on styles still permits CSS based data exfiltration and UI redressing in some scenarios. The comment already acknowledges the Tailwind and react-day-picker constraint.

- Fix: Track moving styles to nonced or hashed style tags so `'unsafe-inline'` can be dropped from `style-src`. Lower priority while script-src stays strict.

### L3. Production builds ignore TypeScript and ESLint failures

- File: `apps/web/next.config.mjs:31-35` (`typescript.ignoreBuildErrors: true`, `eslint.ignoreDuringBuilds: true`)

- Why it matters: Not a vulnerability by itself, but it means a security relevant type error or a lint rule (for example a future rule flagging an unsafe `href` or a missing `rel`) will not fail the deploy. The file notes CI still runs `pnpm typecheck`; the risk is a direct deploy that bypasses CI.

- Fix: Gate production deploys on the CI typecheck and lint passing, and remove these escape hatches once the backlog is clean.

---

## INFO and hardening suggestions

### I1. Spotlight `url` DTO validates only as a string; the http/https guarantee is enforced one layer deeper

- Files: `apps/api/src/modules/engagement/engagement.controller.ts:52-55` (`@IsString() @MaxLength(2000) url`), `apps/api/src/modules/engagement/engagement.service.ts:99` (`if (url && !/^https?:\/\/\S+$/i.test(url)) throw ...`).
- The service layer regex is what actually prevents a `javascript:` spotlight link, so the rendered anchor at `live/page.tsx:344-352` is safe today. Add `@IsUrl` (or a scheme constraint) on the DTO as well, so the contract documents the rule and a future refactor of the service cannot silently drop it.

### I2. `@IsUrl` for `joinUrl` and `streamUrl` permits `ftp` and any host; client does not re-validate scheme

- Files: `apps/api/src/modules/events/dto/event.dto.ts:119-120,203-204` and `:329` (`@IsUrl({ require_tld: false })`), rendered at `apps/web/app/t/[code]/page.tsx:127` and `apps/web/app/(public)/e/[code]/page.tsx:468`.
- `@IsUrl` rejects `javascript:` (so no XSS via these anchors), which is the important part. It does by default allow `ftp://`. Consider restricting to `{ protocols: ['http','https'], require_protocol: true }` and having the client also drop any non http/https href as belt and suspenders.

### I3. `streamUrl` anchor uses `rel="noreferrer"` only, others use `rel="noopener noreferrer"`

- File: `apps/web/app/(public)/e/[code]/page.tsx:470`.
- `noreferrer` implies `noopener` in modern browsers, so this is safe. For consistency and older engines, use `rel="noopener noreferrer"` as the rest of the app does.

### I4. CSP `frame-src` omits `player.vimeo.com` while `toEmbedUrl` can emit Vimeo embeds

- Files: `apps/web/middleware.ts:78` (frame-src allows `www.youtube.com` but not Vimeo), `apps/web/app/(public)/e/[code]/live/page.tsx:94-98`.
- This is a functionality gap, not a security hole: a Vimeo spotlight video would be blocked by CSP and silently fail to render. Either add `https://player.vimeo.com` to `frame-src` or drop Vimeo from `toEmbedUrl` so the UI falls back to the plain link.

### I5. `access_token` stored in `sessionStorage`

- File: `apps/web/lib/auth.ts:264-270`.
- A standard SPA tradeoff. The refresh token is deliberately kept out of JS and trusted only from the httpOnly cookie (`persistTokens` comment at `:266-269`), which is the right call and limits the blast radius of any XSS. The strong `script-src` CSP further reduces XSS risk. No change required; noted for completeness.

### I6. Public share payload exposes attendee first name by ticket code

- Files: `apps/api/src/modules/registrations/registrations.service.ts:675-744` (`attendeeFirstName`), consumed by `apps/web/app/og/ticket/[code]/route.tsx:51-72`.
- The share endpoint is intentionally public so link unfurls work, and it correctly excludes the `qrToken` and nulls `venueName` when `locationOnTicketOnly` is set (`service :734-738`). It does return the attendee first name keyed by ticket code. Minor PII given the code is semi secret and the exposure is a first name only. Acceptable; flagged so it is a conscious decision.

---

## Confirmed safe (checked, no action needed)

These were specifically examined and found correct, to avoid re-flagging later:

- XSS: no `dangerouslySetInnerHTML` anywhere in `app`, `lib`, or `components`. Spotlight `title`, `body`, and chat and Q&A message bodies are rendered as JSX text (`live/page.tsx:329,332,509,515,543`; organizer console `live/page.tsx:180,268`), so markup cannot be injected. `whitespace-pre-line` is a CSS property and does not change escaping.
- `toEmbedUrl` (`live/page.tsx:73-100`) strictly allowlists YouTube and Vimeo hosts and reconstructs the embed URL from fixed https strings; it cannot be coerced to `javascript:` or an arbitrary origin.
- Registration `linkify` (`RegistrationQuestions.tsx:13-36`) matches only `https?://` URLs, renders everything else as escaped text, and emits anchors with `target="_blank" rel="noopener noreferrer"`.
- Open redirect: `safeInternalPath` (`lib/auth.ts:234-262`) resolves the candidate against a fixed origin and rejects anything that changes origin, plus protocol relative, backslash, and C0/DEL/space inputs (it explicitly defends the `/%09/evil.com` tab stripping trick). The login page routes all `next` values through it (`login/page.tsx:37,56,88`).
- Venue gating is honored on every public surface: public event page hides venue when `locationOnTicketOnly` (`e/[code]/page.tsx:371,382`), the OG ticket card and share payload null the venue when gated (`registrations.service.ts:738`), and the OG event route only renders title, date, banner, and brand (`og/event/[code]/route.tsx`).
- OG ticket card is built only from the safe share payload with no QR token and no check in data (`og/ticket/[code]/route.tsx:10-20,51-54`).
- `getTicketByCode` masks the holder email on the public bearer endpoint (`registrations.service.ts:667-668`).
- Organizer live console calls only org scoped endpoints via `engagementApi(orgId)` and `eventsApi(orgId)`, with `orgId` taken from the active org selection (`live/page.tsx:39-40`), and the server enforces `AuthGuard('jwt') + RolesGuard` on every organizer controller (`engagement.controller.ts:95,145,194,233`). The client selects an org; the server authorizes. No client side trust for authorization.
- Client env usage is limited to `NEXT_PUBLIC_*` and `NODE_ENV`; no secret env var is referenced from client code.
- Script CSP is strict (`'self' 'nonce' 'strict-dynamic'`, no `unsafe-inline`), nonce minted per request in middleware, with `object-src 'none'`, `base-uri 'self'`, `frame-ancestors 'none'`, and `form-action 'self'`. `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and a sensible `Permissions-Policy` are set in `next.config.mjs`. Invite accept pages add `no-referrer` and `noindex`.
