import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { AttendanceLocationState, AttendanceRecord, Prisma, WorkShift } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { formatRiyadhTime, riyadhDate } from '../../common/utils/time.util';
import { AttendanceCorrectionDto, AttendancePunchDto, ShiftAssignDto, ShiftDto } from './attendance.dto';
import { HrActor, HrCoreService, riyadhInstant, TX_OPTIONS } from './hr-core.service';
import { addDays, currentMonth, Day, fromDbDate, Month, monthEnd, monthStart, parseDay, parseMonth, toDbDate, today } from './hr.util';

const MIN_MS = 60_000;
const DAY_MS = 86_400_000;
/** A check-in still waiting for its check-out after this long is left for HR to correct, not closed by the next punch. */
const OPEN_PUNCH_MS = 20 * 3_600_000;

/**
 * How a day reads:
 * ON_TIME / LATE / EARLY_LEAVE: checked in on a shift day; PRESENT: checked in with no shift that day;
 * EXCUSED: HR accepted an excuse; ON_LEAVE: approved leave; ON_TRIP: crews a trip that day (counts as present);
 * OFF_DAY: not one of the shift's days; NO_SHIFT: no shift assigned, nothing expected;
 * UPCOMING: the shift has not started yet (or is within its grace); ABSENT: a shift day with no check-in.
 */
export type DayStatus = 'ON_TIME' | 'LATE' | 'EARLY_LEAVE' | 'PRESENT' | 'EXCUSED' | 'ON_LEAVE' | 'ON_TRIP' | 'OFF_DAY' | 'NO_SHIFT' | 'UPCOMING' | 'ABSENT';

type ShiftRow = Pick<WorkShift, 'id' | 'name' | 'startMinute' | 'endMinute' | 'crossesMidnight' | 'workDays' | 'graceMinutes' | 'earlyLeaveGraceMinutes'>;
type AssignmentRow = { userId: string; effectiveFrom: Date; shift: ShiftRow | null };
type RecordRow = AttendanceRecord & { corrections?: { id: string; reason: string; before: Prisma.JsonValue; after: Prisma.JsonValue; byName: string | null; createdAt: Date }[] };

/** Attendance never touches pay by itself: HR reads the month's late and absent totals and records any deduction by hand. */
const STAFF_WHERE: Prisma.UserWhereInput = {
  role: { not: 'PASSENGER' },
  blockedAt: null,
  marketerProfile: { is: null },
  NOT: { employeeProfile: { is: { status: 'TERMINATED' } } },
};

const USER_SELECT = {
  id: true,
  name: true,
  phone: true,
  role: true,
  branch: { select: { id: true, name: true } },
  rank: { select: { name: true } },
  employeeProfile: { select: { employeeNumber: true } },
} satisfies Prisma.UserSelect;

const pad = (value: number) => String(value).padStart(2, '0');
export const minuteLabel = (minute: number) => `${pad(Math.floor(minute / 60) % 24)}:${pad(minute % 60)}`;
const parseTime = (value: string) => {
  const [hours, minutes] = value.split(':').map(Number);
  return hours * 60 + minutes;
};
const weekday = (day: Day) => toDbDate(day).getUTCDay();

export function shiftWindow(shift: ShiftRow, day: Day) {
  const base = riyadhInstant(day).getTime();
  return {
    startAt: new Date(base + shift.startMinute * MIN_MS),
    endAt: new Date(base + shift.endMinute * MIN_MS + (shift.crossesMidnight ? DAY_MS : 0)),
  };
}

const worksOn = (shift: ShiftRow, day: Day) => shift.workDays.includes(weekday(day));

/** Late and early minutes from the times on the record; inside the grace counts as none, beyond it the whole delay counts. */
function measure(record: Pick<AttendanceRecord, 'shiftStartAt' | 'shiftEndAt' | 'graceMinutes' | 'earlyGraceMinutes' | 'checkInAt' | 'checkOutAt' | 'excused'>) {
  if (record.excused) return { lateMinutes: 0, earlyLeaveMinutes: 0 };
  const late = record.checkInAt && record.shiftStartAt ? Math.floor((record.checkInAt.getTime() - record.shiftStartAt.getTime()) / MIN_MS) : 0;
  const early = record.checkOutAt && record.shiftEndAt ? Math.floor((record.shiftEndAt.getTime() - record.checkOutAt.getTime()) / MIN_MS) : 0;
  return { lateMinutes: late > record.graceMinutes ? late : 0, earlyLeaveMinutes: early > record.earlyGraceMinutes ? early : 0 };
}

