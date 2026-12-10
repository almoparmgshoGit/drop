import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { formatRiyadhTime, riyadhDate, riyadhDayRange } from '../../common/utils/time.util';
import { seatPricing } from '../../common/utils/dynamic-pricing.util';
import { assertTripFitsPackage, packageWindowProblem } from '../../common/utils/package-window.util';
import { RoomAllocationService } from '../../common/services/room-allocation.service';
import { AppSettingsService } from '../../common/services/app-settings.service';
import { normalizeRepeat, repeatHitsDay, type PackageRepeatRule } from '../../common/utils/package-repeat.util';
import { PACKAGE_MAX_PERSONS, PackagePrices, packagePriceTiers, soldAs } from '../../common/utils/package-price.util';
import { appTripWhere, bookingTypeWhere, PUBLIC_TRIP_INCLUDE, toPublicTrip } from '../trips/trips.service';
import { CreatePackageDto, CustomJourneyQuery, CustomPreviewDto, PackageDepartureDto, PackageSearchQuery, UpdatePackageDto } from './packages.controller';
import {
  CUSTOM_PACKAGE_MAX_NIGHTS,
  CUSTOM_PACKAGE_SELECT,
  HOTEL_PACKAGE_SELECT,
  customPackageStay,
  customRoomOptions,
  hotelCustomPackage,
  loadCustomPackage,
  riyadhHour,
  toPublicCustomPackage,
} from '../../common/utils/custom-package.util';

/** One city written two ways ("مكة" and "مكة المكرمة") is still one city. */
const sameCity = (a: string | null | undefined, b: string | null | undefined) => {
  const x = (a ?? '').trim();
  const y = (b ?? '').trim();
  return !!x && !!y && (x === y || x.includes(y) || y.includes(x));
};

/** How far ahead the package builder lists days to travel on. */
const JOURNEY_DAYS_AHEAD = 120;
const DAY_MS = 24 * 60 * 60 * 1000;

/** What the package builder reads of a trip: enough to list it under its day and price its seats. */
const JOURNEY_TRIP_SELECT = {
  id: true,
  tripCode: true,
  origin: true,
  destination: true,
  departureTime: true,
  departureStation: true,
  busType: true,
  price: true,
  pricingRules: true,
  totalSeats: true,
  availableSeats: true,
  maxSeatsPerBooking: true,
  packageDepartures: { select: { packageId: true } },
} satisfies Prisma.TripSelect;

type JourneyTrip = Prisma.TripGetPayload<{ select: typeof JOURNEY_TRIP_SELECT }>;

/** Trips grouped by their day in Riyadh, each with its time and the seat price the booking will charge. */
const journeyDays = (trips: JourneyTrip[]) => {
  const days = new Map<string, object[]>();
  for (const trip of trips) {
    const date = riyadhDate(trip.departureTime);
    const list = days.get(date) ?? [];
    list.push({
      id: trip.id,
      tripCode: trip.tripCode,
      departureTime: trip.departureTime,
      time: formatRiyadhTime(trip.departureTime),
      hour: riyadhHour(trip.departureTime),
      departureStation: trip.departureStation,
      busType: trip.busType,
      availableSeats: trip.availableSeats,
      pricePerSeat: seatPricing(trip).price / 100,
    });
    days.set(date, list);
  }
  return [...days.entries()].map(([date, dayTrips]) => ({ date, trips: dayTrips }));
};

type CustomFields = Pick<CreatePackageDto, 'origin' | 'destination' | 'hotelId' | 'nightlyBedPrice' | 'nightlyRoomPrice' | 'minDepartureHour'>;

/** A custom package needs its route, its hotel and a nightly price for at least one room type. */
function assertCustomFields(fields: CustomFields) {
  if (!fields.origin?.trim() || !fields.destination?.trim()) throw new BadRequestException('حدد مدينة الانطلاق والوجهة للباقة');
  if (fields.origin.trim() === fields.destination.trim()) throw new BadRequestException('الوجهة يجب أن تختلف عن مدينة الانطلاق');
  if (!fields.hotelId) throw new BadRequestException('اختر فندق الباقة');
  if (fields.nightlyBedPrice == null && fields.nightlyRoomPrice == null) throw new BadRequestException('أدخل سعر الليلة للسرير أو للغرفة الخاصة');
}

/** The saved fields of a custom package; a fixed package keeps none of them. */
const customData = (kind: string, fields: CustomFields) =>
  kind === 'CUSTOM'
    ? {
        origin: fields.origin?.trim(),
        destination: fields.destination?.trim(),
        hotelId: fields.hotelId,
        nightlyBedPrice: fields.nightlyBedPrice ?? null,
        nightlyRoomPrice: fields.nightlyRoomPrice ?? null,
        minDepartureHour: fields.minDepartureHour ?? 17,
      }
    : { origin: null, destination: null, hotelId: null, nightlyBedPrice: null, nightlyRoomPrice: null };

/** A package reaches customers only through a trip they can book, and only with those trips. */
const publicPackageArgs = (tripWhere: Prisma.TripWhereInput) => ({
  where: { status: 'PUBLISHED' as const, departures: { some: { trip: tripWhere } } },
  include: {
    images: true,
    services: { include: { service: true } },
    // Each outbound with the trip back its package price covers, so the app books the two together.
    departures: {
      where: { trip: tripWhere },
      orderBy: { trip: { departureTime: 'asc' as const } },
      include: { trip: { include: PUBLIC_TRIP_INCLUDE }, returnTrip: { include: PUBLIC_TRIP_INCLUDE } },
    },
  },
});

