import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CashTransferKind, Prisma, RemittanceMethod, RemittanceStatus } from '@prisma/client';
import * as crypto from 'crypto';
import { formatSar, NotificationsService } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { RedisService } from '../../common/services/redis.service';
import { WhatsAppService } from '../../common/services/whatsapp.service';
import { halalas } from '../../common/utils/payment.util';
import { riyadhDate, riyadhMonthRange } from '../../common/utils/time.util';
import { toHalalas, toSar } from '../bookings/bookings.service';
import { CashActor, CashService, readInvoiceFiles, UploadedInvoice } from '../cash/cash.service';
import { cityBoxBalance, cityBoxOf } from '../cash/cash-box.util';
import { CashTransfersService } from '../cash/cash-transfers.service';
import { CityBoxService } from '../cash/city-box.service';
import { CreateRemittanceDto, RemittancesQuery } from './settlement.dto';

const PAGE_SIZE = 30;
const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };
const CODE_TTL_SECONDS = 10 * 60;
const CODE_MAX_ATTEMPTS = 5;
const sar = (value: number) => Math.round(value) / 100;

export const remittanceCode = (number: number) => `TR-${String(number).padStart(4, '0')}`;
export const REMITTANCE_METHOD_LABELS: Record<RemittanceMethod, string> = { BANK_DEPOSIT: 'إيداع بنكي', CASH_HANDOVER: 'تسليم نقدي للمالك' };
export const REMITTANCE_STATUS_LABELS: Record<RemittanceStatus, string> = {
  PENDING: 'بانتظار التأكيد',
  RECEIVED: 'مستلَم',
  MATCHED: 'مطابق للبنك',
  DIFFERENCE: 'فرق',
  REJECTED: 'لم يُستلم',
  CANCELLED: 'مسحوب',
};
/** From where to where a transfer moves cash (التحويلات). */
export const TRANSFER_KIND_LABELS: Record<CashTransferKind, string> = {
  BRANCH_TO_OWNER: 'من الفرع إلى المالك',
  BRANCH_TO_CITY: 'من الفرع إلى صندوق المدينة',
  BRANCH_TO_BANK: 'من الفرع إلى البنك',
  CITY_TO_OWNER: 'من صندوق المدينة إلى المالك',
  CITY_TO_BANK: 'من صندوق المدينة إلى البنك',
  CITY_TO_BRANCH: 'تمويل من صندوق المدينة إلى الفرع',
};

/** Statuses whose money left the drawers: everything but a withdrawn remittance. */
const LIVE: RemittanceStatus[] = ['PENDING', 'RECEIVED', 'MATCHED', 'DIFFERENCE', 'REJECTED'];
/** Statuses where the owner or the bank has the money in hand. */
const CONFIRMED: RemittanceStatus[] = ['RECEIVED', 'MATCHED', 'DIFFERENCE'];
/** Transfers that end with the owner or the bank: the owner confirms the cash ones, the accountant matches the deposits. */
const TO_OWNER_KINDS: CashTransferKind[] = ['BRANCH_TO_OWNER', 'CITY_TO_OWNER', 'BRANCH_TO_BANK', 'CITY_TO_BANK'];
/** Transfers between a branch and its city box (counted and received by the other side). */
const CITY_KINDS: CashTransferKind[] = ['BRANCH_TO_CITY', 'CITY_TO_BRANCH'];
/** The owner confirms or refuses these from his page (older branch remittances still waiting, and the city boxes' cash). */
const OWNER_CONFIRMS: CashTransferKind[] = ['BRANCH_TO_OWNER', 'CITY_TO_OWNER'];
const NOT_OWNERS = 'يؤكد المالك التوريدات إليه فقط؛ تحويلات الفروع تُستلم في صندوق المدينة والإيداعات تُطابَق مع البنك';

