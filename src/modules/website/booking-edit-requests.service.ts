import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { BookingServiceType, Prisma } from '@prisma/client';
import { NotificationsService } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { returnRideOf, seatsNotFree, seatsTakenError } from '../../common/utils/linked-seats.util';
import { halalas, paymentFigures } from '../../common/utils/payment.util';
import { cancelledTicketsTake } from '../../common/utils/ticket-cancel.util';
import { holdAvailableTo } from '../bookings/bookings.service';
import { TripsService } from '../trips/trips.service';
import { ScopeUser, bookingWhere, scopeFor } from '../../common/utils/permission-scope.util';

/** «فرعه / مدينته» (2026-12-13): the requests on bookings in reach of bookings.edit_requests (website bookings have no
 * branch, so they are reached at «مدينته» — sold in, or on a trip of, the employee's cities — and by every-city staff). */
const requestReach = (actor?: ScopeUser | null): Prisma.BookingEditRequestWhereInput => {
  if (!actor) return {};
  const scope = scopeFor(actor, 'bookings.edit_requests');
  return scope.kind === 'ALL' ? {} : { booking: bookingWhere(scope) };
};
import { CreateBookingEditRequestDto, ListEditRequestsQuery, ResolveEditRequestDto } from './website.dto';
import { WebsiteService } from './website.service';

const HOUR_MS = 60 * 60 * 1000;
/** No change is asked for less than this long before the bus leaves. */
export const EDIT_DEADLINE_HOURS = 24;
/** A booking may be moved once for free; anything more goes through customer service. */
export const FREE_EDITS = 1;
/** How far back a booking's earlier versions are followed when counting the edits already made. */
const MAX_EDIT_CHAIN = 5;

const ROUND_KINDS = ['TRANSPORT_ROUND', 'PACKAGE_ROUND_STAY', 'PACKAGE_ROUND_NO_STAY'];
const ROOM_LABELS: Record<string, string> = { SHARED: 'غرفة مشتركة', PRIVATE: 'غرفة خاصة' };

/** The app's search tab that sells what the booking bought. */
const SEARCH_TYPE: Record<BookingServiceType, string> = {
  TRANSPORT_ONLY: 'TRANSPORT_ONLY',
  WITH_HOTEL: 'WITH_STAY',
  WITH_VISITS: 'WITH_VISITS',
  WITH_HOTEL_VISITS: 'WITH_HOTEL_VISITS',
  VISITS_ONLY: 'WITH_VISITS',
};

const BOOKING_SELECT = {
  id: true,
  userId: true,
  bookingReference: true,
  groupReference: true,
  status: true,
  kind: true,
  leg: true,
  serviceType: true,
  tripId: true,
  boardingCity: true,
  dropOffCity: true,
  packageId: true,
  customPackageId: true,
  roomChoice: true,
  seatPrice: true,
  stayHotel: { select: { name: true } },
  package: { select: { name: true } },
  customPackage: { select: { name: true } },
  trip: { select: { id: true, origin: true, destination: true, departureTime: true, price: true } },
  passengers: { where: { cancelled: false }, orderBy: { position: 'asc' }, select: { seatNumber: true } },
  payment: true,
  collections: { select: { amount: true } },
  compensation: { select: { amount: true } },
} satisfies Prisma.BookingSelect;
type OwnBooking = Prisma.BookingGetPayload<{ select: typeof BOOKING_SELECT }>;

/** A trip as the app's search returns it; only what this service reads is typed. */
type OfferedTrip = { id: string; departureTime: Date | string; availableSeats?: number; isBookingClosed?: boolean; liveStatus?: string; pricePerSeat?: number; pairedReturn?: { availableSeats?: number; isBookingClosed?: boolean } };

const sar = (value: Prisma.Decimal | number | string | null | undefined) => Math.round(Number(value ?? 0) * 100) / 100;

const REQUEST_SELECT = {
  id: true,
  status: true,
  seats: true,
  note: true,
  staffNote: true,
  priceDifference: true,
  createdAt: true,
  resolvedAt: true,
  newTrip: { select: { id: true, departureTime: true, origin: true, destination: true } },
} satisfies Prisma.BookingEditRequestSelect;

/**
 * Booking edit requests from the website: the customer picks another trip (date) of the same route and kind and new seats;
 * nothing changes on the booking until staff complete it with the panel's rebook (تعديل الحجز) and mark it done, or refuse it.
 */
@Injectable()
export class BookingEditRequestsService {
  private readonly logger = new Logger(BookingEditRequestsService.name);

