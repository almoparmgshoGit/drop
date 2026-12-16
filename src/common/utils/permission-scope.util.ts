import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PERMISSION_USER_SELECT, Program, cityPermissionsOf } from '../permissions';
import { CITIES_ALL, loadCityAccess } from './city-scope.util';

/**
 * «فرعه / مدينته» (user decision 2026-12-13, backend/docs/branch-scope-plan.md): every permission works on the employee's
 * own branch only; a permission held at city level («key@city», listed plain in req.user.cityPermissions) reaches every
 * branch of the employee's cities (req.user.cityIds / cityBranchIds: their branch's city + CityStaff). Only an admin and
 * a holder of cities.all reach everything. The old wideners (bookings/cash/finance/vouchers/hr.all_branches,
 * branches.all, owner.confirm as «all branches», User.cityScope) no longer widen anything.
 */

type Db = Prisma.TransactionClient | { user: Prisma.TransactionClient['user']; branch: Prisma.TransactionClient['branch'] };

/** Who asks: req.user as the JWT strategy builds it. Anything missing is read from the database by loadScopeFor. */
export type ScopeUser = {
  userId?: string;
  role?: string | null;
  /** The employee's own branch (null: none). */
  branchId?: string | null;
  permissions?: string[];
  allPermissions?: string[];
  /** Plain keys held at city level in the request's program. */
  cityPermissions?: string[];
  /** The employee's cities (null: every city). */
  cityIds?: string[] | null;
  /** Every branch of those cities (null: every branch). */
  cityBranchIds?: string[] | null;
  /** The program the request came from (X-Durob-App). */
  program?: Program | string | null;
  /** Whether the employee's branch sees the app / website bookings (no branch) on its city's trips (Branch.seesOnlineBookings). */
  branchSeesOnline?: boolean;
  /** The city of the employee's branch (null: no branch). */
  branchCityId?: string | null;
};

/**
 * Where an employee's permission reaches:
 * - ALL: everything (an admin, cities.all);
 * - CITY: every branch of their cities (branchIds, their own included) and the cities themselves (cityIds);
 * - BRANCH: their own branch only (branchId null: they have no branch, so no branch data at all).
 */
export type PermissionScope =
  | { kind: 'ALL' }
  | { kind: 'CITY'; branchIds: string[]; cityIds: string[] }
  | {
      kind: 'BRANCH';
      branchId: string | null;
      cityIds: string[];
      /** Set when the branch sees the app / website bookings (Branch.seesOnlineBookings, set by the owner): those of its city. */
      online?: { cityId: string } | null;
    };

/** An admin, or a holder of cities.all (in any program: the cities are the person's, not a program's). */
export function seesEveryCity(user: ScopeUser | null | undefined): boolean {
  if (!user) return false;
  if (user.role === 'ADMIN') return true;
  if ((user.allPermissions ?? user.permissions ?? []).includes(CITIES_ALL)) return true;
  // The JWT strategy sets both to null for an admin or cities.all.
  return user.cityIds === null && user.cityBranchIds === null;
}

/**
 * The reach of one permission (or the widest of several: CITY when any of them is held at city level). The keys are plain
 * (no program prefix, no «@city»). Synchronous: reads only what req.user carries; use loadScopeFor when the actor may
 * not carry its cities / city permissions.
 */
export function scopeFor(user: ScopeUser | null | undefined, key: string | readonly string[]): PermissionScope {
  if (seesEveryCity(user)) return { kind: 'ALL' };
  const keys = typeof key === 'string' ? [key] : key;
  const own = user?.branchId ?? null;
  const cityIds = user?.cityIds ?? [];
  const atCity = user?.cityPermissions ?? [];
  if (keys.some((one) => atCity.includes(one))) {
    const branchIds = [...new Set([...(own ? [own] : []), ...(user?.cityBranchIds ?? [])])];
    return { kind: 'CITY', branchIds, cityIds };
  }
  const online = own && user?.branchSeesOnline && user.branchCityId ? { cityId: user.branchCityId } : null;
  return { kind: 'BRANCH', branchId: own, cityIds, online };
}

