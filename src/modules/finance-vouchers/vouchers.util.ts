import { FinanceVoucherStatus, Prisma } from '@prisma/client';

export type Db = Prisma.TransactionClient;

export const halalas = (value: number | Prisma.Decimal | null | undefined) => Math.round(Number(value ?? 0) * 100);
export const sar = (value: number) => Math.round(value) / 100;

/** A voucher that stands: its cash moved and it counts on the invoice or the balance it names. */
export const STANDING: FinanceVoucherStatus[] = ['APPROVED', 'POSTED'];

export const KIND_LABELS = { RECEIPT: 'سند قبض', PAYMENT: 'سند صرف' } as const;
export const STATUS_LABELS: Record<FinanceVoucherStatus, string> = {
  DRAFT: 'مسودة',
  PENDING: 'بانتظار الموافقة',
  APPROVED: 'معتمد · غير مرحّل',
  POSTED: 'مرحّل',
  REJECTED: 'مرفوض',
  VOIDED: 'ملغى',
};
export const METHOD_LABELS = { CASH: 'نقدًا', NETWORK: 'شبكة', TRANSFER: 'تحويل بنكي' } as const;
export const PARTY_LABELS = { CUSTOMER: 'عميل', COMPANY: 'شركة', EMPLOYEE: 'موظف', SUPPLIER: 'مورد', HOTEL: 'فندق', BUS_OFFICE: 'مكتب باصات', FREE: 'اسم حر' } as const;
export const TARGET_LABELS = { OFFICE: 'المكتب', BUS: 'الباصات', HOTEL: 'الفندق', OTHER: 'أخرى' } as const;
export const PURPOSE_LABELS = { INVOICE_PAYMENT: 'سداد فاتورة', ADVANCE: 'دفعة مقدمة', OTHER_INCOME: 'إيراد آخر' } as const;

/** 2026-11-24 → 2611, the month part of every voucher and company invoice number. */
const yymm = (day: string) => `${day.slice(2, 4)}${day.slice(5, 7)}`;

/**
 * The next number of a series in a month, such as RV-2611-0001, taken atomically so two vouchers saved at once can never
 * share one. Numbers are never reused: a voided voucher keeps its own.
 */
export async function nextCode(db: Db, prefix: string, day: string) {
  const key = `${prefix}-${yymm(day)}`;
  const [row] = await db.$queryRaw<{ value: number }[]>`
    INSERT INTO "DocumentCounter" ("key", "value") VALUES (${key}, 1)
    ON CONFLICT ("key") DO UPDATE SET "value" = "DocumentCounter"."value" + 1
    RETURNING "value"`;
  return `${key}-${String(row.value).padStart(4, '0')}`;
}

/** The number the next document of a series in a month would take, for showing on a form before it is saved. */
export async function peekCode(db: Db, prefix: string, day: string) {
  const key = `${prefix}-${yymm(day)}`;
  const counter = await db.documentCounter.findUnique({ where: { key } });
  return `${key}-${String((counter?.value ?? 0) + 1).padStart(4, '0')}`;
}

/**
 * What is left on a company invoice in halalas: its total less the standing receipts against it (one voucher may be left
 * out), plus what was paid back on it (a cancelled bus charter's refund, the only payment voucher an invoice carries).
 */
export async function invoiceRemaining(db: Db, invoice: { id: string; total: Prisma.Decimal }, exceptVoucherId?: string) {
  const [paid, refunded] = await Promise.all([
    db.financeVoucher.aggregate({
      where: { companyInvoiceId: invoice.id, kind: 'RECEIPT', status: { in: STANDING }, ...(exceptVoucherId && { id: { not: exceptVoucherId } }) },
      _sum: { amount: true },
    }),
    db.financeVoucher.aggregate({ where: { companyInvoiceId: invoice.id, kind: 'PAYMENT', status: { in: STANDING } }, _sum: { amount: true } }),
  ]);
  return halalas(invoice.total) - halalas(paid._sum.amount) + halalas(refunded._sum.amount);
}

/**
 * What a company owes in halalas: its invoices that stand less every standing receipt from it, advances included, plus
 * what was paid back to it (refunds of cancelled bus charters). received is net of those refunds.
 */
export async function companyBalance(db: Db, companyId: string) {
  return companyBalanceIn(db, companyId, {});
}

/**
 * What the company owes a supplier in halalas: its opening balance less the standing payment vouchers to it. With a branch
 * filter (an employee held to some branches, 2026-12-13): only those branches' vouchers, and no opening balance (the whole
 * company's).
 */
export async function supplierBalance(db: Db, supplier: { id: string; openingBalance: Prisma.Decimal }, branch?: { branchId?: string | null | { in: string[] } }) {
  const limited = !!branch && 'branchId' in branch;
  const paid = await db.financeVoucher.aggregate({ where: { supplierId: supplier.id, kind: 'PAYMENT', status: { in: STANDING }, ...(limited && branch) }, _sum: { amount: true } });
  const opening = limited ? 0 : halalas(supplier.openingBalance);
  return { opening, paid: halalas(paid._sum.amount), balance: opening - halalas(paid._sum.amount) };
}

/** A company's balance over some branches only (an employee held to them); every branch without a filter. */
export async function companyBalanceIn(db: Db, companyId: string, branch: { branchId?: string | null | { in: string[] } } = {}) {
  const [invoiced, received, refunded] = await Promise.all([
    db.companyInvoice.aggregate({ where: { companyId, voidedAt: null, ...branch }, _sum: { total: true } }),
    db.financeVoucher.aggregate({ where: { companyId, kind: 'RECEIPT', status: { in: STANDING }, ...branch }, _sum: { amount: true } }),
    db.financeVoucher.aggregate({ where: { companyId, kind: 'PAYMENT', status: { in: STANDING }, ...branch }, _sum: { amount: true } }),
  ]);
  const net = halalas(received._sum.amount) - halalas(refunded._sum.amount);
  return { invoiced: halalas(invoiced._sum.total), received: net, balance: halalas(invoiced._sum.total) - net };
}

export const dayOf = (date: Date) => date.toISOString().slice(0, 10);
