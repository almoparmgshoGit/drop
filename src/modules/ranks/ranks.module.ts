import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Injectable, Logger, Module, NotFoundException, OnModuleDestroy, OnModuleInit, Param, Post, Put, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ArrayUnique, IsArray, IsBoolean, IsEnum, IsIn, IsNotEmpty, IsNumber, IsOptional, IsString, Length, Max, MaxLength, Min } from 'class-validator';
import { JobTripRole, Prisma, Role } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { RequirePermission } from '../../common/decorators/auth.decorators';
import { ALL_STORABLE_PERMISSIONS, DRIVER_JOB_ID, MARKETER_JOB_ID, PANEL_JOB_ID, PERMISSION_GROUPS_BY_APP, PROGRAM_LABELS, SUPERVISOR_JOB_ID, holdsEvery, permissionsOf, scopedPermissionsOf, setCrewJobPermissions } from '../../common/permissions';

class CreateRankDto {
  @IsString()
  @Length(2, 60)
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  description?: string;

  @IsString()
  @IsNotEmpty()
  jobId: string;

  @IsArray()
  @ArrayUnique()
  @IsIn(ALL_STORABLE_PERMISSIONS, { each: true })
  permissions: string[];

  /** Holders can be put on trips as supervisors / drivers, whatever their job. */
  @IsOptional()
  @IsBoolean()
  canSupervise?: boolean;

  @IsOptional()
  @IsBoolean()
  canDrive?: boolean;

  /** Paid for each trip crewed in a month; empty for none. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100_000)
  tripAllowance?: number | null;
}

class UpdateRankDto {
  @IsOptional()
  @IsString()
  @Length(2, 60)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  description?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  jobId?: string;

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsIn(ALL_STORABLE_PERMISSIONS, { each: true })
  permissions?: string[];

  @IsOptional()
  @IsBoolean()
  canSupervise?: boolean;

  @IsOptional()
  @IsBoolean()
  canDrive?: boolean;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100_000)
  tripAllowance?: number | null;
}

class CreateJobTypeDto {
  @IsString()
  @Length(2, 60)
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  description?: string;

  @IsOptional()
  @IsEnum(JobTripRole)
  tripRole?: JobTripRole;

  /** What every employee of the job holds, whatever their rank. */
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsIn(ALL_STORABLE_PERMISSIONS, { each: true })
  permissions?: string[];
}

class UpdateJobTypeDto {
  @IsOptional()
  @IsString()
  @Length(2, 60)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  description?: string;

  @IsOptional()
  @IsEnum(JobTripRole)
  tripRole?: JobTripRole;

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsIn(ALL_STORABLE_PERMISSIONS, { each: true })
  permissions?: string[];
}

interface RankActor {
  permissions: string[];
  allPermissions?: string[];
}

/** The account type behind a job: only drivers differ, every other job is a staff account. */
const accountRoleOf = (tripRole: JobTripRole): Role => (tripRole === 'DRIVER' ? 'DRIVER' : 'STAFF');

/** Jobs the system itself relies on: their permissions are edited freely, but they are never deleted or given another trip role. */
const BUILT_IN_JOBS: Record<string, string> = {
  [SUPERVISOR_JOB_ID]: 'المشرفون المعلَّمون على حساباتهم يأخذون صلاحيات هذه الوظيفة',
  [DRIVER_JOB_ID]: 'السائقون المعلَّمون على حساباتهم يأخذون صلاحيات هذه الوظيفة',
  [MARKETER_JOB_ID]: 'حسابات المسوّقين تُنشأ في هذه الوظيفة',
};

