import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { BookingEventsService } from '../../common/services/booking-events.service';
import { InvoiceLedgerService } from '../../common/services/invoice-ledger.service';
import { formatSar } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { legOwed } from '../../common/utils/journey-money.util';
import { decisionClosure, PAID_PAYMENT_STATUSES } from '../../common/utils/payment.util';
import { branchIdWhere, canReachBranchIn, loadScopeFor } from '../../common/utils/permission-scope.util';
import { riyadhDate, riyadhDaysRange } from '../../common/utils/time.util';
import { toHalalas, toSar } from '../bookings/bookings.service';
import { CashActor } from '../cash/cash.service';
import { CollectionsService } from '../cash/collections.service';
import { assertPeriodOpen } from '../closings/period-lock';
import { AdjustmentsService } from '../hr/adjustments.service';
import { CancelDecisionDto, DecideUncollectedDto, UncollectedCountsQuery, UncollectedQuery } from './uncollected.dto';

const DECIDE_KEYS = ['collections.uncollected_decide'] as const;
const VIEW_KEYS = ['collections.view', 'collections.uncollected_decide'] as const;
const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };
const PAGE_SIZE = 50;
/** The most unpaid records of ended trips read at once; past it the answer says it was cut. */
const CANDIDATE_CAP = 5000;
/** A booking that was confirmed (or boarded) and never paid in full; an unconfirmed app booking (PENDING) is not chased. */
const OWING: ('CONFIRMED' | 'BOARDED')[] = ['CONFIRMED', 'BOARDED'];
const NOT_AWAITING_APPROVAL: Prisma.BookingWhereInput = { OR: [{ marketerApproval: null }, { marketerApproval: { not: 'PENDING' } }] };
const MODE_LABELS: Record<string, string> = { DEDUCT: 'خصم كامل من راتب الموظف', PARTIAL: 'خصم جزئي من الراتب وإعفاء الباقي', WAIVE: 'إعفاء كامل (خسارة على الشركة)' };
const SOURCE_LABELS: Record<string, string> = { assignee: 'المسؤول عن التحصيل', creator: 'منشئ الحجز', chosen: 'اختاره صاحب القرار' };

const decisionCode = (number: number) => `UD-${String(number).padStart(4, '0')}`;
const adjustmentCode = (number: number) => `ADJ-${String(number).padStart(4, '0')}`;

const LEG_SELECT = {
  id: true,
  bookingReference: true,
  groupReference: true,
  status: true,
  marketerApproval: true,
  branchId: true,
  totalPrice: true,
  source: true,
  createdById: true,
  createdByName: true,
  collectionAssigneeId: true,
  collectionAssigneeName: true,
  collectionAssignee: { select: { name: true } },
  branch: { select: { name: true, cityId: true } },
  user: { select: { name: true, phone: true } },
  passengers: { where: { cancelled: false }, orderBy: { position: 'asc' }, take: 1, select: { fullName: true, phone: true } },
  trip: { select: { id: true, tripCode: true, departureTime: true, arrivalTime: true, estimatedArrivalAt: true, origin: true, destination: true, tripStatus: true } },
  payment: { select: { amount: true, walletAmount: true, status: true, method: true, waivedAmount: true } },
  collections: { select: { amount: true, method: true } },
} satisfies Prisma.BookingSelect;
type Leg = Prisma.BookingGetPayload<{ select: typeof LEG_SELECT }>;

const DECISION_SELECT = {
  id: true,
  number: true,
  bookingId: true,
  bookingIds: true,
  branchId: true,
  tripId: true,
  mode: true,
  amountDue: true,
  deducted: true,
  waived: true,
  shares: true,
  employeeId: true,
  employeeName: true,
  employeeSource: true,
  collectionIds: true,
  decidedById: true,
  decidedByName: true,
  decidedAt: true,
  note: true,
  status: true,
  cancelledById: true,
  cancelledByName: true,
  cancelledAt: true,
  cancelReason: true,
  branch: { select: { name: true } },
  trip: { select: { tripCode: true } },
  payrollAdjustment: { select: { id: true, number: true, month: true, status: true, items: { where: { line: { run: { status: { not: 'DRAFT' } } } }, select: { id: true } } } },
} satisfies Prisma.UncollectedDecisionSelect;
type DecisionRow = Prisma.UncollectedDecisionGetPayload<{ select: typeof DECISION_SELECT }>;
type Share = { bookingId: string; deducted: number; waived: number; collectionId: string | null; previousMethod: string | null };

