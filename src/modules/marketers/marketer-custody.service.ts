import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppSettingsService } from '../../common/services/app-settings.service';
import { formatSar } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { imageTypeOf } from '../../common/utils/image-type.util';
import { journeyLegs, legOwed } from '../../common/utils/journey-money.util';
import { halalas } from '../../common/utils/payment.util';
import { CashService, cleanFileName, UploadedInvoice } from '../cash/cash.service';
import { CollectionsService } from '../cash/collections.service';
import { assertPeriodOpen } from '../closings/period-lock';
import { sellingMarketer, SellingMarketer } from './marketer-booking.util';
import { allocateOldestFirst, capMessage, custodyLimits, custodyStanding, custodyStandings, lockMarketer, overCap } from './marketer-custody.util';
import { CustodyCashDto, CustodyTransferDto, MarketerCollectDto } from './marketers.dto';
import { MarketerActor } from './marketers.service';
import { MARKETER_CUSTODY_KEYS, assertMarketerInScope, marketerScopeWhere } from './marketer-scope.util';

const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };
const sar = (value: number) => Math.round(value) / 100;
export const MAX_RECEIPT_BYTES = 5 * 1024 * 1024;
const KIND_LABELS = { BRANCH_CASH: 'تسليم نقدي في فرع', BANK_TRANSFER: 'تحويل بنكي', COMMISSION: 'خصم من العمولة' } as const;
const STATUS_LABELS = { PENDING: 'بانتظار الاعتماد', CONFIRMED: 'معتمد', REJECTED: 'مرفوض', VOIDED: 'ملغى' } as const;

/** The receipt's type is decided by its own bytes: a picture or a PDF, nothing that could run. */
const receiptTypeOf = (file: Buffer) => (file.subarray(0, 5).toString('latin1') === '%PDF-' ? 'application/pdf' : imageTypeOf(file));

/**
 * عهدة المسوّق (client decision 2026-12-12): a marketer allowed to collect takes cash from their own customers; it is the
 * company's money in their hands until it reaches the company, by cash handed in at any branch's cashier box (counted as
 * that branch's cash, into the receiving cashier's box), a bank transfer with its receipt (the office confirms it), or
 * kept off their commission when it is paid. Past their cap (an amount, or days held) they collect nothing more, and,
 * when set so for them, book nothing more either.
 */
@Injectable()
export class MarketerCustodyService {
  constructor(
    private prisma: PrismaService,
    private appSettings: AppSettingsService,
    private cash: CashService,
    private collections: CollectionsService,
  ) {}

  private async seller(actor: MarketerActor) {
    const seller = await sellingMarketer(this.prisma, actor);
    if (!seller) throw new ForbiddenException('هذه الشاشة لحسابات المسوّقين');
    return seller;
  }

  private assertCollects(seller: SellingMarketer) {
    if (!seller.powers.collect) throw new ForbiddenException('التحصيل من العملاء غير مفعّل لحسابك، تواصل مع الإدارة');
  }

  // ───────────────────────── the marketer's own side ─────────────────────────

  /** «عهدتي»: what the marketer holds, the cap, their collections and settlements. An employee sees what they collected. */
  async mine(actor: MarketerActor) {
    const seller = await this.seller(actor);
    return this.view(seller.id, seller.employeeId);
  }