const shiftOut = (shift: ShiftRow & { isActive?: boolean; note?: string | null }) => ({
  id: shift.id,
  name: shift.name,
  start: minuteLabel(shift.startMinute),
  end: minuteLabel(shift.endMinute),
  crossesMidnight: shift.crossesMidnight,
  workDays: shift.workDays,
  graceMinutes: shift.graceMinutes,
  earlyLeaveGraceMinutes: shift.earlyLeaveGraceMinutes,
  ...(shift.isActive !== undefined && { isActive: shift.isActive }),
  ...(shift.note !== undefined && { note: shift.note }),
});

const recordOut = (record: RecordRow) => ({
  id: record.id,
  checkInAt: record.checkInAt,
  checkOutAt: record.checkOutAt,
  checkIn: record.checkInAt && { lat: record.checkInLat, lng: record.checkInLng, accuracy: record.checkInAccuracy, location: record.checkInLocation, device: record.checkInDevice },
  checkOut: record.checkOutAt && { lat: record.checkOutLat, lng: record.checkOutLng, accuracy: record.checkOutAccuracy, location: record.checkOutLocation, device: record.checkOutDevice },
  excused: record.excused,
  corrected: record.corrected,
  note: record.note,
  ...(record.corrections && {
    corrections: record.corrections.map((row) => ({ id: row.id, reason: row.reason, before: row.before, after: row.after, byName: row.byName, createdAt: row.createdAt })),
  }),
});

type Context = {
  assignments: Map<string, AssignmentRow[]>;
  records: Map<string, RecordRow>;
  leaves: Map<string, { from: Day; to: Day; name: string }[]>;
  trips: Map<string, { from: Day; to: Day; code: string }[]>;
};

const key = (userId: string, day: Day) => `${userId}|${day}`;

const emptyTotals = () => ({
  scheduled: 0,
  attended: 0,
  onTime: 0,
  late: 0,
  lateMinutes: 0,
  earlyLeave: 0,
  earlyLeaveMinutes: 0,
  absent: 0,
  onLeave: 0,
  onTrip: 0,
  excused: 0,
  offDays: 0,
  missingCheckOut: 0,
  workedMinutes: 0,
});
export type AttendanceTotals = ReturnType<typeof emptyTotals>;

@Injectable()
export class AttendanceService {
  constructor(
    private prisma: PrismaService,
    private core: HrCoreService,
  ) {}

  // ---------------------------------------------------------------- reading days

