import { BadRequestException, Body, Controller, Delete, Get, Injectable, Module, NotFoundException, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags, PartialType } from '@nestjs/swagger';
import { Prisma, SupplierRequestKind } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsArray, IsBoolean, IsEnum, IsNumber, IsOptional, IsString, Length, Matches, Max, MaxLength, Min } from 'class-validator';
import { DESIGN_NEEDS } from '../../common/design-check';
import { assertPrintable } from '../../common/design-guard';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { PrismaService } from '../../common/services/prisma.service';
import { cleanElements, fixedTextMark, imageUrl } from '../room-cards/room-cards.module';

/**
 * What a letter's text layers can show; the panel fills them from the request (letterValues in
 * durob-admin/lib/letterDesign.ts), so keep the two lists in step. Only these may feed a QR code.
 */
export const LETTER_FIELDS = [
  'code', 'kindTitle', 'kindTitleEn', 'date', 'replyBy', 'period', 'tripCode', 'statusLabel',
  'partyName', 'partyAttn', 'partyMobile', 'partyCity', 'partyVat', 'contactName', 'branchName',
  'subtotal', 'vatRate', 'vat', 'total', 'amountInWords', 'confirmationNo',
  'sellerName', 'sellerTagline', 'sellerVat', 'sellerCr', 'sellerCity', 'sellerContacts', 'branches',
] as const;

/** The request's own parts a letter places as one layer each (LETTER_BLOCKS in durob-admin/lib/letterDesign.ts). */
export const LETTER_BLOCKS = ['header', 'info', 'parties', 'lines', 'terms', 'totals', 'confirmation', 'barcode', 'signatures', 'footer'] as const;

const TYPES = ['text', 'qr', 'barcode', 'image', 'shape'] as const;
/**
 * brand:<key> is one of the site's logos (الإعدادات ← إدارة الشعارات, or one that ships with the panel), read when printing so a
 * new logo reaches every letter and statement. Keep the keys in step with BRAND_LOGO_SOURCES in durob-admin/lib/brand.ts.
 */
