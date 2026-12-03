import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { randomBytes, timingSafeEqual } from 'crypto';
import { PrismaService } from '../../database/prisma/prisma.service';
import { orderActivity } from '../../common/order-activity';
import {
  RegistrationFormSchema,
  validateResponsesAgainstFields,
} from '../../common/registration-fields';
import { computePlatformFeeMinor } from '../../common/platform-fee';
import { connectedAccountsEnabled } from '../../common/payments-flags';
import { NotificationsService } from '../notifications/notifications.service';
import { OutboundGuardService, OutboundLimitError } from '../../common/outbound/outbound-guard.service';
import { emailCapKey, ipCapKeys } from '../../common/outbound/ip';
import { validateDisplayText } from '../../common/outbound/text-safety';
import {
  DiscountsService,
  type DiscountCheckInput,
} from '../discounts/discounts.service';
import {
  RegisterAttendeesDto,
  VipRegisterDto,
  type PaymentMethod,
  PAYMENT_METHODS,
} from './dto/registration.dto';
import { TicketSigner } from './ticket-signer';
import { visibleEmail } from '../../common/door-registration';

const TICKET_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const TICKET_CODE_LENGTH = 10;

/**
 * Generate a human-friendly, collision-resistant ticket code from a
 * crypto-random source. Uses an unambiguous alphabet (no 0/O/1/I/L) so the
 * code is safe to read aloud at a check-in desk.
 */
/** Upper bound on one event's organizer roster query (see listForOrgEvent). */
export const ROSTER_MAX_ROWS = 10_000;

function generateTicketCode(): string {
  const bytes = randomBytes(TICKET_CODE_LENGTH);
  let out = '';
  for (let i = 0; i < TICKET_CODE_LENGTH; i++) {
    out += TICKET_CODE_ALPHABET.charAt((bytes[i] ?? 0) % TICKET_CODE_ALPHABET.length);
  }
  return out;
}

/**
 * Free-tier re-registration dedupe. Returns the submitted attendees that do NOT
 * already hold a live ticket on this registration, in their original order.
 *
 * Identity is holder email + holder name, both normalised (trimmed, lowercased,
 * inner whitespace collapsed). Matching is one-to-one: each existing ticket can
 * absorb at most one submitted attendee, so a genuine group that reuses one
 * email for several different names still gets a ticket per name, and two
 * identically named guests already ticketed absorb two identical rows.
 *
 * Background: during the 2026-10 email outage, attendees who received no
 * confirmation registered again with the same details and were issued a second
 * ticket each (one seat consumed per retry). Paid tiers already had a
 * duplicate-order guard; free tiers did not.
 */
export function attendeesNotYetTicketed<A extends { fullName: string; email: string }>(
  attendees: A[],
  existing: Array<{ holderName: string; holderEmail: string }>,
): A[] {
  const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
  const key = (name: string, email: string) => `${norm(email)}|${norm(name)}`;
  const available = new Map<string, number>();
  for (const t of existing) {
    const k = key(t.holderName, t.holderEmail);
    available.set(k, (available.get(k) ?? 0) + 1);
  }
  const out: A[] = [];
  for (const a of attendees) {
    const k = key(a.fullName, a.email);
    const left = available.get(k) ?? 0;
    if (left > 0) available.set(k, left - 1);
    else out.push(a);
  }
  return out;
}

/**
 * Partially masks an email for display on the public (bearer-code) ticket page,
 * e.g. "jason@gmail.com" -> "j***@gmail.com". The ticket code is a strong
 * credential, but a forwarded ticket link should not expose the holder's full
 * address. The authenticated owner still sees the full email via /me/tickets.
 */
function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  return `${local.slice(0, 1)}${'*'.repeat(Math.max(2, local.length - 1))}@${domain}`;
}

/**
 * Format an event's start/end as a single human line for emails, rendered in
 * the event's own timezone (e.g. "Sat, 20 Jun 2026, 18:00 - 22:00"). Falls
 * back to a day range when the event spans multiple calendar days.
 */
function formatDateRange(start: Date, end: Date, timeZone: string): string {
  const dayFmt: Intl.DateTimeFormatOptions = {
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone,
  };
  const timeFmt: Intl.DateTimeFormatOptions = {
    hour: '2-digit',
    minute: '2-digit',
    timeZone,
  };
  const dayKey = (d: Date) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d);
  if (dayKey(start) === dayKey(end)) {
    return `${start.toLocaleDateString('en-GB', dayFmt)}, ${start.toLocaleTimeString('en-GB', timeFmt)} - ${end.toLocaleTimeString('en-GB', timeFmt)}`;
  }
  return `${start.toLocaleDateString('en-GB', dayFmt)} - ${end.toLocaleDateString('en-GB', dayFmt)}`;
}

// Public registration caps (docs/SIGNUP_ABUSE_2026-10.md). A registration
// emails a ticket to whatever address is typed, so these are the outsider's
// cost for using us to mail strangers.
// Generous: a door or launch registration over one venue Wi-Fi or a mobile
// carrier NAT shares one address. Turnstile is the main bot gate.
const REGISTRATIONS_PER_IP_PER_HOUR = 120;
const TICKET_EMAILS_PER_ADDRESS_PER_HOUR = 5;
const RESEND_CONFIRMATIONS_PER_EVENT_PER_DAY = 3;
const RESEND_CONFIRMATIONS_PER_ORG_PER_DAY = 10;

@Injectable()
export class RegistrationsService {
  private readonly logger = new Logger(RegistrationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cfg: ConfigService,
    private readonly notifications: NotificationsService,
    private readonly signer: TicketSigner,
    private readonly guard?: OutboundGuardService,
  ) {}

  /**
   * Door checks shared by free and VIP registration: every holder name must
   * be a name (no links, phone numbers, handles), and one client network may
   * register at most REGISTRATIONS_PER_IP_PER_HOUR times an hour.
   */
  private async publicRegistrationGate(names: string[], ip?: string) {
    for (const n of names) {
      const problem = validateDisplayText(n, 'person');
      if (problem) throw new BadRequestException(problem);
    }
    if (this.guard && ip) {
      const ok = await this.guard.withinKeys(
        'registration',
        ipCapKeys(ip, REGISTRATIONS_PER_IP_PER_HOUR, 3600),
      );
      if (!ok) throw new OutboundLimitError('Too many registrations from your network. Please try again later.');
    }
  }

  /**
   * Ticket email from a public registration, under the per-address and global
   * caps. A capped email is skipped, not an error: the registration stands
   * and the attendee can still open the ticket from the confirmation screen.
   */
  private async sendTicketEmailCapped(
    to: string,
    input: Parameters<NotificationsService['sendTicketConfirmationEmail']>[1],
  ): Promise<void> {
    if (this.guard) {
      const ok = await this.guard.allow('ticket_email', [
        { name: 'email', value: emailCapKey(to), limit: TICKET_EMAILS_PER_ADDRESS_PER_HOUR, windowSeconds: 3600 },
      ]);
      if (!ok) {
        this.logger.warn('Ticket email skipped by outbound caps');
        return;
      }
    }
    await this.notifications.sendTicketConfirmationEmail(to, input);
  }

  /**
   * Public registration entry point. Creates (or reuses) a user by email,
   * reserves seats with row locking, issues tickets for free tiers, or opens
   * a pending order for paid tiers.
   */
  // Parse the event's stored question definitions (defensively) and validate
  // the submitted answers against them. Returns the cleaned answer bag to store,
  // dropping any keys that are not defined questions.
  private validateFormResponses(
    storedFields: Prisma.JsonValue,
    responses: Record<string, unknown> | undefined,
  ): Prisma.InputJsonValue {
    const parsed = RegistrationFormSchema.safeParse(storedFields);
    const fields = parsed.success ? parsed.data : [];
    const result = validateResponsesAgainstFields(fields, responses ?? {});
    if (!result.ok) {
      throw new BadRequestException({
        message: 'Some answers need attention',
        errors: result.errors,
      });
    }
    return result.cleaned as unknown as Prisma.InputJsonValue;
  }

