import { sameCity } from './route.util';

/**
 * A booking's own stretch of a multi-city route (مدينة الصعود ← مدينة النزول), for the sheets and lists staff read.
 * Null cities on a booking mean the trip's origin / last destination; a booking made before routes recorded no city at
 * all, and its gathering point tells where it boards (BoardingPoint.area, null = the origin).
 */

type PointArea = { name: string; area?: string | null };
export type BookingRouteTrip = { origin: string; destination: string; boardingPoints?: PointArea[] };
export type BookingRouteFields = { boardingCity?: string | null; dropOffCity?: string | null; boardingPointName?: string | null };

/** Only points in another city say anything, so this is all a query needs to select of a trip's points. */
export const POINT_AREA_SELECT = { where: { area: { not: null } }, select: { name: true, area: true } } as const;

export function bookingBoardingCity(trip: BookingRouteTrip, booking: BookingRouteFields) {
  if (booking.boardingCity?.trim()) return booking.boardingCity.trim();
  const point = booking.boardingPointName ? trip.boardingPoints?.find((row) => row.name === booking.boardingPointName) : undefined;
  return point?.area?.trim() || trip.origin;
}

export const bookingDropOffCity = (trip: Pick<BookingRouteTrip, 'destination'>, booking: BookingRouteFields) => booking.dropOffCity?.trim() || trip.destination;

export const bookingRoute = (trip: BookingRouteTrip, booking: BookingRouteFields) => ({
  boardingCity: bookingBoardingCity(trip, booking),
  dropOffCity: bookingDropOffCity(trip, booking),
});

/**
 * A round-journey rider coming back on the reverse under their outbound booking: they get off where they boarded on the
 * way there, and board where the way there left them when the reverse boards in that city, else at its start.
 */
export function returnRideRoute(reverse: { origin: string; departureAreas?: { city: string }[] }, outbound: BookingRouteTrip, booking: BookingRouteFields) {
  const there = bookingRoute(outbound, booking);
  const boardsBack = sameCity(there.dropOffCity, reverse.origin) || !!reverse.departureAreas?.some((row) => sameCity(row.city, there.dropOffCity));
  return { boardingCity: boardsBack ? there.dropOffCity : reverse.origin, dropOffCity: there.boardingCity };
}

/** Orders rows by a city's place on the route; a city off the list goes last, so nobody drops out of a sheet. */
export const cityRank = (order: string[], city: string) => {
  const index = order.findIndex((name) => sameCity(name, city));
  return index < 0 ? order.length : index;
};

type RouteRow = {
  boardingCity: string | null;
  dropOffCity: string | null;
  boardingPointName: string | null;
  trip: { origin: string; destination: string; boardingPoints?: { name: string; area: string | null }[]; departureAreas?: unknown[]; destinationStops?: unknown[]; _count?: { routePrices: number } };
};

/**
 * Where the booking boards and gets off (مدينة الصعود ← مدينة النزول), the trip's own ends when it recorded none, and
 * whether the trip is a multi-city route at all, so a list shows the cities only where they say something.
 */
export function withRoute<T extends RouteRow>(item: T) {
  const multiCity = !!(item.trip.departureAreas?.length || item.trip.destinationStops?.length || item.trip._count?.routePrices);
  return { ...item, route: { ...bookingRoute(item.trip, item), multiCity } };
}
