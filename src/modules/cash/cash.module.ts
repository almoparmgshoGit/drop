import { Module } from '@nestjs/common';
import { CashBoxesController } from './cash-boxes.controller';
import { CashBoxesService } from './cash-boxes.service';
import { CashTransfersController } from './cash-transfers.controller';
import { CashTransfersService } from './cash-transfers.service';
import { CashController } from './cash.controller';
import { CashService } from './cash.service';
import { CityBoxController } from './city-box.controller';
import { CityBoxService } from './city-box.service';
import { CollectionsController } from './collections.controller';
import { CollectionsService } from './collections.service';
import { CrewCustodyController } from './crew-custody.controller';
import { CrewMoneyController } from './crew-money.controller';
import { CrewMoneyService } from './crew-money.service';
import { CustodyExpensesService } from './custody-expenses.service';

@Module({
  controllers: [CashController, CollectionsController, CrewCustodyController, CrewMoneyController, CityBoxController, CashTransfersController, CashBoxesController],
  providers: [CashService, CollectionsService, CustodyExpensesService, CrewMoneyService, CityBoxService, CashTransfersService, CashBoxesService],
  exports: [CashService, CollectionsService, CityBoxService, CashTransfersService, CashBoxesService],
})
export class CashModule {}
