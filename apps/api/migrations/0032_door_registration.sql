-- 0032_door_registration.sql
--
-- Door registration: staff register guests at the point of entry. Used for
-- events that run across several locations where Orkora is the single
-- aggregator of who attended, where, and how to follow up.
--
-- events.registration_mode
--   'open'      (default) normal public registration, unchanged.
--   'door_only' public registration and the VIP link are refused by the API;
--               guests are registered by staff at the door instead.
-- events.door_locations
--   JSON array of location names the door screen offers (for example the
--   branch or centre names). Empty means staff may type a location.
--
-- registrations.source           'online' (default) or 'door'.
-- registrations.door_location    which location the guest was registered at.
-- registrations.registered_by_id the staff member who registered the guest.
-- registrations.door_phone_key   normalised phone number, the duplicate guard.
--                                Unique per event, so two volunteers at two
--                                sites cannot register the same household.
--                                NULL for online registrations (NULLs do not
--                                collide in a unique index).
-- registrations.door_request_id  client-generated id so a retried request (bad
--                                network at the door) is a no-op, not a second
--                                registration.
--
-- Guests who give no email get a placeholder user whose address ends in
-- @door.orkora.invalid (a reserved domain that can never receive mail). The
-- API never emails such addresses and hides them from rosters and exports.
--
-- Forward-only and idempotent. Folded into schema.sql for fresh installs.

BEGIN;

ALTER TABLE events ADD COLUMN IF NOT EXISTS registration_mode text NOT NULL DEFAULT 'open'
  CHECK (registration_mode IN ('open', 'door_only'));
ALTER TABLE events ADD COLUMN IF NOT EXISTS door_locations jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE registrations ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'online'
  CHECK (source IN ('online', 'door'));
ALTER TABLE registrations ADD COLUMN IF NOT EXISTS door_location text;
ALTER TABLE registrations ADD COLUMN IF NOT EXISTS registered_by_id uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE registrations ADD COLUMN IF NOT EXISTS door_phone_key text;
ALTER TABLE registrations ADD COLUMN IF NOT EXISTS door_request_id uuid;

CREATE UNIQUE INDEX IF NOT EXISTS registrations_event_door_phone_key
  ON registrations (event_id, door_phone_key);
CREATE UNIQUE INDEX IF NOT EXISTS registrations_event_door_request_key
  ON registrations (event_id, door_request_id);
CREATE INDEX IF NOT EXISTS registrations_event_source_idx
  ON registrations (event_id, source, door_location);

COMMIT;
