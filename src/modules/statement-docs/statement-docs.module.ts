import { ScopeUser } from '../../common/utils/permission-scope.util';
import { BadRequestException, Body, Controller, Delete, Get, Injectable, Module, NotFoundException, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags, PartialType } from '@nestjs/swagger';
import { Prisma, StatementDocKind } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsArray, IsBoolean, IsEnum, IsIn, IsNumber, IsOptional, IsString, Length, Matches, Max, MaxLength, Min } from 'class-validator';
import { DESIGN_NEEDS } from '../../common/design-check';
import { assertPrintable } from '../../common/design-guard';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { InvoiceLedgerService } from '../../common/services/invoice-ledger.service';
import { PrismaService } from '../../common/services/prisma.service';
import { contactOf } from '../../common/utils/contact.util';
import { BusAccountsService } from '../buses/bus-accounts.service';
import { CashModule } from '../cash/cash.module';
import { nextCode } from '../finance-vouchers/vouchers.util';
import { HotelsService } from '../hotels/hotels.service';
import { TripAccountsService } from '../invoices/trip-accounts.service';
import { imageUrl } from '../room-cards/room-cards.module';
import { cleanLetterElements } from '../supplier-requests/letter-templates.module';

/**
 * كشوف حساب الموردين المطبوعة: the hotel statement (SH) and the bus office statement (SB) on the company's A4 form, and
 * their designs (تصميم كشوف الحساب), laid out like the letters. The statements' figures come from the same services as
 * their pages, so the paper always matches the screen.
 */

/** What a statement's text layers can show (statementValues in durob-admin/lib/statementDesign.ts); keep them in step. */
export const STATEMENT_FIELDS = [
  'code', 'title', 'titleEn', 'issueDate', 'period', 'partyName', 'partyAttn', 'partyMobile', 'partyCity', 'contractNumber',
  'contactName', 'branchName', 'count', 'charges', 'deductions', 'netDue', 'paid', 'balance', 'balanceInWords',
  'sellerName', 'sellerTagline', 'sellerVat', 'sellerCr', 'sellerCity', 'sellerContacts', 'branches',
] as const;

/** Each statement's own parts; a design of a kind may place only its kind's. */
export const STATEMENT_BLOCKS: Record<StatementDocKind, readonly string[]> = {
  HOTEL: ['header', 'info', 'parties', 'lines', 'extras', 'payments', 'byType', 'summary', 'note', 'confirmation', 'barcode', 'signatures', 'footer'],
  BUS: ['header', 'info', 'parties', 'rates', 'lines', 'payments', 'summary', 'note', 'confirmation', 'barcode', 'signatures', 'footer'],
};

