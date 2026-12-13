import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsNumber, IsOptional, IsString, Length, Matches, Max, MaxLength, Min, ValidateIf } from 'class-validator';

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export const UNCOLLECTED_STATUSES = ['waiting', 'decided', 'cancelled'] as const;
export type UncollectedStatus = (typeof UNCOLLECTED_STATUSES)[number];
export const DECISION_MODES = ['DEDUCT', 'PARTIAL', 'WAIVE'] as const;
export type DecisionMode = (typeof DECISION_MODES)[number];

export class UncollectedQuery {
  @IsOptional() @IsIn(UNCOLLECTED_STATUSES) status?: UncollectedStatus;
  @IsOptional() @IsString() @Length(1, 60) branchId?: string;
  @IsOptional() @IsString() @Length(1, 60) cityId?: string;
  @IsOptional() @trimmed() @IsString() @MaxLength(100) q?: string;
  /** waiting: the day the journey's last trip ended; decided / cancelled: the day of the decision. YYYY-MM-DD, Riyadh. */
  @IsOptional() @Matches(DAY, { message: 'التاريخ غير صحيح' }) from?: string;
  @IsOptional() @Matches(DAY, { message: 'التاريخ غير صحيح' }) to?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(10_000) page?: number;
}

export class UncollectedCountsQuery {
  @IsOptional() @IsString() @Length(1, 60) branchId?: string;
  @IsOptional() @IsString() @Length(1, 60) cityId?: string;
}

export class DecideUncollectedDto {
  @IsIn(DECISION_MODES, { message: 'اختر القرار: خصم كامل أو خصم جزئي أو إعفاء' })
  mode: DecisionMode;

  /** PARTIAL only: the part taken from the salary, more than 0 and less than what is owed; the rest is waived. */
  @ValidateIf((dto) => dto.mode === 'PARTIAL')
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'المبلغ غير صحيح' })
  @Min(0.01, { message: 'مبلغ الخصم يجب أن يكون أكبر من صفر' })
  @Max(9_999_999)
  deductAmount?: number;

  /** Another employee to charge instead of the suggested one (the collection assignee, else whoever made the booking). */
  @IsOptional() @IsString() @Length(1, 60) employeeId?: string;

  @IsOptional() @trimmed() @IsString() @MaxLength(300) note?: string;
}

export class CancelDecisionDto {
  @trimmed() @IsString() @Length(3, 300, { message: 'اكتب سبب إلغاء القرار' }) reason: string;
}
