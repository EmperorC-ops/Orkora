import { apiFetch } from './auth';

export type EventKind = 'physical' | 'virtual' | 'hybrid';
export type EventStatus = 'draft' | 'published' | 'live' | 'ended' | 'archived';

// Topic categories for discovery/SEO. Must stay in sync with the API's
// EVENT_CATEGORIES list (apps/api/src/modules/events/dto/event.dto.ts).
export const EVENT_CATEGORIES: { slug: string; label: string }[] = [
  { slug: 'music', label: 'Music' },
  { slug: 'tech', label: 'Tech' },
  { slug: 'business', label: 'Business' },
  { slug: 'arts-culture', label: 'Arts & Culture' },
  { slug: 'food-drink', label: 'Food & Drink' },
  { slug: 'faith', label: 'Faith' },
  { slug: 'sports-fitness', label: 'Sports & Fitness' },
  { slug: 'wellness', label: 'Wellness' },
  { slug: 'education', label: 'Education' },
  { slug: 'community', label: 'Community' },
  { slug: 'fashion', label: 'Fashion' },
  { slug: 'comedy', label: 'Comedy' },
  { slug: 'film', label: 'Film' },
  { slug: 'other', label: 'Other' },
];

export function categoryLabel(slug: string | null | undefined): string | null {
  if (!slug) return null;
  return EVENT_CATEGORIES.find((c) => c.slug === slug)?.label ?? slug;
}

