import { PermissionScope, bookingInScope } from '../../common/utils/permission-scope.util';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BookingCategory, Gender, Prisma, RefundDestination, RoomType } from '@prisma/client';
import * as crypto from 'crypto';
import { PrismaService } from '../../common/services/prisma.service';
import { WalletService } from '../../common/services/wallet.service';
import { BookingCancellationService, lockBookingWithTrip } from '../../common/services/booking-cancellation.service';
import { BookingEventsService } from '../../common/services/booking-events.service';
import { InvoiceLedgerService } from '../../common/services/invoice-ledger.service';
import { earnedPoints, LoyaltyService, transportShare } from '../../common/services/loyalty.service';
import { NotificationsService } from '../../common/services/notifications.service';
import { PaymentLedgerService } from '../../common/services/payment-ledger.service';
import { includesHousing, includesVisits } from '../../common/utils/booking-types.util';
import { bookingServiceTypeFor } from '../../common/utils/booking-kinds.util';
import { nextBookingNumber } from '../../common/utils/booking-number.util';
import { GALLERY_SELECT } from '../../common/utils/gallery.util';
import { riyadhDate } from '../../common/utils/time.util';
import { hotelHousingTerms, housingCharge, HousingTerms, isRoomSellable, privateRoomsNeeded } from '../../common/utils/housing-price.util';
import { applicableRule, daysUntil, parseCancellationRules } from '../../common/utils/cancellation-policy.util';
import { paymentFigures } from '../../common/utils/payment.util';
import { percentRefund, splitRoundOverLegs, spreadDiscount, spreadWhole, wholeRiyals } from '../../common/utils/money-split.util';
import { cancelledTicketsTake, ticketCancelFigures } from '../../common/utils/ticket-cancel.util';
import { normalizeSaudiPhone } from '../../common/utils/phone.util';
import { isLinkedReturn } from '../../common/utils/linked-return.util';
import { signTicketToken } from '../../common/utils/ticket-token.util';
import { AppSettingsService } from '../../common/services/app-settings.service';
import { tripSeatLayout } from '../../common/utils/bus-layout.util';
import { SeatPlacement, assertNoSoloWomanConflict, neighbourLimits, seatOccupants } from '../../common/utils/seat-neighbours.util';
import { assertCategoryMatchesGenders, categoryForGenders, describeSinglesRange, isSinglesSeat, singlesOverflow } from '../../common/utils/singles-seats.util';
import { holdLinkedSeats, lockTripsWithLinked, releaseLinkedHolds, returnRideOf, ridesBack, seatsNotFree, seatsTakenError, takeLinkedSeats, takeTripCapacity } from '../../common/utils/linked-seats.util';
import { familyRooms } from '../../common/utils/family-room.util';
import { boardingOfBookings } from '../../common/utils/ticket-boarding.util';
import { tripDayWindow } from '../../common/utils/trip-day.util';
import { PACKAGE_MAX_PERSONS, PACKAGE_PRICE_SELECT, departuresWith, isOnPackage, packageGroupTotal, packagePriceTiers, soldAs } from '../../common/utils/package-price.util';
import { BookingLegDto, CreateBookingDto, HoldSeatsDto, QuoteDto, ReviewCancellationDto } from './bookings.dto';
import { PublicService, SERVICE_SELECT, withHotelServices } from '../../common/utils/services.util';
import { customPackageStay, isHotelPackageId, loadCustomPackage } from '../../common/utils/custom-package.util';
import { assertBookingOpened } from '../../common/utils/booking-opens.util';
import { seatPricing } from '../../common/utils/dynamic-pricing.util';
import { RouteTrip, boardingCityOfPoint, citySaleStopped, isMultiCity, matchBoardingCity, matchDestination, pricedForRoute, resolveRoutePair } from '../../common/utils/route.util';
import { WaitlistService } from '../../common/services/waitlist.service';
import { BannerBookingTrip, BannerRewardsService } from '../../common/services/banner-rewards.service';
import { RoomCardsService } from '../room-cards/room-cards.module';
import { APP_SALES_INCLUDE, AppSalesTrip, appOpenPoints, appStillSells, hasSetOff } from '../../common/utils/app-boarding.util';

const DEFAULT_VAT_RATE = 15;
const CANCELLATION_TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };

const BOOKING_INCLUDE = {
  // The fixed package this booking was sold as, with its name, nights and hotel, so the confirmation shows the whole package
  // as one ticket. Null when its trip was booked as an ordinary trip, even if the trip is on a package.
  package: { select: { id: true, name: true, nights: true, hotel: { select: { name: true, city: true, images: GALLERY_SELECT } } } },
  trip: {
    select: {
      id: true,
      tripCode: true,
      title: true,
      origin: true,
      destination: true,
      departureTime: true,
      arrivalTime: true,
      // When the bus reaches the destination; arrivalTime is the end of the whole trip, the return on a round trip.
      estimatedArrivalAt: true,
      hijriDate: true,
      busType: true,
      miqat: true,
      direction: true,
      bookingType: true,
      tripStatus: true,
      liveStatus: true,
      visits: { orderBy: { sortOrder: 'asc' }, select: { id: true, title: true, desc: true, expectedTime: true } },
      // The bus as the trip page shows it, so its photos stay on the ticket after booking.
      bus: { select: { model: true, color: true, company: true, plateNumber: true, imageUrl: true, images: GALLERY_SELECT } },
      // The trip's own hotel, for a package or a trip that includes housing.
      hotelBookings: { where: { status: 'CONFIRMED' }, orderBy: { number: 'asc' }, take: 1, select: { hotel: { select: { name: true, images: GALLERY_SELECT } } } },
    },
  },
  // Selected field by field: national id and staff notes must never reach the customer.
  passengers: {
    select: {
      id: true,
      bookingId: true,
      fullName: true,
      phone: true,
      seatNumber: true,
      gender: true,
      roomNote: true,
      cancelled: true,
      // Every ticket field but who on the staff cancelled it.
      ticket: {
        select: {
          id: true, bookingId: true, passengerId: true, ticketNumber: true, signedToken: true, isBoarded: true, boardedAt: true, returnBoardedAt: true,
          noShowAt: true, returnNoShowAt: true, boardedOffline: true, returnBoardedOffline: true, createdAt: true,
          status: true, cancelledAt: true, cancelReason: true, cancelledSeatNumber: true, refundAmount: true,
        },
      },
      hotelRoom: {
        select: {
          number: true,
          numbered: true,
          type: true,
          hotelBooking: {
            select: {
              checkIn: true,
              checkOut: true,
              mealPlan: true,
              hotel: { select: { id: true, name: true, city: true, address: true, phone: true, description: true, images: GALLERY_SELECT } },
            },
          },
        },
      },
    },
  },
  // The package the customer built and the hotel chosen for its stay.
  customPackage: { select: { id: true, name: true } },
  stayHotel: { select: { name: true, city: true, address: true, images: GALLERY_SELECT } },
  // Field by field: the collector's follow-up note and the gateway reference stay with staff.
  payment: { select: { id: true, bookingId: true, amount: true, currency: true, status: true, method: true, walletAmount: true, createdAt: true } },
  // Enough for the customer to follow a refund; references and failure reasons stay with staff.
  paymentTransactions: {
    where: { type: 'REFUND' },
    orderBy: { number: 'asc' },
    select: { id: true, status: true, amount: true, method: true, destination: true, processedAt: true },
  },
} satisfies Prisma.BookingInclude;

const CUSTOMER_UPDATE_ACTIONS = ['SEAT_CHANGED', 'BOARDING_POINT_CHANGED', 'ROOM_ASSIGNED', 'ROOM_UNASSIGNED', 'BOARDED', 'RETURN_BOARDED', 'PASSENGER_UPDATED', 'PASSENGERS_ADDED', 'CANCELLATION_REJECTED', 'CANCELLED', 'CREW_NOTICE', 'COMPENSATED'];

/** Wording the customer sees; reasons, staff names and addresses in the event are deliberately left out. */
function describeForCustomer(action: string, before: any, after: any): string | null {
  switch (action) {
    case 'COMPENSATED':
      return `أضفنا ${Number(after.amount).toFixed(2)} ر.س إلى محفظتك تعويضًا عن هذا الحجز`;
    case 'SEAT_CHANGED':
      return `تم تغيير مقعد ${after.passenger} إلى ${after.seat}. افتح تذكرتك الجديدة`;
    case 'BOARDING_POINT_CHANGED':
      return `تم تغيير نقطة التجمع إلى ${after.name} (${after.time})`;
    case 'ROOM_ASSIGNED':
      return `تم تسكين ${after.passenger} في الغرفة ${after.room ?? after.roomLabel}${after.hotel ? ` بفندق ${after.hotel}` : ''}`;
    case 'ROOM_UNASSIGNED':
      return `أُلغي تسكين ${before.passenger} في الغرفة ${before.room}، وستُحدد غرفة جديدة`;
    case 'BOARDED':
      return `تم تسجيل صعود ${after.passenger}`;
    case 'RETURN_BOARDED':
      return `تم تسجيل صعود ${after.passenger} في طريق العودة`;
    case 'PASSENGER_UPDATED':
      return before.fullName !== after.fullName || before.phone !== after.phone ? `تم تحديث بيانات المسافر ${after.fullName}` : null;
    case 'PASSENGERS_ADDED':
      return `تمت إضافة ${(after.passengers ?? []).map((p: { name: string }) => p.name).join('، ')} إلى الحجز`;
    case 'CANCELLATION_REJECTED':
      return 'تعذر قبول طلب الإلغاء، وحجزك ما زال مؤكدًا';
    case 'CANCELLED':
      return 'تم إلغاء الحجز';
    case 'CREW_NOTICE':
      return after.message;
    default:
      return null;
  }
}

const SAFE_USER_SELECT = { select: { id: true, name: true, phone: true } };

/** The internal reason, the reviewer's id and the retry key stay with staff; the app reads the customer's note as the review note. */
/**
 * A room still waiting for the hotel's number is only a line on the office's sheet («غرفة 3»): the customer sees their
 * room once its real number is typed, and until then reads that rooms are coming.
 */
const withoutPlaceholderRoom = <P extends { hotelRoom?: { numbered?: boolean } | null }>(passenger: P): P =>
  passenger.hotelRoom && passenger.hotelRoom.numbered === false ? { ...passenger, hotelRoom: null } : passenger;

/** Cancelling a whole booking writes the internal note on each of its tickets, so there too the customer reads their own note. */
const withCustomerReason = <P extends { ticket?: { cancelReason?: string | null } | null }>(passenger: P, booking: { cancelReviewNote: string | null; cancelCustomerNote: string | null }): P =>
  passenger.ticket?.cancelReason && passenger.ticket.cancelReason === booking.cancelReviewNote
    ? { ...passenger, ticket: { ...passenger.ticket, cancelReason: booking.cancelCustomerNote } }
    : passenger;

function toCustomerBooking<T extends { cancelReviewNote: string | null; cancelCustomerNote: string | null }>(booking: T) {
  // A manual price shows to the customer as its amount; why and by whom stays with staff.
  const { cancelCustomerNote, cancelReviewedById: _reviewer, idempotencyKey: _key, loyaltyPlan: _plan, createdById: _creator, createdByName: _creatorName, priceAdjustmentReason: _why, priceAdjustedById: _adjuster, priceAdjustedByName: _adjusterName, ...rest } = booking as T & { cancelReviewedById?: unknown; idempotencyKey?: unknown; loyaltyPlan?: unknown; createdById?: unknown; createdByName?: unknown; priceAdjustmentReason?: unknown; priceAdjustedById?: unknown; priceAdjustedByName?: unknown };
  const passengers = (rest as { passengers?: { hotelRoom?: { numbered?: boolean } | null; ticket?: { cancelReason?: string | null } | null }[] }).passengers;
  return { ...rest, ...(passengers && { passengers: passengers.map(withoutPlaceholderRoom).map((p) => withCustomerReason(p, booking)) }), cancelReviewNote: cancelCustomerNote };
}

