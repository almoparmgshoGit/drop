import { ConfigService } from '@nestjs/config';
import { paperReferenceOf, signPaperCode } from '../../common/utils/ticket-token.util';
import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { InvoiceLedgerService } from '../../common/services/invoice-ledger.service';
import { PrismaService } from '../../common/services/prisma.service';
import { bookingTypeLabel, serviceHasStay } from '../../common/utils/booking-kinds.util';
import { amountInWords, creditNoteNumber, debitNoteNumber, invoiceNumber, vatInside, zatcaQr } from '../../common/utils/invoice.util';
import { halalas, hotelBookingCost, netBookingFigures } from '../../common/utils/payment.util';
import { riyadhDaysRange, riyadhMonth, riyadhMonthRange } from '../../common/utils/time.util';
import { CashActor } from '../cash/cash.service';
import { sellingMarketer } from '../marketers/marketer-booking.util';
import { CollectionsService } from '../cash/collections.service';
import { ZatcaService } from '../zatca/zatca.service';
import { InvoicesQuery, TaxReportQuery } from './invoices.dto';
import { compareSeats, seatLabel } from '../../common/utils/seat-label.util';
import { ridesBack } from '../../common/utils/linked-seats.util';
import { branchLimitOf, ScopedActor, scopedBranchIds } from '../../common/utils/branch-scope.util';
import { APP_COLUMN, columnOf, HQ_COLUMN, MARKETERS_COLUMN, SHARED_COLUMN, shareOut } from './trip-accounts.service';

const PAGE_SIZE = 50;
const sar = (value: number) => Math.round(value) / 100;

const PAYMENT_LABELS: Record<string, string> = {
  cash: 'نقدًا',
  network: 'شبكة',
  mada: 'مدى',
  card: 'بطاقة',
  transfer: 'تحويل',
  wallet_balance: 'المحفظة',
  mixed: 'طرق متعددة',
};
const ROOM_LABELS: Record<string, string> = { SHARED: 'غرفة مشتركة', PRIVATE: 'غرفة خاصة' };

/** What a booking record's paid and owed figures are read from. */
const MONEY_SELECT = {
  id: true,
  status: true,
  refundAmount: true,
  externalRefunded: true,
  heldForCustomer: true,
  payment: { select: { amount: true, walletAmount: true, status: true } },
  collections: { select: { amount: true } },
  cashMovements: { where: { type: 'BOOKING_REFUND' }, select: { amount: true } },
} satisfies Prisma.BookingSelect;

/** The three months of a quarter such as 2026-Q4. */
const quarterMonths = (quarter: string) => {
  const [year, q] = quarter.split('-Q').map(Number);
  return [0, 1, 2].map((offset) => `${year}-${String((q - 1) * 3 + 1 + offset).padStart(2, '0')}`);
};

type TaxFigures = { salesCount: number; sales: number; outputVat: number; debits: number; debitsVat: number; credits: number; creditsVat: number; inputVat: number };

const toReport = (figures: TaxFigures) => {
  // Debit notes are sales added after the invoice, credit notes sales taken back.
  const netOutputVat = figures.outputVat + figures.debitsVat - figures.creditsVat;
  return {
    salesCount: figures.salesCount,
    sales: sar(figures.sales),
    outputVat: sar(figures.outputVat),
    debits: sar(figures.debits),
    debitsVat: sar(figures.debitsVat),
    credits: sar(figures.credits),
    creditsVat: sar(figures.creditsVat),
    netSales: sar(figures.sales + figures.debits - figures.credits),
    netOutputVat: sar(netOutputVat),
    inputVat: sar(figures.inputVat),
    netDue: sar(netOutputVat - figures.inputVat),
  };
};

@Injectable()
export class InvoicesService {
  constructor(
    private config: ConfigService,
    private prisma: PrismaService,
    private ledger: InvoiceLedgerService,
    private collections: CollectionsService,
    private zatca: ZatcaService,
  ) {}