/**
 * scopeFor for an actor that may not carry everything (a hand-built actor, a background caller): reads the missing
 * role/branch, cities and city-level permissions from the database first. No actor (internal jobs): ALL.
 */
export async function loadScopeFor(db: Db, actor: ScopeUser | null | undefined, key: string | readonly string[]): Promise<PermissionScope> {
  if (!actor) return { kind: 'ALL' };
  return scopeFor(await completeScopeUser(db, actor), key);
}

/** The actor with its role, branch, cities and city-level permissions filled in from the database when missing. */
export async function completeScopeUser(db: Db, actor: ScopeUser): Promise<ScopeUser> {
  if (seesEveryCity(actor) || !actor.userId) return actor;
  const needsUser =
    actor.role === undefined ||
    actor.branchId === undefined ||
    actor.cityPermissions === undefined ||
    actor.branchSeesOnline === undefined ||
    actor.branchCityId === undefined;
  const needsCities = actor.cityIds === undefined || actor.cityBranchIds === undefined;
  if (!needsUser && !needsCities) return actor;
  const filled: ScopeUser = { ...actor };
  if (needsUser) {
    const me = await db.user.findUnique({
      where: { id: actor.userId },
      select: { branchId: true, branch: { select: { cityId: true, seesOnlineBookings: true } }, ...PERMISSION_USER_SELECT },
    });
    if (!me) return { ...filled, role: filled.role ?? 'STAFF', branchId: null, cityPermissions: [], cityIds: [], cityBranchIds: [], branchSeesOnline: false, branchCityId: null };
    if (filled.role === undefined) filled.role = me.role;
    if (filled.branchId === undefined) filled.branchId = me.branchId;
    // The app / website bookings flag of the branch the actor works at (only when it is the branch read here).
    const sameBranch = filled.branchId === me.branchId;
    if (filled.branchSeesOnline === undefined) filled.branchSeesOnline = sameBranch ? !!me.branch?.seesOnlineBookings : false;
    if (filled.branchCityId === undefined) filled.branchCityId = sameBranch ? me.branch?.cityId ?? null : null;
    if (filled.cityPermissions === undefined) {
      const program = filled.program && ['panel', 'cashier', 'team'].includes(filled.program) ? (filled.program as Program) : undefined;
      filled.cityPermissions = cityPermissionsOf(me, program);
    }
    if (seesEveryCity(filled)) return filled;
  }
  if (needsCities) {
    const access = await loadCityAccess(db, actor.userId, filled.allPermissions ?? filled.permissions);
    filled.cityIds = access.all ? null : access.cityIds;
    filled.cityBranchIds = access.all ? null : access.branchIds;
  }
  return filled;
}

/** Whether a scope reaches more than the employee's own branch (CITY or ALL). */
export const isWide = (scope: PermissionScope) => scope.kind !== 'BRANCH';

/** The branch ids a scope reaches: undefined for every branch. */
export function scopeBranchIds(scope: PermissionScope): string[] | undefined {
  if (scope.kind === 'ALL') return undefined;
  if (scope.kind === 'CITY') return scope.branchIds;
  return scope.branchId ? [scope.branchId] : [];
}

/** Whether a branch is in reach (a record with no branch: only for ALL). */
export function canReachBranchIn(scope: PermissionScope, branchId: string | null | undefined): boolean {
  if (scope.kind === 'ALL') return true;
  if (!branchId) return false;
  return scope.kind === 'CITY' ? scope.branchIds.includes(branchId) : scope.branchId === branchId;
}

/** Refuses a branch out of reach. */
export function assertBranchInScope(scope: PermissionScope, branchId: string | null | undefined, message = 'هذا الفرع خارج نطاق صلاحيتك') {
  if (!canReachBranchIn(scope, branchId)) throw new ForbiddenException(message);
}

