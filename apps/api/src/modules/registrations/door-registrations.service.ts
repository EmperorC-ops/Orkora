import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma/prisma.service';
import { validateDisplayText } from '../../common/outbound/text-safety';
import {
  RegistrationFormSchema,
  validateResponsesAgainstFields,
} from '../../common/registration-fields';
import {
  generateDoorTicketCode,
  makePlaceholderEmail,
  normalizeLocations,
  normalizePhone,
  parseDoorLocations,
  phoneLookupVariants,
  resolveLocation,
  visibleEmail,
} from '../../common/door-registration';
import type { DoorConfigDto, DoorRegisterDto } from './dto/door-registration.dto';

/** What the API tells staff about the earlier registration on a duplicate. */
export interface ExistingDoorRegistration {
  fullName: string;
  location: string | null;
  registeredAt: string;
  ticketCode: string | null;
}

/**
 * Door registration: staff register guests at the point of entry, one tap, no
 * ticket and no email step for the guest. Each guest becomes an ordinary
 * registration (so rosters, exports and campaigns see them) tagged
 * source='door', with the location and the staff member recorded, and a ticket
 * that is already checked in (registering someone at the door is their
 * arrival).
 *
 * This is deliberately a separate service. Nothing here changes how public
 * registration, payments or QR check-in behave.
 */
@Injectable()
export class DoorRegistrationsService {
  private readonly logger = new Logger(DoorRegistrationsService.name);

  constructor(private readonly prisma: PrismaService) {}

  // ---------------------------------------------------------------------
  // Event access
  // ---------------------------------------------------------------------

  private async loadEvent(orgId: string, eventId: string) {
    const event = await this.prisma.event.findFirst({
      where: { id: eventId, organizationId: orgId },
      select: {
        id: true,
        status: true,
        registrationFields: true,
        registrationMode: true,
        doorLocations: true,
        organization: { select: { status: true } },
      },
    });
    if (!event) throw new NotFoundException('Event not found');
    return event;
  }

  // ---------------------------------------------------------------------
  // Register a guest at the door
  // ---------------------------------------------------------------------

