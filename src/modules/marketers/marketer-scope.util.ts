import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ScopeUser, bookingWhere, scopeFor } from '../../common/utils/permission-scope.util';
import { staffIdsInScope } from '../../common/utils/customer-scope.util';

type Db = { user: Prisma.TransactionClient['user']; marketer: Prisma.TransactionClient['marketer'] };

/** The keys whose «مدينته» opens the marketers of every branch of the employee's cities. marketers.commissions never widens. */
export const MARKETER_KEYS = ['marketers.view', 'marketers.manage'] as const;
export const MARKETER_CUSTODY_KEYS = ['marketers.custody'] as const;

/**
 * «فرعه / مدينته» for marketers (backend/docs/branch-scope-plan.md decision 4). A marketer belongs to no branch, so they
 * are reached through what ties them to the employee's branch (or their cities' branches when the key is held «مدينته»):
 * - a booking carrying their code that is in reach (a counter booking at the branch, or — at city level — one of their
 *   own bookings sold in / on a trip of the employee's cities), or
 * - one of their own bookings approved by a cashier of a branch in reach (Booking.marketerApprovedById), or
 * - the employee who registered them works at a branch in reach (Marketer.createdById), or
 * - their follow-up branch («الفرع المتابع») is in reach.
 * An admin and cities.all see every marketer.
 */
export async function marketerScopeWhere(db: Db, actor: ScopeUser | null | undefined, keys: readonly string[] = MARKETER_KEYS): Promise<Prisma.MarketerWhereInput> {
  if (!actor) return {};
  const scope = scopeFor(actor, keys);
  if (scope.kind === 'ALL') return {};
  const staff = (await staffIdsInScope(db, scope, actor.userId)) ?? [];
  return {
    OR: [
      { bookings: { some: bookingWhere(scope) } },
      { bookings: { some: { marketerApprovedById: { in: staff } } } },
      { createdById: { in: staff } },
      // The branch that follows the marketer up (chat and prepared holds, 2026-12-15).
      { followBranchId: scope.kind === 'CITY' ? { in: scope.branchIds } : (scope.branchId ?? '__none__') },
    ],
  };
}

/** Refuses a marketer out of reach (as not found, like any other marketer the employee cannot see). */
export async function assertMarketerInScope(db: Db, actor: ScopeUser | null | undefined, marketerId: string, keys: readonly string[] = MARKETER_KEYS) {
  const found = await db.marketer.count({ where: { AND: [{ id: marketerId }, await marketerScopeWhere(db, actor, keys)] } });
  if (!found) throw new NotFoundException('المسوّق غير موجود');
}
