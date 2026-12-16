import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { CityBoxEntryType, Prisma } from '@prisma/client';
import { formatSar, NotificationsService } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { assertCity } from '../../common/utils/city-scope.util';
import { riyadhDate, riyadhDaysRange, riyadhMonthRange } from '../../common/utils/time.util';
import { toHalalas, toSar } from '../bookings/bookings.service';
import { assertCityMonthOpen } from '../closings/period-lock';
import { dueToOwnerSoFar } from '../intercity/city-closing-figures';
import { CashBoxesService } from './cash-boxes.service';
import { actorCityAccess, branchBoxName, capFigures, cityBoxBalance, cityBoxOf } from './cash-box.util';
import { CashActor } from './cash.service';
import { CityBoxCountDto, CityBoxEntriesQuery } from './cash-transfers.dto';
import { legacyTransferCode } from './transfer-serial.util';

type Db = Prisma.TransactionClient;

const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };
const MIN_REASON_LENGTH = 3;

/** Entry types that put cash into the city box; every other type takes it out. */
const IN_TYPES = new Set<CityBoxEntryType>(['TRANSFER_IN', 'TRANSFER_RETURN', 'EXPENSE_REVERSAL', 'COUNT_SURPLUS', 'ADJUSTMENT_IN']);

/** «الحركة» as the city box ledger shows it. */
export const CITY_ENTRY_LABELS: Record<CityBoxEntryType, string> = {
  TRANSFER_IN: 'توريد فرع',
  TRANSFER_OUT: 'تحويل صادر',
  TRANSFER_RETURN: 'إرجاع تحويل مسحوب',
  EXPENSE_PAYMENT: 'مصروف مدينة',
  EXPENSE_REVERSAL: 'عكس مصروف بقيد',
  COUNT_SHORTAGE: 'عجز جرد',
  COUNT_SURPLUS: 'زيادة جرد',
  ADJUSTMENT_IN: 'قيد تسوية وارد',
  ADJUSTMENT_OUT: 'قيد تسوية صادر',
};

/** The input of one city box ledger line (CityBoxService.entry). Amounts in riyals, always positive. */
export interface CityBoxEntryInput {
  cityId: string;
  type: CityBoxEntryType;
  amount: number;
  remittanceId?: string | null;
  generalExpenseId?: string | null;
  countId?: string | null;
  reversesId?: string | null;
  reason?: string | null;
}

/** «صندوق المدينة»: the city box ledger (CityBoxEntry), its balance and its counts. */
@Injectable()
export class CityBoxService {
  constructor(
    private prisma: PrismaService,
    private boxes: CashBoxesService,
    private notifications: NotificationsService,
  ) {}

  // ───────────────────────────── locks and access ─────────────────────────────

  /** Every write to a city box's money takes this first (after any branch lock), so balance checks cannot race. */
  async lockCity(tx: Db, cityId: string) {
    await tx.$queryRaw`SELECT "id" FROM "City" WHERE "id" = ${cityId} FOR UPDATE`;
    const city = await tx.city.findUnique({ where: { id: cityId } });
    if (!city) throw new NotFoundException('المدينة غير موجودة');
    return city;
  }

  /** Refuses a city outside the caller's cities. */
  async assertView(actor: CashActor, cityId: string, db: Db = this.prisma) {
    assertCity(await actorCityAccess(db, actor), cityId);
  }

  /**
   * Whether this person runs the city box: one of its managers or treasurers (CityStaff), or the owner and the head office
   * (admin or cities.all), who may run any city box until its staff are set.
   */
  async isOperator(actor: CashActor, cityId: string | null | undefined, db: Db = this.prisma) {
    if (!cityId || !actor.permissions.includes('city_box.operate')) return false;
    const limit = await actorCityAccess(db, actor);
    if (limit.all) return true;
    return (await db.cityStaff.count({ where: { cityId, userId: actor.userId } })) > 0;
  }

  async assertOperator(actor: CashActor, cityId: string, db: Db = this.prisma) {
    if (!(await this.isOperator(actor, cityId, db))) throw new ForbiddenException('يشغّل صندوق المدينة مديروها وأمناء صندوقها');
  }

  /** The people told about the city box's money: its staff, else (none set yet) whoever confirms for the owner. */
  async staffIds(db: Db, cityId: string) {
    return (await db.cityStaff.findMany({ where: { cityId }, select: { userId: true } })).map((row) => row.userId);
  }

  // ───────────────────────────── the ledger ─────────────────────────────

