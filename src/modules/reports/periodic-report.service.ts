import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { BOOKING_TYPE_LABELS } from '../../common/booking-type-labels';
import { InvoiceLedgerService } from '../../common/services/invoice-ledger.service';
import { PrismaService } from '../../common/services/prisma.service';
import { branchLimitOf, FINANCE_ALL_BRANCHES, NO_BRANCH, ScopedActor, scopedBranchIds } from '../../common/utils/branch-scope.util';
import { halalas, netBookingFigures, paymentFigures } from '../../common/utils/payment.util';
import { formatRiyadhTime, riyadhDate, riyadhDaysRange } from '../../common/utils/time.util';
import { hiddenJourneyIds } from '../../common/utils/trip-account-lock.util';
import { CashService } from '../cash/cash.service';
import { OpexLine, opexLineOf } from '../closings/financial-indicators.service';
import { addMonths, FixedExpensesService } from '../closings/fixed-expenses.service';
import { APP_COLUMN, columnOf, HQ_COLUMN, MARKETERS_COLUMN, SHARED_COLUMN, shareOut, soldOf, TripAccountsService } from '../invoices/trip-accounts.service';
import {
  breakEvenOf,
  byDestination,
  byPrice,
  byTime,
  byTripType,
  byWeekday,
  change,
  costsOf,
  directivesOf,
  forecastOf,
  Group,
  isRealDay,
  lastYearPeriod,
  monthShare,
  netOf,
  nextPeriod,
  otherOf,
  Period,
  PeriodType,
  periodOf,
  percent,
  perTrip,
  previousPeriod,
  readTargets,
  ReportRow,
  seatsPerTrip,
  Summary,
  summaryOf,
  targetLines,
  Targets,
  trendOf,
  usualRent,
  vatInsideOf,
  WEEKDAYS,
  weekdayOf,
} from './periodic-report.util';

const sar = (value: number) => Math.round(value) / 100;
const sarOrNull = (value: number | null) => (value === null ? null : sar(value));
const SETTINGS_KEY = 'periodicReport';
/** How many of the warnings' trips are named before the rest are only counted. */
const NAMED = 8;
/** An hour's margin past midnight is not needed: a trip belongs to the Riyadh day it leaves on. */
const dayColumn = (day: string) => new Date(`${day}T00:00:00Z`);
const dayOf = (date: Date) => date.toISOString().slice(0, 10);
const listed = (items: string[]) => `${items.slice(0, NAMED).join('، ')}${items.length > NAMED ? ` و${items.length - NAMED} غيرها` : ''}`;
const HISTORY_COLUMN = 'HISTORY';

type Item = Awaited<ReturnType<TripAccountsService['list']>>['items'][number];

/**
 * Whose figures the report shows. The company and a city count whole trips (a city: those it owns). A branch counts its
 * share of each trip it sold on, revenue and costs by its part of the tickets, as closing a trip's account posts them.
 */
type View =
  | { kind: 'COMPANY'; name: string }
  | { kind: 'CITY'; name: string; cityIds: string[]; branchIds: string[] }
  | { kind: 'BRANCH'; name: string; branchId: string };

/** What a booking needs for its share, its takings and its balance; the same fields the trip account reads. */
const BOOKING_SELECT = {
  id: true,
  tripId: true,
  status: true,
  source: true,
  branchId: true,
  marketerId: true,
  totalPrice: true,
  compensation: { select: { amount: true } },
  refundAmount: true,
  externalRefunded: true,
  heldForCustomer: true,
  payment: { select: { amount: true, walletAmount: true, status: true } },
  collections: { select: { amount: true, method: true } },
  paymentTransactions: { where: { type: 'CHARGE' as const, status: 'SUCCEEDED' as const, processedById: null }, select: { amount: true } },
  cashMovements: { where: { type: 'BOOKING_REFUND' as const }, select: { amount: true } },
  _count: { select: { passengers: { where: { cancelled: false } } } },
  merge: { select: { money: true, sourceTripId: true, status: true } },
} satisfies Prisma.BookingSelect;
type BookingRow = Prisma.BookingGetPayload<{ select: typeof BOOKING_SELECT }>;

const METHOD_LABELS: Record<string, string> = {
  CASH: 'نقد', NETWORK: 'شبكة', TRANSFER: 'تحويل بنكي', ONLINE: 'دفع إلكتروني من التطبيق والموقع', WALLET: 'رصيد المحفظة', SALARY_DEDUCTION: 'خصم من راتب موظف', OTHER: 'أخرى',
};

type Loaded = {
  rows: ReportRow[];
  /** Each journey's figures split over the columns that sold it (branches, the app, the marketers, the head office). */
  splits: Map<string, ReportRow>[];
  /** Trips of the period still to run. */
  upcoming: { code: string; day: string; seats: number; revenue: number }[];
  /** Journeys cancelled with money kept or spent on them: outside the executed trips, shown apart. */
  cancelled: { count: number; netExVat: number };
  /** Of the rows, the journeys whose way back has not run: the financial indicators wait for it. */
  pendingNetExVat: number;
  locked: number;
  beforeStart: number;
  executedLegIds: string[];
  outboundIds: string[];
  methods: Map<string, number>;
  historyOutside: number;
};

@Injectable()
export class PeriodicReportService {
  constructor(
    private prisma: PrismaService,
    private accounts: TripAccountsService,
    private fixed: FixedExpensesService,
    private ledger: InvoiceLedgerService,
    private cash: CashService,
  ) {}

  // ───────────────────────────── settings ─────────────────────────────

  async settings() {
    const row = await this.prisma.setting.findUnique({ where: { key: SETTINGS_KEY } });
    let chosen: string | null = null;
    try {
      const parsed = row ? JSON.parse(row.value) : null;
      if (typeof parsed?.systemStart === 'string' && isRealDay(parsed.systemStart)) chosen = parsed.systemStart;
    } catch {
      // readTargets falls back to the defaults on the same row.
    }
    const first = chosen
      ? null
      : await this.prisma.trip.findFirst({ where: { executedAt: { not: null }, tripStatus: { in: ['PUBLISHED', 'COMPLETED'] } }, orderBy: { departureTime: 'asc' }, select: { departureTime: true } });
    return { targets: readTargets(row?.value), systemStart: chosen ?? (first ? riyadhDate(first.departureTime) : null), systemStartChosen: !!chosen };
  }

