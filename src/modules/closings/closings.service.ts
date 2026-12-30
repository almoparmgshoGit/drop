import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { assertTripUnlocked, hiddenJourneyIds } from '../../common/utils/trip-account-lock.util';
import { ClosingKind, ClosingPeriod, CollectionMethod, Prisma } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { FINANCE_ALL_BRANCHES, ScopedActor, scopedBranchIds } from '../../common/utils/branch-scope.util';
import { halalas, MONEY_COLLECTION_METHODS, SALARY_DEDUCTION_LABEL, WAIVER_LABEL } from '../../common/utils/payment.util';
import { riyadhDate, riyadhDaysRange } from '../../common/utils/time.util';
import { journeyCodeOf } from '../../common/utils/trip-code.util';
import { BusAccountsService } from '../buses/bus-accounts.service';
import { TripAccountsService } from '../invoices/trip-accounts.service';
import { kpisOfColumn, limitColumns, visibleColumnKeys } from './branch-columns.util';
import { ApproveClosingDto, ClosingQuery, ClosingsListQuery } from './closings.dto';
import { FixedExpensesService } from './fixed-expenses.service';
import { EXPENSE_CATEGORY_LABELS } from './general-expenses.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PERIOD_DAYS = 366;
const PAGE_SIZE = 30;
const sar = (value: number) => Math.round(value) / 100;
const money = (value: Prisma.Decimal | number | null | undefined) => halalas(value ?? 0);

const MONTHS_AR = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
const QUARTERS_AR = ['الأول', 'الثاني', 'الثالث', 'الرابع'];
export const KIND_LABELS: Record<ClosingKind, string> = { TRIPS: 'تقفيل الرحلات', EMPLOYEES: 'تقفيل حساب الموظفين', COMPREHENSIVE: 'التقفيل الشامل' };
const METHOD_LABELS: Record<CollectionMethod, string> = { CASH: 'نقدًا (الصندوق)', NETWORK: 'الشبكة', TRANSFER: 'الحوالات البنكية', SALARY_DEDUCTION: SALARY_DEDUCTION_LABEL, ONLINE: 'الدفع الإلكتروني (التطبيق)' };

/** Every month YYYY-MM from `first` to `last`, both included. */
const monthsBetween = (first: string, last: string) => {
  const [year, month] = first.split('-').map(Number);
  const months: string[] = [];
  for (let index = 0; ; index += 1) {
    const key = new Date(Date.UTC(year, month - 1 + index, 1)).toISOString().slice(0, 7);
    if (key > last) return months;
    months.push(key);
  }
};
const lastDayOf = (month: string) => {
  const [year, number] = month.split('-').map(Number);
  return new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10);
};

type Scope = {
  kind: ClosingKind;
  period: ClosingPeriod;
  from: string;
  to: string;
  label: string;
  /** Instants of the period, for timestamps. */
  range: { gte: Date; lt: Date };
  /** Days of the period, for date-only columns. */
  days: { gte: Date; lte: Date };
  trip: { id: string; tripCode: string; journeyCode: string | null } | null;
};

type Line = { key: string; label: string; amount: number };

/**
 * The branches a report is limited to: undefined for every branch, null for the head office's own records (no branch),
 * otherwise one branch's id or several (every branch of a city).
 */
type BranchLimit = string | string[] | null | undefined;
/** For a column that may be empty (head-office records). */
const nullableBranch = (branch: BranchLimit) => (branch === undefined ? {} : Array.isArray(branch) ? { branchId: { in: branch } } : { branchId: branch });
/** For expenses: the head office's own are those of no branch and no city (a city box's expense belongs to its city). */
const expenseBranch = (branch: BranchLimit) => (branch === null ? { branchId: null, cityId: null } : nullableBranch(branch));
/** For a column every row fills (drawers, custodies): the head office has none of its own. */
const requiredBranch = (branch: BranchLimit) => (branch === undefined ? {} : Array.isArray(branch) ? { branchId: { in: branch } } : { branchId: branch ?? { in: [] as string[] } });
/** Whether a record of a branch (null: the head office's) is inside the limit. */
const inLimit = (branchId: string | null | undefined, branch: BranchLimit) =>
  branch === undefined || (Array.isArray(branch) ? !!branchId && branch.includes(branchId) : (branchId ?? null) === branch);
/** Limited to branches (not every branch, not the head office): the trips and the bus offices are left out. */
const toBranches = (branch: BranchLimit) => typeof branch === 'string' || Array.isArray(branch);
const HQ_NAME = 'الإدارة العامة';

/** The summary lines and totals, from the sections shown. */
const summarize = (sections: {
  trips: { totals: { tickets: number; otherIncome: number; hotels: number; bus: number; driver: number; admin: number; other: number; remaining: number } } | null;
  rents: { premises: { total: number } | null } | null;
  fixed: { total: number } | null;
  offices: { generalTotal: number; custodyTotal: number } | null;
  employees: { totals: { gross: number; gosiEmployer: number; settlements: number } } | null;
  collections: { totals: { received: number; refunds: number; net: number } } | null;
}) => {
  const { trips, rents, fixed, offices, employees, collections } = sections;
  const revenue: Line[] = [];
  const expenses: Line[] = [];
  if (trips) {
    const t = trips.totals;
    revenue.push({ key: 'tickets', label: 'إيرادات التذاكر', amount: t.tickets }, { key: 'otherIncome', label: 'إيرادات أخرى للرحلات', amount: t.otherIncome });
    expenses.push(
      { key: 'hotels', label: 'الفنادق والسكن', amount: t.hotels },
      { key: 'bus', label: 'إيجار الباصات', amount: t.bus },
      { key: 'driver', label: 'أجرة السائقين', amount: t.driver },
      { key: 'admin', label: 'مصاريف إدارية للرحلات', amount: t.admin },
      { key: 'other', label: 'مصاريف أخرى للرحلات', amount: t.other },
    );
  }
  if (rents?.premises) expenses.push({ key: 'premisesRent', label: 'إيجارات المقرات والمكاتب', amount: rents.premises.total });
  if (fixed) expenses.push({ key: 'fixedExpenses', label: 'المصاريف الثابتة المرحّلة (عقود الإيجار والفواتير)', amount: fixed.total });
  if (offices) {
    expenses.push({ key: 'officeExpenses', label: 'مصاريف المكاتب', amount: offices.generalTotal });
    expenses.push({ key: 'officeCustody', label: 'عهد مصروفة على المكاتب', amount: offices.custodyTotal });
  }
  if (employees) {
    expenses.push(
      { key: 'salaries', label: 'الرواتب (الإجمالي)', amount: employees.totals.gross },
      { key: 'gosiEmployer', label: 'حصة الشركة في التأمينات', amount: employees.totals.gosiEmployer },
      { key: 'settlements', label: 'مخالصات نهاية الخدمة', amount: employees.totals.settlements },
    );
  }
  const totalOf = (lines: Line[]) => sar(lines.reduce((sum, line) => sum + money(line.amount), 0));
  const revenueTotal = totalOf(revenue);
  const expensesTotal = totalOf(expenses);
  return {
    revenueLines: revenue,
    expenseLines: expenses,
    revenue: revenueTotal,
    expenses: expensesTotal,
    net: sar(money(revenueTotal) - money(expensesTotal)),
    cashFlow: collections && {
      received: collections.totals.received,
      refunds: collections.totals.refunds,
      net: collections.totals.net,
      remaining: trips?.totals.remaining ?? 0,
    },
  };
};

/** The figures of a trip's row in the closing. */
const TRIP_KEYS = ['passengers', 'tickets', 'otherIncome', 'revenue', 'hotels', 'bus', 'driver', 'admin', 'other', 'expenses', 'net', 'collected', 'remaining'] as const;

@Injectable()
export class ClosingsService {
  constructor(
    private prisma: PrismaService,
    private accounts: TripAccountsService,
    private buses: BusAccountsService,
    private fixed: FixedExpensesService,
  ) {}

