import { Injectable, NotFoundException, ConflictException, BadRequestException } from '@nestjs/common';
import { BusStatus, Prisma, SoloTravelerPolicy, VehicleKind } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { AppSettingsService } from '../../common/services/app-settings.service';
import { applyBusServices } from '../../common/utils/bus-services.util';
import { routeKey, syncTripRent } from '../../common/utils/contract-rent.util';
import { BUS_SEAT_COUNT, seatLayoutFor, seatLimitsFor } from '../../common/utils/bus-layout.util';
import { SinglesRange, assertSinglesFitRange, assertValidSinglesRange } from '../../common/utils/singles-seats.util';
import { BusSeatsRow, VehicleType, resolveBusSingles } from '../../common/utils/vehicle-types.util';
import { applySeatLayout } from '../../common/utils/trip-seats.util';
import { PublicService, SERVICE_SELECT } from '../../common/utils/services.util';
import { GALLERY_SELECT, galleryRows } from '../../common/utils/gallery.util';
import { DRIVER_ELIGIBLE } from '../../common/utils/crew-eligibility.util';

type BusRateInput = { origin: string; destination: string; price?: number | null; roundTripPrice?: number | null };

/** A bus's rate rows as saved: each route once, each with a price. */
const rateRows = (rates: BusRateInput[]) => {
  const routes = rates.map((rate) => routeKey(rate.origin, rate.destination));
  if (new Set(routes).size !== routes.length) throw new BadRequestException('يوجد مسار مكرر في أسعار إيجار الباص');
  if (rates.some((rate) => rate.price == null && rate.roundTripPrice == null)) throw new BadRequestException('أدخل سعر الذهاب أو سعر الذهاب والعودة لكل مسار');
  return rates.map((rate) => ({ origin: rate.origin.trim(), destination: rate.destination.trim(), price: rate.price ?? null, roundTripPrice: rate.roundTripPrice ?? null }));
};

/** The rent is for those who manage trips or see the rates; the rest of the buses page does without it. */
export const withoutBusRatesFor = <T extends { rates?: unknown }>(actor: { permissions?: string[] } | undefined, bus: T) =>
  !actor || actor.permissions?.includes('buses.rates') || actor.permissions?.includes('trips.manage') ? bus : { ...bus, rates: undefined };

interface BusInput {
  rates?: BusRateInput[];
  plateNumber?: string;
  model?: string;
  color?: string;
  images?: string[];
  imageUrl?: string;
  company?: string;
  serviceIds?: string[];
  officeId?: string | null;
  status?: BusStatus;
  kind?: VehicleKind;
  seatCount?: number;
  /** null unlinks the vehicle from its type. */
  vehicleTypeId?: string | null;
  /** Both null leave the range to the vehicle's type, or the settings. */
  singlesFromSeat?: number | null;
  singlesToSeat?: number | null;
  soloTravelerPolicy?: SoloTravelerPolicy;
  fixedDriverId?: string | null;
}

const FIXED_DRIVER_SELECT = { select: { id: true, name: true, phone: true } };

/**
 * Makes a driver the fixed one of a bus, or clears the bus's when driverId is null. One driver has one fixed bus at most,
 * so a driver fixed on another bus moves to this one. Only an active driver account can be fixed on a bus.
 */
export async function setFixedDriver(tx: Prisma.TransactionClient, busId: string, driverId: string | null) {
  if (driverId) {
    const driver = await tx.user.findFirst({
      where: { id: driverId, ...DRIVER_ELIGIBLE, blockedAt: null },
      select: { driverProfile: { select: { isActive: true } } },
    });
    if (!driver) throw new BadRequestException('السائق المحدد غير موجود');
    if (driver.driverProfile?.isActive === false) throw new ConflictException('السائق المحدد موقوف');
    await tx.bus.updateMany({ where: { fixedDriverId: driverId, id: { not: busId } }, data: { fixedDriverId: null } });
  }
  await tx.bus.update({ where: { id: busId }, data: { fixedDriverId: driverId } });
}

/**
 * How many a vehicle seats. A bus sent without a count is the standard 49-seat bus, as every bus was before buses had
 * other sizes; a van or minibus always needs its count, and one too big for it is a bus.
 */
