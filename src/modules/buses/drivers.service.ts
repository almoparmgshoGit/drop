import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as argon2 from 'argon2';
import { EXTRA_RANKS_SELECT, holdsEvery, permissionsOf } from '../../common/permissions';
import { PrismaService } from '../../common/services/prisma.service';
import { normalizeSaudiPhone } from '../../common/utils/phone.util';
import { legacyIdentity, staffIdentityData } from '../../common/utils/staff-identity.util';
import { CreateDriverDto, UpdateDriverDto } from './buses.dto';
import { DRIVER_ELIGIBLE } from '../../common/utils/crew-eligibility.util';
import { ScopeUser, branchIdWhere, scopeFor, seesEveryCity, tripWhere } from '../../common/utils/permission-scope.util';

/**
 * The drivers an employee sees (2026-12-13): those of the branches buses.view / buses.manage reach (their own, their
 * cities' when held «مدينته»), those with no branch (crew any city may assign), and whoever drives or supervises one of
 * their cities' trips. Everyone for an admin, cities.all or an internal caller.
 */
const driversReach = (viewer?: ScopeUser): Prisma.UserWhereInput => {
  if (!viewer || seesEveryCity(viewer)) return {};
  const trips = tripWhere(viewer);
  return {
    OR: [
      branchIdWhere(scopeFor(viewer, ['buses.view', 'buses.manage'])),
      { branchId: null },
      { tripDrivers: { some: { trip: trips } } },
      { tripSupervisors: { some: { trip: trips } } },
    ],
  };
};
import { openTripsWhere, setFixedDriver, splitOpenTrips } from './buses.service';

export interface DriverActor {
  userId: string;
  permissions: string[];
  allPermissions?: string[];
}

const toDate = (value: string, message = 'تاريخ انتهاء الرخصة غير صحيح') => {
  const date = new Date(`${value}T00:00:00.000Z`);
  // Rejects dates like 02-31, which JavaScript would otherwise roll over silently.
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw new BadRequestException(message);
  return date;
};

/** Both the account and the driver registry hold the number uniquely; either clash means the same thing. */
const identityConflict = (err: unknown): never => {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
    const target = String((err.meta as { target?: unknown } | undefined)?.target ?? '');
    if (target.includes('phone')) throw new ConflictException('رقم الجوال هذا مسجل في حساب آخر');
    throw new ConflictException('رقم الهوية هذا مسجل في حساب آخر');
  }
  throw err;
};

const DRIVER_WHERE = DRIVER_ELIGIBLE;

@Injectable()
export class DriversService {
  constructor(private prisma: PrismaService) {}

