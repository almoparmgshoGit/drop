import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { AccountCategoryGroup, AccountParty, EntrySettlement, Prisma, TripStage, TripStatus } from '@prisma/client';
import { InvoiceLedgerService } from '../../common/services/invoice-ledger.service';
import { PrismaService } from '../../common/services/prisma.service';
import { vatInside } from '../../common/utils/invoice.util';
import { halalas, hotelBookingCost, hotelCostByType, MONEY_COLLECTION_METHODS, MoneyCollectionMethod, netBookingFigures } from '../../common/utils/payment.util';
import { riyadhDate, riyadhDayRange, riyadhDaysRange, riyadhMonthRange } from '../../common/utils/time.util';
import { journeyCodeOf } from '../../common/utils/trip-code.util';
import { journeyStage, tripStageView } from '../../common/utils/trip-stage.util';
import { legOwed } from '../../common/utils/journey-money.util';
import { fillContractRent } from '../../common/utils/contract-rent.util';
import { CashActor, CashService, readInvoiceFiles, UploadedInvoice } from '../cash/cash.service';
import { incomeView } from '../cash/crew-money.service';
import { EXPENSE_CATEGORY_LABELS } from '../closings/general-expenses.service';
import { AccountView, CreateCategoryDto, CreateEntryDto, TripAccountsQuery, UpdateCategoryDto, UpdateTaxFlagsDto } from './trip-accounts.dto';
import { cityTripWhere, servedCity } from '../../common/utils/branch-city.util';
import { branchLimitOf, FINANCE_ALL_BRANCHES, ScopedActor } from '../../common/utils/branch-scope.util';
import { assertCityMonthOpen } from '../closings/period-lock';
import { loadCityAccess, scopedCityIds } from '../../common/utils/city-scope.util';
import { assertTripUnlocked, hiddenJourneyIds } from '../../common/utils/trip-account-lock.util';
import { ENTRY_BOX_INCLUDE, ENTRY_METHOD_LABELS, entryMethodOf, entryPartyName } from './trip-entry-payment.util';

const DAY_MS = 24 * 60 * 60 * 1000;
const BY_TRIP_LIMIT = 100;
const sar = (value: number) => Math.round(value) / 100;
const AUTOMATIC_GROUPS: AccountCategoryGroup[] = ['HOTEL', 'BUS'];
const POSTING_TX_OPTIONS = { timeout: 20_000 };

const ACCOUNT_SELECT = {
  id: true,
  tripCode: true,
  origin: true,
  destination: true,
  departureTime: true,
  tripStatus: true,
  executedAt: true,
  stage: true,
  stageAt: true,
  stageByName: true,
  financeClosedAt: true,
  financeClosedByName: true,
  totalSeats: true,
  busRentalPrice: true,
  bookings: {
    select: {
      status: true,
      source: true,
      branchId: true,
      marketerId: true,
      totalPrice: true,
      /** Wallet credit for a stopped ticket: a credit note on the sale, so it comes off the ticket revenue. */
      compensation: { select: { amount: true } },
      refundAmount: true,
      payment: { select: { amount: true, walletAmount: true, status: true } },
      collections: { select: { amount: true } },
      /** إسناد التحصيل: who is charged with collecting what the booking still owes (the trips list's «المتبقي للتحصيل»). */
      id: true,
      groupReference: true,
      collectionAssigneeId: true,
      marketerApproval: true,
      collectionAssigneeName: true,
      collectionAssignee: { select: { name: true } },
      externalRefunded: true,
      heldForCustomer: true,
      cashMovements: { where: { type: 'BOOKING_REFUND' as const }, select: { amount: true } },
      _count: { select: { passengers: { where: { cancelled: false } } } },
      /** دمج رحلتين: a merge that kept the money on the merged trip counts this booking there, not on the bus it now rides. */
      merge: { select: { money: true, sourceTripId: true, status: true } },
    },
  },
  hotelBookings: {
    where: { status: 'CONFIRMED' as const },
    select: {
      id: true,
      nightlyRate: true,
      privateNightlyRate: true,
      earlyCheckIn: true,
      earlyCheckInRate: true,
      rateUnit: true,
      extraCost: true,
      checkIn: true,
      checkOut: true,
      hasTaxInvoice: true,
      hotel: { select: { name: true } },
      rooms: { select: { type: true, _count: { select: { occupants: true } } } },
    },
  },
  accountEntries: { where: { voidedAt: null }, select: { amount: true, chargedTo: true, settlement: true, hotelExtra: true, category: { select: { group: true } } } },
  // Settled custodies count by what was spent; an open one by the expenses its holder entered so far (قيد التسوية).
  custodies: {
    select: {
      number: true,
      status: true,
      purpose: true,
      spentAmount: true,
      recipientName: true,
      settledAt: true,
      expenses: { where: { voidedAt: null }, select: { amount: true, category: { select: { group: true } } } },
    },
  },
  /** Expenses recorded on the expenses page or by a posted payment voucher with this trip named: the trip's own costs (approved ones only). */
  generalExpenses: { where: { voidedAt: null, status: 'APPROVED' }, select: { amount: true } },
  /** Income the crew recorded on the bus (extra luggage and the like): revenue from the moment it is recorded, cash or card. */
  incomes: { where: { voidedAt: null }, select: { amount: true } },
} satisfies Prisma.TripSelect;

type AccountTrip = Prisma.TripGetPayload<{ select: typeof ACCOUNT_SELECT }>;

/**
 * دمج رحلتين with «المال يبقى على الرحلة الأصلية»: the moved bookings ride the target bus but their money stays on the trip they
 * were merged from. Every trip loaded here (and its legs) gets its bookings put right: such bookings leave the bus's trip and
 * come back to their merged trip's account.
 */
async function withMergeMoney<T extends object>(db: Pick<Prisma.TransactionClient, 'booking'>, roots: T[]): Promise<T[]> {
  const trips: { id: string; bookings: AccountTrip['bookings'] }[] = [];
  const seen = new Set<object>();
  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    const row = node as Record<string, unknown>;
    if (typeof row.id === 'string' && Array.isArray(row.bookings)) trips.push(row as unknown as { id: string; bookings: AccountTrip['bookings'] });
    for (const key of ['reverseTrip', 'reverseOf']) visit(row[key]);
  };
  roots.forEach(visit);
  if (!trips.length) return roots;
  const kept = (booking: AccountTrip['bookings'][number]) => booking.merge?.status === 'DONE' && booking.merge.money === 'SOURCE';
  const ids = [...new Set(trips.map((trip) => trip.id))];
  const back = await db.booking.findMany({
    where: { merge: { money: 'SOURCE', status: 'DONE', sourceTripId: { in: ids } } },
    select: ACCOUNT_SELECT.bookings.select,
  });
  for (const trip of trips) {
    const own = trip.bookings.filter((booking) => !kept(booking) || booking.merge?.sourceTripId === trip.id);
    const have = new Set(own.map((booking) => booking.id));
    trip.bookings = [...own, ...back.filter((booking) => booking.merge?.sourceTripId === trip.id && !have.has(booking.id))];
  }
  return roots;
}

/** One employee's takings on a trip at one branch, in riyals, by method; otherBranch is the part for another branch's bookings. */
type Collector = {
  key: string;
  name: string;
  branchName: string | null;
  cash: number;
  network: number;
  transfer: number;
  online: number;
  total: number;
  otherBranch: number;
};

/** A journey's legs added up per employee and branch. */
function mergeCollectors(rows: Collector[]): Collector[] {
  const byKey = new Map<string, Collector>();
  for (const row of rows) {
    const lead = byKey.get(row.key);
    if (!lead) {
      byKey.set(row.key, { ...row });
      continue;
    }
    for (const field of ['cash', 'network', 'transfer', 'online', 'total', 'otherBranch'] as const) lead[field] = sar(halalas(lead[field]) + halalas(row[field]));
  }
  return [...byKey.values()].sort((a, b) => b.total - a.total);
}

type PostedLine = { chargedTo: AccountParty; settlement: EntrySettlement; hotelExtra: boolean };

/** A line posted to a hotel that pays its bill (paid now, in advance or named سداد), as opposed to an addition to it. */
const hotelPayment = (line: PostedLine) => line.chargedTo === 'HOTEL' && !line.hotelExtra;

/**
 * A line that sits inside a bill the account already counts, so adding it would count it twice: anything posted to the bus
 * company comes out of its rent, and a hotel payment is offset against the hotel's bill. A cancelled trip owes no hotel
 * bill, so what was paid to its hotel is a cost of its own.
 */
const insideBill = (line: PostedLine, live: boolean) => line.chargedTo === 'BUS_COMPANY' || (live && hotelPayment(line));

