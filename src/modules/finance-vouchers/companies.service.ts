import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { InvoiceLedgerService } from '../../common/services/invoice-ledger.service';
import { PrismaService } from '../../common/services/prisma.service';
import { amountInWords } from '../../common/utils/invoice.util';
import { riyadhDate } from '../../common/utils/time.util';
import { assertBranchRecord, branchLimitOf, FINANCE_ALL_BRANCHES, NO_BRANCH, ScopedActor, scopedBranchIds } from '../../common/utils/branch-scope.util';
import { CompanyDto, CompanyInvoiceDto, CompanyInvoicesQuery, SupplierDto } from './finance-vouchers.dto';
import { companyBalance, dayOf, halalas, invoiceRemaining, METHOD_LABELS, nextCode, sar, STANDING, supplierBalance } from './vouchers.util';

type Actor = { userId: string; name?: string | null; permissions?: string[] };

/** Who sees every branch's company invoices and receipts; anyone else their own branch's (the head office's with no branch). */
/** The keys whose reach («فرعه / مدينته») decides the supplier balances an employee sees. */
export const SUPPLIER_SCOPE_KEYS = ['suppliers.manage', 'vouchers.view', 'vouchers.create', 'vouchers.approve', 'vouchers.post'];

export const COMPANIES_ALL_BRANCHES = [FINANCE_ALL_BRANCHES, 'vouchers.all_branches'];
type InvoiceLine = { description: string; quantity: number; unitPrice: number };

const invoiceState = (total: number, remaining: number, voided: boolean) => (voided ? 'VOIDED' : remaining <= 0 ? 'PAID' : remaining < total ? 'PARTIAL' : 'UNPAID');

/** Client companies (الشركات), the invoices issued to them by hand, and the general suppliers. */
@Injectable()
export class CompaniesService {
  constructor(
    private prisma: PrismaService,
    private ledger: InvoiceLedgerService,
  ) {}

  // ---------------------------------------------------------------- branch reach

  /**
   * The branch filter for company money: none for whoever sees every branch, otherwise the branches in reach (every branch
   * of the employee's cities with an «all branches» permission, else their own); with cityId, that city's (checked).
   */
  private async branchWhere(actor?: ScopedActor | null, cityId?: string): Promise<{ branchId?: string | null | { in: string[] } }> {
    const ids = await scopedBranchIds(this.prisma, actor, { cityId }, COMPANIES_ALL_BRANCHES);
    if (ids === undefined) return {};
    return ids === null ? { branchId: null } : { branchId: { in: ids } };
  }

  /** A company's balance, over the actor's branch only when they are held to one (the shared companyBalance otherwise). */
  private async balanceOf(companyId: string, scope: { branchId?: string | null | { in: string[] } }) {
    if (!('branchId' in scope)) return companyBalance(this.prisma, companyId);
    const [invoiced, received] = await Promise.all([
      this.prisma.companyInvoice.aggregate({ where: { companyId, voidedAt: null, ...scope }, _sum: { total: true } }),
      this.prisma.financeVoucher.aggregate({ where: { companyId, kind: 'RECEIPT', status: { in: STANDING }, ...scope }, _sum: { amount: true } }),
    ]);
    return { invoiced: halalas(invoiced._sum.total), received: halalas(received._sum.amount), balance: halalas(invoiced._sum.total) - halalas(received._sum.amount) };
  }

  // ---------------------------------------------------------------- companies

  /** What the invoice form needs: the active branches (only their own for an employee held to one) and today's VAT rate. */
  async meta(actor?: ScopedActor) {
    const limit = await branchLimitOf(this.prisma, actor, COMPANIES_ALL_BRANCHES);
    const [branches, vatRate] = await Promise.all([
      this.prisma.branch.findMany({
        where: { isActive: true, ...(!limit.all && { id: { in: limit.branchIds.length ? limit.branchIds : [limit.branchId ?? '__none__'] } }) },
        orderBy: { createdAt: 'asc' },
        select: { id: true, name: true },
      }),
      this.ledger.vatRate(this.prisma),
    ]);
    return { branches, vatRate };
  }

  async listCompanies(q?: string, actor?: ScopedActor) {
    const scope = await this.branchWhere(actor);
    const companies = await this.prisma.clientCompany.findMany({
      where: q ? { OR: [{ name: { contains: q, mode: 'insensitive' } }, { vatNumber: { contains: q } }, { phone: { contains: q } }] } : {},
      orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
      take: 500,
    });
    return Promise.all(
      companies.map(async (company) => {
        const totals = await this.balanceOf(company.id, scope);
        return { ...company, invoiced: sar(totals.invoiced), received: sar(totals.received), balance: sar(totals.balance) };
      }),
    );
  }

