import { BadRequestException, Body, Controller, Get, Headers, HttpCode, Module, Param, Patch, Post, Query, Req, UploadedFiles, UseInterceptors } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Public, RequirePermission } from '../../common/decorators/auth.decorators';
import { DeclineDto } from '../marketers/marketers.dto';
import {
  AdminCancelStayDto,
  AdminStaysQuery,
  BranchStayQuoteDto,
  CollectStayDto,
  CreateBranchStayDto,
  CreateStayDto,
  RateStayDto,
  RejectStayCancelDto,
  RequestStayCancelDto,
  SendStayWhatsappDto,
  StayEarlyCheckInDto,
  StayHotelsQuery,
  StayQuoteDto,
  UpdateHotelRatingDto,
} from './stays.dto';
import { StaysService } from './stays.service';
import { BranchesModule } from '../branches/branches.module';
import { CashModule } from '../cash/cash.module';
import { RoomCardsModule } from '../room-cards/room-cards.module';

const MAX_WHATSAPP_IMAGES = 3;
const MAX_WHATSAPP_IMAGE_BYTES = 5 * 1024 * 1024;

/** Hotel-only stays ("سكن فقط") the customer books from the app, with no trip. */
@ApiTags('Stays')
@Controller('stays')
@ApiBearerAuth()
class StaysController {
  constructor(private stays: StaysService) {}

  @Public()
  @Get('cities')
  @ApiOperation({ summary: 'Cities with at least one active hotel that has a customer price' })
  cities() {
    return this.stays.cities();
  }

  @Public()
  @Get('hotels')
  @ApiOperation({ summary: 'Active hotels in a city with the total for the given stay, cheapest first' })
  hotels(@Query() query: StayHotelsQuery) {
    return this.stays.hotels(query);
  }

  @Public()
  @Get('hotels/:id')
  @ApiOperation({ summary: 'A hotel as the customer reads it: photos, services, prices, ratings and recent reviews' })
  hotel(@Param('id') id: string) {
    return this.stays.hotelDetail(id);
  }

  @Post('quote')
  @HttpCode(200)
  @ApiOperation({ summary: 'Server-side price of a stay, with the wallet\'s ordinary balance and the cancellation policy' })
  quote(@Req() req, @Body() dto: StayQuoteDto) {
    return this.stays.quote(req.user.userId, dto);
  }

  @Post()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Book and pay for a stay, with idempotency support' })
  create(@Req() req, @Body() dto: CreateStayDto, @Headers('idempotency-key') idempotencyKey?: string) {
    return this.stays.create(req.user.userId, dto, idempotencyKey);
  }

  @Get('mine')
  @ApiOperation({ summary: 'The customer\'s stays, newest first' })
  mine(@Req() req) {
    return this.stays.mine(req.user.userId);
  }

  @Get('mine/:id')
  @ApiOperation({ summary: 'One of the customer\'s stays with its cancellation terms' })
  mineDetail(@Req() req, @Param('id') id: string) {
    return this.stays.mineDetail(req.user.userId, id);
  }

  @Post('mine/:id/cancel')
  @HttpCode(200)
  @ApiOperation({ summary: 'Customer asks to cancel a stay before check-in; staff review it' })
  cancel(@Req() req, @Param('id') id: string, @Body() dto: RequestStayCancelDto) {
    return this.stays.requestCancel(req.user.userId, id, dto.reason);
  }

  @Post('mine/:id/rating')
  @HttpCode(200)
  @ApiOperation({ summary: 'Customer rates a stay once, after check-out' })
  rate(@Req() req, @Param('id') id: string, @Body() dto: RateStayDto) {
    return this.stays.rate(req.user.userId, id, dto);
  }
}

@ApiTags('Stays')
@Controller('admin/stays')
@ApiBearerAuth()
class AdminStaysController {
  constructor(private stays: StaysService) {}

  @Get()
  @RequirePermission('hotels.view')
  @ApiOperation({ summary: 'Hotel-only stays booked from the app, filtered and paged' })
  list(@Req() req, @Query() query: AdminStaysQuery) {
    return this.stays.adminList(query, req.user.permissions.includes('hotels.rates'), req.user);
  }

  @Post('quote')
  @HttpCode(200)
  @RequirePermission('bookings.create', 'marketers.request')
  @ApiOperation({ summary: 'Price a stay a branch (or a marketer) is about to book: private rooms for the guests, by the night' })
  branchQuote(@Req() req, @Body() dto: BranchStayQuoteDto) {
    return this.stays.branchQuote(dto, req.user);
  }

  @Post()
  @RequirePermission('bookings.create', 'marketers.request')
  @ApiOperation({ summary: 'Book a stay for a customer at the counter (paid in full, in part or not yet), or a marketer own unpaid stay' })
  branchCreate(@Req() req, @Body() dto: CreateBranchStayDto) {
    return this.stays.branchCreate(req.user, dto);
  }