  private async context(userIds: string[], from: Day, to: Day, withCorrections = false): Promise<Context> {
    const ids = { in: userIds };
    const [assignments, records, leaves, trips] = await Promise.all([
      this.prisma.shiftAssignment.findMany({
        where: { userId: ids, effectiveFrom: { lte: toDbDate(to) } },
        orderBy: { effectiveFrom: 'asc' },
        select: { userId: true, effectiveFrom: true, shift: true },
      }),
      this.prisma.attendanceRecord.findMany({
        where: { userId: ids, day: { gte: toDbDate(from), lte: toDbDate(to) } },
        ...(withCorrections && { include: { corrections: { orderBy: { createdAt: 'desc' as const } } } }),
      }),
      this.prisma.leaveRequest.findMany({
        where: { userId: ids, status: 'APPROVED', startDate: { lte: toDbDate(to) }, endDate: { gte: toDbDate(from) } },
        select: { userId: true, startDate: true, endDate: true, type: { select: { name: true } } },
      }),
      // Crew on a running or finished trip are at work those days without checking in.
      this.prisma.trip.findMany({
        where: {
          tripStatus: { in: ['PUBLISHED', 'COMPLETED'] },
          departureTime: { lt: riyadhInstant(addDays(to, 1)) },
          arrivalTime: { gt: riyadhInstant(from) },
          OR: [{ drivers: { some: { userId: ids } } }, { supervisors: { some: { userId: ids } } }],
        },
        select: { tripCode: true, departureTime: true, arrivalTime: true, drivers: { select: { userId: true } }, supervisors: { select: { userId: true } } },
      }),
    ]);
    const context: Context = { assignments: new Map(), records: new Map(), leaves: new Map(), trips: new Map() };
    for (const row of assignments) context.assignments.set(row.userId, [...(context.assignments.get(row.userId) ?? []), row]);
    for (const row of records as RecordRow[]) context.records.set(key(row.userId, fromDbDate(row.day)), row);
    for (const row of leaves) context.leaves.set(row.userId, [...(context.leaves.get(row.userId) ?? []), { from: fromDbDate(row.startDate), to: fromDbDate(row.endDate), name: row.type.name }]);
    const wanted = new Set(userIds);
    for (const trip of trips) {
      const span = { from: riyadhDate(trip.departureTime), to: riyadhDate(trip.arrivalTime), code: trip.tripCode };
      for (const userId of new Set([...trip.drivers, ...trip.supervisors].map((crew) => crew.userId))) {
        if (wanted.has(userId)) context.trips.set(userId, [...(context.trips.get(userId) ?? []), span]);
      }
    }
    return context;
  }

  private shiftOn(context: Context, userId: string, day: Day): ShiftRow | null {
    const rows = context.assignments.get(userId) ?? [];
    let current: AssignmentRow | null = null;
    for (const row of rows) if (fromDbDate(row.effectiveFrom) <= day) current = row;
    return current?.shift ?? null;
  }

  /** One employee's day, from the record when there is one and from the shift, leaves and trips otherwise. */
  private evaluate(context: Context, userId: string, day: Day, now = new Date()) {
    const record = context.records.get(key(userId, day)) ?? null;
    const assigned = this.shiftOn(context, userId, day);
    const leave = context.leaves.get(userId)?.find((row) => row.from <= day && day <= row.to) ?? null;
    const trip = context.trips.get(userId)?.find((row) => row.from <= day && day <= row.to) ?? null;
    const scheduled = !!assigned && worksOn(assigned, day);
    const window = assigned && scheduled ? shiftWindow(assigned, day) : null;

    // A recorded day keeps the shift it was recorded under.
    const shift = record?.shiftStartAt
      ? { name: record.shiftName, startAt: record.shiftStartAt, endAt: record.shiftEndAt }
      : window && assigned
        ? { name: assigned.name, startAt: window.startAt, endAt: window.endAt }
        : null;

    let status: DayStatus;
    let lateMinutes = 0;
    let earlyLeaveMinutes = 0;
    let missingCheckOut = false;
    let workedMinutes = 0;
    if (record?.excused) status = 'EXCUSED';
    else if (record?.checkInAt) {
      lateMinutes = record.lateMinutes;
      earlyLeaveMinutes = record.earlyLeaveMinutes;
      status = !record.shiftStartAt ? 'PRESENT' : lateMinutes > 0 ? 'LATE' : earlyLeaveMinutes > 0 ? 'EARLY_LEAVE' : 'ON_TIME';
    } else if (leave) status = 'ON_LEAVE';
    else if (trip) status = 'ON_TRIP';
    else if (!assigned) status = 'NO_SHIFT';
    else if (!scheduled) status = 'OFF_DAY';
    else if (window && now.getTime() < window.startAt.getTime() + assigned.graceMinutes * MIN_MS) status = 'UPCOMING';
    else status = 'ABSENT';

    if (record?.checkInAt) {
      if (record.checkOutAt) workedMinutes = Math.max(0, Math.round((record.checkOutAt.getTime() - record.checkInAt.getTime()) / MIN_MS));
      else {
        const due = record.shiftEndAt ?? riyadhInstant(addDays(day, 1));
        missingCheckOut = now.getTime() > due.getTime() + 2 * 3_600_000;
      }
    }

    return {
      day,
      status,
      lateMinutes,
      earlyLeaveMinutes,
      missingCheckOut,
      workedMinutes,
      scheduled: scheduled || !!record?.shiftStartAt,
      shift,
      leave: leave?.name ?? null,
      trip: trip?.code ?? null,
      record: record && recordOut(record),
    };
  }

