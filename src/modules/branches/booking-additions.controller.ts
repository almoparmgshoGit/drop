import { Body, Controller, Param, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission, SellsForeignTrips } from '../../common/decorators/auth.decorators';
import { BookingsAdminService } from '../bookings/bookings-admin.service';
import { AddPassengersDto, AddPassengersQuoteDto } from './booking-additions.dto';
import { BookingAdditionsService } from './booking-additions.service';

@ApiTags('Bookings')
@Controller('bookings/admin')
@ApiBearerAuth()
export class BookingAdditionsController {
  constructor(
    private additions: BookingAdditionsService,
    private admin: BookingsAdminService,
  ) {}

  @Post(':id/passengers/additions/quote')
  @SellsForeignTrips()
  @RequirePermission('bookings.edit')
  @ApiOperation({ summary: 'Price of adding travellers to a booking, and how many fit on it before a new booking is needed' })
  async quote(@Req() req, @Param('id') id: string, @Body() dto: AddPassengersQuoteDto) {
    await this.admin.assertVisible(req.user, id, ['bookings.edit']);
    return this.additions.quote(id, dto);
  }

  @Post(':id/passengers/additions')
  @SellsForeignTrips()
  @RequirePermission('bookings.edit')
  @ApiOperation({ summary: 'Add travellers to a booking; those past its limit get a new booking for the same customer' })
  async add(@Req() req, @Param('id') id: string, @Body() dto: AddPassengersDto) {
    await this.admin.assertVisible(req.user, id, ['bookings.edit']);
    const result = await this.additions.add(req.user, id, dto);
    return { ...result, booking: await this.admin.details(id) };
  }
}
