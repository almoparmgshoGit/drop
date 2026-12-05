import { Body, Controller, Get, Module, Param, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { CashModule } from '../cash/cash.module';
import { TripStatusModule } from '../trip-status/trip-status.module';
import { OpsCollectDto, OpsCommandDto, OpsDayQuery, OpsNotifyDto } from './operations.dto';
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
  pending(@Param('holderId') holderId: string) {
    return this.ops.pendingCustody(holderId);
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