@Injectable()
class RanksService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RanksService.name);
  private refreshTimer?: NodeJS.Timeout;

  constructor(private prisma: PrismaService) {}

  onModuleInit() {
    void this.refreshCrewJobs();
    // Another server instance may have edited the jobs.
    this.refreshTimer = setInterval(() => void this.refreshCrewJobs(), 60_000);
  }

  onModuleDestroy() {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
  }

  /** Reads the supervisor and driver jobs' permissions, which employees marked as one take. */
  private async refreshCrewJobs() {
    try {
      const jobs = await this.prisma.jobType.findMany({ where: { id: { in: [SUPERVISOR_JOB_ID, DRIVER_JOB_ID] } }, select: { id: true, permissions: true } });
      const of = (id: string) => jobs.find((job) => job.id === id)?.permissions ?? null;
      setCrewJobPermissions({ supervisor: of(SUPERVISOR_JOB_ID), driver: of(DRIVER_JOB_ID) });
    } catch (error) {
      this.logger.warn(`Could not read the crew jobs' permissions: ${(error as Error).message}`);
    }
  }

  /** _count.users: employees holding the rank as their primary rank; _count.extraHolders: as an additional rank; holders: both. */
  async list() {
    // Panel roles live on «مستخدمو لوحة التحكم», not among the employees' ranks.
    const ranks = await this.prisma.rank.findMany({
      where: { panel: false },
      orderBy: [{ isSystem: 'desc' }, { createdAt: 'asc' }],
      include: { job: { select: { id: true, name: true, tripRole: true, permissions: true } }, _count: { select: { users: true, extraHolders: true } } },
    });
    return ranks.map((rank) => ({ ...rank, holders: rank._count.users + rank._count.extraHolders }));
  }

  /**
   * Employees holding the rank (as their primary rank or an additional one) who would stop working trips in this role
   * once the rank no longer gives it: not marked on their account, and no other rank of theirs (or its job) gives it.
   */
  private losingRole(rankId: string, role: 'SUPERVISOR' | 'DRIVER'): Prisma.UserWhereInput {
    const mark = role === 'SUPERVISOR' ? { canSupervise: true } : { canDrive: true };
    return {
      OR: [{ rankId }, { extraRanks: { some: { rankId } } }],
      ...(role === 'SUPERVISOR' ? { canSupervise: false } : { canDrive: false }),
      NOT: [
        { rank: { job: { tripRole: role } } },
        { rank: { id: { not: rankId }, ...mark } },
        { extraRanks: { some: { rankId, rank: { job: { tripRole: role } } } } },
        { extraRanks: { some: { rankId: { not: rankId }, rank: { OR: [mark, { job: { tripRole: role } }] } } } },
      ],
    };
  }

  private assertWithinOwnAccess(actor: RankActor, permissions: string[]) {
    if (!holdsEvery(actor, permissions)) {
      throw new ForbiddenException('لا يمكنك إدارة رتبة تتجاوز صلاحياتك');
    }
  }

  private async editable(actor: RankActor, id: string) {
    const rank = await this.prisma.rank.findUnique({ where: { id } });
    if (!rank) throw new NotFoundException('الرتبة غير موجودة');
    if (rank.panel) throw new BadRequestException('أدوار لوحة التحكم تُعدَّل من صفحة «مستخدمو لوحة التحكم»');
    if (rank.isSystem) throw new BadRequestException('لا يمكن تعديل أو حذف رتبة المدير العام');
    this.assertWithinOwnAccess(actor, scopedPermissionsOf({ role: rank.role, rank }));
    return rank;
  }

  private async assignableJob(jobId: string) {
    const job = await this.prisma.jobType.findUnique({ where: { id: jobId } });
    if (!job || job.id === PANEL_JOB_ID) throw new BadRequestException('الوظيفة غير موجودة');
    if (job.isSystem) throw new BadRequestException('وظيفة الإدارة العليا مخصصة لرتبة المدير العام');
    return job;
  }

  /** The allowance is pay, so setting it belongs to whoever manages employment files. */
  private assertCanSetAllowance(actor: RankActor, value: number | null | undefined, current: unknown = null) {
    if (value === undefined || Number(value ?? 0) === Number(current ?? 0)) return;
    if (!actor.permissions.includes('hr.manage')) throw new ForbiddenException('بدل الرحلة يُعدّله من يملك إدارة الملفات الوظيفية');
  }

  /** Putting holders on trips brings the crew app's permissions, so it is granted like them. */
  private assertCanGrantCrew(actor: RankActor, dto: { canSupervise?: boolean; canDrive?: boolean }) {
    this.assertWithinOwnAccess(actor, permissionsOf({ role: 'STAFF', canSupervise: !!dto.canSupervise, canDrive: !!dto.canDrive }));
  }

  /**
   * Turning a rank's trip role off: a holder still on an upcoming trip in that role, who has it from nowhere else
   * (their own mark or their job), would keep work they can no longer see.
   */
  private async assertRoleRemovable(rankId: string, role: 'SUPERVISOR' | 'DRIVER') {
    const upcoming = { tripStatus: { in: ['DRAFT', 'PUBLISHED'] as ('DRAFT' | 'PUBLISHED')[] }, arrivalTime: { gte: new Date() } };
    const holder = this.losingRole(rankId, role);
    const open =
      role === 'SUPERVISOR'
        ? await this.prisma.tripSupervisor.findFirst({ where: { user: holder, trip: upcoming }, select: { trip: { select: { tripCode: true } }, user: { select: { name: true } } } })
        : await this.prisma.tripDriver.findFirst({ where: { user: holder, trip: upcoming }, select: { trip: { select: { tripCode: true } }, user: { select: { name: true } } } });
    if (open) throw new ConflictException(`${open.user.name ?? 'أحد موظفي الرتبة'} ${role === 'SUPERVISOR' ? 'مشرف' : 'سائق'} في الرحلة ${open.trip.tripCode}، غيّر إسنادها أولًا`);
  }

  async create(actor: RankActor, dto: CreateRankDto) {
    this.assertWithinOwnAccess(actor, dto.permissions);
    this.assertCanGrantCrew(actor, dto);
    this.assertCanSetAllowance(actor, dto.tripAllowance);
    const job = await this.assignableJob(dto.jobId);
    return this.prisma.rank.create({ data: { ...dto, name: dto.name.trim(), role: accountRoleOf(job.tripRole) } });
  }

  async update(actor: RankActor, id: string, dto: UpdateRankDto) {
    const existing = await this.editable(actor, id);
    if (dto.permissions) this.assertWithinOwnAccess(actor, dto.permissions);
    this.assertCanGrantCrew(actor, { canSupervise: dto.canSupervise && !existing.canSupervise, canDrive: dto.canDrive && !existing.canDrive });
    const stopsSupervising = dto.canSupervise === false && existing.canSupervise;
    const stopsDriving = dto.canDrive === false && existing.canDrive;
    if (stopsSupervising) await this.assertRoleRemovable(id, 'SUPERVISOR');
    if (stopsDriving) await this.assertRoleRemovable(id, 'DRIVER');
    this.assertCanSetAllowance(actor, dto.tripAllowance, existing.tripAllowance);
    const job = dto.jobId ? await this.assignableJob(dto.jobId) : null;
    const role = job ? accountRoleOf(job.tripRole) : undefined;

    return this.prisma.$transaction(async (tx) => {
      // Moving a rank to another job can change the account type of everyone holding it.
      if (role) await tx.user.updateMany({ where: { rankId: id }, data: { role } });
      // Holders who no longer drive by any means stop holding a bus.
      if (stopsDriving) await tx.bus.updateMany({ where: { fixedDriver: this.losingRole(id, 'DRIVER') }, data: { fixedDriverId: null } });
      // A draft payroll priced trips at the old allowance.
      if (dto.tripAllowance !== undefined) await tx.payrollRun.updateMany({ where: { status: 'DRAFT' }, data: { stale: true } });
      return tx.rank.update({
        where: { id },
        data: { ...dto, ...(role && { role }), ...(dto.name !== undefined && { name: dto.name.trim() }) },
      });
    });
  }

  async remove(actor: RankActor, id: string) {
    await this.editable(actor, id);
    const [users, extraHolders] = await Promise.all([this.prisma.user.count({ where: { rankId: id } }), this.prisma.userRank.count({ where: { rankId: id } })]);
    if (users > 0) throw new ConflictException('انقل موظفي هذه الرتبة إلى رتبة أخرى قبل حذفها');
    if (extraHolders > 0) throw new ConflictException(`هذه الرتبة رتبة إضافية لـ ${extraHolders} من الموظفين، أزلها من حساباتهم قبل حذفها`);
    await this.prisma.rank.delete({ where: { id } });
    return { success: true };
  }

  async listJobs() {
    const jobs = await this.prisma.jobType.findMany({
      where: { id: { not: PANEL_JOB_ID } },
      orderBy: [{ isSystem: 'desc' }, { createdAt: 'asc' }],
      include: { _count: { select: { ranks: true } } },
    });
    // How many employees each job has, through its ranks.
    const counts = await this.prisma.user.groupBy({ by: ['rankId'], where: { rankId: { not: null }, role: { not: 'PASSENGER' } }, _count: { _all: true } });
    const ranks = await this.prisma.rank.findMany({ select: { id: true, jobId: true } });
    const employees = new Map<string, number>();
    for (const row of counts) {
      const jobId = ranks.find((rank) => rank.id === row.rankId)?.jobId;
      if (jobId) employees.set(jobId, (employees.get(jobId) ?? 0) + row._count._all);
    }
    return jobs.map((job) => ({ ...job, employees: employees.get(job.id) ?? 0, builtIn: BUILT_IN_JOBS[job.id] ?? null }));
  }

  async createJob(actor: RankActor, dto: CreateJobTypeDto) {
    // Permissions are set on the job's ranks, program by program; a new job holds none of its own.
    const { permissions: _ignored, ...fields } = dto;
    return this.prisma.jobType.create({ data: { ...fields, name: dto.name.trim() } });
  }

  private async editableJob(id: string) {
    const job = await this.prisma.jobType.findUnique({ where: { id }, include: { _count: { select: { ranks: true } } } });
    if (!job) throw new NotFoundException('الوظيفة غير موجودة');
    if (job.isSystem) throw new BadRequestException('لا يمكن تعديل أو حذف وظيفة الإدارة العليا');
    return job;
  }

  async updateJob(actor: RankActor, id: string, dto: UpdateJobTypeDto) {
    const job = await this.editableJob(id);
    // Only the supervisor's and the driver's jobs hold permissions (what employees marked as one take); every other
    // job's are set on its ranks.
    if (dto.permissions && id !== SUPERVISOR_JOB_ID && id !== DRIVER_JOB_ID) {
      if (dto.permissions.length) throw new BadRequestException('صلاحيات هذه الوظيفة تُحدَّد من رتبها في صفحة الرتب');
      delete dto.permissions;
    }
    if (dto.permissions) {
      // Neither what is given nor what is taken away may go beyond the editor's own permissions.
      const changed = [...dto.permissions.filter((p) => !job.permissions.includes(p)), ...job.permissions.filter((p) => !dto.permissions!.includes(p))];
      this.assertWithinOwnAccess(actor, changed);
    }
    if (BUILT_IN_JOBS[id] && dto.tripRole && dto.tripRole !== job.tripRole) throw new BadRequestException('لا يتغير دور هذه الوظيفة في الرحلات');
    // The role decides the account type and who appears on trips, so it is settled before ranks depend on it.
    if (dto.tripRole && dto.tripRole !== job.tripRole && job._count.ranks > 0) {
      throw new ConflictException('انقل رتب هذه الوظيفة إلى وظيفة أخرى قبل تغيير دورها في الرحلات');
    }
    const saved = await this.prisma.jobType.update({
      where: { id },
      data: { ...dto, ...(dto.name !== undefined && { name: dto.name.trim() }) },
    });
    if (id === SUPERVISOR_JOB_ID || id === DRIVER_JOB_ID) await this.refreshCrewJobs();
    return saved;
  }

  async removeJob(id: string) {
    const job = await this.editableJob(id);
    if (BUILT_IN_JOBS[id]) throw new BadRequestException(`لا تُحذف هذه الوظيفة: ${BUILT_IN_JOBS[id]}`);
    if (job._count.ranks > 0) throw new ConflictException('انقل رتب هذه الوظيفة إلى وظيفة أخرى قبل حذفها');
    await this.prisma.jobType.delete({ where: { id } });
    return { success: true };
  }
}

