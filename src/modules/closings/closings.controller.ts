import { Body, Controller, ForbiddenException, Get, Param, Post, Query, Req, StreamableFile, UploadedFiles, UseInterceptors } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { MAX_INVOICE_BYTES, MAX_INVOICES, UploadedInvoice } from '../cash/cash.service';
import { ApproveClosingDto, ClosingQuery, ClosingsListQuery, CreateGeneralExpenseDto, GeneralExpensesQuery, PendingExpensesQuery, RejectGeneralExpenseDto, VoidClosingDto, VoidGeneralExpenseDto } from './closings.dto';
import { ClosingsService } from './closings.service';
import { seesEveryCity } from '../../common/utils/permission-scope.util';

/** A closing covers every branch, so approving or voiding one is for who reaches every city (an admin, cities.all; 2026-12-13). */
const assertEveryCity = (user: Parameters<typeof seesEveryCity>[0]) => {
  if (!seesEveryCity(user)) throw new ForbiddenException('التقفيل يشمل كل الفروع، فاعتماده وإلغاؤه لمن يرى كل المدن');
};
import { GeneralExpensesService } from './general-expenses.service';

@ApiTags('Closings')
@Controller('closings')
@ApiBearerAuth()
export class ClosingsController {
  constructor(private closings: ClosingsService) {}

  @Get('preview')
  @RequirePermission('closings.view')
  // A year's closing reads every trip and payment of the year, so a burst of them is refused.
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'A closing of the accounts (trips, employees or everything) for a trip, month, quarter, year or period, worked out now' })
  preview(@Req() req, @Query() query: ClosingQuery) {
    return this.closings.preview(query, req.user);
  }

  @Get()
  @RequirePermission('closings.view')
  @ApiOperation({ summary: 'Approved closings, newest first' })
  list(@Req() req, @Query() query: ClosingsListQuery) {
    return this.closings.list(query, req.user);
  }

  @Post()
  @RequirePermission('closings.approve')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Approve a closing: its figures are saved as they stand and cannot change afterwards' })
  approve(@Req() req, @Body() dto: ApproveClosingDto) {
    assertEveryCity(req.user);
    return this.closings.approve(req.user, dto);
  }

  @Get(':id')
  @RequirePermission('closings.view')
  @ApiOperation({ summary: 'An approved closing as it was saved' })
  get(@Req() req, @Param('id') id: string, @Query() query: ClosingsListQuery) {
    return this.closings.get(id, req.user, query.cityId);
  }

  @Post(':id/void')
  @RequirePermission('closings.approve')
  @ApiOperation({ summary: 'Void an approved closing so its period can be closed again; it stays on record with the reason' })
  void(@Req() req, @Param('id') id: string, @Body() dto: VoidClosingDto) {
    assertEveryCity(req.user);
    return this.closings.void(req.user, id, dto.reason);
  }
}

@ApiTags('Closings')
@Controller('general-expenses')
@ApiBearerAuth()
export class GeneralExpensesController {
  constructor(private expenses: GeneralExpensesService) {}

  @Get()
  @RequirePermission('expenses.view', 'expenses.manage', 'city_box.view', 'city_box.expenses')
  @ApiOperation({ summary: 'Premises rents and office expenses in a period, with their totals by category (approved only)' })
  list(@Req() req, @Query() query: GeneralExpensesQuery) {
    return this.expenses.list(query, req.user);
  }

  @Get('pending')
  @RequirePermission('expenses.approve_city', 'expenses.approve_owner', 'cash.operate')
  @ApiOperation({ summary: 'Expenses above a box limit waiting for this person to approve or reject them' })
  pending(@Req() req, @Query() query: PendingExpensesQuery) {
    return this.expenses.pending(req.user, query);
  }

  // A cashier pays trip expenses from their own box (cash.operate); a city's staff pay from the city box (city_box.expenses).
  @Post()
  @RequirePermission('expenses.manage', 'cash.operate', 'city_box.expenses')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @UseInterceptors(FilesInterceptor('invoices', MAX_INVOICES, { limits: { fileSize: MAX_INVOICE_BYTES } }))
  @ApiOperation({ summary: 'Record an expense, with its invoices, paid from the cashier, branch or city box; above the box limit it waits for approval' })
  create(@Req() req, @Body() dto: CreateGeneralExpenseDto, @UploadedFiles() files?: UploadedInvoice[]) {
    return this.expenses.create(req.user, dto, files);
  }

  @Post(':id/approve')
  @RequirePermission('expenses.approve_city', 'expenses.approve_owner', 'cash.operate')
  @ApiOperation({ summary: 'Approve an expense waiting for approval: its cash leaves the box now' })
  approve(@Req() req, @Param('id') id: string) {
    return this.expenses.approve(req.user, id);
  }

  @Post(':id/reject')
  @RequirePermission('expenses.approve_city', 'expenses.approve_owner', 'cash.operate')
  @ApiOperation({ summary: 'Reject an expense waiting for approval: nothing moves' })
  reject(@Req() req, @Param('id') id: string, @Body() dto: RejectGeneralExpenseDto) {
    return this.expenses.reject(req.user, id, dto.reason);
  }

  @Post(':id/void')
  @RequirePermission('expenses.manage', 'city_box.expenses')
  @ApiOperation({ summary: 'Void an expense; a paid one is reversed into its box, and it stays on record with the reason' })
  void(@Req() req, @Param('id') id: string, @Body() dto: VoidGeneralExpenseDto) {
    return this.expenses.void(req.user, id, dto.reason);
  }

  @Get('attachments/:id')
  @RequirePermission('expenses.view', 'expenses.manage', 'city_box.view', 'city_box.expenses', 'expenses.approve_city', 'expenses.approve_owner')
  @ApiOperation({ summary: 'Download an invoice attached to an expense' })
  async attachment(@Req() req, @Param('id') id: string) {
    const file = await this.expenses.attachment(id, req.user);
    return new StreamableFile(Buffer.from(file.data), {
      type: file.mimeType,
      length: file.size,
      // Always a download, so a crafted file can never run inside the API's origin.
      disposition: `attachment; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
    });
  }
}