export const toHalalas = (sar: number | Prisma.Decimal) => Math.round(Number(sar) * 100);
export const toSar = (halalas: number) => Math.round(halalas) / 100;
const normalizeSeats = (seats: string[]) => seats.map((seat) => String(parseInt(seat, 10)));
export const randomCode = (length: number) =>
  crypto.randomBytes(length).toString('base64url').replace(/[-_]/g, 'X').slice(0, length).toUpperCase();

/** Splits points or VAT across legs in proportion to their weight so the parts always sum to the whole. Prices use money-split.util, in whole riyals. */
export function allocate(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum === 0) return weights.map(() => 0);
  let remaining = total;
  return weights.map((weight, idx) => {
    if (idx === weights.length - 1) return remaining;
    const share = Math.floor((total * weight) / sum);
    remaining -= share;
    return share;
  });
}

/** What the customer reads about a hotel they add to a transport booking, and what prices it. */
const CHOSEN_STAY_HOTEL_SELECT = {
  id: true,
  name: true,
  city: true,
  address: true,
  description: true,
  services: SERVICE_SELECT,
  // Shown while the customer picks the hotel, so its photos are seen before booking as they are on the ticket after.
  images: GALLERY_SELECT,
  offersSharedRoom: true,
  offersPrivateRoom: true,
  bedPrice: true,
  privateRoomPrice: true,
  privateRoomCapacity: true,
  privateRoomPriceBasis: true,
  housingPricePeriod: true,
} satisfies Prisma.HotelSelect;

/** The place as the customer reads it; the rates stay on the server. */
const publicStayHotel = (hotel: Prisma.HotelGetPayload<{ select: typeof CHOSEN_STAY_HOTEL_SELECT }>) => {
  const { id, name, city, address, description, services, images } = hotel;
  return { id, images, ...withHotelServices({ name, city, address, description, services }) };
};

const roomOptionsOf = (hotel: { offersSharedRoom: boolean; offersPrivateRoom: boolean }): RoomType[] => [
  ...(hotel.offersSharedRoom ? (['SHARED'] as const) : []),
  ...(hotel.offersPrivateRoom ? (['PRIVATE'] as const) : []),
];

export const holdAvailableTo = (userId: string, now: Date): Prisma.SeatWhereInput => ({
  isBooked: false,
  OR: [{ heldUntil: null }, { heldUntil: { lt: now } }, { heldByUserId: userId }],
});

