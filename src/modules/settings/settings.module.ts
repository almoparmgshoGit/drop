import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, HttpCode, Injectable, Module, Post, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { randomUUID } from 'crypto';
import { VehicleKind } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsEnum, IsIn, IsInt, IsNumber, IsObject, IsOptional, IsString, Length, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { PrismaService } from '../../common/services/prisma.service';
import { AppSettingsService, BOOKING_OPENS_MODES, FLAG_SETTINGS, NUMBER_SETTINGS, SCHEDULE_TEXT_DEFAULTS, resolveNumberSettings } from '../../common/services/app-settings.service';
import { BUS_SEAT_COUNT, MAX_BUS_SEATS, MIN_SMALL_VEHICLE_SEATS, seatLimitsFor } from '../../common/utils/bus-layout.util';
import { SinglesRange, assertSinglesFitRange, assertValidSinglesRange } from '../../common/utils/singles-seats.util';
import { BusSeatsRow, VEHICLE_TYPES_KEY, VehicleType, resolveBusSingles, typeSinglesRange } from '../../common/utils/vehicle-types.util';
import { openTripsWhere } from '../buses/buses.service';
import { IntegrationsService } from '../../common/services/integrations.service';
import { RoutingService } from '../../common/services/routing.service';
import { EMAIL_PATTERN, MailService } from '../../common/services/mail.service';
import { parseCancellationRules } from '../../common/utils/cancellation-policy.util';
import { INVOICE_SETTING_DEFAULTS } from '../../common/utils/invoice.util';
import { Public, RequirePermission, SkipAudit } from '../../common/decorators/auth.decorators';

/**
 * Anyone can read these through GET /settings, so nothing internal belongs here. The invoice's seller details are not among
 * them: each invoice carries its own copy, and only staff need the settings themselves (GET /settings/panel and /admin).
 */
const PUBLIC_DEFAULTS: Record<string, string> = {
  systemName: 'دروب الهجرة — Durob Al Hijra',
  vatRate: '15',
  cancellationPolicy: '',
  cancellationRules: '[]',
  // Hotel-only stays: the trip rules above (TRIP) or their own text and rules (CUSTOM), days counted until check-in.
  stayCancellationMode: 'TRIP',
  stayCancellationPolicy: '',
  stayCancellationRules: '[]',
  termsAndConditions: '',
  privacyPolicy: '',
  supportPhone: '',
  supportWhatsapp: '',
};

/** Flags the app has no use for, kept out of the public app config. */
const INTERNAL_FLAGS = ['ticketCompensationAutomatic', 'panelBookingAfterDeparture', 'panelBookingBeforeOpening', 'panelBookingAfterSalesClosed'] as const;

const APP_TEXT_DEFAULTS: Record<string, string> = {
  maintenanceMessage: 'نعمل على تحسين الخدمة، وسنعود قريبًا بإذن الله.',
  minAppVersion: '',
  androidStoreUrl: '',
  iosStoreUrl: '',
  announcementTitle: '',
  announcementBody: '',
  // Over-the-air updates (EAS Update): how a downloaded update reaches the user, and an optional note shown with it.
  otaMode: 'PROMPT',
  otaMessage: '',
};

/** The team app's own required version and download links per platform; served only to the team app (app-config?app=team). */
const TEAM_APP_DEFAULTS: Record<string, string> = {
  teamMinAndroidVersion: '',
  teamMinIosVersion: '',
  teamAndroidUrl: '',
  teamIosUrl: '',
  teamOtaMode: 'PROMPT',
  teamOtaMessage: '',
};

/**
 * Google's OAuth client ids for quick sign-in. Not secrets: Google puts them in every sign-in request, and the app needs them
 * before anyone signs in. The web id is also the audience the server checks each ID token against; empty turns the button off.
 */
export const GOOGLE_SIGN_IN_DEFAULTS: Record<string, string> = {
  googleWebClientId: '',
  googleIosClientId: '',
};
const GOOGLE_CLIENT_ID = /^(\d+-[a-z0-9]+\.apps\.googleusercontent\.com)?$/;
const GOOGLE_CLIENT_ID_MESSAGE = 'معرّف العميل بالشكل 1234567890-xxxx.apps.googleusercontent.com';

const PANEL_DEFAULTS: Record<string, string> = {
  panelTitle: 'دروب الهجرة',
  panelSubtitle: 'لوحة الإدارة',
  panelNotice: '',
  /**
   * The automatic rooming's nearby nationalities, one group a line as "name: nationality، nationality". A room short of
   * one nationality is filled from its group before any other. Kept as text so the settings page edits it in a plain box.
   */
  nationalityGroups: [
    'عرب: سعودي، مصري، سوداني، يمني، سوري، أردني، فلسطيني، لبناني، عراقي، إماراتي، كويتي، قطري، بحريني، عماني، مغربي، جزائري، تونسي، ليبي، موريتاني، صومالي',
    'آسيا: باكستاني، هندي، بنغلاديشي، أفغاني، نيبالي، سريلانكي، إندونيسي، ماليزي، فلبيني',
    'أفريقيا: إثيوبي، إريتري، تشادي، نيجيري، سنغالي',
    'تركيا وإيران: تركي، إيراني',
  ].join('\n'),
};

