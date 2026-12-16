import { MoneyTracer, traceLeaves } from './money-trace.engine';

/**
 * A fake database for the tracer: a cashier box takes two receipts (300, 500), hands 600 to the treasurer (received in
 * full) and keeps the rest; the branch box sends 1,000 to the city box, which sends 700 to the owner (confirmed).
 */
const at = (minute: number) => new Date(Date.UTC(2026, 11, 16, 8, minute));
const mv = (id: string, sessionId: string, type: string, amount: number, minute: number, extra: Record<string, unknown> = {}) => ({
  id, sessionId, type, amount, createdAt: at(minute), createdByName: 'أحمد', remittanceId: null, handoverId: null, cashierSessionId: null, custodyId: null, bookingId: null, stayBookingId: null, marketerSettlementId: null, ...extra,
});
const movements = [
  mv('r1', 'cash1', 'BOOKING_RECEIPT', 300, 1, { bookingId: 'b1' }),
  mv('r2', 'cash1', 'BOOKING_RECEIPT', 500, 2, { bookingId: 'b2' }),
  mv('ho', 'cash1', 'CASHIER_HANDOVER_OUT', 600, 3, { handoverId: 'h1', cashierSessionId: 'cash1' }),
  mv('hi', 'main1', 'CASHIER_HANDOVER', 600, 4, { handoverId: 'h1', cashierSessionId: 'cash1' }),
  mv('to', 'main1', 'CITY_TRANSFER_OUT', 1000, 5, { remittanceId: 't1' }),
];
const sessions: Record<string, any> = {
  cash1: { id: 'cash1', kind: 'CASHIER', branchId: 'br', holderId: 'u1', holderName: 'أحمد', openingBalance: 0, openedAt: at(0), status: 'OPEN', branch: { name: 'العليا' } },
  main1: { id: 'main1', kind: 'MAIN', branchId: 'br', openingBalance: 500, openedAt: at(0), status: 'OPEN', expectedBalance: null, countedCash: null },
};
const remittances: Record<string, any> = {
  t1: { id: 't1', kind: 'BRANCH_TO_CITY', status: 'RECEIVED', amount: 1000, receivedAmount: 1000, serial: 'TR-1', number: 1, branchId: 'br', cityId: 'c1', toBranchId: null, createdAt: at(5), createdByName: 'مدير', createdById: 'm', confirmedByName: 'أمين المدينة', shortageCustodyId: null, branch: { name: 'العليا' } },
  t2: { id: 't2', kind: 'CITY_TO_OWNER', status: 'RECEIVED', amount: 700, receivedAmount: 700, serial: 'TR-2', number: 2, branchId: null, cityId: 'c1', createdAt: at(7), createdByName: 'أمين المدينة', createdById: 'x', confirmedByName: 'المالك', shortageCustodyId: null, branch: null },
};
const entries = [
  { id: 'e1', type: 'TRANSFER_IN', amount: 1000, delta: 1000, remittanceId: 't1', generalExpenseId: null, reason: null, createdAt: at(6), createdByName: 'أمين المدينة', cityId: 'c1' },
  { id: 'e2', type: 'TRANSFER_OUT', amount: 700, delta: -700, remittanceId: 't2', generalExpenseId: null, reason: null, createdAt: at(7), createdByName: 'أمين المدينة', cityId: 'c1' },
];
const handover = { id: 'h1', number: 1, kind: 'PARTIAL', status: 'RECEIVED', declaredAmount: 600, receivedAmount: 600, cashierId: 'u1', cashierName: 'أحمد', receivedById: 'm', receivedByName: 'مدير', receivedAt: at(4), createdAt: at(3), custodyId: null, receiveNote: null, cashierSessionId: 'cash1', branchId: 'br', cashierSession: { mainSessionId: 'main1', branchId: 'br' } };

const matches = (row: any, where: any): boolean =>
  Object.entries(where ?? {}).every(([key, value]: [string, any]) => {
    if (key === 'session') return matches(sessions[row.sessionId], value);
    if (value && typeof value === 'object' && 'in' in value) return value.in.includes(row[key]);
    if (value && typeof value === 'object' && 'not' in value) return row[key] !== value.not;
    return row[key] === value;
  });
