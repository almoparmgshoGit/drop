import { Module } from '@nestjs/common';
import { CrewReadinessController } from './crew-readiness.controller';
import { CrewReadinessService } from './crew-readiness.service';

@Module({
  controllers: [CrewReadinessController],
  providers: [CrewReadinessService],
  exports: [CrewReadinessService],
})
export class CrewReadinessModule {}
