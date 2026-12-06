import { Module } from '@nestjs/common';
import { CashController } from './cash.controller';
import { CashService } from './cash.service';
import { CollectionsController } from './collections.controller';
import { CollectionsService } from './collections.service';
import { CrewCustodyController } from './crew-custody.controller';
import { CrewMoneyController } from './crew-money.controller';
import { CrewMoneyService } from './crew-money.service';
import { CustodyExpensesService } from './custody-expenses.service';

@Module({
  controllers: [CashController, CollectionsController, CrewCustodyController, CrewMoneyController],
  providers: [CashService, CollectionsService, CustodyExpensesService, CrewMoneyService],
  exports: [CashService, CollectionsService],
})
export class CashModule {}
