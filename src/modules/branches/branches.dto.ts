import { BookingCategory, BookingKind, BookingLeg, CollectionMethod, Gender, IdType, RoomType } from '@prisma/client';
import { MONEY_COLLECTION_METHODS, MoneyCollectionMethod } from '../../common/utils/payment.util';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEmail,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  NotEquals,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { ALL_STORABLE_PERMISSIONS } from '../../common/permissions';
import { CITY_MAX_LENGTH, GENDERS, NATIONALITIES, OTHER_CITY } from '../../common/profile-options';
import { ID_TYPES } from '../../common/utils/identity.util';

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));
/** A seat number, or an empty entry for a passenger the server seats itself (staff only; see BranchBookingsService.assignSeats). */
const SEAT_OR_AUTO = /^(\d{1,3})?$/;
const NATIONAL_ID = /^[A-Za-z0-9]{0,20}$/;
const MAX_AMOUNT = 1_000_000;

export class BranchPerformanceQuery {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(366)
  days?: number;
}

export class AssignEmployeeDto {
  @IsString()
  @IsNotEmpty()
  userId: string;
}

export class SetBranchManagerDto {
  // null leaves the branch without a manager.
  @ValidateIf((dto) => dto.userId !== null)
  @IsString()
  @IsNotEmpty()
  userId: string | null;
}

export class CreateBranchEmployeeDto {
  @trimmed()
  @IsString()
  @Length(2, 100)
  name: string;

  @IsString()
  @IsNotEmpty()
  phone: string;

  @IsOptional()
  @IsEmail({}, { message: 'البريد الإلكتروني غير صحيح' })
  @MaxLength(254)
  email?: string;

  @IsString()
  @IsNotEmpty()
  rankId: string;

  @IsString()
  @Length(10, 200, { message: 'كلمة المرور يجب ألا تقل عن 10 أحرف' })
  password: string;

  // Optional here so the service names the missing one; a new employee cannot be saved without them.
  @IsOptional()
  @IsString()
  @Length(2, 60)
  nationality?: string;

  @IsOptional()
  @IsIn(GENDERS, { message: 'اختر الجنس من القائمة' })
  gender?: Gender;

  @IsOptional()
  @IsIn(ID_TYPES, { message: 'اختر نوع الهوية: هوية وطنية أو إقامة أو جواز سفر' })
  idType?: IdType;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  idNumber?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'صيغة تاريخ إصدار الهوية غير صحيحة' })
  idIssueDate?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'صيغة تاريخ انتهاء الهوية غير صحيحة' })
  idExpiryDate?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'صيغة تاريخ الميلاد غير صحيحة' })
  birthDate?: string;
}

export class UpdateAccessDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  rankId?: string;

  /** Several ranks: the first is the primary rank, the others add their permissions. Replaces rankId when sent. */
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  rankIds?: string[];

  @IsArray()
  @ArrayUnique()
  @IsIn(ALL_STORABLE_PERMISSIONS, { each: true })
  extraPermissions: string[];

  @IsArray()
  @ArrayUnique()
  @IsIn(ALL_STORABLE_PERMISSIONS, { each: true })
  revokedPermissions: string[];
}

export class TripSearchQuery {
  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(80)
  origin?: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(80)
  destination?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date?: string;
}

export class BranchQuery {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  branchId?: string;
}

export class DocumentCodeDto {
  /** What the barcode or the reader gave. Named «code» so the audit log leaves it out. */
  @IsString()
  @Length(5, 2000, { message: 'لم تكتمل القراءة، أعد المسح' })
  code: string;
}

export class CustomerLookupQuery {
  @IsString()
  @Length(9, 20)
  phone: string;
}

export class JourneyLegDto {
  @IsEnum(BookingLeg)
  leg: BookingLeg;

  @IsString()
  @Length(1, 60)
  tripId: string;

  /**
   * One entry per passenger, in passenger order. Counter staff may leave an entry empty ("") and the server assigns a
   * free seat as the booking is saved, so a queue never waits on the seat map. Customers in the app always pick their own.
   */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @Matches(SEAT_OR_AUTO, { each: true, message: 'رقم الكرسي أرقام فقط، أو اتركه فارغًا ليُختار تلقائيًا' })
  seats: string[];

  @IsOptional()
  @IsString()
  @MaxLength(60)
  boardingPointId?: string;

  /** Multi-city route: the destination the passengers leave the bus at; left out is the trip's last one. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  dropOffCity?: string;
}

export class JourneyStayDto {
  @IsString()
  @Length(1, 60)
  hotelId: string;

  @IsEnum(RoomType)
  roomType: RoomType;

  @IsDateString()
  checkIn: string;

  @IsDateString()
  checkOut: string;
}

/** «تعديل السعر»: a new price for the outbound tickets, the return tickets or the stay, each for all travellers together. */
export class PartPricesDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_AMOUNT)
  outbound?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_AMOUNT)
  return?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_AMOUNT)
  stay?: number;
}

/** Everything the price depends on; the screen sends this and shows what comes back. */
export class JourneyQuoteDto {
  @IsEnum(BookingKind)
  kind: BookingKind;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(2)
  @ValidateNested({ each: true })
  @Type(() => JourneyLegDto)
  legs: JourneyLegDto[];

  @IsOptional()
  @ValidateNested()
  @Type(() => JourneyStayDto)
  stay?: JourneyStayDto;

  /** The whole booking after any change by the employee. Leave it out to charge the listed price. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01, { message: 'السعر النهائي يجب أن يكون أكبر من صفر' })
  @Max(MAX_AMOUNT)
  finalTotal?: number;

  /** Or new prices for its parts, instead of one total; a part left out keeps its listed price. */
  @IsOptional()
  @ValidateNested()
  @Type(() => PartPricesDto)
  partPrices?: PartPricesDto;