  async register(eventCode: string, dto: RegisterAttendeesDto, ctx: { ip?: string } = {}) {
    await this.publicRegistrationGate(
      (dto.attendees ?? []).map((a) => a.fullName),
      ctx.ip,
    );
    const event = await this.prisma.event.findUnique({
      where: { code: eventCode },
      include: { organization: { select: { status: true } } },
    });
    if (!event) throw new NotFoundException('Event not found');
    if (event.organization.status === 'suspended') {
      throw new BadRequestException('Registration is closed for this event');
    }
    if (event.status !== 'published') {
      throw new BadRequestException('Event is not open for registration');
    }
    if (event.endAt <= new Date()) {
      throw new BadRequestException('Event has already ended');
    }

    // Door-only events register guests in person (DoorRegistrationsService).
    if (event.registrationMode === 'door_only') {
      throw new BadRequestException('Registration for this event happens in person at the venue.');
    }

    // Validate custom registration answers against the event's questions, and
    // keep only recognised fields so a client cannot store arbitrary keys.
    const cleanedResponses = this.validateFormResponses(
      event.registrationFields,
      dto.formResponses,
    );

    const tier = await this.prisma.ticketTier.findUnique({ where: { id: dto.tierId } });
    if (!tier || tier.eventId !== event.id) {
      throw new NotFoundException('Ticket tier not found for this event');
    }

    const now = new Date();
    if (tier.saleStartsAt && tier.saleStartsAt > now) {
      throw new BadRequestException('Ticket sales have not started yet');
    }
    if (tier.saleEndsAt && tier.saleEndsAt < now) {
      throw new BadRequestException('Ticket sales have ended');
    }

    const qty = dto.attendees.length;
    // A group tier enforces a minimum block size: you cannot buy fewer than
    // `groupSize` seats in one order. Pricing stays per-person; this is purely
    // a floor on quantity. If groupSize is unset we fall back to minPerOrder so
    // the flag can never loosen the existing floor.
    const groupMin =
      tier.isGroup && tier.groupSize && tier.groupSize > tier.minPerOrder
        ? tier.groupSize
        : tier.minPerOrder;
    if (qty < groupMin) {
      throw new BadRequestException(
        tier.isGroup && groupMin === tier.groupSize
          ? `This is a group ticket - you must register at least ${groupMin} people per order`
          : `This tier requires at least ${groupMin} attendees per order`,
      );
    }
    if (qty > tier.maxPerOrder) {
      throw new BadRequestException(
        `This tier allows at most ${tier.maxPerOrder} attendees per order`,
      );
    }

    const isFree = Number(tier.priceMinor) === 0;
    const requestedMethod: PaymentMethod =
      dto.paymentMethod ?? (isFree ? 'free' : 'stripe');
    if (isFree && requestedMethod !== 'free') {
      throw new BadRequestException('This tier is free; do not specify a payment method');
    }
    if (!isFree && requestedMethod === 'free') {
      throw new BadRequestException('This tier requires payment');
    }
    if (!PAYMENT_METHODS.includes(requestedMethod)) {
      throw new BadRequestException('Invalid payment method');
    }

    // The lead attendee owns the registration on the user side.
    const lead = dto.attendees[0];
    if (!lead) throw new BadRequestException('At least one attendee is required');

    const user = await this.upsertUserByEmail(lead.email, lead.fullName, lead.phone);

    // Race-safe: lock the tier row and re-check inventory inside the
    // transaction. Postgres FOR UPDATE serializes concurrent registrants for
    // the same tier without falling back to advisory locks or retry loops.
    return this.prisma.$transaction(async (tx) => {
      // Duplicate-order guard (added after 2026-06-01 dry-run).
      //
      // The public page can fire `register` more than once for the same person
      // (back-button, refresh, double-click on "Continue to payment"). Without
      // this guard, each call grew a fresh order + fresh ticket rows on the
      // same registration, so a one-ticket purchase showed up as "3 tickets,
      // pending" in the dashboard, and the paid-confirmation email shipped a
      // QR for each pending attempt. We rescope behavior by the (event, user)
      // pair, which is the same key the registration's UNIQUE constraint uses:
      //
      //   - If a paid (non-refunded) order already exists for this person on
      //     this event, reject with 409. Their tickets are already in their
      //     inbox.
      //   - If a pending order already exists for the SAME tier and quantity,
      //     reuse it: return its registration, its tickets, and its order so
      //     the front end can mint a fresh checkout URL against it. No new
      //     ticket rows, no extra inventory bump.
      //   - If a pending order exists for a different tier or different
      //     quantity, reject with 409 and ask the buyer to complete or wait
      //     for the existing hold to expire. We do not silently change their
      //     selection.
      //   - Otherwise (no order, or only failed/refunded orders), proceed
      //     normally.
      //
      // Stale pending orders are released by the existing stale-hold cron
      // (releaseStaleHolds), which is why we do not eagerly fail them here.
      if (!isFree) {
        const existingPaid = await tx.order.findFirst({
          where: { eventId: event.id, userId: user.id, status: 'paid' },
          select: { id: true },
        });
        if (existingPaid) {
          throw new ConflictException(
            'You have already paid for this event. Check your email for your tickets.',
          );
        }
        const existingPending = await tx.order.findFirst({
          where: { eventId: event.id, userId: user.id, status: 'pending' },
          orderBy: { createdAt: 'desc' },
          include: { items: true },
        });
        if (existingPending) {
          const item = existingPending.items[0];
          const sameTier = item && item.tierId === tier.id;
          const sameQty = item && item.quantity === qty;
          if (sameTier && sameQty) {
            const registration = await tx.registration.findUniqueOrThrow({
              where: { eventId_userId: { eventId: event.id, userId: user.id } },
            });
            const tickets = await tx.ticket.findMany({
              where: { orderId: existingPending.id },
              orderBy: { issuedAt: 'asc' },
            });
            return {
              registrationId: registration.id,
              status: registration.status,
              userId: user.id,
              eventId: event.id,
              eventCode: event.code,
              tickets: tickets.map((t) => this.shapeTicket(t, tier.name, event.id)),
              order: {
                id: existingPending.id,
                status: existingPending.status,
                currency: existingPending.currency,
                totalMinor: Number(existingPending.totalMinor),
                provider: existingPending.provider,
                checkoutUrl: null,
              },
            };
          }
          throw new ConflictException(
            'You already have a pending order for this event. Complete the existing checkout or wait a few minutes and try again.',
          );
        }
      }

      // Free-tier duplicate guard, the counterpart of the paid guard above.
      // Re-submitting the same details (refresh, double tap, or retrying because
      // the confirmation email never arrived) must not issue another ticket and
      // consume another seat. Attendees who already hold a live ticket on this
      // registration for this tier are dropped; only genuinely new attendees are
      // issued. If nobody is new, this is a replay: re-send the existing tickets
      // and return them, with no new rows, no inventory bump, and no change to
      // the registration. Existing tickets, including any duplicates issued
      // before this guard existed, are never modified here.
      let attendeesToIssue = dto.attendees;
      if (isFree) {
        const prior = await tx.registration.findUnique({
          where: { eventId_userId: { eventId: event.id, userId: user.id } },
          include: {
            tickets: {
              where: { tierId: tier.id, status: { in: ['issued', 'checked_in'] } },
              orderBy: { issuedAt: 'asc' },
            },
          },
        });
        if (prior && prior.tickets.length > 0) {
          attendeesToIssue = attendeesNotYetTicketed(dto.attendees, prior.tickets);
          if (attendeesToIssue.length === 0) {
            const appUrl = this.cfg.get<string>('APP_URL') ?? 'http://localhost:3000';
            await this
              .sendTicketEmailCapped(user.email, {
                eventTitle: event.title,
                eventDateLine: formatDateRange(event.startAt, event.endAt, event.timezone),
                eventCode: event.code,
                venue: {
                  name: event.venueName,
                  address: event.venueAddress,
                  joinUrl: event.joinUrl,
                },
                tickets: prior.tickets.map((t) => ({
                  code: t.code,
                  holderName: t.holderName,
                  tierName: tier.name,
                  ticketUrl: `${appUrl}/t/${t.code}`,
                })),
              })
              .catch((err) => err);
            return {
              registrationId: prior.id,
              status: prior.status,
              userId: user.id,
              eventId: event.id,
              eventCode: event.code,
              tickets: prior.tickets.map((t) => this.shapeTicket(t, tier.name, event.id)),
              order: null,
            };
          }
        }
      }
      // Equals `qty` on the paid path; on the free path it excludes attendees
      // already ticketed, so capacity and the sold count reflect real new seats.
      const issueQty = attendeesToIssue.length;

      const locked = await tx.$queryRawUnsafe<
        Array<{ quantity_total: number | null; quantity_sold: number }>
      >(
        'select quantity_total, quantity_sold from ticket_tiers where id = $1::uuid for update',
        tier.id,
      );
      const row = locked[0];
      if (!row) throw new NotFoundException('Ticket tier not found');
      const remaining = row.quantity_total === null ? Infinity : row.quantity_total - row.quantity_sold;
      if (issueQty > remaining) {
        throw new ConflictException('Not enough tickets remaining in this tier');
      }

      // One registration per (event, user). If the user already has one, we
      // reuse it and append tickets, which is consistent with the unique
      // constraint in the schema.
      const registration = await tx.registration.upsert({
        where: { eventId_userId: { eventId: event.id, userId: user.id } },
        create: {
          eventId: event.id,
          userId: user.id,
          status: isFree ? 'confirmed' : 'pending',
          formResponses: cleanedResponses,
        },
        update: {
          status: isFree ? 'confirmed' : 'pending',
          formResponses: cleanedResponses,
        },
      });

      // Bump the sold count atomically.
      await tx.ticketTier.update({
        where: { id: tier.id },
        data: { quantitySold: { increment: issueQty } },
      });

      // Paid path needs the order created BEFORE the tickets so we can stamp
      // tickets.order_id at insert time. The order id is the join key that
      // lets the payments service scope ticket lifecycle changes to a single
      // attempt instead of every ticket on the registration.
      let order: Awaited<ReturnType<typeof tx.order.create>> | null = null;
      let checkoutUrl: string | null = null;
      if (!isFree) {
        const subtotal = BigInt(tier.priceMinor) * BigInt(qty);

        // Optional discount code. We lock the discount row FOR UPDATE inside
        // this same transaction so two concurrent buyers cannot both slip past
        // a limited code's redemption cap. The validity checks mirror the
        // public validate endpoint exactly, but run against the authoritative
        // locked row rather than a stale read.
        let discountMinor = 0n;
        let discountCodeId: string | null = null;
        const enteredCode = dto.discountCode?.trim().toUpperCase();
        if (enteredCode) {
          const codeRows = await tx.$queryRawUnsafe<
            Array<{
              id: string;
              kind: string;
              value: number;
              currency: string | null;
              active: boolean;
              starts_at: Date | null;
              ends_at: Date | null;
              max_redemptions: number | null;
              times_redeemed: number;
            }>
          >(
            'select id, kind, value, currency, active, starts_at, ends_at, max_redemptions, times_redeemed from discount_codes where event_id = $1::uuid and code = $2 for update',
            event.id,
            enteredCode,
          );
          const codeRow = codeRows[0];
          if (!codeRow) {
            throw new BadRequestException('Invalid discount code');
          }
          const check: DiscountCheckInput = {
            kind: codeRow.kind,
            value: codeRow.value,
            currency: codeRow.currency,
            active: codeRow.active,
            startsAt: codeRow.starts_at,
            endsAt: codeRow.ends_at,
            maxRedemptions: codeRow.max_redemptions,
            timesRedeemed: codeRow.times_redeemed,
          };
          const result = DiscountsService.checkValidity(
            check,
            new Date(),
            tier.currency,
            subtotal,
          );
          if (!result.ok) {
            throw new BadRequestException(result.reason ?? 'Invalid discount code');
          }
          discountMinor = result.discountMinor;
          discountCodeId = codeRow.id;
        }

        // Clamp so the net can never fall below zero.
        const netMinor = subtotal - discountMinor > 0n ? subtotal - discountMinor : 0n;

        // Platform fee. Applied only when the connected-accounts gate is on and
        // this event carries a stamped fee (grandfathered from its creation).
        // Recorded on the order either way; added to what the buyer pays only
        // when the organizer chose to pass it on rather than absorb it.
        let platformFeeMinor = 0n;
        if (
          connectedAccountsEnabled() &&
          (event.platformFeeBps > 0 || event.platformFeeFlatMinor > 0)
        ) {
          const { feeMinor } = computePlatformFeeMinor({
            subtotalMinor: Number(netMinor),
            orderCurrency: tier.currency,
            ticketCount: qty,
            bps: event.platformFeeBps,
            flatMinor: event.platformFeeFlatMinor,
            flatCurrency: event.platformFeeFlatCurrency,
          });
          platformFeeMinor = BigInt(Math.max(0, feeMinor));
        }
        const passOn = event.platformFeePassOn === true;
        const total = passOn ? netMinor + platformFeeMinor : netMinor;

        order = await tx.order.create({
          data: {
            eventId: event.id,
            userId: user.id,
            registrationId: registration.id,
            subtotalMinor: subtotal,
            feesMinor: platformFeeMinor,
            discountMinor,
            discountCodeId,
            totalMinor: total,
            currency: tier.currency,
            status: 'pending',
            provider: requestedMethod,
            items: {
              create: [
                {
                  tierId: tier.id,
                  quantity: qty,
                  unitPriceMinor: tier.priceMinor,
                },
              ],
            },
          },
          include: { items: true },
        });
        // A new pending hold exists: arm the payment maintenance sweeps.
        orderActivity.touch();

        // Record the redemption and bump the counter, still inside the lock so
        // the count that the next buyer reads reflects this order.
        if (discountCodeId) {
          await tx.$executeRawUnsafe(
            'insert into discount_redemptions (discount_code_id, order_id, user_id, amount_minor) values ($1::uuid, $2::uuid, $3::uuid, $4)',
            discountCodeId,
            order.id,
            user.id,
            discountMinor,
          );
          await tx.$executeRawUnsafe(
            'update discount_codes set times_redeemed = times_redeemed + 1 where id = $1::uuid',
            discountCodeId,
          );
        }
        // The actual hosted-checkout URL is minted by the payments module on
        // demand (createCheckoutForOrder). We deliberately return `null` here
        // so the front end always goes through `paymentsApi.startCheckout`,
        // which honors the org's per-currency provider preference.
        checkoutUrl = null;
      }

      // Issue ticket rows, now with the order id when paid. For a free tier
      // they are immediately `issued`. For a paid tier we still create them
      // as `pending` so they exist in state and can be flipped on payment
      // success, but they are bound to THIS order via orderId so an
      // abandoned sibling order cannot poison this attempt's tickets.
      const tickets = await Promise.all(
        attendeesToIssue.map((a) =>
          tx.ticket.create({
            data: {
              registrationId: registration.id,
              tierId: tier.id,
              orderId: order?.id ?? null,
              code: generateTicketCode(),
              holderName: a.fullName.trim(),
              holderEmail: a.email.trim().toLowerCase(),
              status: isFree ? 'issued' : 'pending',
            },
          }),
        ),
      );

      // Confirmation email for free tier. For paid tier, send after payment
      // success in 3.2.
      if (isFree) {
        const appUrl = this.cfg.get<string>('APP_URL') ?? 'http://localhost:3000';
        await this
          .sendTicketEmailCapped(user.email, {
            eventTitle: event.title,
            eventDateLine: formatDateRange(event.startAt, event.endAt, event.timezone),
            eventCode: event.code,
            venue: {
              name: event.venueName,
              address: event.venueAddress,
              joinUrl: event.joinUrl,
            },
            tickets: tickets.map((t) => ({
              code: t.code,
              holderName: t.holderName,
              tierName: tier.name,
              ticketUrl: `${appUrl}/t/${t.code}`,
            })),
          })
          .catch((err) => {
            // We do not fail the registration on email send failure. Logging
            // happens in the email provider.
            return err;
          });
      }

      return {
        registrationId: registration.id,
        status: registration.status,
        userId: user.id,
        eventId: event.id,
        eventCode: event.code,
        tickets: tickets.map((t) => this.shapeTicket(t, tier.name, event.id)),
        order: order
          ? {
              id: order.id,
              status: order.status,
              currency: order.currency,
              totalMinor: Number(order.totalMinor),
              provider: order.provider,
              checkoutUrl,
            }
          : null,
      };
    });
  }

