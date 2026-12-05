export const BOOKING_TYPES = ['TRANSPORT_ONLY', 'WITH_HOTEL', 'WITH_VISITS', 'WITH_HOTEL_VISITS', 'VISITS_ONLY'];

const HOUSING_TYPES = ['WITH_HOTEL', 'WITH_HOTEL_VISITS'];

export const HOUSING_BOOKING_TYPES = HOUSING_TYPES;

export const includesHousing = (bookingType: string) => HOUSING_TYPES.includes(bookingType);

/** A branch can sell a stay on a transport trip, or transport alone on a housing trip, so the booking decides and not only the trip. */
export const bookingHasStay = (tripBookingType: string, booking: { kind: string | null; roomChoice: string | null; stayHotelId: string | null }) =>
  !!booking.stayHotelId || !!booking.roomChoice || (includesHousing(tripBookingType) && !booking.kind);

const VISIT_TYPES = ['WITH_VISITS', 'WITH_HOTEL_VISITS', 'VISITS_ONLY'];

/** Whether the trip's programme has sightseeing visits a booking may include. */
export const includesVisits = (bookingType: string) => VISIT_TYPES.includes(bookingType);

/**
 * A landmarks tour (زيارة معالم فقط): the bus tours one city's landmarks from its gathering point and brings everyone back
 * there, so it has one city, no stay and no way back; its programme is the trip itself.
 */
export const isLandmarkTour = (bookingType: string | null | undefined) => bookingType === 'VISITS_ONLY';
