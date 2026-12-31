import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, SupplierRequest, SupplierRequestKind, SupplierRequestStatus } from '@prisma/client';
import { AppSettingsService } from '../../common/services/app-settings.service';
import { contactOf } from '../../common/utils/contact.util';
import { branchContacts } from '../../common/utils/branch-contacts.util';
import { InvoiceLedgerService } from '../../common/services/invoice-ledger.service';
import { PrismaService } from '../../common/services/prisma.service';
import { amountInWords } from '../../common/utils/invoice.util';
import { formatRiyadhTime, riyadhDate, riyadhDaysRange } from '../../common/utils/time.util';
import { CashActor } from '../cash/cash.service';
import { assertBranchRecord, branchLimitOf, FINANCE_ALL_BRANCHES, NO_BRANCH, ScopedActor, scopedBranchIds } from '../../common/utils/branch-scope.util';
import { CompaniesService } from '../finance-vouchers/companies.service';
import { ScopeUser, tripWhere } from '../../common/utils/permission-scope.util';
import { nextCode, peekCode } from '../finance-vouchers/vouchers.util';
import { ConfirmRequestDto, GenerateRequestsDto, NextRequestCodeQuery, RequestLineDto, RequestsQuery, SupplierRequestDto, TripLinesQuery } from './supplier-requests.dto';

export type BusLine = { date: string; service: string; route: string; tripCode: string | null; busType: string; qty: number; reportTime: string | null };
export type RoomLine = { roomType: string; detail: string | null; guests: number; rooms: number; checkIn: string; checkOut: string; nights: number; early: boolean; earlyTime: string | null };
/**
 * A quotation line: تأجير باص (buses × days at a price per bus a day), سكن فندق (rooms × nights at a price per room a
 * night) or any other service. Bus and hotel lines keep what the supplier requests are later made from.
 */
export type QuoteLine = {
  type: 'BUS' | 'HOTEL' | 'OTHER';
  description: string;
  detail: string | null;
  quantity: number;
  unitLabel: string | null;
  unitPrice: number;
  amount: number;
  // BUS
  date?: string;
  days?: number;
  busCount?: number;
  service?: string;
  route?: string;
  busType?: string;
  reportTime?: string | null;
  // HOTEL
  hotelId?: string | null;
  hotelName?: string;
  city?: string | null;
  roomType?: string;
  guests?: number;
  rooms?: number;
  checkIn?: string;
  checkOut?: string;
  nights?: number;
  early?: boolean;
};
type Line = BusLine | RoomLine | QuoteLine;
type Party = { name: string; attn?: string | null; mobile?: string | null; city?: string | null; vatNumber?: string | null };

const PREFIX: Record<SupplierRequestKind, string> = { BUS_CHARTER: 'BR', ROOM_BOOKING: 'RQ', QUOTATION: 'QT' };
export const KIND_LABELS: Record<SupplierRequestKind, string> = { BUS_CHARTER: 'طلب استئجار باصات', ROOM_BOOKING: 'طلب حجز غرف', QUOTATION: 'عرض سعر' };
const STATUS_LABELS: Record<SupplierRequestKind, Record<SupplierRequestStatus | 'EXPIRED', string>> = {
  BUS_CHARTER: { DRAFT: 'مسودة', SENT: 'بانتظار تأكيد المورد', CONFIRMED: 'مؤكد من المورد', REJECTED: 'اعتذر المورد', CANCELLED: 'ملغى', EXPIRED: 'منتهي' },
  ROOM_BOOKING: { DRAFT: 'مسودة', SENT: 'بانتظار تأكيد الفندق', CONFIRMED: 'مؤكد من الفندق', REJECTED: 'اعتذر الفندق', CANCELLED: 'ملغى', EXPIRED: 'منتهي' },
  QUOTATION: { DRAFT: 'مسودة', SENT: 'بانتظار رد العميل', CONFIRMED: 'وافق العميل', REJECTED: 'رفضه العميل', CANCELLED: 'ملغى', EXPIRED: 'انتهت صلاحيته' },
};

/** The terms each form opens with, as on the company's printed forms; the clerk may change them per request. */
export const DEFAULT_TERMS: Record<SupplierRequestKind, string[]> = {
  BUS_CHARTER: ['حضور الباص قبل الموعد بـ 30 دقيقة', 'باص مكيّف ونظيف ومرخّص', 'تفعيل تطبيق السائق للتتبع المباشر', 'الدفع آجل على حساب المورد'],
  ROOM_BOOKING: ['يُرجى تأكيد التوفر قبل تاريخ الرد', 'الأسعار حسب الاتفاقية المبرمة', 'الدفع آجل على حساب المورد', 'أي تعديل يُبلَّغ كتابيًا'],
  QUOTATION: ['العرض صالح حتى التاريخ المذكور', 'يُثبَّت الحجز بعربون 50%، والباقي قبل الخدمة بـ 48 ساعة', 'الإلغاء حسب سياسة الإلغاء والاسترداد', 'تصدر الفاتورة الضريبية عند تأكيد الحجز'],
};

/** Room types by how many sleep in them, as the forms name them. */
const ROOM_NAMES: Record<number, [string, string]> = {
  1: ['غرفة مفردة', 'Single room'],
  2: ['غرفة ثنائية', 'Double room'],
  3: ['غرفة ثلاثية', 'Triple room'],
  4: ['غرفة رباعية', 'Quad room'],
  5: ['غرفة خماسية', 'Quintuple room'],
  6: ['غرفة سداسية', 'Sextuple room'],
};
const VEHICLE_NAMES = { BUS: 'باص', VAN: 'فان', MINIBUS: 'كوستر' } as const;

