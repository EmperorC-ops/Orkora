'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ArrowLeft, Check, Download, Loader2, Search, TicketCheck, UserCheck, Users } from 'lucide-react';
import { apiFetch } from '@/lib/auth';
import { readActiveOrgId, type RegistrationField } from '@/lib/events';

interface RegistrationRow {
  id: string;
  status: string;
  isVip?: boolean;
  createdAt: string;
  // 'door' for guests registered in person by staff, 'online' otherwise.
  source?: 'online' | 'door';
  doorLocation?: string | null;
  user: {
    id: string;
    fullName: string;
    email: string;
    phone?: string | null;
    avatarUrl?: string | null;
  };
  tickets: Array<{
    id: string;
    code: string;
    holderName: string;
    holderEmail: string;
    status: string;
    tier: { id: string; name: string };
  }>;
  responses?: Record<string, unknown>;
}

interface EventRegistrations {
  registrationFields: RegistrationField[];
  rows: RegistrationRow[];
}

interface CheckInResult {
  id: string;
  status: string;
  checkedInAt: string | null;
  alreadyCheckedIn: boolean;
}

// A ticket counts as "at the door and admissible" when it is issued or already
// checked in. Pending (unpaid), cancelled, and void tickets are not checkable.
function isLive(status: string): boolean {
  return status === 'issued' || status === 'checked_in';
}

// Tickets on a registration that admit someone; cancelled or void ones are
// history, not seats.
function liveCount(r: RegistrationRow): number {
  return r.tickets.filter((t) => isLive(t.status)).length;
}

// One tab strip, two dimensions: the first four filter on registration status;
// 'vip' filters on the isVip flag (any status) via the API's `vip=true` param.
const STATUS_FILTERS = [
  { value: '', label: 'All' },
  { value: 'confirmed', label: 'Confirmed' },
  { value: 'pending', label: 'Pending' },
  { value: 'cancelled', label: 'Cancelled' },
  { value: 'vip', label: 'VIP' },
];

