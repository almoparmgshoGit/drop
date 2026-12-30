import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Branch, CashHandover, CashMovementType, CashSession, Prisma } from '@prisma/client';
import { BookingEventsService } from '../../common/services/booking-events.service';
import { InvoiceLedgerService } from '../../common/services/invoice-ledger.service';
import { formatSar, NotificationsService } from '../../common/services/notifications.service';
import { PrismaService } from '../../common/services/prisma.service';
import { RedisService } from '../../common/services/redis.service';
import { forgetCityAccess } from '../auth/jwt.strategy';
import { halalas, paymentFigures } from '../../common/utils/payment.util';
import { startOfRiyadhMonth } from '../../common/utils/time.util';
import { toHalalas, toSar } from '../bookings/bookings.service';
import { EXTRA_RANKS_SELECT, permissionsOf } from '../../common/permissions';
import { assertBranchInCity, assertCity, cityWhereForBranch } from '../../common/utils/city-scope.util';
import { assertBranchInScope, branchIdWhere, isWide, scopeFor, seesEveryCity, tripWhere } from '../../common/utils/permission-scope.util';
import { actorCityAccess, branchBoxName, cityBoxOf, ensureBranchBox, ensureCashierBox } from './cash-box.util';
import { CloseSessionDto, HandOverDto, IssueCustodyDto, ReceiveHandoverDto, OpenCashierBoxDto, OpenSessionDto, SaveBranchDto, SettleCustodyDto, UpdateBranchDto } from './cash.dto';

type Db = Prisma.TransactionClient;

/** The cash permissions whose «مدينته» lets an employee work in every branch of their cities. */
const CASH_ACCESS_KEYS = ['cash.view', 'cash.operate', 'custody.issue', 'custody.settle'];

/** Refused to anyone but the owner (an admin or cities.all) who sets Branch.seesOnlineBookings. */
const ONLINE_BOOKINGS_OWNER_ONLY = 'رؤية حجوزات التطبيق والموقع يحددها المالك فقط';