export const BRAND_LOGO_SRC = /^brand:(invoice|app|sidebar|sidebarExpanded|favicon|navy|white|fullWhite|markWhite|mark)$/;
const letterImage = (value: unknown) => (typeof value === 'string' && BRAND_LOGO_SRC.test(value) ? value : imageUrl(value));
const COLOR = /^(#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?|transparent)$/;
/** Room for a ready PDF opened as layers (its words one layer each); durob-admin passes the same maxLayers. */
const MAX_ELEMENTS = 300;

const num = (value: unknown, min: number, max: number, fallback: number) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

/**
 * The designer's ordinary layers are cleaned as the room cards' are; a block keeps its place, its kind of part and its
 * zoom. Anything else is dropped, so a design saved from a bad request can never break a printed letter.
 */
/** The letter's lists a free table may repeat a row over (LETTER_TABLE_LISTS in durob-admin/lib/letterDesign.ts). */
export const LETTER_TABLE_LISTS = ['lines'] as const;

export function cleanLetterElements(
  raw: unknown,
  { blocks = LETTER_BLOCKS as readonly string[], fields = LETTER_FIELDS as readonly string[], noun = 'الخطاب', lists = LETTER_TABLE_LISTS as readonly string[] } = {},
) {
  if (!Array.isArray(raw)) throw new BadRequestException(`طبقات ${noun} غير صالحة`);
  if (raw.length > MAX_ELEMENTS) throw new BadRequestException(`الحد الأقصى ${MAX_ELEMENTS} طبقة في ${noun}`);
  return raw.map((item: any, index) => {
    if (item?.type === 'table') return cleanTableElement(item, index, lists);
    if (item?.type !== 'block') return cleanElements([item], { types: TYPES, fields, image: letterImage })[0];
    const block = blocks.includes(item?.block) ? item.block : 'lines';
    return {
      id: typeof item?.id === 'string' && /^[\w-]{1,40}$/.test(item.id) ? item.id : `el-${index}`,
      type: 'block',
      block,
      name: typeof item?.name === 'string' ? item.name.slice(0, 60) || undefined : undefined,
      x: num(item?.x, -1, 2, 0.05),
      y: num(item?.y, -1, 2, 0.1),
      w: num(item?.w, 0.01, 3, 0.9),
      h: num(item?.h, 0.005, 3, 0.2),
      rotation: num(item?.rotation, -360, 360, 0),
      opacity: num(item?.opacity, 0, 1, 1),
      hidden: item?.hidden === true || undefined,
      locked: item?.locked === true || undefined,
      fixedText: fixedTextMark(item?.fixedText),
      zoom: num(item?.zoom, 0.4, 2.5, 1),
      table: cleanBlockTable(item?.table),
    };
  });
}

const color = (value: unknown, fallback: string) => (typeof value === 'string' && COLOR.test(value) ? value : fallback);

const MAX_TABLE_ROWS = 100;
const MAX_TABLE_COLUMNS = 30;
const ALIGNS = ['left', 'center', 'right'];

/**
 * A free table staff built themselves (TableElement in durob-admin/lib/roomCard.ts): every row has one cell per column,
 * a merged cell holds its spans, a row may repeat over one of the document's lists. Out-of-range sizes are pulled in.
 */
function cleanTableElement(item: any, index: number, lists: readonly string[]) {
  const rawRows: any[] = Array.isArray(item?.rows) ? item.rows.slice(0, MAX_TABLE_ROWS) : [];
  const rawColumns: any[] = Array.isArray(item?.columns) ? item.columns.slice(0, MAX_TABLE_COLUMNS) : [];
  const count = Math.max(1, rawColumns.length);
  const columns = Array.from({ length: count }, (_, i) => num(rawColumns[i], 0.01, 100, 1));
  const span = (value: unknown, max: number) => {
    const n = Math.round(num(value, 1, max, 1));
    return n > 1 ? n : undefined;
  };
  const rows = (rawRows.length ? rawRows : [{}]).map((row: any, r) => ({
    cells: Array.from({ length: count }, (_, c) => {
      const cell = Array.isArray(row?.cells) ? row.cells[c] : undefined;
      return {
        text: typeof cell?.text === 'string' ? cell.text.slice(0, 500) : '',
        colSpan: span(cell?.colSpan, count - c),
        rowSpan: span(cell?.rowSpan, Math.max(1, Math.min(MAX_TABLE_ROWS, rawRows.length) - r)),
        align: ALIGNS.includes(cell?.align) ? cell.align : undefined,
        bold: typeof cell?.bold === 'boolean' ? cell.bold : undefined,
        color: typeof cell?.color === 'string' && COLOR.test(cell.color) ? cell.color : undefined,
        background: typeof cell?.background === 'string' && COLOR.test(cell.background) ? cell.background : undefined,
      };
    }),
    height: num(row?.height, 0.005, 0.5, 0.032),
    header: row?.header === true || undefined,
    repeat: typeof row?.repeat === 'string' && lists.includes(row.repeat) ? row.repeat : undefined,
  }));
  return {
    id: typeof item?.id === 'string' && /^[\w-]{1,40}$/.test(item.id) ? item.id : `el-${index}`,
    type: 'table',
    name: typeof item?.name === 'string' ? item.name.slice(0, 60) || undefined : undefined,
    x: num(item?.x, -1, 2, 0.05),
    y: num(item?.y, -1, 2, 0.1),
    w: num(item?.w, 0.01, 3, 0.9),
    h: num(item?.h, 0.005, 3, 0.2),
    rotation: num(item?.rotation, -360, 360, 0),
    opacity: num(item?.opacity, 0, 1, 1),
    hidden: item?.hidden === true || undefined,
    locked: item?.locked === true || undefined,
    fixedText: fixedTextMark(item?.fixedText),
    columns,
    rows,
    font: item?.font === 'kufi' ? 'kufi' : 'plex',
    fontSize: num(item?.fontSize, 0.004, 0.1, 0.014),
    color: color(item?.color, '#000000'),
    background: color(item?.background, 'transparent'),
    headerBackground: color(item?.headerBackground, 'transparent'),
    headerColor: color(item?.headerColor, '#000000'),
    borderColor: color(item?.borderColor, '#000000'),
    borderWidth: num(item?.borderWidth, 0, 0.02, 0.0012),
    stripe: color(item?.stripe, 'transparent'),
    padding: num(item?.padding, 0, 0.05, 0.005),
  };
}

const label = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 40) : undefined);