  constructor(
    private prisma: PrismaService,
    private trips: TripsService,
    private notifications: NotificationsService,
    private website: WebsiteService,
  ) {}

  private async ownBooking(userId: string, bookingId: string) {
    const booking = await this.prisma.booking.findUnique({ where: { id: bookingId }, select: BOOKING_SELECT });
    if (!booking || booking.userId !== userId) throw new NotFoundException('Booking not found');
    return booking;
  }

  /** What the customer paid on the booking and still holds there, as the rebook carries it over. */
  private async paidOn(booking: OwnBooking) {
    const { received, wallet } = paymentFigures(booking.payment, booking.collections);
    const held = Math.max(0, received + wallet - halalas(booking.compensation?.amount ?? 0) - (await cancelledTicketsTake(this.prisma, booking.id)));
    return held / 100;
  }

  /**
   * Edits already made on this booking: requests completed on it, and on the bookings it replaced (a rebook cancels the
   * old booking and records BOOKING_EDITED on the new one with the old references).
   */
  private async editsUsed(bookingId: string) {
    const seen = new Set<string>();
    let ids = [bookingId];
    let used = 0;
    for (let depth = 0; depth < MAX_EDIT_CHAIN && ids.length > 0; depth++) {
      ids = ids.filter((id) => !seen.has(id));
      if (ids.length === 0) break;
      ids.forEach((id) => seen.add(id));
      used += await this.prisma.bookingEditRequest.count({ where: { bookingId: { in: ids }, status: 'DONE' } });
      const events = await this.prisma.bookingEvent.findMany({ where: { bookingId: { in: ids }, action: 'BOOKING_EDITED' }, select: { before: true } });
      const references = events.flatMap((event) => {
        const before = event.before as { references?: unknown } | null;
        return Array.isArray(before?.references) ? before.references.filter((ref): ref is string => typeof ref === 'string') : [];
      });
      if (references.length === 0) break;
      ids = (await this.prisma.booking.findMany({ where: { bookingReference: { in: references } }, select: { id: true } })).map((row) => row.id);
    }
    return used;
  }

  /** When the customer comes back: the reverse the booking rides back on, or the return leg booked with it. */
  private async returnDepartureOf(booking: OwnBooking) {
    const ride = await returnRideOf(this.prisma, booking);
    if (ride) return ride.departureTime;
    if (!booking.groupReference || booking.leg === 'RETURN') return null;
    const back = await this.prisma.booking.findFirst({
      where: { groupReference: booking.groupReference, leg: 'RETURN', id: { not: booking.id }, status: { not: 'CANCELLED' } },
      select: { trip: { select: { departureTime: true } } },
    });
    return back?.trip.departureTime ?? null;
  }

  /** Trips the booking can move to: the app's search for its route and kind, upcoming, with room for all its travellers. */
  private async offeredTrips(booking: OwnBooking) {
    const passengers = booking.passengers.length;
    const pairedReturn = !!booking.kind && ROUND_KINDS.includes(booking.kind) && (await this.returnDepartureOf(booking)) !== null;
    const found = (await this.trips.searchTrips({
      origin: booking.boardingCity ?? booking.trip.origin,
      destination: booking.dropOffCity ?? booking.trip.destination,
      bookingType: SEARCH_TYPE[booking.serviceType],
      pairedReturn,
    })) as unknown as OfferedTrip[];
    const now = Date.now();
    const sells = (leg?: { availableSeats?: number; isBookingClosed?: boolean }) => !!leg && !leg.isBookingClosed && (leg.availableSeats ?? 0) >= passengers;
    return found.filter(
      (trip) =>
        trip.id !== booking.tripId &&
        new Date(trip.departureTime).getTime() > now &&
        (!trip.liveStatus || trip.liveStatus === 'NOT_STARTED') &&
        sells(trip) &&
        (!pairedReturn || sells(trip.pairedReturn)),
    );
  }