/**
 * A Prisma filter on a branch column for a scope: none for ALL, the city's branches for CITY, the own branch for BRANCH
 * (nothing for an employee with no branch). `field` names the column (branchId, sellingBranchId, …).
 */
export function branchIdWhere(scope: PermissionScope): { branchId?: string | { in: string[] } };
export function branchIdWhere<F extends string>(scope: PermissionScope, field: F): { [K in F]?: string | { in: string[] } };
export function branchIdWhere(scope: PermissionScope, field = 'branchId'): Record<string, string | { in: string[] }> {
  if (scope.kind === 'ALL') return {};
  if (scope.kind === 'CITY') return { [field]: { in: scope.branchIds } };
  return { [field]: scope.branchId ? scope.branchId : { in: [] } };
}

/**
 * The app / website bookings of some cities: no branch, made by the customer (source APP) and not a marketer's. A
 * marketer's own booking also has no branch, but it is source BRANCH with a marketerId, so it never matches here.
 */
export function onlineBookingsWhere(cityIds: string[]): Prisma.BookingWhereInput {
  return {
    branchId: null,
    source: 'APP',
    marketerId: null,
    OR: [{ sellingCityId: { in: cityIds } }, { trip: { ownerCityId: { in: cityIds } } }],
  };
}

/**
 * The bookings a scope reaches: Booking.branchId in reach. Bookings with no branch (the app, the website, marketers) are
 * reached at CITY level — sold in one of the employee's cities (sellingCityId) or on a trip their city owns — and at ALL.
 * At BRANCH level only when the owner let the branch see the app / website bookings (scope.online): those of its city,
 * never a marketer's.
 */
export function bookingWhere(scope: PermissionScope): Prisma.BookingWhereInput {
  if (scope.kind === 'ALL') return {};
  if (scope.kind === 'CITY') {
    return {
      OR: [
        { branchId: { in: scope.branchIds } },
        { branchId: null, OR: [{ sellingCityId: { in: scope.cityIds } }, { trip: { ownerCityId: { in: scope.cityIds } } }] },
      ],
    };
  }
  if (!scope.branchId) return { id: { in: [] } };
  if (scope.online) return { OR: [{ branchId: scope.branchId }, onlineBookingsWhere([scope.online.cityId])] };
  return { branchId: scope.branchId };
}

/**
 * Whether one booking is in reach, by the same rule as bookingWhere (select branchId, sellingCityId and trip.ownerCityId;
 * also source and marketerId, which a branch seeing the app / website bookings needs: without them such a booking stays out).
 */
export function bookingInScope(
  scope: PermissionScope,
  booking: {
    branchId: string | null;
    sellingCityId?: string | null;
    trip?: { ownerCityId: string | null } | null;
    source?: string | null;
    marketerId?: string | null;
  },
): boolean {
  if (scope.kind === 'ALL') return true;
  if (scope.kind === 'BRANCH') {
    if (!scope.branchId) return false;
    if (booking.branchId === scope.branchId) return true;
    if (!scope.online || booking.branchId || booking.source !== 'APP' || booking.marketerId !== null) return false;
    const city = scope.online.cityId;
    return booking.sellingCityId === city || booking.trip?.ownerCityId === city;
  }
  if (booking.branchId) return scope.branchIds.includes(booking.branchId);
  return (!!booking.sellingCityId && scope.cityIds.includes(booking.sellingCityId)) || (!!booking.trip?.ownerCityId && scope.cityIds.includes(booking.trip.ownerCityId));
}

/**
 * The trips an employee works with: those owned by one of their cities (Trip.ownerCityId ∈ cityIds). Every trip for an
 * admin or cities.all. Bookings, manifests and money inside a trip stay per bookingWhere / branchIdWhere.
 */
export function tripWhere(user: ScopeUser | null | undefined): Prisma.TripWhereInput {
  if (!user || seesEveryCity(user)) return {};
  return { ownerCityId: { in: user.cityIds ?? [] } };
}