const ROW_SELECT = {
  id: true,
  number: true,
  branchId: true,
  branch: { select: { name: true } },
  kind: true,
  serial: true,
  cityId: true,
  method: true,
  amount: true,
  fromDate: true,
  toDate: true,
  status: true,
  receivedAmount: true,
  difference: true,
  note: true,
  createdById: true,
  createdByName: true,
  createdAt: true,
  confirmedVia: true,
  confirmedByName: true,
  confirmedAt: true,
  rejectReason: true,
  justification: true,
  justifiedByName: true,
  justifiedAt: true,
  cancelledByName: true,
  cancelReason: true,
  attachments: { select: { id: true, fileName: true, mimeType: true, size: true }, orderBy: { createdAt: 'asc' as const } },
  _count: { select: { sessions: true } },
} satisfies Prisma.CashRemittanceSelect;

type Row = Prisma.CashRemittanceGetPayload<{ select: typeof ROW_SELECT }>;

const shape = (row: Row) => ({
  id: row.id,
  number: row.number,
  code: row.serial ?? remittanceCode(row.number),
  kind: row.kind,
  kindLabel: TRANSFER_KIND_LABELS[row.kind],
  cityId: row.cityId,
  branchId: row.branchId,
  branchName: row.branch?.name ?? 'صندوق المدينة',
  method: row.method,
  methodLabel: row.kind === 'BRANCH_TO_CITY' && row.method === 'CASH_HANDOVER' ? 'تسليم نقدي لصندوق المدينة' : REMITTANCE_METHOD_LABELS[row.method],
  amount: Number(row.amount),
  fromDate: row.fromDate.toISOString().slice(0, 10),
  toDate: row.toDate.toISOString().slice(0, 10),
  sessions: row._count.sessions,
  status: row.status,
  statusLabel: REMITTANCE_STATUS_LABELS[row.status],
  receivedAmount: row.receivedAmount === null ? null : Number(row.receivedAmount),
  difference: row.difference === null ? null : Number(row.difference),
  /** A difference or a refusal nobody has explained yet: it stays on whoever made the remittance. */
  unexplained: (row.status === 'DIFFERENCE' || row.status === 'REJECTED') && !row.justifiedAt,
  note: row.note,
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
});

/**
 * Cash taken out of a branch's closed drawers for the owner or the bank (التوريد). Only closed drawers are remitted, each
 * once; the money counts as received only after the owner confirms it from his phone or the bank statement shows it, and a
 * gap between declared and received stays on whoever made the remittance until someone explains it.
 */
@Injectable()
export class RemittancesService {
  constructor(
    private prisma: PrismaService,
    private cash: CashService,
    private notifications: NotificationsService,
    private redis: RedisService,
    private whatsapp: WhatsAppService,
    private config: ConfigService,
    private transfers: CashTransfersService,
    private cityBox: CityBoxService,
  ) {}

  // ───────────────────────────── reading ─────────────────────────────

  /**
   * The branches whose remittances the caller may see: the owner, the accounts and those over every branch or a city box see
   * their cities' (every city with cities.all), otherwise their own branch. null: every branch.
   */
  private async visibleBranchIds(actor: CashActor): Promise<string[] | null> {
    return (await this.transfers.scope(actor)).branchIds;
  }

  async list(actor: CashActor, query: RemittancesQuery) {
    const scope = await this.transfers.scope(actor);
    if (query.branchId && scope.branchIds && !scope.branchIds.includes(query.branchId)) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
    const where: Prisma.CashRemittanceWhereInput = {
      AND: [scope.where, { ...(query.branchId && { OR: [{ branchId: query.branchId }, { toBranchId: query.branchId }] }), ...(query.status && { status: query.status }) }],
    };
    const page = query.page ?? 1;
    const [rows, total] = await Promise.all([
      this.prisma.cashRemittance.findMany({ where, orderBy: { number: 'desc' }, skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE, select: ROW_SELECT }),
      this.prisma.cashRemittance.count({ where }),
    ]);
    return { page, pageSize: PAGE_SIZE, total, items: rows.map(shape) };
  }

  async get(actor: CashActor, id: string) {
    const row = await this.prisma.cashRemittance.findUnique({ where: { id }, select: { ...ROW_SELECT, sessions: { select: { amount: true, session: { select: { businessDate: true } } } } } });
    if (!row) throw new NotFoundException('التوريد غير موجود');
    await this.assertVisible(actor, id);
    return {
      ...shape(row),
      drawers: row.sessions
        .map((item) => ({ businessDate: item.session.businessDate.toISOString().slice(0, 10), amount: Number(item.amount) }))
        .sort((a, b) => a.businessDate.localeCompare(b.businessDate)),
    };
  }