  /** The period (or trip) a closing covers, worked out on the server so the same period always has the same bounds. */
  async scopeOf(query: ClosingQuery): Promise<Scope> {
    const { kind, period } = query;
    let from: string;
    let to: string;
    let label: string;
    let trip: Scope['trip'] = null;
    if (period === 'TRIP') {
      if (kind !== 'TRIPS') throw new BadRequestException('تقفيل الرحلة الواحدة يكون من تقفيل الرحلات');
      if (!query.tripId) throw new BadRequestException('اختر الرحلة');
      const select = { id: true, tripCode: true, codeNumber: true, codePeriod: true, departureTime: true, tripStatus: true } as const;
      const found = await this.prisma.trip.findUnique({ where: { id: query.tripId }, select: { ...select, reverseOf: { select } } });
      if (!found) throw new NotFoundException('الرحلة غير موجودة');
      // Either leg opens the same DR journey.
      const outbound = found.reverseOf ?? found;
      if (outbound.tripStatus === 'DRAFT') throw new ConflictException('هذه الرحلة ما زالت مسودة');
      from = to = riyadhDate(outbound.departureTime);
      const journeyCode = journeyCodeOf(outbound);
      trip = { id: outbound.id, tripCode: outbound.tripCode, journeyCode };
      label = `رحلة ${journeyCode ?? outbound.tripCode}`;
    } else if (period === 'MONTH') {
      if (!query.month) throw new BadRequestException('اختر الشهر');
      from = `${query.month}-01`;
      to = lastDayOf(query.month);
      label = `شهر ${MONTHS_AR[Number(query.month.slice(5, 7)) - 1]} ${query.month.slice(0, 4)}`;
    } else if (period === 'QUARTER') {
      if (!query.year || !query.quarter) throw new BadRequestException('اختر السنة والربع');
      const first = (query.quarter - 1) * 3 + 1;
      from = `${query.year}-${String(first).padStart(2, '0')}-01`;
      to = lastDayOf(`${query.year}-${String(first + 2).padStart(2, '0')}`);
      label = `الربع ${QUARTERS_AR[query.quarter - 1]} ${query.year}`;
    } else if (period === 'YEAR') {
      if (!query.year) throw new BadRequestException('اختر السنة');
      from = `${query.year}-01-01`;
      to = `${query.year}-12-31`;
      label = `سنة ${query.year}`;
    } else {
      if (!query.from || !query.to) throw new BadRequestException('حدد بداية الفترة ونهايتها');
      [from, to] = query.from <= query.to ? [query.from, query.to] : [query.to, query.from];
      label = `من ${from} إلى ${to}`;
    }
    const range = riyadhDaysRange(from, to);
    if (!range) throw new BadRequestException('التاريخ غير صحيح');
    if (range.lt.getTime() - range.gte.getTime() > MAX_PERIOD_DAYS * DAY_MS) throw new BadRequestException('الفترة أطول من سنة');
    return { kind, period, from, to, label, range, days: { gte: new Date(`${from}T00:00:00Z`), lte: new Date(`${to}T00:00:00Z`) }, trip };
  }

  /** The closing as it stands now, every section worked out from the live records. */
  async preview(query: ClosingQuery, actor?: ScopedActor) {
    const scope = await this.scopeOf(query);
    if (scope.trip) await assertTripUnlocked(this.prisma, actor, scope.trip.id);
    // An employee held to some branches (or a city asked for) gets those branches' closing only.
    const branches = await scopedBranchIds(this.prisma, actor, { cityId: query.cityId || undefined }, FINANCE_ALL_BRANCHES);
    const report = await this.build(scope, branches, await hiddenJourneyIds(this.prisma, actor));
    const existing = await this.standingClosing(scope);
    return { ...report, approved: existing && { id: existing.id, number: existing.number, createdAt: existing.createdAt, createdByName: existing.createdByName } };
  }

  /** `extra` is saved inside the report beside its sections, such as the monthly settlement's branch statement. */
  async approve(actor: { userId: string; name?: string | null }, dto: ApproveClosingDto, extra: Record<string, unknown> = {}) {
    const scope = await this.scopeOf(dto);
    if (scope.period !== 'TRIP' && scope.to >= riyadhDate(new Date())) throw new ConflictException('لا يُعتمد تقفيل فترة لم تنتهِ بعد');
    if (await this.standingClosing(scope)) throw new ConflictException('يوجد تقفيل معتمد لهذه الفترة، ألغِ اعتماده أولًا لإعادة التقفيل');

    if (scope.trip) {
      await assertTripUnlocked(this.prisma, actor, scope.trip.id);
      const row = (await this.accounts.list({ view: 'month', date: scope.from, from: scope.from, to: scope.to })).items.find((item) => item.id === scope.trip!.id);
      if (!row || row.closing === 'OPEN') throw new ConflictException('لا تُقفل الرحلة قبل تنفيذها');
      // Approving the trip's closing is its financial closing too, so its lines become final.
      if (row.closing === 'AWAITING_CLOSE') await this.accounts.close(actor, scope.trip.id);
    }
    // A finished trip without its bus rent shows a profit that is not there, so no period is approved over one.
    if (scope.kind !== 'EMPLOYEES') await this.assertRentsRecorded(scope);

    const report = { ...(await this.build(scope)), ...extra };
    try {
      const saved = await this.prisma.accountClosing.create({
        data: {
          kind: scope.kind,
          period: scope.period,
          fromDate: scope.days.gte,
          toDate: scope.days.lte,
          tripId: scope.trip?.id ?? null,
          label: scope.label,
          revenue: report.summary.revenue,
          expenses: report.summary.expenses,
          net: report.summary.net,
          report: report as unknown as Prisma.InputJsonValue,
          note: dto.note || null,
          createdById: actor.userId,
          createdByName: actor.name ?? null,
        },
      });
      return { id: saved.id, number: saved.number };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw new ConflictException('يوجد تقفيل معتمد لهذه الفترة');
      throw err;
    }
  }

  private async assertRentsRecorded(scope: Scope) {
    const { items } = await this.accounts.list({ view: 'month', date: scope.from, from: scope.from, to: scope.to });
    const missing = items.filter((item) => item.rentMissing && item.closing !== 'OPEN' && (!scope.trip || item.id === scope.trip.id)).map((item) => item.journeyCode ?? item.tripCode);
    if (missing.length) {
      throw new ConflictException(
        `لا يُعتمد التقفيل قبل تسجيل إيجار الباص لكل الرحلات المنفذة. بلا إيجار: ${missing.slice(0, 10).join('، ')}${missing.length > 10 ? ` و${missing.length - 10} غيرها` : ''}`,
      );
    }
  }

