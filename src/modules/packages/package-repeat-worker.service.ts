import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { RedisService } from '../../common/services/redis.service';
import { PackagesService } from './packages.service';

/** New trips (a month's weekly drafts, a trip added by hand) reach a repeating package within the hour. */
const SWEEP_MS = 60 * 60 * 1000;
const STARTUP_DELAY_MS = 30_000;
const LOCK_KEY = 'lock:package-repeat';
const LOCK_TTL_SECONDS = 50 * 60;

@Injectable()
export class PackageRepeatWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PackageRepeatWorker.name);
  private timers: NodeJS.Timeout[] = [];
  private running = false;

  constructor(
    private packages: PackagesService,
    private redis: RedisService,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    const startup = setTimeout(() => this.tick(), STARTUP_DELAY_MS);
    startup.unref();
    const timer = setInterval(() => this.tick(), SWEEP_MS);
    timer.unref();
    this.timers.push(startup, timer);
  }

  onModuleDestroy() {
    this.timers.forEach((timer) => clearTimeout(timer));
  }

  private async tick() {
    if (this.running) return;
    this.running = true;
    let locked = false;
    try {
      locked = await this.redis.setnx(LOCK_KEY, String(process.pid), LOCK_TTL_SECONDS);
      if (!locked) return;
      const assigned = await this.packages.applyAllRepeats();
      if (assigned) this.logger.log(`Package repeat put ${assigned} trip(s) on their packages`);
    } catch (err) {
      this.logger.error(`Package repeat sweep failed: ${(err as Error).message}`);
    } finally {
      if (locked) await this.redis.del(LOCK_KEY).catch(() => undefined);
      this.running = false;
    }
  }
}