const DAY_MS = 86_400_000;
const nightsBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
const dayOf = (date: Date) => date.toISOString().slice(0, 10);
const addDays = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
/** 2026-11-28 → 28/11, as a line's second row reads. */
const shortDay = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}`;
const toDate = (day: string) => new Date(`${day}T00:00:00Z`);
const halalas = (value: number) => Math.round(value * 100);
const can = (actor: CashActor, permission: string) => actor.permissions.includes(permission);
/** DR001 from D001-11/2026 or R001-11/2026-B2: the journey number a bus office knows the trip by. */
const journeyOf = (tripCode: string) => (/^[DR](\d+)/.exec(tripCode)?.[1] ? `DR${/^[DR](\d+)/.exec(tripCode)![1]}` : tripCode.split('-')[0]);

/** طلبات الموردين: bus charter and room booking requests, and quotations to client companies. */
@Injectable()
export class SupplierRequestsService {
  constructor(
    private prisma: PrismaService,
    private ledger: InvoiceLedgerService,
    private settings: AppSettingsService,
    private companies: CompaniesService,
  ) {}

  // ---------------------------------------------------------------- branch reach

  /** A request of the actor's reach (FINANCE_ALL_BRANCHES opens every branch; otherwise their own branch's, the head office's with no branch). */
  private async reachable(actor: ScopedActor | null | undefined, id: string, missing = 'الطلب غير موجود') {
    const current = await this.prisma.supplierRequest.findUnique({ where: { id } });
    if (!current) throw new NotFoundException(missing);
    await assertBranchRecord(this.prisma, actor, current.branchId);
    return current;
  }

  /** The branch a request is written for: held to one branch, it is always theirs (another branch named → refused). */
  private async branchFor(actor: ScopedActor | null | undefined, dto: SupplierRequestDto) {
    const limit = await branchLimitOf(this.prisma, actor, FINANCE_ALL_BRANCHES);
    if (limit.all) return;
    // Any branch of their cities with finance.all_branches; otherwise always their own.
    if (dto.branchId && dto.branchId !== limit.branchId && !limit.branchIds.includes(dto.branchId)) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
    dto.branchId = dto.branchId ?? (limit.branchId && limit.branchId !== NO_BRANCH ? limit.branchId : undefined);
  }

  // ---------------------------------------------------------------- the form

  async options(actor: CashActor) {
    const limit = await branchLimitOf(this.prisma, actor, FINANCE_ALL_BRANCHES);
    const [branches, hotels, busOffices, companies, trips, vatRate, types, me] = await Promise.all([
      this.prisma.branch.findMany({
        where: { isActive: true, ...(!limit.all && { id: { in: limit.branchIds.length ? limit.branchIds : [limit.branchId ?? '__none__'] } }) },
        orderBy: { createdAt: 'asc' },
        select: { id: true, name: true, city: true },
      }),
      this.prisma.hotel.findMany({ where: { isActive: true }, orderBy: { name: 'asc' }, select: { id: true, name: true, city: true, contactName: true, phone: true } }),
      this.prisma.busOffice.findMany({ where: { isActive: true }, orderBy: { name: 'asc' }, select: { id: true, name: true, phone: true, contactName: true } }),
      this.prisma.clientCompany.findMany({ where: { isActive: true }, orderBy: { name: 'asc' }, select: { id: true, name: true, vatNumber: true, phone: true, contactName: true, city: true } }),
      this.prisma.trip.findMany({
        // Their cities' trips only (2026-12-13).
        where: { tripStatus: { notIn: ['DRAFT', 'CANCELLED'] }, departureTime: { gte: new Date(Date.now() - 60 * DAY_MS) }, ...tripWhere(actor) },
        orderBy: { departureTime: 'asc' },
        take: 500,
        select: { id: true, tripCode: true, origin: true, destination: true, departureTime: true },
      }),
      this.ledger.vatRate(this.prisma),
      this.settings.vehicleTypes(),
      this.prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true, branchId: true } }),
    ]);
    const busTypes = [...new Set([...types.map((type) => type.name), 'باص 49 راكب', 'باص 50 راكب', 'VIP 49 راكب', 'كوستر 30 راكب', 'فان 12 راكب'])];
    return {
      branches,
      hotels,
      busOffices,
      companies,
      trips,
      vatRate,
      busTypes,
      roomTypes: Object.entries(ROOM_NAMES).map(([guests, [label]]) => ({ guests: Number(guests), label })),
      services: ['ذهاب', 'عودة', 'ذهاب متعدد المدن', 'عودة متعدد المدن', 'تأجير يومي كامل', 'نقل داخلي', 'زيارة معالم'],
      defaultTerms: DEFAULT_TERMS,
      me: { name: me?.name ?? actor.name ?? null, branchId: me?.branchId ?? null },
      canInvoice: can(actor, 'companies.manage'),
    };
  }

  nextCode(query: NextRequestCodeQuery) {
    return peekCode(this.prisma, PREFIX[query.kind], query.date).then((code) => ({ code }));
  }

  /** «جلب من الرحلات»: lines made from the system's trips, for the clerk to check and edit before saving. */
  async tripLines(query: TripLinesQuery, actor?: ScopeUser) {
    // Only their cities' trips are read (2026-12-13).
    const reach = actor ? tripWhere(actor) : {};
    if (query.kind === 'BUS_CHARTER') {
      if (!query.from || !query.to) throw new BadRequestException('اختر الفترة أولًا');
      const range = riyadhDaysRange(query.from, query.to);
      if (!range) throw new BadRequestException('الفترة غير صحيحة');
      if (nightsBetween(query.from, query.to) > 62) throw new BadRequestException('الفترة أطول من شهرين');
      const [trips, types] = await Promise.all([
        this.prisma.trip.findMany({
          where: { departureTime: range, tripStatus: { notIn: ['DRAFT', 'CANCELLED'] }, ...(query.partyId && { bus: { officeId: query.partyId } }), ...reach },
          orderBy: { departureTime: 'asc' },
          take: 300,
          select: {
            tripCode: true,
            origin: true,
            destination: true,
            departureTime: true,
            busType: true,
            totalSeats: true,
            bus: { select: { kind: true, seatCount: true, vehicleTypeId: true } },
            departureAreas: { orderBy: [{ departureTime: 'asc' }, { sortOrder: 'asc' }], select: { city: true, departureTime: true } },
            destinationStops: { orderBy: [{ sortOrder: 'asc' }, { arrivalTime: 'asc' }], select: { city: true } },
          },
        }),
        this.settings.vehicleTypes(),
      ]);
      const lines = new Map<string, BusLine>();
      for (const trip of trips) {
        const returning = trip.tripCode.startsWith('R');
        const stops = [{ city: trip.origin, at: trip.departureTime }, ...trip.departureAreas.map((area) => ({ city: area.city, at: area.departureTime }))].sort((a, b) => a.at.getTime() - b.at.getTime());
        const cities = [...new Set(stops.map((stop) => stop.city))];
        // The bus calls at every destination of a multi-city route in turn, so the supplier sees each one before the last.
        const drops = [...new Set(trip.destinationStops.map((stop) => stop.city.trim()))].filter((city) => city !== trip.destination.trim());
        const route = [...cities, ...drops, trip.destination].join(' ← ');
        const service = `${returning ? 'عودة' : 'ذهاب'}${cities.length > 1 || drops.length > 0 ? ' متعدد المدن' : ''}`;
        const type = trip.bus?.vehicleTypeId ? types.find((item) => item.id === trip.bus!.vehicleTypeId) : null;
        const busType = type?.name ?? (trip.bus ? `${VEHICLE_NAMES[trip.bus.kind]} ${trip.bus.seatCount} راكب` : `${/vip/i.test(trip.busType) ? 'VIP' : 'باص'} ${trip.totalSeats} راكب`);
        const line: BusLine = { date: riyadhDate(trip.departureTime), service, route, tripCode: journeyOf(trip.tripCode), busType, qty: 1, reportTime: formatRiyadhTime(stops[0].at) };
        // The buses of one convoy leave together: one line with their number.
        const key = [line.date, line.service, line.route, line.tripCode, line.busType, line.reportTime].join('|');
        const same = lines.get(key);
        if (same) same.qty += 1;
        else lines.set(key, line);
      }
      return { lines: [...lines.values()], trips: trips.length };
    }

    if (!query.tripId) throw new BadRequestException('اختر الرحلة أولًا');
    const bookings = await this.prisma.hotelBooking.findMany({
      where: { tripId: query.tripId, status: 'CONFIRMED', ...(query.partyId && { hotelId: query.partyId }), trip: reach },
      orderBy: { createdAt: 'asc' },
      include: { hotel: { select: { id: true, name: true, city: true, contactName: true, phone: true } }, rooms: { select: { type: true, capacity: true } } },
    });
    const booking = bookings[0];
    if (!booking) {
      return { lines: [], hotel: null, message: query.partyId ? 'لا حجز غرف لهذه الرحلة في هذا الفندق بعد. أضف البنود يدويًا.' : 'لا حجز غرف لهذه الرحلة بعد. أضف البنود يدويًا.' };
    }
    const checkIn = dayOf(booking.checkIn);
    const checkOut = dayOf(booking.checkOut);
    const groups = new Map<string, RoomLine>();
    for (const room of booking.rooms) {
      const [name] = ROOM_NAMES[room.capacity] ?? [`غرفة ${room.capacity} أشخاص`];
      const roomType = room.type === 'SHARED' ? `${name} (مشتركة)` : name;
      const same = groups.get(roomType);
      if (same) same.rooms += 1;
      else groups.set(roomType, { roomType, detail: null, guests: room.capacity, rooms: 1, checkIn, checkOut, nights: nightsBetween(checkIn, checkOut), early: booking.earlyCheckIn, earlyTime: null });
    }
    return { lines: [...groups.values()].sort((a, b) => a.guests - b.guests), hotel: booking.hotel, otherHotels: bookings.slice(1).map((item) => item.hotel.name) };
  }

  // ---------------------------------------------------------------- the register

  async list(query: RequestsQuery, actor?: ScopedActor) {
    const where: Prisma.SupplierRequestWhereInput = {};
    // The branches in reach (every branch of the employee's cities with finance.all_branches), or one city's (checked).
    const ids = await scopedBranchIds(this.prisma, actor, { cityId: query.cityId }, FINANCE_ALL_BRANCHES);
    if (ids !== undefined) where.branchId = ids === null ? null : { in: ids };
    const today = riyadhDate(new Date());
    if (query.kind) where.kind = query.kind;
    if (query.status === 'EXPIRED') Object.assign(where, { kind: 'QUOTATION', status: 'SENT', replyBy: { lt: toDate(today) } });
    else if (query.status) where.status = query.status as SupplierRequestStatus;
    if (query.from || query.to) where.date = { ...(query.from && { gte: toDate(query.from) }), ...(query.to && { lte: toDate(query.to) }) };
    if (query.q) {
      where.OR = [
        { code: { contains: query.q.toUpperCase() } },
        { tripCode: { contains: query.q, mode: 'insensitive' } },
        { party: { path: ['name'], string_contains: query.q } },
        { confirmationNo: { contains: query.q, mode: 'insensitive' } },
      ];
    }
    const rows = await this.prisma.supplierRequest.findMany({ where, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }], take: 500 });
    const generated = await this.generatedOf(rows.filter((row) => row.kind === 'QUOTATION').map((row) => row.id));
    return rows.map((row) => this.row(row, today, generated.get(row.id)));
  }

  async detail(id: string, actor?: ScopedActor) {
    const request = await this.reachable(actor, id);
    const generated = request.kind === 'QUOTATION' ? await this.generatedOf([request.id]) : null;
    return this.row(request, riyadhDate(new Date()), generated?.get(request.id));
  }

  /** The bus and hotel requests made from each quotation, by quotation. */
  private async generatedOf(ids: string[]) {
    const byQuote = new Map<string, { id: string; code: string; kind: SupplierRequestKind; status: SupplierRequestStatus; partyName: string }[]>();
    if (!ids.length) return byQuote;
    const children = await this.prisma.supplierRequest.findMany({ where: { sourceId: { in: ids } }, orderBy: { createdAt: 'asc' }, select: { id: true, code: true, kind: true, status: true, party: true, sourceId: true } });
    for (const child of children) {
      const list = byQuote.get(child.sourceId!) ?? [];
      list.push({ id: child.id, code: child.code, kind: child.kind, status: child.status, partyName: (child.party as Party).name });
      byQuote.set(child.sourceId!, list);
    }
    return byQuote;
  }

  /** The request as printed: the row, the seller from the invoice settings and the branches for the footer. */
  async printable(id: string, actor?: ScopedActor) {
    const [request, settings, branches, contacts] = await Promise.all([
      this.detail(id, actor),
      this.ledger.invoiceSettings(this.prisma),
      this.prisma.branch.findMany({ where: { isActive: true }, orderBy: { createdAt: 'asc' }, select: { id: true, name: true, city: true } }),
      branchContacts(this.prisma),
    ]);
    return {
      ...request,
      amountInWords: request.total != null ? amountInWords(request.total) : null,
      seller: this.companies.seller(settings),
      branches: branches.map((branch) => branch.name),
      branchContacts: contacts,
      /** The city of the branch that wrote it; the head office's requests take the company's own. */
      branchCity: branches.find((branch) => branch.id === request.branchId)?.city ?? null,
    };
  }

  private row(request: SupplierRequest, today: string, generated: { id: string; code: string; kind: SupplierRequestKind; status: SupplierRequestStatus; partyName: string }[] = []) {
    const lines = request.lines as unknown as Line[];
    const expired = request.kind === 'QUOTATION' && request.status === 'SENT' && !!request.replyBy && dayOf(request.replyBy) < today;
    const displayStatus = expired ? 'EXPIRED' : request.status;
    return {
      id: request.id,
      code: request.code,
      kind: request.kind,
      kindLabel: KIND_LABELS[request.kind],
      status: request.status,
      displayStatus,
      statusLabel: STATUS_LABELS[request.kind][displayStatus],
      /** A request still waiting after the date the supplier was asked to answer by. */
      overdue: request.kind !== 'QUOTATION' && request.status === 'SENT' && !!request.replyBy && dayOf(request.replyBy) < today,
      date: dayOf(request.date),
      replyBy: request.replyBy ? dayOf(request.replyBy) : null,
      serviceFrom: request.serviceFrom ? dayOf(request.serviceFrom) : null,
      serviceTo: request.serviceTo ? dayOf(request.serviceTo) : null,
      branchId: request.branchId,
      branchName: request.branchName,
      tripId: request.tripId,
      tripCode: request.tripCode,
      partyId: request.partyId,
      // Letters written before phones were kept out of «عناية» print right too.
      party: { ...(request.party as Party), ...contactOf((request.party as Party).attn, (request.party as Party).mobile) },
      contactName: request.contactName,
      lines,
      terms: request.terms,
      notes: request.notes,
      summary: this.summary(request.kind, lines),
      subtotal: request.subtotal == null ? null : Number(request.subtotal),
      vatRate: request.vatRate == null ? null : Number(request.vatRate),
      vat: request.vat == null ? null : Number(request.vat),
      total: request.total == null ? null : Number(request.total),
      sentAt: request.sentAt,
      confirmationNo: request.confirmationNo,
      confirmedQty: request.confirmedQty,
      confirmedRate: request.confirmedRate == null ? null : Number(request.confirmedRate),
      confirmationDetails: (request.confirmationDetails ?? []) as Record<string, string>[],
      confirmationNote: request.confirmationNote,
      confirmedAt: request.confirmedAt,
      confirmedByName: request.confirmedByName,
      rejectReason: request.rejectReason,
      cancelReason: request.cancelReason,
      closedAt: request.closedAt,
      closedByName: request.closedByName,
      companyInvoiceId: request.companyInvoiceId,
      companyInvoiceCode: request.companyInvoiceCode,
      sourceId: request.sourceId,
      sourceCode: request.sourceCode,
      generated,
      createdById: request.createdById,
      createdByName: request.createdByName,
      createdAt: request.createdAt,
      updatedAt: request.updatedAt,
    };
  }

  /** The boxes under each form's table: buses by type, rooms and room-nights, or the quotation's lines count. */
  private summary(kind: SupplierRequestKind, lines: Line[]) {
    if (kind === 'BUS_CHARTER') {
      const bus = lines as BusLine[];
      const byType = new Map<string, number>();
      for (const line of bus) byType.set(line.busType, (byType.get(line.busType) ?? 0) + line.qty);
      const days = bus.map((line) => line.date).sort();
      return { byType: [...byType].map(([type, qty]) => ({ type, qty })), busDays: bus.reduce((sum, line) => sum + line.qty, 0), from: days[0] ?? null, to: days[days.length - 1] ?? null };
    }
    if (kind === 'ROOM_BOOKING') {
      const rooms = lines as RoomLine[];
      const days = rooms.flatMap((line) => [line.checkIn, line.checkOut]).sort();
      return {
        rooms: rooms.reduce((sum, line) => sum + line.rooms, 0),
        roomNights: rooms.reduce((sum, line) => sum + line.rooms * line.nights, 0),
        capacity: rooms.reduce((sum, line) => sum + line.rooms * line.guests, 0),
        from: days[0] ?? null,
        to: days[days.length - 1] ?? null,
      };
    }
    return { lines: lines.length };
  }

  // ---------------------------------------------------------------- saving

  /** The lines of the request's kind, checked, with what follows from them (nights, amounts). */
  private lines(kind: SupplierRequestKind, input: RequestLineDto[]): Line[] {
    return input.map((line, index) => {
      const at = `البند ${index + 1}`;
      if (kind === 'BUS_CHARTER') {
        if (!line.date) throw new BadRequestException(`${at}: اختر اليوم`);
        if (!line.route || line.route.length < 2) throw new BadRequestException(`${at}: اكتب المسار`);
        if (!line.busType) throw new BadRequestException(`${at}: اختر نوع الباص`);
        return { date: line.date, service: line.service ?? 'ذهاب', route: line.route, tripCode: line.tripCode ?? null, busType: line.busType, qty: line.qty ?? 1, reportTime: line.reportTime ?? null } satisfies BusLine;
      }
      if (kind === 'ROOM_BOOKING') {
        if (!line.roomType) throw new BadRequestException(`${at}: اختر نوع الغرفة`);
        if (!line.checkIn || !line.checkOut) throw new BadRequestException(`${at}: اختر تاريخي الدخول والخروج`);
        const nights = nightsBetween(line.checkIn, line.checkOut);
        if (nights < 1) throw new BadRequestException(`${at}: تاريخ الخروج يجب أن يكون بعد الدخول`);
        if (nights > 90) throw new BadRequestException(`${at}: الإقامة أطول من 90 ليلة`);
        return {
          roomType: line.roomType,
          detail: line.detail ?? null,
          guests: line.guests ?? 2,
          rooms: line.rooms ?? 1,
          checkIn: line.checkIn,
          checkOut: line.checkOut,
          nights,
          early: !!line.early,
          earlyTime: line.early ? line.earlyTime ?? null : null,
        } satisfies RoomLine;
      }
      const unitPrice = line.unitPrice ?? 0;
      const amount = (quantity: number) => Math.round(quantity * unitPrice * 100) / 100;
      if (line.type === 'BUS') {
        if (!line.date) throw new BadRequestException(`${at}: اختر يوم الخدمة`);
        if (!line.route || line.route.length < 2) throw new BadRequestException(`${at}: اكتب المسار`);
        if (!line.busType) throw new BadRequestException(`${at}: اختر نوع الباص`);
        const busCount = line.busCount ?? 1;
        const days = line.days ?? 1;
        const last = addDays(line.date, days - 1);
        return {
          type: 'BUS',
          description: line.description || `تأجير ${line.busType} · ${line.route}`,
          detail: line.detail || [line.service, days > 1 ? `${shortDay(line.date)} – ${shortDay(last)}` : shortDay(line.date)].filter(Boolean).join(' · '),
          quantity: busCount * days,
          unitLabel: `${busCount > 1 ? `${busCount} باص × ` : ''}${days} يوم`,
          unitPrice,
          amount: amount(busCount * days),
          date: line.date,
          days,
          busCount,
          service: line.service ?? (days > 1 ? 'تأجير يومي كامل' : 'ذهاب'),
          route: line.route,
          busType: line.busType,
          reportTime: line.reportTime ?? null,
        } satisfies QuoteLine;
      }
      if (line.type === 'HOTEL') {
        const hotelName = line.hotelName;
        if (!hotelName || hotelName.length < 2) throw new BadRequestException(`${at}: اختر الفندق`);
        if (!line.roomType) throw new BadRequestException(`${at}: اختر نوع الغرفة`);
        if (!line.checkIn || !line.checkOut) throw new BadRequestException(`${at}: اختر تاريخي الدخول والخروج`);
        const nights = nightsBetween(line.checkIn, line.checkOut);
        if (nights < 1) throw new BadRequestException(`${at}: تاريخ الخروج يجب أن يكون بعد الدخول`);
        if (nights > 90) throw new BadRequestException(`${at}: الإقامة أطول من 90 ليلة`);
        const rooms = line.rooms ?? 1;
        return {
          type: 'HOTEL',
          description: line.description || `سكن · ${hotelName} · ${line.roomType}`,
          detail: line.detail || [line.city, `${shortDay(line.checkIn)} – ${shortDay(line.checkOut)}`, line.early && 'دخول مبكر'].filter(Boolean).join(' · '),
          quantity: rooms * nights,
          unitLabel: `${rooms} غرف × ${nights} ليلة`,
          unitPrice,
          amount: amount(rooms * nights),
          hotelId: line.hotelId ?? null,
          hotelName,
          city: line.city ?? null,
          roomType: line.roomType,
          guests: line.guests ?? 2,
          rooms,
          checkIn: line.checkIn,
          checkOut: line.checkOut,
          nights,
          early: !!line.early,
        } satisfies QuoteLine;
      }
      if (!line.description || line.description.length < 2) throw new BadRequestException(`${at}: اكتب الخدمة`);
      if (!line.quantity) throw new BadRequestException(`${at}: اكتب الكمية`);
      return { type: 'OTHER', description: line.description, detail: line.detail ?? null, quantity: line.quantity, unitLabel: line.unitLabel ?? null, unitPrice, amount: amount(line.quantity) } satisfies QuoteLine;
    });
  }

  /** Everything the form decides, checked against the records it names. */
  private async fields(dto: SupplierRequestDto) {
    if (dto.replyBy && dto.replyBy < dto.date) throw new BadRequestException(dto.kind === 'QUOTATION' ? 'تاريخ الصلاحية قبل تاريخ العرض' : 'تاريخ الرد قبل تاريخ الطلب');
    const lines = this.lines(dto.kind, dto.lines);
    const serviceFrom = dto.serviceFrom ?? dto.serviceTo;
    const serviceTo = dto.serviceTo ?? dto.serviceFrom;
    if (serviceFrom && serviceTo && serviceTo < serviceFrom) throw new BadRequestException('نهاية الخدمة قبل بدايتها');
    const [branch, trip] = await Promise.all([
      dto.branchId ? this.prisma.branch.findUnique({ where: { id: dto.branchId }, select: { id: true, name: true } }) : null,
      dto.tripId ? this.prisma.trip.findUnique({ where: { id: dto.tripId }, select: { id: true, tripCode: true } }) : null,
    ]);
    if (dto.branchId && !branch) throw new BadRequestException('الفرع غير موجود');
    if (dto.tripId && !trip) throw new BadRequestException('الرحلة غير موجودة');
    if (dto.partyId) {
      const found =
        dto.kind === 'BUS_CHARTER'
          ? await this.prisma.busOffice.count({ where: { id: dto.partyId } })
          : dto.kind === 'ROOM_BOOKING'
            ? await this.prisma.hotel.count({ where: { id: dto.partyId } })
            : await this.prisma.clientCompany.count({ where: { id: dto.partyId } });
      if (!found) throw new BadRequestException(dto.kind === 'QUOTATION' ? 'الشركة غير موجودة' : dto.kind === 'ROOM_BOOKING' ? 'الفندق غير موجود' : 'مكتب الباصات غير موجود');
    }
    if (dto.kind === 'QUOTATION') {
      const hotelIds = [...new Set((lines as QuoteLine[]).map((line) => line.hotelId).filter((id): id is string => !!id))];
      if (hotelIds.length && (await this.prisma.hotel.count({ where: { id: { in: hotelIds } } })) !== hotelIds.length) throw new BadRequestException('أحد الفنادق غير موجود');
    }
    let money: Pick<Prisma.SupplierRequestUncheckedCreateInput, 'subtotal' | 'vatRate' | 'vat' | 'total'> = { subtotal: null, vatRate: null, vat: null, total: null };
    if (dto.kind === 'QUOTATION') {
      const subtotal = (lines as QuoteLine[]).reduce((sum, line) => sum + halalas(line.amount), 0);
      if (subtotal <= 0) throw new BadRequestException('إجمالي العرض صفر');
      const vatRate = dto.withVat === false ? 0 : await this.ledger.vatRate(this.prisma);
      const vat = Math.round((subtotal * vatRate) / 100);
      money = { subtotal: subtotal / 100, vatRate, vat: vat / 100, total: (subtotal + vat) / 100 };
    }
    const party: Party = { name: dto.party.name, ...contactOf(dto.party.attn, dto.party.mobile), city: dto.party.city ?? null, vatNumber: dto.party.vatNumber ?? null };
    return {
      date: toDate(dto.date),
      replyBy: dto.replyBy ? toDate(dto.replyBy) : null,
      serviceFrom: serviceFrom ? toDate(serviceFrom) : null,
      serviceTo: serviceTo ? toDate(serviceTo) : null,
      branchId: branch?.id ?? null,
      branchName: branch?.name ?? null,
      tripId: trip?.id ?? null,
      tripCode: trip?.tripCode ?? null,
      partyId: dto.partyId ?? null,
      party: party as Prisma.InputJsonValue,
      contactName: dto.contactName ?? null,
      lines: lines as unknown as Prisma.InputJsonValue,
      terms: dto.terms.map((term) => term.trim()).filter(Boolean),
      notes: dto.notes ?? null,
      ...money,
    };
  }

  async create(actor: CashActor, dto: SupplierRequestDto) {
    const idempotencyKey = `${actor.userId}:${dto.idempotencyKey}`;
    const repeated = await this.prisma.supplierRequest.findUnique({ where: { idempotencyKey } });
    if (repeated) return this.row(repeated, riyadhDate(new Date()));
    await this.branchFor(actor, dto);
    const data = await this.fields(dto);
    try {
      const created = await this.prisma.$transaction(async (tx) =>
        tx.supplierRequest.create({
          data: {
            ...data,
            code: await nextCode(tx, PREFIX[dto.kind], dto.date),
            kind: dto.kind,
            status: dto.draft ? 'DRAFT' : 'SENT',
            sentAt: dto.draft ? null : new Date(),
            idempotencyKey,
            createdById: actor.userId,
            createdByName: actor.name ?? null,
          },
        }),
      );
      return this.row(created, riyadhDate(new Date()));
    } catch (err) {
      // Two identical submits raced; the first request is the answer to both.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const winner = await this.prisma.supplierRequest.findUnique({ where: { idempotencyKey } });
        if (winner) return this.row(winner, riyadhDate(new Date()));
      }
      throw err;
    }
  }

  /** A request may be changed until the supplier confirms it; a draft issued from here takes the «sent» state. */
  async update(id: string, dto: SupplierRequestDto, actor?: ScopedActor) {
    const current = await this.reachable(actor, id);
    await this.branchFor(actor, dto);
    if (current.kind !== dto.kind) throw new BadRequestException('لا يتغير نوع الطلب');
    if (current.status !== 'DRAFT' && current.status !== 'SENT') throw new ConflictException('لا يُعدَّل طلب بعد تأكيده أو رفضه أو إلغائه');
    const data = await this.fields(dto);
    const issue = current.status === 'DRAFT' && dto.draft === false;
    const updated = await this.prisma.supplierRequest.update({ where: { id }, data: { ...data, ...(issue && { status: 'SENT', sentAt: new Date() }) } });
    return this.row(updated, riyadhDate(new Date()));
  }

  async remove(id: string, actor?: ScopedActor) {
    const current = await this.reachable(actor, id);
    if (current.status !== 'DRAFT') throw new ConflictException('يُحذف المسودة فقط؛ الطلب الصادر يُلغى بسبب');
    await this.prisma.supplierRequest.delete({ where: { id } });
    return { success: true };
  }

  // ---------------------------------------------------------------- the answer

  /** تأكيد المورد (or the client's acceptance): its number, what it confirmed, the rate and the plates or room numbers. */
  async confirm(actor: CashActor, id: string, dto: ConfirmRequestDto) {
    const current = await this.reachable(actor, id);
    if (current.status !== 'DRAFT' && current.status !== 'SENT' && current.status !== 'CONFIRMED') throw new ConflictException('هذا الطلب مرفوض أو ملغى، أعد فتحه أولًا');
    if (current.companyInvoiceId) throw new ConflictException('صدرت فاتورة لهذا العرض');
    const details = (dto.details ?? [])
      .map((item) => Object.fromEntries(Object.entries(item).filter(([, value]) => value != null && value !== '')))
      .filter((item) => Object.keys(item).length > 0);
    const updated = await this.prisma.supplierRequest.update({
      where: { id },
      data: {
        status: 'CONFIRMED',
        sentAt: current.sentAt ?? new Date(),
        confirmationNo: dto.confirmationNo ?? null,
        confirmedQty: dto.confirmedQty ?? null,
        confirmedRate: dto.confirmedRate ?? null,
        confirmationDetails: details as Prisma.InputJsonValue,
        confirmationNote: dto.note ?? null,
        confirmedAt: current.confirmedAt ?? new Date(),
        confirmedByName: actor.name ?? null,
      },
    });
    return this.row(updated, riyadhDate(new Date()));
  }

  async reject(actor: CashActor, id: string, reason: string) {
    return this.close(actor, id, 'REJECTED', reason);
  }

  async cancel(actor: CashActor, id: string, reason: string) {
    return this.close(actor, id, 'CANCELLED', reason);
  }

  private async close(actor: CashActor, id: string, status: 'REJECTED' | 'CANCELLED', reason: string) {
    const current = await this.reachable(actor, id);
    if (current.companyInvoiceId) throw new ConflictException(`صدرت من هذا العرض الفاتورة ${current.companyInvoiceCode}، ألغِ الفاتورة من «الشركات وفواتيرها»`);
    if (status === 'REJECTED' && current.status !== 'SENT' && current.status !== 'CONFIRMED') throw new ConflictException('يُسجَّل الاعتذار أو الرفض على طلب صادر فقط');
    if (current.status === 'CANCELLED' || current.status === 'REJECTED') throw new ConflictException('هذا الطلب مغلق مسبقًا');
    const updated = await this.prisma.supplierRequest.update({
      where: { id },
      data: { status, ...(status === 'REJECTED' ? { rejectReason: reason } : { cancelReason: reason }), closedAt: new Date(), closedByName: actor.name ?? null },
    });
    return this.row(updated, riyadhDate(new Date()));
  }

  /** A refused or cancelled request goes back to waiting for an answer, its reason kept until it is closed again. */
  async reopen(id: string, actor?: ScopedActor) {
    const current = await this.reachable(actor, id);
    if (current.status !== 'REJECTED' && current.status !== 'CANCELLED') throw new ConflictException('الطلب ليس مرفوضًا أو ملغى');
    const updated = await this.prisma.supplierRequest.update({
      where: { id },
      data: { status: current.sentAt ? 'SENT' : 'DRAFT', rejectReason: null, cancelReason: null, closedAt: null, closedByName: null, confirmedAt: null },
    });
    return this.row(updated, riyadhDate(new Date()));
  }

  /**
   * An accepted quotation's bus lines become one bus charter request (each day of a line its own row), and its hotel lines
   * one room booking request per hotel. They are made as drafts, so the clerk checks them before sending; a group that
   * already has a request standing is left alone, so pressing again only makes what is missing.
   */
  async generate(actor: CashActor, id: string, dto: GenerateRequestsDto) {
    const quote = await this.reachable(actor, id, 'العرض غير موجود');
    if (quote.kind !== 'QUOTATION') throw new BadRequestException('تُنشأ الطلبات من عرض السعر فقط');
    if (quote.status !== 'CONFIRMED') throw new ConflictException('سجّل موافقة العميل على العرض أولًا');
    const lines = quote.lines as unknown as QuoteLine[];
    const busLines = lines.filter((line) => line.type === 'BUS');
    const hotelLines = lines.filter((line) => line.type === 'HOTEL');
    if (!busLines.length && !hotelLines.length) throw new BadRequestException('لا بنود تأجير باصات أو سكن فنادق في هذا العرض');

    const standing = await this.prisma.supplierRequest.findMany({ where: { sourceId: id, status: { not: 'CANCELLED' } }, select: { kind: true, partyId: true, party: true } });
    const needBuses = busLines.length > 0 && !standing.some((request) => request.kind === 'BUS_CHARTER');
    const hotelKey = (hotelId: string | null | undefined, name: string) => hotelId ?? `name:${name}`;
    const madeHotels = new Set(standing.filter((request) => request.kind === 'ROOM_BOOKING').map((request) => hotelKey(request.partyId, (request.party as Party).name)));
    const hotelGroups = new Map<string, QuoteLine[]>();
    for (const line of hotelLines) {
      const key = hotelKey(line.hotelId, line.hotelName ?? '');
      if (madeHotels.has(key)) continue;
      hotelGroups.set(key, [...(hotelGroups.get(key) ?? []), line]);
    }
    if (!needBuses && !hotelGroups.size) throw new ConflictException('أُنشئت طلبات هذا العرض مسبقًا؛ ألغِ الطلب لتعيد إنشاءه');

    let busParty: Party | null = null;
    let busOfficeId: string | null = null;
    if (needBuses) {
      if (dto.busOfficeId) {
        const office = await this.prisma.busOffice.findUnique({ where: { id: dto.busOfficeId }, select: { id: true, name: true, contactName: true, phone: true } });
        if (!office) throw new BadRequestException('مكتب الباصات غير موجود');
        busOfficeId = office.id;
        busParty = { name: office.name, ...contactOf(office.contactName, office.phone), city: null, vatNumber: null };
      } else if (dto.busOfficeName && dto.busOfficeName.length >= 2) {
        busParty = { name: dto.busOfficeName, attn: null, mobile: null, city: null, vatNumber: null };
      } else {
        throw new BadRequestException('اختر مكتب الباصات الذي يُرسل له طلب الباصات');
      }
    }
    const hotelIds = [...hotelGroups.values()].map((group) => group[0].hotelId).filter((value): value is string => !!value);
    const hotels = new Map((await this.prisma.hotel.findMany({ where: { id: { in: hotelIds } }, select: { id: true, name: true, city: true, contactName: true, phone: true } })).map((hotel) => [hotel.id, hotel]));

    const today = riyadhDate(new Date());
    const base = {
      status: 'DRAFT' as const,
      date: toDate(today),
      replyBy: toDate(addDays(today, 1)),
      branchId: quote.branchId,
      branchName: quote.branchName,
      contactName: actor.name ?? quote.contactName,
      notes: `حسب عرض السعر ${quote.code} للعميل ${(quote.party as Party).name}`,
      sourceId: quote.id,
      sourceCode: quote.code,
      createdById: actor.userId,
      createdByName: actor.name ?? null,
    };
    return this.prisma.$transaction(async (tx) => {
      const created: { id: string; code: string; kind: SupplierRequestKind; partyName: string }[] = [];
      if (needBuses && busParty) {
        const rows: BusLine[] = busLines.flatMap((line) =>
          Array.from({ length: line.days ?? 1 }, (_, day) => ({
            date: addDays(line.date!, day),
            service: line.service ?? 'ذهاب',
            route: line.route ?? '',
            tripCode: null,
            busType: line.busType ?? '',
            qty: line.busCount ?? 1,
            reportTime: line.reportTime ?? null,
          })),
        );
        const request = await tx.supplierRequest.create({
          data: { ...base, code: await nextCode(tx, PREFIX.BUS_CHARTER, today), kind: 'BUS_CHARTER', partyId: busOfficeId, party: busParty as Prisma.InputJsonValue, lines: rows as unknown as Prisma.InputJsonValue, terms: DEFAULT_TERMS.BUS_CHARTER },
        });
        created.push({ id: request.id, code: request.code, kind: request.kind, partyName: busParty.name });
      }
      for (const group of hotelGroups.values()) {
        const first = group[0];
        const hotel = first.hotelId ? hotels.get(first.hotelId) : null;
        const party: Party = hotel
          ? { name: hotel.name, ...contactOf(hotel.contactName, hotel.phone), city: hotel.city, vatNumber: null }
          : { name: first.hotelName ?? '', attn: null, mobile: null, city: first.city ?? null, vatNumber: null };
        const rows: RoomLine[] = group.map((line) => ({
          roomType: line.roomType ?? '',
          detail: null,
          guests: line.guests ?? 2,
          rooms: line.rooms ?? 1,
          checkIn: line.checkIn!,
          checkOut: line.checkOut!,
          nights: line.nights ?? nightsBetween(line.checkIn!, line.checkOut!),
          early: !!line.early,
          earlyTime: null,
        }));
        const request = await tx.supplierRequest.create({
          data: { ...base, code: await nextCode(tx, PREFIX.ROOM_BOOKING, today), kind: 'ROOM_BOOKING', partyId: hotel?.id ?? null, party: party as Prisma.InputJsonValue, lines: rows as unknown as Prisma.InputJsonValue, terms: DEFAULT_TERMS.ROOM_BOOKING },
        });
        created.push({ id: request.id, code: request.code, kind: request.kind, partyName: party.name });
      }
      return { created };
    });
  }

  /** An accepted quotation becomes a company invoice (INV-B) with the same lines, once. */
  async toInvoice(actor: CashActor, id: string) {
    if (!can(actor, 'companies.manage')) throw new ForbiddenException('إصدار فواتير الشركات يحتاج صلاحية «إضافة الشركات وتعديلها وإصدار فواتير الشركات»');
    const current = await this.reachable(actor, id, 'العرض غير موجود');
    if (current.kind !== 'QUOTATION') throw new BadRequestException('تصدر الفاتورة من عرض السعر فقط');
    if (current.companyInvoiceId) return { id: current.companyInvoiceId, code: current.companyInvoiceCode };
    if (current.status !== 'CONFIRMED') throw new ConflictException('سجّل موافقة العميل على العرض أولًا');
    if (!current.partyId) throw new BadRequestException('هذا العرض لعميل غير مسجّل؛ عدّله واختر الشركة من القائمة');
    const lines = current.lines as unknown as QuoteLine[];
    const invoice = await this.companies.createInvoice(actor, {
      companyId: current.partyId,
      branchId: current.branchId ?? undefined,
      issueDate: riyadhDate(new Date()),
      description: `حسب عرض السعر ${current.code}`,
      lines: lines.map((line) => ({ description: [line.description, line.unitLabel && `(${line.unitLabel})`].filter(Boolean).join(' ').slice(0, 200), quantity: line.quantity, unitPrice: line.unitPrice })),
      withVat: Number(current.vatRate ?? 0) > 0,
      notes: current.notes?.slice(0, 500) ?? undefined,
      idempotencyKey: `quotation:${current.id}`,
    });
    await this.prisma.supplierRequest.update({ where: { id }, data: { companyInvoiceId: invoice.id, companyInvoiceCode: invoice.code } });
    return { id: invoice.id, code: invoice.code };
  }
}
