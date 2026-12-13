import { Body, Controller, Get, Param, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { CancelDecisionDto, DecideUncollectedDto, UncollectedCountsQuery, UncollectedQuery } from './uncollected.dto';
import { UncollectedService } from './uncollected.service';

/** «غير محصّل بعد الرحلة»: bookings still owing after their trips ended, and the managers' decisions on them. */
@ApiTags('Collections')
@Controller('collections/uncollected')
@ApiBearerAuth()
export class UncollectedController {
  constructor(private uncollected: UncollectedService) {}

  @Get()
  @RequirePermission('collections.view', 'collections.uncollected_decide')
  @ApiOperation({ summary: 'Journeys still owing after every trip ended (waiting), or the decisions made (decided / cancelled)' })
  list(@Req() req, @Query() query: UncollectedQuery) {
    return this.uncollected.list(req.user, query);
  }

  @Get('counts')
  @RequirePermission('collections.view', 'collections.uncollected_decide')
  @ApiOperation({ summary: 'How many journeys await a decision, and how much they owe' })
  counts(@Req() req, @Query() query: UncollectedCountsQuery) {
    return this.uncollected.counts(req.user, query);
  }

  @Get('employees')
  @RequirePermission('collections.uncollected_decide')
  @ApiOperation({ summary: 'Employees a deduction may be charged to' })
  employees(@Req() req) {
    return this.uncollected.employees(req.user);
  }

  @Get('decisions/:id')
  @RequirePermission('collections.view', 'collections.uncollected_decide')
  @ApiOperation({ summary: 'One decision' })
  decision(@Req() req, @Param('id') id: string) {
    return this.uncollected.decision(req.user, id);
  }

  @Post('decisions/:id/cancel')
  @RequirePermission('collections.uncollected_decide')
  @ApiOperation({ summary: 'Cancel a decision while its payroll deduction is still pending and its period open' })
  cancel(@Req() req, @Param('id') id: string, @Body() dto: CancelDecisionDto) {
    return this.uncollected.cancel(req.user, id, dto);
  }

  @Post(':bookingId/decide')
  @RequirePermission('collections.uncollected_decide')
  @ApiOperation({ summary: "Close a finished journey's unpaid balance: salary deduction, partial deduction + waiver, or waiver" })
  decide(@Req() req, @Param('bookingId') bookingId: string, @Body() dto: DecideUncollectedDto) {
    return this.uncollected.decide(req.user, bookingId, dto);
  }
}