  /** The marketer takes a customer's payment on their own booking into their custody. */
  async collect(actor: MarketerActor, bookingId: string, dto: MarketerCollectDto) {
    const seller = await this.seller(actor);
    this.assertCollects(seller);
    const booking = await this.prisma.booking.findUnique({ where: { id: bookingId }, select: { id: true, marketerId: true, marketerEmployeeId: true, bookingReference: true } });
    if (!booking || booking.marketerId !== seller.id) throw new NotFoundException('الحجز ليس من حجوزاتك');
    if (seller.employeeId && booking.marketerEmployeeId !== seller.employeeId) throw new ForbiddenException('هذا الحجز سجّله موظف آخر في الشركة');
    const marketer = await this.prisma.marketer.findUniqueOrThrow({ where: { id: seller.id }, select: { custodyLimit: true, custodyMaxDays: true } });
    const limits = await custodyLimits(this.appSettings, marketer);
    const name = seller.employeeName ?? seller.name;
    const cashActor = { userId: actor.userId, role: actor.role, name, permissions: actor.permissions };

    return this.prisma.$transaction(async (tx) => {
      // The marketer first, then the booking (inside collectInTx): a settlement takes them in the same order.
      await lockMarketer(tx, seller.id);
      const repeatedKey = `${actor.userId}:mk:${dto.idempotencyKey}`;
      const repeated = await tx.bookingCollection.findFirst({ where: { OR: [{ idempotencyKey: repeatedKey }, { idempotencyKey: { startsWith: `${repeatedKey}:` } }] }, select: { id: true } });
      if (!repeated) {
        const standing = await custodyStanding(tx, seller.id);
        const state = overCap(standing, limits);
        if (state.over) throw new ForbiddenException(capMessage(state, limits));
        if (limits.limit > 0 && standing.held + halalas(dto.amount) > limits.limit) {
          throw new ForbiddenException(`بهذا المبلغ تتجاوز عهدتك السقف (${sar(limits.limit)} ر.س). المتاح لك ${sar(limits.limit - standing.held)} ر.س`);
        }
      }
      const owed = (await journeyLegs(tx, booking.id)).reduce((sum, leg) => sum + legOwed(leg), 0);
      const shares = await this.collections.collectJourneyInTx(tx, cashActor, booking.id, {
        method: 'CASH',
        amount: dto.amount,
        crewCustody: true,
        reference: `حصّله المسوّق ${seller.code}: ${name}`,
        idempotencyKey: `mk:${dto.idempotencyKey}`,
      });
      const existing = await tx.marketerCollection.findUnique({ where: { collectionId: shares[0].collection.id } });
      if (!existing) {
        for (const share of shares) {
          await tx.marketerCollection.create({
            data: {
              marketerId: seller.id,
              marketerEmployeeId: seller.employeeId,
              holderId: actor.userId,
              holderName: name,
              bookingId: share.bookingId,
              collectionId: share.collection.id,
              amount: sar(share.amount),
            },
          });
        }
      }
      return { bookingReference: booking.bookingReference, amount: dto.amount, remaining: sar(Math.max(0, owed - halalas(dto.amount))), repeated: !!existing };
    }, TX_OPTIONS);
  }

  /** The marketer records a bank transfer of their custody, with its receipt; it counts once the office confirms it. */
  async recordTransfer(actor: MarketerActor, dto: CustodyTransferDto, file?: UploadedInvoice) {
    const seller = await this.seller(actor);
    this.assertCollects(seller);
    if (!file) throw new BadRequestException('أرفق إيصال التحويل');
    return this.createTransfer(actor, seller.id, dto, file, false);
  }

  // ───────────────────────── the office's side ─────────────────────────

  /** Every marketer with custody, or a pending transfer, for «عهد المسوّقين». */
  async overview(actor?: MarketerActor) {
    // «فرعه / مدينته» (marketers.custody): the marketers tied to the employee's branch / cities (marketer-scope.util).
    const reach = await marketerScopeWhere(this.prisma, actor, MARKETER_CUSTODY_KEYS);
    const ids = (
      await this.prisma.marketerCollection.groupBy({ by: ['marketerId'], where: { marketer: reach } })
    ).map((row) => row.marketerId);
    const [standings, marketers, pending] = await Promise.all([
      custodyStandings(this.prisma, ids),
      this.prisma.marketer.findMany({ where: { id: { in: ids } }, select: { id: true, code: true, name: true, status: true, custodyLimit: true, custodyMaxDays: true } }),
      this.prisma.marketerSettlement.count({ where: { status: 'PENDING', marketer: reach } }),
    ]);
    const rows = [];
    for (const marketer of marketers) {
      const standing = standings.get(marketer.id)!;
      const limits = await custodyLimits(this.appSettings, marketer);
      const state = overCap(standing, limits);
      rows.push({
        id: marketer.id,
        code: marketer.code,
        name: marketer.name,
        status: marketer.status,
        collected: sar(standing.collected),
        held: sar(standing.held),
        pending: sar(standing.pending),
        oldestAt: standing.oldestAt,
        days: state.days,
        limit: limits.limit > 0 ? sar(limits.limit) : null,
        maxDays: limits.maxDays > 0 ? limits.maxDays : null,
        over: state.over,
      });
    }
    rows.sort((a, b) => b.held - a.held);
    return {
      items: rows,
      totals: { held: sar(rows.reduce((sum, row) => sum + halalas(row.held), 0)), pending: sar(rows.reduce((sum, row) => sum + halalas(row.pending), 0)), pendingCount: pending },
    };
  }

