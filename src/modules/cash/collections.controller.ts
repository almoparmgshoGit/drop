import { Body, Controller, Get, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { AssignCollectorDto, AssignmentReportQuery, CollectionsQuery, CollectPaymentDto, FollowUpNoteDto } from './collections.dto';
import { CollectionsService } from './collections.service';

@ApiTags('Collections')
@Controller('collections')
@ApiBearerAuth()
export class CollectionsController {
  constructor(private collections: CollectionsService) {}

  @Get()
  @RequirePermission('collections.view')
  @ApiOperation({ summary: 'Bookings with money still owed, with collection figures for the period' })
  list(@Req() req, @Query() query: CollectionsQuery) {
    return this.collections.list(req.user, query);
  }

  @Post('bookings/:id')
  @RequirePermission('collections.collect')
  @ApiOperation({ summary: 'Record a payment against a booking; cash also enters the branch drawer' })
  collect(@Req() req, @Param('id') id: string, @Body() dto: CollectPaymentDto) {
    return this.collections.collect(req.user, id, dto);
  }

  @Patch('bookings/:id/note')
  @RequirePermission('collections.collect')
  @ApiOperation({ summary: 'Update the follow-up note shown beside an unpaid booking' })
  updateNote(@Req() req, @Param('id') id: string, @Body() dto: FollowUpNoteDto) {
    return this.collections.updateFollowUpNote(req.user, id, dto.note);
  }

  /** Any staff member: the collections assigned to them (the home pages' «المسندة لي»). */
  @Get('mine')
  @ApiOperation({ summary: "The signed-in employee's assigned collections still owing" })
  mine(@Req() req) {
    return this.collections.assignedToMe(req.user);
  }

  @Get('assignments/report')
  @RequirePermission('collections.view', 'collections.assign')
  @ApiOperation({ summary: 'Assigned collections per employee: assigned, collected since, still open' })
  assignmentReport(@Req() req, @Query() query: AssignmentReportQuery) {
    return this.collections.assignmentReport(req.user, query);
  }

  @Get('assignees')
  @RequirePermission('collections.assign')
  @ApiOperation({ summary: 'Employees a booking collection can be assigned to' })
  assignees(@Req() req) {
    return this.collections.assignableEmployees(req.user);
  }

  @Post('bookings/:id/assign')
  @RequirePermission('collections.assign')
  @ApiOperation({ summary: "Assign (or change, or clear) the employee responsible for collecting a booking journey's remaining" })
  assign(@Req() req, @Param('id') id: string, @Body() dto: AssignCollectorDto) {
    return this.collections.assignCollector(req.user, id, dto);
  }
}