  /**
   * VIP express registration. A holder of the event's shared VIP link registers
   * with name + email only, skips the event's custom questions, and is issued a
   * free ticket immediately. The registration is tagged `isVip` so the
   * dashboard can distinguish it.
   *
   * The token is validated against the event's stored vipToken with a
   * constant-time compare; a wrong or absent token is a 404, indistinguishable
   * from a non-existent event. VIP registration always uses a free tier: if the
   * event has none, we reject rather than silently charging anyone.
   */
  async registerVip(eventCode: string, dto: VipRegisterDto, ctx: { ip?: string } = {}) {
    await this.publicRegistrationGate([dto.fullName], ctx.ip);
    const event = await this.prisma.event.findUnique({
      where: { code: eventCode },
      include: { organization: { select: { status: true } } },
    });
    if (!event || !event.vipToken) throw new NotFoundException('VIP link not found');
    // Constant-time token check.
    const stored = Buffer.from(event.vipToken);
    const given = Buffer.from(dto.token);
    if (stored.length !== given.length || !timingSafeEqual(stored, given)) {
      throw new NotFoundException('VIP link not found');
    }
    if (event.organization.status === 'suspended') {
      throw new BadRequestException('Registration is closed for this event');
    }
    if (event.status !== 'published') {
      throw new BadRequestException('Event is not open for registration');
    }
    if (event.endAt <= new Date()) {
      throw new BadRequestException('Event has already ended');
    }

    // Door-only events register guests in person (DoorRegistrationsService).
    if (event.registrationMode === 'door_only') {
      throw new BadRequestException('Registration for this event happens in person at the venue.');
    }

    // VIP express always issues a free ticket. Pick the first free, on-sale
    // tier by display order.
    const now = new Date();
    const freeTiers = await this.prisma.ticketTier.findMany({
      where: { eventId: event.id, priceMinor: 0n },
      orderBy: { position: 'asc' },
    });
    const tier = freeTiers.find(
      (t) =>
        (!t.saleStartsAt || t.saleStartsAt <= now) && (!t.saleEndsAt || t.saleEndsAt >= now),
    );
    if (!tier) {
      throw new BadRequestException(
        'This event has no free ticket type available for VIP registration',
      );
    }

    const user = await this.upsertUserByEmail(dto.email, dto.fullName);

    return this.prisma.$transaction(async (tx) => {
      // Race-safe inventory check on the chosen free tier.
      const locked = await tx.$queryRawUnsafe<
        Array<{ quantity_total: number | null; quantity_sold: number }>
      >(
        'select quantity_total, quantity_sold from ticket_tiers where id = $1::uuid for update',
        tier.id,
      );
      const row = locked[0];
      if (!row) throw new NotFoundException('Ticket tier not found');
      const remaining =
        row.quantity_total === null ? Infinity : row.quantity_total - row.quantity_sold;
      if (remaining < 1) {
        throw new ConflictException('Not enough tickets remaining in this tier');
      }

      const registration = await tx.registration.upsert({
        where: { eventId_userId: { eventId: event.id, userId: user.id } },
        create: {
          eventId: event.id,
          userId: user.id,
          status: 'confirmed',
          isVip: true,
        },
        // If this person already registered (VIP or otherwise), flag them VIP
        // and confirm. We do not touch their existing custom answers.
        update: { status: 'confirmed', isVip: true },
      });

      await tx.ticketTier.update({
        where: { id: tier.id },
        data: { quantitySold: { increment: 1 } },
      });

      const ticket = await tx.ticket.create({
        data: {
          registrationId: registration.id,
          tierId: tier.id,
          orderId: null,
          code: generateTicketCode(),
          holderName: dto.fullName.trim(),
          holderEmail: dto.email.trim().toLowerCase(),
          status: 'issued',
        },
      });

      const appUrl = this.cfg.get<string>('APP_URL') ?? 'http://localhost:3000';
      await this
        .sendTicketEmailCapped(user.email, {
          eventTitle: event.title,
          eventDateLine: formatDateRange(event.startAt, event.endAt, event.timezone),
          eventCode: event.code,
          venue: {
            name: event.venueName,
            address: event.venueAddress,
            joinUrl: event.joinUrl,
          },
          tickets: [
            {
              code: ticket.code,
              holderName: ticket.holderName,
              tierName: tier.name,
              ticketUrl: `${appUrl}/t/${ticket.code}`,
            },
          ],
        })
        .catch((err) => err);

      return {
        registrationId: registration.id,
        status: registration.status,
        userId: user.id,
        eventId: event.id,
        eventCode: event.code,
        isVip: true,
        tickets: [this.shapeTicket(ticket, tier.name, event.id)],
        order: null,
      };
    });
  }

