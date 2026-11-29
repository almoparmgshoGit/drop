import { Module } from '@nestjs/common';
import { PackagesController } from './packages.controller';
import { PackagesService } from './packages.service';
import { PackageRepeatWorker } from './package-repeat-worker.service';

@Module({
  controllers: [PackagesController],
  providers: [PackagesService, PackageRepeatWorker],
  exports: [PackagesService],
})
export class PackagesModule {}
