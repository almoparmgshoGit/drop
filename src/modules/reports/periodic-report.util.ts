/**
 * The periodic report (التقرير الدوري) worked out from plain rows: which days a period covers, how it splits into parts, and
 * every figure, grouping, target and directive. No database here, so the rules are unit-tested on their own. Money is in
 * halalas throughout; the service turns it into riyals on its way out.
 *
 * The rule that makes the parts add up: a journey belongs to one day, the day its way there leaves, so it is in exactly one
 * week part, one month, one quarter and one year. A week cut by a month's edge is counted in each month by its own days
 * only: December's first part is titled by its Sunday (29/11) but holds December's days of it alone, and November holds the
 * others. Weekly reports themselves are always whole weeks, Sunday to Saturday.
 */

export const PERIOD_TYPES = ['WEEK', 'MONTH', 'QUARTER', 'YEAR'] as const;
export type PeriodType = (typeof PERIOD_TYPES)[number];

export const PERIOD_TYPE_LABELS: Record<PeriodType, string> = { WEEK: 'الأسبوعي', MONTH: 'الشهري', QUARTER: 'الربع سنوي', YEAR: 'السنوي' };

const DAY_MS = 86_400_000;
const MONTHS = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
const QUARTERS = ['الربع الأول', 'الربع الثاني', 'الربع الثالث', 'الربع الرابع'];
export const WEEKDAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

const at = (day: string) => Date.parse(`${day}T00:00:00Z`);
export const shiftDay = (day: string, days: number) => new Date(at(day) + days * DAY_MS).toISOString().slice(0, 10);
export const weekdayOf = (day: string) => new Date(at(day)).getUTCDay();
const daysBetween = (from: string, to: string) => Math.round((at(to) - at(from)) / DAY_MS) + 1;
/** The first day of the month `count` months after the one `day` is in. */
const monthStart = (day: string, count = 0) => new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1 + count, 1)).toISOString().slice(0, 10);
export const isRealDay = (day: string) => /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(at(day)) && shiftDay(day, 0) === day;

const dayText = (day: string) => `${Number(day.slice(8))} ${MONTHS[Number(day.slice(5, 7)) - 1]}`;
/** 29/11, as the design titles a week. */
const shortDay = (day: string) => `${Number(day.slice(8))}/${Number(day.slice(5, 7))}`;

export type Period = { type: PeriodType; from: string; to: string; label: string };

const labelOf = (type: PeriodType, from: string, to: string) => {
  const year = from.slice(0, 4);
  if (type === 'YEAR') return year;
  if (type === 'QUARTER') return `${QUARTERS[Math.floor((Number(from.slice(5, 7)) - 1) / 3)]} ${year}`;
  if (type === 'MONTH') return `${MONTHS[Number(from.slice(5, 7)) - 1]} ${year}`;
  if (year !== to.slice(0, 4)) return `أسبوع ${dayText(from)} ${year} – ${dayText(to)} ${to.slice(0, 4)}`;
  return `أسبوع ${from.slice(5, 7) === to.slice(5, 7) ? Number(from.slice(8)) : dayText(from)} – ${dayText(to)} ${year}`;
};

/** The week (Sunday to Saturday), month, quarter or year a day falls in. */
export function periodOf(type: PeriodType, day: string): Period {
  let from: string;
  let to: string;
  if (type === 'WEEK') {
    from = shiftDay(day, -weekdayOf(day));
    to = shiftDay(from, 6);
  } else {
    const month = Number(day.slice(5, 7)) - 1;
    const back = type === 'MONTH' ? 0 : type === 'QUARTER' ? month % 3 : month;
    const length = type === 'MONTH' ? 1 : type === 'QUARTER' ? 3 : 12;
    from = monthStart(day, -back);
    to = shiftDay(monthStart(from, length), -1);
  }
  return { type, from, to, label: labelOf(type, from, to) };
}

export const previousPeriod = (period: Period) => periodOf(period.type, shiftDay(period.from, -1));
export const nextPeriod = (period: Period) => periodOf(period.type, shiftDay(period.to, 1));
/** The same period a year earlier; a week is compared with the one 52 weeks before, so its days match. */
export function lastYearPeriod(period: Period): Period {
  if (period.type === 'WEEK') return periodOf('WEEK', shiftDay(period.from, -364));
  return periodOf(period.type, `${Number(period.from.slice(0, 4)) - 1}${period.from.slice(4)}`);
}

