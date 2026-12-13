import { ScopeUser, isWide, scopeFor, tripWhere } from '../../common/utils/permission-scope.util';
import { BadRequestException, ConflictException, ForbiddenException, forwardRef, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Branch, CashBox, CashBoxLevel, CashSession, ExpenseApprover, ExpenseItem, ExpenseStatus, GeneralExpenseCategory, Prisma } from '@prisma/client';
import { Permission } from '../../common/permissions';
import { InvoiceLedgerService } from '../../common/services/invoice-ledger.service';
import { formatSar, NotificationsService } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { vatInside } from '../../common/utils/invoice.util';
import { assertBranchRecord, branchLimitOf, FINANCE_ALL_BRANCHES, ScopedActor } from '../../common/utils/branch-scope.util';
import { ALL_CITIES, assertCity, canReachBranch, canReachCity, CityAccess } from '../../common/utils/city-scope.util';
import { halalas } from '../../common/utils/payment.util';
import { riyadhDate, riyadhDayRange } from '../../common/utils/time.util';
import { actorCityAccess, cityBoxOf, ensureBranchBox, ensureCashierBox } from '../cash/cash-box.util';
import { CashActor, CashService, readInvoiceFiles, UploadedInvoice } from '../cash/cash.service';
import { CityBoxService } from '../cash/city-box.service';
import { nextCitySerial } from '../cash/transfer-serial.util';
import { TripAccountsService } from '../invoices/trip-accounts.service';
import { CreateGeneralExpenseDto, GeneralExpensesQuery, PendingExpensesQuery } from './closings.dto';
import { APPROVER_LABELS, CashBoxPolicy, effectivePolicy } from './expense-policy.service';
import { assertCityMonthOpen, assertPeriodOpen } from './period-lock';

type Db = Prisma.TransactionClient;

const PAGE_SIZE = 50;
const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };
const sar = (value: number) => Math.round(value) / 100;
const dateOnly = (date: Date) => date.toISOString().slice(0, 10);

export const EXPENSE_CATEGORY_LABELS: Record<GeneralExpenseCategory, string> = {
  OFFICE_RENT: 'إيجار مقر',
  UTILITIES: 'كهرباء ومياه',
  TELECOM: 'اتصالات وإنترنت',
  SUPPLIES: 'قرطاسية ومستلزمات',
  MAINTENANCE: 'صيانة المكاتب',
  GOVERNMENT: 'رسوم حكومية',
  MARKETING: 'تسويق وإعلان',
  HOSPITALITY: 'ضيافة ونظافة',
  MARKETER_COMMISSION: 'عمولة مسوّق',
  OTHER: 'مصاريف أخرى',
};

export const EXPENSE_STATUS_LABELS: Record<ExpenseStatus, string> = {
  APPROVED: 'معتمد',
  PENDING_APPROVAL: 'بانتظار الاعتماد',
  REJECTED: 'مرفوض',
};

const LEVEL_LABELS: Record<CashBoxLevel, string> = { CASHIER: 'صندوق الكاشير', BRANCH: 'صندوق الفرع', CITY: 'صندوق المدينة' };

/**
 * Who sees the city boxes' own expenses (city box rows have no branch) — of their own cities only (their branch's city and
 * the cities they keep or manage, CityStaff), never every city; and whoever holds a finance permission «مدينته».
 */
const CITY_EXPENSE_VIEWERS = ['city_box.view', 'city_box.expenses', 'expenses.approve_city', 'expenses.approve_owner'];

const ROW_INCLUDE = {
  branch: { select: { name: true } },
  trip: { select: { tripCode: true } },
  item: { select: { name: true, kind: true } },
  box: { select: { name: true, level: true } },
  attachments: { select: { id: true, fileName: true, size: true }, orderBy: { createdAt: 'asc' } },
} satisfies Prisma.GeneralExpenseInclude;
type ExpenseRow = Prisma.GeneralExpenseGetPayload<{ include: typeof ROW_INCLUDE }>;

/** Where an expense's cash comes from, once resolved: the level, the box in the registry, and the drawer when it is open today. */
interface Target {
  level: CashBoxLevel;
  box: CashBox;
  branch: Branch | null;
  /** The drawer the cash leaves (cashier or main box), when open today; null for the city box. */
  drawer: CashSession | null;
  cityId: string;
}

/** Company expenses outside the trips: premises rent and what running the offices costs, paid from the cashier, branch or city box. */
@Injectable()
export class GeneralExpensesService {
  constructor(
    private prisma: PrismaService,
    private ledger: InvoiceLedgerService,
    private cash: CashService,
    private cityBox: CityBoxService,
    private notifications: NotificationsService,
    // trip-accounts reads this file's labels, so the service is reached lazily.
    @Inject(forwardRef(() => TripAccountsService)) private tripAccounts: TripAccountsService,
  ) {}

  private async accessOf(actor?: ScopedActor): Promise<CityAccess> {
    if (!actor) return ALL_CITIES;
    return actorCityAccess(this.prisma, { ...actor, permissions: actor.permissions ?? [] });
  }

