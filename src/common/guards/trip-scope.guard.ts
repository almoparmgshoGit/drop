import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PERMISSIONS_KEY } from '../decorators/auth.decorators';
import { PrismaService } from '../services/prisma.service';
import { loadCityScope, tripInCity } from '../utils/branch-city.util';

/** Staff routes whose `:id` is a trip's id; any route's `:tripId` is one too. */
const TRIP_ID_ROUTE = /\/(trips\/(admin\/)?|trip-accounts\/):id(\/|$)/;

/**
 * «نطاق المدن»: an employee reaching one trip by its id — opening it, editing it, running it, its manifest, its account —
 * is refused when the trip runs neither from nor to one of their cities. Lists are filtered by the services themselves.
 * Crew assigned to the trip always reach it, whatever their city. Customers' routes (no permission needed) are left alone.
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
    const user = req.user as { userId?: string; role?: string } | undefined;
    if (!user?.userId || user.role === 'PASSENGER' || user.role === 'ADMIN') return true;
    const staffRoute = this.reflector.getAllAndOverride<string[] | undefined>(PERMISSIONS_KEY, [context.getHandler(), context.getClass()]);
    if (!staffRoute?.length) return true;

    const routePath: string = req.route?.path ?? '';
    const tripId: unknown = req.params?.tripId ?? (TRIP_ID_ROUTE.test(routePath) ? req.params?.id : undefined);
    if (typeof tripId !== 'string' || !tripId) return true;

    const scope = await loadCityScope(this.prisma, user.userId);
    // No city to stay inside: every city, or an employee whose branch has no city entered.
    if (scope.all || scope.cities.length === 0) return true;

    const trip = await this.prisma.trip.findUnique({
      where: { id: tripId },
      select: {
        origin: true,
        destination: true,
        departureAreas: { select: { city: true } },
        destinationStops: { select: { city: true } },
        drivers: { where: { userId: user.userId }, select: { id: true } },
        supervisors: { where: { userId: user.userId }, select: { id: true } },
      },
    });
    // A missing trip is the service's to report.
    if (!trip || tripInCity(trip, scope.cities) || trip.drivers.length > 0 || trip.supervisors.length > 0) return true;
    throw new ForbiddenException('هذه الرحلة خارج نطاق مدينتك');
  }
}
