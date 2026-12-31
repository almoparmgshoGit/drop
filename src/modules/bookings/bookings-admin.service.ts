import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BookingKind, Prisma } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { BookingEventsService } from '../../common/services/booking-events.service';
import { lockBookingWithTrip } from '../../common/services/booking-cancellation.service';
import { NotificationsService } from '../../common/services/notifications.service';
import { AppSettingsService, withinHours } from '../../common/services/app-settings.service';
import { csvCell } from '../../common/utils/csv.util';
import { invoiceNumber } from '../../common/utils/invoice.util';
import { tripSeatLayout } from '../../common/utils/bus-layout.util';
import { goOnlyBookings, hasOtherLeg, lockTripsWithLinked, releaseLinkedPlaces, releaseLinkedSeats, returnRideOf, reverseSeatsSummary, ridesBack, takeLinkedSeats } from '../../common/utils/linked-seats.util';
import { passengerWeights } from '../../common/utils/housing-price.util';
import { paymentFigures } from '../../common/utils/payment.util';
import { legOwed } from '../../common/utils/journey-money.util';
import { normalizeSaudiPhone } from '../../common/utils/phone.util';
import { CustomerLookup, birthDateOf, birthDay, parseCustomerLookup } from '../../common/utils/identity.util';
import { CustomerLookupService, LOOKUP_RESULT_LIMIT } from '../../common/services/customer-lookup.service';
import { signTicketToken } from '../../common/utils/ticket-token.util';
import { AdminBookingsQuery, BoardingOverrideDto, ChangeBoardingPointDto, ChangeSeatDto, QUICK_SEARCH_FIELDS, QuickSearchField, UpdatePassengerDto } from './bookings.dto';
import { bookingInScope, bookingWhere, canReachBranchIn, loadScopeFor } from '../../common/utils/permission-scope.util';

/** The booking permissions whose «مدينته» reaches every branch of the employee's cities. */
const BOOKING_SCOPE_KEYS = ['bookings.view', 'bookings.list'];
import { riyadhDayRange, startOfRiyadhMonth } from '../../common/utils/time.util';
import { compareSeats, NO_SEAT_LABEL, seatLabel } from '../../common/utils/seat-label.util';
import { assertIdsFreeOnTrips } from '../../common/utils/passenger-ids.util';
import { singlesOverflow } from '../../common/utils/singles-seats.util';
import { shareLayers } from '../../common/utils/money-split.util';
import { BookingsService, holdAvailableTo, randomCode, toHalalas, toSar } from './bookings.service';
import { LIVE_PASSENGER } from '../../common/utils/ticket-cancel.util';
import { POINT_AREA_SELECT, bookingRoute, withRoute } from '../../common/utils/booking-route.util';
import { bookingMarketerInfo } from '../marketers/marketer-commission.util';

const EDIT_TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };
const EXPORT_LIMIT = 5000;
const SEARCH_LIMIT = 100;
const PAID_STATUSES = ['COMPLETED', 'SIMULATED'];
/** Kinds whose booking rides there and back: saved from the panel as an outbound record and a way-back record. */
const ROUND_KINDS: BookingKind[] = ['TRANSPORT_ROUND', 'PACKAGE_ROUND_STAY', 'PACKAGE_ROUND_NO_STAY'];

// Signed tokens are what a passenger scans to board, so they never leave through the panel endpoints.
const TICKET_SELECT = {
  select: {
    id: true, ticketNumber: true, isBoarded: true, boardedAt: true, returnBoardedAt: true, noShowAt: true, returnNoShowAt: true,
    status: true, cancelledAt: true, cancelledByName: true, cancelReason: true, cancelledSeatNumber: true, refundAmount: true, keptAmount: true,
  },
};

export interface BookingsActor {
  userId: string;
  permissions: string[];
}

const LIST_INCLUDE = {
  branch: { select: { id: true, name: true } },
  trip: {
    select: {
      id: true, tripCode: true, origin: true, destination: true, departureTime: true, estimatedArrivalAt: true, busType: true, bookingType: true, direction: true,
      // Enough of a multi-city route to name each booking's own stretch of it (see withRoute).
      boardingPoints: POINT_AREA_SELECT,
      departureAreas: { select: { city: true } },
      destinationStops: { select: { city: true } },
      _count: { select: { routePrices: true } },
    },
  },
  // Lists, searches and exports show who travels: a cancelled ticket stays only on the booking's own page.
  passengers: { where: LIVE_PASSENGER, orderBy: { position: 'asc' }, select: { id: true, fullName: true, phone: true, nationalId: true, gender: true, nationality: true, seatNumber: true, hotelRoom: { select: { number: true, type: true, hotelBooking: { select: { hotel: { select: { id: true, name: true } } } } } }, ticket: TICKET_SELECT } },
  payment: true,
  collections: { orderBy: { createdAt: 'asc' }, select: { amount: true, createdByName: true } },
  user: { select: { id: true, name: true, phone: true } },
} satisfies Prisma.BookingInclude;

// DR-1028.sig before the shared numbering, DH-2611-0123.sig after it, and GRP-XXXXXXXXXX.sig for a whole journey.
const PAPER_CODE = /^([A-Za-z]+-\d+(?:-\d+)?|GRP-[A-Za-z0-9]{10})\.[\w-]+$/i;

/**
 * A search-only employee's search, matched whole: the customer's or a passenger's full phone or ID number, a name of
 * at least two words, or one booking, group or ticket code. A trip code is left out on purpose: it would list a whole bus.
 */
function bookingLookupWhere(lookup: CustomerLookup): Prisma.BookingWhereInput {
  if (lookup.kind === 'phone') {
    const local = lookup.phone.slice(4);
    // A passenger's phone is stored as typed at the counter, so the usual spellings of the same number are all tried.
    const phones = [lookup.phone, `0${local}`, local, `966${local}`];
    return { OR: [{ user: { phone: lookup.phone } }, { passengers: { some: { phone: { in: phones } } } }] };
  }
  if (lookup.kind === 'idNumber') {
    return { OR: [{ user: { idNumber: lookup.idNumber } }, { passengers: { some: { nationalId: { equals: lookup.idNumber, mode: 'insensitive' } } } }] };
  }
  if (lookup.kind === 'name') {
    return { OR: [{ user: { name: { contains: lookup.name, mode: 'insensitive' } } }, { passengers: { some: { fullName: { contains: lookup.name, mode: 'insensitive' } } } }] };
  }
  const code = lookup.code.replace(PAPER_CODE, '$1');
  return {
    OR: [
      { bookingReference: { equals: code, mode: 'insensitive' } },
      { groupReference: { equals: code, mode: 'insensitive' } },
      { tickets: { some: { ticketNumber: { equals: code, mode: 'insensitive' } } } },
    ],
  };
}

