import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';

const trimmed = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class OpsDayQuery {
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'التاريخ بالشكل YYYY-MM-DD' })
  date?: string;
}

export const OPS_COMMANDS = [
  'START_BOARDING',
  'DEPART',
  'AT_POINT',
  'ARRIVE',
  'EMERGENCY',
  'RESUME',
  'DELAY',
  'REST_STOP',
  'CHANGE_STOP',
  'CALL_DRIVER',
  'CALL_SUPERVISOR',
  'CREW_MESSAGE',
] as const;
export type OpsCommand = (typeof OPS_COMMANDS)[number];

export class OpsCommandDto {
  @IsIn(OPS_COMMANDS)
  kind: OpsCommand;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  boardingPointId?: string;

  /** REST_STOP: its length; DELAY: minutes to move the departure by. */
  @IsOptional()
  @IsInt()
  @Min(-7 * 24 * 60)
  @Max(7 * 24 * 60)
  minutes?: number;

  /** REST_STOP: the station; CHANGE_STOP: the new stop. */
  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @MaxLength(150)
  place?: string;

  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @MaxLength(500)
  @Matches(/^https?:\/\//, { message: 'رابط الموقع يبدأ بـ https://' })
  mapUrl?: string;

  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @MaxLength(500)
  note?: string;

  @IsOptional()
  @IsBoolean()
  notifyPassengers?: boolean;
}

class OpsChannels {
  @IsOptional()
  @IsBoolean()
  app?: boolean;

  @IsOptional()
  @IsBoolean()
  whatsapp?: boolean;

  @IsOptional()
  @IsBoolean()
  sms?: boolean;
}

export class OpsNotifyDto {
  @IsIn(['all', 'up', 'down', 'crew'])
  target: 'all' | 'up' | 'down' | 'crew';

  @Transform(trimmed)
  @IsString()
  @MinLength(3, { message: 'اكتب نص الإشعار' })
  @MaxLength(600)
  message: string;

  @ValidateNested()
  @Type(() => OpsChannels)
  channels: OpsChannels;

  /** Only the riders of this gathering point. */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  boardingPointId?: string;
}

export class OpsCollectDto {
  @IsString()
  @MaxLength(60)
  bookingId: string;

  @IsIn(['CASH', 'NETWORK'])
  method: 'CASH' | 'NETWORK';

  /**
   * Who takes the money: the trip's supervisor (or driver) as custody (CREW, the default), or the employee pressing the
   * button (ME), whose cash goes straight into their own open cashier box like any branch collection.
   */
  @IsOptional()
  @IsIn(['CREW', 'ME'])
  to?: 'CREW' | 'ME';

  /** Leave out to collect everything still owed. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount?: number;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  idempotencyKey?: string;
}

export class OpsPointDto {
  /** An existing point of the trip keeps its id, so bookings and the crew's place stay linked to it. */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  id?: string;

  @Transform(trimmed)
  @IsString()
  @MinLength(1, { message: 'اكتب اسم نقطة التجمع' })
  @MaxLength(150)
  name: string;

  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'وقت الصعود بالشكل HH:MM' })
  time: string;

  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @MaxLength(300)
  address?: string;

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

  /** The city the point is in; the trip's own origin is stored as no area. */
  @Transform(trimmed)
  @IsString()
  @MinLength(1, { message: 'حدد مدينة نقطة التجمع' })
  @MaxLength(100)
  city: string;
}

export class OpsPointsDto {
  @ValidateNested({ each: true })
  @Type(() => OpsPointDto)
  points: OpsPointDto[];

  /** Where the riders of a removed point go: another point's id or name, or null to leave them without a point. */
  @IsOptional()
  reassign?: Record<string, string | null>;
}

export class OpsMovePointDto {
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  bookingIds: string[];

  @IsString()
  @MaxLength(60)
  boardingPointId: string;
}

export class OpsPointsNotifyDto {
  /** Leave out to send every rider their own point. */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  boardingPointId?: string;

  @ValidateNested()
  @Type(() => OpsChannels)
  channels: OpsChannels;
}
