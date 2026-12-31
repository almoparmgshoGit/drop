import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BookingStatus, Prisma, TripMergeKind, TripMergeMoney, TripStatus } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { AppSettingsService } from '../../common/services/app-settings.service';
import { BookingEventsService } from '../../common/services/booking-events.service';
import { approvedWhatsAppTemplates, NotificationsService, templateWording } from '../../common/services/notifications.service';
import { NotificationsCenterService, UpdateTemplateDto } from '../notifications/notifications.module';
import { NOTIFICATION_CATALOG } from '../../common/notification-catalog';
import { WhatsAppService } from '../../common/services/whatsapp.service';
import { NotificationValues } from '../../common/notification-catalog';
import { tripSeatLayout } from '../../common/utils/bus-layout.util';
import { nextBookingNumber } from '../../common/utils/booking-number.util';
import { lockTripsWithLinked, releaseLinkedSeats, returningBookingIds, ridesBack, takeLinkedSeats, takeTripCapacity, hasOtherLeg } from '../../common/utils/linked-seats.util';
import { MergeGroup, planMergeSeating } from '../../common/utils/merge-seating.util';
import { SeatOccupant, seatOccupants, singlesRangeFromFamilyRows, soloWomanConflict } from '../../common/utils/seat-neighbours.util';
import { riyadhDate } from '../../common/utils/time.util';
import { recordTripStage } from '../../common/utils/trip-stage.util';
import { signTicketToken } from '../../common/utils/ticket-token.util';
import { randomCode } from '../bookings/bookings.service';

/** Bookings that ride the bus and move with a merge; cancelled ones stay on the merged trip as its record. */
const MOVING: BookingStatus[] = ['PENDING', 'CONFIRMED', 'PENDING_CANCELLATION_REVIEW'];
const TX = { maxWait: 15_000, timeout: 120_000 };

const TRIP_SELECT = {
  id: true,
  tripCode: true,
  origin: true,
  destination: true,
  departureTime: true,
  tripStatus: true,
  liveStatus: true,
  executedAt: true,
  direction: true,
  price: true,
  totalSeats: true,
  availableSeats: true,
  seatLayout: true,
  familyRows: true,
  busId: true,
  seriesId: true,
  repeatWeekdays: true,
  mergedIntoId: true,
  convoyLeadId: true,
  reverseOfTripId: true,
  reverseOf: { select: { id: true, tripCode: true, direction: true, tripStatus: true, executedAt: true, familyRows: true } },
  reverseTrip: { select: { id: true, tripCode: true, tripStatus: true } },
  convoyFollowers: { where: { tripStatus: { in: ['DRAFT', 'PUBLISHED'] as TripStatus[] } }, select: { id: true } },
  bus: { select: { plateNumber: true } },
  drivers: { orderBy: { isPrimary: 'desc' as const }, select: { user: { select: { name: true } } } },
  supervisors: { orderBy: { isPrimary: 'desc' as const }, select: { user: { select: { name: true, phone: true } } } },
  busRentalPrice: true,
  boardingPoints: { select: { id: true, name: true, time: true } },
} satisfies Prisma.TripSelect;
type MergeTrip = Prisma.TripGetPayload<{ select: typeof TRIP_SELECT }>;

const BOOKING_SELECT = {
  id: true,
  bookingReference: true,
  userId: true,
  tripId: true,
  status: true,
  category: true,
  kind: true,
  leg: true,
  source: true,
  branchId: true,
  sellingCityId: true,
  serviceType: true,
  groupReference: true,
  packageId: true,
  customPackageId: true,
  stayHotelId: true,
  boardingPointId: true,
  boardingPointName: true,
  boardingPointTime: true,
  passengers: {
    where: { cancelled: false },
    orderBy: { position: 'asc' as const },
    select: { id: true, fullName: true, phone: true, nationalId: true, gender: true, nationality: true, birthDate: true, seatNumber: true, position: true, hotelRoomId: true, ticket: { select: { id: true, isBoarded: true } } },
  },
} satisfies Prisma.BookingSelect;
type MovingBooking = Prisma.BookingGetPayload<{ select: typeof BOOKING_SELECT }>;

/** What the merge does with one booking: moved to `toTripId`, or given a return line there (rider). */
type MoveUnit = { booking: MovingBooking; toTripId: string; rider: boolean; ridesBackOnTarget: boolean };

export type MergeRequest = {
  targetId: string;
  kind: TripMergeKind;
  money?: TripMergeMoney;
  familyRows?: number | null;
  soloWomanRule?: boolean;
  /** The seats the employee settled on in the preview, by traveller; any left out are seated by the plan. */
  seats?: Record<string, string>;
  /** The returns' seats (WITH_RETURN), the same way. */
  returnSeats?: Record<string, string>;
  /** Who hears of it: the customers in the app and on WhatsApp (each as the template allows), with the employee's note. */
  notify?: MergeNotify;
};

export type MergeNotify = { inApp?: boolean; whatsapp?: boolean; crew?: boolean; note?: string | null };

type Actor = { userId: string; name?: string | null };

type Snapshot = {
  moved: { bookingId: string; fromTripId: string; toTripId: string; boardingPoint: { id: string | null; name: string | null; time: string | null }; passengers: { id: string; from: string | null; to: string }[]; linkedTaken: boolean }[];
  legRows: { bookingId: string; forBookingId: string; tripId: string; claimed: boolean; seats: string[]; groupSet: boolean; legSet: boolean }[];
  /** The merged trip's bus rent before the merge: it has no bus of its own any more, so no rent while merged. */
  rent?: { busRentalPrice: string | null };
};

const notDeparted = (trip: { tripStatus: TripStatus; liveStatus: string; executedAt: Date | null; departureTime: Date }, now = new Date()) =>
  (trip.tripStatus === 'DRAFT' || trip.tripStatus === 'PUBLISHED') && trip.liveStatus === 'NOT_STARTED' && !trip.executedAt && trip.departureTime > now;