/** Each party's side of one trip's lines, in halalas. */
function partyTotals(lines: (PostedLine & { amount: Prisma.Decimal; group: AccountCategoryGroup })[], rent: number, hotelBills: number) {
  const parties = {
    BUS_COMPANY: { amount: 0, dueMonthEnd: 0, prepaid: 0 },
    HOTEL: { amount: 0, dueMonthEnd: 0, prepaid: 0 },
    OFFICE: { amount: 0, dueMonthEnd: 0, prepaid: 0 },
  };
  for (const line of lines) {
    if (line.group === 'INCOME') continue;
    const amount = halalas(line.amount);
    const party = parties[line.chargedTo];
    party.amount += amount;
    if (line.settlement === 'DUE_MONTH_END') party.dueMonthEnd += amount;
    // A hotel's payments, whenever made, come off its bill; for the other parties this is what was paid ahead.
    if (line.chargedTo === 'HOTEL' ? hotelPayment(line) : line.settlement === 'PREPAID') party.prepaid += amount;
  }
  const hotelExtras = parties.HOTEL.amount - parties.HOTEL.prepaid;
  return {
    busCompany: {
      rent: sar(rent),
      /** Paid by the office on the company's behalf or ahead of the rent; it comes out of what the company is owed. */
      deducted: sar(parties.BUS_COMPANY.amount),
      balance: sar(rent - parties.BUS_COMPANY.amount),
      dueMonthEnd: sar(parties.BUS_COMPANY.dueMonthEnd),
      prepaid: sar(parties.BUS_COMPANY.prepaid),
    },
    hotel: {
      bills: sar(hotelBills),
      /** Fines and extras beyond the room bills. */
      extras: sar(hotelExtras),
      prepaid: sar(parties.HOTEL.prepaid),
      balance: sar(hotelBills + hotelExtras - parties.HOTEL.prepaid),
      dueMonthEnd: sar(parties.HOTEL.dueMonthEnd),
    },
    office: { amount: sar(parties.OFFICE.amount), dueMonthEnd: sar(parties.OFFICE.dueMonthEnd), prepaid: sar(parties.OFFICE.prepaid) },
    dueMonthEnd: sar(parties.BUS_COMPANY.dueMonthEnd + parties.HOTEL.dueMonthEnd + parties.OFFICE.dueMonthEnd),
    prepaid: sar(parties.BUS_COMPANY.prepaid + parties.HOTEL.prepaid + parties.OFFICE.prepaid),
  };
}

/** A DR journey: the way there with its way back, whose money is one account. */
const JOURNEY_SELECT = {
  ...ACCOUNT_SELECT,
  codeNumber: true,
  codePeriod: true,
  accountLock: { select: { tripId: true } },
  reverseTrip: { select: ACCOUNT_SELECT },
} satisfies Prisma.TripSelect;

/**
 * What one booking adds to the ticket revenue, in halalas: its price (already less any ticket cancelled on its own) less a
 * compensation credited on it, or, once cancelled, only the money kept. Credit notes are covered either way.
 */
export function soldOf(booking: AccountTrip['bookings'][number]) {
  const kept = netBookingFigures(booking).held;
  if (booking.status === 'CANCELLED') return kept;
  return halalas(booking.totalPrice) - halalas(booking.compensation?.amount ?? 0);
}

/** Whose column a booking's sale belongs to in the branch statements: the app's, its branch's, or the head office's. */
export const APP_COLUMN = 'APP';
export const HQ_COLUMN = 'HQ';
/** A journey nobody sold: its result is the company's, shared out in the settlement like head-office costs. */
export const SHARED_COLUMN = 'SHARED';
/** A marketer's own booking (no branch) is the marketers' channel, «المسوّقون», not the head office's. */
export const MARKETERS_COLUMN = 'MARKETERS';
export const columnOf = (booking: { source: string; branchId: string | null; marketerId?: string | null }) =>
  booking.source === 'APP' ? APP_COLUMN : booking.branchId ?? (booking.marketerId ? MARKETERS_COLUMN : HQ_COLUMN);

/** Shares `total` by `weights`, rounding so the parts add up to it exactly (the largest weight takes the halalas left over). */
export function shareOut(total: number, weights: Map<string, number>) {
  const sum = [...weights.values()].reduce((a, b) => a + b, 0);
  const parts = new Map<string, number>();
  if (sum <= 0) return parts;
  let given = 0;
  let largest = '';
  for (const [key, weight] of weights) {
    const part = Math.round((total * weight) / sum);
    parts.set(key, part);
    given += part;
    if (!largest || weight > weights.get(largest)!) largest = key;
  }
  parts.set(largest, parts.get(largest)! + total - given);
  return parts;
}

/** What runningExpenses reads from a trip. */
export const RUNNING_EXPENSES_SELECT = {
  tripStatus: true,
  accountEntries: { where: { voidedAt: null }, select: { amount: true, chargedTo: true, settlement: true, hotelExtra: true, category: { select: { group: true } } } },
  custodies: {
    select: { status: true, spentAmount: true, expenses: { where: { voidedAt: null }, select: { amount: true, category: { select: { group: true } } } } },
  },
  generalExpenses: { where: { voidedAt: null, status: 'APPROVED' }, select: { amount: true } },
} satisfies Prisma.TripSelect;

/**
 * A trip's own spending in halalas beyond the bus rent and the hotel bills, as its account and its inventory (جرد الرحلة)
 * count it: the lines entered on it (those inside the rent or a prepaid hotel bill left out), its custodies (a settled one by
 * what was spent, an open one by the expenses entered on it so far, «قيد التسوية»), and the general expenses recorded with
 * this trip named (the expenses page, posted payment vouchers), by column. Every expense sits in exactly one of these
 * sources, so nothing counts twice. hotelExtras are lines posted to a hotel (a fine, an extra); enteredIncome is the income
 * lines entered on the account; pendingCustody and general are the parts of the columns from open custodies and general expenses.
 */
export function runningExpenses(trip: Prisma.TripGetPayload<{ select: typeof RUNNING_EXPENSES_SELECT }>) {
  const live = trip.tripStatus !== TripStatus.CANCELLED;
  const counted = trip.accountEntries.filter((entry) => !insideBill(entry, live));
  const entered = (group: AccountCategoryGroup) =>
    counted.filter((entry) => entry.chargedTo === 'OFFICE' && entry.category.group === group).reduce((sum, entry) => sum + halalas(entry.amount), 0);
  const hotelExtras = counted.filter((entry) => entry.chargedTo === 'HOTEL' && entry.category.group !== 'INCOME').reduce((sum, entry) => sum + halalas(entry.amount), 0);
  // A settled custody spreads over the columns of its expenses; whatever was settled without a line stays under other.
  // An open custody counts only the expenses entered on it: what it will finally spend is known at its settlement.
  const fromCustody = { DRIVER: 0, ADMIN: 0, OTHER: 0 };
  let pendingCustody = 0;
  for (const row of trip.custodies) {
    const settled = row.status === 'SETTLED';
    let unlisted = halalas(row.spentAmount ?? 0);
    for (const expense of row.expenses) {
      const amount = halalas(expense.amount);
      unlisted -= amount;
      if (!settled) pendingCustody += amount;
      const group = expense.category.group;
      if (group === 'DRIVER' || group === 'ADMIN') fromCustody[group] += amount;
      else fromCustody.OTHER += amount;
    }
    if (settled) fromCustody.OTHER += Math.max(0, unlisted);
  }
  // A general expense named on the trip has no driver/admin column of its own: it sits under other.
  const general = trip.generalExpenses.reduce((sum, row) => sum + halalas(row.amount), 0);
  return {
    driver: entered('DRIVER') + fromCustody.DRIVER,
    admin: entered('ADMIN') + fromCustody.ADMIN,
    other: entered('OTHER') + fromCustody.OTHER + general,
    hotelExtras,
    enteredIncome: entered('INCOME'),
    pendingCustody,
    general,
  };
}

/**
 * Sold value rather than cash in hand: a seat sold and not yet collected is still the trip's revenue,
 * and only what was kept counts from a cancelled booking. Collections are tracked beside it.
 *
 * TripBusCost is left out on purpose: its driver and delegation expenses are deducted from what the
 * bus office is owed, so they are already inside the rent. Adding them would count them twice.
 */
function accountFigures(trip: AccountTrip) {
  const live = trip.tripStatus !== TripStatus.CANCELLED;
  let tickets = 0;
  let collected = 0;
  let remaining = 0;
  let passengers = 0;
  for (const booking of trip.bookings) {
    const figures = netBookingFigures(booking);
    collected += figures.held;
    remaining += figures.remaining;
    tickets += soldOf(booking);
    if (booking.status !== 'CANCELLED') passengers += booking._count.passengers;
  }
  const { driver, admin, other, hotelExtras, enteredIncome } = runningExpenses(trip);

  // A cancelled trip does not run, so the bus and the hotels are not owed for it.
  const bus = live ? halalas(trip.busRentalPrice ?? 0) : 0;
  const hotels = (live ? trip.hotelBookings.reduce((sum, booking) => sum + hotelBookingCost(booking), 0) : 0) + hotelExtras;
  const otherIncome = enteredIncome + trip.incomes.reduce((sum, row) => sum + halalas(row.amount), 0);
  const expenses = hotels + bus + driver + admin + other;
  return { tickets, otherIncome, revenue: tickets + otherIncome, hotels, bus, driver, admin, other, expenses, net: tickets + otherIncome - expenses, collected, remaining, passengers };
}

type Figures = ReturnType<typeof accountFigures>;

/**
 * The DR journey's account: revenue and expenses of the way there (D) and the way back (R) together. Each leg keeps its own
 * manifest and its own entries, but the journey is what earns or loses.
 */
function journeyFigures(legs: AccountTrip[]): Figures {
  const all = legs.map(accountFigures);
  const sum = (key: keyof Figures) => all.reduce((total, figures) => total + figures[key], 0);
  return {
    tickets: sum('tickets'),
    otherIncome: sum('otherIncome'),
    revenue: sum('revenue'),
    hotels: sum('hotels'),
    bus: sum('bus'),
    driver: sum('driver'),
    admin: sum('admin'),
    other: sum('other'),
    expenses: sum('expenses'),
    net: sum('net'),
    collected: sum('collected'),
    remaining: sum('remaining'),
    passengers: sum('passengers'),
  };
}

/**
 * What each assigned employee still has to collect on these legs (إسناد التحصيل), largest first. Grouped by the employee's
 * account, and a journey of several records on these legs counts as one booking.
 */