/** When a trip is over: its expected arrival, else its scheduled one. */
const endedAt = (trip: Leg['trip']) => trip.estimatedArrivalAt ?? trip.arrivalTime;
const byDeparture = (a: Leg, b: Leg) => a.trip.departureTime.getTime() - b.trip.departureTime.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const phoneDigits = (text: string) => {
  const digits = text.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/\D/g, '');
  return digits.startsWith('966') ? digits.slice(3) : digits.replace(/^0/, '');
};

/** Who answers for a journey's unpaid balance: whoever its collection was assigned to, else whoever made it. */
function suggestedOf(head: Leg): { id: string; name: string | null; why: 'assignee' | 'creator' } | null {
  if (head.collectionAssigneeId) return { id: head.collectionAssigneeId, name: head.collectionAssignee?.name ?? head.collectionAssigneeName, why: 'assignee' };
  if (head.createdById) return { id: head.createdById, name: head.createdByName, why: 'creator' };
  return null;
}

/** One journey (all live records of a booking) as a row of the list. Money in SAR. */
function journeyRow(legs: Leg[]) {
  const sorted = [...legs].sort(byDeparture);
  const head = sorted[0];
  const last = sorted.reduce((latest, leg) => (endedAt(leg.trip) > endedAt(latest.trip) ? leg : latest), sorted[0]);
  const total = sorted.reduce((sum, leg) => sum + toHalalas(leg.totalPrice), 0);
  const remaining = sorted.reduce((sum, leg) => sum + legOwed(leg), 0);
  const passenger = head.passengers[0];
  const closure = sorted.reduce(
    (acc, leg) => {
      const one = decisionClosure(leg.payment, leg.collections);
      return { salaryDeducted: acc.salaryDeducted + one.salaryDeducted, waived: acc.waived + one.waived };
    },
    { salaryDeducted: 0, waived: 0 },
  );
  return {
    bookingId: head.id,
    bookingIds: sorted.map((leg) => leg.id),
    reference: head.bookingReference,
    references: sorted.map((leg) => leg.bookingReference),
    customerName: passenger?.fullName ?? head.user.name,
    customerPhone: passenger?.phone ?? head.user.phone,
    trip: {
      id: last.trip.id,
      code: last.trip.tripCode,
      departureTime: head.trip.departureTime,
      origin: head.trip.origin,
      destination: head.trip.destination,
      finishedAt: endedAt(last.trip),
    },
    tripCodes: sorted.map((leg) => leg.trip.tripCode),
    branchId: head.branchId,
    branchName: head.branch?.name ?? (head.source === 'APP' ? 'التطبيق' : null),
    createdByName: head.createdByName,
    /** Before any decision the booking's whole price; paid = total - remaining (wallet included), as on the collection list. */
    total: toSar(total),
    paid: toSar(total - remaining - closure.salaryDeducted - closure.waived),
    remaining: toSar(remaining),
    salaryDeducted: toSar(closure.salaryDeducted),
    waived: toSar(closure.waived),
    suggestedEmployee: suggestedOf(head),
    /** Internal: the journey's whole state for the decision. */
    _legs: sorted,
  };
}

@Injectable()
export class UncollectedService {
  constructor(
    private prisma: PrismaService,
    private collections: CollectionsService,
    private events: BookingEventsService,
    private invoices: InvoiceLedgerService,
    private adjustments: AdjustmentsService,
  ) {}

  // ---------------------------------------------------------------- reading

  /** Bookings in the actor's money reach (their branch, or their cities' at «مدينته»), narrowed by the filters. */
  private async bookingScope(actor: CashActor, branchId?: string, cityId?: string): Promise<Prisma.BookingWhereInput> {
    const scope = await this.collections.branchScope(actor, branchId, VIEW_KEYS);
    const city: Prisma.BookingWhereInput = cityId
      ? { OR: [{ branch: { cityId } }, { branchId: null, OR: [{ sellingCityId: cityId }, { trip: { ownerCityId: cityId } }] }] }
      : {};
    return { AND: [scope, city] };
  }