  /** The city box's balance, in halalas. */
  async balance(db: Db, cityId: string) {
    return cityBoxBalance(db, (await cityBoxOf(db, cityId)).id);
  }

  /**
   * Writes one line of the city box ledger inside the caller's transaction, under the City lock: cash in (+) or out (−) by
   * its type. Cash out cannot exceed the balance. Lines are never changed or deleted; a correction is another line.
   * For WP4: city-box expenses write EXPENSE_PAYMENT with generalExpenseId, and their voiding EXPENSE_REVERSAL.
   */
  async entry(tx: Db, actor: CashActor, input: CityBoxEntryInput) {
    await this.lockCity(tx, input.cityId);
    // Nothing lands in a month the owner already approved in the city's closing.
    await assertCityMonthOpen(tx, input.cityId);
    const box = await cityBoxOf(tx, input.cityId);
    const amount = toHalalas(input.amount);
    if (amount <= 0) throw new BadRequestException('المبلغ يجب أن يكون أكبر من صفر');
    const sign = IN_TYPES.has(input.type) ? 1 : -1;
    const before = await cityBoxBalance(tx, box.id);
    if (sign < 0 && amount > before) throw new ConflictException(`المبلغ أكبر من رصيد ${box.name} (${formatSar(toSar(before))})`);
    const entry = await tx.cityBoxEntry.create({
      data: {
        boxId: box.id,
        cityId: input.cityId,
        type: input.type,
        amount: toSar(amount),
        delta: toSar(sign * amount),
        remittanceId: input.remittanceId ?? null,
        generalExpenseId: input.generalExpenseId ?? null,
        countId: input.countId ?? null,
        reversesId: input.reversesId ?? null,
        reason: input.reason ?? null,
        createdById: actor.userId,
        createdByName: actor.name ?? null,
      },
    });
    const after = before + sign * amount;
    const cap = box.cashCap === null ? null : toHalalas(box.cashCap);
    if (cap !== null && before <= cap && after > cap) {
      const city = await tx.city.findUniqueOrThrow({ where: { id: input.cityId }, select: { name: true } });
      const staff = (await this.staffIds(tx, input.cityId)).filter((id) => id !== actor.userId);
      await this.notifications.toUsers(tx, 'BOX_OVER_CAP', staff.map((userId) => ({ userId })), { boxName: box.name, cityName: city.name, amount: formatSar(toSar(after)), capAmount: formatSar(toSar(cap)) });
    }
    return { entry, box, balanceBefore: toSar(before), balanceAfter: toSar(after) };
  }

  // ───────────────────────────── the page ─────────────────────────────

