import { Module } from '@nestjs/common';
import { BranchesModule } from '../branches/branches.module';
import { CashModule } from '../cash/cash.module';
import { MarketerAppController } from './marketer-app.controller';
import { MarketerAppService } from './marketer-app.service';
import { MarketerCustodyController } from './marketer-custody.controller';
import { MarketerCustodyService } from './marketer-custody.service';
import { MarketersController } from './marketers.controller';
import { MarketersService } from './marketers.service';

@Module({
  imports: [BranchesModule, CashModule],
  controllers: [MarketersController, MarketerCustodyController, MarketerAppController],
  providers: [MarketersService, MarketerCustodyService, MarketerAppService],
})
export class MarketersModule {}
