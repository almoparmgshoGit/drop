/**
 * The one rule for dividing booking money between its parts (user decision, «الأنصاف»): every part is in whole riyals and the
 * outbound (the first part) takes whatever does not divide, so the parts always add up exactly to the total. All amounts are
 * in halalas. Used by the counter, the cashier, the app and the website: never divide a booking's amount any other way.
 *
 * Halalas only ever show where the total itself has them (a percentage coupon, an extra charge), and then on the outbound alone.
 */

const RIYAL = 100;
const sumOf = (values: number[]) => values.reduce((sum, value) => sum + value, 0);
export const wholeRiyals = (amount: number) => Math.floor(amount / RIYAL) * RIYAL;

/** A round ticket's two halves for one seat: equal in whole riyals, the extra riyal (and any halalas) on the outbound. 65 → 33 / 32. */
export function splitRoundTicket(seatPrice: number): [number, number] {
  const back = wholeRiyals(seatPrice / 2);
  return [seatPrice - back, back];
}

/** A round ticket over a journey's two legs in their order, whichever comes first in the list. */
export function splitRoundOverLegs(seatPrice: number, seats: number, legs: { leg?: string | null }[]): number[] {
  const [out, back] = splitRoundTicket(seatPrice);
  const outbound = Math.max(0, legs.findIndex((leg) => leg.leg !== 'RETURN'));
  return legs.map((_, index) => (index === outbound ? out : back) * seats);
}

/**
 * Divides a total between parts by weight: every part but the first gets its share in whole riyals, rounded down, and the first
 * (the outbound) takes the rest. 60 over 45/25 → 39 / 21, 280 over 200/100 → 187 / 93.
 * With caps no part goes over its own (a discount never raises a leg): what the first cannot hold goes to the others.
 */
export function spreadWhole(total: number, weights: number[], caps?: number[]): number[] {
  if (weights.length === 0) return [];
  if (weights.length === 1) return [total];
  const all = sumOf(weights);
  // Nothing to weigh by (a free package, say): the first part carries it.
  if (all <= 0) return weights.map((_, index) => (index === 0 ? total : 0));
  const parts = weights.map((weight, index) => (index === 0 ? 0 : wholeRiyals((total * weight) / all)));
  // A leg with no price of its own carries nothing: when that is the first, the first priced one takes the remainder.
  const keeper = weights[0] > 0 ? 0 : Math.max(0, weights.findIndex((weight) => weight > 0));
  parts[keeper] = 0;
  parts[keeper] = total - sumOf(parts);
  if (caps) {
    for (const step of [RIYAL, 1]) {
      for (let index = parts.length - 1; index >= 0 && parts[keeper] > caps[keeper]; index--) {
        if (index === keeper) continue;
        const over = parts[keeper] - caps[keeper];
        const room = Math.max(0, caps[index] - parts[index]);
        const move = Math.min(Math.ceil(over / step) * step, Math.floor(room / step) * step);
        parts[index] += move;
        parts[keeper] -= move;
      }
    }
  }
  return parts;
}

/** What each part gives up of a discount, so that what is left of every part is in whole riyals. */
export function spreadDiscount(discount: number, amounts: number[]): number[] {
  if (discount <= 0) return amounts.map(() => 0);
  const left = spreadWhole(sumOf(amounts) - discount, amounts, amounts);
  return amounts.map((amount, index) => amount - left[index]);
}

/** An amount shared between equal people (or by weight) in whole riyals: the extra riyals go to the first ones, any halalas to the first. */
export function shareWhole(total: number, weights: number[]): number[] {
  if (weights.length === 0) return [];
  const all = sumOf(weights);
  const even = all <= 0;
  const parts = weights.map((weight) => wholeRiyals(even ? total / weights.length : (total * weight) / all));
  let left = total - sumOf(parts);
  for (let index = 0; left >= RIYAL && index < parts.length; index++) {
    if (!even && weights[index] <= 0) continue;
    parts[index] += RIYAL;
    left -= RIYAL;
  }
  const first = even ? 0 : Math.max(0, weights.findIndex((weight) => weight > 0));
  parts[first] += left;
  return parts;
}

/**
 * Several amounts of one booking (its cash, network, wallet…) shared between its passengers so that each passenger's shares add
 * up to their share of the sum: a paid booking's shares are exactly its price's shares, never a riyal more on one of them.
 */
export function shareLayers(amounts: number[], weights: number[]): number[][] {
  let below = weights.map(() => 0);
  let reached = 0;
  const layers = amounts.map((amount) => {
    reached += amount;
    const upTo = shareWhole(reached, weights);
    const layer = upTo.map((value, index) => value - below[index]);
    below = upTo;
    return layer;
  });
  // Uneven weights can move a riyal back from one passenger to another between two sums; then each amount is shared on its own.
  return layers.every((layer, index) => layer.every((value) => amounts[index] < 0 || value >= 0)) ? layers : amounts.map((amount) => shareWhole(amount, weights));
}

/** A refund by percentage of what was paid, in whole riyals (rounded to the nearest, never above the paid amount). A full refund is exact. */
export function percentRefund(paid: number, percent: number): number {
  if (percent >= 100) return paid;
  return Math.min(paid, Math.round((paid * Math.max(0, percent)) / 100 / RIYAL) * RIYAL);
}

/**
 * One cancelled ticket's share, in halalas: its price is an equal whole-riyal part of what the booking was sold at, and of the
 * paid money still on the active tickets it owns an equal whole-riyal part (never above its price). The last active ticket takes
 * everything left, so the shares of all tickets together are exactly what was paid.
 */
export function ticketShare(input: { sold: number; all: number; active: number; pool: number }) {
  const price = wholeRiyals(input.sold / Math.max(1, input.all));
  const paidShare = input.active <= 1 ? input.pool : Math.min(price, wholeRiyals(input.pool / input.active));
  return { price, paidShare };
}

export type ManualPrice = { total?: number; outbound?: number; return?: number; stay?: number };

/**
 * A price typed by staff over a quote, as what each leg charges in halalas. Either one new total, spread over the legs by their
 * prices, or separate prices for the outbound ticket, the return ticket and the stay (those left out keep the listed price; the
 * stay stays on the leg that carries it).
 */
export function manualLegAmounts(manual: ManualPrice, legs: { leg?: string | null; transport: number; stay: number }[]): number[] {
  const listed = legs.map((leg) => leg.transport + leg.stay);
  if (manual.total !== undefined) return spreadWhole(manual.total, listed);
  const back = legs.findIndex((leg) => leg.leg === 'RETURN');
  const stays = manual.stay === undefined ? legs.map((leg) => leg.stay) : spreadWhole(manual.stay, legs.map((leg) => leg.stay));
  const outWeights = legs.map((leg, index) => (index === back ? 0 : leg.transport));
  const out = manual.outbound === undefined ? outWeights : spreadWhole(manual.outbound, outWeights);
  return legs.map((leg, index) => (index === back ? (manual.return ?? leg.transport) : out[index]) + stays[index]);
}
