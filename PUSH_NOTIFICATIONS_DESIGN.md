# Push Notifications (PWA Phase 3) Design

Status: proposed, not built. Date: 2026-10-05.

Follows PWA Phase 1 (install prompts on the ticket page and live room) and
Phase 2 (the /app launcher). Those get Orkora onto an attendee's home screen.
This phase is the reason to keep it there: "doors are open", "the session
starts in ten minutes", "you're checked in", pushed to the phone without the
attendee having a tab open.

## 1. Why, and why now

An installed icon with no reason to tap it gets deleted. Push turns the
install into a channel the organizer controls on the day, and pulls people
back into the live room at the moments that matter. It also gives organizers
a way to reach attendees that does not depend on email delivery, which we
have just learned can fail silently (see the Postmark quota incident).

Push is a retention layer on top of the install, not a replacement for the
ticket email. Reach is partial by design (section 9).

## 2. Scope

### MVP (3 to 4 engineering days)

1. Attendee opt-in from the ticket page and the live room, shown only once the
   PWA is installed.
2. Backend subscription storage and a send service with dead-endpoint pruning.
3. Organizer manual send from Live Control: compose, pick an audience, send.
4. "You're checked in" push on check-in (a one-line hook; nearly free).
5. Service worker handlers to display the notification and open the right
   page on tap.

### Deferred to v1.1

- Scheduled "starts in 30 minutes" push (cron scanning upcoming events).
- "Doors open" on status transition (rides on the shelved status cron).
- Audience segmentation beyond the three MVP audiences.
- Delivery metrics beyond sent / failed / pruned counts.

### Out of scope

- Native app push (APNs / FCM via expo-notifications). The schema leaves room
  for native tokens so nothing here is thrown away (section 4).
- SMS fallback. Termii / Twilio already exist for OTP; a push-or-SMS decision
  is a product question for later.

## 3. Running cost

Effectively zero. Web Push has no vendor fee: messages go through the
browsers' own push services (Google for Chrome and Android, Apple for Safari
and installed iOS PWAs, Mozilla for Firefox), authenticated by a VAPID key
pair generated once. Subscriptions live in the existing Postgres. Sending
runs in the existing NestJS API on Render. The scheduled trigger (v1.1)
uses the ScheduleModule cron that payments already runs. One new npm
dependency: `web-push`.

At event scale (hundreds to low thousands of subscribers) in-process sending
is fine. A queue is a later concern, not an MVP one.

## 4. Data model

One table. `user_id` and `ticket_id` are both nullable so a subscription can
belong to a signed-in user (organizer, logged-in attendee) or to a ticket
holder who never created an account (the same two identities the live room
already accepts). `platform` distinguishes web push endpoints from future
native device tokens.

```prisma
model PushSubscription {
  id         String    @id @default(dbgenerated("uuidv7()")) @db.Uuid
  userId     String?   @map("user_id") @db.Uuid
  ticketId   String?   @map("ticket_id") @db.Uuid
  eventId    String    @map("event_id") @db.Uuid
  platform   String    @default("web") // 'web' | 'ios' | 'android' (native, later)
  endpoint   String    @unique
  p256dh     String
  auth       String
  userAgent  String?   @map("user_agent")
  lastSentAt DateTime? @map("last_sent_at") @db.Timestamptz
  createdAt  DateTime  @default(now()) @map("created_at") @db.Timestamptz

  user   User?  @relation(fields: [userId], references: [id], onDelete: Cascade)
  ticket Ticket? @relation(fields: [ticketId], references: [id], onDelete: Cascade)
  event  Event  @relation(fields: [eventId], references: [id], onDelete: Cascade)

  @@index([eventId])
  @@index([userId])
  @@index([ticketId])
  @@map("push_subscriptions")
}
```

Migration `0026_push_subscriptions.sql`, forward-only, additive, idempotent,
folded into schema.sql:

```sql
BEGIN;

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id            uuid primary key default uuidv7(),
  user_id       uuid references users(id) on delete cascade,
  ticket_id     uuid references tickets(id) on delete cascade,
  event_id      uuid not null references events(id) on delete cascade,
  platform      text not null default 'web',
  endpoint      text not null unique,
  p256dh        text not null,
  auth          text not null,
  user_agent    text,
  last_sent_at  timestamptz,
  created_at    timestamptz not null default now(),
  constraint push_subscriptions_owner_chk
    check (user_id is not null or ticket_id is not null)
);

CREATE INDEX IF NOT EXISTS push_subscriptions_event_idx  ON push_subscriptions(event_id);
CREATE INDEX IF NOT EXISTS push_subscriptions_user_idx   ON push_subscriptions(user_id);
CREATE INDEX IF NOT EXISTS push_subscriptions_ticket_idx ON push_subscriptions(ticket_id);

COMMIT;
```

