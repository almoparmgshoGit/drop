import { scopeFor } from '../../common/utils/permission-scope.util';
import { Controller, Post, Get, Delete, Param, Body, Req, Headers, Query } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { BookingsService } from './bookings.service';
import { BookingsAdminService } from './bookings-admin.service';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import {
  AdminCancelDto,
  CreateBookingDto,
  HoldSeatsDto,
  QuoteDto,
  ReleaseHoldDto,
  RequestCancellationDto,
  ReviewCancellationDto,
} from './bookings.dto';

@ApiTags('Bookings')
@Controller('bookings')
@ApiBearerAuth()
export class BookingsController {
  constructor(
    private bookingsService: BookingsService,
    private admin: BookingsAdminService,
  ) {}

  @Post('quote')
  @ApiOperation({ summary: 'Server-side price calculation for a booking' })
  async quote(@Req() req, @Body() dto: QuoteDto) {
    return this.bookingsService.quote(req.user.userId, dto);
  }

  @Get('stay-hotels/:tripId')
  @ApiOperation({ summary: 'Hotels a customer may add to a transport booking on this trip, with the room types each sells' })
  async getStayHotels(@Param('tripId') tripId: string, @Query('returnOnly') returnOnly?: string) {
    // Return only: the customer stays where the trip leaves from, before taking it back.
    return this.bookingsService.stayHotels(tripId, { returnOnly: returnOnly === 'true' });
  }

  @Get('seat-map/:tripId')
  @ApiOperation({ summary: 'Seat map of a trip from the current user point of view' })
  async getSeatMap(@Req() req, @Param('tripId') tripId: string, @Query('packageId') packageId?: string, @Query('from') from?: string, @Query('to') to?: string) {
    // From the packages tab, the seats as that package sells them; otherwise as an ordinary trip.
    // On a multi-city route, from/to price the seat for the customer's boarding city and destination.
    const city = (value?: string) => (typeof value === 'string' && value ? value.slice(0, 100) : undefined);
    return this.bookingsService.getSeatMap(req.user.userId, tripId, packageId || undefined, { from: city(from), to: city(to) });
  }

  @Post('holds')
  @ApiOperation({ summary: 'Temporarily reserve seats while the user completes the booking' })
  async holdSeats(@Req() req, @Body() dto: HoldSeatsDto) {
    return this.bookingsService.holdSeats(req.user.userId, dto);
  }

  @Delete('holds')
  @ApiOperation({ summary: 'Release seats held by the current user on a trip' })
  async releaseHolds(@Req() req, @Body() dto: ReleaseHoldDto) {
    return this.bookingsService.releaseHolds(req.user.userId, dto.tripId);
  }

  @Post()
  @ApiOperation({ summary: 'Create a one-way or round-trip booking with idempotency support' })
  async createBooking(
    @Req() req,
    @Body() dto: CreateBookingDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.bookingsService.createBooking(req.user.userId, dto, idempotencyKey);
  }

  @Get()
  @ApiOperation({ summary: 'List authenticated user bookings' })
  async getMyBookings(@Req() req) {
    return this.bookingsService.getMyBookings(req.user.userId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get booking details with IDOR protection' })
  async getBookingById(@Req() req, @Param('id') id: string) {
    // Staff: the bookings of their branch, or of their cities when bookings.view is «مدينته»; every booking for cities.all.
    const scope = scopeFor(req.user, ['bookings.view', 'bookings.list']);
    const staff = req.user.permissions.includes('bookings.view');
    return this.bookingsService.getBookingById(req.user.userId, id, staff && scope.kind === 'ALL', staff ? scope : false);
  }

  @Post(':id/cancel')
  @ApiOperation({ summary: 'Customer requests a cancellation for review' })
  async requestCancellation(@Req() req, @Param('id') id: string, @Body() dto: RequestCancellationDto) {
    return this.bookingsService.requestCancellation(req.user.userId, id, dto.reason);
  }

  @Post(':id/cancellation/review')
  @RequirePermission('cancellations.review', 'cancellations.approve')
  @ApiOperation({ summary: 'Approve or reject a pending cancellation request' })
  async reviewCancellation(@Req() req, @Param('id') id: string, @Body() dto: ReviewCancellationDto) {
    // The same reach as a direct cancellation: a booking the reviewer may see (own branch, or shared in their city).
    await this.admin.assertVisible(req.user, id, ['cancellations.review', 'cancellations.approve']);
    return this.bookingsService.reviewCancellation(req.user, id, dto, req.ip);
  }

  @Post(':id/admin-cancel')
  @RequirePermission('bookings.cancel')
  @ApiOperation({ summary: 'Cancel a booking directly from the admin panel' })
  async adminCancel(@Req() req, @Param('id') id: string, @Body() dto: AdminCancelDto) {
    // Staff act on the bookings in their reach only (own branch, or their cities at «مدينته»), as everywhere else on bookings.
    await this.admin.assertVisible(req.user, id, ['bookings.cancel']);
    return this.bookingsService.adminCancel(req.user, id, dto, req.ip);
  }

  @Get(':id/passengers/:passengerId/cancel-estimate')
  @RequirePermission('bookings.cancel')
  @ApiOperation({ summary: "What cancelling one passenger's ticket would move, and what the cancellation policy suggests refunding" })
  async ticketCancelEstimate(@Req() req, @Param('id') id: string, @Param('passengerId') passengerId: string) {
    await this.admin.assertVisible(req.user, id, ['bookings.cancel']);
    return this.bookingsService.ticketCancelEstimate(id, passengerId);
  }

  @Post(':id/passengers/:passengerId/cancel')
  @RequirePermission('bookings.cancel')
  @ApiOperation({ summary: "Cancel one passenger's ticket; the rest of the booking keeps travelling" })
  async cancelTicket(@Req() req, @Param('id') id: string, @Param('passengerId') passengerId: string, @Body() dto: AdminCancelDto) {
    await this.admin.assertVisible(req.user, id, ['bookings.cancel']);
    return this.bookingsService.adminCancelTicket(req.user, id, passengerId, dto, req.ip);
  }
}