  async saveSettings({ systemStart, ...targets }: Targets & { systemStart?: string }) {
    const value = JSON.stringify({ ...targets, ...(systemStart && { systemStart }) });
    await this.prisma.setting.upsert({ where: { key: SETTINGS_KEY }, create: { key: SETTINGS_KEY, value }, update: { value } });
    return this.settings();
  }

  // ───────────────────────────── scope ─────────────────────────────

  /** The company for whoever sees every city; otherwise their cities, or their own branch, narrowed to what was asked for. */
  private async viewOf(actor: ScopedActor | undefined, cityId?: string, branchId?: string): Promise<View> {
    const limit = await branchLimitOf(this.prisma, actor, FINANCE_ALL_BRANCHES);
    // Checks that the named city or branch is in reach, and that the branch is one of the city's.
    const branchIds = (await scopedBranchIds(this.prisma, actor, { branchId, cityId }, FINANCE_ALL_BRANCHES)) ?? [];
    const ownBranch = branchId ?? (!limit.all && limit.scope === 'BRANCH' ? limit.branchIds[0] : undefined);
    if (!limit.all && limit.scope === 'BRANCH' && (!ownBranch || ownBranch === NO_BRANCH)) throw new ForbiddenException('لا فرع لك تُعرض أرقامه، والتقرير لكل الشركة يحتاج صلاحية مالية على مستوى «مدينته»');
    if (ownBranch) {
      const branch = await this.prisma.branch.findUnique({ where: { id: ownBranch }, select: { name: true } });
      return { kind: 'BRANCH', branchId: ownBranch, name: `فرع ${branch?.name ?? ''}`.trim() };
    }
    if (limit.all && !cityId) return { kind: 'COMPANY', name: 'كل الشركة' };
    const cityIds = cityId ? [cityId] : (limit.cityIds ?? []);
    const cities = await this.prisma.city.findMany({ where: { id: { in: cityIds } }, select: { name: true }, orderBy: { name: 'asc' } });
    return { kind: 'CITY', cityIds, branchIds, name: cities.map((city) => city.name).join(' و') };
  }

  /** The trips a view covers, as a query on the way there. */
  private tripsOf(view: View): Prisma.TripWhereInput {
    if (view.kind === 'COMPANY') return {};
    if (view.kind === 'CITY') return { ownerCityId: { in: view.cityIds } };
    const sold: Prisma.TripWhereInput = { bookings: { some: { branchId: view.branchId } } };
    return { OR: [sold, { reverseTrip: { is: sold } }] };
  }
  private historyOf(view: View): Prisma.PeriodicReportHistoryWhereInput {
    return view.kind === 'COMPANY' ? {} : view.kind === 'CITY' ? { cityId: { in: view.cityIds } } : { branchId: view.branchId };
  }

  // ───────────────────────────── reading a period ─────────────────────────────

