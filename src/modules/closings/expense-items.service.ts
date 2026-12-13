import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { CashBoxLevel, ExpenseItem, ExpenseItemKind, Prisma } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { CashActor } from '../cash/cash.service';
import { CreateExpenseItemDto, ExpenseItemsQuery, UpdateExpenseItemDto } from './closings.dto';
import { EXPENSE_CATEGORY_LABELS } from './general-expenses.service';

export const ITEM_KIND_LABELS: Record<ExpenseItemKind, string> = { TRIP: 'رحلة', GENERAL: 'عام' };
export const BOX_LEVEL_LABELS: Record<CashBoxLevel, string> = { CASHIER: 'صندوق الكاشير', BRANCH: 'صندوق الفرع', CITY: 'صندوق المدينة' };

/** «بنود المصاريف»: the owner's chart of expense items, each paid from one box. Deactivated, never deleted. */
@Injectable()
export class ExpenseItemsService {
  constructor(private prisma: PrismaService) {}

  async list(query: ExpenseItemsQuery) {
    const rows = await this.prisma.expenseItem.findMany({
      where: {
        ...(query.box && { box: query.box }),
        ...(query.kind && { kind: query.kind }),
        ...(query.active !== undefined && { isActive: query.active }),
      },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
    return {
      items: rows.map((row) => this.shape(row)),
      kinds: Object.entries(ITEM_KIND_LABELS).map(([key, label]) => ({ key, label })),
      boxes: Object.entries(BOX_LEVEL_LABELS).map(([key, label]) => ({ key, label })),
      categories: Object.entries(EXPENSE_CATEGORY_LABELS).map(([key, label]) => ({ key, label })),
    };
  }

  async create(actor: CashActor, dto: CreateExpenseItemDto) {
    const kind = dto.kind ?? 'GENERAL';
    const box = dto.box ?? (kind === 'TRIP' ? 'CASHIER' : 'BRANCH');
    this.assertPair(kind, box);
    try {
      const row = await this.prisma.expenseItem.create({
        data: { name: dto.name, kind, box, category: dto.category ?? 'OTHER', isActive: dto.isActive ?? true, sortOrder: dto.sortOrder ?? (await this.nextSort()), createdByName: actor.name ?? null },
      });
      return this.shape(row);
    } catch (err) {
      throw this.clash(err);
    }
  }

  async update(id: string, dto: UpdateExpenseItemDto) {
    const found = await this.prisma.expenseItem.findUnique({ where: { id } });
    if (!found) throw new NotFoundException('البند غير موجود');
    const kind = dto.kind ?? found.kind;
    // A trip item turned general cannot stay on the cashier box: it moves to the branch box unless a box is sent.
    const box = dto.box ?? (kind === 'GENERAL' && found.box === 'CASHIER' ? 'BRANCH' : found.box);
    this.assertPair(kind, box);
    try {
      const row = await this.prisma.expenseItem.update({
        where: { id },
        data: {
          ...(dto.name !== undefined && { name: dto.name }),
          kind,
          box,
          ...(dto.category !== undefined && { category: dto.category }),
          ...(dto.isActive !== undefined && { isActive: dto.isActive }),
          ...(dto.sortOrder !== undefined && { sortOrder: dto.sortOrder }),
        },
      });
      return this.shape(row);
    } catch (err) {
      throw this.clash(err);
    }
  }

  shape(row: ExpenseItem) {
    return {
      id: row.id,
      name: row.name,
      kind: row.kind,
      kindLabel: ITEM_KIND_LABELS[row.kind],
      box: row.box,
      boxLabel: BOX_LEVEL_LABELS[row.box],
      category: row.category,
      categoryLabel: EXPENSE_CATEGORY_LABELS[row.category],
      isActive: row.isActive,
      sortOrder: row.sortOrder,
      createdByName: row.createdByName,
      createdAt: row.createdAt,
    };
  }

  /** «بنود عام لا تُصرف من الكاشير أبداً». */
  private assertPair(kind: ExpenseItemKind, box: CashBoxLevel) {
    if (kind === 'GENERAL' && box === 'CASHIER') throw new BadRequestException('البنود العامة لا تُصرف من صندوق الكاشير، اختر صندوق الفرع أو المدينة');
  }

  private async nextSort() {
    const last = await this.prisma.expenseItem.aggregate({ _max: { sortOrder: true } });
    return (last._max.sortOrder ?? 0) + 10;
  }

  private clash(err: unknown) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return new ConflictException('يوجد بند بهذا الاسم');
    return err;
  }
}
