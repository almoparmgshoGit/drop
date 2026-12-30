import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { assertTripUnlocked } from '../../common/utils/trip-account-lock.util';
import { Prisma, TripIncomeType } from '@prisma/client';
import { formatSar } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { RealtimeService } from '../../common/services/realtime.service';
import { SmsService } from '../../common/services/sms.service';
import { CREW_WINDOW_SELECT, crewWindow } from '../../common/utils/crew-window.util';
import { returningBookingIds } from '../../common/utils/linked-seats.util';
import { journeyLegs, legOwed } from '../../common/utils/journey-money.util';
import { toHalalas, toSar } from '../bookings/bookings.service';
import { CashActor } from './cash.service';
import { canReachTrip, completeScopeUser } from '../../common/utils/permission-scope.util';
import { CollectionsService } from './collections.service';
import { CrewCollectDto, CrewIncomeDto } from './crew-money.dto';

const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };
/** The recorder may take back a mistaken income entry only this soon after; later the office voids it. */
const SELF_VOID_MS = 30 * 60 * 1000;
export const INCOME_TYPE_LABELS: Record<TripIncomeType, string> = { EXTRA_LUGGAGE: 'أمتعة زائدة', OTHER: 'إيراد آخر' };

/**
 * Money the trip's crew takes on the bus from the team app (client decision 2026-12-06): a booking's balance collected at
 * the door (التحصيل في الحافلة), and other income besides the tickets (تسجيل إيراد). Cash joins the collector's open custody
 * on the trip and reaches a drawer when that custody is settled, an explicit exception to "booking cash only enters a
 * cashier's box"; card (شبكة) is recorded on the booking or the trip and never touches a custody.
 */
@Injectable()
export class CrewMoneyService {
  private readonly logger = new Logger('CrewMoney');

  constructor(
    private prisma: PrismaService,
    private collections: CollectionsService,
    private sms: SmsService,
    private realtime: RealtimeService,
  ) {}

  /** Money is taken on a trip the caller works, while it runs: published and open to its crew. */
  private async runningTrip(actor: CashActor, tripId: string) {
    const trip = await this.prisma.trip.findUnique({
      where: { id: tripId },
      select: { id: true, tripCode: true, tripStatus: true, reverseOfTripId: true, financeClosedAt: true, ...CREW_WINDOW_SELECT },
    });
    if (!trip) throw new NotFoundException('الرحلة غير موجودة');
    if (actor.role !== 'ADMIN') {
      const assigned = await this.prisma.trip.count({
        where: { id: tripId, OR: [{ drivers: { some: { userId: actor.userId } } }, { supervisors: { some: { userId: actor.userId } } }] },
      });
      if (assigned === 0) throw new ForbiddenException('هذه الرحلة غير مسندة إليك');
    }
    if (trip.tripStatus !== 'PUBLISHED') throw new ConflictException('يُسجَّل المال على الرحلة وهي جارية فقط');
    if (!crewWindow(trip).isTripOpen) throw new ConflictException('لم تُفتح هذه الرحلة لك بعد');
    if (trip.financeClosedAt) throw new ConflictException('أُقفلت حسابات هذه الرحلة');
    return trip;
  }

  /** The caller's own open custody on this trip, locked, so a settlement cannot run while cash is added to it. */
  private async openCustodyInTx(tx: Prisma.TransactionClient, actor: CashActor, tripId: string) {
    const custody = await tx.custody.findFirst({ where: { recipientId: actor.userId, tripId, status: 'OPEN' }, orderBy: { issuedAt: 'desc' }, select: { id: true } });
    if (!custody) return null;
    await tx.$queryRaw`SELECT "id" FROM "Custody" WHERE "id" = ${custody.id} FOR UPDATE`;
    const fresh = await tx.custody.findUniqueOrThrow({ where: { id: custody.id }, select: { id: true, number: true, status: true } });
    return fresh.status === 'OPEN' ? fresh : null;
  }