  private async load(period: { from: string; to: string }, view: View, hidden: Set<string>, vatRate: number, systemStart: string | null): Promise<Loaded> {
    const [list, history, historyOutside] = await Promise.all([
      this.accounts.list({ view: 'month', date: period.from, from: period.from, to: period.to }),
      this.prisma.periodicReportHistory.findMany({
        where: { voidedAt: null, fromDate: { gte: dayColumn(period.from) }, toDate: { lte: dayColumn(period.to) }, ...this.historyOf(view) },
        orderBy: { fromDate: 'asc' },
      }),
      this.prisma.periodicReportHistory.count({
        where: {
          voidedAt: null, fromDate: { lte: dayColumn(period.to) }, toDate: { gte: dayColumn(period.from) }, ...this.historyOf(view),
          NOT: { fromDate: { gte: dayColumn(period.from) }, toDate: { lte: dayColumn(period.to) } },
        },
      }),
    ]);

    const legIds = list.items.flatMap((item) => item.legs.map((leg) => leg.id));
    const [trips, bookings] = legIds.length
      ? await Promise.all([
          this.prisma.trip.findMany({ where: { id: { in: legIds } }, select: { id: true, totalSeats: true, ownerCityId: true, executedAt: true, bookingType: true } }),
          this.prisma.booking.findMany({ where: { OR: [{ tripId: { in: legIds } }, { merge: { status: 'DONE', money: 'SOURCE', sourceTripId: { in: legIds } } }] }, select: BOOKING_SELECT }),
        ])
      : [[], []];
    const tripOf = new Map(trips.map((trip) => [trip.id, trip]));
    const bookingsOf = new Map<string, BookingRow[]>();
    for (const booking of bookings) {
      // دمج رحلتين with its money left on the original trip: the booking counts there, as the trip's account counts it.
      const tripId = booking.merge?.status === 'DONE' && booking.merge.money === 'SOURCE' ? booking.merge.sourceTripId : booking.tripId;
      bookingsOf.set(tripId, [...(bookingsOf.get(tripId) ?? []), booking]);
    }

    const loaded: Loaded = { rows: [], splits: [], upcoming: [], cancelled: { count: 0, netExVat: 0 }, pendingNetExVat: 0, locked: 0, beforeStart: 0, executedLegIds: [], outboundIds: [], methods: new Map(), historyOutside };
    for (const item of list.items) {
      const owner = tripOf.get(item.id)?.ownerCityId ?? null;
      if (view.kind === 'CITY' && !(owner && view.cityIds.includes(owner))) continue;
      const sales = item.legs.flatMap((leg) => bookingsOf.get(leg.id) ?? []);
      if (view.kind === 'BRANCH' && !sales.some((booking) => columnOf(booking) === view.branchId)) continue;
      if (hidden.has(item.id)) {
        loaded.locked += 1;
        continue;
      }
      const day = riyadhDate(item.departureTime);
      // What came before the first day on the system is entered by hand, so a stray early trip would count twice.
      if (systemStart && day < systemStart) {
        loaded.beforeStart += 1;
        continue;
      }
      const code = item.journeyCode ?? item.tripCode;
      const ran = (leg: Item['legs'][number]) => leg.tripStatus !== 'CANCELLED' && (leg.tripStatus === 'COMPLETED' || !!tripOf.get(leg.id)?.executedAt);
      const live = item.legs.filter((leg) => leg.tripStatus !== 'CANCELLED');
      const tickets = halalas(item.tickets);
      const revenue = halalas(item.revenue);
      const vat = vatInsideOf(tickets, vatRate);
      if (!live.length) {
        loaded.cancelled.count += 1;
        loaded.cancelled.netExVat += revenue - vat - halalas(item.expenses);
        continue;
      }
      // The way there decides: once it ran, the journey is earned and its bus and hotels are owed, even if its way back is days away.
      if (!ran(live[0])) {
        loaded.upcoming.push({ code, day, seats: item.passengers, revenue });
        continue;
      }

      const directions = live.length;
      const returnPending = live.some((leg) => !ran(leg));
      const misc = halalas(item.other);
      const row: ReportRow = {
        id: item.id, source: 'SYSTEM', kind: 'TRIP', code, from: day, to: day, time: formatRiyadhTime(item.departureTime),
        destination: item.destination,
        tripType: `${item.legs.length > 1 ? 'ذهاب وعودة' : 'ذهاب فقط'} · ${BOOKING_TYPE_LABELS[tripOf.get(item.id)?.bookingType ?? ''] ?? 'نقل فقط'}`,
        cityId: owner, trips: 1, losingTrips: 0,
        seatSum: item.passengers / directions,
        capacitySum: live.reduce((sum, leg) => sum + (tripOf.get(leg.id)?.totalSeats ?? 0), 0) / directions,
        revenue, vat, bus: halalas(item.bus), hotels: halalas(item.hotels), driver: halalas(item.driver), admin: halalas(item.admin), misc,
        collected: halalas(item.collected), remaining: halalas(item.remaining),
        rentMissing: item.rentMissing, unclosed: item.closing === 'AWAITING_CLOSE', returnPending,
      };
      row.losingTrips = netOf(row) < 0 ? 1 : 0;
      const split = this.splitRow(row, sales, directions);
      const shown = view.kind === 'BRANCH' ? split.get(view.branchId) : row;
      if (!shown) continue;
      loaded.rows.push(shown);
      loaded.splits.push(split);
      loaded.outboundIds.push(item.id);
      loaded.executedLegIds.push(...live.filter(ran).map((leg) => leg.id));
      if (returnPending) loaded.pendingNetExVat += netOf(shown) - shown.vat;
      for (const booking of sales) if (view.kind !== 'BRANCH' || columnOf(booking) === view.branchId) this.addTakings(loaded.methods, booking);
    }

    for (const entry of history) {
      const trips = entry.kind === 'TOTAL' ? entry.trips : 1;
      const revenue = halalas(entry.revenue);
      const remaining = halalas(entry.uncollected);
      const row: ReportRow = {
        id: entry.id, source: 'HISTORY', kind: entry.kind, code: entry.code ?? (entry.kind === 'TOTAL' ? `إجمالي ${trips} رحلة` : 'رحلة سابقة'),
        from: dayOf(entry.fromDate), to: dayOf(entry.toDate), time: entry.departureTime, destination: entry.destination, tripType: entry.tripType, cityId: entry.cityId,
        trips, losingTrips: entry.losingTrips, seatSum: Number(entry.seatsPerTrip) * trips, capacitySum: 0,
        revenue, vat: vatInsideOf(revenue, vatRate),
        bus: halalas(entry.busCost), hotels: halalas(entry.hotelCost), driver: halalas(entry.driverCost), admin: halalas(entry.adminCost), misc: halalas(entry.otherCost),
        collected: revenue - remaining, remaining, rentMissing: false, unclosed: false, returnPending: false,
      };
      if (entry.kind === 'TRIP') row.losingTrips = netOf(row) < 0 ? 1 : 0;
      loaded.rows.push(row);
      loaded.splits.push(new Map([[entry.branchId ?? HISTORY_COLUMN, row]]));
    }
    return loaded;
  }

  /**
   * One journey over the columns that sold it: its revenue and each of its costs by their part of the tickets, exactly as
   * closing its account posts them, so the columns add up to the journey to the halala. Seats and balances are each column's own.
   */
  private splitRow(row: ReportRow, sales: BookingRow[], directions: number) {
    const weights = new Map<string, number>();
    const own = new Map<string, { seats: number; collected: number; remaining: number }>();
    for (const booking of sales) {
      const key = columnOf(booking);
      // soldOf reads the fields of BOOKING_SELECT only; its parameter type names the account's wider row.
      const sold = soldOf(booking as unknown as Parameters<typeof soldOf>[0]);
      if (sold > 0) weights.set(key, (weights.get(key) ?? 0) + sold);
      const mine = own.get(key) ?? { seats: 0, collected: 0, remaining: 0 };
      const figures = netBookingFigures(booking);
      mine.collected += figures.held;
      mine.remaining += figures.remaining;
      if (booking.status !== 'CANCELLED') mine.seats += booking._count.passengers;
      own.set(key, mine);
    }
    if (!weights.size) weights.set(SHARED_COLUMN, 1);
    const parts = { revenue: shareOut(row.revenue, weights), vat: shareOut(row.vat, weights), bus: shareOut(row.bus, weights), hotels: shareOut(row.hotels, weights), driver: shareOut(row.driver, weights), admin: shareOut(row.admin, weights), misc: shareOut(row.misc, weights) };
    const split = new Map<string, ReportRow>();
    for (const key of weights.keys()) {
      const mine = own.get(key);
      const part: ReportRow = {
        ...row,
        ...(Object.fromEntries(Object.entries(parts).map(([field, shares]) => [field, shares.get(key) ?? 0])) as Pick<ReportRow, keyof typeof parts>),
        seatSum: (mine?.seats ?? 0) / directions, collected: mine?.collected ?? 0, remaining: mine?.remaining ?? 0,
      };
      part.losingTrips = netOf(part) < 0 ? 1 : 0;
      split.set(key, part);
    }
    return split;
  }

