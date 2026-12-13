import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PermissionScope, customerWhere, scopeBranchIds } from './permission-scope.util';

/**
 * Customers and the data hanging off them have no branch (backend/docs/branch-scope-plan.md, decisions 2 and 4): they are
 * reached through the customer's bookings (customerWhere) or through the staff member who made the record (their branch).
 */

type Db = { user: Prisma.TransactionClient['user'] };

/** The keys whose «مدينته» opens customers of every branch of the employee's cities. */
export const CUSTOMER_KEYS = ['customers.view', 'customers.list'] as const;

/**
 * Customers a support desk may reach: those with a booking in reach, and those with no booking at all (an app sign-up
 * writing to support belongs to no branch yet, so every support desk may answer them). For chats and complaints.
 */
export function customerReachWhere(scope: PermissionScope): Prisma.UserWhereInput {
  if (scope.kind === 'ALL') return {};
  return { OR: [customerWhere(scope), { bookings: { none: {} } }] };
}

/** Staff of the branches in reach (no filter for ALL; nobody for an employee with no branch). */
export function staffWhere(scope: PermissionScope): Prisma.UserWhereInput {
  const ids = scopeBranchIds(scope);
  if (ids === undefined) return { role: { not: 'PASSENGER' } };
  return { role: { not: 'PASSENGER' }, branchId: { in: ids } };
}

/**
 * The ids of the staff of the branches in reach, for records that keep only the id of the employee who made them
 * (Campaign.createdById, Marketer.createdById, Booking.marketerApprovedById). undefined: every employee (ALL).
 * The asking employee is always included, so their own records never disappear.
 */
export async function staffIdsInScope(db: Db, scope: PermissionScope, selfId?: string | null): Promise<string[] | undefined> {
  if (scope.kind === 'ALL') return undefined;
  const ids = scopeBranchIds(scope) ?? [];
  const staff = ids.length ? await db.user.findMany({ where: { role: { not: 'PASSENGER' }, branchId: { in: ids } }, select: { id: true } }) : [];
  return [...new Set([...staff.map((row) => row.id), ...(selfId ? [selfId] : [])])];
}

/** Refuses a customer out of reach (no booking in reach). */
export async function assertCustomerInScope(db: Db, scope: PermissionScope, customerId: string, message = 'هذا العميل خارج نطاق فرعك') {
  if (scope.kind === 'ALL') return;
  const found = await db.user.count({ where: { id: customerId, ...customerWhere(scope) } });
  if (!found) throw new ForbiddenException(message);
}
