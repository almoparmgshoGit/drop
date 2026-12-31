import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BookingCategory, CollectionMethod, Gender, Prisma } from '@prisma/client';
import { AppSettingsService, isPanelDepartedOpen } from '../../common/services/app-settings.service';
import { BookingEventsService } from '../../common/services/booking-events.service';
import { InvoiceLedgerService } from '../../common/services/invoice-ledger.service';
import { NotificationsService } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { nextBookingNumber } from '../../common/utils/booking-number.util';
import { seatPricing } from '../../common/utils/dynamic-pricing.util';
import { pricedForRoute } from '../../common/utils/route.util';

/** A leg's trip priced for the booking's own boarding city → destination on a multi-city route; otherwise the trip as it is. */
const routedTrip = <T extends { trip: Parameters<typeof pricedForRoute>[0]; boardingCity: string | null; dropOffCity: string | null }>(leg: T): T['trip'] =>
  pricedForRoute(leg.trip, leg.boardingCity, leg.dropOffCity);
import { hotelHousingTerms, housingCharge, HousingTerms, privateRoomsNeeded } from '../../common/utils/housing-price.util';
import { vatInside } from '../../common/utils/invoice.util';
import { lockTripsWithLinked, ridesBack, takeLinkedPlaces, takeLinkedSeats, takeTripCapacity } from '../../common/utils/linked-seats.util';
import { birthDateOf } from '../../common/utils/identity.util';
import { assertIdsFreeOnTrips } from '../../common/utils/passenger-ids.util';
import { halalas, PAID_PAYMENT_STATUSES } from '../../common/utils/payment.util';
import { recordIntercityDue } from '../../common/utils/intercity.util';
import { normalizeSaudiPhone } from '../../common/utils/phone.util';
import { assertCategoryMatchesGenders } from '../../common/utils/singles-seats.util';
import { signTicketToken } from '../../common/utils/ticket-token.util';
import { isLinkedReturn } from '../../common/utils/linked-return.util';
import { shareWhole, splitRoundOverLegs, spreadWhole } from '../../common/utils/money-split.util';
import { BookingsService, holdAvailableTo, randomCode, toSar } from '../bookings/bookings.service';
import { CashActor, CashService } from '../cash/cash.service';
import { CollectionsService } from '../cash/collections.service';
import { AddPassengersDto, AddPassengersQuoteDto } from './booking-additions.dto';
import { BranchBookingsService } from './branch-bookings.service';

type Db = Prisma.TransactionClient;

const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };

const LEG_INCLUDE = {
  trip: { include: { hotelBookings: { select: { hotelId: true } }, accommodations: { select: { nights: true } }, reverseOf: { select: { financeClosedAt: true } }, routePrices: true } },
  passengers: { select: { id: true, gender: true, position: true, cancelled: true } },
  payment: true,
} satisfies Prisma.BookingInclude;

type LegBooking = Prisma.BookingGetPayload<{ include: typeof LEG_INCLUDE }>;

/** One booking the added travellers land on: a leg of the booking itself, or a leg of a new booking for those past its limit. */
interface Part {
  leg: LegBooking;
  /** Null for the booking itself; the index of the new booking otherwise. */
  newBooking: number | null;
  persons: number;
  transport: number;
  housing: number;
  /** A booking with a private room may need another one for the added travellers. */
  privateRooms: number;
  listTotal: number;
  total: number;
  vat: number;
}

interface Plan {
  legs: LegBooking[];
  /** How many go onto the booking itself; the rest go to new bookings of at most `chunk` travellers each. */
  here: number;
  chunks: number[];
  parts: Part[];
  listTotal: number;
  total: number;
  vatRate: number;
}

/**
 * Adds travellers to a booking already made, from its page in the panel. They join the booking itself up to its trip's limit
 * of travellers per booking, with a seat each on every trip of it; whoever is past the limit gets a new booking for the same
 * customer on the same trips. The added price is charged at today's seat and housing prices and goes on a debit note, as the
 * invoice never changes. It is collected now or left due; a booking already paid in full has its addition collected now,
 * since what was paid online has no collection to stand beside a new amount due.
 */
