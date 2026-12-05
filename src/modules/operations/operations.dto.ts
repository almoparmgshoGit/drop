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
}

export class OpsCollectDto {
  @IsString()
  @MaxLength(60)
  bookingId: string;

  @IsIn(['CASH', 'NETWORK'])
  method: 'CASH' | 'NETWORK';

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