  async list(actor: CashActor, query: InvoicesQuery) {
    const month = query.month ?? riyadhMonth(new Date());
    const scope = await this.collections.branchScope(actor, undefined, ['invoices.view']);
    const days = query.from && query.to ? riyadhDaysRange(query.from, query.to) : null;
    const inMonth: Prisma.InvoiceWhereInput = { issuedAt: days ?? riyadhMonthRange(month), booking: scope };
    const where: Prisma.InvoiceWhereInput = {
      ...inMonth,
      ...(query.tripId && { tripId: query.tripId }),
      ...(query.status === 'active' && { creditNotes: { none: {} } }),
      ...(query.status === 'credited' && { creditNotes: { some: {} } }),
    };

    const [invoices, trips, vatRate] = await Promise.all([
      this.prisma.invoice.findMany({
        where,
        orderBy: { number: 'desc' },
        include: {
          creditNotes: { select: { id: true, number: true, tripCode: true, total: true, taxable: true, vat: true }, orderBy: { number: 'asc' } },
          debitNotes: { select: { id: true, number: true, tripCode: true, total: true, taxable: true, vat: true }, orderBy: { number: 'asc' } },
          booking: {
            select: {
              ...MONEY_SELECT,
              bookingReference: true,
              groupReference: true,
              invoicedAmount: true,
            },
          },
        },
      }),
      this.prisma.invoice.groupBy({ where: inMonth, by: ['tripId', 'tripCode'], orderBy: { tripCode: 'asc' } }),
      this.ledger.vatRate(this.prisma),
    ]);
    // An invoice shared by a booking's records (round trip, package legs) is paid and cancelled as the whole booking.
    const sharedGroups = [...new Set(invoices.filter((row) => row.booking.invoicedAmount !== null && row.booking.groupReference).map((row) => row.booking.groupReference as string))];
    const siblings = sharedGroups.length
      ? await this.prisma.booking.findMany({ where: { groupReference: { in: sharedGroups }, invoicedAmount: { not: null } }, select: { ...MONEY_SELECT, groupReference: true } })
      : [];
    const recordsOf = (booking: (typeof invoices)[number]['booking']) =>
      booking.invoicedAmount !== null && booking.groupReference ? siblings.filter((row) => row.groupReference === booking.groupReference) : [booking];
    // Phase 2 only: empty until e-invoicing has signed something, and then the register shows each invoice's reporting state.
    const zatcaStatuses = await this.zatca.statusByInvoice(invoices.map((invoice) => invoice.id));

    const totals = { taxable: 0, vat: 0, total: 0, credits: 0, creditsTaxable: 0, creditsVat: 0, debits: 0, debitsTaxable: 0, debitsVat: 0, collected: 0, remaining: 0 };
    const rows = invoices.map((invoice) => {
      const records = recordsOf(invoice.booking);
      const { held, remaining } = records.map((row) => netBookingFigures(row)).reduce((sum, row) => ({ held: sum.held + row.held, remaining: sum.remaining + row.remaining }), { held: 0, remaining: 0 });
      const credited = invoice.creditNotes.reduce((sum, note) => sum + halalas(note.total), 0);
      const creditedVat = invoice.creditNotes.reduce((sum, note) => sum + halalas(note.vat), 0);
      const debited = invoice.debitNotes.reduce((sum, note) => sum + halalas(note.total), 0);
      const debitedVat = invoice.debitNotes.reduce((sum, note) => sum + halalas(note.vat), 0);
      totals.taxable += halalas(invoice.taxable);
      totals.vat += halalas(invoice.vat);
      totals.total += halalas(invoice.total);
      totals.credits += credited;
      totals.creditsTaxable += invoice.creditNotes.reduce((sum, note) => sum + halalas(note.taxable), 0);
      totals.creditsVat += creditedVat;
      totals.debits += debited;
      totals.debitsTaxable += invoice.debitNotes.reduce((sum, note) => sum + halalas(note.taxable), 0);
      totals.debitsVat += debitedVat;
      totals.collected += held;
      totals.remaining += remaining;
      const isCancelled = records.every((row) => row.status === 'CANCELLED');
      return {
        id: invoice.id,
        number: invoiceNumber(invoice.tripCode, invoice.number),
        bookingId: invoice.booking.id,
        reference: invoice.booking.bookingReference,
        tripCode: invoice.tripCode,
        passengerName: invoice.passengerName,
        nationalId: invoice.nationalId,
        tripDate: invoice.tripDate,
        destination: invoice.destination,
        subtotal: Number(invoice.subtotal),
        taxable: Number(invoice.taxable),
        vat: Number(invoice.vat),
        total: Number(invoice.total),
        paid: sar(held),
        remaining: sar(remaining),
        isCancelled,
        credited: sar(credited),
        creditedVat: sar(creditedVat),
        // The invoice itself never changes; what was reversed shows beside it, with the notes that did it.
        creditState: credited === 0 ? 'NONE' : isCancelled || credited >= halalas(invoice.total) + debited ? 'FULL' : 'PARTIAL',
        creditNotes: invoice.creditNotes.map((note) => ({ id: note.id, number: creditNoteNumber(note.tripCode, note.number) })),
        // What was added after issue (travellers joining the booking) goes on debit notes beside it, the same way.
        debited: sar(debited),
        debitedVat: sar(debitedVat),
        debitNotes: invoice.debitNotes.map((note) => ({ id: note.id, number: debitNoteNumber(note.tripCode, note.number) })),
        zatcaStatus: zatcaStatuses.get(invoice.id) ?? null,
      };
    });

    const page = query.page ?? 1;
    const owed = totals.collected + totals.remaining;
    return {
      month,
      vatRate,
      summary: {
        count: rows.length,
        taxable: sar(totals.taxable),
        vat: sar(totals.vat),
        total: sar(totals.total),
        // Net of the credit notes against these invoices, so a cancelled booking no longer counts as a sale.
        credits: sar(totals.credits),
        creditsVat: sar(totals.creditsVat),
        // Debit notes add what the bookings grew by after their invoices, so they count as sales.
        debits: sar(totals.debits),
        debitsVat: sar(totals.debitsVat),
        netTaxable: sar(totals.taxable + totals.debitsTaxable - totals.creditsTaxable),
        netVat: sar(totals.vat + totals.debitsVat - totals.creditsVat),
        netTotal: sar(totals.total + totals.debits - totals.credits),
        collected: sar(totals.collected),
        remaining: sar(totals.remaining),
        rate: owed > 0 ? Math.round((totals.collected / owed) * 1000) / 10 : null,
      },
      trips: trips.map((trip) => ({ id: trip.tripId, tripCode: trip.tripCode })),
      items: rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
      total: rows.length,
      page,
    };
  }

  async printable(actor: CashActor, bookingId: string) {
    // A marketer prints only the bookings they made themselves.
    const seller = await sellingMarketer(this.prisma, actor);
    if (seller) {
      const own = await this.prisma.booking.findUnique({ where: { id: bookingId }, select: { marketerId: true } });
      if (!own || own.marketerId !== seller.id) throw new NotFoundException('لا توجد فاتورة لهذا الحجز');
      if (!seller.powers.print) throw new ForbiddenException('طباعة الفواتير والتذاكر غير مفعّلة لحسابك، تواصل مع الإدارة');
      return this.buildPrintable(bookingId);
    }
    // A booking in reach of invoices.view or collections.collect (their branch, or their cities at «مدينته»), or one whose
    // collection is assigned to them. 2026-12-13: collections.collect no longer opens every branch's invoices.
    await this.collections.assertBookingCollectible(actor, bookingId, ['invoices.view', 'collections.collect']);
    return this.buildPrintable(bookingId);
  }

  /** The customer's own copy, for the invoice screen in the app. Anyone else's booking reads as not found. */
  async printableForCustomer(userId: string, bookingId: string) {
    const booking = await this.prisma.booking.findUnique({ where: { id: bookingId }, select: { userId: true } });
    if (!booking || booking.userId !== userId) throw new NotFoundException('لا توجد فاتورة لهذا الحجز');
    // The paper boarding code and the branch are for the counter's printout, not the customer's copy.
    // The reason for a manual price is a staff note; the customer sees the amount.
    const { boardingCode: _code, branchName: _branch, breakdown: { adjustmentReason: _why, ...breakdown }, journey: wholeBooking, ...invoice } = await this.buildPrintable(bookingId);
    // A round trip's invoice is one amount: the price parts, paid and owed are the whole booking's, never this leg's half.
    if (wholeBooking) {
      const { adjustmentReason: _reason, legs: _legs, paid, remaining, ...parts } = wholeBooking;
      const paymentState = invoice.isCancelled ? 'ملغى' : remaining <= 0 ? 'مكتمل' : paid > 0 ? 'جزئي' : 'غير مدفوع';
      return { ...invoice, breakdown: parts, paid, remaining, paymentState, journeyLegs: wholeBooking.legs };
    }
    return { ...invoice, breakdown };
  }

