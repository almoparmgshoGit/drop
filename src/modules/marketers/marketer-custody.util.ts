import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppSettingsService } from '../../common/services/app-settings.service';
import { halalas } from '../../common/utils/payment.util';

type Db = Prisma.TransactionClient;

/**
 * عهدة المسوّق: the cash a marketer collected from their customers (MarketerCollection) that has not reached the company
 * yet. It reaches it by a settlement: cash handed in at a branch's cashier box, a bank transfer with its receipt (pending
 * until the office confirms it), or kept off their commission when it is paid. A settlement takes the oldest collections
 * first (its allocations); a rejected or voided one gives its allocations back.
 */
export type CustodyStanding = {
  /** Everything collected, in halalas. */
  collected: number;
  /** Reached the company (confirmed settlements). */
  settled: number;
  /** Bank transfers recorded and waiting for the office's confirmation. */
  pending: number;
  /** Still held by the marketer: collected less confirmed. Pending transfers are still theirs until confirmed. */
  held: number;
  /** What a new settlement may still cover: held less what pending transfers already claim. */
  open: number;
  /** When the oldest cash not yet covered by any settlement was collected. */
  oldestAt: Date | null;
};

export async function custodyStandings(db: Db, marketerIds: string[]): Promise<Map<string, CustodyStanding>> {
  const result = new Map<string, CustodyStanding>();
  if (marketerIds.length === 0) return result;
  const [collected, settlements, oldest] = await Promise.all([
    db.marketerCollection.groupBy({ by: ['marketerId'], where: { marketerId: { in: marketerIds } }, _sum: { amount: true } }),
    db.marketerSettlement.groupBy({ by: ['marketerId', 'status'], where: { marketerId: { in: marketerIds }, status: { in: ['PENDING', 'CONFIRMED'] } }, _sum: { amount: true } }),
    db.$queryRaw<{ marketerId: string; oldest: Date }[]>`
      SELECT c."marketerId", MIN(c."createdAt") AS "oldest"
      FROM "MarketerCollection" c
      WHERE c."marketerId" IN (${Prisma.join(marketerIds)})
        AND c."amount" > COALESCE((SELECT SUM(a."amount") FROM "MarketerSettlementAllocation" a WHERE a."collectionId" = c."id"), 0)
      GROUP BY c."marketerId"`,
  ]);
  for (const id of marketerIds) {
    const all = halalas(collected.find((row) => row.marketerId === id)?._sum.amount ?? 0);
    const of = (status: string) => halalas(settlements.find((row) => row.marketerId === id && row.status === status)?._sum.amount ?? 0);
    const settled = of('CONFIRMED');
    const pending = of('PENDING');
    result.set(id, { collected: all, settled, pending, held: all - settled, open: all - settled - pending, oldestAt: oldest.find((row) => row.marketerId === id)?.oldest ?? null });
  }
  return result;
}

export async function custodyStanding(db: Db, marketerId: string) {
  return (await custodyStandings(db, [marketerId])).get(marketerId)!;
}

/** Everything every marketer still holds, in halalas: for the settlement's «ما في عهدتهم الآن». */
export async function marketersHeldTotal(db: Db) {
  const [collected, settled] = await Promise.all([
    db.marketerCollection.aggregate({ _sum: { amount: true } }),
    db.marketerSettlement.aggregate({ where: { status: 'CONFIRMED' }, _sum: { amount: true } }),
  ]);
  return halalas(collected._sum.amount ?? 0) - halalas(settled._sum.amount ?? 0);
}

/** The cap that applies: the marketer's own when set, else the company default; 0 means none. */
export async function custodyLimits(settings: AppSettingsService, marketer: { custodyLimit: Prisma.Decimal | null; custodyMaxDays: number | null }) {
  const defaults = await settings.numbers('marketerCustodyLimit', 'marketerCustodyMaxDays');
  return {
    /** In halalas. */
    limit: marketer.custodyLimit !== null ? halalas(marketer.custodyLimit) : defaults.marketerCustodyLimit * 100,
    maxDays: marketer.custodyMaxDays ?? defaults.marketerCustodyMaxDays,
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whether the marketer is past their cap: over the amount, or cash kept longer than allowed. */
export function overCap(standing: CustodyStanding, limits: { limit: number; maxDays: number }, now = new Date()) {
  const overAmount = limits.limit > 0 && standing.held >= limits.limit;
  const days = standing.oldestAt ? Math.floor((now.getTime() - standing.oldestAt.getTime()) / DAY_MS) : 0;
  const overDays = limits.maxDays > 0 && !!standing.oldestAt && days > limits.maxDays;
  return { overAmount, overDays, days, over: overAmount || overDays };
}

/** The reason a marketer past their cap is stopped, in the words the screens show. */
export function capMessage(state: { overAmount: boolean; overDays: boolean; days: number }, limits: { limit: number; maxDays: number }) {
  if (state.overAmount) return `تجاوزت عهدتك السقف المسموح (${limits.limit / 100} ر.س)، سلّم العهدة في أحد الفروع أو حوّلها أولًا`;
  return `بقيت العهدة عندك ${state.days} يومًا وتجاوزت المدة المسموحة (${limits.maxDays} يومًا)، سلّمها أولًا`;
}

/** A marketer set to «منع الحجز بعد السقف» books nothing more until their custody is back under it. */
export async function assertMarketerUnderCap(db: Db, settings: AppSettingsService, seller: { id: string; blockBookingOverCap: boolean }) {
  if (!seller.blockBookingOverCap) return;
  const marketer = await db.marketer.findUniqueOrThrow({ where: { id: seller.id }, select: { custodyLimit: true, custodyMaxDays: true } });
  const limits = await custodyLimits(settings, marketer);
  if (limits.limit <= 0 && limits.maxDays <= 0) return;
  const state = overCap(await custodyStanding(db, seller.id), limits);
  if (state.over) throw new ForbiddenException(`${capMessage(state, limits)}. الحجز موقوف لحسابك حتى تسليمها`);
}

/**
 * Takes `amount` (halalas) from the marketer's oldest collections not yet covered by a pending or confirmed settlement.
 * Run after locking the marketer's row, so two settlements never claim the same cash. Refuses more than is open.
 */
export async function allocateOldestFirst(tx: Db, marketerId: string, amount: number) {
  const rows = await tx.$queryRaw<{ id: string; bookingId: string; left: Prisma.Decimal }[]>`
    SELECT c."id", c."bookingId", c."amount" - COALESCE((SELECT SUM(a."amount") FROM "MarketerSettlementAllocation" a WHERE a."collectionId" = c."id"), 0) AS "left"
    FROM "MarketerCollection" c
    WHERE c."marketerId" = ${marketerId}
    ORDER BY c."createdAt" ASC, c."id" ASC`;
  const parts: { collectionId: string; bookingId: string; amount: number }[] = [];
  let need = amount;
  for (const row of rows) {
    if (need <= 0) break;
    const left = halalas(row.left);
    if (left <= 0) continue;
    const take = Math.min(left, need);
    parts.push({ collectionId: row.id, bookingId: row.bookingId, amount: take });
    need -= take;
  }
  if (need > 0) {
    const open = amount - need;
    throw new ConflictException(open > 0 ? `المتاح في عهدة المسوّق ${open / 100} ر.س فقط` : 'لا توجد عهدة متاحة لدى المسوّق');
  }
  return parts;
}

/** Locks the marketer's row: every write to their custody takes it first. */
export async function lockMarketer(tx: Db, marketerId: string) {
  await tx.$queryRaw`SELECT "id" FROM "Marketer" WHERE "id" = ${marketerId} FOR UPDATE`;
}
