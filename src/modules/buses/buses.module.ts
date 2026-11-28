import { Module } from '@nestjs/common';
import { BusAccountsService } from './bus-accounts.service';
import { BusesController, BusOfficesController, DriversController } from './buses.controller';
import { BusesService } from './buses.service';
import { BusMaintenanceService } from './bus-maintenance.service';
import { DriversService } from './drivers.service';
import { InvoicesModule } from '../invoices/invoices.module';

@Module({
  imports: [InvoicesModule],
  controllers: [BusesController, DriversController, BusOfficesController],
  providers: [BusesService, DriversService, BusAccountsService, BusMaintenanceService],
  exports: [BusesService, DriversService],
})
export class BusesModule {}
