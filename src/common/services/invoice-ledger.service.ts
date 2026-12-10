import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { halalas } from '../utils/payment.util';
import { INVOICE_SETTING_DEFAULTS, InvoiceSettings, vatInside } from '../utils/invoice.util';
import { compareSeats } from '../utils/seat-label.util';

const DEFAULT_VAT_RATE = 15;

type Db = Prisma.TransactionClient;

/** Issues invoices and credit notes inside the caller's transaction, so a document cannot exist without the sale or refund behind it. */
@Injectable()
export class InvoiceLedgerService {
  /**
   * The invoice a booking record is on: its own, else the one its booking shares (a round trip or package is one booking
   * of several records, with one invoice for all of them — client rule 2026-12-10). Records invoiced before that rule
   * each have their own and keep it.
   */
  async invoiceFor(tx: Db, bookingId: string) {
    const own = await tx.invoice.findUnique({ where: { bookingId } });
    if (own) return own;
    const booking = await tx.booking.findUnique({ where: { id: bookingId }, select: { groupReference: true, invoicedAmount: true } });
    if (!booking?.groupReference || booking.invoicedAmount === null) return null;
    return tx.invoice.findFirst({ where: { booking: { groupReference: booking.groupReference, invoicedAmount: { not: null } } }, orderBy: { number: 'asc' } });
  }

