import { CashMovementType, CashRemittance, Prisma } from '@prisma/client';
import { custodyCode, handoverCode } from '../cash/cash.service';
import { legacyTransferCode } from '../cash/transfer-serial.util';
import { toHalalas, toSar } from '../bookings/bookings.service';

type Db = Prisma.TransactionClient;

/**
 * «تتبع الأموال»: where a sum of cash went after it entered a box, box by box, until it left the company's cash (to the
 * owner, the bank, a customer, an expense…) or is still held somewhere.
 *
 * Cash mixes inside a box, so the path is worked out first-in-first-out (user decision 2026-12-16): every box is a pool
 * whose inflows and outflows are laid end to end in time; a sum occupies a range of the inflows, and the outflows that
 * cover that range are where it went, split when it went to several places. The screen says it is an estimate.
 *
 * Pools: one cashier box (a CashSession of kind CASHIER), a branch's main box (all its MAIN sessions one after the other,
 * since the safe carries from day to day) and a city box (its CityBoxEntry ledger). Transfers and handovers connect them.
 */

export const IN_TYPES: CashMovementType[] = [
  'BOOKING_RECEIPT', 'CUSTODY_RETURN', 'ADVANCE_REPAYMENT', 'EXPENSE_REVERSAL', 'REMITTANCE_RETURN', 'CASHIER_HANDOVER',
  'VOUCHER_IN', 'TRIP_INCOME', 'CITY_FUNDING_IN',
];
const isIn = (type: CashMovementType) => IN_TYPES.includes(type);

export type TraceStage =
  | 'COLLECT' | 'CASHIER' | 'HANDOVER' | 'BRANCH' | 'TRANSFER' | 'CITY' | 'OWNER' | 'BANK' | 'SPENT' | 'SHORTAGE' | 'HELD' | 'TRANSIT' | 'RETURNED';
export type TraceStatus = 'done' | 'pending' | 'problem' | 'final';
export type TraceRef = { kind: 'booking' | 'stay' | 'handover' | 'transfer' | 'custody' | 'movement' | 'employee'; id: string; label: string };
export interface TraceStep {
  id: string;
  stage: TraceStage;
  title: string;
  detail?: string | null;
  boxName?: string | null;
  person?: string | null;
  personId?: string | null;
  at?: Date | null;
  /** Riyals. */
  amount: number;
  status: TraceStatus;
  refs?: TraceRef[];
  next: TraceStep[];
}

type PoolRef = { level: 'CASHIER'; sessionId: string } | { level: 'MAIN'; branchId: string } | { level: 'CITY'; cityId: string };
type Flow = {
  key: string;
  at: Date;
  /** Halalas. */
  amount: number;
  start: number;
  kind: string;
  movementId?: string;
  remittanceId?: string | null;
  handoverId?: string | null;
  cashierSessionId?: string | null;
  custodyId?: string | null;
  bookingId?: string | null;
  stayBookingId?: string | null;
  label?: string | null;
  by?: string | null;
};
type Pool = { ref: PoolRef; name: string; holder: string | null; holderId: string | null; ins: Flow[]; outs: Flow[]; totalIn: number; totalOut: number };

const MAX_DEPTH = 14;
const MAX_STEPS = 120;
const MAX_BRANCHES = 10;

const OUT_LABELS: Partial<Record<CashMovementType, string>> = {
  BOOKING_REFUND: 'استرداد نقدي لعميل',
  CUSTODY_ISSUE: 'صُرف عهدة',
  ADVANCE_ISSUE: 'صُرف سلفة لموظف',
  SALARY_PAYMENT: 'صُرف راتب أو مخالصة',
  EXPENSE_PAYMENT: 'صُرف مصروفًا',
  VOUCHER_OUT: 'سند صرف نقدي',
};
const MOVEMENT_LABELS: Record<CashMovementType, string> = {
  BOOKING_RECEIPT: 'قبض حجز',
  BOOKING_REFUND: 'استرداد نقدي',
  CUSTODY_ISSUE: 'صرف عهدة',
  CUSTODY_RETURN: 'مرتجع عهدة',
  ADVANCE_ISSUE: 'صرف سلفة',
  ADVANCE_REPAYMENT: 'سداد سلفة',
  SALARY_PAYMENT: 'صرف راتب',
  EXPENSE_PAYMENT: 'مصروف',
  EXPENSE_REVERSAL: 'إلغاء مصروف',
  REMITTANCE_OUT: 'توريد',
  REMITTANCE_RETURN: 'عودة توريد مسحوب',
  CASHIER_FLOAT: 'فكة صندوق كاشير',
  CASHIER_HANDOVER: 'استلام من كاشير',
  CASHIER_HANDOVER_OUT: 'تسليم لأمين الصندوق',
  VOUCHER_IN: 'سند قبض',
  VOUCHER_OUT: 'سند صرف',
  TRIP_INCOME: 'إيراد رحلة',
  CITY_FUNDING_IN: 'تمويل من صندوق المدينة',
  CITY_TRANSFER_OUT: 'توريد لصندوق المدينة',
};
export const movementLabel = (type: CashMovementType) => MOVEMENT_LABELS[type] ?? type;