  /**
   * Every journey still owing after all its trips ended, in reach: a record confirmed or boarded, not under cancellation
   * review, not a marketer's booking awaiting approval. Its other records join it from any branch, as on the collection list.
   */
  async waitingRows(actor: CashActor, filter: { branchId?: string; cityId?: string }) {
    const scope = await this.bookingScope(actor, filter.branchId, filter.cityId);
    const candidates = await this.prisma.booking.findMany({
      where: { AND: [scope, NOT_AWAITING_APPROVAL], status: { in: OWING }, trip: { tripStatus: 'COMPLETED' }, payment: { status: { notIn: PAID_PAYMENT_STATUSES } } },
      orderBy: { trip: { arrivalTime: 'asc' } },
      take: CANDIDATE_CAP + 1,
      select: { id: true, groupReference: true },
    });
    const truncated = candidates.length > CANDIDATE_CAP;
    const kept = candidates.slice(0, CANDIDATE_CAP);
    const groups = [...new Set(kept.map((row) => row.groupReference).filter((group): group is string => !!group))];
    const single = kept.filter((row) => !row.groupReference).map((row) => row.id);
    const legs = kept.length
      ? await this.prisma.booking.findMany({
          where: { OR: [...(single.length ? [{ id: { in: single } }] : []), ...(groups.length ? [{ groupReference: { in: groups }, status: { not: 'CANCELLED' as const } }] : [])] },
          select: LEG_SELECT,
        })
      : [];
    const journeys = new Map<string, Leg[]>();
    for (const leg of legs) {
      const key = leg.groupReference ?? leg.id;
      journeys.set(key, [...(journeys.get(key) ?? []), leg]);
    }
    const rows = [...journeys.values()]
      .filter((records) =>
        records.every((leg) => leg.trip.tripStatus === 'COMPLETED' && leg.status !== 'PENDING_CANCELLATION_REVIEW' && leg.marketerApproval !== 'PENDING') &&
        records.some((leg) => (OWING as string[]).includes(leg.status)),
      )
      .map(journeyRow)
      .filter((row) => row.remaining > 0)
      .sort((a, b) => a.trip.finishedAt.getTime() - b.trip.finishedAt.getTime());
    return { rows, truncated };
  }

