import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { BookingCategory, Prisma } from '@prisma/client';
import * as argon2 from 'argon2';
import { AppSettingsService } from '../../common/services/app-settings.service';
import { PrismaService } from '../../common/services/prisma.service';
import { lockTripsWithLinked } from '../../common/utils/linked-seats.util';
import { netBookingFigures } from '../../common/utils/payment.util';
import { normalizeSaudiPhone } from '../../common/utils/phone.util';
import { compareSeats } from '../../common/utils/seat-label.util';
import { isSinglesSeat, singlesOverflow } from '../../common/utils/singles-seats.util';
import { riyadhMonth, riyadhMonthRange, startOfRiyadhDay } from '../../common/utils/time.util';
import { BranchBookingsService } from '../branches/branch-bookings.service';
import { MARKETER_HOLD_MINUTES, normalizeMarketerCode } from './marketer-booking.util';
import { CommissionTierDto, DeclineDto, HoldRequestDto, MarketerDto, UpdateMarketerDto } from './marketers.dto';

export interface MarketerActor {
  userId: string;
  role: string;
  name?: string | null;
  branchId?: string | null;
  permissions: string[];
}

export type CommissionTier = { fromSeats: number; amount: number };

/** Seats a marketer brought this month → SAR per boarded transport seat. The client may change them from the cashier's «إدارة» tab. */
export const DEFAULT_COMMISSION_TIERS: CommissionTier[] = [
  { fromSeats: 0, amount: 8 },
  { fromSeats: 30, amount: 10 },
  { fromSeats: 60, amount: 12 },
  { fromSeats: 100, amount: 15 },
];
const TIERS_KEY = 'marketerCommissionTiers';
const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };
const MAX_OPEN_REQUESTS = 10;
const RECENT_BOOKINGS = 30;

const BOOKING_SELECT = {
  id: true,
  bookingReference: true,
  marketerId: true,
  marketerCode: true,
  status: true,
  createdAt: true,
  refundAmount: true,
  externalRefunded: true,
  trip: { select: { tripCode: true, origin: true, destination: true, departureTime: true } },
  user: { select: { name: true, phone: true } },
  passengers: { select: { cancelled: true, ticket: { select: { isBoarded: true } } } },
  payment: { select: { amount: true, walletAmount: true, status: true } },
  collections: { select: { amount: true } },
  cashMovements: { where: { type: 'BOOKING_REFUND' as const }, select: { amount: true } },
} satisfies Prisma.BookingSelect;
type MarketerBooking = Prisma.BookingGetPayload<{ select: typeof BOOKING_SELECT }>;

const TRIP_SEATS_SELECT = {
  id: true,
  tripCode: true,
  origin: true,
  destination: true,
  departureTime: true,
  tripStatus: true,
  totalSeats: true,
  availableSeats: true,
  busId: true,
  singlesOverflowPercent: true,
  seats: { select: { seatNumber: true, isBooked: true, heldUntil: true } },
} satisfies Prisma.TripSelect;
type SeatsTrip = Prisma.TripGetPayload<{ select: typeof TRIP_SEATS_SELECT }>;

const seatsOf = (booking: { status: string; passengers: { cancelled: boolean }[] }) =>
  booking.status === 'CANCELLED' ? 0 : booking.passengers.filter((p) => !p.cancelled).length;
// Commission is due only once the passenger is scanned onto the bus.
const boardedOf = (booking: { status: string; passengers: { cancelled: boolean; ticket: { isBoarded: boolean } | null }[] }) =>
  booking.status === 'CANCELLED' ? 0 : booking.passengers.filter((p) => !p.cancelled && (p.ticket?.isBoarded || booking.status === 'BOARDED')).length;
const sar = (halalas: number) => Math.round(halalas) / 100;

/**
 * المسوّقون: outside people who bring customers. The counter types their code, the customer stays theirs from the first such
 * booking, and they earn a fixed amount per transport seat, set by tiers on their seats this month, due once the passenger
 * boarded. The accountant pays it (a MARKETER_COMMISSION expense); nothing here touches a cash box.
 */
@Injectable()
export class MarketersService {
  constructor(
    private prisma: PrismaService,
    private appSettings: AppSettingsService,
    private branchBookings: BranchBookingsService,
  ) {}

