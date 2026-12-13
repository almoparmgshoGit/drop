import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { cityPermissionsOf, EXTRA_RANKS_SELECT, holdsPermissionWhere, permissionsOf } from '../../common/permissions';
import { formatSar, NotificationsService } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { RedisService } from '../../common/services/redis.service';
import { CITIES_ALL } from '../../common/utils/city-scope.util';
import { RIYADH_OFFSET_MS } from '../../common/utils/time.util';
import { toSar } from '../bookings/bookings.service';
import { UncollectedService } from './uncollected.service';

const MINUTE_MS = 60_000;
const STARTUP_DELAY_MS = 45_000;
const LOCK_KEY = 'lock:uncollected-reminder';
const LOCK_TTL_SECONDS = 55;
/** Sent each morning from this hour in Riyadh. */
const SEND_HOUR = 9;
const LOG_PREFIX = 'uncollected-reminder:';
const KEY = 'collections.uncollected_decide';

/**
 * Every morning, whoever holds collections.uncollected_decide hears how many bookings of the branches they reach are still
 * owing after their trips ended («مبالغ غير محصّلة بعد انتهاء الرحلة تنتظر قرارك»): their own branch, every branch of their
 * cities when the permission is «مدينته» (and those cities' app and marketer bookings), everything for an admin or cities.all.
 * A minute sweep under a redis lock, the day claimed in TripReminderLog in the same transaction, like the weekly report.
 */
@Injectable()
export class UncollectedReminderService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(UncollectedReminderService.name);
  private timers: NodeJS.Timeout[] = [];
  private running = false;

  constructor(
    private prisma: PrismaService,
    private redis: RedisService,
    private uncollected: UncollectedService,
    private notifications: NotificationsService,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    const startup = setTimeout(() => this.tick(), STARTUP_DELAY_MS);
    startup.unref();
    const timer = setInterval(() => this.tick(), MINUTE_MS);
    timer.unref();
    this.timers.push(startup, timer);
  }

  onModuleDestroy() {
    this.timers.forEach((timer) => clearTimeout(timer));
  }

  private async tick() {
    if (this.running) return;
    this.running = true;
    let locked = false;
    try {
      const local = new Date(Date.now() + RIYADH_OFFSET_MS);
      if (local.getUTCHours() < SEND_HOUR) return;
      const day = local.toISOString().slice(0, 10);
      if (await this.prisma.tripReminderLog.findUnique({ where: { key: `${LOG_PREFIX}${day}` } })) return;
      locked = await this.redis.setnx(LOCK_KEY, String(process.pid), LOCK_TTL_SECONDS);
      if (!locked) return;
      await this.send(day);
    } catch (err) {
      this.logger.error(`Uncollected reminder failed: ${(err as Error).message}`);
    } finally {
      if (locked) await this.redis.del(LOCK_KEY).catch(() => undefined);
      this.running = false;
    }
  }

  /** Sends the day's reminder unless it went out already. True when this call sent it. */
  async send(day: string) {
    const groups = await this.uncollected.waitingByBranch();
    const staff = groups.length
      ? await this.prisma.user.findMany({
          where: { ...holdsPermissionWhere([KEY]), blockedAt: null },
          select: {
            id: true,
            role: true,
            branchId: true,
            branch: { select: { cityId: true } },
            cityRoles: { select: { cityId: true } },
            extraPermissions: true,
            revokedPermissions: true,
            canSupervise: true,
            canDrive: true,
            rank: { select: { permissions: true, canSupervise: true, canDrive: true, job: { select: { permissions: true } } } },
            extraRanks: EXTRA_RANKS_SELECT,
          },
        })
      : [];
    const messages: { userId: string; message: string }[] = [];
    for (const user of staff) {
      const held = permissionsOf(user);
      if (!held.includes(KEY)) continue;
      const everywhere = user.role === 'ADMIN' || held.includes(CITIES_ALL);
      const cityLevel = cityPermissionsOf(user).includes(KEY);
      const cities = new Set([user.branch?.cityId, ...user.cityRoles.map((row) => row.cityId)].filter((id): id is string => !!id));
      const reached = groups.filter((group) => everywhere || (group.branchId && group.branchId === user.branchId) || (cityLevel && !!group.cityId && cities.has(group.cityId)));
      const count = reached.reduce((sum, group) => sum + group.count, 0);
      if (count === 0) continue;
      const amount = reached.reduce((sum, group) => sum + group.amount, 0);
      messages.push({ userId: user.id, message: `مبالغ غير محصّلة بعد انتهاء الرحلة تنتظر قرارك (${count} حجز، ${formatSar(toSar(amount))}). افتح «غير محصّل بعد الرحلة» لتقرر: خصم من راتب الموظف أو إعفاء.` });
    }
    return this.prisma.$transaction(async (tx) => {
      const claimed = await tx.tripReminderLog.createMany({ data: [{ key: `${LOG_PREFIX}${day}` }], skipDuplicates: true });
      if (claimed.count === 0) return false;
      for (const row of messages) await this.notifications.toUser(tx, 'UNCOLLECTED_AWAITING_DECISION', row.userId, { message: row.message });
      if (messages.length) this.logger.log(`Uncollected reminder sent to ${messages.length} employees for ${day}`);
      return true;
    });
  }
}
