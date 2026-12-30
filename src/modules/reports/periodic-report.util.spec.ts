import {
  breakEvenOf, bucketsOf, byPrice, change, DEFAULT_TARGETS, directivesOf, forecastOf, HistoryEntry, historyProblem, lastYearPeriod, monthShare, netOf, nextPeriod,
  periodOf, PeriodType, previousPeriod, readTargets, ReportRow, rowsIn, seatsPerTrip, shiftDay, summaryOf, targetLines, trendOf, usualRent, vatInsideOf, weekdayOf,
} from './periodic-report.util';

let count = 0;
const trip = (day: string, over: Partial<ReportRow> = {}): ReportRow => {
  count += 1;
  const row: ReportRow = {
    id: `t${count}`, source: 'SYSTEM', kind: 'TRIP', code: `DR${count}`, from: day, to: day, time: '16:00', destination: 'مكة المكرمة', tripType: 'ذهاب وعودة · نقل فقط', cityId: 'c', trips: 1, losingTrips: 0,
    seatSum: 40, capacitySum: 49, revenue: 250_000, vat: 0, bus: 180_000, hotels: 0, driver: 0, admin: 0, misc: 10_000, collected: 250_000, remaining: 0,
    rentMissing: false, unclosed: false, returnPending: false, ...over,
  };
  row.vat = over.vat ?? vatInsideOf(row.revenue, 15);
  row.losingTrips = over.losingTrips ?? (netOf(row) < 0 ? 1 : 0);
  return row;
};

/** A year of trips with uneven figures, so nothing adds up by luck. */
const yearOfTrips = () => {
  const rows: ReportRow[] = [];
  for (let day = '2025-12-20', index = 0; day <= '2027-01-10'; day = shiftDay(day, 1), index += 1) {
    if (index % 3 === 2) continue;
    rows.push(trip(day, { revenue: 200_000 + ((index * 7_919) % 90_001), bus: 150_000 + ((index * 104_729) % 60_007), misc: (index * 331) % 40_009, seatSum: 20 + (index % 25) }));
  }
  return rows;
};

describe('periods', () => {
  it('runs a week from Sunday to Saturday', () => {
    const week = periodOf('WEEK', '2026-12-30');
    expect([week.from, week.to]).toEqual(['2026-12-27', '2027-01-02']);
    expect(weekdayOf(week.from)).toBe(0);
    expect(periodOf('WEEK', '2026-12-27')).toEqual(week);
    expect(periodOf('WEEK', '2027-01-02')).toEqual(week);
  });

  it('moves to the period before, after and a year earlier', () => {
    expect(previousPeriod(periodOf('MONTH', '2027-01-15')).from).toBe('2026-12-01');
    expect(nextPeriod(periodOf('QUARTER', '2026-12-01')).from).toBe('2027-01-01');
    expect(previousPeriod(periodOf('YEAR', '2026-06-01')).to).toBe('2025-12-31');
    expect(lastYearPeriod(periodOf('MONTH', '2028-02-29'))).toMatchObject({ from: '2027-02-01', to: '2027-02-28' });
    expect(weekdayOf(lastYearPeriod(periodOf('WEEK', '2026-12-30')).from)).toBe(0);
  });

  it("titles a month's first week by its Sunday and keeps only the month's days in it", () => {
    const weeks = bucketsOf(periodOf('MONTH', '2026-12-10'));
    expect(weeks.map((week) => week.label)).toEqual(['29/11', '6/12', '13/12', '20/12', '27/12']);
    expect(weeks[0]).toMatchObject({ from: '2026-12-01', to: '2026-12-05', partial: true });
    expect(weeks[1]).toMatchObject({ from: '2026-12-06', to: '2026-12-12', partial: false });
    expect(weeks[4]).toMatchObject({ from: '2026-12-27', to: '2026-12-31', partial: true });
  });

  it.each<[PeriodType, string]>([['WEEK', '2026-12-30'], ['MONTH', '2026-02-10'], ['MONTH', '2026-08-31'], ['QUARTER', '2026-11-05'], ['YEAR', '2028-03-01']])('splits a %s of %s into parts that cover every day once', (type, day) => {
    const period = periodOf(type, day);
    let expected = period.from;
    for (const bucket of bucketsOf(period)) {
      expect(bucket.from).toBe(expected);
      expected = shiftDay(bucket.to, 1);
    }
    expect(expected).toBe(shiftDay(period.to, 1));
  });
});

