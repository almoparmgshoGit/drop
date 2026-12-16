import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Branch, CashTransferKind, Prisma, RemittanceMethod, RemittanceStatus } from '@prisma/client';
import { formatSar, NotificationsService } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { riyadhDate } from '../../common/utils/time.util';
import { toHalalas, toSar } from '../bookings/bookings.service';
import { assertCityMonthOpen } from '../closings/period-lock';
import { actorCityAccess, branchBoxName, managedCityIds, cityBoxOf, ensureBranchBox } from './cash-box.util';
import { isWide, scopeFor } from '../../common/utils/permission-scope.util';
import { CashActor, CashService, readInvoiceFiles, UploadedInvoice } from './cash.service';
import { BranchToCityDto, CityToBranchDto, CityToOwnerDto, ReceiveTransferDto, ReverseTransferDto, TransfersQuery } from './cash-transfers.dto';
import { CityBoxService } from './city-box.service';
import { legacyTransferCode, nextCitySerial, serialKindOf } from './transfer-serial.util';

type Db = Prisma.TransactionClient;

const PAGE_SIZE = 30;
const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };
const MIN_REASON_LENGTH = 3;

/** Transfers a branch sends: their cash left a branch drawer (branchId set). */
export const BRANCH_ORIGIN_KINDS: CashTransferKind[] = ['BRANCH_TO_OWNER', 'BRANCH_TO_CITY', 'BRANCH_TO_BANK'];
/** Transfers a city box sends: their cash left the city box ledger. */
export const CITY_ORIGIN_KINDS: CashTransferKind[] = ['CITY_TO_OWNER', 'CITY_TO_BANK', 'CITY_TO_BRANCH'];

/** A transfer's status as the transfers pages show it (مُرسَل / مُستلَم / مُستلَم بفرق). */
export const TRANSFER_STATUS_LABELS: Record<RemittanceStatus, string> = {
  PENDING: 'مُرسَل — بانتظار الاستلام',
  RECEIVED: 'مُستلَم',
  MATCHED: 'مطابق للبنك',
  DIFFERENCE: 'مُستلَم بفرق',
  REJECTED: 'لم يُستلم',
  CANCELLED: 'مسحوب',
};
const KIND_LABELS: Record<CashTransferKind, string> = {
  BRANCH_TO_OWNER: 'من الفرع إلى المالك',
  BRANCH_TO_CITY: 'توريد فرع لصندوق المدينة',
  BRANCH_TO_BANK: 'إيداع بنكي من الفرع',
  CITY_TO_OWNER: 'توريد صندوق المدينة للمالك',
  CITY_TO_BANK: 'إيداع بنكي من صندوق المدينة',
  CITY_TO_BRANCH: 'تمويل فرع من صندوق المدينة',
};
const METHOD_LABELS: Record<RemittanceMethod, string> = { BANK_DEPOSIT: 'إيداع بنكي', CASH_HANDOVER: 'تسليم نقدي' };

const today = () => new Date(`${riyadhDate(new Date())}T00:00:00Z`);

const ROW_SELECT = {
  id: true,
  number: true,
  serial: true,
  kind: true,
  cityId: true,
  branchId: true,
  branch: { select: { name: true } },
  fromBoxId: true,
  toBoxId: true,
  toBranchId: true,
  method: true,
  amount: true,
  status: true,
  receivedAmount: true,
  difference: true,
  note: true,
  reason: true,
  reversesId: true,
  receivedSessionId: true,
  shortageCustodyId: true,
  createdById: true,
  createdByName: true,
  createdAt: true,
  confirmedVia: true,
  confirmedById: true,
  confirmedByName: true,
  confirmedAt: true,
  rejectReason: true,
  justification: true,
  justifiedByName: true,
  justifiedAt: true,
  cancelledByName: true,
  cancelReason: true,
  attachments: { select: { id: true, fileName: true, mimeType: true, size: true }, orderBy: { createdAt: 'asc' as const } },
  reverses: { select: { id: true, number: true, serial: true } },
  reversals: { select: { id: true, number: true, serial: true, amount: true, status: true } },
  _count: { select: { sessions: true } },
} satisfies Prisma.CashRemittanceSelect;

type Row = Prisma.CashRemittanceGetPayload<{ select: typeof ROW_SELECT }>;

/** «التحويلات»: branch → city → owner/bank and city → branch transfers over CashRemittance. */
@Injectable()
export class CashTransfersService {
  constructor(
    private prisma: PrismaService,
    private cash: CashService,
    private cityBox: CityBoxService,
    private notifications: NotificationsService,
  ) {}

  // ───────────────────────────── shaping and scope ─────────────────────────────

