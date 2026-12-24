import { Transform, Type } from 'class-transformer';
import { OmitType, PartialType } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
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
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Gender, HotelComplaintSource, HotelRateUnit, HotelRoomBlockType, HousingPriceMode, HousingPricePeriod, PrivateRoomPriceBasis, RoomType } from '@prisma/client';
import { GalleryImages } from '../../common/utils/gallery.util';

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));
const DATE_ONLY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export class CreateHotelDto {
  @trimmed()
  @IsString()
  @Length(2, 150)
  name: string;

  @trimmed()
  @IsString()
  @Length(2, 100)
  city: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000)
  nightlyRate?: number;

  /** What a private room costs a night (a bed in one when rated by the bed); null = nightlyRate. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000)
  privateNightlyRate?: number | null;

  /** What the company pays the hotel for an early check-in night, per room or bed as the rate unit says; null = half the night. Never shown to customers. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000)
  earlyCheckInRate?: number | null;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(1000)
  description?: string;

  /** What the hotel offers, from the shared service list. Replaces the hotel's whole list when sent. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  serviceIds?: string[];

  /** Older clients send names instead: each becomes the service of that name, created when missing. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  features?: string[];

  /** The hotel's photos in order, the first being the cover. */
  @GalleryImages()
  images?: string[];

  @IsOptional()
  @IsBoolean()
  offersSharedRoom?: boolean;

  @IsOptional()
  @IsBoolean()
  offersPrivateRoom?: boolean;

  @IsOptional()
  @IsEnum(HotelRateUnit)
  rateUnit?: HotelRateUnit;

  /** Customer prices, copied to a trip when it picks this hotel. Null clears one. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000)
  bedPrice?: number | null;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000)
  privateRoomPrice?: number | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  privateRoomCapacity?: number | null;

  @IsOptional()
  @IsEnum(HousingPriceMode)
  housingPriceMode?: HousingPriceMode;

  @IsOptional()
  @IsEnum(PrivateRoomPriceBasis)
  privateRoomPriceBasis?: PrivateRoomPriceBasis;

  @IsOptional()
  @IsEnum(HousingPricePeriod)
  housingPricePeriod?: HousingPricePeriod;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(300)
  address?: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(100)
  contactName?: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(30)
  phone?: string;

  /** The hotel's star class, 1 to 5; null clears it. */
  @IsOptional()
  @IsInt({ message: 'تصنيف النجوم رقم صحيح من 1 إلى 5' })
  @Min(1)
  @Max(5)
  stars?: number | null;

  /** Metres to the Haram (the Prophet's Mosque in Madinah); null clears it. */
  @IsOptional()
  @IsInt({ message: 'المسافة من الحرم بالمتر، رقم صحيح' })
  @Min(0)
  @Max(100000, { message: 'المسافة من الحرم 100 كم على الأكثر' })
  haramDistanceM?: number | null;
}

export class UpdateHotelDto {
  /** The hotel's star class, 1 to 5; null clears it. */
  @IsOptional()
  @IsInt({ message: 'تصنيف النجوم رقم صحيح من 1 إلى 5' })
  @Min(1)
  @Max(5)
  stars?: number | null;

  /** Metres to the Haram (the Prophet's Mosque in Madinah); null clears it. */
  @IsOptional()
  @IsInt({ message: 'المسافة من الحرم بالمتر، رقم صحيح' })
  @Min(0)
  @Max(100000, { message: 'المسافة من الحرم 100 كم على الأكثر' })
  haramDistanceM?: number | null;