const transferCode = (row: Pick<CashRemittance, 'serial' | 'number'>) => row.serial ?? legacyTransferCode(row.number);
const sar = toSar;

export class MoneyTracer {
  private pools = new Map<string, Promise<Pool>>();
  private steps = 0;
  private seq = 0;

  constructor(private db: Db) {}

  private poolKey(ref: PoolRef) {
    return ref.level === 'CASHIER' ? `c:${ref.sessionId}` : ref.level === 'MAIN' ? `m:${ref.branchId}` : `y:${ref.cityId}`;
  }

  pool(ref: PoolRef): Promise<Pool> {
    const key = this.poolKey(ref);
    let found = this.pools.get(key);
    if (!found) {
      found = ref.level === 'CASHIER' ? this.cashierPool(ref.sessionId) : ref.level === 'MAIN' ? this.mainPool(ref.branchId) : this.cityPool(ref.cityId);
      this.pools.set(key, found);
    }
    return found;
  }

  private step(input: Omit<TraceStep, 'id' | 'next'> & { next?: TraceStep[] }): TraceStep {
    this.steps += 1;
    return { id: `s${++this.seq}`, next: [], ...input };
  }

  private static lay(ins: Omit<Flow, 'start'>[], outs: Omit<Flow, 'start'>[]) {
    const order = (a: Omit<Flow, 'start'>, b: Omit<Flow, 'start'>) => a.at.getTime() - b.at.getTime() || (a.key < b.key ? -1 : 1);
    let cursor = 0;
    const laidIns = [...ins].sort(order).map((flow) => {
      const row = { ...flow, start: cursor };
      cursor += flow.amount;
      return row;
    });
    const totalIn = cursor;
    cursor = 0;
    const laidOuts = [...outs].sort(order).map((flow) => {
      const row = { ...flow, start: cursor };
      cursor += flow.amount;
      return row;
    });
    return { ins: laidIns, outs: laidOuts, totalIn, totalOut: cursor };
  }

  private movementFlow(row: {
    id: string; type: CashMovementType; amount: Prisma.Decimal; createdAt: Date; createdByName: string | null; remittanceId: string | null; handoverId: string | null;
    cashierSessionId: string | null; custodyId: string | null; bookingId: string | null; stayBookingId: string | null;
  }): Omit<Flow, 'start'> {
    return {
      key: `mv:${row.id}`,
      at: row.createdAt,
      amount: toHalalas(row.amount),
      kind: row.type,
      movementId: row.id,
      remittanceId: row.remittanceId,
      handoverId: row.handoverId,
      cashierSessionId: row.cashierSessionId,
      custodyId: row.custodyId,
      bookingId: row.bookingId,
      stayBookingId: row.stayBookingId,
      by: row.createdByName,
    };
  }

  private static MOVEMENT_SELECT = {
    id: true, type: true, amount: true, createdAt: true, createdByName: true, remittanceId: true, handoverId: true, cashierSessionId: true,
    custodyId: true, bookingId: true, stayBookingId: true,
  } as const;

