import { Body, Controller, Get, HttpCode, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Public, RequirePermission } from '../../common/decorators/auth.decorators';
import { AppEventDto, AppStatsQuery, ReportRangeQuery, ReportRecordsQuery, TripReportQuery } from './reports.dto';
import { ReportsService } from './reports.service';
import { TripPatternsService } from './trip-patterns.service';

const DEFAULT_APP_PERIOD = 14;

@ApiTags('Reports')
@ApiBearerAuth()
@Controller('reports')
export class ReportsController {
  constructor(
    private reports: ReportsService,
    private patterns: TripPatternsService,
  ) {}

  @Get('revenue')
  @RequirePermission('analytics.view')
  @ApiOperation({ summary: 'Sold value, refunds, routes, booking types and payment methods for bookings made in a period' })
  async revenue(@Req() req, @Query() query: ReportRangeQuery) {
    return this.reports.withComparison(await this.reports.scoped(query, req.user), (q) => this.reports.revenue(q));
  }

  @Get('bookings')
  @RequirePermission('analytics.view')
  @ApiOperation({ summary: 'Bookings made in a period, by day, status, source, category and branch' })
  async bookings(@Req() req, @Query() query: ReportRangeQuery) {
    return this.reports.withComparison(await this.reports.scoped(query, req.user), (q) => this.reports.bookings(q));
  }

  @Get('sources')
  @RequirePermission('analytics.view')
  @ApiOperation({ summary: 'Bookings and revenue by the app and each branch' })
  async sources(@Req() req, @Query() query: ReportRangeQuery) {
    return this.reports.withComparison(await this.reports.scoped(query, req.user), (q) => this.reports.sources(q));
  }

  @Get('trips')
  @RequirePermission('analytics.view')
  @ApiOperation({ summary: 'Trips departing in a period and their occupancy' })
  async trips(@Req() req, @Query() query: ReportRangeQuery) {
    return this.reports.withComparison(await this.reports.scopedTrips(query, req.user), (q) => this.reports.trips(q));
  }

  @Get('ended-trips')
  @RequirePermission('analytics.view')
  @ApiOperation({ summary: 'Trips that are over (arrival passed), departing in a period, latest first' })
  async endedTrips(@Req() req, @Query() query: ReportRangeQuery) {
    return this.reports.endedTrips(await this.reports.scopedTrips(query, req.user));
  }

  @Get('occupancy')
  @RequirePermission('analytics.view')
  @ApiOperation({ summary: 'Seats sold against seats offered by Riyadh weekday, by departure hour, and weekday by two-hour band' })
  async occupancy(@Req() req, @Query() query: TripReportQuery) {
    // ?cityId is checked against the caller's cities; a city-restricted caller sees only the trips their cities own.
    return this.patterns.occupancyMatrix(await this.reports.scopedTrips(query, req.user));
  }

  @Get('reliability')
  @RequirePermission('analytics.view')
  @ApiOperation({ summary: 'Per route: cancellations by who cancelled, and no-shows on executed trips, worst first' })
  async reliability(@Req() req, @Query() query: TripReportQuery) {
    return this.patterns.routeReliability(await this.reports.scopedTrips(query, req.user));
  }

  @Get('payments')
  @RequirePermission('analytics.view')
  @ApiOperation({ summary: 'Online charges and refunds in a period' })
  async payments(@Req() req, @Query() query: ReportRangeQuery) {
    return this.reports.withComparison(await this.reports.scoped(query, req.user), (q) => this.reports.payments(q));
  }

  @Get('customers')
  @RequirePermission('analytics.view')
  @ApiOperation({ summary: 'Customers who booked in a period by city, nationality, and age group and gender' })
  async customers(@Req() req, @Query() query: ReportRangeQuery) {
    return this.reports.withComparison(await this.reports.scoped(query, req.user), (q) => this.reports.customers(q));
  }

  @Get('hotels')
  @RequirePermission('analytics.view')
  @ApiOperation({ summary: 'Hotel sales by week (Sunday to Saturday, split at each month edge) and by hotel' })
  async hotels(@Req() req, @Query() query: ReportRangeQuery) {
    return this.reports.withComparison(await this.reports.scoped(query, req.user), (q) => this.reports.hotels(q));
  }

  @Get('filters')
  @RequirePermission('analytics.view')
  @ApiOperation({ summary: 'The branches and routes the report filters offer, and the VAT rate' })
  filters(@Req() req) {
    return this.reports.filterOptions(req.user);
  }

  @Get('records')
  @RequirePermission('analytics.view')
  @ApiOperation({ summary: 'The bookings, trips or payments behind a figure of a report, with its filters' })
  async records(@Req() req, @Query() query: ReportRecordsQuery) {
    return this.reports.records(await this.reports.scoped(query, req.user));
  }

  @Get('app')
  @RequirePermission('analytics.view')
  @ApiOperation({ summary: 'Mobile app installs, visits, the booking funnel and the most searched routes' })
  app(@Query() query: AppStatsQuery) {
    return this.reports.app(query.days ?? DEFAULT_APP_PERIOD);
  }
}

@ApiTags('Reports')
@Controller('app-events')
export class AppEventsController {
  constructor(private reports: ReportsService) {}

  @Public()
  @Post()
  @HttpCode(204)
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiOperation({ summary: 'Records an anonymous step of the customer path. Guests use the app too, so it needs no sign-in' })
  record(@Body() dto: AppEventDto) {
    return this.reports.recordEvent(dto);
  }
}