  async list(query: GeneralExpensesQuery, actor?: ScopedActor) {
    // An employee held to some branches sees those branches' expenses (the head office's, for one without a branch), and
    // the city boxes' expenses of their cities when they may see the city boxes.
    const limit = await branchLimitOf(this.prisma, actor, FINANCE_ALL_BRANCHES);
    const access = await this.accessOf(actor);
    const held = actor?.permissions ?? [];
    const requested = query.branchId === 'none' ? null : query.branchId || undefined;
    let scope: Prisma.GeneralExpenseWhereInput = {};
    if (requested === null) {
      // The head office's own: no branch and no city box.
      if (!limit.all && (limit.branchId !== null || limit.branchIds.length)) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
      scope = { branchId: null, cityId: null };
    } else if (requested) {
      if (!limit.all && requested !== limit.branchId && !limit.branchIds.includes(requested)) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
      scope = { branchId: requested };
    } else if (!limit.all) {
      const reach: Prisma.GeneralExpenseWhereInput[] = [];
      if (limit.branchIds.length) reach.push({ branchId: { in: limit.branchIds } });
      else reach.push(limit.branchId === null ? { branchId: null, cityId: null } : { branchId: limit.branchId });
      if (limit.cityIds.length && (limit.scope === 'CITY' || CITY_EXPENSE_VIEWERS.some((key) => held.includes(key)))) reach.push({ branchId: null, cityId: { in: limit.cityIds } });
      scope = { OR: reach };
    }
    // Opened to the city box's staff for its own expenses only: without the expenses permissions, nothing else.
    if (actor && !held.includes('expenses.view') && !held.includes('expenses.manage')) scope = { AND: [scope, { box: { level: 'CITY' } }] };
    if (query.cityId) assertCity(access, query.cityId);
    const from = query.from ?? `${riyadhDate(new Date()).slice(0, 7)}-01`;
    const to = query.to ?? riyadhDate(new Date());
    const [first, last] = from <= to ? [from, to] : [to, from];
    if (!riyadhDayRange(first) || !riyadhDayRange(last)) throw new BadRequestException('التاريخ غير صحيح');
    const base: Prisma.GeneralExpenseWhereInput = {
      AND: [
        scope,
        // One trip's expenses are wanted whole, whatever days they fell on.
        query.tripId ? { tripId: query.tripId } : { spentOn: { gte: new Date(`${first}T00:00:00Z`), lte: new Date(`${last}T00:00:00Z`) } },
        {
          ...(query.category && { category: query.category }),
          ...(query.cityId && { cityId: query.cityId }),
          ...(query.boxId && { boxId: query.boxId }),
          ...(query.boxLevel && { box: { level: query.boxLevel } }),
          ...(query.itemId && { itemId: query.itemId }),
        },
      ],
    };
    const where: Prisma.GeneralExpenseWhereInput = { ...base, ...(query.status && { status: query.status }) };
    // Only approved expenses are money spent: pending and rejected ones are never in the totals.
    const counted: Prisma.GeneralExpenseWhereInput = { ...base, status: 'APPROVED', voidedAt: null };
    const page = query.page ?? 1;
    const [rows, total, groups, pending, branches, cities, trips] = await Promise.all([
      this.prisma.generalExpense.findMany({ where, orderBy: [{ spentOn: 'desc' }, { number: 'desc' }], skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE, include: ROW_INCLUDE }),
      this.prisma.generalExpense.count({ where }),
      this.prisma.generalExpense.groupBy({ by: ['category'], where: counted, _sum: { amount: true, vat: true }, _count: true }),
      this.prisma.generalExpense.aggregate({ where: { ...base, status: 'PENDING_APPROVAL', voidedAt: null }, _count: true, _sum: { amount: true } }),
      // The branches filter offers only what the employee may open.
      this.prisma.branch.findMany({
        where: limit.all ? {} : { id: { in: limit.branchIds.length ? limit.branchIds : limit.branchId ? [limit.branchId] : [] } },
        select: { id: true, name: true, isActive: true, cityId: true },
        orderBy: { name: 'asc' },
      }),
      this.prisma.city.findMany({ where: access.all ? {} : { id: { in: access.cityIds } }, select: { id: true, name: true, code: true }, orderBy: { name: 'asc' } }),
      this.tripOptions(actor),
    ]);
    const totalOf = (match: (category: GeneralExpenseCategory) => boolean) =>
      sar(groups.filter((group) => match(group.category)).reduce((sum, group) => sum + halalas(group._sum.amount ?? 0), 0));
    return {
      from: first,
      to: last,
      page,
      pageSize: PAGE_SIZE,
      total,
      branches,
      cities,
      trips,
      categories: Object.entries(EXPENSE_CATEGORY_LABELS).map(([key, label]) => ({ key, label })),
      statuses: Object.entries(EXPENSE_STATUS_LABELS).map(([key, label]) => ({ key, label })),
      boxLevels: Object.entries(LEVEL_LABELS).map(([key, label]) => ({ key, label })),
      summary: {
        rent: totalOf((category) => category === 'OFFICE_RENT'),
        offices: totalOf((category) => category !== 'OFFICE_RENT'),
        total: totalOf(() => true),
        vat: sar(groups.reduce((sum, group) => sum + halalas(group._sum.vat ?? 0), 0)),
        byCategory: groups
          .map((group) => ({ category: group.category, label: EXPENSE_CATEGORY_LABELS[group.category], count: group._count, amount: Number(group._sum.amount ?? 0) }))
          .sort((a, b) => b.amount - a.amount),
        pendingCount: pending._count,
        pendingAmount: Number(pending._sum.amount ?? 0),
      },
      items: await this.shapeRows(rows),
    };
  }