/** A way there whose passengers ride back on its own return (ذهاب وعودة on one bus). */
const roundOutbound = (trip: MergeTrip) => !trip.reverseOfTripId && trip.direction === 'ROUND_TRIP' && !!trip.reverseTrip && trip.reverseTrip.tripStatus !== 'CANCELLED';

/** A return its way there's passengers ride back on, so they have no booking of their own on it. */
const linkedReturn = (trip: MergeTrip) => !!trip.reverseOfTripId && trip.reverseOf?.direction === 'ROUND_TRIP' && trip.reverseOf.tripStatus !== 'CANCELLED';

const FREE_SEAT = (now: Date): Prisma.SeatWhereInput => ({ isBooked: false, OR: [{ heldUntil: null }, { heldUntil: { lt: now } }] });

@Injectable()
export class TripMergeService {
  constructor(
    private prisma: PrismaService,
    private appSettings: AppSettingsService,
    private events: BookingEventsService,
    private config: ConfigService,
    private notifications: NotificationsService,
    private center: NotificationsCenterService,
    private whatsapp: WhatsAppService,
  ) {}

  // ------------------------------------------------------------------ the customers' message

  /**
   * The merge message as the merge page edits it: wording per language and its variables, plus where WhatsApp stands. With
   * Meta, a language goes out on WhatsApp only once its template is approved as it reads now (an edit waits for approval);
   * with UltraMsg the text goes as it is.
   */
  async message() {
    const template = await this.center.templateOf('TRIP_MERGED');
    const custom = await this.prisma.notificationTemplate.findUnique({ where: { event: 'TRIP_MERGED' } });
    const wording = templateWording(NOTIFICATION_CATALOG.TRIP_MERGED, custom, 'TRIP_MERGED');
    const [provider, configured, freeText, approved, submitted] = await Promise.all([
      this.whatsapp.provider(),
      this.whatsapp.isConfigured(),
      this.whatsapp.isFreeText(),
      approvedWhatsAppTemplates(this.prisma, 'TRIP_MERGED', (language) => wording(language).body),
      this.prisma.whatsAppTemplate.findMany({ where: { event: 'TRIP_MERGED' }, orderBy: { submittedAt: 'desc' }, select: { language: true, status: true, rejectedReason: true } }),
    ]);
    const languages = (['ar', 'en', 'ur'] as const).map((language) => {
      const last = submitted.find((row) => row.language === language);
      const status = freeText ? 'FREE_TEXT' : approved.has(language) ? 'APPROVED' : last ? (last.status === 'APPROVED' ? 'OUTDATED' : last.status) : 'NOT_SUBMITTED';
      return { language, status, rejectedReason: last?.rejectedReason ?? null };
    });
    return { ...template, whatsapp: { provider, configured, freeText, enabled: template.whatsappEnabled, languages } };
  }

  async saveMessage(dto: UpdateTemplateDto) {
    await this.center.updateTemplate('TRIP_MERGED', dto);
    return this.message();
  }

  // ------------------------------------------------------------------ reading

  private async trip(db: Prisma.TransactionClient | PrismaService, id: string) {
    const trip = await db.trip.findUnique({ where: { id }, select: TRIP_SELECT });
    if (!trip) throw new NotFoundException('الرحلة غير موجودة');
    return trip;
  }

  private bookingsOf(db: Prisma.TransactionClient | PrismaService, where: Prisma.BookingWhereInput) {
    return db.booking.findMany({ where: { status: { in: MOVING }, ...where }, select: BOOKING_SELECT, orderBy: { createdAt: 'asc' } });
  }

  /** Everyone on the trip's bus: its own bookings, and on a linked return those who ride back on it from the way there. */
  private async travellers(db: Prisma.TransactionClient | PrismaService, trip: MergeTrip) {
    const own = await this.bookingsOf(db, { tripId: trip.id });
    const riders = linkedReturn(trip) ? await this.bookingsOf(db, { id: { in: await returningBookingIds(db as Prisma.TransactionClient, trip.reverseOfTripId!) } }) : [];
    return { own, riders, count: [...own, ...riders].reduce((sum, booking) => sum + booking.passengers.length, 0) };
  }

  private summary(trip: MergeTrip, travellers: number) {
    return {
      id: trip.id,
      tripCode: trip.tripCode,
      origin: trip.origin,
      destination: trip.destination,
      departureTime: trip.departureTime,
      isReturn: !!trip.reverseOfTripId,
      round: roundOutbound(trip),
      reverseTripCode: trip.reverseTrip?.tripCode ?? null,
      outboundTripCode: trip.reverseOf?.tripCode ?? null,
      outboundExecuted: !!trip.reverseOf?.executedAt,
      weekly: !!trip.seriesId && trip.repeatWeekdays.length > 0,
      repeatWeekdays: trip.repeatWeekdays,
      price: Number(trip.price),
      totalSeats: trip.totalSeats,
      availableSeats: trip.availableSeats,
      passengers: travellers,
      busPlate: trip.bus?.plateNumber ?? null,
      driverName: trip.drivers[0]?.user.name ?? null,
      supervisorName: trip.supervisors[0]?.user.name ?? null,
    };
  }