Why `endpoint` is the unique key: a browser issues one endpoint per
subscription, and re-subscribing from the same device yields the same
endpoint. Upserting on it makes the subscribe call idempotent and means a
device that re-opts in does not accumulate duplicates.

Why `event_id` is required: every push we send is about an event, and the
organizer's audience is always scoped to one event. Scoping at write time
makes the send query a single indexed lookup and makes tenancy trivial: an
organizer of event A cannot reach subscribers of event B.

Why not store a per-user global subscription: an attendee may hold tickets
to events run by different organizations. A global subscription would let
organization A push to someone who only opted in for organization B's event.
Per-event opt-in is the honest consent boundary.

## 5. Keys and configuration

Generate once, store on the API service:

```
VAPID_PUBLIC_KEY=...
VAPID_PRIVATE_KEY=...
VAPID_SUBJECT=mailto:support@orkora.events
```

Added to `env.schema.ts` as optional strings. When unset, push is disabled:
the subscribe endpoint returns 503 with a clear message, the opt-in button
does not render (the web reads the public key from a config endpoint), and
the send service logs and returns `{ disabled: true }`. This mirrors the
"no POSTMARK_TOKEN" behaviour, except that we never silently pretend to
send: push off is explicit, never a console fallback.

Add to `render.yaml` and `render.staging.yaml` under Notifications with
`sync: false`, and to `.env.example`. The public key is also exposed by
`GET /v1/push/config` (unauthenticated; it is public by nature).

## 6. API

All under a new `PushModule` (`apps/api/src/modules/push/`), following the
engagement module's split: a service with the logic, controllers for the
attendee and organizer surfaces, and the global ValidationPipe whitelist
means every body is a decorated DTO.

### Attendee

```
GET  /v1/push/config
     -> { enabled: boolean, publicKey: string | null }

POST /v1/events/:eventId/push/subscribe
     auth: JWT (signed-in) OR body.ticket (ticket code; resolved exactly as
           EngagementService.resolveTicketParticipant does, and pinned to
           :eventId so a ticket for another event is refused)
     body: { endpoint, keys: { p256dh, auth }, ticket?: string }
     -> { ok: true }
     Upserts on endpoint. Records user_id or ticket_id, event_id, user agent.

DELETE /v1/events/:eventId/push/subscribe
     body: { endpoint }
     -> { ok: true }
     Deletes by endpoint. No auth beyond knowing the endpoint: an endpoint is
     an unguessable capability URL issued to that device, so possession is
     proof enough, and making unsubscribe frictionless is the right default.
```

Rate limit: subscribe is throttled per IP via the existing ThrottlerModule
(the default 300/min is fine; it is called once per device).

### Organizer

```
POST /v1/organizations/:orgId/events/:eventId/push/send
     guard: AuthGuard('jwt') + RolesGuard, @Roles('organizer')
     body: {
       title: string (1..80),
       body: string (1..200),
       url?: string (same-origin path only, e.g. /e/CODE/live; default is the
             event's live room),
       audience: 'registered' | 'checked_in' | 'in_room'
     }
     -> { audience, matched, sent, failed, pruned }

GET  /v1/organizations/:orgId/events/:eventId/push/stats
     guard: same
     -> { subscribers, byPlatform: { web: n } }
```

Audience resolution (one query each, all scoped to event_id):

- `registered`: every subscription for the event.
- `checked_in`: subscriptions whose ticket (or whose user's ticket for this
  event) has status `checked_in`.
- `in_room`: subscriptions whose user_id or ticket_id currently has a socket
  in the event's engagement room. The gateway already tracks room membership
  for the presence count; expose a `participantsInRoom(eventId)` that returns
  the set of (userId) values from connected sockets' `client.data`.

Organizer sends are rate limited to 10 per event per 10 minutes, enforced in
the service (a sliding window keyed on eventId, same shape as the gateway's
socket limiter). This is a safety net against a mis-click loop, not a quota.

### Internal hook

