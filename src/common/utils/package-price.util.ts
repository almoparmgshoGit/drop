import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

/** A package is sold to one to four people; a bigger group books it more than once. */
export const PACKAGE_MAX_PERSONS = 4;

type Money = Prisma.Decimal | number;
export type PackagePrices = { price: Money; price2: Money; price3: Money; price4: Money };

/** The Prisma select that carries everything a package's price needs. */
export const PACKAGE_PRICE_SELECT = { price: true, price2: true, price3: true, price4: true } as const;

const halalas = (value: Money) => Math.round(Number(value) * 100);

/** What the whole group pays for the package, in halalas: each group size has its own total, not a price per head. */
export function packageGroupTotal(pkg: PackagePrices, persons: number) {
  if (persons < 1 || persons > PACKAGE_MAX_PERSONS) {
    throw new BadRequestException(`الباقة تُحجز من شخص واحد إلى ${PACKAGE_MAX_PERSONS} أشخاص`);
  }
  return halalas([pkg.price, pkg.price2, pkg.price3, pkg.price4][persons - 1]);
}

/** One of a trip's package departures: the package, and the trip back its price covers. */
export type TripDeparture<P> = { packageId: string; returnTripId: string | null; package: P };

/** The Prisma include of a trip's package departures, with the package fields asked for. */
export const departuresWith = <S extends Prisma.PackageSelect>(select: S) =>
  ({ packageDepartures: { select: { packageId: true, returnTripId: true, package: { select } } } }) as const;

/** The trip as one package sells it, or as an ordinary trip when packageId is empty or not one of its packages. */
export type SoldTrip<T, P> = Omit<T, 'packageDepartures'> & { packageId: string | null; packageReturnTripId: string | null; package: P | null };

/** Whether the trip is an outbound of that package. */
export const isOnPackage = (trip: { packageDepartures: { packageId: string }[] }, packageId: string | null | undefined) =>
  !!packageId && trip.packageDepartures.some((row) => row.packageId === packageId);

/**
 * A trip as a booking buys it. A trip may be on several fixed packages; it sells as one of them only when the booking is for
 * that package (the packages tab, or the counter's fixed packages), with that package's price and trip back. Otherwise it is
 * an ordinary trip at its own type and price, so no package (price, group size, all-inclusive stay) is on it.
 */
export function soldAs<T extends { packageDepartures: TripDeparture<unknown>[] }>(
  trip: T,
  packageId: string | null | undefined,
): SoldTrip<T, T['packageDepartures'][number]['package']> {
  const { packageDepartures, ...rest } = trip;
  const row = packageId ? packageDepartures.find((departure) => departure.packageId === packageId) : undefined;
  return { ...rest, packageId: row?.packageId ?? null, packageReturnTripId: row?.returnTripId ?? null, package: row?.package ?? null };
}

/** The totals customers choose from, in riyals, one per group size. */
export const packagePriceTiers = (pkg: PackagePrices) =>
  [pkg.price, pkg.price2, pkg.price3, pkg.price4].map((total, index) => ({ persons: index + 1, total: Number(total) }));
