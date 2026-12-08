import { Module } from '@nestjs/common';
import { RadioController } from './radio.controller';
import { RadioRecorderService } from './radio-recorder.service';
import { RadioService } from './radio.service';
import { RadioSoundsService } from './radio-sounds.service';

@Module({
  controllers: [RadioController],
  providers: [RadioService, RadioRecorderService, RadioSoundsService],
  exports: [RadioService],
})
export class RadioModule {}