/**
 * The brand logos the settings page uploads. Each is the URL of a stored image (POST /trips/images), or empty for the logo
 * that ships with the panel and the app. A changed logo is a new image, since an image URL is cached as immutable.
 */
const LOGO_DEFAULTS: Record<string, string> = {
  logoSidebarCollapsed: '',
  logoSidebarExpanded: '',
  faviconUrl: '',
  invoiceLogoUrl: '',
  appLogoUrl: '',
  appLogoSize: '40',
};
// Ids are the database's own and not always UUIDs (the live server's are 25 mixed-case characters), as in GALLERY_URL.
const LOGO_URL = /^(\/trips\/images\/[A-Za-z0-9_-]{8,64})?$/;
const LOGO_URL_MESSAGE = 'ارفع الشعار من صفحة الإعدادات';

/**
 * PROMPT asks with «تحديث الآن / لاحقًا», FORCE allows only «تحديث الآن», SILENT applies it on the next opening. There is no
 * «off»: the app itself still fetches an update on launch, as a way back from a broken bundle, so the panel cannot stop it.
 */
const OTA_MODES = ['PROMPT', 'FORCE', 'SILENT'];
const OTA_MODE_MESSAGE = 'اختر طريقة التحديث الفوري: سؤال المستخدم أو إلزامي أو تلقائي';

const STORE_URL = /^(https:\/\/\S+)?$/;
const STORE_URL_MESSAGE = 'رابط المتجر يبدأ بـ https';

class CancellationRuleDto {
  @IsInt()
  @Min(0)
  @Max(3650)
  minDays: number;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  percent: number;
}