const COLOR = /^(#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?|transparent)$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));
/** The lists a free table's row may repeat over (STATEMENT_TABLE_LISTS in durob-admin/lib/statementDesign.ts). */
const STATEMENT_TABLE_LISTS: Record<StatementDocKind, readonly string[]> = { HOTEL: ['lines', 'extras', 'payments', 'byType'], BUS: ['lines', 'rates', 'payments'] };
const clean = (raw: unknown, kind: StatementDocKind) => cleanLetterElements(raw, { blocks: STATEMENT_BLOCKS[kind], fields: STATEMENT_FIELDS, noun: 'الكشف', lists: STATEMENT_TABLE_LISTS[kind] });

class CreateStatementTemplateDto {
  @trimmed() @IsString() @Length(2, 80) name: string;
  @IsEnum(StatementDocKind) kind: StatementDocKind;
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsOptional() @IsNumber() @Min(0.3) @Max(3) ratio?: number;
  @IsOptional() @IsString() @Matches(COLOR) background?: string;
  @IsOptional() @IsString() @MaxLength(300) backgroundImage?: string | null;
  /** The background staff confirmed as free of sample data. */
  @IsOptional() @IsString() @MaxLength(300) confirmedBackground?: string | null;
  @IsOptional() @IsArray() elements?: unknown[];
}

class UpdateStatementTemplateDto extends PartialType(CreateStatementTemplateDto) {}

class StatementTemplatesQuery {
  @IsOptional() @IsEnum(StatementDocKind) kind?: StatementDocKind;
}

class HotelStatementPrintDto {
  @IsString() @MaxLength(64) hotel: string;
  @Matches(DAY, { message: 'التاريخ غير صحيح' }) from: string;
  @Matches(DAY, { message: 'التاريخ غير صحيح' }) to: string;
  @IsOptional() @IsIn(['ended', 'all']) scope?: 'ended' | 'all';
  @IsOptional() @IsString() @MaxLength(64) trip?: string;
}

class BusStatementPrintDto {
  @IsString() @MaxLength(64) office: string;
  @Matches(DAY, { message: 'التاريخ غير صحيح' }) from: string;
  @Matches(DAY, { message: 'التاريخ غير صحيح' }) to: string;
}

/** Portrait or landscape (تصميم الطباعة): a kind has one design in force for each, as the employee picks on every print. */
const sameSide = (ratio: number) => (ratio > 1 ? { gt: 1 } : { lte: 1 });

const SELECT = {
  id: true,
  name: true,
  kind: true,
  isActive: true,
  ratio: true,
  background: true,
  backgroundImage: true,
  confirmedBackground: true,
  elements: true,
  updatedByName: true,
  updatedAt: true,
} satisfies Prisma.StatementTemplateSelect;

const PREFIX: Record<StatementDocKind, string> = { HOTEL: 'SH', BUS: 'SB' };
const METHODS: Record<string, string> = { TRANSFER: 'تحويل بنكي', CASH: 'نقدًا', CHEQUE: 'شيك' };
const round = (value: number) => Math.round(value * 100) / 100;
const riyadhToday = () => new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10);
const dayOf = (value: Date | string) => (typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10));

const RULES = { fields: STATEMENT_FIELDS, needs: DESIGN_NEEDS.STATEMENT };

type Actor = { userId: string; name?: string | null; branchId?: string | null };

@Injectable()
export class StatementDocsService {
  constructor(
    private prisma: PrismaService,
    private ledger: InvoiceLedgerService,
    private hotels: HotelsService,
    private buses: BusAccountsService,
  ) {}

  // ---------------------------------------------------------------- designs

  list(kind?: StatementDocKind) {
    return this.prisma.statementTemplate.findMany({ where: kind ? { kind } : {}, orderBy: [{ kind: 'asc' }, { isActive: 'desc' }, { updatedAt: 'desc' }], select: SELECT });
  }

  async get(id: string) {
    const template = await this.prisma.statementTemplate.findUnique({ where: { id }, select: SELECT });
    if (!template) throw new NotFoundException('التصميم غير موجود');
    return template;
  }

  private async authorName(userId: string) {
    return (await this.prisma.user.findUnique({ where: { id: userId }, select: { name: true } }))?.name ?? null;
  }

  private data(dto: UpdateStatementTemplateDto, kind: StatementDocKind) {
    return {
      ...(dto.name !== undefined && { name: dto.name }),
      ...(dto.ratio !== undefined && { ratio: dto.ratio }),
      ...(dto.background !== undefined && { background: dto.background }),
      ...(dto.backgroundImage !== undefined && { backgroundImage: imageUrl(dto.backgroundImage) }),
      ...(dto.confirmedBackground !== undefined && { confirmedBackground: imageUrl(dto.confirmedBackground) }),
      ...(dto.elements !== undefined && { elements: clean(dto.elements, kind) as Prisma.InputJsonValue }),
    };
  }

  /** One design per kind and orientation prints: turning one on turns off the other of its kind on the same side. */
  private async deactivateOthers(tx: Prisma.TransactionClient, kind: StatementDocKind, exceptId: string, ratio: number) {
    await tx.statementTemplate.updateMany({ where: { kind, isActive: true, id: { not: exceptId }, ratio: sameSide(ratio) }, data: { isActive: false } });
  }

