'use client';

import { useEffect, useMemo, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { ArrowLeft, ArrowRight, Plus, Trash2, Calendar, Ticket, Tag, MapPin } from 'lucide-react';
import { ApiError, apiErrorMessage } from '@/lib/auth';
import { useBotCheck } from '@/components/bot-check';
import {
  type AttendeeInput,
  type PaymentMethod,
  paymentsApi,
  registrationApi,
  formatMoney,
  formatEventDates,
} from '@/lib/registration';
import { validateDiscount } from '@/lib/discounts';
import { ActionButton } from '@/components/action-button';
import {
  remainingSeats,
  isFieldVisible,
  ticketingState,
  type RegistrationField,
  type TicketingState,
} from '@/lib/events';
import { RegistrationQuestions } from './RegistrationQuestions';

interface PublicTier {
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

interface PublicEventLite {
  id: string;
  title: string;
  code: string;
  startAt: string;
  endAt: string;
  bannerUrl: string | null;
  timezone: string;
  city?: string | null;
  // When true, the venue/address are withheld here and shown on the ticket.
  locationOnTicketOnly?: boolean;
  tiers: PublicTier[];
  registrationFields?: RegistrationField[];
  registrationIntroHidden?: boolean;
  // 'door_only': registration happens in person at the venue, not online.
  registrationMode?: 'open' | 'door_only';
  // The platform fee the attendee would pay, resolved by the server. Present
  // only when the fee is live and this event carries one. flatByCurrency gives
  // the flat per-ticket amount in each tier currency's minor units.
  platformFee?: {
    bps: number;
    passOn: boolean;
    flatByCurrency: Record<string, number>;
  } | null;
}

const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

export default function RegisterPage() {
  const router = useRouter();
  const params = useParams<{ code: string }>();
  const code = params?.code ?? '';

  const [event, setEvent] = useState<PublicEventLite | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tierId, setTierId] = useState<string>('');
  // Sales state of the event's tiers. Only tiers on sale are offered; when
  // sales have closed (or not opened yet) the form is replaced by a notice
  // instead of letting someone fill it in only to be refused on submit.
  const [salesState, setSalesState] = useState<TicketingState>('open');
  const [attendees, setAttendees] = useState<AttendeeInput[]>([
    { fullName: '', email: '', phone: '' },
  ]);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  // Registration emails a ticket, so it carries the bot check.
  const bot = useBotCheck();
  const [answers, setAnswers] = useState<Record<string, unknown>>({});
  const [answerErrors, setAnswerErrors] = useState<Record<string, string>>({});
  const [discountInput, setDiscountInput] = useState('');
  const [appliedDiscount, setAppliedDiscount] = useState<{
    code: string;
    discountMinor: number;
  } | null>(null);
  const [discountError, setDiscountError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`${API}/v1/events/by-code/${encodeURIComponent(code)}`)
      .then((r) => {
        if (!r.ok) throw new Error('Event not found');
        return r.json() as Promise<PublicEventLite>;
      })
      .then((e) => {
        if (cancelled) return;
        const sales = ticketingState(e.tiers ?? []);
        setSalesState(sales.state);
        const safe: PublicEventLite = {
          ...e,
          // Offer only tiers inside their sale window.
          tiers: sales.state === 'open' ? sales.onSale : [],
          registrationFields: e.registrationFields ?? [],
          registrationIntroHidden: e.registrationIntroHidden ?? false,
        };
        setEvent(safe);
        const first = [...safe.tiers].sort((a, b) => a.position - b.position)[0];
        if (first) setTierId(first.id);
      })
      .catch((err: Error) => {
        if (!cancelled) setLoadError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, [code]);

  const seatsLeft = useMemo(() => remainingSeats(event?.tiers), [event]);
  const tier = useMemo(
    () => event?.tiers?.find((t) => t.id === tierId) ?? null,
    [event, tierId],
  );

  const remaining = useMemo(() => {
    if (!tier) return null;
    if (tier.quantityTotal === null) return null;
    return Math.max(0, tier.quantityTotal - tier.quantitySold);
  }, [tier]);

  const isFree = tier ? tier.priceMinor === 0 : false;
  const total = tier ? tier.priceMinor * attendees.length : 0;
  // A code is only trustworthy for the exact tier + quantity it was validated
  // against, so we clear it whenever either changes (see effect below). The
  // payable total reflects the applied discount, clamped at zero.
  const payable = appliedDiscount
    ? Math.max(0, total - appliedDiscount.discountMinor)
    : total;

  // Service fee added to what the attendee pays, when the organizer chose to
  // pass Orkora's fee on. Uses the server-resolved fee (percentage plus the
  // flat per-ticket amount for this tier's currency), so it matches the total
  // charged at checkout. Zero unless the fee is live, passed on, and paid.
  const serviceFeeMinor = useMemo(() => {
    const pf = event?.platformFee;
    if (!pf || !pf.passOn || !tier || isFree) return 0;
    const pct = Math.floor((payable * pf.bps) / 10000);
    const flatPer = pf.flatByCurrency[tier.currency.toUpperCase()] ?? 0;
    return pct + flatPer * attendees.length;
  }, [event, tier, isFree, payable, attendees.length]);
  const payableWithFee = payable + serviceFeeMinor;

  // Drop any applied discount when the selected tier or attendee count changes
  // so we never send a stale code to the register call.
  useEffect(() => {
    setAppliedDiscount(null);
    setDiscountError(null);
  }, [tierId, attendees.length]);

  async function applyDiscount() {
    if (!tier) throw new Error('Select a ticket first.');
    const entered = discountInput.trim();
    if (!entered) throw new Error('Enter a discount code.');
    const result = await validateDiscount(code, {
      code: entered,
      tierId: tier.id,
      quantity: attendees.length,
    });
    setAppliedDiscount({ code: entered.toUpperCase(), discountMinor: result.discountMinor });
    setDiscountError(null);
  }

  // Minimum attendees required for the selected tier. A group tier enforces a
  // floor of `groupSize` (never below the tier's own minPerOrder). Pricing is
  // still per-person; this only controls how many name rows are required.
  const groupMin = useMemo(() => {
    if (!tier) return 1;
    if (tier.isGroup && tier.groupSize) return Math.max(tier.groupSize, tier.minPerOrder);
    return Math.max(1, tier.minPerOrder);
  }, [tier]);
  const isGroupTier = !!(tier?.isGroup && tier.groupSize && tier.groupSize > 1);
  const belowGroupMin = attendees.length < groupMin;

  // When the selected tier requires a minimum, pad the attendee rows up to it
  // so the buyer sees the right number of name fields. Never shrinks below what
  // the user has already entered.
  useEffect(() => {
    setAttendees((prev) => {
      if (prev.length >= groupMin) return prev;
      const pad = Array.from({ length: groupMin - prev.length }, () => ({
        fullName: '',
        email: '',
        phone: '',
      }));
      return [...prev, ...pad];
    });
  }, [groupMin]);

  function updateAttendee(i: number, patch: Partial<AttendeeInput>) {
    setAttendees((prev) => prev.map((a, idx) => (idx === i ? { ...a, ...patch } : a)));
  }

  function addAttendee() {
    if (!tier) return;
    if (attendees.length >= tier.maxPerOrder) return;
    setAttendees((prev) => [...prev, { fullName: '', email: '', phone: '' }]);
  }

  function removeAttendee(i: number) {
    setAttendees((prev) => (prev.length > groupMin ? prev.filter((_, idx) => idx !== i) : prev));
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!tier) return;

    const questionFields = event?.registrationFields ?? [];
    const qErrors = validateAnswers(questionFields, answers);
    if (Object.keys(qErrors).length > 0) {
      setAnswerErrors(qErrors);
      setSubmitError('Please check the questions below.');
      return;
    }
    setAnswerErrors({});
    const formResponses = buildFormResponses(questionFields, answers);
    if (!bot.ready) {
      setSubmitError('Please complete the security check.');
      return;
    }

    setSubmitting(true);
    setSubmitError(null);

    let paymentMethod: PaymentMethod = 'free';
    if (!isFree) {
      // Ask the API which provider it wants to use for this currency. Falls
      // back to whatever it returns; if nothing is configured we surface a
      // clear message rather than letting the registration call fail later.
      try {
        const recommended = await paymentsApi.methods(tier.currency);
        if (!recommended.recommended) {
          setSubmitError(
            'Online payments are not yet configured on this server. Free tickets are available now.',
          );
          setSubmitting(false);
          return;
        }
        paymentMethod = recommended.recommended as PaymentMethod;
      } catch {
        setSubmitError('Could not reach the payments service.');
        setSubmitting(false);
        return;
      }
    }
    try {
      const result = await registrationApi.register(code, {
        tierId: tier.id,
        attendees: attendees.map((a) => ({
          fullName: a.fullName.trim(),
          email: a.email.trim(),
          phone: a.phone?.trim() || undefined,
        })),
        paymentMethod,
        ...(appliedDiscount ? { discountCode: appliedDiscount.code } : {}),
        ...(Object.keys(formResponses).length > 0 ? { formResponses } : {}),
        ...bot.payload(),
      });

      if (isFree) {
        // Free flow: jump to confirmation with the first ticket code.
        const firstCode = result.tickets[0]?.code;
        if (firstCode) {
          router.push(`/t/${firstCode}`);
          return;
        }
      } else {
        // Paid flow: ask the API to mint a checkout URL for the pending
        // order, then send the browser there. The provider redirects back to
        // /r/[orderId]/confirm on success.
        if (!result.order) {
          throw new Error('Server did not return an order for the paid flow');
        }
        try {
          const { url } = await paymentsApi.startCheckout(result.order.id);
          window.location.href = url;
          return;
        } catch (err) {
          if (err instanceof ApiError && err.status === 400) {
            setSubmitError(
              'Online payments are not yet configured on this server. Free tickets are available now.',
            );
          } else {
            throw err;
          }
        }
      }
    } catch (err) {
      // Security check tokens are single-use: get a fresh one for a retry.
      bot.reset();
      if (err instanceof ApiError) {
        setSubmitError(prettifyApiError(err));
      } else {
        setSubmitError('Could not complete your registration. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  if (loadError) {
    return (
      <Wrapper>
        <div className="rounded-2xl border border-surface-border bg-surface/40 p-10 text-center">
          <h1 className="text-2xl font-semibold tracking-tight">Event Not Found</h1>
          <p className="mt-3 text-sm text-ink-secondary">
            The code <span className="font-mono">{code}</span> does not match a published event.
          </p>
          <Link
            href="/"
            className="mt-6 inline-flex items-center gap-2 text-sm text-brand-300 hover:text-brand-200"
          >
            <ArrowLeft className="h-4 w-4" /> Back to home
          </Link>
        </div>
      </Wrapper>
    );
  }

  if (!event) {
    return (
      <Wrapper>
        <div className="rounded-2xl border border-surface-border bg-surface/40 p-10 text-center text-sm text-ink-secondary">
          Loading event...
        </div>
      </Wrapper>
    );
  }

  if (event.registrationMode === 'door_only') {
    return (
      <Wrapper>
        <Link
          href={`/e/${event.code}`}
          className="mb-8 inline-flex items-center gap-2 text-sm text-ink-secondary transition hover:text-ink-primary"
        >
          <ArrowLeft className="h-4 w-4" /> Back to event
        </Link>
        <div className="rounded-2xl border border-surface-border bg-surface/40 p-10 text-center">
          <h1 className="text-2xl font-semibold tracking-tight text-ink-primary">{event.title}</h1>
          <p className="mt-3 text-base font-semibold text-ink-primary">
            You register in person at the venue.
          </p>
          <p className="mt-2 text-sm text-ink-secondary">
            There is nothing to sign up for online. Come to your nearest location on the day and
            our team will register you at the entrance.
          </p>
        </div>
      </Wrapper>
    );
  }

  if (salesState === 'closed' || salesState === 'upcoming') {
    return (
      <Wrapper>
        <Link
          href={`/e/${event.code}`}
          className="mb-8 inline-flex items-center gap-2 text-sm text-ink-secondary transition hover:text-ink-primary"
        >
          <ArrowLeft className="h-4 w-4" /> Back to event
        </Link>
        <div className="rounded-2xl border border-surface-border bg-surface/40 p-10 text-center">
          <h1 className="text-2xl font-semibold tracking-tight text-ink-primary">{event.title}</h1>
          <p className="mt-3 text-base font-semibold text-ink-primary">
            {salesState === 'closed'
              ? 'Registration for this event has closed.'
              : 'Tickets are not on sale yet.'}
          </p>
          <p className="mt-2 text-sm text-ink-secondary">
            {salesState === 'closed'
              ? 'Already registered? Your ticket and QR code are in the confirmation email we sent you.'
              : 'Check the event page for when tickets open.'}
          </p>
        </div>
      </Wrapper>
    );
  }

  return (
    <Wrapper>
      <Link
        href={`/e/${event.code}`}
        className="mb-8 inline-flex items-center gap-2 text-sm text-ink-secondary transition hover:text-ink-primary"
      >
        <ArrowLeft className="h-4 w-4" /> Back to event
      </Link>

      <div className="grid gap-10 lg:grid-cols-[1fr_360px]">
        <div className="space-y-8">
          <header>
            <p className="text-sm uppercase tracking-[0.2em] text-brand-300">Register</p>
            <h1 className="mt-3 text-3xl font-semibold tracking-tight sm:text-4xl">
              {event.title}
            </h1>
            <div className="mt-4 flex flex-wrap items-center gap-x-6 gap-y-2 text-sm text-ink-secondary">
              <span className="inline-flex items-center gap-2">
                <Calendar className="h-4 w-4" />
                {formatEventDates(event.startAt, event.endAt, event.timezone)}
              </span>
              {event.city ? (
                <span className="inline-flex items-center gap-2">
                  <MapPin className="h-4 w-4" />
                  {event.city}
                </span>
              ) : null}
              <span className="font-mono text-xs uppercase tracking-wider">{event.code}</span>
            </div>
            {event.locationOnTicketOnly ? (
              <p className="mt-3 inline-flex items-center gap-2 rounded-lg bg-brand-500/10 px-3 py-2 text-xs text-ink-secondary">
                <MapPin className="h-3.5 w-3.5 text-brand-300" />
                The full venue and address will be on your ticket once you register.
              </p>
            ) : null}
          </header>

          <section>
            <h2 className="text-sm font-semibold uppercase tracking-wider text-ink-muted">
              Choose a Ticket
            </h2>
            <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
              {[...(event.tiers ?? [])]
                .sort((a, b) => a.position - b.position)
                .map((t) => {
                  const r = t.quantityTotal === null ? null : t.quantityTotal - t.quantitySold;
                  const soldOut = r !== null && r <= 0;
                  const selected = t.id === tierId;
                  return (
                    <button
                      type="button"
                      key={t.id}
                      disabled={soldOut}
                      onClick={() => setTierId(t.id)}
                      className={`relative rounded-2xl border p-5 text-left transition ${
                        selected
                          ? 'border-brand-500 bg-brand-500/10'
                          : 'border-surface-border bg-surface/40 hover:border-brand-500/40'
                      } ${soldOut ? 'opacity-50' : ''}`}
                    >
                      <div className="flex items-start justify-between">
                        <div>
                          <h3 className="text-base font-semibold text-ink-primary">{t.name}</h3>
                          {t.isGroup && t.groupSize && t.groupSize > 1 && (
                            <span className="mt-1 inline-block rounded-full bg-brand-500/15 px-2 py-0.5 text-[10px] font-semibold text-brand-200">
                              Group of {t.groupSize}+
                            </span>
                          )}
                          {t.description && (
                            <p className="mt-1 text-sm text-ink-secondary">{t.description}</p>
                          )}
                        </div>
                        <Ticket className="h-4 w-4 text-brand-300" />
                      </div>
                      <div className="mt-4 flex items-center justify-between">
                        <span className="text-lg font-semibold text-ink-primary">
                          {t.priceMinor === 0 ? 'Free' : formatMoney(t.priceMinor, t.currency)}
                        </span>
                        {soldOut ? (
                          <span className="text-xs font-semibold uppercase tracking-wider text-[#FF9090]">
                            Sold out
                          </span>
                        ) : r !== null ? (
                          <span className="text-xs text-ink-muted">{r} left</span>
                        ) : null}
                      </div>
                    </button>
                  );
                })}
            </div>
          </section>

          <form onSubmit={handleSubmit} className="space-y-6">
            {seatsLeft !== null && (
              <div className="flex items-center justify-center gap-2 rounded-2xl border border-amber-400/30 bg-amber-400/10 px-4 py-3 text-center text-sm font-semibold text-amber-200">
                {seatsLeft > 0
                  ? `Only ${seatsLeft} ${seatsLeft === 1 ? 'ticket' : 'tickets'} remaining`
                  : 'This event is sold out'}
              </div>
            )}
            <section>
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold uppercase tracking-wider text-ink-muted">
                  Attendee Details
                </h2>
                {tier && attendees.length < tier.maxPerOrder && (
                  <button
                    type="button"
                    onClick={addAttendee}
                    className="inline-flex items-center gap-1 text-xs font-semibold text-brand-300 transition hover:text-brand-200"
                  >
                    <Plus className="h-3 w-3" /> Add attendee
                  </button>
                )}
              </div>
              {isGroupTier && (
                <p className="mt-3 rounded-xl border border-brand-500/30 bg-brand-500/10 px-4 py-2.5 text-xs text-brand-200">
                  This is a group ticket. You need to register at least {groupMin} people in
                  one order.
                </p>
              )}
              <div className="mt-4 space-y-4">
                {attendees.map((a, i) => (
                  <div
                    key={i}
                    className="rounded-2xl border border-surface-border bg-surface/40 p-5"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold uppercase tracking-wider text-ink-muted">
                        Attendee {i + 1}
                      </span>
                      {attendees.length > 1 && (
                        <button
                          type="button"
                          onClick={() => removeAttendee(i)}
                          className="text-xs text-ink-muted transition hover:text-[#FF9090]"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                    <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
                      <Field
                        label="Full name"
                        value={a.fullName}
                        onChange={(v) => updateAttendee(i, { fullName: v })}
                        required
                      />
                      <Field
                        label="Email"
                        type="email"
                        value={a.email}
                        onChange={(v) => updateAttendee(i, { email: v })}
                        required
                      />
                      <Field
                        label="Phone (optional)"
                        value={a.phone ?? ''}
                        onChange={(v) => updateAttendee(i, { phone: v })}
                        className="sm:col-span-2"
                      />
                    </div>
                  </div>
                ))}
              </div>
            </section>

            {(event.registrationFields?.length ?? 0) > 0 && (
              <section>
                {!event.registrationIntroHidden && (
                  <>
                    <h2 className="text-sm font-semibold uppercase tracking-wider text-ink-muted">
                      A Few Questions
                    </h2>
                    <p className="mt-1 text-xs text-ink-muted">
                      The organizer asked for these details.
                    </p>
                  </>
                )}
                <RegistrationQuestions
                  fields={event.registrationFields ?? []}
                  answers={answers}
                  errors={answerErrors}
                  onChange={(id, value) => setAnswers((prev) => ({ ...prev, [id]: value }))}
                  disabled={submitting}
                />
              </section>
            )}

            {bot.fields}

            {submitError && (
              <p className="rounded-xl border border-[#FF7675]/30 bg-[#FF7675]/10 px-4 py-3 text-sm text-[#FF9090]">
                {submitError}
              </p>
            )}

            {isGroupTier && belowGroupMin && (
              <p className="text-center text-xs text-ink-muted">
                Add {groupMin - attendees.length} more{' '}
                {groupMin - attendees.length === 1 ? 'person' : 'people'} to meet the group
                minimum of {groupMin}.
              </p>
            )}

            <button
              type="submit"
              disabled={
                submitting ||
                !tier ||
                belowGroupMin ||
                (remaining !== null && attendees.length > remaining)
              }
              className="inline-flex w-full items-center justify-center gap-2 rounded-full bg-brand-gradient py-3 text-sm font-semibold text-white shadow-glow transition hover:opacity-95 disabled:opacity-50"
            >
              {submitting
                ? 'Processing...'
                : isFree
                  ? `Register ${attendees.length} attendee${attendees.length > 1 ? 's' : ''}`
                  : `Continue to payment ${tier ? formatMoney(payableWithFee, tier.currency) : ''}`}{' '}
              <ArrowRight className="h-4 w-4" />
            </button>
            <p className="text-center text-xs text-ink-muted">
              By registering you agree to Orkora&apos;s{' '}
              <Link href="/legal/terms" target="_blank" className="underline hover:text-ink-secondary">
                Terms of Service
              </Link>{' '}
              and acknowledge the{' '}
              <Link href="/legal/privacy" target="_blank" className="underline hover:text-ink-secondary">
                Privacy Policy
              </Link>
              , and agree to receive event communications from the organizer.
            </p>
          </form>
        </div>

        <aside className="lg:sticky lg:top-8 lg:self-start">
          <div className="rounded-2xl border border-surface-border bg-surface/40 p-6">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-ink-muted">
              Order Summary
            </h3>
            {tier ? (
              <>
                <div className="mt-4 flex items-baseline justify-between">
                  <span className="text-sm text-ink-secondary">{tier.name}</span>
                  <span className="text-sm text-ink-primary">
                    {tier.priceMinor === 0 ? 'Free' : formatMoney(tier.priceMinor, tier.currency)}
                  </span>
                </div>
                <div className="mt-2 flex items-baseline justify-between">
                  <span className="text-sm text-ink-secondary">Quantity</span>
                  <span className="text-sm text-ink-primary">{attendees.length}</span>
                </div>

                {!isFree && (
                  <div className="mt-4 border-t border-surface-border pt-4">
                    <span className="block text-xs font-semibold uppercase tracking-wider text-ink-muted">
                      Discount code
                    </span>
                    <div className="mt-2 flex items-center gap-2">
                      <input
                        value={discountInput}
                        onChange={(e) => setDiscountInput(e.target.value.toUpperCase())}
                        placeholder="Enter code"
                        className="w-full rounded-xl border border-surface-border bg-surface-deep/60 px-3 py-2 text-sm text-ink-primary placeholder-ink-muted outline-none transition focus:border-brand-500 focus:ring-2 focus:ring-brand-500/30"
                      />
                      <ActionButton
                        variant="secondary"
                        onAction={applyDiscount}
                        idleLabel="Apply"
                        pendingLabel="Checking..."
                        successLabel="Applied"
                        idleIcon={<Tag className="h-4 w-4" />}
                        onError={(m) => {
                          setAppliedDiscount(null);
                          setDiscountError(m);
                        }}
                      />
                    </div>
                    {discountError && (
                      <p className="mt-2 text-xs text-[#FF9090]">{discountError}</p>
                    )}
                    {appliedDiscount && (
                      <p className="mt-2 text-xs text-[#34D399]">
                        Code {appliedDiscount.code} applied.
                      </p>
                    )}
                  </div>
                )}

                {appliedDiscount && (
                  <div className="mt-4 flex items-baseline justify-between">
                    <span className="text-sm text-ink-secondary">Discount</span>
                    <span className="text-sm text-[#34D399]">
                      -{formatMoney(appliedDiscount.discountMinor, tier.currency)}
                    </span>
                  </div>
                )}

                {serviceFeeMinor > 0 && (
                  <div className="mt-4 flex items-baseline justify-between">
                    <span className="text-sm text-ink-secondary">Service fee</span>
                    <span className="text-sm text-ink-primary">
                      +{formatMoney(serviceFeeMinor, tier.currency)}
                    </span>
                  </div>
                )}

                <div className="mt-4 flex items-baseline justify-between border-t border-surface-border pt-4">
                  <span className="text-sm font-semibold text-ink-primary">Total</span>
                  <span className="text-lg font-semibold text-ink-primary">
                    {tier.priceMinor === 0 ? 'Free' : formatMoney(payableWithFee, tier.currency)}
                  </span>
                </div>
                {serviceFeeMinor > 0 && (
                  <p className="mt-2 text-[11px] text-ink-muted">
                    The organizer has added a {formatMoney(serviceFeeMinor, tier.currency)} service
                    fee to your ticket. This is the total you will pay at checkout.
                  </p>
                )}
              </>
            ) : (
              <p className="mt-4 text-sm text-ink-muted">Select a ticket to continue.</p>
            )}
          </div>
        </aside>
      </div>
    </Wrapper>
  );
}

function Wrapper({ children }: { children: React.ReactNode }) {
  return (
    <main className="relative min-h-screen bg-surface-deep text-ink-primary">
      <div className="pointer-events-none absolute -top-48 left-1/2 h-[420px] w-[920px] -translate-x-1/2 rounded-full bg-brand-500/15 blur-3xl" />
      <div className="relative mx-auto max-w-6xl px-6 py-12">{children}</div>
    </main>
  );
}

function Field({
  label,
  value,
  onChange,
  type = 'text',
  required = false,
  className,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  type?: string;
  required?: boolean;
  className?: string;
}) {
  return (
    <label className={`block ${className ?? ''}`}>
      <span className="mb-2 block text-xs font-semibold uppercase tracking-wider text-ink-muted">
        {label}
      </span>
      <input
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        required={required}
        className="w-full rounded-xl border border-surface-border bg-surface-deep/60 px-4 py-3 text-sm text-ink-primary placeholder-ink-muted outline-none transition focus:border-brand-500 focus:ring-2 focus:ring-brand-500/30"
      />
    </label>
  );
}

// Client-side check of custom answers, mirroring the server rules so the
// attendee gets immediate feedback. The server re-validates and is the source
// of truth.
function validateAnswers(
  fields: RegistrationField[],
  answers: Record<string, unknown>,
): Record<string, string> {
  const errs: Record<string, string> = {};
  for (const f of fields) {
    // Info notes have no answer; hidden conditional fields are not validated.
    if (f.type === 'info' || !isFieldVisible(f, answers)) continue;
    const v = answers[f.id];
    const empty =
      v === undefined ||
      v === null ||
      (typeof v === 'string' && v.trim() === '') ||
      (Array.isArray(v) && v.length === 0);
    if (empty) {
      if (f.required) {
        errs[f.id] = f.type === 'checkbox' ? 'Please tick to continue.' : 'This is required.';
      }
      continue;
    }
    if (f.type === 'number' && !Number.isFinite(Number(v))) errs[f.id] = 'Enter a number.';
    if (f.type === 'select' && !(f.options ?? []).includes(String(v))) {
      errs[f.id] = 'Pick one of the options.';
    }
    if (
      f.type === 'multiselect' &&
      Array.isArray(v) &&
      v.some((x) => !(f.options ?? []).includes(String(x)))
    ) {
      errs[f.id] = 'Pick from the options.';
    }
    if (f.type === 'checkbox' && f.required && v !== true) errs[f.id] = 'Please tick to continue.';
  }
  return errs;
}

// Keep only answered fields, so the payload carries no empty keys. The server
// drops anything that is not a defined question anyway.
function buildFormResponses(
  fields: RegistrationField[],
  answers: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    // Do not submit answers for info notes or for hidden conditional fields.
    if (f.type === 'info' || !isFieldVisible(f, answers)) continue;
    const v = answers[f.id];
    if (v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)) {
      continue;
    }
    out[f.id] = v;
  }
  return out;
}

function prettifyApiError(err: ApiError): string {
  // The API returns RFC 7807 problem+json. Try to surface the detail.
  try {
    const parsed = JSON.parse(err.message) as { detail?: string };
    if (parsed.detail) return parsed.detail;
  } catch {
    // Not JSON, fall through.
  }
  if (err.status === 409) return 'Not enough tickets remaining in this tier.';
  if (err.status === 429) return 'Too many registrations from your network. Please wait a while and try again.';
  // Name rules and the security check explain themselves.
  const message = apiErrorMessage(err);
  if ((err.status === 400 || err.status === 403) && message) return message;
  if (err.status === 400) return 'Some details are invalid. Please check the form and try again.';
  if (err.status === 404) return 'Event or tier not found.';
  return err.message || 'Something went wrong.';
}
