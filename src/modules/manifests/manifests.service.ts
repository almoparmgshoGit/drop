import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { assertTripUnlocked, hiddenTripIds } from '../../common/utils/trip-account-lock.util';
import { tripClosing } from '../closings/period-lock';
import { BookingStatus, Prisma } from '@prisma/client';
import { NotificationsService } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { bookingTypeLabel } from '../../common/utils/booking-kinds.util';
import { bookingHasStay, includesHousing } from '../../common/utils/booking-types.util';
import { tripSeatLayout } from '../../common/utils/bus-layout.util';
import { goOnlyBookings, returningBookingIds, reverseSeatsSummary } from '../../common/utils/linked-seats.util';
import { tripRatingSummaries } from '../../common/utils/trip-ratings.util';
import { decisionClosure, hotelBookingCost, paymentFigures } from '../../common/utils/payment.util';
import { passengerWeights } from '../../common/utils/housing-price.util';
import { cityTripWhere, servedCity } from '../../common/utils/branch-city.util';
import { PermissionScope, ScopeUser, bookingInScope, bookingWhere, canReachTrip, completeScopeUser, loadScopeFor } from '../../common/utils/permission-scope.util';
import { riyadhDate, riyadhDayRange } from '../../common/utils/time.util';
import { boardingCities, isMultiCity, routeDestinations } from '../../common/utils/route.util';
import { POINT_AREA_SELECT, bookingRoute, cityRank, returnRideRoute } from '../../common/utils/booking-route.util';
import { shareLayers, shareWhole } from '../../common/utils/money-split.util';
import { toHalalas, toSar } from '../bookings/bookings.service';
import { compareSeats } from '../../common/utils/seat-label.util';
import { RUNNING_EXPENSES_SELECT, runningExpenses } from '../invoices/trip-accounts.service';
import { EXPENSE_CATEGORY_LABELS } from '../closings/general-expenses.service';
import { journeyCodeOf } from '../../common/utils/trip-code.util';
import { tripStageView } from '../../common/utils/trip-stage.util';
import { birthDay } from '../../common/utils/identity.util';
import { PROFILE_ACCOUNT_SELECT, PROFILE_PASSENGER_SELECT, passengerProfiles } from '../../common/utils/passenger-profile.util';

export type ManifestActor = ScopeUser & { userId: string; permissions: string[] };

/** The keys whose «مدينته» widens a trip's inventory (its bookings' passengers and money). */
const INVENTORY_SCOPE_KEYS = ['manifests.inventory', 'trip_accounts.view'];

const ON_MANIFEST: BookingStatus[] = ['CONFIRMED', 'BOARDED', 'PENDING_CANCELLATION_REVIEW'];

type PaymentChannel = 'cash' | 'network' | 'transfer';
const CHANNEL_BY_METHOD: Record<string, PaymentChannel> = { cash: 'cash', transfer: 'transfer', mada: 'network', card: 'network', network: 'network' };
const CHANNEL_BY_COLLECTION: Record<string, PaymentChannel> = { CASH: 'cash', NETWORK: 'network', TRANSFER: 'transfer', ONLINE: 'network' };

const SOURCE_LABELS: Record<string, string> = { APP: 'التطبيق', BRANCH: 'الفرع' };

/** How a trip expense left the company's money: paid now by a channel, or not out of the trip's cash (deferred, prepaid, unknown). */
type ExpenseChannel = PaymentChannel | 'other';
const EXPENSE_GROUPS = ['DRIVER', 'ADMIN', 'OTHER'] as const;
const GROUP_LABELS: Record<string, string> = { DRIVER: 'سائق', ADMIN: 'إدارية', OTHER: 'أخرى' };
const CHANNEL_LABELS: Record<PaymentChannel, string> = { cash: 'نقدًا', network: 'شبكة', transfer: 'تحويل' };
const SETTLEMENT_LABELS: Record<string, string> = { DUE_MONTH_END: 'آجل نهاية الشهر', PREPAID: 'مدفوع مسبقًا' };
/** The trip's expense lines for the inventory's detail, on top of what runningExpenses reads. */
const EXPENSE_LINES_SELECT = {
  accountEntries: {
    where: { voidedAt: null },
    orderBy: { spentOn: 'asc' },
    select: {
      id: true, amount: true, chargedTo: true, settlement: true, hotelExtra: true, method: true, spentOn: true, supplierName: true, notes: true, createdByName: true,
      category: { select: { group: true, name: true } },
    },
  },
  // Settled and open custodies alike: an open one's expenses show «قيد التسوية» until it is settled.
  custodies: {
    orderBy: { issuedAt: 'asc' },
    select: {
      number: true, status: true, recipientName: true, spentAmount: true, settledAt: true,
      expenses: { where: { voidedAt: null }, orderBy: { spentOn: 'asc' }, select: { id: true, amount: true, spentOn: true, supplierName: true, notes: true, category: { select: { group: true, name: true } } } },
    },
  },
  /** Expenses recorded with this trip named on the expenses page or by a posted payment voucher. */
  generalExpenses: {
    // Approved only: one still waiting for approval (or refused) moved no money.
    where: { voidedAt: null, status: 'APPROVED' },
    orderBy: { spentOn: 'asc' },
    select: { id: true, number: true, amount: true, category: true, method: true, spentOn: true, description: true, supplierName: true, createdByName: true, branch: { select: { name: true } } },
  },
} satisfies Prisma.TripSelect;

/** The passenger's name and room type are always printed; these are what staff may add or leave out for the hotel. */
export const HOUSING_SHEET_COLUMNS = ['booking', 'seat', 'gender', 'nationality', 'nationalId', 'birthDate', 'phone', 'hotel', 'nights', 'room', 'hotelNote', 'staffNotes'];
// Staff notes are internal, so they reach a hotel only if someone chooses to send them.
const DEFAULT_SHEET_COLUMNS = ['booking', 'gender', 'nationality', 'nationalId', 'birthDate', 'phone', 'room', 'hotelNote'];
const MAX_PASSENGER_NOTE = 300;
const DAY_MS = 24 * 60 * 60 * 1000;

const MANIFEST_BOOKING_SELECT = {
  id: true,
  // Whose sale it is: a branch's, or (no branch) the city it was sold in, for the «فرعه / مدينته» scope.
  sellingCityId: true,
  // An app / website booking (no branch, not a marketer's) reaches a branch the owner let see them.
  source: true,
  marketerId: true,
  bookingReference: true,
  status: true,
  updatedAt: true,
  boardingPointName: true,
  boardingCity: true,
  dropOffCity: true,
  kind: true,
  packageId: true,
  customPackageId: true,
  serviceType: true,
  leg: true,
  roomChoice: true,
  stayNights: true,
  stayHotelId: true,
  stayHotel: { select: { name: true } },
  branchId: true,
  branch: { select: { name: true } },
  // What is still owed on the booking, for the cashier's sheet; only shown to staff who may see collections.
  payment: { select: { amount: true, walletAmount: true, status: true } },
  collections: { select: { amount: true } },
  /** إسناد التحصيل: the employee who collects what is still owed, beside it on the sheet. */
  collectionAssigneeName: true,
  createdByName: true,
  user: { select: { phone: true, ...PROFILE_ACCOUNT_SELECT } },
  passengers: {
    // A cancelled ticket's passenger is off the bus: no row, no seat, no count.
    where: { cancelled: false },
    // The booking's owner first, so the account phone below lands on them.
    orderBy: { position: 'asc' },
    // Signed ticket tokens stay out on purpose: a manifest is printed and passed around.
    select: {
      ...PROFILE_PASSENGER_SELECT,
      fullName: true,
      phone: true,
      nationalId: true,
      birthDate: true,
      notes: true,
      seatNumber: true,
      hotelRoom: { select: { id: true, number: true, numbered: true, seq: true, type: true, capacity: true, hotelBookingId: true, hotelBooking: { select: { hotel: { select: { name: true } } } } } },
      ticket: { select: { isBoarded: true, boardedAt: true, returnBoardedAt: true, noShowAt: true, returnNoShowAt: true } },
    },
  },
} satisfies Prisma.BookingSelect;

