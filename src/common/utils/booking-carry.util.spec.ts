import { approvalRefusal, CarrySource, holdLimits, planCarry, requiredApprovalLevel, splitHeldRefund } from './booking-carry.util';
import { netBookingFigures } from './payment.util';

const source = (over: Partial<CarrySource> = {}): CarrySource => ({ bookingId: 'old', rows: [], online: 0, wallet: 0, walletTransport: 0, cashOut: 0, externalOut: 0, spent: 0, ...over });
const cash = (amount: number, id = 'c1') => ({ id, method: 'CASH', amount });

describe('what an edit carries over', () => {
  it('same price: everything moves, nothing is held and nothing touches the wallet', () => {
    const plan = planCarry([source({ rows: [cash(6000)] })], [{ total: 3000, transport: 3000 }, { total: 3000, transport: 3000 }]);
    expect(plan.moves).toEqual([
      { from: 'old', to: 0, kind: 'ROW', rowId: 'c1', amount: 3000 },
      { from: 'old', to: 1, kind: 'ROW', rowId: 'c1', amount: 3000 },
    ]);
    expect(plan.held).toBe(0);
    expect(plan.sources[0]).toMatchObject({ movedReceived: 6000, walletBack: 0, held: 0 });
  });

  it('60 to 40 holds 20 for the customer and leaves the wallet alone', () => {
    const plan = planCarry([source({ rows: [cash(6000)] })], [{ total: 4000, transport: 4000 }]);
    expect(plan.held).toBe(2000);
    expect(plan.sources[0]).toMatchObject({ movedReceived: 4000, walletBack: 0, transportBack: 0, held: 2000 });
  });

  it('a dearer booking gets all of it and owes the rest', () => {
    const plan = planCarry([source({ rows: [cash(6000)] })], [{ total: 9000, transport: 9000 }]);
    expect(plan.paidByLeg).toEqual([6000]);
    expect(plan.held).toBe(0);
  });

  it('returns wallet money to the wallet, and transport-only credit pays tickets only', () => {
    // 100 from the wallet, 80 of it transport-only; the new booking is 30 of ticket and 50 of stay.
    const plan = planCarry([source({ wallet: 10000, walletTransport: 8000 })], [{ total: 8000, transport: 3000 }]);
    expect(plan.sources[0]).toEqual({ bookingId: 'old', movedReceived: 0, movedWallet: 5000, movedTransport: 3000, walletBack: 5000, transportBack: 5000, held: 0 });
  });

  it('leaves cash over before network and online money', () => {
    const plan = planCarry([source({ online: 2000, rows: [cash(3000), { id: 'n', method: 'NETWORK', amount: 2000 }] })], [{ total: 5000, transport: 5000 }]);
    expect(plan.moves.map((move) => [move.kind, move.rowId, move.amount])).toEqual([['ONLINE', undefined, 2000], ['ROW', 'n', 2000], ['ROW', 'c1', 1000]]);
    expect(plan.held).toBe(2000);
  });

  it('never moves what cancelled tickets or a compensation already took', () => {
    // 200 paid in cash; a cancelled ticket took 50 (30 given back in cash, 20 kept).
    const plan = planCarry([source({ rows: [cash(20000)], cashOut: 3000, spent: 5000 })], [{ total: 20000, transport: 20000 }]);
    expect(plan.paidByLeg).toEqual([15000]);
    expect(plan.held).toBe(0);
  });

  it('gives every halala one place, over many mixes', () => {
    for (let seed = 1; seed < 400; seed++) {
      const n = (k: number) => ((seed * 7919 * k) % 90) * 100;
      const sources = [source({ bookingId: 'a', rows: [cash(n(1)), { id: 't', method: 'TRANSFER', amount: n(2) }], wallet: n(3), walletTransport: n(4) }), source({ bookingId: 'b', online: n(5) })];
      const paid = n(1) + n(2) + n(3) + n(5);
      const legs = [{ total: n(6), transport: n(7) }, { total: n(8), transport: n(8) }];
      const plan = planCarry(sources, legs);
      const back = plan.sources.reduce((sum, row) => sum + row.walletBack + row.held, 0);
      expect(plan.paidByLeg.reduce((sum, value) => sum + value, 0) + back).toBe(paid);
      plan.paidByLeg.forEach((value, index) => expect(value).toBeLessThanOrEqual(legs[index].total));
      plan.sources.forEach((row) => expect(row.transportBack).toBeLessThanOrEqual(row.walletBack));
    }
  });
});

describe('the booking figures around a held amount', () => {
  const old = { status: 'CANCELLED', refundAmount: 0, externalRefunded: 0, heldForCustomer: 20, payment: { amount: 60, walletAmount: 0, status: 'PENDING' }, cashMovements: [] as { amount: number }[] };

  it('counts a held amount as neither a sale nor a second refund', () => {
    const collections = [{ amount: 60 }, { amount: -40 }];
    expect(netBookingFigures({ ...old, collections }).held).toBe(0);
    // Handed back in cash: the hold closes and the refund takes its place, so nothing changes.
    expect(netBookingFigures({ ...old, heldForCustomer: 0, collections, cashMovements: [{ amount: 20 }] }).held).toBe(0);
    // Or credited to the wallet once approved.
    expect(netBookingFigures({ ...old, heldForCustomer: 0, refundAmount: 20, collections }).held).toBe(0);
  });
});

describe('paying a held amount back', () => {
  it('holds received money and returns wallet money to the wallet', () => {
    expect(splitHeldRefund(8000, 6000)).toEqual({ held: 6000, wallet: 2000 });
    expect(splitHeldRefund(5000, 6000)).toEqual({ held: 5000, wallet: 0 });
  });

  it('gives cash back only from cash taken', () => {
    expect(holdLimits({ remaining: 2000, netCash: 6000, nonCash: 0, externalOut: 0 })).toEqual({ cash: 2000, original: 0, wallet: 2000 });
    expect(holdLimits({ remaining: 5000, netCash: 3000, nonCash: 2000, externalOut: 0 })).toEqual({ cash: 3000, original: 2000, wallet: 5000 });
    expect(holdLimits({ remaining: 5000, netCash: 0, nonCash: 5000, externalOut: 0 })).toEqual({ cash: 0, original: 5000, wallet: 5000 });
  });

  it('asks the branch manager, or the level above for one asked by a manager', () => {
    expect(requiredApprovalLevel({ mayApprove: false, managesBranch: false, level: 1 })).toBe(1);
    expect(requiredApprovalLevel({ mayApprove: true, managesBranch: true, level: 1 })).toBe(2);
    expect(requiredApprovalLevel({ mayApprove: false, managesBranch: true, level: 1 })).toBe(2);
    expect(requiredApprovalLevel({ mayApprove: true, managesBranch: false, level: 2 })).toBe(3);
    expect(requiredApprovalLevel({ mayApprove: true, managesBranch: false, level: 3 })).toBe(3);
  });

  it('never lets anyone approve their own request', () => {
    expect(approvalRefusal({ requestedById: 'u', approverId: 'u', requiredLevel: 1, mayApprove: true, level: 3 })).toBeTruthy();
    expect(approvalRefusal({ requestedById: 'u', approverId: 'm', requiredLevel: 1, mayApprove: false, level: 1 })).toBeTruthy();
    expect(approvalRefusal({ requestedById: 'u', approverId: 'm', requiredLevel: 2, mayApprove: true, level: 1 })).toBeTruthy();
    expect(approvalRefusal({ requestedById: 'u', approverId: 'm', requiredLevel: 1, mayApprove: true, level: 1 })).toBeNull();
  });
});
