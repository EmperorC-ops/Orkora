import { randomBytes } from 'crypto';

/**
 * Pure helpers for door registration (staff registering guests at the point of
 * entry). Kept free of Nest and Prisma so every rule here is unit-tested without
 * a database. See DOOR_REGISTRATION.md.
 */

// ---------------------------------------------------------------------------
// Registration mode
// ---------------------------------------------------------------------------

export const REGISTRATION_MODES = ['open', 'door_only'] as const;
export type RegistrationMode = (typeof REGISTRATION_MODES)[number];

// ---------------------------------------------------------------------------
// Placeholder email
// ---------------------------------------------------------------------------

/**
 * Guests who give no email still need a user row (registrations belong to a
 * user, and users.email is required and unique). They get a placeholder address
 * on a reserved TLD. ".invalid" is set aside by RFC 2606 so the address can
 * never receive mail and never collides with a real person.
 */
export const DOOR_PLACEHOLDER_DOMAIN = 'door.orkora.invalid';

export function isPlaceholderEmail(email: string | null | undefined): boolean {
  if (typeof email !== 'string') return false;
  return email.trim().toLowerCase().endsWith(`@${DOOR_PLACEHOLDER_DOMAIN}`);
}

export function makePlaceholderEmail(): string {
  return `door-${randomBytes(10).toString('hex')}@${DOOR_PLACEHOLDER_DOMAIN}`;
}

/** The email to show people: blank for a placeholder, the address otherwise. */
export function visibleEmail(email: string | null | undefined): string {
  if (!email) return '';
  return isPlaceholderEmail(email) ? '' : email;
}

// ---------------------------------------------------------------------------
// Phone numbers
// ---------------------------------------------------------------------------

function internationalKey(digits: string): string | null {
  if (digits.length < 8 || digits.length > 15) return null;
  if (digits.startsWith('0')) return null;
  return `+${digits}`;
}

/**
 * Normalise a typed phone number to one canonical key, "+<country><number>",
 * so that "0803 123 4567", "+234 803 123 4567" and "2348031234567" are the same
 * household. Nigeria is the default country: a leading 0 means +234. Returns
 * null when the input cannot be a phone number, so the caller can ask the
 * person at the door to check it.
 */
export function normalizePhone(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  // Only digits and the usual separators. Letters mean this is not a phone.
  if (!/^[+0-9 ()\-.]+$/.test(s)) return null;

  const hadPlus = s.startsWith('+');
  let digits = s.replace(/\D/g, '');
  if (!digits) return null;

  if (hadPlus) return internationalKey(digits);
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
    return internationalKey(digits);
  }
  if (digits.startsWith('234')) return internationalKey(digits);
  if (digits.startsWith('0')) {
    const national = digits.slice(1);
    return national.length >= 8 && national.length <= 10 ? `+234${national}` : null;
  }
  // A bare Nigerian mobile typed without the leading 0 (8031234567).
  if (/^[789]\d{9}$/.test(digits)) return `+234${digits}`;
  return null;
}

/**
 * Every shape a stored phone might take for the same number, after stripping
 * spaces and punctuation: used to match an existing users.phone value against a
 * normalised key.
 */
export function phoneLookupVariants(key: string): string[] {
  const out = new Set<string>([key, key.slice(1)]);
  if (key.startsWith('+234')) {
    const national = key.slice(4);
    out.add(`0${national}`);
    out.add(national);
  }
  return [...out];
}

// ---------------------------------------------------------------------------
// Locations
// ---------------------------------------------------------------------------

export const MAX_DOOR_LOCATIONS = 40;
export const MAX_LOCATION_LENGTH = 80;

function tidy(s: string): string {
  return s.trim().replace(/\s+/g, ' ');
}

/** Read the stored door_locations JSON defensively. */
export function parseDoorLocations(stored: unknown): string[] {
  if (!Array.isArray(stored)) return [];
  const out: string[] = [];
  for (const v of stored) {
    if (typeof v === 'string' && tidy(v)) out.push(tidy(v));
  }
  return out;
}

/**
 * Validate a list of locations from an organizer: trims, collapses spaces,
 * drops blanks, removes case-insensitive duplicates (first spelling wins).
 */
export function normalizeLocations(
  input: unknown,
): { ok: true; locations: string[] } | { ok: false; error: string } {
  if (!Array.isArray(input)) return { ok: false, error: 'Locations must be a list.' };
  const seen = new Set<string>();
  const locations: string[] = [];
  for (const v of input) {
    if (typeof v !== 'string') return { ok: false, error: 'Each location must be text.' };
    const t = tidy(v);
    if (!t) continue;
    if (t.length > MAX_LOCATION_LENGTH) {
      return { ok: false, error: `A location name can be at most ${MAX_LOCATION_LENGTH} characters.` };
    }
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    locations.push(t);
  }
  if (locations.length > MAX_DOOR_LOCATIONS) {
    return { ok: false, error: `An event can have at most ${MAX_DOOR_LOCATIONS} locations.` };
  }
  return { ok: true, locations };
}

/**
 * Resolve the location a guest was registered at. When the event has a
 * configured list, the choice must match one (case-insensitively) and the
 * configured spelling is stored, so reports group cleanly. With no list, free
 * text is accepted. Returns null when the choice is not acceptable.
 */
export function resolveLocation(requested: unknown, configured: string[]): string | null {
  if (typeof requested !== 'string') return null;
  const t = tidy(requested);
  if (!t || t.length > MAX_LOCATION_LENGTH) return null;
  if (configured.length === 0) return t;
  const hit = configured.find((c) => c.toLowerCase() === t.toLowerCase());
  return hit ?? null;
}

// ---------------------------------------------------------------------------
// Ticket code
// ---------------------------------------------------------------------------

const TICKET_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const TICKET_CODE_LENGTH = 10;

/**
 * Same alphabet and length as the public registration path (no 0/O/1/I/L), so a
 * door ticket code looks and reads like any other and works with manual
 * check-in lookup.
 */
export function generateDoorTicketCode(): string {
  const bytes = randomBytes(TICKET_CODE_LENGTH);
  let out = '';
  for (let i = 0; i < TICKET_CODE_LENGTH; i++) {
    out += TICKET_CODE_ALPHABET.charAt((bytes[i] ?? 0) % TICKET_CODE_ALPHABET.length);
  }
  return out;
}
