import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { holdAvailableTo } from '../bookings/bookings.service';

type Db = Prisma.TransactionClient;

/** How long an approved marketer request keeps its seats, as the design says («تثبيت 15 دقيقة»). */
export const MARKETER_HOLD_MINUTES = 15;

/** Codes are typed by hand at the counter, so case and stray spaces never decide whether one matches. */
export const normalizeMarketerCode = (code: string) => code.replace(/\s+/g, '').toUpperCase();

export type MarketerHold = { id: string; tripId: string; holderId: string; marketerId: string; seats: string[] };
/** employeeId: the marketing company's employee who brought the customer, when one did. */
export type BookingMarketer = { marketer: { id: string; code: string; employeeId: string | null } | null; hold: MarketerHold | null };

/**
 * Who the counter booking is credited to: the code typed (an active marketer only), else the marketer whose seat hold is
 * being completed, else, on an edit, whoever the edited booking already carried. The employee is the one picked at the
 * counter (it must work for that marketer), else the one who sent the hold request, else the edited booking's.
 */
export async function marketerForBooking(
  db: Db,
  input: { code?: string; employeeId?: string; holdId?: string; editedBookingId?: string },
): Promise<BookingMarketer> {
  const now = new Date();
  let hold: MarketerHold | null = null;
  let holdMarketer: { id: string; code: string; employeeId: string | null } | null = null;
  if (input.holdId) {
    const request = await db.marketerHoldRequest.findUnique({ where: { id: input.holdId }, include: { marketer: { select: { id: true, code: true } } } });
    if (!request || request.status !== 'HELD' || !request.heldUntil || request.heldUntil <= now) {
      throw new BadRequestException('انتهى تثبيت مقاعد طلب المسوّق، ثبّتها من جديد أو اختر مقاعد متاحة');
    }
    hold = { id: request.id, tripId: request.tripId, holderId: request.requestedById, marketerId: request.marketerId, seats: request.seats };
    holdMarketer = { ...request.marketer, employeeId: request.marketerEmployeeId };
  }

  const code = input.code ? normalizeMarketerCode(input.code) : '';
  if (code) {
    const marketer = await db.marketer.findUnique({ where: { code }, select: { id: true, code: true, status: true } });
    if (!marketer) throw new BadRequestException(`كود المسوّق ${code} غير صحيح`);
    if (marketer.status !== 'ACTIVE') throw new BadRequestException(`المسوّق ${code} موقوف، احذف الكود أو راجع الإدارة`);
    if (holdMarketer && holdMarketer.id !== marketer.id) throw new BadRequestException(`المقاعد مثبّتة لطلب المسوّق ${holdMarketer.code}`);
    const employeeId =
      (await employeeFor(db, marketer.id, input.employeeId)) ??
      (holdMarketer?.employeeId || null) ??
      (await editedEmployee(db, marketer.id, input.editedBookingId));
    return { marketer: { id: marketer.id, code: marketer.code, employeeId }, hold };
  }
  if (holdMarketer) return { marketer: { ...holdMarketer, employeeId: (await employeeFor(db, holdMarketer.id, input.employeeId)) ?? holdMarketer.employeeId }, hold };
  if (input.editedBookingId) {
    const edited = await db.booking.findUnique({ where: { id: input.editedBookingId }, select: { marketerId: true, marketerCode: true, marketerEmployeeId: true } });
    if (edited?.marketerId && edited.marketerCode) {
      const employeeId = (await employeeFor(db, edited.marketerId, input.employeeId)) ?? edited.marketerEmployeeId;
      return { marketer: { id: edited.marketerId, code: edited.marketerCode, employeeId }, hold: null };
    }
  }
  if (input.employeeId) throw new BadRequestException('اكتب كود المسوّق قبل اختيار موظفه');
  return { marketer: null, hold: null };
}

/** The employee picked at the counter, checked against the marketer they must work for. */
async function employeeFor(db: Db, marketerId: string, employeeId?: string) {
  if (!employeeId) return null;
  const employee = await db.marketerEmployee.findUnique({ where: { id: employeeId }, select: { marketerId: true, status: true, name: true } });
  if (!employee || employee.marketerId !== marketerId) throw new BadRequestException('موظف المسوّق لا يتبع هذا المسوّق');
  if (employee.status !== 'ACTIVE') throw new BadRequestException(`موظف المسوّق ${employee.name} موقوف`);
  return employeeId;
}

/** On an edit that keeps the same marketer, the employee stays unless another is picked. */
async function editedEmployee(db: Db, marketerId: string, editedBookingId?: string) {
  if (!editedBookingId) return null;
  const edited = await db.booking.findUnique({ where: { id: editedBookingId }, select: { marketerId: true, marketerEmployeeId: true } });
  return edited?.marketerId === marketerId ? edited.marketerEmployeeId : null;
}

/** The seats this counter may take on a trip: what holdAvailableTo allows, plus those held for the marketer request being completed. */
export function seatsAvailableWithHold(actorId: string, now: Date, tripId: string, hold: MarketerHold | null): Prisma.SeatWhereInput {
  if (!hold || hold.tripId !== tripId) return holdAvailableTo(actorId, now);
  return { isBooked: false, OR: [{ heldUntil: null }, { heldUntil: { lt: now } }, { heldByUserId: { in: [actorId, hold.holderId] } }] };
}

