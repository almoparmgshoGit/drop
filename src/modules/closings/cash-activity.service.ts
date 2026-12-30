import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ENTRY_BOX_INCLUDE, entryPartyName } from '../invoices/trip-entry-payment.util';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { branchLimitOf, FINANCE_ALL_BRANCHES } from '../../common/utils/branch-scope.util';
import { decisionClosure, halalas, MONEY_COLLECTION_METHODS, paymentFigures, SALARY_DEDUCTION_LABEL, WAIVER_LABEL } from '../../common/utils/payment.util';
import { riyadhDaysRange } from '../../common/utils/time.util';
import { EXTRA_RANKS_SELECT, permissionsOf } from '../../common/permissions';
import { CashActor, CashService } from '../cash/cash.service';
import { BranchStatementDetailsService } from './branch-statement-details.service';

const sar = (value: number) => Math.round(value) / 100;
/** Either opens every branch (within the employee's cities unless they hold every city). */
const ALL_KEYS = ['cash.all_branches', FINANCE_ALL_BRANCHES] as const;
const money = (value: Prisma.Decimal | number | null | undefined) => (value === null || value === undefined ? 0 : sar(halalas(value)));

const METHOD: Record<string, string> = { CASH: 'نقدًا', NETWORK: 'شبكة / مدى', TRANSFER: 'تحويل بنكي', SALARY_DEDUCTION: SALARY_DEDUCTION_LABEL };
/** Only money an employee took in counts as their collections; a salary deduction («غير محصّل») is listed under decisions. */
// Without the mirrored rows an edit writes when it moves a payment: they cancel out, and nobody took money then.
const TAKEN: Prisma.BookingCollectionWhereInput = { carriedBookingId: null, method: { in: [...MONEY_COLLECTION_METHODS] } };
const BOOKING_STATUS: Record<string, string> = {
  PENDING: 'بانتظار الدفع',
  CONFIRMED: 'مؤكد',
  BOARDED: 'صعد',
  CANCELLED: 'ملغى',
  PENDING_CANCELLATION_REVIEW: 'بانتظار مراجعة الإلغاء',
};
const STAY_STATUS: Record<string, string> = { CONFIRMED: 'مؤكد', CANCEL_REQUESTED: 'طلب إلغاء', CANCELLED: 'ملغى', COMPLETED: 'مكتمل' };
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
/** The most boxes one printout reads in full, each with every movement. */
const MAX_BOXES = 150;

type Window = { gte: Date; lt: Date };
export type ActivityBooking = {
  id: string;
  at: string;
  kind: 'TRIP' | 'STAY';
  reference: string;
  customer: string | null;
  phone: string | null;
  what: string;
  branch: string | null;
  total: number;
  paid: number;
  wallet: number;
  remaining: number;
  methods: string;
  status: string;
  by: string | null;
};
export type ActivityCollection = { id: string; at: string; reference: string; customer: string | null; method: string; cash: boolean; amount: number; branch: string | null; by: string | null };
export type ActivityExpense = { id: string; at: string; kind: string; item: string; description: string | null; supplier: string | null; method: string; amount: number; voided: boolean; by: string | null };
export type Activity = {
  bookings: ActivityBooking[];
  collections: ActivityCollection[];
  expenses: ActivityExpense[];
  totals: { bookings: number; bookingsTotal: number; cash: number; network: number; transfer: number; collected: number; expenses: number };
};

/**
 * سجل الكاشير والصناديق: every box of a period with each movement's source and reason, and beside them what each
 * employee did in that time whatever the money's way: the bookings they registered, every payment they took (cash into
 * their box, card and transfer outside it) and the expenses they recorded. Read live; nothing is stored.
 */
@Injectable()
export class CashActivityService {
  constructor(
    private prisma: PrismaService,
    private cash: CashService,
    private details: BranchStatementDetailsService,
  ) {}

