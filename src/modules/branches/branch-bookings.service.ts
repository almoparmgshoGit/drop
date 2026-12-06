import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BookingCategory, Prisma, RoomType } from '@prisma/client';
import { BookingEventsService } from '../../common/services/booking-events.service';
import { InvoiceLedgerService } from '../../common/services/invoice-ledger.service';
import { NotificationsService } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { BOOKING_KIND_PARTS, bookingServiceTypeFor, bookingTypeLabel } from '../../common/utils/booking-kinds.util';
import { nextBookingNumber } from '../../common/utils/booking-number.util';
import { includesVisits } from '../../common/utils/booking-types.util';
import { housingCharge, HousingTerms, isRoomSellable } from '../../common/utils/housing-price.util';
import { familyRooms } from '../../common/utils/family-room.util';
import { vatInside } from '../../common/utils/invoice.util';
import { tripSeatLayout } from '../../common/utils/bus-layout.util';
import { assertCategoryMatchesGenders, categoryForGenders, isSinglesSeat, singlesOverflow } from '../../common/utils/singles-seats.util';
import { AppSettingsService, PanelSales, isPanelDepartedOpen, panelDepartedOpenWhere } from '../../common/services/app-settings.service';
import { lockTripsWithLinked, ridesBack, takeLinkedPlaces, takeLinkedSeats, takeTripCapacity } from '../../common/utils/linked-seats.util';
import { halalas, netBookingFigures, paymentFigures } from '../../common/utils/payment.util';
import { normalizeSaudiPhone } from '../../common/utils/phone.util';
import { signTicketToken } from '../../common/utils/ticket-token.util';
import { allocate, BookingsService, holdAvailableTo, randomCode, toSar } from '../bookings/bookings.service';
import { CashActor, CashService } from '../cash/cash.service';
import { CollectionsService } from '../cash/collections.service';
import { CreateJourneyDto, CustomerDto, JourneyQuoteDto, TripSearchQuery } from './branches.dto';
import { identityData, idTypeOfNumber } from '../../common/utils/identity.util';
import { cityTripWhere, servedCity } from '../../common/utils/branch-city.util';
import { PACKAGE_MAX_PERSONS, PACKAGE_PRICE_SELECT, SoldTrip, departuresWith, isOnPackage, packageGroupTotal, packagePriceTiers, soldAs } from '../../common/utils/package-price.util';
import { seatPricing } from '../../common/utils/dynamic-pricing.util';
import { RouteTrip, boardingCities, boardingCityOfPoint, citySaleStopped, isMultiCity, pricedForRoute, resolveRoutePair, routeDestinations } from '../../common/utils/route.util';
import { assertBookingOpened, bookingOpenedWhere } from '../../common/utils/booking-opens.util';
import { compareSeats, seatLabel } from '../../common/utils/seat-label.util';
import { oneBusPerConvoy } from '../../common/utils/convoy.util';
import { assertIdsFreeOnTrips } from '../../common/utils/passenger-ids.util';

type Db = Prisma.TransactionClient;

const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };
const MAX_NIGHTS = 60;
const RECENT_LIMIT = 10;
const CUSTOMER_HISTORY_LIMIT = 15;
const DAY_MS = 24 * 60 * 60 * 1000;
const RIYADH_OFFSET_MS = 3 * 60 * 60 * 1000;

const riyadhDate = (date: Date) => new Date(date.getTime() + RIYADH_OFFSET_MS).toISOString().slice(0, 10);
const dateOnly = (value: string) => new Date(`${value.slice(0, 10)}T00:00:00.000Z`);
/** An empty entry stays empty: that passenger is saved without a seat until the office gives them one. */
const normalizeSeats = (seats: string[]) => seats.map((seat) => (seat ? String(parseInt(seat, 10)) : ''));

const JOURNEY_TRIP = {
  id: true,
  tripCode: true,
  title: true,
  origin: true,
  destination: true,
  departureTime: true,
  tripStatus: true,
  channelBranch: true,
  salesClosedAt: true,
  bookingOpensAt: true,
  financeClosedAt: true,
  reverseOf: { select: { financeClosedAt: true } },
  price: true,
  pricingRules: true,
  totalSeats: true,
  singlesOverflowPercent: true,
  availableSeats: true,
  maxSeatsPerBooking: true,
  busId: true,
  bookingType: true,
  housingPrice: true,
  privateRoomPrice: true,
  privateRoomCapacity: true,
  housingPriceMode: true,
  privateRoomPriceBasis: true,
  housingPricePeriod: true,
  // Every package the trip leaves on; soldAs keeps the one the counter sells it as, or none.
  ...departuresWith({ ...PACKAGE_PRICE_SELECT, status: true }),
  hotelBookings: { where: { status: 'CONFIRMED' as const }, select: { hotelId: true } },
  convoyLeadId: true,
  // Multi-city route: each boarding city → destination pair has its price, and each city stops selling on its own.
  boardingPoints: { select: { id: true, area: true } },
  originStopSaleMinutes: true,
  departureAreas: { select: { city: true, station: true, departureTime: true, stopSaleMinutes: true } },
  destinationStops: { select: { city: true, place: true, arrivalTime: true, sortOrder: true } },
  routePrices: { select: { fromCity: true, toCity: true, price: true } },
} satisfies Prisma.TripSelect;

type FoundTrip = Prisma.TripGetPayload<{ select: typeof JOURNEY_TRIP }>;
/** A trip as this booking sells it: with the package it is sold as, or none. */
type JourneyTrip = SoldTrip<FoundTrip, FoundTrip['packageDepartures'][number]['package']>;

/** Staff-facing words for the last thing that happened to a booking. */
function describeLastChange(action: string, before: any, after: any): string {
  switch (action) {
    case 'BRANCH_BOOKING_CREATED':
      return 'جديد';
    case 'SEAT_CHANGED':
      return before?.seat ? `تعديل الكرسي ${before.seat} ← ${after?.seat}` : `تخصيص الكرسي ${after?.seat}`;
    case 'PASSENGER_UPDATED':
      return before?.fullName !== after?.fullName ? 'تعديل الاسم' : before?.phone !== after?.phone ? 'تعديل الجوال' : 'تعديل البيانات';
    case 'PAYMENT_COLLECTED':
      return `دفعة ${after?.amount} ر.س`;
    case 'PRICE_OVERRIDDEN':
      return 'تعديل السعر';
    case 'BOARDING_POINT_CHANGED':
      return 'تغيير نقطة التجمع';
    case 'ROOM_ASSIGNED':
      return 'تسكين';
    case 'BOARDED':
      return 'صعود';
    case 'CANCELLATION_REQUESTED':
      return 'طلب إلغاء';
    case 'CANCELLED':
      return 'إلغاء';
    default:
      return 'تحديث';
  }
}

