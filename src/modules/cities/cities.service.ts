import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { RedisService } from '../../common/services/redis.service';
import { CityAccess, assertCity, loadCityAccess } from '../../common/utils/city-scope.util';
import { forgetCityAccess } from '../auth/jwt.strategy';
import { CreateCityDto, SetCityStaffDto, UpdateCityDto } from './cities.dto';

/** Who asks: the request's user, with the cities the sign-in put on it (null: every city). */
export type CityActor = {
  userId: string;
  name?: string | null;
  role?: string;
  permissions: string[];
  allPermissions?: string[];
  cityIds?: string[] | null;
};

/** The city box's name, as the boxes tree shows it. */
const cityBoxName = (cityName: string) => `صندوق ${cityName}`;
const money = (value: Prisma.Decimal | number | null | undefined) => Number(value ?? 0);

/** Who may see a city box's balance on the cities screens. */
const SEES_BALANCE = ['city_box.view', 'city_box.operate', 'cash.overview', 'cities.manage'];
/** The owner's terms with a city: only whoever reaches every city sets them. */
const OWNER_TERMS = ['kind', 'status', 'intercityCommissionMode', 'intercityCommissionValue', 'salesPercent', 'marketingMonthly', 'setupFeeTotal', 'setupInstalment', 'setupStartMonth', 'officeRentMonthly'] as const;

const CITY_SELECT = {
  id: true,
  name: true,
  code: true,
  kind: true,
  status: true,
  notes: true,
  intercityCommissionMode: true,
  intercityCommissionValue: true,
  salesPercent: true,
  marketingMonthly: true,
  setupFeeTotal: true,
  setupInstalment: true,
  setupStartMonth: true,
  officeRentMonthly: true,
  createdAt: true,
  updatedAt: true,
  branches: { orderBy: [{ isActive: 'desc' }, { name: 'asc' }], select: { id: true, name: true, code: true, district: true, isActive: true, managerId: true } },
  staff: { orderBy: { assignedAt: 'asc' }, select: { role: true, assignedAt: true, assignedByName: true, user: { select: { id: true, name: true, phone: true, branchId: true } } } },
  boxes: { where: { level: 'CITY' }, take: 1, select: { id: true, name: true, cashCap: true, status: true } },
} satisfies Prisma.CitySelect;

type CityRow = Prisma.CityGetPayload<{ select: typeof CITY_SELECT }>;

/** «إدارة المدن»: cities, their staff (managers and treasurers), franchise terms and inter-city commission. */
@Injectable()
export class CitiesService {
  constructor(
    private prisma: PrismaService,
    private redis: RedisService,
  ) {}

  /** The actor's cities: from the request when it carries them, otherwise from the database. */
  private async accessOf(actor: CityActor): Promise<CityAccess> {
    if (actor.cityIds === null) return { all: true };
    if (Array.isArray(actor.cityIds)) return { all: false, cityIds: actor.cityIds, branchIds: [] };
    return loadCityAccess(this.prisma, actor.userId, actor.allPermissions ?? actor.permissions);
  }

  private seesBalance = (actor: CityActor) => SEES_BALANCE.some((key) => actor.permissions.includes(key));

  /** Each city's box balance (SUM of its ledger) and what is on its way to or from it, for the cities given. */
  private async figures(cityIds: string[]) {
    if (!cityIds.length) return new Map<string, { balance: number; pendingTransfers: number }>();
    const [balances, pending] = await Promise.all([
      this.prisma.cityBoxEntry.groupBy({ by: ['cityId'], where: { cityId: { in: cityIds } }, _sum: { delta: true } }),
      this.prisma.cashRemittance.groupBy({ by: ['cityId'], where: { cityId: { in: cityIds }, status: 'PENDING' }, _count: { _all: true } }),
    ]);
    return new Map(
      cityIds.map((id) => [
        id,
        {
          balance: money(balances.find((row) => row.cityId === id)?._sum.delta),
          pendingTransfers: pending.find((row) => row.cityId === id)?._count._all ?? 0,
        },
      ]),
    );
  }

