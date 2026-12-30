import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { BookingEventAction, BookingEventsService } from '../../common/services/booking-events.service';
import { formatSar, NotificationsService } from '../../common/services/notifications.service';
import { PaymentLedgerService, refundMethodLabel } from '../../common/services/payment-ledger.service';
import { PrismaService } from '../../common/services/prisma.service';
import { WalletService } from '../../common/services/wallet.service';
import { approvalRefusal, holdLimits, levelOfScope, requiredApprovalLevel } from '../../common/utils/booking-carry.util';
import { bookingInScope, canReachBranchIn, customerWhere, loadScopeFor, PermissionScope } from '../../common/utils/permission-scope.util';
import { halalas } from '../../common/utils/payment.util';
import { CashActor, CashService } from '../cash/cash.service';
import { DepositRequestDto, HoldsQuery, SettleHoldDto, WalletReviewQuery } from './customer-holds.dto';

type Db = Prisma.TransactionClient;

const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };
const PAGE_SIZE = 30;
/** Whoever edits or cancels a booking, or executes refunds, answers what is held on it. */
const ACT_KEYS = ['bookings.rebook', 'bookings.cancel', 'cancellations.approve', 'refunds.execute'];
const APPROVE_KEY = 'wallet.deposit_approve';
const sar = (value: number) => Math.round(value) / 100;

const HOLD_SELECT = {
  id: true,
  source: true,
  status: true,
  bookingId: true,
  stayBookingId: true,
  groupReference: true,
  branchId: true,
  cityId: true,
  amount: true,
  remaining: true,
  note: true,
  createdByName: true,
  createdAt: true,
  requestId: true,
  booking: { select: { id: true, bookingReference: true, userId: true, marketerId: true, externalRefunded: true, payment: { select: { method: true } }, collections: { select: { method: true, amount: true } }, user: { select: { name: true, phone: true } } } },
  stayBooking: { select: { id: true, reference: true, userId: true, paidOnline: true, walletAmount: true, refundAmount: true, collections: { select: { method: true, amount: true } }, user: { select: { name: true, phone: true } } } },
  moves: { orderBy: { createdAt: 'asc' as const }, select: { id: true, kind: true, amount: true, reference: true, createdByName: true, createdAt: true } },
} satisfies Prisma.CustomerHoldSelect;
type HoldRow = Prisma.CustomerHoldGetPayload<{ select: typeof HOLD_SELECT }>;

const customerOf = (hold: HoldRow) => hold.booking?.user ?? hold.stayBooking?.user ?? { name: null, phone: null };
const referenceOf = (hold: HoldRow) => hold.booking?.bookingReference ?? hold.stayBooking?.reference ?? '';

/**
 * «معلّق للعميل» and «طلبات الإيداع في المحفظة» (user decision): what an edit or a cancellation owes back to the customer waits
 * here until a cashier hands it back in cash from their box, records its return to the original method, or asks to deposit it in
 * the wallet, which the branch manager approves. The credit note was issued when the amount was held, and the drawer, register
 * or wallet row is written only when it is paid back, so each amount counts once in every report.
 */
@Injectable()
export class CustomerHoldsService {
  constructor(
    private prisma: PrismaService,
    private cash: CashService,
    private events: BookingEventsService,
    private notifications: NotificationsService,
    private wallet: WalletService,
    private ledger: PaymentLedgerService,
  ) {}

  // ---------------------------------------------------------------- who reaches what

  /** Rows of a branch in reach; one with no branch (the app, the website, a marketer) belongs to its trip's city. */
  private within(scope: PermissionScope) {
    if (scope.kind === 'ALL') return {};
    if (scope.kind === 'CITY') return { OR: [{ branchId: { in: scope.branchIds } }, { branchId: null, cityId: { in: scope.cityIds } }] };
    if (!scope.branchId) return { id: { in: [] as string[] } };
    return scope.online ? { OR: [{ branchId: scope.branchId }, { branchId: null, cityId: scope.online.cityId }] } : { branchId: scope.branchId };
  }