  /** What the box's employee did while it was open: its cashier, or whoever opened a main box. */
  async ofBox(sessionId: string): Promise<Activity> {
    const session = await this.prisma.cashSession.findUnique({ where: { id: sessionId }, select: { kind: true, holderId: true, openedById: true, openedAt: true, closedAt: true } });
    if (!session) throw new NotFoundException('الصندوق غير موجود');
    const userId = session.kind === 'CASHIER' ? session.holderId : session.openedById;
    const window = { gte: session.openedAt, lt: session.closedAt ?? new Date(Date.now() + 60_000) };
    if (!userId) return this.empty();
    return (await this.activityOf([userId], window)).get(userId) ?? this.empty();
  }

  /** The report's filters: the branches the caller may print (with their cities) and each branch's booking employees. */
  /**
   * The branches the caller may print: every branch, every branch of their cities (with an all-branches permission), or
   * their own; wide is whether they may choose among them.
   */
  private async reach(actor: CashActor) {
    const limit = await branchLimitOf(this.prisma, actor, [...ALL_KEYS]);
    if (limit.all) return { limit, branchIds: null as string[] | null, wide: true };
    // Every branch of their cities when a cash or finance permission is «مدينته».
    const wide = limit.scope === 'CITY';
    return { limit, branchIds: wide ? limit.branchIds : limit.branchId ? [limit.branchId] : [], wide };
  }

  async options(actor: CashActor, cityId?: string | null) {
    const { limit, branchIds, wide } = await this.reach(actor);
    if (cityId && !limit.all && !limit.cityIds.includes(cityId)) throw new ForbiddenException('هذه المدينة خارج نطاق صلاحيتك');
    const branches = await this.prisma.branch.findMany({
      where: { ...(branchIds && { id: { in: branchIds } }), ...(cityId && { cityId }) },
      select: { id: true, name: true, city: true, isActive: true, managerId: true, cityId: true, cityRef: { select: { name: true } } },
      orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
    });
    const mine = !wide && !branches.some((b) => this.cash.managesBranch(actor, b));
    const users = await this.prisma.user.findMany({
      where: mine ? { id: actor.userId } : { branchId: { in: branches.map((b) => b.id) }, role: { in: ['STAFF', 'ADMIN'] } },
      select: { id: true, name: true, branchId: true, role: true, extraPermissions: true, revokedPermissions: true, canSupervise: true, canDrive: true, rank: { select: { permissions: true, canSupervise: true, canDrive: true, job: { select: { permissions: true } } } }, extraRanks: EXTRA_RANKS_SELECT },
      orderBy: { name: 'asc' },
    });
    return {
      onlyMe: mine,
      branches: branches.map(({ managerId: _, cityRef, ...b }) => ({ ...b, cityName: cityRef?.name ?? null })),
      cities: [...new Set(branches.map((b) => b.city).filter((c): c is string => !!c))],
      /** The cities (City records) of those branches, for the city filter. */
      cityRefs: [...new Map(branches.map((b) => [b.cityId, { id: b.cityId, name: b.cityRef?.name ?? b.cityId }])).values()],
      cashiers: users.filter((u) => mine || u.role === 'ADMIN' || permissionsOf(u).includes('bookings.create')).map((u) => ({ id: u.id, name: u.name, branchId: u.branchId })),
    };
  }

