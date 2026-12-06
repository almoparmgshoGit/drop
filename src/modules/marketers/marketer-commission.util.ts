import { MarketerCommissionType, Prisma } from '@prisma/client';
import { transportShare } from '../../common/services/loyalty.service';
import { halalas } from '../../common/utils/payment.util';
import { riyadhMonth, riyadhMonthRange } from '../../common/utils/time.util';

type Db = Prisma.TransactionClient;

export type CommissionTier = { fromSeats: number; amount: number };

/** Seats a marketer brought this month → SAR per boarded transport seat, for marketers with no contract of their own. */
export const DEFAULT_COMMISSION_TIERS: CommissionTier[] = [
  { fromSeats: 0, amount: 8 },
  { fromSeats: 30, amount: 10 },
  { fromSeats: 60, amount: 12 },
  { fromSeats: 100, amount: 15 },
];
export const TIERS_KEY = 'marketerCommissionTiers';

/** A commission stops following its booking this long after the trip left, once its sale month is over too. */
const FREEZE_AFTER_DAYS = 3;
const DAY_MS = 86_400_000;
const sar = (value: number) => Math.round(value) / 100;

export function parseTiers(value: unknown): CommissionTier[] | null {
  const parsed = typeof value === 'string' ? safeJson(value) : value;
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const tiers = parsed.map((tier) => ({ fromSeats: Number(tier?.fromSeats), amount: Number(tier?.amount) }));
  if (!tiers.every((tier) => Number.isFinite(tier.fromSeats) && Number.isFinite(tier.amount))) return null;
  return tiers.sort((a, b) => a.fromSeats - b.fromSeats);
}

function safeJson(value: string) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export async function globalTiers(db: Db): Promise<CommissionTier[]> {
  const row = await db.setting.findUnique({ where: { key: TIERS_KEY } });
  return (row && parseTiers(row.value)) || DEFAULT_COMMISSION_TIERS;
}

export type ContractSource = { commissionType: MarketerCommissionType; commissionValue: Prisma.Decimal | number | null; commissionTiers: Prisma.JsonValue | null };
export type Contract = { type: MarketerCommissionType; tiers: CommissionTier[]; source: 'OWN_TIERS' | 'FLAT' | 'GLOBAL_TIERS' | 'NONE' };

/** The marketer's own tiers, else their flat rate, else (per seat only) the global tiers. A percent contract with nothing set earns nothing. */
export function contractOf(marketer: ContractSource, global: CommissionTier[]): Contract {
  const own = parseTiers(marketer.commissionTiers);
  if (own) return { type: marketer.commissionType, tiers: own, source: 'OWN_TIERS' };
  if (marketer.commissionValue !== null && marketer.commissionValue !== undefined) {
    return { type: marketer.commissionType, tiers: [{ fromSeats: 0, amount: Number(marketer.commissionValue) }], source: 'FLAT' };
  }
  if (marketer.commissionType === 'PER_SEAT') return { type: 'PER_SEAT', tiers: global, source: 'GLOBAL_TIERS' };
  return { type: 'PERCENT', tiers: [{ fromSeats: 0, amount: 0 }], source: 'NONE' };
}

export const rateFor = (seats: number, tiers: CommissionTier[]) => [...tiers].reverse().find((tier) => seats >= tier.fromSeats)?.amount ?? 0;
export const nextTierOf = (seats: number, tiers: CommissionTier[]) => tiers.find((tier) => tier.fromSeats > seats) ?? null;

type SeatBooking = { status: string; passengers: { cancelled: boolean; ticket: { isBoarded: boolean } | null }[] };
export const seatsOf = (booking: { status: string; passengers: { cancelled: boolean }[] }) =>
  booking.status === 'CANCELLED' ? 0 : booking.passengers.filter((p) => !p.cancelled).length;
// Commission is due only once the passenger is scanned onto the bus.
export const boardedOf = (booking: SeatBooking) =>
  booking.status === 'CANCELLED' ? 0 : booking.passengers.filter((p) => !p.cancelled && (p.ticket?.isBoarded || booking.status === 'BOARDED')).length;