@Injectable()
export class BookingsAdminService {
  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
    private events: BookingEventsService,
    private bookings: BookingsService,
    private notifications: NotificationsService,
    private appSettings: AppSettingsService,
    private lookups: CustomerLookupService,
  ) {}

  /** Without bookings.list the table stays empty until one exact search, which is counted and logged like a customer search. */
  private async lookupScope(actor: BookingsActor, search: string, ip?: string): Promise<{ where: Prisma.BookingWhereInput; done: (rows: number) => Promise<void> } | null> {
    if (!search.trim()) return null;
    const lookup = parseCustomerLookup(search, { allowCodes: true });
    await this.lookups.consume(actor);
    return {
      where: { ...(await this.branchScope(actor)), ...bookingLookupWhere(lookup) },
      done: (rows) => this.lookups.record(actor, 'GET /bookings/admin/lookup', lookup, rows, ip),
    };
  }

  /**
   * Limits a query to the bookings the employee reaches (permission-scope.util): their own branch, or every branch of
   * their cities and their cities' app bookings when bookings.view / bookings.list is «مدينته»; everything for an admin or
   * cities.all. Read from the database when the request does not carry it, so moving someone applies immediately.
   * Behaviour change (2026-12-13): bookings.all_branches and the bookings of their city's trips no longer widen it.
   */
  private async branchScope(actor: BookingsActor, requested?: string): Promise<Prisma.BookingWhereInput> {
    const scope = await loadScopeFor(this.prisma, actor, BOOKING_SCOPE_KEYS);
    if (scope.kind === 'ALL') return requested ? { branchId: requested } : {};
    if (scope.kind === 'BRANCH' && !scope.branchId) throw new ForbiddenException('لا يمكنك عرض حجوزات خارج فرعك');
    if (requested) {
      if (!canReachBranchIn(scope, requested)) throw new ForbiddenException('لا يمكنك عرض حجوزات خارج فرعك');
      return { AND: [{ branchId: requested }] };
    }
    // Under AND, so it never replaces an OR the search itself builds.
    // A marketer's own booking belongs to no branch, so every branch sees it (to collect it and serve the customer).
    const marketers: Prisma.BookingWhereInput = { branchId: null, marketerId: { not: null } };
    return { AND: [{ OR: [bookingWhere(scope), marketers] }] };
  }

  /** The branch limit for «المسندة لي»'s summary counts; without a branch, just the bookings assigned to the actor. */
  private async mineScope(actor: BookingsActor): Promise<Prisma.BookingWhereInput> {
    try {
      return await this.branchScope(actor);
    } catch (error) {
      if (error instanceof ForbiddenException) return { collectionAssigneeId: actor.userId };
      throw error;
    }
  }

  /** The same branch limit, for other tables of bookings (the tickets table). */
  scopeFor(actor: BookingsActor, requested?: string) {
    return this.branchScope(actor, requested);
  }

  /**
   * Read-only access to a booking's details: the branch rule of assertVisible, and also whoever the booking's collection is
   * assigned to (إسناد التحصيل), from any branch. Never used on a route that changes the booking.
   */
  async assertReadable(actor: BookingsActor, bookingId: string, keys: readonly string[] = BOOKING_SCOPE_KEYS) {
    const assigned = await this.prisma.booking.findFirst({ where: { id: bookingId, collectionAssigneeId: actor.userId }, select: { id: true } });
    if (assigned) return;
    await this.assertVisible(actor, bookingId, keys);
  }

  /**
   * A booking of another branch reads as missing or refused the same way everywhere on these routes. `keys` are the
   * route's own permissions (bookings.edit, bookings.cancel, …): one of them «مدينته» reaches the employee's cities.
   */
  async assertVisible(actor: BookingsActor, bookingId: string, keys: readonly string[] = BOOKING_SCOPE_KEYS) {
    const [booking, scope] = await Promise.all([
      this.prisma.booking.findUnique({ where: { id: bookingId }, select: { branchId: true, marketerId: true, source: true, sellingCityId: true, trip: { select: { ownerCityId: true } } } }),
      loadScopeFor(this.prisma, actor, keys),
    ]);
    if (!booking) throw new NotFoundException('Booking not found');
    if (scope.kind === 'ALL') return;
    const marketersOwn = !booking.branchId && !!booking.marketerId;
    if (scope.kind === 'BRANCH' && !scope.branchId) throw new ForbiddenException('هذا الحجز خارج نطاق فرعك');
    if (!bookingInScope(scope, booking) && !marketersOwn) throw new ForbiddenException('هذا الحجز خارج نطاق فرعك');
  }

  private buildWhere(query: AdminBookingsQuery, actorId?: string): Prisma.BookingWhereInput {
    const where: Prisma.BookingWhereInput = {};
    if (query.status) where.status = query.status;
    if (query.tripId) where.tripId = query.tripId;
    if (query.serviceType) where.serviceType = query.serviceType;
    if (query.kind) where.kind = query.kind;
    if (query.collectionAssigneeId) where.collectionAssigneeId = query.collectionAssigneeId === 'me' ? actorId ?? '-' : query.collectionAssigneeId; // «المسندة لي»
    if (query.search) {
      where.OR = [
        { bookingReference: { contains: query.search, mode: 'insensitive' } },
        { user: { phone: { contains: query.search } } },
        { user: { name: { contains: query.search, mode: 'insensitive' } } },
        { passengers: { some: { fullName: { contains: query.search, mode: 'insensitive' } } } },
      ];
    }
    if (query.payment === 'PAID') where.payment = { status: { in: PAID_STATUSES } };
    if (query.payment === 'PENDING') {
      where.payment = { status: 'PENDING' };
      where.collections = { none: {} };
    }
    if (query.payment === 'PARTIAL') {
      // As the list labels it: collected in part, not paid in full and nothing refunded.
      where.collections = { some: {} };
      where.NOT = [{ payment: { status: { in: PAID_STATUSES } } }, { refundAmount: { gt: 0 } }, { externalRefunded: { gt: 0 } }];
    }
    if (query.payment === 'REFUNDED') where.paymentTransactions = { some: { type: 'REFUND', status: 'SUCCEEDED' } };
    // A passenger left behind once the trip was executed is a no-show (لم يحضر), no longer waiting.
    if (query.boarding === 'WAITING') where.tickets = { none: { OR: [{ isBoarded: true }, { noShowAt: { not: null } }] } };
    if (query.boarding === 'NO_SHOW') where.tickets = { some: { isBoarded: false, noShowAt: { not: null } } };
    if (query.boarding === 'BOARDED') where.AND = [{ tickets: { some: {} } }, { tickets: { none: { isBoarded: false, status: 'CONFIRMED' } } }];
    if (query.boarding === 'PARTIAL') where.AND = [{ tickets: { some: { isBoarded: true } } }, { tickets: { some: { isBoarded: false, status: 'CONFIRMED' } } }];
    if (query.month) {
      const [year, month] = query.month.split('-').map(Number);
      const offset = 3 * 60 * 60 * 1000;
      where.trip = {
        departureTime: {
          gte: new Date(Date.UTC(year, month - 1, 1) - offset),
          lt: new Date(Date.UTC(year, month, 1) - offset),
        },
      };
    } else if (query.from === 'currentMonth') {
      where.trip = { departureTime: { gte: startOfRiyadhMonth() } };
    } else if (query.from) {
      const first = riyadhDayRange(query.from);
      const last = query.to ? riyadhDayRange(query.to) : null;
      if (first) where.trip = { departureTime: { gte: first.start, ...(last && { lt: last.end }) } };
    } else if (query.to) {
      const last = riyadhDayRange(query.to);
      if (last) where.trip = { departureTime: { lt: last.end } };
    }
    return where;
  }

  async list(actor: BookingsActor, query: AdminBookingsQuery, ip?: string) {
    if (!actor.permissions.includes('bookings.list')) {
      const empty = { items: [] as unknown[], total: 0, page: 1, limit: LOOKUP_RESULT_LIMIT, reverse: null, restricted: true, tooMany: false, summary: null };
      const scoped = await this.lookupScope(actor, query.search ?? '', ip);
      if (!scoped) return empty;
      const [items, total] = await Promise.all([
        this.prisma.booking.findMany({ where: scoped.where, include: LIST_INCLUDE, orderBy: { createdAt: 'desc' }, take: LOOKUP_RESULT_LIMIT }),
        this.prisma.booking.count({ where: scoped.where }),
      ]);
      await scoped.done(items.length);
      const { bookingIds: goOnly } = await goOnlyBookings(this.prisma, [...new Set(items.map((item) => item.tripId))]);
      return { ...empty, items: items.map((item) => ({ ...withRoute(item), goOnly: goOnly.has(item.id) })), total: items.length, tooMany: total > LOOKUP_RESULT_LIMIT };
    }
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    // «المسندة لي» reaches the bookings assigned to me from any branch, as on the collection list (mine=1), and works for
    // staff without a branch too: their summary counts then cover just what is assigned to them.
    const mineOnly = query.collectionAssigneeId === 'me' && !query.branchId;
    const branchScope = mineOnly ? await this.mineScope(actor) : await this.branchScope(actor, query.branchId);
    const scope = mineOnly ? {} : branchScope;
    // A round trip saved as two records is one booking on the list (client rule 2026-12-10): the way back's record joins
    // its outbound's row. A trip's own list (filtered by trip) still shows every record riding that trip.
    const oneRowPerBooking: Prisma.BookingWhereInput = query.tripId ? {} : { NOT: { leg: 'RETURN', groupReference: { not: null }, kind: { in: ROUND_KINDS } } };
    // Each part stays whole under AND, so the branch limit's own AND never replaces a filter's (the boarding filter's AND).
    const where: Prisma.BookingWhereInput = { AND: [this.buildWhere(query, actor.userId), scope, oneRowPerBooking] };
    const [items, total, pendingPayment, cancellationRequests] = await Promise.all([
      this.prisma.booking.findMany({
        where,
        include: LIST_INCLUDE,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.booking.count({ where }),
      this.prisma.booking.count({ where: { ...branchScope, payment: { status: 'PENDING' }, collections: { none: {} }, status: { not: 'CANCELLED' } } }),
      this.prisma.booking.count({ where: { ...branchScope, status: 'PENDING_CANCELLATION_REVIEW' } }),
    ]);
    // A booking saved before its kind was stored says nothing of its direction; a leg on another trip in its group makes it a round journey.
    const unnamedGroups = [...new Set(items.filter((item) => !item.kind && item.groupReference).map((item) => item.groupReference as string))];
    const [{ bookingIds: goOnly }, reverse, groupLegs] = await Promise.all([
      goOnlyBookings(this.prisma, [...new Set(items.map((item) => item.tripId))]),
      query.tripId ? reverseSeatsSummary(this.prisma, query.tripId) : null,
      unnamedGroups.length
        ? this.prisma.booking.findMany({ where: { groupReference: { in: unnamedGroups } }, select: { groupReference: true, tripId: true } })
        : [],
    ]);
    const tripsOfGroup = new Map<string, Set<string>>();
    for (const row of groupLegs) {
      if (!row.groupReference) continue;
      tripsOfGroup.set(row.groupReference, (tripsOfGroup.get(row.groupReference) ?? new Set()).add(row.tripId));
    }
    // The way-back records of the round trips on this page, merged into their outbound's row: one number line, one
    // amount, one payment state.
    const roundGroups = query.tripId ? [] : [...new Set(items.filter((item) => item.groupReference && item.kind && ROUND_KINDS.includes(item.kind)).map((item) => item.groupReference as string))];
    const backLegs = roundGroups.length
      ? await this.prisma.booking.findMany({
          where: { groupReference: { in: roundGroups }, leg: 'RETURN' },
          select: {
            id: true,
            groupReference: true,
            bookingReference: true,
            status: true,
            totalPrice: true,
            walletAmount: true,
            trip: { select: { tripCode: true, departureTime: true } },
            payment: { select: { amount: true, walletAmount: true, status: true, method: true } },
            collections: { select: { amount: true, createdByName: true } },
          },
        })
      : [];
    const backOf = new Map(backLegs.map((row) => [row.groupReference as string, row]));
    const merged = (item: (typeof items)[number]) => {
      const back = item.groupReference ? backOf.get(item.groupReference) : undefined;
      if (!back || back.id === item.id) return item;
      const add = (a: Prisma.Decimal | number | null | undefined, b: Prisma.Decimal | number | null | undefined) => toSar(toHalalas(a ?? 0) + toHalalas(b ?? 0));
      const bothPaid = PAID_STATUSES.includes(item.payment?.status ?? '') && (back.status === 'CANCELLED' || PAID_STATUSES.includes(back.payment?.status ?? ''));
      return {
        ...item,
        totalPrice: back.status === 'CANCELLED' ? item.totalPrice : add(item.totalPrice, back.totalPrice),
        walletAmount: add(item.walletAmount, back.walletAmount),
        collections: [...(item.collections ?? []), ...back.collections],
        payment: item.payment && {
          ...item.payment,
          amount: add(item.payment.amount, back.payment?.amount),
          walletAmount: add(item.payment.walletAmount, back.payment?.walletAmount),
          status: bothPaid ? item.payment.status : item.payment.status === 'PENDING' || PAID_STATUSES.includes(item.payment.status) ? 'PENDING' : item.payment.status,
        },
        /** The way back of this booking, shown in the same row. */
        returnLeg: { id: back.id, bookingReference: back.bookingReference, tripCode: back.trip.tripCode, departureTime: back.trip.departureTime, status: back.status },
      };
    };
    return {
      items: items.map((item) => ({
        ...withRoute(merged(item)),
        goOnly: goOnly.has(item.id),
        roundJourney: !!item.groupReference && (tripsOfGroup.get(item.groupReference)?.size ?? 0) > 1,
      })),
      total,
      page,
      limit,
      reverse,
      restricted: false,
      summary: { pendingPayment, cancellationRequests },
    };
  }

  async quickSearch(actor: BookingsActor, typed: string, ip?: string, fields?: QuickSearchField[]) {
    // A printed branch ticket scans as its reference plus a signature; only the reference is searchable.
    const q = typed.replace(PAPER_CODE, '$1');
    const restricted = !actor.permissions.includes('bookings.list');
    const scoped = restricted ? await this.lookupScope(actor, typed, ip) : null;
    if (restricted && !scoped) throw new BadRequestException('اكتب ما تبحث عنه');
    // "البحث في": each field the user leaves on adds its own conditions; none chosen means all of them.
    const byField: Record<QuickSearchField, Prisma.BookingWhereInput[]> = {
      name: [{ passengers: { some: { fullName: { contains: q, mode: 'insensitive' } } } }],
      nationalId: [
        { passengers: { some: { nationalId: { contains: q, mode: 'insensitive' } } } },
        { user: { idNumber: { contains: q.toUpperCase() } } },
      ],
      phone: [{ user: { phone: { contains: q } } }, { passengers: { some: { phone: { contains: q } } } }],
      reference: [
        { bookingReference: { contains: q, mode: 'insensitive' } },
        { groupReference: { equals: q, mode: 'insensitive' } },
        { tickets: { some: { ticketNumber: { equals: q, mode: 'insensitive' } } } },
      ],
      trip: [{ trip: { tripCode: { equals: q, mode: 'insensitive' } } }],
    };
    const chosen = fields?.length ? fields : QUICK_SEARCH_FIELDS;
    const where: Prisma.BookingWhereInput = scoped?.where ?? {
      ...(await this.branchScope(actor)),
      OR: chosen.flatMap((field) => byField[field]),
    };
    const take = restricted ? LOOKUP_RESULT_LIMIT : SEARCH_LIMIT;
    const [bookings, total] = await Promise.all([
      this.prisma.booking.findMany({ where, include: { ...LIST_INCLUDE, invoice: { select: { number: true, tripCode: true } } }, orderBy: { createdAt: 'desc' }, take }),
      this.prisma.booking.count({ where }),
    ]);
    await scoped?.done(bookings.length);

    const rows = bookings.flatMap((booking) => {
      const isCancelled = booking.status === 'CANCELLED';
      // A private room is the owner's alone, so it shows on the first passenger and not on the companions.
      const weights = passengerWeights(booking);
      const figures = paymentFigures(booking.payment, booking.collections);
      // What is paid is shared and the rest is owed, so each passenger's paid and remaining make their price.
      const remaining = isCancelled ? 0 : figures.remaining;
      const [paid, owed] = shareLayers([toHalalas(booking.totalPrice) - remaining, remaining], weights);
      const shares = paid.map((value, idx) => value + owed[idx]);
      return booking.passengers.map((passenger, idx) => ({
        passengerId: passenger.id,
        bookingId: booking.id,
        bookingReference: booking.bookingReference,
        invoiceNumber: booking.invoice ? invoiceNumber(booking.invoice.tripCode, booking.invoice.number) : null,
        fullName: passenger.fullName,
        phone: passenger.phone ?? booking.user.phone,
        nationalId: passenger.nationalId,
        seatNumber: passenger.seatNumber,
        tripCode: booking.trip.tripCode,
        departureTime: booking.trip.departureTime,
        status: booking.status,
        price: toSar(shares[idx]),
        paid: toSar(shares[idx] - owed[idx]),
        remaining: toSar(owed[idx]),
        /** «المسؤول عن التحصيل»: the employee the remaining is assigned to, else whoever made the booking. */
        collectionAssigneeName: booking.collectionAssigneeName,
        responsible: booking.collectionAssigneeName ?? booking.createdByName ?? null,
      }));
    });
    return {
      items: rows,
      totalBookings: total,
      truncated: total > take,
      restricted,
      remainingTotal: toSar(rows.reduce((sum, row) => sum + toHalalas(row.remaining), 0)),
    };
  }

  /** The quick search results as CSV, one line per passenger, audited like the bookings export. */
  async exportQuickSearch(actor: BookingsActor, typed: string, ip?: string, fields?: QuickSearchField[]) {
    const result = await this.quickSearch(actor, typed, ip, fields);
    await this.prisma.auditLog.create({
      data: {
        userId: actor.userId,
        action: 'GET /bookings/admin/search/export',
        entity: 'Bookings',
        ip,
        details: { q: typed, fields: fields ?? null, rows: result.items.length } as Prisma.InputJsonValue,
      },
    });
    const payState = (row: (typeof result.items)[number]) =>
      row.status === 'CANCELLED' ? 'ملغى' : row.remaining <= 0 ? 'مكتمل' : row.paid > 0 ? 'غير مكتمل' : 'غير مدفوع';
    const header = ['اسم الراكب', 'رقم الهوية', 'رقم الجوال', 'الإيصال', 'الرحلة', 'تاريخ الرحلة', 'سعر التذكرة', 'المدفوع', 'المتبقي', 'حالة الدفع', 'رقم الفاتورة'];
    const lines = result.items.map((row) =>
      [
        row.fullName,
        row.nationalId ?? '',
        row.phone ?? '',
        row.bookingReference,
        row.tripCode,
        row.departureTime.toISOString().slice(0, 10),
        row.price.toFixed(2),
        row.paid.toFixed(2),
        row.remaining.toFixed(2),
        payState(row),
        row.invoiceNumber ?? '',
      ]
        .map(csvCell)
        .join(','),
    );
    return '﻿' + `﻿${[header.map(csvCell).join(','), ...lines].join('\r\n')}`;
  }

  async exportCsv(actor: BookingsActor, query: AdminBookingsQuery, ip?: string) {
    const actorId = actor.userId;
    const where: Prisma.BookingWhereInput = { AND: [this.buildWhere(query, actor.userId), query.collectionAssigneeId === 'me' && !query.branchId ? {} : await this.branchScope(actor, query.branchId)] };
    const bookings = await this.prisma.booking.findMany({
      where,
      include: LIST_INCLUDE,
      orderBy: { createdAt: 'desc' },
      take: EXPORT_LIMIT,
    });
    // Exports carry customer data out of the system, and the audit interceptor only covers writes.
    await this.prisma.auditLog.create({
      data: {
        userId: actorId,
        action: 'GET /bookings/admin/export',
        entity: 'Bookings',
        ip,
        details: { filters: { ...query }, rows: bookings.length } as Prisma.InputJsonValue,
      },
    });

    const header = ['رقم الحجز', 'العميل', 'الجوال', 'الرحلة', 'الانطلاق', 'المقاعد', 'المبلغ', 'الدفع', 'الحالة', 'الصعود', 'مدينة الصعود', 'مدينة النزول', 'تم الحجز بواسطة'];
    const lines = bookings.map((b) => {
      const boarded = b.passengers.filter((p) => p.ticket?.isBoarded).length;
      const route = bookingRoute(b.trip, b);
      return [
        b.bookingReference,
        b.user.name,
        b.user.phone,
        b.trip.tripCode,
        b.trip.departureTime.toISOString(),
        b.passengers.map((p) => seatLabel(p.seatNumber)).join(' '),
        Number(b.totalPrice).toFixed(2),
        b.payment?.status,
        b.status,
        `${boarded}/${b.passengers.length}`,
        route.boardingCity,
        route.dropOffCity,
        b.createdByName ?? (b.source === 'BRANCH' ? '' : 'العميل (التطبيق)'),
      ]
        .map(csvCell)
        .join(',');
    });
    // The byte order mark makes Excel read the Arabic text as UTF-8.
    return `﻿${[header.map(csvCell).join(','), ...lines].join('\r\n')}`;
  }

  async details(id: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id },
      include: {
        trip: {
          include: {
            bus: { select: { plateNumber: true } },
            boardingPoints: true,
            departureAreas: { orderBy: { departureTime: 'asc' }, select: { city: true, station: true, departureTime: true } },
            destinationStops: { orderBy: { sortOrder: 'asc' }, select: { city: true, place: true, arrivalTime: true } },
            _count: { select: { routePrices: true } },
            supervisors: { where: { isPrimary: true }, select: { user: { select: { name: true } } } },
            drivers: { where: { isPrimary: true }, select: { user: { select: { name: true } } } },
          },
        },
        passengers: { select: { id: true, fullName: true, phone: true, nationalId: true, gender: true, nationality: true, birthDate: true, notes: true, roomNote: true, seatNumber: true, cancelled: true, hotelRoom: { select: { number: true, type: true, hotelBooking: { select: { hotel: { select: { id: true, name: true } } } } } }, ticket: TICKET_SELECT } },
        payment: true,
        paymentTransactions: { where: { type: 'REFUND' }, orderBy: { number: 'asc' } },
        collections: { orderBy: { createdAt: 'asc' }, select: { id: true, method: true, amount: true, reference: true, createdByName: true, createdAt: true, carriedBookingId: true } },
        coupon: { select: { code: true } },
        user: { select: { id: true, name: true, phone: true, walletBalance: true } },
        events: { orderBy: { createdAt: 'asc' } },
        branch: { select: { id: true, name: true } },
        marketer: { select: { name: true } },
        marketerEmployee: { select: { name: true } },
        stayHotel: { select: { id: true, name: true, city: true } },
        // The invoice number the cashier's payments card shows beside each payment.
        invoice: { select: { number: true, tripCode: true } },
        // إسناد التحصيل: today's names of the assignee and of who assigned it (the copied names stand in for a removed account).
        collectionAssignee: { select: { name: true } },
        collectionAssignedBy: { select: { name: true } },
      },
    });
    if (!booking) throw new NotFoundException('Booking not found');

    const counts = await this.prisma.booking.groupBy({ by: ['status'], where: { userId: booking.userId }, _count: true });
    const customerBookings = {
      total: counts.reduce((sum, row) => sum + row._count, 0),
      cancelled: counts.find((row) => row.status === 'CANCELLED')?._count ?? 0,
    };
    // Who decided the cancellation (or rejected the request), shown beside its date and reason.
    const cancelReviewer = booking.cancelReviewedById ? await this.prisma.user.findUnique({ where: { id: booking.cancelReviewedById }, select: { name: true } }) : null;
    // The marketer and employee who brought it, its commission and the net after it (the customer's price never carries it).
    const marketerInfo = booking.marketerId ? await bookingMarketerInfo(this.prisma, booking.id) : null;
    // A booking saved as several records (outbound and return) is one booking: its page shows all of them and their total.
    const records = booking.groupReference
      ? await this.prisma.booking.findMany({
          where: { groupReference: booking.groupReference },
          select: {
            id: true,
            bookingReference: true,
            leg: true,
            status: true,
            marketerApproval: true,
            totalPrice: true,
            trip: { select: { tripCode: true, origin: true, destination: true, departureTime: true } },
            payment: { select: { amount: true, walletAmount: true, status: true } },
            collections: { select: { amount: true } },
          },
        })
      : [];
    const live = records.filter((row) => row.status !== 'CANCELLED');
    const journey =
      records.length > 1
        ? {
            legs: [...records]
              .sort((a, b) => a.trip.departureTime.getTime() - b.trip.departureTime.getTime())
              .map((row) => ({ id: row.id, bookingReference: row.bookingReference, leg: row.leg, status: row.status, tripCode: row.trip.tripCode, origin: row.trip.origin, destination: row.trip.destination, departureTime: row.trip.departureTime, total: Number(row.totalPrice) })),
            total: toSar(live.reduce((sum, row) => sum + toHalalas(row.totalPrice), 0)),
            remaining: toSar(live.reduce((sum, row) => sum + paymentFigures(row.payment, row.collections).remaining, 0)),
          }
        : null;
    // A record without its own invoice shows the one its booking's records share.
    const invoice =
      booking.invoice ??
      (booking.groupReference
        ? await this.prisma.invoice.findFirst({ where: { booking: { groupReference: booking.groupReference, invoicedAmount: { not: null } } }, select: { number: true, tripCode: true } })
        : null);
    return {
      ...withRoute(booking),
      journey: journey && { ...journey, paid: toSar(toHalalas(journey.total) - toHalalas(journey.remaining)) },
      collectionAssigneeName: booking.collectionAssigneeId ? booking.collectionAssignee?.name ?? booking.collectionAssigneeName : null,
      collectionAssignedByName: booking.collectionAssignedBy?.name ?? booking.collectionAssignedByName,
      /** What the whole booking (every live record of its journey) still owes, as collection counts it: the assignment card's figure. */
      // Nothing to collect (or assign) while a record is under cancellation review or a marketer booking awaits approval.
      collectionRemaining: ((all) => (all.some((row) => row.status === 'PENDING_CANCELLATION_REVIEW' || row.marketerApproval === 'PENDING') ? 0 : toSar(all.reduce((sum, row) => sum + legOwed(row), 0))))(records.length > 1 ? records : [booking]),
      marketerInfo,
      cancelReviewerName: cancelReviewer?.name ?? null,
      invoiceNumber: invoice ? invoiceNumber(invoice.tripCode, invoice.number) : null,
      passengers: [...booking.passengers].sort((a, b) => compareSeats(a.seatNumber, b.seatNumber)),
      customerBookings,
    };
  }

  async seatMap(id: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id },
      select: { category: true, trip: { select: { id: true, busType: true, busId: true, seatLayout: true, familyRows: true, reverseOfTripId: true, totalSeats: true, singlesOverflowPercent: true, seats: true } } },
    });
    if (!booking) throw new NotFoundException('Booking not found');
    const now = new Date();
    const range = booking.category === 'SINGLES' ? await this.appSettings.tripSinglesRange(booking.trip) : null;
    return {
      category: booking.category,
      busType: booking.trip.busType,
      layout: tripSeatLayout(booking.trip),
      // A singles booking moves within this range, and to any seat once it is full and the bus is booked to the trip's percent.
      singlesRange: range,
      singlesOverflowOpen: range ? singlesOverflow(booking.trip.seats, range, booking.trip.totalSeats, await this.appSettings.singlesOverflowPercent(booking.trip), [], now).open : false,
      seats: booking.trip.seats
        .map((seat) => ({
          seatNumber: seat.seatNumber,
          status: seat.isBooked ? 'booked' : seat.heldUntil && seat.heldUntil > now ? 'held' : 'available',
        }))
        .sort((a, b) => Number(a.seatNumber) - Number(b.seatNumber)),
    };
  }

  /** Locks the booking, then rejects the edit if someone changed it since the admin opened it. */
  private async loadForEdit(tx: Prisma.TransactionClient, bookingId: string, expectedUpdatedAt: string, options: { outboundMayBeOver?: boolean; lockTrip?: boolean } = {}) {
    // An edit that touches seats locks the trip first, the order trip-wide actions use, so the two cannot deadlock.
    if (options.lockTrip) await lockBookingWithTrip(tx, bookingId);
    else await this.events.lock(tx, bookingId);
    const booking = await tx.booking.findUnique({
      where: { id: bookingId },
      include: { trip: true, passengers: { include: { ticket: true } } },
    });
    if (!booking) throw new NotFoundException('Booking not found');
    if (booking.updatedAt.getTime() !== new Date(expectedUpdatedAt).getTime()) {
      throw new ConflictException('عُدّل هذا الحجز للتو من مستخدم آخر. أعد تحميل الصفحة وراجع البيانات ثم حاول مجددًا');
    }
    if (booking.status === 'CANCELLED') throw new ConflictException('لا يمكن تعديل حجز ملغى');
    if ((booking.trip.tripStatus === 'COMPLETED' && !options.outboundMayBeOver) || booking.trip.tripStatus === 'CANCELLED') {
      throw new ConflictException('لا يمكن تعديل حجز في رحلة منتهية أو ملغاة');
    }
    return booking;
  }

  private findPassenger<T extends { id: string; cancelled: boolean }>(booking: { passengers: T[] }, passengerId: string): T {
    // Looked up inside the booking so an id from another booking can never be edited through this one.
    const passenger = booking.passengers.find((p) => p.id === passengerId);
    if (!passenger) throw new NotFoundException('المسافر لا يتبع هذا الحجز');
    // A cancelled ticket is final: its passenger is kept on the booking for the record only.
    if (passenger.cancelled) throw new BadRequestException('تذكرة هذا المسافر ملغاة، فلا يمكن تعديلها أو تسجيل صعوده');
    return passenger;
  }

  private assertBeforeDeparture(booking: { status: string; trip: { departureTime: Date } }) {
    if (booking.status !== 'CONFIRMED') throw new ConflictException('يمكن إجراء هذا التعديل على الحجوزات المؤكدة فقط');
    if (booking.trip.departureTime <= new Date()) throw new ConflictException('انطلقت الرحلة ولا يمكن إجراء هذا التعديل');
  }

  async updatePassenger(actorId: string, bookingId: string, passengerId: string, dto: UpdatePassengerDto, ip?: string) {
    await this.prisma.$transaction(async (tx) => {
      const booking = await this.loadForEdit(tx, bookingId, dto.expectedUpdatedAt);
      const passenger = this.findPassenger(booking, passengerId);

      const fullName = dto.fullName ?? passenger.fullName;
      const phone = dto.phone === undefined ? passenger.phone : dto.phone ? normalizeSaudiPhone(dto.phone) : null;
      const nationalId = dto.nationalId === undefined ? passenger.nationalId : dto.nationalId || null;
      const notes = dto.notes === undefined ? passenger.notes : dto.notes || null;
      const gender = dto.gender === undefined ? passenger.gender : dto.gender;
      const nationality = dto.nationality === undefined ? passenger.nationality : dto.nationality || null;
      const birthDate = dto.birthDate === undefined ? passenger.birthDate : birthDateOf(dto.birthDate);
      if (
        fullName === passenger.fullName && phone === passenger.phone && nationalId === passenger.nationalId && notes === passenger.notes &&
        gender === passenger.gender && nationality === passenger.nationality && birthDay(birthDate) === birthDay(passenger.birthDate)
      ) {
        throw new BadRequestException('لا يوجد تغيير للحفظ');
      }

      // Only a changed number is checked, so a booking saved before the rule can still have its other details corrected.
      if (nationalId && nationalId !== passenger.nationalId) {
        await lockTripsWithLinked(tx, [booking.tripId]);
        await assertIdsFreeOnTrips(tx, [booking.tripId], [nationalId], passengerId);
      }
      await tx.bookingPassenger.update({ where: { id: passengerId }, data: { fullName, phone, nationalId, notes, gender, nationality, birthDate } });
      await tx.booking.update({ where: { id: bookingId }, data: { updatedAt: new Date() } });
      await this.events.record(tx, {
        bookingId,
        action: 'PASSENGER_UPDATED',
        actorId,
        reason: dto.reason,
        before: { fullName: passenger.fullName, phone: passenger.phone, nationalId: passenger.nationalId, notes: passenger.notes, gender: passenger.gender, nationality: passenger.nationality, birthDate: birthDay(passenger.birthDate) },
        after: { fullName, phone, nationalId, notes, gender, nationality, birthDate: birthDay(birthDate) },
        ip,
      });
      // National id and staff notes are not the customer's concern, the same rule as the booking updates.
      if (fullName !== passenger.fullName || phone !== passenger.phone) {
        await this.notifications.toBookingOwners(tx, 'PASSENGER_DETAILS_UPDATED', [bookingId], { passengerName: fullName });
      }
    }, EDIT_TX_OPTIONS);
    return this.details(bookingId);
  }

  async changeSeat(actorId: string, bookingId: string, passengerId: string, dto: ChangeSeatDto, ip?: string) {
    const seatNumber = String(parseInt(dto.seatNumber, 10));
    await this.prisma.$transaction(async (tx) => {
      const booking = await this.loadForEdit(tx, bookingId, dto.expectedUpdatedAt, { lockTrip: true });
      this.assertBeforeDeparture(booking);
      const passenger = this.findPassenger(booking, passengerId);
      if (passenger.ticket?.isBoarded) throw new ConflictException('لا يمكن تغيير مقعد مسافر صعد إلى الحافلة');
      if (passenger.seatNumber === seatNumber) throw new BadRequestException('هذا هو مقعد المسافر الحالي');
      await this.bookings.assertSeatRules(booking.trip, [seatNumber], booking.category, undefined, true);
      const travelling = booking.passengers.filter((p) => !p.cancelled).length;
      await this.bookings.assertSoloWomanRule(tx, booking.trip, [{ seat: seatNumber, gender: passenger.gender ?? null }], travelling, [booking.id]);

      await lockTripsWithLinked(tx, [booking.tripId]);
      // The conditional update is what prevents selling one seat twice.
      const claimed = await tx.seat.updateMany({
        where: { tripId: booking.tripId, seatNumber, ...holdAvailableTo(actorId, new Date()) },
        data: { isBooked: true, heldByUserId: null, heldUntil: null },
      });
      if (claimed.count !== 1) throw new ConflictException(`المقعد ${seatNumber} غير متاح`);
      // A passenger saved without a seat already holds a place on the trip, so giving them one frees nothing.
      if (passenger.seatNumber) {
        await tx.seat.updateMany({
          where: { tripId: booking.tripId, seatNumber: passenger.seatNumber },
          data: { isBooked: false, heldByUserId: null, heldUntil: null },
        });
      }
      // A ذهاب فقط holds nothing on a round trip's reverse, so its new seat takes nothing there either.
      const tookSeat = await takeLinkedSeats(tx, booking.tripId, [seatNumber], holdAvailableTo(actorId, new Date()), { ridesBack: ridesBack(booking.kind) });
      if (passenger.seatNumber) await releaseLinkedSeats(tx, booking.tripId, [passenger.seatNumber]);
      // A seatless rider held a place there by count; the seat now holds it, so the count goes back.
      else if (tookSeat > 0 && !(await hasOtherLeg(tx, booking))) await releaseLinkedPlaces(tx, booking.tripId, tookSeat);
      await tx.bookingPassenger.update({ where: { id: passengerId }, data: { seatNumber } });

      // A new number retires the old one, so a saved copy of the previous ticket stops working at the door.
      const ticketNumber = `TKT-${randomCode(10)}`;
      if (passenger.ticket) {
        await tx.ticket.update({
          where: { id: passenger.ticket.id },
          data: {
            ticketNumber,
            signedToken: signTicketToken(
              { ticketNumber, tripId: booking.tripId, seat: seatNumber },
              this.config.getOrThrow<string>('TICKET_SIGNING_SECRET'),
            ),
          },
        });
      }
      await tx.booking.update({ where: { id: bookingId }, data: { updatedAt: new Date() } });
      await this.events.record(tx, {
        bookingId,
        action: 'SEAT_CHANGED',
        actorId,
        reason: dto.reason,
        before: { passenger: passenger.fullName, seat: passenger.seatNumber, ticketNumber: passenger.ticket?.ticketNumber },
        after: { passenger: passenger.fullName, seat: seatNumber, ticketNumber },
        ip,
      });
      await this.notifications.toBookingOwners(tx, 'SEAT_CHANGED', [bookingId], { passengerName: passenger.fullName, oldSeat: passenger.seatNumber ?? NO_SEAT_LABEL, newSeat: seatNumber });
    }, EDIT_TX_OPTIONS);
    return this.details(bookingId);
  }

  async changeBoardingPoint(actorId: string, bookingId: string, dto: ChangeBoardingPointDto, ip?: string) {
    await this.prisma.$transaction(async (tx) => {
      const booking = await this.loadForEdit(tx, bookingId, dto.expectedUpdatedAt);
      this.assertBeforeDeparture(booking);
      if (booking.passengers.some((p) => p.ticket?.isBoarded)) {
        throw new ConflictException('لا يمكن تغيير نقطة التجمع بعد صعود أحد الركاب');
      }
      const point = await tx.boardingPoint.findFirst({ where: { id: dto.boardingPointId, tripId: booking.tripId } });
      if (!point) throw new BadRequestException('نقطة التجمع لا تخص هذه الرحلة');
      if (point.id === booking.boardingPointId) throw new BadRequestException('هذه هي نقطة التجمع الحالية');

      await tx.booking.update({
        where: { id: bookingId },
        // On a multi-city route the booking moves to the point's city; its price stays what was sold, for staff to adjust.
        data: {
          boardingPointId: point.id,
          boardingPointName: point.name,
          boardingPointTime: point.time,
          ...(booking.boardingCity !== null && { boardingCity: point.area?.trim() || booking.trip.origin }),
        },
      });
      await this.events.record(tx, {
        bookingId,
        action: 'BOARDING_POINT_CHANGED',
        actorId,
        reason: dto.reason,
        before: { name: booking.boardingPointName, time: booking.boardingPointTime },
        after: { name: point.name, time: point.time },
        ip,
      });
      await this.notifications.toBookingOwners(tx, 'BOARDING_POINT_CHANGED', [bookingId], { oldBoardingPoint: booking.boardingPointName, oldBoardingTime: booking.boardingPointTime });
    }, EDIT_TX_OPTIONS);
    return this.details(bookingId);
  }

  /** The office's record of a return boarding. It never touches the booking's status, which belongs to the outbound. */
  private async setReturnBoarded(actorId: string, bookingId: string, passengerId: string, dto: BoardingOverrideDto, boarded: boolean, ip?: string) {
    await this.prisma.$transaction(async (tx) => {
      // The way out may be over and done while the way back is still ahead.
      const booking = await this.loadForEdit(tx, bookingId, dto.expectedUpdatedAt, { outboundMayBeOver: true });
      const ride = await returnRideOf(tx, booking);
      if (!ride) throw new ConflictException('هذا الحجز لا يعود على رحلة عكسية');
      const passenger = this.findPassenger(booking, passengerId);
      if (!passenger.ticket) throw new ConflictException('لا توجد تذكرة لهذا المسافر');
      if (!!passenger.ticket.returnBoardedAt === boarded) throw new ConflictException(boarded ? 'تم تسجيل صعود هذا المسافر مسبقًا' : 'هذا المسافر لم يصعد');

      const now = new Date();
      await tx.ticket.update({ where: { id: passenger.ticket.id }, data: { returnBoardedAt: boarded ? now : null, returnNoShowAt: boarded ? null : ride.executedAt ?? null } });
      await tx.booking.update({ where: { id: bookingId }, data: { updatedAt: now } });
      await this.events.record(tx, {
        bookingId,
        action: boarded ? 'RETURN_BOARDED' : 'RETURN_UNBOARDED',
        actorId,
        reason: dto.reason,
        after: { passenger: passenger.fullName, seat: passenger.seatNumber, ticketNumber: passenger.ticket.ticketNumber, tripCode: ride.tripCode },
        ip,
      });
    }, EDIT_TX_OPTIONS);
    return this.details(bookingId);
  }

  async board(actorId: string, bookingId: string, passengerId: string, dto: BoardingOverrideDto, ip?: string) {
    if (dto.returning) return this.setReturnBoarded(actorId, bookingId, passengerId, dto, true, ip);
    const opensBeforeHours = await this.appSettings.number('boardingOpensBeforeHours');
    await this.prisma.$transaction(async (tx) => {
      const booking = await this.loadForEdit(tx, bookingId, dto.expectedUpdatedAt);
      if (booking.status !== 'CONFIRMED') throw new ConflictException('يمكن تسجيل الصعود للحجوزات المؤكدة فقط');
      if (await tx.ticketCompensation.count({ where: { bookingId } })) throw new ConflictException('تم تعويض هذا الحجز، فلا يُسجَّل صعوده');
      // A boarded booking can no longer be cancelled, so early boarding could be used to lock a refund.
      // Boarding opened by hand on the trip lifts this limit for it.
      if (!booking.trip.boardingOpenedManuallyAt && booking.trip.departureTime.getTime() - Date.now() > opensBeforeHours * 60 * 60 * 1000) {
        throw new ConflictException(`يُفتح تسجيل الصعود قبل موعد الرحلة ${withinHours(opensBeforeHours)}`);
      }
      const passenger = this.findPassenger(booking, passengerId);
      if (!passenger.ticket) throw new ConflictException('لا توجد تذكرة لهذا المسافر');
      if (passenger.ticket.isBoarded) throw new ConflictException('تم تسجيل صعود هذا المسافر مسبقًا');

      const now = new Date();
      await tx.ticket.update({ where: { id: passenger.ticket.id }, data: { isBoarded: true, boardedAt: now, noShowAt: null } });
      const allBoarded = booking.passengers.every((p) => p.id === passengerId || p.cancelled || p.ticket?.isBoarded);
      await tx.booking.update({ where: { id: bookingId }, data: allBoarded ? { status: 'BOARDED' } : { updatedAt: now } });
      await this.events.record(tx, {
        bookingId,
        action: 'BOARDED',
        actorId,
        reason: dto.reason,
        after: { passenger: passenger.fullName, seat: passenger.seatNumber, ticketNumber: passenger.ticket.ticketNumber },
        ip,
      });
      await this.notifications.toBookingOwners(tx, 'PASSENGER_BOARDED', [bookingId], { passengerName: passenger.fullName, seatNumber: seatLabel(passenger.seatNumber) });
    }, EDIT_TX_OPTIONS);
    return this.details(bookingId);
  }

  async unboard(actorId: string, bookingId: string, passengerId: string, dto: BoardingOverrideDto, ip?: string) {
    if (dto.returning) return this.setReturnBoarded(actorId, bookingId, passengerId, dto, false, ip);
    await this.prisma.$transaction(async (tx) => {
      const booking = await this.loadForEdit(tx, bookingId, dto.expectedUpdatedAt);
      const passenger = this.findPassenger(booking, passengerId);
      if (!passenger.ticket?.isBoarded) throw new ConflictException('هذا المسافر لم يصعد');

      await tx.ticket.update({ where: { id: passenger.ticket.id }, data: { isBoarded: false, boardedAt: null, noShowAt: booking.trip.executedAt ?? null } });
      await tx.booking.update({
        where: { id: bookingId },
        data: booking.status === 'BOARDED' ? { status: 'CONFIRMED' } : { updatedAt: new Date() },
      });
      await this.events.record(tx, {
        bookingId,
        action: 'UNBOARDED',
        actorId,
        reason: dto.reason,
        before: { boardedAt: passenger.ticket.boardedAt?.toISOString() ?? null },
        after: { passenger: passenger.fullName, seat: passenger.seatNumber },
        ip,
      });
    }, EDIT_TX_OPTIONS);
    return this.details(bookingId);
  }

  async addNote(actorId: string, bookingId: string, text: string, ip?: string) {
    await this.prisma.$transaction(async (tx) => {
      const exists = await tx.booking.count({ where: { id: bookingId } });
      if (exists === 0) throw new NotFoundException('Booking not found');
      await this.events.record(tx, { bookingId, action: 'NOTE', actorId, reason: text, ip });
    });
    return this.details(bookingId);
  }
}
