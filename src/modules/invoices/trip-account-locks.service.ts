import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import * as argon2 from 'argon2';
import { PERMISSION_USER_SELECT, cityPermissionsOf, holdsPermissionWhere, permissionsOf } from '../../common/permissions';
import { PrismaService } from '../../common/services/prisma.service';
import { CITIES_ALL } from '../../common/utils/city-scope.util';
import { LockActor, controlsLockOf, loadLockAuthority, lockAuthorityOf, lockOfTrip, lockOpenFor, logTripAccountAccess } from '../../common/utils/trip-account-lock.util';

/** Wrong numbers in a row before entry stops for a while. */
export const PIN_ATTEMPTS = 5;
const PIN_BLOCK_MS = 15 * 60_000;
/** How long the account stays open to someone after their right number; every request checks it on the server. */
const PASS_MS = 30 * 60_000;
const ACCESS_LOG_SIZE = 100;

const ACCESS_LABELS = {
  OPENED: 'فتح الحساب بالرقم السري',
  OPENED_AS_MANAGER: 'فتح الحساب بصفته مديرًا عامًا',
  FAILED: 'رقم سري خاطئ',
  BLOCKED: 'توقف الدخول مؤقتًا بعد 5 محاولات خاطئة',
  DENIED: 'محاولة دخول من غير المسموح لهم',
  LOCKED: 'قفل حساب الرحلة',
  MEMBERS_CHANGED: 'تعديل المسموح لهم',
  UNLOCKED: 'فك القفل',
  PIN_SET: 'تعيين رقم سري',
} as const;

const minutesUntil = (at: Date) => Math.max(1, Math.ceil((at.getTime() - Date.now()) / 60_000));

/**
 * «قفل حساب الرحلة برقم سري»: the general manager (a city or more) locks a journey's account, chooses who may still enter,
 * and gives each of them a number of their own. What a locked account hides is decided in trip-account-lock.util.
 */
@Injectable()
export class TripAccountLocksService {
  constructor(private prisma: PrismaService) {}

  private async tripOf(actor: LockActor, tripId: string) {
    const trip = await lockOfTrip(this.prisma, tripId, actor.userId);
    if (!trip) throw new NotFoundException('الرحلة غير موجودة');
    return trip;
  }

  private async controlled(actor: LockActor, tripId: string) {
    const trip = await this.tripOf(actor, tripId);
    if (!controlsLockOf(await loadLockAuthority(this.prisma, actor), trip)) {
      throw new ForbiddenException('قفل حساب الرحلة وفكه وتعيين الأرقام السرية للمدير العام على مدينة الرحلة أو أعلى فقط');
    }
    return trip;
  }

  /**
   * Who may be allowed in: working employees who see the trip accounts and reach this trip's city. Someone who always enters
   * (the general manager, the owner) is not listed: they need no number.
   */
  private async candidatesOf(trip: { ownerCityId: string }) {
    const people = await this.prisma.user.findMany({
      where: { blockedAt: null, AND: [holdsPermissionWhere(['trip_accounts.view'])] },
      select: {
        id: true,
        name: true,
        ...PERMISSION_USER_SELECT,
        branch: { select: { name: true, cityId: true } },
        cityRoles: { select: { cityId: true } },
        tripAccountPin: { select: { userId: true } },
      },
      orderBy: { name: 'asc' },
    });
    return people.flatMap((person) => {
      const allPermissions = permissionsOf(person);
      if (!allPermissions.includes('trip_accounts.view')) return [];
      const everyCity = person.role === 'ADMIN' || allPermissions.includes(CITIES_ALL);
      const cityIds = everyCity ? null : [...new Set([...(person.branch ? [person.branch.cityId] : []), ...person.cityRoles.map((row) => row.cityId)])];
      if (cityIds && !cityIds.includes(trip.ownerCityId)) return [];
      if (controlsLockOf(lockAuthorityOf({ role: person.role, allPermissions, allCityPermissions: cityPermissionsOf(person), cityIds }), trip)) return [];
      return [{ id: person.id, name: person.name ?? 'موظف', branchName: person.branch?.name ?? null, hasPin: !!person.tripAccountPin }];
    });
  }

