import { Body, Controller, Delete, Get, Headers, Module, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Public, RequirePermission, SkipAudit } from '../../common/decorators/auth.decorators';
import { AuthModule } from '../auth/auth.module';
import { TripsModule } from '../trips/trips.module';
import { BookingEditRequestsService } from './booking-edit-requests.service';
import {
  CreateBookingEditRequestDto,
  CreateContactMessageDto,
  ListContactMessagesQuery,
  ListEditRequestsQuery,
  ReorderFaqDto,
  ResolveEditRequestDto,
  SaveFaqItemDto,
  UpdateContactMessageDto,
  UpdateFaqItemDto,
  SaveWebsiteContentDto,
} from './website.dto';
import { SaveWebsiteSettingsDto } from './website-settings';
import { WebsiteService } from './website.service';

/** What the customer website reads without signing in. */
@ApiTags('Website')
@Controller()
class WebsitePublicController {
  constructor(private website: WebsiteService) {}

  @Public()
  @Get('settings/faq')
  @ApiOperation({ summary: 'The published FAQ items, in order' })
  faq() {
    return this.website.publishedFaq();
  }

  @Public()
  @Get('settings/website-content')
  @ApiOperation({ summary: 'The website\'s «من نحن», licences, «خدماتنا» and replaced fixed photos' })
  content() {
    return this.website.websiteContent();
  }

  @Public()
  @Get('settings/website-config')
  @ApiOperation({ summary: 'What the panel switched or rewrote on the website: status, pages, menu, home, contact, footer, logo, search engines' })
  siteConfig() {
    return this.website.websiteSettings();
  }

  @Public()
  @Get('public/branches')
  @ApiOperation({ summary: 'The active branches with their contact details and place on the map' })
  branches() {
    return this.website.publicBranches();
  }

  @Public()
  @Get('public/website-facts')
  @ApiOperation({ summary: 'Figures counted from the records for the website: trips this week, vehicles, travellers served, and the fleet by type' })
  facts() {
    return this.website.websiteFacts();
  }

  @Public()
  @Post('public/contact')
  @SkipAudit()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'A message from the website\'s contact form; linked to the customer when signed in' })
  contact(@Body() dto: CreateContactMessageDto, @Headers('authorization') authorization?: string) {
    return this.website.createContact(dto, authorization);
  }
}

/** The customer's own requests to move a booking to another date. */
@ApiTags('Website')
@ApiBearerAuth()
@Controller('bookings')
class BookingEditRequestsController {
  constructor(private requests: BookingEditRequestsService) {}

  @Get(':id/edit-options')
  @ApiOperation({ summary: 'Whether the booking can be changed from the website, and the trips it can move to' })
  options(@Req() req, @Param('id') id: string) {
    return this.requests.editOptions(req.user.userId, id);
  }

  @Post(':id/edit-requests')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Ask staff to move the booking to another trip and seats' })
  create(@Req() req, @Param('id') id: string, @Body() dto: CreateBookingEditRequestDto) {
    return this.requests.create(req.user.userId, id, dto);
  }

  @Get(':id/edit-requests')
  @ApiOperation({ summary: 'The customer\'s edit requests on this booking, latest first' })
  list(@Req() req, @Param('id') id: string) {
    return this.requests.listForCustomer(req.user.userId, id);
  }
}

/** The panel's side: edit requests, FAQ editor and the contact inbox. */
@ApiTags('Website')
@ApiBearerAuth()
@Controller()
class WebsiteStaffController {
  constructor(
    private website: WebsiteService,
    private requests: BookingEditRequestsService,
  ) {}

  @Get('booking-edit-requests')
  @RequirePermission('bookings.edit_requests')
  @ApiOperation({ summary: 'Booking edit requests from the website, waiting ones first' })
  listRequests(@Req() req, @Query() query: ListEditRequestsQuery) {
    return this.requests.listForStaff(query, req.user);
  }