  /** How a booking was paid, before any refund. */
  private addTakings(methods: Map<string, number>, booking: BookingRow) {
    const add = (key: string, amount: number) => amount > 0 && methods.set(key, (methods.get(key) ?? 0) + amount);
    const paid = paymentFigures(booking.payment, booking.collections);
    let known = 0;
    for (const row of booking.collections) {
      // Below zero when an edit moved the payment to the booking that replaced this one, where it counts instead.
      methods.set(row.method, (methods.get(row.method) ?? 0) + halalas(row.amount));
      known += halalas(row.amount);
    }
    const online = booking.paymentTransactions.reduce((sum, row) => sum + halalas(row.amount), 0);
    add('ONLINE', online);
    add('WALLET', paid.wallet);
    // Marked paid without saying how.
    add('OTHER', paid.received - known - online);
  }

  // ───────────────────────────── the costs around the trips ─────────────────────────────

  /**
   * Rents, salaries and general expenses up to today. A month's fixed charge and payroll are spread over its days, so a
   * week carries its days' share and the parts of a month add up to it; an expense paid on a day counts on that day.
   */
  private async opexOf(from: string, to: string, view: View) {
    const lines: Record<OpexLine, number> = { rent: 0, salaries: 0, marketing: 0, services: 0, general: 0 };
    if (from > to) return { lines, total: 0, payrollMissing: [] as string[] };
    const months: string[] = [];
    for (let month = from.slice(0, 7); month <= to.slice(0, 7); month = addMonths(month, 1)) months.push(month);
    const days = { gte: dayColumn(from), lte: dayColumn(to) };
    const range = riyadhDaysRange(from, to)!;
    const branchIds = view.kind === 'BRANCH' ? [view.branchId] : view.kind === 'CITY' ? view.branchIds : null;
    const inBranches = branchIds ? { branchId: { in: branchIds } } : {};
    const [generals, custodies, fixedRows, runs, settlements, names] = await Promise.all([
      this.prisma.generalExpense.findMany({
        // One named on a trip is inside that trip's own costs.
        where: { voidedAt: null, status: 'APPROVED', tripId: null, spentOn: days, ...(branchIds && { OR: [inBranches, ...(view.kind === 'CITY' ? [{ branchId: null, cityId: { in: view.cityIds } }] : [])] }) },
        select: { category: true, amount: true },
      }),
      this.prisma.custody.findMany({ where: { tripId: null, status: 'SETTLED', settledAt: range, ...inBranches }, select: { spentAmount: true } }),
      this.fixed.monthsExpense(months),
      this.prisma.payrollRun.findMany({ where: { month: { in: months }, status: { not: 'DRAFT' } }, select: { month: true, lines: { select: { gross: true, gosiEmployer: true, branchName: true } } } }),
      this.prisma.finalSettlement.findMany({ where: { status: 'PAID', paidAt: range, ...(branchIds && { user: inBranches }) }, select: { net: true } }),
      branchIds ? this.prisma.branch.findMany({ where: { id: { in: branchIds } }, select: { name: true } }).then((rows) => new Set(rows.map((row) => row.name))) : null,
    ]);
    for (const row of generals) lines[opexLineOf(row.category)] += halalas(row.amount);
    for (const row of custodies) lines.general += halalas(row.spentAmount ?? 0);
    // Added up per month and line before spreading, so rounding happens once a month and the parts still meet the whole.
    const monthly = new Map<string, number>();
    const charge = (month: string, line: OpexLine, amount: number) => monthly.set(`${month}|${line}`, (monthly.get(`${month}|${line}`) ?? 0) + amount);
    for (const row of fixedRows) if (!branchIds || (row.branchId && branchIds.includes(row.branchId))) charge(row.month, opexLineOf(row.category), row.amount);
    for (const run of runs) for (const line of run.lines) if (!names || (line.branchName && names.has(line.branchName))) charge(run.month, 'salaries', halalas(line.gross) + halalas(line.gosiEmployer));
    for (const [key, amount] of monthly) {
      const [month, line] = key.split('|') as [string, OpexLine];
      lines[line] += monthShare(amount, month, from, to);
    }
    for (const row of settlements) lines.salaries += halalas(row.net);
    const paidMonths = new Set(runs.map((run) => run.month));
    return { lines, total: Object.values(lines).reduce((sum, value) => sum + value, 0), payrollMissing: months.filter((month) => !paidMonths.has(month)) };
  }

  /** The bus charters earned in the period, before VAT: in the financial indicators' revenue but not a trip's. */
  private async chartersOf(from: string, to: string, view: View) {
    if (view.kind === 'BRANCH') return 0;
    const rows = await this.prisma.busCharter.findMany({
      where: { ...(view.kind === 'CITY' && { branchId: { in: view.branchIds } }), OR: [{ status: 'CONFIRMED', endDate: { gte: dayColumn(from), lte: dayColumn(to) } }, { status: 'CANCELLED', cancelledAt: riyadhDaysRange(from, to)! }] },
      select: { status: true, cost: true, subtotal: true, invoice: { select: { subtotal: true, voidedAt: true } } },
    });
    return rows.reduce((sum, row) => sum + (row.status === 'CANCELLED' ? halalas(row.invoice && !row.invoice.voidedAt ? row.invoice.subtotal : 0) : halalas(row.subtotal) - halalas(row.cost)), 0);
  }