class UpdateSettingsDto {
  @IsOptional()
  @IsString()
  @Length(2, 100)
  systemName?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  vatRate?: number;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  cancellationPolicy?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => CancellationRuleDto)
  cancellationRules?: CancellationRuleDto[];

  @IsOptional()
  @IsIn(['TRIP', 'CUSTOM'], { message: 'اختر سياسة إلغاء السكن: نفس سياسة الرحلات أو سياسة خاصة' })
  stayCancellationMode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  stayCancellationPolicy?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => CancellationRuleDto)
  stayCancellationRules?: CancellationRuleDto[];

  @IsOptional()
  @IsString()
  @MaxLength(20000)
  termsAndConditions?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20000)
  privacyPolicy?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  supportPhone?: string;

  @IsOptional()
  @Matches(/^(\+?\d{8,15})?$/, { message: 'واتساب الدعم أرقام فقط مع رمز الدولة' })
  supportWhatsapp?: string;

  // The QR on an invoice allows 255 bytes per field, and an Arabic letter takes two.
  @IsOptional()
  @IsString()
  @Length(2, 100)
  sellerName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  sellerTagline?: string;

  @IsOptional()
  @Matches(/^(3\d{13}3)?$/, { message: 'الرقم الضريبي 15 رقمًا يبدأ وينتهي بـ 3' })
  vatNumber?: string;

  @IsOptional()
  @Matches(/^\d{0,20}$/, { message: 'السجل التجاري أرقام فقط' })
  crNumber?: string;

  @IsOptional()
  @IsString()
  @MaxLength(150)
  sellerCity?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  invoiceContacts?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  invoiceTripNotice?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  invoiceFooter?: string;

  @IsOptional()
  @IsBoolean()
  maintenanceMode?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  maintenanceMessage?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  ticketCompensationPercent?: number;

  @IsOptional()
  @IsBoolean()
  ticketCompensationAutomatic?: boolean;

  @IsOptional()
  @IsBoolean()
  bookingsEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  registrationEnabled?: boolean;

  @IsOptional()
  @Matches(/^(\d+\.\d+\.\d+)?$/, { message: 'الإصدار بالشكل 1.0.0' })
  minAppVersion?: string;

  @IsOptional()
  @Matches(STORE_URL, { message: STORE_URL_MESSAGE })
  @MaxLength(500)
  androidStoreUrl?: string;

  @IsOptional()
  @Matches(STORE_URL, { message: STORE_URL_MESSAGE })
  @MaxLength(500)
  iosStoreUrl?: string;

  @IsOptional()
  @Matches(/^(\d+\.\d+\.\d+)?$/, { message: 'الإصدار بالشكل 1.0.0' })
  teamMinAndroidVersion?: string;

  @IsOptional()
  @Matches(/^(\d+\.\d+\.\d+)?$/, { message: 'الإصدار بالشكل 1.0.0' })
  teamMinIosVersion?: string;

  @IsOptional()
  @Matches(STORE_URL, { message: STORE_URL_MESSAGE })
  @MaxLength(500)
  teamAndroidUrl?: string;

  @IsOptional()
  @Matches(STORE_URL, { message: STORE_URL_MESSAGE })
  @MaxLength(500)
  teamIosUrl?: string;

  @IsOptional()
  @IsIn(OTA_MODES, { message: OTA_MODE_MESSAGE })
  otaMode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  otaMessage?: string;

  @IsOptional()
  @IsIn(OTA_MODES, { message: OTA_MODE_MESSAGE })
  teamOtaMode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  teamOtaMessage?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  announcementTitle?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  announcementBody?: string;

  @IsOptional()
  @Matches(GOOGLE_CLIENT_ID, { message: GOOGLE_CLIENT_ID_MESSAGE })
  @MaxLength(200)
  googleWebClientId?: string;

  @IsOptional()
  @Matches(GOOGLE_CLIENT_ID, { message: GOOGLE_CLIENT_ID_MESSAGE })
  @MaxLength(200)
  googleIosClientId?: string;

  @IsOptional()
  @IsString()
  @Length(2, 40)
  panelTitle?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  panelSubtitle?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  panelNotice?: string;

  @IsOptional()
  @IsString()
  @MaxLength(3000)
  nationalityGroups?: string;

  @IsOptional() @Matches(LOGO_URL, { message: LOGO_URL_MESSAGE }) logoSidebarCollapsed?: string;
  @IsOptional() @Matches(LOGO_URL, { message: LOGO_URL_MESSAGE }) logoSidebarExpanded?: string;
  @IsOptional() @Matches(LOGO_URL, { message: LOGO_URL_MESSAGE }) faviconUrl?: string;
  @IsOptional() @Matches(LOGO_URL, { message: LOGO_URL_MESSAGE }) invoiceLogoUrl?: string;
  @IsOptional() @Matches(LOGO_URL, { message: LOGO_URL_MESSAGE }) appLogoUrl?: string;
  @IsOptional() @IsInt() @Min(24) @Max(120) appLogoSize?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(60)
  holdMinutes?: number;

  @IsOptional()
  @IsInt()
  @Min(5)
  @Max(1440)
  waitlistOfferMinutes?: number;

  @IsOptional()
  @IsBoolean()
  waitlistEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  appBookingAfterDeparture?: boolean;

  @IsOptional()
  @IsBoolean()
  soloWomanNeighborRule?: boolean;

  @IsOptional()
  @IsBoolean()
  appShowFixedPackages?: boolean;

  @IsOptional()
  @IsBoolean()
  panelBookingAfterDeparture?: boolean;

  @IsOptional()
  @IsBoolean()
  panelBookingBeforeOpening?: boolean;

  @IsOptional()
  @IsBoolean()
  panelBookingAfterSalesClosed?: boolean;

  /** The panel's copies, with the same limits as the app's. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  panelMaxPassengersPerBooking?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(48)
  panelTrackingOpensBeforeHours?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(48)
  panelTrackingClosesAfterHours?: number;

  /** When the trips page stops showing an ended trip, by whether its account is closed. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  tripsHideEndedAfterDays?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  tripsHideClosedAfterDays?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10_000_000)
  marketerCustodyLimit?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  marketerCustodyMaxDays?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(168)
  boardingOpensBeforeHours?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(48)
  trackingOpensBeforeHours?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(48)
  trackingClosesAfterHours?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(168)
  supervisorContactOpensBeforeHours?: number;

  @IsOptional()
  @IsInt()
  @Min(50)
  @Max(5000)
  arrivalRadiusMeters?: number;

  @IsOptional()
  @IsInt()
  @Min(10)
  @Max(720)
  supervisorAppCheckBeforeMinutes?: number;

  @IsOptional()
  @IsInt()
  @Min(3)
  @Max(240)
  trackingSilentAlertMinutes?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(60)
  gpsDeviceStaleMinutes?: number;

  // Same ceilings as a trip's own fields on its form.
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10080)
  defaultCrewOpensBeforeMinutes?: number;

  /** Same ceiling as a trip's own limit on its form. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  maxPassengersPerBooking?: number;

  /** Where singles sit on a trip with no bus yet. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(BUS_SEAT_COUNT)
  defaultSinglesFromSeat?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(BUS_SEAT_COUNT)
  defaultSinglesToSeat?: number;

  /** How full the bus must be before singles, their section full, may take family seats; a trip may set its own. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  singlesOverflowPercent?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1440)
  defaultBoardingOpensBeforeMinutes?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1440)
  defaultBoardingClosesAfterMinutes?: number;

  // The floors keep a mistyped value from locking everyone out or leaving a code open to guessing.
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(30)
  otpTtlMinutes?: number;

  @IsOptional()
  @IsInt()
  @Min(3)
  @Max(10)
  otpMaxAttempts?: number;

  @IsOptional()
  @IsInt()
  @Min(10)
  @Max(600)
  otpResendCooldownSeconds?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(30)
  otpMaxSendsPerHour?: number;

  @IsOptional()
  @IsInt()
  @Min(3)
  @Max(20)
  loginMaxFailures?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1440)
  loginLockMinutes?: number;

  @IsOptional()
  @IsInt()
  @Min(5)
  @Max(100)
  otpMaxFailuresPerDay?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10_000_000)
  walletAdjustDailyLimit?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10_000_000)
  loyaltyAdjustDailyLimit?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10_000_000)
  voucherApprovalLimit?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10_000_000)
  voucherAttachmentAbove?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  campaignMaxRecipients?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10_000)
  customerLookupDailyLimit?: number;

  // ---- Fixed weekly trips, drafted a month at a time. 28 keeps every value inside the shortest month.
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(28)
  scheduleGenerateDaysBefore?: number;

  @IsOptional()
  @IsIn(BOOKING_OPENS_MODES, { message: 'اختر موعد فتح الحجز: عند النشر أو أول الشهر أو قبله بأيام' })
  scheduleBookingOpens?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(28)
  scheduleOpenDaysBefore?: number;

  // ---- Human resources
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(50) gosiSaudiEmployeePercent?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(50) gosiSaudiEmployerPercent?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(50) gosiNonSaudiEmployeePercent?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(50) gosiNonSaudiEmployerPercent?: number;
  @IsOptional() @IsInt() @Min(1000) @Max(1_000_000) gosiMaxWage?: number;
  @IsOptional() @IsInt() @Min(10) @Max(100) payrollMaxDeductionPercent?: number;
  @IsOptional() @IsInt() @Min(0) @Max(30) penaltyMaxDaysPerMonth?: number;
  @IsOptional() @IsInt() @Min(0) @Max(60) annualLeaveDays?: number;
  @IsOptional() @IsInt() @Min(0) @Max(60) annualLeaveDaysAfterFiveYears?: number;
  @IsOptional() @IsInt() @Min(0) @Max(60) annualLeaveMaxNegativeDays?: number;
  @IsOptional() @IsInt() @Min(0) @Max(365) sickFullPayDays?: number;
  @IsOptional() @IsInt() @Min(0) @Max(365) sickPartialPayDays?: number;
  @IsOptional() @IsInt() @Min(0) @Max(100) sickPartialPayPercent?: number;
  @IsOptional() @IsInt() @Min(0) @Max(365) sickUnpaidDays?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(24) advanceMaxSalaryMonths?: number;
  @IsOptional() @IsInt() @Min(1) @Max(60) advanceMaxInstallments?: number;
  @IsOptional() @IsInt() @Min(0) @Max(120) advanceMinServiceMonths?: number;
  @IsOptional() @IsInt() @Min(1) @Max(100) advanceMaxInstallmentPercent?: number;
}

/**
 * The vehicle types the fleet is made of (see vehicle-types.util), each with the seat rules its vehicles follow by default:
 * where singles sit, every other seat being the families', and how full the bus must be before singles may take family
 * seats. Kept as one JSON setting, read whole and saved whole.
 */
