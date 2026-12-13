import { Module } from '@nestjs/common';
import { CityClosingsService } from './city-closings.service';
import { IntercityController } from './intercity.controller';
import { IntercityDuesService } from './intercity-dues.service';

/** Inter-city dues and the cities' monthly closings. */
@Module({
  controllers: [IntercityController],
  providers: [IntercityDuesService, CityClosingsService],
  exports: [IntercityDuesService, CityClosingsService],
})
export class IntercityModule {}
