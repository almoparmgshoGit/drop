import { Injectable, Logger } from '@nestjs/common';
import { normalizeSaudiPhone } from '../utils/phone.util';
import { IntegrationsService, SMS_PROVIDER_KEY } from './integrations.service';

const TIMEOUT_MS = 15_000;
/** Most gateways take a list per request; this keeps each request well under their limits. */
const BATCH = 100;

type SmsConfig = { provider: 'taqnyat' | 'msegat' | 'unifonic'; apiKey: string; sender: string; username: string | null };

export interface SmsResult {
  sent: number;
  failed: number;
  /** The provider's own words when a batch was refused, never a phone number. */
  error?: string;
}

/**
 * Plain text messages by SMS through the gateway chosen in the settings' integrations page. Sends are best effort and
 * happen after the action that asked for them committed, so a gateway that is down never rolls an office action back.
 */
@Injectable()
export class SmsService {
  private readonly logger = new Logger('SMS');

  constructor(private integrations: IntegrationsService) {}

  private async config(): Promise<SmsConfig | null> {
    const [provider, apiKey, sender, username] = await Promise.all([
      this.integrations.value(SMS_PROVIDER_KEY),
      this.integrations.value('smsApiKey'),
      this.integrations.value('smsSender'),
      this.integrations.value('smsUsername'),
    ]);
    if ((provider !== 'taqnyat' && provider !== 'msegat' && provider !== 'unifonic') || !apiKey || !sender) return null;
    if (provider === 'msegat' && !username) return null;
    return { provider, apiKey, sender, username };
  }

  async isEnabled() {
    return (await this.config()) !== null;
  }

  async send(phones: (string | null | undefined)[], text: string): Promise<SmsResult> {
    const config = await this.config();
    const numbers = [
      ...new Set(
        phones.flatMap((phone) => {
          if (!phone) return [];
          try {
            // Gateways want the international number without the plus.
            return [normalizeSaudiPhone(phone).slice(1)];
          } catch {
            return [];
          }
        }),
      ),
    ];
    if (!config) return { sent: 0, failed: numbers.length, error: 'لم يُربط مزوّد SMS بعد' };
    const result: SmsResult = { sent: 0, failed: 0 };
    for (let i = 0; i < numbers.length; i += BATCH) {
      const batch = numbers.slice(i, i + BATCH);
      try {
        await this.sendBatch(config, batch, text);
        result.sent += batch.length;
      } catch (error) {
        result.failed += batch.length;
        result.error = (error as Error).message.slice(0, 200);
        this.logger.warn(`${config.provider} refused a batch: ${result.error}`);
      }
    }
    return result;
  }

  private async sendBatch(config: SmsConfig, numbers: string[], text: string) {
    if (config.provider === 'taqnyat') {
      const { status, body } = await this.post('https://api.taqnyat.sa/v1/messages', { recipients: numbers, body: text, sender: config.sender }, { Authorization: `Bearer ${config.apiKey}` });
      if (status < 200 || status >= 300) throw new Error(`HTTP ${status}: ${describe(body)}`);
      return;
    }
    if (config.provider === 'msegat') {
      const { status, body } = await this.post('https://www.msegat.com/gw/sendsms.php', {
        userName: config.username,
        apiKey: config.apiKey,
        numbers: numbers.join(','),
        userSender: config.sender,
        msg: text,
        msgEncoding: 'UTF8',
      });
      // Msegat answers 200 with its own code; "1" (or M0000) means accepted.
      if (status < 200 || status >= 300 || !['1', 'M0000'].includes(String(body.code))) throw new Error(`HTTP ${status}: ${describe(body)}`);
      return;
    }
    // Unifonic takes one recipient per request.
    for (const number of numbers) {
      const form = new URLSearchParams({ AppSid: config.apiKey, SenderID: config.sender, Body: text, Recipient: number });
      const response = await fetch('https://el.cloud.unifonic.com/rest/SMS/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: form.toString(),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'manual',
      });
      const body = parse(await response.text());
      if (!response.ok || body.success === false || body.success === 'false') throw new Error(`HTTP ${response.status}: ${describe(body)}`);
    }
  }

  private async post(url: string, payload: Record<string, unknown>, headers: Record<string, string> = {}) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      // The key must never follow a redirect to another host.
      redirect: 'manual',
    });
    return { status: response.status, body: parse(await response.text()) };
  }
}

function parse(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The provider's message only, so no number or text of the message reaches the log. */
function describe(body: Record<string, unknown>) {
  const message = body.message ?? body.Message ?? body.errorCode ?? body.code;
  return typeof message === 'string' || typeof message === 'number' ? String(message).slice(0, 200) : 'no message';
}
