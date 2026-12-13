import { Prisma } from '@prisma/client';
import { CITIES_ALL, loadCityAccess } from './city-scope.util';
import { PERMISSION_USER_SELECT, permissionsOf } from '../permissions';

type Db = Prisma.TransactionClient;

/**
 * Behaviour change (2026-12-13, backend/docs/branch-scope-plan.md): a trip belongs to the city that owns it
 * (Trip.ownerCityId) — no more matching cities by NAME on origin / destination / departure areas, and User.cityScope /
 * scopeCities no longer widen anything. The helpers below keep their old names so callers compile, but they now take and
 * return CITY IDS (City.id), from the employee's branch city + CityStaff (req.user.cityIds). New code: use tripWhere /
 * canReachTrip / bookingWhere in permission-scope.util.
 */
const cityList = (cityIds: string | string[]) => (Array.isArray(cityIds) ? cityIds : [cityIds]).map((id) => id.trim()).filter(Boolean);

/** The trips owned by one of these cities (ids). Given none, no trip. */
export const cityTripWhere = (cityIds: string | string[]): Prisma.TripWhereInput => ({ ownerCityId: { in: cityList(cityIds) } });

/** Whether a trip is owned by one of these cities (ids). A trip whose owner city was not selected is never in. */
export const tripInCity = (trip: { ownerCityId?: string | null }, cityIds: string | string[]) => !!trip.ownerCityId && cityList(cityIds).includes(trip.ownerCityId);

/**
 * An employee's cities: all for an admin or cities.all; otherwise the ids of their branch's city and their CityStaff
 * cities. branchId is their own branch, for what stays per branch.
 */
export async function loadCityScope(db: Db, userId: string): Promise<{ all: boolean; cities: string[]; branchId: string | null }> {
  const me = await db.user.findUnique({ where: { id: userId }, select: { branchId: true, ...PERMISSION_USER_SELECT } });
  if (!me) return { all: false, cities: [], branchId: null };
  const permissions = permissionsOf(me);
  if (me.role === 'ADMIN' || permissions.includes(CITIES_ALL)) return { all: true, cities: [], branchId: me.branchId };
  const access = await loadCityAccess(db, userId, permissions);
  return access.all ? { all: true, cities: [], branchId: me.branchId } : { all: false, cities: access.cityIds, branchId: me.branchId };
}

/**
 * The cities (ids) whose trips an employee sees on the trips and operations screens; null means every city (an admin or
 * cities.all). Behaviour change: an employee with no city now gets [] (no trip), not null (every trip).
 */
export async function servedCity(db: Db, actor: { userId: string; permissions?: string[]; cityIds?: string[] | null; cityBranchIds?: string[] | null }): Promise<string[] | null> {
  if (actor.cityIds === null && actor.cityBranchIds === null) return null;
  if (Array.isArray(actor.cityIds)) return actor.cityIds;
  const scope = await loadCityScope(db, actor.userId);
  return scope.all ? null : scope.cities;
}

/**
 * Behaviour change: the bookings of their cities' trips are no longer added to an employee's own branch's — bookings are
 * reached by bookingWhere(scopeFor(user, key)) in permission-scope.util. Kept so old callers compile: every booking for
 * «all», otherwise nothing more.
 */
export const cityBookingsWhere = (scope: { all: boolean; cities: string[] }): Prisma.BookingWhereInput[] => (scope.all ? [{}] : []);