  async create(actor: Actor, dto: CreateStatementTemplateDto) {
    const updatedByName = await this.authorName(actor.userId);
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.statementTemplate.create({
        data: { ...this.data(dto, dto.kind), name: dto.name, kind: dto.kind, isActive: !!dto.isActive, elements: clean(dto.elements ?? [], dto.kind) as Prisma.InputJsonValue, updatedByName },
        select: SELECT,
      });
      if (row.isActive) {
        assertPrintable(row, RULES);
        await this.deactivateOthers(tx, row.kind, row.id, row.ratio);
      }
      return row;
    });
  }

  async update(actor: Actor, id: string, dto: UpdateStatementTemplateDto) {
    const current = await this.get(id);
    const kind = dto.kind ?? current.kind;
    // A design moved to the other statement keeps only the parts that statement has.
    const elements = dto.elements ?? (dto.kind && dto.kind !== current.kind ? (current.elements as unknown[]) : undefined);
    const updatedByName = await this.authorName(actor.userId);
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.statementTemplate.update({
        where: { id },
        data: { ...this.data({ ...dto, elements }, kind), ...(dto.kind !== undefined && { kind }), ...(dto.isActive !== undefined && { isActive: dto.isActive }), updatedByName },
        select: SELECT,
      });
      if (row.isActive) {
        assertPrintable(row, RULES, current);
        await this.deactivateOthers(tx, row.kind, row.id, row.ratio);
      }
      return row;
    });
  }

  async duplicate(actor: Actor, id: string) {
    const source = await this.get(id);
    return this.prisma.statementTemplate.create({
      data: {
        name: `${source.name} (نسخة)`.slice(0, 80),
        kind: source.kind,
        isActive: false,
        ratio: source.ratio,
        background: source.background,
        backgroundImage: source.backgroundImage,
        confirmedBackground: source.confirmedBackground,
        elements: source.elements as Prisma.InputJsonValue,
        updatedByName: await this.authorName(actor.userId),
      },
      select: SELECT,
    });
  }

  async remove(id: string) {
    await this.get(id);
    await this.prisma.statementTemplate.delete({ where: { id } });
    return { success: true };
  }

  // ---------------------------------------------------------------- printing

  /**
   * The statement's number: given the first time this supplier's statement for these days (and filter) is printed, and
   * kept when it is printed again, so a statement sent twice carries one number.
   */
  private async issue(actor: Actor, kind: StatementDocKind, party: { id: string; name: string }, from: string, to: string, scope: string) {
    const key = { kind, partyId: party.id, from, to, scope };
    const found = await this.prisma.statementIssue.findUnique({ where: { kind_partyId_from_to_scope: key } });
    if (found) return found;
    try {
      return await this.prisma.$transaction(async (tx) =>
        tx.statementIssue.create({ data: { ...key, partyName: party.name, code: await nextCode(tx, PREFIX[kind], riyadhToday()), issuedByName: actor.name ?? null } }),
      );
    } catch (err) {
      // Two prints at once: the other one's number wins.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return this.prisma.statementIssue.findUniqueOrThrow({ where: { kind_partyId_from_to_scope: key } });
      throw err;
    }
  }

  /** The company, the employee printing and their branch, and the branches for the footer. */
  private async common(actor: Actor) {
    const [settings, branches, branch] = await Promise.all([
      this.ledger.invoiceSettings(this.prisma),
      this.prisma.branch.findMany({ where: { isActive: true }, orderBy: { createdAt: 'asc' }, select: { name: true } }),
      actor.branchId ? this.prisma.branch.findUnique({ where: { id: actor.branchId }, select: { name: true, city: true } }) : null,
    ]);
    return {
      seller: {
        name: settings.sellerName,
        tagline: settings.sellerTagline,
        vatNumber: settings.vatNumber,
        crNumber: settings.crNumber,
        city: settings.sellerCity,
        contacts: settings.invoiceContacts.split('\n').map((line) => line.trim()).filter(Boolean),
      },
      branches: branches.map((b) => b.name),
      contactName: actor.name ?? null,
      branchName: branch ? [branch.name, branch.city].filter(Boolean).join(' · ') : 'الإدارة العامة',
    };
  }

  /** The voucher (PV) each payment was posted from, when it came from «السندات». */
  private async voucherCodes(where: Prisma.FinanceVoucherWhereInput) {
    const vouchers = await this.prisma.financeVoucher.findMany({ where, select: { code: true, hotelPaymentId: true, busOfficePaymentId: true } });
    return new Map(vouchers.map((v) => [v.hotelPaymentId ?? v.busOfficePaymentId ?? '', v.code]));
  }

  /** كشف حساب الفندق on the A4 form: the stays as room lines (early check-in nights on their own line), payments and the balance. */
  async hotelPrintable(actor: Actor, dto: HotelStatementPrintDto) {
    const scope = dto.scope === 'all' ? 'all' : 'ended';
    const statement = (await this.hotels.accountStatement({ hotel: dto.hotel, from: dto.from, to: dto.to, scope, trip: dto.trip || undefined }, actor as ScopeUser)) as any;
    if (!statement.hotel) throw new NotFoundException('الفندق غير موجود');
    const hotel = statement.hotel;
    const rows: any[] = statement.rows;
    const payments: any[] = statement.payments.filter((p: any) => !p.voidedAt);
    const tripIds = [...new Set(rows.map((r) => r.tripId as string))];
    const [requests, codes, common] = await Promise.all([
      this.prisma.supplierRequest.findMany({
        where: { kind: 'ROOM_BOOKING', partyId: hotel.id, tripId: { in: tripIds }, status: { notIn: ['CANCELLED', 'REJECTED'] } },
        orderBy: { createdAt: 'asc' },
        select: { tripId: true, code: true },
      }),
      this.voucherCodes({ hotelPaymentId: { in: payments.map((p) => p.id) } }),
      this.common(actor),
    ]);
    const requestOf = new Map(requests.map((r) => [r.tripId, r.code]));

    const lines: object[] = [];
    const nightsByType = new Map<string, number>();
    const addNights = (key: string, value: number) => nightsByType.set(key, (nightsByType.get(key) ?? 0) + value);
    let roomNights = 0;
    for (const row of rows) {
      const base = { tripId: row.tripId, tripCode: row.tripCode, requestCode: requestOf.get(row.tripId) ?? null, reference: row.reference, checkIn: dayOf(row.checkIn), checkOut: dayOf(row.checkOut), unit: row.rateUnit };
      for (const type of row.byType) {
        // An early check-in bills its first night at the early rate: that night is a line of its own, the rest at the room's rate.
        const regularNights = type.earlyCheckIn ? type.nights - 1 : type.nights;
        if (regularNights > 0) {
          lines.push({ ...base, type: type.type, early: false, units: type.units, nights: regularNights, roomNights: type.units * regularNights, rate: type.rate, amount: round(type.units * regularNights * type.rate) });
          addNights(type.type, type.units * regularNights);
          roomNights += type.units * regularNights;
        }
        if (type.earlyCheckIn) {
          lines.push({ ...base, type: type.type, early: true, units: type.units, nights: 1, roomNights: type.units, rate: type.earlyRate, amount: round(type.units * type.earlyRate) });
          addNights(`EARLY_${type.type}`, type.units);
          roomNights += type.units;
        }
      }
      if (row.extraCost) lines.push({ ...base, type: 'EXTRA', early: false, units: 0, nights: 0, roomNights: 0, rate: 0, amount: row.extraCost });
    }
    // Rooms of companies' bus charters (حجز باصات): a line each, its company in the reference column.
    for (const row of (statement.charters ?? []) as any[]) {
      lines.push({ tripId: `charter-${row.id}`, tripCode: row.code, requestCode: null, reference: row.company, checkIn: dayOf(row.checkIn), checkOut: dayOf(row.checkOut), unit: row.rateUnit, type: row.type, early: false, units: row.quantity, nights: row.nights, roomNights: row.quantity * row.nights, rate: row.rate, amount: round(row.cost) });
      addNights(row.type, row.quantity * row.nights);
      roomNights += row.quantity * row.nights;
    }

    const extras = [
      ...statement.charges.map((c: any) => ({ date: c.spentOn, tripCode: c.tripCode, item: c.categoryName, notes: c.notes, amount: c.amount, sign: 1 })),
      ...statement.prepayments.map((c: any) => ({ date: c.spentOn, tripCode: c.tripCode, item: `سداد من حساب الرحلة · ${c.categoryName}`, notes: c.notes, amount: c.amount, sign: -1 })),
    ];
    const paid = round(payments.reduce((sum, p) => sum + Number(p.amount), 0));
    const s = statement.summary;
    const issue = await this.issue(actor, 'HOTEL', hotel, statement.from, statement.to, `${scope}${dto.trip ? `:${dto.trip}` : ''}`);
    const tripCode = dto.trip ? rows.find((r) => r.tripId === dto.trip)?.tripCode ?? null : null;
    return {
      kind: 'HOTEL' as const,
      code: issue.code,
      issueDate: riyadhToday(),
      firstIssuedAt: issue.issuedAt,
      from: statement.from,
      to: statement.to,
      scope,
      tripCode,
      party: { id: hotel.id, name: hotel.name, ...contactOf(hotel.contactName, hotel.phone), city: hotel.city, address: hotel.address },
      hotel: { rateUnit: hotel.rateUnit, nightlyRate: hotel.nightlyRate, privateNightlyRate: hotel.privateNightlyRate, earlyCheckInRate: hotel.earlyCheckInRate },
      lines,
      extras,
      payments: payments.map((p) => ({ date: dayOf(p.paidAt), voucher: codes.get(p.id) ?? null, method: METHODS[p.method] ?? p.method, reference: p.reference, notes: p.notes, amount: Number(p.amount) })),
      byType: [...nightsByType.entries()].map(([key, nights]) => ({ key, nights })),
      summary: {
        requests: rows.length + (statement.charters?.length ?? 0),
        rooms: s.rooms,
        roomNights,
        charges: s.bills,
        extras: s.extras,
        prepaid: s.prepaid,
        netDue: s.balance,
        paid,
        balance: round(s.balance - paid),
      },
      ...common,
    };
  }

  /** كشف حساب مكتب الباصات on the A4 form: the contract rates, the ended trips with their expenses, payments and the balance. */
  async busPrintable(actor: Actor, dto: BusStatementPrintDto) {
    const statement = (await this.buses.statement(dto.office, { from: dto.from, to: dto.to }, actor as ScopeUser)) as any;
    const office = statement.office;
    const rows: any[] = statement.rows;
    const payments: any[] = statement.payments.filter((p: any) => !p.voidedAt);
    const [legs, codes, common] = await Promise.all([
      this.prisma.trip.findMany({ where: { id: { in: rows.map((r) => r.tripId) } }, select: { id: true, reverseOfTripId: true } }),
      this.voucherCodes({ busOfficePaymentId: { in: payments.map((p) => p.id) } }),
      this.common(actor),
    ]);
    const returning = new Set(legs.filter((t) => t.reverseOfTripId).map((t) => t.id));
    const totals = rows.reduce((sum, r) => ({ driver: sum.driver + r.driverExpense, delegation: sum.delegation + r.delegationExpense }), { driver: 0, delegation: 0 });
    const s = statement.summary;
    const issue = await this.issue(actor, 'BUS', office, statement.from, statement.to, '');
    return {
      kind: 'BUS' as const,
      code: issue.code,
      issueDate: riyadhToday(),
      firstIssuedAt: issue.issuedAt,
      from: statement.from,
      to: statement.to,
      party: { id: office.id, name: office.name, ...contactOf(office.contactName, office.phone), contractNumber: office.contractNumber, buses: statement.buses.length },
      rates: office.rates.map((r: any) => ({ origin: r.origin, destination: r.destination, price: Number(r.price) })),
      lines: rows.map((r) => ({
        tripId: r.tripId,
        tripCode: r.tripCode,
        date: r.departureTime,
        // A round trip is one line, its way back added to it.
        direction: r.returnTrip ? 'ROUND' : returning.has(r.tripId) ? 'RETURN' : 'OUTBOUND',
        returnTripCode: r.returnTrip?.tripCode ?? null,
        origin: r.origin,
        destination: r.destination,
        plate: r.busPlate,
        rentalMissing: r.rentalMissing,
        rent: r.rental,
        driver: r.driverExpense,
        delegation: r.delegationExpense,
        tripDeductions: r.tripDeductions ?? 0,
        expenses: r.expenses,
        due: r.due,
      })).concat(
        // حجز باصات: a bus hired whole by a company, owed its way there and way back, with no trip expenses.
        (statement.charters ?? []).map((c: any) => ({
          tripId: `charter-${c.charterId}-${c.busPlate}`,
          tripCode: c.code,
          date: c.startDate,
          direction: 'ROUND' as const,
          returnTripCode: null,
          origin: `حجز باصات · ${c.company}`,
          destination: c.route ?? `${c.days} يوم حتى ${c.endDate}`,
          plate: c.busPlate,
          rentalMissing: false,
          rent: c.due,
          driver: 0,
          delegation: 0,
          tripDeductions: 0,
          expenses: 0,
          due: c.due,
        })),
      ),
      payments: payments.map((p) => ({ date: dayOf(p.paidAt), voucher: codes.get(p.id) ?? null, method: METHODS[p.method] ?? p.method, reference: p.reference, notes: p.notes, amount: Number(p.amount) })),
      summary: {
        trips: s.trips + (s.charters ?? 0),
        rent: round(s.rental + (s.chartersDue ?? 0)),
        driver: round(totals.driver),
        delegation: round(totals.delegation),
        /** Trip-account lines posted to the bus company, taken off the rent (inside expenses). */
        tripDeductions: s.tripDeductions ?? 0,
        /** The office's running account to date: opening balance + every finished trip − every payment. */
        accountBalance: statement.account?.balance ?? null,
        expenses: s.expenses,
        netDue: s.due,
        paid: s.paid,
        balance: s.remaining,
        missingRental: s.missingRental,
      },
      ...common,
    };
  }
}

