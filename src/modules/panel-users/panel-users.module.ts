import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Injectable, Module, NotFoundException, Param, Post, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ArrayUnique, IsArray, IsIn, IsNotEmpty, IsOptional, IsString, Length, MaxLength, MinLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import * as argon2 from 'argon2';
import { PrismaService } from '../../common/services/prisma.service';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { normalizeSaudiPhone } from '../../common/utils/phone.util';
import { ALL_STORABLE_PERMISSIONS, PANEL_JOB_ID, holdsEvery, splitStored } from '../../common/permissions';

/**
 * «مستخدمو لوحة التحكم» (user decision 2026-12-19): who enters the control panel and what they see there, apart from the
 * employees. A person is added with one ready panel role (مدير، محاسب، حجوزات…); the roles are defined on the same page.
 * A panel role is a Rank with panel = true in the job-panel job, held as an additional rank (UserRank), so every
 * permission check already reads it. Admins enter with everything and are listed, not edited.
 */

/** Only panel keys (no program prefix), at either level («فرعه» or «مدينته»). */
const PANEL_STORABLE = ALL_STORABLE_PERMISSIONS.filter((stored) => splitStored(stored).program === 'panel');

class PanelRoleDto {
  @IsString()
  @Length(2, 60)
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  description?: string;

  @IsArray()
  @ArrayUnique()
  @IsIn(PANEL_STORABLE, { each: true })
  permissions: string[];
}

class NewAccountDto {
  @IsString()
  @Length(2, 80)
  name: string;

  @IsString()
  @IsNotEmpty()
  phone: string;

  @IsString()
  @MinLength(8)
  @MaxLength(100)
  password: string;

  @IsOptional()
  @IsString()
  branchId?: string;
}

class AddPanelUserDto {
  @IsString()
  @IsNotEmpty()
  roleId: string;

  /** An existing employee; or newAccount for someone who works only in the panel. */
  @IsOptional()
  @IsString()
  userId?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => NewAccountDto)
  newAccount?: NewAccountDto;
}

class ChangePanelRoleDto {
  @IsString()
  @IsNotEmpty()
  roleId: string;
}

interface Actor {
  userId: string;
  name?: string | null;
  role?: string | null;
  permissions: string[];
  allPermissions?: string[];
  cityIds?: string[] | null;
  allCityPermissions?: string[];
}

const PERSON_SELECT = {
  id: true,
  name: true,
  phone: true,
  role: true,
  blockedAt: true,
  createdAt: true,
  branch: { select: { id: true, name: true } },
  rank: { select: { id: true, name: true, job: { select: { name: true } } } },
  extraRanks: { where: { rank: { panel: true } }, select: { assignedAt: true, assignedByName: true, rank: { select: { id: true, name: true } } } },
} as const;

@Injectable()
class PanelUsersService {
  constructor(private prisma: PrismaService) {}

  private assertWithin(actor: Actor, permissions: string[]) {
    if (!holdsEvery(actor, permissions)) throw new ForbiddenException('لا يمكنك إسناد دور يتجاوز صلاحياتك');
  }

  // ── Roles ────────────────────────────────────────────────────────────────

