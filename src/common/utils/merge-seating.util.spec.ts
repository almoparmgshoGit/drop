import { BUS_SEAT_LAYOUT, BUS_SEAT_NUMBERS, SeatLayout } from './bus-layout.util';
import { MergeGroup, planMergeSeating } from './merge-seating.util';
import { SeatOccupant } from './seat-neighbours.util';

const layout = BUS_SEAT_LAYOUT as SeatLayout;
const singles = { from: 21, to: 49 };
const occ = (gender: 'MALE' | 'FEMALE', soloWoman = false): SeatOccupant => ({ gender, soloWoman, bookingId: 't', passengerName: 'x' });

const setup = (taken: Record<string, SeatOccupant>) => {
  const occupants = new Map(Object.entries(taken));
  return { occupants, free: BUS_SEAT_NUMBERS.filter((seat) => !occupants.has(seat)) };
};
const p = (id: string, gender: 'MALE' | 'FEMALE', seat: string | null) => ({ id, name: id, gender, seat });

describe('planMergeSeating', () => {
  it('keeps free numbers and moves a whole family when one of its seats is taken', () => {
    const { occupants, free } = setup({ '6': occ('MALE'), '30': occ('MALE') });
    const groups: MergeGroup[] = [
      { bookingId: 'fam', category: 'FAMILY', passengers: [p('a', 'MALE', '5'), p('b', 'FEMALE', '6')] },
      { bookingId: 'keep', category: 'FAMILY', passengers: [p('c', 'MALE', '7'), p('d', 'FEMALE', '8')] },
      { bookingId: 'single', category: 'SINGLES', passengers: [p('e', 'MALE', '30')] },
    ];
    const plan = planMergeSeating({ layout, free, occupants, singles, soloWomanRule: true, groups });
    expect(plan.seats.get('c')).toBe('7');
    expect(plan.kept.has('c')).toBe(true);
    // The family's seat 6 is taken: both move, together, in front of the singles section.
    const family = [plan.seats.get('a')!, plan.seats.get('b')!].map(Number);
    expect(family).not.toContain(5);
    expect(family.every((seat) => seat < 21)).toBe(true);
    // The single's 30 is taken: he goes inside the singles section.
    expect(Number(plan.seats.get('e'))).toBeGreaterThanOrEqual(21);
    expect(plan.unplaced).toEqual([]);
  });

  it('keeps a woman alone away from men and men away from her', () => {
    const { occupants, free } = setup({ '2': occ('MALE'), '22': occ('FEMALE', true) });
    const groups: MergeGroup[] = [
      { bookingId: 'solo', category: 'FAMILY', passengers: [p('w', 'FEMALE', '1')] },
      { bookingId: 'man', category: 'SINGLES', passengers: [p('m', 'MALE', '21')] },
    ];
    const plan = planMergeSeating({ layout, free, occupants, singles, soloWomanRule: true, groups });
    expect(plan.seats.get('w')).not.toBe('1');
    expect(plan.seats.get('m')).not.toBe('21');
    // Without the rule both keep their numbers.
    const loose = planMergeSeating({ layout, free, occupants, singles, soloWomanRule: false, groups });
    expect(loose.seats.get('w')).toBe('1');
    expect(loose.seats.get('m')).toBe('21');
  });

  it('reports bookings the bus has no room for', () => {
    const taken = Object.fromEntries(BUS_SEAT_NUMBERS.slice(1).map((seat) => [seat, occ('MALE')]));
    const { occupants, free } = setup(taken);
    const groups: MergeGroup[] = [{ bookingId: 'two', category: 'FAMILY', passengers: [p('a', 'MALE', null), p('b', 'FEMALE', null)] }];
    expect(planMergeSeating({ layout, free, occupants, singles, soloWomanRule: true, groups }).unplaced).toEqual(['two']);
  });
});