/**
 * After the booking is saved: the customer's first booking with a code makes them that marketer's for good, and a completed
 * hold is closed with whatever of its seats the counter did not use given back.
 */
export async function recordMarketerBooking(db: Db, input: BookingMarketer & { customerId: string; bookingId: string }) {
  if (!input.marketer) return;
  await db.user.updateMany({ where: { id: input.customerId, attributedMarketerId: null }, data: { attributedMarketerId: input.marketer.id } });
  if (!input.hold) return;
  await db.marketerHoldRequest.update({ where: { id: input.hold.id }, data: { status: 'BOOKED', bookingId: input.bookingId } });
  if (input.hold.seats.length > 0) {
    await db.seat.updateMany({
      where: { tripId: input.hold.tripId, seatNumber: { in: input.hold.seats }, heldByUserId: input.hold.holderId, isBooked: false },
      data: { heldByUserId: null, heldUntil: null },
    });
  }
}

/** What a marketer may book themselves from the cashier program, as switched on for them in the panel. */
export type MarketerRights = { trips: boolean; packages: boolean; visits: boolean; stays: boolean };
/**
 * What the marketer may do beyond asking the counter: book confirmed at once, print their bookings' invoices and tickets,
 * and collect cash from their customers into their own custody. Each is the marketer's own setting when one was made in
 * their profile, else what their job (permissions marketers.book_direct, marketers.print, marketers.collect) gives.
 */
export type MarketerPowers = { direct: boolean; print: boolean; collect: boolean };
/** A marketer (or a marketing company's employee) booking for themselves: always unpaid, never from a branch. */
export type SellingMarketer = { id: string; code: string; name: string; employeeId: string | null; employeeName: string | null; rights: MarketerRights; powers: MarketerPowers; blockBookingOverCap: boolean };

const RIGHTS_SELECT = {
  id: true,
  code: true,
  name: true,
  status: true,
  bookTrips: true,
  bookPackages: true,
  bookVisits: true,
  bookStays: true,
  allowDirect: true,
  allowPrint: true,
  allowCollect: true,
  blockBookingOverCap: true,
} as const;

/** The marketer's own setting wins; left unset, their job's permission decides. */
export const powersOf = (row: { allowDirect: boolean | null; allowPrint: boolean | null; allowCollect: boolean | null }, permissions: string[]): MarketerPowers => ({
  direct: row.allowDirect ?? permissions.includes('marketers.book_direct'),
  print: row.allowPrint ?? permissions.includes('marketers.print'),
  collect: row.allowCollect ?? permissions.includes('marketers.collect'),
});

/**
 * The marketer behind a sign-in that books as a marketer: one holding marketers.request without bookings.create (a branch's
 * own sellers are its cashiers). Null for staff, who book from their branch as before.
 */
export async function sellingMarketer(db: Db | Prisma.TransactionClient, actor: { userId: string; permissions: string[] }): Promise<SellingMarketer | null> {
  if (actor.permissions.includes('bookings.create') || !actor.permissions.includes('marketers.request')) return null;
  const rights = (row: { bookTrips: boolean; bookPackages: boolean; bookVisits: boolean; bookStays: boolean }) => ({ trips: row.bookTrips, packages: row.bookPackages, visits: row.bookVisits, stays: row.bookStays });
  const own = await db.marketer.findUnique({ where: { userId: actor.userId }, select: RIGHTS_SELECT });
  if (own) {
    if (own.status !== 'ACTIVE') throw new ForbiddenException('حساب المسوّق موقوف');
    return { id: own.id, code: own.code, name: own.name, employeeId: null, employeeName: null, rights: rights(own), powers: powersOf(own, actor.permissions), blockBookingOverCap: own.blockBookingOverCap };
  }
  const employee = await db.marketerEmployee.findUnique({ where: { userId: actor.userId }, select: { id: true, name: true, status: true, marketer: { select: RIGHTS_SELECT } } });
  if (!employee) throw new ForbiddenException('هذا الحساب غير مربوط بملف مسوّق');
  if (employee.status !== 'ACTIVE' || employee.marketer.status !== 'ACTIVE') throw new ForbiddenException('حساب المسوّق موقوف');
  const marketer = employee.marketer;
  return {
    id: marketer.id,
    code: marketer.code,
    name: marketer.name,
    employeeId: employee.id,
    employeeName: employee.name,
    rights: rights(marketer),
    powers: powersOf(marketer, actor.permissions),
    blockBookingOverCap: marketer.blockBookingOverCap,
  };
}

/** Trips, fixed packages, trips with visits and hotel-only stays are each switched on for the marketer separately. */
export function assertMarketerMayBook(seller: SellingMarketer, what: 'trips' | 'packages' | 'visits' | 'stays') {
  if (seller.rights[what]) return;
  const label = { trips: 'حجز الرحلات', packages: 'حجز الباقات', visits: 'حجز الرحلات مع الزيارات', stays: 'حجز السكن فقط' }[what];
  throw new ForbiddenException(`${label} غير مفعّل لحسابك، تواصل مع الإدارة`);
}

/** Which switch a trip booking needs: a fixed package, else a trip with visits, else an ordinary trip. */
export const marketerBookingKind = (packageId: string | null | undefined, serviceType: string) =>
  packageId ? ('packages' as const) : ['WITH_VISITS', 'WITH_HOTEL_VISITS', 'VISITS_ONLY'].includes(serviceType) ? ('visits' as const) : ('trips' as const);