  /** Required with a price that differs from the listed one, and kept on the booking with the employee's name. */
  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(300, { message: 'سبب تعديل السعر 300 حرف على الأكثر' })
  priceReason?: string;

  /** Whether the customer joins the trip's sightseeing visits. Left out, a trip that offers visits includes them. */
  @IsOptional()
  @IsBoolean()
  withVisits?: boolean;

  /**
   * The fixed package being sold, from the counter's fixed packages: the outbound is one of its trips. Without it, a trip on
   * a package is sold as an ordinary trip at its own price.
   */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  packageId?: string;

  /**
   * Sent by the bookings register: a round trip there comes back only on the outbound's linked return trip.
   * The package booking screen leaves it out and may pair any trip back.
   */
  @IsOptional()
  @IsBoolean()
  pairedReturn?: boolean;

  /**
   * Who the seats are for: a family (the default) never sits in the singles section and singles sit only inside it, the
   * same company rule the app keeps. Seats left for the server are chosen inside the right section. A family with a stay
   * is given a private room, so the quote takes it too.
   */
  @IsOptional()
  @IsEnum(BookingCategory, { message: 'فئة الحجز عائلات أو أفراد' })
  category?: BookingCategory;
}

export class CustomerDto {
  @trimmed()
  @IsString()
  @Length(2, 100, { message: 'اسم الراكب بين حرفين و100 حرف' })
  name: string;

  @IsString()
  @Length(9, 20, { message: 'رقم الجوال مطلوب' })
  phone: string;

  // The counter asks for the name, phone, gender, nationality and ID number; the rest stays for the app's own profile.
  @IsIn(NATIONALITIES, { message: 'اختر جنسية العميل من القائمة' })
  nationality: string;

  /** No longer asked at the counter; an older screen may still send it. */
  @IsOptional()
  @trimmed()
  @IsString({ message: 'اختر مدينة العميل' })
  @Length(2, CITY_MAX_LENGTH, { message: 'اختر مدينة العميل أو اكتب اسمها' })
  @NotEquals(OTHER_CITY, { message: 'اكتب اسم مدينة العميل' })
  city?: string;

  @IsIn(GENDERS, { message: 'حدد جنس العميل' })
  gender: Gender;

  /** No longer asked at the counter; an older screen may still send it. */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'أدخل تاريخ ميلاد العميل' })
  birthDate?: string;

  /** Left out, it is read from the number: 10 digits from 1 a national ID, from 2 an iqama, anything else a passport. */
  @IsOptional()
  @IsIn(ID_TYPES, { message: 'اختر نوع هوية العميل: هوية وطنية أو إقامة أو جواز سفر' })
  idType?: IdType;

  @trimmed()
  @IsString()
  @Length(5, 30, { message: 'أدخل رقم هوية العميل' })
  idNumber: string;
}

export class JourneyPassengerDto {
  @trimmed()
  @IsString()
  @Length(2, 100, { message: 'اسم الراكب بين حرفين و100 حرف' })
  fullName: string;

  @IsOptional()
  @trimmed()
  @Matches(NATIONAL_ID, { message: 'رقم الهوية يقبل الأرقام والحروف اللاتينية فقط' })
  nationalId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  phone?: string;

  @IsOptional()
  @IsEnum(Gender)
  gender?: Gender;

  @IsOptional()
  @IsIn(NATIONALITIES, { message: 'اختر الجنسية من القائمة' })
  nationality?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'صيغة تاريخ الميلاد غير صحيحة' })
  birthDate?: string;
}

export class JourneyPaymentDto {
  @IsIn(MONEY_COLLECTION_METHODS)
  method: MoneyCollectionMethod;

  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'مبلغ الدفعة غير صحيح' })
  @Min(0.01)
  @Max(MAX_AMOUNT)
  amount: number;

  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(80)
  reference?: string;
}

export class CreateJourneyDto extends JourneyQuoteDto {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  branchId?: string;

  @ValidateNested()
  @Type(() => CustomerDto)
  customer: CustomerDto;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => JourneyPassengerDto)
  passengers: JourneyPassengerDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(3)
  @ValidateNested({ each: true })
  @Type(() => JourneyPaymentDto)
  payments?: JourneyPaymentDto[];

  /** Taken from the customer's wallet balance, beside the payments above. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'مبلغ المحفظة غير صحيح' })
  @Min(0)
  @Max(MAX_AMOUNT)
  walletAmount?: number;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  idempotencyKey?: string;

  /** The code of the marketer who brought the customer (e.g. DRB-NAS); checked against the active marketers. */
  @IsOptional()
  @IsString()
  @MaxLength(30)
  marketerCode?: string;

  /** The marketing company's employee who brought the customer, picked after the code. */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  marketerEmployeeId?: string;

  /** A marketer's seat hold being completed: its held seats become bookable by this counter. */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  marketerHoldId?: string;
}

/** An existing booking replaced by its edited version: the whole counter form again, with why and where any extra money goes. */
export class RebookDto extends CreateJourneyDto {
  @trimmed()
  @IsString()
  @IsNotEmpty({ message: 'اكتب سبب تعديل الحجز' })
  @MaxLength(300, { message: 'سبب التعديل 300 حرف على الأكثر' })
  reason: string;

  /**
   * Sent by older screens when the edited booking costs less than was paid: CASH hands the difference back now from the
   * employee's box. Otherwise it is held for the customer («معلّق للعميل») until someone chooses; WALLET no longer credits the wallet.
   */
  @IsOptional()
  @IsIn(['WALLET', 'CASH'])
  excess?: 'WALLET' | 'CASH';
}

export class SeatMapQuery {
  /** The booking being edited: its own seats show as free, since the edit gives them back. */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  freeFor?: string;
}
