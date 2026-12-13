import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PERMISSIONS_KEY, SELLS_FOREIGN_TRIPS_KEY } from '../decorators/auth.decorators';
import { PrismaService } from '../services/prisma.service';

/** Staff routes whose `:id` is a trip's id; any route's `:tripId` is one too. */
const TRIP_ID_ROUTE = /\/(trips\/(admin\/)?|trip-accounts\/):id(\/|$)/;

/**
 * «المدن»: an employee reaching one trip by its id — opening it, editing it, running it, its manifest, its account —
 * is refused when the trip belongs to (ownerCityId) a city the employee is not in, unless the route sells seats
 * (@SellsForeignTrips): a branch may sell another city's trip but not manage it, run its finances or print its manifest.
 * Crew assigned to the trip always reach it, whatever their city. Customers' routes (no permission needed) are left alone.
 * Behaviour change (2026-12-13): trips are no longer matched by city NAME (origin / destination / User.cityScope); the
 * owning city alone decides. Lists are filtered by the services themselves (permission-scope.util tripWhere).
 */
@Injectable()
export class TripScopeGuard implements CanActivate {
  constructor(
    private reflector: Reflector,
    private prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const req = context.switchToHttp().getRequest();
    const user = req.user as { userId?: string; role?: string; cityIds?: string[] | null } | undefined;
    if (!user?.userId || user.role === 'PASSENGER' || user.role === 'ADMIN') return true;
    const staffRoute = this.reflector.getAllAndOverride<string[] | undefined>(PERMISSIONS_KEY, [context.getHandler(), context.getClass()]);
    if (!staffRoute?.length) return true;

    const routePath: string = req.route?.path ?? '';
    const tripId: unknown = req.params?.tripId ?? (TRIP_ID_ROUTE.test(routePath) ? req.params?.id : undefined);
    if (typeof tripId !== 'string' || !tripId) return true;

    // The trip's owning city must be one of the employee's (null: every city), except on sale routes.
    const sells = !!this.reflector.getAllAndOverride<boolean | undefined>(SELLS_FOREIGN_TRIPS_KEY, [context.getHandler(), context.getClass()]);
    if (!Array.isArray(user.cityIds) || sells) return true;

    const trip = await this.prisma.trip.findUnique({
      where: { id: tripId },
      select: {
        ownerCityId: true,
        drivers: { where: { userId: user.userId }, select: { id: true } },
        supervisors: { where: { userId: user.userId }, select: { id: true } },
      },
    });
    // A missing trip is the service's to report. Crew assigned to the trip always reach it.
    if (!trip || trip.drivers.length > 0 || trip.supervisors.length > 0) return true;
    if (!user.cityIds.includes(trip.ownerCityId)) throw new ForbiddenException('هذه الرحلة تخص مدينة أخرى');
    return true;
  }
}
