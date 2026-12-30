import { entryMethodOf, entryPartyName } from './trip-entry-payment.util';
import { assertRentRecorded } from './trip-accounts.service';

describe('entryMethodOf', () => {
  it('asks how money that left was paid, now or ahead', () => {
    expect(() => entryMethodOf({ income: false, settlement: 'PAID' })).toThrow('اختر طريقة الدفع');
    expect(() => entryMethodOf({ income: false, settlement: 'PREPAID' })).toThrow('اختر طريقة الدفع');
    expect(entryMethodOf({ income: false, settlement: 'PAID', method: 'CASH' as never })).toBe('CASH');
  });
  it('keeps no method on a line still due, or on income', () => {
    expect(entryMethodOf({ income: false, settlement: 'DUE_MONTH_END', method: 'CASH' as never })).toBeNull();
    expect(entryMethodOf({ income: true, settlement: 'PAID' })).toBeNull();
  });
});

describe('entryPartyName', () => {
  const trip = { bus: { office: { name: 'شركة النقل' } }, hotelBookings: [{ hotel: { name: 'فندق أول' } }] };
  it('names the party written on the line, else the trip\'s own', () => {
    expect(entryPartyName({ chargedTo: 'HOTEL', supplierName: ' فندق آخر ', trip })).toBe('فندق آخر');
    expect(entryPartyName({ chargedTo: 'HOTEL', supplierName: null, trip })).toBe('فندق أول');
    expect(entryPartyName({ chargedTo: 'BUS_COMPANY', supplierName: null, trip })).toBe('شركة النقل');
    expect(entryPartyName({ chargedTo: 'OFFICE', supplierName: null, trip })).toBeNull();
  });
});

describe('assertRentRecorded', () => {
  const leg = (tripCode: string, busRentalPrice: number | null, tripStatus = 'COMPLETED') => ({ tripCode, tripStatus, busRentalPrice }) as never;
  it('refuses a leg with no rent and names it', () => {
    expect(() => assertRentRecorded([leg('D001', 900), leg('R001', null)])).toThrow('R001');
  });
  it('accepts an explicit zero and ignores a cancelled leg', () => {
    expect(() => assertRentRecorded([leg('D001', 0), leg('R001', null, 'CANCELLED')])).not.toThrow();
  });
});
