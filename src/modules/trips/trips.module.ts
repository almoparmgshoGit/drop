import { Module } from '@nestjs/common';
import { TripExecutionService } from './trip-execution.service';
import { TripsController } from './trips.controller';
import { TripsService } from './trips.service';
import { OperationsBoardService } from './operations-board.service';
import { TripMergeService } from './trip-merge.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { TripMetricsService } from '../../common/services/trip-metrics.service';

@Module({
  imports: [NotificationsModule],
  controllers: [TripsController],
  providers: [TripsService, TripExecutionService, TripMetricsService, OperationsBoardService, TripMergeService],
  exports: [TripsService, TripExecutionService],
})
export class TripsModule {}
