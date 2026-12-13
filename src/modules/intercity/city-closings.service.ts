import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { riyadhMonth } from '../../common/utils/time.util';
import { cityClosingFigures } from './city-closing-figures';
import { CityClosingAdjustmentDto, CreateCityClosingDto } from './intercity.dto';
import { IntercityActor, IntercityDuesService, syncIntercityMonth } from './intercity-dues.service';

const ACTOR_NAME = (actor: IntercityActor) => actor.name ?? null;

/** «تصفية المدن»: a city's monthly closing, the owner's approval that locks it, and adjustments. */
@Injectable()
export class CityClosingsService {
  constructor(
    private prisma: PrismaService,
    private dues: IntercityDuesService,
  ) {}

  private async assertReach(actor: IntercityActor, cityId: string) {
    await this.dues.cityFilter(actor, cityId);
  }

  private shape(row: Prisma.CityClosingGetPayload<{ include: { city: { select: { id: true; name: true; code: true; kind: true } }; adjustments: true } }>) {
    const adjustments = row.adjustments.map((adjustment) => ({ ...adjustment, amount: Number(adjustment.amount) }));
    const dueAdjustments = adjustments.filter((adjustment) => adjustment.line === 'dueToOwner').reduce((sum, adjustment) => sum + adjustment.amount, 0);
    const netAdjustments = adjustments.filter((adjustment) => adjustment.line !== 'dueToOwner').reduce((sum, adjustment) => sum + adjustment.amount, 0);
    return {
      id: row.id,
      number: row.number,
      city: row.city,
      month: row.month,
      figures: row.figures,
      sales: Number(row.sales),
      expenses: Number(row.expenses),
      net: Number(row.net),
      dueToOwner: Number(row.dueToOwner),
      /** After the owner's adjustments: a dueToOwner line moves the due; any other line moves the net. */
      adjustedNet: Math.round((Number(row.net) + netAdjustments) * 100) / 100,
      adjustedDueToOwner: Math.round((Number(row.dueToOwner) + dueAdjustments) * 100) / 100,
      note: row.note,
      status: row.voidedAt ? 'VOIDED' : row.ownerApprovedAt ? 'LOCKED' : 'APPROVED',
      statusLabel: row.voidedAt ? 'ملغاة' : row.ownerApprovedAt ? 'معتمدة من المالك (الشهر مقفل)' : 'بانتظار اعتماد المالك',
      approvedByName: row.approvedByName,
      approvedAt: row.approvedAt,
      ownerApprovedByName: row.ownerApprovedByName,
      ownerApprovedAt: row.ownerApprovedAt,
      voidedAt: row.voidedAt,
      voidedByName: row.voidedByName,
      voidReason: row.voidReason,
      adjustments,
    };
  }

  private readonly include = { city: { select: { id: true, name: true, code: true, kind: true } }, adjustments: { orderBy: { createdAt: 'asc' } } } as const;

  /** The month's figures as they stand, after reconciling its inter-city dues, with the saved closing if any. */
  async preview(actor: IntercityActor, cityId: string, month: string) {
    await this.assertReach(actor, cityId);
    await syncIntercityMonth(this.prisma, month, [cityId]);
    const [figures, saved] = await Promise.all([
      cityClosingFigures(this.prisma, cityId, month),
      this.prisma.cityClosing.findFirst({ where: { cityId, month, voidedAt: null }, include: this.include }),
    ]);
    return { ...figures, closing: saved ? this.shape(saved) : null };
  }

  async list(actor: IntercityActor, cityId?: string) {
    const cities = await this.dues.cityFilter(actor, cityId);
    const rows = await this.prisma.cityClosing.findMany({
      where: cities ? { cityId: { in: cities } } : {},
      orderBy: [{ month: 'desc' }, { number: 'desc' }],
      take: 200,
      include: this.include,
    });
    return rows.map((row) => this.shape(row));
  }