@Injectable()
export class BranchBookingsService {
  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
    private cash: CashService,
    private collections: CollectionsService,
    private events: BookingEventsService,
    private invoices: InvoiceLedgerService,
    private notifications: NotificationsService,
    private bookings: BookingsService,
    private appSettings: AppSettingsService,
  ) {}

  // ---------------------------------------------------------------- what the screen needs

  async context(actor: CashActor) {
    const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true, branchId: true } });
    const anyBranch = actor.permissions.includes('bookings.all_branches');
    const branches = await this.prisma.branch.findMany({
      where: { isActive: true, ...(!anyBranch && { id: me?.branchId ?? '' }) },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, code: true, managerId: true },
    });
    // Booking cash goes into the cashier's own box only: never the main box, never someone else's.
    const ready = await this.cash.drawersReady(actor, branches);
    return {
      employeeName: me?.name ?? null,
      ownBranchId: me?.branchId ?? null,
      canChooseBranch: anyBranch,
      canOverridePrice: actor.permissions.includes('bookings.price_override'),
      canTakePayment: actor.permissions.includes('collections.collect'),
      vatRate: await this.invoices.vatRate(this.prisma),
      branches: branches.map(({ managerId: _managerId, ...branch }) => ({
        ...branch,
        // A box left open from an earlier day cannot take cash until it is closed.
        drawerOpen: ready.has(branch.id),
      })),
    };
  }

  /**
   * What the counter may sell now: published to branches, not yet left, opened for booking, in the branch's city. The
   * settings' panel switches widen it: a trip that has set off (while its account is open and the trips page still shows
   * it), one waiting for its opening day, one whose sales were closed by hand.
   */
  private async openTripsWhere(now: Date, actor?: { userId: string; permissions: string[] }): Promise<Prisma.TripWhereInput> {
    // A city's branch sells its city's trips: leaving from it or arriving at it.
    const [city, rules] = await Promise.all([actor ? servedCity(this.prisma, actor) : null, this.appSettings.panelSales()]);
    const departed = rules.afterDeparture
      ? { ...panelDepartedOpenWhere, arrivalTime: { gt: new Date(now.getTime() - (await this.appSettings.number('tripsHideEndedAfterDays')) * DAY_MS) } }
      : null;
    return {
      channelBranch: true,
      ...(!rules.afterSalesClosed && { salesClosedAt: null }),
      // A trip on a package sells here as an ordinary trip too; the fixed packages list asks for a published package itself.
      AND: [
        departed ? { OR: [{ tripStatus: 'PUBLISHED' as const, departureTime: { gt: now } }, { departureTime: { lte: now }, ...departed }] } : { tripStatus: 'PUBLISHED' as const, departureTime: { gt: now } },
        // The counter sells only what the app could unless the settings say otherwise: a trip waiting for its opening day stays out.
        ...(rules.beforeOpening ? [] : [bookingOpenedWhere(now)]),
        ...(city ? [cityTripWhere(city)] : []),
      ],
    };
  }

  /**
   * Trips as the counter lists them: one bus per convoy, the linked trip the other way, the hotel and the price. A trip on a
   * package is an ordinary trip here; the fixed packages list prices its departures as their package.
   */
  private async counterTrips(where: Prisma.TripWhereInput, take = 100) {
    const items = await this.prisma.trip.findMany({
        where,
        orderBy: { departureTime: 'asc' },
        take,
        select: {
          id: true,
          tripCode: true,
          title: true,
          origin: true,
          destination: true,
          departureTime: true,
          availableSeats: true,
          totalSeats: true,
          price: true,
          pricingRules: true,
          bookingType: true,
          boardingPoints: { select: { id: true, name: true, time: true, area: true } },
          hotelBookings: { where: { status: 'CONFIRMED' }, select: { hotelId: true } },
          accommodations: { select: { nights: true }, take: 1 },
          originStopSaleMinutes: true,
          departureAreas: { orderBy: { sortOrder: 'asc' }, select: { city: true, station: true, departureTime: true, stopSaleMinutes: true } },
          destinationStops: { orderBy: { sortOrder: 'asc' }, select: { city: true, place: true, arrivalTime: true, sortOrder: true } },
          routePrices: { select: { fromCity: true, toCity: true, price: true } },
          reverseOfTripId: true,
          reverseOf: { select: { id: true, convoyLeadId: true } },
          reverseTrip: { select: { id: true, convoyLeadId: true } },
          convoyLeadId: true,
          convoyOrder: true,
        },
      });
    // A trip on several buses sells its buses in order, at the counter as in the app.
    return oneBusPerConvoy(items).map(({ price, pricingRules, hotelBookings, accommodations, reverseOfTripId, reverseOf, reverseTrip, routePrices, ...trip }) => {
      const routed = { ...trip, price, pricingRules, routePrices };
      // Multi-city route: each boarding city with its time, each destination, and the price of every pair as sold now.
      const multiCity = isMultiCity(routed);
      const route = multiCity
        ? {
            boardingCities: boardingCities(routed).map((city) => ({
              city,
              departureTime: city === trip.origin ? trip.departureTime : trip.departureAreas.find((area) => area.city.trim() === city)?.departureTime ?? trip.departureTime,
              saleStopped: citySaleStopped(routed, city),
            })),
            destinations: routeDestinations(routed).map((city) => ({ city, arrivalTime: trip.destinationStops.find((stop) => stop.city.trim() === city)?.arrivalTime ?? null })),
            pairPrices: boardingCities(routed).flatMap((from) =>
              routeDestinations(routed).map((to) => ({ from, to, price: seatPricing(pricedForRoute(routed, from, to)).price / 100 })),
            ),
          }
        : null;
      return {
        ...trip,
        route,
        // The nights of a stay on this trip alone (one way); a round trip's are the days between its two trips.
        stayNights: Math.max(1, accommodations[0]?.nights ?? 1),
        // The trip it is linked to in the other direction, either way round, so a round trip books the pair together.
        linkedTripId: reverseTrip?.id ?? reverseOfTripId ?? null,
        // That trip's convoy: the counter lists one bus per convoy, which may be another bus of the linked trip.
        linkedConvoyId: reverseTrip ? reverseTrip.convoyLeadId ?? reverseTrip.id : reverseOf ? reverseOf.convoyLeadId ?? reverseOf.id : null,
        // A trip made as another's reverse is a trip back: a round trip at the counter starts only on an outbound.
        isReturn: !!reverseOfTripId,
        // The counter starts the stay at the trip's own hotel, whose price the trip already set.
        hotelIds: [...new Set(hotelBookings.map((row) => row.hotelId))],
        price: seatPricing({ price, pricingRules, ...trip }).price / 100,
        basePrice: Number(price),
        packagePriceTiers: null as ReturnType<typeof packagePriceTiers> | null,
      };
    });
  }

  async searchTrips(query: TripSearchQuery, actor?: { userId: string; permissions: string[] }) {
    const now = new Date();
    const open = await this.openTripsWhere(now, actor);
    const day = query.date ? new Date(`${query.date}T00:00:00+03:00`) : null;
    const [items, places] = await Promise.all([
      this.counterTrips({
        AND: [
          open,
          // A multi-city route is sold from any of its boarding cities, to any of its destinations.
          ...(query.origin ? [{ OR: [{ origin: query.origin }, { departureAreas: { some: { city: query.origin } } }] }] : []),
          ...(query.destination ? [{ OR: [{ destination: query.destination }, { destinationStops: { some: { city: query.destination } } }] }] : []),
          // The open rules already keep departed trips out unless the settings let them in.
          ...(day ? [{ departureTime: { gte: day, lt: new Date(day.getTime() + DAY_MS) } }] : []),
        ],
      }),
      this.prisma.trip.findMany({
        where: open,
        select: { origin: true, destination: true, departureAreas: { select: { city: true } }, destinationStops: { select: { city: true } } },
        take: 2000,
      }),
    ]);
    return {
      items,
      origins: [...new Set(places.flatMap((place) => [place.origin, ...place.departureAreas.map((area) => area.city.trim())]))].sort(),
      destinations: [...new Set(places.flatMap((place) => [place.destination, ...place.destinationStops.map((stop) => stop.city.trim())]))].sort(),
    };
  }

  /**
   * The company's fixed packages the counter can sell: each with its departures (the package's outbound trips) and the
   * trips back set for them. Dates, nights and prices come from the package; the counter picks the size.
   */
  async fixedPackages(actor?: { userId: string; permissions: string[] }) {
    const now = new Date();
    const open = await this.openTripsWhere(now, actor);
    // A trip may be on several packages: each package lists it with the trip back it set for it.
    const rows = await this.prisma.packageDeparture.findMany({
      where: { package: { kind: 'FIXED', status: 'PUBLISHED' }, trip: { ...open, reverseOfTripId: null } },
      select: { packageId: true, tripId: true, returnTripId: true },
      take: 2000,
    });
    const ids = [...new Set(rows.map((row) => row.packageId))];
    if (ids.length === 0) return [];
    // A package's trip back is the one set on its departure; it carries no package of its own.
    const backIds = [...new Set(rows.map((row) => row.returnTripId).filter((id): id is string => !!id))];
    const [outbound, back] = await Promise.all([
      this.counterTrips({ ...open, reverseOfTripId: null, packageDepartures: { some: { packageId: { in: ids } } } }, 300),
      backIds.length ? this.counterTrips({ ...open, id: { in: backIds } }, 300) : [],
    ]);
    const packages = await this.prisma.package.findMany({
      where: { id: { in: ids } },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, description: true, nights: true, startDate: true, endDate: true, ...PACKAGE_PRICE_SELECT, services: { select: { service: { select: { name: true } } } } },
    });
    return packages.map(({ services, price, price2, price3, price4, ...pkg }) => {
      const priceTiers = packagePriceTiers({ price, price2, price3, price4 });
      const mine = rows.filter((row) => row.packageId === pkg.id);
      // The bus the counter lists may be another bus of the departure's trip; the trip back is the one set on the trip itself.
      const departureOf = (trip: { id: string; convoyLeadId: string | null }) =>
        mine.find((row) => row.tripId === trip.id && row.returnTripId) ?? mine.find((row) => row.tripId === trip.convoyLeadId) ?? mine.find((row) => row.tripId === trip.id);
      const departures = outbound.flatMap((trip) => {
        const row = departureOf(trip);
        // Priced as this package: its total for the group's size.
        return row ? [{ ...trip, packageId: pkg.id, packageReturnTripId: row.returnTripId, price: Number(price), basePrice: Number(price), packagePriceTiers: priceTiers }] : [];
      });
      return {
        ...pkg,
        services: services.map((row) => row.service.name),
        priceTiers,
        maxPersons: PACKAGE_MAX_PERSONS,
        departures,
        returns: back.filter((trip) => departures.some((row) => row.packageReturnTripId === trip.id)),
      };
    });
  }

  async seatMap(tripId: string) {
    const rules = await this.appSettings.panelSales();
    const trip = await this.prisma.trip.findFirst({
      where: {
        id: tripId,
        channelBranch: true,
        ...(!rules.afterSalesClosed && { salesClosedAt: null }),
        ...(rules.afterDeparture ? { OR: [{ tripStatus: 'PUBLISHED' as const }, panelDepartedOpenWhere] } : { tripStatus: 'PUBLISHED' as const }),
      },
      select: { totalSeats: true, availableSeats: true, seatLayout: true, busId: true, singlesOverflowPercent: true, seats: { select: { seatNumber: true, isBooked: true, heldUntil: true } } },
    });
    if (!trip) throw new NotFoundException('الرحلة غير موجودة');
    const now = new Date();
    const { range: singles, soloPolicy } = await this.appSettings.seatRules(trip.busId);
    const overflow = singlesOverflow(trip.seats, singles, trip.totalSeats, await this.appSettings.singlesOverflowPercent(trip), [], now);
    return {
      totalSeats: trip.totalSeats,
      soloTravelerPolicy: soloPolicy,
      layout: tripSeatLayout(trip),
      availableSeats: trip.availableSeats,
      // Where singles sit on this trip. Families sit anywhere; singles take family seats once their section is full and the
      // bus is booked to the percent.
      singlesFromSeat: singles.from,
      singlesToSeat: singles.to,
      singlesOverflowPercent: overflow.percent,
      singlesOverflowReached: overflow.reached,
      seats: trip.seats
        .map((seat) => {
          // A seat held in the app for its payment window is not sold yet: the counter sees until when it is held.
          const held = !seat.isBooked && !!seat.heldUntil && seat.heldUntil > now;
          return {
            seatNumber: seat.seatNumber,
            status: seat.isBooked ? 'booked' : held ? 'held' : 'available',
            heldUntil: held ? seat.heldUntil : null,
            singles: isSinglesSeat(seat.seatNumber, singles),
          };
        })
        .sort((a, b) => Number(a.seatNumber) - Number(b.seatNumber)),
    };
  }

  /** Customer prices only: what the company pays a hotel is not a counter employee's concern. */
  async hotels() {
    const hotels = await this.prisma.hotel.findMany({
      where: { isActive: true },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        city: true,
        offersSharedRoom: true,
        offersPrivateRoom: true,
        bedPrice: true,
        privateRoomPrice: true,
      },
    });
    return hotels.map((hotel) => ({ ...hotel, bedPrice: hotel.bedPrice === null ? null : Number(hotel.bedPrice), privateRoomPrice: hotel.privateRoomPrice === null ? null : Number(hotel.privateRoomPrice) }));
  }

  /** Everything the counter needs about a returning customer: their details to fill the form, and their bookings so far. */
  async findCustomer(phoneText: string) {
    const phone = normalizeSaudiPhone(phoneText);
    const local = phone.slice(4);
    // A companion booked under someone else's account can still be found by the phone typed for them.
    const where: Prisma.BookingWhereInput = { OR: [{ user: { phone } }, { passengers: { some: { phone: { in: [phone, `0${local}`, local, `966${local}`] } } } }] };
    const [user, bookings, total, cancelled, boarded] = await Promise.all([
      this.prisma.user.findUnique({ where: { phone }, select: { name: true, idType: true, idNumber: true, gender: true, nationality: true, city: true, birthDate: true, createdAt: true } }),
      this.prisma.booking.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: CUSTOMER_HISTORY_LIMIT,
        select: {
          id: true,
          bookingReference: true,
          status: true,
          kind: true,
          packageId: true,
          customPackageId: true,
          serviceType: true,
          source: true,
          createdAt: true,
          totalPrice: true,
          refundAmount: true,
          externalRefunded: true,
          boardingPointName: true,
          stayNights: true,
          stayHotel: { select: { name: true } },
          branch: { select: { name: true } },
          trip: { select: { tripCode: true, origin: true, destination: true, departureTime: true, direction: true } },
          passengers: { where: { cancelled: false }, select: { fullName: true, nationalId: true, phone: true, seatNumber: true, ticket: { select: { boardedAt: true, isBoarded: true } } } },
          user: { select: { phone: true } },
          payment: { select: { amount: true, walletAmount: true, status: true } },
          collections: { select: { amount: true } },
          cashMovements: { where: { type: 'BOOKING_REFUND' }, select: { amount: true } },
        },
      }),
      this.prisma.booking.count({ where }),
      this.prisma.booking.count({ where: { AND: [where, { status: 'CANCELLED' }] } }),
      // A trip counts as ridden once anyone on the booking was scanned onto the bus.
      this.prisma.booking.count({ where: { AND: [where, { OR: [{ status: 'BOARDED' }, { tickets: { some: { isBoarded: true } } }] }] } }),
    ]);
    if (!user && bookings.length === 0) return { found: false, name: null, nationalId: null, idType: null, gender: null, nationality: null, city: null, birthDate: null, lastBoardingPoint: null, stats: null, history: [] };

    // This phone's own passenger row comes first; the account holder is the fallback.
    const own = (booking: (typeof bookings)[number]) =>
      booking.passengers.find((p) => p.phone && p.phone.replace(/\D/g, '').endsWith(local)) ??
      (booking.user.phone === phone ? [...booking.passengers].sort((a, b) => compareSeats(a.seatNumber, b.seatNumber))[0] : undefined);
    const lastNamed = bookings.map(own).find((p) => p?.fullName);
    // The document the customer registered with comes first; a number typed on an earlier booking only fills in for it.
    const nationalId = user?.idNumber ?? bookings.map(own).find((p) => p?.nationalId)?.nationalId ?? null;
    const lastBoardingPoint = bookings.find((b) => b.status !== 'CANCELLED' && b.boardingPointName)?.boardingPointName ?? null;
    const now = Date.now();

    return {
      found: true,
      name: user?.name || lastNamed?.fullName || null,
      nationalId,
      // What the counter fills for the first passenger when the customer is known.
      gender: user?.gender ?? null,
      nationality: user?.nationality ?? null,
      idType: user?.idNumber ? user.idType : null,
      city: user?.city ?? null,
      birthDate: user?.birthDate ? user.birthDate.toISOString().slice(0, 10) : null,
      lastBoardingPoint,
      stats: {
        total,
        boarded,
        cancelled,
        upcoming: bookings.filter((b) => b.status !== 'CANCELLED' && b.trip.departureTime.getTime() > now).length,
        customerSince: user?.createdAt ?? bookings[bookings.length - 1]?.createdAt ?? null,
      },
      history: bookings.map((booking) => {
        const { remaining } = netBookingFigures(booking);
        const boardedAt = booking.passengers.map((p) => p.ticket?.boardedAt).find(Boolean) ?? null;
        return {
          id: booking.id,
          reference: booking.bookingReference,
          status: booking.status,
          kindLabel: bookingTypeLabel(booking),
          source: booking.source,
          branchName: booking.branch?.name ?? null,
          createdAt: booking.createdAt,
          tripCode: booking.trip.tripCode,
          route: `${booking.trip.origin} ← ${booking.trip.destination}`,
          departureTime: booking.trip.departureTime,
          seats: booking.passengers.map((p) => p.seatNumber).sort(compareSeats).map(seatLabel),
          passengers: booking.passengers.map((p) => p.fullName),
          boardingPoint: booking.boardingPointName,
          stay: booking.stayHotel ? `${booking.stayHotel.name}${booking.stayNights ? ` · ${booking.stayNights} ليالٍ` : ''}` : null,
          total: Number(booking.totalPrice),
          remaining: toSar(remaining),
          boarded: booking.status === 'BOARDED' || booking.passengers.some((p) => p.ticket?.isBoarded),
          boardedAt,
          upcoming: booking.status !== 'CANCELLED' && booking.trip.departureTime.getTime() > now,
        };
      }),
    };
  }

  async recent(actor: CashActor, branchId?: string) {
    const scope = await this.scope(actor, branchId);
    // By the last thing that happened, so a booking someone just changed comes back to the top.
    const latest = await this.prisma.$queryRaw<{ bookingId: string }[]>`
      SELECT e."bookingId", MAX(e."createdAt") AS "at"
      FROM "BookingEvent" e
      JOIN "Booking" b ON b."id" = e."bookingId"
      WHERE b."source" = 'BRANCH' AND (${scope ?? null}::text IS NULL OR b."branchId" = ${scope ?? null})
      GROUP BY e."bookingId"
      ORDER BY "at" DESC
      LIMIT ${RECENT_LIMIT}`;
    const ids = latest.map((row) => row.bookingId);
    const bookings = await this.prisma.booking.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        bookingReference: true,
        status: true,
        kind: true,
        packageId: true,
        customPackageId: true,
        serviceType: true,
        totalPrice: true,
        refundAmount: true,
        externalRefunded: true,
        trip: { select: { tripCode: true } },
        branch: { select: { name: true } },
        passengers: { where: { cancelled: false }, select: { fullName: true, nationalId: true, phone: true, seatNumber: true } },
        user: { select: { phone: true } },
        payment: { select: { amount: true, walletAmount: true, status: true } },
        collections: { select: { amount: true } },
        cashMovements: { where: { type: 'BOOKING_REFUND' }, select: { amount: true } },
        events: { orderBy: { createdAt: 'desc' }, take: 1, select: { action: true, before: true, after: true, createdAt: true, actorName: true } },
      },
    });
    const byId = new Map(bookings.map((booking) => [booking.id, booking]));
    return ids.flatMap((id) => {
      const booking = byId.get(id);
      if (!booking) return [];
      const passengers = [...booking.passengers].sort((a, b) => compareSeats(a.seatNumber, b.seatNumber));
      const { held, remaining } = netBookingFigures(booking);
      const event = booking.events[0];
      const isCancelled = booking.status === 'CANCELLED';
      return [{
        id: booking.id,
        reference: booking.bookingReference,
        passengerName: passengers[0]?.fullName ?? null,
        passengerCount: passengers.length,
        nationalId: passengers[0]?.nationalId ?? null,
        phone: passengers[0]?.phone ?? booking.user.phone,
        tripCode: booking.trip.tripCode,
        seats: passengers.map((passenger) => seatLabel(passenger.seatNumber)),
        branchName: booking.branch?.name ?? null,
        kindLabel: bookingTypeLabel(booking),
        price: Number(booking.totalPrice),
        paid: toSar(held),
        remaining: toSar(remaining),
        paymentState: isCancelled ? 'CANCELLED' : remaining === 0 ? 'PAID' : held > 0 ? 'PARTIAL' : 'UNPAID',
        lastChange: event ? { label: describeLastChange(event.action, event.before, event.after), at: event.createdAt, by: event.actorName } : null,
      }];
    });
  }

  // ---------------------------------------------------------------- price

  quote(dto: JourneyQuoteDto) {
    return this.computeQuote(this.prisma, dto).then((quote) => quote.publicQuote);
  }

  /** The trip's state against the counter's rules, widened by the settings' panel switches (rules). */
  /**
   * A leg's boarding city (its gathering point's, or the origin) and destination on a multi-city route. A city past its
   * «إيقاف البيع قبل الوصول» is refused, unless the settings let the panel sell after departure.
   */
  private routePairOf(trip: RouteTrip & { boardingPoints: { id: string; area: string | null }[] }, leg: { boardingPointId?: string; dropOffCity?: string }, rules: PanelSales) {
    const point = leg.boardingPointId ? trip.boardingPoints.find((row) => row.id === leg.boardingPointId) : undefined;
    const pair = resolveRoutePair(trip, boardingCityOfPoint(trip, point), leg.dropOffCity);
    if (!rules.afterDeparture && citySaleStopped(trip, pair.boardingCity)) throw new BadRequestException(`توقف البيع من ${pair.boardingCity} لاقتراب موعد انطلاق الحافلة منها`);
    return pair;
  }

  private assertSellable(trip: JourneyTrip | undefined, rules: PanelSales): asserts trip is JourneyTrip {
    if (!trip) throw new NotFoundException('الرحلة غير موجودة');
    const departed = trip.departureTime <= new Date();
    // A trip that has set off may be published still or arrived; the departure check below says why it is refused.
    const listed = trip.tripStatus === 'PUBLISHED' || (departed && rules.afterDeparture && trip.tripStatus === 'COMPLETED');
    if (!listed || !trip.channelBranch) throw new BadRequestException(`الرحلة ${trip.tripCode} غير متاحة للحجز من الفروع`);
    if (trip.salesClosedAt && !rules.afterSalesClosed) throw new BadRequestException(`أُغلق الحجز في الرحلة ${trip.tripCode}`);
    // A package's trips go on sale with it, the same rule as the app.
    if (trip.package && trip.package.status !== 'PUBLISHED') throw new BadRequestException(`باقة الرحلة ${trip.tripCode} غير منشورة`);
    if (departed && !rules.afterDeparture) throw new BadRequestException(`انتهى موعد الحجز للرحلة ${trip.tripCode}`);
    if (departed && !isPanelDepartedOpen(trip)) throw new BadRequestException(`أُقفل حساب الرحلة ${trip.tripCode} ولا يمكن الحجز فيها`);
    if (!rules.beforeOpening) assertBookingOpened(trip);
  }

  /**
   * Whether the return trip is the outbound's linked reverse. Each bus of a convoy has its own reverse and the counter
   * sells whichever bus has room, so any bus of the linked convoy counts.
   */
  private async isLinkedReturn(db: Db, outbound: JourneyTrip, inbound: JourneyTrip) {
    // A return carries its outbound's number and month: D007-12/2026 comes back on R007-12/2026.
    const twinCode = /^D\d/.test(outbound.tripCode) ? `R${outbound.tripCode.slice(1)}` : `${outbound.tripCode}-R`;
    if (inbound.tripCode === twinCode) return true;
    const outboundConvoy = { OR: [{ id: outbound.convoyLeadId ?? outbound.id }, { convoyLeadId: outbound.convoyLeadId ?? outbound.id }] };
    const inboundConvoy = { OR: [{ id: inbound.convoyLeadId ?? inbound.id }, { convoyLeadId: inbound.convoyLeadId ?? inbound.id }] };
    const linked = await db.trip.count({ where: { AND: [outboundConvoy, { OR: [{ reverseTrip: inboundConvoy }, { reverseOf: inboundConvoy }] }] } });
    return linked > 0;
  }

  /** The only place a branch price is calculated: the screen shows the result and never supplies a listed amount. */
  private async computeQuote(db: Db, dto: JourneyQuoteDto) {
    const parts = BOOKING_KIND_PARTS[dto.kind];
    const outbound = dto.legs.find((leg) => leg.leg === 'OUTBOUND');
    const inbound = dto.legs.find((leg) => leg.leg === 'RETURN');
    if (!!outbound !== parts.outbound || !!inbound !== parts.return || dto.legs.length !== Number(parts.outbound) + Number(parts.return)) {
      throw new BadRequestException('رحلات الحجز لا تطابق نوع الحجز');
    }
    if (parts.stay && !dto.stay) throw new BadRequestException('اختر الفندق وتواريخ السكن');
    if (!parts.stay && dto.stay) throw new BadRequestException('هذا النوع من الحجز لا يشمل سكنًا');
    if (outbound && inbound && outbound.tripId === inbound.tripId) throw new BadRequestException('اختر رحلة عودة مختلفة عن رحلة الذهاب');

    const seatCounts = new Set(dto.legs.map((leg) => leg.seats.length));
    if (seatCounts.size !== 1) throw new BadRequestException('عدد المقاعد يجب أن يتساوى في الذهاب والعودة');
    const persons = dto.legs[0].seats.length;

    const found = await db.trip.findMany({ where: { id: { in: dto.legs.map((leg) => leg.tripId) } }, select: JOURNEY_TRIP });
    // Sold as the fixed package only from the counter's fixed packages; otherwise each trip is an ordinary trip, the same rule as the app.
    const outboundFound = found.find((trip) => trip.id === outbound?.tripId);
    if (dto.packageId && !(outboundFound && isOnPackage(outboundFound, dto.packageId))) {
      throw new BadRequestException('رحلة الذهاب ليست من رحلات هذه الباقة');
    }
    const trips = found.map((trip) => soldAs(trip, dto.packageId));
    const rules = await this.appSettings.panelSales();
    const listed = dto.legs.map((leg) => {
      const trip = trips.find((row) => row.id === leg.tripId);
      this.assertSellable(trip, rules);
      const seats = normalizeSeats(leg.seats);
      // A package charges its total for the group's size, the same rule as the app.
      // The same seat price as the app, flexible pricing included; a listed price when the trip has none.
      // On a multi-city route, the price of the passengers' boarding city → destination.
      const route = this.routePairOf(trip, leg, rules);
      const seatPrice = seatPricing(trip.package ? trip : pricedForRoute(trip, route.boardingCity, route.dropOffCity)).price;
      const transport = trip.package ? packageGroupTotal(trip.package, seats.length) : seatPrice * seats.length;
      const unitPrice = seats.length ? Math.round(transport / seats.length) : seatPrice;
      return { leg, trip, seats, unitPrice, transport, route };
    });
    // Round-trip transport costs the outbound's seat price once, which already covers coming back, the same rule as the
    // app: the two tickets share it instead of adding the return's price. Packages keep a price for each of their trips.
    // Transport with a stay sold from the single booking form on the linked return follows the same rule, as the app does.
    const outboundListed = listed.find((row) => row.leg.leg === 'OUTBOUND');
    const returnListed = listed.find((row) => row.leg.leg === 'RETURN');
    // The counter may also send a customer back on another trip than the linked one (chosen by date and price): that
    // return is its own ticket, so the two prices add up and only the linked pair shares the outbound's price.
    const linkedPair = !!outboundListed && !!returnListed && (await this.isLinkedReturn(db, outboundListed.trip, returnListed.trip));
    // The linked way back of a multi-city route drops the passengers where they boarded, unless staff picked another drop.
    if (linkedPair && outboundListed && returnListed && !returnListed.leg.dropOffCity) {
      returnListed.route = this.routePairOf(returnListed.trip, { ...returnListed.leg, dropOffCity: outboundListed.route.boardingCity }, rules);
    }
    const roundJourney = linkedPair && (dto.kind === 'TRANSPORT_ROUND' || (dto.kind === 'PACKAGE_ROUND_STAY' && !!dto.pairedReturn));
    const roundShares =
      roundJourney && outboundListed && listed.every((row) => !row.trip.package)
        ? allocate(outboundListed.transport, listed.map((row) => row.transport))
        : null;
    // A fixed package booked with its outbound and the trip back set for it: the package's group total is the whole price, so
    // it is charged once and split between the two tickets, the return adding nothing of its own.
    const packageRow = listed.find((row) => row.trip.package);
    const packageShares =
      packageRow?.trip.package && listed.length === 2 && listed.some((row) => row.trip.id === packageRow.trip.packageReturnTripId)
        ? allocate(packageGroupTotal(packageRow.trip.package, persons), listed.map(() => 1))
        : null;
    const shares = roundShares ?? packageShares;
    const priced = shares
      ? listed.map((row, index) => ({ ...row, transport: shares[index], unitPrice: row.seats.length ? Math.round(shares[index] / row.seats.length) : row.unitPrice }))
      : listed;
    const outboundTrip = priced.find((row) => row.leg.leg === 'OUTBOUND')?.trip;
    const returnTrip = priced.find((row) => row.leg.leg === 'RETURN')?.trip;
    if (outboundTrip && returnTrip && returnTrip.departureTime <= outboundTrip.departureTime) {
      throw new BadRequestException('رحلة العودة يجب أن تكون بعد رحلة الذهاب');
    }
    if (dto.pairedReturn && outboundTrip && returnTrip && !(await this.isLinkedReturn(db, outboundTrip, returnTrip))) {
      throw new BadRequestException(`رحلة العودة في الذهاب والعودة هي الرحلة المرتبطة برحلة ${outboundTrip.tripCode} فقط`);
    }

    const stay = dto.stay ? await this.priceStay(db, dto, persons, priced.map((row) => row.trip), outboundTrip, returnTrip) : null;

    const transport = priced.reduce((sum, row) => sum + row.transport, 0);
    const listTotal = transport + (stay?.amount ?? 0);
    const total = dto.finalTotal === undefined ? listTotal : halalas(dto.finalTotal);
    // Housing is carried on the first trip of the journey, so each invoice still adds up to its own trip.
    const listByLeg = priced.map((row, index) => row.transport + (index === 0 ? stay?.amount ?? 0 : 0));
    const totals = allocate(total, listTotal > 0 ? listByLeg : priced.map(() => 1));
    const vatRate = await this.invoices.vatRate(db);
    const legs = priced.map((row, index) => ({ ...row, listTotal: listByLeg[index], total: totals[index], vat: vatInside(totals[index], vatRate), housing: index === 0 ? stay?.amount ?? 0 : 0 }));
    const vat = legs.reduce((sum, leg) => sum + leg.vat, 0);
    // Visits come with the trip's programme and add nothing to the price; the booking records whether the customer takes them.
    const offersVisits = priced.some((row) => includesVisits(row.trip.bookingType));
    if (dto.withVisits && !offersVisits) throw new BadRequestException('هذه الرحلة لا تشمل زيارة معالم');
    const serviceType = bookingServiceTypeFor(priced[0]?.trip.bookingType, parts.stay, dto.withVisits ?? offersVisits);

    return {
      legs,
      stay,
      listTotal,
      total,
      persons,
      serviceType,
      publicQuote: {
        kind: dto.kind,
        serviceType,
        offersVisits,
        kindLabel: bookingTypeLabel({ serviceType, kind: dto.kind, packageId: dto.packageId }),
        persons,
        tickets: priced.reduce((sum, row) => sum + row.seats.length, 0),
        legs: priced.map((row) => ({ leg: row.leg.leg, tripId: row.trip.id, tripCode: row.trip.tripCode, seats: row.seats, pricePerSeat: toSar(row.unitPrice), amount: toSar(row.transport) })),
        transport: toSar(transport),
        stay: stay && { hotelName: stay.hotelName, roomType: stay.roomType, nights: stay.nights, period: stay.period, amount: toSar(stay.amount), perPerson: toSar(stay.amount / persons) },
        listTotal: toSar(listTotal),
        total: toSar(total),
        discount: toSar(Math.max(0, listTotal - total)),
        surcharge: toSar(Math.max(0, total - listTotal)),
        vatRate,
        vat: toSar(vat),
        taxable: toSar(total - vat),
      },
    };
  }

  private async priceStay(db: Db, dto: JourneyQuoteDto, persons: number, trips: JourneyTrip[], outbound?: JourneyTrip, inbound?: JourneyTrip) {
    const stay = dto.stay!;
    // The counter sends the stay's dates: by default the nights between the two trips (neither travel day counted) or the
    // trip's own nights, which the employee may change. A stay running past the return is only a warning on the counter.
    const checkIn = dateOnly(stay.checkIn);
    const checkOut = dateOnly(stay.checkOut);
    const nights = Math.round((checkOut.getTime() - checkIn.getTime()) / DAY_MS);
    if (nights < 1) throw new BadRequestException('تاريخ الخروج يجب أن يكون بعد تاريخ الدخول');
    if (nights > MAX_NIGHTS) throw new BadRequestException(`الحد الأقصى للسكن ${MAX_NIGHTS} ليلة`);
    if (outbound && checkIn.toISOString().slice(0, 10) < riyadhDate(outbound.departureTime)) throw new BadRequestException('تاريخ الدخول قبل موعد رحلة الذهاب');

    const hotel = await db.hotel.findUnique({ where: { id: stay.hotelId } });
    if (!hotel?.isActive) throw new BadRequestException('الفندق غير موجود أو موقوف');
    const offers: RoomType[] = [...(hotel.offersSharedRoom ? (['SHARED'] as const) : []), ...(hotel.offersPrivateRoom ? (['PRIVATE'] as const) : [])];

    // The trip's own housing price decides the charge: first a trip already sold with this hotel, then any trip of the journey
    // whose housing price was set when it was created. Only a trip with no housing price at all falls back on the hotel's rate,
    // and that hotel is not part of its base price, so it is charged on top.
    const tripWithHotel = trips.find((trip) => trip.hotelBookings.some((booking) => booking.hotelId === hotel.id));
    const tripWithHousingPrice = trips.find((trip) => trip.housingPrice !== null || trip.privateRoomPrice !== null);
    const tripTerms = tripWithHotel ?? tripWithHousingPrice;
    // The counter picks the stay's dates itself, so whether the price is per night or for the whole stay is the hotel's
    // setting: a trip's "whole stay" price was set for the trip's own nights, not for the ones chosen here.
    const terms: HousingTerms = tripTerms
      ? { ...tripTerms, housingPricePeriod: hotel.housingPricePeriod }
      : {
          housingPrice: hotel.bedPrice,
          privateRoomPrice: hotel.privateRoomPrice,
          privateRoomCapacity: hotel.privateRoomCapacity,
          housingPriceMode: 'ADDED_TO_BASE',
          privateRoomPriceBasis: hotel.privateRoomPriceBasis,
          housingPricePeriod: hotel.housingPricePeriod,
        };
    // A package's price is all-inclusive, the same rule as the app.
    const charges = !trips.some((trip) => trip.package);
    // A family (the counter's default) is given the private room wherever the hotel sells one, as in the app.
    const sold = offers.filter((room) => !charges || isRoomSellable(terms, room));
    const roomType = familyRooms(sold, stay.roomType, (dto.category ?? 'FAMILY') === 'FAMILY').choice ?? stay.roomType;
    if (!offers.includes(roomType)) throw new BadRequestException('نوع السكن المختار غير متاح في هذا الفندق');
    if (charges && !isRoomSellable(terms, roomType)) throw new BadRequestException(`لا يوجد سعر لهذا النوع من السكن في ${hotel.name}، أضفه من صفحة الفنادق`);
    return {
      hotelId: hotel.id,
      hotelName: hotel.name,
      roomType,
      checkIn,
      checkOut,
      nights,
      // A private room is always priced by the night, whatever the bed's period.
      period: roomType === 'PRIVATE' ? ('PER_NIGHT' as const) : terms.housingPricePeriod,
      amount: charges ? housingCharge(terms, roomType, persons, nights) : 0,
    };
  }

  // ---------------------------------------------------------------- saving

  async create(actor: CashActor, dto: CreateJourneyDto) {
    const payments = dto.payments ?? [];
    if (payments.length > 0 && !actor.permissions.includes('collections.collect')) {
      throw new ForbiddenException('ليست لديك صلاحية تحصيل الدفعات، سجّل الحجز دون دفع');
    }
    if (new Set(payments.map((payment) => payment.method)).size !== payments.length) throw new BadRequestException('طريقة الدفع مكررة');
    if (dto.passengers.length !== dto.legs[0]?.seats.length) throw new BadRequestException('عدد الركاب يجب أن يساوي عدد المقاعد');

    const branchId = await this.sellingBranch(actor, dto.branchId);
    const takesCash = payments.some((payment) => payment.method === 'CASH');
    if (takesCash) await this.cash.assertBranchAccess(actor, branchId);

    const keyOf = (index: number) => (dto.idempotencyKey ? `${actor.userId}:${dto.idempotencyKey}:${index}` : undefined);
    if (dto.idempotencyKey) {
      const repeated = await this.prisma.booking.findUnique({ where: { idempotencyKey: keyOf(0) }, select: { groupReference: true } });
      if (repeated?.groupReference) return this.summary(repeated.groupReference);
    }

    const phone = normalizeSaudiPhone(dto.customer.phone);
    const passengers = dto.passengers.map((passenger, index) => ({
      fullName: passenger.fullName,
      nationalId: passenger.nationalId || null,
      gender: passenger.gender ?? null,
      nationality: passenger.nationality ?? null,
      // Reaching the first passenger is what the customer's phone is for.
      phone: passenger.phone?.trim() ? normalizeSaudiPhone(passenger.phone) : index === 0 ? phone : null,
    }));
    const ticketSecret = this.config.getOrThrow<string>('TICKET_SIGNING_SECRET');
    // A woman in the booking makes it a family one and men alone an individuals one, checked before any seat is picked for it.
    const genders = passengers.map((passenger) => passenger.gender);
    const category: BookingCategory = dto.category ?? categoryForGenders(genders) ?? 'FAMILY';
    assertCategoryMatchesGenders(category, genders);

    try {
      const group = await this.prisma.$transaction(async (tx) => {
        // Branch first, the same order as every other drawer write, so these cannot deadlock.
        if (takesCash) await this.cash.openDrawer(tx, branchId, actor);
        await lockTripsWithLinked(tx, dto.legs.map((leg) => leg.tripId));

        const quote = await this.computeQuote(tx, dto);
        // After the trips are locked, so two counters typing the same ID at once cannot both get through.
        await assertIdsFreeOnTrips(tx, dto.legs.map((leg) => leg.tripId), passengers.map((passenger) => passenger.nationalId));
        const changed = quote.total !== quote.listTotal;
        if (changed && !actor.permissions.includes('bookings.price_override')) throw new ForbiddenException('ليست لديك صلاحية تعديل سعر الحجز');
        // A price that is not the listed one must say why, so whoever reads the booking later can see the reason.
        const priceReason = dto.priceReason?.trim() || null;
        if (changed && !priceReason) throw new BadRequestException('اكتب سبب تعديل السعر');
        const paying = payments.reduce((sum, payment) => sum + halalas(payment.amount), 0);
        if (paying > quote.total) throw new BadRequestException(`مجموع الدفعات أكبر من قيمة الحجز (${toSar(quote.total)} ر.س)`);

        const customer = await this.customerFor(tx, phone, dto.customer);
        const groupReference = `GRP-${randomCode(10)}`;
        const now = new Date();
        const created: { id: string; total: number }[] = [];
        // The seats each leg of this journey took, so its return leg does not count its own outbound's seats as taken.
        const journeySeats = new Map<string, string[]>();

        for (const [index, leg] of quote.legs.entries()) {
          const available = holdAvailableTo(actor.userId, now);
          // Only the seats typed by staff are taken: a passenger left without one is saved without a seat, and the office
          // gives them one later from the booking's page. The system never picks a seat on its own.
          const seats: (string | null)[] = leg.seats.map((seat) => seat || null);
          const picked = seats.filter((seat): seat is string => !!seat);
          if (passengers.length > leg.trip.maxSeatsPerBooking) throw new BadRequestException(`الحد الأقصى ${leg.trip.maxSeatsPerBooking} مقاعد في الحجز الواحد`);
          await this.bookings.assertSeatRules(leg.trip, picked, category, passengers.map((passenger) => passenger.gender ?? null), true);
          if (picked.length > 0) {
            const claimed = await tx.seat.updateMany({
              where: { tripId: leg.trip.id, seatNumber: { in: picked }, ...available },
              data: { isBooked: true, heldByUserId: null, heldUntil: null },
            });
            if (claimed.count !== picked.length) throw new ConflictException(`بعض مقاعد الرحلة ${leg.trip.tripCode} لم تعد متاحة، اختر غيرها`);
          }
          // Every traveller takes a place on the bus, seated or not, so the trip cannot be sold past its capacity.
          await takeTripCapacity(tx, leg.trip.id, leg.trip.tripCode, passengers.length);
          // A ذهاب فقط gets off at the destination, so it takes nothing on a round trip's reverse.
          const comesBack = ridesBack(dto.kind);
          if (picked.length > 0) await takeLinkedSeats(tx, leg.trip.id, picked, available, { returnsOnOtherLeg: quote.legs.length > 1, ridesBack: comesBack, journeySeats });
          journeySeats.set(leg.trip.id, picked);
          // Those saved without a seat still ride the linked trip of a round trip, so they take a place there by count.
          await takeLinkedPlaces(tx, leg.trip.id, passengers.length - picked.length, { hasOtherLeg: quote.legs.length > 1, ridesBack: comesBack });

          const point = leg.leg.boardingPointId ? await tx.boardingPoint.findFirst({ where: { id: leg.leg.boardingPointId, tripId: leg.trip.id } }) : null;
          if (leg.leg.boardingPointId && !point) throw new BadRequestException('نقطة التجمع لا تخص هذه الرحلة');

          // One numbering with the app's bookings; the plain client, so the counter is not held while this booking saves.
          const bookingReference = await nextBookingNumber(this.prisma);
          const hasStay = index === 0 ? quote.stay : null;
          const adjusted = leg.total !== leg.listTotal;
          const booking = await tx.booking.create({
            data: {
              bookingReference,
              groupReference,
              userId: customer.id,
              tripId: leg.trip.id,
              status: 'CONFIRMED',
              source: 'BRANCH',
              branchId,
              category,
              kind: dto.kind,
              // Sold as a fixed package: its outbound and its return both carry it.
              packageId: quote.legs.some((row) => row.trip.package) ? dto.packageId : null,
              serviceType: quote.serviceType,
              leg: leg.leg.leg,
              createdById: actor.userId,
              createdByName: actor.name ?? null,
              ...(hasStay && {
                stayHotelId: hasStay.hotelId,
                stayCheckIn: hasStay.checkIn,
                stayCheckOut: hasStay.checkOut,
                stayNights: hasStay.nights,
                roomChoice: hasStay.roomType,
              }),
              housingAmount: toSar(leg.housing),
              subtotal: toSar(leg.listTotal),
              // A counter has no coupons: a price typed by hand is the manual adjustment, kept with its reason and employee.
              discountAmount: 0,
              vatAmount: toSar(leg.vat),
              totalPrice: toSar(leg.total),
              ...(adjusted && {
                priceAdjustment: toSar(leg.total - leg.listTotal),
                priceAdjustmentReason: priceReason,
                priceAdjustedById: actor.userId,
                priceAdjustedByName: actor.name ?? null,
              }),
              boardingPointId: point?.id,
              boardingPointName: point?.name,
              boardingPointTime: point?.time,
              ...(isMultiCity(leg.trip) && { boardingCity: leg.route.boardingCity, dropOffCity: leg.route.dropOffCity }),
              idempotencyKey: keyOf(index),
              passengers: { create: passengers.map((passenger, position) => ({ ...passenger, position, seatNumber: seats[position] })) },
              // What is owed until the collections below settle it, the same as any booking paid at a counter.
              payment: { create: { amount: toSar(leg.total), currency: 'SAR', status: leg.total === 0 ? 'COMPLETED' : 'PENDING', method: null } },
            },
            include: { passengers: true },
          });
          for (const passenger of booking.passengers) {
            const ticketNumber = `TKT-${randomCode(10)}`;
            await tx.ticket.create({
              data: {
                bookingId: booking.id,
                passengerId: passenger.id,
                ticketNumber,
                signedToken: signTicketToken({ ticketNumber, tripId: leg.trip.id, seat: passenger.seatNumber }, ticketSecret),
              },
            });
          }
          await this.events.record(tx, {
            bookingId: booking.id,
            action: 'BRANCH_BOOKING_CREATED',
            actorId: actor.userId,
            after: { kind: dto.kind, category, branchId, total: toSar(leg.total), seats: picked, ...(picked.length < seats.length && { unseated: seats.length - picked.length }) },
          });
          if (adjusted) {
            // The history keeps both figures, so a changed price can always be reviewed later.
            await this.events.record(tx, {
              bookingId: booking.id,
              action: 'PRICE_OVERRIDDEN',
              actorId: actor.userId,
              reason: priceReason ?? undefined,
              before: { total: toSar(leg.listTotal) },
              after: { total: toSar(leg.total) },
            });
          }
          created.push({ id: booking.id, total: leg.total });
        }

        await this.takePayments(tx, actor, branchId, created, payments);
        await this.notifications.toBookingOwners(tx, 'BOOKING_CONFIRMED', created.map((booking) => booking.id));
        for (const booking of created) await this.notifications.toBranchStaffAboutBooking(tx, 'STAFF_NEW_BOOKING', branchId, booking.id, { exceptUserId: actor.userId });
        // Last, so a failure earlier in the booking does not burn an invoice number.
        for (const booking of created) await this.invoices.ensure(tx, booking.id);
        return groupReference;
      }, TX_OPTIONS);
      return await this.summary(group);
    } catch (err) {
      // A retry that lost the race with itself gets the booking its twin already saved.
      if (dto.idempotencyKey && err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const repeated = await this.prisma.booking.findUnique({ where: { idempotencyKey: keyOf(0) }, select: { groupReference: true } });
        if (repeated?.groupReference) return this.summary(repeated.groupReference);
      }
      throw err;
    }
  }


  /** Fills each trip's booking in turn from the payments, so a split payment still adds up on every invoice. */
  private async takePayments(tx: Db, actor: CashActor, branchId: string, bookings: { id: string; total: number }[], payments: { method: 'CASH' | 'NETWORK' | 'TRANSFER'; amount: number; reference?: string }[]) {
    const left = bookings.map((booking) => booking.total);
    for (const payment of payments) {
      let amount = halalas(payment.amount);
      for (const [index, booking] of bookings.entries()) {
        const share = Math.min(amount, left[index]);
        if (share === 0) continue;
        await this.collections.collectInTx(tx, actor, { bookingId: booking.id, method: payment.method, amount: toSar(share), branchId, reference: payment.reference, quiet: true });
        left[index] -= share;
        amount -= share;
      }
    }
  }

  /** Finds or makes the customer's account from the phone; the hotel-only stays at the counter use it too. */
  async customerFor(tx: Db, phone: string, details: CustomerDto) {
    const { name } = details;
    // The birth date and city are no longer asked at the counter; one sent by an older screen is still checked and kept.
    const birthDate = details.birthDate ? new Date(`${details.birthDate}T00:00:00.000Z`) : null;
    // Rejects dates like 02-31, which JavaScript would otherwise roll over silently, and dates still to come.
    if (birthDate && (Number.isNaN(birthDate.getTime()) || birthDate.toISOString().slice(0, 10) !== details.birthDate || birthDate > new Date())) {
      throw new BadRequestException('تاريخ ميلاد العميل غير صحيح');
    }
    // A national ID makes the nationality Saudi; an iqama cannot belong to a Saudi.
    const identity = identityData({ idType: details.idType ?? idTypeOfNumber(details.idNumber, details.nationality), idNumber: details.idNumber }, details.nationality);
    if (!identity.idType || !identity.idNumber) throw new BadRequestException('أدخل رقم هوية العميل');
    const profile = {
      nationality: ('nationality' in identity && identity.nationality) || details.nationality,
      gender: details.gender,
      ...(details.city && { city: details.city }),
      ...(birthDate && { birthDate }),
    };
    // The same document on another account is a duplicate for the customers screen to merge; the booking still goes ahead.
    const holder = await tx.user.findFirst({ where: { idType: identity.idType, idNumber: identity.idNumber, phone: { not: phone } }, select: { id: true } });
    const ownIdentity = holder ? {} : { idType: identity.idType, idNumber: identity.idNumber };

    // The customer can later sign in with this phone and find the booking in the app.
    const found = await tx.user.findUnique({ where: { phone } });
    // A duplicate merged into another account books on the account it went into.
    const existing = found?.mergedIntoId ? ((await tx.user.findUnique({ where: { id: found.mergedIntoId } })) ?? found) : found;
    if (!existing) return tx.user.create({ data: { phone, name, role: 'PASSENGER', ...profile, ...ownIdentity } });
    // What the customer saved in the app stays; the counter only fills what is still missing.
    const missing: Prisma.UserUncheckedUpdateInput = {
      ...(!existing.name && { name }),
      ...(!existing.nationality && { nationality: profile.nationality }),
      ...(!existing.city && profile.city && { city: profile.city }),
      ...(!existing.gender && { gender: profile.gender }),
      ...(!existing.birthDate && profile.birthDate && { birthDate: profile.birthDate }),
      ...(!existing.idNumber && ownIdentity),
    };
    return Object.keys(missing).length ? tx.user.update({ where: { id: existing.id }, data: missing }) : existing;
  }

  private async summary(groupReference: string) {
    const bookings = await this.prisma.booking.findMany({
      where: { groupReference },
      orderBy: { leg: 'asc' },
      select: {
        id: true,
        bookingReference: true,
        leg: true,
        kind: true,
        packageId: true,
        customPackageId: true,
        serviceType: true,
        totalPrice: true,
        boardingPointName: true,
        boardingPointTime: true,
        trip: { select: { tripCode: true, origin: true, destination: true, departureTime: true } },
        passengers: { select: { fullName: true, phone: true, seatNumber: true } },
        payment: { select: { amount: true, walletAmount: true, status: true } },
        collections: { select: { amount: true } },
      },
    });
    let total = 0;
    let remaining = 0;
    const legs = bookings.map((booking) => {
      const figures = paymentFigures(booking.payment, booking.collections);
      total += halalas(booking.totalPrice);
      remaining += figures.remaining;
      return {
        id: booking.id,
        reference: booking.bookingReference,
        leg: booking.leg,
        tripCode: booking.trip.tripCode,
        origin: booking.trip.origin,
        destination: booking.trip.destination,
        departureTime: booking.trip.departureTime,
        boardingPointName: booking.boardingPointName,
        boardingPointTime: booking.boardingPointTime,
        seats: booking.passengers.map((passenger) => passenger.seatNumber).sort(compareSeats).map(seatLabel),
        total: Number(booking.totalPrice),
      };
    });
    const first = bookings[0]?.passengers[0];
    return {
      groupReference,
      kindLabel: bookings[0] ? bookingTypeLabel(bookings[0]) : null,
      passengerName: first?.fullName ?? null,
      phone: first?.phone ?? null,
      legs,
      total: toSar(total),
      paid: toSar(total - remaining),
      remaining: toSar(remaining),
    };
  }

  // ---------------------------------------------------------------- whose branch

  /** The branch a booking is sold from. Only someone working across branches may choose it. */
  async sellingBranch(actor: CashActor, requested?: string) {
    const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { branchId: true } });
    const anyBranch = actor.permissions.includes('bookings.all_branches');
    if (requested && requested !== me?.branchId && !anyBranch) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
    const branchId = requested ?? me?.branchId;
    if (!branchId) throw new BadRequestException(anyBranch ? 'اختر الفرع الذي يُسجل منه الحجز' : 'حسابك غير مرتبط بفرع، اطلب من مديرك إضافتك إلى فرع');
    const branch = await this.prisma.branch.findUnique({ where: { id: branchId }, select: { isActive: true } });
    if (!branch) throw new NotFoundException('الفرع غير موجود');
    if (!branch.isActive) throw new ConflictException('هذا الفرع موقوف');
    return branchId;
  }

  /** Returns the branch to limit to, or null for every branch. */
  private async scope(actor: CashActor, requested?: string): Promise<string | null> {
    if (actor.permissions.includes('bookings.all_branches')) return requested || null;
    const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { branchId: true } });
    if (!me?.branchId || (requested && requested !== me.branchId)) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
    return me.branchId;
  }
}