  /** Why the booking cannot be changed from the website now, or null when it can. */
  private async refusal(booking: OwnBooking, freeEditsLeft: number) {
    if (!(await this.website.websiteSettings()).features.editRequests) return 'طلب التعديل من الموقع متوقف حاليًا، تواصل مع خدمة العملاء.';
    if (booking.status !== 'CONFIRMED') return 'لا يمكن تعديل هذا الحجز لأنه غير مؤكد.';
    // The panel's rebook does not replace package bookings; their changes go through customer service.
    if (booking.packageId || booking.customPackageId) return 'حجوزات الباقات تُعدَّل بالتواصل مع خدمة العملاء.';
    if (booking.trip.departureTime.getTime() - Date.now() < EDIT_DEADLINE_HOURS * HOUR_MS) return `لا يمكن تعديل الحجز قبل أقل من ${EDIT_DEADLINE_HOURS} ساعة من موعد الرحلة.`;
    const pending = await this.prisma.bookingEditRequest.count({ where: { bookingId: booking.id, status: 'PENDING' } });
    if (pending > 0) return 'لديك طلب تعديل قيد المراجعة لهذا الحجز.';
    if (freeEditsLeft <= 0) return 'استُخدم التعديل المجاني المتاح لهذا الحجز. للتعديل مرة أخرى تواصل مع خدمة العملاء.';
    return null;
  }

  async editOptions(userId: string, bookingId: string) {
    const booking = await this.ownBooking(userId, bookingId);
    const freeEditsLeft = Math.max(0, FREE_EDITS - (await this.editsUsed(booking.id)));
    const reason = await this.refusal(booking, freeEditsLeft);
    const returnDeparture = await this.returnDepartureOf(booking);
    const roomLabel = booking.roomChoice ? [booking.stayHotel?.name, ROOM_LABELS[booking.roomChoice]].filter(Boolean).join(' · ') : undefined;
    const packageName = booking.package?.name ?? booking.customPackage?.name ?? undefined;
    return {
      allowed: !reason,
      ...(reason && { reason }),
      deadlineHours: EDIT_DEADLINE_HOURS,
      freeEditsLeft,
      current: {
        tripId: booking.tripId,
        departureTime: booking.trip.departureTime,
        ...(returnDeparture && { returnDepartureTime: returnDeparture }),
        origin: booking.boardingCity ?? booking.trip.origin,
        destination: booking.dropOffCity ?? booking.trip.destination,
        seats: booking.passengers.map((p) => p.seatNumber).filter((seat): seat is string => !!seat),
        passengers: booking.passengers.length,
        ...(roomLabel && { roomLabel }),
        paid: await this.paidOn(booking),
        ...(packageName && { packageName }),
      },
      trips: reason ? [] : await this.offeredTrips(booking),
    };
  }

  async create(userId: string, bookingId: string, dto: CreateBookingEditRequestDto) {
    const booking = await this.ownBooking(userId, bookingId);
    const freeEditsLeft = Math.max(0, FREE_EDITS - (await this.editsUsed(booking.id)));
    const reason = await this.refusal(booking, freeEditsLeft);
    if (reason) throw new BadRequestException(reason);

    const seats = dto.seats.map((seat) => seat.trim());
    if (new Set(seats).size !== seats.length) throw new BadRequestException('اختر مقاعد مختلفة');
    if (seats.length !== booking.passengers.length) throw new BadRequestException(`اختر ${booking.passengers.length} مقاعد، بعدد المسافرين في الحجز`);

    const trip = (await this.offeredTrips(booking)).find((row) => row.id === dto.newTripId);
    if (!trip) throw new BadRequestException('الموعد المختار غير متاح لتعديل هذا الحجز');

    const refused = await seatsNotFree(this.prisma, trip.id, seats, holdAvailableTo(userId, new Date()));
    if (refused.length > 0) throw seatsTakenError(trip.id, refused);

    // An estimate for the customer: the seat price change for all travellers. Staff settle the real amount in the rebook.
    const oldSeat = sar(booking.seatPrice ?? booking.trip.price);
    const newSeat = sar(trip.pricePerSeat ?? oldSeat);
    const priceDifference = sar((newSeat - oldSeat) * booking.passengers.length);

    const request = await this.prisma.$transaction(async (tx) => {
      // Two taps at once still leave one request waiting.
      const pending = await tx.bookingEditRequest.count({ where: { bookingId: booking.id, status: 'PENDING' } });
      if (pending > 0) throw new ConflictException('لديك طلب تعديل قيد المراجعة لهذا الحجز.');
      return tx.bookingEditRequest.create({
        data: { bookingId: booking.id, userId, newTripId: trip.id, seats, note: dto.note ?? null, priceDifference },
        select: { id: true, status: true, newTripId: true, seats: true, note: true, priceDifference: true, createdAt: true },
      });
    });

    try {
      await this.notifications.toStaffAboutBooking(this.prisma, 'STAFF_BOOKING_EDIT_REQUEST', ['bookings.edit_requests'], booking.id);
    } catch (err) {
      // The request is saved and listed in the panel whatever happens to the notification.
      this.logger.error(`Could not notify staff of edit request ${request.id}: ${(err as Error).message}`);
    }
    return { ...request, priceDifference: sar(request.priceDifference) };
  }

