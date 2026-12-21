import * as crypto from 'crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { BookingStatus, HotelRateUnit, Prisma, RoomType } from '@prisma/client';
import { BookingEventsService } from '../../common/services/booking-events.service';
import { NotificationsService } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { RoomAllocationService } from '../../common/services/room-allocation.service';
import { bookingTypeLabel } from '../../common/utils/booking-kinds.util';
import { includedBedValue } from '../../common/utils/housing-price.util';
import { HOUSING_BOOKING_TYPES, includesHousing } from '../../common/utils/booking-types.util';
import { CREW_WINDOW_SELECT, crewWindow } from '../../common/utils/crew-window.util';
import { halalas, hotelBookingCost, hotelCostByType } from '../../common/utils/payment.util';
import { SERVICE_SELECT, withHotelServices } from '../../common/utils/services.util';
import { GALLERY_SELECT, galleryRows } from '../../common/utils/gallery.util';
import { hotelRatingSummaries, NO_RATINGS, withHotelRatings } from '../../common/utils/hotel-ratings.util';
import { suggestServiceIcon } from '../../common/service-icons';
import { NATIONALITIES } from '../../common/profile-options';
import { riyadhDaysRange } from '../../common/utils/time.util';
import { PROFILE_ACCOUNT_SELECT, PROFILE_PASSENGER_SELECT, passengerProfiles } from '../../common/utils/passenger-profile.util';
import { compareSeats } from '../../common/utils/seat-label.util';
import { PermissionScope, ScopeUser, bookingWhere, canReachTrip, completeScopeUser, loadScopeFor, scopeBranchIds, scopeFor, seesEveryCity, tripWhere } from '../../common/utils/permission-scope.util';
import {
  AssignBookingRoomDto,
  AssignRoomDto,
  BulkAssignRoomsDto,
  CrewAssignRoomDto,
  CreateHotelBookingDto,
  UpdateHotelBookingDto,
  CreateHotelComplaintDto,
  CreateHotelDto,
  CreateHotelPaymentDto,
  CreateRoomBlockDto,
  CreateTravelerComplaintDto,
  UpdateHotelDto,
  UpdateRoomingProfileDto,
  RoomingOptionsDto,
  RoomNumbersDto,
} from './hotels.dto';
import { tripClosing } from '../closings/period-lock';
import { ROOM_TYPE_LABELS, roomLineCost, roomUnitLabel } from '../bus-charters/charter-rooms.util';
import { assertTripAccountOpen } from '../../common/utils/trip-account-lock.util';

/** A room waiting for the hotel's number is listed by its place on the sheet. Typed numbers may not look like one. */
export const ROOM_PLACEHOLDER = 'غرفة';
const placeholderNumber = (seq: number) => `${ROOM_PLACEHOLDER} ${seq}`;

/** What the hotel shows customers, its services and photos, which every staff view of a hotel carries for its edit form. */
type StatementFilters = { month?: string; from?: string; to?: string; hotel?: string; city?: string; trip?: string; scope?: 'ended' | 'all' };

/**
 * What of the hotels' accounts an employee reaches (2026-12-13): the stays of trips their cities own, and the payments
 * recorded by staff of the branches hotels.rates / hotels.accounts reach (their own, their cities' when held «مدينته»).
 * null: everything (an admin, cities.all, internal callers).
 */
type HotelReach = { trips: Prisma.TripWhereInput; payments: Prisma.HotelPaymentWhereInput; charters: Prisma.BusCharterWhereInput } | null;

const HOTEL_PROFILE = { services: SERVICE_SELECT, images: GALLERY_SELECT } as const;

const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };
// A whole trip's plan places each room in turn, with its checks and notifications, inside one transaction.
const BULK_TX_OPTIONS = { maxWait: 10_000, timeout: 120_000 };
const MAX_PLANNED_PASSENGERS = 300;

/** Whole years on the given day, or null without a birth date. */
const ageOn = (birthDate: Date | null, on: Date) => {
  if (!birthDate) return null;
  const years = on.getUTCFullYear() - birthDate.getUTCFullYear();
  const beforeBirthday = on.getUTCMonth() < birthDate.getUTCMonth() || (on.getUTCMonth() === birthDate.getUTCMonth() && on.getUTCDate() < birthDate.getUTCDate());
  return beforeBirthday ? years - 1 : years;
};
const DAY_MS = 24 * 60 * 60 * 1000;
/** Every YYYY-MM from first to last, both included. */
const monthsBetween = (first: string, last: string) => {
  const [year, month] = first.split('-').map(Number);
  const months: string[] = [];
  for (let index = 0; ; index += 1) {
    const key = new Date(Date.UTC(year, month - 1 + index, 1)).toISOString().slice(0, 7);
    if (key > last) return months;
    months.push(key);
  }
};
const RIYADH_OFFSET_MS = 3 * 60 * 60 * 1000;
const DEFAULT_ROOM_CAPACITY = 4;
export const HOUSED_STATUSES: BookingStatus[] = ['CONFIRMED', 'BOARDED', 'PENDING_CANCELLATION_REVIEW'];
// A cancelled traveler may have stayed before cancelling, so a complaint can still name them; an unpaid booking never stayed.
const COMPLAINT_BOOKING_STATUSES: BookingStatus[] = [...HOUSED_STATUSES, 'CANCELLED'];
const MAX_OPEN_TRAVELER_COMPLAINTS = 5;

interface OverviewRow {
  key: string;
  tripId: string;
  tripCode: string;
  status: 'NOT_BOOKED' | 'CONFIRMED' | 'CANCELLED';
  reference: string | null;
  hotelName: string | null;
  city: string | null;
  checkIn: Date | null;
  checkOut: Date | null;
  nights: number;
  rooms: number;
  nightlyRate: number | null;
  rateUnit: HotelRateUnit | null;
  cost: number;
  sales: number;
  profit: number;
  housed: number;
  notes: string | null;
}

export interface HotelActor {
  userId: string;
  role: string;
  permissions: string[];
}

const toDate = (value: string) => {
  const date = new Date(`${value}T00:00:00.000Z`);
  // Rejects dates like 02-31, which JavaScript would otherwise roll over silently.
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new BadRequestException('التاريخ غير صحيح');
  }
  return date;
};

const nightsBetween = (checkIn: Date, checkOut: Date) => Math.round((checkOut.getTime() - checkIn.getTime()) / DAY_MS);
const riyadhDate = (date: Date) => new Date(date.getTime() + RIYADH_OFFSET_MS).toISOString().slice(0, 10);
const money = (value: Prisma.Decimal | number | null | undefined) => Math.round(Number(value ?? 0) * 100) / 100;

const bookingCost = (booking: Parameters<typeof hotelBookingCost>[0]) => hotelBookingCost(booking) / 100;

export const hotelBookingReference = (number: number) => `HB-${number}`;
export const complaintReference = (number: number) => `HC-${number}`;

@Injectable()
export class HotelsService {
  constructor(
    private prisma: PrismaService,
    private events: BookingEventsService,
    private rooms: RoomAllocationService,
    private notifications: NotificationsService,
  ) {}

  async listHotels(actor: HotelActor) {
    const hotels = await withHotelRatings(
      this.prisma,
      (await this.prisma.hotel.findMany({ orderBy: [{ isActive: 'desc' }, { name: 'asc' }], include: HOTEL_PROFILE })).map(withHotelServices),
    );
    // The contract rate is a purchase price, so only ranks allowed to see costs get it.
    return actor.permissions.includes('hotels.rates') ? hotels : hotels.map(({ nightlyRate, privateNightlyRate, earlyCheckInRate, ...hotel }) => hotel);
  }

  /** Every registered hotel, booked or not, with what is happening in it today. */
  async registry(actor: HotelActor) {
    const today = toDate(riyadhDate(new Date()));
    const hotels = await this.prisma.hotel.findMany({
      orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
      include: {
        bookings: {
          where: { status: 'CONFIRMED', checkOut: { gt: today } },
          select: { checkIn: true, rooms: { select: { _count: { select: { occupants: true } } } } },
        },
        roomBlocks: { where: { fromDate: { lte: today }, OR: [{ untilDate: null }, { untilDate: { gt: today } }] }, select: { id: true } },
        _count: { select: { complaints: { where: { status: 'OPEN' } } } },
        ...HOTEL_PROFILE,
      },
    });
    const canSeeRates = actor.permissions.includes('hotels.rates');
    return (await withHotelRatings(this.prisma, hotels.map(withHotelServices))).map(({ bookings, roomBlocks, _count, nightlyRate, privateNightlyRate, earlyCheckInRate, ...hotel }) => {
      const current = bookings.filter((b) => b.checkIn <= today).flatMap((b) => b.rooms);
      return {
        ...hotel,
        ...(canSeeRates && { nightlyRate, privateNightlyRate, earlyCheckInRate }),
        occupiedRooms: current.filter((r) => r._count.occupants > 0).length,
        guests: current.reduce((sum, r) => sum + r._count.occupants, 0),
        upcomingBookings: bookings.filter((b) => b.checkIn > today).length,
        blockedRooms: roomBlocks.length,
        openComplaints: _count.complaints,
      };
    });
  }

