import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { loadCityAccess } from './city-scope.util';

type Db = Prisma.TransactionClient | { user: Prisma.TransactionClient['user']; branch: Prisma.TransactionClient['branch'] };

/**
 * Who asks, as every controller passes it on: the account and its permissions. When the request's own user is passed
 * (req.user), its cities come with it and are not read again.
 */
export type ScopedActor = {
  userId: string;
  permissions?: string[];
  allPermissions?: string[];
  /** The employee's cities (null: every city); undefined when the caller did not pass them. */
  cityIds?: string[] | null;
  /** Every branch of those cities (null: every branch). */
  cityBranchIds?: string[] | null;
};

/**
 * «التقارير والحسابات المالية لكل الفروع»: reports, closings, the monthly settlement and branch performance, general and
 * fixed expenses, payments and cancellations, client companies and supplier letters. Without it an employee sees their
 * own branch only (an employee with no branch: the head office's own records).
 */
export const FINANCE_ALL_BRANCHES = 'finance.all_branches';

/**
 * Matches no branch: the own branch given to callers that read only branchId, for an employee held to a city who has no
 * branch of their own, so they never fall into the head office's records (branchId null).
 */
export const NO_BRANCH = '__no_branch__';

/**
 * Where an employee is held for data guarded by allPermission (any one of them opens every branch):
 * - { all: true }: every branch of every city.
 * - { all: false, branchIds, cityIds, branchId }: the branches they reach. With an «all branches» permission but no
 *   cities.all: every branch of their cities; otherwise their own branch only. branchId is their own branch (null: the
 *   head office), kept for callers that read only it: they stay on the own branch until moved to branchIds.
 */
export type BranchLimit = { all: true; branchId?: undefined; branchIds?: undefined; cityIds?: undefined } | { all: false; branchId: string | null; branchIds: string[]; cityIds: string[] };

/** The cities of an actor: from the request when it carries them, otherwise from the database. */
async function citiesOf(db: Db, actor: ScopedActor): Promise<{ all: true; cityIds?: undefined; branchIds?: undefined } | { all: false; cityIds: string[]; branchIds: string[] }> {
  if (actor.cityIds === null && actor.cityBranchIds === null) return { all: true };
  if (Array.isArray(actor.cityIds) && Array.isArray(actor.cityBranchIds)) return { all: false, cityIds: actor.cityIds, branchIds: actor.cityBranchIds };
  const access = await loadCityAccess(db, actor.userId, actor.allPermissions ?? actor.permissions);
  return access.all ? { all: true } : { all: false, cityIds: access.cityIds, branchIds: access.branchIds };
}

export async function branchLimitOf(db: Db, actor: ScopedActor | null | undefined, allPermission: string | string[] = FINANCE_ALL_BRANCHES): Promise<BranchLimit> {
  // Internal callers (jobs, other services) pass no actor: no limit, as before.
  if (!actor) return { all: true };
  const keys = Array.isArray(allPermission) ? allPermission : [allPermission];
  const held = actor.permissions ?? [];
  const me = await db.user.findUnique({ where: { id: actor.userId }, select: { branchId: true, role: true } });
  if (me?.role === 'ADMIN') return { all: true };
  const own = me?.branchId ?? null;
  const cities = await citiesOf(db, actor);
  if (keys.some((key) => held.includes(key)) || held.includes('owner.confirm')) {
    if (cities.all) return { all: true };
    // Every branch of their cities; old callers that read branchId stay on one branch of the city, never the head office.
    const inCity = own && cities.branchIds.includes(own) ? own : (cities.branchIds[0] ?? NO_BRANCH);
    return { all: false, branchId: inCity, branchIds: cities.branchIds, cityIds: cities.cityIds };
  }
  return { all: false, branchId: own, branchIds: own ? [own] : [], cityIds: cities.all ? [] : cities.cityIds };
}

/** The Prisma filter on a branchId column for a limit: none for every branch, otherwise the branches in reach. */
export function branchFilter(limit: BranchLimit): { branchId?: { in: string[] } | string | null } {
  if (limit.all) return {};
  // The head office's own records, for an employee of the head office held to them (no branch, no city branches).
  if (!limit.branchIds.length && limit.branchId === null) return { branchId: null };
  return { branchId: { in: limit.branchIds } };
}

/**
 * The branch filter to apply for a request that may name a branch: every branch (or the named one) for whoever sees all,
 * otherwise their own branch, refusing a branch named in the request that is out of their reach.
 * undefined means no filter. For a city, or the whole of an employee's cities, use scopedBranchIds.
 */
export async function scopedBranchId(
  db: Db,
  actor: ScopedActor | null | undefined,
  requested?: string | null,
  allPermission: string | string[] = FINANCE_ALL_BRANCHES,
): Promise<string | null | undefined> {
  const limit = await branchLimitOf(db, actor, allPermission);
  if (limit.all) return requested || undefined;
  if (requested) {
    if (requested !== limit.branchId && !limit.branchIds.includes(requested)) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
    return requested;
  }
  return limit.branchId;
}

/**
 * The branches a request reaches when it may name a branch or a city: the named branch (checked), the branches of the
 * named city (checked), or everything in reach. undefined means no filter; null is the head office's own records.
 */
export async function scopedBranchIds(
  db: Db,
  actor: ScopedActor | null | undefined,
  requested: { branchId?: string | null; cityId?: string | null } = {},
  allPermission: string | string[] = FINANCE_ALL_BRANCHES,
): Promise<string[] | null | undefined> {
  const limit = await branchLimitOf(db, actor, allPermission);
  if (requested.branchId) {
    if (!limit.all && requested.branchId !== limit.branchId && !limit.branchIds.includes(requested.branchId)) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
    if (requested.cityId) {
      const branch = await db.branch.findUnique({ where: { id: requested.branchId }, select: { cityId: true } });
      if (branch && branch.cityId !== requested.cityId) throw new ForbiddenException('هذا الفرع ليس من المدينة المختارة');
    }
    return [requested.branchId];
  }
  if (requested.cityId) {
    if (!limit.all && !limit.cityIds.includes(requested.cityId)) throw new ForbiddenException('هذه المدينة خارج نطاق صلاحيتك');
    const branches = await db.branch.findMany({ where: { cityId: requested.cityId }, select: { id: true } });
    const ids = branches.map((branch) => branch.id);
    return limit.all ? ids : ids.filter((id) => limit.branchIds.includes(id));
  }
  if (limit.all) return undefined;
  if (!limit.branchIds.length && limit.branchId === null) return null;
  return limit.branchIds;
}

/** Refuses a record of a branch out of reach (branchId null: the head office's) to an employee held to some branches. */
export async function assertBranchRecord(
  db: Db,
  actor: ScopedActor | null | undefined,
  recordBranchId: string | null | undefined,
  allPermission: string | string[] = FINANCE_ALL_BRANCHES,
) {
  const limit = await branchLimitOf(db, actor, allPermission);
  if (limit.all) return;
  if (recordBranchId && limit.branchIds.includes(recordBranchId)) return;
  if ((recordBranchId ?? null) !== limit.branchId) throw new ForbiddenException('هذا السجل يخص فرعًا آخر');
}