  /** Credit notes issued in the period, each against its original invoice, with why and by whom. */
  async creditNotes(actor: CashActor, query: InvoicesQuery) {
    const month = query.month ?? riyadhMonth(new Date());
    const scope = await this.collections.branchScope(actor, undefined, ['invoices.view']);
    const days = query.from && query.to ? riyadhDaysRange(query.from, query.to) : null;
    const where: Prisma.CreditNoteWhereInput = {
      issuedAt: days ?? riyadhMonthRange(month),
      booking: scope,
      ...(query.tripId && { invoice: { tripId: query.tripId } }),
    };
    const notes = await this.prisma.creditNote.findMany({
      where,
      orderBy: { number: 'desc' },
      include: {
        invoice: { select: { tripCode: true, number: true, passengerName: true, issuedAt: true } },
        booking: { select: { id: true, bookingReference: true, user: { select: { name: true } } } },
      },
    });
    const actorIds = [...new Set(notes.map((note) => note.createdById).filter((id): id is string => !!id))];
    const [staff, zatcaStatuses] = await Promise.all([
      this.prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true } }),
      this.zatca.statusByCreditNote(notes.map((note) => note.id)),
    ]);
    const names = new Map(staff.map((user) => [user.id, user.name]));

    const totals = { taxable: 0, vat: 0, total: 0 };
    const rows = notes.map((note) => {
      totals.taxable += halalas(note.taxable);
      totals.vat += halalas(note.vat);
      totals.total += halalas(note.total);
      return {
        id: note.id,
        number: creditNoteNumber(note.tripCode, note.number),
        invoiceNumber: invoiceNumber(note.invoice.tripCode, note.invoice.number),
        bookingId: note.booking.id,
        reference: note.booking.bookingReference,
        customer: note.invoice.passengerName ?? note.booking.user.name,
        taxable: Number(note.taxable),
        vat: Number(note.vat),
        total: Number(note.total),
        issuedAt: note.issuedAt,
        reason: note.reason,
        // Issued by the system itself (a payment gateway refund, an old cancellation) when nobody is recorded.
        createdByName: note.createdById ? names.get(note.createdById) ?? null : null,
        zatcaStatus: zatcaStatuses.get(note.id) ?? null,
      };
    });

    const page = query.page ?? 1;
    return {
      month,
      summary: { count: rows.length, taxable: sar(totals.taxable), vat: sar(totals.vat), total: sar(totals.total) },
      items: rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
      total: rows.length,
      page,
    };
  }

  /** A credit note on its own, with the seller, VAT number and QR like the invoice it reverses. */
  async printableCreditNote(actor: CashActor, id: string) {
    const note = await this.prisma.creditNote.findUnique({
      where: { id },
      include: {
        invoice: true,
        booking: { select: { bookingReference: true, user: { select: { name: true } } } },
      },
    });
    if (!note) throw new NotFoundException('إشعار الدائن غير موجود');
    await this.collections.assertBookingVisible(actor, note.bookingId, ['invoices.view']);

    const { invoice } = note;
    const settings = await this.ledger.invoiceSettings(this.prisma);
    const frozen = (invoice.seller ?? {}) as { name?: string; vatNumber?: string; crNumber?: string; city?: string };
    const seller = {
      name: frozen.name || settings.sellerName,
      tagline: settings.sellerTagline,
      vatNumber: frozen.vatNumber || settings.vatNumber,
      crNumber: frozen.crNumber || settings.crNumber,
      city: frozen.city || settings.sellerCity,
    };
    const total = Number(note.total);
    const vat = Number(note.vat);
    const createdBy = note.createdById ? await this.prisma.user.findUnique({ where: { id: note.createdById }, select: { name: true } }) : null;
    const signedQr = await this.zatca.printableCreditNoteQr(note.id);

    return {
      number: creditNoteNumber(note.tripCode, note.number),
      issuedAt: note.issuedAt,
      reason: note.reason,
      createdByName: createdBy?.name ?? null,
      invoice: { number: invoiceNumber(invoice.tripCode, invoice.number), issuedAt: invoice.issuedAt, total: Number(invoice.total), vat: Number(invoice.vat) },
      reference: note.booking.bookingReference,
      customer: invoice.passengerName ?? note.booking.user.name,
      nationalId: invoice.nationalId,
      tripCode: invoice.tripCode,
      destination: invoice.destination,
      tripDate: invoice.tripDate,
      taxable: Number(note.taxable),
      vat,
      vatRate: Number(invoice.vatRate),
      total,
      amountInWords: amountInWords(total),
      seller,
      qr: signedQr ?? (seller.vatNumber ? zatcaQr({ seller: seller.name, vatNumber: seller.vatNumber, issuedAt: note.issuedAt, total, vat }) : null),
      qrPhase: signedQr ? 2 : 1,
      contacts: settings.invoiceContacts.split('\n').map((line) => line.trim()).filter(Boolean),
    };
  }

  /** Debit notes issued in the period, each against its original invoice: what bookings grew by after their invoices were issued. */
  async debitNotes(actor: CashActor, query: InvoicesQuery) {
    const month = query.month ?? riyadhMonth(new Date());
    const scope = await this.collections.branchScope(actor, undefined, ['invoices.view']);
    const days = query.from && query.to ? riyadhDaysRange(query.from, query.to) : null;
    const where: Prisma.DebitNoteWhereInput = {
      issuedAt: days ?? riyadhMonthRange(month),
      booking: scope,
      ...(query.tripId && { invoice: { tripId: query.tripId } }),
    };
    const notes = await this.prisma.debitNote.findMany({
      where,
      orderBy: { number: 'desc' },
      include: {
        invoice: { select: { tripCode: true, number: true, passengerName: true, issuedAt: true } },
        booking: { select: { id: true, bookingReference: true, user: { select: { name: true } } } },
      },
    });
    const actorIds = [...new Set(notes.map((note) => note.createdById).filter((id): id is string => !!id))];
    const [staff, zatcaStatuses] = await Promise.all([
      this.prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true } }),
      this.zatca.statusByDebitNote(notes.map((note) => note.id)),
    ]);
    const names = new Map(staff.map((user) => [user.id, user.name]));

    const totals = { taxable: 0, vat: 0, total: 0 };
    const rows = notes.map((note) => {
      totals.taxable += halalas(note.taxable);
      totals.vat += halalas(note.vat);
      totals.total += halalas(note.total);
      return {
        id: note.id,
        number: debitNoteNumber(note.tripCode, note.number),
        invoiceNumber: invoiceNumber(note.invoice.tripCode, note.invoice.number),
        bookingId: note.booking.id,
        reference: note.booking.bookingReference,
        customer: note.invoice.passengerName ?? note.booking.user.name,
        taxable: Number(note.taxable),
        vat: Number(note.vat),
        total: Number(note.total),
        issuedAt: note.issuedAt,
        reason: note.reason,
        createdByName: note.createdById ? names.get(note.createdById) ?? null : null,
        zatcaStatus: zatcaStatuses.get(note.id) ?? null,
      };
    });

    const page = query.page ?? 1;
    return {
      month,
      summary: { count: rows.length, taxable: sar(totals.taxable), vat: sar(totals.vat), total: sar(totals.total) },
      items: rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
      total: rows.length,
      page,
    };
  }

  /** A debit note on its own, printed like a credit note: seller, VAT number, QR and the invoice it adds to. */
  async printableDebitNote(actor: CashActor, id: string) {
    const note = await this.prisma.debitNote.findUnique({
      where: { id },
      include: {
        invoice: true,
        booking: { select: { bookingReference: true, user: { select: { name: true } } } },
      },
    });
    if (!note) throw new NotFoundException('إشعار المدين غير موجود');
    await this.collections.assertBookingVisible(actor, note.bookingId, ['invoices.view']);

    const { invoice } = note;
    const settings = await this.ledger.invoiceSettings(this.prisma);
    const frozen = (invoice.seller ?? {}) as { name?: string; vatNumber?: string; crNumber?: string; city?: string };
    const seller = {
      name: frozen.name || settings.sellerName,
      tagline: settings.sellerTagline,
      vatNumber: frozen.vatNumber || settings.vatNumber,
      crNumber: frozen.crNumber || settings.crNumber,
      city: frozen.city || settings.sellerCity,
    };
    const total = Number(note.total);
    const vat = Number(note.vat);
    const createdBy = note.createdById ? await this.prisma.user.findUnique({ where: { id: note.createdById }, select: { name: true } }) : null;
    const signedQr = await this.zatca.printableDebitNoteQr(note.id);

    return {
      number: debitNoteNumber(note.tripCode, note.number),
      issuedAt: note.issuedAt,
      reason: note.reason,
      createdByName: createdBy?.name ?? null,
      invoice: { number: invoiceNumber(invoice.tripCode, invoice.number), issuedAt: invoice.issuedAt, total: Number(invoice.total), vat: Number(invoice.vat) },
      reference: note.booking.bookingReference,
      customer: invoice.passengerName ?? note.booking.user.name,
      nationalId: invoice.nationalId,
      tripCode: invoice.tripCode,
      destination: invoice.destination,
      tripDate: invoice.tripDate,
      taxable: Number(note.taxable),
      vat,
      vatRate: Number(invoice.vatRate),
      total,
      amountInWords: amountInWords(total),
      seller,
      qr: signedQr ?? (seller.vatNumber ? zatcaQr({ seller: seller.name, vatNumber: seller.vatNumber, issuedAt: note.issuedAt, total, vat }) : null),
      qrPhase: signedQr ? 2 : 1,
      contacts: settings.invoiceContacts.split('\n').map((line) => line.trim()).filter(Boolean),
    };
  }

  private async buildPrintable(bookingId: string) {
    // Its own invoice, else the one invoice its booking's records share (round trip, package legs).
    const found = await this.ledger.invoiceFor(this.prisma, bookingId);
    const invoice = found
      ? await this.prisma.invoice.findUnique({
          where: { id: found.id },
          include: { creditNotes: { orderBy: { number: 'asc' } }, debitNotes: { orderBy: { number: 'asc' } } },
        })
      : null;
    if (!invoice) throw new NotFoundException('لا توجد فاتورة لهذا الحجز');
    const booking = await this.prisma.booking.findUniqueOrThrow({
      where: { id: bookingId },
      select: {
        invoicedAmount: true,
        totalPrice: true,
        bookingReference: true,
        source: true,
        status: true,
        refundAmount: true,
        externalRefunded: true,
        heldForCustomer: true,
        groupReference: true,
        tripId: true,
        roomChoice: true,
        kind: true,
        packageId: true,
        customPackageId: true,
        serviceType: true,
        subtotal: true,
        housingAmount: true,
        discountAmount: true,
        pointsDiscount: true,
        priceAdjustment: true,
        priceAdjustmentReason: true,
        stayNights: true,
        stayHotel: { select: { name: true } },
        branch: { select: { name: true } },
        marketerCode: true,
        marketer: { select: { name: true } },
        marketerEmployee: { select: { name: true } },
        marketerApprovedByName: true,
        payment: { select: { amount: true, walletAmount: true, status: true, method: true } },
        collections: { select: { amount: true } },
        cashMovements: { where: { type: 'BOOKING_REFUND' }, select: { amount: true } },
        passengers: { select: { fullName: true, seatNumber: true, cancelled: true, hotelRoom: { select: { type: true } }, ticket: { select: { status: true, cancelledAt: true, cancelledSeatNumber: true } } } },
        trip: { select: { tripCode: true, destination: true, bookingType: true, direction: true, departureTime: true, arrivalTime: true, reverseDepartureAt: true, reverseTrip: { select: { tripCode: true, departureTime: true } } } },
      },
    });
    // A record sharing the booking's one invoice prints its own trip, with the invoice's number, totals and QR.
    const shared = booking.invoicedAmount !== null;

    const settings = await this.ledger.invoiceSettings(this.prisma);
    const frozen = (invoice.seller ?? {}) as { name?: string; vatNumber?: string; crNumber?: string; city?: string };
    const seller = {
      name: frozen.name || settings.sellerName,
      tagline: settings.sellerTagline,
      vatNumber: frozen.vatNumber || settings.vatNumber,
      crNumber: frozen.crNumber || settings.crNumber,
      city: frozen.city || settings.sellerCity,
    };
    // A ticket cancelled on its own stays on the invoice as a cancelled line, not among the seats travelling.
    const passengers = booking.passengers.filter((p) => !p.cancelled).sort((a, b) => compareSeats(a.seatNumber, b.seatNumber));
    const cancelledTickets = booking.passengers
      .filter((p) => p.cancelled)
      .map((p) => ({ fullName: p.fullName, seat: seatLabel(p.ticket?.cancelledSeatNumber ?? null), cancelledAt: p.ticket?.cancelledAt ?? null }));
    const { held, remaining } = netBookingFigures(booking);
    const total = Number(invoice.total);
    const vat = Number(invoice.vat);
    const roomType = passengers.find((p) => p.hotelRoom)?.hotelRoom?.type ?? booking.roomChoice;

    // Every record of this booking (outbound, return, package legs), earliest first, so a print is always of the whole
    // booking whichever record it was opened from (client rule 2026-12-10: never one leg alone).
    const journeyBookingIds = booking.groupReference
      ? (
          await this.prisma.booking.findMany({
            where: { groupReference: booking.groupReference, OR: [{ invoice: { isNot: null } }, { invoicedAmount: { not: null } }] },
            select: { id: true, trip: { select: { departureTime: true } } },
          })
        )
          .sort((a, b) => a.trip.departureTime.getTime() - b.trip.departureTime.getTime())
          .map((row) => row.id)
      : [bookingId];

    // The invoice amount is never shown split in two (client note): a booking whose records share one invoice prints the
    // price parts, paid and owed of all its records together. Display only: each record keeps its own share for the accounts.
    const journey =
      shared && booking.groupReference
        ? await this.prisma.booking
            .findMany({
              where: { groupReference: booking.groupReference, invoicedAmount: { not: null } },
              select: { ...MONEY_SELECT, subtotal: true, housingAmount: true, discountAmount: true, pointsDiscount: true, priceAdjustment: true, priceAdjustmentReason: true },
            })
            .then((rows) => {
              const add = (pick: (row: (typeof rows)[number]) => number) => sar(rows.reduce((sum, row) => sum + pick(row), 0));
              const figures = rows.map((row) => netBookingFigures(row));
              const reasons = [...new Set(rows.map((row) => row.priceAdjustmentReason?.trim()).filter((reason): reason is string => !!reason))];
              return {
                legs: rows.length,
                transport: add((row) => halalas(row.subtotal) - halalas(row.housingAmount)),
                housing: add((row) => halalas(row.housingAmount)),
                couponDiscount: add((row) => halalas(row.discountAmount)),
                pointsDiscount: add((row) => halalas(row.pointsDiscount)),
                adjustment: add((row) => halalas(row.priceAdjustment)),
                adjustmentReason: reasons.join(' · ') || null,
                paid: sar(figures.reduce((sum, row) => sum + row.held, 0)),
                remaining: sar(figures.reduce((sum, row) => sum + row.remaining, 0)),
              };
            })
        : null;

    return {
      journeyBookingIds: journeyBookingIds.includes(bookingId) ? journeyBookingIds : [bookingId],
      number: invoiceNumber(invoice.tripCode, invoice.number),
      /** True when the booking's records share this one invoice: the totals, notes and QR are the whole booking's, `legTotal` this record's. */
      sharedInvoice: shared,
      legTotal: Number(booking.totalPrice),
      /**
       * The whole booking's price parts, paid and owed when its records share this invoice (null otherwise): what every
       * invoice and receipt shows, one transport amount for the way there and back, never a leg's half.
       */
      journey,
      reference: booking.bookingReference,
      issuedAt: invoice.issuedAt,
      passengerName: invoice.passengerName,
      passengerCount: passengers.length,
      seats: passengers.map((p) => seatLabel(p.seatNumber)),
      cancelledTickets,
      tripCode: shared ? booking.trip.tripCode : invoice.tripCode,
      destination: shared ? booking.trip.destination : invoice.destination,
      tripDate: shared ? booking.trip.departureTime : invoice.tripDate,
      departureTime: booking.trip.departureTime,
      // The way back with its own trip code and day, so a round trip prints both legs, not the outbound alone.
      ...(await this.returnLeg(booking).then((leg) => ({ returnTime: leg?.time ?? null, returnTripCode: leg?.tripCode ?? null }))),
      // The booking's own type, the same words as every other screen.
      bookingType: bookingTypeLabel(booking),
      housing: booking.stayHotel
        ? `${booking.stayHotel.name} · ${roomType ? ROOM_LABELS[roomType] : ''} · ${booking.stayNights} ليالٍ`
        : serviceHasStay(booking.serviceType) ? (roomType ? ROOM_LABELS[roomType] : 'يُحدد لاحقًا') : 'لا يوجد سكن',
      branchName: booking.branch?.name ?? null,
      // The marketer code typed at the counter, printed so the marketer's customer is recognised.
      marketerCode: booking.marketerCode ?? null,
      // A marketer's booking is printed in their name, with the cashier who approved it.
      marketerName: booking.marketer ? [booking.marketer.name, booking.marketerEmployee?.name].filter(Boolean).join(' · ') : null,
      approvedByName: booking.marketerApprovedByName ?? null,
      // Only where it can board anyone. Everything else prints the plain reference, which only finds the booking.
      boardingCode: booking.source === 'BRANCH' && booking.status !== 'CANCELLED' ? signPaperCode(paperReferenceOf(booking), this.config.getOrThrow('TICKET_SIGNING_SECRET')) : null,
      // How the booking's price was reached, so two bookings of the same trip at different prices can be told apart.
      breakdown: {
        transport: sar(halalas(booking.subtotal) - halalas(booking.housingAmount)),
        housing: Number(booking.housingAmount),
        couponDiscount: Number(booking.discountAmount),
        pointsDiscount: Number(booking.pointsDiscount),
        adjustment: Number(booking.priceAdjustment),
        adjustmentReason: booking.priceAdjustmentReason,
      },
      subtotal: Number(invoice.subtotal),
      discount: sar(halalas(invoice.subtotal) - halalas(invoice.total)),
      taxable: Number(invoice.taxable),
      vat,
      vatRate: Number(invoice.vatRate),
      total,
      paid: sar(held),
      remaining: sar(remaining),
      paymentLabel: PAYMENT_LABELS[booking.payment?.method ?? ''] ?? null,
      paymentState: booking.status === 'CANCELLED' ? 'ملغى' : remaining === 0 ? 'مكتمل' : held > 0 ? 'جزئي' : 'غير مدفوع',
      isCancelled: booking.status === 'CANCELLED',
      amountInWords: amountInWords(total),
      creditNotes: invoice.creditNotes.map((note) => ({
        id: note.id,
        number: creditNoteNumber(note.tripCode, note.number),
        total: Number(note.total),
        vat: Number(note.vat),
        issuedAt: note.issuedAt,
      })),
      debitNotes: invoice.debitNotes.map((note) => ({
        id: note.id,
        number: debitNoteNumber(note.tripCode, note.number),
        total: Number(note.total),
        vat: Number(note.vat),
        issuedAt: note.issuedAt,
      })),
      seller,
      // Without a VAT number the code would be invalid, so the page asks for the number instead.
      // Once e-invoicing phase 2 has signed this invoice, its QR carries the hash, signature and key (tags 1–9); otherwise phase 1 as before.
      ...(await this.zatca.printableQr(invoice.id).then((signedQr) => ({
        qr: signedQr ?? (seller.vatNumber ? zatcaQr({ seller: seller.name, vatNumber: seller.vatNumber, issuedAt: invoice.issuedAt, total, vat }) : null),
        qrPhase: signedQr ? 2 : 1,
      }))),
      contacts: settings.invoiceContacts.split('\n').map((line) => line.trim()).filter(Boolean),
      notice: settings.invoiceTripNotice,
      footer: settings.invoiceFooter,
    };
  }

  /** The other leg of a round-trip booking if there is one, else the trip's own way back when this booking rides it. */
  private async returnLeg(booking: {
    groupReference: string | null;
    tripId: string;
    kind: string | null;
    trip: { direction: string; departureTime: Date; arrivalTime: Date; reverseDepartureAt: Date | null; reverseTrip: { tripCode: string; departureTime: Date } | null };
  }): Promise<{ time: Date; tripCode: string | null } | null> {
    if (booking.groupReference) {
      const legs = await this.prisma.booking.findMany({
        where: { groupReference: booking.groupReference, tripId: { not: booking.tripId } },
        select: { trip: { select: { departureTime: true, tripCode: true } } },
      });
      const later = legs
        .map((leg) => leg.trip)
        .filter((trip) => trip.departureTime > booking.trip.departureTime)
        .sort((a, b) => a.departureTime.getTime() - b.departureTime.getTime())[0];
      if (later) return { time: later.departureTime, tripCode: later.tripCode };
    }
    // ذهاب فقط on a round-direction trip gets off at the destination: there is no way back to print.
    if (booking.trip.direction !== 'ROUND_TRIP' || !ridesBack(booking.kind)) return null;
    const { reverseTrip } = booking.trip;
    if (reverseTrip) return { time: reverseTrip.departureTime, tripCode: reverseTrip.tripCode };
    return { time: booking.trip.reverseDepartureAt ?? booking.trip.arrivalTime, tripCode: null };
  }

  /**
   * The return: the whole company's only for an admin or cities.all. Anyone else (2026-12-13, «فرعه / مدينته» by tax.view)
   * gets the sum of the branch columns in their reach (taxByBranch's split): their branch, or their cities' branches.
   */
  async taxReport(actor: ScopedActor, query: TaxReportQuery) {
    const months = query.quarter ? quarterMonths(query.quarter) : [query.month ?? riyadhMonth(new Date())];
    const limit = await branchLimitOf(this.prisma, actor, ['tax.view']);
    const zero = (): TaxFigures => ({ salesCount: 0, sales: 0, outputVat: 0, debits: 0, debitsVat: 0, credits: 0, creditsVat: 0, inputVat: 0 });
    const figures = limit.all
      ? await Promise.all(months.map((month) => this.monthTax(month)))
      : await Promise.all(months.map(async (month) => {
          const sum = zero();
          for (const [key, row] of await this.monthTaxByColumn(month)) {
            if (!limit.branchIds.includes(key)) continue;
            (Object.keys(sum) as (keyof TaxFigures)[]).forEach((field) => { sum[field] += row[field]; });
          }
          return sum;
        }));
    const totals = figures.reduce<TaxFigures>(
      (sum, row) => ({
        salesCount: sum.salesCount + row.salesCount,
        sales: sum.sales + row.sales,
        outputVat: sum.outputVat + row.outputVat,
        debits: sum.debits + row.debits,
        debitsVat: sum.debitsVat + row.debitsVat,
        credits: sum.credits + row.credits,
        creditsVat: sum.creditsVat + row.creditsVat,
        inputVat: sum.inputVat + row.inputVat,
      }),
      { salesCount: 0, sales: 0, outputVat: 0, debits: 0, debitsVat: 0, credits: 0, creditsVat: 0, inputVat: 0 },
    );
    return { months: figures.map((row, index) => ({ month: months[index], ...toReport(row) })), totals: toReport(totals) };
  }

  /**
   * «كشف الضريبة حسب الفرع والمدينة»: the same return as taxReport, split so each branch sees what it owes the authority.
   * Sales, debit and credit notes go to the column of the booking behind them (its branch, the app, the marketers or the
   * head office), the way the branch statements attribute sales. Trip purchases (trip account lines, bus rent, hotels) are
   * shared by each column's share of the journey's sales, as trip costs are at closing; custody expenses go to the custody's
   * branch. The columns add up to the company's return exactly. By tax.view: their own branch, their cities' at «مدينته».
   */
  async taxByBranch(actor: ScopedActor, query: TaxReportQuery) {
    const months = query.quarter ? quarterMonths(query.quarter) : [query.month ?? riyadhMonth(new Date())];
    const perMonth = await Promise.all(months.map((month) => this.monthTaxByColumn(month)));
    const empty = (): TaxFigures => ({ salesCount: 0, sales: 0, outputVat: 0, debits: 0, debitsVat: 0, credits: 0, creditsVat: 0, inputVat: 0 });
    const columns = new Map<string, TaxFigures>();
    for (const month of perMonth) {
      for (const [key, row] of month) {
        const sum = columns.get(key) ?? empty();
        (Object.keys(sum) as (keyof TaxFigures)[]).forEach((field) => { sum[field] += row[field]; });
        columns.set(key, sum);
      }
    }

    const branches = await this.prisma.branch.findMany({ select: { id: true, name: true, code: true, city: true, isActive: true }, orderBy: { name: 'asc' } });
    // Every active branch is listed, even with nothing to report, so a missing branch is never mistaken for a forgotten one.
    for (const branch of branches) if (branch.isActive && !columns.has(branch.id)) columns.set(branch.id, empty());

    const limit = await branchLimitOf(this.prisma, actor, ['tax.view']);
    // One city (checked against the employee's cities): its branches' columns only.
    const cityBranches = query.cityId ? await scopedBranchIds(this.prisma, actor, { cityId: query.cityId }, ['tax.view']) : undefined;
    const NOT_BRANCH = [APP_COLUMN, HQ_COLUMN, SHARED_COLUMN, MARKETERS_COLUMN];
    const inReach = (key: string) =>
      limit.all || (limit.branchIds.length ? limit.branchIds.includes(key) : limit.branchId ? key === limit.branchId : NOT_BRANCH.includes(key));
    const visible = [...columns.keys()].filter((key) => inReach(key) && (!cityBranches || cityBranches.includes(key)));
    const CHANNEL_NAMES: Record<string, string> = {
      [APP_COLUMN]: 'التطبيق والموقع',
      [MARKETERS_COLUMN]: 'المسوّقون',
      [HQ_COLUMN]: 'الإدارة العامة',
      [SHARED_COLUMN]: 'مشتريات رحلات لم يُبع منها شيء',
    };
    const rows = visible
      .map((key) => {
        const branch = branches.find((row) => row.id === key);
        return {
          key,
          kind: branch ? ('BRANCH' as const) : ('CHANNEL' as const),
          name: branch?.name ?? CHANNEL_NAMES[key] ?? 'فرع',
          code: branch?.code ?? null,
          city: branch?.city?.trim() || null,
          ...toReport(columns.get(key)!),
        };
      })
      .sort((a, b) => (a.kind === b.kind ? (a.city ?? '').localeCompare(b.city ?? '', 'ar') || a.name.localeCompare(b.name, 'ar') : a.kind === 'BRANCH' ? -1 : 1));

    const sumOf = (keys: string[]) => keys.reduce<TaxFigures>((sum, key) => {
      const row = columns.get(key)!;
      (Object.keys(sum) as (keyof TaxFigures)[]).forEach((field) => { sum[field] += row[field]; });
      return sum;
    }, empty());
    // A city is its branches together; channels with no branch (the app, the marketers…) have no city of their own.
    const cityNames = [...new Set(rows.map((row) => row.city ?? ''))];
    const cities = cityNames
      .map((city) => {
        const keys = rows.filter((row) => (row.city ?? '') === city).map((row) => row.key);
        return { city: city || null, branches: rows.filter((row) => (row.city ?? '') === city && row.kind === 'BRANCH').map((row) => row.name), ...toReport(sumOf(keys)) };
      })
      .sort((a, b) => (a.city === null ? 1 : b.city === null ? -1 : a.city.localeCompare(b.city, 'ar')));

    return { months, period: query.quarter ?? months[0], scope: limit.all && !query.cityId ? 'ALL' : query.cityId || limit.branchIds.length > 1 ? 'CITY' : 'BRANCH', branches: rows, cities, totals: toReport(sumOf(visible)) };
  }

  /**
   * The bus charters' invoices (حجز باصات, INV-B) in a month's return, by the column of the branch that sold them (the head
   * office's without one). An invoice is a sale in the month it was issued; one voided in a later month (a charter edited
   * or cancelled after that return) is a credit in the month it was voided, and one voided in its own month never counts.
   * Other company invoices, issued by hand, are not in the return here.
   */
  private async charterTax(month: string, issued: { gte: Date; lt: Date }) {
    const [year, monthNumber] = month.split('-').map(Number);
    const days = { gte: new Date(Date.UTC(year, monthNumber - 1, 1)), lt: new Date(Date.UTC(year, monthNumber, 1)) };
    const [sold, voided] = await Promise.all([
      this.prisma.companyInvoice.findMany({
        where: { charterId: { not: null }, issueDate: days, OR: [{ voidedAt: null }, { voidedAt: { gte: issued.lt } }] },
        select: { branchId: true, total: true, vat: true },
      }),
      this.prisma.companyInvoice.findMany({
        where: { charterId: { not: null }, voidedAt: issued, issueDate: { lt: days.gte } },
        select: { branchId: true, total: true, vat: true },
      }),
    ]);
    return {
      sales: sold.map((row) => ({ key: row.branchId ?? HQ_COLUMN, total: halalas(row.total), vat: halalas(row.vat) })),
      credits: voided.map((row) => ({ key: row.branchId ?? HQ_COLUMN, total: halalas(row.total), vat: halalas(row.vat) })),
    };
  }

  /** One month of the return, by column (branch id, or one of the channels of trip-accounts' columnOf). */
  private async monthTaxByColumn(month: string): Promise<Map<string, TaxFigures>> {
    const issued = riyadhMonthRange(month);
    const [year, monthNumber] = month.split('-').map(Number);
    const days = { gte: new Date(Date.UTC(year, monthNumber - 1, 1)), lt: new Date(Date.UTC(year, monthNumber, 1)) };
    const OWNER = { select: { source: true, branchId: true, marketerId: true } } as const;

    const [invoices, debits, credits, entries, custodyExpenses, trips, rate] = await Promise.all([
      this.prisma.invoice.findMany({ where: { issuedAt: issued }, select: { total: true, vat: true, booking: OWNER } }),
      this.prisma.debitNote.findMany({ where: { issuedAt: issued }, select: { total: true, vat: true, booking: OWNER } }),
      this.prisma.creditNote.findMany({ where: { issuedAt: issued }, select: { total: true, vat: true, booking: OWNER } }),
      this.prisma.tripAccountEntry.groupBy({ by: ['tripId'], where: { hasTaxInvoice: true, voidedAt: null, spentOn: days }, _sum: { vat: true } }),
      this.prisma.custodyExpense.findMany({ where: { hasTaxInvoice: true, voidedAt: null, spentOn: days, custody: { status: 'SETTLED' } }, select: { vat: true, custody: { select: { branchId: true } } } }),
      // The same trips, with the same conditions, as monthTax.
      this.prisma.trip.findMany({
        where: {
          departureTime: issued,
          tripStatus: { in: ['PUBLISHED', 'COMPLETED'] },
          OR: [{ busCost: { rentHasTaxInvoice: true } }, { hotelBookings: { some: { status: 'CONFIRMED', hasTaxInvoice: true } } }],
        },
        select: {
          id: true,
          busRentalPrice: true,
          busCost: { select: { rentHasTaxInvoice: true } },
          hotelBookings: {
            where: { status: 'CONFIRMED', hasTaxInvoice: true },
            select: { nightlyRate: true, privateNightlyRate: true, earlyCheckIn: true, earlyCheckInRate: true, rateUnit: true, extraCost: true, checkIn: true, checkOut: true, rooms: { select: { type: true, _count: { select: { occupants: true } } } } },
          },
        },
      }),
      this.ledger.vatRate(this.prisma),
    ]);

    const result = new Map<string, TaxFigures>();
    const add = (key: string, field: keyof TaxFigures, value: number) => {
      const row = result.get(key) ?? { salesCount: 0, sales: 0, outputVat: 0, debits: 0, debitsVat: 0, credits: 0, creditsVat: 0, inputVat: 0 };
      row[field] += value;
      result.set(key, row);
    };
    for (const row of invoices) {
      const key = columnOf(row.booking);
      add(key, 'salesCount', 1);
      add(key, 'sales', halalas(row.total));
      add(key, 'outputVat', halalas(row.vat));
    }
    for (const row of debits) {
      add(columnOf(row.booking), 'debits', halalas(row.total));
      add(columnOf(row.booking), 'debitsVat', halalas(row.vat));
    }
    for (const row of credits) {
      add(columnOf(row.booking), 'credits', halalas(row.total));
      add(columnOf(row.booking), 'creditsVat', halalas(row.vat));
    }
    const charters = await this.charterTax(month, issued);
    for (const row of charters.sales) {
      add(row.key, 'salesCount', 1);
      add(row.key, 'sales', row.total);
      add(row.key, 'outputVat', row.vat);
    }
    for (const row of charters.credits) {
      add(row.key, 'credits', row.total);
      add(row.key, 'creditsVat', row.vat);
    }
    // A settled custody always belongs to a branch: the one that issued it.
    for (const row of custodyExpenses) add(row.custody.branchId, 'inputVat', halalas(row.vat));

    // Purchases of a trip: its account lines plus the bus rent and hotels with a tax invoice, as monthTax counts them.
    const tripVat = new Map<string, number>();
    for (const row of entries) tripVat.set(row.tripId, (tripVat.get(row.tripId) ?? 0) + halalas(row._sum.vat ?? 0));
    for (const trip of trips) {
      const rent = trip.busCost?.rentHasTaxInvoice ? halalas(trip.busRentalPrice ?? 0) : 0;
      const hotels = trip.hotelBookings.reduce((total, booking) => total + hotelBookingCost(booking), 0);
      tripVat.set(trip.id, (tripVat.get(trip.id) ?? 0) + vatInside(rent, rate) + vatInside(hotels, rate));
    }
    const withVat = [...tripVat.entries()].filter(([, vat]) => vat !== 0);
    if (withVat.length) {
      // Shared by the journey's sales (outbound and return together), the way trip costs reach the branches at closing.
      const legs = await this.prisma.trip.findMany({
        where: { id: { in: withVat.map(([id]) => id) } },
        select: { id: true, reverseOfTripId: true, reverseTrip: { select: { id: true } } },
      });
      const journeyOf = new Map(legs.map((leg) => [leg.id, [leg.id, leg.reverseOfTripId, leg.reverseTrip?.id].filter(Boolean) as string[]]));
      const allLegs = [...new Set([...journeyOf.values()].flat())];
      const sold = await this.prisma.booking.groupBy({
        by: ['tripId', 'source', 'branchId', 'marketerId'],
        where: { tripId: { in: allLegs }, status: { not: 'CANCELLED' } },
        _sum: { totalPrice: true },
      });
      for (const [tripId, vat] of withVat) {
        const journey = journeyOf.get(tripId) ?? [tripId];
        const weights = new Map<string, number>();
        for (const row of sold) {
          if (!journey.includes(row.tripId)) continue;
          const amount = halalas(row._sum.totalPrice ?? 0);
          if (amount > 0) weights.set(columnOf(row), (weights.get(columnOf(row)) ?? 0) + amount);
        }
        if (weights.size === 0) weights.set(SHARED_COLUMN, 1);
        for (const [key, part] of shareOut(vat, weights)) add(key, 'inputVat', part);
      }
    }
    return result;
  }

  private async monthTax(month: string): Promise<TaxFigures> {
    const issued = riyadhMonthRange(month);
    const [year, monthNumber] = month.split('-').map(Number);
    const days = { gte: new Date(Date.UTC(year, monthNumber - 1, 1)), lt: new Date(Date.UTC(year, monthNumber, 1)) };

    const [sales, debits, credits, entries, custodyExpenses, trips, rate] = await Promise.all([
      this.prisma.invoice.aggregate({ where: { issuedAt: issued }, _count: true, _sum: { total: true, vat: true } }),
      this.prisma.debitNote.aggregate({ where: { issuedAt: issued }, _sum: { total: true, vat: true } }),
      this.prisma.creditNote.aggregate({ where: { issuedAt: issued }, _sum: { total: true, vat: true } }),
      this.prisma.tripAccountEntry.aggregate({ where: { hasTaxInvoice: true, voidedAt: null, spentOn: days }, _sum: { vat: true } }),
      // Only once settled: until then the office has not checked the invoice behind it.
      this.prisma.custodyExpense.aggregate({ where: { hasTaxInvoice: true, voidedAt: null, spentOn: days, custody: { status: 'SETTLED' } }, _sum: { vat: true } }),
      this.prisma.trip.findMany({
        where: {
          departureTime: issued,
          tripStatus: { in: ['PUBLISHED', 'COMPLETED'] },
          OR: [{ busCost: { rentHasTaxInvoice: true } }, { hotelBookings: { some: { status: 'CONFIRMED', hasTaxInvoice: true } } }],
        },
        select: {
          busRentalPrice: true,
          busCost: { select: { rentHasTaxInvoice: true } },
          hotelBookings: {
            where: { status: 'CONFIRMED', hasTaxInvoice: true },
            select: { nightlyRate: true, privateNightlyRate: true, earlyCheckIn: true, earlyCheckInRate: true, rateUnit: true, extraCost: true, checkIn: true, checkOut: true, rooms: { select: { type: true, _count: { select: { occupants: true } } } } },
          },
        },
      }),
      this.ledger.vatRate(this.prisma),
    ]);

    const charters = await this.charterTax(month, issued);
    const charterSum = (rows: { total: number; vat: number }[], field: 'total' | 'vat') => rows.reduce((sum, row) => sum + row[field], 0);
    const automatic = trips.reduce((sum, trip) => {
      const rent = trip.busCost?.rentHasTaxInvoice ? halalas(trip.busRentalPrice ?? 0) : 0;
      const hotels = trip.hotelBookings.reduce((total, booking) => total + hotelBookingCost(booking), 0);
      return sum + vatInside(rent, rate) + vatInside(hotels, rate);
    }, 0);

    return {
      salesCount: sales._count + charters.sales.length,
      sales: halalas(sales._sum.total ?? 0) + charterSum(charters.sales, 'total'),
      outputVat: halalas(sales._sum.vat ?? 0) + charterSum(charters.sales, 'vat'),
      debits: halalas(debits._sum.total ?? 0),
      debitsVat: halalas(debits._sum.vat ?? 0),
      credits: halalas(credits._sum.total ?? 0) + charterSum(charters.credits, 'total'),
      creditsVat: halalas(credits._sum.vat ?? 0) + charterSum(charters.credits, 'vat'),
      inputVat: halalas(entries._sum.vat ?? 0) + halalas(custodyExpenses._sum.vat ?? 0) + automatic,
    };
  }
}