/** Seats each marketer sold in each month (bookings made that month, cancelled ones and cancelled travellers left out): this sets the tier. */
export async function monthSeats(db: Db, pairs: { marketerId: string; month: string }[]) {
  const result = new Map<string, number>();
  const byMonth = new Map<string, Set<string>>();
  for (const pair of pairs) {
    result.set(`${pair.marketerId}|${pair.month}`, 0);
    if (!byMonth.has(pair.month)) byMonth.set(pair.month, new Set());
    byMonth.get(pair.month)!.add(pair.marketerId);
  }
  for (const [month, ids] of byMonth) {
    const rows = await db.booking.findMany({
      where: { marketerId: { in: [...ids] }, createdAt: riyadhMonthRange(month), status: { not: 'CANCELLED' } },
      select: { marketerId: true, _count: { select: { passengers: { where: { cancelled: false } } } } },
    });
    for (const row of rows) {
      const key = `${row.marketerId}|${month}`;
      result.set(key, (result.get(key) ?? 0) + row._count.passengers);
    }
  }
  return result;
}

export const COMMISSION_BOOKING_SELECT = {
  id: true,
  marketerId: true,
  marketerEmployeeId: true,
  status: true,
  createdAt: true,
  subtotal: true,
  housingAmount: true,
  vatAmount: true,
  totalPrice: true,
  packageId: true,
  trip: {
    select: {
      departureTime: true,
      price: true,
      bookingType: true,
      housingPriceMode: true,
      housingPrice: true,
      housingPricePeriod: true,
      accommodations: { select: { nights: true } },
    },
  },
  passengers: { select: { cancelled: true, ticket: { select: { isBoarded: true } } } },
  marketer: { select: { commissionType: true, commissionValue: true, commissionTiers: true } },
  marketerCommission: { select: { id: true, status: true, frozenAt: true, amount: true, rate: true, seats: true, boardedSeats: true, marketerEmployeeId: true, baseAmount: true, type: true } },
} satisfies Prisma.BookingSelect;
type CommissionBooking = Prisma.BookingGetPayload<{ select: typeof COMMISSION_BOOKING_SELECT }>;

/**
 * The percent's base, in halalas: what the customer pays less VAT, on the transport part only (a stay or a package's hotel
 * are left out, the same split points and promo credit follow). Discounts and typed price changes are already inside it.
 */
export function transportBase(booking: Pick<CommissionBooking, 'subtotal' | 'housingAmount' | 'vatAmount' | 'totalPrice' | 'packageId' | 'trip' | 'passengers'>) {
  const net = Math.max(0, halalas(booking.totalPrice) - halalas(booking.vatAmount));
  const share = transportShare({ subtotal: booking.subtotal, housingAmount: booking.housingAmount, seats: booking.passengers.length, trip: { ...booking.trip, packageId: booking.packageId } });
  return Math.round(net * share);
}

/** What a booking earns now under a contract and its month's seat count; halalas. */
export function figureCommission(booking: CommissionBooking, contract: Contract, soldThisMonth: number) {
  const seats = seatsOf(booking);
  const boarded = boardedOf(booking);
  const base = transportBase(booking);
  const rate = rateFor(soldThisMonth, contract.tiers);
  const amount = contract.type === 'PERCENT' ? (seats > 0 ? Math.round(((base * boarded) / seats) * (rate / 100)) : 0) : Math.round(boarded * rate * 100);
  // What it will earn once everyone boards, shown on bookings not yet due.
  const expected = contract.type === 'PERCENT' ? Math.round(base * (rate / 100)) : Math.round(seats * rate * 100);
  return { seats, boarded, base, rate, amount, expected };
}

/**
 * Brings the stored commissions up to date: every marketer booking whose trip left (or with someone aboard) gets its row,
 * and rows not yet frozen follow the booking (boarding, cancellations, the month's tier). A cancelled or never-boarded
 * booking is VOID. Rows freeze once their sale month is over and the trip left days ago; a paid row is frozen when paid.
 */
