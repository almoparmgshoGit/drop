import { Body, Controller, Delete, Get, Module, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { CompaniesService } from '../finance-vouchers/companies.service';
import { ConfirmRequestDto, GenerateRequestsDto, NextRequestCodeQuery, RequestReasonDto, RequestsQuery, SupplierRequestDto, TripLinesQuery } from './supplier-requests.dto';
import { SupplierRequestsService } from './supplier-requests.service';

@ApiTags('Supplier requests (طلبات الموردين)')
@Controller('supplier-requests')
@ApiBearerAuth()
export class SupplierRequestsController {
  constructor(private requests: SupplierRequestsService) {}

  @Get()
  @RequirePermission('supplier_requests.view', 'supplier_requests.manage')
  @ApiOperation({ summary: 'Bus charter requests, room booking requests and quotations, filtered' })
  list(@Req() req, @Query() query: RequestsQuery) {
    return this.requests.list(query, req.user);
  }

  @Get('options')
  @RequirePermission('supplier_requests.manage')
  @ApiOperation({ summary: 'What the request form picks from: branches, hotels, bus offices, companies, trips, default terms' })
  options(@Req() req) {
    return this.requests.options(req.user);
  }

  @Get('next-code')
  @RequirePermission('supplier_requests.manage')
  @ApiOperation({ summary: 'The number the next request of a kind would take that month' })
  nextCode(@Query() query: NextRequestCodeQuery) {
    return this.requests.nextCode(query);
  }

  @Get('trip-lines')
  @RequirePermission('supplier_requests.manage')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiOperation({ summary: "Lines made from the system's trips: a period's buses, or a trip's rooms at a hotel" })
  tripLines(@Req() req, @Query() query: TripLinesQuery) {
    return this.requests.tripLines(query, req.user);
  }

  @Get(':id')
  @RequirePermission('supplier_requests.view', 'supplier_requests.manage')
  @ApiOperation({ summary: 'A request with its confirmation' })
  detail(@Req() req, @Param('id') id: string) {
    return this.requests.detail(id, req.user);
  }

  @Get(':id/printable')
  @RequirePermission('supplier_requests.view', 'supplier_requests.manage')
  @ApiOperation({ summary: 'A request as printed' })
  printable(@Req() req, @Param('id') id: string) {
    return this.requests.printable(id, req.user);
  }

  @Post()
  @RequirePermission('supplier_requests.manage')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: 'Issue a request or quotation, or keep it as a draft' })
  create(@Req() req, @Body() dto: SupplierRequestDto) {
    return this.requests.create(req.user, dto);
  }

  @Patch(':id')
  @RequirePermission('supplier_requests.manage')
  @ApiOperation({ summary: 'Change a request until it is confirmed; a draft is issued with draft=false' })
  update(@Req() req, @Param('id') id: string, @Body() dto: SupplierRequestDto) {
    return this.requests.update(id, dto, req.user);
  }

  @Delete(':id')
  @RequirePermission('supplier_requests.manage')
  @ApiOperation({ summary: 'Delete a draft; an issued request is cancelled instead' })
  remove(@Req() req, @Param('id') id: string) {
    return this.requests.remove(id, req.user);
  }

  @Post(':id/confirm')
  @RequirePermission('supplier_requests.manage')
  @ApiOperation({ summary: "Record the supplier's confirmation (or the client's acceptance of a quotation)" })
  confirm(@Req() req, @Param('id') id: string, @Body() dto: ConfirmRequestDto) {
    return this.requests.confirm(req.user, id, dto);
  }

  @Post(':id/reject')
  @RequirePermission('supplier_requests.manage')
  @ApiOperation({ summary: 'The supplier declined, or the client refused the quotation, with the reason' })
  reject(@Req() req, @Param('id') id: string, @Body() dto: RequestReasonDto) {
    return this.requests.reject(req.user, id, dto.reason);
  }

  @Post(':id/cancel')
  @RequirePermission('supplier_requests.manage')
  @ApiOperation({ summary: 'Cancel a request with its reason' })
  cancel(@Req() req, @Param('id') id: string, @Body() dto: RequestReasonDto) {
    return this.requests.cancel(req.user, id, dto.reason);
  }

  @Post(':id/reopen')
  @RequirePermission('supplier_requests.manage')
  @ApiOperation({ summary: 'Reopen a refused or cancelled request' })
  reopen(@Req() req, @Param('id') id: string) {
    return this.requests.reopen(id, req.user);
  }

  @Post(':id/generate')
  @RequirePermission('supplier_requests.manage')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: "Make draft bus and hotel requests from an accepted quotation's lines" })
  generate(@Req() req, @Param('id') id: string, @Body() dto: GenerateRequestsDto) {
    return this.requests.generate(req.user, id, dto);
  }

  @Post(':id/invoice')
  @RequirePermission('supplier_requests.manage')
  @ApiOperation({ summary: 'Turn an accepted quotation into a company invoice (INV-B)' })
  toInvoice(@Req() req, @Param('id') id: string) {
    return this.requests.toInvoice(req.user, id);
  }
}

/** طلبات الموردين: bus charter requests (BR), room booking requests (RQ) and quotations (QT). */
@Module({
  controllers: [SupplierRequestsController],
  providers: [SupplierRequestsService, CompaniesService],
})
export class SupplierRequestsModule {}
