import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { DoorRegistrationsService } from './door-registrations.service';
import { isPlaceholderEmail, makePlaceholderEmail } from '../../common/door-registration';
import type { DoorRegisterDto } from './dto/door-registration.dto';

/**
 * Door registration: staff register guests at the point of entry. These specs
 * pin the behaviour the Shop4Free-style events depend on: one tap creates a
 * checked-in guest, a household can never be registered twice (across sites,
 * across devices, across a retry), a guest with no email can never be emailed,
 * and every guest carries the location they were registered at.
 */

const ORG = 'org1';
const EVT = 'evt1';
const STAFF = 'staff1';
const PHONE_KEY = '+2348031234567';
const REQUEST_ID = '3f0e8f3e-6f7b-4f0c-9d52-0a9d1a1f6b11';

function eventRow(over: Record<string, unknown> = {}) {
  return {
    id: EVT,
    status: 'published',
    registrationFields: [],
    registrationMode: 'door_only',
    doorLocations: ['Ikeja Centre', 'Yaba'],
    organization: { status: 'active' },
    ...over,
  };
}

function guest(over: Partial<DoorRegisterDto> = {}): DoorRegisterDto {
  return {
    fullName: 'Ada Obi',
    phone: '0803 123 4567',
    location: 'Ikeja Centre',
    ...over,
  } as DoorRegisterDto;
}

interface Opts {
  event?: Record<string, unknown> | null;
  /** Row returned for the door-duplicate-key lookup (and for cancel). */
  byKey?: Record<string, unknown> | null;
  /** Row returned for the request-id (replay) lookup. */
  byRequest?: Record<string, unknown> | null;
  /** Rows from the raw phone cross-check against other registrations. */
  rawRows?: Array<Record<string, unknown>>;
  existingUser?: Record<string, unknown> | null;
  prior?: Record<string, unknown> | null;
  tiers?: Array<Record<string, unknown>>;
  lock?: { quantity_total: number | null; quantity_sold: number };
  txError?: Error;
  groups?: Array<Record<string, unknown>>;
  tierStats?: Array<Record<string, unknown>>;
  recent?: Array<Record<string, unknown>>;
}

function make(opts: Opts = {}) {
  const tx = {
    user: {
      findUnique: jest.fn().mockResolvedValue(opts.existingUser ?? null),
      create: jest
        .fn()
        .mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'u-new', ...data })),
      update: jest.fn().mockResolvedValue({}),
    },
    registration: {
      findUnique: jest.fn().mockResolvedValue(opts.prior ?? null),
      create: jest
        .fn()
        .mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
          id: 'reg-new',
          createdAt: new Date(),
          ...data,
        })),
      update: jest
        .fn()
        .mockImplementation(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => ({
          id: where.id,
          createdAt: new Date(),
          ...data,
        })),
    },
    ticketTier: {
      findMany: jest.fn().mockResolvedValue(opts.tiers ?? [{ id: 'tier1' }]),
      update: jest.fn().mockResolvedValue({}),
    },
    ticket: {
      create: jest
        .fn()
        .mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: 't-new', ...data })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    $queryRawUnsafe: jest
      .fn()
      .mockResolvedValue([opts.lock ?? { quantity_total: 3000, quantity_sold: 10 }]),
    $executeRawUnsafe: jest.fn().mockResolvedValue(1),
  };

  const prisma = {
    event: {
      findFirst: jest.fn().mockResolvedValue(opts.event === undefined ? eventRow() : opts.event),
      update: jest.fn().mockResolvedValue({ registrationMode: 'door_only', doorLocations: ['A', 'B'] }),
    },
    registration: {
      findFirst: jest
        .fn()
        .mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
          where.doorRequestId ? (opts.byRequest ?? null) : (opts.byKey ?? null),
        ),
      findMany: jest.fn().mockResolvedValue(opts.recent ?? []),
      groupBy: jest.fn().mockResolvedValue(opts.groups ?? []),
    },
    ticketTier: {
      findMany: jest.fn().mockResolvedValue(opts.tierStats ?? []),
    },
    $queryRawUnsafe: jest.fn().mockResolvedValue(opts.rawRows ?? []),
    $transaction: jest.fn().mockImplementation(async (fn: (t: typeof tx) => Promise<unknown>) => {
      if (opts.txError) throw opts.txError;
      return fn(tx);
    }),
  };

  return { svc: new DoorRegistrationsService(prisma as never), prisma, tx };
}

async function errorOf(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => e,
  );
}

