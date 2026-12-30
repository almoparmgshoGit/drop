import { assertTripAccountOpen } from '../../common/utils/trip-account-lock.util';
import { hiddenTripIds } from '../../common/utils/trip-account-lock.util';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Prisma, TripCalendar, TripLiveStatus, TripScheduleType } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { MADINAH_PLACES, TripMetricsService, UMRAH_PLACES, placeWhere } from '../../common/services/trip-metrics.service';
import { BookingCancellationService } from '../../common/services/booking-cancellation.service';
import { LoyaltyService } from '../../common/services/loyalty.service';
import { NotificationsService, tripValues } from '../../common/services/notifications.service';
import { TicketAlertsService } from '../../common/services/ticket-alerts.service';
import { TicketCompensationService } from '../../common/services/ticket-compensation.service';
import { RoomAllocationService } from '../../common/services/room-allocation.service';
import { BOOKING_TYPES, includesHousing, isLandmarkTour } from '../../common/utils/booking-types.util';
import { BOOKING_TYPE_LABELS } from '../../common/booking-type-labels';
import { HousingTerms, startingSeatPrice } from '../../common/utils/housing-price.util';
import { normalizePricingRules, PricedSeatTrip, seatPricingSar } from '../../common/utils/dynamic-pricing.util';
import { CREW_WINDOW_SELECT, MAX_CREW_OPENS_BEFORE_MINUTES, crewWindow } from '../../common/utils/crew-window.util';
import { seatLayoutFor, seatNumbersOf, storedSeatLayout, tripSeatLayout } from '../../common/utils/bus-layout.util';
import { applySeatLayout } from '../../common/utils/trip-seats.util';
import { bookedOnTrips, goOnlyBookings, lockTripsWithLinked, manifestSeatsByTrip, returningBookingIds, ridingBackSeats, seatlessRiders } from '../../common/utils/linked-seats.util';
import { tripRatingSummaries } from '../../common/utils/trip-ratings.util';
import { RIYADH_OFFSET_MS, addDays, formatRiyadhDate, formatRiyadhTime, riyadhDate, riyadhDayRange, riyadhMonth, riyadhMonthRange, startOfRiyadhMonth, toHijriLabel } from '../../common/utils/time.util';
import { bookingOpenedWhere, bookingOpensAtFor, startOfNextRiyadhMonth } from '../../common/utils/booking-opens.util';
import { applyBusServices, busServiceRows } from '../../common/utils/bus-services.util';
import { fillContractRent, outboundShare, rememberBusRate, rentQuote, syncTripRent } from '../../common/utils/contract-rent.util';
import { WEEKLY_HORIZON_DAYS, nextWeeklyDate, nextYearlyDate, riyadhWeekday } from '../../common/utils/recurrence.util';
import { AppSettingsService } from '../../common/services/app-settings.service';

type MonthlySchedule = Awaited<ReturnType<AppSettingsService['monthlySchedule']>>;
import { imageTypeOf } from '../../common/utils/image-type.util';
import { GALLERY_SELECT } from '../../common/utils/gallery.util';
import { TAX_RECORDS_KEPT_MESSAGE, taxRecordsDeletable } from '../../common/utils/tax-records.util';
import { CreateTripDto, OpenReverseTripDto, TripBusAssignmentDto, UpdateTripDto } from './trips.dto';
import { assertTripFitsPackage } from '../../common/utils/package-window.util';
import { PACKAGE_PRICE_SELECT, PackagePrices, departuresWith, packagePriceTiers, soldAs } from '../../common/utils/package-price.util';
import { cityTripWhere, servedCity } from '../../common/utils/branch-city.util';
import { loadCityAccess, scopedCityIds } from '../../common/utils/city-scope.util';
import { recordIntercityDue } from '../../common/utils/intercity.util';
import { PublicService, SERVICE_SELECT, withHotelServices } from '../../common/utils/services.util';
import { recordTripStage } from '../../common/utils/trip-stage.util';
import { assignTripCode, codePeriodOf, draftPlaceholderCode, lockPeriods, journeyCodeOf, renumberPeriods, reverseCodeOf, syncTripCode } from '../../common/utils/trip-code.util';
import { approvedLeaveWhere, charterOverlapWhere, crewClashResources, scheduleOverlapWhere } from '../../common/utils/schedule-conflict.util';
import { oneBusPerConvoy } from '../../common/utils/convoy.util';
import { linkedReturnWhere, returnTwinCode } from '../../common/utils/linked-return.util';
import { APP_SALES_STATUS_UPDATES, AppSalesTrip, appOpenPoints, appSellingWindowWhere, appStillSells, hasSetOff } from '../../common/utils/app-boarding.util';
import { inTravelOrder, minutesAfterDeparture } from '../../common/utils/trip-route.util';
import { citySaleStopped, matchBoardingCity, matchDestination, pricedForRoute, reversedDropStops, reversedRoutePrices, routeDestinations, sameCity, toDestinationStops, toRoutePrices } from '../../common/utils/route.util';

const DEFAULT_TRIP_DURATION_MS = 8 * 60 * 60 * 1000;
const COMPLETION_SWEEP_MS = 5 * 60 * 1000;
/**
 * How long after its end the sweep still executes a trip nobody recorded leaving. Older ones, from before this rule, are
 * corrected by hand after a look: prisma/fix-old-trip-stages.ts.
 */
const NEVER_STARTED_SWEEP_DAYS = 3;
const CREW_WINDOW_SWEEP_MS = 60 * 1000;
// Trip writes touch many tables over a remote database, well past Prisma's 5s default.
const TRIP_TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };
// A trip on several buses writes each bus's trip in the same transaction.
const CONVOY_TX_OPTIONS = { maxWait: 10_000, timeout: 120_000 };
const DAY_MS = 24 * 60 * 60 * 1000;
/** How many later days with trips the "nearest available date" checks against the search before giving up. */
const MAX_NEXT_AVAILABLE_DAYS = 20;
/** The append-only financial tables a finished trip's full delete removes rows from (their guard triggers reject deletes). */
const PURGE_GUARDED_TABLES = ['CashMovement', 'Invoice', 'CreditNote', 'DebitNote', 'BookingCollection', 'BookingEvent', 'PaymentTransaction'];

type Schedule = { scheduleType: TripScheduleType; recurrenceCalendar: TripCalendar | null; repeatWeekdays: number[]; repeatUntil: Date | null };

export const MAX_PUBLIC_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_PUBLIC_IMAGES_PER_UPLOAD = 10;

export interface UploadedImage {
  buffer: Buffer;
  size: number;
}

export const PUBLIC_TRIP_INCLUDE = {
  boardingPoints: true,
  departureAreas: { orderBy: { sortOrder: 'asc' } },
  destinationStops: { orderBy: { sortOrder: 'asc' } },
  routePrices: true,
  itineraryStops: { orderBy: { sortOrder: 'asc' } },
  images: true,
  // imageUrl is the gallery's cover, kept for copies of the app from before bus galleries.
  bus: { select: { model: true, color: true, imageUrl: true, images: GALLERY_SELECT, company: true, services: SERVICE_SELECT } },
  // Every package the trip leaves on; soldAs keeps the one asked for (the packages tab), or none for an ordinary trip.
  ...departuresWith({
    id: true, name: true, description: true, ...PACKAGE_PRICE_SELECT, nights: true, type: true, terms: true, status: true,
    // Opened from the packages tab the page is the package's own: its photos and what it includes.
    images: { select: { url: true } },
    services: SERVICE_SELECT,
    // A package's hotel with its photos, shown on the trip page before booking when the trip has no hotel booking of its own.
    hotel: { select: { name: true, city: true, address: true, haramDistanceM: true, description: true, services: SERVICE_SELECT, images: GALLERY_SELECT } },
  }),
  services: { include: { service: true } },
  visits: { orderBy: { sortOrder: 'asc' } },
  accommodations: true,
  // The place and its features are all the customer needs; rates and room counts stay with staff.
  hotelBookings: {
    where: { status: 'CONFIRMED' },
    orderBy: { number: 'asc' },
    take: 1,
    select: { hotel: { select: { name: true, city: true, address: true, haramDistanceM: true, description: true, services: SERVICE_SELECT, images: GALLERY_SELECT } } },
  },
  supervisors: { select: { isPrimary: true, user: { select: { name: true } } } },
  // When the trip comes back: the app shows the customer both days before booking (toPublicTrip's returnDepartureAt).
  reverseTrip: { select: { departureTime: true, tripStatus: true } },
} satisfies Prisma.TripInclude;

const STAFF_USER_SELECT = { select: { id: true, name: true, phone: true, role: true } };

const ADMIN_TRIP_INCLUDE = {
  ownerCity: { select: { id: true, name: true, code: true } },
  boardingPoints: true,
  departureAreas: { orderBy: { sortOrder: 'asc' } },
  destinationStops: { orderBy: { sortOrder: 'asc' } },
  routePrices: true,
  itineraryStops: { orderBy: { sortOrder: 'asc' } },
  images: true,
  // With its office's name, for the trips list's optional «الباص» column.
  bus: { include: { office: { select: { id: true, name: true } } } },
  // The fixed packages the trip leaves on (a trip may be on several), each with its trip back.
  ...departuresWith({ id: true, name: true, nights: true, status: true }),
  services: { include: { service: true } },
  visits: { orderBy: { sortOrder: 'asc' } },
  accommodations: true,
  hotelBookings: { where: { status: 'CONFIRMED' }, orderBy: { number: 'asc' }, select: { hotelId: true, hotel: { select: { name: true } } } },
  // The way back's rent, so the outbound's form edits both legs' rent in one place.
  // Its departure and arrival also show in the trips list's row details.
  reverseTrip: { select: { id: true, tripCode: true, tripStatus: true, departureTime: true, arrivalTime: true, busId: true, busRentalPrice: true, busRentManual: true } },
  reverseOf: { select: { id: true, tripCode: true, departureTime: true, direction: true, busRentRoundTotal: true } },
  drivers: { include: { user: STAFF_USER_SELECT } },
  supervisors: { include: { user: STAFF_USER_SELECT } },
  _count: { select: { bookings: true } },
  // دمج رحلتين: the trip it was merged into (its row reads «مدموجة في …») and the merge an undo reverses.
  mergedInto: { select: { id: true, tripCode: true } },
  mergesOut: { where: { status: 'DONE' }, orderBy: { createdAt: 'desc' }, take: 1, select: { id: true, parentId: true } },
  // A trip on several buses: the first bus's trip lists the others, and each of them names the first.
  convoyLead: { select: { id: true, tripCode: true } },
  convoyFollowers: {
    where: { tripStatus: { not: 'CANCELLED' } },
    orderBy: { convoyOrder: 'asc' },
    select: {
      id: true,
      tripCode: true,
      convoyOrder: true,
      tripStatus: true,
      busId: true,
      busRentalPrice: true,
      totalSeats: true,
      availableSeats: true,
      bus: { select: { id: true, plateNumber: true, model: true, kind: true, seatCount: true } },
      drivers: { include: { user: STAFF_USER_SELECT } },
      supervisors: { include: { user: STAFF_USER_SELECT } },
      _count: { select: { bookings: { where: { status: { not: 'CANCELLED' } } } } },
    },
  },
} satisfies Prisma.TripInclude;

type RentActor = { userId?: string; permissions: string[] };

/** The list reaches many sections through their trip filters, but rent belongs to those who manage trips or see the rates. */
const withoutRentFor = <
  T extends { busRentalPrice?: unknown; busRentRoundTotal?: unknown; convoyFollowers?: { busRentalPrice?: unknown }[]; reverseTrip?: object | null; reverseOf?: object | null },
>(actor: RentActor, trip: T) =>
  actor.permissions.includes('buses.rates') || actor.permissions.includes('trips.manage')
    ? trip
    : {
        ...trip,
        busRentalPrice: undefined,
        busRentRoundTotal: undefined,
        convoyFollowers: trip.convoyFollowers?.map((bus) => ({ ...bus, busRentalPrice: undefined })),
        reverseTrip: trip.reverseTrip && { ...trip.reverseTrip, busRentalPrice: undefined },
        reverseOf: trip.reverseOf && { ...trip.reverseOf, busRentRoundTotal: undefined },
      };

/** A one-off schedule, for the extra buses of a trip: only the first bus's trip repeats, and it brings the others along. */
const ONE_OFF_SCHEDULE: Schedule = { scheduleType: 'TEMPORARY', recurrenceCalendar: null, repeatWeekdays: [], repeatUntil: null };

/** D001-11/2026-B2: the second bus of trip D001-11/2026. */
const convoyCodeOf = (leadCode: string, order: number) => `${leadCode}-B${order}`;

/** What an edit of a trip's first bus carries to its other buses: everything except each bus's own vehicle, crew and rent, and the schedule only the first keeps. */
const sharedConvoyEdit = (dto: UpdateTripDto): UpdateTripDto => {
  const {
    busId: _bus, driverIds: _drivers, supervisorIds: _supervisors, extraBuses: _extra, busRentalPrice: _rent,
    busRentManual: _rentManual, busRentRoundTotal: _rentRound, returnBusRentManual: _backManual, returnBusRentalPrice: _backRent,
    scheduleType: _type, recurrenceCalendar: _calendar, repeatWeekdays: _weekdays, repeatUntil: _until,
    ...shared
  } = dto;
  return shared;
};

const INTERNAL_TRIP_FIELDS = [
  'stageById',
  'stageByName',
  'busRentalPrice',
  'busRentManual',
  'busRentRoundTotal',
  'reverseEnabled',
  'reverseReadyAnnouncedAt',
  'reverseOpenPercent',
  'reverseDepartureAt',
  'reversePrice',
  'channelBranch',
  'housingPrice',
  'privateRoomPrice',
  'privateRoomCapacity',
  'sharedRoomCapacity',
  'housingPriceMode',
  'privateRoomPriceBasis',
  'housingPricePeriod',
  'crewOpensBeforeMinutes',
  'boardingOpensBeforeMinutes',
  'boardingClosesAfterMinutes',
  'unpaidBoarding',
  'crewOpenAnnouncedAt',
  'boardingOpenAnnouncedAt',
  'boardingCloseAnnouncedAt',
  'boardingOpenedManuallyAt',
  'scheduleType',
  'recurrenceCalendar',
  'recurrenceDoneAt',
  'repeatWeekdays',
  'repeatUntil',
  'seriesId',
  'seatLayout',
  'financeClosedAt',
  'financeClosedByName',
  // The rules are staff's; the customer sees the price they produce.
  'pricingRules',
  'priceAdjustments',
] as const;

/** Costs and planning settings stay out of the customer-facing API. */
export const toPublicTrip = <T extends object>(trip: T) => {
  const copy = { ...trip } as unknown as Record<string, unknown>;
  // The day the trip comes back: its trip back once opened (unless cancelled), else the return date staff set for it.
  if ('reverseTrip' in copy || 'reverseDepartureAt' in copy) {
    const back = copy.reverseTrip as { departureTime: Date; tripStatus: string } | null | undefined;
    copy.returnDepartureAt =
      back && back.tripStatus !== 'CANCELLED' ? back.departureTime
      : !back && copy.reverseEnabled && copy.reverseDepartureAt ? copy.reverseDepartureAt
      : null;
    delete copy.reverseTrip;
  }
  for (const field of INTERNAL_TRIP_FIELDS) delete copy[field];
  // The hotel's services arrive as join rows; customers get the services themselves.
  if (Array.isArray(copy.hotelBookings)) {
    copy.hotelBookings = (copy.hotelBookings as { hotel?: { services: { service: PublicService }[] } }[]).map((row) =>
      row.hotel?.services ? { ...row, hotel: withHotelServices(row.hotel) } : row,
    );
  }
  // The package's own services likewise (what it includes), beside its hotel's.
  const pkg = copy.package as { services?: { service: PublicService }[]; hotel?: { services: { service: PublicService }[] } | null } | null | undefined;
  if (pkg) {
    const shown: Record<string, unknown> = { ...pkg };
    if (pkg.services) shown.services = pkg.services.map((row) => row.service);
    if (pkg.hotel?.services) shown.hotel = withHotelServices(pkg.hotel);
    copy.package = shown;
  }
  return copy as unknown as Omit<T, (typeof INTERNAL_TRIP_FIELDS)[number]>;
};

/**
 * The trip as the app books it: only the points a customer can still book from (those ahead of the bus once it has set
 * off), and whether it is already on its way. The crew's reports read for this stay on the server.
 */
function withAppOpenPoints<T extends AppSalesTrip>(trip: T, now = Date.now(), afterDeparture = true) {
  const { statusUpdates: _statusUpdates, ...rest } = trip;
  const open = appOpenPoints(trip, now, afterDeparture);
  const isEnRoute = hasSetOff(trip, now);
  // Left every point: still shown, marked closed, and booked from the office or a branch only.
  return { ...rest, boardingPoints: open, isEnRoute, isBookingClosed: isEnRoute && open.length === 0 };
}

type AreaPoint = { time: string; area?: string | null };
const pointArea = (point: AreaPoint) => point.area?.trim() || null;

/**
 * A bus may pick up from more than one departure area on its way to the same destination. Seen from the city the customer
 * searched from, the trip shows that area's gathering points only, and from an extra area it leaves from that area, at
 * its first point's time. With nothing searched, or a city the trip does not stop in, the trip is left as it is.
 */
export function forDepartureArea<T extends { origin: string; departureTime: Date; boardingPoints: AreaPoint[]; isEnRoute?: boolean }>(trip: T, from?: string) {
  const wanted = from?.trim().toLowerCase();
  // The extra cities as set up on the trip; a point may also name one that has no card of its own.
  const cards = (trip as { departureAreas?: { city: string; station: string | null; departureTime: Date }[] }).departureAreas ?? [];
  if (!wanted || (!cards.length && !trip.boardingPoints.some(pointArea))) return trip;
  const closed = (points: AreaPoint[]) => (trip.isEnRoute === undefined ? {} : { isBookingClosed: trip.isEnRoute && points.length === 0 });
  if (trip.origin.toLowerCase().includes(wanted)) {
    const own = trip.boardingPoints.filter((point) => !pointArea(point));
    return { ...trip, boardingPoints: own, ...closed(own) };
  }
  const card = cards.find((row) => row.city.trim().toLowerCase().includes(wanted));
  const area = card?.city.trim() ?? trip.boardingPoints.map(pointArea).find((name) => name?.toLowerCase().includes(wanted));
  if (!area) return trip;
  const points = trip.boardingPoints.filter((point) => pointArea(point) === area);
  const first = inTravelOrder(points)[0];
  const departureTime = card
    ? card.departureTime
    : first
      ? new Date(trip.departureTime.getTime() + minutesAfterDeparture(first.time, trip.departureTime) * 60_000)
      : trip.departureTime;
  // The customer's road starts at their area: the stops before it, and the area's own stop, are not on it.
  const stops = (trip as { itineraryStops?: { title: string; sortOrder?: number }[] }).itineraryStops;
  const sorted = stops ? [...stops].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)) : undefined;
  const at = sorted?.findIndex((stop) => stop.title.trim() === area) ?? -1;
  const itinerary = sorted && at >= 0 ? { itineraryStops: sorted.slice(at + 1) } : {};
  return { ...trip, origin: area, mainOrigin: trip.origin, departureArea: area, departureStation: card?.station ?? null, departureTime, boardingPoints: points, ...itinerary, ...closed(points) };
}

type RouteViewTrip = Parameters<typeof pricedForRoute>[0] & { estimatedArrivalAt?: Date | null; arrivalPlace?: string | null };

/** Multi-city route: the trip priced for the pair the customer searched (its boarding city → destination); otherwise as it is. */
export function forRoutePair<T extends RouteViewTrip>(trip: T, from?: string, to?: string): T {
  return pricedForRoute(trip, matchBoardingCity(trip, from), matchDestination(trip, to));
}

/**
 * Multi-city route seen from the destination the customer searched: a destination before the last one becomes the trip's
 * destination for them (where and when they arrive), with the whole road kept beside it. The customer's own boarding city
 * closes to sale on its «إيقاف البيع قبل الوصول».
 */
export function forDropOff<T extends RouteViewTrip & { isBookingClosed?: boolean; departureArea?: string }>(trip: T, to?: string, now = Date.now()) {
  const stops = trip.destinationStops ?? [];
  const destinations = routeDestinations(trip);
  const boarding = trip.departureArea ?? trip.origin;
  const saleStopped = citySaleStopped({ ...trip, origin: (trip as { mainOrigin?: string }).mainOrigin ?? trip.origin }, boarding, now);
  const base = { ...trip, routeDestinations: destinations, ...(saleStopped && { isBookingClosed: true, saleStopped: true }) };
  const wanted = matchDestination(trip, to);
  if (!wanted || sameCity(wanted, trip.destination)) return { ...base, dropOffCity: trip.destination };
  const stop = stops.find((row) => sameCity(row.city, wanted));
  return { ...base, destination: wanted, finalDestination: trip.destination, dropOffCity: wanted, estimatedArrivalAt: stop?.arrivalTime ?? trip.estimatedArrivalAt, arrivalPlace: stop?.place ?? null };
}

type PricedTrip = HousingTerms & {
  price: Prisma.Decimal;
  bookingType: string;
  package?: ({ price: Prisma.Decimal } & Partial<PackagePrices>) | null;
  accommodations?: { nights: number | null }[];
};

/** A package's totals for one to four people, when the query loaded them. */
const tiersOf = (pkg: PricedTrip['package']) =>
  pkg && pkg.price2 != null && pkg.price3 != null && pkg.price4 != null
    ? packagePriceTiers({ price: pkg.price, price2: pkg.price2, price3: pkg.price3, price4: pkg.price4 })
    : null;

/** A package's price is all-inclusive, so its trips charge nothing more for housing. */
const housingOfferOf = (trip: PricedTrip) => {
  if (trip.package || !includesHousing(trip.bookingType)) return null;
  const added = trip.housingPriceMode === 'ADDED_TO_BASE';
  return {
    addedToBase: added,
    bedPrice: added && trip.housingPrice !== null ? Number(trip.housingPrice) : null,
    privateRoomPrice: trip.privateRoomPrice === null ? null : Number(trip.privateRoomPrice),
    // A private room is always one price per booking, paid by its owner.
    privateRoomPriceBasis: 'PER_BOOKING' as const,
    privateRoomCapacity: trip.privateRoomCapacity,
    period: trip.housingPricePeriod,
  };
};

/** Searching transport alone, a trip with housing is sold as its seat, so neither the stay nor its price shows. */
const withSeatPrice = <T extends PricedTrip & PricedSeatTrip>(trip: T, transportOnly = false) => {
  // Flexible pricing moves the seat price only; a package keeps its own price. Off, the current price is the listed one.
  const dynamic = trip.package ? null : seatPricingSar(trip);
  const pricePerSeat = Number(trip.package?.price ?? dynamic?.currentPrice ?? trip.price);
  const offer = transportOnly ? null : housingOfferOf(trip);
  return {
    ...trip,
    pricePerSeat,
    basePricePerSeat: Number(trip.package?.price ?? trip.price),
    priceAdjustments: dynamic?.adjustments ?? [],
    packagePriceTiers: tiersOf(trip.package),
    housingOffer: offer,
    startingPrice: offer ? startingSeatPrice(pricePerSeat, trip, trip.accommodations?.[0]?.nights ?? 1) : pricePerSeat,
  };
};

interface TripSearchFilters {
  origin?: string;
  destination?: string;
  date?: string;
  busType?: string;
  bookingType?: string;
  packageId?: string;
  /** A round trip on transport: each outbound comes with the trip back linked to it, and one without it is left out. */
  pairedReturn?: boolean;
}

type OutboundTimes = { direction: string; departureTime: Date; arrivalTime: Date; estimatedArrivalAt: Date | null };

/** When the bus reaches the destination. A round trip's arrivalTime is the end of its return, so without an estimate only its departure is known. */
const reachesDestinationAt = (trip: OutboundTimes) =>
  trip.estimatedArrivalAt ?? (trip.direction === 'ONE_WAY' ? trip.arrivalTime : trip.departureTime);

/**
 * When the clock executes a trip nobody recorded leaving. A round trip's arrivalTime is the end of its return and says nothing
 * of the way there, so without an estimate the usual length of a trip stands for it.
 */
export const neverStartedClosesAt = (trip: OutboundTimes, graceMs: number) => {
  const usual = trip.departureTime.getTime() + DEFAULT_TRIP_DURATION_MS;
  const arrives = trip.estimatedArrivalAt?.getTime() ?? (trip.direction === 'ONE_WAY' ? trip.arrivalTime.getTime() : Math.min(usual, trip.arrivalTime.getTime()));
  return arrives + graceMs;
};

/**
 * A landmarks tour (زيارة معالم فقط) tours one city and brings its passengers back to the gathering point: its destination is
 * its city, it runs one way, and it has no way back to open. Whatever an older panel sent, the trip is saved that way.
 */
function asLandmarkTour(dto: { origin?: string; destination?: string; direction?: 'ONE_WAY' | 'ROUND_TRIP'; reverseEnabled?: boolean; reverseDepartureAt?: string; reversePrice?: number }, bookingType?: string) {
  if (!isLandmarkTour(bookingType)) return;
  if (dto.origin !== undefined) dto.destination = dto.origin;
  dto.direction = 'ONE_WAY';
  dto.reverseEnabled = false;
  delete dto.reverseDepartureAt;
  delete dto.reversePrice;
}

const sameMembers = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id));

/**
 * Transport alone is sold on every trip whose stay can be left out: plain transport, and trips with a hotel that price the stay
 * on top of the seat. A seat that already includes the stay has no price without it. Any other type matches itself. A trip on a
 * fixed package is found here too: outside the packages tab it sells as an ordinary trip, as if it were on no package.
 */
const SEAT_SELLS_ALONE: Prisma.TripWhereInput = { OR: [{ bookingType: 'TRANSPORT_ONLY' }, { bookingType: 'WITH_HOTEL', housingPriceMode: { not: 'INCLUDED_IN_BASE' } }] };

export const bookingTypeWhere = (bookingType: string): Prisma.TripWhereInput =>
  bookingType === 'TRANSPORT_ONLY'
    ? SEAT_SELLS_ALONE
    : // The app's transport + stay: any seat sold alone, to which the customer adds a hotel, and a trip whose price includes its own.
      bookingType === 'WITH_STAY'
      ? { OR: [SEAT_SELLS_ALONE, { bookingType: 'WITH_HOTEL', housingPriceMode: 'INCLUDED_IN_BASE' }] }
      : // The app's landmarks tab: trips with a visits programme and the city tours (زيارة معالم فقط).
        bookingType === 'WITH_VISITS'
        ? { bookingType: { in: ['WITH_VISITS', 'VISITS_ONLY'] } }
        : { bookingType };

/** Sold as a package, a trip goes on sale with it: while the package is a draft or archived, the packages tab leaves it out. */
const onSalePackage = (packageId: string): Prisma.TripWhereInput => ({ packageDepartures: { some: { packageId, package: { status: 'PUBLISHED' } } } });

/**
 * A trip as the app sells it outside the packages tab: an ordinary trip at its own type and price, even when it is on a
 * fixed package, so the package's price and stay are left out of it.
 */
const asOrdinaryTrip = <T extends { packageDepartures: { packageId: string; returnTripId: string | null; package: unknown }[] }>(trip: T) => soldAs(trip, null);

/** The trips a customer can find and book in the app, narrowed to what they searched for. */
export function appTripWhere(filters: Pick<TripSearchFilters, 'origin' | 'destination' | 'date'>, { enRoute = false, showClosed = false } = {}): Prisma.TripWhereInput {
  const now = new Date();
  // A trip waiting for its booking to open stays out of the app until then: the app has nowhere to show the opening date.
  // Once the bus sets off, a trip stays out unless asked for en route: then it stays while a point ahead of the bus can be
  // booked, which the caller checks with appStillSells (packages leave the app when the bus sets off).
  const where: Prisma.TripWhereInput = {
    tripStatus: 'PUBLISHED',
    channelApp: true,
    salesClosedAt: null,
    ...(!enRoute && { liveStatus: 'NOT_STARTED', departureTime: { gt: now } }),
    AND: [
      bookingOpenedWhere(now),
      ...(enRoute
        ? [
            showClosed
              ? // The search also shows a trip whose bus has left every point, marked closed, until it arrives.
                { OR: [appSellingWindowWhere(now), { liveStatus: { in: ['AT_POINT', 'ON_ROAD', 'STOPPED'] as TripLiveStatus[] }, arrivalTime: { gt: now } }] }
              : appSellingWindowWhere(now),
          ]
        : []),
    ],
  };
  // A multi-city route is found from any of its destinations, not only its last one.
  if (filters.destination) {
    const to = { contains: filters.destination, mode: 'insensitive' } as const;
    (where.AND as Prisma.TripWhereInput[]).push({ OR: [{ destination: to }, { destinationStops: { some: { city: to } } }] });
  }
  let day: Prisma.DateTimeFilter | undefined;
  if (filters.date) {
    const range = riyadhDayRange(filters.date);
    if (!range) throw new BadRequestException('صيغة التاريخ غير صحيحة');
    // En route, the selling window above already keeps out what has gone; the day's start is enough here.
    day = { gte: !enRoute && range.start <= now ? now : range.start, lt: range.end };
  }
  if (filters.origin) {
    // A bus leaving from extra cities is found from any of them as well as from its own origin, on the day it leaves that city.
    const from = { contains: filters.origin, mode: 'insensitive' } as const;
    (where.AND as Prisma.TripWhereInput[]).push({
      OR: [
        { origin: from, ...(day && { departureTime: day }) },
        { departureAreas: { some: { city: from, ...(day && { departureTime: day }) } } },
        { boardingPoints: { some: { area: from } }, ...(day && { departureTime: day }) },
      ],
    });
  } else if (day) where.departureTime = day;
  return where;
}

