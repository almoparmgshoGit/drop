import { Body, Controller, Get, Param, Patch, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { CashBoxesService } from './cash-boxes.service';
import { UpdateCashBoxDto } from './cash-transfers.dto';

/** /cash-boxes: the boxes tree and box settings. */
@ApiTags('Cash boxes')
@Controller('cash-boxes')
@ApiBearerAuth()
export class CashBoxesController {
  constructor(private boxes: CashBoxesService) {}

  @Get('tree')
  @RequirePermission('cash.overview', 'city_box.view')
  @ApiOperation({ summary: '«شجرة الصناديق»: owner total, each city box with its staff and waiting transfers, its branches and their cashiers, with live balances and caps' })
  tree(@Req() req, @Query('cityId') cityId?: string) {
    return this.boxes.tree(req.user, typeof cityId === 'string' && cityId ? cityId : undefined);
  }

  @Patch(':id')
  @RequirePermission('expense_settings.manage')
  @ApiOperation({ summary: "A box's cap, spend limits, responsible person, status and name" })
  update(@Req() req, @Param('id') id: string, @Body() dto: UpdateCashBoxDto) {
    return this.boxes.update(req.user, id, dto);
  }
}
