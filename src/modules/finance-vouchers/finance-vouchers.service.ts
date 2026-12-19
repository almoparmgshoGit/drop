import { customerWhere, loadScopeFor, tripWhere } from '../../common/utils/permission-scope.util';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { FinanceVoucher, GeneralExpenseCategory, Prisma } from '@prisma/client';
import { AppSettingsService } from '../../common/services/app-settings.service';
import { InvoiceLedgerService } from '../../common/services/invoice-ledger.service';
import { PrismaService } from '../../common/services/prisma.service';
import { amountInWords } from '../../common/utils/invoice.util';
import { riyadhDate, riyadhMonth } from '../../common/utils/time.util';
import { BusAccountsService } from '../buses/bus-accounts.service';
import { CashActor, CashService, readInvoiceFiles, UploadedInvoice } from '../cash/cash.service';
import { assertPeriodOpen } from '../closings/period-lock';
import { EXPENSE_CATEGORY_LABELS } from '../closings/general-expenses.service';
import { HotelsService } from '../hotels/hotels.service';
import { TripAccountsService } from '../invoices/trip-accounts.service';
import { CompaniesService } from './companies.service';
import { BalanceQuery, NextCodeQuery, VoucherFormDto, VouchersQuery } from './finance-vouchers.dto';
import {
  companyBalanceIn,
  Db,
  dayOf,
  halalas,
  invoiceRemaining,
  KIND_LABELS,
  METHOD_LABELS,
  nextCode,
  peekCode,
  PARTY_LABELS,
  PURPOSE_LABELS,
  sar,
  STANDING,
  STATUS_LABELS,
  supplierBalance,
  TARGET_LABELS,
} from './vouchers.util';

const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };
const PAGE_SIZE = 50;
// A hotel or bus office may pay back (a refund or a settlement); that receipt is cash in only, its statement is not touched.
const RECEIPT_PARTIES = ['CUSTOMER', 'COMPANY', 'HOTEL', 'BUS_OFFICE', 'FREE'];
const PAYMENT_PARTIES = ['SUPPLIER', 'HOTEL', 'BUS_OFFICE', 'EMPLOYEE', 'FREE'];

type Party = { partyName: string; partyDetail: string | null; customerId?: string; employeeId?: string; hotelId?: string; busOfficeId?: string; companyId?: string; supplierId?: string };
type VoucherWithLinks = Prisma.FinanceVoucherGetPayload<{ include: typeof DETAIL_INCLUDE }>;

const DETAIL_INCLUDE = {
  attachments: { select: { id: true, fileName: true, size: true, mimeType: true } },
  busCharter: { select: { id: true, code: true } },
  companyInvoice: { select: { id: true, code: true, total: true } },
  company: { select: { id: true, name: true, vatNumber: true } },
  supplier: { select: { id: true, name: true } },
} satisfies Prisma.FinanceVoucherInclude;

const can = (actor: CashActor, permission: string) => actor.permissions.includes(permission);
/** The voucher permissions whose «مدينته» reaches every branch of the employee's cities. */
const VOUCHER_SCOPE_KEYS = ['vouchers.view', 'vouchers.create', 'vouchers.approve', 'vouchers.post', 'vouchers.void'];

/**
 * Receipt and payment vouchers (السندات). A receipt takes effect when saved: its cash goes into the branch's main box and
 * it comes off its company invoice. A payment above the approval limit waits for someone who may approve it, and only
 * then does its cash leave. Either is then posted to the accounts (ترحيل): a payment to the office's general expenses,
 * a bus office's or a hotel's statement, or «other». A mistake is voided with its reason, and everything it did is reversed.
 */
@Injectable()
export class FinanceVouchersService {
  constructor(
    private prisma: PrismaService,
    private cash: CashService,
    private settings: AppSettingsService,
    private ledger: InvoiceLedgerService,
    private hotels: HotelsService,
    private busAccounts: BusAccountsService,
    private companies: CompaniesService,
    private tripAccounts: TripAccountsService,
  ) {}

  // ---------------------------------------------------------------- access