/** Whoever changed a trip's crew, as the assignment history names them. */
export interface CrewActor {
  userId: string;
  name?: string | null;
}

/**
 * The city a trip belongs to (Trip.ownerCityId). An employee with every city may choose it; anyone else gets their own
 * branch's city and may not move a trip to another. undefined: leave it as it is (an edit with no change, or the default).
 */
async function ownerCityFor(tx: Prisma.TransactionClient, actor: CrewActor | undefined, requested: string | undefined, current?: string): Promise<string | undefined> {
  const permissions = (actor as { permissions?: string[] } | undefined)?.permissions;
  const access = await loadCityAccess(tx, actor?.userId, permissions);
  if (access.all) {
    if (requested && requested !== current) {
      if (!(await tx.city.findUnique({ where: { id: requested }, select: { id: true } }))) throw new BadRequestException('مدينة الرحلة غير موجودة');
      return requested;
    }
    if (current || !actor?.userId) return undefined;
    // The owner's own trip with no city chosen: the city of their branch, or the default one.
    const own = await tx.user.findUnique({ where: { id: actor.userId }, select: { branch: { select: { cityId: true } } } });
    return own?.branch?.cityId ?? undefined;
  }
  if (current) {
    if (requested && requested !== current) throw new ForbiddenException('تغيير مدينة الرحلة لمن يملك صلاحية كل المدن فقط');
    return undefined;
  }
  const own = await tx.user.findUnique({ where: { id: actor!.userId }, select: { branch: { select: { cityId: true } } } });
  const forced = own?.branch?.cityId ?? access.cityIds[0];
  if (!forced) throw new ForbiddenException('حسابك غير مرتبط بمدينة، فلا يمكنه إنشاء رحلة');
  if (requested && requested !== forced) throw new ForbiddenException('اختيار مدينة الرحلة لمن يملك صلاحية كل المدن فقط');
  return forced;
}

/** A clock time (HH:mm) moved to keep its distance, within half a day either way, from one departure to another. */
export function shiftClock(time: string, from: Date, to: Date) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!match) return time;
  const minutesOf = (date: Date) => {
    const [hours, minutes] = formatRiyadhTime(date).split(':').map(Number);
    return hours * 60 + minutes;
  };
  const day = 24 * 60;
  const offset = ((((Number(match[1]) * 60 + Number(match[2]) - minutesOf(from)) % day) + day + day / 2) % day) - day / 2;
  const shifted = (((minutesOf(to) + offset) % day) + day) % day;
  return `${String(Math.floor(shifted / 60)).padStart(2, '0')}:${String(shifted % 60).padStart(2, '0')}`;
}

@Injectable()
export class TripsService implements OnModuleInit, OnModuleDestroy {
  private completionTimer: NodeJS.Timeout;
  private crewWindowTimer: NodeJS.Timeout;

  constructor(
    private prisma: PrismaService,
    private cancellation: BookingCancellationService,
    private loyalty: LoyaltyService,
    private rooms: RoomAllocationService,
    private notifications: NotificationsService,
    private appSettings: AppSettingsService,
    private ticketAlerts: TicketAlertsService,
    private compensation: TicketCompensationService,
    private metrics: TripMetricsService,
  ) {}

  onModuleInit() {
    this.completionTimer = setInterval(() => {
      this.completeFinishedTrips().catch((err) => console.error('Trip completion sweep failed:', err.message));
    }, COMPLETION_SWEEP_MS);
    this.completionTimer.unref();
    this.crewWindowTimer = setInterval(() => {
      this.announceCrewWindows().catch((err) => console.error('Crew window sweep failed:', err.message));
      // Tests drive this sweep themselves: on a timer it would open ways back that a test means to open by hand.
      if (process.env.NODE_ENV !== 'test') this.openPendingReverses().catch((err) => console.error('Reverse trip sweep failed:', err.message));
    }, CREW_WINDOW_SWEEP_MS);
    this.crewWindowTimer.unref();
    if (process.env.NODE_ENV !== 'test') this.renumberOpenMonths().catch((err) => console.error('Trip renumbering failed:', err.message));
  }

  /**
   * Puts this month's and later months' trip numbers in departure order, for trips numbered by creation order before the
   * numbers followed the date. Past months keep their numbers. It writes only what is out of order, so a later start does nothing.
   */
  async renumberOpenMonths() {
    const from = codePeriodOf(new Date());
    const rows = await this.prisma.trip.findMany({ where: { codePeriod: { gte: from } }, distinct: ['codePeriod'], select: { codePeriod: true } });
    for (const { codePeriod } of rows) {
      await this.prisma.$transaction((tx) => renumberPeriods(tx, [codePeriod]), CONVOY_TX_OPTIONS);
    }
  }

  onModuleDestroy() {
    clearInterval(this.completionTimer);
    clearInterval(this.crewWindowTimer);
  }

  /** Tells the crew when their trip opens and when boarding opens and closes; each moment is announced once per trip. */
  async announceCrewWindows() {
    const now = Date.now();
    const trips = await this.prisma.trip.findMany({
      where: {
        tripStatus: 'PUBLISHED',
        departureTime: { lte: new Date(now + MAX_CREW_OPENS_BEFORE_MINUTES * 60_000) },
        OR: [{ crewOpenAnnouncedAt: null }, { boardingOpenAnnouncedAt: null }, { boardingCloseAnnouncedAt: null }],
      },
      select: { id: true, crewOpenAnnouncedAt: true, boardingOpenAnnouncedAt: true, boardingCloseAnnouncedAt: true, ...CREW_WINDOW_SELECT },
    });

    for (const trip of trips) {
      const window = crewWindow(trip, now);
      const hasClosed = now > window.boardingClosesAt.getTime();
      const moments = [
        { flag: 'crewOpenAnnouncedAt', isPending: !trip.crewOpenAnnouncedAt, isDue: window.isTripOpen, event: 'CREW_TRIP_OPENED', stillRelevant: !hasClosed },
        { flag: 'boardingOpenAnnouncedAt', isPending: !trip.boardingOpenAnnouncedAt, isDue: now >= window.boardingOpensAt.getTime(), event: 'CREW_BOARDING_OPENED', stillRelevant: !hasClosed },
        { flag: 'boardingCloseAnnouncedAt', isPending: !trip.boardingCloseAnnouncedAt, isDue: hasClosed, event: 'CREW_BOARDING_CLOSED', stillRelevant: true },
      ] as const;

      for (const moment of moments) {
        if (!moment.isPending || !moment.isDue) continue;
        await this.prisma.$transaction(async (tx) => {
          // Claiming the moment first keeps a second server instance from announcing it again.
          const claimed = await tx.trip.updateMany({ where: { id: trip.id, [moment.flag]: null }, data: { [moment.flag]: new Date(now) } });
          if (claimed.count === 1 && moment.stillRelevant) {
            await this.notifications.toTripCrew(tx, moment.event, trip.id, {
              extra: { boardingClosesTime: formatRiyadhTime(window.boardingClosesAt), boardingOpensTime: formatRiyadhTime(window.boardingOpensAt) },
            });
          }
          // With no word from the crew, the clock is what stops a ticket, so customers hear it from here.
          if (claimed.count === 1 && moment.flag === 'boardingCloseAnnouncedAt') await this.ticketAlerts.announce(tx, trip.id);
        }, TRIP_TX_OPTIONS);
      }
    }
  }

  /**
   * Publishing a DR journey puts both of its legs on sale: the way back (R) opens by itself as soon as the way there (D) is
   * published, even long before it leaves. This sweep catches any that could not open at publishing, such as when the bus
   * or crew was busy at the return time, and tries again once that is sorted out. A return staff cancelled stays cancelled.
   */
  async openPendingReverses() {
    const now = new Date();
    // A published way there whose return has no time yet gets the default one (defaultReverseDeparture), and opens below.
    const untimed = await this.prisma.trip.findMany({
      where: { reverseEnabled: true, tripStatus: 'PUBLISHED', reverseOfTripId: null, convoyLeadId: null, departureTime: { gt: now }, reverseDepartureAt: null, OR: [{ reverseTrip: null }, { reverseTrip: { tripStatus: 'DRAFT' } }] },
      include: { ...departuresWith({ nights: true }), accommodations: { select: { nights: true } } },
    });
    for (const trip of untimed) {
      await this.prisma.$transaction(async (tx) => tx.trip.update({ where: { id: trip.id }, data: { reverseDepartureAt: await this.defaultReverseDeparture(tx, trip) } }));
    }
    // A draft way there gets its draft return, as when it is saved (syncDraftReverse): drafts made before that rule, or
    // switched on by the one-off repair (prisma/fix-returns.ts).
    const drafts = await this.prisma.trip.findMany({
      where: { reverseEnabled: true, tripStatus: 'DRAFT', reverseOfTripId: null, convoyLeadId: null, departureTime: { gt: now }, reverseTrip: null },
      select: { id: true },
    });
    for (const trip of drafts) {
      await this.prisma.$transaction((tx) => this.syncDraftReverse(tx, trip.id), TRIP_TX_OPTIONS).catch((err) => console.error(`Could not make the return of draft ${trip.id}:`, err.message));
    }
    const trips = await this.prisma.trip.findMany({
      where: { reverseEnabled: true, reverseOfTripId: null, tripStatus: 'PUBLISHED', OR: [{ reverseTrip: null }, { reverseTrip: { tripStatus: 'DRAFT' } }], reverseDepartureAt: { gt: new Date() } },
      select: { id: true },
    });
    for (const trip of trips) await this.autoOpenReverse(trip.id);
  }

  /**
   * Opens the trip's way back on the gathering points and route of the last return on the same road, so staff do not type
   * them again; with none yet, passengers gather at the destination at departure time. Staff edit it afterwards like any
   * trip. When it cannot open, whoever manages trips is told once, and opens it by hand from the return trips screen.
   */
  private async autoOpenReverse(id: string) {
    try {
      const reverse = await this.openReverseTrip(id, await this.defaultReverseOpening(id));
      return { id: reverse.id, tripCode: reverse.tripCode, tripStatus: reverse.tripStatus };
    } catch (err) {
      if (!(err instanceof HttpException)) console.error(`Could not open the return of trip ${id}:`, err.message);
      await this.prisma.$transaction(async (tx) => {
        // Opened by someone else meanwhile: nothing to tell.
        if ((await tx.trip.count({ where: { id, OR: [{ reverseTrip: null }, { reverseTrip: { tripStatus: 'DRAFT' } }] } })) === 0) return;
        const claimed = await tx.trip.updateMany({ where: { id, reverseReadyAnnouncedAt: null }, data: { reverseReadyAnnouncedAt: new Date() } });
        if (claimed.count === 1) await this.notifications.toStaff(tx, 'REVERSE_TRIP_READY', ['trips.manage'], {}, { tripId: id });
      }, TRIP_TX_OPTIONS);
      return null;
    }
  }

  /**
   * When the way back leaves unless staff chose: with a stay, the departure day plus the stay's nights (the package's, or the
   * trip's hotel's); without one, the first chance after the bus reaches the destination. Either way at the clock time of the
   * latest return on the same road, or the way there's own clock on a road with none, and never before the bus has arrived.
   * A ذهاب وعودة trip comes back on its own return date and time.
   */
  private async defaultReverseDeparture(
    db: Prisma.TransactionClient,
    trip: OutboundTimes & { origin: string; destination: string; packageDepartures: { package: { nights: number } }[]; accommodations: { nights: number }[] },
  ) {
    const template = await db.trip.findFirst({
      where: { reverseOfTripId: { not: null }, origin: trip.destination, destination: trip.origin, tripStatus: { not: 'CANCELLED' } },
      orderBy: { departureTime: 'desc' },
      select: { departureTime: true },
    });
    // A ذهاب وعودة trip's return date and time (arrivalTime) is when it comes back, so its R leaves then.
    if (trip.direction === 'ROUND_TRIP' && trip.arrivalTime > reachesDestinationAt(trip)) return trip.arrivalTime;
    const clock = formatRiyadhTime(template?.departureTime ?? trip.departureTime);
    // The packages on one trip share its stay, so the first one's nights stand for all of them.
    const nights = trip.packageDepartures[0]?.package.nights ?? trip.accommodations[0]?.nights ?? 0;
    const reaches = reachesDestinationAt(trip);
    const from = nights > 0 ? new Date(trip.departureTime.getTime() + nights * DAY_MS) : reaches;
    let departure = new Date(`${riyadhDate(from)}T${clock}:00+03:00`);
    while (departure <= reaches) departure = new Date(departure.getTime() + DAY_MS);
    return departure;
  }

  /**
   * Every way there has its way back from the start: a draft's return is made with it as a draft, R under the same number,
   * so the trips list and the month show the whole journey. It follows the draft's edits, goes when the return is switched
   * off or the draft is deleted, and opens for sale when the way there is published (openReverseTrip takes a draft return
   * like a cancelled one and puts it on sale). A published way there gets its return opened straight away instead.
   * Another bus of a trip gets its return with its first bus, when that is published.
   */
  private async syncDraftReverse(tx: Prisma.TransactionClient, id: string) {
    const trip = await tx.trip.findUnique({
      where: { id },
      include: {
        ...departuresWith({ nights: true }),
        accommodations: { select: { nights: true } },
        drivers: true,
        supervisors: true,
        seats: { select: { seatNumber: true } },
        reverseTrip: { select: { id: true, tripStatus: true, _count: { select: { bookings: true } } } },
      },
    });
    if (!trip || trip.reverseOfTripId || trip.convoyLeadId || trip.tripStatus !== 'DRAFT') return;
    const draft = trip.reverseTrip?.tripStatus === 'DRAFT' ? trip.reverseTrip : null;
    if (!trip.reverseEnabled) {
      if (draft && draft._count.bookings === 0) await tx.trip.delete({ where: { id: draft.id } });
      return;
    }
    // A return staff cancelled stays cancelled, as when opening.
    if (trip.reverseTrip && !draft) return;

    const departure = trip.reverseDepartureAt ?? (await this.defaultReverseDeparture(tx, trip));
    if (!trip.reverseDepartureAt) await tx.trip.update({ where: { id }, data: { reverseDepartureAt: departure } });
    const reached = reachesDestinationAt(trip);
    const arrival = new Date(departure.getTime() + (reached > trip.departureTime ? reached.getTime() - trip.departureTime.getTime() : DEFAULT_TRIP_DURATION_MS));
    const details = {
      origin: trip.destination,
      destination: trip.origin,
      departureTime: departure,
      arrivalTime: arrival,
      hijriDate: toHijriLabel(departure),
      price: trip.reversePrice ?? trip.price,
      busId: trip.busId,
      busType: trip.busType,
      channelApp: trip.channelApp,
      channelBranch: trip.channelBranch,
    };
    if (draft) {
      await tx.trip.update({ where: { id: draft.id }, data: details });
      await this.syncReverseRoute(tx, trip.id, draft.id);
      return;
    }
    const route = this.reverseRoute(await this.defaultReverseOpening(id, tx), departure);
    const created = await tx.trip.create({
      data: {
        ...reverseCodeOf(trip),
        ...details,
        // The way back belongs to the city of the way there.
        ownerCityId: trip.ownerCityId,
        title: 'رحلة عكسية',
        tripStatus: 'DRAFT',
        direction: 'ONE_WAY',
        reverseOfTripId: trip.id,
        // The whole bus for now; opening puts on sale only what the way there left free.
        totalSeats: trip.seats.length,
        availableSeats: trip.seats.length,
        seatLayout: storedSeatLayout(tripSeatLayout(trip)),
        maxSeatsPerBooking: trip.maxSeatsPerBooking,
        miqat: trip.miqat,
        seats: { createMany: { data: trip.seats.map(({ seatNumber }) => ({ seatNumber })) } },
        boardingPoints: { create: route.boardingPoints },
        ...(route.itineraryStops.length && { itineraryStops: { create: route.itineraryStops } }),
        drivers: { create: trip.drivers.map(({ userId, isPrimary }) => ({ userId, isPrimary })) },
        supervisors: { create: trip.supervisors.map(({ userId, isPrimary }) => ({ userId, isPrimary })) },
      },
    });
    await this.syncReverseRoute(tx, trip.id, created.id);
  }

  private async defaultReverseOpening(id: string, db: Prisma.TransactionClient | PrismaService = this.prisma): Promise<OpenReverseTripDto> {
    const trip = await db.trip.findUniqueOrThrow({
      where: { id },
      select: { origin: true, destination: true, reverseDepartureAt: true, channelApp: true, channelBranch: true },
    });
    const departure = trip.reverseDepartureAt ?? new Date();
    const template = await db.trip.findFirst({
      where: { reverseOfTripId: { not: null }, origin: trip.destination, destination: trip.origin, tripStatus: { not: 'CANCELLED' }, boardingPoints: { some: {} } },
      orderBy: { createdAt: 'desc' },
      select: {
        departureTime: true,
        boardingPoints: { orderBy: { time: 'asc' }, select: { name: true, time: true, address: true, lat: true, lng: true } },
        itineraryStops: { orderBy: { sortOrder: 'asc' }, select: { title: true, time: true, desc: true, kind: true } },
      },
    });
    const channels = { channelApp: trip.channelApp, channelBranch: trip.channelBranch };
    if (!template) return { ...channels, boardingPoints: [{ name: trip.destination, time: formatRiyadhTime(departure) }] };
    // The template's times keep their distance from its departure.
    const clock = (time: string) => shiftClock(time, template.departureTime, departure);
    return {
      ...channels,
      boardingPoints: template.boardingPoints.map((point) => ({ ...point, time: clock(point.time), lat: point.lat ?? undefined, lng: point.lng ?? undefined })),
      itineraryStops: template.itineraryStops.map((stop) => ({ ...stop, time: clock(stop.time) })),
    };
  }

  /** The crew cannot board anyone before the trip is open to them, and boarding needs a moment to be open at all. */
  private assertCrewWindowSettings(settings: { crewOpensBeforeMinutes: number; boardingOpensBeforeMinutes: number; boardingClosesAfterMinutes: number }) {
    if (settings.boardingOpensBeforeMinutes > settings.crewOpensBeforeMinutes) {
      throw new BadRequestException('لا يمكن فتح الصعود قبل فتح الرحلة للطاقم');
    }
    if (settings.boardingOpensBeforeMinutes === 0 && settings.boardingClosesAfterMinutes === 0) {
      throw new BadRequestException('حدد مدة يكون فيها الصعود مفتوحًا');
    }
  }

  async completeFinishedTrips() {
    const now = Date.now();
    const graceHours = await this.appSettings.number('trackingClosesAfterHours');
    const graceMs = graceHours * 60 * 60 * 1000;
    // A late bus the crew still reports as moving stays open, so they can still report its arrival; only a bus gone silent long past the limit is closed.
    const over = await this.prisma.trip.findMany({
      where: {
        tripStatus: 'PUBLISHED',
        OR: [
          // Arrival completes a trip at once; this also closes any left open from before that rule.
          { liveStatus: 'ARRIVED' },
          { arrivalTime: { lt: new Date(now - graceMs) }, liveStatus: { in: ['AT_POINT', 'ON_ROAD'] } },
        ],
      },
      select: { id: true },
    });
    // A trip nobody recorded leaving stays open with its alert for as long as the crew may still be late; once its arrival is
    // long past it is executed too, or its unpaid bookings would never reach «غير محصّل بعد الرحلة». Its liveStatus is left
    // as it is, so the log says honestly that the system closed it.
    const silent = await this.prisma.trip.findMany({
      where: { tripStatus: 'PUBLISHED', liveStatus: 'NOT_STARTED', departureTime: { lt: new Date(now - graceMs), gt: new Date(now - (NEVER_STARTED_SWEEP_DAYS + 7) * DAY_MS) } },
      select: { id: true, direction: true, departureTime: true, arrivalTime: true, estimatedArrivalAt: true },
    });
    const forgotten = silent.filter((trip) => {
      const closesAt = neverStartedClosesAt(trip, graceMs);
      return closesAt <= now && closesAt > now - NEVER_STARTED_SWEEP_DAYS * DAY_MS;
    });
    const closeTrips = (ids: string[], where: Prisma.TripWhereInput, note?: string) =>
      this.prisma.$transaction(async (tx) => {
        const { count } = await tx.trip.updateMany({ where: { AND: [{ id: { in: ids }, tripStatus: 'PUBLISHED' }, where] }, data: { tripStatus: 'COMPLETED' } });
        if (count > 0) await recordTripStage(tx, ids, { note });
        return count;
      }, TRIP_TX_OPTIONS);
    const completed = { count: 0 };
    // The condition is checked again on the write: a crew that stopped or started the trip meanwhile wins.
    if (over.length) completed.count += await closeTrips(over.map((trip) => trip.id), { liveStatus: { in: ['ARRIVED', 'AT_POINT', 'ON_ROAD'] } }, 'انتهى وقت الرحلة');
    if (forgotten.length) completed.count += await closeTrips(forgotten.map((trip) => trip.id), { liveStatus: 'NOT_STARTED' }, 'انتهى وقت الرحلة ولم يسجّل الطاقم انطلاقها');
    // Finished trips are on their bus office's statement now, with their rent stored from the price table if none was entered.
    if (completed.count > 0) await fillContractRent(this.prisma, { tripStatus: 'COMPLETED' });
    await this.loyalty.settleCompletedTrips();
    await this.compensation.compensateFinishedTrips();
    await this.draftNextFixedTrips();
    await this.extendWeeklySeries();
    return completed;
  }

  /** Keeps every weekly schedule drafted through its monthly horizon; it also finishes a series whose first drafting was interrupted. */
  async extendWeeklySeries() {
    const rows = await this.prisma.trip.findMany({
      where: { seriesId: { not: null }, repeatWeekdays: { isEmpty: false } },
      distinct: ['seriesId'],
      select: { seriesId: true },
    });
    for (const { seriesId } of rows) {
      try {
        await this.extendSeries(seriesId, true);
      } catch (err) {
        console.error(`Could not extend weekly trips ${seriesId}:`, err.message);
      }
    }
  }

  /**
   * Where the sweep stops drafting weekly schedules (exclusive): the end of this Riyadh month, or of next month once that is
   * generateDaysBefore days away. A month at a time, so each month is copied from the latest edits rather than a year-old plan.
   */
  private async weeklyHorizon(now = new Date()) {
    const { generateDaysBefore } = await this.appSettings.monthlySchedule();
    const nextMonth = startOfNextRiyadhMonth(now);
    return now >= addDays(nextMonth, -generateDaysBefore) ? startOfNextRiyadhMonth(nextMonth) : nextMonth;
  }

  /** This month and next: the furthest a weekly schedule is drafted, by the sweep or by hand. Drafts beyond it date from the old year-ahead rule. */
  private draftWindow(now = new Date()) {
    return { start: startOfRiyadhMonth(now), end: startOfNextRiyadhMonth(startOfNextRiyadhMonth(now)) };
  }