`RegistrationsService.applyCheckIn` calls
`push.sendToTicket(ticket.id, { title: "You're checked in", body: ... })`
after the status flip, fire-and-forget with the failure logged. Same
"never fail the business operation over a notification" rule as email,
but push failures also go to Sentry (section 8).

## 7. Send service

```ts
class PushService {
  // Returns counts; never throws for per-subscription failures.
  async sendToEvent(eventId, audience, payload): Promise<SendResult>;
  async sendToTicket(ticketId, payload): Promise<SendResult>;
  async sendToUser(userId, eventId, payload): Promise<SendResult>;
}
```

Per subscription: `webpush.sendNotification(sub, JSON.stringify(payload),
{ TTL: 3600, urgency: 'high' })`.

Failure handling, per the Web Push spec:

- 404 or 410: the subscription is gone (user revoked, browser rotated it).
  Delete the row. Counted as `pruned`.
- 429: back off and retry once after the `Retry-After` header. Counted as
  `failed` if the retry also fails.
- Other 4xx / 5xx / network: counted as `failed`, logged with the status.

Sends fan out with a concurrency cap of 20 (a small p-limit style helper;
no new dependency needed) so a 2,000-subscriber event completes in a few
seconds without opening 2,000 sockets at once.

Payload shape, kept small (push payloads are limited to roughly 4 KB and
must be encrypted per message):

```json
{ "title": "Doors are open", "body": "Head to Hall B.", "url": "/e/ZQNP25/live", "tag": "evt-ZQNP25" }
```

`tag` collapses repeated notifications for the same event into one on the
device instead of stacking them. No PII in the payload: no names, no email,
no ticket codes. The URL is a same-origin path; the service worker refuses
anything else.

## 8. Observability

- Every organizer send logs one structured line at info,
  `{ eventId, audience, matched, sent, failed, pruned }`, and returns the
  same counts in the response so the organizer sees them inline. We do not
  write sends to `brand_analytics`; that table is for attendee-side funnel
  events (opt-in shown / granted / denied), which section 11 covers.
- Any send where `failed > 0 && sent === 0` (every endpoint rejected) is
  reported to Sentry at warning level: that pattern means the VAPID keys
  are wrong or the push services are refusing us, not that one phone was
  off.
- Subscribe / unsubscribe counts per event are visible via the stats
  endpoint; the organizer console shows "N subscribers" next to the send
  form so expectations are set before sending.

## 9. Reach, consent, and platform limits

What actually works, and where:

- Android Chrome, Edge, Samsung Internet, and desktop Chrome / Edge / Firefox:
  push works whether or not the PWA is installed. Permission prompt must be
  triggered by a user gesture.
- iOS and iPadOS 16.4 and later: push works only for a PWA installed to the
  home screen, and the permission request must come from a user gesture
  inside the installed app. Safari in a tab cannot receive push. This is why
  Phases 1 and 2 are prerequisites, and why the opt-in button renders only
  when `isStandalone()` is true.
- macOS Safari: push works from Safari 16 for installed web apps.

Consent rules the implementation enforces:

- Opt-in is per event (section 4). The button copy says what the organizer
  of this event may send.
- The button is never shown on first paint. The ticket page shows it after
  the ticket has loaded and the PWA is installed; the live room shows it
  after the socket connects. Nothing nags: a dismissal is remembered per
  surface for 7 days, reusing InstallPrompt's dismissal pattern.
- Unsubscribe is one tap on the same surface, and `DELETE` needs no auth
  beyond the endpoint.
- The organizer send form shows the subscriber count and a preview, and
  requires a confirm click. There is no "send to all my events".

Expectation setting for organizers: opt-in rates for web push in the wild
are typically a minority of visitors. Push is for the people who want to be
pulled back in, not for announcing to everyone. The ticket email remains
the record of truth.

## 10. Service worker

Two handlers added to `sw.js` (bump VERSION to v7):

```js
self.addEventListener('push', (event) => {
  const data = event.data ? event.data.json() : {};
  const url = sameOriginPath(data.url) ?? '/app';
  event.waitUntil(
    self.registration.showNotification(data.title ?? 'Orkora', {
      body: data.body ?? '',
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-32.png',
      tag: data.tag,
      data: { url },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = event.notification.data?.url ?? '/app';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      const existing = list.find((c) => 'focus' in c);
      if (existing) {
        existing.navigate(url);
        return existing.focus();
      }
      return self.clients.openWindow(url);
    }),
  );
});
```