  async ofMarketer(marketerId: string, actor?: MarketerActor) {
    if (!(await this.prisma.marketer.count({ where: { id: marketerId } }))) throw new NotFoundException('المسوّق غير موجود');
    if (actor) await assertMarketerInScope(this.prisma, actor, marketerId, MARKETER_CUSTODY_KEYS);
    return this.view(marketerId, null);
  }

  /** A cashier takes the marketer's custody in cash into their own open box, as that branch's booking cash. */
  async receiveCash(actor: MarketerActor, marketerId: string, dto: CustodyCashDto) {
    await this.cash.assertBranchAccess(actor, dto.branchId);
    await assertMarketerInScope(this.prisma, actor, marketerId, MARKETER_CUSTODY_KEYS);
    const idempotencyKey = `${actor.userId}:${dto.idempotencyKey}`;
    const repeated = await this.prisma.marketerSettlement.findUnique({ where: { idempotencyKey }, select: { id: true } });
    if (repeated) return this.settlementRow(repeated.id);
    const marketer = await this.prisma.marketer.findUnique({ where: { id: marketerId }, select: { id: true, code: true, name: true } });
    if (!marketer) throw new NotFoundException('المسوّق غير موجود');
    const id = await this.prisma.$transaction(async (tx) => {
      // Branch (with the box), then the marketer, then the bookings: the order every other writer takes them in.
      const box = await this.cash.openDrawer(tx, dto.branchId, actor);
      await lockMarketer(tx, marketerId);
      const parts = await allocateOldestFirst(tx, marketerId, halalas(dto.amount));
      const now = new Date();
      const settlement = await tx.marketerSettlement.create({
        data: {
          marketerId,
          kind: 'BRANCH_CASH',
          status: 'CONFIRMED',
          amount: dto.amount,
          branchId: dto.branchId,
          sessionId: box.id,
          note: dto.note || null,
          idempotencyKey,
          createdById: actor.userId,
          createdByName: actor.name ?? null,
          decidedById: actor.userId,
          decidedByName: actor.name ?? null,
          decidedAt: now,
          allocations: { create: parts.map((part) => ({ collectionId: part.collectionId, amount: sar(part.amount) })) },
        },
      });
      // Each booking's share enters the box as its receipt, so the box, the booking and the branch's cash all agree.
      for (const part of parts) {
        await tx.cashMovement.create({
          data: {
            sessionId: box.id,
            type: 'BOOKING_RECEIPT',
            amount: sar(part.amount),
            bookingId: part.bookingId,
            marketerSettlementId: settlement.id,
            createdById: actor.userId,
            createdByName: actor.name ?? null,
          },
        });
      }
      return settlement.id;
    }, TX_OPTIONS);
    return this.settlementRow(id);
  }

  /** The office records a transfer the marketer made: confirmed at once, since the office saw it in the account. */
  async recordTransferFor(actor: MarketerActor, marketerId: string, dto: CustodyTransferDto, file?: UploadedInvoice) {
    await assertMarketerInScope(this.prisma, actor, marketerId, MARKETER_CUSTODY_KEYS);
    return this.createTransfer(actor, marketerId, dto, file, true);
  }

