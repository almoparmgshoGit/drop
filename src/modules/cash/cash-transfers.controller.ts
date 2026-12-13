import { Body, Controller, Get, Param, Post, Query, Req, UploadedFiles, UseInterceptors } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { MAX_INVOICE_BYTES, MAX_INVOICES, UploadedInvoice } from './cash.service';
import { BranchToCityDto, CityToBranchDto, CityToOwnerDto, ReceiveTransferDto, ReverseTransferDto, TransferReasonDto, TransfersQuery } from './cash-transfers.dto';
import { CashTransfersService } from './cash-transfers.service';

const VIEWERS = ['remittances.view', 'remittances.create', 'remittances.match', 'owner.confirm', 'city_box.view', 'city_box.operate', 'cash.overview', 'cash.view'] as const;

/** /cash-transfers: send, receive, cancel and reverse transfers. */
@ApiTags('Cash transfers')
@Controller('cash-transfers')
@ApiBearerAuth()
export class CashTransfersController {
  constructor(private transfers: CashTransfersService) {}

  @Get()
  @RequirePermission(...VIEWERS)
  @ApiOperation({ summary: 'The transfers register in scope, newest first, with serial, from → to and status' })
  list(@Req() req, @Query() query: TransfersQuery) {
    return this.transfers.list(req.user, query);
  }

  @Get('branch-to-city/preview')
  @RequirePermission('remittances.create', 'cash.operate')
  @ApiOperation({ summary: "The «توريد لصندوق المدينة» form: the open box's expected balance, or the closed drawers when no box is open" })
  preview(@Req() req, @Query('branchId') branchId: string) {
    return this.transfers.branchPreview(req.user, branchId);
  }

  @Get(':id')
  @RequirePermission(...VIEWERS)
  @ApiOperation({ summary: 'One transfer with its drawers, movements, city ledger lines and reversals' })
  get(@Req() req, @Param('id') id: string) {
    return this.transfers.get(req.user, id);
  }

  @Post('branch-to-city')
  @RequirePermission('remittances.create', 'cash.operate')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UseInterceptors(FilesInterceptor('receipts', MAX_INVOICES, { limits: { fileSize: MAX_INVOICE_BYTES } }))
  @ApiOperation({ summary: "Send cash to the city box (or the bank, with the slip): by amount out of today's open box, else the closed unremitted drawers" })
  branchToCity(@Req() req, @Body() dto: BranchToCityDto, @UploadedFiles() files?: UploadedInvoice[]) {
    return this.transfers.branchToCity(req.user, dto, files);
  }

  @Post('city-to-branch')
  @RequirePermission('city_box.operate')
  @ApiOperation({ summary: 'Fund a branch of the city out of the city box' })
  cityToBranch(@Req() req, @Body() dto: CityToBranchDto) {
    return this.transfers.cityToBranch(req.user, dto);
  }

  @Post('city-to-owner')
  @RequirePermission('city_box.operate')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UseInterceptors(FilesInterceptor('receipts', MAX_INVOICES, { limits: { fileSize: MAX_INVOICE_BYTES } }))
  @ApiOperation({ summary: 'Send city box cash to the owner (confirmed with his code) or the bank (slip required, matched by the accountant)' })
  cityToOwner(@Req() req, @Body() dto: CityToOwnerDto, @UploadedFiles() files?: UploadedInvoice[]) {
    return this.transfers.cityToOwner(req.user, dto, files);
  }

  @Post(':id/receive')
  @RequirePermission('city_box.operate', 'cash.operate')
  @ApiOperation({ summary: 'Count a transfer and enter what was received; a shortage becomes a custody on the sending box responsible' })
  receive(@Req() req, @Param('id') id: string, @Body() dto: ReceiveTransferDto) {
    return this.transfers.receive(req.user, id, dto);
  }

  @Post(':id/cancel')
  @RequirePermission('remittances.create', 'remittances.match', 'city_box.operate', 'cash.operate')
  @ApiOperation({ summary: 'Withdraw a transfer still on its way; its cash goes back where it left' })
  cancel(@Req() req, @Param('id') id: string, @Body() dto: TransferReasonDto) {
    return this.transfers.cancel(req.user, id, dto.reason);
  }

  @Post(':id/reverse')
  @RequirePermission('cash.reverse')
  @ApiOperation({ summary: 'A reversing transfer (قيد عكسي) on a received one, with its reason; the original stays' })
  reverse(@Req() req, @Param('id') id: string, @Body() dto: ReverseTransferDto) {
    return this.transfers.reverse(req.user, id, dto);
  }
}
