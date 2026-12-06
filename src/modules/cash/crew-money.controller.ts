import { Body, Controller, Get, Param, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { CrewCollectDto, CrewIncomeDto, VoidTripIncomeDto } from './crew-money.dto';
import { CrewMoneyService } from './crew-money.service';

@ApiTags('Crew money')
@Controller()
@ApiBearerAuth()
export class CrewMoneyController {
  constructor(private money: CrewMoneyService) {}

  @Get('crew/trips/:tripId/collections')
  @RequirePermission('crew.custody')
  @ApiOperation({ summary: 'What the crew collected on the bus for this trip, with totals' })
  collections(@Req() req, @Param('tripId') tripId: string) {
    return this.money.listCollections(req.user, tripId);
  }

  @Post('crew/trips/:tripId/collections')
  @RequirePermission('crew.custody')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: "Collect a booking's balance on the bus: recorded on the booking at once; cash joins the caller's custody" })
  collect(@Req() req, @Param('tripId') tripId: string, @Body() dto: CrewCollectDto) {
    return this.money.collect(req.user, tripId, dto);
  }

  @Get('crew/trips/:tripId/income')
  @RequirePermission('crew.custody')
  @ApiOperation({ summary: "The trip's other income besides the tickets" })
  income(@Req() req, @Param('tripId') tripId: string) {
    return this.money.listIncome(req.user, tripId);
  }

  @Post('crew/trips/:tripId/income')
  @RequirePermission('crew.custody')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: 'Record other trip income (extra luggage or other); cash joins the caller’s custody' })
  recordIncome(@Req() req, @Param('tripId') tripId: string, @Body() dto: CrewIncomeDto) {
    return this.money.recordIncome(req.user, tripId, dto);
  }

  @Post('crew/income/:id/void')
  @RequirePermission('crew.custody')
  @ApiOperation({ summary: 'Take back an income the caller recorded, within 30 minutes' })
  voidMine(@Req() req, @Param('id') id: string, @Body() dto: VoidTripIncomeDto) {
    return this.money.voidIncome(req.user, id, dto.reason, false);
  }

  @Post('trip-incomes/:id/void')
  @RequirePermission('trip_accounts.manage')
  @ApiOperation({ summary: 'The office voids a crew-recorded trip income before the trip account closes' })
  voidAsOffice(@Req() req, @Param('id') id: string, @Body() dto: VoidTripIncomeDto) {
    return this.money.voidIncome(req.user, id, dto.reason, true);
  }
}
