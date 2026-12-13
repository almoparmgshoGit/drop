import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../common/services/prisma.service';
import { PERMISSION_USER_SELECT, Program, cityPermissionsOf, permissionsOf, programOfRequest } from '../../common/permissions';
import { RedisService } from '../../common/services/redis.service';
import { CITIES_ALL, loadCityAccess } from '../../common/utils/city-scope.util';

/** Where a signed-out access token is listed until it would have expired anyway. */
export const revokedTokenKey = (jti: string) => `bl_jti:${jti}`;

/** An employee's cities are kept this long between requests; any change to cities, their staff or a branch's city drops them at once. */
const CITY_ACCESS_TTL_SECONDS = 60;
const CITY_ACCESS_GENERATION_KEY = 'city_access:gen';
const cityAccessKey = (userId: string) => `city_access:${userId}`;

/**
 * Forgets every employee's cached cities: call after a city is added, its staff change, a branch moves to another city,
 * or an employee moves to another branch. Bumps one generation instead of finding each affected account.
 */
export async function forgetCityAccess(redis: RedisService) {
  await redis.set(CITY_ACCESS_GENERATION_KEY, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    config: ConfigService,
    private prisma: PrismaService,
    private redis: RedisService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      algorithms: ['HS256'],
      secretOrKey: config.getOrThrow('JWT_ACCESS_SECRET'),
      passReqToCallback: true,
    });
  }

  /** Each program (panel, cashier, team app) has its own permissions: the request says which one it comes from. */
  async validate(req: any, payload: any) {
    return this.userFor(payload, programOfRequest(req));
  }

  // Role and rank are read from the database so demotions and permission edits apply immediately, not at token expiry.
  // HTTP and the live connection both pass through here, so a signed-out token opens neither.
  // permissions: what the employee holds in the program the request came from (any program when it does not say).
  // allPermissions: what they hold in any program, for the rule that nobody hands out more than they hold.
  async userFor(payload: any, program?: Program) {
    if (payload.jti && (await this.redis.get(revokedTokenKey(payload.jti)))) throw new UnauthorizedException('Token has been revoked');
    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        name: true,
        phone: true,
        blockedAt: true,
        branchId: true,
        branch: { select: { cityId: true, seesOnlineBookings: true } },
        ...PERMISSION_USER_SELECT,
      },
    });
    // Checked on every request, so a block ends a session that is already open.
    if (!user || user.blockedAt) throw new UnauthorizedException();
    const allPermissions = permissionsOf(user);
    return {
      userId: user.id,
      role: user.role,
      program: program ?? null,
      permissions: permissionsOf(user, program),
      allPermissions,
      // «مدينته»: the permissions of this program held at city level (plain keys); the rest work on their own branch only.
      cityPermissions: cityPermissionsOf(user, program),
      allCityPermissions: cityPermissionsOf(user),
      name: user.name,
      phone: user.phone,
      branchId: user.branchId,
      // The owner's per-branch switch: the branch also sees the app / website bookings of its city's trips (permission-scope.util).
      branchSeesOnline: !!user.branch?.seesOnlineBookings,
      branchCityId: user.branch?.cityId ?? null,
      // «المدن»: the cities the employee's money, branches and trips are held to, and every branch of those cities.
      // null: every city (an admin or a holder of cities.all). An empty list reaches no city.
      ...(await this.cityAccessOf(user.id, user.role, allPermissions)),
      jti: payload.jti,
      exp: payload.exp,
    };
  }

  /**
   * The cities an employee is held to, cached briefly. cities.all counts in whichever program it is held: the cities are
   * the person's, not a program's. Customers reach no city (they never use staff routes).
   */
  private async cityAccessOf(userId: string, role: string, allPermissions: string[]): Promise<{ cityIds: string[] | null; cityBranchIds: string[] | null }> {
    if (role === 'ADMIN' || allPermissions.includes(CITIES_ALL)) return { cityIds: null, cityBranchIds: null };
    if (role === 'PASSENGER') return { cityIds: [], cityBranchIds: [] };
    const [generation, cached] = await Promise.all([this.redis.get(CITY_ACCESS_GENERATION_KEY), this.redis.get(cityAccessKey(userId))]);
    if (cached) {
      try {
        const saved = JSON.parse(cached) as { gen: string | null; cityIds: string[]; branchIds: string[] };
        if (saved.gen === generation && Array.isArray(saved.cityIds) && Array.isArray(saved.branchIds)) return { cityIds: saved.cityIds, cityBranchIds: saved.branchIds };
      } catch {
        // A damaged entry is read again from the database.
      }
    }
    const access = await loadCityAccess(this.prisma, userId, allPermissions);
    if (access.all) return { cityIds: null, cityBranchIds: null };
    await this.redis.set(cityAccessKey(userId), JSON.stringify({ gen: generation, cityIds: access.cityIds, branchIds: access.branchIds }), CITY_ACCESS_TTL_SECONDS);
    return { cityIds: access.cityIds, cityBranchIds: access.branchIds };
  }
}
