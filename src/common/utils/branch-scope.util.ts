import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

type Db = Prisma.TransactionClient | { user: Prisma.TransactionClient['user'] };

/** Who asks, as every controller passes it on: the account and its permissions. */
export type ScopedActor = { userId: string; permissions?: string[] };

/**
 * «التقارير والحسابات المالية لكل الفروع»: reports, closings, the monthly settlement and branch performance, general and
 * fixed expenses, payments and cancellations, client companies and supplier letters. Without it an employee sees their
 * own branch only (an employee with no branch: the head office's own records).
 */
export const FINANCE_ALL_BRANCHES = 'finance.all_branches';

/**
 * The branch an employee is held to for data guarded by allPermission (any one of them opens every branch).
 * Returns { all: true } when they see every branch; otherwise { all: false, branchId } with their own branch,
 * null for an employee of the head office (no branch).
 */
export async function branchLimitOf(
  db: Db,
  actor: ScopedActor | null | undefined,
  allPermission: string | string[] = FINANCE_ALL_BRANCHES,
): Promise<{ all: true; branchId?: undefined } | { all: false; branchId: string | null }> {
  // Internal callers (jobs, other services) pass no actor: no limit, as before.
  if (!actor) return { all: true };
  const keys = Array.isArray(allPermission) ? allPermission : [allPermission];
  const held = actor.permissions ?? [];
  if (keys.some((key) => held.includes(key)) || held.includes('owner.confirm')) return { all: true };
  const me = await db.user.findUnique({ where: { id: actor.userId }, select: { branchId: true, role: true } });
  if (me?.role === 'ADMIN') return { all: true };
  return { all: false, branchId: me?.branchId ?? null };
}

/**
 * The branch filter to apply for a request that may name a branch: every branch (or the named one) for whoever sees all,
 * otherwise their own branch, refusing another branch named in the request.
 * undefined means no filter.
 */
export async function scopedBranchId(
  db: Db,
  actor: ScopedActor | null | undefined,
  requested?: string | null,
  allPermission: string | string[] = FINANCE_ALL_BRANCHES,
): Promise<string | null | undefined> {
  const limit = await branchLimitOf(db, actor, allPermission);
  if (limit.all) return requested || undefined;
  if (requested && requested !== limit.branchId) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
  return limit.branchId;
}

/** Refuses a record of another branch (branchId null: the head office's) to an employee held to their own branch. */
export async function assertBranchRecord(
  db: Db,
  actor: ScopedActor | null | undefined,
  recordBranchId: string | null | undefined,
  allPermission: string | string[] = FINANCE_ALL_BRANCHES,
) {
  const limit = await branchLimitOf(db, actor, allPermission);
  if (limit.all) return;
  if ((recordBranchId ?? null) !== limit.branchId) throw new ForbiddenException('هذا السجل يخص فرعًا آخر');
}
