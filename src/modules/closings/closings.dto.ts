import { CashBoxLevel, ClosingKind, ClosingPeriod, CollectionMethod, ExpenseItemKind, ExpenseStatus, GeneralExpenseCategory } from '@prisma/client';
import { MONEY_COLLECTION_METHODS, MoneyCollectionMethod } from '../../common/utils/payment.util';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsEnum, IsIn, IsInt, IsNumber, IsObject, IsOptional, IsString, Length, Matches, Max, MaxLength, Min, ValidateIf } from 'class-validator';

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));
// A form with files sends every field as text.
const multipartNumber = () => Transform(({ value }) => (typeof value === 'string' && value.trim() !== '' ? Number(value) : value));
const multipartBoolean = () => Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value));
const blankToUndefined = () => Transform(({ value }) => (value === '' || value === null ? undefined : value));
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-\d{2}$/;

/** Which closing is asked for: its kind, and the trip or the period it covers. */
export class ClosingQuery {
  @IsEnum(ClosingKind, { message: 'نوع التقفيل غير صحيح' })
  kind: ClosingKind;

  @IsEnum(ClosingPeriod, { message: 'فترة التقفيل غير صحيحة' })
  period: ClosingPeriod;

  /** TRIP: either leg of the journey. */
  @IsOptional()
  @IsString()
  @Length(1, 60)
  tripId?: string;

  /** MONTH: YYYY-MM. */
  @IsOptional()
  @Matches(MONTH, { message: 'الشهر غير صحيح' })
  month?: string;

  /** QUARTER and YEAR. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(2020)
  @Max(2100)
  year?: number;

  /** QUARTER: 1 to 4. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(4)
  quarter?: number;

  /** CUSTOM: Riyadh days, both included. */
  @IsOptional()
  @Matches(DATE, { message: 'التاريخ غير صحيح' })
  from?: string;

  @IsOptional()
  @Matches(DATE, { message: 'التاريخ غير صحيح' })
  to?: string;

  /** One city: its branches only (checked against the caller's cities). */
  @IsOptional()
  @IsString()
  @Length(1, 60)
  cityId?: string;
}

export class ApproveClosingDto extends ClosingQuery {
  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class VoidClosingDto {
  @trimmed()
  @IsString()
  @Length(3, 300, { message: 'اكتب سبب إلغاء الاعتماد' })
  reason: string;
}

export class ClosingsListQuery {
  @IsOptional()
  @IsEnum(ClosingKind)
  kind?: ClosingKind;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  /** One city's branches only (validated against the caller's cities). */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  cityId?: string;
}

export class GeneralExpensesQuery {
  @IsOptional()
  @Matches(DATE, { message: 'التاريخ غير صحيح' })
  from?: string;

  @IsOptional()
  @Matches(DATE, { message: 'التاريخ غير صحيح' })
  to?: string;

  @IsOptional()
  @IsEnum(GeneralExpenseCategory)
  category?: GeneralExpenseCategory;

  /** A branch id, or "none" for the head office. */
  @IsOptional()
  @IsString()
  @Length(1, 60)
  branchId?: string;

  /** Only the expenses spent on this trip. */
  @IsOptional()
  @IsString()
  @Length(1, 60)
  tripId?: string;

  /** One city: its branches' expenses and its city box's. */
  @IsOptional()
  @IsString()
  @Length(1, 60)
  cityId?: string;

  /** The box they were paid from (CashBox id), or the level of the box. */
  @IsOptional()
  @IsString()
  @Length(1, 60)
  boxId?: string;

  @IsOptional()
  @IsEnum(CashBoxLevel)
  boxLevel?: CashBoxLevel;

  @IsOptional()
  @IsEnum(ExpenseStatus)
  status?: ExpenseStatus;

  @IsOptional()
  @IsString()
  @Length(1, 60)
  itemId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;
}

export class CreateGeneralExpenseDto {
  /** Taken from the item when one is chosen; required otherwise. */
  @IsOptional()
  @blankToUndefined()
  @IsEnum(GeneralExpenseCategory, { message: 'بند المصروف غير صحيح' })
  category?: GeneralExpenseCategory;

  /** The item from the chart of expense items (بنود المصاريف): it decides the box that pays it. */
  @IsOptional()
  @blankToUndefined()
  @IsString()
  @Length(1, 60)
  itemId?: string;

  /** The box to pay from when no item is chosen (an item's own box wins). Without either: as before. */
  @IsOptional()
  @blankToUndefined()
  @IsEnum(CashBoxLevel, { message: 'الصندوق غير صحيح' })
  boxLevel?: CashBoxLevel;

  /** The city whose box pays a city expense (defaults to the branch's city, or the caller's only city). */
  @IsOptional()
  @blankToUndefined()
  @IsString()
  @Length(1, 60)
  cityId?: string;

