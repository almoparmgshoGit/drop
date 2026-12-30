import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { assertTripUnlocked } from '../../common/utils/trip-account-lock.util';
import { ENTRY_BOX_INCLUDE, entryPartyName } from '../invoices/trip-entry-payment.util';
import { CashMovementType, Prisma } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { branchLimitOf, FINANCE_ALL_BRANCHES } from '../../common/utils/branch-scope.util';
import { halalas, netBookingFigures } from '../../common/utils/payment.util';
import { CashActor, CashService, custodyCode, handoverCode } from '../cash/cash.service';
import { POINT_AREA_SELECT, bookingRoute } from '../../common/utils/booking-route.util';
import { remittanceCode } from './remittances.service';

const sar = (value: number) => Math.round(value) / 100;
const money = (value: Prisma.Decimal | number | null | undefined) => (value === null || value === undefined ? null : sar(halalas(value)));
const day = (at: Date | null | undefined) => (at ? at.toISOString().slice(0, 10) : null);
const iso = (at: Date | null | undefined) => (at ? at.toISOString() : null);

export type DetailKind = 'booking' | 'movement' | 'collection' | 'remittance' | 'general' | 'fixed' | 'posting' | 'custody' | 'session';
export const DETAIL_KINDS: DetailKind[] = ['booking', 'movement', 'collection', 'remittance', 'general', 'fixed', 'posting', 'custody', 'session'];

type Cell = string | number | null;
type CellKind = 'text' | 'money' | 'date' | 'datetime' | 'ltr';
type Variant = 'success' | 'warning' | 'danger' | 'info' | 'neutral';
type Field = { label: string; value: Cell; kind?: CellKind };
type Table = { title: string; columns: { label: string; kind?: CellKind }[]; rows: { cells: Cell[]; open?: { kind: DetailKind; id: string } }[]; empty?: string };
/** One record as the statement's row window shows it: its fields, then the records around it, each row opening its own window. */
export type Detail = { title: string; subtitle?: string | null; badge?: { label: string; variant: Variant } | null; fields: Field[]; tables: Table[]; link?: { label: string; href: string } | null };

export const MOVEMENT_LABELS: Record<CashMovementType, string> = {
  BOOKING_RECEIPT: 'تحصيل حجز نقدًا',
  BOOKING_REFUND: 'استرجاع لعميل',
  CUSTODY_ISSUE: 'صرف عهدة',
  CUSTODY_RETURN: 'إرجاع من عهدة',
  ADVANCE_ISSUE: 'سلفة موظف',
  ADVANCE_REPAYMENT: 'سداد سلفة',
  SALARY_PAYMENT: 'صرف راتب أو مستحقات',
  EXPENSE_PAYMENT: 'صرف مصروف (ثابت أو تشغيلي)',
  EXPENSE_REVERSAL: 'إلغاء سداد مصروف',
  REMITTANCE_OUT: 'توريد لصندوق المدينة أو البنك',
  REMITTANCE_RETURN: 'إرجاع توريد ملغى',
  CASHIER_FLOAT: 'عهدة افتتاح لصندوق كاشير',
  CASHIER_HANDOVER: 'مستلم من صندوق كاشير',
  CASHIER_HANDOVER_OUT: 'تسليم للصندوق الأساسي',
  VOUCHER_IN: 'سند قبض نقدي (أو إلغاء سند صرف)',
  VOUCHER_OUT: 'سند صرف نقدي (أو إلغاء سند قبض)',
  TRIP_INCOME: 'إيراد رحلة نقدي من عهدة',
  CITY_FUNDING_IN: 'تمويل من صندوق المدينة',
  CITY_TRANSFER_OUT: 'تحويل لصندوق المدينة',
};
/** Which way a movement moves its drawer. */
export const MOVEMENT_SIGN: Record<CashMovementType, 1 | -1> = {
  BOOKING_RECEIPT: 1,
  BOOKING_REFUND: -1,
  CUSTODY_ISSUE: -1,
  CUSTODY_RETURN: 1,
  ADVANCE_ISSUE: -1,
  ADVANCE_REPAYMENT: 1,
  SALARY_PAYMENT: -1,
  EXPENSE_PAYMENT: -1,
  EXPENSE_REVERSAL: 1,
  REMITTANCE_OUT: -1,
  REMITTANCE_RETURN: 1,
  CASHIER_FLOAT: -1,
  CASHIER_HANDOVER: 1,
  CASHIER_HANDOVER_OUT: -1,
  VOUCHER_IN: 1,
  VOUCHER_OUT: -1,
  TRIP_INCOME: 1,
  CITY_FUNDING_IN: 1,
  CITY_TRANSFER_OUT: -1,
};
const BOOKING_STATUS: Record<string, [string, Variant]> = {
  PENDING: ['بانتظار الدفع', 'warning'],
  CONFIRMED: ['مؤكد', 'success'],
  COMPLETED: ['مكتمل', 'success'],
  CANCELLED: ['ملغى', 'danger'],
  CANCEL_REQUESTED: ['طلب إلغاء', 'warning'],
};
const REMITTANCE_STATUS: Record<string, [string, Variant]> = {
  PENDING: ['بانتظار التأكيد', 'warning'],
  RECEIVED: ['مستلَم', 'success'],
  MATCHED: ['مطابق', 'success'],
  DIFFERENCE: ['فيه فرق', 'danger'],
  REJECTED: ['مرفوض', 'danger'],
  CANCELLED: ['ملغى', 'neutral'],
};
const METHOD: Record<string, string> = {
  CASH: 'نقدًا',
  NETWORK: 'شبكة / مدى',
  TRANSFER: 'تحويل بنكي',
  SALARY_DEDUCTION: 'خصم من راتب الموظف',
  ONLINE: 'دفع إلكتروني',
  BANK_DEPOSIT: 'إيداع بنكي',
  CASH_HANDOVER: 'تسليم نقدي',
  BANK_TRANSFER: 'تحويل بنكي',
  BRANCH_CASH: 'من صندوق الفرع',
  OWNER_PERSONAL: 'من المالك',
};
const CATEGORY: Record<string, string> = {
  OFFICE_RENT: 'إيجار المكتب',
  UTILITIES: 'كهرباء وماء',
  TELECOM: 'اتصالات وإنترنت',
  SUPPLIES: 'مستلزمات',
  MAINTENANCE: 'صيانة',
  GOVERNMENT: 'رسوم حكومية',
  MARKETING: 'تسويق',
  HOSPITALITY: 'ضيافة',
  MARKETER_COMMISSION: 'عمولة مسوّق',
  OTHER: 'أخرى',
};
const SERVICE: Record<string, string> = { TRANSPORT_ONLY: 'نقل فقط', TRANSPORT_AND_STAY: 'نقل وسكن', STAY_ONLY: 'سكن فقط' };
const badge = (map: Record<string, [string, Variant]>, key: string) => ({ label: map[key]?.[0] ?? key, variant: map[key]?.[1] ?? ('neutral' as Variant) });
const boxName = (session: { kind: string; holderName: string | null }) => (session.kind === 'CASHIER' ? `صندوق ${session.holderName ?? 'كاشير'}` : 'الصندوق الرئيسي');

