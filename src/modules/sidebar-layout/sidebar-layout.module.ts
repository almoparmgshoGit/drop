import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Injectable, Module, Param, Put, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PrismaService } from '../../common/services/prisma.service';

/**
 * ترتيب القائمة الجانبية (user request 2026-12-19): the owner orders the sidebar's groups and links and renames them, for
 * every employee, in the control panel and in the cashier program, each its own menu. Only the order and the names are
 * stored: the links themselves, their icons and who may open them stay as each program defines them.
 */
const PROGRAMS = ['panel', 'cashier'] as const;
type Program = (typeof PROGRAMS)[number];
const keyOf = (program: Program) => `sidebarLayout.${program}`;

export type SidebarLayout = { sections: { id: string; title?: string; items: { id: string; name?: string }[] }[] };

const text = (value: unknown, max: number) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/** Keeps only the shape the menus read: ids, and names where the owner wrote one. */
function cleanLayout(raw: unknown): SidebarLayout {
  const sections = Array.isArray((raw as SidebarLayout | null)?.sections) ? (raw as SidebarLayout).sections : null;
  if (!sections) throw new BadRequestException('ترتيب القائمة غير صالح');
  const seenSections = new Set<string>();
  const seenItems = new Set<string>();
  const out: SidebarLayout['sections'] = [];
  for (const section of sections.slice(0, 40)) {
    const id = text(section?.id, 120);
    if (!id || seenSections.has(id)) continue;
    seenSections.add(id);
    const title = text(section.title, 60);
    const items: SidebarLayout['sections'][number]['items'] = [];
    for (const item of Array.isArray(section.items) ? section.items.slice(0, 120) : []) {
      const itemId = text(item?.id, 120);
      if (!itemId || seenItems.has(itemId)) continue;
      seenItems.add(itemId);
      const name = text(item.name, 60);
      items.push(name ? { id: itemId, name } : { id: itemId });
    }
    out.push(title ? { id, title, items } : { id, items });
  }
  return { sections: out };
}

@Injectable()
class SidebarLayoutService {
  constructor(private readonly prisma: PrismaService) {}

  async get(program: Program): Promise<SidebarLayout | null> {
    const row = await this.prisma.setting.findUnique({ where: { key: keyOf(program) } });
    if (!row) return null;
    try {
      return cleanLayout(JSON.parse(row.value));
    } catch {
      return null;
    }
  }

  async save(program: Program, layout: unknown) {
    const value = JSON.stringify(cleanLayout(layout));
    await this.prisma.setting.upsert({ where: { key: keyOf(program) }, create: { key: keyOf(program), value }, update: { value } });
    return this.get(program);
  }

  async reset(program: Program) {
    await this.prisma.setting.deleteMany({ where: { key: keyOf(program) } });
    return null;
  }
}

function programOf(value: string): Program {
  if (!(PROGRAMS as readonly string[]).includes(value)) throw new BadRequestException('برنامج غير معروف');
  return value as Program;
}

/** The owner only (user decision): a manager with every permission still cannot reorder everyone's menu. */
function ownerOnly(req: { user?: { role?: string } }) {
  if (req.user?.role !== 'ADMIN') throw new ForbiddenException('ترتيب القائمة الجانبية للمالك فقط');
}

@ApiTags('Sidebar layout')
@ApiBearerAuth()
@Controller('sidebar-layout')
class SidebarLayoutController {
  constructor(private readonly layouts: SidebarLayoutService) {}

  /** Every signed-in employee reads it: their menu is drawn in this order and with these names. */
  @Get(':program')
  @ApiOperation({ summary: "The owner's order and names for a program's sidebar (null = the built-in menu)" })
  get(@Param('program') program: string) {
    return this.layouts.get(programOf(program));
  }

  @Put(':program')
  @ApiOperation({ summary: "Save the sidebar's order and names for everyone (owner only)" })
  save(@Req() req, @Param('program') program: string, @Body() body: unknown) {
    ownerOnly(req);
    return this.layouts.save(programOf(program), body);
  }

  @Delete(':program')
  @ApiOperation({ summary: 'Back to the built-in sidebar (owner only)' })
  reset(@Req() req, @Param('program') program: string) {
    ownerOnly(req);
    return this.layouts.reset(programOf(program));
  }
}

@Module({ controllers: [SidebarLayoutController], providers: [SidebarLayoutService] })
export class SidebarLayoutModule {}
