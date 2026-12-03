import { BadRequestException, NotFoundException } from '@nestjs/common';
import { RegistrationsService } from './registrations.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AudienceMaterialiser } from '../campaigns/audience.materialiser';
import { makePlaceholderEmail } from '../../common/door-registration';
import type { RegisterAttendeesDto, VipRegisterDto } from './dto/registration.dto';

/**
 * The rails around door registration. A guest who gave no email has a
 * placeholder address that can never receive mail; these specs prove nothing
 * can send to it, that door-only events really refuse online registration, and
 * that rosters show door guests honestly (blank email, location, phone).
 */

const placeholder = makePlaceholderEmail();

describe('NotificationsService never emails a placeholder address', () => {
  function make() {
    const email = { send: jest.fn().mockResolvedValue(undefined) };
    const sms = { send: jest.fn().mockResolvedValue(undefined) };
    return { svc: new NotificationsService(email as never, sms as never), email };
  }

  it('skips every kind of email sent to a placeholder', async () => {
    const { svc, email } = make();
    await svc.sendOtpEmail(placeholder, '123456');
    await svc.sendInviteEmail(placeholder, 'Acme', 'https://example.com/accept');
    await svc.sendSignupCollisionNotice(placeholder);
    await svc.sendTicketConfirmationEmail(placeholder, {
      eventTitle: 'T',
      eventDateLine: 'Sat',
      tickets: [{ code: 'ABCDEFGHJK', holderName: 'Ada', tierName: 'Free', ticketUrl: 'https://example.com/t/ABCDEFGHJK' }],
    });
    expect(email.send).not.toHaveBeenCalled();
  });

  it('still sends to a real address', async () => {
    const { svc, email } = make();
    await svc.sendOtpEmail('ada@gmail.com', '123456');
    expect(email.send).toHaveBeenCalledTimes(1);
    expect(email.send.mock.calls[0]![0].to).toBe('ada@gmail.com');
  });
});

describe('campaign audiences never include a placeholder address', () => {
  it('drops door guests who gave no email and keeps everyone else', async () => {
    const prisma = {
      campaignAudience: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'aud1', kind: 'smart', smartKey: 'all-registrations', eventId: 'evt1' }),
      },
      registration: {
        findMany: jest.fn().mockResolvedValue([
          { user: { id: 'u1', email: 'ada@gmail.com', fullName: 'Ada' } },
          { user: { id: 'u2', email: placeholder, fullName: 'No Email Guest' } },
          { user: { id: 'u3', email: 'femi@gmail.com', fullName: 'Femi' } },
        ]),
      },
      emailSuppression: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const out = await new AudienceMaterialiser(prisma as never).materialise('aud1', 'org1');
    expect(out.map((r) => r.email)).toEqual(['ada@gmail.com', 'femi@gmail.com']);
  });

  it('returns an empty audience, not an error, when every registrant is a placeholder', async () => {
    const prisma = {
      campaignAudience: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'aud1', kind: 'smart', smartKey: 'all-registrations', eventId: 'evt1' }),
      },
      registration: {
        findMany: jest.fn().mockResolvedValue([{ user: { id: 'u2', email: placeholder, fullName: 'X' } }]),
      },
      emailSuppression: { findMany: jest.fn().mockResolvedValue([]) },
    };
    await expect(new AudienceMaterialiser(prisma as never).materialise('aud1', 'org1')).resolves.toEqual([]);
  });
});

