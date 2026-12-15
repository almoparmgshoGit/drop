import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public, RequirePermission } from '../../common/decorators/auth.decorators';
import { MarketerChatMessageDto, MarketerRefDto, MarketerThreadQuery, OfferHoldDto, StaffMarketerChatMessageDto, WithdrawalListQuery, WithdrawalPayDto, WithdrawalRequestDto } from './marketer-app.dto';
import { MarketerAppService } from './marketer-app.service';
import { ReasonDto } from './marketers.dto';

/**
 * The marketer's section of the team app (2026-12-15) and the branch's side of it: the chat with the follow-up branch,
 * holds the branch prepares, withdrawal requests, the referral link and the customer's payment link.
 */
@ApiTags('Marketer app')
@Controller()
@ApiBearerAuth()
export class MarketerAppController {
  constructor(private app: MarketerAppService) {}

  // ------------------------------------------------ the marketer

  @Get('marketer-app/home')
  @RequirePermission('marketers.request')
  @ApiOperation({ summary: "The marketer's home extras: follow-up branch, unread chat, referral link, withdrawals" })
  home(@Req() req) {
    return this.app.home(req.user);
  }

  @Get('marketer-app/chat')
  @RequirePermission('marketers.request')
  @ApiOperation({ summary: "The marketer's chat with their follow-up branch (marks the branch's messages read)" })
  myChat(@Req() req) {
    return this.app.myChat(req.user);
  }

  @Post('marketer-app/chat')
  @RequirePermission('marketers.request')
  @ApiOperation({ summary: 'Write to the follow-up branch' })
  sendMine(@Req() req, @Body() dto: MarketerChatMessageDto) {
    return this.app.sendMine(req.user, dto);
  }

  @Get('marketer-app/bookings/:id')
  @RequirePermission('marketers.request')
  @ApiOperation({ summary: "One of the marketer's own bookings («حالة الحجز»)" })
  booking(@Req() req, @Param('id') id: string) {
    return this.app.booking(req.user, id);
  }

  @Post('marketer-app/bookings/:id/pay-link')
  @RequirePermission('marketers.request')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: "Send the customer a payment link for the booking's balance (SMS and WhatsApp)" })
  payLink(@Req() req, @Param('id') id: string) {
    return this.app.sendPayLink(req.user, id);
  }

  @Get('marketer-app/withdrawals')
  @RequirePermission('marketers.request')
  @ApiOperation({ summary: "The marketer's withdrawal requests and what may still be withdrawn" })
  myWithdrawals(@Req() req) {
    return this.app.myWithdrawals(req.user);
  }

  @Post('marketer-app/withdrawals')
  @RequirePermission('marketers.request')
  @ApiOperation({ summary: 'Ask for earned commission by bank transfer to the registered IBAN' })
  requestWithdrawal(@Req() req, @Body() dto: WithdrawalRequestDto) {
    return this.app.requestWithdrawal(req.user, dto);
  }

  @Post('marketer-app/withdrawals/:id/cancel')
  @RequirePermission('marketers.request')
  @ApiOperation({ summary: 'Withdraw a pending withdrawal request' })
  cancelWithdrawal(@Req() req, @Param('id') id: string) {
    return this.app.cancelWithdrawal(req.user, id);
  }

  // ------------------------------------------------ the follow-up branch

  @Get('marketer-chats')
  @RequirePermission('marketers.view')
  @ApiOperation({ summary: "Chats with the marketers the employee's branch follows up" })
  threads(@Req() req) {
    return this.app.threads(req.user);
  }

  @Get('marketer-chats/unread')
  @RequirePermission('marketers.view')
  @ApiOperation({ summary: 'Unread marketer messages for the sidebar badge' })
  unread(@Req() req) {
    return this.app.unreadForStaff(req.user);
  }

  @Get('marketer-chats/:marketerId')
  @RequirePermission('marketers.view')
  @ApiOperation({ summary: "One marketer's thread (or a company employee's), marking it read" })
  thread(@Req() req, @Param('marketerId') marketerId: string, @Query() query: MarketerThreadQuery) {
    return this.app.thread(req.user, marketerId, query.employeeId);
  }

  @Post('marketer-chats/:marketerId/messages')
  @RequirePermission('marketers.view')
  @ApiOperation({ summary: 'Reply to a followed marketer' })
  sendStaff(@Req() req, @Param('marketerId') marketerId: string, @Body() dto: StaffMarketerChatMessageDto) {
    return this.app.sendStaff(req.user, marketerId, dto);
  }

  @Post('marketer-chats/:marketerId/holds')
  @RequirePermission('marketers.view')
  @ApiOperation({ summary: 'Hold seats in the marketer\'s name for 15 minutes and send the card in the chat' })
  offerHold(@Req() req, @Param('marketerId') marketerId: string, @Body() dto: OfferHoldDto) {
    return this.app.offerHold(req.user, marketerId, dto);
  }

  // ------------------------------------------------ the accountant

  @Get('marketer-withdrawals')
  @RequirePermission('marketers.commissions')
  @ApiOperation({ summary: "Marketers' withdrawal requests" })
  withdrawals(@Query() query: WithdrawalListQuery) {
    return this.app.withdrawals(query.status);
  }

  @Get('marketer-withdrawals/count')
  @RequirePermission('marketers.commissions')
  @ApiOperation({ summary: 'Pending withdrawal requests, for the badge' })
  withdrawalsCount() {
    return this.app.withdrawalsCount();
  }

  @Post('marketer-withdrawals/:id/pay')
  @RequirePermission('marketers.commissions')
  @ApiOperation({ summary: 'Pay a withdrawal request by bank transfer (a commission payout)' })
  payWithdrawal(@Req() req, @Param('id') id: string, @Body() dto: WithdrawalPayDto) {
    return this.app.payWithdrawal(req.user, id, dto);
  }

  @Post('marketer-withdrawals/:id/reject')
  @RequirePermission('marketers.commissions')
  @ApiOperation({ summary: 'Decline a withdrawal request with a reason' })
  rejectWithdrawal(@Req() req, @Param('id') id: string, @Body() dto: ReasonDto) {
    return this.app.rejectWithdrawal(req.user, id, dto.reason);
  }

  // ------------------------------------------------ the website

  @Public()
  @Post('public/marketer-links/:code/visit')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: "A visit to a marketer's referral link /r/CODE: counts it and returns the marketer's name" })
  linkVisit(@Param('code') code: string) {
    return this.app.linkVisit(code);
  }

  @Post('marketer-links/attach')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: "The signed-in customer came through a marketer's link: they become that marketer's customer if they belong to none" })
  attach(@Req() req, @Body() dto: MarketerRefDto) {
    return this.app.attachCustomer(req.user.userId, dto.code);
  }

  @Public()
  @Get('public/pay/:token')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: "The payment link's page: the booking's summary and balance" })
  payPage(@Param('token') token: string) {
    return this.app.payPage(token);
  }

  @Public()
  @Post('public/pay/:token')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Pay the balance behind the link (online payment, like the app)' })
  payByLink(@Param('token') token: string) {
    return this.app.payByLink(token);
  }
}
