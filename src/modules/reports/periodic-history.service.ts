import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PeriodicReportHistory, Prisma } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { branchLimitOf, FINANCE_ALL_BRANCHES, ScopedActor } from '../../common/utils/branch-scope.util';
import { SaveHistoryDto } from './periodic-report.dto';
import { PeriodicReportService } from './periodic-report.service';
import { HistoryEntry, historyProblem } from './periodic-report.util';

type Actor = ScopedActor & { name?: string | null };
const dayColumn = (day: string) => new Date(`${day}T00:00:00Z`);
const dayOf = (date: Date) => date.toISOString().slice(0, 10);

/**
 * Figures of before the system was used, typed in for the periodic report (بيانات ما قبل النظام). A line is never deleted:
 * voiding it keeps who did and why, and every write is in the audit log.
 */
@Injectable()
export class PeriodicHistoryService {
  constructor(
    private prisma: PrismaService,
    private reports: PeriodicReportService,
  ) {}

  /** The lines an employee may see: every one, their cities', or their branch's. */
  private async reach(actor: Actor): Promise<Prisma.PeriodicReportHistoryWhereInput> {
    const limit = await branchLimitOf(this.prisma, actor, FINANCE_ALL_BRANCHES);
    if (limit.all) return {};
    return limit.scope === 'CITY' ? { cityId: { in: limit.cityIds } } : { branchId: { in: limit.branchIds } };
  }