  async register(orgId: string, eventId: string, actorUserId: string, dto: DoorRegisterDto) {
    const event = await this.loadEvent(orgId, eventId);
    if (event.organization.status === 'suspended') {
      throw new BadRequestException('Registration is closed for this event');
    }
    if (event.status !== 'published') {
      throw new BadRequestException('Publish this event before registering people at the door.');
    }

    const name = String(dto.fullName ?? '').trim().replace(/\s+/g, ' ');
    if (!name) throw new BadRequestException('Enter the guest name.');
    const nameProblem = validateDisplayText(name, 'person');
    if (nameProblem) throw new BadRequestException(nameProblem);

    const email = dto.email?.trim() ? dto.email.trim().toLowerCase() : undefined;
    const phoneRaw = dto.phone?.trim();
    let phoneKey: string | null = null;
    if (phoneRaw) {
      phoneKey = normalizePhone(phoneRaw);
      if (!phoneKey) {
        throw new BadRequestException(
          'That phone number does not look right. Use the 11 digits, like 0803 123 4567, or start with + and the country code.',
        );
      }
    }
    if (!phoneKey && !email) {
      throw new BadRequestException(
        'Enter a phone number or an email address, so we can follow up with this guest.',
      );
    }

    const configured = parseDoorLocations(event.doorLocations);
    const location = resolveLocation(dto.location, configured);
    if (!location) {
      throw new BadRequestException(
        configured.length > 0 ? 'Choose one of the event locations.' : 'Enter the location.',
      );
    }

    // Answers to the event's own registration questions, enforced exactly as on
    // the public form (required answers, allowed options, unknown keys dropped).
    const parsedFields = RegistrationFormSchema.safeParse(event.registrationFields);
    const fields = parsedFields.success ? parsedFields.data : [];
    const answers = validateResponsesAgainstFields(fields, dto.formResponses ?? {});
    if (!answers.ok) {
      throw new BadRequestException({
        message: 'Some answers need attention',
        errors: answers.errors,
      });
    }
    const cleaned = answers.cleaned as unknown as Prisma.InputJsonValue;

    // A retry of a request that already succeeded (dropped connection) returns
    // the original result, not an error and not a second registration.
    if (dto.requestId) {
      const replay = await this.findByRequestId(event.id, dto.requestId);
      if (replay) return replay;
    }

    // Same household already registered (any location, door or online).
    if (phoneKey) {
      const dup = await this.findExistingByPhone(event.id, phoneKey);
      if (dup) throw this.alreadyRegistered(dup);
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        // The guest's user row: a real account when an email was given,
        // otherwise a placeholder that can never receive mail.
        let user: { id: string; email: string };
        if (email) {
          const found = await tx.user.findUnique({ where: { email } });
          if (found) {
            user = found;
            if (!found.phone && phoneKey) {
              await tx.user.update({ where: { id: found.id }, data: { phone: phoneKey } });
            }
          } else {
            user = await tx.user.create({
              data: {
                email,
                fullName: name,
                phone: phoneKey ?? undefined,
                emailVerified: false,
                locale: 'en-NG',
              },
            });
          }
        } else {
          user = await tx.user.create({
            data: {
              email: makePlaceholderEmail(),
              fullName: name,
              phone: phoneKey ?? undefined,
              emailVerified: false,
              locale: 'en-NG',
            },
          });
        }

        // This person may already hold a registration (they signed up online
        // before the event went door-only). A live one is a duplicate; a
        // cancelled one is brought back.
        const prior = await tx.registration.findUnique({
          where: { eventId_userId: { eventId: event.id, userId: user.id } },
          include: { tickets: { orderBy: { issuedAt: 'asc' }, take: 1 } },
        });
        if (prior && prior.status !== 'cancelled') {
          throw this.alreadyRegistered({
            fullName: prior.tickets[0]?.holderName ?? name,
            location: prior.doorLocation ?? null,
            registeredAt: prior.createdAt.toISOString(),
            ticketCode: prior.tickets[0]?.code ?? null,
          });
        }

        // The free ticket type. Door registration is attendance, not a sale, so
        // sale windows are ignored; the type's capacity is still enforced.
        const tiers = await tx.ticketTier.findMany({
          where: { eventId: event.id, priceMinor: 0n },
          orderBy: { position: 'asc' },
          take: 1,
        });
        const tier = tiers[0];
        if (!tier) {
          throw new BadRequestException(
            'This event has no free ticket type. Add one before registering people at the door.',
          );
        }
        const locked = await tx.$queryRawUnsafe<
          Array<{ quantity_total: number | null; quantity_sold: number }>
        >(
          'select quantity_total, quantity_sold from ticket_tiers where id = $1::uuid for update',
          tier.id,
        );
        const row = locked[0];
        if (!row) throw new NotFoundException('Ticket type not found');
        const remaining =
          row.quantity_total === null ? Infinity : row.quantity_total - row.quantity_sold;
        if (remaining < 1) {
          throw new ConflictException('This event has reached its registration limit.');
        }

        const data = {
          status: 'confirmed',
          formResponses: cleaned,
          source: 'door',
          doorLocation: location,
          registeredById: actorUserId,
          doorPhoneKey: phoneKey,
          doorRequestId: dto.requestId ?? null,
        };
        const registration = prior
          ? await tx.registration.update({ where: { id: prior.id }, data })
          : await tx.registration.create({
              data: { eventId: event.id, userId: user.id, ...data },
            });

        await tx.ticketTier.update({
          where: { id: tier.id },
          data: { quantitySold: { increment: 1 } },
        });

        const now = new Date();
        const ticket = await tx.ticket.create({
          data: {
            registrationId: registration.id,
            tierId: tier.id,
            orderId: null,
            code: generateDoorTicketCode(),
            holderName: name,
            holderEmail: email ?? user.email,
            status: 'checked_in',
            checkedInAt: now,
          },
        });

        return {
          registrationId: registration.id,
          ticketId: ticket.id,
          code: ticket.code,
          fullName: name,
          phone: phoneKey,
          hasEmail: Boolean(email),
          location,
          checkedInAt: now.toISOString(),
          replayed: false,
        };
      });
    } catch (err) {
      // Two devices raced past the checks above and one lost on the unique
      // index. Answer as if the check had caught it.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        if (dto.requestId) {
          const replay = await this.findByRequestId(event.id, dto.requestId);
          if (replay) return replay;
        }
        if (phoneKey) {
          const dup = await this.findExistingByPhone(event.id, phoneKey);
          if (dup) throw this.alreadyRegistered(dup);
        }
        this.logger.warn({ eventId: event.id }, 'Door registration hit a unique constraint');
        throw new ConflictException('This guest looks already registered.');
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------------
  // Duplicate and replay lookups
  // ---------------------------------------------------------------------

  private alreadyRegistered(existing: ExistingDoorRegistration) {
    return new ConflictException({
      message: 'This guest is already registered.',
      code: 'ALREADY_REGISTERED',
      existing,
    });
  }

  private async findByRequestId(eventId: string, requestId: string) {
    const reg = await this.prisma.registration.findFirst({
      where: { eventId, doorRequestId: requestId },
      include: {
        user: { select: { email: true } },
        tickets: { orderBy: { issuedAt: 'asc' }, take: 1 },
      },
    });
    if (!reg) return null;
    const t = reg.tickets[0];
    return {
      registrationId: reg.id,
      ticketId: t?.id ?? null,
      code: t?.code ?? null,
      fullName: t?.holderName ?? '',
      phone: reg.doorPhoneKey ?? null,
      hasEmail: visibleEmail(reg.user.email) !== '',
      location: reg.doorLocation ?? null,
      checkedInAt: (t?.checkedInAt ?? reg.createdAt).toISOString(),
      replayed: true,
    };
  }

  /**
   * Is this household already registered for the event? Checks the door
   * duplicate key first, then any other registration whose user holds the same
   * number (people who registered online before the event went door-only).
   */
  private async findExistingByPhone(
    eventId: string,
    phoneKey: string,
  ): Promise<ExistingDoorRegistration | null> {
    const byKey = await this.prisma.registration.findFirst({
      where: { eventId, doorPhoneKey: phoneKey, status: { not: 'cancelled' } },
      include: { tickets: { orderBy: { issuedAt: 'asc' }, take: 1 }, user: { select: { fullName: true } } },
    });
    if (byKey) {
      return {
        fullName: byKey.tickets[0]?.holderName ?? byKey.user.fullName,
        location: byKey.doorLocation ?? null,
        registeredAt: byKey.createdAt.toISOString(),
        ticketCode: byKey.tickets[0]?.code ?? null,
      };
    }

    const rows = await this.prisma.$queryRawUnsafe<
      Array<{
        full_name: string;
        created_at: Date;
        door_location: string | null;
        code: string | null;
      }>
    >(
      `select u.full_name, r.created_at, r.door_location,
              (select t.code from tickets t where t.registration_id = r.id order by t.issued_at asc limit 1) as code
         from registrations r
         join users u on u.id = r.user_id
        where r.event_id = $1::uuid
          and r.status <> 'cancelled'
          and regexp_replace(coalesce(u.phone, ''), '[^0-9+]', '', 'g') = any($2::text[])
        order by r.created_at asc
        limit 1`,
      eventId,
      phoneLookupVariants(phoneKey),
    );
    const hit = rows[0];
    if (!hit) return null;
    return {
      fullName: hit.full_name,
      location: hit.door_location,
      registeredAt: new Date(hit.created_at).toISOString(),
      ticketCode: hit.code,
    };
  }

  // ---------------------------------------------------------------------
  // Reads for the door screen and the organizer
  // ---------------------------------------------------------------------

  /** Counts for the door screen header and the organizer: total, per location. */
  async summary(orgId: string, eventId: string) {
    const event = await this.loadEvent(orgId, eventId);
    const [groups, tiers] = await Promise.all([
      this.prisma.registration.groupBy({
        by: ['source', 'doorLocation'],
        where: { eventId: event.id, status: { not: 'cancelled' } },
        _count: { _all: true },
      }),
      this.prisma.ticketTier.findMany({
        where: { eventId: event.id },
        select: { quantityTotal: true, quantitySold: true },
      }),
    ]);

    let door = 0;
    let online = 0;
    const byLocation = new Map<string, number>();
    for (const g of groups) {
      const n = g._count._all;
      if (g.source === 'door') {
        door += n;
        const key = g.doorLocation ?? 'Unspecified';
        byLocation.set(key, (byLocation.get(key) ?? 0) + n);
      } else {
        online += n;
      }
    }
    // Configured locations always appear, even with no one registered yet.
    const configured = parseDoorLocations(event.doorLocations);
    for (const c of configured) if (!byLocation.has(c)) byLocation.set(c, 0);

    const capacityTotal = tiers.some((t) => t.quantityTotal === null)
      ? null
      : tiers.reduce((sum, t) => sum + (t.quantityTotal ?? 0), 0);
    const sold = tiers.reduce((sum, t) => sum + t.quantitySold, 0);

    return {
      registrationMode: event.registrationMode,
      locations: configured,
      total: door + online,
      door,
      online,
      capacity: { total: capacityTotal, used: sold },
      byLocation: [...byLocation.entries()]
        .map(([location, count]) => ({ location, count }))
        .sort((a, b) => b.count - a.count || a.location.localeCompare(b.location)),
    };
  }

  /** The latest door registrations, newest first, for the door screen list. */
  async recent(orgId: string, eventId: string, query: { location?: string; limit?: number }) {
    const event = await this.loadEvent(orgId, eventId);
    const take = Math.min(Math.max(Number(query.limit) || 25, 1), 100);
    const rows = await this.prisma.registration.findMany({
      where: {
        eventId: event.id,
        source: 'door',
        status: { not: 'cancelled' },
        ...(query.location ? { doorLocation: query.location } : {}),
      },
      include: {
        user: { select: { fullName: true, email: true, phone: true } },
        tickets: { orderBy: { issuedAt: 'asc' }, take: 1 },
      },
      orderBy: { createdAt: 'desc' },
      take,
    });
    return {
      rows: rows.map((r) => ({
        id: r.id,
        fullName: r.tickets[0]?.holderName || r.user.fullName,
        phone: r.user.phone ?? null,
        email: visibleEmail(r.user.email),
        location: r.doorLocation ?? null,
        ticketCode: r.tickets[0]?.code ?? null,
        registeredAt: r.createdAt.toISOString(),
      })),
    };
  }

  // ---------------------------------------------------------------------
  // Undo a mistaken entry
  // ---------------------------------------------------------------------

  /**
   * Cancel a door registration entered by mistake (wrong person, wrong number).
   * Frees the phone number so the guest can be registered again correctly, and
   * gives the seat back. Online registrations cannot be cancelled here.
   */
  async cancel(orgId: string, eventId: string, registrationId: string) {
    const event = await this.loadEvent(orgId, eventId);
    const reg = await this.prisma.registration.findFirst({
      where: { id: registrationId, eventId: event.id, source: 'door' },
      include: { tickets: true },
    });
    if (!reg) throw new NotFoundException('Door registration not found');
    if (reg.status === 'cancelled') return { ok: true, alreadyCancelled: true };

    await this.prisma.$transaction(async (tx) => {
      await tx.registration.update({
        where: { id: reg.id },
        data: { status: 'cancelled', doorPhoneKey: null, doorRequestId: null },
      });
      await tx.ticket.updateMany({
        where: { registrationId: reg.id, status: { in: ['issued', 'checked_in'] } },
        data: { status: 'cancelled' },
      });
      const live = reg.tickets.filter((t) => t.status === 'issued' || t.status === 'checked_in');
      for (const t of live) {
        await tx.$executeRawUnsafe(
          'update ticket_tiers set quantity_sold = greatest(quantity_sold - 1, 0) where id = $1::uuid',
          t.tierId,
        );
      }
    });
    return { ok: true, alreadyCancelled: false };
  }

  // ---------------------------------------------------------------------
  // Organizer settings
  // ---------------------------------------------------------------------

  async getConfig(orgId: string, eventId: string) {
    const event = await this.loadEvent(orgId, eventId);
    return {
      registrationMode: event.registrationMode,
      locations: parseDoorLocations(event.doorLocations),
    };
  }

  async updateConfig(orgId: string, eventId: string, dto: DoorConfigDto) {
    const event = await this.loadEvent(orgId, eventId);
    const data: Prisma.EventUpdateInput = {};
    if (dto.registrationMode !== undefined) data.registrationMode = dto.registrationMode;
    if (dto.locations !== undefined) {
      const result = normalizeLocations(dto.locations);
      if (!result.ok) throw new BadRequestException(result.error);
      data.doorLocations = result.locations as unknown as Prisma.InputJsonValue;
    }
    if (Object.keys(data).length === 0) {
      return {
        registrationMode: event.registrationMode,
        locations: parseDoorLocations(event.doorLocations),
      };
    }
    const updated = await this.prisma.event.update({
      where: { id: event.id },
      data,
      select: { registrationMode: true, doorLocations: true },
    });
    return {
      registrationMode: updated.registrationMode,
      locations: parseDoorLocations(updated.doorLocations),
    };
  }
}
