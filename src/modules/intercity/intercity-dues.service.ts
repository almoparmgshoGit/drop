import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/services/prisma.service';
import { assertCity, loadCityAccess } from '../../common/utils/city-scope.util';
import { intercityCandidates, recordIntercityDue } from '../../common/utils/intercity.util';
import { halalas } from '../../common/utils/payment.util';
import { riyadhMonth } from '../../common/utils/time.util';
import { IntercityDuesQuery } from './intercity.dto';

export type IntercityActor = { userId: string; name?: string | null; permissions?: string[]; allPermissions?: string[] };

const sar = (value: number) => Math.round(value) / 100;
const CITY = { select: { id: true, name: true, code: true, kind: true } } as const;

/** «المستحقات بين المدن»: what a city owes another for selling its trips. */
@Injectable()
export class IntercityDuesService {
  constructor(private prisma: PrismaService) {}

  /** The cities the actor reaches (undefined: every city), refusing a named city out of reach. */
  async cityFilter(actor: IntercityActor, cityId?: string): Promise<string[] | undefined> {
    const access = await loadCityAccess(this.prisma, actor.userId, actor.allPermissions ?? actor.permissions);
    if (cityId) {
      assertCity(access, cityId);
      return [cityId];
    }
    return access.all ? undefined : access.cityIds;
  }

  private touching(cities: string[] | undefined): Prisma.IntercityDueWhereInput {
    return cities ? { OR: [{ sellingCityId: { in: cities } }, { owningCityId: { in: cities } }] } : {};
  }

  async list(actor: IntercityActor, query: IntercityDuesQuery) {
    const cities = await this.cityFilter(actor, query.cityId);
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const where: Prisma.IntercityDueWhereInput = {
      ...this.touching(cities),
      ...(query.month && { month: query.month }),
      ...(query.status && { status: query.status }),
    };
    const [total, rows, sums] = await Promise.all([
      this.prisma.intercityDue.count({ where }),
      this.prisma.intercityDue.findMany({
        where,
        orderBy: { number: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          sellingCity: CITY,
          owningCity: CITY,
          booking: { select: { bookingReference: true, branch: { select: { id: true, name: true } }, trip: { select: { id: true, tripCode: true, origin: true, destination: true, departureTime: true } } } },
        },
      }),
      this.prisma.intercityDue.aggregate({ where, _sum: { amount: true, commission: true, due: true } }),
    ]);
    return {
      page,
      limit,
      total,
      totals: { amount: Number(sums._sum.amount ?? 0), commission: Number(sums._sum.commission ?? 0), due: Number(sums._sum.due ?? 0) },
      items: rows.map((row) => ({
        id: row.id,
        number: row.number,
        month: row.month,
        status: row.status,
        statusLabel: row.status === 'SETTLED' ? 'سُوّي في التصفية' : 'مفتوح',
        sellingCity: row.sellingCity,
        owningCity: row.owningCity,
        label: `${row.sellingCity.name} ← لصالح ${row.owningCity.name}`,
        branch: row.booking.branch,
        bookingId: row.bookingId,
        bookingReference: row.booking.bookingReference,
        trip: row.booking.trip,
        amount: Number(row.amount),
        seats: row.seats,
        commission: Number(row.commission),
        due: Number(row.due),
        reversesId: row.reversesId,
        reason: row.reason,
        closingId: row.closingId,
        createdAt: row.createdAt,
      })),
    };
  }

  /**
   * The month's matrix: one tile per (selling city → owning city) pair, and each city's net («الصافي لصالح …»):
   * what others owe it for its trips less what it owes others for theirs.
   */
  async summary(actor: IntercityActor, month = riyadhMonth(new Date()), cityId?: string) {
    const cities = await this.cityFilter(actor, cityId);
    const groups = await this.prisma.intercityDue.groupBy({
      by: ['sellingCityId', 'owningCityId'],
      where: { month, ...this.touching(cities) },
      _sum: { amount: true, commission: true, due: true, seats: true },
    });
    const ids = [...new Set(groups.flatMap((row) => [row.sellingCityId, row.owningCityId]))];
    const names = new Map((await this.prisma.city.findMany({ where: { id: { in: ids } }, ...CITY })).map((city) => [city.id, city]));
    const pairs = groups
      .map((row) => {
        const sellingCity = names.get(row.sellingCityId)!;
        const owningCity = names.get(row.owningCityId)!;
        return {
          sellingCity,
          owningCity,
          label: `${sellingCity?.name ?? ''} ← لصالح ${owningCity?.name ?? ''}`,
          seats: row._sum.seats ?? 0,
          amount: Number(row._sum.amount ?? 0),
          commission: Number(row._sum.commission ?? 0),
          due: Number(row._sum.due ?? 0),
        };
      })
      .filter((pair) => pair.amount || pair.commission || pair.due);
    const net = new Map<string, { receivable: number; payable: number }>();
    for (const row of groups) {
      const due = halalas(row._sum.due ?? 0);
      const owner = net.get(row.owningCityId) ?? { receivable: 0, payable: 0 };
      owner.receivable += due;
      net.set(row.owningCityId, owner);
      const seller = net.get(row.sellingCityId) ?? { receivable: 0, payable: 0 };
      seller.payable += due;
      net.set(row.sellingCityId, seller);
    }
    const perCity = [...net.entries()]
      .filter(([id]) => !cities || cities.includes(id))
      .map(([id, figures]) => {
        const city = names.get(id)!;
        const value = figures.receivable - figures.payable;
        return {
          city,
          receivable: sar(figures.receivable),
          payable: sar(figures.payable),
          net: sar(value),
          label: value >= 0 ? `الصافي لصالح ${city?.name ?? ''}` : `الصافي على ${city?.name ?? ''}`,
        };
      });
    return { month, pairs, cities: perCity };
  }

  /**
   * Reconciles a month's dues with what each booking holds now (after payments collected later, refunds, cancellations,
   * edits or a trip moved to another city): writes only the differences, so running it twice changes nothing.
   */
  async sync(actor: IntercityActor | null, month = riyadhMonth(new Date()), cityId?: string) {
    const cities = actor ? await this.cityFilter(actor, cityId) : cityId ? [cityId] : undefined;
    return syncIntercityMonth(this.prisma, month, cities);
  }
}

/** The reconciliation itself, one booking per transaction; for the closing too. */
export async function syncIntercityMonth(prisma: PrismaService, month: string, cities?: string[]) {
  const ids = await intercityCandidates(prisma, month, cities);
  let written = 0;
  for (const id of ids) written += await prisma.$transaction((tx) => recordIntercityDue(tx, id, 'تسوية المستحقات'));
  return { month, checked: ids.length, written };
}
