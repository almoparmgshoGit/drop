import { ScopeUser, bookingWhere, branchIdWhere, scopeFor, tripWhere } from '../../common/utils/permission-scope.util';
import { assertMarketerInScope, marketerScopeWhere } from './marketer-scope.util';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { BookingCategory, MarketerKind, MarketerStatus, Prisma } from '@prisma/client';
import * as argon2 from 'argon2';
import { AppSettingsService } from '../../common/services/app-settings.service';
import { PrismaService } from '../../common/services/prisma.service';
import { EXTRA_RANKS_SELECT, MARKETER_JOB_ID, MARKETER_RANK_ID, permissionsOf, RANK_PERMISSIONS_SELECT } from '../../common/permissions';
import { lockTripsWithLinked } from '../../common/utils/linked-seats.util';
import { halalas, netBookingFigures } from '../../common/utils/payment.util';
import { normalizeSaudiPhone } from '../../common/utils/phone.util';
import { compareSeats } from '../../common/utils/seat-label.util';
import { isSinglesSeat, singlesOverflow } from '../../common/utils/singles-seats.util';
import { riyadhDate, riyadhMonth, riyadhMonthRange, startOfRiyadhDay } from '../../common/utils/time.util';
import { BranchBookingsService } from '../branches/branch-bookings.service';
import { assertPeriodOpen } from '../closings/period-lock';
import { MARKETER_HOLD_MINUTES, normalizeMarketerCode, powersOf } from './marketer-booking.util';
import { allocateOldestFirst, assertMarketerUnderCap, custodyLimits, custodyStandings, overCap } from './marketer-custody.util';
import {
  boardedOf,
  COMMISSION_BOOKING_SELECT,
  CommissionTier,
  contractOf,
  ContractSource,
  figureCommission,
  globalTiers,
  monthSeats,
  nextTierOf,
  parseTiers,
  rateFor,
  seatsOf,
  syncCommissions,
  TIERS_KEY,
} from './marketer-commission.util';
import {
  CommissionTierDto,
  DeclineDto,
  HoldRequestDto,
  MarketerDto,
  MarketerEmployeeDto,
  MonthRangeQuery,
  PayoutDto,
  UpdateMarketerDto,
  UpdateMarketerEmployeeDto,
} from './marketers.dto';


export interface MarketerActor extends ScopeUser {
  userId: string;
  role: string;
  name?: string | null;
  branchId?: string | null;
  permissions: string[];
}

const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };
const MAX_OPEN_REQUESTS = 10;
const RECENT_BOOKINGS = 30;
const MAX_STATEMENT_MONTHS = 24;

const BOOKING_SELECT = {
  ...COMMISSION_BOOKING_SELECT,
  bookingReference: true,
  marketerCode: true,
  refundAmount: true,
  externalRefunded: true,
  heldForCustomer: true,
  trip: { select: { ...COMMISSION_BOOKING_SELECT.trip.select, tripCode: true, origin: true, destination: true } },
  user: { select: { name: true, phone: true } },
  payment: { select: { amount: true, walletAmount: true, status: true } },
  collections: { select: { amount: true } },
  cashMovements: { where: { type: 'BOOKING_REFUND' as const }, select: { amount: true } },
  marketerEmployee: { select: { id: true, name: true } },
  marketerApproval: true,
  marketerApprovedByName: true,
  marketerDeclineReason: true,
} satisfies Prisma.BookingSelect;
type MarketerBooking = Prisma.BookingGetPayload<{ select: typeof BOOKING_SELECT }>;

const TRIP_SEATS_SELECT = {
  id: true,
  tripCode: true,
  origin: true,
  destination: true,
  departureTime: true,
  tripStatus: true,
  totalSeats: true,
  availableSeats: true,
  busId: true,
  singlesOverflowPercent: true,
  seats: { select: { seatNumber: true, isBooked: true, heldUntil: true } },
} satisfies Prisma.TripSelect;
type SeatsTrip = Prisma.TripGetPayload<{ select: typeof TRIP_SEATS_SELECT }>;

const MARKETER_INCLUDE = {
  followBranch: { select: { id: true, name: true } },
  employees: { orderBy: [{ status: 'asc' }, { name: 'asc' }], select: { id: true, name: true, phone: true, status: true, notes: true, userId: true, createdAt: true } },
} satisfies Prisma.MarketerInclude;
type FullMarketer = Prisma.MarketerGetPayload<{ include: typeof MARKETER_INCLUDE }>;
type ContractMarketer = ContractSource & { id: string };

/** What the marketer may book themselves from the cashier program. */
export const rightsOf = (row: { bookTrips: boolean; bookPackages: boolean; bookVisits: boolean; bookStays: boolean }) => ({ trips: row.bookTrips, packages: row.bookPackages, visits: row.bookVisits, stays: row.bookStays });
const rightsData = (dto: Pick<UpdateMarketerDto, 'bookTrips' | 'bookPackages' | 'bookVisits' | 'bookStays' | 'allowDirect' | 'allowPrint' | 'allowCollect' | 'custodyLimit' | 'custodyMaxDays' | 'blockBookingOverCap' | 'followBranchId' | 'iban' | 'bankName'>) => ({
  ...(dto.followBranchId !== undefined && { followBranchId: dto.followBranchId || null }),
  ...(dto.iban !== undefined && { iban: dto.iban ? dto.iban.toUpperCase() : null }),
  ...(dto.bankName !== undefined && { bankName: dto.bankName || null }),
  ...(dto.bookTrips !== undefined && { bookTrips: dto.bookTrips }),
  ...(dto.bookPackages !== undefined && { bookPackages: dto.bookPackages }),
  ...(dto.bookVisits !== undefined && { bookVisits: dto.bookVisits }),
  ...(dto.bookStays !== undefined && { bookStays: dto.bookStays }),
  // null puts a power or a cap back on the default (the job's permission, the company's setting).
  ...(dto.allowDirect !== undefined && { allowDirect: dto.allowDirect }),
  ...(dto.allowPrint !== undefined && { allowPrint: dto.allowPrint }),
  ...(dto.allowCollect !== undefined && { allowCollect: dto.allowCollect }),
  ...(dto.custodyLimit !== undefined && { custodyLimit: dto.custodyLimit }),
  ...(dto.custodyMaxDays !== undefined && { custodyMaxDays: dto.custodyMaxDays }),
  ...(dto.blockBookingOverCap !== undefined && { blockBookingOverCap: dto.blockBookingOverCap }),
});

const sar = (halalasValue: number) => Math.round(halalasValue) / 100;
const METHOD_LABELS: Record<string, string> = { CASH: 'نقدًا', NETWORK: 'شبكة', TRANSFER: 'تحويل بنكي' };
const monthsBetween = (first: string, last: string) => {
  const months: string[] = [];
  let [year, month] = first.split('-').map(Number);
  while (`${year}-${String(month).padStart(2, '0')}` <= last && months.length < MAX_STATEMENT_MONTHS) {
    months.push(`${year}-${String(month).padStart(2, '0')}`);
    month += 1;
    if (month > 12) [year, month] = [year + 1, 1];
  }
  return months;
};

/**
 * المسوّقون: outside marketers — a marketing company with its own employees, or an individual — who bring customers.
 * The counter types their code (and picks the employee), the customer stays theirs from the first such booking, and
 * the marketer earns by their own contract (SAR per seat or a percent of the transport amount, optionally by monthly
 * tiers), due once the passenger boarded and kept per booking (MarketerCommission). The company pays it out of its own
 * revenue; the accountant records payouts, which post as a MARKETER_COMMISSION general expense and never touch a cash box.
 */
@Injectable()
export class MarketersService {
  constructor(
    private prisma: PrismaService,
    private appSettings: AppSettingsService,
    private branchBookings: BranchBookingsService,
  ) {}

  // ---------------------------------------------------------------- tiers

  tiers(): Promise<CommissionTier[]> {
    return globalTiers(this.prisma);
  }

  async meta() {
    const [branches, tiers] = await Promise.all([
      this.prisma.branch.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
      globalTiers(this.prisma),
    ]);
    return { branches, tiers };
  }

  private normalizeTiers(tiers: CommissionTierDto[]) {
    const sorted = [...tiers].map((tier) => ({ fromSeats: tier.fromSeats, amount: Math.round(tier.amount * 100) / 100 })).sort((a, b) => a.fromSeats - b.fromSeats);
    if (sorted.length === 0) return sorted;
    if (sorted[0].fromSeats !== 0) throw new BadRequestException('الشريحة الأولى تبدأ من صفر مقعد');
    if (new Set(sorted.map((tier) => tier.fromSeats)).size !== sorted.length) throw new BadRequestException('بداية كل شريحة يجب أن تختلف عن غيرها');
    return sorted;
  }

