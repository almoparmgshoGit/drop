import { Body, Controller, ForbiddenException, Headers, HttpCode, Module, Post, ServiceUnavailableException } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import * as crypto from 'crypto';
import { Public } from '../../common/decorators/auth.decorators';
import { PrismaService } from '../../common/services/prisma.service';
import { PushService } from '../../common/services/push.service';

/** The event the customer app reads to look for the update at once instead of opening a screen. */
export const APP_UPDATE_EVENT = 'APP_UPDATE';

const DEFAULT_TITLE = 'تحديث جديد لتطبيق دروب الهجرة';
const DEFAULT_BODY = 'افتح التطبيق لتحصل على آخر التحسينات.';

export class NotifyAppUpdateDto {
  @IsOptional() @IsString() @MaxLength(120) title?: string;
  @IsOptional() @IsString() @MaxLength(300) body?: string;
}

/**
 * Called by `npm run update` (durob-app/scripts/publish-update.js) right after an over-the-air update is published: every
 * phone signed in to the customer app gets one push saying an update is out. No user signs this call; the shared secret
 * OTA_NOTIFY_TOKEN does, and without it on the server the route stays shut.
 */
@ApiTags('App updates')
@Controller('app-updates')
export class AppUpdatesController {
  constructor(
    private prisma: PrismaService,
    private push: PushService,
  ) {}

  @Public()
  @Post('notify')
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Push «يوجد تحديث» to every customer-app phone (publish script only, X-Ota-Token)' })
  async notify(@Headers('x-ota-token') provided: string | undefined, @Body() dto: NotifyAppUpdateDto) {
    const expected = process.env.OTA_NOTIFY_TOKEN ?? '';
    if (expected.length < 32) throw new ServiceUnavailableException('OTA_NOTIFY_TOKEN غير مضبوط على السيرفر');
    const a = Buffer.from(provided ?? '');
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new ForbiddenException();

    // The panel's «صامت» update mode means customers are not told: no push either.
    const rows = await this.prisma.setting.findMany({ where: { key: { in: ['otaMode', 'otaMessage'] } } });
    const setting = Object.fromEntries(rows.map((row) => [row.key, row.value]));
    if (setting.otaMode === 'SILENT') return { sent: false, reason: 'SILENT', devices: 0 };

    const devices = await this.push.broadcastToApp('customer', {
      event: APP_UPDATE_EVENT,
      title: dto.title?.trim() || DEFAULT_TITLE,
      // The note the panel shows with the update, when the office wrote one.
      body: dto.body?.trim() || setting.otaMessage?.trim() || DEFAULT_BODY,
    });
    return { sent: true, devices };
  }
}

@Module({ controllers: [AppUpdatesController] })
export class AppUpdatesModule {}