export interface OrganizerEventSummary {
  id: string;
  code: string;
  slug: string;
  title: string;
  kind: EventKind;
  startAt: string;
  endAt: string;
  timezone: string;
  status: EventStatus;
  bannerUrl: string | null;
  capacity: number | null;
  category: string | null;
  city: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EventTier {
  id: string;
  name: string;
  description: string | null;
  priceMinor: number;
  currency: string;
  quantityTotal: number | null;
  quantitySold: number;
  minPerOrder: number;
  maxPerOrder: number;
  saleStartsAt: string | null;
  saleEndsAt: string | null;
  isGroup: boolean;
  groupSize: number | null;
  position: number;
}

export interface EventTrack {
  id: string;
  name: string;
  color: string | null;
}

export interface EventSession {
  id: string;
  eventId: string;
  trackId: string | null;
  title: string;
  description: string | null;
  startAt: string;
  endAt: string;
  streamUrl: string | null;
  capacity: number | null;
  requiresRsvp: boolean;
}

export interface EventSpeaker {
  id: string;
  fullName: string;
  title: string | null;
  bio: string | null;
  avatarUrl: string | null;
  socialLinks: Record<string, string>;
}

export type RegistrationFieldType =
  | 'short_text'
  | 'long_text'
  | 'select'
  | 'multiselect'
  | 'number'
  | 'date'
  | 'checkbox'
  // Display-only note (label + optional help text, no input, no answer). Useful
  // with `showIf` to reveal a message or link when an earlier answer matches.
  | 'info';

// A condition that reveals a field only when another field's answer matches.
export interface ShowIf {
  fieldId: string;
  equals: string;
}

// A custom registration question. `id` is the stable key answers are stored
// under (see REGISTRATION_QUESTIONS.md). Mirrors the API/contracts shape.
export interface RegistrationField {
  id: string;
  label: string;
  type: RegistrationFieldType;
  required?: boolean;
  options?: string[];
  placeholder?: string;
  helpText?: string;
  maxLength?: number;
  // When set, this field shows only if the referenced field's answer matches.
  showIf?: ShowIf;
}

/**
 * Whether a field is visible given the current answers. A field with no
 * `showIf` is always visible. For a checkbox controller, "yes"/"true" matches a
 * ticked box; for a multiselect controller, a match means the value is selected;
 * otherwise the controller's answer must equal the target (case-insensitive).
 */
export function isFieldVisible(
  field: RegistrationField,
  answers: Record<string, unknown>,
): boolean {
  const cond = field.showIf;
  if (!cond) return true;
  const v = answers[cond.fieldId];
  const target = cond.equals.trim().toLowerCase();
  if (typeof v === 'boolean') {
    const truthy = target === 'yes' || target === 'true' || target === 'on' || target === '1';
    return v === truthy;
  }
  if (Array.isArray(v)) return v.map((x) => String(x).trim().toLowerCase()).includes(target);
  if (v === undefined || v === null) return false;
  return String(v).trim().toLowerCase() === target;
}

export interface EventDetail extends OrganizerEventSummary {
  description: string | null;
  timezone: string;
  theme: Record<string, unknown>;
  organization: { name: string; logoUrl: string | null; brandColor: string | null };
  tracks: EventTrack[];
  sessions: EventSession[];
  speakers: EventSpeaker[];
  tiers: EventTier[];
  storyPublishedAt?: string | null;
  registrationFields?: RegistrationField[];
  registrationIntroHidden?: boolean;
  // 'door_only': guests are registered in person by staff, never online.
  registrationMode?: 'open' | 'door_only';
  // The event's VIP express link token, if one has been generated. Secret;
  // only ever returned on the organizer read, never on public reads.
  vipToken?: string | null;
  // Whether the platform fee is passed on to attendees (true) or absorbed (false).
  platformFeePassOn?: boolean;
  // Venue reveal. On the organizer read these are always present; on public
  // reads they are null whenever locationOnTicketOnly is true (revealed only on
  // the attendee's ticket + email).
  venueName?: string | null;
  venueAddress?: string | null;
  joinUrl?: string | null;
  locationOnTicketOnly?: boolean;
}

export interface CreateEventInput {
  title: string;
  description?: string;
  kind: EventKind;
  startAt: string;
  endAt: string;
  timezone?: string;
  capacity?: number;
  // `null` is accepted on update to clear an existing banner; the API treats
  // an absent value as "no change" and an explicit null as "remove".
  bannerUrl?: string | null;
  category?: string | null;
  city?: string | null;
  registrationFields?: RegistrationField[];
  registrationIntroHidden?: boolean;
  platformFeePassOn?: boolean;
  // Venue reveal fields. Pass null to clear; absent means no change.
  venueName?: string | null;
  venueAddress?: string | null;
  joinUrl?: string | null;
  locationOnTicketOnly?: boolean;
}

export type UpdateEventInput = Partial<CreateEventInput>;

export const eventsApi = (orgId: string) => {
  const base = `/v1/organizations/${orgId}/events`;
  return {
    list: (status?: EventStatus) =>
      apiFetch<OrganizerEventSummary[]>(`${base}${status ? `?status=${status}` : ''}`),
    create: (input: CreateEventInput) =>
      apiFetch<OrganizerEventSummary>(base, { method: 'POST', json: input }),
    get: (eventId: string) => apiFetch<EventDetail>(`${base}/${eventId}`),
    update: (eventId: string, input: UpdateEventInput) =>
      apiFetch<OrganizerEventSummary>(`${base}/${eventId}`, { method: 'PATCH', json: input }),
    publish: (eventId: string) =>
      apiFetch<OrganizerEventSummary>(`${base}/${eventId}/publish`, { method: 'POST' }),
    unpublish: (eventId: string) =>
      apiFetch<OrganizerEventSummary>(`${base}/${eventId}/unpublish`, { method: 'POST' }),
    archive: (eventId: string) =>
      apiFetch<OrganizerEventSummary>(`${base}/${eventId}/archive`, { method: 'POST' }),
    remove: (eventId: string) =>
      apiFetch<{ ok: boolean }>(`${base}/${eventId}`, { method: 'DELETE' }),

    // VIP express link. `generateVipLink` is idempotent unless `regenerate` is
    // set, in which case a fresh token is minted and the old link stops working.
    generateVipLink: (eventId: string, regenerate = false, label?: string) =>
      apiFetch<{ token: string; code: string }>(`${base}/${eventId}/vip-link`, {
        method: 'POST',
        json: { regenerate, ...(label ? { label } : {}) },
      }),
    revokeVipLink: (eventId: string) =>
      apiFetch<{ token: null }>(`${base}/${eventId}/vip-link`, { method: 'DELETE' }),

    createSpeaker: (
      eventId: string,
      input: { fullName: string; title?: string; bio?: string; avatarUrl?: string | null },
    ) =>
      apiFetch<EventSpeaker>(`${base}/${eventId}/speakers`, {
        method: 'POST',
        json: input,
      }),
    updateSpeaker: (
      eventId: string,
      speakerId: string,
      input: { fullName?: string; title?: string; bio?: string; avatarUrl?: string | null },
    ) =>
      apiFetch<EventSpeaker>(`${base}/${eventId}/speakers/${speakerId}`, {
        method: 'PATCH',
        json: input,
      }),
    deleteSpeaker: (eventId: string, speakerId: string) =>
      apiFetch<{ ok: boolean }>(`${base}/${eventId}/speakers/${speakerId}`, {
        method: 'DELETE',
      }),

    listTracks: (eventId: string) => apiFetch<EventTrack[]>(`${base}/${eventId}/tracks`),
    createTrack: (eventId: string, input: { name: string; color?: string }) =>
      apiFetch<EventTrack>(`${base}/${eventId}/tracks`, { method: 'POST', json: input }),
    updateTrack: (eventId: string, trackId: string, input: { name?: string; color?: string }) =>
      apiFetch<EventTrack>(`${base}/${eventId}/tracks/${trackId}`, {
        method: 'PATCH',
        json: input,
      }),
    deleteTrack: (eventId: string, trackId: string) =>
      apiFetch<{ ok: boolean }>(`${base}/${eventId}/tracks/${trackId}`, {
        method: 'DELETE',
      }),

    createSession: (
      eventId: string,
      input: {
        title: string;
        description?: string;
        trackId?: string;
        startAt: string;
        endAt: string;
        streamUrl?: string;
        capacity?: number;
        requiresRsvp?: boolean;
      },
    ) =>
      apiFetch<EventSession>(`${base}/${eventId}/sessions`, { method: 'POST', json: input }),
    updateSession: (
      eventId: string,
      sessionId: string,
      input: Partial<{
        title: string;
        description: string;
        trackId: string | null;
        startAt: string;
        endAt: string;
        streamUrl: string | null;
        capacity: number | null;
        requiresRsvp: boolean;
      }>,
    ) =>
      apiFetch<EventSession>(`${base}/${eventId}/sessions/${sessionId}`, {
        method: 'PATCH',
        json: input,
      }),
    deleteSession: (eventId: string, sessionId: string) =>
      apiFetch<{ ok: boolean }>(`${base}/${eventId}/sessions/${sessionId}`, {
        method: 'DELETE',
      }),

    listTiers: (eventId: string) => apiFetch<EventTier[]>(`${base}/${eventId}/tiers`),
    createTier: (eventId: string, input: Partial<EventTier> & { name: string; priceMinor: number }) =>
      apiFetch<EventTier>(`${base}/${eventId}/tiers`, { method: 'POST', json: input }),
    updateTier: (eventId: string, tierId: string, input: Partial<EventTier>) =>
      apiFetch<EventTier>(`${base}/${eventId}/tiers/${tierId}`, { method: 'PATCH', json: input }),
    deleteTier: (eventId: string, tierId: string, force = false) =>
      apiFetch<{ ok: boolean }>(
        `${base}/${eventId}/tiers/${tierId}${force ? '?force=true' : ''}`,
        { method: 'DELETE' },
      ),
  };
};

/**
 * Read the active org id from the access token's memberships claim. We pick
 * the first owner/admin/organizer membership we find.
 */
export function readActiveOrgId(): string | null {
  if (typeof window === 'undefined') return null;
  const token = sessionStorage.getItem('access_token');
  if (!token) return null;
  try {
    const [, body] = token.split('.');
    if (!body) return null;
    const payload = JSON.parse(
      atob(body.replace(/-/g, '+').replace(/_/g, '/')),
    ) as { memberships?: Array<{ orgId: string; role: string }> };
    const ms = payload.memberships ?? [];
    const elevated = ms.find((m) =>
      ['owner', 'admin', 'organizer'].includes(m.role),
    );
    return (elevated ?? ms[0])?.orgId ?? null;
  } catch {
    return null;
  }
}

/**
 * Format a tier price for display. Treats price 0 as "Free" and falls back
 * to a `CCC 1,000.00` shape when the locale cannot map the currency.
 */
export function formatPrice(priceMinor: number, currency: string): string {
  if (priceMinor === 0) return 'Free';
  const major = priceMinor / 100;
  try {
    return new Intl.NumberFormat('en-NG', {
      style: 'currency',
      currency: currency.toUpperCase(),
    }).format(major);
  } catch {
    return `${currency.toUpperCase()} ${major.toFixed(2)}`;
  }
}

/**
 * "YYYY-MM-DD" for an instant rendered in `timeZone` (or the runtime's local
 * zone when omitted). Stable key for grouping/comparing by calendar day.
 */
export function dayKeyInTz(d: Date, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    ...(timeZone ? { timeZone } : {}),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

/** True when two instants fall on the same calendar day in `timeZone` (or local). */
export function sameCalendarDay(a: Date, b: Date, timeZone?: string): boolean {
  return dayKeyInTz(a, timeZone) === dayKeyInTz(b, timeZone);
}

/**
 * Offset of `timeZone` from UTC, in milliseconds, at a given absolute instant.
 * Positive for zones ahead of UTC (e.g. Africa/Lagos => +3_600_000).
 *
 * Works by formatting the instant in the target zone, reading the wall-clock
 * components back, and diffing against the same components interpreted as UTC.
 */
function tzOffsetMs(instantMs: number, timeZone: string): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const parts = dtf.formatToParts(new Date(instantMs));
  const get = (type: string): number => {
    const found = parts.find((p) => p.type === type);
    return found ? Number(found.value) : 0;
  };
  // Some engines emit hour "24" at midnight; normalise to 0.
  const hour = get('hour') === 24 ? 0 : get('hour');
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    hour,
    get('minute'),
    get('second'),
  );
  return asUtc - instantMs;
}