/** Whether a trip (by its owning city) is one of the employee's cities' trips. */
export function canReachTrip(user: ScopeUser | null | undefined, trip: { ownerCityId: string | null | undefined }): boolean {
  if (!user || seesEveryCity(user)) return true;
  return !!trip.ownerCityId && (user.cityIds ?? []).includes(trip.ownerCityId);
}

/**
 * The customers a scope reaches: those with at least one booking in reach (customers have no branch). An exact phone
 * search to book a returning customer is the caller's own exception, returning the basic record only.
 */
export function customerWhere(scope: PermissionScope): Prisma.UserWhereInput {
  if (scope.kind === 'ALL') return {};
  return { bookings: { some: bookingWhere(scope) } };
}

/**
 * The permissions each old «all branches» key used to widen; the 20270209090000_permission_scope migration turned a
 * holder's related keys into «@city» with the same map. Wrappers (branchLimitOf and friends) still called with an old
 * key read its related keys here, so they stay at the employee's branch unless one of these is held at city level.
 */
export const SCOPE_KEYS = {
  bookings: [
    'bookings.view', 'bookings.list', 'bookings.create', 'bookings.price_override', 'bookings.edit', 'bookings.rebook',
    'bookings.edit_requests', 'bookings.unboard', 'bookings.cancel', 'bookings.manage_records', 'bookings.delete',
    'bookings.export', 'bookings.compensate', 'cancellations.review', 'cancellations.approve', 'manifests.view',
    'manifests.inventory', 'customers.view', 'customers.list', 'hotels.view', 'hotels.book', 'data.print', 'marketers.view',
  ],
  cash: [
    'cash.view', 'cash.operate', 'cash.overview', 'cash.reverse', 'custody.issue', 'custody.settle', 'collections.view',
    'collections.collect', 'collections.assign', 'collections.uncollected_decide', 'cash.trace', 'cash.accountability', 'cash.self_receive', 'remittances.view', 'remittances.create', 'remittances.match',
    'invoices.view', 'expenses.view',
  ],
  finance: [
    'dashboard.view', 'analytics.view', 'analytics.export', 'closings.view', 'closings.approve', 'expenses.view',
    'expenses.manage', 'fixed_expenses.view', 'fixed_expenses.manage', 'fixed_expenses.pay', 'performance.view',
    'payments.view', 'refunds.execute', 'cancellations.review', 'cancellations.approve', 'companies.view',
    'companies.manage', 'supplier_requests.view', 'supplier_requests.manage', 'invoices.view', 'tax.view',
    'trip_accounts.view', 'trip_accounts.manage',
  ],
  vouchers: ['vouchers.view', 'vouchers.create', 'vouchers.approve', 'vouchers.post', 'vouchers.void', 'companies.view', 'companies.manage'],
  hr: [
    'hr.view', 'hr.salaries', 'hr.manage', 'hr.delete', 'leaves.approve', 'leaves.manage', 'attendance.view',
    'attendance.manage', 'advances.approve', 'deductions.manage', 'payroll.prepare', 'payroll.approve', 'payroll.pay',
    'settlements.manage', 'employees.view', 'employees.manage',
  ],
  branches: ['branches.view', 'branches.staff', 'performance.view', 'employees.view', 'employees.manage'],
} as const;

/** The old widener keys and the group each stands for. */
const OLD_WIDENERS: Record<string, readonly string[]> = {
  'bookings.all_branches': SCOPE_KEYS.bookings,
  'cash.all_branches': SCOPE_KEYS.cash,
  'finance.all_branches': SCOPE_KEYS.finance,
  'vouchers.all_branches': SCOPE_KEYS.vouchers,
  'hr.all_branches': SCOPE_KEYS.hr,
  'branches.all': SCOPE_KEYS.branches,
};

/** Keys as a scope check reads them: an old widener key stands for its related keys; any other key for itself. */
export function expandScopeKeys(keys: string | readonly string[]): string[] {
  const list = typeof keys === 'string' ? [keys] : keys;
  return [...new Set(list.flatMap((key) => OLD_WIDENERS[key] ?? [key]))];
}
