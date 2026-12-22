import { bookingWhere, canReachBranchIn, loadScopeFor } from '../../common/utils/permission-scope.util';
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
import { recordIntercityDue } from '../../common/utils/intercity.util';
import { normalizeSaudiPhone } from '../../common/utils/phone.util';
import { signTicketToken } from '../../common/utils/ticket-token.util';
import { allocate, BookingsService, randomCode, toSar } from '../bookings/bookings.service';
import { CashActor, CashService } from '../cash/cash.service';
import { CollectionsService } from '../cash/collections.service';
import { CreateJourneyDto, CustomerDto, JourneyQuoteDto, RebookDto, TripSearchQuery } from './branches.dto';
import { BookingCancellationService } from '../../common/services/booking-cancellation.service';
import { WalletService } from '../../common/services/wallet.service';
import { cancelledTicketsTake } from '../../common/utils/ticket-cancel.util';
import { identityData, idTypeOfNumber } from '../../common/utils/identity.util';
import { cityTripWhere, servedCity } from '../../common/utils/branch-city.util';
import { PACKAGE_MAX_PERSONS, PACKAGE_PRICE_SELECT, SoldTrip, departuresWith, isOnPackage, packageGroupTotal, packagePriceTiers, soldAs } from '../../common/utils/package-price.util';
import { seatPricing } from '../../common/utils/dynamic-pricing.util';
import { RouteTrip, boardingCities, boardingCityOfPoint, citySaleStopped, isMultiCity, pricedForRoute, resolveRoutePair, routeDestinations } from '../../common/utils/route.util';
import { assertBookingOpened, bookingOpenedWhere } from '../../common/utils/booking-opens.util';
import { compareSeats, seatLabel } from '../../common/utils/seat-label.util';
import { oneBusPerConvoy } from '../../common/utils/convoy.util';
import { assertIdsFreeOnTrips } from '../../common/utils/passenger-ids.util';
import { assertMarketerMayBook, marketerBookingKind, marketerForBooking, recordMarketerBooking, seatsAvailableWithHold, sellingMarketer } from '../marketers/marketer-booking.util';
import { assertMarketerUnderCap } from '../marketers/marketer-custody.util';

type Db = Prisma.TransactionClient;

