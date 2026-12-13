import { Body, Controller, Get, Module, Param, Post, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsObject, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { ManifestsService } from './manifests.service';

class SaveHousingSheetDto {
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  columns: string[];

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  note?: string;

  @IsOptional()
  @IsObject()
  passengerNotes?: Record<string, unknown>;
}

class InventoryTripsQuery {
  /** A Riyadh day, YYYY-MM-DD; today when left out. */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'التاريخ غير صحيح' })
  date?: string;
}

@ApiTags('Manifests')
@Controller('manifests')
@ApiBearerAuth()
class ManifestsController {
  constructor(private manifests: ManifestsService) {}

  /** The cashier program's «جرد الرحلة» picker. Declared before ':tripId' so the word is not read as a trip id. */
  @Get('inventory-trips')
  @RequirePermission('manifests.inventory', 'trip_accounts.view')
  @ApiOperation({ summary: "One day's trips for the trip inventory, with seats, account closing and crew custodies" })
  inventoryTrips(@Req() req, @Query() query: InventoryTripsQuery) {
    return this.manifests.inventoryTrips(req.user, query.date);
  }

  @Get(':tripId')
  @RequirePermission('manifests.view')
  @ApiOperation({ summary: 'Passenger, housing and seat sheets of a trip' })
  getManifest(@Req() req, @Param('tripId') tripId: string) {
    return this.manifests.getManifest(req.user, tripId);
  }

  @Post(':tripId/send-to-crew')
  @RequirePermission('manifests.view')
  @ApiOperation({ summary: 'Send the passenger list to the trip drivers and supervisors in the app, without phone numbers' })
  sendToCrew(@Req() req, @Param('tripId') tripId: string) {
    return this.manifests.sendToCrew(req.user, tripId);
  }

  @Put(':tripId/housing-sheet')
  @RequirePermission('hotels.book')
  @ApiOperation({ summary: 'Choose what the housing sheet sent to the hotel shows, and add notes to it' })
  saveHousingSheet(@Req() req, @Param('tripId') tripId: string, @Body() dto: SaveHousingSheetDto) {
    return this.manifests.saveHousingSheet(req.user, tripId, dto);
  }

  /** Opened from the trip's account: both legs of the journey in one sheet. */
  @Get(':tripId/journey-inventory')
  @RequirePermission('manifests.inventory', 'trip_accounts.view')
  @ApiOperation({ summary: 'Financial inventory of a whole DR journey: the way there and the way back together' })
  getJourneyInventory(@Req() req, @Param('tripId') tripId: string) {
    return this.manifests.getJourneyInventory(req.user, tripId);
  }

  @Get(':tripId/inventory')
  @RequirePermission('manifests.inventory')
  @ApiOperation({ summary: 'Financial inventory of a trip (Admin only)' })
  getInventory(@Req() req, @Param('tripId') tripId: string) {
    return this.manifests.getInventory(req.user, tripId);
  }
}

@Module({
  controllers: [ManifestsController],
  providers: [ManifestsService],
})
export class ManifestsModule {}
