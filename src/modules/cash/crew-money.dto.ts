import { Transform } from 'class-transformer';
import { IsIn, IsNumber, IsOptional, IsString, Length, Max, MaxLength, Min } from 'class-validator';

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

/** A booking's balance the crew took on the bus: cash joins their custody, card (شبكة) does not. */
export class CrewCollectDto {
  @IsString()
  @MaxLength(60)
  bookingId: string;

  @IsIn(['CASH', 'NETWORK'])
  method: 'CASH' | 'NETWORK';

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(100_000)
  amount: number;

  /** The phone's own id for this submit, so a retry on a weak connection never collects twice. */
  @IsString()
  @Length(8, 80)
  idempotencyKey: string;
}

/** Other income besides the tickets (تسجيل إيراد). */
export class CrewIncomeDto {
  @IsIn(['EXTRA_LUGGAGE', 'OTHER'])
  type: 'EXTRA_LUGGAGE' | 'OTHER';

  @IsIn(['CASH', 'NETWORK'])
  method: 'CASH' | 'NETWORK';

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(100_000)
  amount: number;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  bookingId?: string;

  /** The passenger picked from the manifest, when the booking has several. */
  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(120)
  passengerName?: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(300)
  note?: string;

  @IsString()
  @Length(8, 80)
  idempotencyKey: string;
}

export class VoidTripIncomeDto {
  @trimmed()
  @IsString()
  @Length(3, 300, { message: 'اكتب سبب الإلغاء' })
  reason: string;
}
