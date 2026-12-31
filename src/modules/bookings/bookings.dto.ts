import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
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
  ValidateNested,
} from 'class-validator';
import { BookingCategory, BookingKind, BookingServiceType, BookingStatus, Gender, RefundDestination, RoomType } from '@prisma/client';
import { NATIONALITIES } from '../../common/profile-options';

const SEAT_NUMBER = /^\d{1,3}$/;
const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

export class BookingLegDto {
  @IsString()
  @Length(1, 60)
  tripId: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @Matches(SEAT_NUMBER, { each: true })
  seats: string[];

  @IsOptional()
  @IsString()
  @MaxLength(60)
  boardingPointId?: string;

  /** Multi-city route: the destination the customer leaves the bus at; left out is the trip's last destination. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  dropOffCity?: string;

  /** The room type the customer picked, from what this trip's hotel offers. */
  @IsOptional()
  @IsEnum(RoomType)
  roomChoice?: RoomType;

  /** How many private rooms the travellers take, when they are more than one room holds; one by default. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  privateRooms?: number;

  /**
   * The customer leaves this trip's hotel out and books its seat alone. Only where the housing is charged on top of the
   * seat price; a package, or a trip whose price already includes the stay, has no price without it.
   */
  @IsOptional()
  @IsBoolean()
  withoutHousing?: boolean;
}

export class PassengerDto {
  @IsString()
  @Length(2, 100)
  fullName: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  phone?: string;

  /** Optional so an app installed before it was asked still books. */
  @IsOptional()
  @IsEnum(Gender)
  gender?: Gender;

  /** From NATIONALITIES; housing groups and filters travellers by it. Optional for the same reason as gender. */
  @IsOptional()
  @IsIn(NATIONALITIES, { message: 'اختر الجنسية من القائمة' })
  nationality?: string;
}

/** A hotel the customer adds to a transport booking, as the branch counter does: checked in on the outbound's day. */
export class CustomerStayDto {
  @IsString()
  @Length(1, 60)
  hotelId: string;

  @IsEnum(RoomType)
  roomType: RoomType;

  /** Ignored: the server sets the nights (round trip: the days between the two trips; otherwise the trip's own nights). Kept for older apps. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(60)
  nights?: number;

  /** Private rooms for a group larger than one room holds; one by default. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  privateRooms?: number;
}

export class QuoteDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(2)
  @ValidateNested({ each: true })
  @Type(() => BookingLegDto)
  legs: BookingLegDto[];

  @IsOptional()
  @IsString()
  @MaxLength(40)
  couponCode?: string;

  @IsOptional()
  @IsBoolean()
  useWallet?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100000000)
  pointsToRedeem?: number;

  @IsOptional()
  @IsEnum(BookingCategory)
  category?: BookingCategory;

  /** The customer is booking the bus alone: a trip's hotel is left out and not charged. */
  @IsOptional()
  @IsBoolean()
  transportOnly?: boolean;

  /** One trip back, bought alone ("عودة فقط"): recorded as a return, with transportOnly and a single leg. */
  @IsOptional()
  @IsBoolean()
  returnOnly?: boolean;

  /** A package the customer builds: legs are its outbound then its return, and the first leg's roomChoice is the stay's room. */
  @IsOptional()
  @IsString()
  @Length(1, 60)
  customPackageId?: string;

  /**
   * The fixed package being booked, from the packages tab: the first leg is one of its trips and the second its return.
   * Without it, a trip on a package is booked as an ordinary trip at its own price.
   */
  @IsOptional()
  @IsString()
  @Length(1, 60)
  packageId?: string;

  /** The home banner the customer started this booking from; its reward applies when the booking qualifies. */
  @IsOptional()
  @IsString()
  @Length(1, 60)
  bannerId?: string;

  /** A hotel the customer adds to a transport booking (transportOnly): it sits on the first leg, the outbound. */
  @IsOptional()
  @ValidateNested()
  @Type(() => CustomerStayDto)
  stay?: CustomerStayDto;
}

export class CreateBookingDto extends QuoteDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => PassengerDto)
  passengers: PassengerDto[];

  @IsOptional()
  @IsIn(['mada', 'card', 'wallet'])
  paymentMethod?: string;
}

export class HoldSeatsDto {
  @IsString()
  @Length(1, 60)
  tripId: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @Matches(SEAT_NUMBER, { each: true })
  seats: string[];

  @IsOptional()
  @IsEnum(BookingCategory)
  category?: BookingCategory;

  /** Held for this fixed package (its group size); without it, as an ordinary trip. */
  @IsOptional()
  @IsString()
  @Length(1, 60)
  packageId?: string;
}

export class ReleaseHoldDto {
  @IsString()
  @Length(1, 60)
  tripId: string;
}

export class RequestCancellationDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

export class AdminCancelDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  refundAmount?: number;

  /** WALLET (the default) credits the wallet now; ORIGINAL splits it the way an approved cancellation request does. */
  @IsOptional()
  @IsEnum(RefundDestination, { message: 'طريقة الاسترداد غير صحيحة' })
  refundMethod?: RefundDestination;

  @trimmed()
  @IsString()
  @Length(3, 300, { message: 'سبب الإلغاء إلزامي' })
  note: string;
}

