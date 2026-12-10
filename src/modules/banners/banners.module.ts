import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Injectable, Module, NotFoundException, Param, Post, Put, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags, PartialType } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsDateString, IsEnum, IsIn, IsInt, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { BannerReward, BannerTarget, HomeBanner, Prisma } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { BannerRewardsService } from '../../common/services/banner-rewards.service';
import { AppSettingsService } from '../../common/services/app-settings.service';
import { RequirePermission, SkipAudit } from '../../common/decorators/auth.decorators';
import { AudienceFiltersDto } from '../messaging/campaigns.dto';
import { aggregateAudience, assertAudienceFilters, AudienceFilters, audienceWhere } from '../messaging/audience.util';
import { CampaignsService } from '../messaging/campaigns.service';
import { MessagingModule } from '../messaging/messaging.module';

const TITLE_MAX = 80;
const BODY_MAX = 200;
const CTA_MAX = 30;
const SHOWN_AT_ONCE = 8;

class BannerWordingDto {
  @IsOptional() @IsString() @MaxLength(TITLE_MAX) title?: string;
  @IsOptional() @IsString() @MaxLength(BODY_MAX) body?: string;
  @IsOptional() @IsString() @MaxLength(CTA_MAX) ctaLabel?: string;
}

class BannerTranslationsDto {
  @IsOptional() @ValidateNested() @Type(() => BannerWordingDto) en?: BannerWordingDto;
  @IsOptional() @ValidateNested() @Type(() => BannerWordingDto) ur?: BannerWordingDto;
}

class CreateBannerDto {
  @IsString() @MaxLength(TITLE_MAX) title: string;
  @IsOptional() @IsString() @MaxLength(BODY_MAX) body?: string | null;
  @IsOptional() @IsString() @MaxLength(CTA_MAX) ctaLabel?: string | null;
  @IsOptional() @ValidateNested() @Type(() => BannerTranslationsDto) translations?: BannerTranslationsDto;
  /** A path from the image upload. */
  @IsString() @Matches(/^\/trips\/images\/[A-Za-z0-9_-]{8,64}$/, { message: 'ارفع صورة خلفية للبانر' }) imageUrl: string;
  @IsEnum(BannerTarget) target: BannerTarget;
  @IsOptional() @IsString() @MaxLength(60) tripId?: string | null;
  @IsOptional() @IsArray() @ArrayMaxSize(50) @IsString({ each: true }) @MaxLength(60, { each: true }) packageIds?: string[];
  @IsOptional() @ValidateNested() @Type(() => AudienceFiltersDto) filters?: AudienceFiltersDto;
  @IsEnum(BannerReward) rewardType: BannerReward;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100_000) rewardValue?: number;
  @IsOptional() @IsInt() @Min(1) @Max(365) creditValidDays?: number | null;
  @IsOptional() @IsInt() @Min(1) @Max(1000) perUserLimit?: number | null;
  @IsOptional() @IsInt() @Min(1) @Max(1_000_000) maxUses?: number | null;
  @IsDateString() startsAt: string;
  @IsDateString() endsAt: string;
  @IsOptional() @IsInt() @Min(0) @Max(100) priority?: number;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

class UpdateBannerDto extends PartialType(CreateBannerDto) {}

class BannerAudienceDto {
  @ValidateNested() @Type(() => AudienceFiltersDto) filters: AudienceFiltersDto;
}

const EVENT_FIELDS = { VIEW: 'viewCount', CLICK: 'clickCount' } as const;

class BannerEventDto {
  @IsIn(Object.keys(EVENT_FIELDS)) type: keyof typeof EVENT_FIELDS;
}

const trimmed = (text?: string | null) => (text?.trim() ? text.trim() : null);

/** Keeps only languages that have some wording, trimmed, so an empty tab in the panel stores nothing. */
function cleanTranslations(input?: BannerTranslationsDto | null): Prisma.InputJsonValue | typeof Prisma.DbNull {
  const out: Record<string, Record<string, string>> = {};
  for (const language of ['en', 'ur'] as const) {
    const wording = input?.[language];
    if (!wording) continue;
    const kept = Object.fromEntries(Object.entries(wording).map(([key, value]) => [key, trimmed(value as string)]).filter(([, value]) => value));
    if (Object.keys(kept).length) out[language] = kept as Record<string, string>;
  }
  return Object.keys(out).length ? out : Prisma.DbNull;
}