  private async cashierPool(sessionId: string): Promise<Pool> {
    const session = await this.db.cashSession.findUniqueOrThrow({ where: { id: sessionId }, include: { branch: { select: { name: true } } } });
    const [movements, handovers, legacyClose] = await Promise.all([
      this.db.cashMovement.findMany({ where: { sessionId }, select: MoneyTracer.MOVEMENT_SELECT }),
      this.db.cashHandover.findMany({ where: { cashierSessionId: sessionId, status: { not: 'CANCELLED' } } }),
      this.db.cashMovement.findMany({ where: { cashierSessionId: sessionId, type: 'CASHIER_HANDOVER', handoverId: null }, select: MoneyTracer.MOVEMENT_SELECT }),
    ]);
    const ins: Omit<Flow, 'start'>[] = [{ key: `open:${sessionId}`, at: session.openedAt, amount: toHalalas(session.openingBalance), kind: 'OPENING' }];
    const outs: Omit<Flow, 'start'>[] = [];
    for (const row of movements) (isIn(row.type) ? ins : outs).push(this.movementFlow(row));
    for (const handover of handovers) {
      if (handover.status === 'PENDING') {
        outs.push({ key: `ho:${handover.id}`, at: handover.createdAt, amount: toHalalas(handover.declaredAmount), kind: 'HANDOVER_PENDING', handoverId: handover.id, by: handover.cashierName });
      } else if (handover.kind === 'CLOSING') {
        outs.push({ key: `ho:${handover.id}`, at: handover.receivedAt ?? handover.createdAt, amount: toHalalas(handover.declaredAmount), kind: 'HANDOVER_CLOSING', handoverId: handover.id, by: handover.cashierName });
      }
    }
    for (const row of legacyClose) outs.push({ ...this.movementFlow(row), key: `lc:${row.id}`, kind: 'LEGACY_CLOSE' });
    if (session.status === 'CLOSED' && session.expectedBalance !== null && session.countedCash !== null) {
      const diff = toHalalas(session.countedCash) - toHalalas(session.expectedBalance);
      const at = session.closedAt ?? session.openedAt;
      if (diff < 0) outs.push({ key: `cs:${sessionId}`, at, amount: -diff, kind: 'CLOSE_SHORTAGE', by: session.closedByName });
      if (diff > 0) ins.push({ key: `cp:${sessionId}`, at, amount: diff, kind: 'CLOSE_SURPLUS', by: session.closedByName });
    }
    return {
      ref: { level: 'CASHIER', sessionId },
      name: `صندوق الكاشير ${session.holderName ?? ''} — ${session.branch.name}`.replace('  ', ' '),
      holder: session.holderName,
      holderId: session.holderId,
      ...MoneyTracer.lay(ins, outs),
    };
  }

  private async mainPool(branchId: string): Promise<Pool> {
    const branch = await this.db.branch.findUniqueOrThrow({ where: { id: branchId }, select: { name: true, managerId: true, manager: { select: { name: true } } } });
    const sessions = await this.db.cashSession.findMany({ where: { branchId, kind: 'MAIN' }, orderBy: { openedAt: 'asc' } });
    const [movements, remittances] = await Promise.all([
      this.db.cashMovement.findMany({ where: { session: { branchId, kind: 'MAIN' } }, select: MoneyTracer.MOVEMENT_SELECT }),
      this.db.cashRemittance.findMany({ where: { branchId, kind: { in: ['BRANCH_TO_CITY', 'BRANCH_TO_OWNER', 'BRANCH_TO_BANK'] }, status: { not: 'CANCELLED' } }, select: { id: true, amount: true, createdAt: true, createdByName: true } }),
    ]);
    const ins: Omit<Flow, 'start'>[] = [];
    const outs: Omit<Flow, 'start'>[] = [];
    for (const row of movements) (isIn(row.type) ? ins : outs).push(this.movementFlow(row));
    const moved = new Set(movements.filter((row) => row.remittanceId && (row.type === 'REMITTANCE_OUT' || row.type === 'CITY_TRANSFER_OUT')).map((row) => row.remittanceId!));
    // Closed drawers sent while no drawer was open left the safe without a movement.
    const silent = remittances.filter((row) => !moved.has(row.id));
    for (const row of silent) outs.push({ key: `rm:${row.id}`, at: row.createdAt, amount: toHalalas(row.amount), kind: 'REMITTANCE_SILENT', remittanceId: row.id, by: row.createdByName });

    let previous: (typeof sessions)[number] | null = null;
    for (const session of sessions) {
      const opening = toHalalas(session.openingBalance);
      if (!previous) {
        ins.push({ key: `open:${session.id}`, at: session.openedAt, amount: opening, kind: 'OPENING' });
      } else if (previous.countedCash !== null) {
        const closedAt = previous.closedAt ?? previous.openedAt;
        const sentBetween = silent.filter((row) => row.createdAt >= closedAt && row.createdAt <= session.openedAt).reduce((sum, row) => sum + toHalalas(row.amount), 0);
        const diff = opening - (toHalalas(previous.countedCash) - sentBetween);
        if (diff > 0) ins.push({ key: `oa:${session.id}`, at: session.openedAt, amount: diff, kind: 'OPENING_SURPLUS', by: session.openedByName });
        if (diff < 0) outs.push({ key: `oa:${session.id}`, at: session.openedAt, amount: -diff, kind: 'OPENING_SHORTAGE', by: session.openedByName });
      }
      if (session.status === 'CLOSED' && session.expectedBalance !== null && session.countedCash !== null) {
        const diff = toHalalas(session.countedCash) - toHalalas(session.expectedBalance);
        const at = session.closedAt ?? session.openedAt;
        if (diff < 0) outs.push({ key: `cs:${session.id}`, at, amount: -diff, kind: 'CLOSE_SHORTAGE', by: session.closedByName });
        if (diff > 0) ins.push({ key: `cp:${session.id}`, at, amount: diff, kind: 'CLOSE_SURPLUS', by: session.closedByName });
      }
      previous = session;
    }
    return { ref: { level: 'MAIN', branchId }, name: `صندوق ${branch.name}`, holder: branch.manager?.name ?? null, holderId: branch.managerId, ...MoneyTracer.lay(ins, outs) };
  }