  async list(actor: CashActor, query: UncollectedQuery) {
    const status = query.status ?? 'waiting';
    const page = query.page ?? 1;
    const range = query.from || query.to ? riyadhDaysRange(query.from ?? '2000-01-01', query.to ?? '2999-12-31') : undefined;
    if (range === null) throw new BadRequestException('الفترة غير صحيحة');

    if (status === 'waiting') {
      const { rows, truncated } = await this.waitingRows(actor, query);
      const words = (query.q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      const filtered = rows.filter((row) => {
        if (range && (row.trip.finishedAt < range.gte || row.trip.finishedAt >= range.lt)) return false;
        if (!words.length) return true;
        const text = [...row.references, row.customerName, row.customerPhone && phoneDigits(row.customerPhone), row.suggestedEmployee?.name, ...row.tripCodes].filter(Boolean).join(' ').toLowerCase();
        return words.every((word) => text.includes(word) || (/\d{3,}/.test(word) && text.includes(phoneDigits(word))));
      });
      return {
        status,
        items: filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(({ _legs, ...row }) => ({ ...row, decision: null })),
        total: filtered.length,
        page,
        pageSize: PAGE_SIZE,
        summary: { count: filtered.length, remaining: toSar(filtered.reduce((sum, row) => sum + toHalalas(row.remaining), 0)), deducted: 0, waived: 0 },
        truncated,
      };
    }

    const scope = await this.bookingScope(actor, query.branchId, query.cityId);
    const q = query.q?.trim();
    const where: Prisma.UncollectedDecisionWhereInput = {
      status: status === 'decided' ? 'DECIDED' : 'CANCELLED',
      booking: scope,
      ...(range && { decidedAt: range }),
      ...(q && {
        OR: [
          { booking: { bookingReference: { contains: q, mode: 'insensitive' } } },
          { booking: { user: { name: { contains: q, mode: 'insensitive' } } } },
          { booking: { user: { phone: { contains: phoneDigits(q) || q } } } },
          { employeeName: { contains: q, mode: 'insensitive' } },
        ],
      }),
    };
    const [count, sums, decisions] = await Promise.all([
      this.prisma.uncollectedDecision.count({ where }),
      this.prisma.uncollectedDecision.aggregate({ where, _sum: { deducted: true, waived: true, amountDue: true } }),
      this.prisma.uncollectedDecision.findMany({ where, orderBy: { decidedAt: 'desc' }, skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE, select: DECISION_SELECT }),
    ]);
    const legs = await this.prisma.booking.findMany({ where: { id: { in: decisions.flatMap((row) => row.bookingIds) } }, select: LEG_SELECT });
    const legById = new Map(legs.map((leg) => [leg.id, leg]));
    const items = await Promise.all(
      decisions.map(async (decision) => {
        const records = decision.bookingIds.map((id) => legById.get(id)).filter((leg): leg is Leg => !!leg);
        const { _legs, ...row } = journeyRow(records.length ? records : [legById.get(decision.bookingId)!].filter(Boolean));
        return { ...row, decision: await this.shape(decision) };
      }),
    );
    return {
      status,
      items,
      total: count,
      page,
      pageSize: PAGE_SIZE,
      summary: { count, remaining: 0, amountDue: Number(sums._sum.amountDue ?? 0), deducted: Number(sums._sum.deducted ?? 0), waived: Number(sums._sum.waived ?? 0) },
      truncated: false,
    };
  }

  async counts(actor: CashActor, query: UncollectedCountsQuery) {
    const { rows, truncated } = await this.waitingRows(actor, query);
    return { waiting: { count: rows.length, amount: toSar(rows.reduce((sum, row) => sum + toHalalas(row.remaining), 0)) }, truncated };
  }

  async decision(actor: CashActor, id: string) {
    const row = await this.prisma.uncollectedDecision.findUnique({ where: { id }, select: DECISION_SELECT });
    if (!row) throw new NotFoundException('القرار غير موجود');
    await this.collections.assertBookingVisible(actor, row.bookingId, VIEW_KEYS);
    return this.shape(row);
  }

  /**
   * Who may be charged: active employees (an HR file not ended, not blocked) of the branches in reach of the decider's
   * collections.uncollected_decide. The suggested employee (an assignee may be from another branch) is accepted as well.
   */
  async employees(actor: CashActor) {
    const scope = await loadScopeFor(this.prisma, actor, DECIDE_KEYS);
    const users = await this.prisma.user.findMany({
      where: {
        ...branchIdWhere(scope),
        role: { not: 'PASSENGER' },
        blockedAt: null,
        employeeProfile: { is: { status: { not: 'TERMINATED' } } },
        id: { not: actor.userId },
      },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, phone: true, branch: { select: { name: true } } },
    });
    return users.map((user) => ({ id: user.id, name: user.name ?? user.phone, branchName: user.branch?.name ?? null }));
  }

