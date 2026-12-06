import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { holdAvailableTo } from '../bookings/bookings.service';

type Db = Prisma.TransactionClient;

/** How long an approved marketer request keeps its seats, as the design says («تثبيت 15 دقيقة»). */
export const MARKETER_HOLD_MINUTES = 15;

/** Codes are typed by hand at the counter, so case and stray spaces never decide whether one matches. */
export const normalizeMarketerCode = (code: string) => code.replace(/\s+/g, '').toUpperCase();

export type MarketerHold = { id: string; tripId: string; holderId: string; marketerId: string; seats: string[] };
export type BookingMarketer = { marketer: { id: string; code: string } | null; hold: MarketerHold | null };

/**
 * Who the counter booking is credited to: the code typed (an active marketer only), else the marketer whose seat hold is
 * being completed, else, on an edit, whoever the edited booking already carried.
 */
export async function marketerForBooking(db: Db, input: { code?: string; holdId?: string; editedBookingId?: string }): Promise<BookingMarketer> {
  const now = new Date();
  let hold: MarketerHold | null = null;
  let holdMarketer: { id: string; code: string } | null = null;
  if (input.holdId) {
    const request = await db.marketerHoldRequest.findUnique({ where: { id: input.holdId }, include: { marketer: { select: { id: true, code: true } } } });
    if (!request || request.status !== 'HELD' || !request.heldUntil || request.heldUntil <= now) {
      throw new BadRequestException('انتهى تثبيت مقاعد طلب المسوّق، ثبّتها من جديد أو اختر مقاعد متاحة');
    }
    hold = { id: request.id, tripId: request.tripId, holderId: request.requestedById, marketerId: request.marketerId, seats: request.seats };
    holdMarketer = request.marketer;
  }

  const code = input.code ? normalizeMarketerCode(input.code) : '';
  if (code) {
    const marketer = await db.marketer.findUnique({ where: { code }, select: { id: true, code: true, status: true } });
    if (!marketer) throw new BadRequestException(`كود المسوّق ${code} غير صحيح`);
    if (marketer.status !== 'ACTIVE') throw new BadRequestException(`المسوّق ${code} موقوف، احذف الكود أو راجع الإدارة`);
    if (holdMarketer && holdMarketer.id !== marketer.id) throw new BadRequestException(`المقاعد مثبّتة لطلب المسوّق ${holdMarketer.code}`);
    return { marketer: { id: marketer.id, code: marketer.code }, hold };
  }
  if (holdMarketer) return { marketer: holdMarketer, hold };
  if (input.editedBookingId) {
    const edited = await db.booking.findUnique({ where: { id: input.editedBookingId }, select: { marketerId: true, marketerCode: true } });
    if (edited?.marketerId && edited.marketerCode) return { marketer: { id: edited.marketerId, code: edited.marketerCode }, hold: null };
  }
  return { marketer: null, hold: null };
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