/**
 * Interpret a timezone-naive wall-clock string (what `<input type="datetime-local">`
 * produces, e.g. "2026-06-20T18:00") as a wall time IN `timeZone`, and return the
 * corresponding absolute instant as a UTC ISO string.
 *
 * `new Date(naive).toISOString()` interprets the string in the BROWSER's local
 * zone, which is wrong whenever the organizer is not physically in the event's
 * timezone. This resolves the zone's offset at that instant and corrects for it.
 */
// Total seats still available across tiers that cap their quantity. Returns
// null when no tier is capped (capacity effectively unlimited or unknown), so
// callers show nothing rather than a misleading number. Never negative.
export function remainingSeats(
  tiers: ReadonlyArray<{ quantityTotal: number | null; quantitySold: number }> | null | undefined,
): number | null {
  if (!tiers || tiers.length === 0) return null;
  const capped = tiers.filter((t) => t.quantityTotal !== null);
  if (capped.length === 0) return null;
  return capped.reduce((sum, t) => sum + Math.max(0, (t.quantityTotal ?? 0) - t.quantitySold), 0);
}

/**
 * Where an event's ticketing stands right now, from its tiers' sale windows:
 *   - 'open':     at least one tier is inside its sale window (onSale lists them);
 *   - 'upcoming': none on sale yet, but a tier opens later (opensAt is the first);
 *   - 'closed':   every tier's sale window has ended (organizer closed sales);
 *   - 'none':     the event has no tiers at all.
 * Sold-out tiers still count as 'open' here; pages show "Sold out" per tier.
 * Shared by the classic page, Story Mode and the registration page so they
 * always agree. Mirrors the API, which refuses registration once a tier's
 * saleEndsAt has passed.
 */