@ApiTags('Supplier statements (كشوف حساب الموردين)')
@Controller('statement-docs')
@ApiBearerAuth()
export class StatementDocsController {
  constructor(private docs: StatementDocsService) {}

  @Get('templates')
  @RequirePermission('hotels.rates', 'buses.rates', 'statements.design')
  @ApiOperation({ summary: 'Statement designs, optionally of one kind; the active one of a kind prints its statements' })
  list(@Query() query: StatementTemplatesQuery) {
    return this.docs.list(query.kind);
  }

  @Get('templates/:id')
  @RequirePermission('hotels.rates', 'buses.rates', 'statements.design')
  @ApiOperation({ summary: 'A statement design' })
  get(@Param('id') id: string) {
    return this.docs.get(id);
  }

  @Post('templates')
  @RequirePermission('statements.design')
  @ApiOperation({ summary: 'Add a statement design' })
  create(@Req() req, @Body() dto: CreateStatementTemplateDto) {
    return this.docs.create(req.user, dto);
  }

  @Patch('templates/:id')
  @RequirePermission('statements.design')
  @ApiOperation({ summary: 'Edit a statement design, or turn it on for its kind' })
  update(@Req() req, @Param('id') id: string, @Body() dto: UpdateStatementTemplateDto) {
    return this.docs.update(req.user, id, dto);
  }