function assignedRemaining(legs: AccountTrip[]) {
  const byUser = new Map<string, { name: string; journeys: Set<string>; remaining: number }>();
  for (const leg of legs) {
    for (const booking of leg.bookings) {
      if (!booking.collectionAssigneeId) continue;
      // Counted as the collection list counts it: live unpaid records only, no cancellation review, no marketer booking awaiting approval.
      const owed = booking.marketerApproval === 'PENDING' ? 0 : legOwed(booking);
      if (owed <= 0) continue;
      const row = byUser.get(booking.collectionAssigneeId) ?? { name: booking.collectionAssignee?.name ?? booking.collectionAssigneeName ?? 'موظف', journeys: new Set<string>(), remaining: 0 };
      row.journeys.add(booking.groupReference ?? booking.id);
      row.remaining += owed;
      byUser.set(booking.collectionAssigneeId, row);
    }
  }
  return [...byUser.values()]
    .sort((x, y) => y.remaining - x.remaining)
    .map((row) => ({ name: row.name, bookings: row.journeys.size, remaining: sar(row.remaining) }));
}

/** A way back counts once it ran or sold; one cancelled with nothing on it is left out of the journey. */
function legsOf(trip: AccountTrip & { reverseTrip: AccountTrip | null }) {
  const back = trip.reverseTrip;
  const counts = back && (back.tripStatus !== 'CANCELLED' || back.bookings.length > 0 || back.accountEntries.length > 0 || back.custodies.length > 0 || back.generalExpenses.length > 0 || back.incomes.length > 0);
  return counts ? [trip, back] : [trip];
}

/** A leg is over once its one status is منفذة or ملغاة: the same word every other screen shows, not boarding having closed. */
const legEnded = (leg: { stage: TripStage }) => leg.stage === 'EXECUTED' || leg.stage === 'CANCELLED';
const ENDED_LEG: Prisma.TripWhereInput = { stage: { in: ['EXECUTED', 'CANCELLED'] } };

export type ClosingState = 'OPEN' | 'AWAITING_CLOSE' | 'CLOSED';

/** Where a DR journey is in its financial closing: still running, executed and waiting for the office to close it, or closed. */
function closingOf(outbound: { financeClosedAt: Date | null }, legs: { stage: TripStage }[]): ClosingState {
  if (outbound.financeClosedAt) return 'CLOSED';
  return legs.every(legEnded) ? 'AWAITING_CLOSE' : 'OPEN';
}

/** The same as closingOf, as a query on the way there; a way back that never ran does not hold the journey open. */
const CLOSING_WHERE: Record<ClosingState, Prisma.TripWhereInput> = {
  CLOSED: { financeClosedAt: { not: null } },
  AWAITING_CLOSE: { financeClosedAt: null, AND: [ENDED_LEG, { OR: [{ reverseTrip: null }, { reverseTrip: ENDED_LEG }] }] },
  OPEN: { financeClosedAt: null, OR: [{ NOT: ENDED_LEG }, { reverseTrip: { NOT: ENDED_LEG } }] },
};

/** A trip merged into another that kept its bookings' money (دمج رحلتين): its account still carries them. */
const MERGED_WITH_MONEY: Prisma.TripWhereInput = { tripStatus: 'CANCELLED', mergesOut: { some: { status: 'DONE', money: 'SOURCE' } } };

/** A cancelled trip only belongs on the accounts page if money was spent or kept on it, or its way back still runs. */
const ON_ACCOUNTS_PAGE: Prisma.TripWhereInput = {
  OR: [
    { tripStatus: { in: ['PUBLISHED', 'COMPLETED'] } },
    { tripStatus: 'CANCELLED', accountEntries: { some: { voidedAt: null } } },
    { tripStatus: 'CANCELLED', custodies: { some: { status: 'SETTLED' } } },
    { tripStatus: 'CANCELLED', generalExpenses: { some: { voidedAt: null, status: 'APPROVED' } } },
    { tripStatus: 'CANCELLED', reverseTrip: { tripStatus: { in: ['PUBLISHED', 'COMPLETED'] } } },
    MERGED_WITH_MONEY,
    { tripStatus: 'CANCELLED', reverseTrip: MERGED_WITH_MONEY },
  ],
};

const figuresInSar = (figures: Figures) => ({
  tickets: sar(figures.tickets),
  otherIncome: sar(figures.otherIncome),
  revenue: sar(figures.revenue),
  hotels: sar(figures.hotels),
  bus: sar(figures.bus),
  driver: sar(figures.driver),
  admin: sar(figures.admin),
  other: sar(figures.other),
  expenses: sar(figures.expenses),
  net: sar(figures.net),
  collected: sar(figures.collected),
  remaining: sar(figures.remaining),
  passengers: figures.passengers,
});

/** The instants a view covers. A week here runs Saturday to Friday. */
function viewRange(view: Exclude<AccountView, 'trip'>, date: string) {
  const day = riyadhDayRange(date);
  if (!day) throw new BadRequestException('التاريخ غير صحيح');
  if (view === 'day') return { gte: day.start, lt: day.end };
  if (view === 'month') return riyadhMonthRange(date.slice(0, 7));
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  const start = new Date(day.start.getTime() - ((weekday + 1) % 7) * DAY_MS);
  return { gte: start, lt: new Date(start.getTime() + 7 * DAY_MS) };
}

/** A chosen period (from/to, both included) for the month view; capped so one request cannot sweep years of trips. */
const MAX_PERIOD_DAYS = 366;
function daysRange(from: string, to: string) {
  const range = riyadhDaysRange(from, to);
  if (!range) throw new BadRequestException('التاريخ غير صحيح');
  if (range.lt.getTime() - range.gte.getTime() > MAX_PERIOD_DAYS * DAY_MS) throw new BadRequestException('الفترة أطول من سنة');
  return range;
}

/** What closing a journey reads from each of its legs. */
const JOURNEY_LEG_SELECT = { id: true, tripCode: true, stage: true, tripStatus: true, busRentalPrice: true, bus: { select: { officeId: true } } } satisfies Prisma.TripSelect;

/** An empty rent was never recorded; a zero was (a bus with no rent). A cancelled leg owes none. */
export const rentMissing = (leg: { tripStatus: TripStatus; busRentalPrice: Prisma.Decimal | null }) => leg.tripStatus !== 'CANCELLED' && leg.busRentalPrice === null;

/** A closing without the bus rent posts a profit that is not there, so it waits until the rent of every leg is recorded. */
export function assertRentRecorded(legs: { tripCode: string; tripStatus: TripStatus; busRentalPrice: Prisma.Decimal | null }[]) {
  const missing = legs.filter(rentMissing).map((leg) => leg.tripCode);
  if (missing.length) {
    throw new ConflictException(`لا يُغلق حساب الرحلة ماليًا قبل تسجيل إيجار الباص (${missing.join('، ')})؛ سجّل الإيجار، أو «بلا إيجار» إن كان الباص ملكًا للشركة`);
  }
}

/** Paid lines with no payment method: recorded before it was asked for of every party. */
const WITHOUT_METHOD = { voidedAt: null, method: null, settlement: { not: 'DUE_MONTH_END' }, category: { group: { not: 'INCOME' } } } satisfies Prisma.TripAccountEntryWhereInput;
const WITHOUT_METHOD_LIMIT = 300;

@Injectable()
export class TripAccountsService {
  constructor(
    private prisma: PrismaService,
    private ledger: InvoiceLedgerService,
    private cash: CashService,
  ) {}

  /**
   * The box a trip expense paid in cash leaves, whoever it was paid to: the recorder's own open cashier box, else the main
   * box of their branch when they run it. With no box the cash would leave nowhere, so it is refused and they say how it was
   * really paid.
   */
  private async entryDrawer(tx: Prisma.TransactionClient, actor: CashActor) {
    const own = await tx.cashSession.findFirst({ where: { holderId: actor.userId, kind: 'CASHIER', status: 'OPEN' }, select: { branchId: true } });
    const branchId = own?.branchId ?? (await tx.user.findUnique({ where: { id: actor.userId }, select: { branchId: true } }))?.branchId;
    const box = branchId ? await this.cash.generalExpenseDrawer(tx, actor, branchId) : null;
    if (!box) throw new ConflictException('ليس لك صندوق مفتوح ليُخصم منه المبلغ النقدي؛ افتح صندوقك أولًا، أو اختر شبكة أو تحويل إن دُفع بهما');
    return box;
  }

  /**
   * The accounts page: a locked journey the caller may not see keeps its row, with its number and the lock only, and counts
   * in no total. The other reports read list() itself, with the journeys to leave out.
   */
  async listFor(query: TripAccountsQuery, actor: ScopedActor) {
    const { hiddenTrips, ...data } = await this.list(query, actor, await hiddenJourneyIds(this.prisma, actor));
    const items = [...data.items.map((item) => ({ ...item, hidden: false as const })), ...hiddenTrips.map((trip) => ({ ...trip, hidden: true as const, locked: true }))];
    return { ...data, items: items.sort((a, b) => a.departureTime.getTime() - b.departureTime.getTime()) };
  }

