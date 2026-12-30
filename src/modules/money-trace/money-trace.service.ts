import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { formatSar, NotificationsService } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { CityAccess } from '../../common/utils/city-scope.util';
import { toHalalas, toSar } from '../bookings/bookings.service';
import { boxCityAccess, cityBoxBalance, cityBoxOf } from '../cash/cash-box.util';
import { CashActor, CashService, custodyCode, handoverCode, handoverView } from '../cash/cash.service';
import { legacyTransferCode } from '../cash/transfer-serial.util';
import { PENALTY_LABELS } from '../crew-requests/crew-requests.module';
import { AdjustmentsService } from '../hr/adjustments.service';
import { MoneyTracer, movementLabel, TraceStep, traceLeaves } from './money-trace.engine';

const VIEW_KEYS = ['cash.trace'] as const;
const ACT_KEY = 'cash.accountability';
const TX_OPTIONS = { timeout: 20_000 } as const;
const MIN_REASON = 3;

const transferCode = (row: { serial: string | null; number: number }) => row.serial ?? legacyTransferCode(row.number);
const isShortagePurpose = (purpose: string) => purpose.startsWith('عجز');

type Summary = { total: number; byStage: Record<string, number>; finalAmount: number; pendingAmount: number; problemAmount: number };

/** What a trace comes to: how much reached the end of the road, how much is still on its way, and how much went missing. */
function summarize(roots: TraceStep[]): Summary {
  const byStage: Record<string, number> = {};
  let finalAmount = 0;
  let pendingAmount = 0;
  let problemAmount = 0;
  let total = 0;
  for (const root of roots) {
    total += toHalalas(root.amount);
    for (const leaf of traceLeaves(root)) {
      const amount = toHalalas(leaf.amount);
      byStage[leaf.stage] = (byStage[leaf.stage] ?? 0) + amount;
      if (leaf.status === 'problem') problemAmount += amount;
      else if (leaf.status === 'pending') pendingAmount += amount;
      else finalAmount += amount;
    }
  }
  return {
    total: toSar(total),
    byStage: Object.fromEntries(Object.entries(byStage).map(([key, value]) => [key, toSar(value)])),
    finalAmount: toSar(finalAmount),
    pendingAmount: toSar(pendingAmount),
    problemAmount: toSar(problemAmount),
  };
}

@Injectable()
export class MoneyTraceService {
  constructor(
    private prisma: PrismaService,
    private cash: CashService,
    private adjustments: AdjustmentsService,
    private notifications: NotificationsService,
  ) {}

  private scope(actor: CashActor): Promise<CityAccess> {
    return boxCityAccess(this.prisma, actor, VIEW_KEYS);
  }

  private branchWhere(limit: CityAccess, branchId?: string, cityId?: string): Prisma.BranchWhereInput {
    return {
      ...(limit.all ? {} : { id: { in: limit.branchIds } }),
      ...(branchId && { id: limit.all || limit.branchIds.includes(branchId) ? branchId : '__none__' }),
      ...(cityId && { cityId }),
    };
  }

  private async branchIds(actor: CashActor, branchId?: string, cityId?: string) {
    const limit = await this.scope(actor);
    const rows = await this.prisma.branch.findMany({ where: this.branchWhere(limit, branchId, cityId), select: { id: true } });
    return { limit, ids: rows.map((row) => row.id) };
  }

  private async assertBranch(actor: CashActor, branchId: string | null | undefined) {
    const limit = await this.scope(actor);
    if (limit.all) return;
    if (!branchId || !limit.branchIds.includes(branchId)) throw new ForbiddenException('هذه الحركة خارج نطاق صلاحيتك');
  }

  private assertActs(actor: CashActor) {
    if (!actor.permissions.includes(ACT_KEY)) throw new ForbiddenException('إجراءات حساب الموظف تحتاج صلاحية «إجراءات حساب الموظف النقدي»');
  }

  /** Bus cash (team app) not handed in yet, on bookings of these branches. */
  private async crewInBranches(branchIds: string[]) {
    const rows = await this.prisma.crewCollection.findMany({ where: { handedAt: null, method: 'CASH' }, select: { holderId: true, holderName: true, amount: true, bookingId: true } });
    if (!rows.length) return rows;
    const bookings = await this.prisma.booking.findMany({ where: { id: { in: [...new Set(rows.map((row) => row.bookingId))] }, branchId: { in: branchIds } }, select: { id: true } });
    const inside = new Set(bookings.map((row) => row.id));
    return rows.filter((row) => inside.has(row.bookingId));
  }

  // ───────────────────────────── the flow board ─────────────────────────────

