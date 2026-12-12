import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Branch, CashHandover, CashMovementType, CashSession, Prisma } from '@prisma/client';
import { BookingEventsService } from '../../common/services/booking-events.service';
import { InvoiceLedgerService } from '../../common/services/invoice-ledger.service';
import { formatSar, NotificationsService } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { halalas, paymentFigures } from '../../common/utils/payment.util';
import { startOfRiyadhMonth } from '../../common/utils/time.util';
import { toHalalas, toSar } from '../bookings/bookings.service';
import { permissionsOf } from '../../common/permissions';
import { CloseSessionDto, HandOverDto, IssueCustodyDto, ReceiveHandoverDto, OpenCashierBoxDto, OpenSessionDto, SaveBranchDto, SettleCustodyDto, UpdateBranchDto } from './cash.dto';

type Db = Prisma.TransactionClient;

export interface CashActor {
  userId: string;
  role: string;
  name?: string | null;
  permissions: string[];
}

export interface UploadedInvoice {
  originalname: string;
  buffer: Buffer;
  size: number;
}

export const MAX_INVOICES = 5;
export const MAX_INVOICE_BYTES = 5 * 1024 * 1024;

const RIYADH_OFFSET_MS = 3 * 60 * 60 * 1000;
const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };
const MIN_REASON_LENGTH = 3;

const riyadhToday = () => new Date(Date.now() + RIYADH_OFFSET_MS).toISOString().slice(0, 10);
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** The owner is alerted when closed drawers hold cash not remitted for longer than this, or more than this amount. */
export const UNREMITTED_ALERT_DAYS = 3;
export const UNREMITTED_ALERT_HALALAS = 5_000 * 100;
const REMITTANCES_SINCE_KEY = 'remittancesSince';
const dateOnly = (date: Date) => date.toISOString().slice(0, 10);
const nextMonthStart = (start: Date) => new Date(Date.UTC(new Date(start.getTime() + RIYADH_OFFSET_MS).getUTCFullYear(), new Date(start.getTime() + RIYADH_OFFSET_MS).getUTCMonth() + 1, 1) - RIYADH_OFFSET_MS);

/** Checks uploaded invoices by their own bytes and shapes them for storage. Refuses the whole upload if any file is not a PDF or an image. */
export const readInvoiceFiles = (files: UploadedInvoice[], uploadedById: string) =>
  files.map((file) => {
    const type = INVOICE_TYPES.find((candidate) => candidate.matches(file.buffer));
    if (!type) throw new BadRequestException(`الملف "${cleanFileName(file.originalname)}" ليس PDF أو صورة`);
    return { fileName: cleanFileName(file.originalname), mimeType: type.mimeType, size: file.size, data: file.buffer, uploadedById };
  });

export const custodyCode = (number: number) => `CU-${String(number).padStart(3, '0')}`;
export const handoverCode = (number: number) => `HO-${String(number).padStart(3, '0')}`;

/** A handover as the pages show it: amounts in riyals, with its code. */
export const handoverView = (row: CashHandover) => ({
  ...row,
  code: handoverCode(row.number),
  declaredAmount: Number(row.declaredAmount),
  expectedBalance: row.expectedBalance === null ? null : Number(row.expectedBalance),
  receivedAmount: row.receivedAmount === null ? null : Number(row.receivedAmount),
  shortage: row.shortage === null ? null : Number(row.shortage),
  surplus: row.surplus === null ? null : Number(row.surplus),
});

// The declared type comes from the client, so the stored type is decided by the file's own bytes.
const INVOICE_TYPES: { mimeType: string; matches: (file: Buffer) => boolean }[] = [
  { mimeType: 'application/pdf', matches: (f) => f.subarray(0, 5).toString('latin1') === '%PDF-' },
  { mimeType: 'image/jpeg', matches: (f) => f[0] === 0xff && f[1] === 0xd8 && f[2] === 0xff },
  { mimeType: 'image/png', matches: (f) => f.subarray(0, 8).toString('latin1') === '\x89PNG\r\n\x1a\n' },
  { mimeType: 'image/webp', matches: (f) => f.subarray(0, 4).toString('latin1') === 'RIFF' && f.subarray(8, 12).toString('latin1') === 'WEBP' },
];

export const cleanFileName = (name: string) => {
  // Multipart parsers hand over UTF-8 names as Latin-1.
  const decoded = Buffer.from(name, 'latin1').toString('utf8');
  const base = decoded.split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f"]/g, '').trim();
  return base.slice(-120) || 'invoice';
};

/** A cashier's box is for whoever registers bookings at the branch. */
const CASHIER_PERMISSION = 'bookings.create';
const HOLDER_FIELDS = { id: true, name: true, role: true, extraPermissions: true, revokedPermissions: true, canSupervise: true, canDrive: true, rank: { select: { permissions: true, canSupervise: true, canDrive: true, job: { select: { permissions: true } } } } } satisfies Prisma.UserSelect;

type Balance = Awaited<ReturnType<CashService['balanceOf']>>;
const linesOf = (balance: Balance) => ({
  opening: toSar(balance.opening),
  receipts: toSar(balance.receipts),
  refunds: toSar(balance.refunds),
  custodyIssued: toSar(balance.custodyIssued),
  custodyReturned: toSar(balance.custodyReturned),
  advancesIssued: toSar(balance.advancesIssued),
  advancesRepaid: toSar(balance.advancesRepaid),
  salariesPaid: toSar(balance.salariesPaid),
  expensesPaid: toSar(balance.expensesPaid),
  remitted: toSar(balance.remitted),
  cashierFloats: toSar(balance.cashierFloats),
  cashierHandovers: toSar(balance.cashierHandovers),
  handedOver: toSar(balance.handedOver),
  vouchersIn: toSar(balance.vouchersIn),
  vouchersOut: toSar(balance.vouchersOut),
  tripIncome: toSar(balance.tripIncome),
  expected: toSar(balance.expected),
});

const CUSTODY_ROW = {
  id: true,
  number: true,
  branchId: true,
  recipientId: true,
  recipientName: true,
  recipientJob: true,
  purpose: true,
  amount: true,
  status: true,
  spentAmount: true,
  returnedAmount: true,
  collectedAmount: true,
  incomeAmount: true,
  settlementNote: true,
  issuedByName: true,
  issuedAt: true,
  settledByName: true,
  settledAt: true,
  trip: { select: { tripCode: true } },
  attachments: { select: { id: true, fileName: true, mimeType: true, size: true }, orderBy: { createdAt: 'asc' } },
  expenses: {
    orderBy: [{ spentOn: 'desc' }, { createdAt: 'desc' }],
    select: {
      id: true,
      amount: true,
      vat: true,
      hasTaxInvoice: true,
      supplierName: true,
      notes: true,
      spentOn: true,
      createdByName: true,
      voidedAt: true,
      voidedByName: true,
      voidReason: true,
      category: { select: { name: true } },
      attachments: { select: { id: true, fileName: true, mimeType: true, size: true }, orderBy: { createdAt: 'asc' } },
    },
  },
} satisfies Prisma.CustodySelect;

@Injectable()
export class CashService {
  constructor(
    private prisma: PrismaService,
    private notifications: NotificationsService,
    private events: BookingEventsService,
    private invoices: InvoiceLedgerService,
  ) {}

  // ---------------------------------------------------------------- branches