const MAX_VEHICLE_TYPES = 30;

class VehicleTypeDto {
  /** Left out for a new type; kept for an existing one so the forms can tell which type a choice was. */
  @IsOptional()
  @Matches(/^[A-Za-z0-9-]{1,40}$/)
  id?: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(2, 60, { message: 'اسم نوع المركبة بين حرفين و60 حرفًا' })
  name: string;

  @IsEnum(VehicleKind, { message: 'اختر فئة المركبة: باص أو فان أو باص صغير' })
  kind: VehicleKind;

  @IsInt({ message: 'عدد المقاعد رقم صحيح' })
  @Min(MIN_SMALL_VEHICLE_SEATS)
  @Max(MAX_BUS_SEATS)
  seatCount: number;

  /** Where singles sit on this type's vehicles; every other seat is the families'. Checked against seatCount on save. */
  @IsInt({ message: 'بداية مقاعد الأفراد رقم صحيح' })
  @Min(1)
  @Max(MAX_BUS_SEATS)
  singlesFromSeat: number;

  @IsInt({ message: 'نهاية مقاعد الأفراد رقم صحيح' })
  @Min(1)
  @Max(MAX_BUS_SEATS)
  singlesToSeat: number;

  /** Empty follows the general settings' percent. */
  @IsOptional()
  @IsInt({ message: 'نسبة الفتح رقم صحيح' })
  @Min(1, { message: 'نسبة الفتح من 1 إلى 100' })
  @Max(100, { message: 'نسبة الفتح من 1 إلى 100' })
  singlesOverflowPercent?: number | null;
}

