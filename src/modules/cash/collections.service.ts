import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { BookingStatus, CollectionMethod, Prisma } from '@prisma/client';
import { BookingEventsService } from '../../common/services/booking-events.service';
import { InvoiceLedgerService } from '../../common/services/invoice-ledger.service';
import { LoyaltyService } from '../../common/services/loyalty.service';
import { formatSar, NotificationsService } from '../../common/services/notifications.service';
import { PaymentLedgerService } from '../../common/services/payment-ledger.service';
import { PrismaService } from '../../common/services/prisma.service';
import { randomUUID } from 'crypto';
import { recordIntercityDue } from '../../common/utils/intercity.util';
import { journeyLegs, legOwed } from '../../common/utils/journey-money.util';
import { PAID_PAYMENT_STATUSES, paymentFigures } from '../../common/utils/payment.util';
import { riyadhDayRange, startOfRiyadhDay } from '../../common/utils/time.util';
import { awaitsDecision, countJourneys, DECISION_MODE_LABELS, DECISION_MODE_SHORT, decisionCode, suggestedEmployeeOf, tripEndedAt } from '../../common/utils/uncollected.util';
import { toHalalas, toSar } from '../bookings/bookings.service';
import { CashActor, CashService } from './cash.service';
import { assertBranchInScope, bookingInScope, bookingWhere, branchIdWhere, loadScopeFor } from '../../common/utils/permission-scope.util';

/** The collection permissions whose «مدينته» reaches every branch of the employee's cities (was cash.all_branches). */
const COLLECTION_SCOPE_KEYS = ['collections.view', 'collections.collect', 'collections.assign'];
import { EXTRA_RANKS_SELECT, permissionsOf } from '../../common/permissions';
import { AssignCollectorDto, AssignmentReportQuery, CollectionPeriod, CollectionStage, CollectionsQuery, CollectPaymentDto } from './collections.dto';

const DAY_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 50;
const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };
// A booking under cancellation review may be refunded, so it is not chased for more money.
const COLLECTIBLE: BookingStatus[] = ['PENDING', 'CONFIRMED', 'BOARDED'];
/** A marketer's booking still waiting for a cashier's approval is not owed yet. */
const NOT_AWAITING_APPROVAL: Prisma.BookingWhereInput = { OR: [{ marketerApproval: null }, { marketerApproval: { not: 'PENDING' } }] };
const PAYMENT_METHOD: Record<CollectionMethod, string> = { CASH: 'cash', NETWORK: 'network', TRANSFER: 'transfer', SALARY_DEDUCTION: 'salary_deduction', ONLINE: 'online' };

const periodFilter = (period: CollectionPeriod, now: Date): Prisma.DateTimeFilter | undefined => {
  const today = startOfRiyadhDay(now);
  if (period === 'today') return { gte: today, lt: new Date(today.getTime() + DAY_MS) };
  if (period === 'week') return { gte: today, lt: new Date(today.getTime() + 7 * DAY_MS) };
  if (period === 'overdue') return { lt: today };
  return undefined;
};

type Stage = Exclude<CollectionStage, 'all'>;
const STAGE_KEYS: Stage[] = ['overdue', 'dueToday', 'unpaid', 'partial'];

/**
 * Where a row stands for collection, by its first leg's day and what was paid: its trip already went (overdue),
 * it goes today (due today), or later with nothing paid (unpaid) or part paid (partial).
 */
const collectionStage = (row: { departureTimes: Date[]; hasPaidAnything: boolean }, now: Date): Stage => {
  const today = startOfRiyadhDay(now).getTime();
  const first = Math.min(...row.departureTimes.map((time) => time.getTime()));
  if (first < today) return 'overdue';
  if (first < today + DAY_MS) return 'dueToday';
  return row.hasPaidAnything ? 'partial' : 'unpaid';
};

/** Digits only, a Saudi mobile read the same written 05…, 9665… or +9665…. */
const phoneDigits = (text: string) => {
  const digits = text.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/\D/g, '');
  return digits.startsWith('966') ? digits.slice(3) : digits.replace(/^0/, '');
};

/** «القرار» on a row: what was decided on its unpaid balance, on whom, by whom and when. */
export type DecisionBrief = {
  id: string;
  code: string;
  mode: string;
  modeLabel: string;
  modeShort: string;
  amountDue: number;
  deducted: number;
  waived: number;
  employeeName: string | null;
  decidedByName: string | null;
  decidedAt: Date;
};

type ListRow = {
  journey: string | null;
  /** Names, phones and references of the row, lowered, for the search box. */
  searchText: string;
  bookingIds: string[];
  references: string[];
  tripCodes: string[];
  departureTimes: Date[];
  price: number;
  paid: number;
  remaining: number;
  hasPaidAnything: boolean;
  followUpNote: string | null;
  passengerCount: number;
  /** Who made each leg's booking and who collected on it so far, each name once. */
  createdBy: string[];
  collectedBy: string[];
  /** When its last trip ended. */
  finishedAt: Date;
};

/** How long a booking closed by a decision stays in the past-trips list; every decision stays in «قُرر فيها». */
const DECIDED_SHOWN_DAYS = 60;
const DECIDED_CAP = 500;

/** The most assigned records read at once for «المسندة لي» and for the assignment report; past it the answer says it was cut. */
const ASSIGNED_CAP = 5000;
const REPORT_CAP = 20_000;

/** Bookings whose collection was assigned to this employee: they see them whatever branch made them. */
const assignedTo = (userId: string): Prisma.BookingWhereInput => ({ collectionAssigneeId: userId });