export async function syncCommissions(db: Db, filter: { marketerIds?: string[]; bookingIds?: string[] } = {}) {
  const now = new Date();
  const where: Prisma.BookingWhereInput = {
    marketerId: filter.marketerIds ? { in: filter.marketerIds } : { not: null },
    ...(filter.bookingIds && { id: { in: filter.bookingIds } }),
    AND: [
      { OR: [{ trip: { departureTime: { lte: now } } }, { tickets: { some: { isBoarded: true } } }, { status: 'BOARDED' }] },
      { OR: [{ marketerCommission: { is: null } }, { marketerCommission: { is: { frozenAt: null, status: { not: 'PAID' } } } }] },
    ],
  };
  const bookings = await db.booking.findMany({ where, select: COMMISSION_BOOKING_SELECT, take: 5000, orderBy: { createdAt: 'asc' } });
  if (bookings.length === 0) return 0;
  const global = await globalTiers(db);
  const pairs = [...new Map(bookings.map((b) => [`${b.marketerId}|${riyadhMonth(b.createdAt)}`, { marketerId: b.marketerId!, month: riyadhMonth(b.createdAt) }])).values()];
  const sold = await monthSeats(db, pairs);
  const thisMonth = riyadhMonth(now);
  for (const booking of bookings) {
    const month = riyadhMonth(booking.createdAt);
    const contract = contractOf(booking.marketer!, global);
    const figures = figureCommission(booking, contract, sold.get(`${booking.marketerId}|${month}`) ?? 0);
    const voidReason = booking.status === 'CANCELLED' ? 'ألغي الحجز' : figures.boarded === 0 ? 'لم يركب أحد من ركاب الحجز' : null;
    const frozen = month < thisMonth && booking.trip.departureTime.getTime() <= now.getTime() - FREEZE_AFTER_DAYS * DAY_MS;
    const data = {
      marketerId: booking.marketerId!,
      marketerEmployeeId: booking.marketerEmployeeId,
      month,
      seats: figures.seats,
      boardedSeats: figures.boarded,
      bookingTotal: Number(booking.totalPrice),
      baseAmount: sar(figures.base),
      type: contract.type,
      rate: figures.rate,
      amount: voidReason ? 0 : sar(figures.amount),
      status: voidReason ? ('VOID' as const) : ('EARNED' as const),
      voidReason,
      frozenAt: frozen ? now : null,
    };
    const row = booking.marketerCommission;
    const unchanged =
      row &&
      !frozen &&
      row.status === data.status &&
      Number(row.amount) === data.amount &&
      Number(row.rate) === data.rate &&
      Number(row.baseAmount) === data.baseAmount &&
      row.type === data.type &&
      row.seats === data.seats &&
      row.boardedSeats === data.boardedSeats &&
      row.marketerEmployeeId === data.marketerEmployeeId;
    if (unchanged) continue;
    try {
      await db.marketerCommission.upsert({ where: { bookingId: booking.id }, create: { bookingId: booking.id, ...data }, update: data });
    } catch (err) {
      // Two screens opening at once both created the row; the other one's is just as current.
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
    }
  }
  return bookings.length;
}

/** The marketer block of a booking's details: who brought it, the commission stored (or what it is expected to earn), and the net. */
export async function bookingMarketerInfo(db: Db, bookingId: string) {
  const booking = await db.booking.findUnique({
    where: { id: bookingId },
    select: {
      ...COMMISSION_BOOKING_SELECT,
      marketer: { select: { id: true, code: true, name: true, kind: true, commissionType: true, commissionValue: true, commissionTiers: true } },
      marketerEmployee: { select: { id: true, name: true, phone: true } },
    },
  });
  if (!booking?.marketer) return null;
  await syncCommissions(db, { bookingIds: [bookingId] });
  const stored = await db.marketerCommission.findUnique({ where: { bookingId }, include: { payout: { select: { number: true, paidOn: true } } } });
  let commission: { status: string; amount: number; type: MarketerCommissionType; rate: number; seats: number; boardedSeats: number; expected: boolean; voidReason: string | null; payoutNumber: number | null };
  if (stored) {
    commission = {
      status: stored.status,
      amount: Number(stored.amount),
      type: stored.type,
      rate: Number(stored.rate),
      seats: stored.seats,
      boardedSeats: stored.boardedSeats,
      expected: false,
      voidReason: stored.voidReason,
      payoutNumber: stored.payout?.number ?? null,
    };
  } else {
    // Not due yet: what it earns once everyone boards, at this month's tier so far.
    const contract = contractOf(booking.marketer, await globalTiers(db));
    const month = riyadhMonth(booking.createdAt);
    const sold = await monthSeats(db, [{ marketerId: booking.marketer.id, month }]);
    const figures = figureCommission(booking, contract, sold.get(`${booking.marketer.id}|${month}`) ?? 0);
    commission = {
      status: booking.status === 'CANCELLED' ? 'VOID' : 'PENDING',
      amount: booking.status === 'CANCELLED' ? 0 : sar(figures.expected),
      type: contract.type,
      rate: figures.rate,
      seats: figures.seats,
      boardedSeats: figures.boarded,
      expected: true,
      voidReason: booking.status === 'CANCELLED' ? 'ألغي الحجز' : null,
      payoutNumber: null,
    };
  }
  return {
    marketer: { id: booking.marketer.id, code: booking.marketer.code, name: booking.marketer.name, kind: booking.marketer.kind },
    employee: booking.marketerEmployee,
    commission,
    bookingTotal: Number(booking.totalPrice),
    // Paid by the company out of its revenue: the customer's price never includes it.
    netAfterCommission: sar(halalas(booking.totalPrice) - halalas(commission.amount)),
  };
}