/**
 * The windows behind كشف حساب المكاتب: every row of the statement opens its record with all its details and the records
 * around it (a booking's passengers and payments, a remittance's drawers, a custody's spending), and the drawer window
 * shows the branch's main box and cashiers' boxes as they stand, each with its movements.
 */
@Injectable()
export class BranchStatementDetailsService {
  constructor(
    private prisma: PrismaService,
    private cash: CashService,
  ) {}

  /**
   * Every branch for whoever holds the drawers or the finance of every branch (and the owner and an admin); anyone else
   * only records of their own branch. Viewing closings or performance alone no longer opens other branches.
   */
  private async assertBranch(actor: CashActor, branchId: string | null | undefined, cityId?: string | null) {
    const limit = await branchLimitOf(this.prisma, actor, ['cash.all_branches', FINANCE_ALL_BRANCHES]);
    if (limit.all) return;
    // A branch of their cities (with an all-branches permission), or their own; a city box's record: one of their cities with every branch of it.
    if (branchId && (limit.branchId === branchId || limit.branchIds.includes(branchId))) return;
    if (!branchId && cityId && limit.cityIds.includes(cityId) && limit.branchIds.length > 1) return;
    throw new ForbiddenException('هذا السجل خارج نطاق صلاحيتك');
  }

  async detail(actor: CashActor, kind: DetailKind, id: string): Promise<Detail> {
    switch (kind) {
      case 'booking':
        return this.booking(actor, id);
      case 'movement':
        return this.movement(actor, id);
      case 'collection':
        return this.collection(actor, id);
      case 'remittance':
        return this.remittance(actor, id);
      case 'general':
        return this.general(actor, id);
      case 'fixed':
        return this.fixed(actor, id);
      case 'posting':
        return this.posting(actor, id);
      case 'custody':
        return this.custody(actor, id);
      case 'session':
        return this.session(actor, id);
      default:
        throw new BadRequestException('نوع السجل غير معروف');
    }
  }

  private async booking(actor: CashActor, id: string): Promise<Detail> {
    const row = await this.prisma.booking.findUnique({
      where: { id },
      include: {
        user: { select: { name: true, phone: true } },
        branch: { select: { name: true } },
        trip: { select: { id: true, tripCode: true, origin: true, destination: true, departureTime: true, boardingPoints: POINT_AREA_SELECT } },
        stayHotel: { select: { name: true } },
        payment: true,
        passengers: { orderBy: { position: 'asc' } },
        collections: { orderBy: { createdAt: 'asc' }, include: { branch: { select: { name: true } } } },
        cashMovements: { orderBy: { createdAt: 'asc' }, include: { session: { select: { kind: true, holderName: true, businessDate: true } } } },
        paymentTransactions: { orderBy: { createdAt: 'asc' }, select: { id: true, type: true, status: true, amount: true, createdAt: true } },
      },
    });
    if (!row) throw new NotFoundException('الحجز غير موجود');
    await this.assertBranch(actor, row.branchId);
    const net = netBookingFigures({ ...row, cashMovements: row.cashMovements.filter((m) => m.type === 'BOOKING_REFUND') });
    return {
      title: `الحجز ${row.bookingReference}`,
      // The booking's own stretch of a multi-city route, the trip's own ends otherwise.
      subtitle: `${row.trip.tripCode} · ${bookingRoute(row.trip, row).boardingCity} ← ${bookingRoute(row.trip, row).dropOffCity}`,
      badge: badge(BOOKING_STATUS, row.status),
      fields: [
        { label: 'العميل', value: row.user?.name ?? null },
        { label: 'جوال العميل', value: row.user?.phone ?? null, kind: 'ltr' },
        { label: 'الموظف', value: row.createdByName },
        { label: 'الفرع', value: row.branch?.name ?? (row.source === 'APP' ? 'التطبيق' : null) },
        { label: 'تاريخ الحجز', value: iso(row.createdAt), kind: 'datetime' },
        { label: 'موعد الرحلة', value: iso(row.trip.departureTime), kind: 'datetime' },
        { label: 'نوع الحجز', value: `${row.category === 'FAMILY' ? 'عائلات' : 'أفراد'} · ${SERVICE[row.serviceType] ?? row.serviceType}` },
        { label: 'نقطة الركوب', value: row.boardingPointName ? `${row.boardingPointName}${row.boardingPointTime ? ` · ${row.boardingPointTime}` : ''}` : null },
        ...(row.stayHotel ? [{ label: 'الفندق', value: `${row.stayHotel.name}${row.stayNights ? ` · ${row.stayNights} ليالٍ` : ''}` }] : []),
        { label: 'قبل الخصم', value: money(row.subtotal), kind: 'money' },
        { label: 'الخصم', value: money(row.discountAmount), kind: 'money' },
        { label: 'الضريبة', value: money(row.vatAmount), kind: 'money' },
        { label: 'الإجمالي', value: money(row.totalPrice), kind: 'money' },
        { label: 'المدفوع (بعد أي استرجاع)', value: sar(net.held), kind: 'money' },
        { label: 'المتبقي على العميل', value: sar(net.remaining), kind: 'money' },
        { label: 'حالة الدفع', value: row.payment?.status ?? null },
        ...(row.priceAdjustmentReason ? [{ label: 'تعديل السعر', value: `${money(row.priceAdjustment)} · ${row.priceAdjustmentReason}` }] : []),
        ...(row.cancelReason ? [{ label: 'سبب الإلغاء', value: row.cancelReason }] : []),
        ...(row.refundAmount !== null ? [{ label: 'مبلغ الاسترداد', value: money(row.refundAmount), kind: 'money' as const }] : []),
      ],
      tables: [
        {
          title: 'الركاب',
          columns: [{ label: 'الاسم' }, { label: 'الجوال', kind: 'ltr' }, { label: 'الهوية', kind: 'ltr' }, { label: 'المقعد', kind: 'ltr' }, { label: 'الحالة' }],
          rows: row.passengers.map((p) => ({ cells: [p.fullName, p.phone, p.nationalId, p.seatNumber, p.cancelled ? 'ملغى' : 'مسافر'] })),
          empty: 'لا يوجد ركاب.',
        },
        {
          title: 'التحصيلات',
          columns: [{ label: 'التاريخ', kind: 'datetime' }, { label: 'الطريقة' }, { label: 'المبلغ', kind: 'money' }, { label: 'المرجع', kind: 'ltr' }, { label: 'الفرع' }, { label: 'بواسطة' }],
          rows: row.collections.map((c) => ({ cells: [iso(c.createdAt), METHOD[c.method] ?? c.method, money(c.amount), c.reference, c.branch?.name ?? null, c.createdByName], open: { kind: 'collection' as const, id: c.id } })),
          empty: 'لا توجد تحصيلات من الفروع.',
        },
        {
          title: 'حركات الصندوق',
          columns: [{ label: 'التاريخ', kind: 'datetime' }, { label: 'الحركة' }, { label: 'المبلغ', kind: 'money' }, { label: 'الصندوق' }, { label: 'بواسطة' }],
          rows: row.cashMovements.map((m) => ({ cells: [iso(m.createdAt), MOVEMENT_LABELS[m.type], money(m.amount), boxName(m.session), m.createdByName], open: { kind: 'movement' as const, id: m.id } })),
          empty: 'لا توجد حركات صندوق.',
        },
        ...(row.paymentTransactions.length
          ? [
              {
                title: 'العمليات الإلكترونية',
                columns: [{ label: 'التاريخ', kind: 'datetime' as const }, { label: 'النوع' }, { label: 'الحالة' }, { label: 'المبلغ', kind: 'money' as const }],
                rows: row.paymentTransactions.map((t) => ({ cells: [iso(t.createdAt), t.type, t.status, money(t.amount)] })),
              },
            ]
          : []),
      ],
      link: { label: 'فتح صفحة الحجز', href: `/bookings/${row.id}` },
    };
  }