  private reaches(scope: PermissionScope, row: { branchId: string | null; cityId: string | null }) {
    if (scope.kind === 'ALL') return true;
    if (row.branchId) return canReachBranchIn(scope, row.branchId);
    if (scope.kind === 'CITY') return !!row.cityId && scope.cityIds.includes(row.cityId);
    return !!scope.online && row.cityId === scope.online.cityId;
  }

  private seeScope(actor: CashActor) {
    return loadScopeFor(this.prisma, actor, [...ACT_KEYS, APPROVE_KEY]);
  }

  // ---------------------------------------------------------------- reading

  async counts(actor: CashActor) {
    const within = this.within(await this.seeScope(actor));
    const [held, pending, approved, rejected] = await Promise.all([
      this.prisma.customerHold.count({ where: { AND: [within, { status: 'HELD' }] } }),
      ...(['PENDING', 'APPROVED', 'REJECTED'] as const).map((status) => this.prisma.walletDepositRequest.count({ where: { AND: [within, { status }] } })),
    ]);
    return { held, pending, approved, rejected };
  }

  async list(actor: CashActor, query: HoldsQuery) {
    const tab = query.tab ?? 'held';
    const page = query.page ?? 1;
    const scope = await this.seeScope(actor);
    const within = this.within(scope);
    const text = query.search ? { contains: query.search, mode: 'insensitive' as const } : null;
    const paging = { skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE };
    const counts = await this.counts(actor);
    if (tab === 'held') {
      const where: Prisma.CustomerHoldWhereInput = {
        AND: [
          within,
          { status: 'HELD' },
          ...(text ? [{ OR: [{ booking: { OR: [{ bookingReference: text }, { user: { OR: [{ name: text }, { phone: text }] } }] } }, { stayBooking: { OR: [{ reference: text }, { user: { OR: [{ name: text }, { phone: text }] } }] } }] }] : []),
        ],
      };
      const [rows, total] = await Promise.all([this.prisma.customerHold.findMany({ where, orderBy: { createdAt: 'desc' }, ...paging, select: HOLD_SELECT }), this.prisma.customerHold.count({ where })]);
      return { tab, counts, total, page, pageSize: PAGE_SIZE, items: await Promise.all(rows.map((row) => this.describe([row]))) };
    }
    const status = tab === 'pending' ? 'PENDING' : tab === 'approved' ? 'APPROVED' : 'REJECTED';
    const where: Prisma.WalletDepositRequestWhereInput = {
      AND: [within, { status }, ...(query.search ? [{ OR: [{ customerName: text! }, { customerPhone: text! }, { bookingReferences: { has: query.search } }] }] : [])],
    };
    const [rows, total] = await Promise.all([
      this.prisma.walletDepositRequest.findMany({ where, orderBy: status === 'PENDING' ? { createdAt: 'asc' } : { decidedAt: 'desc' }, ...paging }),
      this.prisma.walletDepositRequest.count({ where }),
    ]);
    const approver = await this.approver(this.prisma, actor);
    return { tab, counts, total, page, pageSize: PAGE_SIZE, items: rows.map((row) => this.requestView(row, actor, approver)) };
  }