/** Drops empty choices, so "everyone" is stored as {}. */
function cleanFilters(filters?: AudienceFilters | null): AudienceFilters {
  const kept = Object.entries(filters ?? {}).filter(([, value]) => value !== undefined && value !== null && value !== false && value !== '' && !(Array.isArray(value) && value.length === 0));
  return Object.fromEntries(kept) as AudienceFilters;
}

const TRIP_SELECT = { id: true, tripCode: true, origin: true, destination: true, departureTime: true, tripStatus: true, packageId: true } as const;

@Injectable()
class BannersService {
  constructor(
    private prisma: PrismaService,
    private rewards: BannerRewardsService,
    private campaigns: CampaignsService,
    private appSettings: AppSettingsService,
  ) {}

  async getAll() {
    const banners = await this.prisma.homeBanner.findMany({ orderBy: [{ isActive: 'desc' }, { endsAt: 'desc' }, { priority: 'desc' }] });
    const tripIds = [...new Set(banners.flatMap((banner) => (banner.tripId ? [banner.tripId] : [])))];
    const trips = await this.prisma.trip.findMany({ where: { id: { in: tripIds } }, select: TRIP_SELECT });
    // What each banner brought in: its rewarded bookings that are still live.
    const booked = await this.prisma.booking.groupBy({ by: ['bannerId'], where: { bannerId: { in: banners.map((b) => b.id) }, status: { not: 'CANCELLED' } }, _sum: { totalPrice: true, discountAmount: true }, _count: { _all: true } });
    return banners.map((banner) => {
      const row = booked.find((entry) => entry.bannerId === banner.id);
      return {
        ...banner,
        trip: trips.find((trip) => trip.id === banner.tripId) ?? null,
        bookings: row?._count._all ?? 0,
        revenue: Number(row?._sum.totalPrice ?? 0),
        discounts: Number(row?._sum.discountAmount ?? 0),
      };
    });
  }

  /** What a banner can point at, and the campaign filters' choices. */
  async options() {
    const now = new Date();
    const [trips, packages, audience] = await Promise.all([
      this.prisma.trip.findMany({ where: { tripStatus: 'PUBLISHED', departureTime: { gte: now } }, orderBy: { departureTime: 'asc' }, take: 300, select: TRIP_SELECT }),
      this.prisma.package.findMany({ where: { kind: 'FIXED', status: 'PUBLISHED' }, orderBy: { name: 'asc' }, select: { id: true, name: true, nights: true, price: true } }),
      this.campaigns.options(),
    ]);
    return { trips, packages, audience };
  }

  /** How many customers a banner with these filters reaches. */
  async audience(filters: AudienceFilters) {
    const clean = cleanFilters(filters);
    assertAudienceFilters(clean);
    const now = new Date();
    const where = audienceWhere(clean, false, now, await aggregateAudience(this.prisma, clean, now));
    return { count: await this.prisma.user.count({ where }) };
  }

  /** The banners this customer may see now, best first, each with what it opens and what it gives. */
  async active(userId: string) {
    const now = new Date();
    const banners = await this.prisma.homeBanner.findMany({
      where: { isActive: true, startsAt: { lte: now }, endsAt: { gte: now } },
      orderBy: [{ priority: 'desc' }, { endsAt: 'asc' }],
      take: 30,
    });
    const shown: ReturnType<BannersService['publicBanner']>[] = [];
    for (const banner of banners) {
      if (shown.length >= SHOWN_AT_ONCE) break;
      const live = await this.liveTarget(banner, now);
      if (!live) continue;
      if (await this.rewards.eligibility(this.prisma, userId, banner, now)) continue;
      shown.push(this.publicBanner(banner, live));
    }
    return shown;
  }

  /** Counters only; a missing banner is ignored. */
  async record(id: string, type: keyof typeof EVENT_FIELDS) {
    await this.prisma.homeBanner.updateMany({ where: { id }, data: { [EVENT_FIELDS[type]]: { increment: 1 } } });
    return { success: true };
  }