  /** Drawers the caller can open, unless a branch or employee manager asks for every branch to administer. */
  async listBranches(actor: CashActor, forAdministration = false) {
    const administers = forAdministration && ['branches.manage', 'employees.manage'].some((p) => actor.permissions.includes(p));
    if (administers || actor.permissions.includes('cash.all_branches')) {
      return this.prisma.branch.findMany({ orderBy: [{ isActive: 'desc' }, { name: 'asc' }] });
    }
    const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { branch: true } });
    return me?.branch ? [me.branch] : [];
  }

  createBranch(dto: SaveBranchDto) {
    return this.prisma.branch.create({ data: dto });
  }

  async updateBranch(id: string, dto: UpdateBranchDto) {
    return this.prisma.$transaction(async (tx) => {
      await this.lockBranch(tx, id);
      if (dto.isActive === false) {
        const [openSessions, openCustodies] = await Promise.all([
          tx.cashSession.count({ where: { branchId: id, status: 'OPEN' } }),
          tx.custody.count({ where: { branchId: id, status: 'OPEN' } }),
        ]);
        if (openSessions) throw new ConflictException('أقفل صندوق الفرع قبل إيقافه');
        if (openCustodies) throw new ConflictException('سوِّ عهد الفرع المفتوحة قبل إيقافه');
      }
      return tx.branch.update({ where: { id }, data: dto });
    }, TX_OPTIONS);
  }

  // ---------------------------------------------------------------- reading

  async overview(actor: CashActor, branchId: string) {
    const branch = await this.visibleBranch(actor, branchId);
    const manages = this.managesBranch(actor, branch);
    const session = await this.prisma.cashSession.findFirst({ where: { branchId, kind: 'MAIN' }, orderBy: { openedAt: 'desc' } });
    // The cashiers' boxes still open, and those that already handed their cash to the latest main box.
    const cashierBoxes = await this.prisma.cashSession.findMany({
      where: { branchId, kind: 'CASHIER', OR: [{ status: 'OPEN' }, ...(session ? [{ mainSessionId: session.id }] : [])] },
      orderBy: { openedAt: 'asc' },
    });
    // A cashier sees their own box; the manager and those over every branch see them all.
    const shownBoxes = manages || actor.permissions.includes('cash.all_branches') ? cashierBoxes : cashierBoxes.filter((box) => box.holderId === actor.userId);
    const monthStart = startOfRiyadhMonth();
    const thisMonth = { gte: monthStart, lt: nextMonthStart(monthStart) };

    const [open, issued, returned] = await Promise.all([
      this.prisma.custody.aggregate({ where: { branchId, status: 'OPEN' }, _count: true, _sum: { amount: true } }),
      this.prisma.custody.aggregate({ where: { branchId, issuedAt: thisMonth }, _count: true, _sum: { amount: true } }),
      this.prisma.custody.aggregate({ where: { branchId, settledAt: thisMonth }, _sum: { returnedAmount: true } }),
    ]);

    const balance = session && (await this.balanceOf(this.prisma, session));
    // A drawer left open from an earlier day has to be closed before it can take new movements.
    const withCurrent = (row: CashSession) => ({ ...row, isCurrent: row.status === 'OPEN' && dateOnly(row.businessDate) === riyadhToday() });
    const mine = cashierBoxes.find((box) => box.holderId === actor.userId && box.status === 'OPEN');
    return {
      branch,
      /** Whether the caller runs this branch's main box and opens and closes its cashiers' boxes. */
      canManage: manages,
      session: session && withCurrent(session),
      lines: balance && linesOf(balance),
      cashierBoxes: await Promise.all(
        shownBoxes.map(async (box) => {
          const balance = await this.spendableOf(this.prisma, box);
          const pending = box.status === 'OPEN' ? await this.prisma.cashHandover.findFirst({ where: { cashierSessionId: box.id, status: 'PENDING' } }) : null;
          // held: cash declared in a handover still waiting for the treasurer; spendable: what the box may still pay out.
          return { session: withCurrent(box), lines: { ...linesOf(balance), held: toSar(balance.held), spendable: toSar(balance.spendable) }, pendingHandover: pending && handoverView(pending) };
        }),
      ),
      myBoxId: mine?.id ?? null,
      stats: {
        openCount: open._count,
        openAmount: Number(open._sum.amount ?? 0),
        monthCount: issued._count,
        monthAmount: Number(issued._sum.amount ?? 0),
        monthReturned: Number(returned._sum.returnedAmount ?? 0),
      },
    };
  }

  async listCustodies(actor: CashActor, branchId: string, page = 1, limit = 20) {
    await this.visibleBranch(actor, branchId);
    const where = { branchId };
    const [items, total] = await Promise.all([
      this.prisma.custody.findMany({ where, select: CUSTODY_ROW, orderBy: { number: 'desc' }, skip: (page - 1) * limit, take: limit }),
      this.prisma.custody.count({ where }),
    ]);
    // Oldest first, because that is the one the page asks to settle next.
    const open = await this.prisma.custody.findMany({ where: { branchId, status: 'OPEN' }, select: CUSTODY_ROW, orderBy: { number: 'asc' }, take: 50 });
    return { items: await this.withCrewMoney(items), open: await this.withCrewMoney(open), total, page, limit };
  }

  async listSessions(actor: CashActor, branchId: string, page = 1, limit = 30) {
    await this.visibleBranch(actor, branchId);
    const where = { branchId };
    const [items, total] = await Promise.all([
      this.prisma.cashSession.findMany({ where, orderBy: { openedAt: 'desc' }, skip: (page - 1) * limit, take: limit }),
      this.prisma.cashSession.count({ where }),
    ]);
    return { items, total, page, limit };
  }

  /** Who can receive a custody and which trips it can be charged to. */
  /** With a branch, only that branch's employees are offered (the cashier program's issue form). */
  async custodyOptions(branchId?: string) {
    const since = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
    const [recipients, trips] = await Promise.all([
      this.prisma.user.findMany({
        where: { role: { not: 'PASSENGER' }, NOT: { driverProfile: { is: { isActive: false } } }, ...(branchId && { branchId }) },
        select: { id: true, name: true, phone: true, rank: { select: { job: { select: { name: true } } } } },
        orderBy: { name: 'asc' },
        take: 500,
      }),
      this.prisma.trip.findMany({
        where: { tripStatus: { not: 'CANCELLED' }, departureTime: { gte: since } },
        select: { id: true, tripCode: true, origin: true, destination: true, departureTime: true },
        orderBy: { departureTime: 'desc' },
        take: 200,
      }),
    ]);
    return { recipients: recipients.map(({ rank, ...user }) => ({ ...user, job: rank?.job.name ?? null })), trips };
  }

  async attachment(actor: CashActor, id: string) {
    const file = await this.prisma.custodyAttachment.findUnique({ where: { id }, include: { custody: { select: { branchId: true } } } });
    if (!file) throw new NotFoundException('الملف غير موجود');
    await this.assertBranchAccess(actor, file.custody.branchId);
    return file;
  }

  // ---------------------------------------------------------------- the drawer

  async openSession(actor: CashActor, branchId: string, dto: OpenSessionDto) {
    await this.assertBranchAccess(actor, branchId);
    return this.prisma.$transaction(async (tx) => {
      const branch = await this.lockBranch(tx, branchId);
      if (!branch.isActive) throw new ConflictException('هذا الفرع موقوف');
      if (!this.managesBranch(actor, branch)) throw new ForbiddenException('يفتح الصندوق الأساسي مدير الفرع');
      const last = await tx.cashSession.findFirst({ where: { branchId, kind: 'MAIN' }, orderBy: { openedAt: 'desc' } });
      if (last?.status === 'OPEN') throw new ConflictException('يوجد صندوق مفتوح لهذا الفرع، أقفله أولًا');

      // What was remitted after the last closing, while no drawer was open, left with the owner or the bank.
      const remittedSince = last?.closedAt ? await this.remittedWhileClosed(tx, branchId, last.closedAt) : 0;
      const carried = last?.countedCash ? toSar(toHalalas(last.countedCash) - remittedSince) : null;
      // Cash that left between two days (a bank deposit, say) must be explained, or it would simply vanish from the books.
      const changed = carried !== null && toHalalas(carried) !== toHalalas(dto.openingBalance);
      const note = dto.note || null;
      if (changed && (note?.length ?? 0) < MIN_REASON_LENGTH) {
        throw new BadRequestException(
          remittedSince
            ? `آخر إقفال بعد خصم التوريدات ${formatSar(carried!)}. اكتب سبب اختلاف الرصيد الافتتاحي`
            : `آخر إقفال كان ${formatSar(carried!)}. اكتب سبب اختلاف الرصيد الافتتاحي`,
        );
      }

      const today = riyadhToday();
      const session = await tx.cashSession.create({
        data: {
          branchId,
          businessDate: new Date(`${today}T00:00:00.000Z`),
          openingBalance: dto.openingBalance,
          carriedBalance: carried,
          openingNote: note,
          openedById: actor.userId,
          openedByName: actor.name ?? null,
        },
      });
      if (changed) {
        await this.notifications.toStaff(tx, 'CASH_OPENING_CHANGED', ['cash.all_branches'], {
          senderName: actor.name ?? 'موظف',
          branchName: branch.name,
          amount: formatSar(dto.openingBalance),
          carriedAmount: formatSar(carried!),
        }, { exceptUserId: actor.userId });
      }
      return session;
    }, TX_OPTIONS);
  }

  /** Booking employees of the branch the manager can open a box for, each marked if a box of theirs is still open. */
  async cashierCandidates(actor: CashActor, branchId: string) {
    const branch = await this.visibleBranch(actor, branchId);
    if (!this.managesBranch(actor, branch)) throw new ForbiddenException('يفتح صناديق الكاشير مدير الفرع');
    const users = await this.prisma.user.findMany({
      where: { branchId, role: { not: 'PASSENGER' }, blockedAt: null, ...(branch.managerId && { id: { not: branch.managerId } }) },
      select: { ...HOLDER_FIELDS, phone: true },
      orderBy: { name: 'asc' },
    });
    const open = await this.prisma.cashSession.findMany({ where: { holderId: { in: users.map((user) => user.id) }, status: 'OPEN' }, select: { holderId: true } });
    return users
      .filter((user) => permissionsOf(user).includes(CASHIER_PERMISSION))
      .map((user) => ({ id: user.id, name: user.name, phone: user.phone, hasOpenBox: open.some((row) => row.holderId === user.id) }));
  }

  /** A booking employee's own box for today, opened by the branch manager with a float taken out of the main box. */
  async openCashierBox(actor: CashActor, branchId: string, dto: OpenCashierBoxDto, self = false) {
    await this.assertBranchAccess(actor, branchId);
    return this.prisma.$transaction(async (tx) => {
      const branch = await this.lockBranch(tx, branchId);
      if (!branch.isActive) throw new ConflictException('هذا الفرع موقوف');
      // A cashier may open their own box from the cashier app (self); anyone else's box is opened by the branch manager.
      if (!self && !this.managesBranch(actor, branch)) throw new ForbiddenException('يفتح صناديق الكاشير مدير الفرع');
      const main = await this.currentMain(tx, branchId);

      const holder = await tx.user.findFirst({ where: { id: dto.holderId, branchId, role: { not: 'PASSENGER' }, blockedAt: null }, select: HOLDER_FIELDS });
      if (!holder) throw new BadRequestException('اختر موظفًا من موظفي هذا الفرع');
      if (holder.id === branch.managerId) throw new BadRequestException('مدير الفرع يعمل من الصندوق الأساسي');
      if (!permissionsOf(holder).includes(CASHIER_PERMISSION)) throw new BadRequestException('صندوق الكاشير لموظف الحجوزات فقط');
      if (await tx.cashSession.count({ where: { holderId: holder.id, status: 'OPEN' } })) throw new ConflictException(`لدى ${holder.name ?? 'الموظف'} صندوق مفتوح، أقفله أولًا`);

      const { expected } = await this.balanceOf(tx, main);
      if (toHalalas(dto.openingBalance) > expected) throw new ConflictException(`الفكة أكبر من رصيد الصندوق الأساسي (${formatSar(toSar(expected))})`);

      const box = await tx.cashSession.create({
        data: {
          branchId,
          kind: 'CASHIER',
          holderId: holder.id,
          holderName: holder.name,
          mainSessionId: main.id,
          businessDate: main.businessDate,
          openingBalance: dto.openingBalance,
          openedById: actor.userId,
          openedByName: actor.name ?? null,
        },
      });
      if (toHalalas(dto.openingBalance) > 0) {
        await tx.cashMovement.create({ data: { sessionId: main.id, type: 'CASHIER_FLOAT', amount: dto.openingBalance, cashierSessionId: box.id, createdById: actor.userId, createdByName: actor.name ?? null } });
      }
      return box;
    }, TX_OPTIONS);
  }

  /** The caller's own box in their branch, opened from the cashier app's shift screen with a float out of the main box. */
  async openOwnBox(actor: CashActor, openingBalance: number) {
    if (!actor.permissions.includes(CASHIER_PERMISSION)) throw new ForbiddenException('صندوق الكاشير لموظف الحجوزات فقط');
    const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { branchId: true } });
    if (!me?.branchId) throw new BadRequestException('حسابك غير مربوط بفرع، اطلب من الإدارة ربطه');
    return this.openCashierBox(actor, me.branchId, { holderId: actor.userId, openingBalance }, true);
  }

  /** The caller's open cashier box, if any: the cashier app does not sign out while it is open. */
  myOpenBox(actor: CashActor) {
    return this.prisma.cashSession.findFirst({
      where: { holderId: actor.userId, kind: 'CASHIER', status: 'OPEN' },
      select: { id: true, branchId: true, businessDate: true, openedAt: true },
    });
  }

  async closeSession(actor: CashActor, sessionId: string, dto: CloseSessionDto) {
    const found = await this.prisma.cashSession.findUnique({ where: { id: sessionId }, select: { branchId: true } });
    if (!found) throw new NotFoundException('الصندوق غير موجود');
    await this.assertBranchAccess(actor, found.branchId);

    return this.prisma.$transaction(async (tx) => {
      const branch = await this.lockBranch(tx, found.branchId);
      const session = await tx.cashSession.findUniqueOrThrow({ where: { id: sessionId } });
      if (session.status !== 'OPEN') throw new ConflictException('تم إقفال هذا الصندوق مسبقًا');
      this.assertMayClose(actor, branch, session);
      if (session.kind === 'MAIN') {
        // The cashiers hand their cash to the main box when closed, so it closes last.
        const open = await tx.cashSession.count({ where: { branchId: found.branchId, kind: 'CASHIER', status: 'OPEN' } });
        if (open) throw new ConflictException(`أقفل صناديق الكاشير المفتوحة (${open}) قبل الصندوق الأساسي`);
      }

      if (session.kind === 'CASHIER') await this.assertNoPendingHandover(tx, session.id);
      const { expected } = await this.balanceOf(tx, session);
      if (toHalalas(dto.expectedBalance) !== expected) {
        throw new ConflictException(`تغيرت حركة الصندوق أثناء الإقفال، والرصيد المتوقع الآن ${formatSar(toSar(expected))}. راجع النقد ثم أعد المحاولة`);
      }

      const counted = toHalalas(dto.countedCash);
      const difference = counted - expected;
      const note = dto.note || null;
      if (difference !== 0 && (note?.length ?? 0) < MIN_REASON_LENGTH) {
        throw new BadRequestException('يوجد فرق بين النقد الفعلي والمتوقع، اكتب سببه');
      }

      if (session.kind === 'CASHIER' && counted > 0 && session.holderId === actor.userId) {
        // The cashier's own closing: the counted cash waits for the treasurer to count and receive it, then the box closes.
        const handover = await tx.cashHandover.create({
          data: {
            branchId: session.branchId,
            cashierSessionId: session.id,
            kind: 'CLOSING',
            declaredAmount: toSar(counted),
            expectedBalance: toSar(expected),
            closeNote: note,
            cashierId: actor.userId,
            cashierName: actor.name ?? null,
          },
        });
        return { ...session, pendingHandover: handoverView(handover) };
      }

      if (session.kind === 'CASHIER') {
        // Nothing to hand over, or the manager closing a box left from an earlier day: they count and receive it at once.
        let handoverId: string | undefined;
        if (counted > 0) {
          const handover = await tx.cashHandover.create({
            data: {
              branchId: session.branchId,
              cashierSessionId: session.id,
              kind: 'CLOSING',
              status: 'RECEIVED',
              declaredAmount: toSar(counted),
              expectedBalance: toSar(expected),
              closeNote: note,
              cashierId: session.holderId ?? actor.userId,
              cashierName: session.holderName,
              receivedAmount: toSar(counted),
              shortage: 0,
              surplus: 0,
              receivedById: actor.userId,
              receivedByName: actor.name ?? null,
              receivedAt: new Date(),
            },
          });
          handoverId = handover.id;
        }
        return this.closeBox(tx, actor, branch, session, { expected, counted, note, received: counted, handoverId });
      }

      const closed = await this.closeBox(tx, actor, branch, session, { expected, counted, note, received: 0 });
      // Cash left in closed drawers too long, or too much of it, is the owner's to chase.
      const waiting = await this.unremittedSessions(tx, found.branchId);
      const total = waiting.reduce((sum, row) => sum + row.net, 0);
      const oldest = waiting[0]?.businessDate;
      if (total > 0 && oldest && (total > UNREMITTED_ALERT_HALALAS || daysBetween(oldest, riyadhToday()) > UNREMITTED_ALERT_DAYS)) {
        await this.notifications.toStaff(tx, 'CASH_UNREMITTED_ALERT', ['owner.confirm'], { branchName: branch.name, amount: formatSar(toSar(total)), businessDate: oldest });
      }
      return closed;
    }, TX_OPTIONS);
  }

  /**
   * Who closes a box. The main box: its manager. A cashier's box: its own cashier, since its cash reaches the main box
   * only when the cashier hands it over or closes; the manager closes one only when it was left open from an earlier day.
   */
  private assertMayClose(actor: CashActor, branch: Pick<Branch, 'managerId'>, session: CashSession) {
    if (session.kind === 'MAIN') {
      if (!this.managesBranch(actor, branch)) throw new ForbiddenException('يقفل الصندوق الأساسي مدير الفرع');
      return;
    }
    if (session.holderId === actor.userId) return;
    const stale = dateOnly(session.businessDate) !== riyadhToday();
    if (stale && this.managesBranch(actor, branch)) return;
    throw new ForbiddenException(stale ? 'يقفل هذا الصندوق صاحبه أو مدير الفرع' : 'يقفل صندوق الكاشير صاحبه، فيدخل نقده الصندوق الأساسي');
  }

  /**
   * The cashier hands part of their box's cash to the main box during the day. Nothing moves yet: the amount is held in
   * their box until the treasurer counts it and enters what was received (receiveHandover). The box stays open.
   */
  async handOver(actor: CashActor, sessionId: string, dto: HandOverDto) {
    const found = await this.prisma.cashSession.findUnique({ where: { id: sessionId }, select: { branchId: true } });
    if (!found) throw new NotFoundException('الصندوق غير موجود');
    await this.assertBranchAccess(actor, found.branchId);

    return this.prisma.$transaction(async (tx) => {
      await this.lockBranch(tx, found.branchId);
      const box = await tx.cashSession.findUniqueOrThrow({ where: { id: sessionId } });
      if (box.kind !== 'CASHIER') throw new BadRequestException('التسليم من صندوق الكاشير إلى الصندوق الأساسي فقط');
      if (box.holderId !== actor.userId) throw new ForbiddenException('يسلّم نقد الصندوق صاحبه');
      if (box.status !== 'OPEN') throw new ConflictException('هذا الصندوق مقفل');
      const date = dateOnly(box.businessDate);
      if (date !== riyadhToday()) throw new ConflictException(`صندوقك ليوم ${date} ما زال مفتوحًا، أقفله بدل التسليم`);
      const main = await tx.cashSession.findUniqueOrThrow({ where: { id: box.mainSessionId! } });
      if (main.status !== 'OPEN') throw new ConflictException('الصندوق الأساسي مقفل');
      await this.assertNoPendingHandover(tx, box.id);

      const amount = toHalalas(dto.amount);
      const { spendable } = await this.spendableOf(tx, box);
      if (amount <= 0) throw new BadRequestException('أدخل مبلغ التسليم');
      if (amount > spendable) throw new ConflictException(`المبلغ أكبر من الرصيد المتوقع في صندوقك (${formatSar(toSar(spendable))})`);

      const handover = await tx.cashHandover.create({
        data: { branchId: box.branchId, cashierSessionId: box.id, kind: 'PARTIAL', declaredAmount: dto.amount, note: dto.note || null, cashierId: actor.userId, cashierName: actor.name ?? null },
      });
      return { handover: handoverView(handover), pending: true };
    }, TX_OPTIONS);
  }

  /** A box may have only one handover waiting at a time, so the treasurer counts them one by one. */
  private async assertNoPendingHandover(db: Db, sessionId: string) {
    const pending = await db.cashHandover.findFirst({ where: { cashierSessionId: sessionId, status: 'PENDING' }, select: { kind: true } });
    if (pending) throw new ConflictException(pending.kind === 'CLOSING' ? 'إقفال صندوقك بانتظار استلام أمين الصندوق' : 'لديك تسليم بانتظار استلام أمين الصندوق، انتظر استلامه أو ألغه أولًا');
  }

  /** A box whose closing waits for the treasurer takes no new movement: its count must still match when it is received. */
  private async assertNotClosing(db: Db, session: Pick<CashSession, 'id' | 'kind'>) {
    if (session.kind !== 'CASHIER') return;
    const closing = await db.cashHandover.count({ where: { cashierSessionId: session.id, status: 'PENDING', kind: 'CLOSING' } });
    if (closing) throw new ConflictException('صندوقك بانتظار استلام أمين الصندوق للإقفال، فلا يأخذ حركات جديدة. ألغِ الإقفال إن احتجت');
  }

  /** What a box may still pay out: its expected cash less what waits in a handover for the treasurer. */
  async spendableOf(db: Db, session: Pick<CashSession, 'id' | 'openingBalance'>) {
    const balance = await this.balanceOf(db, session);
    const pending = await db.cashHandover.aggregate({ where: { cashierSessionId: session.id, status: 'PENDING' }, _sum: { declaredAmount: true } });
    const held = toHalalas(pending._sum.declaredAmount ?? 0);
    return { ...balance, held, spendable: balance.expected - held };
  }

  /**
   * The treasurer (whoever runs the branch's main box) counts a handover and enters what reached their hands. The main box
   * takes what was received. A shortage against what the cashier declared becomes an open custody on the cashier; a surplus
   * goes into the main box as well, both kept on the handover with the cashier's and the receiver's names.
   */
  async receiveHandover(actor: CashActor, id: string, dto: ReceiveHandoverDto) {
    const found = await this.prisma.cashHandover.findUnique({ where: { id }, select: { branchId: true } });
    if (!found) throw new NotFoundException('التسليم غير موجود');
    await this.assertBranchAccess(actor, found.branchId);

    return this.prisma.$transaction(async (tx) => {
      const branch = await this.lockBranch(tx, found.branchId);
      if (!this.managesBranch(actor, branch)) throw new ForbiddenException('يستلم النقد أمين الصندوق (مدير الفرع)');
      const handover = await tx.cashHandover.findUniqueOrThrow({ where: { id } });
      if (handover.status !== 'PENDING') throw new ConflictException(handover.status === 'RECEIVED' ? 'تم استلام هذا التسليم مسبقًا' : 'هذا التسليم ملغى');
      if (handover.cashierId === actor.userId) throw new ForbiddenException('لا يستلم الكاشير تسليمه بنفسه');
      const box = await tx.cashSession.findUniqueOrThrow({ where: { id: handover.cashierSessionId } });
      if (box.status !== 'OPEN') throw new ConflictException('صندوق الكاشير مقفل');
      const main = await tx.cashSession.findUniqueOrThrow({ where: { id: box.mainSessionId! } });
      if (main.status !== 'OPEN') throw new ConflictException('الصندوق الأساسي مقفل، افتحه ليستلم النقد');

      const declared = toHalalas(handover.declaredAmount);
      const received = toHalalas(dto.receivedAmount);
      const shortage = Math.max(0, declared - received);
      const surplus = Math.max(0, received - declared);
      const note = dto.note || null;
      if (received !== declared && (note?.length ?? 0) < MIN_REASON_LENGTH) throw new BadRequestException('المستلم يختلف عن المسلَّم، اكتب ملاحظة بالسبب');

      const by = { createdById: actor.userId, createdByName: actor.name ?? null };
      if (handover.kind === 'PARTIAL') {
        const { expected } = await this.balanceOf(tx, box);
        if (declared > expected) throw new ConflictException(`المبلغ أكبر من الرصيد المتوقع في صندوق الكاشير (${formatSar(toSar(expected))})`);
        // What the cashier declared leaves their box; what the treasurer counted enters the main box.
        await tx.cashMovement.create({ data: { sessionId: box.id, type: 'CASHIER_HANDOVER_OUT', amount: handover.declaredAmount, cashierSessionId: box.id, handoverId: id, ...by } });
      } else {
        const { expected } = await this.balanceOf(tx, box);
        if (toHalalas(handover.expectedBalance ?? 0) !== expected) throw new ConflictException('تغيرت حركة صندوق الكاشير بعد عدّه، ألغِ الإقفال ليعيد الكاشير العدّ');
        await this.closeBox(tx, actor, branch, box, { expected, counted: declared, note: handover.closeNote, received: 0 });
      }
      if (received > 0) await tx.cashMovement.create({ data: { sessionId: main.id, type: 'CASHIER_HANDOVER', amount: toSar(received), cashierSessionId: box.id, handoverId: id, ...by } });

      let custodyId: string | null = null;
      if (shortage > 0) {
        const custody = await tx.custody.create({
          data: {
            branchId: box.branchId,
            issuedSessionId: box.id,
            recipientId: handover.cashierId,
            recipientName: handover.cashierName,
            recipientJob: 'كاشير',
            purpose: `عجز تسليم نقد ${handoverCode(handover.number)}${handover.kind === 'CLOSING' ? ' (إقفال الصندوق)' : ''}`,
            amount: toSar(shortage),
            issuedById: actor.userId,
            issuedByName: actor.name ?? null,
          },
        });
        custodyId = custody.id;
      }
      const updated = await tx.cashHandover.update({
        where: { id },
        data: {
          status: 'RECEIVED',
          receivedAmount: toSar(received),
          shortage: toSar(shortage),
          surplus: toSar(surplus),
          custodyId,
          receiveNote: note,
          receivedById: actor.userId,
          receivedByName: actor.name ?? null,
          receivedAt: new Date(),
        },
      });
      return handoverView(updated);
    }, TX_OPTIONS);
  }

  /** A handover still waiting is withdrawn by its cashier, or turned back by the treasurer; nothing had moved yet. */
  async cancelHandover(actor: CashActor, id: string) {
    const found = await this.prisma.cashHandover.findUnique({ where: { id }, select: { branchId: true } });
    if (!found) throw new NotFoundException('التسليم غير موجود');
    await this.assertBranchAccess(actor, found.branchId);
    return this.prisma.$transaction(async (tx) => {
      const branch = await this.lockBranch(tx, found.branchId);
      const handover = await tx.cashHandover.findUniqueOrThrow({ where: { id } });
      if (handover.status !== 'PENDING') throw new ConflictException('هذا التسليم لم يعد بانتظار الاستلام');
      if (handover.cashierId !== actor.userId && !this.managesBranch(actor, branch)) throw new ForbiddenException('يلغي التسليم صاحبه أو أمين الصندوق');
      const updated = await tx.cashHandover.update({ where: { id }, data: { status: 'CANCELLED', cancelledByName: actor.name ?? null, cancelledAt: new Date() } });
      return handoverView(updated);
    }, TX_OPTIONS);
  }

  /** The branch's handovers: every one waiting, then the latest received or cancelled. A cashier sees only their own. */
  async listHandovers(actor: CashActor, branchId: string) {
    const branch = await this.visibleBranch(actor, branchId);
    const all = this.managesBranch(actor, branch) || actor.permissions.includes('cash.all_branches');
    const mine = all ? {} : { cashierId: actor.userId };
    const [pending, recent] = await Promise.all([
      this.prisma.cashHandover.findMany({ where: { branchId, status: 'PENDING', ...mine }, orderBy: { createdAt: 'asc' } }),
      this.prisma.cashHandover.findMany({ where: { branchId, status: { not: 'PENDING' }, ...mine }, orderBy: { createdAt: 'desc' }, take: 100 }),
    ]);
    const custodies = await this.prisma.custody.findMany({ where: { id: { in: recent.map((row) => row.custodyId).filter((v): v is string => !!v) } }, select: { id: true, number: true, status: true } });
    const custodyOf = new Map(custodies.map((row) => [row.id, { code: custodyCode(row.number), status: row.status }]));
    return {
      branchName: branch.name,
      canReceive: this.managesBranch(actor, branch),
      pending: pending.map(handoverView),
      recent: recent.map((row) => ({ ...handoverView(row), custody: row.custodyId ? custodyOf.get(row.custodyId) ?? null : null })),
    };
  }

  /** Closes a box against its count, and records the cash it hands to the main box (`received`), when any. */
  private async closeBox(
    tx: Db,
    actor: CashActor,
    branch: Branch,
    session: CashSession,
    input: { expected: number; counted: number; note: string | null; received: number; handoverId?: string },
  ) {
    const difference = input.counted - input.expected;
    const closed = await tx.cashSession.update({
      where: { id: session.id },
      data: {
        status: 'CLOSED',
        expectedBalance: toSar(input.expected),
        countedCash: toSar(input.counted),
        difference: toSar(difference),
        closeNote: input.note,
        closedById: actor.userId,
        closedByName: actor.name ?? null,
        closedAt: new Date(),
      },
    });
    if (session.kind === 'CASHIER' && input.received > 0) {
      await tx.cashMovement.create({ data: { sessionId: session.mainSessionId!, type: 'CASHIER_HANDOVER', amount: toSar(input.received), cashierSessionId: session.id, handoverId: input.handoverId ?? null, createdById: actor.userId, createdByName: actor.name ?? null } });
    }
    if (difference !== 0) {
      await this.notifications.toStaff(tx, 'CASH_CLOSING_DIFFERENCE', ['cash.all_branches'], {
        senderName: actor.name ?? 'موظف',
        branchName: session.kind === 'CASHIER' ? `${branch.name} — صندوق ${session.holderName ?? 'الكاشير'}` : branch.name,
        businessDate: dateOnly(session.businessDate),
        differenceAmount: `${difference > 0 ? '+' : '-'}${formatSar(toSar(Math.abs(difference)))}`,
      }, { exceptUserId: actor.userId });
    }
    return closed;
  }

  /** Whether this person may read a box's movements: its own cashier, the branch's manager, or someone over every branch. */
  async assertMayReadBox(actor: CashActor, sessionId: string) {
    const session = await this.prisma.cashSession.findUnique({ where: { id: sessionId }, include: { branch: { select: { managerId: true } } } });
    if (!session) throw new NotFoundException('الصندوق غير موجود');
    await this.assertBranchAccess(actor, session.branchId);
    if (session.kind === 'CASHIER' && session.holderId === actor.userId) return;
    if (actor.permissions.includes('cash.all_branches') || this.managesBranch(actor, session.branch)) return;
    throw new ForbiddenException('سجل هذا الصندوق لصاحبه ومدير الفرع');
  }

  // ---------------------------------------------------------------- custody

  async issueCustody(actor: CashActor, branchId: string, dto: IssueCustodyDto) {
    await this.assertBranchAccess(actor, branchId);
    const idempotencyKey = `${actor.userId}:${dto.idempotencyKey}`;

    return this.prisma.$transaction(async (tx) => {
      const branch = await this.lockBranch(tx, branchId);
      const repeated = await tx.custody.findUnique({ where: { idempotencyKey }, select: CUSTODY_ROW });
      if (repeated) return repeated;
      if (!branch.isActive) throw new ConflictException('هذا الفرع موقوف');

      const session = await this.drawerFor(tx, actor, branch);
      const { spendable: expected } = await this.spendableOf(tx, session);
      if (toHalalas(dto.amount) > expected) {
        throw new ConflictException(`المبلغ أكبر من الرصيد المتوقع في الصندوق (${formatSar(toSar(expected))})`);
      }

      const recipient = await tx.user.findFirst({
        where: { id: dto.recipientId, role: { not: 'PASSENGER' }, NOT: { driverProfile: { is: { isActive: false } } } },
        select: { id: true, name: true, rank: { select: { job: { select: { name: true } } } } },
      });
      if (!recipient) throw new BadRequestException('لا تُصرف العهدة إلا لموظف أو سائق نشط');

      if (dto.tripId) {
        const trip = await tx.trip.findUnique({ where: { id: dto.tripId }, select: { tripStatus: true } });
        if (!trip) throw new BadRequestException('الرحلة غير موجودة');
        if (trip.tripStatus === 'CANCELLED') throw new ConflictException('لا تُصرف عهدة على رحلة ملغاة');
      }

      const custody = await tx.custody.create({
        data: {
          branchId,
          issuedSessionId: session.id,
          recipientId: recipient.id,
          recipientName: recipient.name,
          recipientJob: recipient.rank?.job.name ?? null,
          purpose: dto.purpose,
          tripId: dto.tripId,
          amount: dto.amount,
          idempotencyKey,
          issuedById: actor.userId,
          issuedByName: actor.name ?? null,
        },
        select: CUSTODY_ROW,
      });
      await this.addMovement(tx, actor, session.id, 'CUSTODY_ISSUE', dto.amount, { custodyId: custody.id });
      if (recipient.id !== actor.userId) {
        await this.notifications.toUser(tx, 'CUSTODY_ISSUED', recipient.id, {
          custodyNumber: custodyCode(custody.number),
          custodyPurpose: custody.purpose,
          amount: formatSar(dto.amount),
          branchName: branch.name,
        });
      }
      return custody;
    }, TX_OPTIONS);
  }

  async settleCustody(actor: CashActor, custodyId: string, dto: SettleCustodyDto, files: UploadedInvoice[] = []) {
    const invoices = readInvoiceFiles(files, actor.userId);

    const found = await this.prisma.custody.findUnique({ where: { id: custodyId }, select: { branchId: true } });
    if (!found) throw new NotFoundException('العهدة غير موجودة');
    await this.assertBranchAccess(actor, found.branchId);

    return this.prisma.$transaction(async (tx) => {
      const branch = await this.lockBranch(tx, found.branchId);
      // The holder may be adding an expense from the app at this very moment.
      await tx.$queryRaw`SELECT "id" FROM "Custody" WHERE "id" = ${custodyId} FOR UPDATE`;
      const custody = await tx.custody.findUniqueOrThrow({ where: { id: custodyId } });
      if (custody.status !== 'OPEN') throw new ConflictException('تمت تسوية هذه العهدة مسبقًا');
      // Whoever holds the money cannot approve their own spending; the owner has nobody above them to ask.
      if (custody.recipientId === actor.userId && actor.role !== 'ADMIN') {
        throw new ForbiddenException('لا يمكنك تسوية عهدة مصروفة باسمك، يسوّيها موظف آخر');
      }

      const total = toHalalas(custody.amount);
      const spent = toHalalas(dto.spentAmount);
      if (spent > total) throw new BadRequestException(`المصروف الفعلي أكبر من مبلغ العهدة (${formatSar(custody.amount)})`);
      const logged = await tx.custodyExpense.aggregate({ where: { custodyId, voidedAt: null }, _sum: { amount: true } });
      const loggedSpent = toHalalas(logged._sum.amount ?? 0);
      if (spent < loggedSpent) throw new BadRequestException(`المصروفات المسجّلة ${formatSar(toSar(loggedSpent))}، ألغِ ما لا تعتمده أولًا`);
      // Expenses from the app came with their invoices; only spending beyond them still needs one here.
      if (spent > loggedSpent && invoices.length === 0) throw new BadRequestException('أرفق فاتورة واحدة على الأقل للمصروف');
      const returned = total - spent;
      // Cash the holder took on the bus joins the custody and is handed in with it: booking balances they collected, and
      // other trip income. The custody's row lock above keeps the team app from adding to either while this runs.
      const crew = await this.crewCashInTx(tx, custody.id);

      if (returned > 0) {
        // The returned cash physically goes back in the drawer, so today's drawer must be open to receive it.
        const session = await this.drawerFor(tx, actor, branch);
        await this.addMovement(tx, actor, session.id, 'CUSTODY_RETURN', toSar(returned), { custodyId: custody.id });
      }
      if (crew.collections.length) {
        // Booking cash goes through a cashier's own box only, as at the counter and the operations room's handover.
        const box = await this.drawerFor(tx, actor, branch, true);
        for (const row of crew.collections) await this.addMovement(tx, actor, box.id, 'BOOKING_RECEIPT', Number(row.amount), { bookingId: row.bookingId, custodyId: custody.id });
        await tx.crewCollection.updateMany({
          where: { id: { in: crew.collections.map((row) => row.id) }, handedAt: null },
          data: { handedAt: new Date(), handedById: actor.userId, handedByName: actor.name ?? null, handedSessionId: box.id },
        });
      }
      if (crew.income > 0) {
        const session = await this.drawerFor(tx, actor, branch);
        await this.addMovement(tx, actor, session.id, 'TRIP_INCOME', toSar(crew.income), { custodyId: custody.id });
      }

      if (invoices.length) await tx.custodyAttachment.createMany({ data: invoices.map((invoice) => ({ ...invoice, custodyId: custody.id })) });
      const settled = await tx.custody.update({
        where: { id: custody.id },
        data: {
          status: 'SETTLED',
          spentAmount: toSar(spent),
          returnedAmount: toSar(returned),
          collectedAmount: toSar(crew.collected),
          incomeAmount: toSar(crew.income),
          settlementNote: dto.note || null,
          settledById: actor.userId,
          settledByName: actor.name ?? null,
          settledAt: new Date(),
        },
        select: CUSTODY_ROW,
      });
      if (custody.recipientId !== actor.userId) {
        await this.notifications.toUser(tx, 'CUSTODY_SETTLED', custody.recipientId, {
          custodyNumber: custodyCode(custody.number),
          custodyPurpose: custody.purpose,
          amount: formatSar(custody.amount),
          spentAmount: formatSar(toSar(spent)),
          returnedAmount: formatSar(toSar(returned)),
          branchName: branch.name,
        });
      }
      return settled;
    }, TX_OPTIONS);
  }

  /** The cash a custody's holder took on the bus and still holds with it, in halalas, with the booking rows behind it. */
  async crewCashInTx(db: Db, custodyId: string) {
    const [collections, incomes] = await Promise.all([
      db.crewCollection.findMany({ where: { custodyId, method: 'CASH', handedAt: null }, select: { id: true, bookingId: true, amount: true } }),
      db.tripIncome.aggregate({ where: { custodyId, method: 'CASH', voidedAt: null }, _sum: { amount: true } }),
    ]);
    return {
      collections,
      collected: collections.reduce((sum, row) => sum + toHalalas(row.amount), 0),
      income: toHalalas(incomes._sum.amount ?? 0),
    };
  }

  /**
   * For the office's custody pages: what each custody's holder collected on the bus and the other trip income they recorded,
   * in riyals. Open custodies count the cash still held (crewCash), settled ones what was handed in at settlement.
   */
  async crewMoneyOf(custodyIds: string[]) {
    const result = new Map<string, { collections: unknown[]; incomes: unknown[]; heldCollected: number; heldIncome: number }>();
    if (custodyIds.length === 0) return result;
    const [collections, incomes] = await Promise.all([
      this.prisma.crewCollection.findMany({ where: { custodyId: { in: custodyIds } }, orderBy: { createdAt: 'asc' } }),
      this.prisma.tripIncome.findMany({ where: { custodyId: { in: custodyIds } }, orderBy: { createdAt: 'asc' } }),
    ]);
    const bookings = await this.prisma.booking.findMany({
      where: { id: { in: [...new Set(collections.map((row) => row.bookingId))] } },
      select: { id: true, bookingReference: true, user: { select: { name: true } } },
    });
    const byBooking = new Map(bookings.map((booking) => [booking.id, booking]));
    for (const id of custodyIds) {
      const mine = collections.filter((row) => row.custodyId === id);
      const income = incomes.filter((row) => row.custodyId === id);
      result.set(id, {
        collections: mine.map((row) => ({
          id: row.id,
          bookingReference: byBooking.get(row.bookingId)?.bookingReference ?? null,
          passengerName: byBooking.get(row.bookingId)?.user.name ?? null,
          amount: Number(row.amount),
          createdAt: row.createdAt,
          createdByName: row.createdByName,
          handedAt: row.handedAt,
          handedByName: row.handedByName,
        })),
        incomes: income.map((row) => ({
          id: row.id,
          type: row.type,
          amount: Number(row.amount),
          passengerName: row.passengerName,
          bookingReference: row.bookingReference,
          note: row.note,
          createdAt: row.createdAt,
          createdByName: row.createdByName,
          voidedAt: row.voidedAt,
          voidReason: row.voidReason,
        })),
        heldCollected: toSar(mine.filter((row) => row.method === 'CASH' && !row.handedAt).reduce((sum, row) => sum + toHalalas(row.amount), 0)),
        heldIncome: toSar(income.filter((row) => !row.voidedAt).reduce((sum, row) => sum + toHalalas(row.amount), 0)),
      });
    }
    return result;
  }

  /** Adds the crew cash of each custody to the rows the custody pages list. */
  private async withCrewMoney<T extends { id: string; status: string }>(rows: T[]) {
    const money = await this.crewMoneyOf(rows.map((row) => row.id));
    return rows.map((row) => {
      const crew = money.get(row.id)!;
      // A settled custody's held cash was handed in, so only an open one still carries it.
      const open = row.status === 'OPEN';
      return { ...row, crewCollections: crew.collections, crewIncomes: crew.incomes, heldCollected: open ? crew.heldCollected : 0, heldIncome: open ? crew.heldIncome : 0 };
    });
  }

  // ---------------------------------------------------------------- booking cash

  /** Locks a branch and returns the box this person takes money into today. Take this before locking a booking. */
  async openDrawer(tx: Db, branchId: string, actor: CashActor) {
    const branch = await this.lockBranch(tx, branchId);
    return this.drawerFor(tx, actor, branch, true);
  }

  /**
   * Cash handed back for a cancelled booking. Every refund already made in any other way counts
   * against what the customer paid, so the same money cannot be refunded twice.
   */
  async recordBookingRefund(tx: Db, actor: CashActor, input: { branchId: string; bookingId: string; amount: number }) {
    const branch = await this.lockBranch(tx, input.branchId);
    const session = await this.drawerFor(tx, actor, branch, true);
    await this.events.lock(tx, input.bookingId);
    const booking = await tx.booking.findUniqueOrThrow({
      where: { id: input.bookingId },
      include: { payment: true, collections: { select: { amount: true } }, cashMovements: { where: { type: 'BOOKING_REFUND' }, select: { amount: true } } },
    });
    // A ticket cancelled on its own leaves its cash refund waiting on a booking that is still live.
    if (booking.status !== 'CANCELLED' && (await tx.ticket.count({ where: { bookingId: booking.id, status: 'CANCELLED' } })) === 0) {
      throw new ConflictException('يُسترد النقد بعد إلغاء الحجز أو إحدى تذاكره');
    }

    const { received, wallet } = paymentFigures(booking.payment, booking.collections);
    const cashRefunded = booking.cashMovements.reduce((sum, row) => sum + halalas(row.amount), 0);
    const unrefunded = received + wallet - halalas(booking.refundAmount ?? 0) - halalas(booking.externalRefunded) - cashRefunded;
    const refundable = Math.min(await this.netCashOf(tx, booking.id), unrefunded);
    const amount = toHalalas(input.amount);
    if (amount <= 0 || amount > refundable) {
      throw new BadRequestException(`الحد الأقصى للاسترداد النقدي من هذا الحجز ${formatSar(toSar(Math.max(0, refundable)))}`);
    }
    const { spendable: expected } = await this.spendableOf(tx, session);
    if (amount > expected) throw new ConflictException(`المبلغ أكبر من الرصيد المتوقع في الصندوق (${formatSar(toSar(expected))})`);

    await this.addMovement(tx, actor, session.id, 'BOOKING_REFUND', input.amount, { bookingId: booking.id });
    await this.invoices.credit(tx, { bookingId: booking.id, amount, reason: 'استرداد نقدي', actorId: actor.userId });
  }

  // ---------------------------------------------------------------- internals

  addMovement(tx: Db, actor: CashActor, sessionId: string, type: CashMovementType, amount: number, link: { custodyId?: string; bookingId?: string; stayBookingId?: string }) {
    return tx.cashMovement.create({ data: { sessionId, type, amount, ...link, createdById: actor.userId, createdByName: actor.name ?? null } });
  }

  /**
   * The expected balance, in riyals, of each open drawer among these branches that the caller could read on the cash
   * page (cash.view, and the branch is theirs unless they hold cash.all_branches). Branches left out are closed or not
   * the caller's to see.
   */
  async openDrawerBalances(actor: CashActor, branchIds: string[]) {
    const balances = new Map<string, number>();
    if (!actor.permissions.includes('cash.view') || branchIds.length === 0) return balances;
    let visible = branchIds;
    if (!actor.permissions.includes('cash.all_branches')) {
      const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { branchId: true } });
      visible = branchIds.filter((id) => id === me?.branchId);
    }
    if (visible.length === 0) return balances;
    const sessions = await this.prisma.cashSession.findMany({ where: { branchId: { in: visible }, status: 'OPEN' }, select: { id: true, branchId: true, openingBalance: true } });
    // The main box and every cashier's box together: the cash the branch holds.
    const totals = new Map<string, number>();
    for (const session of sessions) totals.set(session.branchId, (totals.get(session.branchId) ?? 0) + (await this.balanceOf(this.prisma, session)).expected);
    for (const [id, total] of totals) balances.set(id, toSar(total));
    return balances;
  }

  /** The balance is always summed from the ledger and never stored while the drawer is open, so it cannot drift from it. */
  async balanceOf(db: Db, session: Pick<CashSession, 'id' | 'openingBalance'>) {
    const groups = await db.cashMovement.groupBy({ by: ['type'], where: { sessionId: session.id }, _sum: { amount: true } });
    const sum = (type: CashMovementType) => toHalalas(groups.find((group) => group.type === type)?._sum.amount ?? 0);
    const opening = toHalalas(session.openingBalance);
    const receipts = sum('BOOKING_RECEIPT');
    const refunds = sum('BOOKING_REFUND');
    const custodyIssued = sum('CUSTODY_ISSUE');
    const custodyReturned = sum('CUSTODY_RETURN');
    const advancesIssued = sum('ADVANCE_ISSUE');
    const advancesRepaid = sum('ADVANCE_REPAYMENT');
    const salariesPaid = sum('SALARY_PAYMENT');
    // A voided payment's reversal and a withdrawn remittance put back exactly what left, so each nets against its own.
    const expensesPaid = sum('EXPENSE_PAYMENT') - sum('EXPENSE_REVERSAL');
    const remitted = sum('REMITTANCE_OUT') - sum('REMITTANCE_RETURN');
    // The main box's floats out to its cashiers and what they handed back on closing.
    const cashierFloats = sum('CASHIER_FLOAT');
    const cashierHandovers = sum('CASHIER_HANDOVER');
    // A cashier's box: the cash its cashier handed to the main box during the day.
    const handedOver = sum('CASHIER_HANDOVER_OUT');
    // Receipt and payment vouchers (السندات) paid in cash, each voided one reversed by the opposite entry.
    const vouchersIn = sum('VOUCHER_IN');
    const vouchersOut = sum('VOUCHER_OUT');
    // Cash trip income (extra luggage and the like) handed in with a custody at its settlement.
    const tripIncome = sum('TRIP_INCOME');
    return {
      opening,
      receipts,
      refunds,
      custodyIssued,
      custodyReturned,
      advancesIssued,
      advancesRepaid,
      salariesPaid,
      expensesPaid,
      remitted,
      cashierFloats,
      cashierHandovers,
      handedOver,
      vouchersIn,
      vouchersOut,
      tripIncome,
      expected:
        opening + receipts - refunds - custodyIssued + custodyReturned - advancesIssued + advancesRepaid - salariesPaid - expensesPaid - remitted - cashierFloats + cashierHandovers - handedOver + vouchersIn - vouchersOut + tripIncome,
    };
  }

  // ---------------------------------------------------------------- remittances and fixed expenses

  /**
   * What a closed drawer added on its day, in halalas: counted less opening, with any remittance taken from it put back,
   * since that cash was earlier days' and is already accounted for by its own remittance.
   */
  async sessionNet(db: Db, session: Pick<CashSession, 'id' | 'openingBalance' | 'countedCash'>) {
    const groups = await db.cashMovement.groupBy({ by: ['type'], where: { sessionId: session.id, type: { in: ['REMITTANCE_OUT', 'REMITTANCE_RETURN'] } }, _sum: { amount: true } });
    const sum = (type: CashMovementType) => toHalalas(groups.find((group) => group.type === type)?._sum.amount ?? 0);
    return toHalalas(session.countedCash ?? 0) - toHalalas(session.openingBalance) + sum('REMITTANCE_OUT') - sum('REMITTANCE_RETURN');
  }

  /** The first day whose closed drawers are expected to be remitted; drawers from before the remittances began are left alone. */
  async remittancesSince(db: Db = this.prisma) {
    const stored = await db.setting.findUnique({ where: { key: REMITTANCES_SINCE_KEY } });
    if (stored) return stored.value;
    const since = `${riyadhToday().slice(0, 7)}-01`;
    await db.setting.upsert({ where: { key: REMITTANCES_SINCE_KEY }, create: { key: REMITTANCES_SINCE_KEY, value: since }, update: {} });
    return since;
  }

  /** A branch's closed drawers not yet remitted, oldest first, each with what it added that day (halalas). */
  async unremittedSessions(db: Db, branchId: string) {
    const since = await this.remittancesSince(db);
    const sessions = await db.cashSession.findMany({
      // Main boxes only: a cashier's box hands its cash to the main box when it closes.
      where: { branchId, kind: 'MAIN', status: 'CLOSED', remittedIn: null, businessDate: { gte: new Date(`${since}T00:00:00Z`) } },
      orderBy: [{ businessDate: 'asc' }, { openedAt: 'asc' }],
      select: { id: true, businessDate: true, openingBalance: true, countedCash: true },
    });
    return Promise.all(sessions.map(async (session) => ({ id: session.id, businessDate: dateOnly(session.businessDate), net: await this.sessionNet(db, session) })));
  }

  /** Remittances made after `closedAt` with no drawer open: their cash never passed through a drawer movement. */
  private async remittedWhileClosed(db: Db, branchId: string, closedAt: Date) {
    const rows = await db.cashRemittance.findMany({
      where: { branchId, createdAt: { gt: closedAt }, status: { not: 'CANCELLED' } },
      select: { id: true, amount: true },
    });
    if (!rows.length) return 0;
    const moved = new Set(
      (await db.cashMovement.findMany({ where: { remittanceId: { in: rows.map((row) => row.id) }, type: 'REMITTANCE_OUT' }, select: { remittanceId: true } })).map((row) => row.remittanceId),
    );
    return rows.filter((row) => !moved.has(row.id)).reduce((sum, row) => sum + toHalalas(row.amount), 0);
  }

  /** The branch's drawer that is open right now, if any. An open drawer from an earlier day has to be closed first. */
  async todaysDrawer(db: Db, branchId: string) {
    const session = await db.cashSession.findFirst({ where: { branchId, kind: 'MAIN', status: 'OPEN' } });
    if (!session) return null;
    const date = dateOnly(session.businessDate);
    if (date !== riyadhToday()) throw new ConflictException(`صندوق يوم ${date} ما زال مفتوحًا، أقفله أولًا`);
    return session;
  }

  /**
   * Money out of, or back into, today's drawer for a fixed expense or a remittance. It takes the branch lock like every
   * other drawer write, and money out cannot exceed what the drawer should hold.
   */
  async ledgerMovement(
    tx: Db,
    actor: CashActor,
    branchId: string,
    type: 'EXPENSE_PAYMENT' | 'EXPENSE_REVERSAL' | 'REMITTANCE_OUT' | 'REMITTANCE_RETURN',
    amount: number,
    link: { fixedPaymentId?: string; remittanceId?: string },
    session?: CashSession,
  ) {
    const branch = await this.lockBranch(tx, branchId);
    // Rent and remittances are the manager's, so they go through the main box only.
    const drawer = session ?? (await this.currentMain(tx, branchId));
    if (type === 'EXPENSE_PAYMENT' || type === 'REMITTANCE_OUT') {
      const { spendable: expected } = await this.spendableOf(tx, drawer);
      if (toHalalas(amount) > expected) throw new ConflictException(`المبلغ أكبر من الرصيد المتوقع في صندوق ${branch.name} (${formatSar(toSar(expected))})`);
    }
    await tx.cashMovement.create({ data: { sessionId: drawer.id, type, amount, ...link, createdById: actor.userId, createdByName: actor.name ?? null } });
    return drawer;
  }

  /**
   * Cash in or out of a box for a receipt or payment voucher (سند), under the branch lock like every other drawer write.
   * A cashier works only from their own box, so the voucher's cash goes through the box its clerk (`holderId`) has open
   * today in this branch, else the branch's main box. A reversal (`reverseOf`) goes back into the box the voucher moved
   * while that box is still open today, else the voider's own box, else the main box. Cash out cannot exceed what the box
   * should hold. Returns the box it went through.
   */
  async voucherMovement(
    tx: Db,
    actor: CashActor,
    branchId: string,
    type: 'VOUCHER_IN' | 'VOUCHER_OUT',
    amount: number,
    voucherId: string,
    from: { holderId?: string; reverseOf?: string | null } = {},
  ) {
    const branch = await this.lockBranch(tx, branchId);
    const today = riyadhToday();
    const openToday = (session: CashSession | null) => (session && session.branchId === branchId && session.status === 'OPEN' && dateOnly(session.businessDate) === today ? session : null);
    const ownBox = async (userId: string) => openToday(await tx.cashSession.findFirst({ where: { holderId: userId, kind: 'CASHIER', status: 'OPEN' } }));
    const drawer =
      (from.reverseOf ? openToday(await tx.cashSession.findUnique({ where: { id: from.reverseOf } })) : null) ??
      (await ownBox(from.reverseOf ? actor.userId : (from.holderId ?? actor.userId))) ??
      (await this.currentMain(tx, branchId));
    if (type === 'VOUCHER_OUT') {
      const { spendable: expected } = await this.spendableOf(tx, drawer);
      if (toHalalas(amount) > expected) throw new ConflictException(`المبلغ أكبر من الرصيد المتوقع في صندوق ${branch.name} (${formatSar(toSar(expected))})`);
    }
    await this.assertNotClosing(tx, drawer);
    await tx.cashMovement.create({ data: { sessionId: drawer.id, type, amount, voucherId, createdById: actor.userId, createdByName: actor.name ?? null } });
    return drawer;
  }

  /**
   * The box a cash general expense leaves, under the branch lock: the recorder's own cashier box, else the main box when
   * they run it. Null when they hold no box (an accountant recording it after the fact): nothing moves then.
   */
  async generalExpenseDrawer(tx: Db, actor: CashActor, branchId: string) {
    const branch = await this.lockBranch(tx, branchId);
    const own = await tx.cashSession.findFirst({ where: { holderId: actor.userId, kind: 'CASHIER', status: 'OPEN' } });
    if (!own && !this.managesBranch(actor, branch)) return null;
    if (!own && !(await tx.cashSession.findFirst({ where: { branchId, kind: 'MAIN', status: 'OPEN' }, select: { id: true } }))) return null;
    const drawer = await this.drawerFor(tx, actor, branch);
    return { branch, drawer };
  }

  /** Cash out of (or back into) a box for a general expense. Cash out cannot exceed what the box should hold. */
  async generalExpenseMovement(
    tx: Db,
    actor: CashActor,
    drawer: CashSession,
    branchName: string,
    type: 'EXPENSE_PAYMENT' | 'EXPENSE_REVERSAL',
    amount: number,
    link: string | { generalExpenseId?: string; tripAccountEntryId?: string },
  ) {
    if (type === 'EXPENSE_PAYMENT') {
      const { spendable: expected } = await this.spendableOf(tx, drawer);
      if (toHalalas(amount) > expected) throw new ConflictException(`المبلغ أكبر من الرصيد المتوقع في الصندوق (${formatSar(toSar(expected))})`);
    }
    const linked = typeof link === 'string' ? { generalExpenseId: link } : link;
    await tx.cashMovement.create({ data: { sessionId: drawer.id, type, amount, ...linked, createdById: actor.userId, createdByName: actor.name ?? null } });
    return { id: drawer.id, name: drawer.kind === 'CASHIER' ? `صندوق ${drawer.holderName ?? 'الكاشير'}` : `الصندوق الأساسي — ${branchName}` };
  }

  /** Takes the branch's money lock inside a transaction, for writes that change what its drawers hold. */
  async lockBranchFor(tx: Db, branchId: string) {
    return this.lockBranch(tx, branchId);
  }

  private async netCashOf(db: Db, bookingId: string) {
    const groups = await db.cashMovement.groupBy({ by: ['type'], where: { bookingId }, _sum: { amount: true } });
    const sum = (type: CashMovementType) => toHalalas(groups.find((group) => group.type === type)?._sum.amount ?? 0);
    return sum('BOOKING_RECEIPT') - sum('BOOKING_REFUND');
  }

  private async currentMain(db: Db, branchId: string) {
    const session = await db.cashSession.findFirst({ where: { branchId, kind: 'MAIN', status: 'OPEN' } });
    if (!session) throw new ConflictException('الصندوق الأساسي مغلق، افتح صندوق اليوم أولًا');
    const date = dateOnly(session.businessDate);
    if (date !== riyadhToday()) throw new ConflictException(`صندوق يوم ${date} ما زال مفتوحًا، أقفله ثم افتح صندوق اليوم`);
    return session;
  }

  /**
   * Whether this person runs the branch's main box and opens and closes its cashiers' boxes: its manager, or someone over
   * every branch. A branch with no manager set keeps the old rule, where anyone who operates the drawer runs it.
   */
  managesBranch(actor: CashActor, branch: Pick<Branch, 'managerId'>) {
    if (!actor.permissions.includes('cash.operate')) return false;
    return actor.permissions.includes('cash.all_branches') || !branch.managerId || branch.managerId === actor.userId;
  }

  /**
   * The box this person's cash goes through: their own open box, else the main box when they run it. Nobody else's.
   * Booking cash (receipts and refunds) goes through a cashier's box only: the main box never takes a booking.
   */
  private async drawerFor(db: Db, actor: CashActor, branch: Pick<Branch, 'id' | 'managerId'>, bookingCash = false) {
    const own = await db.cashSession.findFirst({ where: { holderId: actor.userId, kind: 'CASHIER', status: 'OPEN' } });
    if (own) {
      if (own.branchId !== branch.id) throw new ConflictException('صندوقك مفتوح في فرع آخر');
      const date = dateOnly(own.businessDate);
      if (date !== riyadhToday()) throw new ConflictException(`صندوقك ليوم ${date} ما زال مفتوحًا، اطلب من مدير الفرع إقفاله وفتح صندوق اليوم`);
      await this.assertNotClosing(db, own);
      return own;
    }
    if (bookingCash) throw new ConflictException('نقد الحجوزات يدخل صندوق الكاشير فقط، ولا يدخل الصندوق الأساسي. اطلب من مدير الفرع فتح صندوق كاشير لك');
    if (this.managesBranch(actor, branch)) return this.currentMain(db, branch.id);
    throw new ConflictException('ليس لك صندوق مفتوح اليوم، اطلب من مدير الفرع فتح صندوقك');
  }

  /** The branches among these where this person has their own cashier box open for today to take booking cash into. */
  async drawersReady(actor: CashActor, branches: Pick<Branch, 'id'>[]) {
    const own = await this.prisma.cashSession.findFirst({ where: { holderId: actor.userId, kind: 'CASHIER', status: 'OPEN' }, select: { branchId: true, businessDate: true } });
    if (!own || dateOnly(own.businessDate) !== riyadhToday()) return new Set<string>();
    return new Set(branches.some((branch) => branch.id === own.branchId) ? [own.branchId] : []);
  }

  /** Every write to a branch's money takes this first, so balance checks cannot race each other. */
  private async lockBranch(tx: Db, branchId: string) {
    await tx.$queryRaw`SELECT "id" FROM "Branch" WHERE "id" = ${branchId} FOR UPDATE`;
    const branch = await tx.branch.findUnique({ where: { id: branchId } });
    if (!branch) throw new NotFoundException('الفرع غير موجود');
    return branch;
  }

  private async visibleBranch(actor: CashActor, branchId: string) {
    await this.assertBranchAccess(actor, branchId);
    const branch = await this.prisma.branch.findUnique({ where: { id: branchId } });
    if (!branch) throw new NotFoundException('الفرع غير موجود');
    return branch;
  }

  /**
   * One person's custodies across the branches the caller may see, open ones first, with what is still in their
   * hands: the amount less the expenses they logged that nobody refused.
   */
  async custodiesOf(actor: CashActor, recipientId: string) {
    let branchFilter: Prisma.CustodyWhereInput = {};
    if (!actor.permissions.includes('cash.all_branches')) {
      const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { branchId: true } });
      branchFilter = { branchId: me?.branchId ?? '__none__' };
    }
    const rows = await this.prisma.custody.findMany({
      where: { recipientId, ...branchFilter },
      orderBy: [{ status: 'asc' }, { issuedAt: 'desc' }],
      take: 100,
      select: { ...CUSTODY_ROW, branch: { select: { id: true, name: true } } },
    });
    const logged = (row: (typeof rows)[number]) => row.expenses.filter((expense) => !expense.voidedAt).reduce((sum, expense) => sum + toHalalas(expense.amount), 0);
    // Cash collected and income taken on the bus are in the holder's hands too, until the settlement.
    const items = (await this.withCrewMoney(rows)).map((row) => ({
      ...row,
      code: custodyCode(row.number),
      remaining: row.status === 'OPEN' ? toSar(toHalalas(row.amount) - logged(row) + toHalalas(row.heldCollected) + toHalalas(row.heldIncome)) : 0,
    }));
    const open = items.filter((row) => row.status === 'OPEN');
    return {
      items,
      summary: {
        openCount: open.length,
        openAmount: toSar(open.reduce((sum, row) => sum + toHalalas(row.amount), 0)),
        inHand: toSar(open.reduce((sum, row) => sum + toHalalas(row.remaining), 0)),
        totalIssued: toSar(items.reduce((sum, row) => sum + toHalalas(row.amount), 0)),
        totalSpent: toSar(items.filter((row) => row.status === 'SETTLED').reduce((sum, row) => sum + toHalalas(row.spentAmount ?? 0), 0)),
      },
      // Branches seen by the caller: a custody elsewhere is not shown, and the page says so.
      limitedToBranch: !actor.permissions.includes('cash.all_branches'),
    };
  }

  /**
   * Cash paid out of, or back into, today's drawer for HR: an advance, its repayment, or a salary. It takes the
   * branch lock like every other drawer write, and money out cannot exceed what the drawer should hold.
   */
  async hrMovement(tx: Db, actor: CashActor, branchId: string, type: 'ADVANCE_ISSUE' | 'ADVANCE_REPAYMENT' | 'SALARY_PAYMENT', amount: number, link: { advanceId?: string; employeeId?: string }) {
    if (!actor.permissions.includes('cash.operate')) throw new ForbiddenException('الصرف من الصندوق يحتاج صلاحية تشغيل الصندوق');
    await this.assertBranchAccess(actor, branchId);
    const branch = await this.lockBranch(tx, branchId);
    if (!branch.isActive) throw new ConflictException('هذا الفرع موقوف');
    const session = await this.drawerFor(tx, actor, branch);
    if (type !== 'ADVANCE_REPAYMENT') {
      const { spendable: expected } = await this.spendableOf(tx, session);
      if (toHalalas(amount) > expected) throw new ConflictException(`المبلغ أكبر من الرصيد المتوقع في صندوق ${branch.name} (${formatSar(toSar(expected))})`);
    }
    await tx.cashMovement.create({ data: { sessionId: session.id, type, amount, ...link, createdById: actor.userId, createdByName: actor.name ?? null } });
    return session;
  }

  /** The assigned branch is read from the database, so moving an employee applies immediately. */
  async assertBranchAccess(actor: CashActor, branchId: string) {
    if (actor.permissions.includes('cash.all_branches')) return;
    const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { branchId: true } });
    if (me?.branchId !== branchId) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
  }
}
