import { BadRequestException, ConflictException, ForbiddenException, forwardRef, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { GeneralExpenseCategory, Prisma } from '@prisma/client';
import { InvoiceLedgerService } from '../../common/services/invoice-ledger.service';
import { PrismaService } from '../../common/services/prisma.service';
import { vatInside } from '../../common/utils/invoice.util';
import { assertBranchRecord, branchLimitOf, FINANCE_ALL_BRANCHES, ScopedActor } from '../../common/utils/branch-scope.util';
import { halalas } from '../../common/utils/payment.util';
import { riyadhDate, riyadhDayRange } from '../../common/utils/time.util';
import { CashActor, CashService, readInvoiceFiles, UploadedInvoice } from '../cash/cash.service';
import { TripAccountsService } from '../invoices/trip-accounts.service';
import { CreateGeneralExpenseDto, GeneralExpensesQuery } from './closings.dto';
import { assertPeriodOpen } from './period-lock';

const PAGE_SIZE = 50;
const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };
const sar = (value: number) => Math.round(value) / 100;

export const EXPENSE_CATEGORY_LABELS: Record<GeneralExpenseCategory, string> = {
  OFFICE_RENT: 'إيجار مقر',
  UTILITIES: 'كهرباء ومياه',
  TELECOM: 'اتصالات وإنترنت',
  SUPPLIES: 'قرطاسية ومستلزمات',
  MAINTENANCE: 'صيانة المكاتب',
  GOVERNMENT: 'رسوم حكومية',
  MARKETING: 'تسويق وإعلان',
  HOSPITALITY: 'ضيافة ونظافة',
  MARKETER_COMMISSION: 'عمولة مسوّق',
  OTHER: 'مصاريف أخرى',
};

/** Company expenses outside the trips: premises rent and what running the offices costs. */
@Injectable()
export class GeneralExpensesService {
  constructor(
    private prisma: PrismaService,
    private ledger: InvoiceLedgerService,
    private cash: CashService,
    // trip-accounts reads this file's labels, so the service is reached lazily.
    @Inject(forwardRef(() => TripAccountsService)) private tripAccounts: TripAccountsService,
  ) {}

  async list(query: GeneralExpensesQuery, actor?: ScopedActor) {
    // An employee held to one branch sees that branch's expenses only (the head office's, for one without a branch).
    const limit = await branchLimitOf(this.prisma, actor, FINANCE_ALL_BRANCHES);
    const requested = query.branchId === 'none' ? null : query.branchId || undefined;
    if (!limit.all && requested !== undefined && requested !== limit.branchId) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
    // undefined: every branch; null: the head office's own; otherwise one branch.
    const branchFilter: string | null | undefined = limit.all ? requested : limit.branchId;
    const from = query.from ?? `${riyadhDate(new Date()).slice(0, 7)}-01`;
    const to = query.to ?? riyadhDate(new Date());
    const [first, last] = from <= to ? [from, to] : [to, from];
    if (!riyadhDayRange(first) || !riyadhDayRange(last)) throw new BadRequestException('التاريخ غير صحيح');
    const where: Prisma.GeneralExpenseWhereInput = {
      // One trip's expenses are wanted whole, whatever days they fell on.
      ...(query.tripId ? { tripId: query.tripId } : { spentOn: { gte: new Date(`${first}T00:00:00Z`), lte: new Date(`${last}T00:00:00Z`) } }),
      ...(query.category && { category: query.category }),
      ...(branchFilter !== undefined && { branchId: branchFilter }),
    };
    const page = query.page ?? 1;
    const [rows, total, groups, branches, trips] = await Promise.all([
      this.prisma.generalExpense.findMany({
        where,
        orderBy: [{ spentOn: 'desc' }, { number: 'desc' }],
        skip: (page - 1) * PAGE_SIZE,
        take: PAGE_SIZE,
        include: { branch: { select: { name: true } }, trip: { select: { tripCode: true } }, attachments: { select: { id: true, fileName: true, size: true }, orderBy: { createdAt: 'asc' } } },
      }),
      this.prisma.generalExpense.count({ where }),
      this.prisma.generalExpense.groupBy({ by: ['category'], where: { ...where, voidedAt: null }, _sum: { amount: true, vat: true }, _count: true }),
      // The branches filter offers only what the employee may open.
      this.prisma.branch.findMany({ where: limit.all ? {} : { id: { in: limit.branchId ? [limit.branchId] : [] } }, select: { id: true, name: true, isActive: true }, orderBy: { name: 'asc' } }),
      this.tripOptions(),
    ]);
    // The box each cash expense left, as its drawer log names it.
    const paidFrom = await this.prisma.cashMovement.findMany({
      where: { generalExpenseId: { in: rows.map((row) => row.id) }, type: 'EXPENSE_PAYMENT' },
      select: { generalExpenseId: true, session: { select: { kind: true, holderName: true } } },
    });
    const drawerOf = new Map(paidFrom.map((m) => [m.generalExpenseId, m.session.kind === 'CASHIER' ? `صندوق ${m.session.holderName ?? 'الكاشير'}` : 'الصندوق الأساسي']));
    const totalOf = (match: (category: GeneralExpenseCategory) => boolean) =>
      sar(groups.filter((group) => match(group.category)).reduce((sum, group) => sum + halalas(group._sum.amount ?? 0), 0));
    return {
      from: first,
      to: last,
      page,
      pageSize: PAGE_SIZE,
      total,
      branches,
      trips,
      categories: Object.entries(EXPENSE_CATEGORY_LABELS).map(([key, label]) => ({ key, label })),
      summary: {
        rent: totalOf((category) => category === 'OFFICE_RENT'),
        offices: totalOf((category) => category !== 'OFFICE_RENT'),
        total: totalOf(() => true),
        vat: sar(groups.reduce((sum, group) => sum + halalas(group._sum.vat ?? 0), 0)),
        byCategory: groups
          .map((group) => ({ category: group.category, label: EXPENSE_CATEGORY_LABELS[group.category], count: group._count, amount: Number(group._sum.amount ?? 0) }))
          .sort((a, b) => b.amount - a.amount),
      },
      items: rows.map((row) => ({
        id: row.id,
        number: row.number,
        category: row.category,
        categoryLabel: EXPENSE_CATEGORY_LABELS[row.category],
        branchId: row.branchId,
        branchName: row.branch?.name ?? null,
        tripId: row.tripId,
        tripCode: row.trip?.tripCode ?? null,
        amount: Number(row.amount),
        vat: Number(row.vat),
        hasTaxInvoice: row.hasTaxInvoice,
        method: row.method,
        supplierName: row.supplierName,
        description: row.description,
        notes: row.notes,
        spentOn: row.spentOn.toISOString().slice(0, 10),
        createdByName: row.createdByName,
        drawer: drawerOf.get(row.id) ?? null,
        createdAt: row.createdAt,
        voidedAt: row.voidedAt,
        voidedByName: row.voidedByName,
        voidReason: row.voidReason,
        attachments: row.attachments,
      })),
    };
  }

