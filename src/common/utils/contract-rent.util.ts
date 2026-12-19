import { Prisma } from '@prisma/client';

export const routeKey = (origin: string, destination: string) => `${origin.trim()}→${destination.trim()}`;

type Money = Prisma.Decimal | null;
type RateRow = { origin: string; destination: string; price: Money; roundTripPrice?: Money };

/** What a bus's settings say a route costs: one way, and there and back. */
export type RentQuote = { oneWay: Money; roundTrip: Money; source: 'BUS' | 'OFFICE' | null };

const NO_QUOTE: RentQuote = { oneWay: null, roundTrip: null, source: null };

/** The rate for a route, in either direction: the rent of a route is the same both ways unless a direction is listed. */
const rateFor = <T extends RateRow>(rates: T[], origin: string, destination: string) =>
  rates.find((rate) => routeKey(rate.origin, rate.destination) === routeKey(origin, destination)) ??
  rates.find((rate) => routeKey(rate.origin, rate.destination) === routeKey(destination, origin));

/** The bus's own price table first, then its office's (which has one-way prices only). */
export const quoteFrom = (busRates: RateRow[], officeRates: RateRow[], origin: string, destination: string): RentQuote => {
  const own = rateFor(busRates, origin, destination);
  const office = rateFor(officeRates, origin, destination);
  // A price the bus leaves empty falls back to its office's, so a bus with only a round-trip price keeps the office's one-way.
  const oneWay = own?.price ?? office?.price ?? null;
  const roundTrip = own?.roundTripPrice ?? null;
  if (oneWay === null && roundTrip === null) return NO_QUOTE;
  return { oneWay, roundTrip, source: own && (own.price !== null || roundTrip !== null) ? 'BUS' : 'OFFICE' };
};

/**
 * A rent typed on a trip whose bus has no price for the route yet becomes the bus's price for that route (one way, or
 * round trip), since there was nothing there to override. A route that already has the price is left alone: a typed
 * figure is then the trip's own. Returns whether the bus's settings took it.
 */
export async function rememberBusRate(
  db: Prisma.TransactionClient,
  busId: string,
  origin: string,
  destination: string,
  field: 'price' | 'roundTripPrice',
  value: Prisma.Decimal,
) {
  const quote = await rentQuote(db, busId, origin, destination);
  if ((field === 'price' ? quote.oneWay : quote.roundTrip) !== null) return false;
  const rates = await db.busRate.findMany({ where: { busId } });
  const row = rateFor(rates, origin, destination);
  if (row) await db.busRate.update({ where: { id: row.id }, data: { [field]: value } });
  else await db.busRate.create({ data: { busId, origin: origin.trim(), destination: destination.trim(), [field]: value } });
  return true;
}

/** The rent the trip form shows for a bus on a route, before anyone types one in. */
export async function rentQuote(db: Prisma.TransactionClient, busId: string | null | undefined, origin: string, destination: string): Promise<RentQuote> {
  if (!busId || !origin?.trim() || !destination?.trim()) return NO_QUOTE;
  const bus = await db.bus.findUnique({
    where: { id: busId },
    select: { rates: true, office: { select: { rates: true } } },
  });
  if (!bus) return NO_QUOTE;
  return quoteFrom(bus.rates, bus.office?.rates ?? [], origin, destination);
}

/** A round-trip rent's share on the way there; the way back takes the rest, so the two always add up to it. */
export const outboundShare = (total: Prisma.Decimal) => new Prisma.Decimal(Math.ceil(total.mul(100).toNumber() / 2)).div(100);
export const returnShare = (total: Prisma.Decimal) => total.sub(outboundShare(total));

const same = (a: Money, b: Money) => (a === null ? b === null : b !== null && a.equals(b));

const SYNC_SELECT = {
  id: true,
  busId: true,
  origin: true,
  destination: true,
  direction: true,
  reverseEnabled: true,
  tripStatus: true,
  busRentManual: true,
  busRentRoundTotal: true,
  busRentalPrice: true,
  financeClosedAt: true,
  reverseOfTripId: true,
  reverseTrip: { select: { id: true } },
} satisfies Prisma.TripSelect;
type SyncTrip = Prisma.TripGetPayload<{ select: typeof SYNC_SELECT }>;

/**
 * Brings the rent of the matching trips in line with their bus's settings: every trip whose rent was not typed in by hand
 * takes the price of its route from its bus's table (or its office's), and an outbound with a way back takes the bus's
 * round-trip price, split in half between the two legs. A way back whose outbound carries a round-trip rent always takes
 * its half. Cancelled trips and trips whose account is closed (on the outbound) keep what they have. Returns how many
 * trips changed.
 */
