import { Type } from 'class-transformer';
import { IsIn, IsInt, IsNumber, IsOptional, IsString, Length, Matches, Max, MaxLength, Min } from 'class-validator';

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const MONTH_MESSAGE = 'الشهر بصيغة YYYY-MM';

export class IntercityDuesQuery {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  cityId?: string;

  @IsOptional()
  @Matches(MONTH, { message: MONTH_MESSAGE })
  month?: string;

  @IsOptional()
  @IsIn(['OPEN', 'SETTLED'])
  status?: 'OPEN' | 'SETTLED';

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
}

export class IntercityMonthQuery {
  @IsOptional()
  @Matches(MONTH, { message: MONTH_MESSAGE })
  month?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  cityId?: string;
}

export class CityClosingPreviewQuery {
  @IsString()
  @MaxLength(60)
  cityId: string;

  @Matches(MONTH, { message: MONTH_MESSAGE })
  month: string;
}

export class CityClosingsListQuery {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  cityId?: string;
}

export class CreateCityClosingDto {
  @IsString()
  @MaxLength(60)
  cityId: string;

  @Matches(MONTH, { message: MONTH_MESSAGE })
  month: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

export class VoidCityClosingDto {
  @IsString()
  @Length(3, 500)
  reason: string;
}

export class CityClosingAdjustmentDto {
  /** The line it corrects (a key of the closing's lines, or dueToOwner / net). */
  @IsString()
  @Length(1, 60)
  line: string;

  /** Signed, in riyals. */
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(-10_000_000)
  @Max(10_000_000)
  amount: number;

  @IsString()
  @Length(3, 500)
  reason: string;
}
