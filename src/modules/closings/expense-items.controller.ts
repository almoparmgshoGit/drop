import { Body, Controller, Get, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { CashBoxSettingsQuery, CreateExpenseItemDto, ExpenseItemsQuery, SaveCashBoxSettingsDto, UpdateExpenseItemDto } from './closings.dto';
import { ExpenseItemsService } from './expense-items.service';
import { ExpensePolicyService } from './expense-policy.service';

/** /expense-items (the chart of expense items) and /cash-box-settings (the expense and box rules). */
@ApiTags('Expense items')
@Controller()
@ApiBearerAuth()
export class ExpenseItemsController {
  constructor(
    private items: ExpenseItemsService,
    private policy: ExpensePolicyService,
  ) {}

  @Get('expense-items')
  @RequirePermission('expenses.view', 'expenses.manage', 'city_box.expenses', 'cash.operate', 'bookings.create', 'expense_settings.manage')
  @ApiOperation({ summary: 'The expense items, each with its kind (trip / general) and the box that pays it' })
  list(@Query() query: ExpenseItemsQuery) {
    return this.items.list(query);
  }

  @Post('expense-items')
  @RequirePermission('expense_settings.manage')
  @ApiOperation({ summary: 'Add an expense item' })
  create(@Req() req, @Body() dto: CreateExpenseItemDto) {
    return this.items.create(req.user, dto);
  }

  @Patch('expense-items/:id')
  @RequirePermission('expense_settings.manage')
  @ApiOperation({ summary: 'Change an expense item, or deactivate it (items are never deleted)' })
  update(@Param('id') id: string, @Body() dto: UpdateExpenseItemDto) {
    return this.items.update(id, dto);
  }

  @Get('cash-box-settings')
  @RequirePermission('expense_settings.manage', 'expenses.view', 'expenses.manage', 'city_box.expenses', 'cash.operate')
  @ApiOperation({ summary: 'The expense and box rules in force for a city or a branch, and where each value comes from' })
  get(@Req() req, @Query() query: CashBoxSettingsQuery) {
    return this.policy.get(req.user, query);
  }

  @Put('cash-box-settings')
  @RequirePermission('expense_settings.manage')
  @ApiOperation({ summary: 'Save the expense and box rules for every city, one city, or one branch' })
  save(@Req() req, @Body() dto: SaveCashBoxSettingsDto) {
    return this.policy.save(req.user, dto);
  }
}
