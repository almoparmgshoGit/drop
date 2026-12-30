import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

export type BookingEventAction =
  | 'BRANCH_BOOKING_CREATED'
  | 'PRICE_OVERRIDDEN'
  | 'PASSENGER_UPDATED'
  | 'PASSENGERS_ADDED'
  | 'SEAT_CHANGED'
  | 'BOARDING_POINT_CHANGED'
  | 'ROOM_ASSIGNED'
  | 'ROOM_UNASSIGNED'
  | 'BOARDED'
  | 'UNBOARDED'
  | 'RETURN_BOARDED'
  | 'RETURN_UNBOARDED'
  | 'NOTE'
  | 'CREW_NOTICE'
  | 'PAYMENT_COLLECTED'
  /** «إسناد التحصيل»: who is responsible for collecting the journey's remaining was set, changed or cleared. */
  | 'COLLECTION_ASSIGNED'
  /** «غير محصّل بعد الرحلة»: a manager closed the unpaid balance (salary deduction and/or waiver), or cancelled that decision. */
  | 'UNCOLLECTED_DECIDED'
  | 'UNCOLLECTED_DECISION_CANCELLED'
  | 'CANCELLATION_REQUESTED'
  | 'CANCELLATION_REJECTED'
  | 'CANCELLED'
  | 'TICKET_CANCELLED'
  | 'REFUND_EXECUTED'
  | 'REFUND_MOVED_TO_WALLET'
  /** «معلّق للعميل»: a held amount was handed back in cash or by the original method, or asked for, approved into or refused to the wallet. */
  | 'HOLD_REFUNDED'
  | 'WALLET_DEPOSIT_REQUESTED'
  | 'WALLET_DEPOSIT_APPROVED'
  | 'WALLET_DEPOSIT_REJECTED'
  | 'COMPENSATED'
  /** On an edited booking's new version: what it replaced. */
  | 'BOOKING_EDITED'
  /** On the old version of an edited booking: the booking that replaced it. */
  | 'REBOOKED'
  /** A cashier approved (or declined) a booking a marketer made themselves. */
  | 'MARKETER_APPROVED'
  | 'MARKETER_DECLINED'
  /** «دمج الرحلات»: the booking moved to another trip's bus with new seats and tickets, or came back when the merge was undone. */
  | 'TRIP_MERGED'
  | 'TRIP_MERGE_UNDONE';

export interface BookingEventEntry {
  bookingId: string;
  action: BookingEventAction;
  actorId?: string;
  reason?: string;
  before?: Prisma.InputJsonValue;
  after?: Prisma.InputJsonValue;
  ip?: string;
}

@Injectable()
export class BookingEventsService {
  /** Serializes every change to one booking until the surrounding transaction ends. */
  async lock(tx: Prisma.TransactionClient, bookingId: string) {
    await tx.$queryRaw`SELECT "id" FROM "Booking" WHERE "id" = ${bookingId} FOR UPDATE`;
  }

  /** Written inside the caller's transaction, so a change can never commit without its history. */
  async record(tx: Prisma.TransactionClient, entry: BookingEventEntry) {
    // The name and role come from the database and are copied, so the record survives later account edits.
    const actor = entry.actorId
      ? await tx.user.findUnique({ where: { id: entry.actorId }, select: { name: true, role: true } })
      : null;
    await tx.bookingEvent.create({
      data: {
        bookingId: entry.bookingId,
        action: entry.action,
        actorId: entry.actorId,
        actorName: actor?.name,
        actorRole: actor?.role,
        reason: entry.reason,
        before: entry.before,
        after: entry.after,
        ip: entry.ip,
      },
    });
  }
}