class UpdateVehicleTypesDto {
  @IsArray()
  @ArrayMaxSize(MAX_VEHICLE_TYPES, { message: `الحد الأقصى ${MAX_VEHICLE_TYPES} نوعًا` })
  @ValidateNested({ each: true })
  @Type(() => VehicleTypeDto)
  types: VehicleTypeDto[];
}

class UpdateIntegrationsDto {
  @IsObject()
  values: Record<string, unknown>;
}

/** Each daily limit and the permission that lifts it; settings.manage alone must not be a way around the permission. */
const LIMIT_SETTING_PERMISSIONS: Record<string, string> = {
  walletAdjustDailyLimit: 'wallet.adjust_unlimited',
  loyaltyAdjustDailyLimit: 'loyalty.adjust_unlimited',
  campaignMaxRecipients: 'notifications.campaigns_unlimited',
  // The approval limit is the approvers' own line, so only they may move it.
  voucherApprovalLimit: 'vouchers.approve',
  customerLookupDailyLimit: 'customers.list',
  // Salary rules move money on every payroll, so they belong to whoever approves payrolls.
  ...Object.fromEntries(
    [
      'gosiSaudiEmployeePercent', 'gosiSaudiEmployerPercent', 'gosiNonSaudiEmployeePercent', 'gosiNonSaudiEmployerPercent', 'gosiMaxWage',
      'payrollMaxDeductionPercent', 'penaltyMaxDaysPerMonth', 'annualLeaveDays', 'annualLeaveDaysAfterFiveYears', 'annualLeaveMaxNegativeDays',
      'sickFullPayDays', 'sickPartialPayDays', 'sickPartialPayPercent', 'sickUnpaidDays',
      'advanceMaxSalaryMonths', 'advanceMaxInstallments', 'advanceMinServiceMonths', 'advanceMaxInstallmentPercent',
    ].map((key) => [key, 'payroll.approve']),
  ),
};

const stored = (value: unknown) => (typeof value === 'object' ? JSON.stringify(value) : String(value));

@Injectable()
class SettingsService {
  constructor(
    private prisma: PrismaService,
    private appSettings: AppSettingsService,
    private integrations: IntegrationsService,
  ) {}

  private async textValues(defaults: Record<string, string>) {
    const rows = await this.prisma.setting.findMany({ where: { key: { in: Object.keys(defaults) } } });
    return { ...defaults, ...Object.fromEntries(rows.map((row) => [row.key, row.value])) };
  }

  private async numberValues() {
    const rows = await this.prisma.setting.findMany({ where: { key: { in: Object.keys(NUMBER_SETTINGS) } } });
    return resolveNumberSettings(new Map(rows.map((row) => [row.key, Number(row.value)])));
  }

  private async flagValues() {
    const rows = await this.prisma.setting.findMany({ where: { key: { in: Object.keys(FLAG_SETTINGS) } } });
    return { ...FLAG_SETTINGS, ...Object.fromEntries(rows.map((row) => [row.key, row.value === 'true'])) };
  }

  async getAll() {
    const [settings, logos] = await Promise.all([this.textValues(PUBLIC_DEFAULTS), this.logoValues()]);
    return {
      ...settings,
      ...logos,
      vatRate: Number(settings.vatRate),
      cancellationRules: parseCancellationRules(settings.cancellationRules),
      stayCancellationRules: parseCancellationRules(settings.stayCancellationRules),
    };
  }

  /** Public on purpose: the browser tab, the printed invoice and the app show them, some before anyone signs in. */
  private async logoValues() {
    const logos = await this.textValues(LOGO_DEFAULTS);
    return {
      logoSidebarCollapsed: logos.logoSidebarCollapsed,
      logoSidebarExpanded: logos.logoSidebarExpanded,
      faviconUrl: logos.faviconUrl,
      invoiceLogoUrl: logos.invoiceLogoUrl,
      appLogoUrl: logos.appLogoUrl,
      appLogoSize: Number(logos.appLogoSize) || Number(LOGO_DEFAULTS.appLogoSize),
    };
  }

  /** Everything the settings page edits, except integration keys, which have their own permission. */
  async getAdmin() {
    const [general, invoice, appText, google, panel, numbers, flags, schedule, teamApp] = await Promise.all([
      this.getAll(),
      this.textValues(INVOICE_SETTING_DEFAULTS),
      this.textValues(APP_TEXT_DEFAULTS),
      this.textValues(GOOGLE_SIGN_IN_DEFAULTS),
      this.textValues(PANEL_DEFAULTS),
      this.numberValues(),
      this.flagValues(),
      this.textValues(SCHEDULE_TEXT_DEFAULTS),
      this.textValues(TEAM_APP_DEFAULTS),
    ]);
    return { ...general, ...invoice, ...appText, ...google, ...panel, ...numbers, ...flags, ...schedule, ...teamApp };
  }

