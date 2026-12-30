import { duePeriods } from './periodic-report-issuer.service';

const due = (instant: string) => Object.fromEntries(duePeriods(new Date(instant)).map((period) => [period.type, period.from]));

describe('duePeriods', () => {
  it('issues a week on the Sunday after it, from nine in Riyadh', () => {
    // 27/12/2026 is a Sunday; 05:59 UTC is 08:59 in Riyadh.
    expect(due('2026-12-27T05:59:00Z').WEEK).toBeUndefined();
    expect(due('2026-12-27T06:00:00Z').WEEK).toBe('2026-12-20');
    expect(due('2027-01-02T12:00:00Z').WEEK).toBe('2026-12-20');
  });
  it('issues the month, the quarter and the year when they end together', () => {
    expect(due('2027-01-01T06:00:00Z')).toMatchObject({ MONTH: '2026-12-01', QUARTER: '2026-10-01', YEAR: '2026-01-01' });
    expect(due('2027-01-01T05:00:00Z')).toEqual({ WEEK: '2026-12-20' });
  });
});