  private total(days: ReturnType<AttendanceService['evaluate']>[]) {
    const totals = emptyTotals();
    for (const row of days) {
      if (row.scheduled && row.status !== 'UPCOMING') totals.scheduled += 1;
      if (['ON_TIME', 'LATE', 'EARLY_LEAVE', 'PRESENT', 'EXCUSED', 'ON_TRIP'].includes(row.status)) totals.attended += 1;
      if (row.status === 'ON_TIME') totals.onTime += 1;
      if (row.lateMinutes > 0) {
        totals.late += 1;
        totals.lateMinutes += row.lateMinutes;
      }
      if (row.earlyLeaveMinutes > 0) {
        totals.earlyLeave += 1;
        totals.earlyLeaveMinutes += row.earlyLeaveMinutes;
      }
      if (row.status === 'ABSENT') totals.absent += 1;
      if (row.status === 'ON_LEAVE') totals.onLeave += 1;
      if (row.status === 'ON_TRIP') totals.onTrip += 1;
      if (row.status === 'EXCUSED') totals.excused += 1;
      if (row.status === 'OFF_DAY') totals.offDays += 1;
      if (row.missingCheckOut) totals.missingCheckOut += 1;
      totals.workedMinutes += row.workedMinutes;
    }
    return totals;
  }

  /** Days of a month up to today: the future has nothing to report yet. */
  private monthDays(month: Month) {
    const last = monthEnd(month) < today() ? monthEnd(month) : today();
    const days: Day[] = [];
    for (let day = monthStart(month); day <= last; day = addDays(day, 1)) days.push(day);
    return days;
  }

  private async assertStaff(userId: string) {
    const user = await this.core.self(userId);
    const marketer = await this.prisma.marketer.findFirst({ where: { userId }, select: { id: true } });
    if (marketer) throw new ForbiddenException('تسجيل الحضور للموظفين فقط');
    return user;
  }

  // ---------------------------------------------------------------- the employee's own

  /**
   * The working day a punch at this moment belongs to: still yesterday's while a shift that crossed
   * midnight runs and was not checked into yet, today's otherwise.
   */
  private async punchDay(userId: string, now: Date) {
    const day = riyadhDate(now);
    const previous = addDays(day, -1);
    const context = await this.context([userId], previous, day);
    const shift = this.shiftOn(context, userId, previous);
    if (shift?.crossesMidnight && worksOn(shift, previous) && now < shiftWindow(shift, previous).endAt && !context.records.get(key(userId, previous))?.checkInAt) {
      return { day: previous, context };
    }
    return { day, context };
  }

  private openRecord(userId: string, now: Date) {
    return this.prisma.attendanceRecord.findFirst({
      where: { userId, checkInAt: { not: null, gt: new Date(now.getTime() - OPEN_PUNCH_MS) }, checkOutAt: null },
      orderBy: { checkInAt: 'desc' },
    });
  }

  async myToday(userId: string) {
    await this.assertStaff(userId);
    const now = new Date();
    const open = await this.openRecord(userId, now);
    const { day, context } = open ? { day: fromDbDate(open.day), context: await this.context([userId], fromDbDate(open.day), fromDbDate(open.day)) } : await this.punchDay(userId, now);
    const assigned = this.shiftOn(context, userId, day);
    const evaluated = this.evaluate(context, userId, day, now);
    return {
      ...evaluated,
      serverTime: now,
      assignedShift: assigned && { ...shiftOut(assigned), worksToday: worksOn(assigned, day) },
      canCheckIn: !evaluated.record?.checkInAt,
      canCheckOut: !!evaluated.record?.checkInAt && !evaluated.record.checkOutAt,
    };
  }

