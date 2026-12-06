import { Body, Controller, Delete, Get, Module, Param, Patch, Post, Put, Req, StreamableFile, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { CreateRoadStopDto, SaveRoadLogDto, UpdateRoadStopDto } from './trip-road-log.dto';
import { MAX_ROAD_PHOTO_BYTES, TripRoadLogService, UploadedRoadPhoto } from './trip-road-log.service';

const toDownload = (file: { data: Uint8Array; mimeType: string; size: number; fileName: string }) =>
  new StreamableFile(Buffer.from(file.data), {
    type: file.mimeType,
    length: file.size,
    // Always a download, so a crafted file can never run inside the API's origin.
    disposition: `attachment; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
  });

@ApiTags('Crew road log')
@Controller('crew')
@ApiBearerAuth()
export class CrewRoadLogController {
  constructor(private roadLog: TripRoadLogService) {}

  @Get('trips/:tripId/road-log')
  @RequirePermission('crew.trips')
  @ApiOperation({ summary: "The trip's road log (odometer, fuel left, actual times) and its rest and fuel stops" })
  read(@Req() req, @Param('tripId') tripId: string) {
    return this.roadLog.readForCrew(req.user, tripId);
  }

  @Put('trips/:tripId/road-log')
  @RequirePermission('crew.status')
  @ApiOperation({ summary: 'The crew writes the road log; open until the trip account is closed' })
  save(@Req() req, @Param('tripId') tripId: string, @Body() dto: SaveRoadLogDto) {
    return this.roadLog.saveLog(req.user, tripId, dto, 'crew');
  }

  @Post('trips/:tripId/road-log/photo')
  @RequirePermission('crew.status')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_ROAD_PHOTO_BYTES } }))
  @ApiOperation({ summary: 'The odometer photo at arrival; a new one replaces the old' })
  photo(@Req() req, @Param('tripId') tripId: string, @UploadedFile() file: UploadedRoadPhoto) {
    return this.roadLog.savePhoto(req.user, tripId, file, 'crew');
  }

  @Get('trips/:tripId/road-log/photo')
  @RequirePermission('crew.trips')
  @ApiOperation({ summary: 'Download the odometer photo' })
  async download(@Req() req, @Param('tripId') tripId: string) {
    return toDownload(await this.roadLog.photo(req.user, tripId, 'crew'));
  }

  @Post('trips/:tripId/road-stops')
  @RequirePermission('crew.status')
  @ApiOperation({ summary: 'Record a rest or fuel stop' })
  addStop(@Req() req, @Param('tripId') tripId: string, @Body() dto: CreateRoadStopDto) {
    return this.roadLog.addStop(req.user, tripId, dto, 'crew');
  }

  @Patch('trips/:tripId/road-stops/:stopId')
  @RequirePermission('crew.status')
  @ApiOperation({ summary: 'Correct a recorded stop' })
  updateStop(@Req() req, @Param('tripId') tripId: string, @Param('stopId') stopId: string, @Body() dto: UpdateRoadStopDto) {
    return this.roadLog.updateStop(req.user, tripId, stopId, dto, 'crew');
  }

  @Delete('trips/:tripId/road-stops/:stopId')
  @RequirePermission('crew.status')
  @ApiOperation({ summary: 'Remove a stop recorded by mistake' })
  deleteStop(@Req() req, @Param('tripId') tripId: string, @Param('stopId') stopId: string) {
    return this.roadLog.deleteStop(req.user, tripId, stopId, 'crew');
  }
}

@ApiTags('Trip road log')
@Controller('trip-road-log')
@ApiBearerAuth()
export class OfficeRoadLogController {
  constructor(private roadLog: TripRoadLogService) {}

  @Get(':tripId')
  @RequirePermission('trips.view', 'trips.manage', 'trips.start', 'trip_accounts.view')
  @ApiOperation({ summary: "A trip's road log and stops, as the driver recorded them" })
  read(@Param('tripId') tripId: string) {
    return this.roadLog.readForOffice(tripId);
  }

  @Get(':tripId/photo')
  @RequirePermission('trips.view', 'trips.manage', 'trips.start', 'trip_accounts.view')
  @ApiOperation({ summary: 'Download the odometer photo' })
  async download(@Req() req, @Param('tripId') tripId: string) {
    return toDownload(await this.roadLog.photo(req.user, tripId, 'office'));
  }

  @Put(':tripId')
  @RequirePermission('trips.start', 'trips.manage')
  @ApiOperation({ summary: 'The office corrects the road log, also after the account is closed' })
  save(@Req() req, @Param('tripId') tripId: string, @Body() dto: SaveRoadLogDto) {
    return this.roadLog.saveLog(req.user, tripId, dto, 'office');
  }

  @Post(':tripId/photo')
  @RequirePermission('trips.start', 'trips.manage')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_ROAD_PHOTO_BYTES } }))
  @ApiOperation({ summary: 'Replace the odometer photo' })
  photo(@Req() req, @Param('tripId') tripId: string, @UploadedFile() file: UploadedRoadPhoto) {
    return this.roadLog.savePhoto(req.user, tripId, file, 'office');
  }

  @Post(':tripId/stops')
  @RequirePermission('trips.start', 'trips.manage')
  @ApiOperation({ summary: 'Add a stop the driver did not record' })
  addStop(@Req() req, @Param('tripId') tripId: string, @Body() dto: CreateRoadStopDto) {
    return this.roadLog.addStop(req.user, tripId, dto, 'office');
  }

  @Patch(':tripId/stops/:stopId')
  @RequirePermission('trips.start', 'trips.manage')
  @ApiOperation({ summary: 'Correct a stop' })
  updateStop(@Req() req, @Param('tripId') tripId: string, @Param('stopId') stopId: string, @Body() dto: UpdateRoadStopDto) {
    return this.roadLog.updateStop(req.user, tripId, stopId, dto, 'office');
  }

  @Delete(':tripId/stops/:stopId')
  @RequirePermission('trips.start', 'trips.manage')
  @ApiOperation({ summary: 'Remove a stop' })
  deleteStop(@Req() req, @Param('tripId') tripId: string, @Param('stopId') stopId: string) {
    return this.roadLog.deleteStop(req.user, tripId, stopId, 'office');
  }
}

@Module({
  controllers: [CrewRoadLogController, OfficeRoadLogController],
  providers: [TripRoadLogService],
})
export class TripRoadLogModule {}