  private async shape(row: DecisionRow) {
    const adjustment = row.payrollAdjustment;
    let cannotCancel: string | null = null;
    if (row.status !== 'DECIDED') cannotCancel = 'القرار ملغى';
    else if (adjustment && (adjustment.status !== 'PENDING' || adjustment.items.length > 0)) cannotCancel = 'طُبّق الخصم على مسيّر رواتب معتمد';
    else {
      try {
        await assertPeriodOpen(this.prisma, riyadhDate(row.decidedAt));
      } catch (error) {
        cannotCancel = (error as Error).message;
      }
    }
    return {
      id: row.id,
      number: row.number,
      code: decisionCode(row.number),
      status: row.status,
      mode: row.mode,
      modeLabel: MODE_LABELS[row.mode] ?? row.mode,
      bookingId: row.bookingId,
      bookingIds: row.bookingIds,
      branchId: row.branchId,
      branchName: row.branch?.name ?? null,
      tripId: row.tripId,
      tripCode: row.trip?.tripCode ?? null,
      amountDue: Number(row.amountDue),
      deducted: Number(row.deducted),
      waived: Number(row.waived),
      employee: row.employeeId || row.employeeName ? { id: row.employeeId, name: row.employeeName, source: row.employeeSource, sourceLabel: row.employeeSource ? (SOURCE_LABELS[row.employeeSource] ?? row.employeeSource) : null } : null,
      payrollAdjustment: adjustment ? { id: adjustment.id, code: adjustmentCode(adjustment.number), month: adjustment.month, status: adjustment.status, appliedToApprovedPayroll: adjustment.items.length > 0 } : null,
      collectionIds: row.collectionIds,
      decidedBy: { id: row.decidedById, name: row.decidedByName },
      decidedAt: row.decidedAt,
      note: row.note,
      cancelled: row.status === 'CANCELLED' ? { byId: row.cancelledById, byName: row.cancelledByName, at: row.cancelledAt, reason: row.cancelReason } : null,
      canCancel: cannotCancel === null,
      cannotCancelReason: cannotCancel,
    };
  }

  // ---------------------------------------------------------------- deciding