function vehicleCapacity(kind: VehicleKind, seatCount: number | undefined) {
  const count = kind === 'BUS' ? seatCount ?? BUS_SEAT_COUNT : seatCount;
  if (!count) throw new BadRequestException('أدخل عدد مقاعد المركبة');
  const limits = seatLimitsFor(kind);
  if (count < limits.min || count > limits.max) {
    throw new BadRequestException(
      kind === 'BUS'
        ? `مقاعد الباص من ${limits.min} إلى ${limits.max}، وللأقل اختر فان أو باص صغير`
        : `مقاعد الفان والباص الصغير من ${limits.min} إلى ${limits.max}، وللأكثر اختر باص`,
    );
  }
  return count;
}

const OFFICE_SELECT = { select: { id: true, name: true } };
const SERVICES_SELECT = SERVICE_SELECT;

/**
 * The gallery a save asks for, or undefined to leave it alone. An admin panel from before galleries sends its one photo
 * as imageUrl, which then stands for the whole gallery, as it did then.
 */
const galleryOf = (dto: BusInput) => {
  if (dto.images) return dto.images;
  if (dto.imageUrl === undefined) return undefined;
  const url = dto.imageUrl.trim();
  return url ? [url] : [];
};

const withServices = <T extends { services: { service: PublicService }[] }>(bus: T) => ({
  ...bus,
  services: bus.services.map((row) => row.service),
});

/** Who is on the road right now and what is still to come, for a bus or a driver. */
export const splitOpenTrips = <T extends { tripCode: string; departureTime: Date; tripStatus: string }>(trips: T[], now = new Date()) => {
  const sorted = [...trips].sort((a, b) => a.departureTime.getTime() - b.departureTime.getTime());
  const current = sorted.find((trip) => trip.tripStatus === 'PUBLISHED' && trip.departureTime <= now);
  return {
    currentTrip: current?.tripCode ?? null,
    upcomingTrips: sorted.filter((trip) => trip !== current && trip.departureTime > now).map((trip) => trip.tripCode),
  };
};

/** A vehicle's own singles range: both ends, or neither so it follows its type. */
function ownRange(from: number | null | undefined, to: number | null | undefined, seatCount: number): SinglesRange | null {
  if (from == null && to == null) return null;
  if (from == null || to == null) throw new BadRequestException('أدخل بداية مقاعد الأفراد ونهايتها، أو اتركهما فارغين ليتبعا نوع المركبة');
  const range = { from, to };
  assertValidSinglesRange(range, seatCount);
  return range;
}

export const openTripsWhere = (now = new Date()): Prisma.TripWhereInput => ({ tripStatus: { in: ['DRAFT', 'PUBLISHED'] }, arrivalTime: { gt: now } });

@Injectable()
export class BusesService {
  constructor(private prisma: PrismaService, private appSettings: AppSettingsService) {}

  /** The seat rules each vehicle ends up with, and the type it is linked to, for the list and the form. */
  private async withSeatRules<T extends BusSeatsRow>(buses: T[]) {
    const [types, settings] = await Promise.all([this.appSettings.vehicleTypes(), this.appSettings.defaultSinglesRange()]);
    return buses.map((bus) => {
      const { range, source } = resolveBusSingles(bus, types, settings);
      const type = bus.vehicleTypeId ? types.find((row) => row.id === bus.vehicleTypeId) : undefined;
      return {
        ...bus,
        singles: range,
        singlesSource: source,
        vehicleType: type ? { id: type.id, name: type.name, singlesOverflowPercent: type.singlesOverflowPercent ?? null } : null,
      };
    });
  }

  /** The type a save links to: kind and seats come from it, and a vehicle whose seats differ cannot take it. */
  private async linkedType(id: string): Promise<VehicleType> {
    const type = (await this.appSettings.vehicleTypes()).find((row) => row.id === id);
    if (!type) throw new BadRequestException('نوع المركبة غير موجود في الإعدادات');
    return type;
  }

