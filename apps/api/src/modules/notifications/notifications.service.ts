import { Inject, Injectable } from '@nestjs/common';
import { EMAIL_PROVIDER, SMS_PROVIDER, type EmailProvider, type SmsProvider } from './tokens';
import { isPlaceholderEmail } from '../../common/door-registration';
import {
  otpEmailTemplate,
  inviteEmailTemplate,
  signupCollisionNoticeTemplate,
  ticketConfirmationTemplate,
  receiptTemplate,
  refundTemplate,
  type TicketEmailTicket,
  type ReceiptLine,
} from './templates';

@Injectable()
export class NotificationsService {
  constructor(
    @Inject(EMAIL_PROVIDER) private readonly email: EmailProvider,
    @Inject(SMS_PROVIDER) private readonly sms: SmsProvider,
  ) {}

  /**
   * Single exit for every email. Door registration gives guests with no email a
   * placeholder address on a reserved domain (see common/door-registration).
   * Nothing may ever be sent to one, whichever path built the message, so the
   * guard lives here, below every template, rather than in each caller.
   */
  private async deliver(msg: Parameters<EmailProvider['send']>[0]): Promise<void> {
    if (isPlaceholderEmail(msg.to)) return;
    await this.email.send(msg);
  }

  async sendOtpEmail(to: string, code: string): Promise<void> {
    const { subject, html, text } = otpEmailTemplate(code);
    await this.deliver({ to, subject, html, text });
  }

  async sendOtpSms(to: string, code: string): Promise<void> {
    await this.sms.send({
      to,
      body: `Your Orkora verification code is ${code}. It expires in 10 minutes.`,
    });
  }

  async sendInviteEmail(to: string, orgName: string, acceptUrl: string): Promise<void> {
    const { subject, html, text } = inviteEmailTemplate(orgName, acceptUrl);
    await this.deliver({ to, subject, html, text });
  }

  /**
   * Notice sent to a verified account when a signup is attempted with their
   * email. Part of the non-enumerating signup flow (auth.service.ts).
   * Failure here must not surface back to the caller; see the catch in
   * AuthService.sendSignupCollisionNoticeQuietly.
   */
  async sendSignupCollisionNotice(to: string): Promise<void> {
    const { subject, html, text } = signupCollisionNoticeTemplate();
    await this.deliver({ to, subject, html, text });
  }

  async sendTicketConfirmationEmail(
    to: string,
    input: {
      eventTitle: string;
      eventDateLine: string;
      eventCode?: string;
      tickets: TicketEmailTicket[];
      venue?: { name?: string | null; address?: string | null; joinUrl?: string | null };
    },
  ): Promise<void> {
    const { subject, html, text } = ticketConfirmationTemplate(input);
    await this.deliver({ to, subject, html, text });
  }

  /**
   * Payment receipt (financial record), emailed alongside the ticket
   * confirmation when an order is marked paid. Amounts are pre-formatted by the
   * caller (via `formatMoney`) so each currency's decimals are already correct.
   */
  async sendReceiptEmail(
    to: string,
    input: {
      orderId: string;
      eventTitle: string;
      orgName: string;
      paidAtLine: string;
      provider: string;
      totalFormatted: string;
      lines: ReceiptLine[];
    },
  ): Promise<void> {
    const { subject, html, text } = receiptTemplate(input);
    await this.deliver({ to, subject, html, text });
  }

  /**
   * Refund confirmation, emailed to the attendee once a refund has settled.
   * Caller is responsible for idempotency: payments.service.markOrderRefunded
   * inserts a `notification_log (orderId, 'refund')` row inside the same
   * transaction that flips the order, so a competing settlement path that
   * tries to send the same email hits the unique constraint and skips it.
   */
  async sendRefundEmail(
    to: string,
    input: {
      orderId: string;
      eventTitle: string;
      orgName: string;
      refundedAtLine: string;
      provider: string;
      totalFormatted: string;
    },
  ): Promise<void> {
    const { subject, html, text } = refundTemplate(input);
    await this.deliver({ to, subject, html, text });
  }
}