  /** hidden: the journeys (their way there's ids) whose figures are left out everywhere, named apart in hiddenTrips. */
  async list(query: TripAccountsQuery, actor?: ScopedActor, hidden: ReadonlySet<string> = new Set()) {
    // «نطاق المدن»: an employee sees the accounts of their cities' trips only.
    const cities = actor?.userId ? await servedCity(this.prisma, actor) : null;
    // The trips their cities own (or the one city asked for, checked).
    const owners = await this.ownerCities(actor, query.cityId);
    // A trip whose bus has a price for its route shows that rent here without anyone entering it on the account.
    await fillContractRent(this.prisma, { busId: { not: null } });
    const view = query.view ?? 'trip';
    const date = query.date ?? riyadhDate(new Date());
    const range = view === 'trip' ? null : view === 'month' && query.from && query.to ? daysRange(query.from, query.to) : viewRange(view, date);

    const where: Prisma.TripWhereInput = {
      // One row per DR journey: a way back is counted inside the trip it returns from.
      reverseOfTripId: null,
      ...(range && { departureTime: range }),
      ...(query.destination && { destination: query.destination }),
      AND: [
        ...(query.closing ? [CLOSING_WHERE[query.closing]] : []),
        ...(query.q
          ? [{ OR: [{ tripCode: { contains: query.q, mode: 'insensitive' as const } }, { reverseTrip: { tripCode: { contains: query.q, mode: 'insensitive' as const } } }] }]
          : []),
        ON_ACCOUNTS_PAGE,
        ...(cities ? [cityTripWhere(cities)] : []),
        ...(owners ? [{ ownerCityId: { in: owners } }] : []),
      ],
    };

    const [trips, total, destinations, awaitingClose] = await Promise.all([
      this.prisma.trip.findMany({
        where,
        orderBy: { departureTime: view === 'trip' ? 'desc' : 'asc' },
        ...(view === 'trip' && { take: BY_TRIP_LIMIT }),
        select: JOURNEY_SELECT,
      }),
      this.prisma.trip.count({ where }),
      this.prisma.trip.findMany({ where: { tripStatus: { not: 'DRAFT' } }, distinct: ['destination'], select: { destination: true }, orderBy: { destination: 'asc' } }),
      // Whatever the period shown, the office sees how many executed trips still wait for their closing.
      this.prisma.trip.count({
        where: { reverseOfTripId: null, AND: [ON_ACCOUNTS_PAGE, CLOSING_WHERE.AWAITING_CLOSE, ...(cities ? [cityTripWhere(cities)] : []), ...(owners ? [{ ownerCityId: { in: owners } }] : [])] },
      }),
    ]);

    // "By trip" fetches the latest trips (newest first, capped), then lists them oldest → newest like every other view.
    if (view === 'trip') trips.reverse();
    await withMergeMoney(this.prisma, trips);
    const rows = trips.filter((trip) => !hidden.has(trip.id)).map((trip) => ({ trip, legs: legsOf(trip), figures: journeyFigures(legsOf(trip)) }));
    const revenue = rows.reduce((sum, row) => sum + row.figures.revenue, 0);
    const expenses = rows.reduce((sum, row) => sum + row.figures.expenses, 0);
    const best = rows.reduce<(typeof rows)[number] | null>((top, row) => (!top || row.figures.net > top.figures.net ? row : top), null);
    const now = new Date();
    // Money already earned, apart from trips still selling: the journeys whose way there has run, as the periodic report counts them.
    const executed = rows.filter((row) => {
      const first = row.legs.find((leg) => leg.tripStatus !== 'CANCELLED');
      return !!first && (first.tripStatus === 'COMPLETED' || !!first.executedAt);
    });

    return {
      view,
      date,
      range: range && { from: riyadhDate(range.gte), to: riyadhDate(new Date(range.lt.getTime() - 1)) },
      destinations: destinations.map((row) => row.destination),
      total,
      summary: {
        trips: rows.length,
        revenue: sar(revenue),
        expenses: sar(expenses),
        net: sar(revenue - expenses),
        executedTrips: executed.length,
        executedNet: sar(executed.reduce((sum, row) => sum + row.figures.net, 0)),
        unfinished: rows.filter((row) => row.trip.tripStatus === 'PUBLISHED' && row.trip.departureTime > now).length,
        best: best && { tripCode: best.trip.tripCode, net: sar(best.figures.net) },
        awaitingClose,
        hidden: trips.length - rows.length,
      },
      hiddenTrips: trips
        .filter((trip) => hidden.has(trip.id))
        .map((trip) => ({
          id: trip.id,
          tripCode: trip.tripCode,
          journeyCode: journeyCodeOf(trip),
          origin: trip.origin,
          destination: trip.destination,
          departureTime: trip.departureTime,
          tripStatus: trip.tripStatus,
          closing: closingOf(trip, legsOf(trip)),
        })),
      items: rows.map(({ trip, legs, figures }) => ({
        id: trip.id,
        tripCode: trip.tripCode,
        journeyCode: journeyCodeOf(trip),
        origin: trip.origin,
        destination: trip.destination,
        departureTime: trip.departureTime,
        tripStatus: trip.tripStatus,
        executedAt: trip.executedAt,
        /** The whole DR journey's status: executed only once every leg is. */
        stage: journeyStage(legs.map((leg) => leg.stage)),
        closing: closingOf(trip, legs),
        financeClosedAt: trip.financeClosedAt,
        financeClosedByName: trip.financeClosedByName,
        /** «مقفلة برقم سري»: shown beside the figures to whoever may see them. */
        locked: !!trip.accountLock,
        rentMissing: legs.some(rentMissing),
        // Each leg's own share, for the row that opens up into D and R.
        legs: legs.map((leg, index) => ({
          id: leg.id,
          tripCode: leg.tripCode,
          role: index === 0 ? 'OUTBOUND' : 'RETURN',
          departureTime: leg.departureTime,
          tripStatus: leg.tripStatus,
          stage: leg.stage,
          ...figuresInSar(accountFigures(leg)),
        })),
        ...figuresInSar(figures),
      })),
    };
  }

  /**
   * Profit on money actually received, for the trips list: what paid bookings brought in (after refunds), plus other income,
   * less the trip's costs as they stand. Unlike the accounts page's net, an unpaid seat adds nothing here yet.
   */
  async currentProfits(actor?: ScopedActor, cityId?: string) {
    const cities = actor?.userId ? await servedCity(this.prisma, actor) : null;
    const owners = await this.ownerCities(actor, cityId);
    // Without finance.all_branches the collectors column shows the money of the branches in reach only.
    const money = await branchLimitOf(this.prisma, actor, FINANCE_ALL_BRANCHES);
    const trips = await this.prisma.trip.findMany({
      where: {
        reverseOfTripId: null,
        OR: [{ tripStatus: { in: ['PUBLISHED', 'COMPLETED'] } }, { reverseTrip: { tripStatus: { in: ['PUBLISHED', 'COMPLETED'] } } }, MERGED_WITH_MONEY],
        AND: [...(cities ? [cityTripWhere(cities)] : []), ...(owners ? [{ ownerCityId: { in: owners } }] : [])],
      },
      select: JOURNEY_SELECT,
    });
    await withMergeMoney(this.prisma, trips);
    const hidden = await hiddenJourneyIds(this.prisma, actor);
    const profitOf = (figures: Figures) => {
      const paid = figures.collected + figures.otherIncome;
      // remaining: what its bookings still owe (المتبقي للتحصيل), for the trips list's optional column.
      return { collected: sar(figures.collected), remaining: sar(figures.remaining), expenses: sar(figures.expenses), profit: sar(paid - figures.expenses) };
    };
    const collectors = await this.collectorsByTrip(
      trips.flatMap((trip) => legsOf(trip).map((leg) => leg.id)),
      money.all ? undefined : money.branchIds.length ? money.branchIds : money.branchId,
    );
    // The journey's profit sits on its way there; the way back shows its own share and which journey it belongs to.
    return Object.fromEntries(
      trips.flatMap((trip): [string, object][] => {
        const legs = legsOf(trip);
        // A locked account shows its lock and nothing else, on both legs.
        if (hidden.has(trip.id)) {
          const lock = { hidden: true, journeyCode: journeyCodeOf(trip) };
          return [[trip.id, { ...lock, isJourney: legs.length > 1 }], ...(legs[1] ? [[legs[1].id, { ...lock, partOfTripId: trip.id }] as [string, object]] : [])];
        }
        const journey = {
          ...profitOf(journeyFigures(legs)),
          journeyCode: journeyCodeOf(trip),
          isJourney: legs.length > 1,
          collectors: mergeCollectors(legs.flatMap((leg) => collectors.get(leg.id) ?? [])),
          assigned: assignedRemaining(legs),
        };
        const back = legs[1];
        return [
          [trip.id, journey],
          ...(back ? ([[back.id, { ...profitOf(accountFigures(back)), journeyCode: journeyCodeOf(trip), partOfTripId: trip.id, collectors: collectors.get(back.id) ?? [], assigned: assignedRemaining([back]) }]] as [string, object][]) : []),
        ];
      }),
    );
  }

