import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma, TripAccountAccessKind } from '@prisma/client';
import { PERMISSION_USER_SELECT, cityPermissionsOf, permissionsOf } from '../permissions';
import { CITIES_ALL, loadCityAccess } from './city-scope.util';
import { journeyCodeOf } from './trip-code.util';

/**
 * A trip whose account was closed has had its profit posted to the branches, so what decides that profit is frozen until the
 * owner reopens the account. The account lives on the way there, so a way back follows its way there's closing.
 */
export async function assertTripAccountOpen(db: Pick<Prisma.TransactionClient, 'trip'>, tripId: string, what = 'تعديل حساب هذه الرحلة') {
  const trip = await db.trip.findUnique({ where: { id: tripId }, select: { financeClosedAt: true, reverseOf: { select: { financeClosedAt: true } } } });
  if (trip?.financeClosedAt || trip?.reverseOf?.financeClosedAt) {
    throw new ConflictException(`أُغلق حساب هذه الرحلة ورُحّل ربحها، فلا يمكن ${what} إلا بعد أن يعيد المالك فتح الحساب`);
  }
}

/**
 * «قفل حساب الرحلة برقم سري»: the general manager's key. Held at city level («مدينته») it covers the trips of the holder's
 * cities, with cities.all every trip; held on the own branch only it gives nothing here, by the client's decision.
 */
export const TRIP_LOCK_PERMISSION = 'trip_accounts.lock';
const OWNER_PERMISSION = 'owner.confirm';

/** Who asks: req.user, or any actor carrying at least the account (the rest is read from the database). */
export type LockActor = {
  userId: string;
  name?: string | null;
  role?: string | null;
  allPermissions?: string[];
  allCityPermissions?: string[];
  cityIds?: string[] | null;
};

/** Whose locked accounts an actor opens without a number and controls: every trip's, their cities' trips', or none. */
export type LockAuthority = { kind: 'ALL' } | { kind: 'CITY'; cityIds: string[] } | { kind: 'NONE' };

/**
 * The person's role and scope decide, whichever program they sit at: an admin, or the owner or the general manager who reaches
 * every city; a general manager at city level for their cities. Never a name, and never a manager of one branch.
 */
export function lockAuthorityOf(user: { role?: string | null; allPermissions: string[]; allCityPermissions: string[]; cityIds: string[] | null }): LockAuthority {
  if (user.role === 'ADMIN') return { kind: 'ALL' };
  const everyCity = user.cityIds === null || user.allPermissions.includes(CITIES_ALL);
  if (everyCity && (user.allPermissions.includes(TRIP_LOCK_PERMISSION) || user.allPermissions.includes(OWNER_PERMISSION))) return { kind: 'ALL' };
  if (user.allCityPermissions.includes(TRIP_LOCK_PERMISSION) && user.cityIds?.length) return { kind: 'CITY', cityIds: user.cityIds };
  return { kind: 'NONE' };
}

export const controlsLockOf = (authority: LockAuthority, trip: { ownerCityId: string }) =>
  authority.kind === 'ALL' || (authority.kind === 'CITY' && authority.cityIds.includes(trip.ownerCityId));

type LockDb = Pick<Prisma.TransactionClient, 'user' | 'branch' | 'tripAccountLock'>;

/** lockAuthorityOf for an actor that may not carry everything (a hand-built one): what is missing is read from the database. */
export async function loadLockAuthority(db: Pick<Prisma.TransactionClient, 'user' | 'branch'>, actor: LockActor): Promise<LockAuthority> {
  let { role, allPermissions, allCityPermissions, cityIds } = actor;
  if (role === undefined || !allPermissions || !allCityPermissions) {
    const me = await db.user.findUnique({ where: { id: actor.userId }, select: PERMISSION_USER_SELECT });
    if (!me) return { kind: 'NONE' };
    role = me.role;
    allPermissions = permissionsOf(me);
    allCityPermissions = cityPermissionsOf(me);
  }
  if (cityIds === undefined && role !== 'ADMIN') {
    const access = await loadCityAccess(db, actor.userId, allPermissions);
    cityIds = access.all ? null : access.cityIds;
  }
  return lockAuthorityOf({ role, allPermissions, allCityPermissions, cityIds: cityIds ?? null });
}

/** Whether a locked account is open to someone now: they control it, or hold a pass from a right number that has not run out. */
export function lockOpenFor(
  authority: LockAuthority,
  lock: { trip: { ownerCityId: string }; members: { userId: string; grantedUntil: Date | null }[] },
  userId: string,
  now = new Date(),
) {
  return controlsLockOf(authority, lock.trip) || lock.members.some((member) => member.userId === userId && !!member.grantedUntil && member.grantedUntil > now);
}

/**
 * The outbound (D) ids of the journeys whose account is locked and whose figures this actor may not see now. A lock covers the
 * way there and its return, so a report leaves out both legs: see hiddenTripIds. Someone allowed in by number stops being
 * hidden from once they entered it, for as long as the pass lasts. No actor (a system job, an internal caller): nothing hidden.
 */