  @IsOptional()
  @trimmed()
  @IsString()
  @Length(2, 150)
  name?: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @Length(2, 100)
  city?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000)
  nightlyRate?: number;

  /** What a private room costs a night (a bed in one when rated by the bed); null = nightlyRate. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000)
  privateNightlyRate?: number | null;

  /** What the company pays the hotel for an early check-in night, per room or bed as the rate unit says; null = half the night. Never shown to customers. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000)
  earlyCheckInRate?: number | null;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(300)
  address?: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(100)
  contactName?: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(30)
  phone?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(1000)
  description?: string;

  /** What the hotel offers, from the shared service list. Replaces the hotel's whole list when sent. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  serviceIds?: string[];

  /** Older clients send names instead: each becomes the service of that name, created when missing. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  features?: string[];

  /** The hotel's photos in order, the first being the cover. Replaces the whole gallery when sent. */
  @GalleryImages()
  images?: string[];

  @IsOptional()
  @IsBoolean()
  offersSharedRoom?: boolean;

  @IsOptional()
  @IsBoolean()
  offersPrivateRoom?: boolean;

  @IsOptional()
  @IsEnum(HotelRateUnit)
  rateUnit?: HotelRateUnit;

  /** Customer prices, copied to a trip when it picks this hotel. Null clears one. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000)
  bedPrice?: number | null;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000)
  privateRoomPrice?: number | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  privateRoomCapacity?: number | null;

  @IsOptional()
  @IsEnum(HousingPriceMode)
  housingPriceMode?: HousingPriceMode;

  @IsOptional()
  @IsEnum(PrivateRoomPriceBasis)
  privateRoomPriceBasis?: PrivateRoomPriceBasis;

  @IsOptional()
  @IsEnum(HousingPricePeriod)
  housingPricePeriod?: HousingPricePeriod;
}

export class CreateHotelBookingDto {
  @IsString()
  @Length(1, 60)
  tripId: string;

  @IsString()
  @Length(1, 60)
  hotelId: string;

  @Matches(DATE_ONLY, { message: 'صيغة تاريخ الدخول غير صحيحة' })
  checkIn: string;

  @Matches(DATE_ONLY, { message: 'صيغة تاريخ الخروج غير صحيحة' })
  checkOut: string;

  /** Admin only; anyone else books at the hotel's contract rate. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000)
  nightlyRate?: number;

  /** What a private room costs a night (a bed in one when rated by the bed); null = nightlyRate. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000)
  privateNightlyRate?: number | null;

  /** What the company pays the hotel for an early check-in night, per room or bed as the rate unit says; null = half the night. Never shown to customers. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000)
  earlyCheckInRate?: number | null;

  /** Admin only. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(10000000)
  extraCost?: number;

  /** The stay's first night is an early check-in, billed at earlyCheckInRate. Needs the hotel rates permission. */
  @IsOptional()
  @IsBoolean()
  earlyCheckIn?: boolean;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(60)
  supplierReference?: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(60)
  mealPlan?: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

/** Every field may change alone; the trip and the hotel stay, so moving to another hotel is a cancel and a new booking. */
export class UpdateHotelBookingDto extends PartialType(OmitType(CreateHotelBookingDto, ['tripId', 'hotelId'] as const)) {}

/** Marks or clears the early check-in on a stay from the hotel statement, also after the trip ended. */
export class HotelBookingEarlyCheckInDto {
  @IsBoolean()
  earlyCheckIn: boolean;
}

export class CancelHotelBookingDto {
  @trimmed()
  @IsString()
  @Length(3, 300, { message: 'سبب الإلغاء إلزامي' })
  reason: string;
}

class RoomFieldsDto {
  @trimmed()
  @IsString()
  @Length(1, 30, { message: 'أدخل رقم الغرفة' })
  roomNumber: string;

  @IsEnum(RoomType)
  roomType: RoomType;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  capacity?: number;

  /** Shown to the customer in the app. */
  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(300)
  roomNote?: string;
}

export class AssignRoomDto extends RoomFieldsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @IsString({ each: true })
  passengerIds: string[];

  /** The employee confirmed putting men and women from different bookings in one shared room. */
  @IsOptional()
  @IsBoolean()
  allowMixedGender?: boolean;
}

export class PlannedRoomDto {
  /** A room already in this hotel booking, by id, so a renumbered sheet cannot send guests to the wrong room. */
  @IsOptional()
  @IsString()
  roomId?: string;

  /** Left out for a new room the hotel has not numbered yet: it is listed as «غرفة <n>» until its number is typed. */
  @IsOptional()
  @trimmed()
  @IsString()
  @Length(1, 30, { message: 'أدخل رقم الغرفة' })
  roomNumber?: string;

  @IsEnum(RoomType)
  roomType: RoomType;

  /** Left out for a room already in use, which keeps its own. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  capacity?: number;

  /** The room's floor; left out keeps what the room has. */
  @IsOptional()
  @IsInt({ message: 'الدور رقم صحيح' })
  @Min(-5)
  @Max(200)
  floor?: number;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @IsString({ each: true })
  passengerIds: string[];
}

/** The automatic rooming's options for one hotel, kept so the next trip there opens with them. */
export class RoomingOptionsDto {
  @IsIn(['prefer', 'strict', 'ignore'])
  nationalityMode: string;

  @IsIn(['largest', 'booking', 'boardingPoint'])
  fillOrder: string;

  @IsBoolean() completeSameGender: boolean;
  @IsBoolean() keepTogether: boolean;
  @IsBoolean() fillExisting: boolean;
  @IsBoolean() mergeNearest: boolean;
  @IsBoolean() seniorsLow: boolean;
  @IsBoolean() minimizeRooms: boolean;
  @IsBoolean() warnDuplicates: boolean;
}

/** A whole plan from the automatic distribution, saved together or not at all. */
export class BulkAssignRoomsDto {
  @IsArray()
  @ArrayMaxSize(80)
  @ValidateNested({ each: true })
  @Type(() => PlannedRoomDto)
  rooms: PlannedRoomDto[];

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(300)
  roomNote?: string;

  /** Passengers the plan takes out of their rooms and leaves waiting (moved back to «بانتظار التسكين»). */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(300)
  @IsString({ each: true })
  release?: string[];
}

