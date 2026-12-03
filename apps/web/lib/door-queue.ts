/**
 * Pure helpers for the door registration screen. No React, no DOM, so they can
 * be tested under plain Node (scripts/test-door-queue.mjs).
 *
 * The door screen is used on phones, in car parks and halls, on patchy
 * networks. A submission that cannot reach the server is parked in a small
 * queue on the device and retried. Every entry carries the same `requestId` on
 * every retry, and the API treats a repeated requestId as "already done", so a
 * retry can never create a second registration.
 */

export interface DoorPayload {
  fullName: string;
  phone?: string;
  email?: string;
  location: string;
  formResponses: Record<string, unknown>;
  requestId: string;
}

export interface QueuedEntry {
  requestId: string;
  payload: DoorPayload;
  queuedAt: string;
  attempts: number;
  /** Set when the server refused the entry for good (e.g. a bad phone number). */
  failure: string | null;
}

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const queueKey = (eventId: string) => `orkora.door.queue.${eventId}`;
export const locationKey = (eventId: string) => `orkora.door.location.${eventId}`;

/** A v4 UUID. Uses the platform generator when present. */
export function newRequestId(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') {
    c.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Read the queue defensively: anything malformed is dropped, never thrown. */
export function loadQueue(store: KeyValueStore | null, key: string): QueuedEntry[] {
  if (!store) return [];
  try {
    const raw = store.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: QueuedEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const e = item as Partial<QueuedEntry>;
      const p = e.payload as Partial<DoorPayload> | undefined;
      if (
        typeof e.requestId !== 'string' ||
        !p ||
        typeof p.fullName !== 'string' ||
        typeof p.location !== 'string' ||
        typeof p.requestId !== 'string'
      ) {
        continue;
      }
      out.push({
        requestId: e.requestId,
        payload: {
          fullName: p.fullName,
          phone: typeof p.phone === 'string' ? p.phone : undefined,
          email: typeof p.email === 'string' ? p.email : undefined,
          location: p.location,
          formResponses:
            p.formResponses && typeof p.formResponses === 'object' && !Array.isArray(p.formResponses)
              ? (p.formResponses as Record<string, unknown>)
              : {},
          requestId: p.requestId,
        },
        queuedAt: typeof e.queuedAt === 'string' ? e.queuedAt : new Date(0).toISOString(),
        attempts: typeof e.attempts === 'number' ? e.attempts : 0,
        failure: typeof e.failure === 'string' ? e.failure : null,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Write the queue. Returns false when the browser refused (private mode, full). */
export function saveQueue(store: KeyValueStore | null, key: string, entries: QueuedEntry[]): boolean {
  if (!store) return false;
  try {
    store.setItem(key, JSON.stringify(entries));
    return true;
  } catch {
    return false;
  }
}

/** Add an entry, or replace the one with the same requestId. */
export function enqueue(entries: QueuedEntry[], entry: QueuedEntry): QueuedEntry[] {
  const without = entries.filter((e) => e.requestId !== entry.requestId);
  return [...without, entry];
}

export function removeEntry(entries: QueuedEntry[], requestId: string): QueuedEntry[] {
  return entries.filter((e) => e.requestId !== requestId);
}

export function markFailed(entries: QueuedEntry[], requestId: string, reason: string): QueuedEntry[] {
  return entries.map((e) =>
    e.requestId === requestId ? { ...e, attempts: e.attempts + 1, failure: reason } : e,
  );
}

export function markAttempt(entries: QueuedEntry[], requestId: string): QueuedEntry[] {
  return entries.map((e) => (e.requestId === requestId ? { ...e, attempts: e.attempts + 1 } : e));
}

/**
 * Whether a failed send is worth retrying. Status 0 is "never reached the
 * server" (offline, DNS, timeout). 408 and 429 are asks to try again, and 5xx
 * is the server having a bad moment. Everything else (400, 403, 404, 409...)
 * will fail the same way next time, so retrying would loop forever.
 */
export function isRetryable(status: number): boolean {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

/** Entries still waiting to be sent (not permanently refused). */
export function pendingEntries(entries: QueuedEntry[]): QueuedEntry[] {
  return entries.filter((e) => e.failure === null);
}

export interface ExistingGuest {
  fullName: string | null;
  location: string | null;
  registeredAt: string | null;
  ticketCode: string | null;
}

/**
 * Pull the "who is already registered" details out of a 409 body from the API.
 * Returns null when the body is not an ALREADY_REGISTERED conflict.
 */
export function parseAlreadyRegistered(detail: Record<string, unknown> | null): ExistingGuest | null {
  if (!detail || detail.code !== 'ALREADY_REGISTERED') return null;
  const ex = (detail.existing ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : null);
  return {
    fullName: str(ex.fullName),
    location: str(ex.location),
    registeredAt: str(ex.registeredAt),
    ticketCode: str(ex.ticketCode),
  };
}

/** Split a textarea (one site per line) into trimmed, non-empty lines. */
export function parseLocationLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}
