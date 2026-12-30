import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { hiddenJourneyIds } from '../../common/utils/trip-account-lock.util';
import { CashMovementType, Prisma } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { branchLimitOf, FINANCE_ALL_BRANCHES, scopedBranchIds } from '../../common/utils/branch-scope.util';
import { decisionClosure, halalas, netBookingFigures, SALARY_DEDUCTION_LABEL, WAIVER_LABEL } from '../../common/utils/payment.util';
import { riyadhDaysRange } from '../../common/utils/time.util';
import { CashActor, CashService, custodyCode } from '../cash/cash.service';
import { remittanceCode, TRANSFER_KIND_LABELS } from './remittances.service';
import { POINT_AREA_SELECT, bookingRoute } from '../../common/utils/booking-route.util';
import { SettlementService } from './settlement.service';

const RIYADH_MS = 3 * 3_600_000;
const sar = (value: number) => Math.round(value) / 100;
const money = (value: Prisma.Decimal | number | null | undefined) => halalas(value ?? 0);
const riyadhMonth = (at: Date) => new Date(at.getTime() + RIYADH_MS).toISOString().slice(0, 7);
const dateOnly = (at: Date) => at.toISOString().slice(0, 10);

/** How each drawer movement reads on the statement, and which way it moves the branch's cash. */
const MOVEMENTS: Partial<Record<CashMovementType, { label: string; sign: 1 | -1; group: 'receipts' | 'refunds' | 'custody' | 'advances' | 'salaries' | 'expenses' | 'remitted' }>> = {
  BOOKING_RECEIPT: { label: 'تحصيل حجز نقدًا', sign: 1, group: 'receipts' },
  BOOKING_REFUND: { label: 'استرجاع لعميل', sign: -1, group: 'refunds' },
  CUSTODY_ISSUE: { label: 'صرف عهدة', sign: -1, group: 'custody' },
  CUSTODY_RETURN: { label: 'إرجاع من عهدة', sign: 1, group: 'custody' },
  ADVANCE_ISSUE: { label: 'سلفة موظف', sign: -1, group: 'advances' },
  ADVANCE_REPAYMENT: { label: 'سداد سلفة', sign: 1, group: 'advances' },
  SALARY_PAYMENT: { label: 'صرف راتب أو مستحقات', sign: -1, group: 'salaries' },
  EXPENSE_PAYMENT: { label: 'صرف مصروف (ثابت أو تشغيلي)', sign: -1, group: 'expenses' },
  EXPENSE_REVERSAL: { label: 'إلغاء سداد مصروف', sign: 1, group: 'expenses' },
  REMITTANCE_OUT: { label: 'توريد لصندوق المدينة أو البنك', sign: -1, group: 'remitted' },
  REMITTANCE_RETURN: { label: 'إرجاع توريد ملغى', sign: 1, group: 'remitted' },
  // Cash between the branch and its city box: counted with what the branch handed over (a funding lowers it).
  CITY_FUNDING_IN: { label: 'تمويل من صندوق المدينة', sign: 1, group: 'remitted' },
  CITY_TRANSFER_OUT: { label: 'توريد لصندوق المدينة', sign: -1, group: 'remitted' },
  VOUCHER_IN: { label: 'سند قبض نقدي (أو إلغاء سند صرف)', sign: 1, group: 'receipts' },
  VOUCHER_OUT: { label: 'سند صرف نقدي (أو إلغاء سند قبض)', sign: -1, group: 'expenses' },
  TRIP_INCOME: { label: 'إيراد رحلة نقدي من عهدة', sign: 1, group: 'receipts' },
  // CASHIER_FLOAT, CASHIER_HANDOVER and CASHIER_HANDOVER_OUT move cash between the branch's own boxes, so the statement leaves them out.
};
const COLLECTION_LABELS: Record<string, string> = { NETWORK: 'تحصيل حجز شبكة / مدى', TRANSFER: 'تحصيل حجز تحويل بنكي' };
const REMITTANCE_STATUS: Record<string, string> = { PENDING: 'بانتظار التأكيد', RECEIVED: 'مستلَم', MATCHED: 'مطابق', DIFFERENCE: 'فيه فرق', REJECTED: 'مرفوض' };
const EXPENSE_CATEGORY: Record<string, string> = {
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
const METHOD_LABELS: Record<string, string> = { CASH: 'نقدًا', NETWORK: 'شبكة', TRANSFER: 'تحويل', BANK_DEPOSIT: 'إيداع بنكي', CASH_HANDOVER: 'تسليم نقدي', BANK_TRANSFER: 'تحويل بنكي', BRANCH_CASH: 'من صندوق الفرع', OWNER_PERSONAL: 'من المالك' };

type Totals = { receipts: number; bank: number; refunds: number; custody: number; advances: number; salaries: number; expenses: number; remitted: number; differences: number };
const zero = (): Totals => ({ receipts: 0, bank: 0, refunds: 0, custody: 0, advances: 0, salaries: 0, expenses: 0, remitted: 0, differences: 0 });

/**
 * كشف حساب المكاتب: one branch's account over a period, like the hotel and bus statements. It shows what the branch
 * collected and paid out of its drawers, what it handed over and what it still holds, where its own expenses went,
 * and its profit as the monthly settlement counts it. Nothing is stored: everything is read live from the records.
 */
@Injectable()
export class BranchStatementService {
  constructor(
    private prisma: PrismaService,
    private cash: CashService,
    private settlement: SettlementService,
  ) {}

  /**
   * Branches the actor may open: every branch for whoever holds the drawers or the finance of every branch (and the owner
   * and an admin), otherwise only their own. Viewing closings or performance alone no longer opens other branches.
   */
  private async visible(actor: CashActor): Promise<string[] | null> {
    const limit = await branchLimitOf(this.prisma, actor, ['cash.all_branches', FINANCE_ALL_BRANCHES]);
    if (limit.all) return null;
    // Every branch of their cities with an all-branches permission, otherwise their own.
    return limit.branchIds.length ? limit.branchIds : limit.branchId ? [limit.branchId] : [];
  }

  async branches(actor: CashActor, cityId?: string | null) {
    const ids = cityId ? await scopedBranchIds(this.prisma, actor, { cityId }, ['cash.all_branches', FINANCE_ALL_BRANCHES]) : await this.visible(actor);
    return this.prisma.branch.findMany({
      where: ids ? { id: { in: ids } } : {},
      orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
      select: { id: true, name: true, code: true, isActive: true, cityId: true, cityRef: { select: { name: true, code: true } } },
    });
  }

  async statement(actor: CashActor, branchId: string, from: string, to: string) {
    const range = riyadhDaysRange(from, to);
    if (!range || from > to) throw new BadRequestException('الفترة غير صحيحة');
    const visible = await this.visible(actor);
    if (visible && !visible.includes(branchId)) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
    const branch = await this.prisma.branch.findUnique({
      where: { id: branchId },
      select: { id: true, name: true, code: true, city: true, address: true, phone: true, isActive: true, manager: { select: { name: true } }, cityId: true, cityRef: { select: { name: true, code: true } } },
    });
    if (!branch) throw new NotFoundException('الفرع غير موجود');
    const days = { gte: new Date(`${from}T00:00:00Z`), lte: new Date(`${to}T00:00:00Z`) };

    const sessions = await this.prisma.cashSession.findMany({
      where: { branchId, businessDate: days },
      select: { id: true, kind: true, status: true, businessDate: true, holderName: true, difference: true, closedAt: true, closedByName: true, countedCash: true, expectedBalance: true },
    });
    const sessionOf = new Map(sessions.map((session) => [session.id, session]));
    // Trips locked by a number to whoever reads this: their profit is on no line and in no total.
    const hidden = await hiddenJourneyIds(this.prisma, actor);
    const [movements, collections, remittances, generals, fixedPayments, postings, waiting, profit, bookings, drawer] = await Promise.all([
      sessions.length
        ? this.prisma.cashMovement.findMany({
            where: { sessionId: { in: [...sessionOf.keys()] }, type: { notIn: ['CASHIER_FLOAT', 'CASHIER_HANDOVER', 'CASHIER_HANDOVER_OUT'] } },
            orderBy: { createdAt: 'asc' },
            select: {
              id: true,
              sessionId: true,
              type: true,
              amount: true,
              createdAt: true,
              createdByName: true,
              remittanceId: true,
              booking: { select: { bookingReference: true } },
              stayBooking: { select: { reference: true } },
              custody: { select: { number: true, recipientName: true } },
            },
          })
        : [],
      this.prisma.bookingCollection.findMany({
        // An edit's two mirrored rows cancel out; the payment itself stays listed where it was taken.
        where: { branchId, createdAt: range, carriedBookingId: null, method: { in: ['NETWORK', 'TRANSFER'] } },
        orderBy: { createdAt: 'asc' },
        select: { id: true, method: true, amount: true, reference: true, createdAt: true, createdByName: true, booking: { select: { bookingReference: true } } },
      }),
      this.prisma.cashRemittance.findMany({
        where: { branchId, createdAt: range, status: { not: 'CANCELLED' } },
        orderBy: { number: 'asc' },
        select: { id: true, number: true, serial: true, kind: true, method: true, amount: true, receivedAmount: true, difference: true, status: true, fromDate: true, toDate: true, createdAt: true, createdByName: true, justification: true, rejectReason: true },
      }),
      this.prisma.generalExpense.findMany({
        where: { branchId, voidedAt: null, status: 'APPROVED', spentOn: days },
        orderBy: { spentOn: 'asc' },
        select: { id: true, number: true, category: true, amount: true, method: true, description: true, supplierName: true, spentOn: true, trip: { select: { tripCode: true } } },
      }),
      this.prisma.fixedExpensePayment.findMany({
        where: { branchId, voidedAt: null, paidOn: days },
        orderBy: { paidOn: 'asc' },
        select: { id: true, number: true, amount: true, period: true, source: true, paidOn: true, expense: { select: { title: true, category: true } } },
      }),
      this.prisma.tripProfitPosting.findMany({
        where: { columnKey: branchId, postedAt: range, ...(hidden.size > 0 && { tripId: { notIn: [...hidden] } }) },
        orderBy: { postedAt: 'asc' },
        select: { id: true, kind: true, revenue: true, costs: true, net: true, postedAt: true, trip: { select: { id: true, tripCode: true, origin: true, destination: true, departureTime: true } } },
      }),
      this.cash.unremittedSessions(this.prisma, branchId),
      this.settlement.branchProfit(branchId, from, to, hidden),
      this.prisma.booking.findMany({
        where: { branchId, createdAt: range },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          bookingReference: true,
          createdAt: true,
          createdByName: true,
          status: true,
          totalPrice: true,
          refundAmount: true,
          externalRefunded: true,
          heldForCustomer: true,
          payment: { select: { amount: true, walletAmount: true, status: true, waivedAmount: true } },
          collections: { select: { amount: true, method: true } },
          cashMovements: { where: { type: 'BOOKING_REFUND' }, select: { amount: true } },
          user: { select: { name: true, phone: true } },
          boardingCity: true,
          dropOffCity: true,
          boardingPointName: true,
          trip: { select: { id: true, tripCode: true, origin: true, destination: true, departureTime: true, boardingPoints: POINT_AREA_SELECT } },
          _count: { select: { passengers: { where: { cancelled: false } } } },
        },
      }),
      this.currentDrawer(branchId),
    ]);

    // The ledger: every drawer movement in time order with the drawer's running net, then the bank-direct collections,
    // which never pass through a drawer and so leave the running net alone.
    const totals = zero();
    const monthly = new Map<string, Totals>();
    const monthOf = (month: string) => monthly.get(month) ?? monthly.set(month, zero()).get(month)!;
    type Entry = { id: string; at: string; month: string; kind: string; label: string; reference: string | null; party: string | null; amountIn: number; amountOut: number; drawer: boolean; by: string | null };
    const entries: Entry[] = [];
    for (const row of movements) {
      const rule = MOVEMENTS[row.type];
      if (!rule) continue;
      const session = sessionOf.get(row.sessionId)!;
      const amount = money(row.amount);
      const month = dateOnly(session.businessDate).slice(0, 7);
      totals[rule.group] += rule.group === 'receipts' ? amount : -rule.sign * amount;
      monthOf(month)[rule.group] += rule.group === 'receipts' ? amount : -rule.sign * amount;
      entries.push({
        id: row.id,
        at: row.createdAt.toISOString(),
        month,
        kind: row.type,
        label: rule.label,
        reference: row.booking?.bookingReference ?? row.stayBooking?.reference ?? (row.custody ? custodyCode(row.custody.number) : null),
        party: row.custody?.recipientName ?? (session.kind === 'CASHIER' ? `صندوق ${session.holderName ?? 'كاشير'}` : null),
        amountIn: rule.sign > 0 ? sar(amount) : 0,
        amountOut: rule.sign < 0 ? sar(amount) : 0,
        drawer: true,
        by: row.createdByName,
      });
    }
    for (const row of collections) {
      const amount = money(row.amount);
      const month = riyadhMonth(row.createdAt);
      totals.bank += amount;
      monthOf(month).bank += amount;
      entries.push({
        id: row.id,
        at: row.createdAt.toISOString(),
        month,
        kind: row.method,
        label: COLLECTION_LABELS[row.method] ?? row.method,
        reference: row.booking.bookingReference,
        party: row.reference,
        amountIn: sar(amount),
        amountOut: 0,
        drawer: false,
        by: row.createdByName,
      });
    }
    entries.sort((a, b) => a.at.localeCompare(b.at));
    let running = 0;
    const ledger = entries.map((entry) => {
      if (entry.drawer) running += Math.round((entry.amountIn - entry.amountOut) * 100);
      return { ...entry, balance: entry.drawer ? sar(running) : null };
    });

    for (const session of sessions) {
      if (session.status !== 'CLOSED') continue;
      const difference = money(session.difference);
      totals.differences += difference;
      monthOf(dateOnly(session.businessDate).slice(0, 7)).differences += difference;
    }

    // What the period's drawers should have handed over, what they did, and what the branch holds right now.
    const cashIn = totals.receipts;
    const cashOut = totals.refunds + totals.custody + totals.advances + totals.salaries + totals.expenses;
    const netCash = cashIn - cashOut;
    const confirmed = remittances.filter((row) => ['RECEIVED', 'MATCHED', 'DIFFERENCE'].includes(row.status));
    const received = confirmed.reduce((sum, row) => sum + money(row.receivedAmount ?? row.amount), 0);
    const pending = remittances.filter((row) => row.status === 'PENDING').reduce((sum, row) => sum + money(row.amount), 0);
    const shortages = remittances.reduce((sum, row) => sum + Math.min(0, money(row.difference)), 0);
    const rejected = remittances.filter((row) => row.status === 'REJECTED').reduce((sum, row) => sum + money(row.amount), 0);
    const holding = waiting.reduce((sum, row) => sum + row.net, 0);

    const months = [...monthly.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, t]) => {
        const out = t.refunds + t.custody + t.advances + t.salaries + t.expenses;
        return { month, receipts: sar(t.receipts), bank: sar(t.bank), refunds: sar(t.refunds), expenses: sar(t.custody + t.advances + t.salaries + t.expenses), remitted: sar(t.remitted), differences: sar(t.differences), net: sar(t.receipts - out) };
      });

    // «غير محصّل بعد الرحلة»: the branch's bookings a manager closed in the period, by salary deduction or waiver. Not cash,
    // not bank: lines of their own, outside receipts, bank and collected.
    const decisionRows = await this.prisma.uncollectedDecision.findMany({
      where: { branchId, status: 'DECIDED', decidedAt: range },
      orderBy: { decidedAt: 'asc' },
      select: { id: true, number: true, mode: true, deducted: true, waived: true, employeeName: true, decidedByName: true, decidedAt: true, note: true, booking: { select: { bookingReference: true } } },
    });
    const salaryDeduction = decisionRows.reduce((sum, row) => sum + money(row.deducted), 0);
    const waivedTotal = decisionRows.reduce((sum, row) => sum + money(row.waived), 0);

    // Each booking the branch sold in the period, with who sold it and what is paid and still owed on it.
    const bookingRows = bookings.map((row) => {
      const net = netBookingFigures(row);
      const closure = decisionClosure(row.payment, row.collections);
      // The booking's own stretch of a multi-city route, the trip's own ends otherwise.
      const own = bookingRoute(row.trip, row);
      return {
        id: row.id,
        reference: row.bookingReference,
        createdAt: row.createdAt.toISOString(),
        employee: row.createdByName,
        customer: row.user?.name ?? null,
        phone: row.user?.phone ?? null,
        status: row.status,
        tripId: row.trip.id,
        tripCode: row.trip.tripCode,
        route: `${own.boardingCity} ← ${own.dropOffCity}`,
        departureTime: row.trip.departureTime.toISOString(),
        passengers: row._count.passengers,
        total: sar(money(row.totalPrice)),
        paid: sar(net.held),
        remaining: sar(net.remaining),
        /** Of paid: charged to an employee's salary; and what was waived (not in paid). Set when a decision closed it. */
        salaryDeducted: sar(closure.salaryDeducted),
        waived: sar(closure.waived),
        closedByDecision: closure.closedByDecision,
        decisionLabel: closure.label,
      };
    });

    // Per employee: what they sold and what they took in, in cash and by network or transfer.
    const staff = new Map<string, { name: string; bookings: number; cancelled: number; passengers: number; sales: number; cash: number; bank: number; refunds: number }>();
    const person = (name: string | null) => {
      const key = name ?? 'غير معروف';
      return staff.get(key) ?? staff.set(key, { name: key, bookings: 0, cancelled: 0, passengers: 0, sales: 0, cash: 0, bank: 0, refunds: 0 }).get(key)!;
    };
    for (const row of bookings) {
      const p = person(row.createdByName);
      if (row.status === 'CANCELLED') p.cancelled += 1;
      else {
        p.bookings += 1;
        p.passengers += row._count.passengers;
        p.sales += money(row.totalPrice);
      }
    }
    for (const row of movements) {
      if (row.type === 'BOOKING_RECEIPT') person(row.createdByName).cash += money(row.amount);
      if (row.type === 'BOOKING_REFUND') person(row.createdByName).refunds += money(row.amount);
    }
    for (const row of collections) person(row.createdByName).bank += money(row.amount);
    const employees = [...staff.values()]
      .map((row) => ({ ...row, sales: sar(row.sales), cash: sar(row.cash), bank: sar(row.bank), refunds: sar(row.refunds), collected: sar(row.cash + row.bank) }))
      .sort((a, b) => b.sales - a.sales || b.collected - a.collected);

    const generalTotal = generals.reduce((sum, row) => sum + money(row.amount), 0);
    const fixedTotal = fixedPayments.reduce((sum, row) => sum + money(row.amount), 0);

    return {
      branch: { id: branch.id, name: branch.name, code: branch.code, city: branch.city, cityId: branch.cityId, cityName: branch.cityRef?.name ?? null, address: branch.address, phone: branch.phone, isActive: branch.isActive, manager: branch.manager?.name ?? null },
      from,
      to,
      summary: {
        // Money in
        receipts: sar(totals.receipts),
        bank: sar(totals.bank),
        collected: sar(totals.receipts + totals.bank),
        // Cash out of the drawers
        refunds: sar(totals.refunds),
        custody: sar(totals.custody),
        advances: sar(totals.advances),
        salaries: sar(totals.salaries),
        expensesPaid: sar(totals.expenses),
        cashOut: sar(cashOut),
        netCash: sar(netCash),
        // Handed over
        remitted: sar(totals.remitted),
        received: sar(received),
        pending: sar(pending),
        rejected: sar(rejected),
        shortages: sar(shortages),
        differences: sar(totals.differences),
        /** The period's net cash less what left with remittances, plus the drawers' over and short: still with the branch from this period. */
        periodBalance: sar(netCash - totals.remitted + totals.differences),
        /** Right now: closed drawers not remitted yet, whatever their day. */
        holding: sar(holding),
        holdingDays: waiting.length,
        sessions: sessions.length,
        openSessions: sessions.filter((session) => session.status === 'OPEN').length,
        // The branch's own spending, however paid
        generalExpenses: sar(generalTotal),
        fixedPayments: sar(fixedTotal),
        // Closed by decision («غير محصّل بعد الرحلة»): never cash or bank
        salaryDeduction: sar(salaryDeduction),
        waived: sar(waivedTotal),
      },
      /** «غير محصّل بعد الرحلة»: each decision on the branch's bookings in the period, as salary-deduction and waiver lines. */
      decisions: decisionRows.flatMap((row) => {
        const base = { decisionId: row.id, code: `UD-${String(row.number).padStart(4, '0')}`, at: row.decidedAt.toISOString(), reference: row.booking.bookingReference, employee: row.employeeName, by: row.decidedByName, note: row.note };
        return [
          ...(money(row.deducted) > 0 ? [{ ...base, kind: 'SALARY_DEDUCTION' as const, label: SALARY_DEDUCTION_LABEL, amount: sar(money(row.deducted)) }] : []),
          ...(money(row.waived) > 0 ? [{ ...base, kind: 'WAIVED' as const, label: WAIVER_LABEL, amount: sar(money(row.waived)) }] : []),
        ];
      }),
      profit,
      drawer,
      employees,
      bookings: bookingRows,
      monthly: months,
      ledger,
      remittances: remittances.map((row) => ({
        id: row.id,
        code: row.serial ?? remittanceCode(row.number),
        kind: row.kind,
        kindLabel: TRANSFER_KIND_LABELS[row.kind] ?? row.kind,
        method: row.method,
        methodLabel: METHOD_LABELS[row.method] ?? row.method,
        amount: sar(money(row.amount)),
        received: row.receivedAmount === null ? null : sar(money(row.receivedAmount)),
        difference: row.difference === null ? null : sar(money(row.difference)),
        status: row.status,
        statusLabel: row.status === 'PENDING' && row.kind === 'BRANCH_TO_CITY' ? 'بانتظار استلام المدينة' : (REMITTANCE_STATUS[row.status] ?? row.status),
        fromDate: dateOnly(row.fromDate),
        toDate: dateOnly(row.toDate),
        createdAt: row.createdAt.toISOString(),
        by: row.createdByName,
        note: row.justification ?? row.rejectReason,
      })),
      expenses: [
        ...generals.map((row) => ({
          id: row.id,
          date: dateOnly(row.spentOn),
          kind: 'GENERAL' as const,
          reference: `EX-${String(row.number).padStart(3, '0')}`,
          category: EXPENSE_CATEGORY[row.category] ?? row.category,
          description: [row.description, row.supplierName, row.trip?.tripCode].filter(Boolean).join(' · '),
          method: METHOD_LABELS[row.method] ?? row.method,
          amount: sar(money(row.amount)),
        })),
        ...fixedPayments.map((row) => ({
          id: row.id,
          date: dateOnly(row.paidOn),
          kind: 'FIXED' as const,
          reference: `FP-${String(row.number).padStart(3, '0')}`,
          category: EXPENSE_CATEGORY[row.expense.category] ?? row.expense.category,
          description: `${row.expense.title} · عن ${row.period}`,
          method: METHOD_LABELS[row.source] ?? row.source,
          amount: sar(money(row.amount)),
        })),
      ].sort((a, b) => a.date.localeCompare(b.date)),
      trips: postings.map((row) => ({
        id: row.id,
        tripId: row.trip.id,
        tripCode: row.trip.tripCode,
        route: `${row.trip.origin} ← ${row.trip.destination}`,
        departureTime: row.trip.departureTime.toISOString(),
        kind: row.kind,
        postedAt: row.postedAt.toISOString(),
        revenue: sar(money(row.revenue)),
        costs: sar(money(row.costs)),
        net: sar(money(row.net)),
      })),
    };
  }
  /** The branch's drawer as it stands now: its latest main box with what it should hold, and the cashiers' open boxes. */
  private async currentDrawer(branchId: string) {
    const main = await this.prisma.cashSession.findFirst({ where: { branchId, kind: 'MAIN' }, orderBy: { openedAt: 'desc' } });
    const boxes = await this.prisma.cashSession.findMany({ where: { branchId, kind: 'CASHIER', status: 'OPEN' }, orderBy: { openedAt: 'asc' } });
    const shape = async (session: NonNullable<typeof main>) => {
      const b = await this.cash.balanceOf(this.prisma, session);
      return {
        id: session.id,
        kind: session.kind,
        status: session.status,
        holder: session.kind === 'CASHIER' ? session.holderName : null,
        businessDate: dateOnly(session.businessDate),
        openedAt: session.openedAt.toISOString(),
        openedBy: session.openedByName,
        closedAt: session.closedAt?.toISOString() ?? null,
        closedBy: session.closedByName,
        opening: sar(b.opening),
        // Cash receipt vouchers come in with the receipts, cash payment vouchers go out with the expenses.
        receipts: sar(b.receipts + b.vouchersIn),
        refunds: sar(b.refunds),
        custody: sar(b.custodyIssued - b.custodyReturned),
        advances: sar(b.advancesIssued - b.advancesRepaid),
        salaries: sar(b.salariesPaid),
        expenses: sar(b.expensesPaid + b.vouchersOut),
        remitted: sar(b.remitted),
        floats: sar(b.cashierFloats),
        handovers: sar(b.cashierHandovers),
        expected: sar(b.expected),
        counted: session.countedCash === null ? null : sar(money(session.countedCash)),
        difference: session.difference === null ? null : sar(money(session.difference)),
      };
    };
    return { main: main ? await shape(main) : null, cashiers: await Promise.all(boxes.map(shape)) };
  }
}
