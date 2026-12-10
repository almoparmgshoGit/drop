import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import * as nodemailer from 'nodemailer';
import { IntegrationsService } from './integrations.service';

const DEFAULT_PORT = 465;
const DEFAULT_FROM_NAME = 'دروب الهجرة';
const SEND_TIMEOUT_MS = 20_000;
export const EMAIL_PATTERN = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]{2,}$/;

export type MailAttachment = { filename: string; content: Buffer; contentType: string; cid?: string };
export type MailMessage = { to: string; subject: string; html: string; text: string; attachments?: MailAttachment[] };

/** Sends email through the SMTP account saved on the integrations page. Nothing is sent while it is not set. */
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);

  constructor(private integrations: IntegrationsService) {}

  private async account() {
    const [host, port, user, password, from, fromName] = await Promise.all(
      ['smtpHost', 'smtpPort', 'smtpUser', 'smtpPassword', 'emailFrom', 'emailFromName'].map((key) => this.integrations.value(key)),
    );
    if (!host || !user || !password) return null;
    const portNumber = Number(port) || DEFAULT_PORT;
    return { host, port: portNumber, user, password, from: from || user, fromName: fromName || DEFAULT_FROM_NAME };
  }

  async isConfigured() {
    return !!(await this.account());
  }

  /** The address the customer sees in «From», for the panel's preview. */
  async sender() {
    const account = await this.account();
    return account ? `${account.fromName} <${account.from}>` : null;
  }

  async send(message: MailMessage) {
    if (!EMAIL_PATTERN.test(message.to)) throw new BadRequestException('عنوان البريد غير صحيح');
    const account = await this.account();
    if (!account) throw new ServiceUnavailableException('إرسال البريد غير مفعّل: أدخل إعدادات SMTP من الإعدادات ← الربط والتكامل');
    const transport = nodemailer.createTransport({
      host: account.host,
      port: account.port,
      // 465 speaks TLS from the start; any other port upgrades with STARTTLS, which is then required.
      secure: account.port === 465,
      requireTLS: account.port !== 465,
      auth: { user: account.user, pass: account.password },
      connectionTimeout: SEND_TIMEOUT_MS,
      greetingTimeout: SEND_TIMEOUT_MS,
      socketTimeout: SEND_TIMEOUT_MS,
    });
    try {
      const info = await transport.sendMail({
        from: { name: account.fromName, address: account.from },
        to: message.to,
        subject: message.subject,
        html: message.html,
        text: message.text,
        attachments: message.attachments?.map((file) => ({ filename: file.filename, content: file.content, contentType: file.contentType, cid: file.cid })),
      });
      return { messageId: info.messageId as string };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Email not sent: ${reason}`);
      throw new ServiceUnavailableException(`تعذر إرسال البريد من خادم SMTP: ${reason}`);
    } finally {
      transport.close();
    }
  }
}