  private async cityPool(cityId: string): Promise<Pool> {
    const city = await this.db.city.findUniqueOrThrow({ where: { id: cityId }, select: { name: true } });
    const entries = await this.db.cityBoxEntry.findMany({ where: { cityId }, select: { id: true, type: true, amount: true, delta: true, remittanceId: true, generalExpenseId: true, reason: true, createdAt: true, createdByName: true } });
    const ins: Omit<Flow, 'start'>[] = [];
    const outs: Omit<Flow, 'start'>[] = [];
    for (const row of entries) {
      const flow = { key: `ce:${row.id}`, at: row.createdAt, amount: toHalalas(row.amount), kind: row.type, remittanceId: row.remittanceId, label: row.reason, by: row.createdByName };
      (Number(row.delta) >= 0 ? ins : outs).push(flow);
    }
    return { ref: { level: 'CITY', cityId }, name: `صندوق مدينة ${city.name}`, holder: null, holderId: null, ...MoneyTracer.lay(ins, outs) };
  }

  /** Where the part [from, to) (halalas, measured inside the inflow) of an inflow of a pool went. */
  async follow(ref: PoolRef, inKey: string, from: number, to: number, depth: number): Promise<TraceStep[]> {
    const pool = await this.pool(ref);
    const inflow = pool.ins.find((flow) => flow.key === inKey);
    if (!inflow || to <= from) return [];
    const a = inflow.start + from;
    const b = inflow.start + Math.min(to, inflow.amount);
    const result: TraceStep[] = [];
    if (depth > MAX_DEPTH || this.steps > MAX_STEPS) {
      result.push(this.step({ stage: 'HELD', title: 'بقية المسار طويلة', detail: 'افتح المرحلة التالية لتكمل التتبع منها', amount: sar(b - a), status: 'pending', boxName: pool.name }));
      return result;
    }
    const overlaps = pool.outs.filter((out) => out.start < b && out.start + out.amount > a);
    const shown = overlaps.slice(0, MAX_BRANCHES);
    for (const out of shown) {
      const s = Math.max(a, out.start);
      const e = Math.min(b, out.start + out.amount);
      result.push(await this.destination(pool, out, s - out.start, e - out.start, depth + 1));
    }
    const rest = overlaps.slice(MAX_BRANCHES);
    if (rest.length) {
      const amount = rest.reduce((sum, out) => sum + Math.min(b, out.start + out.amount) - Math.max(a, out.start), 0);
      result.push(this.step({ stage: 'SPENT', title: `${rest.length} حركات أخرى صغيرة`, detail: 'خرج الباقي على حركات أخرى من نفس الصندوق؛ تظهر في سجل حركته', amount: sar(amount), status: 'final', boxName: pool.name }));
    }
    const covered = Math.min(b, pool.totalOut);
    if (covered < b) {
      const held = b - Math.max(a, covered);
      result.push(this.step({
        stage: 'HELD',
        title: `ما زال في ${pool.name}`,
        detail: pool.holder ? `في عهدة ${pool.holder}` : null,
        boxName: pool.name,
        person: pool.holder,
        personId: pool.holderId,
        amount: sar(held),
        status: 'pending',
        refs: pool.holderId ? [{ kind: 'employee', id: pool.holderId, label: pool.holder ?? 'الموظف' }] : undefined,
      }));
    }
    return result;
  }

  /** Splits [s, e) of an outflow over parts laid end to end. */
  private async splitOver(s: number, e: number, parts: { length: number; run: (from: number, to: number) => Promise<TraceStep[]> }[]) {
    const steps: TraceStep[] = [];
    let cursor = 0;
    for (const part of parts) {
      const from = Math.max(s, cursor);
      const to = Math.min(e, cursor + part.length);
      if (to > from) steps.push(...(await part.run(from - cursor, to - cursor)));
      cursor += part.length;
    }
    return steps;
  }