  /** The cash as it stands now, and what reached the owner and the bank during the period. */
  private async cashOf(from: string, to: string, view: View) {
    const range = riyadhDaysRange(from, to)!;
    const branches = await this.prisma.branch.findMany({ where: view.kind === 'COMPANY' ? {} : { id: { in: view.kind === 'BRANCH' ? [view.branchId] : view.branchIds } }, select: { id: true } });
    const ids = branches.map((branch) => branch.id);
    const sent: Prisma.CashRemittanceWhereInput = {
      kind: { in: ['BRANCH_TO_OWNER', 'BRANCH_TO_BANK', 'CITY_TO_OWNER', 'CITY_TO_BANK'] },
      ...(view.kind === 'BRANCH' && { branchId: view.branchId }),
      ...(view.kind === 'CITY' && { OR: [{ branchId: { in: ids } }, { branchId: null, cityId: { in: view.cityIds } }] }),
    };
    const [safes, cashierBoxes, cityBoxes, received, pending] = await Promise.all([
      Promise.all(ids.map((id) => this.cash.branchSafeBalance(this.prisma, id))),
      this.prisma.cashSession.findMany({ where: { kind: 'CASHIER', status: 'OPEN', branchId: { in: ids } }, select: { id: true, openingBalance: true } }).then((boxes) => Promise.all(boxes.map((box) => this.cash.balanceOf(this.prisma, box)))),
      view.kind === 'BRANCH' ? null : this.prisma.cityBoxEntry.aggregate({ where: { box: { level: 'CITY', ...(view.kind === 'CITY' && { cityId: { in: view.cityIds } }) } }, _sum: { delta: true } }),
      this.prisma.cashRemittance.groupBy({ by: ['method'], where: { AND: [sent, { status: { in: ['RECEIVED', 'MATCHED', 'DIFFERENCE'] }, confirmedAt: range }] }, _sum: { receivedAmount: true } }),
      this.prisma.cashRemittance.aggregate({ where: { AND: [sent, { status: 'PENDING' }] }, _sum: { amount: true } }),
    ]);
    const receivedBy = (method: string) => halalas(received.find((row) => row.method === method)?._sum.receivedAmount ?? 0);
    const branchBoxes = safes.reduce((sum, row) => sum + row.balance, 0) + cashierBoxes.reduce((sum, row) => sum + row.expected, 0);
    const cityBox = halalas(cityBoxes?._sum.delta ?? 0);
    return {
      branchBoxes: sar(branchBoxes),
      cityBoxes: view.kind === 'BRANCH' ? null : sar(cityBox),
      inBoxes: sar(branchBoxes + cityBox),
      toOwner: sar(receivedBy('CASH_HANDOVER')),
      toBank: sar(receivedBy('BANK_DEPOSIT')),
      pending: sar(halalas(pending._sum.amount ?? 0)),
    };
  }

  /** Bookings and trips cancelled, and the passengers who did not show up, over the period's trips. */
  private async lostOf(period: Period, view: View, hidden: Set<string>, loaded: Loaded) {
    const departed: Prisma.TripWhereInput = { departureTime: riyadhDaysRange(period.from, period.to)!, tripStatus: { not: 'DRAFT' }, reverseOfTripId: null, id: { notIn: [...hidden] } };
    const own = view.kind === 'BRANCH' ? { branchId: view.branchId } : {};
    const owned = view.kind === 'CITY' ? { ownerCityId: { in: view.cityIds } } : {};
    const onTrips: Prisma.BookingWhereInput = { ...own, trip: { ...departed, ...owned } };
    const live: Prisma.BookingWhereInput = { ...own, status: { not: 'CANCELLED' } };
    const legs = { ...live, tripId: { in: loaded.executedLegIds } };
    // Older round trips keep one ticket for both ways, whose way back is marked on it.
    const back = { ...live, tripId: { in: loaded.outboundIds }, trip: { reverseTrip: { is: { id: { in: loaded.executedLegIds } } } } };
    const [bookings, cancelled, byCustomer, cancelledTrips, showed, missed, backShowed, backMissed] = await Promise.all([
      this.prisma.booking.count({ where: onTrips }),
      this.prisma.booking.count({ where: { ...onTrips, status: 'CANCELLED' } }),
      this.prisma.booking.count({ where: { ...onTrips, status: 'CANCELLED', cancelRequestedAt: { not: null }, trip: { ...departed, ...owned, tripStatus: { in: ['PUBLISHED', 'COMPLETED'] } } } }),
      view.kind === 'BRANCH' ? null : this.prisma.trip.count({ where: { ...departed, ...owned, tripStatus: 'CANCELLED' } }),
      this.prisma.ticket.count({ where: { booking: legs, isBoarded: true, noShowAt: null } }),
      this.prisma.ticket.count({ where: { booking: legs, noShowAt: { not: null } } }),
      this.prisma.ticket.count({ where: { booking: back, returnBoardedAt: { not: null }, returnNoShowAt: null } }),
      this.prisma.ticket.count({ where: { booking: back, returnNoShowAt: { not: null } } }),
    ]);
    const noShows = missed + backMissed;
    const expected = showed + backShowed + noShows;
    return { bookings, cancelled, byCustomer, cancelRate: percent(cancelled, bookings), cancelledTrips, expected, noShows, noShowRate: percent(noShows, expected) };
  }

  // ───────────────────────────── the report ─────────────────────────────

  /** The last earlier period of the same kind that has figures, looking past the empty ones. */
  private async lastWithData(period: Period, view: View, hidden: Set<string>, vatRate: number, systemStart: string | null) {
    const previous = previousPeriod(period);
    const direct = await this.load(previous, view, hidden, vatRate, systemStart);
    if (direct.rows.length) return { period: previous, loaded: direct, substituted: false };
    const [trip, entry] = await Promise.all([
      this.prisma.trip.findFirst({
        where: { AND: [this.tripsOf(view)], reverseOfTripId: null, id: { notIn: [...hidden] }, tripStatus: { in: ['PUBLISHED', 'COMPLETED'] }, executedAt: { not: null }, departureTime: { lt: riyadhDaysRange(previous.from, previous.from)!.gte, ...(systemStart && { gte: riyadhDaysRange(systemStart, systemStart)!.gte }) } },
        orderBy: { departureTime: 'desc' },
        select: { departureTime: true },
      }),
      this.prisma.periodicReportHistory.findFirst({ where: { voidedAt: null, toDate: { lt: dayColumn(previous.from) }, ...this.historyOf(view), ...(period.type === 'WEEK' && { kind: 'TRIP' as const }) }, orderBy: { toDate: 'desc' }, select: { toDate: true } }),
    ]);
    const day = [trip && riyadhDate(trip.departureTime), entry && dayOf(entry.toDate)].filter((value): value is string => !!value).sort().pop();
    if (!day) return null;
    const earlier = periodOf(period.type, day);
    const loaded = await this.load(earlier, view, hidden, vatRate, systemStart);
    return loaded.rows.length ? { period: earlier, loaded, substituted: true } : null;
  }