export type Bucket = { key: string; from: string; to: string; label: string; /** A week cut by the month's edge: only these days of it count here. */ partial: boolean };

/** The parts a period is charted by: a week by day, a month by week, a quarter and a year by month. They cover it exactly, once. */
export function bucketsOf(period: Period): Bucket[] {
  const buckets: Bucket[] = [];
  if (period.type === 'WEEK') {
    for (let day = period.from; day <= period.to; day = shiftDay(day, 1)) buckets.push({ key: day, from: day, to: day, label: `${WEEKDAYS[weekdayOf(day)]} ${shortDay(day)}`, partial: false });
    return buckets;
  }
  if (period.type === 'MONTH') {
    for (let sunday = periodOf('WEEK', period.from).from; sunday <= period.to; sunday = shiftDay(sunday, 7)) {
      const saturday = shiftDay(sunday, 6);
      const from = sunday < period.from ? period.from : sunday;
      const to = saturday > period.to ? period.to : saturday;
      buckets.push({ key: sunday, from, to, label: shortDay(sunday), partial: from !== sunday || to !== saturday });
    }
    return buckets;
  }
  for (let first = period.from; first <= period.to; first = monthStart(first, 1)) {
    buckets.push({ key: first.slice(0, 7), from: first, to: shiftDay(monthStart(first, 1), -1), label: MONTHS[Number(first.slice(5, 7)) - 1], partial: false });
  }
  return buckets;
}

// ───────────────────────────── the rows ─────────────────────────────

/** An executed journey (the way there with its way back), or a hand-entered line from before the system. In halalas. */
export type ReportRow = {
  id: string;
  source: 'SYSTEM' | 'HISTORY';
  /** A period total stands for several trips and may span days; a trip is one day. */
  kind: 'TRIP' | 'TOTAL';
  code: string;
  from: string;
  to: string;
  time: string | null;
  destination: string | null;
  tripType: string | null;
  cityId: string | null;
  trips: number;
  losingTrips: number;
  /** Seats sold of one direction, summed over the row's trips: a round trip's two ways are halved, never doubled. */
  seatSum: number;
  capacitySum: number;
  /** Including VAT, with the other income. */
  revenue: number;
  /** The VAT inside the ticket sales. Other income carries none, as in the financial indicators. */
  vat: number;
  bus: number;
  hotels: number;
  driver: number;
  admin: number;
  misc: number;
  collected: number;
  remaining: number;
  rentMissing: boolean;
  unclosed: boolean;
  returnPending: boolean;
};

export const costsOf = (row: Pick<ReportRow, 'bus' | 'hotels' | 'driver' | 'admin' | 'misc'>) => row.bus + row.hotels + row.driver + row.admin + row.misc;
/** «مصاريف أخرى»: every cost but the bus and the hotels. */
export const otherOf = (row: Pick<ReportRow, 'driver' | 'admin' | 'misc'>) => row.driver + row.admin + row.misc;
export const netOf = (row: ReportRow) => row.revenue - costsOf(row);

/** The VAT inside an amount that includes it: amount × rate ÷ (100 + rate). */
export const vatInsideOf = (amount: number, rate: number) => amount - Math.round((amount * 100) / (100 + rate));

export type Summary = {
  trips: number;
  revenue: number;
  costs: number;
  net: number;
  vat: number;
  netExVat: number;
  bus: number;
  hotels: number;
  driver: number;
  admin: number;
  misc: number;
  other: number;
  collected: number;
  remaining: number;
  seatSum: number;
  capacitySum: number;
  losing: number;
};

export function summaryOf(rows: ReportRow[]): Summary {
  const total: Summary = { trips: 0, revenue: 0, costs: 0, net: 0, vat: 0, netExVat: 0, bus: 0, hotels: 0, driver: 0, admin: 0, misc: 0, other: 0, collected: 0, remaining: 0, seatSum: 0, capacitySum: 0, losing: 0 };
  for (const row of rows) {
    total.trips += row.trips;
    total.revenue += row.revenue;
    total.vat += row.vat;
    for (const key of ['bus', 'hotels', 'driver', 'admin', 'misc', 'collected', 'remaining', 'seatSum', 'capacitySum'] as const) total[key] += row[key];
    total.costs += costsOf(row);
    total.other += otherOf(row);
    total.losing += row.losingTrips;
  }
  total.net = total.revenue - total.costs;
  total.netExVat = total.net - total.vat;
  return total;
}