  /** A branch's closed drawers not yet remitted, for the new-remittance form. */
  async unremitted(actor: CashActor, branchId: string) {
    await this.cash.assertBranchAccess(actor, branchId);
    const sessions = await this.cash.unremittedSessions(this.prisma, branchId);
    return {
      sessions: sessions.map((session) => ({ id: session.id, businessDate: session.businessDate, amount: toSar(session.net) })).reverse(),
      total: toSar(sessions.reduce((sum, session) => sum + session.net, 0)),
    };
  }

  /** Refuses a transfer outside the caller's scope. */
  private async assertVisible(actor: CashActor, id: string) {
    const scope = await this.transfers.scope(actor);
    if (!(await this.prisma.cashRemittance.count({ where: { AND: [{ id }, scope.where] } }))) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
  }

  /**
   * The numbers above the remittances register: cash waiting in closed drawers to go to the city box, waiting for the owner
   * (or the bank), received by them, what went to the bank directly, and each city box with what waits on it.
   */
  async summary(actor: CashActor, month = riyadhDate(new Date()).slice(0, 7)) {
    const scope = await this.transfers.scope(actor);
    const visible = scope.branchIds;
    const branches = await this.prisma.branch.findMany({ where: { ...(visible && { id: { in: visible } }) }, select: { id: true, name: true, isActive: true }, orderBy: { name: 'asc' } });
    const range = riyadhMonthRange(month);
    const branchFilter = visible ? { branchId: { in: visible } } : {};
    const [waiting, pending, pendingCity, received, staffBank, online] = await Promise.all([
      Promise.all(branches.map(async (branch) => ({ branch, sessions: await this.cash.unremittedSessions(this.prisma, branch.id) }))),
      this.prisma.cashRemittance.aggregate({ where: { AND: [scope.where, { kind: { in: TO_OWNER_KINDS }, status: 'PENDING' }] }, _sum: { amount: true }, _count: true }),
      this.prisma.cashRemittance.aggregate({ where: { AND: [scope.where, { kind: { in: CITY_KINDS }, status: 'PENDING' }] }, _sum: { amount: true }, _count: true }),
      this.prisma.cashRemittance.groupBy({ by: ['method'], where: { AND: [scope.where, { kind: { in: TO_OWNER_KINDS }, status: { in: CONFIRMED }, confirmedAt: range }] }, _sum: { receivedAmount: true } }),
      this.prisma.bookingCollection.aggregate({ where: { ...branchFilter, method: { in: ['NETWORK', 'TRANSFER'] }, carriedBookingId: null, createdAt: range }, _sum: { amount: true } }),
      visible ? null : this.prisma.paymentTransaction.aggregate({ where: { type: 'CHARGE', status: 'SUCCEEDED', processedById: null, createdAt: range }, _sum: { amount: true } }),
    ]);
    const byBranch = waiting
      .map(({ branch, sessions }) => ({
        branchId: branch.id,
        branchName: branch.name,
        amount: toSar(sessions.reduce((sum, session) => sum + session.net, 0)),
        oldest: sessions[0]?.businessDate ?? null,
        drawers: sessions.length,
      }))
      .filter((row) => row.drawers > 0);
    const receivedOf = (method: RemittanceMethod) => halalas(received.find((row) => row.method === method)?._sum.receivedAmount ?? 0);
    const cities = await this.prisma.city.findMany({ where: scope.cityIds ? { id: { in: scope.cityIds } } : {}, select: { id: true, name: true, code: true }, orderBy: { name: 'asc' } });
    const cityBoxes = [];
    for (const city of cities) {
      const box = await cityBoxOf(this.prisma, city.id);
      const [fromBranches, toOwner] = await Promise.all([
        this.prisma.cashRemittance.aggregate({ where: { cityId: city.id, kind: 'BRANCH_TO_CITY', status: 'PENDING' }, _sum: { amount: true }, _count: true }),
        this.prisma.cashRemittance.aggregate({ where: { cityId: city.id, kind: { in: ['CITY_TO_OWNER', 'CITY_TO_BANK'] }, status: 'PENDING' }, _sum: { amount: true }, _count: true }),
      ]);
      cityBoxes.push({
        cityId: city.id,
        cityName: city.name,
        cityCode: city.code,
        boxId: box.id,
        boxName: box.name,
        balance: toSar(await cityBoxBalance(this.prisma, box.id)),
        pendingFromBranches: { amount: Number(fromBranches._sum.amount ?? 0), count: fromBranches._count },
        pendingToOwner: { amount: Number(toOwner._sum.amount ?? 0), count: toOwner._count },
      });
    }
    return {
      month,
      /** Closed drawers not yet sent to the city box (or the bank). */
      unremitted: { amount: sar(byBranch.reduce((sum, row) => sum + toHalalas(row.amount), 0)), branches: byBranch.sort((a, b) => b.amount - a.amount) },
      /** Waiting for the owner's confirmation or the bank match. */
      pending: { amount: Number(pending._sum.amount ?? 0), count: pending._count },
      /** Between branches and their city box, waiting to be counted by the other side. */
      pendingCity: { amount: Number(pendingCity._sum.amount ?? 0), count: pendingCity._count },
      cityBoxes,
      received: { amount: sar(receivedOf('CASH_HANDOVER') + receivedOf('BANK_DEPOSIT')), cash: sar(receivedOf('CASH_HANDOVER')), bank: sar(receivedOf('BANK_DEPOSIT')) },
      bankDirect: {
        amount: sar(halalas(staffBank._sum.amount ?? 0) + halalas(online?._sum.amount ?? 0)),
        network: Number(staffBank._sum.amount ?? 0),
        online: Number(online?._sum.amount ?? 0),
        gatewayLive: this.gatewayLive(),
      },
      codeRequired: await this.codeRequired(),
    };
  }

