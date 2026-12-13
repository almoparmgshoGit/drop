import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../common/services/prisma.service';
import { assertCity, scopedCityIds } from '../../common/utils/city-scope.util';
import { toHalalas, toSar } from '../bookings/bookings.service';
import { dueToOwnerSoFar } from '../intercity/city-closing-figures';
import { actorCityAccess, boxCityAccess, capFigures, cashierBoxName, cityBoxBalance, cityBoxOf, ensureBranchBox } from './cash-box.util';
import { CashActor, CashService } from './cash.service';
import { UpdateCashBoxDto } from './cash-transfers.dto';

export { branchBoxName, capFigures, cashierBoxName, cityBoxBalance, cityBoxName, cityBoxOf, ensureBranchBox, ensureCashierBox } from './cash-box.util';

const BRANCH_ORIGIN_KINDS = ['BRANCH_TO_OWNER', 'BRANCH_TO_CITY', 'BRANCH_TO_BANK'] as const;

/** The box registry (CashBox) at every level: the tree with live balances, caps and limits. */
@Injectable()
export class CashBoxesService {
  constructor(
    private prisma: PrismaService,
    private cash: CashService,
  ) {}

  /**
   * A branch's box card: its live balance (open drawer or safe), cap, open cashiers with their own balances, and the time
   * of its last transfer. Shared by the boxes tree and the city box page.
   */
  async branchCard(branch: { id: string; name: string; code: string | null; cityId: string; managerId: string | null; isActive: boolean }) {
    const box = await ensureBranchBox(this.prisma, branch);
    const safe = await this.cash.branchSafeBalance(this.prisma, branch.id);
    const [sessions, cashierBoxes, lastTransfer, pendingOut] = await Promise.all([
      this.prisma.cashSession.findMany({ where: { branchId: branch.id, kind: 'CASHIER', status: 'OPEN' }, orderBy: { openedAt: 'asc' } }),
      this.prisma.cashBox.findMany({ where: { branchId: branch.id, level: 'CASHIER' } }),
      this.prisma.cashRemittance.findFirst({ where: { branchId: branch.id, status: { not: 'CANCELLED' } }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
      this.prisma.cashRemittance.aggregate({ where: { branchId: branch.id, kind: { in: [...BRANCH_ORIGIN_KINDS] }, status: 'PENDING' }, _count: true, _sum: { amount: true } }),
    ]);
    const cashiers = await Promise.all(
      sessions.map(async (session) => {
        const registry = cashierBoxes.find((row) => row.holderId === session.holderId);
        const { spendable } = await this.cash.spendableOf(this.prisma, session);
        return {
          sessionId: session.id,
          boxId: registry?.id ?? null,
          holderId: session.holderId,
          holderName: session.holderName,
          name: registry?.name ?? cashierBoxName(session.holderName, branch.name),
          balance: toSar(spendable),
          ...capFigures(spendable, registry?.cashCap ?? null),
        };
      }),
    );
    return {
      branchId: branch.id,
      branchName: branch.name,
      code: branch.code,
      isActive: branch.isActive,
      box: { id: box.id, name: box.name, status: box.status, responsibleId: box.responsibleId, spendLimit: box.spendLimit === null ? null : Number(box.spendLimit), dailyLimit: box.dailyLimit === null ? null : Number(box.dailyLimit) },
      /** The main box's cash: the open drawer's expected balance, else the safe after the last closing. */
      balance: toSar(safe.balance),
      ...capFigures(safe.balance, box.cashCap),
      /** Whether today's main box is open. */
      open: safe.open,
      cashiers,
      openCashiers: cashiers.length,
      /** The main box and its open cashiers together. */
      cashTotal: toSar(safe.balance + cashiers.reduce((sum, row) => sum + toHalalas(row.balance), 0)),
      lastTransferAt: lastTransfer?.createdAt ?? null,
      pendingOutgoing: { count: pendingOut._count, amount: Number(pendingOut._sum.amount ?? 0) },
    };
  }

  /**
   * «شجرة الصناديق»: the owner's node with the cash in every box, then per city its box and staff, transfers waiting, and
   * its branches with their cashiers. Behaviour change (2026-12-13): cash.overview / city_box.view held «مدينته» see every
   * branch of their cities; held at branch level, the cities they keep or manage (CityStaff) and their own branch only.
   */
  async tree(actor: CashActor, cityId?: string) {
    if (!['cash.overview', 'city_box.view'].some((permission) => actor.permissions.includes(permission))) throw new ForbiddenException('ليست لديك صلاحية لعرض الصناديق');
    const limit = await boxCityAccess(this.prisma, actor, ['cash.overview', 'city_box.view']);
    const ids = scopedCityIds(limit, cityId);
    const cities = await this.prisma.city.findMany({
      where: ids ? { id: { in: ids } } : {},
      include: {
        staff: { select: { role: true, user: { select: { id: true, name: true } } }, orderBy: { assignedAt: 'asc' } },
        branches: { select: { id: true, name: true, code: true, cityId: true, managerId: true, isActive: true }, orderBy: [{ isActive: 'desc' }, { name: 'asc' }] },
      },
      orderBy: { name: 'asc' },
    });
    // «مستحق للمالك حتى الآن» per city, side by side (each reads the month's closing figures).
    const dues = await Promise.all(cities.map((city) => dueToOwnerSoFar(this.prisma, city.id)));
    const nodes = [];
    for (const [index, city] of cities.entries()) {
      const box = await cityBoxOf(this.prisma, city.id);
      const balance = await cityBoxBalance(this.prisma, box.id);
      const [incoming, toOwner] = await Promise.all([
        this.prisma.cashRemittance.aggregate({ where: { cityId: city.id, kind: 'BRANCH_TO_CITY', status: 'PENDING' }, _count: true, _sum: { amount: true } }),
        this.prisma.cashRemittance.aggregate({ where: { cityId: city.id, kind: { in: ['CITY_TO_OWNER', 'CITY_TO_BANK'] }, status: 'PENDING' }, _count: true, _sum: { amount: true } }),
      ]);
      const branches = [];
      for (const branch of city.branches) if (limit.all || limit.branchIds.includes(branch.id)) branches.push(await this.branchCard(branch));
      nodes.push({
        id: city.id,
        name: city.name,
        code: city.code,
        kind: city.kind,
        status: city.status,
        staff: city.staff.map((row) => ({ userId: row.user.id, name: row.user.name, role: row.role })),
        box: { id: box.id, name: box.name, status: box.status, responsibleId: box.responsibleId, balance: toSar(balance), ...capFigures(balance, box.cashCap) },
        pendingIncoming: { count: incoming._count, amount: Number(incoming._sum.amount ?? 0) },
        pendingToOwner: { count: toOwner._count, amount: Number(toOwner._sum.amount ?? 0) },
        /** «مستحق للمالك حتى الآن»: the approved closing's figure, else the month's live preview. */
        dueToOwner: dues[index],
        branches,
        /** The city box, its branches and their cashiers together. */
        cashTotal: toSar(balance + branches.reduce((sum, row) => sum + toHalalas(row.cashTotal), 0)),
      });
    }
    return {
      owner: { name: 'صندوق المالك — الإدارة العامة', total: toSar(nodes.reduce((sum, row) => sum + toHalalas(row.cashTotal), 0)) },
      cities: nodes,
    };
  }

  /** A box's settings: cap, spend limits, responsible person, status and name. */
  async update(actor: CashActor, id: string, dto: UpdateCashBoxDto) {
    const box = await this.prisma.cashBox.findUnique({ where: { id } });
    if (!box) throw new NotFoundException('الصندوق غير موجود');
    assertCity(await actorCityAccess(this.prisma, actor), box.cityId);
    if (dto.responsibleId) {
      const user = await this.prisma.user.findFirst({ where: { id: dto.responsibleId, role: { not: 'PASSENGER' }, blockedAt: null }, select: { id: true } });
      if (!user) throw new BadRequestException('اختر المسؤول من الموظفين');
    }
    return this.prisma.cashBox.update({
      where: { id },
      data: {
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.cashCap !== undefined && { cashCap: dto.cashCap }),
        ...(dto.spendLimit !== undefined && { spendLimit: dto.spendLimit }),
        ...(dto.dailyLimit !== undefined && { dailyLimit: dto.dailyLimit }),
        ...(dto.responsibleId !== undefined && { responsibleId: dto.responsibleId }),
        ...(dto.status !== undefined && { status: dto.status }),
      },
    });
  }
}