  /**
   * What each copy of the app asks for on opening, before anyone signs in. The team app asks with app=team and also gets
   * its own required version and download links; the customer app's answer stays as it was.
   */
  async getAppConfig(app?: string) {
    const [appText, contact, google, flags, map, logos, numbers, teamApp] = await Promise.all([
      this.textValues(APP_TEXT_DEFAULTS),
      this.textValues({ supportPhone: '', supportWhatsapp: '' }),
      this.textValues(GOOGLE_SIGN_IN_DEFAULTS),
      this.flagValues(),
      this.integrations.mapConfig(),
      this.logoValues(),
      this.numberValues(),
      app === 'team' ? this.textValues(TEAM_APP_DEFAULTS) : null,
    ]);
    for (const key of INTERNAL_FLAGS) delete (flags as Partial<typeof flags>)[key];
    return {
      ...appText,
      ...contact,
      // The travellers the search screen lets a customer ask for.
      maxPassengersPerBooking: numbers.maxPassengersPerBooking,
      ...google,
      ...flags,
      mapTilesUrl: map.tilesUrl,
      mapAttribution: map.attribution,
      appLogoUrl: logos.appLogoUrl,
      appLogoSize: logos.appLogoSize,
      // The customer's invoice screen and its PDF draw the same logo as the panel's invoice.
      invoiceLogoUrl: logos.invoiceLogoUrl,
      ...(teamApp ?? {}),
    };
  }

  async getPanelConfig() {
    const [panel, numbers, map, logos, invoice, panelSales] = await Promise.all([
      this.textValues(PANEL_DEFAULTS),
      this.numberValues(),
      this.integrations.mapConfig(),
      this.logoValues(),
      this.textValues({ vatNumber: INVOICE_SETTING_DEFAULTS.vatNumber }),
      this.appSettings.panelSales(),
    ]);
    return {
      ...panel,
      // What the panel's booking may pass over in a trip's state; the booking page offers its buttons by it.
      panelSales,
      // The invoices page shows it, and warns while it is empty.
      vatNumber: invoice.vatNumber,
      logoSidebarCollapsed: logos.logoSidebarCollapsed,
      logoSidebarExpanded: logos.logoSidebarExpanded,
      map,
      tripDefaults: {
        crewOpensBeforeMinutes: numbers.defaultCrewOpensBeforeMinutes,
        boardingOpensBeforeMinutes: numbers.defaultBoardingOpensBeforeMinutes,
        boardingClosesAfterMinutes: numbers.defaultBoardingClosesAfterMinutes,
        maxSeatsPerBooking: numbers.panelMaxPassengersPerBooking,
        // A new trip's form shows it as the value an empty field follows.
        singlesOverflowPercent: numbers.singlesOverflowPercent,
        waitlistOfferMinutes: numbers.waitlistOfferMinutes,
      },
    };
  }

