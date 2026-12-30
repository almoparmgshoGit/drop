import { BadRequestException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { randomBytes } from 'crypto';
import { holdsPermissionWhere } from '../../common/permissions';
import { AppSettingsService } from '../../common/services/app-settings.service';
import { NotificationsService } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { SmsService } from '../../common/services/sms.service';
import { WhatsAppService } from '../../common/services/whatsapp.service';
import { halalas, netBookingFigures } from '../../common/utils/payment.util';
import { normalizeSaudiPhone } from '../../common/utils/phone.util';
import { branchIdWhere, scopeFor } from '../../common/utils/permission-scope.util';
import { formatRiyadhDate, formatRiyadhTime } from '../../common/utils/time.util';
import { publicWebUrl } from '../trip-followup/followup.util';
import { MARKETER_HOLD_MINUTES, normalizeMarketerCode } from './marketer-booking.util';
import { syncCommissions } from './marketer-commission.util';
import { MarketerChatMessageDto, OfferHoldDto, StaffMarketerChatMessageDto, WithdrawalPayDto, WithdrawalRequestDto } from './marketer-app.dto';
import { MarketerActor, MarketersService } from './marketers.service';

const PAGE = 100;
const sar = (value: number) => Math.round(value) / 100;
const maskIban = (iban: string | null) => (iban ? `${iban.slice(0, 4)}•• •••• •••• ${iban.slice(-4)}` : null);
const newToken = () => randomBytes(24).toString('base64url');

type Own = Awaited<ReturnType<MarketersService['ownMarketer']>>;

/**
 * The marketer's section of the team app (user decision 2026-12-15): the chat with their follow-up branch («تواصل»),
 * seat holds the branch prepares for them, commission withdrawal requests, their referral link and the customer's
 * payment link. Bookings themselves go through the counter's endpoints (/branch-bookings, /admin/stays), as in the cashier.
 */
@Injectable()
export class MarketerAppService {
  constructor(
    private prisma: PrismaService,
    private marketers: MarketersService,
    private notifications: NotificationsService,
    private appSettings: AppSettingsService,
    private sms: SmsService,
    private whatsapp: WhatsAppService,
    private config: ConfigService,
  ) {}

  private baseUrl() {
    return publicWebUrl(this.config.get<string>('PUBLIC_WEB_URL'), this.config.get<string>('CORS_ORIGINS'));
  }

  private threadOf(own: Own) {
    return { marketerId: own.marketer.id, marketerEmployeeId: own.employee?.id ?? null };
  }

  // ---------------------------------------------------------------- the marketer's side

  /** «الرئيسية»: what the home needs besides /marketers/me — the follow-up branch, unread chat, the link and withdrawals. */
  async home(actor: MarketerActor) {
    const own = await this.marketers.ownMarketer(actor);
    const marketer = await this.prisma.marketer.findUniqueOrThrow({
      where: { id: own.marketer.id },
      select: { code: true, iban: true, bankName: true, linkVisits: true, followBranch: { select: { id: true, name: true, phone: true } } },
    });
    const [unread, pendingWithdrawal, linkBookings, minWithdrawal] = await Promise.all([
      this.prisma.marketerChatMessage.count({ where: { ...this.threadOf(own), fromMarketer: false, readAt: null } }),
      own.employee ? null : this.prisma.marketerWithdrawal.findFirst({ where: { marketerId: own.marketer.id, status: 'PENDING' }, orderBy: { createdAt: 'desc' } }),
      this.prisma.booking.count({ where: { source: 'APP', user: { attributedMarketerId: own.marketer.id }, status: { not: 'CANCELLED' } } }),
      this.appSettings.numbers('marketerMinWithdrawal').then((row) => row.marketerMinWithdrawal),
    ]);
    return {
      followBranch: marketer.followBranch,
      unreadChat: unread,
      link: { url: `${this.baseUrl()}/r/${marketer.code}`, visits: marketer.linkVisits, bookings: linkBookings },
      // A company employee's commission belongs to the company: only the marketer's own sign-in withdraws.
      canWithdraw: !own.employee,
      iban: own.employee ? null : { masked: maskIban(marketer.iban), bankName: marketer.bankName, registered: !!marketer.iban },
      minWithdrawal,
      pendingWithdrawal: pendingWithdrawal && this.withdrawalRow(pendingWithdrawal),
    };
  }

  /** The marketer's chat with their follow-up branch; reading it marks the branch's messages read. */
  async myChat(actor: MarketerActor) {
    const own = await this.marketers.ownMarketer(actor);
    const thread = this.threadOf(own);
    const branch = await this.prisma.marketer.findUniqueOrThrow({ where: { id: own.marketer.id }, select: { followBranch: { select: { id: true, name: true, phone: true } } } });
    await this.prisma.marketerChatMessage.updateMany({ where: { ...thread, fromMarketer: false, readAt: null }, data: { readAt: new Date() } });
    return { branch: branch.followBranch, messages: await this.messages(thread) };
  }

  async sendMine(actor: MarketerActor, dto: MarketerChatMessageDto) {
    const own = await this.marketers.ownMarketer(actor);
    const marketer = await this.prisma.marketer.findUniqueOrThrow({ where: { id: own.marketer.id }, select: { followBranchId: true, name: true, code: true, followBranch: { select: { name: true } } } });
    if (!marketer.followBranchId) throw new BadRequestException('لم يُحدَّد لك فرع متابع بعد، راجع الإدارة');
    const message = await this.prisma.marketerChatMessage.create({
      data: { ...this.threadOf(own), branchId: marketer.followBranchId, senderId: actor.userId, senderName: own.employee?.name ?? own.marketer.name, fromMarketer: true, body: dto.body, clientId: dto.clientId ?? null },
    });
    const staff = await this.branchStaff(marketer.followBranchId);
    const who = own.employee ? `${own.employee.name} — ${marketer.name} (${marketer.code})` : `${marketer.name} (${marketer.code})`;
    await this.notifications.toUsers(this.prisma, 'MARKETER_CHAT_FROM_MARKETER', staff.map((userId) => ({ userId })), { marketerName: who, message: dto.body.slice(0, 140), branchName: marketer.followBranch?.name ?? '' });
    return this.messageRow(await this.prisma.marketerChatMessage.findUniqueOrThrow({ where: { id: message.id }, include: MESSAGE_INCLUDE }));
  }

  /** «حالة الحجز». */
  booking(actor: MarketerActor, bookingId: string) {
    return this.marketers.myBooking(actor, bookingId);
  }

  // ---------------------------------------------------------------- the branch's side

  /** The follow-up branch's employees who answer marketers (marketers.view), to be told of a marketer's message. */
  private async branchStaff(branchId: string) {
    const users = await this.prisma.user.findMany({ where: { branchId, blockedAt: null, ...holdsPermissionWhere(['marketers.view']) }, select: { id: true } });
    return users.map((user) => user.id);
  }

  /** The marketers the employee's branch (or cities, with marketers.view «مدينته») follows up. */
  private followedWhere(actor: MarketerActor): Prisma.MarketerWhereInput {
    return branchIdWhere(scopeFor(actor, 'marketers.view'), 'followBranchId') as Prisma.MarketerWhereInput;
  }

  private async followedMarketer(actor: MarketerActor, marketerId: string, employeeId?: string | null) {
    const marketer = await this.prisma.marketer.findFirst({
      where: { AND: [{ id: marketerId, followBranchId: { not: null } }, this.followedWhere(actor)] },
      select: { id: true, name: true, code: true, kind: true, userId: true, status: true, followBranchId: true, followBranch: { select: { name: true } } },
    });
    if (!marketer) throw new NotFoundException('هذا المسوّق لا يتابعه فرعك');
    let employee: { id: string; name: string; userId: string | null } | null = null;
    if (employeeId) {
      employee = await this.prisma.marketerEmployee.findFirst({ where: { id: employeeId, marketerId }, select: { id: true, name: true, userId: true } });
      if (!employee) throw new NotFoundException('الموظف لا يتبع هذا المسوّق');
    }
    return { marketer, employee };
  }

  /** «محادثات المسوّقين»: one row per thread of the followed marketers, the newest first, with what is unread. */
  async threads(actor: MarketerActor) {
    const marketers = await this.prisma.marketer.findMany({
      where: { AND: [{ followBranchId: { not: null } }, this.followedWhere(actor)] },
      select: { id: true, name: true, code: true, phone: true, kind: true, status: true, followBranch: { select: { name: true } }, employees: { where: { userId: { not: null } }, select: { id: true, name: true } } },
      orderBy: { name: 'asc' },
    });
    const ids = marketers.map((row) => row.id);
    if (ids.length === 0) return [];
    const [lasts, unread] = await Promise.all([
      this.prisma.marketerChatMessage.findMany({ where: { marketerId: { in: ids } }, orderBy: { createdAt: 'desc' }, distinct: ['marketerId', 'marketerEmployeeId'], select: { marketerId: true, marketerEmployeeId: true, body: true, holdRequestId: true, createdAt: true, fromMarketer: true } }),
      this.prisma.marketerChatMessage.groupBy({ by: ['marketerId', 'marketerEmployeeId'], where: { marketerId: { in: ids }, fromMarketer: true, readAt: null }, _count: { _all: true } }),
    ]);
    const key = (marketerId: string, employeeId: string | null) => `${marketerId}|${employeeId ?? ''}`;
    const lastOf = new Map(lasts.map((row) => [key(row.marketerId, row.marketerEmployeeId), row]));
    const unreadOf = new Map(unread.map((row) => [key(row.marketerId, row.marketerEmployeeId), row._count._all]));
    const rows = marketers.flatMap((marketer) =>
      [null, ...marketer.employees].map((employee) => {
        const k = key(marketer.id, employee?.id ?? null);
        const last = lastOf.get(k);
        return {
          marketerId: marketer.id,
          employeeId: employee?.id ?? null,
          name: employee ? `${employee.name} — ${marketer.name}` : marketer.name,
          code: marketer.code,
          phone: marketer.phone,
          status: marketer.status,
          branchName: marketer.followBranch?.name ?? null,
          unread: unreadOf.get(k) ?? 0,
          last: last ? { body: last.body ?? (last.holdRequestId ? 'حجز مؤقت' : ''), fromMarketer: last.fromMarketer, createdAt: last.createdAt } : null,
        };
      }),
    );
    // A company's employees appear only once they have written or been written to.
    return rows
      .filter((row) => !row.employeeId || row.last)
      .sort((a, b) => +(b.last?.createdAt ?? 0) - +(a.last?.createdAt ?? 0) || a.name.localeCompare(b.name, 'ar'));
  }

  async unreadForStaff(actor: MarketerActor) {
    const count = await this.prisma.marketerChatMessage.count({ where: { fromMarketer: true, readAt: null, marketer: { AND: [{ followBranchId: { not: null } }, this.followedWhere(actor)] } } });
    return { count };
  }

  async thread(actor: MarketerActor, marketerId: string, employeeId?: string) {
    const { marketer, employee } = await this.followedMarketer(actor, marketerId, employeeId);
    const thread = { marketerId, marketerEmployeeId: employee?.id ?? null };
    await this.prisma.marketerChatMessage.updateMany({ where: { ...thread, fromMarketer: true, readAt: null }, data: { readAt: new Date() } });
    return { marketer: { id: marketer.id, name: marketer.name, code: marketer.code, status: marketer.status, branchName: marketer.followBranch?.name ?? null }, employee, messages: await this.messages(thread) };
  }

  async sendStaff(actor: MarketerActor, marketerId: string, dto: StaffMarketerChatMessageDto) {
    const { marketer, employee } = await this.followedMarketer(actor, marketerId, dto.employeeId);
    const message = await this.prisma.marketerChatMessage.create({
      data: { marketerId, marketerEmployeeId: employee?.id ?? null, branchId: marketer.followBranchId, senderId: actor.userId, senderName: actor.name ?? null, fromMarketer: false, body: dto.body, clientId: dto.clientId ?? null },
    });
    const recipient = employee ? employee.userId : marketer.userId;
    if (recipient) await this.notifications.toUser(this.prisma, 'MARKETER_CHAT_MESSAGE', recipient, { branchName: marketer.followBranch?.name ?? '', senderName: actor.name ?? '', message: dto.body.slice(0, 140) });
    return this.messageRow(await this.prisma.marketerChatMessage.findUniqueOrThrow({ where: { id: message.id }, include: MESSAGE_INCLUDE }));
  }

  /**
   * «جهّز له حجزًا مؤقتًا»: the branch holds seats in the marketer's name (real seat holds, 15 minutes, as for an answered
   * request) and the card lands in the chat. The marketer completes it from the card as any of their bookings (approval
   * or direct per their powers); it never becomes their custody unless they collect cash from the customer.
   */
  async offerHold(actor: MarketerActor, marketerId: string, dto: OfferHoldDto) {
    const { marketer, employee } = await this.followedMarketer(actor, marketerId, dto.employeeId);
    if (marketer.status !== 'ACTIVE') throw new BadRequestException('المسوّق موقوف');
    const holderId = employee ? employee.userId : marketer.userId;
    if (!holderId) throw new BadRequestException('ليس للمسوّق حساب دخول يكمل منه الحجز');
    const trip = await this.prisma.trip.findUnique({ where: { id: dto.tripId }, select: { tripStatus: true, departureTime: true, maxSeatsPerBooking: true, origin: true, destination: true } });
    if (!trip || trip.tripStatus !== 'PUBLISHED' || trip.departureTime <= new Date()) throw new BadRequestException('الرحلة غير متاحة للحجز');
    if (dto.seatCount > trip.maxSeatsPerBooking) throw new BadRequestException(`الحد الأقصى ${trip.maxSeatsPerBooking} مقاعد في الحجز الواحد`);
    const request = await this.prisma.marketerHoldRequest.create({
      data: {
        marketerId,
        marketerEmployeeId: employee?.id ?? null,
        requestedById: holderId,
        tripId: dto.tripId,
        seatCount: dto.seatCount,
        category: dto.category ?? 'FAMILY',
        customerName: dto.customerName || null,
        customerPhone: dto.customerPhone ? normalizeSaudiPhone(dto.customerPhone) : null,
        note: dto.note || null,
        offeredByBranch: true,
        branchId: marketer.followBranchId,
      },
    });
    try {
      await this.marketers.hold(actor, request.id);
    } catch (err) {
      await this.prisma.marketerHoldRequest.update({ where: { id: request.id }, data: { status: 'CANCELLED' } });
      throw err;
    }
    const held = await this.prisma.marketerHoldRequest.findUniqueOrThrow({ where: { id: request.id }, select: { seats: true } });
    await this.prisma.marketerChatMessage.create({
      data: { marketerId, marketerEmployeeId: employee?.id ?? null, branchId: marketer.followBranchId, senderId: actor.userId, senderName: actor.name ?? null, fromMarketer: false, body: dto.note || null, holdRequestId: request.id },
    });
    await this.notifications.toUser(this.prisma, 'MARKETER_HOLD_OFFERED', holderId, {
      passengerCount: String(held.seats.length),
      origin: trip.origin,
      destination: trip.destination,
      departureDate: formatRiyadhDate(trip.departureTime),
      departureTime: formatRiyadhTime(trip.departureTime),
      minutes: String(MARKETER_HOLD_MINUTES),
      branchName: marketer.followBranch?.name ?? '',
    });
    return this.thread(actor, marketerId, employee?.id);
  }

  private async messages(thread: { marketerId: string; marketerEmployeeId: string | null }) {
    const rows = await this.prisma.marketerChatMessage.findMany({ where: thread, orderBy: { createdAt: 'desc' }, take: PAGE, include: MESSAGE_INCLUDE });
    const now = new Date();
    return rows.reverse().map((row) => this.messageRow(row, now));
  }

  private messageRow(row: Prisma.MarketerChatMessageGetPayload<{ include: typeof MESSAGE_INCLUDE }>, now = new Date()) {
    const hold = row.holdRequest;
    const expired = hold?.status === 'HELD' && (!hold.heldUntil || hold.heldUntil <= now);
    return {
      id: row.id,
      clientId: row.clientId,
      fromMarketer: row.fromMarketer,
      senderName: row.senderName,
      body: row.body,
      readAt: row.readAt,
      createdAt: row.createdAt,
      hold: hold && {
        id: hold.id,
        status: expired ? 'EXPIRED' : hold.status,
        seats: hold.seats,
        seatCount: hold.seatCount,
        category: hold.category,
        heldUntil: hold.heldUntil,
        customerName: hold.customerName,
        customerPhone: hold.customerPhone,
        bookingId: hold.bookingId,
        trip: { id: hold.trip.id, tripCode: hold.trip.tripCode, origin: hold.trip.origin, destination: hold.trip.destination, departureTime: hold.trip.departureTime },
      },
    };
  }

  // ---------------------------------------------------------------- withdrawals («طلب سحب»)

  private withdrawalRow(row: { id: string; number: number; amount: Prisma.Decimal; iban: string; bankName: string | null; status: string; note: string | null; rejectReason: string | null; decidedByName: string | null; decidedAt: Date | null; createdAt: Date }) {
    return {
      id: row.id,
      number: `WD-${String(row.number).padStart(4, '0')}`,
      amount: Number(row.amount),
      iban: maskIban(row.iban),
      bankName: row.bankName,
      status: row.status,
      note: row.note,
      rejectReason: row.rejectReason,
      decidedByName: row.decidedByName,
      decidedAt: row.decidedAt,
      createdAt: row.createdAt,
    };
  }

  /** What may still be asked for: earned unpaid commission less what pending requests already ask. */
  private async withdrawable(marketerId: string, db: Prisma.TransactionClient = this.prisma) {
    if (db === this.prisma) await syncCommissions(this.prisma, { marketerIds: [marketerId] });
    const [earned, pending] = await Promise.all([
      db.marketerCommission.aggregate({ where: { marketerId, status: 'EARNED', payoutId: null }, _sum: { amount: true } }),
      db.marketerWithdrawal.aggregate({ where: { marketerId, status: 'PENDING' }, _sum: { amount: true } }),
    ]);
    return sar(halalas(earned._sum.amount ?? 0) - halalas(pending._sum.amount ?? 0));
  }

  async myWithdrawals(actor: MarketerActor) {
    const own = await this.marketers.ownMarketer(actor);
    if (own.employee) return { available: 0, rows: [] };
    const rows = await this.prisma.marketerWithdrawal.findMany({ where: { marketerId: own.marketer.id }, orderBy: { createdAt: 'desc' }, take: 30 });
    return { available: await this.withdrawable(own.marketer.id), rows: rows.map((row) => this.withdrawalRow(row)) };
  }

  async requestWithdrawal(actor: MarketerActor, dto: WithdrawalRequestDto) {
    const own = await this.marketers.ownMarketer(actor);
    if (own.employee) throw new ForbiddenException('عمولة موظفي الشركة تُصرف للشركة، يطلبها حساب الشركة');
    const marketer = await this.prisma.marketer.findUniqueOrThrow({ where: { id: own.marketer.id }, select: { id: true, name: true, code: true, status: true, iban: true, bankName: true } });
    if (marketer.status !== 'ACTIVE') throw new ForbiddenException('حسابك كمسوّق موقوف');
    if (!marketer.iban) throw new BadRequestException('لا يوجد آيبان مسجّل لك، اطلب من الإدارة تسجيله');
    const { marketerMinWithdrawal } = await this.appSettings.numbers('marketerMinWithdrawal');
    if (dto.amount < marketerMinWithdrawal) throw new BadRequestException(`الحد الأدنى للسحب ${marketerMinWithdrawal} ر.س`);
    await syncCommissions(this.prisma, { marketerIds: [marketer.id] });
    const row = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Marketer" WHERE "id" = ${marketer.id} FOR UPDATE`;
      const available = await this.withdrawable(marketer.id, tx);
      if (dto.amount > available) throw new BadRequestException(`المتاح للسحب ${available} ر.س`);
      return tx.marketerWithdrawal.create({
        data: { marketerId: marketer.id, requestedById: actor.userId, amount: dto.amount, iban: marketer.iban!, bankName: marketer.bankName, note: dto.note || null },
      });
    });
    await this.notifications.toStaff(this.prisma, 'MARKETER_WITHDRAWAL_REQUESTED', ['marketers.commissions'], { marketerName: `${marketer.name} (${marketer.code})`, amount: `${dto.amount} ر.س` });
    return this.withdrawalRow(row);
  }

  async cancelWithdrawal(actor: MarketerActor, id: string) {
    const own = await this.marketers.ownMarketer(actor);
    const row = await this.prisma.marketerWithdrawal.findFirst({ where: { id, marketerId: own.marketer.id } });
    if (!row) throw new NotFoundException('الطلب غير موجود');
    if (row.status !== 'PENDING') throw new BadRequestException('لا يُلغى طلب تم الرد عليه');
    return this.withdrawalRow(await this.prisma.marketerWithdrawal.update({ where: { id }, data: { status: 'CANCELLED' } }));
  }

  /** The accountant's list of withdrawal requests (marketers.commissions). */
  async withdrawals(status?: string) {
    const rows = await this.prisma.marketerWithdrawal.findMany({
      where: status && status !== 'ALL' ? { status: status as never } : {},
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
      take: 200,
      include: { marketer: { select: { id: true, name: true, code: true, phone: true } }, requestedBy: { select: { name: true } } },
    });
    return rows.map((row) => ({ ...this.withdrawalRow(row), ibanFull: row.iban, marketer: row.marketer }));
  }

  async withdrawalsCount() {
    return { count: await this.prisma.marketerWithdrawal.count({ where: { status: 'PENDING' } }) };
  }

  /**
   * Pays a request as an ordinary commission payout by bank transfer: the oldest earned commissions that fit in the amount
   * asked are paid (whole commissions only), posted as the usual MARKETER_COMMISSION expense.
   */
  async payWithdrawal(actor: MarketerActor, id: string, dto: WithdrawalPayDto) {
    const row = await this.prisma.marketerWithdrawal.findUnique({ where: { id }, include: { marketer: { select: { userId: true } } } });
    if (!row) throw new NotFoundException('الطلب غير موجود');
    if (row.status !== 'PENDING') throw new BadRequestException('تم الرد على هذا الطلب من قبل');
    await syncCommissions(this.prisma, { marketerIds: [row.marketerId] });
    const earned = await this.prisma.marketerCommission.findMany({ where: { marketerId: row.marketerId, status: 'EARNED', payoutId: null }, orderBy: [{ month: 'asc' }, { id: 'asc' }], select: { id: true, amount: true } });
    const limit = halalas(row.amount);
    let total = 0;
    const picked: string[] = [];
    for (const commission of earned) {
      const amount = halalas(commission.amount);
      if (total + amount > limit) continue;
      total += amount;
      picked.push(commission.id);
    }
    if (picked.length === 0) throw new BadRequestException('لا توجد عمولات مستحقة تدخل في المبلغ المطلوب');
    const key = `withdrawal-${row.id}`;
    await this.marketers.pay(actor, row.marketerId, {
      commissionIds: picked,
      method: 'TRANSFER',
      reference: dto.reference,
      paidOn: dto.paidOn,
      notes: `طلب السحب WD-${String(row.number).padStart(4, '0')} إلى ${row.iban}`,
      idempotencyKey: key,
    });
    const payout = await this.prisma.marketerPayout.findUnique({ where: { idempotencyKey: `${actor.userId}:${key}` }, select: { id: true, amount: true } });
    const updated = await this.prisma.marketerWithdrawal.update({
      where: { id },
      data: { status: 'PAID', payoutId: payout?.id ?? null, amount: payout ? payout.amount : sar(total), decidedById: actor.userId, decidedByName: actor.name ?? null, decidedAt: new Date() },
    });
    if (row.marketer.userId) await this.notifications.toUser(this.prisma, 'MARKETER_WITHDRAWAL_PAID', row.marketer.userId, { amount: `${Number(updated.amount)} ر.س` });
    return this.withdrawalRow(updated);
  }

  async rejectWithdrawal(actor: MarketerActor, id: string, reason: string) {
    const row = await this.prisma.marketerWithdrawal.findUnique({ where: { id }, include: { marketer: { select: { userId: true } } } });
    if (!row) throw new NotFoundException('الطلب غير موجود');
    if (row.status !== 'PENDING') throw new BadRequestException('تم الرد على هذا الطلب من قبل');
    const updated = await this.prisma.marketerWithdrawal.update({ where: { id }, data: { status: 'REJECTED', rejectReason: reason, decidedById: actor.userId, decidedByName: actor.name ?? null, decidedAt: new Date() } });
    if (row.marketer.userId) await this.notifications.toUser(this.prisma, 'MARKETER_WITHDRAWAL_REJECTED', row.marketer.userId, { amount: `${Number(row.amount)} ر.س`, rejectReason: reason });
    return this.withdrawalRow(updated);
  }

  // ---------------------------------------------------------------- referral link («شارك رابطك»)

  /** The website's /r/CODE page: who the link belongs to (name only), counting the visit. */
  async linkVisit(rawCode: string) {
    const code = normalizeMarketerCode(rawCode);
    const marketer = await this.prisma.marketer.findUnique({ where: { code }, select: { id: true, name: true, code: true, status: true } });
    if (!marketer || marketer.status !== 'ACTIVE') throw new NotFoundException('الرابط غير صالح');
    await this.prisma.marketer.update({ where: { id: marketer.id }, data: { linkVisits: { increment: 1 } } });
    return { code: marketer.code, name: marketer.name };
  }

  /**
   * A signed-in customer who came through a marketer's link becomes that marketer's customer, unless they already belong to
   * a marketer (a number is never shared between marketers) or they are the marketer themselves.
   */
  async attachCustomer(userId: string, rawCode: string) {
    const code = normalizeMarketerCode(rawCode);
    const marketer = await this.prisma.marketer.findUnique({ where: { code }, select: { id: true, phone: true, userId: true, status: true } });
    if (!marketer || marketer.status !== 'ACTIVE') return { attached: false };
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { phone: true, attributedMarketerId: true } });
    if (!user || user.attributedMarketerId || marketer.userId === userId || (user.phone && normalizeSaudiPhone(user.phone) === normalizeSaudiPhone(marketer.phone))) return { attached: false };
    const { count } = await this.prisma.user.updateMany({ where: { id: userId, attributedMarketerId: null }, data: { attributedMarketerId: marketer.id } });
    return { attached: count > 0 };
  }

  // ---------------------------------------------------------------- the customer's payment link

  /**
   * «إرسال رابط الدفع للعميل»: a link to the website's /pay page by SMS and WhatsApp. Only a confirmed booking (approved,
   * or direct) with something left to pay. Paying behind the link works like the app's online payment.
   */
  async sendPayLink(actor: MarketerActor, bookingId: string) {
    const own = await this.marketers.ownMarketer(actor);
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, marketerId: own.marketer.id, ...(own.employee && { marketerEmployeeId: own.employee.id }) },
      select: { ...PAY_SELECT, id: true, payToken: true },
    });
    if (!booking) throw new NotFoundException('الحجز غير موجود');
    if (booking.status === 'CANCELLED') throw new BadRequestException('الحجز ملغي');
    if (booking.marketerApproval === 'PENDING') throw new BadRequestException('الحجز بانتظار اعتماد الكاشير، يُرسل الرابط بعد اعتماده');
    const { remaining } = netBookingFigures(booking);
    if (remaining <= 0) throw new BadRequestException('الحجز مدفوع بالكامل');
    if (!booking.payToken) await this.prisma.booking.updateMany({ where: { id: booking.id, payToken: null }, data: { payToken: newToken() } });
    const token = (await this.prisma.booking.findUniqueOrThrow({ where: { id: booking.id }, select: { payToken: true } })).payToken!;
    const url = `${this.baseUrl()}/pay/${token}`;
    const phone = booking.user.phone;
    const text = `دروب الهجرة: حجزك ${booking.bookingReference} (${booking.trip.origin} ← ${booking.trip.destination}). المبلغ المتبقي ${sar(remaining)} ر.س. ادفع من الرابط: ${url}`;
    // WhatsApp only where free text is allowed (a template-only setup has no template for this message yet).
    const [sms, whatsapp] = await Promise.all([
      this.sms.isEnabled().then((on) => (on ? this.sms.send([phone], text).then((result) => result.sent > 0, () => false) : false)),
      Promise.all([this.whatsapp.isConfigured(), this.whatsapp.isFreeText()]).then(([on, free]) => (on && free ? this.whatsapp.sendText(phone, text).then(() => true, () => false) : false)),
    ]);
    await this.prisma.booking.update({ where: { id: booking.id }, data: { payLinkSentAt: new Date() } });
    return { url, sms, whatsapp };
  }

  /** The website's /pay/TOKEN page: the booking's summary and what is left to pay, nothing more of the customer. */
  async payPage(token: string) {
    const booking = await this.prisma.booking.findUnique({ where: { payToken: token }, select: PAY_SELECT });
    if (!booking) throw new NotFoundException('الرابط غير صالح');
    const { remaining } = netBookingFigures(booking);
    return {
      reference: booking.bookingReference,
      customerName: booking.user.name?.split(' ')[0] ?? null,
      route: { origin: booking.trip.origin, destination: booking.trip.destination },
      departureTime: booking.trip.departureTime,
      seats: booking.passengers.filter((p) => !p.cancelled).length,
      total: Number(booking.totalPrice),
      remaining: sar(remaining),
      status: booking.status === 'CANCELLED' ? 'CANCELLED' : remaining <= 0 ? 'PAID' : 'DUE',
      // No payment gateway is connected yet (the app's own online payment is off too): the page says so.
      onlinePayment: 'UNAVAILABLE' as const,
    };
  }

  /** Paying behind the link: the same online payment as the app, which is not connected to a gateway yet. */
  async payByLink(token: string) {
    const page = await this.payPage(token);
    if (page.status !== 'DUE') throw new BadRequestException(page.status === 'PAID' ? 'الحجز مدفوع بالكامل' : 'الحجز ملغي');
    throw new ServiceUnavailableException('الدفع الإلكتروني غير متاح حاليًا، تواصل مع المسوّق أو أقرب فرع');
  }
}

const MESSAGE_INCLUDE = {
  holdRequest: { include: { trip: { select: { id: true, tripCode: true, origin: true, destination: true, departureTime: true } } } },
} satisfies Prisma.MarketerChatMessageInclude;

const PAY_SELECT = {
  bookingReference: true,
  status: true,
  marketerApproval: true,
  totalPrice: true,
  refundAmount: true,
  externalRefunded: true,
  heldForCustomer: true,
  payment: { select: { amount: true, walletAmount: true, status: true } },
  collections: { select: { amount: true } },
  cashMovements: { where: { type: 'BOOKING_REFUND' as const }, select: { amount: true } },
  user: { select: { name: true, phone: true } },
  trip: { select: { origin: true, destination: true, departureTime: true } },
  passengers: { select: { cancelled: true } },
} satisfies Prisma.BookingSelect;
