import { Body, Controller, Get, Param, Post, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { PeriodicHistoryService } from './periodic-history.service';
import { PeriodicReportQuery, SaveHistoryDto, SaveReportTargetsDto, VoidHistoryDto } from './periodic-report.dto';
import { PeriodicReportService } from './periodic-report.service';

/** The financial reports' permissions, any of them, as for the financial indicators. */
const FINANCIAL = ['performance.view', 'closings.view', 'owner.confirm'] as const;

@ApiTags('Reports')
@ApiBearerAuth()
@Controller('reports/periodic')
export class PeriodicReportController {
  constructor(
    private reports: PeriodicReportService,
    private entries: PeriodicHistoryService,
  ) {}

  @Get()
  @RequirePermission(...FINANCIAL)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: 'The weekly, monthly, quarterly or yearly report, worked out now from the trip accounts' })
  report(@Req() req, @Query() query: PeriodicReportQuery) {
    return this.reports.report(query.type, query.date, req.user, { cityId: query.cityId, branchId: query.branchId });
  }

  @Get('issues')
  @RequirePermission(...FINANCIAL)
  @ApiOperation({ summary: "The reports issued at each period's end, newest first" })
  issues(@Req() req) {
    return this.reports.issues(req.user);
  }

  @Get('issues/:id')
  @RequirePermission(...FINANCIAL)
  @ApiOperation({ summary: 'A report exactly as it was issued' })
  issue(@Req() req, @Param('id') id: string) {
    return this.reports.issue(req.user, id);
  }

  @Get('settings')
  @RequirePermission(...FINANCIAL)
  settings() {
    return this.reports.settings();
  }

  @Put('settings')
  @RequirePermission('periodic_report.manage')
  @ApiOperation({ summary: 'The target limits and the first day worked on the system' })
  saveSettings(@Body() dto: SaveReportTargetsDto) {
    return this.reports.saveSettings(dto);
  }

  @Get('history')
  @RequirePermission('periodic_report.manage')
  @ApiOperation({ summary: 'Figures typed in from before the system was used, voided ones included' })
  history(@Req() req) {
    return this.entries.list(req.user);
  }

  @Post('history')
  @RequirePermission('periodic_report.manage')
  create(@Req() req, @Body() dto: SaveHistoryDto) {
    return this.entries.create(req.user, dto);
  }

  @Put('history/:id')
  @RequirePermission('periodic_report.manage')
  update(@Req() req, @Param('id') id: string, @Body() dto: SaveHistoryDto) {
    return this.entries.update(req.user, id, dto);
  }

  @Post('history/:id/void')
  @RequirePermission('periodic_report.manage')
  @ApiOperation({ summary: 'Voids a line; it stays on record with the reason' })
  void(@Req() req, @Param('id') id: string, @Body() dto: VoidHistoryDto) {
    return this.entries.void(req.user, id, dto.reason);
  }
}