  async listForCustomer(userId: string, bookingId: string) {
    await this.ownBooking(userId, bookingId);
    const rows = await this.prisma.bookingEditRequest.findMany({ where: { bookingId }, orderBy: { createdAt: 'desc' }, select: REQUEST_SELECT });
    return rows.map((row) => ({ ...row, priceDifference: sar(row.priceDifference) }));
  }

  // ─── Staff ───

  async counts(actor?: ScopeUser) {
    return { pending: await this.prisma.bookingEditRequest.count({ where: { AND: [{ status: 'PENDING' }, requestReach(actor)] } }) };
  }

  async listForStaff(query: ListEditRequestsQuery, actor?: ScopeUser) {
    const q = query.q?.trim();
    const digits = q?.replace(/\D/g, '');
    const where: Prisma.BookingEditRequestWhereInput = {
      ...(query.status && { status: query.status }),
      ...(q && {
        OR: [
          { booking: { bookingReference: { contains: q, mode: 'insensitive' } } },
          { booking: { groupReference: { contains: q, mode: 'insensitive' } } },
          { booking: { user: { name: { contains: q, mode: 'insensitive' } } } },
          ...(digits && digits.length >= 3 ? [{ booking: { user: { phone: { contains: digits.replace(/^0/, '') } } } }] : []),
        ],
      }),
    };
    const [rows, pending] = await Promise.all([
      this.prisma.bookingEditRequest.findMany({
        where: { AND: [where, requestReach(actor)] },
        orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
        take: 300,
        select: {
          ...REQUEST_SELECT,
          resolvedByName: true,
          newTrip: { select: { id: true, tripCode: true, departureTime: true, origin: true, destination: true, availableSeats: true, tripStatus: true } },
          booking: {
            select: {
              id: true,
              bookingReference: true,
              status: true,
              kind: true,
              packageId: true,
              customPackageId: true,
              boardingCity: true,
              dropOffCity: true,
              user: { select: { id: true, name: true, phone: true } },
              trip: { select: { id: true, tripCode: true, departureTime: true, origin: true, destination: true } },
              passengers: { where: { cancelled: false }, select: { seatNumber: true } },
            },
          },
        },
      }),
      this.prisma.bookingEditRequest.count({ where: { AND: [{ status: 'PENDING' }, requestReach(actor)] } }),
    ]);
    return {
      counts: { pending },
      items: rows.map(({ booking, ...row }) => ({
        ...row,
        priceDifference: sar(row.priceDifference),
        booking: {
          id: booking.id,
          bookingReference: booking.bookingReference,
          status: booking.status,
          kind: booking.kind,
          isPackage: !!(booking.packageId || booking.customPackageId),
          origin: booking.boardingCity ?? booking.trip.origin,
          destination: booking.dropOffCity ?? booking.trip.destination,
          trip: booking.trip,
          seats: booking.passengers.map((p) => p.seatNumber).filter(Boolean),
          passengers: booking.passengers.length,
        },
        customer: booking.user,
      })),
    };
  }

  async resolve(actor: ScopeUser & { userId: string; name?: string | null }, id: string, dto: ResolveEditRequestDto) {
    const request = await this.prisma.$transaction(async (tx) => {
      const found = await tx.bookingEditRequest.findFirst({ where: { AND: [{ id }, requestReach(actor)] }, select: { id: true, status: true, bookingId: true } });
      if (!found) throw new NotFoundException('الطلب غير موجود');
      const updated = await tx.bookingEditRequest.updateMany({
        where: { id, status: 'PENDING' },
        data: { status: dto.status, staffNote: dto.staffNote ?? null, resolvedById: actor.userId, resolvedByName: actor.name ?? null, resolvedAt: new Date() },
      });
      if (updated.count === 0) throw new ConflictException('تم البت في هذا الطلب من قبل');
      return found;
    });
    try {
      await this.notifications.toBookingOwners(this.prisma, dto.status === 'DONE' ? 'BOOKING_EDIT_REQUEST_DONE' : 'BOOKING_EDIT_REQUEST_REJECTED', [request.bookingId], { reviewNote: dto.staffNote ?? '' });
    } catch (err) {
      this.logger.error(`Could not notify the customer of edit request ${id}: ${(err as Error).message}`);
    }
    const row = await this.prisma.bookingEditRequest.findUniqueOrThrow({ where: { id }, select: { ...REQUEST_SELECT, resolvedByName: true } });
    return { ...row, priceDifference: sar(row.priceDifference) };
  }
}
