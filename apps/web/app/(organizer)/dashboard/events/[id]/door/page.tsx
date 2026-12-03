'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  CloudOff,
  Loader2,
  MapPin,
  Settings,
  Undo2,
  UserPlus,
  Users,
} from 'lucide-react';
import { apiFetch, ApiError, apiErrorMessage } from '@/lib/auth';
import { eventsApi, isFieldVisible, readActiveOrgId, type RegistrationField } from '@/lib/events';
import {
  enqueue,
  isRetryable,
  loadQueue,
  locationKey,
  markAttempt,
  markFailed,
  newRequestId,
  parseAlreadyRegistered,
  parseLocationLines,
  pendingEntries,
  queueKey,
  removeEntry,
  saveQueue,
  type DoorPayload,
  type ExistingGuest,
  type KeyValueStore,
  type QueuedEntry,
} from '@/lib/door-queue';
import { RegistrationQuestions } from '@/app/(public)/e/[code]/register/RegistrationQuestions';

interface DoorConfig {
  registrationMode: 'open' | 'door_only';
  locations: string[];
}

interface DoorSummary extends DoorConfig {
  total: number;
  door: number;
  online: number;
  capacity: { total: number | null; used: number };
  byLocation: { location: string; count: number }[];
}

interface DoorRow {
  id: string;
  fullName: string;
  phone: string | null;
  email: string;
  location: string | null;
  ticketCode: string | null;
  registeredAt: string;
}

interface DoorResult {
  registrationId: string;
  code: string;
  fullName: string;
  phone: string | null;
  hasEmail: boolean;
  location: string;
  replayed: boolean;
}

const inputClass =
  'w-full rounded-xl border border-surface-border bg-surface-deep/60 px-4 py-3 text-base text-ink-primary placeholder-ink-muted outline-none transition focus:border-brand-500 focus:ring-2 focus:ring-brand-500/30';
const labelClass = 'mb-2 block text-xs font-semibold uppercase tracking-wider text-ink-muted';

/** localStorage, or null when the browser refuses it (private mode, blocked). */
function getStore(): KeyValueStore | null {
  try {
    if (typeof window === 'undefined') return null;
    const s = window.localStorage;
    s.getItem('orkora.door.probe');
    return s;
  } catch {
    return null;
  }
}

