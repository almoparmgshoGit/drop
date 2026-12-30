import { Injectable } from '@nestjs/common';
import { CustomerHoldSource, Prisma } from '@prisma/client';
import { halalas } from '../utils/payment.util';

type Db = Prisma.TransactionClient;

/**
 * «معلّق للعميل»: writes what is owed back to a customer inside the caller's transaction. A hold is not a refund yet: no wallet,
 * drawer or register row is written until a cashier hands it back or a deposit request is approved (customer-holds module).
 */
@Injectable()
export class HoldLedgerService {
  /** amount in halalas. The booking (or stay) row must already be locked. */
  async create(tx: Db, input: { source: CustomerHoldSource; bookingId?: string; stayBookingId?: string; amount: number; note?: string | null; actorId?: string }) {
    if (input.amount <= 0) return null;
    const actor = input.actorId ? await tx.user.findUnique({ where: { id: input.actorId }, select: { name: true } }) : null;
    const booking = input.bookingId
      ? await tx.booking.findUniqueOrThrow({ where: { id: input.bookingId }, select: { groupReference: true, branchId: true, sellingCityId: true, branch: { select: { cityId: true } }, trip: { select: { ownerCityId: true } } } })
      : null;
    const stay = input.stayBookingId
      ? await tx.stayBooking.findUniqueOrThrow({ where: { id: input.stayBookingId }, select: { branchId: true, branch: { select: { cityId: true } } } })
      : null;
    const amount = halalas(input.amount / 100) / 100;
    const hold = await tx.customerHold.create({
      data: {
        source: input.source,
        bookingId: input.bookingId ?? null,
        stayBookingId: input.stayBookingId ?? null,
        groupReference: booking?.groupReference ?? null,
        branchId: booking?.branchId ?? stay?.branchId ?? null,
        // A booking sold by no branch (the app, the website) belongs to whoever manages its trip's city.
        cityId: booking ? booking.branch?.cityId ?? booking.trip.ownerCityId ?? booking.sellingCityId : stay?.branch?.cityId ?? null,
        amount,
        remaining: amount,
        note: input.note ?? null,
        createdById: input.actorId ?? null,
        createdByName: actor?.name ?? null,
      },
    });
    if (input.bookingId) await tx.booking.update({ where: { id: input.bookingId }, data: { heldForCustomer: { increment: amount } } });
    return hold;
  }
}