type SharedRoomCount = { number: string; capacity: number; _count: { occupants: number } };

/**
 * The beds paid for but left empty (الهادر): every shared room's capacity less the people placed in it, room by room.
 * Private rooms are left out, since a family pays for the whole room whatever its size.
 */
export function wastedBeds(stays: { hotelName: string; rooms: SharedRoomCount[] }[]) {
  const rooms = stays
    .flatMap((stay) =>
      stay.rooms.map((room) => ({
        hotelName: stay.hotelName,
        number: room.number,
        capacity: room.capacity,
        occupants: room._count.occupants,
        empty: Math.max(0, room.capacity - room._count.occupants),
      })),
    )
    .filter((room) => room.empty > 0)
    .sort((a, b) => a.hotelName.localeCompare(b.hotelName, 'ar') || (parseInt(a.number, 10) || 0) - (parseInt(b.number, 10) || 0) || a.number.localeCompare(b.number));
  // How many shared rooms exist at all, so "none wasted" is not claimed before any room was entered.
  const sharedRooms = stays.reduce((total, stay) => total + stay.rooms.length, 0);
  return { beds: rooms.reduce((total, room) => total + room.empty, 0), rooms, sharedRooms };
}

@Injectable()
export class ManifestsService {
  constructor(
    private prisma: PrismaService,
    private notifications: NotificationsService,
  ) {}

  /**
   * Whose passengers this employee may see on a manifest: their own branch's sales, or their cities' (branches and app
   * sales) when manifests.view is «مدينته»; everyone for an admin or cities.all. Behaviour change (2026-12-13): a branch no
   * longer sees every passenger of its city's trips, and bookings.all_branches no longer widens it.
   */
  private async visibleBranch(actor: ManifestActor, keys: readonly string[] = ['manifests.view']): Promise<PermissionScope> {
    const scope = await loadScopeFor(this.prisma, actor, keys);
    if (scope.kind === 'BRANCH' && !scope.branchId) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
    return scope;
  }

  /** The trips an employee works with: those their cities own (Trip.ownerCityId); every trip for an admin or cities.all. */
  private async assertTripInReach(actor: ManifestActor, trip: { ownerCityId: string | null }) {
    if (!canReachTrip(await completeScopeUser(this.prisma, actor), trip)) throw new ForbiddenException('هذه الرحلة خارج نطاق مدينتك');
  }