  async list(viewer?: ScopeUser) {
    const drivers = await this.prisma.user.findMany({
      where: { AND: [DRIVER_WHERE, driversReach(viewer)] },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        phone: true,
        canDrive: true,
        canSupervise: true,
        rank: { select: { name: true, canSupervise: true, job: { select: { tripRole: true } } } },
        extraRanks: { select: { rank: { select: { canSupervise: true, canDrive: true, job: { select: { tripRole: true } } } } } },
        driverProfile: true,
        gender: true,
        birthDate: true,
        idType: true,
        idNumber: true,
        idIssueDate: true,
        idExpiryDate: true,
        fixedBus: { select: { id: true, plateNumber: true, model: true } },
        // Only their cities' trips are named.
        tripDrivers: { where: { trip: { AND: [openTripsWhere(), viewer ? tripWhere(viewer) : {}] } }, select: { trip: { select: { tripCode: true, departureTime: true, tripStatus: true } } } },
      },
    });
    return drivers.map(({ driverProfile, tripDrivers, rank, extraRanks, fixedBus, canDrive, canSupervise, ...driver }) => ({
      ...driver,
      // Marked from their account rather than by their rank's job; such a person can be taken off the list again.
      addedAsDriver: canDrive && rank?.job.tripRole !== 'DRIVER' && !extraRanks.some((held) => held.rank.job.tripRole === 'DRIVER'),
      alsoSupervises: canSupervise || !!rank?.canSupervise || rank?.job.tripRole === 'SUPERVISOR' || extraRanks.some((held) => held.rank.canSupervise || held.rank.job.tripRole === 'SUPERVISOR'),
      fixedBus,
      fixedBusId: fixedBus?.id ?? null,
      rankName: rank?.name ?? null,
      iqamaNumber: driverProfile?.iqamaNumber ?? null,
      nationality: driverProfile?.nationality ?? null,
      licenseExpiry: driverProfile?.licenseExpiry ?? null,
      isActive: driverProfile?.isActive ?? true,
      ...splitOpenTrips(tripDrivers.map((t) => t.trip)),
    }));
  }

  /** Same rule as the employees screen: nobody hands out, or takes over an account holding, access beyond their own. */
  private assertWithinOwnAccess(actor: DriverActor, permissions: string[]) {
    if (!holdsEvery(actor, permissions)) {
      throw new ForbiddenException('لا يمكنك إدارة حساب يتجاوز صلاحياتك');
    }
  }

  async create(actor: DriverActor, dto: CreateDriverDto) {
    const rank = await this.prisma.rank.findFirst({
      where: { job: { tripRole: 'DRIVER' }, OR: [{ permissions: { hasSome: ['team:crew.trips', 'team:crew.trips@city'] } }, { job: { permissions: { hasSome: ['team:crew.trips', 'team:crew.trips@city'] } } }] },
      include: { job: { select: { permissions: true } } },
      orderBy: { createdAt: 'asc' },
    });
    if (!rank) throw new ConflictException('أضف رتبة لوظيفة السائق من صفحة الوظائف والرتب أولًا');
    this.assertWithinOwnAccess(actor, permissionsOf({ role: rank.role, rank }));
    if (dto.fixedBusId && !(await this.prisma.bus.count({ where: { id: dto.fixedBusId } }))) throw new BadRequestException('الباص المحدد غير موجود');
    // A driver is registered with the same official details as every other employee.
    const identity = staffIdentityData({ ...dto, ...(!dto.idType && legacyIdentity(dto.iqamaNumber)) }, { required: true });
    const hireDate = dto.hireDate ? toDate(dto.hireDate, 'تاريخ التعيين غير صحيح') : null;

    const created = await this.prisma.user.create({
      data: {
        ...identity.user,
        ...(hireDate && { employeeProfile: { create: { hireDate } } }),
        name: dto.name,
        phone: normalizeSaudiPhone(dto.phone),
        role: rank.role,
        rankId: rank.id,
        passwordHash: await argon2.hash(dto.password),
        isVerified: true,
        driverProfile: { create: { iqamaNumber: identity.driverNumber, nationality: identity.nationality ?? dto.nationality, licenseExpiry: toDate(dto.licenseExpiry) } },
      },
      select: { id: true },
    }).catch(identityConflict);
    if (dto.fixedBusId) await this.prisma.$transaction((tx) => setFixedDriver(tx, dto.fixedBusId!, created.id));
    return created;
  }

  async update(actor: DriverActor, id: string, dto: UpdateDriverDto) {
    const driver = await this.prisma.user.findFirst({ where: { AND: [{ id }, DRIVER_WHERE, driversReach(actor as ScopeUser)] }, include: { rank: { include: { job: { select: { permissions: true } } } }, extraRanks: EXTRA_RANKS_SELECT, driverProfile: { select: { nationality: true } } } });
    if (!driver) throw new NotFoundException('السائق غير موجود');
    this.assertWithinOwnAccess(actor, permissionsOf(driver));

    if (dto.isActive === false) {
      const open = await this.prisma.tripDriver.findFirst({ where: { userId: id, trip: openTripsWhere() }, select: { trip: { select: { tripCode: true } } } });
      if (open) throw new ConflictException(`السائق مسند للرحلة ${open.trip.tripCode}، غيّر إسنادها قبل إيقافه`);
    }

    const givenId = dto.idType || dto.idNumber || dto.iqamaNumber;
    const identity = staffIdentityData({
      nationality: dto.nationality,
      gender: dto.gender,
      birthDate: dto.birthDate,
      idIssueDate: dto.idIssueDate,
      idExpiryDate: dto.idExpiryDate,
      ...(givenId && (dto.idType ? { idType: dto.idType, idNumber: dto.idNumber } : legacyIdentity(dto.iqamaNumber))),
    }, { existing: { ...driver, nationality: driver.nationality ?? driver.driverProfile?.nationality } });
    const profile = {
      iqamaNumber: identity.driverNumber,
      nationality: identity.nationality ?? undefined,
      licenseExpiry: dto.licenseExpiry ? toDate(dto.licenseExpiry) : undefined,
      isActive: dto.isActive,
    };
    const passwordHash = dto.password ? await argon2.hash(dto.password) : undefined;
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id },
        data: {
          ...identity.user,
          name: dto.name,
          phone: dto.phone ? normalizeSaudiPhone(dto.phone) : undefined,
          passwordHash,
          driverProfile: { upsert: { create: profile, update: profile } },
        },
      });
      // A stopped driver no longer holds a bus; otherwise the bus picked here becomes theirs, and their old one is let go.
      if (dto.isActive === false || dto.fixedBusId !== undefined) {
        await tx.bus.updateMany({ where: { fixedDriverId: id }, data: { fixedDriverId: null } });
      }
      if (dto.isActive !== false && dto.fixedBusId) {
        if (!(await tx.bus.count({ where: { id: dto.fixedBusId } }))) throw new BadRequestException('الباص المحدد غير موجود');
        await setFixedDriver(tx, dto.fixedBusId, id);
      }
      // A changed password or a stopped driver must not leave older sessions usable.
      if (passwordHash || dto.isActive === false) await tx.refreshToken.updateMany({ where: { userId: id }, data: { revoked: true } });
    });
    return { success: true };
  }
}