@ApiTags('Ranks')
@Controller('ranks')
@ApiBearerAuth()
class RanksController {
  constructor(private ranks: RanksService) {}

  @Get()
  @RequirePermission('employees.view', 'employees.manage', 'branches.staff')
  @ApiOperation({ summary: 'List ranks with their permissions and employee counts' })
  list() {
    return this.ranks.list();
  }

  @Get('permissions')
  @RequirePermission('employees.view', 'branches.staff', 'panel.users')
  @ApiOperation({ summary: 'Every permission a rank can be granted, grouped for display' })
  permissions() {
    return PERMISSION_GROUPS_BY_APP;
  }

  @Get('permission-apps')
  @RequirePermission('employees.view', 'branches.staff')
  @ApiOperation({ summary: 'The programs permissions are grouped under on the jobs screen' })
  permissionApps() {
    return PROGRAM_LABELS;
  }

  @Post()
  @RequirePermission('employees.manage')
  @ApiOperation({ summary: 'Create a rank' })
  create(@Req() req, @Body() dto: CreateRankDto) {
    return this.ranks.create(req.user, dto);
  }

  @Put(':id')
  @RequirePermission('employees.manage')
  @ApiOperation({ summary: 'Update a rank; permission changes apply to its employees immediately' })
  update(@Req() req, @Param('id') id: string, @Body() dto: UpdateRankDto) {
    return this.ranks.update(req.user, id, dto);
  }

