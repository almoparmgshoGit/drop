import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, Length, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));
const blankToUndefined = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() || undefined : value));

// ─── Booking edit requests ───

export class CreateBookingEditRequestDto {
  @IsString()
  @Length(1, 60, { message: 'اختر الموعد الجديد' })
  newTripId: string;

  @IsArray()
  @ArrayMinSize(1, { message: 'اختر المقاعد' })
  @ArrayMaxSize(60)
  @IsString({ each: true })
  @Length(1, 10, { each: true })
  seats: string[];

  @IsOptional()
  @blankToUndefined()
  @IsString()
  @MaxLength(500, { message: 'الملاحظة 500 حرف على الأكثر' })
  note?: string;
}

export const EDIT_REQUEST_STATUSES = ['PENDING', 'DONE', 'REJECTED'] as const;

export class ListEditRequestsQuery {
  /** Left out: every status. */
  @IsOptional()
  @IsIn(EDIT_REQUEST_STATUSES)
  status?: (typeof EDIT_REQUEST_STATUSES)[number];

  /** The booking reference, the customer's name or phone. */
  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(60)
  q?: string;
}

export class ResolveEditRequestDto {
  @IsIn(['DONE', 'REJECTED'], { message: 'اختر نتيجة الطلب' })
  status: 'DONE' | 'REJECTED';

  /** Shown to the customer with the notification. */
  @IsOptional()
  @blankToUndefined()
  @IsString()
  @MaxLength(500, { message: 'الملاحظة 500 حرف على الأكثر' })
  staffNote?: string;
}

// ─── FAQ ───

export class SaveFaqItemDto {
  @trimmed()
  @IsString()
  @Length(1, 80, { message: 'اكتب التصنيف (80 حرفًا على الأكثر)' })
  category: string;

  @trimmed()
  @IsString()
  @Length(3, 300, { message: 'اكتب السؤال (300 حرف على الأكثر)' })
  question: string;

  @trimmed()
  @IsString()
  @Length(1, 5000, { message: 'اكتب الإجابة (5000 حرف على الأكثر)' })
  answer: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100000)
  sortOrder?: number;

  @IsOptional()
  @IsBoolean()
  isPublished?: boolean;
}

export class UpdateFaqItemDto {
  @IsOptional()
  @trimmed()
  @IsString()
  @Length(1, 80, { message: 'اكتب التصنيف (80 حرفًا على الأكثر)' })
  category?: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @Length(3, 300, { message: 'اكتب السؤال (300 حرف على الأكثر)' })
  question?: string;

  @IsOptional()
  @trimmed()
  @IsString()
  @Length(1, 5000, { message: 'اكتب الإجابة (5000 حرف على الأكثر)' })
  answer?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100000)
  sortOrder?: number;

  @IsOptional()
  @IsBoolean()
  isPublished?: boolean;
}

class FaqOrderItemDto {
  @IsString()
  @Length(1, 60)
  id: string;

  @IsInt()
  @Min(0)
  @Max(100000)
  sortOrder: number;
}

export class ReorderFaqDto {
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => FaqOrderItemDto)
  items: FaqOrderItemDto[];
}

// ─── Contact form ───

export class CreateContactMessageDto {
  @trimmed()
  @IsString()
  @Length(2, 100, { message: 'اكتب الاسم (من حرفين إلى 100 حرف)' })
  name: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.replace(/[\s-]/g, '') : value))
  @IsString()
  @Matches(/^(05\d{8}|\+9665\d{8})$/, { message: 'رقم الجوال بصيغة 05XXXXXXXX أو +9665XXXXXXXX' })
  phone: string;

  @trimmed()
  @IsString()
  @Length(2, 150, { message: 'اكتب الموضوع (من حرفين إلى 150 حرفًا)' })
  subject: string;

  @trimmed()
  @IsString()
  @Length(5, 2000, { message: 'اكتب الرسالة (من 5 إلى 2000 حرف)' })
  message: string;
}

export const CONTACT_STATUSES = ['NEW', 'HANDLED'] as const;

export class ListContactMessagesQuery {
  @IsOptional()
  @IsIn(CONTACT_STATUSES)
  status?: (typeof CONTACT_STATUSES)[number];

  /** The name, phone, subject or reference. */
  @IsOptional()
  @trimmed()
  @IsString()
  @MaxLength(100)
  q?: string;
}

export class UpdateContactMessageDto {
  @IsIn(CONTACT_STATUSES, { message: 'اختر حالة الرسالة' })
  status: (typeof CONTACT_STATUSES)[number];

  @IsOptional()
  @blankToUndefined()
  @IsString()
  @MaxLength(500, { message: 'الملاحظة 500 حرف على الأكثر' })
  staffNote?: string;
}

// ─── Website content: من نحن, licences, our services, the site's fixed photos ───

/** The fixed photos of the website the panel can replace (an empty value keeps the site's own photo). */
export const WEBSITE_PHOTO_SLOTS = ['home', 'hotels', 'hotelsSide1', 'hotelsSide2', 'landmarks', 'login', 'notFound', 'about', 'services', 'fleet', 'fallback'] as const;
const url = () => [IsOptional(), IsString(), MaxLength(500)];
const apply = (decorators: PropertyDecorator[]): PropertyDecorator => (target, key) => decorators.forEach((d) => d(target, key));

export class WebsiteAboutDto {
  @IsOptional() @trimmed() @IsString() @MaxLength(120) title?: string;
  @IsOptional() @trimmed() @IsString() @MaxLength(400) intro?: string;
  @IsOptional() @trimmed() @IsString() @MaxLength(8000) body?: string;
  @IsOptional() @trimmed() @IsString() @MaxLength(600) vision?: string;
  @IsOptional() @trimmed() @IsString() @MaxLength(600) mission?: string;
  @apply(url()) image?: string;
}

export class WebsiteLicenceDto {
  @trimmed() @IsString() @Length(1, 150, { message: 'اكتب اسم الترخيص' }) name: string;
  @IsOptional() @trimmed() @IsString() @MaxLength(80) number?: string;
  @IsOptional() @trimmed() @IsString() @MaxLength(150) issuer?: string;
  @IsOptional() @trimmed() @IsString() @MaxLength(600) description?: string;
  @apply(url()) image?: string;
}

export class WebsiteServiceDto {
  @trimmed() @IsString() @Length(1, 120, { message: 'اكتب عنوان الخدمة' }) title: string;
  @IsOptional() @trimmed() @IsString() @MaxLength(800) description?: string;
  @IsOptional() @IsString() @MaxLength(40) icon?: string;
  @apply(url()) image?: string;
}

export class WebsitePhotosDto {
  @apply(url()) home?: string;
  @apply(url()) hotels?: string;
  @apply(url()) hotelsSide1?: string;
  @apply(url()) hotelsSide2?: string;
  @apply(url()) landmarks?: string;
  @apply(url()) login?: string;
  @apply(url()) notFound?: string;
  @apply(url()) about?: string;
  @apply(url()) services?: string;
  @apply(url()) fleet?: string;
  @apply(url()) fallback?: string;
}

export class SaveWebsiteContentDto {
  @ValidateNested() @Type(() => WebsiteAboutDto) about: WebsiteAboutDto;
  @IsArray() @ArrayMaxSize(30) @ValidateNested({ each: true }) @Type(() => WebsiteLicenceDto) licences: WebsiteLicenceDto[];
  @IsArray() @ArrayMaxSize(40) @ValidateNested({ each: true }) @Type(() => WebsiteServiceDto) services: WebsiteServiceDto[];
  @ValidateNested() @Type(() => WebsitePhotosDto) photos: WebsitePhotosDto;
}