  /**
   * Closes a finished journey's unpaid balance: the deducted part (DEDUCT: all, PARTIAL: deductAmount) becomes a
   * SALARY_DEDUCTION collection on each record (earliest first, as a payment is split) and one deduction on the charged
   * employee's next open payroll; the rest is waived on each record (Payment.waivedAmount, off Payment.amount). Every
   * record ends paid. Nothing enters a drawer or the bank, the customer is not notified and earns no points for it.
   */
  async decide(actor: CashActor, bookingId: string, dto: DecideUncollectedDto) {
    await this.collections.assertBookingVisible(actor, bookingId, DECIDE_KEYS);
    const scope = await loadScopeFor(this.prisma, actor, DECIDE_KEYS);
    const note = dto.note?.trim() || null;

    const decisionId = await this.prisma.$transaction(async (tx) => {
      // The journey's rows locked in departure order, as a collection and an assignment lock them, then read again.
      const first = await this.journey(tx, bookingId);
      for (const leg of first) await this.events.lock(tx, leg.id);
      const legs = await this.journey(tx, bookingId);
      if (legs.length === 0) throw new NotFoundException('الحجز غير موجود');
      if (legs.some((leg) => leg.trip.tripStatus !== 'COMPLETED')) throw new ConflictException('لم تنتهِ كل رحلات هذا الحجز بعد');
      if (legs.some((leg) => leg.status === 'PENDING_CANCELLATION_REVIEW')) throw new ConflictException('هذا الحجز بانتظار مراجعة الإلغاء');
      if (legs.some((leg) => leg.marketerApproval === 'PENDING')) throw new ConflictException('حجز المسوّق ينتظر موافقة الكاشير');
      const row = journeyRow(legs);
      const owedByLeg = legs.map((leg) => legOwed(leg));
      const total = owedByLeg.reduce((sum, value) => sum + value, 0);
      if (total === 0) throw new ConflictException('لا يوجد مبلغ مستحق على هذا الحجز');
      const head = legs[0];

      let deduct = 0;
      if (dto.mode === 'DEDUCT') deduct = total;
      else if (dto.mode === 'PARTIAL') {
        deduct = toHalalas(dto.deductAmount ?? 0);
        if (deduct <= 0 || deduct >= total) throw new BadRequestException(`الخصم الجزئي أكبر من صفر وأقل من المتبقي ${formatSar(toSar(total))}`);
      }
      const waive = total - deduct;

      // Who is charged: the one picked, else the suggested one. A full waiver keeps the responsible employee for the record.
      const suggested = suggestedOf(head);
      const pickedId = dto.employeeId?.trim() || null;
      const employeeId = pickedId ?? suggested?.id ?? null;
      const source = pickedId && pickedId !== suggested?.id ? 'chosen' : suggested?.why ?? null;
      let employee: { id: string; name: string | null } | null = null;
      if (employeeId) {
        const user = await tx.user.findUnique({
          where: { id: employeeId },
          select: { id: true, name: true, phone: true, role: true, branchId: true, blockedAt: true, employeeProfile: { select: { status: true } } },
        });
        if (deduct > 0) {
          if (!user || user.role === 'PASSENGER') throw new BadRequestException('الموظف غير موجود');
          if (user.id === actor.userId) throw new ForbiddenException('لا يمكنك تسجيل خصم على راتبك، يتولاه موظف آخر');
          if (!user.employeeProfile) throw new ConflictException(`لم يُنشأ الملف الوظيفي لـ ${user.name ?? user.phone} بعد، فلا يُخصم من راتبه: اختر موظفًا آخر أو أعفِ المبلغ`);
          if (user.employeeProfile.status === 'TERMINATED') throw new ConflictException('انتهت خدمة هذا الموظف: اختر موظفًا آخر أو أعفِ المبلغ');
          // Someone other than the suggested employee must be within the decider's reach.
          if (source === 'chosen' && !canReachBranchIn(scope, user.branchId)) throw new ForbiddenException('هذا الموظف خارج نطاق صلاحيتك');
        }
        if (user) employee = { id: user.id, name: user.name ?? user.phone };
      } else if (deduct > 0) {
        throw new BadRequestException('لا يوجد موظف مسؤول عن هذا الحجز: اختر الموظف الذي يُخصم من راتبه');
      }

      // Recorded today: today must not sit inside an approved closing.
      await assertPeriodOpen(tx, riyadhDate(new Date()));
      if (await tx.uncollectedDecision.findFirst({ where: { bookingId: head.id, status: 'DECIDED' }, select: { id: true } })) throw new ConflictException('سبق اتخاذ قرار على هذا الحجز');

      const lastLeg = legs.reduce((latest, leg) => (endedAt(leg.trip) > endedAt(latest.trip) ? leg : latest), legs[0]);
      const decision = await tx.uncollectedDecision.create({
        data: {
          bookingId: head.id,
          bookingIds: legs.map((leg) => leg.id),
          branchId: head.branchId,
          tripId: lastLeg.trip.id,
          mode: dto.mode,
          amountDue: toSar(total),
          deducted: toSar(deduct),
          waived: toSar(waive),
          shares: [],
          employeeId: employee?.id ?? null,
          employeeName: employee?.name ?? suggested?.name ?? null,
          employeeSource: source,
          collectionIds: [],
          decidedById: actor.userId,
          decidedByName: actor.name ?? null,
          note,
        },
        select: { id: true, number: true },
      });
      const code = decisionCode(decision.number);

      // Earliest record first, as one payment settles a journey; each record keeps its own share.
      let left = deduct;
      const shares: Share[] = [];
      const collectionIds: string[] = [];
      for (const [index, leg] of legs.entries()) {
        const owed = owedByLeg[index];
        if (owed === 0 || !leg.payment) continue;
        const deducted = Math.min(left, owed);
        left -= deducted;
        const waived = owed - deducted;
        let collectionId: string | null = null;
        if (deducted > 0) {
          const collection = await tx.bookingCollection.create({
            data: {
              bookingId: leg.id,
              method: 'SALARY_DEDUCTION',
              amount: toSar(deducted),
              branchId: leg.branchId,
              reference: code,
              idempotencyKey: `uncollected:${decision.id}:${index}`,
              createdById: actor.userId,
              createdByName: actor.name ?? null,
            },
            select: { id: true },
          });
          collectionId = collection.id;
          collectionIds.push(collection.id);
        }
        const tookMoney = leg.collections.some((c) => c.method !== 'SALARY_DEDUCTION');
        const method = deducted > 0 ? (tookMoney ? 'mixed' : 'salary_deduction') : tookMoney ? leg.payment.method : 'waived';
        await tx.payment.update({
          where: { bookingId: leg.id },
          data: {
            status: 'COMPLETED',
            method,
            ...(waived > 0 && { amount: { decrement: toSar(waived) }, waivedAmount: { increment: toSar(waived) } }),
          },
        });
        shares.push({ bookingId: leg.id, deducted: toSar(deducted), waived: toSar(waived), collectionId, previousMethod: leg.payment.method });
        await this.events.record(tx, {
          bookingId: leg.id,
          action: 'UNCOLLECTED_DECIDED',
          actorId: actor.userId,
          reason: note ?? undefined,
          before: { remaining: toSar(owed) },
          after: { decision: code, mode: dto.mode, salaryDeduction: toSar(deducted), waived: toSar(waived), employee: employee?.name ?? null, remaining: 0 },
        });
      }
      // The booking is paid now, so it has its invoice like any paid booking.
      await this.invoices.ensure(tx, head.id);

      let payrollAdjustmentId: string | null = null;
      if (deduct > 0 && employee) {
        const tripCodes = [...new Set(row.tripCodes)].join('، ');
        const adjustment = await this.adjustments.fromUncollectedBooking(
          tx,
          {
            userId: employee.id,
            amount: toSar(deduct),
            reason: `مبلغ غير محصّل من الحجز ${head.bookingReference} (رحلة ${tripCodes}) — قرار ${code}${note ? `: ${note}` : ''}`,
            details: `الحجز ${head.bookingReference}، قرار ${code}${note ? `. ${note}` : ''}`,
          },
          { userId: actor.userId, name: actor.name },
        );
        payrollAdjustmentId = adjustment.id;
      }
      await tx.uncollectedDecision.update({
        where: { id: decision.id },
        data: { shares: shares as unknown as Prisma.InputJsonValue, collectionIds, payrollAdjustmentId },
      });
      return decision.id;
    }, TX_OPTIONS).catch((error) => {
      // Two deciders at once: the partial unique index keeps one live decision per journey.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new ConflictException('سبق اتخاذ قرار على هذا الحجز');
      throw error;
    });
    return this.decision(actor, decisionId);
  }

