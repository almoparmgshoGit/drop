import { Module } from '@nestjs/common';
import { RadioController } from './radio.controller';
import { RadioRecorderService } from './radio-recorder.service';
import { RadioService } from './radio.service';

@Module({
  controllers: [RadioController],
  providers: [RadioService, RadioRecorderService],
  exports: [RadioService],
})
export class RadioModule {}