/** The legs of one round trip read as a single row: the earliest leg leads, and the money is added up. */
function mergeJourneys<T extends ListRow>(rows: T[]): T[] {
  const merged: T[] = [];
  const byJourney = new Map<string, T>();
  for (const row of rows) {
    const lead = row.journey ? byJourney.get(row.journey) : undefined;
    if (!lead) {
      const copy = { ...row };
      merged.push(copy);
      if (row.journey) byJourney.set(row.journey, copy);
      continue;
    }
    lead.bookingIds = [...lead.bookingIds, ...row.bookingIds];
    lead.references = [...lead.references, ...row.references];
    lead.tripCodes = [...lead.tripCodes, ...row.tripCodes];
    lead.departureTimes = [...lead.departureTimes, ...row.departureTimes];
    lead.price = toSar(toHalalas(lead.price) + toHalalas(row.price));
    lead.paid = toSar(toHalalas(lead.paid) + toHalalas(row.paid));
    lead.remaining = toSar(toHalalas(lead.remaining) + toHalalas(row.remaining));
    lead.hasPaidAnything ||= row.hasPaidAnything;
    lead.followUpNote ??= row.followUpNote;
    lead.createdBy = [...new Set([...lead.createdBy, ...row.createdBy])];
    lead.collectedBy = [...new Set([...lead.collectedBy, ...row.collectedBy])];
    lead.passengerCount = Math.max(lead.passengerCount, row.passengerCount);
    if (row.finishedAt > lead.finishedAt) lead.finishedAt = row.finishedAt;
    lead.searchText = `${lead.searchText} ${row.searchText}`;
  }
  return merged;
}

/** What a row of the list reads from a booking. */
const ROW_SELECT = {
  id: true,
  bookingReference: true,
  groupReference: true,
  customPackageId: true,
  packageId: true,
  totalPrice: true,
  branchId: true,
  source: true,
  status: true,
  marketerApproval: true,
  createdById: true,
  createdByName: true,
  collectionAssigneeId: true,
  collectionAssigneeName: true,
  collectionAssignedByName: true,
  collectionAssignedAt: true,
  collectionAssignNote: true,
  // Today's names of the accounts; the copied names stand in when an account is gone.
  collectionAssignee: { select: { name: true } },
  collectionAssignedBy: { select: { name: true } },
  branch: { select: { name: true } },
  user: { select: { phone: true, name: true } },
  trip: { select: { id: true, tripCode: true, departureTime: true, arrivalTime: true, estimatedArrivalAt: true, tripStatus: true, origin: true, destination: true } },
  passengers: { where: { cancelled: false }, select: { fullName: true, phone: true, seatNumber: true }, orderBy: { seatNumber: 'asc' } },
  payment: { select: { amount: true, walletAmount: true, status: true, followUpNote: true } },
  collections: { select: { amount: true, createdByName: true }, orderBy: { createdAt: 'asc' } },
} satisfies Prisma.BookingSelect;
type RowBooking = Prisma.BookingGetPayload<{ select: typeof ROW_SELECT }>;

@Injectable()
export class CollectionsService {
  constructor(
    private prisma: PrismaService,
    private cash: CashService,
    private events: BookingEventsService,
    private notifications: NotificationsService,
    private invoices: InvoiceLedgerService,
    private ledger: PaymentLedgerService,
    private loyalty: LoyaltyService,
  ) {}