  async report(actor: CashActor, query: { from: string; to: string; branchId?: string; city?: string; cityId?: string; cashierId?: string }) {
    const range = riyadhDaysRange(query.from, query.to);
    if (!range || query.from > query.to) throw new BadRequestException('الفترة غير صحيحة');
    if (range.lt.getTime() - range.gte.getTime() > 93 * 86_400_000) throw new BadRequestException('أقصى فترة للطباعة ثلاثة أشهر');

    // Every branch for whoever holds the drawers or the finance of all branches; a branch manager their branch; a cashier themself.
    // Every branch of their cities for whoever holds them city-wide.
    const { limit, branchIds: reach, wide } = await this.reach(actor);
    let branchId = query.branchId || undefined;
    let city = query.city?.trim() || undefined;
    let cityId = query.cityId || undefined;
    let cashierId = query.cashierId || undefined;
    if (!limit.all) {
      if (!reach!.length) throw new ForbiddenException('لا يوجد فرع مرتبط بحسابك');
      if (branchId && !reach!.includes(branchId)) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
      if (cityId && !limit.cityIds.includes(cityId)) throw new ForbiddenException('هذه المدينة خارج نطاق صلاحيتك');
      if (!wide) {
        branchId = reach![0];
        city = undefined;
        cityId = undefined;
        const branch = await this.prisma.branch.findUnique({ where: { id: branchId }, select: { managerId: true } });
        if (!branch || !this.cash.managesBranch(actor, branch)) cashierId = actor.userId;
      }
    }

    const branches = await this.prisma.branch.findMany({
      where: branchId ? { id: branchId } : { ...(city && { city }), ...(cityId && { cityId }), ...(reach && { id: { in: reach } }) },
      select: { id: true, name: true, city: true },
      orderBy: { name: 'asc' },
    });
    const branchIds = branches.map((b) => b.id);
    const cashier = cashierId ? await this.prisma.user.findUnique({ where: { id: cashierId }, select: { id: true, name: true, branchId: true } }) : null;
    if (cashierId && !cashier) throw new NotFoundException('الموظف غير موجود');
    if (cashier && !limit.all && cashier.id !== actor.userId && !(branchId ? cashier.branchId === branchId : !!cashier.branchId && reach!.includes(cashier.branchId))) {
      throw new ForbiddenException('هذا الموظف خارج نطاق صلاحيتك');
    }

    const days = { gte: new Date(`${query.from}T00:00:00Z`), lte: new Date(`${query.to}T00:00:00Z`) };
    const sessions = await this.prisma.cashSession.findMany({
      where: { businessDate: days, ...(cashierId ? { kind: 'CASHIER' as const, holderId: cashierId } : { branchId: { in: branchIds } }) },
      orderBy: [{ businessDate: 'asc' }, { kind: 'asc' }, { openedAt: 'asc' }],
      select: { id: true, branchId: true },
      take: MAX_BOXES + 1,
    });
    if (sessions.length > MAX_BOXES) throw new BadRequestException(`الفترة فيها أكثر من ${MAX_BOXES} صندوقًا: اختر فرعًا أو كاشيرًا أو فترة أقصر`);
    const branchOf = new Map((await this.prisma.branch.findMany({ where: { id: { in: [...new Set(sessions.map((s) => s.branchId))] } }, select: { id: true, name: true, city: true } })).map((b) => [b.id, b]));
    const boxes = [];
    for (const row of sessions) {
      const box = await this.details.box(row.id);
      boxes.push({ ...box, branchName: branchOf.get(row.branchId)?.name ?? null, city: branchOf.get(row.branchId)?.city ?? null });
    }

    // Whose activity: the cashier asked for, else the branches' employees, their boxes' holders and whoever took money there.
    let people: { id: string; name: string | null; branch: string | null }[];
    if (cashier) {
      people = [{ id: cashier.id, name: cashier.name, branch: branches.find((b) => b.id === cashier.branchId)?.name ?? null }];
    } else {
      const [staff, holders, takers] = await Promise.all([
        this.prisma.user.findMany({ where: { branchId: { in: branchIds }, role: { not: 'PASSENGER' } }, select: { id: true, name: true, branchId: true } }),
        this.prisma.cashSession.findMany({ where: { branchId: { in: branchIds }, businessDate: days, holderId: { not: null } }, select: { holderId: true, holderName: true, branchId: true }, distinct: ['holderId'] }),
        this.prisma.bookingCollection.findMany({ where: { branchId: { in: branchIds }, createdAt: range, ...TAKEN }, select: { createdById: true, createdByName: true, branchId: true }, distinct: ['createdById'] }),
      ]);
      const byId = new Map<string, { id: string; name: string | null; branch: string | null }>();
      const name = (id: string | null) => branches.find((b) => b.id === id)?.name ?? null;
      for (const u of staff) byId.set(u.id, { id: u.id, name: u.name, branch: name(u.branchId) });
      for (const h of holders) if (h.holderId && !byId.has(h.holderId)) byId.set(h.holderId, { id: h.holderId, name: h.holderName, branch: name(h.branchId) });
      for (const t of takers) if (!byId.has(t.createdById)) byId.set(t.createdById, { id: t.createdById, name: t.createdByName, branch: name(t.branchId) });
      people = [...byId.values()];
    }
    const activity = await this.activityOf(people.map((p) => p.id), range);
    const employees = people
      .map((p) => ({ ...p, ...(activity.get(p.id) ?? this.empty()) }))
      .filter((p) => p.bookings.length || p.collections.length || p.expenses.length || boxes.some((b) => b.holderId === p.id))
      .sort((a, b) => (a.branch ?? '').localeCompare(b.branch ?? '', 'ar') || (a.name ?? '').localeCompare(b.name ?? '', 'ar'));

    const sum = (pick: (t: Activity['totals']) => number) => sar(employees.reduce((total, p) => total + Math.round(pick(p.totals) * 100), 0));
    // «غير محصّل بعد الرحلة»: the period's decisions on these branches' bookings (for a cashier: charged to or made by them).
    // Not money taken by anyone, so outside cash, network, transfer and collected.
    const decisionRows = await this.prisma.uncollectedDecision.findMany({
      where: { status: 'DECIDED', decidedAt: range, ...(cashierId ? { OR: [{ employeeId: cashierId }, { decidedById: cashierId }] } : { branchId: { in: branchIds } }) },
      orderBy: { decidedAt: 'asc' },
      select: { id: true, number: true, deducted: true, waived: true, employeeName: true, decidedByName: true, decidedAt: true, note: true, branch: { select: { name: true } }, booking: { select: { bookingReference: true, user: { select: { name: true } } } } },
    });
    const decisions = decisionRows.map((row) => ({
      id: row.id,
      code: `UD-${String(row.number).padStart(4, '0')}`,
      at: row.decidedAt.toISOString(),
      reference: row.booking.bookingReference,
      customer: row.booking.user?.name ?? null,
      branch: row.branch?.name ?? null,
      employee: row.employeeName,
      salaryDeduction: money(row.deducted),
      waived: money(row.waived),
      by: row.decidedByName,
      note: row.note,
    }));
    const decisionSum = (field: 'salaryDeduction' | 'waived') => sar(decisions.reduce((total, row) => total + Math.round(row[field] * 100), 0));
    return {
      from: query.from,
      to: query.to,
      branch: branchId ? (branches[0]?.name ?? null) : null,
      city: branchId ? (branches[0]?.city ?? null) : (city ?? null),
      cashier: cashier?.name ?? null,
      totals: {
        boxes: boxes.length,
        bookings: employees.reduce((total, p) => total + p.totals.bookings, 0),
        bookingsTotal: sum((t) => t.bookingsTotal),
        cash: sum((t) => t.cash),
        network: sum((t) => t.network),
        transfer: sum((t) => t.transfer),
        collected: sum((t) => t.collected),
        expenses: sum((t) => t.expenses),
        /** Closed by decision («غير محصّل بعد الرحلة»), not collected by anyone. */
        salaryDeduction: decisionSum('salaryDeduction'),
        waived: decisionSum('waived'),
      },
      boxes,
      employees,
      decisions,
      decisionLabels: { salaryDeduction: SALARY_DEDUCTION_LABEL, waived: WAIVER_LABEL },
    };
  }

