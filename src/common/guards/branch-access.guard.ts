import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';

/** The header the panel sends with the branch an all-branch user is working in. */
export const BRANCH_HEADER = 'x-branch-id';

/**
 * Permissions that let an employee reach more than their own branch in at least one part of the system.
 * Holding one only lets a request past this guard: each service still applies its own, narrower rule.
 */
export const CROSS_BRANCH_PERMISSIONS = [
  'bookings.all_branches',
  'cash.all_branches',
  'finance.all_branches',
  'vouchers.all_branches',
  'owner.confirm',
  'hr.all_branches',
  'branches.all',
  'branches.manage',
  'employees.manage',
] as const;

export const worksAcrossBranches = (permissions: string[] = []) => CROSS_BRANCH_PERMISSIONS.some((key) => permissions.includes(key));

/** The header the panel may send with the city an employee of several cities is working in. */
export const CITY_HEADER = 'x-city-id';

/** Routes whose `:id` is a branch id. */
const BRANCH_ID_ROUTE = /\/branches\/:id(\/|$)/;
/** Routes whose `:id` is a city id. */
const CITY_ID_ROUTE = /(^|\/)cities\/:id(\/|$)/;
const AUTH_ROUTE = /(^|\/)auth\//;

/**
 * Checked on every signed-in request, before any service runs:
 * - an employee bound to one branch who names another branch — in the session header, a `branchId` (or `toBranchId`)
 *   in the path, query or body, or a branch's own `:id` — is refused with 403;
 * - an employee who works across branches but is held to their cities (no cities.all) is refused a branch of another city;
 * - anyone held to their cities is refused a city they are not in: `cityId` in the path, query or body, the x-city-id
 *   header, or a city's own `:id`.
 * Records reached by their own id (a booking, a custody, a drawer) are checked by the services that load them.
 */
@Injectable()
export class BranchAccessGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true;
    const req = context.switchToHttp().getRequest();
    const user = req.user as
      | { role?: string; permissions?: string[]; branchId?: string | null; cityIds?: string[] | null; cityBranchIds?: string[] | null }
      | undefined;
    // Public routes and customers have no branch to stay inside.
    if (!user || user.role === 'PASSENGER') return true;
    const routePath: string = req.route?.path ?? '';
    const isAuthRoute = AUTH_ROUTE.test(routePath);
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;

    const collect = (header: string, key: string, extraKeys: string[], idRoute: RegExp) => {
      const found = new Set<string>();
      const add = (value: unknown) => {
        if (typeof value === 'string' && value.trim()) found.add(value.trim());
      };
      // The account's own routes (who am I, which branches may I use, sign out) still answer a stale header,
      // so a panel remembering a branch from before the employee was moved can correct itself.
      if (!isAuthRoute) add(req.headers?.[header]);
      for (const name of [key, ...extraKeys]) {
        add(req.params?.[name]);
        add(req.query?.[name]);
        if (body) add(body[name]);
      }
      if (idRoute.test(routePath)) add(req.params?.id);
      return found;
    };

    // Cities: whoever is held to their cities (null: every city).
    if (Array.isArray(user.cityIds)) {
      for (const cityId of collect(CITY_HEADER, 'cityId', [], CITY_ID_ROUTE)) {
        if (!user.cityIds.includes(cityId)) throw new ForbiddenException('هذه المدينة خارج نطاق صلاحيتك');
      }
    }

    const branches = collect(BRANCH_HEADER, 'branchId', ['toBranchId'], BRANCH_ID_ROUTE);
    if (worksAcrossBranches(user.permissions)) {
      // Every branch of their cities, or every branch for cities.all.
      if (!Array.isArray(user.cityBranchIds)) return true;
      for (const branchId of branches) {
        if (!user.cityBranchIds.includes(branchId)) throw new ForbiddenException('هذا الفرع خارج نطاق مدينتك');
      }
      return true;
    }
    for (const branchId of branches) {
      if (branchId !== user.branchId) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
    }
    return true;
  }
}