  /** What the screen needs before anything else: whether the account is open to the caller, and what the manager may set. */
  async state(actor: LockActor, tripId: string) {
    const trip = await this.tripOf(actor, tripId);
    const authority = await loadLockAuthority(this.prisma, actor);
    const controls = controlsLockOf(authority, trip);
    const member = trip.lock?.members[0] ?? null;
    const open = !trip.lock || lockOpenFor(authority, { trip, members: trip.lock.members }, actor.userId);
    // Someone turned away is written down even when the screen asks before opening anything.
    if (!open && !member) await logTripAccountAccess(this.prisma, actor, trip, 'DENIED', { onceInAWhile: true });

    const pin = member && !open ? await this.prisma.tripAccountPin.findUnique({ where: { userId: actor.userId }, select: { failedAttempts: true, blockedUntil: true } }) : null;
    const blocked = !!pin?.blockedUntil && pin.blockedUntil > new Date();
    const members = controls && trip.lock ? await this.prisma.tripAccountLockMember.findMany({ where: { tripId: trip.id }, select: { userId: true } }) : [];
    return {
      tripId: trip.id,
      tripCode: trip.code,
      locked: !!trip.lock,
      lockedAt: trip.lock?.lockedAt ?? null,
      lockedByName: trip.lock?.lockedByName ?? null,
      open,
      controls,
      allowed: !!member,
      openUntil: open && !controls ? member?.grantedUntil ?? null : null,
      hasPin: !!pin,
      attempts: PIN_ATTEMPTS,
      // A stop that ran out starts the count again.
      attemptsLeft: blocked ? 0 : pin?.blockedUntil ? PIN_ATTEMPTS : Math.max(0, PIN_ATTEMPTS - (pin?.failedAttempts ?? 0)),
      blockedUntil: blocked ? pin!.blockedUntil : null,
      memberIds: members.map((row) => row.userId),
      candidates: controls ? await this.candidatesOf(trip) : [],
    };
  }

  /** Locks the journey (both legs), or changes who may enter one already locked. */
  async lock(actor: LockActor, tripId: string, userIds: string[]) {
    const trip = await this.controlled(actor, tripId);
    const chosen = [...new Set(userIds)];
    const candidates = await this.candidatesOf(trip);
    const current = trip.lock ? (await this.prisma.tripAccountLockMember.findMany({ where: { tripId: trip.id }, select: { userId: true } })).map((row) => row.userId) : [];
    // One already on the list may have lost their reach since; they can stay or be taken off, but nobody new is added so.
    if (chosen.some((id) => !current.includes(id) && !candidates.some((person) => person.id === id))) {
      throw new BadRequestException('اختر من الموظفين الذين يرون حسابات رحلات هذه المدينة');
    }
    const added = chosen.filter((id) => !current.includes(id));
    const names = candidates.filter((person) => chosen.includes(person.id)).map((person) => person.name);
    await this.prisma.$transaction(async (tx) => {
      await tx.tripAccountLock.upsert({ where: { tripId: trip.id }, create: { tripId: trip.id, lockedById: actor.userId, lockedByName: actor.name ?? null }, update: {} });
      await tx.tripAccountLockMember.deleteMany({ where: { tripId: trip.id, userId: { notIn: chosen } } });
      if (added.length) {
        await tx.tripAccountLockMember.createMany({ data: added.map((userId) => ({ tripId: trip.id, userId, addedByName: actor.name ?? null })), skipDuplicates: true });
      }
      await logTripAccountAccess(tx, actor, trip, trip.lock ? 'MEMBERS_CHANGED' : 'LOCKED', { note: names.length ? `المسموح لهم: ${names.join('، ')}` : 'دون السماح لأحد غير المدير العام' });
    });
    return this.state(actor, tripId);
  }

  async unlock(actor: LockActor, tripId: string) {
    const trip = await this.controlled(actor, tripId);
    await this.prisma.$transaction(async (tx) => {
      const removed = await tx.tripAccountLock.deleteMany({ where: { tripId: trip.id } });
      if (removed.count === 0) throw new ConflictException('حساب هذه الرحلة غير مقفل');
      await logTripAccountAccess(tx, actor, trip, 'UNLOCKED');
    });
    return this.state(actor, tripId);
  }