  /** One hotel's whole picture: its bookings, each room's occupants, and complaints from either side. */
  async hotelDetail(actor: HotelActor, id: string) {
    // Only the stays of the trips of the employee's cities, and in their rooms only the travellers of bookings in reach
    // (their branch's, or their cities' at «مدينته»; 2026-12-13). Rooms keep their full occupancy for the counts and cost.
    const trips = tripWhere(await completeScopeUser(this.prisma, actor));
    const reach = await this.bookingReach(actor, ['hotels.view', 'hotels.book']);
    const hotel = await this.prisma.hotel.findUnique({
      where: { id },
      include: {
        bookings: {
          where: { trip: trips },
          orderBy: { checkIn: 'desc' },
          include: {
            trip: { select: { id: true, tripCode: true, origin: true, destination: true } },
            rooms: {
              orderBy: { number: 'asc' },
              select: {
                id: true,
                number: true,
                type: true,
                capacity: true,
                _count: { select: { occupants: true } },
                occupants: {
                  where: { booking: reach },
                  select: {
                    id: true,
                    fullName: true,
                    phone: true,
                    seatNumber: true,
                    roomNote: true,
                    gender: true,
                    nationality: true,
                    booking: {
                      select: {
                        id: true,
                        bookingReference: true,
                        user: { select: { phone: true, ...PROFILE_ACCOUNT_SELECT } },
                        passengers: { orderBy: { position: 'asc' }, take: 1, select: { id: true } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        complaints: {
          where: { OR: [{ hotelBookingId: null }, { hotelBooking: { trip: trips } }] },
          orderBy: { createdAt: 'desc' },
          include: { hotelBooking: { select: { number: true, trip: { select: { tripCode: true } } } } },
        },
        roomBlocks: { orderBy: { fromDate: 'desc' } },
        ...HOTEL_PROFILE,
      },
    });
    if (!hotel) throw new NotFoundException('الفندق غير موجود');

    const canSeeRates = actor.permissions.includes('hotels.rates');
    const { bookings, complaints, roomBlocks, nightlyRate, privateNightlyRate, earlyCheckInRate, ...details } = withHotelServices(hotel);
    return {
      hotel: { ...details, ...(canSeeRates && { nightlyRate, privateNightlyRate, earlyCheckInRate }), rating: (await hotelRatingSummaries(this.prisma, [hotel.id])).get(hotel.id) ?? NO_RATINGS },
      roomBlocks,
      bookings: bookings.map((b) => {
        const occupied = b.rooms.filter((r) => r._count.occupants > 0).length;
        return {
          id: b.id,
          reference: hotelBookingReference(b.number),
          status: b.status,
          cancelReason: b.cancelReason,
          trip: b.trip,
          checkIn: b.checkIn,
          checkOut: b.checkOut,
          nights: nightsBetween(b.checkIn, b.checkOut),
          mealPlan: b.mealPlan,
          notes: b.notes,
          earlyCheckIn: b.earlyCheckIn,
          occupiedRooms: occupied,
          rooms: b.rooms.map((r) => ({
            id: r.id,
            number: r.number,
            type: r.type,
            capacity: r.capacity,
            occupants: r.occupants.map((o) => ({
              passengerId: o.id,
              fullName: o.fullName,
              // The account phone belongs to whoever booked, so it only represents the first passenger.
              phone: o.phone ?? (o.booking.passengers[0]?.id === o.id ? o.booking.user.phone : null),
              seatNumber: o.seatNumber,
              roomNote: o.roomNote,
              // The owner's account stands in for what their row lacks, as on the rooming screen.
              gender: o.gender ?? (o.booking.passengers[0]?.id === o.id ? o.booking.user.gender : null),
              nationality: o.nationality ?? (o.booking.passengers[0]?.id === o.id ? o.booking.user.nationality : null),
              bookingId: o.booking.id,
              bookingReference: o.booking.bookingReference,
            })),
          })),
          ...(canSeeRates && {
            nightlyRate: money(b.nightlyRate),
            privateNightlyRate: b.privateNightlyRate === null ? null : money(b.privateNightlyRate),
            earlyCheckInRate: b.earlyCheckInRate === null ? null : money(b.earlyCheckInRate),
            rateUnit: b.rateUnit,
            cost: bookingCost({ ...b, rooms: b.rooms.map((r) => ({ type: r.type, _count: { occupants: r._count.occupants } })) }),
          }),
        };
      }),
      complaints: complaints.map(({ hotelBooking, number, ...complaint }) => ({
        ...complaint,
        reference: complaintReference(number),
        hotelBookingReference: hotelBooking ? hotelBookingReference(hotelBooking.number) : null,
        tripCode: hotelBooking?.trip.tripCode ?? null,
      })),
    };
  }

  /** Anyone on a trip booked at this hotel, with or without a room now, newest trips first. */
  async complaintTravelers(actor: HotelActor, hotelId: string, query?: string) {
    // The travellers of bookings in reach of hotels.book: their branch's, or their cities' at «مدينته» (2026-12-13).
    const reach = await this.bookingReach(actor, ['hotels.book']);
    const passengers = await this.prisma.bookingPassenger.findMany({
      where: {
        booking: { AND: [reach], status: { in: COMPLAINT_BOOKING_STATUSES }, trip: { hotelBookings: { some: { hotelId } } } },
        ...(query && {
          OR: [
            { fullName: { contains: query, mode: 'insensitive' as const } },
            { phone: { contains: query } },
            { nationalId: { contains: query } },
            { booking: { bookingReference: { contains: query, mode: 'insensitive' as const } } },
          ],
        }),
      },
      orderBy: [{ booking: { trip: { departureTime: 'desc' } } }, { seatNumber: 'asc' }],
      take: 30,
      select: {
        id: true,
        fullName: true,
        phone: true,
        booking: { select: { bookingReference: true, status: true, trip: { select: { tripCode: true } } } },
        hotelRoom: { select: { number: true, hotelBooking: { select: { hotelId: true } } } },
      },
    });
    return passengers.map((p) => ({
      passengerId: p.id,
      fullName: p.fullName,
      phone: p.phone,
      bookingReference: p.booking.bookingReference,
      bookingCancelled: p.booking.status === 'CANCELLED',
      tripCode: p.booking.trip.tripCode,
      roomNumber: p.hotelRoom?.hotelBooking.hotelId === hotelId ? p.hotelRoom.number : null,
    }));
  }

  private async travelerOfHotel(hotelId: string, passengerId: string) {
    const passenger = await this.prisma.bookingPassenger.findUnique({
      where: { id: passengerId },
      select: {
        id: true,
        fullName: true,
        bookingId: true,
        booking: { select: { status: true, trip: { select: { hotelBookings: { where: { hotelId }, select: { id: true } } } } } },
        hotelRoom: { select: { number: true, hotelBooking: { select: { hotelId: true } } } },
      },
    });
    if (!passenger) throw new NotFoundException('المسافر غير موجود');
    const stay = passenger.booking.trip.hotelBookings[0];
    if (!stay || !COMPLAINT_BOOKING_STATUSES.includes(passenger.booking.status)) throw new BadRequestException('هذا المسافر ليس على رحلة في هذا الفندق');
    return {
      passengerId: passenger.id,
      bookingId: passenger.bookingId,
      travelerName: passenger.fullName,
      roomNumber: passenger.hotelRoom?.hotelBooking.hotelId === hotelId ? passenger.hotelRoom.number : null,
      hotelBookingId: stay.id,
    };
  }

  private saveComplaint(data: Prisma.HotelComplaintUncheckedCreateInput) {
    return this.prisma.$transaction(async (tx) => {
      const complaint = await tx.hotelComplaint.create({ data, include: { hotel: { select: { name: true } } } });
      await this.notifications.toStaff(
        tx,
        'STAFF_HOTEL_COMPLAINT',
        // Customer support works the hotel tab of the complaints page too, so a traveler's complaint reaches them as well.
        ['hotels.view', 'complaints.view'],
        { hotelName: complaint.hotel.name, complaintReference: complaintReference(complaint.number), complaintSubject: data.subject, complaintAuthor: data.createdByName },
        { exceptUserId: data.createdById ?? undefined },
      );
      return { id: complaint.id, reference: complaintReference(complaint.number) };
    }, TX_OPTIONS);
  }

  async createComplaint(actor: HotelActor, hotelId: string, dto: CreateHotelComplaintDto) {
    const hotel = await this.prisma.hotel.count({ where: { id: hotelId } });
    if (hotel === 0) throw new NotFoundException('الفندق غير موجود');

    if (dto.passengerId) await this.assertPassengersInReach(actor, [dto.passengerId]);
    const traveler = dto.passengerId ? await this.travelerOfHotel(hotelId, dto.passengerId) : { travelerName: dto.travelerName || null, roomNumber: dto.roomNumber || null };
    const author = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } });
    return this.saveComplaint({ hotelId, source: dto.source, subject: dto.subject, details: dto.details, ...traveler, createdById: actor.userId, createdByName: author?.name ?? null });
  }

  /** A customer only reaches their own booking; someone else's looks like it does not exist. */
  private async ownBookingForComplaint(userId: string, bookingId: string) {
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, userId },
      select: {
        id: true,
        status: true,
        user: { select: { name: true } },
        passengers: { select: { id: true, fullName: true, hotelRoom: { select: { number: true, hotelBookingId: true } } } },
        trip: { select: { hotelBookings: { where: { status: 'CONFIRMED' }, orderBy: { number: 'asc' }, select: { id: true, hotelId: true, hotel: { select: { name: true, city: true } } } } } },
      },
    });
    if (!booking) throw new NotFoundException('Booking not found');
    return booking;
  }

  /** What the customer sees: only complaints they sent themselves, never one the hotel raised about them. */
  async travelerComplaints(userId: string, bookingId: string) {
    const booking = await this.ownBookingForComplaint(userId, bookingId);
    const complaints = await this.prisma.hotelComplaint.findMany({
      where: { bookingId, submittedByTraveler: true },
      orderBy: { createdAt: 'desc' },
      select: { id: true, number: true, status: true, subject: true, details: true, travelerName: true, resolution: true, resolvedAt: true, createdAt: true, hotel: { select: { name: true } } },
    });
    return {
      hotels: HOUSED_STATUSES.includes(booking.status) ? booking.trip.hotelBookings.map((b) => ({ hotelBookingId: b.id, name: b.hotel.name, city: b.hotel.city })) : [],
      complaints: complaints.map(({ number, hotel, ...complaint }) => ({ ...complaint, reference: complaintReference(number), hotelName: hotel.name })),
    };
  }

  async createTravelerComplaint(userId: string, bookingId: string, dto: CreateTravelerComplaintDto) {
    const booking = await this.ownBookingForComplaint(userId, bookingId);
    if (!HOUSED_STATUSES.includes(booking.status)) throw new ConflictException('هذا الحجز ملغى');
    const stay = booking.trip.hotelBookings.find((b) => b.id === dto.hotelBookingId);
    if (!stay) throw new BadRequestException('هذا الفندق ليس ضمن رحلتك');
    const passenger = dto.passengerId ? booking.passengers.find((p) => p.id === dto.passengerId) : undefined;
    if (dto.passengerId && !passenger) throw new BadRequestException('هذا المسافر ليس في حجزك');

    const open = await this.prisma.hotelComplaint.count({ where: { bookingId, submittedByTraveler: true, status: 'OPEN' } });
    if (open >= MAX_OPEN_TRAVELER_COMPLAINTS) throw new ConflictException('لديك شكاوى قيد المراجعة على هذا الحجز، وسنرد عليها قريبًا');

    const travelerName = passenger?.fullName ?? booking.user.name ?? booking.passengers[0]?.fullName ?? null;
    return this.saveComplaint({
      hotelId: stay.hotelId,
      source: 'TRAVELER',
      submittedByTraveler: true,
      bookingId,
      hotelBookingId: stay.id,
      passengerId: passenger?.id ?? null,
      travelerName,
      roomNumber: passenger?.hotelRoom?.hotelBookingId === stay.id ? passenger.hotelRoom.number : null,
      subject: dto.subject,
      details: dto.details,
      createdById: userId,
      createdByName: travelerName,
    });
  }

  async resolveComplaint(actor: HotelActor, hotelId: string, complaintId: string, resolution: string) {
    const author = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } });
    await this.prisma.$transaction(async (tx) => {
      // Conditional on the status, so two employees closing it together cannot overwrite each other's note.
      const { count } = await tx.hotelComplaint.updateMany({
        where: { id: complaintId, hotelId, status: 'OPEN' },
        data: { status: 'RESOLVED', resolution, resolvedAt: new Date(), resolvedById: actor.userId, resolvedByName: author?.name ?? null },
      });
      if (count === 0) throw new ConflictException('الشكوى غير موجودة أو مغلقة مسبقًا');
      const complaint = await tx.hotelComplaint.findUniqueOrThrow({ where: { id: complaintId }, include: { hotel: { select: { name: true } } } });
      if (complaint.submittedByTraveler && complaint.bookingId) {
        await this.notifications.toBookingOwners(tx, 'HOTEL_COMPLAINT_RESOLVED', [complaint.bookingId], {
          hotelName: complaint.hotel.name,
          complaintReference: complaintReference(complaint.number),
          complaintSubject: complaint.subject,
          complaintResolution: resolution,
        });
      }
    }, TX_OPTIONS);
    return { success: true };
  }

