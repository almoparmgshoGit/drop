import { Body, Controller, Get, Module, Param, Post, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { CashModule } from '../cash/cash.module';
import { TripStatusModule } from '../trip-status/trip-status.module';
import { OpsCollectDto, OpsCommandDto, OpsDayQuery, OpsMovePointDto, OpsNotifyDto, OpsPointsDto, OpsPointsNotifyDto } from './operations.dto';
import { OperationsService } from './operations.service';

@ApiTags('Operations room')
@ApiBearerAuth()
@Controller('operations')
export class OperationsController {
  constructor(private readonly ops: OperationsService) {}

  @Get('day')
  @RequirePermission('trips.view', 'trips.manage')
  @ApiOperation({ summary: "A day's trips as the operations room sees them: state, boarding, money owed and incidents" })
  day(@Req() req, @Query() query: OpsDayQuery) {
    return this.ops.day(req.user, query.date);
  }

  @Get('trips/:id')
  @RequirePermission('trips.view', 'trips.manage')
  @ApiOperation({ summary: 'The control room of one trip: tracking, boarding list, money on the bus, actions and log' })
  control(@Req() req, @Param('id') id: string) {
    return this.ops.control(req.user, id);
  }

  @Post('trips/:id/commands')
  @RequirePermission('trips.start')
  @ApiOperation({ summary: 'A command from the room: status commands run through the trip status, the rest reach the crew' })
  command(@Req() req, @Param('id') id: string, @Body() dto: OpsCommandDto) {
    return this.ops.command(req.user, id, dto);
  }

  @Get('trips/:id/points')
  @RequirePermission('trips.view', 'trips.manage')
  @ApiOperation({ summary: "A trip's gathering points with who boards at each, the bookings without one, and points used before to pick from" })
  pointsSheet(@Req() req, @Param('id') id: string) {
    return this.ops.pointsSheet(req.user, id);
  }

  @Get('trips/:id/points/sources')
  @RequirePermission('trips.manage')
  @ApiOperation({ summary: 'Earlier trips on the same route with their gathering points, to copy from' })
  pointSources(@Req() req, @Param('id') id: string) {
    return this.ops.pointSources(req.user, id);
  }

  @Put('trips/:id/points')
  @RequirePermission('trips.manage')
  @ApiOperation({ summary: "Save a trip's gathering points in place; riders of a removed point move where the office chose" })
  savePoints(@Req() req, @Param('id') id: string, @Body() dto: OpsPointsDto) {
    return this.ops.savePoints(req.user, id, dto);
  }

  @Post('trips/:id/points/move')
  @RequirePermission('bookings.edit')
  @ApiOperation({ summary: 'Put bookings at one of the trip gathering points (place riders without one, or move a no-show)' })
  movePoint(@Req() req, @Param('id') id: string, @Body() dto: OpsMovePointDto) {
    return this.ops.movePoint(req.user, id, dto);
  }

  @Post('trips/:id/points/notify')
  @RequirePermission('notifications.send', 'trips.start')
  @ApiOperation({ summary: 'Send each rider who has not boarded their own gathering point: place, times and map link' })
  notifyPoints(@Req() req, @Param('id') id: string, @Body() dto: OpsPointsNotifyDto) {
    return this.ops.notifyPoints(req.user, id, dto);
  }

  @Get('notify-options')
  @RequirePermission('notifications.send', 'trips.start')
  @ApiOperation({ summary: 'Which channels a trip notice can go out on right now' })
  notifyOptions() {
    return this.ops.notifyOptions();
  }

  @Post('trips/:id/notify')
  @RequirePermission('notifications.send', 'trips.start')
  @ApiOperation({ summary: "Notify a trip's riders (all, boarded, not boarded) or its crew, on the chosen channels" })
  notify(@Req() req, @Param('id') id: string, @Body() dto: OpsNotifyDto) {
    return this.ops.notify(req.user, id, dto);
  }

  @Post('trips/:id/collect')
  @RequirePermission('collections.collect')
  @ApiOperation({ summary: "Record money the trip's supervisor took on the bus; cash stays their custody until handed in" })
  collect(@Req() req, @Param('id') id: string, @Body() dto: OpsCollectDto) {
    return this.ops.collect(req.user, id, dto);
  }

  @Get('custody')
  @RequirePermission('collections.view')
  @ApiOperation({ summary: "Each trip custodian's collections for the day and the cash still in their hands" })
  custody(@Req() req, @Query() query: OpsDayQuery) {
    return this.ops.custody(req.user, query.date);
  }

  @Get('custody/:holderId')
  @RequirePermission('collections.view')
  @ApiOperation({ summary: "A custodian's cash collections waiting to be handed in" })
  pending(@Req() req, @Param('holderId') holderId: string) {
    return this.ops.pendingCustody(holderId, req.user);
  }

  @Post('custody/:holderId/handover')
  @RequirePermission('collections.collect')
  @ApiOperation({ summary: "Receive a custodian's cash into the caller's own open cashier box" })
  handover(@Req() req, @Param('holderId') holderId: string) {
    return this.ops.handover(req.user, holderId);
  }

  @Get('incidents')
  @RequirePermission('trips.view', 'reports.view')
  @ApiOperation({ summary: "Crew reports, customer complaints and system alerts on a day's trips, plus every report still open" })
  incidents(@Req() req, @Query() query: OpsDayQuery) {
    return this.ops.incidents(req.user, query.date);
  }
}

@Module({
  imports: [CashModule, TripStatusModule],
  controllers: [OperationsController],
  providers: [OperationsService],
})
export class OperationsModule {}