`sameOriginPath` accepts only a string starting with a single `/`, so a
malformed or hostile payload can never open an external site from a
notification tap.

## 11. Web client

New `lib/push.ts`:

```ts
export async function pushSupported(): Promise<boolean>;   // SW + PushManager + Notification present
export async function currentSubscription(): Promise<PushSubscription | null>;
export async function subscribe(eventId: string, ticket?: string): Promise<'granted' | 'denied' | 'unsupported'>;
export async function unsubscribe(eventId: string): Promise<void>;
```

`subscribe` fetches `/v1/push/config`, calls
`registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })`
with the base64url-decoded public key, and POSTs the result. It must be
called from a click handler.

New `app/_components/PushOptIn.tsx`, rendered on the ticket page (after
InstallPrompt) and in the live room (next to the presence pill):

- Hidden unless `isStandalone()` on iOS, or `pushSupported()` elsewhere,
  and push is enabled server-side.
- Three states: "Get notified about this event" (button), "Notifications
  on" (with a small "turn off"), and "Blocked in browser settings" when
  `Notification.permission === 'denied'`.
- Records `push.optin_shown / push.optin_granted / push.optin_denied` through
  the ticket analytics beacon when a ticket code is present, so conversion
  sits next to the install funnel in brand analytics (allowlist extended).

Live Control gains a "Notify attendees" card beside the spotlight controls:
title, body, audience radio, subscriber count, preview, send. The response
counts render inline ("Sent to 143, 2 pruned").

## 12. Security review notes

- Tenancy: organizer send and stats are org-scoped via RolesGuard and
  re-scoped by (orgId, eventId) in the service, same as spotlight.
- Ticket-code subscribe is pinned to `:eventId` exactly like the live room:
  a code for event A cannot subscribe to event B's pushes.
- Endpoints are capability URLs; they are never returned by any read
  endpoint, never logged in full (log the host and a hash), and the stats
  endpoint returns counts only.
- No PII in payloads. Same-origin URL enforcement in both the API (DTO
  validator) and the service worker (defence in depth).
- VAPID private key is an env secret with `sync: false`; it never reaches
  the client. Rotating it invalidates every subscription (they are bound to
  the public key), so rotation is a planned event with re-opt-in, not a
  routine.
- Organizer sends are rate limited per event; subscribe is IP-throttled.

## 13. Build order and estimate

| Step | Work | Est. |
|------|------|------|
| 1 | Migration 0026, Prisma model, env schema, render.yaml, `web-push` dep | 0.5 d |
| 2 | PushModule: config endpoint, subscribe / unsubscribe, service with prune and concurrency cap, tests | 1.5 d |
| 3 | Service worker push + notificationclick, VERSION v7 | 0.25 d |
| 4 | `lib/push.ts` + `PushOptIn` on ticket page and live room, analytics kinds | 1 d |
| 5 | Organizer send + stats endpoints, Live Control "Notify attendees" card | 1 d |
| 6 | Check-in hook, Sentry reporting, verification, docs | 0.5 d |
| | **MVP total** | **~4.75 d** |

v1.1 (scheduled "starts soon" cron, "doors open" on status transition,
richer audiences): a further 1.5 to 2 days once opt-in rates are known.

## 14. Rollout

1. Ship with `VAPID_*` unset on production: everything deploys dark, the
   opt-in button does not render, nothing changes for attendees.
2. Set the keys on staging, verify end to end on an Android phone and an
   installed iOS PWA using a test event.
3. Set the keys on production. The opt-in button appears for installed
   users on their next visit.
4. First real use: an organizer sends one "doors open" from Live Control
   to a small event and reads the counts.

Rollback is removing the `VAPID_*` env vars: push goes dark again with no
code change and no data loss (subscriptions stay, unused, until the keys
return).

## 15. Open questions

- Should "you're checked in" be opt-out per event, or always on for anyone
  subscribed? Proposed: always on for subscribers; it is the single most
  useful push and it is tied to an action the attendee just took.
- Should the organizer manual send also post the same text as a spotlight
  announcement in the live room? Proposed: yes, as a checkbox defaulting to
  on, so people already in the room see it without a push.
- Quiet hours: do we refuse sends between, say, 23:00 and 07:00 event-local
  time unless the organizer overrides? Proposed for v1.1.