  /**
   * Undoes a decision while its payroll deduction is untouched by an approved payroll and the day it was made is not
   * inside an approved closing: its SALARY_DEDUCTION collections are removed (they moved no money), each record's waived
   * part goes back on its Payment, the deduction is cancelled, and the booking owes its balance again.
   */
  async cancel(actor: CashActor, id: string, dto: CancelDecisionDto) {
    const found = await this.prisma.uncollectedDecision.findUnique({ where: { id }, select: { bookingId: true, status: true } });
    if (!found) throw new NotFoundException('القرار غير موجود');
    if (found.status !== 'DECIDED') throw new ConflictException('القرار ملغى من قبل');
    await this.collections.assertBookingVisible(actor, found.bookingId, DECIDE_KEYS);
    const reason = dto.reason.trim();

    await this.prisma.$transaction(async (tx) => {
      const decision = await tx.uncollectedDecision.findUniqueOrThrow({ where: { id }, select: DECISION_SELECT });
      // Rows locked in departure order, as everywhere else.
      const legs = await tx.booking.findMany({ where: { id: { in: decision.bookingIds } }, select: { id: true, trip: { select: { departureTime: true } } } });
      legs.sort((a, b) => a.trip.departureTime.getTime() - b.trip.departureTime.getTime() || (a.id < b.id ? -1 : 1));
      for (const leg of legs) await this.events.lock(tx, leg.id);

      const { count } = await tx.uncollectedDecision.updateMany({
        where: { id, status: 'DECIDED' },
        data: { status: 'CANCELLED', cancelledById: actor.userId, cancelledByName: actor.name ?? null, cancelledAt: new Date(), cancelReason: reason },
      });
      if (!count) throw new ConflictException('القرار ملغى من قبل');
      await assertPeriodOpen(tx, riyadhDate(decision.decidedAt));
      if (decision.payrollAdjustment) await this.adjustments.cancelUncollected(tx, decision.payrollAdjustment.id, { name: actor.name }, `إلغاء قرار ${decisionCode(decision.number)}: ${reason}`);

      if (decision.collectionIds.length) {
        // BookingCollection is append-only; its trigger lets this transaction alone remove its own salary-deduction rows.
        await tx.$queryRaw`SELECT set_config('durob.void_salary_deduction', 'on', true)`;
        await tx.bookingCollection.deleteMany({ where: { id: { in: decision.collectionIds }, method: 'SALARY_DEDUCTION' } });
        await tx.$queryRaw`SELECT set_config('durob.void_salary_deduction', 'off', true)`;
      }
      const shares = (decision.shares as unknown as Share[]) ?? [];
      for (const share of shares) {
        const payment = await tx.payment.findUnique({ where: { bookingId: share.bookingId }, select: { id: true } });
        if (!payment) continue;
        await tx.payment.update({
          where: { bookingId: share.bookingId },
          data: {
            status: 'PENDING',
            method: share.previousMethod,
            ...(share.waived > 0 && { amount: { increment: share.waived }, waivedAmount: { decrement: share.waived } }),
          },
        });
        await this.events.record(tx, {
          bookingId: share.bookingId,
          action: 'UNCOLLECTED_DECISION_CANCELLED',
          actorId: actor.userId,
          reason,
          before: { decision: decisionCode(decision.number), salaryDeduction: share.deducted, waived: share.waived },
          after: { remaining: toSar(toHalalas(share.deducted) + toHalalas(share.waived)) },
        });
      }
    }, TX_OPTIONS);
    return this.decision(actor, id);
  }