  /** Names the two ends of each row, and how much of it was already reversed. */
  private async shapeAll(rows: Row[], actor?: CashActor) {
    const boxIds = [...new Set(rows.flatMap((row) => [row.fromBoxId, row.toBoxId]).filter((id): id is string => !!id))];
    const toBranchIds = [...new Set(rows.map((row) => row.toBranchId).filter((id): id is string => !!id))];
    const [boxes, toBranches, adjustments, custodies] = await Promise.all([
      this.prisma.cashBox.findMany({ where: { id: { in: boxIds } }, select: { id: true, name: true } }),
      this.prisma.branch.findMany({ where: { id: { in: toBranchIds } }, select: { id: true, name: true } }),
      this.prisma.cityBoxEntry.groupBy({ by: ['remittanceId'], where: { remittanceId: { in: rows.map((row) => row.id) }, type: 'ADJUSTMENT_IN' }, _sum: { amount: true } }),
      this.prisma.custody.findMany({ where: { id: { in: rows.map((row) => row.shortageCustodyId).filter((id): id is string => !!id) } }, select: { id: true, number: true, status: true, recipientName: true } }),
    ]);
    const boxName = (id: string | null) => (id ? boxes.find((box) => box.id === id)?.name ?? null : null);
    const operatorOf = new Map<string, boolean>();
    if (actor) for (const cityId of new Set(rows.map((row) => row.cityId).filter((id): id is string => !!id))) operatorOf.set(cityId, await this.cityBox.isOperator(actor, cityId));
    return rows.map((row) => {
      const toBranch = toBranches.find((branch) => branch.id === row.toBranchId);
      const fromName = boxName(row.fromBoxId) ?? (row.branch ? branchBoxName(row.branch.name) : 'صندوق المدينة');
      const toName =
        boxName(row.toBoxId) ??
        (toBranch ? branchBoxName(toBranch.name) : row.kind === 'BRANCH_TO_BANK' || row.kind === 'CITY_TO_BANK' || row.method === 'BANK_DEPOSIT' ? 'الحساب البنكي' : row.kind === 'BRANCH_TO_CITY' ? 'صندوق المدينة' : 'المالك');
      const reversedAmount =
        row.reversals.filter((item) => item.status !== 'CANCELLED').reduce((sum, item) => sum + toHalalas(item.amount), 0) +
        toHalalas(adjustments.find((item) => item.remittanceId === row.id)?._sum.amount ?? 0);
      const custody = custodies.find((item) => item.id === row.shortageCustodyId);
      const operator = row.cityId ? operatorOf.get(row.cityId) ?? false : false;
      return {
        id: row.id,
        number: row.number,
        serial: row.serial ?? legacyTransferCode(row.number),
        code: row.serial ?? legacyTransferCode(row.number),
        kind: row.kind,
        kindLabel: KIND_LABELS[row.kind],
        cityId: row.cityId,
        branchId: row.branchId,
        branchName: row.branch?.name ?? null,
        toBranchId: row.toBranchId,
        toBranchName: toBranch?.name ?? null,
        fromBoxId: row.fromBoxId,
        toBoxId: row.toBoxId,
        fromName,
        toName,
        method: row.method,
        methodLabel: METHOD_LABELS[row.method],
        amount: Number(row.amount),
        status: row.status,
        statusLabel: TRANSFER_STATUS_LABELS[row.status],
        receivedAmount: row.receivedAmount === null ? null : Number(row.receivedAmount),
        difference: row.difference === null ? null : Number(row.difference),
        unexplained: (row.status === 'DIFFERENCE' || row.status === 'REJECTED') && !row.justifiedAt,
        note: row.note,
        reason: row.reason,
        /** The received transfer this one reverses (قيد عكسي). */
        reverses: row.reverses ? { id: row.reverses.id, serial: row.reverses.serial ?? legacyTransferCode(row.reverses.number) } : null,
        /** «معكوس»: reversing transfers or owner adjustments made on it. */
        reversed: reversedAmount > 0,
        reversedAmount: toSar(reversedAmount),
        reversals: row.reversals.map((item) => ({ id: item.id, serial: item.serial ?? legacyTransferCode(item.number), amount: Number(item.amount), status: item.status })),
        shortageCustody: custody ? { id: custody.id, code: `CU-${String(custody.number).padStart(3, '0')}`, status: custody.status, recipientName: custody.recipientName } : null,
        receivedSessionId: row.receivedSessionId,
        sessions: row._count.sessions,
        createdById: row.createdById,
        createdByName: row.createdByName,
        createdAt: row.createdAt,
        confirmedVia: row.confirmedVia,
        confirmedByName: row.confirmedByName,
        confirmedAt: row.confirmedAt,
        rejectReason: row.rejectReason,
        justification: row.justification,
        justifiedByName: row.justifiedByName,
        justifiedAt: row.justifiedAt,
        cancelledByName: row.cancelledByName,
        cancelReason: row.cancelReason,
        attachments: row.attachments,
        ...(actor && {
          /** What the caller may do with it (the server checks again). */
          actions: {
            receive: row.status === 'PENDING' && (row.createdById !== actor.userId || actor.permissions.includes('cash.self_receive')) && (row.kind === 'BRANCH_TO_CITY' ? operator : row.kind === 'CITY_TO_BRANCH' && actor.permissions.includes('cash.operate')),
            cancel: row.status === 'PENDING' && (row.createdById === actor.userId || actor.permissions.includes('remittances.match') || operator),
            reverse: (row.status === 'RECEIVED' || row.status === 'DIFFERENCE') && actor.permissions.includes('cash.reverse') && (row.kind === 'BRANCH_TO_CITY' || row.kind === 'CITY_TO_BRANCH' || ((row.kind === 'CITY_TO_OWNER' || row.kind === 'CITY_TO_BANK') && actor.permissions.includes('owner.confirm'))),
          },
        }),
      };
    });
  }

