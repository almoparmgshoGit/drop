import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, Length, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { MONEY_COLLECTION_METHODS, MoneyCollectionMethod } from '../../common/utils/payment.util';

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));
const blankToUndefined = () => Transform(({ value }) => (typeof value === 'string' && value.trim() === '' ? undefined : value));
const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const DAY_MESSAGE = 'التاريخ بالشكل YYYY-MM-DD';

/** The longest hire one charter takes, and the most buses in it. */
export const MAX_CHARTER_DAYS = 90;
export const MAX_CHARTER_BUSES = 30;
/** The most room lines in one charter, and the most nights a line holds. */
export const MAX_CHARTER_ROOM_LINES = 20;
export const MAX_CHARTER_NIGHTS = 90;

/** The free buses for some days, optionally of one vehicle type, with their rent for a route. */
export class CharterAvailabilityQuery {
  @Matches(DAY, { message: DAY_MESSAGE }) from: string;
  @Matches(DAY, { message: DAY_MESSAGE }) to: string;
  @IsOptional() @blankToUndefined() @IsString() @MaxLength(60) vehicleTypeId?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(100) origin?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(100) destination?: string;
  /** A charter being edited: its own buses are not a clash. */
  @IsOptional() @blankToUndefined() @IsString() @MaxLength(60) exceptCharterId?: string;
}

export class CharterBusDto {
  @IsString() @Length(1, 60) busId: string;
  @IsOptional() @blankToUndefined() @IsString() @MaxLength(60) driverId?: string;
  /** The rent of the way there and the way back; empty takes the bus's settings price (or what it had). */
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(1_000_000) outboundCost?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(1_000_000) returnCost?: number;
  /** Sold to the company for this bus, before VAT. */
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'سعر البيع غير صحيح' }) @Min(0) @Max(1_000_000) salePrice: number;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(300) notes?: string;
}

/**
 * Hotel rooms with the buses: so many units of a type (rooms, or beds when the hotel bills by the bed) for the nights typed.
 * unitCost empty takes the hotel's price for the type (or what the line had); both prices are per unit and night.
 */
export class CharterRoomDto {
  @IsString() @Length(1, 60) hotelId: string;
  @IsIn(['SHARED', 'PRIVATE']) type: 'SHARED' | 'PRIVATE';
  @Type(() => Number) @IsInt({ message: 'العدد غير صحيح' }) @Min(1, { message: 'العدد واحد على الأقل' }) @Max(500) quantity: number;
  @Type(() => Number) @IsInt({ message: 'عدد الليالي غير صحيح' }) @Min(1, { message: 'ليلة واحدة على الأقل' }) @Max(MAX_CHARTER_NIGHTS) nights: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100_000) unitCost?: number;
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'سعر بيع الغرفة غير صحيح' }) @Min(0) @Max(100_000) unitSale: number;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(300) notes?: string;
}

/** A company typed in the charter form rather than picked from the registry: saved to the registry with the charter. */
export class CharterNewCompanyDto {
  @trimmed() @IsString() @Length(2, 150, { message: 'اكتب اسم الشركة' }) name: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(20) phone?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @Matches(/^\d{15}$/, { message: 'الرقم الضريبي 15 رقمًا' }) vatNumber?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(20) crNumber?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(100) contactName?: string;
}

export class CharterPaymentDto {
  @IsIn(MONEY_COLLECTION_METHODS) method: MoneyCollectionMethod;
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'مبلغ الدفعة غير صحيح' }) @Min(0.01) @Max(10_000_000) amount: number;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(80) reference?: string;
}

export class CharterFormDto {
  /** A company of the registry, or newCompany to add one. */
  @IsOptional() @blankToUndefined() @IsString() @MaxLength(60) companyId?: string;
  @IsOptional() @ValidateNested() @Type(() => CharterNewCompanyDto) newCompany?: CharterNewCompanyDto;
  @IsOptional() @blankToUndefined() @IsString() @MaxLength(60) branchId?: string;
  @Matches(DAY, { message: DAY_MESSAGE }) startDate: string;
  @Matches(DAY, { message: DAY_MESSAGE }) endDate: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(100) origin?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(100) destination?: string;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(1000) notes?: string;
  /** Whether VAT is added to the sale; false for a company outside the tax. */
  @IsOptional() @IsBoolean() withVat?: boolean;
  @IsArray()
  @ArrayMinSize(1, { message: 'اختر باصًا واحدًا على الأقل' })
  @ArrayMaxSize(MAX_CHARTER_BUSES)
  @ValidateNested({ each: true })
  @Type(() => CharterBusDto)
  buses: CharterBusDto[];
  /** Hotel rooms asked for with the buses; none when the company wants buses only. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_CHARTER_ROOM_LINES)
  @ValidateNested({ each: true })
  @Type(() => CharterRoomDto)
  rooms?: CharterRoomDto[];
}

export class CreateCharterDto extends CharterFormDto {
  /** Taken at booking: each becomes a receipt voucher (سند قبض) on the charter's invoice. */
  @IsOptional() @IsArray() @ArrayMaxSize(3) @ValidateNested({ each: true }) @Type(() => CharterPaymentDto) payments?: CharterPaymentDto[];
  @IsString() @Length(8, 80) idempotencyKey: string;
}

export class UpdateCharterDto extends CharterFormDto {}

export class CollectCharterDto extends CharterPaymentDto {
  @IsString() @Length(8, 80) idempotencyKey: string;
}

export class CancelCharterDto {
  @trimmed() @IsString() @Length(2, 300, { message: 'اكتب سبب الإلغاء' }) reason: string;
  /** Paid back to the company now; what was paid beyond it is kept as the cancellation fee. */
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(10_000_000) refundAmount: number;
  /** How the refund is paid back; needed when refundAmount is above zero. */
  @IsOptional() @IsIn(MONEY_COLLECTION_METHODS) refundMethod?: MoneyCollectionMethod;
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(80) refundReference?: string;
}

export class ChartersQuery {
  @IsOptional() @blankToUndefined() @trimmed() @IsString() @MaxLength(100) q?: string;
  /** UPCOMING (not started), ACTIVE (running today), ENDED, CANCELLED, or UNPAID (something left to pay). */
  @IsOptional() @IsIn(['UPCOMING', 'ACTIVE', 'ENDED', 'CANCELLED', 'UNPAID']) status?: string;
  @IsOptional() @blankToUndefined() @IsString() @MaxLength(60) companyId?: string;
  @IsOptional() @blankToUndefined() @IsString() @MaxLength(60) branchId?: string;
  @IsOptional() @blankToUndefined() @IsString() @MaxLength(60) cityId?: string;
  @IsOptional() @blankToUndefined() @IsString() @MaxLength(60) busId?: string;
  @IsOptional() @blankToUndefined() @IsString() @MaxLength(60) officeId?: string;
  /** Charters whose days touch from..to. */
  @IsOptional() @Matches(DAY, { message: DAY_MESSAGE }) from?: string;
  @IsOptional() @Matches(DAY, { message: DAY_MESSAGE }) to?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100_000) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(500) pageSize?: number;
}
