import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma, UrgentBroadcastRoles, UrgentBroadcastScope } from '@prisma/client';
import { NOTIFICATION_CATALOG, renderTemplate } from '../../common/notification-catalog';
import { NotificationsService, templateWording } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { PushService } from '../../common/services/push.service';
import { cityTripWhere, servedCity, tripInCity } from '../../common/utils/branch-city.util';
import { riyadhDate, riyadhDayRange } from '../../common/utils/time.util';
import { scopeBranchIds, scopeFor } from '../../common/utils/permission-scope.util';

export interface BroadcastActor {
  userId: string;
  role: string;
  permissions: string[];
  name?: string | null;
}

export interface CreateBroadcastInput {
  message: string;
  scope: UrgentBroadcastScope;
  roles?: UrgentBroadcastRoles;
  tripId?: string;
  branchId?: string;
  priority?: 'HIGH' | 'NORMAL';
}

const EVENT = 'CREW_URGENT_BROADCAST' as const;
const DAY_MS = 24 * 60 * 60_000;
/** A high-priority broadcast calls again every two minutes (the design's «يُعاد تشغيل البث كل دقيقتين») for half an hour. */
const REPEAT_EVERY_MS = 2 * 60_000;
const REPEAT_FOR_MS = 30 * 60_000;
const SWEEP_MS = 30_000;
/** After this, an unconfirmed broadcast no longer covers the app: it is history, not news. */
const PENDING_FOR_MS = 12 * 60 * 60_000;
const LIST_LIMIT = 40;
const ON_ROAD = ['AT_POINT', 'ON_ROAD', 'STOPPED'] as const;

type CrewRole = 'SUPERVISOR' | 'DRIVER';
type Recipient = { userId: string; userName: string; phone: string | null; crewRole: CrewRole; tripId: string | null; tripCode: string | null };

const RECEIPT_SELECT = {
  id: true,
  userId: true,
  userName: true,
  phone: true,
  crewRole: true,
  tripId: true,
  tripCode: true,
  deliveredAt: true,
  acknowledgedAt: true,
} satisfies Prisma.UrgentBroadcastReceiptSelect;

const TRIP_CREW_SELECT = {
  id: true,
  tripCode: true,
  origin: true,
  ownerCityId: true,
  destination: true,
  departureTime: true,
  drivers: { select: { user: { select: { id: true, name: true, phone: true } } } },
  supervisors: { select: { user: { select: { id: true, name: true, phone: true } } } },
} satisfies Prisma.TripSelect;
type TripCrew = Prisma.TripGetPayload<{ select: typeof TRIP_CREW_SELECT }>;

