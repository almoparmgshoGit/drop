import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { hiddenJourneyIds } from '../../common/utils/trip-account-lock.util';
import { CashTransferKind, GeneralExpenseCategory, Prisma } from '@prisma/client';
import { InvoiceLedgerService } from '../../common/services/invoice-ledger.service';
import { NotificationsService } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { vatInside } from '../../common/utils/invoice.util';
import { branchLimitOf, FINANCE_ALL_BRANCHES, ScopedActor, scopedBranchIds } from '../../common/utils/branch-scope.util';
import { halalas, netBookingFigures, SALARY_DEDUCTION_LABEL, WAIVER_LABEL } from '../../common/utils/payment.util';
import { riyadhDate, riyadhDaysRange } from '../../common/utils/time.util';
import { toSar } from '../bookings/bookings.service';
import { CashActor, CashService, custodyCode as custodyCodeOf } from '../cash/cash.service';
import { marketersHeldTotal } from '../marketers/marketer-custody.util';
import { columnOf, MARKETERS_COLUMN, SHARED_COLUMN, TripAccountsService } from '../invoices/trip-accounts.service';
import { kpisOfColumn, limitColumns, visibleColumnKeys } from './branch-columns.util';
import { ClosingsService } from './closings.service';
import { addMonths, FixedExpensesService, monthName } from './fixed-expenses.service';
import { remittanceCode, RemittancesService, TRANSFER_KIND_LABELS } from './remittances.service';

const DAY_MS = 86_400_000;
/** The month is settled by the 5th of the month after it. */
export const SETTLEMENT_DUE_DAY = 5;
const MONTHS_AR = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
const QUARTERS_AR = ['الأول', 'الثاني', 'الثالث', 'الرابع'];
const sar = (value: number) => Math.round(value) / 100;
const dayName = (day: string) => `${Number(day.slice(8, 10))} ${MONTHS_AR[Number(day.slice(5, 7)) - 1]}`;
const lastDayOf = (month: string) => {
  const [year, number] = month.split('-').map(Number);
  return new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10);
};
const monthsFrom = (first: string, last: string) => {
  const months: string[] = [];
  for (let month = first; month <= last; month = addMonths(month, 1)) months.push(month);
  return months;
};

/** A column of the branch statement: a branch, the app's own bookings, or the head office's sales without a branch (CITY: branches added up by city). */
type ColumnKind = 'BRANCH' | 'APP' | 'MARKETERS' | 'HQ' | 'CITY';
type Column = { key: string; name: string; kind: ColumnKind; isActive: boolean; cityId?: string | null; cityName?: string | null; cityKind?: string | null };

/** Transfers that end with the owner or the bank (what "reached the owner" means). */
const TO_OWNER_KINDS: CashTransferKind[] = ['BRANCH_TO_OWNER', 'CITY_TO_OWNER', 'BRANCH_TO_BANK', 'CITY_TO_BANK'];
/** Transfers between a branch and its city box. */
const CITY_KINDS: CashTransferKind[] = ['BRANCH_TO_CITY', 'CITY_TO_BRANCH'];

/** What an employee (or a city filter) may see of the statement: null = everything. */
type Scope = { keys: string[]; branchIds: string[]; cityIds: string[] | null; name?: string } | null;

/** One column's money for a period, in halalas. */
type Figures = {
  revenue: number;
  vat: number;
  tripCosts: number;
  rent: number;
  utilities: number;
  salaries: number;
  commissions: number;
  other: number;
  adminShare: number;
  /** «غير محصّل بعد الرحلة»: balances a manager waived in the period, the company's loss. */
  waived: number;
  bookings: number;
  passengers: number;
  cancellations: number;
  collected: number;
  remaining: number;
  cashDifferences: number;
};
const zero = (): Figures => ({ revenue: 0, vat: 0, tripCosts: 0, rent: 0, utilities: 0, salaries: 0, commissions: 0, other: 0, adminShare: 0, waived: 0, bookings: 0, passengers: 0, cancellations: 0, collected: 0, remaining: 0, cashDifferences: 0 });
const costsOf = (f: Figures) => f.tripCosts + f.rent + f.utilities + f.salaries + f.commissions + f.other + f.waived + f.adminShare;
const expensesOf = (f: Figures) => f.vat + costsOf(f);
const netOf = (f: Figures) => f.revenue - expensesOf(f);

const APP_KEY = 'APP';
const HQ_KEY = 'HQ';

/** Where an office expense lands on the statement. */
const lineOf = (category: GeneralExpenseCategory): 'rent' | 'utilities' | 'commissions' | 'other' =>
  category === 'OFFICE_RENT' ? 'rent' : category === 'UTILITIES' || category === 'TELECOM' ? 'utilities' : category === 'MARKETER_COMMISSION' ? 'commissions' : 'other';

/** The statement's rows, in order: revenue, then every cost, then the branch's net. */
const STATEMENT_ROWS: { key: keyof Figures | 'net'; label: string; sign: 1 | -1; emphasis?: boolean }[] = [
  { key: 'revenue', label: 'إجمالي الإيراد (شامل الضريبة)', sign: 1, emphasis: true },
  { key: 'vat', label: 'ضريبة القيمة المضافة', sign: -1 },
  { key: 'tripCosts', label: 'تكاليف الرحلات (باص · فنادق · سائق)', sign: -1 },
  { key: 'rent', label: 'إيجار المكتب', sign: -1 },
  { key: 'utilities', label: 'كهرباء واتصالات', sign: -1 },
  { key: 'salaries', label: 'رواتب موظفي الفرع', sign: -1 },
  { key: 'commissions', label: 'عمولات المسوّقين', sign: -1 },
  { key: 'other', label: 'مصاريف تشغيلية أخرى', sign: -1 },
  { key: 'waived', label: WAIVER_LABEL, sign: -1 },
  { key: 'adminShare', label: 'حصة المصاريف الإدارية العامة', sign: -1 },
  { key: 'net', label: 'صافي ربح الفرع', sign: 1, emphasis: true },
];

type StepState = 'done' | 'auto' | 'todo' | 'review' | 'na';
type Step = { key: string; title: string; detail: string; state: StepState; badge: string; link: string; linkLabel: string };

/**
 * The monthly settlement (التصفية الشهرية): every branch's profit after all its costs, where the month's cash went, and the
 * eight checks that must pass before the accountant approves the month and the owner closes it for good. Branch
 * performance and the owner's phone page read the same figures.
 */
@Injectable()
export class SettlementService {
  constructor(
    private prisma: PrismaService,
    private accounts: TripAccountsService,
    private fixed: FixedExpensesService,
    private remittances: RemittancesService,
    private cash: CashService,
    private ledger: InvoiceLedgerService,
    private notifications: NotificationsService,
    private closings: ClosingsService,
  ) {}

  // ───────────────────────────── the figures ─────────────────────────────