const ratio = (part: number, whole: number) => (whole ? part / whole : null);
/** One decimal, as the design prints percentages. */
export const percent = (part: number, whole: number) => (whole ? Math.round((part * 1000) / whole) / 10 : null);
export const perTrip = (amount: number, trips: number) => (trips ? Math.round(amount / trips) : null);
export const change = (now: number | null, before: number | null) => (now === null || before === null || before === 0 ? null : Math.round(((now - before) * 1000) / Math.abs(before)) / 10);

export const seatsPerTrip = (summary: Pick<Summary, 'seatSum' | 'trips'>) => {
  const value = ratio(summary.seatSum, summary.trips);
  return value === null ? null : Math.round(value * 10) / 10;
};

/** Rows of a period: those wholly inside it. A total entered for longer than the period cannot be cut, so it stays out. */
export const rowsIn = (rows: ReportRow[], period: { from: string; to: string }) => rows.filter((row) => row.from >= period.from && row.to <= period.to);

/**
 * The period's parts with their figures. A total entered for a whole month belongs to no single week, so it keeps a line of
 * its own («unallocated») and the lines still add up to the period.
 */
export function trendOf(rows: ReportRow[], period: Period) {
  const buckets = bucketsOf(period).map((bucket) => ({ bucket, rows: rowsIn(rows, bucket) }));
  const placed = new Set(buckets.flatMap((part) => part.rows));
  const rest = rows.filter((row) => !placed.has(row));
  return {
    parts: buckets.map((part) => ({ bucket: part.bucket, summary: summaryOf(part.rows) })),
    unallocated: rest.length ? summaryOf(rest) : null,
  };
}

// ───────────────────────────── the analysis ─────────────────────────────

export type Group = { key: string; label: string; summary: Summary };
const UNKNOWN = { key: '~', label: 'غير محدد (إدخال يدوي)' };

function groupRows(rows: ReportRow[], keyOf: (row: ReportRow) => { key: string; label: string } | null): Group[] {
  const groups = new Map<string, { label: string; rows: ReportRow[] }>();
  for (const row of rows) {
    const { key, label } = keyOf(row) ?? UNKNOWN;
    const group = groups.get(key) ?? { label, rows: [] };
    group.rows.push(row);
    groups.set(key, group);
  }
  return [...groups].map(([key, group]) => ({ key, label: group.label, summary: summaryOf(group.rows) }));
}
const byNet = (a: Group, b: Group) => b.summary.net - a.summary.net;
const byKey = (a: Group, b: Group) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

export const byDestination = (rows: ReportRow[]) => groupRows(rows, (row) => (row.destination ? { key: row.destination, label: row.destination } : null)).sort(byNet);
export const byTripType = (rows: ReportRow[]) => groupRows(rows, (row) => (row.tripType ? { key: row.tripType, label: row.tripType } : null)).sort(byNet);
export const byWeekday = (rows: ReportRow[]) =>
  groupRows(rows, (row) => (row.from === row.to && row.kind === 'TRIP' ? { key: String(weekdayOf(row.from)), label: WEEKDAYS[weekdayOf(row.from)] } : null)).sort(byKey);
export const byTime = (rows: ReportRow[]) => groupRows(rows, (row) => (row.time ? { key: row.time, label: row.time } : null)).sort(byKey);

/** What a row's seat brought in: the round trip's price, since its seat is one seat both ways. In halalas. */
const seatPrice = (row: ReportRow) => (row.seatSum > 0 ? row.revenue / row.seatSum : null);
const PRICE_STEPS = [500, 1_000, 2_000, 2_500, 5_000, 10_000, 20_000, 50_000, 100_000];

