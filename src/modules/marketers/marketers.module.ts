import { Module } from '@nestjs/common';
import { BranchesModule } from '../branches/branches.module';
import { MarketersController } from './marketers.controller';
import { MarketersService } from './marketers.service';

@Module({
  imports: [BranchesModule],
  controllers: [MarketersController],
  providers: [MarketersService],
})
export class MarketersModule {}
