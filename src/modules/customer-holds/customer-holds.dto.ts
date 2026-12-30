import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsInt, IsOptional, IsString, Length, MaxLength, Min } from 'class-validator';

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

export const HOLD_TABS = ['held', 'pending', 'approved', 'rejected'] as const;
export type HoldTab = (typeof HOLD_TABS)[number];

export class HoldsQuery {
  @IsOptional()
  @IsIn(HOLD_TABS)
  tab?: HoldTab;

  /** A booking number, or the customer's name or phone. */
  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;
}

class HoldIdsDto {
  @IsArray()
  @ArrayMinSize(1, { message: 'اختر المبلغ المعلّق' })
  @ArrayMaxSize(20)
  @IsString({ each: true })
  holdIds: string[];
}

export class SettleHoldDto extends HoldIdsDto {
  /** CASH leaves the employee's own box; ORIGINAL was returned on the terminal or by transfer, outside the system. */
  @IsIn(['CASH', 'ORIGINAL'], { message: 'اختر طريقة رد المبلغ' })
  action: 'CASH' | 'ORIGINAL';

  /** The refund's number on the terminal or bank; required for ORIGINAL. */
  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(100, { message: 'رقم المرجع حتى 100 حرف' })
  reference?: string;

  /** The branch whose box the cash leaves; the employee's own when left out. */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  branchId?: string;
}

export class DepositRequestDto extends HoldIdsDto {
  @trimmed()
  @IsString()
  @Length(3, 300, { message: 'اكتب سبب طلب الإيداع (3 أحرف على الأقل)' })
  reason: string;
}

export class RejectDepositDto {
  @trimmed()
  @IsString()
  @Length(3, 300, { message: 'اكتب سبب الرفض (3 أحرف على الأقل)' })
  reason: string;
}

export class WalletReviewQuery {
  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;
}
