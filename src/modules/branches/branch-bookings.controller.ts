import { BadRequestException, Body, Controller, Get, HttpCode, Param, Post, Query, Req, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { DeclineDto } from '../marketers/marketers.dto';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission, SellsForeignTrips } from '../../common/decorators/auth.decorators';
import { BranchBookingsService } from './branch-bookings.service';
import { BranchQuery, CreateJourneyDto, CustomerLookupQuery, DocumentCodeDto, JourneyQuoteDto, RebookDto, SeatMapQuery, TripSearchQuery } from './branches.dto';

const MAX_DOCUMENT_PHOTO_BYTES = 8 * 1024 * 1024;

@ApiTags('Branch bookings')
@Controller('branch-bookings')
@ApiBearerAuth()
export class BranchBookingsController {
  constructor(private bookings: BranchBookingsService) {}

  @Get('marketer-approvals')
  @RequirePermission('bookings.create', 'marketers.view')
  @ApiOperation({ summary: 'Bookings and stays marketers made themselves, waiting for a cashier' })
  marketerApprovals() {
    return this.bookings.marketerApprovals();
  }

  @Get('marketer-approvals/count')
  @RequirePermission('bookings.create', 'marketers.view')
  @ApiOperation({ summary: 'How many marketer bookings wait for a cashier' })
  marketerApprovalsCount() {
    return this.bookings.marketerApprovalsCount();
  }

  @Post('marketer-approvals/:key/approve')
  @HttpCode(200)
  @RequirePermission('bookings.create', 'marketers.view')
  @ApiOperation({ summary: 'Approve a marketer booking group: confirmed, invoiced, unpaid until a branch collects' })
  approveMarketer(@Req() req, @Param('key') key: string) {
    return this.bookings.approveMarketerBooking(req.user, key);
  }

  @Post('marketer-approvals/:key/decline')
  @HttpCode(200)
  @RequirePermission('bookings.create', 'marketers.view')
  @ApiOperation({ summary: 'Decline a marketer booking group: cancelled and its seats freed' })
  declineMarketer(@Req() req, @Param('key') key: string, @Body() dto: DeclineDto) {
    return this.bookings.declineMarketerBooking(req.user, key, dto.reason ?? '');
  }

  @Get('context')
  @RequirePermission('bookings.create', 'marketers.request')
  @ApiOperation({ summary: 'Which branches the caller sells from and what they may do at the counter' })
  context(@Req() req) {
    return this.bookings.context(req.user);
  }

  @Get('trips')
  @RequirePermission('bookings.create', 'marketers.request')
  @ApiOperation({ summary: 'Trips open for sale at branches' })
  trips(@Req() req, @Query() query: TripSearchQuery) {
    return this.bookings.searchTrips(query, req.user);
  }

  @Get('packages')
  @RequirePermission('bookings.create', 'marketers.request')
  @ApiOperation({ summary: 'Fixed packages on sale at branches, with their departures and the trips back' })
  fixedPackages(@Req() req) {
    return this.bookings.fixedPackages(req.user);
  }

  @Get('trips/:id/seats')
  @SellsForeignTrips()
  @RequirePermission('bookings.create', 'marketers.request')
  @ApiOperation({ summary: 'Seat map of a trip open for sale at branches' })
  seats(@Param('id') id: string, @Query() query: SeatMapQuery) {
    return this.bookings.seatMap(id, query.freeFor);
  }

  @Get('hotels')
  @RequirePermission('bookings.create', 'marketers.request')
  @ApiOperation({ summary: 'Hotels with their customer prices; contract rates stay out' })
  hotels() {
    return this.bookings.hotels();
  }

  @Get('customer')
  @RequirePermission('bookings.create')
  @ApiOperation({ summary: 'Fill the form from an earlier customer with this phone' })
  customer(@Req() req, @Query() query: CustomerLookupQuery) {
    return this.bookings.findCustomer(query.phone, req.user);
  }

  @Get('customer/wallet')
  @RequirePermission('collections.collect')
  @ApiOperation({ summary: 'What the customer with this phone can pay from their wallet' })
  customerWallet(@Req() req, @Query() query: CustomerLookupQuery) {
    return this.bookings.customerWallet(req.user, query.phone);
  }

  @Post('document')
  @HttpCode(200)
  @RequirePermission('bookings.create', 'marketers.request')
  @Throttle({ default: { limit: 40, ttl: 60_000 } })
  @ApiOperation({ summary: 'A traveller from the barcode of their ID, or from what a document reader typed' })
  documentCode(@Req() req, @Body() dto: DocumentCodeDto) {
    return this.bookings.travellerFromCode(dto.code, req.user);
  }

  @Post('document/photo')
  @HttpCode(200)
  @RequirePermission('bookings.create', 'marketers.request')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @UseInterceptors(FileInterceptor('photo', { limits: { fileSize: MAX_DOCUMENT_PHOTO_BYTES } }))
  @ApiOperation({ summary: 'A traveller from a photo of their passport page or ID card back; the photo is not kept' })
  documentPhoto(@Req() req, @UploadedFile() file?: { buffer: Buffer }) {
    if (!file?.buffer?.length) throw new BadRequestException('التقط صورة الوثيقة أولًا');
    return this.bookings.travellerFromPhoto(file.buffer, req.user);
  }

  @Get('recent')
  @RequirePermission('bookings.create', 'bookings.view')
  @ApiOperation({ summary: 'The last ten branch bookings added or changed' })
  recent(@Req() req, @Query() query: BranchQuery) {
    return this.bookings.recent(req.user, query.branchId);
  }

  @Post('quote')
  @SellsForeignTrips()
  @RequirePermission('bookings.create', 'marketers.request')
  @ApiOperation({ summary: 'Price a journey; the screen only shows this result' })
  quote(@Req() req, @Body() dto: JourneyQuoteDto) {
    return this.bookings.quote(dto, req.user);
  }

  @Get('edit/:bookingId')
  @SellsForeignTrips()
  @RequirePermission('bookings.rebook')
  @ApiOperation({ summary: 'An existing booking as the counter form opens it for editing, with what was paid on it' })
  editSource(@Req() req, @Param('bookingId') bookingId: string) {
    return this.bookings.editSource(req.user, bookingId);
  }

  @Post('edit/:bookingId')
  @SellsForeignTrips()
  @RequirePermission('bookings.rebook')
  @ApiOperation({ summary: 'Replace a booking with its edited version: the old one is cancelled and what was paid carries over' })
  rebook(@Req() req, @Param('bookingId') bookingId: string, @Body() dto: RebookDto) {
    return this.bookings.rebook(req.user, bookingId, dto);
  }

  @Post()
  @SellsForeignTrips()
  @RequirePermission('bookings.create', 'marketers.request')
  @ApiOperation({ summary: 'Register a booking or package at a branch, with any payments taken' })
  create(@Req() req, @Body() dto: CreateJourneyDto) {
    return this.bookings.create(req.user, dto);
  }
}