  async update(actor: { permissions: string[] }, dto: UpdateSettingsDto) {
    // Raising one of these limits grants what its unlimited permission grants, so only a holder of that permission may change it.
    const guarded = Object.entries(LIMIT_SETTING_PERMISSIONS).filter(([key]) => dto[key as keyof UpdateSettingsDto] !== undefined);
    if (guarded.length) {
      const current = await this.numberValues();
      for (const [key, permission] of guarded) {
        if (Number(dto[key as keyof UpdateSettingsDto]) !== Number(current[key]) && !actor.permissions.includes(permission)) {
          throw new ForbiddenException('ليست لديك صلاحية لتعديل هذا الحد');
        }
      }
    }
    if (dto.cancellationRules && new Set(dto.cancellationRules.map((rule) => rule.minDays)).size !== dto.cancellationRules.length) {
      throw new BadRequestException('يوجد أكثر من بند لنفس عدد الأيام في سياسة الإلغاء');
    }
    if (dto.stayCancellationRules && new Set(dto.stayCancellationRules.map((rule) => rule.minDays)).size !== dto.stayCancellationRules.length) {
      throw new BadRequestException('يوجد أكثر من بند لنفس عدد الأيام في سياسة إلغاء السكن');
    }
    if (dto.defaultSinglesFromSeat !== undefined || dto.defaultSinglesToSeat !== undefined) {
      const current = await this.appSettings.defaultSinglesRange();
      const range = { from: dto.defaultSinglesFromSeat ?? current.from, to: dto.defaultSinglesToSeat ?? current.to };
      assertValidSinglesRange(range);
      await assertSinglesFitRange(this.prisma, { busId: null, ...openTripsWhere() }, range);
      // Vehicles with no range of their own and no type that sets one are drawn from these settings too.
      const types = await this.appSettings.vehicleTypes();
      await this.assertFollowersFit((bus) => resolveBusSingles(bus, types, range).range, (bus) => resolveBusSingles(bus, types, current).range);
    }
    await this.prisma.$transaction(
      Object.entries(dto)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) =>
          this.prisma.setting.upsert({
            where: { key },
            create: { key, value: stored(value) },
            update: { value: stored(value) },
          }),
        ),
    );
    return this.getAdmin();
  }

  /**
   * Refuses a change of seat rules that would leave a single already seated, on a trip still to run, outside the singles
   * section of a vehicle that follows the rules being changed: the vehicles with no range of their own.
   */
  private async assertFollowersFit(nextRange: (bus: BusSeatsRow) => SinglesRange, currentRange: (bus: BusSeatsRow) => SinglesRange) {
    const buses = await this.prisma.bus.findMany({
      where: { singlesFromSeat: null, trips: { some: openTripsWhere() } },
      select: { id: true, plateNumber: true, seatCount: true, vehicleTypeId: true, singlesFromSeat: true, singlesToSeat: true },
    });
    for (const bus of buses) {
      const next = nextRange(bus);
      const current = currentRange(bus);
      if (next.from === current.from && next.to === current.to) continue;
      await assertSinglesFitRange(this.prisma, { busId: bus.id, ...openTripsWhere() }, next);
    }
  }

  /**
   * The types, each with its seat rules filled in (a type saved before it had any shows the settings' for its size) and how
   * many vehicles are linked to it, plus what the vehicle form needs: the limits per kind and the general seat settings.
   */
  async getVehicleTypes() {
    const [types, singles, overflowPercent, linked] = await Promise.all([
      this.appSettings.vehicleTypes(),
      this.appSettings.defaultSinglesRange(),
      this.appSettings.number('singlesOverflowPercent'),
      this.prisma.bus.groupBy({ by: ['vehicleTypeId'], where: { vehicleTypeId: { not: null } }, _count: { _all: true } }),
    ]);
    const counts = new Map(linked.map((row) => [row.vehicleTypeId, row._count._all]));
    return {
      types: types.map((type) => {
        const range = typeSinglesRange(type, singles);
        return { ...type, singlesFromSeat: range.from, singlesToSeat: range.to, singlesOverflowPercent: type.singlesOverflowPercent ?? null, vehicleCount: counts.get(type.id) ?? 0 };
      }),
      limits: Object.fromEntries(Object.values(VehicleKind).map((kind) => [kind, seatLimitsFor(kind)])),
      singlesDefaults: singles,
      singlesOverflowPercent: overflowPercent,
    };
  }

  async updateVehicleTypes(dto: UpdateVehicleTypesDto) {
    const seen = new Set<string>();
    const types: VehicleType[] = dto.types.map((type) => {
      const limits = seatLimitsFor(type.kind);
      if (type.seatCount < limits.min || type.seatCount > limits.max) {
        throw new BadRequestException(`«${type.name}»: المقاعد من ${limits.min} إلى ${limits.max} لهذه الفئة`);
      }
      const range = { from: type.singlesFromSeat, to: type.singlesToSeat };
      if (range.from < 1 || range.to > type.seatCount || range.from > range.to) {
        throw new BadRequestException(`«${type.name}»: مقاعد الأفراد بين 1 و${type.seatCount}، وبدايتها لا تتجاوز نهايتها`);
      }
      if (range.from === 1 && range.to === type.seatCount) throw new BadRequestException(`«${type.name}»: اترك مقاعد للعائلات`);
      const key = type.name.replace(/\s+/g, ' ').toLowerCase();
      if (seen.has(key)) throw new BadRequestException(`نوع المركبة «${type.name}» مكرر`);
      seen.add(key);
      return {
        id: type.id || randomUUID().slice(0, 8),
        name: type.name,
        kind: type.kind,
        seatCount: type.seatCount,
        singlesFromSeat: range.from,
        singlesToSeat: range.to,
        singlesOverflowPercent: type.singlesOverflowPercent ?? null,
      };
    });
    if (new Set(types.map((type) => type.id)).size !== types.length) throw new BadRequestException('يوجد نوعان بنفس المعرّف');

    // A linked vehicle has its type's seats, so a type in use keeps its seats and cannot go while vehicles are linked to it.
    const [current, settings, linked] = await Promise.all([
      this.appSettings.vehicleTypes(),
      this.appSettings.defaultSinglesRange(),
      this.prisma.bus.findMany({ where: { vehicleTypeId: { not: null } }, select: { plateNumber: true, kind: true, seatCount: true, vehicleTypeId: true } }),
    ]);
    for (const bus of linked) {
      const was = current.find((type) => type.id === bus.vehicleTypeId);
      if (!was) continue;
      const next = types.find((type) => type.id === was.id);
      if (!next) throw new ConflictException(`النوع «${was.name}» مرتبطة به مركبات منها ${bus.plateNumber}: غيّر نوعها أولًا`);
      if (next.kind !== bus.kind || next.seatCount !== bus.seatCount) {
        throw new ConflictException(`النوع «${was.name}» مرتبطة به مركبات منها ${bus.plateNumber} بـ ${bus.seatCount} مقعدًا، فلا تتغير فئته ولا عدد مقاعده`);
      }
    }
    await this.assertFollowersFit((bus) => resolveBusSingles(bus, types, settings).range, (bus) => resolveBusSingles(bus, current, settings).range);

    const value = JSON.stringify(types);
    await this.prisma.setting.upsert({ where: { key: VEHICLE_TYPES_KEY }, create: { key: VEHICLE_TYPES_KEY, value }, update: { value } });
    return this.getVehicleTypes();
  }

  async updateIntegrations(actor: { userId: string }, dto: UpdateIntegrationsDto, ip?: string) {
    const changed = await this.integrations.update(dto.values);
    // Written by hand because the audit interceptor would copy the request body, secrets included.
    await this.prisma.auditLog.create({ data: { userId: actor.userId, action: 'PUT /settings/integrations', entity: 'Settings', ip, details: { changed } } });
    return this.integrations.status();
  }
}

