import { MAX_BUS_SEATS, MIN_SMALL_VEHICLE_SEATS } from '../../common/utils/bus-layout.util';
import { PartialType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { BusStatus, SoloTravelerPolicy, VehicleKind } from '@prisma/client';
import { toEnglishDigits } from '../../common/utils/phone.util';
import { GalleryImages } from '../../common/utils/gallery.util';

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));
const DATE_ONLY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export const PAYMENT_METHODS = ['CASH', 'TRANSFER', 'CHEQUE'] as const;

/** A route's rent in a bus's settings: one way, round trip, or both. */
export class BusRateDto {
  @trimmed()
  @IsString()
  @Length(2, 100)
  origin: string;

  @trimmed()
  @IsString()
  @Length(2, 100)
  destination: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000)
  price?: number | null;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(2000000)
  roundTripPrice?: number | null;
}

export class CreateBusDto {
  @trimmed()
  @IsString()
  @Length(2, 30)
  plateNumber: string;

  @trimmed()
  @IsString()
  @Length(2, 100)
  model: string;


  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(40)
  color?: string;

  /** The bus's photos in order, the first being the cover. Replaces the whole gallery when sent. */
  @GalleryImages()
  images?: string[];

  /** From admin panels made before galleries, which had one photo: used only when images is not sent. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  imageUrl?: string;

  /** A 49-seat bus seats passengers on the fixed plan; any other vehicle on one drawn from seatCount. */
  @IsOptional()
  @IsEnum(VehicleKind, { message: 'اختر نوع المركبة: باص أو فان أو باص صغير' })
  kind?: VehicleKind;

  /** Required for a van or minibus; a bus left without it is the standard 49. The limits for each kind are checked on save. */
  @IsOptional()
  @IsInt({ message: 'عدد المقاعد رقم صحيح' })
  @Min(MIN_SMALL_VEHICLE_SEATS, { message: `عدد المقاعد لا يقل عن ${MIN_SMALL_VEHICLE_SEATS}` })
  @Max(MAX_BUS_SEATS, { message: `عدد المقاعد لا يزيد عن ${MAX_BUS_SEATS}` })
  seatCount?: number;

  /** The settings' vehicle type, whose kind, seats and seat rules the vehicle takes; null unlinks it. */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  vehicleTypeId?: string | null;

  /** This vehicle's own singles range. Both null (or left out on a new vehicle) follow its type, or the settings. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_BUS_SEATS)
  singlesFromSeat?: number | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_BUS_SEATS)
  singlesToSeat?: number | null;

  /** Whether a traveller booking alone may sit in the family section: never, or only a woman. */
  @IsOptional()
  @IsEnum(SoloTravelerPolicy)
  soloTravelerPolicy?: SoloTravelerPolicy;

  /** Ignored once the bus belongs to an office: the company then follows the office's name. */
  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(100)
  company?: string;

  /** What the bus provides; every trip it is assigned to offers these automatically. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  serviceIds?: string[];

  /** Null means a bus the company owns, so no office is owed for it. */
  @IsOptional()
  @IsString()
  officeId?: string | null;

  @IsOptional()
  @IsEnum(BusStatus)
  status?: BusStatus;

  /** The driver who usually drives this bus, optional; null or empty clears it. A driver fixed on another bus moves here. */
  @IsOptional()
  @IsString()
  fixedDriverId?: string | null;