  @Get('booking-edit-requests/counts')
  @RequirePermission('bookings.edit_requests')
  @SkipAudit()
  @ApiOperation({ summary: 'How many edit requests wait, for the panel badge' })
  requestCounts(@Req() req) {
    return this.requests.counts(req.user);
  }

  @Patch('booking-edit-requests/:id')
  @RequirePermission('bookings.edit_requests')
  @ApiOperation({ summary: 'Mark an edit request done (after the rebook) or refused, with a note for the customer' })
  resolveRequest(@Req() req, @Param('id') id: string, @Body() dto: ResolveEditRequestDto) {
    return this.requests.resolve(req.user, id, dto);
  }

  @Get('website-content')
  @RequirePermission('website.content')
  @ApiOperation({ summary: 'The website content for the panel editor' })
  getContent() {
    return this.website.websiteContent();
  }

  @Put('website-content')
  @RequirePermission('website.content')
  @ApiOperation({ summary: 'Save the website\'s «من نحن», licences, «خدماتنا» and fixed photos' })
  saveContent(@Body() dto: SaveWebsiteContentDto) {
    return this.website.saveWebsiteContent(dto);
  }

  @Get('website-settings')
  @RequirePermission('website.settings')
  @ApiOperation({ summary: 'إعدادات الموقع for the panel, with the defaults' })
  getSettings() {
    return this.website.staffWebsiteSettings();
  }

  @Put('website-settings')
  @RequirePermission('website.settings')
  @ApiOperation({ summary: 'Save the sections sent of إعدادات الموقع; the others stay as they are' })
  saveSettings(@Body() dto: SaveWebsiteSettingsDto) {
    return this.website.saveWebsiteSettings(dto);
  }

  @Get('faq-items')
  @RequirePermission('website.faq')
  @ApiOperation({ summary: 'Every FAQ item, published or not, in order' })
  listFaq() {
    return this.website.allFaq();
  }

  @Post('faq-items')
  @RequirePermission('website.faq')
  createFaq(@Body() dto: SaveFaqItemDto) {
    return this.website.createFaq(dto);
  }

  @Put('faq-items/order')
  @RequirePermission('website.faq')
  @ApiOperation({ summary: 'Save the order of the FAQ items' })
  reorderFaq(@Body() dto: ReorderFaqDto) {
    return this.website.reorderFaq(dto);
  }

  @Patch('faq-items/:id')
  @RequirePermission('website.faq')
  updateFaq(@Param('id') id: string, @Body() dto: UpdateFaqItemDto) {
    return this.website.updateFaq(id, dto);
  }

  @Delete('faq-items/:id')
  @RequirePermission('website.faq')
  deleteFaq(@Param('id') id: string) {
    return this.website.deleteFaq(id);
  }

  @Get('contact-messages')
  @RequirePermission('website.messages')
  @ApiOperation({ summary: 'Messages from the website\'s contact form, new ones first' })
  listContact(@Query() query: ListContactMessagesQuery) {
    return this.website.listContact(query);
  }

  @Get('contact-messages/counts')
  @RequirePermission('website.messages')
  @SkipAudit()
  @ApiOperation({ summary: 'How many contact messages are not handled yet, for the panel badge' })
  contactCounts() {
    return this.website.contactCounts();
  }

  @Patch('contact-messages/:id')
  @RequirePermission('website.messages')
  @ApiOperation({ summary: 'Mark a contact message handled (or new again), with an internal note' })
  updateContact(@Req() req, @Param('id') id: string, @Body() dto: UpdateContactMessageDto) {
    return this.website.updateContact(req.user, id, dto);
  }
}

@Module({
  imports: [AuthModule, TripsModule],
  controllers: [WebsitePublicController, BookingEditRequestsController, WebsiteStaffController],
  providers: [WebsiteService, BookingEditRequestsService],
})
export class WebsiteModule {}
