import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { TurnstileService, honeypotTripped } from '../../common/outbound/turnstile';
import { requestIp } from '../../common/outbound/ip';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsIn, IsOptional, IsString, Length } from 'class-validator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { CurrentUser, type AuthUser } from '../../common/decorators/current-user.decorator';
import {
  OrgAttendeeListQueryDto,
  OrgRegistrationListQueryDto,
  RegisterAttendeesDto,
  RegistrationListQueryDto,
  VipRegisterDto,
} from './dto/registration.dto';
import { DoorConfigDto, DoorRecentQueryDto, DoorRegisterDto } from './dto/door-registration.dto';
import { DoorRegistrationsService } from './door-registrations.service';
import { RegistrationsService } from './registrations.service';

/**
 * Public-facing registration. No auth: an attendee with the event code can
 * register straight from the public landing page or the mobile app.
 */
@ApiTags('registrations')
@Controller('events')
export class PublicRegistrationsController {
  constructor(
    private readonly service: RegistrationsService,
    private readonly turnstile?: TurnstileService,
  ) {}

  /** Honeypot and CAPTCHA in front of both public registration paths. */
  private async botCheck(dto: { captchaToken?: string; hpField?: string }, ip: string, where: string) {
    if (honeypotTripped(dto.hpField, where)) {
      throw new BadRequestException('Registration could not be completed. Please try again.');
    }
    await this.turnstile?.enforce(dto.captchaToken, ip);
  }

  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @Post('by-code/:code/register')
  @HttpCode(201)
  async register(@Param('code') code: string, @Body() dto: RegisterAttendeesDto, @Req() req?: Request) {
    const ip = requestIp(req);
    await this.botCheck(dto, ip, 'register');
    const { captchaToken: _t, hpField: _w, ...rest } = dto;
    return this.service.register(code, rest as RegisterAttendeesDto, { ip });
  }

  /**
   * VIP express registration. Name + email only, gated by the event's shared
   * VIP token. Throttled to blunt token guessing.
   */
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @Post('by-code/:code/vip-register')
  @HttpCode(201)
  async registerVip(@Param('code') code: string, @Body() dto: VipRegisterDto, @Req() req?: Request) {
    const ip = requestIp(req);
    await this.botCheck(dto, ip, 'vip-register');
    const { captchaToken: _t, hpField: _w, ...rest } = dto;
    return this.service.registerVip(code, rest as VipRegisterDto, { ip });
  }
}

/**
 * Public ticket lookup by code. The unique ticket code arrives in the
 * confirmation email; sharing the URL is intentional within a small group
 * but the QR token bound to the ticket is what actually authorises check-in.
 */
class CardAnalyticsDto {
  @IsString()
  @IsIn([
    'shareable_card.generated',
    'shareable_card.viewed',
    'shareable_card.downloaded',
    'install_prompt.shown',
    'install_prompt.installed',
    'install_prompt.dismissed',
  ])
  kind!: string;

  @IsOptional()
  @IsString()
  @Length(0, 120)
  source?: string;

  @IsOptional()
  @IsString()
  @Length(0, 64)
  visitor?: string;
}

@ApiTags('tickets')
@Controller('tickets')
export class TicketsController {
  constructor(private readonly service: RegistrationsService) {}

  @Get('by-code/:code')
  getByCode(@Param('code') code: string) {
    return this.service.getTicketByCode(code);
  }

  // Safe share payload (no qrToken) for the shareable card + share landing page.
  @Get(':code/share')
  getShare(@Param('code') code: string) {
    return this.service.getTicketShare(code);
  }

  // Public, fire-and-forget Shareable Card analytics (generated/downloaded).
  // Resolves the owning brand from the ticket code. Returns 202 regardless.
  @Post(':code/card-analytics')
  @HttpCode(202)
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  recordCardAnalytics(@Param('code') code: string, @Body() dto: CardAnalyticsDto) {
    return this.service.recordCardAnalytics(code, dto);
  }
}

/**
 * Authenticated attendee endpoints. Returns tickets attached to the signed-in
 * user across every event they registered for.
 */
@ApiTags('me')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller('me')
export class MeRegistrationsController {
  constructor(private readonly service: RegistrationsService) {}

  @Get('tickets')
  myTickets(@CurrentUser() user: AuthUser) {
    return this.service.listMyTickets(user.userId);
  }
}

/**
 * Organizer-side registrations list, scoped by org and event.
 */
@ApiTags('organizer-registrations')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Controller('organizations/:orgId/events/:eventId/registrations')
export class OrganizerRegistrationsController {
  constructor(private readonly service: RegistrationsService) {}

  @Get()
  @Roles('staff')
  list(
    @Param('orgId') orgId: string,
    @Param('eventId') eventId: string,
    @Query() query: RegistrationListQueryDto,
  ) {
    return this.service.listForOrgEvent(orgId, eventId, query);
  }

  // Delivery-outage recovery: re-send ticket confirmation emails to confirmed
  // registrations created since a given moment. Dry-run by default (reports a
  // count, sends nothing); pass { dryRun: false } to actually send. Admin-only
  // because it fans out email to attendees.
  @Post('resend-confirmations')
  @Roles('admin')
  resendConfirmations(
    @Param('orgId') orgId: string,
    @Param('eventId') eventId: string,
    @Body() body: { since?: string; dryRun?: boolean },
  ) {
    return this.service.resendTicketConfirmations(orgId, eventId, body ?? {});
  }
}