export async function hiddenJourneyIds(prisma: LockDb, actor: LockActor | null | undefined): Promise<Set<string>> {
  if (!actor?.userId) return new Set();
  const locks = await prisma.tripAccountLock.findMany({
    select: { tripId: true, trip: { select: { ownerCityId: true } }, members: { where: { userId: actor.userId }, select: { userId: true, grantedUntil: true } } },
  });
  // Nothing locked, the usual case: no need to work out who is asking.
  if (locks.length === 0) return new Set();
  const authority = await loadLockAuthority(prisma, actor);
  return new Set(locks.filter((lock) => !lockOpenFor(authority, lock, actor.userId)).map((lock) => lock.tripId));
}

/** The same journeys, as the ids of all their trips (each way there with its return). */
export async function hiddenTripIds(prisma: LockDb & Pick<Prisma.TransactionClient, 'trip'>, actor: LockActor | null | undefined): Promise<Set<string>> {
  const journeys = await hiddenJourneyIds(prisma, actor);
  if (journeys.size === 0) return journeys;
  const returns = await prisma.trip.findMany({ where: { reverseOfTripId: { in: [...journeys] } }, select: { id: true } });
  return new Set([...journeys, ...returns.map((trip) => trip.id)]);
}

/** How the screens recognise the refusal and ask for the number instead of showing an error. */
export const TRIP_ACCOUNT_LOCKED = 'TRIP_ACCOUNT_LOCKED';

/** Reading the same locked account again within this time adds no second line to its log. */
const LOG_AGAIN_AFTER_MS = 30 * 60_000;

type AccessDb = LockDb & Pick<Prisma.TransactionClient, 'trip' | 'tripAccountAccessLog'>;

/** The journey a leg belongs to, with its lock and this person's place on it. Null when there is no such trip. */
export async function lockOfTrip(db: Pick<Prisma.TransactionClient, 'trip'>, tripId: string, userId: string) {
  const select = {
    id: true,
    tripCode: true,
    codeNumber: true,
    codePeriod: true,
    ownerCityId: true,
    reverseTrip: { select: { id: true } },
    accountLock: { select: { lockedAt: true, lockedByName: true, members: { where: { userId }, select: { userId: true, grantedUntil: true } } } },
  } satisfies Prisma.TripSelect;
  const trip = await db.trip.findUnique({ where: { id: tripId }, select: { ...select, reverseOf: { select } } });
  if (!trip) return null;
  // The lock sits on the way there and covers the way back.
  const { accountLock, ...outbound } = trip.reverseOf ?? trip;
  return { id: outbound.id, code: journeyCodeOf(outbound) ?? outbound.tripCode, ownerCityId: outbound.ownerCityId, lock: accountLock };
}

/** One line in the log of who opened a locked account and who was turned away; it never holds up the request itself. */
export async function logTripAccountAccess(
  db: Pick<Prisma.TransactionClient, 'tripAccountAccessLog'>,
  actor: LockActor,
  trip: { id: string; code: string },
  kind: TripAccountAccessKind,
  options: { note?: string; onceInAWhile?: boolean } = {},
) {
  if (options.onceInAWhile) {
    const recent = await db.tripAccountAccessLog.count({ where: { tripId: trip.id, userId: actor.userId, kind, createdAt: { gt: new Date(Date.now() - LOG_AGAIN_AFTER_MS) } } });
    if (recent) return;
  }
  await db.tripAccountAccessLog.create({ data: { tripId: trip.id, tripCode: trip.code, userId: actor.userId, userName: actor.name ?? null, kind, note: options.note ?? null } });
}

/**
 * Refuses a locked trip's account to whoever may not see it now, so a direct link or a call to the API opens nothing without
 * the number. A person not on its list is written down as turned away; a controller's own entry too when `opening` is set.
 */
export async function assertTripUnlocked(db: AccessDb, actor: LockActor | null | undefined, tripId: string, options: { opening?: boolean } = {}) {
  if (!actor?.userId) return;
  const trip = await lockOfTrip(db, tripId, actor.userId);
  if (!trip?.lock) return;
  const authority = await loadLockAuthority(db, actor);
  if (controlsLockOf(authority, trip)) {
    if (options.opening) await logTripAccountAccess(db, actor, trip, 'OPENED_AS_MANAGER', { onceInAWhile: true });
    return;
  }
  if (lockOpenFor(authority, { trip, members: trip.lock.members }, actor.userId)) return;
  const member = trip.lock.members.length > 0;
  if (!member) await logTripAccountAccess(db, actor, trip, 'DENIED', { onceInAWhile: true });
  throw new ForbiddenException({
    statusCode: 403,
    code: TRIP_ACCOUNT_LOCKED,
    message: member ? `حساب الرحلة ${trip.code} مقفل، أدخل رقمك السري لفتحه` : `حساب الرحلة ${trip.code} مقفل، ولست من المسموح لهم بالدخول`,
    tripCode: trip.code,
  });
}
