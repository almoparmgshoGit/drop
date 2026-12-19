import { assertTripAccountOpen } from '../../common/utils/trip-account-lock.util';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { riyadhDate, riyadhDaysRange, riyadhMonth, riyadhMonthRange } from '../../common/utils/time.util';
import { toHalalas, toSar } from '../bookings/bookings.service';
import { fillContractRent, outboundShare, returnShare, routeKey, syncTripRent } from '../../common/utils/contract-rent.util';
import { CreateBusOfficeDto, CreateOfficePaymentDto, UpdateBusOfficeDto, UpdateTripCostDto } from './buses.dto';
import { TripAccountsService } from '../invoices/trip-accounts.service';
import { ScopeUser, scopeBranchIds, scopeFor, seesEveryCity, tripWhere } from '../../common/utils/permission-scope.util';

/**
 * What of an office's account an employee reaches (2026-12-13): the trips their cities own and the payments recorded by
 * staff of the branches buses.rates / buses.accounts reach (their own, their cities' when held «مدينته»). The opening
 * balance is company-wide and only counted for whoever sees everything. null: everything (an admin, cities.all, internal).
 */
type OfficeReach = { trips: Prisma.TripWhereInput; payments: Prisma.BusOfficePaymentWhereInput; charters: Prisma.BusCharterWhereInput } | null;

const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };

const assertDistinctRoutes = (rates: { origin: string; destination: string }[] = []) => {
  const routes = rates.map((rate) => routeKey(rate.origin, rate.destination));
  if (new Set(routes).size !== routes.length) throw new BadRequestException('يوجد مسار مكرر في جدول الأسعار');
};

/** Everything an office is owed for a month, in halalas so the totals add up exactly. */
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
const MAX_PERIOD_DAYS = 366;

const fetchMonthTrips = (db: Prisma.TransactionClient, officeId: string, month: string) => fetchTrips(db, officeId, riyadhMonthRange(month));
/**
 * A trip enters its office's statement once it has finished: completed (arrived), or executed with its arrival time past
 * (a crew that never reported the arrival). A trip still to come or under way is not owed yet.
 */
const finishedTrip = (): Prisma.TripWhereInput => ({
  OR: [{ tripStatus: 'COMPLETED' }, { tripStatus: 'PUBLISHED', executedAt: { not: null }, arrivalTime: { lt: new Date() } }],
});
/**
 * A round trip is one bill: its way back is not a line of its own when it rides a bus of the same office, it is added to
 * its way there's line, in the way there's month. A way back whose way there is another office's (or cancelled) stays alone.
 */
/**
 * Lines posted on a trip's account to the bus company (BUS_COMPANY): paid by the company on the office's behalf, so they come
 * out of the rent here as the trip's account takes them out of its expenses (insideBill). An income line is never one.
 */
const OFFICE_DEDUCTIONS = {
  where: { voidedAt: null, chargedTo: 'BUS_COMPANY' as const, category: { group: { not: 'INCOME' as const } } },
  select: { amount: true, notes: true, supplierName: true, category: { select: { name: true } } },
};

const fetchTrips = async (db: Prisma.TransactionClient, officeId: string, departureTime?: { gte: Date; lt: Date }, scope: Prisma.TripWhereInput = {}) => {
  const trips = await db.trip.findMany({
    where: {
      ...scope,
      bus: { officeId },
      ...(departureTime && { departureTime }),
      ...finishedTrip(),
      NOT: { reverseOf: { is: { tripStatus: { not: 'CANCELLED' }, bus: { is: { officeId } } } } },
    },
    orderBy: { departureTime: 'asc' },
    select: {
      id: true,
      tripCode: true,
      origin: true,
      destination: true,
      departureTime: true,
      tripStatus: true,
      busRentalPrice: true,
      busCost: true,
      accountEntries: OFFICE_DEDUCTIONS,
      financeClosedAt: true,
      reverseOf: { select: { financeClosedAt: true } },
      reverseTrip: {
        select: {
          id: true, tripCode: true, departureTime: true, tripStatus: true, busRentalPrice: true, busCost: true, accountEntries: OFFICE_DEDUCTIONS,
          bus: { select: { officeId: true, plateNumber: true } },
        },
      },
      bus: { select: { id: true, plateNumber: true } },
      drivers: { orderBy: { isPrimary: 'desc' }, select: { user: { select: { name: true, phone: true } } } },
    },
  });
  return trips.map((trip) => {
    const back = trip.reverseTrip && trip.reverseTrip.tripStatus !== 'CANCELLED' && trip.reverseTrip.bus?.officeId === officeId ? trip.reverseTrip : null;
    return { ...trip, back, legs: back ? [trip, back] : [trip] };
  });
};