  /** The rows as the pages show them, with the box each cash expense left as its drawer log names it. */
  private async shapeRows(rows: ExpenseRow[], decidable?: (row: ExpenseRow) => boolean) {
    const [paidFrom, cities] = await Promise.all([
      this.prisma.cashMovement.findMany({
        where: { generalExpenseId: { in: rows.map((row) => row.id) }, type: 'EXPENSE_PAYMENT' },
        select: { generalExpenseId: true, session: { select: { kind: true, holderName: true } } },
      }),
      this.prisma.city.findMany({ where: { id: { in: [...new Set(rows.map((row) => row.cityId).filter((id): id is string => !!id))] } }, select: { id: true, name: true } }),
    ]);
    const drawerOf = new Map(paidFrom.map((m) => [m.generalExpenseId, m.session.kind === 'CASHIER' ? `صندوق ${m.session.holderName ?? 'الكاشير'}` : 'الصندوق الأساسي']));
    const cityName = new Map(cities.map((city) => [city.id, city.name]));
    return rows.map((row) => ({
      id: row.id,
      number: row.number,
      serial: row.serial,
      category: row.category,
      categoryLabel: EXPENSE_CATEGORY_LABELS[row.category],
      itemId: row.itemId,
      itemName: row.item?.name ?? null,
      itemKind: row.item?.kind ?? null,
      branchId: row.branchId,
      branchName: row.branch?.name ?? null,
      cityId: row.cityId,
      cityName: row.cityId ? (cityName.get(row.cityId) ?? null) : null,
      boxId: row.boxId,
      boxName: row.box?.name ?? null,
      boxLevel: row.box?.level ?? null,
      boxLevelLabel: row.box ? LEVEL_LABELS[row.box.level] : null,
      tripId: row.tripId,
      tripCode: row.trip?.tripCode ?? null,
      amount: Number(row.amount),
      vat: Number(row.vat),
      hasTaxInvoice: row.hasTaxInvoice,
      method: row.method,
      supplierName: row.supplierName,
      description: row.description,
      notes: row.notes,
      spentOn: dateOnly(row.spentOn),
      status: row.status,
      statusLabel: EXPENSE_STATUS_LABELS[row.status],
      approver: row.approver,
      approverLabel: row.approver ? APPROVER_LABELS[row.approver] : null,
      approvedByName: row.approvedByName,
      approvedAt: row.approvedAt,
      rejectedByName: row.rejectedByName,
      rejectedAt: row.rejectedAt,
      rejectReason: row.rejectReason,
      spentById: row.spentById,
      spentByName: row.spentByName,
      createdById: row.createdById,
      createdByName: row.createdByName,
      drawer: drawerOf.get(row.id) ?? (row.status === 'APPROVED' && row.box?.level === 'CITY' ? row.box.name : null),
      createdAt: row.createdAt,
      voidedAt: row.voidedAt,
      voidedByName: row.voidedByName,
      voidReason: row.voidReason,
      attachments: row.attachments,
      ...(decidable && { canDecide: decidable(row) }),
    }));
  }

