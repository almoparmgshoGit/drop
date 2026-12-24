import { Controller, ForbiddenException, Get, Header, Post, Put, Delete, Param, Query, Body, Req, StreamableFile, UploadedFiles, UseInterceptors } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { TripMergeService } from './trip-merge.service';
import { UpdateTemplateDto } from '../notifications/notifications.module';
import { MAX_PUBLIC_IMAGE_BYTES, MAX_PUBLIC_IMAGES_PER_UPLOAD, TripsService, UploadedImage } from './trips.service';
import { AdminOccupancyQuery, AdminTripsQuery, CreateTripDto, DuplicateTripDto, OpenReverseTripDto, ReverseTripsQuery, RouteTemplateDto, SeriesMonthDto, StopSeriesDto, UpdateTripDto } from './trips.dto';
import { Public, RequirePermission } from '../../common/decorators/auth.decorators';
import { OperationsBoardService } from './operations-board.service';
import { OperationsBoardQuery, TripAvailabilityQuery } from './operations-board.dto';

class TripSearchQuery {
  @IsOptional() @IsString() @MaxLength(100) origin?: string;
  @IsOptional() @IsString() @MaxLength(100) destination?: string;
  @IsOptional() @IsString() @MaxLength(20) date?: string;
  @IsOptional() @IsString() @MaxLength(40) busType?: string;
  @IsOptional() @IsString() @MaxLength(40) bookingType?: string;
  @IsOptional() @IsString() @MaxLength(60) packageId?: string;
}

class AppTripSearchQuery extends TripSearchQuery {
  /** "true" for a round trip on transport: each outbound comes with its linked trip back. */
  @IsOptional() @IsIn(['true', 'false']) pairedReturn?: string;
}

class NextAvailableQuery extends AppTripSearchQuery {
  @IsOptional() @IsString() @MaxLength(20) after?: string;
  /** How many travel together, so the day offered has seats for all of them. */
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(50) passengers?: number;
}

class NearbyTripsQuery extends AppTripSearchQuery {
  /** The day searched: the days around it are listed, it is left out. */
  @IsOptional() @IsString() @MaxLength(20) around?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(50) passengers?: number;
}

class AssignCrewDto {
  /** Empty takes the bus off the trip; left out keeps it. */
  @IsOptional()
  @IsString()
  busId?: string | null;

  /** The first is the primary driver. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  driverIds?: string[];

  /** The first is the primary supervisor. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  supervisorIds?: string[];
}

class CancelTripDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;

  /** Needed to cancel a reverse that a round trip's passengers are riding back on: they have to be looked after by hand. */
  @IsOptional()
  @IsBoolean()
  acknowledgeReturning?: boolean;
}

const MERGE_KINDS = ['TRIP_ONLY', 'WITH_RETURN', 'KEEP_RETURN'] as const;

/** دمج رحلتين: the choices of the merge page, the same for its preview and the merge. */
class TripMergeQuery {
  @IsString()
  targetId: string;

  @IsIn(MERGE_KINDS)
  kind: (typeof MERGE_KINDS)[number];

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(30)
  familyRows?: number;

  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  soloWomanRule?: boolean;
}

class TripMergeDto extends TripMergeQuery {
  @IsOptional()
  @IsIn(['TARGET', 'SOURCE'])
  money?: 'TARGET' | 'SOURCE';

  /** Traveller id → seat, as the employee arranged them on the preview's map. */
  @IsOptional()
  @IsObject()
  seats?: Record<string, string>;

  @IsOptional()
  @IsObject()
  returnSeats?: Record<string, string>;

  @IsOptional()
  @IsObject()
  notify?: Record<string, unknown>;
}

@ApiTags('Trips')
@Controller('trips')
export class TripsController {
  constructor(
    private tripsService: TripsService,
    private operationsBoard: OperationsBoardService,
    private merges: TripMergeService,
  ) {}

  @Public()
  @Get('search')
  @ApiOperation({ summary: 'Search upcoming published trips' })
  async searchTrips(@Query() query: AppTripSearchQuery) {
    return this.tripsService.searchTrips({ ...query, pairedReturn: query.pairedReturn === 'true' });
  }

  @Public()
  @Get('search-options')
  @ApiOperation({ summary: 'Trip types, departure cities and routes currently on sale, for the app search' })
  async searchOptions() {
    return this.tripsService.searchOptions();
  }

