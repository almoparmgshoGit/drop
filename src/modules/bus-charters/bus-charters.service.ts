import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppSettingsService } from '../../common/services/app-settings.service';
import { InvoiceLedgerService } from '../../common/services/invoice-ledger.service';
import { PrismaService } from '../../common/services/prisma.service';
import { branchFilter, branchLimitOf, scopedBranchIds } from '../../common/utils/branch-scope.util';
import { outboundShare, quoteFrom, returnShare } from '../../common/utils/contract-rent.util';
import { DRIVER_ELIGIBLE } from '../../common/utils/crew-eligibility.util';
import { charterOverlapWhere, scheduleOverlapWhere } from '../../common/utils/schedule-conflict.util';
import { riyadhDate, riyadhDaysRange } from '../../common/utils/time.util';
import { typeOfBus } from '../../common/utils/vehicle-types.util';
import { CashActor, CashService } from '../cash/cash.service';
import { assertPeriodOpen } from '../closings/period-lock';
import { CompaniesService } from '../finance-vouchers/companies.service';
import { VoucherFormDto } from '../finance-vouchers/finance-vouchers.dto';
import { FinanceVouchersService } from '../finance-vouchers/finance-vouchers.service';
import { Db, halalas, nextCode, sar, STANDING } from '../finance-vouchers/vouchers.util';
import {
  CancelCharterDto,
  CharterAvailabilityQuery,
  CharterFormDto,
  CharterPaymentDto,
  ChartersQuery,
  CollectCharterDto,
  CreateCharterDto,
  MAX_CHARTER_DAYS,
  UpdateCharterDto,
} from './bus-charters.dto';
import { hotelRate, ROOM_TYPE_LABELS, roomLineCost, roomLineSale, roomUnitLabel } from './charter-rooms.util';

const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_PAGE_SIZE = 25;

/** The permissions of the section; whichever is held «مدينته» opens every branch of the employee's cities. */
export const CHARTER_KEYS = ['charters.view', 'charters.create', 'charters.costs', 'charters.cancel'];

const METHOD_LABELS = { CASH: 'نقدًا', NETWORK: 'شبكة', TRANSFER: 'تحويل بنكي', SALARY_DEDUCTION: 'خصم من الراتب', ONLINE: 'دفع إلكتروني' } as const;
export const CHARTER_STATE_LABELS = { UPCOMING: 'لم يبدأ', ACTIVE: 'جارٍ الآن', ENDED: 'منتهٍ', CANCELLED: 'ملغى' } as const;
type CharterState = keyof typeof CHARTER_STATE_LABELS;

const dayOf = (date: Date) => date.toISOString().slice(0, 10);
const dateOnly = (day: string) => new Date(`${day}T00:00:00Z`);
const today = () => riyadhDate(new Date());
const money = (value: Prisma.Decimal | number | null | undefined) => Number(value ?? 0);
/** The days a charter holds its buses, both ends included. */
const daysBetween = (from: string, to: string) => Math.round((dateOnly(to).getTime() - dateOnly(from).getTime()) / DAY_MS) + 1;
const can = (actor: CashActor, key: string) => actor.permissions.includes(key);
/** The owner: the owner's account, or whoever holds the owner's confirmations. */
const isOwner = (actor: CashActor) => actor.role === 'ADMIN' || (actor.allPermissions ?? actor.permissions).includes('owner.confirm');
const OWNER_CASH_ONLY = 'حجز الإدارة العامة يستلم نقدًا المالك فقط؛ اختر شبكة أو تحويل، أو اختر الفرع';

const BUS_DETAIL_SELECT = {
  id: true,
  plateNumber: true,
  model: true,
  color: true,
  company: true,
  kind: true,
  seatCount: true,
  status: true,
  imageUrl: true,
  vehicleTypeId: true,
  officeId: true,
  office: { select: { id: true, name: true, phone: true, rates: true } },
  rates: true,
  fixedDriver: { select: { id: true, name: true, phone: true } },
  services: { select: { service: { select: { id: true, name: true, icon: true } } } },
  gpsDevice: { select: { busId: true } },
} satisfies Prisma.BusSelect;

const CHARTER_INCLUDE = {
  company: { select: { id: true, name: true, phone: true, vatNumber: true, crNumber: true, contactName: true } },
  branch: { select: { id: true, name: true, cityId: true } },
  invoice: { select: { id: true, code: true, total: true, subtotal: true, vat: true, voidedAt: true, issueDate: true } },
  buses: {
    orderBy: { plateNumber: 'asc' as const },
    include: {
      bus: { select: { id: true, plateNumber: true, model: true, color: true, kind: true, seatCount: true, imageUrl: true, office: { select: { id: true, name: true, phone: true } } } },
      driver: { select: { id: true, name: true, phone: true } },
    },
  },
  rooms: { orderBy: [{ hotelName: 'asc' as const }, { type: 'asc' as const }] },
} satisfies Prisma.BusCharterInclude;
type CharterRow = Prisma.BusCharterGetPayload<{ include: typeof CHARTER_INCLUDE }>;

type PaidFigures = { received: number; refunded: number };

/**
 * حجز باصات: a client company hires one or more whole buses for some days. The section picks only buses free on every
 * one of those days (no trip, no other charter), takes each bus's rent from its settings (way there + way back, editable,
 * internal only), sells it at the price typed, bills the company an INV-B invoice for the sale and takes its payments as
 * receipt vouchers (سند قبض) on that invoice, so the company's statement, the vouchers register, the boxes and the branch
 * statements all carry it. A cancel voids the invoice and, when money is kept, bills the kept amount as the fee.
 */
@Injectable()
export class BusChartersService {
  constructor(
    private prisma: PrismaService,
    private settings: AppSettingsService,
    private ledger: InvoiceLedgerService,
    private cash: CashService,
    private vouchers: FinanceVouchersService,
    private companies: CompaniesService,
  ) {}

  // ---------------------------------------------------------------- reach

  /** The charters an employee reaches: their branch's, their cities' with a charter permission «مدينته», or all. */
  private async reach(actor: CashActor) {
    const limit = await branchLimitOf(this.prisma, actor, CHARTER_KEYS);
    return { limit, where: branchFilter(limit) as Prisma.BusCharterWhereInput };
  }

  private async assertReach(actor: CashActor, charter: { branchId: string | null }) {
    const { limit } = await this.reach(actor);
    if (limit.all) return;
    if (charter.branchId ? limit.branchIds.includes(charter.branchId) : limit.branchId === null) return;
    throw new ForbiddenException('حجز الباصات هذا يخص فرعًا آخر');
  }

