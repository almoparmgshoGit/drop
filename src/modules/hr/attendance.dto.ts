import { AttendanceLocationState } from '@prisma/client';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsEnum, IsIn, IsInt, IsISO8601, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateIf } from 'class-validator';

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAY_MESSAGE = { message: 'التاريخ بالشكل 2026-11-30' };
const MONTH_MESSAGE = { message: 'الشهر بالشكل 2026-11' };
const TIME_MESSAGE = { message: 'الوقت بالشكل 08:30' };

/** What the phone sends at a check-in or out. The position is optional: a refused or failed fix still records the time. */
export class AttendancePunchDto {
  @IsOptional() @IsNumber() @Min(-90) @Max(90) lat?: number;
  @IsOptional() @IsNumber() @Min(-180) @Max(180) lng?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100_000) accuracy?: number;
  @IsOptional() @IsEnum(AttendanceLocationState) location?: AttendanceLocationState;
  @IsOptional() @trimmed() @IsString() @MaxLength(120) device?: string;
}

export class AttendanceMonthQuery {
  @IsOptional() @Matches(MONTH, MONTH_MESSAGE) month?: string;
}

export class AttendanceBoardQuery {
  @IsOptional() @Matches(DAY, DAY_MESSAGE) day?: string;
  @IsOptional() @IsString() @MaxLength(64) branchId?: string;
  @IsOptional() @trimmed() @IsString() @MaxLength(60) search?: string;
}

export class AttendanceSummaryQuery {
  @IsOptional() @Matches(MONTH, MONTH_MESSAGE) month?: string;
  @IsOptional() @IsString() @MaxLength(64) branchId?: string;
}

/** HR's hand correction of one day. A time left out stays as it is; null clears it. */
export class AttendanceCorrectionDto {
  @IsOptional() @ValidateIf((_, value) => value !== null) @IsISO8601() checkInAt?: string | null;
  @IsOptional() @ValidateIf((_, value) => value !== null) @IsISO8601() checkOutAt?: string | null;
  @IsOptional() @IsBoolean() excused?: boolean;
  @IsOptional() @trimmed() @IsString() @MaxLength(300) note?: string | null;
  @trimmed() @IsString() @MinLength(3, { message: 'اكتب سبب التصحيح' }) @MaxLength(500) reason!: string;
}

export class ShiftDto {
  @trimmed() @IsString() @MinLength(1, { message: 'اكتب اسم الوردية' }) @MaxLength(60) name!: string;
  @Matches(TIME, TIME_MESSAGE) start!: string;
  @Matches(TIME, TIME_MESSAGE) end!: string;
  @IsArray() @ArrayMinSize(1, { message: 'اختر يوم عمل واحدًا على الأقل' }) @ArrayMaxSize(7) @IsInt({ each: true }) @IsIn([0, 1, 2, 3, 4, 5, 6], { each: true }) workDays!: number[];
  @IsOptional() @IsInt() @Min(0) @Max(240) graceMinutes?: number;
  @IsOptional() @IsInt() @Min(0) @Max(240) earlyLeaveGraceMinutes?: number;
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsOptional() @trimmed() @IsString() @MaxLength(300) note?: string | null;
}

export class ShiftAssignDto {
  @IsArray() @ArrayMinSize(1, { message: 'اختر موظفًا واحدًا على الأقل' }) @ArrayMaxSize(300) @IsString({ each: true }) @MaxLength(64, { each: true }) userIds!: string[];
  /** Null ends shift work from that date. */
  @ValidateIf((_, value) => value !== null) @IsString() @MaxLength(64) shiftId!: string | null;
  @Matches(DAY, DAY_MESSAGE) effectiveFrom!: string;
  @IsOptional() @trimmed() @IsString() @MaxLength(300) note?: string;
}