/**
 * The office's buses hired whole by a company (حجز باصات): each is owed its way there and way back once the charter has
 * ended (its last day is past), in the month it started. A cancelled charter never ran and owes nothing.
 */
const fetchCharters = (db: Prisma.TransactionClient, officeId: string, days?: { gte: Date; lt: Date }, scope: Prisma.BusCharterWhereInput = {}) =>
  db.busCharterBus.findMany({
    where: {
      officeId,
      charter: {
        ...scope,
        status: 'CONFIRMED',
        endDate: { lt: new Date(`${riyadhDate(new Date())}T00:00:00.000Z`) },
        ...(days && { startDate: { gte: days.gte, lt: days.lt } }),
      },
    },
    orderBy: { charter: { startDate: 'asc' } },
    select: {
      id: true,
      plateNumber: true,
      outboundCost: true,
      returnCost: true,
      driver: { select: { name: true, phone: true } },
      charter: { select: { id: true, code: true, startDate: true, endDate: true, days: true, origin: true, destination: true, company: { select: { name: true } } } },
    },
  });
const charterDue = (row: { outboundCost: Prisma.Decimal; returnCost: Prisma.Decimal }) => toHalalas(row.outboundCost) + toHalalas(row.returnCost);
/** A month as calendar days for the charters' DATE columns: [first day, first day of the next month). */
const monthDays = (first: string, last: string) => {
  const [year, month] = last.split('-').map(Number);
  return { gte: new Date(`${first}-01T00:00:00.000Z`), lt: new Date(Date.UTC(year, month, 1)) };
};

type LegCost = {
  busRentalPrice: Prisma.Decimal | null;
  busCost: { driverExpense: Prisma.Decimal; delegationExpense: Prisma.Decimal } | null;
  accountEntries: { amount: Prisma.Decimal }[];
};

/** A line's money in halalas; expenses is everything taken off the rent: the driver and delegation expenses and the trip-account lines posted to the office. */
const dueOf = (legs: LegCost[]) => {
  const rental = legs.reduce((sum, leg) => sum + toHalalas(leg.busRentalPrice ?? 0), 0);
  const driverExpense = legs.reduce((sum, leg) => sum + toHalalas(leg.busCost?.driverExpense ?? 0), 0);
  const delegationExpense = legs.reduce((sum, leg) => sum + toHalalas(leg.busCost?.delegationExpense ?? 0), 0);
  const tripDeductions = legs.reduce((sum, leg) => sum + leg.accountEntries.reduce((total, entry) => total + toHalalas(entry.amount), 0), 0);
  const expenses = driverExpense + delegationExpense + tripDeductions;
  return { rental, driverExpense, delegationExpense, tripDeductions, expenses, due: rental - expenses };
};

@Injectable()
export class BusAccountsService {
  constructor(
    private prisma: PrismaService,
    private tripAccounts: TripAccountsService,
  ) {}

  async listOffices(actor: { permissions: string[] }) {
    if (!actor.permissions.includes('buses.rates')) {
      // The bus form only needs names; contracts and prices are purchase terms.
      return this.prisma.busOffice.findMany({ select: { id: true, name: true, isActive: true }, orderBy: [{ isActive: 'desc' }, { name: 'asc' }] });
    }
    const offices = await this.prisma.busOffice.findMany({
      include: { rates: { orderBy: { origin: 'asc' } }, _count: { select: { buses: true } } },
      orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
    });
    return offices.map(({ _count, ...office }) => ({ ...office, busCount: _count.buses }));
  }

