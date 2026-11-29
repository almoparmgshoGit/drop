import { Controller, Get, Post, Put, Delete, Param, Query, Body } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, PartialType } from '@nestjs/swagger';
import { IsArray, IsBoolean, IsDateString, IsEnum, IsInt, IsNumber, IsOptional, IsString, Length, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { Type } from 'class-transformer';
import { PackageKind, PackageRepeat, PackageStatus, RoomType } from '@prisma/client';
import { PackagesService } from './packages.service';
import { Public, RequirePermission } from '../../common/decorators/auth.decorators';

export class CreatePackageDto {
  @IsString()
  @Length(2, 150)
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  /** FIXED: the company's package sold on its trips. CUSTOM: the customer picks the trips and pays the nights. */
  @IsOptional()
  @IsEnum(PackageKind)
  kind?: PackageKind;

  /** A custom package has no group totals: it is priced from its trips and its nights. */
  @ValidateIf((dto) => dto.kind !== 'CUSTOM')
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1, { message: 'سعر الباقة يجب أن يكون أكبر من صفر' })
  @Max(1000000)
  price: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  origin?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  destination?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  hotelId?: string;

  /** A bed in a shared room, per person per night. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100000)
  nightlyBedPrice?: number | null;

  /** A private room per night. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100000)
  nightlyRoomPrice?: number | null;

  /** The earliest hour, Riyadh time, an outbound may leave at. */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(23)
  minDepartureHour?: number;

  /** The total for two people together. Left out, it is the one-person price twice. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1, { message: 'سعر الباقة لشخصين يجب أن يكون أكبر من صفر' })
  @Max(1000000)
  price2?: number;

  /** The total for three people together. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1, { message: 'سعر الباقة لثلاثة أشخاص يجب أن يكون أكبر من صفر' })
  @Max(1000000)
  price3?: number;

  /** The total for four people together. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1, { message: 'سعر الباقة لأربعة أشخاص يجب أن يكون أكبر من صفر' })
  @Max(1000000)
  price4?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  nights?: number;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  type?: string;

  @IsOptional()
  @IsDateString()
  startDate?: string;

  @IsOptional()
  @IsDateString()
  endDate?: string;

  @IsOptional()
  @IsEnum(PackageStatus)
  status?: PackageStatus;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  terms?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  images?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  serviceIds?: string[];

  /** A fixed package's repeat: the trips leaving on its weekday are put on it, each with its return. */
  @IsOptional()
  @IsEnum(PackageRepeat)
  repeatEvery?: PackageRepeat;

  /** 0 Sunday … 6 Saturday. */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(6)
  repeatWeekday?: number | null;

  /** Monthly and yearly: 1 to 4, or 5 for the month's last such weekday. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(5)
  repeatWeekOfMonth?: number | null;

  /** Yearly: the month, 1 to 12. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(12)
  repeatMonth?: number | null;
}

export class UpdatePackageDto extends PartialType(CreatePackageDto) {}

export class PackageSearchQuery {
  @IsOptional() @IsString() @MaxLength(100) origin?: string;
  @IsOptional() @IsString() @MaxLength(100) destination?: string;
  @IsOptional() @IsString() @MaxLength(20) date?: string;
}

export class CustomJourneyQuery {
  @IsOptional() @IsString() @MaxLength(100) origin?: string;
  @IsOptional() @IsString() @MaxLength(100) destination?: string;
  /** How many travel: only trips with seats for all of them are listed. */
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(20) persons?: number;
}

export class CustomPreviewDto {
  @IsString() @Length(1, 60) packageId: string;
  @IsString() @Length(1, 60) outboundTripId: string;
  @IsString() @Length(1, 60) returnTripId: string;
  @IsInt() @Min(1) @Max(20) persons: number;
  @IsOptional() @IsEnum(RoomType) roomChoice?: RoomType;
  @IsOptional() @IsBoolean() withoutHousing?: boolean;
}