describe('the parts add up', () => {
  const rows = yearOfTrips();
  const keys = ['trips', 'revenue', 'costs', 'net', 'netExVat', 'other', 'losing'] as const;
  const total = (parts: ReturnType<typeof summaryOf>[], key: (typeof keys)[number]) => parts.reduce((sum, part) => sum + part[key], 0);

  it("weeks to their month, days to their week, months to their quarter and year", () => {
    const periods = [
      ...Array.from({ length: 12 }, (_, month) => periodOf('MONTH', `2026-${String(month + 1).padStart(2, '0')}-10`)),
      ...['2026-01-01', '2026-04-01', '2026-07-01', '2026-10-01'].map((day) => periodOf('QUARTER', day)),
      periodOf('YEAR', '2026-01-01'),
      periodOf('WEEK', '2026-12-30'),
    ];
    for (const period of periods) {
      const own = rowsIn(rows, period);
      const trend = trendOf(own, period);
      expect(trend.unallocated).toBeNull();
      for (const key of keys) expect(total(trend.parts.map((part) => part.summary), key)).toBe(summaryOf(own)[key]);
    }
  });

  it('quarters to their year', () => {
    const year = summaryOf(rowsIn(rows, periodOf('YEAR', '2026-01-01')));
    const quarters = ['2026-01-01', '2026-04-01', '2026-07-01', '2026-10-01'].map((day) => summaryOf(rowsIn(rows, periodOf('QUARTER', day))));
    for (const key of keys) expect(total(quarters, key)).toBe(year[key]);
  });

  it('counts a week cut by the month edge once between its two months', () => {
    const week = periodOf('WEEK', '2026-12-01');
    const cut = (month: string) => trendOf(rowsIn(rows, periodOf('MONTH', month)), periodOf('MONTH', month)).parts.find((part) => part.bucket.key === week.from)!.summary.net;
    expect(cut('2026-11-10') + cut('2026-12-10')).toBe(summaryOf(rowsIn(rows, week)).net);
  });

  it("keeps a month's hand-entered total on a line of its own, whole in the month, the quarter and the year", () => {
    const total46 = trip('2026-10-01', { kind: 'TOTAL', source: 'HISTORY', to: '2026-10-31', trips: 10, seatSum: 380, revenue: 1_000_000, bus: 900_000, misc: 0, losingTrips: 2 });
    const all = [total46, trip('2026-11-03')];
    const month = trendOf(rowsIn(all, periodOf('MONTH', '2026-10-05')), periodOf('MONTH', '2026-10-05'));
    expect(month.unallocated).toMatchObject({ trips: 10, net: 100_000, losing: 2 });
    const quarter = trendOf(rowsIn(all, periodOf('QUARTER', '2026-10-05')), periodOf('QUARTER', '2026-10-05'));
    expect(quarter.unallocated).toBeNull();
    expect(quarter.parts.map((part) => part.summary.trips)).toEqual([10, 1, 0]);
    expect(rowsIn(all, periodOf('WEEK', '2026-10-05'))).toEqual([]);
  });

  it("spreads a month's fixed charge over its days without losing a halala", () => {
    for (const [month, amount] of [['2026-12', 1_000_003], ['2026-02', 77_777], ['2026-11', 1]] as const) {
      const weeks = bucketsOf(periodOf('MONTH', `${month}-10`));
      expect(weeks.reduce((sum, week) => sum + monthShare(amount, month, week.from, week.to), 0)).toBe(amount);
      expect(monthShare(amount, month, '2026-01-01', '2026-12-31')).toBe(amount);
    }
    expect(monthShare(1_000, '2026-12', '2027-01-01', '2027-01-07')).toBe(0);
  });
});

describe('figures', () => {
  it('shows the net with VAT and after taking the sales VAT out', () => {
    const summary = summaryOf([trip('2026-12-03', { revenue: 115_000, bus: 50_000, misc: 0 })]);
    expect(summary).toMatchObject({ net: 65_000, vat: 15_000, netExVat: 50_000 });
  });

  it('halves a round trip for its seats per direction', () => {
    // 80 seats sold over the two ways are 40 each way.
    expect(seatsPerTrip(summaryOf([trip('2026-12-03', { seatSum: 80 / 2 }), trip('2026-12-04', { seatSum: 30 })]))).toBe(35);
  });

  it('works out break-even, the change and the forecast', () => {
    const rows = [trip('2026-12-03', { revenue: 200_000, bus: 150_000, misc: 0, seatSum: 40 }), trip('2026-12-04', { revenue: 200_000, bus: 150_000, misc: 0, seatSum: 40 })];
    expect(breakEvenOf(summaryOf(rows))).toMatchObject({ cost: 150_000, seatRevenue: 5_000, seats: 30, sold: 40, margin: 10 });
    expect(breakEvenOf(summaryOf([]))).toMatchObject({ seats: null });
    expect(change(150, 100)).toBe(50);
    expect(change(50, -100)).toBe(150);
    expect(change(5, 0)).toBeNull();
    expect(forecastOf(summaryOf(rows), 3, null)).toMatchObject({ trips: 5, net: 250_000, basedOnPrevious: false });
    expect(forecastOf(summaryOf([]), 2, summaryOf(rows))).toMatchObject({ trips: 2, net: 100_000, basedOnPrevious: true });
    expect(forecastOf(summaryOf(rows), 0, null)).toBeNull();
  });

  it('puts prices in at most six bands that add up', () => {
    const rows = Array.from({ length: 30 }, (_, index) => trip('2026-12-03', { revenue: 100_000 + index * 13_000 }));
    const bands = byPrice(rows);
    expect(bands.length).toBeLessThanOrEqual(6);
    expect(bands.reduce((sum, band) => sum + band.summary.net, 0)).toBe(summaryOf(rows).net);
  });

  it('knows the rent usual for a destination on its weekday', () => {
    const rows = [trip('2026-12-03', { bus: 180_000 }), trip('2026-12-10', { bus: 180_000 }), trip('2026-12-17', { bus: 200_000 }), trip('2026-12-05', { bus: 90_000 })];
    expect(usualRent(rows, trip('2026-12-24'))).toBe(180_000);
    expect(usualRent(rows, trip('2026-12-24', { destination: 'المدينة المنورة' }))).toBeNull();
  });
});

