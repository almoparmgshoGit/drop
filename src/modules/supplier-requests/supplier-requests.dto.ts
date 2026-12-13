import { SupplierRequestKind, SupplierRequestStatus } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsEnum, IsIn, IsInt, IsNumber, IsOptional, IsString, Length, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';

const blankToUndefined = () => Transform(({ value }) => (value === '' || value === null ? undefined : value));
const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

export const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Who the request or quotation is addressed to, as printed under «مقدَّم إلى». */
export class RequestPartyDto {
  @trimmed() @IsString() @Length(2, 150, { message: 'اكتب اسم المورد أو العميل' }) name: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(100) attn?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(30) mobile?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(60) city?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(20) vatNumber?: string;
}

/**
 * One line of any kind; the service keeps the fields of the request's kind:
 * - bus charter: date, service, route, tripCode, busType, qty, reportTime;
 * - room booking: roomType, detail, guests, rooms, checkIn, checkOut, early, earlyTime;
 * - quotation: description, detail, quantity, unitLabel, unitPrice.
 */
export class RequestLineDto {
  /** Quotations: تأجير باص، سكن فندق، or any other service. */
  @IsOptional() @IsIn(['BUS', 'HOTEL', 'OTHER']) type?: 'BUS' | 'HOTEL' | 'OTHER';
  /** Quotation bus lines: how many buses, for how many days from date. */
  @IsOptional() @IsInt() @Min(1) @Max(100) busCount?: number;
  @IsOptional() @IsInt() @Min(1) @Max(60) days?: number;
  /** Quotation hotel lines: the hotel from the register, or its name typed by hand. */
  @IsOptional() @blankToUndefined() @IsString() @MaxLength(60) hotelId?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(150) hotelName?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(60) city?: string;
  @IsOptional() @blankToUndefined() @Matches(DAY, { message: 'تاريخ البند غير صحيح' }) date?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(60) service?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(200) route?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(40) tripCode?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(60) busType?: string;
  @IsOptional() @IsInt() @Min(1) @Max(100) qty?: number;
  @IsOptional() @blankToUndefined() @Matches(TIME, { message: 'وقت الحضور غير صحيح' }) reportTime?: string;

  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(60) roomType?: string;
  @IsOptional() @IsInt() @Min(1) @Max(20) guests?: number;
  @IsOptional() @IsInt() @Min(1) @Max(1000) rooms?: number;
  @IsOptional() @blankToUndefined() @Matches(DAY, { message: 'تاريخ الدخول غير صحيح' }) checkIn?: string;
  @IsOptional() @blankToUndefined() @Matches(DAY, { message: 'تاريخ الخروج غير صحيح' }) checkOut?: string;
  @IsOptional() @IsBoolean() early?: boolean;
  @IsOptional() @blankToUndefined() @Matches(TIME, { message: 'وقت الدخول المبكر غير صحيح' }) earlyTime?: string;

  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(200) description?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(200) detail?: string;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(100_000) quantity?: number;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(60) unitLabel?: string;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(9_999_999) unitPrice?: number;
}

export class SupplierRequestDto {
  @IsEnum(SupplierRequestKind, { message: 'نوع الطلب غير صحيح' }) kind: SupplierRequestKind;
  @Matches(DAY, { message: 'التاريخ غير صحيح' }) date: string;
  @IsOptional() @blankToUndefined() @Matches(DAY, { message: 'تاريخ الرد غير صحيح' }) replyBy?: string;
  /** Quotations: موعد الخدمة. */
  @IsOptional() @blankToUndefined() @Matches(DAY, { message: 'تاريخ بداية الخدمة غير صحيح' }) serviceFrom?: string;
  @IsOptional() @blankToUndefined() @Matches(DAY, { message: 'تاريخ نهاية الخدمة غير صحيح' }) serviceTo?: string;
  /** Empty: the head office (الإدارة العامة). */
  @IsOptional() @blankToUndefined() @IsString() @Length(1, 60) branchId?: string;
  @IsOptional() @blankToUndefined() @IsString() @Length(1, 60) tripId?: string;
  /** The hotel, bus office or company chosen; empty for a name typed by hand. */
  @IsOptional() @blankToUndefined() @IsString() @Length(1, 60) partyId?: string;
  @ValidateNested() @Type(() => RequestPartyDto) party: RequestPartyDto;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(100) contactName?: string;
  @IsArray() @ArrayMinSize(1, { message: 'أضف بندًا واحدًا على الأقل' }) @ArrayMaxSize(60) @ValidateNested({ each: true }) @Type(() => RequestLineDto) lines: RequestLineDto[];
  @IsArray() @ArrayMaxSize(12) @IsString({ each: true }) @MaxLength(250, { each: true }) terms: string[];
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(1000) notes?: string;
  /** Quotations: whether VAT is added to the lines. */
  @IsOptional() @IsBoolean() withVat?: boolean;
  /** Keep it as a draft instead of issuing it. */
  @IsOptional() @IsBoolean() draft?: boolean;
  @IsString() @Length(8, 80) idempotencyKey: string;
}

export class ConfirmDetailDto {
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(30) plate?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(100) driver?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(30) phone?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(60) type?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(500) numbers?: string;
}

/** The supplier's confirmation (or the client's acceptance of a quotation). */
export class ConfirmRequestDto {
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(60) confirmationNo?: string;
  @IsOptional() @IsInt() @Min(0) @Max(10_000) confirmedQty?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(9_999_999) confirmedRate?: number;
  @IsOptional() @IsArray() @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => ConfirmDetailDto) details?: ConfirmDetailDto[];
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(1000) note?: string;
}

export class RequestReasonDto {
  @trimmed() @IsString() @Length(3, 300, { message: 'اكتب السبب (3 أحرف على الأقل)' }) reason: string;
}

export class RequestsQuery {
  @IsOptional() @IsEnum(SupplierRequestKind) kind?: SupplierRequestKind;
  @IsOptional() @IsIn([...Object.values(SupplierRequestStatus), 'EXPIRED']) status?: string;
  @IsOptional() @Matches(DAY) from?: string;
  @IsOptional() @Matches(DAY) to?: string;
  @IsOptional() @trimmed() @IsString() @MaxLength(80) q?: string;
  /** One city's branches only (checked against the employee's cities). */
  @IsOptional() @IsString() @MaxLength(64) cityId?: string;
}

export class NextRequestCodeQuery {
  @IsEnum(SupplierRequestKind) kind: SupplierRequestKind;
  @Matches(DAY) date: string;
}

/** «جلب من الرحلات»: the trips of a period (bus charter) or one trip's rooms at a hotel (room booking). */
export class TripLinesQuery {
  @IsIn(['BUS_CHARTER', 'ROOM_BOOKING']) kind: 'BUS_CHARTER' | 'ROOM_BOOKING';
  @IsOptional() @Matches(DAY) from?: string;
  @IsOptional() @Matches(DAY) to?: string;
  /** A bus office: only the trips on its buses. A hotel: its rooms on the trip. */
  @IsOptional() @IsString() @MaxLength(60) partyId?: string;
  @IsOptional() @IsString() @MaxLength(60) tripId?: string;
}

/** Make the bus and hotel requests from an accepted quotation's lines. */
export class GenerateRequestsDto {
  /** The bus office the bus lines go to; empty: a name typed by hand. */
  @IsOptional() @blankToUndefined() @IsString() @MaxLength(60) busOfficeId?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(150) busOfficeName?: string;
}
