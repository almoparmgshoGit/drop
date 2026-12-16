import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';

const MAX_AMOUNT = 9_999_999;
const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));
const money = () => [Type(() => Number), IsNumber({ maxDecimalPlaces: 2 }, { message: 'المبلغ غير صحيح' }), Min(0), Max(MAX_AMOUNT)];
const apply = (decorators: PropertyDecorator[]): PropertyDecorator => (target, key) => decorators.forEach((decorator) => decorator(target, key));

export class TraceBoardQuery {
  @IsOptional() @IsString() @MaxLength(60) branchId?: string;
  @IsOptional() @IsString() @MaxLength(60) cityId?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) from?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) to?: string;
}

export class TraceSearchQuery {
  @IsString() @trimmed() @MaxLength(80) q!: string;
}

export class ClaimDto {
  @IsOptional() @apply(money()) amount?: number;
  @IsOptional() @IsString() @trimmed() @MaxLength(300) note?: string;
}

export class BlockDto {
  @IsBoolean() blocked!: boolean;
  @IsOptional() @IsString() @trimmed() @MaxLength(300) reason?: string;
}

export class ShortageDecisionDto {
  /** What is deducted from salary; the rest of the shortage is waived. */
  @apply(money()) deduct!: number;
  @IsOptional() @IsString() @trimmed() @MaxLength(300) note?: string;
}

export class PenaltyDto {
  @apply(money()) amount!: number;
  @IsString() @trimmed() @MaxLength(300) reason!: string;
  @IsOptional() @IsString() @MaxLength(60) bookingId?: string;
  @IsOptional() @IsString() @MaxLength(60) movementId?: string;
  @IsOptional() @IsString() @MaxLength(60) custodyId?: string;
}