  async getTicketByCode(code: string) {
    const ticket = await this.prisma.ticket.findUnique({
      where: { code },
      include: { tier: true, registration: { include: { event: true } } },
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    // Public bearer endpoint: mask the holder email so a shared/forwarded ticket
    // link cannot leak the full address. Owners get the full value from the
    // authenticated /me/tickets list.
    const shaped = this.publicTicket(ticket);
    return { ...shaped, holderEmail: maskEmail(shaped.holderEmail) };
  }

  /**
   * Safe, public share payload for a ticket. Powers the shareable card (OG
   * image + share landing page). Deliberately excludes the signed qrToken and
   * any check-in data, so a shared link cannot be used to admit anyone. Returns
   * just enough to render a brand-styled "I am going" card.
   */
  async getTicketShare(code: string) {
    const ticket = await this.prisma.ticket.findUnique({
      where: { code },
      select: {
        holderName: true,
        registration: {
          select: {
            event: {
              select: {
                title: true,
                code: true,
                slug: true,
                startAt: true,
                endAt: true,
                timezone: true,
                bannerUrl: true,
                status: true,
                city: true,
                venueName: true,
                locationOnTicketOnly: true,
                organization: {
                  select: {
                    name: true,
                    slug: true,
                    brandColor: true,
                    logoUrl: true,
                    status: true,
                  },
                },
              },
            },
          },
        },
      },
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    const event = ticket.registration.event;
    if (
      event.status === 'draft' ||
      event.status === 'archived' ||
      event.organization.status === 'suspended'
    ) {
      throw new NotFoundException('Ticket not found');
    }
    const firstName = (ticket.holderName ?? '').trim().split(/\s+/)[0] ?? '';
    return {
      attendeeFirstName: firstName,
      event: {
        title: event.title,
        code: event.code,
        slug: event.slug,
        orgSlug: event.organization.slug,
        startAt: event.startAt.toISOString(),
        endAt: event.endAt.toISOString(),
        timezone: event.timezone,
        bannerUrl: event.bannerUrl,
        // The shareable card is public, so it must NOT broadcast a venue the
        // organizer chose to keep on the ticket only. City is always fine to
        // show; the venue name appears only when the event is not gated.
        city: event.city,
        venueName: event.locationOnTicketOnly ? null : event.venueName,
      },
      brand: {
        name: event.organization.name,
        brandColor: event.organization.brandColor,
        logoUrl: event.organization.logoUrl,
      },
    };
  }

  async listMyTickets(userId: string) {
    const tickets = await this.prisma.ticket.findMany({
      where: { registration: { userId } },
      include: { tier: true, registration: { include: { event: true } } },
      orderBy: { issuedAt: 'desc' },
    });
    return tickets.map((t) => this.publicTicket(t));
  }

  /**
   * Ingest a Shareable Card engagement event (generated/downloaded) keyed by
   * ticket code. Resolves the owning brand from the ticket so the row lands in
   * brand_analytics alongside Brand Home events. Public + fire-and-forget:
   * unknown/suspended orgs are dropped, kind is validated, never throws.
   */
  async recordCardAnalytics(
    code: string,
    input: { kind: string; source?: string | null; visitor?: string | null },
  ) {
    const allowed = new Set([
      'shareable_card.generated',
      'shareable_card.viewed',
      'shareable_card.downloaded',
      // PWA install prompt funnel on the ticket page; `source` carries the
      // surface (e.g. 'ticket') so conversion can be read per placement.
      'install_prompt.shown',
      'install_prompt.installed',
      'install_prompt.dismissed',
    ]);
    if (!allowed.has(input.kind)) return { ok: true };
    const ticket = await this.prisma.ticket.findUnique({
      where: { code },
      select: {
        registration: {
          select: {
            event: {
              select: {
                organizationId: true,
                organization: { select: { status: true } },
              },
            },
          },
        },
      },
    });
    const event = ticket?.registration.event;
    if (!event || event.organization.status === 'suspended') return { ok: true };
    await this.prisma.brandAnalytics.create({
      data: {
        organizationId: event.organizationId,
        kind: input.kind,
        source: input.source ? input.source.slice(0, 120) : null,
        visitor: input.visitor ? input.visitor.slice(0, 64) : null,
      },
    });
    return { ok: true };
  }

  /**
   * Verify a scanned QR token and mark the ticket as checked-in. Idempotent
   * if already checked-in: returns the existing record without changing it.
   *
   * Tenancy: the caller must be a member of the event's org with at least
   * `staff` role. The controller enforces that with `RolesGuard`. We
   * additionally check the token's eventId matches the requested event so
   * a stolen scanner cannot check in tickets from other events.
   */
  async checkIn(orgId: string, eventId: string, qrToken: string) {
    const event = await this.prisma.event.findFirst({
      where: { id: eventId, organizationId: orgId },
      select: { id: true, title: true },
    });
    if (!event) throw new NotFoundException('Event not found');

    const payload = this.signer.verify(qrToken);
    if (!payload) {
      throw new BadRequestException('Invalid or expired ticket code');
    }
    if (payload.e !== event.id) {
      throw new BadRequestException('Ticket does not belong to this event');
    }

    const ticket = await this.prisma.ticket.findUnique({
      where: { id: payload.t },
      include: {
        tier: true,
        registration: { include: { event: { select: { id: true } } } },
      },
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    if (ticket.registration.event.id !== event.id) {
      throw new BadRequestException('Ticket does not belong to this event');
    }
    return this.applyCheckIn(ticket);
  }

  /**
   * Shared check-in settlement: validate the ticket lifecycle status, no-op if
   * already checked in, otherwise flip it to checked_in. Used by both the
   * QR-token path (checkIn) and the manual ticket-code path (checkInByCode).
   */
  private async applyCheckIn(ticket: {
    id: string;
    code: string;
    holderName: string;
    status: string;
    checkedInAt: Date | null;
    tier: { name: string };
  }) {
    if (ticket.status === 'cancelled') {
      throw new BadRequestException('Ticket is cancelled');
    }
    if (ticket.status === 'pending') {
      throw new BadRequestException('Ticket is not yet paid for');
    }
    // Order was refunded after payment - the QR no longer admits the holder.
    // Lifecycle introduced in migration 0004 and enforced by markOrderRefunded.
    if (ticket.status === 'void') {
      throw new BadRequestException('Ticket was refunded and is no longer valid');
    }

    if (ticket.checkedInAt) {
      return {
        id: ticket.id,
        code: ticket.code,
        holderName: ticket.holderName,
        tier: ticket.tier.name,
        status: ticket.status,
        checkedInAt: ticket.checkedInAt,
        alreadyCheckedIn: true,
      };
    }

    const updated = await this.prisma.ticket.update({
      where: { id: ticket.id },
      data: { status: 'checked_in', checkedInAt: new Date() },
      include: { tier: true },
    });
    return {
      id: updated.id,
      code: updated.code,
      holderName: updated.holderName,
      tier: updated.tier.name,
      status: updated.status,
      checkedInAt: updated.checkedInAt,
      alreadyCheckedIn: false,
    };
  }

  /**
   * Manual check-in by the short human ticket code printed on the ticket, for
   * when no camera is available. Same tenancy and lifecycle rules as the QR
   * path. The code is normalized (whitespace/dashes stripped, uppercased)
   * since it is typed by hand.
   */
  async checkInByCode(orgId: string, eventId: string, rawCode: string) {
    const event = await this.prisma.event.findFirst({
      where: { id: eventId, organizationId: orgId },
      select: { id: true },
    });
    if (!event) throw new NotFoundException('Event not found');

    const code = (rawCode ?? '').replace(/[\s-]/g, '').toUpperCase();
    if (!code) throw new BadRequestException('Enter a ticket code');

    const ticket = await this.prisma.ticket.findUnique({
      where: { code },
      include: {
        tier: true,
        registration: { include: { event: { select: { id: true } } } },
      },
    });
    if (!ticket || ticket.registration.event.id !== event.id) {
      throw new NotFoundException('No ticket with that code for this event');
    }
    return this.applyCheckIn(ticket);
  }

  /**
   * Manual check-in by ticket id, selected from the attendee roster rather than
   * scanned or typed. Every registrant has a ticket row from the moment they
   * register (free tickets are 'issued' immediately), so this admits someone
   * who never received their ticket email, for instance during an email-delivery
   * outage: staff verify the person against the registration list (photo ID),
   * then check them in directly with no QR or code. Same tenancy and lifecycle
   * rules as the QR and code paths.
   */
  async checkInByTicketId(orgId: string, eventId: string, rawTicketId: string) {
    const event = await this.prisma.event.findFirst({
      where: { id: eventId, organizationId: orgId },
      select: { id: true },
    });
    if (!event) throw new NotFoundException('Event not found');

    const ticketId = (rawTicketId ?? '').trim();
    if (!ticketId) throw new BadRequestException('Select an attendee to check in');

    const ticket = await this.prisma.ticket.findUnique({
      where: { id: ticketId },
      include: {
        tier: true,
        registration: { include: { event: { select: { id: true } } } },
      },
    });
    if (!ticket || ticket.registration.event.id !== event.id) {
      throw new NotFoundException('No ticket for this event');
    }
    return this.applyCheckIn(ticket);
  }

  /**
   * Re-send ticket confirmation emails for an event's confirmed registrations.
   *
   * Recovery tool for a delivery outage (provider quota exhausted, bad token,
   * provider down). Ticket emails are fire-and-forget with no send log, so the
   * database cannot say who did or did not receive theirs; the operator instead
   * supplies `since` (the moment delivery broke, e.g. the last successful send
   * in the provider's activity log) and we re-send to every confirmed
   * registration created from then on. Re-sending someone their own ticket is
   * harmless, so erring wide is safe. Only tickets that admit (issued or
   * checked_in) are included; unpaid or voided ones are never emailed.
   *
   * `dryRun` defaults to TRUE: the call reports how many would be sent without
   * sending anything. Pass `dryRun: false` explicitly to send. Failures are
   * collected per registration rather than aborting the batch.
   */
  async resendTicketConfirmations(
    orgId: string,
    eventId: string,
    opts: { since?: string; dryRun?: boolean },
  ) {
    const event = await this.prisma.event.findFirst({
      where: { id: eventId, organizationId: orgId },
      select: {
        id: true,
        title: true,
        code: true,
        startAt: true,
        endAt: true,
        timezone: true,
        venueName: true,
        venueAddress: true,
        joinUrl: true,
      },
    });
    if (!event) throw new NotFoundException('Event not found');

    const dryRun = opts.dryRun !== false;
    let since: Date | undefined;
    if (opts.since) {
      since = new Date(opts.since);
      if (Number.isNaN(since.getTime())) {
        throw new BadRequestException('since must be an ISO-8601 date-time');
      }
    }

    const rows = await this.prisma.registration.findMany({
      where: {
        eventId: event.id,
        status: 'confirmed',
        // Door guests were never emailed a ticket, so a resend skips them.
        source: 'online',
        ...(since ? { createdAt: { gte: since } } : {}),
      },
      include: {
        user: { select: { email: true } },
        tickets: {
          where: { status: { in: ['issued', 'checked_in'] } },
          include: { tier: { select: { name: true } } },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    const targets = rows.filter((r) => r.tickets.length > 0);
    const appUrl = this.cfg.get<string>('APP_URL') ?? 'http://localhost:3000';
    const eventDateLine = formatDateRange(event.startAt, event.endAt, event.timezone);

    let sent = 0;
    const failures: Array<{ registrationId: string; email: string; error: string }> = [];

    if (!dryRun && targets.length > 0 && this.guard) {
      // A real resend fans out to every attendee: at most three a day per
      // event, and never while the outbound kill switch is on.
      if (this.guard.disabled) {
        throw new OutboundLimitError('Sending is paused on Orkora right now. Please try again later.');
      }
      const ok = await this.guard.withinKeys('resend_confirmations', [
        { name: 'event', value: event.id, limit: RESEND_CONFIRMATIONS_PER_EVENT_PER_DAY, windowSeconds: 86_400 },
        { name: 'org', value: orgId, limit: RESEND_CONFIRMATIONS_PER_ORG_PER_DAY, windowSeconds: 86_400 },
      ]);
      if (!ok) {
        throw new OutboundLimitError('Confirmations have already been resent the maximum number of times today. Please try again tomorrow.');
      }
    }

    if (!dryRun) {
      for (const r of targets) {
        // Each resent email counts against the global budget and a per-inbox
        // daily cap, like any other ticket email.
        if (this.guard) {
          const ok = await this.guard.allow('resend_confirmations', [
            { name: 'email', value: emailCapKey(r.user.email), limit: 3, windowSeconds: 86_400 },
          ]);
          if (!ok) {
            failures.push({ registrationId: r.id, email: r.user.email, error: 'Skipped: sending limit reached' });
            continue;
          }
        }
        try {
          await this.notifications.sendTicketConfirmationEmail(r.user.email, {
            eventTitle: event.title,
            eventDateLine,
            eventCode: event.code,
            venue: {
              name: event.venueName,
              address: event.venueAddress,
              joinUrl: event.joinUrl,
            },
            tickets: r.tickets.map((t) => ({
              code: t.code,
              holderName: t.holderName,
              tierName: t.tier.name,
              ticketUrl: `${appUrl}/t/${t.code}`,
            })),
          });
          sent += 1;
        } catch (err) {
          failures.push({
            registrationId: r.id,
            email: r.user.email,
            error: (err as Error).message,
          });
        }
      }
    }

    return {
      dryRun,
      since: since?.toISOString() ?? null,
      matched: targets.length,
      sent,
      failed: failures.length,
      failures,
    };
  }

  async getCheckinStats(orgId: string, eventId: string) {
    const event = await this.prisma.event.findFirst({
      where: { id: eventId, organizationId: orgId },
      select: { id: true },
    });
    if (!event) throw new NotFoundException('Event not found');
    const [issued, checkedIn, tiers, perTier] = await Promise.all([
      this.prisma.ticket.count({
        where: { registration: { eventId }, status: { in: ['issued', 'checked_in'] } },
      }),
      this.prisma.ticket.count({
        where: { registration: { eventId }, status: 'checked_in' },
      }),
      // Tier names for the breakdown, ordered as they appear on the event.
      this.prisma.ticketTier.findMany({
        where: { eventId },
        select: { id: true, name: true },
        orderBy: { position: 'asc' },
      }),
      // Ticket counts grouped by (tier, status) so we can split issued vs in.
      this.prisma.ticket.groupBy({
        by: ['tierId', 'status'],
        where: { registration: { eventId }, status: { in: ['issued', 'checked_in'] } },
        _count: { _all: true },
      }),
    ]);

    // Fold the grouped rows into per-tier { issued (total admittable), checkedIn }.
    const byTier = new Map<string, { issued: number; checkedIn: number }>();
    for (const row of perTier) {
      const cur = byTier.get(row.tierId) ?? { issued: 0, checkedIn: 0 };
      const n = row._count._all;
      cur.issued += n; // both 'issued' and 'checked_in' count toward the total
      if (row.status === 'checked_in') cur.checkedIn += n;
      byTier.set(row.tierId, cur);
    }
    const tierBreakdown = tiers
      .map((t) => ({
        tierId: t.id,
        name: t.name,
        issued: byTier.get(t.id)?.issued ?? 0,
        checkedIn: byTier.get(t.id)?.checkedIn ?? 0,
      }))
      .filter((t) => t.issued > 0);

    return { issued, checkedIn, tiers: tierBreakdown };
  }

  /**
   * Undo the most recent check-in for a ticket (mis-scan recovery). Reverts a
   * checked_in ticket back to issued and clears the timestamp. Only valid on a
   * currently checked-in ticket; tenancy and event ownership are enforced.
   */
  async undoCheckIn(orgId: string, eventId: string, ticketId: string) {
    const event = await this.prisma.event.findFirst({
      where: { id: eventId, organizationId: orgId },
      select: { id: true },
    });
    if (!event) throw new NotFoundException('Event not found');

    const ticket = await this.prisma.ticket.findUnique({
      where: { id: ticketId },
      include: {
        tier: true,
        registration: { include: { event: { select: { id: true } } } },
      },
    });
    if (!ticket || ticket.registration.event.id !== event.id) {
      throw new NotFoundException('Ticket not found');
    }
    if (ticket.status !== 'checked_in') {
      throw new BadRequestException('This ticket is not checked in');
    }

    const updated = await this.prisma.ticket.update({
      where: { id: ticket.id },
      data: { status: 'issued', checkedInAt: null },
      include: { tier: true },
    });
    return {
      id: updated.id,
      code: updated.code,
      holderName: updated.holderName,
      tier: updated.tier.name,
      status: updated.status,
      checkedInAt: updated.checkedInAt,
      undone: true,
    };
  }

  /**
   * The name to display for an attendee. The ticket holder name is the name the
   * person actually typed at registration ("Jason Cole"), so it wins. We only
   * fall back to the account's full name (which the passwordless login seeds
   * from the email local-part like "jason.cole"), and finally to the email
   * local-part, when no holder name is available.
   */
  private displayAttendeeName(
    holderName: string | null | undefined,
    accountName: string | null | undefined,
    email: string,
  ): string {
    const holder = holderName?.trim();
    if (holder) return holder;
    const account = accountName?.trim();
    if (account) return account;
    return email.split('@')[0] ?? email;
  }

  /**
   * Org-wide registrations list. Identical shape to listForOrgEvent but
   * spans every event the org owns. Filters: status, q (name/email),
   * eventId. Pagination via take/skip; capped at 200 per page.
   */
  async listForOrg(
    orgId: string,
    query: { status?: string; q?: string; eventId?: string; take?: number; skip?: number },
  ) {
    const take = Math.min(Math.max(query.take ?? 100, 1), 200);
    const skip = Math.max(query.skip ?? 0, 0);

    const where: Prisma.RegistrationWhereInput = {
      event: { organizationId: orgId },
    };
    if (query.eventId) where.eventId = query.eventId;
    if (query.status) where.status = query.status;
    if (query.q) {
      where.OR = [
        { user: { email: { contains: query.q, mode: 'insensitive' } } },
        { user: { fullName: { contains: query.q, mode: 'insensitive' } } },
        // Also match the name typed at registration (ticket holder name).
        { tickets: { some: { holderName: { contains: query.q, mode: 'insensitive' } } } },
      ];
    }

    const [rows, total] = await this.prisma.$transaction([
      this.prisma.registration.findMany({
        where,
        include: {
          user: true,
          tickets: { include: { tier: true } },
          event: { select: { id: true, title: true, code: true } },
        },
        orderBy: { createdAt: 'desc' },
        take,
        skip,
      }),
      this.prisma.registration.count({ where }),
    ]);

    return {
      total,
      take,
      skip,
      rows: rows.map((r) => ({
        id: r.id,
        status: r.status,
        createdAt: r.createdAt,
        user: {
          id: r.user.id,
          fullName: this.displayAttendeeName(
            r.tickets.find((t) => t.holderName?.trim())?.holderName,
            r.user.fullName,
            r.user.email,
          ),
          email: visibleEmail(r.user.email),
          phone: r.user.phone ?? null,
          avatarUrl: r.user.avatarUrl,
        },
        source: r.source,
        doorLocation: r.doorLocation ?? null,
        event: r.event,
        tickets: r.tickets.map((t) => ({
          id: t.id,
          code: t.code,
          holderName: t.holderName,
          holderEmail: visibleEmail(t.holderEmail),
          status: t.status,
          tier: { id: t.tierId, name: t.tier.name },
        })),
      })),
    };
  }

  /**
   * Unique attendee rollup across an org. Groups registrations by user,
   * computes events attended, ticket counts, and total spent (paid orders only).
   * Capped at 500 per page; UI paginates.
   */
  async attendeesForOrg(
    orgId: string,
    query: { q?: string; sort?: 'name' | 'events' | 'spent'; take?: number; skip?: number },
  ) {
    const take = Math.min(Math.max(query.take ?? 100, 1), 500);
    const skip = Math.max(query.skip ?? 0, 0);
    const sort = query.sort ?? 'events';

    const orderBy =
      sort === 'name'
        ? `lower(u.full_name) asc`
        : sort === 'spent'
          ? `total_spent_minor desc`
          : `events_attended desc`;

    const search = query.q ? `%${query.q.toLowerCase()}%` : null;

    const rows = await this.prisma.$queryRawUnsafe<
      Array<{
        user_id: string;
        full_name: string;
        email: string;
        avatar_url: string | null;
        events_attended: bigint;
        ticket_count: bigint;
        total_spent_minor: bigint;
        primary_currency: string | null;
        last_registered_at: Date;
      }>
    >(
      `with attendee_events as (
         select r.user_id, r.event_id
         from registrations r
         join events e on e.id = r.event_id
         where e.organization_id = $1::uuid
         group by r.user_id, r.event_id
       ),
       attendee_orders as (
         select o.user_id, o.event_id, o.total_minor, o.currency
         from orders o
         join events e on e.id = o.event_id
         where e.organization_id = $1::uuid and o.status = 'paid'
       ),
       attendee_tickets as (
         select r.user_id, count(t.id) as ticket_count
         from registrations r
         join events e on e.id = r.event_id
         left join tickets t on t.registration_id = r.id
         where e.organization_id = $1::uuid
         group by r.user_id
       )
       select u.id as user_id,
              u.full_name,
              u.email,
              u.avatar_url,
              count(distinct ae.event_id)::bigint as events_attended,
              coalesce(at.ticket_count, 0)::bigint as ticket_count,
              coalesce(sum(ao.total_minor), 0)::bigint as total_spent_minor,
              (select currency from attendee_orders ao2
                 where ao2.user_id = u.id
                 group by currency
                 order by sum(total_minor) desc
                 limit 1) as primary_currency,
              max(r.created_at) as last_registered_at
       from users u
       join registrations r on r.user_id = u.id
       join events e on e.id = r.event_id and e.organization_id = $1::uuid
       left join attendee_events ae on ae.user_id = u.id
       left join attendee_orders ao on ao.user_id = u.id
       left join attendee_tickets at on at.user_id = u.id
       where ($2::text is null
              or lower(u.full_name) like $2
              or lower(u.email) like $2)
       group by u.id, u.full_name, u.email, u.avatar_url, at.ticket_count
       order by ${orderBy}
       limit $3 offset $4`,
      orgId,
      search,
      take,
      skip,
    );

    const totalRow = await this.prisma.$queryRawUnsafe<Array<{ count: bigint }>>(
      `select count(distinct u.id)::bigint as count
       from users u
       join registrations r on r.user_id = u.id
       join events e on e.id = r.event_id and e.organization_id = $1::uuid
       where ($2::text is null
              or lower(u.full_name) like $2
              or lower(u.email) like $2)`,
      orgId,
      search,
    );

    // The account name is often the email local-part; the name people actually
    // typed at registration lives on their tickets. Fetch the most recent
    // holder name per user on this page so the list shows the real name. Uses
    // the Prisma query builder (not raw SQL) so the userId list binds safely.
    const userIds = rows.map((r) => r.user_id);
    const holderByUser = new Map<string, string>();
    if (userIds.length > 0) {
      const holderTickets = await this.prisma.ticket.findMany({
        where: {
          holderName: { not: '' },
          registration: {
            userId: { in: userIds },
            event: { organizationId: orgId },
          },
        },
        select: {
          holderName: true,
          registration: { select: { userId: true } },
        },
        orderBy: { issuedAt: 'desc' },
      });
      // orderBy issuedAt desc means the first row seen per user is the most
      // recent; keep that one.
      for (const t of holderTickets) {
        const uid = t.registration.userId;
        if (!holderByUser.has(uid) && t.holderName?.trim()) {
          holderByUser.set(uid, t.holderName);
        }
      }
    }

    return {
      total: Number(totalRow[0]?.count ?? 0),
      take,
      skip,
      rows: rows.map((r) => ({
        userId: r.user_id,
        fullName: this.displayAttendeeName(
          holderByUser.get(r.user_id),
          r.full_name,
          r.email,
        ),
        email: visibleEmail(r.email),
        avatarUrl: r.avatar_url,
        eventsAttended: Number(r.events_attended),
        ticketCount: Number(r.ticket_count),
        totalSpentMinor: Number(r.total_spent_minor),
        primaryCurrency: r.primary_currency,
        lastRegisteredAt: r.last_registered_at?.toISOString() ?? null,
      })),
    };
  }

  /**
   * Attendee detail for the org-wide drilldown. Returns the user record plus
   * every registration (with event + tier) they have inside this org.
   */
  async attendeeDetailForOrg(orgId: string, userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        fullName: true,
        email: true,
        phone: true,
        avatarUrl: true,
        createdAt: true,
      },
    });
    if (!user) throw new NotFoundException('User not found');

    const registrations = await this.prisma.registration.findMany({
      where: { userId, event: { organizationId: orgId } },
      include: {
        event: { select: { id: true, title: true, code: true, startAt: true } },
        tickets: { include: { tier: { select: { name: true } } } },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (registrations.length === 0) {
      // Tenancy: this user has nothing in this org. Don't leak that they exist
      // somewhere else. Fail the same way as a non-existent user.
      throw new NotFoundException('User not found');
    }

    const orders = await this.prisma.order.findMany({
      where: { userId, event: { organizationId: orgId } },
      select: {
        id: true,
        status: true,
        currency: true,
        totalMinor: true,
        provider: true,
        createdAt: true,
        paidAt: true,
        refundInitiatedAt: true,
        eventId: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    const totalSpentByCurrency: Record<string, number> = {};
    for (const o of orders.filter((x) => x.status === 'paid')) {
      totalSpentByCurrency[o.currency] =
        (totalSpentByCurrency[o.currency] ?? 0) + Number(o.totalMinor);
    }

    // Prefer the name typed at registration (ticket holder name) over the
    // email-derived account name.
    const holderName = registrations
      .flatMap((r) => r.tickets)
      .map((t) => t.holderName)
      .find((n) => n?.trim());
    const displayUser = {
      ...user,
      fullName: this.displayAttendeeName(holderName, user.fullName, user.email),
      email: visibleEmail(user.email),
    };

    return {
      user: displayUser,
      stats: {
        eventsAttended: new Set(registrations.map((r) => r.eventId)).size,
        ticketCount: registrations.reduce((s, r) => s + r.tickets.length, 0),
        totalSpentByCurrency,
      },
      registrations: registrations.map((r) => ({
        id: r.id,
        status: r.status,
        createdAt: r.createdAt.toISOString(),
        event: {
          ...r.event,
          startAt: r.event.startAt?.toISOString() ?? null,
        },
        tickets: r.tickets.map((t) => ({
          id: t.id,
          code: t.code,
          status: t.status,
          tier: t.tier.name,
        })),
      })),
      orders: orders.map((o) => ({
        ...o,
        totalMinor: Number(o.totalMinor),
        createdAt: o.createdAt.toISOString(),
        paidAt: o.paidAt?.toISOString() ?? null,
        refundInitiatedAt: o.refundInitiatedAt?.toISOString() ?? null,
      })),
    };
  }

  /**
   * Per-event registrations list. Powers the per-event registrations page.
   */
  async listForOrgEvent(
    orgId: string,
    eventId: string,
    query: { status?: string; q?: string; vip?: string },
  ) {
    const event = await this.prisma.event.findFirst({
      where: { id: eventId, organizationId: orgId },
      select: { id: true, registrationFields: true },
    });
    if (!event) throw new NotFoundException('Event not found');

    const where: Prisma.RegistrationWhereInput = { eventId };
    if (query.vip === 'true') where.isVip = true;
    if (query.status) where.status = query.status;
    if (query.q) {
      where.OR = [
        { user: { email: { contains: query.q, mode: 'insensitive' } } },
        { user: { fullName: { contains: query.q, mode: 'insensitive' } } },
        // Also match the name typed at registration (ticket holder name).
        { tickets: { some: { holderName: { contains: query.q, mode: 'insensitive' } } } },
      ];
    }

    const rows = await this.prisma.registration.findMany({
      where,
      include: {
        user: true,
        tickets: { include: { tier: true } },
      },
      orderBy: { createdAt: 'desc' },
      // This list is the door roster, the header counts, and the CSV export, so
      // it must hold every registration. It used to stop at 200, which silently
      // hid the oldest registrants once an event passed 200 (WMXKED showed
      // "200 registrations" against 267 live tickets). The ceiling now only
      // guards against a runaway query; no real event approaches it.
      take: ROSTER_MAX_ROWS,
    });

    const mapped = rows.map((r) => ({
      id: r.id,
      status: r.status,
      isVip: r.isVip,
      createdAt: r.createdAt,
      // Where the guest came from: 'online' or 'door', and for door guests the
      // location they were registered at.
      source: r.source,
      doorLocation: r.doorLocation ?? null,
      user: {
        id: r.user.id,
        fullName: this.displayAttendeeName(
          r.tickets.find((t) => t.holderName?.trim())?.holderName,
          r.user.fullName,
          r.user.email,
        ),
        // Door guests who gave no email carry a placeholder address; show blank.
        email: visibleEmail(r.user.email),
        phone: r.user.phone ?? null,
        avatarUrl: r.user.avatarUrl,
      },
      tickets: r.tickets.map((t) => ({
        id: t.id,
        code: t.code,
        holderName: t.holderName,
        holderEmail: visibleEmail(t.holderEmail),
        status: t.status,
        tier: { id: t.tierId, name: t.tier.name },
      })),
      // Answers to the event's custom questions, keyed by field id.
      responses: (r.formResponses ?? {}) as Record<string, unknown>,
    }));

    // Return the field definitions alongside the rows so the dashboard can
    // label answers and build export columns.
    return { registrationFields: event.registrationFields, rows: mapped };
  }

  // --- helpers ---

  /**
   * Upsert by email. New users come from anonymous registrations; existing
   * users keep their account, with a light backfill of the phone field if
   * absent. We never overwrite an existing fullName.
   */
  private async upsertUserByEmail(email: string, fullName: string, phone?: string) {
    const normalized = email.trim().toLowerCase();
    const provided = fullName.trim();
    const existing = await this.prisma.user.findUnique({ where: { email: normalized } });
    if (existing) {
      // Backfill / correct the display name. A user row can be created with an
      // email-derived placeholder name (e.g. by the passwordless magic-link
      // login, which sets fullName = the email local-part like "codehub.expo").
      // When the person later registers for an event and gives their real name
      // ("Femi Johnson"), we adopt it so dashboards and attendee lists show a
      // human name instead of the email prefix. We only overwrite when the
      // existing name is missing or still looks auto-derived (equals the email
      // local-part), so we never clobber a name the user set deliberately.
      const emailLocalPart = normalized.split('@')[0] ?? '';
      const existingLooksDerived =
        !existing.fullName?.trim() ||
        existing.fullName.trim().toLowerCase() === emailLocalPart.toLowerCase();
      const data: { phone?: string; fullName?: string } = {};
      if (!existing.phone && phone) data.phone = phone;
      if (provided && existingLooksDerived && provided.toLowerCase() !== emailLocalPart.toLowerCase()) {
        data.fullName = provided;
      }
      if (Object.keys(data).length > 0) {
        return this.prisma.user.update({ where: { id: existing.id }, data });
      }
      return existing;
    }
    return this.prisma.user.create({
      data: {
        email: normalized,
        fullName: provided,
        phone,
        emailVerified: false,
        locale: 'en-NG',
      },
    });
  }

  /**
   * Shape a freshly issued ticket for the registration response. Wraps the
   * QR token so the mobile app can render the code immediately.
   */
  private shapeTicket(
    ticket: { id: string; code: string; holderName: string; holderEmail: string; status: string },
    tierName: string,
    eventId: string,
  ) {
    const qrToken = this.signer.sign({ t: ticket.id, e: eventId });
    return {
      id: ticket.id,
      code: ticket.code,
      holderName: ticket.holderName,
      holderEmail: ticket.holderEmail,
      status: ticket.status,
      tierName,
      qrToken,
    };
  }

  /**
   * Map a persisted ticket (with `tier` and `registration.event` included) to
   * the public-facing shape consumed by the ticket page and the "my tickets"
   * list. Includes a fresh QR token and the event timezone so the client can
   * render times in the event's local zone.
   */
  private publicTicket(ticket: {
    id: string;
    code: string;
    holderName: string;
    holderEmail: string;
    status: string;
    issuedAt: Date;
    checkedInAt: Date | null;
    tier: { id: string; name: string };
    registration: {
      id: string;
      event: {
        id: string;
        title: string;
        code: string;
        kind: string;
        startAt: Date;
        endAt: Date;
        bannerUrl: string | null;
        timezone: string;
        venueName: string | null;
        venueAddress: string | null;
        joinUrl: string | null;
      };
    };
  }) {
    const event = ticket.registration.event;
    return {
      id: ticket.id,
      code: ticket.code,
      holderName: ticket.holderName,
      holderEmail: ticket.holderEmail,
      status: ticket.status,
      issuedAt: ticket.issuedAt.toISOString(),
      checkedInAt: ticket.checkedInAt?.toISOString() ?? null,
      tier: { id: ticket.tier.id, name: ticket.tier.name },
      event: {
        id: event.id,
        title: event.title,
        code: event.code,
        kind: event.kind,
        startAt: event.startAt.toISOString(),
        endAt: event.endAt.toISOString(),
        bannerUrl: event.bannerUrl,
        timezone: event.timezone,
        // The ticket is the credential, so the venue and join link are always
        // shown here even when the event page hides them (locationOnTicketOnly).
        venueName: event.venueName,
        venueAddress: event.venueAddress,
        joinUrl: event.joinUrl,
      },
      registrationId: ticket.registration.id,
      qrToken: this.signer.sign({ t: ticket.id, e: event.id }),
    };
  }
}