  /** Trips this one may be merged into: the same day, route and direction, neither under way. */
  async candidates(sourceId: string) {
    const source = await this.trip(this.prisma, sourceId);
    const day = riyadhDate(source.departureTime);
    const from = new Date(`${day}T00:00:00+03:00`);
    const to = new Date(from.getTime() + 24 * 3600 * 1000);
    const rows = await this.prisma.trip.findMany({
      where: {
        id: { not: sourceId },
        origin: source.origin,
        destination: source.destination,
        departureTime: { gte: from, lt: to },
        tripStatus: { in: ['DRAFT', 'PUBLISHED'] },
        liveStatus: 'NOT_STARTED',
        mergedIntoId: null,
        reverseOfTripId: source.reverseOfTripId ? { not: null } : null,
      },
      orderBy: { departureTime: 'asc' },
      select: TRIP_SELECT,
    });
    const sourceTravellers = await this.travellers(this.prisma, source);
    const now = new Date();
    const targets = [];
    for (const trip of rows) {
      const { count } = await this.travellers(this.prisma, trip);
      const freeSeats = await this.prisma.seat.count({ where: { tripId: trip.id, ...FREE_SEAT(now) } });
      const room = Math.min(freeSeats, trip.availableSeats);
      targets.push({ ...this.summary(trip, count), freeSeats: room, fits: room >= sourceTravellers.count, afterMerge: count + sourceTravellers.count });
    }
    return {
      source: { ...this.summary(source, sourceTravellers.count), bookings: sourceTravellers.own.length + sourceTravellers.riders.length, departed: !notDeparted(source) },
      kinds: this.kindsFor(source),
      targets,
    };
  }

  /** The merge kinds that make sense for this trip. */
  private kindsFor(source: MergeTrip): TripMergeKind[] {
    return roundOutbound(source) ? ['WITH_RETURN', 'KEEP_RETURN'] : ['TRIP_ONLY'];
  }

  // ------------------------------------------------------------------ planning