  async roles() {
    const roles = await this.prisma.rank.findMany({
      where: { panel: true },
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true, description: true, permissions: true, createdAt: true, _count: { select: { extraHolders: true } } },
    });
    return roles.map(({ _count, ...role }) => ({ ...role, holders: _count.extraHolders }));
  }

  private async role(id: string) {
    const role = await this.prisma.rank.findUnique({ where: { id }, select: { id: true, name: true, panel: true, permissions: true } });
    if (!role?.panel) throw new NotFoundException('دور اللوحة غير موجود');
    return role;
  }

  async createRole(actor: Actor, dto: PanelRoleDto) {
    this.assertWithin(actor, dto.permissions);
    return this.prisma.rank
      .create({ data: { name: dto.name.trim(), description: dto.description?.trim() || null, permissions: dto.permissions, role: 'STAFF', jobId: PANEL_JOB_ID, panel: true } })
      .catch((error) => {
        if (error?.code === 'P2002') throw new ConflictException('يوجد دور أو رتبة بهذا الاسم');
        throw error;
      });
  }

  async updateRole(actor: Actor, id: string, dto: PanelRoleDto) {
    const role = await this.role(id);
    // Neither what is given nor what is taken away may go beyond the editor's own permissions.
    const changed = [...dto.permissions.filter((key) => !role.permissions.includes(key)), ...role.permissions.filter((key) => !dto.permissions.includes(key))];
    this.assertWithin(actor, changed);
    const saved = await this.prisma.rank
      .update({ where: { id }, data: { name: dto.name.trim(), description: dto.description?.trim() || null, permissions: dto.permissions } })
      .catch((error) => {
        if (error?.code === 'P2002') throw new ConflictException('يوجد دور أو رتبة بهذا الاسم');
        throw error;
      });
    return saved;
  }

  async removeRole(actor: Actor, id: string) {
    const role = await this.role(id);
    this.assertWithin(actor, role.permissions);
    const holders = await this.prisma.userRank.count({ where: { rankId: id } });
    if (holders > 0) throw new ConflictException(`هذا الدور مُسند إلى ${holders} من المستخدمين، غيّر دورهم أو أزلهم أولًا`);
    await this.prisma.rank.delete({ where: { id } });
    return { success: true };
  }

  // ── People ───────────────────────────────────────────────────────────────

  async list() {
    const people = await this.prisma.user.findMany({
      where: { OR: [{ role: 'ADMIN' }, { role: { not: 'PASSENGER' }, extraRanks: { some: { rank: { panel: true } } } }] },
      select: PERSON_SELECT,
      orderBy: [{ role: 'asc' }, { name: 'asc' }],
    });
    return people.map(({ extraRanks, ...person }) => ({
      ...person,
      admin: person.role === 'ADMIN',
      panelRole: extraRanks[0]?.rank ?? null,
      assignedAt: extraRanks[0]?.assignedAt ?? null,
      assignedByName: extraRanks[0]?.assignedByName ?? null,
    }));
  }

  /** Staff not yet in the panel, by name or phone. */
  async candidates(search = '') {
    const term = search.trim();
    const phone = /^0\d+$/.test(term) ? term.slice(1) : term;
    const people = await this.prisma.user.findMany({
      where: {
        role: { notIn: ['PASSENGER', 'ADMIN'] },
        extraRanks: { none: { rank: { panel: true } } },
        ...(term && { OR: [{ name: { contains: term, mode: 'insensitive' } }, { phone: { contains: phone } }] }),
      },
      select: { id: true, name: true, phone: true, branch: { select: { name: true } }, rank: { select: { name: true, job: { select: { name: true } } } } },
      orderBy: { name: 'asc' },
      take: 30,
    });
    return people;
  }

  private async target(actor: Actor, userId: string) {
    if (actor.userId === userId) throw new BadRequestException('لا يمكنك تعديل دخولك إلى اللوحة بنفسك');
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true, extraRanks: { where: { rank: { panel: true } }, select: { rankId: true, rank: { select: { permissions: true } } } } },
    });
    if (!user || user.role === 'PASSENGER') throw new NotFoundException('الموظف غير موجود');
    if (user.role === 'ADMIN') throw new BadRequestException('المدير العام يدخل اللوحة بكل الصلاحيات دائمًا');
    // Nobody takes over or changes the access of someone holding more than they do in the panel.
    this.assertWithin(actor, user.extraRanks.flatMap((row) => row.rank.permissions));
    return user;
  }

  /** One panel role per person: the given one replaces any other. Their sessions end so the change applies at once. */
  private async setRole(actor: Actor, userId: string, roleId: string | null) {
    await this.prisma.$transaction(async (tx) => {
      await tx.userRank.deleteMany({ where: { userId, rank: { panel: true }, ...(roleId && { rankId: { not: roleId } }) } });
      if (roleId) await tx.userRank.createMany({ data: [{ userId, rankId: roleId, assignedByName: actor.name ?? null }], skipDuplicates: true });
    });
    await this.prisma.refreshToken.updateMany({ where: { userId, revoked: false }, data: { revoked: true } });
  }

  async add(actor: Actor, dto: AddPanelUserDto) {
    const role = await this.role(dto.roleId);
    this.assertWithin(actor, role.permissions);
    if (!dto.userId && !dto.newAccount) throw new BadRequestException('اختر موظفًا أو أنشئ حسابًا جديدًا');

    let userId = dto.userId;
    if (userId) {
      await this.target(actor, userId);
    } else {
      const account = dto.newAccount!;
      const phone = normalizeSaudiPhone(account.phone);
      const existing = await this.prisma.user.findUnique({ where: { phone }, select: { role: true } });
      if (existing) {
        throw new ConflictException(existing.role === 'PASSENGER' ? 'هذا الرقم مسجل لعميل، سجّله موظفًا أولًا من صفحة الموظفين' : 'هذا الرقم لموظف مسجل، اختره من قائمة الموظفين');
      }
      if (account.branchId) {
        const branch = await this.prisma.branch.findUnique({ where: { id: account.branchId }, select: { isActive: true } });
        if (!branch?.isActive) throw new BadRequestException('الفرع غير موجود أو موقوف');
      }
      const created = await this.prisma.user.create({
        data: { name: account.name.trim(), phone, passwordHash: await argon2.hash(account.password), role: 'STAFF', isVerified: true, branchId: account.branchId || null },
        select: { id: true },
      });
      userId = created.id;
    }
    await this.setRole(actor, userId, role.id);
    return { success: true, userId };
  }

  async change(actor: Actor, userId: string, dto: ChangePanelRoleDto) {
    await this.target(actor, userId);
    const role = await this.role(dto.roleId);
    this.assertWithin(actor, role.permissions);
    await this.setRole(actor, userId, role.id);
    return { success: true };
  }

  /** Stops their panel access; the account and its work in the cashier and team programs stay. */
  async remove(actor: Actor, userId: string) {
    await this.target(actor, userId);
    await this.setRole(actor, userId, null);
    return { success: true };
  }
}

