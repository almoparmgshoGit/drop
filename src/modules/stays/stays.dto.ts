import { Transform, Type } from 'class-transformer';
import { MONEY_COLLECTION_METHODS, MoneyCollectionMethod } from '../../common/utils/payment.util';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsEnum, IsIn, IsInt, IsNumber, IsOptional, IsString, Length, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { BookingSource, CollectionMethod, RoomType, StayBookingStatus } from '@prisma/client';
import { CustomerDto, JourneyPassengerDto } from '../branches/branches.dto';

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));
const DATE_ONLY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const DATE_MESSAGE = 'التاريخ بالشكل YYYY-MM-DD';

export const MAX_STAY_NIGHTS = 60;
export const MAX_STAY_GUESTS = 20;

/** What the customer searches with; without dates and guests the hotels are listed without a total. */
export class StayHotelsQuery {
  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(100)
  city?: string;

  @IsOptional()
  @Matches(DATE_ONLY, { message: DATE_MESSAGE })
  checkIn?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_STAY_NIGHTS)
  nights?: number;

  @IsOptional()
  @IsEnum(RoomType)
  roomChoice?: RoomType;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_STAY_GUESTS)
  guests?: number;
}

export class StayQuoteDto {
  @IsString()
  @Length(1, 60)
  hotelId: string;

  @Matches(DATE_ONLY, { message: DATE_MESSAGE })
  checkIn: string;

  @IsInt()
  @Min(1)
  @Max(MAX_STAY_NIGHTS, { message: `عدد الليالي من 1 إلى ${MAX_STAY_NIGHTS}` })
  nights: number;

  /** A stay is always a private room; an older app may still send its choice, which is ignored. */
  @IsOptional()
  @IsEnum(RoomType)
  roomChoice?: RoomType;

  @IsInt()
  @Min(1)
  @Max(MAX_STAY_GUESTS, { message: `عدد النزلاء من 1 إلى ${MAX_STAY_GUESTS}` })
  guests: number;

  @IsOptional()
  @IsBoolean()
  useWallet?: boolean;
}

export class CreateStayDto extends StayQuoteDto {
  @IsIn(['mada', 'card', 'wallet'])
  paymentMethod: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_STAY_GUESTS)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  guestNames?: string[];
}

export class RequestStayCancelDto {
  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

export class RateStayDto {
  @IsInt()
  @Min(1)
  @Max(5)
  rating: number;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(1000)
  comment?: string;
}

export class AdminStaysQuery {
  @IsOptional()
  @IsEnum(StayBookingStatus)
  status?: StayBookingStatus;

  @IsOptional()
  @IsEnum(BookingSource)
  source?: BookingSource;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  branchId?: string;

  /** One city's branches (checked against the employee's cities). */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  cityId?: string;

  /** Only stays with money still owed on them. */
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true' || value === '1')
  @IsBoolean()
  unpaid?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  hotelId?: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(100)
  city?: string;

  /** Check-in days YYYY-MM-DD, both included. */
  @IsOptional()
  @Matches(DATE_ONLY, { message: DATE_MESSAGE })
  from?: string;

  @IsOptional()
  @Matches(DATE_ONLY, { message: DATE_MESSAGE })
  to?: string;

  /** The reference, or the customer's name or phone. */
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

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  pageSize?: number;
}

export class AdminCancelStayDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  refundAmount: number;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class RejectStayCancelDto {
  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class UpdateHotelRatingDto {
  @IsBoolean()
  isHidden: boolean;
}

/** What a branch employee prices before booking: the hotel, the dates and how many guests; the rooms follow the hotel's capacity. */
export class BranchStayQuoteDto {
  @IsString()
  @Length(1, 60)
  hotelId: string;

  @Matches(DATE_ONLY, { message: DATE_MESSAGE })
  checkIn: string;

  @Matches(DATE_ONLY, { message: DATE_MESSAGE })
  checkOut: string;

  @IsInt()
  @Min(1)
  @Max(MAX_STAY_GUESTS, { message: `عدد النزلاء من 1 إلى ${MAX_STAY_GUESTS}` })
  guests: number;
}

export class StayPaymentDto {
  @IsIn(MONEY_COLLECTION_METHODS)
  method: MoneyCollectionMethod;

  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'مبلغ الدفعة غير صحيح' })
  @Min(0.01)
  @Max(1_000_000)
  amount: number;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(80)
  reference?: string;
}

export class CreateBranchStayDto extends BranchStayQuoteDto {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  branchId?: string;

  @ValidateNested()
  @Type(() => CustomerDto)
  customer: CustomerDto;

  /** Every guest, the customer first; as many as guests. */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_STAY_GUESTS)
  @ValidateNested({ each: true })
  @Type(() => JourneyPassengerDto)
  guestList: JourneyPassengerDto[];

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(3)
  @ValidateNested({ each: true })
  @Type(() => StayPaymentDto)
  payments?: StayPaymentDto[];

  /** Taken from the customer's wallet balance, beside the payments above. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'مبلغ المحفظة غير صحيح' })
  @Min(0)
  @Max(1_000_000)
  walletAmount?: number;

  /** The first night is an early check-in. Between the company and the hotel only: it adds to the hotel's cost, never to the customer's price. */
  @IsOptional()
  @IsBoolean()
  earlyCheckIn?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  idempotencyKey?: string;
}

export class StayEarlyCheckInDto {
  @IsBoolean()
  earlyCheckIn: boolean;
}

export class CollectStayDto extends StayPaymentDto {
  /** The branch whose drawer takes cash; the stay's own branch when left out. */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  branchId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  idempotencyKey?: string;
}

/** The pictures come as files (images); the text is the message sent after them, or the caption when there is one picture. */
export class SendStayWhatsappDto {
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  text?: string;
}
