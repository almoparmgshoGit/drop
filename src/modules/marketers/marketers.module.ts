import { Module } from '@nestjs/common';
import { BranchesModule } from '../branches/branches.module';
import { CashModule } from '../cash/cash.module';
import { MarketerCustodyController } from './marketer-custody.controller';
import { MarketerCustodyService } from './marketer-custody.service';
import { MarketersController } from './marketers.controller';
import { MarketersService } from './marketers.service';

@Module({
  imports: [BranchesModule, CashModule],
  controllers: [MarketersController, MarketerCustodyController],
  providers: [MarketersService, MarketerCustodyService],
})
export class MarketersModule {}