  async report(type: PeriodType, day: string | undefined, actor?: ScopedActor, filter: { cityId?: string; branchId?: string } = {}) {
    const today = riyadhDate(new Date());
    const period = periodOf(type, day && isRealDay(day) ? day : today);
    const [view, hidden, vatRate, config] = await Promise.all([
      this.viewOf(actor, filter.cityId, filter.branchId),
      hiddenJourneyIds(this.prisma, actor),
      this.ledger.vatRate(this.prisma),
      this.settings(),
    ]);
    const { targets, systemStart } = config;
    const loaded = await this.load(period, view, hidden, vatRate, systemStart);
    const yearAgoPeriod = lastYearPeriod(period);
    // One after the other: a year of accounts is heavy, and three at once would hold the database for everyone else.
    const before = await this.lastWithData(period, view, hidden, vatRate, systemStart);
    const yearAgo = await this.load(yearAgoPeriod, view, hidden, vatRate, systemStart);

    const { rows } = loaded;
    const summary = summaryOf(rows);
    const through = period.to < today ? period.to : today;
    const [opex, charters, cash, lost, branches, cities] = await Promise.all([
      this.opexOf(period.from, through, view),
      this.chartersOf(period.from, period.to, view),
      this.cashOf(period.from, period.to, view),
      this.lostOf(period, view, hidden, loaded),
      view.kind === 'BRANCH' ? [] : this.branchComparison(loaded),
      view.kind === 'BRANCH' ? [] : this.cityComparison(rows),
    ]);

    const beforeSummary = before && summaryOf(before.loaded.rows);
    const yearAgoSummary = yearAgo.rows.length ? summaryOf(yearAgo.rows) : null;
    const trend = trendOf(rows, period);
    const breakEven = breakEvenOf(summary);
    const forecast = forecastOf(summary, loaded.upcoming.length, beforeSummary);
    const takings = [...loaded.methods].sort((a, b) => b[1] - a[1]);
    const taken = takings.reduce((sum, [, amount]) => sum + amount, 0);
    const historyRows = rows.filter((row) => row.source === 'HISTORY');
    const systemNetExVat = summary.netExVat - historyRows.reduce((sum, row) => sum + netOf(row) - row.vat, 0);
    const next = nextPeriod(period);

    return {
      type,
      period,
      previous: { date: previousPeriod(period).from, label: previousPeriod(period).label },
      next: next.from <= today ? { date: next.from, label: next.label } : null,
      view: { kind: view.kind, name: view.name },
      vatRate,
      running: period.to >= today,
      /** The last day whose trips are in the figures. */
      through: rows.length ? rows.reduce((last, row) => (row.to > last ? row.to : last), rows[0].to) : null,
      targets,
      summary: this.out(summary),
      comparison: {
        previous: before && beforeSummary && { label: before.period.label, substituted: before.substituted, summary: this.out(beforeSummary), changes: this.changes(summary, beforeSummary) },
        lastYear: { label: yearAgoPeriod.label, summary: yearAgoSummary && this.out(yearAgoSummary), changes: yearAgoSummary && this.changes(summary, yearAgoSummary) },
      },
      trend: {
        unit: type === 'WEEK' ? 'DAY' : type === 'MONTH' ? 'WEEK' : 'MONTH',
        parts: trend.parts.map((part) => ({ ...part.bucket, ...this.out(part.summary) })),
        unallocated: trend.unallocated && this.out(trend.unallocated),
      },
      analysis: { destination: this.groups(byDestination(rows)), tripType: this.groups(byTripType(rows)), weekday: this.groups(byWeekday(rows)), time: this.groups(byTime(rows)), price: this.groups(byPrice(rows)) },
      costs: ([['bus', 'إيجار الباصات'], ['hotels', 'الفنادق'], ['driver', 'السائقون'], ['admin', 'مصاريف إدارية'], ['misc', 'مصاريف أخرى']] as const).map(([key, label]) => ({
        key, label, amount: sar(summary[key]), share: percent(summary[key], summary.costs) ?? 0, perTrip: sarOrNull(perTrip(summary[key], summary.trips)),
      })),
      collection: {
        methods: takings.map(([key, amount]) => ({ key, label: METHOD_LABELS[key] ?? key, amount: sar(amount), share: percent(amount, taken) ?? 0 })),
        collected: sar(summary.collected),
        remaining: sar(summary.remaining),
        rate: percent(summary.collected, summary.collected + summary.remaining),
      },
      highOther: rows.filter((row) => row.kind === 'TRIP' && otherOf(row) > targets.highOtherPerTrip * 100).sort((a, b) => otherOf(b) - otherOf(a)).map((row) => this.tripOut(row)),
      directives: directivesOf(rows, targets),
      targetLines: targetLines(summary, targets),
      breakEven: { ...breakEven, cost: sarOrNull(breakEven.cost), seatRevenue: sarOrNull(breakEven.seatRevenue) },
      trueNet: {
        trips: sar(summary.net),
        opex: { rent: sar(opex.lines.rent), salaries: sar(opex.lines.salaries), marketing: sar(opex.lines.marketing), services: sar(opex.lines.services), general: sar(opex.lines.general), total: sar(opex.total) },
        net: sar(summary.net - opex.total),
        vat: sar(summary.vat),
        netExVat: sar(summary.netExVat - opex.total),
      },
      // How the net after VAT meets the gross profit of «المؤشرات المالية», which waits for the way back and adds the charters.
      reconciliation: view.kind === 'BRANCH' || loaded.locked || loaded.beforeStart ? null : {
        netExVat: sar(summary.netExVat),
        history: sar(summary.netExVat - systemNetExVat),
        pendingReturn: sar(loaded.pendingNetExVat),
        cancelledTrips: sar(loaded.cancelled.netExVat),
        charters: sar(charters),
        grossProfit: sar(systemNetExVat - loaded.pendingNetExVat + loaded.cancelled.netExVat + charters),
      },
      cash: { ...cash, uncollected: sar(summary.remaining) },
      completeness: await this.completeness({ period, today, loaded, before, view, opex, systemStart, trend }),
      branches,
      cities,
      forecast: forecast && { ...forecast, revenue: sar(forecast.revenue), costs: sar(forecast.costs), net: sar(forecast.net), booked: sar(loaded.upcoming.reduce((sum, row) => sum + row.revenue, 0)) },
      lost: { ...lost, cancelledTripsNet: sar(loaded.cancelled.netExVat) },
      trips: [...rows].sort((a, b) => (a.from === b.from ? (a.time ?? '').localeCompare(b.time ?? '') : a.from < b.from ? -1 : 1)).map((row) => this.tripOut(row)),
    };
  }