  private async destination(pool: Pool, out: Flow, s: number, e: number, depth: number): Promise<TraceStep> {
    const amount = sar(e - s);
    const base = { at: out.at, amount, boxName: pool.name };
    switch (out.kind) {
      case 'HANDOVER_PENDING': {
        const handover = await this.db.cashHandover.findUniqueOrThrow({ where: { id: out.handoverId! } });
        return this.step({
          ...base,
          stage: 'HANDOVER',
          title: `مسلَّم لأمين الصندوق وينتظر العدّ (${handoverCode(handover.number)})`,
          detail: `${handover.kind === 'CLOSING' ? 'إقفال الصندوق' : 'تسليم جزئي'} — ما زال محجوزًا في صندوق الكاشير حتى يستلمه أمين الصندوق`,
          person: handover.cashierName,
          personId: handover.cashierId,
          status: 'pending',
          refs: [{ kind: 'handover', id: handover.id, label: handoverCode(handover.number) }, { kind: 'employee', id: handover.cashierId, label: handover.cashierName ?? 'الكاشير' }],
        });
      }
      case 'CASHIER_HANDOVER_OUT':
      case 'HANDOVER_CLOSING':
        return this.handoverStep(pool, out, s, e, depth);
      case 'LEGACY_CLOSE': {
        const main = await this.db.cashMovement.findUniqueOrThrow({ where: { id: out.movementId! }, select: { session: { select: { branchId: true } } } });
        const step = this.step({ ...base, stage: 'BRANCH', title: 'سُلّم عند إقفال صندوق الكاشير إلى صندوق الفرع', person: out.by, status: 'done' });
        step.next = await this.follow({ level: 'MAIN', branchId: main.session.branchId }, out.key.replace('lc:', 'mv:'), s, e, depth);
        return step;
      }
      case 'CASHIER_FLOAT': {
        const target = out.cashierSessionId ? await this.db.cashSession.findUnique({ where: { id: out.cashierSessionId }, select: { id: true, holderName: true, holderId: true } }) : null;
        const step = this.step({ ...base, stage: 'CASHIER', title: `خرج فكةً لصندوق الكاشير ${target?.holderName ?? ''}`.trim(), person: target?.holderName, personId: target?.holderId, status: 'done' });
        if (target) step.next = await this.follow({ level: 'CASHIER', sessionId: target.id }, `open:${target.id}`, s, e, depth);
        return step;
      }
      case 'REMITTANCE_OUT':
      case 'CITY_TRANSFER_OUT':
      case 'REMITTANCE_SILENT':
      case 'TRANSFER_OUT':
        if (out.remittanceId) return this.transferStep(pool, out.remittanceId, s, e, out.at, depth);
        return this.step({ ...base, stage: 'TRANSFER', title: 'خرج بتحويل', status: 'done' });
      case 'CLOSE_SHORTAGE':
      case 'OPENING_SHORTAGE':
      case 'COUNT_SHORTAGE':
        return this.step({
          ...base,
          stage: 'SHORTAGE',
          title: out.kind === 'OPENING_SHORTAGE' ? 'نقص بين إقفال الصندوق وفتحه التالي' : out.kind === 'COUNT_SHORTAGE' ? 'عجز في جرد صندوق المدينة' : 'عجز عند إقفال الصندوق',
          person: out.by,
          status: 'problem',
        });
      case 'EXPENSE_PAYMENT':
        return this.step({ ...base, stage: 'SPENT', title: out.label ? `صُرف مصروفًا: ${out.label}` : 'صُرف مصروفًا', person: out.by, status: 'final' });
      case 'ADJUSTMENT_OUT':
        return this.step({ ...base, stage: 'SPENT', title: 'تسوية خارجة من صندوق المدينة', detail: out.label, person: out.by, status: 'final' });
      case 'CUSTODY_ISSUE': {
        const custody = out.custodyId ? await this.db.custody.findUnique({ where: { id: out.custodyId }, select: { id: true, number: true, recipientName: true, recipientId: true, purpose: true, status: true } }) : null;
        return this.step({
          ...base,
          stage: 'SPENT',
          title: `صُرف عهدةً${custody ? ` لـ ${custody.recipientName ?? ''}` : ''}`,
          detail: custody ? `${custodyCode(custody.number)} — ${custody.purpose}${custody.status === 'OPEN' ? ' (لم تُسوَّ بعد)' : ''}` : null,
          person: custody?.recipientName,
          personId: custody?.recipientId,
          status: custody?.status === 'OPEN' ? 'pending' : 'final',
          refs: custody ? [{ kind: 'custody', id: custody.id, label: custodyCode(custody.number) }, { kind: 'employee', id: custody.recipientId, label: custody.recipientName ?? 'المستلم' }] : undefined,
        });
      }
      case 'BOOKING_REFUND': {
        const ref = out.bookingId ? await this.db.booking.findUnique({ where: { id: out.bookingId }, select: { id: true, bookingReference: true } }) : null;
        return this.step({ ...base, stage: 'SPENT', title: 'رُدّ نقدًا لعميل (استرداد)', detail: ref?.bookingReference, person: out.by, status: 'final', refs: ref ? [{ kind: 'booking', id: ref.id, label: ref.bookingReference }] : undefined });
      }
      default:
        return this.step({ ...base, stage: 'SPENT', title: OUT_LABELS[out.kind as CashMovementType] ?? movementLabel(out.kind as CashMovementType), person: out.by, status: 'final' });
    }
  }

