import { BadRequestException, Body, Controller, Delete, Get, Injectable, Module, NotFoundException, Param, Patch, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags, PartialType } from '@nestjs/swagger';
import { FinanceVoucherKind, Prisma } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsArray, IsBoolean, IsIn, IsNumber, IsOptional, IsString, Length, Matches, Max, MaxLength, Min } from 'class-validator';
import { DESIGN_NEEDS } from '../../common/design-check';
import { assertPrintable } from '../../common/design-guard';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { PrismaService } from '../../common/services/prisma.service';
import { cleanElements, imageUrl } from '../room-cards/room-cards.module';

/**
 * What a printed voucher can show; the panel fills them from the voucher (voucherValues in durob-admin/lib/voucherDesign.ts),
 * so keep the two lists in step. Only these may feed a QR code or a barcode.
 */
export const VOUCHER_FIELDS = [
  'code', 'kindLabel', 'date', 'time', 'statusLabel', 'partyPhrase', 'partyLabel', 'partyName', 'partyDetail', 'amount', 'amountInWords',
  'methodLabel', 'reference', 'description', 'item', 'invoiceCode', 'invoiceTotal', 'branchName', 'tripCode', 'statementMonth',
  'balanceBefore', 'balanceAfter', 'createdByName', 'approvedByName', 'postedByName', 'sellerName', 'sellerTagline',
  'sellerVat', 'sellerCr', 'sellerCity', 'sellerContacts', 'branches', 'printedByName', 'printedAt',
] as const;