  /**
   * «مراحل الأموال الآن»: how much cash sits at each stage of the road from the cashier to the owner, in the caller's
   * branches and cities, plus what reached the owner or the bank in the period, and the latest steps on the road.
   */
  async board(actor: CashActor, query: { branchId?: string; cityId?: string; from?: string; to?: string }) {
    const { limit, ids } = await this.branchIds(actor, query.branchId, query.cityId);
    const branches = await this.prisma.branch.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, cityId: true, isActive: true }, orderBy: { name: 'asc' } });
    // The city box's own figures are for whoever sees city boxes (or every city); a branch sees its cash leave to it.
    const seesCityBoxes = limit.all || ['city_box.view', 'cash.overview'].some((key) => actor.permissions.includes(key));
    const cityIds = query.branchId || !seesCityBoxes ? [] : [...new Set(limit.all ? (await this.prisma.city.findMany({ where: query.cityId ? { id: query.cityId } : {}, select: { id: true } })).map((row) => row.id) : limit.cityIds.filter((id) => !query.cityId || id === query.cityId))];
    const range = this.range(query.from, query.to);

    const openBoxes = await this.prisma.cashSession.findMany({ where: { branchId: { in: ids }, kind: 'CASHIER', status: 'OPEN' }, select: { id: true, openingBalance: true, holderId: true, holderName: true, branchId: true } });
    let atCashiers = 0;
    let held = 0;
    for (const box of openBoxes) {
      const figures = await this.cash.spendableOf(this.prisma, box);
      atCashiers += figures.spendable;
      held += figures.held;
    }
    let atBranches = 0;
    for (const branch of branches) atBranches += (await this.cash.branchSafeBalance(this.prisma, branch.id)).balance;
    let atCities = 0;
    for (const cityId of cityIds) atCities += await cityBoxBalance(this.prisma, (await cityBoxOf(this.prisma, cityId)).id);

    const transferWhere: Prisma.CashRemittanceWhereInput = { OR: [{ branchId: { in: ids } }, ...(cityIds.length ? [{ branchId: null, cityId: { in: cityIds } }] : [])] };
    const sum = async (where: Prisma.CashRemittanceWhereInput) => {
      const rows = await this.prisma.cashRemittance.findMany({ where: { AND: [transferWhere, where] }, select: { amount: true, receivedAmount: true } });
      // Older confirmed rows carry no received amount: what was declared reached.
      const total = (pick: (row: (typeof rows)[number]) => Prisma.Decimal) => toSar(rows.reduce((sum, row) => sum + toHalalas(pick(row)), 0));
      return { amount: total((row) => row.amount), received: total((row) => row.receivedAmount ?? row.amount), count: rows.length };
    };
    const [toCity, toOwner, toBank, ownerReceived, bankMatched, problems] = await Promise.all([
      sum({ kind: 'BRANCH_TO_CITY', status: 'PENDING' }),
      sum({ kind: { in: ['BRANCH_TO_OWNER', 'CITY_TO_OWNER'] }, status: 'PENDING' }),
      sum({ kind: { in: ['BRANCH_TO_BANK', 'CITY_TO_BANK'] }, status: 'PENDING' }),
      sum({ kind: { in: ['BRANCH_TO_OWNER', 'CITY_TO_OWNER'] }, status: { in: ['RECEIVED', 'DIFFERENCE'] }, confirmedAt: range }),
      sum({ kind: { in: ['BRANCH_TO_BANK', 'CITY_TO_BANK'] }, status: { in: ['MATCHED', 'RECEIVED', 'DIFFERENCE'] }, confirmedAt: range }),
      sum({ status: { in: ['REJECTED', 'DIFFERENCE'] }, justifiedAt: null }),
    ]);
    const shortages = await this.prisma.custody.findMany({ where: { branchId: { in: ids }, status: 'OPEN', purpose: { startsWith: 'عجز' } }, select: { amount: true } });
    const crewRows = await this.crewInBranches(ids);
    const crewCash = { _sum: { amount: crewRows.reduce((total, row) => total + Number(row.amount), 0) }, _count: crewRows.length };

    const stages = [
      { key: 'CREW', label: 'مع المشرفين في الرحلات', amount: Number(crewCash._sum.amount ?? 0), count: crewCash._count, hint: 'تحصيل نقدي على الباص لم يُسلَّم بعد لصندوق كاشير' },
      { key: 'CASHIER', label: 'في صناديق الكاشير', amount: toSar(atCashiers), count: openBoxes.length, hint: 'قابل للصرف، بدون المسلَّم المنتظر' },
      { key: 'HANDOVER', label: 'تسليمات تنتظر أمين الصندوق', amount: toSar(held), count: null, hint: 'أعلن الكاشير تسليمها ولم تُعدّ بعد' },
      { key: 'BRANCH', label: 'في صناديق الفروع', amount: toSar(atBranches), count: branches.length, hint: 'الصندوق الأساسي أو الخزنة بعد آخر إقفال' },
      { key: 'TO_CITY', label: 'في الطريق لصندوق المدينة', amount: toCity.amount, count: toCity.count, hint: 'توريدات لم يستلمها أمين صندوق المدينة' },
      ...(cityIds.length ? [{ key: 'CITY', label: 'في صناديق المدن', amount: toSar(atCities), count: cityIds.length, hint: 'رصيد صندوق المدينة' }] : []),
      { key: 'TO_OWNER', label: 'تنتظر تأكيد المالك أو البنك', amount: toOwner.amount + toBank.amount, count: toOwner.count + toBank.count, hint: 'سُلّمت للمالك أو أودعت ولم تُؤكَّد' },
      { key: 'OWNER', label: 'وصلت للمالك والبنك', amount: ownerReceived.received + bankMatched.received, count: ownerReceived.count + bankMatched.count, hint: 'المؤكَّد خلال الفترة', done: true },
    ];
    const alerts = {
      openShortages: { count: shortages.length, amount: toSar(shortages.reduce((total, row) => total + toHalalas(row.amount), 0)) },
      transferProblems: { count: problems.count, amount: problems.amount },
    };
    // The branches and cities the filter offers: everything in the caller's reach.
    const choices = await this.prisma.branch.findMany({ where: this.branchWhere(limit), select: { id: true, name: true, cityRef: { select: { id: true, name: true } } }, orderBy: { name: 'asc' } });
    return {
      stages,
      alerts,
      period: { from: range.gte, to: range.lt },
      feed: await this.feed(ids, cityIds),
      branches: choices.map((row) => ({ id: row.id, name: row.name, cityId: row.cityRef?.id ?? null, cityName: row.cityRef?.name ?? null })),
    };
  }

  private range(from?: string, to?: string) {
    const now = new Date();
    const gte = from ? new Date(`${from}T00:00:00+03:00`) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - 3 * 3600_000);
    const lt = to ? new Date(new Date(`${to}T00:00:00+03:00`).getTime() + 86_400_000) : new Date(now.getTime() + 60_000);
    if (Number.isNaN(gte.getTime()) || Number.isNaN(lt.getTime())) throw new BadRequestException('تاريخ غير صحيح');
    return { gte, lt };
  }

  /** The latest steps on the road: handovers and transfers, newest first, each one opens its trace. */
  private async feed(branchIds: string[], cityIds: string[]) {
    const [handovers, transfers] = await Promise.all([
      this.prisma.cashHandover.findMany({ where: { branchId: { in: branchIds } }, orderBy: { createdAt: 'desc' }, take: 25, include: { branch: { select: { name: true } } } }),
      this.prisma.cashRemittance.findMany({
        where: { OR: [{ branchId: { in: branchIds } }, ...(cityIds.length ? [{ branchId: null, cityId: { in: cityIds } }] : [])] },
        orderBy: { createdAt: 'desc' },
        take: 25,
        include: { branch: { select: { name: true } } },
      }),
    ]);
    const cities = new Map((await this.prisma.city.findMany({ where: { id: { in: [...new Set(transfers.map((row) => row.cityId).filter((id): id is string => !!id))] } }, select: { id: true, name: true } })).map((row) => [row.id, row.name]));
    const cityName = (id: string | null) => (id ? (cities.get(id) ?? '') : '');
    const rows = [
      ...handovers.map((row) => ({
        kind: 'handover' as const,
        id: row.id,
        code: handoverCode(row.number),
        at: row.receivedAt ?? row.createdAt,
        title: row.kind === 'CLOSING' ? 'إقفال صندوق كاشير' : 'تسليم كاشير لأمين الصندوق',
        from: row.cashierName ?? 'الكاشير',
        to: row.status === 'RECEIVED' ? (row.receivedByName ?? 'أمين الصندوق') : 'أمين الصندوق',
        branch: row.branch.name,
        amount: Number(row.receivedAmount ?? row.declaredAmount),
        status: row.status === 'PENDING' ? 'pending' : row.status === 'CANCELLED' ? 'cancelled' : Number(row.shortage ?? 0) > 0 ? 'problem' : 'done',
        personId: row.cashierId,
      })),
      ...transfers.map((row) => ({
        kind: 'transfer' as const,
        id: row.id,
        code: transferCode(row),
        at: row.confirmedAt ?? row.createdAt,
        title: TRANSFER_TITLES[row.kind],
        from: row.branch?.name ?? `مدينة ${cityName(row.cityId)}`,
        to: TRANSFER_TO[row.kind],
        branch: row.branch?.name ?? cityName(row.cityId),
        amount: Number(row.receivedAmount ?? row.amount),
        status: row.status === 'PENDING' ? 'pending' : row.status === 'CANCELLED' ? 'cancelled' : row.status === 'REJECTED' || row.status === 'DIFFERENCE' ? 'problem' : 'done',
        personId: row.createdById,
      })),
    ];
    return rows.sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, 40);
  }

  // ───────────────────────────── search and traces ─────────────────────────────

  /** A booking reference, a handover (HO-12), a transfer serial (TR-…), a custody (CU-…) or an employee's name or phone. */
  async search(actor: CashActor, q: string) {
    const text = q.trim();
    if (text.length < 2) return { items: [] };
    const { limit, ids } = await this.branchIds(actor);
    const number = Number(text.replace(/^[a-z]{2}-?/i, '').replace(/^0+/, ''));
    const items: { kind: string; id: string; label: string; detail: string }[] = [];

    const bookings = await this.prisma.booking.findMany({
      where: { OR: [{ bookingReference: { contains: text, mode: 'insensitive' } }, { groupReference: { contains: text, mode: 'insensitive' } }], cashMovements: { some: {} } },
      take: 8,
      select: { id: true, bookingReference: true, branchId: true, user: { select: { name: true } } },
    });
    for (const row of bookings) items.push({ kind: 'booking', id: row.id, label: row.bookingReference, detail: row.user?.name ?? '' });
    const stays = await this.prisma.stayBooking.findMany({ where: { reference: { contains: text, mode: 'insensitive' }, cashMovements: { some: {} } }, take: 5, select: { id: true, reference: true } });
    for (const row of stays) items.push({ kind: 'stay', id: row.id, label: row.reference, detail: 'سكن فقط' });

    if (/^ho/i.test(text) && Number.isInteger(number) && number > 0) {
      const row = await this.prisma.cashHandover.findFirst({ where: { number, ...(limit.all ? {} : { branchId: { in: ids } }) }, select: { id: true, number: true, cashierName: true } });
      if (row) items.push({ kind: 'handover', id: row.id, label: handoverCode(row.number), detail: row.cashierName ?? '' });
    }
    if (/^cu/i.test(text) && Number.isInteger(number) && number > 0) {
      const row = await this.prisma.custody.findFirst({ where: { number, ...(limit.all ? {} : { branchId: { in: ids } }) }, select: { id: true, number: true, recipientName: true, recipientId: true } });
      if (row) items.push({ kind: 'employee', id: row.recipientId, label: custodyCode(row.number), detail: row.recipientName ?? '' });
    }
    const transfers = await this.prisma.cashRemittance.findMany({
      where: { OR: [{ serial: { contains: text, mode: 'insensitive' } }, ...(/^tr/i.test(text) && Number.isInteger(number) && number > 0 ? [{ number }] : [])] },
      take: 5,
      select: { id: true, serial: true, number: true, amount: true, branchId: true, cityId: true },
    });
    for (const row of transfers) if (limit.all || (row.branchId ? ids.includes(row.branchId) : limit.cityIds.includes(row.cityId ?? ''))) items.push({ kind: 'transfer', id: row.id, label: transferCode(row), detail: formatSar(row.amount) });

    const people = await this.prisma.user.findMany({
      where: { role: { not: 'PASSENGER' }, OR: [{ name: { contains: text, mode: 'insensitive' } }, { phone: { contains: text } }], ...(limit.all ? {} : { branchId: { in: ids } }) },
      take: 6,
      select: { id: true, name: true, phone: true },
    });
    for (const row of people) items.push({ kind: 'employee', id: row.id, label: row.name ?? row.phone ?? 'موظف', detail: row.phone ?? '' });
    return { items };
  }

  /** These bookings and the ones they replaced (an edit moves the payments, their drawer movements stay where the money was taken). */
  private async withReplaced(ids: string[]) {
    const all = new Set(ids);
    for (let next = ids; next.length > 0; ) {
      const rows = await this.prisma.bookingCollection.findMany({ where: { bookingId: { in: next }, amount: { gt: 0 }, carriedBookingId: { not: null } }, select: { carriedBookingId: true } });
      next = [...new Set(rows.map((row) => row.carriedBookingId!))].filter((id) => !all.has(id));
      next.forEach((id) => all.add(id));
    }
    return [...all];
  }

  /** Every riyal a booking paid: how it was paid, who took it, and for cash the road it took after. */
  async traceBooking(actor: CashActor, bookingId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      select: {
        id: true, bookingReference: true, groupReference: true, branchId: true, status: true, totalPrice: true, createdAt: true,
        user: { select: { name: true, phone: true } },
        branch: { select: { name: true } },
      },
    });
    if (!booking) throw new NotFoundException('الحجز غير موجود');
    // One booking, one balance: its money is collected over all the records of its group (outbound, return, stay…).
    const legs = booking.groupReference ? await this.prisma.booking.findMany({ where: { groupReference: booking.groupReference }, select: { id: true, branchId: true, totalPrice: true, status: true } }) : [{ id: booking.id, branchId: booking.branchId, totalPrice: booking.totalPrice, status: booking.status }];
    const ownIds = legs.map((leg) => leg.id);
    // A payment an edit moved here is traced from the booking it was taken on, through every edit since.
    const legIds = await this.withReplaced(ownIds);
    const [collections, cashMovements] = await Promise.all([
      this.prisma.bookingCollection.findMany({ where: { bookingId: { in: ownIds } }, orderBy: { createdAt: 'asc' }, select: { id: true, method: true, amount: true, createdAt: true, createdByName: true, createdById: true, carriedBookingId: true, branch: { select: { name: true } } } }),
      this.prisma.cashMovement.findMany({ where: { bookingId: { in: legIds } }, orderBy: { createdAt: 'asc' }, select: { id: true, type: true, amount: true, createdAt: true, createdByName: true, session: { select: { branchId: true } } } }),
    ]);
    const sessionBranches = cashMovements.map((row) => row.session.branchId);
    const limit = await this.scope(actor);
    if (!limit.all && ![...legs.map((leg) => leg.branchId), ...sessionBranches].some((id) => id && limit.branchIds.includes(id))) throw new ForbiddenException('هذا الحجز خارج نطاق صلاحيتك');

    const tracer = new MoneyTracer(this.prisma);
    const roots: TraceStep[] = [];
    // Cash still in a supervisor's or a marketer's hands has not reached a box yet.
    const [crew, marketer] = await Promise.all([
      this.prisma.crewCollection.findMany({ where: { bookingId: { in: legIds }, method: 'CASH' }, select: { collectionId: true, holderName: true, holderId: true, amount: true, createdAt: true, handedAt: true, handedByName: true } }),
      this.prisma.marketerCollection.findMany({ where: { bookingId: { in: legIds } }, select: { collectionId: true, holderName: true, holderId: true, amount: true, createdAt: true, allocations: { select: { amount: true, settlement: { select: { status: true, kind: true } } } } } }),
    ]);
    const crewOf = new Map(crew.map((row) => [row.collectionId, row]));
    const marketerOf = new Map(marketer.map((row) => [row.collectionId, row]));

    const payments = collections.map((row) => {
      const viaCrew = crewOf.get(row.id);
      const viaMarketer = marketerOf.get(row.id);
      return {
        id: row.id,
        method: row.method,
        amount: Number(row.amount),
        at: row.createdAt,
        by: row.createdByName,
        byId: row.createdById,
        branch: row.branch?.name ?? null,
        via: viaCrew ? `حصّله المشرف ${viaCrew.holderName ?? ''} على الباص${viaCrew.handedAt ? ` وسلّمه ${viaCrew.handedByName ? `عند ${viaCrew.handedByName}` : ''}` : ' ولم يُسلّمه بعد'}` : viaMarketer ? `حصّله المسوّق ${viaMarketer.holderName ?? ''}` : row.carriedBookingId ? (Number(row.amount) > 0 ? 'منقول من الحجز قبل تعديله' : 'نُقل إلى الحجز المعدَّل') : null,
      };
    });

    for (const row of crew.filter((item) => !item.handedAt)) {
      roots.push({
        id: `crew-${row.collectionId}`,
        stage: 'COLLECT',
        title: `مع المشرف ${row.holderName ?? ''} في الرحلة`.trim(),
        detail: 'حصّله نقدًا على الباص ولم يُسلّمه لصندوق كاشير بعد (يُسلَّم مع تسوية عهدته)',
        person: row.holderName,
        personId: row.holderId,
        at: row.createdAt,
        amount: Number(row.amount),
        status: 'pending',
        refs: [{ kind: 'employee', id: row.holderId, label: row.holderName ?? 'المشرف' }],
        next: [],
      });
    }
    for (const row of marketer) {
      const settled = row.allocations.filter((item) => item.settlement.status === 'CONFIRMED');
      const left = toHalalas(row.amount) - settled.reduce((sum, item) => sum + toHalalas(item.amount), 0);
      if (left > 0) {
        roots.push({
          id: `mk-${row.collectionId}`,
          stage: 'COLLECT',
          title: `مع المسوّق ${row.holderName ?? ''}`.trim(),
          detail: 'حصّله المسوّق ولم يُسلّمه للفرع بعد',
          person: row.holderName,
          personId: row.holderId,
          at: row.createdAt,
          amount: toSar(left),
          status: 'pending',
          next: [],
        });
      }
    }
    for (const row of cashMovements) {
      if (row.type !== 'BOOKING_RECEIPT') continue;
      const step = await tracer.fromMovement(row.id);
      if (step) roots.push(step);
    }
    const refunds = cashMovements.filter((row) => row.type === 'BOOKING_REFUND').map((row) => ({ id: row.id, amount: Number(row.amount), at: row.createdAt, by: row.createdByName }));
    return {
      booking: {
        id: booking.id,
        reference: booking.bookingReference,
        status: booking.status,
        customer: booking.user?.name ?? null,
        phone: booking.user?.phone ?? null,
        branch: booking.branch?.name ?? null,
        total: legs.filter((leg) => leg.status !== 'CANCELLED').reduce((sum, leg) => sum + Number(leg.totalPrice), 0) || Number(booking.totalPrice),
        records: legs.length,
        createdAt: booking.createdAt,
      },
      payments,
      refunds,
      roots,
      summary: summarize(roots),
    };
  }

  async traceStay(actor: CashActor, stayBookingId: string) {
    const stay = await this.prisma.stayBooking.findUnique({ where: { id: stayBookingId }, select: { id: true, reference: true, cashMovements: { where: { type: 'BOOKING_RECEIPT' }, select: { id: true, session: { select: { branchId: true } } } } } });
    if (!stay) throw new NotFoundException('الحجز غير موجود');
    const limit = await this.scope(actor);
    if (!limit.all && !stay.cashMovements.some((row) => limit.branchIds.includes(row.session.branchId))) throw new ForbiddenException('هذا الحجز خارج نطاق صلاحيتك');
    const tracer = new MoneyTracer(this.prisma);
    const roots: TraceStep[] = [];
    for (const row of stay.cashMovements) {
      const step = await tracer.fromMovement(row.id);
      if (step) roots.push(step);
    }
    return { stay: { id: stay.id, reference: stay.reference }, roots, summary: summarize(roots) };
  }

  async traceMovement(actor: CashActor, movementId: string) {
    const movement = await this.prisma.cashMovement.findUnique({ where: { id: movementId }, select: { type: true, amount: true, createdAt: true, createdByName: true, bookingId: true, session: { select: { branchId: true } } } });
    if (!movement) throw new NotFoundException('الحركة غير موجودة');
    await this.assertBranch(actor, movement.session.branchId);
    const root = await new MoneyTracer(this.prisma).fromMovement(movementId);
    const roots = root ? [root] : [];
    return { movement: { id: movementId, type: movement.type, label: movementLabel(movement.type), amount: Number(movement.amount), at: movement.createdAt, by: movement.createdByName, bookingId: movement.bookingId }, roots, summary: summarize(roots) };
  }

  async traceHandover(actor: CashActor, handoverId: string) {
    const handover = await this.prisma.cashHandover.findUnique({ where: { id: handoverId } });
    if (!handover) throw new NotFoundException('التسليم غير موجود');
    await this.assertBranch(actor, handover.branchId);
    const root = await new MoneyTracer(this.prisma).fromHandover(handoverId);
    const roots = root ? [root] : [];
    return { handover: handoverView(handover), roots, summary: summarize(roots) };
  }

  async traceTransfer(actor: CashActor, remittanceId: string) {
    const row = await this.prisma.cashRemittance.findUnique({ where: { id: remittanceId }, select: { id: true, kind: true, status: true, amount: true, serial: true, number: true, branchId: true, cityId: true, createdAt: true, createdByName: true } });
    if (!row) throw new NotFoundException('التحويل غير موجود');
    const limit = await this.scope(actor);
    if (!limit.all && !(row.branchId ? limit.branchIds.includes(row.branchId) : limit.cityIds.includes(row.cityId ?? ''))) throw new ForbiddenException('هذا التحويل خارج نطاق صلاحيتك');
    const root = await new MoneyTracer(this.prisma).fromTransfer(remittanceId);
    const roots = root ? [root] : [];
    return { transfer: { id: row.id, code: transferCode(row), kind: row.kind, title: TRANSFER_TITLES[row.kind], status: row.status, amount: Number(row.amount), at: row.createdAt, by: row.createdByName }, roots, summary: summarize(roots) };
  }

  // ───────────────────────────── employees ─────────────────────────────

  /**
   * «حسابات الموظفين»: everyone who holds the company's cash right now in the caller's branches (an open cashier box, a
   * handover waiting, an open custody or shortage, bus cash not handed in) or is stopped from taking cash.
   */
  async employees(actor: CashActor, query: { branchId?: string; cityId?: string }) {
    const { ids } = await this.branchIds(actor, query.branchId, query.cityId);
    const [boxes, pending, custodies, crew, blocked] = await Promise.all([
      this.prisma.cashSession.findMany({ where: { branchId: { in: ids }, kind: 'CASHIER', status: 'OPEN' }, select: { id: true, openingBalance: true, holderId: true, holderName: true, businessDate: true, branch: { select: { name: true } } } }),
      this.prisma.cashHandover.findMany({ where: { branchId: { in: ids }, status: 'PENDING' }, select: { cashierId: true, cashierName: true, declaredAmount: true } }),
      this.prisma.custody.findMany({ where: { branchId: { in: ids }, status: 'OPEN' }, select: { recipientId: true, recipientName: true, amount: true, purpose: true, expenses: { where: { voidedAt: null }, select: { amount: true } } } }),
      this.crewInBranches(ids),
      this.prisma.user.findMany({ where: { cashBlockedAt: { not: null }, branchId: { in: ids } }, select: { id: true, name: true } }),
    ]);
    type Row = { userId: string; name: string | null; branch: string | null; box: number; held: number; custody: number; shortage: number; crew: number; blocked: boolean; boxStale: boolean };
    const rows = new Map<string, Row>();
    const row = (userId: string, name: string | null) => {
      let found = rows.get(userId);
      if (!found) {
        found = { userId, name, branch: null, box: 0, held: 0, custody: 0, shortage: 0, crew: 0, blocked: false, boxStale: false };
        rows.set(userId, found);
      }
      return found;
    };
    const today = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
    for (const box of boxes) {
      if (!box.holderId) continue;
      const figures = await this.cash.spendableOf(this.prisma, box);
      const entry = row(box.holderId, box.holderName);
      entry.box += figures.spendable;
      entry.branch = box.branch.name;
      entry.boxStale = box.businessDate.toISOString().slice(0, 10) !== today;
    }
    for (const item of pending) row(item.cashierId, item.cashierName).held += toHalalas(item.declaredAmount);
    for (const item of custodies) {
      const entry = row(item.recipientId, item.recipientName);
      const left = toHalalas(item.amount) - item.expenses.reduce((sum, expense) => sum + toHalalas(expense.amount), 0);
      if (isShortagePurpose(item.purpose)) entry.shortage += toHalalas(item.amount);
      else entry.custody += Math.max(0, left);
    }
    for (const item of crew) row(item.holderId, item.holderName).crew += toHalalas(item.amount);
    for (const item of blocked) row(item.id, item.name).blocked = true;
    const users = await this.prisma.user.findMany({ where: { id: { in: [...rows.keys()] } }, select: { id: true, name: true, phone: true, branch: { select: { name: true } } } });
    const userOf = new Map(users.map((user) => [user.id, user]));
    const items = [...rows.values()].map((entry) => {
      const total = entry.box + entry.held + entry.custody + entry.crew;
      return {
        userId: entry.userId,
        name: userOf.get(entry.userId)?.name ?? entry.name,
        phone: userOf.get(entry.userId)?.phone ?? null,
        branch: entry.branch ?? userOf.get(entry.userId)?.branch?.name ?? null,
        box: toSar(entry.box),
        held: toSar(entry.held),
        custody: toSar(entry.custody),
        crew: toSar(entry.crew),
        shortage: toSar(entry.shortage),
        inHand: toSar(total),
        blocked: entry.blocked,
        boxStale: entry.boxStale,
      };
    });
    items.sort((a, b) => b.shortage - a.shortage || b.inHand - a.inHand);
    return { items };
  }

  /** One employee's cash account: what they hold now, their handovers, custodies and shortages, receipts, and the actions log. */
  async account(actor: CashActor, userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, phone: true, role: true, branchId: true, cashBlockedAt: true, cashBlockedReason: true, cashBlockedByName: true, branch: { select: { name: true, managerId: true } }, rank: { select: { name: true } } },
    });
    if (!user || user.role === 'PASSENGER') throw new NotFoundException('الموظف غير موجود');
    const { limit, ids } = await this.branchIds(actor);
    const inScope = limit.all ? {} : { branchId: { in: ids } };
    const touches = await this.prisma.cashSession.count({ where: { holderId: userId, ...inScope } });
    if (!limit.all && !(user.branchId && ids.includes(user.branchId)) && !touches) throw new ForbiddenException('هذا الموظف خارج نطاق صلاحيتك');

    const today = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
    const [openBox, handovers, custodies, crew, receipts, actions, adjustments] = await Promise.all([
      this.prisma.cashSession.findFirst({ where: { holderId: userId, kind: 'CASHIER', status: 'OPEN' }, include: { branch: { select: { id: true, name: true, managerId: true } } } }),
      this.prisma.cashHandover.findMany({ where: { cashierId: userId, ...inScope }, orderBy: { createdAt: 'desc' }, take: 20 }),
      this.prisma.custody.findMany({
        where: { recipientId: userId, ...inScope },
        orderBy: [{ status: 'asc' }, { issuedAt: 'desc' }],
        take: 40,
        select: { id: true, number: true, branchId: true, purpose: true, amount: true, status: true, issuedAt: true, issuedByName: true, settledAt: true, settledByName: true, settlementNote: true, spentAmount: true, returnedAmount: true, branch: { select: { name: true } }, expenses: { where: { voidedAt: null }, select: { amount: true } } },
      }),
      this.prisma.crewCollection.findMany({ where: { holderId: userId, handedAt: null, method: 'CASH' }, select: { amount: true, bookingId: true, createdAt: true } }),
      this.prisma.cashMovement.findMany({
        where: { createdById: userId, type: 'BOOKING_RECEIPT', session: inScope },
        orderBy: { createdAt: 'desc' },
        take: 30,
        select: { id: true, amount: true, createdAt: true, booking: { select: { id: true, bookingReference: true } }, stayBooking: { select: { id: true, reference: true } }, session: { select: { holderName: true, branch: { select: { name: true } } } } },
      }),
      this.prisma.cashAccountAction.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 30 }),
      this.prisma.payrollAdjustment.findMany({ where: { userId, category: { in: ['CASH_SHORTAGE', 'PENALTY'] }, status: { not: 'CANCELLED' } }, orderBy: { createdAt: 'desc' }, take: 10, select: { id: true, number: true, category: true, amount: true, month: true, reason: true, status: true } }),
    ]);

    let box = null;
    if (openBox) {
      const figures = await this.cash.spendableOf(this.prisma, openBox);
      box = {
        sessionId: openBox.id,
        branchId: openBox.branchId,
        branch: openBox.branch.name,
        businessDate: openBox.businessDate,
        stale: openBox.businessDate.toISOString().slice(0, 10) !== today,
        opening: toSar(figures.opening),
        receipts: toSar(figures.receipts),
        refunds: toSar(figures.refunds),
        handedOver: toSar(figures.handedOver),
        expected: toSar(figures.expected),
        held: toSar(figures.held),
        spendable: toSar(figures.spendable),
      };
    }
    const custodyRows = custodies.map((row) => {
      const logged = row.expenses.reduce((sum, expense) => sum + toHalalas(expense.amount), 0);
      return {
        id: row.id,
        code: custodyCode(row.number),
        branchId: row.branchId,
        branch: row.branch.name,
        purpose: row.purpose,
        amount: Number(row.amount),
        status: row.status,
        shortage: isShortagePurpose(row.purpose),
        remaining: row.status === 'OPEN' ? toSar(Math.max(0, toHalalas(row.amount) - logged)) : 0,
        issuedAt: row.issuedAt,
        issuedByName: row.issuedByName,
        settledAt: row.settledAt,
        settledByName: row.settledByName,
        settlementNote: row.settlementNote,
      };
    });
    const open = custodyRows.filter((row) => row.status === 'OPEN');
    const pendingHandovers = handovers.filter((row) => row.status === 'PENDING');
    const crewCash = crew.reduce((sum, row) => sum + toHalalas(row.amount), 0);
    const totals = {
      box: box?.spendable ?? 0,
      held: toSar(pendingHandovers.reduce((sum, row) => sum + toHalalas(row.declaredAmount), 0)),
      custody: toSar(open.filter((row) => !row.shortage).reduce((sum, row) => sum + toHalalas(row.remaining), 0)),
      shortage: toSar(open.filter((row) => row.shortage).reduce((sum, row) => sum + toHalalas(row.amount), 0)),
      crew: toSar(crewCash),
    };
    const inHand = toSar(toHalalas(totals.box) + toHalalas(totals.held) + toHalalas(totals.custody) + crewCash);

    const manages = (branch: { managerId: string | null }) => this.cash.managesBranch(actor, branch);
    const branchesById = new Map((await this.prisma.branch.findMany({ where: { id: { in: [...new Set([...handovers.map((row) => row.branchId), ...custodies.map((row) => row.branchId)])] } }, select: { id: true, managerId: true } })).map((row) => [row.id, row]));
    const self = actor.userId === userId;
    // The open custodies as the settle dialog reads them (the cash page's shape), for whoever may settle.
    const settleable = actor.permissions.includes('custody.settle') && !self ? (await this.cash.custodiesOf(actor, userId)).items.filter((row) => row.status === 'OPEN') : [];
    return {
      settleable,
      employee: {
        id: user.id,
        name: user.name,
        phone: user.phone,
        branch: user.branch?.name ?? null,
        rank: user.rank?.name ?? null,
        cashBlocked: user.cashBlockedAt ? { at: user.cashBlockedAt, reason: user.cashBlockedReason, by: user.cashBlockedByName } : null,
      },
      totals: { ...totals, inHand },
      box,
      handovers: handovers.map((row) => ({ ...handoverView(row), canReceive: row.status === 'PENDING' && (!self || actor.permissions.includes('cash.self_receive')) && manages(branchesById.get(row.branchId) ?? { managerId: null }) })),
      custodies: custodyRows,
      crew: { count: crew.length, amount: toSar(crewCash) },
      receipts: receipts.map((row) => ({
        movementId: row.id,
        amount: Number(row.amount),
        at: row.createdAt,
        reference: row.booking?.bookingReference ?? row.stayBooking?.reference ?? null,
        bookingId: row.booking?.id ?? null,
        stayId: row.stayBooking?.id ?? null,
        box: `${row.session.holderName ?? ''} — ${row.session.branch.name}`,
      })),
      actions: actions.map((row) => ({ ...row, amount: row.amount === null ? null : Number(row.amount), waived: row.waived === null ? null : Number(row.waived), label: ACTION_LABELS[row.kind] })),
      deductions: adjustments.map((row) => ({ ...row, amount: row.amount === null ? null : Number(row.amount) })),
      can: {
        act: actor.permissions.includes(ACT_KEY) && !self,
        settle: actor.permissions.includes('custody.settle') && !self,
        issue: actor.permissions.includes('custody.issue') && !self,
        closeBox: !!openBox && !!box?.stale && actor.permissions.includes('cash.operate') && manages(openBox.branch),
      },
    };
  }

  // ───────────────────────────── actions ─────────────────────────────

  private async employeeFor(actor: CashActor, userId: string) {
    if (userId === actor.userId) throw new ForbiddenException('لا تتخذ إجراءً على حسابك بنفسك');
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true, name: true, role: true, branchId: true } });
    if (!user || user.role === 'PASSENGER') throw new NotFoundException('الموظف غير موجود');
    const { limit, ids } = await this.branchIds(actor);
    if (!limit.all && !(user.branchId && ids.includes(user.branchId))) {
      const touches = await this.prisma.cashSession.count({ where: { holderId: userId, branchId: { in: ids } } });
      if (!touches) throw new ForbiddenException('هذا الموظف خارج نطاق صلاحيتك');
    }
    return user;
  }

  private log(tx: Prisma.TransactionClient, actor: CashActor, data: Omit<Prisma.CashAccountActionUncheckedCreateInput, 'createdById' | 'createdByName'>) {
    return tx.cashAccountAction.create({ data: { ...data, createdById: actor.userId, createdByName: actor.name ?? null } });
  }

  /** «مطالبة بالتسليم»: the employee is told to hand the cash they hold to the treasurer. */
  async claim(actor: CashActor, userId: string, dto: { amount?: number; note?: string }) {
    this.assertActs(actor);
    const user = await this.employeeFor(actor, userId);
    const account = await this.account(actor, userId);
    const amount = dto.amount && dto.amount > 0 ? dto.amount : account.totals.inHand;
    if (!(amount > 0)) throw new ConflictException('لا يوجد نقد في عهدة هذا الموظف للمطالبة به');
    await this.prisma.$transaction(async (tx) => {
      await this.log(tx, actor, { userId, userName: user.name, kind: 'HANDOVER_CLAIM', amount, note: dto.note?.trim() || null });
      await this.notifications.toUser(tx, 'CASH_HANDOVER_CLAIM', userId, { senderName: actor.name ?? 'الإدارة', amount: formatSar(amount), message: dto.note?.trim() || '' });
    });
    return { success: true };
  }

  /** «إيقاف القبض النقدي» / رفعه. */
  async setBlocked(actor: CashActor, userId: string, blocked: boolean, reason?: string) {
    this.assertActs(actor);
    const user = await this.employeeFor(actor, userId);
    const text = reason?.trim() ?? '';
    if (blocked && text.length < MIN_REASON) throw new BadRequestException('اكتب سبب الإيقاف');
    await this.prisma.$transaction(async (tx) => {
      const current = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { cashBlockedAt: true } });
      if (blocked === !!current.cashBlockedAt) throw new ConflictException(blocked ? 'القبض النقدي موقوف على هذا الموظف مسبقًا' : 'القبض النقدي غير موقوف على هذا الموظف');
      await tx.user.update({ where: { id: userId }, data: blocked ? { cashBlockedAt: new Date(), cashBlockedReason: text, cashBlockedByName: actor.name ?? null } : { cashBlockedAt: null, cashBlockedReason: null, cashBlockedByName: null } });
      await this.log(tx, actor, { userId, userName: user.name, kind: blocked ? 'CASH_BLOCK' : 'CASH_UNBLOCK', note: text || null });
      await this.notifications.toUser(tx, 'CASH_RECEIPTS_BLOCKED', userId, {
        message: blocked ? 'أُوقف قبض النقد عليك' : 'رُفع إيقاف قبض النقد عنك',
        penaltyDetails: blocked ? `أوقفه ${actor.name ?? 'المدير'}: ${text}. لا تستطيع قبض نقد جديد على الحجوزات حتى يُرفع الإيقاف؛ سلّم ما عندك لأمين الصندوق.` : `رفعه ${actor.name ?? 'المدير'}${text ? `: ${text}` : ''}.`,
      });
    });
    return { success: true };
  }

  /**
   * «خصم العجز من الراتب»: an open shortage custody is closed by a manager's decision: the chosen part is deducted from the
   * employee's next payroll (CASH_SHORTAGE), the rest is written off as a company loss. Nothing moves in any box.
   */
  async decideShortage(actor: CashActor, custodyId: string, dto: { deduct: number; note?: string }) {
    this.assertActs(actor);
    const found = await this.prisma.custody.findUnique({ where: { id: custodyId }, select: { recipientId: true, branchId: true } });
    if (!found) throw new NotFoundException('العهدة غير موجودة');
    await this.assertBranch(actor, found.branchId);
    if (found.recipientId === actor.userId) throw new ForbiddenException('لا تقرر في عجز مسجّل عليك');
    const note = dto.note?.trim() || null;
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Custody" WHERE "id" = ${custodyId} FOR UPDATE`;
      const custody = await tx.custody.findUniqueOrThrow({ where: { id: custodyId } });
      if (custody.status !== 'OPEN') throw new ConflictException('سُوّيت هذه العهدة مسبقًا');
      if (!isShortagePurpose(custody.purpose)) throw new ConflictException('هذا الإجراء لعهد العجز فقط؛ العهدة العادية تُسوّى بالفواتير والمرتجع');
      const total = toHalalas(custody.amount);
      const deduct = toHalalas(dto.deduct);
      if (deduct < 0 || deduct > total) throw new BadRequestException(`المخصوم بين 0 و${formatSar(custody.amount)}`);
      const waived = total - deduct;
      if (waived > 0 && (note?.length ?? 0) < MIN_REASON) throw new BadRequestException('اكتب سبب إعفاء جزء من العجز');
      const code = custodyCode(custody.number);
      let adjustmentId: string | null = null;
      if (deduct > 0) {
        const adjustment = await this.adjustments.fromCashShortage(tx, { userId: custody.recipientId, amount: toSar(deduct), reason: `عجز صندوق ${code}: ${custody.purpose}${note ? ` — ${note}` : ''}` }, { userId: actor.userId, name: actor.name });
        adjustmentId = adjustment.id;
      }
      const parts = [deduct > 0 ? `خُصم ${formatSar(toSar(deduct))} من الراتب` : null, waived > 0 ? `أُعفي من ${formatSar(toSar(waived))}` : null, note].filter(Boolean).join(' — ');
      await tx.custody.update({
        where: { id: custodyId },
        data: { status: 'SETTLED', spentAmount: custody.amount, returnedAmount: 0, settlementNote: parts, settledById: actor.userId, settledByName: actor.name ?? null, settledAt: new Date() },
      });
      await this.log(tx, actor, {
        userId: custody.recipientId,
        userName: custody.recipientName,
        kind: deduct > 0 ? 'SHORTAGE_DEDUCTION' : 'SHORTAGE_WAIVER',
        amount: toSar(deduct),
        waived: toSar(waived),
        custodyId,
        payrollAdjustmentId: adjustmentId,
        note,
      });
      return { success: true, deducted: toSar(deduct), waived: toSar(waived) };
    }, TX_OPTIONS);
  }

  /**
   * «جزاء»: a salary-deduction penalty over traced money, the amount the traced amount or more or less. It is a StaffPenalty
   * of type DEDUCTION, so it shows on the penalties page and the payroll takes it within the labour-law cap.
   */
  async penalty(actor: CashActor, userId: string, dto: { amount: number; reason: string; bookingId?: string; movementId?: string; custodyId?: string }) {
    this.assertActs(actor);
    const user = await this.employeeFor(actor, userId);
    const reason = dto.reason?.trim() ?? '';
    if (reason.length < MIN_REASON) throw new BadRequestException('اكتب سبب الجزاء');
    if (!(dto.amount > 0)) throw new BadRequestException('حدد مبلغ الجزاء');
    await this.adjustments.assertPenaltyWithinCap(userId, dto.amount);
    const booking = dto.bookingId ? await this.prisma.booking.findUnique({ where: { id: dto.bookingId }, select: { bookingReference: true } }) : null;
    const fullReason = `${reason}${booking ? ` (حجز ${booking.bookingReference})` : ''} — من تتبع الأموال`;
    return this.prisma.$transaction(async (tx) => {
      const created = await tx.staffPenalty.create({ data: { userId, type: 'DEDUCTION', amount: dto.amount, reason: fullReason, issuedById: actor.userId }, select: { id: true, number: true } });
      await this.adjustments.fromPenalty(tx, { id: created.id, userId, amount: dto.amount, reason: `جزاء رقم ${created.number}: ${fullReason}` }, { userId: actor.userId, name: actor.name });
      await this.notifications.toUser(tx, 'STAFF_PENALTY_ISSUED', userId, { penaltyType: PENALTY_LABELS.DEDUCTION, penaltyDetails: `خصم من الراتب بمبلغ ${formatSar(dto.amount)}. السبب: ${fullReason}` });
      await this.log(tx, actor, { userId, userName: user.name, kind: 'PENALTY', amount: dto.amount, penaltyId: created.id, bookingId: dto.bookingId ?? null, movementId: dto.movementId ?? null, custodyId: dto.custodyId ?? null, note: reason });
      return { success: true, penaltyNumber: created.number };
    }, TX_OPTIONS);
  }
}