  async list(actor: CashActor, query: CollectionsQuery) {
    const now = new Date();
    // «فرعه / مدينته» (2026-12-13): the list holds the bookings in reach of collections.view; a search by whoever collects
    // reaches what collections.collect reaches (their branch, or their cities at «مدينته»), never every branch. The old
    // «كل الفروع» switch (allBranches) and the search's company-wide reach are gone; allBranches is ignored when sent.
    const searching = !!query.q?.trim() && actor.permissions.includes('collections.collect');
    const keys = searching ? ['collections.view', 'collections.collect'] : ['collections.view'];
    // «المسندة لي» reaches the bookings assigned to them, whatever branch made them.
    const mine = !!query.mine;
    const branchScope = mine ? {} : await this.branchScope(actor, query.branchId, keys);
    // Whoever a booking's collection was assigned to sees it in their lists, from any branch.
    const scope: Prisma.BookingWhereInput = mine
      ? assignedTo(actor.userId)
      : Object.keys(branchScope).length && !query.branchId ? { OR: [branchScope, assignedTo(actor.userId)] } : branchScope;
    const departure = periodFilter(query.period ?? 'week', now);
    const where: Prisma.BookingWhereInput = {
      AND: [scope, NOT_AWAITING_APPROVAL],
      status: { in: COLLECTIBLE },
      ...(departure && { trip: { departureTime: departure } }),
    };

    const [totals, inPeriod, overdue] = await Promise.all([
      this.prisma.booking.aggregate({ where, _sum: { totalPrice: true } }),
      this.prisma.booking.findMany({
        where: { ...where, payment: { status: { notIn: PAID_PAYMENT_STATUSES } } },
        orderBy: [{ trip: { departureTime: 'asc' } }, { createdAt: 'asc' }],
        select: ROW_SELECT,
      }),
      this.prisma.booking.findMany({
        where: { AND: [scope, NOT_AWAITING_APPROVAL], status: { in: COLLECTIBLE }, trip: { departureTime: periodFilter('overdue', now) }, payment: { status: { notIn: PAID_PAYMENT_STATUSES } } },
        select: { id: true, groupReference: true, payment: { select: { amount: true, walletAmount: true, status: true } }, collections: { select: { amount: true } } },
      }),
    ]);
    // A booking is owed as one total: its other records (the return, a package's legs) join the row even when their
    // trip falls outside the chosen period, so the row never shows half the booking.
    const groups = [...new Set(inPeriod.map((booking) => booking.groupReference).filter((group): group is string => !!group))];
    const siblings = groups.length
      ? await this.prisma.booking.findMany({
          where: { groupReference: { in: groups }, id: { notIn: inPeriod.map((booking) => booking.id) }, AND: [NOT_AWAITING_APPROVAL], status: { in: COLLECTIBLE }, payment: { status: { notIn: PAID_PAYMENT_STATUSES } } },
          select: ROW_SELECT,
        })
      : [];
    const unpaid = [...inPeriod, ...siblings];
    // A decision covers the whole booking, so its paid and reviewed records count too when asking whether all its trips ended.
    const allLegs = groups.length
      ? await this.prisma.booking.findMany({
          where: { groupReference: { in: groups }, status: { not: 'CANCELLED' } },
          select: { groupReference: true, status: true, marketerApproval: true, trip: { select: { tripStatus: true } } },
        })
      : [];
    const legsOfGroup = new Map<string, typeof allLegs>();
    for (const leg of allLegs) legsOfGroup.set(leg.groupReference!, [...(legsOfGroup.get(leg.groupReference!) ?? []), leg]);

    const toRow = (booking: RowBooking) => {
        const figures = paymentFigures(booking.payment, booking.collections);
        const passenger = booking.passengers[0];
        const booker = booking.createdByName ?? (booking.source === 'APP' ? 'التطبيق' : booking.branch?.name ?? 'غير محدد');
        const assigneeName = booking.collectionAssigneeId ? booking.collectionAssignee?.name ?? booking.collectionAssigneeName : null;
        return {
          id: booking.id,
          bookingIds: [booking.id],
          reference: booking.bookingReference,
          references: [booking.bookingReference],
          // All records of one booking (outbound, return, package legs, stay) are collected as one total.
          journey: booking.groupReference ?? null,
          passengerName: passenger?.fullName ?? booking.user.name,
          passengerCount: booking.passengers.length,
          phone: passenger?.phone ?? booking.user.phone,
          branchId: booking.branchId,
          // A search reaches other branches' bookings, so the row says whose booking it is.
          branchName: booking.branch?.name ?? null,
          tripCode: booking.trip.tripCode,
          tripCodes: [booking.trip.tripCode],
          tripId: booking.trip.id,
          // The cashier program's collection screen groups rows by trip and shows the route and the seats.
          tripOrigin: booking.trip.origin,
          tripDestination: booking.trip.destination,
          seats: booking.passengers.map((p) => p.seatNumber).filter((seat): seat is string => !!seat),
          isPackage: !!(booking.packageId || booking.customPackageId),
          departureTime: booking.trip.departureTime,
          departureTimes: [booking.trip.departureTime],
          price: Number(booking.totalPrice),
          paid: toSar(toHalalas(booking.totalPrice) - figures.remaining),
          remaining: toSar(figures.remaining),
          hasPaidAnything: figures.received + figures.wallet > 0,
          followUpNote: booking.payment?.followUpNote ?? null,
          createdBy: [booker],
          /** «إسناد التحصيل»: who was made responsible for collecting it, by whom, when and why. */
          assigneeId: booking.collectionAssigneeId,
          assigneeName,
          assignedByName: booking.collectionAssignedBy?.name ?? booking.collectionAssignedByName,
          assignedAt: booking.collectionAssignedAt,
          assignNote: booking.collectionAssignNote,
          /** «المسؤول عن التحصيل»: the assigned employee, else whoever made the booking. */
          responsible: assigneeName ?? booker,
          collectedBy: [...new Set(booking.collections.map((row) => row.createdByName ?? 'غير محدد'))],
          searchText: [
            booking.bookingReference,
            booking.groupReference,
            booking.user.name,
            booking.user.phone && phoneDigits(booking.user.phone),
            assigneeName,
            ...booking.passengers.flatMap((p) => [p.fullName, p.phone && phoneDigits(p.phone)]),
          ].filter(Boolean).join(' ').toLowerCase(),
          /** Its trips are all over and it still owes: «اتخاذ قرار» is open on it, as in «غير محصّل بعد الرحلة». */
          awaitingDecision: awaitsDecision((booking.groupReference && legsOfGroup.get(booking.groupReference)) || [booking]),
          finishedAt: tripEndedAt(booking.trip),
          suggestedEmployee: suggestedEmployeeOf(booking),
          decision: null as DecisionBrief | null,
        };
    };
    const rows = unpaid.map(toRow).filter((row) => row.remaining > 0);

    const remaining = rows.reduce((sum, row) => sum + toHalalas(row.remaining), 0);
    const total = toHalalas(totals._sum.totalPrice ?? 0);
    const collected = total - remaining;

    const nextDeparture = rows.find((row) => row.departureTime > now);
    const nearest = nextDeparture && {
      tripCode: nextDeparture.tripCode,
      departureTime: nextDeparture.departureTime,
      remaining: toSar(rows.filter((row) => row.tripId === nextDeparture.tripId).reduce((sum, row) => sum + toHalalas(row.remaining), 0)),
    };

    const withStage = mergeJourneys(rows).map((row) => ({ ...row, stage: collectionStage(row, now) }));

    const words = (query.q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const matches = (row: (typeof withStage)[number]) =>
      words.every((word) => row.searchText.includes(word) || (/\d{3,}/.test(word) && row.searchText.includes(phoneDigits(word))));
    const searched = withStage.filter((row) =>
      matches(row) && (query.state === 'unpaid' ? !row.hasPaidAnything : query.state === 'partial' ? row.hasPaidAnything : true),
    );
    const stageCounts = Object.fromEntries(STAGE_KEYS.map((key) => [key, searched.filter((row) => row.stage === key).length]));
    const journeys = query.stage && query.stage !== 'all' ? searched.filter((row) => row.stage === query.stage) : [...searched];
    // Closed by a decision, they owe nothing: after the ones still waiting, and in no total.
    const wantsDecided = !!query.decided && !query.state && ['overdue', 'all'].includes(query.period ?? 'week') && (!query.stage || ['all', 'overdue'].includes(query.stage));
    const decided = wantsDecided ? await this.decidedRows(scope, now, toRow) : [];
    journeys.push(...decided.filter(matches));
    const page = query.page ?? 1;
    return {
      summary: {
        remaining: toSar(remaining),
        count: withStage.length,
        collected: toSar(collected),
        rate: total > 0 ? Math.round((collected / total) * 1000) / 10 : null,
        nearest: nearest ?? null,
        // One booking is one alert, however many records (outbound, return) still owe.
        overdueCount: countJourneys(overdue.filter((row) => paymentFigures(row.payment, row.collections).remaining > 0)),
      },
      items: journeys.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(({ journey, searchText, ...row }) => row),
      total: journeys.length,
      /** Rows per collection stage under the search and payment filters, for the stage tabs. */
      stageCounts: { all: searched.length, ...stageCounts },
      page,
    };
  }

  /** The recent decisions on bookings of past trips, each as a row of the list with nothing left to collect. */
  private async decidedRows<R extends ListRow & { decision: DecisionBrief | null; finishedAt: Date }>(
    scope: Prisma.BookingWhereInput,
    now: Date,
    toRow: (booking: RowBooking) => R,
  ) {
    const decisions = await this.prisma.uncollectedDecision.findMany({
      where: { status: 'DECIDED', decidedAt: { gte: new Date(now.getTime() - DECIDED_SHOWN_DAYS * DAY_MS) }, booking: scope },
      orderBy: { decidedAt: 'desc' },
      take: DECIDED_CAP,
      select: { id: true, number: true, mode: true, bookingId: true, bookingIds: true, amountDue: true, deducted: true, waived: true, employeeName: true, decidedByName: true, decidedAt: true },
    });
    if (decisions.length === 0) return [];
    const bookings = await this.prisma.booking.findMany({ where: { id: { in: decisions.flatMap((row) => row.bookingIds) } }, select: ROW_SELECT });
    const byId = new Map(bookings.map((booking) => [booking.id, booking]));
    return decisions.flatMap((decision) => {
      const records = decision.bookingIds.map((id) => byId.get(id)).filter((booking) => !!booking);
      if (records.length === 0) return [];
      // One decision is one row, whether or not its records share a group.
      const [row] = mergeJourneys(records.map((booking) => ({ ...toRow(booking), journey: decision.id })));
      const brief: DecisionBrief = {
        id: decision.id,
        code: decisionCode(decision.number),
        mode: decision.mode,
        modeLabel: DECISION_MODE_LABELS[decision.mode] ?? decision.mode,
        modeShort: DECISION_MODE_SHORT[decision.mode] ?? decision.mode,
        amountDue: Number(decision.amountDue),
        deducted: Number(decision.deducted),
        waived: Number(decision.waived),
        employeeName: decision.employeeName,
        decidedByName: decision.decidedByName,
        decidedAt: decision.decidedAt,
      };
      const settled = toHalalas(decision.deducted) + toHalalas(decision.waived);
      return [{ ...row, paid: toSar(toHalalas(row.price) - settled), remaining: 0, awaitingDecision: false, stage: 'overdue' as Stage, decision: brief }];
    });
  }

  /** A booking in the collector's reach is collected; the cash goes into the collector's own box under their name. */
  async collect(actor: CashActor, bookingId: string, dto: CollectPaymentDto) {
    // A booking in reach of collections.collect (their branch, or their cities at «مدينته»), or one assigned to them.
    await this.assertBookingCollectible(actor, bookingId);
    if (dto.method === 'CASH') await this.cash.assertBranchAccess(actor, dto.branchId!);
    // The booking's other records come from its group, whatever the screen sent: it is always collected as one total.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { alsoBookingIds, ...input } = dto;
    return this.prisma.$transaction(async (tx) => (await this.collectJourneyInTx(tx, actor, bookingId, input))[0].collection, TX_OPTIONS);
  }

  /**
   * One payment for a whole booking (client rule 2026-12-10): when it was saved as several records (outbound, return, a
   * package's legs, the stay on the outbound) the amount is checked against their total and settles the earliest record
   * first, each record keeping its own share for its invoice and statements. A booking of one record is collected as is.
   * Returns every share recorded, earliest first.
   */
  async collectJourneyInTx(
    tx: Prisma.TransactionClient,
    actor: CashActor,
    bookingId: string,
    input: Omit<Parameters<CollectionsService['collectInTx']>[2], 'bookingId'>,
  ): Promise<{ bookingId: string; amount: number; collection: Awaited<ReturnType<CollectionsService['collectInTx']>> }[]> {
    const legs = await journeyLegs(tx, bookingId);
    if (legs.length === 0) throw new NotFoundException('الحجز غير موجود');
    if (legs.length === 1) {
      const collection = await this.collectInTx(tx, actor, { ...input, bookingId });
      return [{ bookingId, amount: toHalalas(collection.amount), collection }];
    }

    // A repeated submit finds the shares already recorded under its key and records nothing more.
    if (input.idempotencyKey) {
      const repeated = await tx.bookingCollection.findMany({ where: { idempotencyKey: { startsWith: `${actor.userId}:${input.idempotencyKey}:` } }, orderBy: { idempotencyKey: 'asc' } });
      if (repeated.length) return repeated.map((collection) => ({ bookingId: collection.bookingId, amount: toHalalas(collection.amount), collection }));
    }

    const owed = legs.map((leg) => (leg.payment ? legOwed(leg) : 0));
    const total = owed.reduce((sum, value) => sum + value, 0);
    const amount = toHalalas(input.amount);
    if (total === 0) throw new ConflictException('لا يوجد مبلغ مستحق على هذا الحجز');
    if (amount <= 0 || amount > total) throw new BadRequestException(`المبلغ المستحق على الحجز كاملًا ${formatSar(toSar(total))}`);

    let left = amount;
    const shares: { bookingId: string; amount: number; collection: Awaited<ReturnType<CollectionsService['collectInTx']>> }[] = [];
    const key = input.idempotencyKey ?? randomUUID();
    for (const [index, leg] of legs.entries()) {
      const share = Math.min(left, owed[index]);
      if (share === 0) continue;
      left -= share;
      const collection = await this.collectInTx(tx, actor, { ...input, bookingId: leg.id, amount: toSar(share), idempotencyKey: `${key}:${index}`, quiet: true });
      shares.push({ bookingId: leg.id, amount: share, collection });
    }
    // The customer hears of the payment once, with what is still owed on the whole booking.
    if (!input.quiet) {
      await this.notifications.toBookingOwners(tx, 'PAYMENT_COLLECTED', [legs[0].id], {
        amount: formatSar(input.amount),
        remainingAmount: formatSar(toSar(total - amount)),
      });
    }
    return shares;
  }

  /** Records money against a booking inside the caller's transaction, for screens that take payment as part of a larger action. */
  async collectInTx(
    tx: Prisma.TransactionClient,
    actor: CashActor,
    input: { bookingId: string; method: CollectionMethod; amount: number; branchId?: string; reference?: string; followUpNote?: string; idempotencyKey?: string; quiet?: boolean; crewCustody?: boolean },
  ) {
    // Cash a trip's supervisor took on the bus stays their custody: it reaches a cashier's box only when they hand it in.
    const intoDrawer = input.method === 'CASH' && !input.crewCustody;
    if (intoDrawer && !input.branchId) throw new BadRequestException('اختر صندوق الفرع الذي يستلم النقد');
    // Branch before booking, the same order as every other drawer write, so these cannot deadlock.
    // A supervisor stopped from taking cash cannot take it on the bus either.
    if (input.method === 'CASH' && !intoDrawer) await this.cash.assertMayTakeCash(tx, actor.userId);
    const drawer = intoDrawer ? await this.cash.openDrawer(tx, input.branchId!, actor) : null;
    await this.events.lock(tx, input.bookingId);

    const idempotencyKey = input.idempotencyKey ? `${actor.userId}:${input.idempotencyKey}` : null;
    if (idempotencyKey) {
      const repeated = await tx.bookingCollection.findUnique({ where: { idempotencyKey } });
      if (repeated) return repeated;
    }

    const booking = await tx.booking.findUnique({ where: { id: input.bookingId }, include: { payment: true, collections: { select: { amount: true, method: true } } } });
    if (!booking) throw new NotFoundException('الحجز غير موجود');
    if (booking.status === 'CANCELLED') throw new ConflictException('هذا الحجز ملغى');
    if (booking.status === 'PENDING_CANCELLATION_REVIEW') throw new ConflictException('هذا الحجز بانتظار مراجعة الإلغاء');
    if (booking.marketerApproval === 'PENDING') throw new ConflictException('حجز المسوّق ينتظر موافقة الكاشير قبل التحصيل');

    const { remaining, isPaid } = paymentFigures(booking.payment, booking.collections);
    if (!booking.payment || isPaid || remaining === 0) throw new ConflictException('لا يوجد مبلغ مستحق على هذا الحجز');
    const amount = toHalalas(input.amount);
    if (amount <= 0 || amount > remaining) throw new BadRequestException(`المبلغ المستحق على الحجز ${formatSar(toSar(remaining))}`);

    const collection = await tx.bookingCollection.create({
      data: {
        bookingId: booking.id,
        method: input.method,
        amount: input.amount,
        branchId: input.branchId ?? booking.branchId,
        reference: input.reference || null,
        idempotencyKey,
        createdById: actor.userId,
        createdByName: actor.name ?? null,
      },
    });
    if (drawer) await this.cash.addMovement(tx, actor, drawer.id, 'BOOKING_RECEIPT', input.amount, { bookingId: booking.id });
    // The register lists every payment a booking received, so a refund there always has the charge it reverses.
    await this.ledger.branchCharge(tx, {
      bookingId: booking.id,
      amount: input.amount,
      method: PAYMENT_METHOD[input.method],
      branchId: collection.branchId,
      reference: input.reference,
      actorId: actor.userId,
      actorName: actor.name,
    });
    await this.invoices.ensure(tx, booking.id);

    const left = remaining - amount;
    const methods = new Set([...booking.collections.map((row) => row.method), input.method]);
    await tx.payment.update({
      where: { bookingId: booking.id },
      data: {
        method: methods.size > 1 ? 'mixed' : PAYMENT_METHOD[input.method],
        ...(left === 0 && { status: 'COMPLETED' }),
        ...(input.followUpNote !== undefined && { followUpNote: input.followUpNote || null }),
      },
    });
    // The money the booking now holds moves what one city owes another for it.
    await recordIntercityDue(tx, booking.id, 'تحصيل');
    await this.events.record(tx, {
      bookingId: booking.id,
      action: 'PAYMENT_COLLECTED',
      actorId: actor.userId,
      after: { amount: input.amount, method: input.method, remaining: toSar(left), reference: input.reference ?? null },
    });
    // A payment taken while booking is already part of the booking's own confirmation.
    if (!input.quiet) {
      await this.notifications.toBookingOwners(tx, 'PAYMENT_COLLECTED', [booking.id], {
        amount: formatSar(input.amount),
        remainingAmount: formatSar(toSar(left)),
      });
    }
    // The last payment completes the booking, which is when its points are credited.
    if (left === 0) await this.loyalty.creditPaidBooking(tx, booking.id);
    return collection;
  }

  async updateFollowUpNote(actor: CashActor, bookingId: string, note: string) {
    await this.assertBookingCollectible(actor, bookingId);
    await this.prisma.payment.update({ where: { bookingId }, data: { followUpNote: note || null } });
    return { followUpNote: note || null };
  }

  /**
   * Staff see the bookings of their own branch, or of every branch of their cities (and their cities' app bookings) when
   * a collection permission is «مدينته»; everything for an admin or cities.all.
   */
  async branchScope(actor: CashActor, branchId?: string, keys: readonly string[] = ['collections.view']): Promise<Prisma.BookingWhereInput> {
    // `keys`: the endpoint's own permissions; one of them «مدينته» reaches every branch of the employee's cities.
    const scope = await loadScopeFor(this.prisma, actor, keys);
    if (scope.kind === 'ALL') return branchId ? { branchId } : {};
    if (scope.kind === 'BRANCH' && !scope.branchId) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
    if (branchId) {
      assertBranchInScope(scope, branchId);
      return { branchId };
    }
    // A marketer's own booking belongs to no branch: every branch collects it.
    return { OR: [bookingWhere(scope), { branchId: null, marketerId: { not: null } }] };
  }

  /**
   * Whoever collects works on the bookings in reach of `keys` (collections.collect by default: their branch, or their
   * cities at «مدينته»), and on any booking whose collection is assigned to them. Behaviour change (2026-12-13): holding
   * collections.collect no longer reaches every branch's bookings (was client note 4).
   */
  async assertBookingCollectible(actor: CashActor, bookingId: string, keys: readonly string[] = ['collections.collect']) {
    const booking = await this.prisma.booking.findUnique({ where: { id: bookingId }, select: { id: true, collectionAssigneeId: true } });
    if (!booking) throw new NotFoundException('الحجز غير موجود');
    // Whoever a booking's collection was assigned to works on it from any branch.
    if (booking.collectionAssigneeId === actor.userId) return;
    return this.assertBookingVisible(actor, bookingId, keys);
  }

  // ---------------------------------------------------------------- «إسناد التحصيل» (client note 9)

  /**
   * «المسندة لي» on the home pages: the journeys whose collection is assigned to the signed-in employee and still owe money,
   * with the total. The same rows and figures as the collection list with mine=1 over every period (period=all). Open to
   * any staff member, so an assignee without the collections pages still sees what is theirs.
   */
  async assignedToMe(actor: CashActor) {
    if (actor.role === 'PASSENGER') throw new ForbiddenException('ليست لديك صلاحية لتنفيذ هذا الإجراء');
    const records = await this.prisma.booking.findMany({
      where: { AND: [assignedTo(actor.userId), NOT_AWAITING_APPROVAL], status: { in: COLLECTIBLE }, payment: { status: { notIn: PAID_PAYMENT_STATUSES } } },
      orderBy: [{ collectionAssignedAt: 'desc' }, { id: 'asc' }],
      take: ASSIGNED_CAP + 1,
      select: {
        id: true,
        groupReference: true,
        bookingReference: true,
        collectionAssignedAt: true,
        collectionAssignedBy: { select: { name: true } },
        collectionAssignedByName: true,
        collectionAssignNote: true,
        payment: { select: { amount: true, walletAmount: true, status: true } },
        collections: { select: { amount: true } },
        user: { select: { name: true, phone: true } },
        trip: { select: { departureTime: true, tripCode: true } },
      },
    });
    type Row = { id: string; reference: string; customerName: string | null; phone: string | null; tripCode: string; departureTime: Date; assignedAt: Date | null; assignedByName: string | null; note: string | null; remaining: number };
    const truncated = records.length > ASSIGNED_CAP;
    const journeys = new Map<string, Row>();
    for (const record of records.slice(0, ASSIGNED_CAP)) {
      // Each record counts what it still owes, as the list does before it joins a journey's records into one row.
      const owed = paymentFigures(record.payment, record.collections).remaining;
      if (owed === 0) continue;
      const key = record.groupReference ?? record.id;
      const row = journeys.get(key) ?? {
        id: record.id,
        reference: record.bookingReference,
        customerName: record.user?.name ?? null,
        phone: record.user?.phone ?? null,
        tripCode: record.trip.tripCode,
        departureTime: record.trip.departureTime,
        assignedAt: record.collectionAssignedAt,
        assignedByName: record.collectionAssignedBy?.name ?? record.collectionAssignedByName,
        note: record.collectionAssignNote,
        remaining: 0,
      };
      // The journey's earliest record leads, as on the list.
      if (record.trip.departureTime < row.departureTime) Object.assign(row, { id: record.id, reference: record.bookingReference, departureTime: record.trip.departureTime, tripCode: record.trip.tripCode });
      row.remaining += owed;
      journeys.set(key, row);
    }
    const open = [...journeys.values()].sort((a, b) => a.departureTime.getTime() - b.departureTime.getTime());
    return {
      count: open.length,
      remaining: toSar(open.reduce((sum, row) => sum + row.remaining, 0)),
      items: open.slice(0, 8).map((row) => ({ ...row, remaining: toSar(row.remaining) })),
      /** More assigned records than are read at once: the figures cover the most recent ones only. */
      truncated,
    };
  }

  /**
   * «تقرير إسناد التحصيل»: per assigned employee, the journeys assigned in the period, what came in on them since the
   * assignment (by anyone, and by the assignee), and what is still open, counted like the collection list (legOwed: live,
   * unpaid records, marketer bookings awaiting approval left out). Money taken on a record that was later cancelled or
   * refunded is not counted as collected. Scope: the actor's branch ((every branch of their cities when a collection permission is «مدينته»), plus whatever
   * the actor assigned or was assigned, from any branch. Without a branch, only those.
   */
  async assignmentReport(actor: CashActor, query: AssignmentReportQuery) {
    const start = query.from ? riyadhDayRange(query.from)?.start : undefined;
    const end = query.to ? riyadhDayRange(query.to)?.end : undefined;
    let branch: Prisma.BookingWhereInput | null;
    try {
      branch = await this.branchScope(actor, query.branchId, ['collections.view', 'collections.assign']);
    } catch (error) {
      if (!(error instanceof ForbiddenException) || query.branchId) throw error;
      branch = null;
    }
    const mineOrByMe: Prisma.BookingWhereInput[] = [{ collectionAssigneeId: actor.userId }, { collectionAssignedById: actor.userId }];
    const scope: Prisma.BookingWhereInput = branch === null ? { OR: mineOrByMe } : query.branchId || !Object.keys(branch).length ? branch : { OR: [branch, ...mineOrByMe] };
    const records = await this.prisma.booking.findMany({
      where: {
        AND: [scope],
        collectionAssigneeId: { not: null },
        // A booking edited into a new one (rebook) is counted once, as the new records that carry its assignment.
        NOT: { status: 'CANCELLED', events: { some: { action: 'REBOOKED' } } },
        ...((start || end) && { collectionAssignedAt: { ...(start && { gte: start }), ...(end && { lt: end }) } }),
      },
      orderBy: [{ collectionAssignedAt: 'desc' }, { id: 'asc' }],
      take: REPORT_CAP + 1,
      select: {
        id: true,
        groupReference: true,
        status: true,
        marketerApproval: true,
        refundAmount: true,
        collectionAssigneeId: true,
        collectionAssigneeName: true,
        collectionAssignee: { select: { name: true } },
        collectionAssignedAt: true,
        payment: { select: { amount: true, walletAmount: true, status: true } },
        collections: { select: { amount: true, createdAt: true, createdById: true } },
      },
    });
    type Tally = { userId: string; name: string; journeys: Set<string>; openJourneys: Set<string>; collected: number; byThem: number; open: number };
    const truncated = records.length > REPORT_CAP;
    const byUser = new Map<string, Tally>();
    for (const record of records.slice(0, REPORT_CAP)) {
      const userId = record.collectionAssigneeId!;
      const row = byUser.get(userId) ?? { userId, name: record.collectionAssignee?.name ?? record.collectionAssigneeName ?? 'موظف', journeys: new Set<string>(), openJourneys: new Set<string>(), collected: 0, byThem: 0, open: 0 };
      byUser.set(userId, row);
      const journey = record.groupReference ?? record.id;
      row.journeys.add(journey);
      // A cancelled or refunded record kept none of what was taken on it.
      const keptMoney = record.status !== 'CANCELLED' && !(Number(record.refundAmount ?? 0) > 0);
      if (keptMoney) {
        const since = record.collectionAssignedAt ?? new Date(0);
        for (const collection of record.collections) {
          if (collection.createdAt < since) continue;
          row.collected += toHalalas(collection.amount);
          if (collection.createdById === userId) row.byThem += toHalalas(collection.amount);
        }
      }
      const owed = record.marketerApproval === 'PENDING' ? 0 : legOwed(record);
      row.open += owed;
      if (owed > 0) row.openJourneys.add(journey);
    }
    const items = [...byUser.values()]
      .map((row) => ({ userId: row.userId, name: row.name, bookings: row.journeys.size, openBookings: row.openJourneys.size, assigned: toSar(row.collected + row.open), collected: toSar(row.collected), byThem: toSar(row.byThem), open: toSar(row.open) }))
      .sort((a, b) => b.open - a.open || b.assigned - a.assigned);
    const sum = (field: 'assigned' | 'collected' | 'byThem' | 'open') => items.reduce((total, row) => total + toHalalas(row[field]), 0);
    return {
      items,
      totals: { bookings: items.reduce((t, r) => t + r.bookings, 0), openBookings: items.reduce((t, r) => t + r.openBookings, 0), assigned: toSar(sum('assigned')), collected: toSar(sum('collected')), byThem: toSar(sum('byThem')), open: toSar(sum('open')) },
      /** More records than are read at once: the figures cover the most recent assignments; narrow the period for the rest. */
      truncated,
    };
  }

  /**
   * Who a collection can be assigned to: active staff (not blocked, not suspended or terminated, not an inactive driver) who
   * collect, or an admin — of the branches in reach of the assigner's collections.assign (their own branch, or every branch
   * of their cities at «مدينته»; everyone for an admin or cities.all).
   */
  async assignableEmployees(actor: CashActor | null, onlyId?: string) {
    const reach = actor ? await loadScopeFor(this.prisma, actor, ['collections.assign']) : ({ kind: 'ALL' } as const);
    const users = await this.prisma.user.findMany({
      where: {
        ...(onlyId && { id: onlyId }),
        ...branchIdWhere(reach),
        role: { not: 'PASSENGER' },
        blockedAt: null,
        AND: [
          { OR: [{ employeeProfile: { is: null } }, { employeeProfile: { is: { status: 'ACTIVE' } } }] },
          { OR: [{ driverProfile: { is: null } }, { driverProfile: { is: { isActive: true } } }] },
        ],
      },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        phone: true,
        role: true,
        extraPermissions: true,
        revokedPermissions: true,
        canSupervise: true,
        canDrive: true,
        rank: { select: { permissions: true, canSupervise: true, canDrive: true, job: { select: { permissions: true } } } }, extraRanks: EXTRA_RANKS_SELECT,
        branch: { select: { name: true } },
      },
    });
    return users
      .filter((user) => user.role === 'ADMIN' || permissionsOf(user).includes('collections.collect'))
      .map((user) => ({ id: user.id, name: user.name ?? user.phone, branchName: user.branch?.name ?? null }));
  }