  /**
   * Everything the merge would do, without doing it: the checks, and each traveller's seat on the target. The preview and
   * the merge itself both come from here, so the merge does what the employee saw (and what they moved by hand).
   */
  private async plan(db: Prisma.TransactionClient | PrismaService, sourceId: string, request: MergeRequest) {
    const now = new Date();
    const source = await this.trip(db, sourceId);
    const target = await this.trip(db, request.targetId);
    if (!this.kindsFor(source).includes(request.kind)) {
      throw new BadRequestException(roundOutbound(source) ? 'رحلة ذهاب وعودة: اختر دمج الذهاب مع العودة، أو الذهاب فقط مع العودة على رحلة العودة القديمة' : 'نوع الدمج غير مناسب لهذه الرحلة');
    }
    const soloWomanRule = request.soloWomanRule ?? (await this.appSettings.flag('soloWomanNeighborRule'));

    // Who moves where.
    const sourceTravellers = await this.travellers(db, source);
    const units: MoveUnit[] = [];
    let returnSource: MergeTrip | null = null;
    let returnTarget: MergeTrip | null = null;
    if (request.kind === 'TRIP_ONLY') {
      for (const booking of sourceTravellers.own) units.push({ booking, toTripId: target.id, rider: false, ridesBackOnTarget: false });
      for (const booking of sourceTravellers.riders) units.push({ booking, toTripId: target.id, rider: true, ridesBackOnTarget: false });
    } else {
      returnSource = await this.trip(db, source.reverseTrip!.id);
      for (const booking of sourceTravellers.own) {
        const backHere = ridesBack(booking.kind) && !(await hasOtherLeg(db as Prisma.TransactionClient, booking));
        units.push({ booking, toTripId: target.id, rider: false, ridesBackOnTarget: request.kind === 'WITH_RETURN' && backHere && roundOutbound(target) });
      }
      if (request.kind === 'WITH_RETURN') {
        if (!roundOutbound(target)) throw new BadRequestException(`الرحلة ${target.tripCode} ليست ذهابًا وعودة على نفس الباص، فلا رحلة عودة تُدمج فيها`);
        returnTarget = await this.trip(db, target.reverseTrip!.id);
        for (const booking of await this.bookingsOf(db, { tripId: returnSource.id })) units.push({ booking, toTripId: returnTarget.id, rider: false, ridesBackOnTarget: false });
      }
    }
    const moving = (tripId: string) => units.filter((unit) => unit.toTripId === tripId);

    // The checks (the design's نتيجة الفحص). Blocking ones stop the merge; warnings are shown and the merge goes on.
    const checks: { key: string; level: 'ok' | 'warn' | 'block'; text: string }[] = [];
    const sameDay = riyadhDate(source.departureTime) === riyadhDate(target.departureTime);
    const sameRoute = source.origin === target.origin && source.destination === target.destination && !!source.reverseOfTripId === !!target.reverseOfTripId;
    checks.push({ key: 'route', level: sameDay && sameRoute ? 'ok' : 'block', text: sameDay && sameRoute ? 'نفس التاريخ والاتجاه والمسار' : 'الرحلتان ليستا بنفس التاريخ والاتجاه والمسار' });
    const bothOpen = notDeparted(source, now) && notDeparted(target, now) && target.id !== source.id && !target.mergedIntoId;
    checks.push({ key: 'departed', level: bothOpen ? 'ok' : 'block', text: bothOpen ? 'الرحلتان لم تنطلقا' : 'إحدى الرحلتين انطلقت أو أُلغيت أو دُمجت' });
    const sameTime = source.departureTime.getTime() === target.departureTime.getTime();
    checks.push({ key: 'time', level: sameTime ? 'ok' : 'warn', text: sameTime ? 'نفس وقت الانطلاق' : 'وقت الانطلاق مختلف: يُبلَّغ الركاب بالموعد الجديد' });
    const samePrice = Number(source.price) === Number(target.price);
    checks.push({ key: 'price', level: samePrice ? 'ok' : 'warn', text: samePrice ? `نفس سعر المقعد ${Number(target.price)} ر.س` : `سعر المقعد مختلف (${Number(source.price)} و${Number(target.price)} ر.س): كل حجز يبقى بسعره` });
    if (source.convoyFollowers.length > 0 || source.convoyLeadId) checks.push({ key: 'convoy', level: 'block', text: 'الرحلة من رحلة متعددة الباصات: الدمج لرحلة بباص واحد' });
    const unsupported = units.filter((unit) => unit.booking.packageId || unit.booking.customPackageId || unit.booking.stayHotelId || unit.booking.serviceType !== 'TRANSPORT_ONLY' || unit.booking.passengers.some((p) => p.hotelRoomId));
    if (unsupported.length) checks.push({ key: 'services', level: 'block', text: `${unsupported.length} حجز فيه سكن أو زيارات أو باقة: الدمج حاليًا للحجوزات بالنقل فقط` });

    // Seats on each target bus.
    const seating = async (bus: MergeTrip, units: MoveUnit[], requested: Record<string, string> | undefined, reserved: Set<string> = new Set()) => {
      const layout = tripSeatLayout(bus);
      const rows = request.familyRows ?? bus.familyRows ?? (bus.reverseOfTripId ? bus.reverseOf?.familyRows : null) ?? null;
      const singles = (rows != null ? singlesRangeFromFamilyRows(layout, rows) : null) ?? (await this.appSettings.tripSinglesRange(bus));
      const occupants = await seatOccupants(db as Prisma.TransactionClient, bus.id, units.map((unit) => unit.booking.id));
      const free = (await db.seat.findMany({ where: { tripId: bus.id, ...FREE_SEAT(now) }, select: { seatNumber: true } })).map((seat) => seat.seatNumber).filter((seat) => !reserved.has(seat));
      // A rider coming back on the target's own return needs the same number free there too.
      const backFree = returnTarget && bus.id === target.id
        ? new Set((await db.seat.findMany({ where: { tripId: returnTarget.id, ...FREE_SEAT(now) }, select: { seatNumber: true } })).map((seat) => seat.seatNumber))
        : null;
      const groups: MergeGroup[] = units.map((unit) => ({
        bookingId: unit.booking.id,
        category: unit.booking.category,
        passengers: unit.booking.passengers.map((p) => ({ id: p.id, name: p.fullName, gender: p.gender, seat: p.seatNumber })),
        ...(unit.ridesBackOnTarget && backFree && { allowed: (seat: string) => backFree.has(seat) }),
      }));
      const auto = planMergeSeating({ layout, free, occupants, singles, soloWomanRule, groups });
      // The employee's own arrangement wins where they gave one; it is checked as the plan's is.
      const seats = new Map(auto.seats);
      const problems: string[] = [];
      if (requested && Object.keys(requested).length) {
        const ids = new Set(groups.flatMap((group) => group.passengers.map((p) => p.id)));
        for (const [passengerId, seat] of Object.entries(requested)) if (ids.has(passengerId)) seats.set(passengerId, String(seat));
        const taken = new Map<string, string>();
        const freeSet = new Set(free);
        const placed = new Map<string, SeatOccupant>(occupants);
        for (const group of groups) {
          const soloWoman = group.passengers.length === 1 && group.passengers[0].gender === 'FEMALE';
          for (const p of group.passengers) {
            const seat = seats.get(p.id);
            if (!seat) continue;
            if (taken.has(seat)) problems.push(`المقعد ${seat} مختار لأكثر من راكب`);
            else if (!freeSet.has(seat)) problems.push(`المقعد ${seat} غير متاح في الرحلة ${bus.tripCode}`);
            else if (group.allowed && !group.allowed(seat)) problems.push(`المقعد ${seat} غير متاح في رحلة العودة ${returnTarget?.tripCode ?? ''}`);
            taken.set(seat, p.id);
            placed.set(seat, { gender: p.gender, soloWoman, bookingId: group.bookingId, passengerName: p.name });
          }
        }
        if (soloWomanRule) {
          for (const group of groups) {
            const others = new Map([...placed].filter(([, occupant]) => occupant.bookingId !== group.bookingId));
            const conflict = soloWomanConflict(layout, others, group.passengers.map((p) => ({ seat: seats.get(p.id) ?? null, gender: p.gender })), group.passengers.length);
            if (conflict) problems.push(conflict);
          }
        }
      }
      const unplaced = groups.filter((group) => group.passengers.some((p) => !seats.get(p.id))).map((group) => group.bookingId);
      return { bus, layout, singles, familyRows: rows, occupants, groups, seats, kept: auto.kept, unplaced, problems };
    };

    const main = await seating(target, moving(target.id), request.seats);
    // On the returns, the riders' numbers coming back with them are already the target's; R's own bookings fit around them.
    const back = returnTarget ? await seating(returnTarget, moving(returnTarget.id), request.returnSeats, new Set(units.filter((u) => u.ridesBackOnTarget).flatMap((u) => u.booking.passengers.map((p) => main.seats.get(p.id) ?? '')))) : null;

    const count = units.reduce((sum, unit) => sum + unit.booking.passengers.length, 0);
    const placedAll = !main.unplaced.length && !(back?.unplaced.length);
    checks.push({
      key: 'capacity',
      level: placedAll ? 'ok' : 'block',
      text: placedAll ? `السعة تكفي: ${count} راكبًا` : `لا مقاعد كافية في الباص لـ ${main.unplaced.length + (back?.unplaced.length ?? 0)} حجز بقواعد الإركاب`,
    });
    const reseated = [main, back].flatMap((side) => (side ? side.groups.flatMap((g) => g.passengers.filter((p) => side.seats.get(p.id) !== p.seat)) : [])).length;
    if (reseated) checks.push({ key: 'reseat', level: 'warn', text: `${reseated} ركاب لا تتوفر مقاعدهم الأصلية وسيُعاد إركابهم` });
    const points = new Set(target.boardingPoints.map((point) => point.name));
    const unmatched = units.filter((unit) => !unit.rider && unit.toTripId === target.id && unit.booking.boardingPointName && !points.has(unit.booking.boardingPointName)).length;
    if (unmatched) checks.push({ key: 'points', level: 'warn', text: `${unmatched} حجز نقطة صعوده غير موجودة في الرحلة ${target.tripCode}: تبقى باسمها وراجعها` });
    for (const problem of [...main.problems, ...(back?.problems ?? [])]) checks.push({ key: 'manual', level: 'block', text: problem });

    return { source, target, returnSource, returnTarget, units, main, back, checks, soloWomanRule, count, blocked: checks.some((check) => check.level === 'block') };
  }