export class ReviewCancellationDto {
  @IsBoolean()
  approve: boolean;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  refundAmount?: number;

  @IsOptional()
  @IsEnum(RefundDestination)
  refundDestination?: RefundDestination;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(300)
  note?: string;
}

/** Every admin edit states why, and which version of the booking it was made against. */
class AdminEditDto {
  @trimmed()
  @IsString()
  @Length(3, 300, { message: 'سبب التعديل إلزامي' })
  reason: string;

  @IsDateString()
  expectedUpdatedAt: string;
}

export class UpdatePassengerDto extends AdminEditDto {
  @IsOptional()
  @trimmed()
  @IsString()
  @Length(2, 100)
  fullName?: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(20)
  phone?: string | null;

  @IsOptional()
  @trimmed()
  @Matches(/^[A-Za-z0-9]{0,20}$/, { message: 'رقم الهوية يقبل الأرقام والحروف اللاتينية فقط' })
  nationalId?: string | null;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(300)
  notes?: string | null;

  /** Null clears it. Housing reads it to place people together; the seat section is not re-checked here. */
  @IsOptional()
  @IsEnum(Gender)
  gender?: Gender | null;

  @IsOptional()
  @IsIn(NATIONALITIES, { message: 'اختر الجنسية من القائمة' })
  nationality?: string | null;

  /** Null clears it. */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'صيغة تاريخ الميلاد غير صحيحة' })
  birthDate?: string | null;
}

export class ChangeSeatDto extends AdminEditDto {
  @Matches(SEAT_NUMBER)
  seatNumber: string;
}

export class ChangeBoardingPointDto extends AdminEditDto {
  @IsString()
  @Length(1, 60)
  boardingPointId: string;
}

export class CompensateTicketDto {
  /** Left out, the amount the panel's percentage gives. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'أدخل مبلغًا صحيحًا' })
  @Min(0.01, { message: 'حدد مبلغ التعويض' })
  @Max(1_000_000)
  amount?: number;

  @trimmed()
  @IsString()
  @Length(3, 300, { message: 'اكتب سبب التعويض' })
  note: string;
}

export class BoardingOverrideDto extends AdminEditDto {
  /** The boarding is the passenger's ride back on the reverse, recorded apart from the outbound one. */
  @IsOptional()
  @IsBoolean()
  returning?: boolean;
}

export class AddNoteDto {
  @trimmed()
  @IsString()
  @Length(2, 1000, { message: 'نص الملاحظة مطلوب' })
  text: string;
}

export const QUICK_SEARCH_FIELDS = ['name', 'nationalId', 'phone', 'reference', 'trip'] as const;
export type QuickSearchField = (typeof QUICK_SEARCH_FIELDS)[number];

export class QuickSearchQuery {
  @trimmed()
  @IsString()
  @Length(2, 100, { message: 'اكتب حرفين على الأقل' })
  q: string;

  /** The fields to search in, comma separated; all of them when left out. */
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.split(',').map((field) => field.trim()).filter(Boolean) : value))
  @IsArray()
  @IsIn(QUICK_SEARCH_FIELDS, { each: true })
  fields?: QuickSearchField[];
}

export class AdminBookingsQuery {
  @IsOptional()
  @IsEnum(BookingStatus)
  status?: BookingStatus;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  tripId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  branchId?: string;

  @IsOptional()
  /** PARTIAL: some money collected at a branch, not yet paid in full (the list's «مدفوع جزئيًا»). */
  @IsIn(['PAID', 'PENDING', 'PARTIAL', 'REFUNDED'])
  payment?: 'PAID' | 'PENDING' | 'PARTIAL' | 'REFUNDED';

  @IsOptional()
  @IsIn(['WAITING', 'PARTIAL', 'BOARDED', 'NO_SHOW'])
  boarding?: 'WAITING' | 'PARTIAL' | 'BOARDED' | 'NO_SHOW';

  /** The booking's main type (نقل فقط، نقل مع سكن…), the same as the list's «نوع الحجز» column. */
  @IsOptional()
  @IsEnum(BookingServiceType)
  serviceType?: BookingServiceType;

  /** What the customer bought (حجز رحلة - ذهاب فقط، حجز باقة - ذهاب وعودة مع السكن…), the list's «نوع الحجز» column. */
  @IsOptional()
  @IsEnum(BookingKind)
  kind?: BookingKind;

  @IsOptional()
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/)
  month?: string;

  /**
   * currentMonth: bookings on trips leaving from the 1st of this Riyadh month, the bookings page's default.
   * A YYYY-MM-DD day starts a range of trip departure days (Riyadh), ended by `to` when given. A month, when given, wins.
   */
  @IsOptional()
  @Matches(/^(currentMonth|\d{4}-\d{2}-\d{2})$/)
  from?: string;

  /** «المسؤول عن التحصيل»: only bookings whose collection is assigned to this employee (إسناد التحصيل). */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  collectionAssigneeId?: string;

  /** The last trip departure day included, YYYY-MM-DD (Riyadh). */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to?: string;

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