  private async movement(actor: CashActor, id: string): Promise<Detail> {
    const row = await this.prisma.cashMovement.findUnique({
      where: { id },
      include: {
        session: { select: { id: true, branchId: true, kind: true, holderName: true, businessDate: true, status: true } },
        booking: { select: { id: true, bookingReference: true, createdByName: true, totalPrice: true, status: true, user: { select: { name: true } } } },
        custody: { select: { id: true, number: true, recipientName: true, purpose: true, amount: true, status: true } },
        advance: { select: { number: true, amount: true, reason: true, user: { select: { name: true } } } },
      },
    });
    if (!row) throw new NotFoundException('الحركة غير موجودة');
    await this.assertBranch(actor, row.session.branchId);
    const [remittance, fixedPayment, employee, cashier] = await Promise.all([
      row.remittanceId ? this.prisma.cashRemittance.findUnique({ where: { id: row.remittanceId }, select: { id: true, number: true, serial: true, status: true, amount: true } }) : null,
      row.fixedPaymentId ? this.prisma.fixedExpensePayment.findUnique({ where: { id: row.fixedPaymentId }, select: { id: true, number: true, period: true, expense: { select: { title: true } } } }) : null,
      row.employeeId ? this.prisma.user.findUnique({ where: { id: row.employeeId }, select: { name: true } }) : null,
      row.cashierSessionId ? this.prisma.cashSession.findUnique({ where: { id: row.cashierSessionId }, select: { id: true, holderName: true, kind: true } }) : null,
    ]);
    const related: Table['rows'] = [];
    if (row.booking) related.push({ cells: ['حجز', row.booking.bookingReference, `${row.booking.user?.name ?? '—'} · باعه ${row.booking.createdByName ?? '—'}`, money(row.booking.totalPrice)], open: { kind: 'booking', id: row.booking.id } });
    if (row.custody) related.push({ cells: ['عهدة', custodyCode(row.custody.number), `${row.custody.recipientName ?? '—'} · ${row.custody.purpose}`, money(row.custody.amount)], open: { kind: 'custody', id: row.custody.id } });
    if (row.advance) related.push({ cells: ['سلفة', `ADV-${row.advance.number}`, `${row.advance.user.name ?? '—'} · ${row.advance.reason}`, money(row.advance.amount)] });
    if (remittance) related.push({ cells: ['توريد', remittance.serial ?? remittanceCode(remittance.number), REMITTANCE_STATUS[remittance.status]?.[0] ?? remittance.status, money(remittance.amount)], open: { kind: 'remittance', id: remittance.id } });
    if (fixedPayment) related.push({ cells: ['مصروف ثابت', `FP-${String(fixedPayment.number).padStart(3, '0')}`, `${fixedPayment.expense.title} · عن ${fixedPayment.period}`, null], open: { kind: 'fixed', id: fixedPayment.id } });
    if (cashier) related.push({ cells: ['صندوق كاشير', null, boxName(cashier), null], open: { kind: 'session', id: cashier.id } });
    const sign = MOVEMENT_SIGN[row.type];
    return {
      title: MOVEMENT_LABELS[row.type],
      subtitle: `${boxName(row.session)} · يوم ${day(row.session.businessDate)}`,
      badge: { label: sign > 0 ? 'وارد للصندوق' : 'صادر من الصندوق', variant: sign > 0 ? 'success' : 'danger' },
      fields: [
        { label: 'المبلغ', value: money(row.amount), kind: 'money' },
        { label: 'الوقت', value: iso(row.createdAt), kind: 'datetime' },
        { label: 'سجّلها', value: row.createdByName },
        { label: 'الصندوق', value: boxName(row.session) },
        { label: 'حالة الصندوق', value: row.session.status === 'OPEN' ? 'مفتوح' : 'مغلق' },
        ...(employee ? [{ label: 'الموظف المستلم', value: employee.name }] : []),
      ],
      tables: [
        { title: 'مرتبطة بها', columns: [{ label: 'النوع' }, { label: 'المرجع', kind: 'ltr' }, { label: 'التفاصيل' }, { label: 'المبلغ', kind: 'money' }], rows: related, empty: 'لا توجد سجلات مرتبطة.' },
        { title: 'الصندوق', columns: [{ label: 'الصندوق' }, { label: 'اليوم', kind: 'date' }], rows: [{ cells: [boxName(row.session), day(row.session.businessDate)], open: { kind: 'session', id: row.session.id } }] },
      ],
    };
  }

