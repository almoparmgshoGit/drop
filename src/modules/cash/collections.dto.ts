import { CollectionMethod } from '@prisma/client';
import { MONEY_COLLECTION_METHODS, MoneyCollectionMethod } from '../../common/utils/payment.util';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, Validate, ValidatorConstraint, ValidatorConstraintInterface, ValidationArguments, IsArray, IsEnum, IsIn, IsInt, IsNumber, IsOptional, IsString, Length, Max, MaxLength, Min, ValidateIf } from 'class-validator';

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

export const COLLECTION_PERIODS = ['week', 'today', 'overdue', 'all'] as const;
export type CollectionPeriod = (typeof COLLECTION_PERIODS)[number];
export const COLLECTION_STATES = ['all', 'unpaid', 'partial'] as const;
export type CollectionState = (typeof COLLECTION_STATES)[number];
export const COLLECTION_STAGES = ['all', 'overdue', 'dueToday', 'unpaid', 'partial'] as const;
export type CollectionStage = (typeof COLLECTION_STAGES)[number];

@ValidatorConstraint({ name: 'notBeforeFrom' })
class NotBeforeFrom implements ValidatorConstraintInterface {
  validate(to: string, args: ValidationArguments) {
    const from = (args.object as { from?: string }).from;
    return !from || !to || from <= to;
  }
  defaultMessage() {
    return 'بداية الفترة بعد نهايتها';
  }
}

/** A real calendar day as YYYY-MM-DD: 2026-02-30 is refused, not rolled over or dropped. */
@ValidatorConstraint({ name: 'calendarDay' })
class CalendarDay implements ValidatorConstraintInterface {
  validate(value: unknown) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const day = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
  }
  defaultMessage() {
    return 'صيغة التاريخ غير صحيحة';
  }
}

/** «تقرير إسناد التحصيل»: assignments made between from and to (Riyadh days, both included; either may be left open). */
export class AssignmentReportQuery {
  @IsOptional() @Validate(CalendarDay) from?: string;
  /** Not before from (YYYY-MM-DD strings compare as dates). */
  @IsOptional() @Validate(CalendarDay) @Validate(NotBeforeFrom) to?: string;
  @IsOptional() @IsString() @MaxLength(60) branchId?: string;
}

export class CollectionsQuery {
  @IsOptional()
  @IsIn(COLLECTION_PERIODS)
  period?: CollectionPeriod;

  @IsOptional()
  @IsString()
  @Length(1, 60)
  branchId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  /** A passenger's name, a booking reference or a phone number. */
  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(60)
  q?: string;

  /** Nothing paid yet, or part paid. */
  @IsOptional()
  @IsIn(COLLECTION_STATES)
  state?: CollectionState;

  /** Where the row stands for collection: overdue, due today, unpaid or part paid. */
  @IsOptional()
  @IsIn(COLLECTION_STAGES)
  stage?: CollectionStage;

  /**
   * Ignored since 2026-12-13 («فرعه / مدينته»): the list reaches the branch, or the employee's cities when collections.view
   * is «مدينته». Still accepted so an older screen that sends it is not refused.
   */
  @IsOptional()
  @IsIn(['1', 'true'])
  allBranches?: string;

  /** «المسندة لي»: only the bookings whose collection was assigned to the signed-in employee. */
  @IsOptional()
  @IsIn(['1', 'true'])
  mine?: string;

  /**
   * Also the bookings of past trips closed by a decision («مقفل بقرار»): they owe nothing any more, so only a screen that
   * shows the decision column asks for them.
   */
  @IsOptional()
  @IsIn(['1', 'true'])
  decided?: string;
}

export class CollectPaymentDto {
  @IsIn(MONEY_COLLECTION_METHODS, { message: 'طريقة الدفع غير صحيحة' })
  method: MoneyCollectionMethod;

  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'المبلغ غير صحيح' })
  @Min(0.01, { message: 'المبلغ يجب أن يكون أكبر من صفر' })
  @Max(9_999_999)
  amount: number;

  /** The drawer that receives the cash. */
  @ValidateIf((dto) => dto.method === 'CASH')
  @IsString({ message: 'اختر صندوق الفرع الذي يستلم النقد' })
  @Length(1, 60)
  branchId?: string;

  // A transfer cannot be matched against the bank statement later without its reference.
  @ValidateIf((dto) => dto.method === 'TRANSFER' || dto.reference !== undefined)
  @trimmed()
  @IsString({ message: 'أدخل مرجع التحويل' })
  @Length(2, 60, { message: 'أدخل مرجع التحويل' })
  reference?: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(200)
  followUpNote?: string;

  /** Generated when the form opens, so a repeated submit cannot record the money twice. */
  @IsString()
  @Length(8, 80)
  idempotencyKey: string;

  /** The other legs of the same round trip, collected with this booking as one payment, outbound first. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(4)
  @IsString({ each: true })
  @Length(1, 60, { each: true })
  alsoBookingIds?: string[];
}

/** «إسناد التحصيل»: who is responsible for collecting the journey's remaining; empty clears it. */
export class AssignCollectorDto {
  @IsOptional()
  @IsString()
  @Length(0, 60)
  userId?: string | null;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(200)
  note?: string;
}

export class FollowUpNoteDto {
  @trimmed()
  @IsString()
  @MaxLength(200)
  note: string;
}
