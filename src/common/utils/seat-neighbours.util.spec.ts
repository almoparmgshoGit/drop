import { BUS_SEAT_LAYOUT, SeatLayout } from './bus-layout.util';
import { SeatOccupant, neighbourLimits, seatNeighbours, singlesRangeFromFamilyRows, soloWomanConflict } from './seat-neighbours.util';

const layout = BUS_SEAT_LAYOUT as SeatLayout;
const occ = (gender: 'MALE' | 'FEMALE', soloWoman = false): SeatOccupant => ({ gender, soloWoman, bookingId: 'b', passengerName: 'x' });

describe('seat neighbours', () => {
  it('pairs seats in a row, never across the aisle', () => {
    expect(seatNeighbours(layout, '1')).toEqual(['2']);
    expect(seatNeighbours(layout, '2')).toEqual(['1']);
    expect(seatNeighbours(layout, '3')).toEqual(['4']);
    expect(seatNeighbours(layout, '21')).toEqual(['22']);
    expect(seatNeighbours(layout, '47').sort()).toEqual(['46', '48']);
  });

  it('turns family rows into the singles range', () => {
    expect(singlesRangeFromFamilyRows(layout, 5)).toEqual({ from: 21, to: 49 });
    expect(singlesRangeFromFamilyRows(layout, 7)).toEqual({ from: 25, to: 49 });
    expect(singlesRangeFromFamilyRows(layout, 13)).toBeNull();
  });

  it('keeps a woman alone away from men, and men away from her', () => {
    const occupants = new Map([['2', occ('MALE')], ['4', occ('FEMALE', true)]]);
    expect(soloWomanConflict(layout, occupants, [{ seat: '1', gender: 'FEMALE' }], 1)).toContain('بجانب رجل');
    expect(soloWomanConflict(layout, occupants, [{ seat: '1', gender: 'FEMALE' }], 2)).toBeNull();
    expect(soloWomanConflict(layout, occupants, [{ seat: '3', gender: 'MALE' }], 1)).toContain('امرأة مسافرة وحدها');
    expect(soloWomanConflict(layout, occupants, [{ seat: '3', gender: 'FEMALE' }], 1)).toBeNull();
    expect(soloWomanConflict(layout, occupants, [{ seat: '3', gender: null }], 1)).toBeNull();
    expect(soloWomanConflict(layout, occupants, [{ seat: null, gender: 'MALE' }], 1)).toBeNull();
  });

  it('marks free seats for the seat maps', () => {
    const occupants = new Map([['2', occ('MALE')], ['4', occ('FEMALE', true)]]);
    const limits = neighbourLimits(layout, occupants);
    expect(limits['1']).toEqual(['NOT_SOLO_WOMAN']);
    expect(limits['3']).toEqual(['WOMEN_ONLY']);
    expect(limits['5']).toBeUndefined();
  });
});