  private async nameOf(actor: CashActor) {
    if (actor.name) return actor.name;
    return (await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } }))?.name ?? null;
  }

  private async log(tripId: string, actor: CashActor, name: string | null, kind: string, text: string) {
    await this.prisma.tripOpsLog.create({ data: { tripId, kind, text, actorId: actor.userId, actorName: name } });
    this.realtime.tripChanged(tripId);
  }

  // ───────────────────────── collection on the bus ─────────────────────────

  /** What the crew collected on this trip, newest first, with the totals the collection screen heads with. */
  async listCollections(actor: CashActor, tripId: string) {
    await this.assertAssigned(actor, tripId);
    const rows = await this.prisma.crewCollection.findMany({ where: { tripId }, orderBy: { createdAt: 'desc' } });
    const bookings = await this.prisma.booking.findMany({
      where: { id: { in: [...new Set(rows.map((row) => row.bookingId))] } },
      select: { id: true, bookingReference: true, groupReference: true, user: { select: { name: true } }, passengers: { where: { cancelled: false }, select: { fullName: true, seatNumber: true } } },
    });
    const byId = new Map(bookings.map((booking) => [booking.id, booking]));
    const sum = (list: typeof rows) => toSar(list.reduce((total, row) => total + toHalalas(row.amount), 0));
    // One payment over a booking's records (outbound and return) was saved as a share per record: it is listed as one line.
    const lines: (typeof rows)[] = [];
    const lineOf = new Map<string, (typeof rows)>();
    for (const row of rows) {
      const booking = byId.get(row.bookingId);
      const key = `${booking?.groupReference ?? row.bookingId}|${row.method}|${row.holderId}|${Math.floor(row.createdAt.getTime() / 5000)}`;
      const line = lineOf.get(key);
      if (line && booking?.groupReference) line.push(row);
      else {
        const fresh = [row];
        lines.push(fresh);
        lineOf.set(key, fresh);
      }
    }
    return {
      collected: sum(rows),
      cash: sum(rows.filter((row) => row.method === 'CASH')),
      card: sum(rows.filter((row) => row.method !== 'CASH')),
      mine: sum(rows.filter((row) => row.holderId === actor.userId && row.method === 'CASH' && !row.handedAt)),
      items: lines.map((line) => {
        const row = line[0];
        const booking = byId.get(row.bookingId);
        return {
          id: row.id,
          bookingId: row.bookingId,
          bookingReference: [...new Set(line.map((part) => byId.get(part.bookingId)?.bookingReference).filter(Boolean))].join(' · ') || null,
          passengerName: booking?.passengers[0]?.fullName ?? booking?.user.name ?? null,
          seats: (booking?.passengers ?? []).map((p) => p.seatNumber).filter(Boolean),
          method: row.method,
          amount: sum(line),
          inCustody: !!row.custodyId,
          holderName: row.holderName,
          createdAt: row.createdAt,
        };
      }),
    };
  }

  async collect(actor: CashActor, tripId: string, dto: CrewCollectDto) {
    const trip = await this.runningTrip(actor, tripId);
    const name = await this.nameOf(actor);
    const cashActor = { ...actor, name };
    // A passenger riding back on this trip owes on their outbound booking, which is collected from here too.
    const returning = trip.reverseOfTripId ? await returningBookingIds(this.prisma, trip.reverseOfTripId) : [];

    const result = await this.prisma.$transaction(async (tx) => {
      // Custody first, then the booking (inside collectInTx): the same order the settlement takes them in.
      const custody = dto.method === 'CASH' ? await this.openCustodyInTx(tx, actor, tripId) : null;
      const booking = await tx.booking.findUnique({ where: { id: dto.bookingId }, select: { id: true, tripId: true } });
      if (!booking || (booking.tripId !== tripId && !returning.includes(booking.id))) throw new NotFoundException('الحجز ليس على هذه الرحلة');
      // The whole booking's balance (its return and stay included) is owed and collected here as one total.
      const owed = (await journeyLegs(tx, booking.id)).reduce((sum, leg) => sum + legOwed(leg), 0);
      const shares = await this.collections.collectJourneyInTx(tx, cashActor, booking.id, {
        method: dto.method,
        amount: dto.amount,
        crewCustody: dto.method === 'CASH',
        reference: `حصّله مشرف الرحلة ${trip.tripCode} في الحافلة: ${name ?? ''}`.trim(),
        idempotencyKey: `crew:${dto.idempotencyKey}`,
      });
      // A repeated submit finds the collection it already made, and the crew row with it.
      const existing = await tx.crewCollection.findUnique({ where: { collectionId: shares[0].collection.id } });
      if (existing) return { row: existing, repeated: true, left: 0 };
      // One crew row per record the payment settled, so each stays tied to its own booking collection.
      const rows = [];
      for (const share of shares) {
        rows.push(
          await tx.crewCollection.create({
            data: {
              tripId,
              bookingId: share.bookingId,
              collectionId: share.collection.id,
              holderId: actor.userId,
              holderName: name,
              method: dto.method,
              amount: toSar(share.amount),
              custodyId: custody?.id ?? null,
              createdById: actor.userId,
              createdByName: name,
            },
          }),
        );
      }
      return { row: { ...rows[0], bookingId: booking.id, amount: new Prisma.Decimal(dto.amount) }, repeated: false, left: owed - toHalalas(dto.amount) };
    }, TX_OPTIONS);

    if (!result.repeated) {
      const cash = dto.method === 'CASH';
      await this.log(tripId, actor, name, 'COLLECT', `تحصيل ${formatSar(dto.amount)} ${cash ? (result.row.custodyId ? 'نقداً (في عهدة ' + (name ?? 'المشرف') + ')' : 'نقداً (عند ' + (name ?? 'المشرف') + '، بلا عهدة مفتوحة)') : 'شبكة'} من تطبيق الفريق`);
      // The receipt by SMS, best effort and after the money is safely recorded; the app notification went with the payment.
      void this.smsReceipt(result.row.bookingId, dto.amount, result.left, trip.tripCode);
    }
    return { ...result.row, amount: Number(result.row.amount), inCustody: !!result.row.custodyId, repeated: result.repeated };
  }

  private async smsReceipt(bookingId: string, amount: number, left: number, tripCode: string) {
    try {
      if (!(await this.sms.isEnabled())) return;
      const booking = await this.prisma.booking.findUnique({ where: { id: bookingId }, select: { bookingReference: true, user: { select: { phone: true } }, passengers: { where: { cancelled: false }, select: { phone: true }, take: 1 } } });
      if (!booking) return;
      const phone = booking.passengers[0]?.phone ?? booking.user.phone;
      await this.sms.send(
        [phone],
        `دروب الهجرة: استلمنا ${formatSar(amount)} للحجز ${booking.bookingReference} على رحلة ${tripCode}. المتبقي ${formatSar(toSar(Math.max(0, left)))}. شكرًا لك.`,
      );
    } catch (error) {
      this.logger.warn(`receipt SMS failed: ${(error as Error).message}`);
    }
  }

  // ───────────────────────── other trip income ─────────────────────────

  async listIncome(actor: CashActor, tripId: string) {
    await this.assertAssigned(actor, tripId);
    const rows = await this.prisma.tripIncome.findMany({ where: { tripId }, orderBy: { createdAt: 'desc' } });
    const standing = rows.filter((row) => !row.voidedAt);
    const now = Date.now();
    return {
      total: toSar(standing.reduce((sum, row) => sum + toHalalas(row.amount), 0)),
      cash: toSar(standing.filter((row) => row.method === 'CASH').reduce((sum, row) => sum + toHalalas(row.amount), 0)),
      items: rows.map((row) => ({
        ...incomeView(row),
        canVoid: !row.voidedAt && row.createdById === actor.userId && now - row.createdAt.getTime() < SELF_VOID_MS,
      })),
    };
  }

  async recordIncome(actor: CashActor, tripId: string, dto: CrewIncomeDto) {
    const trip = await this.runningTrip(actor, tripId);
    const name = await this.nameOf(actor);
    const idempotencyKey = `${actor.userId}:${dto.idempotencyKey}`;
    const returning = dto.bookingId && trip.reverseOfTripId ? await returningBookingIds(this.prisma, trip.reverseOfTripId) : [];

    const result = await this.prisma.$transaction(async (tx) => {
      const repeated = await tx.tripIncome.findUnique({ where: { idempotencyKey } });
      if (repeated) return { row: repeated, repeated: true };
      const custody = dto.method === 'CASH' ? await this.openCustodyInTx(tx, actor, tripId) : null;
      // Cash has to sit somewhere until it is handed in; without a custody there is nowhere to keep it on record.
      if (dto.method === 'CASH' && !custody) throw new ConflictException('لا توجد لك عهدة مفتوحة على هذه الرحلة: سجّل الإيراد شبكة، أو اطلب من المكتب صرف عهدة لك');
      let passenger: { bookingId: string; bookingReference: string; passengerName: string | null } | null = null;
      if (dto.bookingId) {
        const booking = await tx.booking.findUnique({
          where: { id: dto.bookingId },
          select: { id: true, tripId: true, bookingReference: true, user: { select: { name: true } }, passengers: { where: { cancelled: false }, select: { fullName: true }, take: 1 } },
        });
        if (!booking || (booking.tripId !== tripId && !returning.includes(booking.id))) throw new NotFoundException('الحجز ليس على هذه الرحلة');
        passenger = { bookingId: booking.id, bookingReference: booking.bookingReference, passengerName: dto.passengerName?.trim() || booking.passengers[0]?.fullName || booking.user.name };
      }
      const row = await tx.tripIncome.create({
        data: {
          tripId,
          type: dto.type,
          method: dto.method,
          amount: dto.amount,
          custodyId: custody?.id ?? null,
          bookingId: passenger?.bookingId ?? null,
          bookingReference: passenger?.bookingReference ?? null,
          passengerName: passenger?.passengerName ?? null,
          note: dto.note?.trim() || null,
          idempotencyKey,
          createdById: actor.userId,
          createdByName: name,
        },
      });
      return { row, repeated: false };
    }, TX_OPTIONS);

    if (!result.repeated) {
      await this.log(tripId, actor, name, 'INCOME', `إيراد ${INCOME_TYPE_LABELS[dto.type]} ${formatSar(dto.amount)} ${dto.method === 'CASH' ? 'نقداً (في العهدة)' : 'شبكة'}${dto.note ? ' · ' + dto.note.trim() : ''}`);
    }
    return { ...incomeView(result.row), repeated: result.repeated };
  }

  /** The recorder takes back their own entry within SELF_VOID_MS; the office (trip_accounts.manage) any time before the closing. */
  async voidIncome(actor: CashActor, id: string, reason: string, asOffice: boolean) {
    const name = await this.nameOf(actor);
    const row = await this.prisma.$transaction(async (tx) => {
      const found = await tx.tripIncome.findUnique({ where: { id }, include: { trip: { select: { financeClosedAt: true, ownerCityId: true } } } });
      if (!found || (!asOffice && found.createdById !== actor.userId)) throw new NotFoundException('هذا الإيراد غير موجود');
      // The office voids on the trips of its cities only (Trip.ownerCityId; 2026-12-13).
      if (asOffice && !canReachTrip(await completeScopeUser(tx, actor), found.trip)) throw new NotFoundException('هذا الإيراد غير موجود');
      // Outside the transaction's client, so a refusal still leaves its line in the lock's log.
      if (asOffice) await assertTripUnlocked(this.prisma, actor, found.tripId);
      if (found.voidedAt) throw new ConflictException('هذا الإيراد ملغى مسبقًا');
      if (found.trip.financeClosedAt) throw new ConflictException('أُقفلت حسابات هذه الرحلة، فلا يمكن إلغاء إيرادها');
      if (!asOffice && Date.now() - found.createdAt.getTime() > SELF_VOID_MS) throw new ForbiddenException('مضى وقت الإلغاء من التطبيق، اطلب من المكتب إلغاءه');
      if (found.custodyId) {
        // Once the custody is settled, its cash was counted into a drawer: voiding now would leave the drawer short.
        await tx.$queryRaw`SELECT "id" FROM "Custody" WHERE "id" = ${found.custodyId} FOR UPDATE`;
        const custody = await tx.custody.findUnique({ where: { id: found.custodyId }, select: { status: true } });
        if (custody?.status !== 'OPEN') throw new ConflictException('سُوّيت العهدة التي يقع فيها هذا الإيراد، فلا يمكن إلغاؤه');
      }
      return tx.tripIncome.update({ where: { id }, data: { voidedAt: new Date(), voidedByName: name, voidReason: reason } });
    }, TX_OPTIONS);
    await this.log(row.tripId, actor, name, 'INCOME_VOID', `إلغاء إيراد ${INCOME_TYPE_LABELS[row.type]} ${formatSar(Number(row.amount))}: ${reason}`);
    return incomeView(row);
  }

  private async assertAssigned(actor: CashActor, tripId: string) {
    if (actor.role === 'ADMIN') return;
    const assigned = await this.prisma.trip.count({
      where: { id: tripId, OR: [{ drivers: { some: { userId: actor.userId } } }, { supervisors: { some: { userId: actor.userId } } }] },
    });
    if (assigned === 0) throw new ForbiddenException('هذه الرحلة غير مسندة إليك');
  }
}

type IncomeRow = Prisma.TripIncomeGetPayload<object>;
export const incomeView = (row: IncomeRow) => ({
  id: row.id,
  tripId: row.tripId,
  type: row.type,
  typeLabel: INCOME_TYPE_LABELS[row.type],
  method: row.method,
  amount: Number(row.amount),
  inCustody: !!row.custodyId,
  bookingId: row.bookingId,
  bookingReference: row.bookingReference,
  passengerName: row.passengerName,
  note: row.note,
  createdAt: row.createdAt,
  createdByName: row.createdByName,
  voidedAt: row.voidedAt,
  voidedByName: row.voidedByName,
  voidReason: row.voidReason,
});

