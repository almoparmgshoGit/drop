import { Prisma } from '@prisma/client';

type Db = Prisma.TransactionClient;

const cityList = (city: string | string[]) => (Array.isArray(city) ? city : [city]).map((name) => name.trim()).filter(Boolean);

/**
 * The trips a city's branch serves: those leaving from its city and those arriving at it, a multi-city route's other
 * boarding cities and destinations included. Given several cities, a trip of any of them; given none, no trip.
 */
export const cityTripWhere = (city: string | string[]): Prisma.TripWhereInput => ({
  OR: cityList(city).flatMap((name) => {
    const match = { contains: name, mode: 'insensitive' } as const;
    return [{ origin: match }, { destination: match }, { departureAreas: { some: { city: match } } }, { destinationStops: { some: { city: match } } }];
  }),
});

/** Whether a trip runs from or to the city (or any of the cities), by the same rule as cityTripWhere. */
export const tripInCity = (
  trip: { origin: string; destination: string; departureAreas?: { city: string }[]; destinationStops?: { city: string }[] },
  city: string | string[],
) => {
  const wanted = cityList(city).map((name) => name.toLowerCase());
  const cities = [trip.origin, trip.destination, ...(trip.departureAreas ?? []).map((row) => row.city), ...(trip.destinationStops ?? []).map((row) => row.city)];
  return cities.some((name) => wanted.some((one) => name.toLowerCase().includes(one)));
};

/** What decides an employee's cities, as selected from their account. */
export const CITY_SCOPE_SELECT = { role: true, branchId: true, cityScope: true, scopeCities: true, branch: { select: { city: true } } } as const;
type ScopeRow = Prisma.UserGetPayload<{ select: typeof CITY_SCOPE_SELECT }>;

/**
 * The cities whose trips, operations and trip accounts an employee works with («نطاق المدن» on their account):
 * all: every city (the owner, or «كل المدن»); otherwise the listed cities, their branch's city always among them.
 * branchId is their own branch, for what stays per branch.
 */
export function cityScopeOf(me: ScopeRow | null | undefined): { all: boolean; cities: string[]; branchId: string | null } {
  if (!me) return { all: false, cities: [], branchId: null };
  if (me.role === 'ADMIN' || me.cityScope === 'ALL') return { all: true, cities: [], branchId: me.branchId };
  const own = me.branch?.city?.trim();
  const picked = me.cityScope === 'CITIES' ? me.scopeCities.map((name) => name.trim()).filter(Boolean) : [];
  return { all: false, cities: [...new Set([...(own ? [own] : []), ...picked])], branchId: me.branchId };
}

export async function loadCityScope(db: Db, userId: string) {
  return cityScopeOf(await db.user.findUnique({ where: { id: userId }, select: CITY_SCOPE_SELECT }));
}

/**
 * The cities whose trips an employee sees on the trips and operations screens. Null means no limit: every city, or an
 * employee whose own scope names no city at all (no branch, or a branch with no city entered), as before scopes existed.
 */
export async function servedCity(db: Db, actor: { userId: string; permissions?: string[] }): Promise<string[] | null> {
  const scope = await loadCityScope(db, actor.userId);
  if (scope.all || scope.cities.length === 0) return null;
  return scope.cities;
}

/**
 * The bookings an employee without bookings.all_branches sees besides their branch's own: those on trips of their cities
 * (all of them for «كل المدن»). Empty when they serve no city.
 */
export const cityBookingsWhere = (scope: { all: boolean; cities: string[] }): Prisma.BookingWhereInput[] =>
  scope.all ? [{}] : scope.cities.length ? [{ trip: cityTripWhere(scope.cities) }] : [];
