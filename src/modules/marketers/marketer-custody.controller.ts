import { Body, Controller, Get, Param, Post, Req, StreamableFile, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { UploadedInvoice } from '../cash/cash.service';
import { MarketerCustodyService, MAX_RECEIPT_BYTES } from './marketer-custody.service';
import { CustodyCashDto, CustodyTransferDto, MarketerCollectDto, ReasonDto } from './marketers.dto';

/**
 * عهدة المسوّق: the marketer's own side (me/…) and the office's (marketers.custody). A prefix of its own, so none of
 * these paths is ever read as a marketer's id by the marketers controller.
 */
@ApiTags('Marketers')
@Controller('marketer-custody')
@ApiBearerAuth()
export class MarketerCustodyController {
  constructor(private custody: MarketerCustodyService) {}

  @Get('me')
  @RequirePermission('marketers.request')
  @ApiOperation({ summary: "The signed-in marketer's custody: held, cap, collections and settlements" })
  mine(@Req() req) {
    return this.custody.mine(req.user);
  }

  @Post('me/bookings/:bookingId/collect')
  @RequirePermission('marketers.request')
  @ApiOperation({ summary: 'Collect cash from the customer of an own booking into the marketer custody' })
  collect(@Req() req, @Param('bookingId') bookingId: string, @Body() dto: MarketerCollectDto) {
    return this.custody.collect(req.user, bookingId, dto);
  }

  @Post('me/transfers')
  @RequirePermission('marketers.request')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UseInterceptors(FileInterceptor('receipt', { limits: { fileSize: MAX_RECEIPT_BYTES } }))
  @ApiOperation({ summary: 'Record a bank transfer of custody with its receipt; the office confirms it' })
  transfer(@Req() req, @Body() dto: CustodyTransferDto, @UploadedFile() file?: UploadedInvoice) {
    return this.custody.recordTransfer(req.user, dto, file);
  }

  @Get()
  @RequirePermission('marketers.custody')
  @ApiOperation({ summary: 'Every marketer holding custody, with the totals' })
  overview(@Req() req) {
    return this.custody.overview(req.user);
  }

  @Get('transfers/pending')
  @RequirePermission('marketers.custody')
  @ApiOperation({ summary: 'Bank transfers waiting for confirmation' })
  pending(@Req() req) {
    return this.custody.pendingTransfers(req.user);
  }

  @Get('marketers/:marketerId')
  @RequirePermission('marketers.custody')
  @ApiOperation({ summary: "One marketer's custody" })
  ofMarketer(@Req() req, @Param('marketerId') marketerId: string) {
    return this.custody.ofMarketer(marketerId, req.user);
  }

  @Post('marketers/:marketerId/cash')
  @RequirePermission('marketers.custody')
  @ApiOperation({ summary: "Receive a marketer's custody in cash into the cashier's own box" })
  receiveCash(@Req() req, @Param('marketerId') marketerId: string, @Body() dto: CustodyCashDto) {
    return this.custody.receiveCash(req.user, marketerId, dto);
  }

  @Post('marketers/:marketerId/transfers')
  @RequirePermission('marketers.custody')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UseInterceptors(FileInterceptor('receipt', { limits: { fileSize: MAX_RECEIPT_BYTES } }))
  @ApiOperation({ summary: 'Record a bank transfer the marketer made (confirmed at once)' })
  transferFor(@Req() req, @Param('marketerId') marketerId: string, @Body() dto: CustodyTransferDto, @UploadedFile() file?: UploadedInvoice) {
    return this.custody.recordTransferFor(req.user, marketerId, dto, file);
  }

  @Post('settlements/:id/confirm')
  @RequirePermission('marketers.custody')
  @ApiOperation({ summary: 'Confirm a bank transfer' })
  confirm(@Req() req, @Param('id') id: string) {
    return this.custody.confirm(req.user, id);
  }

  @Post('settlements/:id/reject')
  @RequirePermission('marketers.custody')
  @ApiOperation({ summary: 'Reject a bank transfer; its cash is the marketer custody again' })
  reject(@Req() req, @Param('id') id: string, @Body() dto: ReasonDto) {
    return this.custody.reject(req.user, id, dto.reason);
  }

  @Get('settlements/:id/receipt')
  @RequirePermission('marketers.custody', 'marketers.request')
  @ApiOperation({ summary: 'Download a transfer receipt' })
  async receipt(@Req() req, @Param('id') id: string) {
    const file = await this.custody.receipt(req.user, id);
    return new StreamableFile(Buffer.from(file.data), {
      type: file.mimeType,
      length: file.size,
      // Always a download, so a crafted file can never run inside the API's origin.
      disposition: `attachment; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
    });
  }
}