  async preview(sourceId: string, request: MergeRequest) {
    const plan = await this.plan(this.prisma, sourceId, request);
    const side = (s: NonNullable<typeof plan.back>, trip: MergeTrip) => ({
      tripId: trip.id,
      tripCode: trip.tripCode,
      layout: s.layout,
      singlesFromSeat: s.singles.from,
      singlesToSeat: s.singles.to,
      familyRows: s.familyRows,
      locked: [...s.occupants].map(([seat, occupant]) => ({ seat, gender: occupant.gender, soloWoman: occupant.soloWoman, name: occupant.passengerName })),
      moving: plan.units
        .filter((unit) => unit.toTripId === trip.id)
        .map((unit) => ({
          bookingId: unit.booking.id,
          reference: unit.booking.bookingReference,
          category: unit.booking.category,
          rider: unit.rider,
          passengers: unit.booking.passengers.map((p) => ({ id: p.id, name: p.fullName, gender: p.gender, fromSeat: p.seatNumber, toSeat: s.seats.get(p.id) ?? null, kept: s.kept.has(p.id) })),
        })),
      unplaced: s.unplaced,
    });
    const targetCount = (await this.travellers(this.prisma, plan.target)).count;
    return {
      source: this.summary(plan.source, (await this.travellers(this.prisma, plan.source)).count),
      target: this.summary(plan.target, targetCount),
      kind: request.kind,
      soloWomanRule: plan.soloWomanRule,
      checks: plan.checks,
      canMerge: !plan.blocked,
      passengers: plan.count,
      afterMerge: targetCount + plan.units.filter((unit) => unit.toTripId === plan.target.id).reduce((sum, unit) => sum + unit.booking.passengers.length, 0),
      main: side(plan.main, plan.target),
      returnSide: plan.back && plan.returnTarget ? side(plan.back, plan.returnTarget) : null,
      keepReturn: request.kind === 'KEEP_RETURN' ? { tripId: plan.returnSource!.id, tripCode: plan.returnSource!.tripCode } : null,
    };
  }

  // ------------------------------------------------------------------ merging