@Injectable()
export class BookingsService {
  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
    private wallet: WalletService,
    private cancellation: BookingCancellationService,
    private events: BookingEventsService,
    private loyalty: LoyaltyService,
    private notifications: NotificationsService,
    private invoices: InvoiceLedgerService,
    private ledger: PaymentLedgerService,
    private appSettings: AppSettingsService,
    private waitlist: WaitlistService,
    private roomCards: RoomCardsService,
    private bannerRewards: BannerRewardsService,
  ) {}

  private assertBookable(
    trip:
      | (AppSalesTrip & { tripStatus: string; channelApp: boolean; salesClosedAt: Date | null; bookingOpensAt: Date | null; packageId: string | null; package?: { status: string } | null })
      | null
      | undefined,
    boardingPointId?: string,
    afterDeparture = true,
  ) {
    if (!trip) throw new NotFoundException('الرحلة غير موجودة');
    if (trip.tripStatus !== 'PUBLISHED' || !trip.channelApp) throw new BadRequestException('هذه الرحلة غير متاحة للحجز');
    // The office closed the trip to new bookings; it still runs for those already booked.
    if (trip.salesClosedAt) throw new BadRequestException('أُغلق الحجز في هذه الرحلة');
    // A package's trips go on sale with it: a draft or archived package keeps them off the app.
    if (trip.packageId && trip.package?.status !== 'PUBLISHED') throw new BadRequestException('هذه الرحلة غير متاحة للحجز');
    // Once the bus sets off (by the crew's word or the clock), the app sells only from the points ahead of it; a package not at all.
    if (hasSetOff(trip)) {
      if (trip.packageId || !afterDeparture) throw new BadRequestException('انطلقت الرحلة ولم يعد الحجز فيها متاحًا من التطبيق');
      const open = appOpenPoints(trip);
      if (open.length === 0) throw new BadRequestException('انطلقت الحافلة ولم تبقَ أمامها نقطة تجمع متاحة للحجز');
      if (boardingPointId && !open.some((point) => point.id === boardingPointId)) {
        throw new BadRequestException('تجاوزت الحافلة نقطة التجمع هذه، اختر نقطة تجمع أمامها');
      }
    }
    assertBookingOpened(trip);
  }

  /**
   * The same seat rules everywhere; the branch screen and the customer's app differ only in who may buy. Families sit anywhere;
   * individuals sit in the singles range, and take family seats only once it is full and the bus is booked to the trip's
   * percent (singlesOverflow). With `genders`, the whole booking is being checked, so a booking with a woman in it must be a
   * family one and one of men only an individuals one; leaving it out checks the seats alone, as when one seat is changed or
   * held before the passenger details. `staff`: an employee booking or moving seats in the panel may seat individuals in
   * family seats at any time (client rule); the app keeps the section and its overflow percent.
   */
  async assertSeatRules(
    trip: { id: string; tripCode?: string; totalSeats: number; singlesOverflowPercent?: number | null; maxSeatsPerBooking: number; busId: string | null; packageId?: string | null; package?: unknown; familyRows?: number | null; seatLayout?: unknown; reverseOfTripId?: string | null },
    seats: string[],
    category: BookingCategory = 'FAMILY',
    genders?: (Gender | null)[],
    staff = false,
  ) {
    if (genders) assertCategoryMatchesGenders(category, genders);
    if (new Set(seats).size !== seats.length) throw new BadRequestException('يوجد مقعد مكرر في الطلب');
    if ((trip.packageId || trip.package) && seats.length > PACKAGE_MAX_PERSONS) {
      throw new BadRequestException(`الباقة تُحجز من شخص واحد إلى ${PACKAGE_MAX_PERSONS} أشخاص`);
    }
    if (seats.length > trip.maxSeatsPerBooking) {
      throw new BadRequestException(`الحد الأقصى ${trip.maxSeatsPerBooking} مقاعد في الحجز الواحد`);
    }
    if (category !== 'SINGLES' || staff) return;
    const range = await this.appSettings.tripSinglesRange(trip);
    const outside = seats.filter((seat) => seat && !isSinglesSeat(seat, range));
    if (outside.length === 0) return;
    const [percent, tripSeats] = await Promise.all([
      this.appSettings.singlesOverflowPercent(trip),
      this.prisma.seat.findMany({ where: { tripId: trip.id }, select: { seatNumber: true, isBooked: true, heldUntil: true } }),
    ]);
    const overflow = singlesOverflow(tripSeats, range, trip.totalSeats, percent, seats);
    if (overflow.open) return;
    const which = outside.length === 1 ? `المقعد ${outside[0]}` : `المقاعد ${outside.join('، ')}`;
    const onTrip = trip.tripCode ? ` في الرحلة ${trip.tripCode}` : '';
    throw new BadRequestException(
      overflow.freeSingles > 0
        ? `${which}${onTrip} من مقاعد العائلات، ومقاعد الأفراد (${describeSinglesRange(range)}) فيها ${overflow.freeSingles} متاح. اختر منها أولًا`
        : `${which}${onTrip} من مقاعد العائلات، وتُفتح للأفراد بعد امتلاء الباص بنسبة ${percent}%`,
    );
  }

  /**
   * A woman travelling alone sits only next to a woman or an empty seat (settings' soloWomanNeighborRule, on by default),
   * in every channel: the app, the website, the panel and the cashier. `placements` are the travellers in the order their
   * seats were picked, a null seat for one saved without a seat; `partySize` is how many travel on the booking, so one
   * woman alone is the solo traveller. `exceptBookingIds`: the booking itself when it moves its own seats.
   */
  async assertSoloWomanRule(
    db: Pick<Prisma.TransactionClient, 'trip' | 'booking'>,
    trip: { id: string; seatLayout?: unknown },
    placements: SeatPlacement[],
    partySize: number,
    exceptBookingIds: string[] = [],
  ) {
    if (!placements.some((placement) => placement.seat && placement.gender)) return;
    if (!(await this.appSettings.flag('soloWomanNeighborRule'))) return;
    assertNoSoloWomanConflict(tripSeatLayout(trip), await seatOccupants(db, trip.id, exceptBookingIds), placements, partySize);
  }

  /** The seat map's marks from the neighbour rule (see neighbourLimits), or none while the rule is off. */
  async seatNeighbourLimits(db: Pick<Prisma.TransactionClient, 'trip' | 'booking'>, trip: { id: string; seatLayout?: unknown }, exceptBookingIds: string[] = []) {
    if (!(await this.appSettings.flag('soloWomanNeighborRule'))) return {};
    return neighbourLimits(tripSeatLayout(trip), await seatOccupants(db, trip.id, exceptBookingIds));
  }

  /** Fixed packages are sold to customers (app and website) only while the settings' appShowFixedPackages is on. */
  private async assertFixedPackagesForCustomers() {
    if (!(await this.appSettings.flag('appShowFixedPackages'))) {
      throw new BadRequestException('باقات الشركة الثابتة غير متاحة للحجز حاليًا، يمكنك تصميم باقتك بنفسك');
    }
  }

  /** The seats of a trip; with packageId, as that fixed package sells it (its price and group size), otherwise as an ordinary trip. */
  async getSeatMap(userId: string, tripId: string, packageId?: string, pair: { from?: string; to?: string } = {}) {
    if (packageId) await this.assertFixedPackagesForCustomers();
    const now = new Date();
    const found = await this.prisma.trip.findFirst({
      where: { id: tripId, tripStatus: 'PUBLISHED', channelApp: true, salesClosedAt: null, liveStatus: { in: ['NOT_STARTED', 'ON_ROAD', 'AT_POINT'] } },
      include: { seats: true, ...departuresWith({ ...PACKAGE_PRICE_SELECT, status: true }), ...APP_SALES_INCLUDE },
    });
    if (found && packageId && found.packageDepartures.find((row) => row.packageId === packageId)?.package.status !== 'PUBLISHED') throw new NotFoundException('الرحلة ليست من رحلات هذه الباقة');
    const trip = found && soldAs(found, packageId);
    // Under way, the seats show while a point ahead of the bus can still be booked; a package's trips only before it sets off.
    const afterDeparture = await this.appSettings.flag('appBookingAfterDeparture');
    if (!trip || (trip.liveStatus !== 'NOT_STARTED' && (trip.packageId || !appStillSells(trip, now.getTime(), afterDeparture)))) throw new NotFoundException('الرحلة غير موجودة');
    const { range: singles, soloPolicy } = await this.appSettings.seatRules(trip.busId, trip);
    const limits = await this.seatNeighbourLimits(this.prisma, trip);
    // Singles take family seats once their section is full and the bus is booked to this percent; the app checks the section.
    const overflow = singlesOverflow(trip.seats, singles, trip.totalSeats, await this.appSettings.singlesOverflowPercent(trip), [], now);

    const seats = trip.seats
      .map((seat) => {
        const heldActive = seat.heldUntil && seat.heldUntil > now;
        let status = 'available';
        if (seat.isBooked) status = 'booked';
        else if (heldActive) status = seat.heldByUserId === userId ? 'mine' : 'held';
        // WOMEN_ONLY: beside a woman travelling alone; NOT_SOLO_WOMAN: beside a man (the neighbour rule). Only on free seats.
        return { seatNumber: seat.seatNumber, status, ...(limits[seat.seatNumber] && { neighbourLimits: limits[seat.seatNumber] }) };
      })
      .sort((a, b) => Number(a.seatNumber) - Number(b.seatNumber));

    return {
      tripId: trip.id,
      busType: trip.busType,
      totalSeats: trip.totalSeats,
      layout: tripSeatLayout(trip),
      availableSeats: trip.availableSeats,
      maxSeatsPerBooking: trip.package ? Math.min(trip.maxSeatsPerBooking, PACKAGE_MAX_PERSONS) : trip.maxSeatsPerBooking,
      // A package is priced per group size, so the app shows the total for the seats picked rather than seat price × seats.
      packagePriceTiers: trip.package ? packagePriceTiers(trip.package) : null,
      singlesFromSeat: singles.from,
      singlesToSeat: singles.to,
      /** Where a booking of one traveller may sit: SINGLES_ONLY, or WOMEN_ALLOWED in the family section too. */
      soloTravelerPolicy: soloPolicy,
      /** Families sit anywhere; singles may take family seats once their section is full and the bus is booked to this percent. */
      singlesOverflowPercent: overflow.percent,
      singlesOverflowReached: overflow.reached,
      // The same seat price the quote charges: flexible pricing when the trip has it on, the listed price otherwise.
      pricePerSeat: trip.package ? Number(trip.package.price) : seatPricing(this.pairPriced(trip, pair)).price / 100,
      basePricePerSeat: Number(trip.package?.price ?? this.pairPriced(trip, pair).price),
      seats,
    };
  }

  async holdSeats(userId: string, dto: HoldSeatsDto) {
    const seats = normalizeSeats(dto.seats);
    await this.appSettings.assertBookingsOpen();
    if (dto.packageId) await this.assertFixedPackagesForCustomers();
    const holdMinutes = await this.appSettings.number('holdMinutes');
    const afterDeparture = await this.appSettings.flag('appBookingAfterDeparture');
    return this.prisma.$transaction(async (tx) => {
      // Holds touch both directions, so opposite requests would otherwise deadlock on each other's seats.
      await lockTripsWithLinked(tx, [dto.tripId]);
      const found = await tx.trip.findUnique({ where: { id: dto.tripId }, include: { ...departuresWith({ status: true }), ...APP_SALES_INCLUDE } });
      const trip = found && soldAs(found, dto.packageId);
      this.assertBookable(trip, undefined, afterDeparture);
      await this.assertSeatRules(trip, seats, dto.category);

      const now = new Date();
      const usualHold = new Date(now.getTime() + holdMinutes * 60 * 1000);
      // Seats offered from the waiting list stay the customer's until the offer ends, even while they pick them again at checkout.
      const offerEnds = await this.waitlist.offerHoldUntil(tx, userId, dto.tripId, now);
      const heldUntil = offerEnds && offerEnds > usualHold ? offerEnds : usualHold;
      await this.dropHolds(tx, userId, dto.tripId);
      const held = await tx.seat.updateMany({
        where: { tripId: dto.tripId, seatNumber: { in: seats }, ...holdAvailableTo(userId, now) },
        data: { heldByUserId: userId, heldUntil },
      });
      if (held.count !== seats.length) {
        // The ones just held are this customer's, so whatever is still not free to them is what someone else has.
        const refused = await seatsNotFree(tx, dto.tripId, seats, holdAvailableTo(userId, now));
        throw seatsTakenError(dto.tripId, refused.length > 0 ? refused : seats);
      }
      await holdLinkedSeats(tx, dto.tripId, seats, { userId, heldUntil }, holdAvailableTo(userId, now));
      return { seats, heldUntil };
    });
  }

  private async dropHolds(tx: Prisma.TransactionClient, userId: string, tripId: string) {
    const mine = await tx.seat.findMany({ where: { tripId, heldByUserId: userId, isBooked: false }, select: { seatNumber: true } });
    await tx.seat.updateMany({
      where: { tripId, heldByUserId: userId, isBooked: false },
      data: { heldByUserId: null, heldUntil: null },
    });
    await releaseLinkedHolds(tx, tripId, mine.map((seat) => seat.seatNumber), userId);
  }

  async releaseHolds(userId: string, tripId: string) {
    await this.prisma.$transaction(async (tx) => {
      await lockTripsWithLinked(tx, [tripId]);
      await this.dropHolds(tx, userId, tripId);
    });
    return { success: true };
  }

  async quote(userId: string, dto: QuoteDto) {
    const { publicQuote } = await this.computeQuote(this.prisma, userId, dto);
    return publicQuote;
  }

  /** The only place prices are calculated: clients display this result and never supply amounts. */
  private async computeQuote(db: Prisma.TransactionClient, userId: string, dto: QuoteDto) {
    const tripIds = dto.legs.map((leg) => leg.tripId);
    if (new Set(tripIds).size !== tripIds.length) {
      throw new BadRequestException('لا يمكن تكرار نفس الرحلة في الحجز');
    }

    if (dto.packageId && dto.customPackageId) throw new BadRequestException('اختر باقة واحدة');
    if (dto.packageId) await this.assertFixedPackagesForCustomers();
    const found = await db.trip.findMany({
      where: { id: { in: tripIds } },
      include: {
        ...departuresWith({ ...PACKAGE_PRICE_SELECT, status: true }),
        accommodations: { select: { nights: true } },
        ...APP_SALES_INCLUDE,
        // The customer reads about the place and picks a room type; room counts and numbers stay with staff.
        hotelBookings: {
          where: { status: 'CONFIRMED' },
          orderBy: { number: 'asc' },
          take: 1,
          select: { hotelId: true, hotel: { select: { name: true, city: true, address: true, description: true, services: SERVICE_SELECT, offersSharedRoom: true, offersPrivateRoom: true } } },
        },
      },
    });
    // A trip on a fixed package is sold as the package only when the booking is for that package (from the packages tab);
    // otherwise it is an ordinary trip, at its own type and price, as if it were on no package.
    const outboundFound = found.find((trip) => trip.id === dto.legs[0].tripId);
    if (dto.packageId && !(outboundFound && isOnPackage(outboundFound, dto.packageId))) {
      throw new BadRequestException('الرحلة ليست من رحلات هذه الباقة');
    }
    const trips = found.map((trip) => soldAs(trip, dto.packageId));
    // A family with a stay is given a private room, without being offered a shared one.
    const family = dto.category === 'FAMILY';
    // A package the customer builds: its two trips are sold as transport, and its stay is priced by the night on the outbound.
    const customPackage = dto.customPackageId ? await loadCustomPackage(db, dto.customPackageId) : null;
    if (customPackage && dto.legs.length !== 2) throw new BadRequestException('اختر رحلة الذهاب ورحلة العودة للباقة');
    // Return only is one trip back, as transport, with or without a hotel before it.
    if (dto.returnOnly && (dto.legs.length !== 1 || !dto.transportOnly || customPackage)) {
      throw new BadRequestException('العودة فقط تُحجز لرحلة واحدة');
    }
    const afterDeparture = await this.appSettings.flag('appBookingAfterDeparture');
    const seated = dto.legs.map((leg) => {
      const trip = trips.find((t) => t.id === leg.tripId);
      this.assertBookable(trip, leg.boardingPointId, afterDeparture);
      return { leg, trip, seats: normalizeSeats(leg.seats) };
    });
    // Leaving out the stay of a package the customer builds leaves its two trips, priced as plain transport like any other.
    const skipsCustomStay = !!customPackage && !!dto.legs[0].withoutHousing;
    if (skipsCustomStay && dto.legs[0].roomChoice) throw new BadRequestException('اختر نوع الغرفة أو بدون سكن، لا الاثنين');
    const builtStay = customPackage
      ? customPackageStay(customPackage, { trip: seated[0].trip, seats: seated[0].seats.length }, { trip: seated[1].trip, seats: seated[1].seats.length }, skipsCustomStay ? undefined : dto.legs[0].roomChoice, dto.legs[0].privateRooms, family)
      : null;
    // What the customer can still pick from is shown either way; only a stay they keep is charged and saved.
    const customStayLeg = builtStay && {
      amount: skipsCustomStay ? 0 : builtStay.amount,
      details: { ...builtStay.details, ...(skipsCustomStay && { choice: null }), canSkip: true, withoutHousing: skipsCustomStay },
    };
    const customStay = skipsCustomStay ? null : builtStay;
    // A hotel the customer added to transport, like the counter's "transport with stay"; it rides on the outbound.
    if (dto.stay && customPackage) throw new BadRequestException('الباقة المصممة لها سكنها، فلا يُضاف لها فندق آخر');
    if (dto.stay && !dto.transportOnly) throw new BadRequestException('الفندق المختار يُضاف إلى حجز نقل');
    const chosenStay = dto.stay ? await this.priceChosenStay(db, dto.stay, seated, { returnOnly: !!dto.returnOnly, family }) : null;

    // A fixed package with its trip back set: the package price covers both trips and the stay, so the two are booked together.
    const packageOutbound = !customPackage && seated[0].trip.package && seated[0].trip.packageReturnTripId ? seated[0].trip : null;
    const packageReturn = !!packageOutbound && seated.length === 2 && seated[1].trip.id === packageOutbound.packageReturnTripId;
    if (packageOutbound && !packageReturn) throw new BadRequestException('الباقة تشمل رحلة العودة، فاختر مقاعدك في رحلة العودة المحددة لها أيضًا');
    if (packageReturn && seated[0].seats.length !== seated[1].seats.length) throw new BadRequestException('اختر في رحلة العودة عدد المقاعد نفسه الذي في رحلة الذهاب');

    const listedLegs = seated.map(({ leg, trip, seats }, index) => {
      // A package charges its total for the group's size; an ordinary trip charges each seat.
      // One seat price for the quote and the booking alike; without flexible pricing it is the listed price.
      // Multi-city route: the seat is priced for its boarding city → destination pair, and each city stops selling on its own.
      const route = this.routePairOf(trip, leg);
      const pricing = seatPricing(trip.package ? trip : pricedForRoute(trip, route.boardingCity, route.dropOffCity));
      const seatsSubtotal = trip.package ? packageGroupTotal(trip.package, seats.length) : pricing.price * seats.length;
      const unitPrice = seats.length ? Math.round(seatsSubtotal / seats.length) : pricing.price;
      // A package's price takes its stay with it, so only an ordinary trip can be booked as transport alone.
      if ((dto.transportOnly || leg.withoutHousing) && trip.package) throw new BadRequestException('الباقة تُحجز كاملة، ولا يمكن حجز النقل منها وحده');
      // Its seat price already pays for the stay, so selling it as transport would charge for a room the customer never gets.
      if (dto.transportOnly && includesHousing(trip.bookingType) && trip.housingPriceMode === 'INCLUDED_IN_BASE') {
        throw new BadRequestException('السكن مشمول في سعر هذه الرحلة، ولا يمكن حجزها بدون سكن');
      }
      const stay = customStayLeg
        ? (index === 0 ? customStayLeg : null)
        : chosenStay
          ? (index === 0 ? chosenStay : null)
          : dto.transportOnly || (packageReturn && index === 1)
            ? null
            : this.priceStay(trip, leg, seats.length, family);
      const housingAmount = stay?.amount ?? 0;
      return { leg, trip, seats, unitPrice, pricing, stay, seatsSubtotal, housingAmount, subtotal: seatsSubtotal + housingAmount, roundShare: false, route };
    });
    // A round journey on ordinary trips costs the outbound's seat price once, which already covers coming back: the two
    // tickets share that price instead of adding the return's on top. Packages keep a price for each of their trips.
    const roundJourney =
      !customPackage &&
      listedLegs.length === 2 &&
      listedLegs.every((leg) => !leg.trip.package) &&
      listedLegs[0].trip.origin === listedLegs[1].trip.destination &&
      listedLegs[0].trip.destination === listedLegs[1].trip.origin;
    const outboundIndex = roundJourney && listedLegs[1].trip.departureTime < listedLegs[0].trip.departureTime ? 1 : 0;
    // A round trip on ordinary trips, with or without a stay, comes back on the trip linked to its outbound (D001 → R001).
    if (roundJourney) {
      const outboundTrip = listedLegs[outboundIndex].trip;
      if (!(await isLinkedReturn(db, outboundTrip, listedLegs[1 - outboundIndex].trip))) {
        throw new BadRequestException(`رحلة العودة في الذهاب والعودة هي الرحلة المرتبطة برحلة ${outboundTrip.tripCode} فقط`);
      }
      // On a multi-city route the way back drops the customer where they boarded, unless they picked another drop.
      const back = listedLegs[1 - outboundIndex];
      if (!back.leg.dropOffCity) back.route = this.routePairOf(back.trip, { ...back.leg, dropOffCity: listedLegs[outboundIndex].route.boardingCity });
    }
    // A package with its trip back costs the package total once, shared by its two tickets like a round journey's.
    const wayOf = listedLegs.map((_, idx) => ({ leg: idx === outboundIndex ? 'OUTBOUND' : 'RETURN' }));
    // What does not divide into whole riyals stays on the outbound, whichever leg the client listed first.
    const outboundFirst = <T>(values: T[]) => (outboundIndex === 1 ? [...values].reverse() : values);
    const spread = (total: number, amounts: number[]) => outboundFirst(spreadWhole(total, outboundFirst(amounts), outboundFirst(amounts)));
    const discounts = (discount: number, amounts: number[]) => outboundFirst(spreadDiscount(discount, outboundFirst(amounts)));
    const roundShares = roundJourney
      ? splitRoundOverLegs(listedLegs[outboundIndex].seatsSubtotal / Math.max(1, listedLegs[outboundIndex].seats.length), listedLegs[outboundIndex].seats.length, wayOf)
      : packageReturn
        ? splitRoundOverLegs(listedLegs[0].seatsSubtotal, 1, wayOf)
        : null;
    const legs = roundShares
      ? listedLegs.map((leg, idx) => {
          const seatsSubtotal = roundShares[idx];
          const unitPrice = leg.seats.length ? Math.round(seatsSubtotal / leg.seats.length) : leg.unitPrice;
          return { ...leg, seatsSubtotal, unitPrice, subtotal: seatsSubtotal + leg.housingAmount, roundShare: true };
        })
      : listedLegs;

    const subtotal = legs.reduce((sum, leg) => sum + leg.subtotal, 0);
    const seatCount = legs.reduce((sum, leg) => sum + leg.seats.length, 0);
    // Points, the wallet and vouchers bought with points pay for transport only, never the stay: this is each leg's ticket part.
    const legShares = legs.map((leg) =>
      transportShare({ subtotal: leg.subtotal / 100, housingAmount: leg.housingAmount / 100, seats: leg.seats.length, trip: leg.trip }),
    );
    const legTransport = legs.map((leg, idx) => Math.round(leg.subtotal * legShares[idx]));
    const transportSubtotal = legTransport.reduce((sum, amount) => sum + amount, 0);

    let coupon = dto.couponCode ? await this.resolveCoupon(db, userId, dto.couponCode) : null;
    let discount = 0;
    if (coupon) {
      const base = coupon.ownerUserId ? transportSubtotal : subtotal;
      discount =
        coupon.type === 'PERCENT'
          ? Math.round((base * Number(coupon.value)) / 100)
          : coupon.type === 'FIXED_TOTAL'
            ? toHalalas(coupon.value)
            : toHalalas(coupon.value) * seatCount;
      discount = Math.min(discount, base);
    }

    // A home banner the customer booked from: its reward or the coupon, whichever is worth more to them, never both.
    const program = await this.loyalty.getProgram(db);
    const bannerCheck = dto.bannerId ? await this.resolveBanner(db, userId, dto, seated.map((row) => row.trip!)) : null;
    let banner = bannerCheck?.banner ?? null;
    let bannerValue = banner ? this.bannerRewards.value(banner, subtotal, program) : null;
    let bannerReason = bannerCheck?.reason ?? null;
    let couponReplaced = false;
    if (banner && bannerValue) {
      if (coupon && discount >= bannerValue.worth) {
        banner = null;
        bannerValue = null;
        bannerReason = 'خصم الكوبون أفضل لك من هذا العرض، فطُبّق الكوبون';
      } else {
        couponReplaced = !!coupon;
        coupon = null;
        discount = bannerValue.discount;
      }
    }
    // A voucher bought with points is points spent, so like them it only comes off the tickets.
    const transportOnlyCoupon = !!coupon?.ownerUserId;
    const afterCoupon = subtotal - discount;

    const weights = legs.map((leg) => leg.subtotal);
    const legDiscounts = transportOnlyCoupon ? discounts(discount, legTransport) : discounts(discount, weights);
    // The ticket part each leg still owes once the coupon is off; an ordinary coupon comes off tickets and stay in proportion.
    // Whole riyals on the return, so what points take off it leaves it whole.
    const transportAfterCoupon = legTransport.map((amount, idx) => {
      const left = Math.max(0, amount - (transportOnlyCoupon ? legDiscounts[idx] : Math.round(legDiscounts[idx] * legShares[idx])));
      return idx === outboundIndex ? left : wholeRiyals(left);
    });

    const user = await db.user.findUniqueOrThrow({ where: { id: userId }, select: { walletBalance: true, walletTransportBalance: true, loyaltyPoints: true } });
    const redeemable = Math.min(afterCoupon, transportAfterCoupon.reduce((sum, amount) => sum + amount, 0));
    const redemption = this.loyalty.priceRedemption(program, user.loyaltyPoints, dto.pointsToRedeem ?? 0, redeemable);
    const total = afterCoupon - redemption.discount;

    const legPointDiscounts = discounts(redemption.discount, transportAfterCoupon);
    const legPoints = allocate(redemption.points, transportAfterCoupon);
    // What each leg still owes, split into its tickets (after the coupon and points) and the rest, which is its stay.
    const legOwed = legs.map((leg, idx) => Math.max(0, leg.subtotal - legDiscounts[idx] - legPointDiscounts[idx]));
    const ticketRoom = legs.map((_, idx) => Math.max(0, Math.min(transportAfterCoupon[idx] - legPointDiscounts[idx], legOwed[idx])));
    const stayRoom = legs.map((_, idx) => legOwed[idx] - ticketRoom[idx]);
    const sum = (values: number[]) => values.reduce((acc, value) => acc + value, 0);

    // Compensations and promotional credit pay for tickets only; ordinary money (refunds) pays for anything.
    // Tickets take transport-only credit first, so ordinary money is left for the stay.
    const walletBalance = toHalalas(user.walletBalance);
    const walletTransportBalance = Math.min(walletBalance, toHalalas(user.walletTransportBalance));
    const walletOrdinary = walletBalance - walletTransportBalance;
    const walletOnTickets = dto.useWallet ? Math.min(walletBalance, sum(ticketRoom)) : 0;
    const walletFromTransport = Math.min(walletTransportBalance, walletOnTickets);
    const walletOnStay = dto.useWallet ? Math.min(walletOrdinary - (walletOnTickets - walletFromTransport), sum(stayRoom)) : 0;
    const walletUsed = walletOnTickets + walletOnStay;
    const payable = total - walletUsed;

    const vatSetting = await db.setting.findUnique({ where: { key: 'vatRate' } });
    const vatRate = vatSetting ? Number(vatSetting.value) : DEFAULT_VAT_RATE;
    const vat = Math.round((total * vatRate) / (100 + vatRate));

    const ticketWallets = spread(walletOnTickets, ticketRoom);
    const stayWallets = spread(walletOnStay, stayRoom);
    const legWallets = legs.map((_, idx) => ticketWallets[idx] + stayWallets[idx]);
    const legWalletTransport = spread(walletFromTransport, ticketWallets);
    // Each leg's VAT is the part inside what it is really sold at.
    const legVats = allocate(vat, legOwed);

    const pricedLegs = legs.map((leg, idx) => ({
      ...leg,
      discount: legDiscounts[idx],
      pointsDiscount: legPointDiscounts[idx],
      points: legPoints[idx],
      wallet: legWallets[idx],
      walletTransport: legWalletTransport[idx],
      vat: legVats[idx],
      total: leg.subtotal - legDiscounts[idx] - legPointDiscounts[idx],
      payable: leg.subtotal - legDiscounts[idx] - legPointDiscounts[idx] - legWallets[idx],
    }));

    // Worked out once here, so the preview and the saved booking can never disagree.
    const plans = await Promise.all(pricedLegs.map((leg) => this.loyalty.earnPlan(db, userId, program, leg.trip, leg.seats.length)));
    // Points are earned on the tickets alone, so the hotel's part of each leg is left out, the same rule as crediting at payment.
    const willEarn = pricedLegs.reduce((sum, leg, idx) => {
      const share = transportShare({ subtotal: leg.subtotal / 100, housingAmount: leg.housingAmount / 100, seats: leg.seats.length, trip: leg.trip });
      // A leg's total is exactly what it brings in, online and from the wallet, so this is what payment will credit.
      return sum + earnedPoints(leg.total, share, plans[idx]);
    }, 0);

    const housing = pricedLegs.map((leg) => leg.stay?.details ?? null);

    return {
      coupon,
      banner,
      bannerValue,
      housing,
      customStay,
      chosenStay,
      skipsCustomStay,
      packageReturn,
      walletUsed,
      walletOnTickets,
      payable,
      pricedLegs,
      plans,
      pointsUsed: redemption.points,
      publicQuote: {
        legs: pricedLegs.map((leg, idx) => ({
          housing: housing[idx],
          tripId: leg.trip.id,
          tripCode: leg.trip.tripCode,
          origin: leg.route.boardingCity,
          destination: leg.route.dropOffCity,
          seats: leg.seats,
          pricePerSeat: toSar(leg.unitPrice),
          // The listed seat price before flexible pricing, so the app can show what moved it; equal to pricePerSeat when it is off.
          // A share of a round journey's price is not a flexible-pricing change, so it shows no listed price beside it.
          basePricePerSeat: leg.trip.package || leg.roundShare ? toSar(leg.unitPrice) : toSar(leg.pricing.base),
          roundJourney: leg.roundShare,
          // A package's seatsSubtotal is its total for the group's size, so the app shows it as such, not seats × price.
          isPackage: !!leg.trip.package,
          seatsSubtotal: toSar(leg.seatsSubtotal),
          housingAmount: toSar(leg.housingAmount),
          subtotal: toSar(leg.subtotal),
        })),
        seatCount,
        subtotal: toSar(subtotal),
        couponCode: coupon?.code ?? null,
        couponDiscount: coupon ? toSar(discount) : 0,
        // The banner the customer came from: what it gives this booking, or why it gives nothing.
        banner: dto.bannerId && (banner || bannerReason)
          ? {
              id: dto.bannerId,
              title: banner?.title ?? bannerCheck?.title ?? null,
              applied: !!banner,
              rewardType: banner?.rewardType ?? null,
              discount: toSar(bannerValue?.discount ?? 0),
              points: bannerValue?.points ?? 0,
              credit: toSar(bannerValue?.credit ?? 0),
              creditValidDays: banner?.creditValidDays ?? null,
              couponReplaced,
              reason: banner ? null : bannerReason,
            }
          : null,
        loyalty: {
          enabled: program.enabled,
          balance: user.loyaltyPoints,
          step: program.redeemPoints,
          stepValue: program.redeemValue,
          min: program.minRedeemPoints,
          maxPoints: redemption.maxPoints,
          pointsUsed: redemption.points,
          discount: toSar(redemption.discount),
          willEarn,
        },
        total: toSar(total),
        walletBalance: toSar(walletBalance),
        // Of the balance, what pays for transport only (compensations and promotional credit).
        walletTransportBalance: toSar(walletTransportBalance),
        walletUsed: toSar(walletUsed),
        payable: toSar(payable),
        vatRate,
        vatIncluded: toSar(vat),
        currency: 'SAR',
      },
    };
  }

  /**
   * The housing terms a hotel is sold on with these trips, the counter's rule: a trip already sold with this hotel, then a
   * trip with its own housing price, else the hotel's own rates charged on top of the seats. The period is the hotel's, as
   * the nights are chosen here rather than set by the trip.
   */
  private stayTerms(
    hotel: {
      id: string;
      bedPrice: Prisma.Decimal | null;
      privateRoomPrice: Prisma.Decimal | null;
      privateRoomCapacity: number | null;
      privateRoomPriceBasis: HousingTerms['privateRoomPriceBasis'];
      housingPricePeriod: HousingTerms['housingPricePeriod'];
    },
    trips: (HousingTerms & { hotelBookings: { hotelId: string }[] })[],
  ): HousingTerms {
    const tripTerms =
      trips.find((trip) => trip.hotelBookings.some((booking) => booking.hotelId === hotel.id)) ??
      trips.find((trip) => trip.housingPrice !== null || trip.privateRoomPrice !== null);
    if (tripTerms) {
      const { housingPrice, privateRoomPrice, privateRoomCapacity, housingPriceMode, privateRoomPriceBasis } = tripTerms;
      return { housingPrice, privateRoomPrice, privateRoomCapacity, housingPriceMode, privateRoomPriceBasis, housingPricePeriod: hotel.housingPricePeriod };
    }
    return hotelHousingTerms(hotel);
  }

  /**
   * The hotels a customer may add to a transport trip, the trip's own and its destination's first (on return only, the city
   * the trip leaves from, where the customer stays before it), with the rooms each can sell.
   */
  async stayHotels(tripId: string, { returnOnly = false } = {}) {
    const trip = await this.prisma.trip.findFirst({
      where: { id: tripId, tripStatus: 'PUBLISHED', channelApp: true },
      select: {
        origin: true,
        destination: true,
        housingPrice: true,
        privateRoomPrice: true,
        privateRoomCapacity: true,
        housingPriceMode: true,
        privateRoomPriceBasis: true,
        housingPricePeriod: true,
        hotelBookings: { where: { status: 'CONFIRMED' }, select: { hotelId: true } },
      },
    });
    if (!trip) throw new NotFoundException('الرحلة غير موجودة');
    const hotels = await this.prisma.hotel.findMany({ where: { isActive: true }, orderBy: { name: 'asc' }, select: CHOSEN_STAY_HOTEL_SELECT });
    const own = new Set(trip.hotelBookings.map((booking) => booking.hotelId));
    const destination = (returnOnly ? trip.origin : trip.destination).trim();
    return hotels
      .map((hotel) => {
        const terms = this.stayTerms(hotel, [trip]);
        return {
          ...publicStayHotel(hotel),
          options: roomOptionsOf(hotel).filter((room) => isRoomSellable(terms, room)),
          isTripHotel: own.has(hotel.id),
          inDestination: hotel.city.trim() === destination,
        };
      })
      .filter((hotel) => hotel.options.length > 0)
      .sort((a, b) => Number(b.isTripHotel) - Number(a.isTripHotel) || Number(b.inDestination) - Number(a.inDestination));
  }

  /**
   * A hotel the customer added to a transport booking. The nights are never the customer's to choose (only packages are):
   * on a round trip they are the days between the outbound and the linked return, neither travel day counted (out on the
   * 1st, back on the 5th: in on the 2nd, out on the 5th, 3 nights; back on the 2nd: one night, in on the 1st); one way, the trip's own nights from the day after it
   * leaves; on return only, the trip's own nights before the trip back, checking out on its day.
   */
  private async priceChosenStay(
    db: Prisma.TransactionClient,
    chosen: { hotelId: string; roomType: RoomType; nights?: number; privateRooms?: number },
    seated: { trip: HousingTerms & { package: unknown; departureTime: Date; hotelBookings: { hotelId: string }[]; accommodations: { nights: number | null }[] }; seats: string[] }[],
    { returnOnly = false, family = false } = {},
  ) {
    if (seated.some((row) => row.trip.package)) throw new BadRequestException('الباقة تشمل سكنها، فلا يُضاف لها فندق آخر');
    // The stay starts with the outbound, which the app sends first; a return leaving before it would put the stay in the wrong place.
    if (seated.length > 1 && seated[1].trip.departureTime < seated[0].trip.departureTime) throw new BadRequestException('أرسل رحلة الذهاب أولًا ثم رحلة العودة');
    const persons = seated[0].seats.length;
    const tripDay = new Date(`${riyadhDate(seated[0].trip.departureTime)}T00:00:00Z`);
    const DAY = 24 * 3_600_000;
    // Whatever nights an older app still sends are ignored.
    const picked = { hotelId: chosen.hotelId, roomType: chosen.roomType, privateRooms: chosen.privateRooms };
    let stay: { hotelId: string; roomType: RoomType; nights: number; privateRooms?: number };
    let checkIn: Date;
    if (seated[1] && !returnOnly) {
      const returnDay = new Date(`${riyadhDate(seated[1].trip.departureTime)}T00:00:00Z`);
      const between = Math.round((returnDay.getTime() - tripDay.getTime()) / DAY) - 1;
      // Back the next day (or the same day) leaves no night between the trips: one night from the departure day, as the counter does.
      stay = { ...picked, nights: Math.max(1, between) };
      checkIn = between < 1 ? tripDay : new Date(tripDay.getTime() + DAY);
    } else {
      const nights = Math.max(1, seated[0].trip.accommodations[0]?.nights ?? 1);
      stay = { ...picked, nights };
      checkIn = returnOnly ? new Date(tripDay.getTime() - nights * DAY) : new Date(tripDay.getTime() + DAY);
    }
    const checkInDay = checkIn.toISOString().slice(0, 10);
    const checkOut = returnOnly ? tripDay : new Date(checkIn.getTime() + stay.nights * DAY);
    if (returnOnly && checkInDay < riyadhDate(new Date())) throw new BadRequestException('ليالي سكن هذه الرحلة تبدأ قبل اليوم، فلا يُضاف لها سكن');
    const hotel = await db.hotel.findUnique({ where: { id: stay.hotelId }, select: { ...CHOSEN_STAY_HOTEL_SELECT, isActive: true } });
    if (!hotel?.isActive) throw new BadRequestException('الفندق غير موجود أو موقوف');
    const terms = this.stayTerms(hotel, seated.map((row) => row.trip));
    // A family takes the hotel's private room, as many as it needs unless it said otherwise.
    const sold = roomOptionsOf(hotel).filter((room) => isRoomSellable(terms, room));
    const asFamily = familyRooms(sold, stay.roomType, family).choice === 'PRIVATE' && stay.roomType !== 'PRIVATE';
    if (asFamily) stay = { ...stay, roomType: 'PRIVATE', privateRooms: privateRoomsNeeded(terms.privateRoomCapacity, persons) };
    if (!roomOptionsOf(hotel).includes(stay.roomType)) throw new BadRequestException('نوع السكن المختار غير متاح في هذا الفندق');
    if (!isRoomSellable(terms, stay.roomType)) throw new BadRequestException(`لا يوجد سعر لهذا النوع من السكن في ${hotel.name}`);
    const rooms = stay.roomType === 'PRIVATE' ? stay.privateRooms ?? 1 : 1;
    if (rooms > persons) throw new BadRequestException('عدد الغرف أكثر من عدد المسافرين');
    const amount = housingCharge(terms, stay.roomType, persons, stay.nights, rooms);
    return {
      hotelId: hotel.id,
      checkIn,
      checkOut,
      nights: stay.nights,
      amount,
      // Shaped like a trip's own stay, with the one room already picked, so every screen shows it the same way.
      details: {
        ...publicStayHotel(hotel),
        chosenStay: true,
        nights: stay.nights,
        checkIn: checkInDay,
        checkOut: checkOut.toISOString().slice(0, 10),
        options: [stay.roomType],
        choice: stay.roomType,
        optionAmounts: { [stay.roomType]: toSar(amount) },
        privateRoomCapacity: terms.privateRoomCapacity,
        privateRoomsNeeded: privateRoomsNeeded(terms.privateRoomCapacity, persons),
        privateRoomAmount: toSar(housingCharge(terms, 'PRIVATE', persons, stay.nights, 1)),
        privateRooms: rooms,
        canSkip: false,
        withoutHousing: false,
      },
    };
  }

  /** The hotel the customer reads about, the room types they can pick, and what each costs on this booking. */
  private priceStay(
    trip: HousingTerms & {
      bookingType: string;
      package: unknown;
      accommodations: { nights: number | null }[];
      hotelBookings: { hotel: { name: string; city: string; address: string | null; description: string | null; services: { service: PublicService }[]; offersSharedRoom: boolean; offersPrivateRoom: boolean } }[];
    },
    leg: { roomChoice?: RoomType; withoutHousing?: boolean; privateRooms?: number },
    seats: number,
    family = false,
  ) {
    if (!includesHousing(trip.bookingType)) return null;
    const hotel = trip.hotelBookings[0]?.hotel;
    // A package's price is all-inclusive, so its trips charge nothing more for housing.
    const charges = !trip.package;
    // The seat alone has a price only when housing is charged on top of it; a price that includes the stay has no part to take off.
    const canSkip = charges && trip.housingPriceMode === 'ADDED_TO_BASE';
    const skips = !!leg.withoutHousing;
    if (skips && !canSkip) throw new BadRequestException('السكن مشمول في سعر هذه الرحلة، ولا يمكن حجزها بدون سكن');
    if (skips && leg.roomChoice) throw new BadRequestException('اختر نوع الغرفة أو بدون سكن، لا الاثنين');
    if (!hotel) {
      // Transport alone owes nothing for a hotel, so it needs none.
      if (skips) return null;
      // Selling without a hotel here would leave out a price the customer owes.
      if (canSkip) throw new BadRequestException('لم يُحدد فندق هذه الرحلة بعد');
      return null;
    }
    const nights = trip.accommodations[0]?.nights ?? 1;
    // A family is offered only the private room, and a shared pick becomes private.
    const { options, choice: roomChoice } = familyRooms(roomOptionsOf(hotel).filter((room) => !charges || isRoomSellable(trip, room)), leg.roomChoice, family);
    if (roomChoice && !options.includes(roomChoice)) throw new BadRequestException('نوع الغرفة المختار غير متاح في هذا الفندق');
    // With no housing left out, a hotel with one room type picks it; leaving the stay out picks none.
    const choice = skips ? null : roomChoice ?? (options.length === 1 ? options[0] : null);
    // A group larger than a private room may take more rooms; each costs the hotel's price for one room.
    if ((leg.privateRooms ?? 1) > seats) throw new BadRequestException('عدد الغرف أكثر من عدد المسافرين');
    const rooms = choice === 'PRIVATE' ? leg.privateRooms ?? 1 : 1;
    const chargeFor = (room: RoomType, count = rooms) => (charges ? housingCharge(trip, room, seats, nights, count) : 0);
    const { offersSharedRoom, offersPrivateRoom, ...place } = withHotelServices(hotel);
    return {
      amount: choice ? chargeFor(choice) : 0,
      details: {
        ...place,
        options,
        choice,
        optionAmounts: Object.fromEntries(options.map((room) => [room, toSar(chargeFor(room))])),
        // The app tells a group larger than one private room so, and offers the rooms they need at one room's price each.
        privateRoomCapacity: trip.privateRoomCapacity,
        privateRoomsNeeded: privateRoomsNeeded(trip.privateRoomCapacity, seats),
        privateRoomAmount: toSar(chargeFor('PRIVATE', 1)),
        privateRooms: rooms,
        // Whether the app may offer the stay as optional, and whether the customer left it out.
        canSkip,
        withoutHousing: skips,
      },
    };
  }

  private async resolveCoupon(db: Prisma.TransactionClient, userId: string, code: string) {
    const coupon = await db.coupon.findUnique({ where: { code: code.trim().toUpperCase() } });
    const now = new Date();
    const invalid = new BadRequestException('كوبون غير صالح');
    if (!coupon || !coupon.isActive) throw invalid;
    // A voucher bought with points belongs to one customer; to anyone else the code does not exist.
    if (coupon.ownerUserId && coupon.ownerUserId !== userId) throw invalid;
    if (coupon.validFrom && coupon.validFrom > now) throw invalid;
    if (coupon.validUntil && coupon.validUntil < now) throw new BadRequestException('انتهت صلاحية الكوبون');
    if (coupon.maxUses !== null && coupon.usedCount >= coupon.maxUses) {
      throw new BadRequestException('تم استنفاد هذا الكوبون');
    }
    if (coupon.perUserLimit !== null) {
      const used = await db.booking.findMany({
        where: { userId, couponId: coupon.id, status: { not: 'CANCELLED' } },
        distinct: ['groupReference'],
        select: { id: true },
      });
      if (used.length >= coupon.perUserLimit) {
        throw new BadRequestException('لقد استخدمت هذا الكوبون من قبل');
      }
    }
    return coupon;
  }

  private async findGroupByKey(userId: string, idempotencyKey: string) {
    const first = await this.prisma.booking.findUnique({ where: { idempotencyKey: `${userId}:${idempotencyKey}:0` } });
    return first ? this.getGroup(first.groupReference) : null;
  }

  private async getGroup(groupReference: string) {
    const bookings = await this.prisma.booking.findMany({
      where: { groupReference },
      include: BOOKING_INCLUDE,
      orderBy: { createdAt: 'asc' },
    });
    // A round trip's return rides on the same booking, so the confirmation can list it beside the outbound.
    const withReturn = await Promise.all(bookings.map(async (booking) => ({ ...toCustomerBooking(booking), returnRide: await returnRideOf(this.prisma, booking) })));
    return { groupReference, bookings: withReturn };
  }

  private normalizePassengerPhone(phone?: string) {
    return phone?.trim() ? normalizeSaudiPhone(phone) : null;
  }

  async createBooking(userId: string, dto: CreateBookingDto, idempotencyKey?: string) {
    if (idempotencyKey) {
      const existing = await this.findGroupByKey(userId, idempotencyKey);
      if (existing) return existing;
    }
    await this.appSettings.assertBookingsOpen();

    for (const leg of dto.legs) {
      if (leg.seats.length !== dto.passengers.length) {
        throw new BadRequestException('عدد المسافرين يجب أن يساوي عدد المقاعد');
      }
    }
    const passengers = dto.passengers.map((p) => ({
      fullName: p.fullName.trim(),
      phone: this.normalizePassengerPhone(p.phone),
      gender: p.gender ?? null,
      nationality: p.nationality ?? null,
    }));
    // A traveller booking alone with no gender or nationality entered is taken to be the account holder.
    if (passengers.length === 1 && (!passengers[0].gender || !passengers[0].nationality)) {
      const account = await this.prisma.user.findUnique({ where: { id: userId }, select: { gender: true, nationality: true } });
      passengers[0].gender ??= account?.gender ?? null;
      passengers[0].nationality ??= account?.nationality ?? null;
    }
    const genders = passengers.map((passenger) => passenger.gender);
    // A woman in the booking makes it a family one and men alone an individuals one; the section picked is checked against that.
    const category = dto.category ?? categoryForGenders(genders) ?? 'FAMILY';
    const ticketSecret = this.config.getOrThrow<string>('TICKET_SIGNING_SECRET');

    try {
      const groupReference = await this.prisma.$transaction(
        async (tx) => {
          // One booking per customer at a time, or simultaneous requests would each count no earlier use of a coupon limited per customer.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`booking:${userId}`}))`;
          // Taken before the quote checks the trip, so a booking waiting on a trip being cancelled sees the cancellation instead of confirming onto it.
          await lockTripsWithLinked(tx, dto.legs.map((leg) => leg.tripId));
          // Priced for the travellers' own section, so a family is charged the private room it is given.
          const quote = await this.computeQuote(tx, userId, { ...dto, category });
          if (quote.housing.some((stay) => stay && !stay.choice && !stay.withoutHousing)) throw new BadRequestException('اختر نوع الغرفة أو بدون سكن');
          // Which rows are sold as transport alone: all of them when the customer asked for transport or left a built package's stay
          // out, otherwise each trip whose hotel they left out. The kind tells the rooming sheet and the crew there is no stay.
          const asTransport = quote.pricedLegs.map(
            (leg) => quote.skipsCustomStay || (!quote.customStay && !quote.chosenStay && (!!dto.transportOnly || !!leg.leg.withoutHousing)),
          );
          // The direction the customer bought, the same on every row of the journey, as the counter records it: it also decides
          // whether a passenger of a round trip rides back on its reverse (ذهاب فقط does not).
          const journeyKind = (stay: boolean) =>
            quote.pricedLegs.length > 1
              ? stay ? ('PACKAGE_ROUND_STAY' as const) : ('TRANSPORT_ROUND' as const)
              : dto.returnOnly
                ? stay ? ('PACKAGE_STAY_RETURN' as const) : ('TRANSPORT_RETURN' as const)
                : stay ? ('PACKAGE_OUTBOUND_STAY' as const) : ('TRANSPORT_OUTBOUND' as const);
          // A package trip bought from its own listing is the whole package, so its rows keep no kind.
          const rowKind = (legIndex: number, hasStay: boolean, isPackage: boolean) =>
            quote.customStay || quote.packageReturn ? ('PACKAGE_ROUND_STAY' as const) : asTransport[legIndex] ? journeyKind(false) : quote.chosenStay ? journeyKind(true) : isPackage ? null : journeyKind(hasStay);

          // Until the gateway ships, anything left to pay can only go through in explicit simulated mode.
          const simulated = this.config.get('PAYMENT_MODE') === 'simulated';
          if (quote.payable > 0 && !simulated) {
            throw new ServiceUnavailableException('الدفع الإلكتروني غير متاح حاليًا');
          }

          const group = `GRP-${randomCode(10)}`;
          const now = new Date();
          const created: { id: string; reference: string }[] = [];
          // The seats each leg of this journey took, so its return leg does not count its own outbound's seats as taken.
          const journeySeats = new Map<string, string[]>();

          for (const [legIndex, leg] of quote.pricedLegs.entries()) {
            await this.assertSeatRules(leg.trip, leg.seats, category, genders);
            await this.assertSoloWomanRule(tx, leg.trip, leg.seats.map((seat, index) => ({ seat, gender: genders[index] ?? null })), genders.length);

            // Named before taking them, so the app can mark the ones someone else has on this trip's seat map.
            const refused = await seatsNotFree(tx, leg.trip.id, leg.seats, holdAvailableTo(userId, now));
            if (refused.length > 0) throw seatsTakenError(leg.trip.id, refused);
            const claimed = await tx.seat.updateMany({
              where: { tripId: leg.trip.id, seatNumber: { in: leg.seats }, ...holdAvailableTo(userId, now) },
              data: { isBooked: true, heldByUserId: null, heldUntil: null },
            });
            if (claimed.count !== leg.seats.length) throw seatsTakenError(leg.trip.id, leg.seats);
            // Passengers a counter booked without a seat hold places too, so the count is checked and not only the plan.
            await takeTripCapacity(tx, leg.trip.id, leg.trip.tripCode, leg.seats.length);
            // Stored on the booking, so every screen reads what was bought here rather than what the trip offers.
            const hasStay = !asTransport[legIndex] && (!!quote.customStay || !!quote.housing[legIndex]?.choice);
            const kind = rowKind(legIndex, hasStay, !!leg.trip.package);
            await takeLinkedSeats(tx, leg.trip.id, leg.seats, holdAvailableTo(userId, now), { returnsOnOtherLeg: quote.pricedLegs.length > 1, ridesBack: ridesBack(kind), journeySeats });
            journeySeats.set(leg.trip.id, leg.seats);

            const boardingPoint = await this.resolveBoardingPoint(tx, leg.leg, leg.trip.id);
            // Under way, the bus picks the customer up only at a point ahead of it, so one must be chosen (the quote checked it is ahead).
            if (!boardingPoint && hasSetOff(leg.trip, now.getTime())) throw new BadRequestException('اختر نقطة تجمع أمام الحافلة');
            // The same numbering as a branch's bookings; the plain client, so the counter is not held while this one saves.
            const bookingReference = await nextBookingNumber(this.prisma);
            const paidOnline = leg.payable > 0;

            const booking = await tx.booking.create({
              data: {
                bookingReference,
                groupReference: group,
                userId,
                tripId: leg.trip.id,
                // Sold in the app, not by a branch: the trip's own city sells it, so no city owes another for it.
                sellingCityId: leg.trip.ownerCityId,
                status: 'CONFIRMED',
                category,
                roomChoice: quote.housing[legIndex]?.choice ?? null,
                privateRooms: quote.housing[legIndex]?.choice === 'PRIVATE' ? quote.housing[legIndex]?.privateRooms ?? 1 : 1,
                serviceType: bookingServiceTypeFor(leg.trip.bookingType, hasStay, includesVisits(leg.trip.bookingType)),
                // Sold as a fixed package: its outbound and its return both carry it.
                packageId: quote.pricedLegs[0].trip.package ? quote.pricedLegs[0].trip.packageId : null,
                // An ordinary trip bought with its own stay or none: the direction bought, so a ذهاب فقط does not ride back.
                ...(kind && { kind, leg: legIndex === 0 && !dto.returnOnly ? ('OUTBOUND' as const) : ('RETURN' as const) }),
                // The customer's own package: both legs carry it, and the stay sits on the outbound like a branch's journey.
                ...(quote.customStay && {
                  kind: 'PACKAGE_ROUND_STAY' as const,
                  leg: legIndex === 0 ? ('OUTBOUND' as const) : ('RETURN' as const),
                  // A package built on a hotel has no row of its own: the booking keeps the hotel and the dates.
                  customPackageId: isHotelPackageId(dto.customPackageId) ? null : dto.customPackageId,
                  ...(legIndex === 0 && {
                    stayHotelId: quote.customStay.hotelId,
                    stayCheckIn: quote.customStay.checkIn,
                    stayCheckOut: quote.customStay.checkOut,
                    stayNights: quote.customStay.nights,
                  }),
                }),
                // Transport with a hotel the customer picked: recorded as the counter records it, the stay on the outbound.
                ...(quote.chosenStay && {
                  kind: quote.pricedLegs.length > 1 ? ('PACKAGE_ROUND_STAY' as const) : dto.returnOnly ? ('PACKAGE_STAY_RETURN' as const) : ('PACKAGE_OUTBOUND_STAY' as const),
                  leg: legIndex === 0 && !dto.returnOnly ? ('OUTBOUND' as const) : ('RETURN' as const),
                  ...(legIndex === 0 && {
                    stayHotelId: quote.chosenStay.hotelId,
                    stayCheckIn: quote.chosenStay.checkIn,
                    stayCheckOut: quote.chosenStay.checkOut,
                    stayNights: quote.chosenStay.nights,
                  }),
                }),
                // Named as transport, so the rooming sheet and the crew know this booking has no stay even on a trip with a hotel.
                ...(asTransport[legIndex] && {
                  kind: journeyKind(false),
                  leg: legIndex === 0 ? ('OUTBOUND' as const) : ('RETURN' as const),
                }),
                housingAmount: toSar(leg.housingAmount),
                subtotal: toSar(leg.subtotal),
                discountAmount: toSar(leg.discount),
                pointsRedeemed: leg.points,
                pointsDiscount: toSar(leg.pointsDiscount),
                loyaltyPlan: quote.plans[legIndex] as unknown as Prisma.InputJsonValue,
                walletAmount: toSar(leg.wallet),
                vatAmount: toSar(leg.vat),
                totalPrice: toSar(leg.total),
                // The seat price as charged now, so a later change of rules or occupancy never rewrites what was sold.
                // A round journey's leg sold its share of the one price, so that share is its seat price.
                ...(!leg.trip.package &&
                  (leg.roundShare
                    ? { seatPrice: toSar(leg.unitPrice), seatBasePrice: toSar(leg.unitPrice) }
                    : { seatPrice: toSar(leg.pricing.price), seatBasePrice: toSar(leg.pricing.base) })),
                couponId: quote.coupon?.id,
                bannerId: quote.banner?.id,
                boardingPointId: boardingPoint?.id,
                boardingPointName: boardingPoint?.name,
                boardingPointTime: boardingPoint?.time,
                ...this.routeFields(leg.trip, leg.route),
                idempotencyKey: idempotencyKey ? `${userId}:${idempotencyKey}:${legIndex}` : undefined,
                passengers: {
                  create: passengers.map((p, idx) => ({ ...p, position: idx, seatNumber: leg.seats[idx] })),
                },
                payment: {
                  create: {
                    amount: toSar(leg.payable),
                    walletAmount: toSar(leg.wallet),
                    walletTransportAmount: toSar(leg.walletTransport),
                    currency: 'SAR',
                    method: paidOnline ? dto.paymentMethod ?? 'mada' : 'wallet_balance',
                    status: paidOnline ? 'SIMULATED' : 'COMPLETED',
                  },
                },
              },
              include: { passengers: true },
            });
            if (paidOnline) await this.ledger.charge(tx, { bookingId: booking.id, amount: toSar(leg.payable), method: dto.paymentMethod ?? 'mada', simulated });

            for (const passenger of booking.passengers) {
              const ticketNumber = `TKT-${randomCode(10)}`;
              await tx.ticket.create({
                data: {
                  bookingId: booking.id,
                  passengerId: passenger.id,
                  ticketNumber,
                  signedToken: signTicketToken(
                    { ticketNumber, tripId: leg.trip.id, seat: passenger.seatNumber },
                    ticketSecret,
                  ),
                },
              });
            }
            created.push({ id: booking.id, reference: bookingReference });
          }

          if (quote.coupon) {
            const redeemed = await tx.coupon.updateMany({
              where: {
                id: quote.coupon.id,
                ...(quote.coupon.maxUses !== null && { usedCount: { lt: quote.coupon.maxUses } }),
              },
              data: { usedCount: { increment: 1 } },
            });
            if (redeemed.count === 0) throw new BadRequestException('تم استنفاد هذا الكوبون');
          }
          if (quote.pointsUsed > 0) {
            await this.loyalty.spend(tx, {
              userId,
              points: quote.pointsUsed,
              type: 'REDEEMED',
              description: `استبدال بخصم • ${created.map((b) => b.reference).join(' و ')}`,
              bookingId: created[0].id,
              uniqueKey: `redeem:${group}`,
            });
          }
          if (quote.walletUsed > 0) {
            await this.wallet.apply(tx, {
              userId,
              amount: -toSar(quote.walletUsed),
              // Only the tickets' part may come from transport-only credit; the stay is paid from ordinary money.
              transportAmount: toSar(quote.walletOnTickets),
              type: 'DEBIT_SPENT',
              description: `خصم حجز ${created.map((b) => b.reference).join(' و ')}`,
              bookingId: created[0].id,
            });
          }
          // Paid at checkout, so the banner's use is counted and its points or credit given now; a cancellation takes them back.
          if (quote.banner && quote.bannerValue) {
            await this.bannerRewards.grant(tx, quote.banner, { id: created[0].id, userId, bookingReference: created[0].reference, groupReference: group }, quote.bannerValue);
          }
          // A customer who was waiting for these trips has their place in the queue closed: the seats are theirs now.
          await this.waitlist.markBooked(tx, userId, quote.pricedLegs.map((leg) => leg.trip.id));
          await this.notifications.toBookingOwners(tx, 'BOOKING_CONFIRMED', created.map((booking) => booking.id));
          for (const booking of created) {
            await this.notifications.toStaffAboutBooking(tx, 'STAFF_NEW_BOOKING', ['bookings.view'], booking.id, { exceptUserId: userId });
          }
          // Paid in full at checkout, online or from the wallet, so the points are credited now rather than after the trip.
          for (const booking of created) await this.loyalty.creditPaidBooking(tx, booking.id);
          // Last, so a failure earlier in the booking does not burn an invoice number.
          for (const booking of created) await this.invoices.ensure(tx, booking.id);
          return group;
        },
        { timeout: 30_000 },
      );
      return this.getGroup(groupReference);
    } catch (err) {
      // A concurrent retry with the same key won the race; hand back its result instead of an error.
      if (idempotencyKey && err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const existing = await this.findGroupByKey(userId, idempotencyKey);
        if (existing) return existing;
      }
      throw err;
    }
  }

  /** The banner of a booking started from one, when it may reward this booking; otherwise why not. */
  private async resolveBanner(db: Prisma.TransactionClient, userId: string, dto: QuoteDto, trips: BannerBookingTrip[]) {
    const banner = await db.homeBanner.findUnique({ where: { id: dto.bannerId! } });
    if (!banner || banner.rewardType === 'NONE') return { banner: null, reason: null, title: banner?.title ?? null };
    const reason =
      (await this.bannerRewards.eligibility(db, userId, banner)) ??
      (this.bannerRewards.matchesTarget(banner, { trips, customPackageId: dto.customPackageId, transportOnly: dto.transportOnly }) ? null : 'هذا العرض لا يشمل هذا الحجز');
    return reason ? { banner: null, reason, title: banner.title } : { banner, reason: null, title: banner.title };
  }

  /**
   * A leg's boarding city (its gathering point's city, or the trip's origin) and destination on a multi-city route, checked
   * against the route; a city past its «إيقاف البيع قبل الوصول» is refused.
   */
  private routePairOf(trip: RouteTrip & { boardingPoints?: { id: string; area?: string | null }[] }, leg: Pick<BookingLegDto, 'boardingPointId' | 'dropOffCity'>) {
    const point = leg.boardingPointId ? trip.boardingPoints?.find((row) => row.id === leg.boardingPointId) : undefined;
    const pair = resolveRoutePair(trip, boardingCityOfPoint(trip, point), leg.dropOffCity);
    if (citySaleStopped(trip, pair.boardingCity)) throw new BadRequestException(`توقف البيع من ${pair.boardingCity} لاقتراب موعد انطلاق الحافلة منها`);
    return pair;
  }

  /** The trip priced for a searched pair, by city names; a city the route does not serve leaves the base price. */
  private pairPriced<T extends RouteTrip>(trip: T, pair: { from?: string; to?: string }) {
    return pricedForRoute(trip, matchBoardingCity(trip, pair.from), matchDestination(trip, pair.to));
  }

  /** What a booking keeps of its pair: only on a multi-city route, where it decides the price, the drop and the reports. */
  private routeFields(trip: RouteTrip, route: { boardingCity: string; dropOffCity: string }) {
    return isMultiCity(trip) ? { boardingCity: route.boardingCity, dropOffCity: route.dropOffCity } : {};
  }

  private async resolveBoardingPoint(tx: Prisma.TransactionClient, leg: BookingLegDto, tripId: string) {
    if (!leg.boardingPointId) return null;
    const point = await tx.boardingPoint.findFirst({ where: { id: leg.boardingPointId, tripId } });
    if (!point) throw new BadRequestException('نقطة الصعود لا تخص هذه الرحلة');
    return point;
  }

  async getMyBookings(userId: string) {
    const [bookings, closesAfterHours] = await Promise.all([
      this.prisma.booking.findMany({
        // Staff can hide a booking from this list without touching it.
        where: { userId, appHidden: false },
        include: BOOKING_INCLUDE,
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
      this.appSettings.number('trackingClosesAfterHours'),
    ]);
    const boarding = await boardingOfBookings(this.prisma, bookings);
    return bookings.map((booking) => ({ ...toCustomerBooking(booking), tripDayOpen: this.isTripDayOpen(booking, closesAfterHours), boarding: boarding.get(booking.id) ?? null }));
  }

  /** The server decides, so a phone with the wrong date cannot hide or open the trip page. */
  private isTripDayOpen(booking: { status: string; trip: { departureTime: Date; arrivalTime: Date; tripStatus: string; liveStatus: string } }, closesAfterHours: number) {
    return tripDayWindow({ ...booking.trip, bookingStatus: booking.status }, closesAfterHours).isOpen;
  }

  /**
   * The names of whoever shares each passenger's hotel room, from this booking or another. Names only: another
   * booking's ids and details never reach this customer. (The room card's back adds each roommate's phone, at the
   * client's request: RoomCardsService.forBooking.)
   */
  private async roommatesOf(bookingId: string) {
    const housed = await this.prisma.bookingPassenger.findMany({
      where: { bookingId, hotelRoomId: { not: null } },
      select: {
        id: true,
        hotelRoom: {
          select: {
            occupants: {
              where: { booking: { status: { in: ['CONFIRMED', 'BOARDED', 'PENDING_CANCELLATION_REVIEW'] } } },
              orderBy: { fullName: 'asc' },
              select: { id: true, fullName: true },
            },
          },
        },
      },
    });
    return new Map(housed.map((p) => [p.id, (p.hotelRoom?.occupants ?? []).filter((o) => o.id !== p.id).map((o) => o.fullName)]));
  }

  /**
   * The customer's own booking, or a booking in the staff member's reach: canViewAll for every booking, or their bookings
   * scope (permission-scope.util: own branch, or their cities' at «مدينته»).
   */
  async getBookingById(userId: string, bookingId: string, canViewAll: boolean, canViewBranch: boolean | PermissionScope = false) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: { ...BOOKING_INCLUDE, user: SAFE_USER_SELECT },
    });

    if (!booking) throw new NotFoundException('Booking not found');

    if (!canViewAll && booking.userId !== userId && typeof canViewBranch === 'object') {
      const owner = booking.branchId ? null : await this.prisma.trip.findUnique({ where: { id: booking.tripId }, select: { ownerCityId: true } });
      const reached = { branchId: booking.branchId, sellingCityId: booking.sellingCityId, trip: owner, source: booking.source, marketerId: booking.marketerId };
      if (!bookingInScope(canViewBranch, reached)) throw new ForbiddenException('Access denied to this booking');
    } else if (!canViewAll && booking.userId !== userId) {
      const me = canViewBranch ? await this.prisma.user.findUnique({ where: { id: userId }, select: { branchId: true } }) : null;
      if (!me?.branchId || me.branchId !== booking.branchId) throw new ForbiddenException('Access denied to this booking');
    }

    const events = await this.prisma.bookingEvent.findMany({
      where: { bookingId, action: { in: CUSTOMER_UPDATE_ACTIONS } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, action: true, before: true, after: true, createdAt: true, actorName: true },
    });
    // The crew member who checked a ticket is shown on the customer's used-ticket screen.
    const boardedBy = new Map(
      events
        .filter((e) => e.action === 'BOARDED')
        .map((e) => [(e.after as { ticketNumber?: string } | null)?.ticketNumber, e.actorName] as const),
    );
    const updates = events.flatMap((event) => {
      const message = describeForCustomer(event.action, event.before ?? {}, event.after ?? {});
      return message ? [{ id: event.id, type: event.action, message, at: event.createdAt }] : [];
    });

    const cancellationEstimate = booking.userId === userId ? await this.cancellationEstimate(booking) : null;
    const roommates = await this.roommatesOf(booking.id);
    const withBoarding = booking.passengers.map(withoutPlaceholderRoom).map((p) => ({
      ...p,
      boardedByName: p.ticket?.isBoarded ? boardedBy.get(p.ticket.ticketNumber) ?? null : null,
      roommates: roommates.get(p.id) ?? [],
    }));
    const tripDayOpen = this.isTripDayOpen(booking, await this.appSettings.number('trackingClosesAfterHours'));
    const returnRide = await returnRideOf(this.prisma, booking);
    const boarding = (await boardingOfBookings(this.prisma, [booking])).get(booking.id) ?? null;
    // Where the boarding point is, so the ticket can open directions to it. The point may have been removed since.
    const boardingPlace = booking.boardingPointId
      ? await this.prisma.boardingPoint.findUnique({ where: { id: booking.boardingPointId }, select: { address: true, lat: true, lng: true } })
      : null;
    // The other trips booked with this one, as the outbound and return of a round journey or a built package, so the
    // ticket can open the other leg's tickets. Only the same customer's bookings, with what the button needs.
    const linkedLegs = booking.groupReference
      ? await this.prisma.booking.findMany({
          where: { groupReference: booking.groupReference, userId: booking.userId, id: { not: booking.id } },
          orderBy: { trip: { departureTime: 'asc' } },
          select: { id: true, bookingReference: true, leg: true, status: true, trip: { select: { origin: true, destination: true, departureTime: true } } },
        })
      : [];
    if (booking.userId === userId) {
      // Each housed passenger's room card, drawn by the app from the design staff made for the hotel.
      const roomCards = await this.roomCards.forBooking({ ...booking, passengers: withBoarding });
      return { ...toCustomerBooking(booking), passengers: withBoarding.map((p) => withCustomerReason(p, booking)), updates, cancellationEstimate, tripDayOpen, returnRide, boarding, boardingPlace, linkedLegs, roomCards };
    }
    // Staff read bookings but do not need the token a passenger scans to board.
    return {
      ...booking,
      updates,
      tripDayOpen,
      returnRide,
      boarding,
      linkedLegs,
      passengers: withBoarding.map((p) => ({ ...p, ticket: p.ticket && { ...p.ticket, signedToken: undefined } })),
    };
  }

  /** What the current policy would give back if the customer asked today; the reviewer still decides. */
  private async cancellationEstimate(booking: { id: string; status: string; payment: { amount: Prisma.Decimal; walletAmount: Prisma.Decimal; status: string } | null; trip: { departureTime: Date } }) {
    if (booking.status !== 'CONFIRMED') return null;
    const setting = await this.prisma.setting.findUnique({ where: { key: 'cancellationRules' } });
    const rule = applicableRule(parseCancellationRules(setting?.value), daysUntil(booking.trip.departureTime, new Date()));
    if (!rule) return null;
    const collections = await this.prisma.bookingCollection.findMany({ where: { bookingId: booking.id }, select: { amount: true } });
    const { received, wallet } = paymentFigures(booking.payment, collections);
    const paid = Math.max(0, received + wallet - (await cancelledTicketsTake(this.prisma, booking.id)));
    return { percent: rule.percent, amount: toSar(percentRefund(paid, rule.percent)) };
  }

  async requestCancellation(userId: string, bookingId: string, reason?: string) {
    return this.prisma.$transaction(async (tx) => {
      await this.events.lock(tx, bookingId);
      const booking = await tx.booking.findUnique({ where: { id: bookingId }, include: { trip: true } });
      if (!booking || booking.userId !== userId) throw new NotFoundException('Booking not found');
      if (booking.status !== 'CONFIRMED') throw new BadRequestException('لا يمكن طلب إلغاء هذا الحجز في حالته الحالية');
      if (booking.trip.departureTime <= new Date()) throw new BadRequestException('انطلقت الرحلة ولا يمكن طلب الإلغاء');

      await this.events.record(tx, { bookingId, action: 'CANCELLATION_REQUESTED', actorId: userId, reason });
      await this.notifications.toBookingOwners(tx, 'CANCELLATION_REQUESTED', [bookingId]);
      await this.notifications.toStaffAboutBooking(tx, 'STAFF_CANCELLATION_REQUEST', ['cancellations.review', 'cancellations.approve'], bookingId, {
        exceptUserId: userId,
        extra: { cancelReason: reason },
      });
      return toCustomerBooking(await tx.booking.update({
        where: { id: bookingId },
        data: { status: 'PENDING_CANCELLATION_REVIEW', cancelReason: reason, cancelRequestedAt: new Date() },
        include: BOOKING_INCLUDE,
      }));
    }, CANCELLATION_TX_OPTIONS);
  }

  async reviewCancellation(actor: { userId: string; role: string; permissions: string[] }, bookingId: string, dto: ReviewCancellationDto, ip?: string) {
    // A refund is a financial decision, so reviewers without this permission may only send the booking back to confirmed.
    if (dto.approve && !actor.permissions.includes('cancellations.approve')) {
      throw new ForbiddenException('ليست لديك صلاحية قبول الإلغاء والاسترداد');
    }
    return this.prisma.$transaction(async (tx) => {
      // Trip first, then booking: the order trip-wide actions use, so the two cannot deadlock.
      await lockBookingWithTrip(tx, bookingId);
      const booking = await tx.booking.findUnique({ where: { id: bookingId } });
      if (!booking) throw new NotFoundException('Booking not found');
      if (booking.status !== 'PENDING_CANCELLATION_REVIEW') {
        throw new ConflictException('لا يوجد طلب إلغاء قيد المراجعة لهذا الحجز');
      }

      if (dto.approve) {
        return this.cancellation.cancel(tx, bookingId, {
          refundAmount: await this.decideRefund(tx, actor, bookingId, dto.refundAmount),
          refundDestination: dto.refundDestination,
          customerNote: dto.note,
          reviewedById: actor.userId,
          note: dto.note,
          ip,
        });
      }
      await this.events.record(tx, {
        bookingId,
        action: 'CANCELLATION_REJECTED',
        actorId: actor.userId,
        reason: dto.note,
        before: { status: booking.status },
        after: { status: 'CONFIRMED' },
        ip,
      });
      await this.notifications.toBookingOwners(tx, 'CANCELLATION_REJECTED', [bookingId], { reviewNote: dto.note });
      return tx.booking.update({
        where: { id: bookingId },
        data: { status: 'CONFIRMED', cancelReviewedById: actor.userId, cancelReviewedAt: new Date(), cancelReviewNote: dto.note, cancelCustomerNote: dto.note },
      });
    }, CANCELLATION_TX_OPTIONS);
  }

  async adminCancel(actor: { userId: string; permissions: string[] }, bookingId: string, dto: { refundAmount?: number; refundMethod?: RefundDestination; note: string }, ip?: string) {
    return this.prisma.$transaction(async (tx) => {
      // Trip first, then booking: the order trip-wide actions use, so the two cannot deadlock.
      await lockBookingWithTrip(tx, bookingId);
      const refundAmount = await this.decideRefund(tx, actor, bookingId, dto.refundAmount);
      // What came from the wallet goes back to it now. With ORIGINAL the card and branch-cash parts wait as pending refunds for
      // staff with refunds.execute to carry out; otherwise («WALLET», as older screens send) they are held for the customer.
      return this.cancellation.cancel(tx, bookingId, { refundAmount, refundDestination: dto.refundMethod ?? 'WALLET', reviewedById: actor.userId, note: dto.note, ip });
    }, CANCELLATION_TX_OPTIONS);
  }

  /** Cancels one passenger's ticket from the panel, under the same refund policy and permissions as cancelling a booking. */
  async adminCancelTicket(actor: { userId: string; permissions: string[] }, bookingId: string, passengerId: string, dto: { refundAmount?: number; refundMethod?: RefundDestination; note: string }, ip?: string) {
    return this.prisma.$transaction(async (tx) => {
      await lockBookingWithTrip(tx, bookingId);
      const passenger = await tx.bookingPassenger.findFirst({ where: { id: passengerId, bookingId }, select: { id: true } });
      if (!passenger) throw new NotFoundException('التذكرة غير موجودة في هذا الحجز');
      const refundAmount = await this.decideTicketRefund(tx, actor, bookingId, dto.refundAmount);
      return this.cancellation.cancelTicket(tx, bookingId, passengerId, { refundAmount, refundDestination: dto.refundMethod ?? 'WALLET', reviewedById: actor.userId, note: dto.note, ip });
    }, CANCELLATION_TX_OPTIONS);
  }

  /** What cancelling this ticket now would move, for the panel's dialog. Amounts in SAR. */
  async ticketCancelEstimate(bookingId: string, passengerId: string) {
    const passenger = await this.prisma.bookingPassenger.findFirst({ where: { id: passengerId, bookingId }, select: { cancelled: true } });
    if (!passenger) throw new NotFoundException('التذكرة غير موجودة في هذا الحجز');
    const figures = await ticketCancelFigures(this.prisma, bookingId);
    const policy = await this.ticketPolicy(this.prisma, bookingId, figures.paidShare);
    return {
      lastTicket: figures.active <= 1,
      price: toSar(figures.price),
      paid: toSar(figures.paidShare),
      unpaidRemoved: toSar(figures.debtCut),
      percent: policy.percent,
      suggested: policy.amount === null ? null : toSar(policy.amount),
      max: toSar(figures.paidShare),
    };
  }

  /** The policy applied to a ticket's paid share: null when no policy is saved. A trip that has left gives back nothing. */
  private async ticketPolicy(db: Pick<Prisma.TransactionClient, 'booking' | 'setting'>, bookingId: string, paidShare: number) {
    const booking = await db.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { trip: { select: { departureTime: true } } } });
    const now = new Date();
    if (booking.trip.departureTime <= now) return { percent: 0, amount: 0 };
    const setting = await db.setting.findUnique({ where: { key: 'cancellationRules' } });
    const rules = parseCancellationRules(setting?.value);
    if (rules.length === 0) return { percent: null, amount: null };
    const percent = applicableRule(rules, daysUntil(booking.trip.departureTime, now))?.percent ?? 0;
    return { percent, amount: percentRefund(paidShare, percent) };
  }

  /** decideRefund for one ticket: its paid share in place of the booking's. Going above the policy takes its own permission. */
  private async decideTicketRefund(tx: Prisma.TransactionClient, actor: { permissions: string[] }, bookingId: string, requested?: number) {
    const figures = await ticketCancelFigures(tx, bookingId);
    // The last active ticket is the booking itself, so the booking's own rules decide it.
    if (figures.active <= 1) return this.decideRefund(tx, actor, bookingId, requested);
    const policy = await this.ticketPolicy(tx, bookingId, figures.paidShare);
    const refund = requested ?? (policy.amount ?? figures.paidShare) / 100;
    if (policy.amount === null) {
      if (refund > 0 && !actor.permissions.includes('cancellations.approve')) {
        throw new ForbiddenException('لا توجد سياسة استرداد محددة، والاسترداد يحتاج صلاحية قبول الاسترداد');
      }
    } else if (toHalalas(refund) > policy.amount && !actor.permissions.includes('refunds.override_policy')) {
      throw new ForbiddenException(`الحد المسموح لك وفق سياسة الإلغاء هو ${toSar(policy.amount).toFixed(2)} ر.س`);
    }
    return refund;
  }

  /**
   * How much a cancellation may give back, by who is asking. The policy sets the amount and going above it takes its own permission.
   * A trip that has left has no notice to reward, so a no-show gets nothing unless someone with that permission decides otherwise.
   * With no policy saved there is nothing to cap against, so the decision takes the permission to approve refunds.
   */
  private async decideRefund(tx: Prisma.TransactionClient, actor: { permissions: string[] }, bookingId: string, requested?: number) {
    const booking = await tx.booking.findUniqueOrThrow({
      where: { id: bookingId },
      select: {
        status: true,
        cancelRequestedAt: true,
        payment: { select: { amount: true, walletAmount: true, status: true } },
        collections: { select: { amount: true } },
        trip: { select: { departureTime: true } },
        compensation: { select: { amount: true } },
      },
    });
    const { received, wallet } = paymentFigures(booking.payment, booking.collections);
    // What was already paid out as compensation is not paid out a second time as a refund, nor what cancelled tickets took.
    const paid = Math.max(0, received + wallet - toHalalas(booking.compensation?.amount ?? 0) - (await cancelledTicketsTake(tx, bookingId)));
    // Notice is counted from the customer's request, so a slow review never costs them a better percentage.
    const now = booking.status === 'PENDING_CANCELLATION_REVIEW' && booking.cancelRequestedAt ? booking.cancelRequestedAt : new Date();
    const setting = await tx.setting.findUnique({ where: { key: 'cancellationRules' } });
    const rules = parseCancellationRules(setting?.value);

    let policy: number | null;
    if (booking.trip.departureTime <= now) policy = 0;
    else if (rules.length === 0) policy = null;
    else policy = percentRefund(paid, applicableRule(rules, daysUntil(booking.trip.departureTime, now))?.percent ?? 0);

    const refund = requested ?? (policy === null ? paid : policy) / 100;
    if (policy === null) {
      if (refund > 0 && !actor.permissions.includes('cancellations.approve')) {
        throw new ForbiddenException('لا توجد سياسة استرداد محددة، والاسترداد يحتاج صلاحية قبول الاسترداد');
      }
    } else if (toHalalas(refund) > policy && !actor.permissions.includes('refunds.override_policy')) {
      throw new ForbiddenException(`الحد المسموح لك وفق سياسة الإلغاء هو ${toSar(policy).toFixed(2)} ر.س`);
    }
    return refund;
  }
}