  /**
   * Each column's revenue and costs over a period. A trip's revenue and its costs reach the columns whose bookings sold it,
   * by their share of its tickets, as posted when the trip's account was closed (TripProfitPosting): a trip not closed yet
   * adds nothing. Head-office costs are then shared by every column's share of the revenue.
   * hidden: journeys locked by a number to whoever is reading; their sales, costs and profit are left out.
   */
  async figures(from: string, to: string, hidden: ReadonlySet<string> = new Set()) {
    const range = riyadhDaysRange(from, to);
    if (!range) throw new BadRequestException('التاريخ غير صحيح');
    const days = { gte: new Date(`${from}T00:00:00Z`), lte: new Date(`${to}T00:00:00Z`) };
    const months = monthsFrom(from.slice(0, 7), to.slice(0, 7));

    const [trips, branches, vatRate] = await Promise.all([
      this.accounts.list({ view: 'month', date: from, from, to }, undefined, hidden),
      this.prisma.branch.findMany({ select: { id: true, name: true, isActive: true, cityRef: { select: { id: true, name: true, kind: true } } }, orderBy: { name: 'asc' } }),
      this.ledger.vatRate(this.prisma),
    ]);
    const legOf = new Map<string, string>();
    for (const item of trips.items) for (const leg of item.legs) legOf.set(leg.id, item.id);

    const columns = new Map<string, Column>(
      branches.map((branch) => [
        branch.id,
        { key: branch.id, name: branch.name, kind: 'BRANCH' as const, isActive: branch.isActive, cityId: branch.cityRef?.id ?? null, cityName: branch.cityRef?.name ?? null, cityKind: branch.cityRef?.kind ?? null },
      ]),
    );
    columns.set(APP_KEY, { key: APP_KEY, name: 'التطبيق', kind: 'APP', isActive: true });
    const figures = new Map<string, Figures>();
    const of = (key: string) => figures.get(key) ?? figures.set(key, zero()).get(key)!;
    // What belongs to no branch: head-office expenses and salaries, shared out by revenue at the end.
    let pool = 0;

    // Accounts closed before profits were posted are posted now, dated when they were closed.
    await this.accounts.postMissing();
    const [postings, bookings, generals, custodies, fixedRows, runs, settlements, sessions, waivers] = await Promise.all([
      this.prisma.tripProfitPosting.findMany({ where: { postedAt: range, ...(hidden.size > 0 && { tripId: { notIn: [...hidden] } }) }, select: { columnKey: true, revenue: true, costs: true } }),
      legOf.size
        ? this.prisma.booking.findMany({
            where: { tripId: { in: [...legOf.keys()] } },
            select: {
              tripId: true,
              source: true,
              branchId: true,
              marketerId: true,
              status: true,
              totalPrice: true,
              vatAmount: true,
              refundAmount: true,
              externalRefunded: true,
              heldForCustomer: true,
              payment: { select: { amount: true, walletAmount: true, status: true } },
              collections: { select: { amount: true } },
              cashMovements: { where: { type: 'BOOKING_REFUND' }, select: { amount: true } },
              _count: { select: { passengers: { where: { cancelled: false } } } },
            },
          })
        : [],
      // One named on a trip is that trip's cost, reaching the columns through its posted profit.
      this.prisma.generalExpense.findMany({ where: { voidedAt: null, status: 'APPROVED', tripId: null, spentOn: days }, select: { category: true, amount: true, branchId: true, cityId: true } }),
      this.prisma.custody.findMany({ where: { tripId: null, status: 'SETTLED', settledAt: range }, select: { branchId: true, spentAmount: true } }),
      this.fixed.monthsExpense(months),
      this.prisma.payrollRun.findMany({ where: { month: { in: months }, status: { not: 'DRAFT' } }, select: { lines: { select: { branchName: true, gross: true, gosiEmployer: true } } } }),
      this.prisma.finalSettlement.findMany({ where: { status: 'PAID', paidAt: range }, select: { net: true, user: { select: { branchId: true } } } }),
      this.prisma.cashSession.findMany({ where: { businessDate: days, status: 'CLOSED' }, select: { branchId: true, difference: true } }),
      // Waived on a decision made in the period: a loss of the column whose booking it was.
      this.prisma.uncollectedDecision.findMany({ where: { status: 'DECIDED', waived: { gt: 0 }, decidedAt: range }, select: { waived: true, booking: { select: { source: true, branchId: true, marketerId: true } } } }),
    ]);

    // Booking counts, VAT and cash are each column's by the trips that left in the period. The trips' profit is not: it reaches
    // a column only through the postings made when each trip's account was closed (below).
    for (const booking of bookings) {
      const key = columnOf(booking);
      const f = of(key);
      const net = netBookingFigures(booking);
      const sold = booking.status === 'CANCELLED' ? net.held : halalas(booking.totalPrice);
      // The VAT priced into the booking, or what is inside the money kept from a cancelled one.
      f.vat += booking.status === 'CANCELLED' ? vatInside(net.held, vatRate) : halalas(booking.vatAmount) > 0 ? halalas(booking.vatAmount) : vatInside(sold, vatRate);
      f.collected += net.held;
      f.remaining += net.remaining;
      if (booking.status === 'CANCELLED') f.cancellations += 1;
      else {
        f.bookings += 1;
        f.passengers += booking._count.passengers;
      }
    }
    for (const row of waivers) of(columnOf(row.booking)).waived += halalas(row.waived);
    // Each closed trip's profit as posted to the columns when its account closed, and any adjustment since, in the month
    // it was posted: so a trip counts once, and a change after reopening counts only by its difference.
    for (const posting of postings) {
      const revenue = halalas(posting.revenue);
      const costs = halalas(posting.costs);
      if (posting.columnKey === SHARED_COLUMN) {
        // Nothing was sold on it: what it earned or cost is the company's, shared like the head office.
        pool += costs - revenue;
        continue;
      }
      const f = of(posting.columnKey);
      f.revenue += revenue;
      f.tripCosts += costs;
    }
    if (figures.has(HQ_KEY)) columns.set(HQ_KEY, { key: HQ_KEY, name: 'الإدارة العامة', kind: 'HQ', isActive: true });
    // «المسوّقون»: what marketers sold themselves (no branch), with their commission as its cost.
    if (figures.has(MARKETERS_COLUMN)) columns.set(MARKETERS_COLUMN, { key: MARKETERS_COLUMN, name: 'المسوّقون', kind: 'MARKETERS', isActive: true });

    const activeBranches = [...columns.values()].filter((column) => column.kind === 'BRANCH' && column.isActive);
    const charge = (branchId: string | null, line: keyof Figures, amount: number, everyBranch = false) => {
      if (branchId && columns.has(branchId)) of(branchId)[line] += amount;
      else if (everyBranch && activeBranches.length) {
        // Shared equally, with the halalas left over on the first branch so nothing is lost to rounding.
        const each = Math.floor(amount / activeBranches.length);
        activeBranches.forEach((column, index) => (of(column.key)[line] += each + (index === 0 ? amount - each * activeBranches.length : 0)));
      } else pool += amount;
    };
    for (const row of generals) {
      const toMarketers = !row.branchId && row.category === 'MARKETER_COMMISSION' && columns.has(MARKETERS_COLUMN);
      // A city box's expense (no branch, a city) is the city's, never the head office's: shared equally by its active branches.
      const cityBranches = !row.branchId && row.cityId ? activeBranches.filter((column) => column.cityId === row.cityId) : [];
      if (!toMarketers && cityBranches.length) {
        const amount = halalas(row.amount);
        const each = Math.floor(amount / cityBranches.length);
        cityBranches.forEach((column, index) => (of(column.key)[lineOf(row.category)] += each + (index === 0 ? amount - each * cityBranches.length : 0)));
        continue;
      }
      charge(toMarketers ? MARKETERS_COLUMN : row.branchId, lineOf(row.category), halalas(row.amount));
    }
    for (const row of custodies) charge(row.branchId, 'other', halalas(row.spentAmount ?? 0));
    for (const row of fixedRows) charge(row.branchId, lineOf(row.category), row.amount, row.allBranches);
    const branchByName = new Map(branches.map((branch) => [branch.name, branch.id]));
    for (const run of runs) for (const line of run.lines) charge((line.branchName && branchByName.get(line.branchName)) || null, 'salaries', halalas(line.gross) + halalas(line.gosiEmployer));
    for (const row of settlements) charge(row.user.branchId, 'salaries', halalas(row.net));
    for (const row of sessions) if (columns.has(row.branchId)) of(row.branchId).cashDifferences += halalas(row.difference ?? 0);

    // Head-office costs by each column's share of the revenue; with no revenue at all, equally across the branches.
    // A franchise city's branches carry none of them: the franchise pays its fees instead (city closing).
    const franchised = (key: string) => columns.get(key)?.cityKind === 'FRANCHISE';
    const earning = [...figures.entries()].filter(([key, f]) => columns.has(key) && !franchised(key) && f.revenue > 0);
    const revenueTotal = earning.reduce((sum, [, f]) => sum + f.revenue, 0);
    const sharers = revenueTotal > 0 ? earning.map(([key, f]) => ({ key, weight: f.revenue })) : activeBranches.filter((column) => !franchised(column.key)).map((column) => ({ key: column.key, weight: 1 }));
    const weightTotal = sharers.reduce((sum, row) => sum + row.weight, 0);
    let given = 0;
    sharers.forEach((row, index) => {
      const share = index === sharers.length - 1 ? pool - given : Math.round((pool * row.weight) / weightTotal);
      given += share;
      of(row.key).adminShare += share;
    });

    // Every active branch and the app show, even on a quiet month; an inactive branch or the head office only with figures.
    const shown = [...columns.values()].filter((column) => column.kind === 'APP' || (column.kind === 'BRANCH' && column.isActive) || figures.has(column.key));
    const order: Record<ColumnKind, number> = { BRANCH: 0, CITY: 0, APP: 1, MARKETERS: 2, HQ: 3 };
    shown.sort((a, b) => order[a.kind] - order[b.kind] || (figures.get(b.key)?.revenue ?? 0) - (figures.get(a.key)?.revenue ?? 0));
    const total = zero();
    for (const column of shown) {
      const f = of(column.key);
      for (const key of Object.keys(total) as (keyof Figures)[]) total[key] += f[key];
    }
    return { columns: shown, figures, total, trips: trips.items, unshared: shown.length === 0 ? pool : 0 };
  }