  async merge(actor: Actor, sourceId: string, request: MergeRequest) {
    const secret = this.config.getOrThrow<string>('TICKET_SIGNING_SECRET');
    // Booking numbers for the return lines are taken outside the transaction, as every booking does (nextBookingNumber).
    const pre = await this.plan(this.prisma, sourceId, request);
    if (pre.blocked) throw new ConflictException(pre.checks.filter((check) => check.level === 'block').map((check) => check.text).join('، '));
    const references = await Promise.all(pre.units.filter((unit) => unit.rider || this.needsReturnLine(request.kind, unit)).map(() => nextBookingNumber(this.prisma)));

    const mergeId = await this.prisma.$transaction(async (tx) => {
      const tripIds = [sourceId, request.targetId, pre.returnSource?.id, pre.returnTarget?.id].filter((id): id is string => !!id);
      await lockTripsWithLinked(tx, tripIds);
      // Planned again under the locks: what was free a moment ago is what the merge now takes.
      const plan = await this.plan(tx, sourceId, request);
      if (plan.blocked) throw new ConflictException(plan.checks.filter((check) => check.level === 'block').map((check) => check.text).join('، '));
      const now = new Date();

      const record = await tx.tripMerge.create({
        data: {
          sourceTripId: plan.source.id,
          targetTripId: plan.target.id,
          kind: request.kind,
          money: request.money ?? 'TARGET',
          familyRows: plan.main.familyRows,
          soloWomanRule: plan.soloWomanRule,
          sourceStatus: plan.source.tripStatus,
          snapshot: {},
          passengers: plan.count,
          notify: request.notify ? (request.notify as Prisma.InputJsonValue) : Prisma.DbNull,
          createdById: actor.userId,
          createdByName: actor.name ?? null,
        },
      });
      const child =
        plan.returnSource && plan.returnTarget
          ? await tx.tripMerge.create({
              data: {
                parentId: record.id,
                sourceTripId: plan.returnSource.id,
                targetTripId: plan.returnTarget.id,
                kind: request.kind,
                money: request.money ?? 'TARGET',
                familyRows: plan.back?.familyRows ?? null,
                soloWomanRule: plan.soloWomanRule,
                sourceStatus: plan.returnSource.tripStatus,
                snapshot: {},
                passengers: plan.units.filter((unit) => unit.toTripId === plan.returnTarget!.id).reduce((sum, unit) => sum + unit.booking.passengers.length, 0),
                createdById: actor.userId,
                createdByName: actor.name ?? null,
              },
            })
          : null;
      const snapshots = new Map<string, Snapshot>([[record.id, { moved: [], legRows: [] }]]);
      if (child) snapshots.set(child.id, { moved: [], legRows: [] });
      const recordFor = (tripId: string) => (child && tripId === plan.returnTarget?.id ? child.id : record.id);
      let referenceIndex = 0;

      // 1. Return lines: riders of a merged return come back on the target; KEEP_RETURN riders on their own old return.
      for (const unit of plan.units) {
        const keepReturn = this.needsReturnLine(request.kind, unit);
        if (!unit.rider && !keepReturn) continue;
        const onTripId = unit.rider ? plan.target.id : plan.returnSource!.id;
        const seats = unit.booking.passengers.map((p) => (unit.rider ? plan.main.seats.get(p.id)! : p.seatNumber));
        const reference = references[referenceIndex++];
        // Bookings changed between the two plans: the numbers taken before the transaction no longer cover them.
        if (!reference) throw new ConflictException('تغيّرت حجوزات الرحلة أثناء الدمج، أعد المعاينة');
        const line = await this.createReturnLine(tx, actor, unit.booking, onTripId, seats, reference, recordFor(onTripId), secret);
        // A rider moved to the target takes its seats there; KEEP_RETURN riders' seats on their own return are theirs already.
        if (unit.rider) await this.claimSeats(tx, plan.target, seats.filter((seat): seat is string => !!seat), now);
        snapshots.get(record.id)!.legRows.push({ bookingId: line.id, forBookingId: unit.booking.id, tripId: onTripId, claimed: unit.rider, seats: seats.filter((seat): seat is string => !!seat), groupSet: line.groupSet, legSet: line.legSet });
      }

      // 2. Moving the bookings themselves, with new seats and tickets.
      for (const unit of plan.units) {
        if (unit.rider) continue;
        const bus = unit.toTripId === plan.target.id ? plan.target : plan.returnTarget!;
        const side = bus.id === plan.target.id ? plan.main : plan.back!;
        const seats = unit.booking.passengers.map((p) => side.seats.get(p.id)!);
        await this.claimSeats(tx, bus, seats, now);
        let linkedTaken = false;
        if (unit.ridesBackOnTarget) {
          await takeLinkedSeats(tx, bus.id, seats, FREE_SEAT(now), { ridesBack: true });
          linkedTaken = true;
        }
        const point = bus.boardingPoints.find((row) => row.name === unit.booking.boardingPointName);
        await tx.booking.update({
          where: { id: unit.booking.id },
          data: {
            tripId: bus.id,
            mergeId: recordFor(bus.id),
            ...(point ? { boardingPointId: point.id, boardingPointTime: point.time } : { boardingPointId: null }),
          },
        });
        for (const [index, p] of unit.booking.passengers.entries()) {
          await tx.bookingPassenger.update({ where: { id: p.id }, data: { seatNumber: seats[index] } });
          if (p.ticket) await this.reissueTicket(tx, p.ticket.id, bus.id, seats[index], secret);
        }
        await this.events.record(tx, {
          bookingId: unit.booking.id,
          action: 'TRIP_MERGED',
          actorId: actor.userId,
          before: { tripId: unit.booking.tripId, seats: unit.booking.passengers.map((p) => p.seatNumber) },
          after: { tripId: bus.id, tripCode: bus.tripCode, seats },
        });
        snapshots.get(recordFor(bus.id))!.moved.push({
          bookingId: unit.booking.id,
          fromTripId: unit.booking.tripId,
          toTripId: bus.id,
          boardingPoint: { id: unit.booking.boardingPointId, name: unit.booking.boardingPointName, time: unit.booking.boardingPointTime },
          passengers: unit.booking.passengers.map((p, index) => ({ id: p.id, from: p.seatNumber, to: seats[index] })),
          linkedTaken,
        });
      }

      // 3. The merged trips: marked, and so their bus, crew and sales are free; the bookings were moved, not cancelled.
      // No bus goes out for them, so no rent either (it comes back with an undo).
      snapshots.get(record.id)!.rent = { busRentalPrice: plan.source.busRentalPrice?.toString() ?? null };
      await tx.trip.update({ where: { id: plan.source.id }, data: { tripStatus: 'CANCELLED', mergedIntoId: plan.target.id, busRentalPrice: null } });
      if (child) {
        snapshots.get(child.id)!.rent = { busRentalPrice: plan.returnSource!.busRentalPrice?.toString() ?? null };
        await tx.trip.update({ where: { id: plan.returnSource!.id }, data: { tripStatus: 'CANCELLED', mergedIntoId: plan.returnTarget!.id, busRentalPrice: null } });
      }
      await recordTripStage(tx, [plan.source.id, ...(child ? [plan.returnSource!.id] : [])], { note: 'دمج الرحلة في رحلة أخرى' });

      // 4. Who hears of it: the moved customers with their new trip, seats and ticket; the crews of both buses.
      const notify = request.notify ?? {};
      if (notify.inApp !== false || notify.whatsapp !== false) {
        const extras = new Map<string, NotificationValues>();
        const busOf = (tripId: string) => (tripId === plan.target.id ? plan.target : tripId === plan.returnTarget?.id ? plan.returnTarget : null);
        const add = (bookingId: string, tripId: string) => {
          const bus = busOf(tripId);
          extras.set(bookingId, {
            busPlate: bus?.bus?.plateNumber ?? null,
            supervisorName: bus?.supervisors[0]?.user.name ?? null,
            supervisorPhone: bus?.supervisors[0]?.user.phone ?? null,
            mergeNote: notify.note?.trim() || null,
          });
        };
        for (const snapshot of snapshots.values()) {
          for (const moved of snapshot.moved) add(moved.bookingId, moved.toTripId);
          for (const line of snapshot.legRows) if (line.claimed) add(line.bookingId, line.tripId);
        }
        await this.notifications.toBookingOwnersEach(tx, 'TRIP_MERGED', extras, { inApp: notify.inApp !== false, whatsapp: notify.whatsapp !== false });
      }
      if (notify.crew !== false) {
        const pairs = [[plan.source, plan.target], ...(child ? [[plan.returnSource!, plan.returnTarget!]] : [])] as [MergeTrip, MergeTrip][];
        for (const [from, to] of pairs) {
          const joined = plan.units.filter((unit) => unit.toTripId === to.id).reduce((sum, unit) => sum + unit.booking.passengers.length, 0);
          await this.notifications.toTripCrew(tx, 'CREW_TRIP_MERGED_IN', to.id, { exceptUserId: actor.userId, extra: { mergedTripCode: from.tripCode, joinedCount: joined } });
          if (from.tripStatus === 'PUBLISHED') await this.notifications.toTripCrew(tx, 'CREW_TRIP_MERGED_AWAY', from.id, { exceptUserId: actor.userId, extra: { mergedTripCode: to.tripCode } });
        }
      }
      for (const [id, snapshot] of snapshots) await tx.tripMerge.update({ where: { id }, data: { snapshot: snapshot as unknown as Prisma.InputJsonValue } });
      return record.id;
    }, TX);
    return this.details(mergeId);
  }

  /** KEEP_RETURN: a way-there booking that rode back on its own trip's return keeps doing so, on a return line of its own. */
  private needsReturnLine(kind: TripMergeKind, unit: MoveUnit) {
    return kind === 'KEEP_RETURN' && !unit.rider && unit.booking.tripId !== unit.toTripId && ridesBack(unit.booking.kind) && unit.booking.leg !== 'RETURN' && !unit.ridesBackOnTarget;
  }

