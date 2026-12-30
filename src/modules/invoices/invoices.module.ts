import { Module } from '@nestjs/common';
import { CashModule } from '../cash/cash.module';
import { ZatcaModule } from '../zatca/zatca.module';
import { InvoicesController } from './invoices.controller';
import { InvoicesService } from './invoices.service';
import { TicketEmailService } from './ticket-email.service';
import { TripAccountLocksService } from './trip-account-locks.service';
import { TripAccountsController } from './trip-accounts.controller';
import { TripAccountsService } from './trip-accounts.service';

@Module({
  imports: [CashModule, ZatcaModule],
  controllers: [InvoicesController, TripAccountsController],
  providers: [InvoicesService, TripAccountsService, TripAccountLocksService, TicketEmailService],
  // The bus statement changes a closed trip's rent for the owner and posts the difference.
  exports: [TripAccountsService],
})
export class InvoicesModule {}