  async createRoomBlock(actor: HotelActor, hotelId: string, dto: CreateRoomBlockDto) {
    const fromDate = toDate(dto.fromDate);
    const untilDate = dto.untilDate ? toDate(dto.untilDate) : null;
    if (fromDate < toDate(riyadhDate(new Date()))) throw new BadRequestException('لا يمكن أن تبدأ الفترة في تاريخ مضى');
    if (untilDate && untilDate <= fromDate) throw new BadRequestException('تاريخ العودة للخدمة يجب أن يكون بعد تاريخ البداية');
    const hotel = await this.prisma.hotel.count({ where: { id: hotelId } });
    if (hotel === 0) throw new NotFoundException('الفندق غير موجود');
    const author = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } });

    return this.prisma.$transaction(async (tx) => {
      await this.rooms.clearRoomForBlock(tx, hotelId, dto.roomNumber, fromDate, untilDate);
      const overlapping = await tx.hotelRoomBlock.count({
        where: { hotelId, roomNumber: dto.roomNumber, ...(untilDate && { fromDate: { lt: untilDate } }), OR: [{ untilDate: null }, { untilDate: { gt: fromDate } }] },
      });
      if (overlapping > 0) throw new ConflictException(`الغرفة ${dto.roomNumber} خارج الخدمة بالفعل في هذه الفترة`);
      return tx.hotelRoomBlock.create({
        data: { hotelId, roomNumber: dto.roomNumber, type: dto.type, fromDate, untilDate, notes: dto.notes || null, createdById: actor.userId, createdByName: author?.name ?? null },
      });
    }, TX_OPTIONS);
  }

  /** Ends a running period today, so past dates still show why the room was out; one starting today or later just goes. */
  async releaseRoomBlock(actor: HotelActor, hotelId: string, blockId: string) {
    const today = toDate(riyadhDate(new Date()));
    const block = await this.prisma.hotelRoomBlock.findFirst({ where: { id: blockId, hotelId, OR: [{ untilDate: null }, { untilDate: { gt: today } }] } });
    if (!block) throw new ConflictException('هذه الفترة منتهية بالفعل');
    if (block.fromDate >= today) {
      await this.prisma.hotelRoomBlock.delete({ where: { id: blockId } });
      return { success: true };
    }
    const author = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } });
    await this.prisma.hotelRoomBlock.update({ where: { id: blockId }, data: { untilDate: today, releasedAt: new Date(), releasedByName: author?.name ?? null } });
    return { success: true };
  }

  async reopenComplaint(hotelId: string, complaintId: string) {
    const { count } = await this.prisma.hotelComplaint.updateMany({
      where: { id: complaintId, hotelId, status: 'RESOLVED' },
      data: { status: 'OPEN', resolution: null, resolvedAt: null, resolvedById: null, resolvedByName: null },
    });
    if (count === 0) throw new ConflictException('الشكوى غير موجودة أو مفتوحة بالفعل');
    return { success: true };
  }

  /** Customers must have something to choose from. */
  private assertOffersRoomType(offersShared: boolean, offersPrivate: boolean) {
    if (!offersShared && !offersPrivate) throw new BadRequestException('اختر نوع غرفة واحدًا على الأقل يظهر للعميل');
  }

  /** The number of rooms cannot be worked out from a room price without knowing how many fit in one. */
  /**
   * The service ids a hotel form asks for, or undefined when it did not touch the list. Names from older
   * clients join the service of that name, which is created, with a guessed icon, when missing.
   */
  private async resolveHotelServices(tx: Prisma.TransactionClient, dto: { serviceIds?: string[]; features?: string[] }) {
    if (dto.serviceIds === undefined && dto.features === undefined) return undefined;
    const ids = new Set(dto.serviceIds ?? []);
    if (ids.size > 0 && (await tx.service.count({ where: { id: { in: [...ids] } } })) !== ids.size) {
      throw new BadRequestException('إحدى الخدمات المختارة غير موجودة');
    }
    for (const raw of dto.features ?? []) {
      const name = raw.trim();
      if (!name) continue;
      const service = await tx.service.upsert({ where: { name }, create: { name, icon: suggestServiceIcon(name) }, update: {}, select: { id: true } });
      ids.add(service.id);
    }
    return [...ids];
  }

  async createHotel(dto: CreateHotelDto) {
    this.assertOffersRoomType(dto.offersSharedRoom ?? true, dto.offersPrivateRoom ?? true);
    const { serviceIds: _ids, features: _names, images, ...fields } = dto;
    return this.prisma.$transaction(async (tx) => {
      const serviceIds = await this.resolveHotelServices(tx, dto);
      const hotel = await tx.hotel.create({
        data: {
          ...fields,
          nightlyRate: dto.nightlyRate ?? 0,
          ...(serviceIds?.length && { services: { create: serviceIds.map((serviceId) => ({ serviceId })) } }),
          ...(images?.length && { images: { create: galleryRows(images) } }),
        },
        include: HOTEL_PROFILE,
      });
      return (await withHotelRatings(tx, [withHotelServices(hotel)]))[0];
    });
  }

  async updateHotel(id: string, dto: UpdateHotelDto) {
    const hotel = await this.prisma.hotel.findUnique({ where: { id }, select: { offersSharedRoom: true, offersPrivateRoom: true } });
    if (!hotel) throw new NotFoundException('الفندق غير موجود');
    this.assertOffersRoomType(dto.offersSharedRoom ?? hotel.offersSharedRoom, dto.offersPrivateRoom ?? hotel.offersPrivateRoom);
    const { serviceIds: _ids, features: _names, images, ...fields } = dto;
    return this.prisma.$transaction(async (tx) => {
      const serviceIds = await this.resolveHotelServices(tx, dto);
      if (serviceIds) await tx.hotelService.deleteMany({ where: { hotelId: id } });
      if (images) {
        await tx.hotelImage.deleteMany({ where: { hotelId: id } });
        await tx.hotelImage.createMany({ data: galleryRows(images).map((row) => ({ ...row, hotelId: id })) });
      }
      const hotel = await tx.hotel.update({
        where: { id },
        data: { ...fields, ...(serviceIds?.length && { services: { create: serviceIds.map((serviceId) => ({ serviceId })) } }) },
        include: HOTEL_PROFILE,
      });
      return (await withHotelRatings(tx, [withHotelServices(hotel)]))[0];
    });
  }

  /**
   * The hotel's statement (كشف حساب الفندق) for the stays checking in between from and to (Riyadh days, both included;
   * the current month when not given): each confirmed stay's room bill by room type, the trips' extras and fines posted
   * to the hotel, and what was prepaid to it. The balance follows the trip account: bills + extras − prepaid.
   */
  async statement(id: string, query: { month?: string; from?: string; to?: string } = {}, actor?: ScopeUser) {
    return this.accountStatement({ ...query, hotel: id, scope: 'all' }, actor);
  }

  /** See HotelReach. */
  async hotelReachOf(actor?: ScopeUser | null): Promise<HotelReach> {
    if (!actor || seesEveryCity(actor)) return null;
    const branchIds = scopeBranchIds(scopeFor(actor, ['hotels.rates', 'hotels.accounts'])) ?? [];
    const staff = branchIds.length ? await this.prisma.user.findMany({ where: { branchId: { in: branchIds }, role: { not: 'PASSENGER' } }, select: { id: true } }) : [];
    return { trips: tripWhere(actor), payments: { createdById: { in: staff.map((user) => user.id) } }, charters: { branchId: { in: branchIds } } };
  }

  /**
   * The hotels' statement (كشف حساب الفنادق). With one hotel chosen it also lists the payments recorded against each
   * month the period touches, and that month's own due, paid and remaining, which a new payment is checked against.
   */
  async accountStatement(query: StatementFilters = {}, actor?: ScopeUser) {
    const reach = await this.hotelReachOf(actor);
    const statement = await this.buildStatement(query, reach);
    if (!statement.hotel) return { ...statement, monthly: [], payments: [] };
    const hotelId = statement.hotel.id;
    const months = monthsBetween(statement.from.slice(0, 7), statement.to.slice(0, 7));
    const [dues, payments] = await Promise.all([
      Promise.all(months.map((month) => this.hotelMonthDue(hotelId, month, reach))),
      this.prisma.hotelPayment.findMany({ where: { hotelId, month: { in: months }, ...reach?.payments }, orderBy: [{ paidAt: 'asc' }, { createdAt: 'asc' }] }),
    ]);
    const monthly = months.map((month, index) => {
      const paid = payments.filter((p) => p.month === month && !p.voidedAt).reduce((sum, p) => sum + halalas(p.amount), 0);
      return { month, due: dues[index] / 100, paid: paid / 100, remaining: (dues[index] - paid) / 100 };
    });
    const paid = monthly.reduce((sum, m) => sum + m.paid, 0);
    const remaining = monthly.reduce((sum, m) => sum + m.remaining, 0);
    return {
      ...statement,
      monthly,
      payments: payments.map((p) => ({ ...p, amount: money(p.amount) })),
      summary: { ...statement.summary, paid: Math.round(paid * 100) / 100, remaining: Math.round(remaining * 100) / 100 },
    };
  }

  /**
   * What a hotel is owed for a check-in month, in halalas: the ended stays' room bills and extras less what the trip
   * accounts prepaid. Recorded payments come off this.
   */
  private async hotelMonthDue(hotelId: string, month: string, reach: HotelReach = null) {
    const { summary } = await this.buildStatement({ hotel: hotelId, month, scope: 'ended' }, reach);
    return Math.round(summary.balance * 100);
  }

  async addHotelPayment(actorId: string, hotelId: string, dto: CreateHotelPaymentDto) {
    const paidAt = new Date(`${dto.paidAt}T00:00:00.000Z`);
    if (paidAt.toISOString().slice(0, 10) !== dto.paidAt) throw new BadRequestException('تاريخ السداد غير صحيح');
    return this.prisma.$transaction(async (tx) => {
      // One payment per hotel at a time, so two employees cannot both settle the same balance.
      const [hotel] = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Hotel" WHERE "id" = ${hotelId} FOR UPDATE`;
      if (!hotel) throw new NotFoundException('الفندق غير موجود');
      const [due, active] = await Promise.all([
        this.hotelMonthDue(hotelId, dto.month),
        tx.hotelPayment.findMany({ where: { hotelId, month: dto.month, voidedAt: null }, select: { amount: true } }),
      ]);
      const paid = active.reduce((sum, p) => sum + halalas(p.amount), 0);
      if (halalas(dto.amount) > due - paid) {
        throw new ConflictException(`المبلغ يتجاوز المتبقي لهذا الشهر (${Math.max(0, due - paid) / 100} ر.س)`);
      }
      return tx.hotelPayment.create({
        data: {
          hotelId,
          month: dto.month,
          amount: dto.amount,
          method: dto.method,
          paidAt,
          reference: dto.reference || null,
          notes: dto.notes || null,
          createdById: actorId,
        },
      });
    }, TX_OPTIONS);
  }

  async voidHotelPayment(id: string, reason: string, actor?: ScopeUser) {
    const reach = await this.hotelReachOf(actor);
    const { count } = await this.prisma.hotelPayment.updateMany({ where: { id, voidedAt: null, ...reach?.payments }, data: { voidedAt: new Date(), voidReason: reason } });
    if (count === 0) throw new ConflictException('السداد غير موجود أو ملغى مسبقًا');
    return { success: true };
  }

  /**
   * The statement itself: the occupied rooms of each stay checking in between from and to, by default only once its
   * trip has ended (trip completed or check-out day reached), narrowed by hotel, city and trip.
   */
  private async buildStatement(query: StatementFilters = {}, reach: HotelReach = null) {
    const hotelId = query.hotel?.trim() || undefined;
    const city = query.city?.trim() || undefined;
    const tripFilter = query.trip?.trim() || undefined;
    const endedOnly = query.scope !== 'all';
    const hotel = hotelId
      ? await this.prisma.hotel.findUnique({
          where: { id: hotelId },
          select: { id: true, name: true, city: true, phone: true, contactName: true, address: true, rateUnit: true, nightlyRate: true, privateNightlyRate: true, earlyCheckInRate: true },
        })
      : null;
    if (hotelId && !hotel) throw new NotFoundException('الفندق غير موجود');
    let from = query.from;
    let to = query.to;
    if (!from || !to) {
      const month = query.month ?? riyadhDate(new Date()).slice(0, 7);
      const [year, monthNumber] = month.split('-').map(Number);
      from = `${month}-01`;
      to = new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
    }
    if (!riyadhDaysRange(from, to)) throw new BadRequestException('التاريخ غير صحيح');
    if (from > to) [from, to] = [to, from];
    if (toDate(to).getTime() - toDate(from).getTime() > 366 * DAY_MS) throw new BadRequestException('الفترة أطول من سنة');

    const today = riyadhDate(new Date());
    const periodStays = await this.prisma.hotelBooking.findMany({
      where: { checkIn: { gte: toDate(from), lte: toDate(to) }, ...(hotelId && { hotelId }), ...(city && { hotel: { city } }), ...(reach && { trip: reach.trips }) },
      orderBy: [{ checkIn: 'asc' }, { number: 'asc' }],
      select: { id: true, tripId: true, checkOut: true, trip: { select: { tripCode: true, tripStatus: true } } },
    });
    const ended = (stay: (typeof periodStays)[number]) => stay.trip.tripStatus === 'COMPLETED' || riyadhDate(stay.checkOut) <= today;
    // A cancelled trip stays in so its fines still reach the hotel; it bills no rooms below.
    const scoped = periodStays.filter((stay) => !endedOnly || ended(stay));
    // The trip picker offers the trips the other filters leave, so choosing one never empties the list by surprise.
    const tripOptions = [...new Map(scoped.map((stay) => [stay.tripId, { id: stay.tripId, tripCode: stay.trip.tripCode }])).values()];
    const stays = scoped.filter((stay) => !tripFilter || stay.tripId === tripFilter);
    const stayIds = new Set(stays.map((stay) => stay.id));
    const tripIds = [...new Set(stays.map((stay) => stay.tripId))];
    const trips = await this.prisma.trip.findMany({
      where: { id: { in: tripIds } },
      orderBy: { departureTime: 'asc' },
      select: {
        id: true,
        tripCode: true,
        tripStatus: true,
        departureTime: true,
        financeClosedAt: true,
        reverseOf: { select: { financeClosedAt: true } },
        hotelBookings: {
          orderBy: { number: 'asc' },
          select: {
            id: true,
            number: true,
            hotelId: true,
            status: true,
            checkIn: true,
            checkOut: true,
            nightlyRate: true,
            privateNightlyRate: true,
            earlyCheckIn: true,
            earlyCheckInRate: true,
            rateUnit: true,
            extraCost: true,
            hasTaxInvoice: true,
            hotel: { select: { name: true, city: true } },
            rooms: { select: { type: true, _count: { select: { occupants: true } } } },
          },
        },
        accountEntries: {
          where: { voidedAt: null, chargedTo: 'HOTEL', category: { group: { not: 'INCOME' } } },
          orderBy: [{ spentOn: 'asc' }, { createdAt: 'asc' }],
          select: { id: true, amount: true, settlement: true, hotelExtra: true, settledAt: true, spentOn: true, supplierName: true, notes: true, category: { select: { name: true } } },
        },
      },
    });

    // Rooms asked for with companies' bus charters (حجز باصات): in by the charter's first day, owed once their nights are
    // over (the first day plus the nights), never on a cancelled charter. A trip chosen leaves them out.
    const charterRooms = tripFilter
      ? []
      : await this.prisma.busCharterRoom.findMany({
          where: {
            ...(hotelId && { hotelId }),
            ...(city && { city }),
            charter: { status: 'CONFIRMED', startDate: { gte: toDate(from), lte: toDate(to) }, ...reach?.charters },
          },
          orderBy: [{ charter: { startDate: 'asc' } }, { charter: { code: 'asc' } }],
          include: { charter: { select: { id: true, code: true, startDate: true, company: { select: { name: true } } } } },
        });
    const charterRows = charterRooms
      .map((row) => {
        const checkIn = row.charter.startDate;
        const checkOut = new Date(checkIn.getTime() + row.nights * DAY_MS);
        return { row, checkIn, checkOut };
      })
      .filter(({ checkOut }) => !endedOnly || riyadhDate(checkOut) <= today)
      .map(({ row, checkIn, checkOut }) => ({
        id: row.id,
        charterId: row.charter.id,
        code: row.charter.code,
        company: row.charter.company.name,
        hotelId: row.hotelId,
        hotelName: row.hotelName,
        city: row.city,
        type: row.type,
        typeLabel: ROOM_TYPE_LABELS[row.type],
        unitLabel: roomUnitLabel(row.rateUnit, row.type),
        rateUnit: row.rateUnit,
        checkIn,
        checkOut,
        quantity: row.quantity,
        nights: row.nights,
        rate: money(row.unitCost),
        cost: roomLineCost(row) / 100,
      }));

    const sar = (value: number) => value / 100;
    const rows: object[] = [];
    const charges: object[] = [];
    const prepayments: object[] = [];
    const totals = { rooms: 0, bills: 0, extras: 0, prepaid: 0 };
    for (const trip of trips) {
      const live = trip.tripStatus !== 'CANCELLED';
      for (const booking of trip.hotelBookings) {
        if (!stayIds.has(booking.id) || !live || booking.status !== 'CONFIRMED') continue;
        const byType = hotelCostByType(booking);
        const cost = hotelBookingCost(booking);
        const rooms = byType.reduce((sum, row) => sum + row.rooms, 0);
        totals.rooms += rooms;
        totals.bills += cost;
        rows.push({
          hotelBookingId: booking.id,
          reference: hotelBookingReference(booking.number),
          hotelId: booking.hotelId,
          hotelName: booking.hotel.name,
          city: booking.hotel.city,
          tripId: trip.id,
          tripCode: trip.tripCode,
          checkIn: booking.checkIn,
          checkOut: booking.checkOut,
          nights: nightsBetween(booking.checkIn, booking.checkOut),
          rateUnit: booking.rateUnit,
          earlyCheckIn: booking.earlyCheckIn,
          // A finished trip is still editable here, but not once its accounts are closed.
          tripClosed: Boolean(trip.financeClosedAt || trip.reverseOf?.financeClosedAt),
          rooms,
          byType: byType.map((row) => ({ ...row, rate: sar(row.rate), earlyRate: sar(row.earlyRate), amount: sar(row.amount) })),
          extraCost: money(booking.extraCost),
          cost: sar(cost),
          hasTaxInvoice: booking.hasTaxInvoice,
        });
      }
      // Trip lines name no hotel: with several on the trip, the one the supplier name matches, else the trip's first stay.
      const candidates = trip.hotelBookings.filter((booking) => booking.status === 'CONFIRMED');
      const pool = candidates.length ? candidates : trip.hotelBookings;
      for (const entry of trip.accountEntries) {
        const named = entry.supplierName?.trim();
        const owner = (named && pool.find((booking) => booking.hotel.name.trim() === named)) || pool[0];
        if (!owner || !stayIds.has(owner.id)) continue;
        const amount = halalas(entry.amount);
        const line = {
          id: entry.id,
          tripId: trip.id,
          tripCode: trip.tripCode,
          hotelName: owner.hotel.name,
          spentOn: entry.spentOn.toISOString().slice(0, 10),
          categoryName: entry.category.name,
          supplierName: entry.supplierName,
          notes: entry.notes,
          settlement: entry.settlement,
          settledAt: entry.settledAt,
          amount: sar(amount),
        };
        if (!entry.hotelExtra) {
          totals.prepaid += amount;
          prepayments.push(line);
        } else {
          totals.extras += amount;
          charges.push(line);
        }
      }
    }

    for (const row of charterRows) {
      totals.bills += Math.round(row.cost * 100);
      if (row.rateUnit === 'ROOM') totals.rooms += row.quantity;
    }
    const chartersDue = charterRows.reduce((sum, row) => sum + Math.round(row.cost * 100), 0);

    return {
      hotel: hotel && {
        ...hotel,
        nightlyRate: money(hotel.nightlyRate),
        privateNightlyRate: hotel.privateNightlyRate === null ? null : money(hotel.privateNightlyRate),
        earlyCheckInRate: hotel.earlyCheckInRate === null ? null : money(hotel.earlyCheckInRate),
      },
      from,
      to,
      scope: endedOnly ? 'ended' : 'all',
      trips: tripOptions,
      rows,
      /** Rooms of companies' bus charters (حجز باصات), inside bills (and rooms when billed by the room). */
      charters: charterRows,
      charges,
      prepayments,
      summary: {
        stays: rows.length,
        charters: charterRows.length,
        chartersDue: sar(chartersDue),
        rooms: totals.rooms,
        bills: sar(totals.bills),
        extras: sar(totals.extras),
        due: sar(totals.bills + totals.extras),
        prepaid: sar(totals.prepaid),
        balance: sar(totals.bills + totals.extras - totals.prepaid),
      },
    };
  }

  async overview(month?: string, from?: string, to?: string, actor?: ScopeUser) {
    const [year, monthNumber] = (month ?? riyadhDate(new Date()).slice(0, 7)).split('-').map(Number);
    const days = from && to ? riyadhDaysRange(from, to) : null;
    const trips = await this.prisma.trip.findMany({
      where: {
        // Only the trips the employee's cities own (2026-12-13).
        ...(actor && tripWhere(actor)),
        departureTime: days ?? {
          gte: new Date(Date.UTC(year, monthNumber - 1, 1) - RIYADH_OFFSET_MS),
          lt: new Date(Date.UTC(year, monthNumber, 1) - RIYADH_OFFSET_MS),
        },
        OR: [
          { bookingType: { in: HOUSING_BOOKING_TYPES }, tripStatus: { in: ['PUBLISHED', 'COMPLETED'] } },
          { hotelBookings: { some: {} } },
          { bookings: { some: { stayHotelId: { not: null }, status: { not: 'CANCELLED' } } } },
        ],
      },
      orderBy: { departureTime: 'asc' },
      select: {
        id: true,
        tripCode: true,
        housingPrice: true,
        privateRoomPrice: true,
        privateRoomCapacity: true,
        housingPriceMode: true,
        privateRoomPriceBasis: true,
        housingPricePeriod: true,
        accommodations: { select: { nights: true } },
        bookings: { where: { status: { in: HOUSED_STATUSES } }, select: { housingAmount: true, _count: { select: { passengers: { where: { cancelled: false } } } } } },
        hotelBookings: {
          orderBy: { number: 'asc' },
          include: {
            hotel: { select: { id: true, name: true, city: true } },
            rooms: { select: { type: true, _count: { select: { occupants: true } } } },
          },
        },
      },
    });

    const rows = trips.flatMap((trip): OverviewRow[] => {
      const housed = trip.bookings.reduce((sum, b) => sum + b._count.passengers, 0);
      // What customers were charged for housing, plus its value inside the base price when it is included there.
      const charged = trip.bookings.reduce((sum, b) => sum + Number(b.housingAmount), 0);
      const includedValue = includedBedValue(trip, trip.accommodations[0]?.nights ?? 1);
      const price = housed > 0 ? charged / housed + includedValue : includedValue;
      const confirmed = trip.hotelBookings.filter((b) => b.status === 'CONFIRMED');
      if (confirmed.length === 0 && trip.hotelBookings.length === 0) {
        return [{
          key: trip.id,
          tripId: trip.id,
          tripCode: trip.tripCode,
          status: 'NOT_BOOKED',
          reference: null,
          hotelName: null,
          city: null,
          checkIn: null,
          checkOut: null,
          nights: 0,
          rooms: 0,
          nightlyRate: null,
          rateUnit: null,
          cost: 0,
          sales: money(housed * price),
          profit: money(housed * price),
          housed,
          notes: null,
        }];
      }
      const assigned = confirmed.reduce((sum, b) => sum + b.rooms.reduce((s, r) => s + r._count.occupants, 0), 0);
      // Passengers still without a room count toward the trip's first hotel, so the month's sales stay complete.
      let unassigned = Math.max(0, housed - assigned);
      return trip.hotelBookings.map((booking) => {
        const isConfirmed = booking.status === 'CONFIRMED';
        const occupied = booking.rooms.filter((r) => r._count.occupants > 0);
        const occupants = occupied.reduce((s, r) => s + r._count.occupants, 0);
        const cost = isConfirmed ? bookingCost(booking) : 0;
        const sales = isConfirmed ? money((occupants + unassigned) * price) : 0;
        if (isConfirmed) unassigned = 0;
        return {
          key: booking.id,
          tripId: trip.id,
          tripCode: trip.tripCode,
          status: booking.status,
          reference: hotelBookingReference(booking.number),
          hotelName: booking.hotel.name,
          city: booking.hotel.city,
          checkIn: booking.checkIn,
          checkOut: booking.checkOut,
          nights: nightsBetween(booking.checkIn, booking.checkOut),
          rooms: occupied.length,
          nightlyRate: money(booking.nightlyRate),
          rateUnit: booking.rateUnit,
          cost,
          sales,
          profit: money(sales - cost),
          housed: occupants,
          notes: booking.notes,
        };
      });
    });

    const noHotel = trips.filter((t) => !t.hotelBookings.some((b) => b.status === 'CONFIRMED')).map((t) => t.tripCode);
    return {
      rows,
      summary: {
        cost: money(rows.reduce((sum, r) => sum + r.cost, 0)),
        sales: money(rows.reduce((sum, r) => sum + r.sales, 0)),
        profit: money(rows.reduce((sum, r) => sum + r.profit, 0)),
        tripsWithoutHotel: noHotel,
      },
    };
  }

  async tripRooming(actor: HotelActor, tripId: string) {
    // The trip must be one of the employee's cities'; its passengers listed are the bookings in reach of hotels.view /
    // hotels.book (their branch's, or their cities' at «مدينته»; 2026-12-13). Rooms keep their full occupancy counts.
    const owner = await this.prisma.trip.findUnique({ where: { id: tripId }, select: { ownerCityId: true } });
    if (!owner) throw new NotFoundException('Trip not found');
    if (!canReachTrip(await completeScopeUser(this.prisma, actor), owner)) throw new ForbiddenException('هذه الرحلة خارج نطاق مدينتك');
    const reach = await this.bookingReach(actor, ['hotels.view', 'hotels.book']);
    const trip = await this.prisma.trip.findUnique({
      where: { id: tripId },
      select: {
        id: true,
        tripCode: true,
        origin: true,
        destination: true,
        departureTime: true,
        arrivalTime: true,
        bookingType: true,
        tripStatus: true,
        sharedRoomCapacity: true,
        accommodations: { select: { name: true, nights: true } },
        hotelBookings: {
          orderBy: { number: 'asc' },
          include: {
            hotel: { select: { id: true, name: true, city: true, roomingOptions: true } },
            rooms: { orderBy: { number: 'asc' }, select: { id: true, number: true, numbered: true, seq: true, type: true, capacity: true, floor: true, _count: { select: { occupants: true } } } },
          },
        },
        bookings: {
          where: { status: { in: HOUSED_STATUSES }, AND: [reach] },
          select: {
            id: true,
            bookingReference: true,
            status: true,
            roomChoice: true,
            kind: true,
            packageId: true,
            customPackageId: true,
            serviceType: true,
            stayNights: true,
            stayCheckIn: true,
            stayCheckOut: true,
            stayHotel: { select: { id: true, name: true } },
            boardingPointName: true,
            createdAt: true,
            user: { select: { name: true, phone: true, birthDate: true, ...PROFILE_ACCOUNT_SELECT } },
            passengers: {
              // The booking's owner first, so the account phone below lands on them.
              orderBy: { position: 'asc' },
              select: {
                ...PROFILE_PASSENGER_SELECT,
                fullName: true,
                phone: true,
                roomNote: true,
                // For the automatic rooming's checks: the same identity twice, and an elderly traveller written in a note.
                nationalId: true,
                notes: true,
                // A cancelled ticket holds no bed: it stays out of the rooming list, though the owner's details still come from position.
                cancelled: true,
                hotelRoom: { select: { id: true, number: true, numbered: true, seq: true, type: true, hotelBookingId: true } },
              },
            },
          },
        },
      },
    });
    if (!trip) throw new NotFoundException('Trip not found');
    const closing = await tripClosing(this.prisma, tripId);

    const canSeeRates = actor.permissions.includes('hotels.rates');
    const passengers = trip.bookings
      .flatMap((booking) => {
        const profiles = passengerProfiles(booking.passengers, booking.user);
        return booking.passengers.map((p, idx) => ({
          passengerId: p.id,
          bookingId: booking.id,
          bookingReference: booking.bookingReference,
          bookingSize: booking.passengers.filter((q) => !q.cancelled).length,
          roomChoice: booking.roomChoice,
          bookingKind: bookingTypeLabel(booking),
          stayHotel: booking.stayHotel,
          stayCheckIn: booking.stayCheckIn,
          stayCheckOut: booking.stayCheckOut,
          stayNights: booking.stayNights,
          fullName: p.fullName,
          phone: p.phone ?? (idx === 0 ? booking.user.phone : null),
          seatNumber: p.seatNumber,
          ...profiles.get(p.id)!,
          roomNote: p.roomNote,
          // A fingerprint, not the number: enough to tell the same identity twice without showing it on the page.
          idKey: p.nationalId?.trim() ? crypto.createHash('sha256').update(p.nationalId.replace(/\s+/g, '').toUpperCase()).digest('hex').slice(0, 16) : null,
          notes: p.notes,
          // Known only for the booking's owner, the first traveller, from the account's birth date.
          age: idx === 0 ? ageOn(booking.user.birthDate, trip.departureTime) : null,
          room: p.hotelRoom,
          // Bought no hotel (transport, or transport and visits): the automatic rooming never places them.
          transportOnly: !booking.stayHotel && (booking.serviceType === 'TRANSPORT_ONLY' || booking.serviceType === 'WITH_VISITS'),
          boardingPointName: booking.boardingPointName,
          bookedAt: booking.createdAt,
        })).filter((_, idx) => !booking.passengers[idx].cancelled);
      })
      .sort((a, b) => compareSeats(a.seatNumber, b.seatNumber));

    return {
      trip: {
        id: trip.id,
        tripCode: trip.tripCode,
        origin: trip.origin,
        destination: trip.destination,
        departureTime: trip.departureTime,
        arrivalTime: trip.arrivalTime,
        bookingType: trip.bookingType,
        tripStatus: trip.tripStatus,
        hasHousing: includesHousing(trip.bookingType) || trip.bookings.some((booking) => booking.stayHotel),
        suggestedHotel: trip.accommodations[0]?.name ?? trip.bookings.find((booking) => booking.stayHotel)?.stayHotel?.name ?? null,
        suggestedNights: trip.accommodations[0]?.nights ?? 1,
        sharedRoomCapacity: trip.sharedRoomCapacity,
        /** Why rooming is read-only here: a finished trip, or one whose accounts were closed. Null while it can change. */
        lockedReason: ['COMPLETED', 'CANCELLED'].includes(trip.tripStatus)
          ? 'الرحلة منتهية أو ملغاة، فالتسكين للعرض فقط'
          : closing
            ? `الرحلة مغلقة ماليًا (${closing.label})، فالتسكين للعرض فقط`
            : null,
      },
      hotelBookings: trip.hotelBookings.map((b) => {
        return {
          id: b.id,
          reference: hotelBookingReference(b.number),
          status: b.status,
          hotel: b.hotel,
          checkIn: b.checkIn,
          checkOut: b.checkOut,
          nights: nightsBetween(b.checkIn, b.checkOut),
          supplierReference: b.supplierReference,
          mealPlan: b.mealPlan,
          notes: b.notes,
          earlyCheckIn: b.earlyCheckIn,
          rooms: b.rooms
            .map((r) => ({ id: r.id, number: r.number, numbered: r.numbered, seq: r.seq, type: r.type, capacity: r.capacity, floor: r.floor, occupants: r._count.occupants }))
            .sort((x, y) => (x.seq ?? Infinity) - (y.seq ?? Infinity) || (parseInt(x.number, 10) || 0) - (parseInt(y.number, 10) || 0)),
          ...(canSeeRates && { nightlyRate: money(b.nightlyRate), privateNightlyRate: b.privateNightlyRate === null ? null : money(b.privateNightlyRate), earlyCheckInRate: b.earlyCheckInRate === null ? null : money(b.earlyCheckInRate), rateUnit: b.rateUnit, extraCost: money(b.extraCost), cost: bookingCost(b) }),
        };
      }),
      passengers,
    };
  }

  async createBooking(actor: HotelActor, dto: CreateHotelBookingDto) {
    await this.assertTripInReach(actor, dto.tripId);
    const checkIn = toDate(dto.checkIn);
    const checkOut = toDate(dto.checkOut);
    if (checkOut <= checkIn) throw new BadRequestException('تاريخ الخروج يجب أن يكون بعد تاريخ الدخول');
    const canSetRates = actor.permissions.includes('hotels.rates');

    return this.prisma.$transaction(async (tx) => {
      const trip = await tx.trip.findUnique({ where: { id: dto.tripId }, select: { bookingType: true, tripStatus: true } });
      if (!trip) throw new NotFoundException('Trip not found');
      await this.assertTripOpen(tx, dto.tripId, trip);
      const hotel = await tx.hotel.findUnique({ where: { id: dto.hotelId } });
      if (!hotel) throw new NotFoundException('الفندق غير موجود');
      if (!hotel.isActive) throw new ConflictException('هذا الفندق غير متاح للحجز');

      const data = {
        checkIn,
        checkOut,
        nightlyRate: canSetRates && dto.nightlyRate !== undefined ? dto.nightlyRate : hotel.nightlyRate,
        privateNightlyRate: canSetRates && dto.privateNightlyRate !== undefined ? dto.privateNightlyRate : hotel.privateNightlyRate,
        earlyCheckInRate: canSetRates && dto.earlyCheckInRate !== undefined ? dto.earlyCheckInRate : hotel.earlyCheckInRate,
        earlyCheckIn: canSetRates ? dto.earlyCheckIn ?? false : false,
        rateUnit: hotel.rateUnit,
        extraCost: canSetRates ? dto.extraCost ?? 0 : 0,
        supplierReference: dto.supplierReference || null,
        mealPlan: dto.mealPlan || null,
        notes: dto.notes || null,
        status: 'CONFIRMED' as const,
      };
      const existing = await tx.hotelBooking.findUnique({ where: { tripId_hotelId: { tripId: dto.tripId, hotelId: dto.hotelId } } });
      if (existing?.status === 'CONFIRMED') throw new ConflictException('يوجد حجز قائم لهذا الفندق في هذه الرحلة');
      const saved = existing
        ? await tx.hotelBooking.update({ where: { id: existing.id }, data })
        : await tx.hotelBooking.create({ data: { ...data, tripId: dto.tripId, hotelId: dto.hotelId, createdById: actor.userId } });
      return { id: saved.id, reference: hotelBookingReference(saved.number) };
    }, TX_OPTIONS);
  }

  /**
   * Changes a confirmed stay in place. New dates are checked as a new booking would be: every room already
   * holding guests must be free of blocks and of other trips' guests on the new nights.
   */
  async updateBooking(actor: HotelActor, id: string, dto: UpdateHotelBookingDto) {
    await this.assertHotelBookingInReach(actor, id);
    const canSetRates = actor.permissions.includes('hotels.rates');
    if (!canSetRates && (dto.nightlyRate !== undefined || dto.privateNightlyRate !== undefined || dto.earlyCheckInRate !== undefined || dto.earlyCheckIn !== undefined || dto.extraCost !== undefined)) {
      throw new ForbiddenException('تعديل الأسعار يحتاج صلاحية أسعار الفنادق');
    }
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "HotelBooking" WHERE "id" = ${id} FOR UPDATE`;
      const booking = await tx.hotelBooking.findUnique({
        where: { id },
        include: { trip: { select: { id: true, bookingType: true, tripStatus: true } }, rooms: { where: { occupants: { some: {} } }, select: { number: true } } },
      });
      if (!booking) throw new NotFoundException('حجز الفندق غير موجود');
      if (booking.status !== 'CONFIRMED') throw new ConflictException('لا يمكن تعديل حجز فندق ملغى');
      await this.assertTripOpen(tx, booking.trip.id, booking.trip);

      const checkIn = dto.checkIn ? toDate(dto.checkIn) : booking.checkIn;
      const checkOut = dto.checkOut ? toDate(dto.checkOut) : booking.checkOut;
      if (checkOut <= checkIn) throw new BadRequestException('تاريخ الخروج يجب أن يكون بعد تاريخ الدخول');
      const datesChanged = checkIn.getTime() !== booking.checkIn.getTime() || checkOut.getTime() !== booking.checkOut.getTime();

      if (datesChanged && booking.rooms.length > 0) {
        const numbers = booking.rooms.map((room) => room.number);
        const blocked = await this.rooms.blockedNumbers(tx, booking.hotelId, checkIn, checkOut);
        const blockedRoom = numbers.find((number) => blocked.has(number));
        if (blockedRoom) throw new ConflictException(`الغرفة ${blockedRoom} خارج الخدمة في التواريخ الجديدة`);
        // The same lock as placing guests, so a room cannot be taken by another trip while these dates move onto it.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`hotel-rooms:${booking.hotelId}`}))`;
        const clash = await tx.hotelRoom.findFirst({
          where: {
            number: { in: numbers },
            occupants: { some: {} },
            hotelBooking: { id: { not: id }, hotelId: booking.hotelId, status: 'CONFIRMED', checkIn: { lt: checkOut }, checkOut: { gt: checkIn } },
          },
          select: { number: true, hotelBooking: { select: { trip: { select: { tripCode: true } } } } },
        });
        if (clash) throw new ConflictException(`الغرفة ${clash.number} مشغولة في التواريخ الجديدة لرحلة أخرى (${clash.hotelBooking.trip.tripCode})`);
      }

      const optionalText = (value: string | undefined) => (value === undefined ? undefined : value || null);
      const saved = await tx.hotelBooking.update({
        where: { id },
        data: {
          checkIn,
          checkOut,
          nightlyRate: dto.nightlyRate,
          privateNightlyRate: dto.privateNightlyRate,
          earlyCheckInRate: dto.earlyCheckInRate,
          earlyCheckIn: dto.earlyCheckIn,
          extraCost: dto.extraCost,
          supplierReference: optionalText(dto.supplierReference),
          mealPlan: optionalText(dto.mealPlan),
          notes: optionalText(dto.notes),
        },
      });
      return { id: saved.id, reference: hotelBookingReference(saved.number) };
    }, TX_OPTIONS);
  }

  /**
   * Marks a stay's first night as an early check-in (or clears it) from the hotel statement. Unlike the other edits this works
   * after the trip ended, since the hotel's bill often comes then; it stops once the trip's accounts are closed.
   */
  async setEarlyCheckIn(id: string, earlyCheckIn: boolean, actor?: HotelActor) {
    await this.assertHotelBookingInReach(actor, id);
    return this.prisma.$transaction(async (tx) => {
      const booking = await tx.hotelBooking.findUnique({ where: { id }, select: { status: true, tripId: true } });
      if (!booking) throw new NotFoundException('حجز الفندق غير موجود');
      if (booking.status !== 'CONFIRMED') throw new ConflictException('لا يمكن تعديل حجز فندق ملغى');
      await assertTripAccountOpen(tx, booking.tripId, 'تعديل الدخول المبكر');
      const closing = await tripClosing(tx, booking.tripId);
      if (closing) throw new ConflictException(`الرحلة مغلقة ماليًا (${closing.label})، فلا يمكن تعديل الدخول المبكر`);
      const saved = await tx.hotelBooking.update({ where: { id }, data: { earlyCheckIn } });
      return { id: saved.id, earlyCheckIn: saved.earlyCheckIn };
    }, TX_OPTIONS);
  }

  /** A plain transport trip still needs rooms once a branch sold a stay on it. */
  private async assertTripOpen(tx: Prisma.TransactionClient, tripId: string, trip: { bookingType: string; tripStatus: string }) {
    if (!includesHousing(trip.bookingType)) {
      const stays = await tx.booking.count({ where: { tripId, stayHotelId: { not: null }, status: { not: 'CANCELLED' } } });
      if (stays === 0) throw new ConflictException('هذه الرحلة لا تتضمن سكنًا');
    }
    if (trip.tripStatus === 'COMPLETED' || trip.tripStatus === 'CANCELLED') {
      throw new ConflictException('لا يمكن تعديل سكن رحلة منتهية أو ملغاة');
    }
    const closing = await tripClosing(tx, tripId);
    if (closing) throw new ConflictException(`الرحلة مغلقة ماليًا (${closing.label})، فالتسكين للعرض فقط حتى يُلغى اعتماد التقفيل`);
  }

  /** Assigns one or more passengers to a room inside a transaction that also records each change. */
  private async assignInTx(
    tx: Prisma.TransactionClient,
    actorId: string,
    hotelBookingId: string,
    dto: {
      passengerIds: string[];
      /** Left out for a new room the hotel has not numbered yet. */
      roomNumber?: string;
      roomType: RoomType;
      capacity?: number;
      floor?: number;
      newRoomCapacity?: number;
      keepRoomType?: boolean;
      roomNote?: string;
      allowMixedGender?: boolean;
      /** Where each passenger was before a plan took them out, for the booking's record. */
      previousRooms?: Map<string, { number: string; type: RoomType }>;
    },
    ip?: string,
  ) {
    // One writer per hotel booking at a time, so two employees cannot both take a room's last bed.
    await tx.$queryRaw`SELECT "id" FROM "HotelBooking" WHERE "id" = ${hotelBookingId} FOR UPDATE`;
    const hotelBooking = await tx.hotelBooking.findUnique({
      where: { id: hotelBookingId },
      include: { hotel: { select: { name: true } }, trip: { select: { bookingType: true, tripStatus: true } } },
    });
    if (!hotelBooking) throw new NotFoundException('حجز الفندق غير موجود');
    if (hotelBooking.status !== 'CONFIRMED') throw new ConflictException('حجز الفندق ملغى');
    await this.assertTripOpen(tx, hotelBooking.tripId, hotelBooking.trip);

    const passengerIds = [...new Set(dto.passengerIds)];
    const passengers = await tx.bookingPassenger.findMany({
      where: { id: { in: passengerIds } },
      include: {
        booking: { select: { id: true, tripId: true, status: true } },
        hotelRoom: { select: { id: true, number: true, type: true, hotelBookingId: true } },
      },
    });
    if (passengers.length !== passengerIds.length) throw new NotFoundException('أحد المسافرين غير موجود');
    if (passengers.some((p) => p.cancelled)) throw new BadRequestException('تذكرة أحد المسافرين ملغاة، فلا يمكن تسكينه');
    if (passengers.some((p) => p.booking.tripId !== hotelBooking.tripId)) {
      throw new BadRequestException('أحد المسافرين ليس على هذه الرحلة');
    }

    // Sorted so that overlapping requests always take the locks in the same order and cannot deadlock.
    const bookingIds = [...new Set(passengers.map((p) => p.booking.id))].sort();
    for (const bookingId of bookingIds) await this.events.lock(tx, bookingId);
    const statuses = await tx.booking.findMany({ where: { id: { in: bookingIds } }, select: { status: true } });
    if (statuses.some((b) => !HOUSED_STATUSES.includes(b.status))) throw new ConflictException('أحد الحجوزات ملغى');

    // A new room without the hotel's number takes the next place on the sheet: «غرفة <n>».
    const nextSeq = async () => ((await tx.hotelRoom.aggregate({ where: { hotelBookingId }, _max: { seq: true } }))._max.seq ?? 0) + 1;
    const seqForNew = dto.roomNumber ? null : await nextSeq();
    const number = dto.roomNumber ?? placeholderNumber(seqForNew!);
    const placeholderRoom = dto.roomNumber
      ? await tx.hotelRoom.findFirst({ where: { hotelBookingId, number, numbered: false }, select: { id: true } })
      : null;
    if (dto.roomNumber?.startsWith(ROOM_PLACEHOLDER) && !placeholderRoom) {
      throw new BadRequestException(`اكتب رقم الغرفة كما أعطاه الفندق، لا «${ROOM_PLACEHOLDER} …»`);
    }
    const isNumbered = !!dto.roomNumber && !placeholderRoom;
    const blocked = await this.rooms.blockedNumbers(tx, hotelBooking.hotelId, hotelBooking.checkIn, hotelBooking.checkOut);
    if (isNumbered && blocked.has(number)) throw new ConflictException(`الغرفة ${number} خارج الخدمة في تواريخ هذا الحجز`);
    // Another trip's stay at the same hotel on overlapping nights may already hold this physical room.
    // One writer per hotel, so two trips cannot each place guests in the same room at the same time.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`hotel-rooms:${hotelBooking.hotelId}`}))`;
    const elsewhere = !isNumbered ? null : await tx.hotelRoom.findFirst({
      where: {
        number,
        numbered: true,
        occupants: { some: {} },
        hotelBooking: {
          id: { not: hotelBookingId },
          hotelId: hotelBooking.hotelId,
          status: 'CONFIRMED',
          checkIn: { lt: hotelBooking.checkOut },
          checkOut: { gt: hotelBooking.checkIn },
        },
      },
      select: { hotelBooking: { select: { trip: { select: { tripCode: true } } } } },
    });
    if (elsewhere) {
      throw new ConflictException(`الغرفة ${number} مشغولة في نفس التواريخ لرحلة أخرى (${elsewhere.hotelBooking.trip.tripCode})`);
    }
    const existing = await tx.hotelRoom.findUnique({
      where: { hotelBookingId_number: { hotelBookingId, number } },
      include: { occupants: { select: { id: true, bookingId: true } } },
    });
    if (dto.keepRoomType && existing && existing.type !== dto.roomType) {
      throw new ConflictException(`الغرفة ${number} مسجلة ${existing.type === 'PRIVATE' ? 'غرفة خاصة' : 'غرفة مشتركة'}، اختر غرفة أخرى`);
    }
    const room = existing
      ? await tx.hotelRoom.update({ where: { id: existing.id }, data: { type: dto.roomType, capacity: dto.capacity ?? existing.capacity, ...(dto.floor !== undefined && { floor: dto.floor }) } })
      : await tx.hotelRoom.create({
          data: { hotelBookingId, number, numbered: isNumbered, seq: seqForNew ?? (await nextSeq()), type: dto.roomType, capacity: dto.capacity ?? dto.newRoomCapacity ?? DEFAULT_ROOM_CAPACITY, floor: dto.floor ?? null },
        });

    const stayingOccupants = (existing?.occupants ?? []).filter((o) => !passengerIds.includes(o.id));
    // A private room is the booking's own, so nobody from another booking may share it.
    if (dto.roomType === 'PRIVATE' && new Set([...stayingOccupants.map((o) => o.bookingId), ...bookingIds]).size > 1) {
      throw new ConflictException(`الغرفة ${number} خاصة ولا تجمع أكثر من حجز`);
    }
    const staying = stayingOccupants.length;
    if (staying + passengerIds.length > room.capacity) {
      throw new ConflictException(`الغرفة ${number} تتسع لـ ${room.capacity} وبها ${staying} بالفعل`);
    }
    if (dto.roomType === 'SHARED' && !dto.allowMixedGender) {
      await this.assertOneGender(tx, number, [...stayingOccupants.map((o) => o.id), ...passengerIds]);
    }

    for (const passenger of passengers) {
      await tx.bookingPassenger.update({
        where: { id: passenger.id },
        data: { hotelRoomId: room.id, roomNote: dto.roomNote === undefined ? passenger.roomNote : dto.roomNote || null },
      });
      await this.events.record(tx, {
        bookingId: passenger.booking.id,
        action: 'ROOM_ASSIGNED',
        actorId,
        before: (() => {
          const was = passenger.hotelRoom ?? dto.previousRooms?.get(passenger.id);
          return was ? { room: was.number, roomType: was.type } : undefined;
        })(),
        after: { passenger: passenger.fullName, hotel: hotelBooking.hotel.name, room: number, roomType: dto.roomType },
        ip,
      });
      // A room still waiting for the hotel's number is told to the customer once it has one (setRoomNumbers).
      if (room.numbered) {
        await this.notifications.toBookingOwners(tx, 'ROOM_ASSIGNED', [passenger.booking.id], { passengerName: passenger.fullName, hotelName: hotelBooking.hotel.name, roomNumber: number });
      }
    }
    for (const bookingId of bookingIds) await tx.booking.update({ where: { id: bookingId }, data: { updatedAt: new Date() } });
    const arrived = passengers.filter((p) => p.hotelRoom?.id !== room.id).map((p) => p.id);
    if (room.numbered) await this.tellRoommates(tx, room.id, number, hotelBooking.hotel.name, arrived);
    await this.removeEmptyRooms(tx, passengers.map((p) => p.hotelRoom?.id).filter((id): id is string => !!id && id !== room.id));
  }

  /**
   * Gives everyone in a shared room the names of the people from other bookings who share it with them. Only the
   * bookings that just moved in, and those already there when someone new arrives, hear about it, so nobody is told twice.
   */
  private async tellRoommates(tx: Prisma.TransactionClient, roomId: string, roomNumber: string, hotelName: string, arrivedIds: string[]) {
    if (arrivedIds.length === 0) return;
    const occupants = await tx.bookingPassenger.findMany({
      where: { hotelRoomId: roomId, booking: { status: { in: HOUSED_STATUSES } } },
      orderBy: { fullName: 'asc' },
      select: { id: true, fullName: true, bookingId: true },
    });
    const arrived = new Set(arrivedIds);
    const extras = new Map<string, { passengerName: string; roomNumber: string; hotelName: string; roommates: string }>();
    for (const bookingId of new Set(occupants.map((o) => o.bookingId))) {
      const own = occupants.filter((o) => o.bookingId === bookingId);
      const others = occupants.filter((o) => o.bookingId !== bookingId);
      if (others.length === 0) continue;
      if (!occupants.some((o) => arrived.has(o.id))) continue;
      extras.set(bookingId, {
        passengerName: own.map((o) => o.fullName).join('، '),
        roomNumber,
        hotelName,
        roommates: others.map((o) => o.fullName).join('، '),
      });
    }
    await this.notifications.toBookingOwnersEach(tx, 'ROOMMATES_UPDATED', extras);
  }

  /**
   * A shared room joins strangers, so it holds men or women, not both. A family is one booking and may share a room
   * whatever its members are; only people from different bookings are checked, and only where their gender is known.
   */
  private async assertOneGender(tx: Prisma.TransactionClient, roomNumber: string, passengerIds: string[]) {
    const bookings = await tx.booking.findMany({
      where: { passengers: { some: { id: { in: passengerIds } } } },
      select: { id: true, user: { select: PROFILE_ACCOUNT_SELECT }, passengers: { select: PROFILE_PASSENGER_SELECT } },
    });
    if (bookings.length < 2) return;
    const inRoom = new Set(passengerIds);
    const genders = new Set<string>();
    for (const booking of bookings) {
      const profiles = passengerProfiles(booking.passengers, booking.user);
      for (const [id, profile] of profiles) if (inRoom.has(id) && profile.gender) genders.add(profile.gender);
    }
    if (genders.size > 1) {
      throw new ConflictException(`الغرفة ${roomNumber} مشتركة، ولا تجمع رجالًا ونساءً من حجوزات مختلفة`);
    }
  }

  private async removeEmptyRooms(tx: Prisma.TransactionClient, roomIds: string[]) {
    if (roomIds.length === 0) return;
    const stays = await tx.hotelRoom.findMany({ where: { id: { in: roomIds } }, select: { hotelBookingId: true } });
    await this.rooms.tidyEmptyRooms(tx, roomIds);
    for (const stayId of new Set(stays.map((stay) => stay.hotelBookingId))) await this.compactSheet(tx, stayId);
  }

  /**
   * Keeps the sheet's rooms numbered 1, 2, 3… with no gaps once a room empties out. A room waiting for the hotel's number
   * is renamed with its place («غرفة 2»); a numbered room keeps its number and only moves up the list.
   */
  private async compactSheet(tx: Prisma.TransactionClient, hotelBookingId: string) {
    const rooms = await tx.hotelRoom.findMany({ where: { hotelBookingId }, orderBy: [{ seq: 'asc' }, { number: 'asc' }], select: { id: true, seq: true, numbered: true } });
    const moves = rooms.map((room, idx) => ({ room, seq: idx + 1 })).filter(({ room, seq }) => room.seq !== seq);
    // Through temporary names, so «غرفة 3» can become «غرفة 2» while another room still holds that name.
    for (const { room } of moves) if (!room.numbered) await tx.hotelRoom.update({ where: { id: room.id }, data: { number: `~${room.id}` } });
    for (const { room, seq } of moves) {
      await tx.hotelRoom.update({ where: { id: room.id }, data: { seq, ...(!room.numbered && { number: placeholderNumber(seq) }) } });
    }
  }

  async assignRoom(actor: HotelActor, hotelBookingId: string, dto: AssignRoomDto, ip?: string) {
    await this.assertHotelBookingInReach(actor, hotelBookingId);
    await this.assertPassengersInReach(actor, dto.passengerIds);
    await this.prisma.$transaction((tx) => this.assignInTx(tx, actor.userId, hotelBookingId, dto, ip), TX_OPTIONS);
    return { success: true };
  }

  /**
   * Saves a distribution plan room by room in one transaction, so a refused room (out of service, taken by another
   * trip, a mixed shared room) leaves every passenger where they were, and the employee fixes the plan and saves again.
   */
  async assignRooms(actor: HotelActor, hotelBookingId: string, dto: BulkAssignRoomsDto, ip?: string) {
    // A room sent by id is read as it is called now, so a sheet renumbered since the plan was drawn still finds it.
    const roomIds = dto.rooms.map((room) => room.roomId).filter((id): id is string => !!id);
    if (roomIds.length > 0) {
      const known = await this.prisma.hotelRoom.findMany({ where: { id: { in: roomIds }, hotelBookingId }, select: { id: true, number: true, type: true } });
      const byId = new Map(known.map((room) => [room.id, room]));
      if (roomIds.some((id) => !byId.has(id))) throw new ConflictException('إحدى غرف الخطة لم تعد موجودة، حدّث الصفحة وأعد التوزيع');
      dto.rooms = dto.rooms.map((room) => (room.roomId ? { ...room, roomNumber: byId.get(room.roomId)!.number, roomType: byId.get(room.roomId)!.type } : room));
    }
    const numbers = dto.rooms.map((room) => room.roomNumber).filter((number): number is string => !!number);
    const repeated = numbers.find((number, idx) => numbers.indexOf(number) !== idx);
    if (repeated) throw new BadRequestException(`الغرفة ${repeated} مكررة في الخطة`);
    const everyone = dto.rooms.flatMap((room) => room.passengerIds);
    const release = [...new Set(dto.release ?? [])];
    if (new Set(everyone).size !== everyone.length) throw new BadRequestException('أحد المسافرين في أكثر من غرفة في الخطة');
    if (release.some((id) => everyone.includes(id))) throw new BadRequestException('أحد المسافرين في غرفة وبانتظار التسكين معًا في الخطة');
    if (everyone.length + release.length === 0) throw new BadRequestException('لا يوجد تغيير في التسكين');
    if (everyone.length > MAX_PLANNED_PASSENGERS) throw new BadRequestException(`الحد الأقصى ${MAX_PLANNED_PASSENGERS} مسافرًا في المرة الواحدة`);
    await this.assertHotelBookingInReach(actor, hotelBookingId);
    await this.assertPassengersInReach(actor, [...everyone, ...release]);

    await this.prisma.$transaction(async (tx) => {
      const stay = await tx.hotelBooking.findUnique({ where: { id: hotelBookingId }, include: { trip: { select: { bookingType: true, tripStatus: true } } } });
      if (!stay) throw new NotFoundException('حجز الفندق غير موجود');
      if (stay.status !== 'CONFIRMED') throw new ConflictException('حجز الفندق ملغى');
      await this.assertTripOpen(tx, stay.tripId, stay.trip);

      // Everyone the plan moves leaves their old room first, so two rooms can swap guests without either overflowing.
      const moving = await tx.bookingPassenger.findMany({
        where: { id: { in: [...everyone, ...release] }, hotelRoomId: { not: null } },
        select: {
          id: true,
          fullName: true,
          bookingId: true,
          booking: { select: { tripId: true } },
          hotelRoom: { select: { id: true, number: true, type: true, hotelBookingId: true, hotelBooking: { select: { hotel: { select: { name: true } } } } } },
        },
      });
      if (moving.some((p) => p.booking.tripId !== stay.tripId)) throw new BadRequestException('أحد المسافرين ليس على هذه الرحلة');
      const target = new Map(dto.rooms.flatMap((room) => room.passengerIds.map((id) => [id, room.roomNumber] as const)));
      const leaving = moving.filter(
        (p) => release.includes(p.id) || !(p.hotelRoom!.hotelBookingId === hotelBookingId && target.get(p.id) === p.hotelRoom!.number),
      );
      for (const bookingId of [...new Set(leaving.map((p) => p.bookingId))].sort()) await this.events.lock(tx, bookingId);
      const previousRooms = new Map(leaving.map((p) => [p.id, { number: p.hotelRoom!.number, type: p.hotelRoom!.type }]));
      if (leaving.length > 0) await tx.bookingPassenger.updateMany({ where: { id: { in: leaving.map((p) => p.id) } }, data: { hotelRoomId: null } });

      for (const p of leaving.filter((q) => release.includes(q.id))) {
        const hotelName = p.hotelRoom!.hotelBooking.hotel.name;
        await tx.bookingPassenger.update({ where: { id: p.id }, data: { roomNote: null } });
        await tx.booking.update({ where: { id: p.bookingId }, data: { updatedAt: new Date() } });
        await this.events.record(tx, { bookingId: p.bookingId, action: 'ROOM_UNASSIGNED', actorId: actor.userId, before: { passenger: p.fullName, hotel: hotelName, room: p.hotelRoom!.number }, ip });
        await this.notifications.toBookingOwners(tx, 'ROOM_UNASSIGNED', [p.bookingId], { passengerName: p.fullName, hotelName, roomNumber: p.hotelRoom!.number });
      }
      for (const room of dto.rooms.filter((r) => r.passengerIds.length > 0)) {
        await this.assignInTx(tx, actor.userId, hotelBookingId, { ...room, roomNote: dto.roomNote, previousRooms }, ip);
      }
      // A room everyone left stops existing, so it stops counting toward the hotel's bill.
      await this.removeEmptyRooms(tx, [...new Set(leaving.map((p) => p.hotelRoom!.id))]);
    }, BULK_TX_OPTIONS);
    return { rooms: dto.rooms.length, passengers: everyone.length, released: release.length };
  }

  /**
   * The hotel's numbers typed on the housing sheet. A room keeps its place on the sheet; an empty number puts it back to
   * «غرفة <n>». The same number twice in a stay, a room out of service, or one another trip holds on these nights is refused.
   */
  async setRoomNumbers(actor: HotelActor, hotelBookingId: string, dto: RoomNumbersDto, ip?: string) {
    const typed = dto.rooms.map((room) => ({ roomId: room.roomId, number: room.number?.trim() || null }));
    const numbers = typed.map((room) => room.number).filter((number): number is string => !!number);
    const repeated = numbers.find((number, idx) => numbers.indexOf(number) !== idx);
    if (repeated) throw new BadRequestException(`الرقم ${repeated} مكتوب لغرفتين، ولا يتكرر رقم في نفس الفندق والليلة`);
    const looksLikePlaceholder = numbers.find((number) => number.startsWith(ROOM_PLACEHOLDER));
    if (looksLikePlaceholder) throw new BadRequestException(`اكتب رقم الغرفة كما أعطاه الفندق، لا «${looksLikePlaceholder}»`);
    await this.assertHotelBookingInReach(actor, hotelBookingId);

    const changed = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "HotelBooking" WHERE "id" = ${hotelBookingId} FOR UPDATE`;
      const stay = await tx.hotelBooking.findUnique({
        where: { id: hotelBookingId },
        include: {
          hotel: { select: { name: true } },
          trip: { select: { bookingType: true, tripStatus: true } },
          rooms: { select: { id: true, number: true, numbered: true, seq: true, occupants: { select: { id: true, fullName: true, bookingId: true } } } },
        },
      });
      if (!stay) throw new NotFoundException('حجز الفندق غير موجود');
      if (stay.status !== 'CONFIRMED') throw new ConflictException('حجز الفندق ملغى');
      await this.assertTripOpen(tx, stay.tripId, stay.trip);
      const byId = new Map(stay.rooms.map((room) => [room.id, room]));
      if (typed.some((room) => !byId.has(room.roomId))) throw new NotFoundException('إحدى الغرف ليست في حجز هذا الفندق');

      let seq = Math.max(0, ...stay.rooms.map((room) => room.seq ?? 0));
      const updates = typed
        .map(({ roomId, number }) => {
          const room = byId.get(roomId)!;
          if (number === null) {
            if (!room.numbered) return null;
            const place = room.seq ?? ++seq;
            return { room, number: placeholderNumber(place), numbered: false, seq: place };
          }
          return number === room.number && room.numbered ? null : { room, number, numbered: true, seq: room.seq ?? ++seq };
        })
        .filter((update): update is NonNullable<typeof update> => !!update);
      // What every room is called after this save, so a number can move from one room to another in the same save.
      const after = new Map(stay.rooms.map((room) => [room.id, room.number]));
      updates.forEach((update) => after.set(update.room.id, update.number));
      const clash = [...after.values()].find((number, idx, all) => all.indexOf(number) !== idx);
      if (clash) throw new ConflictException(`الرقم ${clash} مستخدم لغرفة أخرى في نفس الفندق والليلة`);

      const typedNumbers = updates.filter((u) => u.numbered).map((u) => u.number);
      if (typedNumbers.length > 0) {
        const blocked = await this.rooms.blockedNumbers(tx, stay.hotelId, stay.checkIn, stay.checkOut);
        const out = typedNumbers.find((number) => blocked.has(number));
        if (out) throw new ConflictException(`الغرفة ${out} خارج الخدمة في تواريخ هذا الحجز`);
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`hotel-rooms:${stay.hotelId}`}))`;
        const elsewhere = await tx.hotelRoom.findFirst({
          where: {
            number: { in: typedNumbers },
            numbered: true,
            occupants: { some: {} },
            hotelBooking: { id: { not: hotelBookingId }, hotelId: stay.hotelId, status: 'CONFIRMED', checkIn: { lt: stay.checkOut }, checkOut: { gt: stay.checkIn } },
          },
          select: { number: true, hotelBooking: { select: { trip: { select: { tripCode: true } } } } },
        });
        if (elsewhere) throw new ConflictException(`الغرفة ${elsewhere.number} مشغولة في نفس التواريخ لرحلة أخرى (${elsewhere.hotelBooking.trip.tripCode})`);
      }

      // Through temporary names first, so two rooms can trade numbers without tripping the one-number-per-stay rule.
      for (const update of updates) await tx.hotelRoom.update({ where: { id: update.room.id }, data: { number: `~${update.room.id}` } });
      for (const update of updates) {
        await tx.hotelRoom.update({ where: { id: update.room.id }, data: { number: update.number, numbered: update.numbered, seq: update.seq } });
        // Roommates from other bookings hear who shares the room once it has the hotel's number.
        if (update.numbered && !update.room.numbered) {
          await this.tellRoommates(tx, update.room.id, update.number, stay.hotel.name, update.room.occupants.map((o) => o.id));
        }
        for (const bookingId of [...new Set(update.room.occupants.map((o) => o.bookingId))].sort()) {
          await this.events.lock(tx, bookingId);
          const guests = update.room.occupants.filter((o) => o.bookingId === bookingId);
          await tx.booking.update({ where: { id: bookingId }, data: { updatedAt: new Date() } });
          await this.events.record(tx, {
            bookingId,
            action: 'ROOM_ASSIGNED',
            actorId: actor.userId,
            reason: 'رقم الغرفة من الفندق',
            before: { room: update.room.number },
            after: { passenger: guests.map((o) => o.fullName).join('، '), hotel: stay.hotel.name, room: update.number },
            ip,
          });
          // The customer hears the hotel's number, never the sheet's placeholder.
          if (update.numbered) {
            for (const guest of guests) {
              await this.notifications.toBookingOwners(tx, 'ROOM_ASSIGNED', [bookingId], { passengerName: guest.fullName, hotelName: stay.hotel.name, roomNumber: update.number });
            }
          }
        }
      }
      return updates.length;
    }, BULK_TX_OPTIONS);
    return { changed };
  }

  /** Only the known options are stored, so the page always reads back what it sent. */
  async saveRoomingOptions(hotelId: string, dto: RoomingOptionsDto) {
    const { nationalityMode, fillOrder, completeSameGender, keepTogether, fillExisting, mergeNearest, seniorsLow, minimizeRooms, warnDuplicates } = dto;
    const roomingOptions = { nationalityMode, fillOrder, completeSameGender, keepTogether, fillExisting, mergeNearest, seniorsLow, minimizeRooms, warnDuplicates };
    const found = await this.prisma.hotel.findUnique({ where: { id: hotelId }, select: { id: true } });
    if (!found) throw new NotFoundException('الفندق غير موجود');
    await this.prisma.hotel.update({ where: { id: hotelId }, data: { roomingOptions } });
    return roomingOptions;
  }

  /** Housing staff fill in what the booking left blank, so the passenger can be filtered and placed with the right people. */
  async updateRoomingProfile(actor: HotelActor, passengerId: string, dto: UpdateRoomingProfileDto, ip?: string) {
    await this.assertPassengersInReach(actor, [passengerId]);
    const nationality = dto.nationality === undefined ? undefined : dto.nationality?.trim() || null;
    if (nationality && !NATIONALITIES.includes(nationality)) throw new BadRequestException('اختر الجنسية من القائمة');
    if (dto.gender === undefined && nationality === undefined) throw new BadRequestException('لا يوجد تغيير للحفظ');

    return this.prisma.$transaction(async (tx) => {
      const found = await tx.bookingPassenger.findUnique({ where: { id: passengerId }, select: { bookingId: true } });
      if (!found) throw new NotFoundException('المسافر غير موجود');
      await this.events.lock(tx, found.bookingId);
      const passenger = await tx.bookingPassenger.findUniqueOrThrow({
        where: { id: passengerId },
        select: { fullName: true, gender: true, nationality: true, cancelled: true, booking: { select: { status: true } } },
      });
      if (!HOUSED_STATUSES.includes(passenger.booking.status)) throw new ConflictException('هذا الحجز ملغى');
      if (passenger.cancelled) throw new BadRequestException('تذكرة هذا المسافر ملغاة');

      const gender = dto.gender === undefined ? passenger.gender : dto.gender;
      const next = nationality === undefined ? passenger.nationality : nationality;
      if (gender === passenger.gender && next === passenger.nationality) return { gender, nationality: next };

      await tx.bookingPassenger.update({ where: { id: passengerId }, data: { gender, nationality: next } });
      await tx.booking.update({ where: { id: found.bookingId }, data: { updatedAt: new Date() } });
      await this.events.record(tx, {
        bookingId: found.bookingId,
        action: 'PASSENGER_UPDATED',
        actorId: actor.userId,
        before: { fullName: passenger.fullName, gender: passenger.gender, nationality: passenger.nationality },
        after: { fullName: passenger.fullName, gender, nationality: next },
        ip,
      });
      return { gender, nationality: next };
    }, TX_OPTIONS);
  }

  /** The supervisor only gives a room number: the room's type comes from what the customer booked, and the shared capacity from the trip. */
  async assignRoomByCrew(actor: HotelActor, tripId: string, passengerId: string, dto: CrewAssignRoomDto, ip?: string) {
    if (actor.role !== 'ADMIN') {
      const assigned = await this.prisma.tripSupervisor.count({ where: { tripId, userId: actor.userId } });
      if (assigned === 0) throw new ForbiddenException('التسكين متاح لمشرف الرحلة فقط');
    }
    const trip = await this.prisma.trip.findUnique({ where: { id: tripId }, select: { id: true, departureTime: true, sharedRoomCapacity: true, ...CREW_WINDOW_SELECT } });
    if (!trip) throw new NotFoundException('Trip not found');
    if (actor.role !== 'ADMIN' && !crewWindow(trip).isTripOpen) throw new ConflictException('لم تُفتح هذه الرحلة لك بعد');

    return this.prisma.$transaction(async (tx) => {
      const passenger = await tx.bookingPassenger.findFirst({
        where: { id: passengerId, booking: { tripId } },
        select: {
          cancelled: true,
          booking: { select: { roomChoice: true, stayHotelId: true, stayNights: true, passengers: { where: { cancelled: false }, select: { id: true, hotelRoom: { select: { number: true } } } } } },
        },
      });
      if (!passenger) throw new NotFoundException('هذا المسافر ليس على هذه الرحلة');
      if (passenger.cancelled) throw new BadRequestException('تذكرة هذا المسافر ملغاة، فلا يمكن تسكينه');
      const { booking } = passenger;

      const roomType = booking.roomChoice ?? 'SHARED';
      if (dto.wholeBooking && roomType !== 'PRIVATE') throw new BadRequestException('تسكين الحجز كاملًا في غرفة واحدة متاح للغرف الخاصة فقط');

      const open = await tx.hotelBooking.findMany({ where: { tripId, status: 'CONFIRMED' }, select: { hotelId: true } });
      const hotelId = booking.stayHotelId ?? (open.length === 1 ? open[0].hotelId : null);
      if (!hotelId) throw new ConflictException('لم يُحدد فندق هذا المسافر، راجع الإدارة');
      // A branch can sell a stay before anyone opened that hotel on the trip. A cancelled stay is found here and refused, not reopened.
      const stay = (await tx.hotelBooking.findUnique({ where: { tripId_hotelId: { tripId, hotelId } } })) ?? (await this.rooms.openForTrip(tx, trip, hotelId, booking.stayNights ?? 1));

      const targets = dto.wholeBooking ? booking.passengers : booking.passengers.filter((p) => p.id === passengerId);
      if (targets.every((p) => p.hotelRoom?.number === dto.roomNumber)) throw new ConflictException(`مسكّن بالفعل في الغرفة ${dto.roomNumber}`);

      await this.assignInTx(
        tx,
        actor.userId,
        stay.id,
        {
          passengerIds: targets.map((p) => p.id),
          roomNumber: dto.roomNumber,
          roomType,
          keepRoomType: true,
          // A private room fits whoever the booking has; the shared limit is the trip's, and a room in use keeps its own.
          capacity: roomType === 'PRIVATE' ? booking.passengers.length : undefined,
          newRoomCapacity: trip.sharedRoomCapacity,
        },
        ip,
      );
      return { roomNumber: dto.roomNumber, roomType, passengers: targets.length };
    }, TX_OPTIONS);
  }

  /**
   * The bookings an employee reaches by `keys`: their branch's, or their cities' (branches and app sales) at «مدينته», plus a
   * marketer's own (no branch, served by every branch); every booking for an admin or cities.all; none without a branch.
   */
  private async bookingReach(actor: HotelActor, keys: readonly string[]): Promise<Prisma.BookingWhereInput> {
    const scope: PermissionScope = await loadScopeFor(this.prisma, actor, keys);
    if (scope.kind === 'ALL') return {};
    if (scope.kind === 'BRANCH' && !scope.branchId) return { id: { in: [] } };
    return { OR: [bookingWhere(scope), { branchId: null, marketerId: { not: null } }] };
  }

  /** Housing writes work on the trips of the employee's cities only (Trip.ownerCityId; 2026-12-13). */
  private async assertTripInReach(actor: HotelActor | null | undefined, tripId: string) {
    if (!actor) return;
    const trip = await this.prisma.trip.findUnique({ where: { id: tripId }, select: { ownerCityId: true } });
    if (!trip) throw new NotFoundException('Trip not found');
    if (!canReachTrip(await completeScopeUser(this.prisma, actor), trip)) throw new ForbiddenException('هذه الرحلة خارج نطاق مدينتك');
  }

  private async assertHotelBookingInReach(actor: HotelActor | null | undefined, hotelBookingId: string) {
    if (!actor) return;
    const stay = await this.prisma.hotelBooking.findUnique({ where: { id: hotelBookingId }, select: { tripId: true } });
    if (!stay) throw new NotFoundException('حجز الفندق غير موجود');
    await this.assertTripInReach(actor, stay.tripId);
  }

  /**
   * Travellers placed, moved or edited must belong to bookings in reach of hotels.book / hotels.view (the employee's
   * branch's, their cities' at «مدينته», a marketer's own), as the rooming list shows them.
   */
  private async assertPassengersInReach(actor: HotelActor | null | undefined, passengerIds: readonly string[]) {
    const ids = [...new Set(passengerIds)];
    if (!actor || ids.length === 0) return;
    const reach = await this.bookingReach(actor, ['hotels.book', 'hotels.view']);
    if (Object.keys(reach).length === 0) return;
    const found = await this.prisma.bookingPassenger.count({ where: { id: { in: ids }, booking: reach } });
    if (found !== ids.length) throw new ForbiddenException('أحد المسافرين من حجز خارج نطاق فرعك');
  }

  /**
   * Customer bookings that bought a stay (نقل + سكن) on a trip still open, with travellers not yet in a room: the cashier's
   * «تنتظر غرفة» list, across trips. Each is housed with assignBookingRoom.
   */
  async waitingRooms(actor: { userId: string; permissions: string[] }) {
    // As in the bookings list (permission-scope.util): their branch's bookings, or their cities' when hotels.book /
    // hotels.view is «مدينته»; every booking for an admin or cities.all.
    const reach = await loadScopeFor(this.prisma, actor, ['hotels.book', 'hotels.view']);
    if (reach.kind === 'BRANCH' && !reach.branchId) return [];
    const scope: Prisma.BookingWhereInput = reach.kind === 'ALL' ? {} : { AND: [bookingWhere(reach)] };
    const rows = await this.prisma.booking.findMany({
      where: {
        ...scope,
        status: { in: HOUSED_STATUSES },
        OR: [{ stayHotelId: { not: null } }, { serviceType: { in: ['WITH_HOTEL', 'WITH_HOTEL_VISITS'] } }],
        trip: { tripStatus: { notIn: ['COMPLETED', 'CANCELLED'] }, departureTime: { gte: new Date(Date.now() - 14 * DAY_MS) } },
        passengers: { some: { cancelled: false, hotelRoomId: null } },
      },
      orderBy: [{ trip: { departureTime: 'asc' } }, { createdAt: 'asc' }],
      take: 200,
      select: {
        id: true,
        bookingReference: true,
        roomChoice: true,
        stayNights: true,
        stayCheckIn: true,
        stayCheckOut: true,
        stayHotel: { select: { id: true, name: true, city: true } },
        user: { select: { name: true, phone: true } },
        trip: { select: { id: true, tripCode: true, origin: true, destination: true, departureTime: true } },
        passengers: {
          where: { cancelled: false },
          orderBy: { position: 'asc' },
          select: { id: true, fullName: true, seatNumber: true, gender: true, hotelRoom: { select: { number: true, type: true } } },
        },
      },
    });
    return rows.map((row) => ({
      id: row.id,
      bookingReference: row.bookingReference,
      roomChoice: row.roomChoice,
      stayNights: row.stayNights,
      stayCheckIn: row.stayCheckIn,
      stayCheckOut: row.stayCheckOut,
      stayHotel: row.stayHotel,
      customer: row.user,
      trip: row.trip,
      waiting: row.passengers.filter((p) => !p.hotelRoom).length,
      passengers: row.passengers.map((p) => ({ id: p.id, fullName: p.fullName, seatNumber: p.seatNumber, gender: p.gender, room: p.hotelRoom })),
    }));
  }

  /** Booking-table shortcut: works out the trip and passengers, and opens the hotel booking if needed. */
  async assignBookingRoom(actor: HotelActor, dto: AssignBookingRoomDto, ip?: string) {
    const reach = await this.bookingReach(actor, ['hotels.book', 'hotels.view']);
    if (Object.keys(reach).length > 0 && !(await this.prisma.booking.count({ where: { AND: [{ id: dto.bookingId }, reach] } }))) {
      throw new ForbiddenException('هذا الحجز خارج نطاق فرعك');
    }
    await this.prisma.$transaction(async (tx) => {
      const booking = await tx.booking.findUnique({
        where: { id: dto.bookingId },
        select: {
          tripId: true,
          status: true,
          passengers: { select: { id: true, cancelled: true } },
          trip: { select: { bookingType: true, tripStatus: true, departureTime: true, accommodations: { select: { nights: true } } } },
        },
      });
      if (!booking) throw new NotFoundException('Booking not found');
      await this.assertTripOpen(tx, booking.tripId, booking.trip);

      const owned = booking.passengers.map((p) => p.id);
      // The whole booking means everyone still travelling: a cancelled ticket holds no bed.
      const passengerIds = dto.passengerIds?.length ? dto.passengerIds : booking.passengers.filter((p) => !p.cancelled).map((p) => p.id);
      if (passengerIds.some((id) => !owned.includes(id))) throw new BadRequestException('أحد المسافرين لا يتبع هذا الحجز');

      const hotel = await tx.hotel.findUnique({ where: { id: dto.hotelId } });
      if (!hotel) throw new NotFoundException('الفندق غير موجود');
      if (!hotel.isActive) throw new ConflictException('هذا الفندق غير متاح للحجز');

      let hotelBooking = await tx.hotelBooking.findUnique({ where: { tripId_hotelId: { tripId: booking.tripId, hotelId: dto.hotelId } } });
      if (!hotelBooking) {
        const checkIn = toDate(riyadhDate(booking.trip.departureTime));
        const nights = booking.trip.accommodations[0]?.nights ?? 1;
        hotelBooking = await tx.hotelBooking.create({
          data: {
            tripId: booking.tripId,
            hotelId: dto.hotelId,
            checkIn,
            checkOut: new Date(checkIn.getTime() + nights * DAY_MS),
            nightlyRate: hotel.nightlyRate,
            privateNightlyRate: hotel.privateNightlyRate,
            earlyCheckInRate: hotel.earlyCheckInRate,
            rateUnit: hotel.rateUnit,
            createdById: actor.userId,
          },
        });
      }
      // A private room is the whole booking's: unless the employee sets a size it fits everyone on the booking,
      // so the rest of the family can join it later instead of each getting a room of their own.
      const capacity = dto.roomType === 'PRIVATE' ? dto.capacity ?? owned.length : dto.capacity;
      await this.assignInTx(tx, actor.userId, hotelBooking.id, { ...dto, capacity, passengerIds }, ip);
    }, TX_OPTIONS);
    return { success: true };
  }

  async unassign(actor: HotelActor, passengerId: string, ip?: string) {
    await this.assertPassengersInReach(actor, [passengerId]);
    await this.prisma.$transaction(async (tx) => {
      const found = await tx.bookingPassenger.findUnique({ where: { id: passengerId }, select: { bookingId: true } });
      if (!found) throw new NotFoundException('المسافر غير موجود');
      await this.events.lock(tx, found.bookingId);
      const passenger = await tx.bookingPassenger.findUniqueOrThrow({
        where: { id: passengerId },
        include: {
          hotelRoom: { select: { id: true, number: true, hotelBooking: { select: { hotel: { select: { name: true } } } } } },
          booking: { select: { trip: { select: { tripStatus: true } } } },
        },
      });
      if (!passenger.hotelRoom) throw new ConflictException('هذا المسافر ليس له غرفة');
      // A finished trip's rooms are what the hotel billed, so they stay as they were.
      if (['COMPLETED', 'CANCELLED'].includes(passenger.booking.trip.tripStatus)) {
        throw new ConflictException('لا يمكن تعديل سكن رحلة منتهية أو ملغاة');
      }

      await tx.bookingPassenger.update({ where: { id: passengerId }, data: { hotelRoomId: null, roomNote: null } });
      await tx.booking.update({ where: { id: passenger.bookingId }, data: { updatedAt: new Date() } });
      await this.events.record(tx, {
        bookingId: passenger.bookingId,
        action: 'ROOM_UNASSIGNED',
        actorId: actor.userId,
        before: { passenger: passenger.fullName, hotel: passenger.hotelRoom.hotelBooking.hotel.name, room: passenger.hotelRoom.number },
        ip,
      });
      await this.notifications.toBookingOwners(tx, 'ROOM_UNASSIGNED', [passenger.bookingId], {
        passengerName: passenger.fullName,
        hotelName: passenger.hotelRoom.hotelBooking.hotel.name,
        roomNumber: passenger.hotelRoom.number,
      });
      await this.removeEmptyRooms(tx, [passenger.hotelRoom.id]);
    }, TX_OPTIONS);
    return { success: true };
  }

  async cancelBooking(actor: HotelActor, id: string, reason: string, ip?: string) {
    await this.assertHotelBookingInReach(actor, id);
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "HotelBooking" WHERE "id" = ${id} FOR UPDATE`;
      const hotelBooking = await tx.hotelBooking.findUnique({
        where: { id },
        include: {
          hotel: { select: { name: true } },
          rooms: { include: { occupants: { select: { id: true, fullName: true, bookingId: true } } } },
          trip: { select: { tripStatus: true, departureTime: true } },
        },
      });
      if (!hotelBooking) throw new NotFoundException('حجز الفندق غير موجود');
      if (hotelBooking.status === 'CANCELLED') throw new ConflictException('حجز الفندق ملغى مسبقًا');
      // Once the trip has left, the stay is being used or was used, and its cost is what the hotel will bill.
      if (hotelBooking.trip.tripStatus === 'COMPLETED' || hotelBooking.trip.departureTime <= new Date()) {
        throw new ConflictException('لا يمكن إلغاء سكن رحلة انطلقت أو اكتملت');
      }

      const occupants = hotelBooking.rooms.flatMap((room) => room.occupants.map((o) => ({ ...o, room: room.number })));
      for (const bookingId of [...new Set(occupants.map((o) => o.bookingId))].sort()) {
        await this.events.lock(tx, bookingId);
        await tx.booking.update({ where: { id: bookingId }, data: { updatedAt: new Date() } });
      }
      for (const occupant of occupants) {
        await tx.bookingPassenger.update({ where: { id: occupant.id }, data: { hotelRoomId: null, roomNote: null } });
        await this.events.record(tx, {
          bookingId: occupant.bookingId,
          action: 'ROOM_UNASSIGNED',
          actorId: actor.userId,
          reason,
          before: { passenger: occupant.fullName, hotel: hotelBooking.hotel.name, room: occupant.room },
          ip,
        });
        await this.notifications.toBookingOwners(tx, 'ROOM_UNASSIGNED', [occupant.bookingId], { passengerName: occupant.fullName, hotelName: hotelBooking.hotel.name, roomNumber: occupant.room });
      }
      await tx.hotelRoom.deleteMany({ where: { hotelBookingId: id } });
      await tx.hotelBooking.update({ where: { id }, data: { status: 'CANCELLED', cancelReason: reason } });
    }, TX_OPTIONS);
    return { success: true };
  }
}

