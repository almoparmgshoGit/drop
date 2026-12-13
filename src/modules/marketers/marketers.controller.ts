import { Body, Controller, Get, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import {
  CodeQuery,
  CommissionTiersDto,
  DeclineDto,
  HoldRequestDto,
  MarketerDto,
  MarketerEmployeeDto,
  MarketerListQuery,
  MarketerSearchQuery,
  MonthQuery,
  MonthRangeQuery,
  PayoutDto,
  PhoneQuery,
  ReasonDto,
  UpdateMarketerDto,
  UpdateMarketerEmployeeDto,
} from './marketers.dto';
import { MarketersService } from './marketers.service';

/**
 * المسوّقون, for the cashier program and the panel. Static routes come before /:id so they are never read as an id.
 * marketers.request is the marketer's own sign-in (or a marketing company employee's): their requests, bookings and commission only.
 */
@ApiTags('Marketers')
@Controller('marketers')
@ApiBearerAuth()
export class MarketersController {
  constructor(private marketers: MarketersService) {}

  @Get('lookup')
  @RequirePermission('bookings.create', 'marketers.view')
  @ApiOperation({ summary: 'Check a marketer code typed at the counter; a company lists its employees' })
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
  @ApiOperation({ summary: 'Global commission tiers: seats this month to SAR per boarded seat' })
  tiers() {
    return this.marketers.tiers();
  }

  @Put('tiers')
  @RequirePermission('marketers.manage')
  @ApiOperation({ summary: 'Replace the global commission tiers' })
  saveTiers(@Body() dto: CommissionTiersDto) {
    return this.marketers.saveTiers(dto.tiers);
  }

  @Get('today')
  @RequirePermission('marketers.view')
  @ApiOperation({ summary: "Today's bookings carrying a marketer code at this branch" })
  today(@Req() req) {
    return this.marketers.today(req.user);
  }

  @Get('meta')
  @RequirePermission('marketers.view', 'marketers.manage', 'marketers.commissions')
  @ApiOperation({ summary: "The marketers page's pickers: branches and the global tiers" })
  meta() {
    return this.marketers.meta();
  }

  @Get('report')
  @RequirePermission('marketers.view', 'marketers.commissions')
  @ApiOperation({ summary: 'Marketers report: per marketer and employee bookings, seats, revenue, commission and net' })
  report(@Req() req, @Query() query: MonthRangeQuery) {
    return this.marketers.report(req.user, query);
  }

  @Post('payouts/:payoutId/void')
  @RequirePermission('marketers.commissions')
  @ApiOperation({ summary: 'Cancel a commission payout: its expense is voided and its commissions are owed again' })
  voidPayout(@Req() req, @Param('payoutId') payoutId: string, @Body() dto: ReasonDto) {
    return this.marketers.voidPayout(req.user, payoutId, dto.reason);
  }

  @Post('commissions/:commissionId/void')
  @RequirePermission('marketers.commissions')
  @ApiOperation({ summary: "Take an earned, unpaid booking commission off by hand" })
  voidCommission(@Req() req, @Param('commissionId') commissionId: string, @Body() dto: ReasonDto) {
    return this.marketers.voidCommission(req.user, commissionId, dto.reason);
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

  @Get('me/statement')
  @RequirePermission('marketers.request')
  @ApiOperation({ summary: "The signed-in marketer's commission statement" })
  myStatement(@Req() req, @Query() query: MonthRangeQuery) {
    return this.marketers.myStatement(req.user, query);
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
  @RequirePermission('marketers.view', 'marketers.manage', 'marketers.commissions')
  @ApiOperation({ summary: 'Marketers, searchable by code, name, employee or phone, with this month and their balance' })
  list(@Req() req, @Query() query: MarketerListQuery) {
    return this.marketers.list(req.user, query.q, query);
  }

  @Post()
  @RequirePermission('marketers.manage')
  @ApiOperation({ summary: 'Add a marketer (company or individual), optionally with a sign-in to the cashier program' })
  create(@Req() req, @Body() dto: MarketerDto) {
    return this.marketers.create(req.user, dto);
  }

  @Get(':id')
  @RequirePermission('marketers.view', 'marketers.manage', 'marketers.commissions')
  @ApiOperation({ summary: "A marketer's profile: employees, contract, this month, tier, balance and bookings" })
  profile(@Req() req, @Param('id') id: string, @Query() query: MonthQuery) {
    return this.marketers.profile(req.user, id, query.month);
  }

  @Patch(':id')
  @RequirePermission('marketers.manage')
  @ApiOperation({ summary: 'Edit, suspend or reactivate a marketer, their contract, or set their password' })
  async update(@Req() req, @Param('id') id: string, @Body() dto: UpdateMarketerDto) {
    await this.marketers.assertInScope(req.user, id);
    return this.marketers.update(id, dto);
  }

  @Post(':id/employees')
  @RequirePermission('marketers.manage')
  @ApiOperation({ summary: "Add an employee to a marketing company, optionally with a sign-in" })
  async addEmployee(@Req() req, @Param('id') id: string, @Body() dto: MarketerEmployeeDto) {
    await this.marketers.assertInScope(req.user, id);
    return this.marketers.addEmployee(id, dto);
  }

  @Patch(':id/employees/:employeeId')
  @RequirePermission('marketers.manage')
  @ApiOperation({ summary: "Edit, suspend or reactivate a company's employee, or set their password" })
  async updateEmployee(@Req() req, @Param('id') id: string, @Param('employeeId') employeeId: string, @Body() dto: UpdateMarketerEmployeeDto) {
    await this.marketers.assertInScope(req.user, id);
    return this.marketers.updateEmployee(id, employeeId, dto);
  }

  @Get(':id/statement')
  @RequirePermission('marketers.view', 'marketers.commissions')
  @ApiOperation({ summary: "كشف حساب المسوّق: months, commissions, payouts and balance" })
  statement(@Req() req, @Param('id') id: string, @Query() query: MonthRangeQuery) {
    return this.marketers.statement(req.user, id, query);
  }

  @Post(':id/payouts')
  @RequirePermission('marketers.commissions')
  @ApiOperation({ summary: 'Pay earned commissions (posted as a marketer-commission expense, never from a cash box)' })
  pay(@Req() req, @Param('id') id: string, @Body() dto: PayoutDto) {
    return this.marketers.pay(req.user, id, dto);
  }
}
