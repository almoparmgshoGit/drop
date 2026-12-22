import { BookingCategory, Gender } from '@prisma/client';
import { SeatLayout } from './bus-layout.util';
import { chooseSeats } from './seat-picking.util';
import { SeatOccupant, seatNeighbours, soloWomanConflict } from './seat-neighbours.util';
import { SinglesRange, isSinglesSeat } from './singles-seats.util';

/** One booking's travellers moving to the target bus; they are seated together. */
export type MergeGroup = {
  bookingId: string;
  category: BookingCategory;
  passengers: { id: string; name: string; gender: Gender | null; seat: string | null }[];
  /** Seats this group may not take beyond the target's own, as a rider who comes back on the target's linked return. */
  allowed?: (seat: string) => boolean;
};

export type MergePlan = {
  /** Each traveller's seat on the target. */
  seats: Map<string, string>;
  /** Travellers who keep their seat number. */
  kept: Set<string>;
  /** Bookings the bus has no room for under the rules. */
  unplaced: string[];
};

/**
 * Seats a merged trip's travellers on the target bus (client design, 2026-12-21). The target's own passengers keep their
 * seats. A booking whose every seat number is free on the target keeps them; one with any number taken moves as a whole
 * (a family is never split across the bus). Those moved are seated together: families at the front, outside the
 * individuals' section, and individuals in it at the back. With the neighbour rule a woman travelling alone sits only
 * next to a woman or an empty seat. Pure, so the preview and the merge itself plan alike.
 */
export function planMergeSeating(options: {
  layout: SeatLayout;
  /** The target's seats free to take. */
  free: Iterable<string>;
  /** Who already sits on the target (the target's passengers, locked). */
  occupants: Map<string, SeatOccupant>;
  singles: SinglesRange;
  soloWomanRule: boolean;
  groups: MergeGroup[];
}): MergePlan {
  const { layout, singles, soloWomanRule, groups } = options;
  const free = new Set(options.free);
  const occupants = new Map(options.occupants);
  const plan: MergePlan = { seats: new Map(), kept: new Set(), unplaced: [] };

  const take = (group: MergeGroup, seats: string[], kept: boolean) => {
    const soloWoman = group.passengers.length === 1 && group.passengers[0].gender === 'FEMALE';
    group.passengers.forEach((passenger, index) => {
      const seat = seats[index];
      free.delete(seat);
      occupants.set(seat, { gender: passenger.gender, soloWoman, bookingId: group.bookingId, passengerName: passenger.name });
      plan.seats.set(passenger.id, seat);
      if (kept) plan.kept.add(passenger.id);
    });
  };
  const fitsRule = (group: MergeGroup, seats: string[]) =>
    !soloWomanRule || !soloWomanConflict(layout, occupants, group.passengers.map((p, i) => ({ seat: seats[i], gender: p.gender })), group.passengers.length);

  // First pass: whoever can keep their numbers does, before anyone moved takes those seats.
  const moving: MergeGroup[] = [];
  for (const group of groups) {
    const own = group.passengers.map((passenger) => passenger.seat);
    const keeps =
      own.every((seat): seat is string => !!seat && free.has(seat) && (group.allowed?.(seat) ?? true)) &&
      new Set(own).size === own.length &&
      fitsRule(group, own as string[]);
    if (keeps) take(group, own as string[], true);
    else moving.push(group);
  }

  // Then the rest: families first and the largest first, as they need seats side by side; individuals after them.
  moving.sort((a, b) => (a.category === b.category ? b.passengers.length - a.passengers.length : a.category === 'FAMILY' ? -1 : 1));
  for (const group of moving) {
    const hasMan = group.passengers.some((passenger) => passenger.gender === 'MALE');
    const soloWoman = group.passengers.length === 1 && group.passengers[0].gender === 'FEMALE';
    const near = (seat: string) => seatNeighbours(layout, seat).flatMap((next) => occupants.get(next) ?? []);
    const pool = [...free].filter(
      (seat) =>
        (group.allowed?.(seat) ?? true) &&
        (!soloWomanRule || ((!hasMan || !near(seat).some((occupant) => occupant.soloWoman)) && (!soloWoman || !near(seat).some((occupant) => occupant.gender === 'MALE')))),
    );
    const section = group.category === 'SINGLES' ? (seat: string) => isSinglesSeat(seat, singles) : (seat: string) => !isSinglesSeat(seat, singles);
    const seats = chooseSeats({ layout, free: pool, picked: [], count: group.passengers.length, preferences: [section] });
    if (!seats) {
      plan.unplaced.push(group.bookingId);
      continue;
    }
    take(group, seats, false);
  }
  return plan;
}
