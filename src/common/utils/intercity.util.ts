import { Prisma } from '@prisma/client';
import { halalas, netBookingFigures } from './payment.util';
import { riyadhMonth } from './time.util';

type Db = Prisma.TransactionClient;

/**
 * «المستحقات بين المدن»: a branch of one city sells a trip another city owns. The selling city keeps its commission (its
 * own intercityCommissionMode/Value) and owes the trip's city the rest of the money the booking holds, VAT included
 * (reviewer decision Q5). The rows are append-only: a later change (payment, refund, cancellation, edit, the trip moved
 * to another city) adds a signed delta row that points at the row it corrects (reversesId), never an update.
 */

const BOOKING_SELECT = {
  id: true,
  createdAt: true,
  status: true,
  branchId: true,
  sellingCityId: true,
  refundAmount: true,
  externalRefunded: true,
  heldForCustomer: true,
  payment: { select: { amount: true, walletAmount: true, status: true } },
  collections: { select: { amount: true } },
  cashMovements: { where: { type: 'BOOKING_REFUND' as const }, select: { amount: true } },
  passengers: { where: { cancelled: false }, select: { id: true } },
  trip: { select: { ownerCityId: true } },
  sellingCity: { select: { intercityCommissionMode: true, intercityCommissionValue: true } },
} satisfies Prisma.BookingSelect;

type Figures = { amount: number; seats: number; commission: number; due: number };

const pairKey = (seller: string, owner: string) => `${seller}>${owner}`;
const toSar = (value: number) => new Prisma.Decimal(value).div(100);

/**
 * The month a due row settles in: the Riyadh month the booking was made, unless that month is already closed and approved
 * by the owner for either city; a late change then goes to the current month.
 */
async function settlingMonth(db: Db, createdAt: Date, cityIds: string[]): Promise<string> {
  const month = riyadhMonth(createdAt);
  const locked = await db.cityClosing.count({ where: { cityId: { in: cityIds }, month, voidedAt: null, ownerApprovedAt: { not: null } } });
  return locked ? riyadhMonth(new Date()) : month;
}

/**
 * Brings a booking's inter-city dues in line with what it holds now, idempotently: writes the difference as a new row
 * (nothing when it already matches). Call it inside the transaction that created or changed the booking, after its money
 * moved. Returns the rows written.
 */
export async function recordIntercityDue(db: Db, bookingId: string, reason?: string): Promise<number> {
  // The booking's row lock, so two reconciliations of one booking cannot both write the same difference.
  await db.$queryRaw`SELECT 1 FROM "Booking" WHERE id = ${bookingId} FOR UPDATE`;
  const booking = await db.booking.findUnique({ where: { id: bookingId }, select: BOOKING_SELECT });
  if (!booking) return 0;

  // What the booking should owe now.
  const expected = new Map<string, Figures & { seller: string; owner: string }>();
  const seller = booking.sellingCityId;
  const owner = booking.trip.ownerCityId;
  if (seller && seller !== owner) {
    const { held } = netBookingFigures(booking);
    const seats = booking.status === 'CANCELLED' ? 0 : booking.passengers.length;
    const value = Number(booking.sellingCity?.intercityCommissionValue ?? 0);
    const rate = booking.sellingCity?.intercityCommissionMode === 'PER_SEAT' ? Math.round(value * 100) * seats : Math.round((held * value) / 100);
    // Nothing held, nothing kept; the commission never passes the money itself.
    const commission = held > 0 ? Math.min(held, Math.max(0, rate)) : 0;
    expected.set(pairKey(seller, owner), { seller, owner, amount: held, seats, commission, due: held - commission });
  }

  // What the rows already say, per pair of cities.
  const rows = await db.intercityDue.findMany({ where: { bookingId }, orderBy: { number: 'asc' } });
  const recorded = new Map<string, Figures & { seller: string; owner: string; lastId: string }>();
  for (const row of rows) {
    const key = pairKey(row.sellingCityId, row.owningCityId);
    const sum = recorded.get(key) ?? { seller: row.sellingCityId, owner: row.owningCityId, amount: 0, seats: 0, commission: 0, due: 0, lastId: row.id };
    sum.amount += halalas(row.amount);
    sum.seats += row.seats;
    sum.commission += halalas(row.commission);
    sum.due += halalas(row.due);
    sum.lastId = row.id;
    recorded.set(key, sum);
  }

  const keys = new Set([...expected.keys(), ...recorded.keys()]);
  let written = 0;
  let month: string | null = null;
  for (const key of keys) {
    const want = expected.get(key);
    const have = recorded.get(key);
    const delta: Figures = {
      amount: (want?.amount ?? 0) - (have?.amount ?? 0),
      seats: (want?.seats ?? 0) - (have?.seats ?? 0),
      commission: (want?.commission ?? 0) - (have?.commission ?? 0),
      due: (want?.due ?? 0) - (have?.due ?? 0),
    };
    if (!delta.amount && !delta.seats && !delta.commission && !delta.due) continue;
    const pair = (want ?? have)!;
    month ??= await settlingMonth(db, booking.createdAt, [pair.seller, pair.owner]);
    await db.intercityDue.create({
      data: {
        bookingId,
        sellingCityId: pair.seller,
        owningCityId: pair.owner,
        sellingBranchId: booking.branchId,
        amount: toSar(delta.amount),
        seats: delta.seats,
        commission: toSar(delta.commission),
        due: toSar(delta.due),
        month,
        ...(have && { reversesId: have.lastId, reason: reason ?? (want ? 'تعديل مبلغ الحجز' : 'لم يعد الحجز مستحقًا بين المدن') }),
        ...(!have && reason && { reason }),
      },
    });
    written += 1;
  }
  return written;
}

/**
 * The bookings whose dues may be out of line for a month: made in it and sold by one city on another's trip, or already
 * carrying a due row of that month. Used by the reconciliation (POST /intercity-dues/sync).
 */
export async function intercityCandidates(db: Db, month: string, cityIds?: string[]): Promise<string[]> {
  const [year, monthNumber] = month.split('-').map(Number);
  const from = new Date(Date.UTC(year, monthNumber - 1, 1) - 3 * 60 * 60 * 1000);
  const to = new Date(Date.UTC(year, monthNumber, 1) - 3 * 60 * 60 * 1000);
  const cityFilter = cityIds?.length ? Prisma.sql`AND (b."sellingCityId" IN (${Prisma.join(cityIds)}) OR t."ownerCityId" IN (${Prisma.join(cityIds)}))` : Prisma.empty;
  const sold = await db.$queryRaw<{ id: string }[]>`
    SELECT b.id FROM "Booking" b JOIN "Trip" t ON t.id = b."tripId"
    WHERE b."createdAt" >= ${from} AND b."createdAt" < ${to}
      AND b."sellingCityId" IS NOT NULL AND b."sellingCityId" <> t."ownerCityId" ${cityFilter}`;
  const dues = await db.intercityDue.findMany({
    where: { month, ...(cityIds?.length && { OR: [{ sellingCityId: { in: cityIds } }, { owningCityId: { in: cityIds } }] }) },
    select: { bookingId: true },
    distinct: ['bookingId'],
  });
  return [...new Set([...sold.map((row) => row.id), ...dues.map((row) => row.bookingId)])];
}
