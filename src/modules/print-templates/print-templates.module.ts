import { BadRequestException, Body, Controller, Delete, Get, Injectable, Module, Param, Put, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Prisma } from '@prisma/client';
import { IsObject } from 'class-validator';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { PrismaService } from '../../common/services/prisma.service';
import { branchContacts } from '../../common/utils/branch-contacts.util';
import { INVOICE_SETTING_DEFAULTS } from '../../common/utils/invoice.util';

/**
 * تصميم الطباعة: the look of each printed document on A4 portrait and landscape. A document is a page's print, named by
 * a key both the panel and the cashier use (durob-admin/lib/printDocs.ts); "*" is the look all documents start from.
 * The settings are read by durob-admin/lib/printDesign.ts; keep the two lists of settings in step.
 */

const ORIENTATIONS = ['portrait', 'landscape'] as const;
type Orientation = (typeof ORIENTATIONS)[number];
const DOC_KEY = /^(\*|[a-z0-9][a-z0-9.-]{0,79})$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const HEADERS = ['form', 'band', 'line', 'minimal', 'none'];
const LOGOS = ['right', 'center', 'left', 'none'];

const text = (value: unknown, max: number) => (typeof value === 'string' ? value.trim().slice(0, max) : undefined);
const bool = (value: unknown) => (typeof value === 'boolean' ? value : undefined);
const number = (value: unknown, min: number, max: number) => (typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : undefined);
const oneOf = (value: unknown, list: string[]) => (typeof value === 'string' && list.includes(value) ? value : undefined);
const color = (value: unknown) => (typeof value === 'string' && COLOR.test(value) ? value : undefined);

/** Keeps only the settings the print knows, each within its bounds; anything else is dropped. */
export function cleanPrintSettings(raw: Record<string, unknown>) {
  const hidden: Record<string, string[]> = {};
  if (raw.hiddenColumns && typeof raw.hiddenColumns === 'object' && !Array.isArray(raw.hiddenColumns)) {
    for (const [table, labels] of Object.entries(raw.hiddenColumns as Record<string, unknown>).slice(0, 30)) {
      if (!Array.isArray(labels)) continue;
      const kept = labels.map((label) => text(label, 60)).filter((label): label is string => !!label).slice(0, 40);
      const name = table.trim().slice(0, 80);
      if (name && kept.length) hidden[name] = kept;
    }
  }
  const settings = {
    title: text(raw.title, 120),
    subtitle: text(raw.subtitle, 200),
    header: oneOf(raw.header, HEADERS),
    logo: oneOf(raw.logo, LOGOS),
    accent: color(raw.accent),
    tableHead: color(raw.tableHead),
    tableHeadText: color(raw.tableHeadText),
    zebra: bool(raw.zebra),
    tableStyle: bool(raw.tableStyle),
    fontScale: number(raw.fontScale, 0.7, 1.4),
    margin: number(raw.margin, 4, 30),
    companyLine: bool(raw.companyLine),
    showPrintedAt: bool(raw.showPrintedAt),
    showPrintedBy: bool(raw.showPrintedBy),
    runningHeader: bool(raw.runningHeader),
    pageNumbers: bool(raw.pageNumbers),
    signatures: Array.isArray(raw.signatures) ? raw.signatures.map((label) => text(label, 40)).filter((label): label is string => !!label).slice(0, 6) : undefined,
    footerNote: text(raw.footerNote, 400),
    // An empty list is kept: it says every column prints, where the document's ready form leaves some off.
    hiddenColumns: raw.hiddenColumns && typeof raw.hiddenColumns === 'object' && !Array.isArray(raw.hiddenColumns) ? hidden : undefined,
  };
  return Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined)) as Prisma.InputJsonObject;
}

class PrintTemplateDto {
  @IsObject()
  settings!: Record<string, unknown>;
}

const keyOf = (key: string) => {
  if (!DOC_KEY.test(key)) throw new BadRequestException('اسم المستند غير صالح');
  return key;
};
const orientationOf = (value: string): Orientation => {
  if (!(ORIENTATIONS as readonly string[]).includes(value)) throw new BadRequestException('اتجاه الورقة طولي أو عرضي');
  return value as Orientation;
};