  private async handoverStep(pool: Pool, out: Flow, s: number, e: number, depth: number): Promise<TraceStep> {
    const handover = await this.db.cashHandover.findUniqueOrThrow({ where: { id: out.handoverId! }, include: { cashierSession: { select: { mainSessionId: true, branchId: true } } } });
    const code = handoverCode(handover.number);
    const declared = toHalalas(handover.declaredAmount);
    const received = Math.min(declared, toHalalas(handover.receivedAmount ?? 0));
    const step = this.step({
      at: handover.receivedAt ?? out.at,
      amount: sar(e - s),
      boxName: pool.name,
      stage: 'HANDOVER',
      title: `${handover.kind === 'CLOSING' ? 'إقفال صندوق الكاشير وتسليمه' : 'تسليم لأمين الصندوق'} (${code})`,
      detail: `سلّمه ${handover.cashierName ?? 'الكاشير'} واستلمه ${handover.receivedByName ?? 'أمين الصندوق'}`,
      person: handover.receivedByName,
      personId: handover.receivedById,
      status: 'done',
      refs: [{ kind: 'handover', id: handover.id, label: code }, { kind: 'employee', id: handover.cashierId, label: handover.cashierName ?? 'الكاشير' }],
    });
    const intoMain = await this.db.cashMovement.findFirst({ where: { handoverId: handover.id, type: 'CASHIER_HANDOVER' }, select: { id: true } });
    const custody = handover.custodyId ? await this.db.custody.findUnique({ where: { id: handover.custodyId }, select: { id: true, number: true, status: true } }) : null;
    step.next = await this.splitOver(s, e, [
      {
        length: received,
        run: async (from, to) => (intoMain ? this.follow({ level: 'MAIN', branchId: handover.cashierSession.branchId }, `mv:${intoMain.id}`, from, to, depth) : []),
      },
      {
        length: declared - received,
        run: async (from, to) => [
          this.step({
            stage: 'SHORTAGE',
            title: `عجز في التسليم على ${handover.cashierName ?? 'الكاشير'}`,
            detail: custody ? `عهدة عجز ${custodyCode(custody.number)}${custody.status === 'OPEN' ? ' مفتوحة' : ' مسوّاة'}${handover.receiveNote ? ` — ${handover.receiveNote}` : ''}` : handover.receiveNote,
            amount: sar(to - from),
            at: handover.receivedAt,
            person: handover.cashierName,
            personId: handover.cashierId,
            status: custody?.status === 'SETTLED' ? 'final' : 'problem',
            next: [],
            refs: [
              ...(custody ? [{ kind: 'custody' as const, id: custody.id, label: custodyCode(custody.number) }] : []),
              { kind: 'employee' as const, id: handover.cashierId, label: handover.cashierName ?? 'الكاشير' },
            ],
          }),
        ],
      },
    ]);
    return step;
  }