  async saveTiers(tiers: CommissionTierDto[]) {
    const sorted = this.normalizeTiers(tiers);
    await this.prisma.setting.upsert({ where: { key: TIERS_KEY }, create: { key: TIERS_KEY, value: JSON.stringify(sorted) }, update: { value: JSON.stringify(sorted) } });
    return sorted;
  }

  private async contractView(marketer: ContractSource) {
    const global = await globalTiers(this.prisma);
    const contract = contractOf(marketer, global);
    return {
      type: marketer.commissionType,
      value: marketer.commissionValue === null ? null : Number(marketer.commissionValue),
      tiers: parseTiers(marketer.commissionTiers) ?? [],
      source: contract.source,
      effectiveTiers: contract.tiers,
    };
  }

  /**
   * Each marketer's month: seats sold (setting the tier), seats boarded, the commission already due (stored per booking)
   * and what the not-yet-boarded bookings are expected to earn. With an employee, only that employee's bookings count,
   * at the company's tier.
   */
  private async monthFigures(marketers: ContractMarketer[], month: string, employeeId?: string) {
    const ids = marketers.map((row) => row.id);
    if (ids.length) await syncCommissions(this.prisma, { marketerIds: ids });
    const [global, sold, rows] = await Promise.all([
      globalTiers(this.prisma),
      monthSeats(this.prisma, ids.map((id) => ({ marketerId: id, month }))),
      ids.length
        ? this.prisma.booking.findMany({
            where: { marketerId: { in: ids }, createdAt: riyadhMonthRange(month), ...(employeeId && { marketerEmployeeId: employeeId }) },
            select: COMMISSION_BOOKING_SELECT,
          })
        : Promise.resolve([]),
    ]);
    const contracts = new Map(marketers.map((row) => [row.id, contractOf(row, global)]));
    const figures = new Map(ids.map((id) => [id, { seats: 0, boardedSeats: 0, bookings: 0, cancelled: 0, due: 0, expected: 0 }]));
    for (const row of rows) {
      const entry = figures.get(row.marketerId!);
      if (!entry) continue;
      entry.bookings += 1;
      if (row.status === 'CANCELLED') entry.cancelled += 1;
      entry.seats += seatsOf(row);
      entry.boardedSeats += boardedOf(row);
      const stored = row.marketerCommission;
      if (stored) {
        if (stored.status !== 'VOID') entry.due += halalas(stored.amount);
      } else if (row.status !== 'CANCELLED') {
        entry.expected += figureCommission(row, contracts.get(row.marketerId!)!, sold.get(`${row.marketerId}|${month}`) ?? 0).expected;
      }
    }
    return new Map(
      [...figures].map(([id, entry]) => {
        const contract = contracts.get(id)!;
        const monthSold = sold.get(`${id}|${month}`) ?? 0;
        const rate = rateFor(monthSold, contract.tiers);
        const next = nextTierOf(monthSold, contract.tiers);
        return [
          id,
          {
            ...entry,
            soldThisMonth: monthSold,
            type: contract.type,
            rate,
            due: sar(entry.due),
            expected: sar(entry.expected),
            cancelRate: entry.bookings ? Math.round((entry.cancelled / entry.bookings) * 100) : 0,
            nextTier: next && contract.tiers.length > 1 ? { fromSeats: next.fromSeats, amount: next.amount, seatsLeft: next.fromSeats - monthSold } : null,
          },
        ];
      }),
    );
  }

  /** Earned commissions not yet paid, and everything paid, per marketer (all time). */
  private async balances(marketerIds: string[]) {
    if (marketerIds.length === 0) return new Map<string, { earned: number; paid: number; balance: number }>();
    const groups = await this.prisma.marketerCommission.groupBy({ by: ['marketerId', 'status'], where: { marketerId: { in: marketerIds }, status: { in: ['EARNED', 'PAID'] } }, _sum: { amount: true } });
    const result = new Map(marketerIds.map((id) => [id, { earned: 0, paid: 0, balance: 0 }]));
    for (const group of groups) {
      const entry = result.get(group.marketerId)!;
      const amount = halalas(group._sum.amount ?? 0);
      entry.earned += amount;
      if (group.status === 'PAID') entry.paid += amount;
      else entry.balance += amount;
    }
    return new Map([...result].map(([id, entry]) => [id, { earned: sar(entry.earned), paid: sar(entry.paid), balance: sar(entry.balance) }]));
  }

  private bookingRow(booking: MarketerBooking, contract: ReturnType<typeof contractOf>, soldThisMonth: number) {
    const seats = seatsOf(booking);
    const boarded = boardedOf(booking);
    const { remaining } = netBookingFigures(booking);
    // A marketer's own booking first waits for a cashier, and a declined one says so rather than «cancelled».
    const state = booking.marketerApproval === 'DECLINED' ? 'DECLINED' : booking.marketerApproval === 'PENDING' && booking.status !== 'CANCELLED' ? 'AWAITING_APPROVAL' : booking.status === 'CANCELLED' ? 'CANCELLED' : boarded > 0 ? 'BOARDED' : remaining === 0 ? 'PAID' : 'UNPAID';
    const stored = booking.marketerCommission;
    // Stored once due; before that, what it earns at the tier reached so far once everyone boards.
    const commission = stored ? (stored.status === 'VOID' ? 0 : Number(stored.amount)) : booking.status === 'CANCELLED' ? 0 : sar(figureCommission(booking, contract, soldThisMonth).expected);
    return {
      id: booking.id,
      reference: booking.bookingReference,
      marketerCode: booking.marketerCode,
      employeeId: booking.marketerEmployee?.id ?? null,
      employeeName: booking.marketerEmployee?.name ?? null,
      createdAt: booking.createdAt,
      customerName: booking.user.name,
      tripCode: booking.trip.tripCode,
      route: `${booking.trip.origin} ← ${booking.trip.destination}`,
      departureTime: booking.trip.departureTime,
      seats,
      boardedSeats: boarded,
      state,
      total: Number(booking.totalPrice),
      remaining: sar(remaining),
      commission,
      approvedByName: booking.marketerApprovedByName,
      declineReason: booking.marketerDeclineReason,
      commissionStatus: stored?.status ?? (booking.status === 'CANCELLED' ? 'VOID' : 'PENDING'),
      netAfterCommission: sar(halalas(booking.totalPrice) - halalas(commission)),
    };
  }

  // ---------------------------------------------------------------- scope

  /**
   * «فرعه / مدينته» (2026-12-13): marketers belong to no branch; an employee reaches those tied to their branch (or their
   * cities' branches with marketers.view / marketers.manage «مدينته») by bookings, approvals or registration — see
   * marketer-scope.util. marketers.commissions does not widen it. The counter's code lookup stays open to every counter.
   */
  private marketerScope(actor: MarketerActor): Promise<Prisma.MarketerWhereInput> {
    return marketerScopeWhere(this.prisma, actor);
  }

  /** Refuses a marketer out of the employee's reach (for the edit endpoints). */
  assertInScope(actor: MarketerActor, id: string) {
    return assertMarketerInScope(this.prisma, actor, id);
  }

  private async scopedMarketer(actor: MarketerActor, id: string) {
    const marketer = await this.prisma.marketer.findFirst({ where: { AND: [{ id }, await this.marketerScope(actor)] }, include: MARKETER_INCLUDE });
    if (!marketer) throw new NotFoundException('المسوّق غير موجود');
    return marketer;
  }

  /** The signed-in marketer: the marketer's own account, or one of a marketing company's employees. */
  async ownMarketer(actor: MarketerActor) {
    const marketer = await this.prisma.marketer.findUnique({ where: { userId: actor.userId }, include: MARKETER_INCLUDE });
    if (marketer) return { marketer, employee: null };
    const employee = await this.prisma.marketerEmployee.findUnique({ where: { userId: actor.userId }, include: { marketer: { include: MARKETER_INCLUDE } } });
    if (!employee) throw new ForbiddenException('هذا الحساب غير مربوط بملف مسوّق');
    return { marketer: employee.marketer, employee: { id: employee.id, name: employee.name, status: employee.status } };
  }

  // ---------------------------------------------------------------- counter lookups