  @Post(':id/marketer-approve')
  @HttpCode(200)
  @RequirePermission('bookings.create', 'marketers.view')
  @ApiOperation({ summary: 'Approve a marketer own stay: confirmed, still unpaid, collected at a branch' })
  approveMarketer(@Req() req, @Param('id') id: string) {
    return this.stays.approveMarketerStay(req.user, id);
  }

  @Post(':id/marketer-decline')
  @HttpCode(200)
  @RequirePermission('bookings.create', 'marketers.view')
  @ApiOperation({ summary: 'Decline a marketer own stay: cancelled, nothing was paid' })
  declineMarketer(@Req() req, @Param('id') id: string, @Body() dto: DeclineDto) {
    return this.stays.declineMarketerStay(req.user, id, dto.reason ?? '');
  }

  @Post(':id/collect')
  @HttpCode(200)
  @RequirePermission('collections.collect')
  @ApiOperation({ summary: 'Take a payment for what a stay still owes; cash goes into the employee\'s drawer' })
  collect(@Req() req, @Param('id') id: string, @Body() dto: CollectStayDto) {
    return this.stays.collect(req.user, id, dto);
  }

  @Get(':id/printable')
  @RequirePermission('bookings.view')
  @ApiOperation({ summary: 'A stay with what its card, invoice and thermal receipt print: seller, QR, amount in words' })
  printable(@Req() req, @Param('id') id: string) {
    return this.stays.printable(id, req.user);
  }

  @Post(':id/whatsapp')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @RequirePermission('bookings.view')
  @UseInterceptors(FilesInterceptor('images', MAX_WHATSAPP_IMAGES, { limits: { fileSize: MAX_WHATSAPP_IMAGE_BYTES } }))
  @ApiOperation({ summary: 'Send the stay\'s card and invoice to the customer as pictures; sent: false when the account cannot' })
  whatsapp(@Req() req, @Param('id') id: string, @Body() dto: SendStayWhatsappDto, @UploadedFiles() files?: { buffer: Buffer; mimetype: string }[]) {
    const images = files ?? [];
    if (images.some((file) => !['image/png', 'image/jpeg'].includes(file.mimetype))) throw new BadRequestException('الصور بصيغة PNG أو JPEG فقط');
    return this.stays.sendWhatsapp(id, images.map((file) => ({ data: file.buffer.toString('base64') })), dto.text, req.user);
  }

  @Get(':id')
  @RequirePermission('hotels.view')
  @ApiOperation({ summary: 'One stay with its customer and cancellation terms' })
  detail(@Req() req, @Param('id') id: string) {
    return this.stays.adminDetail(id, req.user.permissions.includes('hotels.rates'), req.user);
  }

  @Patch(':id/early-check-in')
  @RequirePermission('hotels.book')
  @ApiOperation({ summary: "Mark a stay's first night as an early check-in (company and hotel only; the customer's price stays)" })
  setEarlyCheckIn(@Req() req, @Param('id') id: string, @Body() dto: StayEarlyCheckInDto) {
    return this.stays.setEarlyCheckIn(id, dto.earlyCheckIn, req.user);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermission('hotels.book')
  @ApiOperation({ summary: 'Cancel a stay (approving the customer\'s request or on staff\'s decision) and refund to the wallet' })
  cancel(@Req() req, @Param('id') id: string, @Body() dto: AdminCancelStayDto) {
    return this.stays.adminCancel(req.user, id, dto);
  }

  @Post(':id/reject-cancel')
  @HttpCode(200)
  @RequirePermission('hotels.book')
  @ApiOperation({ summary: 'Refuse the customer\'s cancellation request; the stay stays confirmed' })
  rejectCancel(@Req() req, @Param('id') id: string, @Body() dto: RejectStayCancelDto) {
    return this.stays.rejectCancel(req.user, id, dto.note);
  }
}

@ApiTags('Stays')
@Controller('admin')
@ApiBearerAuth()
class AdminHotelRatingsController {
  constructor(private stays: StaysService) {}

  @Get('hotels/:id/ratings')
  @RequirePermission('hotels.view')
  @ApiOperation({ summary: 'Every customer rating of a hotel\'s stays, hidden ones included' })
  list(@Param('id') id: string) {
    return this.stays.hotelRatings(id);
  }

  @Patch('hotel-ratings/:id')
  @RequirePermission('hotels.book')
  @ApiOperation({ summary: 'Hide or show a customer\'s rating comment' })
  update(@Param('id') id: string, @Body() dto: UpdateHotelRatingDto) {
    return this.stays.setRatingHidden(id, dto.isHidden);
  }
}

@Module({
  imports: [BranchesModule, CashModule, RoomCardsModule],
  controllers: [StaysController, AdminStaysController, AdminHotelRatingsController],
  providers: [StaysService],
})
export class StaysModule {}