  /**
   * The branch the actor works in, the branches they reach (their cities' when a voucher permission is «مدينته»), and
   * whether they see every branch and the head office (an admin, cities.all). Behaviour change (2026-12-13): was
   * vouchers.all_branches, which opened every branch of every city.
   */
  private async scope(actor: CashActor) {
    const reach = await loadScopeFor(this.prisma, actor, VOUCHER_SCOPE_KEYS);
    if (reach.kind === 'ALL') return { all: true as const, branchId: null, branchIds: [] as string[] };
    const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { branchId: true } });
    const branchIds = reach.kind === 'CITY' ? reach.branchIds : me?.branchId ? [me.branchId] : [];
    return { all: false as const, branchId: me?.branchId ?? null, branchIds };
  }

  private async assertVisible(actor: CashActor, voucher: Pick<FinanceVoucher, 'branchId'>) {
    const scope = await this.scope(actor);
    if (!scope.all && (!voucher.branchId || !scope.branchIds.includes(voucher.branchId))) throw new ForbiddenException('هذا السند ليس من فرعك');
  }

  // ---------------------------------------------------------------- options for the form

  async options(actor: CashActor) {
    const scope = await this.scope(actor);
    const [branches, companies, suppliers, hotels, busOffices, employees, trips, numbers] = await Promise.all([
      this.prisma.branch.findMany({ where: { isActive: true, ...(!scope.all && { id: { in: scope.branchIds } }) }, orderBy: { createdAt: 'asc' }, select: { id: true, name: true, city: true } }),
      this.prisma.clientCompany.findMany({ where: { isActive: true }, orderBy: { name: 'asc' }, select: { id: true, name: true, vatNumber: true, phone: true } }),
      this.prisma.supplier.findMany({ where: { isActive: true }, orderBy: { name: 'asc' }, select: { id: true, name: true, category: true, phone: true, city: true } }),
      this.prisma.hotel.findMany({ where: { isActive: true }, orderBy: { name: 'asc' }, select: { id: true, name: true, city: true } }),
      this.prisma.busOffice.findMany({ orderBy: { name: 'asc' }, select: { id: true, name: true, phone: true } }),
      this.prisma.user.findMany({
        where: { role: { not: 'PASSENGER' }, blockedAt: null, ...(!scope.all && { branchId: { in: scope.branchIds } }) },
        orderBy: { name: 'asc' },
        take: 1000,
        select: { id: true, name: true, phone: true, rank: { select: { name: true } } },
      }),
      this.prisma.trip.findMany({
        // Their cities' trips only (2026-12-13).
        where: { tripStatus: { notIn: ['DRAFT', 'CANCELLED'] }, departureTime: { gte: new Date(Date.now() - 120 * 24 * 60 * 60 * 1000) }, ...tripWhere(actor) },
        orderBy: { departureTime: 'desc' },
        take: 300,
        select: { id: true, tripCode: true, origin: true, destination: true, departureTime: true },
      }),
      this.settings.numbers('voucherApprovalLimit', 'voucherAttachmentAbove'),
    ]);
    return {
      branches,
      headOffice: scope.all,
      myBranchId: scope.all ? (await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { branchId: true } }))?.branchId ?? null : scope.branchId,
      companies,
      suppliers,
      hotels,
      busOffices,
      employees: employees.map((employee) => ({ id: employee.id, name: employee.name ?? employee.phone, job: employee.rank?.name ?? null })),
      trips,
      expenseCategories: Object.entries(EXPENSE_CATEGORY_LABELS).map(([key, label]) => ({ key, label })),
      approvalLimit: numbers.voucherApprovalLimit,
      attachmentAbove: numbers.voucherAttachmentAbove,
      canApprove: can(actor, 'vouchers.approve'),
    };
  }

  /** Passenger accounts matching a name or a phone, for «استلمنا من: عميل». */
  async searchCustomers(q?: string, actor?: Parameters<typeof loadScopeFor>[1]) {
    const text = q?.trim();
    if (!text || text.length < 2) return [];
    const digits = text.replace(/\D/g, '');
    // «فرعه / مدينته» (vouchers.create): customers with a booking at the employee's branch (their cities' with the key
    // «مدينته»); a customer out of reach is found only by their whole mobile number, as the basic record (id, name, phone).
    const scope = await loadScopeFor(this.prisma, actor, 'vouchers.create');
    const reach: Prisma.UserWhereInput = scope.kind === 'ALL' ? {} : { OR: [customerWhere(scope), ...(digits.length >= 9 ? [{ phone: { endsWith: digits.slice(-9) } }] : [])] };
    const users = await this.prisma.user.findMany({
      where: { role: 'PASSENGER', AND: [reach], OR: [{ name: { contains: text, mode: 'insensitive' } }, ...(digits.length >= 4 ? [{ phone: { contains: digits.slice(-9) } }] : [])] },
      take: 10,
      orderBy: { createdAt: 'desc' },
      select: { id: true, name: true, phone: true },
    });
    return users;
  }

  /** The number a voucher saved now would take; another saved first takes it, and this one the next. */
  async nextCode(query: NextCodeQuery) {
    return { code: await peekCode(this.prisma, query.kind === 'RECEIPT' ? 'RV' : 'PV', query.date) };
  }

  /** The party's balance before a new voucher: what is left on an invoice, what a company owes, or what a supplier is owed. */
  async balance(query: BalanceQuery, actor?: CashActor) {
    return { before: await this.balanceBefore(this.prisma, query.partyType, query.partyId, { month: query.month, invoiceId: query.invoiceId }, actor) };
  }

  /**
   * Behaviour change (2026-12-13): for an employee held to some branches, a party's balance counts only what is in their
   * reach — a company's invoices and receipts of their branches, a supplier's vouchers of their branches (no opening
   * balance), a hotel's or bus office's account over their cities' trips and their branches' payments.
   */
  private async balanceBefore(db: Db, partyType: string, partyId: string | undefined, input: { month?: string; invoiceId?: string; exceptVoucherId?: string }, actor?: CashActor): Promise<number | null> {
    if (!partyId) return null;
    const scope = actor ? await this.scope(actor) : null;
    const branch = !scope || scope.all ? undefined : { branchId: { in: scope.branchIds } };
    if (partyType === 'COMPANY') {
      if (input.invoiceId) {
        const invoice = await db.companyInvoice.findUnique({ where: { id: input.invoiceId }, select: { id: true, total: true, branchId: true } });
        if (invoice && branch && (!invoice.branchId || !branch.branchId.in.includes(invoice.branchId))) return null;
        return invoice ? sar(await invoiceRemaining(db, invoice, input.exceptVoucherId)) : null;
      }
      return sar((await companyBalanceIn(db, partyId, branch)).balance);
    }
    if (partyType === 'SUPPLIER') {
      const supplier = await db.supplier.findUnique({ where: { id: partyId }, select: { id: true, openingBalance: true } });
      return supplier ? sar((await supplierBalance(db, supplier, branch)).balance) : null;
    }
    const month = input.month ?? riyadhMonth(new Date());
    if (partyType === 'HOTEL') {
      const statement = await this.hotels.accountStatement({ hotel: partyId, month }, actor);
      return statement.monthly.find((row) => row.month === month)?.remaining ?? null;
    }
    if (partyType === 'BUS_OFFICE') {
      // The office's running account (opening balance + finished trips − every payment), whatever month the voucher is for.
      return this.busAccounts.officeBalance(partyId, actor);
    }
    return null;
  }

  // ---------------------------------------------------------------- create, edit a draft, submit

  /** links: what another section saves the voucher for (a bus charter's receipt), set by that section only, never by the form. */
  async create(actor: CashActor, dto: VoucherFormDto, files: UploadedInvoice[] = [], links: { busCharterId?: string; ownerCash?: boolean } = {}) {
    const idempotencyKey = `${actor.userId}:${dto.idempotencyKey}`;
    const repeated = await this.prisma.financeVoucher.findUnique({ where: { idempotencyKey } });
    if (repeated) return links.busCharterId ? { id: repeated.id } : this.detail(actor, repeated.id);

    const draft = dto.kind === 'PAYMENT' && dto.draft === true;
    // A charter's receipt is for the charter's own branch, which its section already checked against the employee.
    // The owner's own cash for a charter is taken by the owner in hand: no branch, no box (ownerCash).
    const prepared = await this.prepare(actor, dto, files.length, draft, !!links.busCharterId, !!links.ownerCash);
    const attachments = readInvoiceFiles(files, actor.userId);

    try {
      const id = await this.prisma.$transaction(async (tx) => {
        const code = await nextCode(tx, dto.kind === 'RECEIPT' ? 'RV' : 'PV', dto.date);
        const voucher = await tx.financeVoucher.create({
          data: {
            ...prepared.data,
            busCharterId: links.busCharterId ?? null,
            code,
            status: draft ? 'DRAFT' : 'PENDING',
            idempotencyKey,
            createdById: actor.userId,
            createdByName: actor.name ?? null,
            ...(attachments.length && { attachments: { create: attachments } }),
          },
        });
        if (!draft) await this.submitInside(tx, actor, voucher);
        return voucher.id;
      }, TX_OPTIONS);
      // Saved for another section, which reads it back through its own checks.
      if (links.busCharterId) return { id };
      return this.detail(actor, id);
    } catch (err) {
      // Two identical submits raced; the first voucher is the answer to both.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const winner = await this.prisma.financeVoucher.findUnique({ where: { idempotencyKey } });
        if (winner) return links.busCharterId ? { id: winner.id } : this.detail(actor, winner.id);
      }
      throw err;
    }
  }

  /** Changes a draft and keeps it a draft, or submits it when `draft` is false. */
  async updateDraft(actor: CashActor, id: string, dto: VoucherFormDto, files: UploadedInvoice[] = []) {
    const existing = await this.prisma.financeVoucher.findUnique({ where: { id }, include: { _count: { select: { attachments: true } } } });
    if (!existing) throw new NotFoundException('السند غير موجود');
    await this.assertVisible(actor, existing);
    if (existing.status !== 'DRAFT') throw new ConflictException('يُعدَّل السند وهو مسودة فقط');
    if (existing.kind !== dto.kind) throw new BadRequestException('لا يتغير نوع السند');
    const draft = dto.draft !== false;
    const prepared = await this.prepare(actor, dto, existing._count.attachments + files.length, draft);
    const attachments = readInvoiceFiles(files, actor.userId);
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.financeVoucher.updateMany({ where: { id, status: 'DRAFT' }, data: { ...prepared.data, status: draft ? 'DRAFT' : 'PENDING' } });
      if (claimed.count === 0) throw new ConflictException('تغيّرت حالة السند، حدّث الصفحة');
      if (attachments.length) await tx.financeVoucherAttachment.createMany({ data: attachments.map((file) => ({ ...file, voucherId: id })) });
      if (!draft) await this.submitInside(tx, actor, await tx.financeVoucher.findUniqueOrThrow({ where: { id } }));
    }, TX_OPTIONS);
    return this.detail(actor, id);
  }

  async deleteDraft(actor: CashActor, id: string) {
    const voucher = await this.prisma.financeVoucher.findUnique({ where: { id } });
    if (!voucher) throw new NotFoundException('السند غير موجود');
    await this.assertVisible(actor, voucher);
    if (voucher.status !== 'DRAFT') throw new ConflictException('تُحذف المسودة فقط؛ السند المحفوظ يُلغى بسبب');
    if (voucher.createdById !== actor.userId && !can(actor, 'vouchers.approve')) throw new ForbiddenException('يحذف المسودة من أنشأها');
    await this.prisma.financeVoucher.deleteMany({ where: { id, status: 'DRAFT' } });
    return { success: true };
  }

  /**
   * Checks the form against the rules of its kind and copies in the party's name and the balances to print. Throws a
   * message the clerk can act on.
   */
  private async prepare(actor: CashActor, dto: VoucherFormDto, attachmentCount: number, draft: boolean, branchChecked = false, ownerCash = false) {
    const today = riyadhDate(new Date());
    if (dto.date > today) throw new BadRequestException('لا يُسجَّل سند بتاريخ لاحق');
    const scope = await this.scope(actor);
    if (!branchChecked && !dto.branchId && !scope.all) throw new BadRequestException('اختر الفرع');
    if (!branchChecked && dto.branchId && !scope.all && !scope.branchIds.includes(dto.branchId)) throw new ForbiddenException('تسجل سندات فرعك فقط');
    const branch = dto.branchId ? await this.prisma.branch.findUnique({ where: { id: dto.branchId }, select: { id: true, name: true, isActive: true } }) : null;
    if (dto.branchId && !branch) throw new BadRequestException('الفرع غير موجود');
    if (dto.method === 'CASH' && !branch && !ownerCash) throw new BadRequestException('النقد يدخل صندوق فرع ويخرج منه، فاختر الفرع');
    if (dto.method === 'TRANSFER' && !dto.reference && !draft) throw new BadRequestException('اكتب رقم المرجع أو الحوالة');
    await assertPeriodOpen(this.prisma, dto.date);

    const receipt = dto.kind === 'RECEIPT';
    if (!(receipt ? RECEIPT_PARTIES : PAYMENT_PARTIES).includes(dto.partyType)) throw new BadRequestException(receipt ? 'سند القبض من عميل أو شركة أو فندق أو مكتب باصات أو اسم حر' : 'سند الصرف لمورد أو فندق أو مكتب باصات أو موظف أو اسم حر');
    const party = await this.resolveParty(dto);

    let purpose: Prisma.FinanceVoucherCreateInput['purpose'] = null;
    let companyInvoiceId: string | null = null;
    let invoiceTotal: number | null = null;
    let postTarget: Prisma.FinanceVoucherCreateInput['postTarget'] = null;
    let expenseCategory: GeneralExpenseCategory | null = null;
    let statementMonth: string | null = null;

    if (receipt) {
      purpose = dto.purpose ?? (dto.companyInvoiceId ? 'INVOICE_PAYMENT' : 'OTHER_INCOME');
      if (purpose === 'INVOICE_PAYMENT') {
        if (dto.partyType !== 'COMPANY' || !dto.companyInvoiceId) throw new BadRequestException('سداد الفاتورة يكون من شركة مع اختيار فاتورتها');
        const invoice = await this.prisma.companyInvoice.findUnique({ where: { id: dto.companyInvoiceId } });
        if (!invoice || invoice.companyId !== party.companyId) throw new BadRequestException('الفاتورة لا تخص هذه الشركة');
        if (invoice.voidedAt) throw new BadRequestException('هذه الفاتورة ملغاة');
        const remaining = await invoiceRemaining(this.prisma, invoice);
        if (halalas(dto.amount) > remaining) throw new BadRequestException(`المبلغ أكبر من متبقي الفاتورة (${sar(remaining).toFixed(2)} ر.س)`);
        companyInvoiceId = invoice.id;
        invoiceTotal = Number(invoice.total);
      } else if (purpose === 'ADVANCE' && dto.partyType !== 'COMPANY') {
        throw new BadRequestException('الدفعة المقدمة تُسجَّل لشركة، لتظهر في كشف حسابها');
      }
    } else {
      postTarget = dto.postTarget ?? (dto.partyType === 'HOTEL' ? 'HOTEL' : dto.partyType === 'BUS_OFFICE' ? 'BUS' : 'OFFICE');
      if (postTarget === 'HOTEL' && dto.partyType !== 'HOTEL') throw new BadRequestException('الترحيل على الفندق يكون لسند صرف لفندق مسجّل');
      if (postTarget === 'BUS' && dto.partyType !== 'BUS_OFFICE') throw new BadRequestException('الترحيل على الباصات يكون لسند صرف لمكتب باصات مسجّل');
      // A bus office paid on its running account has no statement month: it is posted on account (see post).
      if (postTarget === 'HOTEL' || (postTarget === 'BUS' && !dto.onAccount)) statementMonth = dto.statementMonth ?? dto.date.slice(0, 7);
      expenseCategory = postTarget === 'OFFICE' ? (dto.expenseCategory ?? 'OTHER') : postTarget === 'OTHER' ? 'OTHER' : null;
      if (!draft) {
        const { voucherAttachmentAbove } = await this.settings.numbers('voucherAttachmentAbove');
        if (dto.amount > voucherAttachmentAbove && attachmentCount === 0) throw new BadRequestException(`أرفق صورة الفاتورة أو الإيصال (مطلوبة فوق ${voucherAttachmentAbove.toLocaleString('en-US')} ر.س)`);
      }
    }

    let tripCode: string | null = null;
    if (dto.tripId) {
      // One of their cities' trips (2026-12-13).
      const trip = await this.prisma.trip.findFirst({ where: { id: dto.tripId, ...tripWhere(actor) }, select: { tripCode: true, tripStatus: true } });
      if (!trip || trip.tripStatus === 'DRAFT') throw new BadRequestException('الرحلة غير موجودة');
      tripCode = trip.tripCode;
    }

    const partyId = party.companyId ?? party.supplierId ?? party.hotelId ?? party.busOfficeId;
    // What a hotel or bus office is owed falls by a payment only, so a receipt from one shows no balance.
    const balanceBefore = receipt && (dto.partyType === 'HOTEL' || dto.partyType === 'BUS_OFFICE') ? null : await this.balanceBefore(this.prisma, dto.partyType, partyId, { month: statementMonth ?? undefined, invoiceId: companyInvoiceId ?? undefined }, actor);

    return {
      data: {
        kind: dto.kind,
        date: new Date(`${dto.date}T00:00:00Z`),
        branchId: branch?.id ?? null,
        branchName: branch?.name ?? null,
        partyType: dto.partyType,
        partyName: party.partyName,
        partyDetail: party.partyDetail,
        customerId: party.customerId ?? null,
        employeeId: party.employeeId ?? null,
        hotelId: party.hotelId ?? null,
        busOfficeId: party.busOfficeId ?? null,
        companyId: party.companyId ?? null,
        supplierId: party.supplierId ?? null,
        amount: dto.amount,
        method: dto.method,
        reference: dto.reference ?? null,
        description: dto.description,
        purpose,
        companyInvoiceId,
        invoiceTotal,
        postTarget,
        expenseCategory,
        tripId: dto.tripId ?? null,
        tripCode,
        statementMonth,
        balanceBefore,
      },
    };
  }

  private async resolveParty(dto: VoucherFormDto): Promise<Party> {
    const id = dto.partyId;
    const typed = dto.partyName?.trim();
    if (dto.partyType === 'FREE') {
      if (!typed || typed.length < 2) throw new BadRequestException('اكتب اسم الطرف');
      return { partyName: typed, partyDetail: dto.partyDetail ?? null };
    }
    if (!id) throw new BadRequestException(`اختر ${PARTY_LABELS[dto.partyType]}`);
    switch (dto.partyType) {
      case 'CUSTOMER': {
        const user = await this.prisma.user.findFirst({ where: { id, role: 'PASSENGER' }, select: { id: true, name: true, phone: true } });
        if (!user) throw new BadRequestException('العميل غير موجود');
        return { partyName: user.name ?? user.phone, partyDetail: user.phone, customerId: user.id };
      }
      case 'EMPLOYEE': {
        const user = await this.prisma.user.findFirst({ where: { id, role: { not: 'PASSENGER' } }, select: { id: true, name: true, phone: true, rank: { select: { name: true } } } });
        if (!user) throw new BadRequestException('الموظف غير موجود');
        return { partyName: user.name ?? user.phone, partyDetail: user.rank?.name ?? user.phone, employeeId: user.id };
      }
      case 'COMPANY': {
        const company = await this.prisma.clientCompany.findUnique({ where: { id } });
        if (!company) throw new BadRequestException('الشركة غير موجودة');
        return { partyName: company.name, partyDetail: company.vatNumber ? `الرقم الضريبي ${company.vatNumber}` : company.phone, companyId: company.id };
      }
      case 'SUPPLIER': {
        const supplier = await this.prisma.supplier.findUnique({ where: { id } });
        if (!supplier) throw new BadRequestException('المورد غير موجود');
        return { partyName: supplier.name, partyDetail: [supplier.category, supplier.city].filter(Boolean).join(' · ') || null, supplierId: supplier.id };
      }
      case 'HOTEL': {
        const hotel = await this.prisma.hotel.findUnique({ where: { id }, select: { id: true, name: true, city: true } });
        if (!hotel) throw new BadRequestException('الفندق غير موجود');
        return { partyName: hotel.name, partyDetail: hotel.city, hotelId: hotel.id };
      }
      case 'BUS_OFFICE': {
        const office = await this.prisma.busOffice.findUnique({ where: { id }, select: { id: true, name: true, phone: true } });
        if (!office) throw new BadRequestException('مكتب الباصات غير موجود');
        return { partyName: office.name, partyDetail: office.phone, busOfficeId: office.id };
      }
      default:
        throw new BadRequestException('الطرف غير صحيح');
    }
  }

  /**
   * A voucher leaving draft: a payment above the limit waits (PENDING) unless the clerk may approve it, everything else
   * takes effect now.
   */
  private async submitInside(tx: Db, actor: CashActor, voucher: FinanceVoucher) {
    const { voucherApprovalLimit } = await this.settings.numbers('voucherApprovalLimit');
    const needsApproval = voucher.kind === 'PAYMENT' && Number(voucher.amount) > voucherApprovalLimit;
    if (needsApproval && !can(actor, 'vouchers.approve')) {
      await tx.financeVoucher.update({ where: { id: voucher.id }, data: { status: 'PENDING', needsApproval: true } });
      return;
    }
    await this.activate(tx, actor, voucher, needsApproval);
  }

  /** The voucher takes effect: its cash moves through the branch's main box and it counts on its invoice or balance. */
  private async activate(tx: Db, actor: CashActor, voucher: FinanceVoucher, approved: boolean) {
    if (voucher.companyInvoiceId) {
      // One receipt at a time per invoice, so two cannot both take what is left.
      await tx.$queryRaw`SELECT "id" FROM "CompanyInvoice" WHERE "id" = ${voucher.companyInvoiceId} FOR UPDATE`;
      const invoice = await tx.companyInvoice.findUniqueOrThrow({ where: { id: voucher.companyInvoiceId } });
      if (invoice.voidedAt) throw new ConflictException('هذه الفاتورة ملغاة');
      const remaining = await invoiceRemaining(tx, invoice, voucher.id);
      if (halalas(voucher.amount) > remaining) throw new ConflictException(`المبلغ أكبر من متبقي الفاتورة (${sar(remaining).toFixed(2)} ر.س)`);
    }
    let cashSessionId: string | null = null;
    if (voucher.method === 'CASH' && voucher.branchId) {
      const drawer = await this.cash.voucherMovement(tx, actor, voucher.branchId, voucher.kind === 'RECEIPT' ? 'VOUCHER_IN' : 'VOUCHER_OUT', Number(voucher.amount), voucher.id, { holderId: voucher.createdById });
      cashSessionId = drawer.id;
    }
    await tx.financeVoucher.update({
      where: { id: voucher.id },
      data: {
        status: 'APPROVED',
        needsApproval: approved,
        cashSessionId,
        ...(approved && { approvedById: actor.userId, approvedByName: actor.name ?? null, approvedAt: new Date() }),
      },
    });
  }

  // ---------------------------------------------------------------- approval

  async approve(actor: CashActor, id: string) {
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "FinanceVoucher" WHERE "id" = ${id} FOR UPDATE`;
      const voucher = await tx.financeVoucher.findUnique({ where: { id } });
      if (!voucher) throw new NotFoundException('السند غير موجود');
      await this.assertVisible(actor, voucher);
      if (voucher.status !== 'PENDING') throw new ConflictException('هذا السند ليس بانتظار الموافقة');
      await this.activate(tx, actor, voucher, true);
    }, TX_OPTIONS);
    return this.detail(actor, id);
  }

  async reject(actor: CashActor, id: string, reason: string) {
    const voucher = await this.prisma.financeVoucher.findUnique({ where: { id } });
    if (!voucher) throw new NotFoundException('السند غير موجود');
    await this.assertVisible(actor, voucher);
    const { count } = await this.prisma.financeVoucher.updateMany({
      where: { id, status: 'PENDING' },
      data: { status: 'REJECTED', rejectedByName: actor.name ?? null, rejectedAt: new Date(), rejectReason: reason },
    });
    if (count === 0) throw new ConflictException('هذا السند ليس بانتظار الموافقة');
    return this.detail(actor, id);
  }

  // ---------------------------------------------------------------- posting (ترحيل)

  /** Posts each voucher on its own, so one refused (a closed month, a hotel month already settled) does not stop the rest. */
  async postMany(actor: CashActor, ids: string[]) {
    const results: { id: string; code: string | null; ok: boolean; error?: string }[] = [];
    for (const id of [...new Set(ids)]) {
      try {
        const posted = await this.post(actor, id);
        results.push({ id, code: posted.code, ok: true });
      } catch (err) {
        const voucher = await this.prisma.financeVoucher.findUnique({ where: { id }, select: { code: true } });
        results.push({ id, code: voucher?.code ?? null, ok: false, error: err instanceof Error ? err.message : 'تعذّر الترحيل' });
      }
    }
    return { posted: results.filter((row) => row.ok).length, failed: results.filter((row) => !row.ok), results };
  }

  async post(actor: CashActor, id: string) {
    const voucher = await this.prisma.financeVoucher.findUnique({ where: { id }, include: { attachments: true } });
    if (!voucher) throw new NotFoundException('السند غير موجود');
    await this.assertVisible(actor, voucher);
    if (voucher.status === 'POSTED') throw new ConflictException(`${voucher.code} مرحّل مسبقًا`);
    if (voucher.status !== 'APPROVED') throw new ConflictException(`${voucher.code}: يُرحَّل السند المعتمد فقط (${STATUS_LABELS[voucher.status]})`);
    const posted = { status: 'POSTED' as const, postedById: actor.userId, postedByName: actor.name ?? null, postedAt: new Date() };
    const day = dayOf(voucher.date);

    // A cancelled bus charter's refund to its company: money given back off the sale, never an expense of the office.
    if (voucher.kind === 'PAYMENT' && voucher.busCharterId) {
      const { count } = await this.prisma.financeVoucher.updateMany({ where: { id, status: 'APPROVED' }, data: posted });
      if (count === 0) throw new ConflictException(`${voucher.code}: تغيّرت حالة السند، حدّث الصفحة`);
      return { code: voucher.code };
    }

    // A hotel or bus office payment goes through its statement's own checks (it cannot exceed what that month is owed).
    if (voucher.kind === 'PAYMENT' && (voucher.postTarget === 'HOTEL' || voucher.postTarget === 'BUS')) {
      const payment = {
        month: voucher.statementMonth ?? day.slice(0, 7),
        amount: Number(voucher.amount),
        method: voucher.method === 'CASH' ? 'CASH' : 'TRANSFER',
        paidAt: day,
        reference: voucher.code,
        notes: `${voucher.code} · ${voucher.description}`.slice(0, 300),
        // A bus office voucher without a statement month was made on the office's running account.
        onAccount: voucher.postTarget === 'BUS' && !voucher.statementMonth,
      };
      const created =
        voucher.postTarget === 'HOTEL'
          ? await this.hotels.addHotelPayment(actor.userId, voucher.hotelId!, payment)
          : await this.busAccounts.addPayment(actor.userId, voucher.busOfficeId!, payment);
      const { count } = await this.prisma.financeVoucher.updateMany({
        where: { id, status: 'APPROVED' },
        data: { ...posted, ...(voucher.postTarget === 'HOTEL' ? { hotelPaymentId: created.id } : { busOfficePaymentId: created.id }) },
      });
      if (count === 0) {
        // Someone voided or posted it meanwhile: the payment just added must not stay on the statement.
        const undo = { voidedAt: new Date(), voidReason: `تراجع عن ترحيل ${voucher.code}` };
        if (voucher.postTarget === 'HOTEL') await this.prisma.hotelPayment.update({ where: { id: created.id }, data: undo });
        else await this.prisma.busOfficePayment.update({ where: { id: created.id }, data: undo });
        throw new ConflictException(`${voucher.code}: تغيّرت حالة السند، حدّث الصفحة`);
      }
      return { code: voucher.code };
    }

    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.financeVoucher.updateMany({ where: { id, status: 'APPROVED' }, data: posted });
      if (claimed.count === 0) throw new ConflictException(`${voucher.code}: تغيّرت حالة السند، حدّث الصفحة`);
      if (voucher.kind === 'PAYMENT') {
        // المكتب and أخرى become a general expense, so the closings and the branch's profit count them.
        await assertPeriodOpen(tx, day);
        const expense = await tx.generalExpense.create({
          data: {
            category: voucher.expenseCategory ?? 'OTHER',
            branchId: voucher.branchId,
            tripId: voucher.tripId,
            amount: voucher.amount,
            method: voucher.method,
            supplierName: voucher.partyName,
            description: `${voucher.code} · ${voucher.description}`.slice(0, 200),
            notes: voucher.reference ? `مرجع ${voucher.reference}` : null,
            spentOn: voucher.date,
            idempotencyKey: `voucher:${voucher.id}`,
            createdById: actor.userId,
            createdByName: actor.name ?? null,
            ...(voucher.attachments.length && {
              attachments: { create: voucher.attachments.map((file) => ({ fileName: file.fileName, mimeType: file.mimeType, size: file.size, data: file.data, uploadedById: file.uploadedById })) },
            }),
          },
        });
        await tx.financeVoucher.update({ where: { id }, data: { generalExpenseId: expense.id } });
        // Named on a trip, it is that trip's cost (جرد الرحلة and its profit): a journey already closed posts the difference.
        if (expense.tripId) await this.tripAccounts.repostIfClosed(tx, expense.tripId, actor);
      }
    }, TX_OPTIONS);
    return { code: voucher.code };
  }

  // ---------------------------------------------------------------- voiding

  /**
   * Cancels a voucher with its reason. Cash that moved comes back by the opposite entry in today's main box, and what it
   * was posted to (a general expense, a hotel or bus office payment) is voided with it. It stays in the register.
   */
  async void(actor: CashActor, id: string, reason: string) {
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "FinanceVoucher" WHERE "id" = ${id} FOR UPDATE`;
      const voucher = await tx.financeVoucher.findUnique({ where: { id } });
      if (!voucher) throw new NotFoundException('السند غير موجود');
      await this.assertVisible(actor, voucher);
      if (voucher.status === 'DRAFT') throw new ConflictException('المسودة تُحذف ولا تُلغى');
      if (voucher.status === 'VOIDED' || voucher.status === 'REJECTED') throw new ConflictException('هذا السند ملغى أو مرفوض مسبقًا');
      const reverseReason = `إلغاء ${voucher.code}: ${reason}`.slice(0, 300);

      if (voucher.generalExpenseId) {
        const expense = await tx.generalExpense.findUnique({ where: { id: voucher.generalExpenseId }, select: { spentOn: true, tripId: true } });
        if (expense) {
          await assertPeriodOpen(tx, dayOf(expense.spentOn));
          await tx.generalExpense.updateMany({ where: { id: voucher.generalExpenseId, voidedAt: null }, data: { voidedAt: new Date(), voidedByName: actor.name ?? null, voidReason: reverseReason } });
          if (expense.tripId) await this.tripAccounts.repostIfClosed(tx, expense.tripId, actor);
        }
      }
      if (voucher.hotelPaymentId) await tx.hotelPayment.updateMany({ where: { id: voucher.hotelPaymentId, voidedAt: null }, data: { voidedAt: new Date(), voidReason: reverseReason } });
      if (voucher.busOfficePaymentId) await tx.busOfficePayment.updateMany({ where: { id: voucher.busOfficePaymentId, voidedAt: null }, data: { voidedAt: new Date(), voidReason: reverseReason } });
      if (voucher.cashSessionId && voucher.branchId) {
        await this.cash.voucherMovement(tx, actor, voucher.branchId, voucher.kind === 'RECEIPT' ? 'VOUCHER_OUT' : 'VOUCHER_IN', Number(voucher.amount), voucher.id, { reverseOf: voucher.cashSessionId });
      }
      await tx.financeVoucher.update({ where: { id }, data: { status: 'VOIDED', voidedAt: new Date(), voidedByName: actor.name ?? null, voidReason: reason } });
    }, TX_OPTIONS);
    return this.detail(actor, id);
  }

  // ---------------------------------------------------------------- reading

  async list(actor: CashActor, query: VouchersQuery) {
    const scope = await this.scope(actor);
    const where: Prisma.FinanceVoucherWhereInput = {};
    const and: Prisma.FinanceVoucherWhereInput[] = [];
    if (!scope.all) {
      if (query.branchId && query.branchId !== 'none' && !scope.branchIds.includes(query.branchId)) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
      where.branchId = query.branchId && query.branchId !== 'none' ? query.branchId : { in: scope.branchIds };
    }
    else if (query.branchId) where.branchId = query.branchId === 'none' ? null : query.branchId;
    if (query.kind) where.kind = query.kind;
    if (query.status) where.status = query.status;
    if (query.method) where.method = query.method;
    if (query.partyType) where.partyType = query.partyType;
    if (query.postTarget) where.postTarget = query.postTarget;
    if (query.companyId) where.companyId = query.companyId;
    if (query.supplierId) where.supplierId = query.supplierId;
    if (query.from || query.to) where.date = { ...(query.from && { gte: new Date(`${query.from}T00:00:00Z`) }), ...(query.to && { lte: new Date(`${query.to}T00:00:00Z`) }) };
    const q = query.q?.trim();
    if (q) {
      and.push({
        OR: [
          { code: { contains: q.toUpperCase() } },
          { partyName: { contains: q, mode: 'insensitive' } },
          { reference: { contains: q, mode: 'insensitive' } },
          { description: { contains: q, mode: 'insensitive' } },
          { companyInvoice: { code: { contains: q.toUpperCase() } } },
        ],
      });
    }
    if (and.length) where.AND = and;
    const page = query.page ?? 1;
    // The totals leave out what never took effect, so they read as money actually received and paid.
    const standing = { ...where, status: query.status && !STANDING.includes(query.status) ? query.status : { in: query.status ? [query.status] : STANDING } };
    const [total, rows, sums, pending, unposted] = await Promise.all([
      this.prisma.financeVoucher.count({ where }),
      this.prisma.financeVoucher.findMany({
        where,
        orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
        skip: (page - 1) * PAGE_SIZE,
        take: PAGE_SIZE,
        include: { companyInvoice: { select: { code: true } }, _count: { select: { attachments: true } } },
      }),
      this.prisma.financeVoucher.groupBy({ by: ['kind'], where: standing, _sum: { amount: true }, _count: { _all: true } }),
      this.prisma.financeVoucher.count({ where: { ...where, status: 'PENDING' } }),
      this.prisma.financeVoucher.count({ where: { ...where, status: 'APPROVED' } }),
    ]);
    const sumOf = (kind: 'RECEIPT' | 'PAYMENT') => sums.find((row) => row.kind === kind);
    const branches =
      scope.all || scope.branchIds.length > 1
        ? await this.prisma.branch.findMany({ where: scope.all ? {} : { id: { in: scope.branchIds } }, orderBy: { createdAt: 'asc' }, select: { id: true, name: true, isActive: true } })
        : [];
    return {
      page,
      pageSize: PAGE_SIZE,
      total,
      branches,
      allBranches: scope.all,
      summary: {
        receipts: Number(sumOf('RECEIPT')?._sum.amount ?? 0),
        receiptCount: sumOf('RECEIPT')?._count._all ?? 0,
        payments: Number(sumOf('PAYMENT')?._sum.amount ?? 0),
        paymentCount: sumOf('PAYMENT')?._count._all ?? 0,
        net: sar(halalas(sumOf('RECEIPT')?._sum.amount) - halalas(sumOf('PAYMENT')?._sum.amount)),
        pending,
        unposted,
      },
      items: rows.map((row) => ({
        id: row.id,
        code: row.code,
        kind: row.kind,
        status: row.status,
        date: dayOf(row.date),
        branchName: row.branchName,
        partyType: row.partyType,
        partyName: row.partyName,
        amount: Number(row.amount),
        method: row.method,
        reference: row.reference,
        description: row.description,
        purpose: row.purpose,
        invoiceCode: row.companyInvoice?.code ?? null,
        postTarget: row.postTarget,
        expenseCategory: row.expenseCategory,
        tripCode: row.tripCode,
        attachments: row._count.attachments,
        createdByName: row.createdByName,
        createdAt: row.createdAt,
        postedAt: row.postedAt,
        voidReason: row.voidReason,
      })),
    };
  }

  async detail(actor: CashActor, id: string) {
    const voucher = await this.prisma.financeVoucher.findUnique({ where: { id }, include: DETAIL_INCLUDE });
    if (!voucher) throw new NotFoundException('السند غير موجود');
    await this.assertVisible(actor, voucher);
    return this.shape(voucher);
  }

  private shape(voucher: VoucherWithLinks) {
    const amount = Number(voucher.amount);
    const before = voucher.balanceBefore === null ? null : Number(voucher.balanceBefore);
    // A receipt lowers what the company owes; a payment lowers what the supplier, hotel or office is owed.
    const after = before === null ? null : sar(halalas(before) - halalas(amount));
    return {
      id: voucher.id,
      code: voucher.code,
      kind: voucher.kind,
      kindLabel: KIND_LABELS[voucher.kind],
      status: voucher.status,
      statusLabel: STATUS_LABELS[voucher.status],
      date: dayOf(voucher.date),
      branchId: voucher.branchId,
      branchName: voucher.branchName,
      partyType: voucher.partyType,
      partyLabel: PARTY_LABELS[voucher.partyType],
      partyId: voucher.customerId ?? voucher.employeeId ?? voucher.companyId ?? voucher.supplierId ?? voucher.hotelId ?? voucher.busOfficeId,
      partyName: voucher.partyName,
      partyDetail: voucher.partyDetail,
      amount,
      amountInWords: amountInWords(amount),
      method: voucher.method,
      methodLabel: METHOD_LABELS[voucher.method],
      reference: voucher.reference,
      description: voucher.description,
      purpose: voucher.purpose,
      purposeLabel: voucher.purpose ? PURPOSE_LABELS[voucher.purpose] : null,
      companyInvoice: voucher.companyInvoice ? { id: voucher.companyInvoice.id, code: voucher.companyInvoice.code } : null,
      /** The bus charter (حجز باصات) this receipt or refund belongs to. */
      busCharter: voucher.busCharter,
      invoiceTotal: voucher.invoiceTotal === null ? null : Number(voucher.invoiceTotal),
      postTarget: voucher.postTarget,
      postTargetLabel: voucher.postTarget ? TARGET_LABELS[voucher.postTarget] : null,
      expenseCategory: voucher.expenseCategory,
      expenseCategoryLabel: voucher.expenseCategory ? EXPENSE_CATEGORY_LABELS[voucher.expenseCategory] : null,
      tripId: voucher.tripId,
      tripCode: voucher.tripCode,
      statementMonth: voucher.statementMonth,
      /** A bus office payment on its running account rather than against a month. */
      onAccount: voucher.postTarget === 'BUS' && !voucher.statementMonth,
      balanceBefore: before,
      balanceAfter: after,
      needsApproval: voucher.needsApproval,
      approvedByName: voucher.approvedByName,
      approvedAt: voucher.approvedAt,
      rejectedByName: voucher.rejectedByName,
      rejectedAt: voucher.rejectedAt,
      rejectReason: voucher.rejectReason,
      cashMoved: !!voucher.cashSessionId,
      postedByName: voucher.postedByName,
      postedAt: voucher.postedAt,
      posting: voucher.generalExpenseId ? { kind: 'EXPENSE', id: voucher.generalExpenseId } : voucher.hotelPaymentId ? { kind: 'HOTEL', id: voucher.hotelPaymentId } : voucher.busOfficePaymentId ? { kind: 'BUS', id: voucher.busOfficePaymentId } : null,
      createdById: voucher.createdById,
      createdByName: voucher.createdByName,
      createdAt: voucher.createdAt,
      voidedAt: voucher.voidedAt,
      voidedByName: voucher.voidedByName,
      voidReason: voucher.voidReason,
      attachments: voucher.attachments,
    };
  }

  /** Vouchers as printed, several at once (طباعة المحدد), with the seller and the branches for the footer. */
  /** busCharterId: printed from a charter (checked by its own section), so only that charter's vouchers and no branch check. */
  async printable(actor: CashActor, ids: string[], busCharterId?: string) {
    const vouchers = await this.prisma.financeVoucher.findMany({ where: { id: { in: ids }, ...(busCharterId && { busCharterId }) }, include: DETAIL_INCLUDE });
    if (!busCharterId) for (const voucher of vouchers) await this.assertVisible(actor, voucher);
    const order = new Map(ids.map((id, index) => [id, index]));
    vouchers.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    const [settings, branches] = await Promise.all([
      this.ledger.invoiceSettings(this.prisma),
      this.prisma.branch.findMany({ where: { isActive: true }, orderBy: { createdAt: 'asc' }, select: { name: true } }),
    ]);
    return {
      seller: this.companies.seller(settings),
      branches: branches.map((branch) => branch.name),
      printedByName: actor.name ?? null,
      vouchers: vouchers.map((voucher) => this.shape(voucher)),
    };
  }

  async attachment(actor: CashActor, id: string) {
    const file = await this.prisma.financeVoucherAttachment.findUnique({ where: { id }, include: { voucher: { select: { branchId: true } } } });
    if (!file) throw new NotFoundException('الملف غير موجود');
    await this.assertVisible(actor, file.voucher);
    return file;
  }
}