  async create(actor: CashActor, dto: CreateGeneralExpenseDto, files: UploadedInvoice[] = []) {
    const idempotencyKey = `${actor.userId}:${dto.idempotencyKey}`;
    const repeated = await this.prisma.generalExpense.findUnique({ where: { idempotencyKey } });
    if (repeated) return repeated;

    const day = riyadhDayRange(dto.spentOn);
    if (!day) throw new BadRequestException('التاريخ غير صحيح');
    if (day.start > new Date()) throw new BadRequestException('لا يمكن تسجيل مصروف بتاريخ لاحق');
    let item: ExpenseItem | null = null;
    if (dto.itemId) {
      item = await this.prisma.expenseItem.findUnique({ where: { id: dto.itemId } });
      if (!item) throw new BadRequestException('البند غير موجود');
      if (!item.isActive) throw new BadRequestException('هذا البند موقوف');
      if (dto.boxLevel && dto.boxLevel !== item.box) throw new BadRequestException(`هذا البند يُصرف من ${LEVEL_LABELS[item.box]}`);
    }
    // The item decides the settlement line; without one the category is chosen as before.
    const category = item?.category ?? dto.category;
    if (!category) throw new BadRequestException('اختر بند المصروف');
    if (dto.boxLevel && dto.method !== 'CASH') throw new BadRequestException('الصرف من الصندوق نقدي فقط');
    if (dto.branchId) {
      const branch = await this.prisma.branch.count({ where: { id: dto.branchId } });
      if (!branch) throw new BadRequestException('الفرع غير موجود');
    }
    let trip: { tripStatus: string; departureTime: Date; financeClosedAt: Date | null; reverseOf: { financeClosedAt: Date | null } | null } | null = null;
    if (dto.tripId) {
      trip = await this.prisma.trip.findUnique({ where: { id: dto.tripId }, select: { tripStatus: true, departureTime: true, financeClosedAt: true, reverseOf: { select: { financeClosedAt: true } } } });
      if (!trip) throw new BadRequestException('الرحلة غير موجودة');
      if (trip.tripStatus === 'DRAFT') throw new BadRequestException('هذه الرحلة ما زالت مسودة');
    }
    // «بنود رحلة تُربط برحلة إلزامياً وتدخل في ربحها».
    if (item?.kind === 'TRIP' && !dto.tripId) throw new BadRequestException(`اختر الرحلة: «${item.name}» مصروف رحلة`);
    let spentBy = { id: actor.userId, name: actor.name ?? null };
    if (dto.spentById && dto.spentById !== actor.userId) {
      const user = await this.prisma.user.findUnique({ where: { id: dto.spentById }, select: { id: true, name: true, role: true } });
      if (!user || user.role === 'PASSENGER') throw new BadRequestException('الموظف غير موجود');
      spentBy = { id: user.id, name: user.name };
    }
    await this.assertPeriodOpen(dto.spentOn);
    // Reclaiming VAT needs a document the authority can ask for.
    if (dto.hasTaxInvoice && files.length === 0) throw new BadRequestException('ارفع الفاتورة الضريبية');
    const invoices = readInvoiceFiles(files, actor.userId);
    const vatRate = await this.ledger.vatRate(this.prisma);
    const vat = dto.hasTaxInvoice ? vatInside(halalas(dto.amount), vatRate) : 0;
    const level: CashBoxLevel | null = dto.method === 'CASH' ? (item?.box ?? dto.boxLevel ?? null) : null;

    // Cash paid by someone holding a box leaves that box, so the drawer's count follows the money.
    // A cashier's open box names the branch when none was chosen.
    let branchId = dto.branchId ?? null;
    if (dto.method === 'CASH' && !branchId && level !== 'CITY') {
      const own = await this.prisma.cashSession.findFirst({ where: { holderId: actor.userId, kind: 'CASHIER', status: 'OPEN' }, select: { branchId: true } });
      branchId = own?.branchId ?? null;
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        const target = await this.resolveTarget(tx, actor, dto, level, branchId);
        // Without «إدارة المصروفات» a cashier pays from their own box only, and a city's staff from the city box only.
        if (!actor.permissions.includes('expenses.manage') && target?.level !== 'CASHIER' && target?.level !== 'CITY') {
          throw new ForbiddenException('تسجيل هذا المصروف يحتاج صلاحية إدارة المصروفات');
        }
        if (target && dto.spentOn !== riyadhDate(new Date())) throw new BadRequestException('المصروف النقدي من الصندوق يُسجَّل بتاريخ اليوم');
        const decision = target ? await this.checkRules(tx, target, item, dto, trip, files.length) : null;
        const pending = decision?.approver ?? null;
        if (target && !pending && !target.drawer && target.level !== 'CITY') {
          throw new ConflictException('صندوق الفرع مغلق اليوم، افتح صندوق اليوم أولًا');
        }
        const recordBranchId = target ? (target.level === 'CITY' ? null : target.branch!.id) : branchId;
        const cityId = target?.cityId ?? (branchId ? ((await tx.branch.findUnique({ where: { id: branchId }, select: { cityId: true } }))?.cityId ?? null) : null);
        // A month the owner approved in the city's closing takes no new expense.
        await assertCityMonthOpen(tx, cityId, dto.spentOn);
        const serial =target ? await nextCitySerial(tx, target.cityId, 'EX', target.level === 'CITY' ? null : target.branch) : null;
        const expense = await tx.generalExpense.create({
          data: {
            category,
            branchId: recordBranchId,
            tripId: dto.tripId ?? null,
            amount: dto.amount,
            vat: vat / 100,
            hasTaxInvoice: dto.hasTaxInvoice,
            method: dto.method,
            supplierName: dto.supplierName || null,
            description: dto.description,
            notes: dto.notes || null,
            spentOn: new Date(`${dto.spentOn}T00:00:00Z`),
            idempotencyKey,
            createdById: actor.userId,
            createdByName: actor.name ?? null,
            itemId: item?.id ?? null,
            cityId,
            boxId: target?.box.id ?? null,
            serial,
            status: pending ? 'PENDING_APPROVAL' : 'APPROVED',
            approver: pending,
            spentById: spentBy.id,
            spentByName: spentBy.name,
            ...(invoices.length && { attachments: { create: invoices } }),
          },
        });
        if (pending && target) {
          // Above the limit nothing moves until it is approved.
          await this.notifyPending(tx, actor, expense, target, pending);
          return { ...expense, drawer: null, statusLabel: EXPENSE_STATUS_LABELS[expense.status], approverLabel: APPROVER_LABELS[pending] };
        }
        const drawer = target ? await this.pay(tx, actor, target, expense.id, dto.amount, dto.tripId ?? null, decision?.policy) : null;
        // Named on a trip, it is that trip's cost: a journey already closed posts the difference.
        if (expense.tripId) await this.tripAccounts.repostIfClosed(tx, expense.tripId, actor);
        return { ...expense, drawer, statusLabel: EXPENSE_STATUS_LABELS[expense.status] };
      }, TX_OPTIONS);
    } catch (err) {
      // Two identical submits raced; the winner's expense is the answer to both.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const winner = await this.prisma.generalExpense.findUnique({ where: { idempotencyKey } });
        if (winner) return winner;
      }
      throw err;
    }
  }

  /**
   * The box an expense is paid from. An item (or boxLevel) names the level: the caller's open cashier box, the branch's
   * main box (its treasurer only), or the city box (city_box.expenses, in the caller's cities). Without either, as before:
   * the recorder's own cashier box, else the main box when they run it, else no box (nothing moves).
   */
  private async resolveTarget(tx: Db, actor: CashActor, dto: CreateGeneralExpenseDto, level: CashBoxLevel | null, branchId: string | null): Promise<Target | null> {
    const today = riyadhDate(new Date());
    if (level === 'CASHIER') {
      const own = await tx.cashSession.findFirst({ where: { holderId: actor.userId, kind: 'CASHIER', status: 'OPEN' } });
      if (!own) throw new ConflictException('ليس لك صندوق كاشير مفتوح اليوم، اطلب من مدير الفرع فتح صندوقك');
      if (dto.branchId && dto.branchId !== own.branchId) throw new ConflictException('صندوقك مفتوح في فرع آخر');
      const branch = await this.cash.lockBranchFor(tx, own.branchId);
      if (dateOnly(own.businessDate) !== today) throw new ConflictException(`صندوقك ليوم ${dateOnly(own.businessDate)} ما زال مفتوحًا، اطلب من مدير الفرع إقفاله وفتح صندوق اليوم`);
      await this.assertNotClosing(tx, own);
      const box = await ensureCashierBox(tx, branch, { id: actor.userId, name: own.holderName ?? actor.name ?? null });
      return { level, box, branch, drawer: own, cityId: branch.cityId };
    }
    if (level === 'BRANCH') {
      const id = branchId ?? (await tx.user.findUnique({ where: { id: actor.userId }, select: { branchId: true } }))?.branchId;
      if (!id) throw new BadRequestException('اختر الفرع');
      const branch = await this.cash.lockBranchFor(tx, id);
      if (!this.cash.managesBranch(actor, branch)) throw new ForbiddenException('يصرف من صندوق الفرع أمين صندوقه (مدير الفرع)');
      assertCity(await actorCityAccess(tx, actor), branch.cityId);
      const box = await ensureBranchBox(tx, branch);
      return { level, box, branch, drawer: await this.openMain(tx, branch.id), cityId: branch.cityId };
    }
    if (level === 'CITY') {
      if (!actor.permissions.includes('city_box.expenses')) throw new ForbiddenException('تسجيل مصروفات صندوق المدينة يحتاج صلاحية «مصروفات صندوق المدينة»');
      const access = await actorCityAccess(tx, actor);
      let cityId = dto.cityId ?? null;
      if (!cityId && dto.branchId) cityId = (await tx.branch.findUnique({ where: { id: dto.branchId }, select: { cityId: true } }))?.cityId ?? null;
      if (!cityId && !access.all && access.cityIds.length === 1) cityId = access.cityIds[0];
      if (!cityId) throw new BadRequestException('اختر المدينة');
      assertCity(access, cityId);
      const box = await cityBoxOf(tx, cityId);
      if (box.status !== 'ACTIVE') throw new ConflictException(`${box.name} موقوف`);
      return { level, box, branch: null, drawer: null, cityId };
    }
    if (dto.method !== 'CASH' || !branchId) return null;
    const found = await this.cash.generalExpenseDrawer(tx, actor, branchId);
    if (!found) return null;
    const { branch, drawer } = found;
    if (drawer.kind === 'CASHIER') {
      const box = await ensureCashierBox(tx, branch, { id: drawer.holderId ?? actor.userId, name: drawer.holderName ?? actor.name ?? null });
      return { level: 'CASHIER', box, branch, drawer, cityId: branch.cityId };
    }
    return { level: 'BRANCH', box: await ensureBranchBox(tx, branch), branch, drawer, cityId: branch.cityId };
  }

  /**
   * The box rules (إعدادات المصاريف والصناديق) for this expense: refuses what the rules forbid, requires the invoice at or
   * above the box's threshold, and returns who must approve it when it is above the box's limit (null: paid now).
   */
  private async checkRules(
    tx: Db,
    target: Target,
    item: ExpenseItem | null,
    dto: CreateGeneralExpenseDto,
    trip: { tripStatus: string; departureTime: Date; financeClosedAt: Date | null; reverseOf: { financeClosedAt: Date | null } | null } | null,
    fileCount: number,
  ): Promise<{ policy: CashBoxPolicy; approver: ExpenseApprover | null }> {
    const policy = await effectivePolicy(tx, target.level === 'CITY' ? { cityId: target.cityId } : { branchId: target.branch!.id });
    const amount = halalas(dto.amount);
    const over = (limit: number | null | Prisma.Decimal | undefined) => limit !== null && limit !== undefined && amount > halalas(limit);
    let approver: ExpenseApprover | null = null;
    let invoiceAbove: number | null;
    if (target.level === 'CASHIER') {
      if (!policy.cashierTripExpensesAllowed) throw new ForbiddenException('الصرف من صندوق الكاشير موقوف في إعدادات الصناديق، يُصرف من صندوق الفرع');
      if (policy.cashierNoGeneral && item && item.kind !== 'TRIP') throw new BadRequestException('صندوق الكاشير يصرف بنود الرحلات فقط، والمصاريف العامة من صندوق الفرع');
      if ((policy.cashierTripRequired || policy.cashierNoGeneral) && !dto.tripId) throw new BadRequestException('اختر الرحلة: مصروف صندوق الكاشير يُربط برحلة');
      if (policy.cashierOpenTripsOnly && trip) {
        const closed = trip.tripStatus === 'CANCELLED' || !!trip.financeClosedAt || !!trip.reverseOf?.financeClosedAt;
        if (closed || riyadhDate(trip.departureTime) < riyadhDate(new Date())) throw new BadRequestException('يُصرف من صندوق الكاشير على رحلات اليوم والقادمة فقط، لا على رحلة منتهية أو مقفلة');
      }
      const daily = target.box.dailyLimit ?? policy.cashierDailyLimit;
      let overDaily = false;
      if (daily !== null && target.drawer) {
        // What this box already paid today for expenses, net of what came back.
        const moves = await tx.cashMovement.groupBy({
          by: ['type'],
          where: { sessionId: target.drawer.id, generalExpenseId: { not: null }, type: { in: ['EXPENSE_PAYMENT', 'EXPENSE_REVERSAL'] } },
          _sum: { amount: true },
        });
        const sum = (type: string) => halalas(moves.find((move) => move.type === type)?._sum.amount ?? 0);
        overDaily = sum('EXPENSE_PAYMENT') - sum('EXPENSE_REVERSAL') + amount > halalas(daily);
      }
      if (over(target.box.spendLimit ?? policy.cashierSingleLimit) || overDaily) approver = policy.cashierAboveApprover;
      invoiceAbove = policy.cashierInvoiceAbove;
    } else if (target.level === 'BRANCH') {
      if (over(target.box.spendLimit ?? policy.branchSpendLimit)) approver = 'CITY_MANAGER';
      invoiceAbove = policy.branchInvoiceAbove;
    } else {
      if (over(target.box.spendLimit ?? policy.citySpendLimit)) approver = 'OWNER';
      invoiceAbove = policy.cityInvoiceAbove;
    }
    if (invoiceAbove !== null && amount >= halalas(invoiceAbove) && fileCount === 0) {
      throw new BadRequestException(`أرفق الفاتورة: المصروف من ${formatSar(invoiceAbove)} فأكثر يحتاج فاتورة`);
    }
    return { policy, approver };
  }

  /** Moves the cash out of the box for an approved expense. Returns the name of the box it left. */
  private async pay(tx: Db, actor: CashActor, target: Target, expenseId: string, amount: number, tripId: string | null, policy?: CashBoxPolicy) {
    if (target.level === 'CITY') {
      await this.cityBox.entry(tx, actor, { cityId: target.cityId, type: 'EXPENSE_PAYMENT', amount, generalExpenseId: expenseId });
      return target.box.name;
    }
    const moved = await this.cash.generalExpenseMovement(tx, actor, target.drawer!, target.branch!.name, 'EXPENSE_PAYMENT', amount, expenseId, { tripId, cashierTripOnly: policy?.cashierNoGeneral });
    return moved.name;
  }

  /** The branch's main box when it is open for today, else null. */
  private async openMain(tx: Db, branchId: string) {
    const main = await tx.cashSession.findFirst({ where: { branchId, kind: 'MAIN', status: 'OPEN' } });
    return main && dateOnly(main.businessDate) === riyadhDate(new Date()) ? main : null;
  }

  private async assertNotClosing(tx: Db, drawer: CashSession) {
    if (drawer.kind !== 'CASHIER') return;
    const closing = await tx.cashHandover.count({ where: { cashierSessionId: drawer.id, status: 'PENDING', kind: 'CLOSING' } });
    if (closing) throw new ConflictException('الصندوق بانتظار استلام أمين الصندوق للإقفال، فلا يأخذ حركات جديدة');
  }

  /** Tells whoever approves the expense: the branch's treasurer and the city's managers, or the owner. */
  private async notifyPending(tx: Db, actor: CashActor, expense: { amount: Prisma.Decimal; description: string }, target: Target, approver: ExpenseApprover) {
    const city = await tx.city.findUnique({ where: { id: target.cityId }, select: { name: true } });
    const values = {
      senderName: actor.name ?? '',
      branchName: target.branch?.name ?? '',
      cityName: city?.name ?? '',
      boxName: target.box.name,
      amount: formatSar(expense.amount),
      expenseDescription: expense.description,
    };
    const permission: Permission = approver === 'OWNER' ? 'expenses.approve_owner' : 'expenses.approve_city';
    await this.notifications.toStaff(tx, 'EXPENSE_PENDING_APPROVAL', [permission], values, { exceptUserId: actor.userId, cityId: target.cityId });
    const managerId = target.branch?.managerId;
    if (approver === 'BRANCH_TREASURER' && managerId && managerId !== actor.userId) {
      await this.notifications.toUsers(tx, 'EXPENSE_PENDING_APPROVAL', [{ userId: managerId }], values);
    }
  }

  // ───────────────────────────── approvals ─────────────────────────────

  /**
   * Whether this person decides on a pending expense: the owner (expenses.approve_owner) for the city boxes' and every
   * OWNER one; a city manager (expenses.approve_city) for the branch and cashier ones of their cities; and for the ones
   * waiting on the branch treasurer, also whoever runs that branch's main box.
   */
  private canDecide(actor: CashActor, access: CityAccess, row: { approver: ExpenseApprover | null; cityId: string | null; branchId: string | null; createdById: string }, branch: { managerId: string | null } | null) {
    const held = actor.permissions;
    // The one who spent it does not approve it, unless the owner approves their own.
    if (row.createdById === actor.userId && row.approver !== 'OWNER') return false;
    if (row.approver === 'OWNER') return held.includes('expenses.approve_owner') && canReachCity(access, row.cityId);
    if (held.includes('expenses.approve_city') && canReachCity(access, row.cityId)) return true;
    return row.approver === 'BRANCH_TREASURER' && !!branch && canReachBranch(access, row.branchId) && this.cash.managesBranch(actor, branch);
  }

  /** «بانتظار الاعتماد»: the pending expenses this person may approve or reject, oldest first. */
  async pending(actor: CashActor, query: PendingExpensesQuery) {
    const access = await actorCityAccess(this.prisma, actor);
    if (query.cityId) assertCity(access, query.cityId);
    const held = actor.permissions;
    const reach: Prisma.GeneralExpenseWhereInput[] = [];
    if (held.includes('expenses.approve_owner')) reach.push({ approver: 'OWNER' });
    if (held.includes('expenses.approve_city')) reach.push({ approver: { in: ['CITY_MANAGER', 'BRANCH_TREASURER'] } });
    if (held.includes('cash.operate')) {
      const managed = await this.prisma.branch.findMany({
        where: {
          // cash.operate «مدينته»: every branch of their cities (was cash.all_branches).
          ...(!isWide(scopeFor(actor, 'cash.operate')) && { OR: [{ managerId: actor.userId }, { managerId: null }] }),
          ...(!access.all && { id: { in: access.branchIds } }),
        },
        select: { id: true },
      });
      if (managed.length) reach.push({ approver: 'BRANCH_TREASURER', branchId: { in: managed.map((branch) => branch.id) } });
    }
    if (!reach.length) return { total: 0, amount: 0, items: [] };
    const cityIds = query.cityId ? [query.cityId] : access.all ? undefined : access.cityIds;
    const where: Prisma.GeneralExpenseWhereInput = { status: 'PENDING_APPROVAL', voidedAt: null, OR: reach, ...(cityIds && { cityId: { in: cityIds } }) };
    const rows = await this.prisma.generalExpense.findMany({ where, include: { ...ROW_INCLUDE, branch: { select: { name: true, managerId: true } } }, orderBy: { createdAt: 'asc' }, take: 300 });
    const branchOf = new Map(rows.map((row) => [row.id, row.branch]));
    const items = await this.shapeRows(rows, (row) => this.canDecide(actor, access, row, branchOf.get(row.id) ?? null));
    return { total: items.length, amount: sar(rows.reduce((sum, row) => sum + halalas(row.amount), 0)), items };
  }

  private async decidable(actor: CashActor, id: string) {
    const expense = await this.prisma.generalExpense.findUnique({ where: { id }, include: { box: true, branch: { select: { name: true, managerId: true } } } });
    if (!expense) throw new NotFoundException('هذا المصروف غير موجود');
    if (expense.voidedAt) throw new ConflictException('هذا المصروف ملغى');
    if (expense.status !== 'PENDING_APPROVAL') throw new ConflictException('هذا المصروف ليس بانتظار الاعتماد');
    const access = await actorCityAccess(this.prisma, actor);
    if (!this.canDecide(actor, access, expense, expense.branch)) {
      throw new ForbiddenException(expense.createdById === actor.userId ? 'لا يعتمد صاحب المصروف مصروفه' : `يعتمد هذا المصروف ${expense.approver ? APPROVER_LABELS[expense.approver] : 'المسؤول'}`);
    }
    return expense;
  }

  /** Approves a pending expense: its cash leaves the box now (the cashier's or branch's box must be open today). */
  async approve(actor: CashActor, id: string) {
    const expense = await this.decidable(actor, id);
    await this.assertPeriodOpen(dateOnly(expense.spentOn));
    const box = expense.box;
    if (!box) throw new ConflictException('هذا المصروف بلا صندوق يُصرف منه');
    const result = await this.prisma.$transaction(async (tx) => {
      let target: Target;
      if (box.level === 'CITY') {
        target = { level: 'CITY', box, branch: null, drawer: null, cityId: box.cityId };
      } else {
        if (!box.branchId) throw new ConflictException('هذا المصروف بلا صندوق يُصرف منه');
        const branch = await this.cash.lockBranchFor(tx, box.branchId);
        let drawer: CashSession | null;
        if (box.level === 'CASHIER') {
          const own = await tx.cashSession.findFirst({ where: { holderId: box.holderId, branchId: box.branchId, kind: 'CASHIER', status: 'OPEN' } });
          drawer = own && dateOnly(own.businessDate) === riyadhDate(new Date()) ? own : null;
          if (!drawer) throw new ConflictException(`${box.name} غير مفتوح اليوم؛ يُعتمد المصروف حين يكون صندوق الكاشير مفتوحًا لأن المبلغ يخرج منه عند الاعتماد`);
          await this.assertNotClosing(tx, drawer);
        } else {
          drawer = await this.openMain(tx, branch.id);
          if (!drawer) throw new ConflictException(`صندوق ${branch.name} مغلق اليوم؛ افتح صندوق اليوم ثم اعتمد المصروف، فالمبلغ يخرج منه عند الاعتماد`);
        }
        target = { level: box.level, box, branch, drawer, cityId: branch.cityId };
      }
      await assertCityMonthOpen(tx, expense.cityId ?? target.cityId, dateOnly(expense.spentOn));
      const updated = await tx.generalExpense.updateMany({
        where: { id, status: 'PENDING_APPROVAL', voidedAt: null },
        data: { status: 'APPROVED', approvedById: actor.userId, approvedByName: actor.name ?? null, approvedAt: new Date() },
      });
      if (updated.count === 0) throw new ConflictException('هذا المصروف ليس بانتظار الاعتماد');
      const drawer = await this.pay(tx, actor, target, id, Number(expense.amount), expense.tripId, undefined);
      if (expense.tripId) await this.tripAccounts.repostIfClosed(tx, expense.tripId, actor);
      await this.notifyDecided(tx, actor, expense, box, target.cityId, 'اعتمد');
      return { success: true, status: 'APPROVED' as const, statusLabel: EXPENSE_STATUS_LABELS.APPROVED, drawer };
    }, TX_OPTIONS);
    return result;
  }

  /** Rejects a pending expense: nothing moves, and it stays on record with the reason. */
  async reject(actor: CashActor, id: string, reason: string) {
    const expense = await this.decidable(actor, id);
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.generalExpense.updateMany({
        where: { id, status: 'PENDING_APPROVAL', voidedAt: null },
        data: { status: 'REJECTED', rejectedByName: actor.name ?? null, rejectedAt: new Date(), rejectReason: reason },
      });
      if (updated.count === 0) throw new ConflictException('هذا المصروف ليس بانتظار الاعتماد');
      if (expense.box) await this.notifyDecided(tx, actor, expense, expense.box, expense.cityId ?? expense.box.cityId, 'رفض');
      return { success: true, status: 'REJECTED' as const, statusLabel: EXPENSE_STATUS_LABELS.REJECTED };
    }, TX_OPTIONS);
  }

  private async notifyDecided(
    tx: Db,
    actor: CashActor,
    expense: { amount: Prisma.Decimal; description: string; createdById: string; spentById: string | null; branch: { name: string } | null },
    box: CashBox,
    cityId: string,
    decisionLabel: string,
  ) {
    const recipients = [...new Set([expense.createdById, expense.spentById].filter((id): id is string => !!id && id !== actor.userId))];
    if (!recipients.length) return;
    const city = await tx.city.findUnique({ where: { id: cityId }, select: { name: true } });
    await this.notifications.toUsers(
      tx,
      'EXPENSE_DECIDED',
      recipients.map((userId) => ({ userId })),
      {
        senderName: actor.name ?? '',
        branchName: expense.branch?.name ?? '',
        cityName: city?.name ?? '',
        boxName: box.name,
        amount: formatSar(expense.amount),
        expenseDescription: expense.description,
        decisionLabel,
      },
    );
  }

  // ───────────────────────────── voiding ─────────────────────────────

  async void(actor: CashActor, id: string, reason: string) {
    const expense = await this.prisma.generalExpense.findUnique({
      where: { id },
      select: { spentOn: true, voidedAt: true, amount: true, tripId: true, branchId: true, cityId: true, status: true, box: { select: { level: true, cityId: true } }, marketerPayout: { select: { number: true } } },
    });
    if (!expense) throw new NotFoundException('هذا المصروف غير موجود');
    const cityBox = expense.box?.level === 'CITY';
    if (cityBox) {
      // A city box's expense: its city's staff (or whoever manages the expenses) in that city.
      if (!actor.permissions.includes('expenses.manage') && !actor.permissions.includes('city_box.expenses')) throw new ForbiddenException('ليس لك إلغاء مصروفات صندوق المدينة');
      assertCity(await actorCityAccess(this.prisma, actor), expense.box!.cityId);
    } else {
      if (!actor.permissions.includes('expenses.manage')) throw new ForbiddenException('إلغاء المصروفات يحتاج صلاحية إدارة المصروفات');
      await assertBranchRecord(this.prisma, actor, expense.branchId, FINANCE_ALL_BRANCHES);
    }
    if (expense.voidedAt) throw new ConflictException('هذا المصروف ملغى مسبقًا');
    // A marketer payout's commissions must be owed again with it, so it is cancelled from the marketer's statement.
    if (expense.marketerPayout) throw new ConflictException(`هذا المصروف صرف عمولة مسوّق (رقم ${expense.marketerPayout.number})، ألغِه من كشف حساب المسوّق`);
    await this.assertPeriodOpen(dateOnly(expense.spentOn));
    return this.prisma.$transaction(async (tx) => {
      const recordCityId = expense.cityId ?? (expense.branchId ? ((await tx.branch.findUnique({ where: { id: expense.branchId }, select: { cityId: true } }))?.cityId ?? null) : null);
      await assertCityMonthOpen(tx, recordCityId, dateOnly(expense.spentOn));
      const voided = await tx.generalExpense.updateMany({
        where: { id, voidedAt: null, status: expense.status },
        data: { voidedAt: new Date(), voidedByName: actor.name ?? null, voidReason: reason },
      });
      if (voided.count === 0) throw new ConflictException('تغيّر هذا المصروف للتو، أعد تحميل الصفحة');
      // Pending or rejected: no money left any box, so none comes back.
      if (expense.status !== 'APPROVED') return { success: true, drawer: null };
      // A trip's cost taken off after its journey closed: the difference is posted.
      if (expense.tripId) await this.tripAccounts.repostIfClosed(tx, expense.tripId, actor);
      // The city box: a reversing line (عكس بقيد) pointing at the payment it reverses.
      const cityPaid = await tx.cityBoxEntry.findFirst({ where: { generalExpenseId: id, type: 'EXPENSE_PAYMENT' } });
      if (cityPaid) {
        const done = await this.cityBox.entry(tx, actor, { cityId: cityPaid.cityId, type: 'EXPENSE_REVERSAL', amount: Number(cityPaid.amount), generalExpenseId: id, reversesId: cityPaid.id, reason });
        return { success: true, drawer: done.box.name };
      }
      // Cash that left a box goes back by a reversing entry: into the same box while it is still open today, else the voider's own box.
      const paid = await tx.cashMovement.findFirst({ where: { generalExpenseId: id, type: 'EXPENSE_PAYMENT' }, include: { session: true } });
      if (!paid) return { success: true, drawer: null };
      const today = riyadhDate(new Date());
      const same = paid.session.status === 'OPEN' && dateOnly(paid.session.businessDate) === today;
      let box: { drawer: typeof paid.session; branchName: string } | null = null;
      if (same) {
        const branch = await this.cash.lockBranchFor(tx, paid.session.branchId);
        box = { drawer: paid.session, branchName: branch.name };
      } else {
        const mine = await this.cash.generalExpenseDrawer(tx, actor, paid.session.branchId);
        if (mine) box = { drawer: mine.drawer, branchName: mine.branch.name };
      }
      if (!box) throw new ConflictException('المبلغ خرج من صندوق مغلق الآن، افتح صندوقك اليوم في نفس الفرع ليرجع المبلغ إليه ثم ألغِ المصروف');
      const drawer = await this.cash.generalExpenseMovement(tx, actor, box.drawer, box.branchName, 'EXPENSE_REVERSAL', Number(expense.amount), id);
      return { success: true, drawer: drawer.name };
    }, TX_OPTIONS);
  }

  /** The trips an expense can be spent on: the recent ones, newest first. */
  private tripOptions(actor?: ScopeUser) {
    const since = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    return this.prisma.trip.findMany({
      // Their cities' trips only (2026-12-13).
      where: { tripStatus: { notIn: ['DRAFT', 'CANCELLED'] }, departureTime: { gte: since }, ...(actor && tripWhere(actor)) },
      select: { id: true, tripCode: true, origin: true, destination: true, departureTime: true },
      orderBy: { departureTime: 'desc' },
      take: 300,
    });
  }

  async attachment(id: string, actor?: ScopedActor) {
    const file = await this.prisma.generalExpenseAttachment.findUnique({ where: { id }, include: { expense: { select: { branchId: true, cityId: true, box: { select: { level: true } } } } } });
    if (!file) throw new NotFoundException('الملف غير موجود');
    const held = actor?.permissions ?? [];
    if (file.expense.box?.level === 'CITY') assertCity(await this.accessOf(actor), file.expense.cityId);
    else {
      await assertBranchRecord(this.prisma, actor, file.expense.branchId, FINANCE_ALL_BRANCHES).catch(async (err) => {
        // Whoever approves a city's expenses sees their invoices.
        const approves = held.includes('expenses.approve_city') || held.includes('expenses.approve_owner');
        if (!approves || !canReachCity(await this.accessOf(actor), file.expense.cityId)) throw err;
      });
    }
    return file;
  }

  /** A day inside an approved comprehensive closing is final: void that closing before changing its expenses. */
  private assertPeriodOpen(day: string) {
    return assertPeriodOpen(this.prisma, day);
  }
}
