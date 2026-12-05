import { BookingKind, BookingServiceType } from '@prisma/client';

/** Which parts each kind of booking is made of; the server checks a request against this. */
export const BOOKING_KIND_PARTS: Record<BookingKind, { outbound: boolean; return: boolean; stay: boolean }> = {
  TRANSPORT_ROUND: { outbound: true, return: true, stay: false },
  TRANSPORT_OUTBOUND: { outbound: true, return: false, stay: false },
  TRANSPORT_RETURN: { outbound: false, return: true, stay: false },
  PACKAGE_ROUND_STAY: { outbound: true, return: true, stay: true },
  PACKAGE_OUTBOUND_STAY: { outbound: true, return: false, stay: true },
  PACKAGE_STAY_RETURN: { outbound: false, return: true, stay: true },
  PACKAGE_ROUND_NO_STAY: { outbound: true, return: true, stay: false },
};

export const BOOKING_KIND_LABELS: Record<BookingKind, string> = {
  TRANSPORT_ROUND: 'نقل · ذهاب وعودة',
  TRANSPORT_OUTBOUND: 'نقل · ذهاب فقط',
  TRANSPORT_RETURN: 'نقل · عودة فقط',
  PACKAGE_ROUND_STAY: 'باقة · ذهاب وعودة مع السكن',
  PACKAGE_OUTBOUND_STAY: 'باقة · ذهاب فقط مع السكن',
  PACKAGE_STAY_RETURN: 'باقة · سكن وعودة فقط',
  PACKAGE_ROUND_NO_STAY: 'باقة · ذهاب وعودة بدون سكن',
};

/** What the customer bought. The admin panel and the app keep the same words in their own copies of this list. */
export const BOOKING_SERVICE_LABELS: Record<BookingServiceType, string> = {
  TRANSPORT_ONLY: 'نقل فقط',
  WITH_HOTEL: 'نقل مع سكن',
  WITH_VISITS: 'نقل مع زيارة معالم',
  WITH_HOTEL_VISITS: 'نقل مع سكن مع زيارة معالم',
  VISITS_ONLY: 'زيارة معالم',
};

/** Which way the booking goes, read from its kind. */
export const BOOKING_KIND_DIRECTIONS: Record<BookingKind, string> = {
  TRANSPORT_ROUND: 'ذهاب وعودة',
  TRANSPORT_OUTBOUND: 'ذهاب فقط',
  TRANSPORT_RETURN: 'عودة فقط',
  PACKAGE_ROUND_STAY: 'ذهاب وعودة',
  PACKAGE_OUTBOUND_STAY: 'ذهاب فقط',
  PACKAGE_STAY_RETURN: 'عودة فقط',
  PACKAGE_ROUND_NO_STAY: 'ذهاب وعودة',
};

const HOTEL_SERVICES: BookingServiceType[] = ['WITH_HOTEL', 'WITH_HOTEL_VISITS'];
const VISIT_SERVICES: BookingServiceType[] = ['WITH_VISITS', 'WITH_HOTEL_VISITS', 'VISITS_ONLY'];

export const serviceTypeOf = (stay: boolean, visits: boolean): BookingServiceType =>
  stay ? (visits ? 'WITH_HOTEL_VISITS' : 'WITH_HOTEL') : visits ? 'WITH_VISITS' : 'TRANSPORT_ONLY';

/** What a booking on this trip bought: a landmarks tour is always the tour itself, whatever else was asked. */
export const bookingServiceTypeFor = (tripBookingType: string | null | undefined, stay: boolean, visits: boolean): BookingServiceType =>
  tripBookingType === 'VISITS_ONLY' ? 'VISITS_ONLY' : serviceTypeOf(stay, visits);
export const serviceHasStay = (serviceType: string | null | undefined) => HOTEL_SERVICES.includes(serviceType as BookingServiceType);
export const serviceHasVisits = (serviceType: string | null | undefined) => VISIT_SERVICES.includes(serviceType as BookingServiceType);

/**
 * Whether a booking was sold as a package: a fixed package, or one the customer built, or the counter's package sold without
 * its stay. The kinds named PACKAGE_* with a stay are any journey with a stay, transport + stay included, so they alone
 * do not make a package.
 */
export const isPackageBooking = (booking: { kind?: string | null; packageId?: string | null; customPackageId?: string | null }) =>
  !!booking.packageId || !!booking.customPackageId || booking.kind === 'PACKAGE_ROUND_NO_STAY';

/**
 * The one label for a booking's type, built from what is stored on the booking, so the bookings list, the booking's
 * page, the manifest, the invoice and the app all say the same thing: "نقل مع سكن · ذهاب فقط", with "باقة ·" before a package.
 * A ذهاب فقط on a round trip stays ذهاب فقط: it does not ride back (see ridesBack in linked-seats.util).
 */
export function bookingTypeLabel(booking: {
  serviceType?: BookingServiceType | string | null;
  kind?: BookingKind | string | null;
  packageId?: string | null;
  customPackageId?: string | null;
  // Any trip the caller selected; only its direction is read, and a caller without one gets the kind's own words.
  trip?: { direction?: string | null; [field: string]: unknown } | null;
}) {
  const service = BOOKING_SERVICE_LABELS[(booking.serviceType ?? 'TRANSPORT_ONLY') as BookingServiceType] ?? BOOKING_SERVICE_LABELS.TRANSPORT_ONLY;
  const kind = booking.kind as BookingKind | null | undefined;
  // A landmarks tour starts and ends at its gathering point, so it has no direction to name.
  const direction = kind && booking.serviceType !== 'VISITS_ONLY' ? BOOKING_KIND_DIRECTIONS[kind] : null;
  return [isPackageBooking(booking) ? 'باقة' : null, service, direction].filter(Boolean).join(' · ');
}
