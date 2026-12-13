import { Body, Controller, Get, Param, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { PageQuery } from './cash.dto';
import { CityBoxCountDto, CityBoxEntriesQuery } from './cash-transfers.dto';
import { CityBoxService } from './city-box.service';

/** /city-box/:cityId: overview, entries, counts. */
@ApiTags('City box')
@Controller('city-box')
@ApiBearerAuth()
export class CityBoxController {
  constructor(private cityBox: CityBoxService) {}

  @Get(':cityId/overview')
  @RequirePermission('city_box.view', 'city_box.operate', 'cash.overview')
  @ApiOperation({ summary: '«صندوق <city>»: balance and cap, branch transfers waiting to be counted, outgoing pending, month expenses, branch box cards' })
  overview(@Req() req, @Param('cityId') cityId: string) {
    return this.cityBox.overview(req.user, cityId);
  }

  @Get(':cityId/entries')
  @RequirePermission('city_box.view', 'city_box.operate', 'cash.overview')
  @ApiOperation({ summary: 'The city box ledger, newest first, with the running balance' })
  entries(@Req() req, @Param('cityId') cityId: string, @Query() query: CityBoxEntriesQuery) {
    return this.cityBox.entries(req.user, cityId, query);
  }

  @Get(':cityId/counts')
  @RequirePermission('city_box.view', 'city_box.operate', 'cash.overview')
  @ApiOperation({ summary: "The city box's counts (جرد), newest first" })
  counts(@Req() req, @Param('cityId') cityId: string, @Query() query: PageQuery) {
    return this.cityBox.counts(req.user, cityId, query.page, query.limit);
  }

  @Post(':cityId/counts')
  @RequirePermission('city_box.operate')
  @ApiOperation({ summary: 'Count the city box: a difference needs its reason; a shortage becomes a custody on the responsible person' })
  count(@Req() req, @Param('cityId') cityId: string, @Body() dto: CityBoxCountDto) {
    return this.cityBox.count(req.user, cityId, dto);
  }
}