  @Delete(':id')
  @RequirePermission('employees.delete')
  @ApiOperation({ summary: 'Delete a rank that no employee holds' })
  remove(@Req() req, @Param('id') id: string) {
    return this.ranks.remove(req.user, id);
  }
}

@ApiTags('Job types')
@Controller('job-types')
@ApiBearerAuth()
class JobTypesController {
  constructor(private ranks: RanksService) {}

  @Get()
  @RequirePermission('employees.view')
  @ApiOperation({ summary: 'List job types with how many ranks each has' })
  list() {
    return this.ranks.listJobs();
  }

  @Post()
  @RequirePermission('employees.manage')
  @ApiOperation({ summary: 'Create a job type' })
  create(@Req() req, @Body() dto: CreateJobTypeDto) {
    return this.ranks.createJob(req.user, dto);
  }

  @Put(':id')
  @RequirePermission('employees.manage')
  @ApiOperation({ summary: 'Update a job type' })
  update(@Req() req, @Param('id') id: string, @Body() dto: UpdateJobTypeDto) {
    return this.ranks.updateJob(req.user, id, dto);
  }

  @Delete(':id')
  @RequirePermission('employees.delete')
  @ApiOperation({ summary: 'Delete a job type that no rank uses' })
  remove(@Param('id') id: string) {
    return this.ranks.removeJob(id);
  }
}

@Module({
  controllers: [RanksController, JobTypesController],
  providers: [RanksService],
})
export class RanksModule {}
