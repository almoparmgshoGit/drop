import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, TripReportCategory, TripReportType } from '@prisma/client';
import { randomUUID } from 'crypto';
import { AppSettingsService } from '../../common/services/app-settings.service';
import { BookingEventsService } from '../../common/services/booking-events.service';
import { NotificationsService } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { RealtimeService } from '../../common/services/realtime.service';
import { SmsService } from '../../common/services/sms.service';
import { cityTripWhere, servedCity, tripInCity } from '../../common/utils/branch-city.util';
import { returningBookingIds } from '../../common/utils/linked-seats.util';
import { journeyLegs, journeyOwedByBooking, legOwed } from '../../common/utils/journey-money.util';
import { compareSeats, seatLabel } from '../../common/utils/seat-label.util';
import { inTravelOrder, minutesAfterDeparture } from '../../common/utils/trip-route.util';
import { TRIP_STATUS_SELECT, tripStatusActions, tripStatusView } from '../../common/utils/trip-status.util';
import { formatRiyadhTime, riyadhDate, riyadhDayRange } from '../../common/utils/time.util';
import { toSar } from '../bookings/bookings.service';
import { CashService } from '../cash/cash.service';
import { CollectionsService } from '../cash/collections.service';
import { INSPECTION_ITEMS } from '../crew-readiness/crew-readiness.service';
import { TripStatusService } from '../trip-status/trip-status.service';
import { shiftClock } from '../trips/trips.service';
import { OpsCommandDto, OpsCollectDto, OpsMovePointDto, OpsNotifyDto, OpsPointsDto, OpsPointsNotifyDto } from './operations.dto';

export interface OpsActor {
  userId: string;
  role: string;
  permissions: string[];
  name?: string | null;
}

/** The states the operations room sorts trips by, the same words the design uses. */
export type OpsState = 'road' | 'late' | 'board' | 'ready' | 'incomplete' | 'done';

const TRAVELLING = ['CONFIRMED', 'BOARDED', 'PENDING_CANCELLATION_REVIEW'] as const;
/** Bookings that ride and still may owe money; a booking under cancellation review is not chased for more. */
const OWING = ['CONFIRMED', 'BOARDED'] as const;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** A location this fresh is shown as live, like the tracking page. */
const LIVE_FOR_MS = 5 * MINUTE_MS;
/** On the road this long past the expected arrival, the trip is shown late. */
const LATE_ON_ROAD_MS = 30 * MINUTE_MS;
const LOG_LIMIT = 40;

const REPORT_TYPE_LABELS: Record<TripReportType, string> = {
  DELAY: 'تأخير',
  BREAKDOWN: 'عطل باص',
  ACCIDENT: 'حادث',
  PASSENGER: 'راكب',
  OTHER: 'بلاغ آخر',
};
const CATEGORY_LABELS: Partial<Record<TripReportCategory, string>> = { SOS: 'نداء استغاثة', HELP: 'طلب مساعدة' };
const COMPLAINT_CATEGORY_LABELS: Record<string, string> = { APP: 'شكوى على التطبيق', TRIP: 'شكوى على الرحلة', SUPERVISOR: 'شكوى على المشرف', BUS: 'شكوى على الباص', OTHER: 'شكوى' };
const COMPLAINT_PRIORITY: Record<string, string> = { URGENT: 'عاجل', HIGH: 'عالٍ', NORMAL: 'متوسط', LOW: 'منخفض' };
const CREW_ALERT_LABELS: Record<string, string> = { SUPERVISOR_APP_NOT_OPENED: 'المشرف لم يفتح التطبيق', TRACKING_SILENT: 'انقطاع التتبع' };

const reportPriority = (category: TripReportCategory, type: TripReportType) =>
  category === 'SOS' || type === 'ACCIDENT' ? 'عاجل' : category === 'HELP' || type === 'BREAKDOWN' ? 'عالٍ' : type === 'OTHER' ? 'منخفض' : 'متوسط';

const minutesLabel = (minutes: number) => (minutes < 60 ? `${minutes} دقيقة` : `${Math.floor(minutes / 60)} ساعة${minutes % 60 ? ` و${minutes % 60} دقيقة` : ''}`);

const TRIP_SELECT = {
  ...TRIP_STATUS_SELECT,
  origin: true,
  // The trip's owning city: an employee reaches the trips of their cities (permission-scope.util tripWhere).
  ownerCityId: true,
  destination: true,
  estimatedArrivalAt: true,
  reverseOfTripId: true,
  liveStatusAt: true,
  executedAt: true,
  bus: { select: { id: true, plateNumber: true, model: true } },
  drivers: { orderBy: { isPrimary: 'desc' }, select: { isPrimary: true, user: { select: { id: true, name: true, phone: true } } } },
  supervisors: {
    orderBy: { isPrimary: 'desc' },
    select: { isPrimary: true, manifestReceivedAt: true, custodyReceivedAt: true, readyConfirmedAt: true, user: { select: { id: true, name: true, phone: true } } },
  },
  inspectionPhotos: { select: { driverId: true, item: true, updatedAt: true } },
  currentBoardingPointId: true,
  boardingPoints: { select: { id: true, name: true, time: true, lat: true, lng: true, address: true, area: true } },
  location: { select: { lat: true, lng: true, speed: true, recordedAt: true, source: true } },
  statusUpdates: { orderBy: { createdAt: 'asc' }, select: { status: true, boardingPointId: true, pointName: true, createdAt: true } },
} satisfies Prisma.TripSelect;

const RIDER_SELECT = {
  /** إسناد التحصيل: the employee charged with collecting what the booking still owes. */
  collectionAssigneeName: true,
  id: true,
  tripId: true,
  updatedAt: true,
  bookingReference: true,
  source: true,
  packageId: true,
  customPackageId: true,
  status: true,
  boardingPointId: true,
  boardingPointName: true,
  branch: { select: { name: true } },
  user: { select: { name: true, phone: true } },
  payment: { select: { amount: true, walletAmount: true, status: true } },
  collections: { select: { amount: true } },
  passengers: {
    where: { cancelled: false },
    select: { id: true, fullName: true, phone: true, seatNumber: true, nationality: true, ticket: { select: { ticketNumber: true, isBoarded: true, returnBoardedAt: true, noShowAt: true, returnNoShowAt: true, status: true } } },
  },
} satisfies Prisma.BookingSelect;

type RiderBooking = Prisma.BookingGetPayload<{ select: typeof RIDER_SELECT }>;
type OpsTripRow = Prisma.TripGetPayload<{ select: typeof TRIP_SELECT }>;
type Person = { id: string; name: string; phone: string | null };

/** How long before a point's boarding time its passengers are asked to be there, as the boarding sheet prints it. */
const GATHER_BEFORE_MINUTES = 30;
type PointStage = 'done' | 'now' | 'next';
/** owed: what the rider's whole booking (all its records: outbound, return, stay) still owes, in halalas; legIds: those records. */
type Rider = { booking: RiderBooking; returning: boolean; owed: number; legIds: string[] };