  /**
   * Who took each trip's money at a branch: every employee with the branch they took it at, by payment method,
   * and how much of it was for bookings made at another branch. Money paid in the app is a line of its own.
   */
  private async collectorsByTrip(tripIds: string[], onlyBranch?: string | string[] | null) {
    const result = new Map<string, Collector[]>();
    if (tripIds.length === 0) return result;
    // onlyBranch (an employee held to one branch): the money taken at that branch only; the app's online money belongs to
    // no branch, so only the head office (null) keeps it.
    const own = onlyBranch !== undefined;
    const [collections, online] = await Promise.all([
      this.prisma.bookingCollection.findMany({
        // Money taken in only: a salary deduction («غير محصّل بعد الرحلة») was nobody's collection.
        where: { booking: { tripId: { in: tripIds } }, method: { in: [...MONEY_COLLECTION_METHODS, 'ONLINE'] }, ...(own && { branchId: Array.isArray(onlyBranch) ? { in: onlyBranch } : onlyBranch }) },
        select: {
          amount: true,
          method: true,
          branchId: true,
          createdById: true,
          createdByName: true,
          branch: { select: { name: true } },
          booking: { select: { tripId: true, branchId: true } },
        },
      }),
      this.prisma.paymentTransaction.findMany({
        where: { type: 'CHARGE', status: 'SUCCEEDED', processedById: null, booking: { tripId: { in: tripIds } } },
        select: { amount: true, booking: { select: { tripId: true } } },
      }),
    ]).then(([rows, app]) => [rows, own && onlyBranch !== null ? [] : app] as const);
    const add = (tripId: string, key: string, base: Omit<Collector, 'cash' | 'network' | 'transfer' | 'online' | 'total' | 'otherBranch'>, amount: number, method: 'cash' | 'network' | 'transfer' | 'online', otherBranch: boolean) => {
      const list = result.get(tripId) ?? [];
      result.set(tripId, list);
      let row = list.find((item) => item.key === key);
      if (!row) list.push((row = { ...base, cash: 0, network: 0, transfer: 0, online: 0, total: 0, otherBranch: 0 }));
      row[method] = sar(halalas(row[method]) + amount);
      row.total = sar(halalas(row.total) + amount);
      if (otherBranch) row.otherBranch = sar(halalas(row.otherBranch) + amount);
    };
    const METHOD = { CASH: 'cash', NETWORK: 'network', TRANSFER: 'transfer' } as const;
    for (const row of collections) {
      // An app payment an edit moved between trips: it leaves one trip's online money and joins the other's.
      if (row.method === 'ONLINE') {
        add(row.booking.tripId, 'online', { key: 'online', name: 'التطبيق (دفع إلكتروني)', branchName: null }, halalas(row.amount), 'online', false);
        continue;
      }
      add(
        row.booking.tripId,
        `${row.createdById}:${row.branchId ?? ''}`,
        { key: `${row.createdById}:${row.branchId ?? ''}`, name: row.createdByName ?? 'موظف', branchName: row.branch?.name ?? null },
        halalas(row.amount),
        METHOD[row.method as keyof typeof METHOD],
        !!row.branchId && !!row.booking.branchId && row.branchId !== row.booking.branchId,
      );
    }
    for (const row of online) add(row.booking.tripId, 'online', { key: 'online', name: 'التطبيق (دفع إلكتروني)', branchName: null }, halalas(row.amount), 'online', false);
    // A collector whose payments all moved to another trip took nothing on this one.
    for (const [tripId, list] of result) result.set(tripId, list.filter((row) => row.cash || row.network || row.transfer || row.online).sort((a, b) => b.total - a.total));
    return result;
  }

  // ---------------------------------------------------------------- reach by trip

  /**
   * «نطاق المدن» on a single account, as the list applies it: the trip (or the journey it belongs to) has to run from or to
   * one of the employee's cities. A missing trip stays not found. No actor (an internal caller): no limit.
   */
  async assertTripInReach(actor: ScopedActor | null | undefined, tripId: string) {
    // A trip another city owns: its accounts are that city's (selling it is not managing its money).
    const owners = await this.ownerCities(actor);
    if (owners && (await this.prisma.trip.count({ where: { id: tripId, ownerCityId: { notIn: owners } } }))) throw new ForbiddenException('حساب هذه الرحلة يخص مدينة أخرى');
    const cities = actor?.userId ? await servedCity(this.prisma, actor) : null;
    if (!cities) return;
    const reach = await this.prisma.trip.count({
      where: { AND: [{ OR: [{ id: tripId }, { reverseTrip: { is: { id: tripId } } }, { reverseOf: { is: { id: tripId } } }] }, cityTripWhere(cities)] },
    });
    if (reach) return;
    if (await this.prisma.trip.count({ where: { id: tripId } })) throw new ForbiddenException('حساب هذه الرحلة خارج نطاق مدنك');
  }

  /** The trip in reach, and its account not locked to them («قفل حساب الرحلة برقم سري»): asked by every route on an account. */
  async assertTripReach(actor: ScopedActor | null | undefined, tripId: string, options: { opening?: boolean } = {}) {
    await this.assertTripInReach(actor, tripId);
    await assertTripUnlocked(this.prisma, actor, tripId, options);
  }

  /**
   * The cities whose trips' accounts an employee reaches (Trip.ownerCityId): the one asked for once checked, or their own
   * cities. undefined: every city (cities.all, or an internal caller).
   */
  private async ownerCities(actor: ScopedActor | null | undefined, requested?: string | null): Promise<string[] | undefined> {
    if (!actor?.userId) return requested ? [requested] : undefined;
    const access =
      actor.cityIds === null
        ? { all: true as const }
        : Array.isArray(actor.cityIds)
          ? { all: false as const, cityIds: actor.cityIds, branchIds: actor.cityBranchIds ?? [] }
          : await loadCityAccess(this.prisma, actor.userId, actor.allPermissions ?? actor.permissions);
    return scopedCityIds(access, requested);
  }

  /** The same, for a line of an account. */
  async assertEntryReach(actor: ScopedActor | null | undefined, entryId: string) {
    const entry = await this.prisma.tripAccountEntry.findUnique({ where: { id: entryId }, select: { tripId: true } });
    if (entry) await this.assertTripReach(actor, entry.tripId);
  }

  /** The same, for an invoice attached to a line. */
  async assertAttachmentReach(actor: ScopedActor | null | undefined, attachmentId: string) {
    const file = await this.prisma.tripAccountAttachment.findUnique({ where: { id: attachmentId }, select: { entry: { select: { tripId: true } } } });
    if (file) await this.assertTripReach(actor, file.entry.tripId);
  }

  async detail(id: string, actor?: ScopedActor) {
    await this.assertTripReach(actor, id, { opening: true });
    // Without finance.all_branches the branch expenses listed are their own branch's (the trip's figures stay whole).
    const money = await branchLimitOf(this.prisma, actor, FINANCE_ALL_BRANCHES);
    await fillContractRent(this.prisma, { OR: [{ id }, { reverseOfTripId: id }] });
    const trip = await this.prisma.trip.findUnique({
      where: { id },
      select: {
        ...ACCOUNT_SELECT,
        codeNumber: true,
        codePeriod: true,
        busCost: { select: { rentHasTaxInvoice: true } },
        bus: { select: { plateNumber: true, office: { select: { name: true } } } },
        reverseTrip: { select: ACCOUNT_SELECT },
        reverseOf: { select: { ...ACCOUNT_SELECT, reverseTrip: { select: ACCOUNT_SELECT } } },
      },
    });
    if (!trip) throw new NotFoundException('الرحلة غير موجودة');
    await withMergeMoney(this.prisma, [trip]);
    // Either leg opens the same DR journey's account.
    const outbound = trip.reverseOf ?? { ...trip, reverseTrip: trip.reverseTrip };
    const journeyLegs = legsOf(outbound);

    const [pendingCustody, entries, vatRate, branchExpenses, crewIncomes] = await Promise.all([
      this.prisma.custodyExpense.aggregate({ where: { voidedAt: null, custody: { tripId: id, status: 'OPEN' } }, _sum: { amount: true } }),
      this.prisma.tripAccountEntry.findMany({
        where: { tripId: id },
        orderBy: [{ spentOn: 'desc' }, { createdAt: 'desc' }],
        // The file bytes stay out: they are fetched one at a time, and only when asked for.
        include: { category: { select: { name: true, group: true } }, attachments: { select: { id: true, fileName: true, size: true }, orderBy: { createdAt: 'asc' } } },
      }),
      this.ledger.vatRate(this.prisma),
      // Recorded on the expenses page (or by a posted payment voucher) with this trip named: the trip's own costs, inside its «أخرى» and its profit.
      this.prisma.generalExpense.findMany({
        where: { tripId: id, voidedAt: null, status: 'APPROVED', ...(!money.all && { branchId: money.branchIds.length ? { in: money.branchIds } : money.branchId }) },
        orderBy: [{ spentOn: 'desc' }, { number: 'desc' }],
        select: { id: true, number: true, category: true, description: true, supplierName: true, amount: true, spentOn: true, branch: { select: { name: true } } },
      }),
      // Recorded by the crew from the team app; voided ones stay listed, struck through.
      this.prisma.tripIncome.findMany({ where: { tripId: id }, orderBy: { createdAt: 'desc' } }),
    ]);
    const figures = accountFigures(trip);
    const live = trip.tripStatus !== 'CANCELLED';
    const hotelBills = live ? trip.hotelBookings.reduce((sum, booking) => sum + hotelBookingCost(booking), 0) : 0;
    const standing = entries.filter((entry) => !entry.voidedAt).map((entry) => ({ ...entry, group: entry.category.group }));

    return {
      trip: {
        id: trip.id,
        tripCode: trip.tripCode,
        origin: trip.origin,
        destination: trip.destination,
        departureTime: trip.departureTime,
        tripStatus: trip.tripStatus,
        executedAt: trip.executedAt,
        ...tripStageView(trip),
        totalSeats: trip.totalSeats,
        busPlate: trip.bus?.plateNumber ?? null,
        officeName: trip.bus?.office?.name ?? null,
      },
      vatRate,
      // The journey closes as one account, on its way there.
      closing: {
        state: closingOf(outbound, journeyLegs),
        tripId: outbound.id,
        closedAt: outbound.financeClosedAt,
        closedByName: outbound.financeClosedByName,
      },
      figures: figuresInSar(figures),
      journey:
        journeyLegs.length > 1
          ? {
              journeyCode: journeyCodeOf(trip),
              stage: journeyStage(journeyLegs.map((leg) => leg.stage)),
              legs: journeyLegs.map((leg, index) => ({ id: leg.id, tripCode: leg.tripCode, role: index === 0 ? 'OUTBOUND' : 'RETURN', tripStatus: leg.tripStatus, stage: leg.stage, departureTime: leg.departureTime })),
              figures: figuresInSar(journeyFigures(journeyLegs)),
            }
          : null,
      pendingCustody: Number(pendingCustody._sum.amount ?? 0),
      rent: live ? { amount: sar(figures.bus), missing: trip.busRentalPrice === null, ownBus: !trip.bus?.office, hasTaxInvoice: trip.busCost?.rentHasTaxInvoice ?? false } : null,
      hotels: live
        ? trip.hotelBookings.map((booking) => ({
            id: booking.id,
            name: booking.hotel.name,
            amount: sar(hotelBookingCost(booking)),
            hasTaxInvoice: booking.hasTaxInvoice,
            rateUnit: booking.rateUnit,
            extraCost: Number(booking.extraCost),
            /** The room bill by room type: rooms × nights × that type's rate. */
            byType: hotelCostByType(booking).map((row) => ({ ...row, rate: sar(row.rate), earlyRate: sar(row.earlyRate), amount: sar(row.amount) })),
          }))
        : [],
      parties: partyTotals(standing, figures.bus, hotelBills),
      branchExpenses: branchExpenses.map((row) => ({
        id: row.id,
        number: row.number,
        categoryLabel: EXPENSE_CATEGORY_LABELS[row.category],
        description: row.description,
        supplierName: row.supplierName,
        branchName: row.branch?.name ?? null,
        amount: Number(row.amount),
        spentOn: row.spentOn.toISOString().slice(0, 10),
      })),
      custodies: trip.custodies
        .filter((row) => row.status === 'SETTLED')
        .map((row) => ({ number: row.number, purpose: row.purpose, recipientName: row.recipientName, settledAt: row.settledAt, spent: Number(row.spentAmount ?? 0) })),
      crewIncomes: crewIncomes.map(incomeView),
      entries: entries.map((entry) => ({
        id: entry.id,
        categoryName: entry.category.name,
        group: entry.category.group,
        amount: Number(entry.amount),
        vat: Number(entry.vat),
        hasTaxInvoice: entry.hasTaxInvoice,
        supplierName: entry.supplierName,
        attachments: entry.attachments,
        notes: entry.notes,
        spentOn: entry.spentOn.toISOString().slice(0, 10),
        createdByName: entry.createdByName,
        voidedAt: entry.voidedAt,
        voidedByName: entry.voidedByName,
        voidReason: entry.voidReason,
        chargedTo: entry.chargedTo,
        settlement: entry.settlement,
        hotelExtra: entry.hotelExtra,
        method: entry.method,
        methodLabel: entry.category.group === 'INCOME' || entry.settlement === 'DUE_MONTH_END' ? null : entry.method ? ENTRY_METHOD_LABELS[entry.method] : 'غير محدد',
        settledAt: entry.settledAt,
        settledByName: entry.settledByName,
        /** Already inside the rent or a hotel bill, so not added to the expenses again. */
        insideBill: insideBill(entry, live),
      })),
    };
  }