  /**
   * «صندوق <city>»: balance and cap, branch transfers waiting to be counted, what the box sent that is still on its way,
   * this month's city expenses, and a card per branch box.
   */
  async overview(actor: CashActor, cityId: string) {
    await this.assertView(actor, cityId);
    const city = await this.prisma.city.findUnique({
      where: { id: cityId },
      include: {
        staff: { select: { role: true, user: { select: { id: true, name: true } } }, orderBy: { assignedAt: 'asc' } },
        branches: { select: { id: true, name: true, code: true, cityId: true, managerId: true, isActive: true }, orderBy: [{ isActive: 'desc' }, { name: 'asc' }] },
      },
    });
    if (!city) throw new NotFoundException('المدينة غير موجودة');
    const box = await cityBoxOf(this.prisma, cityId);
    const balance = await cityBoxBalance(this.prisma, box.id);
    const month = riyadhDate(new Date()).slice(0, 7);
    const range = riyadhMonthRange(month);
    const [incoming, outgoing, expenses, pendingExpenses] = await Promise.all([
      this.prisma.cashRemittance.findMany({ where: { cityId, kind: 'BRANCH_TO_CITY', status: 'PENDING' }, include: { branch: { select: { name: true } } }, orderBy: { createdAt: 'asc' } }),
      this.prisma.cashRemittance.findMany({ where: { cityId, kind: { in: ['CITY_TO_BRANCH', 'CITY_TO_OWNER', 'CITY_TO_BANK'] }, status: 'PENDING' }, orderBy: { createdAt: 'asc' } }),
      this.prisma.generalExpense.aggregate({ where: { boxId: box.id, voidedAt: null, status: 'APPROVED', spentOn: range }, _count: true, _sum: { amount: true } }),
      this.prisma.generalExpense.count({ where: { boxId: box.id, voidedAt: null, status: 'PENDING_APPROVAL' } }),
    ]);
    const toBranches = await this.prisma.branch.findMany({ where: { id: { in: outgoing.map((row) => row.toBranchId).filter((id): id is string => !!id) } }, select: { id: true, name: true } });
    const branches = [];
    for (const branch of city.branches) branches.push(await this.boxes.branchCard(branch));
    return {
      city: { id: city.id, name: city.name, code: city.code, kind: city.kind, status: city.status },
      staff: city.staff.map((row) => ({ userId: row.user.id, name: row.user.name, role: row.role })),
      canOperate: await this.isOperator(actor, cityId),
      box: { id: box.id, name: box.name, status: box.status, responsibleId: box.responsibleId, spendLimit: box.spendLimit === null ? null : Number(box.spendLimit), balance: toSar(balance), ...capFigures(balance, box.cashCap) },
      /** «توريدات الفروع بانتظار الاستلام»: not in the balance until counted and received. */
      pendingIncoming: {
        count: incoming.length,
        amount: toSar(incoming.reduce((sum, row) => sum + toHalalas(row.amount), 0)),
        items: incoming.map((row) => ({
          id: row.id,
          serial: row.serial ?? legacyTransferCode(row.number),
          branchId: row.branchId,
          branchName: row.branch?.name ?? null,
          fromName: row.branch ? branchBoxName(row.branch.name) : null,
          method: row.method,
          amount: Number(row.amount),
          note: row.note,
          createdById: row.createdById,
          createdByName: row.createdByName,
          createdAt: row.createdAt,
          /** The receiver may not be its sender. */
          canReceive: row.createdById !== actor.userId || actor.permissions.includes('cash.self_receive'),
        })),
      },
      /** What the box sent (fundings, to the owner or the bank) still waiting for the other side. */
      pendingOutgoing: outgoing.map((row) => ({
        id: row.id,
        serial: row.serial ?? legacyTransferCode(row.number),
        kind: row.kind,
        method: row.method,
        toBranchId: row.toBranchId,
        toName: row.kind === 'CITY_TO_BRANCH' ? branchBoxName(toBranches.find((branch) => branch.id === row.toBranchId)?.name ?? '') : row.kind === 'CITY_TO_BANK' ? 'الحساب البنكي' : 'المالك',
        amount: Number(row.amount),
        note: row.note,
        createdByName: row.createdByName,
        createdAt: row.createdAt,
      })),
      /** «مصاريف المدينة — <month>»: approved ones counted in the sum, and those waiting for the owner. */
      expenses: { month, count: expenses._count, amount: Number(expenses._sum.amount ?? 0), pendingApproval: pendingExpenses },
      /** «مستحق للمالك حتى الآن»: the approved closing's figure, else the month's live preview. */
      dueToOwner: await dueToOwnerSoFar(this.prisma, cityId),
      branches,
    };
  }