const clockMinus = (time: string, minutes: number) => {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!match) return time;
  const total = (((Number(match[1]) * 60 + Number(match[2]) - minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
};

/** The point a booking boards at: by its id, or by name for bookings made before the points were last saved. */
const pointOfBooking = <P extends { id: string; name: string }>(points: P[], booking: { boardingPointId: string | null; boardingPointName: string | null }) =>
  points.find((point) => point.id === booking.boardingPointId) ?? (booking.boardingPointName ? points.find((point) => point.name === booking.boardingPointName) : undefined) ?? null;

/**
 * Boarding and money point by point, in the order the bus reaches them: which point is done, which the bus stands at and
 * which are ahead, who boarded, who missed it, and what is still owed there. A rider coming back on a reverse trip boards at
 * its first point (their booking's point belongs to the way out); a booking that names no point of the trip is «بلا نقطة».
 */
function boardByPoint(trip: OpsTripRow, riders: Rider[], now: Date) {
  const ordered = inTravelOrder(trip.boardingPoints);
  const reachedAt = (point: { id: string; name: string }) => trip.statusUpdates.find((row) => row.status === 'AT_POINT' && (row.boardingPointId === point.id || row.pointName === point.name))?.createdAt ?? null;
  const departed = trip.tripStatus === 'COMPLETED' || trip.liveStatus === 'ON_ROAD' || trip.liveStatus === 'ARRIVED' || trip.statusUpdates.some((row) => row.status === 'ON_ROAD');
  const currentIdx = trip.liveStatus === 'AT_POINT' ? ordered.findIndex((point) => point.id === trip.currentBoardingPointId) : -1;
  const lastReached = ordered.reduce((last, point, index) => (reachedAt(point) ? index : last), -1);
  const stageOf = (index: number): PointStage => {
    if (departed) return 'done';
    if (currentIdx >= 0) return index < currentIdx ? 'done' : index === currentIdx ? 'now' : 'next';
    return trip.liveStatus !== 'NOT_STARTED' && index <= lastReached ? 'done' : 'next';
  };

  type Row = { pax: number; up: number; absent: number; owed: number; owing: number };
  const empty = (): Row => ({ pax: 0, up: 0, absent: 0, owed: 0, owing: 0 });
  const tally = new Map<string | null, Row>([...ordered.map((point) => [point.id, empty()] as [string, Row]), [null, empty()]]);
  /** passengerId → its point and state, for the boarding list. */
  const placed = new Map<string, { pointId: string | null; absent: boolean }>();
  /** bookingId → halalas still owed, for the owner's row. */
  const owedBy = new Map<string, number>();
  for (const { booking, returning, owed } of riders) {
    const point = returning ? ordered[0] ?? null : pointOfBooking(ordered, booking);
    const index = point ? ordered.indexOf(point) : -1;
    const passed = point ? stageOf(index) === 'done' : departed;
    const row = tally.get(point?.id ?? null)!;
    for (const p of booking.passengers) {
      if (!p.ticket || p.ticket.status === 'CANCELLED') continue;
      const boarded = returning ? !!p.ticket.returnBoardedAt : p.ticket.isBoarded;
      const absent = !boarded && (passed || !!(returning ? p.ticket.returnNoShowAt : p.ticket.noShowAt));
      row.pax += 1;
      if (boarded) row.up += 1;
      if (absent) row.absent += 1;
      placed.set(p.id, { pointId: point?.id ?? null, absent });
    }
    if (!returning && (OWING as readonly string[]).includes(booking.status)) {
      const remaining = owed;
      if (remaining > 0) {
        row.owed += remaining;
        row.owing += 1;
        owedBy.set(booking.id, remaining);
      }
    }
  }

  const points = ordered.map((point, index) => {
    const at = reachedAt(point);
    const stage = stageOf(index);
    const row = tally.get(point.id)!;
    const due = new Date(trip.departureTime.getTime() + minutesAfterDeparture(point.time, trip.departureTime) * MINUTE_MS);
    const minutes = Math.round((due.getTime() - now.getTime()) / MINUTE_MS);
    const eta = stage === 'now' ? 'الباص في النقطة' : stage === 'done' ? (at ? `وصلها ${formatRiyadhTime(at)}` : 'تجاوزها الباص') : minutes > 0 ? `بعد ${minutesLabel(minutes)}` : `موعدها ${point.time}`;
    return {
      id: point.id,
      n: index + 1,
      name: point.name,
      time: point.time,
      arrive: clockMinus(point.time, GATHER_BEFORE_MINUTES),
      city: point.area?.trim() || trip.origin,
      address: point.address,
      lat: point.lat,
      lng: point.lng,
      isCurrent: point.id === trip.currentBoardingPointId,
      reached: !!at,
      reachedAt: at,
      stage,
      eta,
      pax: row.pax,
      up: row.up,
      absent: row.absent,
      left: row.pax - row.up - row.absent,
      owed: toSar(row.owed),
      owing: row.owing,
    };
  });
  const none = tally.get(null)!;
  return {
    points,
    unassigned: { pax: none.pax, up: none.up, absent: none.absent, left: none.pax - none.up - none.absent, owed: toSar(none.owed), owing: none.owing },
    placed,
    owedBy,
  };
}

@Injectable()
export class OperationsService {
  constructor(
    private prisma: PrismaService,
    private appSettings: AppSettingsService,
    private notifications: NotificationsService,
    private realtime: RealtimeService,
    private sms: SmsService,
    private cash: CashService,
    private collections: CollectionsService,
    private tripStatus: TripStatusService,
    private events: BookingEventsService,
  ) {}

  // ───────────────────────── the day ─────────────────────────

  private dayWindow(date?: string) {
    const day = date ?? riyadhDate(new Date());
    const range = riyadhDayRange(day);
    if (!range) throw new BadRequestException('تاريخ غير صالح');
    return { day, ...range };
  }

  /** The trips of a Riyadh day the room watches: leaving that day, plus (on today) any still on the road from before. */
  private async dayTrips(actor: OpsActor, date?: string) {
    const { day, start, end } = this.dayWindow(date);
    const isToday = day === riyadhDate(new Date());
    const city = await servedCity(this.prisma, actor);
    const window: Prisma.TripWhereInput = {
      tripStatus: { in: ['PUBLISHED', 'COMPLETED'] },
      OR: [
        { departureTime: { gte: start, lt: end } },
        ...(isToday ? [{ tripStatus: 'PUBLISHED' as const, liveStatus: { in: ['AT_POINT', 'ON_ROAD', 'STOPPED'] as ('AT_POINT' | 'ON_ROAD' | 'STOPPED')[] }, departureTime: { lt: start, gte: new Date(start.getTime() - 3 * DAY_MS) } }] : []),
      ],
    };
    const trips = await this.prisma.trip.findMany({
      where: { AND: [window, city ? cityTripWhere(city) : {}] },
      orderBy: { departureTime: 'asc' },
      take: 200,
      select: TRIP_SELECT,
    });
    return { day, trips };
  }

  /** Who travels on each trip and who boarded: its own bookings, and on a reverse the outbound's riders coming back. */
  private async ridersOf(trips: Pick<OpsTripRow, 'id' | 'reverseOfTripId' | 'tripStatus'>[]) {
    const ids = trips.map((trip) => trip.id);
    const own = await this.prisma.booking.findMany({ where: { tripId: { in: ids }, status: { in: [...TRAVELLING] } }, select: RIDER_SELECT });
    const byTrip = new Map<string, Rider[]>(ids.map((id) => [id, []]));
    for (const booking of own) byTrip.get(booking.tripId)!.push({ booking, returning: false, owed: 0, legIds: [booking.id] });
    for (const trip of trips.filter((row) => row.reverseOfTripId && ['PUBLISHED', 'COMPLETED'].includes(row.tripStatus))) {
      const bookingIds = await returningBookingIds(this.prisma, trip.reverseOfTripId!);
      if (bookingIds.length === 0) continue;
      const riders = await this.prisma.booking.findMany({ where: { id: { in: bookingIds } }, select: RIDER_SELECT });
      for (const booking of riders) byTrip.get(trip.id)!.push({ booking, returning: true, owed: 0, legIds: [booking.id] });
    }
    // Each booking is owed as one total over all its records (outbound, return, stay), never leg by leg.
    const journeys = await journeyOwedByBooking(this.prisma, [...byTrip.values()].flat().map((rider) => rider.booking.id));
    for (const rider of [...byTrip.values()].flat()) {
      const journey = journeys.get(rider.booking.id);
      if (journey) Object.assign(rider, journey);
    }
    return byTrip;
  }

  private custodianOf(trip: Pick<OpsTripRow, 'drivers' | 'supervisors'>): (Person & { role: 'مشرف' | 'سائق' }) | null {
    const supervisor = trip.supervisors[0]?.user;
    if (supervisor) return { ...supervisor, role: 'مشرف' };
    const driver = trip.drivers[0]?.user;
    return driver ? { ...driver, role: 'سائق' } : null;
  }

  /**
   * Each crew member's readiness from the team app: a supervisor is ready once they confirmed it, a driver once the bus's
   * photo check is complete (any of the trip's drivers may do it, as the team app counts it). It informs the office only.
   * `crewAlert` marks a trip not yet moving, within the window before departure (or past it), whose crew is not all ready.
   */
  private crewReadinessOf(trip: Pick<OpsTripRow, 'drivers' | 'supervisors' | 'inspectionPhotos' | 'liveStatus' | 'departureTime'>, state: OpsState, windowMinutes: number, now: Date) {
    const latestOf = (dates: Date[]) => (dates.length ? new Date(Math.max(...dates.map((date) => date.getTime()))) : null);
    const itemsDone = (photos: { item: string; updatedAt: Date }[]) => INSPECTION_ITEMS.filter((item) => photos.some((photo) => photo.item === item));
    // Only the drivers assigned now count, like the team app's checklist; a replaced driver's photos stay out.
    const driverIds = new Set(trip.drivers.map((row) => row.user.id));
    const photos = trip.inspectionPhotos.filter((photo) => driverIds.has(photo.driverId));
    const tripCheckDone = itemsDone(photos).length === INSPECTION_ITEMS.length;
    const tripCheckAt = tripCheckDone ? latestOf(photos.map((photo) => photo.updatedAt)) : null;
    const crew = [
      ...trip.supervisors.map((row) => ({
        ...row.user,
        role: 'SUPERVISOR' as const,
        ready: !!row.readyConfirmedAt,
        readyAt: row.readyConfirmedAt,
        manifestAt: row.manifestReceivedAt,
        custodyAt: row.custodyReceivedAt,
        photos: null as number | null,
      })),
      ...trip.drivers.map((row) => {
        const own = trip.inspectionPhotos.filter((photo) => photo.driverId === row.user.id);
        return {
          ...row.user,
          role: 'DRIVER' as const,
          ready: tripCheckDone,
          readyAt: tripCheckAt,
          manifestAt: null as Date | null,
          custodyAt: null as Date | null,
          photos: itemsDone(own).length,
        };
      }),
    ];
    const crewReady = crew.length > 0 && crew.every((member) => member.ready);
    const waiting = trip.liveStatus === 'NOT_STARTED' && state !== 'done';
    const crewAlert = waiting && !crewReady && trip.departureTime.getTime() - now.getTime() <= windowMinutes * MINUTE_MS;
    return { crew, crewReady, crewAlert, inspectionItems: INSPECTION_ITEMS.length };
  }

  /** One trip as the room shows it: its state, who rides, money still owed and what needs attention. */
  private describeTrip(trip: OpsTripRow, riders: Rider[], extra: { openIncidents: number; crewCash: number; crewCard: number; readyWindowMinutes?: number }, now: Date) {
    const view = tripStatusView(trip, now);
    const tickets = riders.flatMap(({ booking, returning }) =>
      booking.passengers.filter((p) => p.ticket?.status !== 'CANCELLED').map((p) => (returning ? !!p.ticket?.returnBoardedAt : !!p.ticket?.isBoarded)),
    );
    const total = tickets.length;
    const boarded = tickets.filter(Boolean).length;
    const scheduledArrival = trip.estimatedArrivalAt ?? trip.arrivalTime;
    const departedAt = trip.statusUpdates.find((row) => row.status === 'ON_ROAD')?.createdAt ?? (trip.liveStatus === 'ON_ROAD' ? trip.liveStatusAt : null);
    const startedAt = trip.statusUpdates.find((row) => row.status === 'AT_POINT')?.createdAt ?? null;
    const missing = [!trip.bus && 'باص', trip.drivers.length === 0 && 'سائق', trip.supervisors.length === 0 && 'مشرف', trip.boardingPoints.length === 0 && 'نقاط التجمع'].filter(Boolean) as string[];
    const readiness = Math.round(((4 - missing.length) / 4) * 100);
    const done = view.key === 'COMPLETED';

    let state: OpsState;
    if (done) state = 'done';
    else if (trip.liveStatus === 'STOPPED') state = 'late';
    else if (trip.liveStatus === 'AT_POINT') state = 'board';
    else if (trip.liveStatus === 'ON_ROAD') state = now.getTime() > scheduledArrival.getTime() + LATE_ON_ROAD_MS ? 'late' : 'road';
    else if (!trip.bus || trip.drivers.length === 0) state = 'incomplete';
    else if (trip.departureTime <= now) state = 'late';
    else state = 'ready';

    // How far along by time: what share of the planned drive has passed since the bus left.
    const plannedMs = Math.max(scheduledArrival.getTime() - trip.departureTime.getTime(), MINUTE_MS);
    const progress = done ? 100 : departedAt && trip.liveStatus !== 'AT_POINT' ? Math.min(99, Math.max(0, Math.round(((now.getTime() - departedAt.getTime()) / plannedMs) * 100))) : 0;
    const expectedArrival = departedAt && !done ? new Date(Math.max(departedAt.getTime() + plannedMs, now.getTime())) : scheduledArrival;
    const location = trip.location
      ? { lat: trip.location.lat, lng: trip.location.lng, speedKmh: trip.location.speed === null ? null : Math.round(trip.location.speed * 3.6), recordedAt: trip.location.recordedAt, source: trip.location.source, isLive: now.getTime() - trip.location.recordedAt.getTime() <= LIVE_FOR_MS }
      : null;

    const ago = (date: Date) => {
      const minutes = Math.max(0, Math.round((now.getTime() - date.getTime()) / MINUTE_MS));
      return minutes < 1 ? 'الآن' : `قبل ${minutesLabel(minutes)}`;
    };
    let note: string;
    // When and by whom it became executed; one nobody recorded arriving says so instead of inventing an arrival time.
    if (done) note = trip.liveStatus === 'ARRIVED' ? `منفذة · وصلت ${formatRiyadhTime(trip.liveStatusAt ?? scheduledArrival)}` : `منفذة · لم يُسجَّل وقت الوصول${trip.stageByName ? ` · ${trip.stageByName}` : ''}`;
    else if (trip.liveStatus === 'STOPPED') note = `${view.label}${trip.stopNote ? ` · ${trip.stopNote}` : ''}`;
    else if (trip.liveStatus === 'AT_POINT') note = `الحافلة في ${trip.currentBoardingPoint?.name ?? 'نقطة التجمع'}${startedAt ? ` منذ ${formatRiyadhTime(startedAt)}` : ''} · الانطلاق ${formatRiyadhTime(trip.departureTime)}`;
    else if (trip.liveStatus === 'ON_ROAD') {
      const lastPoint = [...trip.statusUpdates].reverse().find((row) => row.pointName)?.pointName;
      note = location ? `آخر موقع ${ago(location.recordedAt)}${lastPoint ? ` · بعد ${lastPoint}` : ''}` : 'في الطريق · لا يصل موقع الحافلة';
      if (state === 'late') note = `تجاوزت موعد الوصول ${formatRiyadhTime(scheduledArrival)} · ${note}`;
    } else if (missing.length) note = `الجاهزية ${readiness}% · ينقص: ${missing.join('، ')}`;
    else note = `الجاهزية 100% · الانطلاق ${formatRiyadhTime(trip.departureTime)}`;
    if (state === 'late' && trip.liveStatus === 'NOT_STARTED') {
      note = `تجاوزت موعد الانطلاق بـ ${minutesLabel(Math.round((now.getTime() - trip.departureTime.getTime()) / MINUTE_MS))} ولم تنطلق${missing.length ? ` · ينقص: ${missing.join('، ')}` : ''}`;
    }
    if (view.delayLabel && trip.liveStatus === 'NOT_STARTED') note = `${view.delayLabel}${view.delayReason ? ` (${view.delayReason})` : ''} · ${note}`;

    const owed = riders
      .filter(({ returning, booking }) => !returning && (OWING as readonly string[]).includes(booking.status))
      .reduce((sum, { owed }) => sum + owed, 0);
    const byPoint = boardByPoint(trip, riders, now);
    const custodian = this.custodianOf(trip);
    const drivers = trip.drivers.map((row) => row.user);
    const supervisors = trip.supervisors.map((row) => row.user);

    return {
      id: trip.id,
      tripCode: trip.tripCode,
      origin: trip.origin,
      destination: trip.destination,
      departureTime: trip.departureTime,
      scheduledArrivalAt: scheduledArrival,
      expectedArrivalAt: expectedArrival,
      state,
      statusLabel: view.label,
      statusKey: view.key,
      stage: view.stage,
      stageLabel: view.stageLabel,
      stageTone: view.stageTone,
      stageAlert: view.stageAlert,
      stageAt: view.stageAt,
      stageByName: view.stageByName,
      liveStatus: trip.liveStatus,
      bus: trip.bus,
      drivers,
      supervisors,
      custodian,
      total,
      boarded,
      notBoarded: total - boarded,
      /** Seats still on sale, for the team app's «مقاعد متبقية». */
      availableSeats: trip.availableSeats,
      progress,
      location,
      note,
      missing,
      readiness,
      /** When the supervisor confirmed the crew ready in the team app: it informs the office and never blocks the trip. */
      crewReadyAt: trip.supervisors.find((row) => row.readyConfirmedAt)?.readyConfirmedAt ?? null,
      ...this.crewReadinessOf(trip, state, extra.readyWindowMinutes ?? 60, now),
      delayMinutes: view.delayMinutes,
      /** Halalas still owed on the trip's own bookings. */
      unpaid: toSar(owed),
      crewCash: extra.crewCash,
      crewCard: extra.crewCard,
      openIncidents: extra.openIncidents,
      currentPointName: trip.currentBoardingPoint?.name ?? null,
      /**
       * The gathering points in travel order with where the crew said the bus was (for the map and the real distance
       * driven), and each point's boarding and money still owed there.
       */
      points: byPoint.points,
      unassigned: byPoint.unassigned,
    };
  }

  private async incidentCounts(tripIds: string[]) {
    if (tripIds.length === 0) return new Map<string, number>();
    const [reports, complaints, alerts] = await Promise.all([
      this.prisma.tripReport.groupBy({ by: ['tripId'], where: { tripId: { in: tripIds }, status: { not: 'RESOLVED' } }, _count: true }),
      this.prisma.customerComplaint.groupBy({ by: ['tripId'], where: { tripId: { in: tripIds }, status: 'OPEN' }, _count: true }),
      this.prisma.tripCrewAlert.groupBy({ by: ['tripId'], where: { tripId: { in: tripIds }, resolvedAt: null }, _count: true }),
    ]);
    const counts = new Map<string, number>();
    for (const row of [...reports, ...complaints, ...alerts]) if (row.tripId) counts.set(row.tripId, (counts.get(row.tripId) ?? 0) + row._count);
    return counts;
  }

  private async crewMoney(tripIds: string[]) {
    const rows = tripIds.length
      ? await this.prisma.crewCollection.groupBy({ by: ['tripId', 'method'], where: { tripId: { in: tripIds } }, _sum: { amount: true } })
      : [];
    const money = new Map<string, { cash: number; card: number }>();
    for (const row of rows) {
      const entry = money.get(row.tripId) ?? { cash: 0, card: 0 };
      if (row.method === 'CASH') entry.cash += Number(row._sum.amount ?? 0);
      else entry.card += Number(row._sum.amount ?? 0);
      money.set(row.tripId, entry);
    }
    return money;
  }

  async day(actor: OpsActor, date?: string) {
    const now = new Date();
    const { day, trips } = await this.dayTrips(actor, date);
    const ids = trips.map((trip) => trip.id);
    const [riders, incidents, money, openReports, readyWindowMinutes] = await Promise.all([
      this.ridersOf(trips),
      this.incidentCounts(ids),
      this.crewMoney(ids),
      this.prisma.tripReport.count({ where: { status: 'OPEN', OR: [{ tripId: { in: ids } }, { category: 'SOS' }] } }),
      // The same window the crew watchdog starts checking the supervisor's app in.
      this.appSettings.number('supervisorAppCheckBeforeMinutes'),
    ]);
    const items = trips.map((trip) =>
      this.describeTrip(trip, riders.get(trip.id) ?? [], {
        openIncidents: incidents.get(trip.id) ?? 0,
        crewCash: money.get(trip.id)?.cash ?? 0,
        crewCard: money.get(trip.id)?.card ?? 0,
        readyWindowMinutes,
      }, now),
    );
    // The system's own alarm: a trip past its departure that has not left counts as an open incident too.
    const lateToLeave = items.filter((trip) => trip.state === 'late' && trip.liveStatus === 'NOT_STARTED').length;
    return {
      date: day,
      serverTime: now,
      trips: items,
      openIncidents: [...incidents.values()].reduce((sum, count) => sum + count, 0) + lateToLeave,
      openReports,
      readyWindowMinutes,
    };
  }

  // ───────────────────────── control room ─────────────────────────

  private async readTrip(id: string) {
    const trip = await this.prisma.trip.findUnique({ where: { id }, select: TRIP_SELECT });
    if (!trip) throw new NotFoundException('الرحلة غير موجودة');
    return trip;
  }

  async control(actor: OpsActor, id: string) {
    const now = new Date();
    const trip = await this.readTrip(id);
    const city = await servedCity(this.prisma, actor);
    if (city && !tripInCity(trip, city)) throw new ForbiddenException('هذه الرحلة خارج نطاق مدينتك');
    const [riders, incidents, money, crewRows, log, trackingGraceHours, readyWindowMinutes, myDrawer] = await Promise.all([
      this.ridersOf([trip]).then((map) => map.get(trip.id) ?? []),
      this.incidentCounts([trip.id]),
      this.crewMoney([trip.id]),
      this.prisma.crewCollection.findMany({ where: { tripId: trip.id }, orderBy: { createdAt: 'asc' } }),
      this.logOf(trip.id),
      this.appSettings.number('trackingClosesAfterHours'),
      this.appSettings.number('supervisorAppCheckBeforeMinutes'),
      this.cash.ownDrawerToday(actor.userId),
    ]);
    const base = this.describeTrip(trip, riders, { openIncidents: incidents.get(trip.id) ?? 0, crewCash: money.get(trip.id)?.cash ?? 0, crewCard: money.get(trip.id)?.card ?? 0, readyWindowMinutes }, now);

    const { placed, owedBy } = boardByPoint(trip, riders, now);
    const passengers = riders
      .flatMap(({ booking, returning }) =>
        booking.passengers
          .filter((p) => p.ticket && p.ticket.status !== 'CANCELLED')
          .map((p, index) => ({
            passengerId: p.id,
            bookingId: booking.id,
            bookingUpdatedAt: booking.updatedAt,
            bookingReference: booking.bookingReference,
            name: p.fullName,
            phone: p.phone ?? booking.user.phone,
            seat: seatLabel(p.seatNumber),
            seatNumber: p.seatNumber,
            source: booking.packageId || booking.customPackageId ? 'حجز باقة' : booking.source === 'BRANCH' ? `مكتب ${booking.branch?.name ?? ''}`.trim() : 'تطبيق العملاء',
            boarded: returning ? !!p.ticket!.returnBoardedAt : !!p.ticket!.isBoarded,
            returning,
            ticketNumber: p.ticket!.ticketNumber,
            nationality: p.nationality,
            /** The gathering point the passenger boards at; null when the booking names none of the trip's points. */
            pointId: placed.get(p.id)?.pointId ?? null,
            /** Did not board at a point the bus already left (or was marked a no-show). */
            absent: placed.get(p.id)?.absent ?? false,
            /** What the booking still owes, shown once on its first passenger so a point's total is not counted twice. */
            remaining: index === 0 ? toSar(owedBy.get(booking.id) ?? 0) : 0,
            /** إسناد التحصيل: who is charged with collecting that remaining, on the same first passenger. */
            collectionAssignee: index === 0 && owedBy.get(booking.id) ? booking.collectionAssigneeName : null,
          })),
      )
      .sort((a, b) => compareSeats(a.seatNumber, b.seatNumber));

    // Money on the bus: each own booking still owing, and every booking the crew already collected for on this trip.
    const crewByBooking = new Map<string, typeof crewRows>();
    for (const row of crewRows) crewByBooking.set(row.bookingId, [...(crewByBooking.get(row.bookingId) ?? []), row]);
    const payRows = riders
      .filter(({ returning, booking }) => !returning && (OWING as readonly string[]).includes(booking.status))
      .map(({ booking, owed, legIds }) => {
        // The whole booking's balance, and what the crew took for any of its records (a payment covering the return too).
        const remaining = toSar(owed);
        const crew = legIds.flatMap((id) => crewByBooking.get(id) ?? []);
        const seats = booking.passengers.map((p) => p.seatNumber).filter(Boolean).sort((a, b) => compareSeats(a, b));
        return {
          bookingId: booking.id,
          bookingReference: booking.bookingReference,
          name: booking.passengers[0]?.fullName ?? booking.user.name,
          phone: booking.passengers[0]?.phone ?? booking.user.phone,
          seats: seats.length ? seats.join('، ') : seatLabel(null),
          remaining,
          /** إسناد التحصيل: the employee charged with collecting it, if any. */
          collectionAssignee: booking.collectionAssigneeName,
          cash: crew.filter((row) => row.method === 'CASH').reduce((sum, row) => sum + Number(row.amount), 0),
          card: crew.filter((row) => row.method !== 'CASH').reduce((sum, row) => sum + Number(row.amount), 0),
          handed: crew.filter((row) => row.method === 'CASH').every((row) => !!row.handedAt),
        };
      })
      .filter((row) => row.remaining > 0 || row.cash > 0 || row.card > 0);
    const unhandedCash = crewRows.filter((row) => row.method === 'CASH' && !row.handedAt).reduce((sum, row) => sum + Number(row.amount), 0);

    return {
      ...base,
      boardingPoints: inTravelOrder(trip.boardingPoints),
      actions: tripStatusActions(trip, actor.permissions, { trackingGraceHours }),
      passengers,
      collection: {
        custodian: base.custodian,
        due: toSar(Math.round((base.unpaid + base.crewCash + base.crewCard) * 100)),
        cash: base.crewCash,
        card: base.crewCard,
        left: base.unpaid,
        unhandedCash,
        rows: payRows,
        /** The viewer's own cashier box open today: «إلى صندوقي» takes cash into it. */
        myDrawer,
      },
      log,
    };
  }

  /** The room's own log of this trip, with the crew's and office's status changes beside it, newest first. */
  private async logOf(tripId: string) {
    const [own, statuses] = await Promise.all([
      this.prisma.tripOpsLog.findMany({ where: { tripId }, orderBy: { createdAt: 'desc' }, take: LOG_LIMIT }),
      this.prisma.tripStatusUpdate.findMany({ where: { tripId }, orderBy: { createdAt: 'desc' }, take: LOG_LIMIT, select: { id: true, status: true, pointName: true, actorName: true, createdAt: true } }),
    ]);
    const STATUS_TEXT: Record<string, string> = { NOT_STARTED: 'أُعيدت «لم تنطلق»', AT_POINT: 'الحافلة في نقطة تجمع', ON_ROAD: 'الحافلة في الطريق', ARRIVED: 'وصلت الرحلة', STOPPED: 'توقفت الرحلة' };
    return [
      ...own.map((row) => ({ id: row.id, at: row.createdAt, kind: row.kind, text: row.text, detail: row.detail, by: row.actorName, source: 'room' as const })),
      ...statuses.map((row) => ({
        id: row.id,
        at: row.createdAt,
        kind: `STATUS_${row.status}`,
        text: `${STATUS_TEXT[row.status] ?? row.status}${row.pointName ? ` · ${row.pointName}` : ''}`,
        detail: null,
        by: row.actorName,
        source: 'status' as const,
      })),
    ]
      .sort((a, b) => b.at.getTime() - a.at.getTime())
      .slice(0, LOG_LIMIT);
  }

  private async nameOf(actor: OpsActor) {
    if (actor.name) return actor.name;
    return (await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } }))?.name ?? null;
  }

  private async record(tripId: string, actor: OpsActor, kind: string, text: string, detail?: string | null) {
    await this.prisma.tripOpsLog.create({ data: { tripId, kind, text, detail: detail ?? null, actorId: actor.userId, actorName: await this.nameOf(actor) } });
    this.realtime.tripChanged(tripId);
  }

  /**
   * A command from the room. Status commands go through the trip's own status service, so passengers, crew and the
   * system react exactly as when the crew sets them; the rest reach the crew's phones as a notification.
   */
  async command(actor: OpsActor, tripId: string, dto: OpsCommandDto) {
    const trip = await this.readTrip(tripId);
    const name = await this.nameOf(actor);
    const toCrew = async (message: string) => {
      await this.prisma.$transaction((tx) => this.notifications.toTripCrew(tx, 'OFFICE_CREW_NOTICE', tripId, { exceptUserId: actor.userId, extra: { senderName: name, message } }));
    };
    switch (dto.kind) {
      case 'START_BOARDING': {
        await this.tripStatus.apply(actor, tripId, { action: 'START' });
        await this.record(tripId, actor, dto.kind, 'بدء الصعود', 'الحافلة في أول نقطة تجمع ومسح التذاكر مفتوح');
        break;
      }
      case 'DEPART': {
        await this.tripStatus.apply(actor, tripId, { action: 'ON_ROAD' });
        await this.record(tripId, actor, dto.kind, 'إغلاق الصعود والانطلاق');
        break;
      }
      case 'AT_POINT': {
        if (!dto.boardingPointId) throw new BadRequestException('اختر نقطة التجمع');
        await this.tripStatus.apply(actor, tripId, { action: 'AT_POINT', boardingPointId: dto.boardingPointId });
        const point = trip.boardingPoints.find((row) => row.id === dto.boardingPointId);
        await this.record(tripId, actor, dto.kind, `الحافلة في ${point?.name ?? 'نقطة التجمع'}`);
        break;
      }
      case 'ARRIVE': {
        await this.tripStatus.apply(actor, tripId, { action: 'ARRIVED' });
        await this.record(tripId, actor, dto.kind, 'تأكيد الوصول وإنهاء الرحلة');
        break;
      }
      case 'EMERGENCY': {
        const note = dto.note?.trim();
        if (!note) throw new BadRequestException('اكتب سبب تنبيه الطوارئ');
        await this.tripStatus.apply(actor, tripId, { action: 'STOP', stopReason: 'EMERGENCY', note });
        await toCrew(`تنبيه طوارئ من غرفة التحكم: ${note}`);
        await this.record(tripId, actor, dto.kind, 'تنبيه طوارئ', note);
        break;
      }
      case 'RESUME': {
        await this.tripStatus.apply(actor, tripId, { action: 'RESUME' });
        await this.record(tripId, actor, dto.kind, 'استئناف الرحلة');
        break;
      }
      case 'DELAY': {
        if (!dto.minutes) throw new BadRequestException('حدد مدة التأخير بالدقائق');
        await this.tripStatus.apply(actor, tripId, { action: 'DELAY', minutes: dto.minutes, note: dto.note });
        await this.record(tripId, actor, dto.kind, `تأخير الانطلاق ${minutesLabel(Math.abs(dto.minutes))}`, dto.note);
        break;
      }
      case 'REST_STOP': {
        if (!['AT_POINT', 'ON_ROAD'].includes(trip.liveStatus)) throw new ConflictException('الاستراحة لرحلة انطلقت ولم تصل');
        const minutes = dto.minutes ?? 15;
        if (minutes < 5 || minutes > 180) throw new BadRequestException('مدة الاستراحة بين 5 و180 دقيقة');
        const place = dto.place?.trim();
        const message = `توقف استراحة ${minutesLabel(minutes)}${place ? ` في ${place}` : ''}.`;
        await toCrew(`${message}${dto.note ? ` ${dto.note}` : ''}`);
        if (dto.notifyPassengers) await this.notifyPassengers(trip, 'all', `سنتوقف للاستراحة ${minutesLabel(minutes)}${place ? ` في ${place}` : ''}. نرجو العودة للحافلة في الموعد.`, { app: true });
        await this.record(tripId, actor, dto.kind, message, dto.notifyPassengers ? 'أُبلغ الطاقم والركاب' : 'أُبلغ الطاقم');
        break;
      }
      case 'CHANGE_STOP': {
        const place = dto.place?.trim();
        if (!place) throw new BadRequestException('اكتب نقطة التوقف الجديدة');
        const link = dto.mapUrl?.trim();
        await toCrew(`نقطة التوقف الجديدة: ${place}${link ? ` · الموقع: ${link}` : ''}${dto.note ? ` · ${dto.note}` : ''}`);
        await this.record(tripId, actor, dto.kind, `تغيير نقطة التوقف إلى ${place}`, link ?? dto.note);
        break;
      }
      case 'CALL_DRIVER':
      case 'CALL_SUPERVISOR': {
        const people = dto.kind === 'CALL_DRIVER' ? trip.drivers : trip.supervisors;
        const person = people[0]?.user;
        if (!person) throw new ConflictException(dto.kind === 'CALL_DRIVER' ? 'لا يوجد سائق لهذه الرحلة' : 'لا يوجد مشرف لهذه الرحلة');
        await this.record(tripId, actor, dto.kind, `اتصال ب${dto.kind === 'CALL_DRIVER' ? 'السائق' : 'المشرف'} ${person.name}`, person.phone);
        return { phone: person.phone, name: person.name };
      }
      case 'CREW_MESSAGE': {
        const note = dto.note?.trim();
        if (!note) throw new BadRequestException('اكتب نص الرسالة');
        await toCrew(note);
        await this.record(tripId, actor, dto.kind, 'رسالة للطاقم', note);
        break;
      }
      default:
        throw new BadRequestException('أمر غير معروف');
    }
    return { ok: true };
  }

  // ───────────────────────── notifications ─────────────────────────

  async notifyOptions() {
    const [passengerTemplate, crewTemplate, smsEnabled] = await Promise.all([
      this.prisma.notificationTemplate.findUnique({ where: { event: 'OFFICE_TRIP_NOTICE' }, select: { isActive: true, whatsappEnabled: true } }),
      this.prisma.notificationTemplate.findUnique({ where: { event: 'OFFICE_CREW_NOTICE' }, select: { isActive: true, whatsappEnabled: true } }),
      this.sms.isEnabled(),
    ]);
    return {
      app: passengerTemplate?.isActive ?? true,
      whatsapp: !!passengerTemplate?.whatsappEnabled,
      sms: smsEnabled,
      crewApp: crewTemplate?.isActive ?? true,
    };
  }

  /** Who a notice reaches on the trip: every rider, those who boarded, or those who did not; of one gathering point when given. */
  private async passengerTargets(trip: OpsTripRow, target: 'all' | 'up' | 'down', pointId?: string) {
    const riders = (await this.ridersOf([trip])).get(trip.id) ?? [];
    const ordered = inTravelOrder(trip.boardingPoints);
    const bookingIds = new Set<string>();
    const phones: string[] = [];
    for (const { booking, returning } of riders) {
      if (pointId && (returning ? ordered[0]?.id : pointOfBooking(ordered, booking)?.id) !== pointId) continue;
      const chosen = booking.passengers.filter((p) => {
        if (!p.ticket || p.ticket.status === 'CANCELLED') return false;
        const boarded = returning ? !!p.ticket.returnBoardedAt : p.ticket.isBoarded;
        return target === 'all' || (target === 'up' ? boarded : !boarded);
      });
      if (chosen.length === 0) continue;
      bookingIds.add(booking.id);
      phones.push(...chosen.map((p) => p.phone ?? booking.user.phone ?? ''), booking.user.phone ?? '');
    }
    return { bookingIds: [...bookingIds], phones };
  }

  private async notifyPassengers(trip: OpsTripRow, target: 'all' | 'up' | 'down', message: string, channels: { app?: boolean; whatsapp?: boolean; sms?: boolean }, pointId?: string) {
    const { bookingIds, phones } = await this.passengerTargets(trip, target, pointId);
    if (bookingIds.length === 0) return { bookings: 0, sms: null };
    if (channels.app || channels.whatsapp) {
      await this.prisma.$transaction(
        (tx) => this.notifications.toBookingOwners(tx, 'OFFICE_TRIP_NOTICE', bookingIds, { message }, { inApp: !!channels.app, whatsapp: !!channels.whatsapp }),
        { timeout: 30_000 },
      );
    }
    const sms = channels.sms ? await this.sms.send(phones, `دروب الهجرة · رحلة ${trip.tripCode}: ${message}`) : null;
    return { bookings: bookingIds.length, sms };
  }

  async notify(actor: OpsActor, tripId: string, dto: OpsNotifyDto) {
    const trip = await this.readTrip(tripId);
    const message = dto.message.trim();
    if (!dto.channels.app && !dto.channels.whatsapp && !dto.channels.sms) throw new BadRequestException('اختر قناة واحدة على الأقل');
    if (dto.channels.sms && !(await this.sms.isEnabled())) throw new ConflictException('لم يُربط مزوّد SMS بعد: اربطه من الإعدادات ثم الربط والتكاملات');
    const TARGET_LABEL = { all: 'الرحلة كاملة', up: 'من صعد', down: 'من لم يصعد', crew: 'السائق والمشرف' } as const;
    if (dto.target === 'crew') {
      const name = await this.nameOf(actor);
      await this.prisma.$transaction((tx) => this.notifications.toTripCrew(tx, 'OFFICE_CREW_NOTICE', tripId, { exceptUserId: actor.userId, extra: { senderName: name, message } }));
      let sms = null;
      if (dto.channels.sms) sms = await this.sms.send([...trip.drivers, ...trip.supervisors].map((row) => row.user.phone), `دروب الهجرة · غرفة التحكم · رحلة ${trip.tripCode}: ${message}`);
      await this.record(tripId, actor, 'NOTICE', `إشعار إلى ${TARGET_LABEL.crew}`, message);
      return { recipients: trip.drivers.length + trip.supervisors.length, sms };
    }
    const point = dto.boardingPointId ? trip.boardingPoints.find((row) => row.id === dto.boardingPointId) : undefined;
    if (dto.boardingPointId && !point) throw new NotFoundException('نقطة التجمع ليست من نقاط هذه الرحلة');
    const result = await this.notifyPassengers(trip, dto.target, message, dto.channels, point?.id);
    if (result.bookings === 0) throw new ConflictException('لا يوجد ركاب في هذه الفئة');
    const channels = [dto.channels.app && 'التطبيق', dto.channels.whatsapp && 'واتساب', dto.channels.sms && 'SMS'].filter(Boolean).join('، ');
    await this.record(tripId, actor, 'NOTICE', `إشعار إلى ${TARGET_LABEL[dto.target]}${point ? ` في نقطة ${point.name}` : ''} (${result.bookings} حجز) عبر ${channels}`, message);
    return { recipients: result.bookings, sms: result.sms };
  }

  // ───────────────────────── collection & custody ─────────────────────────

  /**
   * Records money the trip's supervisor (or driver) took on the bus for an unpaid booking. The booking is paid in full at
   * once, by the same code as a branch collection; cash stays the holder's custody until a cashier receives it.
   */
  async collect(actor: OpsActor, tripId: string, dto: OpsCollectDto) {
    if (dto.to === 'ME') return this.collectMyself(actor, tripId, dto);
    const trip = await this.readTrip(tripId);
    const holder = this.custodianOf(trip);
    if (!holder) throw new ConflictException('لا يوجد مشرف ولا سائق لهذه الرحلة ليحصّل المبلغ');
    await this.collections.assertBookingVisible(actor, dto.bookingId);
    const name = await this.nameOf(actor);
    const cashActor = { ...actor, name };
    const result = await this.prisma.$transaction(
      async (tx) => {
        const booking = await tx.booking.findUnique({ where: { id: dto.bookingId }, select: { id: true, tripId: true } });
        if (!booking || booking.tripId !== tripId) throw new NotFoundException('الحجز ليس على هذه الرحلة');
        // The whole booking (its return, package legs and stay) is owed and collected as one total.
        const remaining = (await journeyLegs(tx, booking.id)).reduce((sum, leg) => sum + legOwed(leg), 0);
        if (remaining === 0) throw new ConflictException('لا يوجد مبلغ مستحق على هذا الحجز');
        const amount = dto.amount !== undefined ? Math.round(dto.amount * 100) : remaining;
        if (amount <= 0 || amount > remaining) throw new BadRequestException(`المستحق على الحجز ${toSar(remaining)} ر.س`);
        const shares = await this.collections.collectJourneyInTx(tx, cashActor, booking.id, {
          method: dto.method,
          amount: toSar(amount),
          crewCustody: dto.method === 'CASH',
          reference: `حصّله ${holder.role} الرحلة ${holder.name}`,
          idempotencyKey: dto.idempotencyKey ?? randomUUID(),
        });
        // A repeated submit finds the collection it already made, and the crew row with it.
        const existing = await tx.crewCollection.findUnique({ where: { collectionId: shares[0].collection.id } });
        if (existing) return existing;
        let first: Awaited<ReturnType<typeof tx.crewCollection.create>> | null = null;
        for (const share of shares) {
          const row = await tx.crewCollection.create({
            data: {
              tripId,
              bookingId: share.bookingId,
              collectionId: share.collection.id,
              holderId: holder.id,
              holderName: holder.name,
              method: dto.method,
              amount: toSar(share.amount),
              createdById: actor.userId,
              createdByName: name,
            },
          });
          first ??= row;
        }
        return { ...first!, amount: new Prisma.Decimal(toSar(amount)) };
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
    await this.record(
      tripId,
      actor,
      'COLLECT',
      `تحصيل ${Number(result.amount)} ر.س ${dto.method === 'CASH' ? 'نقداً (عهدة على ' + holder.name + ')' : 'شبكة'}`,
      null,
    );
    return result;
  }

  /**
   * «إلى صندوقي»: the employee pressing the button takes the money themselves, like a collection from the collections page:
   * cash goes into their own cashier box open today (none open → refused, a manager opens it), a card payment is
   * recorded under the booking's branch. Nothing becomes crew custody.
   */
  private async collectMyself(actor: OpsActor, tripId: string, dto: OpsCollectDto) {
    await this.readTrip(tripId);
    await this.collections.assertBookingVisible(actor, dto.bookingId);
    const drawer = dto.method === 'CASH' ? await this.cash.ownDrawerToday(actor.userId) : null;
    if (dto.method === 'CASH' && !drawer) throw new ConflictException('ليس لك صندوق كاشير مفتوح اليوم، اطلب من مدير الفرع فتح صندوقك أو حصّل عبر عهدة المشرف');
    const name = await this.nameOf(actor);
    const cashActor = { ...actor, name };
    const amount = await this.prisma.$transaction(
      async (tx) => {
        const booking = await tx.booking.findUnique({ where: { id: dto.bookingId }, select: { id: true, tripId: true } });
        if (!booking || booking.tripId !== tripId) throw new NotFoundException('الحجز ليس على هذه الرحلة');
        const remaining = (await journeyLegs(tx, booking.id)).reduce((sum, leg) => sum + legOwed(leg), 0);
        if (remaining === 0) throw new ConflictException('لا يوجد مبلغ مستحق على هذا الحجز');
        const value = dto.amount !== undefined ? Math.round(dto.amount * 100) : remaining;
        if (value <= 0 || value > remaining) throw new BadRequestException(`المستحق على الحجز ${toSar(remaining)} ر.س`);
        await this.collections.collectJourneyInTx(tx, cashActor, booking.id, {
          method: dto.method,
          amount: toSar(value),
          branchId: drawer?.branchId,
          reference: `حصّله ${name} من لوحة التشغيل`,
          idempotencyKey: dto.idempotencyKey ?? randomUUID(),
        });
        return toSar(value);
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
    await this.record(tripId, actor, 'COLLECT', `تحصيل ${amount} ر.س ${dto.method === 'CASH' ? `نقداً في صندوق ${name} (${drawer!.branchName})` : 'شبكة'} بواسطة ${name}`, null);
    return { amount, to: 'ME' as const };
  }

  /** Each holder's custody: what their trips of the day were owed and collected, what they handed in, and what they still hold. */
  async custody(actor: OpsActor, date?: string) {
    const now = new Date();
    const { day, trips } = await this.dayTrips(actor, date);
    const ids = trips.map((trip) => trip.id);
    const [riders, dayRows] = await Promise.all([
      this.ridersOf(trips),
      ids.length ? this.prisma.crewCollection.findMany({ where: { tripId: { in: ids } } }) : Promise.resolve([]),
    ]);
    type Group = { holderId: string | null; name: string; role: string | null; phone: string | null; trips: string[]; tripIds: string[]; due: number; cash: number; card: number; handed: number; left: number; balance: number };
    const groups = new Map<string, Group>();
    const countedJourneys = new Set<string>();
    for (const trip of trips) {
      const holder = this.custodianOf(trip);
      const key = holder?.id ?? 'none';
      const rows = dayRows.filter((row) => row.tripId === trip.id);
      const owed = (riders.get(trip.id) ?? [])
        // A booking whose outbound and return both run this day is owed once, under its first trip.
        .filter(({ returning, booking, legIds }) => !returning && (OWING as readonly string[]).includes(booking.status) && !countedJourneys.has(legIds[0]) && !!countedJourneys.add(legIds[0]))
        .reduce((sum, { owed }) => sum + owed, 0);
      const cash = rows.filter((row) => row.method === 'CASH').reduce((sum, row) => sum + Number(row.amount), 0);
      const card = rows.filter((row) => row.method !== 'CASH').reduce((sum, row) => sum + Number(row.amount), 0);
      if (owed === 0 && cash === 0 && card === 0) continue;
      // Money a previous holder took stays theirs; the trip is listed under whoever holds its custody now.
      const group = groups.get(key) ?? { holderId: holder?.id ?? null, name: holder?.name ?? 'لم يُسند بعد', role: holder?.role ?? null, phone: holder?.phone ?? null, trips: [], tripIds: [], due: 0, cash: 0, card: 0, handed: 0, left: 0, balance: 0 };
      group.trips.push(trip.tripCode);
      group.tripIds.push(trip.id);
      group.due += toSar(owed) + cash + card;
      group.cash += cash;
      group.card += card;
      group.handed += rows.filter((row) => row.method === 'CASH' && row.handedAt).reduce((sum, row) => sum + Number(row.amount), 0);
      group.left += toSar(owed);
      groups.set(key, group);
    }
    // What each holder still has in hand, whatever day they took it.
    const holderIds = [...groups.values()].map((group) => group.holderId).filter((id): id is string => !!id);
    const balances = holderIds.length
      ? await this.prisma.crewCollection.groupBy({ by: ['holderId'], where: { holderId: { in: holderIds }, method: 'CASH', handedAt: null }, _sum: { amount: true } })
      : [];
    for (const row of balances) {
      const group = [...groups.values()].find((entry) => entry.holderId === row.holderId);
      if (group) group.balance = Number(row._sum.amount ?? 0);
    }
    // Holders with cash still in hand from earlier days appear too, so nothing is forgotten — from their cities' trips only.
    const earlierTrips = await this.reachableTripIds(actor, { method: 'CASH', handedAt: null, ...(holderIds.length ? { holderId: { notIn: holderIds } } : {}) });
    const others = await this.prisma.crewCollection.groupBy({
      by: ['holderId', 'holderName'],
      where: { method: 'CASH', handedAt: null, ...(holderIds.length ? { holderId: { notIn: holderIds } } : {}), ...(earlierTrips && { tripId: { in: earlierTrips } }) },
      _sum: { amount: true },
    });
    for (const row of others) {
      groups.set(row.holderId, { holderId: row.holderId, name: row.holderName ?? '—', role: null, phone: null, trips: [], tripIds: [], due: 0, cash: 0, card: 0, handed: 0, left: 0, balance: Number(row._sum.amount ?? 0) });
    }
    const round = (value: number) => Math.round(value * 100) / 100;
    const rows = [...groups.values()].map((group) => ({ ...group, due: round(group.due), cash: round(group.cash), card: round(group.card), handed: round(group.handed), left: round(group.left), balance: round(group.balance) }));
    return {
      date: day,
      serverTime: now,
      rows,
      totals: {
        due: round(rows.reduce((sum, row) => sum + row.due, 0)),
        inHand: round(rows.reduce((sum, row) => sum + row.balance, 0)),
        handed: round(rows.reduce((sum, row) => sum + row.handed, 0)),
        left: round(rows.reduce((sum, row) => sum + row.left, 0)),
      },
    };
  }

  /** The holder's cash collections waiting to be handed in, for the handover dialog. */
  async pendingCustody(holderId: string, actor?: OpsActor) {
    // Only what was collected on the caller's cities' trips (2026-12-13).
    const reach = actor ? await this.reachableTripIds(actor, { holderId, method: 'CASH', handedAt: null }) : null;
    const rows = await this.prisma.crewCollection.findMany({ where: { holderId, method: 'CASH', handedAt: null, ...(reach && { tripId: { in: reach } }) }, orderBy: { createdAt: 'asc' } });
    const trips = await this.prisma.trip.findMany({ where: { id: { in: [...new Set(rows.map((row) => row.tripId))] } }, select: { id: true, tripCode: true } });
    const codes = new Map(trips.map((trip) => [trip.id, trip.tripCode]));
    return {
      holderId,
      holderName: rows[0]?.holderName ?? null,
      total: Math.round(rows.reduce((sum, row) => sum + Number(row.amount), 0) * 100) / 100,
      rows: rows.map((row) => ({ id: row.id, tripCode: codes.get(row.tripId) ?? null, amount: Number(row.amount), createdAt: row.createdAt, createdByName: row.createdByName })),
    };
  }

  /**
   * The office receives a holder's cash: it enters the receiving cashier's own open box as booking receipts (cash never
   * goes into a main box directly), and the collections are marked handed. All of it or nothing.
   */
  async handover(actor: OpsActor, holderId: string) {
    const name = await this.nameOf(actor);
    const cashActor = { ...actor, name };
    const own = await this.prisma.cashSession.findFirst({ where: { holderId: actor.userId, kind: 'CASHIER', status: 'OPEN' }, select: { branchId: true } });
    if (!own) throw new ConflictException('يستلم العهدة كاشير صندوقه مفتوح: افتح صندوقك من صفحة الصندوق أولًا');
    // Only the cash collected on the caller's cities' trips is received (2026-12-13).
    const reach = await this.reachableTripIds(actor, { holderId, method: 'CASH', handedAt: null });
    const result = await this.prisma.$transaction(
      async (tx) => {
        const drawer = await this.cash.openDrawer(tx, own.branchId, cashActor);
        const pending = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "CrewCollection" WHERE "holderId" = ${holderId} AND "method" = 'CASH' AND "handedAt" IS NULL FOR UPDATE`;
        const rows = await tx.crewCollection.findMany({ where: { id: { in: pending.map((row) => row.id) }, ...(reach && { tripId: { in: reach } }) } });
        if (rows.length === 0) throw new ConflictException('لا توجد عهدة نقدية لدى هذا الموظف');
        for (const row of rows) await this.cash.addMovement(tx, cashActor, drawer.id, 'BOOKING_RECEIPT', Number(row.amount), { bookingId: row.bookingId });
        const now = new Date();
        await tx.crewCollection.updateMany({ where: { id: { in: rows.map((row) => row.id) } }, data: { handedAt: now, handedById: actor.userId, handedByName: name, handedSessionId: drawer.id } });
        return { count: rows.length, amount: Math.round(rows.reduce((sum, row) => sum + Number(row.amount), 0) * 100) / 100, holderName: rows[0].holderName, tripIds: [...new Set(rows.map((row) => row.tripId))] };
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
    for (const tripId of result.tripIds) await this.record(tripId, actor, 'HANDOVER', `استلم المكتب عهدة ${result.holderName ?? ''} (${result.amount} ر.س) وقُيِّدت في صندوق ${name ?? 'الكاشير'}`);
    return result;
  }

  // ───────────────────────── gathering points ─────────────────────────

  /** The bus left its gathering points (or the trip is over): from then on its points are history and are not edited. */
  private pointsLocked(trip: OpsTripRow) {
    if (trip.tripStatus === 'COMPLETED' || trip.tripStatus === 'CANCELLED') return 'انتهت الرحلة أو أُلغيت ولا تُعدّل نقاط تجمعها';
    if (['ON_ROAD', 'ARRIVED'].includes(trip.liveStatus) || trip.statusUpdates.some((row) => row.status === 'ON_ROAD')) return 'انطلقت الحافلة من نقاط التجمع ولا تُعدّل نقاطها الآن';
    return null;
  }

  /**
   * The trips (ids) of the crew collections matching where that the caller reaches: those owned by their cities. null: every
   * trip (an admin, cities.all).
   */
  private async reachableTripIds(actor: OpsActor, where: Prisma.CrewCollectionWhereInput): Promise<string[] | null> {
    const city = await servedCity(this.prisma, actor);
    if (!city) return null;
    const used = await this.prisma.crewCollection.findMany({ where, distinct: ['tripId'], select: { tripId: true } });
    if (!used.length) return [];
    const trips = await this.prisma.trip.findMany({ where: { id: { in: used.map((row) => row.tripId) }, ...cityTripWhere(city) }, select: { id: true } });
    return trips.map((trip) => trip.id);
  }

  private async assertTripInScope(actor: OpsActor, trip: Pick<OpsTripRow, 'origin' | 'destination' | 'ownerCityId'>) {
    const city = await servedCity(this.prisma, actor);
    if (city && !tripInCity(trip, city)) throw new ForbiddenException('هذه الرحلة خارج نطاق مدينتك');
  }

  /**
   * The gathering-points page of one trip: its points in order with who boards at each, the bookings that name no point,
   * and the points used on other trips in the last year, by city, to pick from.
   */
  async pointsSheet(actor: OpsActor, tripId: string) {
    const now = new Date();
    const trip = await this.readTrip(tripId);
    await this.assertTripInScope(actor, trip);
    const [riders, areas, used] = await Promise.all([
      this.ridersOf([trip]).then((map) => map.get(trip.id) ?? []),
      this.prisma.tripDepartureArea.findMany({ where: { tripId }, orderBy: { sortOrder: 'asc' }, select: { city: true } }),
      this.prisma.boardingPoint.findMany({
        where: { tripId: { not: tripId }, trip: { departureTime: { gte: new Date(now.getTime() - 365 * DAY_MS) }, tripStatus: { not: 'CANCELLED' } } },
        orderBy: { trip: { departureTime: 'desc' } },
        take: 4000,
        select: { name: true, address: true, lat: true, lng: true, area: true, trip: { select: { origin: true } } },
      }),
    ]);
    const byPoint = boardByPoint(trip, riders, now);
    const ordered = inTravelOrder(trip.boardingPoints);
    const unassignedBookings = riders
      .filter(({ booking, returning }) => !returning && !pointOfBooking(ordered, booking))
      .map(({ booking }) => {
        const live = booking.passengers.filter((p) => p.ticket && p.ticket.status !== 'CANCELLED');
        return { bookingId: booking.id, bookingReference: booking.bookingReference, name: booking.passengers[0]?.fullName ?? booking.user.name, phone: booking.user.phone, pax: live.length, boarded: live.some((p) => p.ticket!.isBoarded) };
      })
      .filter((row) => row.pax > 0);

    const cities = [...new Set([trip.origin, ...areas.map((area) => area.city.trim()), ...byPoint.points.map((point) => point.city)].filter(Boolean))];
    // The newest use of a name in a city wins, so a corrected address or location is the one offered.
    const library = new Map<string, { city: string; name: string; address: string; lat: number | null; lng: number | null; uses: number }>();
    for (const point of used) {
      const city = point.area?.trim() || point.trip.origin;
      const key = `${city}|${point.name.trim()}`;
      const known = library.get(key);
      if (known) known.uses += 1;
      else library.set(key, { city, name: point.name.trim(), address: point.address, lat: point.lat, lng: point.lng, uses: 1 });
    }
    const groups = new Map<string, { name: string; address: string; lat: number | null; lng: number | null; uses: number }[]>();
    for (const row of library.values()) groups.set(row.city, [...(groups.get(row.city) ?? []), { name: row.name, address: row.address, lat: row.lat, lng: row.lng, uses: row.uses }]);
    const rank = (city: string) => (cities.indexOf(city) === -1 ? cities.length : cities.indexOf(city));
    return {
      trip: {
        id: trip.id,
        tripCode: trip.tripCode,
        origin: trip.origin,
        destination: trip.destination,
        departureTime: trip.departureTime,
        scheduledArrivalAt: trip.estimatedArrivalAt ?? trip.arrivalTime,
        tripStatus: trip.tripStatus,
        liveStatus: trip.liveStatus,
        bus: trip.bus,
        drivers: trip.drivers.map((row) => row.user),
        supervisors: trip.supervisors.map((row) => row.user),
      },
      locked: this.pointsLocked(trip),
      gatherBeforeMinutes: GATHER_BEFORE_MINUTES,
      points: byPoint.points,
      unassigned: byPoint.unassigned,
      unassignedBookings,
      cities,
      library: [...groups.entries()]
        .sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0], 'ar'))
        .map(([city, points]) => ({ city, points: points.sort((a, b) => b.uses - a.uses || a.name.localeCompare(b.name, 'ar')).slice(0, 60) })),
    };
  }

  /** Earlier trips on the same route that had gathering points, with their points moved to this trip's departure time. */
  async pointSources(actor: OpsActor, tripId: string) {
    const trip = await this.readTrip(tripId);
    await this.assertTripInScope(actor, trip);
    const rows = await this.prisma.trip.findMany({
      where: { id: { not: tripId }, origin: trip.origin, destination: trip.destination, tripStatus: { not: 'CANCELLED' }, departureTime: { lt: trip.departureTime }, boardingPoints: { some: {} } },
      orderBy: { departureTime: 'desc' },
      take: 12,
      select: { id: true, tripCode: true, departureTime: true, boardingPoints: { select: { name: true, time: true, address: true, lat: true, lng: true, area: true } } },
    });
    return rows.map((row) => ({
      id: row.id,
      tripCode: row.tripCode,
      departureTime: row.departureTime,
      points: inTravelOrder(row.boardingPoints).map((point) => ({
        name: point.name,
        time: shiftClock(point.time, row.departureTime, trip.departureTime),
        address: point.address,
        lat: point.lat,
        lng: point.lng,
        city: point.area?.trim() || trip.origin,
      })),
    }));
  }

  /**
   * Saves the trip's gathering points from the operations room. Points are updated in place (never deleted and remade), so
   * bookings, tickets and the crew's «the bus is here» keep pointing at them; a renamed or retimed point carries its bookings
   * along. The riders of a removed point move to the point the office chose, or are left without one to be placed later.
   */
  async savePoints(actor: OpsActor, tripId: string, dto: OpsPointsDto) {
    const trip = await this.readTrip(tripId);
    await this.assertTripInScope(actor, trip);
    const locked = this.pointsLocked(trip);
    if (locked) throw new ConflictException(locked);
    if (trip.tripStatus === 'PUBLISHED' && dto.points.length === 0) throw new BadRequestException('الرحلة المنشورة تحتاج نقطة تجمع واحدة على الأقل');
    const names = dto.points.map((point) => point.name.trim().toLowerCase());
    if (new Set(names).size !== names.length) throw new BadRequestException('اسم نقطة التجمع مكرر: لكل نقطة اسم مختلف');
    for (const point of dto.points) {
      if (point.id && !trip.boardingPoints.some((row) => row.id === point.id)) throw new BadRequestException('نقطة تجمع ليست من نقاط هذه الرحلة');
    }
    const removed = trip.boardingPoints.filter((row) => !dto.points.some((point) => point.id === row.id));
    if (removed.some((row) => row.id === trip.currentBoardingPointId)) throw new ConflictException('الحافلة واقفة الآن في النقطة المحذوفة: انقلها لنقطة أخرى أولًا');

    const LIVE = ['PENDING', 'CONFIRMED', 'BOARDED', 'PENDING_CANCELLATION_REVIEW'] as const;
    const sameAsOrigin = (city: string) => city.trim().toLowerCase() === trip.origin.trim().toLowerCase();
    const moved: { bookingId: string; oldName: string | null; oldTime: string | null }[] = [];
    let cleared = 0;
    await this.prisma.$transaction(
      async (tx) => {
        const saved: { id: string; name: string; time: string; area: string | null }[] = [];
        for (const point of dto.points) {
          const data = { name: point.name.trim(), time: point.time, address: point.address ?? '', lat: point.lat ?? null, lng: point.lng ?? null, area: sameAsOrigin(point.city) ? null : point.city.trim() };
          if (point.id) {
            const old = trip.boardingPoints.find((row) => row.id === point.id)!;
            await tx.boardingPoint.update({ where: { id: point.id }, data });
            if (old.name !== data.name || old.time !== data.time) {
              await tx.booking.updateMany({
                where: { tripId, OR: [{ boardingPointId: point.id }, { boardingPointId: null, boardingPointName: old.name }] },
                data: { boardingPointId: point.id, boardingPointName: data.name, boardingPointTime: data.time },
              });
            }
            saved.push({ id: point.id, ...data });
          } else {
            const created = await tx.boardingPoint.create({ data: { tripId, ...data }, select: { id: true } });
            saved.push({ id: created.id, ...data });
          }
        }
        for (const point of removed) {
          const bookings = await tx.booking.findMany({
            where: { tripId, status: { in: [...LIVE] }, OR: [{ boardingPointId: point.id }, { boardingPointId: null, boardingPointName: point.name }] },
            select: { id: true, bookingReference: true, boardingPointName: true, boardingPointTime: true, boardingCity: true, passengers: { where: { cancelled: false }, select: { ticket: { select: { isBoarded: true } } } } },
          });
          if (bookings.some((booking) => booking.passengers.some((p) => p.ticket?.isBoarded))) throw new ConflictException(`صعد ركاب من نقطة «${point.name}» فلا تُحذف`);
          const wanted = dto.reassign?.[point.id];
          // A point removed and added back under the same name keeps its riders without telling them anything.
          const target = saved.find((row) => row.name === point.name) ?? (wanted ? saved.find((row) => row.id === wanted || row.name === wanted) : undefined) ?? null;
          for (const booking of bookings) {
            await tx.booking.update({
              where: { id: booking.id },
              data: {
                boardingPointId: target?.id ?? null,
                boardingPointName: target?.name ?? null,
                boardingPointTime: target?.time ?? null,
                ...(booking.boardingCity !== null && target && { boardingCity: target.area ?? trip.origin }),
              },
            });
            if (target?.name === point.name) continue;
            await this.events.record(tx, {
              bookingId: booking.id,
              action: 'BOARDING_POINT_CHANGED',
              actorId: actor.userId,
              reason: target ? `حُذفت نقطة «${point.name}» من لوحة التشغيل` : `حُذفت نقطة «${point.name}» من لوحة التشغيل وبقي الحجز بلا نقطة تجمع`,
              before: { name: booking.boardingPointName, time: booking.boardingPointTime },
              after: { name: target?.name ?? null, time: target?.time ?? null },
            });
            if (target) moved.push({ bookingId: booking.id, oldName: booking.boardingPointName, oldTime: booking.boardingPointTime });
            else cleared += 1;
          }
        }
        if (removed.length) await tx.boardingPoint.deleteMany({ where: { id: { in: removed.map((row) => row.id) } } });
        for (const row of moved) {
          await this.notifications.toBookingOwners(tx, 'BOARDING_POINT_CHANGED', [row.bookingId], { oldBoardingPoint: row.oldName, oldBoardingTime: row.oldTime });
        }
      },
      { maxWait: 10_000, timeout: 60_000 },
    );
    const detail = [moved.length && `نُقل ${moved.length} حجز لنقطة أخرى`, cleared && `${cleared} حجز بلا نقطة`].filter(Boolean).join(' · ');
    await this.record(tripId, actor, 'POINTS', `حُفظت نقاط التجمع (${dto.points.length} ${dto.points.length === 1 ? 'نقطة' : 'نقاط'})`, detail || dto.points.map((point) => `${point.time} ${point.name}`).join(' ← '));
    return this.pointsSheet(actor, tripId);
  }

  /** Puts bookings at one of the trip's gathering points: placing riders without one, or moving a rider who missed theirs. */
  async movePoint(actor: OpsActor, tripId: string, dto: OpsMovePointDto) {
    const trip = await this.readTrip(tripId);
    await this.assertTripInScope(actor, trip);
    const locked = this.pointsLocked(trip);
    if (locked) throw new ConflictException(locked);
    const point = trip.boardingPoints.find((row) => row.id === dto.boardingPointId);
    if (!point) throw new NotFoundException('نقطة التجمع ليست من نقاط هذه الرحلة');
    const ids = [...new Set(dto.bookingIds)];
    if (ids.length === 0) throw new BadRequestException('اختر حجزًا واحدًا على الأقل');
    for (const id of ids) await this.collections.assertBookingVisible(actor, id);
    let count = 0;
    await this.prisma.$transaction(
      async (tx) => {
        for (const id of ids) {
          await this.events.lock(tx, id);
          const booking = await tx.booking.findUnique({
            where: { id },
            select: { id: true, tripId: true, status: true, bookingReference: true, boardingPointId: true, boardingPointName: true, boardingPointTime: true, boardingCity: true, passengers: { where: { cancelled: false }, select: { ticket: { select: { isBoarded: true } } } } },
          });
          if (!booking || booking.tripId !== tripId) throw new NotFoundException('الحجز ليس على هذه الرحلة');
          if (!['PENDING', 'CONFIRMED', 'BOARDED'].includes(booking.status)) throw new ConflictException(`الحجز ${booking.bookingReference} ليس حجزًا قائمًا`);
          if (booking.passengers.some((p) => p.ticket?.isBoarded)) throw new ConflictException(`صعد ركاب الحجز ${booking.bookingReference} فلا تتغير نقطة تجمعه`);
          if (booking.boardingPointId === point.id) continue;
          await tx.booking.update({
            where: { id },
            data: { boardingPointId: point.id, boardingPointName: point.name, boardingPointTime: point.time, ...(booking.boardingCity !== null && { boardingCity: point.area?.trim() || trip.origin }) },
          });
          await this.events.record(tx, {
            bookingId: id,
            action: 'BOARDING_POINT_CHANGED',
            actorId: actor.userId,
            reason: 'من لوحة التشغيل · نقاط التجمع',
            before: { name: booking.boardingPointName, time: booking.boardingPointTime },
            after: { name: point.name, time: point.time },
          });
          await this.notifications.toBookingOwners(tx, 'BOARDING_POINT_CHANGED', [id], { oldBoardingPoint: booking.boardingPointName, oldBoardingTime: booking.boardingPointTime });
          count += 1;
        }
      },
      { maxWait: 10_000, timeout: 60_000 },
    );
    if (count) await this.record(tripId, actor, 'MOVE_POINT', `نقل ${count} حجز إلى نقطة ${point.name}`);
    return { moved: count };
  }

  /** Tells each rider their own gathering point: its name, when to be there, boarding time and where it is on the map. */
  async notifyPoints(actor: OpsActor, tripId: string, dto: OpsPointsNotifyDto) {
    const trip = await this.readTrip(tripId);
    await this.assertTripInScope(actor, trip);
    if (!dto.channels.app && !dto.channels.whatsapp && !dto.channels.sms) throw new BadRequestException('اختر قناة واحدة على الأقل');
    if (dto.channels.sms && !(await this.sms.isEnabled())) throw new ConflictException('لم يُربط مزوّد SMS بعد: اربطه من الإعدادات ثم الربط والتكاملات');
    const ordered = inTravelOrder(trip.boardingPoints);
    if (dto.boardingPointId && !ordered.some((point) => point.id === dto.boardingPointId)) throw new NotFoundException('نقطة التجمع ليست من نقاط هذه الرحلة');
    const riders = (await this.ridersOf([trip])).get(trip.id) ?? [];
    const messages = new Map<string, { message: string }>();
    const smsByPoint = new Map<string, { text: string; phones: string[] }>();
    for (const { booking, returning } of riders) {
      const point = returning ? ordered[0] : pointOfBooking(ordered, booking);
      if (!point || (dto.boardingPointId && point.id !== dto.boardingPointId)) continue;
      const live = booking.passengers.filter((p) => p.ticket && p.ticket.status !== 'CANCELLED' && !(returning ? p.ticket.returnBoardedAt : p.ticket.isBoarded));
      if (live.length === 0) continue;
      const city = point.area?.trim() || trip.origin;
      const where = point.lat !== null && point.lng !== null ? ` الموقع: https://maps.google.com/?q=${point.lat},${point.lng}` : point.address ? ` العنوان: ${point.address}` : '';
      const message = `نقطة تجمعك لرحلة ${trip.origin} ← ${trip.destination}: ${point.name}${point.name.includes(city) ? '' : ` (${city})`}. الحضور الساعة ${clockMinus(point.time, GATHER_BEFORE_MINUTES)} والصعود ${point.time}.${where}`;
      messages.set(booking.id, { message });
      const entry = smsByPoint.get(point.id) ?? { text: `دروب الهجرة · رحلة ${trip.tripCode}: ${message}`, phones: [] };
      entry.phones.push(...live.map((p) => p.phone ?? ''), booking.user.phone ?? '');
      smsByPoint.set(point.id, entry);
    }
    if (messages.size === 0) throw new ConflictException('لا يوجد ركاب لم يصعدوا بعد في هذه النقاط');
    if (dto.channels.app || dto.channels.whatsapp) {
      await this.prisma.$transaction((tx) => this.notifications.toBookingOwnersEach(tx, 'OFFICE_TRIP_NOTICE', messages, { inApp: !!dto.channels.app, whatsapp: !!dto.channels.whatsapp }), { timeout: 30_000 });
    }
    let sms: { sent: number; failed: number } | null = null;
    if (dto.channels.sms) {
      sms = { sent: 0, failed: 0 };
      for (const entry of smsByPoint.values()) {
        const result = await this.sms.send(entry.phones, entry.text);
        sms.sent += result.sent;
        sms.failed += result.failed;
      }
    }
    const point = dto.boardingPointId ? ordered.find((row) => row.id === dto.boardingPointId) : null;
    await this.record(tripId, actor, 'NOTICE', `إرسال موقع وموعد نقطة التجمع${point ? ` «${point.name}»` : ''} إلى ${messages.size} حجز`);
    return { recipients: messages.size, sms };
  }

  // ───────────────────────── incidents ─────────────────────────

  async incidents(actor: OpsActor, date?: string) {
    const now = new Date();
    const [{ trips }, city] = await Promise.all([this.dayTrips(actor, date), servedCity(this.prisma, actor)]);
    const byId = new Map(trips.map((trip) => [trip.id, trip]));
    const ids = trips.map((trip) => trip.id);
    const [reports, complaints, alerts] = await Promise.all([
      this.prisma.tripReport.findMany({
        // The day's trips, and any report still open (an SOS never waits for a date filter).
        // Open reports only on the caller's cities' trips (2026-12-13).
        where: { OR: [{ tripId: { in: ids } }, { status: { not: 'RESOLVED' }, ...(city && { trip: cityTripWhere(city) }) }] },
        orderBy: { createdAt: 'desc' },
        take: 200,
        select: {
          id: true,
          number: true,
          tripId: true,
          category: true,
          type: true,
          status: true,
          details: true,
          pointNameAtReport: true,
          createdById: true,
          createdByName: true,
          createdAt: true,
          acknowledgedByName: true,
          trip: { select: { tripCode: true, drivers: { select: { userId: true } } } },
          updates: { where: { fromOffice: true }, orderBy: { createdAt: 'desc' }, take: 1, select: { actorName: true } },
        },
      }),
      ids.length
        ? this.prisma.customerComplaint.findMany({
            where: { tripId: { in: ids } },
            orderBy: { createdAt: 'desc' },
            take: 100,
            select: { id: true, number: true, tripId: true, tripCode: true, category: true, status: true, details: true, customerName: true, createdAt: true, assignedToName: true, priority: true },
          })
        : Promise.resolve([]),
      ids.length
        ? this.prisma.tripCrewAlert.findMany({ where: { tripId: { in: ids } }, orderBy: { createdAt: 'desc' }, select: { id: true, tripId: true, kind: true, createdAt: true, resolvedAt: true } })
        : Promise.resolve([]),
    ]);

    const STATE = { OPEN: 'open', IN_PROGRESS: 'progress', RESOLVED: 'closed' } as const;
    const items = [
      ...reports.map((report) => {
        const isDriver = report.trip.drivers.some((row) => row.userId === report.createdById);
        return {
          key: `report:${report.id}`,
          kind: 'report' as const,
          id: report.id,
          code: `BL-${String(report.number).padStart(4, '0')}`,
          type: CATEGORY_LABELS[report.category] ? `${CATEGORY_LABELS[report.category]} · ${REPORT_TYPE_LABELS[report.type]}` : REPORT_TYPE_LABELS[report.type],
          tripId: report.tripId,
          tripCode: report.trip.tripCode,
          source: `${isDriver ? 'السائق' : 'المشرف'} · ${report.createdByName ?? '—'}`,
          at: report.createdAt,
          priority: reportPriority(report.category, report.type),
          status: STATE[report.status],
          owner: report.updates[0]?.actorName ?? report.acknowledgedByName ?? 'لم يُسند',
          place: report.pointNameAtReport ?? '—',
          text: report.details,
          actionable: true,
        };
      }),
      ...complaints.map((complaint) => ({
        key: `complaint:${complaint.id}`,
        kind: 'complaint' as const,
        id: complaint.id,
        code: `CS-${String(complaint.number).padStart(4, '0')}`,
        type: COMPLAINT_CATEGORY_LABELS[complaint.category] ?? 'شكوى',
        tripId: complaint.tripId,
        tripCode: complaint.tripCode ?? (complaint.tripId ? byId.get(complaint.tripId)?.tripCode ?? null : null),
        source: `عميل · ${complaint.customerName ?? 'تطبيق العملاء'}`,
        at: complaint.createdAt,
        priority: COMPLAINT_PRIORITY[complaint.priority] ?? 'متوسط',
        status: complaint.status === 'RESOLVED' ? ('closed' as const) : complaint.assignedToName ? ('progress' as const) : ('open' as const),
        owner: complaint.assignedToName ?? 'لم يُسند',
        place: complaint.tripId ? byId.get(complaint.tripId)?.origin ?? '—' : '—',
        text: complaint.details,
        actionable: true,
      })),
      ...alerts.map((alert) => {
        const trip = byId.get(alert.tripId);
        return {
          key: `alert:${alert.id}`,
          kind: 'alert' as const,
          /** SUPERVISOR_APP_NOT_OPENED or TRACKING_SILENT, so the team app can offer the right action. */
          alertKind: alert.kind,
          id: alert.id,
          code: `SY-${alert.id.slice(0, 4).toUpperCase()}`,
          type: CREW_ALERT_LABELS[alert.kind] ?? 'تنبيه النظام',
          tripId: alert.tripId,
          tripCode: trip?.tripCode ?? null,
          source: 'النظام · تنبيه تلقائي',
          at: alert.createdAt,
          priority: 'عالٍ',
          status: alert.resolvedAt ? ('closed' as const) : ('open' as const),
          owner: 'يُغلق تلقائيًا عند زوال السبب',
          place: trip?.origin ?? '—',
          text: alert.kind === 'TRACKING_SILENT' ? 'توقف وصول موقع الحافلة من جوال الطاقم وجهاز التتبع.' : 'اقترب موعد الرحلة ولم يفتح المشرف تطبيق الطاقم.',
          actionable: false,
        };
      }),
      // A trip past its departure that has not left: the system raises it while it lasts.
      ...trips
        .filter((trip) => trip.tripStatus === 'PUBLISHED' && trip.liveStatus === 'NOT_STARTED' && trip.departureTime <= now)
        .map((trip) => ({
          key: `late:${trip.id}`,
          kind: 'late' as const,
          id: trip.id,
          code: `SY-${trip.tripCode.slice(0, 4)}`,
          type: 'تأخر الانطلاق',
          tripId: trip.id,
          tripCode: trip.tripCode,
          source: 'النظام · تنبيه تلقائي',
          at: trip.departureTime,
          priority: 'عالٍ',
          status: 'open' as const,
          owner: 'يُغلق تلقائيًا عند الانطلاق',
          place: trip.origin,
          text: `تجاوز وقت الانطلاق ${formatRiyadhTime(trip.departureTime)} بـ ${minutesLabel(Math.round((now.getTime() - trip.departureTime.getTime()) / MINUTE_MS))} دون بدء الرحلة.`,
          actionable: false,
        })),
    ].sort((a, b) => b.at.getTime() - a.at.getTime());
    return { serverTime: now, items };
  }
}