  private punchData(dto: AttendancePunchDto, side: 'checkIn' | 'checkOut') {
    const located = dto.lat !== undefined && dto.lng !== undefined;
    const location: AttendanceLocationState = located ? 'CAPTURED' : dto.location && dto.location !== 'CAPTURED' ? dto.location : 'UNAVAILABLE';
    return {
      [`${side}Lat`]: located ? dto.lat : null,
      [`${side}Lng`]: located ? dto.lng : null,
      [`${side}Accuracy`]: located ? (dto.accuracy ?? null) : null,
      [`${side}Location`]: location,
      [`${side}Device`]: dto.device || null,
    };
  }

  async checkIn(userId: string, dto: AttendancePunchDto) {
    await this.assertStaff(userId);
    await this.prisma.$transaction(async (tx) => {
      await this.core.lockEmployee(tx, userId);
      const now = new Date();
      if (await tx.attendanceRecord.findFirst({ where: { userId, checkInAt: { not: null, gt: new Date(now.getTime() - OPEN_PUNCH_MS) }, checkOutAt: null }, select: { id: true } })) {
        throw new ConflictException('حضورك مسجّل ولم تسجّل انصرافك بعد');
      }
      const { day, context } = await this.punchDay(userId, now);
      const existing = context.records.get(key(userId, day));
      if (existing?.checkInAt) throw new ConflictException(`سجّلت حضورك لهذا اليوم الساعة ${formatRiyadhTime(existing.checkInAt)}`);
      const snapshot = existing ?? this.snapshot(context, userId, day);
      const data = { ...this.punchData(dto, 'checkIn'), checkInAt: now };
      const measured = measure({ ...snapshot, checkInAt: now, checkOutAt: null, excused: existing?.excused ?? false });
      if (existing) await tx.attendanceRecord.update({ where: { id: existing.id }, data: { ...data, ...measured } });
      else await tx.attendanceRecord.create({ data: { userId, day: toDbDate(day), ...snapshot, ...data, ...measured } });
    }, TX_OPTIONS);
    return this.myToday(userId);
  }

  async checkOut(userId: string, dto: AttendancePunchDto) {
    await this.assertStaff(userId);
    await this.prisma.$transaction(async (tx) => {
      await this.core.lockEmployee(tx, userId);
      const now = new Date();
      const open = await tx.attendanceRecord.findFirst({
        where: { userId, checkInAt: { not: null, gt: new Date(now.getTime() - OPEN_PUNCH_MS) }, checkOutAt: null },
        orderBy: { checkInAt: 'desc' },
      });
      if (!open) {
        const done = await tx.attendanceRecord.findFirst({ where: { userId, day: toDbDate(riyadhDate(now)), checkOutAt: { not: null } }, select: { checkOutAt: true } });
        throw new ConflictException(done?.checkOutAt ? `سجّلت انصرافك الساعة ${formatRiyadhTime(done.checkOutAt)}` : 'سجّل حضورك أولًا');
      }
      await tx.attendanceRecord.update({ where: { id: open.id }, data: { ...this.punchData(dto, 'checkOut'), checkOutAt: now, ...measure({ ...open, checkOutAt: now }) } });
    }, TX_OPTIONS);
    return this.myToday(userId);
  }

  /** The shift's times for a day, copied into the record when it is first made. */
  private snapshot(context: Context, userId: string, day: Day) {
    const shift = this.shiftOn(context, userId, day);
    if (!shift || !worksOn(shift, day)) return { shiftId: shift?.id ?? null, shiftName: shift?.name ?? null, shiftStartAt: null, shiftEndAt: null, graceMinutes: 0, earlyGraceMinutes: 0 };
    const window = shiftWindow(shift, day);
    return { shiftId: shift.id, shiftName: shift.name, shiftStartAt: window.startAt, shiftEndAt: window.endAt, graceMinutes: shift.graceMinutes, earlyGraceMinutes: shift.earlyLeaveGraceMinutes };
  }

  async myMonth(userId: string, month?: string) {
    await this.assertStaff(userId);
    return this.monthOf(userId, month ? parseMonth(month) : currentMonth(), false);
  }

  private async monthOf(userId: string, month: Month, withCorrections: boolean) {
    const days = this.monthDays(month);
    if (days.length === 0) return { month, days: [], totals: emptyTotals() };
    const context = await this.context([userId], days[0], days[days.length - 1], withCorrections);
    const rows = days.map((day) => this.evaluate(context, userId, day)).reverse();
    return { month, days: rows, totals: this.total(rows) };
  }