  /**
   * «سجل حركة صندوق <city>», newest first, each line with the box's balance right after it. Nothing is ever deleted; a
   * correction is a reversing line that names its reason.
   */
  async entries(actor: CashActor, cityId: string, query: CityBoxEntriesQuery) {
    await this.assertView(actor, cityId);
    const box = await cityBoxOf(this.prisma, cityId);
    const page = query.page ?? 1;
    const limit = query.limit ?? 30;
    const days = query.from || query.to ? riyadhDaysRange(query.from ?? '2000-01-01', query.to ?? riyadhDate(new Date())) : null;
    const where: Prisma.CityBoxEntryWhereInput = { boxId: box.id, ...(days && { createdAt: days }) };
    const [rows, total] = await Promise.all([
      this.prisma.cityBoxEntry.findMany({ where, orderBy: { number: 'desc' }, skip: (page - 1) * limit, take: limit }),
      this.prisma.cityBoxEntry.count({ where }),
    ]);
    const remittances = await this.prisma.cashRemittance.findMany({
      where: { id: { in: rows.map((row) => row.remittanceId).filter((id): id is string => !!id) } },
      select: { id: true, number: true, serial: true, kind: true, method: true, amount: true, receivedAmount: true, difference: true, note: true, branch: { select: { name: true } }, toBranchId: true },
    });
    const [toBranches, expenses, counts] = await Promise.all([
      this.prisma.branch.findMany({ where: { id: { in: remittances.map((row) => row.toBranchId).filter((id): id is string => !!id) } }, select: { id: true, name: true } }),
      this.prisma.generalExpense.findMany({
        where: { id: { in: rows.map((row) => row.generalExpenseId).filter((id): id is string => !!id) } },
        select: { id: true, number: true, serial: true, description: true, supplierName: true, notes: true, item: { select: { name: true } } },
      }),
      this.prisma.cityBoxCount.findMany({ where: { id: { in: rows.map((row) => row.countId).filter((id): id is string => !!id) } }, select: { id: true, number: true, note: true } }),
    ]);
    // The balance right after the newest line of the page; each older line's is the next one's less its own movement.
    let after = rows.length ? toHalalas((await this.prisma.cityBoxEntry.aggregate({ where: { boxId: box.id, number: { lte: rows[0].number } }, _sum: { delta: true } }))._sum.delta ?? 0) : 0;
    const items = rows.map((row) => {
      const remittance = row.remittanceId ? remittances.find((item) => item.id === row.remittanceId) : undefined;
      const expense = row.generalExpenseId ? expenses.find((item) => item.id === row.generalExpenseId) : undefined;
      const count = row.countId ? counts.find((item) => item.id === row.countId) : undefined;
      let label = CITY_ENTRY_LABELS[row.type];
      let counterpart = '';
      let description = row.reason ?? '';
      let serial: string | null = null;
      if (remittance) {
        serial = remittance.serial ?? legacyTransferCode(remittance.number);
        const target =
          remittance.kind === 'CITY_TO_BRANCH'
            ? branchBoxName(toBranches.find((branch) => branch.id === remittance.toBranchId)?.name ?? '')
            : remittance.kind === 'CITY_TO_BANK'
              ? 'الحساب البنكي'
              : remittance.kind === 'CITY_TO_OWNER'
                ? 'المالك'
                : remittance.branch
                  ? branchBoxName(remittance.branch.name)
                  : '';
        counterpart = target;
        if (row.type === 'TRANSFER_OUT') label = remittance.kind === 'CITY_TO_BRANCH' ? 'تمويل فرع' : remittance.kind === 'CITY_TO_BANK' ? 'إيداع بنكي' : 'توريد للمالك';
        if (row.type === 'TRANSFER_IN') {
          const difference = toHalalas(remittance.difference ?? 0);
          description ||= difference === 0 ? 'استُلم كاملًا' : `استُلم بفرق ${difference > 0 ? '+' : '-'}${formatSar(toSar(Math.abs(difference)))}${difference < 0 ? ' على المسؤول' : ''}`;
        }
        description ||= remittance.note ?? '';
      } else if (expense) {
        serial = expense.serial ?? `EX-${String(expense.number).padStart(4, '0')}`;
        counterpart = expense.item?.name ?? expense.supplierName ?? 'مصروف';
        description ||= [expense.description, expense.notes].filter(Boolean).join(' — ');
      } else if (count) {
        serial = `CNT-${String(count.number).padStart(4, '0')}`;
        counterpart = 'جرد الصندوق';
        description ||= count.note ?? '';
      } else if (row.type === 'ADJUSTMENT_IN' || row.type === 'ADJUSTMENT_OUT') {
        counterpart = 'المالك';
      }
      const balance = after;
      after -= toHalalas(row.delta);
      return {
        id: row.id,
        number: row.number,
        createdAt: row.createdAt,
        type: row.type,
        label,
        serial,
        counterpart,
        description,
        amount: Number(row.amount),
        delta: Number(row.delta),
        balance: toSar(balance),
        createdByName: row.createdByName,
        remittanceId: row.remittanceId,
        generalExpenseId: row.generalExpenseId,
        countId: row.countId,
        reversesId: row.reversesId,
      };
    });
    return { box: { id: box.id, name: box.name }, page, limit, total, items };
  }

  // ───────────────────────────── counts ─────────────────────────────