/** An edit: the bookings it replaces, whose they are and who made them, and where a cheaper edit's difference goes. */
type EditContext = {
  bookingIds: string[];
  references: string[];
  userId: string;
  createdById: string;
  createdByName: string | null;
  reason: string;
  excess: 'WALLET' | 'CASH';
};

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
    case 'BOOKING_EDITED':
      return 'تعديل الحجز';
    case 'REBOOKED':
      return 'استُبدل بحجز معدَّل';
    case 'COLLECTION_ASSIGNED':
      return 'إسناد التحصيل';
    case 'UNCOLLECTED_DECIDED':
      return 'أُغلق المتبقي بقرار (خصم من الراتب أو إعفاء)';
    case 'UNCOLLECTED_DECISION_CANCELLED':
      return 'إلغاء قرار المتبقي';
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
    private cancellation: BookingCancellationService,
    private wallet: WalletService,
  ) {}

  // ---------------------------------------------------------------- what the screen needs

  async context(actor: CashActor) {
    // A marketer books for themselves: no branch, no drawer, no payment taken; the branches collect later.
    const seller = await sellingMarketer(this.prisma, actor);
    if (seller) {
      const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } });
      return {
        employeeName: me?.name ?? null,
        ownBranchId: null,
        canChooseBranch: false,
        canOverridePrice: false,
        canTakePayment: false,
        vatRate: await this.invoices.vatRate(this.prisma),
        branches: [],
        marketer: { code: seller.code, name: seller.name, employeeName: seller.employeeName, rights: seller.rights, powers: seller.powers },
      };
    }
    const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true, branchId: true } });
    // bookings.create «مدينته»: any branch of their cities; every branch for cities.all; otherwise their own.
    const sellScope = await loadScopeFor(this.prisma, actor, 'bookings.create');
    const anyBranch = sellScope.kind !== 'BRANCH';
    const branches = await this.prisma.branch.findMany({
      where: { isActive: true, ...(sellScope.kind === 'CITY' ? { id: { in: sellScope.branchIds } } : sellScope.kind === 'BRANCH' ? { id: me?.branchId ?? '' } : {}) },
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

  async seatMap(tripId: string, freeFor?: string) {
    const rules = await this.appSettings.panelSales();
    const trip = await this.prisma.trip.findFirst({
      where: {
        id: tripId,
        channelBranch: true,
        ...(!rules.afterSalesClosed && { salesClosedAt: null }),
        ...(rules.afterDeparture ? { OR: [{ tripStatus: 'PUBLISHED' as const }, panelDepartedOpenWhere] } : { tripStatus: 'PUBLISHED' as const }),
      },
      select: { id: true, totalSeats: true, availableSeats: true, seatLayout: true, familyRows: true, busId: true, singlesOverflowPercent: true, reverseOfTripId: true, reverseTrip: { select: { id: true } }, seats: { select: { seatNumber: true, isBooked: true, heldUntil: true } } },
    });
    if (!trip) throw new NotFoundException('الرحلة غير موجودة');
    // The booking being edited gives its seats back when it is saved, so they show as free for it: on this trip, and the
    // places its legs hold on this trip as their linked way back or way out.
    const ownSeats = new Set<string>();
    const ownBookings: string[] = [];
    if (freeFor) {
      const linked = [tripId, trip.reverseOfTripId, trip.reverseTrip?.id].filter((id): id is string => !!id);
      for (const booking of await this.editedGroup(this.prisma, freeFor)) {
        if (!linked.includes(booking.tripId)) continue;
        ownBookings.push(booking.id);
        booking.passengers.forEach((p) => p.seatNumber && ownSeats.add(p.seatNumber));
      }
    }
    const now = new Date();
    const { range: singles, soloPolicy } = await this.appSettings.seatRules(trip.busId, trip);
    const limits = await this.bookings.seatNeighbourLimits(this.prisma, trip, ownBookings);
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
            status: seat.isBooked && !ownSeats.has(seat.seatNumber) ? 'booked' : held ? 'held' : 'available',
            heldUntil: held ? seat.heldUntil : null,
            singles: isSinglesSeat(seat.seatNumber, singles),
            // The neighbour rule: WOMEN_ONLY beside a woman travelling alone, NOT_SOLO_WOMAN beside a man.
            neighbourLimits: limits[seat.seatNumber] ?? [],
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
  async findCustomer(phoneText: string, actor?: Parameters<typeof loadScopeFor>[1]) {
    const phone = normalizeSaudiPhone(phoneText);
    const local = phone.slice(4);
    // «فرعه / مدينته» (branch-scope-plan decision 2): the exact full mobile always fills the form from the customer's own
    // record, but the history lists only the bookings in reach of bookings.create / bookings.view (their branch, or their
    // cities' branches when held «مدينته»), never another branch's.
    const reach = bookingWhere(await loadScopeFor(this.prisma, actor, ['bookings.create', 'bookings.view']));
    // A companion booked under someone else's account can still be found by the phone typed for them.
    const where: Prisma.BookingWhereInput = { AND: [{ OR: [{ user: { phone } }, { passengers: { some: { phone: { in: [phone, `0${local}`, local, `966${local}`] } } } }] }, reach] };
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
    const reach = await this.scope(actor, branchId);
    // By the last thing that happened, so a booking someone just changed comes back to the top.
    const latest = await this.prisma.$queryRaw<{ bookingId: string }[]>`
      SELECT e."bookingId", MAX(e."createdAt") AS "at"
      FROM "BookingEvent" e
      JOIN "Booking" b ON b."id" = e."bookingId"
      WHERE b."source" = 'BRANCH' AND (${reach === null}::boolean OR b."branchId" = ANY(${reach ?? []}::text[]))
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

  async quote(dto: JourneyQuoteDto, actor?: CashActor) {
    const quote = await this.computeQuote(this.prisma, dto);
    // A marketer learns before saving that this kind of booking is not switched on for them.
    const seller = actor ? await sellingMarketer(this.prisma, actor) : null;
    if (seller) assertMarketerMayBook(seller, marketerBookingKind(dto.packageId, quote.serviceType));
    return quote.publicQuote;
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

  // ---------------------------------------------------------------- editing a booking

  /**
   * The bookings one edit replaces: the booking and, when it is one leg of a round trip, the other leg too. A package's
   * legs are edited from their own screen, so they are not gathered here.
   */
  private async editedGroup(db: Db, bookingId: string) {
    const select = {
      id: true, bookingReference: true, groupReference: true, tripId: true, userId: true, status: true, kind: true, leg: true, category: true, serviceType: true,
      packageId: true, customPackageId: true, branchId: true, source: true, createdById: true, createdByName: true, totalPrice: true,
      boardingPointId: true, boardingCity: true, dropOffCity: true, stayHotelId: true, stayCheckIn: true, stayCheckOut: true, stayNights: true, roomChoice: true,
      passengers: { where: { cancelled: false }, orderBy: { position: 'asc' as const }, select: { fullName: true, nationalId: true, gender: true, nationality: true, phone: true, seatNumber: true } },
    } satisfies Prisma.BookingSelect;
    const booking = await db.booking.findUnique({ where: { id: bookingId }, select });
    if (!booking) throw new NotFoundException('الحجز غير موجود');
    const legs = booking.groupReference && !booking.packageId && !booking.customPackageId
      ? await db.booking.findMany({ where: { groupReference: booking.groupReference, status: { not: 'CANCELLED' }, packageId: null, customPackageId: null }, select, orderBy: { leg: 'asc' } })
      : [booking];
    return legs.length ? legs : [booking];
  }

  /** Refuses what cannot be edited, with the reason. */
  private async assertEditable(db: Db, legs: Awaited<ReturnType<BranchBookingsService['editedGroup']>>) {
    for (const leg of legs) {
      if (leg.status === 'CANCELLED') throw new BadRequestException(`الحجز ${leg.bookingReference} ملغى`);
      if (leg.packageId || leg.customPackageId) throw new BadRequestException('حجز الباقة يُعدَّل من صفحة الحجز (المقاعد والركاب)، ولا يُستبدل من هنا');
      if (leg.status === 'BOARDED' || (await db.ticket.count({ where: { bookingId: leg.id, isBoarded: true } })) > 0) {
        throw new BadRequestException(`صعد ركاب الحجز ${leg.bookingReference}، فلا يُعدَّل`);
      }
    }
    if (new Set(legs.map((leg) => leg.userId)).size > 1) throw new BadRequestException('رحلتا هذا الحجز لعميلين مختلفين، عدّل كل واحدة من صفحتها');
  }

  /** What the customer paid on a booking and still holds there, in halalas: the amount its cancellation would give back in full. */
  private async heldOn(db: Db, bookingId: string) {
    const booking = await db.booking.findUniqueOrThrow({
      where: { id: bookingId },
      select: { payment: true, compensation: { select: { amount: true } }, collections: { select: { amount: true } } },
    });
    const { received, wallet } = paymentFigures(booking.payment, booking.collections);
    return Math.max(0, received + wallet - halalas(booking.compensation?.amount ?? 0) - (await cancelledTicketsTake(db, bookingId)));
  }

  /** The cash taken for a booking that is still in a drawer (received less refunded), in halalas. */
  private async cashOn(db: Db, bookingId: string) {
    const groups = await db.cashMovement.groupBy({ by: ['type'], where: { bookingId, type: { in: ['BOOKING_RECEIPT', 'BOOKING_REFUND'] } }, _sum: { amount: true } });
    const sum = (type: string) => halalas(groups.find((row) => row.type === type)?._sum.amount ?? 0);
    return Math.max(0, sum('BOOKING_RECEIPT') - sum('BOOKING_REFUND'));
  }

  /** Everything the counter form needs to open on an existing booking, ready to be changed. */
  async editSource(actor: CashActor, bookingId: string) {
    const legs = await this.editedGroup(this.prisma, bookingId);
    await this.assertEditable(this.prisma, legs);
    await this.assertMaySee(actor, legs[0].branchId);
    const first = legs[0];
    const customer = await this.prisma.user.findUniqueOrThrow({ where: { id: first.userId }, select: { name: true, phone: true, idType: true, idNumber: true, nationality: true, gender: true, city: true, birthDate: true } });
    const held = (await Promise.all(legs.map((leg) => this.heldOn(this.prisma, leg.id)))).reduce((sum, value) => sum + value, 0);
    const total = legs.reduce((sum, leg) => sum + halalas(leg.totalPrice), 0);
    const cash = (await Promise.all(legs.map((leg) => this.cashOn(this.prisma, leg.id)))).reduce((sum, value) => sum + value, 0);
    const stayLeg = legs.find((leg) => leg.stayHotelId);
    return {
      bookingIds: legs.map((leg) => leg.id),
      references: legs.map((leg) => leg.bookingReference),
      kind: first.kind,
      category: first.category,
      withVisits: legs.some((leg) => leg.serviceType === 'WITH_VISITS' || leg.serviceType === 'WITH_HOTEL_VISITS'),
      branchId: first.branchId,
      source: first.source,
      createdByName: first.createdByName,
      legs: legs.map((leg) => ({
        id: leg.id,
        leg: leg.leg,
        tripId: leg.tripId,
        seats: leg.passengers.map((p) => p.seatNumber ?? ''),
        boardingPointId: leg.boardingPointId,
        boardingCity: leg.boardingCity,
        dropOffCity: leg.dropOffCity,
      })),
      passengers: first.passengers.map((p) => ({ fullName: p.fullName, nationalId: p.nationalId, gender: p.gender, nationality: p.nationality })),
      customer: { ...customer, birthDate: customer.birthDate ? customer.birthDate.toISOString().slice(0, 10) : null },
      stay: stayLeg && {
        hotelId: stayLeg.stayHotelId,
        roomType: stayLeg.roomChoice,
        nights: stayLeg.stayNights,
        checkIn: stayLeg.stayCheckIn?.toISOString().slice(0, 10) ?? null,
      },
      total: toSar(total),
      /** What the customer has paid and carries over to the edited booking. */
      paid: toSar(held),
      /** Of what was paid, the cash still in a drawer: the most an edit that costs less can hand back in cash. */
      cashPaid: toSar(Math.min(cash, held)),
    };
  }

  /** A booking another branch sold stays out of reach of whoever edits only their own branch (bookings.rebook «مدينته»: their cities' branches). */
  private async assertMaySee(actor: CashActor, branchId: string | null) {
    const scope = await loadScopeFor(this.prisma, actor, ['bookings.rebook']);
    if (scope.kind === 'ALL' || (scope.kind === 'CITY' && canReachBranchIn(scope, branchId))) return;
    const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { branchId: true } });
    if (!branchId || branchId !== me?.branchId) throw new ForbiddenException('هذا الحجز ليس من حجوزات فرعك');
  }

  /**
   * Replaces a booking with its edited version in one go: the old one is cancelled with what was paid credited to the
   * customer's wallet, and the new one is paid from that credit first. A dearer edit leaves the rest owed or collects it now;
   * a cheaper one leaves the difference in the wallet or hands it back in cash from the employee's box.
   */
  async rebook(actor: CashActor, bookingId: string, dto: RebookDto) {
    const legs = await this.editedGroup(this.prisma, bookingId);
    await this.assertEditable(this.prisma, legs);
    await this.assertMaySee(actor, legs[0].branchId);
    return this.create(actor, dto, {
      bookingIds: legs.map((leg) => leg.id),
      references: legs.map((leg) => leg.bookingReference),
      userId: legs[0].userId,
      // The booking stays the work of whoever made it; the edit is recorded under the editor in its history.
      createdById: legs[0].createdById ?? actor.userId,
      createdByName: legs[0].createdById ? legs[0].createdByName : actor.name ?? null,
      reason: dto.reason,
      excess: dto.excess ?? 'WALLET',
    });
  }

  // ---------------------------------------------------------------- saving

  async create(actor: CashActor, dto: CreateJourneyDto, edit?: EditContext) {
    const payments = dto.payments ?? [];
    if (payments.length > 0 && !actor.permissions.includes('collections.collect')) {
      throw new ForbiddenException('ليست لديك صلاحية تحصيل الدفعات، سجّل الحجز دون دفع');
    }
    if (new Set(payments.map((payment) => payment.method)).size !== payments.length) throw new BadRequestException('طريقة الدفع مكررة');
    if (dto.passengers.length !== dto.legs[0]?.seats.length) throw new BadRequestException('عدد الركاب يجب أن يساوي عدد المقاعد');

    // A marketer's own booking: unpaid, from no branch, credited to them; the branches collect it.
    const seller = edit ? null : await sellingMarketer(this.prisma, actor);
    if (seller && payments.length > 0) throw new ForbiddenException('المسوّق لا يستلم دفعات عند الحجز، يُسجَّل الحجز غير مدفوع ثم يحصّله الفرع أو يحصّله المسوّق في عهدته إن كان مسموحًا له');
    // A marketer set to stop booking past their custody cap books nothing until they hand it in.
    if (seller) await assertMarketerUnderCap(this.prisma, this.appSettings, seller);
    // A marketer allowed to book directly confirms at once; any other waits for a cashier's approval.
    const awaitsApproval = !!seller && !seller.powers.direct;
    const branchId = seller ? null : await this.sellingBranch(actor, dto.branchId);
    // A cheaper edit handed back in cash leaves the employee's box too.
    const takesCash = payments.some((payment) => payment.method === 'CASH') || edit?.excess === 'CASH';
    if (takesCash) await this.cash.assertBranchAccess(actor, branchId!);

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
        const drawer = takesCash ? await this.cash.openDrawer(tx, branchId!, actor) : null;
        // The city that sold it: the branch's. A marketer's booking (no branch) is sold for the trip's own city.
        const sellingCity = branchId ? (await tx.branch.findUnique({ where: { id: branchId }, select: { cityId: true } }))?.cityId ?? null : null;
        await lockTripsWithLinked(tx, dto.legs.map((leg) => leg.tripId));
        // The marketer who brought the customer, checked here so a suspended code never reaches a saved booking.
        const credit = seller
          ? { marketer: { id: seller.id, code: seller.code, employeeId: seller.employeeId }, hold: null }
          : await marketerForBooking(tx, { code: dto.marketerCode, employeeId: dto.marketerEmployeeId, holdId: dto.marketerHoldId, editedBookingId: edit?.bookingIds[0] });

        const quote = await this.computeQuote(tx, dto);
        if (seller) assertMarketerMayBook(seller, marketerBookingKind(dto.packageId, quote.serviceType));
        // An edit gives back the old booking first, so its seats, places and travellers' IDs are free for the new one,
        // and carries what was paid over to it.
        const carried = edit ? await this.releaseEdited(tx, actor, branchId!, edit, quote.total) : 0;
        // After the trips are locked, so two counters typing the same ID at once cannot both get through.
        await assertIdsFreeOnTrips(tx, dto.legs.map((leg) => leg.tripId), passengers.map((passenger) => passenger.nationalId));
        const changed = quote.total !== quote.listTotal;
        if (changed && !actor.permissions.includes('bookings.price_override')) throw new ForbiddenException('ليست لديك صلاحية تعديل سعر الحجز');
        // A price that is not the listed one must say why, so whoever reads the booking later can see the reason.
        const priceReason = dto.priceReason?.trim() || null;
        if (changed && !priceReason) throw new BadRequestException('اكتب سبب تعديل السعر');
        const paying = payments.reduce((sum, payment) => sum + halalas(payment.amount), 0);
        if (paying > quote.total - carried) throw new BadRequestException(`مجموع الدفعات أكبر من المتبقي على الحجز (${toSar(quote.total - carried)} ر.س)`);

        const customer = await this.customerFor(tx, phone, dto.customer);
        // The paid money waits in this customer's wallet, so the edited booking stays theirs.
        if (edit && customer.id !== edit.userId) throw new BadRequestException('لا يُغيَّر العميل في تعديل الحجز، أبقِ رقم جواله كما هو');
        // What was carried over pays each leg in proportion to its price.
        const walletShares = carried > 0 ? allocate(carried, quote.legs.map((leg) => leg.total)) : quote.legs.map(() => 0);
        const groupReference = `GRP-${randomCode(10)}`;
        const now = new Date();
        const created: { id: string; total: number }[] = [];
        // The seats each leg of this journey took, so its return leg does not count its own outbound's seats as taken.
        const journeySeats = new Map<string, string[]>();

        for (const [index, leg] of quote.legs.entries()) {
          // Seats a marketer's approved request holds are this counter's to complete.
          const available = seatsAvailableWithHold(actor.userId, now, leg.trip.id, credit.hold);
          // Only the seats typed by staff are taken: a passenger left without one is saved without a seat, and the office
          // gives them one later from the booking's page. The system never picks a seat on its own.
          const seats: (string | null)[] = leg.seats.map((seat) => seat || null);
          const picked = seats.filter((seat): seat is string => !!seat);
          if (passengers.length > leg.trip.maxSeatsPerBooking) throw new BadRequestException(`الحد الأقصى ${leg.trip.maxSeatsPerBooking} مقاعد في الحجز الواحد`);
          await this.bookings.assertSeatRules(leg.trip, picked, category, passengers.map((passenger) => passenger.gender ?? null), true);
          await this.bookings.assertSoloWomanRule(tx, leg.trip, seats.map((seat, i) => ({ seat, gender: passengers[i]?.gender ?? null })), passengers.length);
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
              // A marketer's own booking holds its seats unconfirmed until a cashier approves it.
              status: awaitsApproval ? 'PENDING' : 'CONFIRMED',
              source: 'BRANCH',
              branchId,
              sellingCityId: sellingCity ?? (await tx.trip.findUniqueOrThrow({ where: { id: leg.trip.id }, select: { ownerCityId: true } })).ownerCityId,
              ...(drawer && { cashierSessionId: drawer.id }),
              ...(awaitsApproval && { marketerApproval: 'PENDING' as const }),
              ...(seller &&
                !awaitsApproval && {
                  marketerApproval: 'APPROVED' as const,
                  marketerApprovedById: actor.userId,
                  marketerApprovedByName: `حجز مباشر من المسوّق ${seller.employeeName ?? seller.name}`,
                  marketerApprovedAt: new Date(),
                }),
              category,
              kind: dto.kind,
              // Sold as a fixed package: its outbound and its return both carry it.
              packageId: quote.legs.some((row) => row.trip.package) ? dto.packageId : null,
              serviceType: quote.serviceType,
              leg: leg.leg.leg,
              createdById: edit?.createdById ?? actor.userId,
              createdByName: edit ? edit.createdByName : actor.name ?? null,
              ...(credit.marketer && { marketerId: credit.marketer.id, marketerCode: credit.marketer.code, marketerEmployeeId: credit.marketer.employeeId }),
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
              walletAmount: toSar(walletShares[index]),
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
              // An edit's carried-over money is its wallet part; what is left is owed like any counter booking.
              payment: {
                create: {
                  amount: toSar(leg.total - walletShares[index]),
                  walletAmount: toSar(walletShares[index]),
                  currency: 'SAR',
                  status: leg.total - walletShares[index] === 0 ? 'COMPLETED' : 'PENDING',
                  method: walletShares[index] > 0 && leg.total === walletShares[index] ? 'wallet_balance' : null,
                },
              },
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
          // What the payments below still have to fill: the leg less what the edit carried over.
          created.push({ id: booking.id, total: leg.total - walletShares[index] });
        }

        if (created[0]) await recordMarketerBooking(tx, { ...credit, customerId: customer.id, bookingId: created[0].id });
        if (edit) await this.carryOver(tx, actor, edit, created.map((row) => row.id), carried, walletShares, quote.legs.map((leg) => leg.total - leg.housing));
        if (payments.length > 0) await this.takePayments(tx, actor, branchId!, created, payments);
        // Another city's trip sold here: what this city owes the trip's city, once the money is in.
        for (const row of created) await recordIntercityDue(tx, row.id);
        // The bookings an edit replaced were cancelled and their money carried over: their dues are reversed.
        if (edit) for (const id of edit.bookingIds) await recordIntercityDue(tx, id, 'تعديل الحجز');
        // A marketer's booking is confirmed to the customer, and invoiced, only once a cashier approves it.
        if (!awaitsApproval) await this.notifications.toBookingOwners(tx, 'BOOKING_CONFIRMED', created.map((booking) => booking.id));
        if (!edit && branchId) for (const booking of created) await this.notifications.toBranchStaffAboutBooking(tx, 'STAFF_NEW_BOOKING', branchId, booking.id, { exceptUserId: actor.userId });
        // Last, so a failure earlier in the booking does not burn an invoice number.
        if (!awaitsApproval) for (const booking of created) await this.invoices.ensure(tx, booking.id);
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

  /**
   * An edit's first half: cancels the bookings it replaces, everything paid on them credited to the customer's wallet, less
   * what a cheaper edit hands back in cash now (from the cash those bookings took, through the employee's box). Returns, in
   * halalas, how much of the credit pays the edited booking: what was paid, up to its new price.
   */
  private async releaseEdited(tx: Db, actor: CashActor, branchId: string, edit: EditContext, newTotal: number) {
    for (const id of edit.bookingIds) await this.events.lock(tx, id);
    const held = await Promise.all(edit.bookingIds.map((id) => this.heldOn(tx, id)));
    const totalHeld = held.reduce((sum, value) => sum + value, 0);
    const excess = Math.max(0, totalHeld - newTotal);
    const cashBack = edit.bookingIds.map(() => 0);
    if (edit.excess === 'CASH' && excess > 0) {
      const cash = await Promise.all(edit.bookingIds.map(async (id, index) => Math.min(await this.cashOn(tx, id), held[index])));
      const cashTotal = cash.reduce((sum, value) => sum + value, 0);
      if (cashTotal < excess) {
        throw new BadRequestException(`دُفع من هذا الحجز نقدًا ${toSar(cashTotal)} ر.س فقط، فلا يُرد نقدًا أكثر منه. اختر إبقاء الفرق (${toSar(excess)} ر.س) في محفظة العميل`);
      }
      let left = excess;
      cash.forEach((value, index) => {
        cashBack[index] = Math.min(value, left);
        left -= cashBack[index];
      });
    }
    for (const [index, id] of edit.bookingIds.entries()) {
      await this.cancellation.cancel(tx, id, {
        refundAmount: toSar(held[index] - cashBack[index]),
        refundDestination: 'WALLET',
        reviewedById: actor.userId,
        note: `تعديل الحجز: ${edit.reason}`,
        rebook: true,
      });
      if (cashBack[index] > 0) await this.cash.recordBookingRefund(tx, actor, { branchId, bookingId: id, amount: toSar(cashBack[index]) });
    }
    const credited = totalHeld - cashBack.reduce((sum, value) => sum + value, 0);
    return Math.min(credited, newTotal);
  }

  /** An edit's second half: the carried-over credit leaves the wallet for the new booking, and both versions name each other. */
  private async carryOver(tx: Db, actor: CashActor, edit: EditContext, newIds: string[], carried: number, shares: number[], transportByLeg: number[]) {
    const created = await tx.booking.findMany({ where: { id: { in: newIds } }, select: { id: true, bookingReference: true, totalPrice: true } });
    const newRefs = newIds.map((id) => created.find((row) => row.id === id)?.bookingReference ?? '');
    if (carried > 0) {
      const transport = transportByLeg.reduce((sum, value) => sum + Math.max(0, value), 0);
      const debit = await this.wallet.applyDetailed(tx, {
        userId: edit.userId,
        amount: -toSar(carried),
        // Only the tickets' part may come from transport-only credit; the stay is paid from ordinary money.
        transportAmount: toSar(Math.min(carried, transport)),
        type: 'DEBIT_SPENT',
        description: `تعديل الحجز ${edit.references.join(' و ')} إلى ${newRefs.join(' و ')}`,
        bookingId: newIds[0],
        createdById: actor.userId,
      });
      // Kept on each payment, so cancelling the new booking later gives transport-only credit back as such.
      const transportShares = allocate(halalas(debit.transportAmount), shares.some((value) => value > 0) ? shares : shares.map(() => 1));
      for (const [index, id] of newIds.entries()) {
        if (transportShares[index] > 0) await tx.payment.update({ where: { bookingId: id }, data: { walletTransportAmount: toSar(transportShares[index]) } });
      }
    }
    for (const [index, id] of newIds.entries()) {
      await this.events.record(tx, {
        bookingId: id,
        action: 'BOOKING_EDITED',
        actorId: actor.userId,
        reason: edit.reason,
        before: { references: edit.references },
        after: { carried: toSar(shares[index]) },
      });
    }
    // إسناد التحصيل: the edited booking's collection stays with the same employee, so the new version carries the assignment.
    const assigned = await tx.booking.findFirst({
      where: { id: { in: edit.bookingIds }, collectionAssigneeId: { not: null } },
      select: { collectionAssigneeId: true, collectionAssigneeName: true, collectionAssignedById: true, collectionAssignedByName: true, collectionAssignedAt: true, collectionAssignNote: true },
    });
    if (assigned) {
      await tx.booking.updateMany({ where: { id: { in: newIds } }, data: assigned });
      for (const id of newIds) {
        await this.events.record(tx, {
          bookingId: id,
          action: 'COLLECTION_ASSIGNED',
          actorId: actor.userId,
          before: { assignee: null },
          after: { assignee: assigned.collectionAssigneeName, note: assigned.collectionAssignNote, carriedFrom: edit.references },
        });
      }
    }
    for (const id of edit.bookingIds) {
      await this.events.record(tx, { bookingId: id, action: 'REBOOKED', actorId: actor.userId, reason: edit.reason, after: { references: newRefs, bookingIds: newIds } });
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

  // ---------------------------------------------------------------- a marketer's bookings waiting for a cashier

  /**
   * Bookings marketers made themselves, waiting for a cashier: trips (one row per booking group) and hotel-only stays.
   * A marketer belongs to no branch, so every counter sees them; the first cashier to answer decides.
   */
  async marketerApprovals() {
    const [bookings, stays] = await Promise.all([
      this.prisma.booking.findMany({
        where: { marketerApproval: 'PENDING', status: { not: 'CANCELLED' } },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          groupReference: true,
          bookingReference: true,
          leg: true,
          kind: true,
          serviceType: true,
          packageId: true,
          totalPrice: true,
          createdAt: true,
          createdByName: true,
          marketerCode: true,
          marketer: { select: { name: true } },
          marketerEmployee: { select: { name: true } },
          user: { select: { name: true, phone: true } },
          package: { select: { name: true } },
          trip: { select: { tripCode: true, origin: true, destination: true, departureTime: true } },
          passengers: { where: { cancelled: false }, select: { fullName: true, seatNumber: true } },
        },
      }),
      this.prisma.stayBooking.findMany({
        where: { marketerApproval: 'PENDING', status: { not: 'CANCELLED' } },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          reference: true,
          totalPrice: true,
          createdAt: true,
          createdByName: true,
          marketerCode: true,
          checkIn: true,
          nights: true,
          guests: true,
          rooms: true,
          marketer: { select: { name: true } },
          marketerEmployee: { select: { name: true } },
          user: { select: { name: true, phone: true } },
          hotel: { select: { name: true, city: true } },
        },
      }),
    ]);
    const groups = new Map<string, typeof bookings>();
    for (const row of bookings) {
      const key = row.groupReference ?? row.id;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    const trips = [...groups].map(([groupReference, legs]) => {
      const first = legs[0];
      return {
        kind: 'TRIP' as const,
        key: groupReference,
        reference: first.bookingReference,
        createdAt: first.createdAt,
        marketer: { code: first.marketerCode, name: first.marketer?.name ?? null, employeeName: first.marketerEmployee?.name ?? null, bookedBy: first.createdByName },
        customer: first.user,
        packageName: first.package?.name ?? null,
        serviceType: first.serviceType,
        total: toSar(legs.reduce((sum, leg) => sum + halalas(leg.totalPrice), 0)),
        legs: legs.map((leg) => ({
          id: leg.id,
          reference: leg.bookingReference,
          leg: leg.leg,
          trip: leg.trip,
          passengers: leg.passengers,
        })),
      };
    });
    const stayRows = stays.map((stay) => ({
      kind: 'STAY' as const,
      key: stay.id,
      reference: stay.reference,
      createdAt: stay.createdAt,
      marketer: { code: stay.marketerCode, name: stay.marketer?.name ?? null, employeeName: stay.marketerEmployee?.name ?? null, bookedBy: stay.createdByName },
      customer: stay.user,
      total: Number(stay.totalPrice),
      hotel: stay.hotel,
      checkIn: stay.checkIn,
      nights: stay.nights,
      guests: stay.guests,
      rooms: stay.rooms,
    }));
    return [...trips, ...stayRows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  /** How many wait, for the counter's badge. */
  async marketerApprovalsCount() {
    const [trips, stays] = await Promise.all([
      this.prisma.booking.groupBy({ by: ['groupReference'], where: { marketerApproval: 'PENDING', status: { not: 'CANCELLED' } } }),
      this.prisma.stayBooking.count({ where: { marketerApproval: 'PENDING', status: { not: 'CANCELLED' } } }),
    ]);
    return { count: trips.length + stays };
  }

  /** The marketer's legs of one group still waiting, locked; refuses when another cashier answered first. */
  private async waitingLegs(tx: Prisma.TransactionClient, groupReference: string) {
    const rows = await tx.booking.findMany({ where: { OR: [{ groupReference }, { id: groupReference }], marketerApproval: 'PENDING', status: { not: 'CANCELLED' } }, select: { id: true }, orderBy: { leg: 'asc' } });
    if (rows.length === 0) throw new ConflictException('هذا الحجز لم يعد ينتظر الموافقة، ربما ردّ عليه كاشير آخر');
    return rows.map((row) => row.id);
  }

  /**
   * A cashier approves a marketer's booking: it is confirmed, invoiced and sent to the customer, still unpaid, and waits
   * in the collections for the customer to pay at a branch. The cashier who approved is kept on the booking.
   */
  async approveMarketerBooking(actor: CashActor, groupReference: string) {
    await this.prisma.$transaction(async (tx) => {
      const ids = await this.waitingLegs(tx, groupReference);
      for (const id of ids) await this.events.lock(tx, id);
      const { count } = await tx.booking.updateMany({
        where: { id: { in: ids }, marketerApproval: 'PENDING' },
        data: { status: 'CONFIRMED', marketerApproval: 'APPROVED', marketerApprovedById: actor.userId, marketerApprovedByName: actor.name ?? null, marketerApprovedAt: new Date() },
      });
      if (count !== ids.length) throw new ConflictException('هذا الحجز لم يعد ينتظر الموافقة، ربما ردّ عليه كاشير آخر');
      for (const id of ids) await this.events.record(tx, { bookingId: id, action: 'MARKETER_APPROVED', actorId: actor.userId });
      await this.notifications.toBookingOwners(tx, 'BOOKING_CONFIRMED', ids);
      for (const id of ids) await this.invoices.ensure(tx, id);
    }, TX_OPTIONS);
    const first = await this.prisma.booking.findFirst({ where: { OR: [{ groupReference }, { id: groupReference }] }, select: { groupReference: true } });
    return first?.groupReference ? this.summary(first.groupReference) : { ok: true };
  }

  /** A cashier declines a marketer's booking: it is cancelled (nothing was paid) and its seats are freed. */
  async declineMarketerBooking(actor: CashActor, groupReference: string, reason: string) {
    const note = reason?.trim();
    if (!note) throw new BadRequestException('اكتب سبب رفض الحجز');
    await this.prisma.$transaction(async (tx) => {
      const ids = await this.waitingLegs(tx, groupReference);
      for (const id of ids) {
        await this.cancellation.cancel(tx, id, { refundAmount: 0, reviewedById: actor.userId, note: `رفض حجز المسوّق: ${note}`, customerNote: note });
        await tx.booking.update({
          where: { id },
          data: { marketerApproval: 'DECLINED', marketerApprovedById: actor.userId, marketerApprovedByName: actor.name ?? null, marketerApprovedAt: new Date(), marketerDeclineReason: note },
        });
        await this.events.record(tx, { bookingId: id, action: 'MARKETER_DECLINED', actorId: actor.userId, reason: note });
      }
    }, TX_OPTIONS);
    return { ok: true };
  }

  // ---------------------------------------------------------------- whose branch

  /** The branch a booking is sold from. Only someone working across branches may choose it. */
  async sellingBranch(actor: CashActor, requested?: string) {
    const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { branchId: true } });
    // bookings.create «مدينته»: any branch of their cities; every branch for cities.all; otherwise their own.
    const sellScope = await loadScopeFor(this.prisma, actor, 'bookings.create');
    const anyBranch = sellScope.kind !== 'BRANCH';
    if (requested && requested !== me?.branchId && !canReachBranchIn(sellScope, requested)) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
    const branchId = requested ?? me?.branchId;
    if (!branchId) throw new BadRequestException(anyBranch ? 'اختر الفرع الذي يُسجل منه الحجز' : 'حسابك غير مرتبط بفرع، اطلب من مديرك إضافتك إلى فرع');
    const branch = await this.prisma.branch.findUnique({ where: { id: branchId }, select: { isActive: true } });
    if (!branch) throw new NotFoundException('الفرع غير موجود');
    if (!branch.isActive) throw new ConflictException('هذا الفرع موقوف');
    return branchId;
  }

  /** Returns the branches to limit to, or null for every branch (bookings.view «مدينته»: their cities' branches). */
  private async scope(actor: CashActor, requested?: string): Promise<string[] | null> {
    const scope = await loadScopeFor(this.prisma, actor, ['bookings.view', 'bookings.list', 'bookings.create']);
    if (scope.kind === 'ALL') return requested ? [requested] : null;
    if (requested) {
      if (!canReachBranchIn(scope, requested)) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
      return [requested];
    }
    if (scope.kind === 'CITY') return scope.branchIds;
    if (!scope.branchId) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
    return [scope.branchId];
  }
}