@ApiTags('Panel users')
@Controller('panel-users')
@ApiBearerAuth()
class PanelUsersController {
  constructor(private service: PanelUsersService) {}

  @Get()
  @RequirePermission('panel.users')
  @ApiOperation({ summary: 'Who enters the control panel, with their panel role' })
  list() {
    return this.service.list();
  }

  @Get('candidates')
  @RequirePermission('panel.users')
  @ApiOperation({ summary: 'Staff who are not in the panel yet, by name or phone' })
  candidates(@Query('search') search?: string) {
    return this.service.candidates(search);
  }

  @Get('roles')
  @RequirePermission('panel.users')
  @ApiOperation({ summary: 'The panel roles and how many people hold each' })
  roles() {
    return this.service.roles();
  }

  @Post('roles')
  @RequirePermission('panel.users')
  createRole(@Req() req, @Body() dto: PanelRoleDto) {
    return this.service.createRole(req.user, dto);
  }

  @Put('roles/:id')
  @RequirePermission('panel.users')
  updateRole(@Req() req, @Param('id') id: string, @Body() dto: PanelRoleDto) {
    return this.service.updateRole(req.user, id, dto);
  }

  @Delete('roles/:id')
  @RequirePermission('panel.users')
  removeRole(@Req() req, @Param('id') id: string) {
    return this.service.removeRole(req.user, id);
  }

  @Post()
  @RequirePermission('panel.users')
  @ApiOperation({ summary: 'Give an employee (or a new account) a panel role' })
  add(@Req() req, @Body() dto: AddPanelUserDto) {
    return this.service.add(req.user, dto);
  }

  @Put(':userId')
  @RequirePermission('panel.users')
  change(@Req() req, @Param('userId') userId: string, @Body() dto: ChangePanelRoleDto) {
    return this.service.change(req.user, userId, dto);
  }

  @Delete(':userId')
  @RequirePermission('panel.users')
  @ApiOperation({ summary: "Stop someone's panel access; their account stays" })
  remove(@Req() req, @Param('userId') userId: string) {
    return this.service.remove(req.user, userId);
  }
}

@Module({
  controllers: [PanelUsersController],
  providers: [PanelUsersService],
})
export class PanelUsersModule {}