export default function OrganizerRegistrationsPage() {
  const params = useParams<{ id: string }>();
  const eventId = params?.id ?? '';
  const [orgId, setOrgId] = useState<string | null>(null);
  const [rows, setRows] = useState<RegistrationRow[] | null>(null);
  const [fields, setFields] = useState<RegistrationField[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string>('');
  const [q, setQ] = useState<string>('');
  const [busyRow, setBusyRow] = useState<string | null>(null);
  const [rowMsg, setRowMsg] = useState<Record<string, string>>({});
  const [checkin, setCheckin] = useState<{ issued: number; checkedIn: number } | null>(null);

  useEffect(() => {
    setOrgId(readActiveOrgId());
  }, []);

  // Event-wide check-in tally (issued = expected at the door, checkedIn = done).
  // Pulled from the stats endpoint, not the roster, so filtering/search on the
  // list does not distort the count. Refreshed after each check-in.
  const refreshCheckinStats = useCallback(() => {
    if (!orgId || !eventId) return;
    apiFetch<{ issued: number; checkedIn: number }>(
      `/v1/organizations/${orgId}/events/${eventId}/checkin/stats`,
    )
      .then((s) => setCheckin({ issued: s.issued, checkedIn: s.checkedIn }))
      .catch(() => {
        /* non-fatal: the header counter just stays as-is */
      });
  }, [orgId, eventId]);

  useEffect(() => {
    refreshCheckinStats();
  }, [refreshCheckinStats]);

  // Manual check-in from the roster: check in every live ticket on the row by
  // its id, with no QR or code. Updates each ticket's status in place so the
  // button flips to "Checked in" without a refetch. Used on the event day,
  // including for attendees who never received their ticket email.
  async function handleCheckIn(row: RegistrationRow) {
    if (!orgId) return;
    const toCheck = row.tickets.filter((t) => t.status === 'issued');
    if (toCheck.length === 0) return;
    setBusyRow(row.id);
    setRowMsg((m) => {
      const next = { ...m };
      delete next[row.id];
      return next;
    });
    try {
      for (const ticket of toCheck) {
        const res = await apiFetch<CheckInResult>(
          `/v1/organizations/${orgId}/events/${eventId}/checkin/by-ticket`,
          { method: 'POST', json: { ticketId: ticket.id } },
        );
        setRows((prev) =>
          prev
            ? prev.map((r) =>
                r.id === row.id
                  ? {
                      ...r,
                      tickets: r.tickets.map((t) =>
                        t.id === res.id ? { ...t, status: res.status } : t,
                      ),
                    }
                  : r,
              )
            : prev,
        );
      }
    } catch (err) {
      setRowMsg((m) => ({ ...m, [row.id]: (err as Error).message }));
    } finally {
      setBusyRow(null);
      refreshCheckinStats();
    }
  }

  useEffect(() => {
    if (!orgId || !eventId) return;
    let cancelled = false;
    const params = new URLSearchParams();
    if (status === 'vip') params.set('vip', 'true');
    else if (status) params.set('status', status);
    if (q) params.set('q', q);
    const suffix = params.toString() ? `?${params.toString()}` : '';
    apiFetch<EventRegistrations>(
      `/v1/organizations/${orgId}/events/${eventId}/registrations${suffix}`,
    )
      .then((data) => {
        if (cancelled) return;
        setRows(data.rows);
        setFields(data.registrationFields ?? []);
      })
      .catch((err: Error) => {
        if (!cancelled) setError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, [orgId, eventId, status, q]);

  const totals = useMemo(() => {
    if (!rows) return null;
    const confirmed = rows.filter((r) => r.status === 'confirmed').length;
    const pending = rows.filter((r) => r.status === 'pending').length;
    // Count only tickets that admit (issued or checked in). Cancelled, refunded
    // (void) and unpaid tickets are not seats, so they must not inflate this.
    const ticketCount = rows.reduce(
      (sum, r) => sum + r.tickets.filter((t) => isLive(t.status)).length,
      0,
    );
    return { total: rows.length, confirmed, pending, ticketCount };
  }, [rows]);

  return (
    <div className="space-y-8">
      <Link
        href={`/dashboard/events/${eventId}`}
        className="inline-flex items-center gap-2 text-sm text-ink-secondary transition hover:text-ink-primary"
      >
        <ArrowLeft className="h-4 w-4" /> Back to event
      </Link>

      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-sm uppercase tracking-[0.2em] text-brand-300">Registrations</p>
          <h1 className="mt-2 text-3xl font-semibold tracking-tight">Who Is Coming</h1>
        </div>
        {totals && (
          <div className="flex flex-wrap items-center gap-2">
            <Stat label="Registrations" value={String(totals.total)} icon={<Users className="h-4 w-4" />} />
            <Stat label="Tickets issued" value={String(totals.ticketCount)} icon={<TicketCheck className="h-4 w-4" />} />
            {checkin && (
              <Stat
                label="Checked in"
                value={`${checkin.checkedIn} / ${checkin.issued}`}
                icon={<UserCheck className="h-4 w-4" />}
              />
            )}
            {rows && rows.length > 0 && (
              <button
                type="button"
                onClick={() => exportRegistrationsCsv(rows, fields, eventId)}
                className="inline-flex items-center gap-2 rounded-xl border border-surface-border bg-surface/40 px-4 py-2 text-xs font-semibold text-ink-secondary transition hover:text-ink-primary"
              >
                <Download className="h-4 w-4" /> Export CSV
              </button>
            )}
          </div>
        )}
      </header>

      <div className="flex flex-wrap items-center gap-3">
        <div className="flex flex-wrap gap-1 rounded-full border border-surface-border bg-surface/40 p-1">
          {STATUS_FILTERS.map((f) => (
            <button
              key={f.value || 'all'}
              type="button"
              onClick={() => setStatus(f.value)}
              className={`rounded-full px-4 py-1.5 text-xs font-semibold transition ${
                status === f.value
                  ? 'bg-brand-500 text-white shadow'
                  : 'text-ink-secondary hover:text-ink-primary'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
        <label className="flex flex-1 items-center gap-2 rounded-full border border-surface-border bg-surface/40 px-4 py-1.5">
          <Search className="h-4 w-4 text-ink-muted" />
          <input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search by name or email"
            className="w-full bg-transparent text-sm text-ink-primary placeholder-ink-muted outline-none"
          />
        </label>
      </div>

      {error ? (
        <div className="rounded-2xl border border-[#FF7675]/30 bg-[#FF7675]/5 p-6 text-sm text-[#FF9090]">
          {error}
        </div>
      ) : !rows ? (
        <div className="overflow-x-auto rounded-2xl border border-surface-border">
          <table className="w-full text-left text-sm">
            <thead className="bg-surface/60 text-xs uppercase tracking-wider text-ink-muted">
              <tr>
                <th className="px-5 py-3 font-semibold">Attendee</th>
                <th className="px-5 py-3 font-semibold">Tier</th>
                <th className="px-5 py-3 font-semibold">Tickets</th>
                <th className="px-5 py-3 font-semibold">Status</th>
                <th className="px-5 py-3 font-semibold">Check-in</th>
                <th className="px-5 py-3 font-semibold">Registered</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-surface-border bg-surface/40">
              {Array.from({ length: 6 }).map((_, i) => (
                <tr key={i}>
                  <td className="px-5 py-4">
                    <div className="flex items-center gap-3">
                      <div className="h-9 w-9 flex-none animate-pulse rounded-full bg-surface-border" />
                      <div className="space-y-2">
                        <div className="h-3 w-32 animate-pulse rounded bg-surface-border" />
                        <div className="h-2.5 w-40 animate-pulse rounded bg-surface-border/70" />
                      </div>
                    </div>
                  </td>
                  <td className="px-5 py-4">
                    <div className="h-3 w-20 animate-pulse rounded bg-surface-border" />
                  </td>
                  <td className="px-5 py-4">
                    <div className="h-5 w-16 animate-pulse rounded-full bg-surface-border" />
                  </td>
                  <td className="px-5 py-4">
                    <div className="h-5 w-20 animate-pulse rounded-full bg-surface-border" />
                  </td>
                  <td className="px-5 py-4">
                    <div className="h-7 w-24 animate-pulse rounded-lg bg-surface-border" />
                  </td>
                  <td className="px-5 py-4">
                    <div className="h-3 w-16 animate-pulse rounded bg-surface-border" />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : rows.length === 0 ? (
        <div className="rounded-2xl border border-surface-border bg-surface/40 p-12 text-center">
          <p className="text-base font-semibold text-ink-primary">No registrations yet.</p>
          <p className="mt-2 text-sm text-ink-secondary">
            When attendees register, they will appear here in real time.
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-surface-border">
          <table className="w-full text-left text-sm">
            <thead className="bg-surface/60 text-xs uppercase tracking-wider text-ink-muted">
              <tr>
                <th className="px-5 py-3 font-semibold">Attendee</th>
                <th className="px-5 py-3 font-semibold">Tier</th>
                <th className="px-5 py-3 font-semibold">Tickets</th>
                <th className="px-5 py-3 font-semibold">Status</th>
                <th className="px-5 py-3 font-semibold">Check-in</th>
                <th className="px-5 py-3 font-semibold">Registered</th>
                {fields.length > 0 && (
                  <th className="px-5 py-3 font-semibold">Responses</th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-surface-border bg-surface/40">
              {rows.map((r) => (
                <tr key={r.id} className="transition hover:bg-surface/60">
                  <td className="px-5 py-4">
                    <div className="flex items-center gap-3">
                      <Avatar name={r.user.fullName} url={r.user.avatarUrl ?? null} />
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="font-semibold text-ink-primary">{r.user.fullName}</span>
                          {r.isVip && (
                            <span className="rounded-full bg-amber-400/15 px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider text-amber-300">
                              VIP
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-ink-muted">
                          {[r.user.email, r.user.phone, r.doorLocation].filter(Boolean).join(' · ')}
                        </div>
                      </div>
                    </div>
                  </td>
                  <td className="px-5 py-4 text-ink-secondary">
                    {r.tickets.map((t) => t.tier.name).join(', ') || '-'}
                  </td>
                  <td className="px-5 py-4">
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-brand-500/15 px-2.5 py-0.5 text-[10px] font-semibold text-brand-300">
                      {liveCount(r)} ticket{liveCount(r) === 1 ? '' : 's'}
                    </span>
                  </td>
                  <td className="px-5 py-4">
                    <StatusPill status={r.status} />
                  </td>
                  <td className="px-5 py-4">
                    <CheckInCell
                      row={r}
                      busy={busyRow === r.id}
                      error={rowMsg[r.id]}
                      onCheckIn={() => handleCheckIn(r)}
                    />
                  </td>
                  <td className="px-5 py-4 text-[11px] text-ink-muted">
                    {new Date(r.createdAt).toLocaleString('en-GB', {
                      day: '2-digit',
                      month: 'short',
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </td>
                  {fields.length > 0 && (
                    <td className="px-5 py-4 text-[11px] text-ink-secondary">
                      {fields.map((f) => {
                        const val = formatAnswer(r.responses?.[f.id]);
                        return val ? (
                          <div key={f.id} className="whitespace-nowrap">
                            <span className="text-ink-muted">{f.label}: </span>
                            {val}
                          </div>
                        ) : null;
                      })}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function formatAnswer(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (Array.isArray(value)) return value.join(', ');
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return String(value);
}

// Quote a CSV cell when it contains a comma, quote, or newline; double internal
// quotes. A leading = + - @ is prefixed with a quote to defuse spreadsheet
// formula injection.
function csvCell(value: string): string {
  const safe = /^[=+\-@]/.test(value) ? `'${value}` : value;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function exportRegistrationsCsv(
  rows: RegistrationRow[],
  fields: RegistrationField[],
  eventId: string,
) {
  const header = [
    'Name',
    'Email',
    'Phone',
    'Source',
    'Site',
    'Status',
    'VIP',
    'Tier',
    'Registered',
    ...fields.map((f) => f.label),
  ];
  const lines = [header.map(csvCell).join(',')];
  for (const r of rows) {
    const tier = r.tickets.map((t) => t.tier.name).join(' / ');
    const answers = fields.map((f) => formatAnswer(r.responses?.[f.id]));
    const cells = [
      r.user.fullName,
      r.user.email,
      r.user.phone ?? '',
      r.source === 'door' ? 'Door' : 'Online',
      r.doorLocation ?? '',
      r.status,
      r.isVip ? 'Yes' : 'No',
      tier,
      new Date(r.createdAt).toISOString(),
      ...answers,
    ];
    lines.push(cells.map((c) => csvCell(String(c))).join(','));
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `registrations-${eventId}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function Stat({ label, value, icon }: { label: string; value: string; icon: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3 rounded-xl border border-surface-border bg-surface/40 px-4 py-2">
      <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-500/15 text-brand-300">
        {icon}
      </span>
      <div>
        <div className="text-[10px] uppercase tracking-wider text-ink-muted">{label}</div>
        <div className="text-sm font-semibold text-ink-primary">{value}</div>
      </div>
    </div>
  );
}

function CheckInCell({
  row,
  busy,
  error,
  onCheckIn,
}: {
  row: RegistrationRow;
  busy: boolean;
  error?: string;
  onCheckIn: () => void;
}) {
  const live = row.tickets.filter((t) => isLive(t.status));
  const checkable = row.tickets.filter((t) => t.status === 'issued');
  const allIn = live.length > 0 && checkable.length === 0;

  if (allIn) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-lg bg-[#00C896]/15 px-3 py-1.5 text-[11px] font-semibold text-[#00C896]">
        <Check className="h-3.5 w-3.5" /> Checked in
      </span>
    );
  }

  if (checkable.length === 0) {
    // No admissible ticket: unpaid, cancelled, or refunded. Nothing to check in.
    return <span className="text-[11px] text-ink-muted">-</span>;
  }

  return (
    <div className="space-y-1">
      <button
        type="button"
        onClick={onCheckIn}
        disabled={busy}
        className="inline-flex items-center gap-1.5 rounded-lg border border-brand-500/40 bg-brand-500/10 px-3 py-1.5 text-[11px] font-semibold text-brand-200 transition hover:bg-brand-500/20 disabled:cursor-not-allowed disabled:opacity-60"
      >
        {busy ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <UserCheck className="h-3.5 w-3.5" />
        )}
        {busy ? 'Checking in' : 'Check in'}
      </button>
      {error && <div className="text-[10px] text-[#FF9090]">{error}</div>}
    </div>
  );
}

function StatusPill({ status }: { status: string }) {
  const tone =
    status === 'confirmed'
      ? 'bg-[#00C896]/15 text-[#00C896]'
      : status === 'pending'
        ? 'bg-[#FF7675]/15 text-[#FF9090]'
        : 'bg-surface-border text-ink-muted';
  return (
    <span className={`rounded-full px-2.5 py-0.5 text-[10px] font-semibold uppercase ${tone}`}>
      {status}
    </span>
  );
}

function Avatar({ name, url }: { name: string; url: string | null }) {
  const initials = name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((s) => s[0]?.toUpperCase() ?? '')
    .join('');
  if (url) {
    // eslint-disable-next-line @next/next/no-img-element
    return (
      <img
        src={url}
        alt={name}
        className="h-9 w-9 flex-none rounded-full object-cover"
      />
    );
  }
  const palettes = [
    'from-brand-500 to-brand-700',
    'from-[#FF7675] to-[#FF5757]',
    'from-[#0EA5A5] to-[#0F8585]',
    'from-[#3B82F6] to-[#1D4ED8]',
    'from-[#F59E0B] to-[#B45309]',
  ];
  const idx = (initials.charCodeAt(0) ?? 0) % palettes.length;
  return (
    <span
      className={`flex h-9 w-9 flex-none items-center justify-center rounded-full bg-gradient-to-br text-xs font-semibold text-white ${palettes[idx]}`}
    >
      {initials || '?'}
    </span>
  );
}