type PublicTripRow = Parameters<typeof toPublicTrip>[0] & { packageDepartures: { packageId: string; returnTripId: string | null; package: unknown }[] };

/** The package as the packages tab shows it: its trips as this package sells them, each with the trip back its price covers. */
const toPublicPackage = <T extends PackagePrices & { id: string; departures: { trip: PublicTripRow; returnTrip: PublicTripRow | null }[] }>({ departures, ...pkg }: T) => ({
  ...pkg,
  maxPersons: PACKAGE_MAX_PERSONS,
  priceTiers: packagePriceTiers(pkg),
  trips: departures.map(({ trip, returnTrip }) => ({
    ...toPublicTrip({ ...soldAs(trip, pkg.id), pricePerSeat: Number(pkg.price), packagePriceTiers: packagePriceTiers(pkg) }),
    // Included in the package price: the app shows it and books its seats with the outbound's.
    packageReturn: returnTrip ? toPublicTrip(soldAs(returnTrip, null)) : null,
  })),
});

/** A bigger group paying less in total than a smaller one is almost always a typing slip. */
function assertGroupPrices(prices: { price: number; price2: number; price3: number; price4: number }) {
  const totals = [prices.price, prices.price2, prices.price3, prices.price4];
  if (totals.some((total, index) => index > 0 && total < totals[index - 1])) {
    throw new BadRequestException('سعر الباقة لعدد أكبر من الأشخاص لا يقل عن سعرها لعدد أقل');
  }
}

/** undefined leaves the saved date alone, null or an empty value clears it. */
const dateInput = (value: string | null | undefined) => (value === undefined ? undefined : value ? new Date(value) : null);

@Injectable()
export class PackagesService {
  constructor(
    private prisma: PrismaService,
    private rooms: RoomAllocationService,
    private appSettings: AppSettingsService,
  ) {}

  /** Whether customers (app and website) are offered the company's fixed packages; the panel and branches sell them either way. */
  private fixedPackagesForCustomers() {
    return this.appSettings.flag('appShowFixedPackages');
  }

  /** Packages the customer builds on the searched route: no trips of their own, so they show whenever they are published and in date. */
  async getCustomPackages(search: PackageSearchQuery = {}) {
    const today = new Date(new Date().toISOString().slice(0, 10));
    const packages = await this.prisma.package.findMany({
      where: {
        kind: 'CUSTOM',
        status: 'PUBLISHED',
        hotel: { isActive: true },
        ...(search.origin && { origin: { contains: search.origin, mode: 'insensitive' as const } }),
        ...(search.destination && { destination: { contains: search.destination, mode: 'insensitive' as const } }),
        OR: [{ endDate: null }, { endDate: { gte: today } }],
      },
      select: CUSTOM_PACKAGE_SELECT,
      orderBy: { createdAt: 'desc' },
    });
    return packages.map(toPublicCustomPackage);
  }

  /**
   * The routes a customer can build a package on right now: a published custom package, and on its route an outbound the
   * package takes and a return the other way, both still on sale with a seat. A route without trips is left out.
   */
  async getCustomRoutes() {
    const now = new Date();
    const until = new Date(now.getTime() + JOURNEY_DAYS_AHEAD * DAY_MS);
    const [packages, hotels, pairs] = await Promise.all([
      this.getCustomPackages({}),
      this.hotelsForPackages(),
      // Every route with transport trips on sale: the customer builds a package on any of them that has a hotel.
      this.prisma.trip.findMany({
        where: { ...appTripWhere({}), availableSeats: { gt: 0 }, departureTime: { gt: now, lt: until }, AND: [...(appTripWhere({}).AND as Prisma.TripWhereInput[]), bookingTypeWhere('TRANSPORT_ONLY')] },
        distinct: ['origin', 'destination'],
        select: { origin: true, destination: true },
      }),
    ]);
    const routes = new Map<string, { origin: string; destination: string; minHour: number }>();
    for (const pkg of packages) {
      if (!pkg.origin || !pkg.destination) continue;
      const key = `${pkg.origin}→${pkg.destination}`;
      const known = routes.get(key);
      routes.set(key, { origin: pkg.origin, destination: pkg.destination, minHour: Math.min(known?.minHour ?? 24, pkg.minDepartureHour) });
    }
    // A hotel's own prices take any outbound, at any hour.
    for (const pair of pairs) {
      if (!hotels.some((hotel) => sameCity(hotel.city, pair.destination))) continue;
      routes.set(`${pair.origin}→${pair.destination}`, { origin: pair.origin, destination: pair.destination, minHour: 0 });
    }
    const legWhere = (from: string, to: string): Prisma.TripWhereInput => {
      const base = appTripWhere({});
      return {
        ...base,
        origin: { equals: from, mode: 'insensitive' },
        destination: { equals: to, mode: 'insensitive' },
        availableSeats: { gt: 0 },
        departureTime: { gt: now, lt: until },
        AND: [...(base.AND as Prisma.TripWhereInput[]), bookingTypeWhere('TRANSPORT_ONLY')],
      };
    };
    const checked = await Promise.all(
      [...routes.values()].map(async (route) => {
        const [outbound, inbound] = await Promise.all([
          this.prisma.trip.findMany({ where: legWhere(route.origin, route.destination), select: { departureTime: true }, orderBy: { departureTime: 'asc' }, take: 200 }),
          this.prisma.trip.findFirst({ where: legWhere(route.destination, route.origin), select: { id: true } }),
        ]);
        // The outbound must leave at an hour one of the route's packages takes.
        const first = outbound.find((trip) => riyadhHour(trip.departureTime) >= route.minHour);
        return first && inbound ? { origin: route.origin, destination: route.destination, firstDate: riyadhDate(first.departureTime) } : null;
      }),
    );
    return checked.filter((route) => route !== null);
  }