  /** Gives an employee their own number, or a new one: whatever they had opened with the old one closes. */
  async setPin(actor: LockActor, tripId: string, userId: string, pin: string) {
    const trip = await this.controlled(actor, tripId);
    const person = (await this.candidatesOf(trip)).find((row) => row.id === userId);
    if (!person) throw new BadRequestException('يُعيَّن الرقم السري لموظف يرى حسابات رحلات هذه المدينة');
    if (/^(\d)\1{3}$/.test(pin)) throw new BadRequestException('اختر رقمًا لا تتكرر فيه الخانة نفسها أربع مرات');
    const data = { pinHash: await argon2.hash(pin), failedAttempts: 0, blockedUntil: null, setAt: new Date(), setById: actor.userId, setByName: actor.name ?? null };
    await this.prisma.$transaction(async (tx) => {
      await tx.tripAccountPin.upsert({ where: { userId }, create: { userId, ...data }, update: data });
      await tx.tripAccountLockMember.updateMany({ where: { userId }, data: { grantedUntil: null } });
      await logTripAccountAccess(tx, actor, trip, 'PIN_SET', { note: person.name });
    });
    return { success: true };
  }

  /**
   * A right number opens this journey's account to its holder for a while. The try is counted before the number is checked,
   * so tries sent together cannot go past the limit.
   */
  async open(actor: LockActor, tripId: string, pin: string) {
    const trip = await this.tripOf(actor, tripId);
    if (!trip.lock) return this.state(actor, tripId);
    if (controlsLockOf(await loadLockAuthority(this.prisma, actor), trip)) return this.state(actor, tripId);
    if (!trip.lock.members.length) {
      await logTripAccountAccess(this.prisma, actor, trip, 'DENIED', { onceInAWhile: true });
      throw new ForbiddenException('لست من المسموح لهم بدخول حساب هذه الرحلة');
    }
    const userId = actor.userId;
    const now = new Date();
    await this.prisma.tripAccountPin.updateMany({ where: { userId, blockedUntil: { lte: now } }, data: { failedAttempts: 0, blockedUntil: null } });
    const counted = await this.prisma.tripAccountPin.updateMany({ where: { userId, blockedUntil: null, failedAttempts: { lt: PIN_ATTEMPTS } }, data: { failedAttempts: { increment: 1 } } });
    const row = await this.prisma.tripAccountPin.findUnique({ where: { userId } });
    if (!row) throw new ConflictException('لم يُعيَّن لك رقم سري بعد، اطلبه من المدير العام');
    if (counted.count === 0) throw await this.stopped(userId, row.blockedUntil);

    if (!(await argon2.verify(row.pinHash, pin))) {
      const left = Math.max(0, PIN_ATTEMPTS - row.failedAttempts);
      await logTripAccountAccess(this.prisma, actor, trip, 'FAILED', { note: `المتبقي ${left}` });
      if (left === 0) {
        await logTripAccountAccess(this.prisma, actor, trip, 'BLOCKED');
        throw await this.stopped(userId, row.blockedUntil);
      }
      throw new BadRequestException(`الرقم السري غير صحيح، المتبقي ${left} ${left === 1 ? 'محاولة' : 'محاولات'}`);
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.tripAccountPin.update({ where: { userId }, data: { failedAttempts: 0, blockedUntil: null } });
      const granted = await tx.tripAccountLockMember.updateMany({ where: { tripId: trip.id, userId }, data: { grantedUntil: new Date(Date.now() + PASS_MS) } });
      if (granted.count === 0) throw new ForbiddenException('لست من المسموح لهم بدخول حساب هذه الرحلة');
      await logTripAccountAccess(tx, actor, trip, 'OPENED');
    });
    return this.state(actor, tripId);
  }

  /** The refusal while entry is stopped; the stop starts here when this try was the one that used up the limit. */
  private async stopped(userId: string, until: Date | null) {
    const blockedUntil = until ?? new Date(Date.now() + PIN_BLOCK_MS);
    if (!until) await this.prisma.tripAccountPin.updateMany({ where: { userId, blockedUntil: null, failedAttempts: { gte: PIN_ATTEMPTS } }, data: { blockedUntil } });
    return new HttpException(`توقف الدخول مؤقتًا بعد ${PIN_ATTEMPTS} محاولات خاطئة، حاول بعد ${minutesUntil(blockedUntil)} دقيقة`, HttpStatus.TOO_MANY_REQUESTS);
  }

  /** Who opened the account and when, failed tries included; for whoever controls the lock. */
  async log(actor: LockActor, tripId: string) {
    const trip = await this.controlled(actor, tripId);
    const rows = await this.prisma.tripAccountAccessLog.findMany({ where: { tripId: trip.id }, orderBy: { createdAt: 'desc' }, take: ACCESS_LOG_SIZE });
    return rows.map((row) => ({ id: row.id, at: row.createdAt, userName: row.userName, kind: row.kind, label: ACCESS_LABELS[row.kind], note: row.note }));
  }
}