export async function syncTripRent(db: Prisma.TransactionClient, where: Prisma.TripWhereInput = {}) {
  const open: Prisma.TripWhereInput = {
    tripStatus: { not: 'CANCELLED' },
    financeClosedAt: null,
    OR: [{ reverseOfTripId: null }, { reverseOf: { financeClosedAt: null } }],
  };
  const found = await db.trip.findMany({ where: { AND: [where, open] }, select: SYNC_SELECT });
  if (found.length === 0) return 0;

  // An outbound's rent decides its way back's, so the ways back of the matching outbounds are brought along.
  const known = new Set(found.map((trip) => trip.id));
  const backIds = found.flatMap((trip) => (trip.reverseTrip && !known.has(trip.reverseTrip.id) ? [trip.reverseTrip.id] : []));
  const backs = backIds.length ? await db.trip.findMany({ where: { AND: [{ id: { in: backIds } }, open] }, select: SYNC_SELECT }) : [];
  const trips = [...found, ...backs];

  const outboundIds = [...new Set(trips.flatMap((trip) => (trip.reverseOfTripId ? [trip.reverseOfTripId] : [])))].filter((id) => !trips.some((trip) => trip.id === id));
  const outsideOutbounds = outboundIds.length
    ? await db.trip.findMany({ where: { id: { in: outboundIds } }, select: { id: true, busId: true, busRentManual: true, busRentRoundTotal: true } })
    : [];

  const busIds = [...new Set(trips.flatMap((trip) => (trip.busId ? [trip.busId] : [])))];
  const buses = await db.bus.findMany({ where: { id: { in: busIds } }, select: { id: true, rates: true, office: { select: { rates: true } } } });
  const busOf = new Map(buses.map((bus) => [bus.id, bus]));
  const quote = (trip: SyncTrip) => {
    const bus = trip.busId ? busOf.get(trip.busId) : undefined;
    return bus ? quoteFrom(bus.rates, bus.office?.rates ?? [], trip.origin, trip.destination) : NO_QUOTE;
  };

  let changed = 0;
  const outbounds = new Map<string, { busId: string | null; busRentManual: boolean; busRentRoundTotal: Money }>(
    outsideOutbounds.map((trip) => [trip.id, trip]),
  );
  // Outbounds first, so each way back reads its outbound's rent as it now stands.
  for (const trip of trips.filter((row) => !row.reverseOfTripId)) {
    let rent = trip.busRentalPrice;
    let total = trip.busRentRoundTotal;
    // A rent marked typed but left empty has nothing of its own to keep: it follows the settings like any other.
    if (!trip.busRentManual || (rent === null && total === null)) {
      const { oneWay, roundTrip } = quote(trip);
      const goesBack = trip.direction === 'ROUND_TRIP' || trip.reverseEnabled || !!trip.reverseTrip;
      total = goesBack && roundTrip ? roundTrip : null;
      rent = total ? outboundShare(total) : oneWay;
    } else if (total) {
      rent = outboundShare(total);
    }
    const manual = trip.busRentManual && !(trip.busRentalPrice === null && trip.busRentRoundTotal === null);
    outbounds.set(trip.id, { busId: trip.busId, busRentManual: manual, busRentRoundTotal: total });
    if (same(rent, trip.busRentalPrice) && same(total, trip.busRentRoundTotal) && manual === trip.busRentManual) continue;
    await db.trip.update({ where: { id: trip.id }, data: { busRentalPrice: rent, busRentRoundTotal: total, busRentManual: manual } });
    changed += 1;
  }
  for (const trip of trips.filter((row) => row.reverseOfTripId)) {
    const outbound = outbounds.get(trip.reverseOfTripId!);
    // A round-trip rent typed on the outbound covers its way back whatever bus it takes; one from the settings only on the same bus.
    const split = outbound?.busRentRoundTotal && (outbound.busRentManual || outbound.busId === trip.busId) ? outbound.busRentRoundTotal : null;
    let rent = trip.busRentalPrice;
    let manual = trip.busRentManual;
    if (split) {
      rent = returnShare(split);
      manual = false;
    } else if (!trip.busRentManual || rent === null) {
      rent = quote(trip).oneWay;
      manual = false;
    }
    if (same(rent, trip.busRentalPrice) && manual === trip.busRentManual && trip.busRentRoundTotal === null) continue;
    await db.trip.update({ where: { id: trip.id }, data: { busRentalPrice: rent, busRentManual: manual, busRentRoundTotal: null } });
    changed += 1;
  }
  return changed;
}

/** Prices only the matching trips still without a rent, for reads that must not move a price (a statement, an arrival). */
export const fillContractRent = (db: Prisma.TransactionClient, where: Prisma.TripWhereInput = {}) => syncTripRent(db, { AND: [where, { busRentalPrice: null }] });