export interface CashActor {
  userId: string;
  role: string;
  name?: string | null;
  permissions: string[];
  /** Set by the JWT strategy: what they hold in any program, and their cities (null = every city). */
  allPermissions?: string[];
  cityIds?: string[] | null;
  cityBranchIds?: string[] | null;
  /** Set by the JWT strategy: the permissions held «مدينته» in this program, and the employee's own branch. */
  cityPermissions?: string[];
  branchId?: string | null;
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
const HOLDER_FIELDS = { id: true, name: true, role: true, extraPermissions: true, revokedPermissions: true, canSupervise: true, canDrive: true, rank: { select: { permissions: true, canSupervise: true, canDrive: true, job: { select: { permissions: true } } } }, extraRanks: EXTRA_RANKS_SELECT } satisfies Prisma.UserSelect;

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
  cityFunding: toSar(balance.cityFunding),
  cityTransfers: toSar(balance.cityTransfers),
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
  issuedSession: { select: { kind: true, holderName: true } },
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
    private redis: RedisService,
  ) {}

  /**
   * Whether the employee holds one of these permissions «مدينته» (every branch of their cities) or reaches every city.
   * Replaces the old cash.all_branches (2026-12-13): without it, their own branch only.
   */
  private cityWide(actor: CashActor, keys: string | string[]) {
    return isWide(scopeFor(actor, keys));
  }

  // ---------------------------------------------------------------- branches

  /**
   * Drawers the caller can open; with forAdministration, the branches a branch or employee manager administers. Behaviour
   * change (2026-12-13): branches.manage / employees.manage reach their own branch only, every branch of their cities when
   * held «مدينته» — never every branch on their own. forCollections: the branches the collection pages may filter by, which
   * follow the collection permissions' own level, not the drawer's (cash.view).
   */
  async listBranches(actor: CashActor, forAdministration = false, cityId?: string, forCollections = false) {
    const administers = forAdministration && ['branches.manage', 'employees.manage'].some((p) => actor.permissions.includes(p));
    const include = { cityRef: { select: { id: true, name: true, code: true, kind: true } } } satisfies Prisma.BranchInclude;
    const keys = forCollections ? ['collections.view', 'collections.uncollected_decide'] : administers ? ['branches.manage', 'employees.manage', 'cash.view'] : ['cash.view'];
    if (this.cityWide(actor, keys)) {
      // «كل الفروع» reaches every branch of the employee's own cities, unless they hold every city.
      const limit = await actorCityAccess(this.prisma, actor);
      if (cityId) assertCity(limit, cityId);
      return this.prisma.branch.findMany({ where: { ...cityWhereForBranch(limit), ...(cityId && { cityId }) }, include, orderBy: [{ isActive: 'desc' }, { name: 'asc' }] });
    }
    const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { branch: { include } } });
    return me?.branch && (!cityId || me.branch.cityId === cityId) ? [me.branch] : [];
  }

  /** A new branch belongs to a city (the caller's own when they hold only one and send none), and gets its box «صندوق <name>». */
  async createBranch(dto: SaveBranchDto, actor?: CashActor) {
    if (dto.seesOnlineBookings && actor && !seesEveryCity(actor)) throw new ForbiddenException(ONLINE_BOOKINGS_OWNER_ONLY);
    const { cityId: requested, ...data } = dto;
    const created = await this.prisma.$transaction(async (tx) => {
      const limit = actor ? await actorCityAccess(tx, actor) : null;
      const cityId = requested ?? (limit && !limit.all && limit.cityIds.length ? limit.cityIds[0] : undefined);
      let cityName: string | undefined;
      if (cityId) {
        if (limit) assertCity(limit, cityId);
        const city = await tx.city.findUnique({ where: { id: cityId }, select: { name: true, status: true } });
        if (!city) throw new NotFoundException('المدينة غير موجودة');
        if (city.status !== 'ACTIVE') throw new ConflictException('هذه المدينة موقوفة');
        cityName = city.name;
      }
      // The free-text city stays the operational scope (trips by city name), kept in step with the city it belongs to.
      const branch = await tx.branch.create({ data: { ...data, ...(cityId && { cityId, city: cityName }) } });
      await ensureBranchBox(tx, branch);
      return branch;
    }, TX_OPTIONS);
    // Every city's branch list changed: the cached city access of every user is stale.
    await forgetCityAccess(this.redis);
    return created;
  }

  async updateBranch(id: string, dto: UpdateBranchDto, actor?: CashActor) {
    const { cityId, ...data } = dto;
    let moved = false;
    const result = await this.prisma.$transaction(async (tx) => {
      const branch = await this.lockBranch(tx, id);
      const limit = actor ? await actorCityAccess(tx, actor) : null;
      if (limit) assertCity(limit, branch.cityId);
      // branches.manage reaches the employee's own branch, every branch of their cities when held «مدينته».
      if (actor) assertBranchInScope(scopeFor(actor, 'branches.manage'), id);
      // Whether the branch sees the app / website bookings is the owner's call alone.
      if (actor && dto.seesOnlineBookings !== undefined && dto.seesOnlineBookings !== branch.seesOnlineBookings && !seesEveryCity(actor)) {
        throw new ForbiddenException(ONLINE_BOOKINGS_OWNER_ONLY);
      }
      if (dto.isActive === false) {
        const [openSessions, openCustodies] = await Promise.all([
          tx.cashSession.count({ where: { branchId: id, status: 'OPEN' } }),
          tx.custody.count({ where: { branchId: id, status: 'OPEN' } }),
        ]);
        if (openSessions) throw new ConflictException('أقفل صندوق الفرع قبل إيقافه');
        if (openCustodies) throw new ConflictException('سوِّ عهد الفرع المفتوحة قبل إيقافه');
      }
      let move: { cityId: string; city: string } | undefined;
      if (cityId && cityId !== branch.cityId) {
        if (limit) assertCity(limit, cityId);
        const city = await tx.city.findUnique({ where: { id: cityId }, select: { name: true, status: true } });
        if (!city) throw new NotFoundException('المدينة غير موجودة');
        if (city.status !== 'ACTIVE') throw new ConflictException('هذه المدينة موقوفة');
        // Its money belongs to one city at a time: nothing may be open or on its way when it moves.
        const [openSessions, pending] = await Promise.all([
          tx.cashSession.count({ where: { branchId: id, status: 'OPEN' } }),
          tx.cashRemittance.count({ where: { status: 'PENDING', OR: [{ branchId: id }, { toBranchId: id }] } }),
        ]);
        if (openSessions) throw new ConflictException('أقفل صناديق الفرع المفتوحة قبل نقله إلى مدينة أخرى');
        if (pending) throw new ConflictException('للفرع تحويلات بانتظار الاستلام، استلمها أو اسحبها قبل نقله إلى مدينة أخرى');
        move = { cityId, city: city.name };
      }
      const updated = await tx.branch.update({ where: { id }, data: { ...data, ...move } });
      const box = await ensureBranchBox(tx, updated);
      // A box still under its default name follows the branch's new name.
      if (data.name && data.name !== branch.name && box.name === branchBoxName(branch.name)) await tx.cashBox.update({ where: { id: box.id }, data: { name: branchBoxName(data.name) } });
      moved = !!move || (data.code !== undefined && data.code !== branch.code);
      return updated;
    }, TX_OPTIONS);
    if (moved) await forgetCityAccess(this.redis);
    return result;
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
    const shownBoxes = manages || this.cityWide(actor, 'cash.view') ? cashierBoxes : cashierBoxes.filter((box) => box.holderId === actor.userId);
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
    const city = await this.prisma.city.findUnique({ where: { id: branch.cityId }, select: { id: true, name: true, code: true } });
    const registry = await ensureBranchBox(this.prisma, branch);
    const cityBox = await cityBoxOf(this.prisma, branch.cityId);
    const safe = await this.branchSafeBalance(this.prisma, branchId);
    const cap = registry.cashCap === null ? null : toHalalas(registry.cashCap);
    const [fundings, outgoing, lastTransfer] = await Promise.all([
      this.prisma.cashRemittance.findMany({ where: { kind: 'CITY_TO_BRANCH', toBranchId: branchId, status: 'PENDING' }, orderBy: { createdAt: 'asc' } }),
      this.prisma.cashRemittance.findMany({ where: { branchId, status: 'PENDING' }, orderBy: { createdAt: 'asc' } }),
      this.prisma.cashRemittance.findFirst({ where: { branchId, status: { not: 'CANCELLED' } }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
    ]);
    const transferRow = (row: (typeof fundings)[number]) => ({
      id: row.id,
      serial: row.serial ?? `TR-${String(row.number).padStart(4, '0')}`,
      kind: row.kind,
      method: row.method,
      amount: Number(row.amount),
      note: row.note,
      createdById: row.createdById,
      createdByName: row.createdByName,
      createdAt: row.createdAt,
    });
    return {
      branch,
      /** «صندوق <branch>»: the branch's main box as the pages name it. */
      mainBoxName: branchBoxName(branch.name),
      city,
      /** The branch's box in the registry with its live balance: the open drawer's expected cash, else the safe after the last closing. */
      box: {
        id: registry.id,
        name: registry.name,
        status: registry.status,
        responsibleId: registry.responsibleId,
        cashCap: cap === null ? null : toSar(cap),
        balance: toSar(safe.balance),
        open: safe.open,
        overCap: cap !== null && safe.balance > cap,
        nearCap: cap !== null && safe.balance <= cap && safe.balance >= cap * 0.8,
        lastTransferAt: lastTransfer?.createdAt ?? null,
      },
      cityBox: { id: cityBox.id, name: cityBox.name },
      /** Fundings the city box sent here, waiting for the treasurer to count and receive them into today's open drawer. */
      pendingFundings: fundings.map((row) => ({ ...transferRow(row), fromName: cityBox.name })),
      /** What this branch sent and is still on its way (to the city box, the owner or the bank). */
      outgoingTransfers: outgoing.map(transferRow),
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
    const branch = await this.visibleBranch(actor, branchId);
    const where = { branchId };
    const [items, total] = await Promise.all([
      this.prisma.custody.findMany({ where, select: CUSTODY_ROW, orderBy: { number: 'desc' }, skip: (page - 1) * limit, take: limit }),
      this.prisma.custody.count({ where }),
    ]);
    // Oldest first, because that is the one the page asks to settle next.
    const open = await this.prisma.custody.findMany({ where: { branchId, status: 'OPEN' }, select: CUSTODY_ROW, orderBy: { number: 'asc' }, take: 50 });
    return {
      items: await this.withBoxLabels(await this.withCrewMoney(items), () => branch.name),
      open: await this.withBoxLabels(await this.withCrewMoney(open), () => branch.name),
      total,
      page,
      limit,
    };
  }

  /**
   * Names the box each custody was issued from («الصندوق»): the branch's box, a cashier's box, or the city box when it is a
   * shortage on a city funding or a city box count charged to its responsible person.
   */
  private async withBoxLabels<T extends { id: string; issuedSession: { kind: string; holderName: string | null } }>(rows: T[], branchNameOf: (row: T) => string) {
    const ids = rows.map((row) => row.id);
    const [fundings, counts] = ids.length
      ? await Promise.all([
          this.prisma.cashRemittance.findMany({ where: { shortageCustodyId: { in: ids }, kind: 'CITY_TO_BRANCH' }, select: { shortageCustodyId: true, fromBoxId: true } }),
          this.prisma.cityBoxCount.findMany({ where: { custodyId: { in: ids } }, select: { custodyId: true, box: { select: { name: true } } } }),
        ])
      : [[], []];
    const fundingBoxes = await this.prisma.cashBox.findMany({ where: { id: { in: fundings.map((row) => row.fromBoxId).filter((id): id is string => !!id) } }, select: { id: true, name: true } });
    const cityLabel = new Map<string, string>([
      ...fundings.map((row) => [row.shortageCustodyId!, fundingBoxes.find((box) => box.id === row.fromBoxId)?.name ?? 'صندوق المدينة'] as [string, string]),
      ...counts.map((row) => [row.custodyId!, row.box.name] as [string, string]),
    ]);
    return rows.map((row) => ({
      ...row,
      box: cityLabel.get(row.id) ?? (row.issuedSession.kind === 'CASHIER' ? `صندوق ${row.issuedSession.holderName ?? 'الكاشير'}` : branchBoxName(branchNameOf(row))),
    }));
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
  /**
   * Behaviour change (2026-12-13): held to the caller's reach — a named branch is checked; without one, the employees of
   * the branches custody.issue reaches (their own, their cities' when held «مدينته») plus drivers and staff with no branch
   * who crew their cities' trips; trips are their cities' (tripWhere). No actor (internal): everything, as before.
   */
  async custodyOptions(branchId?: string, actor?: CashActor) {
    const since = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
    if (actor && branchId) await this.assertBranchAccess(actor, branchId);
    const scope = actor ? scopeFor(actor, ['custody.issue', ...CASH_ACCESS_KEYS]) : ({ kind: 'ALL' } as const);
    const reachTrips = actor ? tripWhere(actor) : {};
    const staffWhere: Prisma.UserWhereInput = branchId
      ? { branchId }
      : scope.kind === 'ALL'
        ? {}
        : {
            OR: [
              branchIdWhere(scope),
              // Crew with no branch (drivers, supervisors) on the caller's cities' trips.
              { branchId: null, OR: [{ tripDrivers: { some: { trip: reachTrips } } }, { tripSupervisors: { some: { trip: reachTrips } } }] },
            ],
          };
    const [recipients, trips] = await Promise.all([
      this.prisma.user.findMany({
        where: { role: { not: 'PASSENGER' }, NOT: { driverProfile: { is: { isActive: false } } }, ...staffWhere },
        select: { id: true, name: true, phone: true, rank: { select: { job: { select: { name: true } } } } },
        orderBy: { name: 'asc' },
        take: 500,
      }),
      this.prisma.trip.findMany({
        where: { tripStatus: { not: 'CANCELLED' }, departureTime: { gte: since }, ...reachTrips },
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
        await this.notifications.toStaff(tx, 'CASH_OPENING_CHANGED', ['cash.view'], {
          senderName: actor.name ?? 'موظف',
          branchName: branch.name,
          amount: formatSar(dto.openingBalance),
          carriedAmount: formatSar(carried!),
        }, { exceptUserId: actor.userId, branchId });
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
  async openCashierBox(actor: CashActor, branchId: string, dto: OpenCashierBoxDto) {
    await this.assertBranchAccess(actor, branchId);
    return this.prisma.$transaction(async (tx) => {
      const branch = await this.lockBranch(tx, branchId);
      if (!branch.isActive) throw new ConflictException('هذا الفرع موقوف');
      if (!this.managesBranch(actor, branch)) throw new ForbiddenException('يفتح صناديق الكاشير مدير الفرع');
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
      // The cashier's box in the registry «كاشير <name> — <branch>», for its caps and limits and the boxes tree.
      await ensureCashierBox(tx, branch, { id: holder.id, name: holder.name });
      return box;
    }, TX_OPTIONS);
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
      // Drawers the transfers by amount already paid for stop waiting (so the list stays short and the alert quiet).
      await this.coverDrawers(tx, found.branchId);
      // Cash left in closed drawers too long, or too much of it, is the owner's to chase: only while the safe still holds it.
      const waiting = await this.unremittedSessions(tx, found.branchId);
      const safe = await this.branchSafeBalance(tx, found.branchId);
      const total = Math.min(waiting.reduce((sum, row) => sum + row.net, 0), safe.balance);
      const oldest = waiting.find((row) => row.net > 0)?.businessDate;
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
      // Someone who is both the cashier and the treasurer receives their own handover only with cash.self_receive.
      if (handover.cashierId === actor.userId && !actor.permissions.includes('cash.self_receive')) throw new ForbiddenException('لا يستلم الكاشير تسليمه بنفسه إلا بصلاحية «استلام تسليمه أو تحويله بنفسه»');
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
    const all = this.managesBranch(actor, branch) || this.cityWide(actor, 'cash.view');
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
      await this.notifications.toStaff(tx, 'CASH_CLOSING_DIFFERENCE', ['cash.view'], {
        senderName: actor.name ?? 'موظف',
        branchName: session.kind === 'CASHIER' ? `${branch.name} — صندوق ${session.holderName ?? 'الكاشير'}` : branch.name,
        businessDate: dateOnly(session.businessDate),
        differenceAmount: `${difference > 0 ? '+' : '-'}${formatSar(toSar(Math.abs(difference)))}`,
      }, { exceptUserId: actor.userId, branchId: branch.id });
    }
    return closed;
  }

  /** Whether this person may read a box's movements: its own cashier, the branch's manager, or someone over every branch. */
  async assertMayReadBox(actor: CashActor, sessionId: string) {
    const session = await this.prisma.cashSession.findUnique({ where: { id: sessionId }, include: { branch: { select: { managerId: true } } } });
    if (!session) throw new NotFoundException('الصندوق غير موجود');
    await this.assertBranchAccess(actor, session.branchId);
    if (session.kind === 'CASHIER' && session.holderId === actor.userId) return;
    if (this.cityWide(actor, 'cash.view') || this.managesBranch(actor, session.branch)) return;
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
    await this.assertMayTakeCash(tx, actor.userId);
    const branch = await this.lockBranch(tx, branchId);
    return this.drawerFor(tx, actor, branch, true);
  }

  /** «إيقاف القبض النقدي» (تتبع الأموال): a manager stopped this employee from taking new cash until it is lifted. */
  async assertMayTakeCash(db: Db, userId: string) {
    const user = await db.user.findUnique({ where: { id: userId }, select: { cashBlockedAt: true, cashBlockedReason: true } });
    if (user?.cashBlockedAt) throw new ForbiddenException(`القبض النقدي موقوف عليك${user.cashBlockedReason ? ` (${user.cashBlockedReason})` : ''}. سلّم ما عندك لأمين الصندوق واطلب من المدير رفع الإيقاف`);
  }

  /**
   * Cash handed back for a cancelled booking. Every refund already made in any other way counts
   * against what the customer paid, so the same money cannot be refunded twice.
   * credited: a held amount («معلّق للعميل») handed back, whose credit note was issued when it was held.
   */
  async recordBookingRefund(tx: Db, actor: CashActor, input: { branchId: string; bookingId: string; amount: number; credited?: boolean }) {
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
    const unrefunded = received + wallet - halalas(booking.refundAmount ?? 0) - halalas(booking.externalRefunded) - halalas(booking.heldForCustomer) - cashRefunded;
    const refundable = Math.min(await this.netCashOf(tx, booking.id), unrefunded);
    const amount = toHalalas(input.amount);
    if (amount <= 0 || amount > refundable) {
      throw new BadRequestException(`الحد الأقصى للاسترداد النقدي من هذا الحجز ${formatSar(toSar(Math.max(0, refundable)))}`);
    }
    const { spendable: expected } = await this.spendableOf(tx, session);
    if (amount > expected) throw new ConflictException(`المبلغ أكبر من الرصيد المتوقع في الصندوق (${formatSar(toSar(expected))})`);

    await this.addMovement(tx, actor, session.id, 'BOOKING_REFUND', input.amount, { bookingId: booking.id });
    if (!input.credited) await this.invoices.credit(tx, { bookingId: booking.id, amount, reason: 'استرداد نقدي', actorId: actor.userId });
    return session;
  }

  /** Cash handed back for a cancelled hotel-only stay, from the employee's box: never more than the cash taken for it. */
  async recordStayRefund(tx: Db, actor: CashActor, input: { branchId: string; stayBookingId: string; amount: number }) {
    const branch = await this.lockBranch(tx, input.branchId);
    const session = await this.drawerFor(tx, actor, branch, true);
    const amount = toHalalas(input.amount);
    const refundable = await this.netCashOfStay(tx, input.stayBookingId);
    if (amount <= 0 || amount > refundable) throw new BadRequestException(`الحد الأقصى للاسترداد النقدي من هذا الحجز ${formatSar(toSar(Math.max(0, refundable)))}`);
    const { spendable: expected } = await this.spendableOf(tx, session);
    if (amount > expected) throw new ConflictException(`المبلغ أكبر من الرصيد المتوقع في الصندوق (${formatSar(toSar(expected))})`);
    await this.addMovement(tx, actor, session.id, 'BOOKING_REFUND', input.amount, { stayBookingId: input.stayBookingId });
    return session;
  }

  // ---------------------------------------------------------------- internals

  addMovement(tx: Db, actor: CashActor, sessionId: string, type: CashMovementType, amount: number, link: { custodyId?: string; bookingId?: string; stayBookingId?: string }) {
    return tx.cashMovement.create({ data: { sessionId, type, amount, ...link, createdById: actor.userId, createdByName: actor.name ?? null } });
  }

  /**
   * The expected balance, in riyals, of each open drawer among these branches that the caller could read on the cash
   * page (cash.view, and the branch is theirs unless cash.view is «مدينته»). Branches left out are closed or not
   * the caller's to see.
   */
  async openDrawerBalances(actor: CashActor, branchIds: string[]) {
    const balances = new Map<string, number>();
    if (!actor.permissions.includes('cash.view') || branchIds.length === 0) return balances;
    let visible = branchIds;
    if (!this.cityWide(actor, 'cash.view')) {
      const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { branchId: true } });
      visible = branchIds.filter((id) => id === me?.branchId);
    } else {
      const limit = await actorCityAccess(this.prisma, actor);
      if (!limit.all) visible = branchIds.filter((id) => limit.branchIds.includes(id));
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
    // Cash from the city box (a funding received, or a withdrawn transfer put back) and cash sent to it or to the bank
    // out of the open drawer. Older drawers have neither, so their balance is unchanged.
    const cityFunding = sum('CITY_FUNDING_IN');
    const cityTransfers = sum('CITY_TRANSFER_OUT');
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
      cityFunding,
      cityTransfers,
      expected:
        opening + receipts - refunds - custodyIssued + custodyReturned - advancesIssued + advancesRepaid - salariesPaid - expensesPaid - remitted - cashierFloats + cashierHandovers - handedOver + vouchersIn - vouchersOut + tripIncome + cityFunding - cityTransfers,
    };
  }

  // ---------------------------------------------------------------- remittances and fixed expenses

  /**
   * What a closed drawer added on its day, in halalas: counted less opening, with cash moved between boxes put back. A
   * remittance or a transfer by amount out of it (REMITTANCE_OUT / CITY_TRANSFER_OUT) is accounted for by its own transfer
   * (see transferCredit), and a city funding into it (CITY_FUNDING_IN) is float, not takings, so it is taken off. Only a
   * reversal of a branch transfer coming back stays in: that cash is the branch's to remit again.
   */
  async sessionNet(db: Db, session: Pick<CashSession, 'id' | 'openingBalance' | 'countedCash'>) {
    const types: CashMovementType[] = ['REMITTANCE_OUT', 'REMITTANCE_RETURN', 'CITY_TRANSFER_OUT'];
    const [groups, fundings] = await Promise.all([
      db.cashMovement.groupBy({ by: ['type'], where: { sessionId: session.id, type: { in: types } }, _sum: { amount: true } }),
      db.cashMovement.findMany({ where: { sessionId: session.id, type: 'CITY_FUNDING_IN' }, select: { amount: true, remittanceId: true } }),
    ]);
    const sum = (type: CashMovementType) => toHalalas(groups.find((group) => group.type === type)?._sum.amount ?? 0);
    const linked = [...new Set(fundings.map((row) => row.remittanceId).filter((id): id is string => !!id))];
    const returned = new Set(
      linked.length
        ? (await db.cashRemittance.findMany({ where: { id: { in: linked }, kind: 'CITY_TO_BRANCH', reversesId: { not: null } }, select: { id: true } })).map((row) => row.id)
        : [],
    );
    const float = fundings.filter((row) => !row.remittanceId || !returned.has(row.remittanceId)).reduce((total, row) => total + toHalalas(row.amount), 0);
    return toHalalas(session.countedCash ?? 0) - toHalalas(session.openingBalance) + sum('REMITTANCE_OUT') - sum('REMITTANCE_RETURN') + sum('CITY_TRANSFER_OUT') - float;
  }

  /**
   * What the branch's transfers carried beyond the drawers linked to them, in halalas («رصيد التوريد غير المربوط»). A
   * transfer by amount links no drawer when sent, so its whole amount is credit until coverDrawers links the oldest drawers
   * it paid for; a drawer transfer carries its drawers less any credit left (≤ 0). Withdrawn transfers and reversals of a
   * city funding do not count. Never negative while the books are consistent.
   */
  async transferCredit(db: Db, branchId: string) {
    const since = new Date(`${await this.remittancesSince(db)}T00:00:00Z`);
    const where: Prisma.CashRemittanceWhereInput = { branchId, status: { not: 'CANCELLED' }, reversesId: null, createdAt: { gte: since } };
    const [sent, linked] = await Promise.all([
      db.cashRemittance.aggregate({ where, _sum: { amount: true } }),
      db.remittedSession.aggregate({ where: { remittance: where }, _sum: { amount: true } }),
    ]);
    return toHalalas(sent._sum.amount ?? 0) - toHalalas(linked._sum.amount ?? 0);
  }

  /**
   * The branch's closed drawers with no transfer yet, oldest first, and how far the transfer credit reaches: the longest
   * run of oldest drawers whose nets add up to no more than the credit is already paid for (`covered`), and what credit is
   * left over (`leftover`) has paid part of the next drawer.
   */
  private async drawerCoverage(db: Db, branchId: string) {
    const since = await this.remittancesSince(db);
    const sessions = await db.cashSession.findMany({
      // Main boxes only: a cashier's box hands its cash to the main box when it closes.
      where: { branchId, kind: 'MAIN', status: 'CLOSED', remittedIn: null, businessDate: { gte: new Date(`${since}T00:00:00Z`) } },
      orderBy: [{ businessDate: 'asc' }, { openedAt: 'asc' }],
      select: { id: true, businessDate: true, openingBalance: true, countedCash: true },
    });
    const rows = await Promise.all(sessions.map(async (session) => ({ id: session.id, businessDate: dateOnly(session.businessDate), net: await this.sessionNet(db, session) })));
    const credit = await this.transferCredit(db, branchId);
    let covered = 0;
    let coveredSum = 0;
    let running = 0;
    rows.forEach((row, index) => {
      running += row.net;
      if (running <= credit) {
        covered = index + 1;
        coveredSum = running;
      }
    });
    return { rows, covered, leftover: credit - coveredSum };
  }

  /**
   * Links the drawers the branch's transfers by amount already paid for (drawerCoverage) to its latest transfer, so they
   * stop showing as waiting. Runs under the branch lock after a transfer by amount, a withdrawal and a main box closing.
   */
  async coverDrawers(tx: Db, branchId: string) {
    const { rows, covered } = await this.drawerCoverage(tx, branchId);
    if (!covered) return;
    const since = new Date(`${await this.remittancesSince(tx)}T00:00:00Z`);
    const target = await tx.cashRemittance.findFirst({
      where: { branchId, status: { not: 'CANCELLED' }, reversesId: null, createdAt: { gte: since } },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    if (!target) return;
    await tx.remittedSession.createMany({ data: rows.slice(0, covered).map((row) => ({ sessionId: row.id, remittanceId: target.id, amount: toSar(row.net) })) });
  }

  /** The first day whose closed drawers are expected to be remitted; drawers from before the remittances began are left alone. */
  async remittancesSince(db: Db = this.prisma) {
    const stored = await db.setting.findUnique({ where: { key: REMITTANCES_SINCE_KEY } });
    if (stored) return stored.value;
    const since = `${riyadhToday().slice(0, 7)}-01`;
    await db.setting.upsert({ where: { key: REMITTANCES_SINCE_KEY }, create: { key: REMITTANCES_SINCE_KEY, value: since }, update: {} });
    return since;
  }

  /**
   * A branch's closed drawers still waiting to be remitted, oldest first, each with what it still carries (halalas): `net`
   * is less what transfers by amount already paid of it, `fullNet` is what it added that day. Drawers the transfers by
   * amount paid for in full are left out even before coverDrawers links them.
   */
  async unremittedSessions(db: Db, branchId: string) {
    const { rows, covered, leftover } = await this.drawerCoverage(db, branchId);
    const waiting = rows.slice(covered).map((row) => ({ ...row, fullNet: row.net }));
    if (waiting.length && leftover !== 0) waiting[0] = { ...waiting[0], net: waiting[0].net - leftover };
    return waiting;
  }

  /**
   * Remittances made after `closedAt` with no drawer open: their cash never passed through a drawer movement. Only what a
   * branch sent counts (branchId is set on branch-origin transfers only); a transfer out of an open drawer moved through it.
   */
  private async remittedWhileClosed(db: Db, branchId: string, closedAt: Date) {
    const rows = await db.cashRemittance.findMany({
      where: { branchId, createdAt: { gt: closedAt }, status: { not: 'CANCELLED' } },
      select: { id: true, amount: true },
    });
    if (!rows.length) return 0;
    const moved = new Set(
      (await db.cashMovement.findMany({ where: { remittanceId: { in: rows.map((row) => row.id) }, type: { in: ['REMITTANCE_OUT', 'CITY_TRANSFER_OUT'] } }, select: { remittanceId: true } })).map(
        (row) => row.remittanceId,
      ),
    );
    return rows.filter((row) => !moved.has(row.id)).reduce((sum, row) => sum + toHalalas(row.amount), 0);
  }

  /**
   * What the branch's box holds now, in halalas: the open main drawer's expected cash, else the safe after the last closing
   * (what it counted less what was remitted since, exactly what the next opening expects). Cashier boxes are apart.
   */
  async branchSafeBalance(db: Db, branchId: string) {
    const last = await db.cashSession.findFirst({ where: { branchId, kind: 'MAIN' }, orderBy: { openedAt: 'desc' } });
    if (!last) return { balance: 0, open: false, sessionId: null as string | null };
    if (last.status === 'OPEN') return { balance: (await this.balanceOf(db, last)).expected, open: true, sessionId: last.id };
    const remitted = last.closedAt ? await this.remittedWhileClosed(db, branchId, last.closedAt) : 0;
    return { balance: toHalalas(last.countedCash ?? 0) - remitted, open: false, sessionId: last.id };
  }

  /**
   * Cash out of today's open main drawer to the city box or the bank (التوريد بالمبلغ), under the branch lock. It cannot
   * exceed what the drawer may still pay out. Returns the drawer.
   */
  cityTransferMovement(tx: Db, actor: CashActor, branchId: string, amount: number, remittanceId: string) {
    return this.ledgerMovement(tx, actor, branchId, 'CITY_TRANSFER_OUT', amount, { remittanceId });
  }

  /** Cash into today's open main drawer from the city box: a funding received, or a withdrawn transfer put back. */
  fundingMovement(tx: Db, actor: CashActor, branchId: string, amount: number, remittanceId: string) {
    return this.ledgerMovement(tx, actor, branchId, 'CITY_FUNDING_IN', amount, { remittanceId });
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
    type: 'EXPENSE_PAYMENT' | 'EXPENSE_REVERSAL' | 'REMITTANCE_OUT' | 'REMITTANCE_RETURN' | 'CITY_TRANSFER_OUT' | 'CITY_FUNDING_IN',
    amount: number,
    link: { fixedPaymentId?: string; remittanceId?: string },
    session?: CashSession,
  ) {
    const branch = await this.lockBranch(tx, branchId);
    // Rent and remittances are the manager's, so they go through the main box only.
    const drawer = session ?? (await this.currentMain(tx, branchId));
    if (type === 'EXPENSE_PAYMENT' || type === 'REMITTANCE_OUT' || type === 'CITY_TRANSFER_OUT') {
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
    /** The box policy: when cashierTripOnly is on, a cashier's box pays trip expenses only (no tripId → refused). */
    options: { tripId?: string | null; cashierTripOnly?: boolean } = {},
  ) {
    if (type === 'EXPENSE_PAYMENT') {
      if (options.cashierTripOnly && drawer.kind === 'CASHIER' && !options.tripId) throw new BadRequestException('صندوق الكاشير يصرف مصاريف الرحلات فقط، اختر الرحلة');
      const { spendable: expected } = await this.spendableOf(tx, drawer);
      if (toHalalas(amount) > expected) throw new ConflictException(`المبلغ أكبر من الرصيد المتوقع في الصندوق (${formatSar(toSar(expected))})`);
    }
    const linked = typeof link === 'string' ? { generalExpenseId: link } : link;
    await tx.cashMovement.create({ data: { sessionId: drawer.id, type, amount, ...linked, createdById: actor.userId, createdByName: actor.name ?? null } });
    return { id: drawer.id, name: drawer.kind === 'CASHIER' ? `صندوق ${drawer.holderName ?? 'الكاشير'}` : branchBoxName(branchName) };
  }

  /** Takes the branch's money lock inside a transaction, for writes that change what its drawers hold. */
  async lockBranchFor(tx: Db, branchId: string) {
    return this.lockBranch(tx, branchId);
  }

  /**
   * The cash still in the drawers for a booking, in halalas. An edit moves cash to the booking that replaces it on paper only
   * (its drawer movement is never rewritten), so what came with an edit counts here and what left with one does not.
   */
  async netCashOf(db: Db, bookingId: string) {
    const [groups, carried] = await Promise.all([
      db.cashMovement.groupBy({ by: ['type'], where: { bookingId }, _sum: { amount: true } }),
      db.bookingCollection.aggregate({ where: { bookingId, method: 'CASH', carriedBookingId: { not: null } }, _sum: { amount: true } }),
    ]);
    const sum = (type: CashMovementType) => toHalalas(groups.find((group) => group.type === type)?._sum.amount ?? 0);
    return sum('BOOKING_RECEIPT') - sum('BOOKING_REFUND') + toHalalas(carried._sum.amount ?? 0);
  }

  /** The cash still in the drawers for a hotel-only stay, in halalas. */
  async netCashOfStay(db: Db, stayBookingId: string) {
    const groups = await db.cashMovement.groupBy({ by: ['type'], where: { stayBookingId }, _sum: { amount: true } });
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
    return this.cityWide(actor, 'cash.operate') || !branch.managerId || branch.managerId === actor.userId;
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

  /** This person's own cashier box open for today, if any: where the booking cash they take goes («إلى صندوقي» in لوحة التشغيل). */
  async ownDrawerToday(userId: string) {
    const own = await this.prisma.cashSession.findFirst({ where: { holderId: userId, kind: 'CASHIER', status: 'OPEN' }, select: { branchId: true, businessDate: true, branch: { select: { name: true } } } });
    if (!own || dateOnly(own.businessDate) !== riyadhToday()) return null;
    return { branchId: own.branchId, branchName: own.branch.name };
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
    if (!this.cityWide(actor, ['custody.issue', 'custody.settle', 'cash.view'])) {
      const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { branchId: true } });
      branchFilter = { branchId: me?.branchId ?? '__none__' };
    } else {
      // «كل الفروع» within the employee's own cities, unless they hold every city.
      const limit = await actorCityAccess(this.prisma, actor);
      if (!limit.all) branchFilter = { branchId: { in: limit.branchIds } };
    }
    const rows = await this.prisma.custody.findMany({
      where: { recipientId, ...branchFilter },
      orderBy: [{ status: 'asc' }, { issuedAt: 'desc' }],
      take: 100,
      select: { ...CUSTODY_ROW, branch: { select: { id: true, name: true } } },
    });
    const logged = (row: (typeof rows)[number]) => row.expenses.filter((expense) => !expense.voidedAt).reduce((sum, expense) => sum + toHalalas(expense.amount), 0);
    // Cash collected and income taken on the bus are in the holder's hands too, until the settlement.
    const items = (await this.withBoxLabels(await this.withCrewMoney(rows), (row) => row.branch.name)).map((row) => ({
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
      limitedToBranch: !this.cityWide(actor, ['custody.issue', 'custody.settle', 'cash.view']),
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
    if (this.cityWide(actor, CASH_ACCESS_KEYS)) {
      // Every branch of the employee's own cities, unless they hold every city.
      assertBranchInCity(await actorCityAccess(this.prisma, actor), branchId);
      return;
    }
    const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { branchId: true } });
    if (me?.branchId !== branchId) throw new ForbiddenException('هذا الفرع خارج نطاق صلاحيتك');
  }
}