export type TicketingState = 'open' | 'upcoming' | 'closed' | 'none';

export function ticketingState<
  T extends { saleStartsAt?: string | null; saleEndsAt?: string | null },
>(
  tiers: ReadonlyArray<T> | null | undefined,
  nowMs: number = Date.now(),
): { state: TicketingState; onSale: T[]; opensAt: number | null } {
  const list = tiers ?? [];
  if (list.length === 0) return { state: 'none', onSale: [], opensAt: null };
  const at = (s?: string | null) => (s ? new Date(s).getTime() : null);
  const onSale = list.filter((t) => {
    const starts = at(t.saleStartsAt);
    const ends = at(t.saleEndsAt);
    return (starts === null || starts <= nowMs) && (ends === null || ends > nowMs);
  });
  if (onSale.length > 0) return { state: 'open', onSale, opensAt: null };
  const opensAt =
    list
      .filter((t) => {
        const ends = at(t.saleEndsAt);
        return ends === null || ends > nowMs;
      })
      .map((t) => at(t.saleStartsAt))
      .filter((v): v is number => v !== null && v > nowMs)
      .sort((a, b) => a - b)[0] ?? null;
  if (opensAt !== null) return { state: 'upcoming', onSale: [], opensAt };
  return { state: 'closed', onSale: [], opensAt: null };
}