  private activeEmployees(marketer: { kind: string; employees: { id: string; name: string; status: string }[] }) {
    return marketer.kind === 'COMPANY' ? marketer.employees.filter((row) => row.status === 'ACTIVE').map((row) => ({ id: row.id, name: row.name })) : [];
  }

  /** The quick booking checks the typed code as the cashier leaves the field; a company lists its employees to pick from. */
  async lookup(rawCode: string) {
    const code = normalizeMarketerCode(rawCode);
    const marketer = await this.prisma.marketer.findUnique({ where: { code }, include: MARKETER_INCLUDE });
    if (!marketer) throw new NotFoundException(`كود المسوّق ${code} غير صحيح`);
    return {
      id: marketer.id,
      code: marketer.code,
      name: marketer.name,
      kind: marketer.kind,
      active: marketer.status === 'ACTIVE',
      employees: this.activeEmployees(marketer),
    };
  }

  /** The marketer a customer already belongs to, so the counter fills the code from the phone. */
  async forCustomer(rawPhone: string) {
    const phone = normalizeSaudiPhone(rawPhone);
    const user = await this.prisma.user.findUnique({ where: { phone }, select: { attributedMarketer: { include: MARKETER_INCLUDE } } });
    const marketer = user?.attributedMarketer;
    return {
      marketer: marketer
        ? { id: marketer.id, code: marketer.code, name: marketer.name, kind: marketer.kind, active: marketer.status === 'ACTIVE', employees: this.activeEmployees(marketer) }
        : null,
    };
  }

  // ---------------------------------------------------------------- lists and profiles

  async list(actor: MarketerActor, q?: string, filters: { kind?: string; status?: string } = {}) {
    const text = q?.trim();
    const digits = text?.replace(/\D/g, '') ?? '';
    const marketers = await this.prisma.marketer.findMany({
      where: {
        AND: [
          await this.marketerScope(actor),
          ...(filters.kind === 'COMPANY' || filters.kind === 'INDIVIDUAL' ? [{ kind: filters.kind as MarketerKind }] : []),
          ...(filters.status === 'ACTIVE' || filters.status === 'SUSPENDED' ? [{ status: filters.status as MarketerStatus }] : []),
          ...(text
            ? [
                {
                  OR: [
                    { code: { contains: normalizeMarketerCode(text) } },
                    { name: { contains: text, mode: 'insensitive' as const } },
                    { employees: { some: { name: { contains: text, mode: 'insensitive' as const } } } },
                    ...(digits.length >= 4 ? [{ phone: { contains: digits.slice(-9) } }] : []),
                  ],
                },
              ]
            : []),
        ],
      },
      orderBy: [{ status: 'asc' }, { code: 'asc' }],
      take: 200,
      include: { ...MARKETER_INCLUDE, _count: { select: { customers: true } } },
    });
    const ids = marketers.map((row) => row.id);
    const [figures, balances] = await Promise.all([this.monthFigures(marketers, riyadhMonth(new Date())), this.balances(ids)]);
    return marketers.map((row) => ({
      id: row.id,
      code: row.code,
      name: row.name,
      phone: row.phone,
      kind: row.kind,
      status: row.status,
      notes: row.notes,
      rights: rightsOf(row),
      hasAccount: !!row.userId,
      employees: row.employees.length,
      commissionType: row.commissionType,
      commissionValue: row.commissionValue === null ? null : Number(row.commissionValue),
      hasOwnTiers: !!parseTiers(row.commissionTiers),
      customers: row._count.customers,
      month: figures.get(row.id),
      account: balances.get(row.id),
    }));
  }

  async profile(actor: MarketerActor, id: string, month?: string) {
    const marketer = await this.scopedMarketer(actor, id);
    return this.profileOf(marketer, month);
  }

  private async profileById(id: string) {
    return this.profileOf(await this.prisma.marketer.findUniqueOrThrow({ where: { id }, include: MARKETER_INCLUDE }));
  }

  private async profileOf(marketer: FullMarketer, month?: string, employeeId?: string) {
    const period = month ?? riyadhMonth(new Date());
    const [figures, customers, bookings, contract, global, balances] = await Promise.all([
      this.monthFigures([marketer], period, employeeId),
      this.prisma.user.count({ where: { attributedMarketerId: marketer.id } }),
      this.prisma.booking.findMany({
        where: { marketerId: marketer.id, ...(employeeId && { marketerEmployeeId: employeeId }) },
        orderBy: { createdAt: 'desc' },
        take: RECENT_BOOKINGS,
        select: BOOKING_SELECT,
      }),
      this.contractView(marketer),
      globalTiers(this.prisma),
      this.balances([marketer.id]),
    ]);
    const month$ = figures.get(marketer.id)!;
    const sold = await monthSeats(this.prisma, [...new Set(bookings.map((row) => riyadhMonth(row.createdAt)))].map((m) => ({ marketerId: marketer.id, month: m })));
    const effective = contractOf(marketer, global);
    return {
      marketer: {
        id: marketer.id,
        code: marketer.code,
        name: marketer.name,
        phone: marketer.phone,
        kind: marketer.kind,
        status: marketer.status,
        notes: marketer.notes,
        rights: rightsOf(marketer),
        hasAccount: !!marketer.userId,
        // The marketer's own settings (null = the job's default), and what they come to with it.
        powerSettings: { direct: marketer.allowDirect, print: marketer.allowPrint, collect: marketer.allowCollect },
        powers: powersOf(marketer, await this.jobPowers(marketer.userId)),
        custodyLimit: marketer.custodyLimit === null ? null : Number(marketer.custodyLimit),
        custodyMaxDays: marketer.custodyMaxDays,
        blockBookingOverCap: marketer.blockBookingOverCap,
        followBranchId: marketer.followBranchId,
        followBranchName: marketer.followBranch?.name ?? null,
        iban: marketer.iban,
        bankName: marketer.bankName,
        linkVisits: marketer.linkVisits,
      },
      custody: await this.custodyView(marketer),
      // An employee's own screen never lists the company's other employees.
      employees: employeeId
        ? []
        : marketer.employees.map((row) => ({ id: row.id, name: row.name, phone: row.phone, status: row.status, notes: row.notes, hasAccount: !!row.userId, createdAt: row.createdAt })),
      contract,
      month: period,
      figures: { ...month$, customers },
      // The tiers that apply to this marketer, for the screens that show «الشريحة».
      tiers: effective.tiers,
      account: employeeId ? null : balances.get(marketer.id),
      bookings: bookings.map((booking) => this.bookingRow(booking, effective, sold.get(`${marketer.id}|${riyadhMonth(booking.createdAt)}`) ?? 0)),
    };
  }

  // ---------------------------------------------------------------- powers and custody (عهدة المسوّق)

