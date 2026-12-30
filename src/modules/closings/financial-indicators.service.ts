import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { hiddenJourneyIds } from '../../common/utils/trip-account-lock.util';
import { GeneralExpenseCategory, Prisma } from '@prisma/client';
import { InvoiceLedgerService } from '../../common/services/invoice-ledger.service';
import { PrismaService } from '../../common/services/prisma.service';
import { branchLimitOf, FINANCE_ALL_BRANCHES, ScopedActor, scopedBranchIds } from '../../common/utils/branch-scope.util';
import { halalas } from '../../common/utils/payment.util';
import { riyadhDate, riyadhDaysRange } from '../../common/utils/time.util';
import { TripAccountsService } from '../invoices/trip-accounts.service';
import { roomLineCost } from '../bus-charters/charter-rooms.util';
import { addMonths, FixedExpensesService } from './fixed-expenses.service';

const DAY_MS = 86_400_000;
const sar = (value: number) => Math.round(value) / 100;
const shiftDay = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
const monthsFrom = (first: string, last: string) => {
  const months: string[] = [];
  for (let month = first; month <= last; month = addMonths(month, 1)) months.push(month);
  return months;
};

/** Which OPEX line an office expense belongs to, as the client's design groups them. */
export type OpexLine = 'rent' | 'salaries' | 'marketing' | 'services' | 'general';
export const opexLineOf = (category: GeneralExpenseCategory): OpexLine =>
  category === 'OFFICE_RENT'
    ? 'rent'
    : category === 'MARKETING' || category === 'MARKETER_COMMISSION'
      ? 'marketing'
      : category === 'UTILITIES' || category === 'TELECOM'
        ? 'services'
        : 'general';

type Journey = Awaited<ReturnType<TripAccountsService['list']>>['items'][number];

/** Tickets carry the VAT; other income on a trip does not. Everything here is in halalas, before VAT. */
function journeyMoney(journey: Journey, vatRate: number) {
  const tickets = halalas(journey.tickets);
  const net = Math.round((tickets * 100) / (100 + vatRate));
  return {
    sales: tickets,
    vat: tickets - net,
    revenue: net + halalas(journey.otherIncome),
    bus: halalas(journey.bus),
    hotels: halalas(journey.hotels),
    driver: halalas(journey.driver),
    admin: halalas(journey.admin),
    other: halalas(journey.other),
    costs: halalas(journey.expenses),
    collected: halalas(journey.collected),
    remaining: halalas(journey.remaining),
    passengers: journey.passengers,
  };
}

/**
 * The financial indicators report (المؤشرات المالية), as the client's design lays it out: the income statement, the
 * operating ratios and break-even. A period's revenue and its cost of service come from the trips that left in it and
 * are over (executed, completed or cancelled), read live from their accounts; operating expenses are the office's
 * expenses, the fixed expenses' monthly shares and the approved payroll of the same period.
 */
@Injectable()
export class FinancialIndicatorsService {
  constructor(
    private prisma: PrismaService,
    private accounts: TripAccountsService,
    private fixed: FixedExpensesService,
    private ledger: InvoiceLedgerService,
  ) {}

  /**
   * The cities the report is narrowed to: none (the whole company) for whoever sees every city and asked for none; the
   * asked city; or, for an employee held to some cities with every branch of them, those cities. It cannot be split by a
   * single branch, so an employee held to one branch is refused.
   */
  private async scope(actor: ScopedActor | undefined, cityId?: string | null): Promise<{ cityIds: string[]; branchIds: string[] } | null> {
    if (cityId) {
      // A city's figures (its trips, every branch of it) need a finance permission «مدينته» (2026-12-13).
      const held = await branchLimitOf(this.prisma, actor, FINANCE_ALL_BRANCHES);
      if (!held.all && held.scope !== 'CITY') throw new ForbiddenException('هذا التقرير لكل الشركة أو المدينة ويحتاج صلاحية مالية على مستوى «مدينته»');
      const branchIds = await scopedBranchIds(this.prisma, actor, { cityId }, FINANCE_ALL_BRANCHES);
      return { cityIds: [cityId], branchIds: branchIds ?? [] };
    }
    const limit = await branchLimitOf(this.prisma, actor, FINANCE_ALL_BRANCHES);
    if (limit.all) return null;
    // A finance permission «مدينته» reaches every branch of their cities.
    if (!limit.cityIds.length || limit.scope !== 'CITY') {
      throw new ForbiddenException('هذا التقرير لكل الشركة أو المدينة ويحتاج صلاحية مالية على مستوى «مدينته»');
    }
    return { cityIds: limit.cityIds, branchIds: limit.branchIds };
  }