  /** Until the payment gateway ships, the app's payments are simulated and nothing reaches the bank through it. */
  gatewayLive() {
    return this.config.get('PAYMENT_MODE') !== 'simulated';
  }

  async attachment(actor: CashActor, id: string) {
    const file = await this.prisma.cashRemittanceAttachment.findUnique({ where: { id }, include: { remittance: { select: { id: true } } } });
    if (!file) throw new NotFoundException('الملف غير موجود');
    await this.assertVisible(actor, file.remittance.id);
    return file;
  }

  // ───────────────────────────── creating and withdrawing ─────────────────────────────

  /**
   * The older remittance form (POST /remittances), kept for current pages: a branch's closed drawers now go to its city box
   * (cash, BRANCH_TO_CITY, counted and received there) or to the bank (BRANCH_TO_BANK, matched by the accountant).
   */
  async create(actor: CashActor, dto: CreateRemittanceDto, files: UploadedInvoice[] = []) {
    await this.cash.assertBranchAccess(actor, dto.branchId);
    const idempotencyKey = `${actor.userId}:${dto.idempotencyKey}`;
    const repeated = await this.prisma.cashRemittance.findUnique({ where: { idempotencyKey }, select: ROW_SELECT });
    if (repeated) return shape(repeated);
    // A deposit is proven by its slip; cash in hand is proven by its receiver's count.
    if (dto.method === 'BANK_DEPOSIT' && files.length === 0) throw new BadRequestException('ارفع صورة إيصال الإيداع');
    const receipts = readInvoiceFiles(files, actor.userId);

    const id = await this.prisma.$transaction(async (tx) => {
      const branch = await this.cash.lockBranchFor(tx, dto.branchId);
      return this.transfers.drawerTransfer(tx, actor, branch, { method: dto.method, sessionIds: dto.sessionIds, note: dto.note, idempotencyKey, receipts });
    }, TX_OPTIONS).catch(async (err) => {
      // Two identical submits raced; the winner's remittance is the answer to both.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const winner = await this.prisma.cashRemittance.findUnique({ where: { idempotencyKey }, select: { id: true } });
        if (winner) return winner.id;
        throw new ConflictException('أحد الصناديق المختارة وُرّد للتو، حدّث الصفحة');
      }
      throw err;
    });
    return shape(await this.prisma.cashRemittance.findUniqueOrThrow({ where: { id }, select: ROW_SELECT }));
  }

  /** Withdrawn before anyone received or confirmed it: its cash goes back where it came from (see CashTransfersService.cancel). */
  cancel(actor: CashActor, id: string, reason: string) {
    return this.transfers.cancel(actor, id, reason);
  }

  // ───────────────────────────── the owner ─────────────────────────────

  /** A WhatsApp code is asked for only once the code template is live; until then the owner's own login is the proof. */
  async codeRequired() {
    if (this.config.get('OTP_DEV_ECHO') === 'true') return true;
    return this.whatsapp.isOtpConfigured().catch(() => false);
  }

  private codeKey(userId: string, id: string) {
    return `remit_code:${userId}:${id}`;
  }

  private hash(userId: string, id: string, code: string) {
    return crypto.createHash('sha256').update(`${userId}:${id}:${code}`).digest('hex');
  }

  /** Sends the owner a code on WhatsApp to confirm or refuse this remittance. */
  async sendCode(actor: CashActor, id: string) {
    await this.assertVisible(actor, id);
    const row = await this.prisma.cashRemittance.findUnique({ where: { id }, select: { status: true, kind: true } });
    if (!row) throw new NotFoundException('التوريد غير موجود');
    if (row.status !== 'PENDING') throw new ConflictException('هذا التوريد ليس بانتظار التأكيد');
    if (!OWNER_CONFIRMS.includes(row.kind)) throw new ConflictException(NOT_OWNERS);
    if (!(await this.codeRequired())) return { sent: false, required: false };
    const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { phone: true } });
    if (!me?.phone) throw new ConflictException('لا يوجد رقم جوال في حسابك لإرسال الرمز');
    if (!(await this.redis.setnx(`${this.codeKey(actor.userId, id)}:cooldown`, '1', 60))) throw new ConflictException('انتظر دقيقة قبل طلب رمز جديد');
    const code = crypto.randomInt(1000, 10000).toString();
    await this.redis.set(this.codeKey(actor.userId, id), this.hash(actor.userId, id, code), CODE_TTL_SECONDS);
    await this.redis.del(`${this.codeKey(actor.userId, id)}:attempts`);
    if (this.config.get('OTP_DEV_ECHO') === 'true') return { sent: true, required: true, devCode: code };
    await this.whatsapp.sendOtp(me.phone, code);
    return { sent: true, required: true };
  }

  /** Checks and spends the code; returns how the owner proved it was them. */
  private async proveOwner(actor: CashActor, id: string, code?: string) {
    if (!(await this.codeRequired())) return 'OWNER';
    if (!code) throw new BadRequestException('اكتب الرمز الذي وصلك على واتساب');
    const key = this.codeKey(actor.userId, id);
    if ((await this.redis.incr(`${key}:attempts`, CODE_TTL_SECONDS)) > CODE_MAX_ATTEMPTS) {
      await this.redis.del(key);
      throw new ConflictException('تجاوزت عدد المحاولات، اطلب رمزًا جديدًا');
    }
    const stored = await this.redis.get(key);
    if (!stored) throw new ConflictException('انتهت صلاحية الرمز، اطلب رمزًا جديدًا');
    const given = Buffer.from(this.hash(actor.userId, id, code));
    if (given.length !== stored.length || !crypto.timingSafeEqual(given, Buffer.from(stored))) throw new BadRequestException('الرمز غير صحيح');
    await this.redis.del(key);
    return 'OWNER_CODE';
  }

  /** The owner confirms the money reached him; a smaller amount is recorded as a difference on whoever made it. */
  async confirm(actor: CashActor, id: string, dto: { receivedAmount?: number; code?: string }) {
    await this.assertVisible(actor, id);
    const via = await this.proveOwner(actor, id, dto.code);
    return this.prisma.$transaction(async (tx) => {
      const row = await this.lockedRow(tx, id);
      if (row.status !== 'PENDING') throw new ConflictException('هذا التوريد ليس بانتظار التأكيد');
      if (!OWNER_CONFIRMS.includes(row.kind)) throw new ConflictException(NOT_OWNERS);
      const received = toHalalas(dto.receivedAmount ?? Number(row.amount));
      const difference = received - toHalalas(row.amount);
      await this.updatePending(tx, id, ['PENDING'], {
        status: difference === 0 ? 'RECEIVED' : 'DIFFERENCE',
        receivedAmount: toSar(received),
        difference: toSar(difference),
        confirmedVia: via,
        confirmedById: actor.userId,
        confirmedByName: actor.name ?? null,
        confirmedAt: new Date(),
      });
      if (difference !== 0) await this.notifyDifference(tx, row, difference);
      return { success: true };
    }, TX_OPTIONS);
  }

  /**
   * Reads a remittance for the owner's or the accountant's decision; a city box's transfer takes the City lock first, the
   * lock its withdrawal takes, so the two cannot interleave.
   */
  private async lockedRow(tx: Prisma.TransactionClient, id: string) {
    const head = await tx.cashRemittance.findUnique({ where: { id }, select: { kind: true, cityId: true } });
    if (!head) throw new NotFoundException('التوريد غير موجود');
    if (head.cityId && (head.kind === 'CITY_TO_OWNER' || head.kind === 'CITY_TO_BANK')) await this.cityBox.lockCity(tx, head.cityId);
    return tx.cashRemittance.findUniqueOrThrow({ where: { id }, select: { status: true, kind: true, serial: true, method: true, amount: true, number: true, createdById: true, branch: { select: { name: true } } } });
  }

  /** Updates the remittance only while it is still in one of `from`; a withdrawal or another decision that won is a 409. */
  private async updatePending(tx: Prisma.TransactionClient, id: string, from: RemittanceStatus[], data: Prisma.CashRemittanceUpdateManyMutationInput) {
    const updated = await tx.cashRemittance.updateMany({ where: { id, status: { in: from } }, data });
    if (updated.count === 0) throw new ConflictException('تغيّرت حالة هذا التوريد للتو (سُحب أو أُكّد)، حدّث الصفحة');
  }

  /** The owner says nothing reached him: the whole amount stays on whoever made the remittance until explained. */
  async reject(actor: CashActor, id: string, dto: { reason: string; code?: string }) {
    await this.assertVisible(actor, id);
    const via = await this.proveOwner(actor, id, dto.code);
    return this.prisma.$transaction(async (tx) => {
      const row = await this.lockedRow(tx, id);
      if (row.status !== 'PENDING') throw new ConflictException('هذا التوريد ليس بانتظار التأكيد');
      if (!OWNER_CONFIRMS.includes(row.kind)) throw new ConflictException(NOT_OWNERS);
      await this.updatePending(tx, id, ['PENDING'], {
        status: 'REJECTED',
        receivedAmount: 0,
        difference: toSar(-toHalalas(row.amount)),
        rejectReason: dto.reason,
        confirmedVia: via,
        confirmedById: actor.userId,
        confirmedByName: actor.name ?? null,
        confirmedAt: new Date(),
      });
      const values = { senderName: actor.name ?? 'المالك', branchName: row.branch?.name ?? 'صندوق المدينة', remittanceNumber: row.serial ?? remittanceCode(row.number), amount: formatSar(Number(row.amount)), rejectReason: dto.reason };
      await this.notifications.toUser(tx, 'REMITTANCE_REJECTED', row.createdById, values);
      await this.notifications.toStaff(tx, 'REMITTANCE_REJECTED', ['remittances.match'], values, { exceptUserId: row.createdById });
      return { success: true };
    }, TX_OPTIONS);
  }

  // ───────────────────────────── the accounts ─────────────────────────────

  /** A deposit checked against the bank statement: the amount the bank shows settles it, and any gap is a difference. */
  async match(actor: CashActor, id: string, bankAmount: number) {
    await this.assertVisible(actor, id);
    return this.prisma.$transaction(async (tx) => {
      const row = await this.lockedRow(tx, id);
      if (row.method !== 'BANK_DEPOSIT' || CITY_KINDS.includes(row.kind)) throw new ConflictException('المطابقة مع البنك للإيداعات البنكية فقط');
      if (row.status !== 'PENDING' && row.status !== 'RECEIVED') throw new ConflictException('هذا التوريد طوبق أو أُغلق مسبقًا');
      const difference = toHalalas(bankAmount) - toHalalas(row.amount);
      await this.updatePending(tx, id, ['PENDING', 'RECEIVED'], {
        status: difference === 0 ? 'MATCHED' : 'DIFFERENCE',
        receivedAmount: bankAmount,
        difference: toSar(difference),
        confirmedVia: 'BANK',
        confirmedById: actor.userId,
        confirmedByName: actor.name ?? null,
        confirmedAt: new Date(),
      });
      if (difference !== 0) await this.notifyDifference(tx, row, difference);
      return { success: true };
    }, TX_OPTIONS);
  }

  /** Someone explains a difference or a refusal; it then stops counting against whoever made the remittance. */
  async justify(actor: CashActor, id: string, reason: string) {
    await this.assertVisible(actor, id);
    const updated = await this.prisma.cashRemittance.updateMany({
      where: { id, status: { in: ['DIFFERENCE', 'REJECTED'] }, justifiedAt: null },
      data: { justification: reason, justifiedByName: actor.name ?? null, justifiedAt: new Date() },
    });
    if (updated.count === 0) {
      if (!(await this.prisma.cashRemittance.count({ where: { id } }))) throw new NotFoundException('التوريد غير موجود');
      throw new ConflictException('لا يوجد فرق مفتوح على هذا التوريد');
    }
    return { success: true };
  }

  private async notifyDifference(tx: Prisma.TransactionClient, row: { number: number; serial?: string | null; amount: Prisma.Decimal; createdById: string; branch: { name: string } | null }, difference: number) {
    const values = {
      branchName: row.branch?.name ?? 'صندوق المدينة',
      remittanceNumber: row.serial ?? remittanceCode(row.number),
      amount: formatSar(Number(row.amount)),
      differenceAmount: `${difference > 0 ? '+' : '-'}${formatSar(toSar(Math.abs(difference)))}`,
    };
    await this.notifications.toUser(tx, 'REMITTANCE_DIFFERENCE', row.createdById, values);
    await this.notifications.toStaff(tx, 'REMITTANCE_DIFFERENCE', ['remittances.match', 'owner.confirm'], values, { exceptUserId: row.createdById });
  }

  // ───────────────────────────── for the settlement ─────────────────────────────

  /**
   * Each branch's remittances made in a period (halalas), whatever came of them (cash that left the branch: to its city box,
   * the owner or the bank), each city box's sent to the owner or the bank, and those still waiting or unexplained.
   */
  async periodFigures(range: { gte: Date; lt: Date }) {
    const [made, byCity, open, openOwner, openCity, unexplained] = await Promise.all([
      this.prisma.cashRemittance.groupBy({ by: ['branchId'], where: { branchId: { not: null }, status: { in: LIVE }, createdAt: range }, _sum: { amount: true } }),
      this.prisma.cashRemittance.groupBy({ by: ['cityId'], where: { kind: { in: ['CITY_TO_OWNER', 'CITY_TO_BANK'] }, status: { in: LIVE }, createdAt: range }, _sum: { amount: true } }),
      this.prisma.cashRemittance.aggregate({ where: { status: 'PENDING' }, _sum: { amount: true }, _count: true }),
      this.prisma.cashRemittance.aggregate({ where: { status: 'PENDING', kind: { in: TO_OWNER_KINDS } }, _sum: { amount: true }, _count: true }),
      this.prisma.cashRemittance.aggregate({ where: { status: 'PENDING', kind: { in: CITY_KINDS } }, _sum: { amount: true }, _count: true }),
      this.prisma.cashRemittance.count({ where: { status: { in: ['DIFFERENCE', 'REJECTED'] }, justifiedAt: null } }),
    ]);
    return {
      byBranch: new Map(made.map((row) => [row.branchId, halalas(row._sum.amount ?? 0)])),
      byCity: new Map(byCity.map((row) => [row.cityId, halalas(row._sum.amount ?? 0)])),
      /** Every transfer still on its way. */
      pending: { count: open._count, amount: halalas(open._sum.amount ?? 0) },
      /** Waiting for the owner or the bank. */
      pendingOwner: { count: openOwner._count, amount: halalas(openOwner._sum.amount ?? 0) },
      /** Between branches and their city box. */
      pendingCity: { count: openCity._count, amount: halalas(openCity._sum.amount ?? 0) },
      unexplained,
    };
  }
}