  /**
   * Drafts the series' next departures, one transaction each, up to the monthly horizon, and never past a temporary
   * schedule's last day. The office publishes the drafts. Returns how many were made.
   */
  async extendSeries(seriesId: string, announce = false) {
    const [horizon, schedule] = await Promise.all([this.weeklyHorizon(), this.appSettings.monthlySchedule()]);
    let made = 0;
    for (;;) {
      const draft = await this.prisma.$transaction(async (tx) => {
        // Two runs over one series, from a create and from the sweep, take turns so neither drafts a date twice.
        await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${seriesId}))`;
        const next = await this.draftNextInSeries(tx, seriesId, horizon, schedule);
        if (next && announce && made === 0) await this.notifications.toStaff(tx, 'STAFF_FIXED_TRIP_DRAFTED', ['trips.manage'], {}, { tripId: next.id });
        return next;
      }, TRIP_TX_OPTIONS);
      if (!draft) return made;
      made++;
    }
  }

  /** The day after the series' last trip that falls on its weekdays, copied from its latest trip. */
  private async draftNextInSeries(tx: Prisma.TransactionClient, seriesId: string, horizon: Date, schedule: MonthlySchedule) {
    const latest = await tx.trip.findFirst({ where: { seriesId }, orderBy: { departureTime: 'desc' }, select: { departureTime: true } });
    // Drafts made under the old year-ahead rule already cover the window, so nothing is added after them.
    if (!latest || latest.departureTime >= horizon) return null;
    const template = await this.seriesTemplate(tx, seriesId, horizon);
    if (!template?.repeatWeekdays.length) return null;
    const now = new Date();
    const departure = nextWeeklyDate(latest.departureTime, template.repeatWeekdays, template.departureTime, now);
    if (!departure || departure >= horizon || !this.withinSchedule(template, departure)) return null;
    return this.cloneTrip(tx, template.id, departure, {
      schedule: { scheduleType: template.scheduleType, recurrenceCalendar: null, repeatWeekdays: template.repeatWeekdays, repeatUntil: template.repeatUntil },
      seriesId,
      keepBusAndCrew: true,
      bookingOpensAt: bookingOpensAtFor(departure, schedule, now),
    });
  }

  /** A fixed schedule runs on; a temporary one stops at its last day. */
  private withinSchedule(template: { scheduleType: TripScheduleType; repeatUntil: Date | null }, departure: Date) {
    return template.scheduleType === 'FIXED' || (!!template.repeatUntil && departure <= template.repeatUntil);
  }

  /**
   * The trip a series' copies are made from: its latest trip before `before` that is not cancelled, so an edit to this
   * month's trip carries into next month, weekdays and departure time included. With only cancelled ones, the latest of them.
   */
  private async seriesTemplate(db: Prisma.TransactionClient, seriesId: string, before: Date) {
    const select = { id: true, departureTime: true, scheduleType: true, repeatWeekdays: true, repeatUntil: true, origin: true, destination: true } as const;
    const where = { seriesId, departureTime: { lt: before } };
    return (
      (await db.trip.findFirst({ where: { ...where, tripStatus: { not: 'CANCELLED' } }, orderBy: { departureTime: 'desc' }, select })) ??
      (await db.trip.findFirst({ where, orderBy: { departureTime: 'desc' }, select }))
    );
  }

  /**
   * The series' weekdays in a Riyadh month (YYYY-MM), at its departure time: each day already holding a trip of the series,
   * in any state, is taken; a day before the series began, already past, beyond next month or past a temporary schedule's
   * last day is out of range.
   */
  private async seriesMonthPlan(db: Prisma.TransactionClient, seriesId: string, month: string) {
    const range = riyadhMonthRange(month);
    const [first, template] = await Promise.all([
      db.trip.findFirst({ where: { seriesId }, orderBy: { departureTime: 'asc' }, select: { departureTime: true } }),
      this.seriesTemplate(db, seriesId, range.lt),
    ]);
    if (!first || !template?.repeatWeekdays.length) return null;
    const taken = new Set(
      (await db.trip.findMany({ where: { seriesId, departureTime: { gte: range.gte, lt: range.lt } }, select: { departureTime: true } })).map((trip) =>
        riyadhDate(trip.departureTime),
      ),
    );
    const now = new Date();
    const windowEnd = this.draftWindow(now).end;
    const timeOfDay = (((template.departureTime.getTime() + RIYADH_OFFSET_MS) % DAY_MS) + DAY_MS) % DAY_MS;
    const days: { departure: Date; state: 'missing' | 'taken' | 'outOfRange' }[] = [];
    for (let dayStart = range.gte.getTime(); dayStart < range.lt.getTime(); dayStart += DAY_MS) {
      const departure = new Date(dayStart + timeOfDay);
      if (!template.repeatWeekdays.includes(riyadhWeekday(departure))) continue;
      const state = taken.has(riyadhDate(departure))
        ? 'taken'
        : departure <= now || departure < first.departureTime || departure >= windowEnd || !this.withinSchedule(template, departure)
          ? 'outOfRange'
          : 'missing';
      days.push({ departure, state });
    }
    return { template, route: `${template.origin} ← ${template.destination}`, days };
  }

  /**
   * Makes sure every running weekly schedule has its drafts on all its weekdays of this month or next, at once, whatever
   * generateDaysBefore says. Each series is first drafted to the monthly horizon as the sweep would, then any day still
   * without a trip of the series, such as one whose draft was deleted, is drafted. A day that has one is skipped, so running
   * it twice adds nothing. With dryRun nothing is written.
   */
  async generateSeriesMonth(month: string, actor: CrewActor & { permissions: string[] }, dryRun = false) {
    const now = new Date();
    const current = riyadhMonth(now);
    const next = riyadhMonth(startOfNextRiyadhMonth(now));
    if (month !== current && month !== next) {
      throw new BadRequestException(`يُولَّد جدول الشهر الحالي (${current}) أو الشهر القادم (${next}) فقط، والأشهر التالية تُولَّد في وقتها`);
    }
    const schedule = await this.appSettings.monthlySchedule();
    // A branch employee works with the schedules of their city's trips, as in the trips list.
    const city = await servedCity(this.prisma, { userId: actor.userId, permissions: actor.permissions });
    const rows = await this.prisma.trip.findMany({
      where: { seriesId: { not: null }, repeatWeekdays: { isEmpty: false }, ...(city && cityTripWhere(city)) },
      distinct: ['seriesId'],
      select: { seriesId: true },
    });
    const series: { seriesId: string; route: string; created: number; skipped: number; outOfRange: number }[] = [];
    const failed: { route: string; date: string; reason: string }[] = [];
    for (const { seriesId } of rows) {
      const plan = await this.seriesMonthPlan(this.prisma, seriesId, month);
      if (!plan) continue;
      const missing = plan.days.filter((day) => day.state === 'missing');
      let created = missing.length;
      if (!dryRun && missing.length) {
        try {
          await this.extendSeries(seriesId);
        } catch (err) {
          console.error(`Could not extend weekly trips ${seriesId}:`, err.message);
        }
        for (const day of missing) {
          try {
            await this.prisma.$transaction(async (tx) => {
              // Takes turns with the sweep on this series, then checks again: the day may have been drafted meanwhile.
              await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${seriesId}))`;
              const { start, end } = riyadhDayRange(riyadhDate(day.departure))!;
              if (await tx.trip.count({ where: { seriesId, departureTime: { gte: start, lt: end } } })) return;
              const template = await this.seriesTemplate(tx, seriesId, day.departure);
              if (!template?.repeatWeekdays.length) throw new ConflictException('توقف الجدول أثناء التوليد');
              await this.cloneTrip(tx, template.id, day.departure, {
                schedule: { scheduleType: template.scheduleType, recurrenceCalendar: null, repeatWeekdays: template.repeatWeekdays, repeatUntil: template.repeatUntil },
                seriesId,
                keepBusAndCrew: true,
                actor,
                crewReason: 'توليد جدول الشهر',
                bookingOpensAt: bookingOpensAtFor(day.departure, schedule),
              });
            }, TRIP_TX_OPTIONS);
          } catch (err) {
            created--;
            if (!(err instanceof HttpException)) console.error(`Could not draft ${riyadhDate(day.departure)} of weekly trips ${seriesId}:`, err.message);
            failed.push({ route: plan.route, date: riyadhDate(day.departure), reason: err instanceof HttpException ? err.message : 'تعذر إنشاء الرحلة' });
          }
        }
      }
      if (!dryRun) await this.addMissingReturns(seriesId, month);
      series.push({
        seriesId,
        route: plan.route,
        created,
        skipped: plan.days.filter((day) => day.state === 'taken').length,
        outOfRange: plan.days.filter((day) => day.state === 'outOfRange').length,
      });
    }
    const total = (key: 'created' | 'skipped' | 'outOfRange') => series.reduce((sum, entry) => sum + entry[key], 0);
    return {
      month,
      dryRun,
      series: series.length,
      created: total('created'),
      skipped: total('skipped'),
      outOfRange: total('outOfRange'),
      failed,
      bySeries: series,
      // What the modal explains: the two months it can draft, and from when the sweep drafts next month by itself.
      months: [current, next],
      generateDaysBefore: schedule.generateDaysBefore,
      autoGeneratesFrom: addDays(startOfNextRiyadhMonth(now), -schedule.generateDaysBefore),
      farFutureDrafts: await this.prisma.trip.count({ where: this.farFutureDraftsWhere(now, city) }),
    };
  }

  /**
   * The month's draft copies of a series that came out without their way back, though the trip they were copied from has one
   * (drafted before copies looked for it), get it now: their return is switched on and drafted as on saving.
   */
  private async addMissingReturns(seriesId: string, month: string) {
    const range = riyadhMonthRange(month);
    const drafts = await this.prisma.trip.findMany({
      where: { seriesId, tripStatus: 'DRAFT', reverseEnabled: false, reverseTrip: null, convoyLeadId: null, departureTime: { gte: range.gte, lt: range.lt, gt: new Date() } },
      select: { id: true, departureTime: true },
    });
    for (const draft of drafts) {
      try {
        await this.prisma.$transaction(async (tx) => {
          const template = await this.seriesTemplate(tx, seriesId, draft.departureTime);
          const source = template && (await tx.trip.findUnique({ where: { id: template.id }, select: { id: true, tripCode: true, reverseEnabled: true, reversePrice: true } }));
          const wayBack = source && (await this.wayBackOf(tx, source));
          if (!wayBack?.enabled) return;
          await tx.trip.update({ where: { id: draft.id }, data: { reverseEnabled: true, reverseDepartureAt: null, reversePrice: source.reversePrice ?? wayBack.price } });
          await this.syncDraftReverse(tx, draft.id);
        }, TRIP_TX_OPTIONS);
      } catch (err) {
        console.error(`Could not add the return of draft ${draft.id}:`, err.message);
      }
    }
  }

  /** Unpublished weekly copies beyond next month, left by the old year-ahead rule; publishing a series skips them. */
  private farFutureDraftsWhere(now: Date, city?: string[] | null): Prisma.TripWhereInput {
    return {
      seriesId: { not: null },
      tripStatus: 'DRAFT',
      departureTime: { gte: this.draftWindow(now).end },
      ...(city && cityTripWhere(city)),
    };
  }

  /**
   * Deletes the far-future weekly drafts nobody booked, on an admin's explicit request; nothing does this on its own.
   * A draft with a booking or a reverse trip stays, and is counted as kept.
   */
  async deleteFarFutureDrafts() {
    const drafts = await this.prisma.trip.findMany({
      where: { ...this.farFutureDraftsWhere(new Date()), bookings: { none: {} }, reverseTrip: null },
      select: { id: true },
    });
    let deleted = 0;
    for (const draft of drafts) {
      try {
        await this.deleteTrip(draft.id);
        deleted++;
      } catch (err) {
        if (!(err instanceof HttpException)) throw err;
      }
    }
    return { deleted, kept: await this.prisma.trip.count({ where: this.farFutureDraftsWhere(new Date()) }) };
  }

  /**
   * Copies a trip to a new departure as a one-off draft: its route, stops, gathering points, services, prices, stay and
   * visits, under the new month's next number and with no bookings. The bus and crew come along only when they are free
   * and allowed then, as for a weekly copy; otherwise the office assigns them before publishing.
   */
  async duplicateTrip(id: string, departureTime: string, actor?: CrewActor) {
    const departure = new Date(departureTime);
    if (Number.isNaN(departure.getTime())) throw new BadRequestException('موعد الرحلة غير صالح');
    if (departure <= new Date()) throw new BadRequestException('اختر موعدًا قادمًا للرحلة الجديدة');
    const source = await this.prisma.trip.findUnique({ where: { id }, select: { reverseOfTripId: true, convoyLeadId: true, packageDepartures: { select: { packageId: true } } } });
    if (!source) throw new NotFoundException('Trip not found');
    if (source.reverseOfTripId) throw new BadRequestException('الرحلة العكسية تُفتح من رحلة الذهاب ولا تُنسخ');
    if (source.convoyLeadId) throw new BadRequestException('هذا باص إضافي في رحلة، انسخ الرحلة من باصها الأول فتُنسخ باصاتها معها');
    const draft = await this.prisma.$transaction(async (tx) => {
      for (const row of source.packageDepartures) await assertTripFitsPackage(tx, row.packageId, departure);
      return this.cloneTrip(tx, id, departure, {
        schedule: { scheduleType: 'TEMPORARY', recurrenceCalendar: null, repeatWeekdays: [], repeatUntil: null },
        keepBusAndCrew: true,
        actor,
        crewReason: 'نسخة من رحلة',
      });
    }, TRIP_TX_OPTIONS);
    return { id: draft.id, tripCode: draft.tripCode, tripStatus: draft.tripStatus, departureTime: draft.departureTime, busId: draft.busId };
  }

  /** Whether the bus and crew are free and allowed at that time; a copy that cannot keep them waits for the office to assign. */
  private async canAssign(tx: Prisma.TransactionClient, assignment: { busId: string | null; driverIds: string[]; supervisorIds: string[]; start: Date; end: Date }) {
    try {
      if (assignment.busId) {
        const bus = await tx.bus.findUnique({ where: { id: assignment.busId }, select: { status: true } });
        if (bus?.status !== 'ACTIVE') return false;
      }
      await this.assertAssignableStaff(tx, [...assignment.driverIds, ...assignment.supervisorIds]);
      await this.assertNoScheduleConflict(tx, { ...assignment, leaveCheckIds: [...assignment.driverIds, ...assignment.supervisorIds] });
      return true;
    } catch (err) {
      if (err instanceof ConflictException || err instanceof BadRequestException) return false;
      throw err;
    }
  }

  /**
   * Once a fixed trip's date has passed, next year's copy waits as a draft for an employee to review and publish.
   * A cancelled year still counts, since only that year was called off; changing the trip to temporary ends the series.
   */
  async draftNextFixedTrips() {
    const due = await this.prisma.trip.findMany({
      where: { scheduleType: 'FIXED', recurrenceCalendar: { not: null }, recurrenceDoneAt: null, arrivalTime: { lt: new Date() } },
      select: { id: true },
    });
    for (const { id } of due) {
      try {
        await this.prisma.$transaction((tx) => this.draftNextOccurrence(tx, id), TRIP_TX_OPTIONS);
      } catch (err) {
        // One trip that cannot be copied must not hold back the others; the next sweep tries it again.
        console.error(`Could not draft next year's copy of trip ${id}:`, err.message);
      }
    }
  }

  /** Next year's copy: everything except the bus and crew, which are assigned for each year, and the rent that came with the bus. */
  private async draftNextOccurrence(tx: Prisma.TransactionClient, id: string) {
    // Claiming first keeps a second server instance from drafting the same trip again, and a deleted draft from coming back.
    const claimed = await tx.trip.updateMany({ where: { id, recurrenceDoneAt: null }, data: { recurrenceDoneAt: new Date() } });
    if (claimed.count === 0) return;

    const source = await tx.trip.findUniqueOrThrow({ where: { id }, select: { departureTime: true, recurrenceCalendar: true } });
    let departure = source.departureTime;
    do departure = nextYearlyDate(departure, source.recurrenceCalendar);
    while (departure <= new Date());
    const draft = await this.cloneTrip(tx, id, departure, {
      schedule: { scheduleType: 'FIXED', recurrenceCalendar: source.recurrenceCalendar, repeatWeekdays: [], repeatUntil: null },
      keepBusAndCrew: false,
    });
    await this.notifications.toStaff(tx, 'STAFF_FIXED_TRIP_DRAFTED', ['trips.manage'], {}, { tripId: draft.id });
  }

  /**
   * A draft of the trip at another departure, with every date in it moved by the same amount. A weekly copy keeps the bus
   * and crew when they are free then; otherwise the office assigns them before publishing.
   */
  /**
   * Whether a trip has a way back: its return switched on, or a trip back that is not cancelled, made as its reverse or
   * carrying its R number. A copy of it gets its own return then, so a new month's schedule keeps both legs.
   */
  private async wayBackOf(db: Prisma.TransactionClient, trip: { id: string; tripCode: string; reverseEnabled: boolean }) {
    if (trip.reverseEnabled) return { enabled: true, price: null as Prisma.Decimal | null };
    const back = await db.trip.findFirst({
      where: { tripStatus: { not: 'CANCELLED' }, OR: [{ reverseOfTripId: trip.id }, { tripCode: returnTwinCode(trip.tripCode) }] },
      select: { price: true },
    });
    return { enabled: !!back, price: back?.price ?? null };
  }

  private async cloneTrip(
    tx: Prisma.TransactionClient,
    sourceId: string,
    departure: Date,
    options: {
      schedule: Schedule;
      keepBusAndCrew: boolean;
      seriesId?: string;
      actor?: CrewActor;
      crewReason?: string;
      bookingOpensAt?: Date | null;
      /** Makes the copy an extra bus of another trip, under that trip's code; it does not bring buses of its own. */
      convoy?: { leadId: string; order: number; code: string };
    },
  ) {
    const source = await tx.trip.findUniqueOrThrow({
      where: { id: sourceId },
      include: {
        images: true,
        boardingPoints: true,
        departureAreas: true,
        destinationStops: true,
        routePrices: true,
        itineraryStops: true,
        services: { where: { fromBus: false } },
        visits: { orderBy: { sortOrder: 'asc' } },
        accommodations: true,
        packageDepartures: { select: { packageId: true } },
        drivers: true,
        supervisors: true,
        bus: { select: { kind: true, seatCount: true } },
        hotelBookings: { where: { status: 'CONFIRMED' }, orderBy: { number: 'asc' }, include: { hotel: { select: { isActive: true } } } },
      },
    });

    const moved = departure.getTime() - source.departureTime.getTime();
    const shift = <T extends Date | null>(date: T) => (date ? new Date(date.getTime() + moved) : null) as T;
    const wayBack = options.convoy ? null : await this.wayBackOf(tx, source);
    const primaryFirst = (rows: { userId: string; isPrimary: boolean }[]) => [...rows].sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary)).map((row) => row.userId);
    let crew = { busId: null as string | null, driverIds: [] as string[], supervisorIds: [] as string[] };
    if (options.keepBusAndCrew) {
      const window = { start: departure, end: shift(source.arrivalTime) };
      const full = { busId: source.busId, driverIds: primaryFirst(source.drivers), supervisorIds: primaryFirst(source.supervisors) };
      const busOnly = { ...full, driverIds: [], supervisorIds: [] };
      if (await this.canAssign(tx, { ...full, ...window })) crew = full;
      else if (await this.canAssign(tx, { ...busOnly, ...window })) crew = busOnly;
    }
    // The copy keeps the source's seats, unless it rides the source's bus, whose seats may have changed since.
    const layout = crew.busId ? seatLayoutFor(source.bus) : tripSeatLayout(source);
    const seatNumbers = seatNumbersOf(layout);
    const busServices = await busServiceRows(tx, crew.busId);

    const draft = await tx.trip.create({
      data: {
        // A copy, a series' next trip or another bus of the trip stays with the same city.
        ownerCityId: source.ownerCityId,
        ...(options.convoy
          ? { tripCode: options.convoy.code, codePeriod: null, codeNumber: null, convoyLeadId: options.convoy.leadId, convoyOrder: options.convoy.order }
          : await assignTripCode(tx, departure)),
        title: source.title,
        origin: source.origin,
        destination: source.destination,
        departureStation: source.departureStation,
        originWaitMinutes: source.originWaitMinutes,
        originStopSaleMinutes: source.originStopSaleMinutes,
        arrivalPlace: source.arrivalPlace,
        departureTime: departure,
        arrivalTime: shift(source.arrivalTime),
        estimatedArrivalAt: shift(source.estimatedArrivalAt),
        hijriDate: toHijriLabel(departure),
        busType: source.busType,
        price: source.price,
        pricingRules: source.pricingRules === null ? undefined : (source.pricingRules as Prisma.InputJsonValue),
        totalSeats: seatNumbers.length,
        availableSeats: seatNumbers.length,
        seatLayout: storedSeatLayout(layout),
        maxSeatsPerBooking: source.maxSeatsPerBooking,
        miqat: source.miqat,
        crewOpensBeforeMinutes: source.crewOpensBeforeMinutes,
        boardingOpensBeforeMinutes: source.boardingOpensBeforeMinutes,
        boardingClosesAfterMinutes: source.boardingClosesAfterMinutes,
        unpaidBoarding: source.unpaidBoarding,
        tripStatus: 'DRAFT',
        ...options.schedule,
        seriesId: options.seriesId ?? null,
        direction: source.direction,
        bookingType: source.bookingType,
        // On the same packages; each package's trip back is set again for the copy, from the package.
        packageDepartures: source.packageDepartures.length ? { create: source.packageDepartures.map((row) => ({ packageId: row.packageId })) } : undefined,
        busId: crew.busId,
        busRentalPrice: crew.busId ? source.busRentalPrice : null,
        busRentManual: crew.busId ? source.busRentManual : false,
        busRentRoundTotal: crew.busId ? source.busRentRoundTotal : null,
        housingPrice: source.housingPrice,
        privateRoomPrice: source.privateRoomPrice,
        privateRoomCapacity: source.privateRoomCapacity,
        sharedRoomCapacity: source.sharedRoomCapacity,
        alertLeadMinutes: source.alertLeadMinutes,
        alertRepeatMinutes: source.alertRepeatMinutes,
        housingPriceMode: source.housingPriceMode,
        privateRoomPriceBasis: source.privateRoomPriceBasis,
        housingPricePeriod: source.housingPricePeriod,
        // A trip that came back has its copy come back too, even when its return was made apart from the switch.
        reverseEnabled: wayBack ? wayBack.enabled : source.reverseEnabled,
        reverseOpenPercent: source.reverseOpenPercent,
        singlesOverflowPercent: source.singlesOverflowPercent,
        familyRows: source.familyRows,
        waitlistOfferMinutes: source.waitlistOfferMinutes,
        // Without the switch the saved time is not the return's: the copy takes the default (departure + nights).
        reverseDepartureAt: source.reverseEnabled ? shift(source.reverseDepartureAt) : null,
        reversePrice: source.reversePrice ?? wayBack?.price ?? null,
        channelApp: source.channelApp,
        channelBranch: source.channelBranch,
        // Not the source's: its opening belongs to its own month. A weekly copy gets one from the monthly schedule setting.
        bookingOpensAt: options.bookingOpensAt ?? null,
        seats: { createMany: { data: seatNumbers.map((seatNumber) => ({ seatNumber })) } },
        images: { create: source.images.map(({ url }) => ({ url })) },
        webImageUrl: source.webImageUrl,
        // Clock times keep their distance from the departure, so a copy at another hour gathers at the matching hour.
        boardingPoints: { create: source.boardingPoints.map(({ name, time, address, lat, lng, area }) => ({ name, time: shiftClock(time, source.departureTime, departure), address, lat, lng, area })) },
        // Each extra departure keeps its distance from the trip's own.
        departureAreas: {
          create: source.departureAreas.map(({ city, station, departureTime, sortOrder, waitMinutes, stopSaleMinutes }) => ({ city, station, sortOrder, waitMinutes, stopSaleMinutes, departureTime: new Date(departureTime.getTime() + departure.getTime() - source.departureTime.getTime()) })),
        },
        // So do the destinations before the last one, and the price table comes along as it is.
        destinationStops: {
          create: source.destinationStops.map(({ city, place, arrivalTime, sortOrder }) => ({ city, place, sortOrder, arrivalTime: new Date(arrivalTime.getTime() + departure.getTime() - source.departureTime.getTime()) })),
        },
        routePrices: { create: source.routePrices.map(({ fromCity, toCity, price }) => ({ fromCity, toCity, price })) },
        itineraryStops: {
          create: source.itineraryStops.map(({ title, time, desc, kind, sortOrder }) => ({ title, time: shiftClock(time, source.departureTime, departure), desc, kind, sortOrder })),
        },
        services: {
          create: [
            ...source.services.map(({ serviceId }) => ({ serviceId })),
            ...busServices.filter((row) => !source.services.some((picked) => picked.serviceId === row.serviceId)),
          ],
        },
        visits: {
          create: source.visits.map(({ title, desc, imageUrl, lat, lng, visitDate, expectedTime, duration, stopMinutes, travelMinutes, activity, sortOrder }) => ({
            title, desc, imageUrl, lat, lng, expectedTime, duration, stopMinutes, travelMinutes, activity, sortOrder, visitDate: shift(visitDate),
          })),
        },
        accommodations: {
          create: source.accommodations.map(({ name, nights, details, checkInDate, checkOutDate }) => ({
            name, nights, details, checkInDate: shift(checkInDate), checkOutDate: shift(checkOutDate),
          })),
        },
        drivers: { create: crew.driverIds.map((userId, idx) => ({ userId, isPrimary: idx === 0 })) },
        supervisors: { create: crew.supervisorIds.map((userId, idx) => ({ userId, isPrimary: idx === 0 })) },
      },
    });

    // A copy whose rent follows the settings takes today's price, not the one the source was priced at.
    await syncTripRent(tx, { id: draft.id });
    for (const stay of source.hotelBookings) {
      if (!stay.hotel.isActive) continue;
      const nights = Math.round((stay.checkOut.getTime() - stay.checkIn.getTime()) / DAY_MS);
      await this.rooms.openForTrip(tx, draft, stay.hotelId, nights);
    }
    if (crew.driverIds.length || crew.supervisorIds.length) {
      await this.logCrew(
        tx,
        draft.id,
        { drivers: [], supervisors: [] },
        { drivers: crew.driverIds, supervisors: crew.supervisorIds },
        options.actor,
        options.crewReason ?? 'نسخة من جدول الرحلة الأسبوعي',
      );
    }
    // A trip on several buses is copied whole: its other buses come along, each with its bus and crew when they are free.
    if (!options.convoy) {
      const followers = await tx.trip.findMany({
        where: { convoyLeadId: sourceId, tripStatus: { not: 'CANCELLED' } },
        orderBy: { convoyOrder: 'asc' },
        select: { id: true },
      });
      for (const [idx, follower] of followers.entries()) {
        const order = idx + 2;
        await this.cloneTrip(tx, follower.id, departure, {
          ...options,
          schedule: ONE_OFF_SCHEDULE,
          seriesId: undefined,
          convoy: { leadId: draft.id, order, code: convoyCodeOf(draft.tripCode, order) },
        });
      }
      await this.syncDraftReverse(tx, draft.id);
      // The copy takes its place among the month's numbers by its departure date.
      await renumberPeriods(tx, [draft.codePeriod]);
      return tx.trip.findUniqueOrThrow({ where: { id: draft.id } });
    }
    return draft;
  }

  /**
   * One-off, temporary weekly until a last day, fixed yearly on a calendar, or fixed weekly drafted a month at a time.
   * Only the weekly kinds keep weekdays, and only the temporary weekly one a last day.
   */
  private resolveSchedule(input: { scheduleType: TripScheduleType; calendar?: TripCalendar | null; weekdays?: number[]; until?: Date | null; departure: Date }): Schedule {
    const weekdays = [...new Set(input.weekdays ?? [])].sort((a, b) => a - b);
    if (weekdays.length === 0) {
      if (input.scheduleType === 'TEMPORARY') return { scheduleType: 'TEMPORARY', recurrenceCalendar: null, repeatWeekdays: [], repeatUntil: null };
      if (!input.calendar) throw new BadRequestException('حدد تقويم تكرار الرحلة الثابتة: هجري أو ميلادي');
      return { scheduleType: 'FIXED', recurrenceCalendar: input.calendar, repeatWeekdays: [], repeatUntil: null };
    }
    if (input.scheduleType === 'FIXED') return { scheduleType: 'FIXED', recurrenceCalendar: null, repeatWeekdays: weekdays, repeatUntil: null };
    if (!input.until) throw new BadRequestException('حدد آخر يوم تتكرر فيه الرحلة المؤقتة');
    if (input.until <= input.departure) throw new BadRequestException('آخر يوم للتكرار يجب أن يكون بعد موعد الرحلة الأولى');
    if (input.until.getTime() - input.departure.getTime() > WEEKLY_HORIZON_DAYS * DAY_MS) {
      throw new BadRequestException('الرحلة المؤقتة تتكرر سنة على الأكثر، وللأطول اجعلها ثابتة');
    }
    return { scheduleType: 'TEMPORARY', recurrenceCalendar: null, repeatWeekdays: weekdays, repeatUntil: input.until };
  }

  /** Booking can only open before the trip leaves; empty opens it on publish. */
  private resolveBookingOpensAt(value: string | null | undefined, departure: Date) {
    if (!value) return null;
    const opens = new Date(value);
    if (opens >= departure) throw new BadRequestException('موعد فتح الحجز يجب أن يكون قبل موعد انطلاق الرحلة');
    return opens;
  }

  async searchTrips(filters: TripSearchFilters) {
    // A package's trips leave the app when the bus sets off; any other trip stays while a point ahead of the bus is open,
    // unless the settings stop the app's sales at departure.
    const afterDeparture = await this.appSettings.flag('appBookingAfterDeparture');
    // A fixed package's trips as the package sells them: not offered while the settings hide fixed packages from customers.
    if (filters.packageId && !(await this.appSettings.flag('appShowFixedPackages'))) return [];
    const enRoute = !filters.packageId && afterDeparture;
    const where = appTripWhere(filters, { enRoute, showClosed: enRoute });
    if (filters.busType) where.busType = filters.busType;
    if (filters.bookingType) (where.AND as Prisma.TripWhereInput[]).push(bookingTypeWhere(filters.bookingType));
    if (filters.packageId) (where.AND as Prisma.TripWhereInput[]).push(onSalePackage(filters.packageId));

    const now = Date.now();
    const found = await this.prisma.trip.findMany({
      where,
      orderBy: { departureTime: 'asc' },
      take: 100,
      include: { ...PUBLIC_TRIP_INCLUDE, statusUpdates: APP_SALES_STATUS_UPDATES },
    });
    // Asked for a package, its trips as the package sells them; otherwise every trip, one on a package too, as an ordinary trip.
    const trips = filters.packageId ? found.filter((trip) => trip.liveStatus === 'NOT_STARTED').map((trip) => soldAs(trip, filters.packageId)) : found.map(asOrdinaryTrip);
    // With transport + stay, a seat sold alone is priced alone and the customer adds a hotel; a trip including its stay keeps its offer.
    const seatAlone = (trip: { housingPriceMode: string }) =>
      filters.bookingType === 'TRANSPORT_ONLY' || (filters.bookingType === 'WITH_STAY' && trip.housingPriceMode !== 'INCLUDED_IN_BASE');
    const shown = oneBusPerConvoy(trips);
    const view = (trip: (typeof shown)[number], from?: string, to?: string) =>
      toPublicTrip(forDropOff(forDepartureArea(withSeatPrice(forRoutePair(withAppOpenPoints(trip, now, afterDeparture), from, to), seatAlone(trip)), from), to, now));
    if (!filters.pairedReturn) return shown.map((trip) => view(trip, filters.origin, filters.destination));

    // A round trip on transport comes back on the trip linked to its outbound (D001 → R001), never on a day the customer picks:
    // each outbound carries that trip back, and one without a trip back on sale is left to the one-way search.
    const paired = await Promise.all(
      shown.map(async (trip) => {
        const backs = await this.prisma.trip.findMany({
          where: {
            AND: [
              appTripWhere({ origin: matchDestination(trip, filters.destination) ?? trip.destination, destination: matchBoardingCity(trip, filters.origin) ?? trip.origin }),
              { departureTime: { gt: trip.departureTime } },
              ...(filters.bookingType ? [bookingTypeWhere(filters.bookingType)] : []),
              linkedReturnWhere(trip),
            ],
          },
          orderBy: [{ departureTime: 'asc' }, { convoyOrder: 'asc' }],
          include: { ...PUBLIC_TRIP_INCLUDE, statusUpdates: APP_SALES_STATUS_UPDATES },
        });
        // The buses of one convoy are sold in order, as in any search; the first convoy found is the trip back.
        const back = oneBusPerConvoy(backs.map(asOrdinaryTrip)).find((row) => (row.convoyLeadId ?? row.id) === (backs[0]?.convoyLeadId ?? backs[0]?.id));
        return back ? { trip, back } : null;
      }),
    );
    return paired
      .filter((row) => row !== null)
      .map(({ trip, back }) => ({
        ...view(trip, filters.origin, filters.destination),
        // The way back of a multi-city route leaves from where the customer got off and drops them where they boarded.
        pairedReturn: view(back, matchDestination(trip, filters.destination) ?? undefined, matchBoardingCity(trip, filters.origin) ?? undefined),
      }));
  }

  /**
   * What the app's search can offer right now, read from the trips on sale: the trip types staff created,
   * whether packages exist, each departure city with where its buses gather, and the routes between cities.
   * Tabs and city lists follow this, so a new type or route appears in the app as soon as a trip uses it.
   */
  async searchOptions() {
    const now = Date.now();
    const afterDeparture = await this.appSettings.flag('appBookingAfterDeparture');
    // A trip under way still offers its route while a point ahead of the bus is open; a package's trips only before it sets off.
    const trips = (
      await this.prisma.trip.findMany({
        where: appTripWhere({}, { enRoute: afterDeparture }),
        select: {
          origin: true,
          destination: true,
          bookingType: true,
          packageDepartures: { where: { package: { status: 'PUBLISHED' } }, select: { packageId: true } },
          housingPriceMode: true,
          liveStatus: true,
          arrivalTime: true,
          currentBoardingPointId: true,
          ...CREW_WINDOW_SELECT,
          boardingPoints: { select: { id: true, name: true, time: true, lat: true, lng: true, area: true } },
          departureAreas: { select: { city: true } },
          destinationStops: { select: { city: true } },
          statusUpdates: APP_SALES_STATUS_UPDATES,
        },
        orderBy: { departureTime: 'asc' },
        take: 2000,
      })
    );
    // Every trip sells as an ordinary trip while a point ahead of its bus is open; one on a published package is also on the
    // packages tab, until its bus sets off.
    const listed = [
      ...trips.filter((trip) => appStillSells(trip, now, afterDeparture)).map((trip) => ({ trip, isPackage: false })),
      ...trips.filter((trip) => trip.packageDepartures.length > 0 && !hasSetOff(trip, now)).map((trip) => ({ trip, isPackage: true })),
    ];
    // A package the customer builds runs on transport trips, so its route is on the packages tab though no trip belongs to it.
    const customPackages = await this.prisma.package.findMany({
      where: { kind: 'CUSTOM', status: 'PUBLISHED', origin: { not: null }, destination: { not: null }, hotel: { isActive: true } },
      select: { origin: true, destination: true },
    });
    const typeCounts = new Map<string, number>();
    const origins = new Map<string, { lat: number; lng: number; points: number }>();
    const routes = new Map<string, { origin: string; destination: string; bookingType: string; isPackage: boolean }>();
    for (const { trip, isPackage } of listed) {
      // Counted as the tab finds it: the packages tab is not one of the trip types.
      if (!isPackage) typeCounts.set(trip.bookingType, (typeCounts.get(trip.bookingType) ?? 0) + 1);
      // A bus picking up from extra departure areas is offered from each of them too, each with its own points.
      const areas = isPackage
        ? []
        : [...new Set([...trip.departureAreas.map((area) => area.city.trim()), ...trip.boardingPoints.map((point) => point.area?.trim() ?? '')].filter(Boolean))];
      for (const start of [trip.origin, ...areas]) {
        const place = origins.get(start) ?? { lat: 0, lng: 0, points: 0 };
        for (const point of trip.boardingPoints) {
          if (point.lat === null || point.lng === null) continue;
          if ((start === trip.origin ? !!point.area?.trim() : point.area?.trim() !== start) && areas.length > 0) continue;
          place.lat += point.lat;
          place.lng += point.lng;
          place.points += 1;
        }
        origins.set(start, place);
        // A multi-city route reaches each of its destinations, every one a route of its own.
        const ends = isPackage ? [trip.destination] : [...new Set([...trip.destinationStops.map((stop) => stop.city.trim()), trip.destination])];
        for (const end of ends) {
          routes.set(`${start}|${end}|${trip.bookingType}|${isPackage}`, { origin: start, destination: end, bookingType: trip.bookingType, isPackage });
          // A trip whose stay is added on top of the seat also sells the seat alone, so its route is on the transport tab too,
          // as the transport search finds it (bookingTypeWhere). One whose stay is in the price is sold with the stay only.
          if (trip.bookingType === 'WITH_HOTEL' && !isPackage && trip.housingPriceMode !== 'INCLUDED_IN_BASE') {
            routes.set(`${start}|${end}|TRANSPORT_ONLY|false`, { origin: start, destination: end, bookingType: 'TRANSPORT_ONLY', isPackage: false });
          }
        }
      }
      if (trip.bookingType === 'WITH_HOTEL' && !isPackage && trip.housingPriceMode !== 'INCLUDED_IN_BASE') {
        typeCounts.set('TRANSPORT_ONLY', (typeCounts.get('TRANSPORT_ONLY') ?? 0) + 1);
      }
    }
    for (const pkg of customPackages) {
      routes.set(`${pkg.origin}|${pkg.destination}|CUSTOM|true`, { origin: pkg.origin!, destination: pkg.destination!, bookingType: 'CUSTOM_PACKAGE', isPackage: true });
    }
    return {
      // In the order staff know them, and only the ones a customer can book today.
      types: BOOKING_TYPES.filter((type) => typeCounts.has(type)).map((type) => ({ key: type, label: BOOKING_TYPE_LABELS[type] ?? type, trips: typeCounts.get(type) })),
      hasPackages: listed.some((row) => row.isPackage) || customPackages.length > 0,
      // The centre of a city's gathering points, so the app can tell which city a customer is in; null when none has a map pin.
      origins: [...origins.entries()].map(([name, place]) => ({
        name,
        lat: place.points ? place.lat / place.points : null,
        lng: place.points ? place.lng / place.points : null,
      })),
      routes: [...routes.values()],
    };
  }

  /**
   * The nearest later day the search itself lists a bookable trip on, so the day the app offers always shows trips: the
   * same sale rules, and on a round trip the same linked trip back with seats for everyone. Its Riyadh date comes with it,
   * so the app opens that day whatever the phone's time zone.
   */
  async getNextAvailableDate(filters: TripSearchFilters & { after?: string; passengers?: number }) {
    const after = filters.after ? riyadhDayRange(filters.after)?.end : undefined;
    const now = new Date();
    const persons = Math.max(1, filters.passengers ?? 1);
    const candidates = await this.prisma.trip.findMany({
      where: {
        AND: [
          appTripWhere({ origin: filters.origin, destination: filters.destination }),
          { departureTime: { gt: after && after > now ? after : now }, availableSeats: { gte: persons } },
          ...(filters.bookingType ? [bookingTypeWhere(filters.bookingType)] : []),
          ...(filters.packageId ? [{ packageDepartures: { some: { packageId: filters.packageId } } }] : []),
        ],
      },
      orderBy: { departureTime: 'asc' },
      select: { departureTime: true },
      take: 300,
    });
    const days = [...new Set(candidates.map((trip) => riyadhDate(trip.departureTime)))].slice(0, MAX_NEXT_AVAILABLE_DAYS);
    for (const date of days) {
      const listed = await this.searchTrips({ ...filters, date });
      const bookable = listed.filter((trip) => {
        const row = trip as { availableSeats?: number; isBookingClosed?: boolean; pairedReturn?: { availableSeats?: number; isBookingClosed?: boolean } };
        const sells = (leg?: { availableSeats?: number; isBookingClosed?: boolean }) => !!leg && !leg.isBookingClosed && (leg.availableSeats ?? 0) >= persons;
        return sells(row) && (!filters.pairedReturn || sells(row.pairedReturn));
      });
      if (bookable.length > 0) return { departureTime: (bookable[0] as { departureTime: Date }).departureTime, date };
    }
    return { departureTime: null, date: null };
  }

  /**
   * More choices around the day searched: the bookable trips of the days before and after it (the searched day left out),
   * listed exactly as the search lists them, so a round trip comes with its linked trip back and its dates. Days without a
   * trip are skipped before the search runs, so a quiet week costs one query.
   */
  async getNearbyTrips(filters: TripSearchFilters & { around?: string; passengers?: number }) {
    const NEARBY_BEFORE = 3;
    const NEARBY_AFTER = 7;
    const persons = Math.max(1, filters.passengers ?? 1);
    const center = filters.around ? riyadhDayRange(filters.around) : null;
    const now = new Date();
    const anchor = center?.start ?? now;
    const from = new Date(Math.max(now.getTime(), anchor.getTime() - NEARBY_BEFORE * DAY_MS));
    const to = new Date(anchor.getTime() + (NEARBY_AFTER + 1) * DAY_MS);
    const candidates = await this.prisma.trip.findMany({
      where: {
        AND: [
          appTripWhere({ origin: filters.origin, destination: filters.destination }),
          { departureTime: { gte: from, lt: to }, availableSeats: { gte: persons } },
          ...(filters.bookingType ? [bookingTypeWhere(filters.bookingType)] : []),
        ],
      },
      orderBy: { departureTime: 'asc' },
      select: { departureTime: true },
      take: 300,
    });
    const days = [...new Set(candidates.map((trip) => riyadhDate(trip.departureTime)))].filter((day) => day !== filters.around);
    const sells = (leg?: { availableSeats?: number; isBookingClosed?: boolean }) => !!leg && !leg.isBookingClosed && (leg.availableSeats ?? 0) >= persons;
    const perDay = await Promise.all(
      days.map(async (date) => {
        const listed = await this.searchTrips({ ...filters, packageId: undefined, date });
        return listed.filter((trip) => {
          const row = trip as { availableSeats?: number; isBookingClosed?: boolean; pairedReturn?: { availableSeats?: number; isBookingClosed?: boolean } };
          return sells(row) && (!filters.pairedReturn || sells(row.pairedReturn));
        });
      }),
    );
    return perDay.flat();
  }

  /**
   * The trips list. With a from or a to it is the trips page's working view, nearest departure first: from=now (its
   * default) starts at this moment, plus the trips already on the road until they arrive; a date starts at that Riyadh day,
   * and currentMonth at the 1st of this month. Without either, every trip, newest first, as reports and pickers need.
   * Each row carries its expected revenue from the shared metrics, so the table and the cards above it read one figure.
   */
  async getAllAdminTrips(actor: RentActor, query: { from?: string; to?: string; scope?: 'active' | 'ended'; hidden?: 'only'; cityId?: string } = {}) {
    // An employee of a city's branch works with that city's trips.
    const city = actor.userId ? await servedCity(this.prisma, { userId: actor.userId, permissions: actor.permissions }) : null;
    // An employee held to some cities manages only the trips those cities own; a named city narrows the list.
    const owners = scopedCityIds(await loadCityAccess(this.prisma, actor.userId, actor.permissions), query.cityId);
    const departureTime = this.listWindow(query);
    // A trip is over once its arrival has passed: it leaves the pickers and is found in the reports instead.
    const now = new Date();
    // From now (the trips page's default), a trip that has left stays on the page until the settings hide it: so many days
    // after arrival while its account is open, so many days after its account was closed once it is. hidden=only lists
    // just those, for the page's «المخفية» view.
    const kept = query.from === 'now' ? await this.keptPastTripWhere(now) : null;
    const window: Prisma.TripWhereInput | null = !departureTime
      ? null
      : kept && query.hidden === 'only'
        ? { departureTime: { lt: now }, NOT: kept }
        : kept
          ? { OR: [{ departureTime }, { AND: [{ departureTime: { lt: now } }, kept] }] }
          : { departureTime };
    const where: Prisma.TripWhereInput = {
      AND: [city ? cityTripWhere(city) : {}, window ?? {}, owners ? { ownerCityId: { in: owners } } : {}],
      ...(query.scope === 'active' && { arrivalTime: { gt: now } }),
      ...(query.scope === 'ended' && { arrivalTime: { lte: now } }),
    };
    const ascending = query.scope ? query.scope === 'active' : !!departureTime && !(kept && query.hidden === 'only');
    const [trips, revenue] = await Promise.all([
      this.prisma.trip.findMany({
        where,
        orderBy: { departureTime: ascending ? 'asc' : 'desc' },
        include: ADMIN_TRIP_INCLUDE,
      }),
      this.metrics.revenueByTrip(where),
    ]);
    const [ratings, manifest, locked] = await Promise.all([
      tripRatingSummaries(this.prisma, trips.map((trip) => trip.id)),
      manifestSeatsByTrip(this.prisma, trips),
      actor.userId ? hiddenTripIds(this.prisma, { ...actor, userId: actor.userId }) : new Set<string>(),
    ]);
    return trips.map((trip) => ({
      ...withoutRentFor(actor, withSeatPrice(trip)),
      // «قفل حساب الرحلة برقم سري»: the trip is listed, its revenue is not.
      accountLocked: locked.has(trip.id),
      expectedRevenue: locked.has(trip.id) ? null : (revenue.get(trip.id) ?? 0) / 100,
      // The passengers its manifest lists; seats taken (totalSeats - availableSeats) also counts seats closed by the linked trip.
      passengerSeats: manifest.seats.get(trip.id) ?? 0,
      // The bookings those passengers came on: one booking can carry several passengers.
      manifestBookings: manifest.bookings.get(trip.id) ?? 0,
      ratings: ratings.get(trip.id) ?? { count: 0, average: null },
    }));
  }

  /**
   * The past trips the trips page still shows: closed accounts until tripsHideClosedAfterDays after closing, open ones
   * until tripsHideEndedAfterDays after arrival. A way back is closed with its way there, which carries the journey's account.
   */
  private async keptPastTripWhere(now: Date): Promise<Prisma.TripWhereInput> {
    const days = await this.appSettings.numbers('tripsHideEndedAfterDays', 'tripsHideClosedAfterDays');
    const closedCutoff = new Date(now.getTime() - days.tripsHideClosedAfterDays * 24 * 60 * 60 * 1000);
    const endedCutoff = new Date(now.getTime() - days.tripsHideEndedAfterDays * 24 * 60 * 60 * 1000);
    return {
      OR: [
        { financeClosedAt: null, OR: [{ reverseOfTripId: null }, { reverseOf: { is: { financeClosedAt: null } } }], arrivalTime: { gt: endedCutoff } },
        // «not null» is spelled out for the hidden view, which negates this: SQL drops a row whose comparison is with null.
        { financeClosedAt: { not: null, gt: closedCutoff } },
        { reverseOf: { is: { financeClosedAt: { not: null, gt: closedCutoff } } } },
      ],
    };
  }

  /** The departure window of the trips list; null for every trip. */
  private listWindow(query: { from?: string; to?: string }): Prisma.DateTimeFilter | null {
    if (!query.from && !query.to) return null;
    const gte =
      query.from === 'now' ? new Date()
      : query.from === 'currentMonth' ? startOfRiyadhMonth()
      : query.from ? riyadhDayRange(query.from)?.start
      : undefined;
    const lt = query.to ? riyadhDayRange(query.to)?.end : undefined;
    if ((query.from && !gte) || (query.to && !lt)) throw new BadRequestException('التاريخ غير صحيح');
    if (gte && lt && gte >= lt) throw new BadRequestException('تاريخ البداية بعد تاريخ النهاية');
    return { ...(gte && { gte }), ...(lt && { lt }) };
  }

  /**
   * The trips page's occupancy, from the shared metrics: executed trips of the last 30 days and the trips of the next
   * 30 days, apart, overall and for Umrah and Madinah. The branch, destination and type narrow it as they narrow the table.
   */
  async getAdminOccupancy(actor: RentActor, query: { origin?: string; destination?: string; bookingType?: string }) {
    const city = actor.userId ? await servedCity(this.prisma, { userId: actor.userId, permissions: actor.permissions }) : null;
    const scope: Prisma.TripWhereInput = {
      AND: [
        city ? cityTripWhere(city) : {},
        query.origin ? { origin: { contains: query.origin, mode: 'insensitive' } } : {},
        query.destination ? { destination: query.destination } : {},
        query.bookingType ? { bookingType: query.bookingType } : {},
      ],
    };
    const [all, umrah, madinah] = await Promise.all([
      this.metrics.occupancy(scope),
      this.metrics.occupancy({ AND: [scope, placeWhere(UMRAH_PLACES)] }),
      this.metrics.occupancy({ AND: [scope, placeWhere(MADINAH_PLACES)] }),
    ]);
    return { ...all, umrah, madinah };
  }

  /**
   * The branches the trips pages filter by, each by its city: a branch shows the trips leaving from its city.
   * An employee limited to their own branch gets only it, locked; whoever works across branches picks any or none.
   */
  async getTripBranchFilter(actor: RentActor) {
    const me = actor.userId
      ? await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { branch: { select: { id: true, name: true, city: true } } } })
      : null;
    const own = me?.branch?.city?.trim() ? { id: me.branch.id, name: me.branch.name, city: me.branch.city.trim() } : null;
    // The employee's cities (ids; null: every city) decide which cities' branches they may pick.
    const cities = actor.userId ? await servedCity(this.prisma, { userId: actor.userId }) : null;
    if (own && cities && cities.length === 1) return { branches: [own], ownBranchId: own.id, locked: true };
    const branches = await this.prisma.branch.findMany({
      where: { isActive: true, city: { not: null }, ...(cities && { cityId: { in: cities } }) },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, city: true },
    });
    return {
      branches: branches
        .filter((b) => b.city?.trim())
        .map((b) => ({ id: b.id, name: b.name, city: b.city!.trim() })),
      ownBranchId: own?.id ?? null,
      locked: false,
    };
  }

  async getAdminTripById(actor: RentActor, id: string) {
    const trip = await this.prisma.trip.findUnique({ where: { id }, include: ADMIN_TRIP_INCLUDE });
    if (!trip) throw new NotFoundException('Trip not found');
    return { ...withoutRentFor(actor, withSeatPrice(trip)), seatsByCity: await this.seatsByCity(trip) };
  }

  /**
   * Multi-city route: how many seats each boarding city has booked (المقاعد حسب مدينة الصعود), and how many each destination
   * drops. A booking from before bookings kept their city counts in its gathering point's city.
   */
  async seatsByCity(trip: { id: string; origin: string; destination: string; boardingPoints: { name: string; area: string | null }[]; departureAreas: { city: string }[]; destinationStops?: { city: string }[] }) {
    if (!trip.departureAreas.length && !trip.destinationStops?.length) return null;
    const bookings = await this.prisma.booking.findMany({
      where: { tripId: trip.id, status: { in: ['PENDING', 'CONFIRMED', 'BOARDED', 'PENDING_CANCELLATION_REVIEW'] } },
      select: { boardingCity: true, boardingPointName: true, dropOffCity: true, _count: { select: { passengers: true } } },
    });
    const boarding = new Map<string, number>([[trip.origin, 0], ...trip.departureAreas.map((area) => [area.city, 0] as [string, number])]);
    const dropping = new Map<string, number>([...(trip.destinationStops ?? []).map((stop) => [stop.city, 0] as [string, number]), [trip.destination, 0]]);
    const add = (map: Map<string, number>, city: string, seats: number) => {
      const key = [...map.keys()].find((name) => sameCity(name, city)) ?? city;
      map.set(key, (map.get(key) ?? 0) + seats);
    };
    for (const booking of bookings) {
      const seats = booking._count.passengers || 1;
      const area = trip.boardingPoints.find((point) => point.name === booking.boardingPointName)?.area?.trim();
      add(boarding, booking.boardingCity ?? (area || trip.origin), seats);
      add(dropping, booking.dropOffCity ?? trip.destination, seats);
    }
    return {
      boarding: [...boarding.entries()].map(([city, seats]) => ({ city, seats })),
      dropOff: [...dropping.entries()].map(([city, seats]) => ({ city, seats })),
    };
  }

  /** Saved multi-city routes (قوالب المسارات), newest first. */
  routeTemplates() {
    return this.prisma.routeTemplate.findMany({ orderBy: { updatedAt: 'desc' }, take: 200 });
  }

  /** Saves a route under a name; saving again under the same name replaces it. */
  async saveRouteTemplate(dto: { name: string; data: Record<string, unknown> }, byName?: string) {
    const name = dto.name.trim();
    if (!name) throw new BadRequestException('اكتب اسم القالب');
    if (JSON.stringify(dto.data).length > 50_000) throw new BadRequestException('القالب كبير جداً');
    const data = dto.data as Prisma.InputJsonValue;
    const same = await this.prisma.routeTemplate.findFirst({ where: { name }, select: { id: true } });
    return same
      ? this.prisma.routeTemplate.update({ where: { id: same.id }, data: { data, createdByName: byName ?? null } })
      : this.prisma.routeTemplate.create({ data: { name, data, createdByName: byName ?? null } });
  }

  async deleteRouteTemplate(id: string) {
    await this.prisma.routeTemplate.deleteMany({ where: { id } });
    return { deleted: true };
  }

  /** A trip's page; with packageId, as that fixed package sells it, otherwise as an ordinary trip even when it is on a package. */
  async getTripById(id: string, from?: string, packageId?: string, to?: string) {
    // Sold as a fixed package only while the settings show fixed packages to customers.
    if (packageId && !(await this.appSettings.flag('appShowFixedPackages'))) throw new NotFoundException('Trip not found');
    const found = await this.prisma.trip.findFirst({
      where: { id, tripStatus: 'PUBLISHED', channelApp: true, liveStatus: { in: ['NOT_STARTED', 'ON_ROAD', 'AT_POINT', 'STOPPED'] }, ...(packageId && onSalePackage(packageId)) },
      include: { ...PUBLIC_TRIP_INCLUDE, statusUpdates: APP_SALES_STATUS_UPDATES },
    });
    // Under way, the trip is shown with the points ahead of the bus, or marked closed once it has left them all; as a package only before it sets off.
    if (!found || (packageId && found.liveStatus !== 'NOT_STARTED')) throw new NotFoundException('Trip not found');
    const trip = soldAs(found, packageId);
    const [afterDeparture, linkedBack] = await Promise.all([
      this.appSettings.flag('appBookingAfterDeparture'),
      // The trip back as a round trip books it (D007 → R007, or a reverse link), so the page shows the same return day.
      found.reverseOfTripId
        ? null
        : this.prisma.trip.findFirst({
            where: { AND: [linkedReturnWhere(found), { tripStatus: { in: ['PUBLISHED', 'DRAFT', 'COMPLETED'] }, departureTime: { gt: found.departureTime } }] },
            orderBy: [{ departureTime: 'asc' }, { convoyOrder: 'asc' }],
            select: { departureTime: true },
          }),
    ]);
    const shown = toPublicTrip(forDropOff(forDepartureArea(withSeatPrice(forRoutePair(withAppOpenPoints(trip, Date.now(), afterDeparture), from, to)), from), to));
    const ownReturn = (shown as { returnDepartureAt?: Date | null }).returnDepartureAt ?? null;
    return { ...shown, returnDepartureAt: linkedBack?.departureTime ?? ownReturn };
  }

  private async assertAssignableStaff(db: Prisma.TransactionClient, userIds: string[] = []) {
    if (userIds.length === 0) return;
    const staff = await db.user.count({
      where: {
        id: { in: userIds },
        role: { not: 'PASSENGER' },
        blockedAt: null,
        NOT: [{ driverProfile: { is: { isActive: false } } }, { employeeProfile: { is: { status: { in: ['TERMINATED', 'SUSPENDED'] } } } }],
      },
    });
    if (staff !== new Set(userIds).size) {
      throw new BadRequestException('لا يمكن الإسناد إلا لحسابات موظفين أو سائقين نشطين');
    }
  }

  /** The rent the trip form offers for a bus on a route: the bus's settings first, then its office's table. */
  async busRentQuote(query: { busId?: string; origin?: string; destination?: string }) {
    const quote = await rentQuote(this.prisma, query.busId, query.origin ?? '', query.destination ?? '');
    return { oneWay: quote.oneWay === null ? null : Number(quote.oneWay), roundTrip: quote.roundTrip === null ? null : Number(quote.roundTrip), source: quote.source };
  }

  /**
   * The rent fields a save sets on the trip itself. busRentManual false hands the rent back to the bus's settings (the
   * sync after the save prices it); true keeps what was typed, a round-trip total being split with the way back. A client
   * that sends only a price marks it typed in when it differs from what the trip has. Nothing here leaves the rent alone.
   */
  private rentFields(
    dto: { busRentalPrice?: number | null; busRentManual?: boolean; busRentRoundTotal?: number | null },
    existing?: { busRentalPrice: Prisma.Decimal | null },
  ): { busRentManual?: boolean; busRentRoundTotal?: Prisma.Decimal | null; busRentalPrice?: Prisma.Decimal | null } {
    if (dto.busRentManual === false) return { busRentManual: false };
    if (dto.busRentManual === true) {
      if (dto.busRentRoundTotal !== undefined && dto.busRentRoundTotal !== null) {
        const total = new Prisma.Decimal(dto.busRentRoundTotal);
        return { busRentManual: true, busRentRoundTotal: total, busRentalPrice: outboundShare(total) };
      }
      // An empty box is not a price of its own: the trip goes back to its bus's settings.
      if (dto.busRentalPrice == null) return { busRentManual: false };
      return { busRentManual: true, busRentRoundTotal: null, busRentalPrice: new Prisma.Decimal(dto.busRentalPrice) };
    }
    if (dto.busRentalPrice === undefined || dto.busRentalPrice === null) return {};
    if (existing?.busRentalPrice?.equals(dto.busRentalPrice)) return {};
    return { busRentManual: true, busRentRoundTotal: null, busRentalPrice: new Prisma.Decimal(dto.busRentalPrice) };
  }

  /**
   * Saves the rent of a trip and of its way back as the form sent them, then prices whatever follows the settings. Once the
   * journey's account is closed its rent is part of the profit already posted, so a change is refused until it is reopened.
   */
  private async saveTripRent(
    tx: Prisma.TransactionClient,
    trip: { id: string; busRentalPrice: Prisma.Decimal | null; busRentManual: boolean; busRentRoundTotal: Prisma.Decimal | null },
    dto: UpdateTripDto,
  ) {
    const before = await this.rentSnapshot(tx, trip.id);
    const own = this.rentFields(dto, trip);
    if (Object.keys(own).length) await tx.trip.update({ where: { id: trip.id }, data: own });
    // The way back's own price, from the outbound's form; with a round-trip total it takes its half instead.
    const back = await tx.trip.findUnique({ where: { reverseOfTripId: trip.id }, select: { id: true, busRentalPrice: true } });
    if (back && dto.returnBusRentManual !== undefined && !(dto.busRentManual && dto.busRentRoundTotal != null)) {
      const fields = this.rentFields({ busRentManual: dto.returnBusRentManual, busRentalPrice: dto.returnBusRentalPrice }, back);
      await tx.trip.update({ where: { id: back.id }, data: { ...fields, busRentRoundTotal: null } });
    }
    await this.settleTripRent(tx, [trip.id, ...(back ? [back.id] : [])]);
    const after = await this.rentSnapshot(tx, trip.id);
    if (before !== after) await assertTripAccountOpen(tx, trip.id, 'تغيير إيجار الباص');
  }

  /**
   * Prices the trips from their bus's settings after a save. A rent typed where the bus had no price for the route is first
   * saved to the bus's settings, and the trip then follows them like any other; one typed over an existing price stays the
   * trip's own. A trip whose settings price would come out other than what was typed keeps it as its own.
   */
  private async settleTripRent(tx: Prisma.TransactionClient, ids: string[]) {
    const remembered: { id: string; busRentalPrice: Prisma.Decimal | null; busRentRoundTotal: Prisma.Decimal | null }[] = [];
    for (const id of ids) {
      const trip = await tx.trip.findUnique({
        where: { id },
        select: { id: true, busId: true, origin: true, destination: true, busRentManual: true, busRentalPrice: true, busRentRoundTotal: true },
      });
      if (!trip?.busId || !trip.busRentManual) continue;
      const split = trip.busRentRoundTotal;
      const value = split ?? trip.busRentalPrice;
      if (value === null) continue;
      if (!(await rememberBusRate(tx, trip.busId, trip.origin, trip.destination, split ? 'roundTripPrice' : 'price', value))) continue;
      remembered.push(trip);
      await tx.trip.update({ where: { id }, data: { busRentManual: false } });
    }
    await syncTripRent(tx, { id: { in: ids } });
    for (const typed of remembered) {
      const now = await tx.trip.findUniqueOrThrow({ where: { id: typed.id }, select: { busRentalPrice: true } });
      if (typed.busRentalPrice && now.busRentalPrice?.equals(typed.busRentalPrice)) continue;
      await tx.trip.update({ where: { id: typed.id }, data: { busRentManual: true, busRentalPrice: typed.busRentalPrice, busRentRoundTotal: typed.busRentRoundTotal } });
      await syncTripRent(tx, { id: { in: ids } });
    }
  }

  /** The rents of a trip and its way back, as one string to compare before and after a save. */
  private async rentSnapshot(tx: Prisma.TransactionClient, id: string) {
    const rows = await tx.trip.findMany({ where: { OR: [{ id }, { reverseOfTripId: id }] }, select: { id: true, busRentalPrice: true }, orderBy: { id: 'asc' } });
    return rows.map((row) => `${row.id}:${row.busRentalPrice?.toString() ?? '-'}`).join('|');
  }

  private async assertNoScheduleConflict(
    db: Prisma.TransactionClient,
    window: { busId?: string | null; driverIds: string[]; supervisorIds: string[]; start: Date; end: Date; excludeTripIds?: string[]; leaveCheckIds?: string[] },
  ) {
    const people = [...window.driverIds, ...window.supervisorIds];
    // A supervisor may look after several trips at once, but a driver is behind one wheel (see crewClashResources);
    // the availability endpoint and the operations board read the same rules.
    const resources = crewClashResources(window.busId, window.driverIds, window.supervisorIds);
    if (resources.length === 0) return;

    const clash = await db.trip.findFirst({
      where: {
        ...scheduleOverlapWhere(window.start, window.end, window.excludeTripIds),
        OR: resources,
      },
      select: { tripCode: true },
    });
    if (clash) {
      throw new ConflictException(`الحافلة أو الطاقم مسند لرحلة أخرى في نفس الوقت (${clash.tripCode})`);
    }

    // A bus a company hired whole (حجز باصات) is theirs on those days, and so is the driver put on it.
    const chartered = await db.busCharterBus.findFirst({
      where: {
        ...charterOverlapWhere(window.start, window.end),
        OR: [...(window.busId ? [{ busId: window.busId }] : []), ...(window.driverIds.length ? [{ driverId: { in: window.driverIds } }] : [])],
      },
      select: { plateNumber: true, charter: { select: { code: true, company: { select: { name: true } } } } },
    });
    if (chartered) {
      throw new ConflictException(`الحافلة ${chartered.plateNumber} أو سائقها محجوز لشركة ${chartered.charter.company.name} في هذه الأيام (${chartered.charter.code})`);
    }

    // Approved leave counts in Riyadh calendar days, so any day the trip touches is a day the person must be at work.
    const checkLeave = window.leaveCheckIds ?? people;
    if (checkLeave.length > 0) {
      const away = await db.leaveRequest.findFirst({
        where: { userId: { in: checkLeave }, ...approvedLeaveWhere(window.start, window.end) },
        select: { user: { select: { name: true } }, startDate: true, endDate: true },
      });
      if (away) {
        const range = `${away.startDate.toISOString().slice(0, 10)} إلى ${away.endDate.toISOString().slice(0, 10)}`;
        throw new ConflictException(`${away.user.name ?? 'أحد الطاقم'} في إجازة معتمدة من ${range}، اختر غيره أو عدّل إجازته`);
      }
    }
  }

  private async resolveBus(db: Prisma.TransactionClient, busId?: string | null) {
    if (!busId) return null;
    const bus = await db.bus.findUnique({ where: { id: busId } });
    if (!bus) throw new BadRequestException('الحافلة المحددة غير موجودة');
    if (bus.status !== 'ACTIVE') throw new ConflictException('الحافلة المحددة غير متاحة للتشغيل');
    return bus;
  }

  private assertReverseSettings(
    settings: { enabled: boolean; departureAt?: Date | null; price?: number | Prisma.Decimal | null },
    outbound: OutboundTimes,
  ) {
    if (!settings.enabled) return;
    if (!settings.departureAt) {
      throw new BadRequestException('حدد موعد انطلاق الرحلة العكسية');
    }
    this.assertReverseAfterOutbound(settings.departureAt, outbound);
  }

  /** The bus cannot start back before it has arrived. */
  private assertReverseAfterOutbound(reverseDeparture: Date, outbound: OutboundTimes) {
    if (reverseDeparture <= reachesDestinationAt(outbound)) {
      throw new BadRequestException('موعد الرحلة العكسية يجب أن يكون بعد وصول رحلة الذهاب');
    }
  }

  /** Stores photos by their own bytes, refusing the whole upload if any file is not an image. */
  async saveImages(uploadedById: string, files: UploadedImage[] = []) {
    if (files.length === 0) throw new BadRequestException('اختر صورة واحدة على الأقل');
    const rows = files.map((file) => {
      const mimeType = imageTypeOf(file.buffer);
      if (!mimeType) throw new BadRequestException('الصور المقبولة: JPG أو PNG أو WEBP');
      return { mimeType, size: file.size, data: file.buffer, uploadedById };
    });
    const saved = await this.prisma.$transaction(rows.map((data) => this.prisma.publicImage.create({ data, select: { id: true } })));
    return saved.map(({ id }) => ({ url: `/trips/images/${id}` }));
  }

  async getImage(id: string) {
    const image = await this.prisma.publicImage.findUnique({ where: { id } });
    if (!image) throw new NotFoundException('Image not found');
    return image;
  }

  private assertEstimatedArrival(estimate: Date | null, departure: Date, arrival: Date) {
    if (!estimate) return;
    if (estimate <= departure) throw new BadRequestException('وقت الوصول المتوقع يجب أن يكون بعد وقت الانطلاق');
    if (estimate > arrival) throw new BadRequestException('وقت الوصول المتوقع يجب ألا يتجاوز موعد العودة');
  }

  /**
   * Writes who joined and who left a trip's crew in one change, with who made it. The crew tables only hold who is on
   * a trip now; this is the history behind them.
   */
  private async logCrew(
    tx: Prisma.TransactionClient,
    tripId: string,
    before: { drivers: string[]; supervisors: string[] },
    after: { drivers: string[]; supervisors: string[] },
    actor?: CrewActor,
    reason?: string,
  ) {
    const rows: Prisma.CrewAssignmentLogCreateManyInput[] = [];
    const by = { byId: actor?.userId ?? null, byName: actor?.name ?? null, reason: reason ?? null };
    for (const [role, was, now] of [['DRIVER', before.drivers, after.drivers], ['SUPERVISOR', before.supervisors, after.supervisors]] as const) {
      for (const userId of now.filter((id) => !was.includes(id))) rows.push({ tripId, userId, role, action: 'ASSIGNED', ...by });
      for (const userId of was.filter((id) => !now.includes(id))) rows.push({ tripId, userId, role, action: 'UNASSIGNED', ...by });
    }
    if (rows.length) await tx.crewAssignmentLog.createMany({ data: rows });
  }

  async createTrip(dto: CreateTripDto, actor?: CrewActor) {
    asLandmarkTour(dto, dto.bookingType);
    const departure = new Date(dto.departureTime);
    const estimatedArrivalAt = dto.estimatedArrivalAt ? new Date(dto.estimatedArrivalAt) : null;
    // A one-way trip is over when the bus gets there, so the bus and crew are not held for longer.
    const arrival = dto.arrivalTime ? new Date(dto.arrivalTime) : estimatedArrivalAt ?? new Date(departure.getTime() + DEFAULT_TRIP_DURATION_MS);
    if (arrival <= departure) {
      throw new BadRequestException('وقت الوصول يجب أن يكون بعد وقت الانطلاق');
    }
    this.assertEstimatedArrival(estimatedArrivalAt, departure, arrival);
    if (dto.tripStatus && !['DRAFT', 'PUBLISHED'].includes(dto.tripStatus)) {
      throw new BadRequestException('تُنشأ الرحلة مسودة أو منشورة فقط');
    }
    if (dto.tripStatus === 'PUBLISHED' && departure <= new Date()) {
      throw new BadRequestException('لا يمكن نشر رحلة موعدها في الماضي');
    }
    if (dto.tripStatus === 'PUBLISHED' && !dto.boardingPoints?.length) {
      throw new BadRequestException('أضف نقطة صعود واحدة على الأقل قبل نشر الرحلة');
    }
    if (!isLandmarkTour(dto.bookingType) && dto.origin.trim() === dto.destination.trim()) {
      throw new BadRequestException('نقطة الانطلاق والوجهة يجب أن تكونا مختلفتين');
    }
    const reverseDepartureAt = dto.reverseDepartureAt ? new Date(dto.reverseDepartureAt) : null;
    this.assertReverseSettings(
      { enabled: !!dto.reverseEnabled, departureAt: reverseDepartureAt, price: dto.reversePrice },
      { direction: dto.direction ?? 'ONE_WAY', departureTime: departure, arrivalTime: arrival, estimatedArrivalAt },
    );
    this.assertHousingTerms(dto.bookingType ?? 'TRANSPORT_ONLY', {
      housingPrice: dto.housingPrice ?? null,
      privateRoomPrice: dto.privateRoomPrice ?? null,
      privateRoomCapacity: dto.privateRoomCapacity ?? null,
      housingPriceMode: dto.housingPriceMode ?? 'INCLUDED_IN_BASE',
      privateRoomPriceBasis: dto.privateRoomPriceBasis ?? 'PER_ROOM',
      housingPricePeriod: dto.housingPricePeriod ?? 'PER_STAY',
    });
    const windowDefaults = await this.appSettings.numbers('defaultCrewOpensBeforeMinutes', 'defaultBoardingOpensBeforeMinutes', 'defaultBoardingClosesAfterMinutes', 'panelMaxPassengersPerBooking');
    const crewWindowSettings = {
      crewOpensBeforeMinutes: dto.crewOpensBeforeMinutes ?? windowDefaults.defaultCrewOpensBeforeMinutes,
      boardingOpensBeforeMinutes: dto.boardingOpensBeforeMinutes ?? windowDefaults.defaultBoardingOpensBeforeMinutes,
      boardingClosesAfterMinutes: dto.boardingClosesAfterMinutes ?? windowDefaults.defaultBoardingClosesAfterMinutes,
      unpaidBoarding: dto.unpaidBoarding ?? 'BLOCK',
    };
    this.assertCrewWindowSettings(crewWindowSettings);
    const schedule = this.resolveSchedule({
      scheduleType: dto.scheduleType ?? 'TEMPORARY',
      calendar: dto.recurrenceCalendar,
      weekdays: dto.repeatWeekdays,
      until: dto.repeatUntil ? new Date(dto.repeatUntil) : null,
      departure,
    });
    const bookingOpensAt = this.resolveBookingOpensAt(dto.bookingOpensAt, departure);
    this.assertConvoyAssignments(dto, dto.extraBuses);
    // The first trip of a weekly schedule names the series, so it can be found from any of its copies.
    const id = randomUUID();
    const seriesId = schedule.repeatWeekdays.length ? id : null;

    const created = await this.prisma.$transaction(async (tx) => {
      const bus = await this.resolveBus(tx, dto.busId);
      const layout = seatLayoutFor(bus);
      const seatNumbers = seatNumbersOf(layout);
      const packageIds = tripPackageIds(dto) ?? [];
      const fitted = [];
      for (const packageId of packageIds) fitted.push(await assertTripFitsPackage(tx, packageId, departure));
      // The packages on one trip share its stay, so the first one's nights stand for all of them.
      const pkg = fitted[0] ?? null;
      // A stay with no nights given lasts as long as the package it is sold under.
      const accommodation = dto.accommodation && { ...dto.accommodation, nights: dto.accommodation.nights ?? pkg?.nights ?? undefined };
      await this.assertAssignableStaff(tx, [...(dto.driverIds ?? []), ...(dto.supervisorIds ?? [])]);
      await this.assertNoScheduleConflict(tx, {
        busId: dto.busId,
        driverIds: dto.driverIds ?? [],
        supervisorIds: dto.supervisorIds ?? [],
        start: departure,
        end: arrival,
      });


      const pickedServices = [...new Set(dto.serviceIds ?? [])];
      const serviceRows = [
        ...pickedServices.map((serviceId) => ({ serviceId })),
        ...(await busServiceRows(tx, dto.busId)).filter((row) => !pickedServices.includes(row.serviceId)),
      ];
      const ownerCityId = await ownerCityFor(tx, actor, dto.ownerCityId);

      const trip = await tx.trip.create({
        data: {
          id,
          seriesId,
          ...(ownerCityId && { ownerCityId }),
          // The number is the system's, by departure date within the month (renumbered below). A draft may wait for its number.
          ...((dto.tripStatus || 'DRAFT') === 'DRAFT' && dto.assignCode === false
            ? { tripCode: draftPlaceholderCode(), codePeriod: null, codeNumber: null }
            : await assignTripCode(tx, departure)),
          title: dto.title || 'رحلة عمرة',
          origin: dto.origin,
          destination: dto.destination,
          departureStation: dto.departureStation?.trim() || null,
          originWaitMinutes: dto.originWaitMinutes ?? null,
          originStopSaleMinutes: dto.originStopSaleMinutes ?? null,
          arrivalPlace: dto.arrivalPlace?.trim() || null,
          departureTime: departure,
          arrivalTime: arrival,
          estimatedArrivalAt,
          hijriDate: dto.hijriDate || toHijriLabel(departure),
          busType: dto.busType || 'VIP 2+1',
          price: dto.price,
          pricingRules: dto.pricingRules ? normalizePricingRules(dto.pricingRules) : undefined,
          totalSeats: seatNumbers.length,
          availableSeats: seatNumbers.length,
          seatLayout: storedSeatLayout(layout),
          maxSeatsPerBooking: dto.maxSeatsPerBooking ?? windowDefaults.panelMaxPassengersPerBooking,
          ...crewWindowSettings,
          miqat: dto.miqat === undefined ? 'ميقات قرن المنازل' : dto.miqat.trim(),
          tripStatus: dto.tripStatus || 'DRAFT',
          ...schedule,
          direction: dto.direction || 'ONE_WAY',
          bookingType: dto.bookingType || 'TRANSPORT_ONLY',
          busId: dto.busId || null,
          packageDepartures: packageIds.length ? { create: packageIds.map((packageId) => ({ packageId })) } : undefined,
          ...this.rentFields(dto),
          housingPrice: dto.housingPrice ?? null,
          privateRoomPrice: dto.privateRoomPrice ?? null,
          privateRoomCapacity: dto.privateRoomCapacity ?? null,
          sharedRoomCapacity: dto.sharedRoomCapacity,
          alertLeadMinutes: dto.alertLeadMinutes,
          alertRepeatMinutes: dto.alertRepeatMinutes,
          housingPriceMode: dto.housingPriceMode,
          privateRoomPriceBasis: dto.privateRoomPriceBasis,
          housingPricePeriod: dto.housingPricePeriod,
          reverseEnabled: !!dto.reverseEnabled,
          reverseOpenPercent: dto.reverseOpenPercent ?? 0,
          singlesOverflowPercent: dto.singlesOverflowPercent ?? null,
          familyRows: dto.familyRows ?? null,
          waitlistOfferMinutes: dto.waitlistOfferMinutes ?? null,
          reverseDepartureAt,
          // Coming back only costs the ticket's base price unless the office sets another.
          reversePrice: dto.reverseEnabled ? dto.reversePrice ?? dto.price : dto.reversePrice ?? null,
          channelApp: dto.channelApp ?? true,
          channelBranch: dto.channelBranch ?? true,
          bookingOpensAt,
          seats: {
            createMany: { data: seatNumbers.map((seatNumber) => ({ seatNumber })) },
          },
          images: dto.images?.length ? { create: dto.images.map((url) => ({ url })) } : undefined,
          webImageUrl: dto.webImageUrl?.trim() || null,
          boardingPoints: dto.boardingPoints?.length
            ? { create: dto.boardingPoints.map((bp) => this.toBoardingPoint(bp)) }
            : undefined,
          departureAreas: dto.departureAreas?.length ? { create: this.toDepartureAreas(dto.departureAreas) } : undefined,
          destinationStops: dto.destinationStops?.length ? { create: toDestinationStops(dto.destinationStops, dto.destination) } : undefined,
          routePrices: dto.routePrices?.length ? { create: toRoutePrices(dto.routePrices) } : undefined,
          itineraryStops: dto.itineraryStops?.length
            ? { create: dto.itineraryStops.map((st, idx) => this.toItineraryStop(st, idx)) }
            : undefined,
          services: serviceRows.length ? { create: serviceRows } : undefined,
          visits: dto.visits?.length ? { create: dto.visits.map((v, idx) => this.toVisit(v, idx)) } : undefined,
          accommodations: accommodation ? { create: this.toAccommodation(accommodation) } : undefined,
          drivers: dto.driverIds?.length
            ? { create: dto.driverIds.map((userId, idx) => ({ userId, isPrimary: idx === 0 })) }
            : undefined,
          supervisors: dto.supervisorIds?.length
            ? { create: dto.supervisorIds.map((userId, idx) => ({ userId, isPrimary: idx === 0 })) }
            : undefined,
        },
        include: ADMIN_TRIP_INCLUDE,
      });
      if (accommodation?.hotelId && includesHousing(trip.bookingType)) {
        await this.rooms.openForTrip(tx, trip, accommodation.hotelId, accommodation.nights ?? 1);
      }
      await this.logCrew(tx, trip.id, { drivers: [], supervisors: [] }, { drivers: dto.driverIds ?? [], supervisors: dto.supervisorIds ?? [] }, actor);
      // Crew only see published trips, so a draft is announced when it is published.
      if (trip.tripStatus === 'PUBLISHED') await this.notifications.toTripCrew(tx, 'CREW_TRIP_ASSIGNED', trip.id);
      // Left to the settings, the rent is priced from the bus's table now, so the form and the accounts show it at once.
      await this.settleTripRent(tx, [trip.id]);
      for (const [idx, entry] of (dto.extraBuses ?? []).entries()) await this.addConvoyBus(tx, trip, entry, idx + 2, actor);
      await this.syncDraftReverse(tx, trip.id);
      // The month's numbers follow the departure dates, so a trip made later for an earlier day takes the earlier number.
      await renumberPeriods(tx, [trip.codePeriod]);
      await recordTripStage(tx, [trip.id]);
      return withSeatPrice(await tx.trip.findUniqueOrThrow({ where: { id: trip.id }, include: ADMIN_TRIP_INCLUDE }));
    }, dto.extraBuses?.length ? CONVOY_TX_OPTIONS : TRIP_TX_OPTIONS);
    if (seriesId) this.extendSeriesLater(seriesId);
    const reverseTrip = created.tripStatus === 'PUBLISHED' && created.reverseEnabled ? await this.autoOpenReverse(created.id) : null;
    await this.openFollowerReverses(created.convoyFollowers.map((bus) => bus.id));
    return { ...created, ...(reverseTrip && { reverseTrip }), seriesDrafting: !!seriesId };
  }

  /** The buses of one trip are different buses, and nobody drives two of them; a supervisor may look after several. */
  private assertConvoyAssignments(first: { busId?: string | null; driverIds?: string[] }, extra: TripBusAssignmentDto[] = []) {
    if (extra.length === 0) return;
    const buses = [first.busId, ...extra.map((entry) => entry.busId)].filter(Boolean);
    if (new Set(buses).size !== buses.length) throw new BadRequestException('لا يمكن اختيار نفس الباص مرتين في رحلة واحدة');
    const drivers = [first.driverIds ?? [], ...extra.map((entry) => entry.driverIds ?? [])].flat();
    if (new Set(drivers).size !== drivers.length) throw new BadRequestException('السائق يقود باصًا واحدًا في الرحلة، فلا يُسند لباصين منها');
  }

  /** A code for the trip's bus in this place that no trip holds yet: a bus taken off earlier may still hold its own. */
  private async freeConvoyCode(tx: Prisma.TransactionClient, leadCode: string, order: number) {
    for (let n = order; ; n++) {
      const code = convoyCodeOf(leadCode, n);
      if ((await tx.trip.count({ where: { tripCode: code } })) === 0) return code;
    }
  }

  /**
   * Adds a bus to a trip: a copy of the first bus's trip, with no bookings, then given its own bus, crew and rent and put on
   * sale with the first. Its bus and crew go through the same checks as any trip's.
   */
  private async addConvoyBus(
    tx: Prisma.TransactionClient,
    lead: { id: string; tripCode: string; departureTime: Date; tripStatus: string; bookingOpensAt: Date | null },
    entry: TripBusAssignmentDto,
    order: number,
    actor?: CrewActor,
  ) {
    const follower = await this.cloneTrip(tx, lead.id, lead.departureTime, {
      schedule: ONE_OFF_SCHEDULE,
      keepBusAndCrew: false,
      actor,
      bookingOpensAt: lead.bookingOpensAt,
      convoy: { leadId: lead.id, order, code: await this.freeConvoyCode(tx, lead.tripCode, order) },
    });
    await this.updateOne(
      tx,
      follower.id,
      {
        busId: entry.busId || '',
        driverIds: entry.driverIds ?? [],
        supervisorIds: entry.supervisorIds ?? [],
        ...(entry.busRentalPrice !== undefined && { busRentalPrice: entry.busRentalPrice }),
        ...(lead.tripStatus === 'PUBLISHED' && { tripStatus: 'PUBLISHED' as const }),
      },
      { startsSeries: false },
      actor,
      'إضافة باص للرحلة',
    );
    return follower.id;
  }

  /** Each bus of a trip comes back on its own way back, opened as the first bus's is. */
  private async openFollowerReverses(ids: string[]) {
    if (ids.length === 0) return;
    const due = await this.prisma.trip.findMany({
      where: { id: { in: ids }, tripStatus: 'PUBLISHED', reverseEnabled: true, reverseOfTripId: null, OR: [{ reverseTrip: null }, { reverseTrip: { tripStatus: 'DRAFT' } }], reverseDepartureAt: { gt: new Date() } },
      select: { id: true },
    });
    for (const trip of due) await this.autoOpenReverse(trip.id);
  }

  /**
   * Keeps a trip's other buses in step with an edit of its first: the shared details go to every bus, and when the edit
   * lists the buses, a bus left out is taken off and a new one is added. Editing one of the other buses directly changes
   * that bus alone. Returns the ids of the trip's other buses after the edit.
   */
  private async syncConvoy(tx: Prisma.TransactionClient, leadId: string, dto: UpdateTripDto, actor?: CrewActor, reason?: string) {
    const lead = await tx.trip.findUniqueOrThrow({
      where: { id: leadId },
      select: { id: true, tripCode: true, tripStatus: true, departureTime: true, bookingOpensAt: true, convoyLeadId: true, reverseOfTripId: true, drivers: { select: { userId: true } } },
    });
    if (lead.convoyLeadId) {
      if (dto.extraBuses) throw new BadRequestException('تُعدَّل باصات الرحلة من باصها الأول');
      return [];
    }
    // A way back runs on the buses that went: each bus's return opens from its own trip, so none is added here.
    if (lead.reverseOfTripId && dto.extraBuses?.some((entry) => !entry.tripId)) {
      throw new BadRequestException('باصات رحلة العودة هي باصات رحلة الذهاب، أضف الباص لرحلة الذهاب فتُفتح عودته معها');
    }
    const followers = await tx.trip.findMany({
      where: { convoyLeadId: leadId, tripStatus: { not: 'CANCELLED' } },
      orderBy: { convoyOrder: 'asc' },
      select: { id: true },
    });
    if (followers.length === 0 && !dto.extraBuses?.length) return [];
    if (dto.extraBuses) {
      this.assertConvoyAssignments({ busId: dto.busId, driverIds: dto.driverIds ?? lead.drivers.map((row) => row.userId) }, dto.extraBuses);
      const listed = new Set(dto.extraBuses.map((entry) => entry.tripId).filter(Boolean));
      if ([...listed].some((tripId) => !followers.some((follower) => follower.id === tripId))) {
        throw new BadRequestException('أحد باصات الرحلة غير موجود، حدّث الصفحة وأعد المحاولة');
      }
      for (const follower of followers.filter((row) => !listed.has(row.id))) await this.removeConvoyBus(tx, follower.id);
    }

    const shared = sharedConvoyEdit(dto);
    const hasShared = Object.values(shared).some((value) => value !== undefined);
    const entries: TripBusAssignmentDto[] = dto.extraBuses ?? followers.map((follower) => ({ tripId: follower.id }));
    const ids: string[] = [];
    for (const [idx, entry] of entries.entries()) {
      const order = idx + 2;
      if (!entry.tripId) {
        // The first bus's trip is already saved, so the new bus copies it as it now stands.
        const current = await tx.trip.findUniqueOrThrow({ where: { id: leadId }, select: { id: true, tripCode: true, tripStatus: true, departureTime: true, bookingOpensAt: true } });
        ids.push(await this.addConvoyBus(tx, current, entry, order, actor));
        continue;
      }
      const own: UpdateTripDto = {
        ...(entry.busId !== undefined && { busId: entry.busId || '' }),
        ...(entry.driverIds && { driverIds: entry.driverIds }),
        ...(entry.supervisorIds && { supervisorIds: entry.supervisorIds }),
        ...(entry.busRentalPrice !== undefined && { busRentalPrice: entry.busRentalPrice }),
      };
      if (hasShared || Object.keys(own).length > 0) await this.updateOne(tx, entry.tripId, { ...shared, ...own }, { startsSeries: false }, actor, reason);
      await tx.trip.update({ where: { id: entry.tripId }, data: { convoyOrder: order } });
      ids.push(entry.tripId);
    }
    return ids;
  }

  /**
   * Takes a bus off a trip. Its passengers are never dropped silently: a bus with bookings or an open way back is refused,
   * so staff move them first. A bus that never sold anything is deleted; one with only cancelled bookings is cancelled.
   */
  private async removeConvoyBus(tx: Prisma.TransactionClient, id: string) {
    const bus = await tx.trip.findUniqueOrThrow({
      where: { id },
      select: {
        tripCode: true,
        tripStatus: true,
        reverseTrip: { select: { tripStatus: true } },
        _count: { select: { bookings: true } },
        bookings: { where: { status: { not: 'CANCELLED' } }, select: { id: true }, take: 1 },
      },
    });
    if (bus.bookings.length > 0) throw new ConflictException(`الباص ${bus.tripCode} عليه حجوزات، انقل ركابه إلى باص آخر قبل إزالته من الرحلة`);
    if (bus.reverseTrip && bus.reverseTrip.tripStatus !== 'CANCELLED') {
      throw new ConflictException(`فُتحت رحلة عودة للباص ${bus.tripCode}، ألغِها أولًا ثم أزل الباص`);
    }
    if (bus._count.bookings === 0 && !bus.reverseTrip) {
      await tx.hotelBooking.deleteMany({ where: { tripId: id } });
      await tx.trip.delete({ where: { id } });
      return;
    }
    await tx.hotelRoom.deleteMany({ where: { hotelBooking: { tripId: id } } });
    await tx.hotelBooking.updateMany({ where: { tripId: id, status: 'CONFIRMED' }, data: { status: 'CANCELLED', cancelReason: 'إزالة الباص من الرحلة' } });
    if (bus.tripStatus === 'PUBLISHED') await this.notifications.toTripCrew(tx, 'CREW_TRIP_CANCELLED', id);
    await tx.trip.update({ where: { id }, data: { tripStatus: 'CANCELLED' } });
    await recordTripStage(tx, [id], { note: 'إزالة الباص من الرحلة' });
  }

  /**
   * A year of weekly trips takes a while to copy, so the response does not wait for it. If the server stops halfway,
   * the sweep finishes the series.
   */
  private extendSeriesLater(seriesId: string) {
    this.extendSeries(seriesId).catch((err) => console.error(`Could not draft weekly trips ${seriesId}:`, err.message));
  }

  private toBoardingPoint(bp: CreateTripDto['boardingPoints'][number]) {
    return { name: bp.name, time: bp.time, address: bp.address || '', lat: bp.lat ?? null, lng: bp.lng ?? null, area: bp.area?.trim() || null };
  }

  /**
   * The live bookings that board in one city of a multi-city route: those that name it, and older ones (from before bookings
   * kept their city) whose gathering point is in it. Read before the points are replaced on an edit.
   */
  private async cityBookingIds(tx: Prisma.TransactionClient, trip: { id: string; origin: string }, city: string) {
    const own = sameCity(city, trip.origin);
    const points = await tx.boardingPoint.findMany({ where: { tripId: trip.id, ...(own ? { OR: [{ area: null }, { area: '' }] } : { area: { equals: city, mode: 'insensitive' } }) }, select: { name: true } });
    const rows = await tx.booking.findMany({
      where: {
        tripId: trip.id,
        status: { in: ['PENDING', 'CONFIRMED', 'BOARDED', 'PENDING_CANCELLATION_REVIEW'] },
        OR: [
          { boardingCity: { equals: city, mode: 'insensitive' } },
          ...(points.length ? [{ boardingCity: null, boardingPointName: { in: points.map((point) => point.name) } }] : []),
          // A booking from before the route with no point at all boarded at the origin.
          ...(own ? [{ boardingCity: null, boardingPointName: null }] : []),
        ],
      },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  /**
   * Multi-city route on an edit (مسار الرحلة): the boarding cities, the destinations before the last one and the price table,
   * each replaced only when sent. A stop that has bookings cannot be removed, and a boarding city whose time moves tells its
   * own customers only.
   */
  private async saveRoute(tx: Prisma.TransactionClient, existing: { id: string; tripStatus: string; origin: string; destination: string }, dto: UpdateTripDto) {
    const id = existing.id;
    const origin = dto.origin ?? existing.origin;
    const destination = dto.destination ?? existing.destination;
    if (dto.departureAreas) {
      const before = await tx.tripDepartureArea.findMany({ where: { tripId: id } });
      const next = this.toDepartureAreas(dto.departureAreas);
      for (const gone of before.filter((area) => !next.some((row) => sameCity(row.city, area.city)) && !sameCity(area.city, origin))) {
        if ((await this.cityBookingIds(tx, existing, gone.city)).length) throw new ConflictException(`لا يمكن حذف محطة ${gone.city}: عليها حجوزات. انقل حجوزاتها أو ألغها أولاً`);
      }
      const moved =
        existing.tripStatus === 'PUBLISHED'
          ? next.flatMap((row) => {
              const old = before.find((area) => sameCity(area.city, row.city));
              return old && old.departureTime.getTime() !== row.departureTime.getTime() ? [{ city: row.city, from: old.departureTime, to: row.departureTime }] : [];
            })
          : [];
      // Read before the points change, while the older bookings' points still name their city.
      const told = await Promise.all(moved.map(async (row) => ({ ...row, ids: await this.cityBookingIds(tx, existing, row.city) })));
      await tx.tripDepartureArea.deleteMany({ where: { tripId: id } });
      if (next.length) await tx.tripDepartureArea.createMany({ data: next.map((area) => ({ tripId: id, ...area })) });
      for (const row of told) {
        await this.notifications.toBookingOwners(tx, 'TRIP_TIME_CHANGED', row.ids, {
          origin: row.city,
          departureDate: formatRiyadhDate(row.to),
          departureTime: formatRiyadhTime(row.to),
          oldDepartureDate: formatRiyadhDate(row.from),
          oldDepartureTime: formatRiyadhTime(row.from),
        });
      }
    }
    if (dto.destinationStops) {
      const next = toDestinationStops(dto.destinationStops, destination);
      const before = await tx.tripDestinationStop.findMany({ where: { tripId: id }, select: { city: true } });
      const gone = before.filter((stop) => !next.some((row) => sameCity(row.city, stop.city)) && !sameCity(stop.city, destination));
      if (gone.length) {
        const held = await tx.booking.findFirst({
          where: { tripId: id, status: { in: ['PENDING', 'CONFIRMED', 'BOARDED', 'PENDING_CANCELLATION_REVIEW'] }, OR: gone.map((stop) => ({ dropOffCity: { equals: stop.city, mode: 'insensitive' as const } })) },
          select: { dropOffCity: true },
        });
        if (held) throw new ConflictException(`لا يمكن حذف وجهة ${held.dropOffCity}: عليها حجوزات`);
      }
      await tx.tripDestinationStop.deleteMany({ where: { tripId: id } });
      if (next.length) await tx.tripDestinationStop.createMany({ data: next.map((stop) => ({ tripId: id, ...stop })) });
    }
    if (dto.routePrices) {
      await tx.tripRoutePrice.deleteMany({ where: { tripId: id } });
      const rows = toRoutePrices(dto.routePrices);
      if (rows.length) await tx.tripRoutePrice.createMany({ data: rows.map((row) => ({ tripId: id, ...row })) });
    }
  }

  private toDepartureAreas(areas: NonNullable<CreateTripDto['departureAreas']>) {
    const cities = areas.map((area) => area.city.trim());
    if (new Set(cities).size !== cities.length) throw new BadRequestException('منطقة الانطلاق مكررة، لكل مدينة كرت واحد');
    if (areas.some((area) => Number.isNaN(new Date(area.departureTime).getTime()))) throw new BadRequestException('موعد انطلاق إحدى المناطق غير صحيح');
    return areas.map((area, sortOrder) => ({
      city: area.city.trim(),
      station: area.station?.trim() || null,
      departureTime: new Date(area.departureTime),
      sortOrder,
      waitMinutes: area.waitMinutes ?? null,
      stopSaleMinutes: area.stopSaleMinutes ?? null,
    }));
  }

  private toItineraryStop(st: CreateTripDto['itineraryStops'][number], sortOrder: number) {
    return { title: st.title, time: st.time, desc: st.desc || '', kind: st.kind ?? 'STOP', sortOrder };
  }

  private toVisit(v: CreateTripDto['visits'][number], sortOrder: number) {
    return {
      title: v.title,
      desc: v.desc || '',
      imageUrl: v.imageUrl || null,
      lat: v.lat ?? null,
      lng: v.lng ?? null,
      visitDate: v.visitDate ? new Date(v.visitDate) : null,
      expectedTime: v.expectedTime || null,
      duration: v.duration || null,
      stopMinutes: v.stopMinutes ?? null,
      travelMinutes: v.travelMinutes ?? null,
      activity: v.activity?.trim() || null,
      sortOrder,
    };
  }

  private assertHousingTerms(bookingType: string, terms: HousingTerms) {
    if (!includesHousing(bookingType)) return;
    if (terms.housingPriceMode === 'ADDED_TO_BASE' && terms.housingPrice === null && terms.privateRoomPrice === null) {
      throw new BadRequestException('أدخل سعر السكن، لأنه يضاف إلى السعر الأساسي');
    }
  }

  private toAccommodation(a: CreateTripDto['accommodation']) {
    return {
      nights: a.nights ?? 1,
      name: a.name,
      details: a.details || '',
      checkInDate: a.checkInDate ? new Date(a.checkInDate) : null,
      checkOutDate: a.checkOutDate ? new Date(a.checkOutDate) : null,
    };
  }

  /**
   * The only status moves an edit may make. Cancelling has its own action that handles the bookings, and the sweep
   * completes trips on its own once they arrive; an employee may complete one early, but only after it has left.
   */
  private async assertStatusChange(
    existing: { tripStatus: string; departureTime: Date; _count: { boardingPoints: number } },
    dto: UpdateTripDto,
    now: Date,
    hasSales: () => Promise<boolean>,
  ) {
    const from = existing.tripStatus;
    const to = dto.tripStatus ?? from;
    const pointsAfter = dto.boardingPoints ? dto.boardingPoints.length : existing._count.boardingPoints;
    if (to === 'PUBLISHED' && pointsAfter === 0 && (from !== 'PUBLISHED' || dto.boardingPoints)) {
      throw new BadRequestException('أضف نقطة صعود واحدة على الأقل قبل نشر الرحلة');
    }
    if (to === from) return;
    if (from === 'COMPLETED') throw new ConflictException('لا يمكن تغيير حالة رحلة مكتملة');
    if (from === 'DRAFT' && to === 'PUBLISHED') return;
    if (from === 'PUBLISHED' && to === 'DRAFT') {
      if (await hasSales()) throw new ConflictException('لا يمكن إرجاع رحلة لها حجوزات إلى مسودة. ألغِ الرحلة أو أغلق قنوات الحجز بدلًا من ذلك');
      return;
    }
    if (from === 'PUBLISHED' && to === 'COMPLETED') {
      if (existing.departureTime > now) throw new ConflictException('لا يمكن إكمال رحلة قبل انطلاقها');
      return;
    }
    throw new BadRequestException('لا يمكن نقل الرحلة إلى هذه الحالة');
  }

  /**
   * The bus, drivers and supervisors of a trip and of the other buses of its convoy, for the crew dialog of the booking
   * screen. Staff who may only assign crew see this rather than the whole trip form.
   */
  async crewSheet(id: string) {
    const trip = await this.prisma.trip.findUnique({ where: { id }, select: { id: true, convoyLeadId: true } });
    if (!trip) throw new NotFoundException('الرحلة غير موجودة');
    const leadId = trip.convoyLeadId ?? trip.id;
    const person = { orderBy: { isPrimary: 'desc' as const }, select: { userId: true, user: { select: { name: true } } } };
    const [rows, buses] = await Promise.all([
      this.prisma.trip.findMany({
        where: { OR: [{ id: leadId }, { convoyLeadId: leadId }], tripStatus: { not: 'CANCELLED' } },
        orderBy: { convoyOrder: 'asc' },
        select: { id: true, tripCode: true, tripStatus: true, departureTime: true, arrivalTime: true, busId: true, bus: { select: { plateNumber: true, model: true } }, drivers: person, supervisors: person },
      }),
      this.prisma.bus.findMany({ where: { status: 'ACTIVE' }, orderBy: { plateNumber: 'asc' }, select: { id: true, plateNumber: true, model: true, seatCount: true, fixedDriverId: true } }),
    ]);
    return {
      trips: rows.map(({ drivers, supervisors, ...row }) => ({
        ...row,
        drivers: drivers.map((d) => ({ id: d.userId, name: d.user.name })),
        supervisors: supervisors.map((s) => ({ id: s.userId, name: s.user.name })),
      })),
      buses,
    };
  }

  /**
   * Assigning the crew alone, for staff allowed only that. It goes through updateTrip, so the same rules hold as on the
   * trip form: schedule clashes, eligible staff, seat plans, the linked way back, the crew's notifications and history.
   */
  async assignCrew(id: string, dto: { busId?: string | null; driverIds?: string[]; supervisorIds?: string[] }, actor: CrewActor) {
    const trip = await this.prisma.trip.findUnique({ where: { id }, select: { tripStatus: true, arrivalTime: true } });
    if (!trip) throw new NotFoundException('الرحلة غير موجودة');
    if (trip.tripStatus === 'CANCELLED' || trip.tripStatus === 'COMPLETED') throw new BadRequestException('لا يمكن تغيير طاقم رحلة ملغاة أو منتهية');
    const crew: UpdateTripDto = {
      ...(dto.busId !== undefined && { busId: dto.busId || '' }),
      ...(dto.driverIds && { driverIds: [...new Set(dto.driverIds)] }),
      ...(dto.supervisorIds && { supervisorIds: [...new Set(dto.supervisorIds)] }),
    };
    if (Object.keys(crew).length) await this.updateTrip(id, crew, actor, 'من شاشة الحجز');
    return this.crewSheet(id);
  }

  async updateTrip(id: string, dto: UpdateTripDto, actor?: CrewActor, reason?: string) {
    if (dto.tripStatus === 'CANCELLED') {
      throw new BadRequestException('استخدم إجراء إلغاء الرحلة حتى تُعالج حجوزاتها');
    }

    asLandmarkTour(dto, dto.bookingType);
    const flags = { startsSeries: false };
    const multiBus = !!dto.extraBuses?.length || (await this.prisma.trip.count({ where: { convoyLeadId: id, tripStatus: { not: 'CANCELLED' } } })) > 0;
    const { result, followerIds } = await this.prisma.$transaction(async (tx) => {
      // The month's numbering lock comes before the trip's row lock, as in every renumbering, so two edits cannot deadlock.
      const current = await tx.trip.findUnique({ where: { id }, select: { departureTime: true, codePeriod: true } });
      if (current) await lockPeriods(tx, [current.codePeriod, codePeriodOf(current.departureTime), dto.departureTime ? codePeriodOf(new Date(dto.departureTime)) : null]);
      const saved = await this.updateOne(tx, id, dto, flags, actor, reason);
      const followerIds = multiBus || dto.extraBuses ? await this.syncConvoy(tx, id, dto, actor, reason) : [];
      // A new date, a publish or the draft's code choice can change the trip's number and its month's order.
      const codeBefore = saved.tripCode;
      await this.syncDraftReverse(tx, id);
      await syncTripCode(tx, id, dto.assignCode);
      const recoded = (await tx.trip.findUniqueOrThrow({ where: { id }, select: { tripCode: true } })).tripCode !== codeBefore;
      // The list of buses or the codes changed after the first was read, so it is read again.
      const result =
        followerIds.length || dto.extraBuses || recoded ? withSeatPrice(await tx.trip.findUniqueOrThrow({ where: { id }, include: ADMIN_TRIP_INCLUDE })) : saved;
      return { result, followerIds };
    }, multiBus ? CONVOY_TX_OPTIONS : TRIP_TX_OPTIONS);
    const startsSeries = flags.startsSeries;
    if (startsSeries) this.extendSeriesLater(id);
    // Publishing the way there opens the way back with it; see openPendingReverses.
    const opensReverse =
      result.tripStatus === 'PUBLISHED' && result.reverseEnabled && !result.reverseOfTripId && (!result.reverseTrip || result.reverseTrip.tripStatus === 'DRAFT') && !!result.reverseDepartureAt && result.reverseDepartureAt > new Date();
    const reverseTrip = opensReverse ? await this.autoOpenReverse(id) : null;
    await this.openFollowerReverses(followerIds);
    return { ...result, ...(reverseTrip && { reverseTrip }), seriesDrafting: startsSeries };
  }

  /** One trip's edit, inside the caller's transaction; updateTrip runs it for the first bus and syncConvoy for the others. */
  private async updateOne(tx: Prisma.TransactionClient, id: string, dto: UpdateTripDto, flags: { startsSeries: boolean }, actor?: CrewActor, reason?: string) {
    if (dto.tripStatus === 'CANCELLED') {
      throw new BadRequestException('استخدم إجراء إلغاء الرحلة حتى تُعالج حجوزاتها');
    }
    {
      // Bookings take this lock too, so none can be sold between the checks below and the save.
      await lockTripsWithLinked(tx, [id]);
      const existing = await tx.trip.findUnique({
        where: { id },
        include: {
          drivers: true,
          supervisors: true,
          accommodations: true,
          packageDepartures: { select: { packageId: true } },
          reverseTrip: { include: { drivers: true, supervisors: true } },
          reverseOf: { select: { direction: true, departureTime: true, arrivalTime: true, estimatedArrivalAt: true } },
          _count: { select: { boardingPoints: true } },
        },
      });
      if (!existing) throw new NotFoundException('Trip not found');
      if (existing.tripStatus === 'CANCELLED') {
        throw new ConflictException('لا يمكن تعديل رحلة ملغاة');
      }
      // A cancelled reverse sells nothing, so the outbound is free again: its direction can be corrected and the reverse opened anew.
      const openReverse = existing.reverseTrip && !['CANCELLED', 'DRAFT'].includes(existing.reverseTrip.tripStatus) ? existing.reverseTrip : null;
      // A draft return is put on sale with its way there, never on its own: it would sell seats the way there has not settled.
      if (existing.reverseOfTripId && existing.tripStatus === 'DRAFT' && dto.tripStatus === 'PUBLISHED') {
        const outbound = await tx.trip.findUnique({ where: { id: existing.reverseOfTripId }, select: { tripStatus: true, tripCode: true } });
        if (outbound?.tripStatus !== 'PUBLISHED') throw new BadRequestException(`تُنشر رحلة العودة تلقائيًا مع نشر رحلة الذهاب ${outbound?.tripCode ?? ''}`.trim());
      }
      const now = new Date();
      let soldCount: number | undefined;
      const hasSales = async () => (soldCount ??= await tx.booking.count({ where: { tripId: id, status: { not: 'CANCELLED' } } })) > 0;
      await this.assertStatusChange(existing, dto, now, hasSales);
      // What was sold depends on these: a stay that was or was not included, and whether the seats are held for the way back.
      if (dto.bookingType && includesHousing(dto.bookingType) !== includesHousing(existing.bookingType) && (await hasSales())) {
        throw new ConflictException('لا يمكن تغيير نوع الحجز بين سكن وبدون سكن بعد بيع مقاعد في الرحلة');
      }
      if (dto.direction && dto.direction !== existing.direction && (await hasSales())) {
        throw new ConflictException('لا يمكن تغيير اتجاه الرحلة بعد بيع مقاعد فيها');
      }
      // A reverse trip is edited like any other, its bus too. Its seats are linked to the outbound's, so applySeatLayout below
      // still refuses a vehicle with a different seat plan; and once it has its own bus, changes to the outbound's bus no longer reach it.
      // The direction decides whether the two trips share seats, and sales already made depend on that.
      if (openReverse && dto.direction && dto.direction !== existing.direction) {
        throw new ConflictException('لا يمكن تغيير اتجاه رحلة لها رحلة عكسية مفتوحة. ألغِ الرحلة العكسية أولًا ثم غيّر الاتجاه وأعد فتحها');
      }
      if (existing.reverseOfTripId && dto.scheduleType === 'FIXED') {
        throw new BadRequestException('الرحلة العكسية لا يمكن أن تكون ثابتة، فهي تتبع رحلة الذهاب');
      }
      if (existing.reverseOfTripId && dto.repeatWeekdays?.length) {
        throw new BadRequestException('الرحلة العكسية لا تتكرر، فهي تتبع رحلة الذهاب');
      }

      const departure = dto.departureTime ? new Date(dto.departureTime) : existing.departureTime;
      const scheduleTouched = [dto.scheduleType, dto.recurrenceCalendar, dto.repeatWeekdays, dto.repeatUntil].some((value) => value !== undefined);
      const schedule: Partial<Schedule> & { seriesId?: string } = scheduleTouched
        ? this.resolveSchedule({
            scheduleType: dto.scheduleType ?? existing.scheduleType,
            calendar: dto.recurrenceCalendar ?? existing.recurrenceCalendar,
            weekdays: dto.repeatWeekdays ?? existing.repeatWeekdays,
            until: dto.repeatUntil === undefined ? existing.repeatUntil : dto.repeatUntil ? new Date(dto.repeatUntil) : null,
            departure,
          })
        : {};
      // A one-off trip made weekly starts its own series; a trip already in one stays in it.
      if (schedule.repeatWeekdays?.length && !existing.seriesId) {
        schedule.seriesId = id;
        flags.startsSeries = true;
      }
      // A new departure with no new arrival keeps the trip's length, so moving a trip later needs only one date.
      const arrival = dto.arrivalTime
        ? new Date(dto.arrivalTime)
        : new Date(existing.arrivalTime.getTime() + departure.getTime() - existing.departureTime.getTime());
      if (arrival <= departure) {
        throw new BadRequestException('وقت الوصول يجب أن يكون بعد وقت الانطلاق');
      }
      // Like the arrival, a moved departure carries the expected arrival along unless a new one was given.
      const estimatedArrivalAt = dto.estimatedArrivalAt !== undefined
        ? (dto.estimatedArrivalAt ? new Date(dto.estimatedArrivalAt) : null)
        : existing.estimatedArrivalAt && new Date(existing.estimatedArrivalAt.getTime() + departure.getTime() - existing.departureTime.getTime());
      this.assertEstimatedArrival(estimatedArrivalAt, departure, arrival);
      const nextStatus = dto.tripStatus ?? existing.tripStatus;
      // Only publishing or moving a trip into the past is refused. A trip already under way can still get a replacement bus or crew.
      const departureMoved = departure.getTime() !== existing.departureTime.getTime();
      if (nextStatus === 'PUBLISHED' && departure <= now && (existing.tripStatus !== 'PUBLISHED' || departureMoved)) {
        throw new BadRequestException('لا يمكن نشر رحلة موعدها في الماضي');
      }
      if (existing.reverseOf && departureMoved) this.assertReverseAfterOutbound(departure, existing.reverseOf);
      const bookingOpensAt =
        dto.bookingOpensAt !== undefined || departureMoved
          ? this.resolveBookingOpensAt(dto.bookingOpensAt === undefined ? existing.bookingOpensAt?.toISOString() : dto.bookingOpensAt, departure)
          : undefined;
      const crewWindowSettings = {
        crewOpensBeforeMinutes: dto.crewOpensBeforeMinutes ?? existing.crewOpensBeforeMinutes,
        boardingOpensBeforeMinutes: dto.boardingOpensBeforeMinutes ?? existing.boardingOpensBeforeMinutes,
        boardingClosesAfterMinutes: dto.boardingClosesAfterMinutes ?? existing.boardingClosesAfterMinutes,
        unpaidBoarding: dto.unpaidBoarding ?? existing.unpaidBoarding,
      };
      this.assertCrewWindowSettings(crewWindowSettings);
      // New times mean new moments, so the crew hears about them again.
      const crewWindowMoved =
        departure.getTime() !== existing.departureTime.getTime() ||
        crewWindowSettings.crewOpensBeforeMinutes !== existing.crewOpensBeforeMinutes ||
        crewWindowSettings.boardingOpensBeforeMinutes !== existing.boardingOpensBeforeMinutes ||
        crewWindowSettings.boardingClosesAfterMinutes !== existing.boardingClosesAfterMinutes;

      // The packages the trip leaves on: a new one, or all of them when the departure moved, must take its day.
      const packagesBefore = existing.packageDepartures.map((row) => row.packageId);
      const packageIds = tripPackageIds(dto) ?? packagesBefore;
      for (const packageId of packageIds) if (departureMoved || !packagesBefore.includes(packageId)) await assertTripFitsPackage(tx, packageId, departure);

      const busId = dto.busId !== undefined ? dto.busId || null : existing.busId;
      const bus = dto.busId !== undefined ? await this.resolveBus(tx, busId) : null;
      // A bus may arrive after the trip went on sale: a single already seated outside its singles range keeps the seat, as staff may seat singles in family seats.
      // A van or minibus brings its own seats. Taking the vehicle off leaves the seats as they are until another is chosen.
      if (bus && busId !== existing.busId) await applySeatLayout(tx, id, seatLayoutFor(bus));
      const driverIds = dto.driverIds ?? existing.drivers.map((d) => d.userId);
      const supervisorIds = dto.supervisorIds ?? existing.supervisors.map((s) => s.userId);
      // Only people joining the crew now are checked: someone already on it who was since suspended, or was approved
      // leave knowing of the trip, must not stop every later edit of it.
      const current = new Set([...existing.drivers, ...existing.supervisors].map((member) => member.userId));
      const added = [...(dto.driverIds ?? []), ...(dto.supervisorIds ?? [])].filter((userId) => !current.has(userId));
      await this.assertAssignableStaff(tx, added);
      // A trip and its reverse share the bus and crew by design, so they never clash with each other. The buses of one trip
      // are saved together, so a driver moving from one of them to another does not clash with where they were before;
      // that the buses and drivers of one trip differ is checked on the whole list (assertConvoyAssignments).
      const convoyKey = existing.convoyLeadId ?? id;
      const siblings = await tx.trip.findMany({ where: { OR: [{ id: convoyKey }, { convoyLeadId: convoyKey }] }, select: { id: true } });
      const excludeTripIds = [id, existing.reverseOfTripId, existing.reverseTrip?.id, ...siblings.map((row) => row.id)].filter(Boolean);
      await this.assertNoScheduleConflict(tx, { busId, driverIds, supervisorIds, start: departure, end: arrival, excludeTripIds, leaveCheckIds: added });

      // A trip that is itself a way back never has a way back of its own.
      const reverseEnabled = existing.reverseOfTripId ? false : dto.reverseEnabled ?? existing.reverseEnabled;
      const outboundAfter = { direction: dto.direction ?? existing.direction, departureTime: departure, arrivalTime: arrival, estimatedArrivalAt };
      const moved = departure.getTime() - existing.departureTime.getTime();
      // Moving the outbound carries the way back along with it, unless a new time for it was given.
      const reverseDepartureAt = dto.reverseDepartureAt
        ? new Date(dto.reverseDepartureAt)
        : existing.reverseDepartureAt && new Date(existing.reverseDepartureAt.getTime() + moved);
      if (!openReverse) {
        this.assertReverseSettings(
          { enabled: reverseEnabled, departureAt: reverseDepartureAt, price: dto.reversePrice ?? existing.reversePrice },
          outboundAfter,
        );
      }

      this.assertHousingTerms(dto.bookingType ?? existing.bookingType, {
        housingPrice: dto.housingPrice === undefined ? existing.housingPrice : dto.housingPrice,
        privateRoomPrice: dto.privateRoomPrice === undefined ? existing.privateRoomPrice : dto.privateRoomPrice,
        privateRoomCapacity: dto.privateRoomCapacity === undefined ? existing.privateRoomCapacity : dto.privateRoomCapacity,
        housingPriceMode: dto.housingPriceMode ?? existing.housingPriceMode,
        privateRoomPriceBasis: dto.privateRoomPriceBasis ?? existing.privateRoomPriceBasis,
        housingPricePeriod: dto.housingPricePeriod ?? existing.housingPricePeriod,
      });

      // Only an employee with every city may move a trip to another city; its way back moves with it, and what its
      // bookings owe between cities follows (recordIntercityDue writes the difference).
      const ownerCityId = await ownerCityFor(tx, actor, dto.ownerCityId, existing.ownerCityId);
      if (ownerCityId) {
        const moved = [id, ...(existing.reverseTrip ? [existing.reverseTrip.id] : [])];
        await tx.trip.updateMany({ where: { id: { in: moved } }, data: { ownerCityId } });
        const sold = await tx.booking.findMany({ where: { tripId: { in: moved } }, select: { id: true } });
        for (const booking of sold) await recordIntercityDue(tx, booking.id, 'تغيير مدينة الرحلة');
      }

      await tx.trip.update({
        where: { id },
        data: {
          title: dto.title,
          origin: dto.origin,
          destination: dto.destination,
          departureStation: dto.departureStation === undefined ? undefined : dto.departureStation?.trim() || null,
          webImageUrl: dto.webImageUrl === undefined ? undefined : dto.webImageUrl?.trim() || null,
          originWaitMinutes: dto.originWaitMinutes,
          originStopSaleMinutes: dto.originStopSaleMinutes,
          arrivalPlace: dto.arrivalPlace === undefined ? undefined : dto.arrivalPlace?.trim() || null,
          departureTime: departure,
          arrivalTime: arrival,
          estimatedArrivalAt,
          ...schedule,
          hijriDate: dto.hijriDate ?? (dto.departureTime ? toHijriLabel(departure) : undefined),
          busType: dto.busType,
          price: dto.price,
          pricingRules: dto.pricingRules === undefined ? undefined : normalizePricingRules(dto.pricingRules),
          maxSeatsPerBooking: dto.maxSeatsPerBooking,
          ...crewWindowSettings,
          ...(crewWindowMoved && { crewOpenAnnouncedAt: null, boardingOpenAnnouncedAt: null, boardingCloseAnnouncedAt: null }),
          miqat: dto.miqat?.trim(),
          tripStatus: dto.tripStatus,
          direction: dto.direction,
          bookingType: dto.bookingType,
          busId: dto.busId !== undefined ? busId : undefined,
          // Off a package, its departure (and the trip back set for it) goes; onto a new one, it is added without a trip back yet.
          packageDepartures: tripPackageIds(dto)
            ? {
                deleteMany: { packageId: { notIn: packageIds } },
                create: packageIds.filter((packageId) => !packagesBefore.includes(packageId)).map((packageId) => ({ packageId })),
              }
            : undefined,
          housingPrice: dto.housingPrice,
          privateRoomPrice: dto.privateRoomPrice,
          privateRoomCapacity: dto.privateRoomCapacity,
          sharedRoomCapacity: dto.sharedRoomCapacity,
          alertLeadMinutes: dto.alertLeadMinutes,
          alertRepeatMinutes: dto.alertRepeatMinutes,
          housingPriceMode: dto.housingPriceMode,
          privateRoomPriceBasis: dto.privateRoomPriceBasis,
          housingPricePeriod: dto.housingPricePeriod,
          reverseEnabled: existing.reverseOfTripId ? false : dto.reverseEnabled,
          reverseOpenPercent: dto.reverseOpenPercent,
          singlesOverflowPercent: dto.singlesOverflowPercent,
          familyRows: dto.familyRows,
          waitlistOfferMinutes: dto.waitlistOfferMinutes,
          reverseDepartureAt: reverseDepartureAt ?? undefined,
          reversePrice: dto.reversePrice,
          channelApp: dto.channelApp,
          channelBranch: dto.channelBranch,
          bookingOpensAt,
        },
      });
      // After the bus and the route are saved, so a rent that follows the settings takes the new bus's price for the new route.
      await this.saveTripRent(tx, existing, dto);

      // The admin's new capacity also governs shared rooms already in use, or the supervisor would stay refused at the old one.
      if (dto.sharedRoomCapacity !== undefined && dto.sharedRoomCapacity !== existing.sharedRoomCapacity) {
        await tx.hotelRoom.updateMany({ where: { type: 'SHARED', hotelBooking: { tripId: id } }, data: { capacity: dto.sharedRoomCapacity } });
      }

      await this.saveRoute(tx, existing, dto);

      if (dto.boardingPoints) {
        // Recreating the points must not make the crew lose where the bus is standing, or every ticket would start warning.
        const standing = await tx.trip.findUnique({ where: { id }, select: { currentBoardingPoint: { select: { name: true } } } });
        await tx.boardingPoint.deleteMany({ where: { tripId: id } });
        await tx.boardingPoint.createMany({ data: dto.boardingPoints.map((bp) => ({ tripId: id, ...this.toBoardingPoint(bp) })) });
        if (standing?.currentBoardingPoint) {
          const same = await tx.boardingPoint.findFirst({ where: { tripId: id, name: standing.currentBoardingPoint.name } });
          if (same) await tx.trip.update({ where: { id }, data: { currentBoardingPointId: same.id } });
        }
      }
      if (dto.itineraryStops) {
        await tx.itineraryStop.deleteMany({ where: { tripId: id } });
        await tx.itineraryStop.createMany({
          data: dto.itineraryStops.map((st, idx) => ({ tripId: id, ...this.toItineraryStop(st, idx) })),
        });
      }
      if (dto.images) {
        await tx.tripImage.deleteMany({ where: { tripId: id } });
        await tx.tripImage.createMany({ data: dto.images.map((url) => ({ tripId: id, url })) });
      }
      if (busId !== existing.busId) await applyBusServices(tx, id, busId);
      if (dto.serviceIds) {
        // What the bus provides is not the editor's to remove, so only hand-picked services are replaced.
        await tx.tripService.deleteMany({ where: { tripId: id, fromBus: false } });
        await tx.tripService.createMany({ data: dto.serviceIds.map((serviceId) => ({ tripId: id, serviceId })), skipDuplicates: true });
      }
      if (dto.visits) {
        await tx.tripVisit.deleteMany({ where: { tripId: id } });
        await tx.tripVisit.createMany({ data: dto.visits.map((v, idx) => ({ tripId: id, ...this.toVisit(v, idx) })) });
      }
      if (dto.accommodation) {
        await tx.accommodation.deleteMany({ where: { tripId: id } });
        await tx.accommodation.create({ data: { tripId: id, ...this.toAccommodation(dto.accommodation) } });
      }
      await this.syncHotelStay(tx, existing, {
        bookingType: dto.bookingType ?? existing.bookingType,
        departure,
        accommodation: dto.accommodation,
      });
      if (dto.driverIds) {
        await tx.tripDriver.deleteMany({ where: { tripId: id } });
        await tx.tripDriver.createMany({ data: dto.driverIds.map((userId, idx) => ({ tripId: id, userId, isPrimary: idx === 0 })) });
      }
      if (dto.supervisorIds) {
        await tx.tripSupervisor.deleteMany({ where: { tripId: id } });
        await tx.tripSupervisor.createMany({
          data: dto.supervisorIds.map((userId, idx) => ({ tripId: id, userId, isPrimary: idx === 0 })),
        });
      }

      await this.logCrew(
        tx,
        id,
        { drivers: existing.drivers.map((row) => row.userId), supervisors: existing.supervisors.map((row) => row.userId) },
        { drivers: driverIds, supervisors: supervisorIds },
        actor,
        reason,
      );
      await this.notifyTripChanges(tx, existing, { nextStatus, crewIds: [...driverIds, ...supervisorIds] });

      if (openReverse?.tripStatus === 'PUBLISHED' && existing.tripStatus === 'PUBLISHED' && openReverse.departureTime > now) {
        await this.carryOverToReverse(tx, existing, openReverse, { outboundAfter, moved, busId, driverIds, supervisorIds }, actor);
      }
      // The way back of a multi-city route follows the outbound's cities and prices while it has not left.
      if (existing.reverseTrip && existing.reverseTrip.tripStatus !== 'CANCELLED' && (dto.departureAreas || dto.routePrices) && existing.reverseTrip.departureTime > now) {
        await this.syncReverseRoute(tx, id, existing.reverseTrip.id);
      }

      // Marking it executed is the bus's arrival too, so the road never says "not started" of an executed trip.
      if (dto.tripStatus === 'COMPLETED' && existing.tripStatus === 'PUBLISHED' && existing.liveStatus !== 'ARRIVED') {
        await tx.trip.update({ where: { id }, data: { liveStatus: 'ARRIVED', liveStatusAt: now, currentBoardingPointId: null, stopReason: null, stopNote: null } });
        if (actor) await tx.tripStatusUpdate.create({ data: { tripId: id, status: 'ARRIVED', actorId: actor.userId, actorName: actor.name } });
        await fillContractRent(tx, { id });
      }
      if (dto.tripStatus && dto.tripStatus !== existing.tripStatus) await recordTripStage(tx, [id]);

      const updated = await tx.trip.findUniqueOrThrow({ where: { id }, include: ADMIN_TRIP_INCLUDE });
      return withSeatPrice(updated);
    }
  }

  /**
   * An open reverse runs on the outbound's bus, so what changes there changes here too: the time moves by the same amount,
   * and the bus and crew follow unless someone picked their own for the way back.
   */
  private async carryOverToReverse(
    tx: Prisma.TransactionClient,
    outbound: { id: string; busId: string | null; drivers: { userId: string }[]; supervisors: { userId: string }[] },
    reverse: Prisma.TripGetPayload<{ include: { drivers: true; supervisors: true } }>,
    change: {
      outboundAfter: OutboundTimes;
      moved: number;
      busId: string | null;
      driverIds: string[];
      supervisorIds: string[];
    },
    actor?: CrewActor,
  ) {
    const departure = new Date(reverse.departureTime.getTime() + change.moved);
    const arrival = new Date(reverse.arrivalTime.getTime() + change.moved);
    const estimatedArrivalAt = reverse.estimatedArrivalAt && new Date(reverse.estimatedArrivalAt.getTime() + change.moved);
    this.assertReverseAfterOutbound(departure, change.outboundAfter);

    const followsCrew =
      sameMembers(reverse.drivers.map((d) => d.userId), outbound.drivers.map((d) => d.userId)) &&
      sameMembers(reverse.supervisors.map((s) => s.userId), outbound.supervisors.map((s) => s.userId));
    const driverIds = followsCrew ? change.driverIds : reverse.drivers.map((d) => d.userId);
    const supervisorIds = followsCrew ? change.supervisorIds : reverse.supervisors.map((s) => s.userId);
    // A way back already moved to its own bus stays on it, like a crew picked for it.
    const busChanged = change.busId !== outbound.busId && reverse.busId === outbound.busId;
    const busId = busChanged ? change.busId : reverse.busId;

    await this.assertNoScheduleConflict(tx, {
      busId,
      driverIds,
      supervisorIds,
      start: departure,
      end: arrival,
      excludeTripIds: [outbound.id, reverse.id],
    });

    const crewChanged = !sameMembers(driverIds, reverse.drivers.map((d) => d.userId)) || !sameMembers(supervisorIds, reverse.supervisors.map((s) => s.userId));
    await tx.trip.update({
      where: { id: reverse.id },
      data: {
        departureTime: departure,
        arrivalTime: arrival,
        estimatedArrivalAt,
        ...(change.moved !== 0 && { hijriDate: toHijriLabel(departure), crewOpenAnnouncedAt: null, boardingOpenAnnouncedAt: null, boardingCloseAnnouncedAt: null }),
        ...(busChanged && { busId: change.busId }),
      },
    });
    if (busChanged) {
      await applyBusServices(tx, reverse.id, change.busId);
      // A rent following the settings takes the new bus's price; half of a round-trip rent typed on the outbound stays.
      await syncTripRent(tx, { id: reverse.id });
    }
    if (crewChanged) {
      await tx.tripDriver.deleteMany({ where: { tripId: reverse.id } });
      await tx.tripDriver.createMany({ data: driverIds.map((userId, idx) => ({ tripId: reverse.id, userId, isPrimary: idx === 0 })) });
      await tx.tripSupervisor.deleteMany({ where: { tripId: reverse.id } });
      await tx.tripSupervisor.createMany({ data: supervisorIds.map((userId, idx) => ({ tripId: reverse.id, userId, isPrimary: idx === 0 })) });
      await this.logCrew(
        tx,
        reverse.id,
        { drivers: reverse.drivers.map((row) => row.userId), supervisors: reverse.supervisors.map((row) => row.userId) },
        { drivers: driverIds, supervisors: supervisorIds },
        actor,
        'تبعًا لطاقم رحلة الذهاب',
      );
    }
    await this.notifyTripChanges(tx, reverse, { nextStatus: 'PUBLISHED', crewIds: [...driverIds, ...supervisorIds] });
  }

  /** Keeps the trip's hotel stay in step with an edit. A stay with guests is never dropped: they have to be moved first. */
  private async syncHotelStay(
    tx: Prisma.TransactionClient,
    before: { id: string; departureTime: Date; accommodations: { nights: number }[] },
    after: { bookingType: string; departure: Date; accommodation?: UpdateTripDto['accommodation'] },
  ) {
    const stays = await tx.hotelBooking.findMany({
      where: { tripId: before.id, status: 'CONFIRMED' },
      orderBy: { number: 'asc' },
      include: { hotel: { select: { name: true } }, rooms: { select: { _count: { select: { occupants: true } } } } },
    });
    const release = async (stay: (typeof stays)[number], reason: string) => {
      if (stay.rooms.some((room) => room._count.occupants > 0)) {
        throw new ConflictException(`يوجد نزلاء في ${stay.hotel.name}، انقلهم من شاشة الفنادق أولًا`);
      }
      await tx.hotelRoom.deleteMany({ where: { hotelBookingId: stay.id } });
      await tx.hotelBooking.update({ where: { id: stay.id }, data: { status: 'CANCELLED', cancelReason: reason } });
    };

    if (!includesHousing(after.bookingType)) {
      for (const stay of stays) await release(stay, 'تعديل الرحلة إلى نوع بدون سكن');
      await tx.accommodation.deleteMany({ where: { tripId: before.id } });
      return;
    }

    const nights = after.accommodation?.nights ?? before.accommodations[0]?.nights ?? 1;
    const hotelId = after.accommodation?.hotelId;
    const main = stays[0];
    // Left out means the edit is not about the hotel; null means the trip no longer uses a contracted one.
    if (hotelId !== undefined && main?.hotelId !== hotelId) {
      if (main) await release(main, 'تغيير فندق الرحلة');
      if (hotelId && !stays.some((stay) => stay.hotelId === hotelId)) await this.rooms.openForTrip(tx, { id: before.id, departureTime: after.departure }, hotelId, nights);
    }

    const datesMoved = after.departure.getTime() !== before.departureTime.getTime() || nights !== (before.accommodations[0]?.nights ?? nights);
    const current = hotelId === undefined ? main : stays.find((stay) => stay.hotelId === hotelId);
    if (datesMoved && current) {
      await tx.hotelBooking.update({ where: { id: current.id }, data: this.rooms.stayDates(after.departure, nights) });
    }
  }

  /** Runs after the trip is saved, so the messages carry the new time and the new crew. */
  private async notifyTripChanges(
    tx: Prisma.TransactionClient,
    before: { id: string; tripStatus: string; departureTime: Date; reverseOfTripId: string | null; drivers: { userId: string }[]; supervisors: { userId: string }[] },
    after: { nextStatus: string; crewIds: string[] },
  ) {
    const wasLive = before.tripStatus === 'PUBLISHED';
    const isLive = after.nextStatus === 'PUBLISHED';
    const crewBefore = new Set([...before.drivers, ...before.supervisors].map((member) => member.userId));
    const crewAfter = [...new Set(after.crewIds)];

    const added = isLive ? crewAfter.filter((userId) => !wasLive || !crewBefore.has(userId)) : [];
    const removed = wasLive ? [...crewBefore].filter((userId) => !crewAfter.includes(userId)) : [];
    await this.notifications.toTripCrew(tx, 'CREW_TRIP_ASSIGNED', before.id, { userIds: added });
    await this.notifications.toTripCrew(tx, 'CREW_TRIP_UNASSIGNED', before.id, { userIds: removed });

    const current = await tx.trip.findUniqueOrThrow({ where: { id: before.id }, select: { departureTime: true, tripCode: true, origin: true, destination: true, hijriDate: true } });
    const { departureTime } = current;
    if (!wasLive || !isLive || departureTime.getTime() === before.departureTime.getTime()) return;

    const previous = { oldDepartureDate: formatRiyadhDate(before.departureTime), oldDepartureTime: formatRiyadhTime(before.departureTime) };
    // On a multi-city route the trip's own time is its first city's: only the customers boarding there are told.
    const multiCity = await tx.tripDepartureArea.count({ where: { tripId: before.id } });
    const bookings = multiCity
      ? (await this.cityBookingIds(tx, { id: before.id, origin: current.origin }, current.origin)).map((bookingId) => ({ id: bookingId }))
      : await tx.booking.findMany({
          where: { tripId: before.id, status: { in: ['CONFIRMED', 'BOARDED', 'PENDING_CANCELLATION_REVIEW'] } },
          select: { id: true },
        });
    await this.notifications.toBookingOwners(tx, 'TRIP_TIME_CHANGED', bookings.map((booking) => booking.id), previous);
    // Passengers riding back hold outbound bookings, so they read this trip's route and time, not their booking's.
    if (before.reverseOfTripId) {
      await this.notifications.toBookingOwners(tx, 'TRIP_TIME_CHANGED', await returningBookingIds(tx, before.reverseOfTripId), { ...tripValues(current), ...previous });
    }
    // Someone just assigned already reads the new time in their assignment message.
    await this.notifications.toTripCrew(tx, 'CREW_TRIP_TIME_CHANGED', before.id, { userIds: crewAfter.filter((userId) => !added.includes(userId)), extra: previous });
  }

  async getReverseTrips(range: 'week' | 'month' | 'all' = 'all', actor?: RentActor) {
    const now = new Date();
    // An employee of a city's branch works with that city's trips, as on the trips page.
    const city = actor?.userId ? await servedCity(this.prisma, { userId: actor.userId, permissions: actor.permissions }) : null;
    const trips = await this.prisma.trip.findMany({
      where: {
        reverseEnabled: true,
        // A way back is listed under its way there, never as one with a return of its own.
        reverseOfTripId: null,
        ...(city && { AND: [cityTripWhere(city)] }),
        OR: [
          { tripStatus: 'PUBLISHED', departureTime: { gt: now, ...(range !== 'all' && { lt: addDays(now, range === 'week' ? 7 : 30) }) } },
          // The outbound has left, but its way back is still ahead: selling, or still waiting to be opened.
          {
            tripStatus: { in: ['PUBLISHED', 'COMPLETED'] },
            departureTime: { lte: now },
            OR: [
              { reverseTrip: { tripStatus: 'PUBLISHED', departureTime: { gt: now } } },
              { reverseDepartureAt: { gt: now }, OR: [{ reverseTrip: null }, { reverseTrip: { tripStatus: 'CANCELLED' } }] },
            ],
          },
        ],
      },
      orderBy: { departureTime: 'asc' },
      include: {
        bus: { select: { plateNumber: true } },
        drivers: { where: { isPrimary: true }, select: { user: { select: { name: true } } } },
        itineraryStops: { orderBy: { sortOrder: 'asc' }, select: { title: true, time: true, kind: true } },
        reverseTrip: {
          include: {
            bus: { select: { plateNumber: true } },
            boardingPoints: { select: { name: true, time: true, address: true, lat: true, lng: true }, orderBy: { time: 'asc' } },
            itineraryStops: { orderBy: { sortOrder: 'asc' }, select: { title: true, time: true, kind: true } },
          },
        },
      },
    });

    const { seatsByTrip } = await goOnlyBookings(this.prisma, trips.map((trip) => trip.id));
    const booked = await bookedOnTrips(this.prisma, trips.flatMap((trip) => [trip.id, ...(trip.reverseTrip ? [trip.reverseTrip.id] : [])]));
    const returning = new Map(
      await Promise.all(trips.filter((trip) => trip.direction === 'ROUND_TRIP').map(async (trip) => {
        const bookingIds = await returningBookingIds(this.prisma, trip.id);
        return [trip.id, await this.prisma.bookingPassenger.count({ where: { bookingId: { in: bookingIds }, cancelled: false } })] as const;
      })),
    );

    return trips.map((trip) => {
      // A cancelled reverse is out of the picture: this trip can open one again.
      const reverse = trip.reverseTrip && ['CANCELLED', 'DRAFT'].includes(trip.reverseTrip.tripStatus) ? null : trip.reverseTrip;
      // With an open reverse the seat count includes seats closed by the link, so only real passengers count. Before that the two agree.
      const seatsTaken = trip.totalSeats - trip.availableSeats;
      const bookedSeats = reverse ? booked.get(trip.id)?.seats ?? 0 : seatsTaken;
      const occupancyPercent = trip.totalSeats ? Math.round((bookedSeats / trip.totalSeats) * 100) : 0;
      const reachedPercent = trip.totalSeats > 0 && (seatsTaken / trip.totalSeats) * 100 >= trip.reverseOpenPercent;
      const isSelling = reverse?.channelApp || reverse?.channelBranch;
      return {
        id: trip.id,
        tripCode: trip.tripCode,
        journeyCode: journeyCodeOf(trip),
        origin: trip.origin,
        destination: trip.destination,
        bookingType: trip.bookingType,
        departureTime: trip.departureTime,
        totalSeats: trip.totalSeats,
        bookedSeats,
        direction: trip.direction,
        goOnlySeats: seatsByTrip.get(trip.id) ?? 0,
        returningSeats: returning.get(trip.id) ?? 0,
        wasCancelled: trip.reverseTrip?.tripStatus === 'CANCELLED',
        hasDeparted: trip.departureTime <= now,
        // What opening it now would put on sale; see openReverseTrip.
        reverseSeats: trip.direction === 'ONE_WAY' ? trip.totalSeats : trip.availableSeats,
        occupancyPercent,
        openPercent: trip.reverseOpenPercent,
        reachedPercent,
        reverseDepartureAt: trip.reverseDepartureAt,
        reversePrice: Number(trip.reversePrice ?? trip.price),
        busPlate: trip.bus?.plateNumber ?? null,
        driverName: trip.drivers[0]?.user.name ?? null,
        // The way there, stop by stop; the way back runs it the other way round, so the form offers it reversed.
        outboundStops: trip.itineraryStops,
        status: reverse
          ? reverse.tripStatus !== 'PUBLISHED' ? 'CLOSED' : isSelling ? 'OPEN' : 'PAUSED'
          : 'READY',
        reverse: reverse && {
          id: reverse.id,
          tripCode: reverse.tripCode,
          departureTime: reverse.departureTime,
          price: Number(reverse.price),
          totalSeats: reverse.totalSeats,
          availableSeats: reverse.availableSeats,
          bookedSeats: booked.get(reverse.id)?.seats ?? 0,
          bookedRevenue: booked.get(reverse.id)?.revenue ?? 0,
          busPlate: reverse.bus?.plateNumber ?? null,
          rentMissing: reverse.busId !== null && reverse.busRentalPrice === null,
          channelApp: reverse.channelApp,
          channelBranch: reverse.channelBranch,
          boardingPointName: reverse.boardingPoints[0]?.name ?? null,
          boardingPoints: reverse.boardingPoints,
          itineraryStops: reverse.itineraryStops,
        },
      };
    });
  }

  /**
   * What the return trips screen warns about, so no way there goes without its way back:
   * - a way there still ahead whose return is off or has no time, or is published with its return not opened (the sweep
   *   could not open it, usually a busy bus or crew). A draft with its return set is fine: it opens on publishing.
   * - an open return the app leaves out, with why, by the same rules as the app's search (appTripWhere).
   */
  async getReverseAlerts(actor?: RentActor) {
    const now = new Date();
    const city = actor?.userId ? await servedCity(this.prisma, { userId: actor.userId, permissions: actor.permissions }) : null;
    const inCity = city ? [cityTripWhere(city)] : [];
    const outbounds = await this.prisma.trip.findMany({
      where: {
        AND: inCity,
        reverseOfTripId: null,
        // Another bus of a trip gets its return with its first bus.
        convoyLeadId: null,
        tripStatus: { in: ['DRAFT', 'PUBLISHED'] },
        departureTime: { gt: now },
        OR: [
          { reverseEnabled: false },
          { reverseDepartureAt: null },
          // Published with no return on sale; or a draft with no draft return (made before every draft got one).
          { tripStatus: 'PUBLISHED', OR: [{ reverseTrip: null }, { reverseTrip: { tripStatus: { in: ['CANCELLED', 'DRAFT'] } } }] },
          { tripStatus: 'DRAFT', reverseTrip: null },
        ],
      },
      orderBy: { departureTime: 'asc' },
      select: { id: true, tripCode: true, tripStatus: true, departureTime: true, reverseEnabled: true, reverseDepartureAt: true },
    });
    const returns = await this.prisma.trip.findMany({
      where: { AND: inCity, reverseOfTripId: { not: null }, tripStatus: 'PUBLISHED', departureTime: { gt: now } },
      orderBy: { departureTime: 'asc' },
      select: { id: true, tripCode: true, departureTime: true, channelApp: true, salesClosedAt: true, bookingOpensAt: true, availableSeats: true, liveStatus: true },
    });
    return {
      missingReturn: outbounds.map((trip) => ({
        id: trip.id,
        tripCode: trip.tripCode,
        departureTime: trip.departureTime,
        isDraft: trip.tripStatus === 'DRAFT',
        reason: !trip.reverseEnabled
          ? 'العودة غير مفعلة'
          : !trip.reverseDepartureAt
            ? 'بلا موعد عودة'
            : trip.tripStatus === 'DRAFT'
              ? 'لم تُنشأ رحلة عودتها بعد: احفظ الرحلة مرة أخرى أو شغّل سكربت الإصلاح'
              : 'لم تُفتح بعد: غالبًا الباص أو الطاقم مشغول وقت العودة',
      })),
      hiddenFromApp: returns
        .map((trip) => ({
          id: trip.id,
          tripCode: trip.tripCode,
          departureTime: trip.departureTime,
          reasons: [
            !trip.channelApp && 'قناة التطبيق مغلقة',
            trip.salesClosedAt && 'أُغلق الحجز',
            trip.bookingOpensAt && trip.bookingOpensAt > now && 'لم يبدأ موعد فتح الحجز',
            trip.availableSeats <= 0 && 'لا مقاعد متاحة',
            trip.liveStatus !== 'NOT_STARTED' && 'انطلقت الحافلة',
          ].filter((reason): reason is string => !!reason),
        }))
        .filter((trip) => trip.reasons.length > 0),
    };
  }

  async openReverseTrip(id: string, dto: OpenReverseTripDto, actor?: CrewActor) {
    return this.prisma.$transaction(async (tx) => {
      // A seat sold while this copies them would be on sale on both trips.
      await lockTripsWithLinked(tx, [id]);
      const trip = await tx.trip.findUnique({
        where: { id },
        include: {
          seats: { select: { seatNumber: true, isBooked: true } },
          images: { select: { url: true } },
          drivers: true,
          supervisors: true,
          reverseTrip: { select: { id: true, tripStatus: true, busId: true } },
        },
      });
      if (!trip) throw new NotFoundException('Trip not found');
      if (trip.reverseOfTripId) throw new ConflictException('هذه رحلة عودة، ولا تُفتح لها رحلة عكسية');
      if (!trip.reverseEnabled) throw new ConflictException('الرحلة العكسية غير مفعلة لهذه الرحلة');
      // A draft return, made with a draft way there (syncDraftReverse), is opened like a cancelled one: everything is set afresh.
      if (trip.reverseTrip && !['CANCELLED', 'DRAFT'].includes(trip.reverseTrip.tripStatus)) throw new ConflictException('فُتحت الرحلة العكسية مسبقًا');
      // A completed outbound still counts: the bus has arrived and the way back is ahead of it.
      if (!['PUBLISHED', 'COMPLETED'].includes(trip.tripStatus)) throw new ConflictException('يجب أن تكون رحلة الذهاب منشورة');
      if (dto.channelApp === false && dto.channelBranch === false) throw new BadRequestException('اختر قناة حجز واحدة على الأقل');
      if (!trip.reverseDepartureAt) {
        throw new BadRequestException('حدد موعد انطلاق الرحلة العكسية');
      }
      if (trip.reverseDepartureAt <= new Date()) throw new BadRequestException('موعد الرحلة العكسية قد مضى');
      this.assertReverseAfterOutbound(trip.reverseDepartureAt, trip);

      // The reverse can go on sale as soon as the outbound is published; its percent only decides when staff are reminded.
      // Seats the outbound sells afterwards are closed on the reverse by the seat link.
      // Only a round trip's passengers who ride back are still aboard coming back, so only their seats stay closed; a ذهاب فقط
      // passenger's seat goes on sale there.
      const ridingBack = trip.direction === 'ROUND_TRIP' ? await ridingBackSeats(tx, trip.id) : new Set<string>();
      const seatNumbers = trip.seats.filter((seat) => trip.direction === 'ONE_WAY' || !seat.isBooked || !ridingBack.has(seat.seatNumber)).map((seat) => seat.seatNumber);
      if (seatNumbers.length === 0) throw new ConflictException('لا توجد مقاعد متبقية');
      // A round trip's riders saved without a seat number come back too, though no seat shows it: their places are not for sale.
      const available = Math.max(0, seatNumbers.length - (trip.direction === 'ROUND_TRIP' ? await seatlessRiders(tx, trip.id) : 0));

      const departure = trip.reverseDepartureAt;
      const route = this.reverseRoute(dto, departure);
      // The road back takes as long as the road there, when that is known.
      const reached = reachesDestinationAt(trip);
      const arrival = new Date(departure.getTime() + (reached > trip.departureTime ? reached.getTime() - trip.departureTime.getTime() : DEFAULT_TRIP_DURATION_MS));
      const driverIds = trip.drivers.map((d) => d.userId);
      const supervisorIds = trip.supervisors.map((s) => s.userId);
      await this.assertNoScheduleConflict(tx, {
        busId: trip.busId,
        driverIds,
        supervisorIds,
        start: departure,
        end: arrival,
        // The draft return being opened holds this very window; it is not another trip.
        excludeTripIds: [trip.id, ...(trip.reverseTrip ? [trip.reverseTrip.id] : [])],
      });

      if (trip.reverseTrip) {
        const reopened = await this.reopenReverse(tx, trip.reverseTrip, trip, { departure, arrival, seatNumbers, available, dto, route }, actor);
        await this.linkConvoyReverses(tx, trip.convoyLeadId ?? trip.id);
        return reopened;
      }

      const reverse = await tx.trip.create({
        data: {
          ...(trip.convoyLeadId ? await this.convoyReverseCode(tx, trip) : reverseCodeOf(trip)),
          ownerCityId: trip.ownerCityId,
          title: 'رحلة عكسية',
          origin: trip.destination,
          destination: trip.origin,
          departureTime: departure,
          arrivalTime: arrival,
          hijriDate: toHijriLabel(departure),
          busType: trip.busType,
          price: trip.reversePrice ?? trip.price,
          totalSeats: seatNumbers.length,
          availableSeats: available,
          // Same vehicle, so the same plan; the seats on sale are the ones the outbound left free.
          seatLayout: storedSeatLayout(tripSeatLayout(trip)),
          maxSeatsPerBooking: trip.maxSeatsPerBooking,
          crewOpensBeforeMinutes: trip.crewOpensBeforeMinutes,
          boardingOpensBeforeMinutes: trip.boardingOpensBeforeMinutes,
          boardingClosesAfterMinutes: trip.boardingClosesAfterMinutes,
          unpaidBoarding: trip.unpaidBoarding,
          miqat: trip.miqat,
          tripStatus: 'PUBLISHED',
          direction: 'ONE_WAY',
          busId: trip.busId,
          reverseOfTripId: trip.id,
          channelApp: dto.channelApp ?? true,
          channelBranch: dto.channelBranch ?? true,
          seats: { createMany: { data: seatNumbers.map((seatNumber) => ({ seatNumber })) } },
          // Same bus, same photos; the route and gathering points of the way back are the ones given when opening it.
          images: { create: trip.images },
          boardingPoints: { create: route.boardingPoints },
          ...(route.itineraryStops.length && { itineraryStops: { create: route.itineraryStops } }),
          services: { create: await busServiceRows(tx, trip.busId) },
          drivers: { create: trip.drivers.map(({ userId, isPrimary }) => ({ userId, isPrimary })) },
          supervisors: { create: trip.supervisors.map(({ userId, isPrimary }) => ({ userId, isPrimary })) },
        },
        include: ADMIN_TRIP_INCLUDE,
      });
      await this.logCrew(
        tx,
        reverse.id,
        { drivers: [], supervisors: [] },
        { drivers: trip.drivers.map((row) => row.userId), supervisors: trip.supervisors.map((row) => row.userId) },
        actor,
        'فتح الرحلة العكسية بطاقم الذهاب',
      );
      await recordTripStage(tx, [reverse.id], { note: 'فتح رحلة العودة' });
      // Its rent: half the outbound's round-trip rent, or the bus's one-way price for the way back.
      if (await syncTripRent(tx, { id: reverse.id })) reverse.busRentalPrice = (await tx.trip.findUniqueOrThrow({ where: { id: reverse.id }, select: { busRentalPrice: true } })).busRentalPrice;
      await this.notifications.toTripCrew(tx, 'CREW_TRIP_ASSIGNED', reverse.id);
      await this.linkConvoyReverses(tx, trip.convoyLeadId ?? trip.id);
      if (await this.syncReverseRoute(tx, trip.id, reverse.id)) Object.assign(reverse, await tx.trip.findUniqueOrThrow({ where: { id: reverse.id }, select: { destinationStops: { orderBy: { sortOrder: 'asc' } }, routePrices: true } }));
      return withSeatPrice(reverse);
    }, TRIP_TX_OPTIONS);
  }

  /** R001-11/2026-B2: the way back of the second bus of D001-11/2026, under the first bus's return code. */
  private async convoyReverseCode(tx: Prisma.TransactionClient, follower: { tripCode: string; convoyLeadId: string | null; convoyOrder: number }) {
    const lead = await tx.trip.findUniqueOrThrow({ where: { id: follower.convoyLeadId! }, select: { tripCode: true, codeNumber: true, codePeriod: true } });
    const suffix = follower.tripCode.startsWith(`${lead.tripCode}-`) ? follower.tripCode.slice(lead.tripCode.length) : `-B${follower.convoyOrder}`;
    const tripCode = `${reverseCodeOf(lead).tripCode}${suffix}`;
    const taken = await tx.trip.count({ where: { tripCode } });
    return { tripCode: taken ? `${follower.tripCode}-R` : tripCode, codePeriod: null, codeNumber: null };
  }

  /**
   * The ways back of a trip's buses form one trip on several buses too, led by the first bus's way back, so the app offers
   * them one at a time as it does the ways there. Whichever opens first waits for the first bus's to open before joining.
   */
  private async linkConvoyReverses(tx: Prisma.TransactionClient, leadId: string) {
    const lead = await tx.trip.findUnique({
      where: { id: leadId },
      select: {
        reverseTrip: { select: { id: true, tripStatus: true } },
        convoyFollowers: { select: { convoyOrder: true, reverseTrip: { select: { id: true, tripStatus: true } } } },
      },
    });
    const leadReverse = lead?.reverseTrip && lead.reverseTrip.tripStatus !== 'CANCELLED' ? lead.reverseTrip : null;
    if (!leadReverse) return;
    for (const follower of lead!.convoyFollowers) {
      if (!follower.reverseTrip || follower.reverseTrip.tripStatus === 'CANCELLED') continue;
      await tx.trip.update({ where: { id: follower.reverseTrip.id }, data: { convoyLeadId: leadReverse.id, convoyOrder: follower.convoyOrder } });
    }
  }

  /** The gathering points and route of a reverse being opened. A bare point name gathers at the departure time. */
  /**
   * The way back of a multi-city route (R): it leaves from the last destination and drops its passengers in the outbound's
   * boarding cities, last first, each where it boarded; its prices are the outbound's pairs turned around. A drop city that
   * already has bookings is kept. Returns whether anything was written.
   */
  private async syncReverseRoute(tx: Prisma.TransactionClient, outboundId: string, reverseId: string, departure?: Date) {
    const outbound = await tx.trip.findUniqueOrThrow({
      where: { id: outboundId },
      select: { origin: true, destination: true, price: true, departureTime: true, arrivalTime: true, estimatedArrivalAt: true, departureAreas: true, routePrices: true },
    });
    const reverse = await tx.trip.findUniqueOrThrow({ where: { id: reverseId }, select: { departureTime: true, _count: { select: { destinationStops: true, routePrices: true } } } });
    if (!outbound.departureAreas.length && !outbound.routePrices.length && !reverse._count.destinationStops && !reverse._count.routePrices) return false;
    const drops = reversedDropStops(outbound, departure ?? reverse.departureTime);
    const held = await tx.booking.findMany({ where: { tripId: reverseId, dropOffCity: { not: null }, status: { not: 'CANCELLED' } }, select: { dropOffCity: true }, distinct: ['dropOffCity'] });
    const kept = held.map((row) => row.dropOffCity!).filter((city) => !drops.some((stop) => sameCity(stop.city, city)));
    await tx.tripDestinationStop.deleteMany({ where: { tripId: reverseId, city: { notIn: kept } } });
    if (drops.length) await tx.tripDestinationStop.createMany({ data: drops.map((stop) => ({ tripId: reverseId, ...stop })) });
    await tx.tripRoutePrice.deleteMany({ where: { tripId: reverseId } });
    const prices = reversedRoutePrices(outbound);
    if (prices.length) await tx.tripRoutePrice.createMany({ data: prices.map((row) => ({ tripId: reverseId, ...row })), skipDuplicates: true });
    return true;
  }

  private reverseRoute(dto: OpenReverseTripDto, departure: Date) {
    const boardingPoints = dto.boardingPoints?.length
      ? dto.boardingPoints.map((point) => this.toBoardingPoint({ ...point, name: point.name.trim() }))
      : dto.boardingPointName?.trim()
        ? [{ name: dto.boardingPointName.trim(), time: formatRiyadhTime(departure), address: '', lat: null, lng: null }]
        : [];
    if (boardingPoints.length === 0 || boardingPoints.some((point) => !point.name || !point.time)) {
      throw new BadRequestException('أضف نقطة تجمع واحدة على الأقل للرحلة العكسية، باسمها ووقت حضورها');
    }
    const itineraryStops = (dto.itineraryStops ?? []).map((stop, idx) => this.toItineraryStop({ ...stop, title: stop.title.trim() }, idx));
    if (itineraryStops.some((stop) => !stop.title || !stop.time)) throw new BadRequestException('أكمل اسم ووقت كل محطة في مسار الرحلة العكسية');
    return { boardingPoints, itineraryStops };
  }

  /** A cancelled reverse comes back as the same trip, so its code and its history stay in one place. Its seats start over from where the outbound stands today. */
  private async reopenReverse(
    tx: Prisma.TransactionClient,
    cancelled: { id: string; busId: string | null },
    outbound: { busId: string | null; seatLayout: Prisma.JsonValue; price: Prisma.Decimal; reversePrice: Prisma.Decimal | null; destination: string; origin: string; drivers: { userId: string; isPrimary: boolean }[]; supervisors: { userId: string; isPrimary: boolean }[] },
    opening: { departure: Date; arrival: Date; seatNumbers: string[]; available: number; dto: OpenReverseTripDto; route: ReturnType<TripsService['reverseRoute']> },
    actor?: CrewActor,
  ) {
    const { departure, arrival, seatNumbers, available, dto, route } = opening;
    await this.syncReverseRoute(tx, (await tx.trip.findUniqueOrThrow({ where: { id: cancelled.id }, select: { reverseOfTripId: true } })).reverseOfTripId!, cancelled.id, departure);
    const previous = await tx.trip.findUniqueOrThrow({ where: { id: cancelled.id }, select: { drivers: { select: { userId: true } }, supervisors: { select: { userId: true } } } });
    await tx.seat.deleteMany({ where: { tripId: cancelled.id } });
    await tx.seat.createMany({ data: seatNumbers.map((seatNumber) => ({ tripId: cancelled.id, seatNumber })) });
    await tx.boardingPoint.deleteMany({ where: { tripId: cancelled.id } });
    await tx.boardingPoint.createMany({ data: route.boardingPoints.map((point) => ({ tripId: cancelled.id, ...point })) });
    await tx.itineraryStop.deleteMany({ where: { tripId: cancelled.id } });
    if (route.itineraryStops.length) await tx.itineraryStop.createMany({ data: route.itineraryStops.map((stop) => ({ tripId: cancelled.id, ...stop })) });
    await tx.tripDriver.deleteMany({ where: { tripId: cancelled.id } });
    await tx.tripDriver.createMany({ data: outbound.drivers.map(({ userId, isPrimary }) => ({ tripId: cancelled.id, userId, isPrimary })) });
    await tx.tripSupervisor.deleteMany({ where: { tripId: cancelled.id } });
    await tx.tripSupervisor.createMany({ data: outbound.supervisors.map(({ userId, isPrimary }) => ({ tripId: cancelled.id, userId, isPrimary })) });
    await this.logCrew(
      tx,
      cancelled.id,
      { drivers: previous.drivers.map((row) => row.userId), supervisors: previous.supervisors.map((row) => row.userId) },
      { drivers: outbound.drivers.map((row) => row.userId), supervisors: outbound.supervisors.map((row) => row.userId) },
      actor,
      'إعادة فتح الرحلة العكسية بطاقم الذهاب',
    );
    if (cancelled.busId !== outbound.busId) await applyBusServices(tx, cancelled.id, outbound.busId);

    const reverse = await tx.trip.update({
      where: { id: cancelled.id },
      data: {
        tripStatus: 'PUBLISHED',
        departureTime: departure,
        arrivalTime: arrival,
        hijriDate: toHijriLabel(departure),
        price: outbound.reversePrice ?? outbound.price,
        totalSeats: seatNumbers.length,
        availableSeats: available,
        seatLayout: storedSeatLayout(tripSeatLayout(outbound)),
        busId: outbound.busId,
        channelApp: dto.channelApp ?? true,
        channelBranch: dto.channelBranch ?? true,
        liveStatus: 'NOT_STARTED',
        liveStatusAt: null,
        currentBoardingPointId: null,
        crewOpenAnnouncedAt: null,
        boardingOpenAnnouncedAt: null,
        boardingCloseAnnouncedAt: null,
      },
      include: ADMIN_TRIP_INCLUDE,
    });
    await recordTripStage(tx, [reverse.id], { note: 'فتح رحلة العودة' });
    // The way back comes back on the outbound's bus; with no rent of its own yet it takes the bus's price, or half the outbound's round-trip rent.
    if (await syncTripRent(tx, { id: reverse.id })) reverse.busRentalPrice = (await tx.trip.findUniqueOrThrow({ where: { id: reverse.id }, select: { busRentalPrice: true } })).busRentalPrice;
    await this.notifications.toTripCrew(tx, 'CREW_TRIP_ASSIGNED', reverse.id);
    return withSeatPrice(reverse);
  }

  /**
   * Opens boarding on one trip now, whatever its usual window says, or returns it to that window.
   * Closing time stays as set on the trip. The crew hears of it on the spot.
   */
  async setManualBoarding(id: string, open: boolean) {
    const trip = await this.prisma.trip.findUnique({ where: { id }, select: { id: true, tripStatus: true, boardingOpenedManuallyAt: true, ...CREW_WINDOW_SELECT } });
    if (!trip) throw new NotFoundException('Trip not found');
    if (open) {
      if (trip.tripStatus !== 'PUBLISHED') throw new ConflictException('يُفتح الصعود للرحلات المنشورة فقط');
      const window = crewWindow(trip);
      if (Date.now() > window.boardingClosesAt.getTime()) throw new ConflictException('انتهى وقت الصعود لهذه الرحلة. لتمديده عدّل «إغلاق الصعود بعد الانطلاق»');
      if (window.isBoardingOpen) throw new ConflictException('الصعود مفتوح بالفعل لهذه الرحلة');
      await this.prisma.trip.update({ where: { id }, data: { boardingOpenedManuallyAt: new Date(), boardingOpenAnnouncedAt: null } });
    } else {
      if (!trip.boardingOpenedManuallyAt) throw new ConflictException('الصعود لم يُفتح يدويًا لهذه الرحلة');
      // Announced again when its usual time comes, unless that time has already passed.
      const usual = crewWindow({ ...trip, boardingOpenedManuallyAt: null });
      await this.prisma.trip.update({
        where: { id },
        data: { boardingOpenedManuallyAt: null, ...(!usual.isBoardingOpen && { boardingOpenAnnouncedAt: null }) },
      });
    }
    await this.announceCrewWindows().catch((err) => console.error('Crew window sweep failed:', err.message));
    return this.getAdminTripWindow(id);
  }

  private async getAdminTripWindow(id: string) {
    const trip = await this.prisma.trip.findUniqueOrThrow({ where: { id }, select: { id: true, ...CREW_WINDOW_SELECT } });
    return { id: trip.id, boardingOpenedManuallyAt: trip.boardingOpenedManuallyAt, ...crewWindow(trip) };
  }

  /** Cancelling a trip's first bus cancels the whole trip, every bus of it; any other bus can be cancelled on its own. */
  /**
   * Delays (or brings back) a trip that has not started. The move goes through the usual edit, so the arrival, the way back
   * and the other buses move with it, the bus and crew are checked for clashes, and passengers and crew hear the new time.
   * The gathering points, the itinerary and each booking's gathering time then move by the same amount on every trip that
   * moved. The first departure is kept so the delay can be shown; moving back to it or earlier clears the delay.
   */
  async delayTrip(id: string, target: Date, actor: CrewActor, reason?: string) {
    const trip = await this.prisma.trip.findUnique({
      where: { id },
      select: { tripStatus: true, liveStatus: true, departureTime: true, originalDepartureTime: true, convoyLeadId: true },
    });
    if (!trip) throw new NotFoundException('Trip not found');
    if ((trip.tripStatus !== 'DRAFT' && trip.tripStatus !== 'PUBLISHED') || trip.liveStatus !== 'NOT_STARTED') {
      throw new ConflictException('يمكن تأخير الرحلة قبل انطلاقها فقط');
    }
    // The other buses follow the first, so they are moved from it.
    if (trip.convoyLeadId) throw new ConflictException('هذه حافلة إضافية في رحلة متعددة الحافلات، أخّر الحافلة الأولى فتتبعها البقية');
    if (Number.isNaN(target.getTime())) throw new BadRequestException('الموعد الجديد غير صحيح');
    if (target.getTime() === trip.departureTime.getTime()) throw new BadRequestException('الموعد الجديد هو نفس الموعد الحالي');
    if (target <= new Date()) throw new BadRequestException('الموعد الجديد يجب أن يكون في المستقبل');

    const family = await this.prisma.trip.findMany({
      where: { OR: [{ id }, { convoyLeadId: id }, { reverseOfTripId: id }, { reverseOf: { convoyLeadId: id } }] },
      select: { id: true, departureTime: true },
    });
    await this.updateTrip(id, { departureTime: target.toISOString() } as UpdateTripDto, actor, reason?.trim() || 'تأخير موعد الرحلة');

    const original = trip.originalDepartureTime ?? trip.departureTime;
    const isLate = target > original;
    await this.prisma.$transaction(async (tx) => {
      const after = await tx.trip.findMany({ where: { id: { in: family.map((row) => row.id) } }, select: { id: true, departureTime: true } });
      for (const row of after) {
        const before = family.find((item) => item.id === row.id)!.departureTime;
        if (before.getTime() === row.departureTime.getTime()) continue;
        const clock = (time: string) => shiftClock(time, before, row.departureTime);
        const points = await tx.boardingPoint.findMany({ where: { tripId: row.id }, select: { id: true, time: true } });
        for (const point of points) await tx.boardingPoint.update({ where: { id: point.id }, data: { time: clock(point.time) } });
        const stops = await tx.itineraryStop.findMany({ where: { tripId: row.id }, select: { id: true, time: true } });
        for (const stop of stops) await tx.itineraryStop.update({ where: { id: stop.id }, data: { time: clock(stop.time) } });
        // The extra departure cities move with the bus.
        const areas = await tx.tripDepartureArea.findMany({ where: { tripId: row.id }, select: { id: true, city: true, departureTime: true } });
        const shift = row.departureTime.getTime() - before.getTime();
        const self = await tx.trip.findUniqueOrThrow({ where: { id: row.id }, select: { origin: true, tripStatus: true } });
        for (const area of areas) {
          const moved = new Date(area.departureTime.getTime() + shift);
          await tx.tripDepartureArea.update({ where: { id: area.id }, data: { departureTime: moved } });
          // The edit told the first city's customers; each other city's are told their own new time.
          if (self.tripStatus !== 'PUBLISHED') continue;
          await this.notifications.toBookingOwners(tx, 'TRIP_TIME_CHANGED', await this.cityBookingIds(tx, { id: row.id, origin: self.origin }, area.city), {
            origin: area.city,
            departureDate: formatRiyadhDate(moved),
            departureTime: formatRiyadhTime(moved),
            oldDepartureDate: formatRiyadhDate(area.departureTime),
            oldDepartureTime: formatRiyadhTime(area.departureTime),
          });
        }
        // So do the destinations before the last one.
        const ends = await tx.tripDestinationStop.findMany({ where: { tripId: row.id }, select: { id: true, arrivalTime: true } });
        for (const end of ends) await tx.tripDestinationStop.update({ where: { id: end.id }, data: { arrivalTime: new Date(end.arrivalTime.getTime() + shift) } });
        // Each booking keeps a copy of its gathering time for its ticket and reminders.
        const bookings = await tx.booking.findMany({ where: { tripId: row.id, boardingPointTime: { not: null } }, select: { id: true, boardingPointTime: true } });
        for (const booking of bookings) await tx.booking.update({ where: { id: booking.id }, data: { boardingPointTime: clock(booking.boardingPointTime!) } });
      }
      await tx.trip.update({
        where: { id },
        data: { originalDepartureTime: isLate ? original : null, delayReason: isLate ? reason?.trim() || null : null },
      });
    }, TRIP_TX_OPTIONS);
    return { departureTime: target, delayMinutes: isLate ? Math.round((target.getTime() - original.getTime()) / 60_000) : 0 };
  }

  /**
   * Brings a cancelled trip back as a draft, for a trip cancelled by mistake. Its bookings stay cancelled, since their money
   * was already returned; the trip is sold again once republished. Its bus and crew must still be free at its time.
   */
  async restoreCancelledTrip(id: string) {
    return this.prisma.$transaction(async (tx) => {
      await lockTripsWithLinked(tx, [id]);
      const trip = await tx.trip.findUnique({
        where: { id },
        select: { tripStatus: true, departureTime: true, arrivalTime: true, busId: true, drivers: { select: { userId: true } }, supervisors: { select: { userId: true } } },
      });
      if (!trip) throw new NotFoundException('Trip not found');
      if (trip.tripStatus !== 'CANCELLED') throw new ConflictException('هذه الرحلة غير ملغاة');
      if (trip.departureTime <= new Date()) throw new ConflictException('فات موعد هذه الرحلة، انسخها إلى موعد جديد بدلًا من استعادتها');
      await this.assertNoScheduleConflict(tx, {
        busId: trip.busId,
        driverIds: trip.drivers.map((member) => member.userId),
        supervisorIds: trip.supervisors.map((member) => member.userId),
        start: trip.departureTime,
        end: trip.arrivalTime,
        excludeTripIds: [id],
        leaveCheckIds: [],
      });
      await tx.trip.update({ where: { id }, data: { tripStatus: 'DRAFT', liveStatus: 'NOT_STARTED', liveStatusAt: null, stopReason: null, stopNote: null } });
      await recordTripStage(tx, [id], { note: 'استعادة الرحلة الملغاة' });
      return { tripStatus: 'DRAFT' as const };
    }, TRIP_TX_OPTIONS);
  }

  async cancelTrip(id: string, adminId: string, reason?: string, acknowledgeReturning = false) {
    const followers = await this.prisma.trip.findMany({
      where: { convoyLeadId: id, tripStatus: { in: ['DRAFT', 'PUBLISHED'] } },
      orderBy: { convoyOrder: 'asc' },
      select: { id: true },
    });
    // Checked on every bus first, so a trip is not left half cancelled.
    const boarded = followers.length ? await this.prisma.booking.count({ where: { tripId: { in: followers.map((bus) => bus.id) }, status: 'BOARDED' } }) : 0;
    if (boarded > 0) throw new ConflictException('لا يمكن إلغاء رحلة بدأ صعود ركاب أحد باصاتها');
    const result = await this.cancelOne(id, adminId, reason, acknowledgeReturning);
    for (const follower of followers) {
      const done = await this.cancelOne(follower.id, adminId, reason, acknowledgeReturning);
      result.cancelledBookings += done.cancelledBookings;
      result.returningBookings += done.returningBookings;
    }
    return result;
  }

  private async cancelOne(id: string, adminId: string, reason?: string, acknowledgeReturning = false) {
    return this.prisma.$transaction(
      async (tx) => {
        // Bookings take these locks too, so none can confirm after this lists them; it would see the cancelled status instead.
        await lockTripsWithLinked(tx, [id]);
        const trip = await tx.trip.findUnique({ where: { id }, include: { reverseTrip: { select: { id: true, tripStatus: true } } } });
        if (!trip) throw new NotFoundException('Trip not found');
        if (trip.tripStatus === 'CANCELLED') throw new ConflictException('الرحلة ملغاة مسبقًا');
        // One the clock executed without anyone recording it leaving may never have run: the office can still say so, while its
        // account is open. (Nobody boarded: checked below.)
        if (trip.tripStatus === 'COMPLETED' && (trip.liveStatus !== 'NOT_STARTED' || trip.financeClosedAt)) throw new ConflictException('لا يمكن إلغاء رحلة منفذة');

        // Their money sits in the outbound booking and no rule splits it between the two ways, so nobody is refunded blindly: staff must say they know.
        const returning = trip.reverseOfTripId ? await returningBookingIds(tx, trip.reverseOfTripId) : [];
        if (returning.length > 0 && !acknowledgeReturning) {
          throw new ConflictException(`عليها ${returning.length} حجز ذهاب وعودة يرجع ركابه بها. لإيقاف البيع فقط اقفل قنوات الحجز، وللإلغاء أكّد أن الإدارة ستعالج حجوزاتهم`);
        }

        // The reverse trip runs on the same bus, so it cannot outlive its outbound.
        const tripIds = [id];
        if (trip.reverseTrip && ['DRAFT', 'PUBLISHED'].includes(trip.reverseTrip.tripStatus)) tripIds.push(trip.reverseTrip.id);

        const boarded = await tx.booking.count({ where: { tripId: { in: tripIds }, status: 'BOARDED' } });
        if (boarded > 0) throw new ConflictException('لا يمكن إلغاء رحلة بدأ صعود ركابها');

        // Room assignment locks the stay before its bookings, so the stays are locked here before any booking is.
        await tx.$queryRaw`SELECT "id" FROM "HotelBooking" WHERE "tripId" IN (${Prisma.join(tripIds)}) ORDER BY "id" FOR UPDATE`;

        const bookings = await tx.booking.findMany({
          where: { tripId: { in: tripIds }, status: { in: ['PENDING', 'CONFIRMED', 'PENDING_CANCELLATION_REVIEW'] } },
          select: { id: true },
        });
        for (const booking of bookings) {
          await this.cancellation.cancel(tx, booking.id, { reviewedById: adminId, note: reason || 'إلغاء الرحلة من الإدارة', notifyAs: 'TRIP_CANCELLED' });
        }

        // A draft was never announced to its crew, so there is nothing to take back.
        if (trip.tripStatus === 'PUBLISHED') await this.notifications.toTripCrew(tx, 'CREW_TRIP_CANCELLED', id);
        if (tripIds.length > 1 && trip.reverseTrip.tripStatus === 'PUBLISHED') await this.notifications.toTripCrew(tx, 'CREW_TRIP_CANCELLED', trip.reverseTrip.id);

        await this.notifications.toBookingOwners(tx, 'RETURN_RIDE_CANCELLED', returning, tripValues(trip));

        // The cancelled bookings have left their rooms, so the hotel stays go too and stop counting as the trip's cost.
        const stays = await tx.hotelBooking.findMany({ where: { tripId: { in: tripIds }, status: 'CONFIRMED' }, select: { id: true } });
        if (stays.length > 0) {
          const stayIds = stays.map((stay) => stay.id);
          await tx.bookingPassenger.updateMany({ where: { hotelRoom: { hotelBookingId: { in: stayIds } } }, data: { hotelRoomId: null, roomNote: null } });
          await tx.hotelRoom.deleteMany({ where: { hotelBookingId: { in: stayIds } } });
          await tx.hotelBooking.updateMany({ where: { id: { in: stayIds } }, data: { status: 'CANCELLED', cancelReason: reason || 'إلغاء الرحلة من الإدارة' } });
        }

        await tx.trip.updateMany({ where: { id: { in: tripIds } }, data: { tripStatus: 'CANCELLED' } });
        await recordTripStage(tx, tripIds, { note: reason?.trim() || undefined });
        return { success: true, cancelledBookings: bookings.length, returningBookings: returning.length };
      },
      { timeout: 60_000 },
    );
  }

  /**
   * Publishes the series' drafts still ahead within this month and next. Drafts further out, left by the old year-ahead rule,
   * stay drafts so they are not put on sale by accident. One that cannot go out yet is listed with why, and the rest still go.
   */
  async publishSeries(seriesId: string, actor?: CrewActor) {
    await this.assertSeriesInCity(seriesId, actor);
    const now = new Date();
    const drafts = await this.prisma.trip.findMany({
      where: { seriesId, tripStatus: 'DRAFT', departureTime: { gt: now, lt: this.draftWindow(now).end } },
      orderBy: { departureTime: 'asc' },
      select: { id: true, tripCode: true },
    });
    if (drafts.length === 0) throw new NotFoundException('لا توجد مسودات قادمة في هذا الجدول خلال الشهر الحالي والقادم');
    let published = 0;
    const failed: { tripCode: string; reason: string }[] = [];
    for (const draft of drafts) {
      try {
        await this.updateTrip(draft.id, { tripStatus: 'PUBLISHED' }, actor);
        published++;
      } catch (err) {
        if (!(err instanceof ConflictException || err instanceof BadRequestException)) throw err;
        failed.push({ tripCode: draft.tripCode, reason: err.message });
      }
    }
    return { published, failed };
  }

  /**
   * A weekly schedule is run by the city that owns its trips (2026-12-13): an employee held to their cities may not
   * publish or stop another city's schedule. No actor (internal), an admin or cities.all: any schedule.
   */
  private async assertSeriesInCity(seriesId: string, actor?: { userId?: string }) {
    if (!actor?.userId) return;
    const cities = await servedCity(this.prisma, actor as { userId: string });
    if (!cities) return;
    const foreign = await this.prisma.trip.count({ where: { seriesId, NOT: cityTripWhere(cities) } });
    if (foreign) throw new ForbiddenException('هذا الجدول يخص مدينة أخرى');
  }

  /** No more weekly copies are drafted. Trips already made stay; with deleteDrafts, the unpublished ones still ahead go. */
  async stopSeries(seriesId: string, deleteDrafts = false, actor?: CrewActor) {
    await this.assertSeriesInCity(seriesId, actor);
    const stopped = await this.prisma.$transaction(async (tx) => {
      // Waits for a drafting run on this series to finish its current copy.
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${seriesId}))`;
      return tx.trip.updateMany({
        where: { seriesId },
        data: { scheduleType: 'TEMPORARY', recurrenceCalendar: null, repeatWeekdays: [], repeatUntil: null },
      });
    }, TRIP_TX_OPTIONS);
    if (stopped.count === 0) throw new NotFoundException('الجدول غير موجود');
    let deleted = 0;
    if (deleteDrafts) {
      const drafts = await this.prisma.trip.findMany({
        where: { seriesId, tripStatus: 'DRAFT', departureTime: { gt: new Date() }, bookings: { none: {} }, reverseTrip: null },
        select: { id: true },
      });
      for (const draft of drafts) {
        await this.deleteTrip(draft.id);
        deleted++;
      }
    }
    return { stopped: true, deleted };
  }

  /**
   * A finished or cancelled trip is deleted with everything recorded on it: bookings, payments, cash movements, invoices,
   * custodies, expenses, reports and hotel stays (the owner's decision). Tax invoices hold it on the live server, since they
   * are never deleted (the client's decision, ZATCA); and invoices already signed for ZATCA hold it everywhere:
   * each signed document chains to the one before it, so removing one would get every later invoice rejected.
   */
  async purgeClosedTrip(id: string) {
    const trip = await this.prisma.trip.findUnique({ where: { id }, select: { tripStatus: true, tripCode: true, convoyFollowers: { select: { id: true, tripStatus: true } } } });
    if (!trip) throw new NotFoundException('Trip not found');
    if (trip.tripStatus !== 'COMPLETED' && trip.tripStatus !== 'CANCELLED') throw new ConflictException('الحذف الكامل للرحلات المنتهية أو الملغاة فقط');
    // Its other buses go with it; an open one would lose its passengers, so it must be dealt with first.
    if (trip.convoyFollowers.some((bus) => bus.tripStatus !== 'COMPLETED' && bus.tripStatus !== 'CANCELLED')) {
      throw new ConflictException(`للرحلة ${trip.tripCode} باص إضافي لم ينتهِ بعد`);
    }
    for (const tripId of [...trip.convoyFollowers.map((bus) => bus.id), id]) await this.purgeOne(tripId);
    return { success: true };
  }

  /** How many of a trip's invoices, credit or debit notes were signed for ZATCA; any of them keeps the trip. */
  async signedZatcaDocuments(tripId: string) {
    const bookingIds = (await this.prisma.booking.findMany({ where: { tripId }, select: { id: true } })).map((booking) => booking.id);
    const invoiceIds = (await this.prisma.invoice.findMany({ where: { OR: [{ tripId }, { bookingId: { in: bookingIds } }] }, select: { id: true } })).map((invoice) => invoice.id);
    const noteWhere = { OR: [{ bookingId: { in: bookingIds } }, { invoiceId: { in: invoiceIds } }] };
    const creditNoteIds = (await this.prisma.creditNote.findMany({ where: noteWhere, select: { id: true } })).map((note) => note.id);
    const debitNoteIds = (await this.prisma.debitNote.findMany({ where: noteWhere, select: { id: true } })).map((note) => note.id);
    return this.prisma.zatcaDocument.count({
      where: { icv: { not: null }, OR: [{ invoiceId: { in: invoiceIds } }, { creditNoteId: { in: creditNoteIds } }, { debitNoteId: { in: debitNoteIds } }] },
    });
  }

  /** Tax invoices on the trip that must outlive it: all of them on the live server, none on the trial database. */
  async keptTaxInvoices(tripId: string) {
    if (taxRecordsDeletable()) return 0;
    return this.prisma.invoice.count({ where: { OR: [{ tripId }, { booking: { tripId } }] } });
  }

  private async purgeOne(tripId: string) {
    if ((await this.keptTaxInvoices(tripId)) > 0) throw new ConflictException(TAX_RECORDS_KEPT_MESSAGE);
    if ((await this.signedZatcaDocuments(tripId)) > 0) throw new ConflictException('عليها فواتير مُرسلة لهيئة الزكاة، وحذفها يُفسد تسلسل الفواتير القادمة');
    // Money still owed back to a customer would disappear with its booking.
    const held = await this.prisma.customerHold.count({ where: { status: { in: ['HELD', 'REQUESTED'] }, booking: { tripId } } });
    if (held > 0) throw new ConflictException('عليها مبالغ معلّقة لعملاء لم تُرد بعد. ردّها أو اعتمد إيداعها في المحفظة أولًا');
    await this.prisma.$transaction(async (tx) => {
      const bookingIds = (await tx.booking.findMany({ where: { tripId }, select: { id: true } })).map((booking) => booking.id);
      const custodyIds = (await tx.custody.findMany({ where: { tripId }, select: { id: true } })).map((custody) => custody.id);
      const invoiceIds = (await tx.invoice.findMany({ where: { OR: [{ tripId }, { bookingId: { in: bookingIds } }] }, select: { id: true } })).map((invoice) => invoice.id);
      const creditNoteWhere = { OR: [{ bookingId: { in: bookingIds } }, { invoiceId: { in: invoiceIds } }] };
      const creditNoteIds = (await tx.creditNote.findMany({ where: creditNoteWhere, select: { id: true } })).map((note) => note.id);
      const debitNoteIds = (await tx.debitNote.findMany({ where: creditNoteWhere, select: { id: true } })).map((note) => note.id);

      // The guards that keep these financial records append-only reject every delete, so they are off for this transaction
      // only: ALTER TABLE is transactional, they come back on before it commits, and a failure restores them with every row.
      for (const table of PURGE_GUARDED_TABLES) await tx.$executeRawUnsafe(`ALTER TABLE "${table}" DISABLE TRIGGER USER`);
      // A branch expense spent on the trip stays in its branch's accounts and closings; it only stops naming the trip.
      await tx.generalExpense.updateMany({ where: { tripId }, data: { tripId: null } });
      await tx.zatcaDocument.deleteMany({ where: { OR: [{ invoiceId: { in: invoiceIds } }, { creditNoteId: { in: creditNoteIds } }, { debitNoteId: { in: debitNoteIds } }] } });
      await tx.creditNote.deleteMany({ where: { id: { in: creditNoteIds } } });
      await tx.debitNote.deleteMany({ where: { id: { in: debitNoteIds } } });
      await tx.invoice.deleteMany({ where: { id: { in: invoiceIds } } });
      await tx.cashMovement.deleteMany({ where: { OR: [{ bookingId: { in: bookingIds } }, { custodyId: { in: custodyIds } }] } });
      await tx.custodyAttachment.deleteMany({ where: { custodyId: { in: custodyIds } } });
      await tx.custodyExpense.deleteMany({ where: { custodyId: { in: custodyIds } } });
      await tx.custody.deleteMany({ where: { id: { in: custodyIds } } });
      await tx.tripAccountAttachment.deleteMany({ where: { entry: { tripId } } });
      await tx.tripAccountEntry.deleteMany({ where: { tripId } });
      await tx.tripIncome.deleteMany({ where: { tripId } });
      await tx.bookingCollection.deleteMany({ where: { bookingId: { in: bookingIds } } });
      await tx.bookingEvent.deleteMany({ where: { bookingId: { in: bookingIds } } });
      await tx.paymentTransaction.deleteMany({ where: { bookingId: { in: bookingIds } } });
      await tx.ticketCompensation.deleteMany({ where: { bookingId: { in: bookingIds } } });
      await tx.hotelBooking.deleteMany({ where: { tripId } });
      await tx.tripReport.deleteMany({ where: { tripId } });
      // Passengers, tickets, payments and ratings go with their bookings.
      await tx.booking.deleteMany({ where: { tripId } });
      await tx.trip.delete({ where: { id: tripId } });
      for (const table of PURGE_GUARDED_TABLES) await tx.$executeRawUnsafe(`ALTER TABLE "${table}" ENABLE TRIGGER USER`);
    }, { maxWait: 10_000, timeout: 120_000 });
  }

  /** Deleting a trip's first bus deletes its other buses too, so each of them must be free to delete as well. */
  async deleteTrip(id: string) {
    const closed = await this.prisma.trip.findUnique({ where: { id }, select: { tripStatus: true } });
    if (closed?.tripStatus === 'COMPLETED' || closed?.tripStatus === 'CANCELLED') return this.purgeClosedTrip(id);
    const followers = await this.prisma.trip.findMany({ where: { convoyLeadId: id }, select: { id: true, tripCode: true } });
    for (const follower of followers) {
      if ((await this.prisma.booking.count({ where: { tripId: follower.id } })) > 0) {
        throw new ConflictException(`لا يمكن حذف الرحلة لأن الباص ${follower.tripCode} عليه حجوزات`);
      }
      if ((await this.prisma.trip.count({ where: { reverseOfTripId: follower.id } })) > 0) {
        throw new ConflictException(`لا يمكن حذف الرحلة لأن الباص ${follower.tripCode} فُتحت له رحلة عكسية`);
      }
    }
    const result = await this.deleteOne(id);
    for (const follower of followers) await this.deleteOne(follower.id);
    return result;
  }

  private async deleteOne(id: string) {
    const trip = await this.prisma.trip.findUnique({ where: { id } });
    if (!trip) throw new NotFoundException('Trip not found');
    const bookingsCount = await this.prisma.booking.count({ where: { tripId: id } });
    if (bookingsCount > 0) {
      throw new ConflictException('Cannot delete trip with bookings');
    }
    if (trip.reverseOfTripId && trip.tripStatus !== 'CANCELLED' && (await returningBookingIds(this.prisma, trip.reverseOfTripId)).length > 0) {
      throw new ConflictException('لا يمكن حذف رحلة عكسية يرجع بها ركاب ذهاب وعودة');
    }
    const reverseCount = await this.prisma.trip.count({ where: { reverseOfTripId: id, tripStatus: { not: 'DRAFT' } } });
    if (reverseCount > 0) {
      throw new ConflictException('لا يمكن حذف رحلة فُتحت لها رحلة عكسية');
    }
    // Its draft return was made with it and sold nothing, so it goes too.
    const draftReverse = await this.prisma.trip.findFirst({ where: { reverseOfTripId: id, tripStatus: 'DRAFT' }, select: { id: true, _count: { select: { bookings: true } } } });
    if (draftReverse && draftReverse._count.bookings > 0) throw new ConflictException('Cannot delete trip with bookings');
    // With no bookings nobody was ever placed in its rooms, so its hotel stays go with it; they would otherwise hold the trip in place.
    await this.prisma.$transaction(async (tx) => {
      await lockPeriods(tx, [trip.codePeriod]);
      await tx.hotelBooking.deleteMany({ where: { tripId: id } });
      if (draftReverse) await tx.trip.delete({ where: { id: draftReverse.id } });
      await tx.trip.delete({ where: { id } });
      // The month closes up behind it, so its numbers stay in date order without a gap.
      if (!trip.reverseOfTripId && !trip.convoyLeadId) await renumberPeriods(tx, [trip.codePeriod]);
    }, TRIP_TX_OPTIONS);
    return { success: true };
  }
}

/** The packages a trip form sent: packageIds, or the single packageId of an older panel; undefined leaves them as they are. */
function tripPackageIds(dto: { packageId?: string | null; packageIds?: string[] }) {
  if (dto.packageIds !== undefined) return [...new Set(dto.packageIds.filter(Boolean))];
  if (dto.packageId !== undefined) return dto.packageId ? [dto.packageId] : [];
  return undefined;
}