describe('DoorRegistrationsService.register', () => {
  it('registers a guest with a phone and no email: placeholder user, checked-in ticket, tagged door', async () => {
    const { svc, tx } = make();
    const r = await svc.register(ORG, EVT, STAFF, guest());

    expect(r).toMatchObject({
      registrationId: 'reg-new',
      fullName: 'Ada Obi',
      phone: PHONE_KEY,
      hasEmail: false,
      location: 'Ikeja Centre',
      replayed: false,
    });
    expect(r.code).toMatch(/^[A-HJKMNP-Z2-9]{10}$/);

    const user = tx.user.create.mock.calls[0]![0].data as Record<string, unknown>;
    expect(isPlaceholderEmail(user.email as string)).toBe(true);
    expect(user.phone).toBe(PHONE_KEY);
    expect(user.fullName).toBe('Ada Obi');

    expect(tx.registration.create.mock.calls[0]![0].data).toMatchObject({
      eventId: EVT,
      userId: 'u-new',
      status: 'confirmed',
      source: 'door',
      doorLocation: 'Ikeja Centre',
      registeredById: STAFF,
      doorPhoneKey: PHONE_KEY,
      doorRequestId: null,
    });

    const ticket = tx.ticket.create.mock.calls[0]![0].data as Record<string, unknown>;
    expect(ticket).toMatchObject({
      status: 'checked_in',
      holderName: 'Ada Obi',
      tierId: 'tier1',
      orderId: null,
    });
    expect(ticket.checkedInAt).toBeInstanceOf(Date);
    expect(isPlaceholderEmail(ticket.holderEmail as string)).toBe(true);

    expect(tx.ticketTier.update).toHaveBeenCalledWith({
      where: { id: 'tier1' },
      data: { quantitySold: { increment: 1 } },
    });
  });

  it('registers a guest with an email and no phone: real account, lowercase address, no duplicate key', async () => {
    const { svc, tx } = make();
    const r = await svc.register(ORG, EVT, STAFF, guest({ email: 'Ada@Gmail.com', phone: undefined }));

    expect(r.hasEmail).toBe(true);
    expect(r.phone).toBeNull();
    expect(tx.user.findUnique).toHaveBeenCalledWith({ where: { email: 'ada@gmail.com' } });
    expect(tx.user.create.mock.calls[0]![0].data.email).toBe('ada@gmail.com');
    expect(tx.ticket.create.mock.calls[0]![0].data.holderEmail).toBe('ada@gmail.com');
    expect(tx.registration.create.mock.calls[0]![0].data.doorPhoneKey).toBeNull();
  });

  it('treats blank phone and email boxes as not given', async () => {
    const { svc } = make();
    const err = await errorOf(svc.register(ORG, EVT, STAFF, guest({ phone: '  ', email: '' })));
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).message).toMatch(/phone number or an email/i);
  });

  it('reuses an existing account found by email and fills in a missing phone', async () => {
    const { svc, tx } = make({ existingUser: { id: 'u-old', email: 'ada@gmail.com', phone: null } });
    await svc.register(ORG, EVT, STAFF, guest({ email: 'ada@gmail.com' }));

    expect(tx.user.create).not.toHaveBeenCalled();
    expect(tx.user.update).toHaveBeenCalledWith({ where: { id: 'u-old' }, data: { phone: PHONE_KEY } });
    expect(tx.registration.create.mock.calls[0]![0].data.userId).toBe('u-old');
  });

  it('refuses an email that already holds a live registration, and writes nothing', async () => {
    const { svc, tx } = make({
      existingUser: { id: 'u-old', email: 'ada@gmail.com', phone: '+2348031234567' },
      prior: {
        id: 'r-old',
        status: 'confirmed',
        doorLocation: 'Yaba',
        createdAt: new Date('2026-12-05T08:00:00Z'),
        tickets: [{ holderName: 'Ada Obi', code: 'ABCDEFGHJK' }],
      },
    });
    const err = await errorOf(svc.register(ORG, EVT, STAFF, guest({ email: 'ada@gmail.com', phone: undefined })));

    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({
      code: 'ALREADY_REGISTERED',
      existing: { fullName: 'Ada Obi', location: 'Yaba', ticketCode: 'ABCDEFGHJK' },
    });
    expect(tx.registration.create).not.toHaveBeenCalled();
    expect(tx.ticket.create).not.toHaveBeenCalled();
    expect(tx.ticketTier.update).not.toHaveBeenCalled();
  });

  it('brings a cancelled registration back instead of failing on the unique (event, user) key', async () => {
    const { svc, tx } = make({
      existingUser: { id: 'u-old', email: 'ada@gmail.com', phone: PHONE_KEY },
      prior: { id: 'r-old', status: 'cancelled', doorLocation: null, createdAt: new Date(), tickets: [] },
    });
    await svc.register(ORG, EVT, STAFF, guest({ email: 'ada@gmail.com' }));

    expect(tx.registration.create).not.toHaveBeenCalled();
    expect(tx.registration.update.mock.calls[0]![0]).toMatchObject({
      where: { id: 'r-old' },
      data: { status: 'confirmed', source: 'door', doorLocation: 'Ikeja Centre' },
    });
    expect(tx.ticket.create).toHaveBeenCalledTimes(1);
  });

  describe('duplicate households', () => {
    it('refuses a phone already registered at the door, naming where and who', async () => {
      const { svc, prisma } = make({
        byKey: {
          createdAt: new Date('2026-12-05T08:00:00Z'),
          doorLocation: 'Yaba',
          tickets: [{ holderName: 'Ada Obi', code: 'XYZ23456AB' }],
          user: { fullName: 'Ada Obi' },
        },
      });
      const err = await errorOf(svc.register(ORG, EVT, STAFF, guest()));

      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({
        code: 'ALREADY_REGISTERED',
        existing: { fullName: 'Ada Obi', location: 'Yaba', ticketCode: 'XYZ23456AB' },
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('also catches someone who registered online with that number before the event went door-only', async () => {
      const { svc, prisma } = make({
        rawRows: [
          { full_name: 'Femi A', created_at: new Date('2026-12-01T10:00:00Z'), door_location: null, code: 'ONL1ONL1ON' },
        ],
      });
      const err = await errorOf(svc.register(ORG, EVT, STAFF, guest()));

      expect((err as ConflictException).getResponse()).toMatchObject({
        code: 'ALREADY_REGISTERED',
        existing: { fullName: 'Femi A', location: null, ticketCode: 'ONL1ONL1ON' },
      });
      // The cross-check searches every way that number might be stored.
      const variants = prisma.$queryRawUnsafe.mock.calls[0]![2] as string[];
      expect(variants).toEqual(expect.arrayContaining([PHONE_KEY, '2348031234567', '08031234567', '8031234567']));
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('does not count a different household', async () => {
      const { svc, tx } = make();
      await svc.register(ORG, EVT, STAFF, guest({ phone: '0803 000 1111' }));
      expect(tx.registration.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('retries and races', () => {
    it('returns the original result for a retried request, without a second registration', async () => {
      const { svc, prisma } = make({
        byRequest: {
          id: 'reg-1',
          doorPhoneKey: PHONE_KEY,
          doorLocation: 'Ikeja Centre',
          createdAt: new Date('2026-12-05T08:00:00Z'),
          user: { email: makePlaceholderEmail() },
          tickets: [
            { id: 't1', code: 'ABCDEFGHJK', holderName: 'Ada Obi', checkedInAt: new Date('2026-12-05T08:00:01Z') },
          ],
        },
      });
      const r = await svc.register(ORG, EVT, STAFF, guest({ requestId: REQUEST_ID }));

      expect(r).toMatchObject({
        registrationId: 'reg-1',
        ticketId: 't1',
        code: 'ABCDEFGHJK',
        fullName: 'Ada Obi',
        hasEmail: false,
        location: 'Ikeja Centre',
        replayed: true,
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
    });

    it('stores the request id so a later retry can be recognised', async () => {
      const { svc, tx } = make();
      await svc.register(ORG, EVT, STAFF, guest({ requestId: REQUEST_ID }));
      expect(tx.registration.create.mock.calls[0]![0].data.doorRequestId).toBe(REQUEST_ID);
    });

    it('turns a lost race on the phone key into the normal already-registered answer', async () => {
      const lost = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '5.13.0',
      });
      const { svc, prisma } = make({ txError: lost });
      // First lookup (before the transaction) finds nothing; the second (after
      // losing the race) finds the winner.
      prisma.registration.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          createdAt: new Date('2026-12-05T08:00:00Z'),
          doorLocation: 'Yaba',
          tickets: [{ holderName: 'Ada Obi', code: 'WINNER2345' }],
          user: { fullName: 'Ada Obi' },
        });
      const err = await errorOf(svc.register(ORG, EVT, STAFF, guest()));

      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({
        code: 'ALREADY_REGISTERED',
        existing: { location: 'Yaba', ticketCode: 'WINNER2345' },
      });
    });

    it('turns a lost race on the request id into a replay', async () => {
      const lost = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '5.13.0',
      });
      const { svc, prisma } = make({ txError: lost });
      prisma.registration.findFirst
        .mockResolvedValueOnce(null) // request-id lookup before the transaction
        .mockResolvedValueOnce(null) // phone-key lookup before the transaction
        .mockResolvedValueOnce({
          id: 'reg-1',
          doorPhoneKey: PHONE_KEY,
          doorLocation: 'Ikeja Centre',
          createdAt: new Date(),
          user: { email: makePlaceholderEmail() },
          tickets: [{ id: 't1', code: 'ABCDEFGHJK', holderName: 'Ada Obi', checkedInAt: new Date() }],
        });
      const r = await svc.register(ORG, EVT, STAFF, guest({ requestId: REQUEST_ID }));
      expect(r.replayed).toBe(true);
    });

    it('does not swallow an unrelated database error', async () => {
      const { svc } = make({ txError: new Error('connection reset') });
      await expect(svc.register(ORG, EVT, STAFF, guest())).rejects.toThrow('connection reset');
    });
  });

  describe('what is refused', () => {
    it('an event that is not in this organization', async () => {
      const { svc } = make({ event: null });
      await expect(svc.register(ORG, EVT, STAFF, guest())).rejects.toBeInstanceOf(NotFoundException);
    });

    it('an unpublished event', async () => {
      const { svc, prisma } = make({ event: eventRow({ status: 'draft' }) });
      await expect(svc.register(ORG, EVT, STAFF, guest())).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('a suspended organization', async () => {
      const { svc } = make({ event: eventRow({ organization: { status: 'suspended' } }) });
      await expect(svc.register(ORG, EVT, STAFF, guest())).rejects.toBeInstanceOf(BadRequestException);
    });

    it('a guest with neither phone nor email', async () => {
      const { svc } = make();
      const err = await errorOf(svc.register(ORG, EVT, STAFF, guest({ phone: undefined, email: undefined })));
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as BadRequestException).message).toMatch(/phone number or an email/i);
    });

    it('a phone number that cannot be a phone number', async () => {
      const { svc } = make();
      const err = await errorOf(svc.register(ORG, EVT, STAFF, guest({ phone: '12345' })));
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as BadRequestException).message).toMatch(/does not look right/i);
    });

    it('a name that is really a link or a phone number', async () => {
      const { svc, prisma } = make();
      await expect(svc.register(ORG, EVT, STAFF, guest({ fullName: 'see https://spam.example/x' }))).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await expect(svc.register(ORG, EVT, STAFF, guest({ fullName: 'Ada 08031234567' }))).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('a location that is not on the event list', async () => {
      const { svc } = make();
      const err = await errorOf(svc.register(ORG, EVT, STAFF, guest({ location: 'Lekki' })));
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as BadRequestException).message).toMatch(/one of the event locations/i);
    });

    it('stores the configured spelling of a location', async () => {
      const { svc, tx } = make();
      const r = await svc.register(ORG, EVT, STAFF, guest({ location: 'ikeja   centre' }));
      expect(r.location).toBe('Ikeja Centre');
      expect(tx.registration.create.mock.calls[0]![0].data.doorLocation).toBe('Ikeja Centre');
    });

    it('accepts free text when the event has no location list, and asks for one if blank', async () => {
      const { svc } = make({ event: eventRow({ doorLocations: [] }) });
      const ok = await svc.register(ORG, EVT, STAFF, guest({ location: 'Pop-up near the market' }));
      expect(ok.location).toBe('Pop-up near the market');
      const err = await errorOf(svc.register(ORG, EVT, STAFF, guest({ location: '  ' })));
      expect((err as BadRequestException).message).toMatch(/enter the location/i);
    });
  });

  describe("the event's own registration questions", () => {
    const householdQuestion = {
      id: 'household_size',
      label: 'Household size',
      type: 'number',
      required: true,
    };

    it('enforces required answers, as on the public form', async () => {
      const { svc, prisma } = make({ event: eventRow({ registrationFields: [householdQuestion] }) });
      const err = await errorOf(svc.register(ORG, EVT, STAFF, guest({ formResponses: {} })));

      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as BadRequestException).getResponse()).toMatchObject({
        message: 'Some answers need attention',
        errors: [{ field: 'household_size' }],
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('stores clean answers and drops keys that are not questions', async () => {
      const { svc, tx } = make({ event: eventRow({ registrationFields: [householdQuestion] }) });
      await svc.register(ORG, EVT, STAFF, guest({ formResponses: { household_size: '5', injected: 'x' } }));
      expect(tx.registration.create.mock.calls[0]![0].data.formResponses).toEqual({ household_size: 5 });
    });
  });

  describe('capacity', () => {
    it('refuses once the ticket type is full, without writing a registration', async () => {
      const { svc, tx } = make({ lock: { quantity_total: 3000, quantity_sold: 3000 } });
      const err = await errorOf(svc.register(ORG, EVT, STAFF, guest()));
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).message).toMatch(/registration limit/i);
      expect(tx.registration.create).not.toHaveBeenCalled();
      expect(tx.ticketTier.update).not.toHaveBeenCalled();
    });

    it('takes the very last place', async () => {
      const { svc, tx } = make({ lock: { quantity_total: 3000, quantity_sold: 2999 } });
      await svc.register(ORG, EVT, STAFF, guest());
      expect(tx.registration.create).toHaveBeenCalledTimes(1);
    });

    it('has no limit when the ticket type has no total', async () => {
      const { svc } = make({ lock: { quantity_total: null, quantity_sold: 99999 } });
      await expect(svc.register(ORG, EVT, STAFF, guest())).resolves.toMatchObject({ replayed: false });
    });

    it('asks for a free ticket type when the event has none', async () => {
      const { svc, tx } = make({ tiers: [] });
      const err = await errorOf(svc.register(ORG, EVT, STAFF, guest()));
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as BadRequestException).message).toMatch(/free ticket type/i);
      expect(tx.registration.create).not.toHaveBeenCalled();
    });

    it('only ever looks for a free ticket type, never a paid one', async () => {
      const { svc, tx } = make();
      await svc.register(ORG, EVT, STAFF, guest());
      expect(tx.ticketTier.findMany.mock.calls[0]![0].where).toEqual({ eventId: EVT, priceMinor: 0n });
    });
  });
});

describe('DoorRegistrationsService.summary', () => {
  it('totals door and online, groups by location, and lists configured sites with no guests yet', async () => {
    const { svc } = make({
      event: eventRow({ doorLocations: ['Ikeja Centre', 'Yaba', 'Lekki'] }),
      groups: [
        { source: 'door', doorLocation: 'Ikeja Centre', _count: { _all: 12 } },
        { source: 'door', doorLocation: 'Yaba', _count: { _all: 5 } },
        { source: 'door', doorLocation: null, _count: { _all: 1 } },
        { source: 'online', doorLocation: null, _count: { _all: 40 } },
      ],
      tierStats: [{ quantityTotal: 3000, quantitySold: 58 }],
    });
    const s = await svc.summary(ORG, EVT);

    expect(s).toMatchObject({
      registrationMode: 'door_only',
      locations: ['Ikeja Centre', 'Yaba', 'Lekki'],
      total: 58,
      door: 18,
      online: 40,
      capacity: { total: 3000, used: 58 },
    });
    expect(s.byLocation).toEqual([
      { location: 'Ikeja Centre', count: 12 },
      { location: 'Yaba', count: 5 },
      { location: 'Unspecified', count: 1 },
      { location: 'Lekki', count: 0 },
    ]);
  });

  it('reports no capacity limit when a ticket type is unlimited', async () => {
    const { svc } = make({ tierStats: [{ quantityTotal: null, quantitySold: 7 }] });
    const s = await svc.summary(ORG, EVT);
    expect(s.capacity).toEqual({ total: null, used: 7 });
  });

  it('is scoped to the organization', async () => {
    const { svc, prisma } = make({ event: null });
    await expect(svc.summary(ORG, EVT)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.event.findFirst.mock.calls[0]![0].where).toEqual({ id: EVT, organizationId: ORG });
  });
});

describe('DoorRegistrationsService.recent', () => {
  const row = {
    id: 'reg-1',
    createdAt: new Date('2026-12-05T08:00:00Z'),
    doorLocation: 'Yaba',
    user: { fullName: 'account name', email: makePlaceholderEmail(), phone: PHONE_KEY },
    tickets: [{ holderName: 'Ada Obi', code: 'ABCDEFGHJK' }],
  };

  it('lists newest door guests, showing the name typed at the door and hiding placeholder emails', async () => {
    const { svc } = make({ recent: [row] });
    const out = await svc.recent(ORG, EVT, {});
    expect(out.rows).toEqual([
      {
        id: 'reg-1',
        fullName: 'Ada Obi',
        phone: PHONE_KEY,
        email: '',
        location: 'Yaba',
        ticketCode: 'ABCDEFGHJK',
        registeredAt: '2026-12-05T08:00:00.000Z',
      },
    ]);
  });

  it('filters by location, only door guests, never cancelled ones, and caps the page size', async () => {
    const { svc, prisma } = make({ recent: [] });
    await svc.recent(ORG, EVT, { location: 'Yaba', limit: 1000 });
    const call = prisma.registration.findMany.mock.calls[0]![0];
    expect(call.where).toEqual({
      eventId: EVT,
      source: 'door',
      status: { not: 'cancelled' },
      doorLocation: 'Yaba',
    });
    expect(call.take).toBe(100);
    expect(call.orderBy).toEqual({ createdAt: 'desc' });
  });

  it('defaults to 25 rows', async () => {
    const { svc, prisma } = make({ recent: [] });
    await svc.recent(ORG, EVT, {});
    expect(prisma.registration.findMany.mock.calls[0]![0].take).toBe(25);
  });
});

describe('DoorRegistrationsService.cancel', () => {
  it('cancels a mistaken entry: frees the phone, voids the ticket, gives the place back', async () => {
    const { svc, prisma, tx } = make({
      byKey: { id: 'reg-1', status: 'confirmed', tickets: [{ status: 'checked_in', tierId: 'tier1' }] },
    });
    const r = await svc.cancel(ORG, EVT, 'reg-1');

    expect(r).toEqual({ ok: true, alreadyCancelled: false });
    expect(prisma.registration.findFirst.mock.calls[0]![0].where).toEqual({
      id: 'reg-1',
      eventId: EVT,
      source: 'door',
    });
    expect(tx.registration.update).toHaveBeenCalledWith({
      where: { id: 'reg-1' },
      data: { status: 'cancelled', doorPhoneKey: null, doorRequestId: null },
    });
    expect(tx.ticket.updateMany).toHaveBeenCalledWith({
      where: { registrationId: 'reg-1', status: { in: ['issued', 'checked_in'] } },
      data: { status: 'cancelled' },
    });
    expect(tx.$executeRawUnsafe).toHaveBeenCalledWith(expect.stringContaining('greatest(quantity_sold - 1, 0)'), 'tier1');
  });

  it('does nothing the second time', async () => {
    const { svc, prisma } = make({ byKey: { id: 'reg-1', status: 'cancelled', tickets: [] } });
    await expect(svc.cancel(ORG, EVT, 'reg-1')).resolves.toEqual({ ok: true, alreadyCancelled: true });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('cannot reach an online registration or one from another event', async () => {
    const { svc } = make({ byKey: null });
    await expect(svc.cancel(ORG, EVT, 'reg-x')).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('DoorRegistrationsService config', () => {
  it('reads the mode and locations', async () => {
    const { svc } = make();
    await expect(svc.getConfig(ORG, EVT)).resolves.toEqual({
      registrationMode: 'door_only',
      locations: ['Ikeja Centre', 'Yaba'],
    });
  });

  it('saves a tidy, de-duplicated location list and the mode', async () => {
    const { svc, prisma } = make();
    const out = await svc.updateConfig(ORG, EVT, {
      registrationMode: 'door_only',
      locations: [' A ', 'a', 'B', ''],
    });
    expect(prisma.event.update).toHaveBeenCalledWith({
      where: { id: EVT },
      data: { registrationMode: 'door_only', doorLocations: ['A', 'B'] },
      select: { registrationMode: true, doorLocations: true },
    });
    expect(out).toEqual({ registrationMode: 'door_only', locations: ['A', 'B'] });
  });

  it('can switch back to open registration without touching locations', async () => {
    const { svc, prisma } = make();
    await svc.updateConfig(ORG, EVT, { registrationMode: 'open' });
    expect(prisma.event.update.mock.calls[0]![0].data).toEqual({ registrationMode: 'open' });
  });

  it('rejects a bad location list and writes nothing', async () => {
    const { svc, prisma } = make();
    const tooLong = 'x'.repeat(81);
    await expect(svc.updateConfig(ORG, EVT, { locations: [tooLong] })).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.event.update).not.toHaveBeenCalled();
  });

  it('does not write when nothing was sent', async () => {
    const { svc, prisma } = make();
    await svc.updateConfig(ORG, EVT, {});
    expect(prisma.event.update).not.toHaveBeenCalled();
  });
});
