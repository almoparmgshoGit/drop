import { BadRequestException } from '@nestjs/common';
import { PackageRepeat } from '@prisma/client';

/** How a fixed package repeats: weekly on a weekday, or monthly / yearly on the Nth weekday of the month. */
export type PackageRepeatRule = {
  repeatEvery: PackageRepeat;
  /** 0 Sunday … 6 Saturday. */
  repeatWeekday: number | null;
  /** 1 to 4, or 5 for the month's last such weekday. */
  repeatWeekOfMonth: number | null;
  /** 1 to 12. */
  repeatMonth: number | null;
};

export const LAST_WEEK_OF_MONTH = 5;

/** The rule as it is saved: only what its kind uses, so a weekly rule never keeps a stale month. */
export function normalizeRepeat(rule: Partial<PackageRepeatRule>): PackageRepeatRule {
  const every = rule.repeatEvery ?? 'NONE';
  if (every === 'NONE') return { repeatEvery: 'NONE', repeatWeekday: null, repeatWeekOfMonth: null, repeatMonth: null };
  if (rule.repeatWeekday == null) throw new BadRequestException('اختر يوم الأسبوع الذي تتكرر فيه الباقة');
  if (every !== 'WEEKLY' && rule.repeatWeekOfMonth == null) throw new BadRequestException('اختر أي أسبوع من الشهر تتكرر فيه الباقة');
  if (every === 'YEARLY' && rule.repeatMonth == null) throw new BadRequestException('اختر الشهر الذي تتكرر فيه الباقة كل سنة');
  return {
    repeatEvery: every,
    repeatWeekday: rule.repeatWeekday,
    repeatWeekOfMonth: every === 'WEEKLY' ? null : rule.repeatWeekOfMonth!,
    repeatMonth: every === 'YEARLY' ? rule.repeatMonth! : null,
  };
}

/**
 * Whether a calendar day (YYYY-MM-DD, Riyadh) is one the package repeats on. It is the weekday that repeats, not the date:
 * monthly on the second Thursday is the 14th one month and the 9th the next.
 */
export function repeatHitsDay(rule: PackageRepeatRule, day: string) {
  if (rule.repeatEvery === 'NONE' || rule.repeatWeekday == null) return false;
  const date = new Date(`${day}T12:00:00Z`);
  if (date.getUTCDay() !== rule.repeatWeekday) return false;
  if (rule.repeatEvery === 'WEEKLY') return true;
  const dayOfMonth = date.getUTCDate();
  const daysInMonth = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  const week = rule.repeatWeekOfMonth ?? 1;
  const inWeek = week === LAST_WEEK_OF_MONTH ? dayOfMonth + 7 > daysInMonth : Math.ceil(dayOfMonth / 7) === week;
  if (!inWeek) return false;
  return rule.repeatEvery === 'MONTHLY' || date.getUTCMonth() + 1 === rule.repeatMonth;
}
