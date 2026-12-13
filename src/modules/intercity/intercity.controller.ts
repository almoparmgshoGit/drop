import { Body, Controller, Get, Param, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { CityClosingsService } from './city-closings.service';
import {
  CityClosingAdjustmentDto,
  CityClosingPreviewQuery,
  CityClosingsListQuery,
  CreateCityClosingDto,
  IntercityDuesQuery,
  IntercityMonthQuery,
  VoidCityClosingDto,
} from './intercity.dto';
import { IntercityDuesService } from './intercity-dues.service';

/** /intercity-dues and /city-closings. */
@ApiTags('Intercity')
@Controller()
@ApiBearerAuth()
export class IntercityController {
  constructor(
    private dues: IntercityDuesService,
    private closings: CityClosingsService,
  ) {}

  @Get('intercity-dues')
  @RequirePermission('intercity.view', 'city_closing.view', 'owner.confirm')
  @ApiOperation({ summary: '«المستحقات بين المدن»: due rows touching the cities in reach, filtered by city, month and status' })
  list(@Req() req, @Query() query: IntercityDuesQuery) {
    return this.dues.list(req.user, query);
  }

  @Get('intercity-dues/summary')
  @RequirePermission('intercity.view', 'city_closing.view', 'owner.confirm', 'cash.overview', 'city_box.view')
  @ApiOperation({ summary: 'The month by (selling city → owning city) pair, and each city net («الصافي لصالح …»)' })
  summary(@Req() req, @Query() query: IntercityMonthQuery) {
    return this.dues.summary(req.user, query.month, query.cityId);
  }

  @Post('intercity-dues/sync')
  @RequirePermission('city_closing.approve')
  @ApiOperation({ summary: 'Reconcile a month of dues with what the bookings hold now (writes only the differences; idempotent)' })
  sync(@Req() req, @Query() query: IntercityMonthQuery) {
    return this.dues.sync(req.user, query.month, query.cityId);
  }

  @Get('city-closings/preview')
  @RequirePermission('city_closing.view', 'city_closing.approve')
  @ApiOperation({ summary: "A city's monthly closing as it stands: sales, trip profit, expenses, inter-city, owner bus rent, franchise fees, net and due to the owner" })
  preview(@Req() req, @Query() query: CityClosingPreviewQuery) {
    return this.closings.preview(req.user, query.cityId, query.month);
  }

  @Get('city-closings')
  @RequirePermission('city_closing.view', 'city_closing.approve')
  @ApiOperation({ summary: 'Saved city closings, newest month first' })
  listClosings(@Req() req, @Query() query: CityClosingsListQuery) {
    return this.closings.list(req.user, query.cityId);
  }

  @Post('city-closings')
  @RequirePermission('city_closing.approve')
  @ApiOperation({ summary: "Approve a city's month: stores its figures; the owner's approval then locks it" })
  create(@Req() req, @Body() dto: CreateCityClosingDto) {
    return this.closings.create(req.user, dto);
  }

  @Post('city-closings/:id/owner-approve')
  @RequirePermission('owner.confirm')
  @ApiOperation({ summary: "The owner's approval: locks the city's month and marks its inter-city dues settled" })
  ownerApprove(@Req() req, @Param('id') id: string) {
    return this.closings.ownerApprove(req.user, id);
  }

  @Post('city-closings/:id/void')
  @RequirePermission('owner.confirm')
  @ApiOperation({ summary: 'Void a city closing (the month opens again)' })
  void(@Req() req, @Param('id') id: string, @Body() dto: VoidCityClosingDto) {
    return this.closings.void(req.user, id, dto.reason);
  }

  @Post('city-closings/:id/adjustments')
  @RequirePermission('owner.confirm')
  @ApiOperation({ summary: 'An owner-approved correction to a line of a closing' })
  adjust(@Req() req, @Param('id') id: string, @Body() dto: CityClosingAdjustmentDto) {
    return this.closings.adjust(req.user, id, dto);
  }
}
