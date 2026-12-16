import { Module } from '@nestjs/common';
import { CashModule } from '../cash/cash.module';
import { HrModule } from '../hr/hr.module';
import { MoneyTraceController } from './money-trace.controller';
import { MoneyTraceService } from './money-trace.service';

/** «تتبع الأموال»: tracing cash box to box (FIFO) and the employees' cash accounts with their actions. */
@Module({
  imports: [CashModule, HrModule],
  controllers: [MoneyTraceController],
  providers: [MoneyTraceService],
})
export class MoneyTraceModule {}