  /**
   * Everything the package builder needs for a route at once: its hotels (one per custom package), and the days that have an
   * outbound or a return with seats for the whole group. The app offers only these days, so the customer never picks an empty one.
   */
  async getCustomJourney(query: CustomJourneyQuery) {
    const persons = query.persons ?? 1;
    const [found, hotels] = await Promise.all([this.getCustomPackages({ origin: query.origin, destination: query.destination }), this.hotelsForPackages()]);
    // The search matches loosely; the trips must run exactly on the route, as the booking checks. An office package names
    // it; without one the app asks with the route it was given.
    const origin = found[0]?.origin ?? query.origin?.trim();
    const destination = found[0]?.destination ?? query.destination?.trim();
    const empty = { origin: origin ?? null, destination: destination ?? null, maxNights: CUSTOM_PACKAGE_MAX_NIGHTS, packages: [], outbound: [], inbound: [] };
    if (!origin || !destination) return empty;
    const published = found.filter((pkg) => pkg.origin === origin && pkg.destination === destination);
    // Every other priced hotel in the destination city, as a package the customer builds on its own prices.
    const taken = new Set(published.map((pkg) => pkg.hotel?.id));
    const fromHotels = hotels
      .filter((hotel) => sameCity(hotel.city, destination) && !taken.has(hotel.id))
      .map((hotel) => ({ ...toPublicCustomPackage(hotelCustomPackage(hotel)), origin, destination }));
    const packages = [...published, ...fromHotels];
    if (packages.length === 0) return empty;
    const now = new Date();
    const until = new Date(now.getTime() + JOURNEY_DAYS_AHEAD * DAY_MS);
    const legWhere = (from: string, to: string): Prisma.TripWhereInput => {
      const base = appTripWhere({});
      return {
        ...base,
        origin: { equals: from, mode: 'insensitive' },
        destination: { equals: to, mode: 'insensitive' },
        // The builder runs on transport trips, a fixed package's too: outside its package a trip sells as an ordinary one.
        availableSeats: { gte: persons },
        maxSeatsPerBooking: { gte: persons },
        departureTime: { gt: now, lt: until },
        AND: [...(base.AND as Prisma.TripWhereInput[]), bookingTypeWhere('TRANSPORT_ONLY')],
      };
    };
    const [outbound, inbound] = await Promise.all([
      this.prisma.trip.findMany({ where: legWhere(origin, destination), select: JOURNEY_TRIP_SELECT, orderBy: { departureTime: 'asc' }, take: 600 }),
      this.prisma.trip.findMany({ where: legWhere(destination, origin), select: JOURNEY_TRIP_SELECT, orderBy: { departureTime: 'asc' }, take: 600 }),
    ]);
    // Each hotel has its own earliest outbound hour; a day shows when at least one hotel takes one of its trips.
    const earliestHour = Math.min(...packages.map((pkg) => pkg.minDepartureHour));
    return {
      origin,
      destination,
      maxNights: CUSTOM_PACKAGE_MAX_NIGHTS,
      packages,
      outbound: journeyDays(outbound.filter((trip) => riyadhHour(trip.departureTime) >= earliestHour)),
      inbound: journeyDays(inbound),
    };
  }

  /**
   * The price of a package the customer is building, before any seat is picked: both trips for the group and the stay
   * by the night, with the same rules the booking charges. Coupons, points and the wallet come off later, at review.
   */
  async previewCustomPackage(dto: CustomPreviewDto) {
    const pkg = await loadCustomPackage(this.prisma, dto.packageId);
    if (dto.withoutHousing && dto.roomChoice) throw new BadRequestException('اختر نوع الغرفة أو بدون سكن، لا الاثنين');
    const trips = await this.prisma.trip.findMany({
      where: { ...appTripWhere({}), id: { in: [dto.outboundTripId, dto.returnTripId] } },
      select: JOURNEY_TRIP_SELECT,
    });
    const outbound = trips.find((trip) => trip.id === dto.outboundTripId);
    const inbound = trips.find((trip) => trip.id === dto.returnTripId);
    if (!outbound || !inbound) throw new NotFoundException('الرحلة المختارة لم تعد متاحة للحجز');
    for (const trip of [outbound, inbound]) {
      if (trip.availableSeats < dto.persons) throw new BadRequestException(`لا توجد مقاعد كافية في الرحلة ${trip.tripCode}`);
      if (trip.maxSeatsPerBooking < dto.persons) throw new BadRequestException(`الحد الأقصى في الرحلة ${trip.tripCode} هو ${trip.maxSeatsPerBooking} مقاعد للحجز`);
    }
    const stay = customPackageStay(pkg, { trip: outbound, seats: dto.persons }, { trip: inbound, seats: dto.persons }, dto.withoutHousing ? undefined : dto.roomChoice);
    if (!dto.withoutHousing && !stay.details.choice) throw new BadRequestException('اختر نوع الغرفة');
    const leg = (trip: JourneyTrip) => {
      const price = seatPricing(trip).price;
      return { tripId: trip.id, tripCode: trip.tripCode, departureTime: trip.departureTime, pricePerSeat: price / 100, subtotal: (price * dto.persons) / 100 };
    };
    const out = leg(outbound);
    const back = leg(inbound);
    const stayAmount = dto.withoutHousing ? 0 : stay.amount / 100;
    return {
      persons: dto.persons,
      outbound: out,
      inbound: back,
      nights: stay.nights,
      checkIn: stay.details.checkIn,
      checkOut: stay.details.checkOut,
      stay: dto.withoutHousing ? null : { room: stay.details.choice, amount: stayAmount, hotel: stay.details.name },
      optionAmounts: stay.details.optionAmounts,
      // Prices include VAT, as everywhere in the app.
      total: Math.round((out.subtotal + back.subtotal + stayAmount) * 100) / 100,
    };
  }