  /** What is missing from the figures, so a net that looks high is read as it should be. */
  private async completeness({ period, today, loaded, before, view, opex, systemStart, trend }: {
    period: Period; today: string; loaded: Loaded; before: Awaited<ReturnType<PeriodicReportService['lastWithData']>>; view: View;
    opex: { payrollMissing: string[] }; systemStart: string | null; trend: ReturnType<typeof trendOf>;
  }) {
    const { rows } = loaded;
    const notes: { key: string; tone: 'warn' | 'info'; text: string }[] = [];
    const warn = (key: string, text: string) => notes.push({ key, tone: 'warn', text });
    const info = (key: string, text: string) => notes.push({ key, tone: 'info', text });

    const missing = rows.filter((row) => row.rentMissing);
    // Nothing similar in this period or the one compared with leaves the usual rent unknown, which is better than guessing.
    const known = [...rows, ...(before?.loaded.rows ?? [])];
    for (const row of missing.slice(0, NAMED)) {
      const usual = view.kind === 'BRANCH' ? null : usualRent(known, row);
      warn('rent', `الرحلة ${row.code}: إيجار الباص غير مسجل، فالصافي الظاهر أعلى من الفعلي.${usual ? ` إيجار الباص لرحلات ${row.destination} يوم ${WEEKDAYS[weekdayOf(row.from)]} ${(usual / 100).toLocaleString('en-US')} ريال غالبًا.` : ''}`);
    }
    if (missing.length > NAMED) warn('rent', `و${missing.length - NAMED} رحلات أخرى إيجار باصها غير مسجل.`);
    if (loaded.locked) warn('locked', `${loaded.locked} من رحلات الفترة حسابها مقفل برقم سري لا يفتح لك، فهي خارج كل الأرقام.`);
    const pending = rows.filter((row) => row.returnPending);
    if (pending.length) info('return', `محسوبة بذهابها ولم تكتمل عودتها بعد: ${listed(pending.map((row) => row.code))}.`);
    const overdue = loaded.upcoming.filter((row) => row.day < today);
    const coming = loaded.upcoming.filter((row) => row.day >= today);
    if (coming.length) info('upcoming', `${coming.length} رحلة في الفترة لم تُنفذ بعد (${listed(coming.map((row) => row.code))})، ولا تدخل في أي رقم حتى تنطلق.`);
    if (overdue.length) warn('overdue', `رحلات مضى موعدها ولم تُسجَّل منفذة، فليست في الأرقام: ${listed(overdue.map((row) => row.code))}.`);
    const unclosed = rows.filter((row) => row.unclosed);
    if (unclosed.length) warn('unclosed', `${unclosed.length} رحلة منفذة لم يُغلق حسابها، وقد تتغير تكاليفها: ${listed(unclosed.map((row) => row.code))}.`);
    const empty = trend.parts.filter((part) => part.bucket.to < today && part.summary.trips === 0);
    if (rows.length && empty.length && period.type !== 'WEEK') warn('empty', `لا بيانات في: ${listed(empty.map((part) => (period.type === 'MONTH' ? `أسبوع ${part.bucket.label}` : part.bucket.label)))}.`);
    if (!rows.length && period.from <= today) warn('noData', systemStart && period.to < systemStart ? 'هذه الفترة قبل بداية العمل على النظام، ولم تُدخل بياناتها.' : 'لا رحلات منفذة في هذه الفترة.');
    const typed = rows.filter((row) => row.source === 'HISTORY');
    if (typed.length) info('history', `منها ${typed.reduce((sum, row) => sum + row.trips, 0)} رحلة مُدخلة يدويًا من قبل النظام، ومعلَّمة في التفصيل.`);
    if (loaded.historyOutside) warn('historyOutside', 'أُدخل لهذه الأيام إجمالي أطول من الفترة، ولا يمكن تقسيمه، فلا يظهر إلا في تقرير الشهر أو ما فوقه.');
    if (loaded.beforeStart) warn('beforeStart', `${loaded.beforeStart} رحلة مسجلة قبل بداية العمل على النظام (${systemStart}) لا تدخل، لأن ما قبلها يُدخل يدويًا.`);
    if (before?.substituted) info('substituted', `المقارنة مع ${before.period.label} لأن بيانات ${previousPeriod(period).label} غير متوفرة.`);
    if (!before && rows.length) info('noPrevious', 'لا فترة سابقة لها بيانات للمقارنة.');
    // The month being worked is paid at its end, so only the finished ones are missing their payroll.
    const unpaid = opex.payrollMissing.filter((month) => month < today.slice(0, 7) && (!systemStart || month >= systemStart.slice(0, 7)));
    if (unpaid.length) warn('payroll', `رواتب ${unpaid.map((month) => periodOf('MONTH', `${month}-01`).label).join('، ')} غير معتمدة، فصافي الربح الفعلي أعلى من الحقيقة.`);
    return notes;
  }

