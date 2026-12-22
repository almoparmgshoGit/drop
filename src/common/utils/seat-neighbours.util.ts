import { BadRequestException } from '@nestjs/common';
import { BookingStatus, Gender, Prisma } from '@prisma/client';
import { SeatLayout } from './bus-layout.util';
import { SinglesRange } from './singles-seats.util';

/**
 * The seats touching this one in its row: the next place either side, never across the aisle or the door gap (a null place
 * breaks the row). On the standard plan 1 sits by 2, 3 by 4, and in the back row 47 between 46 and 48.
 */
export function seatNeighbours(layout: SeatLayout, seat: string): string[] {
  for (const row of layout) {
    const index = row.indexOf(seat);
    if (index < 0) continue;
    return [row[index - 1], row[index + 1]].filter((place): place is string => !!place);
  }
  return [];
}

/**
 * «منطقة العوائل حتى الصف N»: the plan's first N rows are the families' and individuals sit from the next row back to the
 * last seat. Null when no seat lies behind those rows, which leaves the bus to its own range.
 */
export function singlesRangeFromFamilyRows(layout: SeatLayout, rows: number): SinglesRange | null {
  const behind = layout.slice(rows).flat().filter((seat): seat is string => !!seat).map(Number);
  if (behind.length === 0) return null;
  const all = layout.flat().filter((seat): seat is string => !!seat).map(Number);
  return { from: Math.min(...behind), to: Math.max(...all) };
}

/** Who sits in a seat, as far as the neighbour rule cares: their gender, and whether she is a woman travelling alone. */
export type SeatOccupant = { gender: Gender | null; soloWoman: boolean; bookingId: string; passengerName: string };

/** Bookings that keep their seats: paid, waiting for payment, aboard, or with a cancellation under review. */
const SEATED: BookingStatus[] = ['PENDING', 'CONFIRMED', 'BOARDED', 'PENDING_CANCELLATION_REVIEW'];

/**
 * Everyone seated on this trip by seat number. A round trip and its reverse run on one bus with the same seats, so the
 * other direction's travellers count too: those riding back on the reverse, and those booked on the reverse alone.
 */
export async function seatOccupants(db: Pick<Prisma.TransactionClient, 'trip' | 'booking'>, tripId: string, exceptBookingIds: string[] = []) {
  const trip = await db.trip.findUnique({
    where: { id: tripId },
    select: {
      direction: true,
      reverseOfTripId: true,
      reverseOf: { select: { direction: true, tripStatus: true } },
      reverseTrip: { select: { id: true, tripStatus: true } },
    },
  });
  const tripIds = [tripId];
  if (trip) {
    const linked = trip.reverseOfTripId
      ? trip.reverseOf?.direction === 'ROUND_TRIP' && trip.reverseOf.tripStatus !== 'CANCELLED' && trip.reverseOfTripId
      : trip.direction === 'ROUND_TRIP' && trip.reverseTrip && trip.reverseTrip.tripStatus !== 'CANCELLED' && trip.reverseTrip.id;
    if (linked) tripIds.push(linked);
  }
  const bookings = await db.booking.findMany({
    where: { tripId: { in: tripIds }, status: { in: SEATED }, id: { notIn: exceptBookingIds } },
    select: { id: true, passengers: { where: { cancelled: false }, select: { seatNumber: true, gender: true, fullName: true } } },
  });
  const occupants = new Map<string, SeatOccupant>();
  for (const booking of bookings) {
    const soloWoman = booking.passengers.length === 1 && booking.passengers[0].gender === 'FEMALE';
    for (const passenger of booking.passengers) {
      if (!passenger.seatNumber || occupants.has(passenger.seatNumber)) continue;
      occupants.set(passenger.seatNumber, { gender: passenger.gender, soloWoman, bookingId: booking.id, passengerName: passenger.fullName });
    }
  }
  return occupants;
}

/** A traveller about to take a seat: null seat means saved without one, null gender means not known yet. */
export type SeatPlacement = { seat: string | null; gender: Gender | null };

/**
 * The client's rule (2026-12-21): a woman travelling alone sits only next to a woman or an empty seat. So she may not take
 * a seat beside a man, and a man may not take the seat beside her. `partySize` is how many travel on the booking taking
 * the seats: one woman alone is the solo traveller. Unknown genders are left alone. Returns the reason, or null.
 */
export function soloWomanConflict(layout: SeatLayout, occupants: Map<string, SeatOccupant>, placements: SeatPlacement[], partySize: number): string | null {
  const placed = placements.filter((placement): placement is { seat: string; gender: Gender | null } => !!placement.seat);
  const soloIncoming = partySize === 1 && placed.length === 1 && placed[0].gender === 'FEMALE';
  for (const { seat, gender } of placed) {
    for (const next of seatNeighbours(layout, seat)) {
      const occupant = occupants.get(next);
      if (!occupant) continue;
      if (soloIncoming && occupant.gender === 'MALE') {
        return `المقعد ${seat} بجانب رجل (المقعد ${next})، والمرأة المسافرة وحدها تجلس بجانب امرأة أو مقعد فارغ. اختر مقعدًا آخر`;
      }
      if (gender === 'MALE' && occupant.soloWoman) {
        return `المقعد ${seat} بجانب امرأة مسافرة وحدها (المقعد ${next})، فلا يُحجز لرجل. اختر مقعدًا آخر`;
      }
    }
  }
  return null;
}

export function assertNoSoloWomanConflict(layout: SeatLayout, occupants: Map<string, SeatOccupant>, placements: SeatPlacement[], partySize: number) {
  const conflict = soloWomanConflict(layout, occupants, placements, partySize);
  if (conflict) throw new BadRequestException(conflict);
}

/**
 * What each seat's neighbours allow, for the seat maps: WOMEN_ONLY beside a woman travelling alone (no man may sit there),
 * NOT_SOLO_WOMAN beside a man (a woman alone may not). A seat may carry both. Genders themselves are never sent.
 */
export function neighbourLimits(layout: SeatLayout, occupants: Map<string, SeatOccupant>) {
  const limits: Record<string, ('WOMEN_ONLY' | 'NOT_SOLO_WOMAN')[]> = {};
  for (const seat of layout.flat()) {
    if (!seat || occupants.has(seat)) continue;
    const near = seatNeighbours(layout, seat).flatMap((next) => occupants.get(next) ?? []);
    const marks: ('WOMEN_ONLY' | 'NOT_SOLO_WOMAN')[] = [];
    if (near.some((occupant) => occupant.soloWoman)) marks.push('WOMEN_ONLY');
    if (near.some((occupant) => occupant.gender === 'MALE')) marks.push('NOT_SOLO_WOMAN');
    if (marks.length) limits[seat] = marks;
  }
  return limits;
}
