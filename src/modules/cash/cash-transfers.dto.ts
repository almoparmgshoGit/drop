import { BadRequestException } from '@nestjs/common';
import { CashBoxStatus, CashTransferKind, RemittanceMethod, RemittanceStatus } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import { IsEnum, IsIn, IsInt, IsNumber, IsOptional, IsString, Length, Matches, Max, MaxLength, Min, ValidateIf } from 'class-validator';

const MAX_AMOUNT = 9_999_999;

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));
/** Multipart fields arrive as text, and a blank must fail validation rather than become a zero. */
const multipartNumber = () => Transform(({ value }) => (value === '' || value === null || value === undefined ? undefined : Number(value)));
/** A blank clears a limit (null), a number sets it. */
const nullableNumber = () => Transform(({ value }) => (value === '' || value === null ? null : typeof value === 'string' ? Number(value) : value));
/** A list sent as JSON text or comma-separated; malformed JSON is a 400, not a server error. */
const multipartList = () =>
  Transform(({ value }) => {
    if (typeof value !== 'string') return value;
    if (!value.trim().startsWith('[')) return value.split(',').filter(Boolean);
    try {
      return JSON.parse(value);
    } catch {
      throw new BadRequestException('قائمة الصناديق المرسلة غير صحيحة');
    }
  });

/** «توريد لصندوق المدينة»: from the branch's open main box by amount, or its closed drawers when no box is open. */
export class BranchToCityDto {
  @IsString()
  @Length(1, 60)
  branchId: string;

  /** Required while today's main box is open; ignored when the box is closed (its unremitted drawers go instead). */
  @IsOptional()
  @multipartNumber()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'المبلغ المورَّد غير صحيح' })
  @Min(0.01, { message: 'أدخل المبلغ المورَّد' })
  @Max(MAX_AMOUNT)
  amount?: number;

  /** Cash handed to the city box, or a bank deposit with its slip. */
  @IsEnum(RemittanceMethod, { message: 'طريقة التوريد غير صحيحة' })
  method: RemittanceMethod;

  /** With the box closed: the closed drawers it carries (all unremitted ones when left out). */
  @IsOptional()
  @multipartList()
  @IsString({ each: true })
  sessionIds?: string[];

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(300)
  note?: string;

  @IsString()
  @Length(8, 80)
  idempotencyKey: string;
}

/** «تمويل فرع»: cash out of the city box to one of its branches. */
export class CityToBranchDto {
  @IsString()
  @Length(1, 60)
  cityId: string;

  @IsString()
  @Length(1, 60)
  branchId: string;

  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'مبلغ التمويل غير صحيح' })
  @Min(0.01, { message: 'أدخل مبلغ التمويل' })
  @Max(MAX_AMOUNT)
  amount: number;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(300)
  note?: string;

  @IsString()
  @Length(8, 80)
  idempotencyKey: string;
}

/** «توريد للمالك»: cash handed to the owner (confirmed by his code) or a bank deposit with its slip. */
export class CityToOwnerDto {
  @IsString()
  @Length(1, 60)
  cityId: string;

  @multipartNumber()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'المبلغ غير صحيح' })
  @Min(0.01, { message: 'أدخل المبلغ' })
  @Max(MAX_AMOUNT)
  amount: number;

  @IsEnum(RemittanceMethod, { message: 'طريقة التوريد غير صحيحة' })
  method: RemittanceMethod;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(300)
  note?: string;

  @IsString()
  @Length(8, 80)
  idempotencyKey: string;
}

/** The receiver counts the cash and enters what reached their hands. */
export class ReceiveTransferDto {
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'المبلغ المستلم غير صحيح' })
  @Min(0, { message: 'المبلغ المستلم لا يكون سالبًا' })
  @Max(MAX_AMOUNT)
  receivedAmount: number;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class TransferReasonDto {
  @trimmed()
  @IsString()
  @Length(3, 300, { message: 'اكتب السبب' })
  reason: string;
}

/** A reversing transfer (قيد عكسي) on a received one. */
export class ReverseTransferDto extends TransferReasonDto {
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'المبلغ غير صحيح' })
  @Min(0.01, { message: 'أدخل مبلغ القيد العكسي' })
  @Max(MAX_AMOUNT)
  amount: number;

  /** Makes a double submit create one reversal only. */
  @IsOptional()
  @IsString()
  @Length(8, 80)
  idempotencyKey?: string;
}

export class TransfersQuery {
  @IsOptional()
  @IsString()
  @Length(1, 60)
  cityId?: string;

  @IsOptional()
  @IsString()
  @Length(1, 60)
  branchId?: string;

  @IsOptional()
  @IsEnum(CashTransferKind)
  kind?: CashTransferKind;

  @IsOptional()
  @IsEnum(RemittanceStatus)
  status?: RemittanceStatus;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;
}

/** The city box's count (جرد/إقفال الصندوق). A difference needs its reason. */
export class CityBoxCountDto {
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'النقد المعدود غير صحيح' })
  @Min(0, { message: 'النقد المعدود لا يكون سالبًا' })
  @Max(MAX_AMOUNT)
  counted: number;

  /** The balance the counter was looking at; the count is refused if the box moved since. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  expected?: number;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class CityBoxEntriesQuery {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'التاريخ غير صحيح' })
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'التاريخ غير صحيح' })
  to?: string;
}

/** A box's settings: its cap, spend limits, responsible person, status and name. A blank limit clears it. */
export class UpdateCashBoxDto {
  @IsOptional()
  @trimmed()
  @IsString()
  @Length(2, 80, { message: 'اسم الصندوق بين حرفين و80 حرفًا' })
  name?: string;

  @IsOptional()
  @nullableNumber()
  @ValidateIf((dto) => dto.cashCap !== null)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'سقف النقد غير صحيح' })
  @Min(0)
  @Max(MAX_AMOUNT)
  cashCap?: number | null;

  @IsOptional()
  @nullableNumber()
  @ValidateIf((dto) => dto.spendLimit !== null)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'حد الصرف غير صحيح' })
  @Min(0)
  @Max(MAX_AMOUNT)
  spendLimit?: number | null;

  @IsOptional()
  @nullableNumber()
  @ValidateIf((dto) => dto.dailyLimit !== null)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'الحد اليومي غير صحيح' })
  @Min(0)
  @Max(MAX_AMOUNT)
  dailyLimit?: number | null;

  @IsOptional()
  @Transform(({ value }) => (value === '' ? null : value))
  @ValidateIf((dto) => dto.responsibleId !== null)
  @IsString()
  @Length(1, 60)
  responsibleId?: string | null;

  @IsOptional()
  @IsIn(Object.values(CashBoxStatus))
  status?: CashBoxStatus;
}