  async create(dto: CreateBannerDto, actor: { userId: string; name?: string }) {
    await this.check(dto);
    return this.prisma.homeBanner.create({ data: { ...(this.toData(dto) as Prisma.HomeBannerUncheckedCreateInput), createdById: actor.userId, createdByName: actor.name ?? null } });
  }

  async update(id: string, dto: UpdateBannerDto) {
    const banner = await this.find(id);
    await this.check({
      target: banner.target,
      tripId: banner.tripId,
      packageIds: banner.packageIds,
      rewardType: banner.rewardType,
      rewardValue: Number(banner.rewardValue),
      startsAt: banner.startsAt.toISOString(),
      endsAt: banner.endsAt.toISOString(),
      ...dto,
    });
    return this.prisma.homeBanner.update({ where: { id }, data: this.toData(dto) });
  }

  async remove(id: string) {
    await this.find(id);
    await this.prisma.homeBanner.delete({ where: { id } });
    return { success: true };
  }

  /** What the banner opens, still on sale; nothing when it no longer is, so the banner is held back. */
  private async liveTarget(banner: HomeBanner, now: Date) {
    if (banner.target === 'TRIP') {
      if (!banner.tripId) return null;
      const trip = await this.prisma.trip.findUnique({ where: { id: banner.tripId }, select: TRIP_SELECT });
      return trip && trip.tripStatus === 'PUBLISHED' && trip.departureTime > now ? { trip, packageIds: [] as string[] } : null;
    }
    if (banner.target === 'PACKAGE' || banner.target === 'PACKAGES') {
      // Fixed packages hidden from customers in the settings: the banner leading to them is held back too.
      if (!(await this.appSettings.flag('appShowFixedPackages'))) return null;
      const packages = await this.prisma.package.findMany({ where: { id: { in: banner.packageIds }, status: 'PUBLISHED' }, select: { id: true } });
      return packages.length ? { trip: null, packageIds: packages.map((row) => row.id) } : null;
    }
    return { trip: null, packageIds: [] as string[] };
  }

  private publicBanner(banner: HomeBanner, live: { trip: { id: string; origin: string; destination: string; departureTime: Date } | null; packageIds: string[] }) {
    return {
      id: banner.id,
      title: banner.title,
      body: banner.body,
      ctaLabel: banner.ctaLabel,
      translations: banner.translations,
      imageUrl: banner.imageUrl,
      target: banner.target,
      trip: live.trip && { id: live.trip.id, origin: live.trip.origin, destination: live.trip.destination, departureTime: live.trip.departureTime },
      packageIds: live.packageIds,
      rewardType: banner.rewardType,
      rewardValue: Number(banner.rewardValue),
      creditValidDays: banner.creditValidDays,
      startsAt: banner.startsAt,
      endsAt: banner.endsAt,
    };
  }

  private async find(id: string) {
    const banner = await this.prisma.homeBanner.findUnique({ where: { id } });
    if (!banner) throw new NotFoundException('البانر غير موجود');
    return banner;
  }

  private async check(dto: Partial<CreateBannerDto>) {
    if (dto.startsAt && dto.endsAt && new Date(dto.endsAt) <= new Date(dto.startsAt)) throw new BadRequestException('وقت نهاية البانر يجب أن يكون بعد بدايته');
    if (dto.target === 'TRIP') {
      if (!dto.tripId) throw new BadRequestException('اختر الرحلة التي يعرضها البانر');
      const trip = await this.prisma.trip.findUnique({ where: { id: dto.tripId }, select: { id: true } });
      if (!trip) throw new BadRequestException('الرحلة المختارة غير موجودة');
    }
    if (dto.target === 'PACKAGE' || dto.target === 'PACKAGES') {
      const ids = dto.packageIds ?? [];
      if (!ids.length) throw new BadRequestException('اختر الباقة التي يعرضها البانر');
      if (dto.target === 'PACKAGE' && ids.length !== 1) throw new BadRequestException('اختر باقة واحدة، أو اجعل البانر لعدة باقات');
      const found = await this.prisma.package.count({ where: { id: { in: ids } } });
      if (found !== new Set(ids).size) throw new BadRequestException('إحدى الباقات المختارة غير موجودة');
    }
    if (dto.rewardType && dto.rewardType !== 'NONE') {
      const value = Number(dto.rewardValue ?? 0);
      if (!(value > 0)) throw new BadRequestException('أدخل قيمة المكافأة');
      if (dto.rewardType === 'PERCENT' && value > 100) throw new BadRequestException('نسبة الخصم لا تزيد على 100%');
      if (dto.rewardType === 'POINTS' && !Number.isInteger(value)) throw new BadRequestException('عدد النقاط يكون رقمًا صحيحًا');
    }
    if (dto.filters) assertAudienceFilters(cleanFilters(dto.filters));
  }

