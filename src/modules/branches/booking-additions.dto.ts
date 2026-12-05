import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsDateString, IsInt, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { JourneyPassengerDto, JourneyPaymentDto } from './branches.dto';

const MAX_ADDED = 20;
const MAX_AMOUNT = 1_000_000;

/** The seats picked for the added travellers on one trip of the booking, in the travellers' order; an empty entry leaves one without a seat. */
export class AddedLegSeatsDto {
  @IsString()
  @MaxLength(60)
  bookingId: string;

  @IsArray()
  @ArrayMaxSize(MAX_ADDED)
  @Matches(/^(\d{1,3})?$/, { each: true, message: 'رقم المقعد غير صحيح' })
  seats: string[];
}

export class AddPassengersQuoteDto {
  @IsInt()
  @Min(1)
  @Max(MAX_ADDED, { message: `أضف ${MAX_ADDED} مسافرًا على الأكثر في المرة الواحدة` })
  count: number;

  /** The whole price of the added travellers after any change by the employee. Leave it out to charge the listed price. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_AMOUNT)
  finalTotal?: number;
}

export class AddPassengersDto {
  /** When the employee opened the booking, so an edit made since is not overwritten. */
  @IsDateString()
  expectedUpdatedAt: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_ADDED, { message: `أضف ${MAX_ADDED} مسافرًا على الأكثر في المرة الواحدة` })
  @ValidateNested({ each: true })
  @Type(() => JourneyPassengerDto)
  passengers: JourneyPassengerDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(2)
  @ValidateNested({ each: true })
  @Type(() => AddedLegSeatsDto)
  seats?: AddedLegSeatsDto[];

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_AMOUNT)
  finalTotal?: number;

  @IsOptional()
  @IsString()
  @MaxLength(300, { message: 'سبب تعديل السعر 300 حرف على الأكثر' })
  priceReason?: string;

  /** Taken now; whatever they leave stays due on the booking. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(3)
  @ValidateNested({ each: true })
  @Type(() => JourneyPaymentDto)
  payments?: JourneyPaymentDto[];

  /** The branch whose box takes cash, and that a booking made for the travellers past the limit is sold from. */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  branchId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}