  private async collection(actor: CashActor, id: string): Promise<Detail> {
    const row = await this.prisma.bookingCollection.findUnique({
      where: { id },
      include: { branch: { select: { name: true } }, booking: { select: { id: true, bookingReference: true, totalPrice: true, createdByName: true, status: true, user: { select: { name: true, phone: true } } } } },
    });
    if (!row) throw new NotFoundException('التحصيل غير موجود');
    await this.assertBranch(actor, row.branchId);
    return {
      title: `تحصيل ${METHOD[row.method] ?? row.method}`,
      subtitle: `الحجز ${row.booking.bookingReference}`,
      badge: row.method === 'SALARY_DEDUCTION'
        ? { label: 'ليس نقدًا: يُسترد من راتب الموظف (قرار غير محصّل)', variant: 'warning' }
        : { label: row.method === 'CASH' ? 'في الصندوق' : 'يدخل البنك مباشرة', variant: row.method === 'CASH' ? 'success' : 'info' },
      fields: [
        { label: 'المبلغ', value: money(row.amount), kind: 'money' },
        { label: 'الوقت', value: iso(row.createdAt), kind: 'datetime' },
        { label: 'الطريقة', value: METHOD[row.method] ?? row.method },
        { label: 'المرجع', value: row.reference, kind: 'ltr' },
        { label: 'حصّله', value: row.createdByName },
        { label: 'الفرع', value: row.branch?.name ?? null },
      ],
      tables: [
        {
          title: 'الحجز',
          columns: [{ label: 'رقم الحجز', kind: 'ltr' }, { label: 'العميل' }, { label: 'الموظف' }, { label: 'الإجمالي', kind: 'money' }, { label: 'الحالة' }],
          rows: [{ cells: [row.booking.bookingReference, row.booking.user?.name ?? null, row.booking.createdByName, money(row.booking.totalPrice), BOOKING_STATUS[row.booking.status]?.[0] ?? row.booking.status], open: { kind: 'booking', id: row.booking.id } }],
        },
      ],
    };
  }

  private async remittance(actor: CashActor, id: string): Promise<Detail> {
    const row = await this.prisma.cashRemittance.findUnique({
      where: { id },
      include: {
        branch: { select: { name: true } },
        sessions: { include: { session: { select: { id: true, businessDate: true, openingBalance: true, countedCash: true, difference: true, closedByName: true } } } },
        attachments: { select: { fileName: true } },
      },
    });
    if (!row) throw new NotFoundException('التوريد غير موجود');
    await this.assertBranch(actor, row.branchId, row.cityId);
    const drawers = await Promise.all(
      row.sessions
        .sort((a, b) => a.session.businessDate.getTime() - b.session.businessDate.getTime())
        .map(async (link) => ({ session: link.session, net: sar(await this.cash.sessionNet(this.prisma, link.session)) })),
    );
    return {
      title: `التوريد ${row.serial ?? remittanceCode(row.number)}`,
      subtitle: `${row.branch?.name ?? 'صندوق المدينة'} · عن ${day(row.fromDate)}${row.toDate.getTime() !== row.fromDate.getTime() ? ` إلى ${day(row.toDate)}` : ''}`,
      badge: badge(REMITTANCE_STATUS, row.status),
      fields: [
        { label: 'المبلغ المعلن', value: money(row.amount), kind: 'money' },
        { label: 'المستلم', value: money(row.receivedAmount), kind: 'money' },
        { label: 'الفرق', value: money(row.difference), kind: 'money' },
        { label: 'الطريقة', value: METHOD[row.method] ?? row.method },
        { label: 'أنشأه', value: row.createdByName },
        { label: 'تاريخ الإنشاء', value: iso(row.createdAt), kind: 'datetime' },
        { label: 'أكّده', value: row.confirmedByName ? `${row.confirmedByName}${row.confirmedVia ? ` · ${row.confirmedVia}` : ''}` : null },
        { label: 'تاريخ التأكيد', value: iso(row.confirmedAt), kind: 'datetime' },
        ...(row.note ? [{ label: 'ملاحظة', value: row.note }] : []),
        ...(row.rejectReason ? [{ label: 'سبب الرفض', value: row.rejectReason }] : []),
        ...(row.justification ? [{ label: 'التبرير', value: `${row.justification}${row.justifiedByName ? ` · ${row.justifiedByName}` : ''}` }] : []),
        ...(row.cancelReason ? [{ label: 'سبب الإلغاء', value: row.cancelReason }] : []),
        { label: 'المرفقات', value: row.attachments.length ? row.attachments.map((a) => a.fileName).join('، ') : 'لا يوجد' },
      ],
      tables: [
        {
          title: 'الصناديق التي يحملها',
          columns: [{ label: 'اليوم', kind: 'date' }, { label: 'الافتتاح', kind: 'money' }, { label: 'المعدود', kind: 'money' }, { label: 'الفرق', kind: 'money' }, { label: 'صافي اليوم', kind: 'money' }, { label: 'أقفله' }],
          rows: drawers.map(({ session, net }) => ({
            cells: [day(session.businessDate), money(session.openingBalance), money(session.countedCash), money(session.difference), net, session.closedByName],
            open: { kind: 'session', id: session.id },
          })),
          empty: 'لا توجد صناديق.',
        },
      ],
      link: { label: 'فتح صفحة التوريدات', href: '/remittances' },
    };
  }

  private async general(actor: CashActor, id: string): Promise<Detail> {
    const row = await this.prisma.generalExpense.findUnique({
      where: { id },
      include: { branch: { select: { name: true } }, trip: { select: { tripCode: true } }, attachments: { select: { fileName: true } } },
    });
    if (!row) throw new NotFoundException('المصروف غير موجود');
    await this.assertBranch(actor, row.branchId, row.cityId);
    return {
      title: `المصروف EX-${String(row.number).padStart(3, '0')}`,
      subtitle: `${CATEGORY[row.category] ?? row.category} · ${row.branch?.name ?? 'الإدارة العامة'}`,
      badge: row.voidedAt
        ? { label: 'ملغى', variant: 'danger' }
        : row.status === 'PENDING_APPROVAL'
          ? { label: 'بانتظار الاعتماد', variant: 'warning' }
          : row.status === 'REJECTED'
            ? { label: 'مرفوض', variant: 'danger' }
            : { label: 'مسجّل', variant: 'success' },
      fields: [
        { label: 'المبلغ', value: money(row.amount), kind: 'money' },
        { label: 'منها ضريبة', value: money(row.vat), kind: 'money' },
        { label: 'فاتورة ضريبية', value: row.hasTaxInvoice ? 'نعم' : 'لا' },
        { label: 'الطريقة', value: METHOD[row.method] ?? row.method },
        { label: 'تاريخ الصرف', value: day(row.spentOn), kind: 'date' },
        { label: 'المورد', value: row.supplierName },
        { label: 'الوصف', value: row.description },
        { label: 'ملاحظات', value: row.notes },
        { label: 'الرحلة', value: row.trip?.tripCode ?? null, kind: 'ltr' },
        { label: 'سجّله', value: `${row.createdByName ?? '—'} · ${day(row.createdAt)}` },
        ...(row.voidedAt ? [{ label: 'أُلغي', value: `${row.voidedByName ?? '—'} · ${row.voidReason ?? ''}` }] : []),
        { label: 'المرفقات', value: row.attachments.length ? row.attachments.map((a) => a.fileName).join('، ') : 'لا يوجد' },
      ],
      tables: [],
      link: { label: 'فتح المصروفات العامة', href: '/expenses' },
    };
  }

