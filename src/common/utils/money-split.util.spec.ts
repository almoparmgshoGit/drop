import { manualLegAmounts, percentRefund, shareLayers, shareWhole, splitRoundOverLegs, splitRoundTicket, spreadDiscount, spreadWhole, ticketShare } from './money-split.util';

const sar = (...values: number[]) => values.map((value) => Math.round(value * 100));
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

describe('money split: whole riyals, the rest on the outbound', () => {
  it('splits a round ticket equally with the extra riyal on the outbound', () => {
    expect(splitRoundTicket(6000)).toEqual(sar(30, 30));
    expect(splitRoundTicket(6500)).toEqual(sar(33, 32));
    expect(splitRoundTicket(6550)).toEqual(sar(33.5, 32));
    expect(splitRoundOverLegs(6500, 4, [{ leg: 'OUTBOUND' }, { leg: 'RETURN' }])).toEqual(sar(132, 128));
    expect(splitRoundOverLegs(6500, 1, [{ leg: 'RETURN' }, { leg: 'OUTBOUND' }])).toEqual(sar(32, 33));
  });

  it('gives the figures of the client document', () => {
    const [out, back] = splitRoundTicket(6000);
    // 60 without a stay, then with a 20 stay wholly on the outbound.
    expect(spreadWhole(6000, [out, back])).toEqual(sar(30, 30));
    expect([out + 2000, back]).toEqual(sar(50, 30));
    // 70 reduced to 60 on 45 / 25, and four passengers 300 reduced to 280.
    expect(spreadWhole(6000, sar(45, 25))).toEqual(sar(39, 21));
    expect(spreadWhole(28000, sar(200, 100))).toEqual(sar(187, 93));
  });

  it('always adds up exactly and leaves whole riyals on every part but the outbound', () => {
    for (let total = 0; total <= 40000; total += 137) {
      for (const weights of [[4500, 2500], [3300, 3200], [10000, 3333, 6667], [0, 5000], [5000, 0]]) {
        const parts = spreadWhole(total, weights);
        expect(sum(parts)).toBe(total);
        expect(parts.every((part) => part >= 0)).toBe(true);
        if (weights[0] > 0) expect(parts.slice(1).every((part) => part % 100 === 0)).toBe(true);
      }
    }
  });

  it('never charges a leg more than its price when a discount is spread', () => {
    for (let discount = 0; discount <= 7000; discount += 33) {
      const amounts = sar(45, 25);
      const parts = spreadDiscount(discount, amounts);
      expect(sum(parts)).toBe(discount);
      parts.forEach((part, index) => {
        expect(part).toBeGreaterThanOrEqual(0);
        expect(part).toBeLessThanOrEqual(amounts[index]);
      });
    }
    expect(spreadDiscount(1000, sar(45, 25))).toEqual(sar(6, 4));
  });

  it('shares an amount between passengers without fractions', () => {
    expect(shareWhole(28000, [1, 1, 1])).toEqual(sar(94, 93, 93));
    expect(shareWhole(10050, [1, 1])).toEqual(sar(50.5, 50));
    expect(shareWhole(0, [1, 1])).toEqual([0, 0]);
    expect(shareWhole(300, [0, 0])).toEqual(sar(2, 1));
  });

  it("keeps each passenger's payments together equal to their price", () => {
    const [cash, network] = shareLayers([14000, 14000], [1, 1, 1]);
    const prices = shareWhole(28000, [1, 1, 1]);
    expect(cash.map((value, index) => value + network[index])).toEqual(prices);
    expect(sum(cash)).toBe(14000);
    expect([...cash, ...network].every((value) => value >= 0 && value % 100 === 0)).toBe(true);
    const uneven = shareLayers([5100, 4900], [3, 1]);
    expect(uneven.map(sum)).toEqual([5100, 4900]);
  });

  it('cancelling the passengers of a booking one by one gives whole riyals that add up to what was paid', () => {
    const paid = 28000;
    let pool = paid;
    const shares: number[] = [];
    for (let active = 4; active >= 1; active--) {
      const { paidShare } = ticketShare({ sold: paid, all: 4, active, pool });
      shares.push(paidShare);
      pool -= paidShare;
    }
    expect(shares).toEqual(sar(70, 70, 70, 70));
    // Three passengers over 100: two whole shares, and the last takes what is left.
    let left = 10000;
    const three = [3, 2, 1].map((active) => {
      const { paidShare } = ticketShare({ sold: 10000, all: 3, active, pool: left });
      left -= paidShare;
      return paidShare;
    });
    expect(three).toEqual(sar(33, 33, 34));
  });

  it('rounds a percentage refund to whole riyals', () => {
    expect(percentRefund(18700, 50)).toBe(9400);
    expect(percentRefund(18750, 100)).toBe(18750);
    expect(percentRefund(18700, 0)).toBe(0);
    expect(percentRefund(60, 90)).toBeLessThanOrEqual(60);
  });

  it('applies a typed price to the legs, as one total or part by part', () => {
    const legs = [{ leg: 'OUTBOUND', transport: 3000, stay: 2000 }, { leg: 'RETURN', transport: 3000, stay: 0 }];
    expect(manualLegAmounts({ total: 7000 }, legs)).toEqual(sar(44, 26));
    expect(manualLegAmounts({ return: 2000 }, legs)).toEqual(sar(50, 20));
    expect(manualLegAmounts({ outbound: 2500, return: 2000, stay: 1500 }, legs)).toEqual(sar(40, 20));
    expect(manualLegAmounts({ outbound: 0, stay: 0 }, legs)).toEqual(sar(0, 30));
  });
});