  /** The live records of a booking's journey with what the decision reads, earliest trip first. */
  private async journey(tx: Prisma.TransactionClient, bookingId: string): Promise<Leg[]> {
    const booking = await tx.booking.findUnique({ where: { id: bookingId }, select: { id: true, groupReference: true } });
    if (!booking) return [];
    const legs = await tx.booking.findMany({
      where: booking.groupReference ? { groupReference: booking.groupReference, status: { not: 'CANCELLED' } } : { id: booking.id },
      select: LEG_SELECT,
    });
    return legs.sort(byDeparture);
  }

  /** For the daily reminder: each branch's waiting journeys (every branch, no actor). Money in halalas. */
  async waitingByBranch() {
    const candidates = await this.prisma.booking.findMany({
      where: { AND: [NOT_AWAITING_APPROVAL], status: { in: OWING }, trip: { tripStatus: 'COMPLETED' }, payment: { status: { notIn: PAID_PAYMENT_STATUSES } } },
      take: CANDIDATE_CAP,
      select: { id: true, groupReference: true },
    });
    const groups = [...new Set(candidates.map((row) => row.groupReference).filter((group): group is string => !!group))];
    const single = candidates.filter((row) => !row.groupReference).map((row) => row.id);
    if (!candidates.length) return [];
    const legs = await this.prisma.booking.findMany({
      where: { OR: [...(single.length ? [{ id: { in: single } }] : []), ...(groups.length ? [{ groupReference: { in: groups }, status: { not: 'CANCELLED' as const } }] : [])] },
      select: { ...LEG_SELECT, sellingCityId: true, trip: { select: { ...LEG_SELECT.trip.select, ownerCityId: true } } },
    });
    const journeys = new Map<string, typeof legs>();
    for (const leg of legs) journeys.set(leg.groupReference ?? leg.id, [...(journeys.get(leg.groupReference ?? leg.id) ?? []), leg]);
    const result = new Map<string, { branchId: string | null; cityId: string | null; count: number; amount: number }>();
    for (const records of journeys.values()) {
      if (!records.every((leg) => leg.trip.tripStatus === 'COMPLETED' && leg.status !== 'PENDING_CANCELLATION_REVIEW' && leg.marketerApproval !== 'PENDING')) continue;
      const owed = records.reduce((sum, leg) => sum + legOwed(leg), 0);
      if (owed === 0) continue;
      const head = [...records].sort(byDeparture)[0];
      const cityId = head.branch?.cityId ?? head.sellingCityId ?? head.trip.ownerCityId ?? null;
      const key = head.branchId ?? `city:${cityId ?? ''}`;
      const entry = result.get(key) ?? { branchId: head.branchId, cityId, count: 0, amount: 0 };
      entry.count += 1;
      entry.amount += owed;
      result.set(key, entry);
    }
    return [...result.values()];
  }
}

