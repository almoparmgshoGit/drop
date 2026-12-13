import { Module } from '@nestjs/common';
import { CashModule } from '../cash/cash.module';
import { HrModule } from '../hr/hr.module';
import { UncollectedReminderService } from './uncollected-reminder.service';
import { UncollectedController } from './uncollected.controller';
import { UncollectedService } from './uncollected.service';

/** «غير محصّل بعد الرحلة»: decisions on bookings still owing after their trips ended (salary deduction or waiver). */
@Module({
  imports: [CashModule, HrModule],
  controllers: [UncollectedController],
  providers: [UncollectedService, UncollectedReminderService],
  exports: [UncollectedService],
})
export class UncollectedModule {}