  async report(from: string, to: string, actor?: ScopedActor, cityId?: string | null) {
    // The whole company's figures, or a city's (its own trips, its branches' and box's expenses).
    const scope = await this.scope(actor, cityId);
    if (from > to) [from, to] = [to, from];
    const range = riyadhDaysRange(from, to);
    if (!range) throw new BadRequestException('التاريخ غير صحيح');
    const days = { gte: new Date(`${from}T00:00:00Z`), lte: new Date(`${to}T00:00:00Z`) };
    const length = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;
    const previous = { from: shiftDay(from, -length), to: shiftDay(from, -1) };
    const months = monthsFrom(from.slice(0, 7), to.slice(0, 7));

    // Trips locked by a number to whoever reads this are left out of every figure.
    const hidden = await hiddenJourneyIds(this.prisma, actor);
    const inBranches = scope ? { branchId: { in: scope.branchIds } } : {};
    const [vatRate, allNow, allBefore, generals, custodies, allFixed, runs, settlements, branchNames] = await Promise.all([
      this.ledger.vatRate(this.prisma),
      this.accounts.list({ view: 'month', date: from, from, to }, undefined, hidden),
      this.accounts.list({ view: 'month', date: previous.from, from: previous.from, to: previous.to }, undefined, hidden),
      // One named on a trip is inside that journey's costs (COGS), like a trip custody. Only approved ones are spent.
      this.prisma.generalExpense.findMany({
        where: { voidedAt: null, status: 'APPROVED', tripId: null, spentOn: days, ...(scope && { OR: [{ branchId: { in: scope.branchIds } }, { branchId: null, cityId: { in: scope.cityIds } }] }) },
        select: { category: true, amount: true },
      }),
      this.prisma.custody.findMany({ where: { tripId: null, status: 'SETTLED', settledAt: range, ...inBranches }, select: { spentAmount: true } }),
      this.fixed.monthsExpense(months),
      this.prisma.payrollRun.findMany({ where: { month: { in: months }, status: { not: 'DRAFT' } }, select: { lines: { select: { gross: true, gosiEmployer: true, branchName: true } } } }),
      this.prisma.finalSettlement.findMany({ where: { status: 'PAID', paidAt: range, ...(scope && { user: inBranches }) }, select: { net: true } }),
      scope ? this.prisma.branch.findMany({ where: { id: { in: scope.branchIds } }, select: { name: true } }).then((rows) => new Set(rows.map((row) => row.name))) : null,
    ]);
    // A city's own trips (by the city that owns them), its branches' fixed expenses and payroll.
    const owners = scope ? await this.ownerCities([...allNow.items, ...allBefore.items]) : null;
    const ownTrip = (journey: Journey) => !scope || scope.cityIds.includes(owners!.get(journey.legs[0]?.id ?? journey.id) ?? '');
    const now = { ...allNow, items: allNow.items.filter(ownTrip) };
    const before = { ...allBefore, items: allBefore.items.filter(ownTrip) };
    const fixedRows = scope ? allFixed.filter((row) => row.branchId && scope.branchIds.includes(row.branchId)) : allFixed;

    // ── Income statement: only journeys that are over count; one still running has not earned its revenue yet.
    const ended = now.items.filter((journey) => journey.closing !== 'OPEN');
    const income = { sales: 0, vat: 0, revenue: 0, bus: 0, hotels: 0, driver: 0, admin: 0, other: 0, cogs: 0, collected: 0, remaining: 0, seatsSold: 0 };
    for (const journey of ended) {
      const money = journeyMoney(journey, vatRate);
      income.sales += money.sales;
      income.vat += money.vat;
      income.revenue += money.revenue;
      income.bus += money.bus;
      income.hotels += money.hotels;
      income.driver += money.driver;
      income.admin += money.admin;
      income.other += money.other;
      income.cogs += money.costs;
      income.collected += money.collected;
      income.remaining += money.remaining;
      income.seatsSold += money.passengers;
    }
    const previousRevenue = before.items.filter((journey) => journey.closing !== 'OPEN').reduce((sum, journey) => sum + journeyMoney(journey, vatRate).revenue, 0);

    // Bus charters (حجز باصات) are earned when their last day is past: the sale before VAT is revenue and the buses' rent
    // its cost. A cancelled one earns the fee it kept (the invoice left standing), in the period it was cancelled.
    const charters = await this.prisma.busCharter.findMany({
      where: {
        ...(scope && { branchId: { in: scope.branchIds } }),
        OR: [{ status: 'CONFIRMED', endDate: days }, { status: 'CANCELLED', cancelledAt: range }],
      },
      select: { id: true, status: true, cost: true, total: true, subtotal: true, invoice: { select: { total: true, subtotal: true, voidedAt: true } }, rooms: { select: { quantity: true, nights: true, unitCost: true } } },
    });
    const charterPaid = charters.length
      ? await this.prisma.financeVoucher.groupBy({ by: ['kind'], where: { busCharterId: { in: charters.map((row) => row.id) }, status: { in: ['APPROVED', 'POSTED'] } }, _sum: { amount: true } })
      : [];
    const charterMoney = { count: 0, sales: 0, revenue: 0, cost: 0, rooms: 0, collected: 0 };
    for (const charter of charters) {
      const cancelled = charter.status === 'CANCELLED';
      const standing = charter.invoice && !charter.invoice.voidedAt ? charter.invoice : null;
      const total = cancelled ? halalas(standing?.total ?? 0) : halalas(charter.total);
      const subtotal = cancelled ? halalas(standing?.subtotal ?? 0) : halalas(charter.subtotal);
      charterMoney.count += 1;
      charterMoney.sales += total;
      charterMoney.revenue += subtotal;
      charterMoney.cost += cancelled ? 0 : halalas(charter.cost);
      // The hotel rooms asked for with the buses are a hotel cost, the rest the buses' rent.
      if (!cancelled) charterMoney.rooms += charter.rooms.reduce((sum, row) => sum + roomLineCost(row), 0);
    }
    charterMoney.collected = charterPaid.reduce((sum, row) => sum + (row.kind === 'RECEIPT' ? 1 : -1) * halalas(row._sum.amount ?? 0), 0);
    income.sales += charterMoney.sales;
    income.vat += charterMoney.sales - charterMoney.revenue;
    income.revenue += charterMoney.revenue;
    income.bus += charterMoney.cost - charterMoney.rooms;
    income.hotels += charterMoney.rooms;
    income.cogs += charterMoney.cost;
    income.collected += charterMoney.collected;
    income.remaining += Math.max(0, charterMoney.sales - charterMoney.collected);

    const opex: Record<OpexLine, number> = { rent: 0, salaries: 0, marketing: 0, services: 0, general: 0 };
    for (const row of generals) opex[opexLineOf(row.category)] += halalas(row.amount);
    // Marketer commissions paid (payouts post as MARKETER_COMMISSION expenses): inside «التسويق», shown on their own too.
    const marketerCommissions = generals.filter((row) => row.category === 'MARKETER_COMMISSION').reduce((sum, row) => sum + halalas(row.amount), 0);
    for (const row of fixedRows) opex[opexLineOf(row.category)] += row.amount;
    for (const row of custodies) opex.general += halalas(row.spentAmount ?? 0);
    for (const run of runs) for (const line of run.lines) if (!branchNames || (line.branchName && branchNames.has(line.branchName))) opex.salaries += halalas(line.gross) + halalas(line.gosiEmployer);
    for (const row of settlements) opex.salaries += halalas(row.net);
    const opexTotal = Object.values(opex).reduce((sum, value) => sum + value, 0);

    // ── Seats: every leg of the period's trips, so the break-even list can read each journey's own capacity.
    const legIds = now.items.flatMap((journey) => journey.legs.map((leg) => leg.id));
    const legs = legIds.length ? await this.prisma.trip.findMany({ where: { id: { in: legIds } }, select: { id: true, totalSeats: true } }) : [];
    const seatsOf = new Map(legs.map((leg) => [leg.id, leg.totalSeats]));
    const capacity = (journey: Journey) => journey.legs.filter((leg) => leg.tripStatus !== 'CANCELLED').reduce((sum, leg) => sum + (seatsOf.get(leg.id) ?? 0), 0);
    const seatsOffered = ended.reduce((sum, journey) => sum + capacity(journey), 0);

    const today = riyadhDate(new Date());
    return {
      from,
      to,
      previous,
      vatRate,
      cityIds: scope?.cityIds ?? null,
      lockedTrips: allNow.hiddenTrips.length,
      // The fixed expenses are charged a whole month at a time, so a period inside a month carries the month's full share.
      partialMonth: from.slice(8) !== '01' || shiftDay(to, 1).slice(8) !== '01' || to > today,
      journeys: { ended: ended.length, running: now.items.length - ended.length },
      income: {
        sales: sar(income.sales),
        vat: sar(income.vat),
        revenue: sar(income.revenue),
        cogs: { total: sar(income.cogs), bus: sar(income.bus), hotels: sar(income.hotels), driver: sar(income.driver), admin: sar(income.admin), other: sar(income.other) },
        opex: { total: sar(opexTotal), rent: sar(opex.rent), salaries: sar(opex.salaries), marketing: sar(opex.marketing), marketerCommissions: sar(marketerCommissions), services: sar(opex.services), general: sar(opex.general) },
        previousRevenue: sar(previousRevenue),
        /** Of the figures above: the bus charters (حجز باصات) earned in the period. */
        charters: { count: charterMoney.count, sales: sar(charterMoney.sales), revenue: sar(charterMoney.revenue), cost: sar(charterMoney.cost), roomsCost: sar(charterMoney.rooms), profit: sar(charterMoney.revenue - charterMoney.cost) },
        years: await this.yearlyRevenue(to, vatRate, scope?.cityIds, [...hidden]),
      },
      operations: { seatsOffered, seatsSold: income.seatsSold, collected: sar(income.collected), remaining: sar(income.remaining) },
      // Every journey of the period, the ones still to run too: break-even matters most before a trip leaves.
      trips: now.items.map((journey) => {
        const money = journeyMoney(journey, vatRate);
        return {
          id: journey.id,
          code: journey.journeyCode ?? journey.tripCode,
          route: `${journey.origin} ← ${journey.destination}`,
          departureTime: journey.departureTime,
          ended: journey.closing !== 'OPEN',
          seats: capacity(journey),
          sold: money.passengers,
          revenue: sar(money.revenue),
          costs: sar(money.costs),
        };
      }),
    };
  }

