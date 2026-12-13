import { CityKind, CityStaffRole, CityStatus, CommissionMode } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsEnum, IsNotEmpty, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const upper = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toUpperCase() : value);

/** «إضافة مدينة»: the name, its short code (serial numbers: YNB-ARB-TR-000123), ownership and terms. */
export class CreateCityDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  name: string;

  /** Two to six Latin letters, as serial numbers print it. */
  @Transform(upper)
  @IsString()
  @Matches(/^[A-Z]{2,6}$/, { message: 'رمز المدينة من حرفين إلى ستة أحرف لاتينية، مثل YNB' })
  code: string;

  @IsOptional()
  @IsEnum(CityKind)
  kind?: CityKind;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  notes?: string;

  /** What this city's branches keep when they sell another city's trip: a percent of the booking or an amount per seat. */
  @IsOptional()
  @IsEnum(CommissionMode)
  intercityCommissionMode?: CommissionMode;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100000)
  intercityCommissionValue?: number;

  /** Franchise: the owner's percent of the city's sales. */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  salesPercent?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(10000000)
  marketingMonthly?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(10000000)
  setupFeeTotal?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(10000000)
  setupInstalment?: number;

  /** The first month (YYYY-MM) a setup instalment is due. */
  @IsOptional()
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'شهر بداية الأقساط بصيغة YYYY-MM' })
  setupStartMonth?: string | null;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(10000000)
  officeRentMonthly?: number;
}

/** Editing a city: any of its fields, and suspending or resuming it. */
export class UpdateCityDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  name?: string;

  @IsOptional()
  @Transform(upper)
  @IsString()
  @Matches(/^[A-Z]{2,6}$/, { message: 'رمز المدينة من حرفين إلى ستة أحرف لاتينية، مثل YNB' })
  code?: string;

  @IsOptional()
  @IsEnum(CityKind)
  kind?: CityKind;

  @IsOptional()
  @IsEnum(CityStatus)
  status?: CityStatus;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  notes?: string | null;

  @IsOptional()
  @IsEnum(CommissionMode)
  intercityCommissionMode?: CommissionMode;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100000)
  intercityCommissionValue?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  salesPercent?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(10000000)
  marketingMonthly?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(10000000)
  setupFeeTotal?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(10000000)
  setupInstalment?: number;

  @IsOptional()
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'شهر بداية الأقساط بصيغة YYYY-MM' })
  setupStartMonth?: string | null;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(10000000)
  officeRentMonthly?: number;
}

export class CityStaffEntryDto {
  @IsString()
  @IsNotEmpty()
  userId: string;

  /** مدير المدينة or أمين صندوقها. */
  @IsEnum(CityStaffRole)
  role: CityStaffRole;
}

/** The city's managers and treasurers, the whole list (it replaces the one saved). */
export class SetCityStaffDto {
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => CityStaffEntryDto)
  staff: CityStaffEntryDto[];
}
