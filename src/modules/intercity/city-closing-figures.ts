import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { halalas, netBookingFigures } from '../../common/utils/payment.util';
import { riyadhMonth, riyadhMonthRange } from '../../common/utils/time.util';

type Db = Prisma.TransactionClient;

const sar = (value: number) => Math.round(value) / 100;

/** A month's calendar days, for @db.Date columns (spentOn). */
function dayRange(month: string) {
  const [year, monthNumber] = month.split('-').map(Number);
  return { gte: new Date(Date.UTC(year, monthNumber - 1, 1)), lt: new Date(Date.UTC(year, monthNumber, 1)) };
}

export type CityClosingLine = { key: string; label: string; amount: number; sign: 1 | -1 | 0; note?: string };

/**
 * «تصفية المدينة» for one month, as printed (amounts in riyals):
 * - sales: the money held on bookings the city's branches made in the month (VAT included, after refunds);
 * - tripProfit: the profit posted in the month for the trips the city owns (their trip expenses and bus rent are inside it);
 * - branchExpenses / cityExpenses: approved, not voided, not tied to a trip (a trip's are inside its profit);
 * - inter-city: commissions the city kept on other cities' trips (income) and that other cities kept on its trips (cost),
 *   and the settlement between cities (receivable - payable), settled in the closing with no cash moved;
 * - ownerBusRent: rent of the company's own buses (Bus.officeId null) on the city's trips leaving in the month: internal for
 *   an OWNED city (already inside trip profit), owed to the owner by a FRANCHISE city;
 * - franchise only: salesPercent of sales, marketingMonthly, the setup instalment and the agent office rent.
 * net = tripProfit + commissionsEarned - commissionsPaid - branchExpenses - cityExpenses - franchise fees.
 * dueToOwner: OWNED → the whole net; FRANCHISE → the owner's dues (fees + company bus rent).
 */
