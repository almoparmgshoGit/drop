import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

type Db = Prisma.TransactionClient | { user: Prisma.TransactionClient['user']; branch: Prisma.TransactionClient['branch'] };

/** «الوصول إلى كل المدن»: the owner and the head office. Without it an employee works in their own cities only. */
export const CITIES_ALL = 'cities.all';

/**
 * The cities an employee's money and reports are held to. { all: true } for an admin or a holder of cities.all; otherwise
 * the city of their branch with the cities they manage or keep the box of (CityStaff), and every branch of those cities.
 */
export type CityAccess = { all: true; cityIds?: undefined; branchIds?: undefined } | { all: false; cityIds: string[]; branchIds: string[] };

/** Every city, for internal callers that act on no one's behalf. */
export const ALL_CITIES: CityAccess = { all: true };

/**
 * Loads an employee's cities: {branch.cityId} ∪ CityStaff.cityId, and the branches of those cities.
 * permissions are what the request's actor holds (actor.permissions).
 */
export async function loadCityAccess(db: Db, userId: string | null | undefined, permissions: readonly string[] | null | undefined): Promise<CityAccess> {
  if (!userId) return ALL_CITIES;
  if ((permissions ?? []).includes(CITIES_ALL)) return ALL_CITIES;
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { role: true, branch: { select: { cityId: true } }, cityRoles: { select: { cityId: true } } },
  });
  if (!user) return { all: false, cityIds: [], branchIds: [] };
  if (user.role === 'ADMIN') return ALL_CITIES;
  const cityIds = [...new Set([...(user.branch ? [user.branch.cityId] : []), ...user.cityRoles.map((role) => role.cityId)])];
  if (!cityIds.length) return { all: false, cityIds: [], branchIds: [] };
  const branches = await db.branch.findMany({ where: { cityId: { in: cityIds } }, select: { id: true } });
  return { all: false, cityIds, branchIds: branches.map((branch) => branch.id) };
}

/** A Branch filter for the cities in reach: no filter for every city. */
export function cityWhereForBranch(limit: CityAccess): Prisma.BranchWhereInput {
  return limit.all ? {} : { cityId: { in: limit.cityIds } };
}

/** Whether a city is in reach. */
export const canReachCity = (limit: CityAccess, cityId: string | null | undefined) => limit.all || (!!cityId && limit.cityIds.includes(cityId));

/** Whether a branch is in reach (a branch of one of the employee's cities). */
export const canReachBranch = (limit: CityAccess, branchId: string | null | undefined) => limit.all || (!!branchId && limit.branchIds.includes(branchId));

/** Refuses a city outside the employee's cities. */
export function assertCity(limit: CityAccess, cityId: string | null | undefined) {
  if (!canReachCity(limit, cityId)) throw new ForbiddenException('هذه المدينة خارج نطاق صلاحيتك');
}

/** Refuses a branch that is not in one of the employee's cities. */
export function assertBranchInCity(limit: CityAccess, branchId: string | null | undefined) {
  if (!canReachBranch(limit, branchId)) throw new ForbiddenException('هذا الفرع خارج نطاق مدينتك');
}

/**
 * The city filter for a request that may name a city: the named one (once checked), or every city in reach.
 * undefined means no filter.
 */
export function scopedCityIds(limit: CityAccess, requested?: string | null): string[] | undefined {
  if (requested) {
    assertCity(limit, requested);
    return [requested];
  }
  return limit.all ? undefined : limit.cityIds;
}