  async list(actor: Actor) {
    const [rows, { systemStart }] = await Promise.all([
      this.prisma.periodicReportHistory.findMany({ where: await this.reach(actor), orderBy: [{ fromDate: 'desc' }, { createdAt: 'desc' }] }),
      this.reports.settings(),
    ]);
    const [cities, branches] = await Promise.all([
      this.prisma.city.findMany({ where: { id: { in: rows.flatMap((row) => row.cityId ?? []) } }, select: { id: true, name: true } }),
      this.prisma.branch.findMany({ where: { id: { in: rows.flatMap((row) => row.branchId ?? []) } }, select: { id: true, name: true } }),
    ]);
    return {
      systemStart,
      rows: rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        from: dayOf(row.fromDate),
        to: dayOf(row.toDate),
        cityId: row.cityId,
        cityName: cities.find((city) => city.id === row.cityId)?.name ?? null,
        branchId: row.branchId,
        branchName: branches.find((branch) => branch.id === row.branchId)?.name ?? null,
        code: row.code,
        destination: row.destination,
        tripType: row.tripType,
        time: row.departureTime,
        trips: row.trips,
        losingTrips: row.losingTrips,
        seatsPerTrip: Number(row.seatsPerTrip),
        revenue: Number(row.revenue),
        busCost: Number(row.busCost),
        hotelCost: Number(row.hotelCost),
        driverCost: Number(row.driverCost),
        adminCost: Number(row.adminCost),
        otherCost: Number(row.otherCost),
        uncollected: Number(row.uncollected),
        note: row.note,
        createdByName: row.createdByName,
        createdAt: row.createdAt,
        updatedByName: row.updatedByName,
        voidedAt: row.voidedAt,
        voidedByName: row.voidedByName,
        voidReason: row.voidReason,
      })),
    };
  }

  /** The city and branch of a line, checked against the employee's reach; a branch brings its own city. */
  private async place(actor: Actor, dto: SaveHistoryDto) {
    const limit = await branchLimitOf(this.prisma, actor, FINANCE_ALL_BRANCHES);
    let cityId = dto.cityId ?? null;
    if (dto.branchId) {
      const branch = await this.prisma.branch.findUnique({ where: { id: dto.branchId }, select: { cityId: true } });
      if (!branch) throw new BadRequestException('الفرع غير موجود');
      if (cityId && cityId !== branch.cityId) throw new BadRequestException('هذا الفرع ليس من المدينة المختارة');
      cityId = branch.cityId;
    } else if (cityId && !(await this.prisma.city.count({ where: { id: cityId } }))) throw new BadRequestException('المدينة غير موجودة');
    if (!limit.all) {
      const reaches = limit.scope === 'CITY' ? !!cityId && limit.cityIds.includes(cityId) && (!dto.branchId || limit.branchIds.includes(dto.branchId)) : !!dto.branchId && limit.branchIds.includes(dto.branchId);
      if (!reaches) throw new ForbiddenException(limit.scope === 'CITY' ? 'اختر مدينة من مدنك' : 'تُدخل بيانات فرعك فقط، فاختره');
    }
    return { cityId, branchId: dto.branchId ?? null };
  }

  private async data(tx: Prisma.TransactionClient, actor: Actor, dto: SaveHistoryDto, systemStart: string | null, id?: string) {
    const { cityId, branchId } = await this.place(actor, dto);
    const total = dto.kind === 'TOTAL';
    const to = total ? (dto.to ?? dto.from) : dto.from;
    const trips = total ? (dto.trips ?? 1) : 1;
    if (total && (dto.losingTrips ?? 0) > trips) throw new BadRequestException('الرحلات الخاسرة أكثر من عدد الرحلات');
    if (dto.uncollected > dto.revenue) throw new BadRequestException('غير المحصّل أكبر من الإيراد');
    // One writer at a time, so two overlapping totals cannot both pass the check below.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('periodic-report-history'))`;
    const entry: HistoryEntry = { id, kind: dto.kind, from: dto.from, to, cityId, branchId };
    const others = await tx.periodicReportHistory.findMany({ where: { voidedAt: null }, select: { id: true, kind: true, fromDate: true, toDate: true, cityId: true, branchId: true } });
    const problem = historyProblem(entry, others.map((row) => ({ ...row, from: dayOf(row.fromDate), to: dayOf(row.toDate) })), systemStart);
    if (problem) throw new BadRequestException(problem);
    return {
      kind: dto.kind,
      fromDate: dayColumn(dto.from),
      toDate: dayColumn(to),
      cityId,
      branchId,
      code: dto.code ?? null,
      destination: dto.destination ?? null,
      tripType: dto.tripType ?? null,
      departureTime: total ? null : (dto.time ?? null),
      trips,
      losingTrips: total ? (dto.losingTrips ?? 0) : 0,
      seatsPerTrip: dto.seatsPerTrip,
      revenue: dto.revenue,
      busCost: dto.busCost,
      hotelCost: dto.hotelCost,
      driverCost: dto.driverCost,
      adminCost: dto.adminCost,
      otherCost: dto.otherCost,
      uncollected: dto.uncollected,
      note: dto.note ?? null,
    };
  }

  private async own(tx: Prisma.TransactionClient, actor: Actor, id: string): Promise<PeriodicReportHistory> {
    const row = await tx.periodicReportHistory.findFirst({ where: { id, AND: [await this.reach(actor)] } });
    if (!row) throw new NotFoundException('الإدخال غير موجود');
    if (row.voidedAt) throw new ConflictException('هذا الإدخال ملغى');
    return row;
  }

  async create(actor: Actor, dto: SaveHistoryDto) {
    const { systemStart } = await this.reports.settings();
    return this.prisma.$transaction(async (tx) => {
      const data = await this.data(tx, actor, dto, systemStart);
      const row = await tx.periodicReportHistory.create({ data: { ...data, createdById: actor.userId, createdByName: actor.name ?? null }, select: { id: true } });
      return { id: row.id };
    });
  }

  async update(actor: Actor, id: string, dto: SaveHistoryDto) {
    const { systemStart } = await this.reports.settings();
    return this.prisma.$transaction(async (tx) => {
      await this.own(tx, actor, id);
      const data = await this.data(tx, actor, dto, systemStart, id);
      await tx.periodicReportHistory.update({ where: { id }, data: { ...data, updatedByName: actor.name ?? null } });
      return { id };
    });
  }

  async void(actor: Actor, id: string, reason: string) {
    return this.prisma.$transaction(async (tx) => {
      await this.own(tx, actor, id);
      const voided = await tx.periodicReportHistory.updateMany({ where: { id, voidedAt: null }, data: { voidedAt: new Date(), voidedByName: actor.name ?? null, voidReason: reason } });
      if (!voided.count) throw new ConflictException('هذا الإدخال ملغى');
      return { success: true };
    });
  }
}