  /**
   * Makes an employee responsible for collecting a booking's remaining, because whoever made it did not collect it (or
   * changes or clears that). Set on every record of the journey, as its money is one total. No money moves: whoever
   * collects still takes it into their own box. Each change is kept in the booking's history.
   *
   * collections.assign reaches the bookings (and employees) of the assigner's branch, or of their cities at «مدينته»
   * (2026-12-13: no longer every branch). Bookings.updatedAt is left as it was: an assignment is not an edit of
   * the booking, and must not make an open edit form report a conflict.
   */
  async assignCollector(actor: CashActor, bookingId: string, dto: AssignCollectorDto) {
    const userId = dto.userId?.trim() || null;
    const note = dto.note?.trim() || null;
    // The booking and the employee both in reach of the assigner's collections.assign.
    await this.assertBookingVisible(actor, bookingId, ['collections.assign']);
    const assignee = userId ? (await this.assignableEmployees(actor, userId))[0] ?? null : null;
    if (userId && !assignee) throw new BadRequestException('اختر موظفًا نشطًا له صلاحية التحصيل');

    return this.prisma.$transaction(async (tx) => {
      // Rows locked in the journey's departure order, the same order a collection takes them in, so the two never deadlock.
      const found = await journeyLegs(tx, bookingId);
      if (found.length === 0) throw new NotFoundException('الحجز غير موجود');
      for (const leg of found) await this.events.lock(tx, leg.id);
      const legs = await journeyLegs(tx, bookingId);
      const ids = legs.map((leg) => leg.id);
      const records = await tx.booking.findMany({
        where: { id: { in: ids } },
        select: { id: true, bookingReference: true, status: true, marketerApproval: true, collectionAssigneeId: true, collectionAssigneeName: true, collectionAssignNote: true, user: { select: { name: true, phone: true } } },
      });
      const byId = new Map(records.map((row) => [row.id, row]));
      const lead = byId.get(legs[0].id)!;

      const current = records.find((row) => row.collectionAssigneeId)?.collectionAssigneeId ?? null;
      const sameEverywhere = records.every((row) => row.collectionAssigneeId === current);
      // Clearing what was never assigned changes nothing and leaves no history.
      if (!assignee && !current) return { assigneeId: null, assigneeName: null, note: null };
      const sameAssignee = !!assignee && assignee.id === current && sameEverywhere;
      if (sameAssignee && records.every((row) => (row.collectionAssignNote ?? null) === note)) {
        return { assigneeId: assignee.id, assigneeName: assignee.name, note };
      }

      // The same rules as the collection list: nothing for a record under cancellation review or a marketer booking awaiting approval.
      if (records.some((row) => row.status === 'PENDING_CANCELLATION_REVIEW')) throw new ConflictException('هذا الحجز بانتظار مراجعة الإلغاء');
      if (records.some((row) => row.marketerApproval === 'PENDING')) throw new ConflictException('حجز المسوّق ينتظر موافقة الكاشير قبل التحصيل');
      const owed = legs.reduce((sum, leg) => sum + legOwed(leg), 0);
      // A booking already paid keeps its last assignment as history; there is nothing left to assign.
      if (owed === 0) throw new ConflictException('لا يوجد مبلغ مستحق على هذا الحجز');

      if (sameAssignee) {
        // Only the reason changed: who assigned it and when stay as they were.
        await tx.$executeRaw`UPDATE "Booking" SET "collectionAssignNote" = ${note} WHERE "id" IN (${Prisma.join(ids)})`;
      } else {
        await tx.$executeRaw`
          UPDATE "Booking" SET
            "collectionAssigneeId" = ${assignee?.id ?? null},
            "collectionAssigneeName" = ${assignee?.name ?? null},
            "collectionAssignedById" = ${actor.userId},
            "collectionAssignedByName" = ${actor.name ?? null},
            -- The database clock, in UTC like every DateTime Prisma writes to a TIMESTAMP(3) column.
            "collectionAssignedAt" = (now() AT TIME ZONE 'UTC')::timestamp(3),
            "collectionAssignNote" = ${note}
          WHERE "id" IN (${Prisma.join(ids)})`;
      }
      for (const id of ids) {
        const before = byId.get(id);
        await this.events.record(tx, {
          bookingId: id,
          action: 'COLLECTION_ASSIGNED',
          actorId: actor.userId,
          before: { assignee: before?.collectionAssigneeName ?? null, note: before?.collectionAssignNote ?? null },
          after: { assignee: assignee?.name ?? null, note, remaining: toSar(owed) },
        });
      }
      if (assignee && !sameAssignee && assignee.id !== actor.userId) {
        await this.notifications.toUser(tx, 'STAFF_COLLECTION_ASSIGNED', assignee.id, {
          bookingReference: lead.bookingReference,
          customerName: lead.user.name ?? '',
          customerPhone: lead.user.phone ?? '',
          remainingAmount: formatSar(toSar(owed)),
          assignedBy: actor.name ?? '',
          assignNote: note ?? '',
        });
      }
      // Whoever had it hears it moved away from them, on a reassignment or when it is cleared.
      if (current && current !== (assignee?.id ?? null) && current !== actor.userId) {
        await this.notifications.toUser(tx, 'STAFF_COLLECTION_UNASSIGNED', current, {
          bookingReference: lead.bookingReference,
          customerName: lead.user.name ?? '',
          assignedBy: actor.name ?? '',
          assignNote: note ?? '',
        });
      }
      return { assigneeId: assignee?.id ?? null, assigneeName: assignee?.name ?? null, note };
    }, TX_OPTIONS);
  }

  /** Refuses a booking out of reach of `keys` (a marketer's own booking, with no branch, is served by every branch). */
  async assertBookingVisible(actor: CashActor, bookingId: string, keys: readonly string[] = COLLECTION_SCOPE_KEYS) {
    const booking = await this.prisma.booking.findUnique({ where: { id: bookingId }, select: { branchId: true, marketerId: true, source: true, sellingCityId: true, trip: { select: { ownerCityId: true } } } });
    if (!booking) throw new NotFoundException('الحجز غير موجود');
    // A marketer's own booking belongs to no branch: any branch may collect it.
    if (!booking.branchId && booking.marketerId) return;
    const scope = await loadScopeFor(this.prisma, actor, keys);
    if (!bookingInScope(scope, booking)) throw new ForbiddenException('هذا الحجز خارج نطاق صلاحيتك');
  }
}