  createOffice({ rates, ...dto }: CreateBusOfficeDto) {
    assertDistinctRoutes(rates);
    return this.prisma.busOffice.create({ data: { ...dto, rates: rates?.length ? { create: rates } : undefined } });
  }

  async updateOffice(id: string, { rates, ...dto }: UpdateBusOfficeDto) {
    assertDistinctRoutes(rates);
    const office = await this.prisma.busOffice.findUnique({ where: { id } });
    if (!office) throw new NotFoundException('مكتب الباصات غير موجود');
    return this.prisma.$transaction(async (tx) => {
      if (rates) {
        await tx.busOfficeRate.deleteMany({ where: { officeId: id } });
        await tx.busOfficeRate.createMany({ data: rates.map((rate) => ({ ...rate, officeId: id })) });
        // Every trip of the office's buses still on the settings price, and not yet closed, takes the new price.
        await syncTripRent(tx, { bus: { officeId: id } });
      }
      // Buses show their owner through this text, including to customers in the app.
      if (dto.name && dto.name !== office.name) await tx.bus.updateMany({ where: { officeId: id }, data: { company: dto.name } });
      return tx.busOffice.update({ where: { id }, data: dto });
    }, TX_OPTIONS);
  }

  /**
   * An office's statement for a month, or for a period from/to (Riyadh days, both included). Payments are recorded
   * against a month, so a period lists the payments of every month it touches, and `monthly` gives each of those
   * months' own due, paid and remaining, which is what a new payment is checked against.
   */
  /** See OfficeReach. */
  async reachOf(actor?: ScopeUser | null): Promise<OfficeReach> {
    if (!actor || seesEveryCity(actor)) return null;
    const branchIds = scopeBranchIds(scopeFor(actor, ['buses.rates', 'buses.accounts'])) ?? [];
    const staff = branchIds.length ? await this.prisma.user.findMany({ where: { branchId: { in: branchIds }, role: { not: 'PASSENGER' } }, select: { id: true } }) : [];
    return { trips: tripWhere(actor), payments: { createdById: { in: staff.map((user) => user.id) } }, charters: { branchId: { in: branchIds } } };
  }

