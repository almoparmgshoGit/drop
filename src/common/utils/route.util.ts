import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

/**
 * Multi-city route (مسار متعدد المدن): one bus and one trip code leave from several boarding cities (the origin plus
 * TripDepartureArea rows) and reach several destinations (TripDestinationStop rows, then trip.destination). A seat is
 * priced by its boarding city → destination pair (TripRoutePrice); a pair with no price costs the trip's base price.
 */

export type RouteTrip = {
  origin: string;
  destination: string;
  price: Prisma.Decimal | number | string;
  departureTime?: Date;
  departureAreas?: { city: string; departureTime: Date; stopSaleMinutes?: number | null; station?: string | null }[];
  destinationStops?: { city: string; arrivalTime: Date; place?: string | null; sortOrder?: number }[];
  routePrices?: { fromCity: string; toCity: string; price: Prisma.Decimal | number | string }[];
  originStopSaleMinutes?: number | null;
};

const norm = (city?: string | null) => (city ?? '').trim().toLowerCase();
export const sameCity = (a?: string | null, b?: string | null) => !!norm(a) && norm(a) === norm(b);

/** The cities the bus picks passengers up in, in the order it leaves them. */
export function boardingCities(trip: RouteTrip): string[] {
  const extra = [...(trip.departureAreas ?? [])].sort((a, b) => a.departureTime.getTime() - b.departureTime.getTime());
  return [trip.origin, ...extra.map((row) => row.city.trim()).filter((city) => !sameCity(city, trip.origin))];
}

/** The destinations, in the order the bus reaches them; the last is trip.destination. */
export function routeDestinations(trip: RouteTrip): string[] {
  const stops = [...(trip.destinationStops ?? [])].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.arrivalTime.getTime() - b.arrivalTime.getTime());
  return [...stops.map((row) => row.city.trim()).filter((city) => !sameCity(city, trip.destination)), trip.destination];
}

/** True once a trip has more than one destination or a price table: then the pair matters. */
export const isMultiCity = (trip: RouteTrip) => !!(trip.destinationStops?.length || trip.routePrices?.length || trip.departureAreas?.length);

/** The boarding city a point is in: its area, or the trip's origin. */
export const boardingCityOfPoint = (trip: Pick<RouteTrip, 'origin'>, point?: { area?: string | null } | null) => point?.area?.trim() || trip.origin;

/** The canonical boarding city named by a customer (by part of its name), or null when the bus does not board there. */
export function matchBoardingCity(trip: RouteTrip, wanted?: string | null) {
  const w = norm(wanted);
  if (!w) return null;
  const cities = boardingCities(trip);
  return cities.find((city) => norm(city) === w) ?? cities.find((city) => norm(city).includes(w)) ?? null;
}

/** The canonical destination named by a customer, or null when the bus does not stop there. */
export function matchDestination(trip: RouteTrip, wanted?: string | null) {
  const w = norm(wanted);
  if (!w) return null;
  const cities = routeDestinations(trip);
  return cities.find((city) => norm(city) === w) ?? cities.find((city) => norm(city).includes(w)) ?? null;
}

/**
 * The seat's base price for a pair, before flexible pricing: the table's price for it, else the trip's base price.
 * Leaving either city out means the trip's origin / last destination.
 */
export function routeBasePrice(trip: RouteTrip, from?: string | null, to?: string | null): number {
  const fromCity = from?.trim() || trip.origin;
  const toCity = to?.trim() || trip.destination;
  const row = trip.routePrices?.find((p) => sameCity(p.fromCity, fromCity) && sameCity(p.toCity, toCity));
  return Number(row ? row.price : trip.price);
}

/** The trip as priced for a pair: flexible pricing and every price reader then work on that pair's price unchanged. */
export function pricedForRoute<T extends RouteTrip>(trip: T, from?: string | null, to?: string | null): T {
  if (!trip.routePrices?.length) return trip;
  const price = routeBasePrice(trip, from, to);
  return { ...trip, price: new Prisma.Decimal(price) as T['price'] };
}

/** When the bus leaves a boarding city. */
export function cityDepartureTime(trip: RouteTrip, city?: string | null): Date | undefined {
  if (!city || sameCity(city, trip.origin)) return trip.departureTime;
  return trip.departureAreas?.find((row) => sameCity(row.city, city))?.departureTime ?? trip.departureTime;
}