/** Trips by their average seat price, in even bands wide enough that there are at most six. */
export function byPrice(rows: ReportRow[]): Group[] {
  const prices = rows.map(seatPrice).filter((price): price is number => price !== null);
  if (!prices.length) return [];
  const [low, high] = [Math.min(...prices), Math.max(...prices)];
  const step = PRICE_STEPS.find((size) => Math.floor(high / size) - Math.floor(low / size) < 6) ?? Math.ceil((high - low) / 5);
  return groupRows(rows, (row) => {
    const price = seatPrice(row);
    if (price === null) return { key: '~~', label: 'بلا مقاعد مباعة' };
    const band = Math.floor(price / step) * step;
    return { key: String(band).padStart(12, '0'), label: `من ${band / 100} إلى أقل من ${(band + step) / 100} ر.س` };
  }).sort(byKey);
}

/** The rent most trips to a destination paid on that weekday (else to it on any day), for a trip whose rent is missing. */
export function usualRent(rows: ReportRow[], missing: Pick<ReportRow, 'destination' | 'from' | 'tripType'>) {
  const known = rows.filter((row) => row.kind === 'TRIP' && row.bus > 0 && !row.rentMissing && row.destination === missing.destination && row.tripType === missing.tripType);
  const sameDay = known.filter((row) => weekdayOf(row.from) === weekdayOf(missing.from));
  const counts = new Map<number, number>();
  for (const row of sameDay.length ? sameDay : known) counts.set(row.bus, (counts.get(row.bus) ?? 0) + 1);
  const [usual] = [...counts].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  return usual ? usual[0] : null;
}

// ───────────────────────────── targets, break-even, forecast ─────────────────────────────

/** The limits, edited from the report's settings. Money in riyals, as the employee types it. */
export type Targets = {
  profitPerTrip: number;
  seatsPerTrip: number;
  otherPerTrip: number;
  losingPercent: number;
  /** A trip whose other expenses pass this is named in the directives. */
  highOtherPerTrip: number;
  /** A losing trip with fewer riders per direction than this is named in the directives. */
  fewSeats: number;
};
export const DEFAULT_TARGETS: Targets = { profitPerTrip: 300, seatsPerTrip: 40, otherPerTrip: 150, losingPercent: 13, highOtherPerTrip: 300, fewSeats: 30 };

/** Saved limits over the defaults; anything unreadable falls back to its default. */
export function readTargets(stored: string | null | undefined): Targets {
  let saved: Record<string, unknown> = {};
  try {
    const parsed = stored ? JSON.parse(stored) : null;
    if (parsed && typeof parsed === 'object') saved = parsed;
  } catch {
    // An unreadable row must not take the report down; the defaults stand.
  }
  return Object.fromEntries(
    (Object.keys(DEFAULT_TARGETS) as (keyof Targets)[]).map((key) => [key, typeof saved[key] === 'number' && Number.isFinite(saved[key]) && (saved[key] as number) >= 0 ? saved[key] : DEFAULT_TARGETS[key]]),
  ) as Targets;
}

export type TargetLine = { key: string; label: string; unit: 'money' | 'count' | 'percent'; value: number | null; target: number; atLeast: boolean; achieved: boolean | null };

/** Achieved or not, against the limits. Values are in riyals, seats or percent, as shown. */
export function targetLines(summary: Summary, targets: Targets): TargetLine[] {
  const riyals = (value: number | null) => (value === null ? null : value / 100);
  const line = (key: string, label: string, unit: TargetLine['unit'], value: number | null, target: number, atLeast: boolean): TargetLine => ({
    key, label, unit, value, target, atLeast, achieved: value === null ? null : atLeast ? value >= target : value <= target,
  });
  return [
    line('profitPerTrip', 'الربح للرحلة', 'money', riyals(perTrip(summary.net, summary.trips)), targets.profitPerTrip, true),
    line('seatsPerTrip', 'المقاعد للرحلة في الاتجاه', 'count', seatsPerTrip(summary), targets.seatsPerTrip, true),
    line('otherPerTrip', 'المصاريف الأخرى للرحلة', 'money', riyals(perTrip(summary.other, summary.trips)), targets.otherPerTrip, false),
    line('losingPercent', 'الرحلات الخاسرة', 'percent', percent(summary.losing, summary.trips), targets.losingPercent, false),
  ];
}