  /**
   * Which transfers the caller sees: whoever holds a transfer or box permission «مدينته» sees their cities' transfers,
   * every city with cities.all; anyone else sees what their own branch sent or was sent. Behaviour change (2026-12-13):
   * owner.confirm, cash.all_branches and the other keys no longer widen on their own.
   */
  async scope(actor: CashActor): Promise<{ where: Prisma.CashRemittanceWhereInput; branchIds: string[] | null; cityIds: string[] | null }> {
    const wide = isWide(scopeFor(actor, ['remittances.view', 'remittances.create', 'remittances.match', 'cash.view', 'cash.overview', 'city_box.view', 'city_box.operate']));
    if (wide) {
      const limit = await actorCityAccess(this.prisma, actor);
      if (limit.all) return { where: {}, branchIds: null, cityIds: null };
      return { where: { OR: [{ cityId: { in: limit.cityIds } }, { branchId: { in: limit.branchIds } }, { toBranchId: { in: limit.branchIds } }] }, branchIds: limit.branchIds, cityIds: limit.cityIds };
    }
    const [me, managed] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: actor.userId }, select: { branchId: true } }),
      // A city's treasurer or manager (CityStaff) follows their own city box's transfers.
      managedCityIds(this.prisma, actor.userId),
    ]);
    const own = me?.branchId ?? '__none__';
    return { where: { OR: [{ branchId: own }, { toBranchId: own }, ...(managed.length ? [{ cityId: { in: managed } }] : [])] }, branchIds: me?.branchId ? [me.branchId] : [], cityIds: managed };
  }

  async list(actor: CashActor, query: TransfersQuery) {
    const scope = await this.scope(actor);
    if (query.branchId && scope.branchIds && !scope.branchIds.includes(query.branchId)) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
    if (query.cityId && scope.cityIds && !scope.cityIds.includes(query.cityId)) throw new ForbiddenException('هذه المدينة خارج نطاق صلاحيتك');
    const where: Prisma.CashRemittanceWhereInput = {
      AND: [
        scope.where,
        {
          ...(query.cityId && { cityId: query.cityId }),
          ...(query.branchId && { OR: [{ branchId: query.branchId }, { toBranchId: query.branchId }] }),
          ...(query.kind && { kind: query.kind }),
          ...(query.status && { status: query.status }),
        },
      ],
    };
    const page = query.page ?? 1;
    const [rows, total] = await Promise.all([
      this.prisma.cashRemittance.findMany({ where, orderBy: { number: 'desc' }, skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE, select: ROW_SELECT }),
      this.prisma.cashRemittance.count({ where }),
    ]);
    return { page, pageSize: PAGE_SIZE, total, items: await this.shapeAll(rows, actor) };
  }

  async get(actor: CashActor, id: string) {
    const scope = await this.scope(actor);
    const row = await this.prisma.cashRemittance.findFirst({
      where: { AND: [{ id }, scope.where] },
      select: { ...ROW_SELECT, sessions: { select: { amount: true, session: { select: { businessDate: true } } } } },
    });
    if (!row) throw new NotFoundException('التحويل غير موجود');
    const [shaped] = await this.shapeAll([row], actor);
    const movements = await this.prisma.cashMovement.findMany({ where: { remittanceId: id }, select: { type: true, amount: true, sessionId: true, createdByName: true, createdAt: true }, orderBy: { createdAt: 'asc' } });
    const entries = await this.prisma.cityBoxEntry.findMany({ where: { remittanceId: id }, select: { type: true, amount: true, delta: true, reason: true, createdByName: true, createdAt: true }, orderBy: { number: 'asc' } });
    return {
      ...shaped,
      drawers: row.sessions
        .map((item) => ({ businessDate: item.session.businessDate.toISOString().slice(0, 10), amount: Number(item.amount) }))
        .sort((a, b) => a.businessDate.localeCompare(b.businessDate)),
      /** Its cash in the branch drawers and in the city box ledger. */
      movements: movements.map((row) => ({ ...row, amount: Number(row.amount) })),
      cityEntries: entries.map((row) => ({ ...row, amount: Number(row.amount), delta: Number(row.delta) })),
    };
  }

  async shapeById(actor: CashActor, id: string) {
    const row = await this.prisma.cashRemittance.findUniqueOrThrow({ where: { id }, select: ROW_SELECT });
    return (await this.shapeAll([row], actor))[0];
  }

  // ───────────────────────────── branch → city ─────────────────────────────

  /**
   * The «توريد لصندوق المدينة» form: with today's main box open, its expected balance (the amount is chosen, the rest stays
   * as float); with it closed, the closed drawers not yet remitted.
   */
  async branchPreview(actor: CashActor, branchId: string) {
    await this.cash.assertBranchAccess(actor, branchId);
    const branch = await this.prisma.branch.findUnique({ where: { id: branchId } });
    if (!branch) throw new NotFoundException('الفرع غير موجود');
    const city = await this.prisma.city.findUnique({ where: { id: branch.cityId }, select: { id: true, name: true, code: true } });
    const [fromBox, toBox] = await Promise.all([ensureBranchBox(this.prisma, branch), cityBoxOf(this.prisma, branch.cityId)]);
    const drawer = await this.cash.todaysDrawer(this.prisma, branchId);
    const base = {
      branch: { id: branch.id, name: branch.name, code: branch.code },
      city,
      fromBox: { id: fromBox.id, name: fromBox.name, cashCap: fromBox.cashCap === null ? null : Number(fromBox.cashCap) },
      toBox: { id: toBox.id, name: toBox.name },
      canSend: this.mayRemit(actor, branch),
    };
    if (drawer) {
      const { expected, spendable } = await this.cash.spendableOf(this.prisma, drawer);
      return {
        ...base,
        /** AMOUNT: from the open box by amount. DRAWERS: the box is closed, its closed drawers go instead. */
        mode: 'AMOUNT' as const,
        sessionId: drawer.id,
        /** «رصيد الفرع المتوقع». */
        expectedBalance: toSar(expected),
        /** What may leave now (expected less a cashier handover held). The rest of the chosen amount stays as float. */
        spendable: toSar(spendable),
        suggestedAmount: toSar(Math.max(0, spendable)),
        drawers: [],
        drawersTotal: 0,
      };
    }
    const sessions = await this.cash.unremittedSessions(this.prisma, branchId);
    const safe = await this.cash.branchSafeBalance(this.prisma, branchId);
    const total = sessions.reduce((sum, session) => sum + session.net, 0);
    return {
      ...base,
      mode: 'DRAWERS' as const,
      sessionId: null,
      expectedBalance: toSar(safe.balance),
      // Every waiting drawer goes together, and never more than the safe holds (send refuses it).
      spendable: toSar(Math.max(0, Math.min(total, safe.balance))),
      suggestedAmount: toSar(Math.max(0, total)),
      drawers: sessions.map((session) => ({ id: session.id, businessDate: session.businessDate, amount: toSar(session.net) })).reverse(),
      drawersTotal: toSar(total),
    };
  }

  /** Who sends a branch's cash: whoever runs its main box, or a holder of remittances.create. */
  private mayRemit(actor: CashActor, branch: Pick<Branch, 'managerId'>) {
    return this.cash.managesBranch(actor, branch) || actor.permissions.includes('remittances.create');
  }

  /**
   * «إرسال التوريد»: with today's main box open, the chosen amount leaves it at once (CITY_TRANSFER_OUT) and waits for the
   * city box to count it; with the box closed, its closed unremitted drawers go instead (as the old remittance). A bank
   * deposit (with its slip) becomes BRANCH_TO_BANK for the accountant to match.
   */
  async branchToCity(actor: CashActor, dto: BranchToCityDto, files: UploadedInvoice[] = []) {
    await this.cash.assertBranchAccess(actor, dto.branchId);
    const idempotencyKey = `${actor.userId}:${dto.idempotencyKey}`;
    const repeated = await this.prisma.cashRemittance.findUnique({ where: { idempotencyKey }, select: { id: true } });
    if (repeated) return this.shapeById(actor, repeated.id);
    if (dto.method === 'BANK_DEPOSIT' && files.length === 0) throw new BadRequestException('ارفع صورة إيصال الإيداع');
    const receipts = readInvoiceFiles(files, actor.userId);

    const id = await this.withIdempotency(idempotencyKey, () =>
      this.prisma.$transaction(async (tx) => {
        const branch = await this.cash.lockBranchFor(tx, dto.branchId);
        if (!branch.isActive) throw new ConflictException('هذا الفرع موقوف');
        if (!this.mayRemit(actor, branch)) throw new ForbiddenException('يورّد نقد الفرع أمين صندوقه (مدير الفرع)');
        const drawer = await this.cash.todaysDrawer(tx, dto.branchId);
        if (!drawer) return this.drawerTransfer(tx, actor, branch, { method: dto.method, sessionIds: dto.sessionIds, note: dto.note, idempotencyKey, receipts });
        if (!dto.amount) throw new BadRequestException('أدخل المبلغ المورَّد');
        const row = await this.amountTransfer(tx, actor, branch, { method: dto.method, amount: dto.amount, note: dto.note, idempotencyKey, receipts });
        return row.id;
      }, TX_OPTIONS),
    );
    return this.shapeById(actor, id);
  }

  /** Two identical submits raced: the winner's transfer is the answer to both. */
  private async withIdempotency(idempotencyKey: string, run: () => Promise<string>) {
    return run().catch(async (err) => {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const winner = await this.prisma.cashRemittance.findUnique({ where: { idempotencyKey }, select: { id: true } });
        if (winner) return winner.id;
        throw new ConflictException('أحد الصناديق المختارة وُرّد للتو، حدّث الصفحة');
      }
      throw err;
    });
  }

  /** A branch transfer by amount out of today's open main box. The branch lock is already held. */
  private async amountTransfer(
    tx: Db,
    actor: CashActor,
    branch: Branch,
    input: { method: RemittanceMethod; amount: number; note?: string | null; idempotencyKey?: string | null; receipts?: ReturnType<typeof readInvoiceFiles>; reversesId?: string; reason?: string },
  ) {
    const kind: CashTransferKind = input.method === 'BANK_DEPOSIT' ? 'BRANCH_TO_BANK' : 'BRANCH_TO_CITY';
    await this.cityBox.lockCity(tx, branch.cityId);
    await assertCityMonthOpen(tx, branch.cityId);
    const serial = await nextCitySerial(tx, branch.cityId, serialKindOf(kind), branch);
    const fromBox = await ensureBranchBox(tx, branch);
    const toBox = kind === 'BRANCH_TO_CITY' ? await cityBoxOf(tx, branch.cityId) : null;
    const row = await tx.cashRemittance.create({
      data: {
        kind,
        serial,
        cityId: branch.cityId,
        branchId: branch.id,
        fromBoxId: fromBox.id,
        toBoxId: toBox?.id ?? null,
        method: input.method,
        amount: input.amount,
        fromDate: today(),
        toDate: today(),
        note: input.note || null,
        reason: input.reason ?? null,
        reversesId: input.reversesId ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
        createdById: actor.userId,
        createdByName: actor.name ?? null,
        ...(input.receipts?.length && { attachments: { create: input.receipts } }),
      },
      select: { id: true, number: true, serial: true, amount: true },
    });
    // The cash leaves the branch now; the city box takes it only once counted (receive).
    await this.cash.cityTransferMovement(tx, actor, branch.id, input.amount, row.id);
    // The oldest closed drawers this amount pays for stop waiting (a reversal of a funding sends float back, not takings).
    if (!input.reversesId) await this.cash.coverDrawers(tx, branch.id);
    await this.notifySent(tx, actor, { ...row, kind, method: input.method }, branch, toBox?.name ?? null);
    return row;
  }

  /**
   * A branch transfer of its closed, unremitted drawers (the old remittance), now to the city box (cash) or the bank. With
   * today's drawer open the earlier days' cash leaves through it (REMITTANCE_OUT); with none open it leaves the safe and the
   * next opening expects it gone. The branch lock is already held. Returns the transfer's id.
   * Every waiting drawer goes together (no picking): drawers are netted against each other and against what transfers by
   * amount already paid, so a subset could send cash that already left. It never sends more than the safe holds.
   */
  async drawerTransfer(
    tx: Db,
    actor: CashActor,
    branch: Branch,
    input: { method: RemittanceMethod; sessionIds?: string[]; note?: string | null; idempotencyKey: string; receipts?: ReturnType<typeof readInvoiceFiles> },
  ) {
    // Drawers already paid for by transfers by amount are linked to them first, so this transfer carries only the rest.
    await this.cash.coverDrawers(tx, branch.id);
    const chosen = await this.cash.unremittedSessions(tx, branch.id);
    if (input.sessionIds?.length) {
      const asked = new Set(input.sessionIds);
      if (asked.size !== chosen.length || chosen.some((session) => !asked.has(session.id))) {
        throw new ConflictException('تُورَّد كل الصناديق المقفلة غير المورَّدة معًا، وقد تغيّرت قائمتها؛ حدّث الصفحة وأعد الإرسال');
      }
    }
    if (chosen.length === 0) throw new ConflictException('صندوق الفرع مغلق ولا توجد صناديق مقفلة لم تُورَّد. افتح صندوق اليوم لتورّد منه بالمبلغ');
    const amount = chosen.reduce((sum, session) => sum + session.net, 0);
    if (amount <= 0) throw new ConflictException('صافي الصناديق غير المورَّدة لا يكفي لتوريد');
    const safe = await this.cash.branchSafeBalance(tx, branch.id);
    if (amount > safe.balance) {
      throw new ConflictException(`صافي الصناديق غير المورَّدة ${formatSar(toSar(amount))} أكثر مما في صندوق الفرع الآن ${formatSar(toSar(Math.max(0, safe.balance)))}؛ راجع الجرد والتحويلات قبل التوريد`);
    }

    const kind: CashTransferKind = input.method === 'BANK_DEPOSIT' ? 'BRANCH_TO_BANK' : 'BRANCH_TO_CITY';
    await this.cityBox.lockCity(tx, branch.cityId);
    await assertCityMonthOpen(tx, branch.cityId);
    const serial = await nextCitySerial(tx, branch.cityId, serialKindOf(kind), branch);
    const fromBox = await ensureBranchBox(tx, branch);
    const toBox = kind === 'BRANCH_TO_CITY' ? await cityBoxOf(tx, branch.cityId) : null;
    const row = await tx.cashRemittance.create({
      data: {
        kind,
        serial,
        cityId: branch.cityId,
        branchId: branch.id,
        fromBoxId: fromBox.id,
        toBoxId: toBox?.id ?? null,
        method: input.method,
        amount: toSar(amount),
        fromDate: new Date(`${chosen[0].businessDate}T00:00:00Z`),
        toDate: new Date(`${chosen[chosen.length - 1].businessDate}T00:00:00Z`),
        note: input.note || null,
        idempotencyKey: input.idempotencyKey,
        createdById: actor.userId,
        createdByName: actor.name ?? null,
        // Each drawer with what it added that day; the amount is less any credit transfers by amount left on the oldest.
        sessions: { create: chosen.map((session) => ({ sessionId: session.id, amount: toSar(session.fullNet) })) },
        ...(input.receipts?.length && { attachments: { create: input.receipts } }),
      },
      select: { id: true, number: true, serial: true, amount: true },
    });
    const drawer = await this.cash.todaysDrawer(tx, branch.id);
    if (drawer) await this.cash.ledgerMovement(tx, actor, branch.id, 'REMITTANCE_OUT', toSar(amount), { remittanceId: row.id }, drawer);
    await this.notifySent(tx, actor, { ...row, kind, method: input.method }, branch, toBox?.name ?? null);
    return row.id;
  }

  /** The city box's staff learn of a branch transfer to count; a bank deposit goes to the owner and the accounts as before. */
  private async notifySent(tx: Db, actor: CashActor, row: { serial: string | null; number: number; amount: Prisma.Decimal; kind: CashTransferKind; method: RemittanceMethod }, branch: Branch, boxName: string | null) {
    const city = await tx.city.findUnique({ where: { id: branch.cityId }, select: { name: true } });
    const values = {
      senderName: actor.name ?? 'موظف',
      branchName: branch.name,
      cityName: city?.name ?? '',
      boxName: boxName ?? '',
      remittanceNumber: row.serial ?? legacyTransferCode(row.number),
      remittanceMethod: METHOD_LABELS[row.method],
      amount: formatSar(Number(row.amount)),
    };
    if (row.kind === 'BRANCH_TO_CITY') {
      const staff = (await this.cityBox.staffIds(tx, branch.cityId)).filter((id) => id !== actor.userId);
      // Until the city's staff are set, the owner and the head office receive branch transfers (§9 Q2).
      if (staff.length) await this.notifications.toUsers(tx, 'CITY_TRANSFER_SENT', staff.map((userId) => ({ userId })), values);
      else await this.notifications.toStaff(tx, 'CITY_TRANSFER_SENT', ['owner.confirm'], values, { exceptUserId: actor.userId });
      return;
    }
    await this.notifications.toStaff(tx, 'REMITTANCE_SUBMITTED', ['owner.confirm'], values, { exceptUserId: actor.userId });
  }

  // ───────────────────────────── city → branch, city → owner ─────────────────────────────

  /** «تمويل فرع»: cash out of the city box now, to one of its branches, received there into today's open main box. */
  async cityToBranch(actor: CashActor, dto: CityToBranchDto) {
    await this.cityBox.assertView(actor, dto.cityId);
    await this.cityBox.assertOperator(actor, dto.cityId);
    const idempotencyKey = `${actor.userId}:${dto.idempotencyKey}`;
    const repeated = await this.prisma.cashRemittance.findUnique({ where: { idempotencyKey }, select: { id: true } });
    if (repeated) return this.shapeById(actor, repeated.id);
    const id = await this.withIdempotency(idempotencyKey, () =>
      this.prisma.$transaction(async (tx) => {
        const branch = await tx.branch.findUnique({ where: { id: dto.branchId } });
        if (!branch || branch.cityId !== dto.cityId) throw new BadRequestException('اختر فرعًا من فروع هذه المدينة');
        if (!branch.isActive) throw new ConflictException('هذا الفرع موقوف');
        return this.fundBranch(tx, actor, branch, { amount: dto.amount, note: dto.note, idempotencyKey });
      }, TX_OPTIONS),
    );
    return this.shapeById(actor, id);
  }

  private async fundBranch(tx: Db, actor: CashActor, branch: Branch, input: { amount: number; note?: string | null; idempotencyKey?: string | null; reversesId?: string; reason?: string }) {
    await this.cityBox.lockCity(tx, branch.cityId);
    const serial = await nextCitySerial(tx, branch.cityId, 'FN', null);
    const fromBox = await cityBoxOf(tx, branch.cityId);
    const toBox = await ensureBranchBox(tx, branch);
    const row = await tx.cashRemittance.create({
      data: {
        kind: 'CITY_TO_BRANCH',
        serial,
        cityId: branch.cityId,
        branchId: null,
        fromBoxId: fromBox.id,
        toBoxId: toBox.id,
        toBranchId: branch.id,
        method: 'CASH_HANDOVER',
        amount: input.amount,
        fromDate: today(),
        toDate: today(),
        note: input.note || null,
        reason: input.reason ?? null,
        reversesId: input.reversesId ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
        createdById: actor.userId,
        createdByName: actor.name ?? null,
      },
      select: { id: true },
    });
    await this.cityBox.entry(tx, actor, { cityId: branch.cityId, type: 'TRANSFER_OUT', amount: input.amount, remittanceId: row.id, reason: input.reason ?? input.note ?? null });
    const city = await tx.city.findUnique({ where: { id: branch.cityId }, select: { name: true } });
    const recipients = [...new Set([branch.managerId, toBox.responsibleId].filter((id): id is string => !!id && id !== actor.userId))];
    await this.notifications.toUsers(tx, 'CITY_FUNDING_SENT', recipients.map((userId) => ({ userId })), {
      senderName: actor.name ?? 'موظف',
      branchName: branch.name,
      cityName: city?.name ?? '',
      boxName: fromBox.name,
      remittanceNumber: serial,
      amount: formatSar(input.amount),
    });
    return row.id;
  }

  /**
   * «توريد للمالك»: cash out of the city box now, to the owner in hand (confirmed by his code on the owner page) or into the
   * bank with its slip (matched by the accountant). A refusal or a difference stays on whoever sent it until explained.
   */
  async cityToOwner(actor: CashActor, dto: CityToOwnerDto, files: UploadedInvoice[] = []) {
    await this.cityBox.assertView(actor, dto.cityId);
    await this.cityBox.assertOperator(actor, dto.cityId);
    const idempotencyKey = `${actor.userId}:${dto.idempotencyKey}`;
    const repeated = await this.prisma.cashRemittance.findUnique({ where: { idempotencyKey }, select: { id: true } });
    if (repeated) return this.shapeById(actor, repeated.id);
    if (dto.method === 'BANK_DEPOSIT' && files.length === 0) throw new BadRequestException('ارفع صورة إيصال الإيداع');
    const receipts = readInvoiceFiles(files, actor.userId);
    const kind: CashTransferKind = dto.method === 'BANK_DEPOSIT' ? 'CITY_TO_BANK' : 'CITY_TO_OWNER';
    const id = await this.withIdempotency(idempotencyKey, () =>
      this.prisma.$transaction(async (tx) => {
        const city = await this.cityBox.lockCity(tx, dto.cityId);
        const serial = await nextCitySerial(tx, dto.cityId, serialKindOf(kind), null);
        const fromBox = await cityBoxOf(tx, dto.cityId);
        const row = await tx.cashRemittance.create({
          data: {
            kind,
            serial,
            cityId: dto.cityId,
            branchId: null,
            fromBoxId: fromBox.id,
            method: dto.method,
            amount: dto.amount,
            fromDate: today(),
            toDate: today(),
            note: dto.note || null,
            idempotencyKey,
            createdById: actor.userId,
            createdByName: actor.name ?? null,
            ...(receipts.length && { attachments: { create: receipts } }),
          },
          select: { id: true },
        });
        await this.cityBox.entry(tx, actor, { cityId: dto.cityId, type: 'TRANSFER_OUT', amount: dto.amount, remittanceId: row.id, reason: dto.note || null });
        await this.notifications.toStaff(
          tx,
          'REMITTANCE_SUBMITTED',
          kind === 'CITY_TO_BANK' ? ['owner.confirm', 'remittances.match'] : ['owner.confirm'],
          { senderName: actor.name ?? 'موظف', branchName: fromBox.name, cityName: city.name, remittanceNumber: serial, remittanceMethod: METHOD_LABELS[dto.method], amount: formatSar(dto.amount) },
          { exceptUserId: actor.userId },
        );
        return row.id;
      }, TX_OPTIONS),
    );
    return this.shapeById(actor, id);
  }

  // ───────────────────────────── receiving ─────────────────────────────

  /**
   * The receiving side counts the cash and enters what reached their hands («تأكيد الاستلام»).
   * BRANCH_TO_CITY: a city box manager or treasurer (or the owner and head office); the city box takes what was received.
   * CITY_TO_BRANCH: whoever runs the branch's main box, into today's open drawer.
   * A shortage becomes an open custody on whoever is responsible for the sending box; a surplus goes in as received.
   */
  async receive(actor: CashActor, id: string, dto: ReceiveTransferDto) {
    const found = await this.prisma.cashRemittance.findUnique({ where: { id }, select: { kind: true, branchId: true, cityId: true, toBranchId: true, createdById: true } });
    if (!found) throw new NotFoundException('التحويل غير موجود');
    // A branch treasurer who also keeps the city box receives their own transfer only with cash.self_receive.
    if (found.createdById === actor.userId && !actor.permissions.includes('cash.self_receive')) throw new ForbiddenException('لا يستلم المرسل تحويله بنفسه إلا بصلاحية «استلام تسليمه أو تحويله بنفسه»');
    if (found.kind === 'BRANCH_TO_CITY') return this.receiveAtCity(actor, id, found as { branchId: string; cityId: string }, dto);
    if (found.kind === 'CITY_TO_BRANCH') return this.receiveAtBranch(actor, id, found as { toBranchId: string; cityId: string }, dto);
    throw new ConflictException(found.kind === 'BRANCH_TO_BANK' || found.kind === 'CITY_TO_BANK' ? 'الإيداع البنكي يُطابَق مع كشف البنك' : 'يؤكد المالك استلام هذا التوريد من صفحة المالك');
  }

  private checkReceived(declared: number, received: number, note: string | null) {
    if (received !== declared && (note?.length ?? 0) < MIN_REASON_LENGTH) throw new BadRequestException('المستلم يختلف عن المرسل، اكتب ملاحظة بالسبب');
  }

  private async receiveAtCity(actor: CashActor, id: string, found: { branchId: string; cityId: string }, dto: ReceiveTransferDto) {
    await this.cityBox.assertView(actor, found.cityId);
    await this.cityBox.assertOperator(actor, found.cityId);
    return this.prisma.$transaction(async (tx) => {
      const branch = await this.cash.lockBranchFor(tx, found.branchId);
      const city = await this.cityBox.lockCity(tx, found.cityId);
      const row = await tx.cashRemittance.findUniqueOrThrow({ where: { id } });
      if (row.status !== 'PENDING') throw new ConflictException(row.status === 'CANCELLED' ? 'هذا التحويل مسحوب' : 'تم استلام هذا التحويل مسبقًا');
      const declared = toHalalas(row.amount);
      const received = toHalalas(dto.receivedAmount);
      const note = dto.note || null;
      this.checkReceived(declared, received, note);
      const serial = row.serial ?? legacyTransferCode(row.number);
      // entry() checks the city's month lock; a nothing-received count checks it here.
      if (received > 0) await this.cityBox.entry(tx, actor, { cityId: found.cityId, type: 'TRANSFER_IN', amount: toSar(received), remittanceId: id, reason: note });
      else await assertCityMonthOpen(tx, found.cityId);

      let custodyId: string | null = null;
      if (received < declared) {
        // On the sending branch box's responsible person, else its manager, else whoever sent it; held at that branch on the
        // drawer the cash left from.
        const box = await ensureBranchBox(tx, branch);
        const moved = await tx.cashMovement.findFirst({ where: { remittanceId: id, type: { in: ['CITY_TRANSFER_OUT', 'REMITTANCE_OUT'] } }, select: { sessionId: true } });
        const remitted = await tx.remittedSession.findFirst({ where: { remittanceId: id }, orderBy: { session: { businessDate: 'desc' } }, select: { sessionId: true } });
        const custody = await this.cityBox.shortageCustody(tx, actor, {
          cityId: found.cityId,
          branchId: branch.id,
          sessionId: moved?.sessionId ?? remitted?.sessionId,
          recipientId: box.responsibleId ?? branch.managerId ?? row.createdById,
          purpose: `عجز تحويل ${serial}${note ? ` — ${note}` : ''}`,
          amountHalalas: declared - received,
        });
        custodyId = custody?.id ?? null;
      }
      const uncharged = received < declared && !custodyId;
      await this.markReceived(tx, actor, id, { declared, received, custodyId, via: 'CITY_BOX', note: uncharged ? this.unchargedNote(row.note, declared - received) : undefined });
      const cityBox = await cityBoxOf(tx, found.cityId);
      const names = { branchName: branch.name, cityName: city.name, boxName: cityBox.name };
      await this.notifyReceived(tx, actor, { ...row, serial }, names, declared, received);
      if (uncharged) await this.notifyUncharged(tx, actor, found.cityId, { ...row, serial }, names, declared, received);
      return { success: true, status: received === declared ? 'RECEIVED' : 'DIFFERENCE', difference: toSar(received - declared), custodyId, custodyCharged: received >= declared || !!custodyId };
    }, TX_OPTIONS);
  }

  private async receiveAtBranch(actor: CashActor, id: string, found: { toBranchId: string; cityId: string }, dto: ReceiveTransferDto) {
    await this.cash.assertBranchAccess(actor, found.toBranchId);
    return this.prisma.$transaction(async (tx) => {
      const branch = await this.cash.lockBranchFor(tx, found.toBranchId);
      if (!this.cash.managesBranch(actor, branch)) throw new ForbiddenException('يستلم التمويل أمين صندوق الفرع (مدير الفرع)');
      const city = await this.cityBox.lockCity(tx, found.cityId);
      await assertCityMonthOpen(tx, found.cityId);
      const row = await tx.cashRemittance.findUniqueOrThrow({ where: { id } });
      if (row.status !== 'PENDING') throw new ConflictException(row.status === 'CANCELLED' ? 'هذا التمويل مسحوب' : 'تم استلام هذا التمويل مسبقًا');
      // The cash goes into a drawer, and only an open one of today takes new movements.
      const main = await this.cash.todaysDrawer(tx, branch.id);
      if (!main) throw new ConflictException('افتح صندوق اليوم ليستلم التمويل');
      const declared = toHalalas(row.amount);
      const received = toHalalas(dto.receivedAmount);
      const note = dto.note || null;
      this.checkReceived(declared, received, note);
      const serial = row.serial ?? legacyTransferCode(row.number);
      if (received > 0) await this.cash.fundingMovement(tx, actor, branch.id, toSar(received), id);

      let custodyId: string | null = null;
      if (received < declared) {
        // §9 Q6: on the sending city box's responsible person, else whoever sent it, held at the receiving branch.
        const cityBox = await cityBoxOf(tx, found.cityId);
        const custody = await this.cityBox.shortageCustody(tx, actor, {
          cityId: found.cityId,
          branchId: branch.id,
          sessionId: main.id,
          recipientId: cityBox.responsibleId ?? row.createdById,
          purpose: `عجز تمويل ${serial}${note ? ` — ${note}` : ''}`,
          amountHalalas: declared - received,
        });
        custodyId = custody?.id ?? null;
      }
      const uncharged = received < declared && !custodyId;
      await this.markReceived(tx, actor, id, { declared, received, custodyId, via: 'BRANCH_BOX', sessionId: main.id, note: uncharged ? this.unchargedNote(row.note, declared - received) : undefined });
      const names = { branchName: branch.name, cityName: city.name, boxName: branchBoxName(branch.name) };
      await this.notifyReceived(tx, actor, { ...row, serial }, names, declared, received);
      if (uncharged) await this.notifyUncharged(tx, actor, found.cityId, { ...row, serial }, names, declared, received);
      return { success: true, status: received === declared ? 'RECEIVED' : 'DIFFERENCE', difference: toSar(received - declared), custodyId, custodyCharged: received >= declared || !!custodyId };
    }, TX_OPTIONS);
  }

  /** Marks a still-pending transfer received; a withdrawal or another receipt that got there first wins (409). */
  private async markReceived(tx: Db, actor: CashActor, id: string, input: { declared: number; received: number; custodyId: string | null; via: string; sessionId?: string; note?: string }) {
    const difference = input.received - input.declared;
    const updated = await tx.cashRemittance.updateMany({
      where: { id, status: 'PENDING' },
      data: {
        status: difference === 0 ? 'RECEIVED' : 'DIFFERENCE',
        receivedAmount: toSar(input.received),
        difference: toSar(difference),
        shortageCustodyId: input.custodyId,
        receivedSessionId: input.sessionId ?? undefined,
        confirmedVia: input.via,
        confirmedById: actor.userId,
        confirmedByName: actor.name ?? null,
        confirmedAt: new Date(),
        ...(input.note !== undefined && { note: input.note }),
      },
    });
    if (updated.count === 0) throw new ConflictException('تغيّرت حالة هذا التحويل للتو (سُحب أو استُلم)، حدّث الصفحة');
  }

  /** The transfer's note, saying its shortage was not charged to anyone (no branch box to hold the custody). */
  private unchargedNote(note: string | null, shortage: number) {
    const line = `عجز ${formatSar(toSar(shortage))} لم يُسجَّل عهدة على أحد: لا يوجد صندوق فرع يحملها`;
    return (note ? `${note} — ${line}` : line).slice(0, 1000);
  }

  /** A shortage no custody could hold: the city box's staff and the owner follow it up by hand. */
  private async notifyUncharged(tx: Db, actor: CashActor, cityId: string, row: { serial: string; amount: Prisma.Decimal }, names: { branchName: string; cityName: string; boxName: string }, declared: number, received: number) {
    const values = {
      senderName: actor.name ?? 'موظف',
      ...names,
      remittanceNumber: row.serial,
      amount: formatSar(toSar(declared)),
      receivedAmount: formatSar(toSar(received)),
      differenceAmount: `-${formatSar(toSar(declared - received))}`,
    };
    const staff = (await this.cityBox.staffIds(tx, cityId)).filter((userId) => userId !== actor.userId);
    if (staff.length) await this.notifications.toUsers(tx, 'CITY_TRANSFER_SHORTAGE_UNCHARGED', staff.map((userId) => ({ userId })), values);
    await this.notifications.toStaff(tx, 'CITY_TRANSFER_SHORTAGE_UNCHARGED', ['owner.confirm'], values, { exceptUserId: actor.userId });
  }

  private async notifyReceived(tx: Db, actor: CashActor, row: { serial: string; amount: Prisma.Decimal; createdById: string }, names: { branchName: string; cityName: string; boxName: string }, declared: number, received: number) {
    const values = { senderName: actor.name ?? 'موظف', ...names, remittanceNumber: row.serial, amount: formatSar(toSar(declared)), receivedAmount: formatSar(toSar(received)) };
    if (received === declared) {
      await this.notifications.toUser(tx, 'CITY_TRANSFER_RECEIVED', row.createdById, values);
      return;
    }
    const difference = received - declared;
    const withDifference = { ...values, differenceAmount: `${difference > 0 ? '+' : '-'}${formatSar(toSar(Math.abs(difference)))}` };
    await this.notifications.toUser(tx, 'CITY_TRANSFER_DIFFERENCE', row.createdById, withDifference);
    await this.notifications.toStaff(tx, 'CITY_TRANSFER_DIFFERENCE', ['remittances.match', 'owner.confirm'], withDifference, { exceptUserId: row.createdById });
  }

  // ───────────────────────────── withdrawing and reversing ─────────────────────────────

  /**
   * Withdrawn while still on its way (PENDING), by its sender, the accountant, or the city box's staff turning it back. Its
   * cash goes back where it left: a branch transfer into today's open drawer (or, for closed drawers never moved, they are
   * simply free to remit again), a city transfer back into the city box (TRANSFER_RETURN). Nothing is deleted.
   */
  async cancel(actor: CashActor, id: string, reason: string) {
    const found = await this.prisma.cashRemittance.findUnique({ where: { id }, select: { kind: true, branchId: true, cityId: true, createdById: true } });
    if (!found) throw new NotFoundException('التحويل غير موجود');
    const operator = await this.cityBox.isOperator(actor, found.cityId);
    const mine = found.createdById === actor.userId;
    const accounts = actor.permissions.includes('remittances.match');
    if (!mine && !accounts && !operator) throw new ForbiddenException('يسحب التحويل من أرسله أو المحاسب أو أمين صندوق المدينة');
    if (found.cityId) await this.cityBox.assertView(actor, found.cityId);

    if (found.branchId) {
      const branchId = found.branchId;
      if (!accounts && !operator) await this.cash.assertBranchAccess(actor, branchId);
      return this.prisma.$transaction(async (tx) => {
        await this.cash.lockBranchFor(tx, branchId);
        await assertCityMonthOpen(tx, found.cityId);
        const row = await tx.cashRemittance.findUniqueOrThrow({ where: { id }, select: { status: true, amount: true, createdAt: true } });
        if (row.status !== 'PENDING') throw new ConflictException('لا يُسحب تحويل بعد استلامه أو تأكيده أو رفضه');
        const [movedOut, cityOut, drawerSince] = await Promise.all([
          tx.cashMovement.count({ where: { remittanceId: id, type: 'REMITTANCE_OUT' } }),
          tx.cashMovement.count({ where: { remittanceId: id, type: 'CITY_TRANSFER_OUT' } }),
          tx.cashSession.count({ where: { branchId, kind: 'MAIN', openedAt: { gt: row.createdAt } } }),
        ]);
        if (cityOut) {
          // Sent by amount out of an open drawer: the cash comes back into today's drawer as city cash in.
          const drawer = await this.cash.todaysDrawer(tx, branchId);
          if (!drawer) throw new ConflictException('افتح صندوق اليوم ليعود مبلغ التحويل إليه');
          await this.cash.fundingMovement(tx, actor, branchId, Number(row.amount), id);
        } else if (movedOut || drawerSince) {
          // Once a drawer counted it gone, the cash has to come back through a drawer too.
          const drawer = await this.cash.todaysDrawer(tx, branchId);
          if (!drawer) throw new ConflictException('افتح صندوق اليوم ليعود مبلغ التوريد إليه');
          await this.cash.ledgerMovement(tx, actor, branchId, 'REMITTANCE_RETURN', Number(row.amount), { remittanceId: id }, drawer);
        }
        await tx.remittedSession.deleteMany({ where: { remittanceId: id } });
        // Later transfers by amount may have been linked to drawers this one's amount paid for: unlink and link again below.
        const later = await tx.cashRemittance.findMany({ where: { branchId, id: { not: id }, status: { not: 'CANCELLED' }, reversesId: null, createdAt: { gte: row.createdAt } }, select: { id: true } });
        const laterByAmount = later.length
          ? (await tx.cashMovement.findMany({ where: { remittanceId: { in: later.map((item) => item.id) }, type: 'CITY_TRANSFER_OUT' }, select: { remittanceId: true } })).map((item) => item.remittanceId!)
          : [];
        if (laterByAmount.length) await tx.remittedSession.deleteMany({ where: { remittanceId: { in: laterByAmount } } });
        await this.markCancelled(tx, actor, id, reason);
        await this.cash.coverDrawers(tx, branchId);
        if ((await this.cash.transferCredit(tx, branchId)) < 0) throw new ConflictException('بعد هذا التحويل وُرّدت صناديق الفرع المقفلة على حسابه؛ اسحب ذلك التوريد اللاحق أولًا');
        return { success: true };
      }, TX_OPTIONS);
    }

    if (!found.cityId) throw new ConflictException('هذا التحويل بلا مدينة');
    const cityId = found.cityId;
    return this.prisma.$transaction(async (tx) => {
      await this.cityBox.lockCity(tx, cityId);
      const row = await tx.cashRemittance.findUniqueOrThrow({ where: { id }, select: { status: true, amount: true } });
      if (row.status !== 'PENDING') throw new ConflictException('لا يُسحب تحويل بعد استلامه أو تأكيده أو رفضه');
      await this.cityBox.entry(tx, actor, { cityId, type: 'TRANSFER_RETURN', amount: Number(row.amount), remittanceId: id, reason });
      await this.markCancelled(tx, actor, id, reason);
      return { success: true };
    }, TX_OPTIONS);
  }

  /** Withdraws a transfer only while still PENDING: an owner's or accountant's decision that got there first wins (409). */
  private async markCancelled(tx: Db, actor: CashActor, id: string, reason: string) {
    const updated = await tx.cashRemittance.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'CANCELLED', cancelledByName: actor.name ?? null, cancelReason: reason } });
    if (updated.count === 0) throw new ConflictException('لا يُسحب تحويل بعد استلامه أو تأكيده أو رفضه');
  }

  /**
   * «قيد عكسي» on a received transfer (cash.reverse): the original stays as it is, shown «معكوس», and the opposite transfer
   * is created with its reason and then received as usual. A branch transfer is answered by a city funding back to that
   * branch; a funding by a transfer out of the branch's open box back to the city; a transfer to the owner or the bank by an
   * owner adjustment back into the city box (owner.confirm).
   */
  async reverse(actor: CashActor, id: string, dto: ReverseTransferDto) {
    const original = await this.prisma.cashRemittance.findUnique({
      where: { id },
      select: { id: true, kind: true, status: true, amount: true, receivedAmount: true, cityId: true, branchId: true, toBranchId: true, reversals: { select: { amount: true, status: true } } },
    });
    if (!original) throw new NotFoundException('التحويل غير موجود');
    if (!original.cityId) throw new ConflictException('لا يُعكس تحويل قديم بلا مدينة من هنا');
    await this.cityBox.assertView(actor, original.cityId);
    if (!['RECEIVED', 'DIFFERENCE', 'MATCHED'].includes(original.status)) throw new ConflictException('يُعكس التحويل بعد استلامه فقط؛ قبل الاستلام اسحبه');
    const cityId = original.cityId;
    const idempotencyKey = dto.idempotencyKey ? `${actor.userId}:${dto.idempotencyKey}` : null;
    if (idempotencyKey && (original.kind === 'BRANCH_TO_CITY' || original.kind === 'CITY_TO_BRANCH')) {
      const repeated = await this.prisma.cashRemittance.findUnique({ where: { idempotencyKey }, select: { id: true } });
      if (repeated) return this.shapeById(actor, repeated.id);
    }
    const create = (run: () => Promise<string>) => (idempotencyKey ? this.withIdempotency(idempotencyKey, run) : run());

    if (original.kind === 'BRANCH_TO_CITY') {
      const newId = await create(() =>
        this.prisma.$transaction(async (tx) => {
          // Branch then City, and what is left to reverse is read again under them so two reversals cannot both pass.
          const branch = await this.cash.lockBranchFor(tx, original.branchId!);
          await this.cityBox.lockCity(tx, cityId);
          if (branch.cityId !== cityId) throw new ConflictException('انتقل الفرع إلى مدينة أخرى، فلا يُعكس هذا التحويل');
          await this.assertReversible(tx, id, dto.amount);
          return this.fundBranch(tx, actor, branch, { amount: dto.amount, reversesId: id, reason: dto.reason, idempotencyKey });
        }, TX_OPTIONS),
      );
      return this.shapeById(actor, newId);
    }
    if (original.kind === 'CITY_TO_BRANCH') {
      await this.cash.assertBranchAccess(actor, original.toBranchId!).catch(async (err) => {
        if (!(await this.cityBox.isOperator(actor, cityId))) throw err;
      });
      const newId = await create(() =>
        this.prisma.$transaction(async (tx) => {
          const branch = await this.cash.lockBranchFor(tx, original.toBranchId!);
          await this.cityBox.lockCity(tx, cityId);
          if (branch.cityId !== cityId) throw new ConflictException('انتقل الفرع إلى مدينة أخرى، فلا يُعكس هذا التمويل');
          await this.assertReversible(tx, id, dto.amount);
          const drawer = await this.cash.todaysDrawer(tx, branch.id);
          if (!drawer) throw new ConflictException(`افتح صندوق ${branch.name} اليوم ليخرج منه القيد العكسي`);
          return (await this.amountTransfer(tx, actor, branch, { method: 'CASH_HANDOVER', amount: dto.amount, reversesId: id, reason: dto.reason, idempotencyKey })).id;
        }, TX_OPTIONS),
      );
      return this.shapeById(actor, newId);
    }
    if (original.kind === 'CITY_TO_OWNER' || original.kind === 'CITY_TO_BANK') {
      if (!actor.permissions.includes('owner.confirm')) throw new ForbiddenException('يعكس توريد المالك المالكُ نفسه');
      const result = await this.prisma.$transaction(async (tx) => {
        await this.cityBox.lockCity(tx, cityId);
        // An adjustment has no idempotency column: the same owner sending the same amount and reason again within two
        // minutes is the double submit, answered with the first one.
        if (idempotencyKey) {
          const same = await tx.cityBoxEntry.findFirst({
            where: { remittanceId: id, type: 'ADJUSTMENT_IN', createdById: actor.userId, amount: dto.amount, reason: dto.reason, createdAt: { gte: new Date(Date.now() - 2 * 60_000) } },
            orderBy: { number: 'desc' },
          });
          if (same) return { entry: same, balanceAfter: toSar(await this.cityBox.balance(tx, cityId)) };
        }
        await this.assertReversible(tx, id, dto.amount);
        return this.cityBox.entry(tx, actor, { cityId, type: 'ADJUSTMENT_IN', amount: dto.amount, remittanceId: id, reason: dto.reason });
      }, TX_OPTIONS);
      return { adjustment: { id: result.entry.id, number: result.entry.number, amount: Number(result.entry.amount), balanceAfter: result.balanceAfter }, transfer: await this.shapeById(actor, id) };
    }
    throw new ConflictException('توريد الفرع للمالك أو البنك يُصحَّح من صفحة التوريدات');
  }

  /**
   * Refuses a reversal above what is left of the transfer: received (else declared) less its live reversing transfers and
   * owner adjustments. Read inside the caller's transaction, under its Branch/City locks.
   */
  private async assertReversible(tx: Db, id: string, amount: number) {
    const row = await tx.cashRemittance.findUniqueOrThrow({ where: { id }, select: { status: true, amount: true, receivedAmount: true, reversals: { select: { amount: true, status: true } } } });
    if (!['RECEIVED', 'DIFFERENCE', 'MATCHED'].includes(row.status)) throw new ConflictException('يُعكس التحويل بعد استلامه فقط؛ قبل الاستلام اسحبه');
    const adjusted = await tx.cityBoxEntry.aggregate({ where: { remittanceId: id, type: 'ADJUSTMENT_IN' }, _sum: { amount: true } });
    const done = row.reversals.filter((item) => item.status !== 'CANCELLED').reduce((sum, item) => sum + toHalalas(item.amount), 0) + toHalalas(adjusted._sum.amount ?? 0);
    const left = toHalalas(row.receivedAmount ?? row.amount) - done;
    if (toHalalas(amount) > left) throw new ConflictException(`أقصى ما يُعكس من هذا التحويل ${formatSar(toSar(Math.max(0, left)))}`);
  }
}