export class RoomNumberDto {
  @IsString()
  roomId: string;

  /** The hotel's number; empty puts the room back to its sheet placeholder «غرفة <n>». */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @trimmed()
  @IsString()
  @MaxLength(30)
  number?: string | null;
}

/** Room numbers typed on the housing sheet once the hotel hands them out. */
export class RoomNumbersDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => RoomNumberDto)
  rooms: RoomNumberDto[];
}

/** What housing needs to know about a passenger the booking left blank. Null clears it. */
export class UpdateRoomingProfileDto {
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsEnum(Gender)
  gender?: Gender | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @trimmed()
  @IsString()
  @MaxLength(60)
  nationality?: string | null;
}

export class CrewAssignRoomDto {
  @trimmed()
  @IsString()
  @Length(1, 30, { message: 'أدخل رقم الغرفة' })
  roomNumber: string;

  /** A private booking's passengers share this room, instead of this passenger alone. */
  @IsOptional()
  @IsBoolean()
  wholeBooking?: boolean;
}

export class AssignBookingRoomDto extends RoomFieldsDto {
  @IsString()
  @Length(1, 60)
  bookingId: string;

  @IsString()
  @Length(1, 60)
  hotelId: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  passengerIds?: string[];
}

export class CreateHotelComplaintDto {
  @IsEnum(HotelComplaintSource)
  source: HotelComplaintSource;

  @trimmed()
  @IsString()
  @Length(3, 150, { message: 'أدخل موضوع الشكوى' })
  subject: string;

  @trimmed()
  @IsString()
  @Length(3, 2000, { message: 'أدخل تفاصيل الشكوى' })
  details: string;

  /** A traveler on one of this hotel's trips, whether or not they have a room now. */
  @IsOptional()
  @IsString()
  @Length(1, 60)
  passengerId?: string;

  /** For someone not found in the system; ignored when passengerId is sent. */
  @IsOptional()
  @trimmed()
  @IsString()
  @Length(2, 150)
  travelerName?: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(30)
  roomNumber?: string;
}

export class ComplaintTravelersQuery {
  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(100)
  q?: string;
}

export class CreateTravelerComplaintDto {
  @IsString()
  @Length(1, 60)
  hotelBookingId: string;

  @IsOptional()
  @IsString()
  @Length(1, 60)
  passengerId?: string;

  @trimmed()
  @IsString()
  @Length(3, 150, { message: 'اختر موضوع الشكوى' })
  subject: string;

  @trimmed()
  @IsString()
  @Length(3, 2000, { message: 'اكتب تفاصيل الشكوى' })
  details: string;
}

export class CreateRoomBlockDto {
  @trimmed()
  @IsString()
  @Length(1, 30, { message: 'أدخل رقم الغرفة' })
  roomNumber: string;

  @IsEnum(HotelRoomBlockType)
  type: HotelRoomBlockType;

  @Matches(DATE_ONLY, { message: 'صيغة تاريخ البداية غير صحيحة' })
  fromDate: string;

  /** The day it returns to service; left out, the room stays out until released. */
  @IsOptional()
  @Matches(DATE_ONLY, { message: 'صيغة تاريخ العودة غير صحيحة' })
  untilDate?: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(300)
  notes?: string;
}

export class ResolveHotelComplaintDto {
  @trimmed()
  @IsString()
  @Length(3, 1000, { message: 'اكتب ما تم بخصوص الشكوى' })
  resolution: string;
}

export class HotelsOverviewQuery {
  @IsOptional()
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/)
  month?: string;

  /** Trip departure days YYYY-MM-DD (Riyadh), both included; when both are given they replace the month. */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to?: string;
}

/** The hotels' statement across hotels: every filter is optional, and the period is the stays' check-in days. */
export class HotelStatementQuery extends HotelsOverviewQuery {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  hotel?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  city?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  trip?: string;

  /** 'ended' (the default) lists only stays whose trip has finished; 'all' lists every confirmed stay. */
  @IsOptional()
  @IsIn(['ended', 'all'])
  scope?: 'ended' | 'all';
}

export const HOTEL_PAYMENT_METHODS = ['CASH', 'TRANSFER', 'CHEQUE'] as const;

/** A payment to a hotel against one check-in month of its statement. */
export class CreateHotelPaymentDto {
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'صيغة الشهر غير صحيحة' })
  month: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01, { message: 'المبلغ يجب أن يكون أكبر من صفر' })
  @Max(10000000)
  amount: number;

  @IsIn(HOTEL_PAYMENT_METHODS)
  method: string;

  @Matches(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, { message: 'صيغة تاريخ السداد غير صحيحة' })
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
}

export class VoidHotelPaymentDto {
  @trimmed()
  @IsString()
  @Length(3, 300, { message: 'سبب الإلغاء إلزامي' })
  reason: string;
}