  /** The branch profit statement as rows by columns, in riyals. */
  private statement(data: Awaited<ReturnType<SettlementService['figures']>>) {
    const value = (f: Figures, key: keyof Figures | 'net') => (key === 'net' ? netOf(f) : f[key]);
    const rows = STATEMENT_ROWS.map((row) => ({
      key: row.key,
      label: row.label,
      emphasis: !!row.emphasis,
      values: Object.fromEntries(data.columns.map((column) => [column.key, sar(row.sign * value(data.figures.get(column.key) ?? zero(), row.key))])),
      total: sar(row.sign * value(data.total, row.key)),
    }))
      // A cost nobody had stays off the statement, except the lines every branch is expected to carry.
      .filter((row) => ['revenue', 'vat', 'tripCosts', 'rent', 'salaries', 'adminShare', 'net'].includes(row.key) || row.total !== 0);
    return { columns: data.columns.map(({ key, name, kind, cityId }) => ({ key, name, kind, cityId: cityId ?? null })), rows };
  }

  /** One branch's profit statement for a period, in riyals: the same rows and figures as the monthly settlement's column. */
  async branchProfit(branchId: string, from: string, to: string, hidden?: ReadonlySet<string>) {
    const data = await this.figures(from, to, hidden);
    const f = data.figures.get(branchId) ?? zero();
    const value = (key: keyof Figures | 'net') => (key === 'net' ? netOf(f) : f[key]);
    return {
      rows: STATEMENT_ROWS.map((row) => ({ key: row.key, label: row.label, emphasis: !!row.emphasis, amount: sar(row.sign * value(row.key)) })).filter(
        (row) => ['revenue', 'vat', 'tripCosts', 'rent', 'salaries', 'adminShare', 'net'].includes(row.key) || row.amount !== 0,
      ),
      revenue: sar(f.revenue),
      expenses: sar(expensesOf(f)),
      net: sar(netOf(f)),
      bookings: f.bookings,
      passengers: f.passengers,
      cancellations: f.cancellations,
      collected: sar(f.collected),
      remaining: sar(f.remaining),
    };
  }

