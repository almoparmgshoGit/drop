import { Body, Controller, Delete, Get, Module, Param, Patch, Post, Query, Req, StreamableFile, UploadedFiles, UseInterceptors } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiOperation, ApiTags, PartialType } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { BusAccountsService } from '../buses/bus-accounts.service';
import { CashModule } from '../cash/cash.module';
import { MAX_INVOICE_BYTES, MAX_INVOICES, UploadedInvoice } from '../cash/cash.service';
import { HotelsService } from '../hotels/hotels.service';
import { TripAccountsService } from '../invoices/trip-accounts.service';
import { CompaniesService } from './companies.service';
import { BalanceQuery, CompanyDto, CompanyInvoiceDto, CompanyInvoicesQuery, NextCodeQuery, ReasonDto, SearchQuery, SupplierDto, VoucherFormDto, VoucherIdsDto, VouchersQuery } from './finance-vouchers.dto';
import { FinanceVouchersService } from './finance-vouchers.service';

class UpdateCompanyDto extends PartialType(CompanyDto) {}
class UpdateSupplierDto extends PartialType(SupplierDto) {}

const download = (file: { data: Uint8Array; mimeType: string; size: number; fileName: string }) =>
  new StreamableFile(Buffer.from(file.data), {
    type: file.mimeType,
    length: file.size,
    // Always a download, so a crafted file can never run inside the API's origin.
    disposition: `attachment; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
  });

@ApiTags('Vouchers (السندات)')
@Controller('finance-vouchers')
@ApiBearerAuth()
export class FinanceVouchersController {
  constructor(private vouchers: FinanceVouchersService) {}

  @Get()
  @RequirePermission('vouchers.view')
  @ApiOperation({ summary: 'The vouchers register, filtered, with the period totals' })
  list(@Req() req, @Query() query: VouchersQuery) {
    return this.vouchers.list(req.user, query);
  }

  @Get('options')
  @RequirePermission('vouchers.create')
  @ApiOperation({ summary: 'What the voucher form picks from: branches, companies, suppliers, hotels, bus offices, employees, trips, limits' })
  options(@Req() req) {
    return this.vouchers.options(req.user);
  }

  @Get('customers')
  @RequirePermission('vouchers.create')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiOperation({ summary: 'Passenger accounts by name or phone, for a receipt from a customer' })
  customers(@Req() req, @Query() query: SearchQuery) {
    return this.vouchers.searchCustomers(query.q, req.user);
  }

  @Get('next-code')
  @RequirePermission('vouchers.create')
  @ApiOperation({ summary: 'The number the next receipt or payment voucher of a month would take' })
  nextCode(@Query() query: NextCodeQuery) {
    return this.vouchers.nextCode(query);
  }

  @Get('balance')
  @RequirePermission('vouchers.create')
  @ApiOperation({ summary: "The party's balance before a new voucher" })
  balance(@Req() req, @Query() query: BalanceQuery) {
    return this.vouchers.balance(query, req.user);
  }

  @Get('printable')
  @RequirePermission('vouchers.view')
  @ApiOperation({ summary: 'Vouchers as printed, several at once (ids=a,b,c)' })
  printable(@Req() req, @Query('ids') ids = '') {
    return this.vouchers.printable(req.user, ids.split(',').filter((id) => /^[\w-]{8,64}$/.test(id)).slice(0, 100));
  }

  @Get('attachments/:id')
  @RequirePermission('vouchers.view')
  @ApiOperation({ summary: "Download a voucher's receipt or invoice" })
  async attachment(@Req() req, @Param('id') id: string) {
    return download(await this.vouchers.attachment(req.user, id));
  }

  @Post()
  @RequirePermission('vouchers.create')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @UseInterceptors(FilesInterceptor('attachments', MAX_INVOICES, { limits: { fileSize: MAX_INVOICE_BYTES } }))
  @ApiOperation({ summary: 'Save a receipt or payment voucher (a payment may be kept as a draft)' })
  create(@Req() req, @Body() dto: VoucherFormDto, @UploadedFiles() files?: UploadedInvoice[]) {
    return this.vouchers.create(req.user, dto, files);
  }

  @Post('post')
  @RequirePermission('vouchers.post')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'Post several approved vouchers to the accounts; each is posted or refused on its own' })
  postMany(@Req() req, @Body() dto: VoucherIdsDto) {
    return this.vouchers.postMany(req.user, dto.ids);
  }

  @Get(':id')
  @RequirePermission('vouchers.view')
  @ApiOperation({ summary: 'A voucher with its approval, posting and attachments' })
  detail(@Req() req, @Param('id') id: string) {
    return this.vouchers.detail(req.user, id);
  }

  @Patch(':id')
  @RequirePermission('vouchers.create')
  @UseInterceptors(FilesInterceptor('attachments', MAX_INVOICES, { limits: { fileSize: MAX_INVOICE_BYTES } }))
  @ApiOperation({ summary: 'Change a draft payment voucher, or submit it (draft=false)' })
  update(@Req() req, @Param('id') id: string, @Body() dto: VoucherFormDto, @UploadedFiles() files?: UploadedInvoice[]) {
    return this.vouchers.updateDraft(req.user, id, dto, files);
  }

  @Delete(':id')
  @RequirePermission('vouchers.create')
  @ApiOperation({ summary: 'Delete a draft; a saved voucher is voided instead' })
  remove(@Req() req, @Param('id') id: string) {
    return this.vouchers.deleteDraft(req.user, id);
  }

  @Post(':id/approve')
  @RequirePermission('vouchers.approve')
  @ApiOperation({ summary: 'Approve a payment voucher above the limit: its cash leaves the drawer now' })
  approve(@Req() req, @Param('id') id: string) {
    return this.vouchers.approve(req.user, id);
  }

  @Post(':id/reject')
  @RequirePermission('vouchers.approve')
  @ApiOperation({ summary: 'Refuse a payment voucher waiting for approval, with the reason' })
  reject(@Req() req, @Param('id') id: string, @Body() dto: ReasonDto) {
    return this.vouchers.reject(req.user, id, dto.reason);
  }

  @Post(':id/post')
  @RequirePermission('vouchers.post')
  @ApiOperation({ summary: 'Post one approved voucher to the accounts' })
  async post(@Req() req, @Param('id') id: string) {
    await this.vouchers.post(req.user, id);
    return this.vouchers.detail(req.user, id);
  }

  @Post(':id/void')
  @RequirePermission('vouchers.void')
  @ApiOperation({ summary: 'Void a voucher with its reason; its cash and posting are reversed' })
  void(@Req() req, @Param('id') id: string, @Body() dto: ReasonDto) {
    return this.vouchers.void(req.user, id, dto.reason);
  }
}

@ApiTags('Vouchers (السندات)')
@Controller('client-companies')
@ApiBearerAuth()
export class ClientCompaniesController {
  constructor(private companies: CompaniesService) {}

  @Get()
  @RequirePermission('companies.view', 'companies.manage', 'vouchers.create')
  @ApiOperation({ summary: 'Client companies with what they were invoiced, paid and still owe' })
  list(@Req() req, @Query() query: SearchQuery) {
    return this.companies.listCompanies(query.q, req.user);
  }

  @Post()
  @RequirePermission('companies.manage')
  @ApiOperation({ summary: 'Add a client company' })
  create(@Req() req, @Body() dto: CompanyDto) {
    return this.companies.createCompany(req.user, dto);
  }

  @Get('meta')
  @RequirePermission('companies.view', 'companies.manage')
  @ApiOperation({ summary: 'The branches and VAT rate the invoice form uses' })
  meta(@Req() req) {
    return this.companies.meta(req.user);
  }

  @Get('invoices')
  @RequirePermission('companies.view', 'companies.manage')
  @ApiOperation({ summary: 'Company invoices with what is paid and left on each' })
  invoices(@Req() req, @Query() query: CompanyInvoicesQuery) {
    return this.companies.listInvoices(query, req.user);
  }

  @Post('invoices')
  @RequirePermission('companies.manage')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'Issue an invoice to a company (INV-B)' })
  createInvoice(@Req() req, @Body() dto: CompanyInvoiceDto) {
    return this.companies.createInvoice(req.user, dto);
  }

  @Get('invoices/:id/printable')
  @RequirePermission('companies.view', 'companies.manage', 'vouchers.view')
  @ApiOperation({ summary: 'A company invoice as printed' })
  printableInvoice(@Req() req, @Param('id') id: string) {
    return this.companies.printableInvoice(id, req.user);
  }

  @Post('invoices/:id/void')
  @RequirePermission('companies.manage')
  @ApiOperation({ summary: 'Void a company invoice with no standing receipts; it stays on record with the reason' })
  voidInvoice(@Req() req, @Param('id') id: string, @Body() dto: ReasonDto) {
    return this.companies.voidInvoice(req.user, id, dto.reason);
  }

  @Get(':id/open-invoices')
  @RequirePermission('vouchers.create', 'companies.view')
  @ApiOperation({ summary: "A company's invoices with something left to pay" })
  openInvoices(@Req() req, @Param('id') id: string) {
    return this.companies.openInvoices(id, req.user);
  }

  @Get(':id/statement')
  @RequirePermission('companies.view', 'companies.manage')
  @ApiOperation({ summary: "A company's statement: invoices, receipts and the running balance" })
  statement(@Req() req, @Param('id') id: string) {
    return this.companies.statement(id, req.user);
  }

  @Patch(':id')
  @RequirePermission('companies.manage')
  @ApiOperation({ summary: 'Edit a client company; its issued invoices keep the details they were issued with' })
  update(@Param('id') id: string, @Body() dto: UpdateCompanyDto) {
    return this.companies.updateCompany(id, dto);
  }
}

@ApiTags('Vouchers (السندات)')
@Controller('suppliers')
@ApiBearerAuth()
export class SuppliersController {
  constructor(private companies: CompaniesService) {}

  @Get()
  @RequirePermission('suppliers.manage', 'vouchers.view', 'vouchers.create')
  @ApiOperation({ summary: 'General suppliers with what they are still owed' })
  list(@Req() req, @Query() query: SearchQuery) {
    return this.companies.listSuppliers(query.q, req.user);
  }

  @Post()
  @RequirePermission('suppliers.manage')
  @ApiOperation({ summary: 'Add a supplier' })
  create(@Req() req, @Body() dto: SupplierDto) {
    return this.companies.createSupplier(req.user, dto);
  }

  @Patch(':id')
  @RequirePermission('suppliers.manage')
  @ApiOperation({ summary: 'Edit or stop a supplier' })
  update(@Param('id') id: string, @Body() dto: UpdateSupplierDto) {
    return this.companies.updateSupplier(id, dto);
  }
}

/**
 * السندات: receipt and payment vouchers and their posting to the accounts, the client companies invoiced by hand and the
 * general suppliers. The hotel and bus office statements are written through their own services, provided here as the
 * closings module does.
 */
@Module({
  imports: [CashModule],
  controllers: [FinanceVouchersController, ClientCompaniesController, SuppliersController],
  providers: [FinanceVouchersService, CompaniesService, HotelsService, BusAccountsService, TripAccountsService],
  // Bus charters (حجز باصات) bill their company and take its receipts through these.
  exports: [FinanceVouchersService, CompaniesService],
})
export class FinanceVouchersModule {}