  /** A transfer (CashRemittance) the slice [s, e) of its amount left with, and what happened to it after. */
  async transferStep(pool: Pool | null, remittanceId: string, s: number, e: number, at: Date | null, depth: number): Promise<TraceStep> {
    const row = await this.db.cashRemittance.findUniqueOrThrow({
      where: { id: remittanceId },
      include: { branch: { select: { name: true } } },
    });
    const code = transferCode(row);
    const amount = sar(e - s);
    const declared = toHalalas(row.amount);
    const received = row.receivedAmount === null ? declared : Math.min(declared, toHalalas(row.receivedAmount));
    const refs: TraceRef[] = [{ kind: 'transfer', id: row.id, label: code }];
    const common = { at: row.createdAt ?? at, amount, boxName: pool?.name ?? row.branch?.name ?? null, refs };
    const confirmed = row.confirmedByName ? `أكّده ${row.confirmedByName}` : null;

    if (row.status === 'CANCELLED') {
      const back = row.branchId
        ? await this.db.cashMovement.findFirst({ where: { remittanceId: row.id, type: { in: ['REMITTANCE_RETURN', 'CITY_FUNDING_IN'] } }, select: { id: true } })
        : null;
      const cityBack = !row.branchId ? await this.db.cityBoxEntry.findFirst({ where: { remittanceId: row.id, type: 'TRANSFER_RETURN' }, select: { id: true } }) : null;
      const step = this.step({ ...common, stage: 'RETURNED', title: `تحويل ${code} سُحب وعاد المبلغ للصندوق`, detail: row.cancelReason, person: row.cancelledByName, status: 'done' });
      if (back && row.branchId) step.next = await this.follow({ level: 'MAIN', branchId: row.branchId }, `mv:${back.id}`, s, e, depth);
      else if (cityBack && row.cityId) step.next = await this.follow({ level: 'CITY', cityId: row.cityId }, `ce:${cityBack.id}`, s, e, depth);
      return step;
    }

    switch (row.kind) {
      case 'BRANCH_TO_CITY':
      case 'CITY_TO_BRANCH': {
        const toCity = row.kind === 'BRANCH_TO_CITY';
        const target = toCity ? `صندوق المدينة` : 'صندوق الفرع';
        if (row.status === 'PENDING') {
          return this.step({ ...common, stage: 'TRANSIT', title: `في الطريق إلى ${target} (${code})`, detail: `أرسله ${row.createdByName ?? '—'} وينتظر العدّ والاستلام`, person: row.createdByName, personId: row.createdById, status: 'pending' });
        }
        const step = this.step({
          ...common,
          stage: 'TRANSFER',
          title: `${toCity ? 'توريد لصندوق المدينة' : 'تمويل من صندوق المدينة للفرع'} (${code})`,
          detail: `أرسله ${row.createdByName ?? '—'}، ${confirmed ?? 'واستُلم'}`,
          person: row.createdByName,
          personId: row.createdById,
          status: 'done',
        });
        const entry = toCity
          ? await this.db.cityBoxEntry.findFirst({ where: { remittanceId: row.id, type: 'TRANSFER_IN' }, select: { id: true } })
          : null;
        const funding = !toCity ? await this.db.cashMovement.findFirst({ where: { remittanceId: row.id, type: 'CITY_FUNDING_IN' }, select: { id: true } }) : null;
        const shortageCustody = row.shortageCustodyId ? await this.db.custody.findUnique({ where: { id: row.shortageCustodyId }, select: { id: true, number: true, status: true, recipientName: true, recipientId: true } }) : null;
        step.next = await this.splitOver(s, e, [
          {
            length: received,
            run: async (from, to) => {
              if (entry && row.cityId) return this.follow({ level: 'CITY', cityId: row.cityId }, `ce:${entry.id}`, from, to, depth);
              if (funding && row.toBranchId) return this.follow({ level: 'MAIN', branchId: row.toBranchId }, `mv:${funding.id}`, from, to, depth);
              return [];
            },
          },
          {
            length: declared - received,
            run: async (from, to) => [
              this.step({
                stage: 'SHORTAGE',
                title: `عجز عند استلام التحويل ${code}`,
                detail: shortageCustody ? `عهدة عجز ${custodyCode(shortageCustody.number)} على ${shortageCustody.recipientName ?? '—'}` : row.justification ?? row.note,
                amount: sar(to - from),
                at: row.confirmedAt,
                person: shortageCustody?.recipientName,
                personId: shortageCustody?.recipientId,
                status: shortageCustody?.status === 'SETTLED' ? 'final' : 'problem',
                refs: shortageCustody ? [{ kind: 'custody', id: shortageCustody.id, label: custodyCode(shortageCustody.number) }] : undefined,
              }),
            ],
          },
        ]);
        return step;
      }
      case 'BRANCH_TO_OWNER':
      case 'CITY_TO_OWNER': {
        const ok = row.status === 'RECEIVED';
        return this.step({
          ...common,
          stage: 'OWNER',
          title: ok ? `وصل للمالك (${code})` : row.status === 'PENDING' ? `سُلّم للمالك وينتظر تأكيده (${code})` : row.status === 'REJECTED' ? `المالك لم يستلمه (${code})` : `وصل للمالك بفرق (${code})`,
          detail: [`أرسله ${row.createdByName ?? '—'}`, confirmed, row.rejectReason, row.difference ? `الفرق ${Number(row.difference)}` : null].filter(Boolean).join(' — '),
          person: row.createdByName,
          personId: row.createdById,
          status: ok ? 'final' : row.status === 'PENDING' ? 'pending' : 'problem',
        });
      }
      case 'BRANCH_TO_BANK':
      case 'CITY_TO_BANK': {
        const ok = row.status === 'MATCHED' || row.status === 'RECEIVED';
        return this.step({
          ...common,
          stage: 'BANK',
          title: ok ? `أُودع في حساب الشركة البنكي (${code})` : row.status === 'PENDING' ? `إيداع بنكي ينتظر المطابقة (${code})` : `إيداع بنكي بفرق (${code})`,
          detail: [`أودعه ${row.createdByName ?? '—'}`, confirmed, row.rejectReason].filter(Boolean).join(' — '),
          person: row.createdByName,
          personId: row.createdById,
          status: ok ? 'final' : row.status === 'PENDING' ? 'pending' : 'problem',
        });
      }
    }
  }

