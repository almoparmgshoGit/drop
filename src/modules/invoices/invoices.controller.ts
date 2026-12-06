import { Controller, Get, Param, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { InvoicesQuery, TaxReportQuery } from './invoices.dto';
import { InvoicesService } from './invoices.service';

@ApiTags('Invoices')
@Controller('invoices')
@ApiBearerAuth()
export class InvoicesController {
  constructor(private invoices: InvoicesService) {}

  @Get()
  @RequirePermission('invoices.view')
  @ApiOperation({ summary: 'Invoices issued in a month, with collection figures' })
  list(@Req() req, @Query() query: InvoicesQuery) {
    return this.invoices.list(req.user, query);
  }

  @Get('credit-notes')
  @RequirePermission('invoices.view')
  @ApiOperation({ summary: 'Credit notes issued in a period, each against its original invoice' })
  creditNotes(@Req() req, @Query() query: InvoicesQuery) {
    return this.invoices.creditNotes(req.user, query);
  }

  @Get('credit-notes/:id')
  @RequirePermission('invoices.view')
  @ApiOperation({ summary: 'Everything needed to print one credit note' })
  printableCreditNote(@Req() req, @Param('id') id: string) {
    return this.invoices.printableCreditNote(req.user, id);
  }

  @Get('debit-notes')
  @RequirePermission('invoices.view')
  @ApiOperation({ summary: 'Debit notes issued in a period, each against its original invoice' })
  debitNotes(@Req() req, @Query() query: InvoicesQuery) {
    return this.invoices.debitNotes(req.user, query);
  }

  @Get('debit-notes/:id')
  @RequirePermission('invoices.view')
  @ApiOperation({ summary: 'Everything needed to print one debit note' })
  printableDebitNote(@Req() req, @Param('id') id: string) {
    return this.invoices.printableDebitNote(req.user, id);
  }

  @Get('tax-report')
  @RequirePermission('tax.view')
  @ApiOperation({ summary: 'VAT return figures for the whole company, by month or quarter' })
  taxReport(@Query() query: TaxReportQuery) {
    return this.invoices.taxReport(query);
  }

  // No permission: the service only answers for a booking the caller owns.
  @Get('mine/:bookingId')
  @ApiOperation({ summary: 'The invoice of one of the current customer bookings' })
  mine(@Req() req, @Param('bookingId') bookingId: string) {
    return this.invoices.printableForCustomer(req.user.userId, bookingId);
  }

  // Whoever takes a payment can hand over its receipt without being able to browse the register.
  @Get('bookings/:id')
  @RequirePermission('invoices.view', 'collections.collect', 'marketers.request')
  @ApiOperation({ summary: 'Everything needed to print the invoice of a booking (a marketer: their own bookings only)' })
  printable(@Req() req, @Param('id') id: string) {
    return this.invoices.printable(req.user, id);
  }
}