describe('targets and directives', () => {
  it('reads saved limits over the defaults', () => {
    expect(readTargets(null)).toEqual(DEFAULT_TARGETS);
    expect(readTargets('not json')).toEqual(DEFAULT_TARGETS);
    expect(readTargets('{"profitPerTrip":450,"fewSeats":"x"}')).toEqual({ ...DEFAULT_TARGETS, profitPerTrip: 450 });
  });

  it('says what was achieved, and nothing without trips', () => {
    const lines = targetLines(summaryOf([trip('2026-12-03', { revenue: 250_000, bus: 180_000, misc: 20_000, seatSum: 42 })]), DEFAULT_TARGETS);
    expect(Object.fromEntries(lines.map((line) => [line.key, line.achieved]))).toEqual({ profitPerTrip: true, seatsPerTrip: true, otherPerTrip: false, losingPercent: true });
    expect(targetLines(summaryOf([]), DEFAULT_TARGETS).every((line) => line.achieved === null)).toBe(true);
  });

  it('changes with the results', () => {
    const good = [trip('2026-12-03', { seatSum: 45 }), trip('2026-12-04', { seatSum: 45 })];
    expect(directivesOf(good, DEFAULT_TARGETS).map((line) => line.key)).toEqual(['onTrack']);
    // One trip's expense corrected upwards: over the limit, its day and its hour now lose, and it had few riders.
    const bad = [good[0], trip('2026-12-04', { time: '20:00', seatSum: 20, revenue: 150_000, misc: 35_000 })];
    expect(directivesOf(bad, DEFAULT_TARGETS).map((line) => line.key)).toEqual(expect.arrayContaining(['highOther', 'day-5', 'time-20:00', 'fewSeats', 'profit']));
    expect(directivesOf(bad, { ...DEFAULT_TARGETS, highOtherPerTrip: 400, fewSeats: 10 }).map((line) => line.key)).not.toEqual(expect.arrayContaining(['highOther']));
    expect(directivesOf([], DEFAULT_TARGETS)).toEqual([]);
  });
});

describe('hand-entered history', () => {
  const entry = (over: Partial<HistoryEntry> = {}): HistoryEntry => ({ kind: 'TOTAL', from: '2026-10-01', to: '2026-10-31', cityId: 'c', branchId: null, ...over });
  it('takes a whole month before the system', () => expect(historyProblem(entry(), [], '2026-12-03')).toBeNull());
  it('refuses days the system holds, a crossed month and bad dates', () => {
    expect(historyProblem(entry({ from: '2026-12-01', to: '2026-12-03' }), [], '2026-12-03')).toMatch('قبل بداية العمل');
    expect(historyProblem(entry({ to: '2026-11-01' }), [], '2026-12-03')).toMatch('نهاية الشهر');
    expect(historyProblem(entry({ to: '2026-10-32' }), [], null)).toMatch('غير صحيح');
    expect(historyProblem(entry({ kind: 'TRIP' }), [], null)).toMatch('يوم ذهابها');
  });
  it('refuses the same money twice, in one city only', () => {
    const others = [entry({ id: 'a' })];
    expect(historyProblem(entry({ from: '2026-10-05', to: '2026-10-05', kind: 'TRIP' }), others, null)).toMatch('مرتين');
    expect(historyProblem(entry({ cityId: null }), others, null)).toMatch('مرتين');
    expect(historyProblem(entry({ cityId: 'd' }), others, null)).toBeNull();
    expect(historyProblem(entry({ id: 'a' }), others, null)).toBeNull();
    const day = entry({ id: 'x', kind: 'TRIP', from: '2026-10-05', to: '2026-10-05' });
    expect(historyProblem({ ...day, id: 'y' }, [day], null)).toBeNull();
  });
});