  /** Each column's part of the period's trips. The columns add up to the report; a trip several of them sold counts in each. */
  private async branchComparison(loaded: Loaded) {
    const columns = new Map<string, ReportRow[]>();
    for (const split of loaded.splits) for (const [key, row] of split) columns.set(key, [...(columns.get(key) ?? []), row]);
    const names = new Map((await this.prisma.branch.findMany({ where: { id: { in: [...columns.keys()] } }, select: { id: true, name: true } })).map((branch) => [branch.id, branch.name]));
    const fixedNames: Record<string, string> = { [APP_COLUMN]: 'التطبيق', [MARKETERS_COLUMN]: 'المسوّقون', [HQ_COLUMN]: 'الإدارة العامة', [SHARED_COLUMN]: 'رحلات لم يُبع منها شيء', [HISTORY_COLUMN]: 'إدخال يدوي بلا فرع' };
    return this.groups([...columns].map(([key, rows]) => ({ key, label: names.get(key) ?? fixedNames[key] ?? 'فرع', summary: summaryOf(rows) })).sort((a, b) => b.summary.net - a.summary.net));
  }

  private async cityComparison(rows: ReportRow[]) {
    const cities = new Map<string, ReportRow[]>();
    for (const row of rows) cities.set(row.cityId ?? '', [...(cities.get(row.cityId ?? '') ?? []), row]);
    const names = new Map((await this.prisma.city.findMany({ where: { id: { in: [...cities.keys()] } }, select: { id: true, name: true } })).map((city) => [city.id, city.name]));
    return this.groups([...cities].map(([key, own]) => ({ key, label: names.get(key) ?? 'بلا مدينة', summary: summaryOf(own) })).sort((a, b) => b.summary.net - a.summary.net));
  }

  // ───────────────────────────── halalas to riyals ─────────────────────────────

  private out(summary: Summary) {
    return {
      trips: summary.trips,
      revenue: sar(summary.revenue),
      costs: sar(summary.costs),
      net: sar(summary.net),
      vat: sar(summary.vat),
      netExVat: sar(summary.netExVat),
      margin: percent(summary.net, summary.revenue),
      profitPerTrip: sarOrNull(perTrip(summary.net, summary.trips)),
      seatsPerTrip: seatsPerTrip(summary),
      occupancy: summary.capacitySum > 0 ? percent(summary.seatSum, summary.capacitySum) : null,
      losing: summary.losing,
      losingPercent: percent(summary.losing, summary.trips),
      other: sar(summary.other),
      otherPerTrip: sarOrNull(perTrip(summary.other, summary.trips)),
      collected: sar(summary.collected),
      remaining: sar(summary.remaining),
    };
  }
  private changes(now: Summary, before: Summary) {
    return {
      net: change(now.net, before.net),
      revenue: change(now.revenue, before.revenue),
      costs: change(now.costs, before.costs),
      trips: change(now.trips, before.trips),
    };
  }
  private groups(rows: Group[]) {
    return rows.map((row) => ({ key: row.key, label: row.label, ...this.out(row.summary) }));
  }
  private tripOut(row: ReportRow) {
    return {
      id: row.id,
      code: row.code,
      manual: row.source === 'HISTORY',
      total: row.kind === 'TOTAL',
      trips: row.trips,
      date: row.from,
      to: row.to,
      time: row.time,
      destination: row.destination,
      tripType: row.tripType,
      seats: Math.round((row.seatSum / row.trips) * 10) / 10,
      revenue: sar(row.revenue),
      bus: sar(row.bus),
      hotels: sar(row.hotels),
      other: sar(otherOf(row)),
      costs: sar(costsOf(row)),
      net: sar(netOf(row)),
      margin: percent(netOf(row), row.revenue),
      remaining: sar(row.remaining),
      rentMissing: row.rentMissing,
      unclosed: row.unclosed,
      returnPending: row.returnPending,
    };
  }

  // ───────────────────────────── reports issued at a period's end ─────────────────────────────

  /**
   * Whether the issued figures may be shown: they are the whole company's with every trip in them, so only whoever sees
   * every city may read them, and not over a trip locked to them.
   */
  private async mayReadIssues(actor: ScopedActor) {
    const limit = await branchLimitOf(this.prisma, actor, FINANCE_ALL_BRANCHES);
    if (!limit.all) return () => false;
    const hidden = await hiddenJourneyIds(this.prisma, actor);
    if (!hidden.size) return () => true;
    const days = (await this.prisma.trip.findMany({ where: { id: { in: [...hidden] } }, select: { departureTime: true } })).map((trip) => riyadhDate(trip.departureTime));
    return (issue: { fromDate: Date; toDate: Date }) => !days.some((day) => day >= dayOf(issue.fromDate) && day <= dayOf(issue.toDate));
  }

  async issues(actor: ScopedActor) {
    const [mayRead, rows] = await Promise.all([
      this.mayReadIssues(actor),
      this.prisma.periodicReportIssue.findMany({ where: { trips: { gt: 0 } }, orderBy: [{ issuedAt: 'desc' }, { fromDate: 'desc' }], take: 40, select: { id: true, type: true, fromDate: true, toDate: true, label: true, trips: true, revenue: true, costs: true, net: true, issuedAt: true } }),
    ]);
    return rows.map(({ trips, revenue, costs, net, fromDate, toDate, ...row }) => ({
      ...row,
      from: dayOf(fromDate),
      to: dayOf(toDate),
      figures: mayRead({ fromDate, toDate }) ? { trips, revenue: Number(revenue), costs: Number(costs), net: Number(net) } : null,
    }));
  }

  /** The report as it was issued, unchanged by what was corrected since. */
  async issue(actor: ScopedActor, id: string) {
    const row = await this.prisma.periodicReportIssue.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('التقرير غير موجود');
    if (!(await this.mayReadIssues(actor))(row)) throw new ForbiddenException('النسخة الصادرة لكل الشركة، ولا تُعرض إلا لمن يرى كل رحلاتها. افتح التقرير المباشر بدلًا منها');
    return { issuedAt: row.issuedAt, report: row.data };
  }
}