  @Public()
  @Get('next-available')
  @ApiOperation({ summary: 'Next departure that still has seats for a route' })
  async getNextAvailable(@Query() query: NextAvailableQuery) {
    return this.tripsService.getNextAvailableDate({ ...query, pairedReturn: query.pairedReturn === 'true' });
  }

  @Public()
  @Get('nearby')
  @ApiOperation({ summary: 'Bookable trips on the days around the one searched, for more choices in the app' })
  async getNearby(@Query() query: NearbyTripsQuery) {
    return this.tripsService.getNearbyTrips({ ...query, pairedReturn: query.pairedReturn === 'true' });
  }

  @Get('admin/all')
  @RequirePermission('trips.view', 'trips.manage', 'bookings.view', 'manifests.view', 'hotels.view', 'loyalty.view')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get all trips for admin management' })
  async getAllAdminTrips(@Req() req, @Query() query: AdminTripsQuery) {
    return this.tripsService.getAllAdminTrips(req.user, query);
  }

  @Get('admin/occupancy')
  @RequirePermission('trips.view', 'trips.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Occupancy of executed trips (last 30 days) and of the next 30 days, from the shared metrics' })
  async getAdminOccupancy(@Req() req, @Query() query: AdminOccupancyQuery) {
    return this.tripsService.getAdminOccupancy(req.user, query);
  }

  @Get('admin/reverse')
  @RequirePermission('trips.view', 'trips.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Upcoming trips with a reverse trip on their remaining seats' })
  async getReverseTrips(@Req() req, @Query() query: ReverseTripsQuery) {
    return this.tripsService.getReverseTrips(query.range, req.user);
  }

  @Get('admin/reverse/alerts')
  @RequirePermission('trips.view', 'trips.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Ways there without a way back, and open ways back the app does not show' })
  async getReverseAlerts(@Req() req) {
    return this.tripsService.getReverseAlerts(req.user);
  }

  @Get('admin/availability')
  @RequirePermission('trips.view', 'trips.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Buses and crew already on another trip, or on approved leave, between start and end' })
  async getAvailability(@Query() query: TripAvailabilityQuery) {
    return this.operationsBoard.availability(query);
  }

  @Get('admin/board')
  @RequirePermission('trips.view', 'trips.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Operations board: trips of the given Riyadh days per bus, driver and supervisor, with their clashes' })
  async getOperationsBoard(@Req() req, @Query() query: OperationsBoardQuery) {
    return this.operationsBoard.board(req.user, query);
  }

  @Get('admin/branch-filter')
  @RequirePermission('trips.view', 'trips.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Branches the trips pages filter by: a branch shows the trips leaving from its city' })
  async getTripBranchFilter(@Req() req) {
    return this.tripsService.getTripBranchFilter(req.user);
  }

  @Get('series/month-plan')
  @RequirePermission('trips.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: "How many drafts generating a month's weekly schedules would make, without making them" })
  async previewSeriesMonth(@Req() req, @Query() query: SeriesMonthDto) {
    return this.tripsService.generateSeriesMonth(query.month, req.user, true);
  }

  @Post('series/generate-month')
  @RequirePermission('trips.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Draft every running weekly schedule on all its weekdays of a month, skipping days it already has' })
  async generateSeriesMonth(@Req() req, @Body() dto: SeriesMonthDto) {
    return this.tripsService.generateSeriesMonth(dto.month, req.user);
  }

  @Post('series/far-drafts/delete')
  @RequirePermission('trips.delete')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin only: delete unbooked weekly drafts beyond next month, left by the old year-ahead drafting' })
  async deleteFarFutureDrafts(@Req() req) {
    // Deleting trips in bulk is the admin's call alone, not every trip manager's.
    if (req.user.role !== 'ADMIN') throw new ForbiddenException('هذا الإجراء لمدير النظام فقط');
    return this.tripsService.deleteFarFutureDrafts();
  }

  @Post('series/:seriesId/publish')
  @RequirePermission('trips.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: "Publish a weekly schedule's upcoming drafts" })
  async publishSeries(@Req() req, @Param('seriesId') seriesId: string) {
    return this.tripsService.publishSeries(seriesId, req.user);
  }

  @Post('series/:seriesId/stop')
  @RequirePermission('trips.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Stop drafting a weekly schedule, optionally removing its unpublished drafts' })
  async stopSeries(@Req() req, @Param('seriesId') seriesId: string, @Body() dto: StopSeriesDto) {
    return this.tripsService.stopSeries(seriesId, dto.deleteDrafts, req.user);
  }

  @Get('admin/bus-rent')
  @RequirePermission('trips.manage', 'buses.rates')
  @ApiOperation({ summary: "The rent a bus's settings give a route (one way and round trip), for the trip form" })
  busRentQuote(@Query() query: { busId?: string; origin?: string; destination?: string }) {
    return this.tripsService.busRentQuote(query);
  }

  @Get('admin/route-templates')
  @RequirePermission('trips.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Saved multi-city routes for the trip form' })
  routeTemplates() {
    return this.tripsService.routeTemplates();
  }

  @Post('admin/route-templates')
  @RequirePermission('trips.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Save a multi-city route as a template (a name already saved is replaced)' })
  saveRouteTemplate(@Req() req, @Body() dto: RouteTemplateDto) {
    return this.tripsService.saveRouteTemplate(dto, req.user?.name);
  }

  @Delete('admin/route-templates/:templateId')
  @RequirePermission('trips.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Delete a saved route' })
  deleteRouteTemplate(@Param('templateId') templateId: string) {
    return this.tripsService.deleteRouteTemplate(templateId);
  }

  @Get('admin/merge/message')
  @RequirePermission('trips.merge')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'دمج رحلتين: the customers\' message (AR/EN/UR) with its variables and WhatsApp state' })
  mergeMessage() {
    return this.merges.message();
  }

  @Put('admin/merge/message')
  @RequirePermission('trips.merge')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'دمج رحلتين: change the customers\' message from the merge page' })
  saveMergeMessage(@Body() dto: UpdateTemplateDto) {
    return this.merges.saveMessage(dto);
  }

  @Get('admin/:id/merge/candidates')
  @RequirePermission('trips.merge')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'دمج رحلتين: the trips this one may be merged into' })
  async mergeCandidates(@Req() req, @Param('id') id: string) {
    await this.tripsService.getAdminTripById(req.user, id);
    return this.merges.candidates(id);
  }

  @Get('admin/:id/merge/preview')
  @RequirePermission('trips.merge')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'دمج رحلتين: the checks and the seat plan, without merging' })
  async mergePreview(@Req() req, @Param('id') id: string, @Query() query: TripMergeQuery) {
    await this.tripsService.getAdminTripById(req.user, id);
    await this.tripsService.getAdminTripById(req.user, query.targetId);
    return this.merges.preview(id, query);
  }

  @Post('admin/:id/merge/preview')
  @RequirePermission('trips.merge')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'دمج رحلتين: the preview again with the seats the employee moved on the map' })
  async mergePreviewWithSeats(@Req() req, @Param('id') id: string, @Body() dto: TripMergeDto) {
    await this.tripsService.getAdminTripById(req.user, id);
    await this.tripsService.getAdminTripById(req.user, dto.targetId);
    return this.merges.preview(id, dto as never);
  }

  @Post('admin/:id/merge')
  @RequirePermission('trips.merge')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'دمج رحلتين: moves the trip\'s passengers into another and frees its bus' })
  async merge(@Req() req, @Param('id') id: string, @Body() dto: TripMergeDto) {
    await this.tripsService.getAdminTripById(req.user, id);
    await this.tripsService.getAdminTripById(req.user, dto.targetId);
    return this.merges.merge({ userId: req.user.userId, name: req.user.name ?? null }, id, dto as never);
  }

  @Get('admin/:id/merges')
  @RequirePermission('trips.view', 'trips.manage', 'trips.merge')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'The merges into and out of this trip' })
  async tripMerges(@Req() req, @Param('id') id: string) {
    await this.tripsService.getAdminTripById(req.user, id);
    return this.merges.forTrip(id);
  }

  @Post('admin/merges/:mergeId/undo')
  @RequirePermission('trips.merge')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Undo a merge: everyone back to their trip and seats, until the bus leaves' })
  async undoMerge(@Req() req, @Param('mergeId') mergeId: string) {
    const merge = await this.merges.details(mergeId);
    await this.tripsService.getAdminTripById(req.user, merge.targetTripId);
    return this.merges.undo({ userId: req.user.userId, name: req.user.name ?? null }, mergeId);
  }

  @Get('admin/:id')
  @RequirePermission('trips.view', 'trips.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get any trip with staff details' })
  async getAdminTripById(@Req() req, @Param('id') id: string) {
    return this.tripsService.getAdminTripById(req.user, id);
  }

  @Post('images')
  @RequirePermission('trips.manage', 'buses.manage', 'hotels.manage', 'offers.manage', 'loyalty.manage', 'settings.manage', 'website.content', 'website.settings')
  @UseInterceptors(FilesInterceptor('images', MAX_PUBLIC_IMAGES_PER_UPLOAD, { limits: { fileSize: MAX_PUBLIC_IMAGE_BYTES } }))
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Store photos for trips, buses, hotels and the brand logos; the returned URLs go on the trip, bus or hotel' })
  async uploadImages(@Req() req, @UploadedFiles() files?: UploadedImage[]) {
    return this.tripsService.saveImages(req.user.userId, files);
  }

  @Public()
  @Get('images/:id')
  // Helmet's default would stop the admin panel, on its own origin, from showing these.
  @Header('Cross-Origin-Resource-Policy', 'cross-origin')
  @Header('Cache-Control', 'public, max-age=31536000, immutable')
  @ApiOperation({ summary: 'Open a photo of a trip, bus or hotel' })
  async getImage(@Param('id') id: string) {
    const image = await this.tripsService.getImage(id);
    return new StreamableFile(Buffer.from(image.data), { type: image.mimeType, length: image.size });
  }

  @Public()
  @Get(':id')
  @ApiOperation({ summary: 'Get published trip details' })
  async getTripById(@Param('id') id: string, @Query('from') from?: string, @Query('packageId') packageId?: string, @Query('to') to?: string) {
    // The city the customer searched from: on a bus picking up from several areas, they see their area's points only.
    // From the packages tab, the trip as that package sells it; otherwise as an ordinary trip.
    return this.tripsService.getTripById(id, typeof from === 'string' ? from.slice(0, 100) : undefined, typeof packageId === 'string' && packageId ? packageId.slice(0, 60) : undefined, typeof to === 'string' && to ? to.slice(0, 100) : undefined);
  }

  @Post()
  @RequirePermission('trips.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create new trip' })
  async createTrip(@Req() req, @Body() dto: CreateTripDto) {
    return this.tripsService.createTrip(dto, req.user);
  }

  @Get(':id/crew')
  @RequirePermission('trips.manage', 'trips.crew')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'The bus, drivers and supervisors of a trip and its convoy, with the buses to pick from' })
  async crewSheet(@Param('id') id: string) {
    return this.tripsService.crewSheet(id);
  }

  @Put(':id/crew')
  @RequirePermission('trips.manage', 'trips.crew')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Assign the bus, drivers and supervisors of one trip (one bus of a convoy)' })
  async assignCrew(@Req() req, @Param('id') id: string, @Body() dto: AssignCrewDto) {
    return this.tripsService.assignCrew(id, dto, req.user);
  }

  @Put(':id')
  @RequirePermission('trips.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update trip' })
  async updateTrip(@Req() req, @Param('id') id: string, @Body() dto: UpdateTripDto) {
    return this.tripsService.updateTrip(id, dto, req.user);
  }

  @Post(':id/duplicate')
  @RequirePermission('trips.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Copy a trip to a new departure as a draft without bookings' })
  async duplicateTrip(@Req() req, @Param('id') id: string, @Body() dto: DuplicateTripDto) {
    return this.tripsService.duplicateTrip(id, dto.departureTime, req.user);
  }

  @Post(':id/open-reverse')
  @RequirePermission('trips.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Open the reverse trip on the remaining seats' })
  async openReverseTrip(@Req() req, @Param('id') id: string, @Body() dto: OpenReverseTripDto) {
    return this.tripsService.openReverseTrip(id, dto, req.user);
  }

  @Post(':id/boarding/open')
  @RequirePermission('trips.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Open boarding now, ahead of its usual time' })
  async openBoardingNow(@Param('id') id: string) {
    return this.tripsService.setManualBoarding(id, true);
  }

  @Post(':id/boarding/reset')
  @RequirePermission('trips.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Return boarding to its usual time' })
  async resetBoarding(@Param('id') id: string) {
    return this.tripsService.setManualBoarding(id, false);
  }

  @Post(':id/cancel')
  @RequirePermission('trips.manage')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Cancel trip, free seats and refund its bookings to wallets' })
  async cancelTrip(@Req() req, @Param('id') id: string, @Body() dto: CancelTripDto) {
    return this.tripsService.cancelTrip(id, req.user.userId, dto.reason, dto.acknowledgeReturning);
  }

  @Delete(':id')
  @RequirePermission('trips.delete')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Delete trip without bookings' })
  async deleteTrip(@Param('id') id: string) {
    return this.tripsService.deleteTrip(id);
  }
}
