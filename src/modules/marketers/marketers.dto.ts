import { BookingCategory, MarketerStatus } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsInt, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

export class MarketerDto {
  @trimmed()
  @IsString()
  @Matches(/^[A-Za-z0-9][A-Za-z0-9-]{1,19}$/, { message: 'الكود حروف إنجليزية وأرقام وشرطة، من 2 إلى 20 خانة (مثل DRB-NAS)' })
  code: string;

  @trimmed()
  @IsString()
  @MinLength(2, { message: 'اكتب اسم المسوّق' })
  @MaxLength(100)
  name: string;

  @trimmed()
  @IsString()
  @MinLength(9, { message: 'اكتب جوال المسوّق' })
  @MaxLength(20)
  phone: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  branchId?: string | null;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(300)
  notes?: string | null;

  /** Given: the marketer gets their own sign-in to the cashier program with this password. */
  @IsOptional()
  @IsString()
  @MinLength(8, { message: 'كلمة المرور 8 خانات على الأقل' })
  @MaxLength(100)
  password?: string;
}

export class UpdateMarketerDto {
  @IsOptional() @trimmed() @IsString() @MinLength(2) @MaxLength(100) name?: string;
  @IsOptional() @trimmed() @IsString() @MinLength(9) @MaxLength(20) phone?: string;
  @IsOptional() @IsString() @MaxLength(60) branchId?: string | null;
  @IsOptional() @trimmed() @IsString() @MaxLength(300) notes?: string | null;
  @IsOptional() @IsIn(['ACTIVE', 'SUSPENDED']) status?: MarketerStatus;
  @IsOptional() @IsString() @MinLength(8, { message: 'كلمة المرور 8 خانات على الأقل' }) @MaxLength(100) password?: string;
}

export class CommissionTierDto {
  @Type(() => Number) @IsInt() @Min(0) @Max(100000) fromSeats: number;
  @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(10000) amount: number;
}

export class CommissionTiersDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(12)
  @ValidateNested({ each: true })
  @Type(() => CommissionTierDto)
  tiers: CommissionTierDto[];
}

export class HoldRequestDto {
  @IsString() @MaxLength(60) tripId: string;
  @Type(() => Number) @IsInt() @Min(1) @Max(20) seatCount: number;
  @IsOptional() @IsIn(['FAMILY', 'SINGLES']) category?: BookingCategory;
  @IsOptional() @trimmed() @IsString() @MaxLength(100) customerName?: string;
  @IsOptional() @trimmed() @IsString() @MaxLength(20) customerPhone?: string;
  @IsOptional() @trimmed() @IsString() @MaxLength(300) note?: string;
}

export class DeclineDto {
  @IsOptional() @trimmed() @IsString() @MaxLength(200) reason?: string;
}

export class MarketerSearchQuery {
  @IsOptional() @trimmed() @IsString() @MaxLength(40) q?: string;
}

export class MonthQuery {
  @IsOptional() @Matches(/^\d{4}-\d{2}$/) month?: string;
}

export class CodeQuery {
  @trimmed() @IsString() @MaxLength(30) code: string;
}

export class PhoneQuery {
  @trimmed() @IsString() @MaxLength(20) phone: string;
}