  @Post('templates/:id/duplicate')
  @RequirePermission('statements.design')
  @ApiOperation({ summary: 'Copy a statement design (the copy starts off)' })
  duplicate(@Req() req, @Param('id') id: string) {
    return this.docs.duplicate(req.user, id);
  }

  @Delete('templates/:id')
  @RequirePermission('statements.design')
  @ApiOperation({ summary: 'Delete a statement design' })
  remove(@Param('id') id: string) {
    return this.docs.remove(id);
  }

  @Post('hotel')
  @RequirePermission('hotels.rates')
  @ApiOperation({ summary: 'A hotel statement as printed (SH number given on first print, kept after)' })
  hotel(@Req() req, @Body() dto: HotelStatementPrintDto) {
    if (dto.from > dto.to) throw new BadRequestException('الفترة غير صحيحة');
    return this.docs.hotelPrintable(req.user, dto);
  }

  @Post('bus')
  @RequirePermission('buses.rates')
  @ApiOperation({ summary: 'A bus office statement as printed (SB number given on first print, kept after)' })
  bus(@Req() req, @Body() dto: BusStatementPrintDto) {
    if (dto.from > dto.to) throw new BadRequestException('الفترة غير صحيحة');
    return this.docs.busPrintable(req.user, dto);
  }
}

/** كشوف حساب الموردين المطبوعة وتصاميمها. The hotel and bus statements are read through their own services, as the vouchers module does. */
@Module({
  imports: [CashModule],
  controllers: [StatementDocsController],
  providers: [StatementDocsService, HotelsService, BusAccountsService, TripAccountsService],
})
export class StatementDocsModule {}