describe('door-only events refuse online registration', () => {
  function makeSvc(prisma: unknown) {
    const cfg = { get: jest.fn().mockReturnValue('https://app.example.com') };
    const notifications = { sendTicketConfirmationEmail: jest.fn().mockResolvedValue(undefined) };
    const signer = { sign: jest.fn().mockReturnValue('stub.qr.token'), verify: jest.fn() };
    return new RegistrationsService(prisma as never, cfg as never, notifications as never, signer as never);
  }

  const baseEvent = {
    id: 'evt1',
    code: 'TESTCODE',
    status: 'published',
    endAt: new Date(Date.now() + 86_400_000),
    startAt: new Date(Date.now() + 86_400_000),
    timezone: 'UTC',
    title: 'T',
    vipToken: 'vip-token-123',
    registrationFields: [],
    organization: { status: 'active' },
  };

  const publicDto = {
    tierId: 'tier-1',
    attendees: [{ fullName: 'A B', email: 'a@b.co' }],
  } as RegisterAttendeesDto;

  const vipDto = { token: 'vip-token-123', fullName: 'A B', email: 'a@b.co' } as VipRegisterDto;

  it('public registration is refused, before any ticket type is even looked up', async () => {
    const prisma = {
      event: { findUnique: jest.fn().mockResolvedValue({ ...baseEvent, registrationMode: 'door_only' }) },
      ticketTier: { findUnique: jest.fn() },
    };
    const svc = makeSvc(prisma);
    await expect(svc.register('TESTCODE', publicDto)).rejects.toThrow(/in person at the venue/i);
    await expect(svc.register('TESTCODE', publicDto)).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.ticketTier.findUnique).not.toHaveBeenCalled();
  });

  it('the VIP link is refused too, even with the right token', async () => {
    const prisma = {
      event: { findUnique: jest.fn().mockResolvedValue({ ...baseEvent, registrationMode: 'door_only' }) },
      ticketTier: { findMany: jest.fn() },
    };
    const svc = makeSvc(prisma);
    await expect(svc.registerVip('TESTCODE', vipDto)).rejects.toThrow(/in person at the venue/i);
    expect(prisma.ticketTier.findMany).not.toHaveBeenCalled();
  });

  it('an open event is not affected: public registration gets past the guard', async () => {
    const prisma = {
      event: { findUnique: jest.fn().mockResolvedValue({ ...baseEvent, registrationMode: 'open' }) },
      // No such tier: proves the code moved on to the ticket type lookup.
      ticketTier: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const svc = makeSvc(prisma);
    await expect(svc.register('TESTCODE', publicDto)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.ticketTier.findUnique).toHaveBeenCalledTimes(1);
  });
});

describe('rosters show door guests honestly', () => {
  function makeSvc(prisma: unknown) {
    const cfg = { get: jest.fn() };
    return new RegistrationsService(prisma as never, cfg as never, {} as never, {} as never);
  }

  it('per-event roster: blank email for a placeholder, plus phone, source and location', async () => {
    const prisma = {
      event: { findFirst: jest.fn().mockResolvedValue({ id: 'evt1', registrationFields: [] }) },
      registration: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'r1',
            status: 'confirmed',
            isVip: false,
            createdAt: new Date('2026-12-05T08:00:00Z'),
            source: 'door',
            doorLocation: 'Yaba',
            formResponses: { household_size: 5 },
            user: { id: 'u1', fullName: 'account', email: placeholder, phone: '+2348031234567', avatarUrl: null },
            tickets: [
              {
                id: 't1',
                code: 'ABCDEFGHJK',
                holderName: 'Ada Obi',
                holderEmail: placeholder,
                status: 'checked_in',
                tierId: 'tier1',
                tier: { name: 'Free' },
              },
            ],
          },
          {
            id: 'r2',
            status: 'confirmed',
            isVip: false,
            createdAt: new Date('2026-12-04T08:00:00Z'),
            source: 'online',
            doorLocation: null,
            formResponses: {},
            user: { id: 'u2', fullName: 'Femi', email: 'femi@gmail.com', phone: null, avatarUrl: null },
            tickets: [
              {
                id: 't2',
                code: 'ZZZZZZZZZZ',
                holderName: 'Femi A',
                holderEmail: 'femi@gmail.com',
                status: 'issued',
                tierId: 'tier1',
                tier: { name: 'Free' },
              },
            ],
          },
        ]),
      },
    };
    const out = await makeSvc(prisma).listForOrgEvent('org1', 'evt1', {});
    const [door, online] = out.rows;

    expect(door).toMatchObject({
      source: 'door',
      doorLocation: 'Yaba',
      user: { fullName: 'Ada Obi', email: '', phone: '+2348031234567' },
      responses: { household_size: 5 },
    });
    expect(door!.tickets[0]!.holderEmail).toBe('');
    expect(online).toMatchObject({
      source: 'online',
      doorLocation: null,
      user: { email: 'femi@gmail.com', phone: null },
    });
    expect(online!.tickets[0]!.holderEmail).toBe('femi@gmail.com');
  });

  it('resending ticket emails never reaches door guests', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const prisma = {
      event: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'evt1',
          title: 'T',
          code: 'C',
          startAt: new Date(),
          endAt: new Date(),
          timezone: 'UTC',
          venueName: null,
          venueAddress: null,
          joinUrl: null,
        }),
      },
      registration: { findMany },
    };
    await makeSvc(prisma).resendTicketConfirmations('org1', 'evt1', {});
    expect(findMany.mock.calls[0]![0].where).toMatchObject({
      eventId: 'evt1',
      status: 'confirmed',
      source: 'online',
    });
  });
});