/**
 * How staff laid out a block's table (BlockTable in durob-admin/lib/roomCard.ts): columns in order with width, titles and
 * alignment, the header and the rows. Missing or broken means the built-in table.
 */
function cleanBlockTable(raw: any) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.columns)) return undefined;
  const seen = new Set<string>();
  const columns = raw.columns
    .slice(0, 20)
    .filter((col: any) => typeof col?.key === 'string' && /^\w{1,30}$/.test(col.key) && !seen.has(col.key) && seen.add(col.key))
    .map((col: any) => ({
      key: col.key,
      visible: col.visible !== false,
      width: num(col.width, 1, 100, 10),
      label: label(col.label),
      labelEn: label(col.labelEn),
      align: ['start', 'center', 'end'].includes(col.align) ? col.align : undefined,
    }));
  if (!columns.length) return undefined;
  return {
    columns,
    showHeader: raw.showHeader !== false,
    showEnglish: raw.showEnglish !== false,
    headerHeight: num(raw.headerHeight, 16, 200, 46),
    headerBackground: color(raw.headerBackground, '#0F2A5C'),
    headerColor: color(raw.headerColor, '#FFFFFF'),
    rowHeight: num(raw.rowHeight, 16, 200, 52),
    valueColor: color(raw.valueColor, '#0F2A5C'),
    subColor: color(raw.subColor, '#5A6170'),
    accentColor: color(raw.accentColor, '#7A5C24'),
    stripe: color(raw.stripe, '#FAF7F0'),
    border: color(raw.border, '#E6E0D2'),
    frame: raw.frame !== false,
  };
}

const trimmed = () => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

class CreateLetterTemplateDto {
  @trimmed() @IsString() @Length(2, 80) name: string;
  @IsEnum(SupplierRequestKind) kind: SupplierRequestKind;
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsOptional() @IsNumber() @Min(0.3) @Max(3) ratio?: number;
  @IsOptional() @IsString() @Matches(COLOR) background?: string;
  @IsOptional() @IsString() @MaxLength(300) backgroundImage?: string | null;
  /** The background staff confirmed as free of sample data. */
  @IsOptional() @IsString() @MaxLength(300) confirmedBackground?: string | null;
  @IsOptional() @IsArray() elements?: unknown[];
}

class UpdateLetterTemplateDto extends PartialType(CreateLetterTemplateDto) {}

class LetterTemplatesQuery {
  @IsOptional() @IsEnum(SupplierRequestKind) kind?: SupplierRequestKind;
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
} satisfies Prisma.LetterTemplateSelect;

const RULES = { fields: LETTER_FIELDS, needs: DESIGN_NEEDS.LETTER };

@Injectable()
export class LetterTemplatesService {
  constructor(private prisma: PrismaService) {}

  list(kind?: SupplierRequestKind) {
    return this.prisma.letterTemplate.findMany({ where: kind ? { kind } : {}, orderBy: [{ kind: 'asc' }, { isActive: 'desc' }, { updatedAt: 'desc' }], select: SELECT });
  }

  async get(id: string) {
    const template = await this.prisma.letterTemplate.findUnique({ where: { id }, select: SELECT });
    if (!template) throw new NotFoundException('التصميم غير موجود');
    return template;
  }

  private async authorName(userId: string) {
    return (await this.prisma.user.findUnique({ where: { id: userId }, select: { name: true } }))?.name ?? null;
  }

  private data(dto: UpdateLetterTemplateDto) {
    return {
      ...(dto.name !== undefined && { name: dto.name }),
      ...(dto.ratio !== undefined && { ratio: dto.ratio }),
      ...(dto.background !== undefined && { background: dto.background }),
      ...(dto.backgroundImage !== undefined && { backgroundImage: imageUrl(dto.backgroundImage) }),
      ...(dto.confirmedBackground !== undefined && { confirmedBackground: imageUrl(dto.confirmedBackground) }),
      ...(dto.elements !== undefined && { elements: cleanLetterElements(dto.elements) as Prisma.InputJsonValue }),
    };
  }