  /** Active hotels with a customer price for a room type they offer: each can be built into a package to its city. */
  private async hotelsForPackages() {
    const hotels = await this.prisma.hotel.findMany({
      where: {
        isActive: true,
        OR: [
          { offersSharedRoom: true, bedPrice: { not: null } },
          { offersPrivateRoom: true, privateRoomPrice: { not: null } },
        ],
      },
      select: HOTEL_PACKAGE_SELECT,
      orderBy: { name: 'asc' },
    });
    return hotels.filter((hotel) => customRoomOptions(hotelCustomPackage(hotel)).length > 0);
  }

  async getPublishedPackages(search: PackageSearchQuery = {}) {
    // Switched off in the settings, customers are offered only the package they build (صمم باقتك).
    if (!(await this.fixedPackagesForCustomers())) return [];
    const packages = await this.prisma.package.findMany({
      ...publicPackageArgs(appTripWhere(search)),
      orderBy: { createdAt: 'desc' },
    });
    return packages.map(toPublicPackage);
  }

  /** The next day this route has a package trip with seats, for when the chosen day has none. */
  async getNextAvailableDate(search: Pick<PackageSearchQuery, 'origin' | 'destination'> & { after?: string }) {
    if (!(await this.fixedPackagesForCustomers())) return { departureTime: null };
    const where = appTripWhere({ origin: search.origin, destination: search.destination });
    const after = search.after ? riyadhDayRange(search.after)?.end : undefined;
    const trip = await this.prisma.trip.findFirst({
      where: {
        ...where,
        ...(after && after > new Date() && { departureTime: { gt: after } }),
        availableSeats: { gt: 0 },
        packageDepartures: { some: { package: { status: 'PUBLISHED' } } },
      },
      orderBy: { departureTime: 'asc' },
      select: { departureTime: true },
    });
    return { departureTime: trip?.departureTime ?? null };
  }

  async getPublishedPackageById(id: string) {
    if (!(await this.fixedPackagesForCustomers())) throw new NotFoundException('Package not found');
    const args = publicPackageArgs(appTripWhere({}));
    const pkg = await this.prisma.package.findFirst({ ...args, where: { ...args.where, id } });
    if (!pkg) throw new NotFoundException('Package not found');
    return toPublicPackage(pkg);
  }

