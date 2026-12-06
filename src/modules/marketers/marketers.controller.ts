import { Body, Controller, Get, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { CodeQuery, CommissionTiersDto, DeclineDto, HoldRequestDto, MarketerDto, MarketerSearchQuery, MonthQuery, PhoneQuery, UpdateMarketerDto } from './marketers.dto';
import { MarketersService } from './marketers.service';

/**
 * المسوّقون in the cashier program. Static routes come before /:id so they are never read as an id.
 * marketers.request is the marketer's own sign-in: their requests, bookings and commission only.
 */
@ApiTags('Marketers')
@Controller('marketers')
@ApiBearerAuth()
export class MarketersController {
  constructor(private marketers: MarketersService) {}

  @Get('lookup')
  @RequirePermission('bookings.create', 'marketers.view')
  @ApiOperation({ summary: 'Check a marketer code typed at the counter' })
  lookup(@Query() query: CodeQuery) {
    return this.marketers.lookup(query.code);
  }

  @Get('customer')
  @RequirePermission('bookings.create')
  @ApiOperation({ summary: 'The marketer a customer already belongs to, from their phone' })
  customer(@Query() query: PhoneQuery) {
    return this.marketers.forCustomer(query.phone);
  }

  @Get('tiers')
  @RequirePermission('marketers.view', 'marketers.manage', 'marketers.request')
  @ApiOperation({ summary: 'Commission tiers: seats this month to SAR per boarded seat' })
  tiers() {
    return this.marketers.tiers();
  }

  @Put('tiers')
  @RequirePermission('marketers.manage')
  @ApiOperation({ summary: 'Replace the commission tiers' })
  saveTiers(@Body() dto: CommissionTiersDto) {
    return this.marketers.saveTiers(dto.tiers);
  }

  @Get('today')
  @RequirePermission('marketers.view')
  @ApiOperation({ summary: "Today's bookings carrying a marketer code at this branch" })
  today(@Req() req) {
    return this.marketers.today(req.user);
  }

  @Get('requests')
  @RequirePermission('marketers.view')
  @ApiOperation({ summary: 'Seat-hold requests waiting for an answer, held, and answered today' })
  requests(@Req() req) {
    return this.marketers.requests(req.user);
  }

  @Get('requests/:id')
  @RequirePermission('marketers.view')
  @ApiOperation({ summary: 'One hold request, as the booking screen completes it' })
  requestForBooking(@Req() req, @Param('id') id: string) {
    return this.marketers.requestForBooking(req.user, id);
  }

  @Post('requests/:id/hold')
  @RequirePermission('marketers.view')
  @ApiOperation({ summary: 'Hold the requested seats for 15 minutes' })
  hold(@Req() req, @Param('id') id: string) {
    return this.marketers.hold(req.user, id);
  }

  @Post('requests/:id/decline')
  @RequirePermission('marketers.view')
  @ApiOperation({ summary: 'Decline a hold request' })
  decline(@Req() req, @Param('id') id: string, @Body() dto: DeclineDto) {
    return this.marketers.decline(req.user, id, dto);
  }

  @Post('requests/:id/release')
  @RequirePermission('marketers.view', 'marketers.request')
  @ApiOperation({ summary: 'Withdraw a request or free its held seats early' })
  release(@Req() req, @Param('id') id: string) {
    return this.marketers.release(req.user, id);
  }

  @Get('me')
  @RequirePermission('marketers.request')
  @ApiOperation({ summary: "The signed-in marketer's figures, bookings and requests" })
  me(@Req() req) {
    return this.marketers.me(req.user);
  }

  @Get('me/trips')
  @RequirePermission('marketers.request')
  @ApiOperation({ summary: 'Trips the marketer may ask seats on' })
  myTrips(@Req() req) {
    return this.marketers.myTrips(req.user);
  }

  @Post('me/requests')
  @RequirePermission('marketers.request')
  @ApiOperation({ summary: 'Ask the counter to hold seats for a customer' })
  request(@Req() req, @Body() dto: HoldRequestDto) {
    return this.marketers.request(req.user, dto);
  }

  @Get()
  @RequirePermission('marketers.view', 'marketers.manage')
  @ApiOperation({ summary: 'Marketers, searchable by code, name or phone, with this month' })
  list(@Req() req, @Query() query: MarketerSearchQuery) {
    return this.marketers.list(req.user, query.q);
  }

  @Post()
  @RequirePermission('marketers.manage')
  @ApiOperation({ summary: 'Add a marketer, optionally with a sign-in to the cashier program' })
  create(@Req() req, @Body() dto: MarketerDto) {
    return this.marketers.create(req.user, dto);
  }

  @Get(':id')
  @RequirePermission('marketers.view', 'marketers.manage')
  @ApiOperation({ summary: "A marketer's profile: this month, tier, customers and bookings" })
  profile(@Req() req, @Param('id') id: string, @Query() query: MonthQuery) {
    return this.marketers.profile(req.user, id, query.month);
  }

  @Patch(':id')
  @RequirePermission('marketers.manage')
  @ApiOperation({ summary: 'Edit, suspend or reactivate a marketer, or set their password' })
  update(@Param('id') id: string, @Body() dto: UpdateMarketerDto) {
    return this.marketers.update(id, dto);
  }
}