  async addEntry(actor: CashActor, tripId: string, dto: CreateEntryDto, files: UploadedInvoice[] = []) {
    const idempotencyKey = `${actor.userId}:${dto.idempotencyKey}`;
    const repeated = await this.prisma.tripAccountEntry.findUnique({ where: { idempotencyKey } });
    if (repeated) return repeated;

    const [trip, category, vatRate] = await Promise.all([
      this.prisma.trip.findUnique({ where: { id: tripId }, select: { tripStatus: true, ownerCityId: true } }),
      this.prisma.accountCategory.findUnique({ where: { id: dto.categoryId } }),
      this.ledger.vatRate(this.prisma),
    ]);
    if (!trip) throw new NotFoundException('الرحلة غير موجودة');
    if (trip.tripStatus === 'DRAFT') throw new ConflictException('هذه الرحلة ما زالت مسودة');
    await this.assertAccountOpen(tripId);
    if (!category || !category.isActive) throw new BadRequestException('هذا البند غير متاح');
    if (AUTOMATIC_GROUPS.includes(category.group)) throw new BadRequestException('هذا البند يُحسب تلقائيًا من بيانات الرحلة، فلا يُسجّل يدويًا');
    const chargedTo = dto.chargedTo ?? 'OFFICE';
    const settlement = dto.settlement ?? 'PAID';
    if (category.group === 'INCOME' && (chargedTo !== 'OFFICE' || settlement !== 'PAID')) throw new BadRequestException('الإيراد يُسجّل للمكتب ومقبوضًا');
    // A hotel line pays its bill unless marked as an addition (a fine, an extra). A screen that does not say yet follows the
    // client's rule: paid now or ahead, or named سداد, is a payment; the rest, due at the month's end, is an addition.
    const hotelExtra = chargedTo === 'HOTEL' && (dto.hotelExtra ?? (settlement === 'DUE_MONTH_END' && !category.name.includes('سداد')));
    if (chargedTo === 'HOTEL' && !hotelExtra && settlement === 'DUE_MONTH_END') {
      throw new BadRequestException('سداد فاتورة الفندق يُسجّل مدفوعًا أو دفعة مقدمة؛ وما يُضاف على الفاتورة ويُسدد آخر الشهر سجّله «إضافة على الفاتورة»');
    }

    const day = riyadhDayRange(dto.spentOn);
    if (!day) throw new BadRequestException('التاريخ غير صحيح');
    if (day.start > new Date()) throw new BadRequestException('لا يمكن تسجيل مصروف بتاريخ لاحق');
    // A month the owner locked in the trip's city closing takes no new entry.
    await assertCityMonthOpen(this.prisma, trip.ownerCityId, dto.spentOn);

    // Only an expense with a tax invoice behind it reduces the VAT owed. A line inside the rent or a hotel bill is covered by that bill's own invoice.
    const taxInvoice = dto.hasTaxInvoice && category.group !== 'INCOME' && !insideBill({ chargedTo, settlement, hotelExtra }, true);
    // Reclaiming VAT needs a document the authority can ask for.
    if (taxInvoice && files.length === 0) throw new BadRequestException('ارفع الفاتورة الضريبية');
    const invoices = readInvoiceFiles(files, actor.userId);
    const vat = taxInvoice ? vatInside(halalas(dto.amount), vatRate) : 0;
    // How it was paid, whoever it was paid to: cash paid now leaves the recorder's box (مصاريف الرحلة تنقص من الصندوق).
    const method = entryMethodOf({ income: category.group === 'INCOME', settlement, method: dto.method });
    const cashNow = method === 'CASH';
    if (cashNow && dto.spentOn !== riyadhDate(new Date())) throw new BadRequestException('المصروف النقدي من الصندوق يُسجَّل بتاريخ اليوم');

    try {
      return await this.prisma.$transaction(async (tx) => {
      const entry = await tx.tripAccountEntry.create({
        data: {
          method,
          tripId,
          categoryId: category.id,
          amount: dto.amount,
          vat: vat / 100,
          hasTaxInvoice: taxInvoice,
          supplierName: dto.supplierName || null,
          notes: dto.notes || null,
          chargedTo,
          settlement,
          hotelExtra,
          settledAt: settlement === 'DUE_MONTH_END' ? null : new Date(),
          ...(settlement !== 'DUE_MONTH_END' && { settledByName: actor.name ?? null }),
          spentOn: new Date(`${dto.spentOn}T00:00:00Z`),
          idempotencyKey,
          createdById: actor.userId,
          createdByName: actor.name ?? null,
          ...(invoices.length && { attachments: { create: invoices } }),
        },
      });
      if (!cashNow) return { ...entry, drawer: null };
      const box = await this.entryDrawer(tx, actor);
      const drawer = await this.cash.generalExpenseMovement(tx, actor, box.drawer, box.branch.name, 'EXPENSE_PAYMENT', dto.amount, { tripAccountEntryId: entry.id });
      return { ...entry, drawer: drawer.name };
      }, { maxWait: 10_000, timeout: 30_000 });
    } catch (err) {
      // Two identical submits raced; the winner's entry is the answer to both.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const winner = await this.prisma.tripAccountEntry.findUnique({ where: { idempotencyKey } });
        if (winner) return winner;
      }
      throw err;
    }
  }

  async attachment(id: string) {
    const file = await this.prisma.tripAccountAttachment.findUnique({ where: { id } });
    if (!file) throw new NotFoundException('الملف غير موجود');
    return file;
  }

  async voidEntry(actor: CashActor, id: string, reason: string) {
    const entry = await this.prisma.tripAccountEntry.findUnique({ where: { id }, select: { tripId: true, amount: true, spentOn: true, trip: { select: { ownerCityId: true } } } });
    if (!entry) throw new NotFoundException('هذا القيد غير موجود');
    await this.assertAccountOpen(entry.tripId);
    await assertCityMonthOpen(this.prisma, entry.trip.ownerCityId, entry.spentOn);
    return this.prisma.$transaction(async (tx) => {
      const voided = await tx.tripAccountEntry.updateMany({
        where: { id, voidedAt: null },
        data: { voidedAt: new Date(), voidedByName: actor.name ?? null, voidReason: reason },
      });
      if (voided.count === 0) throw new ConflictException('هذا القيد ملغى مسبقًا');
      // Cash that left a box goes back by a reversing entry: into the same box while it is still open today, else the voider's own box.
      const paid = await tx.cashMovement.findFirst({ where: { tripAccountEntryId: id, type: 'EXPENSE_PAYMENT' }, include: { session: true } });
      if (!paid) return { success: true, drawer: null };
      const today = riyadhDate(new Date());
      const same = paid.session.status === 'OPEN' && paid.session.businessDate.toISOString().slice(0, 10) === today;
      let box: { drawer: typeof paid.session; branchName: string } | null = null;
      if (same) {
        const branch = await this.cash.lockBranchFor(tx, paid.session.branchId);
        box = { drawer: paid.session, branchName: branch.name };
      } else {
        const mine = await this.cash.generalExpenseDrawer(tx, actor, paid.session.branchId);
        if (mine) box = { drawer: mine.drawer, branchName: mine.branch.name };
      }
      if (!box) throw new ConflictException('المبلغ خرج من صندوق مغلق الآن، افتح صندوقك اليوم في نفس الفرع ليرجع المبلغ إليه ثم ألغِ القيد');
      const drawer = await this.cash.generalExpenseMovement(tx, actor, box.drawer, box.branchName, 'EXPENSE_REVERSAL', Number(entry.amount), { tripAccountEntryId: id });
      return { success: true, drawer: drawer.name };
    }, { maxWait: 10_000, timeout: 30_000 });
  }

  /** A closed account is final: reopen it before changing its lines. */
  private async assertAccountOpen(tripId: string) {
    const trip = await this.prisma.trip.findUnique({ where: { id: tripId }, select: { financeClosedAt: true, reverseOf: { select: { financeClosedAt: true } } } });
    if (trip?.financeClosedAt || trip?.reverseOf?.financeClosedAt) throw new ConflictException('تم الإغلاق المالي لهذه الرحلة، أعد فتح حسابها أولًا');
  }

  /** The journey's outbound with both legs, whichever leg was asked for. */
  private async journeyOf(tripId: string) {
    const trip = await this.prisma.trip.findUnique({
      where: { id: tripId },
      select: {
        financeClosedAt: true,
        ...JOURNEY_LEG_SELECT,
        reverseTrip: { select: JOURNEY_LEG_SELECT },
        reverseOf: { select: { ...JOURNEY_LEG_SELECT, financeClosedAt: true, reverseTrip: { select: JOURNEY_LEG_SELECT } } },
      },
    });
    if (!trip) throw new NotFoundException('الرحلة غير موجودة');
    const outbound = trip.reverseOf ?? trip;
    return { outbound, legs: [outbound, ...(outbound.reverseTrip ? [outbound.reverseTrip] : [])] };
  }

  /** Financial closing: once the journey was executed, the office reviews its account and closes it. */
  async close(actor: { name?: string | null }, tripId: string) {
    // The bus may have been given a price for this route since: that is its rent, and nobody has to type it.
    await fillContractRent(this.prisma, { OR: [{ id: tripId }, { reverseOfTripId: tripId }, { reverseTrip: { is: { id: tripId } } }] });
    const { outbound, legs } = await this.journeyOf(tripId);
    if (outbound.tripStatus === 'DRAFT') throw new ConflictException('هذه الرحلة ما زالت مسودة');
    if (outbound.financeClosedAt) throw new ConflictException('تم الإغلاق المالي لهذه الرحلة مسبقًا');
    if (!legs.every(legEnded)) throw new ConflictException('لا يُغلق حساب الرحلة ماليًا قبل تنفيذها');
    assertRentRecorded(legs);
    // Closing and posting the profit are one step: a closed account always has its profit posted, exactly once.
    return this.prisma.$transaction(async (tx) => {
      const closedAt = new Date();
      const closed = await tx.trip.updateMany({ where: { id: outbound.id, financeClosedAt: null }, data: { financeClosedAt: closedAt, financeClosedByName: actor.name ?? null } });
      if (closed.count === 0) throw new ConflictException('تم الإغلاق المالي لهذه الرحلة مسبقًا');
      const posted = await this.postProfit(tx, outbound.id, { at: closedAt, byName: actor.name ?? null });
      return { success: true, posted };
    }, POSTING_TX_OPTIONS);
  }

  /** The owner reopens a closed account. What was posted stays; closing again posts only the difference. */
  async reopen(actor: { name?: string | null }, tripId: string) {
    const { outbound } = await this.journeyOf(tripId);
    const reopened = await this.prisma.trip.updateMany({ where: { id: outbound.id, financeClosedAt: { not: null } }, data: { financeClosedAt: null, financeClosedByName: null } });
    if (reopened.count === 0) throw new ConflictException('حساب هذه الرحلة مفتوح');
    return { success: true, reopenedBy: actor.name ?? null };
  }

  /**
   * Posts the journey's net profit (or loss) to the branches by their share of its bookings. Whatever was posted before is
   * taken into account, so the first closing posts the whole and every later closing posts only what changed (ADJUSTMENT).
   * A journey nobody sold is shared by the settlement like head-office costs. Run inside a transaction holding the journey's closing.
   */
  async postProfit(tx: Prisma.TransactionClient, outboundId: string, options: { at: Date; byName: string | null }) {
    // One posting at a time for a journey, so two closings can never both post the same profit.
    await tx.$queryRaw`SELECT "id" FROM "Trip" WHERE "id" = ${outboundId} FOR UPDATE`;
    const trip = await tx.trip.findUniqueOrThrow({ where: { id: outboundId }, select: JOURNEY_SELECT });
    await withMergeMoney(tx, [trip]);
    const legs = legsOf(trip);
    const figures = journeyFigures(legs);

    const weights = new Map<string, number>();
    for (const leg of legs) {
      for (const booking of leg.bookings) {
        const sold = soldOf(booking);
        if (sold > 0) weights.set(columnOf(booking), (weights.get(columnOf(booking)) ?? 0) + sold);
      }
    }
    if (weights.size === 0) weights.set(SHARED_COLUMN, 1);
    const revenue = shareOut(figures.revenue, weights);
    const costs = shareOut(figures.expenses, weights);

    const before = await tx.tripProfitPosting.groupBy({ by: ['columnKey'], where: { tripId: outboundId }, _sum: { revenue: true, costs: true } });
    const posted = new Map(before.map((row) => [row.columnKey, { revenue: halalas(row._sum.revenue ?? 0), costs: halalas(row._sum.costs ?? 0) }]));
    const keys = new Set([...weights.keys(), ...posted.keys()]);
    const branchIds = [...keys].filter((key) => key !== APP_COLUMN && key !== HQ_COLUMN && key !== SHARED_COLUMN && key !== MARKETERS_COLUMN);
    const branches = await tx.branch.findMany({ where: { id: { in: branchIds } }, select: { id: true, name: true } });
    const nameOf = (key: string) => (key === APP_COLUMN ? 'التطبيق' : key === MARKETERS_COLUMN ? 'المسوّقون' : key === HQ_COLUMN ? 'الإدارة العامة' : key === SHARED_COLUMN ? 'مشتركة على الفروع (لم يُبع منها شيء)' : branches.find((branch) => branch.id === key)?.name ?? 'فرع');

    const kind = before.length > 0 ? 'ADJUSTMENT' : 'CLOSE';
    const rows: Prisma.TripProfitPostingCreateManyInput[] = [];
    for (const key of keys) {
      const deltaRevenue = (revenue.get(key) ?? 0) - (posted.get(key)?.revenue ?? 0);
      const deltaCosts = (costs.get(key) ?? 0) - (posted.get(key)?.costs ?? 0);
      // The first closing records every column, even at zero, so the account shows where its profit went.
      if (kind === 'ADJUSTMENT' && deltaRevenue === 0 && deltaCosts === 0) continue;
      rows.push({
        tripId: outboundId,
        columnKey: key,
        columnName: nameOf(key),
        kind,
        revenue: sar(deltaRevenue),
        costs: sar(deltaCosts),
        net: sar(deltaRevenue - deltaCosts),
        postedAt: options.at,
        postedByName: options.byName,
      });
    }
    if (rows.length) await tx.tripProfitPosting.createMany({ data: rows });
    return { kind, net: sar(rows.reduce((sum, row) => sum + halalas(row.net as number), 0)), columns: rows.length };
  }

  /**
   * A general expense named on a trip (the expenses page, a posted payment voucher) is one of its costs, so recording or voiding
   * one after the journey's account was closed posts the difference to the branches, as a rent change after closing does.
   * Run inside the transaction that records or voids it.
   */
  async repostIfClosed(tx: Prisma.TransactionClient, tripId: string, actor: { name?: string | null }) {
    const trip = await tx.trip.findUnique({ where: { id: tripId }, select: { id: true, financeClosedAt: true, reverseOf: { select: { id: true, financeClosedAt: true } } } });
    const outbound = trip?.reverseOf ?? trip;
    if (outbound?.financeClosedAt) await this.postProfit(tx, outbound.id, { at: new Date(), byName: actor.name ?? null });
  }

  /**
   * Accounts closed before profits were posted have nothing on record: they are posted now, dated when they were closed, so
   * the settlement of that month still sees them. Safe to run any number of times.
   */
  async postMissing() {
    const missing = await this.prisma.trip.findMany({
      where: { reverseOfTripId: null, financeClosedAt: { not: null }, profitPostings: { none: {} } },
      select: { id: true, financeClosedAt: true, financeClosedByName: true },
    });
    for (const trip of missing) {
      await this.prisma.$transaction(async (tx) => {
        // Another request may have posted it meanwhile; the lock inside postProfit makes the check below reliable.
        await tx.$queryRaw`SELECT "id" FROM "Trip" WHERE "id" = ${trip.id} FOR UPDATE`;
        if ((await tx.tripProfitPosting.count({ where: { tripId: trip.id } })) > 0) return;
        await this.postProfit(tx, trip.id, { at: trip.financeClosedAt!, byName: trip.financeClosedByName });
      }, POSTING_TX_OPTIONS);
    }
    return missing.length;
  }

  /** The journey's postings, newest first, with each column's running total. */
  async postings(tripId: string, actor?: ScopedActor) {
    await this.assertTripReach(actor, tripId);
    const { outbound } = await this.journeyOf(tripId);
    const all = await this.prisma.tripProfitPosting.findMany({ where: { tripId: outbound.id }, orderBy: [{ postedAt: 'desc' }, { columnName: 'asc' }] });
    // Without finance.all_branches: their own branch's column only (the head office: the columns that are no branch).
    const money = await branchLimitOf(this.prisma, actor, FINANCE_ALL_BRANCHES);
    const NOT_BRANCH = [APP_COLUMN, HQ_COLUMN, SHARED_COLUMN, MARKETERS_COLUMN];
    const rows = money.all
      ? all
      : all.filter((row) =>
          money.branchIds.length ? money.branchIds.includes(row.columnKey) : money.branchId ? row.columnKey === money.branchId : NOT_BRANCH.includes(row.columnKey),
        );
    const totals = new Map<string, { columnKey: string; columnName: string; revenue: number; costs: number; net: number }>();
    for (const row of rows) {
      const total = totals.get(row.columnKey) ?? { columnKey: row.columnKey, columnName: row.columnName, revenue: 0, costs: 0, net: 0 };
      total.revenue += halalas(row.revenue);
      total.costs += halalas(row.costs);
      total.net += halalas(row.net);
      totals.set(row.columnKey, total);
    }
    return {
      tripId: outbound.id,
      items: rows.map((row) => ({ ...row, revenue: Number(row.revenue), costs: Number(row.costs), net: Number(row.net) })),
      totals: [...totals.values()].map((total) => ({ ...total, revenue: sar(total.revenue), costs: sar(total.costs), net: sar(total.net) })),
      net: sar([...totals.values()].reduce((sum, total) => sum + total.net, 0)),
    };
  }

  /** A line left for the month's end has now been paid, in the way the payer says. */
  async settleEntry(actor: CashActor, id: string, method: MoneyCollectionMethod) {
    return this.prisma.$transaction(async (tx) => {
      const settled = await tx.tripAccountEntry.updateMany({
        where: { id, voidedAt: null, settlement: 'DUE_MONTH_END' },
        data: { settlement: 'PAID', method, settledAt: new Date(), settledByName: actor.name ?? null },
      });
      if (settled.count === 0) {
        const entry = await tx.tripAccountEntry.findUnique({ where: { id }, select: { voidedAt: true } });
        if (!entry) throw new NotFoundException('هذا القيد غير موجود');
        if (entry.voidedAt) throw new ConflictException('هذا القيد ملغى');
        throw new ConflictException('هذا القيد ليس مستحقًا آخر الشهر');
      }
      if (method !== 'CASH') return { success: true, drawer: null };
      // Its cash leaves the payer's box today, whichever party it was owed to.
      const entry = await tx.tripAccountEntry.findUniqueOrThrow({ where: { id }, select: { amount: true } });
      const box = await this.entryDrawer(tx, actor);
      const drawer = await this.cash.generalExpenseMovement(tx, actor, box.drawer, box.branch.name, 'EXPENSE_PAYMENT', Number(entry.amount), { tripAccountEntryId: id });
      return { success: true, drawer: drawer.name };
    }, { maxWait: 10_000, timeout: 30_000 });
  }

  /**
   * Paid lines recorded before the payment method was asked for of every party («غير محدد»), for management to say how each
   * was paid. Only the accounts in the caller's reach, and none of a trip locked to them.
   */
  async entriesWithoutMethod(actor: ScopedActor) {
    const cities = await servedCity(this.prisma, actor);
    const owners = await this.ownerCities(actor);
    const hidden = [...(await hiddenJourneyIds(this.prisma, actor))];
    const where: Prisma.TripAccountEntryWhereInput = {
      ...WITHOUT_METHOD,
      trip: {
        AND: [
          ...(cities ? [cityTripWhere(cities)] : []),
          ...(owners ? [{ ownerCityId: { in: owners } }] : []),
          ...(hidden.length ? [{ id: { notIn: hidden } }, { OR: [{ reverseOfTripId: null }, { reverseOfTripId: { notIn: hidden } }] }] : []),
        ],
      },
    };
    const [total, rows] = await Promise.all([
      this.prisma.tripAccountEntry.count({ where }),
      this.prisma.tripAccountEntry.findMany({
        where,
        orderBy: [{ spentOn: 'desc' }, { createdAt: 'desc' }],
        take: WITHOUT_METHOD_LIMIT,
        include: { category: { select: { name: true } }, ...ENTRY_BOX_INCLUDE },
      }),
    ]);
    return {
      total,
      items: rows.map((row) => ({
        id: row.id,
        tripId: row.tripId,
        tripCode: row.trip.tripCode,
        spentOn: row.spentOn.toISOString().slice(0, 10),
        categoryName: row.category.name,
        chargedTo: row.chargedTo,
        partyName: entryPartyName(row),
        notes: row.notes,
        amount: Number(row.amount),
        settlement: row.settlement,
        createdByName: row.createdByName,
        createdAt: row.createdAt,
      })),
    };
  }

  /**
   * Management says how an old paid line was paid. The line's amount, the supplier's due and the trip's profit stay as they
   * were, so a closed account does not stop it. Cash leaves a box by an entry of today: the recorder's box while the one
   * the line was recorded in is still open, else the box of whoever sets it; a closed box is never rewritten.
   */
  async setEntryMethod(actor: CashActor, id: string, method: MoneyCollectionMethod) {
    return this.prisma.$transaction(async (tx) => {
      const set = await tx.tripAccountEntry.updateMany({ where: { id, ...WITHOUT_METHOD }, data: { method, methodSetByName: actor.name ?? null, methodSetAt: new Date() } });
      if (set.count === 0) throw new ConflictException('هذا القيد له طريقة دفع مسجلة أو لم يُدفع أو ملغى');
      if (method !== 'CASH') return { success: true, drawer: null };
      const entry = await tx.tripAccountEntry.findUniqueOrThrow({ where: { id }, select: { amount: true, createdById: true, createdAt: true } });
      const recorded = await tx.cashSession.findFirst({
        where: { holderId: entry.createdById, kind: 'CASHIER', status: 'OPEN', openedAt: { lte: entry.createdAt } },
      });
      const own = recorded?.holderId === actor.userId;
      const box = recorded && !own ? { drawer: recorded, branch: await this.cash.lockBranchFor(tx, recorded.branchId) } : await this.entryDrawer(tx, actor);
      const drawer = await this.cash.generalExpenseMovement(tx, actor, box.drawer, box.branch.name, 'EXPENSE_PAYMENT', Number(entry.amount), { tripAccountEntryId: id });
      return { success: true, drawer: drawer.name };
    }, { maxWait: 10_000, timeout: 30_000 });
  }

  /**
   * «بلا إيجار»: a leg run by the company's own bus owes no rent, and an empty rent would stop the closing for good. It is
   * recorded as an explicit zero. A rented bus (one with an office) has a rent to record instead.
   */
  async setNoRent(tripId: string) {
    const { legs } = await this.journeyOf(tripId);
    await this.assertAccountOpen(tripId);
    const missing = legs.filter(rentMissing);
    if (missing.length === 0) throw new ConflictException('إيجار الباص مسجَّل لهذه الرحلة');
    const rented = missing.filter((leg) => leg.bus?.officeId);
    if (rented.length) throw new ConflictException(`باص الرحلة ${rented.map((leg) => leg.tripCode).join(' و')} مستأجر من شركة باصات، فسجّل إيجاره من كشف حساب الباصات`);
    await this.prisma.trip.updateMany({ where: { id: { in: missing.map((leg) => leg.id) }, busRentalPrice: null }, data: { busRentalPrice: 0, busRentManual: true } });
    return { success: true };
  }

  async updateTaxFlags(tripId: string, dto: UpdateTaxFlagsDto) {
    const trip = await this.prisma.trip.findUnique({ where: { id: tripId }, select: { id: true, hotelBookings: { select: { id: true } } } });
    if (!trip) throw new NotFoundException('الرحلة غير موجودة');
    const own = new Set(trip.hotelBookings.map((booking) => booking.id));
    if (dto.hotels?.some((hotel) => !own.has(hotel.id))) throw new BadRequestException('حجز الفندق لا يخص هذه الرحلة');

    await this.prisma.$transaction(async (tx) => {
      if (dto.rentHasTaxInvoice !== undefined) {
        await tx.tripBusCost.upsert({
          where: { tripId },
          create: { tripId, rentHasTaxInvoice: dto.rentHasTaxInvoice },
          update: { rentHasTaxInvoice: dto.rentHasTaxInvoice },
        });
      }
      for (const hotel of dto.hotels ?? []) {
        await tx.hotelBooking.update({ where: { id: hotel.id }, data: { hasTaxInvoice: hotel.hasTaxInvoice } });
      }
    });
    return { success: true };
  }

  categories() {
    return this.prisma.accountCategory.findMany({ orderBy: [{ isSystem: 'desc' }, { createdAt: 'asc' }] });
  }

  async createCategory(dto: CreateCategoryDto) {
    const taken = await this.prisma.accountCategory.count({ where: { name: dto.name } });
    if (taken) throw new ConflictException('يوجد بند بهذا الاسم');
    return this.prisma.accountCategory.create({ data: dto });
  }

  async updateCategory(id: string, dto: UpdateCategoryDto) {
    const category = await this.prisma.accountCategory.findUnique({ where: { id } });
    if (!category) throw new NotFoundException('هذا البند غير موجود');
    if (AUTOMATIC_GROUPS.includes(category.group)) throw new ConflictException('هذا البند يُحسب تلقائيًا ولا يمكن إيقافه');
    return this.prisma.accountCategory.update({ where: { id }, data: { isActive: dto.isActive } });
  }

  /**
   * Deletes a line for good. One already used on a trip's account or a custody expense stays, since those accounts must
   * still add up; it can be stopped instead.
   */
  async deleteCategory(id: string) {
    const category = await this.prisma.accountCategory.findUnique({ where: { id }, include: { _count: { select: { entries: true, custodyExpenses: true } } } });
    if (!category) throw new NotFoundException('هذا البند غير موجود');
    if (AUTOMATIC_GROUPS.includes(category.group)) throw new ConflictException('هذا البند يُحسب تلقائيًا ولا يمكن حذفه');
    const used = category._count.entries + category._count.custodyExpenses;
    if (used > 0) throw new ConflictException(`البند «${category.name}» مستخدم في ${used} ${used === 1 ? 'قيد' : 'قيود'} على الرحلات أو العهد، فلا يُحذف حتى تبقى الحسابات صحيحة. يمكنك إيقافه بدلًا من حذفه.`);
    await this.prisma.accountCategory.delete({ where: { id } });
    return { success: true };
  }
}