@Injectable()
export class BookingAdditionsService {
  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
    private cash: CashService,
    private collections: CollectionsService,
    private events: BookingEventsService,
    private invoices: InvoiceLedgerService,
    private notifications: NotificationsService,
    private bookings: BookingsService,
    private branchBookings: BranchBookingsService,
    private appSettings: AppSettingsService,
  ) {}

  async quote(bookingId: string, dto: AddPassengersQuoteDto) {
    const plan = await this.plan(this.prisma, bookingId, dto.count, dto.finalTotal);
    const existing = plan.parts.filter((part) => part.newBooking === null);
    const fresh = plan.parts.filter((part) => part.newBooking !== null);
    const paidInFull = existing.filter((part) => isPaid(part.leg) && part.total > 0);
    return {
      count: dto.count,
      here: plan.here,
      overflow: plan.chunks.reduce((sum, n) => sum + n, 0),
      newBookings: plan.chunks.length,
      legs: plan.legs.map((leg) => ({
        bookingId: leg.id,
        reference: leg.bookingReference,
        leg: leg.leg,
        tripId: leg.tripId,
        tripCode: leg.trip.tripCode,
        maxPerBooking: leg.trip.maxSeatsPerBooking,
        travellers: active(leg).length,
        unitPrice: toSar(seatPricing(routedTrip(leg)).price),
      })),
      parts: plan.parts.map((part) => ({
        bookingId: part.newBooking === null ? part.leg.id : null,
        newBooking: part.newBooking,
        tripCode: part.leg.trip.tripCode,
        persons: part.persons,
        transport: toSar(part.transport),
        housing: toSar(part.housing),
        listTotal: toSar(part.listTotal),
        total: toSar(part.total),
      })),
      roomChoice: plan.legs.find((leg) => leg.roomChoice)?.roomChoice ?? null,
      listTotal: toSar(plan.listTotal),
      total: toSar(plan.total),
      vatRate: plan.vatRate,
      vat: toSar(plan.parts.reduce((sum, part) => sum + part.vat, 0)),
      addedToBooking: toSar(existing.reduce((sum, part) => sum + part.total, 0)),
      newBookingsTotal: toSar(fresh.reduce((sum, part) => sum + part.total, 0)),
      /** What must be taken now: the booking was paid in full, so its addition cannot be left due. */
      mustCollect: toSar(paidInFull.reduce((sum, part) => sum + part.total, 0)),
      bookingPaidInFull: existing.some((part) => isPaid(part.leg)),
    };
  }

  async add(actor: CashActor, bookingId: string, dto: AddPassengersDto) {
    const payments = dto.payments ?? [];
    if (payments.length > 0 && !actor.permissions.includes('collections.collect')) {
      throw new ForbiddenException('ليست لديك صلاحية تحصيل الدفعات، أضف المسافرين دون دفع');
    }
    if (new Set(payments.map((payment) => payment.method)).size !== payments.length) throw new BadRequestException('طريقة الدفع مكررة');

    const count = dto.passengers.length;
    // Read once outside the transaction to know whether a branch is needed; the plan is made again under the locks.
    const draft = await this.plan(this.prisma, bookingId, count, dto.finalTotal);
    const takesCash = payments.some((payment) => payment.method === 'CASH');
    const needsBranch = takesCash || draft.chunks.length > 0;
    const branchId = needsBranch ? (dto.branchId || !draft.legs[0].branchId ? await this.branchBookings.sellingBranch(actor, dto.branchId) : draft.legs[0].branchId) : null;
    if (takesCash) await this.cash.assertBranchAccess(actor, branchId!);

    const phoneOf = (phone?: string) => (phone?.trim() ? normalizeSaudiPhone(phone) : null);
    const passengers = dto.passengers.map((passenger) => ({
      fullName: passenger.fullName,
      nationalId: passenger.nationalId || null,
      gender: passenger.gender ?? null,
      nationality: passenger.nationality ?? null,
      birthDate: birthDateOf(passenger.birthDate),
      phone: phoneOf(passenger.phone),
    }));
    const seatsByBooking = new Map((dto.seats ?? []).map((row) => [row.bookingId, row.seats.map((seat) => (seat ? String(parseInt(seat, 10)) : ''))]));
    for (const [id, seats] of seatsByBooking) {
      if (!draft.legs.some((leg) => leg.id === id)) throw new BadRequestException('المقاعد المرسلة لا تخص هذا الحجز');
      if (seats.length !== count) throw new BadRequestException('عدد المقاعد لا يطابق عدد المسافرين');
    }
    const ticketSecret = this.config.getOrThrow<string>('TICKET_SIGNING_SECRET');
    const priceReason = dto.priceReason?.trim() || null;
    const reason = dto.reason?.trim() || undefined;

    const created = await this.prisma.$transaction(async (tx) => {
      // Branch first, then trips, then bookings: the order every drawer and seat write keeps, so none of them can deadlock.
      const drawer = takesCash ? await this.cash.openDrawer(tx, branchId!, actor) : null;
      // The city that sold the new bookings: the branch's; with no branch, the trip's own city.
      const sellingCity = branchId ? (await tx.branch.findUnique({ where: { id: branchId }, select: { cityId: true } }))?.cityId ?? null : null;
      await lockTripsWithLinked(tx, draft.legs.map((leg) => leg.tripId));
      for (const leg of draft.legs) await this.events.lock(tx, leg.id);

      const main = await tx.booking.findUnique({ where: { id: bookingId }, select: { updatedAt: true } });
      if (!main) throw new NotFoundException('Booking not found');
      if (main.updatedAt.getTime() !== new Date(dto.expectedUpdatedAt).getTime()) {
        throw new ConflictException('عُدّل هذا الحجز للتو من مستخدم آخر. أعد تحميل الصفحة وراجع البيانات ثم حاول مجددًا');
      }
      const plan = await this.plan(tx, bookingId, count, dto.finalTotal);
      const changed = plan.total !== plan.listTotal;
      if (changed && !actor.permissions.includes('bookings.price_override')) throw new ForbiddenException('ليست لديك صلاحية تعديل السعر');
      if (changed && !priceReason) throw new BadRequestException('اكتب سبب تعديل السعر');
      const paying = payments.reduce((sum, payment) => sum + halalas(payment.amount), 0);
      if (paying > plan.total) throw new BadRequestException(`مجموع الدفعات أكبر من قيمة المسافرين المضافين (${toSar(plan.total)} ر.س)`);
      const mustCollect = plan.parts.filter((part) => part.newBooking === null && isPaid(part.leg)).reduce((sum, part) => sum + part.total, 0);
      if (paying < mustCollect) {
        throw new BadRequestException(`الحجز مدفوع بالكامل، فحصّل قيمة المسافرين المضافين إليه الآن (${toSar(mustCollect)} ر.س)`);
      }

      // One ID is on a trip once, among the added travellers and everyone already aboard.
      await assertIdsFreeOnTrips(tx, plan.legs.map((leg) => leg.tripId), passengers.map((passenger) => passenger.nationalId));
      const category = plan.legs[0].category;
      // A woman added to an individuals booking would sit in the singles section; it has to be made a family booking first.
      assertCategoryMatchesGenders(category, [...active(plan.legs[0]).map((p) => p.gender), ...passengers.slice(0, plan.here).map((p) => p.gender)]);

      const now = new Date();
      const available = holdAvailableTo(actor.userId, now);
      const hasOtherLeg = plan.legs.length > 1;
      const touched: { id: string; total: number; paid: boolean }[] = [];
      const fresh: { id: string; total: number }[] = [];

      // Seats, places and travellers on the trips; `from` is where this group starts in the list of added travellers.
      const seatOnTrip = async (leg: LegBooking, from: number, persons: number, genders: (Gender | null)[], journeySeats: Map<string, string[]>, groupCategory: BookingCategory) => {
        const seats = (seatsByBooking.get(leg.id) ?? []).slice(from, from + persons).map((seat) => seat || null);
        while (seats.length < persons) seats.push(null);
        const picked = seats.filter((seat): seat is string => !!seat);
        await this.bookings.assertSeatRules(leg.trip, picked, groupCategory, genders, true);
        // Travellers join a booking that already has someone on it, so none of them travels alone.
        await this.bookings.assertSoloWomanRule(tx, leg.trip, seats.map((seat, i) => ({ seat, gender: genders[i] ?? null })), persons + 1);
        if (picked.length > 0) {
          const claimed = await tx.seat.updateMany({ where: { tripId: leg.tripId, seatNumber: { in: picked }, ...available }, data: { isBooked: true, heldByUserId: null, heldUntil: null } });
          if (claimed.count !== picked.length) throw new ConflictException(`بعض المقاعد المختارة في الرحلة ${leg.trip.tripCode} لم تعد متاحة، اختر غيرها`);
        }
        // Every traveller takes a place on the bus, seated or not, so the trip cannot be sold past its capacity.
        await takeTripCapacity(tx, leg.tripId, leg.trip.tripCode, persons);
        const comesBack = ridesBack(leg.kind);
        if (picked.length > 0) await takeLinkedSeats(tx, leg.tripId, picked, available, { returnsOnOtherLeg: hasOtherLeg, ridesBack: comesBack, journeySeats });
        journeySeats.set(leg.tripId, picked);
        await takeLinkedPlaces(tx, leg.tripId, persons - picked.length, { hasOtherLeg, ridesBack: comesBack });
        return seats;
      };
      const issueTickets = async (booking: { id: string; tripId: string }, rows: { id: string; seatNumber: string | null }[]) => {
        for (const row of rows) {
          const ticketNumber = `TKT-${randomCode(10)}`;
          await tx.ticket.create({
            data: { bookingId: booking.id, passengerId: row.id, ticketNumber, signedToken: signTicketToken({ ticketNumber, tripId: booking.tripId, seat: row.seatNumber }, ticketSecret) },
          });
        }
      };

      // ---- onto the booking itself
      if (plan.here > 0) {
        const journeySeats = new Map<string, string[]>();
        const joining = passengers.slice(0, plan.here);
        for (const part of plan.parts.filter((row) => row.newBooking === null)) {
          const leg = part.leg;
          const seats = await seatOnTrip(leg, 0, plan.here, [...active(leg).map((p) => p.gender), ...joining.map((p) => p.gender)], journeySeats, category);
          const nextPosition = leg.passengers.reduce((max, p) => Math.max(max, p.position), -1) + 1;
          const rows = [];
          for (const [index, passenger] of joining.entries()) {
            rows.push(await tx.bookingPassenger.create({ data: { ...passenger, bookingId: leg.id, position: nextPosition + index, seatNumber: seats[index] }, select: { id: true, seatNumber: true, fullName: true } }));
          }
          await issueTickets(leg, rows);

          const adjusted = part.total - part.listTotal;
          await tx.booking.update({
            where: { id: leg.id },
            data: {
              subtotal: { increment: toSar(part.listTotal) },
              totalPrice: { increment: toSar(part.total) },
              vatAmount: { increment: toSar(part.vat) },
              housingAmount: { increment: toSar(part.housing) },
              privateRooms: part.privateRooms,
              ...(adjusted !== 0 && {
                priceAdjustment: { increment: toSar(adjusted) },
                priceAdjustmentReason: priceReason,
                priceAdjustedById: actor.userId,
                priceAdjustedByName: actor.name ?? null,
              }),
            },
          });
          if (part.total > 0) {
            if (leg.payment) await tx.payment.update({ where: { bookingId: leg.id }, data: { amount: { increment: toSar(part.total) } } });
            else await tx.payment.create({ data: { bookingId: leg.id, amount: toSar(part.total), currency: 'SAR', status: 'PENDING', method: null } });
            // The invoice stays as issued; what the booking grew by is a debit note against it.
            await this.invoices.debit(tx, { bookingId: leg.id, amount: part.total, vat: part.vat, reason: `إضافة ${plan.here} مسافر إلى الحجز`, actorId: actor.userId });
          }
          await this.events.record(tx, {
            bookingId: leg.id,
            action: 'PASSENGERS_ADDED',
            actorId: actor.userId,
            reason,
            before: { travellers: active(leg).length, total: Number(leg.totalPrice) },
            after: {
              passengers: rows.map((row) => ({ name: row.fullName, seat: row.seatNumber })),
              travellers: active(leg).length + plan.here,
              amount: toSar(part.total),
              ...(adjusted !== 0 && { listAmount: toSar(part.listTotal), priceReason }),
              total: toSar(halalas(leg.totalPrice) + part.total),
            },
          });
          await this.notifications.toBookingOwners(tx, 'PASSENGERS_ADDED', [leg.id], { passengerName: joining.map((p) => p.fullName).join('، ') });
          touched.push({ id: leg.id, total: part.total, paid: isPaid(leg) });
        }
      }

      // ---- past the limit: a new booking for the same customer on the same trips, one per chunk
      let from = plan.here;
      for (const [chunkIndex, persons] of plan.chunks.entries()) {
        const group = passengers.slice(from, from + persons);
        const genders = group.map((p) => p.gender);
        assertCategoryMatchesGenders(category, genders);
        const groupReference = `GRP-${randomCode(10)}`;
        const journeySeats = new Map<string, string[]>();
        for (const part of plan.parts.filter((row) => row.newBooking === chunkIndex)) {
          const leg = part.leg;
          if (persons > leg.trip.maxSeatsPerBooking) throw new BadRequestException(`الحد الأقصى ${leg.trip.maxSeatsPerBooking} مقاعد في الحجز الواحد`);
          const seats = await seatOnTrip(leg, from, persons, genders, journeySeats, category);
          const bookingReference = await nextBookingNumber(this.prisma);
          const adjusted = part.total !== part.listTotal;
          const booking = await tx.booking.create({
            data: {
              bookingReference,
              groupReference,
              userId: leg.userId,
              tripId: leg.tripId,
              status: 'CONFIRMED',
              source: 'BRANCH',
              branchId,
              sellingCityId: sellingCity ?? leg.trip.ownerCityId,
              ...(drawer && { cashierSessionId: drawer.id }),
              category,
              kind: leg.kind,
              leg: leg.leg,
              serviceType: leg.serviceType,
              createdById: actor.userId,
              createdByName: actor.name ?? null,
              ...(leg.roomChoice && {
                roomChoice: leg.roomChoice,
                privateRooms: part.privateRooms,
                stayHotelId: leg.stayHotelId,
                stayCheckIn: leg.stayCheckIn,
                stayCheckOut: leg.stayCheckOut,
                stayNights: leg.stayNights,
              }),
              housingAmount: toSar(part.housing),
              subtotal: toSar(part.listTotal),
              discountAmount: 0,
              vatAmount: toSar(part.vat),
              totalPrice: toSar(part.total),
              boardingCity: leg.boardingCity,
              dropOffCity: leg.dropOffCity,
              seatPrice: toSar(seatPricing(routedTrip(leg)).price),
              seatBasePrice: toSar(seatPricing(routedTrip(leg)).base),
              ...(adjusted && {
                priceAdjustment: toSar(part.total - part.listTotal),
                priceAdjustmentReason: priceReason,
                priceAdjustedById: actor.userId,
                priceAdjustedByName: actor.name ?? null,
              }),
              boardingPointId: leg.boardingPointId,
              boardingPointName: leg.boardingPointName,
              boardingPointTime: leg.boardingPointTime,
              passengers: { create: group.map((passenger, position) => ({ ...passenger, position, seatNumber: seats[position] })) },
              payment: { create: { amount: toSar(part.total), currency: 'SAR', status: part.total === 0 ? 'COMPLETED' : 'PENDING', method: null } },
            },
            include: { passengers: { select: { id: true, seatNumber: true } } },
          });
          await issueTickets(booking, booking.passengers);
          await this.events.record(tx, {
            bookingId: booking.id,
            action: 'BRANCH_BOOKING_CREATED',
            actorId: actor.userId,
            reason,
            after: { kind: leg.kind, category, branchId, total: toSar(part.total), seats: seats.filter(Boolean), addedFrom: leg.bookingReference },
          });
          if (adjusted) {
            await this.events.record(tx, {
              bookingId: booking.id,
              action: 'PRICE_OVERRIDDEN',
              actorId: actor.userId,
              reason: priceReason ?? undefined,
              before: { total: toSar(part.listTotal) },
              after: { total: toSar(part.total) },
            });
          }
          // The booking they were added from says where the rest went.
          await this.events.record(tx, {
            bookingId: leg.id,
            action: 'NOTE',
            actorId: actor.userId,
            reason: `أُضيف ${persons} مسافر في حجز جديد ${bookingReference} لتجاوز الحد الأقصى لعدد المسافرين في الحجز`,
          });
          fresh.push({ id: booking.id, total: part.total });
        }
        from += persons;
      }

      // ---- payments: a booking paid in full first, as its addition cannot be left due, then the booking, then the new ones.
      const order = [...touched.filter((row) => row.paid), ...touched.filter((row) => !row.paid), ...fresh.map((row) => ({ ...row, paid: false }))];
      const left = order.map((row) => row.total);
      for (const payment of payments) {
        let amount = halalas(payment.amount);
        for (const [index, row] of order.entries()) {
          const share = Math.min(amount, left[index]);
          if (share === 0) continue;
          await this.collect(tx, actor, branchId, row.id, payment.method, share, payment.reference);
          left[index] -= share;
          amount -= share;
        }
      }

      // What a city owes another for its trip, after the money added here (deltas on the old bookings, new rows on the new).
      for (const row of [...touched, ...fresh]) await recordIntercityDue(tx, row.id, 'إضافة مسافرين');
      await this.notifications.toBookingOwners(tx, 'BOOKING_CONFIRMED', fresh.map((row) => row.id));
      if (branchId) for (const row of fresh) await this.notifications.toBranchStaffAboutBooking(tx, 'STAFF_NEW_BOOKING', branchId, row.id, { exceptUserId: actor.userId });
      // Last, so a failure earlier does not burn an invoice number.
      for (const row of fresh) await this.invoices.ensure(tx, row.id);
      return { ids: fresh.map((row) => row.id), here: plan.here };
    }, TX_OPTIONS);

    const newBookings = await this.prisma.booking.findMany({ where: { id: { in: created.ids } }, select: { id: true, bookingReference: true, trip: { select: { tripCode: true } } } });
    return { added: created.here, newBookings: newBookings.map((row) => ({ id: row.id, reference: row.bookingReference, tripCode: row.trip.tripCode })) };
  }

  /**
   * Takes a payment for what was added. A booking paid in full was marked paid without a collection for what came online,
   * so it is opened only while this collection is recorded and then marked paid again, as everything it owes is now in.
   */
  private async collect(tx: Db, actor: CashActor, branchId: string | null, bookingId: string, method: CollectionMethod, amount: number, reference?: string) {
    const before = await tx.payment.findUnique({ where: { bookingId } });
    const wasPaid = !!before && PAID_PAYMENT_STATUSES.includes(before.status);
    if (wasPaid) await tx.payment.update({ where: { bookingId }, data: { status: 'PENDING' } });
    await this.collections.collectInTx(tx, actor, { bookingId, method, amount: toSar(amount), branchId: branchId ?? undefined, reference, quiet: true });
    if (wasPaid) {
      const after = await tx.payment.findUniqueOrThrow({ where: { bookingId } });
      await tx.payment.update({ where: { bookingId }, data: { status: before.status, method: before.method && before.method !== after.method ? 'mixed' : after.method } });
    }
  }

  // ---------------------------------------------------------------- the plan and its price

  private async plan(db: Db, bookingId: string, count: number, finalTotal?: number): Promise<Plan> {
    const booking = await db.booking.findUnique({ where: { id: bookingId }, include: LEG_INCLUDE });
    if (!booking) throw new NotFoundException('Booking not found');
    // The other trip of the same journey (out and back sold as two bookings) gets the travellers too.
    const others = booking.groupReference
      ? await db.booking.findMany({ where: { groupReference: booking.groupReference, id: { not: booking.id }, tripId: { not: booking.tripId }, status: { not: 'CANCELLED' } }, include: LEG_INCLUDE })
      : [];
    const legs = [booking, ...others].sort((a, b) => a.trip.departureTime.getTime() - b.trip.departureTime.getTime());
    const { afterDeparture } = await this.appSettings.panelSales();
    for (const leg of legs) this.assertOpen(leg, afterDeparture);

    const rooms = legs.map((leg) => Math.max(0, leg.trip.maxSeatsPerBooking - active(leg).length));
    const here = Math.min(count, ...rooms);
    const chunk = Math.max(1, Math.min(...legs.map((leg) => leg.trip.maxSeatsPerBooking)));
    const chunks: number[] = [];
    for (let rest = count - here; rest > 0; rest -= chunk) chunks.push(Math.min(chunk, rest));

    // A round journey on the linked return costs the outbound's seat price once, shared by its two tickets; a return chosen on
    // another trip is its own ticket at its own price. The same rules as a new sale.
    const units = legs.map((leg) => seatPricing(routedTrip(leg)).price);
    const out = legs.find((leg) => leg.leg === 'OUTBOUND');
    const back = legs.find((leg) => leg.leg === 'RETURN');
    const linked = legs.length === 2 && !!out && !!back && (await isLinkedReturn(db, out.trip, back.trip));
    const transportFor = (persons: number) =>
      linked ? splitRoundOverLegs(units[legs.indexOf(out!)], persons, legs) : units.map((unit) => unit * persons);
    const housing = await Promise.all(legs.map((leg) => this.housingTerms(db, leg, legs)));

    const parts: Omit<Part, 'total' | 'vat'>[] = [];
    if (here > 0) {
      const transport = transportFor(here);
      legs.forEach((leg, index) => {
        const stay = housing[index];
        let amount = 0;
        let privateRooms = leg.privateRooms;
        if (stay && leg.roomChoice === 'SHARED') amount = housingCharge(stay.terms, 'SHARED', here, stay.nights);
        if (stay && leg.roomChoice === 'PRIVATE') {
          // The private room is the booking's; only a room more, once the travellers outgrow what it holds, adds to the price.
          privateRooms = Math.max(leg.privateRooms, privateRoomsNeeded(stay.terms.privateRoomCapacity, active(leg).length + here));
          const more = privateRooms - leg.privateRooms;
          amount = more > 0 ? housingCharge(stay.terms, 'PRIVATE', here, stay.nights, more) : 0;
        }
        parts.push({ leg, newBooking: null, persons: here, transport: transport[index], housing: amount, privateRooms, listTotal: transport[index] + amount });
      });
    }
    chunks.forEach((persons, chunkIndex) => {
      const transport = transportFor(persons);
      legs.forEach((leg, index) => {
        const stay = housing[index];
        const privateRooms = stay && leg.roomChoice === 'PRIVATE' ? privateRoomsNeeded(stay.terms.privateRoomCapacity, persons) : 1;
        const amount = stay && leg.roomChoice ? housingCharge(stay.terms, leg.roomChoice, persons, stay.nights, privateRooms) : 0;
        parts.push({ leg, newBooking: chunkIndex, persons, transport: transport[index], housing: amount, privateRooms, listTotal: transport[index] + amount });
      });
    });

    const listTotal = parts.reduce((sum, part) => sum + part.listTotal, 0);
    const total = finalTotal === undefined ? listTotal : halalas(finalTotal);
    const totals = total === listTotal ? parts.map((part) => part.listTotal) : spreadWhole(total, parts.map((part) => part.listTotal));
    const vatRate = await this.invoices.vatRate(db);
    return {
      legs,
      here,
      chunks,
      parts: parts.map((part, index) => ({ ...part, total: totals[index], vat: vatInside(totals[index], vatRate) })),
      listTotal,
      total,
      vatRate,
    };
  }

  /** With the settings' panelBookingAfterDeparture on, a trip that set off still takes travellers while its account is open. */
  private assertOpen(leg: LegBooking, afterDeparture: boolean) {
    // A package is priced for its group as a whole, so it is not grown traveller by traveller.
    if (leg.packageId || leg.customPackageId) throw new BadRequestException('لا يمكن إضافة مسافرين إلى حجز باقة، سجّل لهم حجزًا جديدًا');
    if (leg.status !== 'CONFIRMED') throw new ConflictException('يمكن إضافة مسافرين إلى الحجوزات المؤكدة فقط');
    const departed = leg.trip.departureTime <= new Date();
    if (departed && afterDeparture) {
      if (!isPanelDepartedOpen(leg.trip)) throw new ConflictException(`الرحلة ${leg.trip.tripCode} ملغاة أو أُقفل حسابها ولا يمكن إضافة مسافرين إليها`);
      return;
    }
    if (leg.trip.tripStatus === 'COMPLETED' || leg.trip.tripStatus === 'CANCELLED') throw new ConflictException('لا يمكن تعديل حجز في رحلة منتهية أو ملغاة');
    if (departed) throw new ConflictException(`انطلقت الرحلة ${leg.trip.tripCode} ولا يمكن إضافة مسافرين إليها`);
  }

  /**
   * The housing terms the booking's stay is priced on today, the rule its sale used: a stay chosen at the counter or in the
   * app is priced on a trip already sold with that hotel, then a trip with its own housing price, else the hotel's rates,
   * with the hotel's period; a stay that came with the trip is priced on the trip's own terms and nights.
   */
  private async housingTerms(db: Db, leg: LegBooking, legs: LegBooking[]): Promise<{ terms: HousingTerms; nights: number } | null> {
    if (!leg.roomChoice) return null;
    const nights = Math.max(1, leg.stayNights ?? leg.trip.accommodations[0]?.nights ?? 1);
    if (!leg.stayHotelId) return { terms: leg.trip, nights };
    const hotel = await db.hotel.findUnique({ where: { id: leg.stayHotelId } });
    if (!hotel) return { terms: leg.trip, nights };
    const trips = legs.map((row) => row.trip);
    const tripTerms =
      trips.find((trip) => trip.hotelBookings.some((row) => row.hotelId === hotel.id)) ??
      trips.find((trip) => trip.housingPrice !== null || trip.privateRoomPrice !== null);
    const terms: HousingTerms = tripTerms ? { ...pickTerms(tripTerms), housingPricePeriod: hotel.housingPricePeriod } : hotelHousingTerms(hotel);
    return { terms, nights };
  }
}

const active = (leg: LegBooking) => leg.passengers.filter((p) => !p.cancelled);
const isPaid = (leg: LegBooking) => !!leg.payment && PAID_PAYMENT_STATUSES.includes(leg.payment.status);
const pickTerms = (trip: HousingTerms): HousingTerms => ({
  housingPrice: trip.housingPrice,
  privateRoomPrice: trip.privateRoomPrice,
  privateRoomCapacity: trip.privateRoomCapacity,
  housingPriceMode: trip.housingPriceMode,
  privateRoomPriceBasis: trip.privateRoomPriceBasis,
  housingPricePeriod: trip.housingPricePeriod,
});

