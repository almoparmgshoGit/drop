import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { NotificationsService } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { RedisService } from '../../common/services/redis.service';
import { riyadhDate, riyadhDayRange } from '../../common/utils/time.util';
import { PeriodicReportService } from './periodic-report.service';
import { Period, PERIOD_TYPE_LABELS, PERIOD_TYPES, PeriodType, periodOf, previousPeriod, shiftDay } from './periodic-report.util';

const MINUTE_MS = 60_000;
const SWEEP_MS = 5 * MINUTE_MS;
/** Startup waits a moment, so the app is serving before the catch-up runs. */
const STARTUP_DELAY_MS = 45_000;
const LOCK_KEY = 'lock:periodic-report';
/** Four reports at once (a year's end) take a while; the claim in the database is what prevents a second one. */
const LOCK_TTL_SECONDS = 600;
/** Issued from this hour in Riyadh on the day after the period ends, once its last trips were marked executed. */
const ISSUE_HOUR = 9;

const riyal = (value: number) => `${Math.round(value).toLocaleString('en-US')} ريال`;

/** The latest finished period of each kind, for those whose hour has come. */
export function duePeriods(now = new Date()): Period[] {
  const today = riyadhDate(now);
  return PERIOD_TYPES.map((type) => previousPeriod(periodOf(type, today))).filter((period) => {
    const day = riyadhDayRange(shiftDay(period.to, 1))!;
    return day.start.getTime() + ISSUE_HOUR * 60 * MINUTE_MS <= now.getTime();
  });
}

/**
 * «الإصدار التلقائي»: when a week, a month, a quarter or a year ends, its report is worked out, kept as it stood, and the
 * owner is told. A sweep under a redis lock, like the weekly report; the period is claimed by its unique row in the same
 * transaction as the notifications, so it goes out once however many servers run. Only the latest of each kind is ever
 * issued, never a backlog, and a period with no trips is recorded quietly.
 */
@Injectable()
export class PeriodicReportIssuerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PeriodicReportIssuerService.name);
  private timers: NodeJS.Timeout[] = [];
  private running = false;

  constructor(
    private prisma: PrismaService,
    private redis: RedisService,
    private reports: PeriodicReportService,
    private notifications: NotificationsService,
  ) {}

  onModuleInit() {
    // Tests run the sweep themselves.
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

  private async waiting() {
    const due = duePeriods();
    if (!due.length) return [];
    const issued = await this.prisma.periodicReportIssue.findMany({ where: { OR: due.map((period) => ({ type: period.type, fromDate: new Date(`${period.from}T00:00:00Z`) })) }, select: { type: true } });
    return due.filter((period) => !issued.some((row) => row.type === period.type));
  }

  private async tick() {
    if (this.running) return;
    this.running = true;
    let locked = false;
    try {
      // Nearly every sweep finds nothing to issue, without taking the lock.
      if (!(await this.waiting()).length) return;
      locked = await this.redis.setnx(LOCK_KEY, String(process.pid), LOCK_TTL_SECONDS);
      if (!locked) return;
      for (const period of await this.waiting()) await this.issue(period.type, period.from);
    } catch (err) {
      this.logger.error(`Periodic report failed: ${(err as Error).message}`);
    } finally {
      if (locked) await this.redis.del(LOCK_KEY).catch(() => undefined);
      this.running = false;
    }
  }

  /** Issues one period's report unless it went out already. True when this call issued it. */
  async issue(type: PeriodType, day: string) {
    const report = await this.reports.report(type, day);
    const { period, summary } = report;
    return this.prisma.$transaction(async (tx) => {
      const claimed = await tx.periodicReportIssue.createMany({
        data: [{
          type, fromDate: new Date(`${period.from}T00:00:00Z`), toDate: new Date(`${period.to}T00:00:00Z`), label: period.label,
          trips: summary.trips, revenue: summary.revenue, costs: summary.costs, net: summary.net, data: report as unknown as Prisma.InputJsonValue,
        }],
        skipDuplicates: true,
      });
      if (claimed.count === 0) return false;
      if (summary.trips > 0) await this.notifications.toStaff(tx, 'PERIODIC_REPORT_ISSUED', ['owner.confirm'], { message: this.compose(report) });
      this.logger.log(`Periodic report issued: ${type} ${period.from}`);
      return true;
    });
  }

  private compose(report: Awaited<ReturnType<PeriodicReportService['report']>>) {
    const { summary, comparison, directives, completeness } = report;
    const before = comparison.previous;
    const warnings = completeness.filter((note) => note.tone === 'warn').length;
    const advice = directives.filter((line) => line.tone === 'warn').slice(0, 2);
    return [
      `التقرير ${PERIOD_TYPE_LABELS[report.type]}: ${report.period.label}`,
      `• الصافي ${riyal(summary.net)} من إيراد ${riyal(summary.revenue)}${summary.margin === null ? '' : `، بهامش ${summary.margin}%`}`,
      `• الرحلات المنفذة ${summary.trips}، منها ${summary.losing} خاسرة${summary.profitPerTrip === null ? '' : `، والربح للرحلة ${riyal(summary.profitPerTrip)}`}`,
      ...(before && before.changes.net !== null ? [`• الصافي ${before.changes.net >= 0 ? 'أعلى' : 'أقل'} من ${before.label} بنسبة ${Math.abs(before.changes.net)}%`] : []),
      ...advice.map((line) => `• ${line.title}`),
      ...(warnings ? [`• ${warnings} تنبيه على اكتمال البيانات`] : []),
      'التفاصيل في تبويب «التقرير الدوري» من صفحة التقارير.',
    ].join('\n');
  }
}
