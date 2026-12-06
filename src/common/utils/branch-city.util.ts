import { Prisma } from '@prisma/client';

type Db = Prisma.TransactionClient;

/**
 * The trips a city's branch serves: those leaving from its city and those arriving at it, a multi-city route's other
 * boarding cities and destinations included.
 */
export const cityTripWhere = (city: string): Prisma.TripWhereInput => {
  const match = { contains: city, mode: 'insensitive' } as const;
  return { OR: [{ origin: match }, { destination: match }, { departureAreas: { some: { city: match } } }, { destinationStops: { some: { city: match } } }] };
};

/** Whether a trip runs from or to the city, by the same rule as cityTripWhere. */
export const tripInCity = (trip: { origin: string; destination: string; departureAreas?: { city: string }[]; destinationStops?: { city: string }[] }, city: string) => {
  const wanted = city.trim().toLowerCase();
  const cities = [trip.origin, trip.destination, ...(trip.departureAreas ?? []).map((row) => row.city), ...(trip.destinationStops ?? []).map((row) => row.city)];
  return cities.some((name) => name.toLowerCase().includes(wanted));
};

/**
 * The city whose trips and bookings an employee works with: their branch's city, unless they work across branches.
 * Null means no limit: someone with every branch, someone outside any branch, or a branch with no city entered.
 */
export async function servedCity(db: Db, actor: { userId: string; permissions: string[] }) {
  if (actor.permissions.includes('bookings.all_branches')) return null;
  const me = await db.user.findUnique({ where: { id: actor.userId }, select: { branch: { select: { city: true } } } });
  return me?.branch?.city?.trim() || null;
}