  async getManifest(actor: ManifestActor, tripId: string) {
    const visible = await this.visibleBranch(actor);
    const seesPayments = actor.permissions.includes('collections.view') || actor.permissions.includes('bookings.view');
    const trip = await this.prisma.trip.findUnique({
      where: { id: tripId },
      include: {
        bus: { select: { plateNumber: true, model: true } },
        accommodations: { select: { name: true, nights: true } },
        hotelBookings: {
          where: { status: 'CONFIRMED' },
          orderBy: { number: 'asc' },
          select: {
            checkIn: true,
            checkOut: true,
            earlyCheckIn: true,
            hotel: { select: { name: true } },
            rooms: { where: { type: 'SHARED' }, select: { number: true, capacity: true, _count: { select: { occupants: true } } } },
          },
        },
        housingSheet: true,
        drivers: { orderBy: { isPrimary: 'desc' }, select: { user: { select: { name: true, phone: true, driverProfile: { select: { iqamaNumber: true } } } } } },
        supervisors: { orderBy: { isPrimary: 'desc' }, select: { user: { select: { name: true, phone: true } } } },
        seats: { select: { seatNumber: true, isBooked: true, heldUntil: true } },
        bookings: { where: { status: { in: ON_MANIFEST } }, select: MANIFEST_BOOKING_SELECT },
        // A multi-city route: where each passenger boards and gets off, and a branch in any of its cities serves it.
        departureAreas: { select: { city: true, departureTime: true, station: true } },
        destinationStops: { select: { city: true, place: true, arrivalTime: true, sortOrder: true } },
        routePrices: { select: { fromCity: true, toCity: true, price: true } },
        boardingPoints: POINT_AREA_SELECT,
      },
    });
    if (!trip) throw new NotFoundException('Trip not found');
    await this.assertTripInReach(actor, trip);

    const [{ bookingIds: goOnly }, reverse, ratingSummaries] = await Promise.all([
      goOnlyBookings(this.prisma, [tripId]),
      reverseSeatsSummary(this.prisma, tripId),
      tripRatingSummaries(this.prisma, [tripId]),
    ]);

    // A round trip's passengers ride back on the reverse under their outbound booking, so its sheet must list them too.
    const isReverseOpen = trip.reverseOfTripId && ['PUBLISHED', 'COMPLETED'].includes(trip.tripStatus);
    const returningIds = isReverseOpen ? await returningBookingIds(this.prisma, trip.reverseOfTripId!) : [];
    const returning = returningIds.length > 0
      ? await this.prisma.booking.findMany({ where: { id: { in: returningIds } }, select: MANIFEST_BOOKING_SELECT })
      : [];
    // Riders coming back carry their outbound booking, whose gathering point is one of the way there's points.
    const outbound = returning.length > 0
      ? await this.prisma.trip.findUnique({ where: { id: trip.reverseOfTripId! }, select: { origin: true, destination: true, boardingPoints: POINT_AREA_SELECT } })
      : null;
    const multiCity = isMultiCity(trip);
    const isReturn = !!trip.reverseOfTripId;
    // The way there is read by where people board, the way back by where they get off.
    const cityOrder = isReturn ? routeDestinations(trip) : boardingCities(trip);
    const sheetCity = (row: { boardingCity: string; dropOffCity: string }) => cityRank(cityOrder, isReturn ? row.dropOffCity : row.boardingCity);

    const everyone = [...trip.bookings.map((booking) => ({ booking, isReturning: false })), ...returning.map((booking) => ({ booking, isReturning: true }))];
    // A seat sold by another branch still shows as taken, but whose it is stays with that branch.
    const takenSeats = new Set(everyone.flatMap(({ booking }) => booking.passengers.map((p) => p.seatNumber).filter(Boolean)));
    const passengers = everyone
      // Their branch's sales, or their cities' at «مدينته».
      .filter(({ booking }) => bookingInScope(visible, { ...booking, trip: { ownerCityId: trip.ownerCityId } }))
      .flatMap(({ booking, isReturning }) => {
        // The owner's account stands in for what their own row lacks, the same as the rooming screen.
        const profiles = passengerProfiles(booking.passengers, booking.user);
        const route = isReturning && outbound ? returnRideRoute(trip, outbound, booking) : bookingRoute(trip, booking);
        // The booking's balance, the same figures as قيد الدفع; a round trip's way back reads its outbound booking.
        const figures = seesPayments ? paymentFigures(booking.payment, booking.collections) : null;
        const payment = figures
          ? { isPaid: figures.isPaid || figures.remaining === 0, received: toSar(figures.received), remaining: toSar(figures.remaining), assigneeName: booking.collectionAssigneeName ?? null, responsible: booking.collectionAssigneeName ?? booking.createdByName ?? null }
          : null;
        return booking.passengers.map((p, idx) => ({
          isReturning,
          /** Per booking, not per passenger; null for staff without collections.view or bookings.view. */
          payment,
          /** مدينة الصعود / مدينة النزول: on a multi-city route each passenger rides their own stretch of it. */
          boardingCity: route.boardingCity,
          dropOffCity: route.dropOffCity,
          passengerId: p.id,
          bookingId: booking.id,
          bookingReference: booking.bookingReference,
          bookingStatus: booking.status,
          bookingUpdatedAt: booking.updatedAt,
          // The booking's own type, the same words as the bookings list, its page, the invoice and the app.
          // A rider coming back was booked on its round trip's way there, whatever this sheet's own direction.
          bookingKind: bookingTypeLabel({ ...booking, trip: { direction: isReturning ? 'ROUND_TRIP' : trip.direction } }),
          leg: booking.leg,
          goOnly: goOnly.has(booking.id),
          branchName: booking.branch?.name ?? null,
          // The stay was on the way out; it is not this sheet's business.
          isHoused: !isReturning && bookingHasStay(trip.bookingType, booking),
          stayHotelName: isReturning ? null : booking.stayHotel?.name ?? null,
          stayNights: isReturning ? null : booking.stayNights,
          roomChoice: isReturning ? null : booking.roomChoice,
          fullName: p.fullName,
          // The account phone belongs to whoever booked, so it only represents the first passenger.
          phone: p.phone ?? (idx === 0 ? booking.user.phone : null),
          nationalId: p.nationalId,
          /** Only what was recorded for this traveller (YYYY-MM-DD): the account's own date could be another person's. */
          birthDate: birthDay(p.birthDate),
          gender: profiles.get(p.id)?.gender ?? null,
          nationality: profiles.get(p.id)?.nationality ?? null,
          notes: p.notes,
          seatNumber: p.seatNumber,
          roomType: isReturning ? null : p.hotelRoom?.type ?? null,
          roomLabel: isReturning ? null : p.hotelRoom?.number ?? null,
          roomId: isReturning ? null : p.hotelRoom?.id ?? null,
          /** False while the room waits for the hotel's number, so roomLabel is its sheet placeholder «غرفة n». */
          roomNumbered: isReturning ? null : p.hotelRoom?.numbered ?? null,
          roomSeq: isReturning ? null : p.hotelRoom?.seq ?? null,
          roomCapacity: isReturning ? null : p.hotelRoom?.capacity ?? null,
          roomStayId: isReturning ? null : p.hotelRoom?.hotelBookingId ?? null,
          hotelName: isReturning ? null : p.hotelRoom?.hotelBooking.hotel.name ?? null,
          boardingPointName: isReturning ? null : booking.boardingPointName,
          isBoarded: isReturning ? !!p.ticket?.returnBoardedAt : p.ticket?.isBoarded ?? false,
          boardedAt: isReturning ? p.ticket?.returnBoardedAt ?? null : p.ticket?.boardedAt ?? null,
          /** The trip was executed without this passenger aboard (لم يحضر). */
          isNoShow: isReturning ? !!p.ticket?.returnNoShowAt && !p.ticket?.returnBoardedAt : !!p.ticket?.noShowAt && !p.ticket?.isBoarded,
        }));
      })
      // Passengers saved without a seat come last, after the seated ones; a multi-city sheet goes city by city first.
      .sort((a, b) => (multiCity ? sheetCity(a) - sheetCity(b) : 0) || compareSeats(a.seatNumber, b.seatNumber));

    const bySeat = new Map(passengers.filter((p) => p.seatNumber).map((p) => [p.seatNumber, p]));
    const now = new Date();
    const seats = trip.seats
      .map((seat) => {
        const passenger = bySeat.get(seat.seatNumber);
        return {
          seatNumber: seat.seatNumber,
          status: passenger || takenSeats.has(seat.seatNumber) ? 'booked' : seat.isBooked ? 'blocked' : seat.heldUntil && seat.heldUntil > now ? 'held' : 'available',
          passengerName: passenger?.fullName ?? null,
          isBoarded: passenger?.isBoarded ?? false,
        };
      })
      // A seat sold before the reverse opened was never on it, but its passenger still sits there.
      .concat(
        passengers
          .filter((p) => p.isReturning && p.seatNumber && !trip.seats.some((seat) => seat.seatNumber === p.seatNumber))
          .map((p) => ({ seatNumber: p.seatNumber, status: 'booked', passengerName: p.fullName, isBoarded: p.isBoarded })),
      )
      .sort((a, b) => Number(a.seatNumber) - Number(b.seatNumber));

    const housed = passengers.filter((p) => p.isHoused);
    const closing = await tripClosing(this.prisma, tripId);
    const rooms = (type: 'SHARED' | 'PRIVATE') => new Set(housed.filter((p) => p.roomType === type).map((p) => p.roomId)).size;
    const sharedBeds = housed.filter((p) => p.roomChoice === 'SHARED').length;
    const privateByBooking = Object.values(
      housed.filter((p) => p.roomChoice === 'PRIVATE').reduce<Record<string, number>>((counts, p) => ({ ...counts, [p.bookingId]: (counts[p.bookingId] ?? 0) + 1 }), {}),
    );
    // Without a capacity on the trip, each private booking counts as one room until the supervisor decides.
    const estimatedPrivateRooms = privateByBooking.reduce((total, people) => total + Math.ceil(people / Math.max(1, trip.privateRoomCapacity ?? people)), 0);

    return {
      trip: {
        id: trip.id,
        tripCode: trip.tripCode,
        title: trip.title,
        origin: trip.origin,
        destination: trip.destination,
        departureTime: trip.departureTime,
        arrivalTime: trip.arrivalTime,
        tripStatus: trip.tripStatus,
        executedAt: trip.executedAt,
        ...tripStageView(trip),
        bookingType: trip.bookingType,
        busType: trip.busType,
        totalSeats: trip.totalSeats,
        busPlate: trip.bus?.plateNumber ?? null,
        hotelName: trip.hotelBookings.map((b) => b.hotel.name).join('، ') || trip.accommodations[0]?.name || null,
        driver: trip.drivers[0]
          ? { name: trip.drivers[0].user.name, phone: trip.drivers[0].user.phone, iqamaNumber: trip.drivers[0].user.driverProfile?.iqamaNumber ?? null }
          : null,
        supervisors: trip.supervisors.map((s) => s.user.name).filter(Boolean),
        manifestSentAt: trip.manifestSentAt,
        manifestSentByName: trip.manifestSentByName,
        /** The customers' ratings of this trip: how many rated it and their average stars. */
        ratings: ratingSummaries.get(trip.id) ?? { count: 0, average: null },
        crew: [
          ...trip.drivers.map((d, idx) => ({ name: d.user.name, phone: d.user.phone, label: idx === 0 ? 'السائق الأول' : 'السائق الثاني' })),
          ...trip.supervisors.map((s) => ({ name: s.user.name, phone: s.user.phone, label: 'مشرف' })),
        ],
        /** The route's cities in travel order, so the sheet shows its city columns and groups only when they matter. */
        route: {
          multiCity,
          isReturn,
          boardingCities: boardingCities(trip),
          destinations: routeDestinations(trip),
          cities: cityOrder.map((city, index) => {
            const here = passengers.filter((p) => sheetCity(p) === index);
            return { city, passengers: here.length, boarded: here.filter((p) => p.isBoarded).length };
          }),
        },
      },
      passengers,
      layout: tripSeatLayout(trip),
      seats,
      reverse,
      summary: {
        total: passengers.length,
        boarded: passengers.filter((p) => p.isBoarded).length,
        noShow: passengers.filter((p) => p.isNoShow).length,
        available: seats.filter((s) => s.status === 'available').length,
      },
      housing: {
        hasHousing: housed.length > 0 || includesHousing(trip.bookingType),
        /** Housing is read-only once the trip is over or its accounts were closed. */
        lockedReason: ['COMPLETED', 'CANCELLED'].includes(trip.tripStatus)
          ? 'الرحلة منتهية أو ملغاة، فالتسكين للعرض فقط'
          : closing
            ? `الرحلة مغلقة ماليًا (${closing.label})، فالتسكين للعرض فقط`
            : null,
        persons: housed.length,
        sharedBeds,
        privateBeds: privateByBooking.reduce((total, people) => total + people, 0),
        privateBookings: privateByBooking.length,
        undecided: housed.filter((p) => !p.roomChoice).length,
        sharedRoomCapacity: trip.sharedRoomCapacity,
        privateRoomCapacity: trip.privateRoomCapacity,
        estimatedSharedRooms: Math.ceil(sharedBeds / Math.max(1, trip.sharedRoomCapacity)),
        estimatedPrivateRooms,
        sharedRooms: rooms('SHARED'),
        privateRooms: rooms('PRIVATE'),
        unassigned: housed.filter((p) => !p.roomType).length,
        // A shared booking waits for a bed in a shared room (بلا سرير); only a private booking waits for a whole room (بلا غرفة).
        withoutBed: housed.filter((p) => !p.roomType && p.roomChoice !== 'PRIVATE').length,
        withoutRoom: new Set(housed.filter((p) => !p.roomType && p.roomChoice === 'PRIVATE').map((p) => p.bookingId)).size,
        wasted: wastedBeds(trip.hotelBookings.map((stay) => ({ hotelName: stay.hotel.name, rooms: stay.rooms }))),
        stays: trip.hotelBookings.map((stay) => ({
          hotelName: stay.hotel.name,
          checkIn: stay.checkIn,
          checkOut: stay.checkOut,
          nights: Math.round((stay.checkOut.getTime() - stay.checkIn.getTime()) / DAY_MS),
          // Printed for the hotel: the group arrives early on the first day. No price, which is between the company and the hotel.
          earlyCheckIn: stay.earlyCheckIn,
        })),
        sheet: {
          availableColumns: HOUSING_SHEET_COLUMNS,
          columns: trip.housingSheet?.columns ?? DEFAULT_SHEET_COLUMNS,
          note: trip.housingSheet?.note ?? '',
          passengerNotes: Object.fromEntries(
            Object.entries((trip.housingSheet?.passengerNotes ?? {}) as Record<string, string>).filter(([id]) => passengers.some((p) => p.passengerId === id)),
          ),
        },
      },
    };
  }

