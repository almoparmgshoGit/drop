import { Module } from '@nestjs/common';
import { AppEventsController, ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';
import { WeeklyReportService } from './weekly-report.service';
import { TripPatternsService } from './trip-patterns.service';
import { TripMetricsService } from '../../common/services/trip-metrics.service';
import { CashModule } from '../cash/cash.module';
import { FixedExpensesService } from '../closings/fixed-expenses.service';
import { InvoicesModule } from '../invoices/invoices.module';
import { PeriodicHistoryService } from './periodic-history.service';
import { PeriodicReportController } from './periodic-report.controller';
import { PeriodicReportIssuerService } from './periodic-report-issuer.service';
import { PeriodicReportService } from './periodic-report.service';

@Module({
  imports: [CashModule, InvoicesModule],
  controllers: [ReportsController, PeriodicReportController, AppEventsController],
  // FixedExpensesService depends only on shared services, so it is provided here, as the closings module does.
  providers: [ReportsService, TripMetricsService, TripPatternsService, WeeklyReportService, FixedExpensesService, PeriodicReportService, PeriodicHistoryService, PeriodicReportIssuerService],
})
export class ReportsModule {}