@Injectable()
class PrintTemplatesService {
  constructor(private prisma: PrismaService) {}

  list() {
    return this.prisma.printTemplate.findMany({ orderBy: [{ docKey: 'asc' }, { orientation: 'asc' }] });
  }

  /** What one document prints with: its own design and the shared one, for each orientation (null where none is saved). */
  async forDoc(key: string) {
    const [rows, stored, branches] = await Promise.all([
      this.prisma.printTemplate.findMany({ where: { docKey: { in: ['*', keyOf(key)] } } }),
      this.prisma.setting.findMany({ where: { key: { in: ['sellerName', 'sellerTagline', 'vatNumber', 'crNumber', 'sellerCity'] } } }),
      branchContacts(this.prisma),
    ]);
    const settings: Record<string, string> = { ...INVOICE_SETTING_DEFAULTS, ...Object.fromEntries(stored.map((row) => [row.key, row.value])) };
    const pick = (docKey: string, orientation: Orientation) => rows.find((row) => row.docKey === docKey && row.orientation === orientation)?.settings ?? null;
    return {
      shared: { portrait: pick('*', 'portrait'), landscape: pick('*', 'landscape') },
      /** The company line under the logo (الإعدادات ← بيانات الفاتورة). */
      company: { name: settings.sellerName ?? '', tagline: settings.sellerTagline ?? '', vatNumber: settings.vatNumber ?? '', crNumber: settings.crNumber ?? '', city: settings.sellerCity ?? '', branches },
      doc: key === '*' ? { portrait: null, landscape: null } : { portrait: pick(key, 'portrait'), landscape: pick(key, 'landscape') },
    };
  }

  save(actor: { name?: string | null }, key: string, orientation: string, dto: PrintTemplateDto) {
    const docKey = keyOf(key);
    const side = orientationOf(orientation);
    const settings = cleanPrintSettings(dto.settings ?? {});
    if (JSON.stringify(settings).length > 20_000) throw new BadRequestException('التصميم أكبر من المسموح');
    return this.prisma.printTemplate.upsert({
      where: { docKey_orientation: { docKey, orientation: side } },
      create: { docKey, orientation: side, settings, updatedByName: actor.name ?? null },
      update: { settings, updatedByName: actor.name ?? null },
    });
  }

  /** Back to the built-in look (or, for a document, to the shared one). */
  async reset(key: string, orientation: string) {
    await this.prisma.printTemplate.deleteMany({ where: { docKey: keyOf(key), orientation: orientationOf(orientation) } });
    return { ok: true };
  }
}

@ApiTags('Print designs')
@Controller('print-templates')
@ApiBearerAuth()
class PrintTemplatesController {
  constructor(private templates: PrintTemplatesService) {}

  @Get()
  @RequirePermission('print.design')
  @ApiOperation({ summary: 'Every saved print design' })
  list() {
    return this.templates.list();
  }

  /** Read by every print, so anyone signed in may read it. */
  @Get('doc/:key')
  @ApiOperation({ summary: 'The designs one printed document uses: its own and the shared one, portrait and landscape' })
  forDoc(@Param('key') key: string) {
    return this.templates.forDoc(key);
  }

  @Put(':key/:orientation')
  @RequirePermission('print.design')
  @ApiOperation({ summary: 'Save the design of a document (or "*" for all) in one orientation' })
  save(@Req() req, @Param('key') key: string, @Param('orientation') orientation: string, @Body() dto: PrintTemplateDto) {
    return this.templates.save(req.user, key, orientation, dto);
  }

  @Delete(':key/:orientation')
  @RequirePermission('print.design')
  reset(@Param('key') key: string, @Param('orientation') orientation: string) {
    return this.templates.reset(key, orientation);
  }
}

@Module({
  controllers: [PrintTemplatesController],
  providers: [PrintTemplatesService],
})
export class PrintTemplatesModule {}
