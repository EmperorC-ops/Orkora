import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { EngagementService, redactDisplayName } from './engagement.service';

/**
 * resolveTicketParticipant is the credential check that lets an attendee enter
 * the live room with the ticket they hold instead of a login. Only a live ticket
 * (issued or checked_in) admits; anything else is refused, and the resolved
 * identity is the ticket's registrant + event.
 */
function makeService(findUnique: jest.Mock) {
  const prisma = { ticket: { findUnique } };
  return new EngagementService(prisma as never);
}

describe('EngagementService.resolveTicketParticipant', () => {
  const ticket = (status: string) => ({
    status,
    registration: { userId: 'user-1', eventId: 'event-1' },
  });

  it('resolves an issued ticket to its registrant and event', async () => {
    const svc = makeService(jest.fn().mockResolvedValue(ticket('issued')));
    await expect(svc.resolveTicketParticipant('TKT-1')).resolves.toEqual({
      userId: 'user-1',
      eventId: 'event-1',
    });
  });

  it('resolves a checked_in ticket too', async () => {
    const svc = makeService(jest.fn().mockResolvedValue(ticket('checked_in')));
    await expect(svc.resolveTicketParticipant('TKT-1')).resolves.toEqual({
      userId: 'user-1',
      eventId: 'event-1',
    });
  });

  it('trims the code before lookup', async () => {
    const findUnique = jest.fn().mockResolvedValue(ticket('issued'));
    const svc = makeService(findUnique);
    await svc.resolveTicketParticipant('  TKT-1  ');
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { code: 'TKT-1' } }),
    );
  });

  it.each(['pending', 'cancelled', 'void'])('refuses a %s ticket', async (status) => {
    const svc = makeService(jest.fn().mockResolvedValue(ticket(status)));
    await expect(svc.resolveTicketParticipant('TKT-1')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('404s an unknown code', async () => {
    const svc = makeService(jest.fn().mockResolvedValue(null));
    await expect(svc.resolveTicketParticipant('nope')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('404s an empty code without hitting the database', async () => {
    const findUnique = jest.fn();
    const svc = makeService(findUnique);
    await expect(svc.resolveTicketParticipant('   ')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(findUnique).not.toHaveBeenCalled();
  });
});

/**
 * Live spotlight (organizer "on screen now" broadcast). Org-scoped writes,
 * kind-specific validation, and a public read that hides an inactive item.
 */
function makeSpotService(opts: {
  event?: unknown;
  row?: unknown;
}) {
  const prisma = {
    event: { findFirst: jest.fn().mockResolvedValue('event' in opts ? opts.event : { id: 'e1' }) },
    liveSpotlight: {
      findUnique: jest.fn().mockResolvedValue(opts.row ?? null),
      upsert: jest
        .fn()
        .mockImplementation(({ create }: { create: Record<string, unknown> }) => ({
          ...create,
          updatedAt: new Date('2026-01-01T00:00:00Z'),
        })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  return { svc: new EngagementService(prisma as never), prisma };
}

describe('EngagementService.spotlight', () => {
  it('getSpotlight returns null when none is set', async () => {
    const { svc } = makeSpotService({ row: null });
    await expect(svc.getSpotlight('e1')).resolves.toBeNull();
  });

  it('getSpotlight hides an inactive item', async () => {
    const { svc } = makeSpotService({
      row: { kind: 'announcement', title: 'Hi', body: null, url: null, active: false, updatedAt: new Date() },
    });
    await expect(svc.getSpotlight('e1')).resolves.toBeNull();
  });

  it('getSpotlight returns the active item shaped', async () => {
    const { svc } = makeSpotService({
      row: {
        kind: 'announcement',
        title: 'Doors open',
        body: null,
        url: null,
        active: true,
        updatedAt: new Date('2026-01-01T00:00:00Z'),
      },
    });
    await expect(svc.getSpotlight('e1')).resolves.toEqual({
      kind: 'announcement',
      title: 'Doors open',
      body: null,
      url: null,
      active: true,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
  });

  it('setSpotlight 404s when the event is not in the org', async () => {
    const { svc } = makeSpotService({ event: null });
    await expect(
      svc.setSpotlight('org1', 'e1', { kind: 'announcement', title: 'x' }, 'u1'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('setSpotlight rejects a link with no url', async () => {
    const { svc } = makeSpotService({});
    await expect(
      svc.setSpotlight('org1', 'e1', { kind: 'link' }, 'u1'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('setSpotlight rejects an announcement with no title or body', async () => {
    const { svc } = makeSpotService({});
    await expect(
      svc.setSpotlight('org1', 'e1', { kind: 'announcement' }, 'u1'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('setSpotlight rejects a non-url link', async () => {
    const { svc } = makeSpotService({});
    await expect(
      svc.setSpotlight('org1', 'e1', { kind: 'video', url: 'not a url' }, 'u1'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('setSpotlight upserts a valid announcement and returns it shaped', async () => {
    const { svc, prisma } = makeSpotService({});
    const out = await svc.setSpotlight('org1', 'e1', { kind: 'announcement', body: 'Hello' }, 'u1');
    expect(out).toMatchObject({ kind: 'announcement', body: 'Hello', active: true });
    expect(prisma.liveSpotlight.upsert).toHaveBeenCalled();
  });

  it('clearSpotlight deactivates the row', async () => {
    const { svc, prisma } = makeSpotService({});
    await expect(svc.clearSpotlight('org1', 'e1')).resolves.toBeNull();
    expect(prisma.liveSpotlight.updateMany).toHaveBeenCalledWith({
      where: { eventId: 'e1' },
      data: { active: false },
    });
  });
});

/**
 * Chat moderation. Organizer-only, scoped to the event's chat channel, with a
 * soft delete that the public feed already filters out.
 */
function makeChatService(opts: {
  authorized?: boolean;
  messages?: Array<Record<string, unknown>>;
  found?: { channelId: string } | null;
}) {
  const update = jest.fn().mockResolvedValue({});
  const prisma = {
    event: { findUnique: jest.fn().mockResolvedValue({ organizationId: 'org1' }) },
    membership: {
      findFirst: jest.fn().mockResolvedValue(opts.authorized === false ? null : { id: 'm1' }),
    },
    channel: { findFirst: jest.fn().mockResolvedValue({ id: 'c1', eventId: 'e1' }) },
    message: {
      findMany: jest.fn().mockResolvedValue(opts.messages ?? []),
      findUnique: jest
        .fn()
        .mockResolvedValue(opts.found === undefined ? { channelId: 'c1' } : opts.found),
      update,
    },
  };
  return { svc: new EngagementService(prisma as never), update };
}

describe('EngagementService.chat moderation', () => {
  it('listChatForOrganizer refuses a non-organizer', async () => {
    const { svc } = makeChatService({ authorized: false });
    await expect(svc.listChatForOrganizer('e1', 'u1')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('listChatForOrganizer returns messages oldest-first with author', async () => {
    const { svc } = makeChatService({
      messages: [
        { id: 'm2', body: 'second', createdAt: new Date('2026-01-01T00:01:00Z'), user: { id: 'u2', fullName: 'Bee' } },
        { id: 'm1', body: 'first', createdAt: new Date('2026-01-01T00:00:00Z'), user: { id: 'u1', fullName: 'Ada' } },
      ],
    });
    const out = await svc.listChatForOrganizer('e1', 'org-user');
    expect(out.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(out[0]).toMatchObject({ body: 'first', authorName: 'Ada', authorId: 'u1' });
  });

  it('deleteChatMessage soft-deletes a message in the event channel', async () => {
    const { svc, update } = makeChatService({ found: { channelId: 'c1' } });
    await expect(svc.deleteChatMessage('e1', 'u1', 'm1')).resolves.toEqual({ id: 'm1' });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'm1' } }));
  });

  it('deleteChatMessage 404s a message from a different channel', async () => {
    const { svc, update } = makeChatService({ found: { channelId: 'other' } });
    await expect(svc.deleteChatMessage('e1', 'u1', 'm1')).rejects.toBeInstanceOf(NotFoundException);
    expect(update).not.toHaveBeenCalled();
  });

  it('deleteChatMessage 404s an unknown message', async () => {
    const { svc } = makeChatService({ found: null });
    await expect(svc.deleteChatMessage('e1', 'u1', 'nope')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

/**
 * Ticket-socket write scoping: a chat channel, poll, or Q&A question must belong
 * to the socket's pinned event, so a ticket for event A cannot act in event B by
 * passing a foreign id.
 */
describe('EngagementService.assertTargetInEvent', () => {
  function svcWith(overrides: Record<string, unknown>) {
    const prisma = {
      channel: { findUnique: jest.fn() },
      poll: { findUnique: jest.fn() },
      message: { findUnique: jest.fn() },
      ...overrides,
    };
    return new EngagementService(prisma as never);
  }

  it('passes a channel in the event', async () => {
    const svc = svcWith({ channel: { findUnique: jest.fn().mockResolvedValue({ eventId: 'e1' }) } });
    await expect(svc.assertTargetInEvent({ channelId: 'c1' }, 'e1')).resolves.toBeUndefined();
  });

  it('rejects a channel from another event', async () => {
    const svc = svcWith({ channel: { findUnique: jest.fn().mockResolvedValue({ eventId: 'other' }) } });
    await expect(svc.assertTargetInEvent({ channelId: 'c1' }, 'e1')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('passes a poll in the event', async () => {
    const svc = svcWith({
      poll: { findUnique: jest.fn().mockResolvedValue({ eventId: 'e1' }) },
    });
    await expect(svc.assertTargetInEvent({ pollId: 'p1' }, 'e1')).resolves.toBeUndefined();
  });

  it('rejects a poll from another event', async () => {
    const svc = svcWith({
      poll: { findUnique: jest.fn().mockResolvedValue({ eventId: 'other' }) },
    });
    await expect(svc.assertTargetInEvent({ pollId: 'p1' }, 'e1')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('rejects a question from another event', async () => {
    const svc = svcWith({
      message: { findUnique: jest.fn().mockResolvedValue({ channel: { eventId: 'other' } }) },
    });
    await expect(svc.assertTargetInEvent({ questionId: 'q1' }, 'e1')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('rejects a missing target', async () => {
    const svc = svcWith({ channel: { findUnique: jest.fn().mockResolvedValue(null) } });
    await expect(svc.assertTargetInEvent({ channelId: 'gone' }, 'e1')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
});

/**
 * redactDisplayName shortens attendee names for the public live feed so an
 * unauthenticated viewer cannot harvest a full guest list.
 */
describe('redactDisplayName', () => {
  it('keeps the first name and reduces the surname to an initial', () => {
    expect(redactDisplayName('Ada Obi')).toBe('Ada O.');
  });

  it('uses the last token for multi-part names', () => {
    expect(redactDisplayName('Ada Ngozi Obi')).toBe('Ada O.');
  });

  it('leaves a single-token name as-is', () => {
    expect(redactDisplayName('Ada')).toBe('Ada');
  });

  it('collapses extra whitespace before reducing', () => {
    expect(redactDisplayName('  Ada   Obi  ')).toBe('Ada O.');
  });

  it('uppercases the surname initial', () => {
    expect(redactDisplayName('ada obi')).toBe('ada O.');
  });

  it('returns null for an empty or missing name', () => {
    expect(redactDisplayName('')).toBeNull();
    expect(redactDisplayName('   ')).toBeNull();
    expect(redactDisplayName(null)).toBeNull();
    expect(redactDisplayName(undefined)).toBeNull();
  });
});

/**
 * Anonymous Q&A: an attendee can tick "Ask anonymously". The question is then
 * shown without any name or avatar in the public feed, and the flag is only
 * stored when the caller passes a strict boolean true.
 */
describe('EngagementService anonymous questions', () => {
  function makeQaService(rows: unknown[] = []) {
    const create = jest.fn().mockImplementation(({ data }) =>
      Promise.resolve({
        id: 'q-new',
        body: data.body,
        createdAt: new Date('2026-10-24T10:00:00Z'),
        replyToId: null,
        isAnonymous: data.isAnonymous,
        user: { id: 'u1', fullName: 'Ada Obi', avatarUrl: 'https://img/ada.png' },
      }),
    );
    const prisma = {
      channel: {
        findFirst: jest.fn().mockResolvedValue({ id: 'c1' }),
        findUnique: jest.fn().mockResolvedValue({ id: 'c1', eventId: 'e1' }),
      },
      message: { findMany: jest.fn().mockResolvedValue(rows), create },
    };
    return { svc: new EngagementService(prisma as never), create };
  }

  const row = (id: string, isAnonymous: boolean) => ({
    id,
    body: `question ${id}`,
    createdAt: new Date('2026-10-24T10:00:00Z'),
    isAnonymous,
    user: { fullName: 'Ada Obi', avatarUrl: 'https://img/ada.png' },
    replies: [],
    upvotes: [],
    _count: { upvotes: 0 },
  });

  it('shows an anonymous question with no name or avatar', async () => {
    const { svc } = makeQaService([row('q1', true)]);
    const q = (await svc.listQuestions('e1'))[0]!;
    expect(q.anonymous).toBe(true);
    expect(q.user).toEqual({ fullName: 'Anonymous', avatarUrl: null });
  });

  it('still shows the redacted name on an attributed question', async () => {
    const { svc } = makeQaService([row('q2', false)]);
    const q = (await svc.listQuestions('e1'))[0]!;
    expect(q.anonymous).toBe(false);
    expect(q.user.fullName).toBe('Ada O.');
  });

  it('stores the flag when asked anonymously and returns no name', async () => {
    const { svc, create } = makeQaService();
    const out = await svc.askQuestion({ eventId: 'e1', userId: 'u1', body: 'Hi', anonymous: true });
    expect(create.mock.calls[0][0].data.isAnonymous).toBe(true);
    expect(out.user).toEqual({ fullName: 'Anonymous', avatarUrl: null });
  });

  it('defaults to attributed when the flag is missing', async () => {
    const { svc, create } = makeQaService();
    await svc.askQuestion({ eventId: 'e1', userId: 'u1', body: 'Hi' });
    expect(create.mock.calls[0][0].data.isAnonymous).toBe(false);
  });
});

/**
 * Event-wide polls (migration 0030): a poll needs an event of this org, and a
 * session only if one is given, which must belong to that event.
 */
describe('EngagementService.createPoll', () => {
  function makePollService(opts: { event?: boolean; session?: boolean } = {}) {
    const create = jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'p1', ...data }));
    const prisma = {
      event: { findFirst: jest.fn().mockResolvedValue(opts.event === false ? null : { id: 'e1' }) },
      session: { findFirst: jest.fn().mockResolvedValue(opts.session ? { id: 's1' } : null) },
      poll: { create },
    };
    return { svc: new EngagementService(prisma as never), create };
  }

  it('creates an event-wide poll with no session', async () => {
    const { svc, create } = makePollService();
    await svc.createPoll({ orgId: 'o1', eventId: 'e1', question: ' Best talk? ', options: ['A', 'B'] });
    const data = create.mock.calls[0][0].data;
    expect(data.eventId).toBe('e1');
    expect(data.sessionId).toBeNull();
    expect(data.question).toBe('Best talk?');
  });

  it('attaches a session that belongs to the event', async () => {
    const { svc, create } = makePollService({ session: true });
    await svc.createPoll({ orgId: 'o1', eventId: 'e1', sessionId: 's1', question: 'Q', options: ['A', 'B'] });
    expect(create.mock.calls[0][0].data.sessionId).toBe('s1');
  });

  it('refuses a session from another event', async () => {
    const { svc, create } = makePollService({ session: false });
    await expect(
      svc.createPoll({ orgId: 'o1', eventId: 'e1', sessionId: 'sX', question: 'Q', options: ['A', 'B'] }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses another organization's event", async () => {
    const { svc, create } = makePollService({ event: false });
    await expect(
      svc.createPoll({ orgId: 'o1', eventId: 'eX', question: 'Q', options: ['A', 'B'] }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(create).not.toHaveBeenCalled();
  });

  it('needs between 2 and 8 non-empty options', async () => {
    const { svc } = makePollService();
    await expect(
      svc.createPoll({ orgId: 'o1', eventId: 'e1', question: 'Q', options: ['A', '  '] }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