  async statement(id: string, query: { month?: string; from?: string; to?: string } = {}, actor?: ScopeUser) {
    const reach = await this.reachOf(actor);
    const office = await this.prisma.busOffice.findUnique({ where: { id }, include: { rates: { orderBy: { origin: 'asc' } } } });
    if (!office) throw new NotFoundException('مكتب الباصات غير موجود');
    // A trip whose bus was assigned before its route had a price shows its rent here without anyone retyping it.
    await fillContractRent(this.prisma, { bus: { officeId: id } });
    let period: { gte: Date; lt: Date };
    let from: string;
    let to: string;
    if (query.from && query.to) {
      const range = riyadhDaysRange(query.from, query.to);
      if (!range) throw new BadRequestException('التاريخ غير صحيح');
      if (range.lt.getTime() - range.gte.getTime() > MAX_PERIOD_DAYS * 24 * 60 * 60 * 1000) throw new BadRequestException('الفترة أطول من سنة');
      period = range;
      [from, to] = query.from <= query.to ? [query.from, query.to] : [query.to, query.from];
    } else {
      const month = query.month ?? riyadhMonth(new Date());
      period = riyadhMonthRange(month);
      from = `${month}-01`;
      to = new Date(period.lt.getTime() - 1 + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
    }
    const months = monthsBetween(from.slice(0, 7), to.slice(0, 7));
    const month = months[months.length - 1];
    const [monthTrips, monthCharters, payments, buses, account] = await Promise.all([
      fetchTrips(this.prisma, id, { gte: riyadhMonthRange(months[0]).gte, lt: riyadhMonthRange(month).lt }, reach?.trips),
      fetchCharters(this.prisma, id, monthDays(months[0], month), reach?.charters),
      this.prisma.busOfficePayment.findMany({ where: { officeId: id, month: { in: months }, ...reach?.payments }, orderBy: { paidAt: 'asc' } }),
      this.prisma.bus.findMany({ where: { officeId: id }, select: { id: true, plateNumber: true }, orderBy: { plateNumber: 'asc' } }),
      this.runningAccount(this.prisma, id, office.openingBalance, reach),
    ]);
    const trips = monthTrips.filter((trip) => trip.departureTime >= period.gte && trip.departureTime < period.lt);
    // A month's paid and remaining are its own payments; one paid on the running account is listed with the month it was paid in.
    const monthly = months.map((key) => {
      const due =
        monthTrips.filter((trip) => riyadhMonth(trip.departureTime) === key).reduce((sum, trip) => sum + dueOf(trip.legs).due, 0) +
        monthCharters.filter((row) => row.charter.startDate.toISOString().slice(0, 7) === key).reduce((sum, row) => sum + charterDue(row), 0);
      const standing = payments.filter((p) => p.month === key && !p.voidedAt);
      const paidInMonth = standing.filter((p) => !p.onAccount).reduce((sum, p) => sum + toHalalas(p.amount), 0);
      const onAccount = standing.filter((p) => p.onAccount).reduce((sum, p) => sum + toHalalas(p.amount), 0);
      return { month: key, due: toSar(due), paid: toSar(paidInMonth), remaining: toSar(due - paidInMonth), onAccount: toSar(onAccount) };
    });

    const rateOf = new Map(office.rates.map((rate) => [routeKey(rate.origin, rate.destination), Number(rate.price)]));
    const totals = { rental: 0, driverExpense: 0, delegationExpense: 0, tripDeductions: 0, expenses: 0, due: 0 };
    const rows = trips.map((trip) => {
      const amounts = dueOf(trip.legs);
      const { back } = trip;
      (Object.keys(totals) as (keyof typeof totals)[]).forEach((key) => { totals[key] += amounts[key]; });
      return {
        tripId: trip.id,
        tripCode: trip.tripCode,
        departureTime: trip.departureTime,
        tripStatus: trip.tripStatus,
        origin: trip.origin,
        destination: trip.destination,
        busPlate: trip.bus?.plateNumber ?? null,
        rentalMissing: trip.legs.some((leg) => leg.busRentalPrice === null),
        // A round trip's line offers the route's price both ways.
        suggestedRental: rateOf.has(routeKey(trip.origin, trip.destination)) ? rateOf.get(routeKey(trip.origin, trip.destination))! * trip.legs.length : null,
        /** A round trip billed as one line: its way back, added to this line. */
        returnTrip: back ? { tripId: back.id, tripCode: back.tripCode, departureTime: back.departureTime, busPlate: back.bus?.plateNumber ?? null } : null,
        rental: toSar(amounts.rental),
        driverExpense: toSar(amounts.driverExpense),
        delegationExpense: toSar(amounts.delegationExpense),
        /** Lines on the trip's account posted to the bus company (paid on its behalf), taken off the rent. */
        tripDeductions: toSar(amounts.tripDeductions),
        tripDeductionLines: trip.legs.flatMap((leg) =>
          leg.accountEntries.map((entry) => ({ tripCode: leg.tripCode, category: entry.category.name, description: [entry.supplierName, entry.notes].filter(Boolean).join(' — ') || null, amount: Number(entry.amount) })),
        ),
        expenses: toSar(amounts.expenses),
        due: toSar(amounts.due),
        notes: [trip.busCost?.notes, back?.busCost?.notes].filter(Boolean).join(' · ') || null,
        // The trip's account was closed: its rent changes only by the owner, posting the difference to the branches.
        financeClosed: !!(trip.financeClosedAt || trip.reverseOf?.financeClosedAt),
      };
    });

    // The office's buses hired whole by companies in the period: owed like a trip once the charter has ended.
    const charters = monthCharters.filter((row) => row.charter.startDate.toISOString().slice(0, 10) >= from && row.charter.startDate.toISOString().slice(0, 10) <= to);
    const chartersDue = charters.reduce((sum, row) => sum + charterDue(row), 0);
    const charterRows = charters.map((row) => ({
      charterId: row.charter.id,
      code: row.charter.code,
      company: row.charter.company.name,
      startDate: row.charter.startDate.toISOString().slice(0, 10),
      endDate: row.charter.endDate.toISOString().slice(0, 10),
      days: row.charter.days,
      route: row.charter.origin && row.charter.destination ? `${row.charter.origin} ← ${row.charter.destination}` : null,
      busPlate: row.plateNumber,
      driver: row.driver ? row.driver.name ?? row.driver.phone : null,
      outboundCost: Number(row.outboundCost),
      returnCost: Number(row.returnCost),
      due: toSar(charterDue(row)),
    }));
    totals.due += chartersDue;

    const paid = payments.filter((p) => !p.voidedAt).reduce((sum, p) => sum + toHalalas(p.amount), 0);
    // The driver who actually drove each bus this month, latest trip winning.
    const driverOfBus = new Map(trips.filter((t) => t.bus && t.drivers[0]).map((t) => [t.bus!.id, t.drivers[0].user]));

    return {
      month,
      from,
      to,
      monthly,
      office,
      buses: buses.map((bus) => ({ ...bus, driver: driverOfBus.get(bus.id) ?? null })),
      rows,
      /** حجز باصات: the office's buses a company hired whole, owed their way there and way back. */
      charters: charterRows,
      payments,
      summary: {
        trips: rows.length,
        charters: charterRows.length,
        chartersDue: toSar(chartersDue),
        rental: toSar(totals.rental),
        tripDeductions: toSar(totals.tripDeductions),
        expenses: toSar(totals.expenses),
        due: toSar(totals.due),
        paid: toSar(paid),
        /** Of paid: what was paid on the running account rather than against a month. */
        onAccountPaid: toSar(payments.filter((p) => !p.voidedAt && p.onAccount).reduce((sum, p) => sum + toHalalas(p.amount), 0)),
        remaining: toSar(totals.due - paid),
        missingRental: rows.filter((r) => r.rentalMissing).map((r) => r.tripCode),
      },
      /** The office's running account to date, across every month: opening balance + every finished trip's due − every payment. */
      account,
    };
  }

  /**
   * An office's running account, in riyals: its opening balance, plus what every finished trip of its buses is owed (the same
   * lines as the statement), less every payment not voided, month-linked or on account. Positive: the company owes the office.
   */
  async runningAccount(db: Prisma.TransactionClient, officeId: string, openingBalance: Prisma.Decimal, reach: OfficeReach = null) {
    const [trips, charters, paid] = await Promise.all([
      fetchTrips(db, officeId, undefined, reach?.trips),
      fetchCharters(db, officeId, undefined, reach?.charters),
      db.busOfficePayment.aggregate({ where: { officeId, voidedAt: null, ...reach?.payments }, _sum: { amount: true } }),
    ]);
    // The opening balance is the whole company's: counted only for whoever sees everything.
    const opening = reach ? 0 : toHalalas(openingBalance);
    const due = trips.reduce((sum, trip) => sum + dueOf(trip.legs).due, 0) + charters.reduce((sum, row) => sum + charterDue(row), 0);
    const payments = toHalalas(paid._sum.amount ?? 0);
    return { openingBalance: toSar(opening), due: toSar(due), paid: toSar(payments), balance: toSar(opening + due - payments), trips: trips.length };
  }

  /** The running balance alone (for the vouchers form's «الرصيد قبل السند»). */
  async officeBalance(officeId: string, actor?: ScopeUser) {
    const office = await this.prisma.busOffice.findUnique({ where: { id: officeId }, select: { openingBalance: true } });
    if (!office) return null;
    await fillContractRent(this.prisma, { bus: { officeId } });
    return (await this.runningAccount(this.prisma, officeId, office.openingBalance, await this.reachOf(actor))).balance;
  }

  /**
   * Sets a trip's rent and the expenses taken off it; the statements and the trip's account read them live, so they follow at
   * once. Once the trip's account is closed only the owner changes the rent, and the difference in profit is posted to the
   * branches as an adjustment, the same as closing again after a reopen.
   */
  async updateTripCost(actor: { name?: string | null; permissions?: string[] }, tripId: string, { busRentalPrice, wholeJourney, ...cost }: UpdateTripCostDto) {
    const trip = await this.prisma.trip.findUnique({ where: { id: tripId }, select: { tripStatus: true, bus: { select: { officeId: true } } } });
    if (!trip) throw new NotFoundException('Trip not found');
    if (!trip.bus?.officeId) throw new ConflictException('باص هذه الرحلة لا يتبع مكتب باصات');
    if (trip.tripStatus === 'CANCELLED') throw new ConflictException('هذه الرحلة ملغاة');

    // A round trip's line: the rent typed is the whole journey's, shared between the legs as one bill.
    const back = wholeJourney ? await this.prisma.trip.findUnique({ where: { reverseOfTripId: tripId }, select: { id: true, busRentalPrice: true, busCost: { select: { tripId: true } } } }) : null;
    if (back) return this.updateJourneyCost(actor, tripId, back, busRentalPrice, cost);

    await this.prisma.$transaction(async (tx) => {
      if (busRentalPrice !== undefined) {
        // The rent is part of the profit already posted once the account is closed.
        const current = await tx.trip.findUniqueOrThrow({
          where: { id: tripId },
          select: { busRentalPrice: true, financeClosedAt: true, reverseOfTripId: true, reverseOf: { select: { financeClosedAt: true } } },
        });
        const changed = current.busRentalPrice === null || !current.busRentalPrice.equals(busRentalPrice);
        const closed = !!(current.financeClosedAt || current.reverseOf?.financeClosedAt);
        const byOwner = !!actor.permissions?.includes('owner.confirm');
        if (changed && !(closed && byOwner)) await assertTripAccountOpen(tx, tripId, 'تعديل إيجار الباص');
        // Typed here, the rent is the trip's own from now on: the price tables no longer replace it. A leg of a split
        // round-trip rent leaves the split, and the other leg keeps its half as its own price.
        await tx.trip.update({ where: { id: tripId }, data: { busRentalPrice, busRentManual: true, busRentRoundTotal: null } });
        const outboundId = current.reverseOfTripId ?? tripId;
        const split = await tx.trip.findUnique({ where: { id: outboundId }, select: { busRentRoundTotal: true } });
        if (changed && split?.busRentRoundTotal) {
          await tx.trip.updateMany({ where: { OR: [{ id: outboundId }, { reverseOfTripId: outboundId }] }, data: { busRentManual: true, busRentRoundTotal: null } });
        }
        if (changed && closed) await this.tripAccounts.postProfit(tx, current.reverseOfTripId ?? tripId, { at: new Date(), byName: actor.name ?? null });
      }
      await tx.tripBusCost.upsert({ where: { tripId }, create: { tripId, ...cost }, update: cost });
    }, TX_OPTIONS);
    return { success: true };
  }

  /**
   * The rent and expenses of a round trip billed as one line: the rent becomes the journey's round-trip total (the way there
   * takes half and the way back the rest, as the trip form's «سعر ذهاب وعودة» does), and the expenses sit on the way there.
   */
  private async updateJourneyCost(
    actor: { name?: string | null; permissions?: string[] },
    tripId: string,
    back: { id: string; busRentalPrice: Prisma.Decimal | null; busCost: { tripId: string } | null },
    busRentalPrice: number | undefined,
    cost: Omit<UpdateTripCostDto, 'busRentalPrice' | 'wholeJourney'>,
  ) {
    await this.prisma.$transaction(async (tx) => {
      if (busRentalPrice !== undefined) {
        const current = await tx.trip.findUniqueOrThrow({ where: { id: tripId }, select: { busRentalPrice: true, financeClosedAt: true } });
        const total = new Prisma.Decimal(busRentalPrice);
        const before = (current.busRentalPrice ?? new Prisma.Decimal(0)).add(back.busRentalPrice ?? 0);
        const changed = current.busRentalPrice === null || back.busRentalPrice === null || !before.equals(total);
        const closed = !!current.financeClosedAt;
        const byOwner = !!actor.permissions?.includes('owner.confirm');
        if (changed && !(closed && byOwner)) await assertTripAccountOpen(tx, tripId, 'تعديل إيجار الباص');
        if (changed) {
          await tx.trip.update({ where: { id: tripId }, data: { busRentalPrice: outboundShare(total), busRentManual: true, busRentRoundTotal: total } });
          await tx.trip.update({ where: { id: back.id }, data: { busRentalPrice: returnShare(total), busRentManual: false, busRentRoundTotal: null } });
          if (closed) await this.tripAccounts.postProfit(tx, tripId, { at: new Date(), byName: actor.name ?? null });
        }
      }
      await tx.tripBusCost.upsert({ where: { tripId }, create: { tripId, ...cost }, update: cost });
      // The line's expenses now sit on the way there alone, so they are not counted twice.
      if (back.busCost) await tx.tripBusCost.update({ where: { tripId: back.id }, data: { driverExpense: 0, delegationExpense: 0, notes: null } });
    }, TX_OPTIONS);
    return { success: true };
  }

  async addPayment(actorId: string, officeId: string, dto: CreateOfficePaymentDto) {
    const paidAt = new Date(`${dto.paidAt}T00:00:00.000Z`);
    if (paidAt.toISOString().slice(0, 10) !== dto.paidAt) throw new BadRequestException('تاريخ السداد غير صحيح');

    return this.prisma.$transaction(async (tx) => {
      // One payment per office at a time, so two employees cannot both settle the same balance.
      const [office] = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "BusOffice" WHERE "id" = ${officeId} FOR UPDATE`;
      if (!office) throw new NotFoundException('مكتب الباصات غير موجود');

      // On the running account (an advance, a lump sum) a payment is not capped by one month's remaining; it sits in the month it was paid.
      const onAccount = !!dto.onAccount;
      if (!onAccount) {
        const [trips, charters, active] = await Promise.all([
          fetchMonthTrips(tx, officeId, dto.month),
          fetchCharters(tx, officeId, monthDays(dto.month, dto.month)),
          tx.busOfficePayment.findMany({ where: { officeId, month: dto.month, voidedAt: null, onAccount: false }, select: { amount: true } }),
        ]);
        const due = trips.reduce((sum, trip) => sum + dueOf(trip.legs).due, 0) + charters.reduce((sum, row) => sum + charterDue(row), 0);
        const paid = active.reduce((sum, p) => sum + toHalalas(p.amount), 0);
        if (toHalalas(dto.amount) > due - paid) {
          throw new ConflictException(`المبلغ يتجاوز المتبقي لهذا الشهر (${toSar(Math.max(0, due - paid))} ر.س). للدفعة المقدمة أو الدفعة على الحساب اختر «على الحساب»`);
        }
      }
      return tx.busOfficePayment.create({
        data: {
          officeId,
          onAccount,
          month: onAccount ? dto.paidAt.slice(0, 7) : dto.month,
          amount: dto.amount,
          method: dto.method,
          paidAt,
          reference: dto.reference || null,
          notes: dto.notes || null,
          createdById: actorId,
        },
      });
    }, TX_OPTIONS);
  }

  async voidPayment(id: string, reason: string, actor?: ScopeUser) {
    const reach = await this.reachOf(actor);
    const payment = await this.prisma.busOfficePayment.findFirst({ where: { id, ...reach?.payments } });
    if (!payment) throw new NotFoundException('السداد غير موجود');
    if (payment.voidedAt) throw new ConflictException('هذا السداد ملغى مسبقًا');
    await this.prisma.busOfficePayment.update({ where: { id }, data: { voidedAt: new Date(), voidReason: reason } });
    return { success: true };
  }
}