  // ---------------------------------------------------------------- HR

  private async staffInScope(actor: HrActor, filter: { branchId?: string; search?: string } = {}) {
    const where: Prisma.UserWhereInput = { ...STAFF_WHERE, ...(await this.core.scopeWhere(actor)) };
    if (filter.branchId) where.AND = [{ branchId: filter.branchId === 'none' ? null : filter.branchId }];
    if (filter.search?.trim()) {
      const term = filter.search.trim();
      where.OR = [{ name: { contains: term, mode: 'insensitive' } }, { phone: { contains: /^0\d+$/.test(term) ? term.slice(1) : term } }];
    }
    return this.prisma.user.findMany({ where, orderBy: { name: 'asc' }, take: 1000, select: USER_SELECT });
  }

  async board(actor: HrActor, query: { day?: string; branchId?: string; search?: string }) {
    const day = query.day ? parseDay(query.day) : today();
    const staff = await this.staffInScope(actor, query);
    const context = await this.context(
      staff.map((user) => user.id),
      day,
      day,
    );
    const now = new Date();
    const rows = staff.map((user) => ({ user, ...this.evaluate(context, user.id, day, now) }));
    const counts: Record<string, number> = {};
    for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
    return { day, counts, missingCheckOut: rows.filter((row) => row.missingCheckOut).length, rows };
  }

  async employeeMonth(actor: HrActor, userId: string, month?: string) {
    const user = await this.core.employee(actor, userId);
    const sheet = await this.monthOf(userId, month ? parseMonth(month) : currentMonth(), true);
    const assignments = await this.prisma.shiftAssignment.findMany({ where: { userId }, orderBy: { effectiveFrom: 'desc' }, take: 12, include: { shift: true } });
    return {
      user: { id: user.id, name: user.name, phone: user.phone, branch: user.branch, rank: user.rank ? { name: user.rank.name } : null, employeeNumber: user.employeeProfile?.employeeNumber ?? null },
      ...sheet,
      assignments: assignments.map((row) => ({ id: row.id, effectiveFrom: fromDbDate(row.effectiveFrom), shift: row.shift && shiftOut(row.shift), note: row.note, createdByName: row.createdByName })),
    };
  }

  async summary(actor: HrActor, query: { month?: string; branchId?: string }) {
    const month = query.month ? parseMonth(query.month) : currentMonth();
    const days = this.monthDays(month);
    const staff = await this.staffInScope(actor, { branchId: query.branchId });
    if (days.length === 0) return { month, rows: staff.map((user) => ({ user, shift: null, totals: emptyTotals() })) };
    const context = await this.context(
      staff.map((user) => user.id),
      days[0],
      days[days.length - 1],
    );
    const now = new Date();
    const last = days[days.length - 1];
    const rows = staff.map((user) => {
      const shift = this.shiftOn(context, user.id, last);
      return { user, shift: shift && { name: shift.name, start: minuteLabel(shift.startMinute), end: minuteLabel(shift.endMinute) }, totals: this.total(days.map((day) => this.evaluate(context, user.id, day, now))) };
    });
    return { month, rows };
  }

