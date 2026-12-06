import { TripFuelLevel, TripRoadStopType } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsDateString, IsEnum, IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min, ValidateIf } from 'class-validator';

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));
// A field sent as null clears it; a field left out keeps what is stored.
const nullable = () => ValidateIf((_, value) => value !== null && value !== undefined);

export const MAX_ODOMETER = 9_999_999;

export class SaveRoadLogDto {
  @nullable()
  @IsInt()
  @Min(0)
  @Max(MAX_ODOMETER)
  startOdometer?: number | null;

  @nullable()
  @IsInt()
  @Min(0)
  @Max(MAX_ODOMETER)
  endOdometer?: number | null;

  @nullable()
  @IsEnum(TripFuelLevel)
  fuelLevel?: TripFuelLevel | null;

  @nullable()
  @IsDateString()
  actualStartAt?: string | null;

  @nullable()
  @IsDateString()
  actualEndAt?: string | null;

  @nullable()
  @trimmed()
  @IsString()
  @MaxLength(500)
  note?: string | null;
}

export class CreateRoadStopDto {
  @IsEnum(TripRoadStopType)
  type: TripRoadStopType;

  /** Left out for a stop recorded as it happens; given when the crew adds a stop it forgot. */
  @IsOptional()
  @IsDateString()
  at?: string;

  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat?: number;

  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  accuracy?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(2000)
  fuelLiters?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100000)
  amount?: number;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(300)
  note?: string;

  /** A tap retried on a weak signal must not record the stop twice. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  idempotencyKey?: string;
}

export class UpdateRoadStopDto {
  @IsOptional()
  @IsEnum(TripRoadStopType)
  type?: TripRoadStopType;

  @IsOptional()
  @IsDateString()
  at?: string;

  @nullable()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(2000)
  fuelLiters?: number | null;

  @nullable()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100000)
  amount?: number | null;

  @nullable()
  @trimmed()
  @IsString()
  @MaxLength(300)
  note?: string | null;
}