  private shape(city: CityRow, figures: { balance: number; pendingTransfers: number } | undefined, showBalance: boolean) {
    const { boxes, staff, ...rest } = city;
    const box = boxes[0];
    return {
      ...rest,
      intercityCommissionValue: money(city.intercityCommissionValue),
      salesPercent: money(city.salesPercent),
      marketingMonthly: money(city.marketingMonthly),
      setupFeeTotal: money(city.setupFeeTotal),
      setupInstalment: money(city.setupInstalment),
      officeRentMonthly: money(city.officeRentMonthly),
      staff: staff.map((row) => ({ userId: row.user.id, name: row.user.name, phone: row.user.phone, role: row.role, assignedAt: row.assignedAt, assignedByName: row.assignedByName })),
      box: box
        ? {
            id: box.id,
            name: box.name,
            status: box.status,
            cashCap: box.cashCap === null ? null : money(box.cashCap),
            ...(showBalance && figures && { balance: figures.balance, overCap: box.cashCap !== null && figures.balance > money(box.cashCap) }),
          }
        : null,
      ...(showBalance && figures && { pendingTransfers: figures.pendingTransfers }),
    };
  }

  /** The cities in the caller's reach, with their branches, staff and (when allowed) their box balance. */
  async list(actor: CityActor) {
    const access = await this.accessOf(actor);
    const cities = await this.prisma.city.findMany({
      where: access.all ? {} : { id: { in: access.cityIds } },
      orderBy: [{ status: 'asc' }, { name: 'asc' }],
      select: CITY_SELECT,
    });
    const showBalance = this.seesBalance(actor);
    const figures = showBalance ? await this.figures(cities.map((city) => city.id)) : new Map();
    return { allCities: access.all, cities: cities.map((city) => this.shape(city, figures.get(city.id), showBalance)) };
  }

  async detail(actor: CityActor, id: string) {
    assertCity(await this.accessOf(actor), id);
    const city = await this.prisma.city.findUnique({ where: { id }, select: CITY_SELECT });
    if (!city) throw new NotFoundException('المدينة غير موجودة');
    const showBalance = this.seesBalance(actor);
    const figures = showBalance ? await this.figures([id]) : new Map();
    return this.shape(city, figures.get(id), showBalance);
  }

  private async assertUnique(data: { name?: string; code?: string }, exceptId?: string) {
    const clash = await this.prisma.city.findFirst({
      where: { OR: [...(data.name ? [{ name: data.name }] : []), ...(data.code ? [{ code: data.code }] : [])], ...(exceptId && { id: { not: exceptId } }) },
      select: { name: true, code: true },
    });
    if (!clash) return;
    throw new ConflictException(clash.name === data.name ? 'توجد مدينة بهذا الاسم' : 'رمز المدينة مستخدم لمدينة أخرى');
  }

  /** «إضافة مدينة»: only whoever reaches every city. The city gets its box «صندوق <name>» at once. */
  async create(actor: CityActor, dto: CreateCityDto) {
    if (!(await this.accessOf(actor)).all) throw new ForbiddenException('إضافة المدن لمن يملك الوصول إلى كل المدن');
    await this.assertUnique(dto);
    const city = await this.prisma.$transaction(async (tx) => {
      const created = await tx.city.create({ data: { ...dto, notes: dto.notes || null } });
      await tx.cashBox.create({ data: { level: 'CITY', name: cityBoxName(created.name), cityId: created.id } });
      return created;
    });
    await forgetCityAccess(this.redis);
    return this.detail(actor, city.id);
  }

