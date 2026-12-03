# Door registration

For events where staff register guests in person, at one or many sites, and nobody registers online. First use: GHC Shop4Free 2026 (3,000 households across the city). Orkora is the single place the data is collected, so follow-up can be planned from one list.

## What it does

- An event can be set to **in person only** (`registration_mode = 'door_only'`). The public page shows no sign-up, and the API refuses online and VIP-link registration for that event.
- Staff open **Door registration** on the event page (`/dashboard/events/:id/door`), pick their site, and register each guest in a few seconds.
- Each guest becomes a normal registration, so the roster, CSV export, analytics and campaigns all work. Door guests are tagged `source = 'door'` with their site.
- There is no ticket step for the guest. The ticket is created already checked in, because registering at the door is arrival.
- Phone **or** email is required. Email is welcome but optional. Phone is what catches the same household registering twice.

## Staff roles

| Action | Role needed |
| --- | --- |
| Register, see latest, undo an entry, see counts | `staff` or higher |
| Switch the event to in person only, edit the list of sites | `organizer` or higher |

Invite each site lead as `staff` of the organization. Staff can also see the whole event roster in the dashboard (names and phone numbers of everyone). Under NDPR, only invite people who need that access, and remove them after the event.

## Guests without an email

The database requires an email on every user, so a guest with no email gets a placeholder address `door-<random>@door.orkora.invalid`. `.invalid` is a reserved domain that can never receive mail.

- Notifications skip placeholder addresses at the single point where email is sent (`NotificationsService.deliver`).
- Campaign audiences drop them.
- Rosters, exports and the door list show the email as blank.
- Resending ticket confirmations skips door registrations.

If the guest later registers elsewhere with a real email, they are a different account. The phone is the household key.

## Duplicate households

The same household must not be registered twice across sites. Checks, in order:

1. Phone is normalised to one key (`+234...`). `0803 123 4567`, `+2348031234567` and `2348031234567` are the same key.
2. A unique index on `(event_id, door_phone_key)` makes the database refuse a second one, even if two sites submit at the same instant.
3. A cross-check against phone numbers on any other registration for the event (for example someone who registered online earlier).
4. The API answers `409` with code `ALREADY_REGISTERED` and who and where they were registered. The screen shows this as a warning.

A mistaken entry can be undone from the latest list (two taps). That frees the phone number and gives the seat back.

## Bad networks

Each guest being typed has a client-generated `requestId`. If the request fails to reach the server, the guest is saved on the phone and retried automatically (when the connection returns, and every 20 seconds). Every retry carries the same `requestId`, and the server returns the original result for a repeated id, so a retry can never create a second registration. Entries the server refuses for good (for example a bad phone number) are shown in red with the reason, and staff can remove and re-enter them.

The queue lives in the browser of that phone. Do not clear site data or switch phones while entries are waiting.

## Capacity

Capacity comes from the event's first free ticket type. The count is enforced inside a database transaction with the ticket type row locked, so two sites cannot both take the last place. Set the free ticket type quantity to the total number of households for the whole event (3,000).

## API

All under `/v1/organizations/:orgId/events/:eventId/door`.

| Method and path | Role | Purpose |
| --- | --- | --- |
| `POST registrations` | staff | Register one guest. Body: `fullName`, `phone?`, `email?`, `location`, `formResponses?`, `requestId?` |
| `GET registrations?location=&limit=` | staff | Latest door registrations, newest first |
| `POST registrations/:id/cancel` | staff | Undo a door registration |
| `GET summary` | staff | Totals, capacity and per-site counts |
| `GET config` | staff | Mode and list of sites |
| `PUT config` | organizer | Set `registrationMode` and `locations` |

## Data model (migration 0032)

- `events.registration_mode` (`open` or `door_only`), `events.door_locations` (JSON list of site names).
- `registrations.source` (`online` or `door`), `door_location`, `registered_by_id`, `door_phone_key`, `door_request_id`.
- Unique indexes on `(event_id, door_phone_key)` and `(event_id, door_request_id)`.

## Going live checklist

1. Run the migration and regenerate the Prisma client (see below).
2. Create the event (or open the existing one). Make sure it is `published` and its end time covers the whole day.
3. Make sure the free ticket type has quantity 3,000.
4. Add the registration questions you want (household size, area, follow-up needs). Keep them short: each one costs seconds per guest.
5. Open Door registration, expand Settings, choose **In person only**, list every site, save.
6. Invite site leads as `staff`. Have each one open the page on their own phone and register a test guest, then undo it.
7. Check the public event page shows no sign-up, and that the venue and the time (with AM or PM) are right.
8. After the event, export the roster CSV. It includes Phone, Source and Site.

## Commands

```powershell
pnpm install
pnpm --filter @orkora/api prisma:generate
pnpm --filter @orkora/api db:migrate
pnpm --filter @orkora/api test
pnpm --filter @orkora/web test
pnpm --filter @orkora/api typecheck
pnpm --filter @orkora/web typecheck
```

## Tests

- `apps/api/src/common/door-registration.spec.ts`: phone normalisation, placeholder email, sites.
- `apps/api/src/modules/registrations/door-registrations.service.spec.ts`: registering, duplicates, retries, capacity, undo, settings.
- `apps/api/src/modules/registrations/door-safety.spec.ts`: placeholders are never emailed, door-only events refuse online sign-up, rosters show door guests honestly.
- `apps/web/scripts/test-door-queue.mjs`: the offline queue.