export function wallTimeToUtcISO(naive: string, timeZone?: string): string {
  if (!naive) return '';
  const m = naive.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m || !timeZone) {
    // Unexpected shape or no zone: fall back to browser-local parsing.
    return new Date(naive).toISOString();
  }
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = Number(m[4]);
  const mi = Number(m[5]);
  const s = m[6] ? Number(m[6]) : 0;
  const asUtcGuess = Date.UTC(y, mo - 1, d, h, mi, s);
  const offset = tzOffsetMs(asUtcGuess, timeZone);
  return new Date(asUtcGuess - offset).toISOString();
}

/**
 * Inverse of `wallTimeToUtcISO`: render a UTC ISO instant as the timezone-naive
 * wall-clock string (`YYYY-MM-DDTHH:mm`) that `<input type="datetime-local">`
 * expects, expressed in `timeZone` (the event's own zone). Used to pre-fill the
 * session edit form's date/time inputs so an organiser abroad sees the local
 * event time, not their browser's. Returns '' for an empty/invalid input.
 */
export function utcISOToWallTime(iso: string, timeZone?: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  // Intl gives us the wall-clock parts in the target zone directly.
  const parts = new Intl.DateTimeFormat('en-CA', {
    ...(timeZone ? { timeZone } : {}),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  let hour = get('hour');
  // Intl can emit "24" for midnight in en-CA; normalise to "00".
  if (hour === '24') hour = '00';
  return `${get('year')}-${get('month')}-${get('day')}T${hour}:${get('minute')}`;
}

/**
 * "Mon, 12 Aug - 13 Aug 2026" or "Mon, 12 Aug 2026, 09:00 - 17:00" depending
 * on whether the event spans more than one day. When `timeZone` is supplied the
 * wall-clock times are rendered in that zone (the event's own timezone) rather
 * than the viewer's, so an organiser abroad still sees the local event time.
 */
export function formatEventDateRange(
  startISO: string,
  endISO: string,
  timeZone?: string,
): string {
  const start = new Date(startISO);
  const end = new Date(endISO);
  const sameDay = sameCalendarDay(start, end, timeZone);
  const dayFmt: Intl.DateTimeFormatOptions = {
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    ...(timeZone ? { timeZone } : {}),
  };
  const timeFmt: Intl.DateTimeFormatOptions = {
    hour: '2-digit',
    minute: '2-digit',
    ...(timeZone ? { timeZone } : {}),
  };
  if (sameDay) {
    return `${start.toLocaleDateString('en-GB', dayFmt)}, ${start.toLocaleTimeString('en-GB', timeFmt)} - ${end.toLocaleTimeString('en-GB', timeFmt)}`;
  }
  return `${start.toLocaleDateString('en-GB', dayFmt)} - ${end.toLocaleDateString('en-GB', dayFmt)}`;
}