  /**
   * Editing a city. Its terms with the owner (ownership, status, franchise fees, inter-city commission) are set only by
   * whoever reaches every city. Suspending waits until its box is empty and nothing is on its way to or from it.
   */
  async update(actor: CityActor, id: string, dto: UpdateCityDto) {
    const access = await this.accessOf(actor);
    assertCity(access, id);
    const city = await this.prisma.city.findUnique({ where: { id }, select: { id: true, name: true, status: true } });
    if (!city) throw new NotFoundException('المدينة غير موجودة');
    if (!access.all && OWNER_TERMS.some((key) => dto[key] !== undefined)) {
      throw new ForbiddenException('شروط المدينة مع المالك (النوع والحالة والفرنشايز والعمولة) يعدّلها من يملك الوصول إلى كل المدن');
    }
    await this.assertUnique({ name: dto.name, code: dto.code }, id);

    if (dto.status === 'SUSPENDED' && city.status !== 'SUSPENDED') {
      const figures = (await this.figures([id])).get(id)!;
      if (Math.abs(figures.balance) >= 0.005) throw new ConflictException(`في صندوق المدينة ${figures.balance.toFixed(2)} ر.س، وَرِّده أو صفِّه قبل إيقاف المدينة`);
      if (figures.pendingTransfers) throw new ConflictException(`للمدينة ${figures.pendingTransfers} تحويلات بانتظار الاستلام، استلمها أو اسحبها قبل إيقاف المدينة`);
    }

    const renamed = dto.name && dto.name !== city.name ? dto.name : null;
    await this.prisma.$transaction(async (tx) => {
      await tx.city.update({ where: { id }, data: { ...dto, ...(dto.notes !== undefined && { notes: dto.notes || null }) } });
      if (renamed) {
        // The box still under its default name follows the city's; branches that named the old city follow too
        // (their free-text city is the operational scope that matches trips by city name).
        await tx.cashBox.updateMany({ where: { cityId: id, level: 'CITY', name: cityBoxName(city.name) }, data: { name: cityBoxName(renamed) } });
        await tx.branch.updateMany({ where: { cityId: id, OR: [{ city: city.name }, { city: null }] }, data: { city: renamed } });
      }
    });
    return this.detail(actor, id);
  }

  /**
   * «مدراء المدينة وأمناء صندوقها»: the whole list, replacing the saved one. Several of each per city; every one must be an
   * active employee (not a customer, not blocked).
   */
  async setStaff(actor: CityActor, id: string, dto: SetCityStaffDto) {
    assertCity(await this.accessOf(actor), id);
    const city = await this.prisma.city.findUnique({ where: { id }, select: { id: true } });
    if (!city) throw new NotFoundException('المدينة غير موجودة');
    // Nobody widens (or changes) their own reach: a city role brings its city's trips and money to its holder.
    if (!(await this.accessOf(actor)).all) {
      const mine = await this.prisma.cityStaff.findUnique({ where: { cityId_userId: { cityId: id, userId: actor.userId } }, select: { role: true } });
      const wanted = dto.staff.find((row) => row.userId === actor.userId)?.role ?? null;
      if (wanted !== (mine?.role ?? null)) throw new ForbiddenException('لا يمكنك تغيير دورك في المدينة بنفسك، اطلبه من المالك أو من يرى كل المدن');
    }
    const userIds = dto.staff.map((row) => row.userId);
    if (new Set(userIds).size !== userIds.length) throw new BadRequestException('الموظف مذكور أكثر من مرة؛ لكل موظف دور واحد في المدينة');
    if (userIds.length) {
      const people = await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, role: true, blockedAt: true } });
      for (const userId of userIds) {
        const person = people.find((row) => row.id === userId);
        if (!person || person.role === 'PASSENGER') throw new BadRequestException('اختر موظفين فقط لإدارة المدينة وصندوقها');
        if (person.blockedAt) throw new BadRequestException(`حساب ${person.name ?? 'الموظف'} موقوف`);
      }
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.cityStaff.deleteMany({ where: { cityId: id, userId: { notIn: userIds } } });
      for (const row of dto.staff) {
        await tx.cityStaff.upsert({
          where: { cityId_userId: { cityId: id, userId: row.userId } },
          create: { cityId: id, userId: row.userId, role: row.role, assignedByName: actor.name ?? null },
          update: { role: row.role },
        });
      }
    });
    // Their cities change: read again on their next request.
    await forgetCityAccess(this.redis);
    return this.detail(actor, id);
  }
}
