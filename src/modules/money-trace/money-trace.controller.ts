import { Body, Controller, Get, Param, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { BlockDto, ClaimDto, PenaltyDto, ShortageDecisionDto, TraceBoardQuery, TraceSearchQuery } from './money-trace.dto';
import { MoneyTraceService } from './money-trace.service';

/** «تتبع الأموال»: the road cash takes from the cashier to the owner, and the employees' cash accounts. */
@ApiTags('Money trace')
@Controller('cash/trace')
@ApiBearerAuth()
export class MoneyTraceController {
  constructor(private trace: MoneyTraceService) {}

  @Get('board')
  @RequirePermission('cash.trace')
  @ApiOperation({ summary: 'How much cash sits at each stage now (cashiers → treasurer → branch → city → owner), and the latest steps' })
  board(@Req() req, @Query() query: TraceBoardQuery) {
    return this.trace.board(req.user, query);
  }

  @Get('search')
  @RequirePermission('cash.trace')
  @ApiOperation({ summary: 'Find a booking, handover, transfer, custody or employee to trace' })
  search(@Req() req, @Query() query: TraceSearchQuery) {
    return this.trace.search(req.user, query.q);
  }

  @Get('bookings/:id')
  @RequirePermission('cash.trace')
  @ApiOperation({ summary: "Every payment of a booking and, for its cash, where it went step by step (first in, first out)" })
  booking(@Req() req, @Param('id') id: string) {
    return this.trace.traceBooking(req.user, id);
  }

  @Get('stays/:id')
  @RequirePermission('cash.trace')
  @ApiOperation({ summary: "A hotel-only stay's cash, step by step" })
  stay(@Req() req, @Param('id') id: string) {
    return this.trace.traceStay(req.user, id);
  }

  @Get('movements/:id')
  @RequirePermission('cash.trace')
  @ApiOperation({ summary: 'One cash movement and where its money went' })
  movement(@Req() req, @Param('id') id: string) {
    return this.trace.traceMovement(req.user, id);
  }

  @Get('handovers/:id')
  @RequirePermission('cash.trace')
  @ApiOperation({ summary: "A cashier's handover and where its money went" })
  handover(@Req() req, @Param('id') id: string) {
    return this.trace.traceHandover(req.user, id);
  }

  @Get('transfers/:id')
  @RequirePermission('cash.trace')
  @ApiOperation({ summary: 'A transfer between boxes and where its money went' })
  transfer(@Req() req, @Param('id') id: string) {
    return this.trace.traceTransfer(req.user, id);
  }

  @Get('employees')
  @RequirePermission('cash.trace')
  @ApiOperation({ summary: 'Employees holding the company cash now, with shortages and blocks' })
  employees(@Req() req, @Query() query: TraceBoardQuery) {
    return this.trace.employees(req.user, query);
  }

  @Get('employees/:userId')
  @RequirePermission('cash.trace')
  @ApiOperation({ summary: "One employee's cash account" })
  account(@Req() req, @Param('userId') userId: string) {
    return this.trace.account(req.user, userId);
  }

  @Post('employees/:userId/claim')
  @RequirePermission('cash.accountability')
  @ApiOperation({ summary: '«مطالبة بالتسليم»: tell the employee to hand in their cash' })
  claim(@Req() req, @Param('userId') userId: string, @Body() dto: ClaimDto) {
    return this.trace.claim(req.user, userId, dto);
  }

  @Post('employees/:userId/block')
  @RequirePermission('cash.accountability')
  @ApiOperation({ summary: '«إيقاف القبض النقدي» or lifting it' })
  block(@Req() req, @Param('userId') userId: string, @Body() dto: BlockDto) {
    return this.trace.setBlocked(req.user, userId, dto.blocked, dto.reason);
  }

  @Post('employees/:userId/penalty')
  @RequirePermission('cash.accountability')
  @ApiOperation({ summary: '«جزاء»: a salary-deduction penalty over traced money' })
  penalty(@Req() req, @Param('userId') userId: string, @Body() dto: PenaltyDto) {
    return this.trace.penalty(req.user, userId, dto);
  }

  @Post('custodies/:id/shortage-decision')
  @RequirePermission('cash.accountability')
  @ApiOperation({ summary: 'Close an open shortage: deduct from salary, waive, or part of each' })
  shortage(@Req() req, @Param('id') id: string, @Body() dto: ShortageDecisionDto) {
    return this.trace.decideShortage(req.user, id, dto);
  }
}
