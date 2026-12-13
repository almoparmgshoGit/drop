import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { InvoicesQuery, SendTicketsEmailDto, TaxReportQuery } from './invoices.dto';
import { InvoicesService } from './invoices.service';
import { TicketEmailService } from './ticket-email.service';

@ApiTags('Invoices')
@Controller('invoices')
@ApiBearerAuth()
export class InvoicesController {
  constructor(
    private invoices: InvoicesService,
    private ticketEmail: TicketEmailService,
  ) {}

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
  @ApiOperation({ summary: 'VAT return figures by month or quarter: the whole company for an admin or cities.all, otherwise the branches in reach' })
  taxReport(@Req() req, @Query() query: TaxReportQuery) {
    return this.invoices.taxReport(req.user, query);
  }

  @Get('tax-report/branches')
  @RequirePermission('tax.view')
  @ApiOperation({ summary: 'The VAT return split by branch and by city: what each branch owes the authority' })
  taxByBranch(@Req() req, @Query() query: TaxReportQuery) {
    return this.invoices.taxByBranch(req.user, query);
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

  @Get('bookings/:id/email')
  @RequirePermission('invoices.view', 'collections.collect', 'marketers.request')
  @ApiOperation({ summary: 'Whether tickets can be emailed now, and the customer address on file' })
  emailInfo(@Req() req, @Param('id') id: string) {
    return this.ticketEmail.prepare(req.user, id);
  }

  @Post('bookings/:id/email')
  @HttpCode(200)
  @RequirePermission('invoices.view', 'collections.collect', 'marketers.request')
  @ApiOperation({ summary: "Email the whole booking's confirmation and e-tickets to the customer" })
  sendEmail(@Req() req, @Param('id') id: string, @Body() dto: SendTicketsEmailDto) {
    return this.ticketEmail.send(req.user, id, dto.to);
  }
}