/** Seats one trip has to sell each way to cover its costs: the average trip's cost ÷ the average seat's revenue. */
export function breakEvenOf(summary: Summary) {
  const cost = perTrip(summary.costs, summary.trips);
  const seat = summary.seatSum > 0 ? Math.round(summary.revenue / summary.seatSum) : null;
  const sold = seatsPerTrip(summary);
  if (cost === null || !seat || sold === null) return { cost, seatRevenue: seat, seats: null, sold, margin: null };
  const seats = Math.ceil(cost / seat);
  return { cost, seatRevenue: seat, seats, sold, margin: Math.round((sold - seats) * 10) / 10 };
}

/** The period's end if the trips still to run do as well as the average trip so far (or, with none run yet, the last period's). */
export function forecastOf(now: Summary, remainingTrips: number, before: Summary | null) {
  const base = now.trips > 0 ? now : before && before.trips > 0 ? before : null;
  if (!remainingTrips || !base) return null;
  const more = (amount: number) => Math.round((amount * remainingTrips) / base.trips);
  return { remainingTrips, trips: now.trips + remainingTrips, revenue: now.revenue + more(base.revenue), costs: now.costs + more(base.costs), net: now.net + more(base.revenue) - more(base.costs), basedOnPrevious: now.trips === 0 };
}

/**
 * The share of a month's fixed charge that falls on some of its days. Worked out from the month's start both ways, so the
 * parts of a month always add up to its whole charge, to the halala.
 */
export function monthShare(amount: number, month: string, from: string, to: string) {
  const first = `${month}-01`;
  const last = shiftDay(monthStart(first, 1), -1);
  const start = from > first ? from : first;
  const end = to < last ? to : last;
  if (start > end) return 0;
  const length = daysBetween(first, last);
  const upTo = (days: number) => Math.round((amount * days) / length);
  return upTo(daysBetween(first, end)) - upTo(daysBetween(first, start) - 1);
}

// ───────────────────────────── the directives ─────────────────────────────

export type Directive = { key: string; tone: 'warn' | 'good'; title: string; detail: string };
const riyal = (halalas: number) => `${Math.round(halalas / 100).toLocaleString('en-US')} ريال`;
const NAMED = 6;
const names = (items: string[]) => `${items.slice(0, NAMED).join('، ')}${items.length > NAMED ? ` و${items.length - NAMED} غيرها` : ''}`;

