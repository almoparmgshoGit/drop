import { Body, Controller, Get, Param, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { DepositRequestDto, HoldsQuery, RejectDepositDto, SettleHoldDto, WalletReviewQuery } from './customer-holds.dto';
import { CustomerHoldsService } from './customer-holds.service';

/** «المبالغ المعلّقة وطلبات الإيداع في المحفظة». The service checks the branch or city, and who may decide a request. */
@ApiTags('Customer holds')
@Controller('customer-holds')
@ApiBearerAuth()
export class CustomerHoldsController {
  constructor(private holds: CustomerHoldsService) {}

  @Get('counts')
  @RequirePermission('bookings.rebook', 'bookings.cancel', 'cancellations.approve', 'refunds.execute', 'wallet.deposit_approve')
  @ApiOperation({ summary: 'How many held amounts wait for a choice and how many deposit requests wait for an approval' })
  counts(@Req() req) {
    return this.holds.counts(req.user);
  }

  @Get('wallet-review')
  @RequirePermission('wallet.deposit_approve')
  @ApiOperation({ summary: 'Customers who still hold a wallet balance from before deposits needed an approval, for review only' })
  walletReview(@Req() req, @Query() query: WalletReviewQuery) {
    return this.holds.walletReview(req.user, query);
  }

  @Get()
  @RequirePermission('bookings.rebook', 'bookings.cancel', 'cancellations.approve', 'refunds.execute', 'wallet.deposit_approve')
  @ApiOperation({ summary: 'Held amounts, or the deposit requests of one status' })
  list(@Req() req, @Query() query: HoldsQuery) {
    return this.holds.list(req.user, query);
  }

  @Get('booking/:id')
  @RequirePermission('bookings.view', 'bookings.rebook', 'bookings.cancel', 'cancellations.approve', 'refunds.execute', 'wallet.deposit_approve')
  @ApiOperation({ summary: "What is held for the customer on a booking's journey, and what happened to it" })
  forBooking(@Req() req, @Param('id') id: string) {
    return this.holds.forBooking(req.user, id);
  }

  @Get('stay/:id')
  @RequirePermission('hotels.view', 'hotels.book', 'bookings.cancel', 'cancellations.approve', 'refunds.execute', 'wallet.deposit_approve')
  @ApiOperation({ summary: 'What is held for the customer on a hotel-only stay' })
  forStay(@Req() req, @Param('id') id: string) {
    return this.holds.forStay(req.user, id);
  }

  @Post('settle')
  @RequirePermission('bookings.rebook', 'bookings.cancel', 'cancellations.approve', 'refunds.execute')
  @ApiOperation({ summary: 'Hand a held amount back in cash, or record its return to the original payment method' })
  settle(@Req() req, @Body() dto: SettleHoldDto) {
    return this.holds.settle(req.user, dto, req.ip);
  }

  @Post('deposits')
  @RequirePermission('bookings.rebook', 'bookings.cancel', 'cancellations.approve', 'refunds.execute')
  @ApiOperation({ summary: "Ask to deposit a held amount in the customer's wallet; nothing is credited before the approval" })
  requestDeposit(@Req() req, @Body() dto: DepositRequestDto) {
    return this.holds.requestDeposit(req.user, dto, req.ip);
  }

  @Post('deposits/:id/approve')
  @RequirePermission('wallet.deposit_approve')
  @ApiOperation({ summary: "Approve a deposit request: its amount enters the customer's wallet now" })
  approve(@Req() req, @Param('id') id: string) {
    return this.holds.approve(req.user, id, req.ip);
  }

  @Post('deposits/:id/reject')
  @RequirePermission('wallet.deposit_approve')
  @ApiOperation({ summary: 'Refuse a deposit request with its reason; the amount stays held for the customer' })
  reject(@Req() req, @Param('id') id: string, @Body() dto: RejectDepositDto) {
    return this.holds.reject(req.user, id, dto.reason, req.ip);
  }
}