  /**
   * «جرد/إقفال الصندوق»: the counted cash against the ledger. A difference needs its reason and becomes a ledger line; a
   * shortage is also a custody on the box's responsible person (else the counter), held at the city's first branch.
   */
  async count(actor: CashActor, cityId: string, dto: CityBoxCountDto) {
    await this.assertView(actor, cityId);
    await this.assertOperator(actor, cityId);
    return this.prisma.$transaction(async (tx) => {
      const city = await this.lockCity(tx, cityId);
      await assertCityMonthOpen(tx, cityId);
      const box = await cityBoxOf(tx, cityId);
      const expected = await cityBoxBalance(tx, box.id);
      if (dto.expected !== undefined && toHalalas(dto.expected) !== expected) {
        throw new ConflictException(`تغيرت حركة الصندوق أثناء الجرد، والرصيد المتوقع الآن ${formatSar(toSar(expected))}. أعد العدّ`);
      }
      const counted = toHalalas(dto.counted);
      const difference = counted - expected;
      const note = dto.note || null;
      if (difference !== 0 && (note?.length ?? 0) < MIN_REASON_LENGTH) throw new BadRequestException('يوجد فرق بين النقد المعدود والمتوقع، اكتب سببه');

      let custodyId: string | null = null;
      if (difference < 0) {
        const recipientId = box.responsibleId ?? actor.userId;
        const custody = await this.shortageCustody(tx, actor, {
          cityId,
          recipientId,
          purpose: `عجز جرد ${box.name} ${riyadhDate(new Date())}`,
          amountHalalas: -difference,
        });
        custodyId = custody?.id ?? null;
      }
      const row = await tx.cityBoxCount.create({
        data: { boxId: box.id, cityId, expected: toSar(expected), counted: toSar(counted), difference: toSar(difference), note, custodyId, countedById: actor.userId, countedByName: actor.name ?? null },
      });
      if (difference !== 0) await this.entry(tx, actor, { cityId, type: difference < 0 ? 'COUNT_SHORTAGE' : 'COUNT_SURPLUS', amount: toSar(Math.abs(difference)), countId: row.id, reason: note });
      return { ...countView(row), cityName: city.name, custodyCharged: difference >= 0 || !!custodyId };
    }, TX_OPTIONS);
  }

  async counts(actor: CashActor, cityId: string, page = 1, limit = 30) {
    await this.assertView(actor, cityId);
    const box = await cityBoxOf(this.prisma, cityId);
    const [rows, total] = await Promise.all([
      this.prisma.cityBoxCount.findMany({ where: { boxId: box.id }, orderBy: { number: 'desc' }, skip: (page - 1) * limit, take: limit }),
      this.prisma.cityBoxCount.count({ where: { boxId: box.id } }),
    ]);
    const custodies = await this.prisma.custody.findMany({ where: { id: { in: rows.map((row) => row.custodyId).filter((id): id is string => !!id) } }, select: { id: true, number: true, status: true, recipientName: true } });
    return {
      page,
      limit,
      total,
      items: rows.map((row) => {
        const custody = custodies.find((item) => item.id === row.custodyId);
        return { ...countView(row), custody: custody ? { code: `CU-${String(custody.number).padStart(3, '0')}`, status: custody.status, recipientName: custody.recipientName } : null };
      }),
    };
  }

  /**
   * A shortage of city money charged as an open custody (§9 Q6). A custody lives in a branch drawer, so it is held at the
   * given branch (the receiving one), else the city's first branch by name, on that branch's latest main box. Null when the
   * city has no branch box yet to hold it.
   */
  async shortageCustody(tx: Db, actor: CashActor, input: { cityId: string; recipientId: string; purpose: string; amountHalalas: number; branchId?: string; sessionId?: string }) {
    const branch = input.branchId
      ? await tx.branch.findUnique({ where: { id: input.branchId }, select: { id: true } })
      : await tx.branch.findFirst({ where: { cityId: input.cityId }, orderBy: { name: 'asc' }, select: { id: true } });
    if (!branch) return null;
    const sessionId = input.sessionId ?? (await tx.cashSession.findFirst({ where: { branchId: branch.id, kind: 'MAIN' }, orderBy: { openedAt: 'desc' }, select: { id: true } }))?.id;
    if (!sessionId) return null;
    const recipient = await tx.user.findUnique({ where: { id: input.recipientId }, select: { id: true, name: true, rank: { select: { job: { select: { name: true } } } } } });
    if (!recipient) return null;
    return tx.custody.create({
      data: {
        branchId: branch.id,
        issuedSessionId: sessionId,
        recipientId: recipient.id,
        recipientName: recipient.name,
        recipientJob: recipient.rank?.job.name ?? null,
        purpose: input.purpose.slice(0, 200),
        amount: toSar(input.amountHalalas),
        issuedById: actor.userId,
        issuedByName: actor.name ?? null,
      },
    });
  }
}

const countView = (row: { id: string; number: number; expected: Prisma.Decimal; counted: Prisma.Decimal; difference: Prisma.Decimal; note: string | null; custodyId: string | null; countedByName: string | null; createdAt: Date }) => ({
  id: row.id,
  number: row.number,
  code: `CNT-${String(row.number).padStart(4, '0')}`,
  expected: Number(row.expected),
  counted: Number(row.counted),
  difference: Number(row.difference),
  note: row.note,
  custodyId: row.custodyId,
  countedByName: row.countedByName,
  createdAt: row.createdAt,
});