  async confirm(actor: MarketerActor, settlementId: string) {
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.marketerSettlement.findUnique({ where: { id: settlementId }, select: { marketerId: true } });
      if (!row) throw new NotFoundException('التحويل غير موجود');
      await assertMarketerInScope(tx, actor, row.marketerId, MARKETER_CUSTODY_KEYS);
      await lockMarketer(tx, row.marketerId);
      const { count } = await tx.marketerSettlement.updateMany({
        where: { id: settlementId, status: 'PENDING' },
        data: { status: 'CONFIRMED', decidedById: actor.userId, decidedByName: actor.name ?? null, decidedAt: new Date() },
      });
      if (count === 0) throw new ConflictException('هذا التحويل لم يعد بانتظار الاعتماد');
    }, TX_OPTIONS);
    return this.settlementRow(settlementId);
  }

  /** A transfer refused (not found in the account, wrong amount): its cash is the marketer's to hand in again. */
  async reject(actor: MarketerActor, settlementId: string, reason: string) {
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.marketerSettlement.findUnique({ where: { id: settlementId }, select: { marketerId: true } });
      if (!row) throw new NotFoundException('التحويل غير موجود');
      await assertMarketerInScope(tx, actor, row.marketerId, MARKETER_CUSTODY_KEYS);
      await lockMarketer(tx, row.marketerId);
      const { count } = await tx.marketerSettlement.updateMany({
        where: { id: settlementId, status: 'PENDING' },
        data: { status: 'REJECTED', decidedById: actor.userId, decidedByName: actor.name ?? null, decidedAt: new Date(), rejectReason: reason },
      });
      if (count === 0) throw new ConflictException('هذا التحويل لم يعد بانتظار الاعتماد');
      await tx.marketerSettlementAllocation.deleteMany({ where: { settlementId } });
    }, TX_OPTIONS);
    return this.settlementRow(settlementId);
  }

  /** Pending bank transfers, oldest first, for the office to confirm. */
  async pendingTransfers(actor?: MarketerActor) {
    const reach = await marketerScopeWhere(this.prisma, actor, MARKETER_CUSTODY_KEYS);
    const rows = await this.prisma.marketerSettlement.findMany({ where: { status: 'PENDING', marketer: reach }, orderBy: { createdAt: 'asc' }, take: 200, select: { id: true } });
    return Promise.all(rows.map((row) => this.settlementRow(row.id)));
  }

  /** A transfer's receipt: for the office, or the marketer who sent it. */
  async receipt(actor: MarketerActor, settlementId: string) {
    const row = await this.prisma.marketerSettlement.findUnique({ where: { id: settlementId }, select: { marketerId: true, receiptData: true, receiptName: true, receiptType: true } });
    if (!row?.receiptData) throw new NotFoundException('لا يوجد إيصال');
    if (!actor.permissions.includes('marketers.custody') && actor.role !== 'ADMIN') {
      const seller = await sellingMarketer(this.prisma, actor);
      if (seller?.id !== row.marketerId) throw new ForbiddenException('ليست لديك صلاحية لعرض هذا الإيصال');
    } else {
      await assertMarketerInScope(this.prisma, actor, row.marketerId, MARKETER_CUSTODY_KEYS);
    }
    return { data: row.receiptData, fileName: row.receiptName ?? 'receipt', mimeType: row.receiptType ?? 'application/octet-stream', size: row.receiptData.length };
  }

  // ───────────────────────── shared ─────────────────────────

  private async createTransfer(actor: MarketerActor, marketerId: string, dto: CustodyTransferDto, file: UploadedInvoice | undefined, confirmed: boolean) {
    const idempotencyKey = `${actor.userId}:${dto.idempotencyKey}`;
    const repeated = await this.prisma.marketerSettlement.findUnique({ where: { idempotencyKey }, select: { id: true } });
    if (repeated) return this.settlementRow(repeated.id);
    let receipt: { receiptData: Buffer; receiptName: string; receiptType: string } | null = null;
    if (file) {
      if (file.size > MAX_RECEIPT_BYTES) throw new BadRequestException('حجم الإيصال أكبر من 5 ميجابايت');
      const type = receiptTypeOf(file.buffer);
      if (!type) throw new BadRequestException('الإيصال صورة (JPG أو PNG أو WEBP) أو ملف PDF');
      receipt = { receiptData: file.buffer, receiptName: cleanFileName(file.originalname), receiptType: type };
    }
    if (confirmed) await assertPeriodOpen(this.prisma, new Date().toISOString().slice(0, 10));
    const id = await this.prisma.$transaction(async (tx) => {
      await lockMarketer(tx, marketerId);
      const parts = await allocateOldestFirst(tx, marketerId, halalas(dto.amount));
      const now = new Date();
      const settlement = await tx.marketerSettlement.create({
        data: {
          marketerId,
          kind: 'BANK_TRANSFER',
          status: confirmed ? 'CONFIRMED' : 'PENDING',
          amount: dto.amount,
          reference: dto.reference || null,
          note: dto.note || null,
          ...receipt,
          idempotencyKey,
          createdById: actor.userId,
          createdByName: actor.name ?? null,
          ...(confirmed && { decidedById: actor.userId, decidedByName: actor.name ?? null, decidedAt: now }),
          allocations: { create: parts.map((part) => ({ collectionId: part.collectionId, amount: sar(part.amount) })) },
        },
      });
      return settlement.id;
    }, TX_OPTIONS);
    return this.settlementRow(id);
  }

  private async view(marketerId: string, employeeId: string | null) {
    const marketer = await this.prisma.marketer.findUniqueOrThrow({ where: { id: marketerId }, select: { id: true, code: true, name: true, custodyLimit: true, custodyMaxDays: true, blockBookingOverCap: true } });
    const [standing, limits, collections, settlements] = await Promise.all([
      custodyStanding(this.prisma, marketerId),
      custodyLimits(this.appSettings, marketer),
      this.prisma.marketerCollection.findMany({
        where: { marketerId, ...(employeeId && { marketerEmployeeId: employeeId }) },
        orderBy: { createdAt: 'desc' },
        take: 100,
        select: { id: true, bookingId: true, amount: true, holderName: true, createdAt: true, allocations: { where: { settlement: { status: 'CONFIRMED' } }, select: { amount: true } } },
      }),
      this.prisma.marketerSettlement.findMany({ where: { marketerId }, orderBy: { createdAt: 'desc' }, take: 50, select: { id: true } }),
    ]);
    const bookings = await this.prisma.booking.findMany({
      where: { id: { in: [...new Set(collections.map((row) => row.bookingId))] } },
      select: { id: true, bookingReference: true, user: { select: { name: true, phone: true } } },
    });
    const byId = new Map(bookings.map((row) => [row.id, row]));
    const state = overCap(standing, limits);
    return {
      marketer: { id: marketer.id, code: marketer.code, name: marketer.name, blockBookingOverCap: marketer.blockBookingOverCap },
      standing: {
        collected: sar(standing.collected),
        settled: sar(standing.settled),
        pending: sar(standing.pending),
        held: sar(standing.held),
        open: sar(standing.open),
        oldestAt: standing.oldestAt,
        days: state.days,
        limit: limits.limit > 0 ? sar(limits.limit) : null,
        maxDays: limits.maxDays > 0 ? limits.maxDays : null,
        overAmount: state.overAmount,
        overDays: state.overDays,
        // How much more may be collected before the cap; null when there is no amount cap.
        room: limits.limit > 0 ? sar(Math.max(0, limits.limit - standing.held)) : null,
      },
      collections: collections.map((row) => {
        const booking = byId.get(row.bookingId);
        const settled = row.allocations.reduce((sum, part) => sum + halalas(part.amount), 0);
        return {
          id: row.id,
          bookingId: row.bookingId,
          bookingReference: booking?.bookingReference ?? null,
          customerName: booking?.user.name ?? null,
          customerPhone: booking?.user.phone ?? null,
          amount: Number(row.amount),
          settled: sar(settled),
          holderName: row.holderName,
          createdAt: row.createdAt,
        };
      }),
      settlements: await Promise.all(settlements.map((row) => this.settlementRow(row.id))),
    };
  }

  private async settlementRow(id: string) {
    const row = await this.prisma.marketerSettlement.findUniqueOrThrow({
      where: { id },
      select: {
        id: true,
        number: true,
        marketerId: true,
        kind: true,
        status: true,
        amount: true,
        branchId: true,
        reference: true,
        note: true,
        receiptName: true,
        createdByName: true,
        createdAt: true,
        decidedByName: true,
        decidedAt: true,
        rejectReason: true,
        marketer: { select: { code: true, name: true } },
      },
    });
    const branch = row.branchId ? await this.prisma.branch.findUnique({ where: { id: row.branchId }, select: { name: true } }) : null;
    return {
      ...row,
      amount: Number(row.amount),
      amountLabel: formatSar(Number(row.amount)),
      kindLabel: KIND_LABELS[row.kind],
      statusLabel: STATUS_LABELS[row.status],
      branchName: branch?.name ?? null,
      hasReceipt: !!row.receiptName,
    };
  }
}