  createCompany(actor: Actor, dto: CompanyDto) {
    return this.prisma.clientCompany.create({ data: { ...dto, createdById: actor.userId, createdByName: actor.name ?? null } });
  }

  async updateCompany(id: string, dto: Partial<CompanyDto>) {
    const found = await this.prisma.clientCompany.count({ where: { id } });
    if (!found) throw new NotFoundException('الشركة غير موجودة');
    // A field left empty clears it.
    const data = Object.fromEntries(Object.entries({ vatNumber: null, crNumber: null, phone: null, email: null, city: null, address: null, contactName: null, notes: null, ...dto }));
    return this.prisma.clientCompany.update({ where: { id }, data });
  }

  /** كشف حساب الشركة: its invoices (owed) and receipts (paid), oldest first, with the running balance. */
  async statement(id: string, actor?: ScopedActor) {
    const company = await this.prisma.clientCompany.findUnique({ where: { id } });
    if (!company) throw new NotFoundException('الشركة غير موجودة');
    // Held to one branch: the invoices and receipts of that branch only.
    const scope = await this.branchWhere(actor);
    const [invoices, receipts] = await Promise.all([
      this.prisma.companyInvoice.findMany({ where: { companyId: id, ...scope }, orderBy: { issueDate: 'asc' } }),
      this.prisma.financeVoucher.findMany({
        where: { companyId: id, kind: 'RECEIPT', status: { in: [...STANDING, 'VOIDED'] }, ...scope },
        orderBy: { date: 'asc' },
        include: { companyInvoice: { select: { code: true } } },
      }),
    ]);
    const rows = [
      ...invoices.map((invoice) => ({
        at: dayOf(invoice.issueDate),
        createdAt: invoice.createdAt,
        type: 'INVOICE' as const,
        id: invoice.id,
        code: invoice.code,
        description: invoice.description,
        debit: invoice.voidedAt ? 0 : halalas(invoice.total),
        credit: 0,
        voided: !!invoice.voidedAt,
        note: invoice.voidedAt ? `ملغاة: ${invoice.voidReason ?? ''}` : null,
      })),
      ...receipts.map((voucher) => ({
        at: dayOf(voucher.date),
        createdAt: voucher.createdAt,
        type: 'RECEIPT' as const,
        id: voucher.id,
        code: voucher.code,
        description: voucher.companyInvoice ? `${voucher.description} · فاتورة ${voucher.companyInvoice.code}` : voucher.description,
        debit: 0,
        credit: voucher.status === 'VOIDED' ? 0 : halalas(voucher.amount),
        voided: voucher.status === 'VOIDED',
        note: voucher.status === 'VOIDED' ? `ملغى: ${voucher.voidReason ?? ''}` : METHOD_LABELS[voucher.method],
      })),
    ].sort((a, b) => a.at.localeCompare(b.at) || a.createdAt.getTime() - b.createdAt.getTime());
    let running = 0;
    const entries = rows.map(({ createdAt: _createdAt, ...row }) => {
      running += row.debit - row.credit;
      return { ...row, debit: sar(row.debit), credit: sar(row.credit), balance: sar(running) };
    });
    const totals = await this.balanceOf(id, scope);
    return { company, entries, totals: { invoiced: sar(totals.invoiced), received: sar(totals.received), balance: sar(totals.balance) } };
  }

  // ---------------------------------------------------------------- company invoices

  async listInvoices(query: CompanyInvoicesQuery, actor?: ScopedActor) {
    const where: Prisma.CompanyInvoiceWhereInput = { ...(await this.branchWhere(actor, query.cityId)) };
    if (query.companyId) where.companyId = query.companyId;
    if (query.from || query.to) where.issueDate = { ...(query.from && { gte: new Date(`${query.from}T00:00:00Z`) }), ...(query.to && { lte: new Date(`${query.to}T00:00:00Z`) }) };
    if (query.q) where.OR = [{ code: { contains: query.q.toUpperCase() } }, { description: { contains: query.q, mode: 'insensitive' } }, { company: { name: { contains: query.q, mode: 'insensitive' } } }];
    if (query.status === 'VOIDED') where.voidedAt = { not: null };
    const invoices = await this.prisma.companyInvoice.findMany({
      where,
      orderBy: [{ issueDate: 'desc' }, { createdAt: 'desc' }],
      take: 500,
      include: { company: { select: { id: true, name: true } }, branch: { select: { name: true } } },
    });
    const rows = await Promise.all(invoices.map((invoice) => this.invoiceRow(invoice)));
    return query.status && query.status !== 'VOIDED' ? rows.filter((row) => row.state === query.status) : rows;
  }