  /**
   * Hands the passenger list to the trip's drivers and supervisors in the app, before the trip opens for them.
   * They read it without phone numbers; sending again only reminds them, since the list they open is always the current one.
   */
  async sendToCrew(actor: ManifestActor, tripId: string) {
    const trip = await this.prisma.trip.findUnique({
      where: { id: tripId },
      select: { ownerCityId: true, tripStatus: true, _count: { select: { drivers: true, supervisors: true } } },
    });
    if (!trip) throw new NotFoundException('Trip not found');
    await this.assertTripInReach(actor, trip);
    if (trip.tripStatus !== 'PUBLISHED') throw new ConflictException('يُرسل الكشف لرحلة قائمة فقط');
    if (trip._count.drivers + trip._count.supervisors === 0) throw new ConflictException('أسند سائقًا أو مشرفًا للرحلة أولًا');

    const sender = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } });
    const passengerCount = await this.prisma.bookingPassenger.count({ where: { cancelled: false, booking: { tripId, status: { in: ON_MANIFEST } } } });
    const sentAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.trip.update({ where: { id: tripId }, data: { manifestSentAt: sentAt, manifestSentByName: sender?.name ?? null } });
      await this.notifications.toTripCrew(tx, 'CREW_MANIFEST_SENT', tripId, { extra: { senderName: sender?.name ?? 'المكتب', passengerCount } });
    });
    return { manifestSentAt: sentAt, crew: trip._count.drivers + trip._count.supervisors };
  }

  /** Only notes of passengers really on this trip are kept, so the stored object stays small and cannot be filled with anything else. */
  async saveHousingSheet(actor: ManifestActor, tripId: string, dto: { columns: string[]; note?: string; passengerNotes?: Record<string, unknown> }) {
    const trip = await this.prisma.trip.findUnique({ where: { id: tripId }, select: { id: true, ownerCityId: true } });
    if (!trip) throw new NotFoundException('Trip not found');
    await this.assertTripInReach(actor, trip);
    const unknown = dto.columns.find((column) => !HOUSING_SHEET_COLUMNS.includes(column));
    if (unknown) throw new BadRequestException('عمود غير معروف في كشف التسكين');

    const onTrip = await this.prisma.bookingPassenger.findMany({ where: { booking: { tripId } }, select: { id: true } });
    const notes = dto.passengerNotes ?? {};
    const passengerNotes = Object.fromEntries(
      onTrip.flatMap(({ id }) => {
        const text = typeof notes[id] === 'string' ? (notes[id] as string).trim().slice(0, MAX_PASSENGER_NOTE) : '';
        return text ? [[id, text]] : [];
      }),
    );
    const data = { columns: [...new Set(dto.columns)], note: dto.note?.trim() || null, passengerNotes };
    await this.prisma.tripHousingSheet.upsert({ where: { tripId }, create: { tripId, ...data }, update: data });
    return { success: true };
  }

  /**
   * The whole DR journey's inventory in one sheet: the way there and the way back, each with its passengers,
   * and their sums together. Either leg opens it; a way back cancelled with nothing sold on it is left out.
   */
  async getJourneyInventory(actor: ManifestActor, tripId: string) {
    const LEG = { id: true, tripCode: true, origin: true, destination: true, departureTime: true, tripStatus: true, stage: true, codeNumber: true, codePeriod: true, _count: { select: { bookings: true } } } as const;
    const trip = await this.prisma.trip.findUnique({
      where: { id: tripId },
      select: { ...LEG, ownerCityId: true, reverseTrip: { select: LEG }, reverseOf: { select: { ...LEG, reverseTrip: { select: LEG } } } },
    });
    if (!trip) throw new NotFoundException('الرحلة غير موجودة');
    await this.assertTripInReach(actor, trip);
    // جرد الرحلة is the account's money: a locked account keeps it shut too.
    await assertTripUnlocked(this.prisma, actor, tripId, { opening: true });
    const scope = await this.visibleBranch(actor, INVENTORY_SCOPE_KEYS);
    const outbound = trip.reverseOf ?? trip;
    const back = trip.reverseOf ? trip : trip.reverseTrip;
    const legs = back && (back.tripStatus !== 'CANCELLED' || back._count.bookings > 0) ? [outbound, back] : [outbound];
    const inventories = await Promise.all(legs.map((leg) => this.inventoryOf(leg.id, scope)));

    const sum = (pick: (totals: (typeof inventories)[number]['totals']) => number) => toSar(inventories.reduce((total, inv) => total + toHalalas(pick(inv.totals)), 0));
    const places = new Map<string, { place: string; cash: number; network: number; transfer: number; wallet: number; total: number }>();
    for (const row of inventories.flatMap((inv) => inv.places)) {
      const tally = places.get(row.place) ?? { place: row.place, cash: 0, network: 0, transfer: 0, wallet: 0, total: 0 };
      (['cash', 'network', 'transfer', 'wallet', 'total'] as const).forEach((key) => { tally[key] += toHalalas(row[key]); });
      places.set(row.place, tally);
    }
    const collectors = new Map<string, { name: string; branches: string[]; cash: number; network: number; transfer: number; wallet: number; total: number }>();
    for (const row of inventories.flatMap((inv) => inv.collectors)) {
      const tally = collectors.get(row.name) ?? { name: row.name, branches: [], cash: 0, network: 0, transfer: 0, wallet: 0, total: 0 };
      tally.branches = [...new Set([...tally.branches, ...row.branches])];
      (['cash', 'network', 'transfer', 'wallet', 'total'] as const).forEach((key) => { tally[key] += toHalalas(row[key]); });
      collectors.set(row.name, tally);
    }
    const expensesByChannel = { cash: 0, network: 0, transfer: 0, other: 0 };
    inventories.forEach((inv) => (['cash', 'network', 'transfer', 'other'] as const).forEach((key) => { expensesByChannel[key] += toHalalas(inv.expensesByChannel[key]); }));
    // One line per traveller on the journey sheet: a round booking's way there and way back (same group, same position)
    // become one line with both legs' amounts added, so the sheet is not printed twice over.
    type LegRow = (typeof inventories)[number]['rows'][number] & {
      passengerId: string; fullName: string; bookingReference: string; nights: number | null; price: number; housing: number; fare: number; cash: number; network: number; transfer: number; wallet: number;
      isPaid: boolean; collectedBy: string[]; notes: string | null; groupReference: string | null; position: number;
    };
    // Besides the money, each line splits its price: the way there's ticket, the way back's, and the stay.
    const MONEY = ['price', 'housing', 'cash', 'network', 'transfer', 'wallet', 'outboundFare', 'returnFare'] as const;
    type MoneyKey = (typeof MONEY)[number];
    const travellers = new Map<string, { row: LegRow; roles: string[]; seats: (string | null)[]; references: string[]; halalas: Record<MoneyKey, number> }>();
    const amountsOf = (row: LegRow, role: string): Record<MoneyKey, number> => ({
      price: toHalalas(row.price),
      housing: toHalalas(row.housing),
      cash: toHalalas(row.cash),
      network: toHalalas(row.network),
      transfer: toHalalas(row.transfer),
      wallet: toHalalas(row.wallet),
      outboundFare: role === 'OUTBOUND' ? toHalalas(row.fare) : 0,
      returnFare: role === 'RETURN' ? toHalalas(row.fare) : 0,
    });
    inventories.forEach((inv, index) => {
      const role = index === 0 ? 'OUTBOUND' : 'RETURN';
      for (const row of inv.rows as LegRow[]) {
        const key = row.groupReference ? `${row.groupReference}#${row.position}` : row.passengerId;
        const found = travellers.get(key);
        if (!found) {
          travellers.set(key, { row, roles: [role], seats: [row.seatNumber], references: [row.bookingReference], halalas: amountsOf(row, role) });
          continue;
        }
        found.roles.push(role);
        found.seats.push(row.seatNumber);
        if (!found.references.includes(row.bookingReference)) found.references.push(row.bookingReference);
        const added = amountsOf(row, role);
        MONEY.forEach((k) => { found.halalas[k] += added[k]; });
        found.row = {
          ...found.row,
          isPaid: found.row.isPaid && row.isPaid,
          nights: found.row.nights ?? row.nights,
          notes: found.row.notes ?? row.notes,
          collectedBy: [...new Set([...(found.row.collectedBy ?? []), ...(row.collectedBy ?? [])])],
        };
      }
    });
    const rows = [...travellers.values()].map(({ row, roles, seats, references, halalas }) => ({
      ...row,
      ...Object.fromEntries(MONEY.map((k) => [k, toSar(halalas[k])])),
      /** OUTBOUND, RETURN, or both for a round booking. */
      legs: roles,
      seatNumber: seats.some(Boolean) ? seats.map((seat) => seat ?? '—').join(' / ') : null,
      bookingReference: references.join(' / '),
    }));

    return {
      journeyCode: journeyCodeOf(outbound),
      origin: outbound.origin,
      destination: outbound.destination,
      /** The travellers once each, both legs of a round booking on one line. */
      rows,
      legs: legs.map((leg, index) => ({
        id: leg.id,
        tripCode: leg.tripCode,
        role: index === 0 ? 'OUTBOUND' : 'RETURN',
        origin: leg.origin,
        destination: leg.destination,
        departureTime: leg.departureTime,
        tripStatus: leg.tripStatus,
        stage: leg.stage,
        ...inventories[index],
      })),
      places: [...places.values()].map((p) => ({ place: p.place, cash: toSar(p.cash), network: toSar(p.network), transfer: toSar(p.transfer), wallet: toSar(p.wallet), total: toSar(p.total) })),
      collectors: [...collectors.values()].map((c) => ({ name: c.name, branches: c.branches, cash: toSar(c.cash), network: toSar(c.network), transfer: toSar(c.transfer), wallet: toSar(c.wallet), total: toSar(c.total) })),
      /** Both legs' expense lines, each marked with its leg. */
      expenses: inventories.flatMap((inv, index) => inv.expenses.map((line) => ({ ...line, legRole: index === 0 ? 'OUTBOUND' : 'RETURN', tripCode: legs[index].tripCode }))),
      expensesByChannel: { cash: toSar(expensesByChannel.cash), network: toSar(expensesByChannel.network), transfer: toSar(expensesByChannel.transfer), other: toSar(expensesByChannel.other) },
      totals: {
        passengers: inventories.reduce((total, inv) => total + inv.totals.passengers, 0),
        cash: sum((t) => t.cash),
        network: sum((t) => t.network),
        transfer: sum((t) => t.transfer),
        wallet: sum((t) => t.wallet),
        retained: sum((t) => t.retained),
        income: sum((t) => t.income),
        busRental: sum((t) => t.busRental),
        hotelCost: sum((t) => t.hotelCost),
        driverExpenses: sum((t) => t.driverExpenses),
        adminExpenses: sum((t) => t.adminExpenses),
        otherExpenses: sum((t) => t.otherExpenses),
        tripExpenses: sum((t) => t.tripExpenses),
        pendingCustodyExpenses: sum((t) => t.pendingCustodyExpenses),
        generalExpenses: sum((t) => t.generalExpenses),
        net: sum((t) => t.net),
      },
    };
  }

  /**
   * A trip's financial inventory. Its bookings (passengers and money) are those in reach of manifests.inventory /
   * trip_accounts.view: the employee's branch's, or their cities' at «مدينته» (2026-12-13); the trip's own costs stay whole.
   */
  async getInventory(actor: ManifestActor, tripId: string) {
    const trip = await this.prisma.trip.findUnique({ where: { id: tripId }, select: { ownerCityId: true } });
    if (!trip) throw new NotFoundException('Trip not found');
    await this.assertTripInReach(actor, trip);
    await assertTripUnlocked(this.prisma, actor, tripId, { opening: true });
    return this.inventoryOf(tripId, await this.visibleBranch(actor, INVENTORY_SCOPE_KEYS));
  }

  private async inventoryOf(tripId: string, scope: PermissionScope) {
    const trip = await this.prisma.trip.findUnique({
      where: { id: tripId },
      select: {
        ...RUNNING_EXPENSES_SELECT,
        ...EXPENSE_LINES_SELECT,
        direction: true,
        busRentalPrice: true,
        bus: { select: { plateNumber: true, company: true, office: { select: { name: true } } } },
        origin: true,
        destination: true,
        price: true,
        departureAreas: { select: { city: true, departureTime: true } },
        destinationStops: { select: { city: true, arrivalTime: true } },
        routePrices: { select: { fromCity: true, toCity: true, price: true } },
        boardingPoints: POINT_AREA_SELECT,
        accommodations: { select: { nights: true } },
        hotelBookings: {
          where: { status: 'CONFIRMED' },
          select: { nightlyRate: true, privateNightlyRate: true, earlyCheckIn: true, hotel: { select: { name: true } }, earlyCheckInRate: true, rateUnit: true, extraCost: true, checkIn: true, checkOut: true, rooms: { select: { type: true, _count: { select: { occupants: true } } } } },
        },
        bookings: {
          where: bookingWhere(scope),
          select: {
            bookingReference: true,
            status: true,
            source: true,
            branch: { select: { name: true } },
            totalPrice: true,
            refundAmount: true,
            externalRefunded: true,
            heldForCustomer: true,
            groupReference: true,
            payment: { select: { amount: true, walletAmount: true, status: true, method: true, waivedAmount: true } },
            collections: { select: { amount: true, method: true, createdByName: true, branch: { select: { name: true } } } },
            cashMovements: { where: { type: 'BOOKING_REFUND' }, select: { amount: true } },
            createdByName: true,
            collectionAssigneeName: true,
            roomChoice: true,
            kind: true,
            packageId: true,
            customPackageId: true,
            serviceType: true,
            housingAmount: true,
            subtotal: true,
            boardingCity: true,
            dropOffCity: true,
            boardingPointName: true,
            passengers: { where: { cancelled: false }, orderBy: { position: 'asc' }, select: { id: true, fullName: true, notes: true, seatNumber: true } },
          },
        },
      },
    });
    if (!trip) throw new NotFoundException('Trip not found');

    // salaryDeduction / waived: balances closed by a manager's decision («غير محصّل بعد الرحلة»), never cash or card.
    const totals = { cash: 0, network: 0, transfer: 0, wallet: 0, retained: 0, salaryDeduction: 0, waived: 0 };
    const places = new Map<string, { place: string; cash: number; network: number; transfer: number; wallet: number }>();
    // جرد المحصِّلين: who took each amount from the customer, read from the collection itself, not where the booking was made.
    const collectors = new Map<string, { name: string; branches: Set<string>; cash: number; network: number; transfer: number; wallet: number }>();
    const collect = (name: string, channel: PaymentChannel | 'wallet', amount: number, branch: string) => {
      if (!amount) return;
      const tally = collectors.get(name) ?? { name, branches: new Set<string>(), cash: 0, network: 0, transfer: 0, wallet: 0 };
      tally[channel] += amount;
      tally.branches.add(branch);
      collectors.set(name, tally);
    };
    const rows: unknown[] = [];
    // A multi-city route also counts its seats and sales by boarding city; the money itself is counted once, above and below.
    const multiCity = isMultiCity(trip);
    const cityOrder = boardingCities(trip);
    const byCity = new Map<string, { city: string; passengers: number; sales: number }>();

    for (const booking of trip.bookings) {
      const { isPaid, received: online, wallet } = paymentFigures(booking.payment, booking.collections);

      if (booking.status === 'CANCELLED') {
        // Whatever was not refunded stays with the company even though the seats went back on sale.
        const cashRefunded = booking.cashMovements.reduce((sum, row) => sum + toHalalas(row.amount), 0);
        totals.retained += Math.max(0, online + wallet - toHalalas(booking.refundAmount ?? 0) - toHalalas(booking.externalRefunded) - toHalalas(booking.heldForCustomer) - cashRefunded);
        continue;
      }

      // A salary deduction is not money taken: it and the waived part are counted apart.
      const closure = decisionClosure(booking.payment, booking.collections);
      const moneyRows = booking.collections.filter((row) => row.method !== 'SALARY_DEDUCTION');
      const moneyIn = online - closure.salaryDeducted;
      // Money taken by staff is split by how each payment came in; anything else came in one way.
      const byChannel: Record<PaymentChannel, number> = { cash: 0, network: 0, transfer: 0 };
      if (moneyRows.length > 0) {
        moneyRows.forEach((row) => { byChannel[CHANNEL_BY_COLLECTION[row.method]] += toHalalas(row.amount); });
      } else if (moneyIn > 0) {
        byChannel[CHANNEL_BY_METHOD[booking.payment?.method ?? ''] ?? 'network'] = moneyIn;
      }
      const weights = passengerWeights(booking);
      const prices = shareWhole(toHalalas(booking.totalPrice), weights);
      const [cashShares, networkShares, transferShares, walletShares, salaryShares, waivedShares] = shareLayers(
        [byChannel.cash, byChannel.network, byChannel.transfer, wallet, closure.salaryDeducted, closure.waived],
        weights,
      );
      // The stay carried on this booking, inside its price: each traveller's share, so the sheet can show the ticket and the stay apart.
      const housingShares = shareWhole(Math.min(toHalalas(booking.housingAmount ?? 0), toHalalas(booking.totalPrice)), weights);
      const place = booking.branch?.name ?? SOURCE_LABELS[booking.source] ?? 'غير محدد';
      const tally = places.get(place) ?? { place, cash: 0, network: 0, transfer: 0, wallet: 0 };
      // Staff collections name their collector; an app payment and the wallet go to whoever made the booking, else the app.
      const booker = booking.createdByName ?? SOURCE_LABELS[booking.source] ?? 'غير محدد';
      if (moneyRows.length > 0) {
        moneyRows.forEach((row) => collect(row.createdByName ?? booker, CHANNEL_BY_COLLECTION[row.method], toHalalas(row.amount), row.branch?.name ?? place));
      } else {
        (['cash', 'network', 'transfer'] as const).forEach((channel) => collect(booker, channel, byChannel[channel], place));
      }
      collect(booker, 'wallet', wallet, place);
      // Who took this booking's money: each staff collector once, else whoever made it when anything came in.
      const collectedBy = moneyRows.length > 0
        ? [...new Set(moneyRows.map((row) => row.createdByName ?? booker))]
        : moneyIn + wallet > 0 ? [booker] : [];
      const route = bookingRoute(trip, booking);
      const cityKey = route.boardingCity.trim().toLowerCase();
      const cityTally = byCity.get(cityKey) ?? { city: route.boardingCity, passengers: 0, sales: 0 };
      byCity.set(cityKey, cityTally);

      booking.passengers.forEach((passenger, idx) => {
        cityTally.passengers += 1;
        cityTally.sales += prices[idx];
        totals.cash += cashShares[idx];
        totals.network += networkShares[idx];
        totals.transfer += transferShares[idx];
        totals.wallet += walletShares[idx];
        totals.salaryDeduction += salaryShares[idx];
        totals.waived += waivedShares[idx];
        tally.cash += cashShares[idx];
        tally.network += networkShares[idx];
        tally.transfer += transferShares[idx];
        tally.wallet += walletShares[idx];
        rows.push({
          passengerId: passenger.id,
          fullName: passenger.fullName,
          seatNumber: passenger.seatNumber,
          bookingReference: booking.bookingReference,
          bookingType: bookingTypeLabel({ ...booking, trip: { direction: trip.direction } }),
          nights: trip.accommodations[0]?.nights ?? null,
          price: toSar(prices[idx]),
          /** Of the price: the stay, and the ticket (the rest). */
          housing: toSar(housingShares[idx]),
          fare: toSar(prices[idx] - housingShares[idx]),
          cash: toSar(cashShares[idx]),
          network: toSar(networkShares[idx]),
          transfer: toSar(transferShares[idx]),
          wallet: toSar(walletShares[idx]),
          /** «غير محصّل بعد الرحلة»: closed by a decision, charged to an employee's salary and / or waived; not cash. */
          salaryDeduction: toSar(salaryShares[idx]),
          waived: toSar(waivedShares[idx]),
          closedByDecision: closure.closedByDecision,
          decisionLabel: closure.label,
          isPaid,
          place,
          createdBy: booker,
          collectedBy,
          /** إسناد التحصيل: who is charged with collecting this booking's remaining, if anyone. */
          collectionAssignee: booking.collectionAssigneeName,
          boardingCity: route.boardingCity,
          dropOffCity: route.dropOffCity,
          notes: passenger.notes,
          /** A round journey's two bookings share it; with the position it pairs a traveller's two legs on the journey sheet. */
          groupReference: booking.groupReference,
          position: idx,
        });
      });
      places.set(place, tally);
    }

    const collected = totals.cash + totals.network + totals.transfer + totals.wallet;
    // What the employee's salary will pay back is the trip's income too; what was waived is not.
    const income = collected + totals.retained + totals.salaryDeduction;
    const busRental = toHalalas(trip.busRentalPrice ?? 0);
    // The trip's own spending as its account counts it: lines entered on it, its custodies (open ones by what was entered so far)
    // and the general expenses named on it; a line posted to a hotel joins the hotel cost.
    const spent = runningExpenses(trip);
    const hotelCost = trip.hotelBookings.reduce((sum, b) => sum + hotelBookingCost(b), 0) + spent.hotelExtras;
    const tripExpenses = spent.driver + spent.admin + spent.other;
    // The same spending line by line, with how each was paid, so the inventory can show the cash left after it.
    // pending marks an open custody's expense (قيد التسوية): counted now, final when the custody is settled.
    // onBus marks a line posted to the bus company: it comes out of the rent (already inside busRental), so it is listed and
    // its paid cash leaves the trip's cash, but it is not part of tripExpenses.
    const expenseLines: { id: string; date: Date | null; group: string; category: string; description: string | null; source: string; channel: ExpenseChannel; payment: string; amount: number; pending: boolean; onBus?: boolean; supplier?: string | null }[] = [];
    for (const entry of trip.accountEntries) {
      const onBus = entry.chargedTo === 'BUS_COMPANY';
      if (onBus ? entry.category.group === 'INCOME' : entry.chargedTo !== 'OFFICE' || !(EXPENSE_GROUPS as readonly string[]).includes(entry.category.group)) continue;
      const paidBy = entry.method ? CHANNEL_BY_COLLECTION[entry.method] : null;
      const by = entry.createdByName ? ` · ${entry.createdByName}` : '';
      expenseLines.push({
        id: entry.id,
        date: entry.spentOn,
        group: onBus ? 'على الباص' : GROUP_LABELS[entry.category.group],
        category: entry.category.name,
        description: [entry.supplierName, entry.notes].filter(Boolean).join(' — ') || null,
        source: onBus ? `الباص${trip.bus?.plateNumber ? ` ${trip.bus.plateNumber}` : ''} · يُخصم من الإيجار${by}` : `حساب الرحلة${by}`,
        channel: entry.settlement === 'PAID' && paidBy ? paidBy : 'other',
        payment: SETTLEMENT_LABELS[entry.settlement] ?? (paidBy ? CHANNEL_LABELS[paidBy] : 'غير محدد'),
        amount: toHalalas(entry.amount),
        supplier: entry.supplierName,
        pending: false,
        ...(onBus && { onBus: true }),
      });
    }
    // A custody is cash: what its holder spent came out of it; anything settled without a line is shown as one line. An open
    // custody's expenses are shown «قيد التسوية»: once it is settled the same lines count as settled, never both.
    for (const custody of trip.custodies) {
      const pending = custody.status !== 'SETTLED';
      const source = `عهدة ${custody.number}${custody.recipientName ? ` · ${custody.recipientName}` : ''}${pending ? ' (قيد التسوية)' : ''}`;
      const payment = pending ? 'نقدًا من العهدة · قيد التسوية' : 'نقدًا من العهدة';
      let unlisted = toHalalas(custody.spentAmount ?? 0);
      for (const expense of custody.expenses) {
        const amount = toHalalas(expense.amount);
        unlisted -= amount;
        expenseLines.push({
          id: expense.id,
          date: expense.spentOn,
          group: GROUP_LABELS[expense.category.group] ?? GROUP_LABELS.OTHER,
          category: expense.category.name,
          description: [expense.supplierName, expense.notes].filter(Boolean).join(' — ') || null,
          source,
          channel: 'cash',
          payment,
          amount,
          supplier: expense.supplierName,
          pending,
        });
      }
      if (!pending && unlisted > 0) {
        expenseLines.push({ id: `custody-${custody.number}`, date: custody.settledAt, group: GROUP_LABELS.OTHER, category: 'مصروف عهدة بلا تفصيل', description: null, source, channel: 'cash', payment, amount: unlisted, pending: false });
      }
    }
    // Recorded on the expenses page or by a posted payment voucher with this trip named: the trip's own cost, under other.
    for (const expense of trip.generalExpenses) {
      const paidBy: ExpenseChannel = CHANNEL_BY_COLLECTION[expense.method] ?? 'other';
      expenseLines.push({
        id: expense.id,
        date: expense.spentOn,
        group: GROUP_LABELS.OTHER,
        category: EXPENSE_CATEGORY_LABELS[expense.category] ?? 'مصروف',
        description: [expense.supplierName, expense.description].filter(Boolean).join(' — ') || null,
        source: `المصروفات رقم ${expense.number}${expense.branch?.name ? ` · ${expense.branch.name}` : ''}`,
        channel: paidBy,
        payment: paidBy === 'other' ? 'غير محدد' : CHANNEL_LABELS[paidBy],
        amount: toHalalas(expense.amount),
        supplier: expense.supplierName,
        pending: false,
      });
    }
    const expenseBy = { cash: 0, network: 0, transfer: 0, other: 0 };
    expenseLines.forEach((line) => { expenseBy[line.channel] += line.amount; });
    return {
      rows: (rows as { seatNumber: string | null }[]).sort((a, b) => compareSeats(a.seatNumber, b.seatNumber)),
      places: [...places.values()].map((p) => ({
        place: p.place,
        cash: toSar(p.cash),
        network: toSar(p.network),
        transfer: toSar(p.transfer),
        wallet: toSar(p.wallet),
        total: toSar(p.cash + p.network + p.transfer + p.wallet),
      })),
      collectors: [...collectors.values()].map((c) => ({
        name: c.name,
        /** The branches the money was taken at. */
        branches: [...c.branches],
        cash: toSar(c.cash),
        network: toSar(c.network),
        transfer: toSar(c.transfer),
        wallet: toSar(c.wallet),
        total: toSar(c.cash + c.network + c.transfer + c.wallet),
      })),
      /** The trip expenses line by line (those not onBus add up to tripExpenses), each with how it was paid; onBus lines come out of the rent. */
      expenses: expenseLines.map((line) => ({ ...line, amount: toSar(line.amount) })),
      /** Who the bus and the stay are owed to, named beside their cost on the printed account. */
      suppliers: { bus: trip.bus ? trip.bus.office?.name ?? trip.bus.company : null, hotels: [...new Set(trip.hotelBookings.map((stay) => stay.hotel.name))] },
      /** The trip expenses by how they were paid; other = deferred, prepaid or with no method, not out of the trip's cash. */
      expensesByChannel: { cash: toSar(expenseBy.cash), network: toSar(expenseBy.network), transfer: toSar(expenseBy.transfer), other: toSar(expenseBy.other) },
      /** Seats sold and their ticket prices per boarding city, in the bus's order; empty unless the trip is a multi-city route. */
      cities: multiCity
        ? [...byCity.values()]
          .filter((tally) => tally.passengers > 0)
          .sort((a, b) => cityRank(cityOrder, a.city) - cityRank(cityOrder, b.city))
          .map((tally) => ({ city: tally.city, passengers: tally.passengers, sales: toSar(tally.sales) }))
        : [],
      totals: {
        passengers: rows.length,
        cash: toSar(totals.cash),
        network: toSar(totals.network),
        transfer: toSar(totals.transfer),
        wallet: toSar(totals.wallet),
        retained: toSar(totals.retained),
        salaryDeduction: toSar(totals.salaryDeduction),
        waived: toSar(totals.waived),
        income: toSar(income),
        busRental: toSar(busRental),
        hotelCost: toSar(hotelCost),
        driverExpenses: toSar(spent.driver),
        adminExpenses: toSar(spent.admin),
        otherExpenses: toSar(spent.other),
        /** Driver, admin and other expenses together: entered on the trip's account, from its custodies (open ones too), or general expenses named on it. */
        tripExpenses: toSar(tripExpenses),
        /** Of tripExpenses: entered on custodies not settled yet (قيد التسوية), and general expenses named on the trip. */
        pendingCustodyExpenses: toSar(spent.pendingCustody),
        generalExpenses: toSar(spent.general),
        net: toSar(income - busRental - hotelCost - tripExpenses),
      },
    };
  }

  /**
   * One Riyadh day's trips for the cashier's «جرد الرحلة» picker, limited to the employee's city as the trips list is: each
   * with its seats, whether its journey's account is closed (a way back closes with its way there), and the custodies its
   * crew took for it with what they spent and handed back.
   */
  async inventoryTrips(actor: ManifestActor, date?: string) {
    const day = riyadhDayRange(date ?? riyadhDate(new Date()));
    if (!day) throw new BadRequestException('التاريخ غير صحيح');
    const city = await servedCity(this.prisma, actor);
    const trips = await this.prisma.trip.findMany({
      where: { AND: [city ? cityTripWhere(city) : {}, { departureTime: { gte: day.start, lt: day.end }, tripStatus: { not: 'DRAFT' } }] },
      orderBy: { departureTime: 'asc' },
      select: {
        id: true,
        tripCode: true,
        origin: true,
        destination: true,
        departureTime: true,
        tripStatus: true,
        stage: true,
        totalSeats: true,
        financeClosedAt: true,
        reverseOf: { select: { id: true, financeClosedAt: true } },
        custodies: {
          orderBy: { issuedAt: 'asc' },
          select: {
            number: true,
            recipientName: true,
            purpose: true,
            amount: true,
            status: true,
            spentAmount: true,
            returnedAmount: true,
            expenses: { where: { voidedAt: null }, select: { amount: true } },
          },
        },
      },
    });
    // What the crew took on the bus (operations room collections): by method, and the cash they already handed to a cashier.
    const crew = await this.prisma.crewCollection.findMany({
      where: { tripId: { in: trips.map((trip) => trip.id) } },
      select: { tripId: true, method: true, amount: true, handedAt: true },
    });
    const boardingOf = (tripId: string) => {
      const rows = crew.filter((row) => row.tripId === tripId);
      const sum = (list: typeof rows) => toSar(list.reduce((total, row) => total + toHalalas(row.amount), 0));
      const cash = rows.filter((row) => row.method === 'CASH');
      return {
        cash: sum(cash),
        network: sum(rows.filter((row) => row.method === 'NETWORK')),
        transfer: sum(rows.filter((row) => row.method === 'TRANSFER')),
        cashHanded: sum(cash.filter((row) => row.handedAt)),
      };
    };
    const hidden = await hiddenTripIds(this.prisma, actor);
    return trips.map(({ reverseOf, custodies, financeClosedAt, ...trip }) => ({
      ...trip,
      /** Its account is locked to the caller: the trip shows, its money does not. */
      locked: hidden.has(trip.id),
      closedAt: reverseOf ? reverseOf.financeClosedAt : financeClosedAt,
      /** The journey's account is kept, and closed, on its way there. */
      accountTripId: reverseOf?.id ?? trip.id,
      boarding: hidden.has(trip.id) ? null : boardingOf(trip.id),
      custodies: (hidden.has(trip.id) ? [] : custodies).map((row) => ({
        number: row.number,
        recipientName: row.recipientName,
        purpose: row.purpose,
        status: row.status,
        amount: Number(row.amount),
        // An open custody has spent what its recorded expenses add up to so far.
        spent: row.status === 'SETTLED' ? Number(row.spentAmount ?? 0) : toSar(row.expenses.reduce((sum, expense) => sum + toHalalas(expense.amount), 0)),
        returned: row.status === 'SETTLED' ? Number(row.returnedAmount ?? 0) : null,
      })),
    }));
  }
}