  private async fixed(actor: CashActor, id: string): Promise<Detail> {
    const row = await this.prisma.fixedExpensePayment.findUnique({
      where: { id },
      include: { branch: { select: { name: true } }, expense: { select: { id: true, title: true, category: true, amount: true, cycle: true, dueDay: true, branchId: true } } },
    });
    if (!row) throw new NotFoundException('الدفعة غير موجودة');
    await this.assertBranch(actor, row.branchId ?? row.expense.branchId);
    const others = await this.prisma.fixedExpensePayment.findMany({ where: { expenseId: row.expense.id }, orderBy: { paidOn: 'desc' }, take: 12, select: { id: true, number: true, period: true, amount: true, paidOn: true, source: true, voidedAt: true } });
    return {
      title: `دفعة FP-${String(row.number).padStart(3, '0')}`,
      subtitle: `${row.expense.title} · عن ${row.period}`,
      badge: row.voidedAt ? { label: 'ملغاة', variant: 'danger' } : { label: 'مدفوعة', variant: 'success' },
      fields: [
        { label: 'المبلغ', value: money(row.amount), kind: 'money' },
        { label: 'تاريخ الدفع', value: day(row.paidOn), kind: 'date' },
        { label: 'مصدر الدفع', value: METHOD[row.source] ?? row.source },
        { label: 'الفرع', value: row.branch?.name ?? null },
        { label: 'البند', value: CATEGORY[row.expense.category] ?? row.expense.category },
        { label: 'المبلغ المستحق للدورة', value: money(row.expense.amount), kind: 'money' },
        { label: 'سجّلها', value: row.createdByName },
        { label: 'ملاحظة', value: row.note },
      ],
      tables: [
        {
          title: 'آخر دفعات هذا المصروف',
          columns: [{ label: 'المرجع', kind: 'ltr' }, { label: 'عن' }, { label: 'تاريخ الدفع', kind: 'date' }, { label: 'المصدر' }, { label: 'المبلغ', kind: 'money' }, { label: 'الحالة' }],
          rows: others.map((p) => ({ cells: [`FP-${String(p.number).padStart(3, '0')}`, p.period, day(p.paidOn), METHOD[p.source] ?? p.source, money(p.amount), p.voidedAt ? 'ملغاة' : 'مدفوعة'], open: { kind: 'fixed', id: p.id } })),
        },
      ],
      link: { label: 'فتح المصاريف الثابتة', href: '/fixed-expenses' },
    };
  }

  private async posting(actor: CashActor, id: string): Promise<Detail> {
    const row = await this.prisma.tripProfitPosting.findUnique({
      where: { id },
      include: { trip: { select: { id: true, tripCode: true, origin: true, destination: true, departureTime: true } } },
    });
    if (!row) throw new NotFoundException('الترحيل غير موجود');
    await this.assertBranch(actor, row.columnKey);
    await assertTripUnlocked(this.prisma, actor, row.tripId);
    const [postings, bookings] = await Promise.all([
      this.prisma.tripProfitPosting.findMany({ where: { tripId: row.tripId }, orderBy: { postedAt: 'asc' } }),
      this.prisma.booking.findMany({
        where: { tripId: row.tripId, branchId: row.columnKey },
        orderBy: { createdAt: 'asc' },
        select: { id: true, bookingReference: true, createdByName: true, status: true, totalPrice: true, user: { select: { name: true } }, _count: { select: { passengers: { where: { cancelled: false } } } } },
      }),
    ]);
    return {
      title: `ربح الرحلة ${row.trip.tripCode}`,
      subtitle: `${row.trip.origin} ← ${row.trip.destination} · ${row.columnName}`,
      badge: row.kind === 'ADJUSTMENT' ? { label: 'تسوية', variant: 'warning' } : { label: 'إغلاق الحساب', variant: 'info' },
      fields: [
        { label: 'إيراد الفرع منها', value: money(row.revenue), kind: 'money' },
        { label: 'تكاليف الفرع منها', value: money(row.costs), kind: 'money' },
        { label: 'صافي الربح', value: money(row.net), kind: 'money' },
        { label: 'موعد الرحلة', value: iso(row.trip.departureTime), kind: 'datetime' },
        { label: 'تاريخ الترحيل', value: iso(row.postedAt), kind: 'datetime' },
        { label: 'رحّله', value: row.postedByName },
      ],
      tables: [
        {
          title: 'توزيع ربح الرحلة على الفروع',
          columns: [{ label: 'الجهة' }, { label: 'النوع' }, { label: 'التاريخ', kind: 'date' }, { label: 'الإيراد', kind: 'money' }, { label: 'التكاليف', kind: 'money' }, { label: 'الصافي', kind: 'money' }],
          rows: postings.map((p) => ({ cells: [p.columnName, p.kind === 'ADJUSTMENT' ? 'تسوية' : 'إغلاق', day(p.postedAt), money(p.revenue), money(p.costs), money(p.net)] })),
        },
        {
          title: 'حجوزات الفرع على الرحلة',
          columns: [{ label: 'رقم الحجز', kind: 'ltr' }, { label: 'العميل' }, { label: 'الموظف' }, { label: 'الركاب' }, { label: 'الإجمالي', kind: 'money' }, { label: 'الحالة' }],
          rows: bookings.map((b) => ({ cells: [b.bookingReference, b.user?.name ?? null, b.createdByName, b._count.passengers, money(b.totalPrice), BOOKING_STATUS[b.status]?.[0] ?? b.status], open: { kind: 'booking', id: b.id } })),
          empty: 'لا توجد حجوزات للفرع على هذه الرحلة.',
        },
      ],
      link: { label: 'فتح حساب الرحلة', href: `/trip-accounts/${row.trip.id}` },
    };
  }

