import { Controller, Get, Param, Post, Put, Req, StreamableFile, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { CrewReadinessService, MAX_INSPECTION_PHOTO_BYTES, UploadedInspectionFile } from './crew-readiness.service';

@ApiTags('Crew readiness')
@Controller('crew/trips/:tripId')
@ApiBearerAuth()
export class CrewReadinessController {
  constructor(private readiness: CrewReadinessService) {}

  @Get('readiness')
  @RequirePermission('crew.trips')
  @ApiOperation({ summary: 'The crew readiness checklist of an assigned trip' })
  state(@Req() req, @Param('tripId') tripId: string) {
    return this.readiness.readiness(req.user, tripId);
  }

  @Post('readiness/manifest')
  @RequirePermission('crew.trips')
  @ApiOperation({ summary: 'The supervisor confirms receiving the passenger manifest' })
  manifest(@Req() req, @Param('tripId') tripId: string) {
    return this.readiness.confirmManifest(req.user, tripId);
  }

  @Post('readiness/custody')
  @RequirePermission('crew.trips')
  @ApiOperation({ summary: "The supervisor confirms receiving the trip's custody" })
  custody(@Req() req, @Param('tripId') tripId: string) {
    return this.readiness.confirmCustody(req.user, tripId);
  }

  @Post('readiness/confirm')
  @RequirePermission('crew.trips')
  @ApiOperation({ summary: 'The supervisor tells the office the crew is ready (informs only)' })
  confirm(@Req() req, @Param('tripId') tripId: string) {
    return this.readiness.confirmReady(req.user, tripId);
  }

  @Get('inspection')
  @RequirePermission('crew.trips')
  @ApiOperation({ summary: "The driver's photo check before the trip" })
  inspection(@Req() req, @Param('tripId') tripId: string) {
    return this.readiness.inspection(req.user, tripId);
  }

  @Put('inspection/:item')
  @RequirePermission('crew.trips')
  // Each request holds its photo in memory, so a burst is refused before it is read.
  @Throttle({ default: { limit: 12, ttl: 60_000 } })
  @UseInterceptors(FileInterceptor('photo', { limits: { fileSize: MAX_INSPECTION_PHOTO_BYTES } }))
  @ApiOperation({ summary: 'The driver photographs one inspection item (replaces an earlier photo)' })
  savePhoto(@Req() req, @Param('tripId') tripId: string, @Param('item') item: string, @UploadedFile() file: UploadedInspectionFile) {
    return this.readiness.savePhoto(req.user, tripId, item, file);
  }

  @Get('inspection/photos/:photoId')
  @RequirePermission('crew.trips')
  @ApiOperation({ summary: 'Fetch an inspection photo' })
  async photo(@Req() req, @Param('tripId') tripId: string, @Param('photoId') photoId: string) {
    const photo = await this.readiness.photo(req.user, tripId, photoId);
    return new StreamableFile(Buffer.from(photo.data), {
      type: photo.mimeType,
      length: photo.size,
      // Always a download, so a crafted file can never run inside the API's origin.
      disposition: `attachment; filename*=UTF-8''${encodeURIComponent(photo.fileName)}`,
    });
  }
}