  async correct(actor: HrActor & { name?: string | null }, userId: string, dayValue: string, dto: AttendanceCorrectionDto) {
    this.core.assertNotSelf(actor, userId, 'تصحيح حضورك');
    await this.core.employee(actor, userId);
    const day = parseDay(dayValue, 'اليوم');
    if (day > today()) throw new BadRequestException('لا يُصحَّح يوم لم يأتِ بعد');
    const toDate = (value: string | null | undefined) => (value === undefined ? undefined : value === null ? null : new Date(value));
    const checkInAt = toDate(dto.checkInAt);
    const checkOutAt = toDate(dto.checkOutAt);
    // A correction stays near its own day: the shift may start the evening before midnight and end the next morning.
    const earliest = riyadhInstant(addDays(day, -1)).getTime();
    const latest = riyadhInstant(addDays(day, 2)).getTime();
    for (const value of [checkInAt, checkOutAt]) {
      if (value && (value.getTime() < earliest || value.getTime() > latest)) throw new BadRequestException('الوقت بعيد عن هذا اليوم');
      if (value && value.getTime() > Date.now()) throw new BadRequestException('لا يُسجَّل وقت في المستقبل');
    }

    const actorName = actor.name ?? (await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } }))?.name ?? null;
    await this.prisma.$transaction(async (tx) => {
      await this.core.lockEmployee(tx, userId);
      let record = await tx.attendanceRecord.findUnique({ where: { userId_day: { userId, day: toDbDate(day) } } });
      if (!record) {
        const context = await this.context([userId], day, day);
        record = await tx.attendanceRecord.create({ data: { userId, day: toDbDate(day), ...this.snapshot(context, userId, day) } });
      }
      const pick = (row: Pick<AttendanceRecord, 'checkInAt' | 'checkOutAt' | 'excused' | 'note'>) => ({
        checkInAt: row.checkInAt?.toISOString() ?? null,
        checkOutAt: row.checkOutAt?.toISOString() ?? null,
        excused: row.excused,
        note: row.note,
      });
      const next = {
        checkInAt: checkInAt === undefined ? record.checkInAt : checkInAt,
        checkOutAt: checkOutAt === undefined ? record.checkOutAt : checkOutAt,
        excused: dto.excused ?? record.excused,
        note: dto.note === undefined ? record.note : dto.note || null,
      };
      if (next.checkOutAt && !next.checkInAt) throw new BadRequestException('لا انصراف بلا حضور');
      if (next.checkInAt && next.checkOutAt && next.checkOutAt <= next.checkInAt) throw new BadRequestException('وقت الانصراف بعد وقت الحضور');
      const before = pick(record);
      const after = pick(next);
      if (JSON.stringify(before) === JSON.stringify(after)) throw new BadRequestException('لم يتغير شيء');
      // A time HR typed was not taken by the phone, so the phone's position and device no longer belong to it.
      const clearIn = checkInAt !== undefined && checkInAt?.getTime() !== record.checkInAt?.getTime();
      const clearOut = checkOutAt !== undefined && checkOutAt?.getTime() !== record.checkOutAt?.getTime();
      await tx.attendanceRecord.update({
        where: { id: record.id },
        data: {
          ...next,
          ...measure({ ...record, ...next }),
          corrected: true,
          ...(clearIn && { checkInLat: null, checkInLng: null, checkInAccuracy: null, checkInLocation: null, checkInDevice: null }),
          ...(clearOut && { checkOutLat: null, checkOutLng: null, checkOutAccuracy: null, checkOutLocation: null, checkOutDevice: null }),
        },
      });
      await tx.attendanceCorrection.create({ data: { recordId: record.id, reason: dto.reason, before, after, byId: actor.userId, byName: actorName } });
    }, TX_OPTIONS);
    const context = await this.context([userId], day, day, true);
    return this.evaluate(context, userId, day);
  }

  // ---------------------------------------------------------------- shifts

  async shifts(includeInactive: boolean) {
    const rows = await this.prisma.workShift.findMany({ where: includeInactive ? {} : { isActive: true }, orderBy: [{ isActive: 'desc' }, { startMinute: 'asc' }, { name: 'asc' }] });
    // Who works each shift today: the latest assignment of each employee decides.
    const current = await this.prisma.shiftAssignment.findMany({
      where: { effectiveFrom: { lte: toDbDate(today()) } },
      orderBy: { effectiveFrom: 'desc' },
      distinct: ['userId'],
      select: { shiftId: true },
    });
    const counts = new Map<string, number>();
    for (const row of current) if (row.shiftId) counts.set(row.shiftId, (counts.get(row.shiftId) ?? 0) + 1);
    return rows.map((row) => ({ ...shiftOut(row), employees: counts.get(row.id) ?? 0 }));
  }

  async saveShift(id: string | null, dto: ShiftDto) {
    const startMinute = parseTime(dto.start);
    const endMinute = parseTime(dto.end);
    if (startMinute === endMinute) throw new BadRequestException('وقت النهاية غير وقت البداية');
    const data = {
      name: dto.name,
      startMinute,
      endMinute,
      crossesMidnight: endMinute < startMinute,
      workDays: [...new Set(dto.workDays)].sort((a, b) => a - b),
      graceMinutes: dto.graceMinutes ?? 10,
      earlyLeaveGraceMinutes: dto.earlyLeaveGraceMinutes ?? 0,
      ...(dto.isActive !== undefined && { isActive: dto.isActive }),
      note: dto.note || null,
    };
    const clash = await this.prisma.workShift.findFirst({ where: { name: dto.name, ...(id && { id: { not: id } }) }, select: { id: true } });
    if (clash) throw new ConflictException('توجد وردية بهذا الاسم');
    if (!id) return shiftOut(await this.prisma.workShift.create({ data }));
    if (!(await this.prisma.workShift.findUnique({ where: { id }, select: { id: true } }))) throw new NotFoundException('الوردية غير موجودة');
    return shiftOut(await this.prisma.workShift.update({ where: { id }, data }));
  }

  /** Staff in reach with the shift they work today and any change already scheduled. */
  async staffShifts(actor: HrActor, query: { branchId?: string; search?: string }) {
    const staff = await this.staffInScope(actor, query);
    const assignments = await this.prisma.shiftAssignment.findMany({
      where: { userId: { in: staff.map((user) => user.id) } },
      orderBy: { effectiveFrom: 'asc' },
      include: { shift: { select: { id: true, name: true, startMinute: true, endMinute: true } } },
    });
    const now = today();
    const byUser = new Map<string, typeof assignments>();
    for (const row of assignments) byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row]);
    const out = (row: (typeof assignments)[number]) => ({
      id: row.id,
      effectiveFrom: fromDbDate(row.effectiveFrom),
      shift: row.shift && { id: row.shift.id, name: row.shift.name, start: minuteLabel(row.shift.startMinute), end: minuteLabel(row.shift.endMinute) },
    });
    return staff.map((user) => {
      const rows = byUser.get(user.id) ?? [];
      const current = [...rows].reverse().find((row) => fromDbDate(row.effectiveFrom) <= now);
      return { user, current: current ? out(current) : null, upcoming: rows.filter((row) => fromDbDate(row.effectiveFrom) > now).map(out) };
    });
  }

  async assign(actor: HrActor & { name?: string | null }, dto: ShiftAssignDto) {
    const effectiveFrom = parseDay(dto.effectiveFrom, 'تاريخ البداية');
    if (dto.shiftId) {
      const shift = await this.prisma.workShift.findUnique({ where: { id: dto.shiftId }, select: { isActive: true } });
      if (!shift) throw new NotFoundException('الوردية غير موجودة');
      if (!shift.isActive) throw new ConflictException('الوردية موقوفة، فعّلها أولًا');
    }
    const userIds = [...new Set(dto.userIds)];
    const reachable = await this.prisma.user.count({ where: { id: { in: userIds }, ...STAFF_WHERE, ...(await this.core.scopeWhere(actor)) } });
    if (reachable !== userIds.length) throw new ForbiddenException('بعض الموظفين خارج نطاقك أو ليسوا موظفين');
    const actorName = actor.name ?? (await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } }))?.name ?? null;
    await this.prisma.$transaction(
      userIds.map((userId) =>
        this.prisma.shiftAssignment.upsert({
          where: { userId_effectiveFrom: { userId, effectiveFrom: toDbDate(effectiveFrom) } },
          create: { userId, shiftId: dto.shiftId, effectiveFrom: toDbDate(effectiveFrom), note: dto.note || null, createdById: actor.userId, createdByName: actorName },
          update: { shiftId: dto.shiftId, note: dto.note || null, createdById: actor.userId, createdByName: actorName },
        }),
      ),
    );
    return { count: userIds.length };
  }

  async removeAssignment(actor: HrActor, id: string) {
    const row = await this.prisma.shiftAssignment.findUnique({ where: { id }, select: { userId: true } });
    if (!row) throw new NotFoundException('الإسناد غير موجود');
    await this.core.employee(actor, row.userId);
    await this.prisma.shiftAssignment.delete({ where: { id } });
    return { ok: true };
  }
}