  private async invoiceRow(invoice: Prisma.CompanyInvoiceGetPayload<{ include: { company: { select: { id: true; name: true } }; branch: { select: { name: true } } } }>) {
    const remaining = invoice.voidedAt ? 0 : await invoiceRemaining(this.prisma, invoice);
    const total = halalas(invoice.total);
    return {
      id: invoice.id,
      code: invoice.code,
      company: invoice.company,
      branchName: invoice.branch?.name ?? null,
      issueDate: dayOf(invoice.issueDate),
      dueDate: invoice.dueDate ? dayOf(invoice.dueDate) : null,
      description: invoice.description,
      subtotal: Number(invoice.subtotal),
      vat: Number(invoice.vat),
      total: sar(total),
      paid: sar(invoice.voidedAt ? 0 : total - remaining),
      remaining: sar(remaining),
      state: invoiceState(total, remaining, !!invoice.voidedAt),
      createdByName: invoice.createdByName,
      voidedAt: invoice.voidedAt,
      voidedByName: invoice.voidedByName,
      voidReason: invoice.voidReason,
    };
  }

  /** A company's invoices that still have something left, for the receipt voucher's «الفاتورة المرتبطة». */
  async openInvoices(companyId: string, actor?: ScopedActor) {
    const rows = await this.listInvoices({ companyId }, actor);
    return rows.filter((row) => row.state === 'UNPAID' || row.state === 'PARTIAL');
  }