  async getAllPackagesAdmin() {
    const packages = await this.prisma.package.findMany({
      include: {
        images: true,
        services: { include: { service: true } },
        // The package page lists them to edit or unlink: nearest departure first, with their route.
        // Each with the trip its customers come back on and the nights of its stay.
        departures: {
          select: {
            trip: {
              select: {
                ...ADMIN_DEPARTURE_SELECT,
                availableSeats: true,
                totalSeats: true,
                // What decides whether the packages tab shows it, so the page can say why a package is not in the app.
                channelApp: true,
                salesClosedAt: true,
                liveStatus: true,
                bookingOpensAt: true,
                accommodations: { select: { nights: true } },
                // The other packages it also leaves on, so the page can say the trip is shared.
                packageDepartures: { select: { package: { select: { id: true, name: true } } } },
              },
            },
            returnTrip: { select: ADMIN_DEPARTURE_SELECT },
          },
          orderBy: { trip: { departureTime: 'asc' } },
        },
        hotel: { select: { id: true, name: true, city: true } },
        _count: { select: { bookings: true, fixedBookings: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    const [now, shownToCustomers] = [new Date(), await this.fixedPackagesForCustomers()];
    return packages.map(({ _count, departures, ...pkg }) => {
      // Each departure as the page has always read it: the outbound, with the trip back this package set for it.
      const trips = departures.map(({ trip: { packageDepartures, ...trip }, returnTrip }) => ({
        ...trip,
        packageReturn: returnTrip,
        otherPackages: packageDepartures.map((row) => row.package).filter((other) => other.id !== pkg.id),
      }));
      return {
        ...pkg,
        trips,
        // Bookings sold as the package: a built package's or a fixed package's.
        _count: { bookings: _count.bookings + _count.fixedBookings },
        appProblem:
          pkg.kind !== 'FIXED'
            ? null
            : shownToCustomers
              ? fixedPackageAppProblem({ ...pkg, trips }, now)
              : 'الباقات الثابتة مخفية عن العملاء: فعّل «إظهار الباقات الثابتة للعملاء في التطبيق والموقع» من الإعدادات، ويبقى بيعها من اللوحة والفروع',
      };
    });
  }

  private assertDateOrder(startDate: Date | null, endDate: Date | null) {
    if (startDate && endDate && endDate < startDate) throw new BadRequestException('تاريخ نهاية الباقة قبل تاريخ بدايتها');
  }

  async createPackage(dto: CreatePackageDto) {
    this.assertDateOrder(dateInput(dto.startDate) ?? null, dateInput(dto.endDate) ?? null);
    // The company adds its fixed packages only: the customer builds their own in the app from the hotels' prices.
    if (dto.kind === 'CUSTOM') throw new BadRequestException('الباقة التي يصممها العميل تُبنى في التطبيق من أسعار الفنادق، ولا تُضاف من لوحة التحكم');
    const kind = 'FIXED' as const;
    const prices = { price: dto.price, price2: dto.price2 ?? dto.price * 2, price3: dto.price3 ?? dto.price * 3, price4: dto.price4 ?? dto.price * 4 };
    assertGroupPrices(prices);
    return this.prisma.package.create({
      data: {
        name: dto.name,
        description: dto.description,
        ...prices,
        kind,
        ...customData(kind, dto),
        nights: dto.nights ?? 1,
        type: dto.type || 'OMRA',
        startDate: dto.startDate ? new Date(dto.startDate) : null,
        endDate: dto.endDate ? new Date(dto.endDate) : null,
        status: dto.status || 'DRAFT',
        terms: dto.terms,
        ...normalizeRepeat(dto),
        images: dto.images?.length ? { create: dto.images.map((url) => ({ url })) } : undefined,
        services: dto.serviceIds?.length ? { create: dto.serviceIds.map((serviceId) => ({ serviceId })) } : undefined,
      },
      include: { images: true, services: { include: { service: true } } },
    });
  }

  async updatePackage(id: string, dto: UpdatePackageDto) {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.package.findUnique({ where: { id } });
      if (!existing) throw new NotFoundException('Package not found');

      const startDate = dateInput(dto.startDate);
      const endDate = dateInput(dto.endDate);
      const window = { startDate: startDate === undefined ? existing.startDate : startDate, endDate: endDate === undefined ? existing.endDate : endDate };
      this.assertDateOrder(window.startDate, window.endDate);
      // The kind is set when the package is made: a fixed package has trips and bookings priced by group size.
      if (dto.kind && dto.kind !== existing.kind) throw new BadRequestException('لا يمكن تغيير نوع الباقة بعد إنشائها، أنشئ باقة جديدة');
      const isCustom = existing.kind === 'CUSTOM';
      const custom: CustomFields = {
        origin: dto.origin ?? existing.origin ?? undefined,
        destination: dto.destination ?? existing.destination ?? undefined,
        hotelId: dto.hotelId ?? existing.hotelId ?? undefined,
        nightlyBedPrice: dto.nightlyBedPrice !== undefined ? dto.nightlyBedPrice : existing.nightlyBedPrice === null ? null : Number(existing.nightlyBedPrice),
        nightlyRoomPrice: dto.nightlyRoomPrice !== undefined ? dto.nightlyRoomPrice : existing.nightlyRoomPrice === null ? null : Number(existing.nightlyRoomPrice),
        minDepartureHour: dto.minDepartureHour ?? existing.minDepartureHour,
      };
      if (isCustom) assertCustomFields(custom);
      else
        assertGroupPrices({
          price: dto.price ?? Number(existing.price),
          price2: dto.price2 ?? Number(existing.price2),
          price3: dto.price3 ?? Number(existing.price3),
          price4: dto.price4 ?? Number(existing.price4),
        });
      if (startDate !== undefined || endDate !== undefined) {
        // Narrowing the dates must not strand a trip that is still to run outside them.
        const trips = await tx.trip.findMany({
          where: { packageDepartures: { some: { packageId: id } }, tripStatus: { notIn: ['CANCELLED', 'COMPLETED'] } },
          select: { tripCode: true, departureTime: true },
        });
        const outside = trips.filter((trip) => packageWindowProblem(window, trip.departureTime));
        if (outside.length) {
          throw new ConflictException(`رحلات مرتبطة بالباقة تقع خارج الفترة الجديدة: ${outside.map((trip) => trip.tripCode).join('، ')}`);
        }
      }

      if (dto.images) {
        await tx.packageImage.deleteMany({ where: { packageId: id } });
        await tx.packageImage.createMany({ data: dto.images.map((url) => ({ packageId: id, url })) });
      }
      if (dto.serviceIds) {
        await tx.packageService.deleteMany({ where: { packageId: id } });
        await tx.packageService.createMany({ data: dto.serviceIds.map((serviceId) => ({ packageId: id, serviceId })) });
      }
      // The repeat is saved whole: a change to any of its fields is checked with the others as saved.
      const repeatChanged = dto.repeatEvery !== undefined || dto.repeatWeekday !== undefined || dto.repeatWeekOfMonth !== undefined || dto.repeatMonth !== undefined;
      const repeat = repeatChanged
        ? normalizeRepeat({
            repeatEvery: dto.repeatEvery ?? existing.repeatEvery,
            repeatWeekday: dto.repeatWeekday !== undefined ? dto.repeatWeekday : existing.repeatWeekday,
            repeatWeekOfMonth: dto.repeatWeekOfMonth !== undefined ? dto.repeatWeekOfMonth : existing.repeatWeekOfMonth,
            repeatMonth: dto.repeatMonth !== undefined ? dto.repeatMonth : existing.repeatMonth,
          })
        : null;
      if (isCustom && repeat && repeat.repeatEvery !== 'NONE') throw new BadRequestException('التكرار للباقات الثابتة فقط');
      return tx.package.update({
        where: { id },
        data: {
          ...repeat,
          name: dto.name,
          description: dto.description,
          ...(isCustom ? customData('CUSTOM', custom) : { price: dto.price, price2: dto.price2, price3: dto.price3, price4: dto.price4 }),
          nights: dto.nights,
          type: dto.type,
          startDate,
          endDate,
          status: dto.status,
          terms: dto.terms,
        },
        include: { images: true, services: { include: { service: true } } },
      });
    });
  }

  async deletePackage(id: string) {
    const pkg = await this.prisma.package.findUnique({ where: { id } });
    if (!pkg) throw new NotFoundException('Package not found');
    const linkedTrips = await this.prisma.packageDeparture.count({ where: { packageId: id } });
    const bookings = await this.prisma.booking.count({ where: { OR: [{ customPackageId: id }, { packageId: id }] } });
    if (bookings > 0) throw new ConflictException('لا يمكن حذف باقة لها حجوزات، يمكنك أرشفتها بدلًا من ذلك');
    if (linkedTrips > 0) {
      throw new ConflictException('لا يمكن حذف باقة مرتبطة برحلات، يمكنك أرشفتها بدلًا من ذلك');
    }
    await this.prisma.package.delete({ where: { id } });
    return { success: true };
  }

  /**
   * Puts a trip on a fixed package with the trip its customers come back on, or changes them. The package price covers both
   * trips and the stay; the nights set the outbound's stay, as the trip form's nights do (its hotel's dates follow). A trip may
   * be on several packages, each with its own trip back; they share the trip's stay, so its nights.
   */
  async setDeparture(packageId: string, dto: PackageDepartureDto) {
    return this.prisma.$transaction(async (tx) => {
      const [outbound, inbound] = await Promise.all([
        tx.trip.findUnique({
          where: { id: dto.outboundTripId },
          select: {
            id: true, tripCode: true, origin: true, destination: true, departureTime: true, arrivalTime: true, tripStatus: true,
            packageDepartures: { select: { packageId: true, returnTripId: true } },
            accommodations: { select: { nights: true } },
          },
        }),
        tx.trip.findUnique({
          where: { id: dto.returnTripId },
          select: { id: true, tripCode: true, origin: true, destination: true, departureTime: true, tripStatus: true, _count: { select: { packageDepartures: true } } },
        }),
      ]);
      if (!outbound) throw new NotFoundException('رحلة الذهاب غير موجودة');
      if (!inbound) throw new NotFoundException('رحلة العودة غير موجودة');
      const mine = outbound.packageDepartures.find((row) => row.packageId === packageId);
      if (inbound._count.packageDepartures > 0) throw new BadRequestException(`رحلة العودة ${inbound.tripCode} مرتبطة بباقة كرحلة ذهاب، اختر رحلة عودة عادية`);
      if ([outbound, inbound].some((trip) => trip.tripStatus === 'CANCELLED')) throw new BadRequestException('لا تُسند رحلة ملغاة للباقة');
      if (!sameCity(inbound.origin, outbound.destination) || !sameCity(inbound.destination, outbound.origin)) {
        throw new BadRequestException(`رحلة العودة يجب أن تكون من ${outbound.destination} إلى ${outbound.origin}`);
      }
      if (inbound.departureTime <= outbound.arrivalTime) throw new BadRequestException('رحلة العودة يجب أن تنطلق بعد وصول رحلة الذهاب');
      await assertTripFitsPackage(tx, packageId, outbound.departureTime);
      // Who already bought the package rides back on the return they were sold.
      if (mine?.returnTripId && mine.returnTripId !== inbound.id) {
        const sold = await tx.booking.count({ where: { tripId: outbound.id, packageId, status: { not: 'CANCELLED' } } });
        if (sold > 0) throw new ConflictException('لا يمكن تغيير رحلة العودة بعد بيع الباقة في هذه الرحلة');
      }

      await tx.packageDeparture.upsert({
        where: { packageId_tripId: { packageId, tripId: outbound.id } },
        create: { packageId, tripId: outbound.id, returnTripId: inbound.id },
        update: { returnTripId: inbound.id },
      });
      // Put back by hand, so the repeat may keep it again.
      const skips = await tx.package.findUnique({ where: { id: packageId }, select: { repeatSkipTripIds: true } });
      if (skips?.repeatSkipTripIds.includes(outbound.id)) {
        await tx.package.update({ where: { id: packageId }, data: { repeatSkipTripIds: skips.repeatSkipTripIds.filter((tripId) => tripId !== outbound.id) } });
      }
      // The stay's length, kept with the hotel's dates as the trip form keeps them. A trip without a stay has no nights.
      const nights = dto.nights;
      if (nights !== undefined && outbound.accommodations.length && nights !== outbound.accommodations[0].nights) {
        // The trip has one stay: packages sharing it share its nights, so one of them cannot change them for the others.
        if (outbound.packageDepartures.some((row) => row.packageId !== packageId)) {
          throw new ConflictException(`الرحلة ${outbound.tripCode} مسندة لباقات أخرى بسكن ${outbound.accommodations[0].nights} ليالٍ، فلا تُغيَّر لياليها من باقة واحدة`);
        }
        await tx.accommodation.update({ where: { tripId: outbound.id }, data: { nights } });
        const stays = await tx.hotelBooking.findMany({ where: { tripId: outbound.id, status: 'CONFIRMED' }, select: { id: true } });
        for (const stay of stays) await tx.hotelBooking.update({ where: { id: stay.id }, data: this.rooms.stayDates(outbound.departureTime, nights) });
      }
      return { success: true };
    });
  }

  /** Takes a trip off the package: it stays as it is, sells at its own price, and stays on any other package it is on. */
  async removeDeparture(packageId: string, tripId: string) {
    const departure = await this.prisma.packageDeparture.findUnique({ where: { packageId_tripId: { packageId, tripId } }, select: { id: true } });
    if (!departure) throw new NotFoundException('الرحلة غير مرتبطة بهذه الباقة');
    const pkg = await this.prisma.package.findUnique({ where: { id: packageId }, select: { repeatSkipTripIds: true } });
    await this.prisma.$transaction([
      this.prisma.packageDeparture.delete({ where: { id: departure.id } }),
      // Taken off by hand: the package's repeat never puts it back.
      this.prisma.package.update({ where: { id: packageId }, data: { repeatSkipTripIds: [...new Set([...(pkg?.repeatSkipTripIds ?? []), tripId])] } }),
    ]);
    return { success: true };
  }

  /** Runs every repeating fixed package's repeat, for the periodic sweep. */
  async applyAllRepeats(now = new Date()) {
    const packages = await this.prisma.package.findMany({ where: { kind: 'FIXED', repeatEvery: { not: 'NONE' }, status: { not: 'ARCHIVED' } }, select: { id: true } });
    let assigned = 0;
    for (const pkg of packages) assigned += (await this.applyRepeat(pkg.id, now)).assigned.length;
    return assigned;
  }

  /**
   * Puts on a repeating fixed package, on each of its repeat days, the trips that keep its latest departure's schedule, not
   * its trip numbers: the outbound on the same route leaving at the same hour, and the way back leaving the same number of
   * days later at the same hour as that departure's return, with the same nights. A day with no trip at that hour is left
   * out, and so is a day that already has a departure of the package, a trip the office took off by hand, one with
   * bookings, another bus of a trip, or one outside the package's dates.
   */
  async applyRepeat(packageId: string, now = new Date()) {
    const pkg = await this.prisma.package.findUnique({
      where: { id: packageId },
      select: {
        id: true, kind: true, status: true, startDate: true, endDate: true,
        repeatEvery: true, repeatWeekday: true, repeatWeekOfMonth: true, repeatMonth: true, repeatSkipTripIds: true,
        departures: {
          select: { trip: { select: { ...REPEAT_TRIP_SELECT, accommodations: { select: { nights: true } } } }, returnTrip: { select: REPEAT_TRIP_SELECT } },
          orderBy: { trip: { departureTime: 'desc' } },
        },
      },
    });
    if (!pkg) throw new NotFoundException('الباقة غير موجودة');
    const result = { assigned: [] as string[], failed: [] as { tripCode: string; reason: string }[], problem: null as string | null };
    const rule: PackageRepeatRule = pkg;
    if (pkg.kind !== 'FIXED' || rule.repeatEvery === 'NONE' || pkg.status === 'ARCHIVED') return result;
    const latest = pkg.departures.find((row) => row.returnTrip);
    if (!latest?.returnTrip) {
      result.problem = 'أسند للباقة رحلة ذهاب وعودة واحدة على الأقل، فيُكرَّر على مثالها';
      return result;
    }
    const template = latest.trip;
    const back = latest.returnTrip;
    const gapDays = dayNumber(riyadhDate(back.departureTime)) - dayNumber(riyadhDate(template.departureTime));
    const nights = template.accommodations[0]?.nights;
    const taken = new Set(pkg.departures.map((row) => riyadhDate(row.trip.departureTime)));
    const skip = new Set(pkg.repeatSkipTripIds);
    // A trip already on another package may take this one too; a trip back must not be any package's outbound.
    const open: Prisma.TripWhereInput = { tripStatus: { in: ['DRAFT', 'PUBLISHED'] }, convoyLeadId: null };
    const [outbounds, returns] = await Promise.all([
      this.prisma.trip.findMany({
        where: {
          ...open,
          packageDepartures: { none: { packageId } },
          reverseOfTripId: null,
          NOT: { tripCode: { startsWith: 'R' } },
          origin: { equals: template.origin.trim(), mode: 'insensitive' },
          destination: { equals: template.destination.trim(), mode: 'insensitive' },
          departureTime: { gt: now },
          bookings: { none: { status: { not: 'CANCELLED' } } },
        },
        select: REPEAT_TRIP_SELECT,
        orderBy: { departureTime: 'asc' },
      }),
      this.prisma.trip.findMany({
        where: { ...open, packageDepartures: { none: {} }, departureTime: { gt: now }, origin: { equals: back.origin.trim(), mode: 'insensitive' }, destination: { equals: back.destination.trim(), mode: 'insensitive' } },
        select: REPEAT_TRIP_SELECT,
        orderBy: { departureTime: 'asc' },
      }),
    ]);
    const byDay = new Map<string, typeof outbounds>();
    for (const trip of outbounds) {
      const day = riyadhDate(trip.departureTime);
      if (skip.has(trip.id) || taken.has(day) || !repeatHitsDay(rule, day) || packageWindowProblem(pkg, trip.departureTime)) continue;
      byDay.set(day, [...(byDay.get(day) ?? []), trip]);
    }
    // The schedule, not the trip number: the outbound leaves at the template's hour, and its way back the same number of
    // days later at the template return's hour.
    const outboundMinute = riyadhMinutes(template.departureTime);
    const backMinute = riyadhMinutes(back.departureTime);
    const usedReturns = new Set<string>();
    for (const [day, candidates] of byDay) {
      const outbound = candidates.find((trip) => riyadhMinutes(trip.departureTime) === outboundMinute);
      if (!outbound) continue; // No trip at that hour that day: nothing to repeat.
      const inbound = returns.find(
        (trip) =>
          !usedReturns.has(trip.id) &&
          !skip.has(trip.id) &&
          trip.departureTime > outbound.arrivalTime &&
          dayNumber(riyadhDate(trip.departureTime)) - dayNumber(day) === gapDays &&
          riyadhMinutes(trip.departureTime) === backMinute,
      );
      if (!inbound) {
        result.failed.push({ tripCode: outbound.tripCode, reason: `لا توجد رحلة عودة يوم ${riyadhDayAfter(day, gapDays)} الساعة ${clock(backMinute)}` });
        continue;
      }
      usedReturns.add(inbound.id);
      try {
        await this.setDeparture(pkg.id, { outboundTripId: outbound.id, returnTripId: inbound.id, ...(nights !== undefined && { nights }) });
        result.assigned.push(outbound.tripCode);
      } catch (err) {
        result.failed.push({ tripCode: outbound.tripCode, reason: (err as Error).message });
      }
    }
    return result;
  }
}

const REPEAT_TRIP_SELECT = { id: true, tripCode: true, origin: true, destination: true, departureTime: true, arrivalTime: true } satisfies Prisma.TripSelect;

/** Days since the epoch of a YYYY-MM-DD day, to count the days between two. */
const dayNumber = (day: string) => Math.round(Date.parse(`${day}T00:00:00Z`) / DAY_MS);

/** Minutes past midnight in Riyadh. */
const riyadhMinutes = (date: Date) => {
  const shifted = new Date(date.getTime() + 3 * 60 * 60 * 1000);
  return shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
};

/** HH:MM of minutes past midnight. */
const clock = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

/** The YYYY-MM-DD day a number of days after another. */
const riyadhDayAfter = (day: string, days: number) => new Date((dayNumber(day) + days) * DAY_MS).toISOString().slice(0, 10);

/**
 * Why a fixed package is not on the app's packages tab, or null when it is: the tab lists a published package with at least
 * one trip the app sells now (published, on the app channel, open for booking and not yet set off), the same rules as
 * getPublishedPackages. The reason named is the one that holds back the package's nearest trips.
 */
function fixedPackageAppProblem(
  pkg: {
    status: string;
    trips: { tripStatus: string; channelApp: boolean; salesClosedAt: Date | null; liveStatus: string; bookingOpensAt: Date | null; departureTime: Date }[];
  },
  now: Date,
): string | null {
  if (pkg.status === 'DRAFT') return 'الباقة مسودة: انشرها لتظهر في التطبيق';
  if (pkg.status === 'ARCHIVED') return 'الباقة مؤرشفة: أعد نشرها لتظهر في التطبيق';
  if (pkg.trips.length === 0) return 'لم تُسند لها أي رحلة: أسند رحلة ذهاب وعودة';
  const ahead = pkg.trips.filter((trip) => trip.departureTime > now && trip.liveStatus === 'NOT_STARTED' && trip.tripStatus !== 'CANCELLED');
  if (ahead.length === 0) return 'كل رحلاتها انطلقت أو انتهت أو أُلغيت: أسند رحلات قادمة';
  const problemOf = (trip: (typeof ahead)[number]) =>
    trip.tripStatus !== 'PUBLISHED'
      ? 'رحلاتها القادمة غير منشورة (مسودة): انشرها من صفحة الرحلات'
      : !trip.channelApp
        ? 'رحلاتها القادمة غير معروضة في التطبيق: فعّل قناة التطبيق في الرحلة'
        : trip.salesClosedAt
          ? 'أُغلق الحجز في رحلاتها القادمة'
          : trip.bookingOpensAt && trip.bookingOpensAt > now
            ? `يُفتح الحجز في رحلتها القادمة يوم ${riyadhDate(trip.bookingOpensAt)}، وتظهر في التطبيق من وقتها`
            : null;
  if (ahead.some((trip) => problemOf(trip) === null)) return null;
  return problemOf(ahead[0]);
}

const ADMIN_DEPARTURE_SELECT = {
  id: true,
  tripCode: true,
  tripStatus: true,
  departureTime: true,
  arrivalTime: true,
  origin: true,
  destination: true,
} satisfies Prisma.TripSelect;