  /** The permissions the marketer's sign-in holds, for the powers left on their job's default; no sign-in reads the job. */
  private async jobPowers(userId: string | null) {
    if (userId) {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { role: true, extraPermissions: true, revokedPermissions: true, canSupervise: true, canDrive: true, rank: { select: { ...RANK_PERMISSIONS_SELECT, canSupervise: true, canDrive: true } }, extraRanks: EXTRA_RANKS_SELECT },
      });
      // Marketers work in the cashier program, so its permissions decide.
      if (user) return permissionsOf(user, 'cashier');
    }
    // The marketers' rank (and its job) holds their default powers.
    const rank = await this.prisma.rank.findUnique({ where: { id: MARKETER_RANK_ID }, select: RANK_PERMISSIONS_SELECT });
    if (rank) return permissionsOf({ role: 'STAFF', rank }, 'cashier');
    const job = await this.prisma.jobType.findUnique({ where: { id: MARKETER_JOB_ID }, select: { permissions: true } });
    return permissionsOf({ role: 'STAFF', rank: { permissions: [], job } }, 'cashier');
  }

  /** The custody figures a profile shows: what the marketer holds, pending transfers, and the cap that applies. */
  async custodyView(marketer: { id: string; custodyLimit: Prisma.Decimal | null; custodyMaxDays: number | null }) {
    const [standing, limits] = await Promise.all([custodyStandings(this.prisma, [marketer.id]).then((map) => map.get(marketer.id)!), custodyLimits(this.appSettings, marketer)]);
    const state = overCap(standing, limits);
    return {
      collected: sar(standing.collected),
      settled: sar(standing.settled),
      pending: sar(standing.pending),
      held: sar(standing.held),
      open: sar(standing.open),
      oldestAt: standing.oldestAt,
      days: state.days,
      limit: limits.limit > 0 ? sar(limits.limit) : null,
      maxDays: limits.maxDays > 0 ? limits.maxDays : null,
      overAmount: state.overAmount,
      overDays: state.overDays,
    };
  }

  /** The left column of «الطلبات والحجوزات»: today's bookings carrying a marketer's code at this counter's branch. */
  async today(actor: MarketerActor) {
    const scope = scopeFor(actor, 'marketers.view');
    const bookings = await this.prisma.booking.findMany({
      where: {
        marketerId: { not: null },
        createdAt: { gte: startOfRiyadhDay() },
        // This branch's counter bookings with a code, and marketers' own bookings (which belong to no branch).
        // Their branch's, or their cities' branches' when marketers.view is «مدينته» (bookings.all_branches and
        // marketers.commissions no longer widen it, 2026-12-13); every branch for an admin or cities.all.
        ...(scope.kind === 'CITY' && bookingWhere(scope)),
        // At branch level, marketers' own bookings (no branch) on trips of the employee's cities, which their cashiers approve.
        ...(scope.kind === 'BRANCH' && { OR: [branchIdWhere(scope), { branchId: null, trip: { ownerCityId: { in: scope.cityIds } } }] }),
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: BOOKING_SELECT,
    });
    const month = riyadhMonth(new Date());
    const marketerIds = [...new Set(bookings.map((row) => row.marketerId!))];
    const [global, sold] = await Promise.all([globalTiers(this.prisma), monthSeats(this.prisma, marketerIds.map((id) => ({ marketerId: id, month })))]);
    const rows = bookings.map((booking) => this.bookingRow(booking, contractOf(booking.marketer!, global), sold.get(`${booking.marketerId}|${month}`) ?? 0));
    return { items: rows, seats: rows.reduce((sum, row) => sum + row.seats, 0), commission: Math.round(rows.reduce((sum, row) => sum + row.commission, 0) * 100) / 100 };
  }

  // ---------------------------------------------------------------- managing marketers

  /**
   * A marketer's (or their employee's) sign-in is put in the marketers' job (حسابات المسوّقين), so what they may do is
   * edited from the jobs screen like any job; without that rank it holds only marketers.request.
   */
  private async createAccount(tx: Prisma.TransactionClient, data: { name: string; phone: string; password: string; blocked: boolean }) {
    const taken = await tx.user.findUnique({ where: { phone: data.phone }, select: { id: true } });
    if (taken) throw new ConflictException('هذا الجوال مسجّل بحساب آخر في النظام (عميل أو موظف)، فلا يُنشأ به حساب دخول للمسوّق');
    const marketerRank = await tx.rank.findUnique({ where: { id: MARKETER_RANK_ID }, select: { id: true } });
    const user = await tx.user.create({
      data: {
        name: data.name,
        phone: data.phone,
        role: 'STAFF',
        // A marketer is an outside seller: no branch.
        branchId: null,
        rankId: marketerRank?.id ?? null,
        extraPermissions: marketerRank ? [] : ['cashier:marketers.request'],
        passwordHash: await argon2.hash(data.password),
        isVerified: true,
        blockedAt: data.blocked ? new Date() : null,
      },
      select: { id: true },
    });
    return user.id;
  }

  /** The contract fields as stored: tiers empty means none of their own. */
  private contractData(dto: Pick<MarketerDto, 'commissionType' | 'commissionValue' | 'commissionTiers'>) {
    return {
      ...(dto.commissionType !== undefined && { commissionType: dto.commissionType }),
      ...(dto.commissionValue !== undefined && { commissionValue: dto.commissionValue }),
      ...(dto.commissionTiers !== undefined && {
        commissionTiers: dto.commissionTiers && dto.commissionTiers.length > 0 ? (this.normalizeTiers(dto.commissionTiers) as Prisma.InputJsonValue) : Prisma.DbNull,
      }),
    };
  }

  private assertPercent(type: string, value: number | null | undefined, tiers: { amount: number }[] | null | undefined) {
    if (type !== 'PERCENT') return;
    if ((value ?? 0) > 100 || (tiers ?? []).some((tier) => tier.amount > 100)) throw new BadRequestException('النسبة لا تتجاوز 100%');
  }

  async create(actor: MarketerActor, dto: MarketerDto) {
    const code = normalizeMarketerCode(dto.code);
    const phone = normalizeSaudiPhone(dto.phone);
    this.assertPercent(dto.commissionType ?? 'PER_SEAT', dto.commissionValue, dto.commissionTiers);
    if (await this.prisma.marketer.findUnique({ where: { code }, select: { id: true } })) throw new ConflictException(`الكود ${code} مستخدم لمسوّق آخر`);
    const marketer = await this.prisma.$transaction(async (tx) => {
      const userId = dto.password ? await this.createAccount(tx, { name: dto.name, phone, password: dto.password, blocked: false }) : null;
      return tx.marketer.create({
        data: { code, name: dto.name, phone, notes: dto.notes || null, userId, createdById: actor.userId, kind: dto.kind ?? 'INDIVIDUAL', ...this.contractData(dto), ...rightsData(dto) },
      });
    }, TX_OPTIONS);
    return this.profileById(marketer.id);
  }

  async update(id: string, dto: UpdateMarketerDto) {
    const existing = await this.prisma.marketer.findUnique({ where: { id }, include: { employees: { select: { id: true } } } });
    if (!existing) throw new NotFoundException('المسوّق غير موجود');
    const phone = dto.phone !== undefined ? normalizeSaudiPhone(dto.phone) : existing.phone;
    const name = dto.name ?? existing.name;
    const status = dto.status ?? existing.status;
    const kind = dto.kind ?? existing.kind;
    if (kind === 'INDIVIDUAL' && existing.kind === 'COMPANY' && existing.employees.length > 0) {
      throw new BadRequestException('لهذه الشركة موظفون، أوقفهم وأبقها شركة، أو انقلهم قبل تحويلها إلى فرد');
    }
    this.assertPercent(dto.commissionType ?? existing.commissionType, dto.commissionValue !== undefined ? dto.commissionValue : Number(existing.commissionValue ?? 0), dto.commissionTiers);
    await this.prisma.$transaction(async (tx) => {
      let userId = existing.userId;
      if (userId) {
        if (phone !== existing.phone) {
          const taken = await tx.user.findFirst({ where: { phone, id: { not: userId } }, select: { id: true } });
          if (taken) throw new ConflictException('هذا الجوال مسجّل بحساب آخر في النظام');
        }
        // Suspending the marketer ends their sign-in at once: a blocked account fails on its next request.
        await tx.user.update({
          where: { id: userId },
          data: {
            name,
            phone,
            branchId: null,
            blockedAt: status === 'SUSPENDED' ? new Date() : null,
            ...(dto.password && { passwordHash: await argon2.hash(dto.password) }),
          },
        });
      } else if (dto.password) {
        userId = await this.createAccount(tx, { name, phone, password: dto.password, blocked: status === 'SUSPENDED' });
      }
      await tx.marketer.update({
        where: { id },
        data: { name, phone, status, userId, kind, ...(dto.notes !== undefined && { notes: dto.notes || null }), ...this.contractData(dto), ...rightsData(dto) },
      });
      if (status !== existing.status) {
        // A suspended company's employees lose their sign-in with it; reactivating gives it back to those still active.
        const accounts = await tx.marketerEmployee.findMany({ where: { marketerId: id, userId: { not: null }, ...(status === 'ACTIVE' && { status: 'ACTIVE' }) }, select: { userId: true } });
        await tx.user.updateMany({ where: { id: { in: accounts.map((row) => row.userId!) } }, data: { blockedAt: status === 'SUSPENDED' ? new Date() : null } });
      }
      // A suspended marketer's open requests end with them.
      if (status === 'SUSPENDED' && existing.status !== 'SUSPENDED') {
        const open = await tx.marketerHoldRequest.findMany({ where: { marketerId: id, status: { in: ['PENDING', 'HELD'] } } });
        for (const request of open) await this.endRequest(tx, request, 'CANCELLED');
      }
    }, TX_OPTIONS);
    return this.profileById(id);
  }

  // ---------------------------------------------------------------- a company's employees

  async addEmployee(id: string, dto: MarketerEmployeeDto) {
    const marketer = await this.prisma.marketer.findUnique({ where: { id }, select: { kind: true, status: true } });
    if (!marketer) throw new NotFoundException('المسوّق غير موجود');
    if (marketer.kind !== 'COMPANY') throw new BadRequestException('الموظفون لشركات التسويق فقط، والمسوّق الفرد يعمل بنفسه');
    const phone = normalizeSaudiPhone(dto.phone);
    await this.prisma.$transaction(async (tx) => {
      const userId = dto.password ? await this.createAccount(tx, { name: dto.name, phone, password: dto.password, blocked: marketer.status === 'SUSPENDED' }) : null;
      await tx.marketerEmployee.create({ data: { marketerId: id, name: dto.name, phone, notes: dto.notes || null, userId } });
    }, TX_OPTIONS);
    return this.profileById(id);
  }

  async updateEmployee(id: string, employeeId: string, dto: UpdateMarketerEmployeeDto) {
    const employee = await this.prisma.marketerEmployee.findUnique({ where: { id: employeeId }, include: { marketer: { select: { status: true } } } });
    if (!employee || employee.marketerId !== id) throw new NotFoundException('الموظف غير موجود');
    const phone = dto.phone !== undefined ? normalizeSaudiPhone(dto.phone) : employee.phone;
    const name = dto.name ?? employee.name;
    const status = dto.status ?? employee.status;
    const blocked = status === 'SUSPENDED' || employee.marketer.status === 'SUSPENDED';
    await this.prisma.$transaction(async (tx) => {
      let userId = employee.userId;
      if (userId) {
        if (phone !== employee.phone) {
          const taken = await tx.user.findFirst({ where: { phone, id: { not: userId } }, select: { id: true } });
          if (taken) throw new ConflictException('هذا الجوال مسجّل بحساب آخر في النظام');
        }
        await tx.user.update({
          where: { id: userId },
          data: { name, phone, branchId: null, blockedAt: blocked ? new Date() : null, ...(dto.password && { passwordHash: await argon2.hash(dto.password) }) },
        });
      } else if (dto.password) {
        userId = await this.createAccount(tx, { name, phone, password: dto.password, blocked });
      }
      await tx.marketerEmployee.update({ where: { id: employeeId }, data: { name, phone, status, userId, ...(dto.notes !== undefined && { notes: dto.notes || null }) } });
      // A suspended employee's open requests end with them.
      if (status === 'SUSPENDED' && employee.status !== 'SUSPENDED') {
        const open = await tx.marketerHoldRequest.findMany({ where: { marketerEmployeeId: employeeId, status: { in: ['PENDING', 'HELD'] } } });
        for (const request of open) await this.endRequest(tx, request, 'CANCELLED');
      }
    }, TX_OPTIONS);
    return this.profileById(id);
  }

  // ---------------------------------------------------------------- statement and payouts

  private monthRange(query: { from?: string; to?: string }) {
    const now = riyadhMonth(new Date());
    let from = query.from ?? `${now.slice(0, 4)}-01`;
    let to = query.to ?? now;
    if (from > to) [from, to] = [to, from];
    const months = monthsBetween(from, to);
    return { from, to: months[months.length - 1] ?? from, months };
  }

  /**
   * كشف حساب المسوّق: per sale month the bookings, seats, revenue, commission earned and paid; every commission row and
   * payout of the period; and the running balance (earned, not yet paid) over all time.
   */
  async statement(actor: MarketerActor, id: string, query: MonthRangeQuery) {
    const marketer = await this.scopedMarketer(actor, id);
    return this.statementOf(marketer, query);
  }

  private async statementOf(marketer: FullMarketer, query: MonthRangeQuery, employeeId?: string) {
    await syncCommissions(this.prisma, { marketerIds: [marketer.id] });
    const range = this.monthRange(query);
    const first = riyadhMonthRange(range.from).gte;
    const last = riyadhMonthRange(range.to).lt;
    const [bookings, commissions, payouts, balances] = await Promise.all([
      this.prisma.booking.findMany({
        where: { marketerId: marketer.id, createdAt: { gte: first, lt: last }, ...(employeeId && { marketerEmployeeId: employeeId }) },
        select: { createdAt: true, status: true, totalPrice: true, _count: { select: { passengers: { where: { cancelled: false } } } } },
      }),
      this.prisma.marketerCommission.findMany({
        where: { marketerId: marketer.id, month: { in: range.months }, ...(employeeId && { marketerEmployeeId: employeeId }) },
        orderBy: [{ month: 'asc' }, { createdAt: 'asc' }],
        include: {
          booking: { select: { bookingReference: true, createdAt: true, user: { select: { name: true } }, trip: { select: { tripCode: true, origin: true, destination: true, departureTime: true } } } },
          marketerEmployee: { select: { name: true } },
          payout: { select: { number: true } },
        },
      }),
      employeeId
        ? Promise.resolve([])
        : this.prisma.marketerPayout.findMany({
            where: { marketerId: marketer.id, paidOn: { gte: new Date(`${range.from}-01T00:00:00Z`), lt: new Date(`${monthsBetween(range.to, '9999-12')[1] ?? '9999-12'}-01T00:00:00Z`) } },
            orderBy: { paidOn: 'asc' },
            include: { _count: { select: { commissions: true } } },
          }),
      this.balances([marketer.id]),
    ]);
    const months = new Map(range.months.map((month) => [month, { month, bookings: 0, seats: 0, revenue: 0, commission: 0, paid: 0, unpaid: 0, voided: 0 }]));
    for (const booking of bookings) {
      const entry = months.get(riyadhMonth(booking.createdAt));
      if (!entry || booking.status === 'CANCELLED') continue;
      entry.bookings += 1;
      entry.seats += booking._count.passengers;
      entry.revenue += halalas(booking.totalPrice);
    }
    for (const row of commissions) {
      const entry = months.get(row.month);
      if (!entry) continue;
      if (row.status === 'VOID') entry.voided += 1;
      else {
        entry.commission += halalas(row.amount);
        if (row.status === 'PAID') entry.paid += halalas(row.amount);
        else entry.unpaid += halalas(row.amount);
      }
    }
    const monthRows = [...months.values()].map((entry) => ({
      ...entry,
      revenue: sar(entry.revenue),
      commission: sar(entry.commission),
      paid: sar(entry.paid),
      unpaid: sar(entry.unpaid),
      net: sar(entry.revenue - entry.commission),
    }));
    const sum = (key: 'bookings' | 'seats' | 'revenue' | 'commission' | 'paid' | 'unpaid' | 'net') => Math.round(monthRows.reduce((total, row) => total + row[key], 0) * 100) / 100;
    const account = balances.get(marketer.id)!;
    return {
      marketer: { id: marketer.id, code: marketer.code, name: marketer.name, kind: marketer.kind, phone: marketer.phone },
      contract: await this.contractView(marketer),
      from: range.from,
      to: range.to,
      months: monthRows,
      totals: { bookings: sum('bookings'), seats: sum('seats'), revenue: sum('revenue'), commission: sum('commission'), paid: sum('paid'), unpaid: sum('unpaid'), net: sum('net') },
      // All time: what was earned, what was paid, and what the company still owes.
      account: employeeId ? null : account,
      commissions: commissions.map((row) => ({
        id: row.id,
        bookingId: row.bookingId,
        reference: row.booking.bookingReference,
        createdAt: row.booking.createdAt,
        customerName: row.booking.user.name,
        tripCode: row.booking.trip.tripCode,
        route: `${row.booking.trip.origin} ← ${row.booking.trip.destination}`,
        departureTime: row.booking.trip.departureTime,
        employeeName: row.marketerEmployee?.name ?? null,
        month: row.month,
        seats: row.seats,
        boardedSeats: row.boardedSeats,
        bookingTotal: Number(row.bookingTotal),
        baseAmount: Number(row.baseAmount),
        type: row.type,
        rate: Number(row.rate),
        amount: Number(row.amount),
        netAfterCommission: sar(halalas(row.bookingTotal) - halalas(row.amount)),
        status: row.status,
        voidReason: row.voidReason,
        frozen: !!row.frozenAt,
        payoutNumber: row.payout?.number ?? null,
      })),
      payouts: payouts.map((row) => ({
        id: row.id,
        number: row.number,
        amount: Number(row.amount),
        method: row.method,
        methodLabel: METHOD_LABELS[row.method] ?? row.method,
        reference: row.reference,
        paidOn: row.paidOn.toISOString().slice(0, 10),
        notes: row.notes,
        commissions: row._count.commissions,
        createdByName: row.createdByName,
        createdAt: row.createdAt,
        voidedAt: row.voidedAt,
        voidedByName: row.voidedByName,
        voidReason: row.voidReason,
      })),
    };
  }

  /**
   * Pays earned commissions: the chosen ones, else every earned one (up to a month). Posted as a MARKETER_COMMISSION
   * general expense on the marketer's branch so the closings and the financial indicators count it; no cash box moves.
   */
  async pay(actor: MarketerActor, id: string, dto: PayoutDto) {
    const idempotencyKey = `${actor.userId}:${dto.idempotencyKey}`;
    const repeated = await this.prisma.marketerPayout.findUnique({ where: { idempotencyKey } });
    if (repeated) return this.statementOf(await this.scopedMarketer(actor, id), { from: riyadhMonth(repeated.paidOn) });
    const marketer = await this.scopedMarketer(actor, id);
    const today = riyadhDate(new Date());
    if (dto.paidOn > today) throw new BadRequestException('لا يُسجَّل صرف بتاريخ لاحق');
    await assertPeriodOpen(this.prisma, dto.paidOn);
    await syncCommissions(this.prisma, { marketerIds: [id] });
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Marketer" WHERE "id" = ${id} FOR UPDATE`;
        const rows = await tx.marketerCommission.findMany({
          where: {
            marketerId: id,
            status: 'EARNED',
            payoutId: null,
            ...(dto.commissionIds?.length && { id: { in: dto.commissionIds } }),
            ...(dto.upToMonth && { month: { lte: dto.upToMonth } }),
          },
          select: { id: true, amount: true },
        });
        if (dto.commissionIds?.length && rows.length !== new Set(dto.commissionIds).size) throw new ConflictException('بعض العمولات المختارة صُرفت أو أُلغيت، حدّث الصفحة');
        const amount = rows.reduce((sum, row) => sum + halalas(row.amount), 0);
        if (rows.length === 0 || amount <= 0) throw new BadRequestException('لا توجد عمولات مستحقة غير مصروفة');
        // Part of the commission may be kept against the cash the marketer still holds: paid out is only the rest.
        const offset = Math.round((dto.custodyOffset ?? 0) * 100);
        if (offset > amount) throw new BadRequestException(`الخصم من العهدة أكبر من العمولة المصروفة (${sar(amount)} ر.س)`);
        const offsetParts = offset > 0 ? await allocateOldestFirst(tx, id, offset) : [];
        const now = new Date();
        const expense = await tx.generalExpense.create({
          data: {
            category: 'MARKETER_COMMISSION',
            // Marketers belong to no branch: their commission is the company's general expense.
            branchId: null,
            amount: sar(amount),
            method: dto.method,
            supplierName: `${marketer.name} (${marketer.code})`,
            description: `صرف عمولة المسوّق ${marketer.code} — ${rows.length} حجز`,
            notes: [dto.reference && `المرجع: ${dto.reference}`, offset > 0 && `خُصم منها ${sar(offset)} ر.س من عهدة المسوّق، والمدفوع له ${sar(amount - offset)} ر.س`, dto.notes].filter(Boolean).join(' — ') || null,
            spentOn: new Date(`${dto.paidOn}T00:00:00Z`),
            createdById: actor.userId,
            createdByName: actor.name ?? null,
          },
        });
        const payout = await tx.marketerPayout.create({
          data: {
            marketerId: id,
            amount: sar(amount),
            method: dto.method,
            reference: dto.reference || null,
            paidOn: new Date(`${dto.paidOn}T00:00:00Z`),
            notes: dto.notes || null,
            generalExpenseId: expense.id,
            idempotencyKey,
            custodyOffset: sar(offset),
            createdById: actor.userId,
            createdByName: actor.name ?? null,
          },
        });
        if (offset > 0) {
          await tx.marketerSettlement.create({
            data: {
              marketerId: id,
              kind: 'COMMISSION',
              status: 'CONFIRMED',
              amount: sar(offset),
              payoutId: payout.id,
              note: `خصم من صرف العمولة بتاريخ ${dto.paidOn}`,
              createdById: actor.userId,
              createdByName: actor.name ?? null,
              decidedById: actor.userId,
              decidedByName: actor.name ?? null,
              decidedAt: now,
              allocations: { create: offsetParts.map((part) => ({ collectionId: part.collectionId, amount: sar(part.amount) })) },
            },
          });
        }
        // Paid rows are frozen: what was paid never changes after.
        const marked = await tx.marketerCommission.updateMany({
          where: { id: { in: rows.map((row) => row.id) }, status: 'EARNED', payoutId: null },
          data: { status: 'PAID', payoutId: payout.id, frozenAt: now },
        });
        if (marked.count !== rows.length) throw new ConflictException('تغيرت العمولات أثناء الصرف، حاول مرة أخرى');
      }, TX_OPTIONS);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const winner = await this.prisma.marketerPayout.findUnique({ where: { idempotencyKey } });
        if (winner) return this.statementOf(marketer, { from: riyadhMonth(winner.paidOn) });
      }
      throw err;
    }
    return this.statementOf(await this.scopedMarketer(actor, id), {});
  }

  /** Cancels a payout: its expense is voided and its commissions are owed again. */
  async voidPayout(actor: MarketerActor, payoutId: string, reason: string) {
    const payout = await this.prisma.marketerPayout.findUnique({ where: { id: payoutId } });
    if (!payout) throw new NotFoundException('الصرف غير موجود');
    await this.scopedMarketer(actor, payout.marketerId);
    if (payout.voidedAt) throw new ConflictException('هذا الصرف ملغى مسبقًا');
    await assertPeriodOpen(this.prisma, payout.paidOn.toISOString().slice(0, 10));
    await this.prisma.$transaction(async (tx) => {
      const voided = await tx.marketerPayout.updateMany({ where: { id: payoutId, voidedAt: null }, data: { voidedAt: new Date(), voidedByName: actor.name ?? null, voidReason: reason } });
      if (voided.count === 0) throw new ConflictException('هذا الصرف ملغى مسبقًا');
      if (payout.generalExpenseId) {
        await tx.generalExpense.updateMany({ where: { id: payout.generalExpenseId, voidedAt: null }, data: { voidedAt: new Date(), voidedByName: actor.name ?? null, voidReason: `إلغاء صرف عمولة مسوّق: ${reason}` } });
      }
      await tx.marketerCommission.updateMany({ where: { payoutId }, data: { status: 'EARNED', payoutId: null } });
      // Custody kept off this payout is the marketer's to hand in again.
      const kept = await tx.marketerSettlement.findUnique({ where: { payoutId }, select: { id: true } });
      if (kept) {
        await tx.marketerSettlementAllocation.deleteMany({ where: { settlementId: kept.id } });
        await tx.marketerSettlement.update({ where: { id: kept.id }, data: { status: 'VOIDED', decidedById: actor.userId, decidedByName: actor.name ?? null, decidedAt: new Date(), rejectReason: `إلغاء صرف العمولة: ${reason}` } });
      }
    }, TX_OPTIONS);
    return this.statementOf(await this.scopedMarketer(actor, payout.marketerId), { from: riyadhMonth(payout.paidOn) });
  }

  /** Takes a booking's commission off by hand (e.g. an agreed deduction); frozen so it is never figured again. */
  async voidCommission(actor: MarketerActor, commissionId: string, reason: string) {
    const row = await this.prisma.marketerCommission.findUnique({ where: { id: commissionId } });
    if (!row) throw new NotFoundException('العمولة غير موجودة');
    await this.scopedMarketer(actor, row.marketerId);
    if (row.status !== 'EARNED' || row.payoutId) throw new ConflictException('تُلغى العمولة المستحقة غير المصروفة فقط');
    await this.prisma.marketerCommission.update({ where: { id: commissionId }, data: { status: 'VOID', amount: 0, voidReason: `${reason} (${actor.name ?? 'الإدارة'})`, frozenAt: new Date() } });
    return { success: true };
  }

  // ---------------------------------------------------------------- report

  /**
   * تقرير المسوّقين: per marketer and per company employee, the bookings sold in the months chosen (cancelled left out),
   * their seats and revenue, the commission they earned, what of it was paid, and the revenue net of commission.
   */
  async report(actor: MarketerActor, query: MonthRangeQuery) {
    const range = this.monthRange(query);
    const marketers = await this.prisma.marketer.findMany({
      where: await this.marketerScope(actor),
      include: { employees: { select: { id: true, name: true } } },
      orderBy: { code: 'asc' },
    });
    const ids = marketers.map((row) => row.id);
    if (ids.length) await syncCommissions(this.prisma, { marketerIds: ids });
    const first = riyadhMonthRange(range.from).gte;
    const last = riyadhMonthRange(range.to).lt;
    const [bookings, commissions] = await Promise.all([
      ids.length
        ? this.prisma.booking.findMany({
            where: { marketerId: { in: ids }, createdAt: { gte: first, lt: last }, status: { not: 'CANCELLED' } },
            select: { marketerId: true, marketerEmployeeId: true, totalPrice: true, _count: { select: { passengers: { where: { cancelled: false } } } } },
          })
        : Promise.resolve([]),
      ids.length
        ? this.prisma.marketerCommission.groupBy({
            by: ['marketerId', 'marketerEmployeeId', 'status'],
            where: { marketerId: { in: ids }, month: { in: range.months }, status: { in: ['EARNED', 'PAID'] } },
            _sum: { amount: true, boardedSeats: true },
          })
        : Promise.resolve([]),
    ]);
    type Line = { bookings: number; seats: number; boardedSeats: number; revenue: number; commission: number; paid: number };
    const blank = (): Line => ({ bookings: 0, seats: 0, boardedSeats: 0, revenue: 0, commission: 0, paid: 0 });
    const byMarketer = new Map(ids.map((id) => [id, blank()]));
    const byEmployee = new Map<string, Line>();
    const lineOf = (map: Map<string, Line>, key: string) => map.get(key) ?? map.set(key, blank()).get(key)!;
    for (const row of bookings) {
      for (const line of [byMarketer.get(row.marketerId!)!, ...(row.marketerEmployeeId ? [lineOf(byEmployee, row.marketerEmployeeId)] : [])]) {
        line.bookings += 1;
        line.seats += row._count.passengers;
        line.revenue += halalas(row.totalPrice);
      }
    }
    for (const group of commissions) {
      const amount = halalas(group._sum.amount ?? 0);
      for (const line of [byMarketer.get(group.marketerId)!, ...(group.marketerEmployeeId ? [lineOf(byEmployee, group.marketerEmployeeId)] : [])]) {
        line.commission += amount;
        line.boardedSeats += group._sum.boardedSeats ?? 0;
        if (group.status === 'PAID') line.paid += amount;
      }
    }
    const view = (line: Line) => ({
      bookings: line.bookings,
      seats: line.seats,
      boardedSeats: line.boardedSeats,
      revenue: sar(line.revenue),
      commission: sar(line.commission),
      paid: sar(line.paid),
      unpaid: sar(line.commission - line.paid),
      net: sar(line.revenue - line.commission),
    });
    const rows = marketers.map((marketer) => ({
      id: marketer.id,
      code: marketer.code,
      name: marketer.name,
      kind: marketer.kind,
      status: marketer.status,
      commissionType: marketer.commissionType,
      ...view(byMarketer.get(marketer.id)!),
      employees: marketer.employees.map((employee) => ({ id: employee.id, name: employee.name, ...view(byEmployee.get(employee.id) ?? blank()) })),
    }));
    const total = [...byMarketer.values()].reduce((sum, line) => {
      for (const key of Object.keys(sum) as (keyof Line)[]) sum[key] += line[key];
      return sum;
    }, blank());
    return { from: range.from, to: range.to, rows, totals: view(total) };
  }

  // ---------------------------------------------------------------- hold requests

  /** Free seats in the order a hold takes them: singles in their section (spilling over only when the rules let them), families outside it first. */
  private async freeSeats(trip: SeatsTrip, category: BookingCategory, now: Date) {
    const range = await this.appSettings.tripSinglesRange(trip);
    const free = trip.seats.filter((seat) => !seat.isBooked && !(seat.heldUntil && seat.heldUntil > now)).map((seat) => seat.seatNumber).sort(compareSeats);
    const inSection = free.filter((seat) => isSinglesSeat(seat, range));
    const outside = free.filter((seat) => !isSinglesSeat(seat, range));
    let ordered: string[];
    if (category === 'SINGLES') {
      const percent = await this.appSettings.singlesOverflowPercent(trip);
      ordered = singlesOverflow(trip.seats, range, trip.totalSeats, percent, inSection, now).reached ? [...inSection, ...outside] : inSection;
    } else {
      ordered = [...outside, ...inSection];
    }
    // Travellers saved without a seat still take room on the bus.
    return ordered.slice(0, Math.max(0, trip.availableSeats));
  }

  private requestRow(request: Prisma.MarketerHoldRequestGetPayload<{ include: MarketersService['requestInclude'] }>, available: number | null, now: Date) {
    const expired = request.status === 'HELD' && (!request.heldUntil || request.heldUntil <= now);
    return {
      id: request.id,
      status: expired ? 'EXPIRED' : request.status,
      marketerCode: request.marketer.code,
      marketerName: request.marketer.name,
      employeeId: request.marketerEmployee?.id ?? null,
      employeeName: request.marketerEmployee?.name ?? null,
      seatCount: request.seatCount,
      category: request.category,
      customerName: request.customerName,
      customerPhone: request.customerPhone,
      note: request.note,
      seats: request.seats,
      heldUntil: request.heldUntil,
      decidedByName: request.decidedByName,
      decidedAt: request.decidedAt,
      declineReason: request.declineReason,
      bookingId: request.bookingId,
      createdAt: request.createdAt,
      trip: {
        id: request.trip.id,
        tripCode: request.trip.tripCode,
        origin: request.trip.origin,
        destination: request.trip.destination,
        departureTime: request.trip.departureTime,
      },
      /** Seats the counter could hold now for this request's section; null once it is decided. */
      available,
    };
  }

  private async rowsWithAvailability(requests: Parameters<MarketersService['requestRow']>[0][]) {
    const now = new Date();
    return Promise.all(
      requests.map(async (request) => {
        const open = request.status === 'PENDING' || (request.status === 'HELD' && (!request.heldUntil || request.heldUntil <= now));
        const available = open ? (await this.freeSeats(request.trip, request.category, now)).length : null;
        return this.requestRow(request, available, now);
      }),
    );
  }

  private readonly requestInclude = {
    marketer: { select: { code: true, name: true } },
    marketerEmployee: { select: { id: true, name: true } },
    trip: { select: TRIP_SEATS_SELECT },
  } as const;

  /** «طلبات الحجز المؤقت»: what waits for an answer and what is held, then today's answered ones. */
  async requests(actor: MarketerActor) {
    const requests = await this.prisma.marketerHoldRequest.findMany({
      where: {
        // A marketer in reach, or a trip of the employee's cities (whose counters answer the request).
        AND: [
          { OR: [{ marketer: await this.marketerScope(actor) }, { trip: tripWhere(actor) }] },
          { OR: [{ status: { in: ['PENDING', 'HELD'] } }, { updatedAt: { gte: startOfRiyadhDay() } }] },
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: this.requestInclude,
    });
    const rows = await this.rowsWithAvailability(requests);
    const order = { PENDING: 0, HELD: 1, EXPIRED: 2, BOOKED: 3, DECLINED: 4, CANCELLED: 5 } as Record<string, number>;
    return rows.sort((a, b) => order[a.status] - order[b.status] || +new Date(b.createdAt) - +new Date(a.createdAt));
  }

  private async scopedRequest(actor: MarketerActor, id: string) {
    const request = await this.prisma.marketerHoldRequest.findFirst({ where: { id, OR: [{ marketer: await this.marketerScope(actor) }, { trip: tripWhere(actor) }] }, select: { id: true } });
    if (!request) throw new NotFoundException('الطلب غير موجود');
  }

  /** «تثبيت 15 دقيقة»: real seat holds, the app's mechanism, which free themselves when the time runs out unless booked. */
  async hold(actor: MarketerActor, id: string) {
    await this.scopedRequest(actor, id);
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const request = await tx.marketerHoldRequest.findUniqueOrThrow({ where: { id }, include: { marketer: { select: { status: true } }, marketerEmployee: { select: { status: true } } } });
      await lockTripsWithLinked(tx, [request.tripId]);
      const renewable = request.status === 'HELD' && (!request.heldUntil || request.heldUntil <= now);
      if (request.status !== 'PENDING' && !renewable) throw new BadRequestException('تم الرد على هذا الطلب من قبل');
      if (request.marketer.status !== 'ACTIVE') throw new BadRequestException('المسوّق موقوف، لا تُثبَّت له مقاعد');
      if (request.marketerEmployee && request.marketerEmployee.status !== 'ACTIVE') throw new BadRequestException('موظف المسوّق موقوف، لا تُثبَّت له مقاعد');
      const trip = await tx.trip.findUniqueOrThrow({ where: { id: request.tripId }, select: TRIP_SEATS_SELECT });
      if (trip.tripStatus !== 'PUBLISHED' || trip.departureTime <= now) throw new BadRequestException('الرحلة لم تعد متاحة للحجز');
      const picked = (await this.freeSeats(trip, request.category, now)).slice(0, request.seatCount);
      if (picked.length === 0) throw new BadRequestException('لا توجد مقاعد متاحة في هذه الرحلة لقسم الطلب');
      const heldUntil = new Date(now.getTime() + MARKETER_HOLD_MINUTES * 60 * 1000);
      const held = await tx.seat.updateMany({
        where: { tripId: trip.id, seatNumber: { in: picked }, isBooked: false, OR: [{ heldUntil: null }, { heldUntil: { lt: now } }] },
        data: { heldByUserId: request.requestedById, heldUntil },
      });
      if (held.count !== picked.length) throw new ConflictException('تغيرت مقاعد الرحلة الآن، حاول مرة أخرى');
      await tx.marketerHoldRequest.update({
        where: { id },
        data: { status: 'HELD', seats: picked, heldUntil, decidedById: actor.userId, decidedByName: actor.name ?? null, decidedAt: now },
      });
    }, TX_OPTIONS);
    return this.requestById(id);
  }

  async decline(actor: MarketerActor, id: string, dto: DeclineDto) {
    await this.scopedRequest(actor, id);
    const request = await this.prisma.marketerHoldRequest.findUniqueOrThrow({ where: { id } });
    if (request.status !== 'PENDING') throw new BadRequestException('تم الرد على هذا الطلب من قبل');
    await this.prisma.marketerHoldRequest.update({
      where: { id },
      data: { status: 'DECLINED', declineReason: dto.reason || null, decidedById: actor.userId, decidedByName: actor.name ?? null, decidedAt: new Date() },
    });
    return this.requestById(id);
  }

  /** Lets held seats go before their time, or withdraws a request; the counter for its branch, the marketer (or the employee who sent it) for their own. */
  async release(actor: MarketerActor, id: string) {
    const request = await this.prisma.marketerHoldRequest.findUnique({ where: { id }, include: { marketer: { select: { userId: true } } } });
    if (!request) throw new NotFoundException('الطلب غير موجود');
    const own = request.marketer.userId === actor.userId || request.requestedById === actor.userId;
    if (!own) {
      if (!actor.permissions.includes('marketers.view')) throw new ForbiddenException('ليس طلبك');
      await this.scopedRequest(actor, id);
    }
    if (request.status !== 'PENDING' && request.status !== 'HELD') throw new BadRequestException('الطلب منتهٍ');
    await this.prisma.$transaction((tx) => this.endRequest(tx, request, 'CANCELLED'), TX_OPTIONS);
    return this.requestById(id);
  }

  private async endRequest(tx: Prisma.TransactionClient, request: { id: string; tripId: string; requestedById: string; seats: string[]; status: string }, status: 'CANCELLED') {
    if (request.status === 'HELD' && request.seats.length > 0) {
      await tx.seat.updateMany({
        where: { tripId: request.tripId, seatNumber: { in: request.seats }, heldByUserId: request.requestedById, isBooked: false },
        data: { heldByUserId: null, heldUntil: null },
      });
    }
    await tx.marketerHoldRequest.update({ where: { id: request.id }, data: { status } });
  }

  private async requestById(id: string) {
    const request = await this.prisma.marketerHoldRequest.findUniqueOrThrow({ where: { id }, include: this.requestInclude });
    return (await this.rowsWithAvailability([request]))[0];
  }

  /** The completion screen opens a held request to book it: its trip, seats and marketer code. */
  async requestForBooking(actor: MarketerActor, id: string) {
    await this.scopedRequest(actor, id);
    return this.requestById(id);
  }

  // ---------------------------------------------------------------- the marketer's own screen

  /** «حسابي»: the marketer's figures, bookings and requests; a company employee sees only their own. */
  async me(actor: MarketerActor) {
    const { marketer, employee } = await this.ownMarketer(actor);
    const [profile, requests] = await Promise.all([
      this.profileOf(marketer, undefined, employee?.id),
      this.prisma.marketerHoldRequest.findMany({
        where: { marketerId: marketer.id, ...(employee && { marketerEmployeeId: employee.id }) },
        orderBy: { createdAt: 'desc' },
        take: 30,
        include: this.requestInclude,
      }),
    ]);
    const now = new Date();
    return { ...profile, employee, requests: requests.map((request) => this.requestRow(request, null, now)) };
  }

  /** «حالة الحجز» in the team app: one of the marketer's own bookings, with its customer and payment link. */
  async myBooking(actor: MarketerActor, bookingId: string) {
    const { marketer, employee } = await this.ownMarketer(actor);
    const booking = await this.prisma.booking.findFirst({
      where: { id: bookingId, marketerId: marketer.id, ...(employee && { marketerEmployeeId: employee.id }) },
      select: { ...BOOKING_SELECT, payLinkSentAt: true, groupReference: true },
    });
    if (!booking) throw new NotFoundException('الحجز غير موجود');
    await syncCommissions(this.prisma, { bookingIds: [booking.id] });
    const month = riyadhMonth(booking.createdAt);
    const [global, sold] = await Promise.all([globalTiers(this.prisma), monthSeats(this.prisma, [{ marketerId: marketer.id, month }])]);
    return {
      ...this.bookingRow(booking, contractOf(marketer, global), sold.get(`${marketer.id}|${month}`) ?? 0),
      groupReference: booking.groupReference,
      customerPhone: booking.user.phone,
      payLinkSentAt: booking.payLinkSentAt,
    };
  }

  /** The signed-in marketer's commission statement; an employee's lists their own bookings only. */
  async myStatement(actor: MarketerActor, query: MonthRangeQuery) {
    const { marketer, employee } = await this.ownMarketer(actor);
    return { ...(await this.statementOf(marketer, query, employee?.id)), employee };
  }

  /** Trips the marketer may ask seats on: what their home branch's counter sells. */
  async myTrips(actor: MarketerActor) {
    await this.ownMarketer(actor);
    const { items } = await this.branchBookings.searchTrips({}, { userId: actor.userId, permissions: actor.permissions });
    return items.map((trip) => ({
      id: trip.id,
      tripCode: trip.tripCode,
      origin: trip.origin,
      destination: trip.destination,
      departureTime: trip.departureTime,
      availableSeats: trip.availableSeats,
      totalSeats: trip.totalSeats,
    }));
  }

  async request(actor: MarketerActor, dto: HoldRequestDto) {
    const { marketer, employee } = await this.ownMarketer(actor);
    if (marketer.status !== 'ACTIVE') throw new ForbiddenException('حسابك كمسوّق موقوف');
    if (employee && employee.status !== 'ACTIVE') throw new ForbiddenException('حسابك موقوف لدى شركة التسويق');
    await assertMarketerUnderCap(this.prisma, this.appSettings, marketer);
    const open = await this.prisma.marketerHoldRequest.count({ where: { marketerId: marketer.id, status: 'PENDING', ...(employee && { marketerEmployeeId: employee.id }) } });
    if (open >= MAX_OPEN_REQUESTS) throw new BadRequestException(`لديك ${open} طلبات بانتظار الرد، انتظر الرد عليها أولًا`);
    const trip = await this.prisma.trip.findUnique({ where: { id: dto.tripId }, select: { tripStatus: true, departureTime: true, maxSeatsPerBooking: true } });
    if (!trip || trip.tripStatus !== 'PUBLISHED' || trip.departureTime <= new Date()) throw new BadRequestException('الرحلة غير متاحة للحجز');
    if (dto.seatCount > trip.maxSeatsPerBooking) throw new BadRequestException(`الحد الأقصى ${trip.maxSeatsPerBooking} مقاعد في الحجز الواحد`);
    const created = await this.prisma.marketerHoldRequest.create({
      data: {
        marketerId: marketer.id,
        marketerEmployeeId: employee?.id ?? null,
        requestedById: actor.userId,
        tripId: dto.tripId,
        seatCount: dto.seatCount,
        category: dto.category ?? 'FAMILY',
        customerName: dto.customerName || null,
        customerPhone: dto.customerPhone ? normalizeSaudiPhone(dto.customerPhone) : null,
        note: dto.note || null,
      },
    });
    return this.requestById(created.id);
  }
}