export async function cityClosingFigures(db: Db, cityId: string, month: string) {
  const city = await db.city.findUnique({ where: { id: cityId }, include: { branches: { select: { id: true, name: true } } } });
  if (!city) throw new NotFoundException('المدينة غير موجودة');
  const branchIds = city.branches.map((branch) => branch.id);
  const created = riyadhMonthRange(month);
  const days = dayRange(month);

  const [sold, postings, branchExpenses, cityExpenses, tripExpenses, owed, owing, rentTrips] = await Promise.all([
    db.booking.findMany({
      where: { branchId: { in: branchIds.length ? branchIds : ['-'] }, createdAt: created },
      select: {
        status: true,
        refundAmount: true,
        externalRefunded: true,
        heldForCustomer: true,
        payment: { select: { amount: true, walletAmount: true, status: true } },
        collections: { select: { amount: true } },
        cashMovements: { where: { type: 'BOOKING_REFUND' }, select: { amount: true } },
      },
    }),
    db.tripProfitPosting.aggregate({ where: { trip: { ownerCityId: cityId }, postedAt: created }, _sum: { revenue: true, costs: true, net: true } }),
    db.generalExpense.aggregate({ where: { branchId: { in: branchIds.length ? branchIds : ['-'] }, tripId: null, voidedAt: null, status: 'APPROVED', spentOn: days }, _sum: { amount: true }, _count: true }),
    db.generalExpense.aggregate({ where: { branchId: null, cityId, tripId: null, voidedAt: null, status: 'APPROVED', spentOn: days }, _sum: { amount: true }, _count: true }),
    db.generalExpense.aggregate({ where: { trip: { ownerCityId: cityId }, voidedAt: null, status: 'APPROVED', spentOn: days }, _sum: { amount: true }, _count: true }),
    // Others sold this city's trips: they owe it the due and kept the commission.
    db.intercityDue.aggregate({ where: { owningCityId: cityId, month }, _sum: { amount: true, commission: true, due: true } }),
    // This city sold others' trips: it owes the due and kept the commission.
    db.intercityDue.aggregate({ where: { sellingCityId: cityId, month }, _sum: { amount: true, commission: true, due: true } }),
    db.trip.findMany({
      where: { ownerCityId: cityId, tripStatus: { not: 'CANCELLED' }, departureTime: created, busId: { not: null }, bus: { officeId: null } },
      select: { busRentalPrice: true },
    }),
  ]);

  const sales = sold.reduce((sum, booking) => sum + netBookingFigures(booking).held, 0);
  const tripProfit = halalas(postings._sum.net ?? 0);
  const branchSpent = halalas(branchExpenses._sum.amount ?? 0);
  const citySpent = halalas(cityExpenses._sum.amount ?? 0);
  const tripSpent = halalas(tripExpenses._sum.amount ?? 0);
  const receivable = halalas(owed._sum.due ?? 0);
  const payable = halalas(owing._sum.due ?? 0);
  const commissionsEarned = halalas(owing._sum.commission ?? 0);
  const commissionsPaid = halalas(owed._sum.commission ?? 0);
  const busRent = rentTrips.reduce((sum, trip) => sum + halalas(trip.busRentalPrice ?? 0), 0);

  const franchise = city.kind === 'FRANCHISE';
  let salesShare = 0;
  let marketing = 0;
  let setup = 0;
  let officeRent = 0;
  if (franchise) {
    salesShare = Math.round((sales * Number(city.salesPercent)) / 100);
    marketing = halalas(city.marketingMonthly);
    officeRent = halalas(city.officeRentMonthly);
    if (city.setupStartMonth && month >= city.setupStartMonth) {
      // What earlier approved closings already charged of the setup fee.
      const earlier = await db.cityClosing.findMany({ where: { cityId, voidedAt: null, month: { lt: month } }, select: { figures: true } });
      const paid = earlier.reduce((sum, row) => sum + halalas(Number((row.figures as { franchise?: { setupInstalment?: number } } | null)?.franchise?.setupInstalment ?? 0)), 0);
      setup = Math.max(0, Math.min(halalas(city.setupInstalment), halalas(city.setupFeeTotal) - paid));
    }
  }
  const fees = salesShare + marketing + setup + officeRent;
  const expenses = branchSpent + citySpent;
  const net = tripProfit + commissionsEarned - commissionsPaid - expenses - (franchise ? fees : 0);
  const dueToOwner = franchise ? fees + busRent : net;

  const lines: CityClosingLine[] = [
    { key: 'sales', label: 'مبيعات فروع المدينة', amount: sar(sales), sign: 0, note: 'ما تحتفظ به حجوزات فروع المدينة في الشهر شامل الضريبة بعد الاسترداد' },
    { key: 'tripProfit', label: 'ربح رحلات المدينة', amount: sar(tripProfit), sign: 1, note: 'المرحَّل في الشهر لرحلات تملكها المدينة؛ يشمل مصاريف الرحلات وإيجار الباصات' },
    { key: 'tripExpenses', label: 'مصاريف الرحلات (داخل ربح الرحلات)', amount: sar(tripSpent), sign: 0 },
    { key: 'commissionsEarned', label: 'عمولة بيع رحلات مدن أخرى', amount: sar(commissionsEarned), sign: 1 },
    { key: 'commissionsPaid', label: 'عمولة مدن أخرى على رحلات المدينة', amount: sar(commissionsPaid), sign: -1 },
    { key: 'branchExpenses', label: 'مصاريف الفروع', amount: sar(branchSpent), sign: -1 },
    { key: 'cityExpenses', label: 'مصاريف صندوق المدينة', amount: sar(citySpent), sign: -1 },
    {
      key: 'ownerBusRent',
      label: franchise ? 'إيجار باصات المالك (مستحق للمالك)' : 'إيجار باصات المالك (داخلي)',
      amount: sar(busRent),
      sign: 0,
      note: 'رحلات المدينة على باصات الشركة، وهو داخل ربح الرحلات',
    },
    ...(franchise
      ? ([
          { key: 'salesPercent', label: `نسبة المالك من المبيعات (${Number(city.salesPercent)}٪)`, amount: sar(salesShare), sign: -1 },
          { key: 'marketing', label: 'التسويق الشهري', amount: sar(marketing), sign: -1 },
          { key: 'setupInstalment', label: 'قسط رسوم التأسيس', amount: sar(setup), sign: -1 },
          { key: 'officeRent', label: 'إيجار مكتب الوكيل', amount: sar(officeRent), sign: -1 },
        ] as CityClosingLine[])
      : []),
  ];

  return {
    city: { id: city.id, name: city.name, code: city.code, kind: city.kind },
    month,
    lines,
    sales: sar(sales),
    tripProfit: sar(tripProfit),
    tripRevenue: Number(postings._sum.revenue ?? 0),
    tripCosts: Number(postings._sum.costs ?? 0),
    expenses: { branch: sar(branchSpent), city: sar(citySpent), trip: sar(tripSpent), total: sar(expenses), counts: { branch: branchExpenses._count, city: cityExpenses._count, trip: tripExpenses._count } },
    intercity: {
      /** Others sold this city's trips: what they owe it. */
      receivable: sar(receivable),
      /** This city sold others' trips: what it owes them. */
      payable: sar(payable),
      /** receivable - payable: positive → «الصافي لصالح <city>». */
      net: sar(receivable - payable),
      commissionsEarned: sar(commissionsEarned),
      commissionsPaid: sar(commissionsPaid),
    },
    ownerBusRent: { amount: sar(busRent), trips: rentTrips.length, payable: franchise },
    franchise: franchise ? { salesPercent: sar(salesShare), marketing: sar(marketing), setupInstalment: sar(setup), officeRent: sar(officeRent), total: sar(fees) } : null,
    net: sar(net),
    dueToOwner: sar(dueToOwner),
  };
}

export type CityClosingFigures = Awaited<ReturnType<typeof cityClosingFigures>>;

/**
 * «مستحق للمالك حتى الآن»: the city's due to the owner for a month (default: the current Riyadh month), as the city box
 * overview and the boxes tree show it. The approved closing's figure once there is one; otherwise the live preview.
 */
export async function dueToOwnerSoFar(db: Db, cityId: string, month: string = riyadhMonth(new Date())): Promise<number> {
  const closing = await db.cityClosing.findFirst({ where: { cityId, month, voidedAt: null }, select: { dueToOwner: true, adjustments: { where: { line: 'dueToOwner' }, select: { amount: true } } } });
  if (closing) return sar(halalas(closing.dueToOwner) + closing.adjustments.reduce((sum, row) => sum + halalas(row.amount), 0));
  return (await cityClosingFigures(db, cityId, month)).dueToOwner;
}