  /**
   * A return line: the booking's travellers on the trip they now come back on, at no price of its own (the journey's money
   * stays on its booking). Sharing the journey's group makes the way there ride back on this line rather than its own return.
   */
  private async createReturnLine(tx: Prisma.TransactionClient, actor: Actor, booking: MovingBooking, tripId: string, seats: (string | null)[], reference: string, mergeId: string, secret: string) {
    const groupSet = !booking.groupReference;
    const groupReference = booking.groupReference ?? `GRP-${randomCode(10)}`;
    const legSet = !booking.leg;
    if (groupSet || legSet) await tx.booking.update({ where: { id: booking.id }, data: { groupReference, ...(legSet && { leg: 'OUTBOUND' }) } });
    const line = await tx.booking.create({
      data: {
        bookingReference: reference,
        userId: booking.userId,
        tripId,
        status: booking.status === 'PENDING' ? 'PENDING' : 'CONFIRMED',
        groupReference,
        category: booking.category,
        source: booking.source,
        branchId: booking.branchId,
        sellingCityId: booking.sellingCityId,
        kind: booking.kind,
        leg: 'RETURN',
        serviceType: booking.serviceType,
        createdById: actor.userId,
        createdByName: actor.name ?? null,
        subtotal: 0,
        totalPrice: 0,
        mergeId,
        passengers: {
          create: booking.passengers.map((p, index) => ({
            fullName: p.fullName,
            phone: p.phone,
            nationalId: p.nationalId,
            gender: p.gender,
            nationality: p.nationality,
            birthDate: p.birthDate,
            position: p.position,
            seatNumber: seats[index] ?? null,
          })),
        },
      },
      include: { passengers: { orderBy: { position: 'asc' } } },
    });
    for (const p of line.passengers) {
      const ticketNumber = `TKT-${randomCode(10)}`;
      await tx.ticket.create({ data: { bookingId: line.id, passengerId: p.id, ticketNumber, signedToken: signTicketToken({ ticketNumber, tripId, seat: p.seatNumber }, secret) } });
    }
    return { id: line.id, groupSet, legSet };
  }

  /** Takes these seats on the trip and their places, refusing if any was taken meanwhile. */
  private async claimSeats(tx: Prisma.TransactionClient, trip: MergeTrip, seats: string[], now: Date) {
    if (!seats.length) return;
    const claimed = await tx.seat.updateMany({ where: { tripId: trip.id, seatNumber: { in: seats }, ...FREE_SEAT(now) }, data: { isBooked: true, heldByUserId: null, heldUntil: null } });
    if (claimed.count !== seats.length) throw new ConflictException(`بعض المقاعد في الرحلة ${trip.tripCode} لم تعد متاحة، أعد المعاينة`);
    await takeTripCapacity(tx, trip.id, trip.tripCode, seats.length);
  }

  /** Gives seats back on a trip, except any another traveller of it now holds. */
  private async releaseSeats(tx: Prisma.TransactionClient, tripId: string, seats: string[], exceptBookingIds: string[]) {
    if (!seats.length) return;
    const holders = await tx.bookingPassenger.findMany({
      where: { seatNumber: { in: seats }, cancelled: false, booking: { tripId, status: { not: 'CANCELLED' }, id: { notIn: exceptBookingIds } } },
      select: { seatNumber: true },
    });
    const held = new Set(holders.map((p) => p.seatNumber));
    const free = seats.filter((seat) => !held.has(seat));
    const released = await tx.seat.updateMany({ where: { tripId, seatNumber: { in: free }, isBooked: true }, data: { isBooked: false, heldByUserId: null, heldUntil: null } });
    if (released.count) await tx.trip.update({ where: { id: tripId }, data: { availableSeats: { increment: released.count } } });
  }

  /** A new number retires the old ticket: a saved copy of it stops working at the door. */
  private async reissueTicket(tx: Prisma.TransactionClient, ticketId: string, tripId: string, seat: string | null, secret: string) {
    const ticketNumber = `TKT-${randomCode(10)}`;
    await tx.ticket.update({ where: { id: ticketId }, data: { ticketNumber, signedToken: signTicketToken({ ticketNumber, tripId, seat }, secret) } });
  }

  // ------------------------------------------------------------------ undoing

