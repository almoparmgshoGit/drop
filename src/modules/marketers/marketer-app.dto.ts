import { BookingCategory } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

/** A chat message in «تواصل»: text only (the seat-hold cards are made by the branch's own action). */
export class MarketerChatMessageDto {
  @trimmed() @IsString() @MinLength(1, { message: 'اكتب الرسالة' }) @MaxLength(1000) body: string;
  @IsOptional() @IsString() @MaxLength(60) clientId?: string;
}

/** The branch writing to one of the marketers it follows up; employeeId picks a company employee's own thread. */
export class StaffMarketerChatMessageDto extends MarketerChatMessageDto {
  @IsOptional() @IsString() @MaxLength(60) employeeId?: string;
}

export class MarketerThreadQuery {
  @IsOptional() @IsString() @MaxLength(60) employeeId?: string;
}

/** «حجز مؤقت مخصص للمسوّق»: the follow-up branch holds seats in the marketer's name for 15 minutes. */
export class OfferHoldDto {
  @IsOptional() @IsString() @MaxLength(60) employeeId?: string;
  @IsString() @MaxLength(60) tripId: string;
  @Type(() => Number) @IsInt() @Min(1) @Max(20) seatCount: number;
  @IsOptional() @IsIn(['FAMILY', 'SINGLES']) category?: BookingCategory;
  @IsOptional() @trimmed() @IsString() @MaxLength(100) customerName?: string;
  @IsOptional() @trimmed() @IsString() @MaxLength(20) customerPhone?: string;
  @IsOptional() @trimmed() @IsString() @MaxLength(300) note?: string;
}

export class WithdrawalRequestDto {
  @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(1) @Max(10_000_000) amount: number;
  @IsOptional() @trimmed() @IsString() @MaxLength(300) note?: string;
}

export class WithdrawalPayDto {
  /** The bank transfer's reference, kept on the payout. */
  @IsOptional() @trimmed() @IsString() @MaxLength(100) reference?: string;
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'تاريخ الصرف غير صحيح' }) paidOn: string;
}

export class WithdrawalListQuery {
  @IsOptional() @IsIn(['PENDING', 'PAID', 'REJECTED', 'CANCELLED', 'ALL']) status?: string;
}

/** The website tells the server a customer arrived through a marketer's link. */
export class LinkVisitDto {
  @IsOptional() @IsString() @MaxLength(40) source?: string;
}

export class MarketerRefDto {
  @trimmed() @IsString() @MinLength(2) @MaxLength(30) code: string;
}