  /** The branch a new charter is sold from: the one chosen (in reach), else the employee's own; the head office for whoever sees all. */
  private async sellingBranch(actor: CashActor, requested?: string) {
    const { limit } = await this.reach(actor);
    if (requested) {
      if (!limit.all && requested !== limit.branchId && !limit.branchIds.includes(requested)) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
      const branch = await this.prisma.branch.findUnique({ where: { id: requested }, select: { isActive: true } });
      if (!branch) throw new NotFoundException('الفرع غير موجود');
      if (!branch.isActive) throw new ConflictException('هذا الفرع موقوف');
      return requested;
    }
    const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { branchId: true } });
    if (me?.branchId) return me.branchId;
    if (limit.all) return null;
    throw new BadRequestException('حسابك غير مرتبط بفرع، اختر الفرع الذي يُسجل منه الحجز');
  }

  // ---------------------------------------------------------------- the form

  /** What the booking form needs: vehicle types, companies, branches, drivers, the VAT rate and what the employee may do. */
  async options(actor: CashActor) {
    const { limit } = await this.reach(actor);
    const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { branchId: true } });
    const seesCosts = can(actor, 'charters.costs');
    const [types, companies, branches, drivers, vatRate, ownDrawer, hotels] = await Promise.all([
      this.settings.vehicleTypes(),
      this.prisma.clientCompany.findMany({ where: { isActive: true }, orderBy: { name: 'asc' }, select: { id: true, name: true, phone: true, vatNumber: true, crNumber: true, contactName: true } }),
      this.prisma.branch.findMany({
        where: { isActive: true, ...(!limit.all && { id: { in: limit.branchIds.length ? limit.branchIds : [limit.branchId ?? '__none__'] } }) },
        orderBy: { name: 'asc' },
        select: { id: true, name: true },
      }),
      this.prisma.user.findMany({ where: { ...DRIVER_ELIGIBLE, blockedAt: null }, orderBy: { name: 'asc' }, take: 1000, select: { id: true, name: true, phone: true } }),
      this.ledger.vatRate(this.prisma),
      this.cash.ownDrawerToday(actor.userId),
      this.prisma.hotel.findMany({
        where: { isActive: true },
        orderBy: [{ city: 'asc' }, { name: 'asc' }],
        select: { id: true, name: true, city: true, stars: true, rateUnit: true, offersSharedRoom: true, offersPrivateRoom: true, nightlyRate: true, privateNightlyRate: true },
      }),
    ]);
    return {
      vehicleTypes: types.map((type) => ({ id: type.id, name: type.name, kind: type.kind, seatCount: type.seatCount })),
      companies,
      branches,
      ownBranchId: me?.branchId ?? null,
      headOffice: limit.all,
      drivers: drivers.map((driver) => ({ id: driver.id, name: driver.name ?? driver.phone, phone: driver.phone })),
      vatRate,
      maxDays: MAX_CHARTER_DAYS,
      /** The hotels rooms may be asked from; their prices only for whoever sees costs. */
      hotels: hotels.map((hotel) => ({
        id: hotel.id,
        name: hotel.name,
        city: hotel.city,
        stars: hotel.stars,
        rateUnit: hotel.rateUnit,
        offersShared: hotel.offersSharedRoom,
        offersPrivate: hotel.offersPrivateRoom,
        ...(seesCosts && { sharedRate: hotelRate(hotel, 'SHARED'), privateRate: hotelRate(hotel, 'PRIVATE') }),
      })),
      /** Cash taken goes into this employee's own cashier box (else the branch's main box), as every receipt voucher's. */
      ownDrawer,
      /** The owner without a cashier box of their own: cash they take is theirs in hand (a receipt voucher, no box). */
      ownerCash: isOwner(actor) && !ownDrawer,
      canSeeCosts: seesCosts,
      canTakePayment: can(actor, 'collections.collect'),
      canCancel: can(actor, 'charters.cancel'),
      canCreate: can(actor, 'charters.create'),
    };
  }

  /** The two calendar days checked and how many days they hold, both included. */
  private period(from: string, to: string) {
    if (to < from) throw new BadRequestException('تاريخ النهاية قبل تاريخ البداية');
    const days = daysBetween(from, to);
    if (days > MAX_CHARTER_DAYS) throw new BadRequestException(`الحد الأقصى ${MAX_CHARTER_DAYS} يومًا في الحجز الواحد`);
    const range = riyadhDaysRange(from, to);
    if (!range) throw new BadRequestException('التاريخ غير صحيح');
    return { days, start: range.gte, end: range.lt };
  }

  /** What holds each of these buses on those days: a trip, or another company's charter. */
  private async busyOf(db: Db, busIds: string[] | undefined, from: string, to: string, exceptCharterId?: string) {
    const { start, end } = this.period(from, to);
    const [trips, charters] = await Promise.all([
      db.trip.findMany({
        where: { ...scheduleOverlapWhere(start, end), busId: busIds ? { in: busIds } : { not: null } },
        orderBy: { departureTime: 'asc' },
        select: { busId: true, tripCode: true, departureTime: true, arrivalTime: true, origin: true, destination: true },
      }),
      db.busCharterBus.findMany({
        where: { ...charterOverlapWhere(start, end, exceptCharterId), ...(busIds && { busId: { in: busIds } }) },
        select: { busId: true, charter: { select: { code: true, startDate: true, endDate: true, company: { select: { name: true } } } } },
      }),
    ]);
    const busy = new Map<string, { kind: 'TRIP' | 'CHARTER'; code: string; label: string; from: string; to: string }[]>();
    const add = (busId: string, row: { kind: 'TRIP' | 'CHARTER'; code: string; label: string; from: string; to: string }) => busy.set(busId, [...(busy.get(busId) ?? []), row]);
    for (const trip of trips) add(trip.busId!, { kind: 'TRIP', code: trip.tripCode, label: `${trip.origin} ← ${trip.destination}`, from: riyadhDate(trip.departureTime), to: riyadhDate(trip.arrivalTime) });
    for (const row of charters) add(row.busId, { kind: 'CHARTER', code: row.charter.code, label: row.charter.company.name, from: dayOf(row.charter.startDate), to: dayOf(row.charter.endDate) });
    return busy;
  }

  /** The rent a bus's settings give for the route: the round-trip price split in two, or the one-way price each way. */
  private defaultRent(bus: { rates: { origin: string; destination: string; price: Prisma.Decimal | null; roundTripPrice: Prisma.Decimal | null }[]; office: { rates: { origin: string; destination: string; price: Prisma.Decimal }[] } | null }, origin?: string, destination?: string) {
    if (!origin || !destination) return { outbound: null, return: null, source: null };
    const quote = quoteFrom(bus.rates, bus.office?.rates ?? [], origin, destination);
    if (quote.roundTrip) return { outbound: Number(outboundShare(quote.roundTrip)), return: Number(returnShare(quote.roundTrip)), source: quote.source };
    if (quote.oneWay) return { outbound: Number(quote.oneWay), return: Number(quote.oneWay), source: quote.source };
    return { outbound: null, return: null, source: null };
  }

  /**
   * The buses of a type free on every day from..to, with their stored details (and, for whoever sees costs, the rent for
   * the route), and the same type's buses that are taken, with what takes them.
   */
  async availability(actor: CashActor, query: CharterAvailabilityQuery) {
    const { days } = this.period(query.from, query.to);
    const types = await this.settings.vehicleTypes();
    const buses = await this.prisma.bus.findMany({
      where: { status: 'ACTIVE', ...(query.vehicleTypeId && { vehicleTypeId: query.vehicleTypeId }) },
      orderBy: { plateNumber: 'asc' },
      select: BUS_DETAIL_SELECT,
    });
    const busy = await this.busyOf(this.prisma, buses.map((bus) => bus.id), query.from, query.to, query.exceptCharterId);
    const seesCosts = can(actor, 'charters.costs');
    const shape = (bus: (typeof buses)[number]) => {
      const type = typeOfBus(bus, types);
      return {
        id: bus.id,
        plateNumber: bus.plateNumber,
        model: bus.model,
        color: bus.color,
        kind: bus.kind,
        seatCount: bus.seatCount,
        imageUrl: bus.imageUrl,
        vehicleTypeId: bus.vehicleTypeId,
        vehicleTypeName: type?.name ?? null,
        owner: bus.office?.name ?? bus.company,
        office: bus.office ? { id: bus.office.id, name: bus.office.name, phone: bus.office.phone } : null,
        fixedDriver: bus.fixedDriver ? { id: bus.fixedDriver.id, name: bus.fixedDriver.name ?? bus.fixedDriver.phone, phone: bus.fixedDriver.phone } : null,
        services: bus.services.map((row) => row.service),
        hasGps: !!bus.gpsDevice,
        ...(seesCosts && { rent: this.defaultRent(bus, query.origin, query.destination) }),
      };
    };
    return {
      days,
      free: buses.filter((bus) => !busy.has(bus.id)).map(shape),
      taken: buses.filter((bus) => busy.has(bus.id)).map((bus) => ({ ...shape(bus), busyWith: busy.get(bus.id)! })),
    };
  }

  // ---------------------------------------------------------------- saving

  /**
   * Checks the form and works out the buses' figures: each bus free and active, its rent (typed by whoever sees costs,
   * otherwise the settings' or what it had), the sale, VAT and total, and the invoice lines. Runs inside the transaction
   * that saves, with the buses locked, so two charters can never take the same bus.
   */
  private async build(tx: Db, actor: CashActor, dto: CharterFormDto, existing?: CharterRow) {
    const { days } = this.period(dto.startDate, dto.endDate);
    const busIds = dto.buses.map((row) => row.busId);
    if (new Set(busIds).size !== busIds.length) throw new BadRequestException('الباص نفسه مكرر في الحجز');
    const drivers = dto.buses.map((row) => row.driverId).filter((id): id is string => !!id);
    if (new Set(drivers).size !== drivers.length) throw new BadRequestException('السائق نفسه على أكثر من باص');

    // One charter at a time takes these buses (the same lock order everywhere: by id).
    for (const id of [...busIds].sort()) await tx.$queryRaw`SELECT "id" FROM "Bus" WHERE "id" = ${id} FOR UPDATE`;
    const buses = await tx.bus.findMany({ where: { id: { in: busIds } }, select: BUS_DETAIL_SELECT });
    if (buses.length !== busIds.length) throw new BadRequestException('أحد الباصات غير موجود');
    const kept = new Set(existing?.buses.map((row) => row.busId) ?? []);
    for (const bus of buses) if (bus.status !== 'ACTIVE' && !kept.has(bus.id)) throw new ConflictException(`الباص ${bus.plateNumber} غير متاح للتشغيل`);
    const busy = await this.busyOf(tx, busIds, dto.startDate, dto.endDate, existing?.id);
    for (const bus of buses) {
      const clash = busy.get(bus.id)?.[0];
      if (clash) throw new ConflictException(`الباص ${bus.plateNumber} مشغول في هذه الأيام: ${clash.kind === 'TRIP' ? 'رحلة' : 'حجز'} ${clash.code} (${clash.label})`);
    }
    if (drivers.length) {
      const found = await tx.user.count({ where: { id: { in: drivers }, ...DRIVER_ELIGIBLE } });
      if (found !== drivers.length) throw new BadRequestException('أحد السائقين غير موجود');
      const { start, end } = this.period(dto.startDate, dto.endDate);
      const driving = await tx.trip.findFirst({ where: { ...scheduleOverlapWhere(start, end), drivers: { some: { userId: { in: drivers } } } }, select: { tripCode: true } });
      if (driving) throw new ConflictException(`أحد السائقين على رحلة في هذه الأيام (${driving.tripCode})`);
      const chartered = await tx.busCharterBus.findFirst({ where: { ...charterOverlapWhere(start, end, existing?.id), driverId: { in: drivers } }, select: { charter: { select: { code: true } } } });
      if (chartered) throw new ConflictException(`أحد السائقين على حجز باصات آخر في هذه الأيام (${chartered.charter.code})`);
    }

    const types = await this.settings.vehicleTypes();
    const seesCosts = can(actor, 'charters.costs');
    const rows = dto.buses.map((row) => {
      const bus = buses.find((one) => one.id === row.busId)!;
      const before = existing?.buses.find((one) => one.busId === row.busId);
      const settings = this.defaultRent(bus, dto.origin, dto.destination);
      // Whoever does not see costs cannot set them: a bus kept keeps its rent, a new one takes its settings'.
      const pick = (typed: number | undefined, had: Prisma.Decimal | undefined, fromSettings: number | null) =>
        seesCosts && typed !== undefined ? typed : had !== undefined ? Number(had) : (fromSettings ?? 0);
      const type = typeOfBus(bus, types);
      return {
        bus,
        typeName: type?.name ?? null,
        data: {
          busId: bus.id,
          plateNumber: bus.plateNumber,
          vehicleTypeId: bus.vehicleTypeId,
          officeId: bus.officeId,
          driverId: row.driverId ?? null,
          outboundCost: pick(row.outboundCost, before?.outboundCost, settings.outbound),
          returnCost: pick(row.returnCost, before?.returnCost, settings.return),
          salePrice: row.salePrice,
          notes: row.notes ?? null,
        },
      };
    });
    const roomRows = await this.roomsOf(tx, seesCosts, dto, existing);
    const subtotal = rows.reduce((sum, row) => sum + halalas(row.data.salePrice), 0) + roomRows.reduce((sum, row) => sum + roomLineSale(row), 0);
    const cost = rows.reduce((sum, row) => sum + halalas(row.data.outboundCost) + halalas(row.data.returnCost), 0) + roomRows.reduce((sum, row) => sum + roomLineCost(row), 0);
    const vatRate = dto.withVat === false ? 0 : await this.ledger.vatRate(tx);
    const vat = Math.round((subtotal * vatRate) / 100);
    const route = dto.origin && dto.destination ? ` · ${dto.origin} ← ${dto.destination}` : '';
    const lines: { description: string; quantity: number; unitPrice: number }[] = rows.map((row) => ({
      description: `استئجار باص كامل ${row.typeName ?? row.bus.model} لوحة ${row.bus.plateNumber} · ${days} يوم من ${dto.startDate} إلى ${dto.endDate}${route}`.slice(0, 200),
      quantity: 1,
      unitPrice: row.data.salePrice,
    }));
    // A line per hotel and room type, at the sale price: the units times the nights, each at the sale per unit and night.
    for (const row of roomRows) {
      lines.push({
        description: `سكن ${row.hotelName} (${row.city}) · ${row.quantity} ${roomUnitLabel(row.rateUnit, row.type)} × ${row.nights} ليلة من ${dto.startDate}`.slice(0, 200),
        quantity: row.quantity * row.nights,
        unitPrice: row.unitSale,
      });
    }
    return { days, rows, roomRows, subtotal, vat, vatRate, total: subtotal + vat, cost, lines };
  }

  /**
   * The rooms of the form, checked against their hotels (active, offering the type): the cost per unit and night typed by
   * whoever sees costs, otherwise what the same hotel and type had, otherwise the hotel's price for the type.
   */
  private async roomsOf(tx: Db, seesCosts: boolean, dto: CharterFormDto, existing?: CharterRow) {
    const lines = dto.rooms ?? [];
    if (!lines.length) return [];
    const keys = lines.map((row) => `${row.hotelId}:${row.type}`);
    if (new Set(keys).size !== keys.length) throw new BadRequestException('الفندق ونوع الغرفة مكرران في الحجز، اجمعهما في سطر واحد');
    const hotels = await tx.hotel.findMany({
      where: { id: { in: [...new Set(lines.map((row) => row.hotelId))] } },
      select: { id: true, name: true, city: true, isActive: true, rateUnit: true, offersSharedRoom: true, offersPrivateRoom: true, nightlyRate: true, privateNightlyRate: true },
    });
    return lines.map((row) => {
      const hotel = hotels.find((one) => one.id === row.hotelId);
      if (!hotel) throw new BadRequestException('أحد الفنادق غير موجود');
      const before = existing?.rooms.find((one) => one.hotelId === row.hotelId && one.type === row.type);
      if (!hotel.isActive && !before) throw new ConflictException(`الفندق ${hotel.name} موقوف`);
      if (!before && (row.type === 'PRIVATE' ? !hotel.offersPrivateRoom : !hotel.offersSharedRoom)) throw new BadRequestException(`الفندق ${hotel.name} لا يقدم ${ROOM_TYPE_LABELS[row.type]}`);
      const unitCost = seesCosts && row.unitCost !== undefined ? row.unitCost : before ? Number(before.unitCost) : hotelRate(hotel, row.type);
      return {
        hotelId: hotel.id,
        hotelName: hotel.name,
        city: hotel.city,
        type: row.type,
        // A line kept keeps how it was billed, so a later change of the hotel's contract leaves it alone.
        rateUnit: before?.rateUnit ?? hotel.rateUnit,
        quantity: row.quantity,
        nights: row.nights,
        unitCost,
        unitSale: row.unitSale,
        notes: row.notes ?? null,
      };
    });
  }

  /** The company of the form: one of the registry, or a new one added to it. */
  private async companyOf(tx: Db, actor: CashActor, dto: CharterFormDto) {
    if (dto.companyId) {
      const company = await tx.clientCompany.findUnique({ where: { id: dto.companyId } });
      if (!company) throw new BadRequestException('الشركة غير موجودة');
      if (!company.isActive) throw new BadRequestException('هذه الشركة موقوفة');
      return company;
    }
    if (!dto.newCompany) throw new BadRequestException('اختر الشركة أو اكتب اسمها');
    const name = dto.newCompany.name.trim();
    // A name already in the registry is that company, not a second copy of it.
    const same = await tx.clientCompany.findFirst({ where: { name: { equals: name, mode: 'insensitive' } } });
    if (same) {
      if (!same.isActive) throw new BadRequestException('هذه الشركة موقوفة');
      return same;
    }
    return tx.clientCompany.create({
      data: { ...dto.newCompany, name, notes: 'أضيفت من حجز الباصات', createdById: actor.userId, createdByName: actor.name ?? null },
    });
  }

  /** Issues the INV-B invoice for the charter (or its fee), copying the company as it stands. */
  private async issueInvoice(
    tx: Db,
    actor: CashActor,
    input: { company: { id: string; name: string; vatNumber: string | null; crNumber: string | null; city: string | null; address: string | null; phone: string | null }; branchId: string | null; charterId?: string; code: string; description: string; lines: { description: string; quantity: number; unitPrice: number }[]; subtotal: number; vatRate: number; vat: number; notes?: string | null },
  ) {
    const day = today();
    return tx.companyInvoice.create({
      data: {
        code: await nextCode(tx, 'INV-B', day),
        companyId: input.company.id,
        branchId: input.branchId,
        charterId: input.charterId ?? null,
        issueDate: dateOnly(day),
        description: input.description.slice(0, 200),
        lines: input.lines as unknown as Prisma.InputJsonValue,
        subtotal: sar(input.subtotal),
        vatRate: input.vatRate,
        vat: sar(input.vat),
        total: sar(input.subtotal + input.vat),
        notes: input.notes ?? `حجز باصات ${input.code}`,
        buyer: { name: input.company.name, vatNumber: input.company.vatNumber, crNumber: input.company.crNumber, city: input.company.city, address: input.company.address, phone: input.company.phone },
        createdById: actor.userId,
        createdByName: actor.name ?? null,
      },
    });
  }

  private voidInvoice(tx: Db, actor: CashActor, invoiceId: string, reason: string) {
    return tx.companyInvoice.updateMany({ where: { id: invoiceId, voidedAt: null }, data: { voidedAt: new Date(), voidedByName: actor.name ?? null, voidReason: reason.slice(0, 300) } });
  }

  /** What the company paid for the charter (standing receipts) and what was paid back to it (standing refunds), in halalas. */
  private async paidOf(db: Db, charterIds: string[]): Promise<Map<string, PaidFigures>> {
    const rows = charterIds.length
      ? await db.financeVoucher.groupBy({ by: ['busCharterId', 'kind'], where: { busCharterId: { in: charterIds }, status: { in: STANDING } }, _sum: { amount: true } })
      : [];
    const paid = new Map<string, PaidFigures>();
    for (const row of rows) {
      const figures = paid.get(row.busCharterId!) ?? { received: 0, refunded: 0 };
      if (row.kind === 'RECEIPT') figures.received += halalas(row._sum.amount);
      else figures.refunded += halalas(row._sum.amount);
      paid.set(row.busCharterId!, figures);
    }
    return paid;
  }

  async create(actor: CashActor, dto: CreateCharterDto) {
    const idempotencyKey = `${actor.userId}:${dto.idempotencyKey}`;
    const repeated = await this.prisma.busCharter.findUnique({ where: { idempotencyKey }, select: { id: true } });
    if (repeated) return this.detail(actor, repeated.id);
    const payments = dto.payments ?? [];
    if (payments.length && !can(actor, 'collections.collect')) throw new ForbiddenException('ليست لديك صلاحية تسجيل الدفعات، احفظ الحجز دون دفع');
    if (new Set(payments.map((payment) => payment.method)).size !== payments.length) throw new BadRequestException('طريقة الدفع مكررة');
    const branchId = await this.sellingBranch(actor, dto.branchId);
    if (payments.some((payment) => payment.method === 'CASH') && !branchId && !isOwner(actor)) throw new BadRequestException(OWNER_CASH_ONLY);

    let id: string;
    try {
      id = await this.prisma.$transaction(async (tx) => {
        const built = await this.build(tx, actor, dto);
        const paying = payments.reduce((sum, payment) => sum + halalas(payment.amount), 0);
        if (paying > built.total) throw new BadRequestException(`مجموع الدفعات أكبر من قيمة الحجز (${sar(built.total).toFixed(2)} ر.س)`);
        const company = await this.companyOf(tx, actor, dto);
        const code = await nextCode(tx, 'BC', dto.startDate);
        const invoice = built.total > 0
          ? await this.issueInvoice(tx, actor, {
              company,
              branchId,
              code,
              description: `حجز باصات ${code} · ${built.rows.length} باص · ${built.days} يوم${built.roomRows.length ? ' · مع سكن' : ''}`,
              lines: built.lines,
              subtotal: built.subtotal,
              vatRate: built.vatRate,
              vat: built.vat,
            })
          : null;
        const charter = await tx.busCharter.create({
          data: {
            code,
            companyId: company.id,
            branchId,
            startDate: dateOnly(dto.startDate),
            endDate: dateOnly(dto.endDate),
            days: built.days,
            origin: dto.origin ?? null,
            destination: dto.destination ?? null,
            notes: dto.notes ?? null,
            subtotal: sar(built.subtotal),
            vatRate: built.vatRate,
            vat: sar(built.vat),
            total: sar(built.total),
            cost: sar(built.cost),
            invoiceId: invoice?.id ?? null,
            idempotencyKey,
            createdById: actor.userId,
            createdByName: actor.name ?? null,
            buses: { create: built.rows.map((row) => row.data) },
            rooms: { create: built.roomRows },
          },
        });
        // The invoice was issued before the charter had an id to point at.
        if (invoice) await tx.companyInvoice.update({ where: { id: invoice.id }, data: { charterId: charter.id } });
        return charter.id;
      }, TX_OPTIONS);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const winner = await this.prisma.busCharter.findUnique({ where: { idempotencyKey }, select: { id: true } });
        if (winner) return this.detail(actor, winner.id);
      }
      throw err;
    }

    // Each payment is a receipt voucher on the charter's invoice, saved by the vouchers' own rules (box, period, numbers).
    const paymentErrors: string[] = [];
    for (const [index, payment] of payments.entries()) {
      try {
        await this.receipt(actor, id, payment, `${dto.idempotencyKey}:pay:${index}`);
      } catch (err) {
        paymentErrors.push(`${METHOD_LABELS[payment.method]}: ${err instanceof Error ? err.message : 'تعذّر تسجيل الدفعة'}`);
      }
    }
    return { ...(await this.detail(actor, id)), paymentErrors };
  }

  async update(actor: CashActor, id: string, dto: UpdateCharterDto) {
    const before = await this.prisma.busCharter.findUnique({ where: { id }, include: CHARTER_INCLUDE });
    if (!before) throw new NotFoundException('حجز الباصات غير موجود');
    await this.assertReach(actor, before);
    if (before.status === 'CANCELLED') throw new ConflictException('هذا الحجز ملغى');
    const branchId = dto.branchId && dto.branchId !== before.branchId ? await this.sellingBranch(actor, dto.branchId) : before.branchId;

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "BusCharter" WHERE "id" = ${id} FOR UPDATE`;
      const current = await tx.busCharter.findUniqueOrThrow({ where: { id }, include: CHARTER_INCLUDE });
      if (current.status === 'CANCELLED') throw new ConflictException('هذا الحجز ملغى');
      const built = await this.build(tx, actor, dto, current);
      const paid = (await this.paidOf(tx, [id])).get(id) ?? { received: 0, refunded: 0 };
      const net = paid.received - paid.refunded;
      if (built.total < net) throw new BadRequestException(`المدفوع (${sar(net).toFixed(2)} ر.س) أكبر من قيمة الحجز بعد التعديل (${sar(built.total).toFixed(2)} ر.س)`);
      const company = dto.companyId || dto.newCompany ? await this.companyOf(tx, actor, dto) : await tx.clientCompany.findUniqueOrThrow({ where: { id: current.companyId } });
      if (company.id !== current.companyId && paid.received > 0) throw new ConflictException('على الحجز دفعات من الشركة الحالية، فلا تتغير الشركة. ألغِ الحجز واحجز من جديد');

      // The invoice follows the charter: one with other lines, total, company or branch is voided and issued again, and
      // the receipts on it move to the new one (their amounts stand; only the invoice they settle changes).
      const old = current.invoice;
      const sameInvoice =
        !!old && !old.voidedAt &&
        halalas(old.total) === built.total && halalas(old.vat) === built.vat &&
        company.id === current.companyId && branchId === current.branchId &&
        JSON.stringify((await tx.companyInvoice.findUniqueOrThrow({ where: { id: old.id }, select: { lines: true } })).lines) === JSON.stringify(built.lines);
      let invoiceId = old?.id ?? null;
      if (!sameInvoice) {
        if (old && !old.voidedAt) await this.voidInvoice(tx, actor, old.id, `عُدّل حجز الباصات ${current.code}`);
        const invoice = built.total > 0
          ? await this.issueInvoice(tx, actor, {
              company,
              branchId,
              charterId: id,
              code: current.code,
              description: `حجز باصات ${current.code} · ${built.rows.length} باص · ${built.days} يوم${built.roomRows.length ? ' · مع سكن' : ''}`,
              lines: built.lines,
              subtotal: built.subtotal,
              vatRate: built.vatRate,
              vat: built.vat,
            })
          : null;
        invoiceId = invoice?.id ?? null;
        if (invoice) await tx.financeVoucher.updateMany({ where: { busCharterId: id, status: { in: [...STANDING, 'PENDING'] } }, data: { companyInvoiceId: invoice.id, invoiceTotal: invoice.total } });
      }
      await tx.busCharterBus.deleteMany({ where: { charterId: id } });
      await tx.busCharterRoom.deleteMany({ where: { charterId: id } });
      await tx.busCharter.update({
        where: { id },
        data: {
          companyId: company.id,
          branchId,
          startDate: dateOnly(dto.startDate),
          endDate: dateOnly(dto.endDate),
          days: built.days,
          origin: dto.origin ?? null,
          destination: dto.destination ?? null,
          notes: dto.notes ?? null,
          subtotal: sar(built.subtotal),
          vatRate: built.vatRate,
          vat: sar(built.vat),
          total: sar(built.total),
          cost: sar(built.cost),
          invoiceId,
          buses: { create: built.rows.map((row) => row.data) },
          rooms: { create: built.roomRows },
        },
      });
    }, TX_OPTIONS);
    return this.detail(actor, id);
  }

  // ---------------------------------------------------------------- money

  /**
   * Whether cash the employee takes (or pays back) on this charter is the owner's in hand rather than a box's: the owner
   * executing it without a cashier box of their own, or any head-office charter (which only the owner takes cash for).
   */
  private async ownerTakesCash(actor: CashActor, branchId: string | null) {
    if (!isOwner(actor)) {
      if (!branchId) throw new BadRequestException(OWNER_CASH_ONLY);
      return false;
    }
    return !branchId || !(await this.cash.ownDrawerToday(actor.userId));
  }

  /** The charter in a line, for its vouchers: company, buses with plates, days, route and rooms. */
  private detailsLine(charter: CharterRow) {
    const plates = charter.buses.map((row) => row.plateNumber).join('، ');
    const route = charter.origin && charter.destination ? ` · ${charter.origin} ← ${charter.destination}` : '';
    const rooms = charter.rooms.length ? ` · سكن: ${charter.rooms.map((row) => `${row.hotelName} ${row.quantity} ${roomUnitLabel(row.rateUnit, row.type)} × ${row.nights} ليلة`).join('، ')}` : '';
    return `${charter.company.name} · ${charter.buses.length} باص (${plates}) · ${charter.days} يوم من ${dayOf(charter.startDate)} إلى ${dayOf(charter.endDate)}${route}${rooms}`;
  }

  /**
   * One payment from the company: a receipt voucher (سند قبض) on the charter's invoice, with the charter's details; cash
   * into the employee's box, or the owner's in hand when the owner takes it.
   */
  private async receipt(actor: CashActor, id: string, payment: CharterPaymentDto, idempotencyKey: string) {
    const charter = await this.prisma.busCharter.findUnique({ where: { id }, include: CHARTER_INCLUDE });
    if (!charter) throw new NotFoundException('حجز الباصات غير موجود');
    if (charter.status === 'CANCELLED') throw new ConflictException('هذا الحجز ملغى');
    if (!charter.invoice || charter.invoice.voidedAt) throw new ConflictException('لا توجد فاتورة قائمة على هذا الحجز');
    const ownerCash = payment.method === 'CASH' && (await this.ownerTakesCash(actor, charter.branchId));
    const form = {
      kind: 'RECEIPT',
      date: today(),
      branchId: ownerCash ? undefined : (charter.branchId ?? undefined),
      partyType: 'COMPANY',
      partyId: charter.companyId,
      amount: payment.amount,
      method: payment.method,
      reference: payment.reference,
      description: `دفعة حجز باصات ${charter.code} · فاتورة ${charter.invoice.code} · ${this.detailsLine(charter)}${ownerCash ? ` · نقدًا استلمه المالك ${actor.name ?? ''}`.trimEnd() : ''}`.slice(0, 500),
      purpose: 'INVOICE_PAYMENT',
      companyInvoiceId: charter.invoice.id,
      idempotencyKey,
    } as unknown as VoucherFormDto;
    return this.vouchers.create(actor, form, [], { busCharterId: id, ownerCash });
  }

  async collect(actor: CashActor, id: string, dto: CollectCharterDto) {
    const charter = await this.prisma.busCharter.findUnique({ where: { id }, select: { branchId: true } });
    if (!charter) throw new NotFoundException('حجز الباصات غير موجود');
    await this.assertReach(actor, charter);
    await this.receipt(actor, id, dto, dto.idempotencyKey);
    return this.detail(actor, id);
  }

  /**
   * Cancels a charter: its buses are free again at once. Of what the company paid, refundAmount is paid back now (a payment
   * voucher to the company, cash out of the employee's box) and the rest is kept: the charter's invoice is voided and,
   * when something is kept, the kept amount is invoiced as the cancellation fee with the receipts moved onto it, so the
   * company's statement ends square. What it still owed is dropped.
   */
  async cancel(actor: CashActor, id: string, dto: CancelCharterDto) {
    const found = await this.prisma.busCharter.findUnique({ where: { id }, select: { branchId: true } });
    if (!found) throw new NotFoundException('حجز الباصات غير موجود');
    await this.assertReach(actor, found);
    const refund = halalas(dto.refundAmount);
    if (refund > 0 && !dto.refundMethod) throw new BadRequestException('اختر طريقة رد المبلغ');
    if (refund > 0 && dto.refundMethod === 'TRANSFER' && !dto.refundReference) throw new BadRequestException('اكتب رقم الحوالة أو مرجعها');
    // Cash paid back by the owner in hand leaves no box, as cash the owner took entered none.
    const ownerPays = refund > 0 && dto.refundMethod === 'CASH' && (await this.ownerTakesCash(actor, found.branchId));

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "BusCharter" WHERE "id" = ${id} FOR UPDATE`;
      const charter = await tx.busCharter.findUniqueOrThrow({ where: { id }, include: { company: true, invoice: true, branch: { select: { name: true } } } });
      if (charter.status === 'CANCELLED') throw new ConflictException('الحجز ملغى من قبل');
      const pending = await tx.financeVoucher.count({ where: { busCharterId: id, status: 'PENDING' } });
      if (pending) throw new ConflictException('على الحجز سند بانتظار الموافقة، اعتمده أو ارفضه أولًا');
      const paid = (await this.paidOf(tx, [id])).get(id) ?? { received: 0, refunded: 0 };
      const net = paid.received - paid.refunded;
      if (refund > net) throw new BadRequestException(`المبلغ المسترد أكبر من المدفوع (${sar(net).toFixed(2)} ر.س)`);
      const fee = net - refund;
      const day = today();
      if (refund > 0) await assertPeriodOpen(tx, day);

      // The sale is undone; what is kept becomes the fee, billed on its own invoice that the receipts now settle.
      if (charter.invoice && !charter.invoice.voidedAt) await this.voidInvoice(tx, actor, charter.invoice.id, `إلغاء حجز الباصات ${charter.code}: ${dto.reason}`);
      let invoiceId = charter.invoiceId;
      if (fee > 0) {
        const vatRate = Number(charter.vatRate);
        const subtotal = Math.round((fee * 100) / (100 + vatRate));
        const feeInvoice = await this.issueInvoice(tx, actor, {
          company: charter.company,
          branchId: charter.branchId,
          charterId: id,
          code: charter.code,
          description: `رسوم إلغاء حجز باصات ${charter.code}`,
          lines: [{ description: `رسوم إلغاء حجز باصات ${charter.code} (${dayOf(charter.startDate)} إلى ${dayOf(charter.endDate)})`, quantity: 1, unitPrice: sar(subtotal) }],
          subtotal,
          vatRate,
          vat: fee - subtotal,
          notes: `إلغاء حجز الباصات ${charter.code}: ${dto.reason}`,
        });
        await tx.financeVoucher.updateMany({ where: { busCharterId: id, status: { in: STANDING } }, data: { companyInvoiceId: feeInvoice.id, invoiceTotal: feeInvoice.total } });
        invoiceId = feeInvoice.id;
      }

      if (refund > 0) {
        const voucher = await tx.financeVoucher.create({
          data: {
            code: await nextCode(tx, 'PV', day),
            kind: 'PAYMENT',
            status: 'APPROVED',
            date: dateOnly(day),
            branchId: ownerPays ? null : charter.branchId,
            branchName: ownerPays ? null : (charter.branch?.name ?? null),
            partyType: 'COMPANY',
            partyName: charter.company.name,
            partyDetail: charter.company.vatNumber ? `الرقم الضريبي ${charter.company.vatNumber}` : charter.company.phone,
            companyId: charter.companyId,
            companyInvoiceId: invoiceId,
            busCharterId: id,
            amount: sar(refund),
            method: dto.refundMethod!,
            reference: dto.refundReference ?? null,
            description: `رد مبلغ إلغاء حجز باصات ${charter.code} · ${charter.company.name} (${dayOf(charter.startDate)} إلى ${dayOf(charter.endDate)})${ownerPays ? ` · نقدًا دفعه المالك ${actor.name ?? ''}`.trimEnd() : ''}`,
            approvedById: actor.userId,
            approvedByName: actor.name ?? null,
            approvedAt: new Date(),
            createdById: actor.userId,
            createdByName: actor.name ?? null,
          },
        });
        if (dto.refundMethod === 'CASH' && !ownerPays) {
          const drawer = await this.cash.voucherMovement(tx, actor, charter.branchId!, 'VOUCHER_OUT', sar(refund), voucher.id);
          await tx.financeVoucher.update({ where: { id: voucher.id }, data: { cashSessionId: drawer.id } });
        }
      }

      await tx.busCharter.update({
        where: { id },
        data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledById: actor.userId, cancelledByName: actor.name ?? null, cancelReason: dto.reason, refundAmount: sar(refund), invoiceId },
      });
    }, TX_OPTIONS);
    return this.detail(actor, id);
  }

  // ---------------------------------------------------------------- reading

  private stateOf(charter: { status: string; startDate: Date; endDate: Date }): CharterState {
    if (charter.status === 'CANCELLED') return 'CANCELLED';
    const day = today();
    if (dayOf(charter.startDate) > day) return 'UPCOMING';
    if (dayOf(charter.endDate) < day) return 'ENDED';
    return 'ACTIVE';
  }

  /**
   * The money of a charter as it stands: what it is sold for (after a cancel, the fee kept), what was paid net of refunds,
   * what is left, and — for whoever sees costs — the rent and the profit before VAT.
   */
  private figures(charter: CharterRow, paid: PaidFigures | undefined, seesCosts: boolean) {
    const invoice = charter.invoice && !charter.invoice.voidedAt ? charter.invoice : null;
    const cancelled = charter.status === 'CANCELLED';
    const total = cancelled ? halalas(invoice?.total) : halalas(charter.total);
    const subtotal = cancelled ? halalas(invoice?.subtotal) : halalas(charter.subtotal);
    const net = (paid?.received ?? 0) - (paid?.refunded ?? 0);
    // A cancelled charter's buses never ran: it costs nothing, and its revenue is the fee kept.
    const cost = cancelled ? 0 : halalas(charter.cost);
    return {
      saleSubtotal: sar(subtotal),
      saleVat: sar(total - subtotal),
      saleTotal: sar(total),
      received: sar(paid?.received ?? 0),
      refunded: sar(paid?.refunded ?? 0),
      paid: sar(net),
      remaining: sar(Math.max(0, total - net)),
      paymentState: total === 0 ? (cancelled ? 'CANCELLED' : 'PAID') : net >= total ? 'PAID' : net > 0 ? 'PARTIAL' : 'UNPAID',
      ...(seesCosts && { cost: sar(cost), profit: sar(subtotal - cost) }),
    };
  }

  private shape(charter: CharterRow, paid: PaidFigures | undefined, seesCosts: boolean) {
    const state = this.stateOf(charter);
    return {
      id: charter.id,
      code: charter.code,
      company: charter.company,
      branch: charter.branch ? { id: charter.branch.id, name: charter.branch.name } : null,
      startDate: dayOf(charter.startDate),
      endDate: dayOf(charter.endDate),
      days: charter.days,
      origin: charter.origin,
      destination: charter.destination,
      notes: charter.notes,
      status: charter.status,
      state,
      stateLabel: CHARTER_STATE_LABELS[state],
      vatRate: Number(charter.vatRate),
      /** As booked: the sale the company agreed to, before a cancel changed it to the fee. */
      booked: { subtotal: Number(charter.subtotal), vat: Number(charter.vat), total: Number(charter.total) },
      ...this.figures(charter, paid, seesCosts),
      invoice: charter.invoice ? { id: charter.invoice.id, code: charter.invoice.code, total: Number(charter.invoice.total), voided: !!charter.invoice.voidedAt } : null,
      buses: charter.buses.map((row) => ({
        id: row.id,
        busId: row.busId,
        plateNumber: row.plateNumber,
        model: row.bus.model,
        color: row.bus.color,
        kind: row.bus.kind,
        seatCount: row.bus.seatCount,
        imageUrl: row.bus.imageUrl,
        vehicleTypeId: row.vehicleTypeId,
        office: row.bus.office,
        driver: row.driver ? { id: row.driver.id, name: row.driver.name ?? row.driver.phone, phone: row.driver.phone } : null,
        salePrice: Number(row.salePrice),
        notes: row.notes,
        ...(seesCosts && { outboundCost: Number(row.outboundCost), returnCost: Number(row.returnCost), profit: sar(halalas(row.salePrice) - halalas(row.outboundCost) - halalas(row.returnCost)) }),
      })),
      rooms: charter.rooms.map((row) => ({
        id: row.id,
        hotelId: row.hotelId,
        hotelName: row.hotelName,
        city: row.city,
        type: row.type,
        rateUnit: row.rateUnit,
        unitLabel: roomUnitLabel(row.rateUnit, row.type),
        quantity: row.quantity,
        nights: row.nights,
        unitSale: Number(row.unitSale),
        sale: sar(roomLineSale(row)),
        notes: row.notes,
        ...(seesCosts && { unitCost: Number(row.unitCost), cost: sar(roomLineCost(row)), profit: sar(roomLineSale(row) - roomLineCost(row)) }),
      })),
      cancelledAt: charter.cancelledAt,
      cancelledByName: charter.cancelledByName,
      cancelReason: charter.cancelReason,
      refundAmount: charter.refundAmount === null ? null : Number(charter.refundAmount),
      createdByName: charter.createdByName,
      createdAt: charter.createdAt,
    };
  }

  /** The where of the list and its totals: reach, search, state, company, branch or city, bus or office, days. */
  private async listWhere(actor: CashActor, query: ChartersQuery) {
    const { limit, where: reach } = await this.reach(actor);
    const and: Prisma.BusCharterWhereInput[] = [reach];
    if (query.branchId) {
      if (!limit.all && query.branchId !== limit.branchId && !limit.branchIds.includes(query.branchId)) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
      and.push({ branchId: query.branchId });
    }
    if (query.cityId) and.push({ branchId: { in: (await scopedBranchIds(this.prisma, actor, { cityId: query.cityId }, CHARTER_KEYS)) ?? [] } });
    if (query.companyId) and.push({ companyId: query.companyId });
    if (query.busId) and.push({ buses: { some: { busId: query.busId } } });
    if (query.officeId) and.push({ buses: { some: { officeId: query.officeId } } });
    if (query.from) and.push({ endDate: { gte: dateOnly(query.from) } });
    if (query.to) and.push({ startDate: { lte: dateOnly(query.to) } });
    const day = dateOnly(today());
    if (query.status === 'CANCELLED') and.push({ status: 'CANCELLED' });
    else if (query.status === 'UPCOMING') and.push({ status: 'CONFIRMED', startDate: { gt: day } });
    else if (query.status === 'ACTIVE') and.push({ status: 'CONFIRMED', startDate: { lte: day }, endDate: { gte: day } });
    else if (query.status === 'ENDED') and.push({ status: 'CONFIRMED', endDate: { lt: day } });
    else if (query.status === 'UNPAID') and.push({ status: 'CONFIRMED' });
    if (query.q) {
      const q = query.q;
      and.push({
        OR: [
          { code: { contains: q.toUpperCase() } },
          { company: { name: { contains: q, mode: 'insensitive' } } },
          { company: { phone: { contains: q } } },
          { buses: { some: { plateNumber: { contains: q, mode: 'insensitive' } } } },
          { rooms: { some: { hotelName: { contains: q, mode: 'insensitive' } } } },
          { invoice: { code: { contains: q.toUpperCase() } } },
        ],
      });
    }
    return { AND: and } satisfies Prisma.BusCharterWhereInput;
  }

  /** The charters, newest days first, with the totals of everything the filter matches (not only the page). */
  async list(actor: CashActor, query: ChartersQuery) {
    const where = await this.listWhere(actor, query);
    const seesCosts = can(actor, 'charters.costs');
    const all = await this.prisma.busCharter.findMany({ where, orderBy: [{ startDate: 'desc' }, { createdAt: 'desc' }], include: CHARTER_INCLUDE, take: 5000 });
    const paid = await this.paidOf(this.prisma, all.map((row) => row.id));
    let rows = all.map((row) => this.shape(row, paid.get(row.id), seesCosts));
    if (query.status === 'UNPAID') rows = rows.filter((row) => row.remaining > 0);
    const sum = (pick: (row: (typeof rows)[number]) => number | undefined) => sar(rows.reduce((total, row) => total + halalas(pick(row) ?? 0), 0));
    const totals = {
      charters: rows.length,
      buses: rows.filter((row) => row.status !== 'CANCELLED').reduce((total, row) => total + row.buses.length, 0),
      saleSubtotal: sum((row) => row.saleSubtotal),
      saleVat: sum((row) => row.saleVat),
      saleTotal: sum((row) => row.saleTotal),
      paid: sum((row) => row.paid),
      remaining: sum((row) => row.remaining),
      ...(seesCosts && { cost: sum((row) => row.cost), profit: sum((row) => row.profit) }),
    };
    const pageSize = query.pageSize ?? DEFAULT_PAGE_SIZE;
    const page = query.page ?? 1;
    return { items: rows.slice((page - 1) * pageSize, page * pageSize), total: rows.length, totals, canSeeCosts: seesCosts };
  }

  async detail(actor: CashActor, id: string) {
    const charter = await this.prisma.busCharter.findUnique({ where: { id }, include: CHARTER_INCLUDE });
    if (!charter) throw new NotFoundException('حجز الباصات غير موجود');
    await this.assertReach(actor, charter);
    const seesCosts = can(actor, 'charters.costs');
    const [paid, vouchers] = await Promise.all([
      this.paidOf(this.prisma, [id]),
      this.prisma.financeVoucher.findMany({
        where: { busCharterId: id },
        orderBy: { createdAt: 'asc' },
        select: { id: true, code: true, kind: true, status: true, date: true, amount: true, method: true, reference: true, createdByName: true, voidReason: true, companyInvoice: { select: { code: true } } },
      }),
    ]);
    return {
      ...this.shape(charter, paid.get(id), seesCosts),
      vouchers: vouchers.map((voucher) => ({
        id: voucher.id,
        code: voucher.code,
        kind: voucher.kind,
        kindLabel: voucher.kind === 'RECEIPT' ? 'سند قبض' : 'سند صرف (رد مبلغ)',
        status: voucher.status,
        date: dayOf(voucher.date),
        amount: Number(voucher.amount),
        method: voucher.method,
        methodLabel: METHOD_LABELS[voucher.method],
        reference: voucher.reference,
        invoiceCode: voucher.companyInvoice?.code ?? null,
        createdByName: voucher.createdByName,
        voidReason: voucher.voidReason,
      })),
      canSeeCosts: seesCosts,
    };
  }

  /** The charter's vouchers as printed (the receipts with the charter's details), for whoever reaches the charter. */
  async vouchersPrintable(actor: CashActor, id: string, ids: string[]) {
    const charter = await this.prisma.busCharter.findUnique({ where: { id }, select: { branchId: true } });
    if (!charter) throw new NotFoundException('حجز الباصات غير موجود');
    await this.assertReach(actor, charter);
    const wanted = ids.length ? ids : (await this.prisma.financeVoucher.findMany({ where: { busCharterId: id, kind: 'RECEIPT', status: { in: STANDING } }, orderBy: { createdAt: 'asc' }, select: { id: true } })).map((row) => row.id);
    return this.vouchers.printable(actor, wanted, id);
  }

  /** The charter's invoice as printed (the company's INV-B form): the sale only, never the rent. */
  async invoice(actor: CashActor, id: string) {
    const charter = await this.prisma.busCharter.findUnique({ where: { id }, select: { branchId: true, invoiceId: true } });
    if (!charter) throw new NotFoundException('حجز الباصات غير موجود');
    await this.assertReach(actor, charter);
    if (!charter.invoiceId) throw new NotFoundException('لا توجد فاتورة لهذا الحجز');
    // Reached through the charter, so it is read without the company invoices' own branch check.
    return this.companies.printableInvoice(charter.invoiceId);
  }
}
