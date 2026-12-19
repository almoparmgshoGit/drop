import { Body, Controller, Get, HttpCode, Module, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { CashModule } from '../cash/cash.module';
import { FinanceVouchersModule } from '../finance-vouchers/finance-vouchers.module';
import { CancelCharterDto, CharterAvailabilityQuery, ChartersQuery, CollectCharterDto, CreateCharterDto, UpdateCharterDto } from './bus-charters.dto';
import { BusChartersService } from './bus-charters.service';

/** حجز باصات: whole buses hired by client companies for some days. */
@ApiTags('Bus charters (حجز باصات)')
@Controller('bus-charters')
@ApiBearerAuth()
class BusChartersController {
  constructor(private charters: BusChartersService) {}

  @Get('options')
  @RequirePermission('charters.view', 'charters.create')
  @ApiOperation({ summary: 'What the booking form needs: vehicle types, companies, branches, drivers, VAT and what the employee may do' })
  options(@Req() req) {
    return this.charters.options(req.user);
  }

  @Get('availability')
  @RequirePermission('charters.create')
  @ApiOperation({ summary: 'Buses free on every day of the period (no trip, no other charter), with their details and, for costs, their rent' })
  availability(@Req() req, @Query() query: CharterAvailabilityQuery) {
    return this.charters.availability(req.user, query);
  }

  @Get()
  @RequirePermission('charters.view')
  @ApiOperation({ summary: 'Charters with their money, filtered, and the totals of everything matched (the charters statement)' })
  list(@Req() req, @Query() query: ChartersQuery) {
    return this.charters.list(req.user, query);
  }

  @Post()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @RequirePermission('charters.create')
  @ApiOperation({ summary: 'Book buses for a company: invoices it (INV-B) and records any payment as receipt vouchers' })
  create(@Req() req, @Body() dto: CreateCharterDto) {
    return this.charters.create(req.user, dto);
  }

  @Get(':id')
  @RequirePermission('charters.view', 'charters.create')
  @ApiOperation({ summary: 'One charter with its buses, money and vouchers' })
  detail(@Req() req, @Param('id') id: string) {
    return this.charters.detail(req.user, id);
  }

  @Get(':id/invoice')
  @RequirePermission('charters.view', 'charters.create')
  @ApiOperation({ summary: "The charter's company invoice as printed (sale only, never the rent)" })
  invoice(@Req() req, @Param('id') id: string) {
    return this.charters.invoice(req.user, id);
  }

  @Get(':id/vouchers/printable')
  @RequirePermission('charters.view', 'charters.create')
  @ApiOperation({ summary: "The charter's receipt vouchers as printed (ids=a,b; none = every standing receipt)" })
  vouchers(@Req() req, @Param('id') id: string, @Query('ids') ids = '') {
    return this.charters.vouchersPrintable(req.user, id, ids.split(',').filter((one) => /^[\w-]{8,64}$/.test(one)).slice(0, 100));
  }

  @Patch(':id')
  @RequirePermission('charters.create')
  @ApiOperation({ summary: 'Change the dates, buses, drivers, prices or company; the invoice is issued again when the sale changes' })
  update(@Req() req, @Param('id') id: string, @Body() dto: UpdateCharterDto) {
    return this.charters.update(req.user, id, dto);
  }

  @Post(':id/collect')
  @HttpCode(200)
  @RequirePermission('collections.collect')
  @ApiOperation({ summary: 'Take a payment from the company: a receipt voucher on the charter invoice' })
  collect(@Req() req, @Param('id') id: string, @Body() dto: CollectCharterDto) {
    return this.charters.collect(req.user, id, dto);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermission('charters.cancel')
  @ApiOperation({ summary: 'Cancel: the buses are free again; the refund typed is paid back and the rest kept as the fee' })
  cancel(@Req() req, @Param('id') id: string, @Body() dto: CancelCharterDto) {
    return this.charters.cancel(req.user, id, dto);
  }
}

@Module({
  imports: [CashModule, FinanceVouchersModule],
  controllers: [BusChartersController],
  providers: [BusChartersService],
})
export class BusChartersModule {}