  /** Who spent the money, when not the one recording it (an employee). */
  @IsOptional()
  @blankToUndefined()
  @IsString()
  @Length(1, 60)
  spentById?: string;

  @IsOptional()
  @blankToUndefined()
  @IsString()
  @Length(1, 60)
  branchId?: string;

  /** The trip it was spent on, so it shows on that trip's account. */
  @IsOptional()
  @blankToUndefined()
  @IsString()
  @Length(1, 60)
  tripId?: string;

  @multipartNumber()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'المبلغ غير صحيح' })
  @Min(0.01, { message: 'المبلغ يجب أن يكون أكبر من صفر' })
  @Max(9_999_999)
  amount: number;

  @Matches(DATE, { message: 'التاريخ غير صحيح' })
  spentOn: string;

  @IsIn(MONEY_COLLECTION_METHODS, { message: 'طريقة الدفع غير صحيحة' })
  method: MoneyCollectionMethod;

  @multipartBoolean()
  @IsBoolean()
  hasTaxInvoice: boolean;

  @trimmed()
  @IsString()
  @Length(2, 200, { message: 'اكتب وصف المصروف' })
  description: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(120)
  supplierName?: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(300)
  notes?: string;

  /** Generated when the form opens, so a repeated submit cannot record the expense twice. */
  @IsString()
  @Length(8, 80)
  idempotencyKey: string;
}

export class VoidGeneralExpenseDto {
  @trimmed()
  @IsString()
  @Length(3, 300, { message: 'اكتب سبب الإلغاء' })
  reason: string;
}

export class RejectGeneralExpenseDto {
  @trimmed()
  @IsString()
  @Length(3, 300, { message: 'اكتب سبب الرفض' })
  reason: string;
}

export class PendingExpensesQuery {
  @IsOptional()
  @IsString()
  @Length(1, 60)
  cityId?: string;
}

const queryBoolean = () => Transform(({ value }) => (value === 'true' || value === true ? true : value === 'false' || value === false ? false : value));

export class ExpenseItemsQuery {
  @IsOptional()
  @IsEnum(CashBoxLevel)
  box?: CashBoxLevel;

  @IsOptional()
  @IsEnum(ExpenseItemKind)
  kind?: ExpenseItemKind;

  @IsOptional()
  @queryBoolean()
  @IsBoolean()
  active?: boolean;
}

export class CreateExpenseItemDto {
  @trimmed()
  @IsString()
  @Length(2, 80, { message: 'اكتب اسم البند' })
  name: string;

  /** TRIP (رحلة): tied to a trip; GENERAL (عام): never from the cashier box. */
  @IsOptional()
  @IsEnum(ExpenseItemKind, { message: 'نوع البند غير صحيح' })
  kind?: ExpenseItemKind;

  /** The one box that pays it. */
  @IsOptional()
  @IsEnum(CashBoxLevel, { message: 'الصندوق غير صحيح' })
  box?: CashBoxLevel;

  /** The settlement line it counts in (rent, utilities, other…). */
  @IsOptional()
  @IsEnum(GeneralExpenseCategory, { message: 'التصنيف غير صحيح' })
  category?: GeneralExpenseCategory;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100_000)
  sortOrder?: number;
}

export class UpdateExpenseItemDto {
  @IsOptional()
  @trimmed()
  @IsString()
  @Length(2, 80, { message: 'اكتب اسم البند' })
  name?: string;

  @IsOptional()
  @IsEnum(ExpenseItemKind, { message: 'نوع البند غير صحيح' })
  kind?: ExpenseItemKind;

  @IsOptional()
  @IsEnum(CashBoxLevel, { message: 'الصندوق غير صحيح' })
  box?: CashBoxLevel;

  @IsOptional()
  @IsEnum(GeneralExpenseCategory, { message: 'التصنيف غير صحيح' })
  category?: GeneralExpenseCategory;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100_000)
  sortOrder?: number;
}

export class CashBoxSettingsQuery {
  @IsOptional()
  @IsString()
  @Length(1, 60)
  cityId?: string;

  @IsOptional()
  @IsString()
  @Length(1, 60)
  branchId?: string;
}

export class SaveCashBoxSettingsDto {
  /** GLOBAL: every city; CITY: a city and all its branches; BRANCH: one branch's overrides. */
  @IsIn(['GLOBAL', 'CITY', 'BRANCH'], { message: 'نطاق الإعدادات غير صحيح' })
  scope: 'GLOBAL' | 'CITY' | 'BRANCH';

  @IsOptional()
  @IsString()
  @Length(1, 60)
  cityId?: string;

  @IsOptional()
  @IsString()
  @Length(1, 60)
  branchId?: string;

  /** The policy keys (ExpensePolicyService); null clears a city's or a branch's overrides. */
  @ValidateIf((dto: SaveCashBoxSettingsDto) => dto.policy !== null)
  @IsObject({ message: 'إعدادات الصناديق غير صحيحة' })
  policy: Record<string, unknown> | null;
}