  private empty(): Activity {
    return { bookings: [], collections: [], expenses: [], totals: { bookings: 0, bookingsTotal: 0, cash: 0, network: 0, transfer: 0, collected: 0, expenses: 0 } };
  }

  /** Each employee's bookings, payments taken and expenses recorded within the window, newest last. */
  private async activityOf(userIds: string[], window: Window): Promise<Map<string, Activity>> {
    const result = new Map<string, Activity>();
    if (userIds.length === 0) return result;
    const [bookings, stays, collections, stayCollections, generals, entries] = await Promise.all([
      this.prisma.booking.findMany({
        where: { createdById: { in: userIds }, createdAt: window },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          bookingReference: true,
          createdById: true,
          createdByName: true,
          createdAt: true,
          status: true,
          totalPrice: true,
          user: { select: { name: true, phone: true } },
          trip: { select: { tripCode: true, origin: true, destination: true } },
          branch: { select: { name: true } },
          payment: { select: { amount: true, walletAmount: true, status: true, waivedAmount: true } },
          collections: { select: { amount: true, method: true } },
        },
      }),
      this.prisma.stayBooking.findMany({
        where: { createdById: { in: userIds }, createdAt: window },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          reference: true,
          createdById: true,
          createdByName: true,
          createdAt: true,
          status: true,
          totalPrice: true,
          walletAmount: true,
          paidOnline: true,
          user: { select: { name: true, phone: true } },
          hotel: { select: { name: true } },
          branch: { select: { name: true } },
          collections: { select: { amount: true, method: true } },
        },
      }),
      this.prisma.bookingCollection.findMany({
        where: { createdById: { in: userIds }, createdAt: window, ...TAKEN },
        orderBy: { createdAt: 'asc' },
        select: { id: true, createdById: true, createdByName: true, createdAt: true, method: true, amount: true, branch: { select: { name: true } }, booking: { select: { bookingReference: true, user: { select: { name: true } } } } },
      }),
      this.prisma.stayCollection.findMany({
        where: { createdById: { in: userIds }, createdAt: window },
        orderBy: { createdAt: 'asc' },
        select: { id: true, createdById: true, createdByName: true, createdAt: true, method: true, amount: true, branch: { select: { name: true } }, stayBooking: { select: { reference: true, user: { select: { name: true } } } } },
      }),
      this.prisma.generalExpense.findMany({
        where: { createdById: { in: userIds }, createdAt: window, status: 'APPROVED' },
        orderBy: { createdAt: 'asc' },
        select: { id: true, number: true, createdById: true, createdByName: true, createdAt: true, category: true, description: true, supplierName: true, method: true, amount: true, voidedAt: true, trip: { select: { tripCode: true } } },
      }),
      this.prisma.tripAccountEntry.findMany({
        where: { createdById: { in: userIds }, createdAt: window, category: { group: { not: 'INCOME' } }, OR: [{ chargedTo: 'OFFICE' }, { method: { not: null } }] },
        orderBy: { createdAt: 'asc' },
        select: { id: true, createdById: true, createdByName: true, createdAt: true, notes: true, supplierName: true, chargedTo: true, method: true, settlement: true, amount: true, voidedAt: true, category: { select: { name: true } }, ...ENTRY_BOX_INCLUDE },
      }),
    ]);
    const of = (userId: string) => {
      let row = result.get(userId);
      if (!row) result.set(userId, (row = this.empty()));
      return row;
    };
    const methodsText = (rows: { amount: Prisma.Decimal; method: string }[], wallet: number, online = 0, waived = 0) => {
      const byMethod = new Map<string, number>();
      for (const r of rows) byMethod.set(r.method, (byMethod.get(r.method) ?? 0) + halalas(r.amount));
      const parts = [...byMethod].map(([method, amount]) => `${METHOD[method] ?? method} ${sar(amount)}`);
      if (online > 0) parts.push(`إلكتروني ${sar(online)}`);
      if (wallet > 0) parts.push(`محفظة ${sar(wallet)}`);
      if (waived > 0) parts.push(`${WAIVER_LABEL} ${sar(waived)}`);
      return parts.join(' · ') || 'غير مدفوع';
    };

    for (const b of bookings) {
      if (!b.createdById) continue;
      const { received, wallet, remaining } = paymentFigures(b.payment, b.collections);
      const collected = b.collections.reduce((total, r) => total + halalas(r.amount), 0);
      const closure = decisionClosure(b.payment, b.collections);
      of(b.createdById).bookings.push({
        id: b.id,
        at: b.createdAt.toISOString(),
        kind: 'TRIP',
        reference: b.bookingReference,
        customer: b.user?.name ?? null,
        phone: b.user?.phone ?? null,
        what: b.trip ? `رحلة ${b.trip.tripCode} · ${b.trip.origin} ← ${b.trip.destination}` : 'رحلة',
        branch: b.branch?.name ?? null,
        total: money(b.totalPrice),
        paid: sar(received),
        wallet: sar(wallet),
        remaining: b.status === 'CANCELLED' ? 0 : sar(remaining),
        methods: methodsText(b.collections, wallet, Math.max(0, received - collected), closure.waived),
        status: closure.label ? `${BOOKING_STATUS[b.status] ?? b.status} · ${closure.label}` : (BOOKING_STATUS[b.status] ?? b.status),
        by: b.createdByName,
      });
    }
    for (const s of stays) {
      if (!s.createdById) continue;
      const collected = s.collections.reduce((total, r) => total + halalas(r.amount), 0);
      const wallet = halalas(s.walletAmount);
      const online = halalas(s.paidOnline);
      const paid = collected + online;
      of(s.createdById).bookings.push({
        id: s.id,
        at: s.createdAt.toISOString(),
        kind: 'STAY',
        reference: s.reference,
        customer: s.user?.name ?? null,
        phone: s.user?.phone ?? null,
        what: `سكن فقط · ${s.hotel?.name ?? ''}`,
        branch: s.branch?.name ?? null,
        total: money(s.totalPrice),
        paid: sar(paid),
        wallet: sar(wallet),
        remaining: s.status === 'CANCELLED' ? 0 : sar(Math.max(0, halalas(s.totalPrice) - paid - wallet)),
        methods: methodsText(s.collections, wallet, online),
        status: STAY_STATUS[s.status] ?? s.status,
        by: s.createdByName,
      });
    }
    for (const c of collections) {
      of(c.createdById).collections.push({ id: c.id, at: c.createdAt.toISOString(), reference: c.booking.bookingReference, customer: c.booking.user?.name ?? null, method: METHOD[c.method] ?? c.method, cash: c.method === 'CASH', amount: money(c.amount), branch: c.branch?.name ?? null, by: c.createdByName });
    }
    for (const c of stayCollections) {
      of(c.createdById).collections.push({ id: c.id, at: c.createdAt.toISOString(), reference: c.stayBooking.reference, customer: c.stayBooking.user?.name ?? null, method: METHOD[c.method] ?? c.method, cash: c.method === 'CASH', amount: money(c.amount), branch: c.branch?.name ?? null, by: c.createdByName });
    }
    for (const e of generals) {
      of(e.createdById).expenses.push({
        id: e.id,
        at: e.createdAt.toISOString(),
        kind: `مصروف عام #${e.number}`,
        item: CATEGORY[e.category] ?? e.category,
        description: [e.description, e.trip ? `رحلة ${e.trip.tripCode}` : null].filter(Boolean).join(' · ') || null,
        supplier: e.supplierName,
        method: METHOD[e.method] ?? e.method,
        amount: money(e.amount),
        voided: !!e.voidedAt,
        by: e.createdByName,
      });
    }
    for (const e of entries) {
      of(e.createdById).expenses.push({
        id: e.id,
        at: e.createdAt.toISOString(),
        kind: 'مصروف رحلة',
        item: e.category.name,
        description: [e.trip ? `رحلة ${e.trip.tripCode}` : null, e.notes].filter(Boolean).join(' · ') || null,
        supplier: entryPartyName(e),
        // A paid line recorded before the method was asked for says so; it is never taken for cash.
        method: e.method ? (METHOD[e.method] ?? e.method) : e.settlement === 'DUE_MONTH_END' ? 'آجل نهاية الشهر' : 'غير محدد',
        amount: money(e.amount),
        voided: !!e.voidedAt,
        by: e.createdByName,
      });
    }

    for (const row of result.values()) {
      row.bookings.sort((a, b) => a.at.localeCompare(b.at));
      row.collections.sort((a, b) => a.at.localeCompare(b.at));
      row.expenses.sort((a, b) => a.at.localeCompare(b.at));
      const total = (rows: { amount: number }[]) => sar(rows.reduce((t, r) => t + Math.round(r.amount * 100), 0));
      const byMethod = (label: string) => total(row.collections.filter((c) => c.method === label));
      row.totals = {
        bookings: row.bookings.length,
        bookingsTotal: total(row.bookings.filter((b) => b.status !== 'ملغى').map((b) => ({ amount: b.total }))),
        cash: byMethod(METHOD.CASH),
        network: byMethod(METHOD.NETWORK),
        transfer: byMethod(METHOD.TRANSFER),
        collected: total(row.collections),
        expenses: total(row.expenses.filter((e) => !e.voided)),
      };
    }
    return result;
  }
}