  async getAllBuses(actor?: { permissions?: string[] }) {
    const buses = await this.prisma.bus.findMany({
      include: {
        rates: { orderBy: { origin: 'asc' } },
        office: OFFICE_SELECT,
        services: SERVICES_SELECT,
        images: GALLERY_SELECT,
        fixedDriver: FIXED_DRIVER_SELECT,
        trips: { where: openTripsWhere(), select: { tripCode: true, departureTime: true, tripStatus: true } },
        _count: { select: { trips: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    return this.withSeatRules(buses.map(({ trips, _count, ...bus }) => withoutBusRatesFor(actor, { ...withServices(bus), tripCount: _count.trips, ...splitOpenTrips(trips) })));
  }

  async getBusById(id: string) {
    const bus = await this.prisma.bus.findUnique({
      where: { id },
      include: {
        office: OFFICE_SELECT,
        services: SERVICES_SELECT,
        images: GALLERY_SELECT,
        fixedDriver: FIXED_DRIVER_SELECT,
        rates: { orderBy: { origin: 'asc' } },
        trips: { select: { id: true, tripCode: true, departureTime: true, tripStatus: true } },
      },
    });
    if (!bus) throw new NotFoundException('Bus not found');
    return (await this.withSeatRules([withServices(bus)]))[0];
  }

  /** The office's name replaces the free-text company, so the two can never disagree. */
  private async companyOf(officeId: string) {
    const office = await this.prisma.busOffice.findUnique({ where: { id: officeId } });
    if (!office) throw new BadRequestException('مكتب الباصات غير موجود');
    if (!office.isActive) throw new ConflictException('مكتب الباصات موقوف');
    return office.name;
  }

  async createBus(dto: BusInput & { plateNumber: string; model: string }) {
    const existing = await this.prisma.bus.findUnique({
      where: { plateNumber: dto.plateNumber },
    });
    if (existing) {
      throw new ConflictException(`Bus with plate number ${dto.plateNumber} already exists`);
    }

    const type = dto.vehicleTypeId ? await this.linkedType(dto.vehicleTypeId) : null;
    const kind = type?.kind ?? dto.kind ?? 'BUS';
    const seatCount = type ? type.seatCount : vehicleCapacity(kind, dto.seatCount);
    // Left empty, the vehicle follows its type's range, or the settings' drawn to its size.
    const singles = ownRange(dto.singlesFromSeat, dto.singlesToSeat, seatCount);
    const serviceIds = await this.knownServices(dto.serviceIds);
    const gallery = galleryOf(dto) ?? [];
    const company = dto.officeId ? await this.companyOf(dto.officeId) : dto.company || 'دروب الهجرة للنقل';
    const rates = dto.rates ? rateRows(dto.rates) : [];
    return this.prisma.$transaction(async (tx) => {
      const bus = await tx.bus.create({
        data: {
          kind,
          seatCount,
          vehicleTypeId: type?.id ?? null,
          singlesFromSeat: singles?.from ?? null,
          singlesToSeat: singles?.to ?? null,
          soloTravelerPolicy: dto.soloTravelerPolicy,
          plateNumber: dto.plateNumber,
          model: dto.model,
          color: dto.color || 'أبيض',
          // The cover is kept on the bus too, for copies of the app that read only it.
          imageUrl: gallery[0] ?? null,
          company,
          officeId: dto.officeId || null,
          status: dto.status ?? 'ACTIVE',
          services: serviceIds?.length ? { create: serviceIds.map((serviceId) => ({ serviceId })) } : undefined,
          images: gallery.length ? { create: galleryRows(gallery) } : undefined,
          rates: rates.length ? { create: rates } : undefined,
        },
        select: { id: true },
      });
      if (dto.fixedDriverId) await setFixedDriver(tx, bus.id, dto.fixedDriverId);
      const created = await tx.bus.findUniqueOrThrow({
        where: { id: bus.id },
        include: { services: SERVICES_SELECT, images: GALLERY_SELECT, fixedDriver: FIXED_DRIVER_SELECT },
      });
      return withServices(created);
    });
  }

  private async knownServices(serviceIds?: string[]) {
    if (!serviceIds) return undefined;
    const unique = [...new Set(serviceIds)];
    const found = await this.prisma.service.count({ where: { id: { in: unique } } });
    if (found !== unique.length) throw new BadRequestException('إحدى الخدمات غير موجودة');
    return unique;
  }

  async updateBus(id: string, dto: BusInput) {
    const bus = await this.getBusById(id);
    const vehicleTypeId = dto.vehicleTypeId === undefined ? bus.vehicleTypeId : dto.vehicleTypeId || null;
    const type = vehicleTypeId ? await this.linkedType(vehicleTypeId) : null;
    let kind = dto.kind ?? bus.kind;
    let seatCount = vehicleCapacity(kind, dto.seatCount ?? (kind === bus.kind ? bus.seatCount : undefined));
    if (type) {
      // Kind and seats follow the type; asking for other seats while keeping it is a mistake, not a choice.
      if (dto.vehicleTypeId === undefined && (kind !== type.kind || seatCount !== type.seatCount)) {
        throw new BadRequestException(`المركبة من نوع «${type.name}» (${type.seatCount} مقعدًا): غيّر النوع أو احذفه لتغيير المقاعد`);
      }
      kind = type.kind;
      seatCount = type.seatCount;
    }
    const capacityChanges = kind !== bus.kind || seatCount !== bus.seatCount;
    const keepsOwn = dto.singlesFromSeat === undefined && dto.singlesToSeat === undefined;
    const singles = keepsOwn
      ? bus.singlesFromSeat != null && bus.singlesToSeat != null
        ? ownRange(bus.singlesFromSeat, bus.singlesToSeat, seatCount)
        : null
      : ownRange(dto.singlesFromSeat, dto.singlesToSeat, seatCount);
    const before = bus.singles;
    const after = (
      await this.appSettings.busSingles({ seatCount, vehicleTypeId: type?.id ?? null, singlesFromSeat: singles?.from ?? null, singlesToSeat: singles?.to ?? null })
    ).range;
    if (after.from !== before.from || after.to !== before.to) {
      await assertSinglesFitRange(this.prisma, { busId: id, ...openTripsWhere() }, after);
    }
    const officeId = dto.officeId === undefined ? undefined : dto.officeId || null;
    const officeChanges = officeId !== undefined && officeId !== bus.officeId;
    // Statements are built from a bus's current office, so moving it would rewrite what another office was owed.
    if (officeChanges && bus.officeId && bus.trips.some((trip) => trip.tripStatus !== 'CANCELLED')) {
      throw new ConflictException('لا يمكن نقل باص له رحلات إلى مالك آخر لأن ذلك يغيّر كشوف الحساب السابقة');
    }
    const company = !officeChanges
      ? (bus.officeId ? undefined : dto.company)
      : officeId
        ? await this.companyOf(officeId)
        : dto.company || 'دروب الهجرة للنقل';
    const serviceIds = await this.knownServices(dto.serviceIds);
    const gallery = galleryOf(dto);
    const rates = dto.rates ? rateRows(dto.rates) : undefined;
    return this.prisma.$transaction(async (tx) => {
      if (rates) {
        await tx.busRate.deleteMany({ where: { busId: id } });
        if (rates.length) await tx.busRate.createMany({ data: rates.map((rate) => ({ ...rate, busId: id })) });
      }
      if (gallery) {
        await tx.busImage.deleteMany({ where: { busId: id } });
        await tx.busImage.createMany({ data: galleryRows(gallery).map((row) => ({ ...row, busId: id })) });
      }
      if (serviceIds) {
        await tx.busService.deleteMany({ where: { busId: id } });
        await tx.busService.createMany({ data: serviceIds.map((serviceId) => ({ busId: id, serviceId })) });
        // Passengers still choosing a trip see what the bus offers now; finished trips keep their record.
        const openTrips = await tx.trip.findMany({ where: { busId: id, ...openTripsWhere() }, select: { id: true } });
        for (const trip of openTrips) await applyBusServices(tx, trip.id, id);
      }
      if (capacityChanges) {
        // Trips still to run take the new seats; one with a passenger on a seat that goes away stops the change.
        const layout = seatLayoutFor({ kind, seatCount });
        const openTrips = await tx.trip.findMany({ where: { busId: id, ...openTripsWhere() }, select: { id: true } });
        for (const trip of openTrips) await applySeatLayout(tx, trip.id, layout);
      }
      const updated = await tx.bus.update({
        where: { id },
        data: {
          kind,
          seatCount,
          plateNumber: dto.plateNumber,
          model: dto.model,
          color: dto.color,
          imageUrl: gallery ? gallery[0] ?? null : undefined,
          company,
          officeId,
          status: dto.status,
          vehicleTypeId: type?.id ?? null,
          singlesFromSeat: singles?.from ?? null,
          singlesToSeat: singles?.to ?? null,
          soloTravelerPolicy: dto.soloTravelerPolicy,
        },
        select: { id: true },
      });
      if (dto.fixedDriverId !== undefined) await setFixedDriver(tx, updated.id, dto.fixedDriverId || null);
      // Its trips still on the settings price, and not yet closed, follow the new rates (or the new office's table).
      if (rates || officeChanges) await syncTripRent(tx, { busId: id });
      const saved = await tx.bus.findUniqueOrThrow({
        where: { id },
        include: { services: SERVICES_SELECT, images: GALLERY_SELECT, fixedDriver: FIXED_DRIVER_SELECT },
      });
      return withServices(saved);
    }, { maxWait: 10_000, timeout: 30_000 });
  }

  async deleteBus(id: string) {
    const bus = await this.getBusById(id);
    if (bus.trips.length > 0) {
      throw new ConflictException('لا يمكن حذف حافلة مرتبطة برحلات، يمكنك تغيير حالتها إلى غير نشطة');
    }
    await this.prisma.bus.delete({ where: { id } });
    return { success: true };
  }
}