  private toData(dto: Partial<CreateBannerDto>): Prisma.HomeBannerUncheckedUpdateInput {
    const date = (value?: string) => (value === undefined ? undefined : new Date(value));
    const text = (value?: string | null) => (value === undefined ? undefined : trimmed(value));
    const target = dto.target;
    return {
      title: dto.title?.trim(),
      body: text(dto.body),
      ctaLabel: text(dto.ctaLabel),
      translations: dto.translations === undefined ? undefined : cleanTranslations(dto.translations),
      imageUrl: dto.imageUrl,
      target,
      // Only what the chosen target uses is kept.
      tripId: target === undefined ? (dto.tripId === undefined ? undefined : dto.tripId || null) : target === 'TRIP' ? dto.tripId || null : null,
      packageIds: target === undefined ? dto.packageIds : target === 'PACKAGE' || target === 'PACKAGES' ? [...new Set(dto.packageIds ?? [])] : [],
      filters: dto.filters === undefined ? undefined : (cleanFilters(dto.filters) as Prisma.InputJsonValue),
      rewardType: dto.rewardType,
      rewardValue: dto.rewardType === 'NONE' ? 0 : dto.rewardValue,
      creditValidDays: dto.rewardType !== undefined && dto.rewardType !== 'PROMO_CREDIT' ? null : dto.creditValidDays === undefined ? undefined : dto.creditValidDays ?? null,
      perUserLimit: dto.perUserLimit === undefined ? undefined : dto.perUserLimit ?? null,
      maxUses: dto.maxUses === undefined ? undefined : dto.maxUses ?? null,
      startsAt: date(dto.startsAt),
      endsAt: date(dto.endsAt),
      priority: dto.priority,
      isActive: dto.isActive,
    };
  }
}

@ApiTags('Banners')
@Controller('banners')
@ApiBearerAuth()
class BannersController {
  constructor(private banners: BannersService) {}

  @Get('active')
  @ApiOperation({ summary: 'Home banners this customer may see now, best first' })
  active(@Req() req) {
    return this.banners.active(req.user.userId);
  }

  @Post(':id/events')
  @HttpCode(200)
  @SkipAudit()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: 'Count a view or a tap of a banner' })
  record(@Param('id') id: string, @Body() dto: BannerEventDto) {
    return this.banners.record(id, dto.type);
  }

  @Get()
  @RequirePermission('offers.manage')
  @ApiOperation({ summary: 'List home banners with their figures' })
  getAll() {
    return this.banners.getAll();
  }

  @Get('options')
  @RequirePermission('offers.manage')
  @ApiOperation({ summary: 'Trips, packages and audience choices for a banner' })
  options() {
    return this.banners.options();
  }

  @Post('audience')
  @HttpCode(200)
  @SkipAudit()
  @RequirePermission('offers.manage')
  @ApiOperation({ summary: 'Count the customers a banner reaches' })
  audience(@Body() dto: BannerAudienceDto) {
    return this.banners.audience(dto.filters);
  }

  @Post()
  @RequirePermission('offers.manage')
  @ApiOperation({ summary: 'Create home banner' })
  create(@Req() req, @Body() dto: CreateBannerDto) {
    return this.banners.create(dto, req.user);
  }

  @Put(':id')
  @RequirePermission('offers.manage')
  @ApiOperation({ summary: 'Update home banner' })
  update(@Param('id') id: string, @Body() dto: UpdateBannerDto) {
    return this.banners.update(id, dto);
  }

  @Delete(':id')
  @RequirePermission('offers.delete')
  @ApiOperation({ summary: 'Delete home banner' })
  remove(@Param('id') id: string) {
    return this.banners.remove(id);
  }
}

@Module({
  imports: [MessagingModule],
  controllers: [BannersController],
  providers: [BannersService],
})
export class BannersModule {}