  // ---------------------------------------------------------------- tiers

  async tiers(): Promise<CommissionTier[]> {
    const row = await this.prisma.setting.findUnique({ where: { key: TIERS_KEY } });
    try {
      const parsed = row ? (JSON.parse(row.value) as CommissionTier[]) : null;
      if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((tier) => Number.isFinite(tier.fromSeats) && Number.isFinite(tier.amount))) {
        return [...parsed].sort((a, b) => a.fromSeats - b.fromSeats);
      }
    } catch {
      // A broken value falls back to the defaults rather than stopping every marketer screen.
    }
    return DEFAULT_COMMISSION_TIERS;
  }

  async saveTiers(tiers: CommissionTierDto[]) {
    const sorted = [...tiers].map((tier) => ({ fromSeats: tier.fromSeats, amount: Math.round(tier.amount * 100) / 100 })).sort((a, b) => a.fromSeats - b.fromSeats);
    if (sorted[0].fromSeats !== 0) throw new BadRequestException('الشريحة الأولى تبدأ من صفر مقعد');
    if (new Set(sorted.map((tier) => tier.fromSeats)).size !== sorted.length) throw new BadRequestException('بداية كل شريحة يجب أن تختلف عن غيرها');
    await this.prisma.setting.upsert({ where: { key: TIERS_KEY }, create: { key: TIERS_KEY, value: JSON.stringify(sorted) }, update: { value: JSON.stringify(sorted) } });
    return sorted;
  }

  private rateFor(seats: number, tiers: CommissionTier[]) {
    return [...tiers].reverse().find((tier) => seats >= tier.fromSeats)?.amount ?? 0;
  }

  /** Each marketer's month: seats sold (setting the tier), seats boarded (what is due) and cancellations. */
  private async monthFigures(marketerIds: string[], month: string) {
    const tiers = await this.tiers();
    const rows = marketerIds.length
      ? await this.prisma.booking.findMany({
          where: { marketerId: { in: marketerIds }, createdAt: riyadhMonthRange(month) },
          select: { marketerId: true, status: true, passengers: { select: { cancelled: true, ticket: { select: { isBoarded: true } } } } },
        })
      : [];
    const figures = new Map(marketerIds.map((id) => [id, { seats: 0, boardedSeats: 0, bookings: 0, cancelled: 0 }]));
    for (const row of rows) {
      const entry = figures.get(row.marketerId!);
      if (!entry) continue;
      entry.bookings += 1;
      if (row.status === 'CANCELLED') entry.cancelled += 1;
      entry.seats += seatsOf(row);
      entry.boardedSeats += boardedOf(row);
    }
    return new Map(
      [...figures].map(([id, entry]) => {
        const rate = this.rateFor(entry.seats, tiers);
        const next = tiers.find((tier) => tier.fromSeats > entry.seats) ?? null;
        return [
          id,
          {
            ...entry,
            rate,
            due: entry.boardedSeats * rate,
            expected: (entry.seats - entry.boardedSeats) * rate,
            cancelRate: entry.bookings ? Math.round((entry.cancelled / entry.bookings) * 100) : 0,
            nextTier: next && { fromSeats: next.fromSeats, amount: next.amount, seatsLeft: next.fromSeats - entry.seats },
          },
        ];
      }),
    );
  }

  private bookingRow(booking: MarketerBooking, rate: number) {
    const seats = seatsOf(booking);
    const boarded = boardedOf(booking);
    const { remaining } = netBookingFigures(booking);
    const state = booking.status === 'CANCELLED' ? 'CANCELLED' : boarded > 0 ? 'BOARDED' : remaining === 0 ? 'PAID' : 'UNPAID';
    return {
      id: booking.id,
      reference: booking.bookingReference,
      marketerCode: booking.marketerCode,
      createdAt: booking.createdAt,
      customerName: booking.user.name,
      tripCode: booking.trip.tripCode,
      route: `${booking.trip.origin} ← ${booking.trip.destination}`,
      departureTime: booking.trip.departureTime,
      seats,
      boardedSeats: boarded,
      state,
      remaining: sar(remaining),
      // What this booking earns the marketer at their tier now; due seat by seat as they board.
      commission: seats * rate,
    };
  }

  // ---------------------------------------------------------------- scope

  private seesAll(actor: MarketerActor) {
    return actor.role === 'ADMIN' || actor.permissions.includes('bookings.all_branches');
  }

  /** A counter sees its own branch's marketers and those without a branch; all-branch staff see every one. */
  private marketerScope(actor: MarketerActor): Prisma.MarketerWhereInput {
    return this.seesAll(actor) ? {} : { OR: [{ branchId: actor.branchId ?? '' }, { branchId: null }] };
  }

  private async scopedMarketer(actor: MarketerActor, id: string) {
    const marketer = await this.prisma.marketer.findFirst({ where: { AND: [{ id }, this.marketerScope(actor)] }, include: { branch: { select: { name: true } } } });
    if (!marketer) throw new NotFoundException('المسوّق غير موجود');
    return marketer;
  }

  private async ownMarketer(actor: MarketerActor) {
    const marketer = await this.prisma.marketer.findUnique({ where: { userId: actor.userId }, include: { branch: { select: { name: true } } } });
    if (!marketer) throw new ForbiddenException('هذا الحساب غير مربوط بملف مسوّق');
    return marketer;
  }

  // ---------------------------------------------------------------- counter lookups

  /** The quick booking checks the typed code as the cashier leaves the field. */
  async lookup(rawCode: string) {
    const code = normalizeMarketerCode(rawCode);
    const marketer = await this.prisma.marketer.findUnique({ where: { code }, select: { id: true, code: true, name: true, status: true, branch: { select: { name: true } } } });
    if (!marketer) throw new NotFoundException(`كود المسوّق ${code} غير صحيح`);
    return { id: marketer.id, code: marketer.code, name: marketer.name, active: marketer.status === 'ACTIVE', branchName: marketer.branch?.name ?? null };
  }

  /** The marketer a customer already belongs to, so the counter fills the code from the phone. */
  async forCustomer(rawPhone: string) {
    const phone = normalizeSaudiPhone(rawPhone);
    const user = await this.prisma.user.findUnique({
      where: { phone },
      select: { attributedMarketer: { select: { id: true, code: true, name: true, status: true } } },
    });
    const marketer = user?.attributedMarketer;
    return { marketer: marketer ? { id: marketer.id, code: marketer.code, name: marketer.name, active: marketer.status === 'ACTIVE' } : null };
  }

  // ---------------------------------------------------------------- lists and profiles

  async list(actor: MarketerActor, q?: string) {
    const text = q?.trim();
    const digits = text?.replace(/\D/g, '') ?? '';
    const marketers = await this.prisma.marketer.findMany({
      where: {
        AND: [
          this.marketerScope(actor),
          ...(text
            ? [{ OR: [{ code: { contains: normalizeMarketerCode(text) } }, { name: { contains: text, mode: 'insensitive' as const } }, ...(digits.length >= 4 ? [{ phone: { contains: digits.slice(-9) } }] : [])] }]
            : []),
        ],
      },
      orderBy: [{ status: 'asc' }, { code: 'asc' }],
      take: 200,
      include: { branch: { select: { name: true } }, _count: { select: { customers: true } } },
    });
    const figures = await this.monthFigures(marketers.map((row) => row.id), riyadhMonth(new Date()));
    return marketers.map((row) => ({
      id: row.id,
      code: row.code,
      name: row.name,
      phone: row.phone,
      status: row.status,
      notes: row.notes,
      branchId: row.branchId,
      branchName: row.branch?.name ?? null,
      hasAccount: !!row.userId,
      customers: row._count.customers,
      month: figures.get(row.id),
    }));
  }

  async profile(actor: MarketerActor, id: string, month?: string) {
    const marketer = await this.scopedMarketer(actor, id);
    return this.profileOf(marketer, month);
  }

  private async profileById(id: string) {
    return this.profileOf(await this.prisma.marketer.findUniqueOrThrow({ where: { id }, include: { branch: { select: { name: true } } } }));
  }

  private async profileOf(marketer: Prisma.MarketerGetPayload<{ include: { branch: { select: { name: true } } } }>, month?: string) {
    const period = month ?? riyadhMonth(new Date());
    const [figures, customers, bookings, tiers] = await Promise.all([
      this.monthFigures([marketer.id], period),
      this.prisma.user.count({ where: { attributedMarketerId: marketer.id } }),
      this.prisma.booking.findMany({ where: { marketerId: marketer.id }, orderBy: { createdAt: 'desc' }, take: RECENT_BOOKINGS, select: BOOKING_SELECT }),
      this.tiers(),
    ]);
    const month$ = figures.get(marketer.id)!;
    return {
      marketer: {
        id: marketer.id,
        code: marketer.code,
        name: marketer.name,
        phone: marketer.phone,
        status: marketer.status,
        branchName: marketer.branch?.name ?? null,
        hasAccount: !!marketer.userId,
      },
      month: period,
      figures: { ...month$, customers },
      tiers,
      bookings: bookings.map((booking) => this.bookingRow(booking, month$.rate)),
    };
  }

  /** The left column of «الطلبات والحجوزات»: today's bookings carrying a marketer's code at this counter's branch. */
  async today(actor: MarketerActor) {
    const bookings = await this.prisma.booking.findMany({
      where: {
        marketerId: { not: null },
        createdAt: { gte: startOfRiyadhDay() },
        ...(!this.seesAll(actor) && { branchId: actor.branchId ?? '' }),
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: BOOKING_SELECT,
    });
    const figures = await this.monthFigures([...new Set(bookings.map((row) => row.marketerId!))], riyadhMonth(new Date()));
    const rows = bookings.map((booking) => this.bookingRow(booking, figures.get(booking.marketerId!)?.rate ?? 0));
    return { items: rows, seats: rows.reduce((sum, row) => sum + row.seats, 0), commission: rows.reduce((sum, row) => sum + row.commission, 0) };
  }

  // ---------------------------------------------------------------- managing marketers

  private async assertBranch(branchId?: string | null) {
    if (!branchId) return;
    const branch = await this.prisma.branch.findUnique({ where: { id: branchId }, select: { isActive: true } });
    if (!branch?.isActive) throw new BadRequestException('الفرع غير موجود أو موقوف');
  }

  /** A marketer's sign-in holds only marketers.request: no rank, so nothing of the counter or the panel comes with it. */
  private async createAccount(tx: Prisma.TransactionClient, data: { name: string; phone: string; branchId: string | null; password: string; blocked: boolean }) {
    const taken = await tx.user.findUnique({ where: { phone: data.phone }, select: { id: true } });
    if (taken) throw new ConflictException('هذا الجوال مسجّل بحساب آخر في النظام (عميل أو موظف)، فلا يُنشأ به حساب دخول للمسوّق');
    const user = await tx.user.create({
      data: {
        name: data.name,
        phone: data.phone,
        role: 'STAFF',
        branchId: data.branchId,
        extraPermissions: ['marketers.request'],
        passwordHash: await argon2.hash(data.password),
        isVerified: true,
        blockedAt: data.blocked ? new Date() : null,
      },
      select: { id: true },
    });
    return user.id;
  }

  async create(actor: MarketerActor, dto: MarketerDto) {
    const code = normalizeMarketerCode(dto.code);
    const phone = normalizeSaudiPhone(dto.phone);
    const branchId = dto.branchId || null;
    await this.assertBranch(branchId);
    if (await this.prisma.marketer.findUnique({ where: { code }, select: { id: true } })) throw new ConflictException(`الكود ${code} مستخدم لمسوّق آخر`);
    const marketer = await this.prisma.$transaction(async (tx) => {
      const userId = dto.password ? await this.createAccount(tx, { name: dto.name, phone, branchId, password: dto.password, blocked: false }) : null;
      return tx.marketer.create({ data: { code, name: dto.name, phone, branchId, notes: dto.notes || null, userId, createdById: actor.userId } });
    }, TX_OPTIONS);
    return this.profileById(marketer.id);
  }

  async update(id: string, dto: UpdateMarketerDto) {
    const existing = await this.prisma.marketer.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('المسوّق غير موجود');
    const phone = dto.phone !== undefined ? normalizeSaudiPhone(dto.phone) : existing.phone;
    const branchId = dto.branchId !== undefined ? dto.branchId || null : existing.branchId;
    if (dto.branchId !== undefined) await this.assertBranch(branchId);
    const name = dto.name ?? existing.name;
    const status = dto.status ?? existing.status;
    await this.prisma.$transaction(async (tx) => {
      let userId = existing.userId;
      if (userId) {
        if (phone !== existing.phone) {
          const taken = await tx.user.findFirst({ where: { phone, id: { not: userId } }, select: { id: true } });
          if (taken) throw new ConflictException('هذا الجوال مسجّل بحساب آخر في النظام');
        }
        // Suspending the marketer ends their sign-in at once: a blocked account fails on its next request.
        await tx.user.update({
          where: { id: userId },
          data: {
            name,
            phone,
            branchId,
            blockedAt: status === 'SUSPENDED' ? new Date() : null,
            ...(dto.password && { passwordHash: await argon2.hash(dto.password) }),
          },
        });
      } else if (dto.password) {
        userId = await this.createAccount(tx, { name, phone, branchId, password: dto.password, blocked: status === 'SUSPENDED' });
      }
      await tx.marketer.update({
        where: { id },
        data: { name, phone, branchId, status, userId, ...(dto.notes !== undefined && { notes: dto.notes || null }) },
      });
      // A suspended marketer's open requests end with them.
      if (status === 'SUSPENDED' && existing.status !== 'SUSPENDED') {
        const open = await tx.marketerHoldRequest.findMany({ where: { marketerId: id, status: { in: ['PENDING', 'HELD'] } } });
        for (const request of open) await this.endRequest(tx, request, 'CANCELLED');
      }
    }, TX_OPTIONS);
    return this.profileById(id);
  }

  // ---------------------------------------------------------------- hold requests

  /** Free seats in the order a hold takes them: singles in their section (spilling over only when the rules let them), families outside it first. */
  private async freeSeats(trip: SeatsTrip, category: BookingCategory, now: Date) {
    const range = await this.appSettings.singlesRange(trip.busId);
    const free = trip.seats.filter((seat) => !seat.isBooked && !(seat.heldUntil && seat.heldUntil > now)).map((seat) => seat.seatNumber).sort(compareSeats);
    const inSection = free.filter((seat) => isSinglesSeat(seat, range));
    const outside = free.filter((seat) => !isSinglesSeat(seat, range));
    let ordered: string[];
    if (category === 'SINGLES') {
      const percent = await this.appSettings.singlesOverflowPercent(trip);
      ordered = singlesOverflow(trip.seats, range, trip.totalSeats, percent, inSection, now).reached ? [...inSection, ...outside] : inSection;
    } else {
      ordered = [...outside, ...inSection];
    }
    // Travellers saved without a seat still take room on the bus.
    return ordered.slice(0, Math.max(0, trip.availableSeats));
  }

  private requestRow(
    request: Prisma.MarketerHoldRequestGetPayload<{ include: { marketer: { select: { code: true; name: true } }; trip: { select: typeof TRIP_SEATS_SELECT } } }>,
    available: number | null,
    now: Date,
  ) {
    const expired = request.status === 'HELD' && (!request.heldUntil || request.heldUntil <= now);
    return {
      id: request.id,
      status: expired ? 'EXPIRED' : request.status,
      marketerCode: request.marketer.code,
      marketerName: request.marketer.name,
      seatCount: request.seatCount,
      category: request.category,
      customerName: request.customerName,
      customerPhone: request.customerPhone,
      note: request.note,
      seats: request.seats,
      heldUntil: request.heldUntil,
      decidedByName: request.decidedByName,
      decidedAt: request.decidedAt,
      declineReason: request.declineReason,
      bookingId: request.bookingId,
      createdAt: request.createdAt,
      trip: {
        id: request.trip.id,
        tripCode: request.trip.tripCode,
        origin: request.trip.origin,
        destination: request.trip.destination,
        departureTime: request.trip.departureTime,
      },
      /** Seats the counter could hold now for this request's section; null once it is decided. */
      available,
    };
  }

  private async rowsWithAvailability(requests: Parameters<MarketersService['requestRow']>[0][]) {
    const now = new Date();
    return Promise.all(
      requests.map(async (request) => {
        const open = request.status === 'PENDING' || (request.status === 'HELD' && (!request.heldUntil || request.heldUntil <= now));
        const available = open ? (await this.freeSeats(request.trip, request.category, now)).length : null;
        return this.requestRow(request, available, now);
      }),
    );
  }

  private readonly requestInclude = { marketer: { select: { code: true, name: true } }, trip: { select: TRIP_SEATS_SELECT } } as const;

  /** «طلبات الحجز المؤقت»: what waits for an answer and what is held, then today's answered ones. */
  async requests(actor: MarketerActor) {
    const requests = await this.prisma.marketerHoldRequest.findMany({
      where: {
        marketer: this.marketerScope(actor),
        OR: [{ status: { in: ['PENDING', 'HELD'] } }, { updatedAt: { gte: startOfRiyadhDay() } }],
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: this.requestInclude,
    });
    const rows = await this.rowsWithAvailability(requests);
    const order = { PENDING: 0, HELD: 1, EXPIRED: 2, BOOKED: 3, DECLINED: 4, CANCELLED: 5 } as Record<string, number>;
    return rows.sort((a, b) => order[a.status] - order[b.status] || +new Date(b.createdAt) - +new Date(a.createdAt));
  }

  private async scopedRequest(actor: MarketerActor, id: string) {
    const request = await this.prisma.marketerHoldRequest.findFirst({ where: { id, marketer: this.marketerScope(actor) }, select: { id: true } });
    if (!request) throw new NotFoundException('الطلب غير موجود');
  }

  /** «تثبيت 15 دقيقة»: real seat holds, the app's mechanism, which free themselves when the time runs out unless booked. */
  async hold(actor: MarketerActor, id: string) {
    await this.scopedRequest(actor, id);
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const request = await tx.marketerHoldRequest.findUniqueOrThrow({ where: { id }, include: { marketer: { select: { status: true } } } });
      await lockTripsWithLinked(tx, [request.tripId]);
      const renewable = request.status === 'HELD' && (!request.heldUntil || request.heldUntil <= now);
      if (request.status !== 'PENDING' && !renewable) throw new BadRequestException('تم الرد على هذا الطلب من قبل');
      if (request.marketer.status !== 'ACTIVE') throw new BadRequestException('المسوّق موقوف، لا تُثبَّت له مقاعد');
      const trip = await tx.trip.findUniqueOrThrow({ where: { id: request.tripId }, select: TRIP_SEATS_SELECT });
      if (trip.tripStatus !== 'PUBLISHED' || trip.departureTime <= now) throw new BadRequestException('الرحلة لم تعد متاحة للحجز');
      const picked = (await this.freeSeats(trip, request.category, now)).slice(0, request.seatCount);
      if (picked.length === 0) throw new BadRequestException('لا توجد مقاعد متاحة في هذه الرحلة لقسم الطلب');
      const heldUntil = new Date(now.getTime() + MARKETER_HOLD_MINUTES * 60 * 1000);
      const held = await tx.seat.updateMany({
        where: { tripId: trip.id, seatNumber: { in: picked }, isBooked: false, OR: [{ heldUntil: null }, { heldUntil: { lt: now } }] },
        data: { heldByUserId: request.requestedById, heldUntil },
      });
      if (held.count !== picked.length) throw new ConflictException('تغيرت مقاعد الرحلة الآن، حاول مرة أخرى');
      await tx.marketerHoldRequest.update({
        where: { id },
        data: { status: 'HELD', seats: picked, heldUntil, decidedById: actor.userId, decidedByName: actor.name ?? null, decidedAt: now },
      });
    }, TX_OPTIONS);
    return this.requestById(id);
  }

  async decline(actor: MarketerActor, id: string, dto: DeclineDto) {
    await this.scopedRequest(actor, id);
    const request = await this.prisma.marketerHoldRequest.findUniqueOrThrow({ where: { id } });
    if (request.status !== 'PENDING') throw new BadRequestException('تم الرد على هذا الطلب من قبل');
    await this.prisma.marketerHoldRequest.update({
      where: { id },
      data: { status: 'DECLINED', declineReason: dto.reason || null, decidedById: actor.userId, decidedByName: actor.name ?? null, decidedAt: new Date() },
    });
    return this.requestById(id);
  }

  /** Lets held seats go before their time, or withdraws a request; the counter for its branch, the marketer for their own. */
  async release(actor: MarketerActor, id: string) {
    const request = await this.prisma.marketerHoldRequest.findUnique({ where: { id }, include: { marketer: { select: { userId: true } } } });
    if (!request) throw new NotFoundException('الطلب غير موجود');
    const own = request.marketer.userId === actor.userId;
    if (!own) {
      if (!actor.permissions.includes('marketers.view')) throw new ForbiddenException('ليس طلبك');
      await this.scopedRequest(actor, id);
    }
    if (request.status !== 'PENDING' && request.status !== 'HELD') throw new BadRequestException('الطلب منتهٍ');
    await this.prisma.$transaction((tx) => this.endRequest(tx, request, 'CANCELLED'), TX_OPTIONS);
    return this.requestById(id);
  }

  private async endRequest(tx: Prisma.TransactionClient, request: { id: string; tripId: string; requestedById: string; seats: string[]; status: string }, status: 'CANCELLED') {
    if (request.status === 'HELD' && request.seats.length > 0) {
      await tx.seat.updateMany({
        where: { tripId: request.tripId, seatNumber: { in: request.seats }, heldByUserId: request.requestedById, isBooked: false },
        data: { heldByUserId: null, heldUntil: null },
      });
    }
    await tx.marketerHoldRequest.update({ where: { id: request.id }, data: { status } });
  }

  private async requestById(id: string) {
    const request = await this.prisma.marketerHoldRequest.findUniqueOrThrow({ where: { id }, include: this.requestInclude });
    return (await this.rowsWithAvailability([request]))[0];
  }

  /** The completion screen opens a held request to book it: its trip, seats and marketer code. */
  async requestForBooking(actor: MarketerActor, id: string) {
    await this.scopedRequest(actor, id);
    return this.requestById(id);
  }

  // ---------------------------------------------------------------- the marketer's own screen

  async me(actor: MarketerActor) {
    const marketer = await this.ownMarketer(actor);
    const [profile, requests] = await Promise.all([
      this.profileOf(marketer),
      this.prisma.marketerHoldRequest.findMany({ where: { marketerId: marketer.id }, orderBy: { createdAt: 'desc' }, take: 30, include: this.requestInclude }),
    ]);
    const now = new Date();
    return { ...profile, requests: requests.map((request) => this.requestRow(request, null, now)) };
  }

  /** Trips the marketer may ask seats on: what their home branch's counter sells. */
  async myTrips(actor: MarketerActor) {
    await this.ownMarketer(actor);
    const { items } = await this.branchBookings.searchTrips({}, { userId: actor.userId, permissions: actor.permissions });
    return items.map((trip) => ({
      id: trip.id,
      tripCode: trip.tripCode,
      origin: trip.origin,
      destination: trip.destination,
      departureTime: trip.departureTime,
      availableSeats: trip.availableSeats,
      totalSeats: trip.totalSeats,
    }));
  }

  async request(actor: MarketerActor, dto: HoldRequestDto) {
    const marketer = await this.ownMarketer(actor);
    if (marketer.status !== 'ACTIVE') throw new ForbiddenException('حسابك كمسوّق موقوف');
    const open = await this.prisma.marketerHoldRequest.count({ where: { marketerId: marketer.id, status: 'PENDING' } });
    if (open >= MAX_OPEN_REQUESTS) throw new BadRequestException(`لديك ${open} طلبات بانتظار الرد، انتظر الرد عليها أولًا`);
    const trip = await this.prisma.trip.findUnique({ where: { id: dto.tripId }, select: { tripStatus: true, departureTime: true, maxSeatsPerBooking: true } });
    if (!trip || trip.tripStatus !== 'PUBLISHED' || trip.departureTime <= new Date()) throw new BadRequestException('الرحلة غير متاحة للحجز');
    if (dto.seatCount > trip.maxSeatsPerBooking) throw new BadRequestException(`الحد الأقصى ${trip.maxSeatsPerBooking} مقاعد في الحجز الواحد`);
    const created = await this.prisma.marketerHoldRequest.create({
      data: {
        marketerId: marketer.id,
        requestedById: actor.userId,
        tripId: dto.tripId,
        seatCount: dto.seatCount,
        category: dto.category ?? 'FAMILY',
        customerName: dto.customerName || null,
        customerPhone: dto.customerPhone ? normalizeSaudiPhone(dto.customerPhone) : null,
        note: dto.note || null,
      },
    });
    return this.requestById(created.id);
  }
}
