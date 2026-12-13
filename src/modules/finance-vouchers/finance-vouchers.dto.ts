import { CollectionMethod, FinanceVoucherKind, FinanceVoucherStatus, GeneralExpenseCategory, ReceiptPurpose, VoucherParty, VoucherPostTarget } from '@prisma/client';
import { MONEY_COLLECTION_METHODS, MoneyCollectionMethod } from '../../common/utils/payment.util';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsEmail, IsEnum, IsIn, IsInt, IsNumber, IsOptional, IsString, Length, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';

// Vouchers arrive as multipart forms (they carry their receipts), so numbers and booleans come in as text.
const multipartNumber = () => Transform(({ value }) => (typeof value === 'string' && value.trim() !== '' ? Number(value) : value));
const multipartBoolean = () => Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value));
const blankToUndefined = () => Transform(({ value }) => (value === '' || value === null ? undefined : value));
const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

export const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

export class VoucherFormDto {
  @IsEnum(FinanceVoucherKind, { message: 'نوع السند غير صحيح' })
  kind: FinanceVoucherKind;

  @Matches(DAY, { message: 'التاريخ غير صحيح' })
  date: string;

  /** Empty: the head office (الإدارة العامة). */
  @IsOptional()
  @blankToUndefined()
  @IsString()
  @Length(1, 60)
  branchId?: string;

  @IsEnum(VoucherParty, { message: 'الطرف غير صحيح' })
  partyType: VoucherParty;

  /** The customer, company, employee, supplier, hotel or bus office chosen; empty for a name typed by hand. */
  @IsOptional()
  @blankToUndefined()
  @IsString()
  @Length(1, 60)
  partyId?: string;

  @IsOptional()
  @blankToUndefined()
  @trimmed()
  @IsString()
  @MaxLength(150)
  partyName?: string;

  @IsOptional()
  @blankToUndefined()
  @trimmed()
  @IsString()
  @MaxLength(150)
  partyDetail?: string;

  @multipartNumber()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'المبلغ غير صحيح' })
  @Min(0.01, { message: 'المبلغ يجب أن يكون أكبر من صفر' })
  @Max(9_999_999)
  amount: number;

  @IsIn(MONEY_COLLECTION_METHODS, { message: 'طريقة الدفع غير صحيحة' })
  method: MoneyCollectionMethod;

  @IsOptional()
  @blankToUndefined()
  @trimmed()
  @IsString()
  @MaxLength(80)
  reference?: string;

  @trimmed()
  @IsString()
  @Length(2, 500, { message: 'اكتب البيان (حرفان على الأقل)' })
  description: string;

  @IsOptional()
  @blankToUndefined()
  @IsEnum(ReceiptPurpose)
  purpose?: ReceiptPurpose;

  @IsOptional()
  @blankToUndefined()
  @IsString()
  @Length(1, 60)
  companyInvoiceId?: string;

  @IsOptional()
  @blankToUndefined()
  @IsEnum(VoucherPostTarget)
  postTarget?: VoucherPostTarget;

  @IsOptional()
  @blankToUndefined()
  @IsEnum(GeneralExpenseCategory)
  expenseCategory?: GeneralExpenseCategory;

  @IsOptional()
  @blankToUndefined()
  @IsString()
  @Length(1, 60)
  tripId?: string;

  @IsOptional()
  @blankToUndefined()
  @Matches(MONTH, { message: 'شهر الكشف غير صحيح' })
  statementMonth?: string;

  /** A payment to a bus office on its running account (an advance, a lump sum) rather than against one month's statement. */
  @IsOptional()
  @multipartBoolean()
  @IsBoolean()
  onAccount?: boolean;

  /** A payment voucher kept to finish later (حفظ كمسودة). */
  @IsOptional()
  @multipartBoolean()
  @IsBoolean()
  draft?: boolean;

  @IsString()
  @Length(8, 80)
  idempotencyKey: string;
}