const db: any = {
  cashSession: {
    findUniqueOrThrow: async ({ where }: any) => sessions[where.id],
    findUnique: async ({ where }: any) => sessions[where.id],
    findMany: async ({ where }: any) => Object.values(sessions).filter((row) => matches(row, where)),
  },
  cashMovement: {
    findMany: async ({ where }: any) => movements.filter((row) => matches(row, where)),
    findFirst: async ({ where }: any) => movements.find((row) => matches(row, where)) ?? null,
    findUnique: async ({ where }: any) => {
      const row = movements.find((item) => item.id === where.id);
      return row && { ...row, session: sessions[row.sessionId] };
    },
    findUniqueOrThrow: async ({ where }: any) => ({ ...movements.find((item) => item.id === where.id), session: { branchId: 'br' } }),
  },
  cashHandover: { findMany: async () => [], findUniqueOrThrow: async () => handover, findUnique: async () => handover },
  branch: { findUniqueOrThrow: async () => ({ name: 'العليا', managerId: 'm', manager: { name: 'مدير' } }) },
  cashRemittance: {
    findMany: async ({ where }: any) => Object.values(remittances).filter((row) => row.branchId === where.branchId && where.kind.in.includes(row.kind)),
    findUniqueOrThrow: async ({ where }: any) => remittances[where.id],
  },
  city: { findUniqueOrThrow: async () => ({ name: 'الرياض' }) },
  cityBoxEntry: {
    findMany: async () => entries,
    findFirst: async ({ where }: any) => entries.find((row) => row.remittanceId === where.remittanceId && row.type === where.type) ?? null,
  },
  custody: { findUnique: async () => null },
};

describe('MoneyTracer (FIFO)', () => {
  const run = async (id: string) => traceLeaves((await new MoneyTracer(db).fromMovement(id))!).map((leaf) => [leaf.stage, leaf.amount, leaf.boxName]);

  it('sends the first receipt on first: 300 into the handover, then 200 of it reaches the owner', async () => {
    // r1 = cashier 0..300 → handover 0..300 → main 500..800 (after the 500 opening) → city 500..800 → owner takes 0..700.
    expect(await run('r1')).toEqual([
      ['OWNER', 200, 'صندوق مدينة الرياض'],
      ['HELD', 100, 'صندوق مدينة الرياض'],
    ]);
  });

  it('keeps the later receipt behind: part waits in the branch and city boxes, part never left the cashier', async () => {
    // r2 = cashier 300..800 → handover takes 300..600 → main 800..1100 → city transfer takes main 0..1000.
    expect(await run('r2')).toEqual([
      ['HELD', 200, 'صندوق مدينة الرياض'],
      ['HELD', 100, 'صندوق العليا'],
      ['HELD', 200, 'صندوق الكاشير أحمد — العليا'],
    ]);
  });

  it('splits a handover received short: what was counted goes on, the rest is a shortage on the cashier', async () => {
    const short = { ...handover, receivedAmount: 500, custodyId: 'cu1' };
    const shortDb = {
      ...db,
      cashHandover: { findMany: async () => [], findUniqueOrThrow: async () => short, findUnique: async () => short },
      custody: { findUnique: async () => ({ id: 'cu1', number: 7, status: 'OPEN' }) },
      cashMovement: { ...db.cashMovement, findFirst: async ({ where }: any) => movements.find((row) => matches(row, where)) ?? null },
    };
    const root = await new MoneyTracer(shortDb).fromMovement('r2');
    const handoverStep = root!.next.find((step) => step.stage === 'HANDOVER')!;
    // r2 sits at 300..600 of the 600 declared; the first 500 were counted, so 200 go on and 100 are the shortage.
    expect(handoverStep.amount).toBe(300);
    const shortage = handoverStep.next.find((step) => step.stage === 'SHORTAGE')!;
    expect(shortage.amount).toBe(100);
    expect(shortage.status).toBe('problem');
    expect(handoverStep.next.filter((step) => step.stage !== 'SHORTAGE').reduce((sum, step) => sum + step.amount, 0)).toBe(200);
  });
});