  /** «اعتماد التصفية»: stores the month's figures as printed. The owner's approval then locks the month. */
  async create(actor: IntercityActor, dto: CreateCityClosingDto) {
    await this.assertReach(actor, dto.cityId);
    if (dto.month > riyadhMonth(new Date())) throw new BadRequestException('لا تُعتمد تصفية شهر لم يبدأ بعد');
    await syncIntercityMonth(this.prisma, dto.month, [dto.cityId]);
    try {
      const row = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "City" WHERE id = ${dto.cityId} FOR UPDATE`;
        if (await tx.cityClosing.findFirst({ where: { cityId: dto.cityId, month: dto.month, voidedAt: null }, select: { id: true } })) {
          throw new ConflictException('لهذه المدينة تصفية معتمدة لهذا الشهر، ألغِها أولًا لإعادة الاعتماد');
        }
        const figures = await cityClosingFigures(tx, dto.cityId, dto.month);
        return tx.cityClosing.create({
          data: {
            cityId: dto.cityId,
            month: dto.month,
            figures: figures as unknown as Prisma.InputJsonValue,
            sales: figures.sales,
            expenses: figures.expenses.total,
            net: figures.net,
            dueToOwner: figures.dueToOwner,
            note: dto.note?.trim() || null,
            approvedById: actor.userId,
            approvedByName: ACTOR_NAME(actor),
          },
          include: this.include,
        });
      });
      return this.shape(row);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw new ConflictException('لهذه المدينة تصفية معتمدة لهذا الشهر');
      throw err;
    }
  }

  private async live(tx: Prisma.TransactionClient, id: string) {
    const row = await tx.cityClosing.findUnique({ where: { id }, select: { id: true, cityId: true, month: true, voidedAt: true, ownerApprovedAt: true } });
    if (!row) throw new NotFoundException('التصفية غير موجودة');
    if (row.voidedAt) throw new ConflictException('هذه التصفية ملغاة');
    return row;
  }

  /** The owner's approval: locks the city's month and settles its inter-city dues. */
  async ownerApprove(actor: IntercityActor, id: string) {
    const row = await this.prisma.$transaction(async (tx) => {
      const closing = await this.live(tx, id);
      await this.assertReach(actor, closing.cityId);
      if (closing.ownerApprovedAt) throw new ConflictException('اعتمد المالك هذه التصفية مسبقًا');
      await tx.cityClosing.update({ where: { id }, data: { ownerApprovedAt: new Date(), ownerApprovedById: actor.userId, ownerApprovedByName: ACTOR_NAME(actor) } });
      await tx.intercityDue.updateMany({
        where: { month: closing.month, status: 'OPEN', closingId: null, OR: [{ sellingCityId: closing.cityId }, { owningCityId: closing.cityId }] },
        data: { status: 'SETTLED', closingId: id },
      });
      return tx.cityClosing.findUniqueOrThrow({ where: { id }, include: this.include });
    });
    return this.shape(row);
  }

  /** Voids a closing (the month opens again). Dues it settled stay settled; a new closing of the month counts them again. */
  async void(actor: IntercityActor, id: string, reason: string) {
    const row = await this.prisma.$transaction(async (tx) => {
      const closing = await this.live(tx, id);
      await this.assertReach(actor, closing.cityId);
      await tx.cityClosing.update({ where: { id }, data: { voidedAt: new Date(), voidedByName: ACTOR_NAME(actor), voidReason: reason.trim() } });
      return tx.cityClosing.findUniqueOrThrow({ where: { id }, include: this.include });
    });
    return this.shape(row);
  }

  /** An owner-approved correction to a line of a closing, kept beside the stored figures (never rewriting them). */
  async adjust(actor: IntercityActor, id: string, dto: CityClosingAdjustmentDto) {
    if (!dto.amount) throw new BadRequestException('مبلغ التسوية لا يكون صفرًا');
    const row = await this.prisma.$transaction(async (tx) => {
      const closing = await this.live(tx, id);
      await this.assertReach(actor, closing.cityId);
      await tx.cityClosingAdjustment.create({
        data: { closingId: id, line: dto.line.trim(), amount: dto.amount, reason: dto.reason.trim(), approvedById: actor.userId, approvedByName: ACTOR_NAME(actor) },
      });
      return tx.cityClosing.findUniqueOrThrow({ where: { id }, include: this.include });
    });
    return this.shape(row);
  }
}