  private async custody(actor: CashActor, id: string): Promise<Detail> {
    const row = await this.prisma.custody.findUnique({
      where: { id },
      include: {
        branch: { select: { name: true } },
        trip: { select: { tripCode: true } },
        issuedSession: { select: { id: true, kind: true, holderName: true, businessDate: true } },
        expenses: { orderBy: { spentOn: 'asc' }, include: { category: { select: { name: true } } } },
        movements: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!row) throw new NotFoundException('العهدة غير موجودة');
    await this.assertBranch(actor, row.branchId);
    return {
      title: `العهدة ${custodyCode(row.number)}`,
      subtitle: `${row.recipientName ?? '—'}${row.recipientJob ? ` · ${row.recipientJob}` : ''} · ${row.branch.name}`,
      badge: row.status === 'OPEN' ? { label: 'مفتوحة', variant: 'warning' } : { label: 'مسوّاة', variant: 'success' },
      fields: [
        { label: 'المبلغ', value: money(row.amount), kind: 'money' },
        { label: 'المصروف منها', value: money(row.spentAmount), kind: 'money' },
        { label: 'المُرجَع', value: money(row.returnedAmount), kind: 'money' },
        { label: 'الغرض', value: row.purpose },
        { label: 'الرحلة', value: row.trip?.tripCode ?? null, kind: 'ltr' },
        { label: 'صرفها', value: `${row.issuedByName ?? '—'} · ${boxName(row.issuedSession)}` },
        { label: 'تاريخ الصرف', value: iso(row.issuedAt), kind: 'datetime' },
        { label: 'سوّاها', value: row.settledByName },
        { label: 'تاريخ التسوية', value: iso(row.settledAt), kind: 'datetime' },
        { label: 'ملاحظة التسوية', value: row.settlementNote },
      ],
      tables: [
        {
          title: 'مصروفات العهدة',
          columns: [{ label: 'التاريخ', kind: 'date' }, { label: 'البند' }, { label: 'المورد' }, { label: 'المبلغ', kind: 'money' }, { label: 'ملاحظات' }, { label: 'الحالة' }],
          rows: row.expenses.map((e) => ({ cells: [day(e.spentOn), e.category.name, e.supplierName, money(e.amount), e.notes, e.voidedAt ? `ملغى: ${e.voidReason ?? ''}` : 'مسجّل'] })),
          empty: 'لم تُسجّل مصروفات عليها.',
        },
        {
          title: 'حركات الصندوق',
          columns: [{ label: 'التاريخ', kind: 'datetime' }, { label: 'الحركة' }, { label: 'المبلغ', kind: 'money' }, { label: 'بواسطة' }],
          rows: row.movements.map((m) => ({ cells: [iso(m.createdAt), MOVEMENT_LABELS[m.type], money(m.amount), m.createdByName], open: { kind: 'movement', id: m.id } })),
        },
      ],
      link: { label: 'فتح الصندوق والعهد', href: `/cash?branch=${row.branchId}` },
    };
  }

  private async session(actor: CashActor, id: string): Promise<Detail> {
    const box = await this.box(id);
    await this.assertBranch(actor, box.branchId);
    return {
      title: box.name,
      subtitle: `يوم ${box.businessDate}`,
      badge: box.status === 'OPEN' ? { label: 'مفتوح', variant: 'success' } : { label: 'مغلق', variant: 'neutral' },
      fields: [
        { label: 'فتحه', value: box.openedBy },
        { label: 'وقت الفتح', value: box.openedAt, kind: 'datetime' },
        { label: 'أقفله', value: box.closedBy },
        { label: 'وقت الإقفال', value: box.closedAt, kind: 'datetime' },
        ...box.lines.map((line) => ({ label: line.label, value: line.amount, kind: 'money' as const })),
        { label: box.status === 'OPEN' ? 'المفترض في الصندوق الآن' : 'المتوقع عند الإقفال', value: box.expected, kind: 'money' },
        { label: 'المعدود', value: box.counted, kind: 'money' },
        { label: 'الفرق', value: box.difference, kind: 'money' },
        ...(box.openingNote ? [{ label: 'ملاحظة الافتتاح', value: box.openingNote }] : []),
        ...(box.closeNote ? [{ label: 'ملاحظة الإقفال', value: box.closeNote }] : []),
      ],
      tables: [this.movementsTable(box.movements)],
    };
  }

  private movementsTable(movements: Awaited<ReturnType<BranchStatementDetailsService['box']>>['movements']): Table {
    return {
      title: 'حركات الصندوق',
      columns: [{ label: 'الوقت', kind: 'datetime' }, { label: 'الحركة' }, { label: 'المرجع', kind: 'ltr' }, { label: 'وارد', kind: 'money' }, { label: 'صادر', kind: 'money' }, { label: 'الرصيد', kind: 'money' }, { label: 'بواسطة' }],
      rows: movements.map((m) => ({ cells: [m.at, m.label, m.reference, m.amountIn || null, m.amountOut || null, m.balance, m.by], open: { kind: 'movement', id: m.id } })),
      empty: 'لا توجد حركات بعد.',
    };
  }

  /**
   * For each drawer movement: where its cash came from or went to (the customer, the supplier, the employee…) and why
   * (the booking and its trip, the expense and its item, the voucher's description), so a box's log reads on its own.
   */
  async movementSources(ids: string[]): Promise<Map<string, { source: string | null; reason: string | null }>> {
    const result = new Map<string, { source: string | null; reason: string | null }>();
    if (ids.length === 0) return result;
    const rows = await this.prisma.cashMovement.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        type: true,
        employeeId: true,
        generalExpenseId: true,
        tripAccountEntryId: true,
        fixedPaymentId: true,
        voucherId: true,
        marketerSettlementId: true,
        cashierSessionId: true,
        remittanceId: true,
        handoverId: true,
        booking: { select: { bookingReference: true, user: { select: { name: true, phone: true } }, trip: { select: { tripCode: true, origin: true, destination: true } } } },
        stayBooking: { select: { reference: true, user: { select: { name: true, phone: true } }, hotel: { select: { name: true } } } },
        custody: { select: { number: true, recipientName: true, purpose: true, trip: { select: { tripCode: true } } } },
        advance: { select: { number: true, reason: true, user: { select: { name: true } } } },
      },
    });
    const ofIds = (pick: (row: (typeof rows)[number]) => string | null) => [...new Set(rows.map(pick).filter((value): value is string => !!value))];
    const [generals, entries, fixeds, vouchers, settlements, employees, cashierBoxes] = await Promise.all([
      this.prisma.generalExpense.findMany({ where: { id: { in: ofIds((r) => r.generalExpenseId) } }, select: { id: true, number: true, category: true, description: true, supplierName: true, trip: { select: { tripCode: true } } } }),
      this.prisma.tripAccountEntry.findMany({ where: { id: { in: ofIds((r) => r.tripAccountEntryId) } }, select: { id: true, supplierName: true, notes: true, chargedTo: true, category: { select: { name: true } }, ...ENTRY_BOX_INCLUDE } }),
      this.prisma.fixedExpensePayment.findMany({ where: { id: { in: ofIds((r) => r.fixedPaymentId) } }, select: { id: true, period: true, expense: { select: { title: true, lessorName: true } } } }),
      this.prisma.financeVoucher.findMany({ where: { id: { in: ofIds((r) => r.voucherId) } }, select: { id: true, code: true, partyName: true, description: true } }),
      this.prisma.marketerSettlement.findMany({ where: { id: { in: ofIds((r) => r.marketerSettlementId) } }, select: { id: true, number: true, marketer: { select: { name: true, code: true } } } }),
      this.prisma.user.findMany({ where: { id: { in: ofIds((r) => r.employeeId) } }, select: { id: true, name: true } }),
      this.prisma.cashSession.findMany({ where: { id: { in: ofIds((r) => r.cashierSessionId) } }, select: { id: true, holderName: true } }),
    ]);
    const customer = (user: { name: string | null; phone: string } | null | undefined) => (user ? [user.name, user.phone].filter(Boolean).join(' · ') : null);
    const join = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join(' · ') || null;
    for (const m of rows) {
      let source: string | null = null;
      let reason: string | null = null;
      if (m.booking) {
        source = customer(m.booking.user);
        const trip = m.booking.trip ? `رحلة ${m.booking.trip.tripCode} (${m.booking.trip.origin} ← ${m.booking.trip.destination})` : null;
        reason = join(`${m.type === 'BOOKING_REFUND' ? 'استرجاع حجز' : 'تحصيل حجز'} ${m.booking.bookingReference}`, trip, m.custody ? `عبر عهدة ${custodyCode(m.custody.number)} (${m.custody.recipientName ?? '—'})` : null);
      } else if (m.stayBooking) {
        source = customer(m.stayBooking.user);
        reason = join(`${m.type === 'BOOKING_REFUND' ? 'استرجاع سكن' : 'تحصيل سكن'} ${m.stayBooking.reference}`, m.stayBooking.hotel?.name);
      } else if (m.generalExpenseId) {
        const e = generals.find((row) => row.id === m.generalExpenseId);
        source = e?.supplierName ?? null;
        reason = e ? join(`مصروف عام #${e.number}`, CATEGORY[e.category] ?? e.category, e.description, e.trip ? `رحلة ${e.trip.tripCode}` : null) : 'مصروف عام';
      } else if (m.tripAccountEntryId) {
        const e = entries.find((row) => row.id === m.tripAccountEntryId);
        // A payment to a hotel or a bus company names it even when nobody typed it.
        source = e ? entryPartyName(e) : null;
        reason = e ? join(e.chargedTo === 'HOTEL' ? 'مدفوع للفندق عن رحلة' : e.chargedTo === 'BUS_COMPANY' ? 'مدفوع لشركة الباصات عن رحلة' : 'مصروف رحلة', e.category.name, e.trip ? `رحلة ${e.trip.tripCode}` : null, e.notes) : 'مصروف رحلة';
      } else if (m.fixedPaymentId) {
        const e = fixeds.find((row) => row.id === m.fixedPaymentId);
        source = e?.expense.lessorName ?? null;
        reason = e ? join('مصروف ثابت', e.expense.title, `عن ${e.period}`) : 'مصروف ثابت';
      } else if (m.voucherId) {
        const v = vouchers.find((row) => row.id === m.voucherId);
        source = v?.partyName ?? null;
        reason = v ? join(`سند ${v.code}`, v.description) : 'سند';
      } else if (m.marketerSettlementId) {
        const s = settlements.find((row) => row.id === m.marketerSettlementId);
        source = s ? `${s.marketer.name} (${s.marketer.code})` : null;
        reason = 'تسليم عهدة مسوّق';
      } else if (m.advance) {
        source = m.advance.user?.name ?? null;
        reason = join(m.type === 'ADVANCE_REPAYMENT' ? 'سداد سلفة' : 'سلفة', m.advance.reason);
      } else if (m.custody) {
        source = m.custody.recipientName;
        reason = join(`${m.type === 'TRIP_INCOME' ? 'إيراد رحلة من عهدة' : 'عهدة'} ${custodyCode(m.custody.number)}`, m.custody.purpose, m.custody.trip ? `رحلة ${m.custody.trip.tripCode}` : null);
      } else if (m.employeeId) {
        source = employees.find((row) => row.id === m.employeeId)?.name ?? null;
        reason = 'صرف راتب أو مستحقات';
      } else if (m.cashierSessionId) {
        const box = cashierBoxes.find((row) => row.id === m.cashierSessionId);
        source = box ? `صندوق ${box.holderName ?? 'كاشير'}` : null;
        reason = m.type === 'CASHIER_FLOAT' ? 'رصيد افتتاح صندوق الكاشير' : 'نقد مستلم من الكاشير';
      } else if (m.handoverId) {
        reason = m.type === 'CASHIER_HANDOVER_OUT' ? 'تسليم للصندوق الأساسي' : 'تسليم من الكاشير';
      } else if (m.remittanceId) {
        reason = m.type === 'REMITTANCE_RETURN' ? 'إرجاع توريد ملغى' : 'توريد للمالك أو البنك';
      }
      result.set(m.id, { source, reason });
    }
    return result;
  }

  /** One drawer with its running balance from its opening, every movement, and the totals it closes on. */
  async box(id: string) {
    const session = await this.prisma.cashSession.findUnique({
      where: { id },
      include: {
        movements: {
          orderBy: { createdAt: 'asc' },
          include: { booking: { select: { bookingReference: true } }, custody: { select: { number: true, recipientName: true } } },
        },
      },
    });
    if (!session) throw new NotFoundException('الصندوق غير موجود');
    const sources = await this.movementSources(session.movements.map((m) => m.id));
    const remittances = await this.prisma.cashRemittance.findMany({
      where: { id: { in: session.movements.map((m) => m.remittanceId).filter((value): value is string => !!value) } },
      select: { id: true, number: true, serial: true },
    });
    const cashiers = await this.prisma.cashSession.findMany({
      where: { id: { in: session.movements.map((m) => m.cashierSessionId).filter((value): value is string => !!value) } },
      select: { id: true, holderName: true },
    });
    // A handover names its cashier, the treasurer who received it, and any shortage (a custody) or surplus.
    const handovers = await this.prisma.cashHandover.findMany({
      where: { id: { in: session.movements.map((m) => m.handoverId).filter((value): value is string => !!value) } },
      select: { id: true, number: true, cashierName: true, receivedByName: true, declaredAmount: true, receivedAmount: true, shortage: true, surplus: true },
    });
    const handoverParty = (h: (typeof handovers)[number]) =>
      [
        `الكاشير ${h.cashierName ?? '—'}`,
        `استلمه ${h.receivedByName ?? '—'}`,
        `مسلَّم ${sar(halalas(h.declaredAmount))} · مستلم ${sar(halalas(h.receivedAmount ?? 0))}`,
        halalas(h.shortage ?? 0) > 0 ? `عجز ${sar(halalas(h.shortage ?? 0))} عهدة على الكاشير` : null,
        halalas(h.surplus ?? 0) > 0 ? `زيادة ${sar(halalas(h.surplus ?? 0))}` : null,
      ].filter(Boolean).join(' · ');
    const b = await this.cash.balanceOf(this.prisma, session);
    let running = halalas(session.openingBalance);
    const movements = session.movements.map((m) => {
      const amount = halalas(m.amount);
      const sign = MOVEMENT_SIGN[m.type];
      running += sign * amount;
      const remittance = remittances.find((r) => r.id === m.remittanceId);
      const cashier = cashiers.find((c) => c.id === m.cashierSessionId);
      const handover = handovers.find((h) => h.id === m.handoverId);
      return {
        id: m.id,
        at: m.createdAt.toISOString(),
        type: m.type,
        label: MOVEMENT_LABELS[m.type],
        reference: m.booking?.bookingReference ?? (m.custody ? custodyCode(m.custody.number) : remittance ? (remittance.serial ?? remittanceCode(remittance.number)) : handover ? handoverCode(handover.number) : null),
        party: m.custody?.recipientName ?? (handover ? handoverParty(handover) : cashier ? `صندوق ${cashier.holderName ?? 'كاشير'}` : (sources.get(m.id)?.source ?? null)),
        /** Where the cash came from or went to, and why: the booking and its customer, the expense, the voucher… */
        source: sources.get(m.id)?.source ?? null,
        reason: sources.get(m.id)?.reason ?? null,
        amountIn: sign > 0 ? sar(amount) : 0,
        amountOut: sign < 0 ? sar(amount) : 0,
        balance: sar(running),
        by: m.createdByName,
      };
    });
    const lines = [
      { key: 'opening', label: 'رصيد الافتتاح', amount: sar(b.opening) },
      { key: 'receipts', label: 'تحصيل نقدي', amount: sar(b.receipts) },
      { key: 'refunds', label: 'استرجاعات', amount: -sar(b.refunds) },
      { key: 'custody', label: 'عهد (صرف − إرجاع)', amount: -sar(b.custodyIssued - b.custodyReturned) },
      { key: 'advances', label: 'سلف (صرف − سداد)', amount: -sar(b.advancesIssued - b.advancesRepaid) },
      { key: 'salaries', label: 'رواتب', amount: -sar(b.salariesPaid) },
      { key: 'expenses', label: 'مصاريف', amount: -sar(b.expensesPaid) },
      { key: 'remitted', label: 'مورَّد', amount: -sar(b.remitted) },
      { key: 'floats', label: 'عهد افتتاح للكاشير', amount: -sar(b.cashierFloats) },
      { key: 'handovers', label: 'مستلم من الكاشير', amount: sar(b.cashierHandovers) },
      { key: 'handedOver', label: 'مسلَّم للصندوق الأساسي', amount: -sar(b.handedOver) },
      { key: 'vouchers', label: 'سندات قبض وصرف (قبض − صرف)', amount: sar(b.vouchersIn - b.vouchersOut) },
    ].filter((line) => line.key === 'opening' || line.amount !== 0);
    return {
      id: session.id,
      branchId: session.branchId,
      kind: session.kind,
      name: boxName(session),
      holder: session.holderName,
      holderId: session.holderId,
      status: session.status,
      businessDate: day(session.businessDate)!,
      openedAt: iso(session.openedAt),
      openedBy: session.openedByName,
      openingNote: session.openingNote,
      closedAt: iso(session.closedAt),
      closedBy: session.closedByName,
      closeNote: session.closeNote,
      lines,
      receiptCount: session.movements.filter((m) => m.type === 'BOOKING_RECEIPT').length,
      expected: sar(b.expected),
      counted: money(session.countedCash),
      difference: money(session.difference),
      movements,
    };
  }

  /**
   * The drawer window: the branch's latest main box and its history, the cashiers' boxes (open now, or handed in to that
   * main box), and the custodies still open, each read live.
   */
  async drawer(actor: CashActor, branchId: string) {
    await this.assertBranch(actor, branchId);
    const branch = await this.prisma.branch.findUnique({ where: { id: branchId }, select: { id: true, name: true } });
    if (!branch) throw new NotFoundException('الفرع غير موجود');
    const main = await this.prisma.cashSession.findFirst({ where: { branchId, kind: 'MAIN' }, orderBy: { openedAt: 'desc' }, select: { id: true } });
    const [cashierIds, history, custodies] = await Promise.all([
      this.prisma.cashSession.findMany({
        where: { branchId, kind: 'CASHIER', OR: [{ status: 'OPEN' }, ...(main ? [{ mainSessionId: main.id }] : [])] },
        orderBy: { openedAt: 'asc' },
        select: { id: true },
      }),
      this.prisma.cashSession.findMany({
        where: { branchId },
        orderBy: { openedAt: 'desc' },
        take: 30,
        select: { id: true, kind: true, holderName: true, status: true, businessDate: true, openingBalance: true, countedCash: true, difference: true, openedByName: true, closedByName: true },
      }),
      this.prisma.custody.findMany({
        where: { branchId, status: 'OPEN' },
        orderBy: { issuedAt: 'asc' },
        select: { id: true, number: true, recipientName: true, purpose: true, amount: true, issuedAt: true, issuedByName: true, trip: { select: { tripCode: true } } },
      }),
    ]);
    return {
      branch,
      main: main ? await this.box(main.id) : null,
      cashiers: await Promise.all(cashierIds.map((row) => this.box(row.id))),
      history: history.map((row) => ({
        id: row.id,
        name: boxName(row),
        kind: row.kind,
        status: row.status,
        businessDate: day(row.businessDate),
        opening: money(row.openingBalance),
        counted: money(row.countedCash),
        difference: money(row.difference),
        openedBy: row.openedByName,
        closedBy: row.closedByName,
      })),
      custodies: custodies.map((row) => ({
        id: row.id,
        code: custodyCode(row.number),
        recipient: row.recipientName,
        purpose: row.purpose,
        trip: row.trip?.tripCode ?? null,
        amount: money(row.amount),
        issuedAt: iso(row.issuedAt),
        issuedBy: row.issuedByName,
      })),
    };
  }
}