  /** The held amounts of a booking's whole journey, and of the booking an edit replaced with it. */
  async forBooking(actor: CashActor, bookingId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      select: { groupReference: true, branchId: true, sellingCityId: true, source: true, marketerId: true, trip: { select: { ownerCityId: true } } },
    });
    if (!booking) throw new NotFoundException('الحجز غير موجود');
    const scope = await loadScopeFor(this.prisma, actor, [...ACT_KEYS, APPROVE_KEY, 'bookings.view']);
    // A marketer's own booking has no branch and every counter serves it, as on the cancellations page.
    if (!bookingInScope(scope, booking) && !(booking.marketerId && !booking.branchId)) throw new ForbiddenException('هذا الحجز خارج نطاق فرعك');
    const journey = booking.groupReference ? await this.prisma.booking.findMany({ where: { groupReference: booking.groupReference }, select: { id: true } }) : [{ id: bookingId }];
    const ids = journey.map((row) => row.id);
    const replaced = await this.prisma.bookingCollection.findMany({ where: { bookingId: { in: ids }, amount: { gt: 0 }, carriedBookingId: { not: null } }, select: { carriedBookingId: true } });
    return this.sheet(actor, { bookingId: { in: [...new Set([...ids, ...replaced.map((row) => row.carriedBookingId!)])] } });
  }

  async forStay(actor: CashActor, stayBookingId: string) {
    const stay = await this.prisma.stayBooking.findUnique({ where: { id: stayBookingId }, select: { branchId: true } });
    if (!stay) throw new NotFoundException('حجز السكن غير موجود');
    const scope = await loadScopeFor(this.prisma, actor, [...ACT_KEYS, APPROVE_KEY, 'hotels.view', 'hotels.book']);
    if (stay.branchId ? !canReachBranchIn(scope, stay.branchId) : scope.kind === 'BRANCH' && !scope.online) throw new ForbiddenException('هذا الحجز خارج نطاق فرعك');
    return this.sheet(actor, { stayBookingId });
  }

  private async sheet(actor: CashActor, where: Prisma.CustomerHoldWhereInput) {
    const rows = await this.prisma.customerHold.findMany({ where, orderBy: { createdAt: 'asc' }, select: HOLD_SELECT });
    const requestIds = [...new Set(rows.map((row) => row.requestId).filter((id): id is string => !!id))];
    const requests = await this.prisma.walletDepositRequest.findMany({ where: { id: { in: requestIds } }, orderBy: { createdAt: 'asc' } });
    const approver = await this.approver(this.prisma, actor);
    const open = rows.filter((row) => row.status === 'HELD');
    return {
      /** What waits for a choice, answered together for the journey. */
      held: open.length ? await this.describe(open) : null,
      requests: requests.map((row) => this.requestView(row, actor, approver)),
      /** Everything ever held here with how each part was paid back. */
      log: rows.map((row) => ({
        id: row.id,
        reference: referenceOf(row),
        source: row.source,
        status: row.status,
        amount: Number(row.amount),
        remaining: Number(row.remaining),
        note: row.note,
        createdByName: row.createdByName,
        createdAt: row.createdAt,
        moves: row.moves.map((move) => ({ ...move, amount: Number(move.amount) })),
      })),
    };
  }

  /** The held amounts just left by an edit, for the dialog that asks what to do with them. Null when nothing is held. */
  async heldAfter(bookingIds: string[]) {
    const rows = await this.prisma.customerHold.findMany({ where: { bookingId: { in: bookingIds }, status: 'HELD', source: 'EDIT' }, orderBy: { createdAt: 'asc' }, select: HOLD_SELECT });
    return rows.length ? this.describe(rows) : null;
  }

  /** One card for holds answered together: the amount, whose it is, and the most each way of paying it back may take. */
  private async describe(rows: HoldRow[]) {
    const limits = await Promise.all(rows.map((row) => this.limitsOf(this.prisma, row)));
    const sum = (key: 'cash' | 'original' | 'wallet') => sar(limits.reduce((total, row) => total + row[key], 0));
    const customer = customerOf(rows[0]);
    return {
      holdIds: rows.map((row) => row.id),
      bookingId: rows[0].bookingId,
      stayBookingId: rows[0].stayBookingId,
      references: [...new Set(rows.map(referenceOf))],
      customerName: customer.name,
      customerPhone: customer.phone,
      source: rows[0].source,
      note: rows[0].note,
      amount: sar(rows.reduce((total, row) => total + halalas(row.remaining), 0)),
      cashMax: sum('cash'),
      originalMax: sum('original'),
      createdByName: rows[0].createdByName,
      createdAt: rows[0].createdAt,
    };
  }

  private async limitsOf(db: Db, hold: HoldRow) {
    const collections = hold.booking?.collections ?? hold.stayBooking?.collections ?? [];
    const nonCashRows = collections.filter((row) => row.method !== 'CASH').reduce((sum, row) => sum + halalas(row.amount), 0);
    const [netCash, nonCash, externalOut] = hold.booking
      ? // An app booking's payment has no collection row; holdLimits lets what cash cannot cover go back by the original method.
        [await this.cash.netCashOf(db, hold.booking.id), nonCashRows, halalas(hold.booking.externalRefunded)]
      : [await this.cash.netCashOfStay(db, hold.stayBookingId!), nonCashRows + halalas(hold.stayBooking?.paidOnline ?? 0), 0];
    return holdLimits({ remaining: halalas(hold.remaining), netCash, nonCash, externalOut });
  }

  private requestView(row: Prisma.WalletDepositRequestGetPayload<object>, actor: CashActor, approver: Awaited<ReturnType<CustomerHoldsService['approver']>>) {
    return {
      id: row.id,
      number: row.number,
      status: row.status,
      amount: Number(row.amount),
      reason: row.reason,
      bookingId: row.bookingId,
      stayBookingId: row.stayBookingId,
      references: row.bookingReferences,
      customerName: row.customerName,
      customerPhone: row.customerPhone,
      requestedByName: row.requestedByName,
      createdAt: row.createdAt,
      requiredLevel: row.requiredLevel,
      decidedByName: row.decidedByName,
      decidedAt: row.decidedAt,
      rejectReason: row.rejectReason,
      canDecide: row.status === 'PENDING' && !this.refusal(row, actor, approver),
    };
  }

  // ---------------------------------------------------------------- paying a held amount back

  /** Locks the holds and their bookings and checks each still waits for a choice and is in reach. */
  private async openHolds(tx: Db, actor: CashActor, holdIds: string[]) {
    const scope = await loadScopeFor(tx, actor, ACT_KEYS);
    const ids = [...new Set(holdIds)].sort();
    const found = await tx.customerHold.findMany({ where: { id: { in: ids } }, select: { bookingId: true, stayBookingId: true } });
    if (found.length !== ids.length) throw new NotFoundException('المبلغ المعلّق غير موجود');
    // The booking before its hold, the same order an edit or a cancellation takes them in.
    for (const id of [...new Set(found.map((row) => row.bookingId).filter((value): value is string => !!value))].sort()) await this.events.lock(tx, id);
    for (const id of [...new Set(found.map((row) => row.stayBookingId).filter((value): value is string => !!value))].sort()) await tx.$queryRaw`SELECT "id" FROM "StayBooking" WHERE "id" = ${id} FOR UPDATE`;
    await tx.$queryRaw`SELECT "id" FROM "CustomerHold" WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE`;
    const holds = await tx.customerHold.findMany({ where: { id: { in: ids } }, orderBy: { createdAt: 'asc' }, select: HOLD_SELECT });
    const customers = new Set(holds.map((hold) => hold.booking?.userId ?? hold.stayBooking?.userId));
    if (customers.size > 1) throw new BadRequestException('المبالغ المختارة لأكثر من عميل، عالج كل عميل وحده');
    for (const hold of holds) {
      // A marketer's booking has no branch and every counter serves it, as on the cancellations page.
      if (!this.reaches(scope, hold) && !(hold.booking?.marketerId && !hold.branchId)) throw new ForbiddenException('هذا المبلغ خارج نطاق فرعك');
      if (hold.status === 'REQUESTED') throw new ConflictException('طُلب إيداع هذا المبلغ في المحفظة، وينتظر قرار المدير');
      if (hold.status === 'SETTLED' || halalas(hold.remaining) <= 0) throw new ConflictException('سبق ردّ هذا المبلغ للعميل');
    }
    return holds;
  }

  async settle(actor: CashActor, dto: SettleHoldDto, ip?: string) {
    if (dto.action === 'ORIGINAL' && (dto.reference?.length ?? 0) < 3) throw new BadRequestException('اكتب رقم مرجع عملية الرد');
    const branchId = dto.action === 'CASH' ? await this.cashBranch(actor, dto) : null;
    return this.prisma.$transaction((tx) => this.settleInTx(tx, actor, { ...dto, branchId }, ip), TX_OPTIONS);
  }

  /** The box is the employee's own, whichever branch sold the booking. */
  private async cashBranch(actor: CashActor, dto: { holdIds: string[]; branchId?: string }) {
    const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { branchId: true } });
    const hold = dto.branchId || me?.branchId ? null : await this.prisma.customerHold.findUnique({ where: { id: dto.holdIds[0] }, select: { branchId: true } });
    const branchId = dto.branchId ?? me?.branchId ?? hold?.branchId;
    if (!branchId) throw new BadRequestException('اختر الفرع الذي يُصرف النقد من صندوقه');
    await this.cash.assertBranchAccess(actor, branchId);
    return branchId;
  }

  /**
   * Pays the holds back inside the caller's transaction, up to what that way allows: what cannot go back in cash stays held for
   * another choice. Returns how much was paid and how much still waits.
   */
  async settleInTx(tx: Db, actor: CashActor, input: { holdIds: string[]; action: 'CASH' | 'ORIGINAL'; reference?: string; branchId: string | null }, ip?: string) {
    // The drawer's branch lock before any booking, the same order as every other drawer write.
    if (input.action === 'CASH') await this.cash.lockBranchFor(tx, input.branchId!);
    const holds = await this.openHolds(tx, actor, input.holdIds);
    let paid = 0;
    let left = 0;
    for (const hold of holds) {
      const limits = await this.limitsOf(tx, hold);
      const amount = input.action === 'CASH' ? limits.cash : limits.original;
      const remaining = halalas(hold.remaining) - amount;
      left += remaining;
      if (amount <= 0) continue;
      paid += amount;
      if (hold.booking) {
        // Leaves the held amount before the refund takes its place, so the two never count together.
        await tx.booking.update({ where: { id: hold.booking.id }, data: { heldForCustomer: { decrement: sar(amount) }, ...(input.action === 'ORIGINAL' && { externalRefunded: { increment: sar(amount) } }) } });
        if (input.action === 'CASH') await this.cash.recordBookingRefund(tx, actor, { branchId: input.branchId!, bookingId: hold.booking.id, amount: sar(amount), credited: true });
        await this.ledger.settledRefund(tx, {
          bookingId: hold.booking.id,
          amount: sar(amount),
          method: input.action === 'CASH' ? 'cash' : this.originalMethod(hold),
          branchId: input.action === 'CASH' ? input.branchId : null,
          reference: input.reference,
          actorId: actor.userId,
          actorName: actor.name ?? null,
        });
      } else if (input.action === 'CASH') {
        await this.cash.recordStayRefund(tx, actor, { branchId: input.branchId!, stayBookingId: hold.stayBookingId!, amount: sar(amount) });
      }
      await this.move(tx, actor, hold, { kind: input.action, amount, reference: input.reference, branchId: input.branchId });
      await this.record(tx, hold, 'HOLD_REFUNDED', actor, { ip, after: { amount: sar(amount), method: input.action === 'CASH' ? 'cash' : this.originalMethod(hold), reference: input.reference ?? null, remaining: sar(remaining) } });
      await this.tellCustomer(tx, hold, 'REFUND_COMPLETED', { amount: formatSar(sar(amount)), refundMethod: input.action === 'CASH' ? refundMethodLabel('cash') : refundMethodLabel(this.originalMethod(hold)) });
    }
    if (paid === 0) {
      throw new BadRequestException(input.action === 'CASH' ? 'لا يوجد نقد مقبوض عن هذا الحجز في الصناديق، فلا يُرد نقدًا. اختر وسيلة الدفع الأصلية أو الإيداع في المحفظة' : 'دُفع هذا المبلغ نقدًا، فيُرد نقدًا أو يُطلب إيداعه في المحفظة');
    }
    return { success: true, paid: sar(paid), remaining: sar(left) };
  }

  private originalMethod(hold: HoldRow) {
    const methods = [...new Set((hold.booking?.collections ?? []).filter((row) => row.method !== 'CASH' && Number(row.amount) > 0).map((row) => row.method.toLowerCase()))];
    if (methods.length === 1 && methods[0] !== 'online') return methods[0];
    return methods.length > 1 ? 'mixed' : (hold.booking?.payment?.method ?? null);
  }

  private async move(tx: Db, actor: CashActor, hold: HoldRow, input: { kind: 'CASH' | 'ORIGINAL' | 'WALLET'; amount: number; reference?: string; branchId?: string | null; requestId?: string }) {
    const remaining = halalas(hold.remaining) - input.amount;
    await tx.customerHoldMove.create({
      data: {
        holdId: hold.id,
        kind: input.kind,
        amount: sar(input.amount),
        reference: input.reference || null,
        branchId: input.branchId ?? null,
        requestId: input.requestId ?? null,
        createdById: actor.userId,
        createdByName: actor.name ?? null,
      },
    });
    await tx.customerHold.update({ where: { id: hold.id }, data: { remaining: sar(remaining), status: remaining > 0 ? 'HELD' : 'SETTLED' } });
    if (hold.stayBooking && remaining === 0) {
      const { walletAmount, paidOnline, collections, refundAmount } = hold.stayBooking;
      const paid = halalas(walletAmount) + halalas(paidOnline) + collections.reduce((sum, row) => sum + halalas(row.amount), 0);
      await tx.stayBooking.update({ where: { id: hold.stayBooking.id }, data: { paymentStatus: halalas(refundAmount ?? 0) >= paid ? 'REFUNDED' : 'PARTIALLY_REFUNDED' } });
    }
  }

  private async record(tx: Db, hold: HoldRow, action: BookingEventAction, actor: CashActor, entry: { reason?: string; after: Prisma.InputJsonValue; ip?: string }) {
    if (hold.booking) await this.events.record(tx, { bookingId: hold.booking.id, action, actorId: actor.userId, ...entry });
  }

  private async tellCustomer(tx: Db, hold: HoldRow, event: 'REFUND_COMPLETED', values: Record<string, string>) {
    if (hold.booking) await this.notifications.toBookingOwners(tx, event, [hold.booking.id], values);
    else if (hold.stayBooking) await this.notifications.toUser(tx, event, hold.stayBooking.userId, { ...values, bookingReference: hold.stayBooking.reference });
  }

  // ---------------------------------------------------------------- deposit requests

  /** Whether this person may approve, and how high their permission reaches. */
  private async approver(db: Db | PrismaService, actor: CashActor) {
    const scope = await loadScopeFor(db as Db, actor, APPROVE_KEY);
    return { scope, mayApprove: actor.role === 'ADMIN' || actor.permissions.includes(APPROVE_KEY), level: levelOfScope(scope.kind) };
  }

  private refusal(row: { requestedById: string; requiredLevel: number; branchId: string | null; cityId: string | null }, actor: CashActor, approver: Awaited<ReturnType<CustomerHoldsService['approver']>>) {
    if (approver.mayApprove && !this.reaches(approver.scope, row)) return 'هذا الطلب خارج نطاق فرعك';
    return approvalRefusal({ requestedById: row.requestedById, requiredLevel: row.requiredLevel, approverId: actor.userId, mayApprove: approver.mayApprove, level: approver.level });
  }

  async requestDeposit(actor: CashActor, dto: DepositRequestDto, ip?: string) {
    return this.prisma.$transaction((tx) => this.requestDepositInTx(tx, actor, dto, ip), TX_OPTIONS);
  }

  /** Nothing reaches the wallet here: the holds wait under the request until it is approved or refused. */
  async requestDepositInTx(tx: Db, actor: CashActor, dto: DepositRequestDto, ip?: string) {
    const holds = await this.openHolds(tx, actor, dto.holdIds);
    const first = holds[0];
    const customer = customerOf(first);
    const amount = holds.reduce((sum, hold) => sum + halalas(hold.remaining), 0);
    const approver = await this.approver(tx, actor);
    const managesBranch = !!first.branchId && (await tx.branch.count({ where: { id: first.branchId, managerId: actor.userId } })) > 0;
    const references = [...new Set(holds.map(referenceOf))];
    const request = await tx.walletDepositRequest.create({
      data: {
        amount: sar(amount),
        reason: dto.reason,
        customerId: (first.booking?.userId ?? first.stayBooking?.userId)!,
        customerName: customer.name,
        customerPhone: customer.phone,
        bookingReferences: references,
        bookingId: first.bookingId,
        stayBookingId: first.stayBookingId,
        branchId: first.branchId,
        cityId: first.cityId,
        requiredLevel: requiredApprovalLevel({ mayApprove: approver.mayApprove, managesBranch, level: approver.level }),
        requestedById: actor.userId,
        requestedByName: actor.name ?? null,
      },
    });
    await tx.customerHold.updateMany({ where: { id: { in: holds.map((hold) => hold.id) } }, data: { status: 'REQUESTED', requestId: request.id } });
    for (const hold of holds) await this.record(tx, hold, 'WALLET_DEPOSIT_REQUESTED', actor, { reason: dto.reason, ip, after: { amount: Number(hold.remaining), request: request.number } });

    const values = { senderName: actor.name ?? 'موظف', amount: formatSar(sar(amount)), customerName: customer.name, bookingReference: references.join(' و'), depositReason: dto.reason };
    if (first.bookingId) {
      await this.notifications.toStaffAboutBooking(tx, 'STAFF_WALLET_DEPOSIT_REQUEST', [APPROVE_KEY], first.bookingId, { exceptUserId: actor.userId, extra: values });
    } else {
      const branch = first.branchId ? await tx.branch.findUnique({ where: { id: first.branchId }, select: { managerId: true } }) : null;
      if (branch?.managerId && branch.managerId !== actor.userId) await this.notifications.toUser(tx, 'STAFF_WALLET_DEPOSIT_REQUEST', branch.managerId, values);
      await this.notifications.toStaff(tx, 'STAFF_WALLET_DEPOSIT_REQUEST', [APPROVE_KEY], values, { exceptUserId: actor.userId, ...(first.branchId && { branchId: first.branchId }) });
    }
    return { id: request.id, number: request.number, amount: Number(request.amount), status: request.status };
  }

  /** Locks a request (its bookings first) and checks this person may decide it now. */
  private async pendingRequest(tx: Db, actor: CashActor, id: string) {
    const found = await tx.walletDepositRequest.findUnique({ where: { id }, select: { holds: { select: { bookingId: true, stayBookingId: true } } } });
    if (!found) throw new NotFoundException('طلب الإيداع غير موجود');
    for (const bookingId of [...new Set(found.holds.map((hold) => hold.bookingId).filter((value): value is string => !!value))].sort()) await this.events.lock(tx, bookingId);
    await tx.$queryRaw`SELECT "id" FROM "WalletDepositRequest" WHERE "id" = ${id} FOR UPDATE`;
    const request = await tx.walletDepositRequest.findUniqueOrThrow({ where: { id }, include: { holds: { select: HOLD_SELECT, orderBy: { createdAt: 'asc' } } } });
    if (request.status !== 'PENDING') throw new ConflictException(`سبق البت في هذا الطلب (${request.decidedByName ?? 'موظف'})`);
    const refused = this.refusal(request, actor, await this.approver(tx, actor));
    if (refused) throw new ForbiddenException(refused);
    return request;
  }

  async approve(actor: CashActor, id: string, ip?: string) {
    return this.prisma.$transaction(async (tx) => {
      const request = await this.pendingRequest(tx, actor, id);
      const holds = request.holds.filter((hold) => hold.status === 'REQUESTED');
      const total = holds.reduce((sum, hold) => sum + halalas(hold.remaining), 0);
      if (total !== halalas(request.amount)) throw new ConflictException('تغيّر المبلغ المعلّق بعد الطلب، ارفض الطلب ليُعاد تقديمه');
      let balance = 0;
      let userId = request.customerId;
      for (const hold of holds) {
        const amount = halalas(hold.remaining);
        // The booking's own customer: an account merged since the request keeps its money on the account it went into.
        userId = (hold.booking?.userId ?? hold.stayBooking?.userId)!;
        balance = Number(
          await this.wallet.apply(tx, {
            userId,
            amount: sar(amount),
            // Money really received by the company, so it pays for anything.
            transportAmount: 0,
            type: 'REFUND',
            description: `إيداع معتمد عن الحجز ${referenceOf(hold)}`,
            bookingId: hold.bookingId ?? undefined,
            createdById: actor.userId,
          }),
        );
        if (hold.booking) {
          await this.ledger.walletRefund(tx, { bookingId: hold.booking.id, amount: sar(amount), actorId: actor.userId });
          // Read again for each amount: a booking may hold more than one, and a sum added to an empty figure stays empty.
          const { refundAmount } = await tx.booking.findUniqueOrThrow({ where: { id: hold.booking.id }, select: { refundAmount: true } });
          await tx.booking.update({ where: { id: hold.booking.id }, data: { heldForCustomer: { decrement: sar(amount) }, refundAmount: sar(halalas(refundAmount ?? 0) + amount) } });
        }
        await this.move(tx, actor, hold, { kind: 'WALLET', amount, requestId: request.id });
        await this.record(tx, hold, 'WALLET_DEPOSIT_APPROVED', actor, { ip, after: { amount: sar(amount), request: request.number, requestedBy: request.requestedByName } });
      }
      const row = await tx.walletDepositRequest.update({ where: { id }, data: { status: 'APPROVED', decidedById: actor.userId, decidedByName: actor.name ?? null, decidedAt: new Date() } });
      await this.notifications.toUser(tx, 'WALLET_CREDITED', userId, { amount: formatSar(sar(total)), walletBalance: formatSar(balance) });
      await this.tellRequester(tx, row, 'اعتُمد', `اعتمده ${actor.name ?? 'المدير'}`);
      return this.requestView(row, actor, await this.approver(tx, actor));
    }, TX_OPTIONS);
  }

  /** The amount stays held for the customer, to be handed back or asked for again. */
  async reject(actor: CashActor, id: string, reason: string, ip?: string) {
    return this.prisma.$transaction(async (tx) => {
      const request = await this.pendingRequest(tx, actor, id);
      const holds = request.holds.filter((hold) => hold.status === 'REQUESTED');
      await tx.customerHold.updateMany({ where: { id: { in: holds.map((hold) => hold.id) } }, data: { status: 'HELD' } });
      const row = await tx.walletDepositRequest.update({ where: { id }, data: { status: 'REJECTED', rejectReason: reason, decidedById: actor.userId, decidedByName: actor.name ?? null, decidedAt: new Date() } });
      for (const hold of holds) await this.record(tx, hold, 'WALLET_DEPOSIT_REJECTED', actor, { reason, ip, after: { amount: Number(hold.remaining), request: request.number } });
      await this.tellRequester(tx, row, 'رُفض', `السبب: ${reason}`);
      return this.requestView(row, actor, await this.approver(tx, actor));
    }, TX_OPTIONS);
  }

  private tellRequester(tx: Db, request: Prisma.WalletDepositRequestGetPayload<object>, decision: string, note: string) {
    return this.notifications.toUser(tx, 'STAFF_WALLET_DEPOSIT_DECIDED', request.requestedById, {
      amount: formatSar(request.amount),
      customerName: request.customerName,
      bookingReference: request.bookingReferences.join(' و'),
      depositDecision: decision,
      reviewNote: note,
    });
  }

  // ---------------------------------------------------------------- balances from before

  /** Balances already in wallets are left as they are; this lists them for the branch manager to look over. */
  async walletReview(actor: CashActor, query: WalletReviewQuery) {
    const page = query.page ?? 1;
    const scope = await loadScopeFor(this.prisma, actor, APPROVE_KEY);
    const text = query.search ? { contains: query.search, mode: 'insensitive' as const } : null;
    const where: Prisma.UserWhereInput = { AND: [customerWhere(scope), { walletBalance: { gt: 0 } }, ...(text ? [{ OR: [{ name: text }, { phone: text }] }] : [])] };
    const [rows, sums] = await Promise.all([
      this.prisma.user.findMany({
        where,
        orderBy: { walletBalance: 'desc' },
        skip: (page - 1) * PAGE_SIZE,
        take: PAGE_SIZE,
        select: {
          id: true,
          name: true,
          phone: true,
          walletBalance: true,
          walletTransportBalance: true,
          walletTransactions: { where: { type: 'REFUND' }, orderBy: { createdAt: 'desc' }, take: 5, select: { amount: true, description: true, createdAt: true } },
        },
      }),
      this.prisma.user.aggregate({ where, _count: true, _sum: { walletBalance: true } }),
    ]);
    return {
      total: sums._count,
      page,
      pageSize: PAGE_SIZE,
      balance: Number(sums._sum.walletBalance ?? 0),
      items: rows.map((row) => ({
        id: row.id,
        name: row.name,
        phone: row.phone,
        balance: Number(row.walletBalance),
        /** Compensations and promotional credit inside it: not a refund, so outside this review. */
        transportOnly: Number(row.walletTransportBalance),
        refunds: row.walletTransactions.map((entry) => ({ amount: Number(entry.amount), description: entry.description, createdAt: entry.createdAt })),
      })),
    };
  }
}