  /** Where the period's money went, branch by branch: cash into drawers, cards straight to the bank, remitted, and still waiting. */
  private async cashFlow(columns: Column[], range: { gte: Date; lt: Date }, withWaiting: boolean, cityIds: string[] | null = null) {
    const hasMarketers = columns.some((column) => column.kind === 'MARKETERS');
    const [collections, online, remitted, marketerSettled, marketerHeld, waivers] = await Promise.all([
      this.prisma.bookingCollection.groupBy({ by: ['branchId', 'method'], where: { createdAt: range, carriedBookingId: null }, _sum: { amount: true } }),
      this.prisma.paymentTransaction.aggregate({ where: { type: 'CHARGE', status: 'SUCCEEDED', processedById: null, createdAt: range }, _sum: { amount: true } }),
      this.remittances.periodFigures(range),
      // Marketers' custody reaches the company by cash at a branch (that branch's cash), a bank transfer, or off their commission.
      this.prisma.marketerSettlement.groupBy({ by: ['kind', 'branchId'], where: { status: 'CONFIRMED', decidedAt: range }, _sum: { amount: true } }),
      hasMarketers && withWaiting ? marketersHeldTotal(this.prisma) : Promise.resolve(0),
      this.prisma.uncollectedDecision.groupBy({ by: ['branchId'], where: { status: 'DECIDED', decidedAt: range }, _sum: { waived: true } }),
    ]);
    const settledBy = (kind: string, branchId?: string) =>
      marketerSettled.filter((row) => row.kind === kind && (branchId === undefined || row.branchId === branchId)).reduce((sum, row) => sum + halalas(row._sum.amount ?? 0), 0);
    const waiting = new Map<string, number>();
    if (withWaiting) {
      for (const column of columns.filter((row) => row.kind === 'BRANCH')) {
        waiting.set(column.key, (await this.cash.unremittedSessions(this.prisma, column.key)).reduce((sum, row) => sum + row.net, 0));
      }
    }
    const branchCols = columns.filter((column) => column.kind !== 'HQ');
    const sumOf = (branchId: string, methods: string[]) =>
      collections.filter((row) => row.branchId === branchId && methods.includes(row.method)).reduce((sum, row) => sum + halalas(row._sum.amount ?? 0), 0);
    type Key = 'cash' | 'bank' | 'salaryDeduction' | 'waived' | 'remitted' | 'cityToOwner' | 'offset' | 'waiting';
    // What the city boxes passed on to the owner or the bank: a city's, not any branch's, so it is a total only.
    const cityToOwner = [...remitted.byCity.entries()].filter(([cityId]) => cityIds === null || (cityId && cityIds.includes(cityId))).reduce((sum, [, amount]) => sum + amount, 0);
    const cell = (column: Column, key: Key): number | null => {
      if (key === 'cityToOwner') return null;
      if (column.kind === 'APP') return key === 'bank' ? halalas(online._sum.amount ?? 0) : null;
      if (column.kind === 'MARKETERS') {
        if (key === 'bank') return settledBy('BANK_TRANSFER');
        if (key === 'offset') return settledBy('COMMISSION');
        if (key === 'waiting') return marketerHeld;
        return null;
      }
      if (key === 'offset') return null;
      // «غير محصّل بعد الرحلة»: closed by decision, never cash or bank.
      if (key === 'salaryDeduction') return sumOf(column.key, ['SALARY_DEDUCTION']);
      if (key === 'waived') return halalas(waivers.find((row) => row.branchId === column.key)?._sum.waived ?? 0);
      if (key === 'cash') return sumOf(column.key, ['CASH']) + settledBy('BRANCH_CASH', column.key);
      if (key === 'bank') return sumOf(column.key, ['NETWORK', 'TRANSFER']);
      if (key === 'remitted') return remitted.byBranch.get(column.key) ?? 0;
      return waiting.get(column.key) ?? 0;
    };
    const rows = (
      [
        { key: 'cash', label: 'النقد المحصّل في الصناديق' },
        { key: 'bank', label: 'شبكة ومدى وحوالات (يدخل البنك مباشرة)' },
        { key: 'salaryDeduction', label: `${SALARY_DEDUCTION_LABEL} (حجوزات لم تُحصَّل، ليس نقدًا)` },
        { key: 'waived', label: WAIVER_LABEL },
        { key: 'remitted', label: 'المورَّد من الفرع (للمدينة أو البنك)' },
        { key: 'cityToOwner', label: 'المورَّد من صندوق المدينة للمالك أو البنك' },
        ...(hasMarketers ? [{ key: 'offset', label: 'عهد المسوّقين المخصومة من عمولاتهم' }] : []),
        ...(withWaiting ? [{ key: 'waiting', label: 'نقد لم يُورَّد بعد (وعند المسوّقين: ما في عهدتهم الآن)', emphasis: true }] : []),
      ] as { key: Key; label: string; emphasis?: boolean }[]
    ).map((row) => {
      const values = Object.fromEntries(branchCols.map((column) => [column.key, cell(column, row.key)]));
      const uncolumned = row.key === 'cityToOwner';
      return {
        key: row.key,
        label: row.label,
        emphasis: !!row.emphasis,
        values: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value === null ? null : sar(value)])),
        total: sar(uncolumned ? cityToOwner : Object.values(values).reduce<number>((sum, value) => sum + (value ?? 0), 0)),
        ...(uncolumned && { uncolumned: true }),
      };
    })
      // The decision lines show only when a decision closed something in the period.
      .filter((row) => (row.key !== 'salaryDeduction' && row.key !== 'waived') || row.total !== 0);
    return {
      columns: branchCols.map(({ key, name, kind }) => ({ key, name, kind })),
      rows,
      pending: { count: remitted.pending.count, amount: sar(remitted.pending.amount) },
      pendingOwner: { count: remitted.pendingOwner.count, amount: sar(remitted.pendingOwner.amount) },
      pendingCity: { count: remitted.pendingCity.count, amount: sar(remitted.pendingCity.amount) },
      unexplained: remitted.unexplained,
    };
  }

  // ───────────────────────────── the monthly settlement ─────────────────────────────

  private async standing(month: string) {
    const closing = await this.prisma.accountClosing.findFirst({
      where: { voidedAt: null, kind: 'COMPREHENSIVE', period: 'MONTH', fromDate: new Date(`${month}-01T00:00:00Z`), toDate: new Date(`${lastDayOf(month)}T00:00:00Z`) },
      select: { id: true, number: true, createdAt: true, createdByName: true, note: true, report: true },
    });
    const approval = closing ? await this.prisma.monthSettlementApproval.findUnique({ where: { closingId: closing.id } }) : null;
    return { closing, approval };
  }

  /**
   * The columns an employee may see, narrowed to a city when one is asked for: every branch of their cities (or their own
   * branch, or the head office's column for one without a branch), or null for whoever sees every branch and asked for no city.
   */
  private async visibleScope(actor?: ScopedActor, cityId?: string | null): Promise<Scope> {
    const branchIds = await scopedBranchIds(this.prisma, actor, { cityId: cityId || undefined }, FINANCE_ALL_BRANCHES);
    if (branchIds === undefined) return null;
    let cityIds: string[] | null = cityId ? [cityId] : [];
    if (!cityId && actor) {
      // The cities' own transfers show to whoever sees every branch of them.
      const limit = await branchLimitOf(this.prisma, actor, FINANCE_ALL_BRANCHES);
      if (!limit.all && limit.scope === 'CITY') cityIds = limit.cityIds;
    }
    const name = cityId ? ((await this.prisma.city.findUnique({ where: { id: cityId }, select: { name: true } }))?.name ?? undefined) : undefined;
    return { keys: visibleColumnKeys(branchIds), branchIds: branchIds ?? [], cityIds, name: name && `فروع ${name}` };
  }

  async monthly(month = riyadhDate(new Date()).slice(0, 7), actor?: ScopedActor, cityId?: string | null) {
    const view = await this.monthlyView(month, await this.hiddenIn(`${month}-01`, lastDayOf(month), actor));
    const visible = await this.visibleScope(actor, cityId);
    if (!visible) return view;
    // Only the columns in reach, with the totals and headline figures worked out from them alone.
    const statement = limitColumns(view.statement as Parameters<typeof limitColumns>[0], visible.keys);
    const flow = view.cashFlow as Parameters<typeof limitColumns>[0] & Record<string, unknown>;
    const branchOrCity: Prisma.CashRemittanceWhereInput = {
      OR: [{ branchId: { in: visible.branchIds } }, ...(visible.cityIds?.length ? [{ branchId: null, cityId: { in: visible.cityIds } }] : [])],
    };
    const range = riyadhDaysRange(`${month}-01`, lastDayOf(month))!;
    const [pendingOwner, pendingCity, unexplained, cityToOwner] = visible.branchIds.length || visible.cityIds?.length
      ? await Promise.all([
          this.prisma.cashRemittance.aggregate({ where: { status: 'PENDING', kind: { in: TO_OWNER_KINDS }, ...branchOrCity }, _sum: { amount: true }, _count: true }),
          this.prisma.cashRemittance.aggregate({ where: { status: 'PENDING', kind: { in: CITY_KINDS }, OR: [...branchOrCity.OR!, { toBranchId: { in: visible.branchIds } }] }, _sum: { amount: true }, _count: true }),
          this.prisma.cashRemittance.count({ where: { status: { in: ['DIFFERENCE', 'REJECTED'] }, justifiedAt: null, ...branchOrCity } }),
          visible.cityIds?.length
            ? this.prisma.cashRemittance.aggregate({ where: { kind: { in: ['CITY_TO_OWNER', 'CITY_TO_BANK'] }, status: { in: ['PENDING', 'RECEIVED', 'MATCHED', 'DIFFERENCE', 'REJECTED'] }, cityId: { in: visible.cityIds }, createdAt: range }, _sum: { amount: true } })
            : null,
        ])
      : [null, null, 0, null];
    const count = (row: { _count: number; _sum: { amount: Prisma.Decimal | null } } | null) => ({ count: row?._count ?? 0, amount: sar(halalas(row?._sum.amount ?? 0)) });
    const limitedFlow = flow && limitColumns(flow, visible.keys);
    return {
      ...view,
      kpis: kpisOfColumn(view.kpis as { revenueNote: string }, statement, visible.name),
      statement,
      cashFlow: limitedFlow && {
        ...limitedFlow,
        // What the visible cities' boxes passed on to the owner (a frozen statement holds the company's total).
        rows: limitedFlow.rows.map((row) => (row.key === 'cityToOwner' ? { ...row, total: sar(halalas(cityToOwner?._sum.amount ?? 0)) } : row)),
        // The transfers waiting or unexplained: the branches' and cities' own (the head office remits nothing).
        pending: { count: count(pendingOwner).count + count(pendingCity).count, amount: sar(halalas(count(pendingOwner).amount) + halalas(count(pendingCity).amount)) },
        pendingOwner: count(pendingOwner),
        pendingCity: count(pendingCity),
        unexplained,
      },
    };
  }

  /** The journeys locked to someone that would show in a period: run in it, or with a profit posted in it. */
  private async hiddenIn(from: string, to: string, actor?: ScopedActor): Promise<Set<string>> {
    const hidden = await hiddenJourneyIds(this.prisma, actor);
    const range = hidden.size ? riyadhDaysRange(from, to) : null;
    if (!range) return new Set();
    const rows = await this.prisma.trip.findMany({ where: { id: { in: [...hidden] }, OR: [{ departureTime: range }, { profitPostings: { some: { postedAt: range } } }] }, select: { id: true } });
    return new Set(rows.map((row) => row.id));
  }

  private async monthlyView(month: string, hidden: ReadonlySet<string> = new Set()) {
    const today = riyadhDate(new Date());
    const from = `${month}-01`;
    const to = lastDayOf(month);
    const range = riyadhDaysRange(from, to)!;
    const ended = to < today;
    const due = `${addMonths(month, 1)}-${String(SETTLEMENT_DUE_DAY).padStart(2, '0')}`;
    const { closing, approval } = await this.standing(month);

    const saved = (closing?.report as { settlement?: Record<string, unknown> } | null)?.settlement;
    const data = await this.figures(from, to, hidden);
    const live = {
      kpis: this.kpis(data, month, today),
      statement: this.statement(data),
      cashFlow: await this.cashFlow(data.columns, range, true),
    };
    // What holds the month back is checked on every trip, whoever reads it; only the sums they see leave the locked ones out.
    const steps = await this.steps(month, hidden.size ? await this.figures(from, to) : data, today, hidden);
    const blocking = steps.filter((step) => step.state === 'todo');
    return {
      month,
      label: monthName(month),
      from,
      to: ended ? to : today,
      isCurrent: from <= today && today <= to,
      ended,
      dueDate: due,
      daysLeft: Math.max(0, Math.round((Date.parse(`${due}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY_MS)),
      state: approval ? 'LOCKED' : closing ? 'AWAITING_OWNER' : 'OPEN',
      closing: closing && { id: closing.id, number: closing.number, createdAt: closing.createdAt, createdByName: closing.createdByName, note: closing.note },
      ownerApproval: approval && { approvedByName: approval.approvedByName, approvedAt: approval.approvedAt },
      lockedTrips: hidden.size,
      // Once approved, the month reads as it was approved; the steps stay live so a later change still shows. The approved
      // totals hold the locked trips' profit, so whoever may not see them reads the month worked out without them.
      ...(saved && !hidden.size ? { kpis: saved.kpis, statement: saved.statement, cashFlow: saved.cashFlow, frozen: true } : { ...live, frozen: false }),
      steps,
      canApprove: ended && !closing && blocking.length === 0,
      blockers: blocking.map((step) => step.title),
      months: [addMonths(month, -1), month, addMonths(month, 1)].map((key) => ({ key, label: monthName(key) })),
    };
  }

  private kpis(data: Awaited<ReturnType<SettlementService['figures']>>, month: string, today: string) {
    const current = today.slice(0, 7) === month;
    return {
      revenue: sar(data.total.revenue),
      revenueNote: `${current ? `حتى ${dayName(today)}` : `شهر ${MONTHS_AR[Number(month.slice(5, 7)) - 1]}`} · كل الفروع`,
      expenses: sar(expensesOf(data.total)),
      expensesNote: 'الضريبة والتشغيلية والثابتة والرواتب',
      net: sar(netOf(data.total)),
      netNote: current ? 'الشهر لم يكتمل · الإيجار يُحسب كاملًا' : netOf(data.total) >= 0 ? 'ربح الشهر' : 'خسارة الشهر',
    };
  }

  /** The eight checks of the month. A "todo" step holds the approval back; a "review" step is shown but does not. */
  private async steps(month: string, data: Awaited<ReturnType<SettlementService['figures']>>, today: string, hidden: ReadonlySet<string> = new Set()): Promise<Step[]> {
    const from = `${month}-01`;
    const to = lastDayOf(month);
    const range = riyadhDaysRange(from, to)!;
    const days = { gte: new Date(`${from}T00:00:00Z`), lte: new Date(`${to}T00:00:00Z`) };
    const lastCountable = [to, riyadhDate(new Date(Date.now() - DAY_MS))].sort()[0];
    const branches = await this.prisma.branch.findMany({ where: { isActive: true }, select: { id: true, name: true } });

    const [sessions, lastClosed, openCustodies, lastSettled, run, staff, unprofiled, bankWaiting, remittanceWaiting, unremittedHere, fixedCount, online] = await Promise.all([
      this.prisma.cashSession.findMany({ where: { businessDate: days }, select: { branchId: true, status: true, businessDate: true } }),
      Promise.all(branches.map((branch) => this.prisma.cashSession.findFirst({ where: { branchId: branch.id, kind: 'MAIN', status: 'CLOSED', businessDate: { lte: days.lte } }, orderBy: { businessDate: 'desc' }, select: { businessDate: true, difference: true, closeNote: true } }).then((row) => ({ branch, row })))),
      this.prisma.custody.findMany({ where: { status: 'OPEN', issuedAt: { lt: range.lt } }, select: { number: true } }),
      this.prisma.custody.findFirst({ where: { status: 'SETTLED', settledAt: range }, orderBy: { settledAt: 'desc' }, select: { number: true } }),
      this.prisma.payrollRun.findUnique({ where: { month }, select: { status: true } }),
      this.prisma.user.count({ where: { role: 'STAFF' } }),
      this.prisma.user.count({ where: { role: 'STAFF', employeeProfile: null } }),
      this.prisma.cashRemittance.count({ where: { method: 'BANK_DEPOSIT', status: { in: ['PENDING', 'RECEIVED'] }, createdAt: { lt: range.lt } } }),
      this.prisma.cashRemittance.aggregate({ where: { status: 'PENDING', kind: { in: TO_OWNER_KINDS } }, _sum: { amount: true }, _count: true }),
      Promise.all(branches.map((branch) => this.cash.unremittedSessions(this.prisma, branch.id))).then((lists) => lists.flat().filter((row) => row.businessDate <= to)),
      this.prisma.fixedExpense.count({ where: { startDate: { lte: days.lte }, OR: [{ stoppedAt: null }, { stoppedAt: { gte: days.gte } }] } }),
      this.prisma.paymentTransaction.aggregate({ where: { type: 'CHARGE', status: 'SUCCEEDED', processedById: null, createdAt: range }, _sum: { amount: true } }),
    ]);
    const [unexplained, cityWaiting] = await Promise.all([
      this.prisma.cashRemittance.count({ where: { status: { in: ['DIFFERENCE', 'REJECTED'] }, justifiedAt: null } }),
      // Between the branches and their city boxes: sent, not counted and received yet.
      this.prisma.cashRemittance.aggregate({ where: { status: 'PENDING', kind: { in: CITY_KINDS }, createdAt: { lt: range.lt } }, _sum: { amount: true }, _count: true }),
    ]);
    const steps: Step[] = [];

    // 1. Drawers.
    const stale = sessions.filter((row) => row.status === 'OPEN' && riyadhDate(row.businessDate) < today);
    let missing = 0;
    if (from <= lastCountable) {
      for (const branch of branches) {
        const seen = new Set(sessions.filter((row) => row.branchId === branch.id).map((row) => row.businessDate.toISOString().slice(0, 10)));
        for (let day = from; day <= lastCountable; day = new Date(Date.parse(`${day}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10)) if (!seen.has(day)) missing += 1;
      }
    }
    const closings = lastClosed
      .filter((row) => row.row)
      .slice(0, 2)
      .map(({ branch, row }) => {
        const difference = halalas(row!.difference ?? 0);
        return `آخر إقفال ل${branch.name} ${dayName(row!.businessDate.toISOString().slice(0, 10))}${difference ? ` · الفرق ${difference > 0 ? '+' : '−'}${sar(Math.abs(difference))} ر.س${row!.closeNote ? ' بسبب مكتوب' : ''}` : ''}`;
      });
    steps.push({
      key: 'drawers',
      title: 'إقفال صناديق الفروع اليومية',
      detail: stale.length ? `${stale.length} صندوق من أيام سابقة ما زال مفتوحًا` : closings.join(' · ') || 'لم يُفتح صندوق في هذا الشهر',
      state: stale.length ? 'todo' : missing ? 'review' : 'done',
      badge: stale.length ? 'صندوق مفتوح' : missing ? `ناقص ${missing} ${missing > 10 ? 'يومًا' : 'أيام'}` : 'مكتمل',
      link: '/cash',
      linkLabel: 'فتح الصندوق والعهد',
    });

    // 2. Trips.
    const awaiting = data.trips.filter((trip) => trip.closing === 'AWAITING_CLOSE').length;
    const notRun = data.trips.filter((trip) => trip.closing === 'OPEN' && riyadhDate(new Date(trip.departureTime)) < today).length;
    steps.push({
      key: 'trips',
      title: 'الإغلاق المالي للرحلات المنفذة',
      detail: awaiting ? `${awaiting} رحلة منفذة بانتظار الإغلاق المالي، ولا يدخل ربحها في التصفية قبل الإغلاق` : notRun ? `${notRun} رحلة مضى موعدها ولم تُنفذ` : data.trips.length ? 'كل رحلات الشهر المنفذة مغلقة ماليًا' : 'لا توجد رحلات في هذا الشهر',
      state: awaiting || notRun ? 'todo' : 'done',
      badge: awaiting ? `${awaiting} رحلات` : notRun ? `${notRun} لم تُنفذ` : 'مكتمل',
      link: '/trip-accounts',
      linkLabel: 'فتح حساب الرحلات',
    });

    // 3. Custodies.
    steps.push({
      key: 'custodies',
      title: 'تسوية العُهد',
      detail: openCustodies.length
        ? `${openCustodies.length} عهدة مفتوحة: ${openCustodies.slice(0, 3).map((row) => custodyCodeOf(row.number)).join('، ')}`
        : `لا توجد عهد مفتوحة${lastSettled ? ` · ${custodyCodeOf(lastSettled.number)} مسوّاة` : ''}`,
      state: openCustodies.length ? 'todo' : 'done',
      badge: openCustodies.length ? `${openCustodies.length} مفتوحة` : 'مكتمل',
      link: '/cash',
      linkLabel: 'فتح العهد',
    });

    // 4. What customers still owe.
    const owing = data.trips.filter((trip) => !hidden.has(trip.id) && trip.remaining > 0 && riyadhDate(new Date(trip.departureTime)) < today);
    const owed = owing.reduce((sum, trip) => sum + halalas(trip.remaining), 0);
    steps.push({
      key: 'remaining',
      title: 'مراجعة المتبقي والتحصيل',
      detail: owed ? `${sar(owed)} ر.س متبقٍ على حجوزات ${owing.length} رحلة مضت` : 'لا متبقٍ على رحلات مضت',
      state: owed ? 'review' : 'done',
      badge: owed ? 'تحتاج قرار' : 'مكتمل',
      link: '/collections',
      linkLabel: 'فتح المتبقي',
    });

    // 5. Fixed expenses.
    steps.push({
      key: 'fixed',
      title: 'ترحيل المصاريف الثابتة',
      detail: fixedCount ? 'إيجارات المكاتب والكهرباء والاتصالات · تُرحَّل تلقائيًا يوم 1' : 'لم تُسجَّل مصاريف ثابتة ولا عقود إيجار بعد',
      state: fixedCount ? 'auto' : 'review',
      badge: fixedCount ? 'مُرحّلة تلقائيًا' : 'غير مسجلة',
      link: '/fixed-expenses',
      linkLabel: 'فتح المصاريف الثابتة',
    });

    // 6. Payroll.
    const payrollReady = run && run.status !== 'DRAFT';
    steps.push({
      key: 'payroll',
      title: 'اعتماد مسيّر الرواتب والعمولات',
      detail: !run
        ? 'لم يُنشأ مسيّر رواتب هذا الشهر'
        : run.status === 'DRAFT'
          ? 'مسيّر الشهر مسودة لم يُعتمد'
          : unprofiled
            ? `${unprofiled} من ${staff} موظفين بلا ملف وظيفي · لا يمكن احتساب رواتبهم`
            : run.status === 'PAID'
              ? 'المسيّر معتمد ومصروف'
              : 'المسيّر معتمد',
      state: !payrollReady ? 'todo' : unprofiled ? 'review' : 'done',
      badge: !run ? 'غير منشأ' : run.status === 'DRAFT' ? 'مسودة' : unprofiled ? 'ناقص' : 'مكتمل',
      link: '/hr/payroll',
      linkLabel: 'فتح الموارد البشرية',
    });

    // 7. Bank and gateway.
    const gatewayLive = this.remittances.gatewayLive();
    const appMoney = sar(halalas(online._sum.amount ?? 0));
    steps.push({
      key: 'bank',
      title: 'مطابقة البنك والبوابة',
      detail: bankWaiting
        ? `${bankWaiting} إيداع بنكي بانتظار المطابقة مع كشف البنك`
        : gatewayLive
          ? `طابق ${appMoney} ر.س من التطبيق مع كشف البنك`
          : `بوابة الدفع غير مربوطة · ${appMoney} ر.س من التطبيق «محاكاة»`,
      state: bankWaiting ? 'todo' : gatewayLive ? 'review' : 'na',
      badge: bankWaiting ? `${bankWaiting} للمطابقة` : gatewayLive ? 'راجِع' : 'غير مربوطة',
      link: bankWaiting ? '/remittances' : '/payments',
      linkLabel: bankWaiting ? 'فتح التوريدات' : 'فتح المدفوعات',
    });

    // 8. Cash to the owner.
    const waitingCash = unremittedHere.reduce((sum, row) => sum + row.net, 0);
    const parts = [
      remittanceWaiting._count ? `${remittanceWaiting._count} توريد بانتظار تأكيدك · ${sar(halalas(remittanceWaiting._sum.amount ?? 0))} ر.س` : null,
      cityWaiting._count ? `${cityWaiting._count} تحويل بين الفروع وصندوق المدينة لم يُستلم · ${sar(halalas(cityWaiting._sum.amount ?? 0))} ر.س` : null,
      waitingCash > 0 ? `${sar(waitingCash)} ر.س في صناديق مقفلة لم تُورَّد` : null,
      unexplained ? `${unexplained} فرق توريد لم يُبرَّر` : null,
    ].filter(Boolean);
    steps.push({
      key: 'remittances',
      title: 'توريد النقد للمالك وتأكيد الاستلام',
      detail: parts.join(' · ') || 'كل نقد الشهر مورَّد ومؤكد',
      state: parts.length ? 'todo' : 'done',
      badge: remittanceWaiting._count ? 'بانتظارك' : parts.length ? 'ناقص' : 'مكتمل',
      link: '/remittances',
      linkLabel: 'فتح التوريدات',
    });
    return steps;
  }

  /** The accountant approves the month: its comprehensive closing is saved with this statement, and the owner is asked to close it. */
  async approve(actor: CashActor, month: string, note?: string) {
    const view = await this.monthly(month);
    if (!view.ended) throw new ConflictException('لا تُعتمد تصفية شهر لم ينتهِ بعد');
    if (view.closing) throw new ConflictException('تصفية هذا الشهر معتمدة مسبقًا');
    if (view.blockers.length) throw new ConflictException(`لا يُقفل الشهر حتى تكتمل الخطوات: ${view.blockers.join('، ')}`);
    const settlement = { kpis: view.kpis, statement: view.statement, cashFlow: view.cashFlow, steps: view.steps };
    const saved = await this.closings.approve({ userId: actor.userId, name: actor.name }, { kind: 'COMPREHENSIVE', period: 'MONTH', month, note }, { settlement });
    await this.notifications.toStaff(this.prisma, 'MONTH_SETTLEMENT_AWAITING_OWNER', ['owner.confirm'], { senderName: actor.name ?? 'المحاسب', monthName: monthName(month) }, { exceptUserId: actor.userId });
    return saved;
  }

  /** The owner's final approval: the month is closed, and its statement is his to download. */
  async ownerApprove(actor: CashActor, month: string) {
    const { closing, approval } = await this.standing(month);
    if (!closing) throw new ConflictException('لم يعتمد المحاسب تصفية هذا الشهر بعد');
    if (approval) throw new ConflictException('أُقفل هذا الشهر مسبقًا');
    try {
      await this.prisma.monthSettlementApproval.create({ data: { closingId: closing.id, month, approvedById: actor.userId, approvedByName: actor.name ?? null } });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw new ConflictException('أُقفل هذا الشهر مسبقًا');
      throw err;
    }
    await this.notifications.toStaff(this.prisma, 'MONTH_SETTLEMENT_LOCKED', ['owner.confirm', 'closings.approve'], { senderName: actor.name ?? 'المالك', monthName: monthName(month) });
    return { success: true, closingId: closing.id };
  }

  // ───────────────────────────── branch performance ─────────────────────────────

  private periodOf(period: 'MONTH' | 'QUARTER' | 'YEAR', month: string) {
    const year = Number(month.slice(0, 4));
    if (period === 'YEAR') return { from: `${year}-01-01`, to: `${year}-12-31`, label: `سنة ${year}`, previous: `${year - 1}-${month.slice(5, 7)}`, lastYear: `${year - 1}-${month.slice(5, 7)}` };
    if (period === 'QUARTER') {
      const quarter = Math.ceil(Number(month.slice(5, 7)) / 3);
      const first = `${year}-${String((quarter - 1) * 3 + 1).padStart(2, '0')}`;
      return { from: `${first}-01`, to: lastDayOf(addMonths(first, 2)), label: `الربع ${QUARTERS_AR[quarter - 1]} ${year}`, previous: addMonths(first, -3), lastYear: addMonths(first, -12) };
    }
    return { from: `${month}-01`, to: lastDayOf(month), label: monthName(month), previous: addMonths(month, -1), lastYear: addMonths(month, -12) };
  }

  /** The figures cut down to the columns in reach, the totals worked out from them alone. */
  private restrict(data: Awaited<ReturnType<SettlementService['figures']>>, scope: Scope) {
    if (!scope) return data;
    const keys = new Set(scope.keys);
    const total = zero();
    for (const key of keys) {
      const f = data.figures.get(key);
      if (f) for (const line of Object.keys(total) as (keyof Figures)[]) total[line] += f[line];
    }
    return { ...data, columns: data.columns.filter((column) => keys.has(column.key)), total };
  }

  /** The branches added up by city (one column per city); the app, the marketers and the head office stay as they are. */
  private byCity(data: Awaited<ReturnType<SettlementService['figures']>>) {
    const columns: Column[] = [];
    const figures = new Map<string, Figures>();
    for (const column of data.columns) {
      const f = data.figures.get(column.key) ?? zero();
      if (column.kind !== 'BRANCH' || !column.cityId) {
        columns.push(column);
        figures.set(column.key, f);
        continue;
      }
      let sum = figures.get(column.cityId);
      if (!sum) {
        sum = zero();
        figures.set(column.cityId, sum);
        columns.push({ key: column.cityId, name: column.cityName ?? column.cityId, kind: 'CITY', isActive: true, cityId: column.cityId, cityName: column.cityName, cityKind: column.cityKind });
      }
      for (const line of Object.keys(sum) as (keyof Figures)[]) sum[line] += f[line];
    }
    return { ...data, columns, figures };
  }

  async performance(
    period: 'MONTH' | 'QUARTER' | 'YEAR' = 'MONTH',
    month = riyadhDate(new Date()).slice(0, 7),
    actor?: ScopedActor,
    options: { cityId?: string | null; groupBy?: 'branch' | 'city' } = {},
  ) {
    const visible = await this.visibleScope(actor, options.cityId);
    const shape = (data: Awaited<ReturnType<SettlementService['figures']>>) => {
      const limited = this.restrict(data, visible);
      return options.groupBy === 'city' ? this.byCity(limited) : limited;
    };
    const current = this.periodOf(period, month);
    const previous = this.periodOf(period, current.previous);
    const lastYear = this.periodOf(period, current.lastYear);
    const hidden = await hiddenJourneyIds(this.prisma, actor);
    const [lockedNow, now, before, yearAgo, closings] = await Promise.all([
      this.hiddenIn(current.from, current.to, actor),
      this.figures(current.from, current.to, hidden).then(shape),
      this.figures(previous.from, previous.to, hidden).then(shape),
      this.figures(lastYear.from, lastYear.to, hidden).then(shape),
      this.prisma.accountClosing.findMany({
        where: { voidedAt: null, kind: 'COMPREHENSIVE', period: 'MONTH', fromDate: { gte: new Date(`${current.from}T00:00:00Z`), lte: new Date(`${current.to}T00:00:00Z`) } },
        select: { fromDate: true },
      }),
    ]);
    const closedMonths = new Set(closings.map((row) => row.fromDate.toISOString().slice(0, 7)));
    const estimated = monthsFrom(current.from.slice(0, 7), current.to.slice(0, 7)).filter((key) => key <= riyadhDate(new Date()).slice(0, 7) && !closedMonths.has(key));
    const seats = await this.seatsOffered(now.trips);
    const percent = (part: number, whole: number) => (whole > 0 ? Math.round((part * 1000) / whole) / 10 : null);
    const rows = now.columns.map((column) => {
      const f = now.figures.get(column.key) ?? zero();
      const prior = before.figures.get(column.key);
      return {
        key: column.key,
        name: column.name,
        kind: column.kind,
        cityId: column.cityId ?? null,
        cityName: column.cityName ?? null,
        revenue: sar(f.revenue),
        bookings: f.bookings,
        occupancy: percent(f.passengers, seats),
        expenses: sar(expensesOf(f)),
        net: sar(netOf(f)),
        margin: percent(netOf(f), f.revenue),
        collectionRate: percent(f.collected, f.collected + f.remaining),
        cashDifferences: sar(f.cashDifferences),
        cancellations: f.cancellations,
        change: prior && prior.revenue > 0 ? percent(f.revenue - prior.revenue, prior.revenue) : null,
        isNew: !prior || prior.revenue === 0,
      };
    });
    // Already cut down to the columns in reach; the headline figures are theirs.
    const shownRows = rows;
    const [nowTotal, beforeTotal, yearAgoTotal] = [now.total, before.total, yearAgo.total];
    const top = shownRows.filter((row) => row.kind === 'BRANCH' || row.kind === 'CITY').sort((a, b) => b.revenue - a.revenue)[0];
    return {
      period,
      month,
      groupBy: options.groupBy ?? 'branch',
      cityId: options.cityId ?? null,
      label: current.label,
      previousLabel: previous.label,
      lastYearLabel: lastYear.label,
      kpis: {
        revenue: sar(nowTotal.revenue),
        expenses: sar(expensesOf(nowTotal)),
        net: sar(netOf(nowTotal)),
        topBranch: top && top.revenue > 0 ? top.name : null,
        revenueChange: percent(nowTotal.revenue - beforeTotal.revenue, beforeTotal.revenue),
        yearChange: percent(nowTotal.revenue - yearAgoTotal.revenue, yearAgoTotal.revenue),
      },
      rows: shownRows,
      lockedTrips: lockedNow.size,
      estimated: estimated.map((key) => ({ key, label: monthName(key) })),
    };
  }

  /** Seats the period's trips offered, both ways, for occupancy. */
  private async seatsOffered(trips: { legs: { id: string; tripStatus: string }[] }[]) {
    const ids = trips.flatMap((trip) => trip.legs.filter((leg) => leg.tripStatus !== 'CANCELLED').map((leg) => leg.id));
    if (!ids.length) return 0;
    const total = await this.prisma.trip.aggregate({ where: { id: { in: ids } }, _sum: { totalSeats: true } });
    return total._sum.totalSeats ?? 0;
  }

  // ───────────────────────────── the owner's phone ─────────────────────────────

  async ownerHome(actor: CashActor) {
    const month = riyadhDate(new Date()).slice(0, 7);
    const [summary, pending, statements, ownerDebt] = await Promise.all([
      this.remittances.summary(actor, month),
      this.prisma.cashRemittance.findMany({
        // What waits for the owner or the bank: the city boxes' transfers and older branch remittances (not branch ↔ city).
        where: { status: 'PENDING', kind: { in: TO_OWNER_KINDS } },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          number: true,
          serial: true,
          kind: true,
          cityId: true,
          method: true,
          amount: true,
          fromDate: true,
          toDate: true,
          note: true,
          createdByName: true,
          createdAt: true,
          branch: { select: { name: true } },
          attachments: { select: { id: true, fileName: true, mimeType: true } },
        },
      }),
      this.prisma.accountClosing.findMany({
        where: { voidedAt: null, kind: 'COMPREHENSIVE', period: 'MONTH' },
        orderBy: { fromDate: 'desc' },
        take: 3,
        select: { id: true, fromDate: true, createdByName: true },
      }),
      this.fixed.ownerDebt(),
    ]);
    const [approvals, cities] = await Promise.all([
      this.prisma.monthSettlementApproval.findMany({ where: { closingId: { in: statements.map((row) => row.id) } }, select: { closingId: true, approvedAt: true } }),
      this.prisma.city.findMany({ where: { id: { in: [...new Set(pending.map((row) => row.cityId).filter((id): id is string => !!id))] } }, select: { id: true, name: true } }),
    ]);
    const cityName = new Map(cities.map((city) => [city.id, city.name]));
    return {
      month,
      monthLabel: monthName(month),
      received: summary.received,
      unremitted: summary.unremitted,
      codeRequired: summary.codeRequired,
      ownerDebt,
      pending: pending.map((row) => ({
        id: row.id,
        code: row.serial ?? remittanceCode(row.number),
        serial: row.serial,
        kind: row.kind,
        kindLabel: TRANSFER_KIND_LABELS[row.kind],
        cityId: row.cityId,
        method: row.method,
        amount: Number(row.amount),
        branchName: row.branch?.name ?? (row.cityId && cityName.has(row.cityId) ? `صندوق ${cityName.get(row.cityId)}` : 'صندوق المدينة'),
        cityName: (row.cityId && cityName.get(row.cityId)) || null,
        fromDate: row.fromDate.toISOString().slice(0, 10),
        toDate: row.toDate.toISOString().slice(0, 10),
        note: row.note,
        createdByName: row.createdByName,
        createdAt: row.createdAt,
        attachments: row.attachments,
      })),
      statements: statements.map((row) => {
        const key = row.fromDate.toISOString().slice(0, 7);
        const approval = approvals.find((item) => item.closingId === row.id);
        return { closingId: row.id, month: key, label: monthName(key), createdByName: row.createdByName, ownerApproved: !!approval, ownerApprovedAt: approval?.approvedAt ?? null };
      }),
    };
  }

  /** The owner statement for printing: the saved one for an approved month, otherwise worked out now. */
  async ownerStatement(month: string) {
    const view = await this.monthly(month);
    if (!view) throw new NotFoundException('الشهر غير موجود');
    return view;
  }
}