  async create(actor: CashActor, dto: CreateGeneralExpenseDto, files: UploadedInvoice[] = []) {
    const idempotencyKey = `${actor.userId}:${dto.idempotencyKey}`;
    const repeated = await this.prisma.generalExpense.findUnique({ where: { idempotencyKey } });
    if (repeated) return repeated;

    const day = riyadhDayRange(dto.spentOn);
    if (!day) throw new BadRequestException('التاريخ غير صحيح');
    if (day.start > new Date()) throw new BadRequestException('لا يمكن تسجيل مصروف بتاريخ لاحق');
    if (dto.branchId) {
      const branch = await this.prisma.branch.count({ where: { id: dto.branchId } });
      if (!branch) throw new BadRequestException('الفرع غير موجود');
    }
    if (dto.tripId) {
      const trip = await this.prisma.trip.findUnique({ where: { id: dto.tripId }, select: { tripStatus: true } });
      if (!trip) throw new BadRequestException('الرحلة غير موجودة');
      if (trip.tripStatus === 'DRAFT') throw new BadRequestException('هذه الرحلة ما زالت مسودة');
    }
    await this.assertPeriodOpen(dto.spentOn);
    // Reclaiming VAT needs a document the authority can ask for.
    if (dto.hasTaxInvoice && files.length === 0) throw new BadRequestException('ارفع الفاتورة الضريبية');
    const invoices = readInvoiceFiles(files, actor.userId);
    const vatRate = await this.ledger.vatRate(this.prisma);
    const vat = dto.hasTaxInvoice ? vatInside(halalas(dto.amount), vatRate) : 0;

    // Cash paid by someone holding a box leaves that box, so the drawer's count follows the money.
    // A cashier's open box names the branch when none was chosen.
    let branchId = dto.branchId ?? null;
    if (dto.method === 'CASH' && !branchId) {
      const own = await this.prisma.cashSession.findFirst({ where: { holderId: actor.userId, kind: 'CASHIER', status: 'OPEN' }, select: { branchId: true } });
      branchId = own?.branchId ?? null;
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        const box = dto.method === 'CASH' && branchId ? await this.cash.generalExpenseDrawer(tx, actor, branchId) : null;
        if (box && dto.spentOn !== riyadhDate(new Date())) throw new BadRequestException('المصروف النقدي من الصندوق يُسجَّل بتاريخ اليوم');
        const expense = await tx.generalExpense.create({
          data: {
            category: dto.category,
            branchId,
            tripId: dto.tripId ?? null,
            amount: dto.amount,
            vat: vat / 100,
            hasTaxInvoice: dto.hasTaxInvoice,
            method: dto.method,
            supplierName: dto.supplierName || null,
            description: dto.description,
            notes: dto.notes || null,
            spentOn: new Date(`${dto.spentOn}T00:00:00Z`),
            idempotencyKey,
            createdById: actor.userId,
            createdByName: actor.name ?? null,
            ...(invoices.length && { attachments: { create: invoices } }),
          },
          });
        const drawer = box ? await this.cash.generalExpenseMovement(tx, actor, box.drawer, box.branch.name, 'EXPENSE_PAYMENT', dto.amount, expense.id) : null;
        // Named on a trip, it is that trip's cost: a journey already closed posts the difference.
        if (expense.tripId) await this.tripAccounts.repostIfClosed(tx, expense.tripId, actor);
        return { ...expense, drawer: drawer?.name ?? null };
      }, TX_OPTIONS);
    } catch (err) {
      // Two identical submits raced; the winner's expense is the answer to both.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const winner = await this.prisma.generalExpense.findUnique({ where: { idempotencyKey } });
        if (winner) return winner;
      }
      throw err;
    }
  }

  async void(actor: CashActor, id: string, reason: string) {
    const expense = await this.prisma.generalExpense.findUnique({ where: { id }, select: { spentOn: true, voidedAt: true, amount: true, tripId: true, branchId: true, marketerPayout: { select: { number: true } } } });
    if (!expense) throw new NotFoundException('هذا المصروف غير موجود');
    await assertBranchRecord(this.prisma, actor, expense.branchId, FINANCE_ALL_BRANCHES);
    if (expense.voidedAt) throw new ConflictException('هذا المصروف ملغى مسبقًا');
    // A marketer payout's commissions must be owed again with it, so it is cancelled from the marketer's statement.
    if (expense.marketerPayout) throw new ConflictException(`هذا المصروف صرف عمولة مسوّق (رقم ${expense.marketerPayout.number})، ألغِه من كشف حساب المسوّق`);
    await this.assertPeriodOpen(expense.spentOn.toISOString().slice(0, 10));
    return this.prisma.$transaction(async (tx) => {
      const voided = await tx.generalExpense.updateMany({
        where: { id, voidedAt: null },
        data: { voidedAt: new Date(), voidedByName: actor.name ?? null, voidReason: reason },
      });
      if (voided.count === 0) throw new ConflictException('هذا المصروف ملغى مسبقًا');
      // A trip's cost taken off after its journey closed: the difference is posted.
      if (expense.tripId) await this.tripAccounts.repostIfClosed(tx, expense.tripId, actor);
      // Cash that left a box goes back by a reversing entry: into the same box while it is still open today, else the voider's own box.
      const paid = await tx.cashMovement.findFirst({ where: { generalExpenseId: id, type: 'EXPENSE_PAYMENT' }, include: { session: true } });
      if (!paid) return { success: true, drawer: null };
      const today = riyadhDate(new Date());
      const same = paid.session.status === 'OPEN' && paid.session.businessDate.toISOString().slice(0, 10) === today;
      let box: { drawer: typeof paid.session; branchName: string } | null = null;
      if (same) {
        const branch = await this.cash.lockBranchFor(tx, paid.session.branchId);
        box = { drawer: paid.session, branchName: branch.name };
      } else {
        const mine = await this.cash.generalExpenseDrawer(tx, actor, paid.session.branchId);
        if (mine) box = { drawer: mine.drawer, branchName: mine.branch.name };
      }
      if (!box) throw new ConflictException('المبلغ خرج من صندوق مغلق الآن، افتح صندوقك اليوم في نفس الفرع ليرجع المبلغ إليه ثم ألغِ المصروف');
      const drawer = await this.cash.generalExpenseMovement(tx, actor, box.drawer, box.branchName, 'EXPENSE_REVERSAL', Number(expense.amount), id);
      return { success: true, drawer: drawer.name };
    }, TX_OPTIONS);
  }

  /** The trips an expense can be spent on: the recent ones, newest first. */
  private tripOptions() {
    const since = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    return this.prisma.trip.findMany({
      where: { tripStatus: { notIn: ['DRAFT', 'CANCELLED'] }, departureTime: { gte: since } },
      select: { id: true, tripCode: true, origin: true, destination: true, departureTime: true },
      orderBy: { departureTime: 'desc' },
      take: 300,
    });
  }

  async attachment(id: string, actor?: ScopedActor) {
    const file = await this.prisma.generalExpenseAttachment.findUnique({ where: { id }, include: { expense: { select: { branchId: true } } } });
    if (!file) throw new NotFoundException('الملف غير موجود');
    await assertBranchRecord(this.prisma, actor, file.expense.branchId, FINANCE_ALL_BRANCHES);
    return file;
  }

  /** A day inside an approved comprehensive closing is final: void that closing before changing its expenses. */
  private assertPeriodOpen(day: string) {
    return assertPeriodOpen(this.prisma, day);
  }
}