function timeAgo(iso: string): string {
  const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs} h ago`;
  return new Date(iso).toLocaleDateString();
}

/** The status code of a failed call, with 0 meaning "never reached the server". */
function statusOf(err: unknown): number {
  return err instanceof ApiError ? err.status : 0;
}

function messageOf(err: unknown, fallback: string): string {
  return apiErrorMessage(err) ?? fallback;
}

export default function DoorRegistrationPage() {
  const params = useParams<{ id: string }>();
  const eventId = params?.id ?? '';
  const [orgId, setOrgId] = useState<string | null>(null);

  const [title, setTitle] = useState('');
  const [fields, setFields] = useState<RegistrationField[]>([]);
  const [config, setConfig] = useState<DoorConfig | null>(null);
  const [summary, setSummary] = useState<DoorSummary | null>(null);
  const [recent, setRecent] = useState<DoorRow[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  // The form.
  const [location, setLocation] = useState('');
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [answers, setAnswers] = useState<Record<string, unknown>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // One id per guest being typed. A retry of the same guest reuses it, so the
  // server can tell "same guest, sent twice" from "two guests".
  const requestIdRef = useRef<string>(newRequestId());

  const [duplicate, setDuplicate] = useState<ExistingGuest | null>(null);
  const [success, setSuccess] = useState<
    { result: DoorResult; kind: 'saved' | 'queued' } | null
  >(null);

  // The offline queue.
  const [queue, setQueue] = useState<QueuedEntry[]>([]);
  const [online, setOnline] = useState(true);
  const flushing = useRef(false);

  // Undo, as a two-tap action so it can never be one stray touch.
  const [confirmUndo, setConfirmUndo] = useState<string | null>(null);
  const [undoBusy, setUndoBusy] = useState<string | null>(null);

  // Organizer settings.
  const [showSettings, setShowSettings] = useState(false);
  const [settingsMode, setSettingsMode] = useState<'open' | 'door_only'>('open');
  const [settingsLocations, setSettingsLocations] = useState('');
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [settingsMsg, setSettingsMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const base = orgId ? `/v1/organizations/${orgId}/events/${eventId}/door` : null;

  useEffect(() => {
    setOrgId(readActiveOrgId());
  }, []);

  // Queue and remembered site come from this device.
  useEffect(() => {
    if (!eventId) return;
    const store = getStore();
    setQueue(loadQueue(store, queueKey(eventId)));
    try {
      const saved = store?.getItem(locationKey(eventId));
      if (saved) setLocation(saved);
    } catch {
      // Remembering the site is a convenience only.
    }
    setOnline(typeof navigator === 'undefined' ? true : navigator.onLine);
  }, [eventId]);

  const persistQueue = useCallback(
    (next: QueuedEntry[]) => {
      setQueue(next);
      saveQueue(getStore(), queueKey(eventId), next);
    },
    [eventId],
  );

  const refreshStats = useCallback(async () => {
    if (!base) return;
    try {
      const [s, r] = await Promise.all([
        apiFetch<DoorSummary>(`${base}/summary`),
        apiFetch<{ rows: DoorRow[] }>(`${base}/registrations?limit=25`),
      ]);
      setSummary(s);
      setRecent(r.rows);
      setOnline(true);
    } catch {
      // A failed refresh keeps the last numbers on screen. The queue banner
      // already tells staff when the connection is the problem.
    }
  }, [base]);

  // First load: settings, event questions, numbers.
  useEffect(() => {
    if (!orgId || !base) return;
    let cancelled = false;
    (async () => {
      try {
        const [cfg, detail] = await Promise.all([
          apiFetch<DoorConfig>(`${base}/config`),
          eventsApi(orgId).get(eventId),
        ]);
        if (cancelled) return;
        setConfig(cfg);
        setSettingsMode(cfg.registrationMode);
        setSettingsLocations(cfg.locations.join('\n'));
        setTitle(detail.title);
        setFields(detail.registrationFields ?? []);
        setLoadError(null);
        await refreshStats();
      } catch (err) {
        if (cancelled) return;
        setLoadError(
          statusOf(err) === 403
            ? 'You do not have access to door registration for this event. Ask an organizer to add you to the team as staff.'
            : messageOf(err, 'Could not load this screen. Check your connection and refresh.'),
        );
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [orgId, base, eventId, refreshStats]);

  // Numbers refresh every 15 seconds so the site count stays honest.
  useEffect(() => {
    if (!base) return;
    const t = setInterval(() => void refreshStats(), 15000);
    return () => clearInterval(t);
  }, [base, refreshStats]);

  /** Send queued entries one at a time, oldest first. Stops at the first network failure. */
  const flushQueue = useCallback(async () => {
    if (!base || flushing.current) return;
    flushing.current = true;
    try {
      let current = loadQueue(getStore(), queueKey(eventId));
      let sentAny = false;
      for (const entry of pendingEntries(current)) {
        try {
          await apiFetch<DoorResult>(`${base}/registrations`, { method: 'POST', json: entry.payload });
          current = removeEntry(current, entry.requestId);
          sentAny = true;
        } catch (err) {
          const status = statusOf(err);
          if (status === 409) {
            // Already on the list (this guest, or the same household). Nothing more to send.
            current = removeEntry(current, entry.requestId);
            sentAny = true;
          } else if (isRetryable(status)) {
            current = markAttempt(current, entry.requestId);
            persistQueue(current);
            setOnline(false);
            return;
          } else {
            current = markFailed(
              current,
              entry.requestId,
              messageOf(err, 'The server refused this entry.'),
            );
          }
        }
        persistQueue(current);
      }
      persistQueue(current);
      if (sentAny) await refreshStats();
    } finally {
      flushing.current = false;
    }
  }, [base, eventId, persistQueue, refreshStats]);

  // Retry the queue when the connection returns, and every 20 seconds as a backstop.
  useEffect(() => {
    const goOnline = () => {
      setOnline(true);
      void flushQueue();
    };
    const goOffline = () => setOnline(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    const t = setInterval(() => void flushQueue(), 20000);
    void flushQueue();
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
      clearInterval(t);
    };
  }, [flushQueue]);

  const locations = config?.locations ?? [];
  const hasList = locations.length > 0;

  const chooseLocation = (value: string) => {
    setLocation(value);
    try {
      getStore()?.setItem(locationKey(eventId), value);
    } catch {
      // Ignore: remembering the site is a convenience only.
    }
  };

  const visibleFields = useMemo(
    () => fields.filter((f) => f.type !== 'info' && isFieldVisible(f, answers)),
    [fields, answers],
  );

  function validate(): boolean {
    const errs: Record<string, string> = {};
    for (const f of visibleFields) {
      if (!f.required) continue;
      const v = answers[f.id];
      const empty =
        v === undefined ||
        v === null ||
        (typeof v === 'string' && v.trim() === '') ||
        (Array.isArray(v) && v.length === 0) ||
        (f.type === 'checkbox' && v !== true);
      if (empty) errs[f.id] = 'Please answer this.';
    }
    setFieldErrors(errs);
    if (!location.trim()) {
      setFormError('Choose the site you are registering at.');
      return false;
    }
    if (!fullName.trim()) {
      setFormError("Enter the guest's name.");
      return false;
    }
    if (!phone.trim() && !email.trim()) {
      setFormError('Enter a phone number or an email. We need one to follow up.');
      return false;
    }
    if (Object.keys(errs).length > 0) {
      setFormError('Some questions still need an answer.');
      return false;
    }
    setFormError(null);
    return true;
  }

  function resetForm() {
    setFullName('');
    setPhone('');
    setEmail('');
    setAnswers({});
    setFieldErrors({});
    setFormError(null);
    setDuplicate(null);
    requestIdRef.current = newRequestId();
  }

  function buildPayload(): DoorPayload {
    // Only answers to questions that are showing are sent, and blanks are dropped.
    const formResponses: Record<string, unknown> = {};
    for (const f of visibleFields) {
      const v = answers[f.id];
      if (v === undefined || v === null) continue;
      if (typeof v === 'string' && v.trim() === '') continue;
      if (Array.isArray(v) && v.length === 0) continue;
      formResponses[f.id] = v;
    }
    return {
      fullName: fullName.trim(),
      phone: phone.trim() || undefined,
      email: email.trim() || undefined,
      location: location.trim(),
      formResponses,
      requestId: requestIdRef.current,
    };
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting || !base) return;
    setSuccess(null);
    setDuplicate(null);
    if (!validate()) return;

    const payload = buildPayload();
    setSubmitting(true);
    try {
      const result = await apiFetch<DoorResult>(`${base}/registrations`, {
        method: 'POST',
        json: payload,
      });
      setSuccess({ result, kind: 'saved' });
      resetForm();
      void refreshStats();
    } catch (err) {
      const status = statusOf(err);
      if (status === 409) {
        const existing = err instanceof ApiError ? parseAlreadyRegistered(err.detail) : null;
        if (existing) {
          setDuplicate(existing);
        } else {
          setFormError(messageOf(err, 'This guest is already registered.'));
        }
      } else if (isRetryable(status)) {
        // No signal, or the server is struggling. Keep the guest safe on this
        // device and send it again automatically. Same requestId on every try,
        // so it can never be registered twice.
        const entry: QueuedEntry = {
          requestId: payload.requestId,
          payload,
          queuedAt: new Date().toISOString(),
          attempts: 1,
          failure: null,
        };
        const next = enqueue(loadQueue(getStore(), queueKey(eventId)), entry);
        persistQueue(next);
        setOnline(false);
        setSuccess({
          kind: 'queued',
          result: {
            registrationId: '',
            code: '',
            fullName: payload.fullName,
            phone: payload.phone ?? null,
            hasEmail: Boolean(payload.email),
            location: payload.location,
            replayed: false,
          },
        });
        resetForm();
      } else {
        setFormError(messageOf(err, 'Could not register this guest. Check the details and try again.'));
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function undo(row: DoorRow) {
    if (!base) return;
    if (confirmUndo !== row.id) {
      setConfirmUndo(row.id);
      return;
    }
    setUndoBusy(row.id);
    try {
      await apiFetch(`${base}/registrations/${row.id}/cancel`, { method: 'POST' });
      setConfirmUndo(null);
      await refreshStats();
    } catch (err) {
      setFormError(messageOf(err, 'Could not undo that entry. Try again.'));
    } finally {
      setUndoBusy(null);
    }
  }

  async function saveSettings() {
    if (!base) return;
    setSettingsBusy(true);
    setSettingsMsg(null);
    try {
      const saved = await apiFetch<DoorConfig>(`${base}/config`, {
        method: 'PUT',
        json: {
          registrationMode: settingsMode,
          locations: parseLocationLines(settingsLocations),
        },
      });
      setConfig(saved);
      setSettingsMode(saved.registrationMode);
      setSettingsLocations(saved.locations.join('\n'));
      setSettingsMsg({ ok: true, text: 'Saved.' });
      // A site that no longer exists cannot stay selected.
      if (saved.locations.length > 0 && !saved.locations.includes(location)) chooseLocation('');
      await refreshStats();
    } catch (err) {
      setSettingsMsg({
        ok: false,
        text:
          statusOf(err) === 403
            ? 'Only an organizer can change these settings.'
            : messageOf(err, 'Could not save. Try again.'),
      });
    } finally {
      setSettingsBusy(false);
    }
  }

  const pending = pendingEntries(queue);
  const stuck = queue.filter((q) => q.failure !== null);
  const siteCount = summary?.byLocation.find((b) => b.location === location)?.count ?? null;

  if (!orgId) {
    return (
      <div className="mx-auto max-w-xl p-6 text-sm text-ink-secondary">
        Choose an organization first, then open this page again.
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-xl px-4 pb-24 pt-6">
      <Link
        href={`/dashboard/events/${eventId}`}
        className="mb-5 inline-flex items-center gap-2 text-sm text-ink-secondary transition hover:text-ink-primary"
      >
        <ArrowLeft className="h-4 w-4" /> Back to event
      </Link>

      <h1 className="text-2xl font-semibold tracking-tight text-ink-primary">Door registration</h1>
      {title ? <p className="mt-1 text-sm text-ink-secondary">{title}</p> : null}

      {loadError ? (
        <div
          role="alert"
          className="mt-6 rounded-2xl border border-[#FF9090]/40 bg-[#FF9090]/10 p-4 text-sm text-[#FF9090]"
        >
          {loadError}
        </div>
      ) : null}

      {config && config.registrationMode !== 'door_only' ? (
        <div className="mt-4 flex items-start gap-2 rounded-2xl border border-amber-400/40 bg-amber-400/10 p-3 text-xs text-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            Online registration is still switched on for this event. Organizers can turn it off
            under Settings below.
          </span>
        </div>
      ) : null}

      {/* Connection and queue */}
      {(!online || pending.length > 0 || stuck.length > 0) && (
        <div className="mt-4 space-y-2">
          {(!online || pending.length > 0) && (
            <div
              role="status"
              className="flex items-start gap-2 rounded-2xl border border-amber-400/40 bg-amber-400/10 p-3 text-sm text-amber-200"
            >
              <CloudOff className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="flex-1">
                {pending.length > 0
                  ? `${pending.length} ${pending.length === 1 ? 'guest is' : 'guests are'} saved on this phone and will be sent when there is signal.`
                  : 'No connection. You can keep registering, guests are saved on this phone.'}
                {pending.length > 0 && (
                  <button
                    type="button"
                    onClick={() => void flushQueue()}
                    className="ml-2 font-semibold underline underline-offset-2"
                  >
                    Send now
                  </button>
                )}
              </div>
            </div>
          )}
          {stuck.map((q) => (
            <div
              key={q.requestId}
              role="alert"
              className="rounded-2xl border border-[#FF9090]/40 bg-[#FF9090]/10 p-3 text-sm text-[#FF9090]"
            >
              <p className="font-semibold">{q.payload.fullName} was not registered.</p>
              <p className="mt-1">{q.failure}</p>
              <button
                type="button"
                onClick={() => persistQueue(removeEntry(queue, q.requestId))}
                className="mt-2 font-semibold underline underline-offset-2"
              >
                Remove this entry and register again
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Counts */}
      <div className="mt-5 grid grid-cols-3 gap-3">
        <Stat label={location ? 'This site' : 'Pick a site'} value={siteCount ?? '-'} />
        <Stat label="All sites" value={summary?.door ?? '-'} />
        <Stat
          label={summary?.capacity.total != null ? `of ${summary.capacity.total}` : 'Registered'}
          value={summary?.capacity.used ?? '-'}
        />
      </div>

      {/* Success */}
      {success && (
        <div
          role="status"
          className={`mt-5 rounded-2xl border p-4 ${
            success.kind === 'saved'
              ? 'border-emerald-400/40 bg-emerald-400/10'
              : 'border-amber-400/40 bg-amber-400/10'
          }`}
        >
          <div className="flex items-center gap-2 text-base font-semibold text-ink-primary">
            {success.kind === 'saved' ? (
              <CheckCircle2 className="h-5 w-5 text-emerald-300" />
            ) : (
              <CloudOff className="h-5 w-5 text-amber-300" />
            )}
            {success.kind === 'saved'
              ? `${success.result.fullName} is registered.`
              : `${success.result.fullName} is saved on this phone.`}
          </div>
          <p className="mt-1 text-sm text-ink-secondary">
            {success.kind === 'saved'
              ? success.result.replayed
                ? 'This guest had already been sent. Nothing was added twice.'
                : 'Hand them over to the next step. You can register the next guest now.'
              : 'It will be sent as soon as there is signal. You can register the next guest now.'}
          </p>
          {success.result.code ? (
            <p className="mt-2 text-xs text-ink-muted">
              Reference <span className="font-mono text-ink-secondary">{success.result.code}</span>
            </p>
          ) : null}
        </div>
      )}

      {/* Duplicate */}
      {duplicate && (
        <div
          role="alert"
          className="mt-5 rounded-2xl border border-amber-400/50 bg-amber-400/10 p-4 text-sm text-amber-100"
        >
          <p className="flex items-center gap-2 text-base font-semibold">
            <AlertTriangle className="h-5 w-5" /> Already registered
          </p>
          <p className="mt-1">
            This phone number is already on the list
            {duplicate.fullName ? ` as ${duplicate.fullName}` : ''}
            {duplicate.location ? ` at ${duplicate.location}` : ''}
            {duplicate.registeredAt ? ` (${timeAgo(duplicate.registeredAt)})` : ''}.
          </p>
          <p className="mt-1 text-xs text-amber-200">
            If this is a different household, use a different phone number. If the first entry was a
            mistake, undo it from the list below, then register again.
          </p>
        </div>
      )}

      {/* The form */}
      <form onSubmit={submit} className="mt-5 space-y-5 rounded-2xl border border-surface-border bg-surface/40 p-4" noValidate>
        <div>
          <label htmlFor="door-site" className={labelClass}>
            <MapPin className="mr-1 inline h-3.5 w-3.5" /> Site
          </label>
          {hasList ? (
            <select
              id="door-site"
              value={location}
              onChange={(e) => chooseLocation(e.target.value)}
              className={inputClass}
            >
              <option value="">Choose your site</option>
              {locations.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </select>
          ) : (
            <input
              id="door-site"
              value={location}
              onChange={(e) => chooseLocation(e.target.value)}
              placeholder="Type the name of your site"
              maxLength={80}
              className={inputClass}
            />
          )}
        </div>

        <div>
          <label htmlFor="door-name" className={labelClass}>
            Full name <span className="text-[#FF9090]">*</span>
          </label>
          <input
            id="door-name"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            autoComplete="off"
            maxLength={120}
            className={inputClass}
          />
        </div>

        <div>
          <label htmlFor="door-phone" className={labelClass}>
            Phone number <span className="text-[#FF9090]">*</span>
          </label>
          <input
            id="door-phone"
            type="tel"
            inputMode="tel"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            autoComplete="off"
            maxLength={40}
            placeholder="0803 123 4567"
            className={inputClass}
          />
          <p className="mt-1 text-xs text-ink-muted">
            This is how we spot the same household twice, so please check the digits.
          </p>
        </div>

        <div>
          <label htmlFor="door-email" className={labelClass}>
            Email (if they have one)
          </label>
          <input
            id="door-email"
            type="email"
            inputMode="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="off"
            autoCapitalize="none"
            maxLength={180}
            className={inputClass}
          />
          <p className="mt-1 text-xs text-ink-muted">
            Optional. Leave it empty if they do not have one. A phone number is enough.
          </p>
        </div>

        <RegistrationQuestions
          fields={fields}
          answers={answers}
          errors={fieldErrors}
          onChange={(id, value) => {
            setAnswers((a) => ({ ...a, [id]: value }));
            setFieldErrors((errs) => {
              if (!errs[id]) return errs;
              const rest = { ...errs };
              delete rest[id];
              return rest;
            });
          }}
          disabled={submitting}
        />

        {formError ? (
          <p role="alert" className="text-sm font-medium text-[#FF9090]">
            {formError}
          </p>
        ) : null}

        <button
          type="submit"
          disabled={submitting || !config}
          className="flex w-full items-center justify-center gap-2 rounded-full bg-brand-gradient px-6 py-4 text-base font-bold text-white shadow-lg transition disabled:opacity-60"
        >
          {submitting ? (
            <>
              <Loader2 className="h-5 w-5 animate-spin" /> Registering...
            </>
          ) : (
            <>
              <UserPlus className="h-5 w-5" /> Register guest
            </>
          )}
        </button>
      </form>

      {/* Recent */}
      <section className="mt-8">
        <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wider text-ink-muted">
          <Users className="h-4 w-4" /> Latest registrations
        </h2>
        {recent.length === 0 ? (
          <p className="rounded-2xl border border-surface-border bg-surface/40 p-4 text-sm text-ink-secondary">
            No one has been registered yet.
          </p>
        ) : (
          <ul className="space-y-2">
            {recent.map((r) => (
              <li
                key={r.id}
                className="flex items-center justify-between gap-3 rounded-2xl border border-surface-border bg-surface/40 p-3"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-ink-primary">{r.fullName}</p>
                  <p className="truncate text-xs text-ink-muted">
                    {[r.phone, r.location, timeAgo(r.registeredAt)].filter(Boolean).join(' · ')}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void undo(r)}
                  disabled={undoBusy === r.id}
                  className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-3 py-1.5 text-xs font-semibold transition ${
                    confirmUndo === r.id
                      ? 'border-[#FF9090] bg-[#FF9090]/15 text-[#FF9090]'
                      : 'border-surface-border text-ink-secondary hover:text-ink-primary'
                  }`}
                >
                  {undoBusy === r.id ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Undo2 className="h-3.5 w-3.5" />
                  )}
                  {confirmUndo === r.id ? 'Tap again to undo' : 'Undo'}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Per-site totals */}
      {summary && summary.byLocation.length > 0 && (
        <section className="mt-8">
          <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-ink-muted">By site</h2>
          <ul className="divide-y divide-surface-border rounded-2xl border border-surface-border bg-surface/40">
            {summary.byLocation.map((b) => (
              <li key={b.location} className="flex items-center justify-between px-4 py-2.5 text-sm">
                <span className="text-ink-primary">{b.location}</span>
                <span className="font-semibold tabular-nums text-ink-primary">{b.count}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Organizer settings */}
      <section className="mt-8">
        <button
          type="button"
          onClick={() => setShowSettings((v) => !v)}
          className="inline-flex items-center gap-2 text-sm font-semibold text-ink-secondary hover:text-ink-primary"
          aria-expanded={showSettings}
        >
          <Settings className="h-4 w-4" /> Settings (organizers)
        </button>
        {showSettings && (
          <div className="mt-3 space-y-4 rounded-2xl border border-surface-border bg-surface/40 p-4">
            <fieldset>
              <legend className={labelClass}>How do guests register?</legend>
              <label className="mb-2 flex items-start gap-3 text-sm text-ink-primary">
                <input
                  type="radio"
                  name="mode"
                  checked={settingsMode === 'door_only'}
                  onChange={() => setSettingsMode('door_only')}
                  className="mt-1"
                />
                <span>
                  <strong>In person only.</strong> Staff register guests at the door. The public page
                  shows no sign-up and online registration is refused.
                </span>
              </label>
              <label className="flex items-start gap-3 text-sm text-ink-primary">
                <input
                  type="radio"
                  name="mode"
                  checked={settingsMode === 'open'}
                  onChange={() => setSettingsMode('open')}
                  className="mt-1"
                />
                <span>
                  <strong>Online and in person.</strong> The normal public sign-up stays on.
                </span>
              </label>
            </fieldset>

            <div>
              <label htmlFor="door-locations" className={labelClass}>
                Sites (one per line)
              </label>
              <textarea
                id="door-locations"
                rows={6}
                value={settingsLocations}
                onChange={(e) => setSettingsLocations(e.target.value)}
                placeholder={'Ikeja Centre\nYaba\nLekki'}
                className={inputClass}
              />
              <p className="mt-1 text-xs text-ink-muted">
                Staff pick their site from this list, so every site is spelled the same in the
                reports. Leave it empty to let staff type any site name.
              </p>
            </div>

            <button
              type="button"
              onClick={() => void saveSettings()}
              disabled={settingsBusy}
              className="inline-flex items-center gap-2 rounded-full bg-brand-gradient px-5 py-2.5 text-sm font-bold text-white disabled:opacity-60"
            >
              {settingsBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : null} Save settings
            </button>
            {settingsMsg ? (
              <p className={`text-sm ${settingsMsg.ok ? 'text-emerald-300' : 'text-[#FF9090]'}`} role="status">
                {settingsMsg.text}
              </p>
            ) : null}
          </div>
        )}
      </section>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="rounded-2xl border border-surface-border bg-surface/40 p-3 text-center">
      <div className="text-2xl font-bold tabular-nums text-ink-primary">{value}</div>
      <div className="mt-0.5 text-[11px] uppercase tracking-wider text-ink-muted">{label}</div>
    </div>
  );
}