/**
 * Org-wide registrations and attendees endpoints. These power the four
 * sidebar pages that span every event the org owns.
 */
@ApiTags('organizer-org-registrations')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Controller('organizations/:orgId')
export class OrgRegistrationsController {
  constructor(private readonly service: RegistrationsService) {}

  @Get('registrations')
  @Roles('staff')
  listRegistrations(
    @Param('orgId') orgId: string,
    @Query() query: OrgRegistrationListQueryDto,
  ) {
    return this.service.listForOrg(orgId, query);
  }

  @Get('attendees')
  @Roles('staff')
  listAttendees(
    @Param('orgId') orgId: string,
    @Query() query: OrgAttendeeListQueryDto,
  ) {
    return this.service.attendeesForOrg(orgId, query);
  }

  @Get('attendees/:userId')
  @Roles('staff')
  attendeeDetail(@Param('orgId') orgId: string, @Param('userId') userId: string) {
    return this.service.attendeeDetailForOrg(orgId, userId);
  }
}

/**
 * Check-in endpoints: scanner-app POSTs the verified QR token, server-side
 * verifies the HMAC, looks up the ticket, and flips it to checked-in.
 * Tenancy enforced via RolesGuard.
 */
@ApiTags('checkin')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Controller('organizations/:orgId/events/:eventId/checkin')
export class CheckinController {
  constructor(private readonly service: RegistrationsService) {}

  @Post()
  @Roles('staff')
  checkIn(
    @Param('orgId') orgId: string,
    @Param('eventId') eventId: string,
    @Body() body: { qrToken: string },
  ) {
    return this.service.checkIn(orgId, eventId, body.qrToken);
  }

  // Manual check-in by the short ticket code, for when no camera is available.
  @Post('by-code')
  @Roles('staff')
  checkInByCode(
    @Param('orgId') orgId: string,
    @Param('eventId') eventId: string,
    @Body() body: { code: string },
  ) {
    return this.service.checkInByCode(orgId, eventId, body.code);
  }

  // Manual check-in by ticket id, chosen from the attendee roster. For
  // registrants who have neither a QR nor a code to hand (e.g. they never
  // received their ticket email during a delivery outage): staff match the
  // person to the registration list by photo ID, then check them in directly.
  @Post('by-ticket')
  @Roles('staff')
  checkInByTicketId(
    @Param('orgId') orgId: string,
    @Param('eventId') eventId: string,
    @Body() body: { ticketId: string },
  ) {
    return this.service.checkInByTicketId(orgId, eventId, body.ticketId);
  }

  // Undo a check-in (mis-scan recovery): revert a checked-in ticket to issued.
  @Post('undo')
  @Roles('staff')
  undoCheckIn(
    @Param('orgId') orgId: string,
    @Param('eventId') eventId: string,
    @Body() body: { ticketId: string },
  ) {
    return this.service.undoCheckIn(orgId, eventId, body.ticketId);
  }

  @Get('stats')
  @Roles('staff')
  stats(@Param('orgId') orgId: string, @Param('eventId') eventId: string) {
    return this.service.getCheckinStats(orgId, eventId);
  }
}

/**
 * Door registration: staff register guests at the point of entry (see
 * DOOR_REGISTRATION.md). Staff-level for the screen itself; changing the
 * event's mode and locations needs organizer. Every route is scoped to the org
 * in the path by RolesGuard, and the service re-checks the event belongs to it.
 */
@ApiTags('door-registration')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Controller('organizations/:orgId/events/:eventId/door')
export class DoorRegistrationsController {
  constructor(private readonly door: DoorRegistrationsService) {}

  // Many staff share one venue network, so the cap is generous. The service
  // makes retries safe (requestId) and blocks duplicate households (phone).
  @Throttle({ default: { ttl: 60_000, limit: 300 } })
  @Post('registrations')
  @HttpCode(201)
  @Roles('staff')
  register(
    @Param('orgId') orgId: string,
    @Param('eventId') eventId: string,
    @Body() dto: DoorRegisterDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.door.register(orgId, eventId, user.userId, dto);
  }

  @Get('registrations')
  @Roles('staff')
  recent(
    @Param('orgId') orgId: string,
    @Param('eventId') eventId: string,
    @Query() query: DoorRecentQueryDto,
  ) {
    return this.door.recent(orgId, eventId, query);
  }

  // Undo an entry made by mistake. Frees the phone number and the seat.
  @Post('registrations/:registrationId/cancel')
  @HttpCode(200)
  @Roles('staff')
  cancel(
    @Param('orgId') orgId: string,
    @Param('eventId') eventId: string,
    @Param('registrationId') registrationId: string,
  ) {
    return this.door.cancel(orgId, eventId, registrationId);
  }

  @Get('summary')
  @Roles('staff')
  summary(@Param('orgId') orgId: string, @Param('eventId') eventId: string) {
    return this.door.summary(orgId, eventId);
  }

  @Get('config')
  @Roles('staff')
  getConfig(@Param('orgId') orgId: string, @Param('eventId') eventId: string) {
    return this.door.getConfig(orgId, eventId);
  }

  @Put('config')
  @Roles('organizer')
  updateConfig(
    @Param('orgId') orgId: string,
    @Param('eventId') eventId: string,
    @Body() dto: DoorConfigDto,
  ) {
    return this.door.updateConfig(orgId, eventId, dto);
  }
}