const PAPERS = ['A4', 'THERMAL'] as const;
const KINDS: FinanceVoucherKind[] = ['RECEIPT', 'PAYMENT'];
/** The designer's layers for paper: no guests list (that is the room card's). */
const TYPES = ['text', 'qr', 'barcode', 'image', 'shape'] as const;
const COLOR = /^(#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?|transparent)$/;
/**
 * brand:<key> is one of the site's logos (الإعدادات ← إدارة الشعارات, or one that ships with the panel), read when printing so
 * a new logo reaches every design. Keep the keys in step with BRAND_LOGO_SOURCES in durob-admin/lib/brand.ts.
 */
const BRAND_LOGO_SRC = /^brand:(invoice|app|sidebar|sidebarExpanded|favicon|navy|white|fullWhite|markWhite|mark)$/;
const voucherImage = (value: unknown) => (typeof value === 'string' && BRAND_LOGO_SRC.test(value) ? value : imageUrl(value));
const clean = (raw: unknown) => cleanElements(raw, { types: TYPES, fields: VOUCHER_FIELDS, image: voucherImage }) as Prisma.InputJsonValue;

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

class CreateVoucherTemplateDto {
  @trimmed() @IsString() @Length(2, 80) name: string;
  /** null or missing: receipts and payments both. */
  @IsOptional() @IsIn(KINDS) kind?: FinanceVoucherKind | null;
  @IsIn(PAPERS) paper: (typeof PAPERS)[number];
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsOptional() @IsNumber() @Min(0.3) @Max(3) ratio?: number;
  @IsOptional() @IsString() @Matches(COLOR) background?: string;
  @IsOptional() @IsString() @MaxLength(300) backgroundImage?: string | null;
  /** The background staff confirmed as free of sample data. */
  @IsOptional() @IsString() @MaxLength(300) confirmedBackground?: string | null;
  @IsOptional() @IsArray() elements?: unknown[];
}

class UpdateVoucherTemplateDto extends PartialType(CreateVoucherTemplateDto) {}

const SELECT = {
  id: true,
  name: true,
  kind: true,
  paper: true,
  isActive: true,
  ratio: true,
  background: true,
  backgroundImage: true,
  confirmedBackground: true,
  elements: true,
  adoptedByName: true,
  adoptedAt: true,
  updatedByName: true,
  updatedAt: true,
} satisfies Prisma.VoucherTemplateSelect;

const RULES = { fields: VOUCHER_FIELDS, needs: DESIGN_NEEDS.VOUCHER };

type Actor = { userId: string };

@Injectable()
export class VoucherTemplatesService {
  constructor(private prisma: PrismaService) {}

  list() {
    return this.prisma.voucherTemplate.findMany({ orderBy: [{ paper: 'asc' }, { isActive: 'desc' }, { updatedAt: 'desc' }], select: SELECT });
  }

  /** The adopted designs, for printing. */
  adopted() {
    return this.prisma.voucherTemplate.findMany({ where: { isActive: true }, select: SELECT });
  }

  async get(id: string) {
    const template = await this.prisma.voucherTemplate.findUnique({ where: { id }, select: SELECT });
    if (!template) throw new NotFoundException('التصميم غير موجود');
    return template;
  }

  private async authorName(userId: string) {
    return (await this.prisma.user.findUnique({ where: { id: userId }, select: { name: true } }))?.name ?? null;
  }

  private data(dto: UpdateVoucherTemplateDto) {
    return {
      ...(dto.name !== undefined && { name: dto.name }),
      ...(dto.ratio !== undefined && { ratio: dto.ratio }),
      ...(dto.background !== undefined && { background: dto.background }),
      ...(dto.backgroundImage !== undefined && { backgroundImage: imageUrl(dto.backgroundImage) }),
      ...(dto.confirmedBackground !== undefined && { confirmedBackground: imageUrl(dto.confirmedBackground) }),
      ...(dto.elements !== undefined && { elements: clean(dto.elements) }),
    };
  }

  /**
   * Adopting a design retires the other adopted one of the same paper and kind: one official design for each. On A4 that
   * is one for portrait and one for landscape, as the employee picks on every print (تصميم الطباعة).
   */
  private async adopt(tx: Prisma.TransactionClient, id: string, paper: string, kind: FinanceVoucherKind | null, name: string | null) {
    const { ratio } = await tx.voucherTemplate.findUniqueOrThrow({ where: { id }, select: { ratio: true } });
    const side = paper === 'A4' ? { ratio: ratio > 1 ? { gt: 1 } : { lte: 1 } } : {};
    await tx.voucherTemplate.updateMany({ where: { paper, kind, isActive: true, id: { not: id }, ...side }, data: { isActive: false } });
    await tx.voucherTemplate.update({ where: { id }, data: { adoptedByName: name, adoptedAt: new Date() } });
  }

  async create(actor: Actor, dto: CreateVoucherTemplateDto) {
    const name = await this.authorName(actor.userId);
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.voucherTemplate.create({
        data: { ...this.data(dto), name: dto.name, paper: dto.paper, kind: dto.kind || null, isActive: !!dto.isActive, elements: clean(dto.elements ?? []), updatedByName: name },
        select: { id: true },
      });
      if (dto.isActive) await this.adopt(tx, row.id, dto.paper, dto.kind || null, name);
      const saved = await tx.voucherTemplate.findUniqueOrThrow({ where: { id: row.id }, select: SELECT });
      if (saved.isActive) assertPrintable(saved, RULES);
      return saved;
    });
  }

  async update(actor: Actor, id: string, dto: UpdateVoucherTemplateDto) {
    const current = await this.get(id);
    const paper = dto.paper ?? current.paper;
    const kind = dto.kind !== undefined ? dto.kind || null : current.kind;
    const isActive = dto.isActive ?? current.isActive;
    const name = await this.authorName(actor.userId);
    return this.prisma.$transaction(async (tx) => {
      await tx.voucherTemplate.update({ where: { id }, data: { ...this.data(dto), paper, kind, isActive, updatedByName: name } });
      // Adopted now, or still adopted after moving to another paper or kind.
      const turned = dto.ratio !== undefined && (dto.ratio > 1) !== (current.ratio > 1);
      if (isActive && (!current.isActive || paper !== current.paper || kind !== current.kind || turned)) await this.adopt(tx, id, paper, kind, name);
      const saved = await tx.voucherTemplate.findUniqueOrThrow({ where: { id }, select: SELECT });
      if (saved.isActive) assertPrintable(saved, RULES, current);
      return saved;
    });
  }

  async duplicate(actor: Actor, id: string) {
    const source = await this.get(id);
    return this.prisma.voucherTemplate.create({
      data: {
        name: `${source.name} (نسخة)`.slice(0, 80),
        kind: source.kind,
        paper: source.paper,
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
    const template = await this.get(id);
    if (template.isActive) throw new BadRequestException('هذا التصميم معتمد للطباعة؛ ألغِ اعتماده أو اعتمد غيره قبل حذفه');
    await this.prisma.voucherTemplate.delete({ where: { id } });
    return { ok: true };
  }
}

@ApiTags('Voucher designs')
@Controller('voucher-templates')
@ApiBearerAuth()
class VoucherTemplatesController {
  constructor(private templates: VoucherTemplatesService) {}

  @Get()
  @RequirePermission('vouchers.view', 'vouchers.design')
  @ApiOperation({ summary: 'Every voucher print design' })
  list() {
    return this.templates.list();
  }

  @Get('adopted')
  // Whoever prints a voucher (finance, or a bus charter's receipt) prints it on the adopted design.
  @RequirePermission('vouchers.view', 'vouchers.create', 'charters.view', 'charters.create')
  @ApiOperation({ summary: 'The officially adopted designs that printing uses' })
  adopted() {
    return this.templates.adopted();
  }

  @Get(':id')
  @RequirePermission('vouchers.view', 'vouchers.design')
  get(@Param('id') id: string) {
    return this.templates.get(id);
  }

  @Post()
  @RequirePermission('vouchers.design')
  @ApiOperation({ summary: 'Add a voucher print design' })
  create(@Req() req, @Body() dto: CreateVoucherTemplateDto) {
    return this.templates.create(req.user, dto);
  }

  @Patch(':id')
  @RequirePermission('vouchers.design')
  @ApiOperation({ summary: 'Change a design, or adopt it officially (isActive) for its paper and kind' })
  update(@Req() req, @Param('id') id: string, @Body() dto: UpdateVoucherTemplateDto) {
    return this.templates.update(req.user, id, dto);
  }

  @Post(':id/duplicate')
  @RequirePermission('vouchers.design')
  duplicate(@Req() req, @Param('id') id: string) {
    return this.templates.duplicate(req.user, id);
  }

  @Delete(':id')
  @RequirePermission('vouchers.design')
  remove(@Param('id') id: string) {
    return this.templates.remove(id);
  }
}

@Module({
  controllers: [VoucherTemplatesController],
  providers: [VoucherTemplatesService],
})
export class VoucherTemplatesModule {}