@Injectable()
export class UrgentBroadcastsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(UrgentBroadcastsService.name);
  private timer: NodeJS.Timeout | null = null;
  private sweeping = false;

  constructor(
    private prisma: PrismaService,
    private notifications: NotificationsService,
    private push: PushService,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    this.timer = setInterval(() => void this.repeatDue(), SWEEP_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  // ───────────────────────── who it reaches ─────────────────────────

  /** The trips of today the operations room watches: leaving today, plus any still on the road from the days before. */
  private async todayTrips(actor: BroadcastActor) {
    const range = riyadhDayRange(riyadhDate(new Date()))!;
    const city = await servedCity(this.prisma, actor);
    const window: Prisma.TripWhereInput = {
      tripStatus: 'PUBLISHED',
      OR: [
        { departureTime: { gte: range.start, lt: range.end } },
        { liveStatus: { in: [...ON_ROAD] }, departureTime: { lt: range.start, gte: new Date(range.start.getTime() - 3 * DAY_MS) } },
      ],
    };
    return this.prisma.trip.findMany({ where: { AND: [window, city ? cityTripWhere(city) : {}] }, orderBy: { departureTime: 'asc' }, take: 200, select: TRIP_CREW_SELECT });
  }

  private crewOf(trips: TripCrew[]): Recipient[] {
    const byUser = new Map<string, Recipient>();
    for (const trip of trips) {
      const tripCode = trip.tripCode;
      // A supervisor who also drives is counted as the supervisor, the one who answers for the bus.
      for (const { user } of trip.supervisors) {
        if (!byUser.has(user.id)) byUser.set(user.id, { userId: user.id, userName: user.name ?? user.phone, phone: user.phone, crewRole: 'SUPERVISOR', tripId: trip.id, tripCode });
      }
      for (const { user } of trip.drivers) {
        if (!byUser.has(user.id)) byUser.set(user.id, { userId: user.id, userName: user.name ?? user.phone, phone: user.phone, crewRole: 'DRIVER', tripId: trip.id, tripCode });
      }
    }
    return [...byUser.values()];
  }

  private async branchCrew(branchId: string): Promise<Recipient[]> {
    const staff = await this.prisma.user.findMany({
      where: {
        branchId,
        role: { not: 'PASSENGER' },
        // By the account's own marks, or by any of their ranks (the primary one or an additional one).
        OR: [
          { canDrive: true },
          { canSupervise: true },
          { rank: { canDrive: true } },
          { rank: { canSupervise: true } },
          { rank: { job: { tripRole: { in: ['DRIVER', 'SUPERVISOR'] } } } },
          { extraRanks: { some: { rank: { OR: [{ canDrive: true }, { canSupervise: true }, { job: { tripRole: { in: ['DRIVER', 'SUPERVISOR'] } } }] } } } },
        ],
        NOT: { driverProfile: { is: { isActive: false } } },
      },
      select: {
        id: true,
        name: true,
        phone: true,
        canSupervise: true,
        rank: { select: { canSupervise: true, job: { select: { tripRole: true } } } },
        extraRanks: { select: { rank: { select: { canSupervise: true, job: { select: { tripRole: true } } } } } },
      },
    });
    const supervises = (rank: { canSupervise: boolean; job: { tripRole: string } } | null) => !!rank && (rank.canSupervise || rank.job.tripRole === 'SUPERVISOR');
    return staff.map((user) => ({
      userId: user.id,
      userName: user.name ?? user.phone,
      phone: user.phone,
      crewRole: user.canSupervise || supervises(user.rank) || user.extraRanks.some((held) => supervises(held.rank)) ? 'SUPERVISOR' : 'DRIVER',
      tripId: null,
      tripCode: null,
    }));
  }

  /** What the sending screens offer: today's trips with their crew counts, and the branches the sender may choose. */
  async options(actor: BroadcastActor) {
    const [trips, city, me] = await Promise.all([
      this.todayTrips(actor),
      servedCity(this.prisma, actor),
      this.prisma.user.findUnique({ where: { id: actor.userId }, select: { branchId: true } }),
    ]);
    const branches = await this.prisma.branch.findMany({
      // Someone limited to their branch's city may only call their own branch's crews.
      where: city ? { id: me?.branchId ?? '' } : {},
      orderBy: { name: 'asc' },
      select: { id: true, name: true },
    });
    return {
      trips: trips.map((trip) => ({
        id: trip.id,
        tripCode: trip.tripCode,
        origin: trip.origin,
        destination: trip.destination,
        departureTime: trip.departureTime,
        supervisors: trip.supervisors.length,
        drivers: trip.drivers.length,
      })),
      branches,
    };
  }

  private async resolve(actor: BroadcastActor, input: CreateBroadcastInput) {
    if (input.scope === 'TODAY') return { recipients: this.crewOf(await this.todayTrips(actor)), scopeLabel: 'طواقم رحلات اليوم', tripId: null, branchId: null };
    if (input.scope === 'TRIP') {
      if (!input.tripId) throw new BadRequestException('اختر الرحلة');
      const trip = await this.prisma.trip.findUnique({
        where: { id: input.tripId },
        select: { ...TRIP_CREW_SELECT, departureAreas: { select: { city: true } }, destinationStops: { select: { city: true } } },
      });
      if (!trip) throw new NotFoundException('الرحلة غير موجودة');
      const city = await servedCity(this.prisma, actor);
      if (city && !tripInCity(trip, city)) throw new ForbiddenException('هذه الرحلة خارج فرعك');
      return { recipients: this.crewOf([trip]), scopeLabel: `طاقم رحلة ${trip.tripCode}`, tripId: trip.id, branchId: null };
    }
    if (!input.branchId) throw new BadRequestException('اختر الفرع');
    const branch = await this.prisma.branch.findUnique({ where: { id: input.branchId }, select: { id: true, name: true } });
    if (!branch) throw new NotFoundException('الفرع غير موجود');
    if (await servedCity(this.prisma, actor)) {
      const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { branchId: true } });
      if (me?.branchId !== branch.id) throw new ForbiddenException('يمكنك البث لطواقم فرعك فقط');
    }
    return { recipients: await this.branchCrew(branch.id), scopeLabel: `طواقم ${branch.name}`, tripId: null, branchId: branch.id };
  }

  // ───────────────────────── the sender ─────────────────────────

  async create(actor: BroadcastActor, input: CreateBroadcastInput) {
    const message = input.message?.trim();
    if (!message) throw new BadRequestException('اكتب نص البث');
    const roles = input.roles ?? 'ALL';
    const resolved = await this.resolve(actor, input);
    const recipients = resolved.recipients
      .filter((row) => row.userId !== actor.userId)
      .filter((row) => roles === 'ALL' || (roles === 'DRIVERS' ? row.crewRole === 'DRIVER' : row.crewRole === 'SUPERVISOR'));
    if (recipients.length === 0) throw new BadRequestException('لا يوجد طاقم يصله هذا البث');
    const sender = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true, phone: true } });
    const senderName = sender?.name ?? actor.name ?? sender?.phone ?? 'العمليات';

    const id = await this.prisma.$transaction(async (tx) => {
      const broadcast = await tx.urgentBroadcast.create({
        data: {
          message,
          priority: input.priority === 'NORMAL' ? 'NORMAL' : 'HIGH',
          scope: input.scope,
          roles,
          tripId: resolved.tripId,
          branchId: resolved.branchId,
          scopeLabel: resolved.scopeLabel,
          senderId: actor.userId,
          senderName,
        },
        select: { id: true },
      });
      await tx.urgentBroadcastReceipt.createMany({ data: recipients.map((row) => ({ ...row, broadcastId: broadcast.id })) });
      await this.notifications.toUsers(tx, EVENT, recipients, { senderName, message });
      return broadcast.id;
    });
    return this.detail(id);
  }

  /**
   * The broadcasts a sender may follow (2026-12-13): their own, those to a branch alerts.send reaches (their own, their
   * cities' when held «مدينته»), those sent by that branch's staff, and those to one of their cities' trips. Everything for
   * an admin or cities.all, and for internal callers (no actor).
   */
  private async visibleWhere(actor?: BroadcastActor): Promise<Prisma.UrgentBroadcastWhereInput> {
    if (!actor) return {};
    const city = await servedCity(this.prisma, actor);
    if (!city) return {};
    const branchIds = scopeBranchIds(scopeFor(actor, 'alerts.send')) ?? [];
    const [senders, tripRows] = await Promise.all([
      branchIds.length ? this.prisma.user.findMany({ where: { branchId: { in: branchIds }, role: { not: 'PASSENGER' } }, select: { id: true } }) : Promise.resolve([]),
      this.prisma.urgentBroadcast.findMany({ where: { tripId: { not: null } }, distinct: ['tripId'], select: { tripId: true } }),
    ]);
    const tripIds = tripRows.map((row) => row.tripId).filter((id): id is string => !!id);
    const trips = tripIds.length ? await this.prisma.trip.findMany({ where: { id: { in: tripIds }, ...cityTripWhere(city) }, select: { id: true } }) : [];
    return {
      OR: [
        { senderId: actor.userId },
        { branchId: { in: branchIds } },
        { senderId: { in: senders.map((user) => user.id) } },
        { tripId: { in: trips.map((trip) => trip.id) } },
      ],
    };
  }

  private async assertVisible(actor: BroadcastActor | undefined, id: string) {
    if (!actor) return;
    const where = await this.visibleWhere(actor);
    if (!(await this.prisma.urgentBroadcast.count({ where: { AND: [{ id }, where] } }))) throw new NotFoundException('البث غير موجود');
  }

  async list(actor?: BroadcastActor) {
    const rows = await this.prisma.urgentBroadcast.findMany({
      where: await this.visibleWhere(actor),
      orderBy: { createdAt: 'desc' },
      take: LIST_LIMIT,
      include: { receipts: { select: { deliveredAt: true, acknowledgedAt: true } } },
    });
    return rows.map(({ receipts, ...row }) => ({
      ...row,
      total: receipts.length,
      delivered: receipts.filter((receipt) => receipt.deliveredAt).length,
      acknowledged: receipts.filter((receipt) => receipt.acknowledgedAt).length,
    }));
  }

  async detail(id: string, actor?: BroadcastActor) {
    await this.assertVisible(actor, id);
    const row = await this.prisma.urgentBroadcast.findUnique({ where: { id }, include: { receipts: { select: RECEIPT_SELECT, orderBy: [{ tripCode: 'asc' }, { crewRole: 'desc' }, { userName: 'asc' }] } } });
    if (!row) throw new NotFoundException('البث غير موجود');
    return {
      ...row,
      total: row.receipts.length,
      delivered: row.receipts.filter((receipt) => receipt.deliveredAt).length,
      acknowledged: row.receipts.filter((receipt) => receipt.acknowledgedAt).length,
    };
  }

  /** The sender's «إعادة البث»: everyone who has not confirmed is called again, with a new notification. */
  async resend(actor: BroadcastActor, id: string) {
    await this.assertVisible(actor, id);
    const row = await this.prisma.urgentBroadcast.findUnique({ where: { id }, select: { id: true, message: true, senderName: true, closedAt: true, receipts: { where: { acknowledgedAt: null }, select: { userId: true, tripId: true } } } });
    if (!row) throw new NotFoundException('البث غير موجود');
    if (row.closedAt) throw new ConflictException('هذا البث مغلق');
    if (row.receipts.length === 0) throw new ConflictException('أكد الجميع استلام البث');
    await this.prisma.$transaction(async (tx) => {
      await tx.urgentBroadcast.update({ where: { id }, data: { lastSentAt: new Date(), sendCount: { increment: 1 } } });
      await this.notifications.toUsers(tx, EVENT, row.receipts, { senderName: row.senderName, message: row.message });
    });
    return this.detail(id);
  }

  /** Ends the calling: whoever did not confirm stops being rung, and the record stays. */
  async close(actor: BroadcastActor, id: string) {
    await this.assertVisible(actor, id);
    const actorRow = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true, phone: true } });
    const result = await this.prisma.urgentBroadcast.updateMany({ where: { id, closedAt: null }, data: { closedAt: new Date(), closedByName: actorRow?.name ?? actorRow?.phone ?? null } });
    if (result.count === 0) {
      const exists = await this.prisma.urgentBroadcast.count({ where: { id } });
      if (!exists) throw new NotFoundException('البث غير موجود');
    }
    return this.detail(id);
  }

  // ───────────────────────── the recipient ─────────────────────────

  /** What still waits for this person's confirmation, oldest first; reading it marks it delivered. */
  async mine(userId: string) {
    const receipts = await this.prisma.urgentBroadcastReceipt.findMany({
      where: { userId, acknowledgedAt: null, broadcast: { closedAt: null, createdAt: { gte: new Date(Date.now() - PENDING_FOR_MS) } } },
      orderBy: { broadcast: { createdAt: 'asc' } },
      select: { id: true, deliveredAt: true, tripCode: true, crewRole: true, broadcast: { select: { id: true, message: true, priority: true, senderName: true, scopeLabel: true, createdAt: true, lastSentAt: true } } },
    });
    const undelivered = receipts.filter((receipt) => !receipt.deliveredAt).map((receipt) => receipt.id);
    if (undelivered.length) await this.prisma.urgentBroadcastReceipt.updateMany({ where: { id: { in: undelivered } }, data: { deliveredAt: new Date() } });
    return receipts.map((receipt) => ({ ...receipt.broadcast, tripCode: receipt.tripCode, crewRole: receipt.crewRole }));
  }

  async acknowledge(userId: string, broadcastId: string) {
    const now = new Date();
    const receipt = await this.prisma.urgentBroadcastReceipt.findUnique({ where: { broadcastId_userId: { broadcastId, userId } }, select: { id: true, deliveredAt: true, acknowledgedAt: true } });
    if (!receipt) throw new NotFoundException('البث غير موجود');
    if (!receipt.acknowledgedAt) {
      await this.prisma.urgentBroadcastReceipt.update({ where: { id: receipt.id }, data: { acknowledgedAt: now, deliveredAt: receipt.deliveredAt ?? now } });
    }
    // Its notifications are answered by the confirmation itself; none is left unread behind it when nothing else waits.
    const stillPending = await this.prisma.urgentBroadcastReceipt.count({ where: { userId, acknowledgedAt: null, broadcast: { closedAt: null, createdAt: { gte: new Date(Date.now() - PENDING_FOR_MS) } } } });
    if (stillPending === 0) await this.prisma.notification.updateMany({ where: { userId, event: EVENT, readAt: null }, data: { readAt: now } });
    return { ok: true, acknowledgedAt: receipt.acknowledgedAt ?? now };
  }

  // ───────────────────────── the automatic repeat ─────────────────────────

  /** Rings the phones that have not confirmed a high-priority broadcast again; a push only, so their list does not fill up. */
  private async repeatDue() {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const now = Date.now();
      const due = await this.prisma.urgentBroadcast.findMany({
        where: { closedAt: null, priority: 'HIGH', createdAt: { gte: new Date(now - REPEAT_FOR_MS) }, lastSentAt: { lt: new Date(now - REPEAT_EVERY_MS) } },
        select: { id: true, message: true, senderName: true, lastSentAt: true },
      });
      for (const row of due) {
        // Claimed by moving lastSentAt, so when several servers run only one of them rings.
        const claimed = await this.prisma.urgentBroadcast.updateMany({ where: { id: row.id, lastSentAt: row.lastSentAt }, data: { lastSentAt: new Date(), sendCount: { increment: 1 } } });
        if (claimed.count === 0) continue;
        await this.ringAgain(row);
      }
    } catch (err) {
      this.logger.warn(`Urgent broadcast repeat failed: ${(err as Error).message}`);
    } finally {
      this.sweeping = false;
    }
  }

  private async ringAgain(row: { id: string; message: string; senderName: string }) {
    const receipts = await this.prisma.urgentBroadcastReceipt.findMany({ where: { broadcastId: row.id, acknowledgedAt: null }, select: { userId: true, tripId: true } });
    if (receipts.length === 0) return;
    const [custom, users] = await Promise.all([
      this.prisma.notificationTemplate.findUnique({ where: { event: EVENT } }),
      this.prisma.user.findMany({ where: { id: { in: receipts.map((receipt) => receipt.userId) } }, select: { id: true, name: true, messageLanguage: true } }),
    ]);
    // Turned off in the notification templates: the first send was quiet too, so the repeats stay quiet.
    if (custom && !custom.isActive) return;
    const wordingFor = templateWording(NOTIFICATION_CATALOG[EVENT], custom, EVENT);
    const tripOf = new Map(receipts.map((receipt) => [receipt.userId, receipt.tripId]));
    this.push.pushOnly(
      users.map((user) => {
        const wording = wordingFor(user.messageLanguage ?? 'ar');
        const values = { userName: user.name ?? '', senderName: row.senderName, message: row.message };
        return { id: '', userId: user.id, event: EVENT, title: renderTemplate(wording.title, values), body: renderTemplate(wording.body, values), tripId: tripOf.get(user.id) ?? null };
      }),
    );
  }
}