/** What to do about the period's results. Every line is worked out from them, so a corrected expense changes it at once. */
export function directivesOf(rows: ReportRow[], targets: Targets): Directive[] {
  const summary = summaryOf(rows);
  if (!summary.trips) return [];
  const lines: Directive[] = [];
  const trips = rows.filter((row) => row.kind === 'TRIP');

  const costly = trips.filter((row) => otherOf(row) > targets.highOtherPerTrip * 100).sort((a, b) => otherOf(b) - otherOf(a));
  if (costly.length) {
    lines.push({
      key: 'highOther', tone: 'warn', title: `راجع المصاريف الأخرى في ${costly.length === 1 ? 'رحلة واحدة' : `${costly.length} رحلات`}`,
      detail: `تجاوزت ${targets.highOtherPerTrip} ريال في: ${names(costly.map((row) => `${row.code} (${riyal(otherOf(row))})`))}.`,
    });
  }
  for (const group of byWeekday(rows).filter((row) => row.key !== UNKNOWN.key && row.summary.net < 0)) {
    lines.push({
      key: `day-${group.key}`, tone: 'warn', title: `رحلات يوم ${group.label} خاسرة في مجموعها`,
      detail: `خسارة ${riyal(-group.summary.net)} من ${group.summary.trips} رحلة بمتوسط ${seatsPerTrip(group.summary) ?? 0} مقعدًا في الاتجاه. راجع السعر أو عدد رحلات هذا اليوم.`,
    });
  }
  for (const group of byTime(rows).filter((row) => row.key !== UNKNOWN.key && row.summary.net < 0)) {
    lines.push({
      key: `time-${group.key}`, tone: 'warn', title: `موعد ${group.label} خاسر في مجموعه`,
      detail: `خسارة ${riyal(-group.summary.net)} من ${group.summary.trips} رحلة. انقل الموعد أو ادمجه مع أقرب موعد رابح.`,
    });
  }
  const empty = trips.filter((row) => netOf(row) < 0 && row.seatSum < targets.fewSeats).sort((a, b) => netOf(a) - netOf(b));
  if (empty.length) {
    lines.push({
      key: 'fewSeats', tone: 'warn', title: `${empty.length === 1 ? 'رحلة خسرت' : `${empty.length} رحلات خسرت`} بأقل من ${targets.fewSeats} راكبًا في الاتجاه`,
      detail: `${names(empty.map((row) => `${row.code} (${Math.round(row.seatSum * 10) / 10} راكبًا، ${riyal(-netOf(row))} خسارة)`))}. ادمج الرحلة قليلة الحجز قبل موعدها أو أوقفها.`,
    });
  }
  const profit = perTrip(summary.net, summary.trips) ?? 0;
  if (profit < targets.profitPerTrip * 100) {
    lines.push({ key: 'profit', tone: 'warn', title: 'الربح للرحلة أقل من الهدف', detail: `${riyal(profit)} للرحلة والهدف ${targets.profitPerTrip} ريال. يلزم رفع صافي الفترة ${riyal(targets.profitPerTrip * 100 * summary.trips - summary.net)} لبلوغه.` });
  }
  const even = breakEvenOf(summary);
  if (even.seats !== null && even.margin !== null && even.margin < 0) {
    lines.push({ key: 'breakEven', tone: 'warn', title: 'متوسط المقاعد تحت نقطة التعادل', detail: `الرحلة تحتاج ${even.seats} مقعدًا في الاتجاه لتغطي تكلفتها، والمباع ${even.sold}.` });
  }
  const destinations = byDestination(rows).filter((row) => row.key !== UNKNOWN.key);
  const best = destinations[0];
  if (destinations.length > 1 && best.summary.net > 0) {
    lines.push({ key: 'bestDestination', tone: 'good', title: `${best.label} أعلى الوجهات ربحًا`, detail: `${riyal(best.summary.net)} من ${best.summary.trips} رحلة، بربح ${riyal(perTrip(best.summary.net, best.summary.trips) ?? 0)} للرحلة. أعطها الأولوية عند إضافة رحلات.` });
  }
  if (!lines.some((line) => line.tone === 'warn')) lines.push({ key: 'onTrack', tone: 'good', title: 'النتائج ضمن الأهداف', detail: 'لا رحلة ولا يوم ولا موعد تجاوز الحدود المحددة في هذه الفترة.' });
  return lines;
}

// ───────────────────────────── hand-entered history ─────────────────────────────

export type HistoryEntry = { id?: string; kind: 'TRIP' | 'TOTAL'; from: string; to: string; cityId: string | null; branchId: string | null };

const shareScope = (a: HistoryEntry, b: HistoryEntry) =>
  (!a.cityId || !b.cityId || a.cityId === b.cityId) && (!a.branchId || !b.branchId || a.branchId === b.branchId);

/**
 * Why a hand-entered line cannot be saved, or null. It must be from before the system held the trips; a total may not cross
 * a month's edge, or the months would not add up to it; and a total never overlaps other lines of the same city and branch,
 * or the same money would count twice.
 */
export function historyProblem(entry: HistoryEntry, others: HistoryEntry[], systemStart: string | null): string | null {
  if (!isRealDay(entry.from) || !isRealDay(entry.to)) return 'التاريخ غير صحيح';
  if (entry.from > entry.to) return 'تاريخ البداية بعد تاريخ النهاية';
  if (entry.kind === 'TRIP' && entry.from !== entry.to) return 'الرحلة تُحسب في يوم ذهابها فقط';
  if (systemStart && entry.to >= systemStart) return `الإدخال اليدوي لما قبل بداية العمل على النظام فقط (قبل ${systemStart})، وما بعدها يُحسب من الرحلات`;
  if (entry.from.slice(0, 7) !== entry.to.slice(0, 7)) return 'الإجمالي لا يعبر نهاية الشهر: أدخل لكل شهر إجماليه';
  const clash = others.find(
    (other) => other.id !== entry.id && (entry.kind === 'TOTAL' || other.kind === 'TOTAL') && other.from <= entry.to && other.to >= entry.from && shareScope(entry, other),
  );
  if (clash) return `يتداخل مع ${clash.kind === 'TOTAL' ? 'إجمالي' : 'رحلة'} مُدخل من ${clash.from} إلى ${clash.to}، فتُحسب المبالغ مرتين`;
  return null;
}