/** Whether selling from a boarding city has stopped (its own «إيقاف البيع قبل الوصول»). */
export function citySaleStopped(trip: RouteTrip, city?: string | null, now = Date.now()) {
  const own = !city || sameCity(city, trip.origin);
  const minutes = own ? trip.originStopSaleMinutes : trip.departureAreas?.find((row) => sameCity(row.city, city))?.stopSaleMinutes;
  if (minutes == null) return false;
  const at = cityDepartureTime(trip, city);
  return !!at && now >= at.getTime() - minutes * 60_000;
}

/**
 * Checks a booking's pair against the route and returns its canonical cities; a city the bus does not serve is refused.
 * The drop-off must come after nothing: every destination is past every boarding city.
 */
export function resolveRoutePair(trip: RouteTrip, boardingCity: string, dropOffCity?: string | null) {
  const from = matchBoardingCity(trip, boardingCity) ?? boardingCity;
  if (!dropOffCity?.trim()) return { boardingCity: from, dropOffCity: trip.destination };
  const to = matchDestination(trip, dropOffCity);
  if (!to) throw new BadRequestException(`الرحلة لا تتوقف في ${dropOffCity}`);
  return { boardingCity: from, dropOffCity: to };
}

/** Prisma rows for a trip's destination stops, from a DTO list. */
export function toDestinationStops(rows: { city: string; place?: string; arrivalTime: string }[] | undefined, destination: string) {
  const seen = new Set<string>();
  return (rows ?? []).map((row, index) => {
    const city = row.city.trim();
    if (sameCity(city, destination)) throw new BadRequestException(`${city} هي آخر وجهة للرحلة، لا تُضاف كوجهة وسيطة`);
    if (seen.has(norm(city))) throw new BadRequestException(`الوجهة ${city} مكررة`);
    seen.add(norm(city));
    const arrivalTime = new Date(row.arrivalTime);
    if (Number.isNaN(arrivalTime.getTime())) throw new BadRequestException(`موعد الوصول إلى ${city} غير صحيح`);
    return { city, place: row.place?.trim() || null, arrivalTime, sortOrder: index };
  });
}

/** Prisma rows for a trip's price table, from a DTO list; a pair given twice keeps the last. */
export function toRoutePrices(rows: { fromCity: string; toCity: string; price: number }[] | undefined) {
  const byPair = new Map<string, { fromCity: string; toCity: string; price: number }>();
  for (const row of rows ?? []) {
    const fromCity = row.fromCity.trim();
    const toCity = row.toCity.trim();
    if (!fromCity || !toCity) continue;
    byPair.set(`${norm(fromCity)}|${norm(toCity)}`, { fromCity, toCity, price: row.price });
  }
  return [...byPair.values()];
}

/** The way back of a route: the destination stops of a return are the outbound's boarding cities, last first. */
export function reversedDropStops(
  outbound: RouteTrip & { departureTime: Date; estimatedArrivalAt?: Date | null; arrivalTime?: Date },
  returnDeparture: Date,
) {
  const cities = boardingCities(outbound);
  if (cities.length < 2) return [];
  // The road time from each city to the first destination it reached: a stay between destinations is not road time.
  const firstStop = [...(outbound.destinationStops ?? [])].sort((a, b) => a.arrivalTime.getTime() - b.arrivalTime.getTime())[0];
  const reachedAt = (firstStop?.arrivalTime ?? outbound.estimatedArrivalAt ?? outbound.arrivalTime ?? outbound.departureTime).getTime();
  // Each city is as far from the destinations on the way back as it was on the way there.
  const drops = cities.slice(1).reverse();
  return drops.map((city, index) => {
    const leftAt = cityDepartureTime(outbound, city)!.getTime();
    const travel = Math.max(0, reachedAt - leftAt);
    const station = outbound.departureAreas?.find((row) => sameCity(row.city, city))?.station ?? null;
    return { city, place: station, arrivalTime: new Date(returnDeparture.getTime() + travel), sortOrder: index };
  });
}

/** The way back's price table: the outbound's pairs turned around (Y → X costs what X → Y did). */
export const reversedRoutePrices = (outbound: RouteTrip) =>
  (outbound.routePrices ?? []).map((row) => ({ fromCity: row.toCity, toCity: row.fromCity, price: new Prisma.Decimal(Number(row.price)) }));
