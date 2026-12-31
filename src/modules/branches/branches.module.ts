import { Module } from '@nestjs/common';
import { BookingsModule } from '../bookings/bookings.module';
import { CashModule } from '../cash/cash.module';
import { CustomerHoldsModule } from '../customer-holds/customer-holds.module';
import { UsersModule } from '../users/users.module';
import { BookingAdditionsController } from './booking-additions.controller';
import { BookingAdditionsService } from './booking-additions.service';
import { BranchBookingsController } from './branch-bookings.controller';
import { BranchBookingsService } from './branch-bookings.service';
import { BranchesController } from './branches.controller';
import { BranchesService } from './branches.service';
import { DocumentReaderService } from './document-reader.service';

@Module({
  imports: [BookingsModule, CashModule, CustomerHoldsModule, UsersModule],
  controllers: [BranchesController, BranchBookingsController, BookingAdditionsController],
  providers: [BranchesService, BranchBookingsService, BookingAdditionsService, DocumentReaderService],
  exports: [BranchBookingsService],
})
export class BranchesModule {}
