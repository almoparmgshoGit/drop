import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PermissionScope, completeScopeUser, expandScopeKeys, scopeFor } from './permission-scope.util';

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
  role?: string | null;
  /** The employee's own branch; read from the database when not passed. */
  branchId?: string | null;
  /** Plain keys held at city level («مدينته») in the request's program; read from the database when not passed. */
  cityPermissions?: string[];
  program?: string | null;
};

/**
 * The old «التقارير والحسابات المالية لكل الفروع» key, removed from the catalogue (2026-12-13). Still accepted by the
 * wrappers below as a name for the finance keys (SCOPE_KEYS.finance): their branch, or their cities where one of those
 * keys is held «مدينته». Nobody holds the key itself any more.
 */
export const FINANCE_ALL_BRANCHES = 'finance.all_branches';

/**
 * Matches no branch: the own branch given to callers that read only branchId, for an employee held to a city who has no
 * branch of their own, so they never fall into the head office's records (branchId null).
 */
export const NO_BRANCH = '__no_branch__';

/**
 * Where an employee is held for data guarded by allPermission — now a thin wrapper over scopeFor (permission-scope.util):
 * - { all: true }: an admin or a holder of cities.all.
 * - { all: false, scope: 'CITY', branchIds, cityIds, branchId }: one of the keys is held at city level («مدينته»): every
 *   branch of their cities. branchId is their own branch (or one of their cities' branches) for callers that read only it.
 * - { all: false, scope: 'BRANCH', branchId, branchIds: [branchId] }: their own branch only. An employee with no branch
 *   reaches no branch data (branchId NO_BRANCH, branchIds []).
 * allPermission names the permissions whose scope decides; an old «all branches» key (finance.all_branches, …) stands for
 * the keys it used to widen (SCOPE_KEYS). Behaviour change (2026-12-13): holding an old widener key, owner.confirm or a
 * User.cityScope no longer widens anything, and a staff member with no branch no longer reaches the head office's records
 * (branchId null) unless they reach every city.
 */
export type BranchLimit =
  | { all: true; branchId?: undefined; branchIds?: undefined; cityIds?: undefined; scope?: undefined }
  | { all: false; branchId: string | null; branchIds: string[]; cityIds: string[]; scope: 'CITY' | 'BRANCH' };

export async function branchLimitOf(db: Db, actor: ScopedActor | null | undefined, allPermission: string | string[] = FINANCE_ALL_BRANCHES): Promise<BranchLimit> {
  // Internal callers (jobs, other services) pass no actor: no limit, as before.
  if (!actor) return { all: true };
  const me = await completeScopeUser(db, actor);
  return branchLimitFromScope(scopeFor(me, expandScopeKeys(allPermission)), me.branchId);
}

/** The BranchLimit shape of a PermissionScope, for code still written against branchLimitOf. */
export function branchLimitFromScope(scope: PermissionScope, ownBranchId?: string | null): BranchLimit {
  if (scope.kind === 'ALL') return { all: true };
  if (scope.kind === 'CITY') {
    const own = ownBranchId && scope.branchIds.includes(ownBranchId) ? ownBranchId : (scope.branchIds[0] ?? NO_BRANCH);
    return { all: false, scope: 'CITY', branchId: own, branchIds: scope.branchIds, cityIds: scope.cityIds };
  }
  return { all: false, scope: 'BRANCH', branchId: scope.branchId ?? NO_BRANCH, branchIds: scope.branchId ? [scope.branchId] : [], cityIds: scope.cityIds };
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