class TestEmailDto {
  @IsString()
  @MaxLength(254)
  @Matches(EMAIL_PATTERN, { message: 'عنوان البريد غير صحيح' })
  to: string;
}

@ApiTags('Settings')
@Controller('settings')
class SettingsController {
  constructor(
    private settings: SettingsService,
    private integrations: IntegrationsService,
    private routing: RoutingService,
    private mail: MailService,
  ) {}

  @Public()
  @Get()
  @ApiOperation({ summary: 'Public system settings: policies, VAT rate, support phone' })
  getAll() {
    return this.settings.getAll();
  }

  @Public()
  @Get('app-config')
  @ApiOperation({ summary: 'Maintenance state, required version, announcement and contact details for the mobile app' })
  getAppConfig(@Query('app') app?: string) {
    return this.settings.getAppConfig(app);
  }

  @Get('panel')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Sidebar wording, staff notice and new-trip defaults for anyone working in the panel' })
  getPanelConfig(@Req() req) {
    if (req.user.role === 'PASSENGER') throw new ForbiddenException();
    return this.settings.getPanelConfig();
  }

  @Get('admin')
  @RequirePermission('settings.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Every setting the settings page edits, including internal limits' })
  getAdmin() {
    return this.settings.getAdmin();
  }

  @Put()
  @RequirePermission('settings.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update system settings; send only the fields being changed' })
  update(@Req() req, @Body() dto: UpdateSettingsDto) {
    return this.settings.update(req.user, dto);
  }

  @Get('vehicle-types')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Vehicle types with their kind and seat count, offered when a vehicle is added' })
  getVehicleTypes(@Req() req) {
    // Whoever adds a vehicle reads it, not only whoever edits the settings.
    if (req.user.role === 'PASSENGER') throw new ForbiddenException();
    return this.settings.getVehicleTypes();
  }

  @Put('vehicle-types')
  @RequirePermission('settings.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Replace the list of vehicle types; vehicles already saved keep their own seats' })
  updateVehicleTypes(@Body() dto: UpdateVehicleTypesDto) {
    return this.settings.updateVehicleTypes(dto);
  }

  @Get('integrations')
  @RequirePermission('integrations.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'External service keys; secrets appear only as set or not set' })
  getIntegrations() {
    return this.integrations.status();
  }

  @Put('integrations')
  @SkipAudit()
  @RequirePermission('integrations.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Save or remove external service keys' })
  updateIntegrations(@Req() req, @Body() dto: UpdateIntegrationsDto) {
    return this.settings.updateIntegrations(req.user, dto, req.ip);
  }

  @Post('integrations/routing/test')
  @HttpCode(200)
  @RequirePermission('integrations.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Try the saved routing platform with one real request; counts toward its usage' })
  testRouting() {
    return this.routing.test();
  }

  @Post('integrations/email/test')
  @HttpCode(200)
  @RequirePermission('integrations.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Send one short message through the saved SMTP account' })
  async testEmail(@Body() dto: TestEmailDto) {
    await this.mail.send({
      to: dto.to.trim(),
      subject: 'رسالة تجريبية من دروب الهجرة',
      text: 'وصلت هذه الرسالة من لوحة دروب الهجرة: إعدادات البريد تعمل، والتذاكر ستصل إلى العملاء من هذا العنوان.',
      html: '<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;font-size:14px;color:#0B1A3A">وصلت هذه الرسالة من لوحة دروب الهجرة: إعدادات البريد تعمل، والتذاكر ستصل إلى العملاء من هذا العنوان.</div>',
    });
    return { ok: true, sender: await this.mail.sender() };
  }
}

@Module({
  controllers: [SettingsController],
  providers: [SettingsService],
})
export class SettingsModule {}