  /** The step of a cash movement's entry into its box, then everything after. */
  async fromMovement(movementId: string): Promise<TraceStep | null> {
    const movement = await this.db.cashMovement.findUnique({
      where: { id: movementId },
      select: { ...MoneyTracer.MOVEMENT_SELECT, marketerSettlementId: true, session: { select: { id: true, kind: true, branchId: true, holderName: true, holderId: true } } },
    });
    if (!movement) return null;
    const ref: PoolRef = movement.session.kind === 'CASHIER' ? { level: 'CASHIER', sessionId: movement.session.id } : { level: 'MAIN', branchId: movement.session.branchId };
    const pool = await this.pool(ref);
    const amount = toHalalas(movement.amount);
    if (isIn(movement.type)) {
      const step = this.step({
        stage: movement.session.kind === 'CASHIER' ? 'CASHIER' : 'BRANCH',
        title: `${movementLabel(movement.type)} — دخل ${pool.name}`,
        detail: movement.createdByName ? `سجّله ${movement.createdByName}` : null,
        boxName: pool.name,
        person: movement.createdByName,
        at: movement.createdAt,
        amount: sar(amount),
        status: 'done',
        refs: pool.holderId ? [{ kind: 'employee', id: pool.holderId, label: pool.holder ?? 'الموظف' }] : undefined,
      });
      step.next = await this.follow(ref, `mv:${movement.id}`, 0, amount, 1);
      return step;
    }
    // An outflow: follow where it went.
    const out = pool.outs.find((flow) => flow.key === `mv:${movement.id}`);
    if (!out) return null;
    const root = this.step({ stage: movement.session.kind === 'CASHIER' ? 'CASHIER' : 'BRANCH', title: `${movementLabel(movement.type)} — خرج من ${pool.name}`, boxName: pool.name, person: movement.createdByName, at: movement.createdAt, amount: sar(amount), status: 'done' });
    root.next = [await this.destination(pool, out, 0, amount, 1)];
    return root;
  }

  /** A handover from where the cashier's box was to wherever it went. */
  async fromHandover(handoverId: string): Promise<TraceStep | null> {
    const handover = await this.db.cashHandover.findUnique({ where: { id: handoverId } });
    if (!handover) return null;
    const pool = await this.pool({ level: 'CASHIER', sessionId: handover.cashierSessionId });
    const out = pool.outs.find((flow) => flow.handoverId === handoverId && flow.kind !== 'LEGACY_CLOSE');
    const amount = toHalalas(handover.declaredAmount);
    const root = this.step({ stage: 'CASHIER', title: `من ${pool.name}`, boxName: pool.name, person: handover.cashierName, personId: handover.cashierId, at: handover.createdAt, amount: sar(amount), status: 'done' });
    if (out) root.next = [await this.destination(pool, out, 0, out.amount, 1)];
    return root;
  }

  async fromTransfer(remittanceId: string): Promise<TraceStep | null> {
    const row = await this.db.cashRemittance.findUnique({ where: { id: remittanceId }, include: { branch: { select: { name: true } } } });
    if (!row) return null;
    const city = row.cityId ? await this.db.city.findUnique({ where: { id: row.cityId }, select: { name: true } }) : null;
    const from = row.branchId ? `صندوق ${row.branch?.name ?? ''}` : `صندوق مدينة ${city?.name ?? ''}`;
    const amount = toHalalas(row.amount);
    const root = this.step({ stage: row.branchId ? 'BRANCH' : 'CITY', title: `من ${from}`, boxName: from, person: row.createdByName, personId: row.createdById, at: row.createdAt, amount: sar(amount), status: 'done' });
    root.next = [await this.transferStep(null, remittanceId, 0, amount, row.createdAt, 1)];
    return root;
  }
}

/** The furthest point every slice of a trace reached, for the summary row: where the money is now. */
export function traceLeaves(step: TraceStep): TraceStep[] {
  if (!step.next.length) return [step];
  return step.next.flatMap(traceLeaves);
}