  async list(query: ClosingsListQuery, actor?: ScopedActor) {
    const page = query.page ?? 1;
    const where: Prisma.AccountClosingWhereInput = query.kind ? { kind: query.kind } : {};
    const branches = await scopedBranchIds(this.prisma, actor, { cityId: query.cityId || undefined }, FINANCE_ALL_BRANCHES);
    const [rows, total] = await Promise.all([
      this.prisma.accountClosing.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * PAGE_SIZE,
        take: PAGE_SIZE,
        // The saved report is large; it is fetched one closing at a time.
        select: {
          id: true,
          number: true,
          kind: true,
          period: true,
          fromDate: true,
          toDate: true,
          tripId: true,
          label: true,
          revenue: true,
          expenses: true,
          net: true,
          note: true,
          createdByName: true,
          createdAt: true,
          voidedAt: true,
          voidedByName: true,
          voidReason: true,
        },
      }),
      this.prisma.accountClosing.count({ where }),
    ]);
    // The saved figures are the whole company's: an employee held to some branches (or a city asked for) sees their part of each.
    const limited = new Map<string, { revenue: number; expenses: number; net: number }>();
    const hidden = await hiddenJourneyIds(this.prisma, actor);
    if ((branches !== undefined || hidden.size) && rows.length) {
      const names = branches === undefined ? [] : await this.branchNamesOf(branches);
      const reports = await this.prisma.accountClosing.findMany({ where: { id: { in: rows.map((row) => row.id) } }, select: { id: true, report: true } });
      for (const saved of reports) {
        const visible = this.withoutHidden(saved.report as Record<string, any>, hidden);
        const { summary } = branches === undefined ? visible : this.limitSavedReport(visible, branches, names);
        limited.set(saved.id, { revenue: summary?.revenue ?? 0, expenses: summary?.expenses ?? 0, net: summary?.net ?? 0 });
      }
    }
    return {
      page,
      pageSize: PAGE_SIZE,
      total,
      items: rows.map((row) => ({
        ...row,
        kindLabel: KIND_LABELS[row.kind],
        fromDate: row.fromDate.toISOString().slice(0, 10),
        toDate: row.toDate.toISOString().slice(0, 10),
        revenue: Number(row.revenue),
        expenses: Number(row.expenses),
        net: Number(row.net),
        ...limited.get(row.id),
        // A locked trip's own closing keeps its line without its figures.
        ...(row.tripId && hidden.has(row.tripId) && { hidden: true, revenue: null, expenses: null, net: null }),
      })),
    };
  }

  async get(id: string, actor?: ScopedActor, cityId?: string | null) {
    const row = await this.prisma.accountClosing.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('التقفيل غير موجود');
    if (row.tripId) await assertTripUnlocked(this.prisma, actor, row.tripId);
    const whole = await this.savedWithoutHidden(row.report as Record<string, any>, await hiddenJourneyIds(this.prisma, actor));
    const branches = await scopedBranchIds(this.prisma, actor, { cityId: cityId || undefined }, FINANCE_ALL_BRANCHES);
    const report =
      branches === undefined ? (whole as Record<string, unknown>) : this.limitSavedReport(whole, branches, await this.branchNamesOf(branches));
    return {
      ...report,
      approved: { id: row.id, number: row.number, createdAt: row.createdAt, createdByName: row.createdByName, note: row.note, voidedAt: row.voidedAt, voidedByName: row.voidedByName, voidReason: row.voidReason },
    };
  }

  async void(actor: { name?: string | null; permissions?: string[] }, id: string, reason: string) {
    // A month the owner closed for good is reopened by the owner only.
    if ((await this.prisma.monthSettlementApproval.count({ where: { closingId: id } })) && !actor.permissions?.includes('owner.confirm')) {
      throw new ForbiddenException('أقفل المالك هذا الشهر نهائيًا، ولا يُلغى اعتماده إلا بموافقته');
    }
    const voided = await this.prisma.accountClosing.updateMany({ where: { id, voidedAt: null }, data: { voidedAt: new Date(), voidedByName: actor.name ?? null, voidReason: reason } });
    if (voided.count === 0) {
      const exists = await this.prisma.accountClosing.count({ where: { id } });
      if (!exists) throw new NotFoundException('التقفيل غير موجود');
      throw new ConflictException('اعتماد هذا التقفيل ملغى مسبقًا');
    }
    return { success: true };
  }

  private standingClosing(scope: Scope) {
    return this.prisma.accountClosing.findFirst({
      where: { voidedAt: null, kind: scope.kind, period: scope.period, fromDate: scope.days.gte, toDate: scope.days.lte, tripId: scope.trip?.id ?? null },
      select: { id: true, number: true, createdAt: true, createdByName: true },
    });
  }

  private async branchNamesOf(branchIds: string[] | null) {
    if (!branchIds?.length) return [];
    return (await this.prisma.branch.findMany({ where: { id: { in: branchIds } }, select: { name: true } })).map((row) => row.name);
  }

  /**
   * A saved closing for someone who may not see some of its trips («قفل حساب الرحلة برقم سري»): their rows go, the totals
   * are added up again, and the month's settlement saved beside them, which holds their profit, is left out. The report
   * itself when none of its trips is hidden.
   */
  private withoutHidden(report: Record<string, any>, hidden: ReadonlySet<string>): Record<string, any> {
    const trips = report.sections?.trips;
    const rows = ((trips?.rows ?? []) as any[]).filter((row) => !hidden.has(row.id));
    const removed = (trips?.rows?.length ?? 0) - rows.length;
    if (!removed) return report;
    const totals = Object.fromEntries(
      TRIP_KEYS.map((key) => [key, key === 'passengers' ? rows.reduce((sum, row) => sum + (Number(row[key]) || 0), 0) : sar(rows.reduce((sum, row) => sum + money(row[key]), 0))]),
    );
    const counted = { count: rows.length, awaitingClose: rows.filter((row) => row.closing === 'AWAITING_CLOSE').length, open: rows.filter((row) => row.closing === 'OPEN').length };
    const sections = { ...report.sections, trips: { ...trips, rows, totals: { ...trips.totals, ...totals, ...counted } } };
    return {
      ...report,
      sections,
      settlement: undefined,
      summary: summarize(sections as Parameters<typeof summarize>[0]),
      warnings: [...(report.warnings ?? []), `${removed} رحلة حسابها مقفل برقم سري لا تظهر هنا ولا تدخل في الإجماليات`],
    };
  }

  /** The same for one opened closing: a trips closing also counts its own bookings' money, so the hidden trips' leave it. */
  private async savedWithoutHidden(report: Record<string, any>, hidden: ReadonlySet<string>) {
    const visible = this.withoutHidden(report, hidden);
    if (visible === report || report.kind !== 'TRIPS') return visible;
    const outbound = (visible.sections.trips.rows as { id: string }[]).map((row) => row.id);
    const legs = await this.prisma.trip.findMany({ where: { OR: [{ id: { in: outbound } }, { reverseOfTripId: { in: outbound } }] }, select: { id: true } });
    const sections = { ...visible.sections, collections: await this.collectionsSection({ legIds: legs.map((leg) => leg.id) }) };
    return { ...visible, sections, summary: summarize(sections as Parameters<typeof summarize>[0]) };
  }

  /**
   * A saved closing cut down to one branch (null: the head office), for an employee held to it. Saved rows carry branch
   * names rather than ids, so they are matched by name; what belongs to no branch (the trips, the bus offices) is the head
   * office's, as in a live closing limited to a branch. The totals are worked out again from the rows that remain.
   */
  private limitSavedReport(report: Record<string, any>, branchIds: string[] | null, branchNames: string[]) {
    const hq = branchIds === null;
    const names = hq ? [HQ_NAME] : branchNames;
    const named = (value: unknown) => typeof value === 'string' && names.includes(value);
    const s = (report.sections ?? {}) as Record<string, any>;
    const sumOf = (rows: any[], key: string) => sar(rows.reduce((total: number, row: any) => total + money(row?.[key]), 0));
    const countOf = (rows: any[], key: string) => rows.reduce((total: number, row: any) => total + (Number(row?.[key]) || 0), 0);

    const trips = hq ? (s.trips ?? null) : null;

    let collections = s.collections ?? null;
    if (collections) {
      // The head office: collections without a branch (and the marketers'), the app's money and refunds to cards.
      const branches = (collections.branches ?? []).filter((row: any) => (hq ? row.name === 'بدون فرع' || String(row.name).startsWith('المسوّقون') : named(row.name)));
      const keyOf: Record<string, string> = { CASH: 'cash', NETWORK: 'network', TRANSFER: 'transfer' };
      const methods = (collections.methods ?? []).map((row: any) => (row.method === 'ONLINE' ? (hq ? row : { ...row, count: 0, amount: 0 }) : { ...row, count: 0, amount: sumOf(branches, keyOf[row.method]) }));
      // A refund paid from a drawer is not split by branch in the saved closing, so a branch's is left at zero.
      const refunds = (collections.refunds ?? []).map((row: any) => (hq && row.key !== 'cash' ? row : { ...row, count: 0, amount: 0 }));
      const received = methods.reduce((total: number, row: any) => total + money(row.amount), 0);
      const refunded = refunds.filter((row: any) => row.key !== 'wallet').reduce((total: number, row: any) => total + money(row.amount), 0);
      const online = methods.find((row: any) => row.method === 'ONLINE');
      collections = {
        ...collections,
        methods,
        refunds,
        branches,
        totals: {
          operations: countOf(branches, 'count') + (Number(online?.count) || 0),
          received: sar(received),
          refunds: sar(refunded),
          walletRefunds: sumOf(refunds.filter((row: any) => row.key === 'wallet'), 'amount'),
          net: sar(received - refunded),
        },
      };
    }

    let cash = s.cash ?? null;
    if (cash) {
      const rows = hq ? [] : (cash.rows ?? []).filter((row: any) => named(row.name));
      const keys = ['receipts', 'refunds', 'custodyIssued', 'custodyReturned', 'advancesIssued', 'advancesRepaid', 'salaries', 'expensesPaid', 'remitted', 'funding', 'cashIn', 'cashOut', 'net', 'differences'];
      cash = {
        ...cash,
        rows,
        totals: { sessions: countOf(rows, 'sessions'), open: countOf(rows, 'open'), receiptCount: countOf(rows, 'receiptCount'), ...Object.fromEntries(keys.map((key) => [key, sumOf(rows, key)])) },
      };
    }

    let rents = s.rents ?? null;
    if (rents) {
      const offices = hq ? (rents.offices ?? []) : [];
      const premisesRows = rents.premises ? (rents.premises.rows ?? []).filter((row: any) => named(row.branchName)) : null;
      rents = {
        ...rents,
        offices,
        officeTotals: { trips: countOf(offices, 'trips'), rental: sumOf(offices, 'rental'), deductions: sumOf(offices, 'deductions'), due: sumOf(offices, 'due'), paid: sumOf(offices, 'paid'), remaining: sumOf(offices, 'remaining') },
        premises: premisesRows && { rows: premisesRows, total: sumOf(premisesRows, 'amount') },
      };
    }

    let offices = s.offices ?? null;
    if (offices) {
      const rows = (offices.rows ?? []).filter((row: any) => named(row.branchName));
      const custodies = hq ? [] : (offices.custodies ?? []).filter((row: any) => named(row.branchName));
      const byCategory = new Map<string, { label: string; count: number; amount: number }>();
      for (const row of rows) {
        const entry = byCategory.get(row.categoryLabel) ?? { label: row.categoryLabel, count: 0, amount: 0 };
        entry.count += 1;
        entry.amount += money(row.amount);
        byCategory.set(row.categoryLabel, entry);
      }
      const generalTotal = sumOf(rows, 'amount');
      const custodyTotal = sumOf(custodies, 'spent');
      offices = {
        ...offices,
        byCategory: [...byCategory.values()].map((row) => ({ ...row, amount: sar(row.amount) })).sort((a, b) => b.amount - a.amount),
        byBranch: (offices.byBranch ?? []).filter((row: any) => named(row.name) || (!hq && names.some((name) => row.name === `${name} (عهد)`))),
        rows,
        custodies,
        generalTotal,
        custodyTotal,
        total: sar(money(generalTotal) + money(custodyTotal)),
      };
    }

    let employees = s.employees ?? null;
    if (employees) {
      const rows = (employees.rows ?? []).filter((row: any) => (hq ? (row.branch ?? null) === null : named(row.branch)));
      const keys = ['gross', 'deductions', 'net', 'gosiEmployer', 'advanceIssued', 'advanceRepaid', 'advanceBalance', 'custodyIssued', 'custodySpent', 'custodyReturned', 'custodyOpen', 'cash', 'network', 'transfer', 'collected'];
      const totals = { employees: rows.length, ...Object.fromEntries(keys.map((key) => [key, sumOf(rows, key)])), collectedCount: countOf(rows, 'collectedCount'), settlements: sumOf(rows, 'settlement') } as Record<string, number>;
      const payrolls = (employees.payrolls ?? []) as any[];
      employees = {
        ...employees,
        rows,
        totals,
        // The saved payrolls are the company's; one month's is the branch's employees' lines, a longer period's cannot be split by month.
        payrolls: payrolls.map((run) =>
          payrolls.length === 1
            ? { ...run, employees: rows.filter((row: any) => money(row.gross) > 0).length, gross: totals.gross, deductions: totals.deductions, net: totals.net, gosiEmployer: totals.gosiEmployer }
            : { ...run, employees: 0, gross: 0, deductions: 0, net: 0, gosiEmployer: 0 },
        ),
      };
    }

    let fixed = s.fixed ?? null;
    if (fixed) {
      const rows = (fixed.rows ?? []).filter((row: any) => (hq ? row.scope === HQ_NAME || row.scope === 'كل الفروع' : named(row.scope)));
      fixed = { ...fixed, rows, total: sumOf(rows, 'amount') };
    }

    const limited: Record<string, any> = {
      ...report,
      summary: summarize({ trips, rents, fixed, offices, employees, collections }),
      // The saved warnings count the whole company's open items.
      warnings: hq ? (report.warnings ?? []) : [],
      sections: { ...s, trips, collections, cash, rents, offices, employees, fixed },
    };
    // The monthly settlement saved with the closing: only the employee's own columns.
    if (report.settlement) {
      const key = visibleColumnKeys(branchIds);
      const settlement = report.settlement as Record<string, any>;
      const statement = settlement.statement ? limitColumns(settlement.statement, key) : settlement.statement;
      limited.settlement = {
        ...settlement,
        statement,
        cashFlow: settlement.cashFlow ? limitColumns(settlement.cashFlow, key) : settlement.cashFlow,
        kpis: settlement.kpis && statement ? kpisOfColumn(settlement.kpis, statement) : settlement.kpis,
      };
    }
    return limited;
  }

  // ───────────────────────────── the report ─────────────────────────────

  /**
   * `branch` limits every section to one branch (null: the head office's own records). The trips and the bus offices
   * belong to no branch, so a branch's closing leaves them out; the head office's keeps them.
   */
  private async build(scope: Scope, branch?: BranchLimit, hidden?: ReadonlySet<string>) {
    const { kind } = scope;
    const withTrips = kind !== 'EMPLOYEES';
    const allTrips = withTrips ? await this.tripsSection(scope, hidden) : null;
    const legIds = allTrips?.legIds ?? [];
    const trips = toBranches(branch) ? null : allTrips;
    // A trip closing counts what its own bookings brought in, whenever paid; the comprehensive one, the money that moved in the period.
    const [collections, cash, rents, offices, employees, fixed] = await Promise.all([
      withTrips ? this.collectionsSection(kind === 'TRIPS' ? { legIds } : { range: scope.range }, branch) : null,
      kind === 'COMPREHENSIVE' ? this.cashSection(scope, branch) : null,
      withTrips && scope.period !== 'TRIP' ? this.rentsSection(scope, kind === 'COMPREHENSIVE', branch) : null,
      kind === 'COMPREHENSIVE' ? this.officesSection(scope, branch) : null,
      kind !== 'TRIPS' ? this.employeesSection(scope, branch) : null,
      kind === 'COMPREHENSIVE' ? this.fixedSection(scope, branch) : null,
    ]);

    return {
      kind,
      kindLabel: KIND_LABELS[kind],
      period: scope.period,
      from: scope.from,
      to: scope.to,
      label: scope.label,
      trip: scope.trip,
      generatedAt: new Date(),
      summary: summarize({ trips, rents, fixed, offices, employees, collections }),
      warnings: await this.warnings(scope, trips, employees, branch),
      sections: {
        trips: trips && { rows: trips.rows, totals: trips.totals },
        collections,
        cash,
        rents,
        offices,
        employees,
        fixed,
      },
    };
  }

  /** The month's share of every rent contract and recurring expense, and the variable bills paid for the period's months. */
  private async fixedSection(scope: Scope, branch?: BranchLimit) {
    const all = await this.fixed.monthsExpense(monthsBetween(scope.from.slice(0, 7), scope.to.slice(0, 7)));
    // A branch's own contracts; the head office's are those without a branch (its own and the ones shared by every branch).
    const rows = branch === undefined ? all : all.filter((row) => inLimit(row.branchId, branch));
    const byContract = new Map<string, { title: string; categoryLabel: string; scope: string; months: number; amount: number }>();
    for (const row of rows) {
      const entry = byContract.get(row.id) ?? { title: row.title, categoryLabel: row.categoryLabel, scope: row.branchName ?? (row.allBranches ? 'كل الفروع' : 'الإدارة العامة'), months: 0, amount: 0 };
      entry.months += 1;
      entry.amount += row.amount;
      byContract.set(row.id, entry);
    }
    const items = [...byContract.values()].map((row) => ({ ...row, amount: sar(row.amount) })).sort((a, b) => b.amount - a.amount);
    return { rows: items, total: sar(rows.reduce((sum, row) => sum + row.amount, 0)) };
  }

  /** Each DR journey that departed in the period, as the trip accounts page works it out. */
  private async tripsSection(scope: Scope, hidden?: ReadonlySet<string>) {
    const data = await this.accounts.list({ view: 'month', date: scope.from, from: scope.from, to: scope.to }, undefined, hidden);
    const items = scope.trip ? data.items.filter((item) => item.id === scope.trip!.id) : data.items;
    const keys = TRIP_KEYS;
    const totals = Object.fromEntries(keys.map((key) => [key, key === 'passengers' ? items.reduce((sum, item) => sum + item.passengers, 0) : sar(items.reduce((sum, item) => sum + money(item[key]), 0))])) as Record<
      (typeof keys)[number],
      number
    >;
    return {
      hidden: scope.trip ? 0 : data.hiddenTrips.length,
      legIds: items.flatMap((item) => item.legs.map((leg) => leg.id)),
      rows: items.map((item) => ({
        id: item.id,
        code: item.journeyCode ?? item.tripCode,
        legs: item.legs.map((leg) => leg.tripCode),
        destination: item.destination,
        departureTime: item.departureTime,
        tripStatus: item.tripStatus,
        closing: item.closing,
        rentMissing: item.rentMissing,
        ...Object.fromEntries(keys.map((key) => [key, item[key]])),
      })),
      totals: { ...totals, count: items.length, awaitingClose: items.filter((item) => item.closing === 'AWAITING_CLOSE').length, open: items.filter((item) => item.closing === 'OPEN').length },
    };
  }

  /** Money taken in by method (drawer, network, transfers, the app) and what went back out, with each branch's share. */
  private async collectionsSection(filter: { legIds: string[] } | { range: { gte: Date; lt: Date } }, branch?: BranchLimit) {
    const byBooking = 'legIds' in filter;
    if (byBooking && filter.legIds.length === 0) return this.emptyCollections();
    const bookingWhere = byBooking ? { booking: { tripId: { in: filter.legIds } } } : { createdAt: filter.range };
    // Limited to a branch: its own collections and drawer refunds; the app's money and refunds to cards are the head office's.
    const onBranch = nullableBranch(branch);
    const [staff, online, refunds, branches] = await Promise.all([
      // By period, a payment an edit moved counts once where it was taken; by trip it counts on the trip it now pays for.
      this.prisma.bookingCollection.groupBy({ by: ['method', 'branchId'], where: { ...bookingWhere, ...onBranch, ...(!byBooking && { carriedBookingId: null }) }, _sum: { amount: true }, _count: true }),
      // Staff collections are written to the register too, with who took them; what the app charged has nobody behind it.
      this.prisma.paymentTransaction.groupBy({ by: ['method'], where: { ...bookingWhere, ...onBranch, type: 'CHARGE', status: 'SUCCEEDED', processedById: null }, _sum: { amount: true }, _count: true }),
      this.prisma.paymentTransaction.groupBy({ by: ['destination', 'branchId'], where: { ...bookingWhere, ...onBranch, type: 'REFUND', status: 'SUCCEEDED' }, _sum: { amount: true }, _count: true }),
      this.prisma.branch.findMany({ select: { id: true, name: true } }),
    ]);
    const branchName = new Map(branches.map((branch) => [branch.id, branch.name]));

    const methods: { method: CollectionMethod | 'ONLINE'; label: string; count: number; amount: number }[] = (['CASH', 'NETWORK', 'TRANSFER'] as const).map((method) => {
      const rows = staff.filter((row) => row.method === method);
      return { method, label: METHOD_LABELS[method], count: rows.reduce((sum, row) => sum + row._count, 0), amount: sar(rows.reduce((sum, row) => sum + money(row._sum.amount), 0)) };
    });
    methods.push({ method: 'ONLINE', label: METHOD_LABELS.ONLINE, count: online.reduce((sum, row) => sum + row._count, 0), amount: sar([...online, ...staff.filter((row) => row.method === 'ONLINE')].reduce((sum, row) => sum + money(row._sum.amount), 0)) });

    const perBranch = new Map<string, { name: string; cash: number; network: number; transfer: number; count: number }>();
    // A salary deduction («غير محصّل») is no branch's money in; it is listed under decisions below.
    for (const row of staff.filter((entry) => entry.method !== 'SALARY_DEDUCTION' && entry.method !== 'ONLINE')) {
      const key = row.branchId ?? 'none';
      const entry = perBranch.get(key) ?? { name: row.branchId ? (branchName.get(row.branchId) ?? '—') : 'بدون فرع', cash: 0, network: 0, transfer: 0, count: 0 };
      const amount = money(row._sum.amount);
      if (row.method === 'CASH') entry.cash += amount;
      if (row.method === 'NETWORK') entry.network += amount;
      if (row.method === 'TRANSFER') entry.transfer += amount;
      entry.count += row._count;
      perBranch.set(key, entry);
    }
    // Cash a marketer took from their customers belongs to no branch: shown as «المسوّقون» rather than «بدون فرع».
    const noBranch = perBranch.get('none');
    if (noBranch) {
      const byMarketers = await this.prisma.marketerCollection.aggregate({
        where: byBooking ? { bookingId: { in: (await this.prisma.booking.findMany({ where: { tripId: { in: filter.legIds }, marketerId: { not: null } }, select: { id: true } })).map((row) => row.id) } } : { createdAt: filter.range },
        _sum: { amount: true },
        _count: true,
      });
      const amount = money(byMarketers._sum.amount);
      if (amount > 0) {
        noBranch.cash -= amount;
        noBranch.count -= byMarketers._count;
        perBranch.set('marketers', { name: 'المسوّقون (تحصيلهم في عهدتهم)', cash: amount, network: 0, transfer: 0, count: byMarketers._count });
        if (noBranch.cash + noBranch.network + noBranch.transfer <= 0) perBranch.delete('none');
      }
    }

    const refundOf = (match: (row: (typeof refunds)[number]) => boolean) => {
      const rows = refunds.filter(match);
      return { count: rows.reduce((sum, row) => sum + row._count, 0), amount: sar(rows.reduce((sum, row) => sum + money(row._sum.amount), 0)) };
    };
    const refundRows = [
      // A refund paid out of a drawer names the branch; one back to a card or an account does not.
      { key: 'cash', label: 'مسترد نقدًا من الصندوق', ...refundOf((row) => row.destination === 'ORIGINAL' && !!row.branchId) },
      { key: 'original', label: 'مسترد إلى البطاقة أو الحساب', ...refundOf((row) => row.destination === 'ORIGINAL' && !row.branchId) },
      { key: 'wallet', label: 'مسترد إلى محفظة العميل', ...refundOf((row) => row.destination === 'WALLET') },
    ];
    const received = methods.reduce((sum, row) => sum + money(row.amount), 0);
    // Wallet credit stays with the company until the customer spends it, so only money that left counts against what came in.
    const refunded = money(refundRows[0].amount) + money(refundRows[1].amount);
    // «غير محصّل بعد الرحلة»: balances closed by a manager's decision. Never money received: the salary part is recovered
    // from the employee's pay, the waived part is the company's loss.
    const salaryRows = staff.filter((row) => row.method === 'SALARY_DEDUCTION');
    const waivedSum = byBooking
      ? await this.prisma.payment.aggregate({ where: { waivedAmount: { gt: 0 }, booking: { tripId: { in: filter.legIds }, ...onBranch } }, _sum: { waivedAmount: true }, _count: true }).then((row) => ({ count: row._count, amount: money(row._sum.waivedAmount) }))
      : await this.prisma.uncollectedDecision.aggregate({ where: { status: 'DECIDED', waived: { gt: 0 }, decidedAt: filter.range, ...onBranch }, _sum: { waived: true }, _count: true }).then((row) => ({ count: row._count, amount: money(row._sum.waived) }));
    const decisions = [
      { key: 'SALARY_DEDUCTION' as const, label: SALARY_DEDUCTION_LABEL, count: salaryRows.reduce((sum, row) => sum + row._count, 0), amount: sar(salaryRows.reduce((sum, row) => sum + money(row._sum.amount), 0)) },
      { key: 'WAIVED' as const, label: WAIVER_LABEL, count: waivedSum.count, amount: sar(waivedSum.amount) },
    ];
    return {
      methods,
      /** Closed by decision, not money: shown apart, outside received and net. */
      decisions,
      refunds: refundRows,
      branches: [...perBranch.values()]
        .map((row) => ({ name: row.name, count: row.count, cash: sar(row.cash), network: sar(row.network), transfer: sar(row.transfer), total: sar(row.cash + row.network + row.transfer) }))
        .sort((a, b) => b.total - a.total),
      totals: {
        operations: methods.reduce((sum, row) => sum + row.count, 0),
        received: sar(received),
        refunds: sar(refunded),
        walletRefunds: refundRows[2].amount,
        net: sar(received - refunded),
        salaryDeduction: decisions[0].amount,
        waived: decisions[1].amount,
      },
    };
  }

  private emptyCollections() {
    return {
      methods: (['CASH', 'NETWORK', 'TRANSFER', 'ONLINE'] as const).map((method) => ({ method, label: METHOD_LABELS[method], count: 0, amount: 0 })),
      decisions: [
        { key: 'SALARY_DEDUCTION' as const, label: SALARY_DEDUCTION_LABEL, count: 0, amount: 0 },
        { key: 'WAIVED' as const, label: WAIVER_LABEL, count: 0, amount: 0 },
      ],
      refunds: [],
      branches: [],
      totals: { operations: 0, received: 0, refunds: 0, walletRefunds: 0, net: 0, salaryDeduction: 0, waived: 0 },
    };
  }

  /** Each branch's drawers over the period: what came in and went out of them, and how their closings counted. */
  private async cashSection(scope: Scope, branch?: BranchLimit) {
    const sessions = await this.prisma.cashSession.findMany({
      where: { businessDate: scope.days, ...requiredBranch(branch) },
      orderBy: [{ businessDate: 'asc' }, { openedAt: 'asc' }],
      select: { id: true, branchId: true, kind: true, status: true, openingBalance: true, countedCash: true, difference: true, branch: { select: { name: true } } },
    });
    const movements = sessions.length
      ? await this.prisma.cashMovement.groupBy({ by: ['sessionId', 'type'], where: { sessionId: { in: sessions.map((session) => session.id) } }, _sum: { amount: true }, _count: true })
      : [];
    const branches = new Map<string, { name: string; sessions: number; open: number; opening: number; receipts: number; receiptCount: number; refunds: number; custodyIssued: number; custodyReturned: number; advancesIssued: number; advancesRepaid: number; salaries: number; expensesPaid: number; remitted: number; funding: number; differences: number; lastCounted: number | null }>();
    for (const session of sessions) {
      const entry = branches.get(session.branchId) ?? {
        name: session.branch.name,
        sessions: 0,
        open: 0,
        opening: money(session.openingBalance),
        receipts: 0,
        receiptCount: 0,
        refunds: 0,
        custodyIssued: 0,
        custodyReturned: 0,
        advancesIssued: 0,
        advancesRepaid: 0,
        salaries: 0,
        expensesPaid: 0,
        remitted: 0,
        funding: 0,
        differences: 0,
        lastCounted: null,
      };
      entry.sessions += 1;
      if (session.status === 'OPEN') entry.open += 1;
      else {
        entry.differences += money(session.difference);
        // A cashier's box hands its count to the main box, so the branch's count is the main box's.
        if (session.kind === 'MAIN') entry.lastCounted = money(session.countedCash);
      }
      for (const row of movements.filter((movement) => movement.sessionId === session.id)) {
        const amount = money(row._sum.amount);
        if (row.type === 'BOOKING_RECEIPT') {
          entry.receipts += amount;
          entry.receiptCount += row._count;
        }
        if (row.type === 'BOOKING_REFUND') entry.refunds += amount;
        if (row.type === 'CUSTODY_ISSUE') entry.custodyIssued += amount;
        if (row.type === 'CUSTODY_RETURN') entry.custodyReturned += amount;
        if (row.type === 'ADVANCE_ISSUE') entry.advancesIssued += amount;
        if (row.type === 'ADVANCE_REPAYMENT') entry.advancesRepaid += amount;
        if (row.type === 'SALARY_PAYMENT') entry.salaries += amount;
        if (row.type === 'EXPENSE_PAYMENT') entry.expensesPaid += amount;
        if (row.type === 'EXPENSE_REVERSAL') entry.expensesPaid -= amount;
        if (row.type === 'REMITTANCE_OUT') entry.remitted += amount;
        if (row.type === 'REMITTANCE_RETURN') entry.remitted -= amount;
        // Cash between the branch and its city box: a funding comes in, a transfer to the city is handed over like a remittance.
        if (row.type === 'CITY_FUNDING_IN') entry.funding += amount;
        if (row.type === 'CITY_TRANSFER_OUT') entry.remitted += amount;
        // Cash vouchers (السندات): money in counts with the receipts, money out with the expenses paid from the drawer.
        if (row.type === 'VOUCHER_IN') entry.receipts += amount;
        if (row.type === 'VOUCHER_OUT') entry.expensesPaid += amount;
        // Cash trip income handed in with a custody (extra luggage and the like) is money in, like a receipt.
        if (row.type === 'TRIP_INCOME') entry.receipts += amount;
      }
      branches.set(session.branchId, entry);
    }
    const rows = [...branches.values()].map((entry) => {
      const cashIn = entry.receipts + entry.custodyReturned + entry.advancesRepaid + entry.funding;
      // Remitted cash is handed over, not spent, so it stays inside what the drawer handed over.
      const cashOut = entry.refunds + entry.custodyIssued + entry.advancesIssued + entry.salaries + entry.expensesPaid;
      return {
        name: entry.name,
        sessions: entry.sessions,
        open: entry.open,
        opening: sar(entry.opening),
        receipts: sar(entry.receipts),
        receiptCount: entry.receiptCount,
        refunds: sar(entry.refunds),
        custodyIssued: sar(entry.custodyIssued),
        custodyReturned: sar(entry.custodyReturned),
        advancesIssued: sar(entry.advancesIssued),
        advancesRepaid: sar(entry.advancesRepaid),
        salaries: sar(entry.salaries),
        expensesPaid: sar(entry.expensesPaid),
        remitted: sar(entry.remitted),
        funding: sar(entry.funding),
        cashIn: sar(cashIn),
        cashOut: sar(cashOut),
        /** What the drawer should hand over from the period: everything that came in less everything paid out of it. */
        net: sar(cashIn - cashOut),
        differences: sar(entry.differences),
        lastCounted: entry.lastCounted === null ? null : sar(entry.lastCounted),
      };
    });
    const sum = (key: 'receipts' | 'refunds' | 'custodyIssued' | 'custodyReturned' | 'advancesIssued' | 'advancesRepaid' | 'salaries' | 'expensesPaid' | 'remitted' | 'funding' | 'cashIn' | 'cashOut' | 'net' | 'differences') =>
      sar(rows.reduce((total, row) => total + money(row[key]), 0));
    return {
      rows,
      totals: {
        sessions: rows.reduce((total, row) => total + row.sessions, 0),
        open: rows.reduce((total, row) => total + row.open, 0),
        receiptCount: rows.reduce((total, row) => total + row.receiptCount, 0),
        receipts: sum('receipts'),
        refunds: sum('refunds'),
        custodyIssued: sum('custodyIssued'),
        custodyReturned: sum('custodyReturned'),
        advancesIssued: sum('advancesIssued'),
        advancesRepaid: sum('advancesRepaid'),
        salaries: sum('salaries'),
        expensesPaid: sum('expensesPaid'),
        remitted: sum('remitted'),
        funding: sum('funding'),
        cashIn: sum('cashIn'),
        cashOut: sum('cashOut'),
        net: sum('net'),
        differences: sum('differences'),
      },
    };
  }

  /** Bus rents by office (what each is owed, paid and still owed) and, in the comprehensive closing, the premises rents. */
  private async rentsSection(scope: Scope, withPremises: boolean, branch?: BranchLimit) {
    const months = monthsBetween(scope.from.slice(0, 7), scope.to.slice(0, 7));
    // The bus offices are paid by the company, not by a branch: a branch's closing leaves them out.
    const withOffices = !toBranches(branch);
    const [tripOffices, paidOffices] = await Promise.all([
      withOffices
        ? this.prisma.trip.findMany({
            where: { departureTime: scope.range, tripStatus: { in: ['PUBLISHED', 'COMPLETED'] }, bus: { officeId: { not: null } } },
            distinct: ['busId'],
            select: { bus: { select: { officeId: true } } },
          })
        : [],
      withOffices ? this.prisma.busOfficePayment.findMany({ where: { month: { in: months }, voidedAt: null }, distinct: ['officeId'], select: { officeId: true } }) : [],
    ]);
    const officeIds = [...new Set([...tripOffices.map((row) => row.bus!.officeId!), ...paidOffices.map((row) => row.officeId)])];
    const statements = await Promise.all(officeIds.map((id) => this.buses.statement(id, { from: scope.from, to: scope.to })));
    const offices = statements
      .map((statement) => ({
        id: statement.office.id,
        name: statement.office.name,
        trips: statement.summary.trips,
        // A charter's rent (حجز باصات) is owed with no deductions, so rental − deductions stays the due.
        rental: sar(money(statement.summary.rental) + money(statement.summary.chartersDue)),
        deductions: statement.summary.expenses,
        due: statement.summary.due,
        paid: statement.summary.paid,
        remaining: statement.summary.remaining,
        payments: statement.payments.filter((payment) => !payment.voidedAt).length,
        missingRental: statement.summary.missingRental.length,
      }))
      .sort((a, b) => b.due - a.due);
    const sum = (key: 'rental' | 'deductions' | 'due' | 'paid' | 'remaining') => sar(offices.reduce((total, row) => total + money(row[key]), 0));

    let premises: { rows: { number: number; branchName: string; description: string; supplierName: string | null; spentOn: string; method: CollectionMethod; amount: number }[]; total: number } | null = null;
    if (withPremises) {
      const rows = await this.prisma.generalExpense.findMany({
        where: { voidedAt: null, status: 'APPROVED', category: 'OFFICE_RENT', spentOn: scope.days, ...expenseBranch(branch) },
        orderBy: { spentOn: 'asc' },
        select: { number: true, description: true, supplierName: true, spentOn: true, method: true, amount: true, branch: { select: { name: true } } },
      });
      premises = {
        rows: rows.map((row) => ({
          number: row.number,
          branchName: row.branch?.name ?? 'الإدارة العامة',
          description: row.description,
          supplierName: row.supplierName,
          spentOn: row.spentOn.toISOString().slice(0, 10),
          method: row.method,
          amount: Number(row.amount),
        })),
        total: sar(rows.reduce((total, row) => total + money(row.amount), 0)),
      };
    }
    return {
      offices,
      officeTotals: { trips: offices.reduce((total, row) => total + row.trips, 0), rental: sum('rental'), deductions: sum('deductions'), due: sum('due'), paid: sum('paid'), remaining: sum('remaining') },
      premises,
    };
  }

  /** What running the offices cost: the general expenses register, and custodies settled without a trip. */
  private async officesSection(scope: Scope, branch?: BranchLimit) {
    const [expenses, custodies] = await Promise.all([
      this.prisma.generalExpense.findMany({
        // One named on a trip is counted in that trip's account (the trips section), not here.
        where: { voidedAt: null, status: 'APPROVED', tripId: null, category: { not: 'OFFICE_RENT' }, spentOn: scope.days, ...expenseBranch(branch) },
        orderBy: { spentOn: 'asc' },
        select: { number: true, category: true, description: true, supplierName: true, spentOn: true, method: true, amount: true, vat: true, branchId: true, branch: { select: { name: true } } },
      }),
      this.prisma.custody.findMany({
        where: { tripId: null, status: 'SETTLED', settledAt: scope.range, ...requiredBranch(branch) },
        orderBy: { settledAt: 'asc' },
        select: { number: true, purpose: true, recipientName: true, spentAmount: true, settledAt: true, branch: { select: { name: true } } },
      }),
    ]);
    const byCategory = new Map<string, { label: string; count: number; amount: number }>();
    const byBranch = new Map<string, { name: string; amount: number }>();
    for (const row of expenses) {
      const category = byCategory.get(row.category) ?? { label: EXPENSE_CATEGORY_LABELS[row.category], count: 0, amount: 0 };
      category.count += 1;
      category.amount += money(row.amount);
      byCategory.set(row.category, category);
      const key = row.branchId ?? 'none';
      const branch = byBranch.get(key) ?? { name: row.branch?.name ?? 'الإدارة العامة', amount: 0 };
      branch.amount += money(row.amount);
      byBranch.set(key, branch);
    }
    for (const row of custodies) {
      const key = `custody:${row.branch.name}`;
      const branch = byBranch.get(key) ?? { name: `${row.branch.name} (عهد)`, amount: 0 };
      branch.amount += money(row.spentAmount);
      byBranch.set(key, branch);
    }
    const generalTotal = expenses.reduce((total, row) => total + money(row.amount), 0);
    const custodyTotal = custodies.reduce((total, row) => total + money(row.spentAmount), 0);
    return {
      byCategory: [...byCategory.values()].map((row) => ({ ...row, amount: sar(row.amount) })).sort((a, b) => b.amount - a.amount),
      byBranch: [...byBranch.values()].map((row) => ({ ...row, amount: sar(row.amount) })).sort((a, b) => b.amount - a.amount),
      rows: expenses.map((row) => ({
        number: row.number,
        categoryLabel: EXPENSE_CATEGORY_LABELS[row.category],
        branchName: row.branch?.name ?? 'الإدارة العامة',
        description: row.description,
        supplierName: row.supplierName,
        spentOn: row.spentOn.toISOString().slice(0, 10),
        method: row.method,
        amount: Number(row.amount),
        vat: Number(row.vat),
      })),
      custodies: custodies.map((row) => ({ number: row.number, purpose: row.purpose, recipientName: row.recipientName, branchName: row.branch.name, settledAt: row.settledAt, spent: Number(row.spentAmount ?? 0) })),
      generalTotal: sar(generalTotal),
      custodyTotal: sar(custodyTotal),
      total: sar(generalTotal + custodyTotal),
    };
  }

  /** Each employee's account for the period: salary, advances, custodies and what they collected. */
  private async employeesSection(scope: Scope, branch?: BranchLimit) {
    const months = monthsBetween(scope.from.slice(0, 7), scope.to.slice(0, 7));
    const [runs, advancesGiven, repayments, standingAdvances, custodiesIssued, custodiesSettled, openCustodies, collections, settlements] = await Promise.all([
      this.prisma.payrollRun.findMany({
        where: { month: { in: months } },
        orderBy: { month: 'asc' },
        select: {
          month: true,
          status: true,
          employeeCount: true,
          totalGross: true,
          totalDeductions: true,
          totalNet: true,
          totalEmployerGosi: true,
          lines: { select: { userId: true, name: true, jobName: true, branchId: true, branchName: true, gross: true, totalDeductions: true, net: true, advanceDeduction: true, gosiEmployer: true, paidAt: true } },
        },
      }),
      this.prisma.salaryAdvance.findMany({ where: { disbursedAt: scope.range }, select: { userId: true, amount: true } }),
      this.prisma.advanceRepayment.findMany({ where: { createdAt: scope.range }, select: { amount: true, advance: { select: { userId: true } } } }),
      this.prisma.salaryAdvance.findMany({ where: { status: 'DISBURSED' }, select: { userId: true, amount: true, repayments: { select: { amount: true } } } }),
      this.prisma.custody.findMany({ where: { issuedAt: scope.range }, select: { recipientId: true, recipientName: true, amount: true } }),
      this.prisma.custody.findMany({ where: { status: 'SETTLED', settledAt: scope.range }, select: { recipientId: true, recipientName: true, spentAmount: true, returnedAmount: true } }),
      this.prisma.custody.findMany({ where: { status: 'OPEN' }, select: { recipientId: true, recipientName: true, amount: true } }),
      // Money the employee took in; a salary deduction («غير محصّل») was recorded by the decider, not collected by anyone.
      this.prisma.bookingCollection.groupBy({ by: ['createdById', 'method'], where: { createdAt: scope.range, carriedBookingId: null, method: { in: [...MONEY_COLLECTION_METHODS] } }, _sum: { amount: true }, _count: true }),
      this.prisma.finalSettlement.findMany({ where: { status: 'PAID', paidAt: scope.range }, select: { userId: true, net: true } }),
    ]);
    // Only an approved payroll is final; a draft is listed but its figures are not yet the company's cost.
    const finalRuns = runs.filter((run) => run.status !== 'DRAFT');

    type Account = {
      gross: number;
      deductions: number;
      net: number;
      gosiEmployer: number;
      salaryPaid: boolean | null;
      advanceIssued: number;
      advanceRepaid: number;
      advanceBalance: number;
      custodyIssued: number;
      custodySpent: number;
      custodyReturned: number;
      custodyOpen: number;
      collectedCount: number;
      cash: number;
      network: number;
      transfer: number;
      settlement: number;
      name?: string | null;
      job?: string | null;
      branch?: string | null;
    };
    const accounts = new Map<string, Account>();
    const accountOf = (userId: string, name?: string | null) => {
      let account = accounts.get(userId);
      if (!account) {
        account = { gross: 0, deductions: 0, net: 0, gosiEmployer: 0, salaryPaid: null, advanceIssued: 0, advanceRepaid: 0, advanceBalance: 0, custodyIssued: 0, custodySpent: 0, custodyReturned: 0, custodyOpen: 0, collectedCount: 0, cash: 0, network: 0, transfer: 0, settlement: 0 };
        accounts.set(userId, account);
      }
      if (name && !account.name) account.name = name;
      return account;
    };

    for (const run of finalRuns) {
      for (const line of run.lines) {
        const account = accountOf(line.userId, line.name);
        account.job ??= line.jobName;
        account.branch ??= line.branchName;
        account.gross += money(line.gross);
        account.deductions += money(line.totalDeductions);
        account.net += money(line.net);
        account.gosiEmployer += money(line.gosiEmployer);
        account.salaryPaid = (account.salaryPaid ?? true) && !!line.paidAt;
      }
    }
    for (const row of advancesGiven) accountOf(row.userId).advanceIssued += money(row.amount);
    for (const row of repayments) accountOf(row.advance.userId).advanceRepaid += money(row.amount);
    for (const row of standingAdvances) accountOf(row.userId).advanceBalance += money(row.amount) - row.repayments.reduce((sum, repayment) => sum + money(repayment.amount), 0);
    for (const row of custodiesIssued) accountOf(row.recipientId, row.recipientName).custodyIssued += money(row.amount);
    for (const row of custodiesSettled) {
      const account = accountOf(row.recipientId, row.recipientName);
      account.custodySpent += money(row.spentAmount);
      account.custodyReturned += money(row.returnedAmount);
    }
    for (const row of openCustodies) accountOf(row.recipientId, row.recipientName).custodyOpen += money(row.amount);
    for (const row of collections) {
      const account = accountOf(row.createdById);
      const amount = money(row._sum.amount);
      account.collectedCount += row._count;
      if (row.method === 'CASH') account.cash += amount;
      if (row.method === 'NETWORK') account.network += amount;
      if (row.method === 'TRANSFER') account.transfer += amount;
    }
    for (const row of settlements) accountOf(row.userId).settlement += money(row.net);

    // Names, ranks and branches for everyone the payroll did not already describe.
    const missing = [...accounts.entries()].filter(([, account]) => !account.name || !account.branch).map(([id]) => id);
    if (missing.length) {
      const users = await this.prisma.user.findMany({ where: { id: { in: missing } }, select: { id: true, name: true, rank: { select: { name: true } }, branch: { select: { name: true } } } });
      for (const user of users) {
        const account = accounts.get(user.id)!;
        account.name ||= user.name;
        account.job ??= user.rank?.name ?? null;
        account.branch ??= user.branch?.name ?? null;
      }
    }

    // Limited to a branch: only its own employees (the head office's: those without a branch).
    let shownIds: Set<string> | null = null;
    if (branch !== undefined) {
      const ids = [...accounts.keys()];
      const homes = ids.length ? await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, branchId: true } }) : [];
      shownIds = new Set(homes.filter((user) => inLimit(user.branchId, branch)).map((user) => user.id));
    }
    const rows = [...accounts.entries()]
      .filter(([userId]) => !shownIds || shownIds.has(userId))
      .map(([userId, account]) => ({
        userId,
        name: account.name ?? '—',
        job: account.job ?? null,
        branch: account.branch ?? null,
        gross: sar(account.gross),
        deductions: sar(account.deductions),
        net: sar(account.net),
        gosiEmployer: sar(account.gosiEmployer),
        salaryPaid: account.salaryPaid,
        advanceIssued: sar(account.advanceIssued),
        advanceRepaid: sar(account.advanceRepaid),
        advanceBalance: sar(account.advanceBalance),
        custodyIssued: sar(account.custodyIssued),
        custodySpent: sar(account.custodySpent),
        custodyReturned: sar(account.custodyReturned),
        custodyOpen: sar(account.custodyOpen),
        collectedCount: account.collectedCount,
        cash: sar(account.cash),
        network: sar(account.network),
        transfer: sar(account.transfer),
        collected: sar(account.cash + account.network + account.transfer),
        settlement: sar(account.settlement),
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ar'));
    const total = (key: Exclude<keyof (typeof rows)[number], 'userId' | 'name' | 'job' | 'branch' | 'salaryPaid' | 'collectedCount'>) => sar(rows.reduce((sum, row) => sum + money(row[key]), 0));
    return {
      payrolls: runs.map((run) => {
        if (branch === undefined) {
          return {
            month: run.month,
            status: run.status,
            employees: run.employeeCount,
            gross: Number(run.totalGross),
            deductions: Number(run.totalDeductions),
            net: Number(run.totalNet),
            gosiEmployer: Number(run.totalEmployerGosi),
          };
        }
        // A branch's share of the payroll: its own lines only.
        const lines = run.lines.filter((line) => inLimit(line.branchId, branch));
        const sumOf = (pick: (line: (typeof lines)[number]) => Prisma.Decimal | number | null) => sar(lines.reduce((sum, line) => sum + money(pick(line)), 0));
        return {
          month: run.month,
          status: run.status,
          employees: lines.length,
          gross: sumOf((line) => line.gross),
          deductions: sumOf((line) => line.totalDeductions),
          net: sumOf((line) => line.net),
          gosiEmployer: sumOf((line) => line.gosiEmployer),
        };
      }),
      missingPayrolls: months.filter((month) => !runs.some((run) => run.month === month)),
      rows,
      totals: {
        employees: rows.length,
        gross: total('gross'),
        deductions: total('deductions'),
        net: total('net'),
        gosiEmployer: total('gosiEmployer'),
        advanceIssued: total('advanceIssued'),
        advanceRepaid: total('advanceRepaid'),
        advanceBalance: total('advanceBalance'),
        custodyIssued: total('custodyIssued'),
        custodySpent: total('custodySpent'),
        custodyReturned: total('custodyReturned'),
        custodyOpen: total('custodyOpen'),
        collectedCount: rows.reduce((sum, row) => sum + row.collectedCount, 0),
        cash: total('cash'),
        network: total('network'),
        transfer: total('transfer'),
        collected: total('collected'),
        settlements: total('settlement'),
      },
    };
  }

  /** What still stands open in the period and would make the closing incomplete. */
  private async warnings(
    scope: Scope,
    trips: Awaited<ReturnType<ClosingsService['tripsSection']>> | null,
    employees: Awaited<ReturnType<ClosingsService['employeesSection']>> | null,
    branch?: BranchLimit,
  ) {
    const list: string[] = [];
    if (trips) {
      if (trips.hidden) list.push(`${trips.hidden} رحلة حسابها مقفل برقم سري لا تظهر هنا ولا تدخل في الإجماليات`);
      if (trips.totals.open) list.push(`${trips.totals.open} رحلة لم تُنفذ بعد`);
      if (trips.totals.awaitingClose) list.push(`${trips.totals.awaitingClose} رحلة منفذة لم يُغلق حسابها ماليًا`);
      const missingRent = trips.rows.filter((row) => row.rentMissing).length;
      if (missingRent) list.push(`${missingRent} رحلة بدون إيجار باص محدد`);
      if (trips.legIds.length) {
        const [due, openCustody] = await Promise.all([
          this.prisma.tripAccountEntry.count({ where: { tripId: { in: trips.legIds }, voidedAt: null, settlement: 'DUE_MONTH_END' } }),
          this.prisma.custody.count({ where: { tripId: { in: trips.legIds }, status: 'OPEN' } }),
        ]);
        if (due) list.push(`${due} قيد على الرحلات مستحق آخر الشهر ولم يُسدد`);
        if (openCustody) list.push(`${openCustody} عهدة على الرحلات لم تُسوَّ بعد`);
      }
    }
    if (scope.kind === 'COMPREHENSIVE') {
      const [openSessions, openCustodies] = await Promise.all([
        this.prisma.cashSession.count({ where: { status: 'OPEN', businessDate: scope.days, ...requiredBranch(branch) } }),
        this.prisma.custody.count({ where: { status: 'OPEN', tripId: null, issuedAt: scope.range, ...requiredBranch(branch) } }),
      ]);
      if (openSessions) list.push(`${openSessions} صندوق يومي في الفترة لم يُقفل`);
      if (openCustodies) list.push(`${openCustodies} عهدة مكتبية صُرفت في الفترة ولم تُسوَّ`);
    }
    if (employees) {
      if (employees.missingPayrolls.length) list.push(`لا يوجد مسيّر رواتب لشهر ${employees.missingPayrolls.join('، ')}`);
      const drafts = employees.payrolls.filter((run) => run.status === 'DRAFT').map((run) => run.month);
      if (drafts.length) list.push(`مسيّر رواتب ${drafts.join('، ')} لم يُعتمد بعد ولا يدخل في التقفيل`);
    }
    return list;
  }
}