const TRANSFER_TITLES: Record<string, string> = {
  BRANCH_TO_CITY: 'توريد فرع لصندوق المدينة',
  BRANCH_TO_OWNER: 'توريد فرع للمالك',
  BRANCH_TO_BANK: 'إيداع فرع في البنك',
  CITY_TO_OWNER: 'توريد المدينة للمالك',
  CITY_TO_BANK: 'إيداع المدينة في البنك',
  CITY_TO_BRANCH: 'تمويل من المدينة لفرع',
};
const TRANSFER_TO: Record<string, string> = {
  BRANCH_TO_CITY: 'صندوق المدينة',
  BRANCH_TO_OWNER: 'المالك',
  BRANCH_TO_BANK: 'البنك',
  CITY_TO_OWNER: 'المالك',
  CITY_TO_BANK: 'البنك',
  CITY_TO_BRANCH: 'صندوق الفرع',
};
const ACTION_LABELS: Record<string, string> = {
  SHORTAGE_DEDUCTION: 'خصم عجز من الراتب',
  SHORTAGE_WAIVER: 'إعفاء من عجز',
  PENALTY: 'جزاء خصم من الراتب',
  HANDOVER_CLAIM: 'مطالبة بالتسليم',
  CASH_BLOCK: 'إيقاف القبض النقدي',
  CASH_UNBLOCK: 'رفع إيقاف القبض النقدي',
};