  /** The bus's rent per route; replaces the whole table when sent. Trips still on the settings price follow it. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(60)
  @ValidateNested({ each: true })
  @Type(() => BusRateDto)
  rates?: BusRateDto[];
}

export class UpdateBusDto extends PartialType(CreateBusDto) {}

export class CreateDriverDto {
  @trimmed()
  @IsString()
  @Length(2, 100)
  name: string;

  @IsString()
  @MaxLength(30)
  phone: string;

  @IsString()
  @MinLength(10, { message: 'كلمة المرور 10 أحرف على الأقل' })
  @MaxLength(128)
  password: string;

  /** Older forms: a bare national ID or iqama number. New ones send idType and idNumber. */
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? toEnglishDigits(value.trim()) : value))
  @Matches(/^\d{5,20}$/, { message: 'رقم الهوية أو الإقامة أرقام فقط، من 5 إلى 20 رقمًا' })
  iqamaNumber?: string;

  @trimmed()
  @IsString()
  @Length(2, 60)
  nationality: string;

  @Matches(DATE_ONLY, { message: 'صيغة انتهاء الرخصة غير صحيحة' })
  licenseExpiry: string;

  @IsOptional()
  @IsIn(['MALE', 'FEMALE'], { message: 'اختر الجنس من القائمة' })
  gender?: 'MALE' | 'FEMALE';

  @IsOptional()
  @IsIn(['NATIONAL_ID', 'IQAMA', 'PASSPORT'], { message: 'اختر نوع الهوية: هوية وطنية أو إقامة أو جواز سفر' })
  idType?: 'NATIONAL_ID' | 'IQAMA' | 'PASSPORT';

  @IsOptional()
  @IsString()
  @MaxLength(30)
  idNumber?: string;

  @IsOptional()
  @Matches(DATE_ONLY, { message: 'صيغة تاريخ إصدار الهوية غير صحيحة' })
  idIssueDate?: string;

  @IsOptional()
  @Matches(DATE_ONLY, { message: 'صيغة تاريخ انتهاء الهوية غير صحيحة' })
  idExpiryDate?: string;

  @IsOptional()
  @Matches(DATE_ONLY, { message: 'صيغة تاريخ الميلاد غير صحيحة' })
  birthDate?: string;

  /** Opens the employment file with the account. */
  @IsOptional()
  @Matches(DATE_ONLY, { message: 'صيغة تاريخ التعيين غير صحيحة' })
  hireDate?: string;

  /** The bus this driver usually drives, optional; null or empty clears it. The bus's previous fixed driver is released. */
  @IsOptional()
  @IsString()
  fixedBusId?: string | null;
}

export class UpdateDriverDto extends PartialType(CreateDriverDto) {
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

class RateDto {
  @trimmed()
  @IsString()
  @Length(2, 100)
  origin: string;

  @trimmed()
  @IsString()
  @Length(2, 100)
  destination: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000)
  price: number;
}

export class CreateBusOfficeDto {
  @trimmed()
  @IsString()
  @Length(2, 150)
  name: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(30)
  phone?: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(100)
  contactName?: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(60)
  contractNumber?: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(500)
  notes?: string;

  /** The running account's start: positive when the company owed the office, negative when the office owed the company. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(-10000000)
  @Max(10000000)
  openingBalance?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => RateDto)
  rates?: RateDto[];
}

export class UpdateBusOfficeDto extends PartialType(CreateBusOfficeDto) {
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class StatementQuery {
  @IsOptional()
  @Matches(MONTH)
  month?: string;

  /** Riyadh days YYYY-MM-DD, both included; when both are given they replace the month. */
  @IsOptional()
  @Matches(DAY, { message: 'التاريخ غير صحيح' })
  from?: string;

  @IsOptional()
  @Matches(DAY, { message: 'التاريخ غير صحيح' })
  to?: string;
}

export class UpdateTripCostDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(10000000)
  busRentalPrice?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000)
  driverExpense?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000)
  delegationExpense?: number;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(300)
  notes?: string;

  /** On a round trip's line: busRentalPrice is the whole journey's rent (split between the two legs) and the expenses are the line's. */
  @IsOptional()
  @IsBoolean()
  wholeJourney?: boolean;
}

export class CreateOfficePaymentDto {
  @Matches(MONTH, { message: 'صيغة الشهر غير صحيحة' })
  month: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01, { message: 'المبلغ يجب أن يكون أكبر من صفر' })
  @Max(10000000)
  amount: number;

  @IsIn(PAYMENT_METHODS)
  method: string;

  @Matches(DATE_ONLY, { message: 'صيغة تاريخ السداد غير صحيحة' })
  paidAt: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(60)
  reference?: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(300)
  notes?: string;

  /** Paid on the office's running account (an advance, a lump sum): not checked against one month's remaining. */
  @IsOptional()
  @IsBoolean()
  onAccount?: boolean;
}

export class VoidOfficePaymentDto {
  @trimmed()
  @IsString()
  @Length(3, 300, { message: 'سبب الإلغاء إلزامي' })
  reason: string;
}
