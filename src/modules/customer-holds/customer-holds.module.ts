import { Module } from '@nestjs/common';
import { CashModule } from '../cash/cash.module';
import { CustomerHoldsController } from './customer-holds.controller';
import { CustomerHoldsService } from './customer-holds.service';

@Module({
  imports: [CashModule],
  controllers: [CustomerHoldsController],
  providers: [CustomerHoldsService],
  exports: [CustomerHoldsService],
})
export class CustomerHoldsModule {}