  /**
   * Each year's sales before VAT, from the first year with any up to the period's year, for the average yearly growth (CAGR).
   * Read from the bookings of trips that have left and were not cancelled; the last year may still be running.
   */
  /** The city that owns each journey's trips, by leg id. */
  private async ownerCities(journeys: Journey[]) {
    const ids = [...new Set(journeys.flatMap((journey) => [journey.id, ...journey.legs.map((leg) => leg.id)]))];
    const rows = ids.length ? await this.prisma.trip.findMany({ where: { id: { in: ids } }, select: { id: true, ownerCityId: true } }) : [];
    return new Map(rows.map((row) => [row.id, row.ownerCityId]));
  }

  private async yearlyRevenue(to: string, vatRate: number, cityIds?: string[], hidden: string[] = []) {
    const rows = await this.prisma.$queryRaw<{ year: number; total: Prisma.Decimal | null }[]>`
      SELECT EXTRACT(YEAR FROM (t."departureTime" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Riyadh'))::int AS "year", SUM(b."totalPrice") AS "total"
      FROM "Booking" b JOIN "Trip" t ON t."id" = b."tripId"
      WHERE b."status" <> 'CANCELLED' AND t."tripStatus" <> 'CANCELLED' AND t."departureTime" <= NOW()
        AND (${!cityIds} OR t."ownerCityId" = ANY(${cityIds ?? []}::text[]))
        AND NOT (COALESCE(t."reverseOfTripId", t."id") = ANY(${hidden}::text[]))
        AND t."departureTime" < ${new Date(`${Number(to.slice(0, 4)) + 1}-01-01T00:00:00+03:00`)}
      GROUP BY 1 ORDER BY 1`;
    return rows.map((row) => ({ year: Number(row.year), revenue: sar(Math.round((halalas(row.total ?? 0) * 100) / (100 + vatRate))) }));
  }
}
