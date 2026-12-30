import { AccountCategoryGroup, AccountParty, CollectionMethod, EntrySettlement } from '@prisma/client';
import { MONEY_COLLECTION_METHODS, MoneyCollectionMethod } from '../../common/utils/payment.util';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsEnum, IsIn, IsNumber, IsOptional, IsString, Length, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));
// A form with files sends every field as text.
const multipartNumber = () => Transform(({ value }) => (typeof value === 'string' && value.trim() !== '' ? Number(value) : value));
const multipartBoolean = () => Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value));
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export const ACCOUNT_VIEWS = ['trip', 'day', 'week', 'month'] as const;
export type AccountView = (typeof ACCOUNT_VIEWS)[number];

export class TripAccountsQuery {
  @IsOptional()
  @IsIn(ACCOUNT_VIEWS)
  view?: AccountView;

  /** Any day inside the period being viewed. */
  @IsOptional()
  @Matches(DATE, { message: 'التاريخ غير صحيح' })
  date?: string;

  /** Riyadh days YYYY-MM-DD, both included; when both are given they replace the month of `date` in the month (period) view. */
  @IsOptional()
  @Matches(DATE, { message: 'التاريخ غير صحيح' })
  from?: string;

  @IsOptional()
  @Matches(DATE, { message: 'التاريخ غير صحيح' })
  to?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  destination?: string;

  /** Executed trips waiting for their financial closing, closed ones, or those still running. */
  @IsOptional()
  @IsIn(['OPEN', 'AWAITING_CLOSE', 'CLOSED'])
  closing?: 'OPEN' | 'AWAITING_CLOSE' | 'CLOSED';

  /** Narrows the by-trip view by trip code. */
  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(40)
  q?: string;

  /** The trips one city owns (checked against the employee's cities). */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  cityId?: string;
}

/** The trips list's profit column, for one city's trips. */
export class CurrentProfitsQuery {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  cityId?: string;
}

export class CreateEntryDto {
  @IsString()
  @Length(1, 60)
  categoryId: string;

  @multipartNumber()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'المبلغ غير صحيح' })
  @Min(0.01, { message: 'المبلغ يجب أن يكون أكبر من صفر' })
  @Max(9_999_999)
  amount: number;

  @Matches(DATE, { message: 'التاريخ غير صحيح' })
  spentOn: string;

  @multipartBoolean()
  @IsBoolean()
  hasTaxInvoice: boolean;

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

  /** Whose account the line goes on; the office's own cost when left out. */
  @IsOptional()
  @IsEnum(AccountParty, { message: 'الجهة غير صحيحة' })
  chargedTo?: AccountParty;

  /** Paid now, due at the month's end, or paid ahead to be offset. Paid when left out. */
  @IsOptional()
  @IsEnum(EntrySettlement, { message: 'حالة السداد غير صحيحة' })
  settlement?: EntrySettlement;

  /** On a line posted to a hotel: an addition to its bill (a fine, an extra service) rather than a payment of it. */
  @IsOptional()
  @multipartBoolean()
  @IsBoolean()
  hotelExtra?: boolean;

  /** How a paid expense was paid, whoever it was paid to: asked for unless it is left for the month's end. Cash leaves the recorder's own box. */
  @IsOptional()
  @IsIn(MONEY_COLLECTION_METHODS, { message: 'طريقة الدفع غير صحيحة' })
  method?: MoneyCollectionMethod;

  /** Generated when the form opens, so a repeated submit cannot record the expense twice. */
  @IsString()
  @Length(8, 80)
  idempotencyKey: string;
}

/** Paying a line left for the month's end, and saying how an old paid line was paid. */
export class EntryMethodDto {
  @IsIn(MONEY_COLLECTION_METHODS, { message: 'اختر طريقة الدفع: نقدي أو شبكة أو تحويل' })
  method: MoneyCollectionMethod;
}

/** «قفل الرحلة»: who else may enter, each by their own number. */
export class TripAccountLockDto {
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  userIds: string[];
}

export class TripAccountPinDto {
  @Matches(/^\d{4}$/, { message: 'الرقم السري أربعة أرقام' })
  pin: string;
}

export class VoidEntryDto {
  @trimmed()
  @IsString()
  @Length(3, 300, { message: 'اكتب سبب الإلغاء' })
  reason: string;
}

export class CreateCategoryDto {
  @trimmed()
  @IsString()
  @Length(2, 60, { message: 'اسم البند بين حرفين و60 حرفًا' })
  name: string;

  // Hotels and bus rent are worked out from the trip's own data.
  @IsIn([AccountCategoryGroup.DRIVER, AccountCategoryGroup.ADMIN, AccountCategoryGroup.OTHER, AccountCategoryGroup.INCOME], { message: 'نوع البند غير صحيح' })
  group: AccountCategoryGroup;
}

export class UpdateCategoryDto {
  @IsBoolean()
  isActive: boolean;
}

class HotelTaxFlagDto {
  @IsString()
  @Length(1, 60)
  id: string;

  @IsBoolean()
  hasTaxInvoice: boolean;
}

export class UpdateTaxFlagsDto {
  @IsOptional()
  @IsBoolean()
  rentHasTaxInvoice?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => HotelTaxFlagDto)
  hotels?: HotelTaxFlagDto[];
}