  /** Puts everything back as it was before the merge: open until the target leaves, and while nobody moved has boarded. */
  async undo(actor: Actor, mergeId: string) {
    const secret = this.config.getOrThrow<string>('TICKET_SIGNING_SECRET');
    const found = await this.prisma.tripMerge.findUnique({ where: { id: mergeId }, select: { id: true, parentId: true } });
    if (!found) throw new NotFoundException('الدمج غير موجود');
    const rootId = found.parentId ?? found.id;
    await this.prisma.$transaction(async (tx) => {
      const root = await tx.tripMerge.findUnique({ where: { id: rootId }, include: { children: true } });
      if (!root || root.status !== 'DONE') throw new ConflictException('تم التراجع عن هذا الدمج من قبل');
      const records = [...root.children, root];
      await lockTripsWithLinked(tx, records.flatMap((row) => [row.sourceTripId, row.targetTripId]));
      const now = new Date();
      for (const row of records) {
        const target = await this.trip(tx, row.targetTripId);
        if (!notDeparted(target, now)) throw new ConflictException(`انطلقت الرحلة ${target.tripCode}: التراجع متاح حتى موعد الانطلاق فقط`);
        const snapshot = row.snapshot as unknown as Snapshot;
        const ids = [...snapshot.moved.map((m) => m.bookingId), ...snapshot.legRows.map((l) => l.bookingId)];
        const boarded = await tx.ticket.count({ where: { bookingId: { in: ids }, OR: [{ isBoarded: true }, { returnBoardedAt: { not: null } }] } });
        if (boarded) throw new ConflictException('صعد بعض الركاب المنقولين إلى الباص: لا يمكن التراجع عن الدمج');
      }

      for (const row of records) {
        const snapshot = row.snapshot as unknown as Snapshot;
        // Return lines go, giving back the seats they took.
        for (const line of snapshot.legRows) {
          const booking = await tx.booking.findUnique({ where: { id: line.bookingId }, select: { id: true, passengers: { select: { seatNumber: true } } } });
          if (!booking) continue;
          if (line.claimed) await this.releaseSeats(tx, line.tripId, booking.passengers.flatMap((p) => p.seatNumber ?? []), [booking.id]);
          await tx.ticket.deleteMany({ where: { bookingId: booking.id } });
          await tx.bookingPassenger.deleteMany({ where: { bookingId: booking.id } });
          await tx.booking.delete({ where: { id: booking.id } });
          if (line.groupSet || line.legSet) {
            await tx.booking.update({ where: { id: line.forBookingId }, data: { ...(line.groupSet && { groupReference: null }), ...(line.legSet && { leg: null }) } });
          }
        }
        // Moved bookings go back to their trip and seats, which the merged trip kept for them.
        const source = await this.trip(tx, row.sourceTripId);
        for (const moved of snapshot.moved) {
          const booking = await tx.booking.findUnique({ where: { id: moved.bookingId }, select: { id: true, tripId: true, status: true, passengers: { select: { id: true, seatNumber: true, cancelled: true, ticket: { select: { id: true } } } } } });
          if (!booking) continue;
          if (booking.tripId !== moved.toTripId) throw new ConflictException('نُقل أحد الحجوزات المدموجة إلى رحلة أخرى بعد الدمج: لا يمكن التراجع');
          const seatsNow = booking.passengers.flatMap((p) => p.seatNumber ?? []);
          await this.releaseSeats(tx, moved.toTripId, seatsNow, [booking.id]);
          if (moved.linkedTaken) await releaseLinkedSeats(tx, moved.toTripId, seatsNow);
          const before = new Map(moved.passengers.map((p) => [p.id, p.from]));
          await tx.booking.update({
            where: { id: booking.id },
            data: { tripId: moved.fromTripId, mergeId: null, boardingPointId: moved.boardingPoint.id, boardingPointName: moved.boardingPoint.name, boardingPointTime: moved.boardingPoint.time },
          });
          for (const p of booking.passengers) {
            const seat = before.get(p.id) ?? null;
            await tx.bookingPassenger.update({ where: { id: p.id }, data: { seatNumber: p.cancelled ? null : seat } });
            if (p.ticket) await this.reissueTicket(tx, p.ticket.id, moved.fromTripId, seat, secret);
          }
          // A traveller or booking cancelled while merged leaves their old seat on the merged trip free.
          const gone = booking.status === 'CANCELLED' ? moved.passengers.map((p) => p.from) : booking.passengers.filter((p) => p.cancelled).map((p) => before.get(p.id) ?? null);
          const freed = gone.filter((seat): seat is string => !!seat);
          if (freed.length) {
            const released = await tx.seat.updateMany({ where: { tripId: moved.fromTripId, seatNumber: { in: freed }, isBooked: true }, data: { isBooked: false } });
            if (released.count) await tx.trip.update({ where: { id: moved.fromTripId }, data: { availableSeats: { increment: released.count } } });
          }
          await this.events.record(tx, { bookingId: booking.id, action: 'TRIP_MERGE_UNDONE', actorId: actor.userId, after: { tripId: moved.fromTripId, tripCode: source.tripCode } });
        }
        await tx.trip.update({
          where: { id: row.sourceTripId },
          data: { tripStatus: row.sourceStatus, mergedIntoId: null, ...(snapshot.rent && { busRentalPrice: snapshot.rent.busRentalPrice === null ? null : new Prisma.Decimal(snapshot.rent.busRentalPrice) }) },
        });
        await recordTripStage(tx, [row.sourceTripId], { note: 'التراجع عن الدمج' });
        const back = snapshot.moved.map((moved) => moved.bookingId);
        const notify = (root.notify ?? {}) as MergeNotify;
        if (back.length && (notify.inApp !== false || notify.whatsapp !== false)) {
          await this.notifications.toBookingOwners(tx, 'TRIP_MERGE_UNDONE', back, {}, { inApp: notify.inApp !== false, whatsapp: notify.whatsapp !== false });
        }
        await tx.tripMerge.update({ where: { id: row.id }, data: { status: 'UNDONE', undoneAt: now, undoneById: actor.userId, undoneByName: actor.name ?? null } });
      }
    }, TX);
    return this.details(rootId);
  }

  // ------------------------------------------------------------------ records

  async details(mergeId: string) {
    const merge = await this.prisma.tripMerge.findUnique({
      where: { id: mergeId },
      include: {
        sourceTrip: { select: { id: true, tripCode: true, origin: true, destination: true, departureTime: true } },
        targetTrip: { select: { id: true, tripCode: true, origin: true, destination: true, departureTime: true, liveStatus: true, tripStatus: true, executedAt: true, totalSeats: true, availableSeats: true, bus: { select: { plateNumber: true } } } },
        children: { include: { sourceTrip: { select: { id: true, tripCode: true } }, targetTrip: { select: { id: true, tripCode: true } } } },
      },
    });
    if (!merge) throw new NotFoundException('الدمج غير موجود');
    const { snapshot: _snapshot, ...rest } = merge;
    return { ...rest, canUndo: merge.status === 'DONE' && !merge.parentId && notDeparted(merge.targetTrip) };
  }

  /** A trip's merges, in and out, newest first: for the trip's page and the trips list. */
  async forTrip(tripId: string) {
    const rows = await this.prisma.tripMerge.findMany({
      where: { OR: [{ sourceTripId: tripId }, { targetTripId: tripId }] },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    return Promise.all(rows.map((row) => this.details(row.id)));
  }
}
