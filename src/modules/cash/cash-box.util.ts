import { NotFoundException } from '@nestjs/common';
import { CashBox, Prisma } from '@prisma/client';
import { ALL_CITIES, CityAccess, loadCityAccess } from '../../common/utils/city-scope.util';
import { toHalalas, toSar } from '../bookings/bookings.service';
import { isWide, scopeFor } from '../../common/utils/permission-scope.util';

type Db = Prisma.TransactionClient;

/**
 * The caller's cities: what the request already carries (req.user.cityIds / cityBranchIds, null = every city, worked out
 * from what they hold in any program), else read now for internal callers.
 */
export async function actorCityAccess(
  db: Db,
  actor: { userId: string; permissions: string[]; allPermissions?: string[]; cityIds?: string[] | null; cityBranchIds?: string[] | null },
): Promise<CityAccess> {
  if (actor.cityIds === null) return ALL_CITIES;
  if (Array.isArray(actor.cityIds)) return { all: false, cityIds: actor.cityIds, branchIds: actor.cityBranchIds ?? [] };
  return loadCityAccess(db, actor.userId, actor.allPermissions ?? actor.permissions);
}

/**
 * Where the city-box keys reach (2026-12-13): every branch of the employee's cities when one of keys is held «مدينته» (or
 * every city for an admin / cities.all); otherwise only the cities they actually keep or manage (CityStaff) with all
 * their branches, plus their own branch — never the other branches of their branch's city through an ordinary key.
 */
export async function boxCityAccess(
  db: Db,
  actor: { userId: string; permissions: string[]; allPermissions?: string[]; cityIds?: string[] | null; cityBranchIds?: string[] | null; role?: string | null; branchId?: string | null; cityPermissions?: string[] },
  keys: readonly string[],
): Promise<CityAccess> {
  const limit = await actorCityAccess(db, actor);
  if (limit.all || isWide(scopeFor(actor, keys))) return limit;
  const [me, managed] = await Promise.all([
    db.user.findUnique({ where: { id: actor.userId }, select: { branchId: true, branch: { select: { cityId: true } } } }),
    db.cityStaff.findMany({ where: { userId: actor.userId }, select: { cityId: true } }),
  ]);
  const managedIds = [...new Set(managed.map((row) => row.cityId))];
  const branches = managedIds.length ? await db.branch.findMany({ where: { cityId: { in: managedIds } }, select: { id: true } }) : [];
  const cityIds = [...new Set([...managedIds, ...(me?.branch ? [me.branch.cityId] : [])])];
  const branchIds = [...new Set([...branches.map((branch) => branch.id), ...(me?.branchId ? [me.branchId] : [])])];
  return { all: false, cityIds, branchIds };
}

/** The cities an employee keeps or manages (CityStaff). */
export async function managedCityIds(db: Db, userId: string): Promise<string[]> {
  const rows = await db.cityStaff.findMany({ where: { userId }, select: { cityId: true } });
  return [...new Set(rows.map((row) => row.cityId))];
}

/** «صندوق <branch>»: a branch's box, and the name the pages give its main drawer. */
export const branchBoxName = (branchName: string) => `صندوق ${branchName}`;
/** «كاشير <cashier> — <branch>». */
export const cashierBoxName = (holderName: string | null, branchName: string) => `كاشير ${holderName ?? 'الكاشير'} — ${branchName}`;
/** «صندوق <city>». */
export const cityBoxName = (cityName: string) => `صندوق ${cityName}`;

const isUniqueClash = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

/** The city's own box (level CITY), made on first use for a city created without one. */
export async function cityBoxOf(db: Db, cityId: string): Promise<CashBox> {
  const found = await db.cashBox.findFirst({ where: { cityId, level: 'CITY' } });
  if (found) return found;
  const city = await db.city.findUnique({ where: { id: cityId }, select: { name: true } });
  if (!city) throw new NotFoundException('المدينة غير موجودة');
  return db.cashBox.create({ data: { level: 'CITY', name: cityBoxName(city.name), cityId } }).catch(async (err) => {
    if (!isUniqueClash(err)) throw err;
    return db.cashBox.findFirstOrThrow({ where: { cityId, level: 'CITY' } });
  });
}

/**
 * A branch's box (level BRANCH) under its city's box, made when missing; when the branch moved to another city, its box
 * and its cashiers' boxes move with it.
 */
export async function ensureBranchBox(db: Db, branch: { id: string; name: string; cityId: string; managerId: string | null }): Promise<CashBox> {
  const found = await db.cashBox.findFirst({ where: { branchId: branch.id, level: 'BRANCH' } });
  if (found && found.cityId === branch.cityId) return found;
  const parent = await cityBoxOf(db, branch.cityId);
  if (found) {
    await db.cashBox.updateMany({ where: { branchId: branch.id, level: 'CASHIER' }, data: { cityId: branch.cityId } });
    return db.cashBox.update({ where: { id: found.id }, data: { cityId: branch.cityId, parentId: parent.id } });
  }
  return db.cashBox
    .create({ data: { level: 'BRANCH', name: branchBoxName(branch.name), cityId: branch.cityId, branchId: branch.id, parentId: parent.id, responsibleId: branch.managerId } })
    .catch(async (err) => {
      if (!isUniqueClash(err)) throw err;
      return db.cashBox.findFirstOrThrow({ where: { branchId: branch.id, level: 'BRANCH' } });
    });
}

/** A cashier's box (level CASHIER) «كاشير <name> — <branch>» under the branch's box, made on their first box opening. */
export async function ensureCashierBox(db: Db, branch: { id: string; name: string; cityId: string; managerId: string | null }, holder: { id: string; name: string | null }) {
  const found = await db.cashBox.findFirst({ where: { branchId: branch.id, holderId: holder.id, level: 'CASHIER' } });
  if (found) return found;
  const parent = await ensureBranchBox(db, branch);
  return db.cashBox
    .create({
      data: { level: 'CASHIER', name: cashierBoxName(holder.name, branch.name), cityId: branch.cityId, branchId: branch.id, holderId: holder.id, parentId: parent.id, responsibleId: holder.id },
    })
    .catch(async (err) => {
      if (!isUniqueClash(err)) throw err;
      return db.cashBox.findFirstOrThrow({ where: { branchId: branch.id, holderId: holder.id, level: 'CASHIER' } });
    });
}

/** A city box's balance in halalas: the sum of its ledger, never stored. */
export async function cityBoxBalance(db: Db, boxId: string) {
  const sum = await db.cityBoxEntry.aggregate({ where: { boxId }, _sum: { delta: true } });
  return toHalalas(sum._sum.delta ?? 0);
}

/** Cap figures of a box for the pages: over the cap, or at 80% of it and more. Balance in halalas. */
export const capFigures = (balance: number, cashCap: Prisma.Decimal | null) => {
  const cap = cashCap === null ? null : toHalalas(cashCap);
  return { cashCap: cap === null ? null : toSar(cap), overCap: cap !== null && balance > cap, nearCap: cap !== null && balance <= cap && balance >= cap * 0.8 };
};
