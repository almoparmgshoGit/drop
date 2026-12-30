import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsNumber, IsOptional, IsString, Length, Matches, Max, MaxLength, Min } from 'class-validator';
import { PERIOD_TYPES, PeriodType } from './periodic-report.util';

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));
const blankToUndefined = () => Transform(({ value }) => (typeof value === 'string' && value.trim() === '' ? undefined : value === null ? undefined : value));
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX_MONEY = 100_000_000;
const money = { maxDecimalPlaces: 2 };

export class PeriodicReportQuery {
  @IsIn(PERIOD_TYPES, { message: 'نوع التقرير غير صحيح' })
  type!: PeriodType;

  /** Any day of the period; today's when left out. */
  @IsOptional()
  @blankToUndefined()
  @Matches(DATE, { message: 'التاريخ غير صحيح' })
  date?: string;

  @IsOptional()
  @blankToUndefined()
  @IsString()
  @MaxLength(64)
  cityId?: string;

  @IsOptional()
  @blankToUndefined()
  @IsString()
  @MaxLength(64)
  branchId?: string;
}

export class SaveReportTargetsDto {
  @IsNumber(money)
  @Min(0)
  @Max(1_000_000)
  profitPerTrip!: number;

  @IsNumber({ maxDecimalPlaces: 1 })
  @Min(0)
  @Max(500)
  seatsPerTrip!: number;

  @IsNumber(money)
  @Min(0)
  @Max(1_000_000)
  otherPerTrip!: number;

  @IsNumber({ maxDecimalPlaces: 1 })
  @Min(0)
  @Max(100)
  losingPercent!: number;

  @IsNumber(money)
  @Min(0)
  @Max(1_000_000)
  highOtherPerTrip!: number;

  @IsNumber({ maxDecimalPlaces: 1 })
  @Min(0)
  @Max(500)
  fewSeats!: number;

  /** The first day worked on the system; blank follows the first executed trip. */
  @IsOptional()
  @blankToUndefined()
  @Matches(DATE, { message: 'التاريخ غير صحيح' })
  systemStart?: string;
}

export class SaveHistoryDto {
  @IsIn(['TRIP', 'TOTAL'], { message: 'نوع الإدخال غير صحيح' })
  kind!: 'TRIP' | 'TOTAL';

  @Matches(DATE, { message: 'التاريخ غير صحيح' })
  from!: string;

  /** A total's last day; a trip has only its departure day. */
  @IsOptional()
  @blankToUndefined()
  @Matches(DATE, { message: 'التاريخ غير صحيح' })
  to?: string;

  @IsOptional()
  @blankToUndefined()
  @IsString()
  @MaxLength(64)
  cityId?: string;

  @IsOptional()
  @blankToUndefined()
  @IsString()
  @MaxLength(64)
  branchId?: string;

  @IsOptional()
  @blankToUndefined()
  @trimmed()
  @IsString()
  @MaxLength(40)
  code?: string;

  @IsOptional()
  @blankToUndefined()
  @trimmed()
  @IsString()
  @MaxLength(100)
  destination?: string;

  @IsOptional()
  @blankToUndefined()
  @trimmed()
  @IsString()
  @MaxLength(80)
  tripType?: string;

  @IsOptional()
  @blankToUndefined()
  @Matches(TIME, { message: 'الوقت غير صحيح' })
  time?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1, { message: 'عدد الرحلات غير صحيح' })
  @Max(5000)
  trips?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(5000)
  losingTrips?: number;

  /** Average seats sold of one direction, per trip. */
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(500, { message: 'عدد المقاعد غير صحيح' })
  seatsPerTrip!: number;

  @IsNumber(money)
  @Min(0)
  @Max(MAX_MONEY)
  revenue!: number;

  @IsNumber(money)
  @Min(0)
  @Max(MAX_MONEY)
  busCost!: number;

  @IsNumber(money)
  @Min(0)
  @Max(MAX_MONEY)
  hotelCost!: number;

  @IsNumber(money)
  @Min(0)
  @Max(MAX_MONEY)
  driverCost!: number;

  @IsNumber(money)
  @Min(0)
  @Max(MAX_MONEY)
  adminCost!: number;

  @IsNumber(money)
  @Min(0)
  @Max(MAX_MONEY)
  otherCost!: number;

  @IsNumber(money)
  @Min(0)
  @Max(MAX_MONEY)
  uncollected!: number;

  @IsOptional()
  @blankToUndefined()
  @trimmed()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class VoidHistoryDto {
  @trimmed()
  @IsString()
  @Length(2, 300, { message: 'اكتب سبب الإلغاء' })
  reason!: string;
}