export class VouchersQuery {
  @IsOptional() @IsEnum(FinanceVoucherKind) kind?: FinanceVoucherKind;
  @IsOptional() @IsEnum(FinanceVoucherStatus) status?: FinanceVoucherStatus;
  @IsOptional() @IsEnum(CollectionMethod) method?: CollectionMethod;
  @IsOptional() @IsEnum(VoucherParty) partyType?: VoucherParty;
  @IsOptional() @IsEnum(VoucherPostTarget) postTarget?: VoucherPostTarget;
  /** A branch id, or "none" for the head office. */
  @IsOptional() @IsString() @MaxLength(60) branchId?: string;
  @IsOptional() @IsString() @MaxLength(60) companyId?: string;
  @IsOptional() @IsString() @MaxLength(60) supplierId?: string;
  @IsOptional() @Matches(DAY) from?: string;
  @IsOptional() @Matches(DAY) to?: string;
  @IsOptional() @trimmed() @IsString() @MaxLength(80) q?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(10_000) page?: number;
}

export class ReasonDto {
  @trimmed()
  @IsString()
  @Length(3, 300, { message: 'اكتب السبب (3 أحرف على الأقل)' })
  reason: string;
}

export class VoucherIdsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsString({ each: true })
  ids: string[];
}

export class BalanceQuery {
  @IsEnum(VoucherParty) partyType: VoucherParty;
  @IsString() @Length(1, 60) partyId: string;
  @IsOptional() @Matches(MONTH) month?: string;
  @IsOptional() @IsString() @Length(1, 60) invoiceId?: string;
}

export class NextCodeQuery {
  @IsEnum(FinanceVoucherKind) kind: FinanceVoucherKind;
  @Matches(DAY) date: string;
}

export class SearchQuery {
  @IsOptional() @trimmed() @IsString() @MaxLength(60) q?: string;
}

// ---------------------------------------------------------------- companies and their invoices

export class CompanyDto {
  @trimmed() @IsString() @Length(2, 150, { message: 'اسم الشركة مطلوب' }) name: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @Matches(/^\d{15}$/, { message: 'الرقم الضريبي 15 رقمًا' }) vatNumber?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(20) crNumber?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(20) phone?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsEmail({}, { message: 'البريد غير صحيح' }) email?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(60) city?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(200) address?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(100) contactName?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(500) notes?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

export class InvoiceLineDto {
  @trimmed() @IsString() @Length(1, 200, { message: 'اكتب وصف البند' }) description: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(100_000) quantity: number;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(9_999_999) unitPrice: number;
}

export class CompanyInvoiceDto {
  @IsString() @Length(1, 60) companyId: string;
  @IsOptional() @blankToUndefined() @IsString() @Length(1, 60) branchId?: string;
  @Matches(DAY, { message: 'تاريخ الفاتورة غير صحيح' }) issueDate: string;
  @IsOptional() @blankToUndefined() @Matches(DAY, { message: 'تاريخ الاستحقاق غير صحيح' }) dueDate?: string;
  @trimmed() @IsString() @Length(2, 200, { message: 'اكتب وصف الفاتورة' }) description: string;
  @IsArray() @ArrayMinSize(1, { message: 'أضف بندًا واحدًا على الأقل' }) @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => InvoiceLineDto) lines: InvoiceLineDto[];
  /** Whether VAT is added to the lines; false for a company exempt or outside the tax. */
  @IsOptional() @IsBoolean() withVat?: boolean;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(500) notes?: string;
  @IsString() @Length(8, 80) idempotencyKey: string;
}

export class CompanyInvoicesQuery {
  @IsOptional() @IsString() @MaxLength(60) companyId?: string;
  @IsOptional() @IsIn(['UNPAID', 'PARTIAL', 'PAID', 'VOIDED']) status?: string;
  @IsOptional() @Matches(DAY) from?: string;
  @IsOptional() @Matches(DAY) to?: string;
  @IsOptional() @trimmed() @IsString() @MaxLength(80) q?: string;
  /** One city's branches only (checked against the employee's cities). */
  @IsOptional() @IsString() @MaxLength(64) cityId?: string;
}

export class SupplierDto {
  @trimmed() @IsString() @Length(2, 150, { message: 'اسم المورد مطلوب' }) name: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(60) category?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @Matches(/^\d{15}$/, { message: 'الرقم الضريبي 15 رقمًا' }) vatNumber?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(20) phone?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(60) city?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(34) iban?: string;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(99_999_999) openingBalance?: number;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(500) notes?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
}