  async createInvoice(actor: Actor, dto: CompanyInvoiceDto) {
    const idempotencyKey = `${actor.userId}:${dto.idempotencyKey}`;
    const company = await this.prisma.clientCompany.findUnique({ where: { id: dto.companyId } });
    if (!company) throw new BadRequestException('الشركة غير موجودة');
    if (!company.isActive) throw new BadRequestException('هذه الشركة موقوفة');
    if (dto.issueDate > riyadhDate(new Date())) throw new BadRequestException('لا تُصدر فاتورة بتاريخ لاحق');
    if (dto.dueDate && dto.dueDate < dto.issueDate) throw new BadRequestException('تاريخ الاستحقاق قبل تاريخ الفاتورة');
    if (dto.branchId && !(await this.prisma.branch.count({ where: { id: dto.branchId } }))) throw new BadRequestException('الفرع غير موجود');
    // Held to one branch: the invoice is always theirs; another branch named is refused.
    const limit = await branchLimitOf(this.prisma, actor, COMPANIES_ALL_BRANCHES);
    if (!limit.all) {
      // Any branch of their cities with an «all branches» permission; otherwise always their own.
      if (dto.branchId && dto.branchId !== limit.branchId && !limit.branchIds.includes(dto.branchId)) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
      dto = { ...dto, branchId: dto.branchId ?? (limit.branchId && limit.branchId !== NO_BRANCH ? limit.branchId : undefined) };
    }
    const lines: InvoiceLine[] = dto.lines.map((line) => ({ description: line.description, quantity: line.quantity, unitPrice: line.unitPrice }));
    const subtotal = lines.reduce((sum, line) => sum + Math.round(line.quantity * line.unitPrice * 100), 0);
    if (subtotal <= 0) throw new BadRequestException('إجمالي الفاتورة صفر');
    const vatRate = dto.withVat === false ? 0 : await this.ledger.vatRate(this.prisma);
    const vat = Math.round((subtotal * vatRate) / 100);

    const repeated = await this.prisma.companyInvoice.findUnique({ where: { idempotencyKey } });
    if (repeated) return repeated;
    try {
      return await this.prisma.$transaction(async (tx) => {
        const code = await nextCode(tx, 'INV-B', dto.issueDate);
        return tx.companyInvoice.create({
          data: {
            code,
            companyId: company.id,
            branchId: dto.branchId ?? null,
            issueDate: new Date(`${dto.issueDate}T00:00:00Z`),
            dueDate: dto.dueDate ? new Date(`${dto.dueDate}T00:00:00Z`) : null,
            description: dto.description,
            lines: lines as unknown as Prisma.InputJsonValue,
            subtotal: subtotal / 100,
            vatRate,
            vat: vat / 100,
            total: (subtotal + vat) / 100,
            notes: dto.notes ?? null,
            buyer: { name: company.name, vatNumber: company.vatNumber, crNumber: company.crNumber, city: company.city, address: company.address, phone: company.phone },
            idempotencyKey,
            createdById: actor.userId,
            createdByName: actor.name ?? null,
          },
        });
      });
    } catch (err) {
      // Two identical submits raced; the first invoice is the answer to both.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const winner = await this.prisma.companyInvoice.findUnique({ where: { idempotencyKey } });
        if (winner) return winner;
      }
      throw err;
    }
  }

  async voidInvoice(actor: Actor, id: string, reason: string) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "CompanyInvoice" WHERE "id" = ${id} FOR UPDATE`;
      const invoice = await tx.companyInvoice.findUnique({ where: { id } });
      if (!invoice) throw new NotFoundException('الفاتورة غير موجودة');
      await assertBranchRecord(tx, actor, invoice.branchId, COMPANIES_ALL_BRANCHES);
      if (invoice.voidedAt) throw new ConflictException('هذه الفاتورة ملغاة مسبقًا');
      const paid = await tx.financeVoucher.count({ where: { companyInvoiceId: id, status: { in: [...STANDING, 'PENDING'] } } });
      if (paid) throw new ConflictException('على هذه الفاتورة سندات قبض قائمة، ألغِ السندات أولًا');
      await tx.companyInvoice.update({ where: { id }, data: { voidedAt: new Date(), voidedByName: actor.name ?? null, voidReason: reason } });
      return { success: true };
    });
  }

  /** The invoice as printed, with the seller from the invoice settings. */
  async printableInvoice(id: string, actor?: ScopedActor) {
    const invoice = await this.prisma.companyInvoice.findUnique({ where: { id }, include: { company: { select: { id: true, name: true } }, branch: { select: { name: true } } } });
    if (!invoice) throw new NotFoundException('الفاتورة غير موجودة');
    await assertBranchRecord(this.prisma, actor, invoice.branchId, COMPANIES_ALL_BRANCHES);
    const [row, settings, receipts, branches] = await Promise.all([
      this.invoiceRow(invoice),
      this.ledger.invoiceSettings(this.prisma),
      this.prisma.financeVoucher.findMany({ where: { companyInvoiceId: id, kind: 'RECEIPT', status: { in: STANDING } }, orderBy: { date: 'asc' }, select: { code: true, date: true, amount: true, method: true } }),
      this.prisma.branch.findMany({ where: { isActive: true }, orderBy: { createdAt: 'asc' }, select: { name: true } }),
    ]);
    return {
      ...row,
      notes: invoice.notes,
      vatRate: Number(invoice.vatRate),
      lines: invoice.lines as unknown as InvoiceLine[],
      buyer: invoice.buyer as Record<string, string | null>,
      amountInWords: amountInWords(Number(invoice.total)),
      receipts: receipts.map((receipt) => ({ code: receipt.code, date: dayOf(receipt.date), amount: Number(receipt.amount), method: METHOD_LABELS[receipt.method] })),
      seller: this.seller(settings),
      branches: branches.map((branch) => branch.name),
    };
  }

  seller(settings: Awaited<ReturnType<InvoiceLedgerService['invoiceSettings']>>) {
    return {
      name: settings.sellerName,
      tagline: settings.sellerTagline,
      vatNumber: settings.vatNumber,
      crNumber: settings.crNumber,
      city: settings.sellerCity,
      contacts: settings.invoiceContacts.split('\n').map((line) => line.trim()).filter(Boolean),
    };
  }

  // ---------------------------------------------------------------- suppliers

  /**
   * Suppliers are shared reference data: the list stays whole, but what each is owed counts only the vouchers of the
   * branches the employee reaches (2026-12-13), with the opening balance for whoever sees everything.
   */
  async listSuppliers(q?: string, actor?: ScopedActor) {
    const ids = await scopedBranchIds(this.prisma, actor, {}, SUPPLIER_SCOPE_KEYS);
    const branch = ids === undefined ? undefined : { branchId: ids === null ? null : { in: ids } };
    const suppliers = await this.prisma.supplier.findMany({
      where: q ? { OR: [{ name: { contains: q, mode: 'insensitive' } }, { phone: { contains: q } }, { category: { contains: q, mode: 'insensitive' } }] } : {},
      orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
      take: 500,
    });
    return Promise.all(
      suppliers.map(async (supplier) => {
        const totals = await supplierBalance(this.prisma, supplier, branch);
        return { ...supplier, openingBalance: sar(totals.opening), paid: sar(totals.paid), balance: sar(totals.balance) };
      }),
    );
  }

  createSupplier(actor: Actor, dto: SupplierDto) {
    return this.prisma.supplier.create({ data: { ...dto, createdById: actor.userId, createdByName: actor.name ?? null } });
  }

  async updateSupplier(id: string, dto: Partial<SupplierDto>) {
    const found = await this.prisma.supplier.count({ where: { id } });
    if (!found) throw new NotFoundException('المورد غير موجود');
    const data = Object.fromEntries(Object.entries({ category: null, vatNumber: null, phone: null, city: null, iban: null, notes: null, ...dto }));
    return this.prisma.supplier.update({ where: { id }, data });
  }
}
