import { Prisma } from '@prisma/client';
import { paymentFigures } from './payment.util';

/**
 * One booking, one balance (client rule 2026-12-10): a booking saved as several records (the outbound, the return, a
 * package's legs, the stay that rides on the outbound) shares one groupReference, and its money is owed and collected as
 * a single total, never leg by leg or traveller by traveller.
 */

/** Booking states whose balance is still collectible. */
export const JOURNEY_OWING_STATUSES = ['PENDING', 'CONFIRMED', 'BOARDED'] as const;

type Db = Pick<Prisma.TransactionClient, 'booking'>;

const LEG_SELECT = {
  id: true,
  groupReference: true,
  status: true,
  payment: { select: { amount: true, walletAmount: true, status: true } },
  collections: { select: { amount: true } },
  trip: { select: { departureTime: true } },
} satisfies Prisma.BookingSelect;

type Leg = Prisma.BookingGetPayload<{ select: typeof LEG_SELECT }>;

/** What one record still owes, in halalas; nothing on a cancelled or settled one. */
export const legOwed = (leg: Pick<Leg, 'status' | 'payment' | 'collections'>) =>
  (JOURNEY_OWING_STATUSES as readonly string[]).includes(leg.status) ? paymentFigures(leg.payment, leg.collections).remaining : 0;

/** Earliest trip first, then by id: a fixed order, so every action locks a journey's rows in the same order. */
const byDeparture = (a: Leg, b: Leg) => a.trip.departureTime.getTime() - b.trip.departureTime.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Every live record of the booking's journey, earliest trip first; just the booking itself when it has no group. */
export async function journeyLegs(db: Db, bookingId: string): Promise<Leg[]> {
  const booking = await db.booking.findUnique({ where: { id: bookingId }, select: LEG_SELECT });
  if (!booking) return [];
  if (!booking.groupReference) return [booking];
  const legs = await db.booking.findMany({ where: { groupReference: booking.groupReference, status: { not: 'CANCELLED' } }, select: LEG_SELECT });
  if (!legs.some((leg) => leg.id === booking.id)) legs.push(booking);
  return legs.sort(byDeparture);
}

/**
 * For each booking given, what its whole journey still owes in halalas (the sum over the records of its group), and the
 * record ids of that journey. Read in two queries whatever the number of bookings.
 */
export async function journeyOwedByBooking(db: Db, bookingIds: string[]) {
  const result = new Map<string, { owed: number; legIds: string[] }>();
  if (bookingIds.length === 0) return result;
  const own = await db.booking.findMany({ where: { id: { in: [...new Set(bookingIds)] } }, select: LEG_SELECT });
  const groups = [...new Set(own.map((row) => row.groupReference).filter((group): group is string => !!group))];
  const siblings = groups.length ? await db.booking.findMany({ where: { groupReference: { in: groups }, status: { not: 'CANCELLED' } }, select: LEG_SELECT }) : [];
  const byGroup = new Map<string, Leg[]>();
  for (const leg of siblings) byGroup.set(leg.groupReference!, [...(byGroup.get(leg.groupReference!) ?? []), leg]);
  for (const booking of own) {
    const legs = booking.groupReference ? byGroup.get(booking.groupReference) ?? [booking] : [booking];
    const all = legs.some((leg) => leg.id === booking.id) ? legs : [...legs, booking];
    all.sort(byDeparture);
    result.set(booking.id, { owed: all.reduce((sum, leg) => sum + legOwed(leg), 0), legIds: all.map((leg) => leg.id) });
  }
  return result;
}