/** A fixed package's departure: the outbound, the trip back, and the stay's nights (the outbound's own when left out). */
export class PackageDepartureDto {
  @IsString() @Length(1, 60) outboundTripId: string;
  @IsString() @Length(1, 60) returnTripId: string;
  @IsOptional() @IsInt() @Min(0) @Max(60) nights?: number;
}

class NextPackageQuery {
  @IsOptional() @IsString() @MaxLength(100) origin?: string;
  @IsOptional() @IsString() @MaxLength(100) destination?: string;
  @IsOptional() @IsString() @MaxLength(20) after?: string;
}

@ApiTags('Packages')
@Controller('packages')
export class PackagesController {
  constructor(private packagesService: PackagesService) {}

  @Public()
  @Get()
  @ApiOperation({ summary: 'Published packages that have a bookable trip matching the search, with only those trips' })
  async getPublishedPackages(@Query() query: PackageSearchQuery) {
    return this.packagesService.getPublishedPackages(query);
  }

  @Public()
  @Get('custom')
  @ApiOperation({ summary: 'Published packages the customer builds, on the searched route' })
  async getCustomPackages(@Query() query: PackageSearchQuery) {
    return this.packagesService.getCustomPackages(query);
  }

  @Public()
  @Get('custom/routes')
  @ApiOperation({ summary: 'Routes a package can be built on now: a published custom package with outbound and return trips on sale' })
  async getCustomRoutes() {
    return this.packagesService.getCustomRoutes();
  }

  @Public()
  @Get('custom/journey')
  @ApiOperation({ summary: 'Hotels and the outbound and return days with seats, for building a package on a route' })
  async getCustomJourney(@Query() query: CustomJourneyQuery) {
    return this.packagesService.getCustomJourney(query);
  }

  @Public()
  @Post('custom/preview')
  @ApiOperation({ summary: 'Price a package the customer is building, before seats are picked' })
  async previewCustomPackage(@Body() dto: CustomPreviewDto) {
    return this.packagesService.previewCustomPackage(dto);
  }

  @Public()
  @Get('next-available')
  @ApiOperation({ summary: 'Next departure on a route that belongs to a published package and still has seats' })
  async getNextAvailable(@Query() query: NextPackageQuery) {
    return this.packagesService.getNextAvailableDate(query);
  }

  @Get('admin/all')
  @RequirePermission('packages.view', 'trips.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get every package for management' })
  async getAllPackagesAdmin() {
    return this.packagesService.getAllPackagesAdmin();
  }

  @Public()
  @Get(':id')
  @ApiOperation({ summary: 'Get published package by ID' })
  async getPackageById(@Param('id') id: string) {
    return this.packagesService.getPublishedPackageById(id);
  }

  @Post()
  @RequirePermission('packages.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create new package' })
  async createPackage(@Body() dto: CreatePackageDto) {
    return this.packagesService.createPackage(dto);
  }

  @Put(':id')
  @RequirePermission('packages.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update package' })
  async updatePackage(@Param('id') id: string, @Body() dto: UpdatePackageDto) {
    return this.packagesService.updatePackage(id, dto);
  }

  @Put(':id/departures')
  @RequirePermission('packages.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Put a trip on a fixed package with its return trip and nights, or change them' })
  async setDeparture(@Param('id') id: string, @Body() dto: PackageDepartureDto) {
    return this.packagesService.setDeparture(id, dto);
  }

  @Post(':id/repeat/apply')
  @RequirePermission('packages.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: "Put the trips on the package's repeat days on it now, each with its return" })
  async applyRepeat(@Param('id') id: string) {
    return this.packagesService.applyRepeat(id);
  }

  @Delete(':id/departures/:tripId')
  @RequirePermission('packages.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Take a trip off a fixed package' })
  async removeDeparture(@Param('id') id: string, @Param('tripId') tripId: string) {
    return this.packagesService.removeDeparture(id, tripId);
  }

  @Delete(':id')
  @RequirePermission('packages.delete')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Delete package' })
  async deletePackage(@Param('id') id: string) {
    return this.packagesService.deletePackage(id);
  }
}