  /**
   * What this record was invoiced for and what has been credited of it, in halalas: its part of a shared invoice (or the
   * whole of its own) plus its debit notes, and its own credit notes. A cancellation of one record credits up to this only.
   */
  async invoicedOf(tx: Db, bookingId: string) {
    const invoice = await this.invoiceFor(tx, bookingId);
    if (!invoice) return null;
    const [booking, debits, credits] = await Promise.all([
      tx.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { invoicedAmount: true } }),
      tx.debitNote.aggregate({ where: { invoiceId: invoice.id, bookingId }, _sum: { total: true } }),
      tx.creditNote.aggregate({ where: { invoiceId: invoice.id, bookingId }, _sum: { total: true } }),
    ]);
    const base = booking.invoicedAmount !== null ? halalas(booking.invoicedAmount) : halalas(invoice.total);
    return { invoice, sold: base + halalas(debits._sum.total ?? 0), credited: halalas(credits._sum.total ?? 0) };
  }

  /**
   * Issues the booking's invoice unless it already has one. A booking of several records (outbound, return, package legs)
   * gets one invoice for all of them, on its earliest record, with each record's part kept on the record.
   */
  async ensure(tx: Db, bookingId: string) {
    const existing = await this.invoiceFor(tx, bookingId);
    if (existing) return existing;

    const select = {
      id: true,
      subtotal: true,
      vatAmount: true,
      totalPrice: true,
      tripId: true,
      groupReference: true,
      trip: { select: { tripCode: true, destination: true, departureTime: true } },
      user: { select: { name: true } },
      passengers: { select: { fullName: true, nationalId: true, seatNumber: true } },
    } satisfies Prisma.BookingSelect;
    const booking = await tx.booking.findUniqueOrThrow({ where: { id: bookingId }, select });
    // Every live record of the same booking that has no invoice of its own yet, earliest trip first.
    const legs = booking.groupReference
      ? (await tx.booking.findMany({ where: { groupReference: booking.groupReference, status: { not: 'CANCELLED' }, invoice: { is: null }, invoicedAmount: null }, select }))
          .sort((a, b) => a.trip.departureTime.getTime() - b.trip.departureTime.getTime())
      : [];
    const shared = legs.length > 1 && legs.some((leg) => leg.id === booking.id);
    const parts = shared ? legs : [booking];
    const head = parts[0];

    const [settings, vatRate] = await Promise.all([this.invoiceSettings(tx), this.vatRate(tx)]);
    const first = [...head.passengers].sort((a, b) => compareSeats(a.seatNumber, b.seatNumber))[0];
    let total = 0;
    let vat = 0;
    let subtotal = 0;
    for (const part of parts) {
      const partTotal = halalas(part.totalPrice);
      total += partTotal;
      // The rate is whatever was in force when the booking was priced, so a saved figure wins over today's setting.
      vat += halalas(part.vatAmount) > 0 ? halalas(part.vatAmount) : vatInside(partTotal, vatRate);
      subtotal += Math.max(halalas(part.subtotal), partTotal);
    }

    const invoice = await tx.invoice.create({
      data: {
        bookingId: head.id,
        tripId: head.tripId,
        tripCode: head.trip.tripCode,
        destination: head.trip.destination,
        tripDate: head.trip.departureTime,
        passengerName: first?.fullName ?? head.user.name,
        nationalId: first?.nationalId ?? null,
        subtotal: subtotal / 100,
        total: total / 100,
        taxable: (total - vat) / 100,
        vat: vat / 100,
        vatRate,
        seller: { name: settings.sellerName, vatNumber: settings.vatNumber, crNumber: settings.crNumber, city: settings.sellerCity },
      },
    });
    if (shared) {
      for (const part of parts) await tx.booking.update({ where: { id: part.id }, data: { invoicedAmount: part.totalPrice } });
    }
    return invoice;
  }

  /**
   * Reverses part of an invoice, never more than is left on it. VAT is worked out on the running
   * total, so several partial notes still add up to exactly the VAT on the invoice.
   * A booking that never had an invoice gets none here either: there is nothing to reverse, so no note is issued.
   */
  async credit(tx: Db, input: { bookingId: string; amount: number; reason?: string | null; actorId?: string | null }) {
    if (input.amount <= 0) return null;
    const own = await this.invoicedOf(tx, input.bookingId);
    if (!own) return null;
    const { invoice } = own;
    const [notes, debits] = await Promise.all([
      tx.creditNote.findMany({ where: { invoiceId: invoice.id }, select: { total: true, vat: true } }),
      tx.debitNote.findMany({ where: { invoiceId: invoice.id }, select: { total: true, vat: true } }),
    ]);
    const creditedTotal = notes.reduce((sum, note) => sum + halalas(note.total), 0);
    const creditedVat = notes.reduce((sum, note) => sum + halalas(note.vat), 0);
    // Debit notes raised what the booking owes since the invoice, so they can be reversed too.
    const invoiceTotal = halalas(invoice.total) + debits.reduce((sum, note) => sum + halalas(note.total), 0);
    const invoiceVat = halalas(invoice.vat) + debits.reduce((sum, note) => sum + halalas(note.vat), 0);
    // Never past what is left on the invoice, nor past this record's own part of it when it shares one.
    const amount = Math.min(input.amount, invoiceTotal - creditedTotal, own.sold - own.credited);
    if (amount <= 0) return null;

    const vat = Math.round((invoiceVat * (creditedTotal + amount)) / invoiceTotal) - creditedVat;
    return tx.creditNote.create({
      data: {
        invoiceId: invoice.id,
        bookingId: input.bookingId,
        tripCode: invoice.tripCode,
        total: amount / 100,
        taxable: (amount - vat) / 100,
        vat: vat / 100,
        reason: input.reason ?? null,
        createdById: input.actorId ?? null,
      },
    });
  }

  /**
   * Adds to an invoice already issued, for what a booking grew by (travellers added to it): the invoice itself never changes.
   * `vat` is the VAT inside `amount`, worked out at the rate the booking was priced on. A booking with no invoice yet needs
   * no note: its invoice, when issued, carries the new total.
   */
  async debit(tx: Db, input: { bookingId: string; amount: number; vat: number; reason?: string | null; actorId?: string | null }) {
    if (input.amount <= 0) return null;
    const invoice = await this.invoiceFor(tx, input.bookingId);
    if (!invoice) return null;
    return tx.debitNote.create({
      data: {
        invoiceId: invoice.id,
        bookingId: input.bookingId,
        tripCode: invoice.tripCode,
        total: input.amount / 100,
        taxable: (input.amount - input.vat) / 100,
        vat: input.vat / 100,
        reason: input.reason ?? null,
        createdById: input.actorId ?? null,
      },
    });
  }

  async invoiceSettings(db: Db): Promise<InvoiceSettings> {
    const rows = await db.setting.findMany({ where: { key: { in: Object.keys(INVOICE_SETTING_DEFAULTS) } } });
    return { ...INVOICE_SETTING_DEFAULTS, ...Object.fromEntries(rows.map((row) => [row.key, row.value])) };
  }

  async vatRate(db: Db) {
    const setting = await db.setting.findUnique({ where: { key: 'vatRate' } });
    return setting ? Number(setting.value) : DEFAULT_VAT_RATE;
  }
}