  /** One design per kind and orientation prints: turning one on turns off the other of its kind on the same side. */
  private async deactivateOthers(tx: Prisma.TransactionClient, kind: SupplierRequestKind, exceptId: string, ratio: number) {
    await tx.letterTemplate.updateMany({ where: { kind, isActive: true, id: { not: exceptId }, ratio: sameSide(ratio) }, data: { isActive: false } });
  }

  async create(actor: { userId: string }, dto: CreateLetterTemplateDto) {
    const updatedByName = await this.authorName(actor.userId);
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.letterTemplate.create({
        data: { ...this.data(dto), name: dto.name, kind: dto.kind, isActive: !!dto.isActive, elements: cleanLetterElements(dto.elements ?? []) as Prisma.InputJsonValue, updatedByName },
        select: SELECT,
      });
      if (row.isActive) {
        assertPrintable(row, RULES);
        await this.deactivateOthers(tx, row.kind, row.id, row.ratio);
      }
      return row;
    });
  }

  async update(actor: { userId: string }, id: string, dto: UpdateLetterTemplateDto) {
    const current = await this.get(id);
    const updatedByName = await this.authorName(actor.userId);
    const kind = dto.kind ?? current.kind;
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.letterTemplate.update({
        where: { id },
        data: { ...this.data(dto), ...(dto.kind !== undefined && { kind }), ...(dto.isActive !== undefined && { isActive: dto.isActive }), updatedByName },
        select: SELECT,
      });
      if (row.isActive) {
        assertPrintable(row, RULES, current);
        await this.deactivateOthers(tx, row.kind, row.id, row.ratio);
      }
      return row;
    });
  }

  async duplicate(actor: { userId: string }, id: string) {
    const source = await this.get(id);
    return this.prisma.letterTemplate.create({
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
    await this.prisma.letterTemplate.delete({ where: { id } });
    return { success: true };
  }
}

@ApiTags('Supplier requests (طلبات الموردين)')
@Controller('letter-templates')
@ApiBearerAuth()
export class LetterTemplatesController {
  constructor(private templates: LetterTemplatesService) {}

  @Get()
  @RequirePermission('supplier_requests.view', 'supplier_requests.manage', 'supplier_requests.design')
  @ApiOperation({ summary: 'Letter designs, optionally of one kind; the active one of a kind prints its letters' })
  list(@Query() query: LetterTemplatesQuery) {
    return this.templates.list(query.kind);
  }

  @Get(':id')
  @RequirePermission('supplier_requests.view', 'supplier_requests.manage', 'supplier_requests.design')
  @ApiOperation({ summary: 'A letter design' })
  get(@Param('id') id: string) {
    return this.templates.get(id);
  }

  @Post()
  @RequirePermission('supplier_requests.design')
  @ApiOperation({ summary: 'Add a letter design' })
  create(@Req() req, @Body() dto: CreateLetterTemplateDto) {
    return this.templates.create(req.user, dto);
  }

  @Patch(':id')
  @RequirePermission('supplier_requests.design')
  @ApiOperation({ summary: 'Edit a letter design, or turn it on for its kind' })
  update(@Req() req, @Param('id') id: string, @Body() dto: UpdateLetterTemplateDto) {
    return this.templates.update(req.user, id, dto);
  }

  @Post(':id/duplicate')
  @RequirePermission('supplier_requests.design')
  @ApiOperation({ summary: 'Copy a letter design (the copy starts off)' })
  duplicate(@Req() req, @Param('id') id: string) {
    return this.templates.duplicate(req.user, id);
  }

  @Delete(':id')
  @RequirePermission('supplier_requests.design')
  @ApiOperation({ summary: 'Delete a letter design' })
  remove(@Param('id') id: string) {
    return this.templates.remove(id);
  }
}

/** تصاميم الخطابات: the printed look of quotations and bus and room requests. */
@Module({
  controllers: [LetterTemplatesController],
  providers: [LetterTemplatesService],
})
export class LetterTemplatesModule {}
