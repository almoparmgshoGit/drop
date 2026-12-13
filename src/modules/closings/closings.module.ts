import { Module } from '@nestjs/common';
import { BusAccountsService } from '../buses/bus-accounts.service';
import { BranchStatementDetailsService } from './branch-statement-details.service';
import { BranchStatementService } from './branch-statement.service';
import { CashModule } from '../cash/cash.module';
import { TripAccountsService } from '../invoices/trip-accounts.service';
import { ClosingsController, GeneralExpensesController } from './closings.controller';
import { ClosingsService } from './closings.service';
import { FinancialIndicatorsService } from './financial-indicators.service';
import { FixedExpensesService } from './fixed-expenses.service';
import { GeneralExpensesService } from './general-expenses.service';
import { RemittancesService } from './remittances.service';
import { CashActivityService } from './cash-activity.service';
import { ExpenseItemsController } from './expense-items.controller';
import { ExpenseItemsService } from './expense-items.service';
import { ExpensePolicyService } from './expense-policy.service';
import { BranchStatementController, CashBoxLogController, FixedExpensesController, RemittancesController, SettlementController } from './settlement.controller';
import { SettlementService } from './settlement.service';

/**
 * Closing the accounts for a trip or a period, the register of company expenses outside the trips, and the monthly
 * settlement around them: cash remitted to the owner, rents and recurring expenses, and each branch's profit.
 */
@Module({
  imports: [CashModule],
  controllers: [ClosingsController, GeneralExpensesController, SettlementController, RemittancesController, FixedExpensesController, BranchStatementController, CashBoxLogController, ExpenseItemsController],
  // Both depend only on the shared services, so they are provided here rather than exported from their own modules.
  providers: [ClosingsService, GeneralExpensesService, TripAccountsService, BusAccountsService, FixedExpensesService, RemittancesService, SettlementService, FinancialIndicatorsService, BranchStatementService, BranchStatementDetailsService, CashActivityService, ExpenseItemsService, ExpensePolicyService],
  exports: [ExpenseItemsService, ExpensePolicyService],
})
export class ClosingsModule {}
